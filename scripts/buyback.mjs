// Operator buyback. Only the on-chain buyback authority can sign it. It spends part of the buyback reserve against the curve
// and burns the tokens it buys.
//
//   node scripts/buyback.mjs --network devnet --rpc https://... --program-id <address> \
//     --authority-keypair buyback.json --amount 0.5 [--max-slippage-bps 50] [--execute]
//
// DRY RUN by default: it reads the market, prints the plan (amount, expected burn, the min_burned floor, the winner
// account), and sends nothing. --execute sends. Mainnet also needs DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL.
//
// FRONT-RUNNING: a buyback raises the curve price and anyone can see it coming, so a trader can buy first and sell after.
// min_burned is the guard: the program fails the buyback with SLIPPAGE if the burn falls below it, which caps how far
// anyone can move the price ahead of you. Also submit through a private channel: pass --send-rpc <url> to send the
// transaction through a private RPC or a bundle service while reads stay on --rpc. Never send a buyback through a public RPC
// that broadcasts to the mempool when a private option exists. docs/OPERATIONS.md, "Buyback", has the procedure.
import { PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram } from '@solana/web3.js';
import { buybackInstruction, burnQuote, winnerAccountFor } from '../chain/instructions.mjs';
import {
  banner, checkCluster, commitmentFor, connect, dryRunFooter, formatSol, formatTokens, gate, integerOption, labKeySet, LaunchError, loadKeypair, parseArgs,
  parsePublicKey, parseSol, refuse, registerSecret, redactUrl, resolveNetwork, run, sendAndConfirm, settings,
} from './launch/lib.mjs';
import { parseTokenAccount, readState } from './launch/onchain.mjs';

