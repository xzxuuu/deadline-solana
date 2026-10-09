# Mainnet observation and creator-fee assessment

Reviewed 2 October 2026. The fee adapter uses official Pump IDLs pinned at commit `cb188ce08b5069196eef1f3e4a0c43b70099793b`, with SHA-256 checks in `pump/decode.mjs`. This work performed bounded public RPC reads and one unsigned simulation of the read-only `get_minimum_distributable_fee` instruction. No key was loaded, no transaction was signed, and nothing was broadcast.

## Implemented adapter

`pump/fees.mjs` exports `deriveMarketAddresses`, `inspectFeeRoute`, `buildFeeCollectionInstructions`, and `feeCollectionBlueprint` (also aliased as `buildFeeCollectionBlueprint`). Inspection reads finalized accounts, checks program execution status, account owners and IDL discriminators, validates fixed sharing recipients, reads current rent, and preserves balances as exact decimal strings. It returns `observationOnly: true` and `fundingVerified: false`.

The adapter supports ordinary SOL-paired coins. It normalizes the bonding curve's default quote pubkey to wrapped SOL, supports SPL Token and Token-2022 mint accounts, and rejects non-SOL quotes and holder-reward coins. A completed curve without a canonical pool is a legitimate `migration-pending` stage. The decoder accounts for missing documented trailing fields.

The unsigned builder uses pinned instruction discriminators and account order. Shared routes sweep AMM fees into the native Pump vault, then distribute to the configuration's exact recipient list. Protected shared construction requires revoked sharing administration. Direct routes collect curve fees as SOL and AMM fees as wrapped SOL; a missing recipient ATA is created idempotently. It never closes an existing recipient ATA, so it never silently unwraps unrelated balances. An eventual payout worker still needs deliberate, authorized conversion of newly collected wrapped SOL.

`node --test tests/pump-fees.test.mjs` passed eleven fixture tests covering known PDA addresses, current rent, exact native token amounts, direct/shared account ordering and discriminators, recipient validation, ownership/executable rejection, mixed routes, unsupported coin modes, substituted vaults, unsynchronized native lamports, and unsafe RPC integer precision.

## Account derivation and routing

| Account | Program and seeds |
| --- | --- |
| Bonding curve | Pump: `['bonding-curve', mint]` |
| Sharing configuration | Pump Fees: `['sharing-config', mint]` |
| Canonical pool creator | Pump: `['pool-authority', mint]` |
| Canonical PumpSwap pool | Pump AMM: `['pool', u16LE(0), poolAuthority, mint, quoteMint]` |
| Curve creator vault | Pump: `['creator-vault', curve.creator]` |
| AMM creator vault authority | Pump AMM: `['creator_vault', pool.coin_creator]` |
| AMM fee ATA | Associated token address of `(AMM creator vault authority, quote token program, quote mint)` |
| Event authority | The respective program: `['__event_authority']` |

