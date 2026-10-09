// Lab keys are created on first use. Two processes that create the same key at the same moment must agree on it, and no
// process may read a half-written key file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { labKeypair } from '../chain/client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-keys-'));

test('a lab key is created once, read back the same way, and stored privately', () => {
  const dir = scratch();
  const first = labKeypair(dir, 'trader-a');
  assert.equal(labKeypair(dir, 'trader-a').publicKey.toBase58(), first.publicKey.toBase58());
  assert.equal(fs.statSync(path.join(dir, 'keys', 'trader-a.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'keys')).filter(name => name.endsWith('.tmp')), [], 'no temporary file is left behind');
});

test('processes that create the same lab key at the same moment agree on it', async () => {
  const dir = scratch();
  const script = `import { labKeypair } from ${JSON.stringify(path.join(root, 'chain', 'client.mjs'))};\nconsole.log(labKeypair(process.argv[1], 'race').publicKey.toBase58());`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
  });
  const keys = await Promise.all(Array.from({ length: 8 }, run));
  assert.equal(new Set(keys).size, 1, `every process must use the same key, got ${new Set(keys).size}`);
  assert.equal(labKeypair(dir, 'race').publicKey.toBase58(), keys[0]);
});
