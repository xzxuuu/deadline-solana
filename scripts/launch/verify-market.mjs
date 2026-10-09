// Verify a deployed market: read the chain and assert every invariant, one PASS, FAIL, or SKIP line each. Read-only; it
// sends nothing and needs no key. Exit 1 on any FAIL.
//
//   node scripts/launch/verify-market.mjs --network devnet --rpc https://... --program-id <address> \
//     [--so launch-output/build/onebuy_local.so] [--deployer <address>] [--multisig <address>] [--market launch-output/devnet/market.json]
//
// Upgrade authority: it is always printed. With --deployer or --multisig it must be one of those (or none, once final).
// With --require-final it must be none. With neither, it is printed and not compared.
import fs from 'node:fs';
import {
  Checks, banner, checkCluster, commitmentFor, connect, json, networkName, parseArgs, parsePublicKey, readBinary, refuse, resolveNetwork, run,
} from './lib.mjs';
import { verifyMarket } from './onchain.mjs';

const USAGE = `Usage: node scripts/launch/verify-market.mjs --network <localnet|devnet|mainnet-beta> --rpc <url> --program-id <address>
  [--so <file>]           compare the on-chain program bytes with this local binary
  [--deployer <address>]  the deployer address; the upgrade authority may be this (or none)
  [--multisig <address>]  the multisig address; the upgrade authority may be this (or none)
  [--require-final]       the upgrade authority must be none
  [--market <market.json>] [--creator <a>] [--treasury <a>] [--buyback <a>]   expected addresses to compare
  [--commitment <confirmed|finalized>] [--json]
Read-only. Exit 1 on any FAIL.`;

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'program-id', 'so', 'deployer', 'multisig', 'market', 'creator', 'treasury', 'buyback', 'commitment'],
    flags: ['require-final', 'json'],
  });
  if (args.help) { console.log(USAGE); return; }
  networkName(args);
  const net = resolveNetwork(args);
  const commitment = commitmentFor(args, net);
  let market = {};
  if (args.market) {
    try { market = JSON.parse(fs.readFileSync(args.market, 'utf8')); } catch { throw refuse(`Cannot read ${args.market} as JSON.`); }
  }
  const programText = args.programId ?? market.programId;
  const programId = parsePublicKey(programText, '--program-id');
  if (args.programId && market.programId && market.programId !== args.programId) throw refuse(`--program-id ${args.programId} differs from the program id in ${args.market} (${market.programId}).`);
  const deployer = args.deployer ? parsePublicKey(args.deployer, '--deployer').toBase58() : null;
  const multisig = args.multisig ? parsePublicKey(args.multisig, '--multisig').toBase58() : null;
  const expected = {
    creator: args.creator ? parsePublicKey(args.creator, '--creator').toBase58() : market.creator,
    treasury: args.treasury ? parsePublicKey(args.treasury, '--treasury').toBase58() : market.treasury,
    buybackAuthority: args.buyback ? parsePublicKey(args.buyback, '--buyback').toBase58() : market.buybackAuthority,
    mint: market.mint, pool: market.pool,
  };
  const binary = args.so ? readBinary(args.so) : null;
  if (!args.json) banner('VERIFY MARKET', net, 'readonly');
  const connection = connect(net, commitment);
  const checks = new Checks(!args.json);
  await checkCluster(connection, net);
  checks.pass('cluster', net.genesis ? `genesis hash matches ${net.name}` : 'a local validator');
  await verifyMarket({ connection, programId, commitment, binary, deployer, multisig, requireFinal: args.requireFinal === true, expected, checks });
  const verdict = checks.ok ? 'PASS' : 'FAIL';
  if (args.json) console.log(json({ verdict, network: net.name, programId: programId.toBase58(), checks: checks.list }));
  console.log(`VERIFY ${verdict}${checks.ok ? '' : ` (${checks.failures.length} failed)`}`);
  if (!checks.ok) process.exitCode = 1;
});
