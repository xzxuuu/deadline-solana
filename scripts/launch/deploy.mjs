// Deploy: wraps `solana program deploy` with explicit --url, --keypair (deployer), --program-id (program keypair), and
// --upgrade-authority (deployer), then verifies the result on chain.
//
// A dry run prints the exact command and sends nothing. --execute runs it. Mainnet also needs
// DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL. This script is for the first deploy only. It never upgrades.
import {
  Checks, DEFAULT_SO, banner, checkCluster, commitmentFor, connect, dryRunFooter, formatSol, gate, integerOption, labKeySet, loadKeypair,
  parseArgs, printCommand, readBinary, resolveNetwork, run, runCli, settings, sha256, sleep, solanaVersion, refuse, LaunchError,
  rpcConfigFile,
} from './lib.mjs';
import { estimateLaunchCost, readProgram } from './onchain.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@solana/web3.js';

const USAGE = `Usage: node scripts/launch/deploy.mjs --network <localnet|devnet|mainnet-beta> --rpc <url>
  --deployer <keypair file>          pays for the deploy; becomes the upgrade authority
  --program-keypair <keypair file>   the program address keypair
  [--so <file>]                      program binary (default launch-output/build/onebuy_local.so)
  [--max-len <bytes>]                ProgramData size (default 2 x binary size, room for a larger fix later)
  [--max-sign-attempts <n>]          retries after a blockhash expires (default 5, CLI default)
  [--priority-fee-micro-lamports <n>] [--buffer <keypair file>] [--use-rpc] [--commitment <confirmed|finalized>]
  [--solana-bin <path>] [--execute]
Dry run by default: prints the command and sends nothing. Mainnet needs --execute and DEADLINE_CONFIRM_MAINNET.`;

