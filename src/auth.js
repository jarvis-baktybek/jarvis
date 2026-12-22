// Авторизация: код доступа -> подписанная cookie с идентификатором пользователя.
// Cookie не хранится на сервере, поэтому переживает перезапуск; смена кода или SESSION_SECRET разлогинивает.
import {createHmac, timingSafeEqual, randomBytes} from 'node:crypto';

const TTL = 365 * 24 * 3600 * 1000;

export function createAuth(cfg, clock = Date.now) {
  const key = createHmac('sha256', String(cfg.sessionSecret)).update('jarvis-session-v3').digest();
  const sign = body => createHmac('sha256', key).update(body).digest('base64url');
  const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
  const fails = new Map();

  function login(code, ip) {
    const f = fails.get(ip);
    if (f && f.n >= 8 && f.until > clock()) return {error: 'too_many_attempts'};
    // Сравниваем со всеми кодами без раннего выхода, чтобы не выдавать совпадение по времени.
    let found = null;
    for (const u of cfg.users) if (safeEq(code, u.code)) found = u;
    if (!found) {
      const n = (f && f.until > clock() ? f.n : 0) + 1;
      fails.set(ip, {n, until: clock() + 15 * 60 * 1000});
      return {error: 'wrong_code'};
    }
    fails.delete(ip);
    return {user: found, cookie: issue(found.id)};
  }
  function issue(uid, device = randomBytes(9).toString('base64url')) {
    const body = ['v3', clock() + TTL, uid, device].join('.');
    return body + '.' + sign(body);
  }
  function verify(raw) {
    const m = String(raw || '').match(/^(v3\.(\d{13})\.([a-z0-9_-]{1,40})\.([A-Za-z0-9_-]{12}))\.([A-Za-z0-9_-]{43})$/);
    if (!m || !safeEq(m[5], sign(m[1])) || Number(m[2]) < clock()) return null;
    const user = cfg.users.find(u => u.id === m[3]);
    return user ? {user, device: m[4], expires: Number(m[2])} : null;
  }
  return {login, issue, verify, TTL};
}

export function parseCookies(header) {
  return Object.fromEntries(String(header || '').split(';').map(x => x.trim().split('=')).filter(x => x.length === 2));
}
