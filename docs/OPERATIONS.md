# DEADLINE operations

How to run the public server and the keeper, what to watch, and what to do when something goes wrong. Read [LAUNCH.md](LAUNCH.md) first for how the market was created.

The pieces, and what each one can and cannot do:

| Piece | What it is | Holds a key | If it stops |
|---|---|---|---|
| The program | On-chain. Holds the curve, the vault, the rounds. | No | Cannot stop. Anyone can call it. There is no pause. |
| The public server (`server/index.mjs`) | A read-only web app and API, with no POST routes. | No | The page is down. The chain is unaffected. |
| The keeper (`scripts/keeper.mjs`) | Settles expired rounds. | One fee-payer key with a small balance | Rounds are not settled on time. The next trade settles the old round, so nothing is lost. |
| The monitor (`scripts/launch/monitor.mjs`) | Read-only checks for things a web check cannot see. | No | You lose visibility, not safety. |
| The operator (you) | Buyback and burn, by hand. | The buyback key | No buyback runs. |
| The multisig | The upgrade authority, or none once final. | Held by its owners | No upgrade is possible. |

Users sign their own trades in their own wallet. The server never signs and holds no key.

## 1. Running the server and the keeper

### Under systemd (recommended)

Unit files are in `deploy/`: `deadline-server.service`, `deadline-keeper.service`, `deadline-monitor.service` and `.timer`, and the environment file `deadline.env.example`. The comments at the top of each file list the commands to create the users and directories. These files follow the systemd documentation and were not run here, because the build machine is not Linux. Run `systemd-analyze verify` and `systemd-analyze security <unit>` on the host before you rely on them.

Layout:

| Path | Owner and mode | Holds |
|---|---|---|
| `/opt/deadline` | root, read-only to the services | The repository, installed with `npm ci --omit=dev` |
| `/etc/deadline/deadline.env` | root:root, 0600 | Settings. systemd reads it as root and hands the variables to each service. `SOLANA_RPC_URL` may hold a provider key, so treat the file as secret |
| `/etc/deadline-keeper/keeper.json` | deadline-keeper, 0600, in a 0700 directory | The keeper fee-payer key. The server user cannot reach it |
| `/var/lib/deadline` | deadline | The server state directory |

Properties of the units:

