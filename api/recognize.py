import asyncio
import io
import json
import logging
import re
import threading
import time
import wave
from concurrent.futures import Future
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit

import aiohttp
import av
from shazamio import Shazam

STATIONS = {
    'cnr-music': ('cnr', '音乐之声'),
    'cnr-golden': ('cnr', '经典音乐广播'),
    'beijing-music': ('hls', 'https://brtv-radiolive.rbc.cn/alive/fm974.m3u8'),
    'cbs-music': ('hls', 'https://m-aac.cbs.co.kr/cbs939/_definst_/cbs939.stream/playlist.m3u8'),
    'shonan': ('stream', 'https://shonanbeachfm.out.airtime.pro/shonanbeachfm_a'),
    'ottava': ('stream', 'https://ottava2.out.airtime.pro/ottava2_a'),
    'ashiya': ('stream', 'https://s3.radio.co/sc8d895604/listen'),
}

RECOGNITION_INTERVAL = 60
MAX_SAMPLE_BYTES = 750_000
SAMPLE_RATE = 16_000
cache = {}
cache_lock = threading.Lock()


async def read_stream(session, url, limit, truncate=False):
    async with session.get(url, allow_redirects=False) as response:
        if response.status != 200:
            raise ValueError('Stream unavailable')
        if truncate:
            header = response.headers.get('icy-br', '').split(',')[0].strip()
            kbps = int(header) if header.isdecimal() and 32 <= int(header) <= 320 else 128
            limit = min(limit, kbps * 1000 * 7 // 8)

        chunks = bytearray()
        while len(chunks) < limit:
            chunk = await response.content.read(min(65_536, limit - len(chunks)))
            if not chunk:
                return bytes(chunks)
            chunks.extend(chunk)
        if not truncate and await response.content.read(1):
            raise ValueError('Sample too large')
        return bytes(chunks)


async def cnr_playlist(session, name):
    query = urlencode({'name': name, 'type': 'hls'})
    async with session.get(f'https://radio.baipon.com/api/live?{query}', allow_redirects=False) as response:
        location = response.headers.get('Location', '')
        url = urlsplit(location)
        if (response.status != 302 or url.scheme != 'https' or
                not (url.hostname or '').endswith('.radio.cn') or url.port or
                url.username or url.password):
            raise ValueError('CNR playlist unavailable')
        return location


def playlist_url(reference, playlist):
    url = urljoin(playlist, reference)
    parts = urlsplit(url)
    if (parts.scheme, parts.netloc) != ('https', urlsplit(playlist).netloc):
        raise ValueError('Unexpected playlist URL')
    return url


async def hls_sample(session, playlist):
    for _ in range(3):
        manifest = (await read_stream(session, playlist, 128_000)).decode('utf-8-sig').strip()
        if not manifest.startswith('#EXTM3U') or re.search(
            r'^#EXT-X-(?:MAP|KEY|BYTERANGE|DISCONTINUITY)\b', manifest, re.M
        ):
            raise ValueError('Unsupported playlist')

        variant = re.search(r'^#EXT-X-STREAM-INF:[^\r\n]+\r?\n([^#\r\n]+)', manifest, re.M)
        if variant:
            playlist = playlist_url(variant[1], playlist)
            continue

        segments = re.findall(r'^#EXTINF:([\d.]+),[^\r\n]*\r?\n([^#\r\n]+)', manifest, re.M)
        sample = []
        seconds = 0
        for duration, reference in reversed(segments):
            duration = float(duration)
            if seconds >= 7 or seconds + duration > 15 or len(sample) == 12:
                break
            sample.append(playlist_url(reference, playlist))
            seconds += duration
        if seconds < 4:
            raise ValueError('Playlist sample too short')

        async with asyncio.TaskGroup() as tasks:
            downloads = [
                tasks.create_task(read_stream(session, url, MAX_SAMPLE_BYTES // len(sample)))
                for url in reversed(sample)
            ]
        return b''.join(download.result() for download in downloads)

    raise ValueError('Too many nested playlists')


def wav_sample(sample):
    output = io.BytesIO()
    frames_left = SAMPLE_RATE * 10
    with av.open(io.BytesIO(sample)) as source, wave.open(output, 'wb') as wav:
        wav.setparams((1, 2, SAMPLE_RATE, 0, 'NONE', 'not compressed'))
        resampler = av.AudioResampler(format='s16', layout='mono', rate=SAMPLE_RATE)
        try:
            for frame in source.decode(audio=0):
                for pcm in resampler.resample(frame):
                    frames = min(frames_left, pcm.samples)
                    wav.writeframesraw(bytes(pcm.planes[0])[:frames * 2])
                    frames_left -= frames
                if frames_left == 0:
                    break
        except av.error.InvalidDataError:
            # A live stream can end in the middle of the final compressed frame.
            pass
        if SAMPLE_RATE * 10 - frames_left < SAMPLE_RATE * 3:
            raise ValueError('Decoded audio sample too short')
    return output.getvalue()


async def recognize(station):
    kind, url = station
    async with asyncio.timeout(18), aiohttp.ClientSession() as session:
        if kind == 'cnr':
            url = await cnr_playlist(session, url)
        if kind == 'stream':
            sample = await read_stream(session, url, MAX_SAMPLE_BYTES, truncate=True)
        else:
            sample = await hls_sample(session, url)

    wav = wav_sample(sample)
    async with asyncio.timeout(8), Shazam() as shazam:
        result = await shazam.recognize(wav)

    track = result.get('track') or {}
    title = track.get('title')
    if not isinstance(title, str) or not title.strip():
        return None
    return ' — '.join(part.strip() for part in (track.get('subtitle'), title)
                      if isinstance(part, str) and part.strip())[:240]


def current_track(key):
    with cache_lock:
        result = cache.get(key)
        fresh = result is None or (result.done() and time.monotonic() >= result.result()[1])
        if fresh:
            result = cache[key] = Future()

    if fresh:
        try:
            track = asyncio.run(recognize(STATIONS[key]))
        except Exception as error:
            logging.warning('Recognition failed for %s (%s)', key, type(error).__name__)
            track = None
        result.set_result((track, time.monotonic() + RECOGNITION_INTERVAL))

    track, expires_at = result.result()
    remaining = max(0, int(expires_at - time.monotonic()))
    return track, remaining


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        key = parse_qs(urlsplit(self.path).query).get('station', [None])[0]
        if key not in STATIONS:
            self.send_error(404)
            return

        track, remaining = current_track(key)
        body = json.dumps({'track': track}, ensure_ascii=False).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', f'public, max-age=0, s-maxage={remaining}')
        self.end_headers()
        self.wfile.write(body)
