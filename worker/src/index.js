import { DurableObject } from 'cloudflare:workers';
import { classify, extractItems } from './links.js';

const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function sign(data, env) {
  // La clave depende de la contraseña: al cambiarla caducan las sesiones
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET + env.ROOM_PASSWORD),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
const makeToken = async env => { const exp = String(Date.now() + 7 * 864e5); return exp + '.' + await sign(exp, env); };
async function validToken(t, env) {
  const [exp, mac] = String(t || '').split('.');
  return Number(exp) > Date.now() && mac === await sign(exp, env);
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin');
    if (origin !== env.ALLOWED_ORIGIN) return new Response('Origen no permitido', { status: 403 });
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (!env.ROOM_PASSWORD || !env.SESSION_SECRET) return new Response('Faltan secretos', { status: 500, headers: cors });
    const res = await env.ROOM.get(env.ROOM.idFromName('sala')).fetch(req);
    if (res.status === 101) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};

export class Room extends DurableObject {
  attempts = new Map();
  cache = null;
  meta = new Map();

  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === '/login' && req.method === 'POST') return this.login(req);
    if (pathname === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('', { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    const token = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    if (!await validToken(token, this.env)) return new Response('', { status: 401 });
    if (pathname === '/items') return this.items();
    if (pathname === '/meta') return this.getMeta(new URL(req.url).searchParams.get('url'));
    return new Response('', { status: 404 });
  }

  async login(req) {
    const ip = req.headers.get('CF-Connecting-IP') || 'local';
    const now = Date.now();
    const a = this.attempts.get(ip);
    const rec = a && a.until > now ? a : { n: 0, until: now + 10 * 60_000 };
    if (rec.n >= 10) return new Response('Demasiados intentos', { status: 429 });
    const { password = '' } = await req.json().catch(() => ({}));
    if (await sha(String(password)) !== await sha(this.env.ROOM_PASSWORD)) {
      rec.n++; this.attempts.set(ip, rec);
      return new Response('', { status: 401 });
    }
    return Response.json({ token: await makeToken(this.env) });
  }

  async items() {
    if (this.cache && Date.now() - this.cache.at < 20_000) return Response.json(this.cache.items);
    const api = this.env.DISCORD_API || 'https://discord.com/api/v10';
    let all = [], before = '';
    for (let page = 0; page < 3; page++) {
      const r = await fetch(`${api}/channels/${this.env.CHANNEL_ID}/messages?limit=100${before}`, {
        headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}`, 'User-Agent': 'DiscordBot (watchparty, 1.0)' },
      });
      if (!r.ok) {
        if (this.cache) return Response.json(this.cache.items);
        return new Response(`Discord respondió ${r.status}`, { status: 502 });
      }
      const batch = await r.json();
      all = all.concat(batch);
      if (batch.length < 100) break;
      before = `&before=${batch.at(-1).id}`;
    }
    const items = extractItems(all.reverse());
    this.cache = { at: Date.now(), items };
    return Response.json(items);
  }

  // Texto de la publicación y resolución de enlaces cortos de TikTok
  async getMeta(raw) {
    let link = classify(raw || '');
    if (!link) return new Response('', { status: 400 });
    if (this.meta.has(raw)) return Response.json(this.meta.get(raw));
    const out = {};
    try {
      if (!link.mediaId) {
        const r = await fetch(link.url, { redirect: 'follow' });
        link = classify(r.url) || link;
      }
      out.mediaId = link.mediaId;
      const endpoint = {
        youtube: 'https://www.youtube.com/oembed?format=json&url=',
        tiktok: 'https://www.tiktok.com/oembed?url=',
      }[link.platform];
      if (endpoint) {
        const r = await fetch(endpoint + encodeURIComponent(link.url));
        if (r.ok) {
          const d = await r.json();
          out.caption = d.title || '';
          out.creator = d.author_name || '';
          if (this.meta.size > 500) this.meta.clear();
          this.meta.set(raw, out);
        }
      }
    } catch { /* sin metadatos: la web muestra lo que haya */ }
    return Response.json(out);
  }

  // ---------- sala en tiempo real ----------
  async webSocketMessage(ws, data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    const me = ws.deserializeAttachment();
    const name = String(m.name || '').trim().slice(0, 24) || 'Anónimo';

    if (m.type === 'auth') {
      if (!await validToken(m.token, this.env)) return ws.close(4001, 'no autorizado');
      ws.serializeAttachment({ name });
      const state = await this.ctx.storage.get('state');
      if (state) ws.send(JSON.stringify({ type: 'state', state: { ...state, age: Date.now() - state.at } }));
      return this.presence();
    }
    if (!me) return ws.close(4001, 'no autorizado');
    if (m.type === 'name') { ws.serializeAttachment({ name }); return this.presence(); }
    if (m.type === 'state' && typeof m.itemId === 'string') {
      const state = {
        itemId: m.itemId.slice(0, 40),
        playing: !!m.playing,
        time: Number(m.time) || 0,
        at: Date.now(),
      };
      await this.ctx.storage.put('state', state);
      this.broadcast({ type: 'state', state: { ...state, age: 0 }, by: me.name }, ws);
    }
  }
  webSocketClose(ws) { this.presence(ws); }
  webSocketError(ws) { this.presence(ws); }

  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== except && ws.deserializeAttachment()) try { ws.send(s); } catch {}
    }
  }
  presence(gone) {
    const users = this.ctx.getWebSockets()
      .filter(w => w !== gone && w.readyState === 1)
      .map(w => w.deserializeAttachment()?.name).filter(Boolean);
    this.broadcast({ type: 'users', users }, gone);
  }
}
