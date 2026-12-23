# API YouTube — Yomboti

Proyecto del reproductor web. La página principal se publica con GitHub Pages; la API principal corre en Cloudflare Workers y `app.py` es una alternativa local para Termux/PC.

## Componentes

- `index.html`: reproductor, búsqueda, cola, subtítulos traducidos y pantalla completa.
- `worker.js`: API Cloudflare Workers.
- `app.py`: API Python 3 sin dependencias externas.
- Los motores públicos (Piped, YouTube, Google Translate y MyMemory) pueden limitar solicitudes según IP, región o cuota. Ningún fallback garantiza acceso a todos los videos.

## Endpoints

| Ruta | Uso |
|---|---|
| `GET /health` | Estado de la API |
| `GET /search?q=...&filter=videos` | Buscar videos |
| `GET /search?q=...&filter=playlists` | Buscar listas (si la instancia Piped lo soporta) |
| `GET /search?q=...&filter=channels` | Buscar canales (si la instancia Piped lo soporta) |
| `GET /search?q=...&filter=music` | Buscar música (mapeado a `music_songs` en Piped) |
| `GET /captions?video=ID` | Listar pistas conocidas |
| `GET /captions?video=ID&lang=en&track=auto` | Descargar líneas con tiempos |
| `GET /translate?text=...&from=auto&to=es` | Traducir una línea |
| `POST /translate` | Traducir hasta 30 líneas por lote |

Las líneas de subtítulos tienen el formato `{start,end,text}`. Se reconocen JSON3, TTML, SRV3/XML y WebVTT. La recuperación prioriza URLs firmadas expuestas por Piped y después intenta timedtext público de YouTube.

## Ejecutar la API Python en Termux

```bash
pkg install python
python3 app.py
```

Por defecto escucha en `0.0.0.0:8000`. Para cambiar el puerto:

```bash
PORT=9000 python3 app.py
```

No requiere Termux para usar la web publicada: este servidor local es opcional.

## URLs del proyecto

- GitHub: https://github.com/Yomboti/api-youtube
- GitHub Pages: https://yomboti.github.io/api-youtube/
- Cloudflare Worker: https://api-youtube.yosbanis91.workers.dev/

## Límites y seguridad

- No se guardan tokens ni claves en el repositorio.
- CORS está abierto para permitir que GitHub Pages llame a la API; para uso público intensivo conviene restringir orígenes y añadir rate limiting con Cloudflare.
- Se rechazan consultas mayores de 200 caracteres, textos mayores de 5000 y lotes POST mayores de 30 líneas.
- La caché en memoria de Cloudflare/Python es temporal; no es almacenamiento persistente.
- Una respuesta vacía de subtítulos no demuestra que el video no tenga CC: YouTube puede exigir sesión, firma o una IP no bloqueada.
- Google y MyMemory pueden devolver texto original o limitar solicitudes desde determinadas IP. La página mantiene la traducción en el navegador como ruta principal.

## Publicación automática

- **GitHub Pages:** el workflow `.github/workflows/deploy-pages.yml` prepara el sitio estático, sustituye los marcadores de URL y publica `index.html` en `https://yomboti.github.io/api-youtube/`.
- En GitHub, abre **Settings → Pages** y selecciona **GitHub Actions** como fuente de publicación. Es un ajuste de repositorio que no se puede hacer desde un commit.
- **Cloudflare Worker:** el workflow `.github/workflows/deploy-worker.yml` está protegido y no despliega hasta que se active expresamente.
- Para habilitarlo, crea en **Settings → Secrets and variables → Actions** los secretos `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID`, y la variable `CLOUDFLARE_DEPLOY_ENABLED=true`. El token debe tener permisos para editar Workers en la cuenta correcta.
- Una vez configurado, el workflow publica `worker.js` como Worker `api-youtube` en los pushes a `main`; también admite ejecución manual.

No guardes el token ni el ID de cuenta dentro del repositorio o del código.

## Validación

El workflow de GitHub Actions comprueba sintaxis Python/JavaScript y ejecuta pruebas de los formatos de subtítulos. La validación estática no sustituye pruebas en el navegador ni confirma disponibilidad externa de YouTube/Piped.
