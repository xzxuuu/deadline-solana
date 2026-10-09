const $ = id => document.getElementById(id);
const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = text => text ? `${text.slice(0, 4)}…${text.slice(-4)}` : '—';
const sol = (value, digits = 6) => Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: digits });
const token = value => Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
const age = timestamp => { const seconds = Math.max(0, Math.floor((Date.now() + offset - timestamp) / 1000)); return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h`; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const colors = ['#33ff88', '#9df7bc', '#52bd87', '#b8dd9c', '#67977a', '#d3ffe1'];
// The wallet libraries load before this file. If either is missing, trading stays closed and the rest of the page still works.
const Chain = window.DeadlineChain, Wallet = window.DeadlineWallet;
let S, offset = 0, side = 'buy', submitting = false, showAll = false, disconnected = false;
let chart, areaSeries, candleSeries, volumeSeries, chartMode = 'area', chartKey = '', initialChart = true;
let toastTimer, lastPaidSignature, selectedWallet = 0;
let tradeKey = '', winnerKey = '', dotsKey = '', terminalKey = '', configKey = '', warningsKey = '', walletOptionsKey = '', leaderKey = '';
let buybackBusy = false, appliedFetchedAt = 0, failedState = false;
// The attempt whose outcome is unknown: no response, or a server error. A retry of the same form values reuses its request id
// and exact body. Any edit to the form, a definite answer from the server, or a confirmed trade ends the attempt.
let pendingAttempt = null;
// The server matches a request id to its earlier result for 10 minutes.
const REQUEST_WINDOW_MS = 10 * 60 * 1000;

// ---- market, mode, and network --------------------------------------------------------------------------------------
// M is the parsed /api/market response: what the browser trades against. It is null until a valid market has loaded.
let M = null, marketAt = 0, marketSeq = 0, appliedMarketSeq = 0, marketBackoffUntil = 0, marketProblem = null, marketPolling = false;
// The signer is "browser" (the user wallet) or the index of a server test wallet (lab mode only).
let signer = 'browser', labDefaulted = false, labScript = null;
let tradeView = { ok: false, blockers: [], warnings: [] }, phase = null;
const emptyBalance = () => ({ address: null, lamports: null, tokens: null, ataExists: null, at: 0 });
let walletBalance = emptyBalance(), connecting = false, airdropBusy = false;
const NETWORK_LABELS = { localnet: 'LOCAL TEST NETWORK', devnet: 'SOLANA DEVNET', 'mainnet-beta': 'SOLANA MAINNET' };
const NETWORK_PHRASES = { localnet: 'the local test network', devnet: 'Solana devnet', 'mainnet-beta': 'Solana mainnet' };
const FOOTER_NOTES = { localnet: 'LOCAL TEST NETWORK / TEST FUNDS ONLY', devnet: 'SOLANA DEVNET / TEST FUNDS ONLY', 'mainnet-beta': 'SOLANA MAINNET / REAL FUNDS' };
const networkLabel = () => NETWORK_LABELS[M?.network] ?? null;
const networkPhrase = () => NETWORK_PHRASES[M?.network] ?? 'Solana';
const explorer = (kind, value) => (Chain && M ? Chain.explorerLink(M, kind, value) : null);
const knownMode = value => (value === 'lab' || value === 'public' ? value : null);
// The trade controls open only when the state and the market both report the same known mode. Anything else keeps them closed.
const currentMode = () => { const fromState = knownMode(S?.mode), fromMarket = knownMode(M?.mode); return fromState && fromState === fromMarket ? fromState : null; };
// Lab controls (server wallets, buyback, demo) need an explicit lab mode from both sources.
const labMode = () => currentMode() === 'lab';
const tradeAvailable = () => !!currentMode() && !!Chain && !!Wallet;
function setText(id, text) { const el = $(id); if (el.textContent !== text) el.textContent = text; }
function setHidden(id, hidden) { const el = $(id); if (el.hidden !== hidden) el.hidden = hidden; }

// Error text is plain text. Callers display it with textContent, so it is escaped without pre-escaping here.
const requestTimeout = () => (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(10000) : undefined);
async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, { cache: 'no-store', signal: requestTimeout(), ...options });
  } catch {
    // A dropped connection or timeout can happen after the server accepted the request.
    const failure = new Error('Could not reach the server.');
    failure.network = true;
    throw failure;
  }
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try { const data = await response.json(); if (typeof data?.error === 'string' && data.error) message = data.error; } catch { /* Keep the status message for a non-JSON body. */ }
    const failure = new Error(message);
    failure.status = response.status;
    const wait = Number(response.headers?.get?.('retry-after'));
    if (wait > 0) failure.retryAfterMs = Math.min(60000, wait * 1000);
    throw failure;
  }
  try { return await response.json(); } catch {
    // The server may already have acted on the request, so the outcome is unknown.
    const failure = new Error('The server sent an unreadable response.');
    failure.unreadable = true;
    throw failure;
  }
}
// The only POST helper. It refuses outside lab mode, so no code path can send a write from the public build.
const post = (path, value) => {
  if (!labMode()) return Promise.reject(new Error(S ? 'This is the public build. This page sends nothing to the server.' : 'The server has not responded yet.'));
  return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
};
function newRequestId() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  if (cryptoApi?.getRandomValues) cryptoApi.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
// Any edit to the trade form ends a pending attempt, so the next submission sends a new request id.
const editTrade = () => { pendingAttempt = null; };
// Digit grouping is the only change to an exact decimal string, so the shown amount is the exact one.
const exactAmount = text => { const [whole, fraction = ''] = text.split('.'); const digits = fraction.replace(/0+$/, ''); return `${Number(whole).toLocaleString('en-US')}${digits ? `.${digits}` : ''}`; };
const fmtSol = lamports => exactAmount(Chain.formatUnits(lamports, 9));
const fmtToken = units => exactAmount(Chain.formatUnits(units, 6));
// The element stays in the DOM, so each new message is announced. Empty text hides it through CSS.
function toast(message) { $('toast').textContent = message; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 4500); }
function walletFor(address) { return S?.wallets?.find(w => w.address === address); }
function addressHash(address) { let h = 0; for (const c of String(address)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }
function walletColor(address) { return colors[walletFor(address)?.index ?? addressHash(address) % colors.length]; }
function receiptButton(signature, label = 'view tx') { return signature ? `<button class="receipt-button" data-receipt="${esc(signature)}">${esc(label)}</button>` : '<span class="subtle">—</span>'; }
function walletHTML(address, name) { return `<span class="wallet-name"><i class="wallet-dot" style="background:${esc(walletColor(address))}"></i><span title="${esc(address)}">${esc(name || walletFor(address)?.name || short(address))}</span></span>`; }
const myAddress = () => (signer === 'browser' ? Wallet?.current()?.address ?? null : S?.wallets?.[selectedWallet]?.address ?? null);

function renderClock() {
  if (!S) return;
  if (disconnected) { $('round-state').textContent = 'Disconnected'; return; }
  const now = Date.now() + offset;
  const left = Math.max(0, S.endsAt - now);
  const text = `0:${String(Math.ceil(left / 1000)).padStart(2, '0')}`;
  $('countdown').textContent = text;
  $('closing-countdown').textContent = text;
  const progress = Math.max(0, Math.min(1, (now - S.roundStart) / S.roundMs));
  $('ring-progress').style.strokeDashoffset = String(100 * (1 - progress));
  $('timeline-progress').style.width = `${progress * 100}%`;
  $('ring').classList.toggle('hot', left <= 5000 && left > 0);
  const status = S.error ? 'Chain unavailable' : S.closing || left === 0 ? 'Settling round' : 'Round open';
  $('round-state').textContent = status;
  $('round-state').classList.toggle('error', !!S.error);
  document.querySelectorAll('[data-age]').forEach(el => el.textContent = age(Number(el.dataset.age)));
}

// ---- mode gate ------------------------------------------------------------------------------------------------------
function modeStatusText() {
  if (!Chain || !Wallet) return 'Trade controls are unavailable because the wallet library did not load. Reload the page.';
  if (marketProblem) return `Trade controls are unavailable. ${marketProblem}`;
  if (S && M && knownMode(S.mode) !== knownMode(M.mode)) return 'Trade controls are hidden because the server reported two different modes.';
  if (S && !knownMode(S.mode)) return 'Trade controls are hidden because the server did not report its mode.';
  if (failedState) return 'Trade controls are unavailable until the server responds.';
  return 'Checking the server before showing trade controls.';
}
// The trade form is hidden in the HTML. It opens only when the mode is known and the market loaded, so any failure leaves it closed.
// Public: the form is open with the browser wallet as the only signer. Lab adds the server test wallets, buyback, and demo traders.
function applyMode() {
  const mode = currentMode(), open = tradeAvailable(), lab = mode === 'lab';
  setHidden('mode-status', open);
  if (!open) setText('mode-status', modeStatusText());
  setHidden('trade-form', !open);
  setHidden('trade-chip', !open);
  setHidden('signer-field', !(open && lab));
  setHidden('buyback', !lab);
  setHidden('buyback-message', !lab);
  setHidden('demo-control', !lab);
  setHidden('lab-note', !lab);
  if (!lab && signer !== 'browser') { signer = 'browser'; editTrade(); }
  // The first time lab mode is known, the lab starts on the first server test wallet, as before. The user can switch.
  // The select is synced here too, because the poll that normally does it can be paused in a background tab.
  if (lab && !labDefaulted) { labDefaulted = true; signer = 0; selectedWallet = 0; $('wallet').value = String(signer); }
  if (!lab) $('wallet').value = String(signer);
  if (lab) loadLabWallet();
  setHidden('wallet-notice', !(open && signer === 'browser'));
  // The Lab Wallet keeps its throwaway test key in this browser, so the notice for real wallets would be untrue for it.
  setText('wallet-notice-text', isLabWallet(Wallet?.current() ?? null) ? 'This is the Lab Wallet. Its test-only key is kept in this browser, so never send real funds to it. Nothing is sent until you press the button.' : WALLET_NOTICE);
  refreshIdleMessage();
  applyNetwork();
}
const WALLET_NOTICE = 'This page never sees your keys, and nothing is sent until you approve it in your wallet.';
// The status line under the button says what to do next, until a trade writes its own message over it.
const IDLE_MESSAGES = new Set(['Connecting to the network…', 'Ready. Connect a wallet to trade.', 'Ready. Local test funds only.', 'Ready. Check the quote, then press the button to approve it in your wallet.']);
function idleMessage() {
  if (signer !== 'browser') return 'Ready. Local test funds only.';
  return Wallet?.current() ? 'Ready. Check the quote, then press the button to approve it in your wallet.' : 'Ready. Connect a wallet to trade.';
}
function refreshIdleMessage() {
  const el = $('trade-message');
  if (!tradeAvailable() || submitting || !IDLE_MESSAGES.has(el.textContent)) return;
  setText('trade-message', idleMessage());
}
function applyNetwork() {
  const label = networkLabel();
  setText('network-mode', label ?? 'NETWORK');
  setText('trade-chip', label ?? '—');
  setText('footer-note', M ? FOOTER_NOTES[M.network] : 'CONNECTING TO THE NETWORK');
  setText('receipt-eyebrow', label ? `${label} RECEIPT` : 'TRANSACTION RECEIPT');
  // The state is polled every second, but the network is known only once the market loads, so the text that names it follows both.
  if (S && !disconnected) { setText('network-state', S.error ? `${networkPhrase()} unavailable` : `live on ${networkPhrase()}`); renderTerminal(); renderLeader(); }
  for (const [id, value] of [['explorer-mint', M?.mint], ['explorer-program', M?.programId], ['explorer-vault', M?.stateAddress]]) {
    const href = value ? explorer('address', value) : null;
    setHidden(id, !href);
    if (href && $(id).getAttribute('href') !== href) $(id).setAttribute('href', href);
  }
}
// The Lab Wallet script is served in lab mode only, and it is requested only after the server reports lab mode.
function loadLabWallet() {
  if (labScript || !labMode()) return;
  labScript = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/lab-wallet.js';
    script.addEventListener('load', resolve);
    script.addEventListener('error', () => reject(new Error('The Lab Wallet script could not be loaded.')));
    document.head.appendChild(script);
  }).catch(error => { setText('wallet-message', error.message); toast(error.message); });
}

function renderLeader() {
  if (!S) return;
  if (S.leader) {
    const leader = S.leader;
    const name = leader.name && leader.name !== leader.user ? leader.name : '';
    const link = explorer('address', leader.user);
    const anchor = link ? `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer" title="${esc(leader.user)}">${esc(short(leader.user))}</a>` : `<a href="#trade" title="${esc(leader.user)}">${esc(short(leader.user))}</a>`;
    const html = `<div class="avatar" style="background:${esc(walletColor(leader.user))}">${esc((name || 'W').split(' ').at(-1).slice(0, 1))}</div><div>${anchor}<p>${name ? esc(name) : ''}${leader.sol != null ? `${name ? ' · ' : ''}<b>${sol(leader.sol)} SOL</b>` : ''}${leader.timestamp ? `${name || leader.sol != null ? ' · ' : ''}<span data-age="${esc(leader.timestamp)}">${age(leader.timestamp)}</span> ago` : ''}</p></div>`;
    if (html !== leaderKey) { leaderKey = html; $('leader').innerHTML = html; }
    setText('leader-note', myAddress() && leader.user === myAddress() ? 'You hold the spot. A newer qualifying buy can take it.' : 'A newer qualifying buy takes the spot.');
  } else {
    leaderKey = '';
    $('leader').innerHTML = '<div class="avatar empty">?</div><div><b>Nobody yet.</b><p>One qualifying buy takes the spot.</p></div>';
    setText('leader-note', '');
  }
}
function render(state) {
  // Polls and trade results can finish out of order. Never replace newer state with older state.
  const fetchedAt = Number(state.fetchedAt) || 0;
  if (fetchedAt < appliedFetchedAt) return;
  appliedFetchedAt = fetchedAt;
  // The public build has no server test wallets, so a missing list is an empty one.
  if (!Array.isArray(state.wallets)) state.wallets = [];
  S = state;
  disconnected = false;
  failedState = false;
  applyMode();
  const elapsedSinceFetched = Math.max(0, Date.now() - state.fetchedAt);
  offset = state.now + elapsedSinceFetched - Date.now();
  $('network-signal').classList.toggle('connected', !state.error);
  $('mint-short').textContent = short(state.mint);
  $('program-short').textContent = short(state.programId);
  $('treasury-short').textContent = short(state.stateAddress);
  $('round-number').textContent = `#${state.displayRound.toLocaleString()}`;
  $('prize').textContent = sol(state.pot);
  $('round-buys').textContent = state.roundStats.buys;
  $('round-volume').textContent = `${sol(state.roundStats.vol, 3)} SOL`;
  $('total-paid').textContent = sol(state.stats.paid);
  $('rounds-paid').textContent = state.stats.roundsPaid;
  $('biggest-win').textContent = sol(state.stats.biggest);
  $('market-cap').textContent = sol(state.mc, 2);
  $('reserve-sol').textContent = `${sol(state.reserve)} SOL`;
  $('burned-tokens').textContent = `${token(state.burned)} DLINE`;
  $('curve-liquidity').textContent = `${sol(state.realSol, 4)} SOL`;
  $('chart-price').textContent = `${sol(state.price, 10)} SOL / DLINE`;
  syncBuyback();
  $('autoplay').checked = state.demo;
  renderLeader();
  // The signer list is the browser wallet, then any server test wallets (lab mode reports them; the public build reports none).
  const optionsKey = state.wallets.map(w => `${w.index}:${w.address}`).join(',');
  if (optionsKey !== walletOptionsKey) {
    walletOptionsKey = optionsKey;
    $('wallet').innerHTML = `<option value="browser">Browser wallet</option>${state.wallets.map(w => `<option value="${esc(w.index)}">${esc(w.name)} · ${esc(short(w.address))}${w.index >= 4 ? ' (excluded from prizes)' : ''}</option>`).join('')}`;
  }
  $('wallet').value = String(signer);
  renderTrades(); renderWinners(); renderDots(); renderTerminal(); renderClock();
  renderWallet(); renderTrade();
  const newestPaid = state.winners.find(w => w.status === 'paid');
  if (newestPaid && lastPaidSignature && lastPaidSignature !== newestPaid.signature) toast(`${newestPaid.name} won ${sol(newestPaid.reward)} SOL`);
  if (newestPaid) lastPaidSignature = newestPaid.signature;
}
const isLocalUrl = value => { try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname); } catch { return false; } };
function renderTerminal() {
  $('terminal-status').textContent = S.error ? 'OFFLINE' : 'CONNECTED';
  $('terminal-status').classList.toggle('error', !!S.error);
  // The server address is shown for a local network only. A public deployment never puts its RPC address on the page.
  const pairs = [['network', networkPhrase()], ...(M?.network === 'localnet' && isLocalUrl(S.rpcUrl) ? [['rpc', S.rpcUrl]] : []), ['program', short(S.programId)], ['mint', short(S.mint)], ['round', `${S.displayRound} / ${S.leader ? short(S.leader.user) : 'awaiting buyer'}`]];
  const config = pairs.map(([key, value]) => `<p class="terminal-pair"><span>${esc(key)}</span><span>${esc(value)}</span></p>`).join('');
  if (config !== configKey) { configKey = config; $('terminal-config').innerHTML = config; }
  const events = [
    ...S.trades.map(t => ({ timestamp: t.timestamp, signature: t.signature, verb: t.side, detail: `${t.name || short(t.user)} / ${sol(t.sol, 9)} SOL${t.qualifies ? ' / leader' : ''}` })),
    ...S.winners.map(w => ({ timestamp: w.timestamp, signature: w.signature, verb: w.status === 'paid' ? 'paid' : 'roll', detail: w.status === 'paid' ? `${w.name || short(w.winner)} / ${sol(w.reward)} SOL` : `round ${w.round - S.roundBase + 1} / no eligible buyer` })),
    ...S.buybacks.map(b => ({ timestamp: b.timestamp, signature: b.signature, verb: 'burn', detail: `${token(b.burned)} DLINE / ${sol(b.sol)} SOL` }))
  ].sort((a, b) => b.timestamp - a.timestamp).slice(0, 5);
  const key = events.map(e => `${e.signature}:${e.verb}`).join(',');
  if (key === terminalKey) return;
  terminalKey = key;
  $('terminal-events').innerHTML = events.length ? events.map(e => `<p class="terminal-event"><time>${esc(new Date(e.timestamp).toLocaleTimeString('en-GB', { hour12: false }))}</time><span class="verb ${esc(e.verb)}">${esc(e.verb)}</span><span class="event-detail" title="${esc(e.signature)}">${esc(e.detail)}</span></p>`).join('') : '<p class="terminal-muted">Listening for confirmed transactions…</p>';
}
function renderTrades() {
  const key = S.trades.map(t => t.signature).join(',');
  $('trade-count').textContent = `${S.trades.length} recent trades`;
  if (key === tradeKey) return;
  tradeKey = key;
  $('trade-rows').innerHTML = S.trades.length ? S.trades.map(t => `<tr><td>${walletHTML(t.user, t.name)}</td><td><span class="side-label ${esc(t.side)}">${esc(t.side)}</span></td><td style="color:${t.side === 'buy' ? 'var(--green)' : 'var(--red)'}">${t.side === 'buy' ? '+' : '−'}${sol(t.sol, 5)}</td><td class="subtle" data-age="${esc(t.timestamp)}">${age(t.timestamp)}</td><td>${receiptButton(t.signature)}</td></tr>`).join('') : '<tr><td colspan="5" class="empty-row">Waiting for the first trade.</td></tr>';
}
function renderWinners() {
  const winners = showAll ? S.winners : S.winners.slice(0, 8);
  const key = winners.map(w => w.signature).join(',');
  $('more-winners').hidden = S.winners.length <= 8;
  $('more-winners').textContent = showAll ? 'Show fewer rounds' : `Show all ${S.winners.length} recent rounds`;
  if (key === winnerKey) return;
  winnerKey = key;
  $('winner-rows').innerHTML = winners.length ? winners.map(w => `<tr><td>#${w.round - S.roundBase + 1}</td><td>${w.winner ? walletHTML(w.winner, w.name) : '<span class="subtle">No qualifying buyer</span>'}</td><td>${w.buySol != null ? `${sol(w.buySol)} SOL` : '—'}</td><td class="won">${w.status === 'paid' ? `${sol(w.reward)} SOL` : 'Rolled over'}</td><td>${receiptButton(w.signature, w.status === 'paid' ? 'paid · view tx' : 'view tx')}</td></tr>`).join('') : '<tr><td colspan="5" class="empty-row">The first qualifying round will appear here when it closes.</td></tr>';
}
function renderDots() {
  const trades = S.trades.filter(t => t.round === S.round && t.side === 'buy');
  const key = S.round + ':' + trades.map(t => t.signature).join(',') + ':' + S.leader?.user;
  if (key === dotsKey) return;
  dotsKey = key;
  const last = trades.find(t => t.qualifies && t.user === S.leader?.user);
  $('timeline-dots').innerHTML = trades.map(t => `<button class="timeline-dot ${t.qualifies ? 'qualified' : ''} ${t.signature === last?.signature ? 'last' : ''}" data-receipt="${esc(t.signature)}" style="left:${esc(Math.min(100, Math.max(0, (t.timestamp - S.roundStart) / S.roundMs * 100)))}%" title="${esc(t.name)} · ${sol(t.sol)} SOL${t.qualifies ? ' · qualifying' : ''}" aria-label="View ${esc(t.name)} buy receipt"></button>`).join('');
}

