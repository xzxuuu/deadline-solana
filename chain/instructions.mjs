// Instruction builders and state decoding for the DEADLINE program (state layout 1BUYV002).
//
// This module is the one source of truth for instruction bytes. It builds instruction data with Uint8Array and DataView,
// never Buffer, so web/chain.js can mirror it byte for byte in the browser. Amounts are bigints. Every function is pure:
// it builds or decodes, and it never signs, sends, or reads a network.
//
// Instruction data (integers are little-endian u64):
//   0 initialize          [0]
//   1 buy                 [1, amount, min_out]
//   2 sell                [2, amount, min_out]
//   3 settle              [3]
//   4 buyback             [4, amount, min_burned]    17 bytes; fails with SLIPPAGE (6) when burned < min_burned
import { PublicKey, TransactionInstruction } from '@solana/web3.js';

// Layout 1BUYV002: 352 bytes. The bump is at 304 and the buyback authority at 320.
export const STATE_SIZE = 352;
export const MAGIC = '1BUYV002';
export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const BPF_LOADER_UPGRADEABLE_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const SYSTEM_PROGRAM_ID = new PublicKey('11111111111111111111111111111111');
export const COMPUTE_BUDGET_PROGRAM_ID = new PublicKey('ComputeBudget111111111111111111111111111111');
export const TAG = Object.freeze({ initialize: 0, buy: 1, sell: 2, settle: 3, buyback: 4 });
export const ZERO_ADDRESS = SYSTEM_PROGRAM_ID.toBase58();
const U64_MAX = 18_446_744_073_709_551_615n;
const U32_MAX = 4_294_967_295n;
const STATE_SEED = new TextEncoder().encode('onebuy-state');

const key = value => new PublicKey(value);
const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });

