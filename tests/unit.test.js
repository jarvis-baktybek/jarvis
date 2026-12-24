import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {resolveEmployee} from '../src/names.js';
import {createGate} from '../src/pending.js';
import {createChunker} from '../src/speech.js';
import {isEcho} from '../src/turn.js';
import {createStore} from '../src/store.js';
import {createMemory} from '../src/memory.js';
import {createAuth} from '../src/auth.js';
import {readConfig, validateConfig} from '../src/config.js';
import {createBitrix, _WRITE_TOKEN} from '../src/bitrix.js';
import {toolSchemas} from '../src/tools.js';

const roster = [
  {id: 5, first: 'Людмила', last: 'Петрова'}, {id: 7, first: 'Алина', last: 'Сыдыкова'},
  {id: 8, first: 'Александр', last: 'Ким'}, {id: 9, first: 'Александр', last: 'Орлов'}, {id: 10, first: 'Бактыбек', last: 'Асанов'}
];

test('разговорные имена: уменьшительные формы и падежи находят одного сотрудника', () => {
  for (const [q, id] of [['Людочке', 5], ['Люде', 5], ['Людмиле Петровой', 5], ['Алине', 7], ['Алинке', 7], ['Бакыту', 10], ['Киму', 8], ['Саше Орлову', 9]])
    assert.equal(resolveEmployee(q, roster).user?.id, id, q);
});
test('разговорные имена: неоднозначность и отсутствие не приводят к подстановке', () => {
  const amb = resolveEmployee('Саше', roster);
  assert.equal(amb.status, 'ambiguous'); assert.deepEqual(amb.candidates.map(u => u.id).sort(), [8, 9]);
  assert.equal(resolveEmployee('Гульнаре', roster).status, 'not_found');
});
test('разговорные имена: сохранённый псевдоним побеждает', () => {
  assert.equal(resolveEmployee('шеф', roster, {'шеф': {id: 10, name: 'Бактыбек Асанов'}}).user.id, 10);
});

test('шлюз подтверждений: та же реплика, без озвучивания, срок действия, одноразовость', () => {
  let now = 1000; const g = createGate({ttlMs: 5000, minAgeMs: 100, clock: () => now});
  g.propose('u', 't1', {type: 'x', n: 1});
  assert.equal(g.take('u', 't1').reason, 'same_turn');
  assert.equal(g.take('u', 't2').reason, 'not_announced');
  g.markAnnounced('u', 't1');
  assert.equal(g.take('u', 't2').reason, 'too_fast');
  now += 200;
  assert.equal(g.take('other', 't2').reason, 'nothing_pending');       // привязка к пользователю
  const ok = g.take('u', 't2'); assert.equal(ok.ok, true);
  assert.equal(g.take('u', 't3').reason, 'nothing_pending');           // повторное подтверждение ничего не выполняет
  g.propose('u', 't4', {type: 'x'}); g.markAnnounced('u', 't4'); now += 6000;
  assert.equal(g.take('u', 't5').reason, 'expired');
});
test('шлюз подтверждений: изменение параметров аннулирует прежнюю заявку', () => {
  let now = 0; const g = createGate({minAgeMs: 0, clock: () => now});
  const a = g.propose('u', 't1', {type: 'x', deadline: 'завтра'}); g.markAnnounced('u', 't1');
  const b = g.propose('u', 't2', {type: 'x', deadline: 'пятница'});
  assert.notEqual(a.id, b.id); assert.equal(b.replaced, a.id);
  assert.equal(g.take('u', 't2').reason, 'same_turn');                 // «да» на старые параметры не срабатывает
  g.markAnnounced('u', 't2');
  assert.equal(g.take('u', 't3').pending.action.deadline, 'пятница');
});
test('шлюз подтверждений: удаление требует второго явного подтверждения', () => {
  const g = createGate({minAgeMs: 0});
  g.propose('u', 't1', {type: 'task_delete', destructive: true}); g.markAnnounced('u', 't1');
  assert.equal(g.take('u', 't2').reason, 'second_confirmation_required');
  assert.equal(g.take('u', 't3').reason, 'not_announced');
  g.markAnnounced('u', 't2');
  assert.equal(g.take('u', 't3').ok, true);
});

test('шлюз подтверждений: поручение ждёт одну постороннюю реплику, затем отменяется', () => {
  const g = createGate({minAgeMs: 0});
  g.propose('u', 't1', {type: 'x'}); g.markAnnounced('u', 't1');
  assert.equal(g.idle('u', 't1'), null);            // реплика, где задан вопрос, не считается
  assert.equal(g.idle('u', 't2'), null);            // одна посторонняя реплика — ещё ждёт
  assert.ok(g.get('u'));
  assert.equal(g.idle('u', 't3').action.type, 'x'); // вторая — отмена
  assert.equal(g.take('u', 't4').reason, 'nothing_pending');
});

test('запись в Битрикс24 невозможна без токена шлюза и идентификатора подтверждения', async () => {
  let calls = 0;
  const bx = createBitrix(readConfig({BITRIX_WEBHOOK_URL: 'https://x.bitrix24.kg/rest/1/abc'}), {fetchImpl: async () => { calls++; return new Response('{"result":1}'); }});
  await assert.rejects(bx.write(null, 'tasks.task.add', {}, {confirmationId: 'x'}), /write_not_confirmed/);
  await assert.rejects(bx.write(_WRITE_TOKEN, 'tasks.task.add', {}, {}), /write_not_confirmed/);
  await assert.rejects(bx.read('tasks.task.add', {}), /method_not_allowed/);
  await assert.rejects(bx.write(_WRITE_TOKEN, 'user.delete', {}, {confirmationId: 'x'}), /method_not_allowed/);
  assert.equal(calls, 0);
  await bx.write(_WRITE_TOKEN, 'tasks.task.add', {}, {confirmationId: 'x'}); assert.equal(calls, 1);
});
test('у модели нет инструмента прямой записи', () => {
  const names = toolSchemas({crm: true, dot: true}).map(t => t.name);
  assert.ok(names.includes('propose_action') && names.includes('confirm_pending_action'));
  assert.ok(!names.some(n => /write|execute|delete|create|send|add/.test(n)));
});

