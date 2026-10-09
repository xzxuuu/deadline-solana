import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PublicKey, Keypair, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PROGRAMS, NATIVE_MINT, IDLS } from '../pump/decode.mjs';
import { deriveMarketAddresses, inspectFeeRoute, buildFeeCollectionInstructions, feeCollectionBlueprint, unrecognizedTargetVenue } from '../pump/fees.mjs';

const mint = 'ones1kqJL4mDsqExzaVYSgRZK1zAxNFQ8teuFkXAjW6';
const creator = new PublicKey(new Uint8Array(32).fill(8)).toBase58();
const treasury = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
const payer = new PublicKey(new Uint8Array(32).fill(7));
const native = new PublicKey(NATIVE_MINT), token = TOKEN_PROGRAM_ID.toBase58(), system = SystemProgram.programId.toBase58();
const derive = (program, seed, owner) => PublicKey.findProgramAddressSync([Buffer.from(seed), new PublicKey(owner).toBuffer()], new PublicKey(program))[0].toBase58();
const nativeAta = owner => getAssociatedTokenAddressSync(native, new PublicKey(owner), true, TOKEN_PROGRAM_ID).toBase58();
const account = (owner, data = Buffer.alloc(0), lamports = 1, executable = false) => ({ owner, data: [data.toString('base64'), 'base64'], lamports, executable });
const putPk = (d, offset, value) => new PublicKey(value).toBuffer().copy(d, offset);
const discriminator = (program, name) => Buffer.from(IDLS[program].accounts.find(a => a.name === name).discriminator);
function curveData(owner, { complete = false, quote = system, holder = false } = {}) {
  const d = Buffer.alloc(151); discriminator(PROGRAMS.pump, 'BondingCurve').copy(d);
  [1073000000000000n, 30000000000n, 793100000000000n, 0n, 1000000000000000n].forEach((n, i) => d.writeBigUInt64LE(n, 8 + i * 8));
  d[48] = complete ? 1 : 0; putPk(d, 49, owner); putPk(d, 83, quote); d[124] = holder ? 1 : 0; return d;
}
function shareData(shares, { revoked = true, active = true } = {}) {
  const d = Buffer.alloc(1024); discriminator(PROGRAMS.pumpFees, 'SharingConfig').copy(d);
  d[8] = 255; d[9] = 2; d[10] = active ? 1 : 0; putPk(d, 11, mint); putPk(d, 43, creator); d[75] = revoked ? 1 : 0; d.writeUInt32LE(shares.length, 76);
  shares.forEach((share, i) => { putPk(d, 80 + i * 34, share.address); d.writeUInt16LE(share.bps, 112 + i * 34); }); return d;
}
function poolData(owner, { holder = false } = {}) {
  const keys = deriveMarketAddresses(mint), d = Buffer.alloc(271); discriminator(PROGRAMS.pumpAmm, 'Pool').copy(d);
  d[8] = 255; d.writeUInt16LE(0, 9); putPk(d, 11, keys.poolAuthority); putPk(d, 43, mint); putPk(d, 75, NATIVE_MINT);
  [107, 139, 171].forEach(offset => putPk(d, offset, payer.toBase58())); d.writeBigUInt64LE(123n, 203); putPk(d, 211, owner); d[270] = holder ? 1 : 0; return d;
}
function nativeToken(owner, amount) {
  const d = Buffer.alloc(165); putPk(d, 0, NATIVE_MINT); putPk(d, 32, owner); d.writeBigUInt64LE(BigInt(amount), 64); d[108] = 1;
  d.writeUInt32LE(1, 109); d.writeBigUInt64LE(10000n, 113); return account(token, d, 10000 + Number(amount));
}
function fixture({ shared = true, graduated = false, shares = [{ address: treasury, bps: 10000 }], revoked = true,
  quote = system, holder = false, ammAmount = 0, existingDestination = false, complete = graduated } = {}) {
  const keys = deriveMarketAddresses(mint), recipient = shared ? keys.sharingConfig : creator;
  const vault = derive(PROGRAMS.pump, 'creator-vault', recipient), authority = derive(PROGRAMS.pumpAmm, 'creator_vault', recipient);
  const map = new Map(); const m = Buffer.alloc(82); m.writeBigUInt64LE(1000000000000000n, 36); m[44] = 6; m[45] = 1;
  map.set(mint, account(TOKEN_2022_PROGRAM_ID.toBase58(), m));
  map.set(keys.bondingCurve, account(PROGRAMS.pump, curveData(recipient, { complete, quote, holder })));
  if (shared) map.set(keys.sharingConfig, account(PROGRAMS.pumpFees, shareData(shares, { revoked })));
  if (graduated) map.set(keys.canonicalPool, account(PROGRAMS.pumpAmm, poolData(recipient)));
  for (const program of Object.values(PROGRAMS)) map.set(program, account('BPFLoaderUpgradeab1e11111111111111111111111', Buffer.alloc(0), 1, true));
  map.set(recipient, map.get(recipient) || account(system)); map.set(vault, account(system, Buffer.alloc(0), 1112233));
  if (ammAmount) map.set(nativeAta(authority), nativeToken(authority, ammAmount));
  if (existingDestination) map.set(nativeAta(recipient), nativeToken(recipient, 25));
  const calls = []; let reads = 0;
  const rpc = { call: async (method, params) => { calls.push({ method, params });
    if (method === 'getMultipleAccounts') return { context: { slot: 123 + reads++ }, value: params[0].map(k => map.get(k) || null) };
    if (method === 'getMinimumBalanceForRentExemption') return 112233;
    throw new Error(`Unexpected RPC method: ${method}`);
  } };
  return { rpc, map, keys, vault, authority, recipient, calls };
}
const names = instructions => instructions.map(ix => {
  if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) return 'create_associated_token_account_idempotent';
  return IDLS[ix.programId.toBase58()].instructions.find(i => Buffer.from(i.discriminator).equals(ix.data.subarray(0, 8)))?.name;
});

