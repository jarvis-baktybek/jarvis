// Сквозные тесты сервера через HTTP с подменными OpenAI / ElevenLabs / Битрикс24.
import test from 'node:test';
import assert from 'node:assert/strict';
import {startMock, startApp, device, call, CODES} from './mock.js';

const WRITE = /\.(add|update|delete|complete)$/;
const writes = mock => mock.state.bitrixCalls.filter(c => WRITE.test(c.method));
let mock, srv, boss;
test.before(async () => { mock = await startMock(); srv = await startApp(mock); boss = await device(srv.base, CODES.boss); });
test.after(async () => { await srv.close(); await mock.close(); });
const script = (...steps) => { mock.state.script.push(...steps); };
const lastReq = () => mock.state.requests.at(-1);

test('доступ: без входа API закрыт, чужой Origin отклоняется', async () => {
  assert.equal((await fetch(srv.base + '/api/turn', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{"text":"привет"}'})).status, 401);
  assert.equal((await fetch(srv.base + '/api/login', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: 'https://evil.example'}, body: JSON.stringify({code: CODES.boss})})).status, 403);
  assert.equal((await fetch(srv.base + '/api/login', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{"code":"nope"}'})).status, 401);
  const st = await (await fetch(srv.base + '/api/status')).json();
  assert.equal(st.authorized, false); assert.ok(!JSON.stringify(st).includes('sk-test'));
});

test('обычный разговор: ответ озвучивается потоком, CRM не трогается', async () => {
  script({text: 'Добрый день. Чем займёмся? Готов и к задачам, и к светской беседе.', slow: 25});
  const r = await boss.turn('Привет, Джарвис, как настроение?');
  assert.match(r.said, /Добрый день/); assert.ok(r.audioBytes > 10000 && r.audioBytes % 2 === 0);
  assert.ok(r.types.indexOf('a') < r.types.lastIndexOf('say'), 'звук первой фразы уходит раньше, чем готов весь ответ');
  assert.deepEqual([...new Set(mock.state.bitrixCalls.map(c => c.method))], ['user.get'], 'в обычной беседе читается только справочник сотрудников (он кэшируется)');
  assert.ok(r.done.metrics.first_audio_ms >= 0);
});

test('контекст и смена темы: предыдущие реплики уходят в модель', async () => {
  script({text: 'Столица Кыргызстана — Бишкек.'}, {text: 'Там около миллиона жителей.'});
  await boss.turn('Какая столица у Кыргызстана?');
  await boss.turn('А сколько там жителей?');
  const msgs = lastReq().input.filter(m => m.role).map(m => m.content).join(' | ');
  assert.match(msgs, /столица у Кыргызстана/); assert.match(msgs, /Бишкек/); assert.match(msgs, /сколько там жителей/);
  assert.match(lastReq().instructions, /Asia\/Bishkek/);
});

test('длинный диалог: история сжимается, запрос не разрастается', async () => {
  for (let i = 0; i < 14; i++) { script({text: `Ответ номер ${i}.`}); await boss.turn(`Вопрос номер ${i}`); }
  await new Promise(r => setTimeout(r, 50));
  script({text: 'Продолжаем.'}); await boss.turn('Ещё вопрос');
  assert.ok(lastReq().input.length <= 17);
  assert.match(lastReq().instructions, /КРАТКОЕ СОДЕРЖАНИЕ/);
});

test('задача: разговорное имя → подтверждение → исправление срока → создание ровно один раз', async () => {
  const before = writes(mock).length;
  script(call('propose_action', {type: 'task_create', employee: 'Людочке', title: 'Проверить настройки CRM', deadline: '2026-12-23T18:00:00+06:00'}),
    {text: 'Задача — проверить настройки CRM. Ответственная — Людмила, срок — завтра. Всё верно?'});
  let r = await boss.turn('Джарвис, поставь Людочке задачу проверить настройки CRM до завтра');
  assert.equal(r.done.pending, true); assert.match(r.said, /Людмила/);
  assert.equal(writes(mock).length, before, 'до подтверждения в Битрикс24 ничего не пишется');
  const toolOut = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(toolOut.status, 'awaiting_confirmation'); assert.equal(toolOut.action['ответственный'], 'Людмила Петрова');

  script(call('revise_pending_action', {changes_json: '{"deadline":"2026-12-25T18:00:00+06:00"}'}), {text: 'Хорошо, срок — пятница. Остальное без изменений. Создавать?'});
  r = await boss.turn('Нет, до пятницы');
  assert.equal(r.done.pending, true); assert.equal(writes(mock).length, before);
  const revised = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(revised.action['название'], 'Проверить настройки CRM'); assert.match(revised.action['срок'], /12-25/);
  assert.match(lastReq().instructions, /ОЖИДАЕТ ПОДТВЕРЖДЕНИЯ/);

  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Готово, задача создана.'});
  r = await boss.turn('Да, давай');
  assert.ok(r.types.includes('state') && r.events.some(e => e.v === 'executing'));
  assert.equal(r.done.pending, false);
  const created = writes(mock).slice(before);
  assert.equal(created.length, 1);
  assert.deepEqual([created[0].method, created[0].params.fields.RESPONSIBLE_ID, created[0].params.fields.DEADLINE], ['tasks.task.add', 5, '2026-12-25T18:00:00+06:00']);
  assert.deepEqual(Object.keys(created[0].params.fields).sort(), ['DEADLINE', 'DESCRIPTION', 'RESPONSIBLE_ID', 'TITLE'], 'те же поля, что отправлял прежний воркфлоу');
  assert.ok(mock.state.bitrixCalls.some(c => c.method === 'tasks.task.get'), 'результат проверен контрольным чтением');

  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Эта задача уже создана, дубликат не нужен.'});
  r = await boss.turn('Да, давай');
  assert.equal(writes(mock).length, before + 1, 'повторное подтверждение не создаёт дубликат');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).reason, 'nothing_pending');
});

test('самовольные действия: модель не может подтвердить поручение в той же реплике', async () => {
  const before = writes(mock).length;
  script(call('propose_action', {type: 'task_create', employee: 'Алине', title: 'Самовольная задача'}), call('confirm_pending_action', {decision: 'confirm'}), {text: 'Подготовил задачу для Алины. Создавать?'});
  const r = await boss.turn('Надо бы Алине что-нибудь поручить');
  assert.equal(writes(mock).length, before);
  assert.equal(JSON.parse(lastReq().input.filter(i => i.type === 'function_call_output').at(-1).output).reason, 'same_turn');
  assert.equal(r.done.pending, true);
});

test('отмена поручения', async () => {
  const before = writes(mock).length;
  script(call('confirm_pending_action', {decision: 'cancel'}), {text: 'Отменил.'});
  const r = await boss.turn('Стой, не надо, передумала');
  assert.equal(r.done.pending, false); assert.equal(writes(mock).length, before);
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Подтверждать нечего.'});
  await boss.turn('Да');
  assert.equal(writes(mock).length, before);
});

test('сообщение: получатель определяется по имени, отправка только после «да»', async () => {
  script(call('propose_action', {type: 'message_send', employee: 'Алине', message: 'Встреча переносится'}), {text: 'Написать Алине Сыдыковой: «Встреча переносится». Отправлять?'});
  await boss.turn('Напиши Алине, что встреча переносится');
  assert.equal(mock.state.messages.length, 0);
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Отправлено.'});
  await boss.turn('Ага');
  assert.deepEqual(mock.state.messages, [{to: 7, text: 'Встреча переносится'}]);
});

test('неоднозначный сотрудник: поручение не готовится, выдаются варианты', async () => {
  script(call('propose_action', {type: 'task_create', employee: 'Саше', title: 'Позвонить клиенту'}), {text: 'Какому Александру — Киму или Орлову?'});
  const r = await boss.turn('Поставь Саше задачу позвонить клиенту');
  const out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(out.status, 'need_clarification'); assert.equal(out.candidates.length, 2); assert.equal(r.done.pending, false);
});

test('несуществующий ID сотрудника не подставляется', async () => {
  script(call('propose_action', {type: 'task_create', employee: '9999', title: 'Тест'}), {text: 'Такого сотрудника нет.'});
  const r = await boss.turn('Поставь задачу сотруднику 9999');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).status, 'employee_not_found');
  assert.equal(r.done.pending, false);
});

