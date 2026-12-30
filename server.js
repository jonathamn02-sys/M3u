// Addon IPTV (Xtream + M3U) para Nuvio/Stremio, sem dependências
const http = require('http');
const dns = require('dns').promises;

const PORT = process.env.PORT || 7000;
const TTL = 6 * 3600e3;      // lista em cache por 6h
const PAGE = 100;
const MAX_BYTES = 80e6;      // limite para o plano grátis (512 MB de RAM)
const cache = new Map();     // no máximo 4 listas na memória

// ---------- rede ----------
async function safeUrl(u) {
  const url = new URL(u);
  if (!/^https?:$/.test(url.protocol)) throw new Error('URL inválida');
  const { address } = await dns.lookup(url.hostname);
  if (/^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::|f[cd]|fe80)/i.test(address)) throw new Error('Endereço bloqueado');
  return url.href;
}
async function getText(u) {
  const r = await fetch(await safeUrl(u), { headers: { 'User-Agent': 'VLC/3.0.20' }, signal: AbortSignal.timeout(45000) });
  if (!r.ok) throw new Error('Servidor respondeu ' + r.status);
  const parts = []; let size = 0;
  for await (const c of r.body) {
    size += c.length;
    if (size > MAX_BYTES) throw new Error('Lista grande demais');
    parts.push(c);
  }
  return Buffer.concat(parts).toString('utf8');
}
const getJson = async u => JSON.parse(await getText(u));

// ---------- nomes ----------
const plain = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const yearOf = s => {
  const m = String(s).match(/[([]\s*((?:19|20)\d\d)\s*[)\]]/) || String(s).match(/[-|]\s*((?:19|20)\d\d)\s*$/) || String(s).match(/\s((?:19|20)\d\d)\s*$/);
  return m && +m[1] <= new Date().getFullYear() + 1 ? m[1] : '';
};
const TAGS = /(?<=.)\s+(4k|uhd|fhd|hd|sd|h ?265|hevc|hdr|dublado|legendado|dub|leg|dual audio)$/;
const key = s => {
  let k = plain(s).replace(/\[[^\]]*\]|\((?:(?:19|20)\d\d|[^)]*(?:dub|leg|4k|hd)[^)]*)\)/g, ' ')
    .replace(/&/g, ' e ').replace(/[^a-z0-9]+/g, ' ').trim();
  for (let old; old !== k;) { old = k; k = k.replace(TAGS, '').replace(/(?<=.)\s+(19|20)\d\d$/, ''); }
  return k;
};
const tvName = s => String(s).replace(/\[[^\]]*\]|\([^)]*\)|\b(4K|UHD|FHD|HD|SD|H\.?265|HEVC)\b|[²³¹]/gi, ' ').replace(/\s+/g, ' ').trim();

// ---------- carga das listas ----------
function empty() { return { movie: new Map(), series: new Map(), tv: new Map() }; }
function add(db, type, item) {
  const k = type === 'tv' ? key(tvName(item.name)) || plain(item.name) : key(item.name) + '|' + (item.year || '');
  let e = db[type].get(k);
  if (!e) {
    e = { id: `iptv:${type}:${encodeURIComponent(k)}`, k: key(item.name), name: type === 'tv' ? tvName(item.name) || item.name : item.name,
      year: item.year, logo: item.logo, group: item.group || 'Outros', sources: [], episodes: [] };
    db[type].set(k, e);
  }
  return e;
}