// ---- the trade: one pure calculation, one paint ---------------------------------------------------------------------
const SLIPPAGE_BPS = { 1: 100, 5: 500, 10: 1000 };
// Everything the form shows follows from these inputs: the market, the form values, the signer balance, and the time left.
// The quote is computed here with the same integer math as the program. blockers stop a trade; warnings do not.
// balance is { lamports, tokens, ataExists } in base units (bigint), or null when it is not known.
function computeTrade({ market, side, amount, slippage, address, balance, leftMs, stale }) {
  const view = { ok: false, side, units: null, out: null, min: null, fee: null, qualifies: false, qualification: '', warnings: [], blockers: [] };
  if (!market || !Chain) return view;
  const buy = side === 'buy';
  const units = Chain.parseUnits(amount, buy ? 9 : 6);
  const minBuy = market.state.minBuy;
  if (!buy) view.qualification = 'Sells generate fees and leave the last buyer in place.';
  else if (address && (address === market.creator || address === market.treasury)) view.qualification = 'Creator and treasury addresses cannot take the spot.';
  else if (units !== null && units >= minBuy && !(address && address === market.buybackAuthority)) { view.qualifies = true; view.qualification = 'Qualifies for the last-buyer spot.'; }
  else view.qualification = `Below ${Chain.formatUnits(minBuy, 9)} SOL. Trades, but does not take the spot.`;
  if (address && address === market.buybackAuthority) view.blockers.push('This wallet is the buyback authority. The program does not let it trade.');
  if (stale) view.blockers.push('Price data is out of date. Reconnecting to the server.');
  if (units === null) {
    if (String(amount ?? '').trim() !== '') view.blockers.push(buy ? 'Enter a positive amount with at most 9 decimal places, such as 0.05.' : 'Enter a positive amount with at most 6 decimal places.');
    return view;
  }
  const quote = Chain.quoteRaw(market.state, side, units);
  view.units = units;
  view.fee = quote.fee;
  view.out = buy ? quote.tokens : quote.sol;
  if (view.out === 0n) { view.blockers.push('This amount is too small to trade.'); return view; }
  const bps = SLIPPAGE_BPS[slippage];
  if (bps === undefined) { view.blockers.push('Choose a slippage tolerance of 1, 5, or 10 percent.'); return view; }
  view.min = Chain.minOutFromQuote(view.out, bps);
  if (view.min === 0n) view.blockers.push('This amount is too small to protect with a minimum received.');
  if (buy && market.state.poolTokens < quote.tokens) view.blockers.push('There are not enough tokens left in the curve for this buy.');
  if (!buy && quote.sol + quote.fee > market.state.realSol) view.blockers.push('There is not enough SOL in the curve for this sale.');
  if (balance && balance.lamports !== null) {
    if (buy) {
      const check = Chain.assessBuy({ lamports: balance.lamports, units, ataExists: balance.ataExists !== false, market });
      if (check.status === 'insufficient') view.blockers.push(`Not enough SOL. This buy needs about ${fmtSol(check.spend)} SOL, including the network fee${check.ataRent ? ` and ${fmtSol(check.ataRent)} SOL one-time rent for your new token account` : ''}. The wallet holds ${fmtSol(balance.lamports)} SOL.`);
      else if (check.status === 'rent') view.blockers.push(`This buy would leave ${fmtSol(check.left)} SOL in the wallet, below the ${fmtSol(check.rentMinimum)} SOL rent-exempt minimum, so the network would refuse it. Buy a smaller amount, or keep more SOL in the wallet.`);
      else if (check.status === 'empty') view.warnings.push('This buy uses the whole balance. A wallet that holds no SOL cannot be paid, so you would forfeit the round if you win it. Keep some SOL in the wallet.');
    } else if (balance.lamports < Chain.estimateFeeLamports(market)) view.blockers.push('The wallet does not have enough SOL for the network fee.');
  }
  if (!buy && balance && balance.tokens !== null && units > balance.tokens) view.blockers.push(`You are selling more DLINE than the wallet holds (${fmtToken(balance.tokens)} DLINE).`);
  if (leftMs !== null && leftMs !== undefined) {
    if (leftMs <= 0) view.warnings.push('This round has ended and is waiting to settle. Your trade settles it first and then counts toward the next round.');
    else if (leftMs < 3000) view.warnings.push('This round ends in under 3 seconds. Your transaction will probably land in the next round, so it may not count for this one.');
  }
  view.ok = view.blockers.length === 0;
  return view;
}
function signerBalance() {
  if (signer === 'browser') {
    const address = Wallet?.current()?.address;
    return address && walletBalance.address === address ? walletBalance : null;
  }
  const wallet = S?.wallets?.[selectedWallet];
  // The server reports test wallet balances as numbers. Whether the token account exists is not reported, so rent is not added.
  return wallet ? { lamports: BigInt(Math.round(wallet.sol * 1e9)), tokens: BigInt(Math.round(wallet.tokens * 1e6)), ataExists: null } : null;
}
const marketStale = () => !!M && !submitting && Date.now() - marketAt > 10000;
const roundLeftMs = () => (M ? M.endsAt - (M.chainTime + (Date.now() - marketAt)) : null);
const tradeInputs = () => ({ market: M, side, amount: $('amount').value, slippage: $('slippage').value, address: myAddress(), balance: signerBalance(), leftMs: roundLeftMs(), stale: marketStale() });
const PHASE_LABELS = { checking: 'checking price…', approve: 'approve in wallet…', confirming: 'confirming…' };
let approveNotice = null;
function setPhase(next, message) {
  phase = next;
  clearTimeout(approveNotice);
  // A wallet that never answers leaves the form locked on purpose: unlocking could let a late approval be followed by a second trade.
  if (next === 'approve') approveNotice = setTimeout(() => { if (phase === 'approve') $('trade-message').textContent = 'Still waiting for your wallet. If you closed its window, reload this page to start over.'; }, 120000);
  if (message !== undefined) { $('trade-message').className = 'trade-message'; $('trade-message').textContent = message; }
  syncSubmit();
}
// The submit button follows the last computed view. An unconnected browser wallet turns it into the connect button.
function syncSubmit() {
  const browser = signer === 'browser';
  let label = `${side} $DLINE`, disabled;
  if (submitting) { label = PHASE_LABELS[phase] ?? 'working…'; disabled = true; }
  else if (!tradeAvailable() || (!browser && !labMode())) disabled = true;
  else if (browser && !Wallet.current()) { label = 'connect wallet'; disabled = false; }
  else disabled = disconnected || !tradeView.ok || (!browser && !!S?.error);
  setText('submit-trade', label);
  if ($('submit-trade').disabled !== disabled) $('submit-trade').disabled = disabled;
  if ($('disconnect-wallet').disabled !== submitting) $('disconnect-wallet').disabled = submitting;
  $('amount').readOnly = submitting;
  $('slippage').disabled = submitting;
  $('wallet').disabled = submitting;
}
function renderTrade() {
  const view = tradeView = computeTrade(tradeInputs());
  const buy = side === 'buy';
  setText('quote-output', view.out === null ? '—' : `${exactAmount(Chain.formatUnits(view.out, buy ? 6 : 9))} ${buy ? 'DLINE' : 'SOL'}`);
  setText('quote-min', view.min === null ? '—' : `${exactAmount(Chain.formatUnits(view.min, buy ? 6 : 9))} ${buy ? 'DLINE' : 'SOL'}`);
  setText('quote-fee', view.fee === null || !M ? '0.3%' : `0.3% · ${fmtSol(view.fee)} SOL`);
  $('qualification').classList.toggle('dust', !view.qualifies);
  setText('qualification', view.qualification);
  const items = [...view.blockers.map(text => ['block', text]), ...view.warnings.map(text => ['warn', text])];
  const key = JSON.stringify(items);
  if (key !== warningsKey) {
    warningsKey = key;
    $('trade-warnings').innerHTML = items.map(([kind, text]) => `<p class="trade-warning ${kind}"><b>${kind === 'block' ? 'Cannot send.' : 'Check this.'}</b> ${esc(text)}</p>`).join('');
  }
  syncSubmit();
}

