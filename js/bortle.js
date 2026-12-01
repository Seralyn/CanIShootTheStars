// Bortle estimate from David Lorenz's Light Pollution Atlas
// (https://djlorenz.github.io/astronomy/lp/). The atlas tiles are standard
// Web-Mercator XYZ tiles, 1024 px, native zoom ≤ 6, drawn with a fixed
// 16-colour palette — one colour per light-pollution zone — so reading the
// pixel under a location gives its zone exactly.

const TILE_YEARS = [2025, 2024];
const ZOOM = 6; // highest native zoom the atlas publishes
const TILE = 1024;
const tileURL = (year, z, x, y) =>
  `https://djlorenz.github.io/astronomy/image_tiles/tiles${year}/tile_${z}_${x}_${y}.png`;

// Atlas legend (colorbar at djlorenz.github.io/astronomy/lp/colors.html).
// sqm = zenith sky brightness in mag/arcsec² (higher = darker).
// Bortle classes follow the common SQM→Bortle bands, whose limits coincide
// with the atlas zone boundaries.
export const ZONES = [
  { zone: "0",  rgb: [0, 0, 0],       lpi: "< 0.01",      sqm: "21.99–22.00", bortle: 1 },
  { zone: "1a", rgb: [34, 34, 34],    lpi: "0.01–0.06",   sqm: "21.93–21.99", bortle: 2 },
  { zone: "1b", rgb: [66, 66, 66],    lpi: "0.06–0.11",   sqm: "21.89–21.93", bortle: 2 },
  { zone: "2a", rgb: [20, 47, 114],   lpi: "0.11–0.19",   sqm: "21.81–21.89", bortle: 3 },
  { zone: "2b", rgb: [33, 84, 216],   lpi: "0.19–0.33",   sqm: "21.69–21.81", bortle: 3 },
  { zone: "3a", rgb: [15, 87, 20],    lpi: "0.33–0.58",   sqm: "21.51–21.69", bortle: 4 },
  { zone: "3b", rgb: [31, 161, 42],   lpi: "0.58–1.00",   sqm: "21.25–21.51", bortle: 4 },
  { zone: "4a", rgb: [110, 100, 30],  lpi: "1.00–1.73",   sqm: "20.91–21.25", bortle: 4 },
  { zone: "4b", rgb: [184, 166, 37],  lpi: "1.73–3.00",   sqm: "20.49–20.91", bortle: 4 },
  { zone: "5a", rgb: [191, 100, 30],  lpi: "3.00–5.20",   sqm: "20.02–20.49", bortle: 5 },
  { zone: "5b", rgb: [253, 150, 80],  lpi: "5.20–9.00",   sqm: "19.50–20.02", bortle: 5 },
  { zone: "6a", rgb: [251, 90, 73],   lpi: "9.00–15.59",  sqm: "18.95–19.50", bortle: 6 },
  { zone: "6b", rgb: [251, 153, 138], lpi: "15.59–27.00", sqm: "18.38–18.95", bortle: 7 },
  { zone: "7a", rgb: [160, 160, 160], lpi: "27.00–46.77", sqm: "17.80–18.38", bortle: 8 },
  { zone: "7b", rgb: [242, 242, 242], lpi: "> 46.77",     sqm: "< 17.80",     bortle: 9 },
  { zone: "7b", rgb: [255, 255, 255], lpi: "> 46.77",     sqm: "< 17.80",     bortle: 9 },
];

export const BORTLE = [
  null,
  { name: "Excellent dark site", nelm: "7.6–8.0", note: "Zodiacal light, gegenschein and airglow visible; the Milky Way casts shadows." },
  { name: "Typical truly dark site", nelm: "7.1–7.5", note: "Summer Milky Way highly structured; clouds look like black holes in the stars." },
  { name: "Rural sky", nelm: "6.6–7.0", note: "Some light domes on the horizon; Milky Way still shows clear structure." },
  { name: "Rural/suburban transition", nelm: "6.1–6.5", note: "Light domes in several directions; Milky Way visible but lacking detail near the horizon." },
  { name: "Suburban sky", nelm: "5.6–6.0", note: "Milky Way weak or invisible near the horizon, washed out overhead." },
  { name: "Bright suburban sky", nelm: "5.1–5.5", note: "Milky Way only near the zenith, if at all; sky glows grey-white." },
  { name: "Suburban/urban transition", nelm: "4.6–5.0", note: "Whole sky has a grey-white hue; Milky Way invisible." },
  { name: "City sky", nelm: "4.1–4.5", note: "Sky glows orange or white; only bright constellations are recognisable." },
  { name: "Inner-city sky", nelm: "≤ 4.0", note: "Only the Moon, planets and a few bright stars; narrowband imaging territory." },
];

