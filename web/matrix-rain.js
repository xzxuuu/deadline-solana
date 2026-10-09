(() => {
  'use strict';

  const canvas = document.getElementById('matrix-rain');
  const toggle = document.getElementById('motion-toggle');
  const context = canvas?.getContext('2d', { alpha: false });
  if (!context) return;

  // This is ambient decoration. Trading activity is rendered by the app itself.
  const glyphs = Array.from('アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン012345789:<>');
  const preferenceKey = 'onebuy:matrix-motion';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let savedPreference = null;
  try { savedPreference = localStorage.getItem(preferenceKey); } catch { /* Storage may be unavailable. */ }
  // Only a toggle in this page session overrides reduced motion. A saved "on" from an earlier visit does not.
  let sessionChoice = null;
  const defaultEnabled = () => !reducedMotion.matches && savedPreference !== 'off';
  let enabled = defaultEnabled();
  let width = 0;
  let height = 0;
  // The width the streams were laid out for, and a pending width change waiting for the throttle.
  let layoutWidth = 0;
  let resizeTimer = 0;
  let cell = 22;
  let streams = [];
  let frameRequest = 0;
  let lastFrame = 0;
  const frameInterval = 1000 / 20;

  const glyph = () => glyphs[Math.floor(Math.random() * glyphs.length)];

  function syncToggle() {
    if (!toggle) return;
    toggle.textContent = enabled ? 'motion: on' : 'motion: off';
    toggle.setAttribute('aria-pressed', String(enabled));
  }

  function brightness(x, y) {
    // Let the outer columns glow while keeping the reading area quiet.
    const horizontal = Math.max(0, 1 - Math.abs(x - width / 2) / Math.min(520, width * 0.46));
    const vertical = Math.max(0, 1 - Math.abs(y - height * 0.47) / (height * 0.6));
    return 1 - horizontal * vertical * 0.78;
  }

  function paintGlyph(character, x, y, alpha, leading = false) {
    context.fillStyle = leading
      ? `rgba(174, 255, 187, ${alpha})`
      : `rgba(0, 220, 93, ${alpha})`;
    context.fillText(character, x, y);
  }

  function staticPaint() {
    context.fillStyle = '#000';
    context.fillRect(0, 0, width, height);
    for (const stream of streams) {
      if (Math.random() > 0.58) continue;
      const rows = 5 + Math.floor(Math.random() * 13);
      const bottom = Math.random() * (height + cell * rows);
      for (let row = 0; row < rows; row++) {
        const y = bottom - row * cell;
        if (y < 0 || y > height + cell) continue;
        const alpha = brightness(stream.x, y) * (1 - row / rows) * 0.36;
        paintGlyph(glyph(), stream.x, y, alpha, row === 0 && Math.random() > 0.6);
      }
    }
  }

  function resize() {
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    layoutWidth = window.innerWidth;
    const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    // Limit both the number of streams and the fill cost on wide screens.
    cell = Math.max(width < 600 ? 21 : 23, Math.ceil(width / 110));
    context.font = `${cell - 4}px "SFMono-Regular", Consolas, "Liberation Mono", monospace`;
    context.textBaseline = 'top';
    streams = Array.from({ length: Math.ceil(width / cell) }, (_, index) => ({
      x: index * cell,
      y: Math.random() * height - height * 0.3,
      cadence: 2 + Math.floor(Math.random() * 4),
      tick: Math.floor(Math.random() * 6),
      visible: Math.random() > 0.24,
    }));
    staticPaint();
  }

  // Phones resize the page when the browser toolbar shows or hides, which changes only the height. Those events keep the streams.
  // A width change reseeds at most once per 250 ms, on the trailing edge, so a drag does not restart the rain on every event.
  function handleResize() {
    if (window.innerWidth === layoutWidth || resizeTimer) return;
    resizeTimer = setTimeout(() => {
      resizeTimer = 0;
      if (window.innerWidth !== layoutWidth) resize();
    }, 250);
  }

  function frame(timestamp) {
    frameRequest = 0;
    if (!enabled || document.hidden) return;
    if (timestamp - lastFrame >= frameInterval) {
      lastFrame = timestamp;
      context.fillStyle = 'rgba(0, 0, 0, 0.075)';
      context.fillRect(0, 0, width, height);
      for (const stream of streams) {
        stream.tick++;
        if (stream.tick % stream.cadence !== 0) continue;
        if (stream.visible && stream.y >= -cell && stream.y <= height) {
          const alpha = brightness(stream.x, stream.y);
          const leading = Math.random() > 0.8;
          paintGlyph(glyph(), stream.x, stream.y, alpha * (leading ? 0.8 : 0.42), leading);
        }
        stream.y += cell;
        if (stream.y > height + cell * 12) {
          stream.y = -cell * (2 + Math.random() * 22);
          stream.visible = Math.random() > 0.24;
        }
      }
    }
    frameRequest = requestAnimationFrame(frame);
  }

  function syncAnimation() {
    if (frameRequest) cancelAnimationFrame(frameRequest);
    frameRequest = 0;
    lastFrame = 0;
    if (enabled && !document.hidden) frameRequest = requestAnimationFrame(frame);
    syncToggle();
  }

  toggle?.addEventListener('click', () => {
    enabled = !enabled;
    sessionChoice = enabled ? 'on' : 'off';
    try { localStorage.setItem(preferenceKey, sessionChoice); } catch { /* Keep the in-memory choice. */ }
    syncAnimation();
  });
  document.addEventListener('visibilitychange', syncAnimation);
  window.addEventListener('resize', handleResize, { passive: true });
  reducedMotion.addEventListener('change', () => {
    if (sessionChoice) return;
    enabled = defaultEnabled();
    syncAnimation();
  });

  resize();
  syncAnimation();
})();
