// A fake Solana JSON-RPC node for tests. It serves the reads the app makes, records every call, and lets a test change
// the chain state, fail a method, or react to a sent transaction. It is not a test file: node --test ignores it.
// Servers bind loopback ports from 4400 to 4410 only (listenInRange), the range set aside for test servers.
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { deriveAddresses, STATE_SIZE, MAGIC, TOKEN_PROGRAM_ID, BPF_LOADER_UPGRADEABLE_ID, ZERO_ADDRESS } from '../chain/instructions.mjs';
import { base58Encode } from '../chain/base58.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const RENT_352 = (STATE_SIZE + 128) * 6960;

// Binds the server to the first free loopback port in 4400-4410, starting at a random one.
export async function listenInRange(server, { low = 4400, high = 4410, host = '127.0.0.1' } = {}) {
  const ports = [];
  for (let port = low; port <= high; port += 1) ports.push(port);
  const start = Math.floor(Math.random() * ports.length);
  for (let i = 0; i < ports.length; i += 1) {
    const port = ports[(start + i) % ports.length];
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
      return port;
    } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error(`No free port in ${low}-${high}.`);
}

// A 352-byte state account (layout 1BUYV002).
export function stateData(fields) {
  const data = new Uint8Array(STATE_SIZE);
  const view = new DataView(data.buffer);
  data.set(new TextEncoder().encode(MAGIC), 0);
  const pk = (offset, value) => data.set(new PublicKey(value).toBytes(), offset);
  const f = { leader: ZERO_ADDRESS, lastWinner: ZERO_ADDRESS, pot: 0n, reserve: 0n, totalRewards: 0n, totalFees: 0n, virtualSol: 30_000_000_000n, virtualTokens: 1_073_000_000_000_000n, realSol: 0n, burned: 0n, lastReward: 0n, lastSettledRound: 0, settlements: 0, bump: 255, ...fields };
  pk(8, f.creator); pk(40, f.treasury); pk(72, f.mint); pk(104, f.pool);
  view.setBigInt64(136, BigInt(f.roundStart), true);
  view.setBigUint64(144, BigInt(f.round), true);
  pk(152, f.leader);
  view.setBigUint64(184, f.pot, true); view.setBigUint64(192, f.reserve, true); view.setBigUint64(200, f.totalRewards, true); view.setBigUint64(208, f.totalFees, true);
  view.setBigUint64(216, f.virtualSol, true); view.setBigUint64(224, f.virtualTokens, true); view.setBigUint64(232, f.realSol, true); view.setBigUint64(240, f.burned, true);
  pk(248, f.lastWinner);
  view.setBigUint64(280, f.lastReward, true); view.setBigUint64(288, BigInt(f.lastSettledRound), true); view.setBigUint64(296, BigInt(f.settlements), true);
  data[304] = f.bump;
  pk(320, f.buybackAuthority);
  return Buffer.from(data);
}
export function tokenAccountData({ mint, owner, amount }) {
  const data = Buffer.alloc(165);
  data.set(new PublicKey(mint).toBytes(), 0); data.set(new PublicKey(owner).toBytes(), 32);
  data.writeBigUInt64LE(BigInt(amount), 64); data[108] = 1;
  return data;
}
export function mintData({ supply }) {
  const data = Buffer.alloc(82);
  data.writeBigUInt64LE(BigInt(supply), 36); data[44] = 6; data[45] = 1;
  return data;
}

