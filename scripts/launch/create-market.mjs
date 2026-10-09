// Create the market: the SPL mint, the pool token account, the full supply minted into the pool, the mint authority
// revoked, and then initialize. Run it after deploy.mjs and before set-upgrade-authority.mjs.
//
// The mint steps happen in ONE transaction, so there is never a moment when the mint authority is outstanding:
//   create mint (6 decimals, authority = deployer, no freeze authority) -> create the pool token account owned by the
//   state PDA -> mint 1,000,000,000 tokens (1e15 base units) to the pool -> revoke the mint authority.
// Then a second transaction sends initialize, signed by the deployer (payer and upgrade authority) and by the buyback
// authority.
//
// It resumes safely: it reads the chain first and sends only what is missing. A market that is already initialized is
// checked against the arguments and nothing is sent.
import path from 'node:path';
import fs from 'node:fs';
import { TOKEN_PROGRAM_ID, ataAddress, initializeInstruction } from '../../chain/instructions.mjs';
import {
  Checks, LaunchError, ROOT, TOTAL_SUPPLY, banner, checkCluster, commitmentFor, connect, dryRunFooter, firstDuplicate, formatSol, gate, labKeySet,
  loadKeypair, parseArgs, parsePublicKey, refuse, refuseLabKey, resolveNetwork, run, sendAndConfirm, settings, writeJsonFile,
} from './lib.mjs';
import { MINT_SIZE, STATE_SIZE, TOKEN_ACCOUNT_SIZE, mintSetupInstructions, parseMint, parseTokenAccount, readProgram, readState, verifyMarket } from './onchain.mjs';

const USAGE = `Usage: node scripts/launch/create-market.mjs --network <localnet|devnet|mainnet-beta> --rpc <url> --program-id <address>
  --deployer <keypair file>          payer and upgrade authority; signs initialize
  --creator <address>                creator address (public key only)
  --treasury <address>               treasury address (public key only)
  --buyback-keypair <keypair file>   the buyback authority; signs initialize
  --mint-keypair <keypair file>      the mint address keypair (signs once, to create the mint)
  [--out-dir <dir>]                  where market.json goes (default launch-output/<network>)
  [--priority-fee-micro-lamports <n>] [--compute-unit-limit <n>] [--commitment <confirmed|finalized>] [--execute]
Dry run by default. Mainnet needs --execute and DEADLINE_CONFIRM_MAINNET.`;

