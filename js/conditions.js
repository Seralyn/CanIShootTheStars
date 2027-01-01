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

/* ---------- cloud right now, blended from independent models ---------- */

export const MODELS = [
  { id: "ecmwf_ifs025", name: "ECMWF" },
  { id: "gfs_seamless", name: "GFS" },
  { id: "icon_seamless", name: "ICON" },
  { id: "meteofrance_seamless", name: "Météo-France" },
];
export const MODEL_HOURLY = ["cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high"];
// What the page and the feed ask of each model.
export const MODEL_FIELDS = [...MODEL_HOURLY, "precipitation"];
/** Models further apart than this (percentage points) are "split". */
export const SPLIT_SPREAD = 40;

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Value of an hourly series at `ms`, interpolated between the hours either side. */
function valueAt(time, series, ms) {
  if (!series) return null;
  const i = time.findLastIndex((t) => t * 1000 <= ms);
  if (i < 0) return null;
  const a = series[i] ?? null, b = series[i + 1] ?? null;
  const f = (ms - time[i] * 1000) / HOUR;
  if (f >= 1) return null; // `ms` is past the end of the data
  return a == null || b == null ? a : a + (b - a) * f;
}

/**
 * Cloud cover at `ms`: the median of the models, so one model that is out of
 * step can't set the number. `block` is an Open-Meteo response for MODELS and
 * MODEL_HOURLY. With fewer than two models it returns `fallbackPct` alone.
 *
 * `thin` means the cloud is nearly all in the high layer, which is usually
 * wispy cirrus. It is a hint from cloud height: no model value here measures
 * how thick the cloud is.
 */
export function cloudNow(block, ms, fallbackPct = null) {
  const time = block?.hourly?.time || [];
  const rows = MODELS.map(({ id, name }) => {
    const [pct, low, mid, high] = MODEL_HOURLY.map((v) => valueAt(time, block?.hourly?.[`${v}_${id}`], ms));
    return { name, pct, low, mid, high };
  }).filter((r) => r.pct != null);
  if (rows.length < 2) return { pct: fallbackPct, min: null, max: null, split: false, thin: false, thick: null, models: rows.length };

  const pcts = rows.map((r) => r.pct);
  const pct = median(pcts), min = Math.min(...pcts), max = Math.max(...pcts);
  const layered = rows.filter((r) => r.low != null && r.mid != null && r.high != null);
  // Share covered by low and mid cloud, the kind that blocks the sky.
  const thick = layered.length >= 2 ? median(layered.map((r) => Math.max(r.low, r.mid))) : null;
  const thin = pct > 20 && layered.length >= 2 &&
    median(layered.map((r) => r.high)) > 20 &&
    thick <= 10;
  return { pct, min, max, split: max - min > SPLIT_SPREAD, thin, thick, models: rows.length };
}

/** Verdict for "right now": "go shoot" needs several models that roughly agree. */
export function verdictNow(c) {
  const v = verdict(c.pct);
  const unsure = c.split || c.models < 2;
  if (unsure && v.level != null && v.level <= 1) return { ...v, key: "warning", icon: "◐", label: "Maybe clear — check the sky" };
  if (c.thin && v.level === 4) return { ...v, key: "serious", icon: "☁", label: "Overcast, but likely thin" };
  return v;
}

/* ---------- rain, wind and fog ---------- */

// THE limits. 1 = take care, 2 = stop (the hour can't be part of a best window).
export const LIMITS = {
  rainPct: [20, 50],       // chance of rain in the hour, %
  gustKmh: [30, 45],       // strongest gust, km/h
  windKmh: [20, 30],       // steady wind, km/h
  visibilityM: [4000, 1000], // below this: mist, fog
};
const WET_MM = 0.1;

const step = (v, [care, stop]) => (v == null ? null : v >= stop ? 2 : v >= care ? 1 : 0);

/**
 * Rain for one hour. `risk` (%) is the higher of the forecast's rain chance and
 * the share of models that have rain, so neither can hide the other. Null when
 * there is no rain data at all. `word` is rain, snow or thunderstorm.
 */
