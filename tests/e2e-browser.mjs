// Сквозная проверка клиента в настоящем Chrome (ПК) с подставным микрофоном: node tests/e2e-browser.mjs
// Нужны: Google Chrome и пакет playwright (NODE_PATH или локальная установка). В «npm test» не входит.
import {createRequire} from 'node:module';
import {writeFileSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startMock, startApp, CODES} from './mock.js';
const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require('playwright')); } catch { ({chromium} = require('/opt/npm-tools/node_modules/playwright')); }

// «Речь» для подставного микрофона: 1,2 с тишины, 1,4 с тона, 5,4 с тишины (Chrome крутит файл по кругу, период 8 с).
const rate = 48000, total = rate * 8, pcm = Buffer.alloc(total * 2);
for (let i = 0; i < total; i++) { const t = i / rate, on = t > 1.2 && t < 2.6; pcm.writeInt16LE(on ? Math.round(9000 * Math.sin(2 * Math.PI * 220 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t))) : 0, i * 2); }
const hdr = Buffer.alloc(44); hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVEfmt ', 8); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(rate, 24); hdr.writeUInt32LE(rate * 2, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
const wav = join(mkdtempSync(join(tmpdir(), 'jarvis-e2e-')), 'speech.wav'); writeFileSync(wav, Buffer.concat([hdr, pcm]));

const mock = await startMock(), srv = await startApp(mock);
mock.state.ttsDelay = 650;        // «ответ» звучит долго, чтобы следующая «реплика» микрофона попала на речь ассистента
mock.state.heard.push('Привет, Джарвис', 'Стоп, подожди', 'Спасибо');
mock.state.script.push({text: 'Здравствуйте. Это первый ответ, он намеренно длинный. В нём несколько фраз. Чтобы его можно было перебить. И ещё одна фраза. И ещё одна, последняя.', slow: 15}, {text: 'Слушаю Вас.'}, {text: 'Пожалуйста.'});

const browser = await chromium.launch({channel: 'chrome', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required']});
const page = await (await browser.newContext()).newPage();
const errors = []; page.on('pageerror', e => errors.push(String(e))); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto(srv.base + '/');
await page.fill('#access-code', CODES.akina); await page.click('#access-form button');
await page.waitForSelector('#access-overlay', {state: 'hidden'});
await page.evaluate(() => {
  window.__log = []; const app = document.getElementById('app'), t0 = performance.now();
  new MutationObserver(() => window.__log.push([Math.round(performance.now() - t0), app.dataset.state])).observe(app, {attributes: true, attributeFilter: ['data-state']});
});
const box = await page.locator('#orb-control').boundingBox();
await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(24000);
const log = await page.evaluate(() => window.__log);
const audio = await page.evaluate(() => ({session: navigator.audioSession?.type || 'n/a'}));
await page.mouse.down(); await page.waitForTimeout(1100); await page.mouse.up();     // удержание — завершить
const final = await page.getAttribute('#app', 'data-state');
await browser.close();

const states = log.map(x => x[1]), turns = mock.state.requests.filter(r => r.stream).length;
const seq = states.join(' → ');
const checks = {
  'нет ошибок JavaScript': errors.length === 0,
  'после касания звучит приветствие (speaking), затем прослушивание': states.indexOf('speaking') >= 0 && states.indexOf('listening') > states.indexOf('speaking'),
  'VAD сам отправил реплику без нажатий (thinking после listening)': states.includes('thinking'),
  'ответ воспроизводится (speaking после thinking)': states.lastIndexOf('speaking') > states.indexOf('thinking'),
  'перебивание голосом: вторая реплика обработана во время речи ассистента': turns >= 2 && mock.state.requests.some(r => r.stream && JSON.stringify(r.input).includes('Стоп, подожди')),
  'прерванный ответ помечен в памяти': mock.state.requests.some(r => JSON.stringify(r.input).includes('ответ прерван пользователем')),
  'удержание завершает сессию': final === 'idle'
};
console.log('Состояния сферы (мс: состояние):', log.map(x => x.join(':')).join(' → '));
console.log('Реплик обработано сервером:', turns, '| ошибки страницы:', errors.length ? errors : 'нет', '| audioSession:', audio.session);
let ok = true; for (const [k, v] of Object.entries(checks)) { console.log((v ? '  ✓ ' : '  ✗ ') + k); ok &&= v; }
if (process.env.DEBUG_E2E) console.log(JSON.stringify(mock.state.requests.map(r => r.input), null, 1).slice(0, 1500));
await srv.close(); await mock.close();
process.exit(ok ? 0 : 1);
