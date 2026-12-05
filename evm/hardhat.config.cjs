// Only used for `hardhat node`: the private local chain the tests run against.
// With FORK_URL set, the node forks that chain (e.g. Elysium mainnet) at its latest block.
const fork = process.env.FORK_URL;
module.exports = {
  networks: {
    hardhat: {
      chainId: 31337,
      mining: { auto: true },
      initialBaseFeePerGas: 0,
      ...(fork ? { forking: { url: fork } } : {}),
      // Elysium (Arbitrum Orbit, ArbOS 61) is Cancun-level for contracts
      chains: { 99901: { hardforkHistory: { cancun: 0 } }, 99801: { hardforkHistory: { cancun: 0 } } },
    },
  },
};
