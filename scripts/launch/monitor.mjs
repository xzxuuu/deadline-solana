// Monitor: one read-only pass over the things an HTTP uptime check cannot see. Run it every minute from cron or a systemd
// timer. It prints one PASS or FAIL line per check and exits 1 when any check fails, so any scheduler that alerts on a
// failed job can page you. It sends nothing and needs no key.
//
//   node scripts/launch/monitor.mjs --network mainnet-beta --rpc https://... --program-id <address> \
//     --expect-authority <multisig vault address | none> --keeper <address> [--health-url https://<domain>/api/health]
//
// Checks: the RPC serves the named cluster; the chain is making blocks, and its clock is near this host's; the upgrade
// authority is what you expect (a change is the loudest alarm);
// the market state is readable; no round has been expired and unsettled for too long (the keeper is working); the vault
// holds at least its tracked funds; the keeper and buyback authority balances; and, with --health-url, the server health.
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
import {
  Checks, banner, checkCluster, commitmentFor, connect, formatSol, integerOption, networkName, parseArgs, parsePublicKey, parseSol, refuse, resolveNetwork, run,
} from './lib.mjs';
import { PROGRAM_DATA_HEADER_SIZE, STATE_SIZE, parseProgramAccount, parseProgramData, readState } from './onchain.mjs';

