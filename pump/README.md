# Pump observation engineering

Run `npm run observe -- --config config/observer.example.json` from the project root. The worker reads mainnet and saves a SQLite checkpoint plus an atomic dashboard snapshot in `.local/observer/`. The local web server serves the report at `/observe` and JSON at `/api/observer`. There is no signing or broadcasting path in this worker. A venue halt that an operator has reviewed is continued with `--acknowledge`; see [Operator acknowledgement](#operator-acknowledgement).

## Decoder and market scope

The decoder uses the official Pump, PumpSwap, and Pump Fees IDLs at immutable commit `cb188ce08b5069196eef1f3e4a0c43b70099793b`. Each IDL's SHA256 is checked when the decoder loads. Wide unsigned and signed values retain exact integer precision. Events must originate from successful authenticated program frames or the program's event-authority self-CPI; duplicate log/CPI representations count once, while separate identical emissions retain distinct identities.

An event's bytes must match its pinned layout exactly. Unread bytes after a decoded event are an unknown layout and block coverage. Only documented trailing fields that are absent from older events may default, and a partial field always fails.

The observed market comprises the configured mint's bonding curve and independently derived canonical SOL PumpSwap pool, including router CPIs. Successful routed instructions count when they emit an authenticated event for that market. Unrelated markets, such as events for other mints, do not enter its accounting.

Target-mint movement is checked for every fetched successful transaction. Each changed target-mint balance must sit in a token account whose owner is the bonding curve, Pump's pool authority for the mint, the canonical pool, or an on-curve wallet. A program-derived (off-curve) owner is never a wallet, so it is never exempt, even when a decoded event names it as a trader. Each target-mint token account present before and after the transaction must keep the same owner. A change of owner blocks even when the balance is unchanged, because a reassigned account can then move balances without a recognized trade. The owner rule has not been exercised on a graduation transaction, and the reference mint has not graduated, so a migration that reassigns a target-mint token account would halt for review rather than pass. A wallet-to-wallet transfer is allowed. A missing or malformed owner cannot be shown to be a wallet, so it blocks. A target-mint trade on a noncanonical pool is also an unrecognized venue in strict observation. Unsupported target reward modes, non-SOL quote assets, account owners, fee routes, or unknown event schemas block observation.

Coverage is bounded by address history. The worker indexes the curve, canonical pool, and mint account histories. A trade on another venue is observed only when its transaction references one of those accounts, and the venue check then blocks it. A venue transaction that references none of them is not observed. This is a stated limit of address-history indexing, not a claim of complete market visibility.

## Coverage and ordering

Each poll first verifies mainnet's genesis hash and discovers the market's accounts at finalized commitment. It selects a produced finalized block as its fence. Address histories are paginated backward to previously committed signature anchors.

An empty signature page never proves anything. A short page alone does not prove history exhaustion either. A scan ends in one of two ways. It reaches a persisted anchor, which must be found at its recorded slot. Or, at bootstrap, it reaches a finalized entry whose block time is earlier than `startAt - settlementDelaySeconds`. A scan that reaches its page limit first blocks as a backlog, and a scan that reaches an empty page first blocks with `EMPTY_HISTORY_UNPROVEN`.

### Bootstrap condition

Bootstrap has no persisted anchor, so each of the three coverage addresses (the bonding curve, the canonical pool, and the mint) must prove its own history. The poll completes bootstrap only when every address has a finalized entry older than `startAt - settlementDelaySeconds`, and that entry is reached within `maxPages x pageSize` signatures. This rule is the coverage rule, and it is not changed by this document.

Two consequences follow directly from the rule:

- If an address's first transaction is not earlier than `startAt - settlementDelaySeconds`, no entry can prove that address, and bootstrap blocks with `EMPTY_HISTORY_UNPROVEN`. A start before the mint's creation therefore cannot bootstrap, because the bonding curve has no earlier history.
- The canonical pool account does not exist until the pool is created. A coin without a pool has no pool history, so bootstrap for it blocks with `EMPTY_HISTORY_UNPROVEN` for every start. Bootstrap can complete only after a pool exists and has a finalized entry older than `startAt - settlementDelaySeconds`.

There is no setting for an explicit start anchor. The only remedy for `EMPTY_HISTORY_UNPROVEN` is a start that all three coverage addresses satisfy. If one address has pre-start history beyond `maxPages x pageSize` signatures, bootstrap blocks as a backlog instead, and raising `maxPages` in place is the remedy.

### Replay status of the shipped configuration

`config/observer.example.json` sets `startAt` to 2026-10-02T10:10:00Z (epoch second 1790935800) and sets `qualificationBasis` to `event`. From an empty data directory, its first poll completes only if all three coverage addresses have a finalized entry older than 1790935770 within 10,000 signatures each. The repository does not record the creation times of the mint, the bonding curve, or the canonical pool, so this cannot be verified offline.

The root README states that the supplied configuration starts before the reference mint's creation and that the first replay takes several minutes. Under the rule above, a start before creation leaves the bonding curve with no pre-start entry. The first poll then blocks with `EMPTY_HISTORY_UNPROVEN` and commits nothing. The root README's account of a completed first replay does not follow from this rule and must be corrected there.

`artifacts/pump-observation-test-results.json` (verified 2026-10-02T12:16Z) records a completed replay from 1790935800. Its checkpoint has anchors for two addresses only, the bonding curve and the canonical pool, so the mint address was not scanned in that run. The run predates the `EMPTY_HISTORY_UNPROVEN` rule. It is historical evidence and not a current proof that the shipped configuration replays.

Every candidate transaction is fetched, matched to its signature-history entry, and located in the canonical block's signature list. An explicit failed transaction is recorded without accruing a trade. Successful transactions require a message, a metadata `err` field, strict decoding, and the target-mint check above. Where a transaction contains Pump instructions, its logs must also be complete, because a successful self-CPI cannot be verified without them.

Events are ordered by outer instruction, then execution position. For transactions with logs, the position is the event's log line, or its invoking frame's log line for a CPI event. Log and inner-instruction positions are never compared against each other. Within the round ledger, `(slot, transactionIndex, eventIndex)` ordering means worker arrival order cannot change the winner. Event timestamps must remain within the configured 30-second block-clock margin.

The ledger closes only full 30-second rounds below the proved coverage watermark, which trails the fence's block time by 30 seconds. Batch ingestion and durable checkpoint commit precede updates to live totals and anchors. Cached raw responses support recovery; SQLite uses WAL and full synchronization.

### Coverage blocks

A block preserves the last completed ledger and checkpoint. The worker reports `coverage-blocked`, the message in `error`, and a stable code in `errorCode`. It also records the blocking transaction in `halt`, when there is one, and then retries.

| Code | Meaning | Operator action |
|---|---|---|
| `EMPTY_HISTORY_UNPROVEN` | A coverage address had no finalized entry older than `startAt - settlementDelaySeconds` before its history ended. See [Bootstrap condition](#bootstrap-condition). | Move the start so that every coverage address has an earlier finalized entry. No start-anchor setting exists. |
| `UNDECODABLE_TRANSACTION` | A transaction response has no message. A missing metadata `err` field is refused by the signature-identity proof and reported as `COVERAGE_BLOCKED`. | Retry later; a persistent response means the RPC is unreliable. Not acknowledgeable. |
| `UNRECOGNIZED_TARGET_VENUE` | A target-mint balance moved through a program-controlled account other than the observed curve, pool authority, canonical pool, or an on-curve wallet; a target-mint token account changed owner; or a target-mint trade occurred on another pool. | Review the transaction. A fee-guard halt (movement or owner change) can be reviewed with `--acknowledge`. A trade on another pool cannot. See [Operator acknowledgement](#operator-acknowledgement). |
| `UNVERIFIED_TARGET_BALANCES` | Token balance metadata is missing or malformed, so target-mint movement cannot be excluded. | Retry; a persistent response means the RPC is unreliable. Not acknowledgeable. |
| `PUMP_DECODE_INCOMPLETE` | Strict decoding found missing logs, truncated logs, unknown or undecodable events, or unsupported events. | Use a complete archival RPC response. Not acknowledgeable. |
| `STORAGE_LIMIT_REACHED` | The data directory has reached `maxStoredTransactions` cached transactions. Nothing was fetched or dropped. | Raise `maxStoredTransactions` in place to resume. See [Storage and growth](#storage-and-growth). |
| `COVERAGE_BLOCKED` | Any other proof failure: a missing transaction or block, a contradicted anchor, a regressed head, a backlog beyond `maxPages`, or a new event in a closed round. | Read `error`. A backlog clears when `maxPages` is raised in place. |

Null transaction responses, missing logs, unknown events, missing anchors, invalid fences, page limits, or a newly found event in a closed round all preserve the last completed ledger.

The coverage proof relies on the RPC provider returning complete finalized address histories and canonical block data. It is not an independent validator or a cryptographic completeness proof. Production operation needs dependable archival RPC access and operational monitoring.

## Operator acknowledgement

A fee-guard venue halt means a target-mint balance moved through a program-controlled account that the observer does not recognize, or a target-mint account changed owner. The trades in that transaction cannot be trusted to be the only movement, so coverage stops at it. An operator who has reviewed the transaction can record the review and continue:

```sh
npm run observe -- --config config/observer.example.json --acknowledge <transactionSignature>
```

- The signature must equal the recorded halt's signature. `halt` in `state.json` and `/api/observer` shows the signature, the code, and the exact message. A different signature is refused before any RPC call, and the recorded halt is unchanged.
- Only the fee guard's `UNRECOGNIZED_TARGET_VENUE` halt can be acknowledged. Undecodable transactions, incomplete decoding, unverifiable balance metadata, trades on another pool, storage limits, backlogs, and every other halt cannot be acknowledged. Their causes must be fixed or retried.
- The review applies only when the transaction re-evaluates to the same signature, code, and message. If the message would differ, the poll stays blocked.
- The review covers that transaction only. Its decoded trades are ingested as normal. The unrecognized balance movement is accepted without being attributed to a fee or a trade.
- The review is written durably when it applies. It is kept in `acknowledgements` in `state.json`, in the checkpoint, and in the SQLite store, so later polls and restarts need no flag. A recorded review is never cleared implicitly, and clearing the halt does not remove it.

The safety of a review depends on the operator's judgement of that transaction. Every review is listed in the observer state so that it is visible.

## RPC boundary

The read-only client allows a fixed set of Solana read methods. It rejects every write, and it does not expose `simulateTransaction`. A response body is capped at 16 MiB, enforced while streaming and before parsing; a larger declared length is refused without reading. A reply must echo the request id, so a reply belonging to another request is never attributed to this call. Mismatched and oversized replies are not retried.

## Locking and persistence

A PID lock prevents two workers from sharing a directory. The lock is published atomically: the PID is written and flushed to a private file, which is hard-linked into place, so no reader sees an empty lock. A lock held by a live process always blocks. A lock whose owner is dead is taken over only while holding an exclusive `worker.pid.takeover` marker. If a lock is unreadable, or a takeover marker is already present, the worker fails closed. Remove the reported file only after confirming no worker is running.

State snapshots are written to a temporary file, flushed to disk, and then renamed over the previous snapshot. A crash leaves the old or the complete new state, never a renamed unflushed file.

Checkpoints bind the accounting scope, accounting schema, IDL hashes, and SHA256 hashes of the decoder, pool resolver, fee adapter, observer, and round-ledger source. Changing those modules, or `decoderRevision`, requires a separately replayed ledger in a new data directory. The current `decoderRevision` is 3. Revision 3 changed the fee guard (owner changes and program-derived traders) and the default qualification basis. A data directory written at revision 2 is refused and must be replayed into a new directory. Older anchors cannot silently resume under changed interpretation.

Checkpoints also store a fingerprint of their settings. On resume, the fingerprint is checked against the stored settings, and then the accounting scope is compared. Operational limits are excluded from that scope (see Settings).

## Settings

Only documented settings are accepted: `mint`, `startAt`, `excludedWallets`, `minBuyLamports`, `qualificationBasis`, `settlementDelaySeconds`, `maxPages`, `pageSize`, and `maxStoredTransactions`. An unknown key is an error, not a default. A mint from `--mint` must agree with the mint in every `--config` file. The script checks that before it takes the worker lock. Unknown keys and a mint that differs from the persisted checkpoint are rejected when the observer is constructed, and the lock is released on that error path. `--since` overrides `startAt` without a mismatch check, so with an existing checkpoint only the fingerprint rejects a changed start.

The accounting scope is fixed by a checkpoint. It covers the mint, start, minimum, qualification basis, exclusions, round length, winner share, and settlement margin. Changing any of these requires a new data directory, and the observer refuses to resume. `maxPages`, `pageSize`, and `maxStoredTransactions` change no accounting, so they can be raised or lowered in place. Raising `maxPages` clears a backlog halt. Lowering `maxStoredTransactions` only stops new fetches; it never removes cached data.

`qualificationBasis` defaults to `gross` when neither the config nor the checkpoint names it. A checkpoint keeps the basis it was created with, and the shipped configuration sets `event` explicitly.

## Storage and growth

Four stores grow with observed history:

- `transactions`: one raw RPC response per relevant transaction, including failed transactions. It is capped per data directory by `maxStoredTransactions` (default 100000). When the cap is reached, the poll fails with `STORAGE_LIMIT_REACHED` before it fetches the next transaction, and no data is dropped. The captured buy response in `research/original/buy-tx.json` is 17 KB, so the default cap corresponds to about 1.7 GB of JSON if every cached response were that large. Smaller responses use less.
- `blocks`: one signature list per distinct slot that holds a candidate transaction. This table has no separate cap, so it grows with the number of distinct active slots.
- `checkpoint`: one row that holds the full ledger, including every accepted event, every coverage proof, and every closed round. It is rewritten in full on each successful poll, and each successful poll rebuilds the ledger from it. Poll time and disk writes therefore grow with the number of events.
- `state.json`: its recent-trade, recent-round, and would-pay lists are capped at 100, 100, and 20 entries. It also carries the acknowledgements, the current halt, and the limits.

Raw bodies are not pruned after commit, because an interrupted batch is retried from the cache without refetching. The transaction cap is therefore the bound on the raw cache, and the blocks table and the checkpoint have no separate cap.

## Shadow economics

Rules are explicit in the configuration: fixed epoch-aligned 30-second rounds, last buy of at least 50,000,000 lamports, configured wallet exclusions, 80% winner share rounded down, 20% reserve remainder, and full rollover when there is no eligible buyer. Both buys and sells accrue the event's actual creator-fee field; protocol fees and later fee-collection events are excluded.

The qualifying amount defaults to `gross`, the fee-inclusive buyer debit. That matches the 0.05 SOL rule the root README advertises and the gross buy SOL threshold that `contracts/README.md` states for the local program. `qualificationBasis: "event"` compares the curve amount before fees, which matched the reference's inspected buy. The shipped configuration sets `event` explicitly, so its shadow plans use the curve amount, and a buy whose fee-inclusive debit is 0.05 SOL can fail to qualify under it.

The opening rollover is zero at the configured start. Bootstrap proves history only for a start that every coverage address can satisfy (see [Bootstrap condition](#bootstrap-condition)). A start that cannot be proven blocks rather than inferring a pre-existing pot, and starting later does not infer one either. The original private backend's winner policy, treasury accounting, exclusions over time, and pauses are unavailable; these are our stated rules. A shadow plan is not a reconstruction of the operator's exact historical payout amount.

All lamports and token units use exact integer strings. Fee accrual is separate from funding: a trade's creator fees may already have been collected or routed to a previous recipient. Current vault balances are separate finalized snapshots. Plans remain `would_pay`, `fundingVerified:false`, and `executionEnabled:false`; the observer's actual payout count is zero.

## Fee adapter and next live phase

`inspectFeeRoute()` checks token/program ownership, curve and pool PDAs, shared recipients and basis-point totals, supported native SOL custody, current rent, and actual vault balances. `buildFeeCollectionInstructions()` constructs unsigned direct/shared collection instructions using the pinned IDL order. A live unsigned simulation of the reference mint's shared native distribution succeeded; it did not change chain state. Live graduated AMM collection has not been exercised on this reference mint because it has not graduated.

A launch and autonomous payout service still require a separately controlled mint and treasury, reviewed fee routing and authority choices, a protected signer, launch metadata and funding, durable transaction intents, idempotent payout execution, confirmation reconciliation, balance/cost accounting, limits, and a pause/recovery mechanism. Buybacks need their own budget, price/slippage policy, and confirmed burn receipts. The local native program and test keys are separate from this mainnet observer.

`npm test` exercises decoding, routes, canonical ordering, exact economics, atomicity, coverage barriers, venue attribution (owner changes, program-derived traders, unknown owners), operator acknowledgement, storage caps, backlog recovery, RPC write rejection and response binding, locks, and SQLite restart. The retained evidence in `artifacts/pump-observation-test-results.json` and `artifacts/pump-fee-simulation.json` predates these changes and is described under [Replay status](#replay-status-of-the-shipped-configuration). It must be regenerated before any live use.
