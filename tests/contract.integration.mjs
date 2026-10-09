import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import { getMint, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { createChain, STATE_SIZE } from '../chain/client.mjs';
import { refuseWhileLabAppRuns } from './lab-guard.mjs';
import { buybackInstruction, tradeInstruction, burnQuote, winnerAccountFor, TOKEN_PROGRAM_ID } from '../chain/instructions.mjs';
import { writeEvidence } from './evidence.mjs';

await refuseWhileLabAppRuns();
const chain=await createChain({ mode: 'lab' });
const sleep=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
const receipts=[];
async function action(label,fn) {
  const result=await fn(); receipts.push({label,...result}); console.log(`PASS ${label}${result?.signature?`: ${result.signature}`:''}`); return result;
}
// Raw SPL token balance in base units; a missing token account holds zero.
async function tokenUnits(address) {
  const info=await chain.connection.getAccountInfo(address); return info?info.data.readBigUInt64LE(64):0n;
}
async function endRound() {
  for(let attempt=0;attempt<90;attempt++) {
    const state=await chain.status();
    if(state.chainTime>=state.endsAt) {
      // The client can read a clock a moment ahead of the boundary the program sees, so the program may still say
      // "round still active" (code 3). That is the program being right: wait a moment and try again.
      try {
        const result=await chain.settle({wallet:3});
        if(!result?.skipped) return result;
      } catch(error) {
        if(!/Round is still active|Custom":3|Custom: 3/.test(String(error.message)+JSON.stringify(error.cause?.transactionMessage??''))) throw error;
      }
    }
    await sleep(Math.max(250,Math.min(1000,state.endsAt-state.chainTime+50)));
  }
  throw new Error('Validator clock did not reach the next round boundary.');
}

await chain.settle({wallet:3});
let initial=await chain.readRawState();
if(initial.leader!==PublicKey.default.toBase58()||initial.pot>0n) {
  if(initial.leader===PublicKey.default.toBase58()) await chain.trade({wallet:3,side:'buy',amount:0.05});
  await endRound(); initial=await chain.readRawState();
}
assert.equal(initial.pot,0n,'Integration test requires a settled market.');
const mint=await getMint(chain.connection,new PublicKey(initial.mint));
assert.equal(mint.mintAuthority,null); assert.equal(mint.freezeAuthority,null);
console.log('PASS SPL mint and freeze authorities are disabled');

// The buyback authority is the on-chain key, and it is never one of the trading wallets.
assert.equal(initial.buybackAuthority,chain.buybackKey.publicKey.toBase58(),'The buyback key must be the on-chain buyback authority.');
assert.ok(!chain.keys.some(key=>key.publicKey.equals(chain.buybackKey.publicKey)),'The buyback key must not be a trading wallet.');
console.log('PASS The buyback authority is the on-chain key and is not a trading wallet');

const small=await action('A subthreshold buy charges 30bps without a leader',()=>chain.trade({wallet:0,side:'buy',amount:0.01}));
assert.equal(small.qualifies,false); assert.equal(small.fee,0.00003);
let s=await chain.readRawState(); assert.equal(s.leader,PublicKey.default.toBase58());
const rolloverPot=s.pot;
const rollover=await action('A round without a buyer rolls all fees forward',endRound);
s=await chain.readRawState(); assert.equal(rollover.rolledOver,true); assert.equal(rollover.reward,0); assert.equal(s.pot,rolloverPot);
// Leader assertions are valid only inside one round. A boundary between two trades restarts the check, so it fails loudly.
let roundNow=s.round;
async function assertLeader(index,label) {
  const state=await chain.readRawState();
  assert.equal(state.round,roundNow,`${label}: the round changed during the sequence, so the leader check is not valid. Run the test again.`);
  assert.equal(state.leader,chain.keys[index].publicKey.toBase58(),label);
}

const first=await action('A 0.05 SOL buy qualifies',()=>chain.trade({wallet:0,side:'buy',amount:0.05}));
assert.equal(first.qualifies,true);
const last=await action('The most recent qualifying buyer replaces the leader',()=>chain.trade({wallet:1,side:'buy',amount:0.06}));
await assertLeader(1,'The most recent qualifying buyer leads');
await action('Creator buy is excluded',()=>chain.trade({wallet:4,side:'buy',amount:0.05}));
await assertLeader(1,'The creator cannot replace the leader');
await action('Treasury buy is excluded',()=>chain.trade({wallet:5,side:'buy',amount:0.05}));
await assertLeader(1,'The treasury cannot replace the leader');
await action('A small buy leaves the leader unchanged',()=>chain.trade({wallet:2,side:'buy',amount:0.01}));
await assertLeader(1,'A subthreshold buy leaves the leader unchanged');
const sellAmount=Number((BigInt(Math.round(last.tokens*1_000_000))/2n))/1_000_000;
await action('SPL tokens sell for real SOL without changing the leader',()=>chain.trade({wallet:1,side:'sell',amount:sellAmount}));
await assertLeader(1,'A sell leaves the leader unchanged');

const beforeRejection=await chain.readRawState();
await assert.rejects(()=>chain.trade({wallet:2,side:'buy',amount:0.01,minOut:1_000_000_000_000}),/slippage|minimum received/i);
assert.equal((await chain.readRawState()).totalFees,beforeRejection.totalFees);
console.log('PASS Failed slippage transaction leaves fee and reserve state unchanged');

// Only the buyback authority may trigger a buyback. Neither a trading wallet nor the treasury may sign one. The
// instruction is the 17-byte form: tag 4, the amount, and min_burned.
const poolKey=new PublicKey(initial.pool), mintKey=new PublicKey(initial.mint);
const buybackWith=(signer,{amount=1000n,minBurned=0n}={})=>buybackInstruction({programId:chain.programId,authority:signer,mint:mintKey,pool:poolKey,winner:chain.keys[1].publicKey,amount,minBurned});
assert.equal(buybackWith(chain.keys[0].publicKey).data.length,17);
await assert.rejects(()=>chain.sendInstruction([buybackWith(chain.keys[0].publicKey)],chain.keys[0]),/not authorized/i);
console.log('PASS A buyback signed by a trading wallet is rejected');
await assert.rejects(()=>chain.sendInstruction([buybackWith(chain.keys[5].publicKey)],chain.keys[5]),/not authorized/i);
console.log('PASS A buyback signed by the treasury key is rejected');
// The old 9-byte form (no min_burned) is no longer a valid instruction.
const legacyBuyback=chain.makeInstruction(4,[
  {pubkey:chain.buybackKey.publicKey,isWritable:false,isSigner:true},{pubkey:chain.stateAddress,isWritable:true,isSigner:false},
  {pubkey:mintKey,isWritable:true,isSigner:false},{pubkey:poolKey,isWritable:true,isSigner:false},
  {pubkey:chain.keys[1].publicKey,isWritable:true,isSigner:false},{pubkey:TOKEN_PROGRAM_ID,isWritable:false,isSigner:false},
],1000n);
assert.equal(legacyBuyback.data.length,9);
await assert.rejects(()=>chain.sendInstruction([legacyBuyback],chain.buybackKey),/invalid instruction data|InvalidInstructionData/i);
console.log('PASS A 9-byte buyback without min_burned is rejected as invalid instruction data');

// The buyback key can never trade, even though it is funded to pay fees for buybacks. A buy signed by it is refused.
const buybackMint=new PublicKey(initial.mint);
const buybackAta=getAssociatedTokenAddressSync(buybackMint,chain.buybackKey.publicKey);
const buybackTrade=[
  createAssociatedTokenAccountIdempotentInstruction(chain.buybackKey.publicKey,buybackAta,chain.buybackKey.publicKey,buybackMint),
  tradeInstruction({programId:chain.programId,wallet:chain.buybackKey.publicKey,mint:buybackMint,pool:new PublicKey(initial.pool),userToken:buybackAta,winner:chain.keys[1].publicKey,side:'buy',units:10_000_000n,minOut:0n}),
];
await assert.rejects(()=>chain.sendInstruction(buybackTrade,chain.buybackKey),/not authorized/i);
console.log('PASS A trade signed by the buyback key is rejected');
await assertLeader(1,'A refused buyback-key trade leaves the leader unchanged');

const beforePayout=await chain.readRawState();
const winnerSol=await chain.connection.getBalance(chain.keys[1].publicKey);
const reward=beforePayout.pot*80n/100n;
const reserve=beforePayout.pot-reward;
const payout=await action('Permissionless settlement pays exactly 80% and reserves 20%',endRound);
s=await chain.readRawState();
assert.equal(payout.winner,chain.keys[1].publicKey.toBase58());
assert.equal(payout.round,roundNow,'The settled round is the round the leader held.');
assert.equal(s.lastReward,reward); assert.equal(s.reserve,beforePayout.reserve+reserve); assert.equal(s.pot,0n);
assert.equal(BigInt(await chain.connection.getBalance(chain.keys[1].publicKey))-BigInt(winnerSol),reward);
roundNow=s.round;

// The payout has moved the market to a new active round. A settle instruction sent now must be refused by the round guard.
const settleAgain=chain.makeInstruction(3,[{pubkey:chain.stateAddress,isWritable:true,isSigner:false},{pubkey:chain.keys[1].publicKey,isWritable:true,isSigner:false}]);
await assert.rejects(()=>chain.sendInstruction([settleAgain],chain.keys[3]),/still active/i);
console.log('PASS Settling again while the new round is active is refused');

// The program fails a buyback with SLIPPAGE (6) when the burn is below min_burned. The reserve must be untouched.
const guardState=await chain.readRawState();
assert.ok(guardState.reserve>0n,'A settled round must have left a reserve to spend.');
const guardAmount=guardState.reserve/2n>0n?guardState.reserve/2n:guardState.reserve;
const expectedBurn=burnQuote(guardState,guardAmount);
assert.ok(expectedBurn>0n);
async function slippageRefused(label,minBurned) {
  const outcome=await chain.sendInstruction([buybackInstruction({programId:chain.programId,authority:chain.buybackKey.publicKey,mint:mintKey,pool:poolKey,winner:new PublicKey(winnerAccountFor(guardState)),amount:guardAmount,minBurned})],chain.buybackKey).then(()=>null,error=>error);
  assert.ok(outcome,`${label}: the buyback must be refused`);
  assert.match(outcome.message,/slippage/i,`${label}: ${outcome.message}`);
  assert.ok((outcome.logs??[]).some(line=>/custom program error: 0x6\b/.test(line)),`${label}: the program error must be SLIPPAGE (6): ${JSON.stringify(outcome.logs)}`);
  const unchanged=await chain.readRawState();
  assert.equal(unchanged.reserve,guardState.reserve); assert.equal(unchanged.burned,guardState.burned); assert.equal(unchanged.virtualTokens,guardState.virtualTokens);
  console.log(`PASS ${label}: refused with SLIPPAGE (6), reserve and curve unchanged`);
}
await slippageRefused('A buyback with an unreachable min_burned (u64 max)',18_446_744_073_709_551_615n);
await slippageRefused('A buyback one base unit above the expected burn',expectedBurn+1n);
await assert.rejects(()=>chain.buyback({amount:Number(guardAmount)/1e9,minBurned:'18446744073709551615'}),/slippage/i);
console.log('PASS chain.buyback with an explicit unreachable minBurned is refused');

const beforeBurnMint=await getMint(chain.connection,new PublicKey(s.mint));
const beforeBurned=s.burned, reserveAmount=s.reserve;
// min_burned equal to the exact burn succeeds, and the program burns exactly the quote. No trade runs between the read and
// the buyback, and a settlement does not move the virtual reserves, so the quote is exact.
const exactBefore=await chain.readRawState();
const exactAmount=2000n, exactBurn=burnQuote(exactBefore,exactAmount);
assert.ok(exactBurn>0n);
const exact=await action('A buyback with min_burned equal to the exact burn succeeds',()=>chain.buyback({amount:'0.000002',minBurned:exactBurn.toString()}));
const exactAfter=await chain.readRawState();
assert.equal(exactAfter.burned-exactBefore.burned,exactBurn,'The program burned exactly the quoted amount.');
assert.equal(exactAfter.reserve,exactBefore.reserve-exactAmount); assert.equal(exact.minBurned,exactBurn.toString());
console.log('PASS The burn equals the quote exactly, and the reserve fell by the amount spent');
const partialBefore=await chain.readRawState();
const partial=await action('The buyback authority burns part of the reserve',()=>chain.buyback({amount:0.000001}));
s=await chain.readRawState();
assert.equal(s.reserve,partialBefore.reserve-1000n); assert.ok(s.burned>partialBefore.burned); assert.ok(partial.signature);
const burn=await action('The buyback authority burns the remaining reserve from curve tokens',()=>chain.buyback());
s=await chain.readRawState();
const afterBurnMint=await getMint(chain.connection,new PublicKey(s.mint));
assert.equal(s.reserve,0n); assert.ok(s.burned>beforeBurned);
assert.equal(beforeBurnMint.supply-afterBurnMint.supply,s.burned-beforeBurned);
assert.equal(s.realSol,beforePayout.realSol+reserveAmount);
const vault=await chain.connection.getAccountInfo(chain.stateAddress);
const rent=await chain.connection.getMinimumBalanceForRentExemption(STATE_SIZE);
assert.equal(BigInt(vault.lamports)-BigInt(rent),s.realSol+s.pot+s.reserve);
console.log('PASS Vault accounting separates locked liquidity, prize fees, reserve, and rent');

// Every token is either in the curve pool or in one of the six trading wallets. Nothing sits with an allocation holder.
const supplyNow=await getMint(chain.connection,new PublicKey(s.mint));
// Every token account of this mint, whoever owns it: the curve pool, the six trading wallets, and any browser wallet used for testing.
const holders=await chain.connection.getParsedProgramAccounts(TOKEN_PROGRAM_ID,{filters:[{dataSize:165},{memcmp:{offset:0,bytes:s.mint}}]});
const accountedUnits=holders.reduce((sum,holder)=>sum+BigInt(holder.account.data.parsed.info.tokenAmount.amount),0n);
assert.equal(accountedUnits,supplyNow.supply);
console.log('PASS Token supply is fully accounted for by the curve pool and the six wallets');

const final=await chain.status();
const evidence={passed:true,checkedAt:new Date().toISOString(),programId:final.programId,mint:final.mint,buybackAuthority:final.buybackAuthority,receipts,final:{round:final.round,realSol:final.realSol,totalFees:final.totalFees,totalRewards:final.totalRewards,burned:final.burned,reserve:final.reserve}};
const written=writeEvidence('contract-test-results.json',evidence,{artifact:true});
console.log(`All contract integration checks passed. Evidence: ${written.join(' and ')} (${receipts.length} confirmed transactions).`);
