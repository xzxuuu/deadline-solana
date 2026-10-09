// A saved market is reused only when its setup finished: the full supply in the pool, and no mint authority left.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, PublicKey } from '@solana/web3.js';
import * as official from '@solana/spl-token';
import { reusableMarket } from '../chain/client.mjs';
import { TOKEN_PROGRAM_ID } from '../chain/instructions.mjs';

const TOTAL = 1_000_000_000_000_000n;
const programId = Keypair.generate().publicKey;
const key = () => Keypair.generate().publicKey;

// Encoded with the official layouts, so the reader is checked against the on-chain format.
function mintData({ supply = TOTAL, mintAuthority = null, initialized = true } = {}) {
  const data = Buffer.alloc(official.MintLayout.span);
  official.MintLayout.encode({
    mintAuthorityOption: mintAuthority ? 1 : 0, mintAuthority: mintAuthority ?? PublicKey.default, supply, decimals: 6,
    isInitialized: initialized, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default,
  }, data);
  return data;
}
function accountData(amount = TOTAL) {
  const data = Buffer.alloc(official.AccountLayout.span);
  official.AccountLayout.encode({
    mint: key(), owner: key(), amount, delegateOption: 0, delegate: PublicKey.default, state: 1,
    isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default,
  }, data);
  return data;
}
// A stand-in for the RPC connection that serves the given accounts and nothing else.
function connectionWith(entries) {
  const accounts = new Map(entries.map(([address, owner, data]) => [address.toBase58(), { owner, data }]));
  return { getAccountInfo: async address => accounts.get(address.toBase58()) ?? null };
}
async function reuse({ mint = mintData(), pool = accountData(), mintOwner = TOKEN_PROGRAM_ID, saved = null, program = programId } = {}) {
  const mintAddress = key(), poolAddress = key();
  const connection = connectionWith([[mintAddress, mintOwner, mint], [poolAddress, TOKEN_PROGRAM_ID, pool]]);
  return reusableMarket(connection, saved ?? { programId: programId.toBase58(), mint: mintAddress.toBase58(), pool: poolAddress.toBase58() }, program);
}

test('a finished market is reused: the full supply is in the pool and no mint authority remains', async () => {
  assert.equal(await reuse(), true);
});

test('a market whose mint still has an authority is not reused', async () => {
  assert.equal(await reuse({ mint: mintData({ mintAuthority: key() }) }), false);
});

test('a market with a partial supply is not reused', async () => {
  assert.equal(await reuse({ mint: mintData({ supply: TOTAL - 1n }) }), false);
  assert.equal(await reuse({ pool: accountData(TOTAL / 2n) }), false);
});

test('a mint that is not initialized, or belongs to another program, is not reused', async () => {
  assert.equal(await reuse({ mint: mintData({ initialized: false }) }), false);
  assert.equal(await reuse({ mintOwner: key() }), false);
});

test('a market saved for another program is not reused, and a missing account is not an error', async () => {
  assert.equal(await reuse({ program: key() }), false);
  const connection = connectionWith([]);
  assert.equal(await reusableMarket(connection, { programId: programId.toBase58(), mint: key().toBase58(), pool: key().toBase58() }, programId), false);
  assert.equal(await reusableMarket(connection, null, programId), false);
});
