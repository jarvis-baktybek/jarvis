// Память ассистента: краткосрочный контекст, сжатая история, долгосрочные факты, разговорные имена, история поручений.
// В модель уходит не вся история, а: сводка + последние реплики + релевантные факты.
import {randomUUID} from 'node:crypto';
import {norm, stem} from './names.js';

const KEEP_RECENT = 12, COMPACT_AT = 24, MAX_FACTS = 300, MAX_ACTIONS = 60;

export function createMemory(store, {summarize = null, clock = Date.now} = {}) {
  const compacting = new Set();

  function addTurn(uid, user, assistant, extra = {}) {
    const CUT = ' [ответ прерван пользователем]';
    const d = store.load(uid);
    if (user) d.recent.push({role: 'user', content: String(user).slice(0, 2000), at: clock()});
    if (assistant) d.recent.push({role: 'assistant', content: String(assistant).slice(0, 2000) + (extra.interrupted ? CUT : ''), at: clock()});
    store.save(uid);
    if (d.recent.length >= COMPACT_AT) void compact(uid);
  }

  // Сжатие: старые реплики превращаются в сводку. При сбое модели используется механическое усечение — факты не теряются молча.
  async function compact(uid) {
    if (compacting.has(uid)) return;
    compacting.add(uid);
    try {
      const d = store.load(uid);
      if (d.recent.length < COMPACT_AT) return;
      const old = d.recent.slice(0, d.recent.length - KEEP_RECENT);
      let summary = '';
      if (summarize) { try { summary = await summarize(d.summary, old); } catch {} }
      if (!summary) {
        summary = (d.summary + '\n' + old.map(m => (m.role === 'user' ? 'П: ' : 'Д: ') + m.content.slice(0, 160)).join('\n')).slice(-3500);
      }
      const fresh = store.load(uid);
      fresh.summary = summary.slice(0, 4000);
      fresh.recent = fresh.recent.slice(old.length);
      store.save(uid);
    } finally { compacting.delete(uid); }
  }

  // Новый разговор (страница открыта или обновлена): история реплик и сводка стираются.
  // Долгосрочное — факты «запомни…» и разговорные имена — остаётся.
  function resetConversation(uid) {
    const d = store.load(uid);
    d.recent = []; d.summary = ''; d.sessionStart = clock();
    store.save(uid);
  }

  const CUT = ' [ответ прерван пользователем]';
  // Клиент сообщает, что прошлый ответ был оборван на слух (сервер к тому моменту мог уже всё отдать).
  function markInterrupted(uid) {
    const d = store.load(uid), last = d.recent.at(-1);
    if (last?.role === 'assistant' && !last.content.endsWith(CUT)) { last.content += CUT; store.save(uid); }
  }

  function remember(uid, text, category = 'general') {
    const d = store.load(uid);
    const t = String(text || '').trim().slice(0, 400);
    if (!t) return null;
    const same = d.facts.find(f => norm(f.text) === norm(t));
    if (same) { same.at = clock(); store.save(uid); return same; }
    const fact = {id: randomUUID().slice(0, 8), text: t, category: String(category || 'general').slice(0, 30), at: clock()};
    d.facts.push(fact);
    if (d.facts.length > MAX_FACTS) d.facts.splice(0, d.facts.length - MAX_FACTS);
    store.save(uid);
    return fact;
  }
  function updateFact(uid, id, text) {
    const d = store.load(uid), f = d.facts.find(x => x.id === id);
    if (!f) return null;
    f.text = String(text).trim().slice(0, 400); f.at = clock(); store.save(uid);
    return f;
  }
  function forget(uid, query) {
    const d = store.load(uid), q = norm(query);
    const hit = f => f.id === query || (q && words(q).every(w => norm(f.text).includes(stem(w))));
    const removed = d.facts.filter(hit);
    d.facts = d.facts.filter(f => !hit(f));
    for (const [k, v] of Object.entries(d.aliases)) if (q && (k === q || norm(v.name).includes(q))) { removed.push({id: 'alias:' + k, text: `${k} → ${v.name}`}); delete d.aliases[k]; }
    store.save(uid);
    return removed;
  }
  const words = s => norm(s).split(' ').filter(w => w.length > 2);
  function relevantFacts(uid, query, limit = 25) {
    const d = store.load(uid);
    if (d.facts.length <= limit) return d.facts;
    const q = words(query).map(stem);
    return d.facts.map(f => ({f, s: q.filter(w => norm(f.text).includes(w)).length * 10 + f.at / 1e13}))
      .sort((a, b) => b.s - a.s).slice(0, limit).map(x => x.f);
  }
  function saveAlias(uid, alias, user) {
    const d = store.load(uid), key = norm(alias);
    if (!key || !user?.id) return false;
    d.aliases[key] = {id: user.id, name: user.name};
    d.aliases[stem(key)] = {id: user.id, name: user.name};
    store.save(uid);
    return true;
  }
  function logAction(uid, entry) {
    const d = store.load(uid);
    d.actions.push({at: clock(), ...entry});
    if (d.actions.length > MAX_ACTIONS) d.actions.splice(0, d.actions.length - MAX_ACTIONS);
    store.save(uid);
  }

  // Контекст для модели на текущую реплику.
  function context(uid, userText) {
    const d = store.load(uid);
    const parts = [];
    const facts = relevantFacts(uid, userText);
    if (facts.length) parts.push('ЧТО ТЫ ПОМНИШЬ О ПОЛЬЗОВАТЕЛЕ И КОМПАНИИ:\n' + facts.map(f => `- [${f.id}] ${f.text}`).join('\n'));
    const aliases = Object.entries(d.aliases).filter(([k], i, a) => a.findIndex(([, v]) => v.id === d.aliases[k].id) === i);
    if (aliases.length) parts.push('РАЗГОВОРНЫЕ ИМЕНА СОТРУДНИКОВ:\n' + aliases.map(([k, v]) => `- «${k}» — ${v.name} (ID ${v.id})`).join('\n'));
    if (d.summary) parts.push('КРАТКОЕ СОДЕРЖАНИЕ ПРЕДЫДУЩИХ РАЗГОВОРОВ:\n' + d.summary);
    const acts = d.actions.filter(a => a.at >= (d.sessionStart || 0)).slice(-6);
    if (acts.length) parts.push('ПОСЛЕДНИЕ ПОРУЧЕНИЯ:\n' + acts.map(a => `- ${new Date(a.at).toISOString().slice(0, 16)} ${a.summary} — ${a.status}${a.result ? ' (' + a.result + ')' : ''}`).join('\n'));
    return {text: parts.join('\n\n'), messages: d.recent.slice(-16).map(m => ({role: m.role, content: m.content}))};
  }
  return {addTurn, resetConversation, markInterrupted, compact, remember, updateFact, forget, saveAlias, logAction, context, data: uid => store.load(uid)};
}
