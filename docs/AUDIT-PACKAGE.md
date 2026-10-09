# DEADLINE audit package

For an external auditor. It says what to read, what the system must guarantee, what the owner accepted on purpose, what was already found, and how to run every test. It is meant to be read next to [contracts/README.md](../contracts/README.md) (the program reference), [LAUNCH.md](LAUNCH.md) (how a market is created) and [OPERATIONS.md](OPERATIONS.md) (how it is run).

**Status: no external audit has happened.** Everything below under "Findings history" comes from internal reviews. Treat every claim here as something to check, not something to trust. Where this document says a test covers a property, read the test.

## 1. What this is

DEADLINE is a last-buyer game on a Solana bonding curve. The market is one native Rust program, one SPL mint, and one program-derived vault. Rounds last 30 seconds of chain time. The latest buy of at least 0.05 SOL (gross) in a round makes its wallet the round leader. When the round ends, the leader takes 80% of the round's creator fees, and 20% goes to a buyback reserve. If nobody qualified, the fees roll into the next round. Only one key, the buyback authority, can spend the reserve against the curve and burn the tokens it buys.

The mainnet build is read-only on the server side. Users sign their own trades in their own wallet. A separate keeper process, holding one fee-payer key with no authority, settles expired rounds.

Build identity at the time of writing (recompute these; they change with any source change):

| Item | sha256 |
|---|---|
| `contracts/onebuy/src/lib.rs` | `1ba68e88ce95d1328662ee7c8342c8704c13f9f0b4e99a80ca91cb7ebb16770b` |
| `contracts/onebuy/Cargo.lock` | `975119908aa29c475e5152b3e59e3136d3adad408568456aafac902ee07c3490` |
| `contracts/onebuy/Cargo.toml` | `9ebd7f482746fa3e25a8209e8a94c93c280789ce2b85278a1c6adf90748165cd` |
| Built program, 130,272 bytes (`onebuy_local.so`) | `54190a083e67509e25ac2afac3140231a200033ca5076ce3ea14fcff6fd841ae` |

The program has no cluster-specific address. The same binary runs on a local validator, devnet and mainnet-beta.

## 2. Scope

### In scope

| Path | Role | Why it matters |
|---|---|---|
| `contracts/onebuy/src/lib.rs` (about 1,080 lines, 24 unit tests) | The program: initialize, buy, sell, settle, buyback | Holds all value. Primary target. |
| `contracts/onebuy/Cargo.toml`, `Cargo.lock` | Pinned dependencies (`solana-program =2.2.1`, `spl-token =7.0.0`), release profile with `overflow-checks = true` | The binary must be reproducible from these. |
| `chain/instructions.mjs` | The one source of instruction bytes, state decoding, quotes | A wrong byte or account order is a wrong transaction. |
| `web/chain.js` | A browser copy of the same builders (no `Buffer`) | Must agree with `chain/instructions.mjs` byte for byte. This is what users sign. |
| `web/wallet.js`, `web/app.js` | Wallet Standard connection, the trade form, slippage, error handling | The page builds the transaction a user approves. A flaw here can mislead a user. |
| `server/*.mjs` (`index.mjs`, `chain-api.mjs`, `security.mjs`, `limits.mjs`, `receipts.mjs`, `indexer.mjs`, `market.mjs`) | The read-only public server: market, blockhash, balances, history, health, headers, rate limits | Must hold no key and have no POST route in public mode. |
| `chain/network.mjs`, `chain/client.mjs` | Network and RPC configuration, genesis check, the chain adapter | Public mode must never load a signing key. |
| `scripts/keeper.mjs` | Settlement keeper | One fee-payer key, no authority. |
| `scripts/launch/*.mjs`, `scripts/buyback.mjs` | Preflight, deploy, create-market, verify-market, set-upgrade-authority, monitor, rehearsal helpers, operator buyback | Operator tooling that moves real SOL. Dry run by default. |
| `deploy/*`, `.dockerignore` | Container, proxy and systemd examples | No key may enter an image. |

