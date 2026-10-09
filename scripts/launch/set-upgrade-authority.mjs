// Hand the upgrade authority to a multisig (--new-authority), or make the program final (--final). Wraps
// `solana program set-upgrade-authority`.
//
// Guards, in order:
//   * the program id must be typed again with --confirm-program-id;
//   * initialize must already have succeeded (finalizing or moving the authority first would make initialize impossible);
//   * verify-market must pass first, with the current authority as the expected one;
//   * --final is irreversible: nobody can ever upgrade the program again, including to fix a bug.
// A dry run prints the command and sends nothing. Mainnet also needs DEADLINE_CONFIRM_MAINNET.
import fs from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import {
  Checks, LaunchError, banner, checkCluster, commitmentFor, connect, dryRunFooter, firstDuplicate, gate, labKeySet, loadKeypair, parseArgs, parsePublicKey,
  printCommand, readBinary, refuse, refuseLabKey, resolveNetwork, run, runCli, solanaVersion, sleep,
  rpcConfigFile,
} from './lib.mjs';
import { readProgram, readState, verifyMarket } from './onchain.mjs';

const USAGE = `Usage: node scripts/launch/set-upgrade-authority.mjs --network <localnet|devnet|mainnet-beta> --rpc <url> --program-id <address>
  --authority-keypair <keypair file>   the current upgrade authority (the deployer)
  --confirm-program-id <address>       type the program id again; it must match --program-id exactly
  and exactly one of:
  --new-authority <address>            hand the authority to this address (a multisig, for example Squads)
      --skip-new-authority-signer-check  required with --new-authority: a multisig address cannot sign, so check the address yourself
  --final                              make the program immutable. Irreversible.
  [--so <file>] [--market <market.json>] [--commitment <confirmed|finalized>] [--solana-bin <path>] [--execute]
Dry run by default. Refuses unless initialize has succeeded and verify-market passes.`;

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'program-id', 'authority-keypair', 'new-authority', 'confirm-program-id', 'so', 'market', 'commitment', 'solana-bin'],
    flags: ['final', 'execute', 'skip-new-authority-signer-check'],
  });
  if (args.help) { console.log(USAGE); return; }
  gate(args);
  const execute = args.execute === true;
  if (args.final === true && args.newAuthority) throw refuse('Give either --final or --new-authority, not both.');
  if (args.final !== true && !args.newAuthority) throw refuse('Give --new-authority <address> to hand the upgrade authority over, or --final to make the program immutable.');
  if (!args.programId) throw refuse('--program-id is required.');
  if (args.confirmProgramId !== args.programId) throw refuse('--confirm-program-id must be the same program id as --program-id, typed again. This confirms you mean this program. Nothing was sent.');
  const net = resolveNetwork(args);
  const commitment = commitmentFor(args, net);
  const lab = labKeySet();
  const programId = parsePublicKey(args.programId, '--program-id');
  const authority = loadKeypair(args.authorityKeypair, '--authority-keypair', lab);
  const authorityKey = authority.keypair.publicKey;
  const newAuthority = args.newAuthority ? parsePublicKey(args.newAuthority, '--new-authority') : null;
  if (newAuthority) {
    refuseLabKey(newAuthority.toBase58(), '--new-authority', lab);
    if (newAuthority.equals(authorityKey)) throw refuse('--new-authority is the current authority. Nothing to change.');
    if (newAuthority.equals(programId)) throw refuse('--new-authority is the program id itself.');
    if (args.skipNewAuthoritySignerCheck !== true) throw refuse('A multisig address cannot sign, so the Solana CLI signer check has to be skipped. Pass --skip-new-authority-signer-check, and first confirm the address with the multisig owners (docs/LAUNCH.md). Nothing was sent.');
  } else if (args.skipNewAuthoritySignerCheck) throw refuse('--skip-new-authority-signer-check only applies with --new-authority.');
  let market = {};
  if (args.market) {
    try { market = JSON.parse(fs.readFileSync(args.market, 'utf8')); } catch { throw refuse(`Cannot read ${args.market} as JSON.`); }
  }
  const binary = args.so ? readBinary(args.so) : null;
  const solana = args.solanaBin ?? 'solana';

  banner(args.final ? 'FINALIZE PROGRAM' : 'HAND OVER UPGRADE AUTHORITY', net, execute);
  const connection = connect(net, commitment);
  await checkCluster(connection, net);
  const program = await readProgram(connection, programId, commitment);
  if (!program.valid) throw refuse(`${programId.toBase58()} is not a deployed upgradeable program on this cluster.`);
  if (program.authority !== authorityKey.toBase58()) throw refuse(`The upgrade authority of ${programId.toBase58()} is ${program.authority ?? 'none'}, not ${authorityKey.toBase58()}. The key you gave cannot change it.`);
  const found = await readState(connection, programId, commitment);
  if (found.status !== 'initialized') throw refuse(`initialize has not succeeded yet (the market state is ${found.status}). Run create-market.mjs first. Moving or finalizing the upgrade authority before initialize would make initialize impossible. Nothing was sent.`);
  const state = found.state;
  // Checked after initialize, so the first refusal a person sees is the one that matters most.
  // An executed hand-over or finalize is irreversible, so it must compare the on-chain bytes with a local binary and the
  // market roles with the saved market file. A dry run may skip them, and says so.
  if (execute && (!binary || !args.market)) throw refuse('An executed hand-over or finalize needs --so (the local binary to compare) and --market (the saved market.json, to compare the roles). Pass both, or stay in dry run.');
  if (newAuthority) {
    const clash = firstDuplicate([['new authority', newAuthority], ['creator', new PublicKey(state.creator)], ['treasury', new PublicKey(state.treasury)], ['buyback authority', new PublicKey(state.buybackAuthority)]]);
    if (clash) throw refuse(`The ${clash[0]} and the ${clash[1]} are the same address. The upgrade authority must not be a game key.`);
    if (newAuthority.equals(found.address)) throw refuse('--new-authority is the market state address.');
  }

  console.log(`program:           ${programId.toBase58()}`);
  console.log(`current authority: ${authorityKey.toBase58()}`);
  console.log(`new authority:     ${newAuthority ? newAuthority.toBase58() : 'NONE (final). The program can never be upgraded again.'}`);
  console.log('\nVerifying the market first:');
  const before = new Checks();
  await verifyMarket({ connection, programId, commitment, binary, currentAuthority: authorityKey.toBase58(), expected: { creator: market.creator, treasury: market.treasury, buybackAuthority: market.buybackAuthority, mint: market.mint, pool: market.pool }, checks: before });
  if (!before.ok) throw refuse(`verify-market did not pass (${before.failures.length} failed). The upgrade authority is unchanged. Fix the problem first.`);
  if (!binary) console.log('WARN  no --so given: the on-chain program was not compared with a local binary. Pass --so for a launch.');

  const cliArgs = ['program', 'set-upgrade-authority', programId.toBase58()];
  if (newAuthority) cliArgs.push('--new-upgrade-authority', newAuthority.toBase58(), '--skip-new-upgrade-authority-signer-check');
  else cliArgs.push('--final');
  cliArgs.unshift('--config', rpcConfigFile(net, solana));
  cliArgs.push('--upgrade-authority', authority.file, '--keypair', authority.file, '--commitment', commitment);
  console.log('\nCommand:');
  printCommand(solana, cliArgs, net);
  if (!execute) {
    console.log(args.final ? '\nThis is irreversible: after it, no one can upgrade the program, not even to fix a bug.' : '\nAfter it, only the new authority can upgrade the program.');
    dryRunFooter(execute);
    return;
  }

  if (!solanaVersion(solana)) throw new LaunchError(`The "${solana}" command was not found. Install the Solana CLI or pass --solana-bin.`);
  const code = await runCli(solana, cliArgs);
  if (code !== 0) { console.error(`FAILED: the Solana CLI exited with code ${code}. The upgrade authority may be unchanged; check it with verify-market.mjs.`); process.exitCode = 1; return; }
  let after = null;
  for (let attempt = 0; attempt < 15; attempt++) {
    after = await readProgram(connection, programId, commitment);
    if (after.authority === (newAuthority ? newAuthority.toBase58() : null)) break;
    await sleep(1000);
  }
  console.log('\nVerifying the result:');
  const checks = new Checks();
  checks.add(after.authority === (newAuthority ? newAuthority.toBase58() : null) ? 'PASS' : 'FAIL', 'authority-changed', `upgrade authority is now ${after.authority ?? 'none'}`);
  await verifyMarket({ connection, programId, commitment, binary, multisig: newAuthority ? newAuthority.toBase58() : null, requireFinal: !newAuthority, expected: { creator: market.creator, treasury: market.treasury, buybackAuthority: market.buybackAuthority, mint: market.mint, pool: market.pool }, checks });
  if (!checks.ok) { console.error('FAILED: the result did not verify. Run verify-market.mjs and look at the failing lines.'); process.exitCode = 1; return; }
  console.log(newAuthority ? `\nHAND OVER PASS. ${newAuthority.toBase58()} is now the upgrade authority.` : '\nFINALIZE PASS. The program is immutable.');
});
