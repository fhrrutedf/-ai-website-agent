'use strict';

// قلب الوكيل: يفتح الموقع بمتصفح حقيقي على مقاس موبايل،
// يقرأ ما يراه الزبون، ويضغط فعلياً حتى هدف المهمة،
// ويتوقف دائماً قبل الإرسال النهائي أو الدفع أو تسجيل الدخول أو الكابتشا.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { assertPublicUrl, isBlockedRequest } = require('./safety');
const { startLocalProxyForwarder } = require('./proxy');

const VIEWPORT = { width: 390, height: 844 };
const MAX_CLICKS = Number(process.env.MAX_CLICKS || 5);
const NAV_TIMEOUT = 30_000;

const MISSIONS = {
  booking: {
    label: 'احجز موعداً',
    words: ['احجز', 'حجز', 'موعد', 'استشارة', 'book', 'appointment', 'reserve'],
  },
  buy: {
    label: 'اشترِ منتجاً',
    words: ['اشتر', 'أضف إلى السلة', 'اضف الى السلة', 'اطلب الآن', 'اطلب الان', 'تسوق', 'buy', 'add to cart', 'shop now', 'order now'],
  },
  signup: {
    label: 'أنشئ حساباً',
    words: ['أنشئ', 'انشئ', 'افتح متجرك', 'ابدأ مجاناً', 'ابدأ مجانا', 'ابدأ الآن', 'جرّب مجاناً', 'تجربة مجانية', 'سجّل', 'سجل الآن', 'sign up', 'get started', 'start free', 'create', 'register', 'free trial'],
  },
  contact: {
    label: 'تواصل مع الشركة',
    words: ['تواصل', 'اتصل', 'واتساب', 'whatsapp', 'contact', 'call us'],
  },
};

// أزرار لا نضغطها أبداً: إرسال نهائي، دفع، دخول، حذف
const NEVER_CLICK = /(إرسال|ارسال|تأكيد الطلب|تاكيد الطلب|إتمام الشراء|اتمام الشراء|ادفع|الدفع الآن|تسجيل الدخول|دخول|حذف|submit|confirm order|place order|pay now|checkout|log ?in|sign ?in|delete)/i;
const CAPTCHA_TEXT = /(captcha|verify you are human|تحقق أنك|تحقق انك|أنا لست روبوت|i'?m not a robot|access denied|تم حظر|checking your browser)/i;

function findChromium() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    for (const dir of fs.readdirSync(cache).sort().reverse()) {
      const candidate = path.join(cache, dir, 'chrome-linux64', 'chrome');
      if (dir.startsWith('chromium-') && fs.existsSync(candidate)) return candidate;
    }
  } catch { /* لا كاش، نكمل للمسارات النظامية */ }
  for (const candidate of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined; // يترك لـplaywright-core مساره الافتراضي إن ثُبّت متصفحه
}

