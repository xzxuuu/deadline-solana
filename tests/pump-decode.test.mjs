import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  PROGRAMS, IDLS, IDL_MANIFEST, NATIVE_MINT, ZERO, base58Encode, base58Decode,
  decodeAccount, decodeEvent, decodeIdlStruct, extractEvents, normalizeTrades, decodeDiagnostics, decimalAmount, eventAuthority,
} from '../pump/decode.mjs';

const MINT = 'ones1kqJL4mDsqExzaVYSgRZK1zAxNFQ8teuFkXAjW6';
const USER = 'aWbabAEcvknyty4e2b3FeWtTcGxdnn5gJ9eF3JerwZQ';
const POOL = '6P6Vsm9doZU6svHYVLR5FDrFu2w5rkEwDXbARg3h1CGe';
const ATTACKER = 'FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9';
const fixture = name => JSON.parse(fs.readFileSync(new URL(`../research/original/${name}`, import.meta.url)));
const findType = (idl, name) => idl.types.find(t => t.name === name).type;

function defaultField(idl, type) {
  if (typeof type === 'string') {
    if (type === 'pubkey') return ZERO; if (type === 'bool') return false; if (type === 'string') return '';
    return 0n;
  }
  if (type.vec) return []; if (type.option) return null;
  if (type.array) return Array.from({ length: type.array[1] }, () => defaultField(idl, type.array[0]));
  const definition = findType(idl, type.defined.name || type.defined);
  if (definition.kind === 'enum') return { variant: definition.variants[0].name };
  return Object.fromEntries(definition.fields.map(f => [f.name, defaultField(idl, f.type)]));
}
function encodedType(idl, type, value) {
  if (typeof type === 'string') {
    const integer = type.match(/^([ui])(8|16|32|64|128|256)$/);
    if (integer) {
      const size = Number(integer[2]) / 8; let n = BigInt(value); if (n < 0n) n += 1n << BigInt(size * 8);
      const data = Buffer.alloc(size); for (let i = 0; i < size; i++) { data[i] = Number(n & 255n); n >>= 8n; } return data;
    }
    if (type === 'bool') return Buffer.from([value ? 1 : 0]); if (type === 'pubkey') return base58Decode(value);
    if (type === 'string') { const data = Buffer.from(value); const size = Buffer.alloc(4); size.writeUInt32LE(data.length); return Buffer.concat([size, data]); }
  }
  if (type.option) return value === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), encodedType(idl, type.option, value)]);
  if (type.vec || type.array) {
    const parts = value.map(v => encodedType(idl, type.vec || type.array[0], v));
    if (type.vec) { const length = Buffer.alloc(4); length.writeUInt32LE(value.length); parts.unshift(length); } return Buffer.concat(parts);
  }
  if (type.defined) {
    const definition = findType(idl, type.defined.name || type.defined);
    if (definition.kind === 'enum') return Buffer.from([definition.variants.findIndex(v => v.name === value.variant)]);
    return Buffer.concat(definition.fields.map(f => encodedType(idl, f.type, value[f.name])));
  }
  throw new Error(`Unsupported test type ${JSON.stringify(type)}`);
}
function encoded(programId, kind, name, overrides = {}, fieldCount) {
  const idl = IDLS[programId], definition = idl[kind].find(e => e.name === name), fields = findType(idl, name).fields;
  const values = Object.fromEntries(fields.map(f => [f.name, defaultField(idl, f.type)]));
  Object.assign(values, overrides);
  return Buffer.concat([Buffer.from(definition.discriminator), ...fields.slice(0, fieldCount ?? fields.length).map(f => encodedType(idl, f.type, values[f.name]))]);
}
function transaction(programId, raw, { cpi = false, logs = true, parent = programId, authority = eventAuthority(programId) } = {}) {
  const cpiRaw = Buffer.concat([Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]), raw]);
  return { slot: 123, blockTime: 1790936101, transaction: { signatures: ['5'.repeat(88)], message: {
    accountKeys: [], instructions: [{ programId: parent, accounts: [] }],
  } }, meta: { err: null, innerInstructions: cpi ? [{ index: 0, instructions: [{ programId, stackHeight: 2, accounts: [authority], data: base58Encode(cpiRaw) }] }] : [],
    logMessages: logs ? [`Program ${parent} invoke [1]`, `Program data: ${raw.toString('base64')}`, ...(cpi ? [`Program ${programId} invoke [2]`, `Program ${programId} success`] : []), `Program ${parent} success`] : null } };
}

