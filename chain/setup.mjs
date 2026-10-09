import { createChain } from './client.mjs';
// Setup creates the local keys and the market, so it runs only when DEADLINE_MODE is set to lab explicitly.
// The default mode is public, which creates nothing. DEADLINE_LOCAL_DIR relocates the keys and the saved market.
// A refusal prints its message and exits with code 1, with no stack trace.
try {
  if (process.env.DEADLINE_MODE !== 'lab') throw new Error('Chain setup creates local lab keys and market state. Run it with DEADLINE_MODE=lab.');
  const chain = await createChain({ mode: 'lab' });
  const state = await chain.status();
  console.log(JSON.stringify({ mode:state.mode, rpcUrl:state.rpcUrl, programId:state.programId, mint:state.mint, stateAddress:state.stateAddress, buybackAuthority:state.buybackAuthority, buybackReady:state.buybackReady, keeper:chain.keeperAddress, wallets:state.wallets }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
