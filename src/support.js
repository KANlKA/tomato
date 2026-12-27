import { eta } from './orders.js';

export function delayReason(o) {
  const t = o.timeline, mins = from => (Date.now() - from) / 60000;
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NOT_APPLICABLE';
  if (!o.paid) return 'PAYMENT_PENDING';
  if (o.status === 'PLACED' && mins(t.PLACED) > 5) return 'RESTAURANT_NOT_ACCEPTING';
  if (o.status === 'ACCEPTED' && mins(t.ACCEPTED) > 15) return 'KITCHEN_DELAY';
  if (o.status === 'READY' && !o.rider_id && mins(t.READY) > 2) return 'NO_RIDER_AVAILABLE';
  if (o.status === 'READY' && o.rider_id && mins(t.READY) > 10) return 'PICKUP_DELAY';
  if (o.status === 'PICKED_UP' && mins(t.PICKED_UP) > 30) return 'TRANSIT_DELAY';
  return 'ON_TIME';
}
// The only tool the model has. Everything it can say comes from here.
const getStatus = o => ({ order_id: o.id, status: o.status, paid: o.paid, rider_assigned: !!o.rider_id, eta_seconds: eta(o), delay_reason: delayReason(o) });
const template = d => `Order ${d.order_id} is ${d.status}. ` + (d.eta_seconds ? `ETA about ${Math.ceil(d.eta_seconds / 60)} min. ` : '') + `Delay check: ${d.delay_reason}.`;

// Groq free plan (OpenAI-compatible API).
async function llm(question, o) {
  const tools = [{ type: 'function', function: { name: 'get_order_status', description: 'Real status of the customer order',
    parameters: { type: 'object', properties: {} } } }];
  const messages = [{ role: 'system', content: 'Answer briefly using only the tool result. Quote the status exactly. Never guess.' },
    { role: 'user', content: question }];
  const call = async tool_choice => {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer ' + process.env.GROQ_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.LLM_MODEL || 'openai/gpt-oss-120b', max_completion_tokens: 1000, tools, tool_choice, messages }) });
    if (!r.ok) throw new Error('LLM ' + r.status + ' ' + await r.text());
    return (await r.json()).choices[0].message;
  };
  const first = await call({ type: 'function', function: { name: 'get_order_status' } });
  const use = first.tool_calls[0];
  messages.push({ role: 'assistant', content: null, tool_calls: [use] },
    { role: 'tool', tool_call_id: use.id, content: JSON.stringify(getStatus(o)) });
  return (await call('none')).content || '';
}
export async function answer(question, o) {
  let text = '', source = 'llm';
  if (process.env.GROQ_API_KEY) try { text = await llm(question, o); } catch (e) { console.error(e.message); }
  const data = getStatus(o);
  // Guard: reject a reply that omits the real status.
  if (!text.includes(data.status)) { text = template(data); source = 'template'; }
  return { answer: text, source, data };
}
