const $ = id => document.getElementById(id);
const store = {
  get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const NAMES = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', twitter: 'X' };

let token = store.get('token'), nick = store.get('nick');
let items = [], current = null, ws = null, player = null, renderId = 0;
let playing = true, time = 0;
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
    $('error').textContent = $('status').textContent = await r.text();
    return false;
  }
  const data = await r.json();
  items = data.items;
  $('loading').hidden = data.complete;
  if (!data.complete) setTimeout(loadItems, 2500);
  drawQueue();
  if (pending) {
    if (items.some(i => i.id === pending.itemId)) applyState(pending);
    else if (data.complete) { pending = null; if (!current && items.length) show(items[0].id); }
  } else if (!current && items.length && $('loading').hidden) show(items[0].id);
  return true;
}

// ---------- sala ----------
let pending = null;
const send = msg => { if (ws?.readyState === 1) ws.send(JSON.stringify(msg)); };
function connect() {
  ws = new WebSocket(window.API_URL.replace(/^http/, 'ws') + '/ws');
  ws.onopen = () => { send({ type: 'auth', token, name: nick }); $('status').textContent = ''; };
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'users') drawUsers(m.users);
    if (m.type === 'laugh') laugh(m);
    if (m.type === 'refresh') loadItems();
    if (m.type === 'saved') toast(`${m.by} ha guardado un checkpoint`);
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
const sendState = () => { if (current) send({ type: 'state', itemId: current.id, playing, time }); };

$('rename').onclick = () => {
  const n = prompt('Nuevo mote', nick)?.trim().slice(0, 24);
  if (!n) return;
  nick = n;
  store.set('nick', n);
  send({ type: 'name', name: n });
};
$('checkpoint').onclick = () => { if (current) send({ type: 'checkpoint', itemId: current.id, playing, time }); };
$('add1').onclick = () => send({ type: 'add', amount: 1 });
$('add05').onclick = () => send({ type: 'add', amount: 0.5 });

function drawUsers(users) {
  if (document.activeElement?.classList.contains('score')) return;
  const seen = new Set();
  $('users').replaceChildren(...users.filter(u => !seen.has(u.name) && seen.add(u.name)).map(u => {
    const mine = u.name === nick;
    const score = el('input', {
      className: 'score', type: 'number', step: '0.5', value: u.score, readOnly: !mine,
      ariaLabel: `Contador de ${u.name}`,
    });
    if (mine) score.onchange = () => { send({ type: 'score', value: Number(score.value) }); score.blur(); };
    return el('li', { className: mine ? 'me' : '' }, el('span', { textContent: u.name }), score);
  }));
}

const laughs = [];
let laughing = false;
function laugh(m) {
  laughs.push(`${m.name} se ha reído ${m.amount === 1 ? 'mucho' : 'un poco'}`);
  if (!laughing) nextLaugh();
}
function nextLaugh() {
  const text = laughs.shift();
  laughing = !!text;
  $('laugh').hidden = !text;
  $('app').classList.toggle('blurred', !!text);
  if (!text) return;
  $('laugh').textContent = text;
  setTimeout(nextLaugh, 2500);
}
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

