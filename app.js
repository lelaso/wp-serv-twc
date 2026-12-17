const $ = id => document.getElementById(id);
const store = {
  get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const NAMES = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', twitter: 'X' };

let token = store.get('token'), uid = store.get('uid'), userToken = '';
// identifica esta pestaña para que pueda reconectar sin chocar consigo misma
const sid = (() => {
  try { return sessionStorage.sid ||= crypto.randomUUID(); } catch { return crypto.randomUUID(); }
})();
let items = [], current = null, ws = null, player = null, renderId = 0, timer = null;
let room = { users: [], admin: null, checkpoint: null }, lastState;
let playing = true, time = 0, pending = null;
let browseFrom = null; // índice elegido por fecha, anterior al checkpoint
let quietUntil = 0;

const api = (path, opts = {}) => fetch(window.API_URL + path, {
  ...opts, headers: { Authorization: 'Bearer ' + (userToken || token), 'Content-Type': 'application/json' },
});
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter(Boolean));
  return n;
};
const isAdmin = () => room.admin === uid;
const send = msg => { if (ws?.readyState === 1) ws.send(JSON.stringify(msg)); };
const day = d => new Date(d).toLocaleDateString('es-ES');
const openOriginal = url => window.open(url, 'original', 'popup,noopener,width=480,height=800');
const blocked = (item, text) => el('div', { className: 'notice' }, el('span', { textContent: text }),
  el('button', { className: 'btn primary', textContent: 'Abrir en una ventana con mi cuenta', onclick: () => openOriginal(item.url) }));

// ---------- acceso: contraseña y después usuario ----------
$('pass').hidden = !!token;
let step = 'pass';
$('login').onsubmit = async e => {
  e.preventDefault();
  $('error').textContent = '';
  try {
    if (step === 'pass') {
      if ($('pass').value) {
        const r = await api('/login', { method: 'POST', body: JSON.stringify({ password: $('pass').value }) });
        if (!r.ok) throw new Error(r.status === 429 ? 'Demasiados intentos, espera 10 minutos.' : 'Contraseña incorrecta.');
        token = (await r.json()).token;
        store.set('token', token);
      }
      if (!await loadMembers()) return;
      $('pass').hidden = true;
      $('who').hidden = false;
      e.submitter.textContent = 'Entrar';
      step = 'who';
      return;
    }
    if (!$('who').value) throw new Error('Elige tu usuario de Discord.');
    uid = $('who').value;
    store.set('uid', uid);
    const r = await api('/join', { method: 'POST', body: JSON.stringify({ userId: uid }) });
    if (!r.ok) return logout();
    userToken = (await r.json()).token;
    connect(); // la sala solo se muestra si el servidor acepta al usuario
  } catch (err) {
    $('error').textContent = err instanceof TypeError ? 'No se puede contactar con el servidor.' : err.message;
  }
};
async function loadMembers() {
  const r = await api('/members');
  if (r.status === 401) return logout();
  if (!r.ok) throw new Error(await r.text());
  $('who').replaceChildren(
    el('option', { value: '', textContent: 'Elige tu usuario de Discord…' }),
    ...(await r.json()).map(m => el('option', {
      value: m.id, disabled: m.busy, selected: m.id === uid && !m.busy,
      textContent: `${m.name} (${m.username})${m.busy ? ' · conectado' : ''}`,
    })));
  return true;
}
function backToLogin(message) {
  userToken = '';
  $('app').hidden = true;
  $('login').hidden = false;
  $('error').textContent = message;
  loadMembers().catch(() => {});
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
  ws.onopen = () => { send({ type: 'auth', token: userToken, sid }); $('status').textContent = ''; };
  const ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25_000);
  ws.onmessage = e => {
    if (e.data === 'pong') return;
    const m = JSON.parse(e.data);
    if (m.type === 'room') { room = m; enter(); drawUsers(); drawQueue(); }
    if (m.type === 'state') {
      lastState = m.state;
      if (items.length) m.state ? applyState(m.state) : startDefault();
    }
    if (m.type === 'userAdded') toast(m.ok ? 'Usuario añadido.' : 'No se ha podido añadir (¿ya existe o falta el nombre?).');
    if (m.type === 'laugh') laugh(m);
    if (m.type === 'refresh') loadItems();
    if (m.type === 'removed') toast(m.deleted ? 'Mensaje borrado de Discord.' : 'Quitado de la cola (el mensaje sigue en Discord).');
    if (m.type === 'saved') toast(`${m.by} ha puesto el checkpoint`);
  };
  ws.onclose = e => {
    clearInterval(ping);
    if (e.code === 4001) return logout();
    if (e.code === 4002) return backToLogin('Ese usuario ya no está disponible.');
    if (e.code === 4003) return backToLogin('Ese usuario ya está conectado en otro sitio.');
    if (e.code === 4004) return backToLogin('Has entrado desde otra pestaña.');
    $('status').textContent = 'Reconectando…';
    setTimeout(connect, 2000);
  };
}
// sin estado previo en la sala, el administrador abre el primero
function startDefault() {
  if (!current && items.length && isAdmin()) choose(items[startIndex()].id);
}
const sendState = () => { if (current && isAdmin()) send({ type: 'state', itemId: current.id, playing, time }); };