test('удаление: два подтверждения с предупреждением', async () => {
  script(call('propose_action', {type: 'task_delete', task_id: 100}), {text: 'Удалить задачу номер сто? Это необратимо.'});
  await boss.turn('Удали задачу сто');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Задача будет удалена безвозвратно. Скажите «подтверждаю удаление».'});
  let r = await boss.turn('Да');
  assert.ok(mock.state.tasks.some(t => t.id === '100'), 'после первого «да» задача цела'); assert.equal(r.done.pending, true);
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Удалено.'});
  await boss.turn('Подтверждаю удаление');
  assert.ok(!mock.state.tasks.some(t => t.id === '100'));
});

test('поиск в Битрикс24: чтение без подтверждения; изменяющий метод через чтение недоступен', async () => {
  script(call('crm_search', {entity: 'deal', text: 'Ала-Тоо'}), {text: 'Есть одна сделка: внедрение Битрикс двадцать четыре для Ала-Тоо на сто двадцать тысяч.'});
  const r = await boss.turn('Найди сделку по Ала-Тоо');
  assert.match(r.said, /Ала-Тоо/); assert.equal(r.done.pending, false);
  script(call('bitrix_read', {method: 'crm.deal.delete', params_json: '{"id":31}'}), {text: 'Так удалить нельзя.'});
  await boss.turn('Попробуй удалить её напрямую');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).error, 'method_not_allowed');
  assert.ok(!mock.state.bitrixCalls.some(c => c.method === 'crm.deal.delete'));
});

