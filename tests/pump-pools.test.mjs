import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PROGRAMS, IDLS, NATIVE_MINT, ZERO, base58Decode, normalizeTrades } from '../pump/decode.mjs';
import { resolveTransactionPools, canonicalTargetPool } from '../pump/pools.mjs';

const key = seed => new PublicKey(crypto.createHash('sha256').update(seed).digest()).toBase58();
const MINT = key('target-mint'), OTHER = key('unrelated-mint'), OTHER_QUOTE = key('unrelated-quote'), USER = key('user');
function encodeValue(type, value) {
  if (type === 'pubkey') return base58Decode(value);
  if (type === 'bool') return Buffer.from([value ? 1 : 0]);
  if (type === 'string') { const data = Buffer.from(value); const size = Buffer.alloc(4); size.writeUInt32LE(data.length); return Buffer.concat([size, data]); }
  if (type?.vec) return Buffer.alloc(4);
  const integer = type.match(/^([ui])(8|16|32|64|128)$/); const size = Number(integer[2]) / 8;
  let n = BigInt(value); if (n < 0n) n += 1n << BigInt(size * 8);
  const result = Buffer.alloc(size); for (let i = 0; i < size; i++) { result[i] = Number(n & 255n); n >>= 8n; } return result;
}
function encode(program, kind, name, input = {}) {
  const idl = IDLS[program], definition = idl[kind].find(entry => entry.name === name), fields = idl.types.find(type => type.name === name).type.fields;
  const value = field => input[field.name] ?? (field.type === 'pubkey' ? ZERO : field.type === 'bool' ? false : field.type === 'string' ? '' : field.type?.vec ? [] : 0n);
  return Buffer.concat([Buffer.from(definition.discriminator), ...fields.map(field => encodeValue(field.type, value(field)))]);
}
function pool({ base = MINT, quote = NATIVE_MINT, index = 0, canonical = true } = {}) {
  const creator = canonical && base === MINT && quote === NATIVE_MINT && index === 0 ? canonicalTargetPool(MINT).authority : USER;
  const indexBytes = Buffer.alloc(2); indexBytes.writeUInt16LE(index);
  const [address, bump] = PublicKey.findProgramAddressSync([Buffer.from('pool'), indexBytes, new PublicKey(creator).toBuffer(),
    new PublicKey(base).toBuffer(), new PublicKey(quote).toBuffer()], new PublicKey(PROGRAMS.pumpAmm));
  const data = { pool_bump: bump, index, creator, base_mint: base, quote_mint: quote,
    lp_mint: key(`${address}-lp`), pool_base_token_account: key(`${address}-base-vault`), pool_quote_token_account: key(`${address}-quote-vault`),
    lp_supply: '18446744073709551615', coin_creator: key('creator'), is_mayhem_mode: false, is_cashback_coin: false,
    virtual_quote_reserves: (-(2n ** 80n)).toString(), creator_fee_bps: '30', can_edit_creator_fee: false, is_holder_reward: false };
  return { address: address.toBase58(), data,
    account: { owner: PROGRAMS.pumpAmm, executable: false, data: [encode(PROGRAMS.pumpAmm, 'accounts', 'Pool', data).toString('base64'), 'base64'] } };
}
function mintAccount(mint) {
  const data = Buffer.alloc(82); data.writeBigUInt64LE(18446744073709551615n, 36); data[44] = mint === NATIVE_MINT ? 9 : 6; data[45] = 1;
  return { owner: TOKEN_PROGRAM_ID.toBase58(), executable: false, data: [data.toString('base64'), 'base64'] };
}
function buy(poolAddress) {
  return { programId: PROGRAMS.pumpAmm, raw: encode(PROGRAMS.pumpAmm, 'events', 'BuyEvent', {
    pool: poolAddress, user: USER, timestamp: 1790936101n, base_amount_out: 1234000n,
    quote_amount_in: 60000000n, user_quote_amount_in: 60180000n, coin_creator_fee: 180000n,
  }) };
}
function curve() {
  return { programId: PROGRAMS.pump, raw: encode(PROGRAMS.pump, 'events', 'TradeEvent', {
    mint: MINT, user: USER, timestamp: 1790936101n, is_buy: true, sol_amount: 50000000n,
    token_amount: 1000000n, fee: 100000n, creator_fee: 150000n,
  }) };
}
function tx(events) {
  return { slot: 100, blockTime: 1790936101, transaction: { signatures: ['5'.repeat(88)], message: {
    accountKeys: [], instructions: events.map(event => ({ programId: event.programId, accounts: [] })),
  } }, meta: { err: null, innerInstructions: [], logMessages: events.flatMap(event => [
    `Program ${event.programId} invoke [1]`, `Program data: ${event.raw.toString('base64')}`, `Program ${event.programId} success`,
  ]) } };
}
function market(canonical) {
  return { mint: MINT, contextSlot: 95, poolAddress: canonicalTargetPool(MINT).address,
    pools: canonical ? { [canonical.address]: canonical.data } : {} };
}
function rpcFor(pools, overrides = {}, responseSlot) {
  const accounts = new Map();
  for (const item of pools) {
    accounts.set(item.address, item.account);
    accounts.set(item.data.base_mint, mintAccount(item.data.base_mint)); accounts.set(item.data.quote_mint, mintAccount(item.data.quote_mint));
  }
  for (const [key, value] of Object.entries(overrides)) accounts.set(key, value);
  const calls = [];
  return { calls, call: async (method, params) => {
    calls.push({ method, params }); assert.equal(method, 'getMultipleAccounts');
    assert.equal(params[1].commitment, 'finalized'); assert.equal(params[1].encoding, 'base64');
    return { context: { slot: responseSlot ?? params[1].minContextSlot + 1 }, value: params[0].map(address => accounts.get(address) ?? null) };
  } };
}

