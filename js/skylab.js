// PREVIEW ONLY: a switcher for comparing sky looks. Remove before merging.
// Loaded on deploy previews, or anywhere with #skylab. Choices live in the
// address (#look=stylised&area=page&sky=thin&light=night), so links can be shared.

const SKIES = {
  live: ["Live weather", null],
  clear: ["Clear, 4%", { pct: 4, thick: 0 }],
  patchy: ["Patchy, 35%", { pct: 35, thick: 32 }],
  thin: ["Thin high cloud, 70%", { pct: 70, thick: 2, thin: true }],
  mostly: ["Mostly cloudy, 65%", { pct: 65, thick: 60 }],
  overcast: ["Heavy overcast, 98%", { pct: 98, thick: 96 }],
};
const LIGHTS = {
  live: ["Right now", null],
  night: ["Dark night", { sunAlt: -40, moonlight: 0 }],
  moon: ["Moonlit night", { sunAlt: -40, moonlight: 1 }],
  dusk: ["Dusk", { sunAlt: -3, moonlight: 0 }],
  day: ["Daytime", { sunAlt: 35, moonlight: 0 }],
};
const FIELDS = {
  look: ["Look", { realistic: ["Realistic"], stylised: ["Stylised"] }],
  area: ["Size", { top: ["Top section only"], page: ["Whole page"] }],
  sky: ["Sky", SKIES],
  light: ["Time", LIGHTS],
};

export function startSkyLab(state, rerender) {
  const el = document.querySelector("#hero-sky");
  const params = new URLSearchParams(location.hash.slice(1));
  const pick = Object.fromEntries(Object.entries(FIELDS).map(([k, [, opts]]) =>
    [k, params.get(k) in opts ? params.get(k) : Object.keys(opts)[0]]));

  const bar = document.createElement("form");
  bar.className = "skylab";
  bar.innerHTML = Object.entries(FIELDS).map(([k, [label, opts]]) =>
    `<label>${label}<select name="${k}">${Object.entries(opts).map(([v, [text]]) =>
      `<option value="${v}"${v === pick[k] ? " selected" : ""}>${text}</option>`).join("")}</select></label>`).join("");
  document.body.append(bar);
  document.body.style.paddingBottom = "120px";

  const apply = () => {
    el.dataset.look = pick.look;
    el.dataset.area = pick.area;
    const c = SKIES[pick.sky][1];
    state.demo = {
      cloud: c && { min: c.pct, max: c.pct, split: false, thin: false, models: 4, ...c },
      light: LIGHTS[pick.light][1],
    };
    if (state.data) rerender();
  };
  bar.addEventListener("change", (e) => {
    pick[e.target.name] = e.target.value;
    history.replaceState(null, "", `#${new URLSearchParams({ skylab: 1, ...pick })}`);
    apply();
  });
  apply();
}
