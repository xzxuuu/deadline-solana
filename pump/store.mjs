import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export class ObservationStore {
  constructor(filename) {
    if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), {recursive:true});
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS transactions (signature TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blocks (slot INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS acknowledgements (signature TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observer_halt (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);`);
  }
  // Operator reviews of blocking transactions. Each record is written durably when it is
  // applied, so a later halt in the same poll cannot lose the review.
  acknowledgements() { return this.db.prepare('SELECT body FROM acknowledgements ORDER BY rowid').all().map(row => JSON.parse(row.body)); }
  // A plain insert: a second review of the same signature is an error, so a recorded review is never silently replaced.
  saveAcknowledgement(record) { this.db.prepare('INSERT INTO acknowledgements(signature,body) VALUES (?,?)').run(record.signature, JSON.stringify(record)); }
  // The most recent halt. It is replaced by each blocked poll and cleared by a successful one.
  halt() { const row=this.db.prepare('SELECT body FROM observer_halt WHERE id=1').get(); return row ? JSON.parse(row.body) : null; }
  saveHalt(record) { this.db.prepare('INSERT INTO observer_halt(id,body) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(JSON.stringify(record)); }
  clearHalt() { this.db.prepare('DELETE FROM observer_halt WHERE id=1').run(); }
  transaction(signature) { const row=this.db.prepare('SELECT body FROM transactions WHERE signature=?').get(signature); return row ? JSON.parse(row.body) : null; }
  block(slot) { const row=this.db.prepare('SELECT body FROM blocks WHERE slot=?').get(slot); return row ? JSON.parse(row.body) : null; }
  saveTransaction(signature, body) { this.db.prepare('INSERT OR IGNORE INTO transactions(signature,body) VALUES (?,?)').run(signature,JSON.stringify(body)); }
  saveBlock(slot, body) { this.db.prepare('INSERT OR IGNORE INTO blocks(slot,body) VALUES (?,?)').run(slot,JSON.stringify(body)); }
  deleteTransaction(signature) { this.db.prepare('DELETE FROM transactions WHERE signature=?').run(signature); }
  deleteBlock(slot) { this.db.prepare('DELETE FROM blocks WHERE slot=?').run(slot); }
  checkpoint() { const row=this.db.prepare('SELECT body FROM checkpoint WHERE id=1').get(); return row ? JSON.parse(row.body) : null; }
  commit(checkpoint) {
    this.db.exec('BEGIN IMMEDIATE');
    try { this.db.prepare('INSERT INTO checkpoint(id,body) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(JSON.stringify(checkpoint)); this.db.exec('COMMIT'); }
    catch(error) { this.db.exec('ROLLBACK'); throw error; }
  }
  counts() { return {transactions:this.db.prepare('SELECT count(*) n FROM transactions').get().n, blocks:this.db.prepare('SELECT count(*) n FROM blocks').get().n}; }
  close() { this.db.close(); }
}
// The temp file is flushed to disk before rename, so a crash leaves either the old
// or the complete new state, never a renamed file whose contents were not yet written.
export function atomicJson(filename, data) {
  fs.mkdirSync(path.dirname(filename), {recursive:true});
  const temp=`${filename}.${process.pid}.tmp`;
  const fd=fs.openSync(temp,'w',0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data,null,2)+'\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp,filename);
}
// Publishes this process's PID as the lock. The PID is written and flushed to a private
// file, then hard-linked into place. link fails if a lock exists, and no reader can see
// an empty or partial lock.
function publishLock(filename) {
  const temp=`${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd=fs.openSync(temp,'wx',0o600);
  try { fs.writeFileSync(fd,String(process.pid)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.linkSync(temp,filename); return true; }
  catch(error) { if(error.code==='EEXIST') return false; throw error; }
  finally { fs.rmSync(temp,{force:true}); }
}
// 'missing' when no lock exists, null when the content is not a PID.
function lockOwner(filename) {
  let text;
  try { text=fs.readFileSync(filename,'utf8').trim(); }
  catch(error) { if(error.code==='ENOENT') return 'missing'; throw error; }
  return /^[1-9]\d{0,9}$/.test(text) ? Number(text) : null;
}
function processAlive(pid) {
  try { process.kill(pid,0); return true; } catch(error) { return error.code!=='ESRCH'; }
}
// Takeover of a dead owner's lock is serialized by an exclusive marker. Only the marker
// holder may remove the lock, and only after re-reading the same dead owner. Any other
// process that tries meanwhile fails closed.
function takeOverStaleLock(filename, staleOwner) {
  const marker=`${filename}.takeover`;
  let fd;
  try { fd=fs.openSync(marker,'wx',0o600); }
  catch(error) { if(error.code==='EEXIST') throw new Error(`Another observation lock takeover is in progress. If no worker is running, remove ${marker}.`); throw error; }
  try {
    fs.writeFileSync(fd,String(process.pid)); fs.fsyncSync(fd); fs.closeSync(fd); fd=undefined;
    if(lockOwner(filename)!==staleOwner) return false;
    fs.unlinkSync(filename); return true;
  } finally {
    if(fd!==undefined) fs.closeSync(fd);
    fs.rmSync(marker,{force:true});
  }
}
export function acquireLock(filename) {
  fs.mkdirSync(path.dirname(filename), {recursive:true});
  for(let attempt=0;attempt<5;attempt++) {
    if(publishLock(filename)) return ()=>{if(lockOwner(filename)===process.pid)fs.rmSync(filename,{force:true});};
    const owner=lockOwner(filename);
    if(owner==='missing') continue;
    if(owner===null) throw new Error(`Observation lock ${filename} is unreadable. Remove it only after confirming no worker is running.`);
    if(processAlive(owner)) throw new Error('An observation worker already owns this data directory.');
    takeOverStaleLock(filename, owner);
  }
  throw new Error('Observation lock is contended; retry.');
}
