// Engraved 2D mechanisms in one ink: hatch fills, hairline outlines, a vermilion refusal.
// Every drawing here says something about a rule or a flow; none is decoration.
export const RULE_KEYS = ["max", "cap", "open", "hours", "days", "lock", "lots"];

/** One hidden <svg> of shared hatch patterns; call once per page. */
export function installDefs() {
  if (document.getElementById("latch-defs")) return;
  const d = document.createElement("div");
  d.innerHTML = `<svg id="latch-defs" width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<pattern id="h45" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="5" stroke="#1F30C2" stroke-width="1"/></pattern>
<pattern id="h135" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><line x1="0" y1="0" x2="0" y2="4" stroke="#1F30C2" stroke-width=".8"/></pattern>
<pattern id="hv" width="3.2" height="3.2" patternUnits="userSpaceOnUse"><line x1="0" y1="0" x2="0" y2="3.2" stroke="#1F30C2" stroke-width=".7"/></pattern>
<pattern id="hx" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><path d="M0 0V4M0 0H4" stroke="#1F30C2" stroke-width=".8"/></pattern>
<pattern id="hr" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" stroke="#D2412A" stroke-width="1"/></pattern>
<pattern id="dots" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".6" fill="#1F30C2"/></pattern>
</defs></svg>`;
  document.body.prepend(d.firstElementChild);
}

const I = "#1F30C2", R = "#D2412A";
const svg = (vb, body, cls = "") => `<svg class="art ${cls}" viewBox="${vb}" fill="none" stroke="${I}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const coin = (x, y, r, c = I) => `<ellipse cx="${x}" cy="${y}" rx="${r}" ry="${r * 0.32}" fill="#F5F3EC" stroke="${c}"/><ellipse cx="${x}" cy="${y}" rx="${r * 0.72}" ry="${r * 0.22}" stroke="${c}" stroke-width=".6"/>`;
const base = (w = 220) => `<rect x="10" y="132" width="${w - 20}" height="10" fill="url(#h45)"/><line x1="10" y1="132" x2="${w - 10}" y2="132"/><line x1="10" y1="142" x2="${w - 10}" y2="142"/>`;

/**
 * The seven mechanisms. v is the demo's value 0..1 (or a day index), ok whether it passes.
 */
export const RULE_ART = {
  // a gate with a limit bar; a stack of coins rises under it
  max: ({ v = 0.5, ok = true }) => {
    const lim = 52, h = 12 + v * 96, top = 132 - h, c = ok ? I : R;
    let st = ""; for (let y = 128; y > top; y -= 7) st += coin(110, y, 26, c);
    return svg("0 0 220 150", `${base()}<rect x="66" y="20" width="8" height="112" fill="url(#hv)"/><rect x="146" y="20" width="8" height="112" fill="url(#hv)"/>
