// The live sky behind the big cloud number: a gradient for the time of day,
// stars at night, and drifting clouds drawn by a small WebGL shader.
// No images. The clouds cover the share of sky the page's number says.
//
// Kept light on batteries: about 20 frames a second at a low resolution
// (clouds are soft, so scaling up doesn't show), and it stops completely when
// scrolled away, when the tab is hidden and in night-vision mode. With
// "reduce motion" on, it draws a still picture.

const FRAME_MS = 50;
const MAX_PIXELS = { realistic: 130000, stylised: 500000 }; // canvas size cap; flat shapes need sharper edges
const EASE_MS = 1200;        // how fast the sky moves to new conditions

const VERT = "attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }";

const FRAG = `
precision highp float;
uniform vec2 uSize;      // canvas pixels
uniform vec2 uCss;       // CSS pixels
uniform float uTime;     // seconds of drift
uniform vec2 uCover;     // share of sky: x thick (low + mid), y thin (high)
uniform vec2 uCut;       // noise thresholds for those shares
uniform vec3 uLit, uShade, uWisp;
uniform float uFlat;     // 0 realistic, 1 stylised (flat cut-paper shapes)

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x),
             mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p + 7.3;
    a *= 0.5;
  }
  return v;
}
float thickNoise(vec2 p) {
  vec2 warp = vec2(noise(p * 1.7 + 3.1), noise(p * 1.7 + 11.7)) - 0.5;
  p += warp * 0.3;
  // Rounded lumps on top of the soft shape give the edges a puffy look.
  float puff = 0.0, a = 0.5;
  vec2 q = p * 2.6;
  for (int i = 0; i < 3; i++) {
    puff += a * (1.0 - abs(2.0 * noise(q) - 1.0));
    q = mat2(1.6, 1.2, -1.2, 1.6) * q + 3.7;
    a *= 0.5;
  }
  return fbm(p) * 0.78 + puff * 0.22;
}
float thinNoise(vec2 p) {
  p = mat2(0.95, 0.31, -0.31, 0.95) * p;         // wisps lie slightly tilted
  vec2 warp = vec2(fbm(p * 0.7 + 5.2), fbm(p * 0.7 + 21.4)) - 0.5;
  return fbm(vec2(p.x * 0.55, p.y * 2.1) + warp * 1.7);
}
// Stylised: big smooth shapes in flat tones, with long streaks for thin cloud.
float flatNoise(vec2 p) { return 0.7 * noise(p) + 0.3 * noise(p * 2.1 + 7.3); }
float streakNoise(vec2 p) { return 0.7 * noise(vec2(p.x * 0.6, p.y * 5.0)) + 0.3 * noise(vec2(p.x * 1.3, p.y * 9.0) + 4.1); }
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float down = 1.0 - uv.y;
  vec2 p = vec2((uv.x - 0.5) * uCss.x, down * uCss.y) / 260.0;
  vec2 a = p * vec2(1.0, 1.35) + vec2(40.0 - uTime * 0.011, 9.0);
  float n = thickNoise(a);
#ifdef MEASURE
  gl_FragColor = vec4(n, thinNoise(p + vec2(80.0, 31.0)), flatNoise(a * 1.3), streakNoise(p + vec2(80.0, 31.0)));
  return;
#endif
  float grain = (hash(gl_FragCoord.xy) - 0.5) / 255.0;  // hides banding
  if (uFlat > 0.5) {
    float px = 260.0 * uSize.x / uCss.x;                 // canvas pixels per noise unit
    float e = 2.5 / px;                                   // soft edge, about a pixel
    float m = flatNoise(a * 1.3);
    float s0 = smoothstep(uCut.x - e, uCut.x + e, m) * step(0.005, uCover.x);
    float s1 = smoothstep(uCut.x + 0.09 - e, uCut.x + 0.09 + e, m);
    float s2 = smoothstep(uCut.x + 0.19 - e, uCut.x + 0.19 + e, m);
    vec3 tone = mix(mix(uShade, mix(uShade, uLit, 0.45), s1), mix(uShade, uLit, 0.85), s2);
    float k = streakNoise(p + vec2(80.0 - uTime * 0.006, 31.0));
    float t = smoothstep(uCut.y - e * 3.0, uCut.y + e * 3.0, k) * step(0.005, uCover.y) * 0.38;
    float al = s0 + t * (1.0 - s0);
    gl_FragColor = vec4(clamp(tone * s0 + uWisp * t * (1.0 - s0) + grain, 0.0, al), al);
    return;
  }
  float thick = smoothstep(uCut.x - 0.075, uCut.x + 0.075, n) * step(0.005, uCover.x);
  // Light from above: compare the density with a point a little higher up.
  float relief = clamp((n - thickNoise(a - vec2(0.06, 0.13))) * 2.6 + 0.55, 0.0, 1.0);
  float depth = smoothstep(uCut.x, uCut.x + 0.4, n);
  vec3 body = mix(uShade, uLit, relief * (1.0 - 0.4 * depth));

  float w = thinNoise(p + vec2(80.0 - uTime * 0.006, 31.0));
  float veil = smoothstep(uCut.y - 0.1, uCut.y + 0.1, w) * step(0.005, uCover.y);
  float wisp = veil * (0.24 + 0.5 * smoothstep(uCut.y, uCut.y + 0.3, w));

  float aThick = thick * 0.95;
  float alpha = aThick + wisp * (1.0 - aThick);
  vec3 col = body * aThick + uWisp * wisp * (1.0 - aThick);
  gl_FragColor = vec4(clamp(col + grain, 0.0, alpha), alpha);
}`;

