// Read-only account discovery and unsigned creator-fee instruction construction.
// This module never loads keys, signs, simulates writes, or broadcasts transactions.
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { PROGRAMS, NATIVE_MINT, ZERO, IDLS, IDL_MANIFEST, decodeAccount, eventAuthority } from './decode.mjs';

const pub = value => new PublicKey(value);
const address = value => pub(value).toBase58();
const pda = (program, ...seeds) => PublicKey.findProgramAddressSync(seeds, pub(program))[0].toBase58();
const ata = owner => getAssociatedTokenAddressSync(pub(NATIVE_MINT), pub(owner), true, TOKEN_PROGRAM_ID).toBase58();
const tokenProgram = TOKEN_PROGRAM_ID.toBase58();
const systemProgram = SystemProgram.programId.toBase58();
const associatedProgram = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58();
const raw = account => {
  if (!account?.data) throw new Error('Missing binary account data.');
  if (Buffer.isBuffer(account.data) || account.data instanceof Uint8Array) return Buffer.from(account.data);
  if (Array.isArray(account.data) && account.data[1] === 'base64') return Buffer.from(account.data[0], 'base64');
  throw new Error('Account discovery requires base64 binary RPC account data.');
};
const exact = (value, label) => {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) throw new Error(`${label} exceeds safe RPC integer precision.`);
  const text = String(value);
  if (!/^\d+$/.test(text)) throw new Error(`Invalid ${label}.`);
  return BigInt(text);
};
function owned(account, owner, label, required = true) {
  if (!account) { if (required) throw new Error(`${label} account is missing.`); return; }
  if (account.owner !== owner || account.executable) throw new Error(`${label} has an unexpected owner or is executable.`);
}
function validateShares(config, mint) {
  if (config.mint !== mint || config.status?.variant !== 'Active') throw new Error('Fee sharing configuration is inactive or belongs to another mint.');
  if (!Array.isArray(config.shareholders) || !config.shareholders.length || config.shareholders.length > 10) throw new Error('Invalid fee shareholder list.');
  const seen = new Set(); let total = 0;
  const shares = config.shareholders.map(share => {
    const receiver = address(share.address), bps = Number(share.share_bps ?? share.bps);
    if (!Number.isInteger(bps) || bps <= 0 || bps > 10000 || seen.has(receiver)) throw new Error('Fee shareholders must be unique and have positive basis points.');
    seen.add(receiver); total += bps; return { address: receiver, share_bps: bps, bps };
  });
  if (total !== 10000) throw new Error('Fee shareholder basis points must sum to 10000.');
  return shares;
}

export function deriveMarketAddresses(mintValue) {
  const mint = address(mintValue), bytes = pub(mint).toBuffer();
  const bondingCurve = pda(PROGRAMS.pump, Buffer.from('bonding-curve'), bytes);
  const sharingConfig = pda(PROGRAMS.pumpFees, Buffer.from('sharing-config'), bytes);
  const poolAuthority = pda(PROGRAMS.pump, Buffer.from('pool-authority'), bytes);
  const canonicalPool = pda(PROGRAMS.pumpAmm, Buffer.from('pool'), Buffer.from([0, 0]), pub(poolAuthority).toBuffer(), bytes, pub(NATIVE_MINT).toBuffer());
  return { mint, bondingCurve, sharingConfig, poolAuthority, canonicalPool, quoteMint: NATIVE_MINT,
    pumpEventAuthority: eventAuthority(PROGRAMS.pump), ammEventAuthority: eventAuthority(PROGRAMS.pumpAmm),
    feesEventAuthority: eventAuthority(PROGRAMS.pumpFees) };
}

function decodeNativeAta(account, owner, label) {
  if (!account) return { exists: false, amountUnits: '0', lamports: '0' };
  owned(account, tokenProgram, label);
  const d = raw(account);
  if (d.length !== 165 || pub(d.subarray(0, 32)).toBase58() !== NATIVE_MINT || pub(d.subarray(32, 64)).toBase58() !== owner
    || d[108] !== 1 || d.readUInt32LE(109) !== 1) throw new Error(`${label} is not an initialized native SOL token account for the expected authority.`);
  const amount = d.readBigUInt64LE(64), nativeReserve = d.readBigUInt64LE(113), lamports = exact(account.lamports, `${label} lamports`);
  if (lamports < nativeReserve + amount) throw new Error(`${label} native token balance exceeds its lamport backing.`);
  return { exists: true, amountUnits: amount.toString(), lamports: lamports.toString(), nativeReserveLamports: nativeReserve.toString(),
    unsyncedLamports: (lamports - nativeReserve - amount).toString() };
}

