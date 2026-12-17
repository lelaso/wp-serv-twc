const $ = id => document.getElementById(id);
const store = {
  get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const NAMES = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', twitter: 'X' };

let token = store.get('token'), nick = store.get('nick');
let items = [], current = null, ws = null, player = null, renderId = 0;
let playing = false, time = 0;
let quietUntil = 0; // evita reenviar como propios los cambios recibidos

const api = (path, opts = {}) => fetch(window.API_URL + path, {
  ...opts, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
});
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};

// ---------- acceso ----------
$('nick').value = nick;
$('pass').required = !token;
let timer = null;
$('login').onsubmit = async e => {
  e.preventDefault();
  $('error').textContent = '';
  nick = $('nick').value.trim();
  store.set('nick', nick);
  try {
    if ($('pass').value) {
      const r = await api('/login', { method: 'POST', body: JSON.stringify({ password: $('pass').value }) });
      if (!r.ok) throw new Error(r.status === 429 ? 'Demasiados intentos, espera 10 minutos.' : 'Contraseña incorrecta.');
      token = (await r.json()).token;
      store.set('token', token);
    }
    if (!await loadItems()) return;
    $('login').hidden = true;
    $('app').hidden = false;
    connect();
    timer ||= setInterval(loadItems, 30_000);
  } catch (err) {
    $('error').textContent = err instanceof TypeError ? 'No se puede contactar con el servidor.' : err.message;
  }
};

function logout() {
  store.set('token', '');
  location.reload();
}

async function loadItems() {
  const r = await api('/items');
  if (r.status === 401) { logout(); return false; }
  if (!r.ok) {
    const msg = await r.text();
    $('error').textContent = $('status').textContent = msg;
    return false;
  }
  items = await r.json();
  drawQueue();
  if (pending) {
    if (items.some(i => i.id === pending.itemId)) applyState(pending);
  } else if (!current && items.length) show(items[0].id);
  return true;
}

// ---------- sala ----------
let pending = null;
function connect() {
  ws = new WebSocket(window.API_URL.replace(/^http/, 'ws') + '/ws');
  ws.onopen = () => { ws.send(JSON.stringify({ type: 'auth', token, name: nick })); $('status').textContent = ''; };
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'users') $('users').replaceChildren(...m.users.map(u => el('span', { textContent: u })));
    if (m.type === 'state') {
      applyState(m.state);
      if (m.by) $('status').textContent = `Último cambio: ${m.by}`;
    }
  };
  ws.onclose = e => {
    if (e.code === 4001) return logout();
    $('status').textContent = 'Reconectando…';
    setTimeout(connect, 2000);
  };
}
function sendState() {
  if (current && ws?.readyState === 1) ws.send(JSON.stringify({ type: 'state', itemId: current.id, playing, time }));
}
$('rename').onclick = () => {
  const n = prompt('Nuevo mote', nick)?.trim().slice(0, 24);
  if (!n) return;
  nick = n;
  store.set('nick', n);
  if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'name', name: n }));
};

async function applyState(s, retried) {
  if (!items.some(i => i.id === s.itemId)) {
    pending = s;
    // una sola recarga: si el mensaje ya no existe no insistimos
    if (!retried) await loadItems();
    return;
  }
  pending = null;
  playing = s.playing;
  time = s.time + (s.playing ? (s.age || 0) / 1000 : 0);
  quietUntil = Date.now() + 1500;
  if (current?.id !== s.itemId) show(s.itemId);
  else player?.apply(playing, time);
}

// cambios hechos por este usuario en el reproductor
function localChange(isPlaying, t) {
  const jumped = Math.abs(t - time) > 2.5;
  time = t;
  if (Date.now() < quietUntil || (isPlaying === playing && !jumped)) return;
  playing = isPlaying;
  sendState();
}
function tick(t) {
  if (Date.now() < quietUntil) return;
  if (Math.abs(t - time) > 2.5) localChange(playing, t); // salto manual
  else time = t;
}

// ---------- cola e información ----------
function drawQueue() {
  $('queue').replaceChildren(...items.map(i => el('li', {}, el('button', {
    className: i.id === current?.id ? 'on' : '',
    textContent: `${NAMES[i.platform]} · ${i.sender}${i.message ? ': ' + i.message.slice(0, 40) : ''}`,
    onclick: () => choose(i.id),
  }))));
  const n = items.findIndex(i => i.id === current?.id);
  $('counter').textContent = items.length ? `${n + 1} / ${items.length}` : 'No hay enlaces en el canal';
}
function choose(id) {
  playing = false; time = 0; quietUntil = Date.now() + 1500; pending = null;
  show(id);
  sendState();
}
const step = d => {
  const n = items.findIndex(i => i.id === current?.id) + d;
  if (items[n]) choose(items[n].id);
};
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);

