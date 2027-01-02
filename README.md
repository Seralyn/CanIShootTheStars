# ✦ Can I Shoot the Stars?

A tiny static single-page app for astrophotographers: current cloud cover front and centre,
then a night-by-night forecast you can tap into for an hour-by-hour breakdown.

## Features

- **Current cloud cover** as a huge number, with a clear go / maybe / skip verdict. It is the median of
  four weather models; when they are split the range is shown and the page never says "go shoot".
  Cloud that is nearly all in the high layer is labelled as likely thin (a hint from height, not a
  measurement of thickness)
- **Live sky** behind the number (`js/sky.js`): drifting clouds covering roughly the share of sky the number
  says, thin or thick by cloud layer, coloured by sun and moon. Drawn in WebGL, no images; paused off screen
  and in night-vision mode, still when the device asks for reduced motion.
  `data-look` (realistic, stylised) and `data-area` (page, top) on `#hero-sky` choose the version
- **Rain, wind and fog** for right now, every night and every hour, and counted in the verdict: the worse of
  sky and weather wins, so a 38% cloud night with rain never looks like a go. Good windows skip the hours that stop a shoot.
  Rain risk is the higher of the forecast's rain chance and the share of the four models with rain. The limits
  are `LIMITS` in `js/conditions.js` (rain 20/50%, gusts 30/45 km/h, steady wind 20/30 km/h, visibility 4/1 km)
- **Nightly average** cloud cover, computed over *astronomical darkness* (sun below −18°);
  falls back to sunset→sunrise where full darkness never arrives (high-latitude summer)
- **Hourly breakdown** per night: total cloud + low / mid / high layers, moon altitude,
  humidity & dew-point spread (💧 dew warning), wind & gusts
- **Moon** phase, illumination and when it's up during the night
- **Good windows** per night: every stretch of an hour or more that is clear (≤ 30% cloud), astronomically
  dark and moon-free (trimmed to exact moonrise/set), in time order, with its length and notes such as
  "gusty". The longest is marked; stretches that have already ended are left out
- **Forecast confidence**: ECMWF, GFS, ICON and Météo-France compared per night and per hour;
  the spread is shown as a band on every cloud bar
- **Seeing (estimate)** from jet-stream speed at 250 hPa, and **transparency** from aerosol
  optical depth and Saharan dust (CAMS, ~5 days ahead)
- **Milky Way core**: when the galactic centre is ≥ 10° up during darkness
- **Light pollution**: Bortle class combined from DarkSkySites (current monthly SQM) and David
  Lorenz's Light Pollution Atlas, with an overhead-brightness ruler comparing both, a horizon
  "dome" showing which directions have light domes, a simulated sky disc, and a per-location
  manual override
- **Location**: defaults to your IP location; search any place, use device GPS, or share a
  link (`?lat=…&lon=…&name=…`)
- **Red night-vision mode** to protect your dark adaptation in the field
- 10-night forecast, auto-refresh every 15 minutes

No build step and no dependencies. One optional API key (DarkSkySites) lives server-side in a
Netlify Function; without it the site falls back to the atlas alone.

## Data sources

| What | Source |
|---|---|
| Weather (cloud layers, humidity, wind, jet stream) | [Open-Meteo](https://open-meteo.com/) forecast API (CC BY 4.0) |
| Model comparison | Open-Meteo: ECMWF IFS, GFS, ICON, Météo-France |
| Aerosols & dust | Open-Meteo air-quality API (CAMS) |
| Place search | Open-Meteo geocoding API |
| IP location | ipapi.co, falling back to get.geojs.io, then Barcelona |
| GPS → place name | BigDataCloud client reverse geocoding |
| Sun & moon | computed in-browser (`js/astro.js`) |
| Light pollution: zenith SQM + horizon profile | [DarkSkySites API](https://darkskysites.com/api-access) via a Netlify Function (`netlify/functions/lightpollution.mjs`) |
| Light pollution / Bortle | [Light Pollution Atlas](https://djlorenz.github.io/astronomy/lp/) tiles by David Lorenz, read pixel-by-pixel (`js/bortle.js`) |

## Run locally

Any static server works (ES modules need http://, not file://):

```bash
python3 -m http.server 8080
```

## Deploy to Netlify

1. In Netlify: **Add new site → Import an existing project → GitHub** and pick this repo.
2. Leave the build command empty; publish directory is `.` (already set in `netlify.toml`).
3. In **Site configuration → Environment variables**, add `DARKSKYSITES_API_KEY` with your
   key from the [DarkSkySites developer dashboard](https://darkskysites.com/api-access).
   Responses are cached on Netlify's CDN for 30 days per ~1 km location, so the free
   plan (500 calls/day) goes a long way.
4. Deploy. Every push to `main` redeploys automatically.

## JSON feed (`/api/v1/`)

Public, read-only, no key. Used by the PlanCapPro desktop app. Within v1 fields are only ever
added; breaking changes would go to `/api/v2/` with v1 kept for at least 12 months.

| Endpoint | What |
|---|---|
| `GET /api/v1/conditions?lat=41.39&lon=2.17` | Now, hourly (≈48 h back to 84 h ahead) and nightly conditions |
| `GET /api/v1/places?q=barcel` | Place search (Open-Meteo geocoding) |
| `GET /api/v1/whereami` | Approximate location of the caller's IP (Netlify geo; never cached) |

The seeing word comes from the arcsecond estimate (≤1.4″ great, ≤1.8″ good, ≤2.5″ alright,
≤3.5″ not good, worse terrible); `seeingBasis` says `"arcsec"`, or `"jetStream"` when the
estimate is missing and the jet-stream bins (≤25/40/60/80 kt) were used instead.

All judgements (seeing word, the 0–4 `levels`, dew risk, night averages) come from
`js/conditions.js`, the same module the page uses, so the feed and the page always agree.
`now` also carries the page's blended number: `cloudBlendPct`, `cloudBlendMinPct`, `cloudBlendMaxPct`,
`cloudModelsSplit`, `cloudLikelyThin` and `cloudBlendLevel` (0–4). They are absent when fewer than two
models answered. `cloudCoverPct` keeps its original meaning, Open-Meteo's automatic model pick.

Rain, wind and fog: every hour has `rainRiskPct`, `rainMm`, `visibilityKm` and `hazards` (0 fine, 1 take care,
2 stops a shoot). Each night has `rainRiskPct`, `windGustMaxKmh` and `hazards` (2 stops part of the night, 3 half
or more). `now` and each night carry `shoot`, the page's verdict as `status`, `label` and `hazard`. The older
`level` fields still describe cloud alone.

Set `OPEN_METEO_API_KEY` in Netlify to switch the feed to Open-Meteo's commercial hosts.
