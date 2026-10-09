import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { createChain, decodeState, deploymentMode, STATE_SIZE, STATE_MAGIC } from '../chain/client.mjs';

// Every check below fails before any network request or key access, so no RPC is needed.
const PROGRAM = Keypair.generate().publicKey.toBase58();

test('the 1BUYV002 state is 352 bytes and carries the buyback authority at offset 320', () => {
  assert.equal(STATE_SIZE, 352);
  assert.equal(STATE_MAGIC, '1BUYV002');
  const data = Buffer.alloc(STATE_SIZE);
  data.write(STATE_MAGIC, 0, 'utf8');
  const authority = Keypair.generate().publicKey;
  authority.toBuffer().copy(data, 320);
  assert.equal(decodeState(data).buybackAuthority, authority.toBase58());
});

test('the old 320-byte 1BUYV001 layout and any other magic are refused', () => {
  const old = Buffer.alloc(320); old.write('1BUYV001', 0, 'utf8');
  assert.throws(() => decodeState(old), /Unexpected local contract state/);
  const wrongMagic = Buffer.alloc(STATE_SIZE); wrongMagic.write('1BUYV001', 0, 'utf8');
  assert.throws(() => decodeState(wrongMagic), /Unexpected local contract state/);
});

test('DEADLINE_MODE defaults to public and accepts only lab or public', () => {
  const saved = process.env.DEADLINE_MODE;
  delete process.env.DEADLINE_MODE;
  try { assert.equal(deploymentMode(), 'public'); }
  finally { if (saved !== undefined) process.env.DEADLINE_MODE = saved; }
  assert.equal(deploymentMode('lab'), 'lab');
  assert.equal(deploymentMode('public'), 'public');
  for (const value of ['', 'Public', 'mainnet', ' lab', null, 1]) assert.throws(() => deploymentMode(value), /DEADLINE_MODE must be "lab" or "public"/);
});

test('public and lab modes refuse a non-localhost RPC on localnet before any request or key access', async () => {
  const env = { SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com', DEADLINE_PROGRAM_ID: PROGRAM };
  await assert.rejects(() => createChain({ mode: 'public', env }), /localhost Solana RPC/);
  await assert.rejects(() => createChain({ mode: 'lab', env }), /localhost Solana RPC/);
  await assert.rejects(() => createChain({ mode: 'mainnet', env }), /DEADLINE_MODE must be/);
});
