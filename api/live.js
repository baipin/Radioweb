import { yuntingHeaders } from '../lib/yunting.js';

const CATALOG_URL = 'https://ytmsout.radio.cn/web/appBroadcast/list';
const STREAM_FIELDS = ['playUrlMulti', 'mp3PlayUrlHigh', 'mp3PlayUrlLow', 'playUrlLow'];
const PROVINCES = new Set(['0', '110000', '120000', '310000', '320000', '340000', '370000', '420000', '430000', '440000', '510000', '610000']);
const HUBEI_STREAMS = new Map([
  ['湖北之声', 'new-hbzs1046'],
  ['楚天交通广播', 'new-ctjt927'],
  ['湖北经济广播', 'new-hbjj998'],
  ['湖北经典音乐广播', 'new-jdyy1038'],
]);

const catalogs = new Map();

async function fetchCatalog(province) {
  const query = `categoryId=0&provinceCode=${province}`;
  const response = await fetch(`${CATALOG_URL}?${query}`, {
    headers: yuntingHeaders(query),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`央广目录 HTTP ${response.status}`);

  const result = await response.json();
  if (result?.code !== 0 || !Array.isArray(result.data)) {
    throw new Error(`央广目录响应异常（${result?.code ?? '无状态码'}）`);
  }

  const channels = result.data.filter(item => typeof item?.title === 'string' && item.title.trim());
  if (channels.length === 0) throw new Error('央广目录为空');

  return channels;
}

async function getCatalog(province) {
  let entry = catalogs.get(province);
  if (!entry || entry.expiresAt <= Date.now()) {
    entry = { expiresAt: Infinity };
    entry.channels = fetchCatalog(province).then(channels => {
      entry.expiresAt = Date.now() + 30_000;
      return channels;
    }, error => {
      catalogs.delete(province);
      throw error;
    });
    catalogs.set(province, entry);
  }
  return entry.channels;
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

async function hubeiPlaylist(stream) {
  const page = await fetch('https://news.hbtv.com.cn/app/streamradio/187', {
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  if (!page.ok) throw new Error('湖北台直播页面暂不可用');

  const html = await page.text();
  const playlists = html.matchAll(/stream:\s*"(https:\/\/live21-cjy\.hbtv\.com\.cn\/new-hbfm\/[^"\s]+)"/g);
  for (const [, value] of playlists) {
    const url = new URL(value);
    if (url.pathname === `/new-hbfm/${stream}.m3u8` && url.searchParams.has('auth_key')) {
      return `https://radio.baipon.com/api/proxy?url=${encodeURIComponent(url.href)}`;
    }
  }
  throw new Error('湖北台直播地址暂不可用');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return fail(res, 405, '仅支持 GET 请求');
  }

  const { searchParams } = new URL(req.url, 'https://radio.baipon.com');
  const name = searchParams.get('name')?.trim();
  if (!name) return fail(res, 400, '请提供频道名称');
  const province = searchParams.get('province') || '0';
  if (!PROVINCES.has(province)) return fail(res, 400, '不支持的地区');

  const hubeiStream = province === '420000' && HUBEI_STREAMS.get(name);
  if (hubeiStream) {
    try {
      res.setHeader('Location', await hubeiPlaylist(hubeiStream));
      return res.status(302).end();
    } catch {
      return fail(res, 502, '湖北台直播源暂不可用');
    }
  }

  let channels;
  try {
    channels = await getCatalog(province);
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
