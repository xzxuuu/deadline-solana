export function parsedReceipt(signature, tx) {
  const keys = tx.transaction.message.accountKeys.map(k => k.pubkey.toBase58());
  return { signature, slot: tx.slot, blockTime: tx.blockTime, confirmed: !tx.meta.err, error: tx.meta.err, fee: tx.meta.fee / 1e9, source: 'rpc', logs: tx.meta.logMessages, instructions: tx.transaction.message.instructions, balances: keys.map((address, i) => ({ address, before: tx.meta.preBalances[i] / 1e9, after: tx.meta.postBalances[i] / 1e9, change: (tx.meta.postBalances[i] - tx.meta.preBalances[i]) / 1e9 })).filter(b => b.change !== 0), preTokenBalances: tx.meta.preTokenBalances, postTokenBalances: tx.meta.postTokenBalances };
}

const addressOf = key => typeof key === 'string' ? key : key?.toBase58?.();

// A receipt belongs to one market only: the program that archived it and the mint it traded. Receipts archived
// before that identity was recorded carry none, so they belong only when one of their program instructions names the mint.
export function receiptBelongs(receipt, { programId, mint }) {
  if (!receipt || typeof receipt !== 'object' || typeof receipt.signature !== 'string') return false;
  if (receipt.programId !== undefined || receipt.mint !== undefined) return receipt.programId === programId && receipt.mint === mint;
  return (Array.isArray(receipt.instructions) ? receipt.instructions : []).some(instruction =>
    addressOf(instruction.programId) === programId && (Array.isArray(instruction.accounts) ? instruction.accounts : []).some(account => addressOf(account) === mint));
}

// A receipt is served only for a transaction that invokes this program, so the receipt route cannot be used to read
// arbitrary transactions from the cluster.
export function involvesProgram(tx, programId) {
  const instructions = tx?.transaction?.message?.instructions;
  return Array.isArray(instructions) && instructions.some(instruction => addressOf(instruction?.programId) === programId);
}
