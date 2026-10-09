// Reading and checking the on-chain state of a DEADLINE deployment. Shared by preflight, deploy, create-market,
// verify-market, and set-upgrade-authority. Everything here is read-only.
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { AuthorityType, createInitializeMint2Instruction, createMintToCheckedInstruction, createSetAuthorityInstruction } from '@solana/spl-token';
import { BPF_LOADER_UPGRADEABLE_ID, TOKEN_PROGRAM_ID, STATE_SIZE, MAGIC, ataAddress, createAtaIdempotentInstruction, deriveAddresses, decodeState } from '../../chain/instructions.mjs';
import { TOTAL_SUPPLY, formatSol, formatTokens, sha256 } from './lib.mjs';

export const MINT_SIZE = 82;
export const TOKEN_ACCOUNT_SIZE = 165;
export const PROGRAM_ACCOUNT_SIZE = 36;
export const BUFFER_HEADER_SIZE = 37;
export const PROGRAM_DATA_HEADER_SIZE = 45;
// The program starts the curve at 1,073,000,000 virtual tokens while the pool holds 1,000,000,000 real ones (six decimals).
export const VIRTUAL_TOKEN_EXTRA = 73_000_000_000_000n;
export { STATE_SIZE, MAGIC, deriveAddresses, decodeState };

const keyText = bytes => new PublicKey(bytes).toBase58();

// UpgradeableLoaderState::Program is a u32 tag (2) and the ProgramData address.
export function parseProgramAccount(info) {
  if (!info || !info.executable || !info.owner.equals(BPF_LOADER_UPGRADEABLE_ID)) return null;
  if (info.data.length < PROGRAM_ACCOUNT_SIZE || info.data.readUInt32LE(0) !== 2) return null;
  return { programData: new PublicKey(info.data.subarray(4, 36)) };
}
// UpgradeableLoaderState::ProgramData is a u32 tag (3), the slot, an Option tag, and the authority. The binary follows at byte 45.
export function parseProgramData(data) {
  if (data.length < PROGRAM_DATA_HEADER_SIZE || data.readUInt32LE(0) !== 3 || data[12] > 1) return null;
  return { slot: data.readBigUInt64LE(4), authority: data[12] === 1 ? keyText(data.subarray(13, 45)) : null };
}
export function parseMint(data) {
  if (data.length !== MINT_SIZE) return null;
  return {
    mintAuthority: data.readUInt32LE(0) === 1 ? keyText(data.subarray(4, 36)) : null,
    supply: data.readBigUInt64LE(36), decimals: data[44], initialized: data[45] === 1,
    freezeAuthority: data.readUInt32LE(46) === 1 ? keyText(data.subarray(50, 82)) : null,
  };
}
export function parseTokenAccount(data) {
  if (data.length !== TOKEN_ACCOUNT_SIZE) return null;
  return {
    mint: keyText(data.subarray(0, 32)), owner: keyText(data.subarray(32, 64)), amount: data.readBigUInt64LE(64),
    delegate: data.readUInt32LE(72) === 1 ? keyText(data.subarray(76, 108)) : null,
    state: data[108], delegatedAmount: data.readBigUInt64LE(121),
    closeAuthority: data.readUInt32LE(129) === 1 ? keyText(data.subarray(133, 165)) : null,
  };
}

// The program image inside the ProgramData bytes. ProgramData is zero-padded up to its reserved size, and an SBF ELF
// can itself end in zero bytes, so trimming zeros is not exact. An ELF ends where its section header table ends. When that
// is consistent with the padding, this returns the exact image and its sha256, which equals sha256sum of the built file.
export function onChainImage(bytes) {
  let trimmed = bytes.length;
  while (trimmed > 0 && bytes[trimmed - 1] === 0) trimmed--;
  if (bytes.length >= 64 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46 && bytes[4] === 2 && bytes[5] === 1) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = Number(view.getBigUint64(0x28, true)) + view.getUint16(0x3a, true) * view.getUint16(0x3c, true);
    if (end >= trimmed && end <= bytes.length && bytes.subarray(end).every(byte => byte === 0)) return { length: end, sha256: sha256(bytes.subarray(0, end)), method: 'ELF section headers end here' };
  }
  return { length: trimmed, sha256: sha256(bytes.subarray(0, trimmed)), method: 'zero padding removed, approximate' };
}

