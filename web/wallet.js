// DeadlineWallet: Wallet Standard discovery and a signing session, with no package and no key handling.
// It finds Solana wallets through the Wallet Standard registration events, connects one, and asks it to sign and send a
// transaction. The wallet holds the private key. This file never reads, stores, or asks for one.
(() => {
  'use strict';
  const root = typeof window !== 'undefined' ? window : globalThis;
  const CONNECT = 'standard:connect', DISCONNECT = 'standard:disconnect', EVENTS = 'standard:events', SEND = 'solana:signAndSendTransaction';
  const LOCALNET = 'solana:localnet';
  const SIGNATURE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
  const CHAIN_NAMES = { 'solana:mainnet': 'Solana mainnet', 'solana:devnet': 'Solana devnet', 'solana:testnet': 'Solana testnet', 'solana:localnet': 'the local test network' };
  const chainName = chain => CHAIN_NAMES[chain] ?? String(chain);

  const entries = [];
  const listeners = new Set();
  let nextId = 1;
  let chainId = null;
  let session = null;

  const emit = () => { for (const listener of [...listeners]) { try { listener(); } catch (error) { console.warn('Wallet listener:', error?.message ?? error); } } };
  const lib = () => root.DeadlineChain;
  // Every failure is an Error with a code: rejected, missing-feature, chain-mismatch, no-wallet, not-connected, stale, failed.
  function fail(code, message, cause) {
    const error = new Error(message, cause === undefined ? undefined : { cause });
    error.deadlineCode = code;
    const program = cause === undefined ? null : lib()?.programErrorCode?.(cause);
    if (program !== null && program !== undefined) error.programCode = program;
    return error;
  }
  // Turns whatever a wallet throws into one of the coded errors above, with a message a person can act on.
  function classify(error, context = 'request') {
    if (error?.deadlineCode) return error;
    const text = String(error?.message ?? error ?? '');
    const code = error?.code ?? error?.error?.code;
    if (code === 4001 || code === 'ACTION_REJECTED' || /user rejected|rejected the request|request rejected|user denied|denied the request|user declined|declined the request|user cancel|cancell?ed by (the )?user|user closed|closed the (popup|window)/i.test(text)) {
      return fail('rejected', context === 'connect' ? 'The connection request was declined in your wallet. Nothing happened.' : 'You declined the request in your wallet. Nothing was sent.', error);
    }
    if (/blockhash not found|block height exceeded|blockhash.*expired/i.test(text)) {
      return fail('stale', 'The approval took too long, and the transaction expired before it was sent. Nothing was sent. Try again.', error);
    }
    const program = lib()?.programErrorCode?.(error);
    const described = program !== null && program !== undefined ? lib().describeFailure(error) : null;
    let detail = text.split('\n')[0];
    if (detail.length > 160) detail = `${detail.slice(0, 157)}...`;
    return fail('failed', described ?? (detail ? `The wallet reported an error: ${detail}` : 'The wallet reported an error.'), error);
  }

  // ---- Wallet Standard registration ----------------------------------------------------------------------------------
  const isSolanaWallet = wallet => Array.isArray(wallet.chains) && wallet.chains.some(chain => typeof chain === 'string' && chain.startsWith('solana:'));
  function register(...wallets) {
    const added = [];
    for (const wallet of wallets) {
      if (!wallet || typeof wallet !== 'object' || typeof wallet.name !== 'string' || !wallet.name || !wallet.features || typeof wallet.features !== 'object') continue;
      if (entries.some(entry => entry.wallet === wallet)) continue;
      const entry = { id: `standard-${nextId++}`, kind: 'standard', wallet };
      entries.push(entry);
      added.push(entry);
    }
    if (added.length) emit();
    return function unregister() {
      let changed = false;
      for (const entry of added) {
        const index = entries.indexOf(entry);
        if (index >= 0) { entries.splice(index, 1); changed = true; }
        if (session?.entry === entry) { clearSession(); changed = true; }
      }
      if (changed) emit();
    };
  }
  const registry = Object.freeze({ register, get: () => entries.map(entry => entry.wallet), on: () => () => {} });
  // Wallets that load first dispatch the register event on their own. Wallets that load later wait for app-ready.
  try { root.addEventListener('wallet-standard:register-wallet', event => { if (typeof event.detail === 'function') event.detail(registry); }); } catch { /* No event support: no wallets. */ }
  try { root.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: registry })); } catch { /* Same. */ }

  // ---- what can be used ----------------------------------------------------------------------------------------------
  // null when the wallet can be used for the chain, otherwise the reason it cannot.
  function unusableReason(entry, chain) {
    const wallet = entry.wallet, features = wallet.features;
    if (!features[CONNECT] || typeof features[CONNECT].connect !== 'function') return 'it does not support connecting';
    if (!features[SEND] || typeof features[SEND].signAndSendTransaction !== 'function') return 'it cannot sign and send transactions';
    if (!Array.isArray(wallet.chains) || !wallet.chains.includes(chain)) return `it does not support ${chainName(chain)}`;
    // This page sends legacy transactions. A wallet that lists the versions it accepts, without legacy, cannot take them.
    const versions = features[SEND].supportedTransactionVersions;
    const listed = Array.isArray(versions) ? versions : versions instanceof Set ? [...versions] : null;
    if (listed && listed.length && !listed.includes('legacy')) return 'it does not accept legacy transactions';
    return null;
  }
  function legacyProviders() {
    if (chainId === LOCALNET) return [];
    const found = [];
    const phantom = root.phantom?.solana;
    if (phantom && phantom.isPhantom && typeof phantom.connect === 'function') found.push({ id: 'legacy-phantom', kind: 'legacy', name: 'Phantom', provider: phantom });
    const solflare = root.solflare;
    if (solflare && solflare.isSolflare && typeof solflare.connect === 'function') found.push({ id: 'legacy-solflare', kind: 'legacy', name: 'Solflare', provider: solflare });
    return found;
  }
  function usable() {
    const standard = entries.filter(entry => isSolanaWallet(entry.wallet) && chainId && unusableReason(entry, chainId) === null);
    return standard.length ? standard : legacyProviders();
  }
  const safeIcon = icon => (typeof icon === 'string' && /^data:image\/(svg\+xml|webp|png|gif);base64,[A-Za-z0-9+/=]+$/.test(icon) ? icon : null);
  // The wallets the page can offer for the current chain. Legacy providers appear only when no standard wallet qualifies,
  // and never on a local network, because they would send the transaction to their own cluster.
  function list() {
    return usable().map(entry => ({
      id: entry.id, kind: entry.kind, name: entry.kind === 'standard' ? entry.wallet.name : entry.name,
      icon: entry.kind === 'standard' ? safeIcon(entry.wallet.icon) : null,
      note: entry.kind === 'legacy' ? 'Browser extension. Check that it is set to the same network as this page.' : '',
    }));
  }
  // Solana wallets that were found but cannot be used for the current chain, with the reason. For a helpful message.
  function skipped() {
    if (!chainId) return [];
    return entries.filter(entry => isSolanaWallet(entry.wallet)).map(entry => ({ name: entry.wallet.name, reason: unusableReason(entry, chainId) })).filter(item => item.reason);
  }
  function setChain(chain) {
    if (chain === chainId) return;
    chainId = chain;
    if (session && session.kind === 'standard' && unusableReason(session.entry, chain) !== null) clearSession();
    if (session && session.kind === 'legacy' && chain === LOCALNET) clearSession();
    emit();
  }

  // ---- session -------------------------------------------------------------------------------------------------------
  function clearSession() {
    const old = session;
    session = null;
    try { old?.off?.(); } catch { /* A wallet that cannot unsubscribe is already gone. */ }
  }
  const publicAddress = value => {
    try { const text = typeof value === 'string' ? value : value?.toBase58?.() ?? value?.toString?.(); return text && new root.solanaWeb3.PublicKey(text).toBase58(); } catch { return null; }
  };
  function standardAccounts(raw, chain) {
    return (Array.isArray(raw) ? raw : []).filter(account => account && typeof account.address === 'string' && publicAddress(account.address) && (!Array.isArray(account.chains) || account.chains.includes(chain)));
  }
  function applyAccounts(active, accounts) {
    if (!accounts.length) { if (session === active) { clearSession(); emit(); } return; }
    active.accounts = accounts;
    active.account = accounts.find(account => account.address === active.address) ?? accounts[0];
    active.address = active.account.address;
    emit();
  }
  async function connectStandard(entry) {
    const wallet = entry.wallet;
    const result = await wallet.features[CONNECT].connect();
    const raw = result?.accounts?.length ? result.accounts : wallet.accounts;
    const accounts = standardAccounts(raw, chainId);
    if (!accounts.length) {
      try { await wallet.features[DISCONNECT]?.disconnect?.(); } catch { /* Best effort. */ }
      throw fail('chain-mismatch', Array.isArray(raw) && raw.length ? `${wallet.name} has no account for ${chainName(chainId)}. Switch the wallet to that network, or choose another wallet.` : `${wallet.name} did not share an account.`);
    }
    const active = { kind: 'standard', entry, id: entry.id, name: wallet.name, icon: safeIcon(wallet.icon), wallet, accounts, account: accounts[0], address: accounts[0].address, off: null };
    const events = wallet.features[EVENTS];
    if (events && typeof events.on === 'function') {
      active.off = events.on('change', props => {
        if (session !== active || !props) return;
        if (props.accounts) applyAccounts(active, standardAccounts(props.accounts, chainId));
        else if (props.chains && chainId && !props.chains.includes(chainId)) { clearSession(); emit(); }
      });
    }
    return active;
  }
  async function connectLegacy(entry) {
    const provider = entry.provider;
    const response = await provider.connect();
    const address = publicAddress(response?.publicKey ?? provider.publicKey);
    if (!address) throw fail('failed', `${entry.name} did not share an account.`);
    const active = { kind: 'legacy', entry, id: entry.id, name: entry.name, icon: null, provider, accounts: [{ address }], account: { address }, address, off: null };
    if (typeof provider.on === 'function') {
      const onDisconnect = () => { if (session === active) { clearSession(); emit(); } };
      const onAccount = key => { const next = publicAddress(key); if (session !== active) return; if (!next) onDisconnect(); else { active.address = next; active.account = { address: next }; active.accounts = [active.account]; emit(); } };
      provider.on('disconnect', onDisconnect);
      provider.on('accountChanged', onAccount);
      active.off = () => { try { provider.removeListener?.('disconnect', onDisconnect); provider.removeListener?.('accountChanged', onAccount); } catch { /* Ignore. */ } };
    }
    return active;
  }
  async function connect(id) {
    if (!chainId) throw fail('no-chain', 'The market has not loaded yet. Try again in a moment.');
    const entry = usable().find(item => item.id === id) ?? usable().find(item => item.name === id);
    if (!entry) throw fail('no-wallet', 'That wallet is not available any more. Choose another wallet, or reload the page.');
    if (session) await disconnect();
    let active;
    try { active = entry.kind === 'standard' ? await connectStandard(entry) : await connectLegacy(entry); } catch (error) { throw classify(error, 'connect'); }
    session = active;
    emit();
    return current();
  }
  async function disconnect() {
    const old = session;
    if (!old) return;
    clearSession();
    try {
      if (old.kind === 'standard') await old.wallet.features[DISCONNECT]?.disconnect?.();
      else await old.provider.disconnect?.();
    } catch { /* The page is disconnected either way. */ }
    emit();
  }
  const current = () => (session ? { id: session.id, name: session.name, icon: session.icon, kind: session.kind, address: session.address } : null);
  const accounts = () => (session ? session.accounts.map(account => account.address) : []);

  // ---- signing -------------------------------------------------------------------------------------------------------
  function signatureText(value) {
    if (typeof value === 'string') return SIGNATURE_PATTERN.test(value) ? value : null;
    if (value && ArrayBuffer.isView(value) && value.byteLength === 64) return lib().base58Encode(value);
    return null;
  }
  // Signs and sends transaction bytes through the connected wallet. Resolves with the base58 signature. The wallet submits
  // the transaction, so this page never holds a signed copy. Calling it twice sends two transactions: callers guard that.
  async function signAndSend(transaction, chain) {
    if (!session) throw fail('not-connected', 'Connect a wallet first.');
    if (!chainId || chain !== chainId) throw fail('chain-mismatch', `This request is for ${chainName(chain)}, but this page is on ${chainName(chainId)}.`);
    if (!lib()) throw fail('failed', 'The page library did not load. Reload the page.');
    if (!ArrayBuffer.isView(transaction) || !transaction.byteLength) throw fail('failed', 'There is no transaction to send.');
    const bytes = new Uint8Array(transaction.buffer, transaction.byteOffset, transaction.byteLength);
    const active = session;
    if (active.kind === 'standard') {
      const wallet = active.wallet;
      if (!Array.isArray(wallet.chains) || !wallet.chains.includes(chain) || (Array.isArray(active.account.chains) && !active.account.chains.includes(chain))) {
        throw fail('chain-mismatch', `${wallet.name} does not support ${chainName(chain)}. Switch the wallet to that network, or choose another wallet.`);
      }
      const feature = wallet.features[SEND];
      if (!feature || typeof feature.signAndSendTransaction !== 'function') throw fail('missing-feature', `${wallet.name} cannot sign and send transactions, so it cannot be used here. Choose another wallet.`);
      let outputs;
      try { outputs = await feature.signAndSendTransaction({ account: active.account, chain, transaction: bytes }); } catch (error) { throw classify(error); }
      const signature = signatureText(Array.isArray(outputs) ? outputs[0]?.signature : outputs?.signature);
      if (!signature) throw fail('failed', `${wallet.name} did not return a transaction signature. Check your wallet before trying again.`);
      return signature;
    }
    // The older Phantom and Solflare browser providers take a Transaction object.
    const provider = active.provider;
    if (typeof provider.signAndSendTransaction !== 'function') throw fail('missing-feature', `${active.name} cannot sign and send transactions, so it cannot be used here. Choose another wallet.`);
    let result;
    try { result = await provider.signAndSendTransaction(root.solanaWeb3.Transaction.from(bytes)); } catch (error) { throw classify(error); }
    const signature = signatureText(typeof result === 'string' ? result : result?.signature);
    if (!signature) throw fail('failed', `${active.name} did not return a transaction signature. Check your wallet before trying again.`);
    return signature;
  }

  root.DeadlineWallet = Object.freeze({
    setChain, getChain: () => chainId, list, skipped, connect, disconnect, accounts, current, signAndSend,
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    classify, chainName,
  });
})();
