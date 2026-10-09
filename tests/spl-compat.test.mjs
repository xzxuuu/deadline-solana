// The token helpers in chain/spl.mjs must produce and read exactly what @solana/spl-token does. The runtime does not load that
// package, so these tests are the check that the hand-written encoders and decoders stay byte for byte correct.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import * as official from '@solana/spl-token';
import * as own from '../chain/spl.mjs';
import { ATA_PROGRAM_ID } from '../chain/instructions.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const key = () => Keypair.generate().publicKey;

// Two instructions are the same when their program, account list (address, signer and writable flags) and data match.
function sameInstruction(actual, expected) {
  assert.equal(actual.programId.toBase58(), expected.programId.toBase58());
  const flags = keys => keys.map(k => [k.pubkey.toBase58(), k.isSigner, k.isWritable]);
  assert.deepEqual(flags(actual.keys), flags(expected.keys));
  assert.equal(Buffer.from(actual.data).toString('hex'), Buffer.from(expected.data).toString('hex'));
}

test('the program ids, sizes, and authority numbers match the official package', () => {
  assert.equal(own.TOKEN_PROGRAM_ID.toBase58(), official.TOKEN_PROGRAM_ID.toBase58());
  assert.equal(own.TOKEN_2022_PROGRAM_ID.toBase58(), official.TOKEN_2022_PROGRAM_ID.toBase58());
  assert.equal(own.ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), official.ASSOCIATED_TOKEN_PROGRAM_ID.toBase58());
  for (const name of Object.keys(own.AuthorityType)) assert.equal(own.AuthorityType[name], official.AuthorityType[name], name);
  assert.equal(own.MINT_SIZE, official.MintLayout.span);
  assert.equal(own.TOKEN_ACCOUNT_SIZE, official.AccountLayout.span);
});

test('associated token addresses match for wallets, off-curve owners, and Token-2022', () => {
  for (let i = 0; i < 25; i++) {
    const mint = key(), owner = key();
    assert.equal(own.getAssociatedTokenAddress(mint, owner).toBase58(), official.getAssociatedTokenAddressSync(mint, owner, true).toBase58());
    assert.equal(
      own.getAssociatedTokenAddress(mint, owner, own.TOKEN_2022_PROGRAM_ID).toBase58(),
      official.getAssociatedTokenAddressSync(mint, owner, true, official.TOKEN_2022_PROGRAM_ID).toBase58(),
    );
  }
  // The state PDA is off the curve, so only the off-curve path derives its account.
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from('onebuy-state')], ATA_PROGRAM_ID);
  const mint = key();
  assert.equal(own.getAssociatedTokenAddress(mint, pda).toBase58(), official.getAssociatedTokenAddressSync(mint, pda, true).toBase58());
});

test('the idempotent associated-account instruction matches', () => {
  const payer = key(), owner = key(), mint = key();
  const ata = own.getAssociatedTokenAddress(mint, owner);
  sameInstruction(
    own.createAtaIdempotentInstruction({ payer, ata, owner, mint }),
    official.createAssociatedTokenAccountIdempotentInstruction(payer, ata, owner, mint, official.TOKEN_PROGRAM_ID),
  );
});

test('initializeMint2 matches with and without a freeze authority', () => {
  const mint = key(), authority = key(), freeze = key();
  sameInstruction(own.initializeMint2Instruction(mint, 6, authority, null), official.createInitializeMint2Instruction(mint, 6, authority, null));
  sameInstruction(own.initializeMint2Instruction(mint, 9, authority, freeze), official.createInitializeMint2Instruction(mint, 9, authority, freeze));
});

test('mintToChecked matches across amounts, up to the largest u64', () => {
  const mint = key(), destination = key(), authority = key();
  for (const amount of [0n, 1n, 1_000_000_000_000_000n, (1n << 64n) - 1n]) {
    sameInstruction(
      own.mintToCheckedInstruction(mint, destination, authority, amount, 6),
      official.createMintToCheckedInstruction(mint, destination, authority, amount, 6),
    );
  }
});

test('setAuthority matches for every authority type, with and without a new authority', () => {
  const account = key(), current = key(), next = key();
  for (const type of [0, 1, 2, 3]) {
    sameInstruction(own.setAuthorityInstruction(account, current, type, null), official.createSetAuthorityInstruction(account, current, type, null));
    sameInstruction(own.setAuthorityInstruction(account, current, type, next), official.createSetAuthorityInstruction(account, current, type, next));
  }
});

