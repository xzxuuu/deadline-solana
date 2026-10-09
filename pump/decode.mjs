// Read-only decoding from pinned official Pump IDLs. No wallet or RPC writes.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { PublicKey } from '@solana/web3.js';

export const PROGRAMS = Object.freeze({
  pump: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  pumpAmm: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
  pumpFees: 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ',
});
export const NATIVE_MINT = 'So11111111111111111111111111111111111111112';
export const ZERO = '11111111111111111111111111111111';
export const IDL_MANIFEST = JSON.parse(fs.readFileSync(new URL('../research/pump-current/manifest.json', import.meta.url)));
export const IDLS = Object.freeze(Object.fromEntries(['pump', 'pump_amm', 'pump_fees'].map(name => {
  const content = fs.readFileSync(new URL(`../research/pump-current/${name}.json`, import.meta.url));
  if (crypto.createHash('sha256').update(content).digest('hex') !== IDL_MANIFEST.idls[name].sha256) throw new Error(`Pinned ${name} IDL hash mismatch.`);
  const idl = JSON.parse(content); return [idl.address, idl];
})));
const EVENT_CPI_TAG = Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]);
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const pk = value => typeof value === 'string' ? value : value?.pubkey ? pk(value.pubkey) : value?.toBase58?.();

export function base58Encode(value) {
  const bytes = Buffer.from(value); let n = bytes.length ? BigInt(`0x${bytes.toString('hex')}`) : 0n, result = '';
  while (n) { result = alphabet[Number(n % 58n)] + result; n /= 58n; }
  let zeroes = 0; while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return '1'.repeat(zeroes) + result;
}
export function base58Decode(value) {
  if (typeof value !== 'string' || value.length > 100000) throw new Error('Invalid base58 input.');
  let n = 0n;
  for (const c of value) { const digit = alphabet.indexOf(c); if (digit < 0) throw new Error('Invalid base58 character.'); n = n * 58n + BigInt(digit); }
  const hex = n.toString(16); const data = n ? Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex') : Buffer.alloc(0);
  let zeroes = 0; while (value[zeroes] === '1') zeroes++;
  return Buffer.concat([Buffer.alloc(zeroes), data]);
}
function bytes(value, encoding = 'base64') {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
  if (Array.isArray(value) && typeof value[0] === 'string') return bytes(value[0], value[1] || encoding);
  if (value?.data !== undefined) return bytes(value.data, encoding);
  if (typeof value !== 'string') throw new Error('Expected binary account or event data.');
  return encoding === 'base58' ? base58Decode(value) : Buffer.from(value, encoding);
}
function idlFor(program) {
  if (typeof program === 'object' && program?.types) return program;
  const idl = IDLS[PROGRAMS[program] || program];
  if (!idl) throw new Error('Unknown Pump program.'); return idl;
}
function definedName(type) { return typeof type.defined === 'string' ? type.defined : type.defined?.name; }
class Reader {
  constructor(data) { this.data = data; this.offset = 0; }
  get remaining() { return this.data.length - this.offset; }
  take(length) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) throw new Error('Truncated Borsh field.');
    const result = this.data.subarray(this.offset, this.offset + length); this.offset += length; return result;
  }
  number(size, signed = false) {
    const data = this.take(size); let n = 0n;
    for (let i = data.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(data[i]);
    if (signed && (data.at(-1) & 128)) n -= 1n << BigInt(size * 8);
    // Wide integers never pass through IEEE-754 conversion.
    return size >= 8 ? n.toString() : Number(n);
  }
}
function typeDefinition(idl, name) {
  const definition = idl.types.find(t => t.name === name)?.type;
  if (!definition) throw new Error(`Unknown IDL type ${name}.`); return definition;
}
function defaultValue(idl, type) {
  if (typeof type === 'string') {
    if (type === 'pubkey' || type === 'publicKey') return ZERO;
    if (type === 'bool') return false; if (type === 'string') return '';
    return /^(u|i)(64|128|256)$/.test(type) ? '0' : 0;
  }
  if (type.option) return null; if (type.vec) return [];
  if (type.array) return Array.from({ length: type.array[1] }, () => defaultValue(idl, type.array[0]));
  if (type.defined) {
    const definition = typeDefinition(idl, definedName(type));
    if (definition.kind === 'enum') return { variant: definition.variants[0].name };
    return Object.fromEntries(definition.fields.map(f => [f.name, defaultValue(idl, f.type)]));
  }
  throw new Error('Unsupported Borsh default type.');
}
function decodeType(idl, type, reader, depth = 0) {
  if (depth > 32) throw new Error('Borsh type nesting is too deep.');
  if (typeof type === 'string') {
    const integer = type.match(/^([ui])(8|16|32|64|128|256)$/);
    if (integer) return reader.number(Number(integer[2]) / 8, integer[1] === 'i');
    if (type === 'bool') { const n = reader.number(1); if (n > 1) throw new Error('Invalid Borsh bool.'); return n === 1; }
    if (type === 'pubkey' || type === 'publicKey') return base58Encode(reader.take(32));
    if (type === 'string') { const length = reader.number(4); if (length > 1048576) throw new Error('Borsh string is too large.'); return new TextDecoder('utf-8', { fatal: true }).decode(reader.take(length)); }
    if (type === 'bytes') { const length = reader.number(4); return reader.take(length).toString('base64'); }
    throw new Error(`Unsupported Borsh primitive ${type}.`);
  }
  if (type.option) { const tag = reader.number(1); if (tag > 1) throw new Error('Invalid Borsh option.'); return tag ? decodeType(idl, type.option, reader, depth + 1) : null; }
  if (type.vec || type.array) {
    const length = type.vec ? reader.number(4) : type.array[1], element = type.vec || type.array[0];
    if (!Number.isSafeInteger(length) || length > 10000) throw new Error('Borsh collection is too large.');
    return Array.from({ length }, () => decodeType(idl, element, reader, depth + 1));
  }
  if (type.defined) {
    const definition = typeDefinition(idl, definedName(type));
    if (definition.kind === 'struct') return Object.fromEntries(definition.fields.map(f => [f.name, decodeType(idl, f.type, reader, depth + 1)]));
    if (definition.kind === 'enum') {
      const variant = definition.variants[reader.number(1)]; if (!variant) throw new Error('Invalid Borsh enum.');
      if (!variant.fields) return { variant: variant.name };
      const named = variant.fields.every(f => f?.name);
      const fields = named ? Object.fromEntries(variant.fields.map(f => [f.name, decodeType(idl, f.type, reader, depth + 1)])) : variant.fields.map(f => decodeType(idl, f.type || f, reader, depth + 1));
      return { variant: variant.name, fields };
    }
  }
  throw new Error('Unsupported Borsh type.');
}
// Only documented appended fields may default. A partial field always fails.
const LEGACY_PREFIX = { TradeEvent: 10, BuyEvent: 20, SellEvent: 20, BondingCurve: 6, Pool: 10 };
export function decodeIdlStruct(idl, name, input, { minimumFields, allowMissingTrailing = false, offset = 0 } = {}) {
  const reader = new Reader(bytes(input)); reader.take(offset);
  const definition = typeDefinition(idl, name); if (definition.kind !== 'struct') throw new Error('Expected IDL struct.');
  const data = {}, missingFields = [], minimum = minimumFields ?? definition.fields.length;
  for (let index = 0; index < definition.fields.length; index++) {
    const field = definition.fields[index];
    if (reader.remaining === 0 && allowMissingTrailing && index >= minimum) {
      data[field.name] = defaultValue(idl, field.type); missingFields.push(field.name);
    } else data[field.name] = decodeType(idl, field.type, reader);
  }
  return { data, missingFields, bytesRead: reader.offset, trailingBytes: reader.remaining };
}
function decodeDiscriminated(program, input, kind, options = {}) {
  const idl = idlFor(program), raw = bytes(input, options.encoding); const discriminator = raw.subarray(0, 8);
  if (raw.length < 8) throw new Error('Missing Anchor discriminator.');
  const definition = idl[kind]?.find(entry => Buffer.from(entry.discriminator).equals(discriminator));
  if (!definition || (options.name && definition.name !== options.name)) throw new Error(`Unknown ${kind} discriminator.`);
  const minimum = LEGACY_PREFIX[definition.name];
  const value = decodeIdlStruct(idl, definition.name, raw, { offset: 8,
    allowMissingTrailing: options.allowMissingTrailing ?? minimum !== undefined, minimumFields: options.minimumFields ?? minimum });
  // Events use a pinned Borsh layout. Unread bytes mean the layout is not the one
  // decoded here, so they are rejected rather than ignored.
  if (kind === 'events' && value.trailingBytes) throw new Error(`Unknown event layout: ${value.trailingBytes} trailing bytes.`);
  return { name: definition.name, programId: idl.address, ...value };
}
export const decodeEvent = (program, data, options) => decodeDiscriminated(program, data, 'events', options);
export const decodeAccount = (program, data, options) => decodeDiscriminated(program, data, 'accounts', options);
export function decimalAmount(units, decimals = 9) {
  let n = BigInt(units); const negative = n < 0n; if (negative) n = -n;
  const scale = 10n ** BigInt(decimals), fraction = (n % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${n / scale}${fraction ? `.${fraction}` : ''}`;
}
export function eventAuthority(programId) { return PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], new PublicKey(programId))[0].toBase58(); }
function unwrap(tx) { return tx?.result || tx; }
function keyList(tx) {
  const message = tx.transaction.message, keys = (message.accountKeys || message.staticAccountKeys || []).map(pk);
  if (!message.accountKeys?.some(k => k?.source === 'lookupTable')) {
    for (const k of tx.meta?.loadedAddresses?.writable || []) keys.push(pk(k));
    for (const k of tx.meta?.loadedAddresses?.readonly || []) keys.push(pk(k));
  }
  return keys;
}
function instructionProgram(instruction, keys) { return pk(instruction.programId) || keys[instruction.programIdIndex]; }
function instructionAccounts(instruction, keys) { return (instruction.accounts || instruction.accountKeyIndexes || []).map(value => typeof value === 'number' ? keys[value] : pk(value)); }
function allSucceeded(frame) { for (let current = frame; current; current = current.parent) if (current.status !== 'success' || !current.trusted) return false; return true; }

// A response without a message or error status is undecodable. It must never be
// mistaken for a transaction that simply contains no trades.
function undecodable(strict, code, message) {
  const diagnostics = [{ code, message }];
  if (strict) { const error = new Error(`Pump decode coverage is incomplete: ${code}: ${message}`); error.code = 'PUMP_DECODE_INCOMPLETE'; error.diagnostics = diagnostics; throw error; }
  const result = []; Object.defineProperty(result, 'diagnostics', { value: diagnostics }); return result;
}
function venueError(message) { const error = new Error(message); error.code = 'UNRECOGNIZED_TARGET_VENUE'; return error; }

export function extractEvents(input, { signature, strict = false } = {}) {
  const tx = unwrap(input);
  if (!tx?.transaction?.message || !tx.meta || !Object.hasOwn(tx.meta, 'err')) return undecodable(strict, 'UNDECODABLE_TRANSACTION', 'Transaction response lacks a message or metadata err field.');
  if (tx.meta.err !== null) return [];
  signature ||= String(tx.transaction.signatures?.[0] || '');
  const diagnostics = [];
  const diagnostic = (code, message, context = {}) => diagnostics.push({ code, message, ...context });
  const keys = keyList(tx), outer = tx.transaction.message.instructions || tx.transaction.message.compiledInstructions || [];
  const groups = new Map((tx.meta.innerInstructions || []).map(group => [group.index, group.instructions]));
  const visitedOuter = new Set();
  // With log lines, every event is positioned by its log line; without them, by inner index.
  const logPositions = Boolean(tx.meta.logMessages?.length);
  const frames = [], logEvents = [], stack = []; let outerIndex = -1, innerCursor = 0;
  for (let logIndex = 0; logIndex < (tx.meta.logMessages || []).length; logIndex++) {
    const line = tx.meta.logMessages[logIndex];
    if (/log truncated/i.test(line)) diagnostic('TRUNCATED_LOGS', 'Transaction logs are truncated.', { logIndex });
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      const depth = Number(invoke[2]);
      let trusted = true;
      if (depth === 1) {
        // ComputeBudget/precompile instructions can omit invoke log messages.
        const next = outer.findIndex((instruction, index) => index > outerIndex && instructionProgram(instruction, keys) === invoke[1]);
        if (next < 0) { trusted = false; diagnostic('UNMAPPED_INVOCATION', 'Runtime invocation has no matching instruction.', { programId: invoke[1], logIndex }); }
        else { outerIndex = next; visitedOuter.add(next); }
        innerCursor = 0; stack.length = 0;
      }
      if (depth !== stack.length + 1) { diagnostic('INVALID_STACK', 'Runtime invocation stack is incomplete.', { programId: invoke[1], logIndex }); stack.length = 0; continue; }
      let innerInstructionIndex = null;
      if (depth > 1) {
        const instructions = groups.get(outerIndex) || [];
        for (let i = innerCursor; i < instructions.length; i++) {
          if (instructionProgram(instructions[i], keys) === invoke[1] && (!instructions[i].stackHeight || instructions[i].stackHeight === depth)) {
            innerInstructionIndex = i; innerCursor = i + 1; break;
          }
        }
        trusted = stack.at(-1)?.trusted && innerInstructionIndex !== null;
        if (!trusted && IDLS[invoke[1]]) diagnostic('UNMAPPED_INVOCATION', 'Pump CPI has no matching inner instruction.', { programId: invoke[1], logIndex });
      }
      const frame = { programId: invoke[1], depth, parent: stack.at(-1), trusted, status: 'pending', instructionIndex: outerIndex, innerInstructionIndex, logIndex };
      frames.push(frame); stack.push(frame); continue;
    }
    const end = /^Program ([1-9A-HJ-NP-Za-km-z]+) (success|failed:.*)$/.exec(line);
    if (end) {
      const frame = stack.at(-1);
      if (frame?.programId === end[1]) { frame.status = end[2] === 'success' ? 'success' : 'failed'; stack.pop(); }
      else { diagnostic('INVALID_STACK', 'Runtime completion does not match the active invocation.', { programId: end[1], logIndex }); stack.length = 0; }
      continue;
    }
    // A malicious program's `Program log: Program data: ...` is deliberately ignored.
    if (!line.startsWith('Program data: ') || !IDLS[stack.at(-1)?.programId]) continue;
    const frame = stack.at(-1);
    try {
      const raw = Buffer.from(line.slice('Program data: '.length).split(' ')[0], 'base64');
      const decoded = decodeEvent(frame.programId, raw);
      logEvents.push({ ...decoded, rawData: raw.toString('base64'), source: 'log', instructionIndex: outerIndex, logIndex, position: logIndex, frame });
    } catch (error) { diagnostic('UNDECODABLE_EVENT', error.message, { programId: frame.programId, instructionIndex: outerIndex, logIndex }); }
  }
  if (stack.length) diagnostic('INCOMPLETE_LOGS', 'Transaction logs end before runtime invocations complete.');
  if (tx.meta.logMessages?.length) {
    for (let index = 0; index < outer.length; index++) {
      const programId = instructionProgram(outer[index], keys);
      const hasPumpCPI = (groups.get(index) || []).some(instruction => IDLS[instructionProgram(instruction, keys)]);
      if (!visitedOuter.has(index) && (IDLS[programId] || hasPumpCPI)) diagnostic('MISSING_INVOCATION', 'A Pump instruction has no complete matching runtime invocation.', { programId, instructionIndex: index });
    }
  } else if (outer.some(instruction => IDLS[instructionProgram(instruction, keys)]) || [...groups.values()].some(instructions => instructions.some(instruction => IDLS[instructionProgram(instruction, keys)]))) {
    // Metadata cannot establish whether a router caught a failed Pump CPI.
    // The permissive API can recover authenticated self-CPI events for review;
    // a prize observer needs the complete trace before counting real money.
    diagnostic('MISSING_LOGS', 'Pump runtime logs are absent; successful ancestor invocation cannot be verified.');
  }
  const events = logEvents.filter(event => allSucceeded(event.frame));
  const matched = new Set();
  for (const [instructionIndex, instructions] of groups) {
    const invocationStack = [instructionProgram(outer[instructionIndex] || {}, keys)];
    for (let innerInstructionIndex = 0; innerInstructionIndex < instructions.length; innerInstructionIndex++) {
      const instruction = instructions[innerInstructionIndex], programId = instructionProgram(instruction, keys), depth = instruction.stackHeight;
      if (!Number.isInteger(depth) || depth < 2) continue;
      invocationStack.length = depth - 1; const parentProgram = invocationStack[depth - 2]; invocationStack[depth - 1] = programId;
      if (!IDLS[programId] || parentProgram !== programId || !instruction.data) continue;
      const accounts = instructionAccounts(instruction, keys);
      if (accounts[0] !== eventAuthority(programId)) {
        try { if (bytes(instruction.data, 'base58').subarray(0, 8).equals(EVENT_CPI_TAG)) diagnostic('INVALID_EVENT_AUTHORITY', 'Anchor event CPI has an unexpected event authority.', { programId, instructionIndex, innerInstructionIndex }); } catch {}
        continue;
      }
      const frame = frames.find(f => f.instructionIndex === instructionIndex && f.innerInstructionIndex === innerInstructionIndex);
      // Where logs exist, a caught failed CPI or incomplete log trace is not accepted.
      if (tx.meta.logMessages?.length && (!frame || !allSucceeded(frame))) continue;
      try {
        const rawInstruction = bytes(instruction.data, 'base58');
        if (!rawInstruction.subarray(0, 8).equals(EVENT_CPI_TAG)) continue;
        const raw = rawInstruction.subarray(8), rawData = raw.toString('base64'), decoded = decodeEvent(programId, raw);
        const logMatch = events.findIndex((event, index) => !matched.has(index) && event.programId === programId && event.rawData === rawData && event.instructionIndex === instructionIndex);
        if (logMatch >= 0) { matched.add(logMatch); events[logMatch].source = 'log+cpi'; events[logMatch].innerInstructionIndex = innerInstructionIndex; }
        else events.push({ ...decoded, rawData, source: 'cpi', instructionIndex, innerInstructionIndex, position: logPositions ? frame.logIndex : innerInstructionIndex });
      } catch (error) { diagnostic('UNDECODABLE_CPI_EVENT', error.message, { programId, instructionIndex, innerInstructionIndex }); }
    }
  }
  // Order is outer instruction, then one execution position per event. Log and CPI
  // positions are never compared directly: a log line's index and an inner index
  // count different things, so mixing them can invert a router's execution order.
  // Slot and transaction index are constant within one transaction; the caller
  // supplies them, and the round ledger orders events by (slot, transactionIndex, eventIndex).
  events.sort((a, b) => a.instructionIndex - b.instructionIndex || a.position - b.position);
  if (strict && diagnostics.length) {
    const error = new Error(`Pump decode coverage is incomplete: ${diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    error.code = 'PUMP_DECODE_INCOMPLETE'; error.diagnostics = diagnostics; throw error;
  }
  const result = events.map(({ frame, position, ...event }, eventIndex) => ({ ...event, eventIndex, signature, slot: tx.slot, blockTime: tx.blockTime ?? null }));
  Object.defineProperty(result, 'diagnostics', { value: diagnostics }); return result;
}
export const decodeDiagnostics = (tx, options = {}) => extractEvents(tx, { ...options, strict: false }).diagnostics || [];

function poolFor(pools, address) { const pool = pools instanceof Map ? pools.get(address) : pools?.[address]; return pool?.data || pool; }
const integer = value => BigInt(value ?? 0);
function safeMilliseconds(seconds) { const ms = BigInt(seconds) * 1000n; return ms <= BigInt(Number.MAX_SAFE_INTEGER) && ms >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(ms) : null; }

/**
 * Pump `sol_amount`/`quote_amount` is curve consideration excluding charged fees.
 * `grossQuoteAmountUnits` adds protocol and creator fees. buyback_fee is a split
 * of protocol fee and holder_rewards repeats creator fee; neither is added
 * again. Transaction
 * fees, account rent, router tips and unrelated transfers never qualify.
 * PumpSwap's user_quote_amount_in/out is the authoritative actual trade debit/
 * credit. The default `gross` basis compares the actual fee-inclusive buy debit,
 * which is the advertised 0.05 SOL rule. `event` qualification mirrors the
 * captured One Buy site's curve amount, before fees, and must be requested
 * explicitly.
 * Non-SOL quote markets have no lamport value and never meet a SOL minimum.
 */
export function normalizeTrades(input, { mint, pools = {}, eligiblePools, signature, transactionIndex = null, minBuyLamports = '50000000', qualificationBasis = 'gross', excludedWallets = [], strict = false } = {}) {
  if (!mint) throw new Error('A target mint is required.');
  if (!['event', 'gross'].includes(qualificationBasis)) throw new Error('Unknown qualification basis.');
  const threshold = BigInt(minBuyLamports); if (threshold < 0n) throw new Error('Minimum buy must be nonnegative.');
  const excluded = new Set(excludedWallets), eligible = eligiblePools === undefined ? null : new Set(eligiblePools), results = [];
  for (const event of extractEvents(input, { signature, strict })) {
    const raw = event.data; let side, pool = null, quoteMint, tokenUnits, curveQuote, grossQuote, creatorFee;
    if (event.programId === PROGRAMS.pump && event.name === 'TradeEvent') {
      if (raw.mint !== mint) continue;
      if (strict && event.missingFields.includes('creator_fee')) throw new Error('Target Pump event lacks creator-fee data; coverage cannot assume zero fees.');
      side = raw.is_buy ? 'buy' : 'sell'; quoteMint = raw.quote_mint && raw.quote_mint !== ZERO ? raw.quote_mint : NATIVE_MINT;
      tokenUnits = raw.token_amount;
      curveQuote = raw.quote_mint && raw.quote_mint !== ZERO ? integer(raw.quote_amount) : integer(raw.sol_amount);
      creatorFee = integer(raw.creator_fee);
      const chargedFees = integer(raw.fee) + creatorFee;
      grossQuote = side === 'buy' ? curveQuote + chargedFees : curveQuote - chargedFees;
    } else if (event.programId === PROGRAMS.pumpAmm && ['BuyEvent', 'SellEvent'].includes(event.name)) {
      pool = raw.pool; const configuration = poolFor(pools, pool);
      if (!configuration) { if (strict) throw new Error('PumpSwap event references a pool without a verified mint configuration.'); continue; }
      if (configuration.base_mint !== mint) continue;
      // A target-mint trade on any other pool is a different venue. Strict observation
      // blocks rather than dropping it; permissive callers may skip it.
      if (eligible && !eligible.has(pool)) { if (strict) throw venueError(`Target-mint trade on pool ${pool} is outside the observed canonical SOL pool.`); continue; }
      if (strict && event.missingFields.includes('coin_creator_fee')) throw new Error('Target PumpSwap event lacks creator-fee data; coverage cannot assume zero fees.');
      quoteMint = configuration.quote_mint; side = event.name === 'BuyEvent' ? 'buy' : 'sell';
      tokenUnits = side === 'buy' ? raw.base_amount_out : raw.base_amount_in;
      curveQuote = integer(side === 'buy' ? raw.quote_amount_in : raw.quote_amount_out);
      grossQuote = integer(side === 'buy' ? raw.user_quote_amount_in : raw.user_quote_amount_out);
      creatorFee = integer(raw.coin_creator_fee);
    } else continue;
    if (grossQuote < 0n || curveQuote < 0n) { if (strict) throw new Error('Target trade fee accounting produces a negative quote value.'); continue; }
    if (strict && quoteMint !== NATIVE_MINT) throw new Error('Target trade has a non-SOL quote mint; the SOL prize observer cannot value it.');
    const isSOL = quoteMint === NATIVE_MINT, qualification = qualificationBasis === 'gross' ? grossQuote : curveQuote;
    const buyLamports = side === 'buy' && isSOL ? qualification.toString() : null;
    const venue = event.programId === PROGRAMS.pump ? 'curve' : 'amm';
    results.push({
      id: `${event.signature}:${event.eventIndex}`, signature: event.signature, slot: event.slot, transactionIndex,
      eventIndex: event.eventIndex, instructionIndex: event.instructionIndex, innerInstructionIndex: event.innerInstructionIndex ?? null,
      eventName: event.name, programId: event.programId, source: event.source, venue, route: venue,
      mint, pool, quoteMint, side, user: raw.user, timestampSeconds: raw.timestamp,
      timestamp: safeMilliseconds(raw.timestamp) === null ? null : Number(raw.timestamp), timestampMs: safeMilliseconds(raw.timestamp),
      tokenAmountUnits: String(tokenUnits), quoteAmountUnits: curveQuote.toString(), curveQuoteAmountUnits: curveQuote.toString(),
      grossQuoteAmountUnits: grossQuote.toString(), solAmountLamports: isSOL ? curveQuote.toString() : null,
      grossSolAmountLamports: isSOL ? grossQuote.toString() : null,
      creatorFeeUnits: creatorFee.toString(), creatorFeeLamports: isSOL ? creatorFee.toString() : null,
      qualifyingBuyLamports: buyLamports, buyLamports, qualificationBasis,
      qualifies: buyLamports !== null && qualification >= threshold && !excluded.has(raw.user),
      sol: isSOL ? decimalAmount(curveQuote) : null, grossSol: isSOL ? decimalAmount(grossQuote) : null,
      missingFields: event.missingFields, raw,
    });
  }
  return results;
}
export const extractTrades = normalizeTrades;
export const decodeTrades = normalizeTrades;
