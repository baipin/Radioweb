const RADIO_FRANCE_STATIONS = new Map([
  ['france-inter', 1],
  ['france-musique', 4],
  ['mouv', 6],
  ['fip', 7],
]);

const ICY_STREAMS = new Map([
  ['big-b-chinese', 'https://antares.dribbcast.com/proxy/cpop?mp=/s'],
  ['big-b-korean', 'https://antares.dribbcast.com/proxy/kpop?mp=/s'],
  ['big-b-japanese', 'https://antares.dribbcast.com/proxy/jpop?mp=/s'],
  ['big-b-asian', 'https://antares.dribbcast.com/proxy/apop?mp=/s'],
]);

function trackName(title, artist) {
  if (typeof title !== 'string' || !title.trim()) return null;
  return [artist, title]
    .filter(part => typeof part === 'string' && part.trim())
    .map(part => part.trim())
    .join(' — ')
    .slice(0, 240);
}

async function getJSON(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  return response.json();
}

async function radioFranceTrack(station) {
  const data = await getJSON(`https://api.radiofrance.fr/livemeta/pull/${station}`);
  const now = Date.now() / 1000;
  const track = Object.values(data?.steps || {}).find(item =>
    item.embedType === 'song' && item.start <= now && item.end > now
  );
  if (!track) return null;
  const artist = track.highlightedArtists?.filter(name => typeof name === 'string').join(', ') ||
    track.performers || track.authors;
  return trackName(track.title, artist);
}

async function kexpTrack() {
  const data = await getJSON('https://api.kexp.org/v2/plays/?limit=1');
  const play = data?.results?.[0];
  const age = Date.now() - Date.parse(play?.airdate);
  if (play?.play_type !== 'trackplay' || !(age >= 0 && age < 12 * 60_000)) return null;
  return trackName(play.song, play.artist);
}

async function grooveSaladTrack() {
  const data = await getJSON('https://somafm.com/songs/groovesalad.json');
  const play = data?.songs?.[0];
  const age = Date.now() - Number(play?.date) * 1000;
  if (!(age >= 0 && age < 12 * 60_000)) return null;
  return trackName(play.title, play.artist);
}

async function icyTrack(url) {
  const response = await fetch(url, {
    headers: { 'Icy-MetaData': '1' },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  const interval = Number(response.headers.get('icy-metaint'));
  if (!response.ok || !Number.isInteger(interval) || interval < 1 || interval > 65_536 ||
      !response.body) {
    await response.body?.cancel();
    return null;
  }

  const reader = response.body.getReader();
  const prefix = new Uint8Array(interval + 1 + 255 * 16);
  let received = 0;
  try {
    while (received < prefix.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, prefix.length - received);
      prefix.set(chunk, received);
      received += chunk.length;
      if (received <= interval) continue;

      const end = interval + 1 + prefix[interval] * 16;
      if (received < end) continue;

      const metadata = new TextDecoder().decode(prefix.subarray(interval + 1, end)).replace(/\0+$/, '');
      const streamTitle = metadata.match(/(?:^|;)StreamTitle='(.*?)'(?:;|$)/is)?.[1]?.trim();
      if (!streamTitle || !streamTitle.includes(' - ') ||
          /\b(?:offline|unknown|advertisement|station id)\b/i.test(streamTitle)) return null;
      return streamTitle.slice(0, 240);
    }
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  }

  const station = new URL(req.url, 'https://radio.baipon.com').searchParams.get('station');
  const frenchStation = RADIO_FRANCE_STATIONS.get(station);
  const icyStream = ICY_STREAMS.get(station);
  if (station !== 'kexp' && station !== 'groove-salad' && !frenchStation && !icyStream) {
    return res.status(404).json({ track: null });
  }

  let track;
  try {
    if (icyStream) track = await icyTrack(icyStream);
    else if (frenchStation) track = await radioFranceTrack(frenchStation);
    else if (station === 'groove-salad') track = await grooveSaladTrack();
    else track = await kexpTrack();
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ track: null });
  }

  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=10');
  return res.status(200).json({ track });
}