// ما يراه الزبون فعلياً: عناصر مرئية بنصوصها ومواضعها، ونماذج وحقولها
async function readPage(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 4 && r.height > 4 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const textOf = (el) =>
      (el.innerText || el.value || el.getAttribute('aria-label') || el.title || '')
        .replace(/\s+/g, ' ').trim().slice(0, 90);

    const elements = [];
    const seen = new Set();
    document.querySelectorAll('a, button, [role="button"], input[type="submit"], input[type="button"]')
      .forEach((el) => {
        if (!visible(el)) return;
        const text = textOf(el);
        const href = el.href || '';
        const key = `${text}|${href}`;
        if (!text && !href) return;
        if (seen.has(key)) return;
        seen.add(key);
        const r = el.getBoundingClientRect();
        const idx = elements.length;
        el.setAttribute('data-agent-idx', String(idx));
        elements.push({
          idx, text, href,
          tag: el.tagName.toLowerCase(),
          x: Math.round(r.x), y: Math.round(r.y + window.scrollY),
          w: Math.round(r.width), h: Math.round(r.height),
          aboveFold: r.y + window.scrollY < 844,
        });
      });

    const forms = [];
    document.querySelectorAll('form').forEach((form) => {
      const fields = [...form.querySelectorAll('input, select, textarea')]
        .filter((f) => visible(f) && !['hidden', 'submit', 'button'].includes(f.type));
      if (!fields.length) return;
      const fr = form.getBoundingClientRect();
      forms.push({
        y: Math.round(fr.y + window.scrollY),
        fields: fields.length,
        types: fields.map((f) => f.type || f.tagName.toLowerCase()),
        labels: fields.map((f) => f.placeholder || f.name || f.type).slice(0, 8),
        hasPassword: fields.some((f) => f.type === 'password'),
        hasDate: fields.some((f) => f.type === 'date' || /تاريخ|date/i.test(f.placeholder || f.name || '')),
      });
    });

    const bodyText = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 9000);
    return {
      title: document.title,
      url: location.href,
      elements: elements.slice(0, 120),
      forms,
      bodyText,
      hasPrice: /(\$|دولار|ل\.س|ر\.س|درهم|جنيه|price|\d+\s*(USD|SAR|AED))/i.test(bodyText),
      hasHours: /(ساعات العمل|دوام|يومياً|يوميا|opening hours|open daily|\d{1,2}:\d{2}\s*(ص|م|am|pm))/i.test(bodyText),
    };
  });
}

// انتظار استقرار المحتوى بعد التنقل: تطبيقات SPA تعرض شاشة تحميل
// أولاً، واللقطة قبل الاستقرار لا تمثل ما يراه الزبون فعلاً.
async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
  await page.waitForFunction(
    () => (document.body?.innerText || '').trim().length > 80 ||
          document.querySelectorAll('input, button').length > 2,
    { timeout: 6000 },
  ).catch(() => {});
  await page.waitForTimeout(900);
}

function inferMission(taskText, pageInfo) {
  const task = (taskText || '').toLowerCase();
  for (const [id, mission] of Object.entries(MISSIONS)) {
    if (mission.words.some((w) => task.includes(w.toLowerCase()))) return { id, ...mission };
  }
  if (task.trim()) {
    // مهمة حرة من المستخدم: نبحث عن كلماتها في الأزرار
    return { id: 'custom', label: taskText.trim(), words: task.split(/\s+/).filter((w) => w.length > 2) };
  }
  const text = pageInfo.bodyText.toLowerCase();
  if (/(أنشئ متجرك|انشئ متجرك|افتح متجرك|ابدأ مجاناً|تجربة مجانية|free trial|get started)/.test(text)) {
    return { id: 'signup', ...MISSIONS.signup };
  }
  if (/(سلة|تسوق|منتجات|add to cart|shop)/.test(text) && !/(عيادة|صالون|موعد)/.test(text)) {
    return { id: 'buy', ...MISSIONS.buy };
  }
  if (/(احجز|موعد|عيادة|صالون|استشارة)/.test(text)) return { id: 'booking', ...MISSIONS.booking };
  return { id: 'contact', ...MISSIONS.contact };
}

// هل وصلنا لهدف المهمة في هذه الصفحة؟
function goalReached(mission, info) {
  const whatsapp = info.elements.find((e) => /wa\.me|api\.whatsapp/.test(e.href));
  const form = info.forms[0];
  switch (mission.id) {
    case 'booking':
      if (form && (form.hasDate || form.fields >= 2)) return `نموذج حجز/طلب ظاهر (${form.fields} حقول)`;
      if (whatsapp) return 'زر واتساب للحجز ظاهر';
      return null;
    case 'signup':
      if (form && form.types.includes('email')) return `نموذج إنشاء حساب ظاهر (${form.fields} حقول)`;
      if (/\/(register|signup|sign-up)/.test(info.url)) return 'صفحة إنشاء الحساب';
      return null;
    case 'buy':
      if (/\/(cart|checkout|سلة)/.test(info.url)) return 'صفحة السلة/الدفع';
      if (/أضيف إلى السلة|added to cart/i.test(info.bodyText)) return 'المنتج أُضيف للسلة';
      return null;
    case 'contact':
      if (whatsapp) return 'زر واتساب ظاهر';
      if (form) return `نموذج تواصل ظاهر (${form.fields} حقول)`;
      return null;
    default:
      if (form) return `نموذج ظاهر (${form.fields} حقول)`;
      if (whatsapp) return 'زر واتساب ظاهر';
      return null;
  }
}

