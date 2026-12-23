#!/usr/bin/env python3
"""
API propia de YouTube para el reproductor avanzado.
Sin dependencias: solo biblioteca estándar de Python 3.

Qué hace:
  /search?q=...&filter=videos|playlists|channels&nextpage=...
      Busca en YouTube (parsea la página de resultados) y devuelve
      JSON con items {id,title,uploader,thumbnail,duration,views,uploaded}
      y nextpage para paginar. Si YouTube bloquea, cae a instancias
      públicas de Piped.
  /captions?video=ID&lang=en
      Lista las pistas de subtítulos disponibles (idioma, nombre, auto).
  /captions?video=ID&lang=en&track=auto
      Descarga una pista y la devuelve como JSON [{start,end,text}]
      (acepta fmt=json3, webvtt y srv3).
  /translate?text=...&from=en&to=es   (o POST con JSON {"texts":[...],"from":"en","to":"es"})
      Traduce con MyMemory (gratis, sin clave). Acepta un texto:
      devuelve {"translation": "..."}; con lista devuelve {"translations":[...]}.
  /health
      Estado simple.

Uso:
  pip3 no hace falta instalar nada.
  python3 app.py            # escucha en 0.0.0.0:8000
  PORT=9000 python3 app.py  # puerto a elección

En Termux (Android):
  pkg install python
  python3 app.py
  Luego apunta la página a http://TU-IP:8000 (misma red WiFi)
  o expónlo con un túnel (ngrok/cloudflared) para usarlo desde fuera.

En Render/Railway (gratis, 24/7):
  Sube esta carpeta, comando de arranque: python3 app.py
  Render pone PORT en el entorno; la app ya lo respeta.
"""
import os, sys, json, re, html, time, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")

PIPED_INSTANCES = [
    "https://api.piped.private.coffee",
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.reallyaweso.me",
    "https://pipedapi.drg.li",
]
CACHE = {}  # (url) -> (expiry, payload_bytes)

def http_get(url, timeout=20, accept="application/json"):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept": accept, "Accept-Language": "es,en;q=0.9",
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()

def http_get_text(url, timeout=20):
    return http_get(url, timeout=timeout, accept="text/html,*/*").decode("utf-8", "ignore")

def yt_search_fallback_query(q):
    return urllib.parse.quote(q.replace(" ", "+"))

# ---------------- Búsqueda ----------------
def search_via_piped(q, filt, nextpage):
    filt = filt or "videos"
    piped_filter = "music_songs" if filt == "music" else filt
    last_err = None
    for base in PIPED_INSTANCES:
        path = (f"{base}/search?q={urllib.parse.quote(q)}"
                f"&filter={urllib.parse.quote(piped_filter)}")
        if nextpage:
            path += f"&nextpage={urllib.parse.quote(nextpage)}"
        try:
            data = json.loads(http_get(path))
        except Exception as e:
            last_err = e
            continue
        items = []
        for it in data.get("items", []):
            kind = it.get("type", "stream")
            if kind == "stream":
                m = re.search(r"[?&]v=([A-Za-z0-9_-]{11})", it.get("url", ""))
                vid = m.group(1) if m else (it.get("videoId") or "")
                if not re.fullmatch(r"[A-Za-z0-9_-]{11}", vid or ""):
                    continue
                items.append({"type":"stream","id":vid,"title":it.get("title",vid),
                    "uploader":it.get("uploaderName",""),
                    "thumbnail":f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
                    "duration":it.get("duration",0),"views":it.get("views",0),
                    "uploaded":it.get("uploadedDate","")})
            elif kind == "playlist":
                mm = re.search(r"[?&]list=([^&]+)", it.get("url",""))
                pid = it.get("playlistId") or (mm.group(1) if mm else "")
                if pid:
                    items.append({"type":"playlist","id":pid,"title":it.get("name") or it.get("title") or "Lista",
                        "uploader":it.get("uploaderName",""),"thumbnail":it.get("thumbnail",""),
                        "url":it.get("url") or "https://www.youtube.com/playlist?list="+urllib.parse.quote(pid),
                        "views":it.get("videos",0),"uploaded":it.get("uploaded","")})
            elif kind == "channel":
                cid = it.get("channelId") or it.get("url","")
                if cid:
                    channel_url = cid if cid.startswith("http") else "https://www.youtube.com/channel/"+cid
                    items.append({"type":"channel","id":cid,"title":it.get("name") or it.get("title") or "Canal",
                        "uploader":it.get("subscribers",""),"thumbnail":it.get("thumbnail",""),
                        "url":channel_url,"views":0,"uploaded":""})
        return {"items": items, "nextpage": data.get("nextpage"), "source": base}
    raise RuntimeError(f"Piped no responde: {last_err}")