async function loadXtream(c) {
  const host = c.host.replace(/\/+$/, '');
  const auth = `username=${encodeURIComponent(c.user)}&password=${encodeURIComponent(c.pass)}`;
  const api = a => getJson(`${host}/player_api.php?${auth}&action=${a}`);
  const path = `${encodeURIComponent(c.user)}/${encodeURIComponent(c.pass)}`;
  const db = empty();
  db.xt = { host, path, api };
  // uma de cada vez: muitos provedores limitam conexões simultâneas
  for (const [type, list, cats] of [['movie', 'get_vod_streams', 'get_vod_categories'], ['series', 'get_series', 'get_series_categories'], ['tv', 'get_live_streams', 'get_live_categories']]) {
    const names = new Map((await api(cats)).map(x => [String(x.category_id), x.category_name]));
    for (const s of await api(list)) {
      if (!s.name) continue;
      const e = add(db, type, { name: s.name, year: type === 'tv' ? undefined : String(s.year || yearOf(s.name) || yearOf(s.releaseDate) || ''),
        logo: s.stream_icon || s.cover, group: names.get(String(s.category_id)) });
      if (s.tmdb || s.tmdb_id) e.tmdb = String(s.tmdb || s.tmdb_id);
      if (type === 'movie') e.sources.push({ label: s.name, url: `${host}/movie/${path}/${s.stream_id}.${s.container_extension || 'mp4'}` });
      if (type === 'series') e.sources.push({ label: s.name, seriesId: s.series_id });
      if (type === 'tv') for (const ext of ['m3u8', 'ts']) e.sources.push({ label: `${s.name} (${ext})`, url: `${host}/live/${path}/${s.stream_id}.${ext}` });
    }
  }
  return db;
}

function parseM3U(text) {
  const db = empty(); let info;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF')) {
      const attr = n => (line.match(new RegExp(n + '="([^"]*)"')) || [])[1];
      const name = line.replace(/^#EXTINF:(?:[^",]|"[^"]*")*,/, '').trim();
      info = { name: name || attr('tvg-name'), logo: attr('tvg-logo'), group: attr('group-title') };
    } else if (info && info.name && /^https?:/i.test(line)) {
      const ep = info.name.match(/^(.*?)[\s._-]*\bS(\d{1,2})\s*E(\d{1,4})\b/i);
      const type = ep ? 'series' : /\/movie\/|\.(mp4|mkv|avi)(\?|$)/i.test(line) ? 'movie' : 'tv';
      const name = ep ? ep[1].trim() : info.name;
      const e = add(db, type, { ...info, name, year: type === 'tv' ? undefined : yearOf(name) || '' });
      const src = { label: info.name, url: line };
      if (ep) e.episodes.push({ season: +ep[2], episode: +ep[3], ...src });
      else e.sources.push(src);
      info = null;
    }
  }
  return db;
}

function load(l) {
  const id = JSON.stringify(l);
  let hit = cache.get(id);
  const fetchList = () => l.url ? getText(l.url).then(parseM3U) : loadXtream(l);
  if (!hit) {
    hit = { at: Date.now(), p: fetchList() };
    cache.set(id, hit);
    hit.p.catch(() => cache.delete(id));
    while (cache.size > 4) cache.delete(cache.keys().next().value);
  } else if (Date.now() - hit.at > TTL) {
    hit.at = Date.now();
    const next = fetchList();
    next.then(() => { hit.p = next; }, e => console.error('Atualização falhou:', e.message));
  }
  return hit.p;
}
// guarda respostas já buscadas (nomes de filmes e episódios)
const memory = new Map();
function remember(k, make) {
  const hit = memory.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.p;
  const p = make();
  memory.set(k, { at: Date.now(), p });
  p.catch(() => memory.delete(k));
  if (memory.size > 500) memory.delete(memory.keys().next().value);
  return p;
}
// uma lista com erro não derruba as outras
async function loadAll(c) {
  const r = await Promise.allSettled(c.lists.map(load));
  r.filter(x => x.status === 'rejected').forEach(x => console.error('Lista falhou:', x.reason.message));
  return r.map((x, i) => x.value && { db: x.value, n: i + 1 }).filter(Boolean);
}