test('Official IDLs are pinned to one immutable commit and verified by SHA256', () => {
  assert.match(IDL_MANIFEST.commit, /^[0-9a-f]{40}$/);
  for (const [name, source] of Object.entries(IDL_MANIFEST.idls)) {
    assert.ok(source.source.includes(IDL_MANIFEST.commit));
    const bytes = fs.readFileSync(new URL(`../research/pump-current/${name}.json`, import.meta.url));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), source.sha256);
    assert.equal(IDLS[source.programId].address, source.programId);
  }
});

test('Captured router CPI buy decodes once with exact fields, ordering, and fee basis', () => {
  const tx = fixture('buy-tx.json'), events = extractEvents(tx), trades = normalizeTrades(tx, { mint: MINT, transactionIndex: 267 });
  assert.equal(events.length, 1); assert.equal(events[0].source, 'log+cpi'); assert.equal(events[0].name, 'TradeEvent');
  assert.equal(trades.length, 1); const trade = trades[0];
  assert.equal(trade.solAmountLamports, '1018095839'); assert.equal(trade.creatorFeeLamports, '3054288');
  assert.equal(trade.tokenAmountUnits, '30091329015647'); assert.equal(trade.timestampSeconds, '1790936101');
  assert.equal(trade.slot, 452580167); assert.equal(trade.transactionIndex, 267); assert.equal(trade.instructionIndex, 1);
  assert.equal(trade.innerInstructionIndex, 7); assert.equal(trade.user, USER); assert.equal(trade.qualifies, true);
  assert.equal(trade.quoteMint, NATIVE_MINT); assert.equal(trade.route, 'curve');
  // The default basis is gross, the advertised fee-inclusive rule. The curve amount needs an explicit event basis.
  assert.equal(trade.qualificationBasis, 'gross'); assert.equal(trade.buyLamports, '1030822038');
  assert.equal(normalizeTrades(tx, { mint: MINT, qualificationBasis: 'event' })[0].buyLamports, '1018095839');
  assert.equal(trade.grossQuoteAmountUnits, '1030822038'); assert.equal(trade.grossSol, '1.030822038');
  // Runtime transfers demonstrate buyback_fee splits fee; it is not added twice.
  const transfers = tx.result.meta.innerInstructions.flatMap(g => g.instructions).filter(i => i.program === 'system' && i.parsed?.type === 'transfer');
  const destinations = new Set([POOL, 'CzjAYRkH4z5mEV9ehAmTv7cQ7FTLQ299CPpGbehTYxEE',
    'EHAAiTxcdDwQ3U4bU6YcMsQGaekdzLS3B5SmYo46kJtL', '9rPYyANsfQZw3DnDmKE3YCQF5E8oD89UXoHn9JFEhJUz']);
  const actualDebit = transfers.filter(i => destinations.has(i.parsed.info.destination)).reduce((sum, i) => sum + BigInt(i.parsed.info.lamports), 0n);
  assert.equal(trade.grossQuoteAmountUnits, actualDebit.toString());
  assert.equal(normalizeTrades(tx, { mint: MINT, qualificationBasis: 'gross' })[0].buyLamports, '1030822038');
  assert.equal(normalizeTrades(tx, { mint: MINT, excludedWallets: [USER] })[0].qualifies, false);
  assert.equal(normalizeTrades(tx, { mint: MINT, strict: true })[0].creatorFeeLamports, '3054288');
  assert.deepEqual(normalizeTrades(tx, { mint: ZERO }), []);
  assert.doesNotThrow(() => JSON.stringify(trades));
});