def search_via_youtube(q, filt, nextpage):
    # YouTube no pagina por API aquí: nextpage se ignora y se devuelve la primera tanda.
    sp = {
        "videos": "EgIQAQ%3D%3D",
        "playlists": "EgIQAQ%253D%253D",
        "channels": "EgIQAQ%25253D%25253D",
    }.get(filt or "videos", "EgIQAQ%3D%3D")
    url = f"https://www.youtube.com/results?search_query={yt_search_fallback_query(q)}&sp={sp}"
    raw = http_get_text(url)
    m = re.search(r"var ytInitialData\s*=\s*(\{.*?\});\s*</script>", raw, re.S)
    if not m:
        m = re.search(r"ytInitialData.*?(\{\"responseContext\".*?\});", raw, re.S)
    if not m:
        raise RuntimeError("YouTube no devolvió datos de búsqueda")
    data = json.loads(m.group(1))
    items = []

    def walk(node):
        if isinstance(node, dict):
            if "videoRenderer" in node:
                vr = node["videoRenderer"]
                vid = vr.get("videoId")
                if vid:
                    title = "".join(r.get("text", "") for r in vr.get("title", {}).get("runs", []))
                    up = "".join(r.get("text", "") for r in vr.get("ownerText", {}).get("runs", []))
                    meta = " · ".join(x.get("simpleText", "") for x in vr.get("lengthText", {}).get("simpleText", "")
                                       and [vr.get("lengthText", {})] or [])
                    dur = 0
                    lt = vr.get("lengthText", {}).get("simpleText", "")
                    if lt:
                        parts = [int(p) for p in lt.split(":") if p.isdigit()]
                        for p in parts:
                            dur = dur * 60 + p
                    items.append({
                        "id": vid,
                        "title": title or vid,
                        "uploader": up,
                        "thumbnail": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
                        "duration": dur,
                        "views": 0,
                        "uploaded": "",
                    })
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(data.get("contents", {}))
    # dedup conservando orden
    seen, out = set(), []
    for it in items:
        if it["id"] in seen:
            continue
        seen.add(it["id"]); out.append(it)
    return {"items": out, "nextpage": None, "source": "youtube"}

def do_search(q, filt, nextpage):
    if filt in ("playlists", "channels", "music"):
        return search_via_piped(q, filt, nextpage)
    try:
        return search_via_youtube(q, filt, nextpage)
    except Exception:
        return search_via_piped(q, filt, nextpage)

# ---------------- Subtítulos ----------------
def caption_list(video):
    for base in PIPED_INSTANCES:
        try:
            data = json.loads(http_get(f"{base}/streams/{video}", timeout=12))
            tracks = [{"lang": x.get("code",""), "name": x.get("name") or x.get("code",""),
                       "kind": "asr" if x.get("autoGenerated") else "manual"}
                      for x in data.get("subtitles", []) if x.get("code")]
            if tracks:
                return {"video": video, "tracks": tracks, "source": base}
        except Exception:
            continue
    raw = http_get_text(f"https://www.youtube.com/api/timedtext?v={video}&type=list")
    tracks = []
    for m in re.finditer(r'<track[^>]*>', raw):
        tag = m.group(0)
        def attr(name):
            mm = re.search(rf'{name}="([^"]*)"', tag)
            return html.unescape(mm.group(1)) if mm else ""
        tracks.append({"lang": attr("lang_code"), "name": attr("name"), "kind": attr("kind")})
    return {"video": video, "tracks": tracks, "source": "timedtext"}