### Out of scope, with the reason

| Path | Reason |
|---|---|
| `web/lab-wallet.js`, the lab POST routes, `.local/`, `scripts/local.mjs`, `scripts/deploy-contract.sh`, `scripts/start-validator.sh` | The lab (`DEADLINE_MODE=lab`) is a local demo with disposable keys on one machine. It is localhost-only and never part of a mainnet deployment. Lab keys are refused by every launch script. Review it only to confirm the public build cannot reach it. |
| `pump/`, `scripts/observe.mjs`, `web/observer/` | A separate read-only observer of a different market. It signs nothing and does not touch this program. |
| `research/`, `artifacts/` | Reference material and saved test evidence. |

## 3. How the system fits together

Accounts and keys on a mainnet deployment:

| Item | Kind | Power |
|---|---|---|
| Program | Upgradeable BPF program | Holds the rules. Replaceable by the upgrade authority until the authority is moved or removed. |
| State / vault | PDA of seed `onebuy-state`, 352 bytes, magic `1BUYV002` | Holds the market state and every lamport of curve liquidity, fee pot and buyback reserve. |
| Mint | SPL mint, 6 decimals, 1,000,000,000 tokens | Mint authority and freeze authority are revoked before `initialize`. |
| Pool | Token account owned by the vault PDA | Holds the whole supply at launch. |
| Deployer | Keypair | Pays for the deploy. Is the upgrade authority until the hand-over. Pays and signs `initialize`. |
| Creator, treasury | Addresses only | Excluded from winning. No other power. |
| Buyback authority | Keypair | Signs `initialize`. The only key that can run a buyback. Cannot trade. |
| Keeper | Keypair | Pays fees to settle expired rounds. Takes no authority. |
| Upgrade authority after launch | Multisig vault address, or none | Can replace the program, unless it is none. |

Instruction layouts, account orders and error codes are in `contracts/README.md`. The buyback instruction data is 17 bytes: tag `4`, `amount` (u64 LE), `min_burned` (u64 LE). It fails with `SLIPPAGE` (6) when the burn is below `min_burned`, and the old 9-byte form fails with `InvalidInstructionData`.

Trust boundaries:

1. **Program and chain.** Anyone can call the program with any accounts. The program must validate everything it uses.
2. **User wallet and page.** The page builds an unsigned transaction. The wallet shows it and signs it. The wallet is the only holder of a user key.
3. **Page and server.** The server answers reads. It holds no key and has no POST route in public mode. It proxies reads to the RPC so the RPC key never reaches the page.
4. **Keeper and chain.** The keeper signs settlement transactions only.
5. **Operator and chain.** The operator signs the deploy, `initialize`, the upgrade-authority change and each buyback, from files on a machine the operator controls.

## 4. Threat model

