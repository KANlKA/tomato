import http from 'node:http';
import crypto from 'node:crypto';
import { users, orders, idempotency, events, moveRider, isOnline } from './store.js';
import { id, fail, ApiError, sign, verify, hashPassword, point, safeEqual } from './lib.js';
import { getOrder, transition, view, subscribe, publish } from './orders.js';
import { startWorker, enqueue, offersFor, accept } from './dispatch.js';
import { answer, delayReason } from './support.js';

function makeUser(role, extra = {}) {
  const u = { id: id(role), role, capacity: 2, ...extra };
  users.set(u.id, u);
  return u;
}
const near = c => ({ lat: c.lat + (Math.random() - 0.5) / 100, lng: c.lng + (Math.random() - 0.5) / 100 });
const self = (user, riderId) => { if (user.id !== riderId) fail(403, 'FORBIDDEN', 'Not your rider account'); };
const byEmail = email => [...users.values()].find(u => u.email === email);
const creds = b => {
  if (typeof b.email !== 'string' || typeof b.password !== 'string' || b.password.length < 8)
    fail(400, 'VALIDATION_ERROR', 'email and password (8+ chars) required');
};
if (process.env.ADMIN_PASSWORD)
  makeUser('admin', { email: 'admin@tomato.local', salt: 'admin', hash: hashPassword(process.env.ADMIN_PASSWORD, 'admin') });

const hits = new Map(); // rate limit (login and support only)
function limit(key, max = 20) {
  const now = Date.now(), recent = (hits.get(key) || []).filter(t => now - t < 60000);
  if (recent.length >= max) fail(429, 'RATE_LIMITED', 'Too many requests');
  hits.set(key, [...recent, now]);
}

function createOrder({ user, body, req }) {
  const key = req.headers['idempotency-key'];
  if (!key) fail(400, 'VALIDATION_ERROR', 'Idempotency-Key header required');
  const slot = `${user.id}:${key}`, raw = JSON.stringify(body), seen = idempotency.get(slot);
  if (seen) {
    if (seen.raw !== raw) fail(422, 'IDEMPOTENCY_MISMATCH', 'Key reused with a different body');
    return [200, view(orders.get(seen.orderId))];
  }
  const restaurant = users.get(body.restaurant_id || body.restaurantId);
  if (restaurant?.role !== 'restaurant') fail(400, 'VALIDATION_ERROR', 'Valid restaurant_id required');
  const items = body.items || [];
  if (!Array.isArray(items)) fail(400, 'VALIDATION_ERROR', 'items must be an array');
  const total = body.total ?? body.amount ?? items.reduce((s, i) => s + i?.price * (i?.qty ?? i?.quantity ?? 1), 0);
  if (!Number.isFinite(total) || total <= 0) fail(400, 'VALIDATION_ERROR', 'total or priced items required');
  const drop = body.drop || body.delivery_location;
  const o = { id: id('ord'), status: 'PLACED', total, items, paid: false, customer_id: user.id, restaurant_id: restaurant.id,
    rider_id: null, pickup: restaurant.location, drop: drop ? point(drop, 'drop') : near(restaurant.location), timeline: { PLACED: Date.now() } };
  Object.defineProperty(o, 'tried', { value: new Set() }); // hidden from JSON
  orders.set(o.id, o);
  idempotency.set(slot, { raw, orderId: o.id });
  return [201, view(o)];
}