test('canonical PDA seeds match live original-mint discovery', () => {
  const keys = deriveMarketAddresses(mint);
  assert.equal(keys.bondingCurve, '6P6Vsm9doZU6svHYVLR5FDrFu2w5rkEwDXbARg3h1CGe');
  assert.equal(keys.sharingConfig, 'BqJFg5SQ9KrCMAo7K1TL4HZYpdqqE2SFBBfizNUkwixD');
  assert.equal(keys.poolAuthority, 'HMK1YRHaJPxu35wTUE7u3X62nkQb71XLVn14KneVnHTJ');
  assert.equal(keys.canonicalPool, 'ECfnuxM11R8Z34BtUFBpSqHySZ94845ybpxB1aiYHej5');
});

test('shared native fee inspection uses current RPC rent, preserves exact units, and does not verify funding', async () => {
  const f = fixture(), market = await inspectFeeRoute(f.rpc, mint);
  assert.equal(market.route.kind, 'shared'); assert.equal(market.route.adminRevoked, true);
  assert.equal(market.vaults.curve.rentExemptLamports, '112233'); assert.equal(market.vaults.curve.excessLamports, '1000000');
  assert.equal(market.vaults.amm.amountUnits, '0'); assert.equal(market.pool, null);
  assert.equal(market.quoteMint, NATIVE_MINT); assert.equal(market.mintOwner, TOKEN_2022_PROGRAM_ID.toBase58());
  assert.equal(market.fundingVerified, false); assert.equal(market.observationOnly, true);
  assert.deepEqual(market.coverageAddresses, [f.keys.bondingCurve, f.keys.canonicalPool, f.keys.mint]);
  assert.equal(market.contextSlot, 123); assert.equal(market.vaultContextSlot, 124);
  assert.ok(f.calls.filter(c => c.method === 'getMultipleAccounts').every(c => c.params[1].commitment === 'finalized'));
  assert.equal(f.calls[1].params[1].minContextSlot, 123);
});

test('completed curve without a migrated pool is represented as migration pending', async () => {
  const market = await inspectFeeRoute(fixture({ complete: true }).rpc, mint);
  assert.equal(market.complete, true); assert.equal(market.stage, 'migration-pending'); assert.equal(market.pool, null);
});