test('делитель фраз: первая фраза уходит на озвучку до конца генерации', () => {
  const out = []; const c = createChunker(s => out.push(s));
  for (const d of ['Задача — прове', 'рить настройки CRM. Ответст', 'венная — **Людмила**, срок — завтра. Всё верно?']) { c.push(d); if (out.length === 0) assert.ok(true); }
  assert.equal(out[0], 'Задача — проверить настройки CRM.');
  c.end();
  assert.deepEqual(out, ['Задача — проверить настройки CRM.', 'Ответственная — Людмила, срок — завтра.', 'Всё верно?']);
});
test('защита от собственного голоса: эхо отбрасывается, настоящая реплика — нет', () => {
  const spoken = 'Задача — проверить настройки CRM. Ответственная — Людмила, срок — завтра. Всё верно?';
  assert.equal(isEcho('всё верно', spoken), true);
  assert.equal(isEcho('Ответственная Людмила срок завтра', spoken), true);
  assert.equal(isEcho('да', spoken), false);
  assert.equal(isEcho('нет, до пятницы', spoken), false);
  assert.equal(isEcho('стой', spoken), false);
});

test('память: сохраняется после перезапуска, изолирована по пользователям, факты удаляются и обновляются', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jm-'));
  let m = createMemory(createStore(dir));
  m.addTurn('a', 'Привет', 'Здравствуйте'); const f = m.remember('a', 'Пользователь предпочитает краткие ответы', 'preference');
  m.saveAlias('a', 'Людочка', {id: 5, name: 'Людмила Петрова'});
  m = createMemory(createStore(dir));                                   // «перезапуск»
  assert.equal(m.context('a', '').messages.length, 2);
  assert.match(m.context('a', '').text, /краткие ответы/); assert.match(m.context('a', '').text, /Людмила Петрова/);
  assert.equal(m.context('b', '').messages.length, 0); assert.equal(m.context('b', '').text, '');
  assert.ok(m.updateFact('a', f.id, 'Пользователь любит подробные ответы'));
  assert.match(m.context('a', '').text, /подробные/);
  assert.equal(m.forget('a', 'подробные ответы').length, 1);
  assert.doesNotMatch(m.context('a', '').text, /подробные/);
  assert.equal(readdirSync(dir).filter(f => f.endsWith('.json')).length, 1);
});
test('память: длинная история сжимается в сводку, в модель уходит не всё', async () => {
  const m = createMemory(createStore(mkdtempSync(join(tmpdir(), 'jm-'))), {summarize: async (prev, turns) => `сводка(${turns.length})`});
  for (let i = 0; i < 14; i++) m.addTurn('a', 'вопрос ' + i, 'ответ ' + i);
  await new Promise(r => setTimeout(r, 20));
  const ctx = m.context('a', '');
  assert.ok(ctx.messages.length <= 16); assert.match(ctx.text, /сводка\(\d+\)/);
  assert.ok(m.data('a').recent.length < 28);
});

test('авторизация: подпись cookie, изоляция пользователей, блокировка перебора', () => {
  const cfg = readConfig({JARVIS_USERS: 'a:aaaaaaaaaaaaaaaa:1;b:bbbbbbbbbbbbbbbb:2', SESSION_SECRET: 's'});
  const auth = createAuth(cfg);
  const a = auth.login('aaaaaaaaaaaaaaaa', 'ip');
  assert.equal(auth.verify(a.cookie).user.id, 'a');
  assert.equal(auth.verify(a.cookie.replace('.a.', '.b.')), null);       // подмена пользователя ломает подпись
  assert.equal(createAuth(readConfig({JARVIS_USERS: 'a:aaaaaaaaaaaaaaaa:1', SESSION_SECRET: 'other'})).verify(a.cookie), null);
  for (let i = 0; i < 8; i++) assert.equal(auth.login('wrong', 'ip2').error, 'wrong_code');
  assert.equal(auth.login('aaaaaaaaaaaaaaaa', 'ip2').error, 'too_many_attempts');
});
test('конфигурация: короткие коды и небезопасные адреса отклоняются', () => {
  assert.ok(validateConfig(readConfig({JARVIS_ACCESS_CODE: 'short'})).length);
  assert.ok(validateConfig(readConfig({JARVIS_ACCESS_CODE: 'long-enough-code-1', BITRIX_WEBHOOK_URL: 'http://evil.example/rest'})).length);
  assert.equal(validateConfig(readConfig({JARVIS_ACCESS_CODE: 'long-enough-code-1'})).length, 0);
});
test('клиентский код не содержит ключей и прямых обращений к внешним API', () => {
  const dir = new URL('../public/', import.meta.url);
  const bundle = readdirSync(dir).filter(f => /\.(js|html)$/.test(f)).map(f => readFileSync(new URL(f, dir), 'utf8')).join('\n');
  for (const bad of ['xi-api-key', 'api.openai.com', 'api.elevenlabs.io', '/rest/1/', 'Bearer ', 'sk-', 'N8N_AUTH']) assert.ok(!bundle.includes(bad), bad);
  assert.ok(!/elevenlabs.*(agent|conversation)/i.test(bundle), 'ElevenLabs Agents не используются');
});
