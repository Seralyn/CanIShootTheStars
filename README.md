# ✦ Can I Shoot the Stars?

A tiny static single-page app for astrophotographers: current cloud cover front and centre,
then a night-by-night forecast you can tap into for an hour-by-hour breakdown.

## Features

- **Current cloud cover** as a huge number, with a clear go / maybe / skip verdict
- **Nightly average** cloud cover, computed over *astronomical darkness* (sun below −18°);
  falls back to sunset→sunrise where full darkness never arrives (high-latitude summer)
- **Hourly breakdown** per night: total cloud + low / mid / high layers, moon altitude,
  humidity & dew-point spread (💧 dew warning), wind & gusts
- **Moon** phase, illumination and when it's up during the night
- **Bortle class** estimated from David Lorenz's Light Pollution Atlas (2025 edition), with a
  1–9 scale, a simulated sky disc, and a per-location manual override
- **Location**: defaults to your IP location; search any place, use device GPS, or share a
  link (`?lat=…&lon=…&name=…`)
- **Red night-vision mode** to protect your dark adaptation in the field
- 10-night forecast, auto-refresh every 15 minutes

No build step, no dependencies, no API keys.

## Data sources

| What | Source |
|---|---|
| Weather (cloud layers, humidity, wind) | [Open-Meteo](https://open-meteo.com/) forecast API (CC BY 4.0) |
| Place search | Open-Meteo geocoding API |
| IP location | ipapi.co, falling back to get.geojs.io, then Barcelona |
| GPS → place name | BigDataCloud client reverse geocoding |
| Sun & moon | computed in-browser (`js/astro.js`) |
| Light pollution / Bortle | [Light Pollution Atlas](https://djlorenz.github.io/astronomy/lp/) tiles by David Lorenz, read pixel-by-pixel (`js/bortle.js`) |

## Run locally

Any static server works (ES modules need http://, not file://):

```bash
python3 -m http.server 8080
```

## Deploy to Netlify

1. In Netlify: **Add new site → Import an existing project → GitHub** and pick this repo.
2. Leave the build command empty; publish directory is `.` (already set in `netlify.toml`).
3. Deploy. Every push to `main` redeploys automatically.
