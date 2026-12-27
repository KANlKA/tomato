import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
process.env.EVAL_MODE = 'true';
process.env.OFFER_MS = '1500';
const { server } = await import('../src/server.js');

test('late accept, parallel accept, webhook security, state machine', async t_ => {
  await new Promise(r => server.listen(0, r));
  t_.after(() => server.close());
  const base = 'http://localhost:' + server.address().port;
  const api = async (path, token, body, headers = {}) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
      headers: { authorization: 'Bearer ' + token, ...headers } });
    return { code: r.status, ...(await r.json()) };
  };
  const near = { lat: 12.97, lng: 77.59 }, sleep = ms => new Promise(r => setTimeout(r, ms));
  const a = await api('/api/eval/actors', '', { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
  const [rider] = a.riders, [shop] = a.restaurants, [cust] = a.customers;
  await api(`/api/riders/${rider.id}/location`, rider.token, near);
  const make = key => api('/api/orders', cust.token, { restaurant_id: shop.id, total: 100 }, { 'idempotency-key': key });
  const o = await make('k1');
  assert.equal((await make('k1')).id, o.id);
  const status = s => api(`/api/orders/${o.id}/status`, shop.token, { status: s });
  assert.equal((await status('ACCEPTED')).code, 409); // unpaid

  const raw = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: o.id, amount: 100 } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex');
  const pay = sig => api('/api/payments/webhook', '', raw, { 'x-signature': `t=${t},v1=${sig}` });
  assert.equal((await pay('0'.repeat(64))).code, 401);
  assert.equal((await pay(v1)).code, 200);
  assert.equal((await pay(v1)).code, 409);
  assert.equal((await status('DELIVERED')).code, 409);
  await status('ACCEPTED');
  await status('READY');
  await sleep(300);
  const offers = async () => (await api(`/api/riders/${rider.id}/offers`, rider.token)).offers;
  const take = f => api(`/api/riders/${rider.id}/offers/${f.offer_id}/accept`, rider.token, {});
  const [first] = await offers();
  await sleep(1700);
  assert.equal((await take(first)).code, 409); // too late
  await sleep(2600);
  const [second] = await offers();
  const both = await Promise.all([take(second), take(second)]);
  assert.deepEqual(both.map(r => r.rider_id), [rider.id, rider.id]); // retry is idempotent
  const ask = await api('/api/support/ask', cust.token, { question: 'where is my order?' });
  assert.match(ask.answer, /READY/);
});
