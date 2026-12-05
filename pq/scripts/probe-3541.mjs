// EIP-3541 probe on Elysium by eth_call only (a simulated creation; nothing is sent): which code prefixes can be created
import { createPublicClient, http } from 'viem';
const pub = createPublicClient({ transport: http('https://rpc.elysium.kinetiq.xyz') });
const init = (prefix, len) => { const w = prefix.padEnd(64, '0'); return '0x7f' + w + '600052' + '61' + len.toString(16).padStart(4, '0') + '6000f3'; };
for (const [label, p, n] of [['0xEF01, 2 bytes','ef01',2],['0xEF0100, 23 bytes','ef0100',23],['0xEF0101, 23 bytes','ef0101',23],['0xEF0101, 1315 bytes','ef0101',1315],['0xEFF00000 (Stylus prefix), 32 bytes','eff00000',32],['0x60 (control), 32 bytes','60',32]]) {
  try { const r = await pub.call({ data: init(p, n) }); console.log(label.padEnd(40), 'created, runtime', (r.data.length - 2) / 2, 'bytes'); }
  catch (e) { console.log(label.padEnd(40), 'refused:', (e.shortMessage || e.message).split('\n')[0]); }
}
console.log('block', await pub.getBlockNumber());
