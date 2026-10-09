import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { localDirFrom, isLocalHostname, DEFAULT_LOCAL_RPC } from '../chain/network.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
// The launcher always runs the lab build, on localnet, against a localhost validator. Every child it starts inherits
// that, whatever the shell exports. Lab keys are disposable test keys and must never meet a real network.
if (process.env.DEADLINE_MODE && process.env.DEADLINE_MODE !== 'lab') console.warn(`npm run local starts the local lab; ignoring DEADLINE_MODE=${process.env.DEADLINE_MODE}.`);
if (process.env.DEADLINE_NETWORK && process.env.DEADLINE_NETWORK !== 'localnet') console.warn(`npm run local runs on localnet only; ignoring DEADLINE_NETWORK=${process.env.DEADLINE_NETWORK}.`);
const rpcUrl = process.env.SOLANA_RPC_URL || DEFAULT_LOCAL_RPC;
let rpcParsed;
try { rpcParsed = new URL(rpcUrl); } catch { throw new Error('SOLANA_RPC_URL is not a valid URL.'); }
if (!isLocalHostname(rpcParsed.hostname)) throw new Error('npm run local accepts only a localhost Solana RPC.');
const localDir = localDirFrom(process.env);
const labEnv = {
  ...process.env, DEADLINE_MODE: 'lab', DEADLINE_NETWORK: 'localnet', DEADLINE_LOCAL_DIR: localDir, SOLANA_RPC_URL: rpcUrl,
  // start-validator.sh serves the RPC port named by the URL.
  ...(rpcParsed.port ? { VALIDATOR_RPC_PORT: rpcParsed.port } : {}),
};
const children = new Set();
function run(command, args, options = {}) {
  const child = spawn(command, args, { stdio: 'inherit', cwd: root, env: labEnv, ...options });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
function finished(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Process exited with code ${code}.`)));
  });
}
async function rpc(method, params = []) {
  const response = await fetch(rpcUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(2000) });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}
let stopping = false;
function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGINT');
  setTimeout(() => process.exit(exitCode), 1000);
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
try {
  try { await rpc('getVersion'); console.log('Reusing the running local validator.'); }
  catch {
    console.log('Starting local Solana validator…');
    const validator = run('bash', ['scripts/start-validator.sh', '--foreground']);
    validator.once('exit', () => { if (!stopping) { console.error('Local validator stopped.'); stop(1); } });
    let ready = false;
    for (let i = 0; i < 90; i++) {
      if (validator.exitCode !== null) throw new Error('Validator failed to start.');
      try { await rpc('getVersion'); ready = true; break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 700));
    }
    if (!ready) throw new Error('Local validator did not become ready.');
  }
  let deployed = false;
  const marketFile = path.join(localDir, 'market.json');
  if (fs.existsSync(marketFile)) {
    const config = JSON.parse(fs.readFileSync(marketFile, 'utf8'));
    const account = await rpc('getAccountInfo', [config.programId, { encoding: 'base64' }]);
    deployed = account?.value?.executable === true;
  }
  if (!deployed) {
    console.log('Building and deploying the local contract…');
    await finished(run('bash', ['scripts/deploy-contract.sh']));
  }
  console.log('Initializing the local market and opening the app server…');
  const app = run(process.execPath, ['server/index.mjs']);
  app.once('exit', code => { if (!stopping) stop(code || 0); });
} catch (error) { console.error(error.message); stop(1); }
