// Речь: распознавание (OpenAI) и потоковая озвучка (ElevenLabs — только TTS по API Key и Voice ID).

export function createStt(cfg, {fetchImpl = fetch} = {}) {
  return async function transcribe(buffer, mime, {hints = '', signal} = {}) {
    const ext = mime.includes('wav') ? 'wav' : mime.includes('mp4') ? 'm4a' : mime.includes('webm') ? 'webm' : mime.includes('ogg') ? 'ogg' : 'mp3';
    const form = new FormData();
    form.append('file', new Blob([buffer], {type: mime}), `utterance.${ext}`);
    form.append('model', cfg.openai.sttModel);
    // Язык не фиксируем: пользователь говорит по-русски и по-кыргызски. Жёстко задать можно через OPENAI_STT_LANGUAGE=ru.
    const lang = process.env.OPENAI_STT_LANGUAGE;
    if (lang && lang !== 'auto') form.append('language', lang);
    form.append('prompt', ('Разговор на русском или кыргызском языке. Джарвис, Битрикс24, CRM, сделка, лид, задача, жолугушуу, тапшырма, бүтүм. ' + hints).slice(0, 900));
    const r = await fetchImpl(`${cfg.openai.base}/audio/transcriptions`, {method: 'POST', headers: {Authorization: `Bearer ${cfg.openai.key}`}, body: form,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(40000)]) : AbortSignal.timeout(40000)});
    if (!r.ok) throw new Error('stt_http_' + r.status);
    const j = await r.json();
    if (typeof j?.text !== 'string') throw new Error('stt_invalid_result');
    return j.text.trim().slice(0, 2000);
  };
}

export function createTts(cfg, {fetchImpl = fetch} = {}) {
  const e = cfg.eleven;
  const url = `${e.base}/v1/text-to-speech/${encodeURIComponent(e.voice)}/stream?output_format=pcm_${e.sampleRate}`;
  // Запрос уходит сразу (чтобы следующая фраза готовилась, пока звучит текущая); тело читается позже.
  function open(text, signal) {
    return fetchImpl(url, {method: 'POST', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000),
      headers: {'xi-api-key': e.key, 'Content-Type': 'application/json', Accept: 'audio/pcm'},
      body: JSON.stringify({text, model_id: e.model, voice_settings: {stability: 0.5, similarity_boost: 0.8}})});
  }
  // PCM16 mono little-endian, куски по ~120 мс с чётным числом байт.
  async function* read(response, min = Math.round(e.sampleRate * 2 * 0.12)) {
    if (!response.ok || !response.body) throw new Error('elevenlabs_http_' + response.status);
    let acc = [], size = 0;
    for await (const chunk of response.body) {
      acc.push(Buffer.from(chunk)); size += chunk.length;
      if (size >= min) {
        const all = Buffer.concat(acc), even = all.length - (all.length % 2);
        yield all.subarray(0, even);
        acc = even < all.length ? [all.subarray(even)] : []; size = all.length - even;
      }
    }
    const rest = Buffer.concat(acc);
    if (rest.length >= 2) yield rest.subarray(0, rest.length - (rest.length % 2));
  }
  async function whole(text) {
    const parts = [];
    for await (const c of read(await open(text))) parts.push(c);
    return Buffer.concat(parts);
  }
  return {open, read, whole, sampleRate: e.sampleRate, ready: !!(e.key && e.voice)};
}

// Делит поток текста на фразы для озвучки. Первая фраза отдаётся как можно раньше — так голос начинается до конца генерации.
export function createChunker(onSentence) {
  let buf = '', first = true;
  const clean = s => s.replace(/[*_`#>]+/g, '').replace(/\[(.*?)\]\(.*?\)/g, '$1').replace(/\s+/g, ' ').trim();
  function cut() {
    for (;;) {
      const m = buf.match(/^([\s\S]*?[.!?…]+["»)]?)(\s+|$)/);
      let take = null;
      if (m && m[2] !== '' && clean(m[1]).length >= (first ? 8 : 16)) take = m[0].length;
      else if (first && buf.length > 70) { const c = buf.lastIndexOf(', ', 90); if (c > 30) take = c + 2; }
      else if (buf.length > 260) { const c = buf.lastIndexOf(' ', 220); take = c > 0 ? c + 1 : 220; }
      if (take == null) return;
      const s = clean(buf.slice(0, take)); buf = buf.slice(take);
      if (s) { first = false; onSentence(s); }
    }
  }
  return {push(d) { buf += d; cut(); }, end() { const s = clean(buf); buf = ''; if (s) onSentence(s); }};
}