test('Mixed router events resolve unrelated non-SOL pools without extending eligible custody', async () => {
  const canonical = pool(), unrelated = pool({ base: OTHER, quote: OTHER_QUOTE, canonical: false });
  const input = tx([curve(), buy(canonical.address), buy(unrelated.address), buy(unrelated.address)]);
  const rpc = rpcFor([unrelated]); const resolved = await resolveTransactionPools(rpc, input, market(canonical));
  assert.equal(rpc.calls.length, 2); assert.deepEqual(rpc.calls[0].params[0], [unrelated.address]);
  assert.equal(rpc.calls[0].params[1].minContextSlot, 100); assert.equal(rpc.calls[1].params[1].minContextSlot, 101);
  assert.deepEqual(resolved.eligiblePoolAddresses, [canonical.address]); assert.deepEqual(resolved.unrelatedPoolAddresses, [unrelated.address]);
  assert.equal(resolved.scopes[unrelated.address].eligible, false); assert.equal(resolved.scopes[unrelated.address].source, 'read-only-metadata');
  assert.equal(resolved.pools[unrelated.address].lp_supply, '18446744073709551615');
  assert.equal(resolved.pools[unrelated.address].virtual_quote_reserves, (-(2n ** 80n)).toString());
  assert.equal(resolved.mintAccounts[OTHER].supplyUnits, '18446744073709551615');
  const trades = normalizeTrades(input, { mint: MINT, pools: resolved.pools, eligiblePools: resolved.eligiblePoolAddresses, strict: true });
  assert.equal(trades.length, 2); assert.deepEqual(trades.map(trade => trade.route), ['curve', 'amm']);
  assert.equal(trades[1].pool, canonical.address); assert.equal(trades[1].creatorFeeLamports, '180000');
});

test('Noncanonical target SOL and non-SOL pools are another venue: strict observation blocks, permissive decoding excludes them', async () => {
  const canonical = pool(), nonSOL = pool({ quote: OTHER_QUOTE, canonical: false }), alternateSOL = pool({ index: 1, canonical: false });
  const input = tx([buy(nonSOL.address), curve(), buy(alternateSOL.address), buy(canonical.address)]);
  const resolved = await resolveTransactionPools(rpcFor([nonSOL, alternateSOL]), input, market(canonical));
  assert.deepEqual(new Set(resolved.noncanonicalTargetPoolAddresses), new Set([nonSOL.address, alternateSOL.address]));
  assert.equal(resolved.scopes[nonSOL.address].reason, 'noncanonical-target-pool');
  // Silently dropping these trades would let a round close without seeing a buy on another venue.
  const eligiblePools = new Set(resolved.eligiblePoolAddresses);
  assert.throws(() => normalizeTrades(input, { mint: MINT, pools: resolved.pools, eligiblePools, strict: true }),
    error => error.code === 'UNRECOGNIZED_TARGET_VENUE' && /outside the observed canonical SOL pool/.test(error.message));
  const permissive = normalizeTrades(input, { mint: MINT, pools: resolved.pools, eligiblePools });
  assert.equal(permissive.length, 2); assert.equal(permissive[0].route, 'curve'); assert.equal(permissive[1].pool, canonical.address);
  assert.throws(() => normalizeTrades(input, { mint: MINT, pools: resolved.pools, strict: true }), /non-SOL/);
});

