// Los textos están en locale.js (objeto T).
const $ = id => document.getElementById(id);
const tr = path => path.split('.').reduce((o, k) => o?.[k], T);
const store = {
  get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter(Boolean));
  return n;
};

// textos estáticos de index.html
document.title = T.title;
const bindings = { t: (n, v) => { n.textContent = v; }, tPh: (n, v) => { n.placeholder = v; },
  tAria: (n, v) => n.setAttribute('aria-label', v), tTitle: (n, v) => { n.title = v; } };
for (const [key, set] of Object.entries(bindings)) {
  for (const n of document.querySelectorAll(`[data-${key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}]`)) set(n, tr(n.dataset[key]));
}

let token = store.get('token'), uid = store.get('uid'), nick = store.get('nick'), userToken = '';
// identifica esta pestaña para que pueda reconectar sin chocar consigo misma
const sid = (() => {
  try { return sessionStorage.sid ||= crypto.randomUUID(); } catch { return crypto.randomUUID(); }
})();
let items = [], current = null, ws = null, player = null, renderId = 0, timer = null;
let room = { users: [], admin: null, checkpoint: null }, lastState;
let playing = true, time = 0, pending = null;
let browseFrom = null; // índice elegido por fecha, anterior al checkpoint
let quietUntil = 0;
const quiet = () => { quietUntil = Date.now() + 1500; };
const isQuiet = () => Date.now() < quietUntil;

const api = (path, opts = {}) => fetch(window.API_URL + path, {
  ...opts, headers: { Authorization: 'Bearer ' + (userToken || token), 'Content-Type': 'application/json' },
});
const isAdmin = () => room.admin === uid;
const send = msg => { if (ws?.readyState === 1) ws.send(JSON.stringify(msg)); };
const day = d => new Date(d).toLocaleDateString(T.dateLocale);
const openOriginal = url => window.open(url, 'original', 'popup,noopener,width=480,height=800');
const blocked = (item, text) => el('div', { className: 'notice' }, el('span', { textContent: text }),
  el('button', { className: 'btn primary', textContent: T.player.openWithAccount, onclick: () => openOriginal(item.url) }));

// ---------- acceso: mote, usuario y contraseña en la misma pantalla ----------
const placeholder = () => el('option', { value: '', textContent: T.login.user });
$('who').replaceChildren(placeholder());
$('nick').value = nick;
$('pass').required = !token;
let verifiedPw = '', membersLoaded = false, authing = null;

const showError = err => {
  $('error').textContent = err instanceof TypeError ? T.login.errors.noServer : err.message;
};
// comprueba la contraseña y carga los usuarios (la lista no se pide hasta entonces)
const auth = () => authing ||= (async () => {
  const pw = $('pass').value;
  if (pw && pw !== verifiedPw) {
    const r = await api('/login', { method: 'POST', body: JSON.stringify({ password: pw }) });
    if (!r.ok) throw new Error(r.status === 429 ? T.login.errors.tooMany : T.login.errors.wrongPassword);
    token = (await r.json()).token;
    store.set('token', token);
    verifiedPw = pw;
    membersLoaded = false;
    $('pass').required = false;
  }
  if (!token) throw new Error(T.login.errors.needPassword);
  if (!membersLoaded) { await loadMembers(); membersLoaded = true; }
})().finally(() => { authing = null; });

$('pass').onchange = () => { $('error').textContent = ''; auth().catch(showError); };
if (token) auth().catch(showError);

$('login').onsubmit = async e => {
  e.preventDefault();
  $('error').textContent = '';
  try {
    await auth();
    if (!$('who').value) throw new Error(T.login.errors.pickUser);
    nick = $('nick').value.trim();
    store.set('nick', nick);
    uid = $('who').value;
    store.set('uid', uid);
    const r = await api('/join', { method: 'POST', body: JSON.stringify({ userId: uid }) });
    if (!r.ok) return logout();
    userToken = (await r.json()).token;
    connect(); // la sala solo se muestra si el servidor acepta al usuario
  } catch (err) { showError(err); }
};
async function loadMembers() {
  const r = await api('/members');
  if (r.status === 401) return logout();
  if (!r.ok) throw new Error(await r.text());
  $('who').replaceChildren(placeholder(), ...(await r.json()).map(m => el('option', {
    value: m.id, disabled: m.busy, selected: m.id === uid && !m.busy,
    textContent: `${m.name} (${m.username})${m.busy ? T.login.busy : ''}`,
  })));
  $('who').disabled = false;
}
function backToLogin(message) {
  userToken = '';
  membersLoaded = false;
  $('app').hidden = true;
  $('login').hidden = false;
  $('error').textContent = message;
  auth().catch(showError);
}
function enter() {
  if (!$('app').hidden) return;
  $('login').hidden = true;
  $('app').hidden = false;
  loadItems().then(() => { if (lastState !== undefined) lastState ? applyState(lastState) : startDefault(); });
  timer ||= setInterval(loadItems, 30_000);
}
function logout() {
  store.set('token', '');
  location.reload();
}

