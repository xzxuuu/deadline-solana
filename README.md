# DEADLINE

DEADLINE is a last-buyer game on a Solana bonding curve. Fixed 30-second rounds. The last qualifying buy of at least 0.05 SOL takes 80% of the round's creator fees. The other 20% goes to a buyback reserve that only a separate buyback authority can spend. If nobody qualifies, the fees roll into the next round.

Users trade from their own wallet (Wallet Standard: Phantom, Solflare, Backpack and others). The server never holds a trading key.

The repository has two builds, selected by `DEADLINE_MODE`:

- **`public`** (the default; the mainnet build). The server is read-only and has no POST route that does anything. It holds no signing key. The page lets users connect a wallet, builds the transaction in the browser, and the wallet signs and sends it. It runs on `localnet`, `devnet`, or `mainnet-beta`.
- **`lab`** (explicit; the local demo). Runs only on a local validator. It adds server-held test wallets, a browser Lab Wallet for testing the exact wallet path, a faucet, and demo traders.

**Status.** The code, the program, and the launch tooling are built and tested on a local validator. No deployment to devnet or mainnet has been made, and a real-funds launch needs the steps listed under [Mainnet readiness](#mainnet-readiness). Start with [docs/LAUNCH.md](docs/LAUNCH.md).

## Documents

- [docs/LAUNCH.md](docs/LAUNCH.md): the launch runbook: keys, build, localnet rehearsal, devnet test run, mainnet steps, go-live checklist, and what to do when a step fails.
- [docs/OPERATIONS.md](docs/OPERATIONS.md): running the server and keeper, health, alerts, RPC providers, incident response, the buyback procedure.
- [docs/AUDIT-PACKAGE.md](docs/AUDIT-PACKAGE.md): scope, threat model, invariants, accepted design properties, and how to run every test, for an external auditor.
- [contracts/README.md](contracts/README.md): the program: rules, state layout, instructions, accounts, errors, known economic limits.
- [pump/README.md](pump/README.md): the read-only mainnet observer.

## Run the lab

Run every command from this folder.

```bash
npm install
npm run local
```

The launcher starts a local validator, builds and deploys the program, initializes the market, and starts the app with `DEADLINE_MODE=lab`. Open **http://127.0.0.1:4317**.

Requirements: Node 24 or newer, Rust, the Solana CLI, and SBF platform tools v1.57.

In the lab page, choose **Browser wallet**, then **Connect wallet** and **Lab Wallet**, press the airdrop button, and trade. That runs the same code path a real wallet uses: the page builds the transaction, the wallet signs, and the page confirms it. The lab also offers server-held test wallets and demo traders. Slippage defaults to 1%, and the minimum you are shown is the floor the program enforces.

Press Ctrl+C in the launcher terminal to stop the app and the validator.

## Run the public build

The public build needs the program address, an RPC for the chosen network, and the keeper beside it.

```bash
DEADLINE_MODE=public DEADLINE_NETWORK=devnet \
SOLANA_RPC_URL=https://<your devnet rpc> DEADLINE_PROGRAM_ID=<program address> npm start
```

- `DEADLINE_NETWORK` is `localnet` (default), `devnet`, or `mainnet-beta`. Devnet and mainnet-beta need an https `SOLANA_RPC_URL`, and the server checks the RPC genesis hash at startup and refuses to start on a mismatch. The RPC URL is never served to the page.
- Every POST route returns 403. The page reads state through `GET /api/market` and `GET /api/chain/*`.
- Serving to the internet needs `DEADLINE_PUBLIC_HOSTS`, `DEADLINE_ALLOW_REMOTE_BIND`, and `TRUST_PROXY` behind a reverse proxy. See `.env.example`, `deploy/`, and [docs/OPERATIONS.md](docs/OPERATIONS.md).

Expired rounds settle through the keeper, a separate process with its own funded fee-payer key that never trades:

```bash
KEEPER_KEYPAIR=/path/to/funded-keeper.json DEADLINE_NETWORK=devnet \
SOLANA_RPC_URL=https://<your devnet rpc> DEADLINE_PROGRAM_ID=<program address> npm run keeper
```

A trade also settles an expired round, so the keeper only matters when nobody is trading. `GET /api/health` returns 503 when a round has been expired and unsettled too long.

## Keys and roles

| Key | Role |
|---|---|
| Deployer | Deploys the program and is its upgrade authority until you move or finalize it. Pays `initialize`. |
| Creator | Address recorded at initialize. Holds no tokens. Excluded from winning. |
| Treasury | Address recorded at initialize. Exclusion only: it cannot win and cannot trigger a buyback. |
| Buyback authority | The only key that can trigger buyback and burn. It cannot trade, and it must sign initialize. |
| Keeper | Pays fees to settle expired rounds. Settlement takes no authority. |

Use five distinct keys on a real network. The launch scripts refuse lab keys and keys with a loose file mode. Lab keys live in `.local/keys/` and are test keys that must never be used on a real network.

## Game rules as built

- **Supply.** 1,000,000,000 tokens with six decimals, all in the curve pool at launch. The creator holds none and buys from the curve like anyone else. The mint authority is revoked.
- **Curve.** Virtual reserves of 30 SOL and 1.073 billion tokens. The creator fee is 0.3% of gross SOL on every buy and sell.
- **Eligibility.** The latest buy of at least 0.05 SOL (gross) becomes the leader. Smaller trades pay fees but leave the leader unchanged.
- **Who cannot win.** The creator and treasury addresses. Exclusion is by address only, so any other wallet can win, including one its operator funds. This is accepted.
- **Sybil wins are accepted.** One operator with several wallets can take the last spot at the same cost and risk as anyone.
- **Payout.** 80% of the round's fees to the leader, 20% to the buyback reserve. No qualifying buyer: the fees roll over.
- **Leaders that cannot be paid.** If the leader wallet holds zero lamports, or has become an executable or non-system account, nobody is paid and the fees roll over. A buyer who spends their whole balance forfeits that round. The page warns before that happens.
- **Buyback.** Only the buyback authority can trigger it. The reserve buys curve tokens and burns them. The instruction carries a minimum-burn guard that bounds how far a trader positioned around a buyback can cheapen it. It does not remove the incentive, so submit through a private channel. See [contracts/README.md](contracts/README.md).
- **Solvency.** The program enforces `lamports - rent >= tracked balances` after every payout. Surplus SOL sent to the vault is never tracked and cannot be recovered.

## Tests

```bash
npm run verify        # syntax gate (every .js and .mjs), then the unit suite (231 tests)
npm run test:program  # the program's Rust tests (24)
npm run test:parity   # the browser build builds exactly the same bytes as the server module
npm run test:public   # starts a public server on a free port and runs its read-only checks
```

The live suites need a validator and a deployed market. Run them with only the validator running (`npm run chain:start`, then `npm run chain:deploy` if the program is not deployed). The three suites that settle rounds refuse to start while the lab app answers, because the app settles expired rounds itself. `npm run test:http` needs the app running (`npm run local`):

```bash
npm run test:contract          # trading, fees, leader, rollover, 80/20, buyback authority, price guard, vault identity
npm run test:boundary          # buy, sell, and buyback across real round edges
npm run test:review            # adversarial instruction simulations, nothing broadcast
npm run test:boundary-review   # simulations on an expired round with a leader
npm run test:http              # the running lab app: rejected input, requestId, minimum-received floor
CHROME_PATH="/path/to/a/chromium/browser" npm run test:browser   # wallet-signed buy, declined signature, retry, and 50% sell in a real browser against the public server on 4417 (localhost only)
```

These run on their own validator and scratch directory, and are safe to run beside the lab:

```bash
npm run test:launch   # full launch rehearsal: preflight, deploy, create-market, verify, authority guards, finalize
npm run fresh-chain -- --confirm-reset   # needs DEADLINE_LOCAL_DIR set to an empty scratch directory
```

Evidence files are written under `.local/` and `artifacts/` by the live suites.

## Launch tooling

`scripts/launch/` holds the launch scripts. Each is a dry run unless you pass `--execute`, and a mainnet run needs `--network mainnet-beta`, `--execute`, and the environment variable `DEADLINE_CONFIRM_MAINNET` set to the exact phrase printed by the script. They are preflight, deploy, create-market, verify-market, set-upgrade-authority, and a read-only monitor to run every minute from a scheduler. `scripts/buyback.mjs` is the operator buyback. See [docs/LAUNCH.md](docs/LAUNCH.md) for the order and the checks at each step.

## The mainnet observer

The observer is read-only. It reads finalized Pump.fun transactions and calculates hypothetical payout plans. It cannot send transactions and executes no payouts.

```bash
npm run observe -- --config config/observer.example.json
```

`--acknowledge <signature>` records an operator's review of one halted transaction. The dashboard shows any halt and its reason. The shipped configuration may block at bootstrap, and [pump/README.md](pump/README.md) states the exact condition and the replay status. Storage is capped per data directory, and reaching the cap stops coverage with a clear error.

## Mainnet readiness

The build is ready for the **devnet test run** in [docs/LAUNCH.md](docs/LAUNCH.md). Mainnet follows only if that run meets its success criteria.

What is built and tested on a local validator:

- Wallet-signed trading (build, sign, send, confirm, receipts) through Wallet Standard, with the Lab Wallet exercising the same path in the lab.
- Mainnet RPC support: network selection, https-only RPC for devnet and mainnet-beta, genesis verification, retries with backoff, health and reconciliation, a keeper, and production serving behind a reverse proxy.
- The program: the buyback price guard, a payable-leader rule, a solvency check after payouts, the upgrade-authority gate and the buyback-key rules on initialize.
- Launch tooling with the three-way mainnet confirmation, key and mode guards, and a 46-check rehearsal.

Still to do before real funds, which only you can do:

- **Run the devnet test run** in [docs/LAUNCH.md](docs/LAUNCH.md) and meet its success criteria. It deploys to a public cluster, so it was not run from here.
- **Test with real wallets** (Phantom, Solflare, Backpack) on devnet. The Lab Wallet implements the same Wallet Standard interface, but real wallet behavior is still to be confirmed.
- **Independent audit.** I ran two full internal audits with fixes. [docs/AUDIT-PACKAGE.md](docs/AUDIT-PACKAGE.md) is the handoff for an external auditor.
- **Upgrade authority.** After initialize, finalize it or move it to a multisig. The steps are in [docs/LAUNCH.md](docs/LAUNCH.md).
- **Key custody.** Generate five distinct keys on a safe machine, back them up, and keep them out of this repository.
- **Operations.** Run the keeper and the monitor under a supervisor with alerts, and use a paid RPC provider.
- **Regulatory review.** A paid last-buyer prize game with real SOL may fall under gambling or prize rules in some jurisdictions.
- **Optional.** Token metadata (name, symbol, image) is not created, because the mint authority is revoked at creation. Wallets show an unknown token until metadata exists.

Known limits that are accepted and documented: sybil winners, address-only exclusion, buyback front-running bounded but not removed, and untracked surplus SOL in the vault.

## Source map

| Path | Purpose |
|---|---|
| `contracts/onebuy/src/lib.rs` | The Solana program |
| `chain/instructions.mjs` | Instruction builders, state decoding, and quotes (server side) |
| `chain/network.mjs` | Network, RPC, and local-directory configuration with genesis verification |
| `chain/client.mjs` | Adapter for the server, keeper, and tests |
| `chain/setup.mjs` | Lab setup (lab only) |
| `server/index.mjs` | HTTP app: market, chain reads, history, lab routes, public mode |
| `server/chain-api.mjs`, `limits.mjs`, `security.mjs` | Read endpoints, rate limits, host and proxy rules |
| `server/indexer.mjs` | Rebuilds history from confirmed program logs |
| `web/` | Frontend. `chain.js` builds transactions, `wallet.js` finds wallets, `lab-wallet.js` is the lab test wallet (lab only) |
| `scripts/keeper.mjs` | Settles expired rounds |
| `scripts/launch/` | Launch scripts and the monitor |
| `scripts/buyback.mjs` | Operator buyback |
| `scripts/local.mjs`, `deploy-contract.sh` | Lab launcher |
| `scripts/fresh-chain-check.mjs` | Pre-funded initialize and market invariants on a fresh chain |
| `deploy/` | Dockerfile, Caddyfile, and systemd examples |
| `pump/`, `scripts/observe.mjs` | Read-only Pump.fun observer |
| `tests/` | Unit, live, and launch tests |
| `docs/` | Launch, operations, and audit documents |
| `.env.example` | Every setting and its default |
