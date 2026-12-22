# API propia de YouTube (para el reproductor avanzado)

Chiquita, sin dependencias: un solo archivo `app.py` con la biblioteca estándar de Python 3.
Busca videos, lista/descarga subtítulos y traduce. Pensada para conectarla a la página
`Reproductor avanzado de YouTube` (site.zapia.com/p5wjitij) o a cualquier otro cliente.

## Cómo correrla

### En tu Termux (Android)
```bash
pkg install python
cd api-youtube
python3 app.py
```
Queda en `http://0.0.0.0:8000`. En la página, cambia las instancias de búsqueda por la IP de tu teléfono en la WiFi (ej. `http://192.168.1.50:8000`). Como CORS está abierto (`*`), el navegador acepta las llamadas desde la página publicada.

### En una PC
```bash
python3 app.py
# o con puerto distinto:
PORT=9000 python3 app.py
```

### 24/7 gratis (Render, recomendado)
1. Sube esta carpeta a un repo de GitHub.
2. En render.com → New → Web Service → elige el repo.
3. Runtime: Python. Comando de arranque: `python3 app.py` (Render inyecta `PORT`, la app ya lo respeta).
4. Te dará una URL tipo `https://tu-api.onrender.com`. Pon esa URL como primera instancia en la página.

> Nota de límites honestos: YouTube puede bloquear IPs de centros de datos si abusas de la búsqueda. Por eso la búsqueda intenta primero YouTube directo y, si falla, cae a instancias públicas de Piped; los subtítulos dependen de que YouTube entregue la pista (si no, la página avisa y ofrece el CC del reproductor oficial). La traducción usa MyMemory gratuito sin clave (tiene cuota diaria anónima; si la agotas, reemplaza `translate_one` por tu proveedor).

## Endpoints

| Ruta | Qué devuelve |
|---|---|
| `GET /health` | `{"ok": true}` |
| `GET /search?q=...&filter=videos\|playlists\|channels[&nextpage=...]` | `{"items":[{id,title,uploader,thumbnail,duration,views,uploaded}],"nextpage":...}` |
| `GET /captions?video=ID` | Lista de pistas: `{"tracks":[{lang,name,kind}]}` |
| `GET /captions?video=ID&lang=en&track=auto[&fmt=json3]` | `{"lines":[{start,end,text}]}` |
| `GET /translate?text=...&from=en&to=es` | `{"translation": "..."}` |
| `POST /translate` con `{"texts":[...],"from":"en","to":"es"}` | `{"translations":[...]}` |

Ejemplos:
```bash
curl "http://localhost:8000/search?q=reggaeton+cuba"
curl "http://localhost:8000/captions?video=dQw4w9WgXcQ"
curl "http://localhost:8000/captions?video=dQw4w9WgXcQ&lang=en&track=auto"
curl "http://localhost:8000/translate?text=Good%20morning&from=en&to=es"
```

## Conectarla a la página de Zapia
En `sites/youtube-player-v2/index.html`, la lista `PIPED_INSTANCES` ya acepta cualquier base.
Agrega tu URL como primera:
```js
var PIPED_INSTANCES = [
  'https://tu-api.onrender.com',
  'https://api.piped.private.coffee',
  ...
];
```
Ojo: `PIPED_INSTANCES` espera el formato Piped (`/search?q=&filter=...`). Esta API devuelve items `stream` compatibles porque `/search` normaliza a ese shape (id/title/uploaderName en la página se leen de `videoId`... si tu API devuelve `id` directo, ajusta `normalizeItems` en la página para aceptar `it.id`). Si prefieres no tocar la página, sirve Piped directamente apuntando a tu instancia.
