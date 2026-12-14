# Radioweb
An online web radio.

## Music recognition

Built-in stations use [ShazamIO](https://github.com/shazamio/ShazamIO) when live
track metadata is unavailable and the stream can be sampled.
The Python function takes a short sample of the station's public live stream
and sends its fingerprint to Shazam. The web player checks once per minute
while playing, and the server caches each station's result for one minute.
The player also reads current programmes from available broadcaster schedules
and scrolls between the programme and track when both are known.

## Application
The Android app is under development. The repository is [Here](https://github.com/baipin/radioapp)
