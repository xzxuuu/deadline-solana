// The read API for wallet-signed trading: market data, a blockhash, balances, and signature status. Every function reads
// through the server RPC, so an RPC key never reaches the page. Numbers that can exceed 2^53 are decimal strings.
import { PublicKey } from '@solana/web3.js';
import { isAddress, isSignature } from '../chain/base58.mjs';
import { ataAddress, TOKEN_PROGRAM_ID, STATE_SIZE, ZERO_ADDRESS, winnerAccountFor } from '../chain/instructions.mjs';

const ROUND_MS = 30000;
export const MIN_BUY_LAMPORTS = '50000000';
export const FEE_BPS = 30;
export const DECIMALS = 6;

export function apiError(status, message, body = {}) {
  return Object.assign(new Error(message), { status, body });
}

// Reads exactly the listed query parameters, each once. Unknown, repeated, and missing parameters are refused. The
// error text never echoes the offending value.
export function strictQuery(searchParams, names) {
  const found = {};
  for (const name of new Set(searchParams.keys())) {
    if (!names.includes(name)) throw apiError(400, 'Unknown query parameter.');
    const values = searchParams.getAll(name);
    if (values.length !== 1) throw apiError(400, `Send ${name} once.`);
    found[name] = values[0];
  }
  for (const name of names) if (found[name] === undefined || found[name] === '') throw apiError(400, `${name} is required.`);
  return found;
}
export function addressParam(value, name) {
  if (!isAddress(value)) throw apiError(400, `${name} must be a Solana address in base58.`);
  return new PublicKey(value);
}
export function signatureParam(value) {
  if (!isSignature(value)) throw apiError(400, 'signature must be a transaction signature in base58.');
  return value;
}

// The market the page trades against, from the server snapshot. `current` is chain.status() with its raw integers.
export function marketPayload(current, config) {
  const { state, poolTokens } = current.raw;
  return {
    mode: current.mode, network: config.network, chain: config.chain,
    programId: current.programId, stateAddress: current.stateAddress, mint: state.mint, pool: state.pool,
    creator: state.creator, treasury: state.treasury, buybackAuthority: state.buybackAuthority,
    decimals: DECIMALS, minBuyLamports: MIN_BUY_LAMPORTS, feeBps: FEE_BPS, roundMs: ROUND_MS,
    priorityFeeMicroLamports: config.priorityFeeMicroLamports, computeUnitLimit: config.computeUnitLimit,
    chainTime: current.chainTime, roundStart: state.roundStart, endsAt: state.roundStart + ROUND_MS, round: state.round,
    leader: state.leader === ZERO_ADDRESS ? null : state.leader, winnerAccount: winnerAccountFor(state),
    virtualSol: state.virtualSol.toString(), virtualTokens: state.virtualTokens.toString(), realSol: state.realSol.toString(),
    pot: state.pot.toString(), reserve: state.reserve.toString(), poolTokens: poolTokens.toString(),
    explorerBase: config.explorerBase, fetchedAt: current.fetchedAt,
  };
}

export async function blockhashPayload(connection) {
  const [{ blockhash, lastValidBlockHeight }, currentBlockHeight] = await Promise.all([connection.getLatestBlockhash('confirmed'), connection.getBlockHeight('confirmed')]);
  return { blockhash, lastValidBlockHeight, currentBlockHeight };
}
export async function balancePayload(connection, address) {
  return { lamports: String(await connection.getBalance(address, 'confirmed')) };
}
// The owner's associated token account for the market mint. A missing or empty account reads as zero.
export async function tokenBalancePayload(connection, owner, mint) {
  const ata = ataAddress(owner, mint);
  const info = await connection.getAccountInfo(ata, 'confirmed');
  const exists = Boolean(info && info.owner.equals(TOKEN_PROGRAM_ID) && info.data.length >= 72);
  const amount = exists ? new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength).getBigUint64(64, true) : 0n;
  return { ata: ata.toBase58(), exists, amount: amount.toString() };
}
// status: not_found, processed, confirmed, finalized, or failed (the transaction landed with an error).
export async function signaturePayload(connection, signature) {
  const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
  const entry = value?.[0];
  if (!entry) return { signature, status: 'not_found', err: null };
  if (entry.err) return { signature, status: 'failed', err: entry.err };
  const level = entry.confirmationStatus;
  return { signature, status: ['processed', 'confirmed', 'finalized'].includes(level) ? level : 'processed', err: null };
}

// How long a signature answer may be reused: a finished transaction never changes, a pending one changes quickly.
export const signatureTtl = payload => (payload.status === 'finalized' || payload.status === 'failed' ? 30_000 : payload.status === 'not_found' ? 600 : 1_000);

const integerString = value => value.toString();

// Health and vault reconciliation from the server snapshot. lamports minus rent is compared with the tracked sum of the
// curve SOL, the fee pot, and the buyback reserve. A deficit is an error. A surplus (SOL sent to the vault from outside)
// is reported and never moved.
export function healthPayload({ current, rentLamports, lastError, now, staleAfterMs, overdueLimitSeconds, ledger }) {
  const staleForMs = now - current.fetchedAt;
  const stale = staleForMs > staleAfterMs;
  const { state, vaultLamports } = current.raw;
  const tracked = state.realSol + state.pot + state.reserve;
  const difference = vaultLamports - rentLamports - tracked;
  const surplus = difference > 0n ? difference : 0n;
  const deficit = difference < 0n ? -difference : 0n;
  // The chain clock advances while the snapshot ages, so the overdue time is measured against the estimated chain now.
  const chainNow = current.chainTime + Math.max(0, staleForMs);
  const overdueSeconds = Math.max(0, Math.floor((chainNow - (state.roundStart + ROUND_MS)) / 1000));
  const problems = [];
  if (lastError) problems.push(lastError);
  else if (stale) problems.push(`No successful chain refresh for ${Math.round(staleForMs / 1000)} seconds.`);
  if (overdueSeconds > overdueLimitSeconds) problems.push(`The round has been expired and unsettled for ${overdueSeconds} seconds (limit ${overdueLimitSeconds}). Check the keeper.`);
  if (deficit > 0n) problems.push(`The vault is short by ${integerString(deficit)} lamports against its tracked balances.`);
  const ok = problems.length === 0;
  return {
    ok, mode: current.mode, network: current.network, programId: current.programId, rpcUrl: current.rpcUrl,
    error: problems[0] ?? null, problems,
    lastSuccessAt: new Date(current.fetchedAt).toISOString(),
    roundOverdueSeconds: overdueSeconds, overdueLimitSeconds,
    vaultLamports: integerString(vaultLamports), vaultRentLamports: integerString(rentLamports), vaultTrackedLamports: integerString(tracked),
    vaultSurplusLamports: integerString(surplus), vaultDeficitLamports: integerString(deficit), vaultReconciled: deficit === 0n,
    lastIndexAgeSeconds: ledger?.indexedAt ? Math.max(0, Math.round((now - ledger.indexedAt) / 1000)) : null,
    indexComplete: ledger?.complete ?? null, indexError: ledger?.error ?? null,
  };
}

export { STATE_SIZE };
