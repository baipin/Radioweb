const DAY = 86_400_000;
const UTC_PLUS_EIGHT = DAY / 3;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const MEDIACORP = new Set(['171611', '171661', '171601', '171586', '171596', '171606',
  '171576', '171646', '171636', '171626', '171656']);
const SPH = new Set(['1', '2', '3', '4']);
const BCC = new Set(['1', '2', '3', '4', '6']);
const NER = new Set(['1', '2', '4', '5', '6', '7', '8', '9']);
const PBS = new Map([
  ['pbs', '全國治安交通網'],
  ['tps', '臺北分臺'],
  ['tcs', '臺中分臺'],
  ['tns', '臺南分臺'],
  ['kss', '高雄分臺'],
  ['els', '宜蘭分臺'],
  ['hls', '花蓮分臺'],
  ['tts', '臺東分臺'],
  ['scs', '新竹分臺']
]);

async function read(url, format = 'text') {
  const response = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Programme schedule unavailable');
  }
  return response[format]();
}

function localClock(now) {
  const local = new Date(now + UTC_PLUS_EIGHT);
  return { day: local.getUTCDay(), minute: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

function minutes(value) {
  const time = /^(\d{1,2}):(\d{2})$/.exec(value ?? '');
  if (!time || Number(time[2]) >= 60) return NaN;
  const minute = Number(time[1]) * 60 + Number(time[2]);
  return minute <= 1440 ? minute : NaN;
}

function inSlot(clock, day, start, end) {
  if (day < 0) return false;
  const elapsed = ((clock.day - day + 7) % 7) * 1440 + clock.minute - start;
  const duration = end <= start ? end + 1440 - start : end - start;
  return elapsed >= 0 && elapsed < duration;
}

function text(markup) {
  return markup?.replace(/<[^>]*>/g, ' ').replace(
    /&(?:#(\d+)|#x([\da-f]+)|(amp|quot|apos|lt|gt|nbsp));/gi,
    (_, decimal, hex, entity) => {
      if (entity) return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }[entity.toLowerCase()];
      const code = decimal ? Number(decimal) : parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
  ).replace(/\s+/g, ' ').trim();
}

// The station directory includes each channel's regular weekly timeslots.
let mediacorpDirectory;
let directoryExpires = 0;
async function mediacorpProgramme(channel, now) {
  if (!mediacorpDirectory || Date.now() >= directoryExpires) {
    directoryExpires = Date.now() + 60_000;
    mediacorpDirectory = read('https://www.melisten.sg/api/mcapi/stations-176261?station_type=live', 'json')
      .catch(error => {
        mediacorpDirectory = undefined;
        throw error;
      });
  }
  const stations = (await mediacorpDirectory)[0]?.stations?.items;
  const station = stations?.find(item => String(item.id) === channel);
  const clock = localClock(now);
  return station?.shows?.find(show =>
    show.showDays?.some(entry => Object.entries(entry).some(([day, slot]) =>
      inSlot(clock, DAYS.indexOf(day), minutes(slot?.start_time), minutes(slot?.end_time))
    ))
  )?.title;
}

async function sphProgramme(channel) {
  const path = encodeURIComponent(`stations/${channel}/live-shows/`);
  const result = await read(`https://audio.sph.com.sg/api/backend/proxy/?path=${path}`, 'json');
  if (result.code !== 200) throw new Error('SPH programme unavailable');
  return result.data?.title;
}

async function hitProgramme(now) {
  const html = await read('https://www.hitoradio.com/newweb/schedule.php');
  // The Taipei stream corresponds to the northern schedule.
  for (const [, table] of html.matchAll(/<table\b[^>]*class="schx-tbl[^"]*"[^>]*>([\s\S]*?)<\/table>/g)) {
    if (!/北部/.test(table)) continue;
    for (const [, attributes, row] of table.matchAll(/<tr\b([^>]*)>([\s\S]*?)<\/tr>/g)) {
      const start = Number(attributes.match(/\bdata-s="(\d+)"/)?.[1]) * 1000;
      const end = Number(attributes.match(/\bdata-e="(\d+)"/)?.[1]) * 1000;
      if (start <= now && now < end) return text(row.match(/<b>([\s\S]*?)<\/b>/)?.[1]);
    }
  }
  return null;
}

async function ufoProgramme(now) {
  const clock = localClock(now);
  for (const day of [clock.day, (clock.day + 6) % 7]) {
    const weekday = (day + 6) % 7;
    const html = await read(`https://www.uforadio.com.tw/schedule?weekday=${weekday}`);
    for (const [, item] of html.matchAll(/<li class="program week[0-6]"[^>]*>([\s\S]*?)<\/li>/g)) {
      const times = item.match(/<div class="time">\s*(\d\d:\d\d)\s*<br\s*\/?>\s*(\d\d:\d\d)/i);
      if (times && inSlot(clock, day, minutes(times[1]), minutes(times[2]))) {
        return text(item.match(/<div class="name">([\s\S]*?)<\/div>/)?.[1]);
      }
    }
  }
  return null;
}

async function icrtProgramme(now) {
  const html = await read('https://www.icrt.com.tw/schedule.php?mlevel1=12&mlevel2=30');
  const clock = localClock(now);
  const date = new Date(now + UTC_PLUS_EIGHT).toISOString().slice(0, 10);
  const [headings, ...groups] = html.split(/<div class="schedulebBox"[^>]*>/).slice(1)
    .map(group => group.split(/<div class="sd_group01"[^>]*>/));
  if (!headings?.[clock.day + 1]?.includes(date)) return null;
  for (const [times, ...days] of groups) {
    const ticks = [...times.matchAll(/<div class="sd_grid">(\d\d:\d\d)<\/div>/g)];
    const start = minutes(ticks[0]?.[1]);
    const end = minutes(ticks.at(-1)?.[1]) + 30;
    if (!(start <= clock.minute && clock.minute < end) || days.length !== 7) continue;
    let next = start;
    let current;
    // The official grid allocates 31 pixels per half hour, including the cell border.
    for (const [, height, title] of days[clock.day].matchAll(
      /<div class="sd_grid[^"]*"[^>]*style="[^"]*\bheight:\s*(\d+)px[^"]*"[^>]*>\s*<table[^>]*>\s*<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>/g
    )) {
      const from = next;
      next += Math.round(Number(height) / 31) * 30;
      if (from <= clock.minute && clock.minute < next) current = text(title);
    }
    if (next === end) return current;
  }
  return null;
}

async function bravoProgramme(now) {
  const html = await read('https://www.bravo913.com.tw/');
  const today = html.match(/<h3>今日節目<\/h3>([\s\S]*?)<\/li>/)?.[1] ?? '';
  const shows = [...today.matchAll(/<h3>(\d\d)(\d\d)<\/h3>\s*<p><a[^>]*>([\s\S]*?)<\/a>/g)];
  const clock = localClock(now);
  return text(shows.findLast(([, hours, mins]) => minutes(`${hours}:${mins}`) <= clock.minute)?.[3]);
}

async function hakkaProgramme(now) {
  const html = await read('https://www.hakkaradio.org.tw/schedule/view');
  const lists = html.split(/<div class="program-list"[^>]*>/).slice(1);
  if (lists.length !== 7) return null;
  const clock = localClock(now);
  const shows = [...lists[(clock.day + 6) % 7].matchAll(/<a\b[^>]*data-start="(\d\d:\d\d)"[^>]*>([\s\S]*?)<\/a>/g)];
  const current = shows.findLast(([, start]) => minutes(start) <= clock.minute);
  return text(current?.[2].match(/<h2[^>]*>([\s\S]*?)<\/h2>/)?.[1]);
}

async function bccProgramme(channel) {
  const html = await read('https://www.bcc.com.tw/');
  for (const [, card] of html.matchAll(/<div class="ar3 m52"[^>]*>([\s\S]*?)<div class="m51"/g)) {
    if (!card.includes(`onAir.asp?nid=${channel}'`)) continue;
    return text(card.match(/<div class="m50">([\s\S]*?)<\/div>/)?.[1])?.replace(/\s*\d{1,2}:\d{2}$/, '');
  }
  return null;
}

async function pbsProgramme(stationName) {
  const shows = await read('https://www.pbs.npa.gov.tw/ch/app/openData/programList/list?module=programlist&type=json', 'json');
  return shows.find(show => show.stationName === stationName)?.subject;
}

async function nerProgramme(channel) {
  const feed = await read('https://webapi.ner.gov.tw/nerwebFront/api/Program/Live', 'json');
  if (!feed.success) throw new Error('NER programme unavailable');
  return feed.retData?.find(show => String(show.id) === channel && show.isLive)?.programName;
}

async function popProgramme() {
  const html = await read('https://www.pop917.com/home.aspx');
  return text(html.match(/class="station"[^>]*>\s*北北基FM91\.7\s*<\/span>[\s\S]*?<span class="program">([^<]+)/)?.[1]);
}

async function rtiProgramme(now) {
  const date = new Date(now + UTC_PLUS_EIGHT).toISOString().slice(0, 10).replaceAll('-', '/');
  const html = await read(`https://www.rti.org.tw/programschedule?uid=4&date=${date}`);
  const current = html.match(/class="onAir onAirActive"[^>]*>[\s\S]*?<div class="name"[^>]*>([\s\S]*?)<\/div>/);
  return text(current?.[1]);
}

const STANDALONE = new Map([
  ['hit', hitProgramme], ['ufo', ufoProgramme], ['hakka', hakkaProgramme],
  ['pop', popProgramme], ['rti', rtiProgramme], ['icrt', icrtProgramme], ['bravo', bravoProgramme]
]);

export function regionalProgrammeSource(provider, channel) {
  if (provider === 'mediacorp' && MEDIACORP.has(channel)) return mediacorpProgramme.bind(null, channel);
  if (provider === 'sph' && SPH.has(channel)) return sphProgramme.bind(null, channel);
  if (provider === 'bcc' && BCC.has(channel)) return bccProgramme.bind(null, channel);
  if (provider === 'ner' && NER.has(channel)) return nerProgramme.bind(null, channel);
  if (provider === 'pbs' && PBS.has(channel)) return pbsProgramme.bind(null, PBS.get(channel));
  return channel === undefined ? STANDALONE.get(provider) ?? null : null;
}
