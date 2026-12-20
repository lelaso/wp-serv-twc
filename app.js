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

document.title = T.title;
const bindings = { t: (n, v) => { n.textContent = v; }, tPh: (n, v) => { n.placeholder = v; },
  tAria: (n, v) => n.setAttribute('aria-label', v), tTitle: (n, v) => { n.title = v; } };
for (const [key, set] of Object.entries(bindings)) {
  for (const n of document.querySelectorAll(`[data-${key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}]`)) set(n, tr(n.dataset[key]));
}

let token = store.get('token'), uid = store.get('uid'), nick = store.get('nick'), userToken = '';
const sid = (() => {
  try { return sessionStorage.sid ||= crypto.randomUUID(); } catch { return crypto.randomUUID(); }
})();
// `items` es lo que se ve (a veces con enlaces antiguos delante, solo para el admin); `serverItems` es lo que
// guarda la sala y por tanto lo único que se puede sincronizar con los demás.
let items = [], serverItems = [], older = [], serverIds = new Set();
let current = null, ws = null, player = null, renderId = 0, timer = null;
let room = { users: [], admin: null, checkpoint: null }, lastState;
let playing = true, time = 0, pending = null;
let syncAt = 0, teardown = null;
const setTime = t => { time = t; syncAt = performance.now(); };
const expected = () => time + (playing ? (performance.now() - syncAt) / 1000 : 0);
let browseFrom = null;
// Modo local: la sala en tiempo real no está disponible (p. ej. límite diario de Cloudflare).
// Cada persona ve la cola por su cuenta, sin sincronizar, y se reconecta sola cuando la sala vuelve.
let offline = false, wsFails = 0, wsTimer = null, slow = 0, lastCheckpoint = null;
try { lastCheckpoint = JSON.parse(store.get('checkpoint') || 'null'); } catch {}
const RETRY = [1500, 4000, 8000, 15000, 30000, 60000];
let quietUntil = 0;
const quiet = () => { quietUntil = Date.now() + 1500; };
const isQuiet = () => Date.now() < quietUntil;

const ITEMS_CACHE_KEY = 'wp_items_cache_v1';
const STATIC_ITEMS_URL = './items.json';

const api = (path, opts = {}) => fetch(window.API_URL + path, {
  ...opts, headers: { Authorization: 'Bearer ' + (userToken || token), 'Content-Type': 'application/json' },
});
const isAdmin = () => offline || room.admin === uid;
const send = msg => { if (ws?.readyState === 1) ws.send(JSON.stringify(msg)); };
const day = d => new Date(d).toLocaleDateString(T.dateLocale);
const openOriginal = url => window.open(url, 'original', 'popup,noopener,width=480,height=800');
const blocked = (item, text) => el('div', { className: 'notice' }, el('span', { textContent: text }),
  el('button', { className: 'btn primary', textContent: T.player.openWithAccount, onclick: () => openOriginal(item.url) }));

const normalizeItems = data => Array.isArray(data)
  ? { items: data, complete: true }
  : data && Array.isArray(data.items)
    ? { items: data.items, complete: Boolean(data.complete), partial: Boolean(data.partial), since: data.since || '0' }
    : null;

// En modo degradado el Worker solo conoce los últimos mensajes del canal (`partial`): se mezclan con
// la lista que ya tenemos. Los enlaces guardados que caen dentro de esa ventana y ya no aparecen
// se descartan (mensaje borrado); los más antiguos se conservan.
const itemKey = i => { const [m, n] = i.id.split('-'); return [BigInt(m), Number(n)]; };
const byAge = (a, b) => { const [am, an] = itemKey(a), [bm, bn] = itemKey(b); return am < bm ? -1 : am > bm ? 1 : an - bn; };
const mergePartial = (base, { items: fresh, since }) => {
  const from = BigInt(since || '0');
  const have = new Set(fresh.map(i => i.id));
  const kept = base.filter(i => have.has(i.id) || BigInt(i.msgId) < from);
  return [...new Map([...kept, ...fresh].map(i => [i.id, i])).values()].sort(byAge);
};

const readCachedItems = () => {
  try {
    const raw = store.get(ITEMS_CACHE_KEY);
    if (!raw) return null;
    return normalizeItems(JSON.parse(raw));
  } catch { return null; }
};