// Noise value exceeded by 0, 5, 10 … 100% of the sky, measured from the
// shader's own noise, so that a 40% setting really covers 40%.
const CUTS = {
  realistic: {
    thick: [0.898, 0.69, 0.65, 0.62, 0.596, 0.575, 0.555, 0.537, 0.52, 0.503, 0.486, 0.469, 0.452, 0.435, 0.417, 0.398, 0.377, 0.353, 0.325, 0.285, 0.071],
    thin: [0.89, 0.69, 0.65, 0.62, 0.596, 0.575, 0.556, 0.537, 0.52, 0.503, 0.486, 0.469, 0.452, 0.435, 0.416, 0.396, 0.375, 0.351, 0.322, 0.282, 0.063],
  },
  stylised: {
    thick: [0.984, 0.77, 0.718, 0.68, 0.648, 0.619, 0.592, 0.567, 0.543, 0.52, 0.498, 0.475, 0.452, 0.428, 0.404, 0.378, 0.35, 0.319, 0.282, 0.233, 0.016],
    thin: [0.984, 0.771, 0.719, 0.682, 0.65, 0.622, 0.595, 0.571, 0.547, 0.524, 0.501, 0.479, 0.455, 0.432, 0.407, 0.381, 0.353, 0.321, 0.284, 0.233, 0.02],
  },
};

const cutFor = (table, share) => {
  if (share >= 0.995) return table[20] - 0.2; // no gaps at all
  const x = Math.max(0, Math.min(1, share)) * 20, i = Math.min(19, Math.floor(x));
  return table[i] + (table[i + 1] - table[i]) * (x - i);
};

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lerp = (a, b, f) => a + (b - a) * f;
const mix = (a, b, f) => a.map((v, i) => lerp(v, b[i], f));
const css = (c) => `rgb(${c.map((v) => Math.round(v * 255)).join(" ")})`;

// Colours by sun altitude (°). Daylight is deliberately deep: the text on top is white.
const LIGHT = [
  { alt: -18, top: "#050916", low: "#0c1430", lit: "#39435c", shade: "#1b2236", wisp: "#56627f" },
  { alt: -10, top: "#0b1534", low: "#243158", lit: "#46506c", shade: "#222b45", wisp: "#6a7593" },
  { alt: -3, top: "#1a2c5c", low: "#6b4a63", lit: "#8a6c7c", shade: "#3a3f5c", wisp: "#b08c96" },
  { alt: 3, top: "#24508a", low: "#7a6a78", lit: "#94858c", shade: "#4a546b", wisp: "#b3a3a4" },
  { alt: 12, top: "#1c5698", low: "#3c78b0", lit: "#8f9eb4", shade: "#505e74", wisp: "#a9bdd4" },
].map((s) => ({ alt: s.alt, ...Object.fromEntries(["top", "low", "lit", "shade", "wisp"].map((k) => [k, hex(s[k])])) }));
const MOONLIT = { lit: hex("#6f7d9b"), shade: hex("#2b3550"), wisp: hex("#8494b4") };

/** Sky colours for a sun altitude, with night clouds brightened by moonlight (0–1). */
export function skyColours(sunAlt, moonlight = 0) {
  let i = LIGHT.findIndex((s) => s.alt >= sunAlt);
  if (i < 0) i = LIGHT.length - 1;
  const b = LIGHT[i], a = LIGHT[Math.max(0, i - 1)];
  const f = b.alt === a.alt ? 0 : Math.max(0, Math.min(1, (sunAlt - a.alt) / (b.alt - a.alt)));
  const out = Object.fromEntries(["top", "low", "lit", "shade", "wisp"].map((k) => [k, mix(a[k], b[k], f)]));
  const night = Math.max(0, Math.min(1, (-4 - sunAlt) / 8)) * moonlight;
  for (const k of ["lit", "shade", "wisp"]) out[k] = mix(out[k], MOONLIT[k], night);
  // How much to shade the sky behind the text: bright skies need more.
  out.scrim = Math.max(0, Math.min(1, (sunAlt + 6) / 12));
  // Stars come out between nautical and astronomical dusk; a bright moon drowns some.
  out.stars = Math.max(0, Math.min(1, (-7 - sunAlt) / 9)) * (1 - 0.4 * moonlight);
  return out;
}