| Actor | Can | The design answer | Residual risk |
|---|---|---|---|
| Any caller | Send any instruction with any accounts and any amounts | The program checks the program ids of the token and system programs, the state PDA and its bump, the mint and pool against the stored addresses, the token account owner and mint, and every amount with checked math and 128-bit intermediates | See invariants in section 5 |
| A trader who is ahead of a trade in the same block (MEV) | See a pending trade and trade around it | Every trade carries a minimum output that the program enforces. The page sets it from the quote the user saw | A user who picks a loose tolerance can be sandwiched within it |
| A trader around a buyback | Buy before a visible buyback, let it burn fewer tokens, sell after | `min_burned` is enforced by the program. The operator submits through a private path | The incentive remains and is bounded by the tolerance. Accepted limit |
| A sybil buyer | Control several wallets and take the last spot | None. This is the rule | Accepted by the owner |
| A hostile leader | Make the leader account unpayable (zero lamports, executable, owned by another program) so that settlement fails | The program treats such a leader like a round with nobody qualified. The pot rolls forward. Only the leader's own account decides this | A leader can forfeit its own round |
| A donor | Send SOL or tokens to the vault or pool from outside | Surplus is never tracked and never paid out. Checks use "at least", not equality | Donated funds are stuck. Harmless |
| A front-runner of `initialize` | Pre-fund the vault address so the market cannot start | `initialize` brings an empty pre-funded vault to exactly rent and refunds the surplus | None known |
| An attacker before the market is announced | Call `initialize` first with their own addresses | Only the upgrade authority can run `initialize` (checked against ProgramData), and the buyback authority must sign too | The deployer key is a full trust point until the hand-over (see below) |
| The upgrade authority | Replace the program with code that moves the vault SOL, the pool tokens or the roles | The authority is moved to a multisig or removed right after `initialize` (an operator step, scripted and verified) | **Trust assumption.** While a multisig holds it, its owners can change any rule. If final, nobody can fix a bug |
| The buyback key holder | Trigger buybacks at chosen times with `min_burned = 0`, and trade around them from another wallet | The key cannot trade, win a round, withdraw SOL, move pool tokens or touch the fee pot or curve liquidity. It can only spend the reserve against the curve | Loss is bounded by the reserve. The key cannot be rotated |
| The server host or its supply chain | Serve a different page that builds a bad transaction | The server holds no key and no funds. Users review the wallet prompt. CSP, no third-party scripts, pinned dependencies | A user who signs without reading can be misled. Host compromise is an incident (OPERATIONS 5.3) |
| The RPC provider | Return wrong data, drop transactions | The server and keeper check the genesis hash at start. State is read from one PDA and its owner is checked | A lying RPC can show a wrong page. Funds are not at risk from the RPC alone |
| A keeper failure | Stop settling | Any funded key can settle. The next trade settles the old round too | Payouts are late, not lost |
| A malicious or mistaken operator script input | Point a script at the wrong cluster, key or address | Dry run by default. Mainnet needs three confirmations. The genesis hash must match. Lab keys and loose key files are refused. The program id is typed twice for the upgrade authority | Operator error with a valid key is still possible |

## 5. Invariants the program must hold

Each line says where it is enforced and where it is tested. "Unit" means the Rust tests in `lib.rs`. "Live" means a suite that runs against a validator (section 8).