// Colours used for the 1–9 scale, borrowed from the atlas so the bar reads
// like the light-pollution maps astrophotographers already know.
export const BORTLE_COLORS = [
  null, "#000000", "#424242", "#2154d8", "linear-gradient(90deg,#1fa12a,#b8a625)",
  "#fd9650", "#fb5a49", "#fb998a", "#a0a0a0", "#f2f2f2",
];

const tileCache = new Map();

function loadTile(url) {
  if (!tileCache.has(url)) {
    tileCache.set(url, new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, 0, 0);
        resolve(ctx);
      };
      img.onerror = () => reject(new Error("tile unavailable"));
      img.src = url;
    }));
    tileCache.get(url).catch(() => tileCache.delete(url));
  }
  return tileCache.get(url);
}

function nearestZone([r, g, b]) {
  let best = null;
  let bestD = Infinity;
  for (const z of ZONES) {
    const d = (z.rgb[0] - r) ** 2 + (z.rgb[1] - g) ** 2 + (z.rgb[2] - b) ** 2;
    if (d < bestD) { bestD = d; best = z; }
  }
  return bestD < 40 * 40 ? best : null;
}

/** Look up the atlas zone at lat/lon. Resolves to {…zone, year} or null. */
export async function atlasZone(lat, lon) {
  if (Math.abs(lat) > 84) return null;
  const n = 2 ** ZOOM;
  const xf = ((lon + 180) / 360) * n;
  const latR = (lat * Math.PI) / 180;
  const yf = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  const tx = Math.floor(xf);
  const ty = Math.floor(yf);
  const px = Math.min(TILE - 1, Math.floor((xf - tx) * TILE));
  const py = Math.min(TILE - 1, Math.floor((yf - ty) * TILE));

  for (const year of TILE_YEARS) {
    try {
      const ctx = await loadTile(tileURL(year, ZOOM, tx, ty));
      const [r, g, b, a] = ctx.getImageData(px, py, 1, 1).data;
      if (a < 128) return null;
      const z = nearestZone([r, g, b]);
      return z ? { ...z, year } : null;
    } catch {
      /* try an older edition */
    }
  }
  return null;
}

/* ---------- simulated sky disc ---------- */

function rng(seed) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

const STAR_COUNT = [0, 520, 380, 260, 160, 95, 52, 26, 12, 5];
const MILKY_WAY = [0, 0.55, 0.42, 0.25, 0.1, 0.03, 0, 0, 0, 0];
const SKY = [
  null,
  ["#03050c", "#070b18"], ["#04070f", "#0b1022"], ["#060a16", "#121a32"], ["#0a1020", "#22263a"],
  ["#121726", "#3a3340"], ["#1c2030", "#55463f"], ["#262836", "#6c5545"], ["#34333c", "#80634c"], ["#423f44", "#957154"],
];