<rect x="60" y="${lim - 6}" width="100" height="8" fill="${ok ? "url(#h45)" : "url(#hr)"}" stroke="${c}"/><line x1="40" y1="${lim}" x2="60" y2="${lim}" stroke-dasharray="2 3"/><text x="18" y="${lim + 3}" class="t">limit</text>
${st}`);
  },
  // a measuring vessel with a cap line; the wallet's balance fills it
  cap: ({ v = 0.5, ok = true }) => {
    const capY = 48, fy = 128 - v * 100, c = ok ? I : R;
    return svg("0 0 220 150", `${base()}<path d="M72 20v108h76V20"/><path d="M68 20h8M144 20h8"/>
<rect x="73" y="${Math.max(21, fy)}" width="74" height="${128 - Math.max(21, fy)}" fill="${ok ? "url(#h135)" : "url(#hr)"}" stroke="none"/>
<line x1="72" y1="${Math.max(21, fy)}" x2="148" y2="${Math.max(21, fy)}" stroke="${c}"/>
<line x1="60" y1="${capY}" x2="160" y2="${capY}" stroke-dasharray="3 3"/><text x="164" y="${capY + 3}" class="t">cap</text>
${[0, 1, 2, 3, 4].map((k) => `<line x1="148" y1="${128 - k * 20}" x2="154" y2="${128 - k * 20}"/>`).join("")}`);
  },
  // a clock holds a gate bar down until the opening time
  open: ({ v = 0.5, ok = true }) => {
    const a = (v * 2 - 1) * Math.PI * 0.9, hx = 70 + Math.sin(a) * 30, hy = 66 - Math.cos(a) * 30, gate = ok ? -70 : 0;
    return svg("0 0 220 150", `${base()}<circle cx="70" cy="66" r="40" fill="#F5F3EC"/><circle cx="70" cy="66" r="34" stroke-width=".6"/>
${Array.from({ length: 12 }, (_, k) => { const t = (k / 12) * Math.PI * 2; return `<line x1="${70 + Math.sin(t) * 30}" y1="${66 - Math.cos(t) * 30}" x2="${70 + Math.sin(t) * 34}" y2="${66 - Math.cos(t) * 34}"/>`; }).join("")}
<line x1="70" y1="66" x2="70" y2="34" stroke-width="1.6"/><line x1="70" y1="66" x2="${hx}" y2="${hy}" stroke-width="2" stroke="${ok ? I : R}"/><circle cx="70" cy="66" r="3" fill="${I}"/>
<rect x="150" y="40" width="8" height="92" fill="url(#hv)"/><g transform="rotate(${gate} 154 92)"><rect x="118" y="88" width="80" height="8" fill="${ok ? "url(#h45)" : "url(#hr)"}" stroke="${ok ? I : R}"/></g>
<text x="56" y="126" class="t">opens</text>`);
  },
  // a 24-hour dial; the hatched arc is the trading window
  hours: ({ v = 0.6, ok = true, from = 12, to = 23 }) => {
    const cx = 110, cy = 72, r = 50, ang = (h) => (h / 24) * Math.PI * 2 - Math.PI / 2;
    const p = (h, rr) => [cx + Math.cos(ang(h)) * rr, cy + Math.sin(ang(h)) * rr];
    const [x1, y1] = p(from, r), [x2, y2] = p(to, r), large = (to - from + 24) % 24 > 12 ? 1 : 0, hr = v * 24, [hx, hy] = p(hr, r - 8);
    return svg("0 0 220 150", `<circle cx="${cx}" cy="${cy}" r="${r + 8}" fill="#F5F3EC"/><path d="M${cx} ${cy}L${x1} ${y1}A${r} ${r} 0 ${large} 1 ${x2} ${y2}Z" fill="url(#h45)" stroke="none"/>
<circle cx="${cx}" cy="${cy}" r="${r}"/><circle cx="${cx}" cy="${cy}" r="${r + 8}" stroke-width=".6"/>
${Array.from({ length: 24 }, (_, k) => { const [a1, b1] = p(k, r), [a2, b2] = p(k, r + (k % 6 ? 4 : 8)); return `<line x1="${a1}" y1="${b1}" x2="${a2}" y2="${b2}" stroke-width=".8"/>`; }).join("")}
<text x="${cx}" y="${cy - r - 12}" class="t" text-anchor="middle">00</text><text x="${cx + r + 12}" y="${cy + 3}" class="t">06</text><text x="${cx}" y="${cy + r + 20}" class="t" text-anchor="middle">12</text><text x="${cx - r - 26}" y="${cy + 3}" class="t">18</text>
<line x1="${cx}" y1="${cy}" x2="${hx}" y2="${hy}" stroke="${ok ? I : R}" stroke-width="2.2"/><circle cx="${cx}" cy="${cy}" r="3.5" fill="${I}"/>`);
  },
  // a seven-toothed cam: raised teeth are trading days; the pawl rests on today
  days: ({ v = 2, ok = true, mask = 31 }) => {
    const cx = 110, cy = 76, rot = -(v * 360) / 7;
    let teeth = "";
    for (let k = 0; k < 7; k++) {
      const on = mask & (1 << k), t = (k / 7) * 360;
      teeth += `<g transform="rotate(${t} ${cx} ${cy})"><path d="M${cx - 13} ${cy - 40}L${cx - 10} ${cy - (on ? 60 : 46)}H${cx + 10}L${cx + 13} ${cy - 40}" fill="${on ? "url(#h45)" : "#F5F3EC"}"/><text x="${cx}" y="${cy - 28}" class="t" text-anchor="middle">${"MTWTFSS"[k]}</text></g>`;
    }
    return svg("0 0 220 150", `<g transform="rotate(${rot} ${cx} ${cy})"><circle cx="${cx}" cy="${cy}" r="40" fill="#F5F3EC"/>${teeth}<circle cx="${cx}" cy="${cy}" r="9" fill="url(#hx)"/></g>
<path d="M${cx} 4L${cx - 7} 14H${cx + 7}Z" fill="${ok ? I : R}" stroke="${ok ? I : R}"/><line x1="${cx}" y1="0" x2="${cx}" y2="6"/>`);
  },
  // a padlock whose shackle opens when the lock-up ends; the curve's own sales pass anyway
  lock: ({ v = 0.3, ok = true }) => {
    const up = ok ? 14 : 0, c = ok ? I : R;
    return svg("0 0 220 150", `${base()}<path d="M88 ${62 - up}V40a22 22 0 0 1 44 0V${62 - (ok ? 0 : 0)}" stroke-width="7" stroke="${c}" stroke-linecap="butt" ${ok ? `transform="translate(0 -${up})"` : ""}/>
<rect x="74" y="62" width="72" height="62" fill="#F5F3EC"/><rect x="74" y="62" width="72" height="62" fill="url(#h45)" opacity=".55"/><rect x="74" y="62" width="72" height="62"/>
<circle cx="110" cy="88" r="7" fill="#F5F3EC"/><path d="M107 94h6l2 16h-10z" fill="#F5F3EC"/>
<line x1="20" y1="20" x2="${20 + v * 180}" y2="20" stroke-width="3"/><line x1="20" y1="16" x2="20" y2="24"/><line x1="200" y1="16" x2="200" y2="24"/><text x="160" y="34" class="t">unlock</text>`);
  },
  // a rack with fixed pitch: an amount lands on a tooth or it doesn't
  lots: ({ v = 0.5, ok = true }) => {
    const x = 20 + v * 180, c = ok ? I : R;
    let teeth = ""; for (let k = 0; k <= 9; k++) teeth += `<path d="M${20 + k * 20 - 5} 96l5 -12l5 12" fill="url(#h45)"/>`;
    return svg("0 0 220 150", `${base()}<rect x="14" y="96" width="192" height="18" fill="url(#hv)"/><rect x="14" y="96" width="192" height="18"/>${teeth}
<path d="M${x} 36v40" stroke="${c}" stroke-width="2"/><path d="M${x - 8} 70l8 12l8 -12z" fill="${ok ? I : R}" stroke="${c}"/>${coin(x, 30, 18, c)}
<text x="20" y="128" class="t">0</text><text x="190" y="128" class="t">9 lots</text>`);
  },
};

/** A coin's seal: milled edge, its symbol, seven notches for the rules it carries. */
export function sigil(seed, symbol, bits = []) {
  let h = 0; for (const ch of String(seed || symbol)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const rot = h % 360, rings = 2 + (h % 3), cx = 50, cy = 50;
  let mill = ""; for (let k = 0; k < 48; k++) { const t = (k / 48) * Math.PI * 2; mill += `<line x1="${cx + Math.cos(t) * 44}" y1="${cy + Math.sin(t) * 44}" x2="${cx + Math.cos(t) * 47}" y2="${cy + Math.sin(t) * 47}" stroke-width=".7"/>`; }
  let notches = "";
  for (let k = 0; k < 7; k++) { const t = ((k / 7) * 360 + rot) * (Math.PI / 180), x = cx + Math.cos(t) * 37, y = cy + Math.sin(t) * 37; notches += `<rect x="${x - 3.5}" y="${y - 3.5}" width="7" height="7" transform="rotate(${(k / 7) * 360 + rot} ${x} ${y})" fill="${bits[k] ? I : "#F5F3EC"}"/>`; }
  let ring = ""; for (let k = 0; k < rings; k++) ring += `<circle cx="${cx}" cy="${cy}" r="${30 - k * 3}" stroke-width=".5"/>`;
  return `<svg class="sigil" viewBox="0 0 100 100" fill="none" stroke="${I}" stroke-width="1.1" aria-hidden="true"><circle cx="${cx}" cy="${cy}" r="47" fill="#F5F3EC"/>${mill}<circle cx="${cx}" cy="${cy}" r="43"/><circle cx="${cx}" cy="${cy}" r="31" fill="url(#h45)" opacity=".35"/>${ring}${notches}
<text x="${cx}" y="${cy + 9}" text-anchor="middle" font-family="Instrument Serif, Georgia, serif" font-size="${symbol.length > 3 ? 20 : 26}" fill="${I}" stroke="none">${String(symbol || "?").slice(0, 4).replace(/[<&>]/g, "")}</text></svg>`;
}

/** The seven rule pins as a row of squares. */
export const pinStrip = (bits) => `<span class="pinstrip" aria-label="Rules carried: ${bits.filter(Boolean).length} of 7">${bits.map((b) => `<i class="${b ? "on" : ""}"></i>`).join("")}</span>`;

/** The latch as a bank of seven chambers: carried pins stand up, the selected one is drawn heavy. */
export function pinBank(bits, sel = -1, names = ["max", "cap", "open", "hrs", "days", "lock", "lot"]) {
  const W = 560, cx = (k) => 52 + k * 76;
  let s = `<rect x="14" y="40" width="${W - 28}" height="190" fill="url(#h45)" opacity=".5"/><rect x="14" y="40" width="${W - 28}" height="190"/><line x1="14" y1="150" x2="${W - 14}" y2="150" stroke-dasharray="4 4"/>`;
  for (let k = 0; k < 7; k++) {
    const on = bits[k], x = cx(k), hi = k === sel;
    s += `<rect x="${x - 16}" y="54" width="32" height="164" fill="#F5F3EC"/><rect x="${x - 16}" y="54" width="32" height="164" ${hi ? 'stroke-width="2.4"' : ""}/>`;
    const lift = on ? 0 : 26;
    s += `<path d="M${x - 8} 58${Array.from({ length: 8 }, (_, j) => `L${x + (j % 2 ? 8 : -8)} ${58 + (j + 1) * ((70 + lift) / 8)}`).join("")}" stroke-width=".9"/>`;
    if (on) s += `<g class="pin ${hi ? "hi" : ""}"><rect x="${x - 10}" y="${130}" width="20" height="20" fill="${hi ? "url(#hx)" : "url(#hv)"}"/><rect x="${x - 10}" y="130" width="20" height="20"/><path d="M${x - 10} 150h20v40l-10 12l-10 -12z" fill="#F5F3EC"/></g>`;
    else s += `<line x1="${x}" y1="140" x2="${x}" y2="206" stroke-dasharray="2 4" opacity=".5"/>`;
    s += `<text x="${x}" y="28" class="t ${on ? "" : "dim"}" text-anchor="middle">${String(k + 1).padStart(2, "0")}</text><text x="${x}" y="252" class="t ${on ? "" : "dim"}" text-anchor="middle">${names[k]}</text>`;
  }
  return `<svg class="art bank" viewBox="0 0 ${W} 264" fill="none" stroke="${I}" stroke-width="1.2" aria-hidden="true">${s}</svg>`;
}