const ROUND_MS = 30_000;
const USAGE = `Usage: node scripts/launch/monitor.mjs --network <localnet|devnet|mainnet-beta> --rpc <url> --program-id <address>
  --expect-authority <address|none>   the upgrade authority you expect; any other value fails the check
  [--keeper <address>] [--min-keeper-sol <sol>]          keeper balance floor (default 0.5)
  [--min-buyback-sol <sol>]                              buyback authority balance floor (default 0.02)
  [--overdue-seconds <n>]                                fail when a round is expired and unsettled this long (default 120)
  [--max-chain-lag-seconds <n>]                          fail when the chain clock is further than this from this host (default 120)
  [--health-url <url>]                                   also require this server health URL to answer ok
  [--commitment <confirmed|finalized>]
Read-only. Exit 1 when any check fails.`;

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'program-id', 'expect-authority', 'keeper', 'min-keeper-sol', 'min-buyback-sol', 'overdue-seconds', 'max-chain-lag-seconds', 'health-url', 'commitment'],
    flags: [],
  });
  if (args.help) { console.log(USAGE); return; }
  networkName(args);
  const net = resolveNetwork(args);
  const commitment = commitmentFor(args, net);
  const programId = parsePublicKey(args.programId, '--program-id');
  if (!args.expectAuthority) throw refuse('--expect-authority is required: the upgrade authority address you expect, or none once final.');
  const expectedAuthority = args.expectAuthority === 'none' ? null : parsePublicKey(args.expectAuthority, '--expect-authority').toBase58();
  const keeper = args.keeper ? parsePublicKey(args.keeper, '--keeper') : null;
  const minKeeper = parseSol(args.minKeeperSol ?? '0.5', '--min-keeper-sol', { allowZero: true });
  const minBuyback = parseSol(args.minBuybackSol ?? '0.02', '--min-buyback-sol', { allowZero: true });
  const overdueLimit = integerOption(args.overdueSeconds, '--overdue-seconds', { min: 1, max: 86_400, fallback: 120 });
  const chainLagLimit = integerOption(args.maxChainLagSeconds, '--max-chain-lag-seconds', { min: 1, max: 86_400, fallback: 120 });
  banner('MONITOR', net, 'readonly');
  const checks = new Checks();
  const connection = connect(net, commitment);
  try { await checkCluster(connection, net); checks.pass('cluster', net.genesis ? `genesis hash matches ${net.name}` : 'a local validator'); }
  catch (error) { checks.fail('cluster', error.message); finish(checks); return; }
  // The chain must still be making blocks. A stalled cluster leaves the round clock where it was, so the round checks below
  // would pass. Two slot reads four seconds apart measure it: a healthy cluster makes about 2.5 slots a second, and a stalled
  // cluster, or an RPC that answers from an old view, makes none. (Performance samples are not used: they appear only once a
  // minute, so a new validator has none for its first minute.)
  try {
    const first = await connection.getSlot(commitment);
    await sleep(4000);
    const second = await connection.getSlot(commitment);
    const rate = (second - first) / 4;
    checks.add(rate >= 0.5 ? 'PASS' : 'FAIL', 'chain-producing', rate >= 0.5 ? `${rate.toFixed(2)} slots a second over 4 s` : `${rate.toFixed(2)} slots a second over 4 s: the cluster is not making blocks, or the RPC is behind`);
  } catch (error) { checks.fail('chain-producing', error.message); }
  // The chain clock should stay near this host's clock, which NTP keeps in step. A local test validator does not keep wall
  // time, so the comparison is skipped on localnet and reported as skipped rather than passed.
  try {
    if (net.name === 'localnet') checks.pass('chain-clock', 'not compared on localnet: a test validator does not keep wall-clock time');
    else {
      const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, commitment);
      const lag = Math.round((Date.now() - Number(clock.data.readBigInt64LE(32)) * 1000) / 1000);
      const near = Math.abs(lag) <= chainLagLimit;
      checks.add(near ? 'PASS' : 'FAIL', 'chain-clock', near ? `the chain clock is ${lag} s from this host (limit ${chainLagLimit} s)` : `the chain clock is ${lag} s from this host (limit ${chainLagLimit} s). The RPC may be behind, or this host's clock may be wrong`);
    }
  } catch (error) { checks.fail('chain-clock', error.message); }

  // The upgrade authority, read from the first 45 bytes of the ProgramData account only.
  try {
    const info = await connection.getAccountInfo(programId, commitment);
    const program = info ? parseProgramAccount(info) : null;
    if (!program) checks.fail('upgrade-authority', `${programId.toBase58()} is not an executable upgradeable program`);
    else {
      const header = await connection.getAccountInfo(program.programData, { commitment, dataSlice: { offset: 0, length: PROGRAM_DATA_HEADER_SIZE } });
      const parsed = header ? parseProgramData(header.data) : null;
      if (!parsed) checks.fail('upgrade-authority', 'the ProgramData account is missing or unreadable');
      else checks.add(parsed.authority === expectedAuthority ? 'PASS' : 'FAIL', 'upgrade-authority', `${parsed.authority ?? 'none'}; expected ${expectedAuthority ?? 'none'}`);
    }
  } catch (error) { checks.fail('upgrade-authority', error.message); }

  let market = null;
  try {
    const found = await readState(connection, programId, commitment);
    if (found.status !== 'initialized') checks.fail('market', `the market state is ${found.status}`);
    else { market = found; checks.pass('market', `${found.address.toBase58()}: round ${found.state.round}, leader ${found.state.leader === PublicKey.default.toBase58() ? 'none' : found.state.leader}, burned ${found.state.burned}`); }
  } catch (error) { checks.fail('market', error.message); }
  if (market) {
    const state = market.state;
    try {
      const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, commitment);
      const now = Number(clock.data.readBigInt64LE(32)) * 1000;
      const overdue = Math.max(0, Math.floor((now - (state.roundStart + ROUND_MS)) / 1000));
      checks.add(overdue <= overdueLimit ? 'PASS' : 'FAIL', 'keeper-settling', overdue <= overdueLimit ? `the current round has been expired for ${overdue} s (limit ${overdueLimit} s)` : `the round has been expired and unsettled for ${overdue} s (limit ${overdueLimit} s). Check the keeper.`);
    } catch (error) { checks.fail('keeper-settling', error.message); }
    const rent = BigInt(await connection.getMinimumBalanceForRentExemption(STATE_SIZE));
    const tracked = state.realSol + state.pot + state.reserve;
    const difference = BigInt(market.info.lamports) - rent - tracked;
    checks.add(difference >= 0n ? 'PASS' : 'FAIL', 'vault-solvent', difference >= 0n ? `vault holds its rent and tracked funds; surplus ${difference} lamports` : `the vault is short by ${-difference} lamports against its tracked funds`);
    const buyback = new PublicKey(state.buybackAuthority);
    const buybackBalance = BigInt(await connection.getBalance(buyback, commitment));
    checks.add(buybackBalance >= minBuyback ? 'PASS' : 'FAIL', 'buyback-balance', `${buyback.toBase58()} holds ${formatSol(buybackBalance)} SOL (floor ${formatSol(minBuyback)})`);
  }
  if (keeper) {
    const balance = BigInt(await connection.getBalance(keeper, commitment));
    checks.add(balance >= minKeeper ? 'PASS' : 'FAIL', 'keeper-balance', `${keeper.toBase58()} holds ${formatSol(balance)} SOL (floor ${formatSol(minKeeper)})`);
  } else checks.skip('keeper-balance', 'no --keeper given');
  if (args.healthUrl) {
    try {
      const response = await fetch(args.healthUrl, { signal: AbortSignal.timeout(8000) });
      const body = await response.json().catch(() => null);
      checks.add(response.ok && body?.ok === true ? 'PASS' : 'FAIL', 'server-health', response.ok && body?.ok === true ? 'the server reports ok' : `HTTP ${response.status}: ${body?.error ?? 'not ok'}`);
    } catch (error) { checks.fail('server-health', `no answer: ${error.message}`); }
  } else checks.skip('server-health', 'no --health-url given');
  finish(checks);
});

function finish(checks) {
  console.log(checks.ok ? 'MONITOR OK' : `MONITOR ALERT (${checks.failures.length} failed)`);
  if (!checks.ok) process.exitCode = 1;
}