test('Captured fee distribution is a nontrade event and its sharing route decodes', () => {
  const tx = fixture('payout-tx.json'), events = extractEvents(tx);
  assert.equal(events.length, 1); assert.equal(events[0].name, 'DistributeCreatorFeesEvent');
  assert.equal(events[0].source, 'log+cpi'); assert.equal(events[0].data.distributed, '10630857');
  assert.deepEqual(normalizeTrades(tx, { mint: MINT }), []);
  const accounts = fixture('accounts.json').result.value;
  const sharing = decodeAccount(PROGRAMS.pumpFees, accounts[2]);
  assert.equal(sharing.name, 'SharingConfig'); assert.equal(sharing.data.status.variant, 'Active');
  assert.equal(sharing.data.admin_revoked, true); assert.equal(sharing.data.mint, MINT);
  assert.deepEqual(sharing.data.shareholders, [{ address: '8RR9GwNV4eHaX8N2kTwHsSyfCH9Jzvzuk3ktm3XxfVzf', share_bps: 10000 }]);
  const curve = decodeAccount(PROGRAMS.pump, accounts[3]);
  assert.equal(curve.data.virtual_quote_reserves, '30000000007'); assert.equal(curve.data.virtual_token_reserves, '1073000000000000');
});

test('Older exact event prefixes default appended fields without hiding partial fields', () => {
  const raw = encoded(PROGRAMS.pump, 'events', 'TradeEvent', {
    mint: MINT, user: USER, is_buy: true, sol_amount: 50000000n, token_amount: 12345n, timestamp: 1790936101n,
  }, 10);
  const event = decodeEvent(PROGRAMS.pump, raw);
  assert.ok(event.missingFields.includes('creator_fee')); assert.equal(event.data.creator_fee, '0');
  assert.equal(event.data.quote_mint, ZERO); assert.equal(event.data.holder_rewards, '0');
  const trade = normalizeTrades(transaction(PROGRAMS.pump, raw), { mint: MINT })[0];
  assert.equal(trade.buyLamports, '50000000'); assert.equal(trade.qualifies, true);
  assert.throws(() => normalizeTrades(transaction(PROGRAMS.pump, raw), { mint: MINT, strict: true }), /lacks creator-fee data/);
  assert.throws(() => decodeEvent(PROGRAMS.pump, raw.subarray(0, -1)), /Truncated/);
  assert.throws(() => decodeEvent(PROGRAMS.pump, Buffer.concat([raw, Buffer.alloc(1)])), /Truncated/);
  const legacyCurve = encoded(PROGRAMS.pump, 'accounts', 'BondingCurve', { virtual_quote_reserves: 30000000000n }, 6);
  const curve = decodeAccount(PROGRAMS.pump, legacyCurve); assert.equal(curve.data.creator, ZERO); assert.equal(curve.data.is_holder_reward, false);
});

test('Wide signed values, options, vectors, arrays, and enums preserve Borsh values', () => {
  const idl = { types: [
    { name: 'Choice', type: { kind: 'enum', variants: [{ name: 'One' }, { name: 'Two' }] } },
    { name: 'Check', type: { kind: 'struct', fields: [
      { name: 'wide', type: 'u128' }, { name: 'signed', type: 'i128' }, { name: 'maybe', type: { option: 'u64' } },
      { name: 'vector', type: { vec: 'u64' } }, { name: 'array', type: { array: ['u16', 2] } },
      { name: 'choice', type: { defined: { name: 'Choice' } } },
    ] } },
  ] };
  const value = { wide: 2n ** 127n + 17n, signed: -(2n ** 100n), maybe: 2n ** 63n + 1n,
    vector: [18446744073709551615n], array: [15, 22], choice: { variant: 'Two' } };
  const data = encodedType(idl, { defined: { name: 'Check' } }, value);
  const decoded = decodeIdlStruct(idl, 'Check', data).data;
  assert.equal(decoded.wide, value.wide.toString()); assert.equal(decoded.signed, value.signed.toString());
  assert.equal(decoded.maybe, value.maybe.toString()); assert.deepEqual(decoded.vector, ['18446744073709551615']);
  assert.deepEqual(decoded.array, [15, 22]); assert.equal(decoded.choice.variant, 'Two');
  assert.equal(decimalAmount('18446744073709551615', 9), '18446744073.709551615');
  assert.equal(decimalAmount('-100', 9), '-0.0000001');
});

