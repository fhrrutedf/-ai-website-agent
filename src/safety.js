'use strict';

// حماية SSRF: الوكيل يفتح روابط من المستخدم، فلا يجوز أن يصل
// لعناوين داخلية أو لخدمات الشبكة المحلية على الخادم.

const dns = require('node:dns').promises;
const net = require('node:net');

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true; // link-local
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast + reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return (
      lower === '::1' ||
      lower.startsWith('fe8') || lower.startsWith('fe9') ||
      lower.startsWith('fea') || lower.startsWith('feb') ||
      lower.startsWith('fc') || lower.startsWith('fd') ||
      lower.startsWith('::ffff:127.') || lower.startsWith('::ffff:10.') ||
      lower.startsWith('::ffff:192.168.')
    );
  }
  return true; // ما لا نعرفه نمنعه
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|intranet|home|lan)$/i;

// يتحقق من الرابط قبل فتحه: بروتوكول، منفذ، وحلّ DNS فعلي للعنوان
async function assertPublicUrl(raw) {
  let url;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error('الرابط غير صالح');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('نقبل روابط http وhttps فقط');
  }
  if (url.port && !['80', '443'].includes(url.port)) {
    throw new Error('المنافذ غير القياسية ممنوعة');
  }
  const host = url.hostname.toLowerCase();
  if (BLOCKED_NAMES.test(host)) throw new Error('عناوين داخلية ممنوعة');

  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('عناوين داخلية ممنوعة');
    return url;
  }

  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw new Error('تعذّر حلّ اسم النطاق، تأكد من الرابط');
  }
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new Error('هذا النطاق يشير لعنوان داخلي، ممنوع');
  }
  return url;
}

// فحص سريع لطلبات الصفحة الفرعية أثناء التصفح (صور، سكربتات، إعادة توجيه).
// لا يحلّ DNS لكل طلب حتى لا يبطئ الفحص، لكنه يوقف العناوين الداخلية الصريحة.
function isBlockedRequest(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!['http:', 'https:', 'data:', 'blob:'].includes(url.protocol)) return true;
    if (url.protocol === 'data:' || url.protocol === 'blob:') return false;
    const host = url.hostname.toLowerCase();
    if (BLOCKED_NAMES.test(host)) return true;
    if (net.isIP(host) && isPrivateIp(host)) return true;
    return false;
  } catch {
    return true;
  }
}

module.exports = { assertPublicUrl, isBlockedRequest, isPrivateIp };
