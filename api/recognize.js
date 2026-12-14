const STATIONS = new Map([
  ['cnr-music', { cnr: '音乐之声' }],
  ['cnr-golden', { cnr: '经典音乐广播' }],
  ['beijing-music', { hls: 'https://brtv-radiolive.rbc.cn/alive/fm974.m3u8' }],
  ['cbs-music', { hls: 'https://m-aac.cbs.co.kr/cbs939/_definst_/cbs939.stream/playlist.m3u8' }],
  ['shonan', { stream: 'https://shonanbeachfm.out.airtime.pro/shonanbeachfm_a' }],
  ['ottava', { stream: 'https://ottava2.out.airtime.pro/ottava2_a' }],
  ['ashiya', { stream: 'https://s3.radio.co/sc8d895604/listen', aac: true }],
]);

const MAX_SAMPLE_BYTES = 750_000;
const pending = new Map();

export const config = { maxDuration: 45 };

async function fetchStream(url, signal) {
  const response = await fetch(url, { redirect: 'manual', signal });
  if (!response.ok) {
    void response.body?.cancel();
    throw new Error('Stream unavailable');
  }
  return response;
}

async function readBytes(response, limit, truncate = false) {
  if (!response.body) throw new Error('Empty stream');
  const reader = response.body.getReader();
  const buffer = Buffer.alloc(limit);
  let offset = 0;
  try {
    while (offset < limit) {
      const { value, done } = await reader.read();
      if (done) return buffer.subarray(0, offset);
      if (!truncate && value.length > limit - offset) throw new Error('Sample too large');
      const chunk = value.subarray(0, limit - offset);
      buffer.set(chunk, offset);
      offset += chunk.length;
    }
    if (!truncate && !(await reader.read()).done) throw new Error('Sample too large');
    return buffer;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

async function cnrPlaylist(name, signal) {
  const url = new URL('https://radio.baipon.com/api/live');
  url.search = new URLSearchParams({ name, type: 'hls' });
  const response = await fetch(url, { redirect: 'manual', signal });
  void response.body?.cancel();
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) throw new Error('CNR playlist unavailable');

  const playlist = new URL(location);
  if (playlist.protocol !== 'https:' || !playlist.hostname.endsWith('.radio.cn') ||
      playlist.port || playlist.username || playlist.password) {
    throw new Error('Unexpected CNR playlist');
  }
  return playlist;
}

function sameOriginUrl(path, playlist) {
  const url = new URL(path, playlist);
  if (url.origin !== playlist.origin || url.username || url.password) {
    throw new Error('Unexpected playlist URL');
  }
  return url;
}

async function hlsSample(playlist, signal) {
  for (let depth = 0; depth < 3; depth++) {
    const response = await fetchStream(playlist, signal);
    const manifest = (await readBytes(response, 128_000)).toString('utf8').trim();
    if (!manifest.startsWith('#EXTM3U') ||
        /#EXT-X-(?:MAP|KEY|BYTERANGE|DISCONTINUITY):?/m.test(manifest)) {
      throw new Error('Unsupported playlist');
    }

    const variant = manifest.match(/^#EXT-X-STREAM-INF:[^\r\n]+\r?\n([^#\r\n]+)/m)?.[1];
    if (variant) {
      playlist = sameOriginUrl(variant, playlist);
      continue;
    }

    const segments = [...manifest.matchAll(/^#EXTINF:([\d.]+),[^\r\n]*\r?\n([^#\r\n]+)/gm)];
    const sample = [];
    let seconds = 0;
    for (const [, duration, segment] of segments.reverse()) {
      if (seconds >= 7 || seconds + Number(duration) > 15) break;
      sample.unshift(sameOriginUrl(segment, playlist));
      seconds += Number(duration);
    }
    if (seconds < 4) throw new Error('Playlist sample too short');

    const extension = sample[0].pathname.match(/\.(ts|aac|mp3)$/i)?.[1].toLowerCase();
    if (!extension) throw new Error('Unsupported audio segment');
    const chunks = await Promise.all(sample.map(async url =>
      readBytes(await fetchStream(url, signal), Math.floor(MAX_SAMPLE_BYTES / sample.length))
    ));
    return new File(chunks, `live.${extension}`);
  }
  throw new Error('Too many nested playlists');
}

async function audioSample(station, signal) {
  if (station.cnr) return hlsSample(await cnrPlaylist(station.cnr, signal), signal);
  if (station.hls) return hlsSample(new URL(station.hls), signal);

  const response = await fetchStream(station.stream, signal);
  const kbps = Number(response.headers.get('icy-br')?.split(',')[0]);
  const bitrate = kbps >= 32 && kbps <= 320 ? kbps : 128;
  const bytes = await readBytes(response, bitrate * 1000 * 7 / 8, true);
  return new File([bytes], station.aac ? 'live.aac' : 'live.mp3');
}

async function recognize(station, token) {
  const sample = await audioSample(station, AbortSignal.timeout(18_000));
  const body = new FormData();
  body.set('api_token', token);
  body.set('file', sample);

  const response = await fetch('https://api.audd.io/', {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Recognition unavailable');
  const data = await response.json();
  if (data.status !== 'success') throw new Error('Recognition failed');

  const { artist, title } = data.result || {};
  if (typeof title !== 'string' || !title.trim()) return null;
  return [artist, title].filter(part => typeof part === 'string' && part.trim())
    .map(part => part.trim()).join(' — ').slice(0, 240);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  }

  const key = new URL(req.url, 'https://radio.baipon.com').searchParams.get('station');
  const station = STATIONS.get(key);
  if (!station) return res.status(404).json({ track: null });

  const token = process.env.AUDD_API_TOKEN?.trim();
  if (!token) {
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60');
    return res.status(200).json({ track: null, enabled: false });
  }

  // 同一电台在一个缓存周期内共用识别结果，包括未匹配的结果。
  let entry = pending.get(key);
  if (!entry || Date.now() >= entry.expiresAt) {
    entry = { result: recognize(station, token).catch(() => null), expiresAt: Infinity };
    pending.set(key, entry);
    entry.result.then(() => { entry.expiresAt = Date.now() + 45_000; });
  }

  const track = await entry.result;
  const remaining = Math.max(0, Math.floor((entry.expiresAt - Date.now()) / 1000));
  res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${remaining}`);
  return res.status(200).json({ track, enabled: true });
}
