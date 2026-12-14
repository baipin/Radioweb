# Radioweb
An online web radio.

## Music recognition

Supported music stations use [ShazamIO](https://github.com/shazamio/ShazamIO).
The Python function takes a short sample of the station's public live stream
and sends its fingerprint to Shazam. The web player checks once per minute
while playing, and the server caches each station's result for one minute.
Stations with live track metadata continue to use their existing sources.

## Application
The Android app is under development. The repository is [Here](https://github.com/baipin/radioapp)
