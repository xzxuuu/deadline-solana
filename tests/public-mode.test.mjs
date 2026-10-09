// Public mode against a fake JSON-RPC node. Nothing here needs a validator, and nothing here can sign or broadcast. The
// checks prove the public build generates and reads no keys, refuses every signing path, works against a remote (https)
// RPC end to end, and never writes a key file.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';
import { createChain } from '../chain/client.mjs';
import { GENESIS_HASHES } from '../chain/network.mjs';
import { indexLedger, newLedgerCache } from '../server/indexer.mjs';
import { startMarket, spawnNode } from './fake-rpc.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-public-mode-'));
const READS = new Set(['getVersion', 'getGenesisHash', 'getAccountInfo', 'getMultipleAccounts', 'getMinimumBalanceForRentExemption', 'getSignaturesForAddress']);
const market = await startMarket();
after(async () => { await market.rpc.stop(); fs.rmSync(scratch, { recursive: true, force: true }); });
const localnetEnv = { SOLANA_RPC_URL: market.rpc.url, DEADLINE_PROGRAM_ID: market.programId, DEADLINE_LOCAL_DIR: scratch };
const listFiles = () => (fs.existsSync(scratch) ? fs.readdirSync(scratch, { recursive: true }).sort() : []);

test('public mode is the default, and it loads, generates, and funds no keys', async () => {
  const chain = await createChain({ env: localnetEnv });
  assert.equal(chain.mode, 'public');
  assert.deepEqual(chain.keys, []);
  assert.equal(chain.buybackKey, null);
  assert.equal(chain.buybackAddress, null);
  assert.equal(chain.keeperAddress, null);
  assert.equal(chain.programId.toBase58(), market.programId);
  assert.deepEqual(listFiles(), [], 'Public mode must not create or modify any file, least of all a key.');
  await chain.status();
  assert.ok(market.rpc.calls.every(method => READS.has(method)), `Only reads are allowed: ${[...new Set(market.rpc.calls)].join(', ')}`);
});

test('public mode refuses every signing path before any key or transaction is involved', async () => {
  const chain = await createChain({ mode: 'public', env: localnetEnv });
  const stranger = Keypair.generate();
  await assert.rejects(() => chain.trade({ side: 'buy', amount: '0.05' }), /disabled in public mode/);
  await assert.rejects(() => chain.buyback({}), /disabled in public mode/);
  await assert.rejects(() => chain.settle({}), /disabled in public mode/);
  await assert.rejects(() => chain.fund({}), /disabled in public mode/);
  await assert.rejects(() => chain.airdropAddress({ address: stranger.publicKey.toBase58(), sol: 1 }), /disabled in public mode/);
  await assert.rejects(() => chain.relay('AAAA'), /disabled in public mode/);
  assert.throws(() => chain.sendInstruction([], stranger), /disabled in public mode/);
  assert.throws(() => chain.makeInstruction(1, []), /disabled in public mode/);
  assert.equal(typeof chain.settleExpired, 'function', 'The keeper settles through settleExpired, which takes its own payer.');
  assert.ok(market.rpc.calls.every(method => READS.has(method)), 'A refused call must not reach the RPC with a write.');
  assert.equal(market.rpc.count('sendTransaction'), 0);
});

test('public mode needs DEADLINE_PROGRAM_ID, and refuses to start without it', async () => {
  const env = { ...localnetEnv }; delete env.DEADLINE_PROGRAM_ID;
  await assert.rejects(() => createChain({ mode: 'public', env }), /DEADLINE_PROGRAM_ID/);
});

