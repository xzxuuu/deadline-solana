// A wallet-signed trade in a real browser, end to end: connect, buy, a rejected signature, a retry, and a 50% sell. The
// browser is a Chromium-based app started with a throwaway profile. A test wallet is injected into the page, and it signs
// in the page with a key this test generates. The page never sends the transaction; this test submits the signed bytes to
// the validator, then checks the result on chain. Local only: the app and the RPC must answer on localhost.
// Needs: CHROME_PATH (a Chromium browser), the public server (APP_URL, default http://127.0.0.1:4417), and a validator with
// the market deployed (SOLANA_RPC_URL, default http://127.0.0.1:18899). Optional: BROWSER_DEBUG_PORT (default 9333).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';

const APP_URL = process.env.APP_URL || 'http://127.0.0.1:4417/';
const RPC_URL = process.env.SOLANA_RPC_URL || 'http://127.0.0.1:18899';
const DEBUG_PORT = Number(process.env.BROWSER_DEBUG_PORT || 9333);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

if (!process.env.CHROME_PATH) { console.error('Set CHROME_PATH to a Chromium-based browser, for example the path to its executable.'); process.exit(2); }
for (const value of [APP_URL, RPC_URL]) if (!LOCAL_HOSTS.has(new URL(value).hostname)) { console.error(`${value} is not local. This test only runs against localhost.`); process.exit(2); }

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-browser-'));
const browser = spawn(process.env.CHROME_PATH, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${DEBUG_PORT}`, '--remote-allow-origins=*', 'about:blank'], { stdio: 'ignore' });
let socket = null;
try {
  const conn = new Connection(RPC_URL, 'confirmed');
  const wallet = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(wallet.publicKey, 5 * LAMPORTS_PER_SOL), 'confirmed');
  const market = await (await fetch(new URL('/api/market', APP_URL))).json();
  const mint = new PublicKey(market.mint);
  log('test wallet', wallet.publicKey.toBase58(), 'funded; market mint', market.mint);

  // The injected wallet implements the Wallet Standard features the page uses. Its key never leaves the page.
  const walletSource = `(() => {
    const SECRET = ${JSON.stringify(Array.from(wallet.secretKey))};
    const address = ${JSON.stringify(wallet.publicKey.toBase58())};
    window.__testSent = []; window.__testRejectNext = false; window.__testRejections = 0;
    const account = { address, chains: ['solana:localnet'], features: ['solana:signAndSendTransaction'] };
    const listeners = new Set();
    const testWallet = {
      version: '1.0.0', name: 'Test Wallet', chains: ['solana:localnet'], accounts: [],
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => { testWallet.accounts = [account]; return { accounts: [account] }; } },
        'standard:disconnect': { version: '1.0.0', disconnect: async () => { testWallet.accounts = []; } },
        'standard:events': { version: '1.0.0', on: (event, listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
        'solana:signAndSendTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy'], signAndSendTransaction: async ({ transaction }) => {
          if (window.__testRejectNext) { window.__testRejectNext = false; window.__testRejections++; const error = new Error('User rejected the request.'); error.code = 4001; throw error; }
          const tx = solanaWeb3.Transaction.from(transaction);
          tx.partialSign(solanaWeb3.Keypair.fromSecretKey(Uint8Array.from(SECRET)));
          const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
          let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
          window.__testSent.push(btoa(binary));
          return [{ signature: tx.signature }];
        } },
      },
    };
    window.addEventListener('wallet-standard:app-ready', event => event.detail.register(testWallet));
  })();`;

  // The browser opens its debugging port a moment after it starts.
  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) { try { ready = (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).ok; } catch { await sleep(250); } }
  assert.ok(ready, 'the browser did not open its debugging port');
  const created = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
  for (let i = 0; i < 40 && !socket; i += 1) {
    try { socket = new WebSocket(created.webSocketDebuggerUrl); await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; }); }
    catch { socket = null; await sleep(250); }
  }
  assert.ok(socket, 'the browser did not open its debugging socket');
  let nextId = 0; const pending = new Map();
  socket.onmessage = event => { const message = JSON.parse(event.data); if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); } };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, message => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result))); socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
  const pageText = id => evaluate(`document.getElementById('${id}')?.textContent || ''`);
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: walletSource });
  const loaded = new Promise(resolve => { const handler = event => { if (JSON.parse(event.data).method === 'Page.loadEventFired') { socket.removeEventListener('message', handler); resolve(); } }; socket.addEventListener('message', handler); });
  await send('Page.navigate', { url: APP_URL });
  await loaded;
  await sleep(2500);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  // Connect through the page's own wallet picker.
  await evaluate(`document.getElementById('connect-wallet').click()`);
  await sleep(400);
  const picked = await evaluate(`(() => { const option = [...document.querySelectorAll('#wallet-picker button.wallet-option')].find(button => button.textContent.includes('Test Wallet')); if (option) option.click(); return !!option; })()`);
  assert.ok(picked, 'the test wallet appears in the wallet picker');
  for (let i = 0; i < 40 && !(await pageText('wallet-address-text')); i += 1) await sleep(250);
  assert.ok(await pageText('wallet-address-text'), 'the page shows the connected address');
  await sleep(1000);

  // Submits the form once. The page hands the transaction to the wallet, and this test returns the signed bytes to the chain.
  const submit = async () => {
    const before = await evaluate(`window.__testSent.length`);
    await evaluate(`document.getElementById('submit-trade').click()`);
    for (let i = 0; i < 150; i += 1) {
      await sleep(200);
      const sent = await evaluate(`window.__testSent.slice(${before})`);
      if (sent.length) return Buffer.from(sent[0], 'base64');
    }
    return null;
  };
  const confirmOnChain = async signed => {
    const signature = await conn.sendRawTransaction(signed, { skipPreflight: false, preflightCommitment: 'confirmed' });
    await conn.confirmTransaction(signature, 'confirmed');
    for (let i = 0; i < 80; i += 1) { await sleep(500); const message = await pageText('trade-message'); if (/Confirmed|failed/i.test(message)) return { signature, message }; }
    return { signature, message: await pageText('trade-message') };
  };
  const holdings = async () => (await conn.getParsedTokenAccountsByOwner(wallet.publicKey, { mint })).value.reduce((sum, account) => sum + BigInt(account.account.data.parsed.info.tokenAmount.amount), 0n);

  // 1. A buy of 0.05 SOL confirms, makes the wallet the last buyer, and gives it tokens.
  await evaluate(`document.querySelector('#presets button[data-amount="0.05"]')?.click()`);
  await sleep(300);
  const buy = await submit();
  assert.ok(buy, 'the page handed the buy to the wallet');
  const bought = await confirmOnChain(buy);
  assert.match(bought.message, /Confirmed/, 'the page reports the buy as confirmed');
  assert.ok((await holdings()) > 0n, 'the wallet holds tokens after the buy');
  let leader = null;
  for (let i = 0; i < 20 && leader !== wallet.publicKey.toBase58(); i += 1) { await sleep(500); leader = (await (await fetch(new URL('/api/market', APP_URL))).json()).leader ?? null; }
  assert.equal(leader, wallet.publicKey.toBase58(), 'the buyer is the last buyer in the market API');
  log('buy confirmed', bought.signature.slice(0, 16) + '…', 'leader is the test wallet');

  // 2. A declined signature sends nothing, and the page says so.
  const sentBeforeReject = await evaluate(`window.__testSent.length`);
  await evaluate(`window.__testRejectNext = true`);
  await evaluate(`document.querySelector('#presets button[data-amount="0.05"]')?.click()`);
  await sleep(300);
  await evaluate(`document.getElementById('submit-trade').click()`);
  let alert = '';
  for (let i = 0; i < 60 && !alert; i += 1) { await sleep(250); alert = await pageText('trade-error'); }
  assert.match(alert, /declined the request in your wallet\. Nothing was sent/, 'the page explains the declined signature');
  await sleep(500);
  assert.equal(await evaluate(`window.__testSent.length`), sentBeforeReject, 'no transaction is handed over after a declined signature');
  log('declined signature reported:', alert);

  // 3. The form recovers: a retry sends and confirms, and the alert clears.
  await evaluate(`document.querySelector('#presets button[data-amount="0.05"]')?.click()`);
  await sleep(300);
  const retry = await submit();
  assert.ok(retry, 'the retry reached the wallet');
  const retried = await confirmOnChain(retry);
  assert.match(retried.message, /Confirmed/, 'the retry is confirmed');
  assert.equal(await pageText('trade-error'), '', 'the alert is cleared by the retry');
  log('retry confirmed', retried.signature.slice(0, 16) + '…');

  // 4. A 50% sell uses the balance after the retry, so it leaves half the holdings.
  const beforeSell = await holdings();
  await evaluate(`document.querySelector('[data-side="sell"]').click()`);
  await sleep(400);
  await evaluate(`document.querySelector('#presets button[data-percent="50"]')?.click()`);
  await sleep(300);
  const sell = await submit();
  assert.ok(sell, 'the sell reached the wallet');
  const sold = await confirmOnChain(sell);
  assert.match(sold.message, /Confirmed/, 'the sell is confirmed');
  const remaining = Number((await holdings()) * 1000n / beforeSell) / 10;
  assert.ok(remaining >= 49 && remaining <= 51, `a 50% sell should leave about half the holdings, left ${remaining}%`);
  log('50% sell confirmed; holdings left', remaining + '%');
  log('browser trade check passed');
} finally {
  try { socket?.close(); } catch { /* Already closed. */ }
  // Wait for the browser to exit before removing its profile, so the cleanup cannot race a write and hide the real failure.
  const exited = browser.exitCode !== null ? Promise.resolve() : new Promise(resolve => browser.once('exit', resolve));
  browser.kill();
  await Promise.race([exited, sleep(5000)]);
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
  catch (error) { console.warn('The browser profile could not be removed:', error.message); }
}
