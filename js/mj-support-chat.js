/* Shared MJ HUB customer support chat. Reuses the dashboard's existing ticket/message workflow. */
(function(){
'use strict';
if(window.__mjSharedSupportReady) return;
window.__mjSharedSupportReady=true;

function boot(){
  if(document.getElementById('mjSupportPanel')) return;
  if(!window.supabase){
    var lib=document.createElement('script');
    lib.src='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    lib.onload=boot;
    lib.onerror=function(){console.error('[MJ support] Supabase library failed to load');};
    document.head.appendChild(lib);
    return;
  }

  var style=document.createElement('style');
  style.id='mj-shared-support-style';
  style.textContent="\n.mj-support-panel{display:none;position:fixed;z-index:10050;right:16px;bottom:90px;width:min(460px,calc(100vw - 28px));height:min(720px,calc(100dvh - 112px));min-height:480px;background:var(--card,var(--elevated,#10141d));color:var(--text,#f8fafc);border:1px solid var(--glass-border,var(--border,rgba(148,163,184,.2)));border-radius:24px;box-shadow:0 28px 90px rgba(0,0,0,.48);backdrop-filter:blur(28px) saturate(1.5);-webkit-backdrop-filter:blur(28px) saturate(1.5);flex-direction:column;overflow:hidden}\n.mj-support-panel.open{display:flex;animation:mjSupportPanelIn .2s ease-out}\n@keyframes mjSupportPanelIn{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}\n.mj-support-panel-head{padding:20px 20px 17px;border-bottom:1px solid var(--border,rgba(148,163,184,.16));display:flex;align-items:center;justify-content:space-between;gap:12px;background:linear-gradient(145deg,rgba(59,130,246,.22),rgba(17,24,39,.08));position:relative}\n.mj-support-panel-head:after{content:'';position:absolute;left:20px;right:20px;bottom:0;height:1px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.14),transparent)}\n.mj-support-head-left{display:flex;align-items:center;gap:13px;min-width:0}\n.mj-support-agent{width:46px;height:46px;border-radius:15px;flex-shrink:0;background:linear-gradient(145deg,#6489ff,#3458ce);display:flex;align-items:center;justify-content:center;color:#fff;font-size:19px;box-shadow:0 9px 22px rgba(37,99,235,.28);border:1px solid rgba(255,255,255,.18)}\n.mj-support-panel-head h3{font-size:16px;font-weight:800;margin:0;letter-spacing:-.025em;color:var(--text,#fff)}\n.mj-support-panel-head p{font-size:11px;color:var(--muted,#9ca3af);margin:4px 0 0;display:flex;align-items:center;gap:7px}\n.mj-support-live-dot{width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.17);display:inline-block}\n.mj-support-head-actions{display:flex;gap:7px}\n.mj-support-panel-close{width:36px;height:36px;border-radius:12px;border:1px solid var(--border,rgba(148,163,184,.2));background:rgba(255,255,255,.055);color:var(--text,#fff);cursor:pointer;font-size:19px;display:flex;align-items:center;justify-content:center;transition:background .15s}\n.mj-support-panel-close:hover{background:rgba(255,255,255,.12)}\n.mj-support-tabs{display:flex;gap:7px;padding:12px 18px 0}\n.mj-support-tab{flex:1;padding:10px;border-radius:11px;border:1px solid var(--border,rgba(148,163,184,.16));background:rgba(255,255,255,.025);color:var(--muted,#9ca3af);font-size:12px;font-weight:750;cursor:pointer;font-family:inherit}\n.mj-support-tab.active{background:rgba(91,138,245,.14);color:var(--primary,#60a5fa);border-color:rgba(91,138,245,.35)}\n.mj-support-body{flex:1;min-height:0;display:flex;flex-direction:column}\n.mj-support-ticket-list{flex:1;overflow-y:auto;padding:17px 18px 20px;scrollbar-width:thin}\n.mj-support-status-row{display:flex;flex-wrap:wrap;align-items:center;gap:9px;font-size:12px;font-weight:750;color:var(--text,#fff);padding:13px 14px;border-radius:14px;background:rgba(52,211,153,.075);border:1px solid rgba(52,211,153,.18)}\n.mj-online-dot{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 0 4px rgba(52,211,153,.15)}\n.mj-support-eta{font-weight:550;color:var(--muted,#9ca3af);font-size:11px;margin-left:auto}\n.mj-support-ticket-list>p{font-size:13px!important;line-height:1.5;color:var(--muted,#9ca3af)!important;margin:17px 2px 11px!important}\n.mj-support-cats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:7px}\n.mj-cat-btn{min-width:0;padding:10px 5px;border:1px solid var(--glass-border,var(--border,rgba(148,163,184,.18)));background:rgba(91,138,245,.075);color:var(--text,#fff);font-size:11px;font-weight:750;border-radius:11px;cursor:pointer;font-family:inherit}\n.mj-cat-btn:hover{border-color:var(--primary,#60a5fa);background:rgba(91,138,245,.14)}\n.mj-support-actions{padding:10px 0;display:flex;flex-wrap:wrap;gap:7px;border-top:1px solid var(--border,rgba(148,163,184,.12))}\n.mj-support-actions button{padding:8px 12px;border-radius:999px;border:1px solid var(--border,rgba(148,163,184,.18));background:var(--bg,rgba(255,255,255,.04));color:var(--text,#fff);font-size:12px;font-weight:700;cursor:pointer;font-family:inherit}\n.mj-support-actions button.primary{background:var(--primary,#3b82f6);color:#fff;border-color:transparent}\n.mj-support-ticket-item{padding:14px;border:1px solid var(--border,rgba(148,163,184,.14));border-radius:14px;margin-bottom:9px;cursor:pointer;background:rgba(255,255,255,.025);transition:border-color .15s,background .15s}\n.mj-support-ticket-item:hover{border-color:var(--primary,#60a5fa);background:rgba(91,138,245,.07)}\n.mj-support-ticket-item .t-title{font-size:13px;font-weight:750;color:var(--text,#fff)}\n.mj-support-ticket-item .t-meta{font-size:11px;color:var(--muted,#9ca3af);margin-top:5px}\n.mj-support-chat-view{flex:1;min-height:0;display:none;flex-direction:column}\n.mj-support-chat-view.active{display:flex}\n.mj-support-messages{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;background:rgba(0,0,0,.09)}\n.mj-support-msg{max-width:86%;padding:12px 14px;border-radius:15px;font-size:13px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}\n.mj-support-msg.bot{align-self:flex-start;background:var(--card2,#202938);border-bottom-left-radius:5px}\n.mj-support-msg.user{align-self:flex-end;background:var(--primary,#3b82f6);color:#fff;border-bottom-right-radius:5px}\n.mj-support-msg.sys{align-self:center;background:transparent;color:var(--muted,#9ca3af);font-size:12px;text-align:center;max-width:95%}\n.mj-support-receipt{display:block;margin-top:5px;text-align:right;font-size:10px;line-height:1.2;color:rgba(255,255,255,.72)}\n.mj-support-receipt.read{color:#dbeafe;font-weight:800}\n.mj-support-receipt.sent{color:rgba(255,255,255,.6)}\n.mj-support-compose{display:flex;gap:8px;padding:12px 14px;border-top:1px solid var(--border,rgba(148,163,184,.15));background:var(--card,var(--elevated,#10141d))}\n.mj-support-compose input[type=text]{flex:1;min-width:0;padding:12px 13px;border-radius:12px;border:1px solid var(--border,rgba(148,163,184,.2));background:var(--bg,rgba(255,255,255,.05));color:var(--text,#fff);font:inherit;font-size:13px;outline:none}\n.mj-support-compose input[type=text]:focus{border-color:var(--primary,#60a5fa)}\n.mj-support-compose button[type=submit]{padding:0 16px;border:0;border-radius:11px;background:var(--primary,#3b82f6);color:#fff;font-size:12px;font-weight:800;cursor:pointer}\n.mj-support-compose .mj-attach-btn{width:42px;flex:0 0 42px;border:1px solid var(--border,rgba(148,163,184,.18));border-radius:11px;background:transparent;color:var(--text,#fff);font-size:17px}\n@media(max-width:600px){.mj-support-panel{right:8px;bottom:8px;width:calc(100vw - 16px);height:calc(100dvh - 16px);min-height:0;border-radius:23px}.mj-support-panel-head{padding:21px 18px 17px}.mj-support-tabs{padding:12px 14px 0}.mj-support-ticket-list{padding:15px 14px 18px}.mj-support-cats{grid-template-columns:repeat(3,minmax(0,1fr))}.mj-support-eta{width:100%;margin-left:16px}.mj-support-compose{padding-bottom:max(12px,env(safe-area-inset-bottom))}}\n@media(prefers-reduced-motion:reduce){.mj-support-panel,.mj-support-panel *{animation:none!important;transition:none!important}}\n";
  document.head.appendChild(style);

  var markup="<div id=\"mjSupportPanel\" class=\"mj-support-panel\" aria-hidden=\"true\">\n  <div class=\"mj-support-panel-head\">\n    <div class=\"mj-support-head-left\">\n      <div class=\"mj-support-agent\"><i class=\"fa-solid fa-headset\"></i></div>\n      <div>\n        <h3>MJ Hub Support</h3>\n        <p id=\"mjSupportStatus\"><span class=\"mj-support-live-dot\"></span> Online · replies in a few hours</p>\n      </div>\n    </div>\n    <div class=\"mj-support-head-actions\">\n      <button type=\"button\" class=\"mj-support-panel-close\" onclick=\"mjSupportToggleExpand()\" aria-label=\"Expand chat\">⤢</button>\n      <button type=\"button\" class=\"mj-support-panel-close\" onclick=\"closeMjSupportPanel()\" aria-label=\"Close\">×</button>\n    </div>\n  </div>\n  <div class=\"mj-support-tabs\">\n    <button type=\"button\" class=\"mj-support-tab active\" id=\"mjTabNew\" onclick=\"mjSupportShowTab('new')\">New chat</button>\n    <button type=\"button\" class=\"mj-support-tab\" id=\"mjTabPrev\" onclick=\"mjSupportShowTab('prev')\">Previous</button>\n  </div>\n  <div class=\"mj-support-body\">\n    <div id=\"mjSupportHome\" class=\"mj-support-ticket-list\">\n      <div class=\"mj-support-status-row\">\n        <span class=\"mj-online-dot\"></span>\n        <span>Support desk online</span>\n        <span class=\"mj-support-eta\">Usually replies within a few hours</span>\n      </div>\n      <p style=\"font-size:13px;color:var(--muted);margin:10px 0 8px;\">Choose a topic or start a new chat. Keep your Customer ID ready.</p>\n      <div class=\"mj-support-cats\">\n        <button type=\"button\" class=\"mj-cat-btn\" onclick=\"mjSupportStartNew('Deposit / payment')\">Deposit</button>\n        <button type=\"button\" class=\"mj-cat-btn\" onclick=\"mjSupportStartNew('Order issue')\">Order</button>\n        <button type=\"button\" class=\"mj-cat-btn\" onclick=\"mjSupportStartNew('SMS number')\">SMS</button>\n        <button type=\"button\" class=\"mj-cat-btn\" onclick=\"mjSupportStartNew('Account')\">Account</button>\n        <button type=\"button\" class=\"mj-cat-btn\" onclick=\"mjSupportStartNew('Other')\">Other</button>\n      </div>\n      <button type=\"button\" class=\"mj-support-actions\" style=\"width:100%;display:block;padding:0;border:none;background:none;margin-top:10px;\" onclick=\"mjSupportStartNew()\">\n        <span style=\"display:block;width:100%;padding:14px;border-radius:14px;background:var(--primary);color:#fff;font-weight:800;font-size:13px;text-align:center;\">Start new chat</span>\n      </button>\n      <a href=\"support.html\" style=\"display:block;text-align:center;margin-top:10px;font-size:12px;font-weight:700;color:var(--primary);text-decoration:none;\">Open full Support Desk →</a>\n      <div id=\"mjPrevTicketList\" style=\"margin-top:12px;\"></div>\n    </div>\n    <div id=\"mjSupportChat\" class=\"mj-support-chat-view\">\n      <div style=\"padding:8px 12px;font-size:12px;\">\n        <button type=\"button\" onclick=\"mjSupportShowTab('home')\" style=\"background:none;border:none;color:var(--primary);font-weight:700;cursor:pointer;font-family:inherit;padding:0;\">← Back</button>\n        <span id=\"mjChatTicketLabel\" style=\"color:var(--muted);margin-left:8px;\"></span>\n      </div>\n      <div class=\"mj-support-messages\" id=\"mjSupportMessages\"></div>\n      <div class=\"mj-support-actions\" id=\"mjSupportQuickActions\"></div>\n      <form class=\"mj-support-compose\" onsubmit=\"return mjSupportSend(event)\">\n        <input type=\"file\" id=\"mjSupportFiles\" accept=\"image/*\" multiple hidden>\n        <button type=\"button\" class=\"mj-attach-btn\" onclick=\"document.getElementById('mjSupportFiles').click()\" aria-label=\"Attach image\">📎</button>\n        <input type=\"text\" id=\"mjSupportInput\" placeholder=\"Type your message…\" maxlength=\"1000\" autocomplete=\"off\">\n        <button type=\"submit\">Send</button>\n      </form>\n    </div>\n  </div>\n</div>\n";
  document.body.insertAdjacentHTML('beforeend',markup);

  var URL='https://atczodlljmlayvldxfmv.supabase.co';
  var KEY="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF0Y3pvZGxsam1sYXl2bGR4Zm12Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUwNzUyMzgsImV4cCI6MjEwMDY1MTIzOH0.ufthD-p7BmeD_B7xyuMM6PNPL8DmcL4AtRYgg-MuoLI";
  window.mjSupportClient=window.supabase.createClient(URL,KEY,{
    auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:false,storage:(function(){
      try{
        var ua=String(navigator.userAgent||'');
        var mobile=/Android|iPhone|iPad|iPod/i.test(ua)||(navigator.platform==='MacIntel'&&Number(navigator.maxTouchPoints||0)>1);
        if(!mobile)return window.sessionStorage;
        var key='sb-atczodlljmlayvldxfmv-auth-token';
        if(!localStorage.getItem(key)){var legacy=sessionStorage.getItem(key);if(legacy){try{var parsed=JSON.parse(legacy);if(parsed&&parsed.access_token&&parsed.refresh_token)localStorage.setItem(key,legacy);}catch(e){}}}
        return window.localStorage;
      }catch(e){return window.localStorage;}
    })()}
  });

/* ===== In-page MJ Support Panel (standalone, connected to Supabase) ===== */
window._mjSup = {
  ticketId: null,
  channel: null,
  step: 'bot', // bot | human
  human: false,
  faqAsked: false
};

window.openMjSupportPanel = function(opts) {
  opts = opts || {};
  if (!opts.ticketId) {
    try { opts.ticketId = new URLSearchParams(window.location.search).get('supportTicket'); } catch (e) {}
  }
  var p = document.getElementById('mjSupportPanel');
  if (!p) return;
  p.classList.add('open');
  p.setAttribute('aria-hidden', 'false');
  mjSupportShowTab('home');
  mjSupportLoadPrevious();
  try {
    if (opts && opts.ticketId && typeof mjSupportOpenTicket === 'function') {
      setTimeout(function() { mjSupportOpenTicket(opts.ticketId); }, 120);
    }
  } catch (e) {}
};

// Reopen the exact support conversation after a notification click, including
// after the customer signs back in from a lock-screen notification.
(function () {
  function openPushConversation() {
    try {
      var params = new URLSearchParams(window.location.search);
      var ticketId = params.get('supportTicket');
      if (!ticketId || !window.mjSupportClient) return;
      window.mjSupportClient.auth.getSession().then(function (result) {
        if (result && result.data && result.data.session) {
          window.openMjSupportPanel({ ticketId: ticketId });
        }
      }).catch(function () {});
    } catch (e) {}
  }
  if (typeof window.mjSupportClient !== 'undefined' && window.mjSupportClient.auth) {
    window.mjSupportClient.auth.onAuthStateChange(function (event, session) {
      if ((event === 'INITIAL_SESSION' || event === 'SIGNED_IN') && session) {
        openPushConversation();
      }
    });
    openPushConversation();
  }
})();

window.closeMjSupportPanel = function() {
  var p = document.getElementById('mjSupportPanel');
  if (!p) return;
  p.classList.remove('open');
  p.setAttribute('aria-hidden', 'true');
  if (window.mjSupportStopPoll) window.mjSupportStopPoll();
};

window.mjSupportShowTab = function(which) {
  var home = document.getElementById('mjSupportHome');
  var chat = document.getElementById('mjSupportChat');
  var tNew = document.getElementById('mjTabNew');
  var tPrev = document.getElementById('mjTabPrev');
  if (which === 'prev' || which === 'home') {
    if (home) home.style.display = '';
    if (chat) { chat.classList.remove('active'); }
    if (which === 'prev') {
      if (tPrev) tPrev.classList.add('active');
      if (tNew) tNew.classList.remove('active');
      mjSupportLoadPrevious();
    } else {
      if (tNew) tNew.classList.add('active');
      if (tPrev) tPrev.classList.remove('active');
    }
  }
  if (which === 'chat') {
    if (home) home.style.display = 'none';
    if (chat) chat.classList.add('active');
  }
};

window.mjOpenShot = function(src) {
  var box = document.getElementById('mjShotViewer');
  if (!box) {
    box = document.createElement('div');
    box.id = 'mjShotViewer';
    box.style.cssText = 'display:none;position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.86);align-items:center;justify-content:center;padding:18px;';
    box.innerHTML = '<img alt="Screenshot" style="max-width:100%;max-height:100%;border-radius:12px;">';
    box.addEventListener('click', function () { box.style.display = 'none'; });
    document.body.appendChild(box);
  }
  var img = box.querySelector('img');
  if (img) img.src = src;
  box.style.display = 'flex';
};

window.mjSupportAppend = function(role, text, message) {
  var box = document.getElementById('mjSupportMessages');
  if (!box) return;
  var d = document.createElement('div');
  d.className = 'mj-support-msg ' + (role === 'user' ? 'user' : (role === 'sys' ? 'sys' : 'bot'));
  function addShot(src) {
    var img = document.createElement('img');
    img.alt = 'Screenshot';
    img.style.cssText = 'display:block;max-width:220px;margin-top:8px;border-radius:12px;cursor:zoom-in;';
    img.src = src;
    img.addEventListener('click', function (ev) {
      ev.preventDefault();
      window.mjOpenShot(src);
    });
    d.appendChild(img);
  }
  function flushText(str) {
    if (!str) return;
    var bits = String(str).split(/\[\[MJSHOT:([a-z0-9\-]+)\]\]/i);
    for (var i = 0; i < bits.length; i++) {
      if (i % 2) {
        var ph = document.createElement('span');
        ph.className = 'mj-shot-ph';
        ph.setAttribute('data-mjshot', bits[i]);
        ph.textContent = 'Photo';
        d.appendChild(ph);
      } else if (bits[i]) {
        var urlBits = bits[i].split(/\[\[MJURL\]\]([\s\S]*?)\[\[\/MJURL\]\]/i);
        for (var u = 0; u < urlBits.length; u++) {
          if (u % 2) {
            if (/^https?:\/\//i.test(String(urlBits[u]).trim())) addShot(String(urlBits[u]).trim());
          } else if (urlBits[u]) d.appendChild(document.createTextNode(urlBits[u]));
        }
      }
    }
  }
  var raw = String(text || '');
  var startRe = /\[\[MJIMG(?::[a-z0-9]+)?\]\]/gi;
  var last = 0;
  var m;
  var hasImg = false;
  while ((m = startRe.exec(raw))) {
    hasImg = true;
    flushText(raw.slice(last, m.index));
    var after = raw.slice(m.index + m[0].length);
    var endIdx = after.search(/\[\[\/MJIMG\]\]/i);
    var b64 = (endIdx >= 0 ? after.slice(0, endIdx) : after).replace(/\s+/g, '').replace(/[^A-Za-z0-9+/=]/g, '');
    if (b64.length > 32) addShot('data:image/jpeg;base64,' + b64);
    if (endIdx >= 0) {
      last = m.index + m[0].length + endIdx + 11;
      startRe.lastIndex = last;
    } else {
      last = raw.length;
      break;
    }
  }
  if (!hasImg) flushText(raw);
  else if (last < raw.length) flushText(raw.slice(last));
  if (message && message.id) {
    d.setAttribute('data-mj-message-id', String(message.id));
    d.setAttribute('data-mj-sender-type', String(message.sender_type || ''));
    if (role === 'user') {
      var receipt = document.createElement('span');
      receipt.className = 'mj-support-receipt' + (message.read_at ? ' read' : (message.delivered_at ? '' : ' sent'));
      receipt.textContent = message.read_at ? '✓✓ Read' : (message.delivered_at ? '✓ Delivered' : 'Sent');
      d.appendChild(receipt);
    }
  }
  box.appendChild(d);
  box.scrollTop = box.scrollHeight;
  if (window.mjHydrateShots) window.mjHydrateShots(box);
  return d;
};

window.mjSupportUpdateReceipt = function(message) {
  if (!message || !message.id) return;
  // Customer receipts belong only to messages authored by the customer.
  // Support-team replies must never display Sent / Delivered / Read to the customer.
  if (!/^(user|customer)$/i.test(String(message.sender_type || ''))) return;
  var nodes = document.querySelectorAll('#mjSupportMessages [data-mj-message-id]');
  nodes.forEach(function(node) {
    if (node.getAttribute('data-mj-message-id') !== String(message.id)) return;
    if (!/^(user|customer)$/i.test(node.getAttribute('data-mj-sender-type') || '')) return;
    var receipt = node.querySelector('.mj-support-receipt');
    if (!receipt) { receipt = document.createElement('span'); node.appendChild(receipt); }
    receipt.className = 'mj-support-receipt' + (message.read_at ? ' read' : (message.delivered_at ? '' : ' sent'));
    receipt.textContent = message.read_at ? '✓✓ Read' : (message.delivered_at ? '✓ Delivered' : 'Sent');
  });
};

window.mjSupportNotifyMessage = async function(messageId) {
  if (!messageId) throw new Error('Support message ID is missing');
  if (!window.mjSupportClient) throw new Error('Support notification client is not available');
  var sess = await window.mjSupportClient.auth.getSession();
  var user = sess && sess.data && sess.data.session && sess.data.session.user;
  var token = sess && sess.data && sess.data.session && sess.data.session.access_token;
  if (!user || !token) return;
  var response = await fetch('/api/admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ resource: 'support_push', action: 'message', message_id: messageId })
  });
  var result = await response.json().catch(function(){ return {}; });
  if (!response.ok || !result.success) {
    var delivery = result.delivery || {};
    throw new Error(result.message || ('Support notification failed. Sent: ' + (delivery.sent || 0) + ', failed: ' + (delivery.failed || 0)));
  }
  return result.delivery || null;
};

window.mjSupportMarkIncomingRead = async function(ticketId) {
  if (!window.mjSupportClient || !ticketId || String(window._mjSup.ticketId || '') !== String(ticketId)) return;
  var panel = document.getElementById('mjSupportPanel');
  var chat = document.getElementById('mjSupportChat');
  if (document.visibilityState !== 'visible' || !panel || !panel.classList.contains('open') || !chat || !chat.classList.contains('active')) return;
  var incoming = Array.prototype.slice.call(document.querySelectorAll('#mjSupportMessages [data-mj-message-id]')).filter(function(node) {
    return /^(admin|agent|staff|support)$/i.test(node.getAttribute('data-mj-sender-type') || '');
  }).map(function(node) { return node.getAttribute('data-mj-message-id'); }).filter(Boolean);
  if (!incoming.length) return;
  try {
    var deliveredResult = await window.mjSupportClient.rpc('mj_support_mark_delivered_for', { p_ticket_id: ticketId, p_reader_role: 'customer' });
    if (deliveredResult && deliveredResult.error) throw deliveredResult.error;
    var readResult = await window.mjSupportClient.rpc('mj_support_mark_read_for', { p_ticket_id: ticketId, p_message_ids: incoming, p_reader_role: 'customer' });
    if (readResult && readResult.error) throw readResult.error;
  } catch (e) { console.warn('Support read receipt update failed', e); }
};

document.addEventListener('visibilitychange', function() {
  if (document.visibilityState === 'visible' && window._mjSup && window._mjSup.ticketId) {
    window.mjSupportMarkIncomingRead(window._mjSup.ticketId);
  }
});

window.mjSupportSetActions = function(buttons) {
  var row = document.getElementById('mjSupportQuickActions');
  if (!row) return;
  row.innerHTML = '';
  (buttons || []).forEach(function(b) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = b.label;
    if (b.primary) btn.className = 'primary';
    btn.onclick = b.onClick;
    row.appendChild(btn);
  });
};

window.mjSupportFaqMatch = function(text) {
  var q = String(text || '').toLowerCase();
  var FAQ = [
    { keys: ['purchase', 'buy', 'order', 'checkout', 'how to buy'], a: 'To order: fund your wallet, choose a product, then checkout. Delivery appears under Orders / History after payment confirms.' },
    { keys: ['refund', 'money back'], a: 'Refunds follow our Refund Policy. Report with proof in the inspection window. Approved refunds go to your in-app wallet.' },
    { keys: ['deposit', 'fund', 'payment', 'pay', 'pocketfi', 'wallet'], a: 'Use Fund / Deposit on the app. Balance updates after confirmation. If delayed, share your payment reference when you speak to a human.' },
    { keys: ['sms', 'otp', 'number', 'verification'], a: 'Pick an SMS service, pay from your wallet, then watch for the code in your SMS history. Always follow each platform’s rules.' },
    { keys: ['boost', 'follower', 'like', 'view'], a: 'Choose a booster package, enter the required link/username, and pay. Track status under booster orders.' },
    { keys: ['password', 'login', 'sign in'], a: 'Use Forgot password on sign-in, or Profile → Security to change password. Never share your password in chat.' },
    { keys: ['customer id', 'my id'], a: 'Your Customer ID is on the Profile page. Copy it and include it in support messages.' }
  ];
  for (var i = 0; i < FAQ.length; i++) {
    for (var k = 0; k < FAQ[i].keys.length; k++) {
      if (q.indexOf(FAQ[i].keys[k]) !== -1) return FAQ[i].a;
    }
  }
  return null;
};

window.mjSupportStartNew = async function(topic) {
  window._mjSup = { ticketId: null, channel: null, step: 'bot', human: false, faqAsked: false, topic: topic || null };
  var box = document.getElementById('mjSupportMessages');
  if (box) box.innerHTML = '';
  mjSupportShowTab('chat');
  document.getElementById('mjChatTicketLabel').textContent = topic ? String(topic) : 'New conversation';
  document.getElementById('mjSupportStatus').textContent = 'Support desk';
  mjSupportAppend('bot', 'Hi, welcome to MJ Hub Support.');
  if (topic) {
    mjSupportAppend('bot', 'Topic: ' + topic + '. Share order ID, Customer ID, or amount if relevant so we can help faster.');
  } else {
    mjSupportAppend('bot', 'Describe your issue (deposit, order, SMS, account). Include Customer ID or order ID when you can.');
  }
  mjSupportSetActions([
    { label: 'I need a human', primary: true, onClick: function() { if (window.mjSupportRequestHuman) mjSupportRequestHuman(); } },
    { label: 'Copy Customer ID', onClick: function() {
      try {
        var el = document.getElementById('customerIdValue') || document.getElementById('profileCustomerId');
        var id = el ? (el.textContent || el.value || '').trim() : '';
        if (id && navigator.clipboard) navigator.clipboard.writeText(id);
        if (window.showToast) showToast(id ? 'Customer ID copied' : 'Open Profile to view Customer ID', id ? 'success' : 'error');
      } catch (e) {}
    }}
  ]);
};

window.mjSupportLoadPrevious = async function() {
  var list = document.getElementById('mjPrevTicketList');
  if (!list) return;
  list.innerHTML = '<p style="font-size:12px;color:var(--muted);">Loading…</p>';
  if (!window.mjSupportClient) {
    list.innerHTML = '<p style="font-size:12px;color:var(--muted);">Sign in to see previous chats.</p>';
    return;
  }
  try {
    var sess = await window.mjSupportClient.auth.getSession();
    var user = sess && sess.data && sess.data.session && sess.data.session.user;
    if (!user) {
      list.innerHTML = '<p style="font-size:12px;color:var(--muted);">Sign in to see previous chats.</p>';
      return;
    }
    var { data, error } = await window.mjSupportClient
      .from('support_tickets')
      .select('id, subject, status, last_message_at, created_at')
      .eq('user_id', user.id)
      .order('last_message_at', { ascending: false })
      .limit(20);
    if (error) {
      list.innerHTML = '<p style="font-size:12px;color:var(--muted);">Could not load history.</p>';
      return;
    }
    if (!data || !data.length) {
      list.innerHTML = '<p style="font-size:12px;color:var(--muted);">No previous conversations yet.</p>';
      return;
    }
    list.innerHTML = data.map(function(t) {
      var when = t.last_message_at || t.created_at || '';
      try { when = new Date(when).toLocaleString(); } catch (e) {}
      return '<div class="mj-support-ticket-item" onclick="mjSupportOpenTicket(\'' + t.id + '\')">' +
        '<div class="t-title">' + (t.subject || 'Support request') + '</div>' +
        '<div class="t-meta">' + (t.status || '') + ' · ' + when + '</div></div>';
    }).join('');
  } catch (e) {
    list.innerHTML = '<p style="font-size:12px;color:var(--muted);">Could not load history.</p>';
  }
};

window.mjSupportOpenTicket = async function(id) {
  window._mjSup.ticketId = id;
  window._mjSup.human = true;
  window._mjSup.step = 'human';
  var box = document.getElementById('mjSupportMessages');
  if (box) box.innerHTML = '';
  mjSupportShowTab('chat');
  document.getElementById('mjChatTicketLabel').textContent = 'Previous chat';
  document.getElementById('mjSupportStatus').textContent = 'Connected';
  mjSupportSetActions([]);
  if (!window.mjSupportClient) return;
  var { data, error } = await window.mjSupportClient.from('support_messages').select('*').eq('ticket_id', id).order('created_at', { ascending: true });
  if (error) { mjSupportAppend('bot', 'Could not load this conversation. Please try again.'); return; }
  var { data: fresh } = await window.mjSupportClient.from('support_messages').select('*').eq('ticket_id', id).order('created_at', { ascending: true });
  (fresh || data || []).forEach(function(m) {
    if (m.sender_type === 'user') mjSupportAppend('user', m.body, m);
    else if (m.sender_type === 'admin' || m.sender_type === 'agent' || m.sender_type === 'staff' || m.sender_type === 'support') mjSupportAppend('bot', m.body, m);
    else mjSupportAppend('sys', m.body, m);
  });
  try {
    var targetMessageId = new URLSearchParams(window.location.search).get('supportMessage');
    if (targetMessageId) {
      var targetNode = Array.prototype.find.call(document.querySelectorAll('#mjSupportMessages [data-mj-message-id]'), function(node) {
        return node.getAttribute('data-mj-message-id') === targetMessageId;
      });
      if (targetNode) {
        targetNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetNode.style.outline = '2px solid #3b82f6';
        targetNode.style.outlineOffset = '3px';
      }
    }
  } catch (e) {}
  await window.mjSupportMarkIncomingRead(id);
  try {
    var lastAdmin = (data || []).filter(function(m){
      return m && (m.sender_type === 'admin' || m.sender_type === 'agent' || m.sender_type === 'staff' || m.sender_type === 'support');
    }).pop();
    if (lastAdmin && lastAdmin.id) localStorage.setItem('mjhub_last_admin_msg_id', String(lastAdmin.id));
  } catch (e) {}
  mjSupportSubscribe(id);
};

window.mjSupportEnsureTicket = async function() {
  if (!window.mjSupportClient) throw new Error('Support connection is unavailable. Refresh the page and try again.');
  var sessionResult = await window.mjSupportClient.auth.getSession();
  var session = sessionResult && sessionResult.data && sessionResult.data.session;
  if (!session || !session.user || !session.access_token) {
    var refreshed = await window.mjSupportClient.auth.refreshSession();
    session = refreshed && refreshed.data && refreshed.data.session;
  }
  if (!session || !session.user || !session.access_token) {
    throw new Error('Your sign-in session has expired. Sign in again before sending a support message.');
  }
  var user = session.user;

  // Never trust a cached ticket ID without checking that it belongs to this signed-in user.
  if (window._mjSup.ticketId) {
    var cached = await window.mjSupportClient.from('support_tickets').select('id').eq('id', window._mjSup.ticketId).eq('user_id', user.id).maybeSingle();
    if (!cached.error && cached.data && cached.data.id) return cached.data.id;
    console.warn('[support] discarded stale or inaccessible cached ticket', cached.error && cached.error.message);
    window._mjSup.ticketId = null;
  }

  var existing = await window.mjSupportClient.from('support_tickets').select('id').eq('user_id', user.id).neq('status', 'closed').order('created_at', { ascending: false }).limit(1);
  if (existing.error) throw new Error('Could not check your support conversation: ' + existing.error.message);
  if (existing.data && existing.data[0] && existing.data[0].id) {
    window._mjSup.ticketId = existing.data[0].id;
    return window._mjSup.ticketId;
  }

  var cid = (document.getElementById('myCustomerId') || {}).value || '';
  var name = (document.getElementById('profileHeaderName') || {}).textContent || '';
  var email = (document.getElementById('profileHeaderEmail') || {}).textContent || user.email || '';
  if (name === 'Loading...') name = '';
  var created = await window.mjSupportClient.from('support_tickets').insert({
    user_id: user.id,
    customer_id: cid || null,
    user_email: email,
    user_name: name || null,
    subject: 'Support request',
    status: 'open'
  }).select('id').single();
  if (created.error || !created.data || !created.data.id) {
    console.error('[support] ticket creation failed', created.error);
    throw new Error('Could not open a support conversation: ' + (created.error && created.error.message || 'No ticket was returned.'));
  }
  window._mjSup.ticketId = created.data.id;
  return created.data.id;
};

window.mjSupportStopPoll = function() {
  if (window._mjSup && window._mjSup.pollTimer) {
    clearInterval(window._mjSup.pollTimer);
    window._mjSup.pollTimer = null;
  }
};
window.mjSupportStartPoll = function(ticketId) {
  window.mjSupportStopPoll();
  if (!ticketId) return;
  window._mjSup.pollTimer = setInterval(async function() {
    var panel = document.getElementById('mjSupportPanel');
    var chat = document.getElementById('mjSupportChat');
    if (document.visibilityState !== 'visible' || !panel || !panel.classList.contains('open') || !chat || !chat.classList.contains('active') || String(window._mjSup.ticketId || '') !== String(ticketId)) return;
    try {
      var result = await window.mjSupportClient.from('support_messages').select('*').eq('ticket_id', ticketId).order('created_at', { ascending: true });
      if (result.error) throw result.error;
      var box = document.getElementById('mjSupportMessages');
      var known = new Set(Array.prototype.map.call(box.querySelectorAll('[data-mj-message-id]'), function(n){ return n.getAttribute('data-mj-message-id'); }));
      (result.data || []).forEach(function(m) {
        if (!m || !m.id || known.has(String(m.id))) {
          if (m && m.id) window.mjSupportUpdateReceipt(m);
          return;
        }
        if (m.sender_type === 'admin' || m.sender_type === 'agent' || m.sender_type === 'staff' || m.sender_type === 'support') {
          mjSupportAppend('bot', m.body, m);
        } else if (m.sender_type === 'user' || m.sender_type === 'customer') {
          mjSupportAppend('user', m.body, m);
        } else {
          mjSupportAppend('sys', m.body, m);
        }
      });
      await window.mjSupportMarkIncomingRead(ticketId);
    } catch (pollError) {
      console.warn('[support] customer fallback refresh failed', pollError);
    }
  }, 2500);
};

window.mjSupportSubscribe = function(ticketId) {
  if (!window.mjSupportClient || !ticketId) return;
  window.mjSupportStartPoll(ticketId);
  try {
    if (window._mjSup.channel) window.mjSupportClient.removeChannel(window._mjSup.channel);
    window._mjSup.channel = window.mjSupportClient.channel('mj-sup-' + ticketId)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'support_messages', filter: 'ticket_id=eq.' + ticketId }, async function(payload) {
        var m = payload.new;
        if (!m) return;
        if (m.sender_type === 'admin' || m.sender_type === 'agent' || m.sender_type === 'staff' || m.sender_type === 'support') {
          mjSupportAppend('bot', m.body, m);
          await window.mjSupportMarkIncomingRead(ticketId);
        }
      })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'support_messages', filter: 'ticket_id=eq.' + ticketId }, function(payload) {
        if (payload.new) window.mjSupportUpdateReceipt(payload.new);
      })
      .subscribe(function(status, err) { console.log('[support] customer message realtime:', status, err || ''); });
  } catch (e) { console.warn('Support realtime subscription failed', e); }
};

