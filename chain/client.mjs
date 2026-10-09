import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, SendTransactionError, TransactionInstruction,
  VersionedTransaction, LAMPORTS_PER_SOL, SYSVAR_CLOCK_PUBKEY,
} from '@solana/web3.js';
import { MINT_SIZE, getAssociatedTokenAddress, newMintInstructions, parseMint, parseTokenAccount } from './spl.mjs';
import {
  STATE_SIZE, MAGIC, ATA_PROGRAM_ID, TOKEN_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, TAG, ZERO_ADDRESS,
  deriveAddresses, ataAddress, createAtaIdempotentInstruction, initializeInstruction, tradeInstruction, settleInstruction,
  buybackInstruction, computeBudgetInstructions, decodeState, quoteRaw, burnQuote, winnerAccountFor,
} from './instructions.mjs';
import { base58Encode } from './base58.mjs';
import { networkConfig, deploymentMode, createRpcFetch, verifyGenesis, defaultSleep } from './network.mjs';

export { deploymentMode, decodeState, quoteRaw, burnQuote, winnerAccountFor };
export { STATE_SIZE };
export const STATE_MAGIC = MAGIC;
// The most a lab airdrop route may request at once.
export const LAB_AIRDROP_MAX_SOL = 10;
const SCALE = 1_000_000n;
const ROUND_MS = 30000;
const MIN_BUY_UNITS = 50_000_000n;
// One signature at 5000 lamports is the only fee a trade pays.
const TRANSACTION_FEE_LAMPORTS = 5_000n;
// The whole supply (1,000,000,000 tokens at 6 decimals) starts in the curve pool. No wallet receives an allocation.
const TOTAL_SUPPLY = 1_000_000_000_000_000n;
const NAMES = ['Trader A', 'Trader B', 'Trader C', 'Trader D', 'Creator', 'Treasury'];
const KEY_NAMES = ['trader-a', 'trader-b', 'trader-c', 'trader-d', 'creator', 'treasury'];
// The buyback authority and the keeper are separate keys. Neither is a trading wallet, and no trade ever signs with them.
const BUYBACK_KEY_NAME = 'buyback';
const KEEPER_KEY_NAME = 'keeper';
const BUYBACK_TOP_UP_BELOW = BigInt(LAMPORTS_PER_SOL);
const BUYBACK_FUNDING = 5n * BigInt(LAMPORTS_PER_SOL);
const KEEPER_TOP_UP_BELOW = BigInt(LAMPORTS_PER_SOL / 10);
const KEEPER_FUNDING = BigInt(LAMPORTS_PER_SOL);
const DEFAULT_BUYBACK_SLIPPAGE_BPS = 50;
// A signed transaction is at most 1232 bytes, which is 1644 base64 characters.
const MAX_RELAY_BYTES = 1232;
const MAX_RELAY_CHARACTERS = 1648;
const RELAY_PROGRAM_TAGS = [TAG.buy, TAG.sell, TAG.settle];
const CUSTOM_ERRORS = {
  1:'An instruction account does not match the configured market.',
  2:'Local market state is missing or invalid.',
  3:'Round is still active.',
  4:'Amount is zero, invalid, or exceeds the available reserve.',
  5:'Insufficient curve liquidity.',
  6:'Trade exceeds the requested slippage or is too small.',
  7:'This signer is not authorized for that operation.',
  8:'Arithmetic overflow.',
};
const CONFIRMED_WARNING = 'Confirmed on-chain. The post-transaction state read failed, so this result uses the quoted values. The ledger reconciles from the chain within about 10 seconds.';
// A broadcast transaction is confirmed or dropped within this window. Its blockhash expiry usually ends the wait first.
const CONFIRM_POLL_MS = 400;
function envInteger(value, name, fallback, min, max) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${name} must be a whole number between ${min} and ${max}.`);
  return number;
}

function keypairFrom(file) {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8'))));
}
// Lab keys live under the local directory and are created on first use. Public mode never calls this.
export function labKeypair(localDir, filename) {
  const location = path.join(localDir, 'keys', `${filename}.json`);
  fs.mkdirSync(path.dirname(location), { recursive: true });
  if (fs.existsSync(location)) return keypairFrom(location);
  // Publish the key whole. It is written under a temporary name and hard-linked into place, and the link fails if another
  // process published first. So no process reads a half-written key, and a process that loses the race uses the key that won.
  const temporary = `${location}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify([...Keypair.generate().secretKey]), { mode:0o600 });
  try {
    try { fs.linkSync(temporary, location); }
    catch (error) {
      if (error.code === 'EEXIST') return keypairFrom(location);
      // Some file systems cannot hard-link. A rename publishes the whole file too; the last writer then wins, and the keys
      // are still never half-written.
      if (error.code === 'EPERM' || error.code === 'ENOTSUP' || error.code === 'EXDEV') fs.renameSync(temporary, location);
      else throw error;
    }
  } finally { fs.rmSync(temporary, { force: true }); }
  return keypairFrom(location);
}
// The keeper holds no program keypair either. It takes the program address from DEADLINE_PROGRAM_ID or the saved market.
function keeperProgramId(env, localDir) {
  const saved = path.join(localDir, 'market.json');
  if (env.DEADLINE_PROGRAM_ID) return env.DEADLINE_PROGRAM_ID;
  if (fs.existsSync(saved)) return JSON.parse(fs.readFileSync(saved, 'utf8')).programId;
  throw new Error('The keeper needs DEADLINE_PROGRAM_ID, or a saved lab market.');
}
function labProgramId(localDir) {
  const deployment = path.join(localDir, 'program', 'onebuy_local-keypair.json');
  if (!fs.existsSync(deployment)) throw new Error('Local program has not been built. Run npm run chain:deploy.');
  return keypairFrom(deployment).publicKey;
}
// Raw instruction bytes for tests that build arbitrary instructions in lab mode.
function rawData(tag, ...args) {
  const data = new Uint8Array(1 + 8 * args.length);
  const view = new DataView(data.buffer);
  data[0] = tag;
  args.forEach((arg, index) => view.setBigUint64(1 + index * 8, BigInt(arg), true));
  return data;
}
function amountToUnits(value, decimals, label) {
  const text = String(value);
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`${label} must be a positive decimal number.`);
  const [whole,fraction=''] = text.split('.');
  if (fraction.length>decimals) throw new Error(`${label} supports at most ${decimals} decimal places.`);
  const units=BigInt(whole)*10n**BigInt(decimals)+BigInt((fraction+'0'.repeat(decimals)).slice(0,decimals));
  if (units<=0n || units>18_446_744_073_709_551_615n) throw new Error(`${label} is outside the valid range.`);
  return units;
}
// Formats base units as a plain decimal with exactly `decimals` places.
function formatUnits(value, decimals) {
  const scale = 10n ** BigInt(decimals);
  return `${value / scale}.${String(value % scale).padStart(decimals, '0')}`;
}
const sol = (n) => Number(n)/LAMPORTS_PER_SOL;
const tokens = (n) => Number(n)/Number(SCALE);
const view = data => new DataView(data.buffer, data.byteOffset, data.byteLength);
const u64At = (data, offset) => view(data).getBigUint64(offset, true);
// The program's custom error code, from either a simulation log (hex) or a status error (decimal).
function customErrorCode(text) {
  const hex = text.match(/custom program error: 0x([0-9a-f]+)/i);
  if (hex) return parseInt(hex[1], 16);
  const decimal = text.match(/"Custom":\s*(\d+)/);
  return decimal ? Number(decimal[1]) : null;
}
// Keys must never serve two roles. The buyback authority differs from every trading wallet (the creator is the payer
// of initialize, and the treasury is its exclusion address), and the keeper is separate from both.
function assertSeparateKeys(keys, buybackKey, keeperKey) {
  const traders = keys.map(key => key.publicKey.toBase58());
  const buyback = buybackKey.publicKey.toBase58(), keeper = keeperKey.publicKey.toBase58();
  if (traders.includes(buyback)) throw new Error('The buyback key is also a trading wallet. Restore the buyback key under the local directory or redeploy the market.');
  if (traders.includes(keeper) || keeper === buyback) throw new Error('The keeper key must be separate from every trading wallet and the buyback key.');
}

