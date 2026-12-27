import { orders, users, offers, ridersNear, isOnline } from './store.js';
import { id, fail, km } from './lib.js';
import { publish } from './orders.js';

const OFFER_MS = Number(process.env.OFFER_MS || 30000), RADIUS = Number(process.env.RADIUS_KM || 5);
const queue = new Map(); // orderId -> earliest time to process
export const enqueue = (orderId, delay = 0) => queue.set(orderId, Date.now() + delay);

const active = riderId => [...orders.values()].filter(o => o.rider_id === riderId && !['DELIVERED', 'CANCELLED'].includes(o.status)).length;
const pending = riderId => [...offers.values()].filter(f => f.rider_id === riderId && f.state === 'PENDING').length;

function dispatch(o) {
  if (o.status !== 'READY' || o.rider_id) return;
  const free = ridersNear(o.pickup, RADIUS)
    .filter(r => km(r.location, o.pickup) <= RADIUS && active(r.id) + pending(r.id) < r.capacity)
    .sort((a, b) => km(a.location, o.pickup) - km(b.location, o.pickup));
  const rider = free.find(r => !o.tried.has(r.id));
  if (!rider) { o.tried.clear(); return enqueue(o.id, 2000); } // start another round later
  const offer = { offer_id: id('off'), order_id: o.id, rider_id: rider.id, state: 'PENDING', expires: Date.now() + OFFER_MS };
  offers.set(offer.offer_id, offer);
  o.tried.add(rider.id);
}
function expire() {
  for (const f of offers.values()) {
    if (f.state === 'PENDING' && Date.now() >= f.expires) { f.state = 'EXPIRED'; enqueue(f.order_id); }
  }
}
// The worker: runs outside any HTTP request and drains the queue.
export function startWorker() {
  return setInterval(() => {
    expire();
    for (const [orderId, at] of queue) {
      if (at > Date.now()) continue;
      queue.delete(orderId);
      dispatch(orders.get(orderId));
    }
  }, 100);
}
export const offersFor = riderId => {
  expire();
  return [...offers.values()].filter(f => f.rider_id === riderId && f.state === 'PENDING').map(({ offer_id, order_id }) => ({ offer_id, order_id }));
};
// No await in here, so two parallel accepts can never interleave.
export function accept(riderId, offerId) {
  expire();
  const f = offers.get(offerId);
  if (!f || f.rider_id !== riderId) fail(404, 'NOT_FOUND', 'Offer not found');
  const o = orders.get(f.order_id);
  if (f.state === 'ACCEPTED') return o; // safe retry
  if (f.state !== 'PENDING') fail(409, 'OFFER_' + f.state, 'Offer is no longer open');
  if (o.status !== 'READY' || o.rider_id) fail(409, 'ORDER_UNAVAILABLE', 'Order already taken or closed');
  const rider = users.get(riderId);
  if (!isOnline(rider) || active(riderId) >= rider.capacity) fail(409, 'RIDER_UNAVAILABLE', 'Offline or at capacity');
  f.state = 'ACCEPTED';
  o.rider_id = riderId;
  publish(o, 'assigned');
  return o;
}
