// LOCAL TESTING ONLY. Loaded only when config.js is in test mode, which requires
// localhost and an explicit ?rpc= override. With ?testkey=0x… it announces an
// EIP-6963 wallet that signs with that key, so the full flow can be driven
// end to end against a mainnet fork without a browser extension.
import { createWalletClient, http, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAIN } from "./config.js";

export function install() {
  if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return;
  let key = new URLSearchParams(location.search).get("testkey");
  try { if (key) sessionStorage.setItem("latch.testkey", key); else key = sessionStorage.getItem("latch.testkey"); } catch {}
  if (!key) return;
  const account = privateKeyToAccount(key);
  const rpc = CHAIN.rpcUrls.default.http[0];
  const client = createWalletClient({ account, chain: CHAIN, transport: http(rpc) });
  const raw = async (method, params) => {
    const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
    if (r.error) throw Object.assign(new Error(r.error.message), r.error);
    return r.result;
  };
  const provider = {
    async request({ method, params = [] }) {
      switch (method) {
        case "eth_requestAccounts": case "eth_accounts": return [account.address];
        case "eth_chainId": return "0x" + CHAIN.id.toString(16);
        case "wallet_switchEthereumChain": case "wallet_addEthereumChain": return null;
        case "personal_sign": return account.signMessage({ message: { raw: params[0] } }); // e.g. LatchScan profiles
        case "eth_sendTransaction": {
          const t = params[0];
          return client.sendTransaction({ to: t.to && getAddress(t.to), data: t.data, value: t.value ? BigInt(t.value) : 0n, gas: t.gas ? BigInt(t.gas) : undefined });
        }
        default: return raw(method, params);
      }
    },
    on() {}, removeListener() {},
  };
  const detail = Object.freeze({ info: { uuid: "latch-test-wallet", name: "Test wallet (local)", icon: "data:,", rdns: "local.latch.test" }, provider });
  const announce = () => dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  addEventListener("eip6963:requestProvider", announce);
  announce();
}