// ---- market polling -------------------------------------------------------------------------------------------------
// Loads and checks /api/market. A market that fails the checks is dropped and the trade form closes. An older response never
// replaces a newer one. It resolves with the market it used.
async function fetchMarket() {
  const seq = ++marketSeq;
  let data;
  try { data = await api('/api/market'); } catch (error) {
    if (error.status === 429) marketBackoffUntil = Date.now() + (error.retryAfterMs ?? 8000);
    if (!M) { marketProblem = 'The market could not be loaded.'; applyMode(); }
    throw error;
  }
  let parsed;
  try { if (!Chain) throw new Error('The wallet library did not load.'); parsed = Chain.parseMarket(data); } catch (error) {
    if (seq >= appliedMarketSeq) { appliedMarketSeq = seq; M = null; marketProblem = error.message; applyMode(); renderWallet(); renderTrade(); }
    throw error;
  }
  if (seq < appliedMarketSeq) return M;
  appliedMarketSeq = seq;
  M = parsed; marketAt = Date.now(); marketProblem = null;
  Wallet?.setChain(M.chain);
  applyMode(); renderWallet(); renderTrade();
  return M;
}
async function pollMarket() {
  if (marketPolling || submitting || document.hidden || Date.now() < marketBackoffUntil) return;
  marketPolling = true;
  try { await fetchMarket(); } catch { /* The status line reports it, and the next pass retries. */ } finally { marketPolling = false; }
}

