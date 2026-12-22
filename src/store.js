// Постоянное хранилище: один JSON-файл на пользователя (атомарная запись). Данные пользователей изолированы по файлам.
import {readFileSync, writeFileSync, renameSync, mkdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';

const blank = () => ({
  version: 3,
  facts: [],        // долгосрочная память: {id, text, category, at}
  aliases: {},      // разговорное имя -> {id, name}
  summary: '',      // сжатая история старых реплик
  recent: [],       // последние реплики {role, content, at}
  actions: [],      // история поручений {id, type, summary, status, result, at}
  dot: []           // поручения, переданные Dot, и их результаты
});

export function createStore(dir) {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const cache = new Map();
  const file = uid => join(dir, `user-${uid.replace(/[^a-z0-9_-]/gi, '_')}.json`);
  function load(uid) {
    if (cache.has(uid)) return cache.get(uid);
    let data = blank();
    if (existsSync(file(uid))) {
      try { data = {...blank(), ...JSON.parse(readFileSync(file(uid), 'utf8'))}; }
      catch { /* повреждённый файл не должен ронять сервер; начинаем с чистой памяти, файл сохраняем как .bad */
        try { renameSync(file(uid), file(uid) + '.bad'); } catch {}
      }
    }
    cache.set(uid, data);
    return data;
  }
  function save(uid) {
    const data = load(uid);
    const tmp = file(uid) + '.tmp';
    writeFileSync(tmp, JSON.stringify(data), {mode: 0o600});
    renameSync(tmp, file(uid));
  }
  function wipe(uid) { cache.set(uid, blank()); save(uid); }
  return {load, save, wipe};
}
