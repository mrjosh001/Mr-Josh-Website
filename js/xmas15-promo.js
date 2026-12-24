(function () {
  'use strict';
  // Christmas offer starts on 25 December 2026 in Nigeria (WAT).
  // It remains active until the promotion is manually retired.
  function nigeriaDateKey() {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date());
    } catch (_) {
      return new Date().toISOString().slice(0, 10);
    }
  }
  if (nigeriaDateKey() < '2026-12-25') return;
  if (document.getElementById('mj-xmas15-overlay')) return;

  var style = document.createElement('style');
  style.id = 'mj-xmas15-style';
  style.textContent = `
    #mj-xmas15-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(3,8,20,.76);backdrop-filter:blur(9px);-webkit-backdrop-filter:blur(9px);animation:mjXmasFade .22s ease}
    #mj-xmas15-modal{position:relative;overflow:hidden;width:min(100%,430px);border:1px solid rgba(255,255,255,.18);border-radius:25px;padding:32px 25px 25px;text-align:center;color:#fff;background:radial-gradient(circle at 50% -15%,rgba(255,255,255,.2),transparent 42%),linear-gradient(145deg,#102f27 0%,#071b20 48%,#101c35 100%);box-shadow:0 28px 90px rgba(0,0,0,.5);font-family:inherit}
    #mj-xmas15-modal:before,#mj-xmas15-modal:after{content:"✦  ·  ✧  ·  ✦";position:absolute;color:rgba(255,255,255,.35);font-size:17px;letter-spacing:9px;pointer-events:none}
    #mj-xmas15-modal:before{top:16px;left:15px}#mj-xmas15-modal:after{right:15px;bottom:13px}
    #mj-xmas15-close{position:absolute;right:13px;top:12px;width:34px;height:34px;border:1px solid rgba(255,255,255,.2);border-radius:50%;background:rgba(255,255,255,.1);color:#fff;font-size:22px;line-height:1;cursor:pointer}
    #mj-xmas15-kicker{display:inline-flex;align-items:center;gap:7px;padding:7px 11px;border:1px solid rgba(255,255,255,.2);border-radius:999px;background:rgba(255,255,255,.09);font-size:10px;font-weight:800;letter-spacing:1.6px;text-transform:uppercase;color:#d9f99d}
    #mj-xmas15-modal h2{margin:19px 0 8px;font-size:clamp(29px,8vw,39px);line-height:1.08;font-weight:900;letter-spacing:-1.3px}
    #mj-xmas15-modal h2 span{display:block;color:#fcd77b}
    #mj-xmas15-modal p{margin:0 auto;max-width:320px;color:rgba(255,255,255,.78);font-size:14px;line-height:1.6}
    #mj-xmas15-codewrap{display:flex;align-items:center;justify-content:center;gap:10px;margin:22px auto 15px;padding:12px 13px;max-width:280px;border:1px dashed rgba(252,215,123,.8);border-radius:13px;background:rgba(255,255,255,.08)}
    #mj-xmas15-code{font-size:23px;font-weight:900;letter-spacing:2px;color:#ffe6a6}
    #mj-xmas15-copy{border:0;border-radius:9px;padding:9px 12px;background:#f7d47e;color:#17251d;font-size:11px;font-weight:900;cursor:pointer}
    #mj-xmas15-cta{display:block;width:100%;border:0;border-radius:13px;padding:14px 16px;background:linear-gradient(100deg,#f7d47e,#f2bd55);color:#18251d;font-size:14px;font-weight:900;cursor:pointer}
    #mj-xmas15-foot{margin-top:13px!important;font-size:11px!important;color:rgba(255,255,255,.55)!important}
    @keyframes mjXmasFade{from{opacity:0}to{opacity:1}}
    @media(prefers-reduced-motion:reduce){#mj-xmas15-overlay{animation:none}}
  `;
  document.head.appendChild(style);

  var overlay = document.createElement('div');
  overlay.id = 'mj-xmas15-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'mj-xmas15-title');
  overlay.innerHTML = '<section id="mj-xmas15-modal"><button id="mj-xmas15-close" type="button" aria-label="Close promotion">×</button><div id="mj-xmas15-kicker">🎄 Christmas special</div><h2 id="mj-xmas15-title">A little gift.<span>15% OFF</span></h2><p>Celebrate Christmas with 15% off your MJ HUB purchase. Enter the code below at checkout.</p><div id="mj-xmas15-codewrap"><strong id="mj-xmas15-code">Xmas15</strong><button id="mj-xmas15-copy" type="button">COPY CODE</button></div><button id="mj-xmas15-cta" type="button">Got it, let’s shop</button><p id="mj-xmas15-foot">Merry Christmas from MJ HUB 🎁</p></section>';
  document.body.appendChild(overlay);

  function close() { overlay.remove(); }
  overlay.querySelector('#mj-xmas15-close').addEventListener('click', close);
  overlay.querySelector('#mj-xmas15-cta').addEventListener('click', close);
  overlay.addEventListener('click', function (event) { if (event.target === overlay) close(); });
  document.addEventListener('keydown', function onKey(event) {
    if (event.key === 'Escape' && document.getElementById('mj-xmas15-overlay')) {
      close();
      document.removeEventListener('keydown', onKey);
    }
  });
  overlay.querySelector('#mj-xmas15-copy').addEventListener('click', function () {
    var button = this;
    function copied() { button.textContent = 'COPIED ✓'; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText('Xmas15').then(copied).catch(function () {
        button.textContent = 'CODE: Xmas15';
      });
    } else {
      button.textContent = 'CODE: Xmas15';
    }
  });
})();
