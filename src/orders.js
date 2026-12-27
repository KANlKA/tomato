import { orders, users, offers } from './store.js';
import { fail, km } from './lib.js';

const NEXT = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [] };
const WHO = { ACCEPTED: ['restaurant'], READY: ['restaurant'], PICKED_UP: ['rider'], DELIVERED: ['rider'], CANCELLED: ['customer', 'restaurant'] };
const subscribers = new Map(); // orderId -> Set of SSE responses

export const canSee = (user, o) => user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id);
export function getOrder(orderId, user) {
  const o = orders.get(orderId);
  if (!o) fail(404, 'NOT_FOUND', 'Order not found');
  if (user && !canSee(user, o)) fail(403, 'FORBIDDEN', 'Not your order');
  return o;
}
export function eta(o) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return null;
  const rider = users.get(o.rider_id);
  const travel = (a, b) => km(a, b) / 20 * 3600; // assume 20 km/h
  if (o.status === 'PICKED_UP') return Math.round(travel(rider?.location || o.pickup, o.drop));
  const since = o.timeline.ACCEPTED || Date.now();
  const prep = o.status === 'READY' ? 0 : Math.max(60, 900 - (Date.now() - since) / 1000);
  const toPickup = rider?.location ? travel(rider.location, o.pickup) : 300;
  return Math.round(Math.max(prep, toPickup) + travel(o.pickup, o.drop));
}
export const view = o => ({ ...o, eta_seconds: eta(o), rider_location: users.get(o.rider_id)?.location || null });

const frame = (o, type) => `event: ${type}\ndata: ${JSON.stringify(view(o))}\n\n`;
export function publish(o, type) {
  for (const res of subscribers.get(o.id) || []) res.write(frame(o, type));
}
export function subscribe(o, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  if (!subscribers.has(o.id)) subscribers.set(o.id, new Set());
  subscribers.get(o.id).add(res);
  res.write(frame(o, 'snapshot'));
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  res.on('close', () => { clearInterval(beat); subscribers.get(o.id).delete(res); });
}
export function transition(o, to, user) {
  if (!NEXT[o.status].includes(to)) fail(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
  if (user.role !== 'admin' && (!WHO[to].includes(user.role) || !canSee(user, o))) fail(403, 'FORBIDDEN', 'Not allowed');
  if (to === 'CANCELLED' && user.role === 'customer' && o.status === 'READY') fail(409, 'ILLEGAL_TRANSITION', 'Food is already prepared');
  if (to === 'ACCEPTED' && !o.paid) fail(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
  if (to === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider assigned');
  o.status = to;
  o.timeline[to] = Date.now();
  if (to === 'CANCELLED') for (const f of offers.values()) if (f.order_id === o.id && f.state === 'PENDING') f.state = 'CANCELLED';
  publish(o, 'status');
}