export async function inspectFeeRoute(rpc, mintValue) {
  if (typeof rpc?.call !== 'function') throw new Error('Fee inspection requires a read-only RPC call interface.');
  const keys = deriveMarketAddresses(mintValue);
  const firstAddresses = [keys.mint, keys.bondingCurve, keys.sharingConfig, keys.canonicalPool, PROGRAMS.pump, PROGRAMS.pumpAmm, PROGRAMS.pumpFees];
  const first = await rpc.call('getMultipleAccounts', [firstAddresses, { encoding: 'base64', commitment: 'finalized' }]);
  if (!Array.isArray(first?.value) || first.value.length !== firstAddresses.length || !Number.isSafeInteger(first.context?.slot)) throw new Error('Invalid finalized account discovery response.');
  const [mintInfo, curveInfo, sharingInfo, poolInfo] = first.value;
  for (let i = 4; i < 7; i++) if (first.value[i]?.executable !== true) throw new Error('Expected Pump program account is not executable.');
  if (!mintInfo || ![tokenProgram, TOKEN_2022_PROGRAM_ID.toBase58()].includes(mintInfo.owner) || mintInfo.executable) throw new Error('Mint must belong to SPL Token or Token-2022 and must not be executable.');
  const mintData = raw(mintInfo);
  if (mintData.length < 82 || mintData[45] !== 1) throw new Error('Mint is missing or uninitialized.');
  owned(curveInfo, PROGRAMS.pump, 'Bonding curve');
  const curve = decodeAccount(PROGRAMS.pump, raw(curveInfo), { name: 'BondingCurve' }).data;
  const quoteMint = curve.quote_mint === ZERO ? NATIVE_MINT : curve.quote_mint;
  if (quoteMint !== NATIVE_MINT) throw new Error('This observer currently supports SOL-paired coins only; non-SOL quotes are unsupported.');
  if (curve.is_holder_reward) throw new Error('Holder rewards coins do not provide ordinary creator fees and are unsupported by this rewards keeper.');
  let pool = null;
  if (poolInfo) {
    owned(poolInfo, PROGRAMS.pumpAmm, 'Canonical PumpSwap pool');
    pool = decodeAccount(PROGRAMS.pumpAmm, raw(poolInfo), { name: 'Pool' }).data;
    if (pool.index !== 0 || pool.creator !== keys.poolAuthority || pool.base_mint !== keys.mint || pool.quote_mint !== NATIVE_MINT) throw new Error('Canonical pool fields do not match its derived address and SOL pair.');
    if (pool.is_holder_reward) throw new Error('Holder rewards PumpSwap pools are unsupported.');
  }
  const creator = address(curve.creator);
  if (creator === ZERO) throw new Error('Coin has no configured creator fee recipient.');
  let route;
  if (sharingInfo) {
    owned(sharingInfo, PROGRAMS.pumpFees, 'Sharing configuration');
    const config = decodeAccount(PROGRAMS.pumpFees, raw(sharingInfo), { name: 'SharingConfig' }).data;
    const shareholders = validateShares(config, keys.mint);
    if (creator !== keys.sharingConfig || (pool && pool.coin_creator !== keys.sharingConfig)) throw new Error('Mixed creator fee route: curve and pool must both reference the sharing configuration.');
    route = { kind: 'shared', sharingConfig: keys.sharingConfig, version: config.version, admin: config.admin,
      adminRevoked: !!config.admin_revoked, shareholders };
  } else {
    if (creator === keys.sharingConfig || (pool && pool.coin_creator !== creator)) throw new Error('Mixed creator fee route or missing sharing configuration.');
    route = { kind: 'direct', adminRevoked: null, shareholders: [{ address: creator, share_bps: 10000, bps: 10000 }] };
  }
  const curveVault = pda(PROGRAMS.pump, Buffer.from('creator-vault'), pub(creator).toBuffer());
  const ammAuthority = pda(PROGRAMS.pumpAmm, Buffer.from('creator_vault'), pub(creator).toBuffer());
  const ammAta = ata(ammAuthority), creatorAta = ata(creator), curveAta = ata(curveVault);
  const secondAddresses = [creator, curveVault, ammAuthority, ammAta, creatorAta];
  const second = await rpc.call('getMultipleAccounts', [secondAddresses, { encoding: 'base64', commitment: 'finalized', minContextSlot: first.context.slot }]);
  if (!Array.isArray(second?.value) || second.value.length !== secondAddresses.length || second.context?.slot < first.context.slot) throw new Error('Invalid finalized fee vault discovery response.');
  const [creatorInfo, curveVaultInfo, ammAuthorityInfo, ammAtaInfo, creatorAtaInfo] = second.value;
  if (creatorInfo?.executable || (route.kind === 'direct' && creatorInfo?.owner === PROGRAMS.pumpFees)) throw new Error('Direct creator recipient is executable or a fee-sharing account.');
  owned(curveVaultInfo, systemProgram, 'Pump native creator vault', false);
  if (curveVaultInfo && raw(curveVaultInfo).length !== 0) throw new Error('Pump native creator vault has unexpected account data.');
  owned(ammAuthorityInfo, systemProgram, 'PumpSwap creator vault authority', false);
  if (ammAuthorityInfo && raw(ammAuthorityInfo).length !== 0) throw new Error('PumpSwap creator vault authority has unexpected account data.');
  const curveLamports = curveVaultInfo ? exact(curveVaultInfo.lamports, 'Creator vault lamports') : 0n;
  const rent = exact(await rpc.call('getMinimumBalanceForRentExemption', [0, { commitment: 'finalized' }]), 'Creator vault rent');
  const amm = decodeNativeAta(ammAtaInfo, ammAuthority, 'PumpSwap creator vault ATA');
  const destination = decodeNativeAta(creatorAtaInfo, creator, 'Creator wrapped SOL ATA');
  return { mint: keys.mint, mintOwner: mintInfo.owner, mintDecimals: mintData[44], mintSupplyUnits: mintData.readBigUInt64LE(36).toString(),
    bondingCurve: keys.bondingCurve, poolAddress: keys.canonicalPool, sharingConfig: keys.sharingConfig,
    creator, quoteMint, complete: !!curve.complete, stage: curve.complete ? pool ? 'graduated' : 'migration-pending' : 'bonding-curve',
    curve, pool, pools: pool ? { [keys.canonicalPool]: pool } : {}, route,
    vaults: { curve: { address: curveVault, exists: !!curveVaultInfo, lamports: curveLamports.toString(), rentExemptLamports: rent.toString(),
      excessLamports: (curveLamports > rent ? curveLamports - rent : 0n).toString() },
    amm: { authority: ammAuthority, address: ammAta, ...amm } },
    accounts: { creatorWsolAta: { address: creatorAta, ...destination }, curveQuoteAta: curveAta },
    // The mint's own history widens coverage to transactions that reference the token
    // through other venues. Each fetched transaction is then checked by unrecognizedTargetVenue.
    coverageAddresses: [keys.bondingCurve, keys.canonicalPool, keys.mint], contextSlot: first.context.slot, vaultContextSlot: second.context.slot,
    observationOnly: true, fundingVerified: false, idlCommit: IDL_MANIFEST.commit };
}

