/* MJ HUB seasonal Christmas snowfall. Decorative only; never intercepts clicks. */
(function () {
  if (window.__mjhubChristmasSnow || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  window.__mjhubChristmasSnow = true;
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.id = "mjhub-christmas-snow";
  canvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:99990;opacity:.72;";
  (document.body || document.documentElement).appendChild(canvas);
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) { canvas.remove(); return; }
  let width = 0, height = 0, flakes = [], raf = 0, last = 0;
  const reducedDensity = () => Math.min(76, Math.max(28, Math.round(window.innerWidth / 17)));
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth; height = window.innerHeight;
    canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = reducedDensity();
    flakes = Array.from({ length: count }, (_, i) => ({
      x: Math.random() * width, y: Math.random() * height,
      r: .8 + Math.random() * 2.1, speed: .35 + Math.random() * .8,
      drift: -.22 + Math.random() * .44, phase: Math.random() * Math.PI * 2,
      alpha: .28 + Math.random() * .52
    }));
  }
  function draw(time) {
    if (document.hidden) { raf = 0; return; }
    const dt = Math.min(32, time - (last || time)); last = time;
    ctx.clearRect(0, 0, width, height);
    for (const f of flakes) {
      f.y += f.speed * (dt / 16.67);
      f.x += (f.drift + Math.sin(time / 1700 + f.phase) * .28) * (dt / 16.67);
      if (f.y > height + 5) { f.y = -5; f.x = Math.random() * width; }
      if (f.x < -8) f.x = width + 8;
      if (f.x > width + 8) f.x = -8;
      ctx.beginPath();
      ctx.fillStyle = "rgba(255,255,255," + f.alpha + ")";
      ctx.shadowColor = "rgba(210,232,255,.55)";
      ctx.shadowBlur = f.r > 2 ? 5 : 2;
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.shadowBlur = 0;
    raf = requestAnimationFrame(draw);
  }
  resize();
  raf = requestAnimationFrame(draw);
  window.addEventListener("resize", resize, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && raf) { cancelAnimationFrame(raf); raf = 0; }
    else if (!document.hidden && !raf) { last = 0; raf = requestAnimationFrame(draw); }
  });
})();