- Separate users for the server and the keeper, so the server process cannot read the keeper key.
- `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, kernel and cgroup protections, a system call filter, an empty capability set, and `RestrictAddressFamilies`. `MemoryDenyWriteExecute` is left off on purpose because Node needs writable executable memory.
- `Restart=on-failure` for both. The keeper also sets `RestartForceExitStatus=2` and `StartLimitIntervalSec=0`: it exits with code 2 after `KEEPER_FAIL_EXIT_SECONDS` (default 300) of failing to settle, and it must always come back.

### Under Docker

`deploy/Dockerfile` builds two targets: `server` (the default) and `keeper`. Both use Node 24, install production dependencies only, run as the `node` user, and copy no key file. `.dockerignore` excludes `.local`, `launch-output`, `node_modules`, `artifacts`, `contracts/onebuy/target`, and every JSON file except `package.json` and `package-lock.json`. The run commands are in the comment at the top of the Dockerfile. Use `--network host` for the server so the reverse proxy is a loopback peer and `TRUST_PROXY=1` works. The image was not built here, because Docker is not installed on the build machine.

### Reverse proxy

`deploy/Caddyfile.example` terminates https and proxies to `127.0.0.1:4317`. In the environment file set `HOST=127.0.0.1`, `DEADLINE_PUBLIC_HOSTS=<your domain>` (the Host header the app answers), and `TRUST_PROXY=1` (trust `X-Forwarded-For` only when the TCP peer is loopback). Without `TRUST_PROXY=1` behind a proxy, every visitor looks like the proxy and shares one rate limit.

### Settings that matter

| Variable | Meaning | Default |
|---|---|---|
| `DEADLINE_MODE` | Must be `public` (the default). `lab` is for local demos only. | `public` |
| `DEADLINE_NETWORK` | `localnet`, `devnet`, or `mainnet-beta`. The RPC genesis hash is checked at start. | `localnet` |
| `DEADLINE_PROGRAM_ID` | The program address. Required. | none |
| `SOLANA_RPC_URL` | https on devnet and mainnet-beta. Required there. | none |
| `DEADLINE_EXPLORER_BASE` | Explorer prefix for transaction links. `none` turns them off. | `https://explorer.solana.com` on devnet and mainnet-beta, none on localnet |
| `DEADLINE_ALLOW_REMOTE_BIND` | Set to `1` to bind a non-loopback `HOST`. Needs public mode and `DEADLINE_PUBLIC_HOSTS`. | unset |
| `PRIORITY_FEE_MICROLAMPORTS` | Priority fee on the keeper settlements, and shown to the page (0 to 5,000,000) | `0` |
| `COMPUTE_UNIT_LIMIT` | Compute limit on the keeper settlements | `200000` |
| `KEEPER_KEYPAIR` | Path to the keeper key file. Required in public mode. | none |
| `KEEPER_POLL_MS` | Keeper poll floor | `1000` |
| `KEEPER_HEARTBEAT_SECONDS` | Heartbeat log interval | `30` |
| `KEEPER_FAIL_EXIT_SECONDS` | Exit with code 2 after failing this long | `300` |
| `KEEPER_ATTEMPTS` | Settlement attempts per tick, each with a fresh blockhash (1 to 10) | `3` |
| `HEALTH_OVERDUE_SECONDS` | Health reports 503 when a round has been unsettled this long | `120` |
| `CHAIN_RATE_LIMIT_PER_MINUTE` | Per-client limit on `/api/chain/*` | `60` |
| `RPC_TIMEOUT_MS` | Per-request deadline for chain reads and broadcasts (1 to 600000 ms) | `15000` |
| `RPC_MAX_RETRIES` | Read retries on 429, 5xx, timeouts, and dropped connections (0 to 10) | `3` |
| `RPC_RETRY_BASE_MS` | First backoff step, doubled each retry with jitter. `Retry-After` is honored (1 to 10000 ms) | `250` |
| `STATE_REFRESH_MS` | How often the server reads the market from the RPC (250 to 60000) | `2000` in public mode |
| `INDEX_MAX_SIGNATURES` | How far back the activity index reads signatures | `50000` |
| `INDEX_PAGE_DELAY_MS`, `INDEX_TX_DELAY_MS` | Pauses between signature pages and between transaction reads. Raise them if the provider rate limits the index | `0` |
| `DEADLINE_LOCAL_DIR` | Relocates the `.local` directory | `<repo>/.local` |
| `OBSERVER_RPC_URL` | Read-only mainnet RPC for `npm run observe`. Never reuse `SOLANA_RPC_URL`. | `https://api.mainnet-beta.solana.com` |
| `OBSERVER_POLL_MS` | Observer poll interval | `15000` |
| `OBSERVER_DATA_DIR` | Observer state directory. The server and the observer must use the same value. | `<local directory>/observer` |

### Updating the server or keeper code

The server and keeper hold no state that the chain does not hold; history is rebuilt from the chain. To update: pull the new code, run `npm ci --omit=dev`, then `systemctl restart deadline-server` and `systemctl restart deadline-keeper`. Restart the keeper last, and watch for its first `settled` line or heartbeat. A restart at any moment is safe. The program itself is updated only through the upgrade authority (section 5.4).

## 2. Health

`GET /api/health` returns HTTP 200 when the server is healthy and 503 when it is not, with this body:

| Field | Meaning |
|---|---|
| `ok` | `true` only when `problems` is empty |
| `problems` | A list of plain sentences. `error` is the first one |
| `mode`, `network`, `programId`, `rpcUrl` | What the server is running against. `rpcUrl` shows scheme and host only |
| `lastSuccessAt` | When the server last refreshed the market from the chain |
| `roundOverdueSeconds`, `overdueLimitSeconds` | How long the current round has been expired and unsettled, and the limit |
| `vaultLamports`, `vaultRentLamports`, `vaultTrackedLamports` | The vault balance, its rent, and the sum the state says it must hold |
| `vaultSurplusLamports`, `vaultDeficitLamports`, `vaultReconciled` | Untracked deposits above the tracked sum, any shortfall, and whether there is no shortfall |
| `lastIndexAgeSeconds`, `indexComplete`, `indexError` | The activity index freshness and whether it covers the whole history |

When health turns 503, the server reports:

