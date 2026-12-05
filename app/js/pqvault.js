// Fee seat protection (plan Phase 2): checks a vault policy made in the offline Latch vault signer before the launch
// page uses the vault as a payee. The 24 words never reach this page; only the policy (public data) is pasted here.
// Checks: the policy is well formed and valid for the factory; the address the signer showed is the one CREATE2 gives
// for this factory, implementation and policy, computed here and by the factory on chain; the factory's and the
// implementation's code hashes match the release manifest; and, if the vault is not deployed yet, that deploying it
// would succeed. V4 payees claim their fees, so the vault can be deployed after launch and claim then.
import { keccak256, encodeAbiParameters, getContractAddress, getAddress, concat } from "viem";
import { pub } from "./chain.js";
import { PQVAULT } from "./config.js";

const POLICY = { type: "tuple", components: [{ name: "lmsI", type: "bytes16" }, { name: "lmsRoot", type: "bytes32" }, { name: "owner", type: "address" }, { name: "delay", type: "uint32" }, { name: "freezeHead", type: "bytes32" }, { name: "startLocked", type: "bool" }, { name: "lockOnCanary", type: "bool" }] };
const FACTORY_ABI = [
  { type: "function", name: "vaultAddress", stateMutability: "view", inputs: [{ ...POLICY, name: "p" }], outputs: [{ type: "address" }] },
  { type: "function", name: "valid", stateMutability: "view", inputs: [{ ...POLICY, name: "p" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "isVault", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "deploy", stateMutability: "nonpayable", inputs: [{ ...POLICY, name: "p" }], outputs: [{ type: "address" }] },
];
const hex = (n) => new RegExp(`^0x[0-9a-fA-F]{${n}}$`);

export const available = () => !!(PQVAULT && PQVAULT.factory && PQVAULT.implementation);

/** Parse the signer's policy JSON. Throws with a plain message on anything malformed. */
export function parsePolicy(text) {
  let p;
  try { p = JSON.parse(text); } catch { throw new Error("That isn't the policy from the signer. Copy the whole Policy box."); }
  if (!hex(32).test(p.lmsI || "") || !hex(64).test(p.lmsRoot || "") || !hex(64).test(p.freezeHead || "")) throw new Error("The policy's key fields are missing or the wrong length.");
  if (typeof p.startLocked !== "boolean" || typeof p.lockOnCanary !== "boolean" || !Number.isInteger(p.delay) || p.delay < 0 || p.delay > 0xffffffff) throw new Error("The policy's mode or delay is malformed.");
  let owner;
  try { owner = getAddress(p.owner); } catch { throw new Error("The policy's owner isn't an address."); }
  if (p.startLocked && owner !== "0x0000000000000000000000000000000000000000") throw new Error("A LOCKED vault has no owner.");
  if (!p.startLocked && (owner === "0x0000000000000000000000000000000000000000" || p.delay < 48 * 3600 || p.delay > 30 * 86400)) throw new Error("A GUARDED vault needs an owner and a delay from 48 hours to 30 days.");
  return { lmsI: p.lmsI, lmsRoot: p.lmsRoot, owner, delay: p.delay, freezeHead: p.freezeHead, startLocked: p.startLocked, lockOnCanary: p.lockOnCanary };
}

/** The vault address for P, computed here: keccak256(abi.encode("LATCH-PQVAULT-v1", chainid, P)) as the CREATE2 salt. */
export function addressOf(P, chainId, factory = PQVAULT.factory, implementation = PQVAULT.implementation) {
  const salt = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, POLICY], ["LATCH-PQVAULT-v1", BigInt(chainId), P]));
  const init = concat(["0x3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, "0x5af43d82803e903d91602b57fd5bf3"]);
  return getContractAddress({ opcode: "CREATE2", from: factory, salt, bytecode: init });
}

/** Every check; returns { address, deployed, mode, lines } or throws with the first problem. */
export async function check(policyText, claimed, account) {
  const P = parsePolicy(policyText);
  const chainId = await pub.getChainId();
  const mine = addressOf(P, chainId);
  if (claimed && getAddress(claimed) !== mine) throw new Error(`The signer showed ${claimed}, but this policy gives ${mine} for this factory. Check the chain and the factory in the signer.`);
  const [onchain, valid, factoryCode, implCode] = await Promise.all([
    pub.readContract({ address: PQVAULT.factory, abi: FACTORY_ABI, functionName: "vaultAddress", args: [P] }),
    pub.readContract({ address: PQVAULT.factory, abi: FACTORY_ABI, functionName: "valid", args: [P] }),
    pub.getCode({ address: PQVAULT.factory }),
    pub.getCode({ address: PQVAULT.implementation }),
  ]);
  if (getAddress(onchain) !== mine) throw new Error("The factory on chain gives a different address for this policy. Do not use it; tell Latch.");
  if (!valid) throw new Error("The factory refuses this policy.");
  for (const [name, code, want] of [["factory", factoryCode, PQVAULT.factoryHash], ["implementation", implCode, PQVAULT.implHash]]) {
    if (!code || code === "0x") throw new Error(`No code at the vault ${name}.`);
    if (want && keccak256(code).toLowerCase() !== want.toLowerCase()) throw new Error(`The vault ${name}'s code does not match the release manifest. Do not use it; tell Latch.`);
  }
  const deployed = await pub.readContract({ address: PQVAULT.factory, abi: FACTORY_ABI, functionName: "isVault", args: [mine] });
  if (!deployed) await pub.simulateContract({ account: account || undefined, address: PQVAULT.factory, abi: FACTORY_ABI, functionName: "deploy", args: [P] }); // throws if it would fail
  const lines = [
    `Vault ${mine}: the address matches here, in the signer and in the factory.`,
    PQVAULT.factoryHash && PQVAULT.implHash ? "The factory's and implementation's code match the release manifest." : "No manifest hashes are set for this chain, so the code was not compared.",
    deployed ? "The vault is deployed." : "The vault is not deployed yet. Your fees will wait for it: anyone can deploy it later, and it then claims them.",
    P.startLocked ? "LOCKED: only your 24 words can move funds out." : `GUARDED: your owner wallet ${P.owner} can ask to move funds; each request waits ${P.delay / 3600} hours, and your 24 words can veto it.`,
  ];
  return { address: mine, deployed, mode: P.startLocked ? "LOCKED" : "GUARDED", lines, policy: P };
}
