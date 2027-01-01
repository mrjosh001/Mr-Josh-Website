(function(){try{var s=document.createElement('script');s.src='/js/mj-theme.js';s.async=false;(document.head||document.documentElement).appendChild(s);}catch(e){}})();
/* MJHUB_S3_HOOK: Server 3 wiring + admin patch (each file is guarded and no-ops if anything is missing) */
(function(){try{
  var p=location.pathname,page=p.split('/').filter(Boolean).pop()||'',q=new URLSearchParams(location.search),oid=q.get('order_id')||'';
  var isUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(oid);
  // New Server 3 orders must open the Server 3 number page, never Server 1's.
  if(/\/mj-sms-number(\.html)?$/i.test(p)&&isUuid){location.replace('mj-sms-s3-number.html'+location.search);return;}
  function load(src){var s=document.createElement('script');s.src=src;s.defer=true;(document.head||document.documentElement).appendChild(s);}
  load('/js/mj-notifications.js');
  load('/js/mj-new-year-campaign.js?v=20270101');
  if (/^(dashboard|deposit|esim-orders|esim-plan-pricing|esim|mj-boosters-history|mj-boosters|mj-logs|mj-mails-orders|mj-mails|mj-orders|mj-sms-choose-server|mj-sms-history|mj-sms-number|mj-sms-rent-number|mj-sms-rent|mj-sms-s3-number|mj-sms-s3|mj-sms-usa-number|mj-sms-usa-rent|mj-sms-vsrent|mj-sms|mj-sms2-number|mj-sms2|mj-sms3-number|mj-sms3|mj-telegram-history|mj-telegram|referral)(\.html)?$/i.test(page)) load('/js/mj-floating-help.js');
  load('/js/mj-pull-refresh.js?v=20261227-boosters');
  if(/\/(admin|sub-admin)(\.html)?\/?$/i.test(p)) load('/js/admin-sms-patch.js');
  if(/\/admin(\.html)?\/?$/i.test(p)) load('/js/admin-vsrent-ui.js');
  if(/\/mj-sms(-s3|-history)?(\.html)?$/i.test(p)||/\/dashboard(\.html)?$/i.test(p)) load('/js/s3-fix.js');
}catch(e){}})();
/**
 * MJ Hub page loader — overlay from click until next page ready
 * Does not hang: navigates after one paint frame (max 80ms fallback).
 */
