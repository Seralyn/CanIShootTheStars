// Single source of truth for every judgement the site makes about the sky:
// cloud verdicts, the five-step seeing word, transparency, dew risk and the
// 0–4 colour levels. Imported by the page (js/app.js) AND by the JSON feed
// (netlify/functions/api-v1.mjs), so both always give the same answer.
// Pure functions only: no DOM, no fetch.

const HOUR = 3600 * 1000;
export const KMH_PER_KT = 1.852;

/* ---------- levels: 0 great/blue · 1 good/green · 2 alright/yellow · 3 not good/orange · 4 terrible/red */

export const SEEING_WORDS = ["great", "good", "alright", "not good", "terrible"];
/** Page status colour for a level (the page has no blue, so 0 and 1 share green). */
export const LEVEL_STATUS = ["good", "good", "warning", "serious", "critical"];

const level = (value, edges) => {
  if (value == null || Number.isNaN(value)) return null;
  for (let i = 0; i < edges.length; i++) if (value <= edges[i]) return i;
  return edges.length;
};

/* ---------- cloud ---------- */

// ≤10 great, ≤20 good, ≤45 alright, ≤75 not good, >75 terrible.
// The page verdicts sit on the same edges (levels 0–1 = "Clear").
export const cloudLevel = (pct) => level(pct, [10, 20, 45, 75]);

const VERDICTS = [
  { key: "good", icon: "✦", label: "Clear — go shoot" },
  { key: "good", icon: "✦", label: "Clear — go shoot" },
  { key: "warning", icon: "◐", label: "Patchy — maybe" },
  { key: "serious", icon: "☁", label: "Mostly cloudy" },
  { key: "critical", icon: "✕", label: "Overcast — skip it" },
];

export function verdict(pct) {
  const l = cloudLevel(pct);
  return l == null ? { key: "none", icon: "—", label: "No data", level: null } : { ...VERDICTS[l], level: l };
}

/* ---------- seeing (estimated from the 250 hPa jet stream) ---------- */

// Knots: ≤25 great, ≤40 good, ≤60 alright, ≤80 not good, >80 terrible.
// Fast upper-level winds mean turbulence; ~30 m/s (58 kt) is the usual
// "seeing turns poor" rule of thumb.
export const jetLevel = (kmh) => (kmh == null ? null : level(kmh / KMH_PER_KT, [25, 40, 60, 80]));

export function seeingFromJet(kmh) {
  const l = jetLevel(kmh);
  if (l == null) return null;
  const word = SEEING_WORDS[l];
  return { level: l, word, label: word[0].toUpperCase() + word.slice(1), key: LEVEL_STATUS[l], jet: kmh, jetKt: kmh / KMH_PER_KT };
}

/* ---------- transparency (aerosol optical depth at 550 nm, CAMS) ---------- */

const TRANSP_LABELS = ["Excellent", "Good", "Hazy", "Poor", "Very poor"];
// AOD ≤0.10 great, ≤0.20 good, ≤0.35 alright, ≤0.50 not good, >0.50 terrible.
// Saharan dust (≥ 50 µg/m³) makes it at least "alright".
export function aodLevel(aod, dust = null) {
  const l = level(aod, [0.1, 0.2, 0.35, 0.5]);
  if (l == null) return null;
  return dust != null && dust >= 50 ? Math.max(2, l) : l;
}

export function transparency(aod, dustMax = null) {
  const l = aodLevel(aod, dustMax);
  if (l == null) return null;
  const dusty = dustMax != null && dustMax >= 50;
  const label = dusty && level(aod, [0.1, 0.2, 0.35, 0.5]) < 2 ? "Dusty" : TRANSP_LABELS[l];
  return { level: l, label, key: LEVEL_STATUS[l], aod, dustMax, dusty };
}

/* ---------- dew ---------- */

export const DEW_WORDS = ["none", "low", "moderate", "high", "very high"];

/**
 * Dew risk from temperature − dew point spread (°C) and humidity (%).
 *  4: spread ≤ 1 or RH ≥ 97  ·  3: spread < 2 or RH ≥ 92 (the page's 💧 rule)
 *  2: spread < 4 or RH ≥ 85  ·  1: spread < 6 or RH ≥ 75  ·  0: otherwise
 */