test('аналитика сделок: выручка за период считается сервером по всем страницам', async () => {
  script(call('deals_report', {date_from: '2026-12-01', date_to: '2026-12-31'}), {text: 'За декабрь две успешные сделки на двести тысяч сомов.'});
  await boss.turn('Какая выручка за декабрь?');
  let out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(out.deals, 2); assert.deepEqual(out.sum, {KGS: 200000.5}); assert.equal(out.status, 'успешные'); assert.equal(out.partial, undefined);
  script(call('deals_report', {date_from: '2026-12-01', date_to: '2026-12-31', status: 'all', date_field: 'closed', group_by: 'employee'}), {text: 'Разбивка готова.'});
  await boss.turn('А по сотрудникам, включая проигранные?');
  out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(out.deals, 3); assert.equal(out.by_result['проигранные'].count, 1);
  assert.deepEqual(out.groups.map(g => [g.name, g.count]), [['Алина Сыдыкова', 2], ['Людмила Петрова', 1]]);
  assert.equal(writes(mock).filter(c => c.method.startsWith('crm.deal')).length, 0, 'отчёт ничего не меняет');
});

test('задачи: «сколько у меня задач» — только незавершённые и число просроченных', async () => {
  script(call('find_tasks', {employee: 'я'}), {text: 'У Вас нет открытых задач.'});
  await boss.turn('Сколько у меня задач?');
  const req = mock.state.bitrixCalls.filter(c => c.method === 'tasks.task.list' && !c.params.filter['<DEADLINE']).at(-1);
  assert.equal(req.params.filter['<REAL_STATUS'], 5); assert.equal(req.params.filter.RESPONSIBLE_ID, 1);
  const out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(out.scope, 'только незавершённые'); assert.equal(typeof out.overdue, 'number');
});

test('встреча с сотрудником: он добавляется участником; встречу можно изменить; всё через подтверждение', async () => {
  script(call('propose_action', {type: 'event_create', title: 'Обсуждение внедрения', deadline: '2026-12-24T15:00:00+06:00', attendees: ['Алине', 'Людочке']}), {text: 'Встреча с Алиной и Людмилой завтра в три. Создавать?'});
  await boss.turn('Назначь встречу с Алиной и Людочкой послезавтра в три');
  assert.equal(mock.state.events.length, 0);
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action['участники'], 'Алина Сыдыкова, Людмила Петрова');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Готово.'});
  await boss.turn('Ооба');
  assert.deepEqual(mock.state.events[0].attendees, [1, 7, 5]); assert.equal(mock.state.events[0].is_meeting, 'Y'); assert.equal(mock.state.events[0].to, '2026-12-24T10:00:00.000Z');
  script(call('propose_action', {type: 'event_update', entity_id: 701, deadline: '2026-12-24T16:00:00+06:00'}), {text: 'Перенести на четыре?'});
  await boss.turn('Перенеси её на четыре');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Перенёс.'});
  await boss.turn('Да');
  const moved = mock.state.events[1].update;
  assert.equal(moved.from, '2026-12-24T16:00:00+06:00'); assert.equal(moved.id, 701);
  assert.equal(moved.name, 'Обсуждение внедрения', 'название обязательно при каждом изменении — берётся из календаря');
  assert.equal(moved.to, '2026-12-24T11:30:00.000Z', 'прежняя длительность (полтора часа) сохранена');
  assert.equal(moved.type, 'user'); assert.equal(moved.ownerId, 1);
});

