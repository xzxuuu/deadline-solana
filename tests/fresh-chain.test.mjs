// The fresh-chain check refuses to run unless it is told to reset, and unless it is pointed at a scratch directory. These
// cases all fail before anything is created or any validator is started.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnNode, ROOT } from './fake-rpc.mjs';
import { checkScratch } from '../scripts/fresh-chain-check.mjs';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-fresh-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const run = async (args, env) => {
  const child = spawnNode(['scripts/fresh-chain-check.mjs', ...args], { DEADLINE_LOCAL_DIR: '', ...env });
  return { code: await child.exit, output: child.output };
};

test('it refuses to run without --confirm-reset', async () => {
  const result = await run([], { DEADLINE_LOCAL_DIR: path.join(scratch, 'a') });
  assert.equal(result.code, 1);
  assert.match(result.output, /Refusing to run without --confirm-reset/);
  assert.equal(fs.existsSync(path.join(scratch, 'a')), false, 'Nothing is created on a refusal.');
});

test('it refuses to run without DEADLINE_LOCAL_DIR', async () => {
  const result = await run(['--confirm-reset'], {});
  assert.equal(result.code, 1);
  assert.match(result.output, /Set DEADLINE_LOCAL_DIR to a scratch directory/);
});

test('it refuses the default .local, the project, a parent of the project, home, and the filesystem root', () => {
  const env = dir => ({ DEADLINE_LOCAL_DIR: dir });
  for (const dir of [path.join(ROOT, '.local'), path.join(ROOT, '.local', 'nested'), ROOT, path.dirname(ROOT), os.homedir(), '/']) {
    assert.throws(() => checkScratch(dir, env(dir)), /not a scratch directory/, dir);
  }
});

test('it refuses a directory that already holds files it did not create, and accepts an empty or marked one', () => {
  const dirty = path.join(scratch, 'dirty');
  fs.mkdirSync(dirty);
  fs.writeFileSync(path.join(dirty, 'keys.json'), '[]');
  assert.throws(() => checkScratch(dirty, { DEADLINE_LOCAL_DIR: dirty }), /not empty and was not created by this check/);
  const empty = path.join(scratch, 'empty');
  fs.mkdirSync(empty);
  assert.equal(checkScratch(empty, { DEADLINE_LOCAL_DIR: empty }), empty);
  assert.equal(checkScratch(path.join(scratch, 'new'), { DEADLINE_LOCAL_DIR: path.join(scratch, 'new') }), path.join(scratch, 'new'));
  const marked = path.join(scratch, 'marked');
  fs.mkdirSync(marked);
  fs.writeFileSync(path.join(marked, '.fresh-chain-check'), 'x');
  fs.writeFileSync(path.join(marked, 'market.json'), '{}');
  assert.equal(checkScratch(marked, { DEADLINE_LOCAL_DIR: marked }), marked);
});

test('it refuses a dirty directory and bad flags from the command line, leaving the directory as it was', async () => {
  const dirty = path.join(scratch, 'dirty2');
  fs.mkdirSync(dirty);
  fs.writeFileSync(path.join(dirty, 'important.txt'), 'keep');
  const refused = await run(['--confirm-reset'], { DEADLINE_LOCAL_DIR: dirty });
  assert.equal(refused.code, 1);
  assert.match(refused.output, /not empty and was not created by this check/);
  assert.deepEqual(fs.readdirSync(dirty), ['important.txt']);
  const unknown = await run(['--confirm-reset', '--wipe'], { DEADLINE_LOCAL_DIR: path.join(scratch, 'b') });
  assert.equal(unknown.code, 1);
  assert.match(unknown.output, /Unknown flag/);
  const badPrefund = await run(['--confirm-reset', '--prefund-lamports', 'lots'], { DEADLINE_LOCAL_DIR: path.join(scratch, 'c') });
  assert.equal(badPrefund.code, 1);
  assert.match(badPrefund.output, /whole number of lamports/);
});

test('it refuses to start when its validator ports are already in use', async () => {
  const net = await import('node:net');
  const holder = net.createServer();
  await new Promise(resolve => holder.listen(0, '127.0.0.1', resolve));
  const port = holder.address().port;
  try {
    const result = await run(['--confirm-reset', '--no-build'], { DEADLINE_LOCAL_DIR: path.join(scratch, 'd'), DEADLINE_CHECK_RPC_PORT: String(port) });
    assert.equal(result.code, 1);
    assert.match(result.output, new RegExp(`Port ${port} is already in use`));
    assert.equal(fs.existsSync(path.join(scratch, 'd')), false);
  } finally { await new Promise(resolve => holder.close(resolve)); }
});