// ---- the browser wallet ---------------------------------------------------------------------------------------------
const setWalletMessage = text => setText('wallet-message', text);
function parseBalance(address, lamports, tokens) {
  try { return { address, lamports: BigInt(lamports.lamports), tokens: BigInt(tokens.amount), ataExists: tokens.exists === true, at: Date.now() }; }
  catch { throw userError('The wallet balance could not be read. Nothing was sent. Try again.'); }
}
async function refreshBalances({ fresh = false } = {}) {
  const address = Wallet?.current()?.address;
  if (!address) { walletBalance = emptyBalance(); renderWallet(); renderTrade(); return; }
  try {
    const query = fresh ? '&fresh=1' : '';
    const [lamports, tokens] = await Promise.all([api(`/api/chain/balance?address=${encodeURIComponent(address)}${query}`), api(`/api/chain/token-balance?owner=${encodeURIComponent(address)}${query}`)]);
    if (Wallet.current()?.address !== address) return;
    walletBalance = parseBalance(address, lamports, tokens);
  } catch (error) {
    if (error.status === 429) marketBackoffUntil = Math.max(marketBackoffUntil, Date.now() + (error.retryAfterMs ?? 8000));
  }
  renderWallet(); renderTrade();
}
const isLabWallet = session => !!session && !!window.DeadlineLabWallet?.isLabAddress?.(session.address);
function renderWallet() {
  const browser = signer === 'browser', session = Wallet?.current() ?? null;
  setHidden('browser-wallet', !browser);
  setText('wallet-title', browser ? (session ? `${session.name}${isLabWallet(session) ? ' (test only)' : ''} connected` : 'Your wallet') : 'Test wallet');
  setHidden('connect-wallet', !!session);
  setHidden('wallet-address', !session);
  setHidden('disconnect-wallet', !session);
  if (session) {
    setText('wallet-address-text', short(session.address));
    $('wallet-address').setAttribute('title', session.address);
    // The visible text is the short address, so the name contains it (WCAG label in name).
    $('wallet-address').setAttribute('aria-label', `Copy wallet address ${short(session.address)}`);
  }
  setHidden('airdrop-wallet', !(session && labMode() && isLabWallet(session)));
  if ($('airdrop-wallet').disabled !== airdropBusy) $('airdrop-wallet').disabled = airdropBusy;
  const balance = signerBalance();
  setText('wallet-sol', balance && balance.lamports !== null ? `${sol(Number(balance.lamports) / 1e9, 4)} SOL` : '— SOL');
  setText('wallet-tokens', balance && balance.tokens !== null ? `${token(Number(balance.tokens) / 1e6)} DLINE` : '— DLINE');
  refreshIdleMessage();
}
function noWalletMessage() {
  const label = networkLabel() ?? 'this network';
  const skipped = Wallet.skipped();
  if (skipped.length) return `Found ${skipped.map(w => `${w.name} (${w.reason})`).join(', ')}, but no wallet that can trade on ${label}.`;
  if (M?.network === 'localnet') return 'No wallet for the local test network was found yet. The Lab Wallet loads in a moment. Try again, or reload the page.';
  return `No Solana wallet for ${label} was found. Install a Solana wallet extension, then reload this page.`;
}
function openPicker(focusFirst = true) {
  if (!Wallet || !Chain) return;
  const wallets = Wallet.list();
  if (!wallets.length) { closePicker(false); setWalletMessage(noWalletMessage()); return; }
  setWalletMessage('');
  $('wallet-picker').innerHTML = wallets.map(w => `<button type="button" class="wallet-option" data-wallet-id="${esc(w.id)}">${w.icon ? `<img src="${esc(w.icon)}" alt="" width="20" height="20">` : ''}<span>${esc(w.name)}</span>${w.note ? `<small>${esc(w.note)}</small>` : ''}</button>`).join('');
  setHidden('wallet-picker', false);
  $('connect-wallet').setAttribute('aria-expanded', 'true');
  if (focusFirst) $('wallet-picker').querySelector('button')?.focus();
}
function closePicker(refocus) {
  setHidden('wallet-picker', true);
  $('wallet-picker').innerHTML = '';
  $('connect-wallet').setAttribute('aria-expanded', 'false');
  if (refocus) $('connect-wallet').focus();
}
async function connectTo(id) {
  if (connecting || submitting) return;
  connecting = true;
  setWalletMessage('Waiting for your wallet. Approve the connection there.');
  try {
    const session = await Wallet.connect(id);
    closePicker(false);
    setWalletMessage(`Connected to ${session.name}. Nothing has been sent.${isLabWallet(session) ? ' This is a test-only wallet kept in this browser. Never send real funds to it.' : ''}`);
    renderWallet();
    $('disconnect-wallet').focus();
  } catch (error) {
    setWalletMessage(error.message);
  } finally { connecting = false; renderWallet(); renderTrade(); }
}
$('connect-wallet').addEventListener('click', () => { if ($('wallet-picker').hidden) openPicker(); else closePicker(true); });
$('wallet-picker').addEventListener('click', event => { const button = event.target.closest('[data-wallet-id]'); if (button) connectTo(button.dataset.walletId); });
$('wallet-picker').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault?.(); closePicker(true); } });
$('disconnect-wallet').addEventListener('click', async () => {
  if (submitting) return;
  await Wallet.disconnect();
  walletBalance = emptyBalance();
  setWalletMessage('Wallet disconnected.');
  renderWallet(); renderTrade();
  $('connect-wallet').focus();
});
$('wallet-address').addEventListener('click', () => copy(Wallet?.current()?.address, 'Wallet address'));
$('airdrop-wallet').addEventListener('click', async () => {
  if (airdropBusy || !labMode() || !window.DeadlineLabWallet) return;
  airdropBusy = true; renderWallet(); setWalletMessage('Requesting 5 test SOL from the lab faucet…');
  try { await window.DeadlineLabWallet.airdrop(5); setWalletMessage('5 test SOL sent to the Lab Wallet.'); await refreshBalances(); }
  catch (error) { setWalletMessage(error.message); }
  finally { airdropBusy = false; renderWallet(); }
});
if (Wallet) Wallet.onChange(() => {
  const session = Wallet.current();
  if (!session) walletBalance = emptyBalance();
  else if (walletBalance.address !== session.address) refreshBalances();
  if (!$('wallet-picker').hidden) openPicker(false);
  applyMode(); renderWallet(); renderTrade();
});

