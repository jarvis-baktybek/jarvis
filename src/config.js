// Конфигурация: читает .env (если есть) и process.env. Секреты живут только на сервере.
import {readFileSync, existsSync} from 'node:fs';
import {resolve} from 'node:path';

export function loadEnv(file = resolve(process.cwd(), '.env')) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

const set = v => Boolean(v && !/^(SET_|YOUR|https:\/\/YOUR)/i.test(v));
const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
const trimUrl = u => String(u || '').replace(/\/+$/, '');

export function readConfig(env = process.env) {
  const users = parseUsers(env);
  const cfg = {
    port: num(env.PORT, 3000),
    demo: env.DEMO_MODE === 'true',
    tz: env.JARVIS_TZ || 'Asia/Bishkek',
    tzOffset: env.JARVIS_TZ_OFFSET || '+06:00',
    company: env.JARVIS_COMPANY || 'JARVIS',
    users,
    sessionSecret: env.SESSION_SECRET || users.map(u => u.code).join('|'),
    dataDir: resolve(env.JARVIS_DATA_DIR || 'data'),
    openai: {
      key: set(env.OPENAI_API_KEY) ? env.OPENAI_API_KEY : '',
      base: trimUrl(env.OPENAI_BASE_URL || 'https://api.openai.com/v1'),
      dialogModel: env.OPENAI_DIALOG_MODEL || 'gpt-4.1',
      summaryModel: env.OPENAI_SUMMARY_MODEL || env.OPENAI_DIALOG_MODEL || 'gpt-4.1-mini',
      sttModel: env.OPENAI_STT_MODEL || 'gpt-4o-transcribe',
      reasoningEffort: env.OPENAI_REASONING_EFFORT || '',
      maxOutputTokens: num(env.OPENAI_MAX_OUTPUT_TOKENS, 700)
    },
    eleven: {
      key: set(env.ELEVENLABS_API_KEY) ? env.ELEVENLABS_API_KEY : '',
      voice: set(env.ELEVENLABS_VOICE_ID) ? env.ELEVENLABS_VOICE_ID : '',
      base: trimUrl(env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io'),
      model: env.ELEVENLABS_MODEL_ID || 'eleven_flash_v2_5',
      // Кыргызский: eleven_flash_v2_5 его не поддерживает, поэтому кыргызские фразы озвучивает другая модель (с запасной).
      modelKy: (env.ELEVENLABS_MODEL_ID_KY || 'eleven_v4_turbo,eleven_v4').split(',').map(x => x.trim()).filter(Boolean),
      sampleRate: num(env.ELEVENLABS_SAMPLE_RATE, 24000)
    },
    bitrix: {
      webhook: set(env.BITRIX_WEBHOOK_URL) ? trimUrl(env.BITRIX_WEBHOOK_URL) : '',
      n8nUrl: set(env.N8N_EXEC_URL) ? env.N8N_EXEC_URL : '',
      n8nHeader: env.N8N_AUTH_HEADER_NAME || 'X-JARVIS-SECRET',
      n8nSecret: set(env.N8N_AUTH_HEADER_VALUE) ? env.N8N_AUTH_HEADER_VALUE : '',
      timeoutMs: num(env.BITRIX_TIMEOUT_MS, 20000)
    },
    // true — задачи создаются только со сроком: ассистент честно говорит, что без срока не может, и спрашивает дату.
    taskDeadlineRequired: env.TASK_DEADLINE_REQUIRED !== 'false',
    turnsPerMinute: num(env.TURNS_PER_MINUTE, 40),
    confirmTtlMs: num(env.CONFIRM_TTL_SEC, 300) * 1000,
    confirmMinAgeMs: num(env.CONFIRM_MIN_AGE_MS, 800),
    dot: {
      enabled: env.DOT_MCP_ENABLED === 'true' && set(env.DOT_MCP_TOKEN),
      token: set(env.DOT_MCP_TOKEN) ? env.DOT_MCP_TOKEN : ''
    }
  };
  cfg.executor = cfg.bitrix.n8nUrl && cfg.bitrix.n8nSecret ? 'n8n' : cfg.bitrix.webhook ? 'bitrix' : 'none';
  cfg.ready = {
    brain: !!cfg.openai.key, stt: !!cfg.openai.key,
    voice: !!(cfg.eleven.key && cfg.eleven.voice), crm: cfg.executor !== 'none'
  };
  return cfg;
}

// JARVIS_USERS="boss:длинный-код:1;bakyt:другой-код:7"  (id : код доступа : ID пользователя Битрикс24)
// Либо один владелец: JARVIS_ACCESS_CODE (+ необязательный JARVIS_OWNER_BITRIX_ID).
function parseUsers(env) {
  const out = [];
  for (const part of String(env.JARVIS_USERS || '').split(';').map(s => s.trim()).filter(Boolean)) {
    const [id, code, bx] = part.split(':').map(s => s.trim());
    if (/^[a-z0-9_-]{1,40}$/i.test(id || '') && code) out.push({id: id.toLowerCase(), code, bitrixId: Number(bx) || null});
  }
  if (!out.length && set(env.JARVIS_ACCESS_CODE)) {
    out.push({id: 'owner', code: env.JARVIS_ACCESS_CODE, bitrixId: Number(env.JARVIS_OWNER_BITRIX_ID) || null});
  }
  return out;
}

export function validateConfig(cfg) {
  const errors = [];
  if (!cfg.users.length) errors.push('Задайте JARVIS_ACCESS_CODE или JARVIS_USERS.');
  for (const u of cfg.users) if (u.code.length < 12) errors.push(`Код доступа пользователя «${u.id}» короче 12 символов.`);
  if (new Set(cfg.users.map(u => u.code)).size !== cfg.users.length) errors.push('Коды доступа пользователей должны различаться.');
  for (const [name, url] of [['BITRIX_WEBHOOK_URL', cfg.bitrix.webhook], ['N8N_EXEC_URL', cfg.bitrix.n8nUrl]]) {
    if (url && !/^https:\/\//i.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) errors.push(`${name} должен быть HTTPS-адресом.`);
  }
  return errors;
}