$('rename').onclick = () => {
  const me = room.users.find(u => u.id === uid);
  const n = prompt('Nuevo mote (vacío para usar tu nombre del servidor)', me?.name || '');
  if (n !== null) send({ type: 'nick', name: n });
};
$('adduser').onclick = () => {
  const discordId = prompt('ID de Discord del usuario (recomendado; déjalo vacío si no lo tienes)', '');
  if (discordId === null) return;
  const name = prompt('Nombre a mostrar (vacío para usar el de Discord)', '');
  if (name !== null) send({ type: 'addUser', discordId, name });
};
$('claim').onclick = () => send({ type: 'claim' });
$('add1').onclick = () => send({ type: 'add', amount: 1 });
$('add05').onclick = () => send({ type: 'add', amount: 0.5 });

function drawUsers() {
  $('adduser').hidden = !isAdmin();
  $('claim').hidden = isAdmin() || room.users.some(u => u.id === room.admin && u.online);
  if (document.activeElement?.classList.contains('score')) return;
  $('users').replaceChildren(...room.users.map(u => {
    const mine = u.id === uid;
    const score = el('input', { className: 'score', type: 'number', step: '0.5', value: u.score, readOnly: !mine, ariaLabel: `Risas de ${u.name}` });
    if (mine) score.onchange = () => { send({ type: 'score', value: Number(score.value) }); score.blur(); };
    return el('li', { className: `${mine ? 'me' : ''} ${u.online ? '' : 'off'}` },
      el('span', { className: 'name', textContent: u.name }),
      u.id === room.admin && el('span', { className: 'role', textContent: 'ADMIN' }),
      isAdmin() && !mine && u.online && el('button', {
        className: 'btn small', textContent: 'Ceder', title: `Hacer administrador a ${u.name}`,
        onclick: () => { if (confirm(`¿Ceder el control a ${u.name}?`)) send({ type: 'give', to: u.id }); },
      }),
      score);
  }));
}

// ---------- risas ----------
const LAUGHS = {
  1: { gif: 'xdddd.gif', sound: 'xdddd.mp3', verb: 'reído mucho', notes: [523, 659, 784, 1047, 1319] },
  0.5: { gif: 'xd.gif', sound: 'xd.mp3', verb: 'reído un poco', notes: [440, 554] },
};
let burst = new Map(), laughTimer; // tipo -> (usuario -> {name, count})
let audio;
const lastSound = {};
// los navegadores solo dejan sonar tras una interacción
addEventListener('pointerdown', () => { audio ||= new AudioContext(); audio.resume(); });

