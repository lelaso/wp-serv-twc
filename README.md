# Watchparty

- raíz (`index.html`, `app.js`, `style.css`, `config.js`): la página (GitHub Pages)
- `worker/`: contraseña, lectura del canal y sala en tiempo real (Cloudflare Workers, plan gratuito)

## 1. Bot de Discord
1. https://discord.com/developers/applications → New Application → Bot.
2. Activa **Message Content Intent**. Sin él los mensajes llegan vacíos.
3. Copia el token (Reset Token). No lo subas nunca a GitHub.
4. OAuth2 → URL Generator: scope `bot`, permisos **View Channels** y **Read Message History**. Abre la URL e invita el bot.
5. En Discord, activa el modo desarrollador y copia el ID del canal.

El bot aparecerá desconectado: es normal, solo se usa para leer.

## 2. Worker (necesita Node.js y una cuenta de Cloudflare)
Edita `worker/wrangler.toml` (`ALLOWED_ORIGIN` y `CHANNEL_ID`). Después:

    cd worker
    npx wrangler login
    npx wrangler deploy
    npx wrangler secret put DISCORD_TOKEN
    npx wrangler secret put ROOM_PASSWORD    # la contraseña de la sala (larga)
    npx wrangler secret put SESSION_SECRET   # cualquier texto largo y aleatorio

Apunta la URL `https://watchparty.….workers.dev` que muestra el despliegue.

## 3. Web
Sube el repositorio a GitHub y activa Pages desde `main` / root.

## Enlaces rotos
- El bot necesita el permiso **Manage Messages** en el canal para borrar.
- Cada 5 minutos revisa 6 enlaces. Se oculta al primer fallo y se borra el mensaje tras dos fallos separados más de una hora.
- Solo borra si todos los enlaces del mensaje están rotos o descartados.
- Instagram no se puede comprobar: usa el botón "Eliminar enlace roto".
- Para desactivar el borrado automático, crea en Cloudflare la variable `AUTO_DELETE` = `false`.

## Límites
- Instagram no permite autoplay, sonido ni sincronización desde fuera.
- El texto, las imágenes y los vídeos de X se obtienen mediante FxTwitter, un servicio gratuito de terceros; si falla se usa la inserción oficial.
- Si el navegador bloquea el sonido, aparece el botón "Activar sonido".
- El checkpoint es uno para toda la sala y se aplica cuando entra alguien con la sala vacía.

## Versión 3
- Bot: activa **Server Members Intent** (Developer Portal → Bot).
- Comentarios de YouTube (opcional): crea una clave de "YouTube Data API v3" en Google Cloud y guárdala con `npx wrangler secret put YT_API_KEY`.
- Imágenes de las risas: `xd.avif` (+0,5) y `xdddd.avif` (+1) junto a `index.html`. Si falta alguna, el aviso sale solo con texto.
- Cada usuario de Discord admite una sola sesión. El administrador puede añadir a mano a quien no aparezca.
- El primero que entra es el administrador. Si no está conectado, otro puede tomar el control.
- Cada persona elige su usuario tras la contraseña; la web no comprueba que sea realmente esa persona.
- Sonidos: `xd.mp3` y `xdddd.mp3` (de ejemplo). Sustitúyelos por los tuyos con el mismo nombre.

## Textos
Todos los textos de la web están en `locale.js`. Para cambiar uno, edítalo ahí. Los nombres de los archivos de imagen y sonido de las risas también están en ese archivo. (Los mensajes de error que envía el servicio, en `worker/src`, no están en `locale.js`.)

## Despliegue automático (Codespaces)
1. Copia `.env.example` a `.env` y pon tu `CLOUDFLARE_API_TOKEN`.
2. `npm run deploy` despliega el servicio y sube la web a GitHub (commit + push).
   - `npm run deploy:secrets` sube además los secretos que haya en `.env`.
   - `node deploy.mjs --no-push` despliega solo el servicio.
3. El script se detiene si `.env` apareciera en Git.
Alternativa sin archivo: guarda `CLOUDFLARE_API_TOKEN` como secreto de usuario de Codespaces (GitHub → Settings → Codespaces → Secrets); con ese secreto puedes ejecutar `cd worker && npx wrangler deploy` sin `.env`.
