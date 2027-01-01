/* MJ HUB New Year 2027 campaign popup. Promotion display only; checkout logic remains in lib/coupons.js. */
(function () {
  'use strict';
  if (window.__mjNewYear2027) return;
  window.__mjNewYear2027 = true;

  function mount() {
    if (!document.body || document.getElementById('mjNewYearPopup')) return;
    var path = (location.pathname || '/').toLowerCase();
    var pageKey = 'mjny-popup-dismissed:' + path;
    try { if (sessionStorage.getItem(pageKey) === '1') return; } catch (_) {}

    var overlay = document.createElement('div');
    overlay.id = 'mjNewYearPopup';
    overlay.className = 'mjny-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'mjny-title');
    overlay.innerHTML =
      '<section class="mjny-modal">' +
        '<button type="button" class="mjny-close" aria-label="Close promotion">×</button>' +
        '<div class="mjny-art" aria-hidden="true"><span class="mjny-star mjny-star-one">✦</span><span class="mjny-star mjny-star-two">✧</span><span class="mjny-year">2027</span><span class="mjny-orbit"></span></div>' +
        '<div class="mjny-content"><span class="mjny-eyebrow">A NEW YEAR. MORE POSSIBILITIES.</span>' +
        '<h2 id="mjny-title">Start 2027 with<br><strong>20% OFF</strong></h2>' +
        '<p>Enjoy 20% off your next order on <b>MJ Logs</b> and <b>Boosters</b>.</p>' +
        '<div class="mjny-code-wrap"><span>YOUR PROMO CODE</span><strong>NEWYEAR20</strong><button type="button" class="mjny-copy">COPY CODE</button></div>' +
        '<small>Valid on MJ Logs and Boosters. One use per account. Offer ends January 7, 2027.</small>' +
        '<div class="mjny-actions"><a href="/mj-logs.html">Explore MJ Logs</a><a href="/mj-boosters.html">Explore Boosters</a></div>' +
        '<button type="button" class="mjny-later">Maybe later</button></div>' +
      '</section>';
    document.body.appendChild(overlay);

    function close() {
      overlay.classList.remove('mjny-visible');
      try { sessionStorage.setItem(pageKey, '1'); } catch (_) {}
      setTimeout(function () { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }, 220);
    }
    overlay.querySelector('.mjny-close').addEventListener('click', close);
    overlay.querySelector('.mjny-later').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape' && document.getElementById('mjNewYearPopup')) { close(); document.removeEventListener('keydown', esc); } });
    overlay.querySelector('.mjny-copy').addEventListener('click', function () {
      var btn = this;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText('NEWYEAR20').then(function(){btn.textContent='COPIED ✓';}).catch(function(){btn.textContent='CODE: NEWYEAR20';});
      } else { btn.textContent = 'CODE: NEWYEAR20'; }
    });
    requestAnimationFrame(function () { overlay.classList.add('mjny-visible'); });
  }

  var style = document.createElement('style');
  style.id = 'mjNewYearStyles';
  style.textContent = `
    #mjNewYearPopup.mjny-overlay{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(2,8,16,.78);backdrop-filter:blur(13px);-webkit-backdrop-filter:blur(13px);opacity:0;visibility:hidden;transition:opacity .22s ease,visibility .22s ease}
    #mjNewYearPopup.mjny-overlay.mjny-visible{opacity:1;visibility:visible}
    #mjNewYearPopup .mjny-modal{position:relative;width:min(100%,440px);max-height:calc(100dvh - 40px);overflow:auto;border:1px solid rgba(231,197,112,.4);border-radius:28px;background:linear-gradient(155deg,#102a31 0%,#091923 54%,#261e17 100%);color:#fff;box-shadow:0 28px 90px rgba(0,0,0,.55);transform:translateY(16px) scale(.98);transition:transform .28s cubic-bezier(.2,.8,.2,1)}
    #mjNewYearPopup.mjny-visible .mjny-modal{transform:translateY(0) scale(1)}
    #mjNewYearPopup .mjny-close{position:absolute;right:13px;top:13px;z-index:3;width:34px;height:34px;border:1px solid rgba(255,255,255,.18);border-radius:50%;background:rgba(255,255,255,.1);color:#fff;font-size:23px;line-height:1;cursor:pointer}
    #mjNewYearPopup .mjny-art{height:142px;position:relative;overflow:hidden;display:flex;align-items:center;justify-content:center;background:radial-gradient(ellipse at 50% 110%,rgba(26,191,151,.28),transparent 55%),radial-gradient(ellipse at 50% 0%,rgba(238,195,101,.24),transparent 60%)}
    #mjNewYearPopup .mjny-year{font-size:78px;line-height:1;font-weight:950;letter-spacing:-.09em;color:rgba(255,255,255,.08);text-shadow:0 0 35px rgba(239,204,124,.16)}
    #mjNewYearPopup .mjny-orbit{position:absolute;width:185px;height:185px;border:1px solid rgba(239,204,124,.38);border-radius:50%;box-shadow:0 0 0 18px rgba(239,204,124,.035),0 0 0 38px rgba(239,204,124,.025)}
    #mjNewYearPopup .mjny-star{position:absolute;color:#f5d58d;font-size:25px}
    #mjNewYearPopup .mjny-star-one{top:28px;left:23%}#mjNewYearPopup .mjny-star-two{right:20%;bottom:24px;font-size:34px}
    #mjNewYearPopup .mjny-content{text-align:center;padding:4px 27px 24px}
    #mjNewYearPopup .mjny-eyebrow{font-size:9px;letter-spacing:.2em;font-weight:900;color:#f2d28a}
    #mjNewYearPopup h2{font-size:29px;line-height:1.12;letter-spacing:-.045em;margin:12px 0 9px}
    #mjNewYearPopup h2 strong{font-size:43px;color:#f5d58d}
    #mjNewYearPopup p{font-size:13px;line-height:1.55;color:rgba(255,255,255,.76);margin:0 auto 17px;max-width:310px}
    #mjNewYearPopup p b{color:#fff}
    #mjNewYearPopup .mjny-code-wrap{display:grid;grid-template-columns:1fr auto;align-items:center;text-align:left;gap:4px 10px;padding:12px 13px;border:1px dashed rgba(245,213,141,.55);border-radius:15px;background:rgba(255,255,255,.055)}
    #mjNewYearPopup .mjny-code-wrap span{font-size:8px;letter-spacing:.14em;color:#e9d29d;font-weight:800}
    #mjNewYearPopup .mjny-code-wrap strong{grid-column:1;font-size:20px;letter-spacing:.13em}
    #mjNewYearPopup .mjny-copy{grid-column:2;grid-row:1/3;border:0;border-radius:10px;padding:11px 12px;background:linear-gradient(135deg,#f7dfa0,#d5aa52);color:#18231e;font-size:9px;font-weight:900;cursor:pointer}
    #mjNewYearPopup small{display:block;margin:10px 0 15px;color:rgba(255,255,255,.55);font-size:9px;line-height:1.5}
    #mjNewYearPopup .mjny-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}
    #mjNewYearPopup .mjny-actions a{display:flex;align-items:center;justify-content:center;min-height:43px;padding:8px;border-radius:12px;text-decoration:none;font-size:11px;font-weight:850;color:#14231f;background:#f4d58e}
    #mjNewYearPopup .mjny-actions a+ a{background:rgba(255,255,255,.09);border:1px solid rgba(255,255,255,.2);color:#fff}
    #mjNewYearPopup .mjny-later{margin-top:13px;border:0;background:transparent;color:rgba(255,255,255,.55);font-size:11px;font-weight:700;padding:7px 14px;cursor:pointer}
    @media(max-width:420px){#mjNewYearPopup.mjny-overlay{padding:14px}#mjNewYearPopup .mjny-art{height:116px}#mjNewYearPopup .mjny-content{padding:2px 19px 19px}#mjNewYearPopup h2{font-size:26px}#mjNewYearPopup h2 strong{font-size:39px}}
    @media(prefers-reduced-motion:reduce){#mjNewYearPopup.mjny-overlay,#mjNewYearPopup .mjny-modal{transition:none}}
  `;
  (document.head || document.documentElement).appendChild(style);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, {once:true});
  else mount();
})();
