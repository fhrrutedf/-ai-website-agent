'use strict';

// طبقة التشخيص الذكي (BYOK): المفتاح من بيئة المشغّل فقط، لا يُحفظ ولا يُطبع.
// تعمل مع أي مزوّد متوافق مع OpenAI API: OpenAI نفسه، أو بوابات وسيطة،
// أو نموذج محلي بواجهة متوافقة. بلا مفتاح ترجع null ويكمل الوكيل الحتمي.

const fs = require('node:fs');

function aiConfigured() {
  return Boolean(process.env.AI_API_KEY && process.env.AI_MODEL);
}

async function diagnoseWithAi(report, screenshotPaths) {
  if (!aiConfigured()) return null;

  const base = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const summary = {
    url: report.finalUrl,
    title: report.title,
    mission: report.mission.label,
    reached: report.reached,
    clicks: report.clicks,
    stuckPoint: report.stuckPoint,
    frictions: report.frictions,
    steps: report.steps.map((s) => s.action),
    visibleText: report.visibleText.slice(0, 4000),
  };

  const content = [
    {
      type: 'text',
      text:
        'أنت مستشار أتمتة وتجربة زبون لشركات عربية صغيرة. وكيلنا جرّب هذا الموقع كزبون موبايل. ' +
        'حلّل النتيجة واللقطات المرفقة إن وجدت، وأعد JSON فقط بهذا الشكل: ' +
        '{"verdict":"حكم بجملة واحدة","strengths":["..."],"problems":[{"issue":"المشكلة","evidence":"الدليل من اللقطة أو النص","cost":"كلفتها على الزبائن"}],"firstStep":"أول إصلاح واحد عملي","automationIdea":"أتمتة واحدة تناسب هذا النشاط"}' +
        '\n\nبيانات الرحلة:\n' + JSON.stringify(summary, null, 2),
    },
  ];

  // اللقطات اختيارية: النماذج النصية تتجاهل الصور أو ترفضها،
  // فإن رفض المزوّد الطلب نعيد المحاولة بالنص وحده.
  if (process.env.AI_SEND_SCREENSHOTS !== '0') {
    for (const file of screenshotPaths.slice(0, 3)) {
      try {
        const data = fs.readFileSync(file).toString('base64');
        content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } });
      } catch { /* لقطة مفقودة لا توقف التشخيص */ }
    }
  }

  const call = async (parts) => {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: process.env.AI_MODEL,
        messages: [
          { role: 'system', content: 'أجب بالعربية، وبـJSON صالح فقط دون أي شرح خارجه.' },
          { role: 'user', content: parts },
        ],
        temperature: 0.3,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`مزوّد الذكاء ردّ بـ${res.status}`);
    const json = await res.json();
    return json.choices?.[0]?.message?.content || '';
  };

  let text;
  try {
    text = await call(content);
  } catch (err) {
    if (content.length > 1) text = await call([content[0]]);
    else throw err;
  }

  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try { return JSON.parse(match[0]); } catch { /* نرجع النص كما هو */ }
  }
  return { verdict: text.trim() };
}

module.exports = { aiConfigured, diagnoseWithAi };
