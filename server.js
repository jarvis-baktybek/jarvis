/**
 * JARVIS 3.0 — сервер голосового ассистента (Node 20+, без внешних зависимостей).
 * Интеллект: OpenAI Responses API. Голос: ElevenLabs (только TTS). Действия: Битрикс24 напрямую или через n8n.
 * Ключи не попадают в браузер. Тексты реплик и секреты в журнал не пишутся.
 */
import {createServer} from 'node:http';
import {existsSync, statSync, createReadStream} from 'node:fs';
import {resolve, extname, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadEnv, readConfig, validateConfig} from './src/config.js';
import {createAuth, parseCookies} from './src/auth.js';
import {createStore} from './src/store.js';
import {createMemory} from './src/memory.js';
import {createGate} from './src/pending.js';
import {createBitrix} from './src/bitrix.js';
import {createTools} from './src/tools.js';
import {createBrain} from './src/brain.js';
import {createStt, createTts} from './src/speech.js';
import {createTurns} from './src/turn.js';
import {createDot} from './src/dot.js';

export const WELCOME = 'Джарвис на связи.';
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.webp': 'image/webp'};

export function createApp(cfg, deps = {}) {
  const root = resolve(deps.publicDir || fileURLToPath(new URL('./public', import.meta.url)));
  const auth = createAuth(cfg);
  const store = createStore(cfg.dataDir);
  const brain = createBrain(cfg, deps);
  const memory = createMemory(store, {summarize: cfg.ready.brain ? brain.summarize : null});
  const gate = createGate({ttlMs: cfg.confirmTtlMs, minAgeMs: cfg.confirmMinAgeMs});
  const bitrix = createBitrix(cfg, deps);
  const dot = createDot(cfg, store, deps);
  const tools = createTools({cfg, bitrix, gate, memory, dot});
  const tts = createTts(cfg, deps);
  const turns = createTurns({cfg, brain, stt: createStt(cfg, deps), tts, tools, memory, gate, bitrix, dot});
  const rate = new Map();
  let welcome = null;

  const json = (res, status, data, extra = {}) => { res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra}); res.end(JSON.stringify(data)); };
  const fail = (res, status, error) => json(res, status, {ok: false, error});
  const ip = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().slice(0, 80);
  const https = req => req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  const cookie = (req, value, maxAge) => `jarvis_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${https(req) ? '; Secure' : ''}`;
  function sameOrigin(req) {
    const o = req.headers.origin;
    if (!o) return true;
    try { return new URL(o).host === (req.headers['x-forwarded-host'] || req.headers.host); } catch { return false; }
  }
  function allow(key, limit, periodMs) {
    const now = Date.now(), e = rate.get(key);
    if (!e || e.until <= now) { rate.set(key, {n: 1, until: now + periodMs}); if (rate.size > 5000) rate.clear(); return true; }
    return ++e.n <= limit;
  }
  async function body(req, max) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > max) throw Object.assign(new Error('too_large'), {status: 413}); chunks.push(c); }
    return Buffer.concat(chunks);
  }
  function staticFile(res, path) {
    const file = resolve(root, '.' + path);
    if (file !== root && !file.startsWith(root + sep)) return fail(res, 403, 'forbidden');
    if (!existsSync(file) || !statSync(file).isFile()) return fail(res, 404, 'not_found');
    const ext = extname(file);
    res.writeHead(200, {'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public,max-age=86400'});
    createReadStream(file).pipe(res);
  }

  async function handle(req, res) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'microphone=(self)');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const url = new URL(req.url, 'http://x'), path = url.pathname;

    if (req.method === 'GET' && path === '/health') return json(res, 200, {ok: true, service: 'JARVIS 3.0'});

    // MCP-сервер для Dot: отдельная авторизация по токену, по умолчанию выключен.
    if (path === '/mcp') {
      if (!dot.enabled) return fail(res, 404, 'not_found');
      if (req.method !== 'POST' || !dot.authorized(req.headers.authorization)) return fail(res, 401, 'unauthorized');
      if (!allow('mcp:' + ip(req), 120, 60000)) return fail(res, 429, 'rate_limited');
      let msg; try { msg = JSON.parse((await body(req, 300 * 1024)).toString('utf8')); } catch { return fail(res, 400, 'bad_json'); }
      const out = await dot.rpc(msg);
      if (out === null) { res.writeHead(202); return res.end(); }
      return json(res, 200, out);
    }

    const session = auth.verify(parseCookies(req.headers.cookie).jarvis_session);
    if (req.method === 'GET' && path === '/api/status') {
      const extra = session && session.expires - Date.now() < auth.TTL - 30 * 24 * 3600 * 1000 ? {'Set-Cookie': cookie(req, auth.issue(session.user.id, session.device), auth.TTL / 1000)} : {};
      return json(res, 200, {ok: true, authorized: !!session, user: session?.user.id || null, demo: cfg.demo, ready: cfg.ready,
        voiceRate: cfg.eleven.sampleRate, dotReady: dot.enabled, version: '3.0.0'}, extra);
    }
    if (path.startsWith('/api/') && !sameOrigin(req)) return fail(res, 403, 'cross_origin_rejected');
    if (req.method === 'POST' && path === '/api/login') {
      let code = ''; try { code = JSON.parse((await body(req, 4096)).toString('utf8')).code; } catch { return fail(res, 400, 'bad_json'); }
      const r = auth.login(String(code || ''), ip(req));
      if (r.error) return fail(res, r.error === 'wrong_code' ? 401 : 429, r.error);
      return json(res, 200, {ok: true, authorized: true, user: r.user.id}, {'Set-Cookie': cookie(req, r.cookie, auth.TTL / 1000)});
    }
    if (path.startsWith('/api/') && !session) return fail(res, 401, 'login_required');
    const user = session?.user;

    if (req.method === 'POST' && path === '/api/logout') return json(res, 200, {ok: true}, {'Set-Cookie': cookie(req, '', 0)});

    // Страница открыта или обновлена — начинаем разговор с чистого листа.
    if (req.method === 'POST' && path === '/api/session/new') {
      gate.cancel(user.id); memory.resetConversation(user.id);
      return json(res, 200, {ok: true});
    }

    if (req.method === 'GET' && path === '/api/greeting') {       // фиксированное приветствие, синтезируется один раз
      if (!tts.ready) return fail(res, 503, 'voice_not_configured');
      welcome ||= tts.whole(WELCOME).catch(e => { welcome = null; throw e; });
      let pcm; try { pcm = await welcome; } catch { return fail(res, 502, 'voice_unavailable'); }
      res.writeHead(200, {'Content-Type': 'application/octet-stream', 'Content-Length': pcm.length, 'Cache-Control': 'private, max-age=86400', 'X-Sample-Rate': String(tts.sampleRate)});
      return res.end(pcm);
    }

    if (req.method === 'POST' && path === '/api/turn') {
      if (!cfg.ready.brain) return fail(res, 503, 'brain_not_configured');
      if (!allow('turn:' + user.id, cfg.turnsPerMinute, 60000)) return fail(res, 429, 'rate_limited');
      const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();
      let input;
      if (type === 'application/json') {
        try { input = {text: String(JSON.parse((await body(req, 16 * 1024)).toString('utf8')).text || '')}; } catch { return fail(res, 400, 'bad_json'); }
      } else if (['audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/mpeg'].includes(type)) {
        const audio = await body(req, 6 * 1024 * 1024);
        if (audio.length < 3000) return fail(res, 400, 'audio_too_short');
        input = {audio, mime: type};
      } else return fail(res, 415, 'unsupported_media');
      res.writeHead(200, {'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no'});
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const emit = ev => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(ev) + '\n'); };
      await turns.run({user, input, barge: url.searchParams.get('barge') === '1', cut: url.searchParams.get('cut') === '1', emit, signal: ac.signal});
      return res.end();
    }

    // Управление памятью (просмотр / полная очистка) — только своей.
    if (path === '/api/memory') {
      const d = memory.data(user.id);
      if (req.method === 'GET') return json(res, 200, {ok: true, facts: d.facts, aliases: d.aliases, summary: d.summary, actions: d.actions.slice(-30), messages: d.recent.length});
      if (req.method === 'DELETE') { gate.cancel(user.id); store.wipe(user.id); return json(res, 200, {ok: true}); }
    }
    if (req.method === 'GET' && !path.startsWith('/api/')) return staticFile(res, path === '/' ? '/index.html' : path);
    return fail(res, 404, 'not_found');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(err => {
      if (res.headersSent) return res.destroy();
      fail(res, err.status || 500, err.status === 413 ? 'too_large' : 'internal_error');
    });
  });
  return {server, memory, gate, store, bitrix, dot, turns, tts, warm: () => { if (tts.ready) welcome ||= tts.whole(WELCOME).catch(() => { welcome = null; }); }};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  const cfg = readConfig();
  const errors = validateConfig(cfg);
  if (errors.length) { for (const e of errors) console.error('Конфигурация: ' + e); process.exit(1); }
  const app = createApp(cfg);
  process.on('unhandledRejection', () => console.error('Необработанная асинхронная ошибка'));
  app.server.on('error', e => console.error('Ошибка сервера:', e.code || e.message));
  app.server.listen(cfg.port, '0.0.0.0', () => {
    console.log(`JARVIS 3.2.14: http://localhost:${cfg.port} | модель=${cfg.openai.dialogModel} | голос=${cfg.ready.voice ? cfg.eleven.model : 'нет'} | Битрикс24=${cfg.executor} | пользователей=${cfg.users.length} | Dot=${cfg.dot.enabled ? 'вкл' : 'выкл'}`);
    if (!cfg.ready.brain) console.warn('Не задан OPENAI_API_KEY — диалог недоступен.');
    if (!cfg.ready.voice) console.warn('Не заданы ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID — ответы будут без голоса.');
    if (!cfg.ready.crm) console.warn('Не задан BITRIX_WEBHOOK_URL или N8N_EXEC_URL — действия с Битрикс24 недоступны.');
    app.warm();
  });
}