// The program account, its ProgramData account, and the upgrade authority.
export async function readProgram(connection, programId, commitment = 'confirmed') {
  const addresses = deriveAddresses(programId);
  const info = await connection.getAccountInfo(programId, commitment);
  if (!info) return { exists: false, valid: false, addresses };
  const program = parseProgramAccount(info);
  if (!program) return { exists: true, valid: false, addresses, owner: info.owner.toBase58(), executable: info.executable };
  const dataInfo = await connection.getAccountInfo(program.programData, commitment);
  const header = dataInfo ? parseProgramData(dataInfo.data) : null;
  return {
    exists: true, valid: true, addresses, programDataAddress: program.programData.toBase58(),
    programDataMatches: program.programData.equals(addresses.programData),
    hasProgramData: header !== null, authority: header ? header.authority : null, slot: header ? header.slot : null,
    binary: dataInfo && header ? dataInfo.data.subarray(PROGRAM_DATA_HEADER_SIZE) : null,
  };
}
// The market state account, in one of five conditions: missing, prefunded (lamports only), initialized, invalid, or foreign.
export async function readState(connection, programId, commitment = 'confirmed') {
  const { state: address } = deriveAddresses(programId);
  const info = await connection.getAccountInfo(address, commitment);
  if (!info) return { status: 'missing', address };
  if (info.owner.equals(programId)) {
    try { return { status: 'initialized', address, info, state: decodeState(info.data) }; }
    catch { return { status: 'invalid', address, info, detail: `owned by the program but ${info.data.length} bytes, not a ${STATE_SIZE}-byte ${MAGIC} state` }; }
  }
  if (info.owner.equals(SystemProgram.programId) && info.data.length === 0) return { status: 'prefunded', address, lamports: BigInt(info.lamports) };
  return { status: 'foreign', address, detail: `owned by ${info.owner.toBase58()} with ${info.data.length} bytes` };
}