test('shared collection uses pinned account order, discriminator, recipient list, and sweep before distribution', async () => {
  const f = fixture({ graduated: true, ammAmount: 777777, shares: [{ address: treasury, bps: 8000 }, { address: creator, bps: 2000 }] });
  const market = await inspectFeeRoute(f.rpc, mint), instructions = buildFeeCollectionInstructions(market, { payer });
  assert.deepEqual(names(instructions), ['transfer_creator_fees_to_pump_v2', 'distribute_creator_fees_v2']);
  assert.equal(instructions[0].keys[0].pubkey.toBase58(), payer.toBase58()); assert.equal(instructions[0].keys[0].isSigner, true);
  assert.equal(instructions[0].keys[5].pubkey.toBase58(), f.keys.sharingConfig);
  assert.equal(instructions[0].keys[6].pubkey.toBase58(), f.authority); assert.equal(instructions[0].keys[8].pubkey.toBase58(), f.vault);
  assert.deepEqual([...instructions[0].data], [1, 33, 78, 185, 33, 67, 44, 92]);
  const distribute = instructions[1]; assert.deepEqual([...distribute.data], [255, 203, 19, 79, 244, 68, 8, 159, 1]);
  assert.equal(distribute.keys[3].pubkey.toBase58(), f.keys.sharingConfig); assert.equal(distribute.keys[4].pubkey.toBase58(), f.vault);
  assert.deepEqual(distribute.keys.slice(12).map(k => k.pubkey.toBase58()), [treasury, creator]);
  assert.ok(distribute.keys.slice(12).every(k => k.isWritable && !k.isSigner));
  assert.equal(market.pools[f.keys.canonicalPool].coin_creator, f.keys.sharingConfig);
  assert.equal(market.vaults.amm.amountUnits, '777777');
});

test('direct AMM collection creates only a missing destination ATA and retains wrapped SOL', async () => {
  const f = fixture({ shared: false, graduated: true, ammAmount: 777777 });
  const market = await inspectFeeRoute(f.rpc, mint), instructions = buildFeeCollectionInstructions(market, { payer });
  assert.deepEqual(names(instructions), ['create_associated_token_account_idempotent', 'collect_coin_creator_fee', 'collect_creator_fee_v2']);
  const collect = instructions[1]; assert.deepEqual([...collect.data], [160, 57, 89, 42, 181, 139, 43, 66]);
  assert.equal(collect.keys[2].pubkey.toBase58(), creator); assert.equal(collect.keys[3].pubkey.toBase58(), f.authority);
  assert.equal(collect.keys[4].pubkey.toBase58(), nativeAta(f.authority)); assert.equal(collect.keys[5].pubkey.toBase58(), nativeAta(creator));
  assert.deepEqual([...instructions[2].data], [207, 17, 138, 242, 4, 34, 19, 56]);
  assert.equal(instructions[2].keys[0].pubkey.toBase58(), creator);
  assert.match(feeCollectionBlueprint(market).note, /never closes.*ATA/);
  assert.equal(feeCollectionBlueprint(market).signingEnabled, false);
  assert.throws(() => buildFeeCollectionInstructions(market), /payer public key/);
  const existing = await inspectFeeRoute(fixture({ shared: false, graduated: true, ammAmount: 5, existingDestination: true }).rpc, mint);
  assert.deepEqual(names(buildFeeCollectionInstructions(existing, { payer })), ['collect_coin_creator_fee', 'collect_creator_fee_v2']);
});

test('wrong owners, executable state, or non-executable program accounts cannot produce a trusted route', async () => {
  for (const [which, mutation] of [['curve', info => { info.owner = system; }], ['curve', info => { info.executable = true; }], ['pump', info => { info.executable = false; }], ['mint', info => { info.owner = system; }]]) {
    const f = fixture(), key = which === 'curve' ? f.keys.bondingCurve : which === 'pump' ? PROGRAMS.pump : mint;
    mutation(f.map.get(key)); await assert.rejects(() => inspectFeeRoute(f.rpc, mint), /owner|executable|Mint/);
  }
  const badVault = fixture(); badVault.map.get(badVault.vault).owner = PROGRAMS.pump;
  await assert.rejects(() => inspectFeeRoute(badVault.rpc, mint), /native creator vault.*owner/);
});

