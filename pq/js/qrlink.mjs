// The QR handoff between the Latch wallet and the offline vault signer v2 (PLAN-WALLET.md, phase 3).
//
// A message is a small JSON object. Long hex fields (payloads, signatures) travel as base64url, marked with "~", which
// keeps a cold signature (about 3 KB) to a handful of codes. The text is cut into frames
//     LQ1:<message id>:<frame number>:<frames>:<piece of the text>
// shown one after another as QR codes. The reader keeps any frame it sees, in any order, until it has them all. The same
// frames, one per line, are the text form for copy and paste.
//
// Messages (v: 1):
//   req   wallet -> signer   { t, v, chain, vault, kind, data, mined, hours }      ROTATE asks with { rotateTo } in place of data
//   sig   signer -> wallet   { t, v, chain, vault, kind, data, index, deadline, sig }
//   burn  signer -> wallet   { t, v, chain, vault, kind, hash, deadline, sig }      for vault.burnLeaf(false, ...)
//   pol   signer -> wallet   { t, v, chain, vault, factory, policy }               a vault to move into (phase 4); public data
// Nothing in a message is trusted for what it says: the signer decodes the action itself and shows it in words, and the
// wallet checks a signature's vault, chain and action against what it asked for before sending it.
import { renderSVG } from "uqr";
import jsQR from "jsqr";
import { decodeAbiParameters, formatEther } from "viem";
import { KIND } from "./signer-v2.mjs";

export const MAGIC = "LQ1", CHUNK = 700;
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function hexTo64(h) {
  const b = h.slice(2);
  let bits = 0, acc = 0, out = "";
  for (let i = 0; i < b.length; i += 2) {
    acc = (acc << 8) | parseInt(b.slice(i, i + 2), 16); bits += 8;
    while (bits >= 6) { bits -= 6; out += B64[(acc >> bits) & 63]; }
    acc &= (1 << bits) - 1;
  }
  if (bits) out += B64[(acc << (6 - bits)) & 63];
  return out;
}
function b64ToHex(s, bytes) {
  let bits = 0, acc = 0, out = "0x";
  for (const ch of s) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error("This code is not a Latch code.");
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out += ((acc >> bits) & 255).toString(16).padStart(2, "0"); acc &= (1 << bits) - 1; }
  }
  return bytes == null ? out : out.slice(0, 2 + bytes * 2);
}

/** JSON text for a message, with long hex fields as "~<bytes>.<base64url>". */
export function pack(msg) {
  return JSON.stringify(msg, (_, v) => {
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "string" && /^0x([0-9a-fA-F]{2}){33,}$/.test(v)) return `~${(v.length - 2) / 2}.${hexTo64(v)}`;
    return v;
  });
}
export function unpack(text) {
  let m;
  try { m = JSON.parse(text, (_, v) => (typeof v === "string" && /^~\d+\.[A-Za-z0-9_-]*$/.test(v) ? b64ToHex(v.slice(v.indexOf(".") + 1), Number(v.slice(1, v.indexOf(".")))) : v)); }
  catch { throw new Error("This code is not a Latch code."); }
  if (!m || m.v !== 1 || !["req", "sig", "burn", "pol"].includes(m.t)) throw new Error("This code is not a Latch code, or it is from a newer version.");
  return m;
}

/** The frames of a message. */
export function frames(msg, chunk = CHUNK) {
  const text = pack(msg);
  const id = hexTo64("0x" + [...crypto.getRandomValues(new Uint8Array(3))].map((x) => x.toString(16).padStart(2, "0")).join(""));
  const n = Math.max(1, Math.ceil(text.length / chunk));
  return Array.from({ length: n }, (_, i) => `${MAGIC}:${id}:${i + 1}:${n}:${text.slice(i * chunk, (i + 1) * chunk)}`);
}
export const asText = (fr) => fr.join("\n");

/** Collects frames until a whole message is in. add() returns { have, n, msg } (msg once complete) or null for a code
 *  that isn't a Latch frame. A frame from another message starts over. */
export function collector() {
  let id = null, n = 0, parts = [];
  return {
    add(text) {
      const m = /^LQ1:([A-Za-z0-9_-]+):(\d+):(\d+):([\s\S]*)$/.exec(String(text).trim());
      if (!m) return null;
      const [, fid, i, tot] = m;
      if (fid !== id || Number(tot) !== n) { id = fid; n = Number(tot); parts = new Array(n).fill(null); }
      if (!(Number(i) >= 1 && Number(i) <= n)) return null;
      parts[Number(i) - 1] = m[4];
      const have = parts.filter((p) => p !== null).length;
      return { have, n, msg: have === n ? unpack(parts.join("")) : null };
    },
    reset() { id = null; n = 0; parts = []; },
  };
}
/** Reads pasted text: frames one per line (spaces and blank lines are ignored). */
export function readText(text) {
  const c = collector();
  let r = null;
  for (const line of String(text).split(/\s*\n\s*|\s+(?=LQ1:)/)) if (line.trim()) r = c.add(line.trim()) || r;
  if (!r) throw new Error("No Latch code in that text.");
  if (!r.msg) throw new Error(`That text has ${r.have} of the ${r.n} parts. Copy all of it.`);
  return r.msg;
}