// ---- form controls --------------------------------------------------------------------------------------------------
function percentOfBalance(percent) {
  const balance = signerBalance();
  if (!balance || balance.tokens === null) return '';
  const units = balance.tokens * BigInt(percent) / 100n;
  return units > 0n ? Chain.formatUnits(units, 6) : '';
}
$('wallet').addEventListener('change', () => {
  if (submitting) return;
  editTrade();
  const value = $('wallet').value;
  if (value === 'browser') signer = 'browser';
  else { signer = Number(value); selectedWallet = signer; }
  if (side === 'sell') $('amount').value = percentOfBalance(10);
  applyMode(); renderWallet(); renderTrade();
});
$('amount').addEventListener('input', () => { editTrade(); document.querySelectorAll('[data-amount]').forEach(b => b.classList.toggle('selected', b.dataset.amount === $('amount').value)); renderTrade(); });
$('slippage').addEventListener('change', () => { editTrade(); renderTrade(); });
document.querySelectorAll('[data-side]').forEach(button => button.addEventListener('click', () => {
  if (submitting) return;
  editTrade();
  side = button.dataset.side;
  document.querySelectorAll('[data-side]').forEach(b => { b.classList.toggle('selected', b === button); b.setAttribute('aria-pressed', String(b === button)); });
  $('submit-trade').classList.toggle('sell', side === 'sell');
  $('amount-unit').textContent = side === 'buy' ? 'SOL' : 'DLINE';
  $('amount').value = side === 'buy' ? '0.05' : percentOfBalance(10);
  $('amount').min = side === 'buy' ? '0.000000001' : '0.000001';
  $('presets').innerHTML = side === 'buy' ? ['0.01','0.05','0.1','0.5'].map(v => `<button type="button" data-amount="${v}" class="${v === '0.05' ? 'selected' : ''}">${v} SOL</button>`).join('') : [10,25,50,100].map(v => `<button type="button" data-percent="${v}">${v}%</button>`).join('');
  renderTrade();
}));
$('presets').addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button || submitting) return;
  editTrade();
  $('amount').value = button.dataset.amount || percentOfBalance(Number(button.dataset.percent));
  $('presets').querySelectorAll('button').forEach(b => b.classList.toggle('selected', b === button));
  renderTrade();
});
// Errors go to an alert region and receive focus, because the submit button loses focus while it is disabled.
// keepMessage leaves the status line as it is, for a caller that has just put a link to the transaction there.
function showTradeError(message, keepMessage = false) {
  if (!keepMessage) { $('trade-message').className = 'trade-message'; $('trade-message').textContent = ''; }
  $('trade-error').textContent = message;
  $('trade-error').focus();
}
const userError = message => Object.assign(new Error(message), { user: true });
// What a failed step means for the person, and whether anything was sent.
function explainFailure(error, sent = false) {
  if (error.user) return error.message;
  if (error.deadlineCode) return error.deadlineCode === 'failed' && error.programCode === undefined ? `${error.message} If you are not sure whether it went through, check your wallet activity before trying again.` : error.message;
  if (error.network) return 'Could not reach the server. Nothing was sent. Check your connection and try again.';
  if (error.status === 429) return 'The server is busy. Wait a few seconds and try again. Nothing was sent.';
  return `${error.message || 'Something went wrong.'}${sent ? '' : ' Nothing was sent.'}`;
}

