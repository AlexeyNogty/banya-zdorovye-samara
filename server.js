'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');

const page = readFileSync(join(__dirname, 'index.html'));
const version = '"' + createHash('sha256').update(page).digest('hex') + '"';
const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'sha256-ErDEptMvKgVMbUupBP51Ai/Pqy+5PPdOpFDY6czKhxQ='; frame-src https://yandex.ru https://yandex.com; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Content-Type-Options': 'nosniff'
};

function send(request, response, status, type, body, headers = {}) {
  response.writeHead(status, {
    ...securityHeaders,
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    ...headers
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}

const server = createServer((request, response) => {
  const path = request.url.split('?', 1)[0];

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    send(request, response, 405, 'text/plain; charset=utf-8', 'Метод не поддерживается.', { Allow: 'GET, HEAD' });
    return;
  }

  if (path === '/healthz') {
    send(request, response, 200, 'application/json; charset=utf-8', '{"status":"ok"}', { 'Cache-Control': 'no-store' });
    return;
  }

  if (path === '/favicon.ico') {
    response.writeHead(204, securityHeaders);
    response.end();
    return;
  }

  if (path !== '/' && path !== '/index.html') {
    send(request, response, 404, 'text/plain; charset=utf-8', 'Страница не найдена.');
    return;
  }

  const cacheHeaders = { 'Cache-Control': 'public, max-age=300', ETag: version };
  if (request.headers['if-none-match'] === version) {
    response.writeHead(304, { ...securityHeaders, ...cacheHeaders });
    response.end();
    return;
  }

  send(request, response, 200, 'text/html; charset=utf-8', page, cacheHeaders);
});

const port = Number(process.env.PORT ?? 3000);
server.listen(port, process.env.HOST ?? '0.0.0.0', () => {
  console.log('Bathhouse website listening on port ' + server.address().port);
});

