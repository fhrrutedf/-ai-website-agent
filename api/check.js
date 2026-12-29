'use strict';

// نقطة فحص Vercel: دالة بلا خادم دائم، Chromium مضغوط من
// @sparticuz/chromium، واللقطات ترجع داخل الرد نفسه كصور مضمّنة.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hits = new Map();

function rateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || '?';
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3_600_000);
  if (recent.length >= 3) return true;
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST فقط' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  if (!body.url) return res.status(400).json({ error: 'أدخل رابط الموقع' });
  if (rateLimited(req)) {
    return res.status(429).json({ error: 'الحد 3 فحوصات بالساعة لكل زائر، جرّب بعد شوي' });
  }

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
