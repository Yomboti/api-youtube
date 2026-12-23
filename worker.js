// API propia de YouTube — versión Cloudflare Workers (gratis, sin tarjeta)
// Mismo contrato que app.py:
//   GET /health
//   GET /search?q=&filter=videos|playlists|channels&nextpage=
//   GET /captions?video=ID&lang=en&track=auto
//   GET /translate?text=&from=en&to=es
//   POST /translate {texts:[...],from,to}
// Fuente de búsqueda: instancias públicas de Piped (rápidas) y,
// como respaldo, la página de resultados de YouTube.
// Subtítulos: se piden a Piped /streams/<id> (trae pistas ASR automáticas
// firmadas), porque la lista pública de timedtext suele venir vacía.

const PIPED = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi.drg.li',
];
const RESPONSE_CACHE = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store',
    },
  });
}

function normalizePipedItem(it) {
  const type = it.type || 'stream';
  if (type === 'stream') {
    const m = (it.url || '').match(/[?&]v=([A-Za-z0-9_-]{11})/);
    const id = m ? m[1] : (it.videoId || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
    return { type:'stream', id, title:it.title||id, uploader:it.uploaderName||'',
      thumbnail:`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, duration:it.duration||0,
      views:it.views||0, uploaded:it.uploadedDate||'' };
  }
  if (type === 'playlist') {
    const id = it.playlistId || ((it.url||'').match(/[?&]list=([^&]+)/)||[])[1] || '';
    if (!id) return null;
    return { type:'playlist', id, title:it.name||it.title||'Lista', uploader:it.uploaderName||'',
      thumbnail:it.thumbnail||'', url:it.url||`https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`,
      views:it.videos||0, uploaded:it.uploaded||'' };
  }
  if (type === 'channel') {
    const id = it.url || it.channelId || '';
    if (!id) return null;
    return { type:'channel', id, title:it.name||it.title||'Canal', uploader:it.subscribers||'',
      thumbnail:it.thumbnail||'', url:/^https?:/.test(id)?id:`https://www.youtube.com/channel/${encodeURIComponent(id)}`,
      views:0, uploaded:'' };
  }
  return null;
}

async function pipedSearch(q, filter, nextpage) {
  let lastErr = null;
  const pipedFilter = filter === 'music' ? 'music_songs' : (filter || 'videos');
  for (const base of PIPED) {
    const url = `${base}/search?q=${encodeURIComponent(q)}&filter=${encodeURIComponent(pipedFilter)}` +
      (nextpage ? `&nextpage=${encodeURIComponent(nextpage)}` : '');
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
      if (!r.ok) throw new Error('piped ' + r.status);
      const data = await r.json();
      const items = (data.items || []).map(normalizePipedItem).filter(Boolean);
      return { items, nextpage: data.nextpage || null, source: base };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('sin instancias Piped');
}

// Respaldo: parsear ytInitialData de la página de resultados
async function youtubeSearch(q) {
  const url = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(q.replace(/ /g, '+')) + '&sp=EgIQAQ%3D%3D';
  const html = await (await fetch(url, { headers: { 'User-Agent': UA } })).text();
  const m = html.match(/var ytInitialData\s*=\s*(\{.*?\});\s*<\/script>/s);
  if (!m) throw new Error('YouTube no devolvió datos');
  const data = JSON.parse(m[1]);
  const items = [];
  const seen = new Set();
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.videoRenderer) {
      const vr = node.videoRenderer;
      const id = vr.videoId;
      if (id && !seen.has(id)) {
        seen.add(id);
        const title = (vr.title?.runs || []).map(r => r.text || '').join('');
        const up = (vr.ownerText?.runs || []).map(r => r.text || '').join('');
        let dur = 0;
        const lt = vr.lengthText?.simpleText || '';
        if (lt) dur = lt.split(':').reduce((a, p) => a * 60 + (parseInt(p, 10) || 0), 0);
        items.push({ id, title: title || id, uploader: up, thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, duration: dur, views: 0, uploaded: '' });
      }
    }
    for (const v of Object.values(node)) walk(v);
  })(data.contents || {});
  return { items, nextpage: null, source: 'youtube' };
}