function pickNextClick(mission, info, visited) {
  let best = null;
  for (const el of info.elements) {
    const label = `${el.text} ${el.href}`.toLowerCase();
    if (NEVER_CLICK.test(el.text)) continue;
    if (/facebook|instagram|twitter|x\.com|youtube|tiktok|linkedin|t\.me/.test(el.href)) continue;
    if (visited.has(`${el.text}|${el.href}`)) continue;

    let score = 0;
    for (const word of mission.words) {
      if (label.includes(word.toLowerCase())) score += 10;
    }
    if (/wa\.me|api\.whatsapp/.test(el.href) && ['booking', 'contact'].includes(mission.id)) score += 8;
    if (score === 0) continue;
    if (el.aboveFold) score += 3;
    if (el.w >= 120 && el.h >= 36) score += 2; // زر بارز لا رابط صغير
    if (el.tag === 'button') score += 1;
    if (!best || score > best.score) best = { el, score };
  }
  return best?.el || null;
}

async function dismissCookieBanner(page) {
  const labels = ['موافق', 'قبول الكل', 'قبول', 'accept all', 'accept', 'agree', 'got it'];
  for (const label of labels) {
    const btn = page.getByRole('button', { name: new RegExp(label, 'i') }).first();
    try {
      if (await btn.isVisible({ timeout: 400 })) {
        await btn.click({ timeout: 1500 });
        await page.waitForTimeout(600);
        return true;
      }
    } catch { /* لا بانر بهذا الاسم */ }
  }
  return false;
}

// تعبئة تجريبية واضحة لإثبات أن النموذج يعمل، دون إرسال أبداً
async function fillTestFields(page) {
  const filled = await page.evaluate(() => {
    let count = 0;
    // نموذج الهدف هو الأكبر عادة؛ نماذج النشرة الجانبية لا تعنينا
    const forms = [...document.querySelectorAll('form')];
    const target = forms.sort((a, b) =>
      b.querySelectorAll('input, textarea').length -
      a.querySelectorAll('input, textarea').length)[0];
    if (!target) return 0;
    target.dataset.agentTargetForm = '1';
    target.querySelectorAll('input, textarea').forEach((f) => {
      const r = f.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      const hint = `${f.type} ${f.name} ${f.placeholder}`.toLowerCase();
      let value = null;
      if (/email|بريد/.test(hint)) value = 'test@example.com';
      else if (/tel|phone|هاتف|جوال|موبايل/.test(hint)) value = '0999000000';
      else if (f.type === 'text' || f.tagName === 'TEXTAREA') value = 'زبون تجريبي';
      if (value) {
        f.value = value;
        f.dispatchEvent(new Event('input', { bubbles: true }));
        f.dispatchEvent(new Event('change', { bubbles: true }));
        if (!target.dataset.agentFirstFilled) {
          f.dataset.agentFirstFilled = '1';
          target.dataset.agentFirstFilled = '1';
        }
        count++;
      }
    });
    return count;
  });
  if (filled > 0) await scrollFormIntoView(page);
  return filled;
}