Read `curve.creator` and `pool.coin_creator`; do not assume either equals the initial developer wallet. Validate pool index, creator, base mint, and quote mint against its PDA. The underscore in the AMM creator-vault seed and the hyphen in the Pump creator-vault seed are intentional. Canonical migrated pools use index zero. [Official PumpSwap state documentation](https://github.com/pump-fun/pump-public-docs/blob/cb188ce08b5069196eef1f3e4a0c43b70099793b/docs/PUMP_SWAP_README.md).

If sharing is active, the curve and canonical pool must point to the sharing PDA. Validate its mint, status, unique recipients, positive basis points, and total of 10,000. Sharing graduation requires the AMM sweep before Pump distribution. Otherwise, separate direct curve and AMM collectors apply; a migrated sharing recipient cannot use the direct collectors. [Fee sharing](https://github.com/pump-fun/pump-public-docs/blob/cb188ce08b5069196eef1f3e4a0c43b70099793b/docs/instructions/CREATOR_FEE_SHARING.md), [direct collection](https://github.com/pump-fun/pump-public-docs/blob/cb188ce08b5069196eef1f3e4a0c43b70099793b/docs/instructions/COLLECT_CREATOR_FEE.md).

For native curve vaults, inspect `max(lamports - currentRentExemptMinimum(actualDataLength), 0)`. This is an observed excess, not a completed fee claim. `get_minimum_distributable_fee` supplies the program's distribution threshold and eligibility. For AMM wrapped-SOL ATAs, use the exact token amount, validate native reserve/backing, and report any unsynchronized lamports separately. Shared AMM sweep unwraps internally; direct AMM collection leaves wrapped SOL. Keep claim confirmation and per-round allocation separate from these snapshots.

Do not treat the appended zero `creator_fee_bps` as proof of zero fees. SOL-paired coins use the standard fee schedule. Event fee values establish actual accrual. Pool pricing must include signed `virtual_quote_reserves`, which can now be negative; that concerns quotes and market cap rather than fee-vault balances.

## Live evidence for the reference mint

Mint: `ones1kqJL4mDsqExzaVYSgRZK1zAxNFQ8teuFkXAjW6`.

- At finalized slot 452599276, its curve `6P6Vsm9doZU6svHYVLR5FDrFu2w5rkEwDXbARg3h1CGe` was owned by Pump, not complete, and pointed to sharing configuration `BqJFg5SQ9KrCMAo7K1TL4HZYpdqqE2SFBBfizNUkwixD`.
- The sharing configuration was active version two, with revoked administration. Recipient `8RR9GwNV4eHaX8N2kTwHsSyfCH9Jzvzuk3ktm3XxfVzf` had all 10,000 basis points.
- Native creator vault `CzjAYRkH4z5mEV9ehAmTv7cQ7FTLQ299CPpGbehTYxEE` was System-owned with zero data bytes, held 669,567 lamports, and had a current RPC rent minimum of 650,240 lamports. Observed excess was 19,327 lamports. Hardcoding the historical 890,880-lamport minimum would have been wrong.
- Canonical graduated pool `ECfnuxM11R8Z34BtUFBpSqHySZ94845ybpxB1aiYHej5`, AMM fee authority `9NVKVXu5Gugm8yzzDe8uKkTjWaMHvBjaix9EkFoPXeNs`, and its wrapped-SOL ATA `DBcdjRGvh8mVJUHUfdtvj6bu13DANCEx9MJjqVqcUWCq` were absent, consistent with the pre-migration state.
- At finalized slot 452599556, unsigned read-only instruction simulation returned `minimum_required=650240`, `distributable_fees=19327`, and `can_distribute=true`.
- The implemented adapter reproduced the same route and balances at finalized slot 452601871.

Evidence files: `observation-discovery-evidence.json`, `observation-distribution-threshold.json`, and `observation-rpc-evidence.json` in this directory. These are point-in-time observations and do not establish custody or permission to spend the reference treasury.

## Public provider results

| Provider | Result from bounded reads |
| --- | --- |
| `api.mainnet-beta.solana.com` | Finalized slot, mint signatures, complete recent block, historical winning transaction, account discovery, and read-only simulation succeeded. Full block took 1.42 seconds. |
| `solana-rpc.publicnode.com` | Finalized slot and signatures succeeded. Full block exceeded a ten-second timeout. Historical version-one transaction succeeded in 6.55 seconds. |
| `solana.drpc.org` | Rejected Solana on its free plan: HTTP 400, RPC code 35. |

The successful block at slot 452598860 contained 1,197 transactions and versions `legacy`, zero, and one. Its compact JSON was approximately 4.4 MB. The reference winning trade was transaction version one, so `maxSupportedTransactionVersion: 1` is necessary for current observation. Public access proved feasible today; it did not prove sustained complete-chain throughput. Current official public limits list 100 MB per 30 seconds and 40 calls of one method per ten seconds, with limits subject to change. [Solana public RPC guidance](https://solana.com/docs/references/clusters).

## Coverage design review

Finalized whole-block coverage with a durable contiguous cursor is a defensible observation model. Address-signature polling is cheaper but is an address index, not proof that every eligible trade before a deadline has been examined. Mint-only address polling is especially insufficient for PumpSwap: those events identify the pool, and the mint need not be a direct message account. [Signature RPC semantics](https://solana.com/docs/rpc/http/getsignaturesforaddress).

Implementation conditions:

1. Explicitly define eligible venues. The simplest verifiable policy is the official curve plus the canonical target-mint/SOL PumpSwap pool. If all other pools are eligible, resolve their base/quote mints and creator-fee routes before accepting their events; arbitrary pools may generate no fees for the configured treasury.
2. Enumerate produced finalized slots with `getBlocks`, fetch every listed block, and preserve transaction order from the block. Legitimately skipped slots are different from an RPC timeout or missing archived block. Check `parentSlot` and `previousBlockhash` across the fetched chain. [Block range RPC](https://solana.com/docs/rpc/http/getblocks), [block RPC](https://solana.com/docs/rpc/http/getblock).
3. Persist decoded events and the contiguous coverage cursor atomically. Concurrent later successes must not jump an earlier failure. Unknown transaction versions, missing required metadata, undecodable relevant events, and unavailable matching transactions must stop coverage advancement.
4. A bounded startup window may begin midway through a round. Mark that first round incomplete, and begin eligible closure only at the next fully covered round boundary. A large restart backlog must not be silently replaced with a recent window.
5. Authenticate event provenance against successful Pump/PumpSwap invocation frames, including CPI routes. An outer transaction can succeed after a caught inner failure; its failed inner trade is not eligible. Preserve `(slot, transactionIndex, eventIndex)` as deterministic order for equal timestamps.
6. Close rounds from proven ledger coverage and the declared timestamp rule, never from local wall time alone. RPC block time is documented as an estimate; do not substitute it silently for a decoded trade event timestamp. The observed sample's event timestamps matched block time, but that is empirical evidence rather than a universal proof. [Block time documentation](https://solana.com/docs/rpc/http/getblocktime).
7. Report coverage lag and unresolved gaps independently from live balances. A current vault snapshot does not repair missing event history and must not mark a payout as funded or a round as safely closed.

For efficient canonical-venue coverage, a complete ordered block fetched with `transactionDetails: 'accounts'` can filter transactions by the curve/pool address, followed by full `getTransaction` reads only for matching signatures. Every matching read must succeed before committing the block. This is a proposed optimization; the bounded evidence above tested full-block mode, not the optimized mode. It reduces unrelated metadata without turning an address poll into the coverage authority.

The observer and unsigned fee adapter do not launch a coin, own a treasury, pay winners, or enforce winner selection onchain. A future signing keeper must reconcile actual claimed receipts to the indexed per-round fee ledger and use idempotent settlements before any mainnet automation can be considered operational.