(function () {
  if (window.__mjPageLoader) return;
  window.__mjPageLoader = true;

  var STYLE_ID = 'mj-page-loader-style';
  var OVERLAY_ID = 'mj-page-loader';
  var PATH = 'M 16 32 C 16 16, 36 16, 48 32 C 60 48, 80 48, 80 32 C 80 16, 60 16, 48 32 C 36 48, 16 48, 16 32';
  var navigating = false;
  var navTimer = null;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      '#'+OVERLAY_ID+'{position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;',
      'background:rgba(5,7,13,.55);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);',
      'opacity:0;visibility:hidden;pointer-events:none;transition:opacity .28s ease}',
      '#'+OVERLAY_ID+'.is-on{opacity:1;visibility:visible;pointer-events:auto}',
      '#'+OVERLAY_ID+' .mj-inf{position:relative;width:120px;height:64px}',
      '#'+OVERLAY_ID+' .mj-inf::before{content:"";position:absolute;left:50%;top:50%;width:140px;height:140px;transform:translate(-50%,-50%);border-radius:50%;background:radial-gradient(circle,rgba(124,58,237,.4) 0%,rgba(56,189,248,.15) 40%,transparent 70%);animation:mjBloom 1.6s ease-in-out infinite;pointer-events:none}',
      '#'+OVERLAY_ID+' .mj-inf svg{position:relative;z-index:1;display:block;width:120px;height:64px;overflow:visible}',
      '#'+OVERLAY_ID+' .mj-track{fill:none;stroke:rgba(167,139,250,.25);stroke-width:3.5;stroke-linecap:round;stroke-linejoin:round}',
      '#'+OVERLAY_ID+' .mj-beam{fill:none;stroke:#e9d5ff;stroke-width:3.5;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:28 200;filter:drop-shadow(0 0 4px #c084fc) drop-shadow(0 0 12px #22d3ee);animation:mjBeam 1.15s linear infinite}',
      '#'+OVERLAY_ID+' .mj-lbl{position:relative;z-index:1;font:500 12px system-ui,sans-serif;letter-spacing:.2em;color:rgba(226,232,240,.85);text-transform:lowercase}',
      '.mj-click-press{animation:mjClickPress 180ms cubic-bezier(.2,.8,.2,1) both!important;transform-origin:center}',
      '@keyframes mjClickPress{0%{transform:scale(1)}45%{transform:scale(.965)}100%{transform:scale(1)}}',
      '@keyframes mjBeam{to{stroke-dashoffset:-228}}',
      '@keyframes mjBloom{0%,100%{opacity:.55;transform:translate(-50%,-50%) scale(1)}50%{opacity:1;transform:translate(-50%,-50%) scale(1.08)}}',
      '@media (prefers-reduced-motion:reduce){.mj-click-press{animation:none!important}#'+OVERLAY_ID+' .mj-beam{animation:none;stroke-dasharray:none}#'+OVERLAY_ID+' .mj-inf::before{animation:none}}'
    ].join('');
    var s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = css;
    (document.head || document.documentElement).appendChild(s);
  }

  function ensureOverlay() {
    injectStyle();
    var el = document.getElementById(OVERLAY_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = OVERLAY_ID;
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.innerHTML =
      '<div class="mj-inf" aria-hidden="true"><svg viewBox="0 0 96 64" width="120" height="64">' +
      '<path class="mj-track" d="'+PATH+'"/>' +
      '<path class="mj-beam" d="'+PATH+'"/>' +
      '</svg></div><div class="mj-lbl">loading</div>';
    (document.body || document.documentElement).appendChild(el);
    return el;
  }

  function show() {
    var el = ensureOverlay();
    el.classList.add('is-on');
    try { sessionStorage.setItem('mj_nav_loading', '1'); } catch (e) {}
  }

  function hide() {
    var el = document.getElementById(OVERLAY_ID);
    if (el) el.classList.remove('is-on');
    try { sessionStorage.removeItem('mj_nav_loading'); } catch (e) {}
  }

  function sameOrigin(url) {
    try { return new URL(url, location.href).origin === location.origin; }
    catch (e) { return false; }
  }

  function isInternalNav(a) {
    if (!a || a.tagName !== 'A') return false;
    if (a.hasAttribute('download')) return false;
    if (a.target && a.target !== '' && a.target !== '_self') return false;
    var href = a.getAttribute('href');
    if (!href || href.charAt(0) === '#') return false;
    if (/^(mailto:|tel:|javascript:)/i.test(href)) return false;
    if (!sameOrigin(href)) return false;
    try {
      var u = new URL(href, location.href);
      if (u.pathname === location.pathname && u.search === location.search) return false;
    } catch (e) {}
    return true;
  }

  function navigateTo(url) {
    if (navTimer) clearTimeout(navTimer);
    navigating = true;
    show();
    var gone = false;
    function leave() {
      if (gone) return;
      gone = true;
      try { window.location.href = url; } catch (e) {
        navigating = false;
        hide();
      }
    }
    requestAnimationFrame(function () { leave(); });
    navTimer = setTimeout(leave, 80); /* never hang if rAF stalls */
  }

  // Site-wide click press animation only. No vibration/haptics are triggered.
  var PRESS_SELECTOR = 'button:not(:disabled), a, [role="button"], .product-card, .country-card, .service-card, .server-card, .card, .quick-action, .action-btn, .menu-item, .list-item, .order-card, .sms-card, .server-option, .country-item, .service-item';
  document.addEventListener('click', function (e) {
    var target = e.target && e.target.closest ? e.target.closest(PRESS_SELECTOR) : null;
    if (target && !target.hasAttribute('disabled') && !target.getAttribute('aria-disabled') && !target.closest('#'+OVERLAY_ID)) {
      target.classList.remove('mj-click-press');
      void target.offsetWidth;
      target.classList.add('mj-click-press');
      target.addEventListener('animationend', function done() {
        target.classList.remove('mj-click-press');
        target.removeEventListener('animationend', done);
      });
    }
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!isInternalNav(a)) return;
    e.preventDefault();
    var go = a.href;
    try {
      var code = localStorage.getItem('mjhub_ref_code') || sessionStorage.getItem('mjhub_ref_code') || '';
      if (code && /auth\.html|\/auth/i.test(go)) {
        var u = new URL(go, location.href);
        if (!u.searchParams.get('ref')) u.searchParams.set('ref', code);
        go = u.toString();
      }
    } catch (err) {}
    navigateTo(go);
  }, true);

  window.addEventListener('pagehide', function () {
    try { sessionStorage.setItem('mj_nav_loading', '1'); } catch (e) {}
  });

  try {
    var _assign = window.location.assign.bind(window.location);
    var _replace = window.location.replace.bind(window.location);
    window.location.assign = function (url) {
      if (sameOrigin(String(url))) { navigateTo(String(url)); return; }
      return _assign(url);
    };
    window.location.replace = function (url) {
      if (sameOrigin(String(url))) {
        if (navTimer) clearTimeout(navTimer);
        navigating = true;
        show();
        var u = String(url);
        var gone = false;
        function leave() {
          if (gone) return;
          gone = true;
          _replace(u);
        }
        requestAnimationFrame(leave);
        setTimeout(leave, 80);
        return;
      }
      return _replace(url);
    };
  } catch (e) {}

  function hideWhenReady() {
    navigating = false;
    setTimeout(hide, 30);
  }
  window.addEventListener('load', hideWhenReady);
  document.addEventListener('DOMContentLoaded', hideWhenReady);
  if (document.readyState === 'complete' || document.readyState === 'interactive') hideWhenReady();
  setTimeout(hideWhenReady, 500);

  try {
    if (sessionStorage.getItem('mj_nav_loading') === '1') show();
  } catch (e) {}

  window.mjShowPageLoader = show;
  window.mjHidePageLoader = function () { navigating = false; hide(); };

  try {
    if (!window.__mjLogoBg) {
      var ls = document.createElement('script');
      ls.src = '/js/mj-logo-bg.js';
      ls.defer = true;
      (document.head || document.documentElement).appendChild(ls);
    }
  } catch (e) {}
})();