test('the keeper connection loads no key in either mode, even when key files exist', async () => {
  const decoy = path.join(scratch, 'keys');
  fs.mkdirSync(decoy, { recursive: true });
  for (const name of ['trader-a', 'creator', 'treasury', 'buyback']) fs.writeFileSync(path.join(decoy, `${name}.json`), JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  const before = listFiles();
  for (const mode of ['public', 'lab']) {
    const chain = await createChain({ mode, keeperOnly: true, env: { ...localnetEnv, DEADLINE_MODE: mode } });
    assert.deepEqual(chain.keys, []);
    assert.equal(chain.buybackKey, null);
    assert.equal(chain.keeperAddress, null);
    await assert.rejects(() => chain.trade({ side: 'buy', amount: '0.05' }), /disabled in/);
    await assert.rejects(() => chain.buyback({}), /disabled in/);
    assert.equal(typeof chain.settleExpired, 'function');
  }
  assert.deepEqual(listFiles(), before, 'The keeper connection must not create a key.');
  fs.rmSync(decoy, { recursive: true, force: true });
});

test('public mode works end to end against a remote https RPC: state, market, indexer, no key file, no leaked URL', async () => {
  const secret = 'PROVIDERKEY0123456789abcdef';
  const rpc = market.rpc;
  const savedGenesis = rpc.genesisHash;
  rpc.genesisHash = GENESIS_HASHES['mainnet-beta'];
  const calls = rpc.calls.length;
  try {
    const env = { DEADLINE_MODE: 'public', DEADLINE_NETWORK: 'mainnet-beta', SOLANA_RPC_URL: `https://rpc.example.com/v2/${secret}`, DEADLINE_PROGRAM_ID: market.programId, DEADLINE_LOCAL_DIR: scratch, PRIORITY_FEE_MICROLAMPORTS: '1500' };
    const chain = await createChain({ env, fetchImpl: rpc.fetch });
    assert.equal(chain.config.network, 'mainnet-beta');
    const status = await chain.status();
    assert.equal(status.network, 'mainnet-beta');
    assert.equal(status.chain, 'solana:mainnet');
    assert.equal(status.rpcUrl, 'https://rpc.example.com/');
    assert.equal(status.programId, market.programId);
    assert.equal(status.mint, market.keys.mint.publicKey.toBase58());
    assert.equal(status.buybackAuthority, market.keys.buyback.publicKey.toBase58());
    assert.deepEqual(status.wallets, []);
    assert.ok(!JSON.stringify(status).includes(secret), 'The status must carry only the redacted RPC label.');
    assert.equal(status.raw.state.virtualSol, 30_000_000_000n);
    assert.equal(status.raw.poolTokens, 1_000_000_000_000_000n);
    assert.ok(!Object.keys(status).includes('raw'), 'The raw integers are not enumerable, so a JSON payload never carries bigints.');
    // The indexer pages signatures through the same connection, for a market with no history yet.
    const result = await indexLedger(chain, status, {}, newLedgerCache());
    assert.equal(result.complete, true);
    assert.deepEqual(result.trades, []);
    assert.ok(rpc.calls.slice(calls).every(method => READS.has(method)), 'Only reads reach the remote RPC.');
    assert.deepEqual(listFiles().filter(name => name.includes('keys')), [], 'No key file is written.');
  } finally { rpc.genesisHash = savedGenesis; }
});

test('chain/setup.mjs refuses outside the lab, and a lab refusal prints its message without a stack trace', async () => {
  // Neither run reaches a network: the mode and the RPC rules are checked before any request.
  const publicRun = spawnNode(['chain/setup.mjs'], { DEADLINE_MODE: 'public', DEADLINE_LOCAL_DIR: scratch });
  assert.equal(await publicRun.exit, 1);
  assert.match(publicRun.output, /Run it with DEADLINE_MODE=lab/);
  assert.doesNotMatch(publicRun.output, /\n\s+at /, 'No stack trace.');
  const remote = spawnNode(['chain/setup.mjs'], { DEADLINE_MODE: 'lab', DEADLINE_LOCAL_DIR: scratch, SOLANA_RPC_URL: 'https://rpc.example.com/key' });
  assert.equal(await remote.exit, 1);
  assert.match(remote.output, /Lab mode accepts only a localhost Solana RPC/);
  assert.deepEqual(listFiles(), [], 'Neither refusal creates a file, least of all a key.');
});
