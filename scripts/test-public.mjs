// Runs tests/public.integration.mjs against a public-mode server on a free local port, then stops that server.
// It needs a running validator and a deployed program (npm run chain:start, then npm run chain:deploy). It creates no
// keys, starts no validator, and sends no transactions: the public build cannot sign anything.
// DEADLINE_LOCAL_DIR and SOLANA_RPC_URL select the ledger it reads. The server takes the first free port in
// TEST_PORT_RANGE (default 4400-4410), so it never meets the default app port.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@solana/web3.js';
import { localDirFrom } from '../chain/network.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localDir = localDirFrom(process.env);
const programFile = path.join(localDir, 'program', 'onebuy_local-keypair.json');
if (!fs.existsSync(programFile)) throw new Error('No local program keypair found. Run npm run chain:deploy first.');
const programId = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(programFile, 'utf8')))).publicKey.toBase58();

// The first free port in the range, so a run never meets the default app port.
async function freePort() {
  const [low, high] = (process.env.TEST_PORT_RANGE || '4400-4410').split('-').map(Number);
  if (!Number.isInteger(low) || !Number.isInteger(high) || low > high) throw new Error('TEST_PORT_RANGE must look like 4400-4410.');
  for (let port = low; port <= high; port += 1) {
    const free = await new Promise(resolve => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`No free port in ${low}-${high}.`);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function exitOf(child) {
  return new Promise(resolve => child.once('exit', code => resolve(code)));
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['server/index.mjs'], {
  cwd: root,
  env: { ...process.env, DEADLINE_MODE: 'public', DEADLINE_NETWORK: 'localnet', DEADLINE_LOCAL_DIR: localDir, DEADLINE_PROGRAM_ID: programId, HOST: '127.0.0.1', PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverOutput = '';
server.stdout.on('data', chunk => { serverOutput += chunk; });
server.stderr.on('data', chunk => { serverOutput += chunk; });
const serverExit = exitOf(server);

let ready = false;
for (let attempt = 0; attempt < 120 && !ready; attempt += 1) {
  if (server.exitCode !== null) break;
  try {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
    ready = response.status === 200 || response.status === 503;
  } catch { /* The server is still starting. */ }
  if (!ready) await sleep(500);
}

let status = 1;
try {
  if (!ready) {
    console.error(`The public server did not start on ${base}.\n${serverOutput}`);
  } else {
    console.log(`Public server ready at ${base} for program ${programId}.`);
    const test = spawn(process.execPath, ['tests/public.integration.mjs'], { cwd: root, env: { ...process.env, APP_URL: base }, stdio: 'inherit' });
    status = await exitOf(test) ?? 1;
  }
} finally {
  if (server.exitCode === null) server.kill('SIGINT');
  await serverExit;
}
process.exitCode = status;
