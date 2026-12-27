// BASE=https://your-app node scripts/sim.js  (server needs EVAL_MODE=true)
import crypto from 'node:crypto';
const BASE = process.env.BASE || 'http://localhost:3000', near = { lat: 12.97, lng: 77.59 };
async function api(path, token, body, headers = {}) {
  const r = await fetch(BASE + path, { method: body ? 'POST' : 'GET', body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: { authorization: 'Bearer ' + token, ...headers } });
  return r.json();
}
const a = await api('/api/eval/actors', '', { riders: 100, restaurants: 10, customers: 20, near, rider_capacity: 2 });
const ping = () => Promise.all(a.riders.map(r => api(`/api/riders/${r.id}/location`, r.token,
  { lat: near.lat + (Math.random() - .5) / 50, lng: near.lng + (Math.random() - .5) / 50 })));
await ping();
const timer = setInterval(ping, 5000);
for (let i = 0; i < 200; i++) {
  const shop = a.restaurants[i % 10], c = a.customers[i % 20];
  const o = await api('/api/orders', c.token, { restaurant_id: shop.id, total: 250 }, { 'idempotency-key': crypto.randomUUID() });
  const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: 250 } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
  await api('/api/payments/webhook', '', raw, { 'x-signature': `t=${t},v1=${v1}` });
  for (const status of ['ACCEPTED', 'READY']) await api(`/api/orders/${o.id}/status`, shop.token, { status });
}
const taken = new Set();
let doubles = 0;
for (let round = 0; round < 10 && taken.size < 200; round++) {
  await new Promise(r => setTimeout(r, 1000));
  await Promise.all(a.riders.map(async r => {
    for (const f of (await api(`/api/riders/${r.id}/offers`, r.token)).offers) {
      const o = await api(`/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token, {});
      if (o.error) continue;
      if (taken.has(o.id)) doubles++;
      taken.add(o.id);
    }
  }));
}
clearInterval(timer);
console.log({ orders: 200, assigned: taken.size, doubleAssignments: doubles });