async function verifyDeployment(connection, { programId, deployer, binary, commitment, checks }) {
  let program = null;
  for (let attempt = 0; attempt < 15; attempt++) {
    program = await readProgram(connection, programId, commitment);
    if (program.valid && program.hasProgramData) break;
    await sleep(1000);
  }
  if (!program.valid) { checks.fail('program-executable', `${programId.toBase58()} is not an executable upgradeable-loader program`); return; }
  checks.pass('program-executable', `${programId.toBase58()} is executable and owned by the upgradeable loader`);
  checks.add(program.authority === deployer.toBase58() ? 'PASS' : 'FAIL', 'upgrade-authority-is-deployer', `upgrade authority is ${program.authority ?? 'none'}; the deployer is ${deployer.toBase58()}`);
  if (!program.binary || program.binary.length < binary.length) { checks.fail('binary-hash', 'the on-chain program is shorter than the local binary'); return; }
  const head = sha256(program.binary.subarray(0, binary.length));
  checks.add(head === binary.sha256 ? 'PASS' : 'FAIL', 'binary-hash', head === binary.sha256 ? `on-chain program equals the local binary (sha256 ${head})` : `on-chain sha256 ${head} differs from local ${binary.sha256}`);
}

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'deployer', 'program-keypair', 'so', 'max-len', 'max-sign-attempts', 'priority-fee-micro-lamports', 'compute-unit-limit', 'buffer', 'commitment', 'solana-bin'],
    flags: ['execute', 'use-rpc'],
  });
  if (args.help) { console.log(USAGE); return; }
  gate(args);
  const execute = args.execute === true;
  const net = resolveNetwork(args);
  const commitment = commitmentFor(args, net);
  const config = settings(args);
  const lab = labKeySet();
  const deployer = loadKeypair(args.deployer, '--deployer', lab);
  const program = loadKeypair(args.programKeypair, '--program-keypair', lab);
  if (deployer.keypair.publicKey.equals(program.keypair.publicKey)) throw refuse('The deployer and the program keypair are the same key. Use two different keys.');
  const bufferKey = args.buffer ? loadKeypair(args.buffer, '--buffer', lab) : null;
  const binary = readBinary(args.so ?? DEFAULT_SO);
  const maxLen = integerOption(args.maxLen, '--max-len', { min: binary.length, max: 10 * 1024 * 1024, fallback: binary.length * 2 });
  const attempts = integerOption(args.maxSignAttempts, '--max-sign-attempts', { min: 1, max: 20, fallback: 5 });
  const solana = args.solanaBin ?? 'solana';

  banner('DEPLOY', net, execute);
  const programId = program.keypair.publicKey, deployerKey = deployer.keypair.publicKey;
  console.log(`program id:    ${programId.toBase58()}`);
  console.log(`deployer:      ${deployerKey.toBase58()} (pays, and becomes the upgrade authority)`);
  console.log(`binary:        ${binary.file}  ${binary.length} bytes  sha256 ${binary.sha256}`);
  console.log(`program data:  ${maxLen} bytes reserved`);

  const connection = connect(net, commitment);
  await checkCluster(connection, net);
  const existing = await readProgram(connection, programId, commitment);
  const checks = new Checks();
  if (existing.exists) {
    const same = existing.valid && existing.binary && existing.binary.length >= binary.length && sha256(existing.binary.subarray(0, binary.length)) === binary.sha256;
    if (existing.valid && existing.authority === deployerKey.toBase58() && same) {
      console.log('\nThe program is already deployed with this binary and this deployer as upgrade authority. Nothing to do.');
      await verifyDeployment(connection, { programId, deployer: deployerKey, binary, commitment, checks });
      if (!checks.ok) process.exitCode = 1;
      return;
    }
    if (existing.valid && !existing.hasProgramData) throw refuse(`${programId.toBase58()} is a closed program (its ProgramData account is gone). A closed program address can never be deployed to again. Use a new --program-keypair.`);
    throw refuse(`An account already exists at ${programId.toBase58()}${existing.valid ? ` (an upgradeable program with upgrade authority ${existing.authority ?? 'none'})` : ''}. This script performs a first deploy only and never upgrades.`);
  }

  const estimate = await estimateLaunchCost(connection, { binaryLength: binary.length, maxLen, priorityFee: config.priorityFee });
  const balance = BigInt(await connection.getBalance(deployerKey, commitment));
  console.log(`\nestimate: ${estimate.summary}`);
  console.log(`deployer balance ${formatSol(balance)} SOL; needs ${formatSol(estimate.required)} SOL`);
  if (balance < estimate.required) {
    const message = `The deployer holds ${formatSol(balance)} SOL and needs ${formatSol(estimate.required)} SOL (short by ${formatSol(estimate.required - balance)}).`;
    if (execute) throw new LaunchError(message);
    console.log(`WARN  ${message} A real run would stop here.`);
  }

  const cliArgs = ['--config', rpcConfigFile(net, solana), 'program', 'deploy', binary.file, '--keypair', deployer.file, '--program-id', program.file, '--upgrade-authority', deployer.file,
    '--max-len', String(maxLen), '--max-sign-attempts', String(attempts), '--commitment', commitment];
  if (config.priorityFee > 0) cliArgs.push('--with-compute-unit-price', String(config.priorityFee));
  // The buffer account holds the rent for the program data until the deploy finishes. Always give the CLI a buffer keypair
  // this script controls. Without one the CLI makes its own and prints its seed phrase on failure. A keypair this script made
  // is removed after a successful deploy, and kept after a failed one so the rent can be recovered.
  const ownBuffer = !bufferKey;
  const bufferFile = bufferKey ? bufferKey.file : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'launch-output', net.name, 'buffers', `buffer-${Date.now()}.json`);
  cliArgs.push('--buffer', bufferFile);
  if (args.useRpc) cliArgs.push('--use-rpc');
  console.log('\nCommand:');
  printCommand(solana, cliArgs, net);
  if (!execute) {
    console.log('\nAfter it runs, this script checks that the program is executable, that its upgrade authority is the deployer, and that the on-chain bytes equal the local binary.');
    dryRunFooter(execute);
    return;
  }

  const version = solanaVersion(solana);
  if (!version) throw new LaunchError(`The "${solana}" command was not found. Install the Solana CLI or pass --solana-bin.`);
  console.log(`\nRunning ${version}. This takes a while on a real cluster; do not interrupt it.\n`);
  if (ownBuffer) {
    fs.mkdirSync(path.dirname(bufferFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(bufferFile, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  }
  const code = await runCli(solana, cliArgs);
  console.log('');
  if (code === 0 && ownBuffer) fs.rmSync(bufferFile, { force: true });
  if (code !== 0) {
    if (ownBuffer) console.error(`The buffer keypair is kept at ${bufferFile} (mode 0600). Do not share it: it controls the buffer account.`);
    console.error(`FAILED: the Solana CLI exited with code ${code}. The deploy did not finish.`);
    console.error('A failed deploy can leave a buffer account that holds SOL, about as much as the program data rent. Nothing else was changed.');
    console.error(`To resume: run this script again with --buffer ${bufferFile}.`);
    console.error('To reclaim the SOL instead (the only option if the CLI was killed, since no phrase was printed):');
    console.error(`  solana program show --buffers --buffer-authority ${deployer.file} --url <your RPC>`);
    console.error(`  solana program close --buffers --authority ${deployer.file} --keypair ${deployer.file} --recipient ${deployerKey.toBase58()} --url <your RPC>`);
    console.error('Then run preflight again before retrying.');
    process.exitCode = 1;
    return;
  }
  await verifyDeployment(connection, { programId, deployer: deployerKey, binary, commitment, checks });
  if (!checks.ok) { console.error('FAILED: the deployment did not verify. Do not initialize.'); process.exitCode = 1; return; }
  console.log(`\nDEPLOY PASS. Next: node scripts/launch/create-market.mjs --network ${net.name} ... (docs/LAUNCH.md).`);
  console.log('The program keypair is not needed again. Move it to cold storage.');
});