export function dewLevel(temp, dewPoint, rh) {
  if (temp == null || dewPoint == null) return rh == null ? null : rhOnly(rh);
  const spread = temp - dewPoint;
  const r = rh ?? 0;
  if (spread <= 1 || r >= 97) return 4;
  if (spread < 2 || r >= 92) return 3;
  if (spread < 4 || r >= 85) return 2;
  if (spread < 6 || r >= 75) return 1;
  return 0;
}
const rhOnly = (rh) => (rh >= 97 ? 4 : rh >= 92 ? 3 : rh >= 85 ? 2 : rh >= 75 ? 1 : 0);

/** True when the page shows the 💧 dew warning. */
export const dewWarning = (h) => (dewLevel(h.temp, h.dew, h.rh) ?? 0) >= 3;

/* ---------- Open-Meteo → hour rows (shared shape) ---------- */

/** Index an Open-Meteo hourly block by epoch-ms timestamp (needs timeformat=unixtime). */
export function byTime(block, fields) {
  const map = new Map();
  if (!block?.hourly?.time) return map;
  block.hourly.time.forEach((t, i) => {
    const row = {};
    for (const [key, field] of Object.entries(fields)) row[key] = block.hourly[field]?.[i] ?? null;
    map.set(t * 1000, row);
  });
  return map;
}

export const FORECAST_HOURLY = [
  "cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high",
  "temperature_2m", "dew_point_2m", "relative_humidity_2m", "wind_speed_10m", "wind_gusts_10m",
  "wind_speed_250hPa",
];
export const AIR_HOURLY = ["aerosol_optical_depth", "dust"];

/** Build hour rows from an Open-Meteo forecast (and optional air-quality) response. */
export function hoursFrom(forecast, air = null) {
  const h = forecast.hourly;
  const airMap = byTime(air, { aod: "aerosol_optical_depth", dust: "dust" });
  return h.time.map((t, i) => {
    const ms = t * 1000;
    const a = airMap.get(ms) || {};
    return {
      t: ms,
      cloud: h.cloud_cover?.[i] ?? null,
      low: h.cloud_cover_low?.[i] ?? null,
      mid: h.cloud_cover_mid?.[i] ?? null,
      high: h.cloud_cover_high?.[i] ?? null,
      temp: h.temperature_2m?.[i] ?? null,
      dew: h.dew_point_2m?.[i] ?? null,
      rh: h.relative_humidity_2m?.[i] ?? null,
      wind: h.wind_speed_10m?.[i] ?? null,
      gust: h.wind_gusts_10m?.[i] ?? null,
      jet: h.wind_speed_250hPa?.[i] ?? null,
      aod: a.aod ?? null,
      dust: a.dust ?? null,
    };
  });
}

/* ---------- nights ---------- */

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Summarise one night (from astro.describeNight) over its averaging window:
 * astronomical darkness, or sunset→sunrise where full darkness never comes.
 * Hours count when their timestamp is within 30 min of the window.
 */
export function summarizeNight(n, hours) {
  const win = n.dark || n.night;
  const inWin = win
    ? hours.filter((h) => h.t >= win.start - HOUR / 2 && h.t <= win.end + HOUR / 2 && h.cloud != null)
    : [];
  const vals = (k) => inWin.map((h) => h[k]).filter((x) => x != null);
  const jets = vals("jet");
  const aods = vals("aod");
  const dusts = vals("dust");
  const jetMax = jets.length ? Math.max(...jets) : null;
  return {
    window: win,
    windowKind: n.dark ? "dark" : n.night ? "night" : "none",
    inWin,
    expected: win ? Math.max(1, Math.round((win.end - win.start) / HOUR) + 1) : 0,
    avg: mean(vals("cloud")),
    avgLow: mean(vals("low")),
    avgMid: mean(vals("mid")),
    avgHigh: mean(vals("high")),
    dewRisk: inWin.some(dewWarning),
    dewMaxLevel: inWin.length ? Math.max(...inWin.map((h) => dewLevel(h.temp, h.dew, h.rh) ?? 0)) : null,
    maxWind: inWin.length ? Math.max(...inWin.map((h) => h.gust ?? h.wind ?? 0)) : null,
    jetMax,
    // Night seeing is judged on the worst (fastest) jet during the window.
    seeing: seeingFromJet(jetMax),
    transp: transparency(aods.length >= inWin.length * 0.6 ? mean(aods) : null, dusts.length ? Math.max(...dusts) : null),
  };
}
