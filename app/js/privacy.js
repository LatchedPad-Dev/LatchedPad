// What is private on latchedpad.com (PLAN-PRIVACY P1): one list of plain statements, each following the real state
// (the RPC in use, where fonts come from, PRIVACY flags in config.js, the wallet's lock). The wallet page shows the
// wallet's part; privacy.html shows all of it.
import { RPC, PUBLIC_RPC, PRIVACY, WALLET_ROUTE } from "./config.js";
import { lockOn } from "./walletlock.js";

const host = (u) => { try { return new URL(u).host; } catch { return u; } };
const googleFonts = () => !!document.querySelector('link[href*="fonts.googleapis.com"]');

export const reads = () => ({
  public: `Pages read balances, coins and vaults from Elysium's public RPC (${host(PUBLIC_RPC)}), which sees your IP address beside each address a page looks up. ${WALLET_ROUTE ? `The wallet page reads through latchedpad.com/rpc instead, so that RPC sees Latch's server and not you, unless the route can't answer and the page falls back to the public RPC. You can also give the wallet page your own RPC.` : "The wallet page lets you use your own RPC instead."}`,
  latch: `This page reads the chain and sends from your gas accounts through latchedpad.com/rpc, which keeps no log and passes on no IP address, so Elysium's RPC sees Latch's server and not you. If that route can't answer, the page falls back to ${host(PUBLIC_RPC)}, which then sees your IP address. Latch's other pages use the public RPC directly.`,
  own: `The wallet reads the chain from your own RPC (${host(RPC.url)}), and from nowhere else.`,
  test: `Local test mode: reads go to ${host(RPC.url)}.`,
}[RPC.kind]);

export const site = () => [
  googleFonts()
    ? "Scripts come from latchedpad.com. Fonts come from Google Fonts, which sees your IP address when a page opens; Latch's own copies of the fonts replace them once a server change is in."
    : "Pages load nothing from other sites: scripts and fonts come from latchedpad.com.",
  PRIVACY.pqTls
    ? "In browsers that support it, your connection to latchedpad.com uses a hybrid post-quantum key exchange (X25519MLKEM768): a recording of it made today can't be decrypted later unless both parts are broken. Other browsers use standard TLS."
    : "Your connection to latchedpad.com uses standard TLS. A hybrid post-quantum key exchange, which would keep a recording made today from being decrypted later, is prepared and not yet switched on.",
  PRIVACY.noLogs
    ? `latchedpad.com keeps no access log for ${PRIVACY.errLogs ? "the wallet or the API" : "the wallet, the API or the RPC route"}, and logs other pages without IP addresses. ${PRIVACY.errLogs ? "A request that fails can still leave a line with its IP address in the server's error log. " : ""}LatchScan holds IP addresses in memory for an hour at most, for rate limits only.`
    : "latchedpad.com's web server keeps standard access logs (IP address and page) today. LatchScan itself holds IP addresses in memory for an hour at most, for rate limits only.",
  "No analytics, trackers or cookies. Pages keep their settings in your browser's own storage.",
];

export const latcher = () => [
  "Questions to the Latcher go to Latch's own server and are answered there; no outside AI service sees them. The server uses your IP address in memory for rate limits only, and keeps a log of questions (time, question and which kind of answer) with no IP address or wallet. While you talk, it keeps the conversation's state (such as a launch being planned) in memory under a random id your tab makes, with no IP address or wallet attached; your tab keeps the conversation itself and drops it when the tab closes.",
];

export const wallet = () => [
  "Your 24 words never touch the wallet page or any networked device: the vault signer runs offline, and signatures cross by QR code.",
  lockOn()
    ? "Your vault list, hot keys and gas accounts are kept in this browser only, encrypted with your passphrase (AES-256-GCM)."
    : "Your vault list, hot keys and gas accounts are kept in this browser only, unencrypted. Lock the wallet below to encrypt them with a passphrase.",
  "Finding the vaults your wallet guards fetches the whole public list and picks yours out in your browser.",
  "Vaults made from the same 24 words don't look related on chain: each has its own key, its own hot key and its own gas account.",
];

export const chain = () => [
  "Everything on chain is public: balances, sends, trades, launches and moving into a vault. A transfer between two addresses links them for anyone to see.",
];
