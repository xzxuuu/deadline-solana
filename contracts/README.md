# Independent 1BUY market program

This program is an independently written equivalent of the observable trading and round-reward behavior. The inspected public application uses Pump.fun creator-fee distribution and a backend treasury signer for payouts. This implementation instead enforces the curve, last qualifying buyer, round boundaries, fee accounting, payouts, and burn operation in an original Solana program. It has no dependency on the original mint, treasury, or Pump.fun. The program holds no cluster-specific address: the same binary runs on a local validator, devnet, or mainnet-beta, and the application picks the cluster.

## Running

From the project root, `npm run local` starts the validator and application, builds/deploys the program when required, and initializes a market. The application is served at http://127.0.0.1:4317. The validator listens at http://127.0.0.1:18899, with websocket port 18900 and faucet port 18901.

For separate terminals, run `bash scripts/start-validator.sh --foreground`, then `bash scripts/deploy-contract.sh`, then the web server. The `--foreground` form keeps the validator attached to a terminal or a persistent command session. A short-lived command runner may terminate background processes despite `nohup`.

`node tests/contract.integration.mjs` runs confirmed transactions over actual 30-second validator-clock rounds. It checks buy/sell token transfers, creator fees, minimum-buy eligibility, creator/treasury exclusions, rollover, payout amounts, duplicate-settlement rejection, buyback authority authorization, actual SPL supply burn, and the vault accounting identity. Stop the web server's automatic settlement before running this test. `node tests/review-contract.mjs` only simulates adversarial instructions without broadcasting them.

`CARGO_NET_OFFLINE=true cargo test --locked --manifest-path contracts/onebuy/Cargo.toml` runs the host unit tests. `npm run verify` does not run them. They have two parts:

- Pure helpers: the 352-byte layout, the ProgramData upgrade-authority check, the buyback authority rules (it cannot trade, and it must differ from the payer, creator, treasury, and every other account `initialize` names), the pre-funded vault plan, the zero-balance and funded leader payouts, which leaders can be paid at all, the 17-byte buyback data and its price guard, the burn quote with fixed vectors, and the solvency check.
- Whole instructions, run in-process against a small model of the runtime. The model has the Clock and Rent sysvars, the system transfer, and the SPL token transfer and burn, and it applies the two credit rules the payout paths depend on (an executable account cannot be credited, and a zero-balance account cannot take a rent-paying balance). It drives a full lifecycle (buy, settle through the next trade, sell, buyback, plain settle) and checks after each step that the vault holds exactly rent plus the tracked funds. It also covers a sandwiched buyback failing with `SLIPPAGE`, an executable or foreign-owned leader that cannot freeze the market, the authority checks, and the solvency failure. It is not the validator: the validator suites remain the evidence for CPI account rules, compute use, and rent.

`node tests/contract.boundary.mjs` deliberately waits for each round to expire without calling the keeper, then executes a buy, a sell, and a buyback that each settle the old round in the same instruction. It verifies the prior winner receives exactly the old reward while each new action executes, checks new fee isolation and vault accounting, and archives confirmed transaction receipts. `node tests/boundary-review.mjs` simulates those three expired-round paths without broadcasting; it requires an expired round with a nonzero leader.

## Local economics

