import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { normalizeTrades, IDL_MANIFEST } from './decode.mjs';
import { inspectFeeRoute, feeCollectionBlueprint, unrecognizedTargetVenue } from './fees.mjs';
import { resolveTransactionPools } from './pools.mjs';
import { createRoundLedger } from './rounds.mjs';
import { atomicJson } from './store.mjs';

const DEFAULT_MINT='ones1kqJL4mDsqExzaVYSgRZK1zAxNFQ8teuFkXAjW6';
const REFERENCE_EXCLUSIONS=['Ca8nUdfA3vUrGgJZ9ApfhuA2LndbdW6uZYwASzzc4SwM','8RR9GwNV4eHaX8N2kTwHsSyfCH9Jzvzuk3ktm3XxfVzf'];
// Bump decoderRevision for any change to event interpretation or market scope.
export const OBSERVER_IDENTITY=Object.freeze({decoderRevision:3,accountingSchema:1,scope:'pump-curve+canonical-sol-pump-swap',idlCommit:IDL_MANIFEST.commit,idlHashes:Object.fromEntries(Object.entries(IDL_MANIFEST.idls).map(([k,v])=>[k,v.sha256])),sourceHashes:Object.fromEntries(['decode.mjs','rounds.mjs','pools.mjs','fees.mjs','observer.mjs'].map(filename=>[filename,crypto.createHash('sha256').update(readFileSync(new URL(filename,import.meta.url))).digest('hex')]))});
// Every accepted setting is listed. An unrecognized key is an error, never a silent default.
const OBSERVER_SETTINGS=new Set(['mint','startAt','excludedWallets','minBuyLamports','qualificationBasis','settlementDelaySeconds','maxPages','pageSize','maxStoredTransactions']);
// Operational limits change no accounting. Changing them resumes the same ledger in place, so they are
// excluded from the scope fingerprint. Every other setting still requires a separate data directory.
const OPERATIONAL_SETTINGS=new Set(['maxPages','pageSize','maxStoredTransactions']);
// Default cap on raw transactions cached per data directory. See pump/README.md for the storage bound.
export const DEFAULT_MAX_STORED_TRANSACTIONS=100000;
export function observerConfig(input={}, checkpoint=null) {
  for(const key of Object.keys(input))if(!OBSERVER_SETTINGS.has(key))throw new Error(`Unknown observer setting ${key}.`);
  if(checkpoint&&input.mint!==undefined&&new PublicKey(input.mint).toBase58()!==checkpoint.config?.mint)throw new Error('Mint differs from the persisted checkpoint. Use a separate data directory for a different mint.');
  const mint=new PublicKey(input.mint||checkpoint?.config?.mint||DEFAULT_MINT).toBase58();
  const roundSeconds=30;
  let startAt=input.startAt ?? checkpoint?.config?.startAt ?? Math.ceil((Math.floor(Date.now()/1000)-7200)/roundSeconds)*roundSeconds;
  if(typeof startAt==='string') { const parsed=Date.parse(startAt); if(!Number.isFinite(parsed))throw new Error('Observation start time must be an ISO date.'); startAt=Math.ceil(parsed/1000/roundSeconds)*roundSeconds; }
  if(!Number.isSafeInteger(startAt)||startAt%roundSeconds)throw new Error('Observation start time must be a 30-second boundary.');
  const excludedWallets=(input.excludedWallets??checkpoint?.config?.excludedWallets??(mint===DEFAULT_MINT?REFERENCE_EXCLUSIONS:[])).map(v=>new PublicKey(v).toBase58());
  // The default basis is gross, the advertised fee-inclusive 0.05 SOL rule. A checkpoint or config file that names event keeps it.
  const config={mint,startAt,roundSeconds,minBuyLamports:String(input.minBuyLamports??checkpoint?.config?.minBuyLamports??'50000000'),winnerBps:8000,qualificationBasis:input.qualificationBasis??checkpoint?.config?.qualificationBasis??'gross',excludedWallets:[...new Set(excludedWallets)].sort(),settlementDelaySeconds:input.settlementDelaySeconds??checkpoint?.config?.settlementDelaySeconds??30,maxPages:input.maxPages??checkpoint?.config?.maxPages??100,pageSize:input.pageSize??checkpoint?.config?.pageSize??100,maxStoredTransactions:input.maxStoredTransactions??checkpoint?.config?.maxStoredTransactions??DEFAULT_MAX_STORED_TRANSACTIONS};
  if(!/^\d+$/.test(config.minBuyLamports)||BigInt(config.minBuyLamports)<=0n)throw new Error('Minimum buy must be a positive integer lamport string.');
  if(!['event','gross'].includes(config.qualificationBasis))throw new Error('Qualification basis must be event or gross.');
  for(const key of ['settlementDelaySeconds','maxPages','pageSize','maxStoredTransactions'])if(!Number.isSafeInteger(config[key])||config[key]<1)throw new Error(`Invalid ${key}.`);
  if(config.pageSize>1000)throw new Error('Signature page size may not exceed 1000.');
  if(checkpoint) {
    if(!checkpoint.config||configFingerprint(checkpoint.config)!==checkpoint.configFingerprint)throw new Error('Persisted observation settings do not match their fingerprint. Use a separate data directory for a different rule set.');
    if(scopeFingerprint(config)!==scopeFingerprint(checkpoint.config))throw new Error('Observation settings changed. Use a separate data directory for a different rule set.');
  }
  return config;
}
function configFingerprint(config) { return crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex'); }
// Only the accounting scope is compared on resume. Operational limits may be raised in place.
function scopeFingerprint(config) {
  const scope=Object.keys(config).filter(key=>!OPERATIONAL_SETTINGS.has(key)).sort().map(key=>[key,config[key]]);
  return crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

// Snapshot address history at a finalized slot. Each persisted signature anchor
// must actually be encountered; a provider history gap cannot look like success.
export async function scanAddress(rpc,address,{headSlot,startAt,anchor=null,pageSize=100,maxPages=100}={}) {
  const entries=[]; const seen=new Set(); let before,firstAtFence=null,proof=false,pages=0,previousSlot=Infinity;
  for(;pages<maxPages;pages++) {
    const page=await rpc.call('getSignaturesForAddress',[address,{commitment:'finalized',limit:pageSize,...(before?{before}:{})}]);
    if(!Array.isArray(page))throw new Error('Signature history response is invalid.');
    // An empty page only says nothing older exists. It can never prove complete history:
    // a persisted anchor must be found, and bootstrap needs a non-empty pre-start entry.
    if(!page.length) { if(anchor)throw new Error(`Stored signature anchor is absent from RPC history for ${address}.`); throw Object.assign(new Error(`Signature history for ${address} ended without reaching the observation start. An empty page cannot prove complete history; move the start after a pre-start transaction for every coverage address.`),{code:'EMPTY_HISTORY_UNPROVEN'}); }
    for(const item of page) {
      if(!Number.isSafeInteger(item.slot)||item.slot<0||item.slot>previousSlot)throw new Error('Signature history is not in descending slot order.');
      previousSlot=item.slot;
    }
    for(const item of page) {
      if(seen.has(item.signature))throw new Error('RPC signature pagination did not advance.'); seen.add(item.signature);
      if(!Number.isSafeInteger(item.slot)||!item.signature)throw new Error('Invalid signature history entry.');
      if(item.slot>headSlot)continue;
      if(item.confirmationStatus!=='finalized')throw new Error('RPC returned a nonfinalized transaction in finalized history.');
      firstAtFence??={signature:item.signature,slot:item.slot};
      if(anchor&&item.signature===anchor.signature) { if(item.slot!==anchor.slot)throw new Error('Stored signature anchor slot contradicts RPC history.');proof=true;break; }
      let time=item.blockTime;
      if(!Number.isSafeInteger(time))time=await rpc.call('getBlockTime',[item.slot]);
      if(!Number.isSafeInteger(time))throw new Error(`Missing block time at slot ${item.slot}.`);
      if(!anchor&&time<startAt) { proof=true;break; }
      entries.push({...item,blockTime:time});
    }
    if(proof)break;
    const next=page.at(-1)?.signature;if(!next||next===before)throw new Error('RPC signature pagination did not advance.');before=next;
  }
  if(!proof)throw new Error(`Signature backlog exceeds ${maxPages*pageSize} entries; coverage remains incomplete.`);
  return {entries,anchor:firstAtFence||anchor,complete:true,pages:pages+1};
}
export class PumpObserver {
  constructor({rpc,store,config={},snapshotPath,inspect=inspectFeeRoute,onProgress=()=>{},acknowledge=null}) {
    this.rpc=rpc;this.store=store;this.checkpoint=store.checkpoint();this.config=observerConfig(config,this.checkpoint);this.inspect=inspect;this.snapshotPath=snapshotPath;this.onProgress=onProgress;this.active=false;this.phase='starting';this.lastError=null;this.lastErrorCode=null;
    if(this.checkpoint&&JSON.stringify(this.checkpoint.observerIdentity)!==JSON.stringify(OBSERVER_IDENTITY))throw new Error('Checkpoint decoder, IDLs, or observation scope differ. Replay into a separate data directory before resuming.');
    this.halt=store.halt();this.acknowledgements=store.acknowledgements();this.acknowledgeRequest=null;
    // An acknowledgement applies only to the transaction that is recorded as the current halt.
    if(acknowledge!==null&&acknowledge!==undefined) {
      const halt=this.halt;
      if(typeof acknowledge!=='string'||!acknowledge)throw new Error('An acknowledgement must name one transaction signature.');
      if(!halt||halt.signature!==acknowledge)throw new Error(`Acknowledgement refused: ${acknowledge} is not the transaction that blocks coverage. ${halt?.signature?`The recorded halt names ${halt.signature}: ${halt.message}`:'No transaction halt is recorded in this data directory.'}`);
      if(!halt.acknowledgeable)throw new Error(`Acknowledgement refused: ${halt.code} halts cannot be acknowledged. ${halt.message}`);
      this.acknowledgeRequest=acknowledge;
    }
    const settings={...this.config,qualifyingAmountBasis:this.config.qualificationBasis};
    this.ledger=createRoundLedger(settings,this.checkpoint?.ledger??null);
    this.lastSuccessAt=this.checkpoint?.lastSuccessAt??null;this.market=this.checkpoint?.market??null;this.stats={...(this.checkpoint?.stats??{polls:0,newTransactions:0,failedTransactions:0,newEvents:0})};
  }
  // Records an operator's review of one venue halt. It applies only when the exact signature,
  // code, and message match the recorded halt that the operator named. Returns false otherwise,
  // so the poll stays blocked. A recorded review is durable and survives later polls and restarts.
  acknowledgeVenueHalt(error) {
    if(error.acknowledgeable!==true)return false;
    const recorded=this.acknowledgements.find(item=>item.signature===error.signature);
    if(recorded)return recorded.code===error.code&&recorded.reason===error.message;
    const halt=this.halt;
    if(this.acknowledgeRequest!==error.signature||!halt||halt.signature!==error.signature||halt.code!==error.code||halt.message!==error.message||halt.acknowledgeable!==true)return false;
    const record={signature:error.signature,code:error.code,reason:error.message,acknowledgedAt:new Date().toISOString(),source:'operator-cli'};
    this.store.saveAcknowledgement(record);
    this.acknowledgements=[...this.acknowledgements,record];
    this.acknowledgeRequest=null;this.halt=null;this.store.clearHalt();
    return true;
  }
  async block(slot) {
    let value=this.store.block(slot);
    const cached=!!value;
    if(!value)value=await this.rpc.call('getBlock',[slot,{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:1}]);
    if(!value||!Array.isArray(value.signatures)||!value.signatures.every(s=>typeof s==='string'&&s)||new Set(value.signatures).size!==value.signatures.length||!Number.isSafeInteger(value.blockTime)){this.store.deleteBlock?.(slot);throw new Error(`Finalized block ${slot} is unavailable or invalid.`);}
    if(!cached)this.store.saveBlock(slot,value);
    return value;
  }
  async fence() {
    const head=await this.rpc.call('getSlot',[{commitment:'finalized'}]);
    if(!Number.isSafeInteger(head))throw new Error('Invalid finalized head slot.');
    const slots=await this.rpc.call('getBlocks',[Math.max(0,head-8),head,{commitment:'finalized'}]);
    if(!Array.isArray(slots)||!slots.length)throw new Error('No produced finalized block is available for the observation fence.');
    if(slots.some((slot,i)=>!Number.isSafeInteger(slot)||slot<Math.max(0,head-8)||slot>head||(i>0&&slot<=slots[i-1])))throw new Error('Produced block fence contradicts the finalized head or slot order.');
    const slot=slots.at(-1);const block=await this.block(slot);return {slot,blockTime:block.blockTime};
  }
  publish(extra={}) {
    const snapshot=this.ledger.status({recentLimit:100}); const closed=this.ledger.snapshot().closedRounds;
    const state={...snapshot,network:'solana-mainnet',executionEnabled:false,actualPayoutCount:0,observedMint:this.config.mint,qualificationBasis:this.config.qualificationBasis,phase:this.phase,error:this.lastError,errorCode:this.lastErrorCode,halt:this.halt,acknowledgements:this.acknowledgements,limits:{maxStoredTransactions:this.config.maxStoredTransactions,maxPages:this.config.maxPages,pageSize:this.config.pageSize},updatedAt:new Date().toISOString(),lastSuccessAt:this.lastSuccessAt,rpc:this.rpc.label,market:this.market,feeCollection:this.market?feeCollectionBlueprint(this.market):null,finalizedFence:this.checkpoint?.fence??null,stats:{...this.stats,...this.store.counts(),rpc:{...this.rpc.metrics}},idl:{commit:IDL_MANIFEST.commit,hashes:Object.fromEntries(Object.entries(IDL_MANIFEST.idls).map(([k,v])=>[k,v.sha256]))},recentWouldPay:closed.filter(r=>r.status==='would_pay').slice(-20).reverse(),recentRounds:snapshot.recentRounds.slice().reverse(),recentTrades:snapshot.recentTrades.slice().reverse(),scope:'Pump bonding curve and its canonical SOL PumpSwap pool, including router CPIs. Other DEX pools are excluded.',coverageEvidence:`Finalized address history to persisted signature anchors, every relevant transaction fetched and strictly decoded, canonical block transaction order; an additional ${this.config.settlementDelaySeconds}-second clock safety delay is applied.`,...extra};
    if(this.snapshotPath)atomicJson(this.snapshotPath,state);this.onProgress(state);return state;
  }
  async poll() {
    if(this.active)throw new Error('Observation poll is already running.');this.active=true;
    try {
      this.phase='verifying-network';this.publish();await this.rpc.verifyMainnet();
      this.market=await this.inspect(this.rpc,this.config.mint);
      if(!Array.isArray(this.market.coverageAddresses)||!this.market.coverageAddresses.length)throw new Error('Market discovery supplied no observation addresses.');
      const fence=await this.fence();const previous=this.checkpoint?.fence;
      if(previous&&fence.slot<previous.slot)throw new Error('Finalized RPC head regressed; coverage has not advanced.');
      this.phase='indexing-finalized-history';this.publish({scanningFence:fence});
      const scans={},candidates=new Map();
      for(const address of this.market.coverageAddresses) {
        scans[address]=await scanAddress(this.rpc,address,{headSlot:fence.slot,startAt:Math.max(0,this.config.startAt-this.config.settlementDelaySeconds),anchor:this.checkpoint?.anchors?.[address]??null,pageSize:this.config.pageSize,maxPages:this.config.maxPages});
        for(const entry of scans[address].entries)candidates.set(entry.signature,entry);
      }
      const ordered=[...candidates.values()].sort((a,b)=>a.slot-b.slot); const events=[];let fetched=0,failed=0;
      // The raw cache is capped per data directory. The cap stops new fetches before any data is dropped.
      const storageLimit=this.config.maxStoredTransactions;let storedTransactions=this.store.counts().transactions;
      for(const entry of ordered) {
        let tx=this.store.transaction(entry.signature);
        if(!tx) {
          if(storedTransactions>=storageLimit)throw Object.assign(new Error(`Stored transaction limit of ${storageLimit} is reached with ${storedTransactions} transactions cached in this data directory. Nothing was fetched or dropped. Raise maxStoredTransactions to continue, or observe into a new data directory.`),{code:'STORAGE_LIMIT_REACHED'});
          tx=await this.rpc.call('getTransaction',[entry.signature,{commitment:'finalized',encoding:'json',maxSupportedTransactionVersion:1}]);if(!tx)throw new Error(`Finalized transaction ${entry.signature} is unavailable; round coverage is incomplete.`);fetched++;storedTransactions++;
        }
        if(tx.slot!==entry.slot||!tx.meta||!Object.hasOwn(tx.meta,'err')||tx.transaction?.signatures?.[0]!==entry.signature||Object.hasOwn(entry,'err')&&JSON.stringify(entry.err)!==JSON.stringify(tx.meta.err)) {this.store.deleteTransaction?.(entry.signature);throw new Error('Transaction identity, slot, or metadata contradicts signature history.');}
        if(!tx.transaction?.message||typeof tx.transaction.message!=='object'){this.store.deleteTransaction?.(entry.signature);throw Object.assign(new Error(`Transaction ${entry.signature} has no decodable message; coverage is blocked.`),{code:'UNDECODABLE_TRANSACTION',signature:entry.signature});}
        const block=await this.block(entry.slot);const transactionIndex=block.signatures.indexOf(entry.signature);if(transactionIndex<0)throw new Error('Transaction is absent from its canonical finalized block.');
        if(entry.transactionIndex!==undefined&&entry.transactionIndex!==transactionIndex)throw new Error('RPC transaction ordering contradicts the finalized block.');
        if(tx.meta.err!==null){failed++;this.store.saveTransaction(entry.signature,tx);continue;}
        let trades;
        try {
          const resolved=await resolveTransactionPools(this.rpc,tx,this.market);
          trades=normalizeTrades(tx,{mint:this.config.mint,pools:resolved.pools,eligiblePools:resolved.eligiblePoolAddresses,signature:entry.signature,transactionIndex,minBuyLamports:this.config.minBuyLamports,qualificationBasis:this.config.qualificationBasis,excludedWallets:this.config.excludedWallets,strict:true});
        }
        catch(error){this.store.deleteTransaction?.(entry.signature);error.signature??=entry.signature;throw error;}
        // A changed target-mint balance held by an unrecognized program-controlled account
        // is trading through another venue. Its trades are not observed, so coverage stops
        // unless the operator has reviewed this exact halt with --acknowledge.
        const venue=unrecognizedTargetVenue(tx,this.config.mint,trades.map(trade=>trade.user));
        if(venue){
          const error=new Error(`Transaction ${entry.signature} ${venue.code==='UNVERIFIED_TARGET_BALANCES'?'cannot be verified':'moves the target mint through an unrecognized venue'}: ${venue.message}. Coverage is blocked.`);
          error.code=venue.code;error.signature=entry.signature;error.acknowledgeable=venue.code==='UNRECOGNIZED_TARGET_VENUE';
          if(!this.acknowledgeVenueHalt(error))throw error;
        }
        for(const trade of trades) {
          if(trade.creatorFeeLamports===null)throw new Error('A non-SOL event cannot enter the SOL round ledger.');
          const timestamp=Number(trade.timestampSeconds);
          if(!Number.isSafeInteger(timestamp)||Math.abs(timestamp-block.blockTime)>this.config.settlementDelaySeconds)throw new Error('Event clock differs from block time beyond the configured safety delay.');
          events.push({...trade,timestamp,buyLamports:trade.buyLamports??'0',qualifyingBuyLamports:trade.qualifyingBuyLamports??'0'});
        }
        this.store.saveTransaction(entry.signature,tx);
        if((fetched+failed)%10===0)this.publish({pendingTransactions:ordered.length,processedTransactions:ordered.indexOf(entry)+1});
      }
      // Work on a detached ledger so a failed batch cannot partially change the
      // last checkpoint. SQLite raw reads remain useful for retrying that batch.
      const next=createRoundLedger(this.ledger.settings,this.ledger.snapshot());const ingestion=next.ingest(events);
      const cutoff=Math.max(this.config.startAt,fence.blockTime-this.config.settlementDelaySeconds);
      if(cutoff>next.coverageThrough)next.proveCoverage({from:next.coverageThrough,to:cutoff,finalized:true,complete:true,startSlot:previous?.slot??Math.min(fence.slot,...ordered.map(e=>e.slot)),endSlot:fence.slot,proofId:`finalized-address-history:${fence.slot}`});
      const plans=next.finalize();
      const stats={polls:this.stats.polls+1,newTransactions:this.stats.newTransactions+fetched,failedTransactions:this.stats.failedTransactions+failed,newEvents:this.stats.newEvents+ingestion.accepted};
      const lastSuccessAt=new Date().toISOString();
      const checkpoint={schemaVersion:1,observerIdentity:OBSERVER_IDENTITY,config:this.config,configFingerprint:configFingerprint(this.config),ledger:next.snapshot(),anchors:Object.fromEntries(Object.entries(scans).map(([a,s])=>[a,s.anchor])),acknowledgements:this.acknowledgements,fence,market:this.market,lastSuccessAt,stats};
      // The halt is cleared before the commit, so a failed commit records its own halt instead of leaving a stale one.
      this.store.clearHalt();this.store.commit(checkpoint);this.checkpoint=checkpoint;this.ledger=next;this.stats=stats;this.lastSuccessAt=lastSuccessAt;this.phase='watching';this.lastError=null;this.lastErrorCode=null;this.halt=null;
      return {state:this.publish({lastBatch:{transactions:ordered.length,events:events.length,closedRounds:plans.length}}),plans};
    } catch(error) {
      this.lastError=error.message;this.lastErrorCode=/^[A-Z_]+$/.test(error.code??'')?error.code:'COVERAGE_BLOCKED';this.phase='coverage-blocked';
      // The halt is recorded durably so an operator can review it. Only a venue halt raised by the
      // fee guard is acknowledgeable. A failure to save the record is reported and blocks acknowledgement.
      this.halt={signature:error.signature??null,code:this.lastErrorCode,message:error.message,acknowledgeable:error.acknowledgeable===true,recordedAt:new Date().toISOString()};
      try{this.store.saveHalt(this.halt);}catch(storeError){this.halt=null;this.lastError=`${error.message} The halt could not be recorded: ${storeError.message}`;}
      this.publish();throw error;
    }
    finally{this.active=false;}
  }
}