1. **Vault solvency.** After every state-changing instruction, `vault lamports >= rent(352 bytes) + real_sol + round_fees + reserve_fees`. The program checks this at the end of `trade`, `settle` and `buyback` (`finish`) and fails with `BAD_STATE` if it does not hold. A surplus is allowed. Tests: unit `solvency_requires_rent_plus_every_tracked_bucket_and_allows_surplus`, `full_lifecycle_keeps_the_vault_at_rent_plus_tracked_funds`, `an_instruction_fails_when_the_vault_is_short_of_tracked_funds_but_donations_are_harmless`. Live: `verify-market` (`vault-solvent`), the health endpoint, `contract.integration.mjs`.
2. **Curve shape.** `virtual_sol - real_sol` stays exactly 30 SOL. The product `virtual_sol * virtual_tokens` never falls on a buy, a sell or a buyback. Every quote rounds down (against the caller). A sell is refused if it needs more SOL than `real_sol`.
3. **Token conservation.** Pool tokens plus circulating tokens plus burned tokens equal 1,000,000,000 tokens (1e15 base units). The mint supply equals that minus `total_burned`. The pool holds exactly `virtual_tokens` minus 73,000,000 tokens (the curve starts with 73,000,000 virtual tokens on top of the real ones), or more if someone sends tokens to it. No mint authority or freeze authority exists. Tests: `verify-market` (`supply`, `pool-holds-supply`, `pool-covers-curve`, `mint-config`), the launch rehearsal, the fresh-chain check.
4. **Initialize.** Only the upgrade authority (the payer) can run it. It runs once. It needs the buyback authority's signature. The buyback authority must differ from the payer, creator, treasury and every other named account, and from the default address. The pool must hold the whole supply, be owned by the vault, and have no delegate or close authority. The mint must have 6 decimals, the full supply, and no authorities. A pre-funded empty vault is brought to exactly rent. Tests: unit (`upgrade_authority_must_match_programdata_header`, `buyback_key_must_differ_*`, `prefunded_vault_is_brought_to_exactly_rent`); live: `tests/launch.integration.mjs` (second initialize after hand-over and after finalize), `fresh-chain-check`.
5. **Rounds.** Rounds are fixed 30-second windows of the cluster Clock. `round_start` only moves by whole multiples of 30. An expired round is settled before any new action in a trade, settle or buyback. Settlement pays at most once per round. The leader is cleared at settlement. Tests: unit `funded_leader_*`, `zero_balance_leader_*`; live: `contract.integration.mjs`, `contract.boundary.mjs`, `boundary-review.mjs`.
6. **Payout.** The reward is `floor(round_fees * 80 / 100)`, paid only to the stored leader (a different winner account fails with `BAD_ACCOUNT`). The remaining 20% joins `reserve_fees`. A leader that is unpayable (zero lamports, executable, or not owned by the System program), or no leader, means nothing is paid and the fees roll forward. The reward is moved after the last cross-program call so each call sees a balanced account subset. Tests: unit `executable_or_foreign_owned_leader_rolls_round_fees_forward`, `leader_is_payable_only_for_funded_plain_system_accounts`, `a_leader_that_turns_into_a_program_or_changes_owner_cannot_freeze_the_market`, `a_wrong_winner_account_is_refused_only_when_the_round_has_ended`; live: launch rehearsal (80% of 390,000 lamports to the lamport).
7. **Eligibility.** A buy of at least 0.05 SOL gross by a wallet that is not the creator or treasury becomes the leader. Smaller buys and all sells leave the leader unchanged. The buyback authority cannot trade at all (`UNAUTHORIZED`). Tests: unit `buyback_authority_cannot_trade`, `the_buyback_authority_cannot_trade_in_the_whole_program`; live: `contract.integration.mjs`.
8. **Fees.** 30 basis points of the gross SOL on every buy and every sell, rounded down. Fees enter the round pot.
9. **Slippage.** A buy or sell fails with `SLIPPAGE` when its output is below the caller's minimum, or is zero. A buyback fails with `SLIPPAGE` when the burn is below `min_burned`, before any token call and with no effect. Tests: unit `buyback_guard_*`, `burn_quote_*`; live: `tests/launch.integration.mjs` (min_burned one above fails with Custom 6 and the state is byte for byte unchanged, equal succeeds, 9-byte data is refused), `contract.integration.mjs`.
10. **Buyback.** Only the stored buyback authority can run it. The amount cannot exceed the reserve after any pending settlement. The burn cannot exceed the pool's tokens. Burning reduces the mint supply by exactly the burned amount, and the spent reserve becomes locked curve liquidity. Tests: unit `buyback_checks_signer_authority_amount_and_pool_inventory`; live: launch rehearsal (`burned == burnQuote`).
11. **Arithmetic.** All sums and differences are checked. Products use `u128`. The release profile sets `overflow-checks = true`.
12. **State account.** Owned by the program, exactly 352 bytes, magic `1BUYV002`, and at the PDA derived from the stored bump. The old 320-byte `1BUYV001` layout is rejected. Tests: unit layout tests; `chain-layout.test.mjs`, `instructions.test.mjs`.
13. **Called programs.** Every system and token call goes to a program whose address was checked first.
14. **Upgrade authority after launch.** It is the multisig address or none. `verify-market --multisig` and `--require-final` check this. `monitor.mjs --expect-authority` alarms on any change.

Off-chain invariants:

15. **Byte agreement.** `web/chain.js` and `chain/instructions.mjs` must produce identical instruction bytes and account lists for the same input. A node test that compares them over many inputs belongs in the unit suite (`npm test`). Confirm that it exists and passes before you rely on this property; `tests/instructions.test.mjs` pins the golden bytes of `chain/instructions.mjs` only.
16. **No key in the public build.** `DEADLINE_MODE=public` loads, generates and funds no key, has no POST route (every POST returns 403 before its body is read), and serves no lab script. Tests: `public-mode.test.mjs`, `server.test.mjs`, `security.test.mjs`, `public.integration.mjs`.
17. **The launch tooling sends nothing without `--execute`, and nothing on mainnet without three confirmations.** Test: `tests/launch.integration.mjs`.

## 6. Accepted design properties

The owner decided these. They are not findings. They are documented in `contracts/README.md` under "Known economic limits".

1. The creator holds no tokens. All supply is in the curve pool. The creator buys like anyone else.
2. The last qualifying buyer may be a sybil wallet. Accepted.
3. Creator and treasury exclusion is by address only. Any other wallet an operator controls can win. Accepted.
4. The buyback authority is a separate key that cannot trade and must sign `initialize`. It cannot be changed after `initialize`.
5. The mainnet build holds no signing key on the server and has no POST route.
6. The upgrade authority is finalized or handed to a multisig after `initialize`. This is an operator step. Until it is done, the deployer key controls every lamport in the vault.
7. `DEADLINE_MODE` defaults to `public`. `lab` must be set explicitly. Lab keys are never used on a real network.
8. The last qualifying buyer takes 80% of the whole fee pot of the round, not just their own fees.
9. A leader who ends a buy at zero lamports, or who makes its account executable or reassigns it, forfeits that round to the next pot.
10. The buyback can be traded ahead of. The guard bounds the damage and does not remove the incentive.
11. SOL or tokens sent to the vault or pool from outside are never tracked and can never be recovered.
12. Round boundaries follow the cluster Clock, which can differ from wall time by a few seconds.

Properties of the design that may surprise a reader:

- There is no pause. Anyone can call the program at any time, whatever the page does.
- A finalized program cannot be fixed. A program held by a multisig can be replaced by it, which is the trust assumption in the threat model.
- The program does not know which wallets one person controls.

## 7. Findings history in brief

Several internal review rounds ran over the program, the adapter, the server, the page and the observer. They were done by the author of the code with automated assistance, so they are not independent. They produced about 85 findings; many touched only the local lab. In outline:

| Theme | What was found | Outcome |
|---|---|---|
| Upgrade authority | The program stayed upgradeable under a plaintext local key with no mainnet plan | `initialize` is restricted to the upgrade authority; the hand-over or finalize step is scripted, gated on `verify-market`, and documented (LAUNCH 6.6) |
| Initialization | `initialize` was first-come; a pre-funded vault address blocked it forever | Only the upgrade authority can run it; a pre-funded empty vault is brought to rent; both are tested live |
| Creator allocation | A creator-held allocation could be sold into buyers' liquidity | Removed: no creator allocation, all supply in the pool (owner decision) |
| Treasury power | The treasury key traded and triggered buybacks without limits | Split into a separate buyback authority that cannot trade and signs `initialize`; treasury is exclusion-only |
| Liveness | A zero-balance leader froze every settlement, trade and buyback; later, an executable or foreign-owned leader could do the same | Such a leader is treated as no leader; the pot rolls forward; unit-tested for every case |
| Buyback price | A buyback had no price bound | `min_burned` guard in the instruction (17 bytes), enforced by the program; residual front-running documented |
| Solvency | The vault identity was documented but not enforced | End-of-instruction solvency check on every state change |
| Trade execution | The server re-quoted trades, with a loose default tolerance; a page tool bypassed the guard | Public build: users sign in their own wallet with a minimum output from the quote they saw; the server signs nothing |
| Client trust and state sync | The client did not verify the state account owner; confirmed actions were dropped when a follow-up read failed | Owner and layout checks; reads recover from the chain |
| Lab-only | The lab server holds plaintext keys and exposes spend routes | Lab stays localhost-only and explicit. The public build has no keys and no POST routes |
| Observer | Coverage and ordering gaps in the Pump observer | Fixed or marked as halts that need operator review. Out of scope for the program |
| Tests and evidence | No automated gate for the live suites; claims beyond saved evidence | Gated unit suite; live suites documented with their requirements |
| Launch process | No tooling or runbook for a mainnet launch | `scripts/launch/`, `docs/LAUNCH.md`, `docs/OPERATIONS.md`, and a full rehearsal test |
| Live suites and the lab app | The lab app settles expired rounds itself, so the live suites raced it and failed. The docs said to leave the app running | The three settling suites refuse to start while a lab app answers (`tests/lab-guard.mjs`, tested). The docs say to run them with only the validator running |
| Trade and balance freshness | After a confirmed trade the 50% sell preset used a balance up to ten seconds old, and the server's two-second chain cache could answer with the pre-trade figure. The sale came out at 25%, not 50% | The page asks for one balance read that skips the cache after its own confirmed trade (`fresh=1`, refused for any other value). Tested in `tests/server.test.mjs` and by `tests/browser-trade.mjs` |
| Lab key creation | Two processes that created the same lab key at once could read a half-written file, or each keep a different key while the file held one of them | Keys are published whole by a hard link that fails if the key exists, so the loser uses the winner's key. Tested in `tests/lab-keys.test.mjs` with eight concurrent processes |
| Runtime dependencies (`npm audit`) | `@solana/spl-token` loaded at runtime pulled in `bigint-buffer`, which has a high advisory with no fixed release. web3.js 1.98.4 and its `jayson`, `stream-json` and `uuid` chain have moderate advisories | spl-token is out of the runtime: `chain/spl.mjs` replaces its encoders and decoders, and `tests/spl-compat.test.mjs` checks them byte for byte against the package. The web3.js residual is open (see below) |

Open items the author knows about:

- No external audit has covered the program (this package is for that).
- The wallet-signed trading path and the browser instruction builders are recent. Review `web/chain.js` and `web/wallet.js` as closely as the program.
- The systemd, Docker and Caddy files in `deploy/` were written on macOS and not run on Linux.
- The devnet rehearsal in LAUNCH section 5 must be completed on a real cluster before mainnet. The launch tooling was run against a local validator only.
- A regulatory review is the owner's responsibility. A paid last-buyer prize game can fall under gambling or prize rules.
- `@solana/web3.js` 1.98.4 has moderate advisories in its JSON-RPC chain (`jayson`, `stream-json`, `uuid`). No 1.x release is clear of them (1.99.0 is still in range), and the npm fix is web3.js 3.x, a breaking change. It needs its own migration and a full retest. The runtime uses it to read RPC responses and to build transactions.

## 8. Build, reproduce and test

Prerequisites: Node 24 or newer, Rust, the Solana CLI (Agave 2.2.20 was used), SBF platform tools v1.57. `solana-test-validator` and `cargo-build-sbf` come with the Solana CLI.

### Reproduce the binary

```bash
npm ci
cargo-build-sbf --tools-version v1.57 --manifest-path contracts/onebuy/Cargo.toml \
  --sbf-out-dir /tmp/audit-build -- --locked
shasum -a 256 /tmp/audit-build/onebuy_local.so      # compare with section 1
```

Builds into four different target and output directories gave the same hash on one machine. Build on your own machine too. A different hash means a different toolchain, lock file or source.

To compare a deployed program with your build, read the chain with `scripts/launch/verify-market.mjs --so <your file>` (it prints `binary-hash`). Or dump it with `solana program dump <PROGRAM_ID> dump.so --url <RPC>` and compare the first N bytes, where N is the size of your file. The dump carries trailing zero padding.

### Run the tests

