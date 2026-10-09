// Resolve pool metadata only. Discovery cannot grant fee custody or eligibility.
import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PROGRAMS, NATIVE_MINT, ZERO, extractEvents, decodeAccount } from './decode.mjs';

const tokenPrograms = new Set([TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()]);
const address = (value, label) => {
  try { return new PublicKey(value).toBase58(); } catch { throw new Error(`${label} is not a valid public key.`); }
};
const binary = (account, label) => {
  if (Buffer.isBuffer(account?.data) || account?.data instanceof Uint8Array) return Buffer.from(account.data);
  if (Array.isArray(account?.data) && account.data[1] === 'base64') return Buffer.from(account.data[0], 'base64');
  throw new Error(`${label} requires binary base64 account data.`);
};
function derivedPool(pool) {
  const index = Buffer.alloc(2); index.writeUInt16LE(pool.index);
  return PublicKey.findProgramAddressSync([Buffer.from('pool'), index, new PublicKey(pool.creator).toBuffer(),
    new PublicKey(pool.base_mint).toBuffer(), new PublicKey(pool.quote_mint).toBuffer()], new PublicKey(PROGRAMS.pumpAmm));
}
export function canonicalTargetPool(mintValue) {
  const mint = new PublicKey(mintValue);
  const authority = PublicKey.findProgramAddressSync([Buffer.from('pool-authority'), mint.toBuffer()], new PublicKey(PROGRAMS.pump))[0];
  return { address: derivedPool({ index: 0, creator: authority.toBase58(), base_mint: mint.toBase58(), quote_mint: NATIVE_MINT })[0].toBase58(), authority: authority.toBase58() };
}
function validatePool(poolAddress, input) {
  const pool = input?.data || input;
  if (!pool || !Number.isInteger(pool.index) || pool.index < 0 || pool.index > 65535
    || !Number.isInteger(pool.pool_bump) || pool.pool_bump < 0 || pool.pool_bump > 255) throw new Error(`Pool ${poolAddress} has an invalid index or bump.`);
  for (const field of ['creator', 'base_mint', 'quote_mint', 'lp_mint', 'pool_base_token_account', 'pool_quote_token_account']) address(pool[field], `Pool ${field}`);
  if (pool.base_mint === ZERO || pool.quote_mint === ZERO || pool.base_mint === pool.quote_mint) throw new Error(`Pool ${poolAddress} has invalid or identical mint fields.`);
  const [derived, bump] = derivedPool(pool);
  if (derived.toBase58() !== poolAddress || bump !== pool.pool_bump) throw new Error(`Pool ${poolAddress} does not match its PDA seeds or bump.`);
  if (typeof pool.lp_supply !== 'string' || !/^\d+$/.test(pool.lp_supply)) throw new Error(`Pool ${poolAddress} lacks an exact LP supply.`);
  return pool;
}
function mintMetadata(account, mint) {
  if (!account || account.executable || !tokenPrograms.has(address(account.owner, 'Mint owner'))) throw new Error(`Pool mint ${mint} is missing, executable, or has an unexpected owner.`);
  const data = binary(account, 'Pool mint');
  if (data.length < 82 || data[45] !== 1) throw new Error(`Pool mint ${mint} is uninitialized or truncated.`);
  return { address: mint, owner: address(account.owner, 'Mint owner'), decimals: data[44], supplyUnits: data.readBigUInt64LE(36).toString() };
}
async function getAccounts(rpc, addresses, minimumSlot, label) {
  const result = new Map(); let contextSlot = minimumSlot;
  for (let offset = 0; offset < addresses.length; offset += 100) {
    const batch = addresses.slice(offset, offset + 100);
    const response = await rpc.call('getMultipleAccounts', [batch, { encoding: 'base64', commitment: 'finalized', minContextSlot: minimumSlot }]);
    if (!Array.isArray(response?.value) || response.value.length !== batch.length || !Number.isSafeInteger(response.context?.slot)
      || response.context.slot < minimumSlot) throw new Error(`${label} RPC response is incomplete or older than the required finalized slot.`);
    contextSlot = Math.max(contextSlot, response.context.slot);
    batch.forEach((key, index) => result.set(key, response.value[index]));
  }
  return { accounts: result, contextSlot };
}

/**
 * Full pools map is for decoding mixed router transactions; only the inspected
 * canonical target SOL pool is eligible. Unrelated/noncanonical metadata never
 * becomes a fee route. A newly observed canonical pool absent from inspection
 * halts the batch until inspection catches up, including migration transactions.
 */
