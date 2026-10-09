// one buy page. Polls /api/state every 1.5 s (round, last buyer, prize, trades, winners) and /api/chart for candles,
// and animates the changes: count-up numbers, the countdown ring, the leader swap, timeline dots, trade rows.
const CFG = Object.assign({ name: 'one buy', ticker: '$ONE', twitter: '' }, window.SITE || {});
const $ = (id) => document.getElementById(id);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (w) => (w ? w.slice(0, 4) + '…' + w.slice(-4) : '');
const solscan = (kind, id) => `https://solscan.io/${kind}/${id}`;
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fmtSol = (n, d = 4) => { n = Number(n) || 0; const a = Math.abs(n); return String(parseFloat(n.toFixed(a >= 100 ? 1 : a >= 1 ? 3 : a > 0 && a < 0.001 ? 6 : d))); };
const usd = (n) => (n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? '$' + (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? '$' + (n / 1e3).toFixed(1) + 'K' : '$' + n.toFixed(n < 10 ? 2 : 0));
const ago = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd'; };
const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

// deterministic avatar per wallet: two-tone gradient disc
const avCache = new Map();
const avatar = (w) => {
  if (avCache.has(w)) return avCache.get(w);
  let h = 2166136261; for (const c of w || '') h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const a = h % 360, b = (a + 40 + ((h >>> 9) % 100)) % 360, ang = (h >>> 3) % 360;
  const url = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><defs><linearGradient id="g" gradientTransform="rotate(${ang} .5 .5)"><stop offset="0" stop-color="hsl(${a},70%,62%)"/><stop offset="1" stop-color="hsl(${b},72%,42%)"/></linearGradient></defs><circle cx="20" cy="20" r="20" fill="url(#g)"/></svg>`);
  avCache.set(w, url);
  return url;
};

// count-up numbers: animate(el, value, formatter)
const tweens = new WeakMap();
function animate(el, to, fmt, dur = 900) {
  const from = tweens.get(el)?.value ?? 0;
  tweens.set(el, { value: to });
  if (REDUCED || from === to || document.hidden) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (now) => {
    if (tweens.get(el).value !== to) return;           // a newer target took over
    const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 4);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- static bits ----------
document.querySelectorAll('[data-name]').forEach((e) => (e.textContent = CFG.name));
document.querySelectorAll('[data-ticker]').forEach((e) => (e.textContent = CFG.ticker));
document.title = `${CFG.name} · thats all it takes`;
if (CFG.twitter) { $('xLink').href = CFG.twitter; $('xLink').hidden = false; }
fetch('/api/config').then((r) => r.json()).then((c) => {
  document.querySelectorAll('.pct').forEach((e) => (e.textContent = c.winnerPct));
  $('restPct').textContent = 100 - c.winnerPct + '%';
  if (c.treasury) $('treasuryLine').innerHTML = `<a href="${solscan('account', c.treasury)}" target="_blank" rel="noopener"><span class="muted">Treasury</span> ${esc(short(c.treasury))} ↗</a>`;
}).catch(() => {});

// header shadow once scrolled
const onScroll = () => $('top').classList.toggle('scrolled', scrollY > 8);
addEventListener('scroll', onScroll, { passive: true }); onScroll();

// scroll reveal
const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('visible'); io.unobserve(e.target); } }), { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
document.querySelectorAll('.reveal').forEach((el) => io.observe(el));

let S = null, offset = 0, mint = '';
const roundNo = (r) => (S && S.roundBase ? r - S.roundBase + 1 : r % 10000);

$('ca').onclick = async () => {
  if (!mint) return;
  try { await navigator.clipboard.writeText(mint); toast('Contract address copied'); } catch {}
};
function setMint(m) {
  if (m === mint && $('buyTop').getAttribute('href') !== '#') return;
  mint = m;
  $('caText').textContent = m ? short(m) : 'Coming soon';
  const href = m ? `https://pump.fun/coin/${m}` : '#';
  for (const id of ['buyTop', 'buyHero', 'buyEnd']) { $(id).href = href; $(id).toggleAttribute('aria-disabled', !m); }
}

let toastT;
function toast(msg) {
  const t = $('toast'); t.innerHTML = `<span class="dot"></span>${esc(msg)}`; t.hidden = false;
  t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 4500);
}

