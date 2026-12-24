// Одна реплика диалога: (аудио → текст) → модель с инструментами → фразы → потоковая озвучка.
// Клиенту уходит поток NDJSON: {t:'heard'} {t:'state'} {t:'say'} {t:'a',d:<base64 PCM>} {t:'done'}.
import {randomUUID} from 'node:crypto';
import {createChunker, isKyrgyz} from './speech.js';
import {buildInstructions} from './brain.js';
import {norm} from './names.js';
import {fullName} from './bitrix.js';

// Перебивание: не услышал ли микрофон голос самого ассистента? Все слова реплики есть в том, что он сейчас говорил → эхо.
export function isEcho(heard, spoken) {
  const h = norm(heard).split(' ').filter(Boolean);
  if (!h.length) return true;
  const s = new Set(norm(spoken).split(' '));
  if (!s.size) return false;
  const hit = h.filter(w => s.has(w)).length;
  return h.length <= 3 ? hit === h.length : hit / h.length >= 0.8;
}

export function createTurns({cfg, brain, stt, tts, tools, memory, gate, bitrix, dot, clock = Date.now}) {
  const active = new Map();      // uid -> {controller, turnId}
  const speaking = new Map();    // uid -> текст, который ассистент произносит/произнёс последним

  async function run({user, input, barge = false, cut: heardCut = false, emit, signal}) {
    const uid = user.id, turnId = randomUUID(), t0 = clock();
    const metrics = {};
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, {once: true});
    let text = '', spoken = '', completed = false, heard = false, cut = false, release = () => {};
    try {
      // 1. Распознавание
      if (input.audio) {
        let hints = '';
        try { if (bitrix.ready) hints = [...new Set((await bitrix.roster()).map(u => u.first))].slice(0, 60).join(', '); } catch {}
        text = await stt(input.audio, input.mime, {hints, signal: controller.signal});
        metrics.stt_ms = clock() - t0;
      } else text = String(input.text || '').trim().slice(0, 2000);
      if (!text) { emit({t: 'empty'}); return; }
      if (barge && isEcho(text, speaking.get(uid) || '')) { emit({t: 'echo'}); return; }
      heard = true;
      emit({t: 'heard'});

      // 2. Новая настоящая реплика отменяет предыдущий незавершённый ответ (перебивание)
      const prev = active.get(uid);
      if (prev) {        // дожидаемся, пока прерванный ответ запишет в память то, что успел сказать
        prev.controller.abort();
        await Promise.race([prev.finished, new Promise(r => setTimeout(r, 1500))]);
      }
      if (heardCut) memory.markInterrupted(uid);
      active.set(uid, {controller, turnId, finished: new Promise(r => { release = r; })});
      speaking.set(uid, '');
      emit({t: 'state', v: 'thinking'});

      // 3. Кто говорит: сверяем ID пользователя с порталом. Если в настройках его нет или такого сотрудника нет на портале
      //    (например, после смены портала) — берём владельца вебхука, чтобы «мне», «мои задачи» относились к нему.
      if (bitrix.ready) {
        try {
          const roster = await bitrix.roster();
          let self = roster.find(u => u.id === user.bitrixId);
          if (!self) { const id = await bitrix.me(); self = roster.find(u => u.id === id); if (id) user = {...user, bitrixId: id}; }
          if (self) user = {...user, name: fullName(self)};
        } catch {}
      }
      // Контекст
      const ctx = memory.context(uid, text);
      const pending = gate.get(uid);
      const instructions = buildInstructions({cfg, user, memoryText: ctx.text, pending, crm: bitrix.ready, dotNews: dot?.enabled ? dot.news(uid) : '', clock});
      const toolCtx = {uid, user, turnId, userSpoke: true, emit};

      // 4. Озвучка по фразам: запрос следующей фразы уходит, пока звучит текущая
      const queue = [];
      let pumping = null, ttsFailed = false, ky = false;
      // Одновременно открыто не более двух запросов к ElevenLabs: текущая фраза и следующая (лимиты тарифа на параллельные запросы).
      const prefetch = () => { for (const item of queue.slice(0, 2)) if (!item.res) { item.res = tts.open(item.sentence, controller.signal, item.lang); item.res.catch(() => {}); } };
      const pump = async () => {
        while (queue.length && !controller.signal.aborted) {
          prefetch();
          const item = queue[0];
          try {
            for await (const chunk of tts.read(await item.res)) {
              if (controller.signal.aborted) break;
              if (metrics.first_audio_ms == null) metrics.first_audio_ms = clock() - t0;
              emit({t: 'a', d: chunk.toString('base64')});
              prefetch();
            }
          } catch { if (!controller.signal.aborted && !ttsFailed) { ttsFailed = true; emit({t: 'tts_error'}); } }
          queue.shift();
        }
      };
      const say = sentence => {
        spoken += (spoken ? ' ' : '') + sentence;
        speaking.set(uid, spoken);
        if (metrics.first_text_ms == null) metrics.first_text_ms = clock() - t0;
        emit({t: 'say', text: sentence});
        if (!tts.ready || ttsFailed) return;
        // Язык ответа определяется один раз на реплику: по словам пользователя и по началу ответа.
        if (!ky && (isKyrgyz(text) || isKyrgyz(spoken))) ky = true;
        queue.push({sentence, res: null, lang: ky ? 'ky' : 'ru'});
        prefetch();
        if (!pumping) pumping = pump().finally(() => { pumping = null; });
      };
      const chunker = createChunker(say);

      // 5. Модель и инструменты
      const out = await brain.reply({instructions, tools: tools.schemas, signal: controller.signal,
        messages: [...ctx.messages, {role: 'user', content: text}],
        runTool: (name, args) => tools.run(name, args, toolCtx),
        onText: d => chunker.push(d),
        onTool: name => emit({t: 'state', v: name === 'confirm_pending_action' ? 'thinking' : 'working'})});
      chunker.end();
      if (!spoken) say(out.exhausted ? 'Не получилось довести запрос до конца. Попробуйте сформулировать иначе.' : 'Не нашёлся с ответом. Повторите, пожалуйста.');
      completed = true;
      gate.markAnnounced(uid, turnId);          // параметры поручения сформулированы и отправлены пользователю
      if (dot?.enabled) dot.news(uid, true);
      while (pumping) await pumping;
      if (controller.signal.aborted) { cut = true; throw new Error('aborted'); }
      metrics.total_ms = clock() - t0;
      const dropped = gate.idle(uid, turnId);
      if (dropped) memory.logAction(uid, {id: dropped.id, type: dropped.action.type, summary: Object.values(dropped.action.human).map(v => (typeof v === 'object' ? JSON.stringify(v) : v)).join('; ').slice(0, 300), status: 'отменено: не подтверждено'});
      // Экран «жду подтверждения» — только если вопрос о подтверждении задан именно в этой реплике.
      const p = gate.get(uid), asking = !!p && p.turnId === turnId;
      emit({t: 'done', pending: asking, destructive: asking && !!p.action.destructive, metrics});
    } catch (e) {
      if (controller.signal.aborted) emit({t: 'aborted'});
      else emit({t: 'error', code: /^(stt_http_\d+|brain_http_\d+|stt_invalid_result|brain_failed)$/.test(e.message) ? e.message : 'internal_error'});
    } finally {
      signal?.removeEventListener('abort', onAbort);
      // В память попадает то, что реально было сказано, с пометкой о прерывании.
      if (heard) memory.addTurn(uid, text, spoken, {interrupted: cut || (!completed && !!spoken)});
      if (active.get(uid)?.turnId === turnId) active.delete(uid);
      release();
    }
  }
  return {run, isBusy: uid => active.has(uid)};
}
