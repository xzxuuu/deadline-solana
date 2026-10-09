// Regression for a trade/burn that settles an expired round in the same
// instruction. The application's keeper must be suspended during this test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { getMint } from '@solana/spl-token';
import { createChain, STATE_SIZE } from '../chain/client.mjs';
import { refuseWhileLabAppRuns } from './lab-guard.mjs';
import { localDirFrom } from '../chain/network.mjs';
import { parsedReceipt } from '../server/receipts.mjs';
import { writeEvidence } from './evidence.mjs';

await refuseWhileLabAppRuns();
const chain=await createChain({ mode: 'lab' });
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const results=[];
const receiptPath=path.join(localDirFrom(process.env),'receipts.json');

async function record(label,result) {
  const tx=await chain.connection.getParsedTransaction(result.signature,{commitment:'confirmed',maxSupportedTransactionVersion:0});
  assert.ok(tx?.meta,`${label}: confirmed transaction metadata must exist`);
  assert.equal(tx.meta.err,null,`${label}: transaction must succeed`);
  // Tagged with the program and mint, as the server archives them, so the server scopes them to this market.
  const receipt={...parsedReceipt(result.signature,tx),programId:chain.programId.toBase58(),mint:(await chain.readRawState()).mint};
  const archive=fs.existsSync(receiptPath)?JSON.parse(fs.readFileSync(receiptPath,'utf8')):{};
  archive[result.signature]=receipt;
  fs.writeFileSync(receiptPath,JSON.stringify(archive),{mode:0o600});
  results.push({label,...result,receipt});
  console.log(`PASS ${label}: ${result.signature}`);
  return result;
}

async function waitExpired(before) {
  console.log(`Waiting for round ${before.round} to expire without invoking settlement...`);
  for(let attempt=0;attempt<180;attempt++) {
    const clock=await chain.connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY,'confirmed');
    const unix=Number(clock.data.readBigInt64LE(32))*1000;
    // Three extra seconds ensure the transaction's execution bank has crossed it, even on a loaded validator.
    if(unix>=before.roundStart+33000) return;
    await sleep(250);
  }
  throw new Error('Validator Clock did not reach the required deadline.');
}

async function checkPayout(before,after,result,balanceBefore,recipient) {
  const expected=before.pot*80n/100n;
  assert.ok(result.settlement,'The same instruction must settle the previous round.');
  assert.equal(result.settlement.winner,recipient.toBase58());
  assert.equal(after.lastSettledRound,before.round);
  assert.equal(after.lastReward,expected);
  assert.equal(after.totalRewards-before.totalRewards,expected);
  assert.equal(BigInt(await chain.connection.getBalance(recipient))-balanceBefore,expected);
  assert.ok(after.round>before.round);
}

async function checkAccounting() {
  const state=await chain.readRawState();
  const vault=await chain.connection.getAccountInfo(chain.stateAddress);
  const rent=await chain.connection.getMinimumBalanceForRentExemption(STATE_SIZE);
  assert.equal(BigInt(vault.lamports)-BigInt(rent),state.realSol+state.pot+state.reserve);
}

// An explicit settlement puts existing application activity into a known round.
const initial=await chain.settle({wallet:3});
if(initial?.signature) await record('Initial permissionless settlement',initial);

await record('Prepare prior buyer for automatic buy settlement',await chain.trade({wallet:0,side:'buy',amount:0.05}));
let before=await chain.readRawState();
let recipient=chain.keys[0].publicKey;
let recipientBalance=BigInt(await chain.connection.getBalance(recipient));
await waitExpired(before);
const autoBuy=await record('Expired buy pays a different prior winner and transfers SPL tokens',await chain.trade({wallet:1,side:'buy',amount:0.05}));
let after=await chain.readRawState();
await checkPayout(before,after,autoBuy,recipientBalance,recipient);
assert.equal(after.leader,chain.keys[1].publicKey.toBase58());
assert.equal(after.pot,150_000n,'Only the new buy fee may enter the new round pot.');
assert.equal(after.reserve-before.reserve,before.pot-before.pot*80n/100n);
await checkAccounting();

// The new buyer is the old winner here; a different trader sells after expiry.
before=after; recipient=chain.keys[1].publicKey;
recipientBalance=BigInt(await chain.connection.getBalance(recipient));
await waitExpired(before);
const autoSell=await record('Expired sell pays the old winner and transfers seller SPL/SOL',await chain.trade({wallet:0,side:'sell',amount:1000}));
after=await chain.readRawState();
await checkPayout(before,after,autoSell,recipientBalance,recipient);
assert.equal(after.leader,PublicKey.default.toBase58(),'A sell must leave the new round without a leader.');
assert.equal(after.pot,after.totalFees-before.totalFees,'Only the new sell fee belongs in the new round.');
await checkAccounting();

await record('Prepare prior buyer for automatic buyback settlement',await chain.trade({wallet:2,side:'buy',amount:0.05}));
before=await chain.readRawState(); recipient=chain.keys[2].publicKey;
recipientBalance=BigInt(await chain.connection.getBalance(recipient));
assert.ok(before.reserve>0n,'Prior rounds must provide a reserve to burn.');
const mintBefore=await getMint(chain.connection,new PublicKey(before.mint));
await waitExpired(before);
const autoBurn=await record('Expired buyback burns SPL supply and pays the old winner',await chain.buyback());
after=await chain.readRawState();
await checkPayout(before,after,autoBurn,recipientBalance,recipient);
const mintAfter=await getMint(chain.connection,new PublicKey(before.mint));
assert.equal(mintBefore.supply-mintAfter.supply,after.burned-before.burned);
assert.ok(after.burned>before.burned);
assert.equal(after.realSol-before.realSol,before.reserve);
assert.equal(after.reserve,before.pot-before.pot*80n/100n,'The newly settled 20% remains reserved after spending the pre-existing reserve.');
assert.equal(after.pot,0n);
await checkAccounting();

const written=writeEvidence('boundary-test-results.json',{passed:true,checkedAt:new Date().toISOString(),programId:chain.programId.toBase58(),results},{artifact:true});
console.log(`All three expired-round CPI paths passed with exact payouts and vault accounting. Evidence: ${written.join(' and ')}. Confirmed receipts archived in ${receiptPath}.`);
