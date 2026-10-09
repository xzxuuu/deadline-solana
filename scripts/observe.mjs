import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PublicKey } from '@solana/web3.js';
import { ReadOnlyRpc } from '../pump/rpc.mjs';
import { ObservationStore,acquireLock } from '../pump/store.mjs';
import { PumpObserver } from '../pump/observer.mjs';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2);let once=false,config={},acknowledge=null;let directory=process.env.OBSERVER_DATA_DIR||path.join(process.env.DEADLINE_LOCAL_DIR?path.resolve(process.env.DEADLINE_LOCAL_DIR):path.join(ROOT,'.local'),'observer');let rpcUrl=process.env.OBSERVER_RPC_URL||'https://api.mainnet-beta.solana.com';let pollMs=Number(process.env.OBSERVER_POLL_MS||15000);
// The target mint must come from one source. A flag never silently overrides a config file.
const mints=new Map();
const addMint=(value,source)=>{if(typeof value!=='string')throw new Error('Mint must be a base58 public key string.');const mint=new PublicKey(value).toBase58();if(!mints.has(mint))mints.set(mint,[]);mints.get(mint).push(source);};
for(let i=0;i<args.length;i++) {
 const flag=args[i];if(flag==='--once'){once=true;continue;}if(flag==='--help'){console.log('Usage: npm run observe -- [--once] [--mint PUBKEY] [--since ISO] [--config FILE] [--data-dir DIR] [--rpc URL] [--acknowledge SIGNATURE]\n--acknowledge records a review of the one transaction recorded as the current venue halt, then coverage continues past it. It refuses any other signature.');process.exit(0);}
 const value=args[++i];if(!value)throw new Error(`Missing value for ${flag}.`);
 if(flag==='--config'){const parsed=JSON.parse(fs.readFileSync(path.resolve(value),'utf8'));if(parsed.mint!==undefined)addMint(parsed.mint,`config ${value}`);config={...config,...parsed};}
 else if(flag==='--mint')addMint(value,'--mint');else if(flag==='--since')config.startAt=value;else if(flag==='--data-dir')directory=path.resolve(value);else if(flag==='--rpc')rpcUrl=value;
 else if(flag==='--acknowledge'){if(acknowledge!==null)throw new Error('Use one --acknowledge per run.');if(!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(value))throw new Error('--acknowledge must be a base58 transaction signature.');acknowledge=value;}
 else throw new Error(`Unknown flag ${flag}.`);
}
if(mints.size>1)throw new Error(`Mint mismatch: ${[...mints].map(([mint,sources])=>`${mint} from ${sources.join(', ')}`).join('; ')}. Use one mint for the config file and flags.`);
if(mints.size===1)config.mint=[...mints.keys()][0];
if(!Number.isSafeInteger(pollMs)||pollMs<5000)throw new Error('Observation polling interval must be at least 5000 ms.');
const release=acquireLock(path.join(directory,'worker.pid'));
let store=null;
try {
 store=new ObservationStore(path.join(directory,'observer.sqlite'));const rpc=new ReadOnlyRpc(rpcUrl);const observer=new PumpObserver({rpc,store,config,snapshotPath:path.join(directory,'state.json'),acknowledge});let stopped=false;let wake;
 function stop(){stopped=true;wake?.();}process.on('SIGINT',stop);process.on('SIGTERM',stop);
 console.log(`Pump observer: ${observer.config.mint}\nRead-only mainnet RPC: ${rpc.label}\nState: ${path.join(directory,'state.json')}\nExecution disabled; no keys are loaded and no transactions are broadcast.`);
 if(acknowledge)console.log(`Acknowledging the recorded halt ${acknowledge}: ${observer.halt.message}`);
 do { const started=Date.now();try{const {state,plans}=await observer.poll();console.log(`${state.lastSuccessAt} finalized ${state.finalizedFence.slot}; ${state.eventCount} trades; ${state.closedRoundCount} shadow rounds; ${plans.filter(p=>p.status==='would_pay').length} new would-pay plans`);}catch(error){console.error(`Coverage blocked: ${error.message}`);if(observer.halt?.acknowledgeable)console.error(`Review ${observer.halt.signature} on an explorer, then rerun with --acknowledge ${observer.halt.signature} to continue past it.`);if(once){process.exitCode=1;break;}}
 if(once||stopped)break;await new Promise(resolve=>{const timer=setTimeout(resolve,Math.max(1000,pollMs-(Date.now()-started)));wake=()=>{clearTimeout(timer);resolve();};});wake=null;
 }while(!stopped);
} finally { store?.close(); release(); }
