// DeadlineChain: instruction builders, state decoding, quote math, and market checks for the browser.
// A classic script. It needs the global solanaWeb3 (from /vendor/solana-web3.js) and uses Uint8Array and DataView only,
// never Buffer. The bytes it builds match chain/instructions.mjs exactly. It reads no key and signs nothing.
(() => {
  'use strict';
  const root = typeof window !== 'undefined' ? window : globalThis;
  const web3 = root.solanaWeb3;
  if (!web3 || !web3.PublicKey || !web3.Transaction || !web3.TransactionInstruction) {
    console.error('DeadlineChain needs /vendor/solana-web3.js to load first. Trading is unavailable.');
    return;
  }
  const { PublicKey, Transaction, TransactionInstruction } = web3;

  const STATE_SIZE = 352;
  const MAGIC = '1BUYV002';
  const ZERO_ADDRESS = '11111111111111111111111111111111';
  const FEE_BPS = 30n;
  const BPS_DENOMINATOR = 10_000n;
  const U64_MAX = 18_446_744_073_709_551_615n;
  // One signature costs 5000 lamports. A system account with no data needs 890880 lamports to stay open, and a 165-byte
  // token account needs 2039280. These are fixed by the rent rules of the cluster.
  const BASE_FEE_LAMPORTS = 5_000n;
  const RENT_EXEMPT_ACCOUNT = 890_880n;
  const TOKEN_ACCOUNT_RENT = 2_039_280n;
  const MAX_COMPUTE_UNITS = 1_400_000;
  // The page refuses a market whose priority fee would cost more than this, so a bad setting cannot drain a wallet.
  const MAX_PRIORITY_FEE_LAMPORTS = 5_000_000n;
  const NETWORKS = { localnet: 'solana:localnet', devnet: 'solana:devnet', 'mainnet-beta': 'solana:mainnet' };
  const PROGRAM_ERRORS = {
    1: 'An account in the request no longer matches the market. The round most likely changed while the transaction was in flight. Try again.',
    2: 'The market state on-chain is missing or invalid.',
    3: 'The round is still active.',
    4: 'The amount is zero, invalid, or too large.',
    5: 'There is not enough liquidity in the curve for this trade.',
    6: 'The price moved beyond your slippage limit, so the trade was refused. Nothing was bought or sold. Check the new quote and try again.',
    7: 'This wallet is not authorized for that operation.',
    8: 'The amount caused an arithmetic overflow.',
  };

  const encoder = new TextEncoder();
  const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const BPF_LOADER_UPGRADEABLE_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const SYSTEM_PROGRAM_ID = new PublicKey(ZERO_ADDRESS);
  const COMPUTE_BUDGET_PROGRAM_ID = new PublicKey('ComputeBudget111111111111111111111111111111');
  const STATE_SEED = encoder.encode('onebuy-state');

  // ---- values --------------------------------------------------------------------------------------------------------
  function toKey(value, label = 'address') {
    if (value && typeof value === 'object' && typeof value.toBase58 === 'function' && typeof value.toBytes === 'function') return value;
    if (typeof value !== 'string') throw new Error(`${label} must be a Solana address.`);
    try { return new PublicKey(value); } catch { throw new Error(`${label} is not a valid Solana address.`); }
  }
  function toBig(value, label = 'value') {
    let big;
    if (typeof value === 'bigint') big = value;
    else if (typeof value === 'number' && Number.isSafeInteger(value)) big = BigInt(value);
    else if (typeof value === 'string' && /^\d+$/.test(value)) big = BigInt(value);
    if (big === undefined || big < 0n || big > U64_MAX) throw new Error(`${label} must be a whole number from 0 to 18446744073709551615.`);
    return big;
  }
  // A typed array from any realm. ArrayBuffer.isView works across realms, where instanceof does not.
  function asBytes(value) {
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') return new Uint8Array(value);
    if (Array.isArray(value)) return Uint8Array.from(value);
    throw new Error('Expected bytes.');
  }
  function instructionData(tag, ...values) {
    const data = new Uint8Array(1 + 8 * values.length);
    const view = new DataView(data.buffer);
    data[0] = tag;
    values.forEach((value, index) => view.setBigUint64(1 + index * 8, value, true));
    return data;
  }
  const meta = (pubkey, isSigner, isWritable) => ({ pubkey: toKey(pubkey), isSigner, isWritable });
  const instruction = (programId, keys, data) => new TransactionInstruction({ programId: toKey(programId, 'programId'), keys, data });

  // ---- base58 --------------------------------------------------------------------------------------------------------
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function base58Encode(input) {
    const bytes = asBytes(input);
    let value = 0n;
    for (const byte of bytes) value = value * 256n + BigInt(byte);
    let text = '';
    while (value > 0n) { text = ALPHABET[Number(value % 58n)] + text; value /= 58n; }
    for (const byte of bytes) { if (byte !== 0) break; text = `1${text}`; }
    return text;
  }
  function base58Decode(text) {
    if (typeof text !== 'string' || !text) throw new Error('Expected base58 text.');
    let value = 0n;
    for (const character of text) {
      const digit = ALPHABET.indexOf(character);
      if (digit < 0) throw new Error('Not base58 text.');
      value = value * 58n + BigInt(digit);
    }
    const bytes = [];
    while (value > 0n) { bytes.unshift(Number(value & 255n)); value >>= 8n; }
    let zeros = 0;
    for (const character of text) { if (character !== '1') break; zeros += 1; }
    return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
  }

  // ---- addresses -----------------------------------------------------------------------------------------------------
  function deriveAddresses(programId) {
    const id = toKey(programId, 'programId');
    const [state, stateBump] = PublicKey.findProgramAddressSync([STATE_SEED], id);
    const [programData] = PublicKey.findProgramAddressSync([id.toBytes()], BPF_LOADER_UPGRADEABLE_ID);
    return { state, stateBump, programData };
  }
  function ataAddress(owner, mint) {
    return PublicKey.findProgramAddressSync([toKey(owner, 'owner').toBytes(), TOKEN_PROGRAM_ID.toBytes(), toKey(mint, 'mint').toBytes()], ATA_PROGRAM_ID)[0];
  }

  // ---- instructions --------------------------------------------------------------------------------------------------
  function createAtaIdempotentInstruction({ payer, ata, owner, mint }) {
    return instruction(ATA_PROGRAM_ID, [
      meta(payer, true, true), meta(ata, false, true), meta(owner, false, false), meta(mint, false, false),
      meta(SYSTEM_PROGRAM_ID, false, false), meta(TOKEN_PROGRAM_ID, false, false),
    ], Uint8Array.of(1));
  }
  function initializeInstruction({ programId, payer, mint, pool, creator, treasury, buybackAuthority }) {
    const { state, programData } = deriveAddresses(programId);
    return instruction(programId, [
      meta(payer, true, true), meta(state, false, true), meta(mint, false, false), meta(pool, false, false),
      meta(creator, false, false), meta(treasury, false, false), meta(SYSTEM_PROGRAM_ID, false, false),
      meta(TOKEN_PROGRAM_ID, false, false), meta(programData, false, false), meta(buybackAuthority, true, false),
    ], Uint8Array.of(0));
  }
  function tradeInstruction({ programId, wallet, mint, pool, userToken, winner, side, units, minOut }) {
    if (side !== 'buy' && side !== 'sell') throw new Error('Side must be buy or sell.');
    const { state } = deriveAddresses(programId);
    return instruction(programId, [
      meta(wallet, true, true), meta(state, false, true), meta(mint, false, false), meta(pool, false, true),
      meta(userToken, false, true), meta(winner, false, true), meta(SYSTEM_PROGRAM_ID, false, false), meta(TOKEN_PROGRAM_ID, false, false),
    ], instructionData(side === 'buy' ? 1 : 2, toBig(units, 'units'), toBig(minOut, 'minOut')));
  }
  function settleInstruction({ programId, winner }) {
    const { state } = deriveAddresses(programId);
    return instruction(programId, [meta(state, false, true), meta(winner, false, true)], Uint8Array.of(3));
  }
  // Tag 4, then the lamports to spend and the fewest tokens the burn must remove (17 bytes).
  function buybackInstruction({ programId, authority, mint, pool, winner, amount, minBurned }) {
    const { state } = deriveAddresses(programId);
    return instruction(programId, [
      meta(authority, true, false), meta(state, false, true), meta(mint, false, true), meta(pool, false, true),
      meta(winner, false, true), meta(TOKEN_PROGRAM_ID, false, false),
    ], instructionData(4, toBig(amount, 'amount'), toBig(minBurned, 'minBurned')));
  }
  function computeUnitLimitInstruction(units) {
    if (!Number.isInteger(units) || units < 1 || units > MAX_COMPUTE_UNITS) throw new Error('The compute unit limit must be a whole number from 1 to 1400000.');
    const data = new Uint8Array(5);
    data[0] = 2;
    new DataView(data.buffer).setUint32(1, units, true);
    return instruction(COMPUTE_BUDGET_PROGRAM_ID, [], data);
  }
  function computeUnitPriceInstruction(microLamports) {
    const price = toBig(microLamports, 'The priority fee');
    return instruction(COMPUTE_BUDGET_PROGRAM_ID, [], instructionData(3, price));
  }

  // ---- state and quotes ----------------------------------------------------------------------------------------------
  function decodeState(data) {
    const bytes = asBytes(data);
    const magic = String.fromCharCode(...bytes.subarray(0, 8));
    if (bytes.length !== STATE_SIZE || magic !== MAGIC) throw new Error('Unexpected contract state.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const key = offset => new PublicKey(new Uint8Array(bytes.subarray(offset, offset + 32))).toBase58();
    const u64 = offset => view.getBigUint64(offset, true);
    return {
      creator: key(8), treasury: key(40), mint: key(72), pool: key(104),
      roundStart: Number(view.getBigInt64(136, true)) * 1000, round: Number(u64(144)), leader: key(152),
      pot: u64(184), reserve: u64(192), totalRewards: u64(200), totalFees: u64(208),
      virtualSol: u64(216), virtualTokens: u64(224), realSol: u64(232), burned: u64(240),
      lastWinner: key(248), lastReward: u64(280), lastSettledRound: Number(u64(288)), settlements: Number(u64(296)), bump: bytes[304],
      buybackAuthority: key(320),
    };
  }
  // Integer math identical to the program. A buy deducts the 0.3% fee first. A sell deducts it from the gross SOL.
  function quoteRaw(state, side, units) {
    const amount = BigInt(units), virtualSol = BigInt(state.virtualSol), virtualTokens = BigInt(state.virtualTokens);
    if (side === 'buy') {
      const fee = amount * FEE_BPS / BPS_DENOMINATOR, net = amount - fee;
      return { sol: amount, tokens: virtualTokens * net / (virtualSol + net), fee };
    }
    if (side !== 'sell') throw new Error('Side must be buy or sell.');
    const gross = virtualSol * amount / (virtualTokens + amount), fee = gross * FEE_BPS / BPS_DENOMINATOR;
    return { sol: gross - fee, tokens: amount, fee };
  }
  function burnQuote(state, amount) {
    const spend = BigInt(amount);
    return BigInt(state.virtualTokens) * spend / (BigInt(state.virtualSol) + spend);
  }
  function winnerAccountFor(state) {
    const leader = state.leader == null ? null : (typeof state.leader === 'string' ? state.leader : state.leader.toBase58());
    const creator = typeof state.creator === 'string' ? state.creator : state.creator.toBase58();
    return !leader || leader === ZERO_ADDRESS ? creator : leader;
  }
  // The smallest output the trade accepts, from the quoted output and the slippage tolerance in basis points.
  function minOutFromQuote(output, slippageBps) {
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new Error('Slippage must be between 0 and 10000 basis points.');
    return BigInt(output) * BigInt(10_000 - slippageBps) / BPS_DENOMINATOR;
  }

  // ---- amounts -------------------------------------------------------------------------------------------------------
  // Text to base units, or null when the text is not a positive plain decimal with at most `decimals` places that fits a u64.
  function parseUnits(text, decimals) {
    if (typeof text !== 'string') return null;
    const match = /^(\d+)(?:\.(\d+))?$|^\.(\d+)$/.exec(text.trim());
    if (!match) return null;
    const whole = match[1] ?? '0', fraction = match[2] ?? match[3] ?? '';
    if (fraction.length > decimals) return null;
    const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
    return units > 0n && units <= U64_MAX ? units : null;
  }
  // A plain decimal string for the same value, for servers that expect "0.5" and not ".5".
  function normalizeAmount(text) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    return /^\.\d+$/.test(trimmed) ? `0${trimmed}` : trimmed;
  }
  function formatUnits(value, decimals, trim = true) {
    const scale = 10n ** BigInt(decimals), amount = BigInt(value);
    const fraction = String(amount % scale).padStart(decimals, '0');
    const shown = trim ? fraction.replace(/0+$/, '') : fraction;
    return `${amount / scale}${shown ? `.${shown}` : ''}`;
  }

  // ---- fees and wallet balance ---------------------------------------------------------------------------------------
  // The network fee: the base fee for one signature plus the priority fee, which is the price times the unit limit.
  function estimateFeeLamports(market) {
    const limit = BigInt(market.computeUnitLimit ?? 0), price = BigInt(market.priorityFeeMicroLamports ?? 0);
    return BASE_FEE_LAMPORTS + (limit * price + 999_999n) / 1_000_000n;
  }
  // What a buy leaves in the wallet. A wallet without a token account also pays rent for the new one.
  // status "ok": enough SOL, and what is left stays rent exempt. "empty": nothing is left, and a wallet with no lamports
  // cannot be paid if it wins. "rent": a positive balance below the rent-exempt minimum, which the network refuses.
  // "insufficient": not enough SOL.
  function assessBuy({ lamports, units, ataExists, market }) {
    const fee = estimateFeeLamports(market);
    const ataRent = ataExists ? 0n : TOKEN_ACCOUNT_RENT;
    const spend = BigInt(units) + fee + ataRent;
    const balance = BigInt(lamports);
    const left = balance - spend;
    const status = left < 0n ? 'insufficient' : left === 0n ? 'empty' : left < RENT_EXEMPT_ACCOUNT ? 'rent' : 'ok';
    return { status, fee, ataRent, spend, left, rentMinimum: RENT_EXEMPT_ACCOUNT };
  }

  // ---- the trade transaction -----------------------------------------------------------------------------------------
  // How many instructions come before the trade: the unit limit, an optional unit price, and the token account setup.
  function tradeInstructionIndex(market) {
    return 2 + (Number(market.priorityFeeMicroLamports) > 0 ? 1 : 0);
  }
  // A legacy Transaction, unsigned. Instruction order: compute unit limit, compute unit price (only when above zero),
  // create the token account of the buyer if missing, then the trade. The winner account is market.winnerAccount.
  function buildTradeTransaction({ market, walletPublicKey, side, units, minOut, blockhash, lastValidBlockHeight }) {
    const programId = toKey(market.programId, 'programId'), wallet = toKey(walletPublicKey, 'wallet');
    const mint = toKey(market.mint, 'mint'), pool = toKey(market.pool, 'pool'), winner = toKey(market.winnerAccount, 'winnerAccount');
    toKey(blockhash, 'blockhash');
    if (!Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 0) throw new Error('lastValidBlockHeight must be a whole number.');
    const userToken = ataAddress(wallet, mint);
    const transaction = new Transaction({ feePayer: wallet, blockhash, lastValidBlockHeight });
    transaction.add(computeUnitLimitInstruction(Number(market.computeUnitLimit)));
    if (Number(market.priorityFeeMicroLamports) > 0) transaction.add(computeUnitPriceInstruction(BigInt(market.priorityFeeMicroLamports)));
    transaction.add(createAtaIdempotentInstruction({ payer: wallet, ata: userToken, owner: wallet, mint }));
    transaction.add(tradeInstruction({ programId, wallet, mint, pool, userToken, winner, side, units, minOut }));
    return transaction;
  }
  // The wire format a wallet signs: signature slots are empty. A plain Uint8Array, not a Buffer.
  function serializeTransaction(transaction) {
    return new Uint8Array(transaction.serialize({ requireAllSignatures: false, verifySignatures: false }));
  }

  // ---- market data from the server -----------------------------------------------------------------------------------
  // Everything the page trades against comes from /api/market, so it is checked first. A market that fails any check is
  // refused, and the page keeps its trade controls closed.
  function parseMarket(data) {
    const fail = message => { throw new Error(`The market data cannot be used: ${message}`); };
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail('the response is not an object.');
    if (data.mode !== 'lab' && data.mode !== 'public') fail('the build mode is missing or unknown.');
    const chainId = NETWORKS[data.network];
    if (!chainId || data.chain !== chainId) fail('the network and chain do not match.');
    const address = name => {
      if (typeof data[name] !== 'string') fail(`${name} is missing.`);
      try { return new PublicKey(data[name]).toBase58(); } catch { return fail(`${name} is not a valid address.`); }
    };
    const programId = address('programId'), stateAddress = address('stateAddress'), mint = address('mint'), pool = address('pool');
    const creator = address('creator'), treasury = address('treasury'), buybackAuthority = address('buybackAuthority'), winnerAccount = address('winnerAccount');
    const leader = data.leader == null ? null : address('leader');
    if (deriveAddresses(programId).state.toBase58() !== stateAddress) fail('the state address does not belong to the program.');
    if (winnerAccount !== (leader ?? creator)) fail('the winner account is not the leader, or the creator when there is none.');
    const amount = name => {
      if (typeof data[name] !== 'string' || !/^\d{1,20}$/.test(data[name]) || BigInt(data[name]) > U64_MAX) fail(`${name} is missing or not a whole number string.`);
      return BigInt(data[name]);
    };
    const virtualSol = amount('virtualSol'), virtualTokens = amount('virtualTokens'), realSol = amount('realSol');
    const pot = amount('pot'), reserve = amount('reserve'), poolTokens = amount('poolTokens'), minBuy = amount('minBuyLamports');
    if (virtualSol === 0n || virtualTokens === 0n) fail('the curve reserves are empty.');
    if (data.decimals !== 6) fail('the token must have 6 decimals.');
    if (data.feeBps !== 30) fail('the fee must be 30 basis points.');
    const whole = (name, low, high) => { if (!Number.isSafeInteger(data[name]) || data[name] < low || data[name] > high) fail(`${name} is out of range.`); return data[name]; };
    const roundMs = whole('roundMs', 1000, 3_600_000);
    const computeUnitLimit = whole('computeUnitLimit', 1, MAX_COMPUTE_UNITS);
    const priorityFeeMicroLamports = whole('priorityFeeMicroLamports', 0, Number.MAX_SAFE_INTEGER);
    if (estimateFeeLamports({ computeUnitLimit, priorityFeeMicroLamports }) - BASE_FEE_LAMPORTS > MAX_PRIORITY_FEE_LAMPORTS) fail('the priority fee is higher than this page allows.');
    for (const name of ['chainTime', 'roundStart', 'endsAt']) if (!Number.isFinite(data[name])) fail(`${name} is missing.`);
    let explorerBase = null;
    if (data.explorerBase != null) {
      try { if (new URL(data.explorerBase).protocol === 'https:') explorerBase = data.explorerBase; } catch { /* An unusable link base is ignored. */ }
    }
    return {
      ...data, programId, stateAddress, mint, pool, creator, treasury, buybackAuthority, winnerAccount, leader, roundMs, computeUnitLimit, priorityFeeMicroLamports, explorerBase,
      // Bigint fields, named as decodeState names them, so quoteRaw and burnQuote take this object directly.
      state: { creator, leader, virtualSol, virtualTokens, realSol, pot, reserve, poolTokens, minBuy },
    };
  }
  // A transaction or address link on the explorer of the market, or null: never on a local network, and only over https.
  // explorerBase is a prefix such as https://explorer.solana.com. Links are <prefix>/tx/<signature> and <prefix>/address/<address>
  // (Solscan uses /account/). A query string in the prefix stays at the end. On devnet, the two known explorers get
  // ?cluster=devnet when the prefix has no query, so a devnet link never opens on mainnet.
  function explorerLink(market, kind, value) {
    if (!market || market.network === 'localnet' || !market.explorerBase || typeof value !== 'string' || !value) return null;
    if (kind !== 'tx' && kind !== 'address') return null;
    try {
      const base = new URL(market.explorerBase);
      if (base.protocol !== 'https:') return null;
      const known = base.hostname === 'explorer.solana.com' || base.hostname === 'solscan.io';
      const search = base.search || (market.network === 'devnet' && known ? '?cluster=devnet' : '');
      const word = kind === 'address' && base.hostname === 'solscan.io' ? 'account' : kind;
      return `${base.origin}${base.pathname.replace(/\/+$/, '')}/${word}/${encodeURIComponent(value)}${search}`;
    } catch { return null; }
  }

  // ---- errors --------------------------------------------------------------------------------------------------------
  function textOf(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    const parts = [];
    if (typeof value.message === 'string') parts.push(value.message);
    for (const list of [value.logs, value.transactionLogs]) if (Array.isArray(list)) parts.push(list.join('\n'));
    try { parts.push(JSON.stringify(value, (key, item) => (typeof item === 'bigint' ? item.toString() : item)) ?? ''); } catch { /* Keep what was gathered. */ }
    return parts.join('\n');
  }
  // The custom error code of the program, from a status error object, a simulation message, or a log. Null when there is none.
  function programErrorCode(value) {
    const text = textOf(value);
    const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text);
    if (hex) return parseInt(hex[1], 16);
    const named = /"Custom"\s*:\s*(\d+)/.exec(text) || /Custom\((\d+)\)/.exec(text);
    return named ? Number(named[1]) : null;
  }
  // The index of the instruction that failed, from a status error ({ InstructionError: [index, ...] }) or a simulation message.
  function failedInstructionIndex(value) {
    if (value && typeof value === 'object' && Array.isArray(value.InstructionError) && Number.isInteger(value.InstructionError[0])) return value.InstructionError[0];
    const found = /instruction (\d+)\b/i.exec(textOf(value));
    return found ? Number(found[1]) : null;
  }
  // A plain-language reason for a failed transaction. tradeIndex is the position of the trade instruction, so a failure in
  // another instruction (the compute budget or the token account setup) is not read as a program error.
  function describeFailure(error, tradeIndex = null) {
    const code = programErrorCode(error), at = failedInstructionIndex(error), text = textOf(error);
    if (code !== null && (at === null || tradeIndex === null || at === tradeIndex)) {
      if (PROGRAM_ERRORS[code]) return PROGRAM_ERRORS[code];
      return `The program refused the trade (error ${code}).`;
    }
    if (code !== null && at !== null) return `A step before the trade failed (instruction ${at + 1}, error ${code}). Nothing was bought or sold. The wallet may not have enough SOL to pay for the token account.`;
    if (/InsufficientFundsForRent|insufficient funds for rent/i.test(text)) return 'The trade would leave the wallet below the rent-exempt minimum, so the network refused it. Use a smaller amount or keep more SOL in the wallet.';
    if (/InsufficientFundsForFee|insufficient funds for fee|attempt to debit an account but found no record/i.test(text)) return 'The wallet does not have enough SOL to pay the network fee.';
    if (/InsufficientFunds|insufficient lamports|insufficient funds/i.test(text)) return 'The wallet does not have enough SOL for this trade.';
    if (/BlockhashNotFound|blockhash not found|block height exceeded/i.test(text)) return 'The transaction expired before it landed, because its blockhash was out of date. Nothing was sent. Try again.';
    if (/AccountNotFound/i.test(text)) return 'An account the transaction needs was not found. The wallet may hold no SOL on this network.';
    let detail = typeof error === 'string' ? error : text.split('\n')[0];
    if (detail.length > 160) detail = `${detail.slice(0, 157)}...`;
    return detail ? `The transaction failed (${detail}).` : 'The transaction failed.';
  }

  root.DeadlineChain = Object.freeze({
    STATE_SIZE, MAGIC, ZERO_ADDRESS, TOKEN_PROGRAM_ID, ATA_PROGRAM_ID, BPF_LOADER_UPGRADEABLE_ID, SYSTEM_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID,
    FEE_BPS, U64_MAX, BASE_FEE_LAMPORTS, RENT_EXEMPT_ACCOUNT, TOKEN_ACCOUNT_RENT, MAX_PRIORITY_FEE_LAMPORTS, PROGRAM_ERRORS, NETWORKS,
    deriveAddresses, ataAddress,
    createAtaIdempotentInstruction, initializeInstruction, tradeInstruction, settleInstruction, buybackInstruction,
    computeUnitLimitInstruction, computeUnitPriceInstruction,
    decodeState, quoteRaw, burnQuote, winnerAccountFor, minOutFromQuote,
    parseUnits, normalizeAmount, formatUnits, estimateFeeLamports, assessBuy,
    tradeInstructionIndex, buildTradeTransaction, serializeTransaction,
    parseMarket, explorerLink, programErrorCode, failedInstructionIndex, describeFailure,
    base58Encode, base58Decode,
  });
})();