async function timedtextParse(text) {
  if (!text) return [];
  const t = text.trim();
  if (t.startsWith('{')) {
    try {
      const data = JSON.parse(t);
      const out = [];
      for (const ev of (data.events || [])) {
        const txt = (ev.segs || []).map(s => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
        if (!txt || txt === '�') continue;
        const st = (ev.tStartMs || 0) / 1000, du = (ev.dDurationMs || 0) / 1000;
        out.push({ start: st, end: st + (du || 2), text: txt });
      }
      if (out.length) return out;
    } catch (e) { /* sigue como XML/vtt */ }
  }
  const xmlOut = parseXmlCaptions(text);
  if (xmlOut.length) return xmlOut;
  // TTML (el formato que devuelve Piped): <p begin="00:00:01.360" end="...">
  const ttmlOut = [];
  const parseTt = (s) => {
    if (!s) return 0;
    const m = s.match(/(\d+):(\d+):(\d+)(?:\.(\d+))?/);
    if (m) return (+m[1])*3600 + (+m[2])*60 + (+m[3]) + (m[4] ? (+m[4])/Math.pow(10, m[4].length) : 0);
    const n = parseFloat(s);
    return isNaN(n) ? 0 : n;
  };
  for (const m of text.matchAll(/<p[^>]*\bbegin="([^"]+)"[^>]*\bend="([^"]+)"[^>]*>([\s\S]*?)<\/p>/g)) {
    const st = parseTt(m[1]), en = parseTt(m[2]);
    const txt = m[3].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
      .replace(/\s+/g, ' ').trim();
    if (txt && en > st) ttmlOut.push({ start: st, end: en, text: txt });
  }
  if (ttmlOut.length) return ttmlOut;
  // WebVTT mínimo
  const out = [];
  for (const block of text.split(/\n\n+/)) {
    const m = block.match(/(\d+):(\d+):(\d+)\.(\d+)\s+-->\s+(\d+):(\d+):(\d+)\.(\d+)/);
    if (!m) continue;
    const g = m.slice(1).map(Number);
    const st = g[0]*3600 + g[1]*60 + g[2] + g[3]/1000;
    const en = g[4]*3600 + g[5]*60 + g[6] + g[7]/1000;
    let txt = block.split('-->').slice(1).join('-->');
    txt = txt.replace(/^\s*\d{2}:\d{2}:\d{2}\.\d{3}\s*/, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (txt) out.push({ start: st, end: en, text: txt });
  }
  return out;
}

async function pipedSubtitles(video) {
  let lastErr = null;
  for (const base of PIPED) {
    try {
      const r = await fetch(`${base}/streams/${video}`, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
      if (!r.ok) throw new Error('streams ' + r.status);
      const data = await r.json();
      const subs = data.subtitles || [];
      if (!subs.length) continue;
      const tracks = subs.map(s => ({
        lang: s.code || '',
        name: s.name || s.code || '',
        kind: s.autoGenerated ? 'asr' : 'manual',
        url: s.url || '',
        mimeType: s.mimeType || '',
      }));
      return { tracks, source: base, duration: data.duration || 0 };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('sin subtítulos en Piped');
}

async function captionList(video) {
  try {
    const p = await pipedSubtitles(video);
    return { video, tracks: p.tracks.map(t => ({ lang: t.lang, name: t.name, kind: t.kind })), source: p.source };
  } catch (e) {
    // Respaldo: lista pública (suele venir vacía si YouTube exige firma)
  }
  const xml = await (await fetch(`https://www.youtube.com/api/timedtext?v=${video}&type=list`, { headers: { 'User-Agent': UA } })).text();
  const tracks = [];
  for (const m of xml.matchAll(/<track[^>]*>/g)) {
    const tag = m[0];
    const attr = (n) => { const mm = tag.match(new RegExp(`${n}="([^"]*)"`)); return mm ? mm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&') : ''; };
    tracks.push({ lang: attr('lang_code'), name: attr('name'), kind: attr('kind') });
  }
  return { video, tracks };
}

function parseXmlCaptions(xml) {
  const out = [];
  for (const m of xml.matchAll(/<p t="(\d+)" d="(\d+)">(.*?)<\/p>/gs)) {
    const st = parseInt(m[1], 10) / 1000, du = parseInt(m[2], 10) / 1000;
    const txt = m[3].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
    if (txt) out.push({ start: st, end: st + (du || 2), text: txt });
  }
  return out;
}

async function captionTrack(video, lang) {
  const cacheKey = 'captions:' + video + ':' + (lang||'en');
  const cached = RESPONSE_CACHE.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;
  // 1) Pista firmada de Piped (incluye la automática ASR, típ. en inglés).
  //    Orden: idioma pedido > español > inglés > primera disponible.
  try {
    const p = await pipedSubtitles(video);
    const want = (lang || 'en').toLowerCase();
    const pick = (arr) => {
      const exact = arr.find(s => (s.lang || '').toLowerCase() === want);
      const prefix = arr.find(s => (s.lang || '').toLowerCase().startsWith(want.split('-')[0]));
      const english = arr.find(s => (s.lang || '').toLowerCase().startsWith('en'));
      const spanish = arr.find(s => (s.lang || '').toLowerCase().startsWith('es'));
      return exact || prefix || english || spanish || arr.find(s => s.kind === 'manual') || arr[0];
    };
    const track = pick(p.tracks);
    if (track && track.url) {
      const txt = await (await fetch(track.url, { headers: { 'User-Agent': UA } })).text();
      const lines = await timedtextParse(txt);
      if (lines.length) { RESPONSE_CACHE.set(cacheKey,{value:lines,expires:Date.now()+CACHE_TTL_MS}); return lines; }
    }
    // Sin pista útil en Piped: sigue con timedtext público.
  } catch (e) { /* sigue con timedtext público */ }

  // 2) timedtext público (respaldo)
  const trials = [
    `https://www.youtube.com/api/timedtext?v=${video}&type=track&lang=${lang}&fmt=json3`,
    `https://www.youtube.com/api/timedtext?v=${video}&type=track&lang=${lang}`,
  ];
  for (const url of trials) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (!res.ok) continue;
      if (url.includes('json3')) {
        const data = await res.json().catch(() => null);
        if (data?.events) {
          const out = [];
          for (const ev of data.events) {
            const txt = (ev.segs || []).map(s => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
            if (!txt || txt === '�') continue;
            const st = (ev.tStartMs || 0) / 1000, du = (ev.dDurationMs || 0) / 1000;
            out.push({ start: st, end: st + (du || 2), text: txt });
          }
          if (out.length) { RESPONSE_CACHE.set(cacheKey,{value:out,expires:Date.now()+CACHE_TTL_MS}); return out; }
        }
      } else {
        const out = parseXmlCaptions(await res.text());
        if (out.length) return out;
      }
    } catch (e) { /* siguiente intento */ }
  }
  return [];
}

async function translateViaGoogle(text, src, dst) {
  // Endpoint público de Google Translate (sin clave). sl=auto detecta el
  // idioma, así que sirve igual para inglés ASR, chino o cualquier voz.
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(src)}&tl=${encodeURIComponent(dst)}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error('google ' + r.status);
  const d = await r.json();
  // Formato: [[["trad1","orig1",...],["trad2","orig2",...]], ...]
  let out = '';
  if (Array.isArray(d) && Array.isArray(d[0])) {
    for (const seg of d[0]) if (seg && seg[0]) out += seg[0];
  }
  return out.trim();
}

async function translateOne(text, from, to) {
  if (!text) return '';
  const src = String(from || 'auto');
  const dst = String(to || 'es');
  const base = src.split('-')[0].toLowerCase();
  if (src !== 'auto' && base === dst.split('-')[0].toLowerCase()) return text;
  // 1) Google (principal): detecta el idioma solo, ideal para ASR en inglés.
  try {
    const out = await translateViaGoogle(text, src === 'auto' ? 'auto' : base, dst);
    if (out && out !== text) return out;
    if (out) return out;
  } catch (e) { /* siguiente proveedor */ }
  // 2) MyMemory (respaldo)
  const tries = [...new Set([src, base].filter(s => s && s !== 'auto'))];
  let last = text;
  for (const s of tries) {
    try {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(s + '|' + dst)}`;
      const r = await fetch(url, { headers: { 'User-Agent': UA }, cf: { cacheTtl: 0 } });
      const d = await r.json().catch(() => ({}));
      let out = (d.responseData && d.responseData.translatedText) || '';
      if (/QUERY LENGTH LIMIT|INVALID|NO QUERY SPECIFIED|quota/i.test(out)) continue;
      if (!out) continue;
      last = out;
      if (out !== text) return out;
    } catch (e) { /* siguiente intento */ }
  }
  return last;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const q = (n, d = '') => url.searchParams.get(n) ?? d;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      } });
    }

    try {
      if (path === '/audio-probe') {
        const video = q('video');
        if (!/^[A-Za-z0-9_-]{11}$/.test(video)) return json({ error: 'video inválido' }, 400);
        const instances = [
          'https://api.piped.private.coffee','https://pipedapi.ducks.party',
          'https://pipedapi.kavin.rocks','https://pipedapi.reallyaweso.me',
          'https://pipedapi.drg.li','https://pipedapi.in.projectsegfau.lt',
          'https://pipedapi.eu.projectsegfau.lt','https://api.piped.minionflo.net',
          'https://pipedapi.aeong.one','https://pipedapi.qwik.space',
        ];
        const checks = await Promise.all(instances.map(async base => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 7000);
          try {
            const response = await fetch(base + '/streams/' + video, {
              headers: { 'User-Agent': UA, 'Accept': 'application/json' },
              signal: controller.signal,
            });
            if (!response.ok) return { host: new URL(base).host, status: response.status, ok: false };
            const data = await response.json();
            const streams = data.audioStreams || [];
            return {
              host: new URL(base).host, status: response.status, ok: true,
              audioStreams: streams.length,
              formats: streams.slice(0, 8).map(s => ({
                mimeType: s.mimeType || '', codec: s.codec || '',
                quality: s.quality || '', bitrate: s.bitrate || 0,
                audioOnly: !!s.audioOnly, audioTrackType: s.audioTrackType || '',
                urlHost: (() => { try { return new URL(s.url).host; } catch (_) { return ''; } })(),
              })),
            };
          } catch (error) {
            return { host: new URL(base).host, ok: false,
              error: error.name === 'AbortError' ? 'timeout_7s' : String(error.message || error) };
          } finally { clearTimeout(timer); }
        }));
        return json({ video, source: 'cloudflare-worker', checks,
          usable: checks.some(x => x.ok && x.audioStreams > 0) });
      }

      if (path === '/health') return json({ ok: true, service: 'api-youtube', runtime: 'cloudflare-workers' });
      if (path === '/') return json({ service: 'api-youtube', endpoints: ['/health', '/search?q=&filter=videos', '/captions?video=ID', '/captions?video=ID&lang=en&track=auto', '/translate?text=&from=en&to=es'] });

      if (path === '/search') {
        const query = q('q').trim();
        if (!query) return json({ error: 'falta q' }, 400);
        const filter = q('filter', 'videos');
        if (!['videos','playlists','channels','music'].includes(filter)) return json({ error:'filtro inválido' },400);
        try {
          return json(await pipedSearch(query, filter, q('nextpage')));
        } catch (e) {
          if (filter === 'videos') return json(await youtubeSearch(query));
          throw e;
        }
      }

      if (path === '/captions') {
        const video = q('video');
        if (!/^[A-Za-z0-9_-]{11}$/.test(video)) return json({ error: 'video inválido' }, 400);
        if (q('track')) {
          const lang = q('lang', 'en');
          return json({ video, lang, lines: await captionTrack(video, lang) });
        }
        return json(await captionList(video));
      }

      if (path === '/translate' && request.method === 'GET') {
        const text = q('text');
        if (!text) return json({ error: 'falta text' }, 400);
        if (text.length > 5000) return json({ error:'texto demasiado largo (máximo 5000 caracteres)' },413);
        const from = q('from', 'en'), to = q('to', 'es');
        return json({ translation: await translateOne(text, from, to), from, to });
      }

      if (path === '/translate' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const texts = body.texts || (body.text ? [body.text] : []);
        if (!Array.isArray(texts) || texts.length > 30 || texts.some(t => typeof t !== 'string' || t.length > 5000)) return json({error:'lote inválido: máximo 30 textos de 5000 caracteres'},413);
        const from = body.from || 'en', to = body.to || 'es';
        const trs = [];
        for (const t of texts) trs.push(await translateOne(t, from, to));
        if (body.texts) return json({ translations: trs, from, to });
        return json({ translation: trs[0] || '', from, to });
      }

      return json({ error: 'no encontrado' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 502);
    }
  },
};
