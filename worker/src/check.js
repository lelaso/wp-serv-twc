import { classify } from './links.js';

export async function tweet(id, env) {
  const api = env.FX_API || 'https://api.fxtwitter.com';
  const r = await fetch(`${api}/status/${id}`, { headers: { 'User-Agent': 'watchparty/2.0' } });
  return r.json();
}

// 'ok', 'broken' o 'unknown'. Ante la duda, 'unknown': nunca se borra.
export async function check(item, env) {
  try {
    let link = item;
    if (link.platform === 'twitter') {
      const { code } = await tweet(link.mediaId, env);
      return code === 200 ? 'ok' : code === 404 ? 'broken' : 'unknown';
    }
    if (link.platform === 'instagram') return 'unknown'; // exige iniciar sesión
    if (!link.mediaId) {
      const r = await fetch(link.url, { redirect: 'follow' });
      link = classify(r.url);
      if (!link?.mediaId) return 'unknown';
    }
    if (link.url.includes('/photo/')) return 'unknown';
    const endpoint = link.platform === 'youtube'
      ? env.YT_OEMBED || 'https://www.youtube.com/oembed?format=json&url='
      : env.TT_OEMBED || 'https://www.tiktok.com/oembed?url=';
    const r = await fetch(endpoint + encodeURIComponent(link.url));
    if (r.ok) return 'ok';
    return r.status === 404 || r.status === 400 ? 'broken' : 'unknown';
  } catch { return 'unknown'; }
}
