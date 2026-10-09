// SPL Token and Associated Token Account helpers, written from the published account layouts. The runtime does not load
// @solana/spl-token: it pulls in bigint-buffer, which has an unfixed buffer overflow (GHSA-3gc7-fjrx-p6mg). The package stays
// a development dependency, and tests/spl-compat.test.mjs checks every encoder and decoder here byte for byte against it.
// The argument order of each builder matches @solana/spl-token, so the two can be swapped in a test.
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, ATA_PROGRAM_ID, createAtaIdempotentInstruction } from './instructions.mjs';

export { TOKEN_PROGRAM_ID, createAtaIdempotentInstruction };
export const ASSOCIATED_TOKEN_PROGRAM_ID = ATA_PROGRAM_ID;
export const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
export const MINT_SIZE = 82;
export const TOKEN_ACCOUNT_SIZE = 165;
export const AuthorityType = Object.freeze({ MintTokens: 0, FreezeAccount: 1, AccountOwner: 2, CloseAccount: 3 });

const key = value => new PublicKey(value);
const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
const instruction = (keys, data) => new TransactionInstruction({ programId: TOKEN_PROGRAM_ID, keys, data });
const keyBytes = value => Buffer.from(key(value).toBytes());

// The associated token account of an owner. The owner may be off the curve (a program-derived address), as the state PDA is.
export function getAssociatedTokenAddress(mint, owner, programId = TOKEN_PROGRAM_ID) {
  const [address] = PublicKey.findProgramAddressSync([keyBytes(owner), key(programId).toBytes(), keyBytes(mint)], ATA_PROGRAM_ID);
  return address;
}

// InitializeMint2 (tag 20): decimals, the mint authority, then a freeze-authority flag, and the key only when there is one.
export function initializeMint2Instruction(mint, decimals, mintAuthority, freezeAuthority) {
  const data = Buffer.alloc(freezeAuthority ? 67 : 35);
  data[0] = 20;
  data[1] = decimals;
  keyBytes(mintAuthority).copy(data, 2);
  data[34] = freezeAuthority ? 1 : 0;
  if (freezeAuthority) keyBytes(freezeAuthority).copy(data, 35);
  return instruction([meta(key(mint), true)], data);
}

// MintToChecked (tag 14): the amount in base units, then the decimals, which the program checks against the mint.
export function mintToCheckedInstruction(mint, destination, authority, amount, decimals) {
  const data = Buffer.alloc(10);
  data[0] = 14;
  data.writeBigUInt64LE(BigInt(amount), 1);
  data[9] = decimals;
  return instruction([meta(key(mint), true), meta(key(destination), true), meta(key(authority), false, true)], data);
}

// SetAuthority (tag 6): which authority, then a new-authority flag, and the key only when there is a new authority (revoking
// it sends just the flag, as the official encoding does).
export function setAuthorityInstruction(account, currentAuthority, authorityType, newAuthority) {
  const data = Buffer.alloc(newAuthority ? 35 : 3);
  data[0] = 6;
  data[1] = authorityType;
  data[2] = newAuthority ? 1 : 0;
  if (newAuthority) keyBytes(newAuthority).copy(data, 3);
  return instruction([meta(key(account), true), meta(key(currentAuthority), false, true)], data);
}

// The instructions that create a mint and its token account in one transaction, so the mint authority is never outstanding
// between two transactions: create the account, initialize the mint with `payer` as its authority and no freeze authority,
// create the token account for `owner`, mint `amount` into it, then revoke the mint authority. Signers: the payer and the mint.
export function newMintInstructions({ payer, mint, owner, amount, decimals, rent }) {
  const pool = getAssociatedTokenAddress(mint, owner);
  return [
    SystemProgram.createAccount({ fromPubkey: key(payer), newAccountPubkey: key(mint), lamports: Number(rent), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    initializeMint2Instruction(mint, decimals, payer, null),
    createAtaIdempotentInstruction({ payer, ata: pool, owner, mint }),
    mintToCheckedInstruction(mint, pool, payer, amount, decimals),
    setAuthorityInstruction(mint, payer, AuthorityType.MintTokens, null),
  ];
}

const keyText = bytes => new PublicKey(bytes).toBase58();

// A mint account (82 bytes). Returns null for any other length, so a caller can treat it as not a mint.
export function parseMint(data) {
  if (data.length !== MINT_SIZE) return null;
  return {
    mintAuthority: data.readUInt32LE(0) === 1 ? keyText(data.subarray(4, 36)) : null,
    supply: data.readBigUInt64LE(36), decimals: data[44], initialized: data[45] === 1,
    freezeAuthority: data.readUInt32LE(46) === 1 ? keyText(data.subarray(50, 82)) : null,
  };
}

// A token account (165 bytes). Returns null for any other length.
export function parseTokenAccount(data) {
  if (data.length !== TOKEN_ACCOUNT_SIZE) return null;
  return {
    mint: keyText(data.subarray(0, 32)), owner: keyText(data.subarray(32, 64)), amount: data.readBigUInt64LE(64),
    delegate: data.readUInt32LE(72) === 1 ? keyText(data.subarray(76, 108)) : null,
    state: data[108], delegatedAmount: data.readBigUInt64LE(121),
    closeAuthority: data.readUInt32LE(129) === 1 ? keyText(data.subarray(133, 165)) : null,
  };
}