export function rainFor({ pop, mm, code, modelMm = [] }) {
  const ms = modelMm.filter((x) => x != null);
  const amounts = ms.length ? ms : mm == null ? [] : [mm];
  const wet = amounts.filter((x) => x >= WET_MM).length;
  if (pop == null && !amounts.length) return null;
  const thunder = code >= 95;
  const snow = (code >= 71 && code <= 77) || code === 85 || code === 86;
  const risk = Math.max(pop ?? 0, amounts.length ? (100 * wet) / amounts.length : 0, thunder ? 60 : 0);
  return {
    risk, wet, models: ms.length,
    mm: amounts.length ? Math.max(...amounts) : null,
    word: thunder ? "thunderstorm" : snow ? "snow" : "rain",
  };
}

const isFogCode = (code) => code === 45 || code === 48;

/** Levels for an hour row: 0 fine, 1 take care, 2 stop, null no data. */
export function hazards(h) {
  const w = [step(h.wind, LIMITS.windKmh), step(h.gust, LIMITS.gustKmh)].filter((x) => x != null);
  const [mist, fog] = LIMITS.visibilityM;
  const v = h.vis == null ? null : h.vis < fog ? 2 : h.vis < mist ? 1 : 0;
  return {
    rain: h.rain ? step(h.rain.risk, LIMITS.rainPct) : null,
    wind: w.length ? Math.max(...w) : null,
    fog: isFogCode(h.fogCode) ? 2 : v ?? (h.fogCode == null ? null : 0),
  };
}
export const hazardStop = (h) => Object.values(hazards(h)).some((l) => l === 2);

/**
 * A night's rain, wind and fog, from its hour rows. Each has a grade:
 * 0 fine, 1 take care, 2 stops part of the night, 3 stops half of it or more.
 */
export function nightHazards(rows) {
  const out = {};
  for (const kind of ["rain", "wind", "fog"]) {
    const known = rows.map((h) => ({ h, l: hazards(h)[kind] })).filter((x) => x.l != null);
    const top = known.length ? Math.max(...known.map((x) => x.l)) : null;
    const hit = top ? known.filter((x) => x.l === top).map((x) => x.h) : [];
    out[kind] = {
      grade: top == null ? null : top < 2 ? top : hit.length >= known.length / 2 ? 3 : 2,
      hours: hit.map((h) => h.t),
    };
  }
  const worst = rows.filter((h) => h.rain).reduce((a, h) => (!a || h.rain.risk > a.rain.risk ? h : a), null);
  out.rain.risk = worst ? worst.rain.risk : null;
  out.rain.word = worst ? worst.rain.word : "rain";
  return out;
}

const SEVERITY = ["none", "good", "warning", "serious", "critical"];
const HAZARD_KEY = {
  rain: [null, "warning", "serious", "critical"],
  wind: [null, "warning", "warning", "critical"],
  fog: [null, "warning", "warning", "critical"],
};
const HAZARD_ICON = { rain: "☂", wind: "≋", fog: "≡" };
const HAZARD_TEXT = {
  rain: (w) => [null, `${w} possible`, `${w} for part of the night`, `${w} likely — skip it`],
  wind: () => [null, "gusty", "too windy for part of the night", "too windy — skip it"],
  fog: () => [null, "misty", "fog for part of the night", "fog likely — skip it"],
};
const cap = (s) => s[0].toUpperCase() + s.slice(1);

/**
 * Cloud verdict plus rain, wind and fog: the worse one wins, so a clear sky can't
 * hide rain. `haz` maps each kind to { grade, word?, text? }.
 */
export function shootVerdict(cloud, haz) {
  let top = null;
  for (const kind of ["rain", "wind", "fog"]) {
    const g = haz?.[kind]?.grade;
    if (!g) continue;
    const key = HAZARD_KEY[kind][g];
    if (!top || SEVERITY.indexOf(key) > SEVERITY.indexOf(top.key)) {
      top = { kind, key, text: haz[kind].text ?? HAZARD_TEXT[kind](haz[kind].word ?? "rain")[g], skip: g === 3 };
    }
  }
  if (!top || SEVERITY.indexOf(top.key) < SEVERITY.indexOf(cloud.key)) return { ...cloud, hazard: null };
  // "Clear, rain possible" says both; a stop speaks for itself.
  const both = !top.skip && (cloud.key === "good" || cloud.key === "warning");
  const label = both ? `${cloud.label.split(" — ")[0]}, ${top.text}` : cap(top.text);
  return { ...cloud, key: top.key, icon: HAZARD_ICON[top.kind], label, hazard: top.kind };
}