async function loadItems() {
  const r = await api('/items');
  if (r.status === 401) return logout();
  if (!r.ok) return void toast(await r.text());
  const data = await r.json();
  const from = browseFrom !== null ? items[browseFrom]?.id : null;
  items = data.items;
  if (from) browseFrom = Math.max(0, items.findIndex(i => i.id === from));
  $('loading').hidden = data.complete;
  if (!data.complete) setTimeout(loadItems, 2500);
  if (pending && items.some(i => i.id === pending.itemId)) applyState(pending);
  else if (pending && data.complete) { pending = null; startDefault(); }
  drawQueue();
}

// ---------- sala ----------
function connect() {
  ws = new WebSocket(window.API_URL.replace(/^http/, 'ws') + '/ws');
  ws.onopen = () => { send({ type: 'auth', token: userToken, sid, nick }); $('status').textContent = ''; };
  const ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25_000);
  ws.onmessage = e => {
    if (e.data === 'pong') return;
    const m = JSON.parse(e.data);
    if (m.type === 'room') { room = m; enter(); drawUsers(); drawQueue(); }
    if (m.type === 'state') {
      lastState = m.state;
      if (items.length) m.state ? applyState(m.state) : startDefault();
    }
    if (m.type === 'laugh') laugh(m);
    if (m.type === 'refresh') loadItems();
    if (m.type === 'removed') toast(m.deleted ? T.queue.removedFromDiscord : T.queue.removedFromQueue);
  };
  ws.onclose = e => {
    clearInterval(ping);
    if (e.code === 4001) return logout();
    if (e.code === 4002) return backToLogin(T.login.errors.gone);
    if (e.code === 4003) return backToLogin(T.login.errors.taken);
    if (e.code === 4004) return backToLogin(T.login.errors.otherTab);
    $('status').textContent = T.people.reconnecting;
    setTimeout(connect, 2000);
  };
}
// sin estado previo en la sala, el administrador abre el primero
function startDefault() {
  if (!current && items.length && isAdmin()) choose(items[startIndex()].id);
}
const sendState = () => { if (current && isAdmin()) send({ type: 'state', itemId: current.id, playing, time }); };

// el mote se cambia pulsando sobre el propio nombre en la lista de conectados
function rename() {
  const me = room.users.find(u => u.id === uid);
  const n = prompt(T.people.renamePrompt, me?.name || '');
  if (n === null) return;
  nick = n.trim();
  store.set('nick', nick);
  send({ type: 'nick', name: nick });
}
$('claim').onclick = () => send({ type: 'claim' });
$('add1').onclick = () => send({ type: 'add', amount: 1 });
$('add05').onclick = () => send({ type: 'add', amount: 0.5 });

function drawUsers() {
  $('claim').hidden = isAdmin() || room.users.some(u => u.id === room.admin && u.online);
  if (document.activeElement?.classList.contains('score')) return;
  $('users').replaceChildren(...room.users.map(u => {
    const mine = u.id === uid;
    const score = el('input', { className: 'score', type: 'number', step: '0.5', value: u.score, readOnly: !mine, ariaLabel: T.people.score(u.name) });
    if (mine) score.onchange = () => { send({ type: 'score', value: Number(score.value) }); score.blur(); };
    return el('li', { className: `${mine ? 'me' : ''} ${u.online ? '' : 'off'}` },
      mine
        ? el('span', {
          className: 'name editable', textContent: u.name, title: T.people.renameTitle,
          role: 'button', tabIndex: 0, onclick: rename,
          onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); rename(); } },
        })
        : el('span', { className: 'name', textContent: u.name }),
      u.id === room.admin && el('span', { className: 'role', textContent: T.people.admin }),
      isAdmin() && !mine && u.online && el('button', {
        className: 'btn small', textContent: T.people.give, title: T.people.giveTitle(u.name),
        onclick: () => { if (confirm(T.people.giveConfirm(u.name))) send({ type: 'give', to: u.id }); },
      }),
      score);
  }));
}

