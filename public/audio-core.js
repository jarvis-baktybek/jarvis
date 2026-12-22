/* JARVIS: чистые звуковые функции (без доступа к DOM) — ресемплер, детектор речи (VAD), WAV. Тестируются в Node. */
(function (root) {
  'use strict';
  // Понижение частоты до 16 кГц усреднением окна — для речи этого достаточно.
  function createResampler(inRate, outRate) {
    const ratio = inRate / outRate; let pos = 0, acc = 0, n = 0;
    return function (input) {
      const out = new Float32Array(Math.ceil(input.length / ratio) + 1); let o = 0;
      for (let i = 0; i < input.length; i++) {
        acc += input[i]; n++; pos += 1;
        if (pos >= ratio) { out[o++] = acc / n; acc = 0; n = 0; pos -= ratio; }
      }
      return out.subarray(0, o);
    };
  }
  function encodeWav(samples, rate) {
    const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) { const s = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
    return buf;
  }
  /* Детектор начала и конца речи по энергии с адаптивным шумовым порогом.
     mode 'normal' — обычное прослушивание; 'barge' — ассистент говорит: порог выше и нужна более длинная речь,
     чтобы остаток собственного голоса после эхоподавления не считался перебиванием. */
  function createVad(opts) {
    const o = Object.assign({rate: 16000, silenceMs: 650, minSpeechMs: 160, bargeMinSpeechMs: 320, bargeFactor: 2.2,
      preRollMs: 400, maxMs: 30000, minGate: 0.012, noiseFactor: 3, onStart() {}, onEnd() {}, onLevel() {}}, opts);
    let noise = 0.004, mode = 'normal', speaking = false, voicedRun = 0, voicedTotal = 0, silence = 0, muteUntil = 0, t = 0;
    let pre = [], preLen = 0, utter = [], utterLen = 0, candidate = [], candLen = 0;
    const ms = n => n * 1000 / o.rate;
    function reset() { speaking = false; voicedRun = voicedTotal = silence = 0; utter = []; utterLen = 0; candidate = []; candLen = 0; }
    function finish(forced) {
      const ok = voicedTotal >= o.minSpeechMs, total = utterLen;
      const out = new Float32Array(total); let p = 0; for (const f of utter) { out.set(f, p); p += f.length; }
      const wasBarge = startedInBarge; reset();
      if (ok || (forced && total > o.rate * 0.25)) o.onEnd(out, {barge: wasBarge}); else o.onEnd(null, {barge: wasBarge});
    }
    let startedInBarge = false;
    function push(frame) {
      t += ms(frame.length);
      let e = 0; for (let i = 0; i < frame.length; i++) e += frame[i] * frame[i];
      const rms = Math.sqrt(e / (frame.length || 1));
      o.onLevel(rms);
      if (t < muteUntil) { pre = []; preLen = 0; return; }
      const base = Math.max(o.minGate, noise * o.noiseFactor), gate = (mode === 'barge' && !speaking ? base * o.bargeFactor : base) * (speaking ? 0.6 : 1);
      const voiced = rms >= gate;
      if (!speaking) {
        if (!voiced) { noise = Math.max(0.001, Math.min(0.05, noise * 0.97 + rms * 0.03)); candidate = []; candLen = 0; voicedRun = 0;
          pre.push(frame); preLen += frame.length; while (ms(preLen) > o.preRollMs && pre.length > 1) preLen -= pre.shift().length; return; }
        candidate.push(frame); candLen += frame.length; voicedRun += ms(frame.length);
        if (voicedRun >= (mode === 'barge' ? o.bargeMinSpeechMs : o.minSpeechMs)) {
          speaking = true; startedInBarge = mode === 'barge'; utter = pre.concat(candidate); utterLen = preLen + candLen; voicedTotal = voicedRun; silence = 0;
          pre = []; preLen = 0; candidate = []; candLen = 0; o.onStart({barge: startedInBarge});
        }
        return;
      }
      utter.push(frame); utterLen += frame.length;
      if (voiced) { silence = 0; voicedTotal += ms(frame.length); } else silence += ms(frame.length);
      if (silence >= o.silenceMs || ms(utterLen) >= o.maxMs) finish(false);
    }
    return {push, reset, flush() { if (speaking) finish(true); }, setMode(m) { mode = m; }, mute(msFromNow) { muteUntil = t + msFromNow; reset(); },
      get speaking() { return speaking; }, set silenceMs(v) { o.silenceMs = v; }};
  }
  root.JarvisAudio = {createResampler, encodeWav, createVad};
})(typeof window !== 'undefined' ? window : globalThis);
