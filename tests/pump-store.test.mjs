import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ObservationStore, acquireLock, atomicJson } from '../pump/store.mjs';

const tempDir = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onebuy-store-lock-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
// The PID of a child that has already exited is not running.
const deadPid = () => spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;

test('a live lock is exclusive and is removed by its owner', t => {
  const file = path.join(tempDir(t), 'worker.pid');
  const release = acquireLock(file);
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  assert.throws(() => acquireLock(file), /already owns this data directory/);
  release();
  assert.equal(fs.existsSync(file), false);
  acquireLock(file)();
  assert.equal(fs.existsSync(file), false);
});

test('a lock recorded by a live process is never taken over', t => {
  const file = path.join(tempDir(t), 'worker.pid');
  fs.writeFileSync(file, String(process.ppid));
  assert.throws(() => acquireLock(file), /already owns this data directory/);
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.ppid));
});

test('a stale lock from a dead process is taken over and its marker is cleared', t => {
  const file = path.join(tempDir(t), 'worker.pid');
  fs.writeFileSync(file, String(deadPid()));
  const release = acquireLock(file);
  assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
  assert.equal(fs.existsSync(`${file}.takeover`), false, 'The takeover marker is released after a successful takeover.');
  release();
});

test('an empty or non-PID lock fails closed instead of being treated as stale', t => {
  const file = path.join(tempDir(t), 'worker.pid');
  fs.writeFileSync(file, '');
  assert.throws(() => acquireLock(file), /unreadable/);
  assert.equal(fs.readFileSync(file, 'utf8'), '', 'An unreadable lock is never removed automatically.');
  fs.writeFileSync(file, 'not-a-pid');
  assert.throws(() => acquireLock(file), /unreadable/);
});

test('a takeover already in progress blocks a second takeover rather than racing it', t => {
  const file = path.join(tempDir(t), 'worker.pid');
  const stale = String(deadPid());
  fs.writeFileSync(file, stale);
  fs.writeFileSync(`${file}.takeover`, String(process.ppid));
  assert.throws(() => acquireLock(file), /takeover is in progress/);
  assert.equal(fs.readFileSync(file, 'utf8'), stale, 'The stale lock is not removed while another takeover holds the marker.');
  assert.equal(fs.existsSync(`${file}.takeover`), true, 'A marker held by another takeover is never removed.');
});

test('state files are flushed to disk before they replace the previous snapshot', t => {
  const dir = tempDir(t), file = path.join(dir, 'state.json');
  atomicJson(file, { first: true });
  const events = [];
  const realFsync = fs.fsyncSync, realRename = fs.renameSync;
  fs.fsyncSync = fd => { events.push('fsync'); return realFsync(fd); };
  fs.renameSync = (from, to) => { events.push('rename'); return realRename(from, to); };
  try { atomicJson(file, { second: true }); }
  finally { fs.fsyncSync = realFsync; fs.renameSync = realRename; }
  assert.deepEqual(events, ['fsync', 'rename'], 'The temporary file must be durable before the rename publishes it.');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { second: true });
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
});

test('halts and operator reviews persist across reopen, and a cleared halt never removes a review', t => {
  const file = path.join(tempDir(t), 'observer.sqlite');
  let store = new ObservationStore(file);
  store.saveHalt({ signature: 'sig', code: 'UNRECOGNIZED_TARGET_VENUE', message: 'reason', acknowledgeable: true, recordedAt: 'now' });
  store.saveAcknowledgement({ signature: 'sig', code: 'UNRECOGNIZED_TARGET_VENUE', reason: 'reason', acknowledgedAt: 'now', source: 'operator-cli' });
  store.close();
  store = new ObservationStore(file); t.after(() => store.close());
  assert.equal(store.halt().signature, 'sig'); assert.equal(store.halt().acknowledgeable, true);
  assert.deepEqual(store.acknowledgements().map(item => item.signature), ['sig']);
  store.clearHalt();
  assert.equal(store.halt(), null);
  assert.equal(store.acknowledgements().length, 1, 'Clearing a halt never removes a recorded review.');
  assert.throws(() => store.saveAcknowledgement({ signature: 'sig', code: 'UNRECOGNIZED_TARGET_VENUE', reason: 'other', acknowledgedAt: 'later', source: 'operator-cli' }),
    /UNIQUE|constraint/i, 'A second review of one signature is refused rather than replaced.');
  assert.equal(store.acknowledgements()[0].reason, 'reason');
});