Run everything from the repository root. None of these commands touches a public cluster. Suites marked "validator" start or need a local validator; read the header comment of each before you run it.

| Suite | Command | Needs | What it shows |
|---|---|---|---|
| Syntax gate | `npm run check` | Node | Every `.js` and `.mjs` file parses |
| Unit suite | `npm test` | Node. Opens fake RPC servers on loopback ports 4400 to 4410. No validator, no key | Instruction golden bytes, network configuration, public mode, server and security checks, keeper loop, indexer, quotes, and the observer |
| Program unit tests | `CARGO_NET_OFFLINE=true cargo test --locked --manifest-path contracts/onebuy/Cargo.toml` (also `npm run test:program`) | Rust | 24 tests: layout, authority rules, payout rules, guard, solvency, whole-instruction model with a fake runtime |
| Launch rehearsal | `node tests/launch.integration.mjs` | Validator (it starts its own on RPC port 28899, websocket 28900, faucet 28901, dynamic ports 28910 to 28930), `solana` CLI, and either `LAUNCH_TEST_SO=<binary>` or `cargo-build-sbf` | The whole launch: keys, preflight, deploy, create-market, verify-market, rehearsal trades, buyback and its guard, hand-over, finalize, closed-program recovery, and every refusal guard. Prints one `PASS` line per check. Uses a scratch lab directory, never `.local` |
| Public server check | `npm run test:public` | Validator at port 18899 with a deployed program (`npm run chain:start`, then `npm run chain:deploy`) | A public server on a free port in 4400 to 4410 refuses every POST and exposes no key |
| Lab live suites | Stop the lab app and keep only the validator running: `npm run chain:start`, then `npm run chain:deploy` if the program is not deployed. Then `npm run test:contract`, `node tests/contract.boundary.mjs`, `npm run test:review`, `node tests/boundary-review.mjs`. Start the app (`npm run local`) only for `node tests/http.integration.mjs` | Validator at 18899; the lab app at 4317 for the HTTP checks only | Buys, sells, fees, leader, rollover, 80/20, buyback authority and its guard, boundary settlement, adversarial simulations, HTTP checks. `contracts/README.md` and `README.md` list what each needs. The three suites that settle rounds refuse to start while the lab app answers |
| Fresh-chain check | `DEADLINE_LOCAL_DIR=<empty scratch dir> node scripts/fresh-chain-check.mjs --confirm-reset` | Validator (it starts its own on ports 48899 and up) | Pre-funded `initialize` ends at exactly rent, and the opening state is as documented |

The lab suites write evidence files under `.local/` and `artifacts/`. Point `DEADLINE_LOCAL_DIR` at a scratch directory to keep a run out of the repository's saved evidence.

### Exercise the program yourself

The quickest independent check is the launch rehearsal on your own validator:

```bash
solana-test-validator --ledger /tmp/audit-ledger --reset --quiet &        # default ports 8899 and up
node scripts/launch/rehearsal-keys.mjs --network localnet --dir /tmp/audit-keys
# fund deployer, buyback, keeper, trader-a, trader-b with solana airdrop, then follow LAUNCH.md section 4
```

Every launch script is a dry run until you add `--execute`, so you can read what each one would send first.

### Questions for the auditor

1. Can any sequence of instructions make the vault hold less than rent plus the tracked sums, or take SOL from the vault by any route other than a sell, a payout to the leader, or the refund in a pre-funded `initialize`?
2. Can any account substitution (mint, pool, token account, winner, token program, system program, ProgramData) pass a check it should fail?
3. Can the round machine be driven into a state where settlement, a trade or a buyback fails for every caller?
4. Does `web/chain.js` ever produce a transaction that differs from what the page shows the user?
5. Is the 80/20 split, the rounding, and the rollover exactly as `contracts/README.md` says?
6. Is anything in the upgrade-authority hand-over order unsafe (section 6.6 of LAUNCH)?
