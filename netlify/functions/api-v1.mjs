// Public JSON feed (v1) for apps such as PlanCapPro.
//   GET /api/v1/conditions?lat=41.39&lon=2.17
//   GET /api/v1/places?q=barcel
//   GET /api/v1/whereami
// Any other /api/… path answers a JSON 404 (except /api/lightpollution,
// which has its own function).
//
// Every judgement (seeing word, levels, dew, night averages) comes from
// js/conditions.js, the same module the page uses.
//
// Stability: within /api/v1/ fields are only ever added — never renamed,
// removed or changed in unit/meaning. Breaking changes go to /api/v2/.
//
// Open-Meteo: set OPEN_METEO_API_KEY to use the commercial "customer-" hosts;
// without it the free hosts are used.

import {
  DEW_WORDS, KMH_PER_KT, FORECAST_HOURLY, UPPER_HOURLY, AIR_HOURLY,
  MODELS, MODEL_FIELDS, cloudNow, hazards, verdict, verdictNow, shootVerdict, hazardsNow, cloudLevel, jetLevel, aodLevel, dewLevel, seeingEstimate, hoursFrom, summarizeNight,
} from "../../js/conditions.js";
import { describeNight } from "../../js/astro.js";

const HOUR = 3600 * 1000;
const PAST_H = 48;
const AHEAD_H = 84;            // ≥ 72 h required; 84 keeps the answer under 60 KB
const NIGHTS = 7;
const UPSTREAM_TIMEOUT = 8000;
const SITE = "https://canishootthestars.netlify.app";

/* ---------- helpers ---------- */

const dropNulls = (_k, v) => (v === null || v === undefined || Number.isNaN(v) ? undefined : v);

function send(status, body, cache) {
  return new Response(JSON.stringify({ version: 1, ...body }, dropNulls), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      ...cache,
    },
  });
}

const NO_STORE = { "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "no-store" };
const fail = (status, error, cache = NO_STORE) => send(status, { error }, cache);

function hosts() {
  const key = process.env.OPEN_METEO_API_KEY;
  const pre = key ? "customer-" : "";
  return {
    forecast: `https://${pre}api.open-meteo.com/v1/forecast`,
    air: `https://${pre}air-quality-api.open-meteo.com/v1/air-quality`,
    geo: `https://${pre}geocoding-api.open-meteo.com/v1/search`,
    key: key ? `&apikey=${encodeURIComponent(key)}` : "",
  };
}

async function upstream(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT) });
  if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
  const body = await res.json();
  if (body?.error) throw new Error(body.reason || "upstream error");
  return body;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const isoMinute = (ms) => iso(Math.round(ms / 60000) * 60000);
const r0 = (x) => (x == null ? null : Math.round(x));
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

function parseCoord(v, max) {
  if (v == null || v.trim() === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || Math.abs(n) > max) return null;
  return Math.round(n * 100) / 100;
}

/* ---------- /api/v1/conditions ---------- */

function hourEntry(h) {
  const seeing = seeingEstimate(h.arcsec, h.jet);
  const dl = dewLevel(h.temp, h.dew, h.rh);
  const hz = hazards(h);
  return {
    time: iso(h.t),
    seeing: seeing?.word,
    seeingBasis: seeing?.basis,          // "arcsec" (from seeingArcsec) or "jetStream" (fallback)
    seeingArcsec: r1(h.arcsec),
    jetStreamKt: r0(h.jet == null ? null : h.jet / KMH_PER_KT),
    aod: r2(h.aod),
    cloudCoverPct: r0(h.cloud),
    cloudLowPct: r0(h.low),
    cloudMidPct: r0(h.mid),
    cloudHighPct: r0(h.high),
    temperatureC: r1(h.temp),
    dewPointC: r1(h.dew),
    dewPointSpreadC: h.temp != null && h.dew != null ? r1(h.temp - h.dew) : null,
    humidityPct: r0(h.rh),
    dewRisk: dl == null ? null : DEW_WORDS[dl],
    windKmh: r0(h.wind),
    windGustKmh: r0(h.gust),
    rainRiskPct: r0(h.rain?.risk),
    rainMm: r1(h.rain?.mm),
    visibilityKm: h.vis == null ? null : r1(h.vis / 1000),
    // 0 fine, 1 take care, 2 stops a shoot.
    hazards: { rain: hz.rain, wind: hz.wind, fog: hz.fog },
    levels: {
      seeing: seeing?.level,
      jetStream: jetLevel(h.jet),
      aod: aodLevel(h.aod, h.dust),
      cloudCover: cloudLevel(h.cloud),
      dew: dl,
    },
  };
}

