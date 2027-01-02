import { describeNight, moonAltitude, sunAltitude, moonIllumination } from "./astro.js";
import {
  MODELS, MODEL_FIELDS, SPLIT_SPREAD, LIMITS, hazards, hazardStop, hazardsNow, shootVerdict, cloudNow, verdictNow, verdict,
  seeingEstimate, transparency, dewLevel, dewWarning, DEW_WORDS,
  byTime, hoursFrom, summarizeNight, FORECAST_HOURLY, UPPER_HOURLY, AIR_HOURLY, KMH_PER_KT,
} from "./conditions.js";
import { createSky } from "./sky.js";
import {
  atlasZone, BORTLE, BORTLE_COLORS, BORTLE_SOLID, SQM_EDGES, SQM_MIN, SQM_MAX,
  sqmColor, zoneSqmRange, compassName, drawSkyDisc,
} from "./bortle.js";

const HOUR = 3600 * 1000;
const FORECAST_DAYS = 10;
const REFRESH_MS = 15 * 60 * 1000;

const $ = (sel) => document.querySelector(sel);
const state = { place: null, data: null, nights: [], selected: 0, tz: "UTC", lp: { atlas: null, atlasStatus: "idle", dss: null, dssStatus: "idle" } };

/* ---------- helpers ---------- */

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

async function getJSON(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const fmtTime = (ms) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: state.tz, hour: "2-digit", minute: "2-digit" }).format(ms);
const fmtHour = (ms) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: state.tz, hour: "2-digit" }).format(ms) + "h";
const fmtDay = (ms, opts) => new Intl.DateTimeFormat("en-GB", { timeZone: state.tz, ...opts }).format(ms);
const range = (r) => (r ? `${fmtTime(r.start)}–${fmtTime(r.end)}` : "—");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/* ---------- location ---------- */

async function locateByIP() {
  const sources = [
    async () => {
      const j = await getJSON("https://ipapi.co/json/");
      if (j.error || j.latitude == null) throw new Error("ipapi failed");
      return { lat: j.latitude, lon: j.longitude, name: [j.city, j.country_name].filter(Boolean).join(", ") };
    },
    async () => {
      const j = await getJSON("https://get.geojs.io/v1/ip/geo.json");
      return { lat: +j.latitude, lon: +j.longitude, name: [j.city, j.country].filter(Boolean).join(", ") };
    },
  ];
  for (const src of sources) {
    try {
      const p = await src();
      if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) return { ...p, source: "ip" };
    } catch { /* try next */ }
  }
  // Last resort so the page is never empty.
  return { lat: 41.3874, lon: 2.1686, name: "Barcelona, Spain", source: "fallback" };
}

async function reverseName(lat, lon) {
  try {
    const j = await getJSON(
      `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`
    );
    return [j.city || j.locality, j.countryName].filter(Boolean).join(", ") || null;
  } catch {
    return null;
  }
}

function placeFromURL() {
  const q = new URLSearchParams(location.search);
  const lat = parseFloat(q.get("lat"));
  const lon = parseFloat(q.get("lon"));
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    return { lat, lon, name: q.get("name") || `${lat.toFixed(2)}, ${lon.toFixed(2)}`, source: "url" };
  }
  return null;
}

function setPlace(place, { pushURL = true } = {}) {
  state.place = place;
  if (pushURL) {
    const url = new URL(location.href);
    if (place.source === "ip" || place.source === "fallback") {
      url.search = "";
    } else {
      url.searchParams.set("lat", place.lat.toFixed(4));
      url.searchParams.set("lon", place.lon.toFixed(4));
      url.searchParams.set("name", place.name);
    }
    history.replaceState(null, "", url);
  }
  loadBortle();
  load();
}

/* ---------- forecast ---------- */

async function fetchForecast({ lat, lon }) {
  const hourly = FORECAST_HOURLY.join(",");
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=cloud_cover,temperature_2m,relative_humidity_2m,wind_speed_10m` +
    `&hourly=${hourly}&daily=sunrise&timezone=auto&timeformat=unixtime` +
    `&past_days=1&forecast_days=${FORECAST_DAYS}`;
  return getJSON(url, 12000);
}

// Upper-air profile for the arcsec seeing estimate (heavier, so fetched in parallel).
function fetchUpper({ lat, lon }) {
  return getJSON(
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&hourly=${UPPER_HOURLY.join(",")}&timezone=auto&timeformat=unixtime` +
    `&past_days=1&forecast_days=${FORECAST_DAYS}`, 20000);
}

// Independent weather models, to show how much the forecast can be trusted.
function fetchModels({ lat, lon }) {
  return getJSON(
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${MODEL_FIELDS.join(",")}` +
    `&models=${MODELS.map((m) => m.id).join(",")}&timezone=auto&timeformat=unixtime` +
    `&past_days=1&forecast_days=${FORECAST_DAYS}`, 15000);
}

// Aerosols & desert dust (CAMS), ~5 days ahead: sky transparency.
function fetchAir({ lat, lon }) {
  return getJSON(
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}` +
    `&hourly=${AIR_HOURLY.join(",")}&timezone=auto&timeformat=unixtime&past_days=1&forecast_days=7`, 15000);
}

function buildHours(data, models = null, air = null, upper = null) {
  const modelMap = byTime(models, Object.fromEntries(MODELS.map((m) => [m.name, `cloud_cover_${m.id}`])));
  return hoursFrom(data, air, upper, models).map((h) => {
    const m = modelMap.get(h.t) || {};
    const vals = Object.values(m).filter((v) => v != null);
    return {
      ...h,
      models: m,
      modelMin: vals.length >= 2 ? Math.min(...vals) : null,
      modelMax: vals.length >= 2 ? Math.max(...vals) : null,
    };
  });
}

/* ---------- night-level judgements ---------- */

const CLEAR_MAX = 30;        // % cloud that still counts as "clear enough" for an hour
const DIM_MOON = 0.25;       // moon fraction that barely matters

/** How far apart the models are on this night's average. */
function confidence(modelAvgs) {
  const vals = Object.values(modelAvgs);
  if (vals.length < 2) return null;
  const lo = Math.min(...vals), hi = Math.max(...vals), spread = hi - lo;
  if (spread <= 20) return { key: "good", label: "Models agree", lo, hi, spread };
  if (spread <= SPLIT_SPREAD) return { key: "warning", label: "Models differ", lo, hi, spread };
  return { key: "critical", label: "Models split", lo, hi, spread };
}

/**
 * Every stretch of an hour or more inside astronomical darkness, in time order,
 * that is clear, free of rain, strong wind and fog, and, if `needDarkMoon`,
 * has the moon down or dim. `hours` are the forecast hours that earned it.
 */
