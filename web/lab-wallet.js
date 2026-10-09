// Lab Wallet: a TEST ONLY Wallet Standard wallet for the local lab.
// The server serves this file in lab mode only. It makes a throwaway keypair in this browser, stores it in localStorage,
// signs with it, and submits through the relay of the lab server to the local validator. It supports only the local test
// network (solana:localnet). Never send real funds to this address, and never import a real key into it.
(() => {
  'use strict';
  const web3 = window.solanaWeb3, Chain = window.DeadlineChain;
  if (!web3 || !Chain) { console.error('The Lab Wallet needs the page libraries to load first.'); return; }
  const CHAIN = 'solana:localnet';
  const STORAGE_KEY = 'deadline-lab-wallet-test-only-v1';
  const MAX_AIRDROP_SOL = 10;
  const LAB_CHECK_MS = 10_000;

  const ICON = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="4" fill="#061009"/><rect x="3.5" y="3.5" width="25" height="25" rx="3" fill="none" stroke="#9dff83" stroke-width="2"/><text x="16" y="21.5" font-family="monospace" font-size="15" font-weight="700" text-anchor="middle" fill="#9dff83">T</text></svg>')}`;

  // A saved key is reused. Without storage, the key lives only until the page closes.
  function loadKeypair() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
      if (Array.isArray(saved) && saved.length === 64) return web3.Keypair.fromSecretKey(Uint8Array.from(saved));
    } catch { /* A missing or damaged key is replaced below. */ }
    const created = web3.Keypair.generate();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(created.secretKey))); } catch { /* Keep it in memory. */ }
    return created;
  }
  const keypair = loadKeypair();
  const address = keypair.publicKey.toBase58();

  const toBase64 = bytes => { let binary = ''; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(binary); };
  async function request(path, options) {
    let response;
    try { response = await fetch(path, { cache: 'no-store', ...options }); } catch { throw new Error('Could not reach the lab server.'); }
    let body = null;
    try { body = await response.json(); } catch { /* A non-JSON body leaves the status message. */ }
    if (!response.ok) {
      const failure = new Error(typeof body?.error === 'string' && body.error ? body.error : `The lab server refused the request (${response.status}).`);
      // The relay sends the program logs of a refused trade, which carry the program error code the page explains.
      if (Array.isArray(body?.logs)) failure.logs = body.logs;
      throw failure;
    }
    return body;
  }
  const post = (path, value) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

  // Every use first confirms that the server is a lab build on the local test network. A page on devnet or mainnet cannot
  // use this wallet, even if the script were somehow loaded there.
  let labCheck = { at: 0, ok: false };
  async function assertLab() {
    if (labCheck.ok && Date.now() - labCheck.at < LAB_CHECK_MS) return;
    const market = await request('/api/market');
    if (market?.mode !== 'lab' || market?.network !== 'localnet' || market?.chain !== CHAIN) throw new Error('The Lab Wallet works only on a lab server on the local test network.');
    labCheck = { at: Date.now(), ok: true };
  }

  const account = Object.freeze({
    address, publicKey: keypair.publicKey.toBytes(), chains: [CHAIN], features: ['solana:signAndSendTransaction'],
    label: 'Lab Wallet (test only)', icon: ICON,
  });
  let connected = false;
  const changeListeners = new Set();
  const emit = props => { for (const listener of [...changeListeners]) { try { listener(props); } catch { /* A broken listener must not break the wallet. */ } } };

  async function signAndSendOne(input) {
    if (!input || input.chain !== CHAIN) throw new Error('The Lab Wallet works only on the local test network.');
    if (!connected || !input.account || input.account.address !== address) throw new Error('The Lab Wallet is not connected.');
    await assertLab();
    const bytes = input.transaction;
    if (!ArrayBuffer.isView(bytes) || !bytes.byteLength) throw new Error('There is no transaction to sign.');
    const transaction = web3.VersionedTransaction.deserialize(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (!transaction.message.staticAccountKeys[0].equals(keypair.publicKey)) throw new Error('This transaction is not paid by the Lab Wallet, so it was not signed.');
    transaction.sign([keypair]);
    const signed = transaction.serialize();
    const expected = Chain.base58Encode(transaction.signatures[0]);
    const result = await post('/api/lab/relay', { transaction: toBase64(signed) });
    if (typeof result?.signature !== 'string' || result.signature !== expected) throw new Error('The lab server returned a different signature than the one signed. Check the activity before trying again.');
    return { signature: Chain.base58Decode(expected) };
  }

  const wallet = {
    version: '1.0.0', name: 'Lab Wallet', icon: ICON, chains: [CHAIN],
    get accounts() { return connected ? [account] : []; },
    features: {
      'standard:connect': { version: '1.0.0', async connect() { connected = true; emit({ accounts: wallet.accounts }); return { accounts: wallet.accounts }; } },
      'standard:disconnect': { version: '1.0.0', async disconnect() { connected = false; emit({ accounts: [] }); } },
      'standard:events': { version: '1.0.0', on(event, listener) { if (event !== 'change') return () => {}; changeListeners.add(listener); return () => changeListeners.delete(listener); } },
      'solana:signAndSendTransaction': {
        version: '1.0.0', supportedTransactionVersions: ['legacy', 0],
        async signAndSendTransaction(...inputs) { const outputs = []; for (const input of inputs) outputs.push(await signAndSendOne(input)); return outputs; },
      },
    },
  };

  // Test SOL from the lab faucet, at most 10 SOL a request.
  async function airdrop(solAmount = 5) {
    const sol = Number(solAmount);
    if (!Number.isFinite(sol) || sol <= 0 || sol > MAX_AIRDROP_SOL) throw new Error(`Ask for more than 0 and at most ${MAX_AIRDROP_SOL} test SOL.`);
    await assertLab();
    return post('/api/lab/airdrop', { address, sol });
  }

  window.DeadlineLabWallet = Object.freeze({ name: 'Lab Wallet', testOnly: true, address, airdrop, isLabAddress: value => value === address });

  // The Wallet Standard handshake works in either load order: register now if the page is listening, and again if it announces later.
  const announce = ({ register }) => register(wallet);
  try { window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: announce })); } catch { /* No event support. */ }
  try { window.addEventListener('wallet-standard:app-ready', event => announce(event.detail)); } catch { /* Same. */ }
})();
