// Сопоставление разговорных и уменьшительных имён с сотрудниками.
// Это не «интеллект на регулярках»: смысл фразы понимает модель, а здесь — только нечёткий поиск по справочнику,
// чтобы «Людочке» → «Людмила», «Саше» → «Александр/Александра» находились без переспрашивания.
const DIMINUTIVES = {
  'людмила': ['люда', 'людочка', 'люся', 'мила', 'людок'],
  'алина': ['алинка', 'алиночка', 'аля'],
  'александр': ['саша', 'саня', 'шура', 'сашка', 'алекс', 'санёк'],
  'александра': ['саша', 'сашенька', 'шура', 'саня'],
  'алексей': ['лёша', 'леша', 'алёша', 'алеша', 'лёха', 'леха'],
  'анастасия': ['настя', 'настенька', 'ася', 'стася'],
  'анна': ['аня', 'анечка', 'анюта', 'нюра'],
  'айгуль': ['айгуля', 'гуля'], 'айдана': ['айданка', 'дана'], 'айжан': ['айжана', 'жана'],
  'акылай': ['акыла'], 'бактыбек': ['бакыт', 'бака', 'бактыш'], 'бакыт': ['бака'],
  'бермет': ['бема', 'берметка'], 'нурлан': ['нурик'], 'нурбек': ['нурик'], 'азамат': ['аза', 'азик'],
  'валентина': ['валя'], 'валерий': ['валера'], 'виктор': ['витя'], 'виктория': ['вика'],
  'владимир': ['вова', 'володя'], 'галина': ['галя'], 'дарья': ['даша', 'дашенька'],
  'дмитрий': ['дима', 'митя', 'димон'], 'евгений': ['женя'], 'евгения': ['женя'],
  'екатерина': ['катя', 'катюша', 'катенька'], 'елена': ['лена', 'леночка'], 'елизавета': ['лиза'],
  'иван': ['ваня'], 'ирина': ['ира', 'ирочка', 'иринка'], 'константин': ['костя'],
  'ксения': ['ксюша'], 'мария': ['маша', 'машенька', 'маруся'], 'михаил': ['миша'],
  'надежда': ['надя'], 'наталья': ['наташа', 'ната'], 'наталия': ['наташа', 'ната'],
  'николай': ['коля'], 'ольга': ['оля', 'оленька'], 'павел': ['паша'], 'пётр': ['петя'],
  'роман': ['рома'], 'светлана': ['света', 'светочка'], 'сергей': ['серёжа', 'сережа', 'серёга'],
  'татьяна': ['таня', 'танечка'], 'юлия': ['юля', 'юлечка'], 'юрий': ['юра'], 'тимур': ['тима'],
  'эльвира': ['эля'], 'жылдыз': ['жылдызка', 'джылдыз'], 'гульнара': ['гуля'], 'чолпон': ['чопа']
};

export const norm = s => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-яңөүқғәұі0-9\s-]/gi, ' ').replace(/\s+/g, ' ').trim();

// Грубое снятие падежных окончаний: «Людочке» → «людочк», «Алине» → «алин».
const stem = w => { const n = norm(w); return n.length > 3 ? n.replace(/(ами|ями|ого|ему|ому|ой|ей|ою|ею|ам|ям|ах|ях|ом|ем|ым|им|[аяеиоуыюьй])$/i, '') : n; };

function lev(a, b) {
  if (a === b) return 0;
  const d = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length];
}

function wordScore(q, target) {           // 0..1 — насколько слово запроса похоже на слово из ФИО
  const a = stem(q), b = stem(target);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length >= 3 && (b.startsWith(a) || a.startsWith(b))) return 0.86;
  const dist = lev(a, b), len = Math.max(a.length, b.length);
  return len >= 4 && dist <= (len >= 7 ? 2 : 1) ? 0.8 - dist * 0.1 : 0;
}

function firstNameScore(q, first) {
  let best = wordScore(q, first);
  const forms = DIMINUTIVES[norm(first)] || DIMINUTIVES[norm(first).replace(/е/g, 'ё')] || [];
  for (const f of forms) best = Math.max(best, wordScore(q, f) * 0.97);
  return best;
}

// Возвращает кандидатов по убыванию уверенности: [{user, score}]
export function matchEmployees(query, roster, aliases = {}) {
  const q = norm(query);
  if (!q) return [];
  const alias = aliases[q] || aliases[stem(q)];
  if (alias) {
    const u = roster.find(x => x.id === alias.id);
    if (u) return [{user: u, score: 1.2}];
  }
  if (/^\d+$/.test(q)) {
    const u = roster.find(x => String(x.id) === q);
    return u ? [{user: u, score: 1.2}] : [];
  }
  const words = q.split(' ').filter(w => w.length > 1);
  const out = [];
  for (const user of roster) {
    let total = 0, hits = 0;
    for (const w of words) {
      const s = Math.max(firstNameScore(w, user.first), wordScore(w, user.last) * 0.98, wordScore(w, user.middle || '') * 0.6);
      if (s > 0) { total += s; hits++; }
    }
    if (hits && hits === words.length) out.push({user, score: total / words.length + (hits > 1 ? 0.1 : 0)});
  }
  return out.sort((a, b) => b.score - a.score);
}

// Однозначность: один кандидат либо явный отрыв лидера.
export function resolveEmployee(query, roster, aliases) {
  const c = matchEmployees(query, roster, aliases).filter(x => x.score >= 0.6);
  if (!c.length) return {status: 'not_found', candidates: []};
  if (c.length === 1 || c[0].score - c[1].score >= 0.12) return {status: 'unique', user: c[0].user, candidates: [c[0].user]};
  return {status: 'ambiguous', candidates: c.slice(0, 6).map(x => x.user)};
}
export {stem};