window.mjSupportConnectHuman = async function() {
  var tid = await mjSupportEnsureTicket();
  if (!tid) {
    mjSupportAppend('bot', 'Please sign in so we can connect you with the team.');
    return;
  }
  window._mjSup.human = true;
  window._mjSup.step = 'human';
  document.getElementById('mjSupportStatus').textContent = 'Waiting for support';
  mjSupportSubscribe(tid);
  mjSupportSetActions([]);
  try {
    var sess = await window.mjSupportClient.auth.getSession();
    var user = sess && sess.data && sess.data.session && sess.data.session.user;
    var { data: requestMessage } = await window.mjSupportClient.from('support_messages').insert({
      ticket_id: tid,
      sender_type: 'system',
      sender_id: user && user.id,
      body: 'Customer requested a human agent.'
    }).select('id').single();
    if (requestMessage && requestMessage.id) {
      window.mjSupportNotifyMessage(requestMessage.id).catch(function(e){ console.warn('Support request push failed', e); });
    }
  } catch (e) {}
  mjSupportAppend('bot', 'You are connected to live support. A team member will reply here. Please share your Customer ID and any order or payment reference.');
};

window.mjSupportToggleExpand = function() {
  var p = document.getElementById('mjSupportPanel');
  if (p) p.classList.toggle('expanded');
};

