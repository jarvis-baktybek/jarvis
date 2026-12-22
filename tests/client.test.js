// Проверка клиентских звуковых функций (без браузера): детектор речи, ресемплер, WAV.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const sandbox = {}; vm.createContext(sandbox);
vm.runInContext(readFileSync(new URL('../public/audio-core.js', import.meta.url), 'utf8'), sandbox);
const A = sandbox.JarvisAudio;
const frame = (amp, n = 320) => Float32Array.from({length: n}, (_, i) => amp * Math.sin(i * 0.35) + (Math.random() - 0.5) * 0.002);
const feed = (vad, amp, ms) => { for (let t = 0; t < ms; t += 20) vad.push(frame(amp)); };

test('VAD: реплика выделяется после паузы, с запасом до начала речи; шум и щелчки игнорируются', () => {
  const ends = []; let starts = 0;
  const vad = A.createVad({onStart: () => starts++, onEnd: s => ends.push(s)});
  feed(vad, 0.002, 600);                    // тишина
  feed(vad, 0.2, 40); feed(vad, 0.002, 300); // щелчок 40 мс — не речь
  assert.equal(starts, 0);
  feed(vad, 0.15, 900); feed(vad, 0.002, 300); feed(vad, 0.15, 400);   // фраза с короткой паузой внутри
  assert.equal(ends.length, 0, 'пауза 300 мс не обрывает реплику');
  feed(vad, 0.002, 800);
  assert.equal(starts, 1); assert.equal(ends.length, 1);
  const sec = ends[0].length / 16000;
  assert.ok(sec > 2.2 && sec < 3.2, 'длина ' + sec);
});
test('VAD: во время речи ассистента порог выше — тихое эхо не перебивает, громкий голос перебивает', () => {
  let starts = 0; const vad = A.createVad({onStart: () => starts++});
  feed(vad, 0.002, 500); vad.setMode('barge');
  feed(vad, 0.02, 800);  assert.equal(starts, 0, 'остаток эха');
  feed(vad, 0.002, 300);
  feed(vad, 0.2, 200);   assert.equal(starts, 0, 'нужно не меньше 320 мс речи');
  feed(vad, 0.2, 200);   assert.equal(starts, 1);
});
test('VAD: после окончания ответа короткое «окно тишины» отсекает хвост голоса; касание завершает реплику', () => {
  const ends = []; const vad = A.createVad({onEnd: s => ends.push(s)});
  vad.mute(220); feed(vad, 0.2, 200); assert.equal(vad.speaking, false);
  feed(vad, 0.2, 400); assert.equal(vad.speaking, true);
  vad.flush(); assert.equal(ends.length, 1); assert.ok(ends[0].length > 4000);
});
test('ресемплер 48 кГц → 16 кГц и WAV-заголовок', () => {
  const r = A.createResampler(48000, 16000);
  let n = 0; for (let i = 0; i < 50; i++) n += r(new Float32Array(960)).length;
  assert.equal(n, 16000);
  const r2 = A.createResampler(44100, 16000); n = 0; for (let i = 0; i < 100; i++) n += r2(new Float32Array(441)).length;
  assert.ok(Math.abs(n - 16000) <= 2);
  const wav = Buffer.from(A.encodeWav(Float32Array.from([0, 0.5, -0.5, 1]), 16000));
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.readUInt32LE(24), 16000); assert.equal(wav.length, 52); assert.equal(wav.readInt16LE(50), 32767);
});