test('Only successful correct-program runtime frames and authenticated self CPI count', () => {
  const raw = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, is_buy: true, sol_amount: 60000000n, timestamp: 1790936101n });
  const valid = transaction(PROGRAMS.pump, raw, { cpi: true }); assert.equal(extractEvents(valid).length, 1);
  const failed = structuredClone(valid); failed.meta.err = { InstructionError: [0, 'Custom'] }; assert.deepEqual(extractEvents(failed), []);
  const spoof = transaction(ATTACKER, raw);
  spoof.meta.logMessages.splice(1, 0, `Program log: Program ${PROGRAMS.pump} invoke [2]`, `Program log: Program data: ${raw.toString('base64')}`);
  assert.deepEqual(extractEvents(spoof), []);
  const caughtFailure = transaction(PROGRAMS.pump, raw);
  caughtFailure.transaction.message.instructions[0].programId = ATTACKER;
  caughtFailure.meta.logMessages = [`Program ${ATTACKER} invoke [1]`, `Program ${PROGRAMS.pump} invoke [2]`,
    `Program data: ${raw.toString('base64')}`, `Program ${PROGRAMS.pump} failed: custom program error: 0x1`, `Program ${ATTACKER} success`];
  assert.deepEqual(extractEvents(caughtFailure), []);
  assert.equal(extractEvents(transaction(PROGRAMS.pump, raw, { cpi: true, logs: false })).length, 1);
  assert.deepEqual(extractEvents(transaction(PROGRAMS.pump, raw, { cpi: true, logs: false, authority: ZERO })), []);
  assert.deepEqual(extractEvents(transaction(PROGRAMS.pump, raw, { cpi: true, logs: false, parent: ATTACKER })), []);
});

test('Repeated identical emissions retain individual event identities without log/CPI duplicates', () => {
  const raw = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, is_buy: true, sol_amount: 60000000n, timestamp: 1790936101n });
  const tx = transaction(PROGRAMS.pump, raw, { cpi: true });
  tx.meta.innerInstructions[0].instructions.push(structuredClone(tx.meta.innerInstructions[0].instructions[0]));
  tx.meta.logMessages.splice(-1, 0, `Program data: ${raw.toString('base64')}`, `Program ${PROGRAMS.pump} invoke [2]`, `Program ${PROGRAMS.pump} success`);
  const trades = normalizeTrades(tx, { mint: MINT }); assert.equal(trades.length, 2);
  assert.notEqual(trades[0].id, trades[1].id); assert.deepEqual(trades.map(t => t.source), ['log+cpi', 'log+cpi']);
});

test('PumpSwap buys and sells use verified pool mint and actual user quote amounts', () => {
  const pools = { [POOL]: { base_mint: MINT, quote_mint: NATIVE_MINT } };
  const buyRaw = encoded(PROGRAMS.pumpAmm, 'events', 'BuyEvent', { timestamp: 1790936101n, pool: POOL, user: USER,
    base_amount_out: 1234000n, quote_amount_in: 49000000n, user_quote_amount_in: 50100000n,
    coin_creator_fee: 147000n, virtual_quote_reserves: -(2n ** 80n) });
  const tx = transaction(PROGRAMS.pumpAmm, buyRaw);
  assert.deepEqual(normalizeTrades(tx, { mint: MINT }), []);
  // The default is gross: this 50,100,000-lamport fee-inclusive debit meets the 0.05 SOL rule. The curve amount is 49,000,000.
  const defaultBasis = normalizeTrades(tx, { mint: MINT, pools })[0]; assert.equal(defaultBasis.qualificationBasis, 'gross'); assert.equal(defaultBasis.qualifies, true);
  const eventBasis = normalizeTrades(tx, { mint: MINT, pools, qualificationBasis: 'event' })[0]; assert.equal(eventBasis.qualifies, false);
  const grossBasis = normalizeTrades(tx, { mint: MINT, pools, qualificationBasis: 'gross' })[0];
  assert.equal(grossBasis.qualifies, true); assert.equal(grossBasis.buyLamports, '50100000');
  assert.equal(grossBasis.creatorFeeLamports, '147000'); assert.equal(grossBasis.route, 'amm');
  assert.equal(grossBasis.raw.virtual_quote_reserves, (-(2n ** 80n)).toString());
  const sellRaw = encoded(PROGRAMS.pumpAmm, 'events', 'SellEvent', { timestamp: 1790936101n, pool: POOL, user: USER,
    base_amount_in: 1000000n, quote_amount_out: 30000000n, user_quote_amount_out: 29800000n, coin_creator_fee: 90000n });
  const sold = normalizeTrades(transaction(PROGRAMS.pumpAmm, sellRaw), { mint: MINT, pools })[0];
  assert.equal(sold.side, 'sell'); assert.equal(sold.grossSolAmountLamports, '29800000');
  assert.equal(sold.qualifies, false); assert.equal(sold.buyLamports, null);
  const nonSOL = normalizeTrades(tx, { mint: MINT, pools: { [POOL]: { base_mint: MINT, quote_mint: MINT } }, qualificationBasis: 'gross' })[0];
  assert.equal(nonSOL.solAmountLamports, null); assert.equal(nonSOL.creatorFeeLamports, null); assert.equal(nonSOL.qualifies, false);
  assert.deepEqual(normalizeTrades(tx, { mint: MINT, pools: { [POOL]: { base_mint: ZERO, quote_mint: NATIVE_MINT } } }), []);
});