def caption_track(video, lang="en", fmt="json3"):
    cache_key = "caption-lines:" + video + ":" + lang
    cached = CACHE.get(cache_key)
    if cached and cached[0] > time.time():
        return cached[1]
    # Piped expone URLs firmadas de pistas manuales y automáticas.
    for base in PIPED_INSTANCES:
        try:
            data = json.loads(http_get(f"{base}/streams/{video}", timeout=12))
            tracks = data.get("subtitles", [])
            want = (lang or "en").lower()
            track = next((x for x in tracks if (x.get("code") or "").lower() == want), None)
            track = track or next((x for x in tracks if (x.get("code") or "").lower().startswith(want.split("-")[0])), None)
            track = track or next((x for x in tracks if (x.get("code") or "").lower().startswith("en")), None)
            track = track or next((x for x in tracks if not x.get("autoGenerated")), None)
            track = track or (tracks[0] if tracks else None)
            if track and track.get("url"):
                raw = http_get_text(track["url"], timeout=20)
                parsed = parse_caption_text(raw)
                if parsed:
                    CACHE[cache_key] = (time.time() + 300, parsed)
                    return parsed
        except Exception:
            continue
    trials = [
        f"https://www.youtube.com/api/timedtext?v={video}&type=track&lang={lang}&fmt=json3",
        f"https://www.youtube.com/api/timedtext?v={video}&type=track&lang={lang}",
        f"https://www.youtube.com/api/timedtext?v={video}&type=track&lang={lang}&fmt=srv3",
    ]
    for url in trials:
        try:
            raw = http_get_text(url, timeout=15)
            parsed = parse_caption_text(raw)
            if parsed:
                CACHE[cache_key] = (time.time() + 300, parsed)
                return parsed
        except Exception:
            continue
    return []

def parse_caption_text(raw):
    out = []
    if (raw or "").lstrip().startswith("{"):
        try:
            data = json.loads(raw)
            for ev in data.get("events", []):
                txt = "".join(x.get("utf8", "") for x in ev.get("segs", []))
                txt = re.sub(r"\s+", " ", txt).strip()
                if txt and txt != "�":
                    st = (ev.get("tStartMs") or 0) / 1000.0
                    du = (ev.get("dDurationMs") or 0) / 1000.0
                    out.append({"start": st, "end": st + (du or 2), "text": txt})
            if out:
                return out
        except Exception:
            pass
    # TTML usado por algunas pistas de Piped
    def tt_time(value):
        m = re.match(r"(?:(\d+):)?(\d+):(\d+)(?:\.(\d+))?$", value or "")
        if m:
            h = int(m.group(1) or 0)
            mi = int(m.group(2))
            sec = int(m.group(3))
            frac = float("0." + m.group(4)) if m.group(4) else 0
            return h * 3600 + mi * 60 + sec + frac
        try:
            return float(value)
        except Exception:
            return 0.0
    for m in re.finditer(r'<p[^>]*\bbegin="([^"]+)"[^>]*\bend="([^"]+)"[^>]*>(.*?)</p>', raw or "", re.S):
        st, en = tt_time(m.group(1)), tt_time(m.group(2))
        txt = html.unescape(re.sub(r"<[^>]+>", " ", m.group(3)))
        txt = re.sub(r"\s+", " ", txt).strip()
        if txt and en > st:
            out.append({"start": st, "end": en, "text": txt})
    if out:
        return out
    # srv3 / timetext XML
    for m in re.finditer(r'<p t="(\d+)" d="(\d+)">(.*?)</p>', raw, re.S):
        st = int(m.group(1)) / 1000.0
        du = int(m.group(2)) / 1000.0
        txt = re.sub(r"<[^>]+>", "", m.group(3))
        txt = html.unescape(re.sub(r"\s+", " ", txt)).strip()
        if txt:
            out.append({"start": st, "end": st + (du or 2), "text": txt})
    if out:
        return out
    # webvtt
    blocks = re.split(r"\n\n+", raw)
    for b in blocks:
        mm = re.search(r"(\d+):(\d+):(\d+)\.(\d+)\s+-->\s+(\d+):(\d+):(\d+)\.(\d+)", b)
        if mm:
            g = [int(x) for x in mm.groups()]
            st = g[0]*3600 + g[1]*60 + g[2] + g[3]/1000.0
            en = g[4]*3600 + g[5]*60 + g[6] + g[7]/1000.0
            txt = b.split("-->", 1)[-1]
            txt = re.sub(r"^\s*\d{2}:\d{2}:\d{2}\.\d{3}\s*", "", txt)
            txt = re.sub(r"<[^>]+>", "", txt)
            txt = html.unescape(re.sub(r"\s+", " ", txt)).strip()
            if txt:
                out.append({"start": st, "end": en, "text": txt})
    return out