function goodWindows(n, rows, needDarkMoon) {
  if (!n.dark) return [];
  const { lat, lon } = state.place;
  const dimMoon = n.moon.fraction <= DIM_MOON;
  const ok = (h) => h.t >= n.dark.start - HOUR / 2 && h.t <= n.dark.end + HOUR / 2 &&
    h.cloud != null && h.cloud <= CLEAR_MAX && !hazardStop(h) &&
    (!needDarkMoon || dimMoon || moonAltitude(h.t, lat, lon) <= 0);
  // Rain and wind cover the whole hour after their time, so a window can't start inside one.
  const stopped = new Set(rows.filter(hazardStop).map((h) => h.t));
  const found = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    let start = Math.max(run[0].t - (stopped.has(run[0].t - HOUR) ? 0 : HOUR / 2), n.dark.start);
    let end = Math.min(run.at(-1).t + HOUR / 2, n.dark.end);
    // Hourly samples are coarse: trim to the exact moonrise/moonset.
    if (needDarkMoon && !dimMoon) {
      for (const m of n.moonUp) {
        if (m.start >= end || m.end <= start) continue;
        if (m.start > start) end = Math.min(end, m.start);
        else start = Math.max(start, m.end);
      }
    }
    if (end - start >= HOUR) {
      const inside = run.filter((h) => h.t < end);
      const care = (kind) => inside.some((h) => hazards(h)[kind] === 1);
      found.push({
        start, end, moonFree: needDarkMoon, hours: new Set(inside.map((h) => h.t)),
        notes: [care("rain") && "rain possible", care("wind") && "gusty", care("fog") && "misty"].filter(Boolean),
      });
    }
    run = [];
  };
  for (const h of rows) {
    if (ok(h) && (!run.length || h.t - run.at(-1).t === HOUR)) run.push(h);
    else { flush(); if (ok(h)) run.push(h); }
  }
  flush();
  return found;
}

function buildNights(data, hours) {
  const { lat, lon } = state.place;
  const now = Date.now();
  const lastHour = hours.at(-1)?.t ?? 0;

  return data.daily.time
    .map((midnight) => {
      const noon = midnight * 1000 + 12 * HOUR;
      const n = describeNight(noon, lat, lon);
      // Shared with the JSON feed: window, averages, dew, seeing, transparency.
      const sum = summarizeNight(n, hours, now);
      const { inWin, window: win, expected } = sum;
      const modelAvgs = {};
      for (const m of MODELS) {
        const v = inWin.map((h) => h.models[m.name]).filter((x) => x != null);
        if (v.length >= Math.max(1, inWin.length * 0.6)) modelAvgs[m.name] = avg(v);
      }
      const nightHours = n.night ? hours.filter((h) => h.t >= n.night.start - HOUR && h.t <= n.night.end + HOUR) : [];
      const moonFree = goodWindows(n, nightHours, true);
      const allWindows = moonFree.length ? moonFree : goodWindows(n, nightHours, false);
      // Tonight, a stretch that has already ended is no use any more.
      const windows = allWindows.filter((w) => w.end > now);
      const length = (w) => w.end - w.start;
      const moonUpDarkMs = n.dark
        ? n.moonUp.reduce((s, r) => s + Math.max(0, Math.min(r.end, n.dark.end) - Math.max(r.start, n.dark.start)), 0)
        : 0;
      return {
        noon,
        ...n,
        ...sum,
        partial: win ? inWin.length < expected * 0.6 || win.end > lastHour + HOUR : false,
        moonDarkShare: n.dark ? moonUpDarkMs / (n.dark.end - n.dark.start) : 0,
        modelAvgs,
        conf: confidence(modelAvgs),
        windows,
        windowsOver: allWindows.length > 0 && !windows.length,
        best: windows.reduce((a, w) => (!a || length(w) > length(a) ? w : a), null),
      };
    })
    // Drop nights that are already over (past_days=1 lets us keep a night in progress).
    .filter((n) => !n.night || n.night.end > now)
    .filter((n) => n.avg != null || !n.night)
    .slice(0, FORECAST_DAYS);
}

/* ---------- live sky ---------- */

const sky = createSky($("#hero-sky"));

/** Paint the sky that matches the big number, at this place's time of day. */
function renderSky(cloud) {
  const now = Date.now(), { lat, lon } = state.place;
  const moonUp = Math.max(0, Math.min(1, moonAltitude(now, lat, lon) / 20));
  sky.set({
    pct: cloud.pct, thickPct: cloud.thick,
    sunAlt: sunAltitude(now, lat, lon), moonlight: moonUp * moonIllumination(now).fraction,
  });
  fitSky();
}

// The top-section sky ends a little below the place name.
function fitSky() {
  const end = $("p.hero-place").getBoundingClientRect().bottom + window.scrollY + 70;
  $("#hero-sky").style.setProperty("--sky-h", `${Math.round(end)}px`);
}
new ResizeObserver(fitSky).observe($("#hero"));

/* ---------- rendering ---------- */

function renderHero() {
  const { data, place, nights } = state;
  const cloud = cloudNow(state.models, Date.now(), data.current?.cloud_cover ?? null);
  const pct = cloud.pct;
  const wx = hazardsNow(state.hours, Date.now(), fmtTime);
  const v = shootVerdict(verdictNow(cloud), wx);
  renderSky(cloud);
  $("#hero-wx").innerHTML = nowWeather(wx);
  const hero = $("#hero");
  hero.dataset.status = v.key;
  $("#hero-value").textContent = pct == null ? "—" : Math.round(pct);
  $("#hero-verdict").innerHTML = `<span class="status-icon" aria-hidden="true">${v.icon}</span> ${esc(v.label)}`;
  $("#hero-range").textContent = cloud.split
    ? `Models split: ${Math.round(cloud.min)}–${Math.round(cloud.max)}%`
    : pct != null && cloud.models < 2 ? "From one forecast only: couldn’t compare models" : "";
  $("#hero-thin").textContent = cloud.thin ? "Likely thin, high cloud: the Moon and bright planets may show through" : "";
  $("#hero-place").textContent = place.name;
  $("#hero-source").textContent =
    place.source === "ip" ? "via your IP" :
    place.source === "fallback" ? "couldn’t detect your location" :
    place.source === "gps" ? "via device GPS" : "";
  const asOf = data.current?.time ? fmtTime(data.current.time * 1000) : "";
  $("#hero-asof").textContent = asOf ? `Now, ${asOf} local` : "";

  const t = nights[0];
  const tonight = $("#tonight");
  if (!t) { tonight.hidden = true; return; }
  tonight.hidden = false;
  const tv = shootVerdict(verdict(t.avg), t.haz);
  const label = t.night && t.night.start <= Date.now() ? "Tonight (in progress)" : "Tonight";
  tonight.innerHTML = `
    <div class="stat"><span class="stat-k">${label}</span>
      <span class="stat-v"><span class="chip" data-status="${tv.key}"><span aria-hidden="true">${tv.icon}</span> ${t.avg == null ? "—" : Math.round(t.avg) + "%"}</span></span>
      <span class="stat-s">⏱ ${esc(noWindowText(t, true) || windowsShort(t).join(" · "))}${t.conf ? ` · <span class="conf" data-status="${t.conf.key}">${esc(t.conf.label.toLowerCase())}</span>` : ""}</span></div>
    <div class="stat"><span class="stat-k">Rain tonight</span>
      <span class="stat-v" data-status="${hazKey("rain", t.haz)}">${rainIcon(t.haz.rain)} ${esc(rainShort(t.haz.rain))}</span>
      <span class="stat-s">${esc(rainNote(t.haz.rain))}</span></div>
    <div class="stat"><span class="stat-k">Wind tonight</span>
      <span class="stat-v" data-status="${hazKey("wind", t.haz)}">💨 ${t.maxWind == null ? "—" : `${Math.round(t.maxWind)} km/h`}</span>
      <span class="stat-s">${esc(windNote(t.haz.wind))}${t.haz.fog.grade ? ` · 🌁 ${esc(fogNote(t.haz.fog))}` : ""}</span></div>
    <div class="stat"><span class="stat-k">Astro dark</span>
      <span class="stat-v">${t.dark ? range(t.dark) : "none"}</span>
      <span class="stat-s">sunset ${t.night ? fmtTime(t.night.start) : "—"} · sunrise ${t.night ? fmtTime(t.night.end) : "—"}</span></div>
    <div class="stat"><span class="stat-k">Moon</span>
      <span class="stat-v">${t.moon.icon} ${Math.round(t.moon.fraction * 100)}%</span>
      <span class="stat-s">${moonUpText(t)}</span></div>
    <button type="button" class="stat stat-bortle" id="bortle-slot" aria-haspopup="dialog" aria-controls="bortle-panel"></button>`;
  renderBortle();
}