test('Raw compiled instructions resolve loaded addresses for router self-CPI events', () => {
  const raw = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, is_buy: true, sol_amount: 50000000n, timestamp: 1790936101n });
  const tx = transaction(PROGRAMS.pump, raw, { cpi: true, logs: false });
  tx.transaction.message.accountKeys = [PROGRAMS.pump];
  tx.meta.loadedAddresses = { writable: [], readonly: [eventAuthority(PROGRAMS.pump)] };
  tx.transaction.message.instructions = [{ programIdIndex: 0, accounts: [] }];
  const instruction = tx.meta.innerInstructions[0].instructions[0];
  delete instruction.programId; instruction.programIdIndex = 0; instruction.accounts = [1];
  assert.equal(extractEvents(tx).length, 1);
  assert.deepEqual(base58Decode(base58Encode(Buffer.from([0, 0, 7, 255]))), Buffer.from([0, 0, 7, 255]));
  assert.throws(() => base58Decode('0OIl'), /base58/);
});

test('Silent ComputeBudget instructions preserve actual top-level instruction indices', () => {
  const raw = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, is_buy: true, sol_amount: 50000000n, timestamp: 1790936101n });
  const tx = transaction(PROGRAMS.pump, raw, { cpi: true });
  tx.transaction.message.instructions.unshift({ programId: 'ComputeBudget111111111111111111111111111111', accounts: [] },
    { programId: 'ComputeBudget111111111111111111111111111111', accounts: [] });
  tx.meta.innerInstructions[0].index = 2;
  const events = extractEvents(tx, { strict: true });
  assert.equal(events.length, 1); assert.equal(events[0].instructionIndex, 2); assert.equal(events[0].source, 'log+cpi');
});

test('Strict decoding exposes malformed or unsupported coverage instead of silently dropping it', () => {
  const raw = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, is_buy: true, sol_amount: 50000000n, timestamp: 1790936101n });
  const malformed = transaction(PROGRAMS.pump, raw.subarray(0, 20));
  assert.equal(decodeDiagnostics(malformed)[0].code, 'UNDECODABLE_EVENT');
  assert.throws(() => normalizeTrades(malformed, { mint: MINT, strict: true }), error => error.code === 'PUMP_DECODE_INCOMPLETE');
  const unknown = transaction(PROGRAMS.pump, Buffer.alloc(32, 255));
  assert.throws(() => extractEvents(unknown, { strict: true }), /Unknown events discriminator/);
  const truncated = transaction(PROGRAMS.pump, raw, { cpi: true });
  truncated.meta.logMessages.push('Log truncated');
  assert.throws(() => extractEvents(truncated, { strict: true }), /TRUNCATED_LOGS/);
  const missingLogs = transaction(PROGRAMS.pump, raw, { cpi: true, logs: false });
  assert.equal(extractEvents(missingLogs).length, 1);
  assert.equal(decodeDiagnostics(missingLogs)[0].code, 'MISSING_LOGS');
  assert.throws(() => extractEvents(missingLogs, { strict: true }), /MISSING_LOGS/);
  const ambiguousRepeated = transaction(PROGRAMS.pump, raw);
  ambiguousRepeated.transaction.message.instructions.push({ programId: PROGRAMS.pump, accounts: [] });
  assert.throws(() => extractEvents(ambiguousRepeated, { strict: true }), /MISSING_INVOCATION/);
  // Unread bytes after a pinned event layout mean an unknown layout. They are not skipped.
  const trailingBytes = Buffer.concat([raw, Buffer.from([10, 11, 12])]);
  assert.throws(() => decodeEvent(PROGRAMS.pump, trailingBytes), /Unknown event layout: 3 trailing bytes/);
  const futureTail = transaction(PROGRAMS.pump, trailingBytes);
  assert.throws(() => extractEvents(futureTail, { strict: true }), /UNDECODABLE_EVENT/);
  assert.deepEqual(extractEvents(futureTail), [], 'Permissive decoding drops the unknown layout and records a diagnostic.');
  assert.equal(decodeDiagnostics(futureTail)[0].code, 'UNDECODABLE_EVENT');
  const nonSOL = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, timestamp: 1790936101n,
    is_buy: true, quote_mint: POOL, quote_amount: 60000000n });
  assert.throws(() => normalizeTrades(transaction(PROGRAMS.pump, nonSOL), { mint: MINT, strict: true }), /non-SOL/);
});

