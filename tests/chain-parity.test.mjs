// web/chain.js (browser, real IIFE bundle, vm) against chain/instructions.mjs (server), for many random inputs.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const web3 = require('@solana/web3.js');
import * as S from '../chain/instructions.mjs';

const iife = fs.readFileSync(path.join(ROOT, 'node_modules/@solana/web3.js/lib/index.iife.min.js'), 'utf8');
const ctx = { console, Uint8Array, DataView, TextEncoder, TextDecoder, BigInt, URL, ArrayBuffer, crypto: globalThis.crypto };
ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(`${iife}\n;globalThis.solanaWeb3 = solanaWeb3;`, ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/chain.js'), 'utf8'), ctx);
const B = ctx.DeadlineChain;

test('web/chain.js builds exactly the same instructions, addresses, state decoding, and quotes as chain/instructions.mjs', () => {

  const rnd = () => web3.Keypair.generate().publicKey;
  const u64 = () => BigInt.asUintN(64, (BigInt(Math.floor(Math.random() * 2 ** 32)) << 32n) | BigInt(Math.floor(Math.random() * 2 ** 32))) >> BigInt(Math.floor(Math.random() * 60));
  const hex = d => Buffer.from(d).toString('hex');
  const sig = ix => ({ program: ix.programId.toBase58(), data: hex(ix.data), keys: Array.from(ix.keys, k => `${k.pubkey.toBase58()}:${k.isSigner ? 1 : 0}${k.isWritable ? 1 : 0}`) });
  let checks = 0;
  const same = (a, b, label) => { assert.deepEqual(sig(a), sig(b), label); checks++; };

  for (let i = 0; i < 300; i++) {
    const [programId, payer, mint, pool, creator, treasury, buyback, wallet, winner, ata, authority] = Array.from({ length: 11 }, rnd);
    assert.equal(B.deriveAddresses(programId).state.toBase58(), S.deriveAddresses(programId).state.toBase58());
    assert.equal(B.deriveAddresses(programId).stateBump, S.deriveAddresses(programId).stateBump);
    assert.equal(B.deriveAddresses(programId).programData.toBase58(), S.deriveAddresses(programId).programData.toBase58());
    assert.equal(B.ataAddress(wallet, mint).toBase58(), S.ataAddress(wallet, mint).toBase58());
    same(B.createAtaIdempotentInstruction({ payer, ata, owner: wallet, mint }), S.createAtaIdempotentInstruction({ payer, ata, owner: wallet, mint }), 'ata');
    same(B.initializeInstruction({ programId, payer, mint, pool, creator, treasury, buybackAuthority: buyback }), S.initializeInstruction({ programId, payer, mint, pool, creator, treasury, buybackAuthority: buyback }), 'initialize');
    for (const side of ['buy', 'sell']) {
      const units = u64(), minOut = u64();
      same(B.tradeInstruction({ programId, wallet, mint, pool, userToken: ata, winner, side, units, minOut }), S.tradeInstruction({ programId, wallet, mint, pool, userToken: ata, winner, side, units, minOut }), `trade ${side}`);
    }
    same(B.settleInstruction({ programId, winner }), S.settleInstruction({ programId, winner }), 'settle');
    const amount = u64(), minBurned = u64();
    same(B.buybackInstruction({ programId, authority, mint, pool, winner, amount, minBurned }), S.buybackInstruction({ programId, authority, mint, pool, winner, amount, minBurned }), 'buyback');
    assert.equal(B.buybackInstruction({ programId, authority, mint, pool, winner, amount, minBurned }).data.length, 17);
    // Quotes on random states.
    const state = { virtualSol: 1_000_000_000n + (u64() % 90_000_000_000_000n), virtualTokens: 1_000_000_000n + (u64() % 1_073_000_000_000_000n) };
    const units = 1n + (u64() % 10_000_000_000_000n);
    for (const side of ['buy', 'sell']) assert.deepEqual({ ...B.quoteRaw(state, side, units) }, { ...S.quoteRaw(state, side, units) });
    assert.equal(B.burnQuote(state, units), S.burnQuote(state, units));
    checks += 3;
    for (const leader of [S.ZERO_ADDRESS, null, winner.toBase58()]) {
      const st = { leader, creator: creator.toBase58() };
      assert.equal(B.winnerAccountFor(st), S.winnerAccountFor(st));
    }
  }
  // decodeState on random buffers.
  for (let i = 0; i < 100; i++) {
    const data = new Uint8Array(352).map(() => Math.floor(Math.random() * 256));
    data.set(new TextEncoder().encode('1BUYV002'), 0);
    const a = S.decodeState(data), b = B.decodeState(data);
    assert.deepEqual(Object.keys(b).sort(), Object.keys(a).sort());
    for (const k of Object.keys(a)) assert.equal(b[k], a[k], k);
    checks++;
  }
  assert.equal(B.STATE_SIZE, S.STATE_SIZE); assert.equal(B.MAGIC, S.MAGIC);
  assert.equal(B.TOKEN_PROGRAM_ID.toBase58(), S.TOKEN_PROGRAM_ID.toBase58());
  assert.equal(B.ATA_PROGRAM_ID.toBase58(), S.ATA_PROGRAM_ID.toBase58());
  assert.equal(B.BPF_LOADER_UPGRADEABLE_ID.toBase58(), S.BPF_LOADER_UPGRADEABLE_ID.toBase58());
  // Compute budget instructions against the server helpers.
  for (const [limit, price] of [[200000, 0n], [1, 1n], [1_400_000, 123456789n]]) {
    const server = S.computeBudgetInstructions({ unitLimit: BigInt(limit), microLamports: price });
    const mine = [B.computeUnitLimitInstruction(limit), ...(price > 0n ? [B.computeUnitPriceInstruction(price)] : [])];
    assert.deepEqual(mine.map(sig), server.map(sig));
  }
  assert.ok(checks > 1000, `only ${checks} comparisons ran`);
});