/** Draw an all-sky disc approximating what the eye sees at a Bortle class. */
export function drawSkyDisc(canvas, bortle) {
  const dpr = window.devicePixelRatio || 1;
  const size = canvas.clientWidth || 200;
  canvas.width = size * dpr;
  canvas.height = size * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const r = size / 2;

  ctx.save();
  ctx.beginPath();
  ctx.arc(r, r, r, 0, Math.PI * 2);
  ctx.clip();

  // Sky: darker zenith (centre), light-dome glow toward the horizon (edge).
  const [zenith, horizon] = SKY[bortle];
  const g = ctx.createRadialGradient(r, r, 0, r, r, r);
  g.addColorStop(0, zenith);
  g.addColorStop(0.65, zenith);
  g.addColorStop(1, horizon);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  const rand = rng(42 + bortle);

  // Milky Way: a soft diagonal band with dense faint stars.
  const mw = MILKY_WAY[bortle];
  if (mw > 0) {
    ctx.save();
    ctx.translate(r, r);
    ctx.rotate(-0.6);
    const band = ctx.createLinearGradient(0, -r * 0.35, 0, r * 0.35);
    band.addColorStop(0, "rgba(200,210,255,0)");
    band.addColorStop(0.5, `rgba(200,210,255,${mw * 0.35})`);
    band.addColorStop(1, "rgba(200,210,255,0)");
    ctx.fillStyle = band;
    ctx.fillRect(-r, -r * 0.35, size, r * 0.7);
    for (let i = 0; i < 900 * mw; i++) {
      const x = (rand() - 0.5) * size;
      const y = (rand() + rand() + rand() - 1.5) * r * 0.3;
      ctx.fillStyle = `rgba(230,235,255,${0.15 + rand() * 0.35 * mw})`;
      ctx.fillRect(x, y, 0.6, 0.6);
    }
    ctx.restore();
  }

  // Stars: brightness-weighted so bright ones survive at high Bortle.
  for (let i = 0; i < STAR_COUNT[bortle]; i++) {
    const a = rand() * Math.PI * 2;
    const d = Math.sqrt(rand()) * r * 0.97;
    const x = r + Math.cos(a) * d;
    const y = r + Math.sin(a) * d;
    // Most stars are faint pinpricks; a few bright ones get a little size.
    // Brightest first, so the handful left at high Bortle are the bright ones.
    const bright = i < 10 ? 0.75 + rand() * 0.25 : rand() ** 3;
    const rad = 0.3 + bright ** 3 * 1.4;
    ctx.fillStyle = `rgba(255,255,255,${0.25 + bright * 0.75})`;
    ctx.beginPath();
    ctx.arc(x, y, rad, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  ctx.strokeStyle = "rgba(255,255,255,0.15)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(r, r, r - 0.5, 0, Math.PI * 2);
  ctx.stroke();
}

/* ---------- SQM ↔ Bortle helpers (shared by both data sources) ---------- */

// Upper SQM edge of each Bortle class (index = class). Class 9 runs down to ~17.
export const SQM_EDGES = [null, 22.0, 21.99, 21.89, 21.69, 20.49, 19.5, 18.94, 18.38, 17.8, 17.0];
export const SQM_MIN = 17.0;
export const SQM_MAX = 22.0;

// Solid colours per class (atlas hues), for SVG fills.
export const BORTLE_SOLID = [null, "#0b0b0b", "#424242", "#2154d8", "#6ea32a", "#fd9650", "#fb5a49", "#fb998a", "#a0a0a0", "#f2f2f2"];

export function sqmToBortle(sqm) {
  for (let i = 1; i <= 8; i++) if (sqm >= SQM_EDGES[i + 1]) return i;
  return 9;
}

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** Continuous colour for an SQM value, blending across the Bortle hues. */
export function sqmColor(sqm) {
  const s = Math.max(SQM_MIN, Math.min(SQM_MAX, sqm));
  const b = sqmToBortle(s);
  const hi = SQM_EDGES[b];
  const lo = SQM_EDGES[b + 1];
  const t = Math.max(0, Math.min(1, (hi - s) / (hi - lo)));
  const a = hex(BORTLE_SOLID[b]);
  const c = hex(BORTLE_SOLID[Math.min(9, b + 1)]);
  const mix = a.map((v, i) => Math.round(v + (c[i] - v) * t * 0.5));
  return `rgb(${mix.join(",")})`;
}

/** Parse an atlas zone SQM range like "21.51–21.69" or "< 17.80". */
export function zoneSqmRange(z) {
  const nums = (z.sqm.match(/\d+\.\d+/g) || []).map(Number);
  if (z.sqm.startsWith("<")) return [SQM_MIN, nums[0]];
  return [Math.min(...nums), Math.max(...nums)];
}

export const COMPASS = ["N", "NNE", "ENE", "E", "ESE", "SSE", "S", "SSW", "WSW", "W", "WNW", "NNW"];
export const compassName = (az) => ["N", "NE", "NE", "E", "SE", "SE", "S", "SW", "SW", "W", "NW", "NW"][Math.round(az / 30) % 12];