function readExisting(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

await run(async () => {
  const args = parseArgs(process.argv.slice(2), {
    values: ['network', 'rpc', 'program-id', 'deployer', 'creator', 'treasury', 'buyback-keypair', 'mint-keypair', 'out-dir', 'priority-fee-micro-lamports', 'compute-unit-limit', 'commitment'],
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
  const deployer = loadKeypair(args.deployer, '--deployer', lab);
  const buyback = loadKeypair(args.buybackKeypair, '--buyback-keypair', lab);
  const mintKey = loadKeypair(args.mintKeypair, '--mint-keypair', lab);
  const creator = parsePublicKey(args.creator, '--creator');
  const treasury = parsePublicKey(args.treasury, '--treasury');
  refuseLabKey(creator.toBase58(), '--creator', lab);
  refuseLabKey(treasury.toBase58(), '--treasury', lab);
  const duplicate = firstDuplicate([['deployer', deployer.keypair.publicKey], ['creator', creator], ['treasury', treasury], ['buyback authority', buyback.keypair.publicKey], ['mint', mintKey.keypair.publicKey], ['program id', programId]]);
  if (duplicate) throw refuse(`The ${duplicate[0]} and the ${duplicate[1]} are the same address. The deployer, creator, treasury, buyback authority, mint, and program id must all differ.`);
  const outDir = path.resolve(args.outDir ?? path.join(ROOT, 'launch-output', net.name));
  const marketFile = path.join(outDir, 'market.json');

  const deployerKey = deployer.keypair.publicKey, buybackKey = buyback.keypair.publicKey, mint = mintKey.keypair.publicKey;
  banner('CREATE MARKET', net, execute);
  const connection = connect(net, commitment);
  await checkCluster(connection, net);

  const program = await readProgram(connection, programId, commitment);
  const found = await readState(connection, programId, commitment);
  const stateAddress = program.addresses.state;
  const pool = ataAddress(stateAddress, mint);
  const same = (a, b) => a === b;
  console.log(`program id:         ${programId.toBase58()}`);
  console.log(`state (vault) PDA:  ${stateAddress.toBase58()}`);
  console.log(`mint:               ${mint.toBase58()}  (6 decimals, authority ${deployerKey.toBase58()} until revoked, no freeze authority)`);
  console.log(`pool token account: ${pool.toBase58()}  (owned by the state PDA)`);
  console.log(`creator:            ${creator.toBase58()}`);
  console.log(`treasury:           ${treasury.toBase58()}`);
  console.log(`buyback authority:  ${buybackKey.toBase58()}`);
  console.log(`deployer / payer:   ${deployerKey.toBase58()}`);

  const record = (extra = {}) => {
    const old = readExisting(marketFile);
    const keep = old && old.programId === programId.toBase58() && old.mint === mint.toBase58() ? old : {};
    const next = {
      schema: 'deadline-market/1', network: net.name, programId: programId.toBase58(), stateAddress: stateAddress.toBase58(),
      programDataAddress: program.addresses.programData.toBase58(), mint: mint.toBase58(), pool: pool.toBase58(), creator: creator.toBase58(),
      treasury: treasury.toBase58(), buybackAuthority: buybackKey.toBase58(), deployer: deployerKey.toBase58(), decimals: 6, supplyBaseUnits: TOTAL_SUPPLY.toString(),
      createdAt: keep.createdAt ?? new Date().toISOString(), setupSignature: keep.setupSignature ?? null, initializeSignature: keep.initializeSignature ?? null,
    };
    for (const [key, value] of Object.entries(extra)) if (value) next[key] = value;
    writeJsonFile(marketFile, next);
    console.log(`\nWrote ${marketFile} (addresses only, no secrets).`);
  };
  const finish = (checksOk) => {
    console.log('\nUse these settings for the public server and the keeper:');
    console.log(`  DEADLINE_MODE=public`);
    console.log(`  DEADLINE_NETWORK=${net.name}`);
    console.log(`  DEADLINE_PROGRAM_ID=${programId.toBase58()}`);
    console.log(`  SOLANA_RPC_URL=<your ${net.name} RPC URL>`);
    if (!checksOk) process.exitCode = 1;
  };

  // Already initialized: check it matches, send nothing.
  if (found.status === 'initialized') {
    const state = found.state;
    const wrong = [['creator', creator.toBase58()], ['treasury', treasury.toBase58()], ['buyback authority', buybackKey.toBase58()], ['mint', mint.toBase58()], ['pool', pool.toBase58()]]
      .filter(([label, value]) => !same(state[{ 'buyback authority': 'buybackAuthority' }[label] ?? label], value));
    if (wrong.length) throw refuse(`The market at ${stateAddress.toBase58()} is already initialized, and it does not match your arguments: ${wrong.map(([label, value]) => `${label} should be ${value}`).join('; ')}. Nothing was sent.`);
    console.log('\nThe market is already initialized and matches these arguments. Nothing to send.');
    const checks = new Checks();
    await verifyMarket({ connection, programId, commitment, deployer: program.authority === deployerKey.toBase58() ? deployerKey.toBase58() : null, expected: { creator: creator.toBase58(), treasury: treasury.toBase58(), buybackAuthority: buybackKey.toBase58(), mint: mint.toBase58(), pool: pool.toBase58() }, checks });
    if (execute) record();
    else console.log('(A real run would also write market.json.)');
    dryRunFooter(execute);
    finish(checks.ok);
    return;
  }
  if (found.status === 'invalid' || found.status === 'foreign') throw refuse(`The state address ${stateAddress.toBase58()} is ${found.detail}. Refusing to initialize over it.`);

  // Something is left to do. initialize needs the deployer to be the upgrade authority.
  const notes = [];
  if (!program.valid) {
    const text = `No upgradeable program is deployed at ${programId.toBase58()}. Run deploy.mjs first.`;
    if (execute) throw new LaunchError(text);
    notes.push(text);
  } else if (program.authority !== deployerKey.toBase58()) {
    const text = `The upgrade authority of ${programId.toBase58()} is ${program.authority ?? 'none'}, not the deployer. initialize can only run while the deployer is the upgrade authority, so it can no longer run.`;
    if (execute) throw new LaunchError(text);
    notes.push(text);
  }

  const mintInfo = await connection.getAccountInfo(mint, commitment);
  let setupDone = false;
  if (mintInfo) {
    const parsed = mintInfo.owner.equals(TOKEN_PROGRAM_ID) ? parseMint(mintInfo.data) : null;
    const poolInfo = parsed ? await connection.getAccountInfo(pool, commitment) : null;
    const poolAccount = poolInfo && poolInfo.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccount(poolInfo.data) : null;
    setupDone = Boolean(parsed && parsed.initialized && parsed.decimals === 6 && parsed.mintAuthority === null && parsed.freezeAuthority === null && parsed.supply === TOTAL_SUPPLY
      && poolAccount && poolAccount.mint === mint.toBase58() && poolAccount.owner === stateAddress.toBase58() && poolAccount.amount === TOTAL_SUPPLY && poolAccount.delegate === null && poolAccount.closeAuthority === null);
    if (!setupDone) throw refuse(`The mint address ${mint.toBase58()} already exists in an unexpected state (it is not a finished setup: 6 decimals, no authorities, the whole supply in the pool). Use a different --mint-keypair.`);
  }

  const rent = async size => BigInt(await connection.getMinimumBalanceForRentExemption(size));
  const needed = (setupDone ? 0n : await rent(MINT_SIZE) + await rent(TOKEN_ACCOUNT_SIZE)) + await rent(STATE_SIZE) + 50_000n + BigInt(config.priorityFee) * 200_000n / 1_000_000n * 4n + 10_000_000n;
  const balance = BigInt(await connection.getBalance(deployerKey, commitment));
  console.log(`\ndeployer balance ${formatSol(balance)} SOL; this step needs about ${formatSol(needed)} SOL (rent for the mint, the pool token account, and the market state, plus fees)`);
  if (balance < needed) {
    const text = `The deployer holds ${formatSol(balance)} SOL and needs about ${formatSol(needed)} SOL.`;
    if (execute) throw new LaunchError(text);
    notes.push(text);
  }

  console.log('\nPlan:');
  if (setupDone) console.log('  1. (skipped) the mint and the pool already exist and are finished: the whole supply is in the pool and no authority remains.');
  else console.log(`  1. One transaction signed by the deployer and the mint key: create the mint, create the pool token account, mint ${TOTAL_SUPPLY} base units (1,000,000,000 tokens) to the pool, revoke the mint authority.`);
  console.log('  2. One transaction signed by the deployer and the buyback authority: initialize.');
  console.log('  3. Read the market back, check every invariant, and write market.json.');
  for (const note of notes) console.log(`WARN  ${note} ${execute ? '' : 'A real run would stop here.'}`);
  if (!execute) {
    dryRunFooter(execute);
    return;
  }

  const budget = config;
  const sendOptions = { commitment, budget };
  let setupSignature = null;
  if (!setupDone) {
    setupSignature = await sendAndConfirm(connection, mintSetupInstructions({ deployer: deployerKey, mint, state: stateAddress, mintRent: await rent(MINT_SIZE) }),
      [deployer.keypair, mintKey.keypair], { ...sendOptions, label: 'mint setup' });
    console.log(`mint setup confirmed: ${setupSignature}`);
    // Save the signature now: a later failure must not lose the record of a transaction that already landed.
    record({ setupSignature });
    // Do not initialize over a setup that did not come out as planned.
    const after = await connection.getAccountInfo(mint, commitment);
    const parsed = after ? parseMint(after.data) : null;
    const poolAfter = parsed ? parseTokenAccount((await connection.getAccountInfo(pool, commitment)).data) : null;
    if (!parsed || parsed.supply !== TOTAL_SUPPLY || parsed.mintAuthority !== null || parsed.freezeAuthority !== null || !poolAfter || poolAfter.amount !== TOTAL_SUPPLY || poolAfter.owner !== stateAddress.toBase58()) {
      throw new LaunchError('The mint setup landed but the mint or the pool is not in the expected state. Do not initialize. Inspect the mint and pool, then use a new --mint-keypair.');
    }
    console.log('mint check: 6 decimals, supply 1e15, mint authority revoked, freeze authority none; the pool holds the whole supply.');
  }
  const initializeSignature = await sendAndConfirm(connection, [
    initializeInstruction({ programId, payer: deployerKey, mint, pool, creator, treasury, buybackAuthority: buybackKey }),
  ], [deployer.keypair, buyback.keypair], { ...sendOptions, label: 'initialize' });
  console.log(`initialize confirmed: ${initializeSignature}`);
  record({ initializeSignature });

  console.log('\nChecking the new market:');
  const checks = new Checks();
  await verifyMarket({ connection, programId, commitment, deployer: deployerKey.toBase58(), expected: { creator: creator.toBase58(), treasury: treasury.toBase58(), buybackAuthority: buybackKey.toBase58(), mint: mint.toBase58(), pool: pool.toBase58() }, checks });
  record({ setupSignature, initializeSignature });
  if (!checks.ok) console.error('\nFAILED: the market was created but a check failed. Do not move or finalize the upgrade authority.');
  else console.log('\nCREATE MARKET PASS. Next: verify-market.mjs, then set-upgrade-authority.mjs (docs/LAUNCH.md).');
  finish(checks.ok);
});
