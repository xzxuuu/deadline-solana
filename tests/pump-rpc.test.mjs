import test from 'node:test';
import assert from 'node:assert/strict';
import {ReadOnlyRpc,MAINNET_GENESIS,publicRpcLabel} from '../pump/rpc.mjs';
import {ObservationStore} from '../pump/store.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
// Mock responses echo the JSON-RPC id, as a real endpoint does.
const reply=(request,result)=>({jsonrpc:'2.0',id:JSON.parse(request.body).id,result});
test('observation RPC refuses every write before making a request',async()=>{
 let calls=0;const rpc=new ReadOnlyRpc('https://rpc.example',{fetchImpl:async()=>{calls++;},minIntervalMs:0});
 for(const method of ['sendTransaction','sendRawTransaction','requestAirdrop','setIdentity','simulateTransaction'])await assert.rejects(rpc.call(method),/disabled/);
 assert.equal(calls,0);
});
test('RPC verifies network, retries rate limits, and preserves bigint strings',async()=>{
 let calls=0;const rpc=new ReadOnlyRpc('https://rpc.example',{minIntervalMs:0,sleep:async()=>{},fetchImpl:async(_u,request)=>{
 const {method}=JSON.parse(request.body);calls++;
 if(calls===1)return {ok:false,status:429};
 return {ok:true,json:async()=>reply(request,method==='getGenesisHash'?MAINNET_GENESIS:{amount:'18446744073709551615'})};
 }}); await rpc.verifyMainnet();assert.deepEqual(await rpc.call('getTokenAccountBalance'),{amount:'18446744073709551615'});assert.equal(rpc.metrics.retries,1);
 const other=new ReadOnlyRpc('https://rpc.example',{minIntervalMs:0,fetchImpl:async(_u,request)=>({ok:true,json:async()=>reply(request,'local-genesis')})});await assert.rejects(other.verifyMainnet(),/not Solana mainnet/);
 assert.equal(publicRpcLabel('https://key:secret@rpc.example/path?api-key=secret'),'https://rpc.example/');
});
test('a response must answer the request that was sent and is never retried as if it were attributable',async()=>{
 let calls=0;const rpc=new ReadOnlyRpc('https://rpc.example',{minIntervalMs:0,sleep:async()=>{},fetchImpl:async()=>{calls++;return {ok:true,json:async()=>({jsonrpc:'2.0',id:'someone-else',result:'stale'})};}});
 await assert.rejects(rpc.call('getSlot'),/does not match request/);
 assert.equal(calls,1,'A mismatched reply is not retried.');
 assert.equal(rpc.metrics.errors,1);
 const unlabeled=new ReadOnlyRpc('https://rpc.example',{minIntervalMs:0,fetchImpl:async()=>({ok:true,json:async()=>({result:'no id'})})});
 await assert.rejects(unlabeled.call('getSlot'),/does not match request/);
});
test('response bodies are capped while streaming, before any oversized JSON is parsed',async()=>{
 const oversized=(request)=>new Response(JSON.stringify(reply(request,'x'.repeat(4096))));
 const capped=new ReadOnlyRpc('https://rpc.example',{minIntervalMs:0,maxRetries:0,maxResponseBytes:1024,fetchImpl:async(_u,request)=>oversized(request)});
 await assert.rejects(capped.call('getSlot'),error=>error.code==='RPC_RESPONSE_TOO_LARGE'&&/exceeds 1024 bytes/.test(error.message));
 const roomy=new ReadOnlyRpc('https://rpc.example',{minIntervalMs:0,maxRetries:0,maxResponseBytes:1<<20,fetchImpl:async(_u,request)=>oversized(request)});
 assert.equal((await roomy.call('getSlot')).length,4096);
});
test('a declared content length above the cap is refused without reading the body',async()=>{
 let read=false;const headers=new Headers({'content-length':'999999'});
 const rpc=new ReadOnlyRpc('https://rpc.example',{minIntervalMs:0,maxRetries:0,maxResponseBytes:1024,fetchImpl:async()=>({ok:true,headers,get body(){read=true;return null;},json:async()=>{throw new Error('must not parse');}})});
 await assert.rejects(rpc.call('getSlot'),error=>error.code==='RPC_RESPONSE_TOO_LARGE');
 assert.equal(read,false,'The declared size is checked before the body stream is touched.');
});
test('SQLite retains confirmed transactions and one atomic checkpoint across restart',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'onebuy-store-'));const file=path.join(dir,'observer.sqlite');
 try {let store=new ObservationStore(file);store.saveTransaction('s1',{slot:10,amount:'999999999999999999'});store.saveBlock(10,{signatures:['s1']});store.commit({cursor:'s1',ledger:{coverageThrough:30}});store.close();
 store=new ObservationStore(file);assert.equal(store.transaction('s1').amount,'999999999999999999');assert.deepEqual(store.block(10).signatures,['s1']);assert.equal(store.checkpoint().cursor,'s1');assert.deepEqual(store.counts(),{transactions:1,blocks:1});store.close();}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
});