// اللقطة الأخيرة يجب أن تُظهر النموذج المعبأ نفسه، لا أعلى الصفحة.
// نمرّر فورياً (بلا تمرير ناعم يسرق اللقطة قبل الوصول)، ننتظر استقرار
// الحركات وأقسام الظهور عند التمرير، ثم نتحقق أن أول حقل معبأ داخل
// الشاشة فعلاً ونعيد التمرير إن لم يكن.
async function scrollFormIntoView(page) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const visible = await page.evaluate(() => {
      const form = document.querySelector('form[data-agent-target-form]');
      if (!form) return false;
      const field = form.querySelector('[data-agent-first-filled]') || form;
      // أوقف التمرير الناعم مؤقتاً حتى لا تُلتقط اللقطة أثناء الحركة
      document.documentElement.style.scrollBehavior = 'auto';
      if (document.body) document.body.style.scrollBehavior = 'auto';
      const r = field.getBoundingClientRect();
      const headerAllowance = 96; // هيدر لاصق محتمل
      const targetTop = headerAllowance + 24;
      if (r.top < targetTop || r.bottom > window.innerHeight - 24) {
        window.scrollTo({ top: window.scrollY + r.top - targetTop, behavior: 'instant' });
      }
      const after = field.getBoundingClientRect();
      return after.top >= headerAllowance - 8 && after.top < window.innerHeight - 40
        && after.bottom > headerAllowance;
    });
    // مهلة لاستقرار التمرير وحركات الظهور عند التمرير
    await page.waitForTimeout(attempt === 0 ? 900 : 500);
    if (visible) {
      // تحقق أخير بعد الاستقرار: بعض المواقع تعيد التمرير أو تحرّك القسم
      const still = await page.evaluate(() => {
        const form = document.querySelector('form[data-agent-target-form]');
        const field = form && (form.querySelector('[data-agent-first-filled]') || form);
        if (!field) return false;
        const r = field.getBoundingClientRect();
        return r.top >= 80 && r.top < window.innerHeight - 40 && r.bottom > 96;
      });
      if (still) return true;
    }
  }
  return false;
}

function scoreJourney({ reached, clicks, formFields, hasPrice, hasHours, stuck }) {
  const factors = [
    { label: 'الوصول لهدف المهمة', points: reached ? 40 : 0, max: 40 },
    { label: 'عدد الضغطات', points: reached ? Math.max(0, 20 - clicks * 5) : 0, max: 20 },
    { label: 'وضوح دعوة المهمة', points: clicks <= 1 ? 15 : clicks <= 3 ? 10 : 5, max: 15 },
    {
      label: 'طول النموذج',
      points: formFields == null ? 10 : formFields <= 3 ? 15 : formFields <= 5 ? 10 : 5,
      max: 15,
    },
    { label: 'سعر/ساعات قبل الالتزام', points: (hasPrice ? 5 : 0) + (hasHours ? 5 : 0), max: 10 },
  ];
  if (stuck) factors[0].points = 0;
  return { score: factors.reduce((sum, f) => sum + f.points, 0), factors };
}