/* ---------- rain, wind and fog wording ---------- */

const GRADE_KEY = ["good", "warning", "serious", "critical"];
const hazKey = (kind, haz) => (haz[kind].grade == null ? "none" : GRADE_KEY[haz[kind].grade]);

/** "01:00–03:00", or "on and off 22:00–04:00" when the hours have gaps. */
function spanText(hours) {
  if (!hours.length) return "";
  const gaps = hours.some((t, i) => i && t - hours[i - 1] > HOUR);
  return `${gaps ? "on and off " : ""}${fmtTime(hours[0])}–${fmtTime(hours.at(-1) + HOUR)}`;
}
const rainIcon = (r) => (r.grade ? { rain: "🌧", snow: "🌨", thunderstorm: "⛈" }[r.word] : "🌂");
const rainShort = (r) => (r.grade == null ? "No data" : r.grade === 0 ? "No rain" : `${Math.round(r.risk)}%`);
const rainNote = (r) => r.grade == null ? "rain forecast unavailable"
  : r.grade === 0 ? (r.risk >= 1 ? `chance ${Math.round(r.risk)}% at most` : "none forecast in the dark hours")
  : `${r.word} ${r.grade === 1 ? "possible" : "likely"} ${spanText(r.hours)}`;
const windNote = (w) => w.grade == null ? "strongest gust" : w.grade === 0 ? "strongest gust, calm enough"
  : `${w.grade === 1 ? "gusty" : "too windy"} ${spanText(w.hours)}`;
const fogNote = (f) => `${f.grade === 1 ? "mist" : "fog"} ${spanText(f.hours)}`;

/** The line under the big number: rain or not, wind, and fog if there is any. */
function nowWeather({ row, rain, wind, fog }) {
  if (!row) return "";
  const l = hazards(row);
  const item = (lvl, text) => `<span data-level="${lvl ?? 0}">${text}</span>`;
  const r = row.rain;
  return [
    !r ? "" : l.rain === 0 && !rain.from
      ? item(0, "🌂 No rain")
      : item(l.rain || 1, rain.from && l.rain === 0
        ? `🌂 Dry now, ${esc(rain.text)}`
        : `${rainIcon({ grade: 1, word: r.word })} ${cap(r.word)} ${Math.round(r.risk)}%`),
    row.wind == null ? "" : item(l.wind || (wind.from ? 1 : 0), `💨 ${Math.round(row.wind)} km/h${row.gust != null ? `, gusts ${Math.round(row.gust)}` : ""}${wind.from ? `, ${esc(wind.text)}` : ""}`),
    fog.from ? item(1, `🌁 ${esc(cap(fog.text))}`) : l.fog ? item(l.fog, l.fog === 2 ? "🌁 Fog" : "🌁 Mist") : "",
  ].filter(Boolean).join("");
}
const cap = (s) => s[0].toUpperCase() + s.slice(1);

/** Why a night has no good window, or "" when it has one. */
function noWindowText(n, short = false) {
  if (!n.dark) return short ? "no astro dark" : "No astronomical darkness tonight";
  if (n.best) return "";
  if (n.windowsOver) return short ? "clear stretch is over" : "The clear stretch is over";
  return short ? "no clear dark window" : "No clear stretch during darkness";
}

const windowSpan = (w) => `${fmtTime(w.start)}–${fmtTime(w.end)}`;
const windowNotes = (n, w) => [
  n.windows.length > 1 && w === n.best && "longest", !w.moonFree && "moon up", ...w.notes].filter(Boolean);

/** Each window as short text, such as "19:15–22:30 (gusty)". */
function windowsShort(n) {
  return n.windows.map((w) => {
    const notes = windowNotes(n, w);
    return windowSpan(w) + (notes.length ? ` (${notes.join(", ")})` : "");
  });
}