async function applyState(s, retried) {
  if (!items.some(i => i.id === s.itemId)) {
    pending = s;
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
  if (Math.abs(t - time) > 2.5) localChange(playing, t);
  else time = t;
}

// ---------- menú de cola ----------
const metas = new Map();
let drawn = '';
const day = d => new Date(d).toLocaleDateString('es-ES');

function drawQueue() {
  const n = items.findIndex(i => i.id === current?.id);
  $('counter').textContent = items.length ? `${n + 1} / ${items.length}` : 'No hay enlaces';
  const meta = metas.get(current?.id) || {};
  const signature = JSON.stringify([current?.id, meta, items.map(i => [i.id, i.message])]);
  if (signature === drawn) return;
  drawn = signature;

  const groups = new Map();
  for (const i of items) groups.set(i.msgId, [...(groups.get(i.msgId) || []), i]);

  $('queue').replaceChildren(...[...groups.values()].map(group => {
    const first = group[0];
    const active = group.some(i => i.id === current?.id);
    const platforms = [...new Set(group.map(i => NAMES[i.platform]))].join(' + ');
    const head = el('button', { className: 'head', onclick: () => choose(first.id) },
      el('strong', { textContent: `${platforms} · ${first.sender}` }),
      el('small', { textContent: day(first.sentAt) + (group.length > 1 ? ` · ${group.length} enlaces` : '') }));
    const li = el('li', { className: active ? 'on' : '' }, head);
    if (!active) {
      if (first.message) head.append(el('span', { className: 'snippet', textContent: first.message.slice(0, 60) }));
      return li;
    }
    if (current.message) li.append(el('p', { textContent: current.message }));
    if (group.length > 1) li.append(el('div', { className: 'parts' }, ...group.map((i, k) => el('button', {
      className: i.id === current.id ? 'sel' : '', textContent: `${k + 1}. ${NAMES[i.platform]}`, onclick: () => choose(i.id),
    }))));
    const caption = meta.caption || current.caption;
    if (caption) li.append(el('small', { textContent: meta.creator || 'Descripción' }), el('p', { textContent: caption }));
    li.append(
      el('a', { href: current.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Abrir original y ver comentarios ↗' }),
      el('button', { className: 'danger', textContent: 'Eliminar enlace roto', onclick: () => remove(current) }),
    );
    return li;
  }));
  $('queue').querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}

async function remove(item) {
  if (!confirm('¿Eliminar este enlace? Si el mensaje no tiene otros enlaces válidos, se borrará de Discord.')) return;
  const n = items.indexOf(item);
  const r = await api('/remove', { method: 'POST', body: JSON.stringify({ id: item.id }) });
  if (!r.ok) return toast('No se ha podido eliminar.');
  const { deleted } = await r.json();
  toast(deleted ? 'Mensaje borrado de Discord.' : 'Quitado de la cola (el mensaje sigue en Discord).');
  items = items.filter(i => i.id !== item.id);
  const next = items[n] || items.at(-1);
  if (current?.id === item.id && next) choose(next.id);
  else drawQueue();
}

function choose(id) {
  playing = true; time = 0; quietUntil = Date.now() + 1500; pending = null;
  show(id);
  sendState();
}
const step = d => {
  const n = items.findIndex(i => i.id === current?.id) + d;
  if (items[n]) choose(items[n].id);
};
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('menu').onclick = () => {
  $('drawer').classList.toggle('open');
  $('menu').ariaExpanded = $('drawer').classList.contains('open');
  drawn = ''; drawQueue();
};
$('date').onchange = () => {
  if (!$('date').value) return;
  const from = new Date($('date').value + 'T00:00');
  const found = items.find(i => new Date(i.sentAt) >= from);
  if (!found) return toast('No hay enlaces en esa fecha ni después.');
  if (day(found.sentAt) !== day(from)) toast(`No hay enlaces ese día; voy al siguiente (${day(found.sentAt)}).`);
  choose(found.id);
};

// ---------- reproductores ----------
async function show(id) {
  const item = items.find(i => i.id === id);
  if (!item) return;
  const mine = ++renderId;
  current = item;
  player?.destroy?.();
  player = null;
  $('unmute').hidden = true;
  drawQueue();
  const box = el('div', { className: item.platform });
  $('player').replaceChildren(box);

  let meta = {};
  if (item.platform !== 'instagram') {
    try { const r = await api('/meta?id=' + encodeURIComponent(id)); if (r.ok) meta = await r.json(); } catch {}
    if (mine !== renderId) return;
    metas.set(id, meta);
    drawQueue();
  }
  const mediaId = item.mediaId || meta.mediaId;
  if (!mediaId) return void box.append('No se ha podido cargar. Abre el original.');
  players[item.platform](box, mediaId, item, mine, meta);
}

const frame = src => el('iframe', {
  src, width: '100%', height: '100%', allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture', allowFullscreen: true,
});

// si el navegador bloquea el sonido, se reproduce en silencio y se ofrece activarlo
function offerSound(enable) {
  $('unmute').hidden = false;
  $('unmute').onclick = () => { enable(); $('unmute').hidden = true; };
}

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
    let ready = false, started = false, poll, fallback;
    const yt = new YT.Player(target, {
      videoId: id, width: '100%', height: '100%', playerVars: { autoplay: 1, playsinline: 1, rel: 0 },
      events: {
        onReady: () => {
          ready = true;
          yt.unMute(); yt.setVolume(100);
          player.apply(playing, time);
          poll = setInterval(() => tick(yt.getCurrentTime()), 1000);
          fallback = setTimeout(() => {
            if (!playing || started) return;
            quietUntil = Date.now() + 1500;
            yt.mute(); yt.playVideo();
            offerSound(() => yt.unMute());
          }, 2000);
        },
        onStateChange: e => {
          if (e.data === 1) started = true;
          if (e.data === 1 || (e.data === 2 && started)) localChange(e.data === 1, yt.getCurrentTime());
        },
      },
    });
    player = {
      apply(p, t) {
        if (!ready) return;
        quietUntil = Date.now() + 1500;
        const state = yt.getPlayerState();
        if (!p && (state === -1 || state === 5)) { yt.cueVideoById(id, t); return; }
        if (Math.abs(yt.getCurrentTime() - t) > 1.5) yt.seekTo(t, true);
        if (p) yt.playVideo();
        else if (state === 1) yt.pauseVideo();
      },
      destroy() { clearInterval(poll); clearTimeout(fallback); yt.destroy(); },
    };
  },

  tiktok(box, id) {
    const f = frame(`https://www.tiktok.com/player/v1/${id}?autoplay=1&description=0&rel=0`);
    box.append(f);
    let ready = false, started = false, last = 0, fallback;
    const post = (type, value) => f.contentWindow?.postMessage({ type, value, 'x-tiktok-player': true }, 'https://www.tiktok.com');
    const onMsg = e => {
      if (e.source !== f.contentWindow || !e.data?.['x-tiktok-player']) return;
      const { type, value } = e.data;
      if (type === 'onPlayerReady') {
        ready = true;
        post('unMute');
        player.apply(playing, time);
        fallback = setTimeout(() => {
          if (!playing || started) return;
          quietUntil = Date.now() + 1500;
          post('mute'); post('play');
          offerSound(() => post('unMute'));
        }, 2000);
      }
      if (type === 'onCurrentTime') { last = value.currentTime; tick(last); }
      if (type === 'onStateChange') {
        if (value === 1) started = true;
        if (value === 1 || (value === 2 && started)) localChange(value === 1, last);
      }
    };
    addEventListener('message', onMsg);
    player = {
      apply(p, t) {
        if (!ready) return;
        quietUntil = Date.now() + 1500;
        if (Math.abs(last - t) > 1.5) post('seekTo', t);
        post(p ? 'play' : 'pause');
      },
      destroy() { clearTimeout(fallback); removeEventListener('message', onMsg); },
    };
  },

  // Instagram no deja controlar su inserción: no hay autoplay ni sincronización
  instagram(box, id, item) {
    box.append(frame(`https://www.instagram.com/${item.kind}/${id}/embed/captioned/`));
  },

  async twitter(box, id, item, mine, meta) {
    if (meta.tweet) return ownTweet(box, meta);
    // respaldo: inserción oficial de X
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

function ownTweet(box, meta) {
  box.classList.add('card');
  if (meta.creator) box.append(el('strong', { textContent: meta.creator }));
  if (meta.caption) box.append(el('p', { textContent: meta.caption }));
  const media = el('div', { className: 'media' });
  box.append(media);
  for (const src of meta.photos) media.append(el('img', { src, alt: 'Imagen del tuit', referrerPolicy: 'no-referrer' }));
  const videos = meta.videos.map(v => {
    const node = el('video', { src: v.url, poster: v.poster || '', controls: true, playsInline: true, preload: 'auto' });
    node.setAttribute('referrerpolicy', 'no-referrer');
    media.append(node);
    return node;
  });
  if (!meta.photos.length && !videos.length) box.classList.add('textonly');
  const v = videos[0];
  if (!v) return;
  const start = () => v.play().catch(err => {
    if (err.name !== 'NotAllowedError') return;
    v.muted = true;
    v.play().catch(() => {});
    offerSound(() => { v.muted = false; });
  });
  player = {
    apply(p, t) {
      quietUntil = Date.now() + 1500;
      if (Math.abs(v.currentTime - t) > 1.5) v.currentTime = t;
      if (p) start(); else v.pause();
    },
    destroy() { v.pause(); v.removeAttribute('src'); v.load(); },
  };
  v.onplay = () => localChange(true, v.currentTime);
  v.onpause = () => { if (!v.ended && v.isConnected) localChange(false, v.currentTime); };
  v.ontimeupdate = () => tick(v.currentTime);
  player.apply(playing, time);
}