// Target-mint balances may change only in accounts this observer recognizes: the
// bonding curve, Pump's pool authority, the canonical pool, or an on-curve wallet.
// An on-curve wallet is attributable as a wallet transfer or trade. A program-derived
// (off-curve) owner is never a wallet, so a decoded trade user that is program-derived
// gets no exemption. Each target-mint token account is also compared by owner before
// and after the transaction. An owner change always blocks, even with an unchanged
// balance, because a reassigned account can then move balances without a recognized
// trade. Returns null when every movement is attributable.
const walletOwned = owner => { try { return PublicKey.isOnCurve(new PublicKey(owner).toBytes()); } catch { return false; } };
export function unrecognizedTargetVenue(tx, mintValue, tradeUsers = []) {
  const meta = tx?.meta ?? {};
  const unverified = message => ({ code: 'UNVERIFIED_TARGET_BALANCES', owner: null, message });
  if (!Array.isArray(meta.preTokenBalances) || !Array.isArray(meta.postTokenBalances)) return unverified('token balance metadata is missing, so target-mint movement cannot be excluded');
  const keys = deriveMarketAddresses(mintValue);
  const venueOwners = new Set([keys.bondingCurve, keys.poolAuthority, keys.canonicalPool]);
  const programDerivedTraders = new Set(tradeUsers.filter(owner => !walletOwned(owner)));
  const before = new Map(), after = new Map(), beforeOwners = new Map(), afterOwners = new Map();
  for (const [entries, amounts, owners] of [[meta.preTokenBalances, before, beforeOwners], [meta.postTokenBalances, after, afterOwners]]) {
    for (const entry of entries) {
      if (entry?.mint !== keys.mint) continue;
      const amount = entry.uiTokenAmount?.amount;
      if (!Number.isInteger(entry.accountIndex) || entry.accountIndex < 0 || typeof amount !== 'string' || !/^\d+$/.test(amount)) return unverified('a target-mint token balance is malformed');
      amounts.set(entry.accountIndex, BigInt(amount)); owners.set(entry.accountIndex, entry.owner);
    }
  }
  // Compare the owner of every target-mint account present both before and after. A change
  // of owner (SetAuthority or a similar control change) is never attributable by balance alone.
  for (const index of beforeOwners.keys()) {
    if (!afterOwners.has(index)) continue;
    const from = beforeOwners.get(index), to = afterOwners.get(index);
    if (from !== to) return { code: 'UNRECOGNIZED_TARGET_VENUE', owner: from, message: `target-mint token account changed owner from ${from} to ${to}, which is a control change rather than a recognized transfer or trade` };
  }
  for (const index of new Set([...before.keys(), ...after.keys()])) {
    if ((before.get(index) ?? 0n) === (after.get(index) ?? 0n)) continue;
    // An account present on both sides has one owner, checked above. A created or closed account has only one side, so its owner is that side's.
    const owner = afterOwners.get(index) ?? beforeOwners.get(index);
    if (venueOwners.has(owner) || walletOwned(owner)) continue;
    const trader = programDerivedTraders.has(owner) ? ' This owner is also a decoded trade user, but a program-derived account is never exempt as a trader.' : '';
    return { code: 'UNRECOGNIZED_TARGET_VENUE', owner, message: `target mint moved through program-controlled token account owner ${owner}, which is not the observed curve, pool authority, canonical pool, or an on-curve wallet.${trader}` };
  }
  return null;
}

