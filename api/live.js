import { createHash } from 'node:crypto';

const CATALOG_QUERY = 'categoryId=0&provinceCode=0';
const CATALOG_URL = `https://ytmsout.radio.cn/web/appBroadcast/list?${CATALOG_QUERY}`;
// 央广网页播放器公开使用的请求签名参数。
const WEB_SIGN_KEY = 'f0fc4c668392f9f9a447e48584c214ee';
const STREAM_FIELDS = ['playUrlMulti', 'mp3PlayUrlHigh', 'mp3PlayUrlLow', 'playUrlLow'];

let catalog;
let pendingCatalog;

async function fetchCatalog() {
  const timestamp = Date.now().toString();
  const sign = createHash('md5')
    .update(`${CATALOG_QUERY}&timestamp=${timestamp}&key=${WEB_SIGN_KEY}`)
    .digest('hex').toUpperCase();
  const response = await fetch(CATALOG_URL, {
    headers: {
      sign,
      timestamp,
      'Content-Type': 'application/json',
      equipmentId: '0000',
      platformCode: 'WEB',
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`央广目录 HTTP ${response.status}`);

  const result = await response.json();
  if (result?.code !== 0 || !Array.isArray(result.data)) {
    throw new Error(`央广目录响应异常（${result?.code ?? '无状态码'}）`);
  }

  const channels = result.data.filter(item => typeof item?.title === 'string' && item.title.trim());
  if (channels.length === 0) throw new Error('央广目录为空');

  catalog = { channels, expiresAt: Date.now() + 30_000 };
  return channels;
}

async function getCatalog() {
  if (catalog && catalog.expiresAt > Date.now()) return catalog.channels;

  pendingCatalog ??= fetchCatalog().finally(() => { pendingCatalog = undefined; });
  return pendingCatalog;
}

function getPlaylists(channel) {
  const playlists = new Set();
  for (const field of STREAM_FIELDS) {
    const value = channel[field];
    if (typeof value !== 'string') continue;

    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) ||
          !url.hostname.endsWith('.radio.cn') || url.username || url.password ||
          url.port || !/\.m3u8$/i.test(url.pathname)) continue;
      url.protocol = 'https:';
      playlists.add(url.href);
    } catch {
      // 尝试目录中的其他线路。
    }
  }
  return playlists;
}

async function isAvailable(playlist) {
  try {
    const response = await fetch(playlist, {
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }

    const lines = (await response.text()).trim().split(/\r?\n/);
    return lines[0] === '#EXTM3U' && lines.some(line => line && !line.startsWith('#'));
  } catch {
    return false;
  }
}

function fail(res, status, error) {
  return res.status(status).json({ success: false, error });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return fail(res, 405, '仅支持 GET 请求');
  }

  const name = new URL(req.url, 'https://radio.baipon.com').searchParams.get('name')?.trim();
  if (!name) return fail(res, 400, '请提供频道名称');

  let channels;
  try {
    channels = await getCatalog();
  } catch (error) {
    console.error(error);
    return fail(res, 502, '央广频道目录暂不可用');
  }

  const channel = channels.find(item => item.title.trim() === name) ??
    channels.find(item => item.title.includes(name));
  if (!channel) return fail(res, 404, '未找到该频道');

  for (const playlist of getPlaylists(channel)) {
    if (await isAvailable(playlist)) {
      res.setHeader('Location', playlist);
      return res.status(302).end();
    }
  }
  return fail(res, 502, '该频道的直播源暂不可用');
}