function windowLength(w) {
  const min = Math.round((w.end - w.start) / 60000);
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

function confText(c) {
  return c ? `${c.label} (${Math.round(c.lo)}–${Math.round(c.hi)}%)` : "";
}

function coreText(n) {
  if (!n.dark) return "No astronomical darkness";
  if (!n.core) return "Below 10° during darkness";
  return `${fmtTime(n.core.start)}–${fmtTime(n.core.end)}, up to ${Math.round(n.core.maxAlt)}°`;
}

function moonUpText(n) {
  if (!n.night) return n.moon.name;
  if (!n.moonUp.length) return "below horizon all night";
  return "up " + n.moonUp.map(range).join(", ");
}

function renderDays() {
  const list = $("#days");
  list.innerHTML = state.nights
    .map((n, i) => {
      const v = shootVerdict(verdict(n.avg), n.haz);
      const isToday = i === 0;
      const weekday = isToday ? "Tonight" : fmtDay(n.noon, { weekday: "short" });
      const date = fmtDay(n.noon, { day: "numeric", month: "short" });
      const pct = n.avg == null ? "—" : `${Math.round(n.avg)}<small>%</small>`;
      const flags = [
        n.dewRisk ? `<span title="High dew risk — bring a dew heater">💧</span>` : "",
        n.moon.fraction > 0.5 && n.moonDarkShare > 0.5 ? `<span title="Bright moon up for most of the dark hours">🌝</span>` : "",
        n.transp && n.transp.level >= 2 ? `<span title="Transparency: ${n.transp.label.toLowerCase()} (aerosol depth ${n.transp.aod.toFixed(2)}${n.transp.dusty ? ", Saharan dust" : ""})">🌫️</span>` : "",
        n.seeing?.level >= 4 ? `<span title="Terrible seeing likely: ${n.seeing.arcsec != null ? `≈${n.seeing.arcsec.toFixed(1)}″` : ""}${n.jetMax != null ? `, jet stream up to ${Math.round(n.jetMax / KMH_PER_KT)} kt` : ""}">🌀</span>` : "",
        n.core ? `<span title="Milky Way core up ${coreText(n)}">🌌</span>` : "",
      ].join("");
      return `
      <li>
        <button class="day" type="button" role="tab" aria-selected="${i === state.selected}" data-i="${i}" data-status="${v.key}">
          <span class="day-name">${weekday}</span>
          <span class="day-date">${date}</span>
          <span class="day-pct">${pct}</span>
          <span class="meter" aria-hidden="true">${n.conf ? `<span class="m-range" style="left:${n.conf.lo}%;width:${Math.max(2, n.conf.hi - n.conf.lo)}%"></span>` : ""}<span class="m-fill" style="width:${n.avg ?? 0}%"></span></span>
          ${n.conf ? `<span class="day-conf" data-status="${n.conf.key}" title="${esc(Object.entries(n.modelAvgs).map(([k, v]) => `${k} ${Math.round(v)}%`).join(" · "))}"><span class="dot" aria-hidden="true"></span>${esc(n.conf.label)}</span>` : ""}
          ${(n.best ? windowsShort(n) : [noWindowText(n, true)]).map((w) => `<span class="day-best${n.best ? "" : " none"}">⏱ ${esc(w)}</span>`).join("")}
          <span class="day-wx" data-status="${hazKey("rain", n.haz)}" title="${esc(cap(rainNote(n.haz.rain)))}">${rainIcon(n.haz.rain)} ${n.haz.rain.grade ? esc(`${Math.round(n.haz.rain.risk)}% ${spanText(n.haz.rain.hours)}`) : esc(rainShort(n.haz.rain))}</span>
          <span class="day-wx" data-status="${hazKey("wind", n.haz)}" title="${esc(cap(windNote(n.haz.wind)))}">💨 ${n.maxWind == null ? "—" : `${Math.round(n.maxWind)} km/h`}</span>
          ${n.haz.fog.grade ? `<span class="day-wx" data-status="${hazKey("fog", n.haz)}">🌁 ${esc(fogNote(n.haz.fog))}</span>` : ""}
          <span class="day-moon" title="${n.moon.name}, ${Math.round(n.moon.fraction * 100)}% lit">${n.moon.icon} ${Math.round(n.moon.fraction * 100)}%</span>
          <span class="day-dark">${n.dark ? range(n.dark) : n.night ? "no astro dark" : "no night"}</span>
          <span class="day-flags">${flags}${n.partial ? `<span class="partial" title="Forecast doesn't cover the whole night yet">partial</span>` : ""}</span>
          <span class="day-verdict"><span class="status-icon" aria-hidden="true">${v.icon}</span>${v.label.split(" — ")[0]}</span>
        </button>
      </li>`;
    })
    .join("");
}

function renderDetail() {
  const n = state.nights[state.selected];
  const panel = $("#detail");
  if (!n) { panel.hidden = true; return; }
  panel.hidden = false;
  const { lat, lon } = state.place;

  const title = state.selected === 0 ? "Tonight" : fmtDay(n.noon, { weekday: "long", day: "numeric", month: "long" });
  $("#detail-title").textContent = title;
  $("#detail-sub").textContent = n.night
    ? `Sunset ${fmtTime(n.night.start)} · astro dark ${n.dark ? range(n.dark) : "never reached"} · sunrise ${fmtTime(n.night.end)}`
    : "The sun doesn’t set on this day.";

  const v = shootVerdict(verdict(n.avg), n.haz);
  const fact = (icon, label, value, note = "", status = "") =>
    `<div class="fact"${status ? ` data-status="${status}"` : ""}><dt><span aria-hidden="true">${icon}</span> ${label}</dt><dd>${value}${note ? `<small>${note}</small>` : ""}</dd></div>`;
  $("#detail-summary").innerHTML = n.avg == null ? "" : `
    <span class="chip" data-status="${v.key}"><span aria-hidden="true">${v.icon}</span> ${Math.round(n.avg)}% avg · ${esc(v.label)}</span>
    <dl class="facts">
      ${fact("⏱", n.windows.length > 1 ? "Good windows" : "Good window",
        n.best ? n.windows.map((w) => `<span class="win">${windowSpan(w)} <small>${esc([windowLength(w), ...windowNotes(n, w)].join(" · "))}</small></span>`).join("") : esc(noWindowText(n)),
        n.best || n.windowsOver || !n.dark ? "" : `needs ≥ 1 h under ${CLEAR_MAX}% cloud without rain, strong wind or fog`, n.best ? (n.best.moonFree ? "good" : "warning") : "critical")}
      ${fact(rainIcon(n.haz.rain), "Rain", esc(rainShort(n.haz.rain)), esc(rainNote(n.haz.rain)), hazKey("rain", n.haz))}
      ${fact("💨", "Wind", n.maxWind == null ? "—" : `gusts to ${Math.round(n.maxWind)} km/h`, esc(n.haz.wind.grade ? windNote(n.haz.wind) : `stops a shoot from ${LIMITS.gustKmh[1]} km/h gusts`), hazKey("wind", n.haz))}
      ${fact("🌁", "Fog", n.haz.fog.grade == null ? "No data" : n.haz.fog.grade ? esc(cap(fogNote(n.haz.fog))) : "None expected", "", hazKey("fog", n.haz))}
      ${fact("🎲", "Forecast confidence", n.conf ? esc(confText(n.conf)) : "Only one model available",
        n.conf ? Object.entries(n.modelAvgs).map(([k, val]) => `${esc(k)} ${Math.round(val)}%`).join(" · ") : "", n.conf?.key)}
      ${fact("👁", "Seeing (est.)",
        n.seeing ? `${n.seeing.label}${n.arcsecMedian != null ? ` · ≈${n.arcsecMedian.toFixed(1)}″` : ""}` : "—",
        [n.arcsecBest ? `best ≈${n.arcsecBest.arcsec.toFixed(1)}″ around ${fmtTime(n.arcsecBest.t)}` : "",
         n.jetMax != null ? `jet stream up to ${Math.round(n.jetMax / KMH_PER_KT)} kt` : "",
         n.seeing?.basis === "jetStream" ? "judged on jet stream only" : ""].filter(Boolean).join(" · "), n.seeing?.key)}
      ${fact("🌫️", "Transparency", n.transp ? n.transp.label : state.air ? "No data yet" : "Unavailable",
        n.transp ? `aerosol depth ${n.transp.aod.toFixed(2)}${n.transp.dusty ? ` · Saharan dust up to ${Math.round(n.transp.dustMax)} µg/m³` : ""}`
          : state.air ? "dust & haze forecast covers ~5 days" : "air-quality service didn’t respond", n.transp?.key)}
      ${fact("🌌", "Milky Way core", esc(coreText(n)), n.core ? "≥ 10° above the horizon in darkness" : "")}
      ${fact(n.moon.icon, "Moon", `${esc(n.moon.name)}, ${Math.round(n.moon.fraction * 100)}% lit`, esc(moonUpText(n)))}
      ${fact("☁", "Cloud layers", `low ${Math.round(n.avgLow)}% · mid ${Math.round(n.avgMid)}% · high ${Math.round(n.avgHigh)}%`)}
    </dl>`;

  const hours = state.hours;
  // Show from the hour before sunset to the hour after sunrise.
  const from = n.night ? n.night.start - HOUR : n.noon;
  const to = n.night ? n.night.end + HOUR : n.noon + 24 * HOUR;
  const rows = hours.filter((h) => h.t >= Math.floor(from / HOUR) * HOUR && h.t <= to && h.cloud != null);

  if (!rows.length) {
    $("#hours").innerHTML = `<p class="muted">No hourly data for this night yet.</p>`;
    return;
  }

  const bar = (val, cls) =>
    `<span class="bar ${cls}"><span style="width:${Math.max(0, Math.min(100, val))}%"></span></span>`;

  $("#hours").innerHTML = `
    <div class="hours-head" aria-hidden="true">
      <span>Time</span><span>Total cloud</span><span>Layers</span><span>Rain</span><span>Moon</span><span>Dew</span><span>Wind</span><span>Seeing · transp.</span>
    </div>
    <ol class="hours-list">
    ${rows
      .map((h) => {
        const phase = n.dark && h.t >= n.dark.start - HOUR / 2 && h.t < n.dark.end + HOUR / 2 ? "dark"
          : n.night && h.t >= n.night.start && h.t <= n.night.end ? "twilight" : "day";
        const hv = verdict(h.cloud);
        const malt = moonAltitude(h.t, lat, lon);
        const spread = h.temp - h.dew;
        const dewWarn = dewWarning(h);
        const hz = hazards(h);
        const win = n.windows.find((w) => w.hours.has(h.t));
        const sv = seeingEstimate(h.arcsec, h.jet);
        const tv = transparency(h.aod, h.dust);
        const modelTip = h.modelMin != null ? `; models ${Object.entries(h.models).filter(([, x]) => x != null).map(([k, x]) => `${k} ${x}%`).join(", ")}` : "";
        const tip = `${fmtTime(h.t)} — total ${h.cloud}% (low ${h.low}%, mid ${h.mid}%, high ${h.high}%)${modelTip}, ` +
          `${h.temp.toFixed(1)}°C, dew point ${h.dew.toFixed(1)}°C, RH ${h.rh}%, wind ${Math.round(h.wind)} km/h` +
          (h.gust != null ? `, gusts ${Math.round(h.gust)} km/h` : "") +
          (h.rain ? `, rain chance ${Math.round(h.rain.risk)}%${h.rain.models ? ` (${h.rain.wet} of ${h.rain.models} models wet)` : ""}` : "") +
          (h.vis != null ? `, visibility ${(h.vis / 1000).toFixed(1)} km` : "") +
          `, moon ${malt > 0 ? `up (${Math.round(malt)}°)` : "down"}` +
          (h.arcsec != null ? `, estimated seeing ${h.arcsec.toFixed(1)}″` : "") +
          (h.jet != null ? `, jet stream ${Math.round(h.jet / KMH_PER_KT)} kt (${Math.round(h.jet)} km/h)` : "") +
          `, dew risk ${DEW_WORDS[dewLevel(h.temp, h.dew, h.rh) ?? 0]}` +
          (h.aod != null ? `, aerosol depth ${h.aod.toFixed(2)}` : "") +
          (h.dust ? `, dust ${Math.round(h.dust)} µg/m³` : "");
        return `
        <li class="hour${win ? " best" : ""}" data-phase="${phase}" title="${esc(tip)}">
          <span class="h-time">${fmtHour(h.t)}<small>${win ? (win === n.best && n.windows.length > 1 ? "⏱ longest" : "⏱ good") : phase === "dark" ? "dark" : phase === "twilight" ? "twilight" : "sun up"}</small></span>
          <span class="h-total">
            <span class="h-pct" data-status="${hv.key}"><span class="dot" aria-hidden="true"></span>${h.cloud}%</span>
            <span class="bar total">${h.modelMin != null ? `<span class="b-range" style="left:${h.modelMin}%;width:${Math.max(1.5, h.modelMax - h.modelMin)}%"></span>` : ""}<span class="b-fill" style="width:${Math.max(0, Math.min(100, h.cloud))}%"></span></span>
            ${h.modelMin != null ? `<small class="h-models">models ${h.modelMin}–${h.modelMax}%</small>` : ""}
          </span>
          <span class="h-layers">
            <span class="layer"><abbr title="Low cloud (below ~2 km)">L</abbr>${bar(h.low, "low")}<em>${h.low}</em></span>
            <span class="layer"><abbr title="Mid cloud (~2–6 km)">M</abbr>${bar(h.mid, "mid")}<em>${h.mid}</em></span>
            <span class="layer"><abbr title="High cloud (above ~6 km, often thin cirrus)">H</abbr>${bar(h.high, "high")}<em>${h.high}</em></span>
          </span>
          <span class="h-rain" data-level="${hz.rain ?? 0}">${!h.rain ? `<span class="muted">—</span>` : `${hz.rain ? `${rainIcon({ grade: 1, word: h.rain.word })} ` : ""}${Math.round(h.rain.risk)}%<small>${h.rain.mm >= 0.1 ? `to ${h.rain.mm.toFixed(1)} mm` : "dry"}</small>`}</span>
          <span class="h-moon">${malt > 0 ? `${n.moon.icon} ${Math.round(malt)}°` : `<span class="muted">down</span>`}</span>
          <span class="h-dew ${dewWarn ? "warn" : ""}">${dewWarn ? "💧 " : ""}${h.rh}%<small>Δ${spread.toFixed(1)}°</small></span>
          <span class="h-wind" data-level="${hz.wind ?? 0}">${Math.round(h.wind)}<small>km/h${h.gust != null ? ` · g${Math.round(h.gust)}` : ""}</small></span>
          <span class="h-sky">
            ${hz.fog ? `<span data-status="${hz.fog === 2 ? "critical" : "warning"}"><span class="dot" aria-hidden="true"></span>${hz.fog === 2 ? "Fog" : "Mist"}${h.vis != null ? `<small>sees ${(h.vis / 1000).toFixed(1)} km</small>` : ""}</span>` : ""}
            ${sv ? `<span data-status="${sv.key}"><span class="dot" aria-hidden="true"></span>${sv.label}${h.arcsec != null ? ` <b class="arcsec">≈${h.arcsec.toFixed(1)}″</b>` : ""}<small>jet ${Math.round(h.jet / KMH_PER_KT)} kt</small></span>` : ""}
            ${tv ? `<span data-status="${tv.key}"><span class="dot" aria-hidden="true"></span>${tv.label}<small>AOD ${h.aod.toFixed(2)}</small></span>` : `<span class="muted small">no haze data</span>`}
          </span>
        </li>`;
      })
      .join("")}
    </ol>`;
}

function render() {
  renderHero();
  renderDays();
  renderDetail();
  $("#updated").textContent = `Forecast fetched ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} (your clock) · times shown in ${state.tz}`;
}

/* ---------- load cycle ---------- */

let loadSeq = 0;
async function load() {
  const seq = ++loadSeq;
  document.body.classList.add("loading");
  $("#error").hidden = true;
  try {
    const place = state.place;
    const extras = Promise.allSettled([fetchModels(place), fetchAir(place), fetchUpper(place)]);
    const data = await fetchForecast(place);
    const [models, air, upper] = (await extras).map((r) => (r.status === "fulfilled" ? r.value : null));
    if (seq !== loadSeq) return; // a newer location was chosen meanwhile
    state.data = data;
    state.models = models;
    state.air = air;
    state.tz = data.timezone || "UTC";
    state.upper = upper;
    state.hours = buildHours(data, models, air, upper);
    state.nights = buildNights(data, state.hours);
    state.selected = Math.min(state.selected, Math.max(0, state.nights.length - 1));
    render();
  } catch (err) {
    if (seq !== loadSeq) return;
    $("#error").hidden = false;
    $("#error").textContent = `Couldn’t load the forecast (${err.message}). Check your connection and try again.`;
  } finally {
    if (seq === loadSeq) document.body.classList.remove("loading");
  }
}

/* ---------- search UI ---------- */

function setupSearch() {
  const input = $("#search");
  const results = $("#results");
  let timer;
  let active = -1;
  let items = [];

  const close = () => { results.hidden = true; active = -1; input.setAttribute("aria-expanded", "false"); };
  const choose = (r) => {
    input.value = "";
    close();
    state.selected = 0;
    setPlace({ lat: r.latitude, lon: r.longitude, name: [r.name, r.admin1, r.country].filter(Boolean).join(", "), source: "search" });
  };
  const paint = () => {
    results.innerHTML = items.length
      ? items.map((r, i) => `<li role="option" id="opt-${i}" aria-selected="${i === active}" data-i="${i}">
          <strong>${esc(r.name)}</strong> <span class="muted">${esc([r.admin1, r.country].filter(Boolean).join(", "))}</span></li>`).join("")
      : `<li class="muted empty">No places found</li>`;
    results.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };

  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { close(); return; }
    timer = setTimeout(async () => {
      try {
        const j = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=6&language=en&format=json`);
        if (input.value.trim() !== q) return;
        items = j.results || [];
        active = -1;
        paint();
      } catch { /* ignore transient search errors */ }
    }, 250);
  });
  input.addEventListener("keydown", (e) => {
    if (results.hidden) return;
    if (e.key === "ArrowDown") { active = Math.min(items.length - 1, active + 1); paint(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { active = Math.max(0, active - 1); paint(); e.preventDefault(); }
    else if (e.key === "Enter") { const r = items[active >= 0 ? active : 0]; if (r) choose(r); e.preventDefault(); }
    else if (e.key === "Escape") close();
  });
  results.addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[data-i]");
    if (li) { e.preventDefault(); choose(items[+li.dataset.i]); }
  });
  input.addEventListener("blur", () => setTimeout(close, 100));

  $("#btn-gps").addEventListener("click", () => {
    if (!navigator.geolocation) return;
    const btn = $("#btn-gps");
    btn.disabled = true;
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        btn.disabled = false;
        const { latitude: lat, longitude: lon } = pos.coords;
        const name = (await reverseName(lat, lon)) || `${lat.toFixed(2)}, ${lon.toFixed(2)}`;
        state.selected = 0;
        setPlace({ lat, lon, name, source: "gps" });
      },
      () => { btn.disabled = false; alert("Couldn’t get your device location (permission denied or unavailable)."); },
      { enableHighAccuracy: false, timeout: 10000 }
    );
  });

  $("#btn-ip").addEventListener("click", async () => {
    state.selected = 0;
    setPlace(await locateByIP());
  });
}

function setupDays() {
  $("#days").addEventListener("click", (e) => {
    const btn = e.target.closest("button.day");
    if (!btn) return;
    state.selected = +btn.dataset.i;
    renderDays();
    renderDetail();
    if (matchMedia("(max-width: 720px)").matches) $("#detail").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("#days").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const next = state.selected + (e.key === "ArrowRight" ? 1 : -1);
    if (next < 0 || next >= state.nights.length) return;
    state.selected = next;
    renderDays();
    renderDetail();
    $(`button.day[data-i="${next}"]`)?.focus();
    e.preventDefault();
  });
}

function setupRedMode() {
  const apply = (on) => {
    document.documentElement.dataset.red = on ? "on" : "off";
    $("#btn-red").setAttribute("aria-pressed", String(on));
    sky.refresh();
  };
  apply(store.get("redMode") === "on");
  $("#btn-red").addEventListener("click", () => {
    const on = document.documentElement.dataset.red !== "on";
    apply(on);
    store.set("redMode", on ? "on" : "off");
  });
}

async function init() {
  setupRedMode();
  setupSearch();
  setupDays();
  setupBortle();
  state.place = placeFromURL() || (await locateByIP());
  loadBortle();
  await load();
  setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
}


/* ---------- Light pollution (atlas + DarkSkySites, aggregated) ---------- */

const overrideKey = () => `bortle:${state.place.lat.toFixed(2)},${state.place.lon.toFixed(2)}`;

function manualBortle() {
  const o = parseInt(store.get(overrideKey()), 10);
  return o >= 1 && o <= 9 ? o : null;
}

/**
 * Combine both sources into one reading.
 *  - range: lowest..highest Bortle class the sources give (one number when they agree)
 *  - primary: the single class used for the sky disc (DarkSkySites' current monthly
 *    value when present, otherwise the atlas)
 */
function lightPollution() {
  const { atlas, dss } = state.lp;
  const manual = manualBortle();
  const classes = [dss?.zenith?.bortle, atlas?.bortle].filter((v) => v >= 1 && v <= 9);
  const auto = classes.length
    ? { lo: Math.min(...classes), hi: Math.max(...classes), primary: classes[0] }
    : null;
  if (manual) return { lo: manual, hi: manual, primary: manual, manual: true, auto };
  return auto ? { ...auto, manual: false, auto } : null;
}

const bortleText = (r) => (r.lo === r.hi ? `Bortle ${r.lo}` : `Bortle ${r.lo}–${r.hi}`);
const bortleName = (r) => (r.lo === r.hi ? BORTLE[r.lo].name : `${BORTLE[r.lo].name} → ${BORTLE[r.hi].name.toLowerCase()}`);

function horizonSummary() {
  const h = state.lp.dss?.horizon;
  if (!h?.samples?.length) return null;
  const low = h.samples.filter((s) => s.alt === Math.min(...h.altitudes));
  if (!low.length) return null;
  const brightest = low.reduce((a, b) => (b.sqm < a.sqm ? b : a));
  const darkest = low.reduce((a, b) => (b.sqm > a.sqm ? b : a));
  return { brightest, darkest, spread: darkest.sqm - brightest.sqm };
}

let lpSeq = 0;
const dssCache = new Map();
async function loadBortle() {
  const seq = ++lpSeq;
  state.lp = { atlas: null, atlasStatus: "loading", dss: null, dssStatus: "loading" };
  renderBortle();
  const { lat, lon } = state.place;

  atlasZone(lat, lon)
    .catch(() => null)
    .then((atlas) => {
      if (seq !== lpSeq) return;
      state.lp.atlas = atlas;
      state.lp.atlasStatus = atlas ? "ok" : "na";
      renderBortle();
    });

  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  if (!dssCache.has(key)) {
    dssCache.set(key, getJSON(`/api/lightpollution?lat=${lat.toFixed(2)}&lng=${lon.toFixed(2)}`, 20000)
      .catch((e) => { dssCache.delete(key); throw e; }));
  }
  dssCache.get(key)
    // Safety net: ignore an answer that is for different coordinates (a CDN mix-up).
    .then((dss) => (Math.abs(dss.lat - +lat.toFixed(2)) > 0.006 || Math.abs(dss.lng - +lon.toFixed(2)) > 0.006
      ? { dss: null, ok: false }
      : { dss, ok: !!(dss.zenith || dss.horizon) }))
    .catch(() => ({ dss: null, ok: false }))
    .then(({ dss, ok }) => {
      if (seq !== lpSeq) return;
      state.lp.dss = dss;
      state.lp.dssStatus = ok ? "ok" : "na";
      renderBortle();
    });
}

function scaleHTML(lo, hi = lo) {
  return `<span class="bscale" aria-hidden="true">${[1, 2, 3, 4, 5, 6, 7, 8, 9]
    .map((i) => `<span class="bseg${i >= lo && i <= hi ? " on" : ""}" style="background:${BORTLE_COLORS[i]}"></span>`)
    .join("")}</span>`;
}

function renderBortle() {
  const slot = $("#bortle-slot");
  if (slot && state.place) {
    const r = lightPollution();
    const loading = state.lp.atlasStatus === "loading" && state.lp.dssStatus === "loading";
    const sqm = state.lp.dss?.zenith?.sqm;
    const hz = horizonSummary();
    if (!r) {
      slot.innerHTML = `<span class="stat-k">Light pollution</span>
        <span class="stat-v">${loading ? "…" : "Unknown"}</span>
        <span class="stat-s">${loading ? "checking sky-brightness data" : "no data for this spot · tap to set"}</span>`;
    } else {
      const sub = [
        sqm != null && !r.manual ? `${sqm.toFixed(2)} mag/arcsec²` : null,
        hz && hz.spread >= 0.15 && !r.manual ? `glow to the ${compassName(hz.brightest.az)}` : null,
      ].filter(Boolean).join(" · ");
      slot.innerHTML = `<span class="stat-k">Light pollution</span>
        <span class="stat-v">${bortleText(r)}${r.manual ? ' <span class="tag">set by you</span>' : ""}</span>
        ${scaleHTML(r.lo, r.hi)}
        <span class="stat-s">${esc(sub || bortleName(r))}</span>`;
    }
    slot.setAttribute("aria-label", r ? `Light pollution: ${bortleText(r)}, ${bortleName(r)}. Show details` : "Light pollution: unknown. Set it");
  }
  if (!$("#bortle-panel").hidden) renderBortlePanel();
}

/* Overhead brightness ruler: atlas zone as a band, DarkSkySites as a pin. */
function ruler() {
  const { atlas, dss } = state.lp;
  const z = dss?.zenith;
  if (!atlas && !z) return "";
  // Each Bortle class gets an equal width (lining up with the 1–9 scale);
  // SQM is placed linearly inside its class. Left = darkest.
  const pos = (sqm) => {
    const v = Math.max(SQM_MIN, Math.min(SQM_MAX, sqm));
    let b = 9;
    for (let i = 1; i <= 8; i++) if (v >= SQM_EDGES[i + 1]) { b = i; break; }
    const frac = (SQM_EDGES[b] - v) / (SQM_EDGES[b] - SQM_EDGES[b + 1]);
    return ((b - 1 + frac) / 9) * 100;
  };
  const bands = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((b) =>
    `<span class="rb" style="left:${((b - 1) / 9) * 100}%;width:${100 / 9}%;background:${BORTLE_SOLID[b]}" title="Bortle ${b}: ${SQM_EDGES[b + 1]}–${SQM_EDGES[b]} mag/arcsec²"><i>${b}</i></span>`).join("");
  let atlasMark = "";
  let agree = null;
  if (atlas) {
    const [lo, hi] = zoneSqmRange(atlas);
    atlasMark = `<span class="r-atlas" style="left:${pos(hi)}%;width:${Math.max(1.2, pos(lo) - pos(hi))}%"
      title="Atlas zone ${atlas.zone}: ${atlas.sqm} mag/arcsec²"></span>`;
    if (z) agree = z.sqm >= lo - 0.05 && z.sqm <= hi + 0.05;
  }
  const pin = z ? `<span class="r-pin" style="left:${pos(z.sqm)}%" title="DarkSkySites: ${z.sqm} mag/arcsec²"></span>` : "";
  return `
    <section class="lp-sec">
      <h3>Overhead <span class="muted">zenith sky brightness</span></h3>
      <div class="ruler" role="img" aria-label="Zenith sky brightness: ${z ? `DarkSkySites ${z.sqm}` : ""}${atlas ? ` atlas zone ${atlas.zone} ${atlas.sqm}` : ""} mag per square arcsecond">
        <div class="r-track">${bands}${atlasMark}${pin}</div>
        <div class="r-axis" aria-hidden="true"><span>darkest · 22.0</span><span>Bortle class (SQM placed within each)</span><span>17.0 · brightest</span></div>
      </div>
      <ul class="r-legend">
        ${z ? `<li><span class="key-pin"></span><span><strong>${z.sqm.toFixed(2)}</strong> mag/arcsec² → Bortle ${z.bortle}<em>DarkSkySites, ${esc(fmtDataset(z.dataset))}</em></span></li>` : ""}
        ${atlas ? `<li><span class="key-band"></span><span><strong>${esc(atlas.sqm)}</strong> mag/arcsec² → Bortle ${atlas.bortle}<em>Light Pollution Atlas ${atlas.year}, zone ${atlas.zone} · ${esc(atlas.lpi)}× natural glow</em></span></li>` : ""}
      </ul>
      ${agree === true && z.bortle !== atlas.bortle ? `<p class="muted small">✓ Both sources measure the same brightness. It sits right on a class boundary, and they draw the Bortle line slightly differently, hence the range.</p>`
        : agree === true ? `<p class="muted small">✓ Both sources agree.</p>` : agree === false ? `<p class="muted small">The sources differ a little: different years, models and Bortle cut-offs. The range above covers both.</p>` : ""}
    </section>`;
}

function fmtDataset(id) {
  const m = /^(\d{2})_(\d{4})$/.exec(id || "");
  if (!m) return id || "latest";
  return new Date(Date.UTC(+m[2], +m[1] - 1, 1)).toLocaleString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
}

/* Horizon dome: sky seen from above, north up. Outer ring = 15° altitude,
   inner ring = 45°, centre = zenith. Each wedge is coloured by its Bortle class. */
function dome() {
  const h = state.lp.dss?.horizon;
  const z = state.lp.dss?.zenith;
  if (!h?.samples?.length) {
    return state.lp.dssStatus === "loading"
      ? `<section class="lp-sec"><h3>Around the horizon</h3><p class="muted small">Loading…</p></section>` : "";
  }
  const C = 100, R = [0, 30, 62, 92]; // centre, zenith radius, 45° ring, 15° ring
  const step = h.azimuthStep;
  const [lowAlt, highAlt] = [Math.min(...h.altitudes), Math.max(...h.altitudes)];
  const pt = (r, deg) => {
    const a = ((deg - 90) * Math.PI) / 180;
    return `${(C + r * Math.cos(a)).toFixed(2)},${(C + r * Math.sin(a)).toFixed(2)}`;
  };
  const wedge = (r0, r1, az, s) => {
    const a0 = az - step / 2, a1 = az + step / 2;
    return `<path d="M${pt(r1, a0)} A${r1},${r1} 0 0 1 ${pt(r1, a1)} L${pt(r0, a1)} A${r0},${r0} 0 0 0 ${pt(r0, a0)} Z"
      fill="${BORTLE_SOLID[s.bortle] || sqmColor(s.sqm)}" class="dw"><title>${compassName(s.az)} (${s.az}°), ${s.alt}° up: ${s.sqm.toFixed(2)} mag/arcsec² · Bortle ${s.bortle}</title></path>`;
  };
  const rings = h.samples.map((s) => (s.alt === lowAlt ? wedge(R[2], R[3], s.az, s) : s.alt === highAlt ? wedge(R[1], R[2], s.az, s) : "")).join("");
  const centre = z ? `<circle cx="${C}" cy="${C}" r="${R[1]}" fill="${BORTLE_SOLID[z.bortle]}" class="dw"><title>Zenith: ${z.sqm.toFixed(2)} mag/arcsec² · Bortle ${z.bortle}</title></circle>` : "";
  const labels = [["N", 0], ["E", 90], ["S", 180], ["W", 270]]
    .map(([l, d]) => `<text x="${pt(104, d).split(",")[0]}" y="${pt(104, d).split(",")[1]}" class="dl">${l}</text>`).join("");
  const hz = horizonSummary();
  const tip = hz && hz.spread >= 0.15
    ? `<p><strong>Darkest toward the ${compassName(hz.darkest.az)}</strong> (${hz.darkest.sqm.toFixed(2)}, Bortle ${hz.darkest.bortle}). Brightest glow toward the ${compassName(hz.brightest.az)} (${hz.brightest.sqm.toFixed(2)}, Bortle ${hz.brightest.bortle}).</p>`
    : hz ? `<p>Glow is about even in every direction (${hz.brightest.sqm.toFixed(2)}–${hz.darkest.sqm.toFixed(2)}).</p>` : "";
  return `
    <section class="lp-sec lp-dome">
      <h3>Around the horizon <span class="muted">where the light domes are</span></h3>
      <div class="dome-wrap">
        <svg viewBox="-12 -12 224 224" class="dome" role="img" aria-label="Sky brightness by direction">${rings}${centre}${labels}</svg>
        <div class="dome-text">
          ${tip}
          <p class="muted small">Map view, north up. Outer ring ${lowAlt}° above the horizon, inner ring ${highAlt}°, centre straight up. Hover or tap a wedge for its value.</p>
        </div>
      </div>
    </section>`;
}

function renderBortlePanel() {
  const panel = $("#bortle-panel");
  const r = lightPollution();
  const info = r ? BORTLE[r.primary] : null;
  const auto = r?.auto;
  const opts = [`<option value="">Automatic${auto ? ` (${bortleText(auto)})` : " (unavailable)"}</option>`]
    .concat([1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) =>
      `<option value="${i}"${r?.manual && r.lo === i ? " selected" : ""}>Bortle ${i} — ${BORTLE[i].name}</option>`))
    .join("");
  const status = [
    state.lp.dssStatus === "loading" ? "DarkSkySites loading…" : state.lp.dssStatus === "na" ? "DarkSkySites unavailable" : null,
    state.lp.atlasStatus === "loading" ? "atlas loading…" : state.lp.atlasStatus === "na" ? "atlas has no data here" : null,
  ].filter(Boolean).join(" · ");

  panel.innerHTML = `
    <header class="lp-head">
      <canvas class="sky-disc" aria-hidden="true"></canvas>
      <div class="bp-text">
        <p class="bp-label">Light pollution</p>
        <p class="bp-title">${r ? bortleText(r) : "Unknown"}${r?.manual ? ' <span class="tag">set by you</span>' : ""}<span>${r ? esc(bortleName(r)) : ""}</span></p>
        ${r ? scaleHTML(r.lo, r.hi) : ""}
        <p class="bp-scale-legend" aria-hidden="true"><span>1 · darkest</span><span>9 · inner city</span></p>
        ${info ? `<p class="small">${esc(info.note)} Naked-eye limit ≈ mag ${info.nelm}.</p>` : ""}
      </div>
    </header>
    ${r?.manual ? "" : ruler()}
    ${dome()}
    ${status ? `<p class="muted small">${status}</p>` : ""}
    <label class="bp-override">Your sky here
      <select id="bortle-select">${opts}</select>
    </label>
    <p class="muted small bp-foot">Data: <a href="https://darkskysites.com" target="_blank" rel="noopener">DarkSkySites.com</a> ·
      <a href="https://djlorenz.github.io/astronomy/lp/" target="_blank" rel="noopener">Light Pollution Atlas</a> by David Lorenz.
      Both are models from satellite data, not live readings. The sky disc is an illustration.</p>`;

  const disc = panel.querySelector(".sky-disc");
  if (r) drawSkyDisc(disc, r.primary); else disc.remove();
  panel.querySelector("#bortle-select").addEventListener("change", (e) => {
    const v = e.target.value;
    if (v) store.set(overrideKey(), v);
    else { try { localStorage.removeItem(overrideKey()); } catch { /* ignore */ } }
    renderBortle();
  });
}

function setupBortle() {
  const panel = $("#bortle-panel");
  let pinned = false;
  let hoverTimer;
  const finePointer = matchMedia("(hover: hover) and (pointer: fine)");

  const place = () => {
    const slot = $("#bortle-slot");
    if (!slot) return;
    if (matchMedia("(max-width: 720px)").matches) { panel.style.left = panel.style.top = ""; return; }
    const r = slot.getBoundingClientRect();
    const w = panel.offsetWidth;
    const left = Math.max(16, Math.min(window.innerWidth - w - 16, r.right - w));
    panel.style.left = `${left + window.scrollX}px`;
    panel.style.top = `${r.bottom + window.scrollY + 8}px`;
  };
  const open = (pin) => {
    pinned = pin || pinned;
    panel.hidden = false;
    panel.classList.toggle("pinned", pinned);
    renderBortlePanel();
    place();
    $("#bortle-slot")?.setAttribute("aria-expanded", "true");
  };
  const close = () => {
    pinned = false;
    panel.hidden = true;
    $("#bortle-slot")?.setAttribute("aria-expanded", "false");
  };

  document.addEventListener("click", (e) => {
    if (e.target.closest("#bortle-slot")) {
      if (!panel.hidden && pinned) close();
      else { open(true); if (!finePointer.matches) panel.querySelector("select")?.focus({ preventScroll: true }); }
    } else if (!panel.hidden && !e.target.closest("#bortle-panel")) close();
  });
  document.addEventListener("mouseover", (e) => {
    if (!finePointer.matches || pinned) return;
    if (e.target.closest("#bortle-slot") || e.target.closest("#bortle-panel")) {
      clearTimeout(hoverTimer);
      if (panel.hidden) open(false);
    } else if (!panel.hidden) {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(close, 200);
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) { close(); $("#bortle-slot")?.focus(); }
  });
  window.addEventListener("resize", () => { if (!panel.hidden) place(); });
}

init();