// The two submit paths share one entry. The first line makes a second click, a held Enter key, or a repeated tap do nothing
// while a trade is in progress, so one user action can start at most one transaction.
$('trade-form').addEventListener('submit', event => {
  event.preventDefault();
  if (submitting) return;
  if (!tradeAvailable()) return;
  return signer === 'browser' ? submitWalletTrade() : submitServerTrade();
});

// ---- trade signed in the user wallet --------------------------------------------------------------------------------
// The chain read routes share one limit of 60 a minute, so the first check comes after 1 second and later ones every 2 seconds.
const CONFIRM_FIRST_MS = 1000, CONFIRM_POLL_MS = 2000, CONFIRM_TIMEOUT_MS = 90000, SLOW_NOTICE_MS = 20000;
const sameMarket = (a, b) => ['network', 'chain', 'programId', 'stateAddress', 'mint', 'pool', 'creator', 'treasury', 'buybackAuthority'].every(key => a[key] === b[key]);
// Polls the signature until it is confirmed or failed, or the wait runs out. It never sends anything.
async function confirmSignature(signature, lastValidBlockHeight) {
  const started = Date.now();
  let seen = 'not_found', slowShown = false, first = true;
  while (Date.now() - started < CONFIRM_TIMEOUT_MS) {
    await sleep(first ? CONFIRM_FIRST_MS : CONFIRM_POLL_MS);
    first = false;
    try {
      const result = await api(`/api/chain/signature?signature=${encodeURIComponent(signature)}`);
      if (result.status === 'failed') return { state: 'failed', err: result.err };
      if (result.status === 'confirmed' || result.status === 'finalized') return { state: 'confirmed' };
      seen = result.status;
    } catch (error) {
      if (error.status === 429) await sleep(error.retryAfterMs ?? 5000);
    }
    if (!slowShown && Date.now() - started > SLOW_NOTICE_MS) { slowShown = true; setPhase('confirming', 'Still waiting for the network. It may be slow. Do not send the trade again yet.'); }
  }
  // The transaction can only land while the chain has not passed its last valid block height. Only then is it safe to
  // report it as expired, which is the one case where the person may send a new trade.
  if (seen === 'not_found') {
    try {
      const { currentBlockHeight } = await api('/api/chain/blockhash');
      if (Number.isSafeInteger(currentBlockHeight) && Number.isSafeInteger(lastValidBlockHeight) && currentBlockHeight > lastValidBlockHeight) return { state: 'expired', seen };
    } catch { /* Unknown: keep the timeout state, which tells the person not to resend. */ }
  }
  return { state: 'timeout', seen };
}
async function submitWalletTrade() {
  const session = Wallet.current();
  if (!session) { openPicker(); return; }
  const planned = computeTrade(tradeInputs());
  if (!planned.ok) { showTradeError(planned.blockers[0] || 'Enter an amount first.'); return; }
  // The plan is what the person reviewed. Its minimum received is the floor that goes on-chain.
  const plan = { market: M, side, amount: $('amount').value, slippage: $('slippage').value, address: session.address, units: planned.units, min: planned.min };
  submitting = true;
  $('trade-error').textContent = '';
  setPhase('checking', 'Checking the latest price and your balance…');
  let signature = null, market = null;
  try {
    const encoded = encodeURIComponent(plan.address);
    const [fresh, blockhash, lamports, tokens] = await Promise.all([fetchMarket(), api('/api/chain/blockhash'), api(`/api/chain/balance?address=${encoded}`), api(`/api/chain/token-balance?owner=${encoded}`)]);
    market = fresh;
    if (!market || Wallet.current()?.address !== plan.address) throw userError('The connected wallet changed. Nothing was sent. Check the wallet and try again.');
    if (!sameMarket(plan.market, market)) throw userError('The market changed while you were reviewing it. Nothing was sent. Review the new quote and try again.');
    walletBalance = parseBalance(plan.address, lamports, tokens);
    const check = computeTrade({ market, side: plan.side, amount: plan.amount, slippage: plan.slippage, address: plan.address, balance: walletBalance, leftMs: roundLeftMs(), stale: false });
    if (!check.ok) throw userError(`${check.blockers[0] || 'This trade can no longer be sent.'} Nothing was sent.`);
    if (check.out < plan.min) throw userError(`The price moved. You would now receive about ${exactAmount(Chain.formatUnits(check.out, plan.side === 'buy' ? 6 : 9))}, below your minimum of ${exactAmount(Chain.formatUnits(plan.min, plan.side === 'buy' ? 6 : 9))}. Nothing was sent. Review the new quote and try again.`);
    // The wallet opens only for the program, mint, and pool this page was served with. Anything else is refused.
    const pins = window.DeadlinePins;
    if (!pins || market.programId !== pins.programId || market.mint !== pins.mint || market.pool !== pins.pool) throw userError('This page does not match the market it was served for, so nothing was sent. Reload the page. If it persists, the site may be misconfigured.');
    const transaction = Chain.buildTradeTransaction({ market, walletPublicKey: plan.address, side: plan.side, units: plan.units, minOut: plan.min, blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight });
    // Every instruction must call the pinned program and nothing else.
    // Allowed: the pinned program, the compute budget program, and the associated token program. Anything else is refused.
    const allowed = new Set([pins.programId, 'ComputeBudget111111111111111111111111111111', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL']);
    if (transaction.instructions.some(instruction => !allowed.has(instruction.programId.toBase58()))) throw userError('The transaction calls a program that is not allowed, so nothing was sent.');
    if (!transaction.instructions.some(instruction => instruction.programId.toBase58() === pins.programId)) throw userError('The transaction does not call the pinned program, so nothing was sent.');
    setPhase('approve', `Approve the ${plan.side} in ${session.name}. Nothing is sent until you approve it there.`);
    signature = await Wallet.signAndSend(Chain.serializeTransaction(transaction), market.chain);
    setPhase('confirming', `Submitted ${short(signature)}. Waiting for the network to confirm. Do not send the trade again.`);
    const outcome = await confirmSignature(signature, blockhash.lastValidBlockHeight);
    const index = Chain.tradeInstructionIndex(market);
    if (outcome.state === 'confirmed') {
      $('trade-message').className = 'trade-message success';
      $('trade-message').innerHTML = `Confirmed on ${esc(networkPhrase())}. ${receiptButton(signature)}`;
      // The balance changed, and the percentage presets read it. Ask the server for a read past its two-second cache.
      refreshBalances({ fresh: true });
      toast(plan.side === 'buy' && check.qualifies ? 'Your buy is confirmed and qualifies for the last-buyer spot.' : `${plan.side === 'buy' ? 'Buy' : 'Sell'} confirmed.`);
      // The submit button is disabled while confirming, so move focus to the confirmation instead.
      $('trade-message').focus();
    } else if (outcome.state === 'expired') {
      $('trade-message').className = 'trade-message';
      $('trade-message').textContent = 'The transaction expired before the network confirmed it. It cannot land now, so nothing was sent.';
      showTradeError('Press the button again to send a new trade with a fresh quote.', true);
    } else if (outcome.state === 'failed') {
      $('trade-message').className = 'trade-message';
      $('trade-message').innerHTML = `The transaction failed. ${receiptButton(signature, 'view details')}`;
      showTradeError(`${Chain.describeFailure(outcome.err, index)} The network fee was still charged.`, true);
    } else {
      $('trade-message').className = 'trade-message';
      $('trade-message').innerHTML = `Signature ${esc(short(signature))}. ${receiptButton(signature, 'check details')}`;
      showTradeError(outcome.seen === 'not_found'
        ? 'No confirmation after 90 seconds, and the outcome is not known yet. It may still land. Check the details before you send anything again.'
        : 'The network saw the transaction but did not confirm it within 90 seconds. Check the details before trying again. Nothing was sent again.', true);
    }
    await Promise.allSettled([poll(), fetchMarket(), refreshBalances(), loadChart()]);
    if (outcome.state === 'confirmed') showReceipt(signature, 2);
  } catch (error) {
    showTradeError(explainFailure(error, !!signature));
    if (signature) { $('trade-message').innerHTML = `Signature ${esc(short(signature))}. ${receiptButton(signature, 'check details')}`; }
  } finally { submitting = false; setPhase(null); renderWallet(); renderTrade(); }
}

// ---- trade signed by a server test wallet (lab mode only) -----------------------------------------------------------
async function submitServerTrade() {
  if (!labMode()) return;
  // A trade is sent only with the minimum received that this page computed for the amount now in the form.
  const view = computeTrade(tradeInputs());
  if (!view.ok) { showTradeError(view.blockers[0] || 'Enter an amount first.'); return; }
  const body = { wallet: selectedWallet, side, amount: Chain.normalizeAmount($('amount').value), slippage: Number($('slippage').value), minOut: Chain.formatUnits(view.min, side === 'buy' ? 6 : 9, false) };
  const key = JSON.stringify([body.wallet, body.side, body.amount, body.slippage]);
  // A retry of an unknown outcome sends the same request id and the same body, so the server can match it to a confirmed trade.
  // Any other submission gets a new id, so one id is never sent with different values.
  const retry = !!pendingAttempt && pendingAttempt.key === key && Date.now() - pendingAttempt.startedAt < REQUEST_WINDOW_MS;
  const attempt = retry ? pendingAttempt : { key, body, requestId: newRequestId(), startedAt: Date.now() };
  pendingAttempt = attempt;
  submitting = true;
  $('trade-error').textContent = '';
  setPhase('confirming', `Waiting for ${networkPhrase()} to confirm…`);
  try {
    const result = await post('/api/trade', { ...attempt.body, requestId: attempt.requestId });
    pendingAttempt = null;
    render(result.state);
    $('trade-message').className = 'trade-message success';
    const received = result.side === 'buy' ? `Received ${token(result.tokens)} DLINE.` : `Received ${sol(result.sol)} SOL.`;
    // A duplicate is the earlier confirmed trade, returned for this request id. No new trade was sent.
    $('trade-message').innerHTML = result.duplicate ? `This request matched an earlier confirmed trade. No new trade was sent. ${receiptButton(result.signature)}` : `Confirmed. ${received} ${receiptButton(result.signature)}`;
    toast(result.duplicate ? 'No new trade was sent. This request matched an earlier confirmed trade.' : result.qualifies ? 'Your buy took the last-buyer spot.' : `${result.side === 'buy' ? 'Buy' : 'Sell'} confirmed on ${networkPhrase()}.`);
    // The submit button is disabled while confirming, so move focus to the confirmation instead.
    $('trade-message').focus();
    await loadChart();
  } catch (error) {
    // The attempt stays only while its outcome is unknown: no response, an unreadable response, or a server error.
    // A definite answer from the server ends it, so the next submission is a new request.
    const outcomeUnknown = !!error.network || !!error.unreadable || error.status >= 500;
    if (!outcomeUnknown) pendingAttempt = null;
    if (error.status === 409) showTradeError('The server rejected this request: its id was already used for different values. Check Activity before you submit again.');
    else if (error.network) showTradeError('Could not reach the server. Retrying within 10 minutes sends the same request, so a trade already confirmed is not sent again.');
    else showTradeError(outcomeUnknown ? `${error.message} Retrying within 10 minutes sends the same request.` : error.message);
  }
  finally { submitting = false; setPhase(null); renderWallet(); renderTrade(); }
}
$('autoplay').addEventListener('change', async () => {
  try { const result = await post('/api/demo', { enabled: $('autoplay').checked }); toast(result.enabled ? 'Demo traders started. Test transactions every 5 seconds.' : 'Demo traders stopped.'); if (S) S.demo = result.enabled; }
  catch (error) { toast(error.message); $('autoplay').checked = !!S?.demo; }
});
// The buyback has its own busy flag. render() runs every poll and must not re-enable the button mid-request.
function syncBuyback() { $('buyback').disabled = buybackBusy || !labMode() || S.reserve <= 0 || submitting || !!S.error; }
$('buyback').addEventListener('click', async () => {
  if (buybackBusy || !labMode()) return;
  buybackBusy = true; syncBuyback(); $('buyback-message').textContent = `Buying and burning on ${networkPhrase()}…`;
  try { const result = await post('/api/buyback', {}); render(result.state); $('buyback-message').innerHTML = `${token(result.burned)} DLINE burned. ${receiptButton(result.signature)}`; toast(`${token(result.burned)} DLINE permanently burned on ${networkPhrase()}.`); loadChart(); }
  catch (error) { $('buyback-message').textContent = error.message; }
  finally { buybackBusy = false; syncBuyback(); }
});
$('more-winners').addEventListener('click', () => { showAll = !showAll; winnerKey = ''; renderWinners(); });
async function copy(value, label) { try { if (!value) return; await navigator.clipboard.writeText(value); toast(`${label} copied`); } catch { toast('Clipboard unavailable in this browser.'); } }
$('copy-mint').addEventListener('click', () => copy(S?.mint, 'Token mint'));
$('copy-program').addEventListener('click', () => copy(S?.programId, 'Program address'));
$('copy-treasury').addEventListener('click', () => copy(S?.stateAddress, 'Program vault address'));
$('close-receipt').addEventListener('click', () => $('receipt-dialog').close());
$('receipt-dialog').addEventListener('click', event => { if (event.target === $('receipt-dialog')) { const r = $('receipt-dialog').getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) $('receipt-dialog').close(); } });
document.addEventListener('click', event => { const button = event.target.closest('[data-receipt]'); if (button) showReceipt(button.dataset.receipt); });
let receiptRequest = 0;
const RECEIPT_SOURCES = { rpc: 'Network RPC', 'local-rpc': 'Network RPC', 'archived-rpc': 'Archived confirmed RPC response' };
// retries covers the short gap between a transaction confirming and the server being able to read it.
async function showReceipt(signature, retries = 0) {
  const request = ++receiptRequest;
  $('receipt-content').textContent = 'Reading the transaction from the network…';
  if (!$('receipt-dialog').open) $('receipt-dialog').showModal();
  for (let attempt = 0; ; attempt++) {
    try {
      const tx = await api(`/api/transaction/${encodeURIComponent(signature)}`);
      // A slower earlier response must not replace the receipt the user opened last.
      if (request !== receiptRequest) return;
      const link = explorer('tx', signature);
      $('receipt-content').innerHTML = `<dl class="receipt-grid"><dt>Status</dt><dd style="color:${tx.confirmed ? 'var(--green)' : 'var(--red)'}">${tx.confirmed ? 'Confirmed' : 'Failed'}</dd><dt>Signature</dt><dd>${esc(tx.signature)}</dd><dt>Slot</dt><dd>${tx.slot != null ? tx.slot.toLocaleString() : 'Archived summary'}</dd><dt>Network</dt><dd>${esc(networkLabel() ?? 'Solana')}</dd><dt>Network fee</dt><dd>${tx.fee != null ? sol(tx.fee) + ' SOL' : 'Unavailable in archived summary'}</dd><dt>Receipt source</dt><dd>${esc(RECEIPT_SOURCES[tx.source] ?? 'Archived confirmed transaction summary')}</dd>${link ? `<dt>Explorer</dt><dd><a href="${esc(link)}" target="_blank" rel="noopener noreferrer">View on the explorer ↗</a></dd>` : ''}</dl><h3 class="receipt-section">SOL BALANCE CHANGES</h3><div class="receipt-balances">${tx.balances.map(b => `<div><span title="${esc(b.address)}">${esc(walletFor(b.address)?.name || short(b.address))}</span><span style="color:${b.change > 0 ? 'var(--green)' : 'var(--red)'}">${b.change > 0 ? '+' : ''}${sol(b.change, 9)} SOL</span></div>`).join('') || '<p class="subtle">Full balance changes were not archived for this earlier transaction.</p>'}</div><h3 class="receipt-section">PROGRAM LOGS</h3><pre class="receipt-logs">${esc((tx.logs || []).join('\n'))}</pre><button id="copy-receipt-signature" class="button ghost">copy signature</button>`;
      $('copy-receipt-signature').addEventListener('click', () => copy(signature, 'Transaction signature'));
      return;
    } catch (error) {
      if (request !== receiptRequest) return;
      if (attempt < retries && error.status === 404) { await sleep(1500); if (request !== receiptRequest) return; continue; }
      $('receipt-content').textContent = error.message;
      return;
    }
  }
}
function initChart() {
  if (chart || !window.LightweightCharts) return;
  chart = LightweightCharts.createChart($('chart'), { autoSize: true, layout: { background: { color: 'transparent' }, textColor: '#73ac88', fontFamily: 'Menlo, monospace', fontSize: 11 }, grid: { vertLines: { visible: false }, horzLines: { color: '#17452c' } }, rightPriceScale: { borderVisible: false, scaleMargins: { top: .15, bottom: .2 } }, timeScale: { borderVisible: false, timeVisible: true, secondsVisible: true, rightOffset: 3 }, crosshair: { mode: 1 }, handleScroll: { vertTouchDrag: false } });
  const priceFormat = { type: 'custom', minMove: .00001, formatter: value => sol(value, 3) };
  areaSeries = chart.addAreaSeries({ lineColor: '#9dff83', lineWidth: 2, topColor: '#9dff8325', bottomColor: '#9dff8300', visible: chartMode === 'area', priceFormat });
  candleSeries = chart.addCandlestickSeries({ upColor: '#9dff83', downColor: '#ff8b94', wickUpColor: '#9dff83', wickDownColor: '#ff8b94', borderVisible: false, visible: chartMode === 'candle', priceFormat });
  volumeSeries = chart.addHistogramSeries({ priceScaleId: '', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
  volumeSeries.priceScale().applyOptions({ scaleMargins: { top: .88, bottom: 0 } });
}
async function loadChart() {
  if (!$('market').open) return;
  try {
    const data = await api('/api/chart');
    if (!data.candles.length) return;
    const key = JSON.stringify(data.candles);
    if (key === chartKey) return; chartKey = key;
    initChart(); if (!chart) return;
    $('chart-empty').hidden = true;
    areaSeries.setData(data.candles.map(c => ({ time: c.time, value: c.close })));
    candleSeries.setData(data.candles.map(({ volume, ...c }) => c));
    volumeSeries.setData(data.candles.map(c => ({ time: c.time, value: c.volume, color: c.close >= c.open ? '#33ff8835' : '#ff708535' })));
    if (initialChart) { chart.timeScale().fitContent(); initialChart = false; }
  } catch (error) { console.warn('Chart:', error.message); }
}
document.querySelectorAll('[data-chart]').forEach(button => button.addEventListener('click', () => {
  chartMode = button.dataset.chart;
  document.querySelectorAll('[data-chart]').forEach(b => { b.classList.toggle('selected', b === button); b.setAttribute('aria-pressed', String(b === button)); });
  if (chart) { areaSeries.applyOptions({ visible: chartMode === 'area' }); candleSeries.applyOptions({ visible: chartMode === 'candle' }); }
}));
$('market').addEventListener('toggle', () => { if ($('market').open) loadChart(); });
document.querySelector('a[href="#activity"]').addEventListener('click', () => { $('activity').querySelector('.drawer').open = true; });
let polling = false;
async function poll() {
  if (polling) return; polling = true;
  try { render(await api('/api/state')); if (!chart) loadChart(); }
  catch (error) { failedState = true; if (!S) applyMode(); disconnected = true; $('network-state').textContent = 'server unavailable'; $('network-signal').classList.remove('connected'); $('terminal-status').textContent = 'OFFLINE'; $('terminal-status').classList.add('error'); $('round-state').textContent = 'Disconnected'; $('submit-trade').disabled = true; }
  finally { polling = false; }
}
poll();
pollMarket();
setInterval(() => { if (!document.hidden) poll(); }, 1000);
// The market refreshes every 2 seconds. The wallet balance refreshes every 10 seconds, and not while a trade is in progress.
setInterval(pollMarket, 2000);
setInterval(() => { if (!document.hidden && !submitting && !connecting && Wallet?.current()) refreshBalances(); }, 10000);
// The clock tick also repaints the form, because the under-3-seconds warning depends on the time.
setInterval(() => { renderClock(); if (M && !submitting) renderTrade(); }, 200);
setInterval(() => { if (!document.hidden) loadChart(); }, 4000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { poll(); pollMarket(); loadChart(); } });

// Optional browser tools share the same endpoints as the visible app.
if (document.modelContext?.registerTool) {
  const lifecycle = new AbortController();
  // The tools are read-only. There is deliberately no trade tool: a trade submitted through a browser tool would skip the
  // confirmation in the form, where the viewer chooses the amount and slippage and approves each trade in the wallet.
  const tools = [
    { name: 'read_local_round', title: 'Read round', description: 'Read the current round, the last buyer, recent trades, and payout history.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, untrustedContentHint: false }, execute: async () => { const state = await api('/api/state'); render(state); return { round: state.displayRound, leader: state.leader, prizeSOL: state.pot, winners: state.winners.slice(0, 5) }; } }
  ];
  for (const tool of tools) { try { Promise.resolve(document.modelContext.registerTool(tool, { signal: lifecycle.signal })).catch(error => console.warn('Browser tool unavailable:', error.message)); } catch (error) { console.warn('Browser tool unavailable:', error.message); } }
  addEventListener('pagehide', () => lifecycle.abort(), { once: true });
}