// The saved mint and pool are reused only when setup finished for this program: the full supply sits in the
// pool and no mint authority remains. A partial or differently sized setup is replaced by a new mint.
export async function reusableMarket(connection, saved, programId) {
  if (!saved || saved.programId !== programId.toBase58()) return false;
  try {
    const mintAccount = await connection.getAccountInfo(new PublicKey(saved.mint));
    const poolAccount = await connection.getAccountInfo(new PublicKey(saved.pool));
    const mintInfo = mintAccount?.owner.equals(TOKEN_PROGRAM_ID) ? parseMint(mintAccount.data) : null;
    const poolInfo = poolAccount?.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccount(poolAccount.data) : null;
    return Boolean(mintInfo?.initialized && poolInfo) && mintInfo.supply === TOTAL_SUPPLY && mintInfo.mintAuthority === null && poolInfo.amount === TOTAL_SUPPLY;
  } catch { return false; }
}

// keeperOnly connects the settlement keeper: it reads the market and loads no key of any kind, in either mode. The keeper
// loads its own fee-payer key itself, so no trading, creator, treasury, or buyback key is ever in its process.
export async function createChain({ mode, env = process.env, fetchImpl = globalThis.fetch, sleep = defaultSleep, keeperOnly = false } = {}) {
  const chosen = deploymentMode(mode === undefined ? env.DEADLINE_MODE : mode);
  const lab = chosen === 'lab';
  const holdsKeys = lab && !keeperOnly;
  // Refuses an unsafe or incomplete configuration before any request or key access.
  const config = networkConfig(env, { mode: chosen });
  const rpcTimeoutMs = envInteger(env.RPC_TIMEOUT_MS, 'RPC_TIMEOUT_MS', 15000, 1, 600000);
  const confirmTimeoutMs = rpcTimeoutMs * 4;
  const rpcFetch = createRpcFetch({
    fetchImpl, timeoutMs: rpcTimeoutMs, sleep,
    maxRetries: envInteger(env.RPC_MAX_RETRIES, 'RPC_MAX_RETRIES', 3, 0, 10),
    baseDelayMs: envInteger(env.RPC_RETRY_BASE_MS, 'RPC_RETRY_BASE_MS', 250, 1, 10000),
  });
  const { scrub } = config;
  const connection = new Connection(config.rpcUrl, { commitment:'confirmed', fetch:rpcFetch, disableRetryOnRateLimit:true });
  try { await connection.getVersion(); }
  catch (error) { throw new Error(lab ? 'Local Solana validator is unavailable. Run npm run chain:start first.' : `The Solana RPC at ${config.rpcLabel} is unavailable: ${scrub(error?.message ?? error)}`, { cause: error }); }
  // A real cluster must match its genesis hash, and a localnet must not be a real cluster.
  await verifyGenesis(config, { fetchImpl, sleep });
  const programId = holdsKeys ? labProgramId(config.localDir) : new PublicKey(config.programId ?? keeperProgramId(env, config.localDir));
  const programInfo = await connection.getAccountInfo(programId);
  if (!programInfo?.executable) throw new Error(lab ? 'Local program has not been deployed. Run npm run chain:deploy.' : `No executable DEADLINE program is deployed at ${programId.toBase58()} on this RPC.`);
  const { state: stateAddress, programData: programDataAddress } = deriveAddresses(programId);
  // Only lab mode holds keys. Public mode generates, reads, and funds none of them.
  const keys = holdsKeys ? KEY_NAMES.map(name => labKeypair(config.localDir, name)) : [];
  const buybackKey = holdsKeys ? labKeypair(config.localDir, BUYBACK_KEY_NAME) : null;
  const keeperKey = holdsKeys ? labKeypair(config.localDir, KEEPER_KEY_NAME) : null;
  if (holdsKeys) assertSeparateKeys(keys, buybackKey, keeperKey);
  const creator = keys[4], treasury = keys[5];
  const configPath = path.join(config.localDir, 'market.json');
  let market = holdsKeys && fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : null;

  function failureFor(error, { signature, outcome, lastValidBlockHeight }) {
    const text = [String(error?.message ?? error), ...(Array.isArray(error?.transactionLogs) ? error.transactionLogs : [])].join('\n');
    let message = scrub(error?.message ?? String(error));
    if (/insufficient funds for rent/i.test(text)) message = 'A wallet involved in this round cannot receive SOL until it holds rent-exempt funds. Report this; it should not happen after the contract update.';
    const code = customErrorCode(text);
    if (code !== null && CUSTOM_ERRORS[code]) message = CUSTOM_ERRORS[code];
    const failure = new Error(message, { cause: error });
    Object.assign(failure, { outcome, signature, lastValidBlockHeight });
    const logs = Array.isArray(error?.transactionLogs) ? error.transactionLogs : Array.isArray(error?.logs) ? error.logs : null;
    if (logs) failure.logs = logs.map(scrub);
    return failure;
  }
  // Reports where a broadcast signature stands: "failed" (landed with an error), "confirmed", "expired" (its blockhash
  // passed without it landing), or "pending".
  const observe = async (signature, lastValidBlockHeight) => {
    const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const status = value[0];
    if (status?.err) return { state:'failed', err:status.err };
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) return { state:'confirmed' };
    if (!status && await connection.getBlockHeight('confirmed') > lastValidBlockHeight) {
      // A transaction can land between the two reads above. Read the status again after the height: anything that
      // landed at or below the last valid height is visible now, so only a still-missing signature is expired.
      const again = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (again?.err) return { state:'failed', err:again.err };
      if (again && (again.confirmationStatus === 'confirmed' || again.confirmationStatus === 'finalized')) return { state:'confirmed' };
      if (again) return { state:'pending' };
      return { state:'expired' };
    }
    return { state:'pending' };
  };
  // Waits for a broadcast signature. A rejection says whether it landed: outcome "failed" means it did not land, and
  // outcome "unknown" means it was broadcast but not confirmed before the deadline, so the caller must check the signature.
  const awaitSignature = async (signature, lastValidBlockHeight) => {
    const deadline = Date.now() + confirmTimeoutMs;
    for (;;) {
      try {
        const observed = await observe(signature, lastValidBlockHeight);
        if (observed.state === 'confirmed') return signature;
        if (observed.state === 'failed') throw failureFor(new Error(`The transaction failed on-chain: ${JSON.stringify(observed.err)}`), { signature, outcome:'failed' });
        if (observed.state === 'expired') throw failureFor(new Error('The transaction expired before it was confirmed.'), { signature, outcome:'failed' });
      } catch (error) {
        if (error.outcome) throw error;
        // A failed status read is retried until the deadline.
      }
      if (Date.now() >= deadline) throw failureFor(new Error(`Broadcast as ${signature}, but not confirmed within ${confirmTimeoutMs} ms. Check this signature before retrying.`), { signature, outcome:'unknown', lastValidBlockHeight });
      await sleep(CONFIRM_POLL_MS);
    }
  };
  // Builds, signs, and submits one transaction with a fresh blockhash. The first signer pays the fee. It resolves with the
  // signature once the transaction is confirmed.
  const submit = async (instructions, signers) => {
    const transaction = new Transaction().add(...instructions);
    const latest = await connection.getLatestBlockhash('confirmed');
    transaction.recentBlockhash = latest.blockhash;
    transaction.feePayer = signers[0].publicKey;
    transaction.sign(...signers);
    const signature = base58Encode(transaction.signatures[0].signature);
    try {
      await connection.sendRawTransaction(transaction.serialize(), { skipPreflight:false, preflightCommitment:'confirmed' });
    } catch (error) {
      // A preflight rejection is an RPC error response, so the transaction was never broadcast. A transport failure
      // (timeout, dropped connection) may follow a broadcast, so the signature decides below.
      if (error instanceof SendTransactionError) throw failureFor(error, { signature, outcome:'failed' });
    }
    return awaitSignature(signature, latest.lastValidBlockHeight);
  };
  const requireLab = (action) => { if (!holdsKeys) throw new Error(`${action} is disabled in ${lab ? 'keeper-only' : 'public'} mode.`); };
  async function airdropTo(address, lamports) {
    const signature = await connection.requestAirdrop(address, Number(lamports));
    const latest = await connection.getLatestBlockhash('confirmed');
    return awaitSignature(signature, latest.lastValidBlockHeight);
  }
  const fund = async ({ wallet = 0, amount = 25 } = {}) => {
    requireLab('Funding');
    const signer = resolveWallet(wallet); const lamports = amountToUnits(amount, 9, 'SOL');
    if (lamports > 100n * BigInt(LAMPORTS_PER_SOL)) throw new Error('A local faucet request is limited to 100 SOL.');
    const signature = await airdropTo(signer.publicKey, lamports);
    return { signature, wallet:keys.indexOf(signer), address:signer.publicKey.toBase58(), sol:sol(lamports) };
  };
  // The lab airdrop route funds any address, such as the in-page lab wallet, up to LAB_AIRDROP_MAX_SOL.
  const airdropAddress = async ({ address, sol: amount }) => {
    requireLab('Airdrop');
    let target;
    try { target = new PublicKey(address); } catch { throw new Error('address must be a Solana address.'); }
    const lamports = amountToUnits(amount, 9, 'sol');
    if (lamports > BigInt(LAB_AIRDROP_MAX_SOL) * BigInt(LAMPORTS_PER_SOL)) throw new Error(`An airdrop is limited to ${LAB_AIRDROP_MAX_SOL} SOL.`);
    const signature = await airdropTo(target, lamports);
    return { signature, address: target.toBase58(), lamports: lamports.toString() };
  };
  function resolveWallet(value) {
    if (value === undefined) value = 0;
    const found = Number.isInteger(value) ? keys[value] : keys.find(k => k.publicKey.toBase58() === String(value));
    if (!found) throw new Error('Choose one of the six local demo wallets.');
    return found;
  }
  // A state address that holds only lamports (for example, a pre-funded PDA) is still uninitialized.
  // Any other account not owned by this program is refused rather than initialized over.
  const rawInfo = await connection.getAccountInfo(stateAddress);
  const uninitialized = !rawInfo || (rawInfo.owner.equals(SystemProgram.programId) && rawInfo.data.length === 0);
  if (rawInfo && !uninitialized && !rawInfo.owner.equals(programId)) throw new Error(`The state address ${stateAddress.toBase58()} is owned by ${rawInfo.owner.toBase58()}, not by this program. Refusing to initialize over it.`);
  if (uninitialized && !holdsKeys) throw new Error(`The DEADLINE market state at ${stateAddress.toBase58()} is missing or uninitialized. Only lab mode creates it.`);
  if (uninitialized) {
    for (let i = 0; i < keys.length; i++) if (await connection.getBalance(keys[i].publicKey) < 10 * LAMPORTS_PER_SOL) await fund({ wallet:i, amount:100 });
    // Preserve mint metadata before program initialization so an interrupted setup can resume.
    if (!(await reusableMarket(connection, market, programId))) {
      // One transaction creates the mint and its pool. The full supply goes to the curve pool, and the creator receives
      // nothing and buys from the curve like anyone else. The mint authority is revoked in the same transaction.
      const mint = Keypair.generate();
      const pool = getAssociatedTokenAddress(mint.publicKey, stateAddress);
      const rent = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
      await submit(newMintInstructions({ payer:creator.publicKey, mint:mint.publicKey, owner:stateAddress, amount:TOTAL_SUPPLY, decimals:6, rent }), [creator, mint]);
      market = { programId:programId.toBase58(), mint:mint.publicKey.toBase58(), pool:pool.toBase58(), createdAt:Date.now() };
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(market, null, 2));
    }
    // initialize requires the buyback authority as a signer, so the creator (payer) and the buyback key both sign.
    await submit([initializeInstruction({ programId, payer:creator.publicKey, mint:market.mint, pool:market.pool, creator:creator.publicKey, treasury:treasury.publicKey, buybackAuthority:buybackKey.publicKey })], [creator, buybackKey]);
  }
  // The buyback key pays transaction fees for buybacks, and the keeper pays for settlements, so both are kept funded in lab mode.
  if (holdsKeys && await connection.getBalance(buybackKey.publicKey) < BUYBACK_TOP_UP_BELOW) await airdropTo(buybackKey.publicKey, BUYBACK_FUNDING);
  if (holdsKeys && await connection.getBalance(keeperKey.publicKey) < KEEPER_TOP_UP_BELOW) await airdropTo(keeperKey.publicKey, KEEPER_FUNDING);

  function parseState(info) {
    if (!info) throw new Error('The DEADLINE market state account is missing. Redeploy and initialize the program.');
    if (!info.owner.equals(programId) || info.data.length !== STATE_SIZE) throw new Error('Unexpected local contract state.');
    return decodeState(info.data);
  }
  const read = async () => parseState(await connection.getAccountInfo(stateAddress));
  const clockOf = (info) => {
    if (!info || info.data.length < 40) throw new Error('The Solana clock is unavailable.');
    return Number(view(info.data).getBigInt64(32, true)) * 1000;
  };
  const chainClock = async () => clockOf(await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, 'confirmed'));
  // The state and the cluster clock from one RPC call, so they describe the same moment.
  const readWithClock = async () => {
    const [stateInfo, clockInfo] = await connection.getMultipleAccountsInfo([stateAddress, SYSVAR_CLOCK_PUBKEY], 'confirmed');
    return { state: parseState(stateInfo), chainTime: clockOf(clockInfo) };
  };
  let rentCache = null;
  const rentLamports = async () => (rentCache ??= BigInt(await connection.getMinimumBalanceForRentExemption(STATE_SIZE)));
  let latestLeaderBuy = null;
  function settlement(before, after, signature) {
    if (after.settlements === before.settlements) return null;
    // The settled round ended at the close of its 30-second window, not when the next round began.
    return { signature, round:after.lastSettledRound, winner:after.lastWinner === ZERO_ADDRESS ? null : after.lastWinner, address:after.lastWinner === ZERO_ADDRESS ? null : after.lastWinner, reward:sol(after.lastReward), timestamp:(after.lastSettledRound + 1) * ROUND_MS, rolledOver:after.lastWinner === ZERO_ADDRESS };
  }
  // One RPC call reads the state, the clock, the pool, the mint, and the lab wallets with their token accounts. The mint
  // and pool never change for a market, so they are learned from the first read.
  let known = null;
  async function snapshot() {
    if (!known) {
      const [stateInfo] = await connection.getMultipleAccountsInfo([stateAddress], 'confirmed');
      const first = parseState(stateInfo);
      const mint = new PublicKey(first.mint);
      known = { mint, pool: new PublicKey(first.pool), atas: keys.map(k => ataAddress(k.publicKey, mint)) };
    }
    const infos = await connection.getMultipleAccountsInfo([stateAddress, SYSVAR_CLOCK_PUBKEY, known.pool, known.mint, ...keys.map(k => k.publicKey), ...known.atas], 'confirmed');
    const state = parseState(infos[0]);
    // A replaced market (a redeploy under a running process) invalidates what was learned.
    if (state.mint !== known.mint.toBase58() || state.pool !== known.pool.toBase58()) { known = null; return snapshot(); }
    return { state, chainTime: clockOf(infos[1]), poolInfo: infos[2], mintInfo: infos[3], walletInfos: infos.slice(4, 4 + keys.length), ataInfos: infos.slice(4 + keys.length), vaultInfo: infos[0] };
  }
  const status = async () => {
    const { state: s, chainTime: now, poolInfo, mintInfo, walletInfos, ataInfos, vaultInfo } = await snapshot();
    const wallets = keys.map((k, i) => ({ index:i, name:NAMES[i], address:k.publicKey.toBase58(), sol:(walletInfos[i]?.lamports ?? 0) / LAMPORTS_PER_SOL, tokens:ataInfos[i] ? tokens(u64At(ataInfos[i].data, 64)) : 0 }));
    const supplyUnits = mintInfo ? u64At(mintInfo.data, 36) : 0n;
    const supply = tokens(supplyUnits);
    const price = sol(s.virtualSol) / tokens(s.virtualTokens);
    const winningWallet = wallets.find(w => w.address === s.leader);
    const result = {
      mode:chosen, network:config.network, chain:config.chain, explorerBase:config.explorerBase, rpcUrl:config.rpcLabel,
      programId:programId.toBase58(), stateAddress:stateAddress.toBase58(), mint:s.mint, pool:s.pool, creator:s.creator, treasury:s.treasury,
      buybackAuthority:s.buybackAuthority, buybackReady:holdsKeys ? buybackKey.publicKey.toBase58() === s.buybackAuthority : null,
      round:s.round, roundMs:ROUND_MS, roundStart:s.roundStart, endsAt:s.roundStart + ROUND_MS, chainTime:now,
      // The round has ended but no settlement has run. In public mode the keeper settles it; in lab mode the server does.
      awaitingSettlement:now >= s.roundStart + ROUND_MS, minBuy:0.05, winnerPct:80, feePct:0.3,
      pot:sol(s.pot), fees:sol(s.pot), reserve:sol(s.reserve), burned:tokens(s.burned), totalRewards:sol(s.totalRewards), totalFees:sol(s.totalFees),
      mc:price * supply, price, supply, realSol:sol(s.realSol), virtualSol:sol(s.virtualSol), virtualTokens:tokens(s.virtualTokens), vaultLamports:vaultInfo?.lamports ?? 0,
      wallets, leader:s.leader === ZERO_ADDRESS ? null : { user:s.leader, address:s.leader, name:winningWallet?.name ?? s.leader, sol:latestLeaderBuy?.address === s.leader ? latestLeaderBuy.sol : null, timestamp:latestLeaderBuy?.address === s.leader ? latestLeaderBuy.timestamp : null },
      lastSettlement:s.lastSettledRound ? { round:s.lastSettledRound, winner:s.lastWinner === ZERO_ADDRESS ? null : s.lastWinner, address:s.lastWinner === ZERO_ADDRESS ? null : s.lastWinner, reward:sol(s.lastReward), rolledOver:s.lastWinner === ZERO_ADDRESS } : null,
      settlements:s.settlements,
    };
    // The exact integers behind the numbers above. Not enumerable, so a JSON payload built from the status never carries
    // them (they are bigints). The server's market and health routes read them.
    Object.defineProperty(result, 'raw', { enumerable:false, value:{ state:s, poolTokens:poolInfo ? u64At(poolInfo.data, 64) : 0n, vaultLamports:BigInt(vaultInfo?.lamports ?? 0), supplyUnits } });
    return result;
  };
  const quote = async ({ side = 'buy', amount } = {}) => {
    if (!['buy', 'sell'].includes(side)) throw new Error('Side must be buy or sell.');
    const s = await read(); const units = amountToUnits(amount, side === 'buy' ? 9 : 6, side === 'buy' ? 'SOL' : 'Tokens');
    const q = quoteRaw(s, side, units);
    return { side, sol:sol(q.sol), tokens:tokens(q.tokens), fee:sol(q.fee), price:sol(s.virtualSol) / tokens(s.virtualTokens) };
  };
  // A confirmed transaction must never be reported as failed because a follow-up read failed.
  // Retry the read briefly. If it still fails, report the quoted values with a warning; the server's indexer
  // reconciles the settlement from the chain logs within its next pass.
  async function readConfirmed() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await read(); }
      catch { if (attempt < 2) await sleep(250 * (attempt + 1)); }
    }
    return null;
  }
  async function clockConfirmed() {
    try { return await chainClock(); } catch { return Date.now(); }
  }
  const trade = async ({ wallet = 0, publicKey, side = 'buy', amount, sol:buySol, tokens:sellTokens, minOut, slippageBps = 100 } = {}) => {
    requireLab('Trading');
    if (!['buy', 'sell'].includes(side)) throw new Error('Side must be buy or sell.');
    const signer = resolveWallet(publicKey ?? wallet); const index = keys.indexOf(signer); const before = await read();
    const value = amount ?? (side === 'buy' ? buySol : sellTokens);
    const units = amountToUnits(value, side === 'buy' ? 9 : 6, side === 'buy' ? 'SOL' : 'Tokens');
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new Error('Slippage must be between 0 and 10000 basis points.');
    const quoted = quoteRaw(before, side, units);
    const quotedOut = side === 'buy' ? quoted.tokens : quoted.sol;
    const outDecimals = side === 'buy' ? 6 : 9;
    // A supplied minimum (the amount the user was shown) is the enforced floor. Otherwise the slippage floor applies.
    const floor = minOut !== undefined && minOut !== 0 ? amountToUnits(minOut, outDecimals, 'Minimum received') : quotedOut * BigInt(10_000 - slippageBps) / 10_000n;
    if (floor > quotedOut) throw new Error('The minimum received is above the current quote. Refresh the quote and try again.');
    const mint = new PublicKey(before.mint), pool = new PublicKey(before.pool), ata = ataAddress(signer.publicKey, mint);
    const tokenInfo = await connection.getAccountInfo(ata);
    if (side === 'sell' && (!tokenInfo || units > u64At(tokenInfo.data, 64))) throw new Error('This local wallet does not have enough tokens to sell.');
    if (side === 'buy') {
      const balance = BigInt(await connection.getBalance(signer.publicKey));
      const accountRent = tokenInfo ? 0n : BigInt(await connection.getMinimumBalanceForRentExemption(165));
      const needed = units + accountRent + TRANSACTION_FEE_LAMPORTS;
      if (balance < needed) throw new Error('This local wallet needs more SOL for the buy and transaction fee. Use the local faucet.');
      // The runtime rejects a wallet left with a positive balance below the rent-exempt minimum for an empty account.
      const left = balance - needed;
      const rentMinimum = BigInt(await connection.getMinimumBalanceForRentExemption(0));
      if (left > 0n && left < rentMinimum) throw new Error(`This buy would leave the wallet with ${sol(left)} SOL, below the ${sol(rentMinimum)} SOL rent-exempt minimum. Buy a slightly smaller amount, or keep more SOL in the wallet.`);
    }
    const winner = new PublicKey(winnerAccountFor(before));
    const signature = await submit([
      createAtaIdempotentInstruction({ payer:signer.publicKey, ata, owner:signer.publicKey, mint }),
      tradeInstruction({ programId, wallet:signer.publicKey, mint, pool, userToken:ata, winner, side, units, minOut:floor }),
    ], [signer]);
    const after = await readConfirmed();
    const tradedTokens = after ? (side === 'buy' ? before.virtualTokens - after.virtualTokens : after.virtualTokens - before.virtualTokens) : quoted.tokens;
    const fee = after ? after.totalFees - before.totalFees : quoted.fee;
    const tradedSol = after ? (side === 'buy' ? units : before.virtualSol - after.virtualSol - fee) : quoted.sol;
    const timestamp = await clockConfirmed();
    // Accepted game rules: the most recent qualifying buyer leads and is paid when the round ends, even if that buyer is a
    // sybil wallet. Creator and treasury are excluded by address only, so a wallet they do not own is not excluded.
    const qualifies = side === 'buy' && units >= MIN_BUY_UNITS && index !== 4 && index !== 5;
    // Without a follow-up read, the round is the one the trade's own chain time falls in. It is marked stale.
    const result = { signature, tx:signature, side, user:signer.publicKey.toBase58(), address:signer.publicKey.toBase58(), wallet:index, name:NAMES[index], sol:sol(tradedSol), tokens:tokens(tradedTokens), amount:Number(value), fee:sol(fee), qualifies, timestamp, round:after ? after.round : Math.floor(timestamp / ROUND_MS), settlement:after ? settlement(before, after, signature) : null, minOut:formatUnits(floor, outDecimals), stateStale:!after, warning:after ? null : CONFIRMED_WARNING };
    if (qualifies) latestLeaderBuy = result;
    return result;
  };
  // Settlement takes no authority. Any funded payer may submit it, and the program pays only the on-chain leader (nobody,
  // when no leader qualified). Trading wallets, the buyback key, and the keeper's own trades are never involved. The
  // ComputeBudget instructions carry the configured unit limit and priority fee.
  const settleExpired = async (payer) => {
    const { state: before, chainTime } = await readWithClock();
    const endsAt = before.roundStart + ROUND_MS;
    if (chainTime < endsAt) return { skipped:true, reason:'Round is still active.', round:before.round, endsAt, chainTime };
    const winner = new PublicKey(winnerAccountFor(before));
    const budget = computeBudgetInstructions({ unitLimit:BigInt(config.computeUnitLimit), microLamports:BigInt(config.priorityFeeMicroLamports) });
    const signature = await submit([...budget, settleInstruction({ programId, winner })], [payer]);
    latestLeaderBuy = null;
    const after = await readConfirmed();
    const verified = after ? settlement(before, after, signature) : null;
    if (verified) return verified;
    // The settlement is confirmed, but the state read failed or came from a node that has not caught up. Report the
    // expected payout from the pre-state, marked unverified. The indexer reconciles it from the chain logs.
    const leader = before.leader === ZERO_ADDRESS ? null : before.leader;
    const estimate = leader ? before.pot * 80n / 100n : 0n;
    return { signature, round:before.round, winner:leader, address:leader, reward:sol(estimate), timestamp:Date.now(), rolledOver:!leader, unverified:true, warning:CONFIRMED_WARNING };
  };
  const settle = async ({ wallet = 0 } = {}) => {
    requireLab('Settlement');
    return settleExpired(resolveWallet(wallet));
  };
  // Only the buyback authority key signs a buyback. The caller chooses no signer, so no trading wallet can be used.
  // The program fails with SLIPPAGE when the burn is below min_burned. By default the floor is the burn the current curve
  // gives for this amount, less maxSlippageBps (50 by default), so a trade that lands first cannot make the buyback burn
  // meaningfully less than expected. A caller may supply minBurned in token base units instead.
  const buyback = async ({ amount, maxSlippageBps = DEFAULT_BUYBACK_SLIPPAGE_BPS, minBurned } = {}) => {
    requireLab('Buyback');
    const signer = buybackKey; const before = await read();
    if (before.buybackAuthority !== signer.publicKey.toBase58()) throw new Error('The local buyback key is not the on-chain buyback authority. Restore the buyback key under the local directory or redeploy the market.');
    const units = amount === undefined ? before.reserve : amountToUnits(amount, 9, 'SOL');
    if (units === 0n) throw new Error('The buyback reserve is empty.');
    let floor;
    if (minBurned !== undefined) {
      if (!/^\d+$/.test(String(minBurned)) || BigInt(minBurned) > 18_446_744_073_709_551_615n) throw new Error('minBurned must be a whole number of token base units.');
      floor = BigInt(minBurned);
    } else {
      if (!Number.isInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps > 10_000) throw new Error('maxSlippageBps must be between 0 and 10000.');
      floor = burnQuote(before, units) * BigInt(10_000 - maxSlippageBps) / 10_000n;
    }
    const winner = new PublicKey(winnerAccountFor(before));
    const signature = await submit([buybackInstruction({ programId, authority:signer.publicKey, mint:before.mint, pool:before.pool, winner, amount:units, minBurned:floor })], [signer]);
    latestLeaderBuy = null;
    const after = await readConfirmed();
    const burned = after ? tokens(after.burned - before.burned) : tokens(burnQuote(before, units));
    return { signature, tx:signature, sol:sol(units), tokens:burned, burned, minBurned:floor.toString(), timestamp:await clockConfirmed(), settlement:after ? settlement(before, after, signature) : null, warning:after ? null : CONFIRMED_WARNING };
  };
  // Forwards one fully signed transaction from the lab wallet page to the local validator. It accepts only this
  // program's buy, sell, and settle instructions, account creation, and compute budget. Nothing else is relayed.
  const relay = async (encoded) => {
    requireLab('Transaction relay');
    if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length > MAX_RELAY_CHARACTERS || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('transaction must be a base64 signed transaction.');
    const bytes = Uint8Array.from(Buffer.from(encoded, 'base64'));
    if (bytes.length === 0 || bytes.length > MAX_RELAY_BYTES) throw new Error(`The transaction must be at most ${MAX_RELAY_BYTES} bytes.`);
    let parsed;
    try { parsed = VersionedTransaction.deserialize(bytes); } catch { throw new Error('transaction is not a valid serialized Solana transaction.'); }
    const { message, signatures } = parsed;
    if (message.addressTableLookups.length > 0) throw new Error('Address lookup tables are not accepted by the lab relay.');
    if (signatures.length !== message.header.numRequiredSignatures || signatures.some(signature => signature.every(byte => byte === 0))) throw new Error('The transaction must be fully signed.');
    const accounts = message.staticAccountKeys;
    if (message.compiledInstructions.length === 0) throw new Error('The transaction has no instructions.');
    for (const compiled of message.compiledInstructions) {
      const program = accounts[compiled.programIdIndex];
      if (program.equals(programId)) { if (!RELAY_PROGRAM_TAGS.includes(compiled.data[0])) throw new Error('The lab relay accepts only buy, sell, and settle for this program.'); }
      else if (!program.equals(ATA_PROGRAM_ID) && !program.equals(COMPUTE_BUDGET_PROGRAM_ID)) throw new Error(`The lab relay does not accept the program ${program.toBase58()}.`);
    }
    const signature = base58Encode(signatures[0]);
    try {
      await connection.sendRawTransaction(bytes, { skipPreflight:false, preflightCommitment:'confirmed' });
    } catch (error) {
      if (error instanceof SendTransactionError) throw failureFor(error, { signature, outcome:'failed' });
      throw error;
    }
    return { signature };
  };
  // Reports whether a broadcast signature landed, failed, expired, or is still pending. Used before a retry is allowed.
  const signatureOutcome = async (signature, lastValidBlockHeight) => {
    try { return (await observe(signature, lastValidBlockHeight)).state; }
    catch { return 'unknown'; }
  };
  return { mode:chosen, config, status, quote, trade, settle, settleExpired, buyback, fund, airdropAddress, relay, signatureOutcome, connection, programId, stateAddress, programDataAddress, keys, buybackKey, buybackAddress:buybackKey ? buybackKey.publicKey.toBase58() : null, keeperAddress:keeperKey ? keeperKey.publicKey.toBase58() : null, readRawState:read, readWithClock, rentLamports,
    // Raw instructions can sign with any key handed to them, so they exist in lab mode only.
    sendInstruction:(instructions, signers) => { requireLab('Raw instruction sending'); return submit(instructions, Array.isArray(signers) ? signers : [signers]); },
    makeInstruction:(tag, accounts, ...args) => { requireLab('Raw instruction building'); return new TransactionInstruction({ programId, keys:accounts, data:rawData(tag, ...args) }); },
  };
}