/** Split total cover into thick and thin so that, overlapped, they add up to the total (0–1). */
export function splitCover(pct, thickPct) {
  const total = Math.max(0, Math.min(100, pct ?? 0)) / 100;
  // No layer data: draw ordinary cloud rather than guess that it is thin.
  const thick = Math.min(total, thickPct == null ? total : Math.max(0, thickPct) / 100);
  return { thick, thin: thick >= 1 ? 0 : (total - thick) / (1 - thick) };
}

/**
 * Attach the sky to `el`. Two attributes choose the version, and can change at
 * any time (call refresh() after): data-look "realistic" or "stylised", and
 * data-area "page" or "top" (top section only, see styles.css). The web app
 * uses realistic + page; all four are meant to be a setting in the mobile app.
 * Returns { set(conditions), refresh() }.
 */
export function createSky(el) {
  const canvas = el.querySelector("canvas");
  const stars = el.querySelector(".hero-stars");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let gl = null, u = {}, target = null, shown = null, from = null, easeStart = 0;
  let inView = true, timer = 0, raf = 0, drift = 0, last = 0;

  const look = () => (el.dataset.look === "stylised" ? "stylised" : "realistic");
  const red = () => document.documentElement.dataset.red === "on";
  const active = () => target && inView && !document.hidden && !red();

  function setup() {
    gl = canvas.getContext("webgl", { alpha: true, antialias: false, depth: false, powerPreference: "low-power" });
    if (!gl) return;
    const hp = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      gl.attachShader(prog, s);
    }
    gl.linkProgram(prog);
    if (!hp?.precision || !gl.getProgramParameter(prog, gl.LINK_STATUS)) { gl = null; return; }
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    u = Object.fromEntries(["uSize", "uCss", "uTime", "uCover", "uCut", "uLit", "uShade", "uWisp", "uFlat"]
      .map((n) => [n, gl.getUniformLocation(prog, n)]));
  }

  function draw(now) {
    const f = from ? Math.min(1, (now - easeStart) / EASE_MS) : 1;
    shown = f >= 1 ? target : Object.fromEntries(Object.entries(target).map(([k, v]) =>
      [k, Array.isArray(v) ? mix(from[k], v, f) : lerp(from[k], v, f)]));
    if (f >= 1) from = null;
    el.style.setProperty("--sky-top", css(shown.top));
    el.style.setProperty("--sky-low", css(shown.low));
    el.style.setProperty("--scrim", shown.scrim.toFixed(3));
    stars.style.opacity = shown.stars.toFixed(3);
    if (!gl) return;
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    const k = Math.min(look() === "stylised" ? 1.5 : 0.6, Math.sqrt(MAX_PIXELS[look()] / (w * h)));
    const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    gl.viewport(0, 0, cw, ch);
    gl.uniform2f(u.uSize, cw, ch);
    gl.uniform2f(u.uCss, w, h);
    gl.uniform1f(u.uTime, drift);
    gl.uniform2f(u.uCover, shown.thick, shown.thin);
    gl.uniform2f(u.uCut, cutFor(CUTS[look()].thick, shown.thick), cutFor(CUTS[look()].thin, shown.thin));
    gl.uniform1f(u.uFlat, look() === "stylised" ? 1 : 0);
    // A closed cloud deck is darker than scattered clouds.
    gl.uniform3fv(u.uLit, mix(shown.lit, shown.shade, 0.5 * shown.thick ** 2));
    gl.uniform3fv(u.uShade, shown.shade);
    gl.uniform3fv(u.uWisp, shown.wisp);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function frame(now) {
    raf = 0;
    if (!active()) { last = 0; return; }
    if (last && !still.matches) drift += Math.min(0.2, (now - last) / 1000);
    last = now;
    draw(now);
    // Nothing moves in a clear sky or with reduced motion, so stop there.
    const cloudy = gl && shown.thick + shown.thin > 0.005;
    if (from || (cloudy && !still.matches)) timer = setTimeout(() => { raf = requestAnimationFrame(frame); }, FRAME_MS - 12);
    else last = 0;
  }

  function refresh() {
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    last = 0;
    if (active()) raf = requestAnimationFrame(frame);
  }

  setup();
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); gl = null; el.hidden = true; });
  canvas.addEventListener("webglcontextrestored", () => { setup(); el.hidden = !gl || !target; refresh(); });
  document.addEventListener("visibilitychange", refresh);
  still.addEventListener("change", refresh);
  new IntersectionObserver(([e]) => { inView = e.isIntersecting; refresh(); }).observe(el);
  new ResizeObserver(refresh).observe(el);

  return {
    refresh,
    /** { pct, thickPct, sunAlt, moonlight }; pct null hides the sky, as does a browser without WebGL. */
    set({ pct, thickPct, sunAlt, moonlight }) {
      // Without WebGL there are no clouds to draw, and an empty sky would mislead.
      el.hidden = pct == null || !gl;
      if (el.hidden) { target = null; return refresh(); }
      const next = { ...skyColours(sunAlt, moonlight), ...splitCover(pct, thickPct) };
      if (shown && !still.matches) { from = shown; easeStart = performance.now(); }
      target = next;
      refresh();
    },
  };
}