// The page's big "right now" number. New fields beside cloudCoverPct, which keeps
// its v1 meaning (Open-Meteo's automatic model pick). Absent without ≥ 2 models.
function blendEntry(c) {
  if (c.pct == null) return {};
  return {
    cloudBlendPct: r0(c.pct),
    cloudBlendMinPct: r0(c.min),
    cloudBlendMaxPct: r0(c.max),
    cloudModelsSplit: c.split,
    cloudLikelyThin: c.thin,
    cloudBlendLevel: cloudLevel(c.pct),
  };
}

// The page's verdict: cloud with rain, wind and fog counted in.
const shootEntry = (v) => ({ status: v.key, label: v.label, hazard: v.hazard });

async function conditions(url) {
  const lat = parseCoord(url.searchParams.get("lat"), 90);
  const lon = parseCoord(url.searchParams.get("lon"), 180);
  if (lat == null || lon == null) return fail(400, "lat and lon must be decimal degrees");

  const H = hosts();
  const common = `latitude=${lat}&longitude=${lon}&timezone=auto&timeformat=unixtime&past_days=2${H.key}`;
  // Four calls in parallel: the light forecast (required), the upper-air profile
  // for the arcsec seeing estimate, air quality and the model comparison (optional).
  const [fc, up, aq, md] = await Promise.allSettled([
    upstream(`${H.forecast}?${common}&hourly=${FORECAST_HOURLY.join(",")}&daily=sunrise&forecast_days=${NIGHTS + 1}`),
    // Profile only as far as `hourly` reaches (4 days): keeps this heavy call fast.
    // Later nights fall back to jet-stream seeing (seeingBasis "jetStream").
    upstream(`${H.forecast}?${common}&hourly=${UPPER_HOURLY.join(",")}&forecast_days=4`),
    upstream(`${H.air}?${common}&hourly=${AIR_HOURLY.join(",")}&forecast_days=5`),
    upstream(`${H.forecast}?latitude=${lat}&longitude=${lon}&timezone=auto&timeformat=unixtime${H.key}` +
      `&hourly=${MODEL_FIELDS.join(",")}&models=${MODELS.map((m) => m.id).join(",")}&forecast_days=${NIGHTS + 1}`),
  ]);
  if (fc.status === "rejected") return fail(502, "upstream unavailable");
  const forecast = fc.value;
  const upper = up.status === "fulfilled" ? up.value : null;
  const air = aq.status === "fulfilled" ? aq.value : null;

  const models = md.status === "fulfilled" ? md.value : null;
  const nowMs = Date.now();
  const thisHour = Math.floor(nowMs / HOUR) * HOUR;
  const hours = hoursFrom(forecast, air, upper, models);
  // First hour at most 48 h old (so 47–48 h back), last at least 72 h ahead.
  const hourly = hours.filter((h) => h.t >= nowMs - PAST_H * HOUR && h.t <= thisHour + AHEAD_H * HOUR);
  const localTime = new Intl.DateTimeFormat("en-GB", { timeZone: forecast.timezone || "UTC", hour: "2-digit", minute: "2-digit" });
  const nowCloud = cloudNow(models, nowMs);
  const nowRow = hours.find((h) => h.t === thisHour);

  const tz = forecast.timezone || "UTC";
  const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const nights = (forecast.daily?.time || [])
    .map((midnight) => {
      const noon = midnight * 1000 + 12 * HOUR;
      const n = describeNight(noon, lat, lon);
      const s = summarizeNight(n, hours, nowMs);
      return { n, s, noon };
    })
    .filter(({ n, s }) => n.night && n.night.end > nowMs && s.avg != null)
    .slice(0, NIGHTS)
    .map(({ n, s, noon }) => ({
      date: localDate.format(noon),
      darkStart: n.dark ? isoMinute(n.dark.start) : null,
      darkEnd: n.dark ? isoMinute(n.dark.end) : null,
      cloudCoverPct: r0(s.avg),
      seeing: s.seeing?.word,
      seeingBasis: s.seeing?.basis,
      level: cloudLevel(s.avg),
      // Additions beyond the original brief (v1 only ever adds fields):
      averagedOver: s.windowKind,                     // "dark" (astro darkness) or "night" (sunset→sunrise)
      sunset: isoMinute(n.night.start),
      sunrise: isoMinute(n.night.end),
      seeingLevel: s.seeing?.level,
      seeingArcsec: r1(s.arcsecMedian),                 // median estimated seeing during the window
      seeingArcsecBest: r1(s.arcsecBest?.arcsec),
      seeingArcsecBestTime: s.arcsecBest ? iso(s.arcsecBest.t) : null,
      jetStreamMaxKt: r0(s.jetMax == null ? null : s.jetMax / KMH_PER_KT),
      dewRisk: s.dewMaxLevel == null ? null : DEW_WORDS[s.dewMaxLevel],
      rainRiskPct: r0(s.haz.rain.risk),
      windGustMaxKmh: r0(s.maxWind),
      // 0 fine, 1 take care, 2 stops part of the night, 3 stops half of it or more.
      hazards: { rain: s.haz.rain.grade, wind: s.haz.wind.grade, fog: s.haz.fog.grade },
      shoot: shootEntry(shootVerdict(verdict(s.avg), s.haz)),
      moonIlluminationPct: r0(n.moon.fraction * 100),
    }));

  const issued = nowMs;
  return send(200, {
    issued: iso(issued),
    nextUpdate: iso(issued + 30 * 60 * 1000),
    location: { lat, lon, elevationM: r0(forecast.elevation), timezone: tz },
    attribution: "Weather data by Open-Meteo.com (CC BY 4.0); air quality by CAMS",
    siteUrl: `${SITE}/?lat=${lat}&lon=${lon}`,
    now: nowRow ? {
      ...hourEntry(nowRow), ...blendEntry(nowCloud),
      // The page's verdict. Without a blend it falls back to the automatic pick.
      shoot: shootEntry(shootVerdict(
        verdictNow(nowCloud.pct == null ? { ...nowCloud, pct: nowRow.cloud } : nowCloud),
        hazardsNow(hours, nowMs, (ms) => localTime.format(ms)))),
    } : null,
    hourly: hourly.map(hourEntry),
    nights,
  }, upper && air && models ? {
    "Cache-Control": "public, max-age=600",
    // No stale-while-revalidate: Netlify's cache was seen serving an expired
    // answer for a *different* lat/lon while revalidating a new one.
    "Netlify-CDN-Cache-Control": "public, durable, max-age=1800",
    "Netlify-Vary": "query=lat|lon",
  } : {
    // Partial answer (profile, air quality or models missing): cache briefly so a retry fills it in.
    "Cache-Control": "public, max-age=120",
    "Netlify-CDN-Cache-Control": "public, max-age=300",
    "Netlify-Vary": "query=lat|lon",
  });
}