function beep(notes) {
  if (!audio) return;
  notes.forEach((freq, i) => {
    const at = audio.currentTime + i * 0.08;
    const osc = audio.createOscillator(), gain = audio.createGain();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.12, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.18);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + 0.2);
  });
}
// usa xd.mp3 / xdddd.mp3 si existen; si no, un sonido generado
function playLaugh(type) {
  if (Date.now() - (lastSound[type] || 0) < 400) return; // pulsaciones casi simultáneas: un solo sonido
  lastSound[type] = Date.now();
  const clip = new Audio(LAUGHS[type].sound);
  clip.volume = 0.5;
  clip.play().catch(() => beep(LAUGHS[type].notes));
}

function laugh(m) {
  const who = burst.get(m.amount) || new Map();
  const entry = who.get(m.id) || { name: m.name, count: 0 };
  entry.count++;
  who.set(m.id, entry);
  burst.set(m.amount, who);
  playLaugh(m.amount);
  drawLaughs(m.amount);
}
const list = names => names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} y ${names.at(-1)}`;
function drawLaughs(changed) {
  clearTimeout(laughTimer);
  const online = room.users.filter(u => u.online);
  for (const type of [1, 0.5]) {
    const who = burst.get(type);
    if (!who) continue;
    let row = $('laugh').querySelector(`[data-type="${type}"]`);
    if (!row) {
      const img = el('img', { alt: '', src: LAUGHS[type].gif });
      img.onerror = () => img.remove();
      row = el('div', { className: 'laughrow' }, img, el('p'));
      row.dataset.type = type;
      // "mucho" siempre arriba
      type === 1 ? $('laugh').prepend(row) : $('laugh').append(row);
    }
    const everyone = online.length > 1 && online.every(u => who.has(u.id));
    const names = [...who.values()].map(e => e.count > 1 ? `${e.name} ×${e.count}` : e.name);
    row.querySelector('p').textContent = everyone
      ? `¡Todos se han ${LAUGHS[type].verb}! ${names.join(' · ')}`
      : `${list(names)} se ${who.size > 1 ? 'han' : 'ha'} ${LAUGHS[type].verb}`;
    if (type === changed) { row.classList.remove('bump'); void row.offsetWidth; row.classList.add('bump'); }
  }
  $('laugh').classList.remove('out');
  $('laugh').hidden = false;
  $('app').classList.add('laughing');
  laughTimer = setTimeout(endLaugh, 3500);
}
function endLaugh() {
  clearTimeout(laughTimer);
  $('laugh').classList.add('out');
  $('app').classList.remove('laughing');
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
  quietUntil = Date.now() + 1500;
  if (current?.id !== s.itemId) show(s.itemId);
  else player?.apply(playing, time);
}
// solo los cambios del administrador se comparten
function localChange(isPlaying, t) {
  if (!isAdmin()) return;
  const jumped = Math.abs(t - time) > 2.5;
  time = t;
  if (Date.now() < quietUntil || (isPlaying === playing && !jumped)) return;
  playing = isPlaying;
  sendState();
}
function tick(t) {
  if (!isAdmin() || Date.now() < quietUntil) return;
  if (Math.abs(t - time) > 2.5) localChange(playing, t);
  else time = t;
}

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
    ? `${n >= start ? n - start + 1 : '–'} / ${items.length - start} / ${items.length}` : 'Sin enlaces';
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
    const platforms = [...new Set(group.map(i => NAMES[i.platform]))].join(' + ');
    const head = el('button', { className: 'head', disabled: !admin, onclick: () => choose(first.id) },
      el('strong', { textContent: `${platforms} · ${first.sender}` }),
      el('small', { textContent: day(first.sentAt) + (group.length > 1 ? ` · ${group.length} enlaces` : '') },
        marked && el('span', { className: 'badge', textContent: '⚑ CHECKPOINT' })),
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
  return el('div', { className: 'body' },
    current.message && el('p', { textContent: current.message }),
    group.length > 1 && el('div', { className: 'row' }, ...group.map((i, k) => el('button', {
      className: `btn small ${i.id === current.id ? 'sel' : ''}`, disabled: !admin,
      textContent: `${k + 1}. ${NAMES[i.platform]}`, onclick: () => choose(i.id),
    }))),
    caption && el('div', {}, el('small', { textContent: meta.creator || 'Descripción' }), el('p', { className: 'caption', textContent: caption })),
    el('div', { className: 'row' },
      el('button', { className: 'btn small', textContent: 'Comentarios', onclick: () => loadComments(current) }),
      el('a', { href: current.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Abrir original ↗' })),
    c && el('div', { className: 'comments' },
      ...c.list.map(x => el('div', {}, el('small', { textContent: `${x.author} · ${x.likes} me gusta${x.replies ? ` · ${x.replies} respuestas` : ''}` }), el('p', { textContent: x.text }))),
      c.next && el('button', { className: 'btn small', textContent: 'Más comentarios', onclick: () => loadComments(current) })),
    admin && el('div', { className: 'row' },
      el('button', {
        className: 'btn small', disabled: here, textContent: here ? '⚑ Checkpoint aquí' : '⚑ Poner checkpoint',
        onclick: () => { browseFrom = null; send({ type: 'checkpoint', itemId: current.id, sentAt: current.sentAt, playing, time }); },
      }),
      el('button', { className: 'btn small danger', textContent: 'Eliminar enlace roto', onclick: () => remove(current) })));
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
  if (!confirm('¿Eliminar este enlace? Si el mensaje no tiene otros enlaces válidos, se borrará de Discord.')) return;
  const n = items.indexOf(item);
  send({ type: 'remove', itemId: item.id });
  items = items.filter(i => i.id !== item.id);
  const next = items[n] || items.at(-1);
  if (next) choose(next.id);
}

function choose(id) {
  if (!isAdmin()) return;
  playing = true; time = 0; quietUntil = Date.now() + 1500; pending = null;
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
  if (n < 0) return toast('No hay enlaces en esa fecha ni después.');
  if (day(items[n].sentAt) !== day(from)) toast(`No hay enlaces ese día; voy al siguiente (${day(items[n].sentAt)}).`);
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
  if (!mediaId) return void box.append(blocked(item, 'No se ha podido cargar.'));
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
        // vídeo con restricción de edad o sin permiso de inserción
        onError: () => { box.replaceChildren(blocked(item, 'YouTube no permite ver este vídeo aquí (puede ser para adultos).')); },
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
    if (meta.tweet) return ownTweet(box, meta, item);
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

// tuit propio: hilo de respuestas, tuit principal y citas anidadas
function ownTweet(box, meta, item) {
  const videos = [];
  const build = (t, kind) => {
    const node = el('article', { className: `tweet ${kind}` },
      t.author && el('small', { textContent: t.author }),
      t.text && el('p', { textContent: t.text }));
    // contenido para adultos: cada uno lo abre con su propia cuenta de X
    if (t.sensitive) node.append(blocked(item, 'X marca este contenido como sensible.'));
    else if (t.photos.length || t.videos.length) {
      const media = el('div', { className: 'media' });
      for (const src of t.photos) media.append(el('img', { src, alt: 'Imagen del tuit', referrerPolicy: 'no-referrer' }));
      for (const v of t.videos) {
        const video = el('video', { src: v.url, poster: v.poster || '', controls: true, playsInline: true, preload: 'metadata' });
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
      quietUntil = Date.now() + 1500;
      if (Math.abs(v.currentTime - t) > 1.5) v.currentTime = t;
      if (p) start(); else v.pause();
    },
    destroy() { for (const x of videos) { x.video.pause(); x.video.removeAttribute('src'); x.video.load(); } },
  };
  v.onplay = () => localChange(true, v.currentTime);
  v.onpause = () => { if (!v.ended && v.isConnected) localChange(false, v.currentTime); };
  v.ontimeupdate = () => tick(v.currentTime);
  player.apply(playing, time);
}