function instruction(program, name, accounts, args = [], remaining = []) {
  const definition = IDLS[program].instructions.find(item => item.name === name);
  if (!definition) throw new Error(`Pinned IDL lacks ${name}.`);
  const keys = definition.accounts.map(entry => {
    const value = accounts[entry.name] ?? entry.address;
    if (!value) throw new Error(`Missing ${name} instruction account ${entry.name}.`);
    return { pubkey: pub(value), isWritable: !!entry.writable, isSigner: !!entry.signer };
  });
  keys.push(...remaining.map(value => ({ pubkey: pub(value), isWritable: true, isSigner: false })));
  return new TransactionInstruction({ programId: pub(program), keys, data: Buffer.concat([Buffer.from(definition.discriminator), ...args.map(value => Buffer.from([value ? 1 : 0]))]) });
}

export function feeCollectionBlueprint(market) {
  const names = [];
  const ammFunds = exact(market.vaults.amm.amountUnits, 'AMM fee units') > 0n;
  const curveFunds = exact(market.vaults.curve.excessLamports, 'Curve fee lamports') > 0n;
  if (market.route.kind === 'shared') {
    if (ammFunds) names.push('transfer_creator_fees_to_pump_v2');
    if (curveFunds || ammFunds) names.push('distribute_creator_fees_v2');
  } else if (market.route.kind === 'direct') {
    if (ammFunds) { if (!market.accounts.creatorWsolAta.exists) names.push('create_associated_token_account_idempotent'); names.push('collect_coin_creator_fee'); }
    if (curveFunds) names.push('collect_creator_fee_v2');
  } else throw new Error('Unsupported creator fee route.');
  return { unsigned: true, signingEnabled: false, fundingVerified: false, instructionNames: names,
    recipients: market.route.shareholders.map(share => ({ address: share.address, shareBps: share.share_bps ?? share.bps })),
    curveObservedFeeLamports: market.vaults.curve.excessLamports, ammObservedWsolUnits: market.vaults.amm.amountUnits,
    note: market.route.kind === 'shared' ? 'AMM fees are swept into the native Pump vault and distributed to configured recipients; minimum distributable balance must be checked before execution.'
      : 'Curve fees arrive as native SOL. AMM fees arrive as wrapped SOL in the creator ATA; this builder never closes an existing recipient ATA or unwraps unrelated funds.' };
}
export const buildFeeCollectionBlueprint = feeCollectionBlueprint;