/** Shows a message's frames in el, one after another (fps a second) when there is more than one. Returns stop(). */
export function show(el, msg, { fps = 3, size = 340, dark = "#16130f", light = "#ffffff" } = {}) {
  const fr = frames(msg);
  const svgs = fr.map((f) => renderSVG(f, { ecc: "L", border: 2, blackColor: dark, whiteColor: light }));
  const cap = document.createElement("p");
  cap.style.cssText = "margin:6px 0 0;font:12px ui-monospace,Consolas,monospace;text-align:center";
  const box = document.createElement("div");
  box.style.cssText = `width:${size}px;max-width:100%;aspect-ratio:1;margin:0 auto`;
  el.replaceChildren(box, cap);
  el.dataset.frames = asText(fr);
  let i = 0, t = null;
  const paint = () => { box.innerHTML = svgs[i].replace("<svg", '<svg style="width:100%;height:100%;display:block"'); cap.textContent = fr.length > 1 ? `part ${i + 1} of ${fr.length}, changing by itself` : "one code"; };
  paint();
  if (fr.length > 1) t = setInterval(() => { i = (i + 1) % fr.length; paint(); }, 1000 / fps);
  return { text: asText(fr), stop: () => clearInterval(t) };
}

/** Reads QR codes from the camera into video and passes each one's text to onText. Returns stop(). */
export async function scan(video, onText) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser can't use a camera here. Paste the code's text instead.");
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 } }, audio: false });
  video.srcObject = stream;
  video.setAttribute("playsinline", "");
  video.muted = true;
  await video.play();
  let det = null;
  try { if (globalThis.BarcodeDetector && (await BarcodeDetector.getSupportedFormats()).includes("qr_code")) det = new BarcodeDetector({ formats: ["qr_code"] }); } catch {}
  const c = document.createElement("canvas"), g = c.getContext("2d", { willReadFrequently: true });
  let on = true;
  const loop = async () => {
    if (!on) return;
    try {
      if (video.readyState >= 2 && video.videoWidth) {
        if (det) for (const r of await det.detect(video)) onText(r.rawValue);
        else {
          const w = Math.min(video.videoWidth, 960), h = Math.round((video.videoHeight * w) / video.videoWidth);
          c.width = w; c.height = h; g.drawImage(video, 0, 0, w, h);
          const r = jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "attemptBoth" });
          if (r && r.data) onText(r.data);
        }
      }
    } catch {}
    if (on) setTimeout(loop, 60);
  };
  loop();
  return () => { on = false; for (const t of stream.getTracks()) t.stop(); video.srcObject = null; };
}

/** Decodes a QR code in an image (a photo of the screen, say) and returns its text, or null. */
export async function readImage(file) {
  const bmp = await createImageBitmap(file);
  const w = Math.min(bmp.width, 1600), h = Math.round((bmp.height * w) / bmp.width);
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d"); g.drawImage(bmp, 0, 0, w, h);
  const r = jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "attemptBoth" });
  return r ? r.data : null;
}

// ── what an action does, in words (both pages decode the payload themselves) ──
const D = (types, data) => decodeAbiParameters(types.map((type) => ({ type })), data);
/** Cold actions the wallet asks for by QR, with what each one does. */
export const COLD_KINDS = [KIND.SEND_HYPE, KIND.SEND_ERC20, KIND.EXIT, KIND.SET_HOT, KIND.CLEAR_HOT, KIND.UNFREEZE, KIND.ROTATE, KIND.VETO];
export function describe(kind, data, { rotateTo = null, symbol = null, decimals = null } = {}) {
  switch (kind) {
    case KIND.SEND_HYPE: { const [to, amt] = D(["address", "uint256"], data); return `Send ${formatEther(amt)} HYPE to ${to}.`; }
    case KIND.SEND_ERC20: {
      const [token, to, amt] = D(["address", "address", "uint256"], data);
      const n = decimals != null ? `${Number(amt) / 10 ** decimals} ${symbol || "coins"}` : `${amt} (in the token's smallest unit)`;
      return `Send ${n} of token ${token} to ${to}.`;
    }
    case KIND.EXIT: {
      const [to, tokens, locks] = D(["address", "address[]", "uint256[]"], data);
      return `Exit: send all free HYPE${tokens.length ? `, all of ${tokens.length} token${tokens.length > 1 ? "s" : ""} (${tokens.join(", ")})` : ""}${locks.length ? ` and lock${locks.length > 1 ? "s" : ""} ${locks.join(", ")}` : ""} to ${to}.`;
    }
    case KIND.SET_HOT: {
      const [, I, , daily, bps] = D(["uint8", "bytes16", "bytes32", "uint128", "uint16"], data);
      return `Set the hot key ${I}: it may spend ${formatEther(daily)} HYPE a day and sell up to ${Number(bps) / 100}% of each other token it holds a day.`;
    }
    case KIND.CLEAR_HOT: return "Clear the hot key.";
    case KIND.UNFREEZE: return "Unfreeze the vault.";
    case KIND.VETO: return "Veto: cancel every queued request and lock the vault.";
    case KIND.ROTATE: {
      if (data && data !== "0x") { const [, I] = D(["uint8", "bytes16", "bytes32"], data); return `Change the vault's signing key to key ${I}${rotateTo != null ? ` (vault number ${rotateTo} on your 24 words)` : ""}. It waits at least 7 days, and can be vetoed until then.`; }
      return `Change the vault's signing key to the key of vault number ${rotateTo} on your 24 words. It waits at least 7 days, and can be vetoed until then.`;
    }
    default: return `Vault action ${kind}.`;
  }
}
