'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { gzipSync } = require('node:zlib');

const page = readFileSync(join(__dirname, 'index.html'));
const gzipPage = gzipSync(page);
const etag = body => '"' + createHash('sha256').update(body).digest('hex') + '"';
const versions = { identity: etag(page), gzip: etag(gzipPage) };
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

function selectEncoding(header = '') {
  const qualities = new Map(header.split(',').map(entry => {
    const [encoding, ...parameters] = entry.trim().toLowerCase().split(';');
    const quality = parameters.map(part => part.trim()).find(part => part.startsWith('q='));
    return [encoding.trim(), quality === undefined ? 1 : Number(quality.slice(2))];
  }));
  const gzip = qualities.get('gzip') ?? qualities.get('*') ?? 0;
  if (gzip > 0 && gzip >= (qualities.get('identity') ?? gzip)) return 'gzip';
  return (qualities.get('identity') ?? (qualities.get('*') === 0 ? 0 : 1)) > 0
    ? 'identity'
    : null;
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

  const encoding = selectEncoding(request.headers['accept-encoding']);
  if (encoding === null) {
    send(request, response, 406, 'text/plain; charset=utf-8', 'Формат ответа недоступен.', {
      Vary: 'Accept-Encoding'
    });
    return;
  }

  const body = encoding === 'gzip' ? gzipPage : page;
  const version = versions[encoding];
  const cacheHeaders = { 'Cache-Control': 'public, max-age=60', ETag: version, Vary: 'Accept-Encoding' };
  const validators = request.headers['if-none-match']?.split(',') ?? [];
  if (validators.some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === version)) {
    response.writeHead(304, { ...securityHeaders, ...cacheHeaders });
    response.end();
    return;
  }

  const headers = encoding === 'gzip' ? { ...cacheHeaders, 'Content-Encoding': 'gzip' } : cacheHeaders;
  send(request, response, 200, 'text/html; charset=utf-8', body, headers);
});

const port = Number(process.env.PORT ?? 3000);
server.listen(port, process.env.HOST ?? '0.0.0.0', () => {
  console.log('Bathhouse website listening on port ' + server.address().port);
});