function unsigned(value, label, max) {
  if (typeof value !== 'bigint') throw new TypeError(`${label} must be a bigint.`);
  if (value < 0n || value > max) throw new RangeError(`${label} is outside the unsigned integer range.`);
  return value;
}
// Builds instruction data: one tag byte, then u64 little-endian values.
function data(tag, ...values) {
  const bytes = new Uint8Array(1 + 8 * values.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = tag;
  values.forEach((value, index) => view.setBigUint64(1 + index * 8, value, true));
  return bytes;
}
function instruction(programId, keys, bytes) {
  return new TransactionInstruction({ programId, keys, data: bytes });
}
function side(value) {
  if (value !== 'buy' && value !== 'sell') throw new Error('Side must be buy or sell.');
  return value;
}

// The state vault is the program-derived address of the fixed seed. ProgramData holds the upgrade authority.
export function deriveAddresses(programId) {
  const program = key(programId);
  const [state, stateBump] = PublicKey.findProgramAddressSync([STATE_SEED], program);
  const [programData] = PublicKey.findProgramAddressSync([program.toBytes()], BPF_LOADER_UPGRADEABLE_ID);
  return { state, stateBump, programData };
}

// The associated token account of an owner and a mint. The owner may be a program-derived address (the curve pool).
export function ataAddress(owner, mint) {
  const [address] = PublicKey.findProgramAddressSync([key(owner).toBytes(), TOKEN_PROGRAM_ID.toBytes(), key(mint).toBytes()], ATA_PROGRAM_ID);
  return address;
}

// Creates the associated token account when it is missing and does nothing when it exists.
export function createAtaIdempotentInstruction({ payer, ata, owner, mint }) {
  return instruction(ATA_PROGRAM_ID, [
    meta(key(payer), true, true), meta(key(ata), true), meta(key(owner)), meta(key(mint)), meta(SYSTEM_PROGRAM_ID), meta(TOKEN_PROGRAM_ID),
  ], Uint8Array.of(1));
}

// Ten accounts. The payer must be the upgrade authority, and both the payer and the buyback authority sign.
export function initializeInstruction({ programId, payer, mint, pool, creator, treasury, buybackAuthority }) {
  const program = key(programId);
  const { state, programData } = deriveAddresses(program);
  return instruction(program, [
    meta(key(payer), true, true), meta(state, true), meta(key(mint)), meta(key(pool)), meta(key(creator)), meta(key(treasury)),
    meta(SYSTEM_PROGRAM_ID), meta(TOKEN_PROGRAM_ID), meta(programData), meta(key(buybackAuthority), false, true),
  ], data(TAG.initialize));
}

// A buy spends `units` lamports and must receive at least `minOut` token base units. A sell gives `units` token base
// units and must receive at least `minOut` lamports. `winner` is the leader, or the creator when there is none.
export function tradeInstruction({ programId, wallet, mint, pool, userToken, winner, side: tradeSide, units, minOut }) {
  const program = key(programId);
  const { state } = deriveAddresses(program);
  const tag = side(tradeSide) === 'buy' ? TAG.buy : TAG.sell;
  return instruction(program, [
    meta(key(wallet), true, true), meta(state, true), meta(key(mint)), meta(key(pool), true), meta(key(userToken), true),
    meta(key(winner), true), meta(SYSTEM_PROGRAM_ID), meta(TOKEN_PROGRAM_ID),
  ], data(tag, unsigned(units, 'units', U64_MAX), unsigned(minOut, 'minOut', U64_MAX)));
}

// Anyone may settle an expired round. The program pays only the on-chain leader (the creator account when there is none).
export function settleInstruction({ programId, winner }) {
  const program = key(programId);
  const { state } = deriveAddresses(program);
  return instruction(program, [meta(state, true), meta(key(winner), true)], data(TAG.settle));
}

// Only the buyback authority signs. `amount` is lamports of reserve to spend. `minBurned` is the token base units the
// burn must reach, or the program fails with SLIPPAGE (6).
export function buybackInstruction({ programId, authority, mint, pool, winner, amount, minBurned }) {
  const program = key(programId);
  const { state } = deriveAddresses(program);
  return instruction(program, [
    meta(key(authority), false, true), meta(state, true), meta(key(mint), true), meta(key(pool), true), meta(key(winner), true), meta(TOKEN_PROGRAM_ID),
  ], data(TAG.buyback, unsigned(amount, 'amount', U64_MAX), unsigned(minBurned, 'minBurned', U64_MAX)));
}

// ComputeBudget instructions. SetComputeUnitLimit is tag 2 with a u32. SetComputeUnitPrice is tag 3 with a u64.
export function setComputeUnitLimitInstruction(units) {
  unsigned(units, 'units', U32_MAX);
  const bytes = new Uint8Array(5);
  bytes[0] = 2;
  new DataView(bytes.buffer).setUint32(1, Number(units), true);
  return instruction(COMPUTE_BUDGET_PROGRAM_ID, [], bytes);
}
export function setComputeUnitPriceInstruction(microLamports) {
  unsigned(microLamports, 'microLamports', U64_MAX);
  return instruction(COMPUTE_BUDGET_PROGRAM_ID, [], data(3, microLamports));
}
// The limit always, and the price only when it is above zero. Both go before the program instruction.
export function computeBudgetInstructions({ unitLimit, microLamports = 0n }) {
  const list = [];
  if (unitLimit !== undefined && unitLimit !== null) list.push(setComputeUnitLimitInstruction(unitLimit));
  if (microLamports > 0n) list.push(setComputeUnitPriceInstruction(microLamports));
  return list;
}

// Decodes the 352-byte state. Amounts are bigints, addresses are base58, and roundStart is in milliseconds.
export function decodeState(bytes) {
  const raw = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  if (raw.length !== STATE_SIZE || String.fromCharCode(...raw.subarray(0, 8)) !== MAGIC) throw new Error('Unexpected local contract state.');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const pk = offset => new PublicKey(raw.slice(offset, offset + 32)).toBase58();
  const u64 = offset => view.getBigUint64(offset, true);
  return {
    creator: pk(8), treasury: pk(40), mint: pk(72), pool: pk(104),
    roundStart: Number(view.getBigInt64(136, true)) * 1000, round: Number(u64(144)), leader: pk(152),
    pot: u64(184), reserve: u64(192), totalRewards: u64(200), totalFees: u64(208),
    virtualSol: u64(216), virtualTokens: u64(224), realSol: u64(232), burned: u64(240),
    lastWinner: pk(248), lastReward: u64(280), lastSettledRound: Number(u64(288)), settlements: Number(u64(296)), bump: raw[304],
    buybackAuthority: pk(320),
  };
}

// The program's own integer arithmetic. Fees are 30 basis points of the gross SOL on every buy and sell.
export function quoteRaw(state, tradeSide, units) {
  if (side(tradeSide) === 'buy') {
    const fee = units * 30n / 10_000n, net = units - fee;
    return { sol: units, tokens: state.virtualTokens * net / (state.virtualSol + net), fee };
  }
  const gross = state.virtualSol * units / (state.virtualTokens + units), fee = gross * 30n / 10_000n;
  return { sol: gross - fee, tokens: units, fee };
}

// The token base units a buyback of `amount` lamports burns.
export function burnQuote(state, amount) {
  return state.virtualTokens * amount / (state.virtualSol + amount);
}

// The account that receives the old round's reward in a trade, settle, or buyback: the leader, or the creator when none.
export function winnerAccountFor(state) {
  return !state.leader || state.leader === ZERO_ADDRESS ? state.creator : state.leader;
}