export async function resolveTransactionPools(rpc, input, market, { minContextSlot } = {}) {
  if (typeof rpc?.call !== 'function') throw new Error('Pool resolution requires a read-only RPC call interface.');
  const tx = input?.result || input;
  const mint = address(market?.mint, 'Target mint'), canonical = canonicalTargetPool(mint);
  if (market.poolAddress && market.poolAddress !== canonical.address) throw new Error('Market inspection contains a substituted canonical pool address.');
  const requiredSlot = Math.max(minContextSlot ?? 0, market.contextSlot ?? 0, tx?.slot ?? 0);
  if (!Number.isSafeInteger(requiredSlot) || requiredSlot < 0) throw new Error('Pool resolution requires a valid finalized context slot.');
  const events = extractEvents(tx, { strict: true });
  const poolAddresses = [...new Set(events.filter(event => event.programId === PROGRAMS.pumpAmm && event.data.pool).map(event => address(event.data.pool, 'Event pool')))];
  const inspected = market.pools instanceof Map ? Object.fromEntries(market.pools) : market.pools || {};
  const pools = {}, scopes = {}, mintAccounts = {};
  for (const [poolAddress, pool] of Object.entries(inspected)) pools[address(poolAddress, 'Inspected pool')] = validatePool(poolAddress, pool);
  const missing = poolAddresses.filter(poolAddress => !Object.hasOwn(pools, poolAddress));
  if (missing.length > 256) throw new Error('Transaction contains too many distinct PumpSwap pools.');
  let contextSlot = requiredSlot;
  if (missing.length) {
    const fetched = await getAccounts(rpc, missing, requiredSlot, 'PumpSwap pool'); contextSlot = fetched.contextSlot;
    for (const poolAddress of missing) {
      const account = fetched.accounts.get(poolAddress);
      if (!account || account.executable || address(account.owner, 'Pool owner') !== PROGRAMS.pumpAmm) throw new Error(`PumpSwap pool ${poolAddress} is missing, executable, or has an unexpected owner.`);
      pools[poolAddress] = validatePool(poolAddress, decodeAccount(PROGRAMS.pumpAmm, binary(account, 'PumpSwap pool'), { name: 'Pool' }).data);
    }
    const mintAddresses = [...new Set(missing.flatMap(poolAddress => [pools[poolAddress].base_mint, pools[poolAddress].quote_mint]))];
    const fetchedMints = await getAccounts(rpc, mintAddresses, contextSlot, 'Pool mint'); contextSlot = fetchedMints.contextSlot;
    for (const mintAddress of mintAddresses) mintAccounts[mintAddress] = mintMetadata(fetchedMints.accounts.get(mintAddress), mintAddress);
  }
  for (const [poolAddress, pool] of Object.entries(pools)) {
    const target = pool.base_mint === mint, isCanonical = poolAddress === canonical.address;
    if (isCanonical && (pool.index !== 0 || pool.creator !== canonical.authority || !target || pool.quote_mint !== NATIVE_MINT)) throw new Error('Canonical target pool metadata contradicts inspection scope.');
    const wasInspected = Object.hasOwn(inspected, poolAddress);
    if (poolAddresses.includes(poolAddress) && isCanonical && !wasInspected) {
      const error = new Error('A canonical target pool appeared after market inspection. Refresh fee-route discovery before counting its events.');
      error.code = 'PUMP_POOL_DISCOVERY_STALE'; error.poolAddress = poolAddress; throw error;
    }
    const eligible = isCanonical && target && wasInspected;
    scopes[poolAddress] = { address: poolAddress, baseMint: pool.base_mint, quoteMint: pool.quote_mint,
      targetMint: target, canonical: isCanonical, eligible, source: wasInspected ? 'market-inspection' : 'read-only-metadata',
      reason: eligible ? 'inspected-canonical-target-sol-pool' : target ? 'noncanonical-target-pool' : 'unrelated-mint-pool' };
  }
  return { pools, scopes, canonicalPoolAddress: canonical.address, contextSlot, mintAccounts,
    resolvedPoolAddresses: missing, eventPoolAddresses: poolAddresses,
    eligiblePoolAddresses: Object.keys(scopes).filter(key => scopes[key].eligible),
    unrelatedPoolAddresses: Object.keys(scopes).filter(key => !scopes[key].targetMint),
    noncanonicalTargetPoolAddresses: Object.keys(scopes).filter(key => scopes[key].targetMint && !scopes[key].canonical),
    observationOnly: true, eligibilitySource: 'market-inspection-only' };
}