- Supply: 1,000,000,000 SPL tokens with six decimals. All of it starts in the curve pool. The creator holds no tokens at launch, and `initialize` requires the pool and the mint to hold exactly this supply. Mint and freeze authorities are disabled. The creator buys from the curve like any other wallet.
- Curve: virtual reserves of 30 SOL and 1,073,000,000 tokens. A buy deposits its net SOL into real curve liquidity and receives actual SPL tokens. A sell transfers SPL tokens back and receives real SOL. An output may never exceed the actual token inventory or real curve SOL reserve.
- Creator fee: 30 basis points, or 0.3%, on the gross SOL amount of each buy and sell. This market models the creator fee only. It has no Pump.fun protocol fee, graduation, AMM migration, or external liquidity.
- Eligibility: the latest buy of at least 0.05 SOL in a round becomes its leader. The threshold uses gross buy SOL. The creator and treasury addresses cannot be the leader, and neither can the buyback authority, because it cannot trade. This exclusion is by address only. Any other wallet, including one an operator funds or controls, can win. Small buys and sells still generate fees but leave the leader unchanged.
- Rounds: fixed 30-second Unix-time boundaries read from the on-chain `Clock` sysvar. Buying does not extend the timer. A permissionless settlement or the next trade settles an expired round before applying a new trade.
- Payout: 80% of accrued creator fees goes to the leader; the remaining 20% is booked to the buyback reserve. If no buyer qualifies, the full fee pot rolls forward. A settled round cannot pay again.
- Leaders that cannot be paid: the round settles as if nobody had qualified, so nobody is paid and the full pot rolls forward, when the leader's account holds zero lamports, is executable, or is not owned by the System program. The runtime refuses to credit a rent-paying balance to an uninitialized wallet, and it refuses to change the balance of an executable account, so paying either would fail the whole instruction and block settlement, trades (sells too), and buybacks. A leader reaches the slot by paying from a System-owned account with no data, and afterwards only its own key can change that account, so the rule can only forfeit a round the leader chose to forfeit. No caller and no account flag a caller sets can trigger it. A last qualifying buyer whose wallet ends its buy at zero lamports, for example by spending its whole balance, is such a leader when the round settles. Keep a nonzero balance after the last qualifying buy to remain payable.
- Buyback: only the buyback authority stored on-chain at `initialize` can spend the reserve against the curve and burn the resulting SPL tokens. Every buyback carries `min_burned` and fails with `SLIPPAGE` when the burn is smaller. The treasury has no buyback role; it is used only for exclusion. Reserve SOL becomes locked curve liquidity, and the actual mint supply falls by the burned amount. The operation does not withdraw SOL to the treasury or the buyback authority.

All arithmetic uses integer lamports, token base units, and checked operations. Quote multiplication uses 128-bit intermediates, and every quote rounds down. The vault's accounting identity is `lamports - rent >= real curve SOL + current fee pot + buyback reserve`. Every trade, settlement, and buyback keeps it at equality. Any surplus is SOL sent to the vault outside the program, which is never tracked; see Known economic limits. Winner payments cannot spend locked curve liquidity, and sells cannot spend prize or buyback funds.

The identity is also enforced. Every instruction that changes state ends, after its last payout, by checking that the vault holds at least rent plus the tracked sum, and it fails with `BAD_STATE` if not. A payout larger than the tracked decrease therefore cannot commit, whatever caused it. The check allows a surplus and never fails a correct flow.

For an action that crosses a round boundary, the program advances round accounting before executing the action's token and system calls, then transfers the old winner's reward after the last cross-program invocation. Deferring this lamport transfer keeps each CPI account subset balanced. The pending reward comes only from the expired round's pot; the action's newly collected fees belong to the new round. Explicit settlement has no CPI and pays immediately.

## Buyback price guard

The buyback instruction data is 17 bytes: tag `4`, then `amount` (u64 LE, lamports of reserve to spend), then `min_burned` (u64 LE, token base units). Any other length fails with `InvalidInstructionData`; the old 9-byte form is rejected.

The program computes the burn from the current virtual reserves, exactly as before:

```
burned = floor(virtual_tokens * amount / (virtual_sol + amount))
```

It fails with `SLIPPAGE` (6) when `burned < min_burned`, before any token call and with no effect. `min_burned = 0` disables the guard. A burn of zero tokens still fails with `BAD_AMOUNT`, and an `amount` above the reserve fails with `BAD_AMOUNT`. A pool that holds fewer tokens than the burn needs fails with `LOW_LIQUIDITY`. Reference values for the formula, pinned by a unit test: with the starting reserves, `amount = 1,000,000,000` burns `34,612,903,225,806` and `amount = 1` burns `35,766`.

What the guard does, and does not do:

- A buyback is a public, predictable purchase against a curve that anyone can trade. A trader who sees it coming can buy first to lift the price, let the buyback burn fewer tokens, and sell after. The guard bounds how far the burn can be cheapened to the tolerance the authority chose, and a buyback pushed past that fails instead of executing at a worse price. It does not remove the incentive to trade ahead, and each trade there pays the 0.3% creator fee on both legs.
- The authority computes `min_burned` off-chain: quote `burned` from the current state, then subtract a tolerance, for example `min_burned = burned * (10000 - toleranceBps) / 10000`. Use a tight tolerance. A failed attempt costs only the transaction fee, and the authority retries with a fresh quote.
- Submit the transaction through a private channel (a private RPC or a block-engine bundle) rather than the public mempool, so a trader cannot see it before it lands. The guard limits the damage if it leaks, and the private channel makes leaking less likely. Use both.
- The signer picks the guard, so a leaked buyback key can submit `min_burned = 0`. See Known economic limits for what that key can and cannot do.

