import { DurableObject } from 'cloudflare:workers';
import { classify, extractItems } from './links.js';
import { check, tweet } from './check.js';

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
    const res = await room(env).fetch(req);
    if (res.status === 101) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
  // revisa enlaces rotos aunque no haya nadie conectado
  async scheduled(event, env) { await room(env).maintain(); },
};
const room = env => env.ROOM.get(env.ROOM.idFromName('sala'));

const HOUR = 3600_000;

export class Room extends DurableObject {
  attempts = new Map();
  meta = new Map();
  lastSync = 0;
  syncing = null;

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY, sid TEXT, data TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS status (id TEXT PRIMARY KEY, fails INTEGER, failed_at INTEGER, checked_at INTEGER, manual INTEGER)');
  }

  async fetch(req) {
    const url = new URL(req.url);
    const { pathname } = url;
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
    if (pathname === '/meta') return this.getMeta(url.searchParams.get('id'));
    if (pathname === '/remove' && req.method === 'POST') return this.remove((await req.json()).id);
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

  // ---------- Discord: historial completo ----------
  discord(path, method = 'GET') {
    const api = this.env.DISCORD_API || 'https://discord.com/api/v10';
    return fetch(`${api}/channels/${this.env.CHANNEL_ID}/messages${path}`, {
      method, headers: { Authorization: `Bot ${this.env.DISCORD_TOKEN}`, 'User-Agent': 'DiscordBot (watchparty, 2.0)' },
    });
  }
  save(batch) {
    for (const m of batch) {
      if (extractItems([m]).length) {
        const slim = {
          id: m.id, content: m.content, timestamp: m.timestamp,
          author: { username: m.author?.username, global_name: m.author?.global_name },
          embeds: (m.embeds || []).map(e => ({ url: e.url, title: e.title, description: e.description })),
        };
        this.sql.exec('INSERT OR REPLACE INTO msgs VALUES (CAST(? AS INTEGER), ?, ?)', m.id, m.id, JSON.stringify(slim));
      } else this.sql.exec('DELETE FROM msgs WHERE sid = ?', m.id);
    }
  }
  sync() {
    return this.syncing ||= this.doSync().finally(() => { this.syncing = null; });
  }
  async doSync() {
    let s = await this.ctx.storage.get('sync');
    if (!s || s.channel !== this.env.CHANNEL_ID) {
      this.sql.exec('DELETE FROM msgs');
      s = { channel: this.env.CHANNEL_ID, newest: null, oldest: null, done: false };
    }
    if (Date.now() - this.lastSync < (s.done ? 20_000 : 2_000)) return s;
    let budget = 20;
    const page = async q => {
      budget--;
      const r = await this.discord(`?limit=100${q}`);
      if (r.status === 429) return null;
      if (!r.ok) throw new Error(`Discord respondió ${r.status}`);
      return r.json();
    };
    // 1. mensajes nuevos
    while (s.newest && budget > 10) {
      const b = await page(`&after=${s.newest}`);
      if (!b?.length) break;
      this.save(b);
      s.newest = b.reduce((x, m) => BigInt(m.id) > BigInt(x) ? m.id : x, s.newest);
      if (b.length < 100) break;
    }
    // 2. los 100 últimos: recoge ediciones y borrados hechos en Discord
    const latest = await page('');
    if (latest) {
      const ids = new Set(latest.map(m => m.id));
      if (latest.length) {
        const low = latest.at(-1).id;
        for (const r of this.sql.exec('SELECT sid FROM msgs WHERE id >= CAST(? AS INTEGER)', low).toArray())
          if (!ids.has(r.sid)) this.sql.exec('DELETE FROM msgs WHERE sid = ?', r.sid);
        this.save(latest);
        if (!s.newest) { s.newest = latest[0].id; s.oldest = low; }
      }
      if (latest.length < 100) s.done = true;
    }
    // 3. historial antiguo, por tandas
    while (!s.done && s.oldest && budget > 0) {
      const b = await page(`&before=${s.oldest}`);
      if (!b) break;
      this.save(b);
      if (b.length) s.oldest = b.at(-1).id;
      if (b.length < 100) s.done = true;
    }
    this.lastSync = Date.now();
    await this.ctx.storage.put('sync', s);
    return s;
  }

  allItems() {
    return extractItems(this.sql.exec('SELECT data FROM msgs ORDER BY id').toArray().map(r => JSON.parse(r.data)));
  }
  statuses() {
    return new Map(this.sql.exec('SELECT * FROM status').toArray().map(r => [r.id, r]));
  }
  async items() {
    let s;
    try { s = await this.sync(); }
    catch (e) {
      s = await this.ctx.storage.get('sync');
      if (!s) return new Response(e.message, { status: 502 });
    }
    const st = this.statuses();
    const items = this.allItems().filter(i => { const x = st.get(i.id); return !x || (!x.manual && !x.fails); });
    return Response.json({ items, complete: s.done });
  }

  // ---------- enlaces rotos ----------
  async verify(item) {
    const result = await check(item, this.env);
    const old = this.statuses().get(item.id) || { fails: 0, failed_at: 0, manual: 0 };
    const now = Date.now();
    let { fails, failed_at } = old;
    if (result === 'ok') fails = 0;
    // hacen falta dos fallos separados al menos una hora antes de borrar
    else if (result === 'broken' && (!fails || now - failed_at > HOUR)) { fails++; failed_at = now; }
    this.sql.exec('INSERT OR REPLACE INTO status VALUES (?, ?, ?, ?, ?)', item.id, fails, failed_at, now, old.manual);
    return fails;
  }
  // borra el mensaje solo si TODOS sus enlaces están rotos o descartados
  async purge(msgId) {
    const row = this.sql.exec('SELECT data FROM msgs WHERE sid = ?', msgId).toArray()[0];
    if (!row) return false;
    const msg = JSON.parse(row.data);
    const items = extractItems([msg]);
    const urls = (msg.content.match(/https?:\/\//g) || []).length;
    const st = this.statuses();
    if (urls !== items.length || !items.every(i => st.get(i.id)?.manual || st.get(i.id)?.fails >= 2)) return false;
    const r = await this.discord(`/${msgId}`, 'DELETE');
    if (!r.ok && r.status !== 404) return false;
    this.sql.exec('DELETE FROM msgs WHERE sid = ?', msgId);
    return true;
  }
  async remove(id) {
    const item = this.allItems().find(i => i.id === id);
    if (!item) return Response.json({ deleted: false });
    this.sql.exec('INSERT OR REPLACE INTO status VALUES (?, 0, 0, ?, 1)', id, Date.now());
    const deleted = await this.purge(item.msgId);
    this.broadcast({ type: 'refresh' });
    return Response.json({ deleted });
  }
  async maintain() {
    await this.sync();
    const st = this.statuses();
    const now = Date.now();
    const due = this.allItems().filter(i => {
      const x = st.get(i.id);
      if (i.platform === 'instagram' || x?.manual) return false;
      return !x || (x.fails ? now - x.failed_at > HOUR : now - x.checked_at > 7 * 24 * HOUR);
    }).slice(0, 6);
    let purged = 0, changed = false;
    for (const item of due) {
      const fails = await this.verify(item);
      if (fails) changed = true;
      if (fails >= 2 && purged < 3 && this.env.AUTO_DELETE !== 'false' && await this.purge(item.msgId)) purged++;
    }
    if (changed) this.broadcast({ type: 'refresh' });
  }

  // texto de la publicación y medios
  async getMeta(id) {
    const item = this.allItems().find(i => i.id === id);
    if (!item) return new Response('', { status: 404 });
    if (this.meta.has(id)) return Response.json(this.meta.get(id));
    const out = {};
    try {
      let link = item;
      if (!link.mediaId) link = classify((await fetch(link.url, { redirect: 'follow' })).url) || link;
      out.mediaId = link.mediaId;
      if (link.platform === 'twitter') {
        const d = await tweet(link.mediaId, this.env);
        if (d.code === 200) {
          const t = d.tweet;
          out.caption = t.text || '';
          out.creator = t.author ? `${t.author.name} (@${t.author.screen_name})` : '';
          out.photos = (t.media?.photos || []).map(p => p.url);
          out.videos = (t.media?.videos || []).map(v => ({ url: v.url, poster: v.thumbnail_url }));
          out.tweet = true;
        }
      }
      const endpoint = {
        youtube: this.env.YT_OEMBED || 'https://www.youtube.com/oembed?format=json&url=',
        tiktok: this.env.TT_OEMBED || 'https://www.tiktok.com/oembed?url=',
      }[link.platform];
      if (endpoint) {
        const r = await fetch(endpoint + encodeURIComponent(link.url));
        if (r.ok) {
          const d = await r.json();
          out.caption = d.title || '';
          out.creator = d.author_name || '';
        }
      }
      if (out.caption !== undefined) {
        if (this.meta.size > 500) this.meta.clear();
        this.meta.set(id, out);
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
      const alone = !this.ctx.getWebSockets().some(w => w !== ws && w.readyState === 1 && w.deserializeAttachment());
      ws.serializeAttachment({ name });
      let state = await this.ctx.storage.get('state');
      const cp = await this.ctx.storage.get('checkpoint');
      // con la sala vacía se continúa desde el checkpoint
      if (alone && cp) {
        state = { itemId: cp.itemId, time: cp.time, playing: true, at: Date.now() };
        await this.ctx.storage.put('state', state);
      }
      if (state) ws.send(JSON.stringify({ type: 'state', state: { ...state, age: Date.now() - state.at } }));
      return this.presence();
    }
    if (!me) return ws.close(4001, 'no autorizado');
    const scores = await this.ctx.storage.get('scores') || {};
    if (m.type === 'name') {
      if (scores[me.name] !== undefined && scores[name] === undefined) {
        scores[name] = scores[me.name];
        delete scores[me.name];
        await this.ctx.storage.put('scores', scores);
      }
      ws.serializeAttachment({ name });
      return this.presence();
    }
    if (m.type === 'add' && (m.amount === 1 || m.amount === 0.5)) {
      scores[me.name] = (scores[me.name] || 0) + m.amount;
      await this.ctx.storage.put('scores', scores);
      this.broadcast({ type: 'laugh', name: me.name, amount: m.amount });
      return this.presence();
    }
    if (m.type === 'score' && Number.isFinite(m.value)) {
      scores[me.name] = m.value;
      await this.ctx.storage.put('scores', scores);
      return this.presence();
    }
    if ((m.type === 'state' || m.type === 'checkpoint') && typeof m.itemId === 'string') {
      const state = { itemId: m.itemId.slice(0, 40), playing: !!m.playing, time: Number(m.time) || 0, at: Date.now() };
      if (m.type === 'checkpoint') {
        await this.ctx.storage.put('checkpoint', state);
        return this.broadcast({ type: 'saved', by: me.name });
      }
      await this.ctx.storage.put('state', state);
      this.broadcast({ type: 'state', state: { ...state, age: 0 }, by: me.name }, ws);
    }
  }
  webSocketClose(ws) { return this.presence(ws); }
  webSocketError(ws) { return this.presence(ws); }

  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== except && ws.deserializeAttachment()) try { ws.send(s); } catch {}
    }
  }
  async presence(gone) {
    const scores = await this.ctx.storage.get('scores') || {};
    const users = this.ctx.getWebSockets()
      .filter(w => w !== gone && w.readyState === 1)
      .map(w => w.deserializeAttachment()?.name).filter(Boolean)
      .map(name => ({ name, score: scores[name] || 0 }));
    this.broadcast({ type: 'users', users }, gone);
  }
}
