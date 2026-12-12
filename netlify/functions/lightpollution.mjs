// GET /api/lightpollution?lat=41.39&lng=2.17
// Server-side proxy for the DarkSkySites API so the API key never reaches
// the browser. Set DARKSKYSITES_API_KEY in Netlify → Site configuration →
// Environment variables. Responses are cached on Netlify's CDN per location
// (the modelled data changes monthly at most), which keeps us far inside the
// free plan's 500 calls/day.

const API = "https://darkskysites.com/api";
const AZ_STEP = 30;          // 12 compass directions
const ALTITUDES = [15, 45];  // low horizon band + mid-sky band

const json = (status, body, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });

async function call(path, key, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { "x-api-key": key, ...(init.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `DarkSkySites HTTP ${res.status}`);
  return body;
}

export default async (req) => {
  const key = process.env.DARKSKYSITES_API_KEY;
  if (!key) return json(503, { error: "DARKSKYSITES_API_KEY is not set" });

  const url = new URL(req.url);
  // Round to ~1 km so nearby requests share one cache entry.
  const lat = Math.round(parseFloat(url.searchParams.get("lat")) * 100) / 100;
  const lng = Math.round(parseFloat(url.searchParams.get("lng")) * 100) / 100;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return json(400, { error: "lat and lng are required" });
  }

  const [zenith, horizon] = await Promise.allSettled([
    call(`/sqm?lat=${lat}&lng=${lng}`, key),
    call(`/sqm/directions`, key, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        latitude: lat,
        longitude: lng,
        profile: { type: "horizon", azimuthStep: AZ_STEP, altitudes: ALTITUDES },
      }),
    }),
  ]);

  if (zenith.status === "rejected" && horizon.status === "rejected") {
    return json(502, { error: zenith.reason?.message || "DarkSkySites unavailable" });
  }

  const z = zenith.status === "fulfilled" ? zenith.value : null;
  const h = horizon.status === "fulfilled" ? horizon.value : null;
  const body = {
    lat,
    lng,
    zenith: z && typeof z.sqm === "number" ? {
      sqm: z.sqm,
      bortle: z.bortleClass,
      description: z.bortleDescription,
      dataset: z.dataset?.id ?? null,
      fallbackUsed: !!z.dataset?.fallbackUsed,
      quality: z.quality?.status ?? null,
      flags: z.quality?.flags ?? [],
    } : null,
    horizon: h && Array.isArray(h.results) ? {
      dataset: h.dataset?.id ?? null,
      azimuthStep: AZ_STEP,
      altitudes: ALTITUDES,
      samples: h.results
        .filter((r) => typeof r.sqm === "number")
        .map((r) => ({ alt: r.alt, az: r.az, sqm: r.sqm, bortle: r.bortleClass })),
    } : null,
    attribution: "darkskysites.com",
  };

  // Cache complete answers for 30 days on the CDN; partial ones briefly.
  const complete = body.zenith && body.horizon;
  return json(200, body, {
    "Cache-Control": "public, max-age=86400",
    "Netlify-CDN-Cache-Control": complete
      ? "public, durable, s-maxage=2592000" // no stale-while-revalidate: see api-v1.mjs
      : "public, s-maxage=600",
    "Netlify-Vary": "query=lat|lng",
  });
};

export const config = { path: "/api/lightpollution" };
