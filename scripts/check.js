'use strict';

// فحص من الطرفية: node scripts/check.js example.com "احجز موعداً"

const path = require('node:path');
const fs = require('node:fs');
const { runJourney } = require('../src/agent');
const { aiConfigured, diagnoseWithAi } = require('../src/ai');

async function main() {
  const [url, task = ''] = process.argv.slice(2);
  if (!url) {
    console.error('الاستخدام: node scripts/check.js <رابط> [مهمة]');
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const host = new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname;
  const outDir = path.join(__dirname, '..', 'output', `${stamp}-${host}`);

  const report = await runJourney({ url, task, outDir });
  let ai = null;
  if (aiConfigured()) {
    try { ai = await diagnoseWithAi(report, report.screenshotPaths); }
    catch (err) { console.error('التشخيص الذكي فشل:', err.message); }
  }
  const { screenshotPaths, visibleText, ...rest } = report;
  const result = { ...rest, aiEnabled: aiConfigured(), ai };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(result, null, 2));

  console.log(`الموقع: ${report.title} (${report.finalUrl})`);
  console.log(`المهمة: ${report.mission.label}`);
  console.log(report.reached ? `وصلنا: ${report.reached} بعد ${report.clicks} ضغطات` : `تعثرنا: ${report.stuckPoint}`);
  console.log(`علامة الرحلة: ${report.score}/100`);
  console.log(`اللقطات والتقرير: ${outDir}`);
  if (!aiConfigured()) console.log('التشخيص الذكي غير مفعّل (لا مفتاح AI_API_KEY)');
  else if (ai) console.log('التشخيص الذكي:', JSON.stringify(ai, null, 2));
}

main().catch((err) => {
  console.error('فشل الفحص:', err.message);
  process.exit(1);
});