| Condition | Threshold | Usual cause | Severity |
|---|---|---|---|
| No successful chain refresh | longer than the larger of 15 seconds and six refresh intervals | The RPC is down or rate limiting | High |
| A round expired and unsettled | `HEALTH_OVERDUE_SECONDS` (default 120) | The keeper is down, unfunded, or cut off | High |
| Vault deficit | any deficit above 0 lamports | An accounting bug or an exploit | Critical |

A surplus is not a problem. It is SOL someone sent to the vault from outside. No instruction can move it, and the identity check is `lamports - rent >= tracked`.

Use `/api/health` for alerts, not for automatic restarts. Restarting the server does not fix a dead keeper, which is the usual cause of a 503. The Docker health check marks the container unhealthy and nothing more.

## 3. Alerts to configure

Set these up on devnet first and make each one fire once on purpose (LAUNCH.md, "Drills").

| Alert | Condition | Severity | How |
|---|---|---|---|
| Server health | `https://<domain>/api/health` is not 200 for 2 checks in a row | Page | Any uptime monitor, 30 to 60 second interval, with `"ok":true` as the body match |
| Keeper heartbeat missing | No `heartbeat` line in the keeper log for 90 seconds | Page | Log shipper or `journalctl -u deadline-keeper` rule. Heartbeats are JSON lines every 30 seconds |
| Keeper restarting | `deadline-keeper` restarted, or exited with code 2 | Page on a second restart within an hour | systemd `OnFailure=`, or a log rule on `Exiting with code 2` |
| Keeper balance low | Below 0.5 SOL, and below 7 days of fees | Warn, then page below 0.1 SOL | `monitor.mjs --keeper --min-keeper-sol`. The keeper itself logs a warning below 0.01 SOL, which is too late to be the only alert |
| Buyback authority balance low | Below 0.02 SOL | Warn | `monitor.mjs --min-buyback-sol` |
| Upgrade authority changed | The authority is not the address you expect | Page, immediately | `monitor.mjs --expect-authority <vault address or none>`, every minute |
| Program bytes changed | `verify-market.mjs --so` fails `binary-hash` | Page | Run `verify-market.mjs` with the audited `--so` once a day. The monitor reads only the authority, to stay light on the RPC |
| Vault deficit | `vault-solvent` fails, or `vaultDeficitLamports` is above 0 | Page, treat as an incident | The monitor and the health endpoint both check |
| Chain stalled, or its clock far from this host | `chain-producing` fails (no new slots in four seconds), or `chain-clock` fails (default limit 120 s; `--max-chain-lag-seconds`; not compared on localnet). Round checks cannot see this, because a stalled clock never expires a round | Page |
| Round unsettled | `keeper-settling` fails, or health reports the overdue problem | Page | The monitor and the health endpoint both check |
| RPC errors | Error rate or latency above your provider norm | Warn | The provider dashboard, plus the server log lines `Chain read failed` |
| Certificate or DNS | Expiry in under 14 days | Warn | Caddy renews by itself. Alert on the expiry anyway |
| Disk or memory | Above 80 percent | Warn | Host monitoring |
| Dead-man switch | The monitor itself stops reporting | Page | Ping an external dead-man service from a wrapper only when the monitor succeeds |

The monitor, run by `deploy/deadline-monitor.timer` or cron:

```bash
node scripts/launch/monitor.mjs --network mainnet-beta --rpc "$SOLANA_RPC_URL" --program-id <PROGRAM_ID> \
  --expect-authority <MULTISIG_VAULT_ADDRESS or none> --keeper <KEEPER_ADDRESS> \
  --health-url https://<domain>/api/health
```

It prints one `PASS` or `FAIL` line per check and ends with `MONITOR OK` or `MONITOR ALERT`. It exits 1 on an alert. It sends nothing and holds no key.

## 4. RPC providers