// ---------- risas ----------
const KINDS = { 1: 'big', 0.5: 'small' };
let burst = new Map(), laughTimer; // tipo -> (usuario -> {name, count})
const lastSound = {};

// mientras suena un efecto, el resto de la web baja su volumen (el vídeo sigue reproduciéndose)
const clips = new Set();
const DUCKED = 0.15;
const duck = () => player?.duck?.(clips.size > 0);
function playLaugh(type) {
  if (Date.now() - (lastSound[type] || 0) < 400) return; // pulsaciones casi simultáneas: un solo sonido
  lastSound[type] = Date.now();
  const clip = new Audio(T.assets[KINDS[type]].sound);
  clip.volume = 0.6;
  const done = () => { if (clips.delete(clip)) duck(); };
  clip.onended = clip.onerror = done;
  clips.add(clip);
  duck();
  clip.play().catch(done);
}
function laugh(m) {
  const who = burst.get(m.amount) || burst.set(m.amount, new Map()).get(m.amount);
  const entry = who.get(m.id) || who.set(m.id, { name: m.name, count: 0 }).get(m.id);
  entry.count++;
  playLaugh(m.amount);
  drawLaughs(m.amount, entry);
}

// nombres con color propio, separados por comas y una "y" final
const nameNodes = names => names.flatMap((n, i) => [
  i && (i === names.length - 1 ? T.laugh.and : T.laugh.sep),
  el('span', { className: 'who', textContent: n }),
].filter(Boolean));

function laughRow(type) {
  const row = el('div', { className: 'laughrow' }, el('div', { className: 'faces' }), el('p'));
  row.dataset.type = type;
  type === 1 ? $('laugh').prepend(row) : $('laugh').append(row); // XDDDD siempre arriba
  return row;
}

// por cada tipo: un gif por persona (se van sumando en fila) y debajo "Nombre se ha reído xd ×N"
function drawLaughs(type, changed) {
  clearTimeout(laughTimer);
  const both = burst.has(1) && burst.has(0.5);
  $('laugh').classList.toggle('both', both);
  for (const [t, who] of burst) {
    const kind = KINDS[t];
    const row = $('laugh').querySelector(`[data-type="${t}"]`) || laughRow(t);
    const entries = [...who.values()];
    const faces = row.firstChild;
    faces.style.setProperty('--n', Math.min(entries.length, 4));
    for (const e of entries) if (!e.face) {
      e.face = el('img', { className: 'face', alt: '', src: T.assets[kind].image });
      e.face.onerror = () => e.face.remove();
      faces.append(e.face);
    }
    if (changed.face && t === type) { changed.face.classList.remove('bump'); void changed.face.offsetWidth; changed.face.classList.add('bump'); }
    const total = entries.reduce((sum, e) => sum + e.count, 0);
    row.lastChild.replaceChildren(
      ...(t === 0.5 && both ? [T.laugh.continued] : []),
      ...nameNodes(entries.map(e => e.name)),
      T.laugh.did(entries.length > 1, T.laugh[kind].verb),
      ...(total > 1 ? [' ', el('span', { className: 'times', textContent: T.laugh.times(total) })] : []));
  }
  $('laugh').classList.remove('out');
  $('laugh').hidden = false;
  laughTimer = setTimeout(endLaugh, 3500);
}
function endLaugh() {
  clearTimeout(laughTimer);
  $('laugh').classList.add('out');
  laughTimer = setTimeout(() => {
    burst = new Map();
    $('laugh').replaceChildren();
    $('laugh').hidden = true;
  }, 300);
}
// se cierra pulsando en cualquier parte (salvo en los propios botones de risa)
addEventListener('click', e => { if (!$('laugh').hidden && !e.target.closest('.adds')) endLaugh(); });

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