test('inactive, malformed, duplicate, and mixed shared routes are rejected', async () => {
  for (const shares of [[{ address: treasury, bps: 9999 }], [{ address: treasury, bps: 5000 }, { address: treasury, bps: 5000 }]]) {
    await assert.rejects(() => inspectFeeRoute(fixture({ shares }).rpc, mint), /sum|unique/);
  }
  const inactive = fixture(); inactive.map.set(inactive.keys.sharingConfig, account(PROGRAMS.pumpFees, shareData([{ address: treasury, bps: 10000 }], { active: false })));
  await assert.rejects(() => inspectFeeRoute(inactive.rpc, mint), /inactive/);
  const mixed = fixture({ graduated: true }); mixed.map.set(mixed.keys.canonicalPool, account(PROGRAMS.pumpAmm, poolData(creator)));
  await assert.rejects(() => inspectFeeRoute(mixed.rpc, mint), /Mixed creator/);
  const mutable = await inspectFeeRoute(fixture({ revoked: false }).rpc, mint);
  await assert.doesNotReject(async () => feeCollectionBlueprint(mutable));
  assert.throws(() => buildFeeCollectionInstructions(mutable, { payer }), /mutable/);
});

test('unsupported reward modes and quote assets fail explicitly', async () => {
  await assert.rejects(() => inspectFeeRoute(fixture({ quote: creator }).rpc, mint), /non-SOL/);
  await assert.rejects(() => inspectFeeRoute(fixture({ holder: true }).rpc, mint), /Holder rewards/);
});

test('native token backing and substituted construction addresses are rejected', async () => {
  const f = fixture({ graduated: true, ammAmount: 777777 }), tokenInfo = f.map.get(nativeAta(f.authority)); tokenInfo.lamports = 777;
  await assert.rejects(() => inspectFeeRoute(f.rpc, mint), /backing/);
  const market = await inspectFeeRoute(fixture().rpc, mint);
  market.vaults.curve.address = treasury;
  assert.throws(() => buildFeeCollectionInstructions(market, { payer }), /substituted/);
});

test('unsynchronized SOL is exposed separately and unsafe RPC balances are rejected', async () => {
  const f = fixture({ graduated: true, ammAmount: 777777 });
  f.map.get(nativeAta(f.authority)).lamports += 123;
  const market = await inspectFeeRoute(f.rpc, mint);
  assert.equal(market.vaults.amm.amountUnits, '777777'); assert.equal(market.vaults.amm.unsyncedLamports, '123');
  const unsafe = fixture(); unsafe.map.get(unsafe.vault).lamports = Number.MAX_SAFE_INTEGER + 1;
  await assert.rejects(() => inspectFeeRoute(unsafe.rpc, mint), /safe RPC integer precision/);
});

test('instruction construction cannot substitute the decoded curve creator', async () => {
  const market = await inspectFeeRoute(fixture({ shared: false }).rpc, mint);
  market.curve.creator = treasury;
  assert.throws(() => buildFeeCollectionInstructions(market, { payer }), /snapshot creator/);
});

