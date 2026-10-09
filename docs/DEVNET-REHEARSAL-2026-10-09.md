# Devnet rehearsal record: 9 October 2026

This records the first devnet run of docs/LAUNCH.md section 5. Every address and signature below is public on devnet. No key material is in this file. Devnet SOL has no value.

Network: devnet (genesis EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG), public RPC https://api.devnet.solana.com.

## Addresses

| Role | Address |
|---|---|
| Program | AMUifpLSPGdndkMfQGrk13nKPfmyeRN53P315mGTKm7n |
| Deployer and upgrade authority | AeboTvTMJZbLzVgepG4MDSb1HB8uJ1JCiES3qjHapDXo |
| Creator | 7dgTeEdwfoDbFc4XJvEhFqH5TfADJaxHZFw8uZtTUudJ |
| Treasury | 9CchbxwR9gWaLy7tT2qjQ8JvwdYPsP7krBDLYpGthyz3 |
| Buyback authority | BBnYWAiujWucnnzBzRkAyKQiyKtues4m3eN2z2DMEEzy |
| Keeper | 2BuN6eHmQCZ3Qdsb9XqM1SMwugWgvtCqMHNoUmc61Fqf |
| Test trader | CYEXjuGRZWgLFZ3jjLCJeRxVVVzhggEzhpJfLevoEQfj |
| Test trader 2 | (generated in the scratch directory; funded and used) |
| Mint | 94btYZZsGGN6mRMtqWTA9J4ApNK8QmBwdfSCynj5x98v |
| Pool | 8gJy75an4xPSUbgumyEfj1X9v5gXvx2ckS1uFVSTXu53 |
| Market state | BpdYxAomNX1chmrqpm671ziTvoob4GEwSmgRwyLMADrg |

Binary: 130,272 bytes, sha256 54190a083e67509e25ac2afac3140231a200033ca5076ce3ea14fcff6fd841ae. The on-chain bytes match it.

## Steps

| Step | Result | Evidence |
|---|---|---|
| 1 preflight | PASS (devnet genesis matches) | all checks PASS |
| 2 deploy | PASS | signature 61iww9zKJzqbRHmXf2VB6g52VmqLorp5kn1f7pj8rzRED9QzCaZwxC7JMtzReQb6bdzrL7TjVxGaCZqU4ZCr86Hp |
| 3 create market | PASS | mint setup 2V2ghCmt7E57HCtTWF7fvuKuacyei9TZoftVqF5FZXVpyPSD2uGp3NrFBG1PHqwDbPMqXfpDVnboHBR66L67tJT5; initialize 1bnbFWhvnYgdWBsmvRuiKiRzignrtSgqY59P69MydKndfekRujH7Z6r9E5xo85o2PxBFvghBX6Fb1yjxPxU7mbk |
| 4 verify market | VERIFY PASS, every line | full output in the scratch log |
| 5 server and keeper | health ok; the keeper settled 25 rounds | keeper log |
| 6 trades | PASS, but signed by test scripts, not a browser wallet | buy 0.05 SOL (2LS4dgyrUR98jdszgNNFJkfynxPTyz27jsQ2pSsQscc2WZCp1cTXiRYtsPDf5JZh1KxwRHbSPy6tvTnYxGa9mS2H); sell (66agD9LvLVEgYAYDL27Vn6syz4kJb77Qn83dAE2eMTUzaupYqQMkaXLpm3SijEqLuvLZurwa28pd5PEQE5icWFKj); qualifying 0.05 buy (439UQPb1icCHs1s8Z5EZ6ytJLKhWgQQtJivtXsxsRtNHD8kWTGHq7Nj81JbvU5pua3otASxzcNcThWXsxpV8JXTL); a 0.01 buy by a second wallet (5uRE6S2vPyv4GTNwtPJ6hsczdqTN3PUoG2oKAoQC22gsLdfL83vgt8vVUbfXUrC7xZvAtYF4sWBJDrTCAdJ2RpLs) that left the leader unchanged |
| 7 round won and paid | PASS, exact | round 59718480 paid 0.00012 SOL, which is 80% of the 0.00015 SOL fee on the 0.05 SOL buy (keeper signature 52reVwPjFNqvbzAyDqzjxoQgTRbVhiGpPFR8EgZwvbHWoCRrrUuH69uaVyAEtAN8x7iigUX9FCi85dbfZxbTDoPR). Round 59718485 paid 0.000198731 SOL |
| 8 buyback | PASS, burned 354,662,015 base units (at or above the floor). Submitted through the public RPC: no private channel was available | signature hi8jHpp9Xg7Q5ZoE5XsLoarBUVaAwyatFZoP3uXN9ur2PEHWmw3ooNGcCFxH1b1qEYX94x3142ABctX9fhezjwq |
| 9 verify again | VERIFY PASS. Circulating supply 4,516,304.745519 tokens. Vault solvent, zero surplus | verification log |
| 10 drills 1 and 4 | PASS (see below) | |
| 11 hand-over and upgrade | PASS with a stand-in key, not a multisig. Hand-over signed by the deployer; the new authority wrote a buffer and upgraded the program; verify-market passed with the stand-in named as the authority | hand-over log in the scratch directory; upgrade signature 5LNebfUEegci3DWiP1sHRMS7GmwsfVCFm8i1nsXXC66HfDAxRon8rUmsPVjsCaPX1SZpAQyFTtV3AT34fRTteizW |
| 12 second program, finalize | PASS. Second program AMUif... was not used; program H2zp4jaciUE2hwrutHUZWqGGEBWnMZsjYy4uNG5xKbG3 was deployed, its market created and verified, and set to final. verify-market --require-final passes, and an authority change is refused with "Account is immutable" | |