## Known economic limits

These behaviors are part of the program as written.

- The creator holds no tokens at launch, and there is no creator allocation. The creator buys from the curve like any other wallet. Its trades are ordinary curve trades, and their creator fees enter the round pot. The creator address cannot win a round.
- The last qualifying buyer can be a sybil wallet, meaning one operator controlling several wallets. This is an accepted rule of the game, and the program does not change it. Such a buyer still pays the curve price for the tokens it buys and carries the same price risk as any other buyer.
- Creator and treasury exclusion is by address only, and this is accepted. Any other wallet, including one an operator controls, is not excluded and can win a round.
- The treasury key is exclusion-only. It has no buyback authority and cannot trigger a buyback or burn. The buyback authority is a separate key stored on-chain at `initialize`. It must sign `initialize`, which proves possession of the key. `initialize` rejects a buyback authority equal to the payer (the upgrade authority), the creator, the treasury, any other account it names, or the default address. The buyback authority cannot buy, sell, or win a round, because `trade` rejects it with `UNAUTHORIZED`. Another wallet the operator controls can still trade and win; the program knows only the buyback key. Neither key can be changed by an instruction after `initialize`; a different key requires a new program deployment and a new market.
- A leaked buyback key can spend the buyback reserve against the curve with `min_burned = 0`, at a price a colluding trader has set. The loss is bounded by the reserve at that moment. The key cannot withdraw SOL, move tokens out of the pool, trade, win a round, or touch the fee pot or curve liquidity. Keep it funded only for transaction fees.
- The last qualifying buyer of a round takes 80% of the round's entire fee pot, not only the fees that buyer paid.
- A last qualifying buyer that ends its buy at zero lamports forfeits the round to the next pot. A leader that makes its account executable or reassigns it to another program before settlement forfeits the same way. The program does not prevent either, because paying them is impossible. See Local economics.
- A trader who is also the leader of the round being settled, and who spends its whole balance in that same trade through a separate fee payer, can be left with a reward smaller than the rent-exempt minimum credited to an empty account. The runtime rejects that transaction and nothing changes. The trader retries with a smaller amount. No other wallet is affected.
- The buyback can be front-run, bounded by the price guard but not eliminated. See Buyback price guard.
- SOL sent to the vault outside the program after `initialize` is not tracked, and no instruction can recover it. Every transfer out of the vault is sized from tracked amounts, so the surplus stays in the vault. Reconciliation must check `lamports - rent >= tracked sum`, not equality.
- Round boundaries use the cluster `Clock`, which can differ from wall time by a few seconds, and every transaction in a block sees the same timestamp. A trade near a boundary can land in the next round. Interfaces should show chain time, and players should not rely on the last second.
- A settlement, trade, or buyback that arrives after a round ends must name the leader as the winner account. If the leader changed after a transaction was built, the transaction fails with `BAD_ACCOUNT` and nothing changes. Wallet-signed trading must read the state again, rebuild with the new winner, and sign again.
- Until the upgrade authority is finalized or moved to a multisig, that authority can deploy a replacement program. A replacement could move the vault's SOL, the pool's tokens, or the buyback authority, so the upgrade authority is a trust assumption. The mainnet steps are in the next section.
- No independent audit has covered this program. The review notes below are an internal review.

## Program review for mainnet

Reviewed in this revision: arithmetic, account validation, CPI ordering, the lamport identity, and compute use. Findings:

- Fixed: a leader that became executable, or was reassigned to another program, after its qualifying buy could not be credited, and that would have failed every later settlement, trade (sells included), and buyback. No instruction could have recovered the market, so every lamport in the vault would have been stuck until an upgrade. It now rolls the pot forward like an unfunded leader. The condition depends only on the leader's own account, not on any flag a caller controls, because a caller-controlled condition (for example a read-only winner) would let anyone forfeit a leader's pot.
- Added: the buyback price guard, and the solvency check that ends every state-changing instruction. Both are described above.
- Added: a buyback whose burn exceeds the pool's token balance now fails with `LOW_LIQUIDITY` before the token call instead of inside the token program.
- Checked and unchanged: all curve, fee, reward, and buyback arithmetic is checked, rounds against the caller, and never overflows `u64` (the products use `u128`). The curve product never falls after a buy, a sell, or a buyback, and virtual SOL minus real SOL stays at exactly 30 SOL. A sell that would need more SOL than the real curve reserve is refused with `LOW_LIQUIDITY`.
- Checked and unchanged: every token and system call goes to a program whose address the program has checked (`initialize`, `trade`, `buyback`), the pool and mint are matched to the stored addresses, a trade's token account must belong to the signing wallet and the market mint, and the vault is the only authority of the pool. State is read only from the one program-derived address, and only `initialize`, which only the upgrade authority can run, can create it.
- Checked and unchanged: the old winner is paid after the last CPI, so each CPI sees a balanced account subset, and state is written only after the final payout.
- Compute: each instruction does a bounded number of syscalls and CPIs: a buy makes two (the system transfer and a token transfer), a sell and a buyback make one token call, and `initialize` makes at most three system calls. Estimated well under 40,000 compute units for a trade and under 60,000 for `initialize`. These are estimates, not measurements, since no validator runs in the unit tests. Read the `consumed N of M compute units` lines from the rehearsal on the target cluster, then set `COMPUTE_UNIT_LIMIT` with headroom. The default 200,000 limit is ample.
- Deliberately not changed: `initialize` and `settle` ignore extra instruction data bytes, because a stricter rule would be a layout change with no safety effect (nothing in them is read from the data). The state layout, the magic, every offset, every error code, and every log line the indexer parses are unchanged.

## Upgrade authority and mainnet steps

The mainnet upgrade authority must be finalized or moved to a multisig after `initialize`. Nothing in this repository runs these steps, and the local scripts do not perform them. Run them manually, in this order:

1. Choose a dedicated deployer key for the first deploy. It becomes the initial upgrade authority and must sign `initialize`. Do not reuse the local demo keys under `.local/`. Fund it for the program account rent, the market accounts, and fees.
2. Build the SBF binary and deploy it with the deployer key. The local equivalent is in `scripts/deploy-contract.sh`. Rehearse the whole sequence on devnet first, with the exact binary you intend to ship.
3. Run `initialize` with the deployer key as payer and all ten accounts (listed below). Account 9 is the buyback authority public key. Generate it as a separate key, not the deployer, creator, or treasury key, and sign the transaction with it as well, because `initialize` requires that signature. The call fails with `UNAUTHORIZED` if the payer is not the current upgrade authority, with `BAD_ACCOUNT` if the buyback authority is the default address or equals the payer, creator, treasury, or another account `initialize` names, and with the runtime's missing-signature error if the buyback key does not sign.
4. Verify the new state before any further step. The account must be 352 bytes and begin with `1BUYV002`. The buyback authority at offset 320 must be the intended key. The pool and the mint must each hold 1,000,000,000,000,000 base units. Confirm by hand that the buyback key is not any trading wallet. The program cannot see trading wallets, so `initialize` cannot check this. Also confirm the deployed bytes: `solana program dump <PROGRAM_ID> deployed.so --url <RPC_URL>`, then compare the start of that file with the `.so` you built (the dump can carry trailing zero padding, so compare the first N bytes, where N is the size of the built file, for example with `cmp -n`).
5. Move or finalize the upgrade authority. To move it to a multisig, run `solana program set-upgrade-authority <PROGRAM_ID> --new-upgrade-authority <MULTISIG_ADDRESS> --keypair <deployer.json> --url <RPC_URL>`. A program-derived multisig address may need `--skip-new-upgrade-authority-signer-check`. To finalize it, run `solana program set-upgrade-authority <PROGRAM_ID> --final --keypair <deployer.json> --url <RPC_URL>`.
6. Confirm the result with `solana program show <PROGRAM_ID> --url <RPC_URL>`. The authority line must show the multisig address, or no authority if finalized.