test('встреча: место проведения и напоминания передаются в календарь', async () => {
  const n = mock.state.events.length;
  script(call('propose_action', {type: 'event_create', title: 'Презентация клиенту', deadline: '2026-12-25T11:00:00+06:00', location: 'Офис, переговорная 2', remind_minutes: [15, 60, 1440]}), {text: 'Встреча в переговорной, напомню за пятнадцать минут, за час и за день. Создавать?'});
  await boss.turn('Поставь презентацию клиенту в пятницу в одиннадцать в переговорной два, напомни за пятнадцать минут, за час и за день');
  const human = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action;
  assert.equal(human['место'], 'Офис, переговорная 2'); assert.equal(human['напоминание'], 'за 15 мин, за 1 ч, за 1 дн.');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Готово.'});
  await boss.turn('Да');
  const ev = mock.state.events[n];
  assert.equal(ev.location, 'Офис, переговорная 2');
  assert.deepEqual(ev.remind, [{type: 'min', count: 15}, {type: 'hour', count: 1}, {type: 'day', count: 1}]);
  script(call('propose_action', {type: 'event_update', entity_id: 705, location: 'Zoom', remind_minutes: [30]}), {text: 'Перенести в Zoom и напомнить за полчаса?'});
  await boss.turn('Перенеси её в зум и напомни за полчаса');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Изменил.'});
  await boss.turn('Да');
  const up = mock.state.events.at(-1).update;
  assert.equal(up.location, 'Zoom'); assert.deepEqual(up.remind, [{type: 'min', count: 30}]); assert.equal(up.from, undefined, 'время не тронуто');
});

test('задача без срока создаётся: поле DEADLINE в Битрикс24 не отправляется', async () => {
  script(call('propose_action', {type: 'task_create', employee: 'Алине', title: 'Обновить регламент'}), {text: 'Задача для Алины — обновить регламент, без срока. Создавать?'});
  await boss.turn('Поставь Алине задачу обновить регламент');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action['срок'], 'без срока');
  assert.match(lastReq().instructions, /Срок у задачи необязателен/);
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Создал.'});
  await boss.turn('Да');
  const add = mock.state.bitrixCalls.filter(c => c.method === 'tasks.task.add').at(-1);
  assert.equal(add.params.fields.TITLE, 'Обновить регламент'); assert.ok(!('DEADLINE' in add.params.fields));
});

test('задача другому сотруднику: пустой или «мусорный» срок от модели не мешает — задача готовится без срока', async () => {
  for (const bad of ['', 'null', 'без срока', 'none']) {
    script(call('propose_action', {type: 'task_create', employee: 'Людмиле', title: 'Позвонить поставщику', deadline: bad}), {text: 'Без срока. Создавать?'});
    await boss.turn('Поставь Людмиле задачу позвонить поставщику');
    const out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
    assert.equal(out.status, 'awaiting_confirmation', JSON.stringify(bad)); assert.equal(out.action['срок'], 'без срока');
  }
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Создал.'});
  await boss.turn('Да');
  const add = mock.state.bitrixCalls.filter(c => c.method === 'tasks.task.add').at(-1);
  assert.equal(add.params.fields.RESPONSIBLE_ID, 5); assert.ok(!('DEADLINE' in add.params.fields));
  script(call('propose_action', {type: 'task_create', employee: 'Людмиле', title: 'Отчёт', deadline: '2026-12-28'}), {text: 'До понедельника. Создавать?'});
  await boss.turn('Поставь Людмиле отчёт до понедельника');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action['срок'], '2026-12-28T18:00:00+06:00');
  script(call('confirm_pending_action', {decision: 'cancel'}), {text: 'Отменил.'}); await boss.turn('Отмена');
});