// ---------- sincronización ----------
function applyState(s) {
  if (!items.some(i => i.id === s.itemId)) {
    if (pending?.itemId !== s.itemId) { pending = s; loadItems(); }
    return;
  }
  pending = null;
  playing = s.playing;
  time = s.time + (s.playing ? (s.age || 0) / 1000 : 0);
  quiet();
  if (current?.id !== s.itemId) show(s.itemId);
  else player?.apply(playing, time);
}
// solo los cambios del administrador se comparten
function localChange(isPlaying, t) {
  if (!isAdmin()) return;
  const jumped = Math.abs(t - time) > 2.5;
  time = t;
  if (isQuiet() || (isPlaying === playing && !jumped)) return;
  playing = isPlaying;
  sendState();
}
function tick(t) {
  if (!isAdmin() || isQuiet()) return;
  if (Math.abs(t - time) > 2.5) localChange(playing, t);
  else time = t;
}
// al terminar un vídeo cada navegador lo reinicia por su cuenta (sin enviar nada)
function restarted() { quiet(); time = 0; playing = true; }

// ---------- cola ----------
const metas = new Map(), comments = new Map();
let drawn = '';

// primer enlace desde el checkpoint (si se borró, el siguiente por fecha)
function startIndex() {
  const cp = room.checkpoint;
  if (!cp) return 0;
  let n = items.findIndex(i => i.id === cp.itemId);
  if (n < 0) n = items.findIndex(i => i.sentAt >= cp.sentAt);
  return n < 0 ? Math.max(0, items.length - 1) : n;
}

function drawQueue() {
  const n = items.findIndex(i => i.id === current?.id);
  const start = startIndex();
  $('counter').textContent = items.length
    ? T.nav.counter(n >= start ? n - start + 1 : '–', items.length - start, items.length) : T.nav.empty;
  const admin = isAdmin();
  $('prev').disabled = !admin || n <= 0 || n === start;
  $('next').disabled = !admin || n < 0 || n >= items.length - 1;
  $('date').disabled = !admin;

  const from = Math.min(start, browseFrom ?? start, n < 0 ? start : n);
  $('back').hidden = !admin || from >= start;
  const shown = items.slice(from);
  const meta = metas.get(current?.id) || {};
  const signature = JSON.stringify([current?.id, meta, admin, room.checkpoint?.itemId, comments.get(current?.id), shown.map(i => [i.id, i.message])]);
  if (signature === drawn) return;
  drawn = signature;

  const groups = new Map();
  for (const i of shown) groups.set(i.msgId, [...(groups.get(i.msgId) || []), i]);

  $('queue').replaceChildren(...[...groups.values()].map(group => {
    const first = group[0];
    const active = group.some(i => i.id === current?.id);
    const marked = group.some(i => i.id === room.checkpoint?.itemId);
    const platforms = [...new Set(group.map(i => T.platforms[i.platform]))].join(' + ');
    const head = el('button', { className: 'head', disabled: !admin, onclick: () => choose(first.id) },
      el('strong', { textContent: `${platforms} · ${first.sender}` }),
      el('small', { textContent: day(first.sentAt) + (group.length > 1 ? ` · ${T.queue.links(group.length)}` : '') },
        marked && el('span', { className: 'badge', textContent: T.queue.checkpointBadge })),
      !active && first.message && el('span', { className: 'snippet', textContent: first.message.slice(0, 60) }));
    const li = el('li', { className: `card ${active ? 'on' : ''} ${marked ? 'cp' : ''}` }, head);
    if (active) li.append(details(group, meta, admin));
    return li;
  }));
  $('queue').querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}

function details(group, meta, admin) {
  const caption = meta.caption || current.caption;
  const here = room.checkpoint?.itemId === current.id;
  const c = comments.get(current.id);
  const youtube = current.platform === 'youtube';
  return el('div', { className: 'body' },
    current.message && el('p', { className: 'message', textContent: current.message }),
    group.length > 1 && el('div', { className: 'tabs' }, ...group.map((i, k) => el('button', {
      className: `btn small ${i.id === current.id ? 'sel' : ''}`, disabled: !admin,
      textContent: `${k + 1}. ${T.platforms[i.platform]}`, onclick: () => choose(i.id),
    }))),
    caption && el('div', { className: 'about' },
      el('small', { textContent: meta.creator || T.queue.description }),
      el('p', { className: 'caption', textContent: caption, onclick: e => e.currentTarget.classList.toggle('open') })),
    // un solo botón para comentarios / original; el resto son acciones de administrador
    el('div', { className: 'actions' },
      el('button', {
        className: 'btn primary grow', textContent: youtube ? T.queue.comments : T.queue.original,
        onclick: () => loadComments(current),
      }),
      admin && !here && el('button', {
        className: 'btn', textContent: T.queue.setCheckpoint, title: T.queue.setCheckpointTitle,
        onclick: () => { browseFrom = null; send({ type: 'checkpoint', itemId: current.id, sentAt: current.sentAt, playing, time }); },
      }),
      admin && el('button', { className: 'btn danger', textContent: T.queue.remove, title: T.queue.removeTitle, onclick: () => remove(current) })),
    c && el('div', { className: 'comments' },
      ...c.list.map(x => el('div', {}, el('small', { textContent: T.queue.commentMeta(x) }), el('p', { textContent: x.text }))),
      c.next && el('button', { className: 'btn small', textContent: T.queue.moreComments, onclick: () => loadComments(current) })));
}

