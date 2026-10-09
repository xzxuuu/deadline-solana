// Preflight: checks everything that can be checked before the first transaction. It sends nothing, ever.
//
//   node scripts/launch/preflight.mjs --network localnet --rpc http://127.0.0.1:18899 \
//     --deployer deployer.json --program-keypair program.json --creator <pubkey> --treasury <pubkey> \
//     --buyback-keypair buyback.json --keeper <pubkey> --so launch-output/build/onebuy_local.so
//
// Output: one PASS, FAIL, or WARN line per check, a JSON report, and PREFLIGHT PASS or PREFLIGHT FAIL. Exit 1 on FAIL.
import fs from 'node:fs';
import path from 'node:path';
import {
  Checks, DEFAULT_SO, LaunchError, banner, checkCluster, connect, commitmentFor, firstDuplicate, formatSol, integerOption, json, labKeySet,
  loadKeypair, networkName, parseArgs, parsePublicKey, parseSol, readBinary, refuseLabKey, resolveNetwork, run, scrub, settings, solanaVersion, writeJsonFile,
} from './lib.mjs';
import { deriveAddresses, estimateLaunchCost, readProgram, readState } from './onchain.mjs';

const USAGE = `Usage: node scripts/launch/preflight.mjs --network <localnet|devnet|mainnet-beta> --rpc <url>
  --deployer <keypair file>          pays for the deploy and initialize; becomes the upgrade authority
  --program-keypair <keypair file>   the program address keypair
  --creator <address>                creator address (excluded from winning; holds no tokens)
  --treasury <address>               treasury address (excluded from winning)
  --buyback-keypair <keypair file>   the buyback authority; signs initialize and later buybacks
  --keeper <address or keypair file> the keeper fee-payer (its key normally stays on the keeper machine, so give the address)
  [--so <file>]                      program binary (default launch-output/build/onebuy_local.so)
  [--max-len <bytes>]                ProgramData size (default 2 x binary size)
  [--margin-sol <sol>]               extra balance wanted above the estimate (default 0.1)
  [--priority-fee-micro-lamports <n>] [--commitment <confirmed|finalized>] [--solana-bin <path>]
  [--report <file>]                  also write the full JSON report here
  [--json]                           print only the JSON report
Preflight sends nothing. Exit 1 on FAIL.`;

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'deployer', 'program-keypair', 'so', 'creator', 'treasury', 'buyback-keypair', 'keeper', 'max-len', 'margin-sol', 'priority-fee-micro-lamports', 'compute-unit-limit', 'commitment', 'solana-bin', 'report'],
    flags: ['json'],
  });
  if (args.help) { console.log(USAGE); return; }
  networkName(args);
  const net = resolveNetwork(args);
  const commitment = commitmentFor(args, net);
  const config = settings(args);
  const marginLamports = args.marginSol === undefined ? 100_000_000n : parseSol(args.marginSol, '--margin-sol', { allowZero: true });
  const lab = labKeySet();
  const checks = new Checks(!args.json);
  if (!args.json) banner('PREFLIGHT', net, 'readonly');
  checks.pass('network', `${net.name} via ${net.rpcLabel}; lab directory ${lab.dir} holds ${lab.keys.size} key(s) that are refused`);

  // Keys. A bad key file is a FAIL line, and the remaining checks still run.
  const load = (file, label) => { try { return loadKeypair(file, label, lab).keypair; } catch (error) { checks.fail(label, scrub(error.message)); return null; } };
  const publicOnly = (value, label) => {
    try {
      if (!value) throw new LaunchError(`${label} is required.`, 2);
      const key = parsePublicKey(value, label);
      refuseLabKey(key.toBase58(), label, lab);
      return key;
    } catch (error) { checks.fail(label, scrub(error.message)); return null; }
  };
  const deployer = load(args.deployer, 'deployer-key');
  const program = load(args.programKeypair, 'program-key');
  const buyback = load(args.buybackKeypair, 'buyback-key');
  const creator = publicOnly(args.creator, 'creator-address');
  const treasury = publicOnly(args.treasury, 'treasury-address');
  // The keeper key normally lives on the keeper machine, so an address is the usual value. A key file is accepted too.
  const keeperIsFile = typeof args.keeper === 'string' && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(args.keeper) && fs.existsSync(path.resolve(args.keeper));
  const keeper = keeperIsFile ? (load(args.keeper, 'keeper-key')?.publicKey ?? null) : publicOnly(args.keeper, 'keeper-address');
  for (const [label, key] of [['deployer-key', deployer], ['program-key', program], ['buyback-key', buyback]]) {
    if (key) checks.pass(label, `${key.publicKey.toBase58()}: file mode is 0600 or stricter and it is not a lab key`);
  }
  for (const [label, key] of [['creator-address', creator], ['treasury-address', treasury], ['keeper-address', keeper]]) {
    if (key) checks.pass(label, `${key.toBase58()}: valid address and not a lab key`);
  }
  const roles = [['deployer', deployer?.publicKey], ['creator', creator], ['treasury', treasury], ['buyback authority', buyback?.publicKey], ['keeper', keeper]];
  if (roles.every(([, key]) => key)) {
    const duplicate = firstDuplicate(roles);
    if (duplicate) checks.fail('five-distinct-keys', `the ${duplicate[0]} key and the ${duplicate[1]} key are the same address`);
    else checks.pass('five-distinct-keys', 'deployer, creator, treasury, buyback authority, and keeper are five different addresses');
    if (program) {
      const clash = roles.find(([, key]) => key.equals(program.publicKey));
      if (clash) checks.fail('program-id-distinct', `the program address is also the ${clash[0]} address`);
      else checks.pass('program-id-distinct', `the program address ${program.publicKey.toBase58()} differs from all five`);
    }
  } else checks.fail('five-distinct-keys', 'cannot compare: one or more keys above failed to load');

  // The binary.
  let binary = null;
  try {
    binary = readBinary(args.so ?? DEFAULT_SO);
    checks.pass('binary', `${binary.file}: ${binary.length} bytes, sha256 ${binary.sha256}`);
  } catch (error) { checks.fail('binary', scrub(error.message)); }
  const maxLen = binary ? integerOption(args.maxLen, '--max-len', { min: binary.length, max: 10 * 1024 * 1024, fallback: binary.length * 2 }) : null;

  const cli = solanaVersion(args.solanaBin ?? 'solana');
  if (cli) checks.pass('solana-cli', cli);
  else checks.fail('solana-cli', `the "${args.solanaBin ?? 'solana'}" command was not found; deploy.mjs and set-upgrade-authority.mjs need the Solana CLI`);

  // The chain.
  const connection = connect(net, commitment);
  let reachable = false;
  try {
    const version = await connection.getVersion();
    checks.pass('rpc-reachable', `solana-core ${version['solana-core']}`);
    reachable = true;
  } catch (error) { checks.fail('rpc-reachable', scrub(error?.message ?? error)); }
  let estimate = null, programState = null;
  if (reachable) {
    try {
      const genesis = await checkCluster(connection, net);
      checks.pass('genesis-hash', net.genesis ? `${genesis} matches ${net.name}` : `${genesis}: a local validator, not a public cluster`);
    } catch (error) { checks.fail('genesis-hash', scrub(error.message)); reachable = false; }
  }
  if (reachable && program) {
    programState = await readProgram(connection, program.publicKey, commitment);
    if (!programState.exists) checks.pass('program-not-deployed', `nothing is deployed at ${program.publicKey.toBase58()}`);
    else if (programState.valid && deployer && programState.authority === deployer.publicKey.toBase58()) checks.pass('program-not-deployed', `${program.publicKey.toBase58()} is already deployed with the deployer as upgrade authority (a resumed launch)`);
    else if (programState.valid && !programState.hasProgramData) checks.fail('program-not-deployed', `${program.publicKey.toBase58()} is a closed program (its ProgramData account is gone). A closed program address can never be deployed to again; use a new program keypair`);
    else checks.fail('program-not-deployed', programState.valid ? `${program.publicKey.toBase58()} is already deployed and its upgrade authority is ${programState.authority ?? 'none'}, not the deployer` : `an account already exists at ${program.publicKey.toBase58()} and it is not an upgradeable program`);
    if (programState.valid) {
      const market = await readState(connection, program.publicKey, commitment);
      checks.pass('market-state', market.status === 'initialized' ? `already initialized at ${market.address.toBase58()}; create-market will only write market.json` : `${market.status}; create-market has work to do`);
    }
  }
  if (reachable && binary) {
    estimate = await estimateLaunchCost(connection, { binaryLength: binary.length, maxLen, priorityFee: config.priorityFee, marginLamports });
    checks.pass('cost-estimate', estimate.summary);
    if (deployer) {
      const balance = BigInt(await connection.getBalance(deployer.publicKey, commitment));
      const resumed = programState?.valid && programState.authority === deployer.publicKey.toBase58();
      const required = resumed ? estimate.requiredForMarket : estimate.required;
      const text = `deployer holds ${formatSol(balance)} SOL; needs ${formatSol(required)} SOL (${resumed ? 'the program is deployed, so only the market rent, fees, and margin' : `permanent rent and fees about ${formatSol(estimate.permanentRent + estimate.fees)} SOL, plus the margin`})`;
      if (balance >= required) checks.pass('deployer-balance', text);
      else checks.fail('deployer-balance', `${text}; short by ${formatSol(required - balance)} SOL`);
    }
  } else if (!binary) checks.skip('cost-estimate', 'needs a readable binary');
  if (net.name === 'mainnet-beta') checks.warn('mainnet', 'this is mainnet. Every send needs --execute and DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL; preflight itself sends nothing');

  const verdict = checks.ok ? 'PASS' : 'FAIL';
  const addresses = {
    deployer: deployer?.publicKey.toBase58() ?? null, programId: program?.publicKey.toBase58() ?? null, creator: creator?.toBase58() ?? null,
    treasury: treasury?.toBase58() ?? null, buybackAuthority: buyback?.publicKey.toBase58() ?? null, keeper: keeper?.toBase58() ?? null,
    stateAddress: program ? deriveAddresses(program.publicKey).state.toBase58() : null,
    programDataAddress: program ? deriveAddresses(program.publicKey).programData.toBase58() : null,
  };
  const report = {
    verdict, network: net.name, rpc: net.rpcLabel, generatedAt: new Date().toISOString(),
    binary: binary ? { file: binary.file, bytes: binary.length, sha256: binary.sha256 } : null, addresses,
    estimate: estimate ? { lamports: { requiredBalance: estimate.required, requiredBalanceForMarket: estimate.requiredForMarket, permanentRent: estimate.permanentRent, fees: estimate.fees, margin: estimate.marginLamports, ...estimate.rent }, maxLen: estimate.maxLen } : null,
    checks: checks.list,
  };
  // The check lines were already printed, so the report printed after them lists only each check's name and status.
  const printed = args.json ? report : { ...report, checks: checks.list.map(({ status, name }) => ({ status, name })) };
  console.log(`\n${json(printed)}\n`);
  if (args.report) {
    writeJsonFile(path.resolve(args.report), report);
    console.log(`Full report written to ${path.resolve(args.report)}`);
  }
  console.log(`PREFLIGHT ${verdict}`);
  if (!checks.ok) process.exitCode = 1;
});
