// Подменные внешние сервисы для автотестов: OpenAI (Responses + STT), ElevenLabs (TTS), Битрикс24 REST.
// «Модель» здесь — сценарий: тест заранее задаёт, что она ответит. Это проверяет сервер, а не качество реальной модели.
import {createServer} from 'node:http';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readConfig} from '../src/config.js';
import {createApp} from '../server.js';

export async function startMock() {
  const state = {
    script: [], heard: [], requests: [], ttsTexts: [], ttsCalls: [], rejectTtsModel: null, ttsDelay: 0, failBitrix: null, bitrixCalls: [],
    users: [
      {ID: '1', NAME: 'Айжан', LAST_NAME: 'Тестова', WORK_POSITION: 'Директор'},
      {ID: '5', NAME: 'Людмила', LAST_NAME: 'Петрова', WORK_POSITION: 'Менеджер CRM'},
      {ID: '7', NAME: 'Алина', LAST_NAME: 'Сыдыкова', WORK_POSITION: 'Интегратор'},
      {ID: '8', NAME: 'Александр', LAST_NAME: 'Ким', WORK_POSITION: 'Разработчик'},
      {ID: '9', NAME: 'Александр', LAST_NAME: 'Орлов', WORK_POSITION: 'Продажи'}
    ],
    tasks: [{id: '100', title: 'Настроить телефонию SIPUNI', status: '2', deadline: '2026-12-01T18:00:00+06:00', responsibleId: '7'}],
    messages: [], nextTask: 101, events: [],
    deals: [
      {ID: '31', TITLE: 'Внедрение Битрикс24 — ОсОО Ала-Тоо', STAGE_ID: 'WON', STAGE_SEMANTIC_ID: 'S', OPPORTUNITY: '120000.00', CURRENCY_ID: 'KGS', ASSIGNED_BY_ID: '5', DATE_CREATE: '2026-11-20T10:00:00+06:00', CLOSEDATE: '2026-12-05T00:00:00+06:00'},
      {ID: '32', TITLE: 'SIPUNI для клиники', STAGE_ID: 'WON', STAGE_SEMANTIC_ID: 'S', OPPORTUNITY: '80000.50', CURRENCY_ID: 'KGS', ASSIGNED_BY_ID: '7', DATE_CREATE: '2026-12-01T10:00:00+06:00', CLOSEDATE: '2026-12-15T00:00:00+06:00'},
      {ID: '33', TITLE: 'amoCRM для магазина', STAGE_ID: 'LOSE', STAGE_SEMANTIC_ID: 'F', OPPORTUNITY: '50000', CURRENCY_ID: 'KGS', ASSIGNED_BY_ID: '7', DATE_CREATE: '2026-12-02T10:00:00+06:00', CLOSEDATE: '2026-12-10T00:00:00+06:00'},
      {ID: '34', TITLE: 'Старая сделка', STAGE_ID: 'WON', STAGE_SEMANTIC_ID: 'S', OPPORTUNITY: '999999', CURRENCY_ID: 'KGS', ASSIGNED_BY_ID: '5', DATE_CREATE: '2026-09-01T10:00:00+06:00', CLOSEDATE: '2026-10-01T00:00:00+06:00'}
    ]
  };
  const read = async req => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); };
  const server = createServer(async (req, res) => {
    const raw = await read(req), url = req.url;
    const send = (s, o) => { res.writeHead(s, {'Content-Type': 'application/json'}); res.end(JSON.stringify(o)); };
    if (url === '/openai/audio/transcriptions') return send(200, {text: state.heard.shift() ?? ''});
    if (url === '/openai/responses') {
      const body = JSON.parse(raw); state.requests.push(body);
      if (!body.stream) return send(200, {output: [{type: 'message', content: [{type: 'output_text', text: 'СВОДКА: ' + String(body.input).slice(0, 200)}]}]});
      const step = state.script.shift();
      if (step === 'http500') return send(500, {error: 'boom'});
      const out = typeof step === 'function' ? step(body) : step || {text: 'Мне нечего сказать.'};
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      const ev = o => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
      ev({type: 'response.created'});
      const output = [];
      if (out.text) {
        for (const piece of out.text.match(/.{1,12}/gs)) { ev({type: 'response.output_text.delta', delta: piece}); if (out.slow) await new Promise(r => setTimeout(r, out.slow)); }
        output.push({type: 'message', id: 'msg_1', content: [{type: 'output_text', text: out.text}]});
      }
      for (const [i, c] of (out.calls || []).entries()) {
        const item = {type: 'function_call', id: 'fc_' + i, call_id: 'call_' + Math.random().toString(36).slice(2), name: c.name, arguments: JSON.stringify(c.args || {})};
        ev({type: 'response.output_item.done', item}); output.push(item);
      }
      ev({type: 'response.completed', response: {output}});
      return res.end();
    }
    if (url.startsWith('/eleven/v1/text-to-speech/')) {
      const tb = JSON.parse(raw); state.ttsCalls.push({model: tb.model_id, lang: tb.language_code, text: tb.text});
      if (state.rejectTtsModel === tb.model_id) return send(400, {detail: {status: 'model_not_supported'}});
      state.ttsTexts.push(tb.text);
      res.writeHead(200, {'Content-Type': 'audio/pcm'});
      for (let i = 0; i < 4; i++) { if (state.ttsDelay) await new Promise(r => setTimeout(r, state.ttsDelay)); if (res.destroyed) return; res.write(Buffer.alloc(4801, i + 1)); }
      return res.end();
    }
    if (url.startsWith('/bitrix/')) {
      const method = url.slice(8).replace(/\.json$/, ''), p = raw.length ? JSON.parse(raw) : {};
      state.bitrixCalls.push({method, params: p});
      if (state.failBitrix === 'http') return send(500, {error: 'INTERNAL_SERVER_ERROR', error_description: 'сбой'});
      if (state.failBitrix === method) return send(400, {error: 'ACCESS_DENIED', error_description: 'нет прав'});
      switch (method) {
        case 'user.current': return send(200, {result: {ID: state.webhookOwner || '1', NAME: 'Айжан'}});
        case 'user.get': return send(200, {result: state.users, total: state.users.length});
        case 'tasks.task.add': { const id = String(state.nextTask++); state.tasks.push({id, title: p.fields.TITLE, status: '2', deadline: p.fields.DEADLINE || null, responsibleId: String(p.fields.RESPONSIBLE_ID)}); return send(200, {result: {task: {id}}}); }
        case 'tasks.task.get': { const t = state.tasks.find(x => x.id === String(p.taskId)); return t ? send(200, {result: {task: t}}) : send(400, {error: 'NOT_FOUND'}); }
        case 'tasks.task.update': { const t = state.tasks.find(x => x.id === String(p.taskId)); if (!t) return send(400, {error: 'NOT_FOUND'}); if (p.fields.DEADLINE) t.deadline = p.fields.DEADLINE; if (p.fields.TITLE) t.title = p.fields.TITLE; return send(200, {result: {task: true}}); }
        case 'tasks.task.delete': state.tasks = state.tasks.filter(x => x.id !== String(p.taskId)); return send(200, {result: {task: true}});
        case 'tasks.task.list': return send(200, {result: {tasks: state.tasks.filter(t => !p.filter?.RESPONSIBLE_ID || t.responsibleId === String(p.filter.RESPONSIBLE_ID))}, total: state.tasks.length});
        case 'im.message.add': state.messages.push({to: p.DIALOG_ID, text: p.MESSAGE}); return send(200, {result: 5000 + state.messages.length});
        case 'crm.deal.list': {
          const f = p.filter || {};
          let rows = state.deals.filter(d => Object.entries(f).every(([k, v]) => {
            const m = k.match(/^(>=|<=|%)?(.+)$/), val = d[m[2]];
            return m[1] === '>=' ? Date.parse(val) >= Date.parse(v) : m[1] === '<=' ? Date.parse(val) <= Date.parse(v) : m[1] === '%' ? String(val).includes(v) : String(val) === String(v);
          }));
          const start = Number(p.start) || 0, page = rows.slice(start, start + 2);         // страница по 2 — проверяем постраничную выгрузку
          return send(200, {result: page, total: rows.length, ...(start + 2 < rows.length ? {next: start + 2} : {})});
        }
        case 'calendar.event.add': state.events.push(p); return send(200, {result: 700 + state.events.length});
        case 'calendar.event.getbyid': return state.noEvent ? send(400, {error: 'NOT_FOUND'}) : send(200, {result: {ID: String(p.id), NAME: 'Обсуждение внедрения', DATE_FROM: '24.12.2026 15:00:00', DATE_TO: '24.12.2026 16:30:00', TZ_FROM: 'Asia/Bishkek'}});
        case 'calendar.event.update': state.events.push({update: p}); return send(200, {result: p.id});
        case 'crm.status.list': return send(200, {result: [{ENTITY_ID: 'DEAL_STAGE', STATUS_ID: 'WON', NAME: 'Сделка успешна'}, {ENTITY_ID: 'DEAL_STAGE', STATUS_ID: 'LOSE', NAME: 'Сделка провалена'}]});
        default: return send(200, {result: true});
      }
    }
    send(404, {error: 'not_found'});
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {state, base, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); })};
}

