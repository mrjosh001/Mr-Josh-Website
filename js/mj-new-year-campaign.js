/* MJ HUB New Year 2027 campaign presentation. No checkout logic lives here. */
(function () {
  'use strict';
  if (window.__mjNewYear2027) return;
  window.__mjNewYear2027 = true;

  function mount() {
    if (!document.body || document.getElementById('mjNewYearBanner')) return;
    var path = (location.pathname || '').toLowerCase();
    var isLogs = /mj-logs(?:\.html)?$/.test(path);
    var isBoosters = /mj-boosters(?:\.html)?$/.test(path);
    var banner = document.createElement('aside');
    banner.id = 'mjNewYearBanner';
    banner.className = 'mjny-banner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', 'MJ HUB New Year offer');
    banner.innerHTML =
      '<div class="mjny-spark mjny-spark-a" aria-hidden="true">✦</div>' +
      '<div class="mjny-spark mjny-spark-b" aria-hidden="true">✧</div>' +
      '<div class="mjny-copy"><span class="mjny-eyebrow">✦ HELLO, 2027 ✦</span>' +
      '<strong>Start the year with <em>20% OFF</em></strong>' +
      '<span class="mjny-sub">Enjoy 20% off MJ Logs and Boosters with code <b>NEWYEAR20</b>.</span></div>' +
      '<div class="mjny-actions"><button type="button" class="mjny-copy-code">Copy NEWYEAR20</button>' +
      '<a class="mjny-logs-link" href="/mj-logs.html">Explore Logs</a>' +
      '<a class="mjny-boost-link" href="/mj-boosters.html">Explore Boosters</a></div>' +
      '<button type="button" class="mjny-close" aria-label="Dismiss New Year offer">×</button>';
    document.body.insertBefore(banner, document.body.firstChild);
    if (isLogs) banner.querySelector('.mjny-logs-link').classList.add('is-current');
    if (isBoosters) banner.querySelector('.mjny-boost-link').classList.add('is-current');
    banner.querySelector('.mjny-copy-code').addEventListener('click', function () {
      var button = this;
      function copied() { button.textContent = 'Copied ✓'; setTimeout(function(){button.textContent='Copy NEWYEAR20';},1800); }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText('NEWYEAR20').then(copied).catch(function(){button.textContent='Use NEWYEAR20';});
      } else { button.textContent = 'Use NEWYEAR20'; }
    });
    banner.querySelector('.mjny-close').addEventListener('click', function () {
      banner.classList.add('mjny-dismissed');
      try { sessionStorage.setItem('mjny-dismissed','1'); } catch (_) {}
    });
    try { if (sessionStorage.getItem('mjny-dismissed') === '1') banner.classList.add('mjny-dismissed'); } catch (_) {}
  }

  var style = document.createElement('style');
  style.id = 'mjNewYearStyles';
  style.textContent = `
    #mjNewYearBanner.mjny-banner{position:relative;z-index:80;isolation:isolate;display:flex;align-items:center;justify-content:space-between;gap:18px;min-height:112px;padding:18px clamp(16px,3vw,34px);margin:0 0 18px;overflow:hidden;border:1px solid rgba(246,211,122,.38);border-radius:0 0 22px 22px;background:radial-gradient(ellipse at 82% 10%,rgba(246,211,122,.24),transparent 38%),radial-gradient(ellipse at 10% 110%,rgba(24,184,147,.2),transparent 42%),linear-gradient(112deg,#081c25 0%,#102c32 48%,#352817 100%);color:#fff;box-shadow:0 14px 42px rgba(2,12,18,.2)}
    #mjNewYearBanner .mjny-copy{display:flex;flex-direction:column;gap:4px;min-width:0;position:relative;z-index:1}
    #mjNewYearBanner .mjny-eyebrow{font-size:10px;letter-spacing:.22em;font-weight:900;color:#f8d98c}
    #mjNewYearBanner .mjny-copy strong{font-size:clamp(19px,2.4vw,27px);line-height:1.12;letter-spacing:-.035em}
    #mjNewYearBanner .mjny-copy strong em{font-style:normal;color:#f8d98c}
    #mjNewYearBanner .mjny-sub{font-size:12px;color:rgba(255,255,255,.76);line-height:1.45}
    #mjNewYearBanner .mjny-sub b{color:#fff;letter-spacing:.06em}
    #mjNewYearBanner .mjny-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;position:relative;z-index:1}
    #mjNewYearBanner .mjny-actions a,#mjNewYearBanner .mjny-copy-code{display:inline-flex;align-items:center;justify-content:center;min-height:38px;padding:0 13px;border-radius:999px;font-family:inherit;font-size:11px;font-weight:800;line-height:1;text-decoration:none;white-space:nowrap;border:1px solid rgba(255,255,255,.2);color:#fff;background:rgba(255,255,255,.08)}
    #mjNewYearBanner .mjny-copy-code{background:linear-gradient(135deg,#f6d98d,#d4a94f);color:#17221e;border:0;cursor:pointer;box-shadow:0 5px 18px rgba(212,169,79,.22)}
    #mjNewYearBanner .mjny-actions a.is-current{border-color:#f6d98d;background:rgba(246,217,141,.16)}
    #mjNewYearBanner .mjny-close{position:absolute;right:10px;top:8px;width:28px;height:28px;border:0;border-radius:50%;background:rgba(255,255,255,.1);color:#fff;font-size:20px;line-height:1;cursor:pointer}
    #mjNewYearBanner .mjny-spark{position:absolute;color:rgba(248,217,140,.55);pointer-events:none}
    #mjNewYearBanner .mjny-spark-a{right:29%;top:13px;font-size:27px}
    #mjNewYearBanner .mjny-spark-b{right:8%;bottom:8px;font-size:42px}
    #mjNewYearBanner.mjny-dismissed{display:none}
    body:has(#mjNewYearBanner) .header,body:has(#mjNewYearBanner) .topbar{border-color:rgba(212,169,79,.18)}
    body:has(#mjNewYearBanner) .page-title,body:has(#mjNewYearBanner) .hero h1{ text-shadow:0 0 26px rgba(212,169,79,.12)}
    @media(max-width:680px){#mjNewYearBanner.mjny-banner{display:grid;grid-template-columns:1fr;gap:11px;padding:17px 42px 15px 16px;min-height:0;margin-bottom:13px;border-radius:0 0 17px 17px}#mjNewYearBanner .mjny-copy strong{font-size:21px}#mjNewYearBanner .mjny-actions{justify-content:flex-start;gap:7px}#mjNewYearBanner .mjny-actions a,#mjNewYearBanner .mjny-copy-code{min-height:35px;padding:0 11px;font-size:10px}#mjNewYearBanner .mjny-spark-a{right:18px;top:10px}#mjNewYearBanner .mjny-spark-b{right:8px;bottom:8px;font-size:28px}}
    @media(prefers-reduced-motion:no-preference){#mjNewYearBanner .mjny-spark-a{animation:mjnyTwinkle 3.5s ease-in-out infinite}#mjNewYearBanner .mjny-spark-b{animation:mjnyTwinkle 4.2s ease-in-out infinite reverse}@keyframes mjnyTwinkle{0%,100%{opacity:.35;transform:scale(.85) rotate(0)}50%{opacity:1;transform:scale(1.15) rotate(18deg)}}}
  `;
  (document.head || document.documentElement).appendChild(style);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, {once:true});
  else mount();
})();