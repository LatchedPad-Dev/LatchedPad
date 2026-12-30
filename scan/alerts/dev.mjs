// LOCAL TESTING ONLY: the alerts API on its own, over real market data, with its own temporary database. Lets any wallet in.
// node alerts/dev.mjs <market.db> <temp dir> [port]
import http from "node:http"; import fs from "node:fs"; import { verifyMessage } from "viem"; import { initAlerts } from "./api.mjs";
const [,, marketFile, dir, port = "18790"] = process.argv; fs.mkdirSync(dir, { recursive: true });
if (!fs.existsSync(`${dir}/alerts.json`)) fs.writeFileSync(`${dir}/alerts.json`, JSON.stringify({ mode: "trial", seats: 20 }));
const a = initAlerts({ dir, marketFile, latch: "0x6940e31950470d61731a79bd0C9aA556b4Aa8EF4", pub: { verifyMessage, readContract: async () => 1n }, holding: async () => 0 });
const body = (r) => new Promise((ok, no) => { let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { ok(JSON.parse(b || "{}")); } catch (e) { no(e); } }); });
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), h = { "content-type": "application/json", "access-control-allow-origin": "http://localhost:8790", "access-control-allow-headers": "content-type, authorization" };
  if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
  try {
    if (url.pathname.startsWith("/api/m/")) { const r = await fetch(`http://127.0.0.1:18701${req.url}`); res.writeHead(r.status, h); return res.end(await r.text()); }
    let o = await a.route(req, url.pathname.replace(/^\/api/, ""), { body, limited: () => false, clientIp: () => "x", url }), c = 200;
    if (Array.isArray(o)) [c, o] = o; res.writeHead(o === undefined ? 404 : c, h); res.end(JSON.stringify(o ?? {}));
  } catch (e) { res.writeHead(500, h); res.end("{}"); console.error(e); }
}).listen(Number(port), "127.0.0.1", () => console.log("dev api on", port));
