/*
 * JARVIS 3.1 — отрисовка HUD-ядра на canvas. Микрофоном, распознаванием и звуком управляет voice.js;
 * сюда приходят только состояние (setState), уровень сигнала (setExternalLevel) и статус систем (setSystems).
 */
(() => {
  'use strict';
  const app = document.getElementById('app');
  const canvas = document.getElementById('orb-canvas');
  const button = document.getElementById('orb-control');
  const title = document.getElementById('state-title');
  const detail = document.getElementById('state-detail');
  const code = document.getElementById('state-code');
  const clock = document.getElementById('hud-clock');
  const announcement = document.getElementById('live-announcement');
  const ctx = canvas.getContext('2d', {alpha: true, desynchronized: true});
  if (!ctx) return;

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || false;
  const S = 600, C = 300, TAU = Math.PI * 2;
  const STATES = {
    idle:      {code: 'STANDBY',   rgb: [84, 200, 255],  spin: .35, copy: ['Нажмите на сферу', 'Чтобы начать разговор'], aria: 'Начать разговор'},
    listening: {code: 'LISTENING', rgb: [96, 228, 255],  spin: .6,  copy: ['Слушаю Вас', 'Говорите свободно · после паузы отвечу'], aria: 'Отправить текущую реплику'},
    thinking:  {code: 'PROCESSING', rgb: [150, 190, 255], spin: 2.4, copy: ['Обрабатываю запрос', 'Получаю ответ'], aria: 'Отменить ожидание'},
    speaking:  {code: 'RESPONSE',  rgb: [70, 238, 255],  spin: .9,  copy: ['Джарвис отвечает', 'Можно перебить голосом или касанием'], aria: 'Прервать ответ Джарвиса'},
    confirm:   {code: 'CONFIRM?',  rgb: [255, 190, 84],  spin: .5,  copy: ['Жду подтверждения', 'Скажите «да» или «отмена»'], aria: 'Отправить текущую реплику'},
    executing: {code: 'EXECUTING', rgb: [84, 240, 186],  spin: 2.8, copy: ['Выполняю поручение', 'Записываю в Битрикс24'], aria: 'Поручение выполняется'},
    error:     {code: 'FAULT',     rgb: [255, 98, 98],   spin: .2,  copy: ['Небольшая заминка', 'Сейчас продолжим'], aria: 'Продолжить разговор'}
  };

  let state = 'idle', external = 0, level = 0, peak = 0, spin = STATES.idle.spin, phase = 0, last = 0, raf = 0, dpr = 1;
  const rgb = STATES.idle.rgb.slice();
  let holdTimer = null, longPress = false, handled = false;

  function rescale() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = canvas.height = Math.round(S * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  rescale();
  window.addEventListener('resize', rescale, {passive: true});

  function setState(next) {
    if (!STATES[next]) next = 'idle';
    state = next; app.dataset.state = next;
    const s = STATES[next];
    code.textContent = s.code; title.textContent = s.copy[0]; detail.textContent = s.copy[1];
    announcement.textContent = s.copy[0];
    button.setAttribute('aria-label', s.aria);
    mark('sys-mic', next === 'idle' ? null : true);
  }
  function mark(id, on) { const el = document.getElementById(id); if (el) { el.classList.toggle('on', on === true); el.classList.toggle('off', on === false); } }
  function setSystems(ready) { mark('sys-brain', !!ready?.brain); mark('sys-voice', !!ready?.voice); mark('sys-crm', !!ready?.crm); }

  /* ---------- Управление: касание, удержание, клавиатура ---------- */
  const tap = () => { if (window.jarvisController) void window.jarvisController.tap(); };
  function endSession() { if (window.jarvisController) void window.jarvisController.end(); setState('idle'); }
  button.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    longPress = false;
    handled = state === 'speaking' || state === 'thinking';     // перебиваем сразу по нажатию, не дожидаясь отпускания
    if (handled) tap();
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => { longPress = true; endSession(); navigator.vibrate?.(12); }, 850);
  });
  button.addEventListener('pointerup', () => { clearTimeout(holdTimer); if (!longPress && !handled) tap(); handled = false; });
  button.addEventListener('pointercancel', () => clearTimeout(holdTimer));
  button.addEventListener('contextmenu', e => e.preventDefault());
  button.addEventListener('keydown', e => {
    if (e.code === 'Enter' || e.code === 'Space') { e.preventDefault(); if (!e.repeat) tap(); }
    if (e.key === 'Escape') endSession();
  });

  /* ---------- Рисование ---------- */
  const col = a => `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${a})`;
  const BARS = 96;
  const seed = Array.from({length: BARS}, (_, i) => .55 + .45 * Math.sin(i * 12.9898) * Math.cos(i * 4.1414));

  function ring(r, a, w = 1) { ctx.beginPath(); ctx.arc(C, C, r, 0, TAU); ctx.strokeStyle = col(a); ctx.lineWidth = w; ctx.stroke(); }
  function arc(r, from, len, a, w) { ctx.beginPath(); ctx.arc(C, C, r, from, from + len); ctx.strokeStyle = col(a); ctx.lineWidth = w; ctx.stroke(); }

  function draw(t, lv) {
    ctx.clearRect(0, 0, S, S);
    const busy = state === 'thinking' || state === 'executing';

    // Свечение ядра
    let g = ctx.createRadialGradient(C, C, 20, C, C, 290);
    g.addColorStop(0, col(.20 + lv * .22)); g.addColorStop(.42, col(.06 + lv * .05)); g.addColorStop(1, col(0));
    ctx.fillStyle = g; ctx.fillRect(0, 0, S, S);

    // Внешняя шкала с делениями
    ctx.save(); ctx.translate(C, C); ctx.rotate(phase * .08);
    for (let i = 0; i < 120; i++) {
      const major = i % 10 === 0, mid = i % 5 === 0;
      ctx.rotate(TAU / 120);
      ctx.beginPath(); ctx.moveTo(0, -282); ctx.lineTo(0, -282 + (major ? 14 : mid ? 9 : 5));
      ctx.strokeStyle = col(major ? .75 : mid ? .4 : .2); ctx.lineWidth = major ? 1.6 : 1; ctx.stroke();
    }
    ctx.restore();
    ring(289, .16);

    // Сегментное кольцо (вращается навстречу)
    ctx.lineCap = 'butt';
    for (let i = 0; i < 3; i++) arc(258, -phase * .5 + i * TAU / 3, TAU / 3 - .32, .55, 3.2);
    for (let i = 0; i < 3; i++) arc(258, -phase * .5 + i * TAU / 3 + TAU / 3 - .26, .14, .95, 3.2);
    ring(249, .12);

    // Пунктирное кольцо и бегущие дуги
    ctx.save(); ctx.setLineDash([2, 9]); ctx.lineDashOffset = -phase * 14; ring(236, .45, 1.4); ctx.restore();
    arc(224, phase * .9, .9, .8, 1.6); arc(224, phase * .9 + Math.PI, .5, .45, 1.6);
    if (busy) { arc(224, phase * 2.2, 1.6, .9, 2.4); arc(212, -phase * 1.7, 1.1, .6, 1.6); }

    // Круговой спектр — реагирует на голос
    ctx.save(); ctx.translate(C, C); ctx.lineCap = 'round';
    for (let i = 0; i < BARS; i++) {
      const k = i < BARS / 2 ? i : BARS - i;                       // зеркальная симметрия
      const wobble = .5 + .5 * Math.sin(k * .55 + t * 5.2) * Math.sin(k * .21 - t * 3.1);
      const idleWave = .12 + .08 * Math.sin(k * .4 + t * 1.3);
      const h = 5 + (busy ? 10 * (.5 + .5 * Math.sin(i * .5 - phase * 3)) : 0) + (idleWave + lv * (.35 + .65 * wobble) * seed[k]) * 46;
      const a = i * TAU / BARS - Math.PI / 2;
      ctx.beginPath(); ctx.moveTo(Math.cos(a) * 156, Math.sin(a) * 156); ctx.lineTo(Math.cos(a) * (156 + h), Math.sin(a) * (156 + h));
      ctx.strokeStyle = col(.35 + Math.min(.6, h / 60)); ctx.lineWidth = 2.6; ctx.stroke();
    }
    ctx.restore();

    // Ядро
    ctx.save(); ctx.shadowColor = col(.9); ctx.shadowBlur = 22 + lv * 26; ring(146, .9, 2); ctx.restore();
    g = ctx.createRadialGradient(C, C - 30, 10, C, C, 146);
    g.addColorStop(0, col(.20 + lv * .16)); g.addColorStop(.6, col(.07)); g.addColorStop(1, 'rgba(2,8,18,.55)');
    ctx.beginPath(); ctx.arc(C, C, 145, 0, TAU); ctx.fillStyle = g; ctx.fill();

    // Живая волна внутри ядра
    for (let n = 0; n < 3; n++) {
      ctx.beginPath();
      for (let i = 0; i <= 180; i++) {
        const a = i / 180 * TAU;
        const r = 104 - n * 22 + (4 + lv * 20) * (Math.sin(a * (3 + n) + t * (2.2 + n * .7)) * .6 + Math.sin(a * (7 - n) - t * 3.1) * .4) * (1 - n * .22);
        const x = C + Math.cos(a) * r, y = C + Math.sin(a) * r;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.closePath(); ctx.strokeStyle = col(.75 - n * .22); ctx.lineWidth = 1.8 - n * .4; ctx.stroke();
    }
    arc(126, phase * 1.3, 1.2, .5, 1.2); arc(126, phase * 1.3 + 2.6, .5, .3, 1.2);

    // Центр
    const pulse = 9 + lv * 13 + (reduced ? 0 : 1.8 * Math.sin(t * 2.4));
    g = ctx.createRadialGradient(C, C, 0, C, C, pulse * 3.4);
    g.addColorStop(0, 'rgba(255,255,255,.95)'); g.addColorStop(.25, col(.85)); g.addColorStop(1, col(0));
    ctx.beginPath(); ctx.arc(C, C, pulse * 3.4, 0, TAU); ctx.fillStyle = g; ctx.fill();
    ring(34, .35); 

    // Метки по сторонам света и числовой индикатор уровня
    ctx.fillStyle = col(.9);
    for (let i = 0; i < 4; i++) { ctx.save(); ctx.translate(C, C); ctx.rotate(i * Math.PI / 2); ctx.beginPath(); ctx.moveTo(0, -298); ctx.lineTo(-5, -290); ctx.lineTo(5, -290); ctx.closePath(); ctx.fill(); ctx.restore(); }
    ctx.font = '600 10px ui-monospace, Menlo, Consolas, monospace'; ctx.textAlign = 'center'; ctx.fillStyle = col(.7);
    ctx.fillText('LVL ' + String(Math.round(lv * 100)).padStart(3, '0'), C, C + 78);
  }

  function frame(ts) {
    raf = requestAnimationFrame(frame);
    const interval = reduced ? 160 : (window.innerWidth < 600 ? 1000 / 45 : 1000 / 60);
    if (ts - last < interval) return;
    const dt = Math.min(.1, (ts - last) / 1000 || 0); last = ts;
    const s = STATES[state], t = reduced ? 1 : ts / 1000;
    for (let i = 0; i < 3; i++) rgb[i] += (s.rgb[i] - rgb[i]) * .09;           // плавная смена цвета состояния
    spin += (s.spin - spin) * .06; phase += reduced ? 0 : dt * spin;
    const target = Math.min(1, Math.max(external, state === 'speaking' ? .18 : 0));
    level += (target - level) * (target > level ? .35 : .1);
    peak += (level - peak) * .12;
    draw(t, Math.max(level, peak * .7));
  }

  function tick() {
    try { clock.textContent = new Intl.DateTimeFormat('ru-RU', {timeZone: 'Asia/Bishkek', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false}).format(new Date()); } catch {}
  }
  tick(); setInterval(tick, 1000);

  window.JARVIS_UI = {
    setState, setSystems, endSession, getState: () => state,
    setExternalLevel: v => { external = Math.max(0, Math.min(1, v || 0)); },
    setDetail: v => { detail.textContent = v; },
    onError: v => { title.textContent = 'Не удалось подключиться'; detail.textContent = v; }
  };
  raf = requestAnimationFrame(frame);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancelAnimationFrame(raf); raf = 0; endSession(); }      // в фоне микрофон не держим
    else if (!raf) raf = requestAnimationFrame(frame);
  });
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
  }
})();