async function runJourney({ url: rawUrl, task, outDir }) {
  const url = await assertPublicUrl(rawUrl);
  fs.mkdirSync(outDir, { recursive: true });

  // بعض الخوادم لا تخرج للإنترنت إلا عبر بروكسي في البيئة، وChromium
  // لا يقرأ متغيرات البروكسي وحده، فنمرّرها له صراحة إن وجدت.
  let proxy;
  let forwarder = null;
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (proxyUrl) {
    try {
      const parsed = new URL(proxyUrl);
      if (parsed.username) {
        // بروكسي بمصادقة: نمرّ عبر محوّل محلي يضيف المصادقة مسبقاً
        forwarder = await startLocalProxyForwarder(parsed);
        proxy = { server: forwarder.server };
      } else {
        proxy = { server: `${parsed.protocol}//${parsed.host}` };
      }
    } catch { /* بروكسي غير صالح في البيئة، نتجاهله */ }
  }

  const browser = await chromium.launch({
    executablePath: findChromium(),
    headless: true,
    proxy,
    args: ['--no-sandbox', '--disable-dev-shm-usage',
      ...(process.env.CHROMIUM_ARGS_JSON ? JSON.parse(process.env.CHROMIUM_ARGS_JSON) : [])],
  });

  const steps = [];
  const screenshots = [];
  const frictions = [];
  let clicks = 0;
  let reached = null;
  let stuckPoint = null;
  let mission = null;
  let lastInfo = null;
  let loadMs = null;

  const shot = async (page, name) => {
    const file = path.join(outDir, name);
    // على Vercel ترجع اللقطات داخل الرد، فـJPEG مضغوط يبقي الحجم صغيراً
    if (process.env.SCREENSHOT_JPEG === '1') {
      await page.screenshot({ path: file, type: 'jpeg', quality: 55 });
    } else {
      await page.screenshot({ path: file });
    }
    screenshots.push(file);
    return path.basename(file);
  };

  try {
    const context = await browser.newContext({
      // بيئات الاستضافة ذات بروكسي يعترض TLS تقدّم شهادة بـCA خاص بها
      // (NODE_EXTRA_CA_CERTS) لا يعرفه Chromium. نتجاوز التحقق في هذه
      // الحالة فقط؛ على خادم عادي بلا بروكسي يبقى التحقق صارماً.
      ignoreHTTPSErrors: Boolean(forwarder && process.env.NODE_EXTRA_CA_CERTS),
      viewport: VIEWPORT,
      isMobile: true,
      hasTouch: true,
      locale: 'ar',
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
        '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    // لا نسمح للصفحة بطلب عناوين داخلية من داخل المتصفح
    await context.route('**/*', (route) => {
      if (isBlockedRequest(route.request().url())) return route.abort();
      return route.continue();
    });

    let page = await context.newPage();
    const started = Date.now();
    // لا ننتظر اكتمال كل الموارد: الزبون يبدأ التفاعل قبلها،
    // وبعض المواقع تعلّق domcontentloaded بسكربتات تتبع بطيئة.
    await page.goto(url.href, { waitUntil: 'commit', timeout: NAV_TIMEOUT });
    await page.waitForLoadState('domcontentloaded', { timeout: 12_000 }).catch(() => {});
    await page.waitForTimeout(1800);
    loadMs = Date.now() - started;

    if (await dismissCookieBanner(page)) {
      steps.push({ action: 'أغلقنا بانر الكوكيز كما يفعل الزبون', screenshot: null });
    }

    // تمرير لأسفل الصفحة لتحميل المحتوى الكسول، ثم عودة للأعلى
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 700) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 120));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(700);

    lastInfo = await readPage(page);
    mission = inferMission(task, lastInfo);
    steps.push({
      action: `فتحنا الصفحة الرئيسية كموبايل — المهمة: ${mission.label}`,
      detail: lastInfo.title,
      screenshot: await shot(page, 'step-0-home.png'),
    });

    if (CAPTCHA_TEXT.test(lastInfo.bodyText)) {
      stuckPoint = 'الموقع عرض كابتشا أو حجباً، توقفنا ولم نتجاوزه';
    }

    const visited = new Set();
    while (!stuckPoint && clicks < MAX_CLICKS) {
      reached = goalReached(mission, lastInfo);
      if (reached) break;

      const next = pickNextClick(mission, lastInfo, visited);
      if (!next) {
        stuckPoint = `لم نجد زراً واضحاً لمهمة «${mission.label}» في الصفحة`;
        break;
      }
      visited.add(`${next.text}|${next.href}`);

      // واتساب نهاية مسار: لا نفتحه فعلياً
      if (/wa\.me|api\.whatsapp/.test(next.href)) {
        reached = 'زر واتساب ظاهر ويقود لمحادثة';
        steps.push({ action: `وجدنا زر «${next.text || 'واتساب'}» — نهاية المسار، لم نفتحه`, screenshot: null });
        break;
      }

      const before = page.url();
      const popupPromise = context.waitForEvent('page', { timeout: 2500 }).catch(() => null);
      try {
        await page.locator(`[data-agent-idx="${next.idx}"]`).first()
          .click({ timeout: 4000 });
      } catch {
        // بديل الزبون الحقيقي: مرّر للعنصر وانقر مركزه بالإحداثيات،
        // فبعض الأزرار مغطاة بطبقة أو متحركة ويرفضها ضغط Playwright الصارم.
        try {
          await page.evaluate((y) => window.scrollTo(0, Math.max(0, y - 300)), next.y);
          await page.waitForTimeout(500);
          const scrollY = await page.evaluate(() => window.scrollY);
          await page.touchscreen.tap(next.x + next.w / 2, next.y - scrollY + next.h / 2);
        } catch {
          stuckPoint = `زر «${next.text}» ظاهر لكنه لا يستجيب للضغط`;
          break;
        }
      }
      clicks++;

      const popup = await popupPromise;
      if (popup) page = popup;
      await settle(page);

      lastInfo = await readPage(page);
      steps.push({
        action: `ضغطنا «${next.text || next.href}»`,
        detail: page.url() !== before ? page.url() : 'نفس الصفحة (نافذة أو قسم داخلي)',
        screenshot: await shot(page, `step-${clicks}.png`),
      });

      if (CAPTCHA_TEXT.test(lastInfo.bodyText)) {
        stuckPoint = 'ظهرت كابتشا أو حجب بعد الضغط، توقفنا ولم نتجاوزه';
        break;
      }
      const loginWall = lastInfo.forms.some((f) => f.hasPassword) && mission.id !== 'signup';
      if (loginWall && !goalReached(mission, lastInfo)) {
        stuckPoint = 'المسار يطلب تسجيل دخول قبل إتمام المهمة';
        break;
      }
    }

    if (!reached && !stuckPoint) {
      reached = goalReached(mission, lastInfo);
      if (!reached) stuckPoint = `وصلنا لحد ${MAX_CLICKS} ضغطات دون بلوغ الهدف`;
    }

    // إثبات عمل النموذج بتعبئة تجريبية، دون إرسال
    const goalForm = lastInfo.forms[0];
    if (reached && goalForm && goalForm.fields <= 8) {
      const filled = await fillTestFields(page);
      if (filled > 0) {
        // مهلة لحركات الظهور عند التمرير حتى لا تلتقط اللقطة قسماً شفافاً
        await page.waitForTimeout(1300);
        steps.push({
          action: `عبّأنا ${filled} حقول ببيانات تجريبية واضحة وتوقفنا قبل الإرسال`,
          screenshot: await shot(page, 'step-final-form.png'),
        });
      }
    }

    if (goalForm && goalForm.fields > 5) {
      frictions.push(`النموذج فيه ${goalForm.fields} حقول، وكل حقل زيادة يخسرك زبائن`);
    }
    if (!lastInfo.hasPrice) frictions.push('لا سعر ظاهر قبل الالتزام');
    if (!lastInfo.hasHours && ['booking', 'contact'].includes(mission.id)) {
      frictions.push('ساعات العمل غير ظاهرة في المسار');
    }
    if (loadMs > 6000) frictions.push(`الصفحة بطيئة: ${(loadMs / 1000).toFixed(1)} ثوانٍ حتى الاستقرار`);
    if (clicks >= 3) frictions.push(`الهدف احتاج ${clicks} ضغطات، وكل ضغطة تسقط جزءاً من الزبائن`);

    const { score, factors } = scoreJourney({
      reached: Boolean(reached),
      clicks,
      formFields: goalForm?.fields ?? null,
      hasPrice: lastInfo.hasPrice,
      hasHours: lastInfo.hasHours,
      stuck: Boolean(stuckPoint),
    });

    return {
      url: url.href,
      finalUrl: page.url(),
      title: lastInfo.title,
      mission: { id: mission.id, label: mission.label },
      reached,
      stuckPoint,
      clicks,
      loadMs,
      steps,
      screenshots: screenshots.map((f) => path.basename(f)),
      screenshotPaths: screenshots,
      frictions,
      score,
      factors,
      visibleText: lastInfo.bodyText,
      elementsSeen: lastInfo.elements.length,
      formsSeen: lastInfo.forms,
      checkedAt: new Date().toISOString(),
    };
  } finally {
    await browser.close().catch(() => {});
    forwarder?.close();
  }
}

module.exports = { runJourney, findChromium, VIEWPORT };