// ---------- clock (every 200 ms, off the server clock) ----------
function roundWindow() {
  const now = Date.now() + offset;
  let end = S.endsAt;
  if (end <= now) end += Math.ceil((now - end + 1) / S.roundMs) * S.roundMs;   // between polls
  return { now, end, start: end - S.roundMs, left: end - now };
}
function renderClock() {
  if (!S) return;
  const { now, start, end, left } = roundWindow();
  const p = Math.min(1, Math.max(0, (now - start) / S.roundMs));
  const txt = mmss(left);
  $('clock').textContent = txt;
  $('endClock').textContent = txt;
  $('ringFg').style.strokeDashoffset = String(1000 * (1 - p));
  const hot = left <= Math.min(15_000, S.roundMs / 4);
  $('ring').classList.toggle('hot', hot);
  document.body.classList.toggle('hot', !!S.mint && left <= 5_000);   // the eyes flare in the last seconds
  $('trackFill').style.width = (p * 100).toFixed(2) + '%';
  $('trackNow').style.left = (p * 100).toFixed(2) + '%';
  $('rNo').textContent = '#' + roundNo(Math.floor(end / S.roundMs) - 1).toLocaleString();
  const la = $('leaderAgo');
  if (la && S.leader) la.textContent = ago(now - S.leader.t) + ' ago';
  if (S.roundStart !== start) { S.roundStart = start; clearDots(); }
}
setInterval(renderClock, 200);

// ---------- leader ----------
let leaderSig = null;
function renderLeader() {
  const L = S.leader;
  const sig = L ? L.sig : '';
  if (sig === leaderSig) return;
  const box = $('leader');
  const old = box.firstElementChild;
  if (old && leaderSig !== null && !REDUCED) { old.classList.add('leave'); old.removeAttribute('id'); setTimeout(() => old.remove(), 420); } else if (old) old.remove();
  const el = document.createElement('div');
  if (L) {
    el.className = 'who' + (leaderSig !== null ? ' enter' : '');
    el.innerHTML = `<img class="av" src="${avatar(L.user)}" alt="">
      <div><a class="addr" href="${solscan('account', L.user)}" target="_blank" rel="noopener">${short(L.user)}</a>
      <div class="meta">bought <b>${fmtSol(L.sol)} SOL</b> · <span id="leaderAgo">${ago(Date.now() + offset - L.t)} ago</span> · <a href="${solscan('tx', L.sig)}" target="_blank" rel="noopener">tx ↗</a></div></div>`;
    if (leaderSig) $('overtaken').innerHTML = `<span>↑ Took the spot from ${short(prevLeaderUser)}</span>`;
  } else {
    el.className = 'who-empty' + (leaderSig ? ' enter' : '');
    el.innerHTML = `<div class="ghost-av"></div><div><b>Nobody yet.</b><span class="muted">One buy of ${fmtSol(S.minBuy)} SOL+ takes the spot.</span></div>`;
    $('overtaken').innerHTML = '';
  }
  box.appendChild(el);
  prevLeaderUser = L ? L.user : '';
  if (leaderSig && sig && !REDUCED) blinkEyes();   // someone took the spot
  leaderSig = sig;
}
let prevLeaderUser = '';
function blinkEyes() {
  document.querySelectorAll('.eye').forEach((e) => { e.classList.remove('blink'); void e.offsetWidth; e.classList.add('blink'); });
}

// ---------- round panel ----------
let lastPot = -1;
// round length in words and the timeline axis, from the server's ROUND_MS
let axisFor = 0;
function renderLength() {
  if (axisFor === S.roundMs) return;
  axisFor = S.roundMs;
  const s = S.roundMs / 1000;
  const words = s < 60 ? s + ' seconds' : s % 60 ? mmss(S.roundMs) + ' minutes' : (s / 60 === 1 ? 'minute' : s / 60 + ' minutes');
  document.querySelectorAll('.rlen').forEach((e) => (e.textContent = words));
  const parts = s % 4 === 0 ? 4 : 3;                  // whole-second marks: 30 s → 0:10 0:20 0:30
  const step = S.roundMs / parts;
  $('axis').innerHTML = Array.from({ length: parts + 1 }, (_, i) => i).map((i) => '<span>' + mmss(i * step) + '</span>').join('');
}

