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


/* Subtle MJ HUB Christmas string lights. Decorative only; clicks pass through. */
(function () {
  if (window.__mjhubChristmasLights) return;
  window.__mjhubChristmasLights = true;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 1440 54");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.id = "mjhub-christmas-lights";
  svg.style.cssText = "position:fixed;top:0;left:0;width:100%;height:54px;z-index:99989;pointer-events:none;overflow:visible;filter:drop-shadow(0 2px 5px rgba(255,190,75,.22));";
  const wire = document.createElementNS(ns, "path");
  wire.setAttribute("d", "M-10 7 Q180 37 360 13 T720 14 T1080 13 T1450 7");
  wire.setAttribute("fill", "none");
  wire.setAttribute("stroke", "#9b835c");
  wire.setAttribute("stroke-width", "1.5");
  wire.setAttribute("stroke-opacity", ".8");
  svg.appendChild(wire);
  const palette = ["#ffe8a3", "#fff5d6", "#f6c66b", "#e9a5a0", "#a9d6b2"];
  const count = window.innerWidth < 600 ? 15 : 25;
  for (let i = 0; i < count; i++) {
    const x = 12 + (1416 / (count - 1)) * i;
    const y = 7 + 8 * Math.sin((x / 1440) * Math.PI * 4) + 8 * (x / 1440);
    const stem = document.createElementNS(ns, "path");
    stem.setAttribute("d", "M" + x.toFixed(1) + " " + y.toFixed(1) + " l0 5");
    stem.setAttribute("stroke", "#8b795e");
    stem.setAttribute("stroke-width", "1.2");
    svg.appendChild(stem);
    const bulb = document.createElementNS(ns, "circle");
    bulb.setAttribute("cx", x.toFixed(1));
    bulb.setAttribute("cy", (y + 10).toFixed(1));
    bulb.setAttribute("r", i % 4 === 0 ? "4.2" : "3.5");
    bulb.setAttribute("fill", palette[i % palette.length]);
    bulb.setAttribute("class", "mjhub-light-bulb");
    bulb.style.animationDelay = ((i % 7) * -0.43) + "s";
    svg.appendChild(bulb);
  }
  const style = document.createElement("style");
  style.textContent = "@keyframes mjhubLightGlow{0%,100%{opacity:.68;filter:brightness(.9)}50%{opacity:1;filter:brightness(1.35)}}#mjhub-christmas-lights .mjhub-light-bulb{animation:mjhubLightGlow 2.8s ease-in-out infinite;transform-box:fill-box;transform-origin:center}@media(prefers-reduced-motion:reduce){#mjhub-christmas-lights .mjhub-light-bulb{animation:none;opacity:.9}}";
  (document.head || document.documentElement).appendChild(style);
  (document.body || document.documentElement).appendChild(svg);
})();