function webhook({ req, raw, body }) {
  const sig = Object.fromEntries(String(req.headers['x-signature'] || '').split(',').map(p => p.split('=')));
  const expected = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${sig.t}.${raw}`).digest('hex');
  if (!sig.v1 || !safeEqual(sig.v1, expected)) fail(401, 'BAD_SIGNATURE', 'Invalid signature');
  if (!(Math.abs(Date.now() / 1000 - Number(sig.t)) <= 300)) fail(401, 'STALE_SIGNATURE', 'Timestamp outside 5 minutes');
  if (!body.id || body.type !== 'payment.succeeded') fail(400, 'VALIDATION_ERROR', 'Unsupported event');
  if (events.has(body.id)) fail(409, 'REPLAYED_EVENT', 'Event already processed');
  const o = getOrder(body.data?.order_id);
  if (body.data.amount !== o.total) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match total');
  if (o.status === 'CANCELLED') fail(409, 'ORDER_CANCELLED', 'Order was cancelled');
  events.add(body.id);
  o.paid = true;
  publish(o, 'payment');
  return { received: true };
}

const ALL = ['customer', 'restaurant', 'rider', 'admin'];
// [method, path, allowed roles (null = public), handler]
const routes = [
  ['GET', '/health', null, () => ({ ok: true })],
  ['POST', '/api/auth/register', null, ({ body }) => {
    creds(body);
    if (!['customer', 'restaurant', 'rider'].includes(body.role)) fail(400, 'VALIDATION_ERROR', 'role must be customer, restaurant or rider');
    if (byEmail(body.email)) fail(409, 'EMAIL_TAKEN', 'Email already registered');
    const salt = id('s');
    const extra = { email: body.email, salt, hash: hashPassword(body.password, salt) };
    if (body.role === 'restaurant') extra.location = point(body.location);
    const u = makeUser(body.role, extra);
    return [201, { id: u.id, token: sign(u.id, u.role) }];
  }],
  ['POST', '/api/auth/login', null, ({ body, req }) => {
    limit('login:' + req.socket.remoteAddress);
    creds(body);
    const u = byEmail(body.email);
    if (!u || hashPassword(body.password, u.salt) !== u.hash) fail(401, 'UNAUTHORIZED', 'Wrong email or password');
    return { id: u.id, token: sign(u.id, u.role) };
  }],
  ['POST', '/api/eval/actors', null, ({ body }) => {
    if (process.env.EVAL_MODE !== 'true') fail(404, 'NOT_FOUND', 'Not found');
    const c = point(body.near, 'near');
    const make = (role, n = 0) => Array.from({ length: Math.min(Number(n) || 0, 1000) }, () => {
      const u = makeUser(role, { capacity: body.rider_capacity || 2, ...(role === 'restaurant' && { location: near(c) }) });
      return { id: u.id, token: sign(u.id, role), ...(role === 'rider' && { capacity: u.capacity }) };
    });
    return { riders: make('rider', body.riders), restaurants: make('restaurant', body.restaurants), customers: make('customer', body.customers) };
  }],
  ['POST', '/api/orders', ['customer'], createOrder],
  ['GET', '/api/orders/:id', ALL, ({ user, p }) => view(getOrder(p[0], user))],
  ['POST', '/api/orders/:id/status', ALL, ({ user, p, body }) => {
    if (!['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(body.status)) fail(400, 'VALIDATION_ERROR', 'Unknown status');
    const o = getOrder(p[0], user);
    transition(o, body.status, user);
    if (o.status === 'READY') enqueue(o.id);
    return view(o);
  }],
  ['GET', '/api/orders/:id/track', ['customer', 'admin'], ({ user, p, res }) => subscribe(getOrder(p[0], user), res)],
  ['POST', '/api/riders/:id/location', ['rider'], ({ user, p, body }) => {
    self(user, p[0]);
    moveRider(user, point(body));
    for (const o of orders.values()) if (o.rider_id === user.id && !['DELIVERED', 'CANCELLED'].includes(o.status)) publish(o, 'location');
    return { ok: true };
  }],
  ['GET', '/api/riders/:id/offers', ['rider'], ({ user, p }) => { self(user, p[0]); return { offers: offersFor(user.id) }; }],
  ['POST', '/api/riders/:id/offers/:offerId/accept', ['rider'], ({ user, p }) => { self(user, p[0]); return view(accept(user.id, p[1])); }],
  ['POST', '/api/payments/webhook', null, webhook],
  ['POST', '/api/support/ask', ['customer', 'admin'], ({ user, body }) => {
    limit('ask:' + user.id);
    if (typeof body.question !== 'string') fail(400, 'VALIDATION_ERROR', 'question required');
    const orderId = body.order_id || [...orders.values()].filter(o => o.customer_id === user.id).at(-1)?.id;
    return answer(body.question.slice(0, 500), getOrder(orderId, user));
  }],
  ['GET', '/api/ops/delays', ['admin'], () => ({
    delays: [...orders.values()].map(o => ({ order_id: o.id, reason: delayReason(o) })).filter(d => !['ON_TIME', 'NOT_APPLICABLE'].includes(d.reason)),
    riders_online: [...users.values()].filter(u => u.role === 'rider' && isOnline(u)).length })],
];

const spec = { openapi: '3.0.0', info: { title: 'Tomato Live', version: '1.0.0' },
  components: { securitySchemes: { jwt: { type: 'http', scheme: 'bearer' } } }, paths: {} };
const example = { register: { email: 'a@b.com', password: 'password123', role: 'customer' }, login: { email: 'a@b.com', password: 'password123' },
  actors: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } }, orders: { restaurant_id: '', total: 250 },
  status: { status: 'ACCEPTED' }, location: { lat: 12.97, lng: 77.59 }, ask: { question: 'Where is my order?' },
  webhook: { id: 'evt_1', type: 'payment.succeeded', data: { order_id: '', amount: 250 } } };
for (const [method, path, roles] of routes) {
  const url = path.replace(/:(\w+)/g, '{$1}'), body = method === 'POST' && example[path.split('/').at(-1)];
  const parameters = [...path.matchAll(/:(\w+)/g)].map(m => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
  const header = name => parameters.push({ name, in: 'header', required: true, schema: { type: 'string' } });
  if (path === '/api/orders') header('Idempotency-Key');
  if (path.endsWith('webhook')) header('X-Signature');
  (spec.paths[url] ||= {})[method.toLowerCase()] = {
    summary: roles ? 'Roles: ' + roles.join(', ') : 'Public', security: roles ? [{ jwt: [] }] : [], parameters,
    ...(body && { requestBody: { content: { 'application/json': { schema: { type: 'object' }, example: body } } } }),
    responses: { 200: { description: 'OK' }, default: { description: '{ error: { code, message } }' } } };
}
const CDN = 'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.17.14/swagger-ui';
const docs = `<!doctype html><title>Docs</title><link rel=stylesheet href=${CDN}.css><div id=d></div><script src=${CDN}-bundle.js></script><script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#d'})</script>`;

const send = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };

export const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/openapi.json') return send(res, 200, spec);
    if (url.pathname === '/docs' || url.pathname === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(docs);
    let p;
    const route = routes.find(r => r[0] === req.method && (p = url.pathname.match('^' + r[1].replace(/:\w+/g, '([^/]+)') + '$')));
    if (!route) fail(404, 'NOT_FOUND', 'No such route');
    const [, , roles, handler] = route;
    let user;
    if (roles) {
      const claims = verify(req.headers.authorization?.replace('Bearer ', '') || url.searchParams.get('token') || '');
      user = users.get(claims.sub);
      if (!user) fail(401, 'UNAUTHORIZED', 'Unknown user');
      if (!roles.includes(user.role)) fail(403, 'FORBIDDEN', 'Role not allowed');
    }
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 1e5) fail(413, 'TOO_LARGE', 'Body too large'); }
    let body = {};
    try { if (raw) body = JSON.parse(raw); } catch { fail(400, 'VALIDATION_ERROR', 'Invalid JSON'); }
    if (!body || typeof body !== 'object') fail(400, 'VALIDATION_ERROR', 'JSON object required');
    const out = await handler({ req, res, user, body, raw, p: p.slice(1) });
    if (res.headersSent) return;
    Array.isArray(out) ? send(res, ...out) : send(res, 200, out);
  } catch (e) {
    if (!(e instanceof ApiError)) console.error(e);
    send(res, e.status || 500, { error: { code: e.code || 'INTERNAL', message: e instanceof ApiError ? e.message : 'Server error' } });
  }
});
startWorker().unref();
if (process.argv[1]?.endsWith('server.js')) server.listen(process.env.PORT || 3000, () => console.log('listening'));