function renderRound() {
  const chip = $('rState');
  chip.className = 'status';
  if (!S.mint) chip.textContent = 'Starting at launch';
  else if (S.paused) chip.textContent = 'Payouts paused';
  else if (S.closing) { chip.textContent = `Paying round #${roundNo(S.closing.round).toLocaleString()}…`; chip.classList.add('closing'); }
  else chip.textContent = 'Round open';

  const pot = S.pot?.sol || 0;
  animate($('pot'), pot, (v) => fmtSol(v));
  if (lastPot >= 0 && pot > lastPot && !REDUCED) { const p = $('pot').parentElement; p.classList.remove('bump'); void p.offsetWidth; p.classList.add('bump'); }
  lastPot = pot;
  $('potUsd').textContent = S.solUsd?.usd ? '≈ ' + usd(pot * S.solUsd.usd) + ' at the current SOL price' : ' ';
  animate($('rBuys'), S.roundStats.buys, (v) => Math.round(v).toLocaleString(), 500);
  animate($('rVol'), S.roundStats.vol, (v) => fmtSol(v, 2) + ' SOL', 500);
  const mb = fmtSol(S.minBuy) + ' SOL';
  document.querySelectorAll('.minBuy').forEach((e) => (e.textContent = mb));
}

// ---------- timeline dots for this round's buys ----------
const dotMap = new Map();
function clearDots() { dotMap.clear(); $('dots').innerHTML = ''; }
function renderDots() {
  const { start } = roundWindow();
  const box = $('dots');
  const buys = S.trades.filter((t) => t.side === 'buy' && t.t >= start && t.t < start + S.roundMs);
  for (const t of buys) {
    const key = t.sig + t.sol;
    if (dotMap.has(key)) continue;
    const d = document.createElement('a');
    const size = Math.max(7, Math.min(22, 6 + Math.sqrt(t.sol) * 9));
    d.className = 'bdot' + (t.sol >= S.minBuy ? ' q' : '');
    d.href = solscan('tx', t.sig); d.target = '_blank'; d.rel = 'noopener';
    d.title = `${short(t.user)} bought ${fmtSol(t.sol)} SOL`;
    d.style.cssText = `left:${(((t.t - start) / S.roundMs) * 100).toFixed(2)}%;width:${size}px;height:${size}px`;
    box.appendChild(d);
    dotMap.set(key, { el: d, sig: t.sig });
  }
  const lead = S.leader?.sig;
  for (const { el, sig } of dotMap.values()) el.classList.toggle('lead', sig === lead);
}

// ---------- stats ----------
function renderStats() {
  const st = S.stats, u = S.solUsd?.usd || 0;
  animate($('kPaid'), st.paid_sol, (v) => fmtSol(v, 3));
  $('kPaidUsd').textContent = u && st.paid_sol ? '≈ ' + usd(st.paid_sol * u) : 'paid automatically';
  animate($('kRounds'), st.rounds_paid, (v) => Math.round(v).toLocaleString());
  animate($('kBig'), st.biggest, (v) => fmtSol(v, 3));
  $('kBigUsd').textContent = u && st.biggest ? '≈ ' + usd(st.biggest * u) : 'in one round';
  if (S.mc) animate($('kMc'), u ? S.mc * u : S.mc, (v) => (u ? usd(v) : fmtSol(v, 1) + ' SOL'));
  $('kMcSub').textContent = S.mc ? `${fmtSol(S.mc, 1)} SOL` : 'at launch';
}

