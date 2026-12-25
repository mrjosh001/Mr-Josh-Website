(function () {
  'use strict';

  var path = window.location.pathname || '/';
  var page = path.split('/').filter(Boolean).pop() || '';
  var isDashboard = page === 'dashboard' || page === 'dashboard.html';

  // The dashboard already has its full support widget. Only handle deep-links here.
  if (isDashboard) {
    var params;
    try { params = new URLSearchParams(window.location.search); } catch (_) { return; }
    var action = params.get('openSupport') === '1' ? 'support' : (params.get('openHelp') === '1' ? 'help' : '');
    if (!action) return;

    var attempts = 0;
    function openRequestedDestination() {
      attempts += 1;
      if (action === 'support' && typeof window.openMjSupportPanel === 'function') {
        window.openMjSupportPanel();
      } else if (action === 'help' && typeof window.switchSection === 'function' && typeof window.openProfileSubview === 'function') {
        window.switchSection('profile');
        window.setTimeout(function () { window.openProfileSubview('help'); }, 160);
      } else if (attempts < 30) {
        window.setTimeout(openRequestedDestination, 150);
        return;
      } else {
        return;
      }

      try {
        var clean = new URL(window.location.href);
        clean.searchParams.delete('openSupport');
        clean.searchParams.delete('openHelp');
        window.history.replaceState({}, '', clean.pathname + clean.search + clean.hash);
      } catch (_) {}
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { window.setTimeout(openRequestedDestination, 180); }, { once: true });
    } else {
      window.setTimeout(openRequestedDestination, 180);
    }
    return;
  }

  // This script is loaded only on customer account/service pages.
  if (document.getElementById('support-widget') || document.getElementById('mj-page-help-widget')) return;

  var style = document.createElement('style');
  style.id = 'mj-page-help-style';
  style.textContent = [
    '#mj-page-help-widget{position:fixed;right:16px;bottom:96px;z-index:99999;font-family:inherit;isolation:isolate;touch-action:none;user-select:none;-webkit-user-select:none}',
    '#mj-page-help-widget *{box-sizing:border-box}',
    '#mj-page-help-widget .mj-page-help-toggle{width:56px;height:56px;border:0;border-radius:50%;display:flex;align-items:center;justify-content:center;gap:7px;position:relative;background:linear-gradient(135deg,var(--primary,#3b82f6),var(--primary-strong,#2563eb));color:#fff;box-shadow:0 10px 28px rgba(37,99,235,.38);cursor:grab;touch-action:none;font:700 14px system-ui,sans-serif;transition:box-shadow .18s ease}',
    '#mj-page-help-widget .mj-page-help-toggle:active{cursor:grabbing}',
    '#mj-page-help-widget .mj-page-help-toggle:hover{transform:translateY(-2px);box-shadow:0 14px 32px rgba(37,99,235,.46)}',
    '#mj-page-help-widget .mj-page-help-toggle:focus-visible,#mj-page-help-widget a:focus-visible{outline:3px solid #93c5fd;outline-offset:3px}',
    '#mj-page-help-widget .mj-page-help-toggle i{font-size:20px}',
    '#mj-page-help-widget .mj-page-help-label{position:absolute;right:0;top:-7px;padding:3px 7px;border-radius:8px;background:#ef4444;color:#fff;font-size:9px;font-weight:800;line-height:1.2}',
    '#mj-page-help-widget .mj-page-help-popup{display:none;position:absolute;right:0;bottom:68px;width:292px;max-width:calc(100vw - 28px);overflow:hidden;border:1px solid var(--border,rgba(148,163,184,.25));border-radius:18px;background:var(--card,var(--bg,#111827));color:var(--text,var(--text-main,#fff));box-shadow:0 20px 55px rgba(0,0,0,.28);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px)}',
    '#mj-page-help-widget.is-open .mj-page-help-popup{display:block;animation:mjPageHelpIn .18s ease-out}',
    '#mj-page-help-widget .mj-page-help-head{padding:16px 16px 13px;background:linear-gradient(145deg,rgba(59,130,246,.2),rgba(29,78,216,.08));border-bottom:1px solid var(--border,rgba(148,163,184,.2))}',
    '#mj-page-help-widget .mj-page-help-head h3{margin:0;font-size:15px;font-weight:800;color:inherit}',
    '#mj-page-help-widget .mj-page-help-head p{margin:4px 0 0;font-size:11px;opacity:.72}',
    '#mj-page-help-widget .mj-page-help-status{display:flex;align-items:center;gap:7px;margin-top:10px;font-size:11px;opacity:.8}',
    '#mj-page-help-widget .mj-page-help-dot{width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.17)}',
    '#mj-page-help-widget .mj-page-help-links{padding:8px;display:grid;gap:5px}',
    '#mj-page-help-widget .mj-page-help-links a{display:flex;align-items:center;gap:11px;padding:11px 10px;border:1px solid transparent;border-radius:12px;color:inherit;text-decoration:none;transition:background .15s,border-color .15s}',
    '#mj-page-help-widget .mj-page-help-links a:hover{background:rgba(59,130,246,.09);border-color:rgba(59,130,246,.22)}',
    '#mj-page-help-widget .mj-page-help-icon{width:36px;height:36px;flex:0 0 36px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:rgba(59,130,246,.13);color:var(--primary,#3b82f6);font-size:16px}',
    '#mj-page-help-widget .mj-page-help-icon.whatsapp{background:rgba(34,197,94,.13);color:#22c55e}',
    '#mj-page-help-widget .mj-page-help-icon.telegram{background:rgba(14,165,233,.13);color:#0ea5e9}',
    '#mj-page-help-widget .mj-page-help-copy{min-width:0;display:grid;gap:2px}',
    '#mj-page-help-widget .mj-page-help-copy strong{font-size:12px;font-weight:750;line-height:1.3}',
    '#mj-page-help-widget .mj-page-help-copy small{font-size:10px;opacity:.68;line-height:1.35}',
    '@keyframes mjPageHelpIn{from{opacity:0;transform:translateY(7px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}',
    '@media(max-width:480px){#mj-page-help-widget{right:12px;bottom:88px}#mj-page-help-widget .mj-page-help-toggle{width:52px;height:52px}}',
    '@media(prefers-reduced-motion:reduce){#mj-page-help-widget *{animation:none!important;transition:none!important}}'
  ].join('');
  (document.head || document.documentElement).appendChild(style);

  var widget = document.createElement('div');
  widget.id = 'mj-page-help-widget';
  widget.innerHTML =
    '<div class="mj-page-help-popup" id="mj-page-help-popup" role="dialog" aria-label="MJ Hub support options">' +
      '<div class="mj-page-help-head"><h3>MJ Hub Support</h3><p>In-app desk · WhatsApp · Telegram</p><div class="mj-page-help-status"><span class="mj-page-help-dot"></span><span>Online · usually replies within a few hours</span></div></div>' +
      '<nav class="mj-page-help-links" aria-label="Support channels">' +
        '<a href="#in-app-support" data-mj-open-support="1" aria-label="Open in-app chat"><span class="mj-page-help-icon"><i class="fa-solid fa-comments" aria-hidden="true"></i></span><span class="mj-page-help-copy"><strong>In-app chat</strong><small>Message our team here</small></span></a>' +
        '<a href="https://wa.me/2347026502927?text=Hello%20Admin%2C%20I%27ve%20a%20complain%20%2F%20enquiry%20on%20MJ%20Hub" target="_blank" rel="noopener noreferrer"><span class="mj-page-help-icon whatsapp"><i class="fa-brands fa-whatsapp" aria-hidden="true"></i></span><span class="mj-page-help-copy"><strong>WhatsApp</strong><small>Chat with support</small></span></a>' +
        '<a href="https://t.me/mj_hub_tg" target="_blank" rel="noopener noreferrer"><span class="mj-page-help-icon telegram"><i class="fa-brands fa-telegram" aria-hidden="true"></i></span><span class="mj-page-help-copy"><strong>Telegram</strong><small>Community &amp; support</small></span></a>' +
        '<a href="/dashboard.html?openHelp=1" aria-label="Open help centre"><span class="mj-page-help-icon"><i class="fa-solid fa-circle-question" aria-hidden="true"></i></span><span class="mj-page-help-copy"><strong>Help centre</strong><small>FAQs, policies &amp; guides</small></span></a>' +
      '</nav>' +
    '</div>' +
    '<button class="mj-page-help-toggle" type="button" aria-label="Open support" aria-expanded="false" aria-controls="mj-page-help-popup"><i class="fa-solid fa-headset" aria-hidden="true"></i><span class="mj-page-help-label">Help</span></button>';
  (document.body || document.documentElement).appendChild(widget);

  var supportScriptPromise = null;
  function openInPageSupport() {
    close();
    if (typeof window.openMjSupportPanel === 'function' && document.getElementById('mjSupportPanel')) {
      window.openMjSupportPanel();
      return;
    }
    if (!supportScriptPromise) {
      supportScriptPromise = new Promise(function (resolve, reject) {
        var existing = document.querySelector('script[data-mj-support-chat]');
        if (existing) {
          if (window.__mjSharedSupportReady && document.getElementById('mjSupportPanel')) { resolve(); return; }
          existing.addEventListener('load', resolve, { once: true });
          existing.addEventListener('error', reject, { once: true });
          return;
        }
        var script = document.createElement('script');
        script.src = '/js/mj-support-chat.js';
        script.async = true;
        script.dataset.mjSupportChat = '1';
        script.onload = resolve;
        script.onerror = reject;
        (document.head || document.documentElement).appendChild(script);
      });
    }
    supportScriptPromise.then(function () {
      var attempts = 0;
      (function openWhenReady() {
        if (typeof window.openMjSupportPanel === 'function' && document.getElementById('mjSupportPanel')) {
          window.openMjSupportPanel();
        } else if (++attempts < 30) {
          window.setTimeout(openWhenReady, 100);
        } else {
          console.error('[MJ support] Shared support panel did not initialize.');
        }
      })();
    }).catch(function (error) {
      console.error('[MJ support] Could not load in-page support.', error);
    });
  }

  widget.querySelector('[data-mj-open-support]').addEventListener('click', function (event) {
    event.preventDefault();
    event.stopPropagation();
    openInPageSupport();
  });

  var toggle = widget.querySelector('.mj-page-help-toggle');
  function close() {
    widget.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', 'Open support');
  }
  // Match the dashboard support control: drag with mouse or touch, clamp to viewport.
  var dragging = false;
  var moved = false;
  var startX = 0, startY = 0, originX = 0, originY = 0;
  var activePointer = null;

  toggle.addEventListener('pointerdown', function (event) {
    if (event.button !== undefined && event.button !== 0) return;
    dragging = true;
    moved = false;
    activePointer = event.pointerId;
    var rect = widget.getBoundingClientRect();
    startX = event.clientX;
    startY = event.clientY;
    originX = rect.left;
    originY = rect.top;
    widget.style.left = originX + 'px';
    widget.style.top = originY + 'px';
    widget.style.right = 'auto';
    widget.style.bottom = 'auto';
    widget.style.transition = 'none';
    try { toggle.setPointerCapture(event.pointerId); } catch (_) {}
    event.preventDefault();
  });

  toggle.addEventListener('pointermove', function (event) {
    if (!dragging || event.pointerId !== activePointer) return;
    var dx = event.clientX - startX;
    var dy = event.clientY - startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      moved = true;
      widget.classList.remove('is-open');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-label', 'Open support');
    }
    if (!moved) return;
    var maxX = Math.max(4, window.innerWidth - widget.offsetWidth - 4);
    var maxY = Math.max(4, window.innerHeight - widget.offsetHeight - 4);
    widget.style.left = Math.max(4, Math.min(originX + dx, maxX)) + 'px';
    widget.style.top = Math.max(4, Math.min(originY + dy, maxY)) + 'px';
  });

  function finishDrag(event) {
    if (!dragging || (event && event.pointerId !== activePointer)) return;
    dragging = false;
    activePointer = null;
    widget.style.transition = '';
    if (moved) {
      toggle.dataset.dragged = '1';
      window.setTimeout(function () { delete toggle.dataset.dragged; }, 120);
    }
  }
  toggle.addEventListener('pointerup', finishDrag);
  toggle.addEventListener('pointercancel', finishDrag);
  window.addEventListener('resize', function () {
    if (dragging || !widget.style.left || !widget.style.top) return;
    var rect = widget.getBoundingClientRect();
    widget.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - widget.offsetWidth - 4)) + 'px';
    widget.style.top = Math.max(4, Math.min(rect.top, window.innerHeight - widget.offsetHeight - 4)) + 'px';
  });

  toggle.addEventListener('click', function (event) {
    event.stopPropagation();
    if (toggle.dataset.dragged === '1') return;
    var open = widget.classList.toggle('is-open');
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.setAttribute('aria-label', open ? 'Close support' : 'Open support');
  });
  document.addEventListener('pointerdown', function (event) {
    if (!widget.contains(event.target)) close();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') close();
  });
})();
