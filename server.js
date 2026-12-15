'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { link, mkdir, unlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join, resolve } = require('node:path');
const { gzipSync } = require('node:zlib');

const page = readFileSync(join(__dirname, 'index.html'));
const gzipPage = gzipSync(page);
const etag = body => '"' + createHash('sha256').update(body).digest('hex') + '"';
const versions = { identity: etag(page), gzip: etag(gzipPage) };
const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'sha256-CJxEtJDGY6FIb9CRfBFQZDj5tIrexO+q4butJ4wzagQ='; frame-src https://yandex.ru https://yandex.com; base-uri 'none'; frame-ancestors 'none'; connect-src 'self'; form-action 'self'",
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


const remote = process.env.BOOKING_DB_URL;
const bookingKey = process.env.BOOKING_DB_KEY;
const bookingToken = process.env.BOOKING_DB_TOKEN;
const folder = resolve(process.env.BOOKING_DIR ?? join(__dirname, 'private-bookings'));
const windows = new Map();
const requestWindow = 10 * 60 * 1000;

function isRateLimited(request) {
  const now = Date.now();
  const address = process.env.RENDER
    ? request.headers['x-forwarded-for']?.split(',').at(-1)?.trim() ?? request.socket.remoteAddress
    : request.socket.remoteAddress;
  const entry = windows.get(address);
  if (entry?.endsAt > now) return ++entry.count > 8;
  if (windows.size >= 10000) {
    for (const [key, value] of windows) if (value.endsAt <= now) windows.delete(key);
    if (windows.size >= 10000) return true;
  }
  windows.set(address, { count: 1, endsAt: now + requestWindow });
  return false;
}

function parseBooking(body) {
  const id = typeof body?.id === 'string' ? body.id.toLowerCase() : '';
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const phone = typeof body?.phone === 'string' && /^[+0-9() .-]{10,28}$/.test(body.phone)
    ? body.phone.replace(/[^+\d]/g, '') : '';
  const date = body?.date || null;
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id) ||
      name.length < 2 || name.length > 80 || /[\x00-\x1f\x7f]/.test(name) ||
      !/^\+?\d{10,15}$/.test(phone) ||
      (date && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date))) return null;
  return { id, name, phone, preferred_date: date };
}

async function saveBooking(booking) {
  if (remote && bookingKey && bookingToken) {
    const response = await fetch(new URL('/rest/v1/booking_requests', remote), {
      method: 'POST',
      headers: {
        apikey: bookingKey,
        'Content-Type': 'application/json',
        'x-booking-token': bookingToken,
        Prefer: 'return=minimal'
      },
      body: JSON.stringify(booking),
      redirect: 'error',
      signal: AbortSignal.timeout(7000)
    });
    if (response.ok) return;
    if (response.status === 409 && (await response.json()).code === '23505') return;
    throw new Error('Booking storage refused request (' + response.status + ')');
  }

  if (process.env.RENDER || remote) throw new Error('Booking storage is not configured');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify({ ...booking, created_at: new Date().toISOString() }) + '\n',
      { flag: 'wx', mode: 0o600 });
    await link(temp, join(folder, booking.id + '.json'));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function handleBooking(request, response) {
  const reply = (status, message) => send(request, response, status, 'application/json; charset=utf-8',
    JSON.stringify({ message }), { 'Cache-Control': 'no-store' });

  if (request.headers['sec-fetch-site'] === 'cross-site' ||
      request.headers['content-type']?.split(';')[0] !== 'application/json') {
    request.resume();
    return reply(415, 'Обновите страницу и отправьте заявку через форму.');
  }
  if (isRateLimited(request)) {
    request.resume();
    return reply(429, 'Слишком много попыток. Попробуйте позже или позвоните.');
  }

  let raw = '';
  try {
    request.setEncoding('utf8');
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 2048) {
        request.resume();
        return reply(413, 'Слишком много данных для заявки.');
      }
    }
    const booking = parseBooking(JSON.parse(raw));
    if (!booking) return reply(400, 'Проверьте имя, номер телефона и дату.');
    try {
      await saveBooking(booking);
    } catch (error) {
      console.error('Booking could not be saved:', error.name);
      return reply(503, 'Заявку пока не удалось сохранить. Попробуйте ещё раз или позвоните.');
    }
    return reply(201, 'Заявка отправлена.');
  } catch {
    return reply(400, 'Проверьте поля и отправьте заявку ещё раз.');
  }
}

const server = createServer((request, response) => {
  const path = request.url.split('?', 1)[0];

  if (path === '/api/bookings' && request.method === 'POST') {
    void handleBooking(request, response);
    return;
  }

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