test('A transaction response without a message or error status is undecodable, never zero trades', () => {
  const raw = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, is_buy: true, sol_amount: 50000000n, timestamp: 1790936101n });
  const noMessage = transaction(PROGRAMS.pump, raw); delete noMessage.transaction.message;
  assert.equal(decodeDiagnostics(noMessage)[0].code, 'UNDECODABLE_TRANSACTION');
  assert.throws(() => extractEvents(noMessage, { strict: true }), error => error.code === 'PUMP_DECODE_INCOMPLETE');
  assert.throws(() => normalizeTrades(noMessage, { mint: MINT, strict: true }), error => error.code === 'PUMP_DECODE_INCOMPLETE');
  const noErr = transaction(PROGRAMS.pump, raw); delete noErr.meta.err;
  assert.equal(decodeDiagnostics(noErr)[0].code, 'UNDECODABLE_TRANSACTION');
  assert.throws(() => normalizeTrades(noErr, { mint: MINT, strict: true }), error => error.code === 'PUMP_DECODE_INCOMPLETE');
  const failed = transaction(PROGRAMS.pump, raw, { cpi: true }); failed.meta.err = { InstructionError: [0, 'Custom'] };
  assert.deepEqual(extractEvents(failed, { strict: true }), [], 'A genuinely failed transaction stays a decoded, empty result.');
  assert.deepEqual(decodeDiagnostics(failed), []);
});

test('Log-line and self-CPI events share one execution order within an instruction', () => {
  const logged = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: USER, is_buy: true, sol_amount: 60000000n, timestamp: 1790936101n });
  const cpiOnly = encoded(PROGRAMS.pump, 'events', 'TradeEvent', { mint: MINT, user: ATTACKER, is_buy: true, sol_amount: 70000000n, timestamp: 1790936101n });
  const cpiRaw = Buffer.concat([Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]), cpiOnly]);
  // The log line (position 1) executes before the later self-CPI frame (log position 2).
  // Its inner index is 0, so mixing positions would wrongly place the CPI first.
  const tx = { slot: 123, blockTime: 1790936101, transaction: { signatures: ['6'.repeat(88)], message: {
    accountKeys: [], instructions: [{ programId: PROGRAMS.pump, accounts: [] }] } },
  meta: { err: null, innerInstructions: [{ index: 0, instructions: [{ programId: PROGRAMS.pump, stackHeight: 2, accounts: [eventAuthority(PROGRAMS.pump)], data: base58Encode(cpiRaw) }] }],
    logMessages: [`Program ${PROGRAMS.pump} invoke [1]`, `Program data: ${logged.toString('base64')}`, `Program ${PROGRAMS.pump} invoke [2]`, `Program ${PROGRAMS.pump} success`, `Program ${PROGRAMS.pump} success`] } };
  const events = extractEvents(tx, { strict: true });
  assert.deepEqual(events.map(event => event.data.sol_amount), ['60000000', '70000000']);
  assert.deepEqual(events.map(event => event.source), ['log', 'cpi']);
  assert.deepEqual(events.map(event => event.eventIndex), [0, 1]);
});