export class FakeRpc {
  constructor({ genesisHash = Keypair.generate().publicKey.toBase58(), clock } = {}) {
    Object.assign(this, { genesisHash, accounts: new Map(), calls: [], failures: new Map(), signatures: new Map(), transactions: new Map(), signatureList: [], sent: [], onSend: null, blockHeight: 1000, blockhashes: 0, defaultLamports: 1_000_000_000_000 });
    this.clock = clock ?? (() => Math.floor(Date.now() / 1000));
    this.server = http.createServer((req, res) => this.#handle(req, res));
  }
  setAccount(address, { lamports = 1_000_000, owner = '11111111111111111111111111111111', data = Buffer.alloc(0), executable = false } = {}) {
    this.accounts.set(new PublicKey(address).toBase58(), { lamports, owner: new PublicKey(owner).toBase58(), data, executable });
  }
  // The whole market: program, state, mint, pool. Returns the addresses.
  setMarket({ programId, state, mintSupply = 1_000_000_000_000_000n, poolTokens = 1_000_000_000_000_000n, vaultExtra = 0n, vaultLamports }) {
    const program = new PublicKey(programId);
    const { state: stateAddress } = deriveAddresses(program);
    this.setAccount(program, { executable: true, owner: BPF_LOADER_UPGRADEABLE_ID });
    const tracked = state.realSol ?? 0n;
    const total = (state.realSol ?? 0n) + (state.pot ?? 0n) + (state.reserve ?? 0n);
    this.setAccount(stateAddress, { owner: program, data: stateData(state), lamports: Number(vaultLamports ?? BigInt(RENT_352) + total + vaultExtra) });
    this.setAccount(state.mint, { owner: TOKEN_PROGRAM_ID, data: mintData({ supply: mintSupply }), lamports: 1_461_600 });
    this.setAccount(state.pool, { owner: TOKEN_PROGRAM_ID, data: tokenAccountData({ mint: state.mint, owner: stateAddress, amount: poolTokens }), lamports: 2_039_280 });
    void tracked;
    return { stateAddress };
  }
  fail(method, error = { code: -32005, message: 'Node is unhealthy' }) { this.failures.set(method, error); }
  heal(method) { this.failures.delete(method); }
  count(method) { return this.calls.filter(call => call === method).length; }
  async start() {
    this.port = await listenInRange(this.server);
    this.url = `http://127.0.0.1:${this.port}`;
    return this.url;
  }
  async stop() {
    this.server.closeAllConnections?.();
    await new Promise(resolve => this.server.close(resolve));
  }
  #accountValue(address) {
    const account = this.accounts.get(address);
    if (address === SYSVAR_CLOCK_PUBKEY.toBase58()) {
      const data = Buffer.alloc(40);
      data.writeBigInt64LE(BigInt(this.clock()), 32);
      return { executable: false, owner: 'Sysvar1111111111111111111111111111111111111', lamports: 1, rentEpoch: 0, data: [data.toString('base64'), 'base64'] };
    }
    if (!account) return null;
    return { executable: account.executable, owner: account.owner, lamports: account.lamports, rentEpoch: 0, data: [Buffer.from(account.data).toString('base64'), 'base64'] };
  }
  #result(method, params) {
    const context = { slot: 100 + this.calls.length };
    switch (method) {
      case 'getVersion': return { 'solana-core': '2.0.0', 'feature-set': 1 };
      case 'getGenesisHash': return this.genesisHash;
      case 'getAccountInfo': return { context, value: this.#accountValue(params[0]) };
      case 'getMultipleAccounts': return { context, value: params[0].map(address => this.#accountValue(address)) };
      case 'getBalance': return { context, value: this.accounts.get(params[0])?.lamports ?? this.defaultLamports };
      case 'getMinimumBalanceForRentExemption': return (params[0] + 128) * 6960;
      case 'getLatestBlockhash': this.blockhashes += 1; return { context, value: { blockhash: base58Encode(Uint8Array.from({ length: 32 }, (_, i) => (this.blockhashes * 7 + i) % 251)), lastValidBlockHeight: this.blockHeight + 150 } };
      case 'getBlockHeight': return this.blockHeight;
      case 'getSignatureStatuses': return { context, value: params[0].map(signature => this.signatures.get(signature) ?? null) };
      case 'getSignaturesForAddress': return this.signatureList;
      case 'getTransaction': return this.transactions.get(params[0]) ?? null;
      case 'simulateTransaction': return { context, value: { err: null, logs: [], accounts: null, unitsConsumed: 1000 } };
      case 'requestAirdrop': {
        const signature = base58Encode(Uint8Array.from({ length: 64 }, (_, i) => (this.calls.length * 7 + i) % 251));
        this.signatures.set(signature, { slot: 101, confirmations: null, err: null, confirmationStatus: 'finalized' });
        return signature;
      }
      case 'sendTransaction': {
        const bytes = Uint8Array.from(Buffer.from(params[0], 'base64'));
        this.sent.push(bytes);
        // The first signature starts after the one-byte count (a compact length below 128).
        const signature = base58Encode(bytes.slice(1, 65));
        const custom = this.onSend?.(bytes, signature);
        if (custom && typeof custom === 'object' && custom.error) throw custom.error;
        this.signatures.set(signature, { slot: 102, confirmations: null, err: null, confirmationStatus: 'confirmed' });
        return signature;
      }
      default: throw { code: -32601, message: `Method not expected in tests: ${method}` };
    }
  }
  // Answers one JSON-RPC request body. Returns { status, text, headers }.
  respond(bodyText) {
    const answer = request => {
      const { id, method, params = [] } = request;
      this.calls.push(method);
      const failure = this.failures.get(method);
      if (failure?.http) return { http: failure.http };
      if (failure) return { jsonrpc: '2.0', id, error: failure };
      try { return { jsonrpc: '2.0', id, result: this.#result(method, params) }; }
      catch (error) { return { jsonrpc: '2.0', id, error: error.code ? error : { code: -32000, message: String(error.message ?? error) } }; }
    };
    const parsed = JSON.parse(bodyText);
    const answers = Array.isArray(parsed) ? parsed.map(answer) : [answer(parsed)];
    const refused = answers.find(item => item.http);
    if (refused) return { status: refused.http, headers: { 'Retry-After': '0' }, text: 'refused' };
    return { status: 200, headers: { 'Content-Type': 'application/json' }, text: JSON.stringify(Array.isArray(parsed) ? answers : answers[0]) };
  }
  // A fetch implementation backed by this fake, so a test can use an https URL without a socket.
  fetch = async (url, init = {}) => {
    const { status, headers, text } = this.respond(init.body);
    return new Response(text, { status, headers });
  };
  #handle(req, res) {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const { status, headers, text } = this.respond(body);
      res.writeHead(status, headers);
      res.end(text);
    });
  }
}

// A market with fresh keys, served by a fake node. `roundAgeSeconds` places the cluster clock that far into the round.
export async function startMarket({ roundAgeSeconds = 5, state: overrides = {}, vaultExtra = 0n, vaultLamports, rpcOptions } = {}) {
  const rpc = new FakeRpc(rpcOptions);
  const keys = { program: Keypair.generate(), creator: Keypair.generate(), treasury: Keypair.generate(), mint: Keypair.generate(), pool: Keypair.generate(), buyback: Keypair.generate() };
  const roundStart = Math.floor(Date.now() / 1000 / 30) * 30;
  rpc.clock = () => roundStart + roundAgeSeconds;
  const state = { creator: keys.creator.publicKey, treasury: keys.treasury.publicKey, mint: keys.mint.publicKey, pool: keys.pool.publicKey, buybackAuthority: keys.buyback.publicKey, roundStart, round: roundStart / 30, ...overrides };
  const { stateAddress } = rpc.setMarket({ programId: keys.program.publicKey, state, vaultExtra, vaultLamports });
  await rpc.start();
  return { rpc, keys, state, roundStart, stateAddress, programId: keys.program.publicKey.toBase58() };
}

// Runs a node script and collects its output. `stop()` ends it; `exit` resolves with its exit code.
export function spawnNode(args, env, { cwd = ROOT } = {}) {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const handle = { child, output: '', exit: null, stop: () => child.kill('SIGINT') };
  child.stdout.on('data', chunk => { handle.output += chunk; });
  child.stderr.on('data', chunk => { handle.output += chunk; });
  handle.exit = new Promise(resolve => child.once('exit', (code, signal) => resolve(code ?? signal)));
  return handle;
}

// Starts the app server as a child process and waits until its own log line reports the port. Ports come from 4400-4410.
// A port taken by another process makes the app exit with EADDRINUSE, and then the next port is tried.
const reservedPorts = new Set();
export async function startApp(env, { waitMs = 20000 } = {}) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const probe = http.createServer();
    let port;
    do {
      port = await listenInRange(probe);
      await new Promise(resolve => probe.close(resolve));
    } while (reservedPorts.has(port) && reservedPorts.size < 11);
    reservedPorts.add(port);
    const app = spawnNode(['server/index.mjs'], { HOST: '127.0.0.1', PORT: String(port), ...env });
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (app.output.includes(`http://127.0.0.1:${port}`)) return { ...app, base, port, async close() { app.stop(); await app.exit; reservedPorts.delete(port); } };
      if (app.child.exitCode !== null || app.child.signalCode !== null) {
        reservedPorts.delete(port);
        if (/EADDRINUSE/.test(app.output)) break;
        throw new Error(`The app exited with ${app.child.exitCode}:\n${app.output}`);
      }
      if (Date.now() > deadline) { app.stop(); reservedPorts.delete(port); throw new Error(`The app did not start within ${waitMs} ms:\n${app.output}`); }
      await sleep(50);
    }
  }
  throw new Error('No free app port in 4400-4410.');
}

// HTTP with a settable Host header and a raw body, which fetch does not allow.
export function request(base, requestPath, { method = 'GET', body, rawBody, headers = {}, host } = {}) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const data = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
    const req = http.request({ hostname: url.hostname, port: url.port, path: requestPath, method, headers: { ...(host ? { host } : {}), ...(data === undefined ? {} : { 'content-type': rawBody !== undefined ? 'text/plain' : 'application/json', 'content-length': Buffer.byteLength(data) }), ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let result; try { result = JSON.parse(text); } catch { result = text; }
        resolve({ status: res.statusCode, headers: res.headers, result, text });
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('HTTP request timed out.')));
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

export async function eventually(check, { timeoutMs = 8000, everyMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try { const value = await check(); if (value) return value; last = value; } catch (error) { last = error; }
    if (Date.now() > deadline) throw new Error(`Condition not met in ${timeoutMs} ms: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
    await sleep(everyMs);
  }
}
