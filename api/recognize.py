import asyncio
import io
import ipaddress
import json
import logging
import re
import threading
import time
import wave
from concurrent.futures import Future
from contextlib import asynccontextmanager
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlsplit

import aiohttp
import av
from shazamio import Shazam

catalog = (Path(__file__).resolve().parent.parent / 'js' / 'radio.js').read_text(encoding='utf-8')
STATIONS = set(re.findall(r'\burl:\s*"(https?://[^"]+)"', catalog))
STATION_KEYS = dict(re.findall(r'\brecognizeTrack:\s*"([^"]+)"[^\n]*?\burl:\s*"([^"]+)"', catalog))

RECOGNITION_INTERVAL = 60
MAX_SAMPLE_BYTES = 750_000
SAMPLE_RATE = 16_000
cache = {}
cache_lock = threading.Lock()


class PublicResolver(aiohttp.ThreadedResolver):
    async def resolve(self, host, port=0, family=0):
        records = await super().resolve(host, port, family)
        public = [record for record in records if public_address(ipaddress.ip_address(record['host']))]
        if not public:
            raise OSError('Radio stream must resolve to a public address')
        return public


def public_address(address):
    return address.is_global and not address.is_multicast and not address.is_reserved


def validate_url(url):
    parts = urlsplit(url)
    if parts.scheme not in ('http', 'https') or not parts.hostname or parts.username or parts.password:
        raise ValueError('Invalid radio stream URL')
    try:
        address = ipaddress.ip_address(parts.hostname)
    except ValueError:
        return
    if not public_address(address):
        raise ValueError('Radio stream must use a public address')


@asynccontextmanager
async def open_stream(session, url):
    for _ in range(5):
        validate_url(url)
        async with session.get(url, allow_redirects=False) as response:
            location = response.headers.get('Location')
            if response.status in (301, 302, 303, 307, 308) and location:
                url = urljoin(str(response.url), location)
                continue
            if response.status != 200:
                raise ValueError('Stream unavailable')
            yield response
            return
    raise ValueError('Too many stream redirects')


async def read_bytes(response, limit, truncate=False):
    chunks = bytearray()
    while len(chunks) < limit:
        chunk = await response.content.read(min(65_536, limit - len(chunks)))
        if not chunk:
            return bytes(chunks)
        chunks.extend(chunk)
    if not truncate and await response.content.read(1):
        raise ValueError('Sample too large')
    return bytes(chunks)


async def read_stream(session, url, limit):
    async with open_stream(session, url) as response:
        return await read_bytes(response, limit), str(response.url)


async def hls_sample(session, playlist, manifest):
    for _ in range(3):
        manifest = manifest.decode('utf-8-sig').strip()
        if not manifest.startswith('#EXTM3U') or re.search(
            r'^#EXT-X-(?:KEY|BYTERANGE)\b', manifest, re.M
        ):
            raise ValueError('Unsupported playlist')

        variant = re.search(r'^#EXT-X-MEDIA:TYPE=AUDIO,.*?\bURI="([^"]+)"', manifest, re.M)
        if not variant:
            variant = re.search(r'^#EXT-X-STREAM-INF:[^\r\n]+\r?\n([^#\r\n]+)', manifest, re.M)
        if variant:
            manifest, playlist = await read_stream(session, urljoin(playlist, variant[1]), 128_000)
            continue

        segments = re.findall(
            r'^#EXTINF:([\d.]+),[^\r\n]*\r?\n(?:\r?\n|#(?!EXTINF:)[^\r\n]*\r?\n)*([^#\r\n]+)',
            manifest, re.M,
        )
        sample = []
        seconds = 0
        for duration, reference in reversed(segments):
            duration = float(duration)
            if seconds >= 7 or seconds + duration > 15 or len(sample) == 12:
                break
            sample.append(urljoin(playlist, reference))
            seconds += duration
        if seconds < 4:
            raise ValueError('Playlist sample too short')

        init = re.findall(r'^#EXT-X-MAP:URI="([^"]+)"', manifest, re.M)
        urls = ([urljoin(playlist, init[-1])] if init else []) + list(reversed(sample))
        async with asyncio.TaskGroup() as tasks:
            downloads = [
                tasks.create_task(read_stream(session, url, MAX_SAMPLE_BYTES // len(urls)))
                for url in urls
            ]
        return b''.join(download.result()[0] for download in downloads)

    raise ValueError('Too many nested playlists')


async def audio_sample(session, url):
    for _ in range(3):
        async with open_stream(session, url) as response:
            url = str(response.url)
            suffix = urlsplit(url).path.lower()
            content_type = response.headers.get('Content-Type', '').lower()
            if suffix.endswith(('.m3u8', '.m3u', '.pls')) or 'mpegurl' in content_type or 'scpls' in content_type:
                playlist = await read_bytes(response, 128_000)
            else:
                header = response.headers.get('icy-br', '').split(',')[0].strip()
                kbps = int(header) if header.isdecimal() and 32 <= int(header) <= 320 else 128
                return await read_bytes(response, kbps * 1000 * 7 // 8, truncate=True)

        text = playlist.decode('utf-8-sig', errors='replace')
        if '#EXT-X-' in text:
            return await hls_sample(session, url, playlist)
        entry = re.search(r'^File\d+=(.+)$', text, re.M | re.I)
        reference = entry[1].strip() if entry else next(
            (line.strip() for line in text.splitlines() if line.strip() and not line.startswith('#')), ''
        )
        if not reference:
            raise ValueError('Empty radio playlist')
        url = urljoin(url, reference)
    raise ValueError('Too many nested playlists')


def wav_sample(sample):
    output = io.BytesIO()
    frames_left = SAMPLE_RATE * 10
    formats = 'aac,mp3,mpegts,mov,flac,ogg,wav,matroska,webm'
    with av.open(io.BytesIO(sample), options={'format_whitelist': formats}) as source, wave.open(output, 'wb') as wav:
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


async def recognize(url):
    connector = aiohttp.TCPConnector(resolver=PublicResolver())
    async with asyncio.timeout(18), aiohttp.ClientSession(connector=connector) as session:
        sample = await audio_sample(session, url)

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
            track = asyncio.run(recognize(key))
        except Exception as error:
            logging.warning('Recognition failed for %s (%s)', urlsplit(key).hostname, type(error).__name__)
            track = None
        result.set_result((track, time.monotonic() + RECOGNITION_INTERVAL))

    track, expires_at = result.result()
    remaining = max(0, int(expires_at - time.monotonic()))
    return track, remaining


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        query = parse_qs(urlsplit(self.path).query)
        key = query.get('url', [None])[0] or STATION_KEYS.get(query.get('station', [None])[0])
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
