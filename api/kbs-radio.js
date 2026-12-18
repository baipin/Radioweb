const channels = new Map([
  ['21', '1radio.gscdn.kbs.co.kr'],
  ['22', '2radio-ad.gscdn.kbs.co.kr'],
  ['23', '3radio.gscdn.kbs.co.kr'],
  ['24', '1fm.gscdn.kbs.co.kr'],
  ['25', '2fm-ad.gscdn.kbs.co.kr'],
  ['26', 'hanminjokradio.gscdn.kbs.co.kr'],
]);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  }

  const channel = new URL(req.url, 'https://radio.baipon.com').searchParams.get('channel');
  const host = channels.get(channel);
  if (!host) return res.status(400).json({ error: 'Unknown KBS radio channel' });

  try {
    const response = await fetch(
      `https://cfpwwwapi.kbs.co.kr/api/v1/landing/live/channel_code/${channel}`,
      { cache: 'no-store', signal: AbortSignal.timeout(8000) },
    );
    if (!response.ok) throw new Error('KBS live API returned an error');
    const data = await response.json();
    for (const item of data.channel_item ?? []) {
      if (!item.service_url) continue;
      const stream = new URL(item.service_url);
      if (stream.origin !== `https://${host}` || !stream.pathname.endsWith('.m3u8')) continue;
      res.setHeader('Location', stream.href);
      return res.status(302).end();
    }
  } catch {
    return res.status(502).json({ error: 'KBS radio stream unavailable' });
  }
  return res.status(502).json({ error: 'KBS radio stream unavailable' });
}
