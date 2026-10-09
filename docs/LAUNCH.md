# DEADLINE launch runbook

This is the one runbook for taking DEADLINE from this repository to a live mainnet market. It is written for a simple launch: one program, one market, a read-only public server, a keeper, and an operator who buys back and burns by hand.

Read it top to bottom once before you touch a key. Every step says what to run, what it must show, and when to stop.

**The rule that makes this safe:** every launch script is a dry run until you pass `--execute`. A dry run reads the chain, prints exactly what it would send, and sends nothing. Mainnet needs three things together before anything is sent: `--network mainnet-beta`, the environment variable `DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL`, and `--execute`. With `--execute` and no phrase, the script refuses (exit 2) before it reads a key file or contacts a network.

Conventions in this file:

- Commands run from the repository root.
- `$RPC` is your RPC URL. On localnet it is `http://127.0.0.1:8899`. On devnet and mainnet it is the https URL from your provider. The scripts print it as `scheme://host/...` only, because the path or query usually holds your key.
- A line that starts with `PASS`, `FAIL`, `WARN`, or `SKIP` is a script check line. Exit codes: 0 success, 1 a check or step failed, 2 a guard or a usage error refused to run.
- Everything marked "run for this build" was executed against a local validator while this document was written. Steps that need a public cluster, a multisig service, or a hardware wallet could not be run here and are marked **not run here**.

## Contents