## Soak (two hours, 14:35 to 16:36 UTC, through the Alchemy endpoint)

- Server and keeper ran for the full window. Health was green throughout, except for one 503 that was part of drill 1.
- The keeper settled 265 rounds with no failure streak. Most rounds rolled over with no buyer, which is expected for a test market.
- 33 test trades were attempted: 31 confirmed and 2 failed. Both failures were "failed to get recent blockhash" RPC errors in one window at 14:56. The next trades succeeded.
- One keeper log line counted as a failure at 15:06: "Round is still active" at a round boundary, retried and settled at 15:07. A real alert should key off a failure streak, not single refusals at a boundary.

## Drills

1. **Keeper stopped for about three minutes.** Health went to 503 and named the keeper: "expired and unsettled for 196 seconds (limit 120). Check the keeper." After the keeper restarted, health returned to 200 and the keeper settled. PASS.
2. **Keeper cut off from the RPC.** PASS. A local TLS relay carried the keeper's RPC traffic; killing it cut the keeper off. The keeper's first failed settlement was at 16:46:02 and it exited with code 2 at 16:47:30, after its failure window. A supervisor restarted it every 10 seconds, and each restart exited with code 1 at startup while the relay was down. Server health (direct to the RPC) went to 503 at 16:48:03 with "The round has been expired and unsettled for 122 seconds (limit 120). Check the keeper." Restoring the relay brought the keeper back at 16:48:16, and health returned to 200 at 16:48:23. The relay used a self-signed certificate for this test only.
3. **Server moved to a spare RPC.** PASS. The server started on the public devnet RPC (https://api.devnet.solana.com); its genesis check passed and health returned ok. It then went back to Alchemy and was healthy again.
4. Buyback signed with a trader key: PASS. It refused: "not the on-chain buyback authority", and sent nothing.
5. Keeper balance low: PASS. With 0.004995 SOL the keeper logged "keeper balance is 0.004995 SOL, below 0.01 SOL. Fund it before the next round ends." Its balance was then restored, and it settled a round right after.

## Not done, or not met

- The soak and drills ran on a public endpoint and a relay in this environment. A production run needs the real provider and your own monitoring.

- **Real wallets.** Every trade was signed by a script that builds the same instructions the page builds. No browser wallet extension was used. Phantom, Solflare, and Backpack remain untested.
- **Private buyback submission.** Not available on devnet. The tool warned, as designed.
- **A real multisig.** Step 11 used a stand-in keypair as the new authority. A Squads or other multisig needs its own run.

## Monitor check

`scripts/launch/monitor.mjs` passed on devnet with all nine checks green (exit 0). With a wrong expected upgrade authority it failed with `FAIL upgrade-authority` and exit 1, which is the behaviour an alert needs.

## Findings from the run

- **The public devnet RPC rate-limited everything.** Market creation, the buyback, and the verifier each hit HTTP 429. Each script stopped with a clear error. The mint-setup transaction and the initialize transaction had already landed. The retries resumed correctly and nothing was sent twice. A paid provider is required for a real launch. The runbook already says so.
- **`create-market` resume leaves two signatures null in `market.json`** (`setupSignature`, `initializeSignature`). They were recovered from the logs for this record. The tool now records each signature as it lands, so a later failure cannot lose one.
- **The public server and keeper ran without problems** once the RPC limits were cleared. The health check named the keeper correctly.
- **The keeper's first run settled 25 rounds**, most of them rolled over, with no winner. The keeper's own fee cost is about 0.00005 SOL per settlement.
