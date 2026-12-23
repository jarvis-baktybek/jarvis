/**
 * JARVIS 3.0 — голосовой контроллер.
 * Один AudioContext на всю сессию (разблокируется касанием сферы): через него идут и микрофон, и воспроизведение.
 * Микрофон открыт постоянно → непрерывный диалог и перебивание голосом. Речь режется локальным VAD, на сервер уходит
 * готовая реплика (WAV 16 кГц); ответ приходит потоком: текст генерируется, фразы озвучиваются и играют сразу.
 */
(() => {
  'use strict';
  const UI = window.JARVIS_UI, A = window.JarvisAudio;
  const overlay = document.getElementById('access-overlay'), form = document.getElementById('access-form');
  const pin = document.getElementById('access-code'), authError = document.getElementById('access-error');
  if (!UI || !A) return;

  let authorized = false, status = null, phase = 'idle';
  let ctx = null, mic = null, capture = null, sink = null, outAnalyser = null, outData = null, vad = null, resample = null, wake = null;
  let player = null, current = null, greeting = false, cutByTap = false, levelTimer = 0, generation = 0, micLevel = 0;

  const api = async (url, options = {}) => {
    const r = await fetch(url, {credentials: 'same-origin', cache: 'no-store', ...options});
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
    return d;
  };
  async function refreshStatus() {
    try {
      status = await api('/api/status'); authorized = status.authorized; overlay.hidden = authorized; UI.setSystems?.(status.ready);
      if (authorized && !status.ready.brain) UI.setDetail('Сервер не настроен: нет ключа OpenAI');
      else if (authorized && !status.ready.voice) UI.setDetail('Озвучка не настроена: ответы будут без голоса');
    } catch { UI.setDetail('Нет связи с сервером JARVIS'); }
  }
  form.addEventListener('submit', async e => {
    e.preventDefault(); authError.textContent = '';
    try { await api('/api/login', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({code: pin.value})}); pin.value = ''; await refreshStatus(); await freshSession(); }
    catch (err) { authError.textContent = err.message === 'wrong_code' ? 'Неверный код доступа' : err.message === 'too_many_attempts' ? 'Слишком много попыток. Подождите 15 минут' : 'Не удалось войти'; }
  });
  // При каждой загрузке страницы контекст разговора на сервере очищается (память «запомни…» остаётся).
  let freshStarted = false;
  async function freshSession() { if (freshStarted || !authorized) return; freshStarted = true; try { await api('/api/session/new', {method: 'POST'}); } catch { freshStarted = false; } }
  void refreshStatus().then(freshSession);

  function set(next, detail) { phase = next; UI.setState(next); if (detail) UI.setDetail(detail); if (vad) vad.setMode(next === 'speaking' ? 'barge' : 'normal'); }

  /* ---------- Воспроизведение: потоковый PCM через Web Audio, с паузой и продолжением ---------- */
  function createPlayer(rate) {
    let chunks = [], total = 0, scheduled = 0, base = 0, sources = new Set(), paused = false, pausedAt = 0, ended = false, onDrain = null;
    function schedule() {
      if (paused) return;
      let offset = 0;
      for (const c of chunks) {
        const end = offset + c.length;
        if (end > scheduled) {
          const from = Math.max(0, scheduled - offset), data = from ? c.subarray(from) : c;
          const buf = ctx.createBuffer(1, data.length, rate); buf.getChannelData(0).set(data);
          let when = base + scheduled / rate;
          if (when < ctx.currentTime + 0.03) { when = ctx.currentTime + 0.05; base = when - scheduled / rate; }   // старт или догоняем после паузы сети
          const src = ctx.createBufferSource(); src.buffer = buf; src.connect(sink);
          src.onended = () => { sources.delete(src); if (!sources.size && ended && !paused && scheduled >= total) { const f = onDrain; onDrain = null; f && f(); } };
          src.start(when); sources.add(src); scheduled = end;
        }
        offset = end;
      }
    }
    function silence() { for (const s of sources) { s.onended = null; try { s.stop(); } catch {} } sources.clear(); }
    return {
      push(bytes) {
        const n = bytes.length >> 1, f = new Float32Array(n), v = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
        for (let i = 0; i < n; i++) f[i] = v.getInt16(i * 2, true) / 32768;
        chunks.push(f); total += n; schedule();
      },
      end(cb) { ended = true; onDrain = cb; if (!sources.size && scheduled >= total && !paused) { onDrain = null; cb && cb(); } },
      pause() { if (paused) return; pausedAt = Math.max(0, Math.min(scheduled, Math.floor((ctx.currentTime - base) * rate))); paused = true; silence(); },
      resume() { if (!paused) return; paused = false; scheduled = pausedAt; base = 0; schedule(); if (ended && scheduled >= total && !sources.size) { const f = onDrain; onDrain = null; f && f(); } },
      stop() { silence(); chunks = []; total = scheduled = 0; onDrain = null; paused = false; ended = true; },
      get playing() { return sources.size > 0; }, get paused() { return paused; }
    };
  }

  /* ---------- Запуск сессии (строго из касания: требование Safari) ---------- */
  async function start() {
    if (!authorized) { overlay.hidden = false; pin.focus(); return; }
    if (phase !== 'idle') return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return fail('Для микрофона нужен HTTPS');
    const gen = ++generation;
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch {}
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return fail('Браузер не поддерживает Web Audio');
    ctx = new AC({latencyHint: 'interactive'});
    void ctx.resume();
    // Беззвучный буфер в обработчике касания окончательно разблокирует звук на iPhone.
    const unlock = ctx.createBufferSource(); unlock.buffer = ctx.createBuffer(1, 1, 22050); unlock.connect(ctx.destination); unlock.start(0);
    sink = ctx.createGain(); outAnalyser = ctx.createAnalyser(); outAnalyser.fftSize = 512; outData = new Uint8Array(outAnalyser.fftSize);
    sink.connect(outAnalyser); outAnalyser.connect(ctx.destination);
    set('thinking', 'Разрешите доступ к микрофону');
    const greetingPcm = status?.ready.voice ? fetch('/api/greeting', {credentials: 'same-origin'}).then(r => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : Promise.resolve(null);
    try {
      mic = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1}, video: false});
    } catch (e) { if (gen === generation) { await end(); UI.onError(e?.name === 'NotAllowedError' ? 'Разрешите микрофон в настройках' : 'Микрофон недоступен'); } return; }
    if (gen !== generation) { mic.getTracks().forEach(t => t.stop()); return; }
    await setupCapture();
    if (gen !== generation) return;
    try { wake = await navigator.wakeLock?.request('screen'); } catch {}
    levelTimer = setInterval(level, 60);
    ctx.onstatechange = () => { if (ctx && ctx.state !== 'running' && phase !== 'idle' && !document.hidden) void ctx.resume().catch(() => {}); };
    // Приветствие
    const pcm = await greetingPcm;
    if (gen !== generation) return;
    if (pcm && pcm.byteLength > 2) {
      greeting = true; player = createPlayer(status.voiceRate || 24000);
      set('speaking', 'Джарвис на связи');
      player.push(new Uint8Array(pcm)); player.end(() => { greeting = false; listen(); });
    } else listen('Джарвис на связи · говорите');
  }

  async function setupCapture() {
    const source = ctx.createMediaStreamSource(mic), mute = ctx.createGain(); mute.gain.value = 0; mute.connect(ctx.destination);
    resample = A.createResampler(ctx.sampleRate, 16000);
    vad = A.createVad({rate: 16000, onStart: onSpeechStart, onEnd: onSpeechEnd, onLevel: v => { micLevel = v; }});
    const feed = frame => { if (phase !== 'idle' && vad) vad.push(resample(frame)); };
    try {
      await ctx.audioWorklet.addModule('./capture-worklet.js?v=3.2.3');
      capture = new AudioWorkletNode(ctx, 'jarvis-capture', {numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1});
      capture.port.onmessage = e => feed(e.data);
    } catch {                                   // старые браузеры
      capture = ctx.createScriptProcessor(1024, 1, 1);
      capture.onaudioprocess = e => feed(new Float32Array(e.inputBuffer.getChannelData(0)));
    }
    source.connect(capture); capture.connect(mute);
  }

  function level() {
    if (phase === 'speaking' && outAnalyser) {
      outAnalyser.getByteTimeDomainData(outData); let e = 0;
      for (let i = 0; i < outData.length; i += 2) { const d = (outData[i] - 128) / 128; e += d * d; }
      UI.setExternalLevel(Math.min(1, Math.sqrt(e / (outData.length / 2)) * 4.5));
    } else if (phase === 'listening' || phase === 'confirm') UI.setExternalLevel(Math.min(1, Math.max(0, micLevel - 0.008) * 12));
    else UI.setExternalLevel(0);
  }

  function listen(detail) {
    const confirm = current?.pending;
    if (vad) { vad.mute(220); vad.silenceMs = confirm ? 550 : 650; }      // хвост собственного голоса не считается речью
    set(confirm ? 'confirm' : 'listening', detail);
  }

  /* ---------- Речь пользователя ---------- */
  // Запасной режим ?nobarge — без перебивания голосом (если на конкретном устройстве эхоподавление слабое); касание работает всегда.
  const noBarge = new URLSearchParams(location.search).has('nobarge');
  function onSpeechStart({barge}) {
    if (greeting || (noBarge && phase === 'speaking')) return;
    if (phase === 'speaking' && barge && player) { player.pause(); UI.setDetail('Слушаю…'); }     // мгновенно замолкаем
  }
  function onSpeechEnd(samples, {barge}) {
    if (greeting || (noBarge && phase === 'speaking')) return;
    const interrupting = phase === 'speaking' || phase === 'thinking' || phase === 'executing' || (player && player.paused);
    if (!samples) { if (player && player.paused) player.resume(); return; }
    void sendTurn(new Blob([A.encodeWav(samples, 16000)], {type: 'audio/wav'}), interrupting || barge);
  }

  async function sendTurn(blob, barge, attempt = 0) {
    const gen = generation, turn = {ac: new AbortController(), pending: false, done: false, gotAudio: false, real: false};
    const previous = current;
    if (!barge) { current = turn; set('thinking'); }
    let received = false;
    // Сообщаем серверу, что прошлый ответ был оборван на слух, — чтобы это попало в память разговора.
    const cut = cutByTap || (barge && !!player && (player.playing || player.paused));
    try {
      const res = await fetch('/api/turn?' + (barge ? 'barge=1&' : '') + (cut ? 'cut=1' : ''), {method: 'POST', credentials: 'same-origin', headers: {'Content-Type': 'audio/wav'}, body: blob, signal: turn.ac.signal});
      if (res.status === 401) { authorized = false; await end(); overlay.hidden = false; return; }
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || 'HTTP ' + res.status);
      const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '';
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        received = true; buf += dec.decode(value, {stream: true});
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line || gen !== generation) continue;
          let ev; try { ev = JSON.parse(line); } catch { continue; }
          onEvent(ev, turn, previous, barge);
        }
      }
      if (gen === generation && current === turn && turn.real && !turn.done && !turn.failed) finishTurn(turn);
    } catch (err) {
      if (err.name === 'AbortError' || gen !== generation) return;
      if (!received && attempt === 0) { await new Promise(r => setTimeout(r, 700)); return sendTurn(blob, barge, 1); }   // один повтор при обрыве сети
      if (barge && !turn.real) { if (player && player.paused) player.resume(); return; }
      softError(err.message === 'rate_limited' ? 'Слишком много запросов, минуту…' : 'Связь прервалась. Повторите, пожалуйста');
    }
  }

  function onEvent(ev, turn, previous, barge) {
    switch (ev.t) {
      case 'empty': case 'echo':               // тишина или собственный голос ассистента — продолжаем как было
        if (barge) { if (player && player.paused) player.resume(); }
        else if (current === turn) listen();
        break;
      case 'heard':                            // настоящая реплика: прежний ответ отменяется
        turn.real = true; cutByTap = false;
        if (previous && previous !== turn) previous.ac.abort();
        if (player) player.stop();
        player = createPlayer(status?.voiceRate || 24000);
        current = turn; set('thinking');
        break;
      case 'state':
        if (current === turn && phase !== 'speaking') set(ev.v === 'executing' ? 'executing' : 'thinking', ev.v === 'working' ? 'Смотрю в Битрикс24' : undefined);
        break;
      case 'a':
        if (current !== turn) break;
        if (!turn.gotAudio) { turn.gotAudio = true; set('speaking', 'Можно перебить голосом или касанием'); }
        player.push(Uint8Array.from(atob(ev.d), c => c.charCodeAt(0)));
        break;
      case 'tts_error': if (current === turn) UI.setDetail('Озвучка недоступна'); break;
      case 'done': turn.pending = !!ev.pending; turn.destructive = !!ev.destructive; if (current === turn) finishTurn(turn); break;
      case 'error': turn.failed = true; if (current === turn) softError(ev.code?.startsWith('stt') ? 'Не удалось распознать речь' : 'Сервис ответил с ошибкой. Повторите'); break;
    }
  }
  function finishTurn(turn) {
    turn.done = true;
    const after = () => { if (current === turn && phase !== 'idle') listen(turn.pending ? (turn.destructive ? 'Удаление: скажите «подтверждаю» или «отмена»' : 'Скажите «да» или «отмена»') : undefined); };
    if (turn.gotAudio && player) player.end(after); else after();
  }
  function softError(message) {
    const gen = generation;
    if (player) player.stop();
    set('error', message);
    setTimeout(() => { if (gen === generation && phase === 'error') listen(); }, 1800);
  }
  function fail(message) { UI.onError(message); }

  /* ---------- Управление сферой ---------- */
  async function tap() {
    if (phase === 'idle') return start();
    if (greeting) { greeting = false; player?.stop(); return listen(); }
    if (phase === 'speaking' || phase === 'thinking' || (player && player.paused)) {      // касание всегда перебивает
      cutByTap = !!player && (player.playing || player.paused);
      current?.ac.abort(); player?.stop(); current = current ? {...current, ac: new AbortController()} : null;
      return listen('Слушаю Вас');
    }
    if (phase === 'listening' || phase === 'confirm') vad?.flush();                      // касание = «я закончил говорить»
  }
  async function end() {
    generation++; greeting = false;
    current?.ac.abort(); current = null; player?.stop(); player = null;
    clearInterval(levelTimer); levelTimer = 0;
    try { capture?.disconnect(); if (capture?.port) capture.port.onmessage = null; } catch {}
    capture = null; vad = null;
    mic?.getTracks().forEach(t => t.stop()); mic = null;
    try { await wake?.release(); } catch {} wake = null;
    const old = ctx; ctx = null; sink = outAnalyser = null;
    phase = 'idle'; UI.setState('idle'); UI.setExternalLevel(0);
    try { await old?.close(); } catch {}
  }
  window.addEventListener('online', () => { if (phase === 'error') listen(); });
  window.addEventListener('pagehide', () => { void end(); });
  window.jarvisController = {tap, end, onMicLevel() {}};
})();
