// Minimal sun & moon ephemeris for astrophotography planning.
// Formulas follow the low-precision algorithms published at aa.quae.nl
// (Astronomy Answers), accurate to a few arc-minutes — plenty for
// "is the sun below -18°" and "is the moon up".

const PI = Math.PI;
const rad = PI / 180;
const DAY_MS = 86400000;
const J1970 = 2440588;
const J2000 = 2451545;
const OBLIQUITY = rad * 23.4397;

const toDays = (ms) => ms / DAY_MS - 0.5 + J1970 - J2000;

const rightAscension = (l, b) =>
  Math.atan2(Math.sin(l) * Math.cos(OBLIQUITY) - Math.tan(b) * Math.sin(OBLIQUITY), Math.cos(l));
const declination = (l, b) =>
  Math.asin(Math.sin(b) * Math.cos(OBLIQUITY) + Math.cos(b) * Math.sin(OBLIQUITY) * Math.sin(l));
const altitude = (H, phi, dec) =>
  Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
const siderealTime = (d, lw) => rad * (280.16 + 360.9856235 * d) - lw;

function sunCoords(d) {
  const M = rad * (357.5291 + 0.98560028 * d);
  const C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + rad * 102.9372 + PI;
  return { dec: declination(L, 0), ra: rightAscension(L, 0) };
}

function moonCoords(d) {
  const L = rad * (218.316 + 13.176396 * d);
  const M = rad * (134.963 + 13.064993 * d);
  const F = rad * (93.272 + 13.22935 * d);
  const l = L + rad * 6.289 * Math.sin(M);
  const b = rad * 5.128 * Math.sin(F);
  return { ra: rightAscension(l, b), dec: declination(l, b), dist: 385001 - 20905 * Math.cos(M) };
}

/** Sun altitude in degrees at instant `ms` (epoch millis). */
export function sunAltitude(ms, lat, lon) {
  const d = toDays(ms);
  const lw = rad * -lon;
  const c = sunCoords(d);
  return altitude(siderealTime(d, lw) - c.ra, rad * lat, c.dec) / rad;
}

/** Moon altitude in degrees at instant `ms`. */
export function moonAltitude(ms, lat, lon) {
  const d = toDays(ms);
  const lw = rad * -lon;
  const c = moonCoords(d);
  return altitude(siderealTime(d, lw) - c.ra, rad * lat, c.dec) / rad;
}

// Galactic centre (Sgr A*), J2000. Precession since 2000 shifts it < 0.4°,
// irrelevant for "is the core above 10°".
const GC_RA = rad * 266.405;
const GC_DEC = rad * -29.008;

/** Altitude in degrees of the Milky Way core (galactic centre) at instant `ms`. */
export function coreAltitude(ms, lat, lon) {
  const d = toDays(ms);
  return altitude(siderealTime(d, rad * -lon) - GC_RA, rad * lat, GC_DEC) / rad;
}

/** Moon illuminated fraction (0..1) and phase (0 new → 0.5 full → 1 new). */
export function moonIllumination(ms) {
  const d = toDays(ms);
  const s = sunCoords(d);
  const m = moonCoords(d);
  const sdist = 149598000;
  const phi = Math.acos(
    Math.sin(s.dec) * Math.sin(m.dec) + Math.cos(s.dec) * Math.cos(m.dec) * Math.cos(s.ra - m.ra)
  );
  const inc = Math.atan2(sdist * Math.sin(phi), m.dist - sdist * Math.cos(phi));
  const angle = Math.atan2(
    Math.cos(s.dec) * Math.sin(s.ra - m.ra),
    Math.sin(s.dec) * Math.cos(m.dec) - Math.cos(s.dec) * Math.sin(m.dec) * Math.cos(s.ra - m.ra)
  );
  return {
    fraction: (1 + Math.cos(inc)) / 2,
    phase: 0.5 + (0.5 * inc * (angle < 0 ? -1 : 1)) / PI,
  };
}

export function moonPhaseInfo(phase) {
  const names = [
    ["🌑", "New moon"], ["🌒", "Waxing crescent"], ["🌓", "First quarter"], ["🌔", "Waxing gibbous"],
    ["🌕", "Full moon"], ["🌖", "Waning gibbous"], ["🌗", "Last quarter"], ["🌘", "Waning crescent"],
  ];
  const [icon, name] = names[Math.round(phase * 8) % 8];
  return { icon, name };
}

const STEP_MS = 5 * 60 * 1000;

/**
 * Find contiguous runs inside [startMs, endMs) where predicate(t) is true.
 * Returns [{start, end}] in epoch ms, resolved to 5 minutes.
 */
export function findRuns(startMs, endMs, predicate) {
  const runs = [];
  let runStart = null;
  for (let t = startMs; t <= endMs; t += STEP_MS) {
    const on = predicate(t);
    if (on && runStart === null) runStart = t;
    if (!on && runStart !== null) {
      runs.push({ start: runStart, end: t });
      runStart = null;
    }
  }
  if (runStart !== null) runs.push({ start: runStart, end: endMs });
  return runs;
}

/**
 * Describe the night that begins on the local day whose noon is `noonMs`.
 * Scans noon → next noon so a single night is always one contiguous run.
 *   night: sun below the horizon (sunset → sunrise)
 *   dark:  sun below -18° (astronomical darkness)
 *   moonUp: runs during the night when the moon is above the horizon
 */
export function describeNight(noonMs, lat, lon) {
  const end = noonMs + DAY_MS;
  const longest = (runs) => runs.reduce((a, r) => (!a || r.end - r.start > a.end - a.start ? r : a), null);

  const night = longest(findRuns(noonMs, end, (t) => sunAltitude(t, lat, lon) < -0.833));
  const dark = longest(findRuns(noonMs, end, (t) => sunAltitude(t, lat, lon) < -18));
  const moonUp = night ? findRuns(night.start, night.end, (t) => moonAltitude(t, lat, lon) > 0) : [];

  // Moon brightness at the middle of the night (or of the scan window).
  const mid = night ? (night.start + night.end) / 2 : noonMs + DAY_MS / 2;
  const illum = moonIllumination(mid);

  // Milky Way core: when it's at least 10° up during astronomical darkness.
  let core = null;
  if (dark) {
    const run = longest(findRuns(dark.start, dark.end, (t) => coreAltitude(t, lat, lon) >= 10));
    if (run) {
      let maxAlt = -90;
      for (let t = run.start; t <= run.end; t += STEP_MS) maxAlt = Math.max(maxAlt, coreAltitude(t, lat, lon));
      core = { ...run, maxAlt };
    }
  }

  return { night, dark, moonUp, core, moon: { ...illum, ...moonPhaseInfo(illum.phase) } };
}