const SOON_H = 6;
/** Rain, wind and fog at `ms`, with a warning when one that stops a shoot is due within six hours. */
export function hazardsNow(hours, ms, fmt) {
  const i = hours.findLastIndex((h) => h.t <= ms);
  const row = hours[i];
  if (!row || ms - row.t >= HOUR) return { row: null, rain: {}, wind: {}, fog: {} };
  const l = hazards(row);
  const word = row.rain?.word;
  const now = (x, text) => (x === 2 ? { grade: 3, text } : { grade: x });
  const out = {
    row,
    rain: { ...now(l.rain, `${word} likely right now`), word },
    wind: now(l.wind, "too windy right now"),
    fog: now(l.fog, "fog likely right now"),
  };
  const next = hours.slice(i + 1).filter((h) => h.t <= ms + SOON_H * HOUR);
  for (const kind of ["rain", "wind", "fog"]) {
    const h = l[kind] === 2 ? null : next.find((x) => hazards(x)[kind] === 2);
    if (!h) continue;
    const what = { rain: `${h.rain?.word} likely`, wind: "too windy", fog: "fog likely" }[kind];
    out[kind] = { grade: 2, word: h.rain?.word, from: h.t, text: `${what} from ${fmt(h.t)}` };
  }
  return out;
}

/* ---------- seeing words ---------- */

// Knots: ≤25 great, ≤40 good, ≤60 alright, ≤80 not good, >80 terrible.
// Fast upper-level winds mean turbulence; ~30 m/s (58 kt) is the usual
// "seeing turns poor" rule of thumb.
export const jetLevel = (kmh) => (kmh == null ? null : level(kmh / KMH_PER_KT, [25, 40, 60, 80]));

function seeingResult(l, basis, arcsec, kmh) {
  const word = SEEING_WORDS[l];
  return {
    level: l, word, label: word[0].toUpperCase() + word.slice(1), key: LEVEL_STATUS[l],
    basis, arcsec: arcsec ?? null,
    jet: kmh ?? null, jetKt: kmh == null ? null : kmh / KMH_PER_KT,
  };
}

/** Seeing judged on jet-stream speed alone (fallback when there's no arcsec estimate). */
export function seeingFromJet(kmh) {
  const l = jetLevel(kmh);
  return l == null ? null : seeingResult(l, "jetStream", null, kmh);
}

// Arcseconds: ≤1.4 great, ≤1.8 good, ≤2.5 alright, ≤3.5 not good, >3.5 terrible.
// The estimate never goes below ≈1.2″ (ground-layer floor), so "great" means
// as good as a typical backyard gets.
export const arcsecLevel = (a) => level(a, [1.4, 1.8, 2.5, 3.5]);

/**
 * THE seeing word the site shows (and the feed sends). Based on the arcsecond
 * estimate when there is one (basis "arcsec"); otherwise falls back to the
 * jet-stream bins (basis "jetStream").
 */
export function seeingEstimate(arcsec, jetKmh) {
  const l = arcsecLevel(arcsec);
  if (l != null) return seeingResult(l, "arcsec", arcsec, jetKmh);
  return seeingFromJet(jetKmh);
}

/* ---------- seeing in arcseconds (Dewan optical-turbulence model) ---------- */

// Pressure levels used for the vertical profile (≈1.5 km to ≈20 km).
export const PL_LEVELS = [850, 700, 600, 500, 400, 300, 250, 200, 150, 100, 70, 50];
const PL_VARS = PL_LEVELS.flatMap((p) => [`temperature_${p}hPa`, `wind_speed_${p}hPa`, `wind_direction_${p}hPa`]);

// Calibration. Model levels are 1–2 km apart, so they smooth away the sharp
// wind shear that makes turbulence; SHEAR_GAIN restores it, and FREE_SCALE
// sets a calm free atmosphere (light jet) to ≈0.45″, a typical measured value.
const SHEAR_GAIN = 3;
const FREE_SCALE = 0.256;
// Outer scale cap: free-atmosphere eddies rarely exceed ~15–20 m; without a
// cap a single strongly sheared layer can produce absurd (10″+) values.
const Y_MAX = 3;
// Turbulence the model can't see at all: the boundary layer near the ground,
// the biggest single contributor at most amateur sites. Integrated Cn² in
// m^(1/3); 9e-13 alone ≈ 1.2″. It grows with near-surface wind.
const GROUND_CN2 = 9e-13;
const GROUND_WIND_REF = 8; // m/s at which the ground term doubles