function drawInfo(item, meta = {}) {
  const block = (title, text) => text ? [el('small', { textContent: title }), el('p', { textContent: text })] : [];
  $('info').replaceChildren(
    ...block(`Enviado por ${item.sender} · ${new Date(item.sentAt).toLocaleString('es-ES')}`,
      item.message || '(sin texto)'),
    ...block(meta.creator ? `Descripción · ${meta.creator}` : 'Descripción', meta.caption || item.caption),
    el('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Abrir original y ver comentarios ↗' }),
  );
}

// ---------- reproductores ----------
async function show(id) {
  const item = items.find(i => i.id === id);
  if (!item) return;
  const mine = ++renderId;
  current = item;
  player?.destroy?.();
  player = null;
  drawQueue();
  drawInfo(item);
  const box = el('div', { className: item.platform });
  $('player').replaceChildren(box);

  let meta = {};
  if (item.platform === 'youtube' || item.platform === 'tiktok') {
    try { const r = await api('/meta?url=' + encodeURIComponent(item.url)); if (r.ok) meta = await r.json(); } catch {}
    if (mine !== renderId) return;
    drawInfo(item, meta);
  }
  const mediaId = item.mediaId || meta.mediaId;
  if (!mediaId) return void box.append('No se ha podido cargar. Abre el original.');
  players[item.platform](box, mediaId, item, mine);
}

const frame = src => el('iframe', {
  src, width: '100%', height: '100%', allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture', allowFullscreen: true,
});

let ytReady;
function youtubeApi() {
  return ytReady ||= new Promise(res => {
    window.onYouTubeIframeAPIReady = res;
    document.head.append(el('script', { src: 'https://www.youtube.com/iframe_api' }));
  });
}
let twReady;
function twitterApi() {
  return twReady ||= new Promise((res, rej) => {
    document.head.append(el('script', {
      src: 'https://platform.twitter.com/widgets.js',
      onload: () => window.twttr.ready(res),
      onerror: () => { twReady = null; rej(); },
    }));
  });
}

const players = {
  async youtube(box, id, item, mine) {
    const target = el('div');
    box.append(target);
    await youtubeApi();
    if (mine !== renderId) return;
    let ready = false, poll;
    const yt = new YT.Player(target, {
      videoId: id, width: '100%', height: '100%', playerVars: { playsinline: 1, rel: 0 },
      events: {
        onReady: () => {
          ready = true;
          player.apply(playing, time);
          poll = setInterval(() => tick(yt.getCurrentTime()), 1000);
        },
        onStateChange: e => {
          if (e.data === 1 || e.data === 2) localChange(e.data === 1, yt.getCurrentTime());
        },
      },
    });
    player = {
      apply(p, t) {
        if (!ready) return;
        quietUntil = Date.now() + 1500;
        const state = yt.getPlayerState();
        // en un vídeo sin empezar, seekTo lo arrancaría solo
        if (!p && (state === -1 || state === 5)) { if (t > 0) yt.cueVideoById(id, t); return; }
        if (Math.abs(yt.getCurrentTime() - t) > 1.5) yt.seekTo(t, true);
        if (p) yt.playVideo();
        else if (state === 1) yt.pauseVideo();
      },
      destroy() { clearInterval(poll); yt.destroy(); },
    };
  },

  tiktok(box, id) {
    const f = frame(`https://www.tiktok.com/player/v1/${id}?description=0&rel=0`);
    box.append(f);
    let ready = false, last = 0;
    const post = (type, value) => f.contentWindow?.postMessage({ type, value, 'x-tiktok-player': true }, 'https://www.tiktok.com');
    const onMsg = e => {
      if (e.source !== f.contentWindow || !e.data?.['x-tiktok-player']) return;
      const { type, value } = e.data;
      if (type === 'onPlayerReady') { ready = true; player.apply(playing, time); }
      if (type === 'onCurrentTime') { last = value.currentTime; tick(last); }
      if (type === 'onStateChange' && (value === 1 || value === 2)) localChange(value === 1, last);
    };
    addEventListener('message', onMsg);
    player = {
      apply(p, t) {
        if (!ready) return;
        quietUntil = Date.now() + 1500;
        if (Math.abs(last - t) > 1.5) post('seekTo', t);
        post(p ? 'play' : 'pause');
      },
      destroy() { removeEventListener('message', onMsg); },
    };
  },

  // Instagram y X no permiten controlar la reproducción desde fuera
  instagram(box, id, item) {
    box.append(frame(`https://www.instagram.com/${item.kind}/${id}/embed/captioned/`));
  },

  async twitter(box, id, item, mine) {
    try {
      await twitterApi();
      if (mine !== renderId) return;
      const node = await window.twttr.widgets.createTweet(id, box, { theme: 'dark', conversation: 'none', dnt: true, lang: 'es' });
      if (!node) box.append('Este tuit no se puede insertar. Abre el original.');
    } catch {
      box.append('No se ha podido cargar X (¿bloqueador de anuncios?). Abre el original.');
    }
  },
};
