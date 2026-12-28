'use strict';

// خادم صغير بلا إطار عمل: واجهة عربية، نقطة فحص واحدة،
// وتقديم لقطات output. فحص واحد في كل مرة حتى لا ينهار الخادم الصغير.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { runJourney } = require('./agent');
const { aiConfigured, diagnoseWithAi } = require('./ai');

const PORT = Number(process.env.PORT || 4174);
const ROOT = path.join(__dirname, '..');
const OUTPUT = path.join(ROOT, 'output');
fs.mkdirSync(OUTPUT, { recursive: true });

let busy = false;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 16_384) reject(new Error('طلب كبير جداً'));
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleCheck(req, res) {
  if (busy) return sendJson(res, 429, { error: 'فحص آخر يعمل الآن، انتظر ثواني' });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: 'طلب غير صالح' });
  }
  if (!body.url) return sendJson(res, 400, { error: 'أدخل رابط الموقع' });

  busy = true;
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let host = 'site';
    try { host = new URL(/^[a-z]+:\/\//i.test(body.url) ? body.url : `https://${body.url}`).hostname; } catch { /* يلتقطه الوكيل */ }
    const runId = `${stamp}-${host}`;
    const outDir = path.join(OUTPUT, runId);

    const report = await runJourney({ url: body.url, task: body.task || '', outDir });

    let ai = null;
    let aiError = null;
    if (aiConfigured()) {
      try {
        ai = await diagnoseWithAi(report, report.screenshotPaths);
      } catch (err) {
        aiError = err.message;
      }
    }

    const { screenshotPaths, visibleText, ...publicReport } = report;
    const result = {
      ...publicReport,
      runId,
      screenshots: report.screenshots.map((name) => `/output/${runId}/${name}`),
      aiEnabled: aiConfigured(),
      ai,
      aiError,
    };
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(result, null, 2));
    sendJson(res, 200, result);
  } catch (err) {
    sendJson(res, 422, { error: err.message || 'تعذّر الفحص' });
  } finally {
    busy = false;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
  }
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, aiEnabled: aiConfigured() });
  }
  if (req.method === 'POST' && url.pathname === '/api/check') {
    return handleCheck(req, res);
  }
  if (req.method === 'GET' && url.pathname.startsWith('/output/')) {
    const file = path.normalize(path.join(OUTPUT, url.pathname.slice('/output/'.length)));
    if (!file.startsWith(OUTPUT) || !fs.existsSync(file)) {
      res.writeHead(404); return res.end('غير موجود');
    }
    const type = file.endsWith('.png') ? 'image/png' : 'application/json; charset=utf-8';
    res.writeHead(200, { 'Content-Type': type });
    return res.end(fs.readFileSync(file));
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('غير موجود');
});

server.listen(PORT, () => {
  console.log(`وكيل فحص الموقع يعمل على http://localhost:${PORT}`);
  console.log(aiConfigured() ? 'التشخيص الذكي مفعّل' : 'التشخيص الذكي غير مفعّل (لا مفتاح)، الوكيل الحتمي يعمل كاملاً');
});