// The mint steps as ONE transaction's instructions, so the mint authority is never outstanding between two transactions:
// create the mint (6 decimals, authority = deployer, no freeze authority), create the pool token account owned by the state
// PDA, mint the whole supply into it, then revoke the mint authority. Signers: the deployer and the mint keypair.
export function mintSetupInstructions({ deployer, mint, state, mintRent }) {
  const pool = ataAddress(state, mint);
  return [
    SystemProgram.createAccount({ fromPubkey: deployer, newAccountPubkey: mint, lamports: Number(mintRent), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(mint, 6, deployer, null),
    createAtaIdempotentInstruction({ payer: deployer, ata: pool, owner: state, mint }),
    createMintToCheckedInstruction(mint, pool, deployer, TOTAL_SUPPLY, 6),
    createSetAuthorityInstruction(mint, deployer, AuthorityType.MintTokens, null),
  ];
}

// What the deployer needs, in lamports. The Solana CLI parks the program in a temporary buffer account that is as large as
// the reserved program data, and the loader returns the buffer rent to the payer before it charges for the program data. So
// the buffer is never needed on top of the program data: the most the deployer holds at risk is the permanent rent, the
// fees, and the margin. (Checked on a local validator: a deployer holding the program data rent plus the program rent plus
// a little deploys successfully.)
export async function estimateLaunchCost(connection, { binaryLength, maxLen, priorityFee = 0, marginLamports = 100_000_000n }) {
  const rent = async size => BigInt(await connection.getMinimumBalanceForRentExemption(size));
  const buffer = await rent(PROGRAM_DATA_HEADER_SIZE + maxLen);
  const programData = await rent(PROGRAM_DATA_HEADER_SIZE + maxLen);
  const program = await rent(PROGRAM_ACCOUNT_SIZE);
  const mint = await rent(MINT_SIZE), pool = await rent(TOKEN_ACCOUNT_SIZE), state = await rent(STATE_SIZE);
  // About one write transaction per 900 bytes, plus the fixed transactions, each at 5000 lamports, doubled for retries.
  const transactions = BigInt(Math.ceil(binaryLength / 900) + 10);
  const baseFees = transactions * 5000n * 2n;
  const priorityFees = BigInt(priorityFee) * 200_000n / 1_000_000n * transactions;
  const fees = baseFees + priorityFees;
  // Rent that stays locked for good.
  const permanentRent = programData + program + mint + pool + state;
  return {
    rent: { buffer, programData, program, mint, pool, state },
    fees, marginLamports, maxLen, permanentRent,
    // What the deployer must hold before it starts: the permanent rent, the fees, and the margin.
    required: permanentRent + fees + marginLamports,
    // What it needs when the program is already deployed and only the market is left.
    requiredForMarket: mint + pool + state + fees + marginLamports,
    summary: `rent: program data ${formatSol(programData)} (for ${maxLen} bytes), program ${formatSol(program)}, mint ${formatSol(mint)}, pool token account ${formatSol(pool)}, market state ${formatSol(state)}; the deploy buffer holds ${formatSol(buffer)} for a while and gets it back before the program data is paid for; fees about ${formatSol(fees)}; margin ${formatSol(marginLamports)}`,
  };
}

// Runs every invariant check against the chain and records one PASS, FAIL, or SKIP line each. Never throws on a bad
// deployment: a missing or malformed account is a FAIL line.
export async function verifyMarket({ connection, programId, commitment = 'confirmed', binary = null, deployer = null, multisig = null, currentAuthority = null, requireFinal = false, expected = {}, checks }) {
  const program = await readProgram(connection, programId, commitment);
  if (!program.exists) { checks.fail('program-executable', `no account exists at ${programId.toBase58()}`); return { program, market: null }; }
  if (!program.valid) { checks.fail('program-executable', `${programId.toBase58()} is not an executable upgradeable-loader program (owner ${program.owner}, executable ${program.executable})`); return { program, market: null }; }
  checks.pass('program-executable', `${programId.toBase58()} is executable and owned by the upgradeable loader`);
  if (!program.hasProgramData) checks.fail('program-data-account', `${program.programDataAddress} does not exist: the program was closed, or it never finished deploying`);
  else checks.add(program.programDataMatches ? 'PASS' : 'FAIL', 'program-data-account', `${program.programDataAddress}${program.programDataMatches ? ' is the ProgramData address derived from the program id' : ' does NOT match the address derived from the program id'}`);

  // Upgrade authority: print it and say what it is. When the operator names the deployer or a multisig, only those (or none) pass.
  const authority = program.authority;
  if (!program.hasProgramData) {
    checks.fail('upgrade-authority', 'the ProgramData account does not exist, so there is no upgrade authority to read');
    return { program, market: null };
  }
  // currentAuthority is the key a script is about to sign with (set-upgrade-authority). It is the one expected value then.
  const named = deployer || multisig || currentAuthority;
  let who = 'not compared; pass --deployer or --multisig to classify it';
  if (authority === null) who = 'none: the program is final and can never be upgraded';
  else if (deployer && authority === deployer) who = 'the deployer';
  else if (multisig && authority === multisig) who = 'the multisig address you named';
  else if (currentAuthority && authority === currentAuthority) who = 'the key you are signing with';
  else if (requireFinal) who = 'a live upgrade authority, so the program can still be changed';
  else if (named) who = 'NOT the deployer or multisig you named';
  const authorityOk = requireFinal ? authority === null : named ? authority === null || authority === deployer || authority === multisig || authority === currentAuthority : true;
  checks.add(authorityOk ? 'PASS' : 'FAIL', 'upgrade-authority', `${authority ?? 'none'} (${who})${!authorityOk && requireFinal ? '; --require-final needs none' : ''}`);

  const found = await readState(connection, programId, commitment);
  if (found.status !== 'initialized') {
    checks.fail('state-layout', found.status === 'missing' ? `the market state ${found.address.toBase58()} does not exist, so initialize has not run` : found.status === 'prefunded' ? `the market state ${found.address.toBase58()} holds only lamports, so initialize has not run` : `${found.address.toBase58()} is ${found.detail}`);
    return { program, market: null };
  }
  const state = found.state;
  checks.pass('state-layout', `${found.address.toBase58()} is owned by the program, ${STATE_SIZE} bytes, magic ${MAGIC}`);

  const roles = [state.creator, state.treasury, state.buybackAuthority];
  const distinct = new Set(roles).size === 3 && !roles.includes(PublicKey.default.toBase58());
  checks.add(distinct ? 'PASS' : 'FAIL', 'roles-distinct', `creator ${state.creator}, treasury ${state.treasury}, buyback authority ${state.buybackAuthority}`);
  const wanted = Object.entries({ creator: expected.creator, treasury: expected.treasury, buybackAuthority: expected.buybackAuthority, mint: expected.mint, pool: expected.pool }).filter(([, value]) => value);
  if (!wanted.length) checks.skip('roles-match-expected', 'no expected addresses given (pass --market, or --creator, --treasury, --buyback)');
  else {
    const wrong = wanted.filter(([key, value]) => state[key] !== value);
    checks.add(wrong.length ? 'FAIL' : 'PASS', 'roles-match-expected', wrong.length ? wrong.map(([key, value]) => `${key} on chain is ${state[key]}, expected ${value}`).join('; ') : `${wanted.map(([key]) => key).join(', ')} match`);
  }

  const mintInfo = await connection.getAccountInfo(new PublicKey(state.mint), commitment);
  const mint = mintInfo && mintInfo.owner.equals(TOKEN_PROGRAM_ID) ? parseMint(mintInfo.data) : null;
  if (!mint || !mint.initialized) checks.fail('mint-config', `the mint ${state.mint} is missing, not owned by the token program, or not initialized`);
  else {
    const problems = [];
    if (mint.decimals !== 6) problems.push(`decimals ${mint.decimals}, expected 6`);
    if (mint.mintAuthority !== null) problems.push(`mint authority ${mint.mintAuthority} is not revoked`);
    if (mint.freezeAuthority !== null) problems.push(`freeze authority ${mint.freezeAuthority} is set`);
    checks.add(problems.length ? 'FAIL' : 'PASS', 'mint-config', problems.length ? problems.join('; ') : `${state.mint}: 6 decimals, mint authority none, freeze authority none`);
    const expectedSupply = TOTAL_SUPPLY - state.burned;
    checks.add(mint.supply === expectedSupply ? 'PASS' : 'FAIL', 'supply', `${mint.supply} base units (${formatTokens(mint.supply)} tokens); the full supply is ${TOTAL_SUPPLY} and ${state.burned} has been burned`);
  }

  const poolInfo = await connection.getAccountInfo(new PublicKey(state.pool), commitment);
  const pool = poolInfo && poolInfo.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccount(poolInfo.data) : null;
  if (!pool) checks.fail('pool-account', `the pool ${state.pool} is missing or not a token account`);
  else {
    const problems = [];
    if (pool.mint !== state.mint) problems.push(`pool mint is ${pool.mint}`);
    if (pool.owner !== found.address.toBase58()) problems.push(`pool owner is ${pool.owner}, not the state PDA ${found.address.toBase58()}`);
    if (pool.delegate !== null || pool.delegatedAmount !== 0n) problems.push('pool has a delegate');
    if (pool.closeAuthority !== null) problems.push(`pool has a close authority ${pool.closeAuthority}`);
    if (pool.state !== 1) problems.push('pool is not in the initialized state');
    checks.add(problems.length ? 'FAIL' : 'PASS', 'pool-account', problems.length ? problems.join('; ') : `${state.pool} is owned by the state PDA, holds this mint, has no delegate and no close authority`);
    if (mint) {
      const noTrades = state.totalFees === 0n && state.realSol === 0n && state.burned === 0n;
      if (noTrades) checks.add(pool.amount === mint.supply ? 'PASS' : 'FAIL', 'pool-holds-supply', `no trades yet; the pool holds ${pool.amount} of ${mint.supply} base units`);
      else checks.add(pool.amount <= mint.supply ? 'PASS' : 'FAIL', 'pool-holds-supply', `trading has started; circulating supply ${mint.supply - pool.amount} base units (${formatTokens(mint.supply - pool.amount)} tokens), pool holds ${pool.amount}`);
    }
    // The curve starts with 73,000,000 virtual tokens on top of the real ones, and every buy, sell, and buyback moves the pool
    // and the virtual tokens by the same amount. So the pool must hold exactly virtual tokens minus that extra. Tokens sent to the
    // pool from outside make it hold more, which is harmless; holding less would mean the curve promises tokens the pool lacks.
    const curveTokens = state.virtualTokens - VIRTUAL_TOKEN_EXTRA;
    if (pool.amount === curveTokens) checks.pass('pool-covers-curve', `the pool holds exactly the ${pool.amount} base units the curve tracks`);
    else if (pool.amount > curveTokens) checks.pass('pool-covers-curve', `the pool holds ${pool.amount - curveTokens} base units more than the curve tracks (tokens sent to it from outside; harmless)`);
    else checks.fail('pool-covers-curve', `the pool holds ${curveTokens - pool.amount} base units LESS than the curve tracks (${pool.amount} against ${curveTokens})`);
  }

  const rent = BigInt(await connection.getMinimumBalanceForRentExemption(STATE_SIZE));
  const lamports = BigInt(found.info.lamports);
  const tracked = state.realSol + state.pot + state.reserve;
  const surplus = lamports - rent - tracked;
  checks.add(surplus >= 0n ? 'PASS' : 'FAIL', 'vault-solvent', `vault holds ${lamports} lamports; rent ${rent} + curve ${state.realSol} + fee pot ${state.pot} + buyback reserve ${state.reserve} = ${rent + tracked}; surplus ${surplus} (${formatSol(surplus < 0n ? 0n : surplus)} SOL of untracked deposits)`);

  if (!binary) {
    const image = program.binary ? onChainImage(program.binary) : null;
    checks.skip('binary-hash', image ? `no local binary given. The on-chain program image is ${image.length} bytes (${image.method}), sha256 ${image.sha256}. Compare it with sha256sum of your build, or pass --so` : 'no local binary given and the on-chain image could not be measured; pass --so');
  } else if (!program.binary || program.binary.length < binary.length) checks.fail('binary-hash', 'the on-chain program is shorter than the local binary');
  else {
    const head = sha256(program.binary.subarray(0, binary.length));
    const tailZero = program.binary.subarray(binary.length).every(byte => byte === 0);
    const same = head === binary.sha256;
    checks.add(same && tailZero ? 'PASS' : 'FAIL', 'binary-hash', same ? `on-chain program equals ${binary.file} (sha256 ${head})${tailZero ? '' : '; but bytes after the binary are not all zero'}` : `on-chain sha256 ${head} differs from local ${binary.sha256} (${binary.file})`);
  }
  return { program, market: { state, address: found.address, vault: found.info, mint, pool } };
}