0. [What each script does](#0-what-each-script-does)
1. [Prerequisites and costs](#1-prerequisites-and-costs)
2. [Keys](#2-keys)
3. [Build and reproduce the binary](#3-build-and-reproduce-the-binary)
4. [Localnet rehearsal](#4-localnet-rehearsal)
5. [Devnet rehearsal (the test run)](#5-devnet-rehearsal-the-test-run)
6. [Mainnet launch](#6-mainnet-launch)
7. [If a step fails halfway](#7-if-a-step-fails-halfway)

## 0. What each script does

| Script | Purpose | Sends transactions when |
|---|---|---|
| `scripts/launch/rehearsal-keys.mjs` | Writes throwaway keypair files for a localnet rehearsal. Refuses every other network. | Never (writes local files) |
| `scripts/launch/preflight.mjs` | Checks keys, binary, RPC, balance, and the program address. Prints a JSON report and `PREFLIGHT PASS` or `PREFLIGHT FAIL`. | Never |
| `scripts/launch/deploy.mjs` | Wraps `solana program deploy`. Verifies the result. First deploy only; never upgrades. | `--execute` |
| `scripts/launch/create-market.mjs` | Creates the mint, fills the pool, revokes the mint authority, sends `initialize`, writes `launch-output/<network>/market.json`. Resumes safely. | `--execute` |
| `scripts/launch/verify-market.mjs` | Reads the chain and checks every invariant. One `PASS`, `FAIL`, or `SKIP` line each. | Never |
| `scripts/launch/set-upgrade-authority.mjs` | Hands the upgrade authority to a multisig, or finalizes the program. | `--execute` |
| `scripts/launch/rehearsal-trade.mjs` | Buys or sells from the command line, to fill the fee pot in a rehearsal. Refuses mainnet. | `--execute` |
| `scripts/launch/monitor.mjs` | One read-only pass of the checks an uptime monitor cannot do: chain clock, upgrade authority, overdue round, vault, balances, health. Run it every minute (OPERATIONS.md). | Never |
| `scripts/buyback.mjs` | The operator buyback and burn. | `--execute` |
| `scripts/keeper.mjs` | Settles expired rounds. Runs under a supervisor. | Always (it is a service) |

Guards that apply to every script above:

- **No key is generated on devnet or mainnet.** Only `rehearsal-keys.mjs` generates keys, and only on localnet.
- **Keys come from files named on the command line.** A file with a mode looser than 0600 is refused. A secret key is never printed.
- **Lab keys are refused on every network.** Any public key found in the lab directory (`.local/keys` and `.local/program`, or `$DEADLINE_LOCAL_DIR/keys` and `$DEADLINE_LOCAL_DIR/program`) is refused, whether it is given as a keypair file or as an address.
- **The RPC must be the cluster you named.** On devnet and mainnet-beta the RPC genesis hash must match, and the RPC must be https. On localnet the RPC must be a localhost URL, and its genesis hash must not be any public cluster (so a tunnel to a real cluster cannot pass as localnet).
- **Mainnet needs the three confirmations** described above.

## 1. Prerequisites and costs

### Tools

| Tool | Version used here | Notes |
|---|---|---|
| Node.js | 24 or newer | `npm ci` installs three npm packages: `@solana/web3.js` and `lightweight-charts` at runtime, and `@solana/spl-token`, which only the tests load. |
| Rust and Cargo | stable | For the program build. |
| Solana CLI (Agave) | 2.2.20 | `solana`, `solana-keygen`, `cargo-build-sbf`, `solana-test-validator`. |
| SBF platform tools | v1.57 | The build passes `--tools-version v1.57`. The first build downloads them. |
| A multisig service | Squads or similar | For the upgrade authority. **Not run here.** |
| A paid RPC provider | any | One for the server and keeper, and a second as a spare. See [OPERATIONS.md](OPERATIONS.md). |
| A host and a domain | any VPS | Caddy for https, systemd for the processes. See `deploy/`. |

### Costs

The preflight prints the exact figures for your binary and the cluster rent. For the current binary (130,272 bytes) on a local validator it printed:

| Item | SOL | Kept? |
|---|---|---|
| Program data account (2 x binary size = 260,544 bytes reserved) | 1.8146 | Locked as rent |
| Program account | 0.0011 | Locked as rent |
| Mint, pool token account, market state | 0.0068 | Locked as rent |
| Fees (about 155 transactions: one per 900 bytes of the binary plus 10, doubled for retries) | about 0.0016 | Spent |
| Margin the preflight asks for on top | 0.1 | Stays in the wallet |
| **Deployer must hold before it starts** | **about 1.92** | |

During the deploy the Solana CLI parks the program in a temporary buffer account that holds as much as the program data (1.8146 SOL here). The loader returns that rent to the deployer before it charges for the program data, so you do not need to hold both at once. This was checked on a local validator: a deployer holding only the program data rent plus the program rent plus a few fees deployed successfully. If a deploy dies, a stuck buffer holds that SOL until you close it (section 7).

Rent scales with binary size and with `--max-len`. The default reserves twice the binary size so a later fix can be larger than the first version. A smaller `--max-len` (never below the binary size) costs less and leaves less room. Priority fees add to the fee line.

Running costs after launch:

- **Keeper.** It sends one settlement transaction for every 30-second round, whether or not anyone traded. At the base fee that is 2,880 transactions a day, about 0.0144 SOL a day, plus any priority fee. Fund it for weeks, not days, and alert on its balance.
- **Buyback authority.** It pays fees for the buyback transactions you run. 0.05 SOL lasts a long time.
- **RPC provider and the server.** Whatever the provider and the host charge.

## 2. Keys

### The roles

| Role | Kind | Where it lives | Needs SOL | Power |
|---|---|---|---|---|
| Deployer | Keypair file | Offline machine, then cold | Yes (about 2 SOL, once; the preflight prints the exact figure) | Pays the deploy. Is the upgrade authority until you hand it over. Pays and signs `initialize`. |
| Program keypair | Keypair file | Offline machine, then cold | No | Signs once, to create the program address. Not needed again. |
| Mint keypair | Keypair file | Offline machine, then cold | No | Signs once, to create the mint address. Not needed again. |
| Creator | Address only | Any wallet you control | No | Excluded from winning. Holds no tokens. |
| Treasury | Address only | Any wallet you control | No | Excluded from winning. No other role. |
| Buyback authority | Keypair file | Operator machine | A little (0.05 SOL) | The only key that can trigger a buyback and burn. Cannot trade. Signs `initialize`. |
| Keeper | Keypair file | The keeper host | Yes (weeks of fees) | Pays to settle rounds. Holds no authority. |
| Upgrade authority after hand-over | Multisig vault address | Multisig owners | No | Can replace the program. |

The deployer, creator, treasury, buyback authority, and keeper must be **five different addresses**. The program address and the mint address must also differ from all of them. The program enforces part of this on chain (the buyback authority must differ from the payer, creator, and treasury, and cannot trade). The preflight and `create-market.mjs` check the rest.

The creator and treasury keys never sign anything. They are public addresses. Use wallets you control, and keep them out of play: an address that is excluded from winning is only useful if you do not use other wallets to win.

### Generate them

Do this on an offline machine, or at least a clean one. `solana-keygen` prints a seed phrase when it generates a key. Run it without `--no-bip39-passphrase` so you are asked for a passphrase, and write the phrase and the passphrase down separately.

```bash
mkdir -p ~/deadline-keys && chmod 700 ~/deadline-keys
for name in deployer program mint buyback keeper; do
  solana-keygen new --word-count 24 --outfile ~/deadline-keys/$name.json
  chmod 600 ~/deadline-keys/$name.json
done
for name in deployer program mint buyback keeper; do echo "$name $(solana-keygen pubkey ~/deadline-keys/$name.json)"; done
```

Creator and treasury: take the public address from the wallet you want to use (a hardware wallet is a good choice) and keep that address. You never give the scripts a key for them.

An optional vanity program address: `solana-keygen grind --starts-with DDL:1`. Check it with `solana-keygen pubkey`.

The scripts read key **files**. They do not take `usb://` or `ASK:` keypair URLs. For a hardware-wallet deployer you would run the printed Solana CLI commands yourself, which this runbook does not cover.

### Back them up

- Write each seed phrase on paper, in two places, with its passphrase stored separately.
- Back up the keypair files for the deployer, program, mint, and buyback keys to encrypted offline storage. The deployer, program, and mint files are not needed after launch. Keep them anyway for the audit trail, offline.
- The keeper key lives on the keeper host only. It holds a small balance. Losing it costs a new keypair and a restart.
- A lost buyback key cannot be replaced. The buyback authority is stored in the market state at `initialize` and no instruction changes it. See [OPERATIONS.md](OPERATIONS.md), "Key custody".
- Never put a key in git. `launch-output/`, `.local/`, and `.env` are ignored, and `.dockerignore` excludes every keypair file.
- The launch scripts never show the RPC key or a seed phrase. Output from the Solana CLI is scrubbed before it is printed, and a line of 12 to 24 lowercase words is shown as `[seed phrase redacted]`.

### Fund them

The deployer needs the amount the preflight asks for. The buyback authority and keeper are funded after the market exists (section 6.7). Send SOL from an exchange or wallet, and confirm the address twice. Fund the deployer with only what it needs.

## 3. Build and reproduce the binary

Run for this build.

```bash
npm ci
npm run test:program                    # the Rust unit tests; offline and locked

cargo-build-sbf --tools-version v1.57 \
  --manifest-path contracts/onebuy/Cargo.toml \
  --sbf-out-dir launch-output/build -- --locked
rm launch-output/build/onebuy_local-keypair.json   # the build writes a throwaway keypair here; the launch uses your own
shasum -a 256 launch-output/build/onebuy_local.so
```

`--locked` makes Cargo use `contracts/onebuy/Cargo.lock` exactly. `launch-output/` is ignored by git.

Record these three lines in your launch log, next to the commit you built from:

```bash
shasum -a 256 launch-output/build/onebuy_local.so contracts/onebuy/src/lib.rs contracts/onebuy/Cargo.lock
```

**Reproduce it.** Build the same commit a second time into a different target directory and compare the hash:

```bash
CARGO_TARGET_DIR=/tmp/deadline-second-build cargo-build-sbf --tools-version v1.57 \
  --manifest-path contracts/onebuy/Cargo.toml --sbf-out-dir /tmp/deadline-second-out -- --locked
shasum -a 256 /tmp/deadline-second-out/onebuy_local.so
```

For this build, four builds into different target and output directories on one machine gave the identical sha256. Do the same on a second machine with the same toolchain before launch, and have the auditor build it too. A different hash means a different toolchain, a different `Cargo.lock`, or a different source: stop and find out why.

**After deploy,** the same hash must come back from the chain. `verify-market.mjs --so` compares the on-chain bytes with your file. `solana program dump` returns the zero-padded ProgramData, so compare only the first N bytes yourself:

```bash
solana program dump <PROGRAM_ID> /tmp/dump.so --url $RPC
head -c "$(wc -c < launch-output/build/onebuy_local.so)" /tmp/dump.so | shasum -a 256
```

## 4. Localnet rehearsal

Run for this build, on a throwaway validator. This is the same sequence as mainnet with fake money. Use the integration test (`node tests/launch.integration.mjs`) to run the whole thing automatically with every guard checked, and use this section to learn what each step looks like.

Terminal 1:

```bash
export REH=$HOME/deadline-rehearsal
solana-test-validator --ledger $REH/ledger --reset --quiet
```

Terminal 2, in the repository root:

```bash
export RPC=http://127.0.0.1:8899 REH=$HOME/deadline-rehearsal
K=$REH/keys SO=launch-output/build/onebuy_local.so

node scripts/launch/rehearsal-keys.mjs --network localnet --dir $K
for k in deployer buyback keeper trader-a trader-b; do solana airdrop 50 "$(solana-keygen pubkey $K/$k.json)" --url $RPC; done

CREATOR=$(solana-keygen pubkey $K/creator.json) TREASURY=$(solana-keygen pubkey $K/treasury.json)
KEEPER=$(solana-keygen pubkey $K/keeper.json) PROGRAM=$(solana-keygen pubkey $K/program.json)
DEPLOYER=$(solana-keygen pubkey $K/deployer.json)
```

**4.1 Preflight.**

```bash
node scripts/launch/preflight.mjs --network localnet --rpc $RPC \
  --deployer $K/deployer.json --program-keypair $K/program.json \
  --creator $CREATOR --treasury $TREASURY --buyback-keypair $K/buyback.json --keeper $KEEPER \
  --so $SO --report launch-output/localnet-preflight.json
```

Must show: a `PASS` line for each of `network`, `deployer-key`, `program-key`, `buyback-key`, `creator-address`, `treasury-address`, `keeper-address`, `five-distinct-keys`, `program-id-distinct`, `binary` (with the sha256), `solana-cli`, `rpc-reachable`, `genesis-hash`, `program-not-deployed`, `cost-estimate`, and `deployer-balance`; then a JSON report, then `PREFLIGHT PASS`. Exit 0.

Abort if any line says `FAIL`.

**4.2 Deploy.** Dry run first. It prints the exact `solana --config <RPC settings file> program deploy ...` command, with `--keypair`, `--program-id`, `--upgrade-authority`, `--max-len`, and `--max-sign-attempts`. The RPC URL is never on the command line. The script writes it to a settings file that the Solana CLI creates itself (mode 0600, removed when the script exits), and it refuses to run unless the CLI reports that same RPC. The printed command shows the RPC as scheme and host only. Each deploy keeps its own buffer keypair under `launch-output/<network>/buffers/` until the deploy succeeds (see the troubleshooting table).

```bash
node scripts/launch/deploy.mjs --network localnet --rpc $RPC --deployer $K/deployer.json --program-keypair $K/program.json --so $SO
node scripts/launch/deploy.mjs --network localnet --rpc $RPC --deployer $K/deployer.json --program-keypair $K/program.json --so $SO --execute
```

Must show: `DRY RUN complete. Nothing was sent` for the first; for the second, the Solana CLI output with `Program Id`, then `PASS program-executable`, `PASS upgrade-authority-is-deployer`, `PASS binary-hash`, and `DEPLOY PASS`.

Running the second command again prints "already deployed ... Nothing to do" and sends nothing.

**4.3 Create the market.**

```bash
MARKET="--program-id $PROGRAM --deployer $K/deployer.json --creator $CREATOR --treasury $TREASURY --buyback-keypair $K/buyback.json --mint-keypair $K/mint.json"
node scripts/launch/create-market.mjs --network localnet --rpc $RPC $MARKET
node scripts/launch/create-market.mjs --network localnet --rpc $RPC $MARKET --execute
```

(If your shell does not split `$MARKET` on spaces, as zsh does not, write the options out or use `${=MARKET}`.)

Must show: the plan (two transactions), then `mint setup confirmed`, a line saying the mint has 6 decimals with the authority revoked and the whole supply in the pool, `initialize confirmed`, a block of `PASS` lines from the market check, `Wrote .../market.json (addresses only, no secrets)`, and `CREATE MARKET PASS`. It ends by printing the settings for the server and keeper.

Run it again: it prints "already initialized and matches" and sends nothing.

**4.4 Verify.**

```bash
node scripts/launch/verify-market.mjs --network localnet --rpc $RPC --program-id $PROGRAM \
  --so $SO --market launch-output/localnet/market.json --deployer $DEPLOYER
```

Must show `PASS` for `cluster`, `program-executable`, `program-data-account`, `upgrade-authority` (the deployer), `state-layout`, `roles-distinct`, `roles-match-expected`, `mint-config`, `supply`, `pool-account`, `pool-holds-supply`, `pool-covers-curve`, `vault-solvent`, and `binary-hash`, then `VERIFY PASS`.

**4.5 Trade, settle, and buy back.**

```bash
node scripts/launch/rehearsal-trade.mjs --network localnet --rpc $RPC --program-id $PROGRAM --wallet-keypair $K/trader-a.json --side buy --amount 0.06 --execute
node scripts/launch/rehearsal-trade.mjs --network localnet --rpc $RPC --program-id $PROGRAM --wallet-keypair $K/trader-b.json --side buy --amount 0.07 --execute
sleep 32     # the 30-second round ends

DEADLINE_MODE=public DEADLINE_NETWORK=localnet DEADLINE_PROGRAM_ID=$PROGRAM SOLANA_RPC_URL=$RPC \
  KEEPER_KEYPAIR=$K/keeper.json node scripts/keeper.mjs --once

node scripts/buyback.mjs --network localnet --rpc $RPC --program-id $PROGRAM --authority-keypair $K/buyback.json --amount 0.00005
node scripts/buyback.mjs --network localnet --rpc $RPC --program-id $PROGRAM --authority-keypair $K/buyback.json --amount 0.00005 --execute
```

Must show: `buy confirmed` twice; from the keeper a JSON line with `"event":"settled"`, `"winner"` set to trader-b, and `"reward":0.000312` (80% of 0.00039 SOL of fees); from the buyback dry run the plan (reserve, amount, expected burn, the `min_burned` floor, the winner account) and `DRY RUN complete`; from the real run `buyback confirmed`, `burned ... tokens`, and `BUYBACK PASS`. The buyback refuses any key that is not the on-chain buyback authority.

Run `verify-market.mjs` again. It must still pass, and `pool-holds-supply` now prints the circulating supply.

**4.6 Hand over the upgrade authority, then finalize.** On localnet the "multisig" is another throwaway key, so you can try both steps.

```bash
solana-keygen new --no-bip39-passphrase --silent --outfile $K/multisig.json && chmod 600 $K/multisig.json
MULTISIG=$(solana-keygen pubkey $K/multisig.json); solana airdrop 5 $MULTISIG --url $RPC
OPTS="--network localnet --rpc $RPC --program-id $PROGRAM --so $SO --market launch-output/localnet/market.json --confirm-program-id $PROGRAM"

node scripts/launch/set-upgrade-authority.mjs $OPTS --authority-keypair $K/deployer.json --new-authority $MULTISIG --skip-new-authority-signer-check
node scripts/launch/set-upgrade-authority.mjs $OPTS --authority-keypair $K/deployer.json --new-authority $MULTISIG --skip-new-authority-signer-check --execute
node scripts/launch/verify-market.mjs --network localnet --rpc $RPC --program-id $PROGRAM --so $SO --market launch-output/localnet/market.json --multisig $MULTISIG

node scripts/launch/set-upgrade-authority.mjs $OPTS --authority-keypair $K/multisig.json --final
node scripts/launch/set-upgrade-authority.mjs $OPTS --authority-keypair $K/multisig.json --final --execute
node scripts/launch/verify-market.mjs --network localnet --rpc $RPC --program-id $PROGRAM --so $SO --market launch-output/localnet/market.json --require-final
```

Must show: before it sends anything, the script runs the full market check and refuses unless it passes (`verify-market did not pass`); it refuses without `--confirm-program-id`, with a wrong one, before `initialize` has run, and when the key you give is not the current upgrade authority. After the hand-over, `upgrade-authority ... (the multisig address you named)`. After finalize, `upgrade-authority: none` and `FINALIZE PASS`. A second `initialize` attempt cannot succeed in either state.

Stop the validator with Ctrl+C in terminal 1. `rm -rf $REH` removes everything.

## 5. Devnet rehearsal (the test run)

The devnet rehearsal is the "successful test run" that gates mainnet. It is the same sequence as section 6, with devnet money and real wallets. **Not run here:** this build had no access to a public cluster. The commands are the localnet commands with `--network devnet`, an https devnet RPC URL, and keys you generated in section 2. The localnet integration test exercises every script and guard they use.

### Setup

- Generate a separate set of keys for devnet (section 2). Do not reuse mainnet keys on devnet.
- Fund the deployer on devnet: `solana airdrop 2 <DEPLOYER> --url devnet` a few times, or use the web faucet at faucet.solana.com. A rehearsal can use `--max-len` close to the binary size to need less SOL. Use the same `--max-len` in the preflight and the deploy.
- Use the same kind of RPC provider you will use on mainnet, with a devnet endpoint.

### Steps and what each must show

Replace `$RPC` with the https devnet URL. Add `--priority-fee-micro-lamports 1000` if the cluster is busy.

| Step | Command | Must show |
|---|---|---|
| 1 | `preflight.mjs --network devnet --rpc $RPC ...` | `PASS genesis-hash: ... matches devnet`, all other `PASS`, `PREFLIGHT PASS` |
| 2 | `deploy.mjs ...` dry run, then `--execute` | `DEPLOY PASS` |
| 3 | `create-market.mjs ...` dry run, then `--execute` | `CREATE MARKET PASS`, `market.json` written |
| 4 | `verify-market.mjs ... --so --market --deployer` | `VERIFY PASS`, every line `PASS` |
| 5 | Start the public server and the keeper (section 6.7) | `/api/health` returns `"ok": true`; the keeper logs heartbeats and `settled` lines |
| 6 | Open the page. Connect a real wallet set to devnet. Buy at least 0.05 SOL, then buy less than 0.05 SOL from a second wallet, then sell | Each shows a confirmed signature and the page updates. The 0.05 SOL buyer leads; the small buy does not change the leader |
| 7 | Wait for the round to end | The keeper logs `settled` for that round, the leader receives 80% of the round fees to the lamport, and 20% is added to the buyback reserve |
| 8 | `buyback.mjs ... --amount <less than the reserve>` dry run, then `--execute --send-rpc <a second endpoint>` | The plan, then `BUYBACK PASS`, with burned tokens at least the `min_burned` floor |
| 9 | `verify-market.mjs ...` again | `VERIFY PASS`; `pool-holds-supply` prints the circulating supply |
| 10 | Drills (below) | Each ends in the stated recovery |
| 11 | `set-upgrade-authority.mjs --new-authority <devnet multisig vault> --skip-new-authority-signer-check ...` | `HAND OVER PASS`; then perform a real upgrade through the multisig (write a buffer, propose, approve, execute) to prove the owners can do it. **Not run here** |
| 12 | Repeat steps 1 to 4 and a `--final` on a second throwaway devnet program | `FINALIZE PASS`, then `verify-market.mjs --require-final` passes |

### Drills

Do each one on devnet while the keeper and server run:

1. **Stop the keeper for three minutes.** `/api/health` must go to 503 and name the keeper ("expired and unsettled ... Check the keeper"). Start the keeper. It settles at once and health returns to 200. A trade during the outage also settles the old round.
2. **Cut the keeper off from the RPC** (for example with a firewall rule) while it runs. After `KEEPER_FAIL_EXIT_SECONDS` (default 300) it must exit with code 2, your supervisor must restart it, and your alert must fire. Remove the rule and it must recover.
3. **Change the server RPC to the spare provider and restart.** The server must start (the genesis check passes) and `/api/health` must recover.
4. **Run the buyback with the wrong key.** It must refuse and send nothing.
5. **Let the keeper balance run low.** The keeper logs a warning below 0.01 SOL, and your alert (OPERATIONS.md) fires first.

### The test run is successful when all of these are true

- Steps 1 to 12 completed with the outputs above, with no manual fix-up of a script.
- The server and keeper ran for at least two hours together, health was `ok` throughout (except in the drills), and the keeper settled every round.
- At least two different real wallets traded through the page, one round was won and paid correctly, and one buyback was run through the private path.
- All five drills ended in the stated recovery.
- The hand-over and the multisig upgrade both worked.
- You saved the outputs, the signatures, and the sha256 values in the launch log.

If any item fails, fix the cause and run the whole rehearsal again from a fresh program address. Do not carry a half-working rehearsal into mainnet.

## 6. Mainnet launch

### 6.1 Go or no-go

Do not start until every line is true.

- [ ] The devnet rehearsal is successful (section 5), and its log is saved.
- [ ] The binary hash matches on two machines, and the auditor built the same hash.
- [ ] The external audit is finished and its findings are fixed or accepted in writing ([AUDIT-PACKAGE.md](AUDIT-PACKAGE.md)).
- [ ] Legal review is finished. A paid last-buyer prize game can fall under gambling or prize rules.
- [ ] The five keys exist, are backed up, and are on the right machines. The mainnet keys differ from every devnet and lab key.
- [ ] The multisig exists, its owners are named, and its vault address is confirmed by every owner. Or you have decided, in writing, to finalize.
- [ ] You have two RPC providers, an incident contact list, and the alerts from OPERATIONS.md are configured and tested on devnet.
- [ ] You know there is no pause. Once the program is live, anyone can call it. See OPERATIONS.md, "A bug in the program".

### 6.2 Preflight

```bash
node scripts/launch/preflight.mjs --network mainnet-beta --rpc "$RPC" \
  --deployer ~/deadline-keys/deployer.json --program-keypair ~/deadline-keys/program.json \
  --creator <CREATOR_ADDRESS> --treasury <TREASURY_ADDRESS> --buyback-keypair ~/deadline-keys/buyback.json \
  --keeper <KEEPER_ADDRESS> --so launch-output/build/onebuy_local.so --report launch-output/mainnet-preflight.json
```

Preflight sends nothing, so it needs no confirmation phrase. It prints a `WARN mainnet` line.

Must show: `PASS genesis-hash: 5eykt4... matches mainnet-beta`, `PASS deployer-balance`, and `PREFLIGHT PASS`. Compare the printed sha256 with your launch log.

**Abort if:** any `FAIL`; the genesis line names another cluster; the sha256 differs from the one you recorded; the program address already exists; or the balance line shows a shortfall.

### 6.3 Deploy

Dry run, read the command, then run it for real with all three confirmations.

```bash
DEPLOY="--network mainnet-beta --rpc $RPC --deployer ~/deadline-keys/deployer.json --program-keypair ~/deadline-keys/program.json --so launch-output/build/onebuy_local.so --priority-fee-micro-lamports <FEE>"
node scripts/launch/deploy.mjs $DEPLOY
DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL node scripts/launch/deploy.mjs $DEPLOY --execute
```

Must show: `MAINNET: with --execute this spends real SOL` in the banner, the Solana CLI output, then `PASS program-executable`, `PASS upgrade-authority-is-deployer`, `PASS binary-hash`, `DEPLOY PASS`.

If the CLI is slow or drops transactions, add `--use-rpc`, raise `--max-sign-attempts`, or raise the priority fee. The scripts refuse a priority fee above 5,000,000 micro-lamports per compute unit, the same ceiling as the server.

**Abort if:** `binary-hash` says the on-chain program differs. Do not initialize. The program is upgradeable by the deployer, so you can close it and reclaim the rent (command in section 7) and then investigate.

### 6.4 Create the market

```bash
MARKET="--network mainnet-beta --rpc $RPC --program-id <PROGRAM_ID> --deployer ~/deadline-keys/deployer.json --creator <CREATOR_ADDRESS> --treasury <TREASURY_ADDRESS> --buyback-keypair ~/deadline-keys/buyback.json --mint-keypair ~/deadline-keys/mint.json"
node scripts/launch/create-market.mjs $MARKET
DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL node scripts/launch/create-market.mjs $MARKET --execute
```

Read the dry run slowly. **The creator, treasury, and buyback authority cannot be changed after `initialize`.** Check each address against your records, character by character.

Must show: `mint setup confirmed`, the mint check line, `initialize confirmed`, all `PASS` lines, `CREATE MARKET PASS`. The file `launch-output/mainnet-beta/market.json` now holds every address. It holds no secret.

**Abort if:** the script refuses a mint address ("unexpected state"): use another mint keypair. If any `FAIL` line appears after `initialize`, do **not** hand over or finalize. See section 7.

### 6.5 Verify

```bash
node scripts/launch/verify-market.mjs --network mainnet-beta --rpc "$RPC" --program-id <PROGRAM_ID> \
  --so launch-output/build/onebuy_local.so --market launch-output/mainnet-beta/market.json --deployer <DEPLOYER_ADDRESS>
```

Must show `VERIFY PASS` and a `PASS` for every line, including `binary-hash` and `pool-holds-supply: no trades yet`. Also check the addresses by eye on an explorer: the mint has 6 decimals, supply 1,000,000,000, and no mint or freeze authority; the pool token account is owned by the state address.

**Abort if:** any `FAIL`. Nobody has traded, so no user money is at risk, but the market cannot be repaired. See section 7.

### 6.6 Upgrade authority

This is the step that decides who can change the program. Until you do it, the deployer key can replace the program, and so can steal everything in the vault. **Do it immediately after verify, before you announce anything.** The script needs `initialize` to have run and `verify-market` to pass, and it asks you to type the program id again.

Pick one:

**Hand it to a multisig.** Use the **address that signs for the multisig**. In Squads that is the vault address, not the multisig account address. Every owner must confirm the address you pass. The Solana CLI cannot check that a multisig address can sign, so the script requires `--skip-new-authority-signer-check` to make you decide on purpose. **Not run here:** the multisig side. Rehearse a real upgrade on devnet first.

```bash
UA="--network mainnet-beta --rpc $RPC --program-id <PROGRAM_ID> --authority-keypair ~/deadline-keys/deployer.json --so launch-output/build/onebuy_local.so --market launch-output/mainnet-beta/market.json --confirm-program-id <PROGRAM_ID>"
node scripts/launch/set-upgrade-authority.mjs $UA --new-authority <MULTISIG_VAULT_ADDRESS> --skip-new-authority-signer-check
DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL node scripts/launch/set-upgrade-authority.mjs $UA --new-authority <MULTISIG_VAULT_ADDRESS> --skip-new-authority-signer-check --execute
node scripts/launch/verify-market.mjs --network mainnet-beta --rpc "$RPC" --program-id <PROGRAM_ID> --so launch-output/build/onebuy_local.so --market launch-output/mainnet-beta/market.json --multisig <MULTISIG_VAULT_ADDRESS>
```

**Or finalize.** Irreversible: no one can ever upgrade the program again, including to fix a bug.

```bash
node scripts/launch/set-upgrade-authority.mjs $UA --final
DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL node scripts/launch/set-upgrade-authority.mjs $UA --final --execute
node scripts/launch/verify-market.mjs --network mainnet-beta --rpc "$RPC" --program-id <PROGRAM_ID> --so launch-output/build/onebuy_local.so --market launch-output/mainnet-beta/market.json --require-final
```

Must show: the market check passing before the command runs, then `HAND OVER PASS` or `FINALIZE PASS`, and a final `VERIFY PASS` with `upgrade-authority` showing the multisig address or `none`.

The script refuses: without `--confirm-program-id`; before `initialize`; if verify fails; if the new authority is the creator, treasury, or buyback authority, a lab key, or the current authority; and if the key you give is not the current authority.

**Abort if:** the verify before the command fails. Do not proceed to section 6.7. After a hand-over, confirm in the multisig tool that the owners see the program.

Then archive the deployer, program, and mint key files offline. They have no power after this step.

### 6.7 Start the public server and the keeper

On the host, install the repository with `npm ci --omit=dev`, then follow `deploy/`:

1. Create the users and directories as the header of `deploy/deadline-server.service` and `deploy/deadline-keeper.service` describe.
2. Copy `deploy/deadline.env.example` to `/etc/deadline/deadline.env` and fill in: `DEADLINE_NETWORK=mainnet-beta`, `DEADLINE_PROGRAM_ID`, `SOLANA_RPC_URL`, `DEADLINE_PUBLIC_HOSTS`, `TRUST_PROXY=1`, `KEEPER_KEYPAIR`. The server and keeper check the RPC genesis hash at start and refuse a mismatch.
3. Put the keeper key at the path in `KEEPER_KEYPAIR` (`/etc/deadline-keeper/keeper.json` in the unit files), mode 0600, in a directory (0700) owned by the keeper user. The server user cannot enter that directory.
4. Fund the keeper and the buyback authority from your own wallet: `solana transfer <KEEPER_ADDRESS> 1 --from <FUNDING_KEYPAIR> --url "$RPC"` (and 0.05 SOL to the buyback authority).
5. Install the Caddyfile from `deploy/Caddyfile.example` with your domain.
6. `systemctl enable --now deadline-server deadline-keeper` and `systemctl reload caddy`. Or use the Docker image in `deploy/Dockerfile`.

Must show:

```bash
curl -s https://<DOMAIN>/api/health          # "ok": true, "problems": [], "roundOverdueSeconds" near 0
curl -s https://<DOMAIN>/api/market           # the program id, mint, state address, network "mainnet-beta"
journalctl -u deadline-keeper -n 20            # a "keeper <address> on program <id>" line, then settled events and heartbeats
```

**Abort if:** health is not `ok` within a minute, the keeper does not settle, or `/api/market` shows a different program id or network than `market.json`.

### 6.8 Go-live checklist

Complete this with the server and keeper running, before the announcement.

- [ ] `verify-market.mjs` passes with `--so` and the authority shown as the multisig or `none`.
- [ ] `/api/health` is `ok`. The keeper log shows heartbeats and settled rounds. The keeper balance covers at least 30 days.
- [ ] Every alert in OPERATIONS.md exists and has fired once in a test.
- [ ] The page loads over https. A fresh wallet on mainnet connects, and the page refuses a wallet on the wrong network.
- [ ] A smoke trade: from a wallet that is not the creator, treasury, or buyback authority, buy 0.05 SOL, see the confirmation, see the leader, wait for the keeper to settle, see the payout. Sell some tokens back. Your own wallet can win this first round, which is accepted.
- [ ] The spare RPC provider works: change `SOLANA_RPC_URL` in a copy of the env file and start a second server on a free port to prove it, then stop it.
- [ ] Two people hold the incident procedure, the multisig contact list, and the RPC and DNS logins.
- [ ] The launch log has the preflight report, the sha256, the signatures, the addresses, and the verify output.

## 7. If a step fails halfway

Every step reads the chain first and sends only what is missing, so the first move is always the same: run the step again, or run `verify-market.mjs`, and read what the chain says.

| Where it stopped | State on chain | What to do |
|---|---|---|
| Preflight failed | Nothing | Fix the cause. Run it again. |
| Deploy: the CLI errored or you lost the connection | A buffer account may hold SOL (about 1.8 SOL here). No program yet. | Run `deploy.mjs` again with `--buffer <path>`, where `<path>` is the buffer keypair the script printed (`launch-output/<network>/buffers/buffer-….json`, mode 0600), to resume the same deploy. The script redacts any seed phrase from the CLI output, so do not look for one there. If you cannot resume, reclaim the SOL: `solana program show --buffers --buffer-authority <DEPLOYER_KEYPAIR> --url "$RPC"`, then `solana program close --buffers --authority <DEPLOYER_KEYPAIR> --keypair <DEPLOYER_KEYPAIR> --recipient <DEPLOYER_ADDRESS> --url "$RPC"`. A failed deploy does not burn the program keypair. (Tested on a local validator by killing the CLI mid-deploy.) |
| Deploy finished but `binary-hash` failed | A program with the wrong bytes | Do not initialize. Close the program: `solana program close <PROGRAM_ID> --bypass-warning --authority <DEPLOYER_KEYPAIR> --keypair <DEPLOYER_KEYPAIR> --recipient <DEPLOYER_ADDRESS> --url "$RPC"`. A closed program address can never be used again, so start again with a new program keypair. If the loader answers "Program was deployed in this block already", wait a few seconds and run the command again. |
| `create-market` stopped before the mint step | Nothing | Run it again. |
| `create-market` stopped after the mint step, before `initialize` | A finished mint and pool, no market | Run it again with the same arguments. It sees the finished mint and sends only `initialize`. (Proved by the integration test.) |
| `initialize` failed with `UNAUTHORIZED` (custom error 7) | No market | The deployer is not the upgrade authority. If the authority was moved or finalized already, `initialize` can never run again: deploy a new program with a new program keypair. |
| `initialize` failed with `BAD_ACCOUNT` (custom error 1) | No market | An address is wrong: the buyback authority equals another named account, the mint or pool is not in the expected state, or the program id is wrong. Fix the arguments. If the mint is wrong, use a new `--mint-keypair`. |
| `create-market` finished but a verify line is `FAIL` | A market exists | Do **not** hand over or finalize. Read the failing line. The market cannot be edited. If the cause is a wrong creator, treasury, or buyback address, abandon this program: nobody has traded. Close the program with the `solana program close <PROGRAM_ID> --bypass-warning ...` command above while the deployer is still the authority, and start again from 6.3 with a new program keypair and mint keypair. |
| `set-upgrade-authority` refused | Unchanged | Read the message. Each refusal says what to fix. |
| `set-upgrade-authority` ran but the check after it failed | Maybe changed | Run `verify-market.mjs` and read `upgrade-authority`. A hand-over to a wrong address cannot be undone by you. This is why the program id is typed twice and every owner checks the address first. |
| Server or keeper will not start | Chain unaffected | Read the error. A genesis mismatch means the RPC is on another cluster. A missing `DEADLINE_PROGRAM_ID` or `KEEPER_KEYPAIR` is reported by name. |

When in doubt, stop and run `verify-market.mjs`. It changes nothing.
