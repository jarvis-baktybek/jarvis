// Адаптер ChatGPT Dot (ЭКСПЕРИМЕНТАЛЬНО, по умолчанию выключен).
// Официального API для потокового диалога с существующим персональным Dot нет. Единственный документированный путь —
// MCP Events: ChatGPT подписывается на события нашего MCP-сервера, получает поручение асинхронно и возвращает результат
// вызовом инструмента jarvis_submit_result. Голосовой диалог от этого не зависит. С реальным Dot не проверено.
import {createHmac, randomUUID, randomBytes, timingSafeEqual} from 'node:crypto';

const EVENT = 'jarvis.assignment.created';
const publicUrl = u => { try { const x = new URL(u); return x.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1|\[?f[cd])/i.test(x.hostname) && x.hostname.includes('.'); } catch { return false; } };

export function signWebhook(secret, id, ts, body) {      // Standard Webhooks
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  return 'v1,' + createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
}

export function createDot(cfg, store, {fetchImpl = fetch, clock = Date.now, allowPrivate = false} = {}) {
  const enabled = cfg.dot.enabled;
  const owner = () => cfg.users[0]?.id;
  const subs = new Map();
  const okUrl = u => allowPrivate || publicUrl(u);

  async function post(sub, payload) {
    const body = JSON.stringify(payload), id = 'msg_' + randomUUID(), ts = Math.floor(clock() / 1000);
    return fetchImpl(sub.url, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), body,
      headers: {'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': signWebhook(sub.secret, id, ts, body), 'X-MCP-Subscription-Id': sub.id}});
  }
  async function delegate(uid, text) {
    if (!enabled) throw new Error('dot_disabled');
    const d = store.load(uid), a = {id: randomUUID().slice(0, 8), text, status: subs.size ? 'отправлено' : 'ожидает подписки Dot', at: clock(), result: null, reported: false};
    d.dot.push(a); if (d.dot.length > 40) d.dot.shift(); store.save(uid);
    for (const sub of subs.values()) if (sub.uid === uid) {
      try { await post(sub, {eventId: 'evt_' + a.id, name: EVENT, timestamp: new Date(clock()).toISOString(), data: {assignment_id: a.id, text, reply_with_tool: 'jarvis_submit_result'}, cursor: null}); } catch { a.status = 'не доставлено'; store.save(uid); }
    }
    return a;
  }
  function news(uid, mark = false) {
    const d = store.load(uid), fresh = d.dot.filter(x => x.result && !x.reported);
    if (mark && fresh.length) { for (const x of fresh) x.reported = true; store.save(uid); }
    return fresh.map(x => `- Поручение «${x.text.slice(0, 120)}»: ${x.result.slice(0, 600)}`).join('\n');
  }
  function authorized(header) {
    const a = Buffer.from(String(header || '')), b = Buffer.from('Bearer ' + cfg.dot.token);
    return enabled && a.length === b.length && timingSafeEqual(a, b);
  }
  // JSON-RPC 2.0 поверх HTTP (минимальный MCP-сервер).
  async function rpc(msg) {
    const ok = result => ({jsonrpc: '2.0', id: msg.id, result}), err = (code, message, data) => ({jsonrpc: '2.0', id: msg.id ?? null, error: {code, message, data}});
    const uid = owner(), p = msg.params || {};
    switch (msg.method) {
      case 'initialize': return ok({protocolVersion: '2025-03-26', capabilities: {tools: {}, events: {}}, serverInfo: {name: 'jarvis-assignments', version: '3.0.0'}});
      case 'notifications/initialized': return null;
      case 'ping': return ok({});
      case 'tools/list': return ok({tools: [{name: 'jarvis_submit_result', description: 'Вернуть JARVIS результат выполнения поручения.',
        inputSchema: {type: 'object', properties: {assignment_id: {type: 'string'}, result: {type: 'string'}}, required: ['assignment_id', 'result']}}]});
      case 'tools/call': {
        if (p.name !== 'jarvis_submit_result') return err(-32602, 'unknown_tool');
        const d = store.load(uid), a = d.dot.find(x => x.id === p.arguments?.assignment_id);
        if (!a) return ok({content: [{type: 'text', text: 'Поручение не найдено.'}], isError: true});
        a.result = String(p.arguments.result || '').slice(0, 4000); a.status = 'выполнено'; a.reported = false; store.save(uid);
        return ok({content: [{type: 'text', text: 'Результат принят.'}]});
      }
      case 'events/list': return ok({events: [{name: EVENT, description: 'Пользователь JARVIS передал поручение ассистенту.', inputSchema: {type: 'object', properties: {}}}]});
      case 'events/subscribe': {
        if (p.name !== EVENT || p.delivery?.mode !== 'webhook' || !okUrl(p.delivery?.url) || !p.delivery?.secret) return err(-32602, 'invalid_subscription');
        const sub = {id: 'sub_' + randomUUID(), uid, url: p.delivery.url, secret: p.delivery.secret};
        const challenge = randomBytes(18).toString('base64url');
        try {
          const r = await post(sub, {type: 'verification', challenge});
          const echoed = await r.text();
          if (!r.ok || !echoed.includes(challenge)) return err(-32015, 'CallbackEndpointError', {reason: 'challenge_failed'});
        } catch { return err(-32015, 'CallbackEndpointError', {reason: 'timeout'}); }
        subs.set(sub.id, sub);
        return ok({id: sub.id, refreshBefore: new Date(clock() + 24 * 3600 * 1000).toISOString(), cursor: null, truncated: false});
      }
      case 'events/unsubscribe': subs.delete(p.id); return ok({});
      default: return msg.id == null ? null : err(-32601, 'method_not_found');
    }
  }
  return {enabled, delegate, news, rpc, authorized, _subs: subs};
}