test('экран «жду подтверждения»: только в реплике с вопросом; посторонний разговор его снимает, а затем отменяет поручение', async () => {
  const before = writes(mock).length;
  script(call('propose_action', {type: 'message_send', employee: 'Алине', message: 'Ты где?'}), {text: 'Написать Алине «Ты где?» — отправлять?'});
  let r = await boss.turn('Спроси у Алины, где она');
  assert.equal(r.done.pending, true);
  script({text: 'Погода — не мой профиль, а вот сообщение Алине ждёт Вашего слова.'});
  r = await boss.turn('А какая сегодня погода?');
  assert.equal(r.done.pending, false, 'в обычной реплике экран подтверждения не показывается');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Отправил.'});
  r = await boss.turn('Да, отправляй');
  assert.equal(writes(mock).length, before + 1, 'после одной посторонней реплики «да» ещё действует');
  script(call('propose_action', {type: 'message_send', employee: 'Алине', message: 'Жду'}), {text: 'Отправлять?'});
  await boss.turn('Напиши Алине: жду');
  script({text: 'Раз.'}, {text: 'Два.'});
  await boss.turn('Как дела?'); await boss.turn('Что нового?');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Поручение уже отменено, назовите его заново.'});
  await boss.turn('Да');
  assert.equal(writes(mock).length, before + 1, 'после двух посторонних реплик поручение отменено');
});

test('«поставь мне задачу»: исполнитель и постановщик — сам пользователь, он не ищется как другой сотрудник', async () => {
  for (const word of ['мне', 'я', 'себе', 'Айжан Тестова', '1']) {
    script(call('propose_action', {type: 'task_create', employee: word, title: 'Проверить почту'}), {text: 'Задача Вам — проверить почту, без срока. Создавать?'});
    await boss.turn('Поставь мне задачу проверить почту');
    const out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
    assert.equal(out.status, 'awaiting_confirmation', word); assert.equal(out.action['ответственный'], 'Айжан Тестова', word);
  }
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Создал.'});
  await boss.turn('Да');
  const f = mock.state.bitrixCalls.filter(c => c.method === 'tasks.task.add').at(-1).params.fields;
  assert.equal(f.RESPONSIBLE_ID, 1); assert.ok(!('CREATED_BY' in f));
  const ins = lastReq().instructions;
  assert.match(ins, /С тобой говорит Айжан Тестова \(ID в Битрикс24 1\)/); assert.match(ins, /в мужском роде/);
});

test('задача без исполнителя и без срока: исполнителем становится сам пользователь, ничего не переспрашивается', async () => {
  script(call('propose_action', {type: 'task_create', title: 'Купить воду', employee: '', deadline: ''}), {text: 'Задача Вам — купить воду, без срока. Создавать?'});
  const r = await boss.turn('Создай задачу купить воду');
  const out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(out.status, 'awaiting_confirmation'); assert.equal(out.action['ответственный'], 'Айжан Тестова'); assert.equal(out.action['срок'], 'без срока');
  assert.equal(r.done.pending, true);
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Создал.'});
  await boss.turn('Да');
  const f = mock.state.bitrixCalls.filter(c => c.method === 'tasks.task.add').at(-1).params.fields;
  assert.equal(f.RESPONSIBLE_ID, 1); assert.ok(!('DEADLINE' in f));
});

test('без срока: явный флаг no_deadline; срок можно убрать у уже подготовленной задачи', async () => {
  script(call('propose_action', {type: 'task_create', employee: 'Алине', title: 'Сверить договор', no_deadline: true, deadline: '2026-12-30T18:00:00+06:00'}), {text: 'Без срока. Создавать?'});
  await boss.turn('Поставь Алине задачу сверить договор, без срока');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action['срок'], 'без срока');
  script(call('revise_pending_action', {changes_json: '{"deadline":"2026-12-29T18:00:00+06:00"}'}), {text: 'До вторника. Создавать?'});
  await boss.turn('Нет, давай до вторника');
  assert.match(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action['срок'], /12-29/);
  script(call('revise_pending_action', {changes_json: '{"no_deadline":true}'}), {text: 'Убрал срок. Создавать?'});
  await boss.turn('Хотя нет, убери срок совсем');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action['срок'], 'без срока');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Создал.'});
  await boss.turn('Да');
  const f = mock.state.bitrixCalls.filter(c => c.method === 'tasks.task.add').at(-1).params.fields;
  assert.equal(f.RESPONSIBLE_ID, 7); assert.ok(!('DEADLINE' in f));
  assert.match(lastReq().instructions, /no_deadline: true/);
});