// ---------- trades (new rows slide in; ages tick) ----------
const seenTrades = new Set();
let tradesInit = false;
function tradeRow(t, isNew) {
  const li = document.createElement('li');
  li.className = t.side + (isNew ? ' in' : '');
  li.dataset.t = t.t; li.dataset.sig = t.sig;
  const u = S.solUsd?.usd || 0;
  li.innerHTML = `<a class="w" href="${solscan('tx', t.sig)}" target="_blank" rel="noopener"><img src="${avatar(t.user)}" alt="">${short(t.user)}</a>
    <span class="sol">${t.side === 'buy' ? '+' : '−'}${fmtSol(t.sol, 3)}</span>
    <span class="mc">${u ? usd(t.mc * u) : fmtSol(t.mc, 1)}</span>
    <span class="age">${ago(Date.now() + offset - t.t)}</span>`;
  return li;
}
function renderTrades() {
  const list = $('tlist');
  if (!S.trades.length) return;
  if (!tradesInit) { list.innerHTML = ''; tradesInit = true; }
  const fresh = S.trades.filter((t) => !seenTrades.has(t.sig + t.side + t.sol));
  // oldest of the fresh first so the newest ends up on top
  const first = seenTrades.size === 0;
  for (const t of fresh.reverse()) {
    seenTrades.add(t.sig + t.side + t.sol);
    list.prepend(tradeRow(t, !first));
  }
  while (list.children.length > 60) list.lastElementChild.remove();
  const lead = S.leader?.sig;
  for (const li of list.children) li.classList.toggle('lead', li.dataset.sig === lead && li.classList.contains('buy'));
  $('tCount').textContent = `${S.roundStats.buys + S.roundStats.sells} this round`;
}
setInterval(() => {
  const now = Date.now() + offset;
  for (const li of $('tlist').children) { const a = li.querySelector('.age'); if (a) a.textContent = ago(now - Number(li.dataset.t)); }
}, 1000);

// ---------- winners ----------
const STATUS = {
  paid: (w) => `<a class="st paid" href="${solscan('tx', w.sig)}" target="_blank" rel="noopener">Paid ↗</a>`,
  sending: () => `<span class="st"><i class="spin"></i>Sending</span>`,
  pending: () => `<span class="st"><i class="spin"></i>Paying</span>`,
  rolled: (w) => `<span class="st" title="${esc(w.why || '')}">Rolled over</span>`,
  failed: (w) => `<span class="st" title="${esc(w.why || '')}">Not sent</span>`,
};
let winKey = '', knownPaid = null;
let showAll = false;
$('wmore').onclick = () => { showAll = !showAll; winKey = ''; renderWinners(); };
function renderWinners() {
  const all = S.winners;
  if (!all.length) return;
  const W = showAll ? all : all.slice(0, 8);
  $('wmore').hidden = all.length <= 8;
  $('wmore').textContent = showAll ? 'Show fewer' : `Show all ${all.length} recent rounds`;
  const key = W.map((w) => w.round + w.status + w.sol).join();
  if (key === winKey) return;
  const shown = new Set(winKey ? winKey.split(',').map((x) => parseInt(x)) : []);
  winKey = key;
  $('wlist').innerHTML = W.map((w) => `<div class="wrow${winKey && shown.size && !shown.has(w.round) ? ' in' : ''}">
    <span class="r">#${roundNo(w.round).toLocaleString()}</span>
    <a class="wal" href="${solscan('account', w.w)}" target="_blank" rel="noopener"><img src="${avatar(w.w)}" alt="">${short(w.w)}</a>
    <span class="buy"><a href="${solscan('tx', w.buySig)}" target="_blank" rel="noopener">${fmtSol(w.buySol, 3)} SOL</a><span class="muted">${ago(Date.now() + offset - w.endedAt)} ago</span></span>
    <span class="won${w.sol ? '' : ' zero'}">${w.sol ? fmtSol(w.sol) + ' SOL' : '—'}</span>
    <span>${(STATUS[w.status] || STATUS.pending)(w)}</span></div>`).join('');
  const paid = W.filter((w) => w.status === 'paid');
  if (knownPaid) { const nw = paid.find((w) => !knownPaid.has(w.round)); if (nw) toast(`Round #${roundNo(nw.round).toLocaleString()}: ${short(nw.w)} won ${fmtSol(nw.sol)} SOL`); }
  knownPaid = new Set(paid.map((w) => w.round));
}