test('target-mint balance movement is attributable only to recognized accounts', () => {
  const keys = deriveMarketAddresses(mint);
  const wallet = Keypair.fromSeed(createHash('sha256').update('observer-wallet').digest()).publicKey.toBase58();
  const otherWallet = Keypair.fromSeed(createHash('sha256').update('observer-other').digest()).publicKey.toBase58();
  const venue = PublicKey.findProgramAddressSync([Buffer.from('venue')], new PublicKey(PROGRAMS.pumpAmm))[0].toBase58();
  const entry = (accountIndex, owner, amount, token = mint) => ({ accountIndex, mint: token, owner, programId: TOKEN_2022_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const movement = (pre, post) => ({ meta: { preTokenBalances: pre.map(([i, o, a]) => entry(i, o, a)), postTokenBalances: post.map(([i, o, a]) => entry(i, o, a)) } });
  // Recognized: bonding curve, Pump pool authority, canonical pool, and on-curve wallets.
  assert.equal(unrecognizedTargetVenue(movement([[3, keys.bondingCurve, 900], [13, wallet, 0]], [[3, keys.bondingCurve, 800], [13, wallet, 100]]), mint), null);
  // A program-derived decoded trade user is never exempt. It is a PDA, not a wallet.
  const programDerivedTrader = unrecognizedTargetVenue(movement([[3, keys.bondingCurve, 900], [13, venue, 0]], [[3, keys.bondingCurve, 800], [13, venue, 100]]), mint, [venue]);
  assert.equal(programDerivedTrader.code, 'UNRECOGNIZED_TARGET_VENUE'); assert.match(programDerivedTrader.message, /never exempt as a trader/);
  assert.equal(unrecognizedTargetVenue(movement([[20, wallet, 500], [21, otherWallet, 0]], [[20, wallet, 200], [21, otherWallet, 300]]), mint), null, 'Wallet-to-wallet transfers are not a venue.');
  assert.equal(unrecognizedTargetVenue(movement([], [[40, keys.poolAuthority, 7], [41, keys.canonicalPool, 9]]), mint), null);
  assert.equal(unrecognizedTargetVenue(movement([[30, venue, 5]], [[30, venue, 5]]), mint), null, 'Unchanged balances move nothing.');
  const otherMint = 'So11111111111111111111111111111111111111112';
  assert.equal(unrecognizedTargetVenue({ meta: { preTokenBalances: [entry(31, venue, 5, otherMint)], postTokenBalances: [entry(31, venue, 9, otherMint)] } }, mint), null, 'Other mints are out of scope.');
  // Unrecognized: a program-controlled token account changes, including a balance that disappears.
  const added = unrecognizedTargetVenue(movement([], [[50, venue, 7]]), mint);
  assert.equal(added.code, 'UNRECOGNIZED_TARGET_VENUE'); assert.equal(added.owner, venue);
  const removed = unrecognizedTargetVenue(movement([[51, venue, 10]], []), mint);
  assert.equal(removed.code, 'UNRECOGNIZED_TARGET_VENUE');
  // Metadata that cannot exclude target movement blocks rather than passing silently.
  assert.equal(unrecognizedTargetVenue({ meta: {} }, mint).code, 'UNVERIFIED_TARGET_BALANCES');
  assert.equal(unrecognizedTargetVenue({ meta: { preTokenBalances: [{ accountIndex: 1, mint, owner: wallet, uiTokenAmount: { amount: '1.5' } }], postTokenBalances: [] } }, mint).code, 'UNVERIFIED_TARGET_BALANCES');
});

test('an owner reassignment blocks even when the balance is unchanged', () => {
  const keys = deriveMarketAddresses(mint);
  const wallet = Keypair.fromSeed(createHash('sha256').update('observer-wallet').digest()).publicKey.toBase58();
  const venue = PublicKey.findProgramAddressSync([Buffer.from('venue')], new PublicKey(PROGRAMS.pumpAmm))[0].toBase58();
  const entry = (accountIndex, owner, amount) => ({ accountIndex, mint, owner, programId: TOKEN_2022_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const movement = (pre, post) => ({ meta: { preTokenBalances: pre.map(([i, o, a]) => entry(i, o, a)), postTokenBalances: post.map(([i, o, a]) => entry(i, o, a)) } });
  // A program-controlled vault reassigned to a wallet while moving 1,000 units is the transfer the owner check must catch.
  const reassigned = unrecognizedTargetVenue(movement([[60, venue, 1000]], [[60, wallet, 0]]), mint);
  assert.equal(reassigned.code, 'UNRECOGNIZED_TARGET_VENUE'); assert.match(reassigned.message, /changed owner from/);
  assert.equal(reassigned.owner, venue, 'The pre-transaction owner is the one named.');
  // A reassignment with no balance change is still a control change, in either direction.
  assert.equal(unrecognizedTargetVenue(movement([[61, wallet, 5]], [[61, venue, 5]]), mint).code, 'UNRECOGNIZED_TARGET_VENUE');
  assert.equal(unrecognizedTargetVenue(movement([[62, wallet, 5]], [[62, keys.bondingCurve, 5]]), mint).code, 'UNRECOGNIZED_TARGET_VENUE');
  // A wallet that keeps its account owner is an ordinary transfer.
  assert.equal(unrecognizedTargetVenue(movement([[63, wallet, 5]], [[63, wallet, 5]]), mint), null);
});

test('a program-derived trade user is never exempt, while an on-curve trader is attributable', () => {
  const wallet = Keypair.fromSeed(createHash('sha256').update('observer-wallet').digest()).publicKey.toBase58();
  const venue = PublicKey.findProgramAddressSync([Buffer.from('venue')], new PublicKey(PROGRAMS.pumpAmm))[0].toBase58();
  const entry = (accountIndex, owner, amount) => ({ accountIndex, mint, owner, programId: TOKEN_2022_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const movement = (pre, post) => ({ meta: { preTokenBalances: pre.map(([i, o, a]) => entry(i, o, a)), postTokenBalances: post.map(([i, o, a]) => entry(i, o, a)) } });
  const pdaTrader = unrecognizedTargetVenue(movement([[70, venue, 900]], [[70, venue, 800]]), mint, [venue]);
  assert.equal(pdaTrader.code, 'UNRECOGNIZED_TARGET_VENUE'); assert.equal(pdaTrader.owner, venue);
  assert.match(pdaTrader.message, /never exempt as a trader/);
  assert.equal(unrecognizedTargetVenue(movement([[71, wallet, 900]], [[71, wallet, 800]]), mint, [wallet]), null);
});

test('unknown program-controlled and malformed token account owners block the venue guard', () => {
  const wallet = Keypair.fromSeed(createHash('sha256').update('observer-wallet').digest()).publicKey.toBase58();
  const entry = (accountIndex, owner, amount) => ({ accountIndex, mint, owner, programId: TOKEN_2022_PROGRAM_ID.toBase58(), uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const movement = (pre, post) => ({ meta: { preTokenBalances: pre.map(([i, o, a]) => entry(i, o, a)), postTokenBalances: post.map(([i, o, a]) => entry(i, o, a)) } });
  // A program-derived address that no observed venue recognizes, under an unrelated program.
  const unknownProgramAccount = PublicKey.findProgramAddressSync([Buffer.from('unknown-venue')], new PublicKey(PROGRAMS.pump))[0].toBase58();
  assert.equal(unrecognizedTargetVenue(movement([[80, unknownProgramAccount, 10]], [[80, unknownProgramAccount, 4]]), mint).code, 'UNRECOGNIZED_TARGET_VENUE');
  // An off-curve address with no program derivation is still not a wallet, so it blocks.
  let offCurve = null;
  for (let fill = 1; fill < 256 && !offCurve; fill++) { const bytes = Buffer.alloc(32, fill); if (!PublicKey.isOnCurve(bytes)) offCurve = new PublicKey(bytes).toBase58(); }
  assert.ok(offCurve, 'A fixed off-curve test address exists.');
  assert.equal(unrecognizedTargetVenue(movement([[81, offCurve, 10]], [[81, offCurve, 4]]), mint).code, 'UNRECOGNIZED_TARGET_VENUE');
  // An owner that is not a public key cannot be proven to be a wallet.
  assert.equal(unrecognizedTargetVenue(movement([[82, 'not-a-public-key', 10]], [[82, 'not-a-public-key', 4]]), mint).code, 'UNRECOGNIZED_TARGET_VENUE');
  // A missing owner is treated the same way: unknown, so blocked.
  const missingOwner = { meta: { preTokenBalances: [{ accountIndex: 83, mint, uiTokenAmount: { amount: '10' } }], postTokenBalances: [{ accountIndex: 83, mint, uiTokenAmount: { amount: '4' } }] } };
  assert.equal(unrecognizedTargetVenue(missingOwner, mint).code, 'UNRECOGNIZED_TARGET_VENUE');
  // The same unknown owner on a wallet transfer is still attributable only when the owner is a wallet.
  assert.equal(unrecognizedTargetVenue(movement([[84, wallet, 10]], [[84, wallet, 4]]), mint), null);
});