test('режим по умолчанию — срок обязателен: без срока задача не готовится, ассистенту велено честно сказать об этом и спросить дату', async () => {
  srv.cfg.taskDeadlineRequired = true;
  try {
    const before = writes(mock).length;
    script(call('propose_action', {type: 'task_create', employee: 'Алине', title: 'Задача без даты', no_deadline: true}), {text: 'Без срока поставить не могу. На какую дату ставить?'});
    let r = await boss.turn('Поставь Алине задачу без срока');
    let out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
    assert.equal(out.status, 'need_more_info'); assert.match(out.missing, /срок задачи/); assert.equal(r.done.pending, false);
    assert.match(lastReq().instructions, /без срока поставить не можешь/); assert.doesNotMatch(lastReq().instructions, /Срок у задачи необязателен/);
    script(call('propose_action', {type: 'task_create', employee: 'Алине', title: 'Задача без даты', deadline: '2026-12-28'}), {text: 'До понедельника. Создавать?'});
    r = await boss.turn('Тогда до понедельника');
    assert.equal(r.done.pending, true);
    script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Создал.'});
    await boss.turn('Да');
    const created = writes(mock).slice(before);
    assert.equal(created.length, 1); assert.equal(created[0].params.fields.DEADLINE, '2026-12-28T18:00:00+06:00');
  } finally { srv.cfg.taskDeadlineRequired = false; }
});

test('смена портала: если ID из настроек нет среди сотрудников, берётся владелец вебхука', async () => {
  const bakyt = await device(srv.base, CODES.bakyt);          // у него в настройках ID 8
  mock.state.users = mock.state.users.filter(u => u.ID !== '8'); mock.state.webhookOwner = '7';
  srv.app.bitrix.roster(true); await srv.app.bitrix.roster(true);
  script(call('propose_action', {type: 'task_create', employee: 'мне', title: 'Тест портала'}), {text: 'Создавать?'});
  await bakyt.turn('Поставь мне задачу');
  assert.equal(JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output).action['ответственный'], 'Алина Сыдыкова');
  assert.match(lastReq().instructions, /С тобой говорит Алина Сыдыкова/);
  script(call('confirm_pending_action', {decision: 'cancel'}), {text: 'Отменил.'}); await bakyt.turn('Отмена');
  mock.state.users.push({ID: '8', NAME: 'Александр', LAST_NAME: 'Ким', WORK_POSITION: 'Разработчик'}); mock.state.webhookOwner = null; await srv.app.bitrix.roster(true);
});

test('сделка: поле редактируется через подтверждение', async () => {
  script(call('propose_action', {type: 'crm_update', entity: 'deal', entity_id: 32, fields_json: '{"OPPORTUNITY":95000}'}), {text: 'Изменить сумму сделки на девяносто пять тысяч?'});
  await boss.turn('Поменяй сумму в сделке по клинике на девяносто пять тысяч');
  assert.ok(!mock.state.bitrixCalls.some(c => c.method === 'crm.deal.update'));
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Сумма обновлена.'});
  await boss.turn('Да');
  assert.deepEqual(mock.state.bitrixCalls.find(c => c.method === 'crm.deal.update').params, {id: 32, fields: {OPPORTUNITY: 95000}});
});

test('характер: в инструкции — краткость, два языка, не справочник', () => {
  const ins = lastReq().instructions;
  assert.match(ins, /кыргызском/); assert.match(ins, /не справочник, не калькулятор, не психолог и не разработчик/); assert.match(ins, /Твоё дело — Битрикс24/); assert.match(ins, /одна-две короткие фразы/); assert.match(ins, /Юмор/);
});

test('кыргызский: ответ озвучивает модель с поддержкой кыргызского; при отказе — запасная; русский остаётся на быстрой', async () => {
  let n = mock.state.ttsCalls.length;
  script({text: 'Саламатсызбы! Бүгүн сизде эки тапшырма бар.'});
  const r = await boss.turn('Саламатсызбы, бүгүн менде канча тапшырма бар?');
  assert.ok(r.audioBytes > 0);
  assert.deepEqual([...new Set(mock.state.ttsCalls.slice(n).map(c => c.model + '/' + c.lang))], ['eleven_v4_turbo/ky']);
  mock.state.rejectTtsModel = 'eleven_v4_turbo'; n = mock.state.ttsCalls.length;
  script({text: 'Макул, азыр карап берем.'});
  const r2 = await boss.turn('Жолугушууларды айтыңыз');
  mock.state.rejectTtsModel = null;
  assert.ok(r2.audioBytes > 0, 'звук есть и при отказе первой модели');
  assert.ok(mock.state.ttsCalls.slice(n).some(c => c.model === 'eleven_v4' && c.lang === 'ky'));
  n = mock.state.ttsCalls.length;
  script({text: 'Конечно, продолжаем по-русски.'});
  await boss.turn('Давай по-русски');
  assert.deepEqual([...new Set(mock.state.ttsCalls.slice(n).map(c => c.model + '/' + c.lang))], ['eleven_flash_v2_5/ru']);
});

