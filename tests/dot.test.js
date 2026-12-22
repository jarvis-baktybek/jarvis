import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHmac} from 'node:crypto';
import {startMock, startApp, device, call, CODES} from './mock.js';

test('Dot (экспериментально): MCP выключен по умолчанию; при включении — подписка, доставка события, возврат результата', async () => {
  const mock = await startMock();
  let srv = await startApp(mock);
  assert.equal((await fetch(srv.base + '/mcp', {method: 'POST', body: '{}'})).status, 404);
  await srv.close();

  // «ChatGPT»: принимает вебхуки, отвечает на проверочный запрос
  const got = [], secret = 'whsec_' + Buffer.from('super-secret-key').toString('base64');
  const hook = createServer(async (req, res) => { const c = []; for await (const x of req) c.push(x); const body = Buffer.concat(c).toString(); got.push({headers: req.headers, body}); const j = JSON.parse(body); res.end(j.type === 'verification' ? JSON.stringify({challenge: j.challenge}) : '{}'); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));

  const {createApp} = await import('../server.js'); const {testConfig} = await import('./mock.js');
  const cfg = testConfig(mock, {DOT_MCP_ENABLED: 'true', DOT_MCP_TOKEN: 'dot-token-123456'});
  const app = createApp(cfg, {allowPrivate: true});
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const rpc = (method, params, token = 'dot-token-123456') => fetch(base + '/mcp', {method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})});
  assert.equal((await rpc('initialize', {}, 'wrong')).status, 401);
  assert.ok((await (await rpc('initialize', {})).json()).result.capabilities.events);
  const sub = await (await rpc('events/subscribe', {name: 'jarvis.assignment.created', arguments: {}, delivery: {mode: 'webhook', url: `http://127.0.0.1:${hook.address().port}/cb`, secret}, cursor: null})).json();
  assert.match(sub.result.id, /^sub_/);

  const akina = await device(base, CODES.akina);
  mock.state.script.push(call('propose_action', {type: 'dot_delegate', message: 'Подготовь обзор конкурентов'}), {text: 'Передать это Доту?'});
  await akina.turn('Передай Доту: подготовь обзор конкурентов');
  assert.equal(got.filter(g => JSON.parse(g.body).name).length, 0, 'без подтверждения поручение Dot не уходит');
  mock.state.script.push(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Передал.'});
  await akina.turn('Да');
  const ev = got.find(g => JSON.parse(g.body).name === 'jarvis.assignment.created');
  assert.ok(ev);
  const key = Buffer.from(secret.slice(6), 'base64');
  assert.equal(ev.headers['webhook-signature'], 'v1,' + createHmac('sha256', key).update(`${ev.headers['webhook-id']}.${ev.headers['webhook-timestamp']}.${ev.body}`).digest('base64'));

  const id = JSON.parse(ev.body).data.assignment_id;
  await rpc('tools/call', {name: 'jarvis_submit_result', arguments: {assignment_id: id, result: 'Обзор готов: три конкурента.'}});
  mock.state.script.push({text: 'Кстати, Dot закончил обзор.'});
  await akina.turn('Что нового?');
  assert.match(mock.state.requests.at(-1).instructions, /Обзор готов: три конкурента/);
  mock.state.script.push({text: 'Больше новостей нет.'});
  await akina.turn('А ещё?');
  assert.doesNotMatch(mock.state.requests.at(-1).instructions, /НОВЫЕ РЕЗУЛЬТАТЫ ОТ АССИСТЕНТА DOT/, 'результат сообщается один раз');

  app.server.closeAllConnections(); await new Promise(r => app.server.close(r));
  await new Promise(r => hook.close(r)); await mock.close();
});
