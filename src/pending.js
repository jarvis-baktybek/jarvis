// Шлюз подтверждений. Любое изменение данных проходит через него:
//   propose → (пользователь слышит параметры) → confirm в СЛЕДУЮЩЕЙ реплике → одноразовое выполнение.
// Это техническая блокировка, а не инструкция в промпте: у модели нет инструмента записи в Битрикс24.
import {randomUUID} from 'node:crypto';
import {paramsHash} from './bitrix.js';

export function createGate({ttlMs = 300000, minAgeMs = 800, clock = Date.now} = {}) {
  const pending = new Map();   // uid -> запись
  const executed = new Map();  // confirmationId -> результат (защита от повторов)

  function get(uid) {
    const p = pending.get(uid);
    if (!p) return null;
    if (p.expires <= clock()) { pending.delete(uid); return null; }
    return p;
  }
  function propose(uid, turnId, action) {
    const prev = pending.get(uid);
    const p = {
      id: randomUUID(), uid, turnId, action: Object.freeze(structuredClone(action)),
      hash: paramsHash(action), created: clock(), expires: clock() + ttlMs,
      announcedAt: null, stage: action.destructive ? 'first' : 'final', replaced: prev?.id || null
    };
    pending.set(uid, p);   // предыдущая заявка и её возможное подтверждение аннулируются
    return p;
  }
  // Вызывается, когда ответ с параметрами действительно отправлен пользователю.
  function markAnnounced(uid, turnId) {
    const p = pending.get(uid);
    if (p && p.turnId === turnId && p.announcedAt == null) p.announcedAt = clock();
  }
  // Конец реплики, в которой поручение не подтвердили и не меняли. Оно ждёт ещё одну реплику (на уточняющий вопрос),
  // после чего отменяется — чтобы случайное «да» в обычном разговоре спустя время ничего не выполнило.
  function idle(uid, turnId) {
    const p = pending.get(uid);
    if (!p || p.turnId === turnId) return null;
    p.idleTurns = (p.idleTurns || 0) + 1;
    if (p.idleTurns < 2) return null;
    pending.delete(uid);
    return p;
  }
  function cancel(uid) {
    const p = get(uid);
    pending.delete(uid);
    return p;
  }
  // Возвращает {ok, reason} либо {ok:true, pending} — запись изъята и больше не может быть выполнена повторно.
  function take(uid, turnId) {
    const p = pending.get(uid);
    if (!p) return {ok: false, reason: 'nothing_pending'};
    if (p.expires <= clock()) { pending.delete(uid); return {ok: false, reason: 'expired'}; }
    if (p.turnId === turnId) return {ok: false, reason: 'same_turn'};           // модель не может подтвердить сама себе
    if (p.announcedAt == null) return {ok: false, reason: 'not_announced'};            // пользователь ещё не слышал параметры
    if (clock() - p.announcedAt < minAgeMs) return {ok: false, reason: 'too_fast'};
    if (p.hash !== paramsHash(p.action)) { pending.delete(uid); return {ok: false, reason: 'params_changed'}; }
    if (p.stage === 'first') {                                                    // удаление: нужно второе явное подтверждение
      p.stage = 'final'; p.turnId = turnId; p.announcedAt = null; p.expires = clock() + ttlMs;
      return {ok: false, reason: 'second_confirmation_required', pending: p};
    }
    pending.delete(uid);
    return {ok: true, pending: p};
  }
  function remember(id, result) {
    executed.set(id, result);
    if (executed.size > 500) executed.delete(executed.keys().next().value);
  }
  return {get, propose, markAnnounced, idle, cancel, take, remember, wasExecuted: id => executed.get(id) || null};
}
