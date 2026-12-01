import { describeNight, moonAltitude } from "./astro.js";
import { atlasZone, BORTLE, BORTLE_COLORS, drawSkyDisc } from "./bortle.js";

const HOUR = 3600 * 1000;
const FORECAST_DAYS = 10;
const REFRESH_MS = 15 * 60 * 1000;

const $ = (sel) => document.querySelector(sel);
const state = { place: null, data: null, nights: [], selected: 0, tz: "UTC", bortle: { status: "idle", atlas: null } };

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

function verdict(pct) {
  if (pct == null || Number.isNaN(pct)) return { key: "none", icon: "—", label: "No data" };
  if (pct <= 20) return { key: "good", icon: "✦", label: "Clear — go shoot" };
  if (pct <= 45) return { key: "warning", icon: "◐", label: "Patchy — maybe" };
  if (pct <= 75) return { key: "serious", icon: "☁", label: "Mostly cloudy" };
  return { key: "critical", icon: "✕", label: "Overcast — skip it" };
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
  const hourly = [
    "cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high",
    "temperature_2m", "dew_point_2m", "relative_humidity_2m", "wind_speed_10m", "wind_gusts_10m",
  ].join(",");
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=cloud_cover,temperature_2m,relative_humidity_2m,wind_speed_10m` +
    `&hourly=${hourly}&daily=sunrise&timezone=auto&timeformat=unixtime` +
    `&past_days=1&forecast_days=${FORECAST_DAYS}`;
  return getJSON(url, 12000);
}

function buildHours(data) {
  const h = data.hourly;
  return h.time.map((t, i) => ({
    t: t * 1000,
    cloud: h.cloud_cover[i],
    low: h.cloud_cover_low[i],
    mid: h.cloud_cover_mid[i],
    high: h.cloud_cover_high[i],
    temp: h.temperature_2m[i],
    dew: h.dew_point_2m[i],
    rh: h.relative_humidity_2m[i],
    wind: h.wind_speed_10m[i],
    gust: h.wind_gusts_10m[i],
  }));
}

function buildNights(data, hours) {
  const { lat, lon } = state.place;
  const now = Date.now();
  const lastHour = hours.at(-1)?.t ?? 0;

  return data.daily.time
    .map((midnight) => {
      const noon = midnight * 1000 + 12 * HOUR;
      const n = describeNight(noon, lat, lon);
      // Average over astronomical darkness; fall back to sunset→sunrise
      // when the sun never reaches -18° (high-latitude summer).
      const win = n.dark || n.night;
      const inWin = win
        ? hours.filter((h) => h.t >= win.start - HOUR / 2 && h.t <= win.end + HOUR / 2 && h.cloud != null)
        : [];
      const expected = win ? Math.max(1, Math.round((win.end - win.start) / HOUR) + 1) : 0;
      const dewRisk = inWin.some((h) => h.temp - h.dew < 2 || h.rh >= 92);
      const moonUpDarkMs = n.dark
        ? n.moonUp.reduce((s, r) => s + Math.max(0, Math.min(r.end, n.dark.end) - Math.max(r.start, n.dark.start)), 0)
        : 0;
      return {
        noon,
        ...n,
        window: win,
        windowKind: n.dark ? "dark" : n.night ? "night" : "none",
        avg: avg(inWin.map((h) => h.cloud)),
        avgLow: avg(inWin.map((h) => h.low)),
        avgMid: avg(inWin.map((h) => h.mid)),
        avgHigh: avg(inWin.map((h) => h.high)),
        partial: win ? inWin.length < expected * 0.6 || win.end > lastHour + HOUR : false,
        dewRisk,
        maxWind: inWin.length ? Math.max(...inWin.map((h) => h.gust ?? h.wind)) : null,
        moonDarkShare: n.dark ? moonUpDarkMs / (n.dark.end - n.dark.start) : 0,
      };
    })
    // Drop nights that are already over (past_days=1 lets us keep a night in progress).
    .filter((n) => !n.night || n.night.end > now)
    .filter((n) => n.avg != null || !n.night)
    .slice(0, FORECAST_DAYS);
}

/* ---------- rendering ---------- */

function renderHero() {
  const { data, place, nights } = state;
  const pct = data.current?.cloud_cover;
  const v = verdict(pct);
  const hero = $("#hero");
  hero.dataset.status = v.key;
  $("#hero-value").textContent = pct == null ? "—" : Math.round(pct);
  $("#hero-verdict").innerHTML = `<span class="status-icon" aria-hidden="true">${v.icon}</span> ${esc(v.label)}`;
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
  const tv = verdict(t.avg);
  const label = t.night && t.night.start <= Date.now() ? "Tonight (in progress)" : "Tonight";
  tonight.innerHTML = `
    <div class="stat"><span class="stat-k">${label}</span>
      <span class="stat-v"><span class="chip" data-status="${tv.key}"><span aria-hidden="true">${tv.icon}</span> ${t.avg == null ? "—" : Math.round(t.avg) + "%"}</span></span>
      <span class="stat-s">avg cloud during ${t.windowKind === "dark" ? "astro darkness" : "night"}</span></div>
    <div class="stat"><span class="stat-k">Astro dark</span>
      <span class="stat-v">${t.dark ? range(t.dark) : "none"}</span>
      <span class="stat-s">sunset ${t.night ? fmtTime(t.night.start) : "—"} · sunrise ${t.night ? fmtTime(t.night.end) : "—"}</span></div>
    <div class="stat"><span class="stat-k">Moon</span>
      <span class="stat-v">${t.moon.icon} ${Math.round(t.moon.fraction * 100)}%</span>
      <span class="stat-s">${moonUpText(t)}</span></div>
    <button type="button" class="stat stat-bortle" id="bortle-slot" aria-haspopup="dialog" aria-controls="bortle-panel"></button>`;
  renderBortle();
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
      const v = verdict(n.avg);
      const isToday = i === 0;
      const weekday = isToday ? "Tonight" : fmtDay(n.noon, { weekday: "short" });
      const date = fmtDay(n.noon, { day: "numeric", month: "short" });
      const pct = n.avg == null ? "—" : `${Math.round(n.avg)}<small>%</small>`;
      const flags = [
        n.dewRisk ? `<span title="High dew risk — bring a dew heater">💧</span>` : "",
        n.maxWind >= 30 ? `<span title="Gusty: up to ${Math.round(n.maxWind)} km/h">💨</span>` : "",
        n.moon.fraction > 0.5 && n.moonDarkShare > 0.5 ? `<span title="Bright moon up for most of the dark hours">🌝</span>` : "",
      ].join("");
      return `
      <li>
        <button class="day" type="button" role="tab" aria-selected="${i === state.selected}" data-i="${i}" data-status="${v.key}">
          <span class="day-name">${weekday}</span>
          <span class="day-date">${date}</span>
          <span class="day-pct">${pct}</span>
          <span class="meter" aria-hidden="true"><span style="width:${n.avg ?? 0}%"></span></span>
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

  const v = verdict(n.avg);
  $("#detail-summary").innerHTML = n.avg == null ? "" : `
    <span class="chip" data-status="${v.key}"><span aria-hidden="true">${v.icon}</span> ${Math.round(n.avg)}% avg · ${esc(v.label)}</span>
    <span class="muted">Layers: low ${Math.round(n.avgLow)}% · mid ${Math.round(n.avgMid)}% · high ${Math.round(n.avgHigh)}%</span>
    <span class="muted">${n.moon.icon} ${n.moon.name}, ${Math.round(n.moon.fraction * 100)}% lit — ${moonUpText(n)}</span>`;

  const hours = buildHours(state.data);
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
      <span>Time</span><span>Total cloud</span><span>Layers</span><span>Moon</span><span>Dew</span><span>Wind</span>
    </div>
    <ol class="hours-list">
    ${rows
      .map((h) => {
        const phase = n.dark && h.t >= n.dark.start - HOUR / 2 && h.t < n.dark.end + HOUR / 2 ? "dark"
          : n.night && h.t >= n.night.start && h.t <= n.night.end ? "twilight" : "day";
        const hv = verdict(h.cloud);
        const malt = moonAltitude(h.t, lat, lon);
        const spread = h.temp - h.dew;
        const dewWarn = spread < 2 || h.rh >= 92;
        const tip = `${fmtTime(h.t)} — total ${h.cloud}% (low ${h.low}%, mid ${h.mid}%, high ${h.high}%), ` +
          `${h.temp.toFixed(1)}°C, dew point ${h.dew.toFixed(1)}°C, RH ${h.rh}%, wind ${Math.round(h.wind)} km/h` +
          (h.gust != null ? `, gusts ${Math.round(h.gust)} km/h` : "") +
          `, moon ${malt > 0 ? `up (${Math.round(malt)}°)` : "down"}`;
        return `
        <li class="hour" data-phase="${phase}" title="${esc(tip)}">
          <span class="h-time">${fmtHour(h.t)}<small>${phase === "dark" ? "dark" : phase === "twilight" ? "twilight" : "sun up"}</small></span>
          <span class="h-total">
            <span class="h-pct" data-status="${hv.key}"><span class="dot" aria-hidden="true"></span>${h.cloud}%</span>
            ${bar(h.cloud, "total")}
          </span>
          <span class="h-layers">
            <span class="layer"><abbr title="Low cloud (below ~2 km)">L</abbr>${bar(h.low, "low")}<em>${h.low}</em></span>
            <span class="layer"><abbr title="Mid cloud (~2–6 km)">M</abbr>${bar(h.mid, "mid")}<em>${h.mid}</em></span>
            <span class="layer"><abbr title="High cloud (above ~6 km, often thin cirrus)">H</abbr>${bar(h.high, "high")}<em>${h.high}</em></span>
          </span>
          <span class="h-moon">${malt > 0 ? `${n.moon.icon} ${Math.round(malt)}°` : `<span class="muted">down</span>`}</span>
          <span class="h-dew ${dewWarn ? "warn" : ""}">${dewWarn ? "💧 " : ""}${h.rh}%<small>Δ${spread.toFixed(1)}°</small></span>
          <span class="h-wind">${Math.round(h.wind)}<small>km/h${h.gust != null ? ` · g${Math.round(h.gust)}` : ""}</small></span>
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
    const data = await fetchForecast(state.place);
    if (seq !== loadSeq) return; // a newer location was chosen meanwhile
    state.data = data;
    state.tz = data.timezone || "UTC";
    state.nights = buildNights(data, buildHours(data));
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


/* ---------- Bortle ---------- */

const overrideKey = () => `bortle:${state.place.lat.toFixed(2)},${state.place.lon.toFixed(2)}`;

function currentBortle() {
  const o = parseInt(store.get(overrideKey()), 10);
  if (o >= 1 && o <= 9) return { value: o, source: "manual" };
  if (state.bortle.atlas) return { value: state.bortle.atlas.bortle, source: "atlas" };
  return null;
}

let bortleSeq = 0;
async function loadBortle() {
  const seq = ++bortleSeq;
  state.bortle = { status: "loading", atlas: null };
  renderBortle();
  const { lat, lon } = state.place;
  let atlas = null;
  try { atlas = await atlasZone(lat, lon); } catch { atlas = null; }
  if (seq !== bortleSeq) return;
  state.bortle = { status: atlas ? "ok" : "na", atlas };
  renderBortle();
}

function scaleHTML(value) {
  return `<span class="bscale" aria-hidden="true">${[1, 2, 3, 4, 5, 6, 7, 8, 9]
    .map((i) => `<span class="bseg${i === value ? " on" : ""}" style="background:${BORTLE_COLORS[i]}"></span>`)
    .join("")}</span>`;
}

function renderBortle() {
  const slot = $("#bortle-slot");
  if (slot && state.place) {
    const b = currentBortle();
    if (!b) {
      slot.innerHTML = `<span class="stat-k">Sky darkness</span>
        <span class="stat-v">${state.bortle.status === "loading" ? "…" : "Bortle ?"}</span>
        <span class="stat-s">${state.bortle.status === "loading" ? "checking light-pollution atlas" : "no atlas data here · tap to set"}</span>`;
    } else {
      const info = BORTLE[b.value];
      slot.innerHTML = `<span class="stat-k">Sky darkness</span>
        <span class="stat-v">Bortle ${b.value}${b.source === "manual" ? ' <span class="tag">set by you</span>' : ""}</span>
        ${scaleHTML(b.value)}
        <span class="stat-s">${esc(info.name)}</span>`;
    }
    slot.setAttribute("aria-label", b ? `Sky darkness: Bortle ${b.value}, ${BORTLE[b.value].name}. Show details` : "Sky darkness: unknown. Set it");
  }
  if (!$("#bortle-panel").hidden) renderBortlePanel();
}

function renderBortlePanel() {
  const panel = $("#bortle-panel");
  const b = currentBortle();
  const a = state.bortle.atlas;
  const info = b ? BORTLE[b.value] : null;
  const opts = [`<option value="">Atlas estimate${a ? ` (Bortle ${a.bortle})` : " (unavailable)"}</option>`]
    .concat([1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) =>
      `<option value="${i}"${b?.source === "manual" && b.value === i ? " selected" : ""}>Bortle ${i} — ${BORTLE[i].name}</option>`))
    .join("");
  panel.innerHTML = `
    <div class="bp-body">
      <canvas class="sky-disc" width="180" height="180" aria-hidden="true"></canvas>
      <div class="bp-text">
        <p class="bp-title">${b ? `Bortle ${b.value}` : "Bortle unknown"}<span>${info ? esc(info.name) : ""}</span></p>
        ${b ? scaleHTML(b.value) : ""}
        <p class="bp-scale-legend" aria-hidden="true"><span>1 · darkest</span><span>9 · inner city</span></p>
        ${info ? `<p>${esc(info.note)}</p><p class="muted small">Naked-eye limiting magnitude ≈ ${info.nelm}</p>` : ""}
        ${a ? `<p class="muted small">Atlas ${a.year}: zone ${a.zone} · ${a.sqm} mag/arcsec² · ${a.lpi}× natural sky glow</p>` : `<p class="muted small">${state.bortle.status === "loading" ? "Checking the light-pollution atlas…" : "The atlas has no data for this spot."}</p>`}
      </div>
    </div>
    <label class="bp-override">Your sky here
      <select id="bortle-select">${opts}</select>
    </label>
    <p class="muted small bp-foot">Estimate from <a href="https://djlorenz.github.io/astronomy/lp/" target="_blank" rel="noopener">David Lorenz’s Light Pollution Atlas</a> (modelled from satellite data, zenith brightness). The disc is an illustration, not a photo.</p>`;
  if (b) drawSkyDisc(panel.querySelector(".sky-disc"), b.value);
  else panel.querySelector(".sky-disc").remove();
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