// cada usuario lee los comentarios por su cuenta
async function loadComments(item) {
  const prev = comments.get(item.id);
  if (item.platform !== 'youtube') return openOriginal(item.url);
  const r = await api(`/comments?id=${encodeURIComponent(item.id)}&page=${prev?.next || ''}`);
  const d = r.ok ? await r.json() : { unavailable: true };
  if (d.unavailable) return openOriginal(item.url);
  comments.set(item.id, { list: [...(prev?.list || []), ...d.list], next: d.next });
  drawn = ''; drawQueue();
}

function remove(item) {
  if (!confirm(T.queue.confirmRemove)) return;
  const n = items.indexOf(item);
  send({ type: 'remove', itemId: item.id });
  items = items.filter(i => i.id !== item.id);
  const next = items[n] || items.at(-1);
  if (next) choose(next.id);
}

function choose(id) {
  if (!isAdmin()) return;
  playing = true; time = 0; quiet(); pending = null;
  show(id);
  sendState();
}
const move = d => {
  const n = items.findIndex(i => i.id === current?.id) + d;
  if (items[n]) choose(items[n].id);
};
$('prev').onclick = () => move(-1);
$('next').onclick = () => move(1);
$('back').onclick = () => { browseFrom = null; $('date').value = ''; choose(items[startIndex()].id); };
$('date').onchange = () => {
  if (!$('date').value) return;
  const from = new Date($('date').value + 'T00:00');
  const n = items.findIndex(i => new Date(i.sentAt) >= from);
  if (n < 0) return toast(T.queue.noDate);
  if (day(items[n].sentAt) !== day(from)) toast(T.queue.nextDay(day(items[n].sentAt)));
  browseFrom = n;
  choose(items[n].id);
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
  if (!mediaId) return void box.append(blocked(item, T.player.cannotLoad));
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
// a los 2 s sin arrancar: reproduce en silencio y ofrece activar el sonido
const muteFallback = (started, silence, restore) => setTimeout(() => {
  if (!playing || started()) return;
  quiet();
  silence();
  offerSound(restore);
}, 2000);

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
          yt.unMute(); yt.setVolume(clips.size ? DUCKED * 100 : 100);
          player.apply(playing, time);
          poll = setInterval(() => tick(yt.getCurrentTime()), 1000);
          fallback = muteFallback(() => started, () => { yt.mute(); yt.playVideo(); }, () => yt.unMute());
        },
        // vídeo con restricción de edad o sin permiso de inserción
        onError: () => { box.replaceChildren(blocked(item, T.player.youtubeBlocked)); },
        onStateChange: e => {
          if (e.data === 0) { restarted(); yt.seekTo(0, true); yt.playVideo(); return; } // bucle
          if (e.data === 1) started = true;
          if (e.data === 1 || (e.data === 2 && started)) localChange(e.data === 1, yt.getCurrentTime());
        },
      },
    });
    player = {
      apply(p, t) {
        if (!ready) return;
        quiet();
        const state = yt.getPlayerState();
        if (!p && (state === -1 || state === 5)) { yt.cueVideoById(id, t); return; }
        if (Math.abs(yt.getCurrentTime() - t) > 1.5) yt.seekTo(t, true);
        if (p) yt.playVideo();
        else if (state === 1) yt.pauseVideo();
      },
      duck(on) { if (ready) yt.setVolume(on ? DUCKED * 100 : 100); },
      destroy() { clearInterval(poll); clearTimeout(fallback); yt.destroy(); },
    };
  },

  tiktok(box, id) {
    const f = frame(`https://www.tiktok.com/player/v1/${id}?autoplay=1&loop=1&description=0&rel=0`);
    box.append(f);
    let ready = false, started = false, last = 0, fallback, silenced = false;
    const post = (type, value) => f.contentWindow?.postMessage({ type, value, 'x-tiktok-player': true }, 'https://www.tiktok.com');
    const onMsg = e => {
      if (e.source !== f.contentWindow || !e.data?.['x-tiktok-player']) return;
      const { type, value } = e.data;
      if (type === 'onPlayerReady') {
        ready = true;
        post('unMute');
        player.apply(playing, time);
        fallback = muteFallback(() => started,
          () => { silenced = true; post('mute'); post('play'); },
          () => { silenced = false; post('unMute'); });
      }
      if (type === 'onCurrentTime') { last = value.currentTime; tick(last); }
      if (type === 'onStateChange') {
        if (value === 0) { restarted(); post('seekTo', 0); post('play'); return; } // bucle
        if (value === 1) started = true;
        if (value === 1 || (value === 2 && started)) localChange(value === 1, last);
      }
    };
    addEventListener('message', onMsg);
    player = {
      apply(p, t) {
        if (!ready) return;
        quiet();
        if (Math.abs(last - t) > 1.5) post('seekTo', t);
        post(p ? 'play' : 'pause');
      },
      duck(on) { if (ready && !silenced) post(on ? 'mute' : 'unMute'); },
      destroy() { clearTimeout(fallback); removeEventListener('message', onMsg); },
    };
  },

  // Instagram no deja controlar su inserción: no hay autoplay, bucle ni sincronización
  instagram(box, id, item) {
    box.append(frame(`https://www.instagram.com/${item.kind}/${id}/embed/captioned/`));
  },

  async twitter(box, id, item, mine, meta) {
    if (meta.tweet) return ownTweet(box, meta, item);
    // respaldo: inserción oficial de X
    try {
      await twitterApi();
      if (mine !== renderId) return;
      const node = await window.twttr.widgets.createTweet(id, box, { theme: 'dark', conversation: 'none', dnt: true, lang: 'es' });
      if (!node) box.append(T.player.tweetNoEmbed);
    } catch {
      box.append(T.player.tweetNoLoad);
    }
  },
};