test('A new canonical pool absent from inspection blocks the migration race until discovery refreshes', async () => {
  const canonical = pool(), input = tx([buy(canonical.address)]);
  await assert.rejects(() => resolveTransactionPools(rpcFor([canonical]), input, market()), error => error.code === 'PUMP_POOL_DISCOVERY_STALE' && error.poolAddress === canonical.address);
  const rpc = rpcFor([]); const refreshed = await resolveTransactionPools(rpc, input, market(canonical));
  assert.equal(rpc.calls.length, 0); assert.deepEqual(refreshed.eligiblePoolAddresses, [canonical.address]);
});

test('Missing, wrong-owner, executable, malformed-discriminator and substituted pool PDAs halt', async () => {
  const unknown = pool({ base: OTHER, canonical: false }), input = tx([buy(unknown.address)]);
  const changedData = structuredClone(unknown.account); changedData.data = [encode(PROGRAMS.pumpAmm, 'accounts', 'Pool', { ...unknown.data, index: 99 }).toString('base64'), 'base64'];
  for (const bad of [null, { ...unknown.account, owner: ZERO }, { ...unknown.account, executable: true },
    { ...unknown.account, data: [Buffer.alloc(300).toString('base64'), 'base64'] }, changedData]) {
    await assert.rejects(() => resolveTransactionPools(rpcFor([unknown], { [unknown.address]: bad }), input, market()), /missing|unexpected owner|executable|discriminator|PDA/);
  }
});

test('Invalid mint ownership or initialization and stale/incomplete account responses halt', async () => {
  const unknown = pool({ base: OTHER, canonical: false }), input = tx([buy(unknown.address)]);
  const truncated = { ...mintAccount(OTHER), data: [Buffer.alloc(10).toString('base64'), 'base64'] };
  const uninitialized = mintAccount(OTHER); const bytes = Buffer.from(uninitialized.data[0], 'base64'); bytes[45] = 0; uninitialized.data[0] = bytes.toString('base64');
  for (const bad of [null, { ...mintAccount(OTHER), owner: ZERO }, { ...mintAccount(OTHER), executable: true }, truncated, uninitialized]) {
    await assert.rejects(() => resolveTransactionPools(rpcFor([unknown], { [OTHER]: bad }), input, market()), /Pool mint/);
  }
  await assert.rejects(() => resolveTransactionPools(rpcFor([unknown], {}, 99), input, market()), /older/);
  await assert.rejects(() => resolveTransactionPools({ call: async () => ({ context: { slot: 101 }, value: [] }) }, input, market()), /incomplete/);
  await assert.rejects(() => resolveTransactionPools({ call: async () => { throw new Error('RPC unavailable'); } }, input, market()), /RPC unavailable/);
});

test('Curve-only transactions need no pool RPC and scope cannot substitute canonical addresses', async () => {
  const rpc = rpcFor([]); const result = await resolveTransactionPools(rpc, tx([curve()]), market());
  assert.equal(rpc.calls.length, 0); assert.deepEqual(result.pools, {}); assert.deepEqual(result.eligiblePoolAddresses, []);
  const trades = normalizeTrades(tx([curve()]), { mint: MINT, pools: result.pools, eligiblePools: [], strict: true });
  assert.equal(trades.length, 1); assert.equal(trades[0].route, 'curve');
  await assert.rejects(() => resolveTransactionPools(rpc, tx([]), { ...market(), poolAddress: USER }), /substituted canonical/);
});
