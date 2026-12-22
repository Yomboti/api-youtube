// API propia de YouTube — versión Cloudflare Workers (gratis, sin tarjeta)
// Mismo contrato que app.py:
//   GET /health
//   GET /search?q=&filter=videos|playlists|channels&nextpage=
//   GET /captions?video=ID&lang=en&track=auto
//   GET /translate?text=&from=en&to=es
//   POST /translate {texts:[...],from,to}
// Fuente de búsqueda: instancias públicas de Piped (rápidas) y,
 // como respaldo, la página de resultados de YouTube.

const PIPED = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi.drg.li',
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'public, max-age=30',
    },
  });
}

async function pipedSearch(q, filter, nextpage) {
  let lastErr = null;
  for (const base of PIPED) {
    const url = `${base}/search?q=${encodeURIComponent(q)}&filter=${encodeURIComponent(filter || 'videos')}` +
      (nextpage ? `&nextpage=${encodeURIComponent(nextpage)}` : '');
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
      if (!r.ok) throw new Error('piped ' + r.status);
      const data = await r.json();
      const items = [];
      for (const it of (data.items || [])) {
        if (it.type !== 'stream') continue;
        const m = (it.url || '').match(/[?&]v=([A-Za-z0-9_-]{11})/);
        const id = m ? m[1] : (it.videoId || '');
        if (!id) continue;
        items.push({
          id,
          title: it.title || id,
          uploader: it.uploaderName || '',
          thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
          duration: it.duration || 0,
          views: it.views || 0,
          uploaded: it.uploadedDate || '',
        });
      }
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

async function captionList(video) {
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
          if (out.length) return out;
        }
      } else {
        const out = parseXmlCaptions(await res.text());
        if (out.length) return out;
      }
    } catch (e) { /* siguiente intento */ }
  }
  return [];
}

async function translateOne(text, from, to) {
  if (!text) return '';
  if (from === to) return text;
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(from + '|' + to)}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  const d = await r.json().catch(() => ({}));
  const out = (d.responseData && d.responseData.translatedText) || '';
  if (/QUERY LENGTH LIMIT|INVALID|NO QUERY SPECIFIED|quota/i.test(out)) return text;
  return out || text;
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
      if (path === '/health') return json({ ok: true, service: 'api-youtube', runtime: 'cloudflare-workers' });
      if (path === '/') return json({ service: 'api-youtube', endpoints: ['/health', '/search?q=&filter=videos', '/captions?video=ID', '/captions?video=ID&lang=en&track=auto', '/translate?text=&from=en&to=es'] });

      if (path === '/search') {
        const query = q('q').trim();
        if (!query) return json({ error: 'falta q' }, 400);
        const filter = q('filter', 'videos');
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
        const from = q('from', 'en'), to = q('to', 'es');
        return json({ translation: await translateOne(text, from, to), from, to });
      }

      if (path === '/translate' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const texts = body.texts || (body.text ? [body.text] : []);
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