const writeCachedItems = data => {
  try {
    store.set(ITEMS_CACHE_KEY, JSON.stringify({ items: data.items, complete: Boolean(data.complete), cachedAt: Date.now() }));
  } catch {}
};

const fetchStaticItems = async () => {
  const r = await fetch(STATIC_ITEMS_URL, { cache: 'no-store' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = normalizeItems(await r.json());
  if (!data) throw new Error('Invalid items.json');
  return data;
};

const placeholder = () => el('option', { value: '', textContent: T.login.user });
$('who').replaceChildren(placeholder());
$('nick').value = nick;
$('pass').required = !token;
let verifiedPw = '', membersLoaded = false, authing = null;

const showError = err => {
  $('error').textContent = err instanceof TypeError ? T.login.errors.noServer : err.message;
};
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
    connect();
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
  offline = false; wsFails = 0;
  $('offline').hidden = true;
  auth().catch(showError);
}
function enter() {
  if (!$('app').hidden) return;
  $('login').hidden = true;
  $('app').hidden = false;
  loadItems().then(() => {
    if (lastState !== undefined) lastState ? applyState(lastState) : startDefault();
    else if (offline) startOffline();
  });
  // Con la sala conectada no se sondea: el servidor avisa ('refresh') cuando hay enlaces nuevos.
  // Solo en modo local (sin avisos) se consulta, cada 5 minutos, para no gastar peticiones.
  timer ||= setInterval(() => { if (offline && ++slow % 10 === 0) loadItems(); }, 30_000);
}
function logout() {
  store.set('token', '');
  location.reload();
}

async function loadItems() {
  let data = null;
  let fallback = false;
  try {
    const r = await api('/items');
    if (r.status === 401) return logout();
    if (!r.ok) throw new Error(await r.text() || `HTTP ${r.status}`);
    data = normalizeItems(await r.json());
    if (!data) throw new Error('Invalid /items');
    if (data.partial) data = { items: mergePartial(items.length ? items : (readCachedItems()?.items || []), data), complete: true };
    writeCachedItems(data);
  } catch (err) {
    fallback = true;
    data = readCachedItems();
    if (!data?.items?.length) {
      try { data = await fetchStaticItems(); } catch { data = null; }
    }
    if (!data) return void toast(err.message);
  }
  const from = browseFrom !== null ? items[browseFrom]?.id : null;
  serverItems = data.items;
  serverIds = new Set(serverItems.map(i => i.id));
  // Los enlaces antiguos que el admin cargó con la fecha se conservan delante mientras siga mirándolos
  const keep = new Set(serverIds);
  older = older.filter(i => !keep.has(i.id));
  items = [...older, ...serverItems];
  if (from) browseFrom = Math.max(0, items.findIndex(i => i.id === from));
  $('loading').hidden = fallback ? true : data.complete;
  if (!fallback && !data.complete) setTimeout(loadItems, 2500);
  if (pending && items.some(i => i.id === pending.itemId)) applyState(pending);
  else if (pending && (data.complete || fallback)) { pending = null; startDefault(); }
  else if (!current && lastState === null) startDefault(); // la sala no tenía estado y la lista acaba de llegar
  if (resync && current && serverIds.has(current.id)) { resync = false; sendState(); }
  drawQueue();
}

function connect() {
  clearTimeout(wsTimer);
  const sock = ws = new WebSocket(window.API_URL.replace(/^http/, 'ws') + '/ws');
  let alive = false; // true cuando la sala ha respondido a la autenticación (no basta con abrir el socket)
  sock.onopen = () => send({ type: 'auth', token: userToken, sid, nick });
  const ping = setInterval(() => { if (sock.readyState === 1) sock.send('ping'); }, 25_000);
  sock.onmessage = e => {
    if (e.data === 'pong') return;
    const m = JSON.parse(e.data);
    // La sala no puede leer/guardar datos ahora mismo: se cierra y el cierre gestiona el reintento
    if (m.type === 'error' && m.code === 'storage') { alive = false; return sock.close(); }
    if (m.type === 'error') return toast(T.queue.updateFailed); // p. ej. Discord no responde al actualizar
    if (m.type === 'room') {
      alive = true; wsFails = 0;
      if (offline) goOnline();
      room = m;
      lastCheckpoint = m.checkpoint;
      store.set('checkpoint', JSON.stringify(m.checkpoint));
      store.set('score', String(m.users.find(u => u.id === uid)?.score || 0));
      $('status').textContent = '';
      enter(); drawUsers(); drawQueue();
    }
    if (m.type === 'state') {
      lastState = m.state;
      if (items.length) m.state ? applyState(m.state) : startDefault();
    }
    if (m.type === 'laugh') laugh(m);
    if (m.type === 'refresh') loadItems();
    if (m.type === 'need-state') sendState(); // alguien acaba de entrar: se le manda dónde va el vídeo
    if (m.type === 'updated') toast(m.skipped ? T.queue.updateWait : T.queue.updated);
    if (m.type === 'removed') toast(m.deleted ? T.queue.removedFromDiscord : T.queue.removedFromQueue);
  };
  sock.onclose = async e => {
    clearInterval(ping);
    if (sock !== ws) return;
    if (e.code === 4001) return logout();
    if (e.code === 4002 && await confirmGone()) return backToLogin(T.login.errors.gone);
    if (e.code === 4003) return backToLogin(T.login.errors.taken);
    if (e.code === 4004) return backToLogin(T.login.errors.otherTab);
    // Cualquier otro cierre es un fallo de conexión o de la sala. Dos seguidos sin llegar a entrar
    // en la sala → modo local; mientras tanto se reintenta cada vez más despacio (máx. 1 minuto).
    wsFails = alive ? 0 : wsFails + 1;
    if (wsFails >= 2) goOffline();
    else if (!offline) $('status').textContent = T.people.reconnecting;
    wsTimer = setTimeout(connect, RETRY[Math.max(0, Math.min(wsFails, RETRY.length) - 1)]);
  };
}
// El servidor dice "usuario desconocido" también cuando falla al leer los miembros: se comprueba antes de expulsar
async function confirmGone() {
  try {
    const r = await api('/members');
    return r.ok && !(await r.json()).some(m => m.id === uid);
  } catch { return false; }
}
function goOffline() {
  if (offline) return;
  offline = true;
  room = { users: [{ id: uid, name: nick || T.people.me, score: Number(store.get('score')) || 0, online: true }], admin: uid, checkpoint: lastCheckpoint };
  $('offline').hidden = false;
  $('status').textContent = '';
  const shown = !$('app').hidden;
  enter();
  if (shown) startOffline();
  drawUsers(); drawQueue();
}
function goOnline() {
  offline = false;
  $('offline').hidden = true;
  loadItems(); // la cola pudo cambiar mientras estábamos en modo local
}
// Sin sala no hay estado compartido: se empieza por lo último que viste aquí, o por el checkpoint
function startOffline() {
  if (current || !items.length) return;
  const last = items.findIndex(i => i.id === store.get('last_item'));
  choose(items[last >= 0 ? last : startIndex()].id);
}
function startDefault() {
  if (!current && items.length && isAdmin()) choose(items[startIndex()].id);
}
// Solo se envía lo que la sala conoce: un enlace antiguo que el admin mira por su cuenta no se sincroniza
const sendState = () => {
  if (!current || !isAdmin() || offline || !serverIds.has(current.id)) return;
  const t = player?.now?.();
  if (t != null) setTime(t);
  send({ type: 'state', itemId: current.id, playing, time });
};

function nickInput(u) {
  const input = el('input', {
    className: 'name nick', value: u.name, maxLength: 24, autocomplete: 'off',
    title: T.people.renameTitle, ariaLabel: T.people.renameTitle, placeholder: T.people.renamePlaceholder,
  });
  input.onchange = () => { nick = input.value.trim(); store.set('nick', nick); send({ type: 'nick', name: nick }); };
  input.onkeydown = e => {
    if (e.key === 'Escape') input.value = u.name;
    if (e.key === 'Enter' || e.key === 'Escape') input.blur();
  };
  return input;
}
$('users').addEventListener('focusout', () => setTimeout(drawUsers));
$('claim').onclick = () => send({ type: 'claim' });
// En modo local las risas solo se ven y oyen aquí (no se guardan ni llegan a los demás)
const addLaugh = amount => offline ? laugh({ id: uid, name: nick || T.people.me, amount }) : send({ type: 'add', amount });
$('add1').onclick = () => addLaugh(1);
$('add05').onclick = () => addLaugh(0.5);

function drawUsers() {
  $('claim').hidden = isAdmin() || room.users.some(u => u.id === room.admin && u.online);
  if (document.activeElement?.matches('.score, .nick')) return;
  $('users').replaceChildren(...room.users.map(u => {
    const mine = u.id === uid;
    // Solo el admin puede cambiar su contador. Para el resto (y para los contadores ajenos) no hay casilla
    // editable: se muestra como texto, así que tampoco pueden aparecer las flechas de subir/bajar.
    const score = mine && isAdmin() && !offline
      ? el('input', { className: 'score', type: 'number', step: '0.5', value: u.score, ariaLabel: T.people.score(u.name) })
      : el('span', { className: 'score', textContent: String(u.score), ariaLabel: T.people.score(u.name) });
    if (score.tagName === 'INPUT') score.onchange = () => { send({ type: 'score', value: Number(score.value) }); score.blur(); };
    return el('li', { className: `${mine ? 'me' : ''} ${u.online ? '' : 'off'}` },
      mine ? nickInput(u) : el('span', { className: 'name', textContent: u.name }),
      u.id === room.admin && el('span', { className: 'role', textContent: T.people.admin }),
      isAdmin() && !mine && u.online && el('button', {
        className: 'btn small', textContent: T.people.give, title: T.people.giveTitle(u.name),
        onclick: () => { if (confirm(T.people.giveConfirm(u.name))) send({ type: 'give', to: u.id }); },
      }),
      score);
  }));
}

const KINDS = { 1: 'big', 0.5: 'small' };
let burst = new Map(), laughTimer;
const lastSound = {};

const DUCKED = 0.5;
const clips = new Set();
let level = 1, fade;
function fadeTo(target) {
  clearInterval(fade);
  const step = target < level ? 0.25 : 0.05;
  fade = setInterval(() => {
    level = Math.abs(target - level) <= step ? target : level + Math.sign(target - level) * step;
    player?.volume?.(level);
    if (level === target) clearInterval(fade);
  }, 40);
}
const duck = () => fadeTo(clips.size ? DUCKED : 1);
function playLaugh(type) {
  if (Date.now() - (lastSound[type] || 0) < 400) return;
  lastSound[type] = Date.now();
  const clip = new Audio(T.assets[KINDS[type]].sound);
  clip.volume = 0.8;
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

const nameNodes = names => names.flatMap((n, i) => [
  i && (i === names.length - 1 ? T.laugh.and : T.laugh.sep),
  el('span', { className: 'who', textContent: n }),
].filter(Boolean));

function laughRow(type) {
  const row = el('div', { className: 'laughrow' }, el('div', { className: 'faces' }), el('p'));
  row.dataset.type = type;
  type === 1 ? $('laugh').prepend(row) : $('laugh').append(row);
  return row;
}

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
addEventListener('click', e => { if (!$('laugh').hidden && !e.target.closest('.adds')) endLaugh(); });

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

function applyState(s) {
  if (!items.some(i => i.id === s.itemId)) {
    if (pending?.itemId !== s.itemId) { pending = s; loadItems(); }
    return;
  }
  pending = null;
  playing = s.playing;
  setTime(s.time + (s.playing ? (s.age || 0) / 1000 : 0));
  quiet();
  if (current?.id !== s.itemId) show(s.itemId);
  else player?.apply?.(playing, time);
}
function localChange(isPlaying, t) {
  if (!isAdmin()) return;
  const jumped = Math.abs(t - time) > 2.5;
  setTime(t);
  if (isQuiet() || (isPlaying === playing && !jumped)) return;
  playing = isPlaying;
  sendState();
}
function tick(t) {
  if (!isAdmin() || isQuiet()) return;
  if (Math.abs(t - time) > 2.5) localChange(playing, t);
  else setTime(t);
}
function restarted() { quiet(); setTime(0); playing = true; }

const metas = new Map();
let drawn = '';

function startIndex() {
  const cp = room.checkpoint;
  if (!cp) return 0;
  let n = items.findIndex(i => i.id === cp.itemId);
  if (n < 0) n = items.findIndex(i => i.sentAt >= cp.sentAt);
  return n < 0 ? Math.max(0, items.length - 1) : n;
}

// Plataforma y remitente a la izquierda, fecha a la derecha, todo en la misma línea
const cardLine = (title, sender, sentAt) => el('span', { className: 'line' },
  el('strong', {}, title, el('span', { className: 'soft', textContent: ` · ${sender}` })),
  el('small', { className: 'date', textContent: day(sentAt) }));
const checkpointBadge = () => el('small', { className: 'sub' }, el('span', { className: 'badge', textContent: T.queue.checkpointBadge }));

function drawQueue() {
  const n = items.findIndex(i => i.id === current?.id);
  const start = startIndex();
  $('counter').textContent = items.length
    ? T.nav.counter(n >= start ? n - start + 1 : '–', items.length - start) : T.nav.empty;
  const admin = isAdmin();
  $('prev').disabled = !admin || n <= 0 || n === start;
  $('next').disabled = !admin || n < 0 || n >= items.length - 1;
  // Fecha y Actualizar son solo del admin; los demás ni los ven
  $('date').hidden = !admin;
  $('refresh').hidden = !admin || offline;

  const from = Math.min(start, browseFrom ?? start, n < 0 ? start : n);
  $('back').hidden = !admin || from >= start;
  const shown = items.slice(from);
  const meta = metas.get(current?.id) || {};
  const signature = JSON.stringify([current?.id, meta, admin, offline, room.checkpoint?.itemId, older.length, shown.map(i => [i.id, i.message])]);
  if (signature === drawn) return;
  drawn = signature;

  const groups = new Map();
  for (const i of shown) groups.set(i.msgId, [...(groups.get(i.msgId) || []), i]);

  $('queue').replaceChildren(...[...groups.values()].map(group => {
    const first = group[0];
    const active = group.some(i => i.id === current?.id);
    const marked = group.some(i => i.id === room.checkpoint?.itemId);
    const platforms = [...new Set(group.map(i => T.platforms[i.platform]))].join(' + ');
    const content = [
      cardLine(platforms, first.sender, first.sentAt),
      group.length > 1 && el('small', { className: 'sub', textContent: T.queue.links(group.length) }),
      marked && checkpointBadge(),
      !active && first.message && el('span', { className: 'snippet', textContent: first.message.slice(0, 60) }),
    ];
    // La tarjeta del enlace actual no es seleccionable: se elige entre los enlaces que contiene
    const head = active
      ? el('div', { className: 'head' }, ...content)
      : el('button', { className: 'head', disabled: !admin, onclick: () => choose(first.id) }, ...content);
    const li = el('li', { className: `card ${active ? 'on' : ''} ${marked ? 'cp' : ''}` }, head);
    if (active) li.append(details(group, meta, admin));
    return li;
  }));
  $('queue').querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}

function details(group, meta, admin) {
  const caption = meta.caption || current.caption;
  return el('div', { className: 'body' },
    current.message && el('p', { className: 'message', textContent: current.message }),
    caption && el('div', { className: 'about' },
      el('small', { textContent: meta.creator || T.queue.description }),
      el('p', { className: 'caption', textContent: caption, onclick: e => e.currentTarget.classList.toggle('open') })),
    el('ul', { className: 'links' }, ...group.map(i => linkRow(i, group.length > 1, admin))));
}

// Una fila por enlace, sin repetir la información de la tarjeta: Checkpoint, Ver original y Enlace roto
// en el mismo nivel y en ese orden. Marcar checkpoint y roto son solo del admin.
function linkRow(item, several, admin) {
  const isCurrent = item.id === current.id;
  const isCheckpoint = room.checkpoint?.itemId === item.id;
  const canEdit = admin && !offline;
  const label = several && (isCurrent || !admin
    ? el('span', { className: `pick ${isCurrent ? 'cur' : ''}`, textContent: T.platforms[item.platform] })
    : el('button', { className: 'pick', textContent: T.platforms[item.platform], onclick: () => choose(item.id) }));
  return el('li', { className: `link ${isCurrent ? 'cur' : ''}` }, label,
    el('div', { className: 'actions' },
      canEdit && !isCheckpoint && el('button', {
        className: 'btn small', textContent: T.queue.setCheckpoint, title: T.queue.setCheckpointTitle, onclick: () => setCheckpoint(item),
      }),
      el('button', { className: 'btn small', textContent: T.queue.original, onclick: () => openOriginal(item.url) }),
      canEdit && serverIds.has(item.id) && el('button', {
        className: 'btn small danger', textContent: T.queue.remove, title: T.queue.removeTitle, onclick: () => remove(item),
      })));
}

let resync = false;
function setCheckpoint(item) {
  const isCurrent = item.id === current?.id;
  // Si el enlace es anterior a lo que guarda la sala, ella lo carga para todos y la lista se recarga
  resync = isCurrent && !serverIds.has(item.id);
  browseFrom = null; older = [];
  send({
    type: 'checkpoint', itemId: item.id, sentAt: item.sentAt,
    playing: isCurrent ? playing : true, time: isCurrent ? (player?.now?.() ?? time) : 0,
  });
}

function remove(item) {
  if (!confirm(T.queue.confirmRemove)) return;
  const n = items.indexOf(item);
  send({ type: 'remove', itemId: item.id });
  items = items.filter(i => i.id !== item.id);
  serverItems = serverItems.filter(i => i.id !== item.id);
  serverIds.delete(item.id);
  if (item.id === current?.id) {
    const next = items[n] || items.at(-1);
    if (next) return choose(next.id);
  }
  drawn = ''; drawQueue();
}

function choose(id) {
  if (!isAdmin()) return;
  playing = true; setTime(0); quiet(); pending = null;
  show(id);
  sendState();
}
const move = d => {
  const n = items.findIndex(i => i.id === current?.id) + d;
  if (items[n]) choose(items[n].id);
};
$('prev').onclick = () => move(-1);
$('next').onclick = () => move(1);
$('refresh').onclick = () => send({ type: 'update' });
$('back').onclick = () => {
  browseFrom = null; older = []; items = serverItems; $('date').value = '';
  if (items.length) choose(items[startIndex()].id);
};
$('date').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); goToDate(); } };
async function goToDate() {
  if (!$('date').value) return;
  const from = new Date($('date').value + 'T00:00');
  const firstStored = serverItems[0];
  // Antes de lo que guarda la sala: se carga desde Discord solo para el admin, sin guardarlo ni sincronizarlo
  if (firstStored && from < new Date(firstStored.sentAt)) {
    try {
      const r = await api(`/history?from=${encodeURIComponent(from.toISOString())}&until=${firstStored.msgId}`);
      if (r.ok) { older = (await r.json()).items; items = [...older, ...serverItems]; drawn = ''; }
    } catch { return toast(T.login.errors.noServer); }
  }
  const n = items.findIndex(i => new Date(i.sentAt) >= from);
  if (n < 0) return toast(T.queue.noDate);
  if (day(items[n].sentAt) !== day(from)) toast(T.queue.nextDay(day(items[n].sentAt)));
  browseFrom = n;
  choose(items[n].id);
}