/** Seeing FWHM (″, at 500 nm, zenith) from an integrated Cn² (m^(1/3)). */
export const cn2ToArcsec = (j) => 1.99e7 * Math.pow(j, 0.6);

/**
 * Free-atmosphere integrated Cn² from a model profile, after Dewan et al. (1993),
 * calibrated for coarse model levels (SHEAR_GAIN, FREE_SCALE above):
 *   Cn² = 2.8 · M² · L0^(4/3),  M = 79e-6 · P/T² · dθ/dz,
 *   L0^(4/3) = 0.1^(4/3) · 10^Y,  Y = 1.64 + 42·S (troposphere) or 0.506 + 50·S (stratosphere),
 * where S is the vertical shear of the horizontal wind (s⁻¹).
 * levels: [{ p hPa, t °C, ws km/h, wd °, z m }] ordered bottom → top.
 */
export function dewanCn2(levels) {
  let j = 0;
  for (let i = 0; i < levels.length - 1; i++) {
    const a = levels[i], b = levels[i + 1];
    const dz = b.z - a.z;
    if (!(dz > 0)) continue;
    const ta = a.t + 273.15, tb = b.t + 273.15;
    const tha = ta * Math.pow(1000 / a.p, 0.286), thb = tb * Math.pow(1000 / b.p, 0.286);
    const dthdz = (thb - tha) / dz;
    const pm = Math.sqrt(a.p * b.p), tm = (ta + tb) / 2;
    const m = 79e-6 * (pm / (tm * tm)) * dthdz;
    const uv = (x) => {
      const r = (x.wd * Math.PI) / 180, v = x.ws / 3.6;
      return [-v * Math.sin(r), -v * Math.cos(r)];
    };
    const [ua, va] = uv(a), [ub, vb] = uv(b);
    const shear = (SHEAR_GAIN * Math.hypot(ub - ua, vb - va)) / dz;
    const lapse = ((ta - tb) / dz) * 1000; // K/km
    const strat = pm < 400 && lapse < 2;
    const y = Math.min(Y_MAX, strat ? 0.506 + 50 * shear : 1.64 + 42 * shear);
    const l043 = Math.pow(0.1, 4 / 3) * Math.pow(10, y);
    j += 2.8 * m * m * l043 * dz;
  }
  return FREE_SCALE * j;
}

/**
 * Estimated seeing (″) for one hour. Needs the pressure-level profile,
 * surface pressure, 2 m temperature, site elevation and 10 m wind.
 * Returns null when the profile is incomplete.
 */
export function seeingArcsec({ profile, ps, t2m, elev, wind10 }) {
  if (!profile || ps == null || t2m == null) return null;
  // Heights from the hypsometric equation, starting at the ground.
  const R = 287.05, g = 9.80665;
  const lv = [];
  let zPrev = elev ?? 0, pPrev = ps, tPrev = t2m;
  for (const x of profile) {
    if (x.t == null || x.ws == null || x.wd == null) return null;
    if (x.p >= ps - 25) continue; // level below or at the ground
    const tm = (tPrev + x.t) / 2 + 273.15;
    const z = zPrev + ((R * tm) / g) * Math.log(pPrev / x.p);
    lv.push({ ...x, z });
    zPrev = z; pPrev = x.p; tPrev = x.t;
  }
  if (lv.length < 6) return null;
  const free = dewanCn2(lv);
  const w = (wind10 ?? 0) / 3.6;
  const ground = GROUND_CN2 * (1 + (w / GROUND_WIND_REF) ** 2);
  return cn2ToArcsec(free + ground);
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

// Light request: everything except the upper-air profile.
export const FORECAST_HOURLY = [
  "cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high",
  "temperature_2m", "dew_point_2m", "relative_humidity_2m", "wind_speed_10m", "wind_gusts_10m",
  "wind_speed_250hPa", "precipitation", "precipitation_probability", "weather_code", "visibility",
];
// Heavy request (fetched in parallel): the profile for the arcsec estimate.
// If it's slow or fails, seeing falls back to the jet-stream bins.
export const UPPER_HOURLY = ["surface_pressure", ...PL_VARS];
export const AIR_HOURLY = ["aerosol_optical_depth", "dust"];

/**
 * Build hour rows from an Open-Meteo forecast plus optional air-quality, upper-air
 * and model-comparison responses. Open-Meteo stamps rain with the END of its hour,
 * so the row for 21:00 takes the 22:00 value: the rain that falls 21:00–22:00.
 */
export function hoursFrom(forecast, air = null, upper = null, models = null) {
  const h = forecast.hourly;
  const airMap = byTime(air, { aod: "aerosol_optical_depth", dust: "dust" });
  const upperMap = byTime(upper, Object.fromEntries(UPPER_HOURLY.map((v) => [v, v])));
  const mmMap = byTime(models, Object.fromEntries(MODELS.map((m) => [m.id, `precipitation_${m.id}`])));
  return h.time.map((t, i) => {
    const ms = t * 1000;
    const a = airMap.get(ms) || {};
    const u = upperMap.get(ms);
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
      vis: h.visibility?.[i] ?? null,
      fogCode: h.weather_code?.[i] ?? null,
      rain: rainFor({
        pop: h.precipitation_probability?.[i + 1] ?? null,
        mm: h.precipitation?.[i + 1] ?? null,
        code: h.weather_code?.[i + 1] ?? null,
        modelMm: Object.values(mmMap.get(ms + HOUR) || {}),
      }),
      aod: a.aod ?? null,
      dust: a.dust ?? null,
      arcsec: !u ? null : seeingArcsec({
        profile: PL_LEVELS.map((p) => ({
          p,
          t: u[`temperature_${p}hPa`],
          ws: u[`wind_speed_${p}hPa`],
          wd: u[`wind_direction_${p}hPa`],
        })),
        ps: u.surface_pressure,
        t2m: h.temperature_2m?.[i] ?? null,
        elev: forecast.elevation ?? 0,
        wind10: h.wind_speed_10m?.[i] ?? null,
      }),
    };
  });
}

