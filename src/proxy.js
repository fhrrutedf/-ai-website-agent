'use strict';

// بعض بروكسيات الخروج في بيئات الاستضافة تعترض TLS وتغلق اتصال
// Chromium لأنه لا يرسل مصادقة البروكسي مسبقاً. الحل: بروكسي تحويل
// محلي صغير على 127.0.0.1 يضيف ترويسة المصادقة من متغيرات البيئة
// ويمرّر النفق. بيانات الدخول لا تُكتب ولا تُطبع أبداً.

const http = require('node:http');
const net = require('node:net');

function startLocalProxyForwarder(upstreamUrl) {
  return new Promise((resolve, reject) => {
    const auth = 'Basic ' + Buffer.from(
      `${decodeURIComponent(upstreamUrl.username)}:${decodeURIComponent(upstreamUrl.password)}`,
    ).toString('base64');
    const upstreamPort = Number(upstreamUrl.port || 3128);

    const server = http.createServer();
    server.on('connect', (req, socket) => {
      const upstream = net.connect(upstreamPort, upstreamUrl.hostname, () => {
        upstream.write(
          `CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\n` +
          `Proxy-Authorization: ${auth}\r\n\r\n`,
        );
      });

      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        const status = parseInt(buf.subarray(0, end).toString().split(' ')[1], 10);
        upstream.removeListener('data', onData);
        if (status !== 200) {
          socket.end(`HTTP/1.1 ${status} Proxy Error\r\n\r\n`);
          upstream.end();
          return;
        }
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (buf.length > end + 4) socket.write(buf.subarray(end + 4));
        socket.pipe(upstream);
        upstream.pipe(socket);
      };

      upstream.on('data', onData);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server: `http://127.0.0.1:${server.address().port}`,
        close: () => server.close(),
      });
    });
  });
}

module.exports = { startLocalProxyForwarder };