window.mjShotDb = function() {
  return new Promise(function (resolve, reject) {
    var req = indexedDB.open('mjhub_support', 1);
    req.onupgradeneeded = function () {
      if (!req.result.objectStoreNames.contains('shots')) req.result.createObjectStore('shots', { keyPath: 'id' });
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
};
window.mjBlobToB64 = function(blob) {
  return new Promise(function (resolve, reject) {
    var r = new FileReader();
    r.onload = function () {
      var s = String(r.result || '');
      var i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
};
window.mjUploadSupportShot = async function(file) {
  var blob = file;
  try {
    if (typeof createImageBitmap === 'function') {
      var bmp = await createImageBitmap(file);
      var c = document.createElement('canvas');
      var w = bmp.width || 1200;
      var h = bmp.height || 1200;
      var scale = Math.min(1, 1280 / Math.max(w, h));
      c.width = Math.max(1, Math.round(w * scale));
      c.height = Math.max(1, Math.round(h * scale));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      blob = await new Promise(function (resolve) { c.toBlob(function (b) { resolve(b || file); }, 'image/jpeg', 0.72); });
    }
  } catch (e) {}
  var b64 = await window.mjBlobToB64(blob);
  var sess = await window.mjSupportClient.auth.getSession();
  var token = sess && sess.data && sess.data.session && sess.data.session.access_token;
  if (!token) throw new Error('Sign in again');
  var res = await fetch('/api/order?action=support_upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'support_upload', data: b64, ticket_id: (window._mjSup && window._mjSup.ticketId) || '' })
  });
  var json = await res.json().catch(function () { return {}; });
  if (!res.ok || !json.url) throw new Error(json.message || 'Upload failed');
  return json.url;
};
window.mjPutShot = async function(id, blob, ticketId) {
  var db = await window.mjShotDb();
  await new Promise(function (resolve, reject) {
    var tx = db.transaction('shots', 'readwrite');
    tx.oncomplete = resolve;
    tx.onerror = function () { reject(tx.error); };
    tx.objectStore('shots').put({
      id: id,
      ticketId: ticketId || '',
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      blob: blob
    });
  });
  try { db.close(); } catch (e) {}
};
window.mjGetShot = async function(id) {
  var db = await window.mjShotDb();
  var row = await new Promise(function (resolve, reject) {
    var tx = db.transaction('shots', 'readonly');
    var q = tx.objectStore('shots').get(id);
    q.onsuccess = function () { resolve(q.result || null); };
    q.onerror = function () { reject(q.error); };
  });
  try { db.close(); } catch (e) {}
  return row;
};
window.mjHydrateShots = async function(root) {
  var box = root || document.getElementById('mjSupportMessages');
  if (!box) return;
  var nodes = box.querySelectorAll('[data-mjshot]');
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var id = el.getAttribute('data-mjshot');
    if (!id || el.getAttribute('data-ready')) continue;
    try {
      var row = await window.mjGetShot(id);
      var blob = row && (row.blob || (row.files && row.files[0] && row.files[0].blob));
      if (!blob) {
        el.textContent = 'Photo on sender device (30 days)';
        el.setAttribute('data-ready', '1');
        continue;
      }
      var url = URL.createObjectURL(blob);
      var img = document.createElement('img');
      img.alt = 'Screenshot';
      img.style.cssText = 'display:block;max-width:220px;margin-top:8px;border-radius:12px;cursor:zoom-in;';
      img.src = url;
      img.addEventListener('click', function (src) { return function () { window.mjOpenShot(src); }; }(url));
      el.innerHTML = '';
      el.appendChild(img);
      el.setAttribute('data-ready', '1');
    } catch (e) {
      el.textContent = 'Photo on sender device (30 days)';
    }
  }
};

window.mjSupportSend = async function(e) {
  if (e && e.preventDefault) e.preventDefault();
  var input = document.getElementById('mjSupportInput');
  var fileEl = document.getElementById('mjSupportFiles');
  if (!input) return false;
  var text = (input.value || '').trim();
  var files = Array.from((fileEl && fileEl.files) || []).filter(function(f) {
    return f && String(f.type || '').indexOf('image/') === 0;
  }).slice(0, 3);
  if (!text && !files.length) return false;
  if (window._mjSup && window._mjSup.sending) return false;
  if (window._mjSup) window._mjSup.sending = true;
  var sendButton = document.querySelector('#mjSupportPanel button[onclick*="mjSupportSend"], #mjSupportPanel button[type="submit"]');
  if (sendButton) sendButton.disabled = true;
  var originalText = text;
  try {
    for (var i = 0; i < files.length; i++) {
      try {
        var url = await window.mjUploadSupportShot(files[i]);
        text += (text ? '\n' : '') + '[[MJURL]]' + url + '[[/MJURL]]';
      } catch (uploadError) {
        console.warn('[support] attachment upload failed', uploadError);
        throw new Error('The screenshot could not be uploaded. Please try a smaller image or send the message without it.');
      }
    }

    // Human support messages must be persisted before showing them as sent.
    if (window._mjSup.human) {
      if (!window.mjSupportClient) throw new Error('Support connection is unavailable. Refresh the page and try again.');
      var sessionResult = await window.mjSupportClient.auth.getSession();
      var session = sessionResult && sessionResult.data && sessionResult.data.session;
      if (!session || !session.user || !session.access_token) {
        var refreshed = await window.mjSupportClient.auth.refreshSession();
        session = refreshed && refreshed.data && refreshed.data.session;
      }
      if (!session || !session.user || !session.access_token) {
        throw new Error('Your sign-in session has expired. Sign in again before sending a support message.');
      }
      var tid = await window.mjSupportEnsureTicket();
      if (!tid) throw new Error('Could not open your support conversation. Please try again.');
      var ownership = await window.mjSupportClient.from('support_tickets').select('id').eq('id', tid).eq('user_id', session.user.id).maybeSingle();
      if (ownership.error || !ownership.data) {
        window._mjSup.ticketId = null;
        tid = await window.mjSupportEnsureTicket();
        if (!tid) throw new Error('Your support conversation could not be verified. Please try again.');
      }
      var saved = await window.mjSupportClient.from('support_messages').insert({
        ticket_id: tid,
        sender_type: 'user',
        sender_id: session.user.id,
        body: String(text || '').slice(0, 4000)
      }).select('id,ticket_id,sender_type,created_at,delivered_at,read_at').single();
      if (saved.error || !saved.data) {
        console.error('[support] customer message insert failed', {
          code: saved.error && saved.error.code,
          message: saved.error && saved.error.message,
          details: saved.error && saved.error.details,
          hint: saved.error && saved.error.hint,
          ticketId: tid,
          userId: session.user.id
        });
        throw new Error(saved.error && saved.error.message ? 'Message could not be saved: ' + saved.error.message : 'Message could not be saved. Please retry.');
      }

      input.value = '';
      if (fileEl) fileEl.value = '';
      mjSupportAppend('user', text);
      var sentBubble = document.querySelector('#mjSupportMessages .mj-support-msg.user:last-child');
      if (sentBubble) {
        sentBubble.setAttribute('data-mj-message-id', String(saved.data.id));
        sentBubble.setAttribute('data-mj-sender-type', 'user');
        var sentReceipt = document.createElement('span');
        sentReceipt.className = 'mj-support-receipt sent';
        sentReceipt.textContent = 'Sent';
        sentBubble.appendChild(sentReceipt);
      }
      window.mjSupportNotifyMessage(saved.data.id).catch(function(err) {
        console.warn('[support] admin push notification failed after message saved', err);
      });
      return false;
    }

    input.value = '';
    if (fileEl) fileEl.value = '';
    mjSupportAppend('user', text);
    window.mjHydrateShots();
    var ans = mjSupportFaqMatch(text);
    if (ans) {
      window._mjSup.faqAsked = true;
      mjSupportAppend('bot', ans);
      mjSupportAppend('bot', 'Did this resolve your issue?');
      mjSupportSetActions([
        { label: 'Yes, thanks', onClick: function() {
          mjSupportAppend('bot', 'Glad that helped. You can close this chat or start a new one anytime.');
          mjSupportSetActions([{ label: 'New chat', primary: true, onClick: function() { mjSupportStartNew(); } }]);
        }},
        { label: 'Speak to a human', primary: true, onClick: function() { mjSupportConnectHuman(); } }
      ]);
      return false;
    }
    mjSupportAppend('bot', 'I could not fully resolve that with our guides.');
    mjSupportSetActions([
      { label: 'Speak to a human', primary: true, onClick: function() { mjSupportConnectHuman(); } },
      { label: 'Try another question', onClick: function() {
        mjSupportAppend('bot', 'Sure — tell me more about the issue.');
        mjSupportSetActions([]);
      }}
    ]);
    return false;
  } catch (sendError) {
    console.error('[support] customer send failed', sendError);
    input.value = originalText;
    mjSupportAppend('bot', sendError && sendError.message ? sendError.message : 'Message failed to send. Please try again.');
    return false;
  } finally {
    if (window._mjSup) window._mjSup.sending = false;
    if (sendButton) sendButton.disabled = false;
  }
};

window.openSupportLiveChatFromWidget = function() {
  var popup = document.getElementById('support-popup');
  if (popup) popup.classList.remove('active');
  openMjSupportPanel();
};

window.openSupportHelpFromWidget = function() {
  var popup = document.getElementById('support-popup');
  if (popup) popup.classList.remove('active');
  if (typeof switchSection === 'function') switchSection('profile');
  setTimeout(function() {
    if (typeof openProfileSubview === 'function') openProfileSubview('help');
  }, 120);
};

window.ensureSupportTicket = async function() {
  if (!window.mjSupportClient) return null;
  var sess = await window.mjSupportClient.auth.getSession();
  var user = sess && sess.data && sess.data.session && sess.data.session.user;
  if (!user) return null;

  var { data: existing } = await window.mjSupportClient
    .from('support_tickets')
    .select('id, status')
    .eq('user_id', user.id)
    .neq('status', 'closed')
    .order('created_at', { ascending: false })
    .limit(1);

  if (existing && existing[0] && existing[0].id) return { ticketId: existing[0].id, user: user };

  var cid = (document.getElementById('myCustomerId') || {}).value || '';
  var name = (document.getElementById('profileHeaderName') || {}).textContent || '';
  var email = (document.getElementById('profileHeaderEmail') || {}).textContent || user.email || '';
  if (name === 'Loading...') name = '';

  var { data: created, error } = await window.mjSupportClient.from('support_tickets').insert({
    user_id: user.id,
    customer_id: cid || null,
    user_email: email,
    user_name: name || null,
    subject: 'Support request',
    status: 'open'
  }).select('id').single();

  if (error || !created) {
    console.warn(error);
    return null;
  }
  return { ticketId: created.id, user: user };
};

window.subscribeSupportMessages = function(ticketId) {
  if (!window.mjSupportClient || !ticketId) return;
  try {
    if (window._liveChatChannel) window.mjSupportClient.removeChannel(window._liveChatChannel);
    window._liveChatChannel = window.mjSupportClient.channel('user-support-' + ticketId)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'support_messages',
        filter: 'ticket_id=eq.' + ticketId
      }, function(payload) {
        var m = payload.new;
        if (!m) return;
        if (m.sender_type === 'admin') {
          window.appendLiveChatBubble('bot', m.body, false);
        }
      })
      .subscribe();
  } catch (e) { console.warn(e); }
};

window.initLiveChatIfNeeded = async function() {
  var box = document.getElementById('liveChatMessages');
  if (!box) return;
  box.innerHTML = '';
  window._liveChatBooted = true;
  window._liveChatStep = 'welcome';
  window._liveChatTransferred = false;
  window._liveChatFaqMatched = false;

  var st = document.getElementById('liveChatStatus');
  if (st) st.textContent = 'Assistant online';

  window.appendLiveChatBubble('bot', 'Hi — welcome to MJ Hub Support. I can help with orders, payments, refunds, and your account.', false);
  window.appendLiveChatBubble('bot', 'Describe your issue in a short message. If it is a common question, I will answer right away. Otherwise I will connect you with a specialist.', false);

  if (!window.mjSupportClient) {
    window.appendLiveChatBubble('bot', 'Please sign in to save this conversation and receive a reply.', false);
    return;
  }

  try {
    var ctx = await window.ensureSupportTicket();
    if (!ctx) {
      window.appendLiveChatBubble('bot', 'Chat is available after you sign in. You can also reach us on WhatsApp or Telegram from the Help menu.', false);
      return;
    }
    window._liveChatTicketId = ctx.ticketId;

    var { data: msgs } = await window.mjSupportClient
      .from('support_messages')
      .select('*')
      .eq('ticket_id', ctx.ticketId)
      .order('created_at', { ascending: true });

    if (msgs && msgs.length) {
      // Keep welcome brief; then show history
      msgs.forEach(function(m) {
        if (m.sender_type === 'user') window.appendLiveChatBubble('user', m.body, false);
        else if (m.sender_type === 'admin') window.appendLiveChatBubble('bot', m.body, false);
      });
      window._liveChatStep = 'human';
      window._liveChatTransferred = true;
      if (st) st.textContent = 'Connected with support';
    }

    window.subscribeSupportMessages(ctx.ticketId);
  } catch (err) {
    console.error(err);
  }
};

window.sendLiveChatMessage = async function(e) {
  if (e && e.preventDefault) e.preventDefault();
  var input = document.getElementById('liveChatInput');
  if (!input) return false;
  var text = (input.value || '').trim();
  if (!text) return false;
  input.value = '';
  window.appendLiveChatBubble('user', text, false);

  // FAQ path before human
  if (!window._liveChatTransferred) {
    var hit = window.matchSupportFaq(text);
    if (hit && hit.answer) {
      window._liveChatFaqMatched = true;
      window.appendLiveChatBubble('bot', hit.answer, false);
      window.appendLiveChatBubble('bot', 'Did that solve it? If you still need help, reply with more detail (include your Customer ID and any order reference) and I will connect you with a specialist.', false);
      window._liveChatStep = 'details';
      // Still log message if we have a ticket
      try {
        if (!window._liveChatTicketId) {
          var ctx0 = await window.ensureSupportTicket();
          if (ctx0) window._liveChatTicketId = ctx0.ticketId;
        }
        if (window._liveChatTicketId && window.mjSupportClient) {
          var sess0 = await window.mjSupportClient.auth.getSession();
          var u0 = sess0 && sess0.data && sess0.data.session && sess0.data.session.user;
          var { data: faqSaved, error: faqSaveError } = await window.mjSupportClient.from('support_messages').insert({
            ticket_id: window._liveChatTicketId,
            sender_type: 'user',
            sender_id: u0 && u0.id,
            body: text
          }).select('id').single();
          if (!faqSaveError && faqSaved && faqSaved.id && window.mjSupportNotifyMessage) {
            window.mjSupportNotifyMessage(faqSaved.id).catch(function(e){ console.warn('Support FAQ push failed', e); });
          }
        }
      } catch (err0) {}
      return false;
    }
  }

  // Ensure ticket + save message
  try {
    if (!window._liveChatTicketId) {
      var ctx = await window.ensureSupportTicket();
      if (ctx) {
        window._liveChatTicketId = ctx.ticketId;
        window.subscribeSupportMessages(ctx.ticketId);
      }
    }
    if (!window.mjSupportClient || !window._liveChatTicketId) {
      window.appendLiveChatBubble('bot', 'Could not start a secure conversation. Please use WhatsApp or Telegram from Help, or sign in and try again.', false);
      return false;
    }

    var sess = await window.mjSupportClient.auth.getSession();
    var user = sess && sess.data && sess.data.session && sess.data.session.user;
    var { data: liveSentMessage, error } = await window.mjSupportClient.from('support_messages').insert({
      ticket_id: window._liveChatTicketId,
      sender_type: 'user',
      sender_id: user && user.id,
      body: text
    }).select('id').single();
    if (error) {
      window.appendLiveChatBubble('bot', 'Message could not be sent. Please try again in a moment.', false);
      return false;
    }
    if (liveSentMessage && liveSentMessage.id && window.mjSupportNotifyMessage) {
      window.mjSupportNotifyMessage(liveSentMessage.id).catch(function(e){ console.warn('Live support push failed', e); });
    }

    if (!window._liveChatTransferred) {
      window._liveChatTransferred = true;
      window._liveChatStep = 'human';
      var st = document.getElementById('liveChatStatus');
      if (st) st.textContent = 'Connected with support';
      window.appendLiveChatBubble('bot', 'Thanks — a specialist will continue with you here. Please include your Customer ID and any order or payment reference if you have not already. You can keep this chat open or check back later for a reply.', false);
    }
  } catch (err) {
    window.appendLiveChatBubble('bot', 'Connection issue. Please try again shortly.', false);
  }
  return false;
};


  window.openMjSupportPanel=window.openMjSupportPanel||function(){var panel=document.getElementById('mjSupportPanel');if(panel){panel.classList.add('open');panel.setAttribute('aria-hidden','false');if(window.mjSupportShowTab)window.mjSupportShowTab('home');if(window.mjSupportLoadPrevious)window.mjSupportLoadPrevious();}};
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});else boot();
})();