/* ---------- nights ---------- */

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Summarise one night (from astro.describeNight) over its averaging window:
 * astronomical darkness, or sunset→sunrise where full darkness never comes.
 * Hours count when their timestamp is within 30 min of the window.
 * With `nowMs`, rain, wind and fog only count from now on: a shower that has
 * already passed shouldn't spoil the rest of the night.
 */
export function summarizeNight(n, hours, nowMs = 0) {
  const win = n.dark || n.night;
  const inWin = win
    ? hours.filter((h) => h.t >= win.start - HOUR / 2 && h.t <= win.end + HOUR / 2 && h.cloud != null)
    : [];
  const ahead = inWin.filter((h) => h.t + HOUR > nowMs);
  const vals = (k) => inWin.map((h) => h[k]).filter((x) => x != null);
  const jets = vals("jet");
  const aods = vals("aod");
  const dusts = vals("dust");
  const jetMax = jets.length ? Math.max(...jets) : null;
  const arcs = inWin.filter((h) => h.arcsec != null);
  const sorted = arcs.map((h) => h.arcsec).sort((x, y) => x - y);
  const arcsecBest = arcs.length ? arcs.reduce((b, h) => (h.arcsec < b.arcsec ? h : b)) : null;
  return {
    window: win,
    windowKind: n.dark ? "dark" : n.night ? "night" : "none",
    inWin,
    expected: win ? Math.max(1, Math.round((win.end - win.start) / HOUR) + 1) : 0,
    avg: mean(vals("cloud")),
    avgLow: mean(vals("low")),
    avgMid: mean(vals("mid")),
    avgHigh: mean(vals("high")),
    haz: nightHazards(ahead.length ? ahead : inWin),
    dewRisk: inWin.some(dewWarning),
    dewMaxLevel: inWin.length ? Math.max(...inWin.map((h) => dewLevel(h.temp, h.dew, h.rh) ?? 0)) : null,
    maxWind: inWin.length ? Math.max(...inWin.map((h) => h.gust ?? h.wind ?? 0)) : null,
    jetMax,
    // Night seeing word: the typical (median) arcsec estimate over the window;
    // falls back to the fastest jet when there's no estimate.
    seeing: seeingEstimate(sorted.length ? sorted[Math.floor(sorted.length / 2)] : null, jetMax),
    arcsecMedian: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
    arcsecBest: arcsecBest ? { t: arcsecBest.t, arcsec: arcsecBest.arcsec } : null,
    transp: transparency(aods.length >= inWin.length * 0.6 ? mean(aods) : null, dusts.length ? Math.max(...dusts) : null),
  };
}