/* ---------- /api/v1/places ---------- */

async function places(url) {
  const q = (url.searchParams.get("q") || "").trim();
  if (q.length < 2) return fail(400, "q must be at least 2 characters");
  const H = hosts();
  let body;
  try {
    body = await upstream(`${H.geo}?name=${encodeURIComponent(q)}&count=10&language=en&format=json${H.key}`);
  } catch {
    return fail(502, "upstream unavailable");
  }
  const results = (body.results || []).slice(0, 10).map((r) => ({
    name: r.name,
    admin1: r.admin1,
    country: r.country,
    countryCode: r.country_code,
    lat: r.latitude,
    lon: r.longitude,
    elevationM: r0(r.elevation),
    timezone: r.timezone,
    population: r.population,
  }));
  return send(200, { results }, {
    "Cache-Control": "public, max-age=3600",
    "Netlify-CDN-Cache-Control": "public, durable, max-age=86400",
    "Netlify-Vary": "query=q",
  });
}

/* ---------- /api/v1/whereami ---------- */

function whereami(context) {
  const g = context?.geo || {};
  const PRIVATE = { "Cache-Control": "private, no-store", "Netlify-CDN-Cache-Control": "no-store" };
  if (!Number.isFinite(g.latitude) || !Number.isFinite(g.longitude)) return fail(404, "unknown", PRIVATE);
  return send(200, {
    lat: Math.round(g.latitude * 100) / 100,
    lon: Math.round(g.longitude * 100) / 100,
    city: g.city,
    region: g.subdivision?.name,
    countryCode: g.country?.code,
    timezone: g.timezone,
    accuracy: "city",
  }, PRIVATE);
}

/* ---------- router ---------- */

export default async (req, context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (req.method !== "GET" && req.method !== "HEAD") return fail(405, "method not allowed");
  try {
    if (path === "/api/v1/conditions") return await conditions(url);
    if (path === "/api/v1/places") return await places(url);
    if (path === "/api/v1/whereami") return whereami(context);
  } catch {
    return fail(502, "upstream unavailable");
  }
  return fail(404, "not found", { "Cache-Control": "public, max-age=60", "Netlify-CDN-Cache-Control": "public, max-age=60" });
};

export const config = {
  path: "/api/*",
  excludedPath: ["/api/lightpollution"],
};

