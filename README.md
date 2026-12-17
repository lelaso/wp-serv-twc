# Watchparty

- `web/`: la página (GitHub Pages)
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
1. Pon esa URL en `web/config.js`.
2. Sube el **contenido** de `web/` a un repositorio de GitHub.
3. Settings → Pages → Deploy from a branch → `main` / root.

`ALLOWED_ORIGIN` es solo `https://usuario.github.io`, aunque la web esté en `/repositorio/`.

## Límites
- Play, pausa y avance se sincronizan en YouTube y TikTok. En Instagram y X cada uno le da al play; sí se sincroniza qué publicación se ve.
- El navegador puede bloquear la reproducción automática: pulsa play una vez.
- Se leen los últimos 300 mensajes del canal. La cola se refresca cada 30 s.
- La descripción depende de lo que ofrezca cada plataforma; en Instagram y X se ve dentro de la propia inserción.
- Las publicaciones privadas, borradas o con restricción de edad pueden no cargar.
- La contraseña protege la cola y la sala. El código de la web es público, pero no contiene secretos.
