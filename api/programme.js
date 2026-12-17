import { yuntingHeaders } from '../lib/yunting.js';
import { regionalProgrammeSource } from '../lib/regional-programme.js';

const RTHK = new Set(['radio1', 'radio2', 'radio3', 'radio4', 'radio5', 'pth']);
const COMMERCIAL_RADIO = new Set(['881', '903', '864']);
const METRO = new Set(['997', 'MF', '1044']);
const CNR = new Set(['639', '640', '641', '642', '643', '644', '645', '646', '647', '648',
  '649', '650', '651', '653', '654', '655', '664',
  '370', '694', '697', '698', '843', '849', '874', '1032', '1040', '1045',
  '1289', '1311', '1312', '1313', '1316',
  '447', '448', '449', '450', '451', '452', '516', '699', '701', '702', '703', '1692',
  '492', '493', '494', '495', '497', '606', '730', '731', '1063', '1277', '1433',
  '1051', '1061', '1417', '728', '1074', '1067', '1352', '1421']);
const AIRTIME = new Map([
  ['setagaya', 'fmsetagaya834'], ['shonan', 'shonanbeachfm'],
  ['ottava', 'ottava2'], ['radicro', 'radicrojapan'],
]);
const RADIO_FRANCE = new Set(['1', '2', '4', '6']);
const HONG_KONG_OFFSET = 8 * 60 * 60 * 1000;

async function fetchPage(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Programme schedule unavailable');
  }
  return response;
}

async function getJSON(url, headers) {
  return (await fetchPage(url, headers)).json();
}

const containsTime = (start, end, now) => start <= now && now < end;

function localTime(value, offset) {
  if (typeof value !== 'string') return NaN;
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
    ? Date.parse(value)
    : Date.parse(value.replace(' ', 'T') + offset);
}

async function rthkProgramme(channel, now) {
  const localDate = new Date(now + HONG_KONG_OFFSET).toISOString().slice(0, 10);
  const date = localDate.replaceAll('-', '');
  const data = await getJSON(`https://www.rthk.hk/radio/getTimetable?d=${date}&c=${channel}`);
  return data.timetable?.find(item => {
    const start = localTime(`${localDate}T${item.start}`, '+08:00');
    let end = localTime(`${localDate}T${item.end === '24:00' ? '00:00' : item.end}`, '+08:00');
    if (end < start || item.end === '24:00') end += 86_400_000;
    return containsTime(start, end, now);
  })?.name;
}

async function commercialProgramme(channel, now) {
  const url = `https://www.881903.com/live/${channel}`;
  const date = new Date(now + HONG_KONG_OFFSET).toISOString().slice(0, 10);
  for (const page of [url, `${url}?date=${date}`]) {
    const html = await (await fetchPage(page)).text();
    // The public live page serializes its timetable inside the player data.
    const list = html.match(/"timetableList"\s*:\s*(\[[\s\S]*?\])\s*,\s*"serverTimestamp"/)?.[1];
    if (!list) continue;
    const current = JSON.parse(list).find(item =>
      containsTime(item.start_ts * 1000, item.end_ts * 1000, now)
    );
    if (current) return current.program_name;
  }
  return null;
}

async function metroProgramme(channel, now) {
  const date = new Date(now + HONG_KONG_OFFSET - 86_400_000).toISOString().slice(0, 10);
  const data = await getJSON(`https://mobilecms.metroradio.com.hk/api/Programs/WeeklySchedule?channel=${channel}&date=${date}`);
  const item = data.result?.days?.flatMap(day => day.programs || []).find(item => containsTime(
    localTime(item.timeFrom, '+08:00'), localTime(item.timeTo, '+08:00'), now
  ));
  return item?.programTitle;
}

async function cnrProgramme(id, now) {
  const date = new Date(now + HONG_KONG_OFFSET).toISOString().slice(0, 10);
  const query = `broadcastId=${id}&date=${date}`;
  const data = await getJSON(`https://ytmsout.radio.cn/web/appProgram/listByDate?${query}`, yuntingHeaders(query));
  if (data.code !== 0) throw new Error('Yunting programme schedule unavailable');
  return data.data?.find(item => containsTime(item.startTime, item.endTime, now))?.programName;
}

async function airtimeProgramme(host, now) {
  const data = await getJSON(`https://${host}.airtime.pro/api/live-info`);
  return data.currentShow?.find(item => containsTime(
    localTime(item.start_timestamp, '+09:00'), localTime(item.end_timestamp, '+09:00'), now
  ))?.name;
}

async function radioFranceProgramme(station, now) {
  const data = await getJSON(`https://api.radiofrance.fr/livemeta/pull/${station}`);
  return Object.values(data.steps || {})
    .filter(item => item.embedType === 'expression' && containsTime(item.start * 1000, item.end * 1000, now))
    .sort((a, b) => a.depth - b.depth)[0]?.title;
}

async function kexpProgramme(now) {
  const data = await getJSON('https://api.kexp.org/v2/shows/?limit=4');
  // The shows feed gives start times only. The next show supersedes the previous one.
  return data.results?.find(item => containsTime(Date.parse(item.start_time), Date.parse(item.start_time) + 6 * 3600_000, now))?.program_name;
}

function source(station) {
  const [provider, channel] = station?.split(':') || [];
  if (provider === 'rthk' && RTHK.has(channel)) return rthkProgramme.bind(null, channel);
  if (provider === 'cr' && COMMERCIAL_RADIO.has(channel)) return commercialProgramme.bind(null, channel);
  if (provider === 'metro' && METRO.has(channel)) return metroProgramme.bind(null, channel);
  if (provider === 'cnr' && CNR.has(channel)) return cnrProgramme.bind(null, channel);
  if (provider === 'airtime' && AIRTIME.has(channel)) return airtimeProgramme.bind(null, AIRTIME.get(channel));
  if (provider === 'rf' && RADIO_FRANCE.has(channel)) return radioFranceProgramme.bind(null, channel);
  if (station === 'kexp') return kexpProgramme;
  return regionalProgrammeSource(provider, channel);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).end();
  }

  const station = new URL(req.url, 'https://radio.baipon.com').searchParams.get('station');
  const load = source(station);
  if (!load) return res.status(404).json({ programme: null });

  try {
    const title = await load(Date.now());
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=15');
    return res.status(200).json({ programme: typeof title === 'string' ? title.trim().slice(0, 240) || null : null });
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ programme: null });
  }
}