test('ошибки API: сбой Битрикс24 честно возвращается модели, сбой модели — клиенту', async () => {
  script(call('propose_action', {type: 'task_create', employee: 'Алине', title: 'Задача при сбое'}), {text: 'Создавать?'});
  await boss.turn('Поставь Алине задачу');
  mock.state.failBitrix = 'tasks.task.add';
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Не получилось: Битрикс отказал в доступе.'});
  await boss.turn('Да');
  mock.state.failBitrix = null;
  const out = JSON.parse(lastReq().input.find(i => i.type === 'function_call_output').output);
  assert.equal(out.status, 'failed'); assert.match(out.note, /НЕ выполнено/);
  assert.ok(!mock.state.tasks.some(t => t.title === 'Задача при сбое'));
  script('http500');
  const r = await boss.turn('Привет');
  assert.deepEqual(r.events.find(e => e.t === 'error'), {t: 'error', code: 'brain_http_500'});
  script({text: 'Снова на связи.'});
  assert.match((await boss.turn('Ты тут?')).said, /на связи/, 'после сбоя диалог продолжается');
});

test('перебивание: эхо собственного голоса игнорируется, настоящая реплика отменяет прежний ответ', async () => {
  mock.state.ttsDelay = 120;
  script({text: 'Это очень длинный ответ про погоду в Бишкеке. Он состоит из нескольких фраз. И продолжается дальше.', slow: 30});
  const first = boss.turn('Расскажи про погоду');
  await new Promise(r => setTimeout(r, 400));
  mock.state.heard.push('погоду в Бишкеке');
  const echo = await boss.turn('', {barge: true, audio: true});
  assert.deepEqual(echo.types, ['echo']);
  mock.state.heard.push('Стоп, хватит');
  script({text: 'Молчу.'});
  const real = await boss.turn('', {barge: true, audio: true});
  const interrupted = await first;
  mock.state.ttsDelay = 0;
  assert.match(real.said, /Молчу/);
  assert.ok(interrupted.types.includes('aborted') && !interrupted.done, 'прежний ответ остановлен');
  assert.match(lastReq().input.map(m => m.content || '').join(' '), /ответ прерван пользователем/);
});

test('перебивание: отмена запроса клиентом останавливает генерацию и озвучку', async () => {
  mock.state.ttsDelay = 150;
  const n = mock.state.ttsTexts.length;
  script({text: 'Первая фраза ответа. Вторая фраза ответа. Третья фраза ответа. Четвёртая фраза ответа. Пятая фраза.', slow: 60});
  const ac = new AbortController();
  const p = boss.turn('Говори долго', {signal: ac.signal}).catch(e => e.name);
  await new Promise(r => setTimeout(r, 350)); ac.abort();
  assert.equal(await p, 'AbortError');
  await new Promise(r => setTimeout(r, 500));
  mock.state.ttsDelay = 0;
  assert.ok(mock.state.ttsTexts.length - n < 5, 'оставшиеся фразы не озвучивались');
  assert.equal(srv.app.turns.isBusy('boss'), false);
});

test('память: «запомни», единая память на двух устройствах, изоляция другого пользователя', async () => {
  script(call('remember', {text: 'Пользователь пьёт кофе без сахара', category: 'preference'}), {text: 'Запомнил.'});
  await boss.turn('Запомни, что я пью кофе без сахара');
  const pc = await device(srv.base, CODES.boss);                       // второе устройство того же пользователя
  script({text: 'Без сахара, как Вы любите.'});
  await pc.turn('Какой кофе мне заказать?');
  assert.match(lastReq().instructions, /кофе без сахара/);
  assert.match(lastReq().input.map(m => m.content || '').join(' '), /Запомни, что я пью кофе/);
  const bakyt = await device(srv.base, CODES.bakyt);
  script({text: 'Не знаю Ваших предпочтений.'});
  await bakyt.turn('Какой кофе я люблю?');
  assert.doesNotMatch(lastReq().instructions, /кофе без сахара/);
  assert.doesNotMatch(JSON.stringify(lastReq().input), /кофе без сахара|Запомни/, 'чужая история не попадает в контекст');
  const mem = await (await bakyt.get('/api/memory')).json();
  assert.equal(mem.facts.length, 0);
});

