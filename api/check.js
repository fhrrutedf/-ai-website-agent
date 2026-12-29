'use strict';

// نقطة فحص Vercel: دالة بلا خادم دائم، Chromium مضغوط من
// @sparticuz/chromium، واللقطات ترجع داخل الرد نفسه كصور مضمّنة.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const crypto = require('node:crypto');

const hits = new Map();
const PER_HOUR = Number(process.env.RATE_PER_HOUR || 3);
const GLOBAL_PER_DAY = Number(process.env.RATE_GLOBAL_PER_DAY || 300);

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || '?';
}

// حد ذاكرة محلي: احتياطي فقط، لأن كل نسخة خادم ترى ذاكرتها وحدها.
function memoryLimited(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3_600_000);
  if (recent.length >= PER_HOUR) return true;
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

// حد مشترك عبر Upstash Redis (REST): عدّاد لكل زائر بالساعة وسقف عام
// باليوم، يراهما كل نسخ الخادم. يُفعَّل بمتغيري البيئة
// UPSTASH_REDIS_REST_URL وUPSTASH_REDIS_REST_TOKEN، وبدونهما أو عند
// تعطل الخدمة نرجع لحد الذاكرة بدل إيقاف الأداة.
async function sharedLimited(req) {
  const base = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!base || !token) return null;
  const ipHash = crypto.createHash('sha256').update(clientIp(req)).digest('hex').slice(0, 24);
  const hour = Math.floor(Date.now() / 3_600_000);
  const day = Math.floor(Date.now() / 86_400_000);
  const ipKey = `rl:ip:${ipHash}:${hour}`;
  const dayKey = `rl:global:${day}`;
  const res = await fetch(`${base.replace(/\/$/, '')}/pipeline`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify([
      ['INCR', ipKey], ['EXPIRE', ipKey, 3600, 'NX'],
      ['INCR', dayKey], ['EXPIRE', dayKey, 86400, 'NX'],
    ]),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`upstash ${res.status}`);
  const out = await res.json();
  const ipCount = Number(out[0] && out[0].result);
  const dayCount = Number(out[2] && out[2].result);
  if (dayCount > GLOBAL_PER_DAY) return 'وصلنا سقف فحوصات اليوم، جرّب بكرة';
  if (ipCount > PER_HOUR) return `الحد ${PER_HOUR} فحوصات بالساعة لكل زائر، جرّب بعد شوي`;
  return '';
}

async function rateLimitMessage(req) {
  try {
    const shared = await sharedLimited(req);
    if (shared !== null) return shared;
  } catch (err) {
    console.error('shared rate limit failed, falling back:', err.message);
  }
  return memoryLimited(req) ? `الحد ${PER_HOUR} فحوصات بالساعة لكل زائر، جرّب بعد شوي` : '';
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST فقط' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  if (!body.url) return res.status(400).json({ error: 'أدخل رابط الموقع' });
  const limitMessage = await rateLimitMessage(req);
  if (limitMessage) return res.status(429).json({ error: limitMessage });

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'));
  try {
    const chromium = (await import('@sparticuz/chromium')).default;
    process.env.CHROMIUM_PATH = await chromium.executablePath();
    process.env.CHROMIUM_ARGS_JSON = JSON.stringify(chromium.args);
    process.env.SCREENSHOT_JPEG = '1';
    const { runJourney } = require('../src/agent');
    const report = await runJourney({ url: body.url, task: body.task || '', outDir });
    const { screenshotPaths, visibleText, ...publicReport } = report;
    const screenshots = {};
    for (const file of screenshotPaths) {
      screenshots[path.basename(file)] =
        `data:image/jpeg;base64,${fs.readFileSync(file).toString('base64')}`;
    }
    return res.status(200).json({ ...publicReport, screenshots, aiEnabled: false, ai: null });
  } catch (err) {
    return res.status(422).json({ error: err.message || 'تعذّر الفحص' });
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
};

module.exports.config = { maxDuration: 120 };