const ROUND_MS = 30_000;
const USAGE = `Usage: node scripts/buyback.mjs --network <localnet|devnet|mainnet-beta> --rpc <url> --program-id <address>
  --authority-keypair <keypair file>   the on-chain buyback authority
  --amount <SOL>                       reserve to spend, in SOL (up to 9 decimals)
  [--max-slippage-bps <n>]             the burn may fall this far below the quote before the program refuses (default 50, at most 1000 = 10%)
  [--send-rpc <https url>]             submit through this (private) endpoint; reads stay on --rpc
  [--priority-fee-micro-lamports <n>] [--compute-unit-limit <n>] [--commitment <confirmed|finalized>] [--execute]
Dry run by default. Mainnet needs --execute and DEADLINE_CONFIRM_MAINNET.`;

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'program-id', 'authority-keypair', 'amount', 'max-slippage-bps', 'send-rpc', 'priority-fee-micro-lamports', 'compute-unit-limit', 'commitment'],
    flags: ['execute'],
  });
  if (args.help) { console.log(USAGE); return; }
  gate(args);
  const execute = args.execute === true;
  const net = resolveNetwork(args);
  const commitment = commitmentFor(args, net);
  const config = settings(args);
  const lab = labKeySet();
  const programId = parsePublicKey(args.programId, '--program-id');
  const authority = loadKeypair(args.authorityKeypair, '--authority-keypair', lab);
  if (!args.amount) throw refuse('--amount is required: the SOL of reserve to spend.');
  const amount = parseSol(args.amount, '--amount');
  const slippageBps = BigInt(integerOption(args.maxSlippageBps, '--max-slippage-bps', { min: 0, max: 1000, fallback: 50 }));
  let sendNet = null;
  if (args.sendRpc) {
    let url;
    try { url = new URL(args.sendRpc); } catch { throw refuse('--send-rpc is not a valid URL.'); }
    registerSecret(args.sendRpc); registerSecret(url.pathname); registerSecret(url.search);
    if (net.name !== 'localnet' && url.protocol !== 'https:') throw refuse('--send-rpc needs an https URL.');
    sendNet = { ...net, rpc: args.sendRpc, rpcLabel: redactUrl(args.sendRpc) };
  }

  banner('BUYBACK', net, execute);
  const connection = connect(net, commitment);
  const sendConnection = sendNet ? connect(sendNet, commitment) : connection;
  await checkCluster(connection, net);
  if (sendNet) await checkCluster(sendConnection, sendNet);
  const found = await readState(connection, programId, commitment);
  if (found.status !== 'initialized') throw refuse(`There is no initialized market for program ${programId.toBase58()} (state is ${found.status}).`);
  const state = found.state;
  const authorityKey = authority.keypair.publicKey;
  if (state.buybackAuthority !== authorityKey.toBase58()) throw refuse(`This keypair (${authorityKey.toBase58()}) is not the on-chain buyback authority (${state.buybackAuthority}). Only the buyback authority can sign a buyback. Nothing was sent.`);

  // The program settles an expired round first, which can add the round's 20% share to the reserve before the amount is checked.
  const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, commitment);
  const now = clock && clock.data.length >= 40 ? Number(clock.data.readBigInt64LE(32)) * 1000 : Date.now();
  const expired = now >= state.roundStart + ROUND_MS;
  let reserve = state.reserve, settles = '';
  if (expired) {
    // The program pays the leader only when its account holds lamports, is not executable, and is owned by the System program.
    // Anything else rolls the round fees forward, and then the reserve does not grow.
    const hasLeader = state.leader !== PublicKey.default.toBase58();
    const leaderInfo = hasLeader ? await connection.getAccountInfo(new PublicKey(state.leader), commitment) : null;
    const leaderPayable = Boolean(leaderInfo && leaderInfo.lamports > 0 && !leaderInfo.executable && leaderInfo.owner.equals(SystemProgram.programId));
    if (leaderPayable) { reserve += state.pot - state.pot * 80n / 100n; settles = ' (the expired round settles first and adds its 20% share)'; }
    else settles = ' (the expired round settles first; it has no payable leader, so its fees roll forward)';
  }
  if (amount > reserve) throw refuse(`--amount ${formatSol(amount)} SOL is more than the buyback reserve of ${formatSol(reserve)} SOL${settles}. Nothing was sent.`);
  const expectedBurn = burnQuote(state, amount);
  if (expectedBurn === 0n) throw refuse('That amount is too small: the burn would be zero tokens.');
  const minBurned = expectedBurn * (10_000n - slippageBps) / 10_000n;
  if (minBurned === 0n) throw refuse('The min_burned floor would be zero, which gives no protection. Use a larger amount or a smaller --max-slippage-bps.');
  const poolInfo = await connection.getAccountInfo(new PublicKey(state.pool), commitment);
  const pool = poolInfo ? parseTokenAccount(poolInfo.data) : null;
  if (!pool || pool.amount < expectedBurn) throw refuse('The pool holds fewer tokens than the expected burn.');
  const winner = winnerAccountFor(state);
  const balance = BigInt(await connection.getBalance(authorityKey, commitment));
  if (balance < 20_000n) throw refuse(`The buyback authority holds ${formatSol(balance)} SOL, which cannot pay the transaction fee. Fund ${authorityKey.toBase58()} first.`);

  console.log(`program:            ${programId.toBase58()}`);
  console.log(`market state:       ${found.address.toBase58()}`);
  console.log(`buyback authority:  ${authorityKey.toBase58()} (matches the chain; balance ${formatSol(balance)} SOL)`);
  console.log(`reserve:            ${formatSol(state.reserve)} SOL now, ${formatSol(reserve)} SOL after settlement${settles}`);
  console.log(`amount to spend:    ${formatSol(amount)} SOL (${amount} lamports)`);
  console.log(`expected burn:      ${formatTokens(expectedBurn)} tokens (${expectedBurn} base units), from the current curve`);
  console.log(`min_burned floor:   ${formatTokens(minBurned)} tokens (${minBurned} base units), ${slippageBps} bps below the quote. The program refuses the buyback below this.`);
  console.log(`winner account:     ${winner} (receives the old round's reward if the round has ended)`);
  console.log(`submission:         ${sendNet ? `through ${sendNet.rpcLabel}` : `through the same RPC as the reads (${net.rpcLabel})`}`);
  if (!sendNet && net.name !== 'localnet') console.log('WARN  No --send-rpc given. A buyback is public: submit it through a private channel so a trader cannot buy ahead of it.');
  if (!execute) { dryRunFooter(execute); return; }

  const signature = await sendAndConfirm(connection, [
    buybackInstruction({ programId, authority: authorityKey, mint: state.mint, pool: state.pool, winner, amount, minBurned }),
  ], [authority.keypair], { commitment, budget: config, label: 'buyback', sendConnection });
  console.log(`\nbuyback confirmed: ${signature}`);
  const after = await readState(connection, programId, commitment);
  if (after.status === 'initialized') {
    const burned = after.state.burned - state.burned;
    console.log(`burned ${formatTokens(burned)} tokens (${burned} base units); the quote was ${formatTokens(expectedBurn)}; reserve is now ${formatSol(after.state.reserve)} SOL; total burned ${formatTokens(after.state.burned)} tokens.`);
    if (burned < minBurned) throw new LaunchError('The burn is below min_burned. This should be impossible; check the transaction.');
  }
  console.log('BUYBACK PASS');
});
