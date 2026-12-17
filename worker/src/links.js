const URL_RE = /https?:\/\/[^\s<>|]+/g;
const host = (h, d) => h === d || h.endsWith('.' + d);

export function classify(raw) {
  let u;
  try { u = new URL(raw.replace(/[)\].,!?]+$/, '')); } catch { return null; }
  const h = u.hostname.toLowerCase(), p = u.pathname;
  let m;
  if (host(h, 'youtu.be') || host(h, 'youtube.com')) {
    const id = host(h, 'youtu.be') ? p.slice(1).split('/')[0]
      : u.searchParams.get('v') || (m = p.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)) && m[1];
    return /^[\w-]{11}$/.test(id || '') ? { platform: 'youtube', mediaId: id, url: u.href } : null;
  }
  if (host(h, 'tiktok.com')) {
    if ((m = p.match(/\/(?:video|photo)\/(\d+)/))) return { platform: 'tiktok', mediaId: m[1], url: u.href };
    // enlaces cortos (vm./vt./t/): se resuelven en el servidor
    if (/^v[mt]\./.test(h) || p.startsWith('/t/')) return { platform: 'tiktok', mediaId: null, url: u.href };
    return null;
  }
  if (host(h, 'instagram.com')) {
    m = p.match(/\/(p|reel|reels|tv)\/([\w-]+)/);
    return m ? { platform: 'instagram', mediaId: m[2], kind: m[1] === 'reels' ? 'reel' : m[1], url: u.href } : null;
  }
  // incluye los dominios "arregladores" habituales en Discord
  if (['x.com', 'twitter.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com'].some(d => host(h, d))) {
    m = p.match(/\/status\/(\d+)/);
    return m ? { platform: 'twitter', mediaId: m[1], url: 'https://x.com/i/status/' + m[1] } : null;
  }
  return null;
}

export function extractItems(messages) {
  const items = [];
  for (const msg of messages) {
    const content = msg.content || '';
    const text = content.replace(/(<|\|\|)?https?:\/\/[^\s<>|]+(>|\|\|)?/g, '').trim();
    (content.match(URL_RE) || []).forEach((raw, i) => {
      const link = classify(raw);
      if (!link) return;
      const embed = (msg.embeds || []).find(e => e.url && classify(e.url)?.mediaId === link.mediaId);
      items.push({
        ...link,
        id: `${msg.id}-${i}`,
        msgId: msg.id,
        sender: msg.author?.global_name || msg.author?.username || '?',
        sentAt: msg.timestamp,
        message: text,
        caption: [embed?.title, embed?.description].filter(Boolean).join('\n'),
      });
    });
  }
  return items;
}