Step 5 must come after step 3. Once the authority is finalized, `initialize` can never run. A multisig is not the documented payer for `initialize`, so moving the authority before `initialize` is not supported. Finalizing removes the ability to upgrade the program at all, including any fix to the buyback path. A multisig keeps that option under several keys. Until step 5 is done and confirmed, treat the deployer key as controlling every lamport in the vault.

## Source and adapter

`onebuy/src/lib.rs` is a native Rust Solana program. Instruction tags are: `0` initialize, `1` buy, `2` sell, `3` settle, and `4` buyback/burn, which only the stored buyback authority can sign. The sole state/vault account is the PDA derived from `onebuy-state`. Its serialized layout is fixed at 352 bytes and begins with `1BUYV002`. Ledgers written with the older 320-byte `1BUYV001` layout are rejected and must be redeployed. Integers are little-endian. Field offsets are: creator 8, treasury 40, mint 72, pool 104, round_start 136, round_id 144, leader 152, round_fees 184, reserve_fees 192, total_rewards 200, total_fees 208, virtual_sol 216, virtual_tokens 224, real_sol 232, total_burned 240, last_winner 248, last_reward 280, last_settled_round 288, settlements 296, bump 304 (one byte), and buyback_authority 320 (32 bytes). Bytes 305 through 319 are unused. `round_start` is Unix seconds; clients that show milliseconds multiply by 1000.

### Instruction data

| Tag | Instruction | Data | Bytes |
|---|---|---|---|
| 0 | initialize | `[0]` | 1 (extra bytes are ignored) |
| 1 | buy | `[1, amount, min_out]` | 17 |
| 2 | sell | `[2, amount, min_out]` | 17 |
| 3 | settle | `[3]` | 1 (extra bytes are ignored) |
| 4 | buyback | `[4, amount, min_burned]` | 17 |

Each value after the tag is a u64 little-endian. For a buy, `amount` is gross lamports and `min_out` is the least token base units to receive. For a sell, `amount` is token base units and `min_out` is the least net lamports to receive, after the fee. For a buyback, `amount` is lamports of reserve and `min_burned` is the least token base units to burn. A length other than the one shown fails with `InvalidInstructionData` for tags 1, 2, and 4. An unknown tag fails the same way.

### Accounts

`initialize` (tag `0`) takes ten accounts in this order:

| # | Account | Signer | Writable |
|---|---|---|---|
| 0 | payer (must be the upgrade authority) | yes | yes |
| 1 | vault (state PDA) | no | yes |
| 2 | mint | no | no |
| 3 | pool (token account) | no | no |
| 4 | creator | no | no |
| 5 | treasury | no | no |
| 6 | system program | no | no |
| 7 | token program | no | no |
| 8 | the program's ProgramData account | no | no |
| 9 | buyback authority | yes | no |

The buyback authority must sign, which proves possession of its key before the market goes live. The payer must be the upgrade authority recorded in ProgramData, or the call fails with `UNAUTHORIZED`. A wrong ProgramData address fails with `BAD_ACCOUNT`. Creator, treasury, and buyback authority must be non-default addresses. The buyback authority must also differ from the payer, the creator, the treasury, and every other account listed here; otherwise the call fails with `BAD_ACCOUNT`. A buyback authority that does not sign fails with the runtime's missing-signature error. The pool must hold the entire supply of 1,000,000,000 tokens, be owned by the vault, and have no delegate or close authority, and the mint supply must equal it with decimals 6 and no mint or freeze authority. A vault that already holds lamports is accepted only when it is an empty system account. The program brings it to exactly rent, returning any surplus to the payer or topping it up from the payer, and then assigns it to itself. Initialize must run before the upgrade authority is finalized or moved. Once finalized, ProgramData records no authority, so `initialize` can never run.

`buy` and `sell` (tags `1` and `2`) take eight accounts:

| # | Account | Signer | Writable |
|---|---|---|---|
| 0 | wallet | yes | yes |
| 1 | vault | no | yes |
| 2 | mint | no | no |
| 3 | pool | no | yes |
| 4 | the wallet's token account for the mint | no | yes |
| 5 | winner | no | yes |
| 6 | system program | no | no |
| 7 | token program | no | no |

`settle` (tag `3`) takes two accounts: `0` vault (writable) and `1` winner (writable). It needs no signer other than the transaction fee payer.

`buyback` (tag `4`) takes six accounts in this order:

| # | Account | Signer | Writable |
|---|---|---|---|
| 0 | buyback authority | yes | no |
| 1 | vault | no | yes |
| 2 | mint | no | yes |
| 3 | pool | no | yes |
| 4 | winner | no | yes |
| 5 | token program | no | no |

The signer must equal the stored buyback authority, or the call fails with `UNAUTHORIZED`. The treasury is never accepted as a buyback signer, because `initialize` rejects it. The buyback authority cannot trade, so it never holds the leader slot. Initialize leaves the vault at exactly rent, so the accounting identity starts at equality.

The winner account is the current leader when one exists, and any account, normally the creator, when none does. It is checked, and credited, only when the round has ended. It must be writable in `buy`, `sell`, `settle`, and `buyback`, because any of them can settle an expired round. A read-only winner never forfeits anyone's reward: the transaction fails instead.

### Error codes

Custom program errors, as `Custom(n)`; the validator logs them as `custom program error: 0xn`.

| Code | Name | Raised when |
|---|---|---|
| 1 | BAD_ACCOUNT | An account has the wrong address, owner, mint, or role: wrong system, token, or ProgramData account; a pool, mint, or token account that does not match; a buyback authority that is not distinct; or a winner that is not the leader of an expired round |
| 2 | BAD_STATE | The vault is not the market state (wrong owner, size, magic, or address), or the end-of-instruction solvency check fails |
| 3 | ROUND_ACTIVE | `settle` runs before the round has ended |
| 4 | BAD_AMOUNT | A zero amount; a buyback above the reserve; a burn that rounds to zero tokens; a zero denominator |
| 5 | LOW_LIQUIDITY | The output exceeds the pool's tokens or the real curve SOL; a payout would dip into rent; a buyback burn exceeds the pool's tokens; any subtraction that would go below zero |
| 6 | SLIPPAGE | A buy or sell output is below `min_out` (or is zero), or a buyback burn is below `min_burned` |
| 7 | UNAUTHORIZED | `initialize` payer is not the upgrade authority; the buyback signer is not the stored authority; the buyback authority tries to trade |
| 8 | OVERFLOW | A checked addition or a 128-bit quote does not fit in `u64` |

Other errors come from the runtime or the token program, such as `InvalidInstructionData` (bad tag or length), `MissingRequiredSignature`, `NotEnoughAccountKeys`, and the token program's own insufficient-funds error when a seller lacks tokens.

### Adapter

`../chain/client.mjs` exports `createChain()`. The returned object provides:

```js
const chain = await createChain();
await chain.status();
await chain.quote({ side: 'buy', amount: 0.05 });
await chain.trade({ wallet: 0, side: 'buy', amount: 0.05 });
await chain.trade({ wallet: 0, side: 'sell', amount: 1000, slippageBps: 100 });
await chain.settle();
await chain.buyback();
await chain.fund({ wallet: 0, amount: 25 });
```

Buy amounts are SOL; sell amounts are whole tokens with up to six decimal places. `trade()` enforces a minimum output derived from the current curve quote and defaults to 100 basis points of slippage. A caller may supply `minOut` explicitly. `buyback()` must supply `min_burned`; the adapter derives it from a quote and a tolerance unless the caller passes one. Wallet indices 0–3 are local traders, 4 is creator, and 5 is treasury. The adapter also accepts one of these local wallet public keys. The adapter must never trade with the buyback authority key; that key signs only `initialize` and `buyback`.

Instruction bytes come from one place, `../chain/instructions.mjs`, and the browser builder `../web/chain.js` must agree with it byte for byte; a node test should compare them. Their burn quote must equal the formula above, including the fixed vectors.

The generated program keypair, local wallet keys, buyback authority key, deployment binary, mint metadata, test receipts, and validator ledger live under `.local/`, which is ignored. The buyback authority key is a separate key generated by setup, not the creator key. Private keys belong to this disposable local validator environment and must never be used on a real network. Resetting the validator creates a new local chain; redeploy the program and initialize the market before starting the app again.

The SBF build uses cached platform tools v1.57 because the installed CLI's older default compiler cannot compile current locked crate dependencies. `contracts/onebuy/Cargo.lock` records the dependency graph. Loader and undefined-syscall warnings from the older CLI are followed by an actual deployment and transaction tests; those runtime checks are the verification that matters here.