// tuit propio: hilo de respuestas, tuit principal y citas anidadas
function ownTweet(box, meta, item) {
  const videos = [];
  const build = (t, kind) => {
    const node = el('article', { className: `tweet ${kind}` },
      t.author && el('small', { textContent: t.author }),
      t.text && el('p', { textContent: t.text }));
    // contenido para adultos: cada uno lo abre con su propia cuenta de X
    if (t.sensitive) node.append(blocked(item, T.player.tweetSensitive));
    else if (t.photos.length || t.videos.length) {
      const media = el('div', { className: 'media' });
      for (const src of t.photos) media.append(el('img', { src, alt: T.player.tweetImage, referrerPolicy: 'no-referrer' }));
      for (const v of t.videos) {
        const video = el('video', { src: v.url, poster: v.poster || '', controls: true, loop: true, playsInline: true, preload: 'metadata' });
        video.setAttribute('referrerpolicy', 'no-referrer');
        media.append(video);
        videos.push({ video, main: kind === 'main' });
      }
      node.append(media);
    }
    if (t.quote) node.append(build(t.quote, 'quote'));
    return node;
  };
  const main = build(meta.tweet, 'main');
  box.append(el('div', { className: 'thread' }, ...meta.parents.map(t => build(t, 'parent')), main));
  if (meta.parents.length) main.scrollIntoView({ block: 'nearest' });

  // se sincroniza el vídeo principal (o el primero que haya)
  const v = (videos.find(x => x.main) || videos[0])?.video;
  if (!v) return;
  const start = () => v.play().catch(err => {
    if (err.name !== 'NotAllowedError') return;
    v.muted = true;
    v.play().catch(() => {});
    offerSound(() => { v.muted = false; });
  });
  player = {
    apply(p, t) {
      quiet();
      if (Math.abs(v.currentTime - t) > 1.5) v.currentTime = t;
      if (p) start(); else v.pause();
    },
    duck(on) { v.volume = on ? DUCKED : 1; },
    destroy() { for (const x of videos) { x.video.pause(); x.video.removeAttribute('src'); x.video.load(); } },
  };
  v.onplay = () => localChange(true, v.currentTime);
  v.onpause = () => { if (!v.ended && v.isConnected) localChange(false, v.currentTime); };
  v.ontimeupdate = () => tick(v.currentTime);
  player.apply(playing, time);
}