export function buildFeeCollectionInstructions(market, { payer } = {}) {
  if (!payer) throw new Error('A fee payer public key is required to construct instructions. Use feeCollectionBlueprint for a signer-free preview.');
  const derived = deriveMarketAddresses(market.mint), creator = address(market.creator);
  if (market.quoteMint !== NATIVE_MINT || market.curve?.is_holder_reward || market.pool?.is_holder_reward) throw new Error('Only ordinary SOL-paired creator fee routes are supported.');
  if (market.curve?.creator !== creator) throw new Error('Mixed creator fee route: snapshot creator does not match the bonding curve.');
  if (market.bondingCurve !== derived.bondingCurve || market.poolAddress !== derived.canonicalPool
    || market.vaults.curve.address !== pda(PROGRAMS.pump, Buffer.from('creator-vault'), pub(creator).toBuffer())
    || market.vaults.amm.authority !== pda(PROGRAMS.pumpAmm, Buffer.from('creator_vault'), pub(creator).toBuffer())
    || market.vaults.amm.address !== ata(market.vaults.amm.authority)) throw new Error('Fee route contains substituted market or vault addresses.');
  const shareholders = validateShares({ mint: market.mint, status: { variant: 'Active' }, shareholders: market.route.shareholders }, market.mint);
  const payerAddress = address(payer), creatorAta = ata(creator), curveAta = ata(market.vaults.curve.address);
  const common = { payer: payerAddress, mint: market.mint, bonding_curve: market.bondingCurve, sharing_config: derived.sharingConfig,
    creator, coin_creator: creator, creator_vault: market.vaults.curve.address, quote_mint: NATIVE_MINT,
    quote_token_program: tokenProgram, token_program: tokenProgram, associated_token_program: associatedProgram,
    system_program: systemProgram, creator_token_account: creatorAta, creator_vault_token_account: curveAta,
    creator_vault_quote_token_account: curveAta, coin_creator_vault_authority: market.vaults.amm.authority,
    coin_creator_vault_ata: market.vaults.amm.address, coin_creator_token_account: creatorAta,
    pump_creator_vault: market.vaults.curve.address, pump_creator_vault_ata: curveAta };
  const result = [], names = feeCollectionBlueprint(market).instructionNames;
  if (market.route.kind === 'shared') {
    if (!market.route.adminRevoked) throw new Error('Fee recipient configuration remains mutable; protected automated collection requires revoked sharing administration.');
    if (creator !== derived.sharingConfig || (market.pool && market.pool.coin_creator !== creator)) throw new Error('Mixed creator fee route.');
    if (names.includes('transfer_creator_fees_to_pump_v2')) result.push(instruction(PROGRAMS.pumpAmm, 'transfer_creator_fees_to_pump_v2', { ...common, event_authority: derived.ammEventAuthority, program: PROGRAMS.pumpAmm }));
    if (names.includes('distribute_creator_fees_v2')) result.push(instruction(PROGRAMS.pump, 'distribute_creator_fees_v2', { ...common, event_authority: derived.pumpEventAuthority, program: PROGRAMS.pump }, [true], shareholders.map(share => share.address)));
  } else {
    if (creator === derived.sharingConfig || shareholders.length !== 1 || shareholders[0].address !== creator || (market.pool && market.pool.coin_creator !== creator)) throw new Error('Direct collection recipient does not match the market creator.');
    if (names.includes('create_associated_token_account_idempotent')) result.push(createAssociatedTokenAccountIdempotentInstruction(pub(payerAddress), pub(creatorAta), pub(creator), pub(NATIVE_MINT), TOKEN_PROGRAM_ID));
    if (names.includes('collect_coin_creator_fee')) result.push(instruction(PROGRAMS.pumpAmm, 'collect_coin_creator_fee', { ...common, event_authority: derived.ammEventAuthority, program: PROGRAMS.pumpAmm }));
    if (names.includes('collect_creator_fee_v2')) result.push(instruction(PROGRAMS.pump, 'collect_creator_fee_v2', { ...common, event_authority: derived.pumpEventAuthority, program: PROGRAMS.pump }));
  }
  return result;
}