# ---------------- Traducción (MyMemory, sin clave) ----------------
def translate_one(text, source, target):
    if not text:
        return ""
    source = (source or "auto").strip()
    target = (target or "es").strip()
    if source != "auto" and source.split("-")[0].lower() == target.split("-")[0].lower():
        return text
    if len(text) > 5000:
        raise ValueError("texto demasiado largo (máximo 5000 caracteres)")
    # Google primero; MyMemory queda como respaldo.
    try:
        url = ("https://translate.googleapis.com/translate_a/single?client=gtx&sl="
               + urllib.parse.quote(source) + "&tl=" + urllib.parse.quote(target)
               + "&dt=t&q=" + urllib.parse.quote(text))
        data = json.loads(http_get(url, timeout=15))
        out = "".join(seg[0] for seg in (data[0] or []) if seg and seg[0]).strip()
        if out and out != text:
            return out
    except Exception:
        pass
    try:
        url = ("https://api.mymemory.translated.net/get?q=" + urllib.parse.quote(text)
               + "&langpair=" + urllib.parse.quote(f"{source}|{target}"))
        data = json.loads(http_get(url, timeout=15))
        out = (data.get("responseData") or {}).get("translatedText", "") or ""
        if out and not re.search(r"QUERY LENGTH LIMIT|INVALID|NO QUERY SPECIFIED|quota", out, re.I):
            return out
    except Exception:
        pass
    return text

# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("[api] " + (fmt % args) + "\n")

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(u.query)
        def one(k, d=""):
            v = qs.get(k)
            return v[0] if v else d
        try:
            if u.path == "/health":
                return self._json({"ok": True, "service": "api-youtube", "time": int(time.time())})
            if u.path == "/search":
                q = one("q").strip()
                if len(q) > 200:
                    return self._json({"error":"consulta demasiado larga (máximo 200 caracteres)"},413)
                if not q:
                    return self._json({"error": "falta q"}, 400)
                return self._json(do_search(q, one("filter", "videos"), one("nextpage")))
            if u.path == "/captions":
                video = one("video")
                if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video or ""):
                    return self._json({"error": "video inválido"}, 400)
                track = one("track")
                if track:
                    lines = caption_track(video, one("lang", "en"), one("fmt", "json3"))
                    return self._json({"video": video, "lang": one("lang", "en"), "lines": lines})
                return self._json(caption_list(video))
            if u.path == "/translate":
                text = one("text")
                if len(text) > 5000:
                    return self._json({"error":"texto demasiado largo (máximo 5000 caracteres)"},413)
                if not text:
                    return self._json({"error": "falta text"}, 400)
                tr = translate_one(text, one("from", "en"), one("to", "es"))
                return self._json({"translation": tr, "from": one("from", "en"), "to": one("to", "es")})
            if u.path == "/":
                return self._json({
                    "service": "api-youtube",
                    "endpoints": ["/health", "/search?q=&filter=videos", "/captions?video=ID",
                                  "/captions?video=ID&lang=en&track=auto",
                                  "/translate?text=&from=en&to=es"]
                })
            return self._json({"error": "no encontrado"}, 404)
        except Exception as e:
            return self._json({"error": str(e)}, 502)

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        if length > 200000:
            return self._json({"error":"cuerpo demasiado grande"},413)
        if length > 200000:
            return self._json({"error":"cuerpo demasiado grande"},413)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8", "ignore") or "{}")
        except Exception:
            body = {}
        if u.path == "/translate":
            texts = body.get("texts") or ([body["text"]] if body.get("text") else [])
            if not isinstance(texts,list) or len(texts)>30 or any(not isinstance(t,str) or len(t)>5000 for t in texts):
                return self._json({"error":"lote inválido: máximo 30 textos de 5000 caracteres"},413)
            source, target = body.get("from", "en"), body.get("to", "es")
            try:
                trs = [translate_one(t, source, target) for t in texts]
            except Exception as e:
                return self._json({"error": str(e)}, 502)
            if body.get("texts"):
                return self._json({"translations": trs, "from": source, "to": target})
            return self._json({"translation": trs[0] if trs else "", "from": source, "to": target})
        return self._json({"error": "no encontrado"}, 404)

if __name__ == "__main__":
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"API propia escuchando en http://{HOST}:{PORT}  (Ctrl+C para parar)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nParada.")