async function show(id) {
  const item = items.find(i => i.id === id);
  if (!item) return;
  const mine = ++renderId;
  current = item;
  store.set('last_item', item.id);
  player?.destroy?.();
  player = null;
  teardown?.(); teardown = null;
  $('unmute').hidden = true;
  drawQueue();
  const box = el('div', { className: item.platform });
  $('player').replaceChildren(box);

  let meta = {};
  if (item.platform !== 'instagram') {
    // `u` solo lo usa el Worker en modo degradado (no tiene la lista de enlaces); la sala lo ignora
    try { const r = await api('/meta?id=' + encodeURIComponent(id) + '&u=' + encodeURIComponent(item.url)); if (r.ok) meta = await r.json(); } catch {}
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

function fitToStage(box, inner, natW, natH, { min = 0.5, max = 2.5, fixed = false } = {}) {
  const stage = $('stage');
  inner.style.width = natW + 'px';
  inner.style.transformOrigin = '0 0';
  const refit = () => {
    const ih = natH();
    if (fixed) inner.style.height = ih + 'px';
    const s = Math.max(min, Math.min(stage.clientWidth / natW, stage.clientHeight / ih, max));
    inner.style.transform = `scale(${s})`;
    box.style.width = natW * s + 'px';
    box.style.height = ih * s + 'px';
  };
  const ro = new ResizeObserver(refit);
  ro.observe(stage);
  ro.observe(inner);
  refit();
  return { refit, stop: () => ro.disconnect() };
}

function offerSound(enable) {
  $('unmute').hidden = false;
  $('unmute').onclick = () => { enable(); $('unmute').hidden = true; };
}
const muteFallback = (started, silence, restore, delay = 2000) => setTimeout(() => {
  if (!playing || started()) return;
  quiet();
  silence();
  offerSound(restore);
}, delay);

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
    let ready = false, started = false, poll, fallback, base;
    const yt = new YT.Player(target, {
      videoId: id, width: '100%', height: '100%', playerVars: { autoplay: 1, playsinline: 1, rel: 0 },
      events: {
        onReady: () => {
          ready = true;
          yt.unMute(); player.volume(level);
          player.apply(playing, expected());
          poll = setInterval(() => tick(yt.getCurrentTime()), 1000);
          fallback = muteFallback(() => started, () => { yt.mute(); yt.playVideo(); }, () => yt.unMute());
        },
        onError: () => { box.replaceChildren(blocked(item, T.player.youtubeBlocked)); },
        onStateChange: e => {
          if (e.data === 0) { restarted(); yt.seekTo(0, true); yt.playVideo(); return; }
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
      now: () => ready ? yt.getCurrentTime() : null,
      volume(l) {
        if (!ready) return;
        if (l < 1) { base ??= yt.getVolume(); yt.setVolume(Math.round(base * l)); }
        else if (base != null) { yt.setVolume(base); base = null; }
      },
      destroy() { clearInterval(poll); clearTimeout(fallback); yt.destroy(); },
    };
  },

  tiktok(box, id) {
    const f = frame(`https://www.tiktok.com/player/v1/${id}?autoplay=1&loop=1&description=0&rel=0`);
    box.append(f);
    let ready = false, started = false, last = 0, fallback, wantSound = true, retries = 0;
    const post = (type, value) => f.contentWindow?.postMessage({ type, value, 'x-tiktok-player': true }, 'https://www.tiktok.com');
    const onMsg = e => {
      if (e.source !== f.contentWindow || !e.data?.['x-tiktok-player']) return;
      const { type, value } = e.data;
      if (type === 'onPlayerReady') {
        ready = true;
        post('unMute');
        player.apply(playing, expected());
        fallback = muteFallback(() => started,
          () => { wantSound = false; post('mute'); post('play'); },
          () => { wantSound = true; post('unMute'); }, 5000);
      }
      if (type === 'onMute' && value && wantSound && retries++ < 5) post('unMute');
      if (type === 'onCurrentTime') { last = value.currentTime; tick(last); }
      if (type === 'onStateChange') {
        if (value === 0) { restarted(); post('seekTo', 0); post('play'); return; }
        if (value === 1) { started = true; if (wantSound) post('unMute'); }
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
      now: () => ready ? last : null,
      destroy() { clearTimeout(fallback); removeEventListener('message', onMsg); },
    };
  },

  instagram(box, id, item) {
    box.classList.add('fit');
    const f = frame(`https://www.instagram.com/${item.kind}/${id}/embed/captioned/`);
    const inner = el('div', {}, f);
    box.append(inner);
    let h = 900;
    const fit = fitToStage(box, inner, 540, () => h, { min: 0.4, fixed: true });
    const onMsg = e => {
      if (e.source !== f.contentWindow) return;
      try {
        const d = JSON.parse(e.data), n = Number(d?.details?.height);
        if (d?.type === 'MEASURE' && n > 100) { h = n; fit.refit(); }
      } catch {}
    };
    addEventListener('message', onMsg);
    teardown = () => { fit.stop(); removeEventListener('message', onMsg); };
  },

  twitter(box, id, item, mine, meta) {
    const official = () => { if (mine === renderId) { player?.destroy?.(); player = null; box.replaceChildren(); return officialTweet(box, id, mine); } };
    return meta.tweet ? ownTweet(box, meta, item, official) : officialTweet(box, id, mine);
  },
};

async function officialTweet(box, id, mine) {
  try {
    await twitterApi();
    if (mine !== renderId) return;
    box.className = 'twitter fit';
    const inner = el('div');
    box.append(inner);
    const fit = fitToStage(box, inner, 550, () => inner.offsetHeight || 400, { min: 0.75 });
    teardown = fit.stop;
    const node = await window.twttr.widgets.createTweet(id, inner, { theme: 'dark', conversation: 'none', dnt: true, lang: 'es', width: 550 });
    if (!node) box.append(T.player.tweetNoEmbed);
  } catch {
    box.append(T.player.tweetNoLoad);
  }
}

const splitAuthor = a => {
  const m = /^(.*?)[\s(·-]*(@\w+)\)?\s*$/.exec(a || '');
  return m && m[1].trim() ? [m[1].trim(), m[2]] : [a || '', ''];
};
let hlsReady;
const hlsApi = () => hlsReady ||= new Promise((res, rej) => document.head.append(el('script', {
  src: 'https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.17/hls.min.js',
  onload: () => res(window.Hls), onerror: () => { hlsReady = null; rej(); },
})));
function attachVideo(video, src, fail) {
  if (!src) return fail('sin url');
  if (!/\.m3u8/i.test(src) || video.canPlayType('application/vnd.apple.mpegurl')) { video.src = src; return; }
  hlsApi().then(Hls => {
    if (!Hls.isSupported()) throw 0;
    video.hls = new Hls();
    video.hls.loadSource(src);
    video.hls.attachMedia(video);
    video.hls.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) fail(); });
  }).catch(fail);
}

function ownTweet(box, meta, item, fallback) {
  const videos = [];
  let failed = false;
  const fail = (src, err) => {
    if (failed) return;
    failed = true;
    console.warn('No se puede reproducir el vídeo de X', src, err);
    fallback();
  };
  const build = (t, kind) => {
    const [name, handle] = splitAuthor(t.author);
    const node = el('article', { className: `tweet ${kind}` },
      t.author && el('header', { className: 'author' }, el('strong', { textContent: name }), handle && el('span', { className: 'soft', textContent: handle })),
      t.text && el('p', { className: 'text', textContent: t.text }));
    if (t.sensitive) node.append(blocked(item, T.player.tweetSensitive));
    else if (t.photos.length || t.videos.length) {
      const media = el('div', { className: 'media' });
      media.dataset.n = t.photos.length + t.videos.length;
      for (const src of t.photos) media.append(el('img', { src, alt: T.player.tweetImage, referrerPolicy: 'no-referrer' }));
      for (const v of t.videos) {
        const video = el('video', { poster: v.poster || '', controls: true, loop: true, playsInline: true, preload: 'metadata', muted: !!v.gif });
        const srcs = [v.url, ...(v.alt || [])].filter(Boolean);
        let n = 0;
        const load = () => {
          const mine = n;
          const bad = err => {
            if (mine !== n) return;
            video.hls?.destroy(); video.hls = null;
            if (++n < srcs.length) load(); else fail(srcs[0], err);
          };
          video.onerror = () => bad(video.error?.code);
          attachVideo(video, srcs[n], bad);
        };
        load();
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

  const v = (videos.find(x => x.main) || videos[0])?.video;
  if (!v) return;
  let base;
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
    now: () => v.currentTime,
    volume(l) {
      for (const x of videos) {
        x.base ??= x.video.volume;
        x.video.volume = x.base * l;
        if (l >= 1) x.base = undefined;
      }
    },
    destroy() {
      for (const x of videos) {
        x.video.onerror = null;
        x.video.pause();
        x.video.hls?.destroy();
        x.video.removeAttribute('src');
        x.video.load();
      }
    },
  };
  v.onplay = () => localChange(true, v.currentTime);
  v.onpause = () => { if (!v.ended && v.isConnected) localChange(false, v.currentTime); };
  v.ontimeupdate = () => tick(v.currentTime);
  v.oncanplay = () => { if (playing && v.paused) start(); };
  player.volume(level);
  player.apply(playing, expected());
}