// ---------- busca ----------
async function lookup(c, type, imdb) {
  if (c.tmdb) {
    const r = await getJson(`https://api.themoviedb.org/3/find/${imdb}?api_key=${encodeURIComponent(c.tmdb)}&external_source=imdb_id&language=pt-BR`).catch(() => null);
    const m = r && (type === 'movie' ? r.movie_results : r.tv_results)?.[0];
    if (m) return { tmdb: String(m.id), names: [m.title, m.name, m.original_title, m.original_name].filter(Boolean), year: (m.release_date || m.first_air_date || '').slice(0, 4) };
  }
  const { meta } = await getJson(`https://v3-cinemeta.strem.io/meta/${type}/${imdb}.json`);
  return { names: [meta.name], year: String(meta.year || meta.releaseInfo || '').slice(0, 4) };
}
async function find(dbs, c, type, id) {
  const all = dbs.flatMap(({ db, n }) => [...db[type].values()].map(e => ({ ...e, db, n })));
  if (id.startsWith('iptv:')) return all.filter(e => e.id === id);
  const info = await remember(`id:${type}:${id}:${c.tmdb || ''}`, () => lookup(c, type, id));
  const keys = new Set(info.names.map(key).filter(Boolean));
  return all.filter(e => {
    if (info.tmdb && e.tmdb && e.tmdb !== '0') return e.tmdb === info.tmdb; // o ID decide
    if (!keys.has(e.k)) return false;
    if (e.year && info.year) return Math.abs(e.year - info.year) <= (type === 'movie' ? 1 : 0);
    return !c.strict; // sem ano para conferir: só entra no modo flexível
  });
}
async function episodesOf(e) {
  const out = [...e.episodes];
  for (const s of e.sources.filter(s => s.seriesId).slice(0, 4)) {
    const data = await remember(`ep:${e.db.xt.host}:${e.db.xt.path}:${s.seriesId}`, () => e.db.xt.api('get_series_info&series_id=' + encodeURIComponent(s.seriesId)));
    for (const [season, list] of Object.entries(data.episodes || {}))
      for (const x of list) out.push({ season: +(x.season || season), episode: +x.episode_num, label: s.label,
        url: `${e.db.xt.host}/series/${e.db.xt.path}/${x.id}.${x.container_extension || 'mp4'}` });
  }
  return out;
}

// ---------- outros addons ----------
async function external(c, type, id) {
  if (!id.startsWith('tt')) return [];
  const r = await Promise.allSettled(c.addons.map(async u => {
    const base = u.replace(/^stremio:/, 'https:').replace(/\/manifest\.json.*$/, '').replace(/\/+$/, '');
    const url = await safeUrl(`${base}/stream/${type}/${id}.json`);
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return (await res.json()).streams || [];
  }));
  return r.flatMap(x => x.value || []);
}

// ---------- recursos ----------
const preview = (type, e) => ({ id: e.id, type, name: e.name, poster: e.logo || undefined, posterShape: type === 'tv' ? 'square' : 'poster' });
const quality = s => /4k|uhd|2160/i.test(s) ? '4K' : /fhd|1080/i.test(s) ? '1080p' : /\bhd\b|720/i.test(s) ? '720p' : '';
const stream = n => s => ({ name: `IPTV ${n} ${quality(s.label)}`.trim(), title: s.label + (/\[l\]|\bleg/i.test(s.label) ? '\nLegendado' : /dublado|\bdub\b/i.test(s.label) ? '\nDublado' : ''), url: s.url, behaviorHints: { notWebReady: true } });
const TITLES = { movie: 'Filmes IPTV', series: 'Séries IPTV', tv: 'TV ao vivo' };
const unique = list => [...new Map(list.map(e => [e.id, e])).values()];