- **Do not use the public `api.mainnet-beta.solana.com` endpoint for production.** It rate limits and drops requests.
- Use a paid provider. Choose one that offers a dedicated or priority tier, reliable `getSignaturesForAddress` history (the activity index pages through it, up to `INDEX_MAX_SIGNATURES`, default 50,000), and a way to send transactions that is not broadcast publicly (for the buyback).
- Keep a **second provider** ready. Failover is manual: change `SOLANA_RPC_URL` in the environment file and restart the server and the keeper. The genesis check makes sure the new URL is the same cluster.
- Give the server, the keeper, and the buyback operator **separate API keys**, so one leak or one rate limit does not take out the others.
- Restrict keys by IP or domain where the provider allows it.
- Load: the server refreshes the market about every 2 seconds and serves `/api/chain/*` reads at up to 60 a minute per client, with short caching. The keeper sleeps until a round is nearly over, then settles. One server and one keeper stay well inside a standard paid plan. Check your plan limits against that.
- The server reads at `confirmed`. The launch scripts read and wait at `finalized` on devnet and mainnet.
- Never put an RPC key in the page or in a URL the browser can see. The server proxies every chain read (`/api/chain/blockhash`, `balance`, `token-balance`, `signature`) so no key reaches the page. The scripts print RPC URLs as scheme and host only.
- Priority fees: leave `PRIORITY_FEE_MICROLAMPORTS` at 0 on a quiet cluster. Raise it (start with 1,000 to 10,000) if settlements are landing late, since a late settlement delays a payout. The keeper settles every round, so a high fee costs 2,880 times a day.

## 5. Incident response

First rule: **nothing on the chain can be undone by this team.** Funds are in the vault and in user wallets. Your job in an incident is to stop making it worse, tell users the truth, and use the few levers that exist.

The levers: restart or replace the keeper; switch the RPC; take the page down; run a manual settlement; and, only if you hold it, upgrade the program through the multisig. There is no pause, no emergency withdraw, and no way to change the creator, treasury, or buyback authority.

### 5.1 A stuck round

Signs: `/api/health` is 503 with "expired and unsettled ... Check the keeper"; the keeper heartbeat shows a growing `failureStreak`; the page countdown sits at zero.

1. Look at the keeper: `systemctl status deadline-keeper` and `journalctl -u deadline-keeper -n 50`.
2. Check its balance: `solana balance <KEEPER_ADDRESS> --url "$RPC"`. Fund it if it is low.
3. Check the RPC: does the server health show a stale refresh? Switch RPC (section 5.2).
4. Run one settlement by hand on the keeper host: `node scripts/keeper.mjs --once` (with the same environment). Exit 0 means it settled or the round was still active.
5. If the keeper key is lost or broken, make a new funded key and start a second keeper with it. **Settlement takes no authority.** Any funded key can settle, and the program pays only the on-chain leader.
6. Remember that the next trade also settles the old round, so an active market heals itself.

The program errors you may see: `ROUND_ACTIVE` (code 3) means someone else already settled, which is fine. `BAD_ACCOUNT` (code 1) means the leader changed between the keeper read and its send, and the next attempt succeeds. A leader the runtime cannot pay (zero balance, an executable account, or an account owned by another program) does not block settlement; the round fees roll into the next pot. If settlement fails again and again with any other error, treat it as a program bug (section 5.4).

### 5.2 An RPC outage

Signs: health is 503 with "No successful chain refresh"; the page shows an error; the keeper logs failures; trades cannot be built, because the page asks the server for a blockhash.

1. The chain is fine. No funds are at risk. Players cannot trade through the page until the RPC is back, and rounds settle late.
2. Check the provider status page.
3. Switch to the spare provider: edit `SOLANA_RPC_URL` in `/etc/deadline/deadline.env`, then `systemctl restart deadline-server deadline-keeper`. Watch health return to `"ok": true` and the keeper settle.
4. Say so on your status page. When the first provider returns, switch back only if you have a reason.
5. If the keeper exited with code 2, it was restarted by systemd. Check that it is running.

### 5.3 A suspected key compromise

Act on the key, not on a guess. For each key:

| Key | What an attacker can do | What to do |
|---|---|---|
| **Keeper** | Spend its small balance. Settlement takes no authority, so nothing else. | Stop the keeper. Generate a new key, fund it, put it at `KEEPER_KEYPAIR`, start the keeper. Move any remaining balance from the old key. |
| **Buyback authority** | Trigger buybacks at times and sizes the attacker chooses, with `min_burned` set to zero. The SOL becomes locked curve liquidity and tokens are burned, so no SOL is stolen directly. But an attacker who also trades can profit: buy first from another wallet, force a large buyback to raise the price, then sell. That extracts value from the reserve. | **This key cannot be rotated.** Stop using it and treat the reserve as exposed. Decide with your owners whether to accept the exposure, or migrate to a new market (new program, new mint, with a new buyback key) and move users over. Keep the key on a hardened machine to make this unlikely. |
| **Deployer, before the hand-over** | Replace the program and drain the vault and pool. | This is why the hand-over (LAUNCH.md 6.6) comes right after verify. If it happens before the hand-over, nothing has been announced and the vault holds nothing; deploy again. |
| **Deployer, after the hand-over or finalize** | Nothing. It is no longer the authority. | Nothing to do. Archive it. |
| **A multisig owner key** | One signature toward the threshold. | Rotate the member in the multisig tool at once. Review every pending proposal. If the threshold could have been met, treat as a program bug scenario (5.4). |
| **Program or mint keypair** | Nothing. They signed once. | Nothing to do. |
| **Creator or treasury wallets** | Nothing on the program. They are exclusion addresses. | Secure the wallet. Note that the program cannot change them. |
| **The RPC key** | Run up your bill and read your traffic. | Rotate it in the provider dashboard and update the environment file. |
| **The server host** | Change what the page does. The page builds the trade a user signs. A hostile page could trick users into signing a bad transaction. | Take the page down. Rebuild the host from a clean image. Rotate the RPC key. Tell users to check their wallet prompts. The program and funds are unaffected. |

### 5.4 A bug in the program

**There is no pause.** The program stays callable by anyone, whatever the page does. Taking the page down stops the page, not the program. Use the levers below.

What the upgrade authority can and cannot do:

| | If a multisig holds it | If the program is final |
|---|---|---|
| Replace the program code with a fix | Yes, by a multisig proposal that meets the threshold | No. Never |
| Replace it with code that moves the vault SOL or the pool tokens, or rewrites the state | **Yes.** An upgrade can change any rule the program enforces, including who is paid and who may burn. This is why the multisig is a trust assumption: publish its members and threshold | No |
| Mint new tokens | **No.** The mint authority was revoked in a separate SPL step, and no program upgrade can restore it | No |
| Freeze token accounts | **No.** There is no freeze authority | No |
| Take SOL or tokens from a user wallet without that user signing a transaction | No, but an upgraded program runs whenever a user signs a trade, so a hostile upgrade is a risk for anyone who trades afterwards | No |
| Rewrite past transactions or change the program address | No | No |

Response:

1. **Confirm it.** Reproduce on a local validator with the same binary if you can. Check `vaultDeficitLamports` and `verify-market.mjs`.
2. **Stop new exposure.** Take the page's trade path down (stop or block the server) so fewer people send money in. State plainly that the contract itself cannot be stopped.
3. **If the multisig holds the authority:** build the fixed binary, reproduce its hash on two machines, have it reviewed, write it to a buffer, and propose the upgrade in the multisig tool. Then run `verify-market.mjs --so <fixed binary> --multisig <vault>`. The commands for the buffer are `solana program write-buffer`, then `solana program set-buffer-authority <BUFFER> --new-buffer-authority <VAULT>`; the proposal and approvals happen in the multisig tool. **Not run here:** rehearse a full upgrade on devnet before launch (LAUNCH.md section 5, step 11).
4. **If the program is final:** it cannot be fixed. The options are to deploy a new program and market and move users over, and to warn users to sell on the old curve or leave it. Publish the old address and the risk.
5. **Tell users early and exactly,** including what is known and unknown.

### 5.5 A vault deficit

If `vaultDeficitLamports` is above 0, the vault holds less than its tracked funds. Treat it as an exploit or an accounting bug. Do not try to fix it by sending SOL in: that hides the evidence. Save the health output, the last 200 signatures on the state address, and the verify output. Call the auditor. Follow 5.4.

## 6. Key custody

| Key | Where | How it is protected | Rotate? |
|---|---|---|---|
| Deployer, program, mint | Offline media | Backed up on paper and encrypted storage, two places. Not on any server | Not needed after the launch |
| Buyback authority | An operator machine used only for buybacks | Full-disk encryption, mode 0600, no other uses, a small balance. A hardware wallet is not supported by the scripts | **Cannot be rotated** |
| Keeper | The keeper host, `/etc/deadline-keeper/keeper.json` | Mode 0600 in a 0700 directory, its own user, a small balance | Yes, at any time |
| Creator, treasury | Wallets you control | Hardware wallet | Cannot be changed in the market |
| Multisig owners | Each owner's hardware wallet | Threshold of independent people | Yes, in the multisig tool |
| RPC keys | The environment file | 0640, separate keys per role | Yes |

Rules:

- No key file in git, in a container image, in a ticket, in chat, or in a log. The scripts never print one.
- The five role keys are five different addresses, and none is a lab key.
- Check key file modes: `stat -c %a` on Linux, `stat -f %Lp` on macOS must show 600.
- The keeper warns at start if its key file is readable by other users.

## 7. The buyback procedure

The buyback spends part of the reserve (20% of each settled round fees) against the curve and burns the tokens it buys. Only the buyback authority can sign it. It cannot trade. Every buyback is public, and it moves the price up, so a trader who sees it coming can buy first and sell after. Two guards limit that: `min_burned`, which the program enforces, and a private submission path, which you provide.

Before you start: the buyback key file (mode 0600), a funded buyback authority, a private submission endpoint if you have one, and a quiet moment.

1. **Look at the market.** The dry run prints the reserve and what a buyback of your amount would burn. The amount must be at most the reserve (the settlement that an expired round triggers first is counted in the plan).

   ```bash
   node scripts/buyback.mjs --network mainnet-beta --rpc "$RPC" --program-id <PROGRAM_ID> \
     --authority-keypair <BUYBACK_KEYPAIR> --amount 0.5 --max-slippage-bps 50
   ```

   It prints: the reserve now and after settlement, the amount, the expected burn from the current curve, the `min_burned` floor (the quote less `--max-slippage-bps`), the winner account, and how it will submit. It sends nothing.

2. **Choose the amount.** A buyback of `a` SOL against virtual SOL `v` raises the price by about `2a / v`. A large buyback is a large, visible price step. Prefer several smaller ones over time to one large one, and never run one when you are not ready to see the price move.

3. **Choose the slippage.** `--max-slippage-bps` is how far below the quote the burn may fall before the program refuses (default 50, which is 0.5 percent). A tighter value protects you more and fails more often when others trade. If the program refuses with SLIPPAGE, run the dry run again and retry. Do not set it to 10000.

4. **Submit privately.** A transaction sent through a public RPC can be seen and traded ahead of. Use `--send-rpc <https url>` with an endpoint your provider offers for protected transaction submission (one that sends your transaction to the leader or into a bundle without rebroadcasting it publicly). Reads and confirmation still use `--rpc`. The script warns when you do not set `--send-rpc` on a real network. It does not add a bundle tip; if your path needs one, add it to the endpoint you use. Test the path on devnet first.

5. **Run it.** Set the confirmation phrase for this one command only.

   ```bash
   DEADLINE_CONFIRM_MAINNET=I-UNDERSTAND-THIS-SPENDS-REAL-SOL node scripts/buyback.mjs \
     --network mainnet-beta --rpc "$RPC" --send-rpc <PRIVATE_URL> --program-id <PROGRAM_ID> \
     --authority-keypair <BUYBACK_KEYPAIR> --amount 0.5 --max-slippage-bps 50 --execute
   ```

   Must show `buyback confirmed: <signature>`, the burned amount (at least the floor), the new reserve, and `BUYBACK PASS`.

6. **Check.** Run `verify-market.mjs --so ...`. It must pass, and `supply` shows the burn. Write the signature, the amount, the burn, and the price before and after in your log.

The script refuses a key that is not the on-chain buyback authority, an amount above the reserve, a lab key, a key file looser than 0600, and (on mainnet) a missing confirmation phrase.

## 8. Routine

| When | What |
|---|---|
| Every minute | The monitor, the health check |
| Daily | `verify-market.mjs --so launch-output/build/onebuy_local.so --multisig <VAULT>` (or `--require-final`). Read the keeper heartbeat and balance. Look at the reserve |
| Weekly | Check certificate expiry, disk, RPC plan usage, and the keeper balance runway. Test that an alert still fires |
| After any server change | `/api/health`, then a look at the page and the keeper log |
| Monthly | Restore drill: rebuild the host from the repository and the environment file, and confirm it serves the same market |
| Each buyback | Section 7, step 6 |

The only state worth backing up is the environment file, the keeper key, and the launch log. Everything else is rebuilt from the chain.

## 9. Costs to expect

- The keeper settles every 30-second round, whether or not anyone traded. At the base fee that is about 0.0144 SOL a day (5.3 SOL a year) plus any priority fee. A change that skips rounds with no leader and an empty pot would cut this, but the health check would then have to ignore those rounds, so the current design settles every one.
- The buyback authority spends about 5,000 lamports per buyback plus any priority fee.
- RPC, the host, and the domain.