test('подтверждение привязано к пользователю: чужое «да» не выполняет поручение', async () => {
  const before = writes(mock).length, bakyt = await device(srv.base, CODES.bakyt);
  script(call('propose_action', {type: 'message_send', employee: 'Людмиле', message: 'Отчёт готов?'}), {text: 'Отправлять?'});
  await boss.turn('Спроси у Людмилы, готов ли отчёт');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Нечего подтверждать.'});
  await bakyt.turn('Да');
  assert.equal(writes(mock).length, before);
  script(call('confirm_pending_action', {decision: 'cancel'}), {text: 'Отменил.'}); await boss.turn('Отмена');
});

test('восстановление после перезапуска: память и история на месте, неподтверждённое поручение не выполняется', async () => {
  script(call('propose_action', {type: 'task_create', employee: 'Алине', title: 'Задача до перезапуска'}), {text: 'Создавать?'});
  await boss.turn('Поставь Алине задачу до перезапуска');
  const before = writes(mock).length, cookie = boss.cookie;
  await srv.close();
  srv = await startApp(mock, {JARVIS_DATA_DIR: srv.cfg.dataDir});
  boss = await device(srv.base, CODES.boss);
  assert.equal((await fetch(srv.base + '/api/status', {headers: {Cookie: cookie}}).then(r => r.json())).authorized, true, 'прежняя cookie действует');
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'После перезапуска поручение нужно назвать заново.'});
  await boss.turn('Да');
  assert.equal(writes(mock).length, before);
  assert.match(lastReq().instructions, /кофе без сахара/);
  assert.match(lastReq().input.map(m => m.content || '').join(' '), /задачу до перезапуска/);
});

test('обновление страницы: контекст разговора очищается, «запомни…» остаётся, ожидающее поручение отменяется', async () => {
  script(call('propose_action', {type: 'message_send', employee: 'Алине', message: 'Привет'}), {text: 'Отправлять?'});
  await boss.turn('Напиши Алине привет');
  const before = writes(mock).length;
  const r = await fetch(srv.base + '/api/session/new', {method: 'POST', headers: {Cookie: boss.cookie}});
  assert.equal(r.status, 200);
  script(call('confirm_pending_action', {decision: 'confirm'}), {text: 'Подтверждать нечего.'});
  await boss.turn('Да');
  assert.equal(writes(mock).length, before, 'поручение, начатое до обновления, не выполняется');
  const first = mock.state.requests.filter(x => x.stream).at(-2);
  assert.equal(first.input.length, 1, 'прошлые реплики в модель не уходят');
  assert.doesNotMatch(first.instructions, /КРАТКОЕ СОДЕРЖАНИЕ|ПОСЛЕДНИЕ ПОРУЧЕНИЯ/);
  assert.match(first.instructions, /кофе без сахара/, 'долгосрочная память сохранена');
  assert.equal((await fetch(srv.base + '/api/session/new', {method: 'POST'})).status, 401);
});

test('распознавание: пустая запись не запускает модель; имена сотрудников подсказываются распознаванию', async () => {
  const n = mock.state.requests.length;
  mock.state.heard.push('');
  assert.deepEqual((await boss.turn('', {audio: true})).types, ['empty']);
  assert.equal(mock.state.requests.length, n);
});

test('приветствие «Джарвис на связи» синтезируется один раз и отдаётся как PCM', async () => {
  const n = mock.state.ttsTexts.length;
  const a = await boss.get('/api/greeting'), b = await boss.get('/api/greeting');
  assert.equal(a.status, 200); assert.equal(a.headers.get('x-sample-rate'), '24000');
  assert.ok((await a.arrayBuffer()).byteLength > 1000); await b.arrayBuffer();
  assert.deepEqual(mock.state.ttsTexts.slice(n), ['Джарвис на связи.']);
});

test('задержка конвейера (на подменных сервисах): от конца речи до первого звука', async () => {
  const samples = [];
  for (let i = 0; i < 5; i++) { mock.state.heard.push('Который час?'); script({text: 'Сейчас полдень. Самое время для кофе.'}); samples.push((await boss.turn('', {audio: true})).done.metrics); }
  const avg = k => Math.round(samples.reduce((s, m) => s + m[k], 0) / samples.length);
  console.log(`    [замер] распознавание ${avg('stt_ms')} мс · первый текст ${avg('first_text_ms')} мс · первый звук ${avg('first_audio_ms')} мс · всего ${avg('total_ms')} мс (без сетевых задержек реальных API)`);
  assert.ok(avg('first_audio_ms') < 500);
});