async function manifest(c) {
  const dbs = await loadAll(c);
  if (c.lists.length && !dbs.length) throw new Error('Nenhuma lista respondeu');
  const items = t => dbs.flatMap(d => [...d.db[t].values()]);
  return { id: 'br.iptv.pessoal', version: '2.0.0', name: 'Minha IPTV', description: 'Minhas listas e addons num só',
    resources: ['catalog', 'meta', 'stream'], types: ['movie', 'series', 'tv'], idPrefixes: ['tt', 'iptv:'],
    catalogs: Object.keys(TITLES).filter(t => items(t).length).map(type => ({ type, id: 'iptv-' + type, name: TITLES[type],
      extra: [{ name: 'genre', options: [...new Set(items(type).map(e => e.group))].slice(0, 300) }, { name: 'search' }, { name: 'skip' }] })),
    behaviorHints: { configurable: true } };
}

async function resource(c, kind, type, id, extra) {
  if (!TITLES[type]) return {};
  const dbs = await loadAll(c);
  if (kind === 'catalog') {
    let list = dbs.flatMap(d => [...d.db[type].values()]);
    const q = plain(extra.get('search'));
    if (extra.get('genre')) list = list.filter(e => e.group === extra.get('genre'));
    if (q) list = list.filter(e => plain(e.name).includes(q));
    const skip = Number(extra.get('skip')) || 0;
    return { metas: unique(list).slice(skip, skip + PAGE).map(e => preview(type, e)) };
  }
  if (kind === 'meta') {
    if (!id.startsWith('iptv:')) return { meta: null };
    const found = await find(dbs, c, type, id);
    const e = found[0];
    if (!e) return { meta: null };
    const meta = { ...preview(type, e), background: e.logo, description: e.group, releaseInfo: e.year || undefined };
    if (type === 'series') {
      const eps = (await Promise.all(found.map(episodesOf))).flat();
      meta.videos = [...new Map(eps.map(x => [`${x.season}:${x.episode}`, x])).values()]
        .sort((a, b) => a.season - b.season || a.episode - b.episode)
        .map(x => ({ id: `${e.id}:${x.season}:${x.episode}`, title: `Episódio ${x.episode}`, season: x.season, episode: x.episode }));
    }
    return { meta };
  }
  let base = id, season, episode;
  if (type === 'series') { const p = id.split(':'); episode = +p.pop(); season = +p.pop(); base = p.join(':'); }
  const own = find(dbs, c, type, base).then(async found => (await Promise.all(found.map(async e =>
    (type === 'series' ? (await episodesOf(e)).filter(x => x.season === season && x.episode === episode) : e.sources).map(stream(e.n))))).flat())
    .catch(err => (console.error('Busca falhou:', err.message), []));
  const [a, b] = await Promise.all([own, external(c, type, id)]);
  return { streams: [...a, ...b] };
}

// ---------- página de configuração ----------
const HTML = require('fs').readFileSync(__dirname + '/pagina.html', 'utf8');

// ---------- servidor ----------
http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  try {
    const parts = req.url.split('?')[0].split('/').filter(Boolean);
    if (!parts.length || parts.at(-1) === 'configure') return send(200, HTML, 'text/html');
    const cfg = parts.shift();
    const c = JSON.parse(Buffer.from(cfg, 'base64url').toString('utf8'));
    c.lists = (c.lists || []).slice(0, 4); c.addons = (c.addons || []).slice(0, 8);
    if (parts[0] === 'manifest.json') return send(200, await manifest(c));
    const [kind, type] = parts;
    const rest = parts.slice(2).join('/').replace(/\.json$/, '').split('/');
    if (!['catalog', 'meta', 'stream'].includes(kind)) return send(404, {});
    send(200, await resource(c, kind, type, decodeId(rest[0]), new URLSearchParams(rest[1] || '')));
  } catch (e) {
    console.error('Erro:', e.message); // nunca registra o link (tem a senha)
    send(500, { error: e.message });
  }
}).listen(PORT, () => console.log('Addon na porta ' + PORT));

// o ID próprio guarda o nome codificado: decodifica só os ':' que o app codificou
function decodeId(s) {
  if (/^iptv%3A/i.test(s)) return decodeURIComponent(s);
  return s.replace(/%3A/gi, ':');
}