test('the one-transaction mint setup is the instruction sequence the official package builds', () => {
  const payer = key(), mint = key(), owner = key(), rent = 1_461_600, amount = 1_000_000_000_000_000n;
  const pool = official.getAssociatedTokenAddressSync(mint, owner, true);
  const expected = [
    SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: mint, lamports: rent, space: 82, programId: official.TOKEN_PROGRAM_ID }),
    official.createInitializeMint2Instruction(mint, 6, payer, null),
    official.createAssociatedTokenAccountIdempotentInstruction(payer, pool, owner, mint, official.TOKEN_PROGRAM_ID),
    official.createMintToCheckedInstruction(mint, pool, payer, amount, 6),
    official.createSetAuthorityInstruction(mint, payer, official.AuthorityType.MintTokens, null),
  ];
  const actual = own.newMintInstructions({ payer, mint, owner, amount, decimals: 6, rent });
  assert.equal(actual.length, expected.length);
  actual.forEach((instruction, i) => sameInstruction(instruction, expected[i]));
});

test('the decoders read mints the way the official layout does', () => {
  const mintAuthority = key(), freezeAuthority = key();
  for (const [mintAuthorityOption, freezeAuthorityOption] of [[1, 1], [0, 0]]) {
    const bytes = Buffer.alloc(official.MintLayout.span);
    official.MintLayout.encode({
      mintAuthorityOption, mintAuthority, supply: 1_000_000_000_000_000n, decimals: 6, isInitialized: true,
      freezeAuthorityOption, freezeAuthority,
    }, bytes);
    const mine = own.parseMint(bytes), theirs = official.MintLayout.decode(bytes);
    assert.equal(mine.mintAuthority, mintAuthorityOption ? theirs.mintAuthority.toBase58() : null);
    assert.equal(mine.supply, theirs.supply);
    assert.equal(mine.decimals, theirs.decimals);
    assert.equal(mine.initialized, theirs.isInitialized);
    assert.equal(mine.freezeAuthority, freezeAuthorityOption ? theirs.freezeAuthority.toBase58() : null);
  }
});

test('the decoders read token accounts the way the official layout does', () => {
  const mint = key(), owner = key(), delegate = key(), closeAuthority = key();
  const bytes = Buffer.alloc(official.AccountLayout.span);
  official.AccountLayout.encode({
    mint, owner, amount: 42_000_000n, delegateOption: 1, delegate, delegatedAmount: 7n, state: 1,
    isNativeOption: 0, isNative: 0n, closeAuthorityOption: 1, closeAuthority,
  }, bytes);
  const mine = own.parseTokenAccount(bytes), theirs = official.AccountLayout.decode(bytes);
  assert.equal(mine.mint, theirs.mint.toBase58());
  assert.equal(mine.owner, theirs.owner.toBase58());
  assert.equal(mine.amount, theirs.amount);
  assert.equal(mine.delegate, theirs.delegate.toBase58());
  assert.equal(mine.state, theirs.state);
  assert.equal(mine.delegatedAmount, theirs.delegatedAmount);
  assert.equal(mine.closeAuthority, theirs.closeAuthority.toBase58());
});

test('the decoders return null for data of the wrong length', () => {
  assert.equal(own.parseMint(Buffer.alloc(81)), null);
  assert.equal(own.parseMint(Buffer.alloc(83)), null);
  assert.equal(own.parseTokenAccount(Buffer.alloc(164)), null);
  assert.equal(own.parseTokenAccount(Buffer.alloc(166)), null);
});

test('no runtime module imports @solana/spl-token, and the package stays a development dependency', () => {
  const offenders = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.m?js$/.test(entry.name) && /from '@solana\/spl-token'|require\('@solana\/spl-token'\)/.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full));
    }
  };
  for (const dir of ['chain', 'pump', 'server', 'scripts', 'web']) walk(path.join(root, dir));
  assert.deepEqual(offenders, [], 'these runtime files import @solana/spl-token, which pulls in bigint-buffer');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.['@solana/spl-token'], undefined, 'spl-token must not be a runtime dependency');
  assert.ok(pkg.devDependencies?.['@solana/spl-token'], 'spl-token stays as a development dependency for these checks');
});
