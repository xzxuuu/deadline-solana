// Buys or sells from the command line, for a REHEARSAL on localnet or devnet. It exists so a rehearsal can put SOL into
// the fee pot and the buyback reserve without a browser wallet. It refuses mainnet-beta outright: on mainnet, users trade in
// their own wallet through the page.
//
//   node scripts/launch/rehearsal-trade.mjs --network devnet --rpc https://... --program-id <address> \
//     --wallet-keypair trader-a.json --side buy --amount 0.06 [--max-slippage-bps 100] [--execute]
//
// Dry run by default. --amount is SOL for a buy and whole tokens (up to 6 decimals) for a sell.
import { createAtaIdempotentInstruction, ataAddress, quoteRaw, tradeInstruction, winnerAccountFor } from '../../chain/instructions.mjs';
import { PublicKey } from '@solana/web3.js';
import {
  banner, checkCluster, commitmentFor, connect, dryRunFooter, formatSol, formatTokens, gate, integerOption, labKeySet, loadKeypair, networkName, parseArgs,
  parsePublicKey, parseSol, refuse, resolveNetwork, run, sendAndConfirm, settings,
} from './lib.mjs';
import { TOKEN_ACCOUNT_SIZE, parseTokenAccount, readState } from './onchain.mjs';

const MIN_BUY = 50_000_000n;
const USAGE = `Usage: node scripts/launch/rehearsal-trade.mjs --network <localnet|devnet> --rpc <url> --program-id <address>
  --wallet-keypair <keypair file> --side <buy|sell> --amount <SOL for a buy, tokens for a sell>
  [--max-slippage-bps <n>] (default 100) [--commitment <confirmed|finalized>] [--execute]
Rehearsal only. Refuses mainnet-beta.`;

function parseTokens(text, label) {
  const value = String(text);
  if (!/^\d+(\.\d{1,6})?$/.test(value)) throw refuse(`${label} must be a decimal number of tokens with at most 6 decimal places.`);
  const [whole, fraction = ''] = value.split('.');
  const units = BigInt(whole) * 1_000_000n + BigInt((fraction + '000000').slice(0, 6));
  if (units === 0n) throw refuse(`${label} must be greater than zero.`);
  return units;
}

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'program-id', 'wallet-keypair', 'side', 'amount', 'max-slippage-bps', 'priority-fee-micro-lamports', 'compute-unit-limit', 'commitment'],
    flags: ['execute'],
  });
  if (args.help) { console.log(USAGE); return; }
  if (networkName(args) === 'mainnet-beta') throw refuse('Rehearsal trading is for localnet and devnet. On mainnet, users trade in their own wallet through the page. Nothing was sent.');
  gate(args);
  const execute = args.execute === true;
  const net = resolveNetwork(args);
  const commitment = commitmentFor(args, net);
  const config = settings(args);
  const lab = labKeySet();
  const programId = parsePublicKey(args.programId, '--program-id');
  const wallet = loadKeypair(args.walletKeypair, '--wallet-keypair', lab);
  if (!['buy', 'sell'].includes(args.side)) throw refuse('--side must be buy or sell.');
  const side = args.side;
  if (!args.amount) throw refuse('--amount is required.');
  const units = side === 'buy' ? parseSol(args.amount, '--amount') : parseTokens(args.amount, '--amount');
  const slippage = BigInt(integerOption(args.maxSlippageBps, '--max-slippage-bps', { min: 0, max: 10_000, fallback: 100 }));

  banner('REHEARSAL TRADE', net, execute);
  const connection = connect(net, commitment);
  await checkCluster(connection, net);
  const found = await readState(connection, programId, commitment);
  if (found.status !== 'initialized') throw refuse(`There is no initialized market for program ${programId.toBase58()} (state is ${found.status}).`);
  const state = found.state;
  const walletKey = wallet.keypair.publicKey;
  if (walletKey.toBase58() === state.buybackAuthority) throw refuse('This key is the buyback authority. The program refuses any trade it signs.');
  const mint = new PublicKey(state.mint), pool = new PublicKey(state.pool);
  const userToken = ataAddress(walletKey, mint);
  const quote = quoteRaw(state, side, units);
  const out = side === 'buy' ? quote.tokens : quote.sol;
  const minOut = out * (10_000n - slippage) / 10_000n;
  if (minOut === 0n) throw refuse('The trade is too small: it would receive nothing.');
  const tokenInfo = await connection.getAccountInfo(userToken, commitment);
  const held = tokenInfo ? (parseTokenAccount(tokenInfo.data)?.amount ?? 0n) : 0n;
  const balance = BigInt(await connection.getBalance(walletKey, commitment));
  if (side === 'sell' && units > held) throw refuse(`The wallet holds ${formatTokens(held)} tokens and cannot sell ${formatTokens(units)}.`);
  if (side === 'buy') {
    const rent = tokenInfo ? 0n : BigInt(await connection.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SIZE));
    const needed = units + rent + 10_000n;
    if (balance < needed) throw refuse(`The wallet holds ${formatSol(balance)} SOL and needs ${formatSol(needed)} SOL for the buy, the token account rent, and fees.`);
    const left = balance - needed, minimum = BigInt(await connection.getMinimumBalanceForRentExemption(0));
    if (left > 0n && left < minimum) throw refuse(`This buy would leave ${formatSol(left)} SOL, below the ${formatSol(minimum)} SOL rent-exempt minimum. Buy a little less, or keep more SOL.`);
    if (left === 0n) console.log('WARN  This buy spends the whole balance. A leader with zero lamports forfeits the round to the next pot.');
  }
  const qualifies = side === 'buy' && units >= MIN_BUY && walletKey.toBase58() !== state.creator && walletKey.toBase58() !== state.treasury;
  const winner = winnerAccountFor(state);
  console.log(`wallet:         ${walletKey.toBase58()}`);
  console.log(`${side}:           ${side === 'buy' ? `${formatSol(units)} SOL` : `${formatTokens(units)} tokens`}`);
  console.log(`expected out:   ${side === 'buy' ? `${formatTokens(out)} tokens` : `${formatSol(out)} SOL`}   minimum accepted ${side === 'buy' ? formatTokens(minOut) : formatSol(minOut)}   fee ${formatSol(quote.fee)} SOL`);
  console.log(`becomes leader: ${qualifies ? 'yes (a buy of at least 0.05 SOL)' : 'no'}`);
  console.log(`winner account: ${winner}`);
  if (!execute) { dryRunFooter(execute); return; }
  const signature = await sendAndConfirm(connection, [
    createAtaIdempotentInstruction({ payer: walletKey, ata: userToken, owner: walletKey, mint }),
    tradeInstruction({ programId, wallet: walletKey, mint, pool, userToken, winner, side, units, minOut }),
  ], [wallet.keypair], { commitment, budget: config, label: side });
  console.log(`\n${side} confirmed: ${signature}`);
});