// ---------- chart ----------
let chart, candleS, areaS, volS, bars = [], mode = 'area', fitted = false;
function css(v) { return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); }
function initChart() {
  if (chart || !window.LightweightCharts) return;
  chart = LightweightCharts.createChart($('chart'), {
    autoSize: true,
    layout: { background: { color: 'transparent' }, textColor: css('--muted'), fontFamily: 'Geist Mono, monospace', fontSize: 11 },
    grid: { vertLines: { visible: false }, horzLines: { color: css('--line') } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.2 } },
    timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4 },
    crosshair: { mode: 1, vertLine: { color: css('--line2'), labelBackgroundColor: css('--fg') }, horzLine: { color: css('--line2'), labelBackgroundColor: css('--fg') } },
    handleScale: { axisPressedMouseMove: false },
  });
  const fmt = { type: 'custom', minMove: 0.01, formatter: (p) => (S?.solUsd?.usd ? usd(p) : fmtSol(p, 1)) };
  const acc = css('--acc'), red = css('--red'), buy = css('--buy');
  areaS = chart.addAreaSeries({ lineColor: acc, lineWidth: 2, topColor: acc + '40', bottomColor: acc + '00', priceFormat: fmt, lastValueVisible: true, crosshairMarkerRadius: 4 });
  candleS = chart.addCandlestickSeries({ upColor: buy, downColor: red, wickUpColor: buy, wickDownColor: red, borderVisible: false, priceFormat: fmt, visible: false });
  volS = chart.addHistogramSeries({ priceScaleId: '', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
  volS.priceScale().applyOptions({ scaleMargins: { top: 0.86, bottom: 0 } });
}
function applyMode() {
  if (!chart) return;
  areaS.applyOptions({ visible: mode === 'area' });
  candleS.applyOptions({ visible: mode === 'candle' });
}
document.querySelectorAll('.seg button').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('.seg button').forEach((x) => x.classList.toggle('on', x === b));
  mode = b.dataset.mode; applyMode();
}));
async function loadChart() {
  try {
    const { candles } = await (await fetch('/api/chart')).json();
    if (!candles.length) return;
    initChart();
    if (!chart) return;
    $('chart').querySelector('.empty-state')?.remove();
    const u = S?.solUsd?.usd || 1;
    bars = [];
    for (const [t, o, h, l, c, v] of candles) {
      const prev = bars.at(-1);
      if (prev) for (let g = prev.time + 60; g < t && bars.length < 6000; g += 60) bars.push({ time: g, open: prev.close, high: prev.close, low: prev.close, close: prev.close, v: 0 });
      bars.push({ time: t, open: o * u, high: h * u, low: l * u, close: c * u, v });
    }
    pushBars();
    if (!fitted) { if (bars.length > 60) chart.timeScale().fitContent(); else chart.timeScale().applyOptions({ barSpacing: 14 }); fitted = true; }
    applyMode();
  } catch {}
}
function pushBars() {
  const up = css('--buy'), dn = css('--red');
  candleS.setData(bars.map(({ v, ...b }) => b));
  areaS.setData(bars.map((b) => ({ time: b.time, value: b.close })));
  volS.setData(bars.map((b) => ({ time: b.time, value: b.v, color: (b.close >= b.open ? up : dn) + '55' })));
}
// move the live bar with the newest trade between chart loads
function liveBar() {
  if (!chart || !bars.length || !S.trades.length) return;
  const t = S.trades[0], u = S.solUsd?.usd || 1, m = Math.floor(t.t / 60000) * 60, p = t.mc * u;
  let last = bars.at(-1);
  if (m < last.time) return;
  if (m === last.time) last = Object.assign(last, { high: Math.max(last.high, p), low: Math.min(last.low, p), close: p });
  else { last = { time: m, open: last.close, high: Math.max(last.close, p), low: Math.min(last.close, p), close: p, v: 0 }; bars.push(last); }
  const { v, ...b } = last;
  candleS.update(b); areaS.update({ time: b.time, value: b.close });
}

// ---------- polling ----------
async function poll() {
  try {
    const t0 = Date.now();
    const r = await fetch('/api/state', { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error);
    offset = d.now - (t0 + Date.now()) / 2;
    const first = !S;
    d.roundStart = S?.roundStart;
    S = d;
    setMint(d.mint);
    renderLength(); renderClock(); renderRound(); renderLeader(); renderDots(); renderStats(); renderTrades(); renderWinners();
    if (first) loadChart(); else liveBar();
  } catch {}
}
poll();
setInterval(() => { if (!document.hidden) poll(); }, 1500);
setInterval(() => { if (!document.hidden) loadChart(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
addEventListener('load', () => { if (S && !chart) loadChart(); });