export const CODES = {boss: 'boss-very-long-code-1', bakyt: 'bakyt-very-long-code-2'};
export function testConfig(mock, extra = {}) {
  return readConfig({
    JARVIS_USERS: `boss:${CODES.boss}:1;bakyt:${CODES.bakyt}:8`, SESSION_SECRET: 'test-secret',
    JARVIS_DATA_DIR: extra.JARVIS_DATA_DIR || mkdtempSync(join(tmpdir(), 'jarvis3-')),
    OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: mock.base + '/openai',
    ELEVENLABS_API_KEY: 'el-test', ELEVENLABS_VOICE_ID: 'voice1', ELEVENLABS_BASE_URL: mock.base + '/eleven',
    BITRIX_WEBHOOK_URL: mock.base + '/bitrix', CONFIRM_MIN_AGE_MS: '0', TURNS_PER_MINUTE: '100000', TASK_DEADLINE_REQUIRED: 'false', ...extra
  });
}
export async function startApp(mock, extra) {
  const cfg = testConfig(mock, extra), app = createApp(cfg);
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return {app, cfg, base, close: () => new Promise(r => { app.server.closeAllConnections?.(); app.server.close(r); })};
}
// Клиент одного устройства: хранит cookie, отправляет реплики, разбирает поток NDJSON.
export async function device(base, code) {
  const r = await fetch(base + '/api/login', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({code})});
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  async function turn(text, {barge = false, audio = false, signal} = {}) {
    const res = await fetch(base + '/api/turn' + (barge ? '?barge=1' : ''), {method: 'POST', signal,
      headers: {Cookie: cookie, 'Content-Type': audio ? 'audio/wav' : 'application/json'}, body: audio ? Buffer.alloc(8000, 1) : JSON.stringify({text})});
    if (!res.ok) return {status: res.status, events: [], said: '', audioBytes: 0};
    const events = (await res.text()).split('\n').filter(Boolean).map(l => JSON.parse(l));
    return {status: 200, events, said: events.filter(e => e.t === 'say').map(e => e.text).join(' '),
      audioBytes: events.filter(e => e.t === 'a').reduce((n, e) => n + Buffer.from(e.d, 'base64').length, 0),
      done: events.find(e => e.t === 'done'), types: events.map(e => e.t)};
  }
  return {ok: r.ok, cookie, turn, get: p => fetch(base + p, {headers: {Cookie: cookie}})};
}
export const call = (name, args) => ({calls: [{name, args}]});
