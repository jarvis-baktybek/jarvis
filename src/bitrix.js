// Доступ к Битрикс24. Два исполнителя: напрямую через входящий вебхук или через воркфлоу n8n «JARVIS 3.0 — Executor».
// Здесь же жёсткие списки разрешённых методов: чтение доступно модели, запись — только шлюзу подтверждений.
import {createHash} from 'node:crypto';

export const READ_METHODS = new Set([
  'user.get', 'user.current', 'department.get',
  'tasks.task.list', 'tasks.task.get', 'task.commentitem.getlist', 'sonet_group.get',
  'crm.lead.list', 'crm.lead.get', 'crm.deal.list', 'crm.deal.get',
  'crm.contact.list', 'crm.contact.get', 'crm.company.list', 'crm.company.get',
  'crm.status.list', 'crm.dealcategory.list', 'crm.dealcategory.stage.list', 'crm.category.list',
  'crm.activity.list', 'crm.item.list', 'crm.item.get', 'crm.timeline.comment.list',
  'calendar.event.get', 'calendar.event.getbyid', 'calendar.section.get', 'im.recent.list', 'im.counters.get', 'im.dialog.messages.get',
  'crm.dealcategory.default.get', 'crm.currency.list'
]);
export const WRITE_METHODS = new Set([
  'tasks.task.add', 'tasks.task.update', 'tasks.task.complete', 'tasks.task.delete', 'task.commentitem.add',
  'im.message.add',
  'crm.lead.add', 'crm.lead.update', 'crm.lead.delete', 'crm.deal.add', 'crm.deal.update', 'crm.deal.delete',
  'crm.contact.add', 'crm.contact.update', 'crm.contact.delete', 'crm.company.add', 'crm.company.update', 'crm.company.delete',
  'crm.timeline.comment.add', 'calendar.event.add', 'calendar.event.update', 'calendar.event.delete'
]);

export class BitrixError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}
const WRITE_TOKEN = Symbol('write-allowed');

export function createBitrix(cfg, {fetchImpl = fetch, clock = Date.now} = {}) {
  let rosterCache = null;

  async function transport(method, params, meta) {
    const signal = AbortSignal.timeout(cfg.bitrix.timeoutMs);
    let r;
    try {
      if (cfg.executor === 'n8n') {
        r = await fetchImpl(cfg.bitrix.n8nUrl, {
          method: 'POST', redirect: 'error', signal,
          headers: {'Content-Type': 'application/json', [cfg.bitrix.n8nHeader]: cfg.bitrix.n8nSecret},
          body: JSON.stringify({method, params, write: !!meta.write, confirmation_id: meta.confirmationId || null, user: meta.user || null})
        });
      } else if (cfg.executor === 'bitrix') {
        r = await fetchImpl(`${cfg.bitrix.webhook}/${method}.json`, {
          method: 'POST', redirect: 'error', signal,
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify(params)
        });
      } else throw new BitrixError('crm_not_configured');
    } catch (e) {
      if (e instanceof BitrixError) throw e;
      throw new BitrixError(e.name === 'TimeoutError' ? 'crm_timeout' : 'crm_unreachable');
    }
    let j = null;
    try { j = await r.json(); } catch {}
    if (!r.ok || !j || j.error) {
      // В ответ модели и пользователю уходит только код ошибки, без адресов и ключей.
      const detail = String(j?.error || `http_${r.status}`).slice(0, 80) + (j?.error_description ? ': ' + String(j.error_description).slice(0, 160) : '');
      // В журнал — только метод и ответ Битрикс24 (без адреса вебхука и без содержимого запроса), чтобы отказ можно было разобрать.
      if (!process.env.NODE_TEST_CONTEXT) console.error(`Битрикс24 отклонил ${method}: ${detail}`);
      throw new BitrixError('crm_error', detail);
    }
    return j;
  }

  async function read(method, params = {}, meta = {}) {
    const m = String(method || '').toLowerCase();
    if (!READ_METHODS.has(m)) throw new BitrixError('method_not_allowed', m);
    return transport(m, params, {...meta, write: false});
  }
  // Запись возможна только с токеном, который есть у шлюза подтверждений (см. pending.js / tools.js).
  async function write(token, method, params, meta) {
    if (token !== WRITE_TOKEN) throw new BitrixError('write_not_confirmed');
    const m = String(method || '').toLowerCase();
    if (!WRITE_METHODS.has(m)) throw new BitrixError('method_not_allowed', m);
    if (!meta?.confirmationId) throw new BitrixError('write_not_confirmed');
    return transport(m, params, {...meta, write: true});
  }

  async function roster(force = false) {
    if (!force && rosterCache && clock() - rosterCache.at < 10 * 60 * 1000) return rosterCache.list;
    const list = [];
    for (let start = 0, guard = 0; guard < 20; guard++) {
      const j = await read('user.get', {FILTER: {ACTIVE: true, USER_TYPE: 'employee'}, start});
      for (const u of j.result || []) {
        list.push({id: Number(u.ID), first: String(u.NAME || '').trim(), last: String(u.LAST_NAME || '').trim(),
          middle: String(u.SECOND_NAME || '').trim(), position: String(u.WORK_POSITION || '').trim()});
      }
      if (j.next == null) break;
      start = j.next;
    }
    rosterCache = {at: clock(), list: list.filter(u => u.id && (u.first || u.last))};
    return rosterCache.list;
  }
  // Кто владелец вебхука — от его имени Битрикс24 выполняет запросы.
  let meCache = null;
  async function me() {
    if (meCache) return meCache;
    const j = await read('user.current', {});
    const id = Number(j?.result?.ID);
    if (id) meCache = id;
    return id || null;
  }
  return {read, write, roster, me, executor: cfg.executor, ready: cfg.executor !== 'none'};
}
export const fullName = u => [u.first, u.last].filter(Boolean).join(' ');
export const paramsHash = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
export {WRITE_TOKEN as _WRITE_TOKEN};
