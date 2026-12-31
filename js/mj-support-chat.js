/* Shared MJ HUB customer support chat. Reuses the dashboard's existing ticket/message workflow. */
(function(){
'use strict';
if(window.__mjSharedSupportReady) return;
window.__mjSharedSupportReady=true;

function boot(){
  var existingPanel = document.getElementById('mjSupportPanel');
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
  style.textContent="\n.mj-support-panel{display:none;position:fixed;z-index:10050;right:16px;bottom:90px;width:min(460px,calc(100vw - 28px));height:min(720px,calc(100dvh - 112px));min-height:480px;background:var(--card,var(--elevated,#10141d));color:var(--text,#f8fafc);border:1px solid var(--glass-border,var(--border,rgba(148,163,184,.2)));border-radius:24px;box-shadow:0 28px 90px rgba(0,0,0,.48);backdrop-filter:blur(28px) saturate(1.5);-webkit-backdrop-filter:blur(28px) saturate(1.5);flex-direction:column;overflow:hidden}\n.mj-support-panel.open{display:flex;animation:mjSupportPanelIn .2s ease-out}\n@keyframes mjSupportPanelIn{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}\n.mj-support-panel-head{padding:20px 20px 17px;border-bottom:1px solid var(--border,rgba(148,163,184,.16));display:flex;align-items:center;justify-content:space-between;gap:12px;background:linear-gradient(145deg,rgba(59,130,246,.22),rgba(17,24,39,.08));position:relative}\n.mj-support-panel-head:after{content:'';position:absolute;left:20px;right:20px;bottom:0;height:1px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.14),transparent)}\n.mj-support-head-left{display:flex;align-items:center;gap:13px;min-width:0}\n.mj-support-agent{width:46px;height:46px;border-radius:15px;flex-shrink:0;background:linear-gradient(145deg,#6489ff,#3458ce);display:flex;align-items:center;justify-content:center;color:#fff;font-size:19px;box-shadow:0 9px 22px rgba(37,99,235,.28);border:1px solid rgba(255,255,255,.18)}\n.mj-support-panel-head h3{font-size:16px;font-weight:800;margin:0;letter-spacing:-.025em;color:var(--text,#fff)}\n.mj-support-panel-head p{font-size:11px;color:var(--muted,#9ca3af);margin:4px 0 0;display:flex;align-items:center;gap:7px}\n.mj-support-live-dot{width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.17);display:inline-block}\n.mj-support-head-actions{display:flex;gap:7px}\n.mj-support-panel-close{width:36px;height:36px;border-radius:12px;border:1px solid var(--border,rgba(148,163,184,.2));background:rgba(255,255,255,.055);color:var(--text,#fff);cursor:pointer;font-size:19px;display:flex;align-items:center;justify-content:center;transition:background .15s}\n.mj-support-panel-close:hover{background:rgba(255,255,255,.12)}\n.mj-support-tabs{display:flex;gap:7px;padding:12px 18px 0}\n.mj-support-tab{flex:1;padding:10px;border-radius:11px;border:1px solid var(--border,rgba(148,163,184,.16));background:rgba(255,255,255,.025);color:var(--muted,#9ca3af);font-size:12px;font-weight:750;cursor:pointer;font-family:inherit}\n.mj-support-tab.active{background:rgba(91,138,245,.14);color:var(--primary,#60a5fa);border-color:rgba(91,138,245,.35)}\n.mj-support-body{flex:1;min-height:0;display:flex;flex-direction:column}\n.mj-support-ticket-list{flex:1;overflow-y:auto;padding:17px 18px 20px;scrollbar-width:thin}\n.mj-support-status-row{display:flex;flex-wrap:wrap;align-items:center;gap:9px;font-size:12px;font-weight:750;color:var(--text,#fff);padding:13px 14px;border-radius:14px;background:rgba(52,211,153,.075);border:1px solid rgba(52,211,153,.18)}\n.mj-online-dot{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 0 4px rgba(52,211,153,.15)}\n.mj-support-eta{font-weight:550;color:var(--muted,#9ca3af);font-size:11px;margin-left:auto}\n.mj-support-ticket-list>p{font-size:13px!important;line-height:1.5;color:var(--muted,#9ca3af)!important;margin:17px 2px 11px!important}\n.mj-support-cats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:7px}\n.mj-cat-btn{min-width:0;padding:10px 5px;border:1px solid var(--glass-border,var(--border,rgba(148,163,184,.18)));background:rgba(91,138,245,.075);color:var(--text,#fff);font-size:11px;font-weight:750;border-radius:11px;cursor:pointer;font-family:inherit}\n.mj-cat-btn:hover{border-color:var(--primary,#60a5fa);background:rgba(91,138,245,.14)}\n.mj-support-actions{padding:10px 0;display:flex;flex-wrap:wrap;gap:7px;border-top:1px solid var(--border,rgba(148,163,184,.12))}\n.mj-support-actions button{padding:8px 12px;border-radius:999px;border:1px solid var(--border,rgba(148,163,184,.18));background:var(--bg,rgba(255,255,255,.04));color:var(--text,#fff);font-size:12px;font-weight:700;cursor:pointer;font-family:inherit}\n.mj-support-actions button.primary{background:var(--primary,#3b82f6);color:#fff;border-color:transparent}\n.mj-support-ticket-item{padding:14px;border:1px solid var(--border,rgba(148,163,184,.14));border-radius:14px;margin-bottom:9px;cursor:pointer;background:rgba(255,255,255,.025);transition:border-color .15s,background .15s}\n.mj-support-ticket-item:hover{border-color:var(--primary,#60a5fa);background:rgba(91,138,245,.07)}\n.mj-support-ticket-item .t-title{font-size:13px;font-weight:750;color:var(--text,#fff)}\n.mj-support-ticket-item .t-meta{font-size:11px;color:var(--muted,#9ca3af);margin-top:5px}\n.mj-support-chat-view{flex:1;min-height:0;display:none;flex-direction:column}\n.mj-support-chat-view.active{display:flex}\n.mj-support-messages{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;background:rgba(0,0,0,.09)}\n.mj-support-msg{max-width:86%;padding:12px 14px;border-radius:15px;font-size:13px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}\n.mj-support-msg.bot{align-self:flex-start;background:var(--card2,#202938);border-bottom-left-radius:5px}\n.mj-support-msg.user{align-self:flex-end;background:var(--primary,#3b82f6);color:#fff;border-bottom-right-radius:5px}\n.mj-support-msg.sys{align-self:center;background:transparent;color:var(--muted,#9ca3af);font-size:12px;text-align:center;max-width:95%}\n.mj-support-receipt{display:block;margin-top:5px;text-align:right;font-size:10px;line-height:1.2;color:rgba(255,255,255,.72)}\n.mj-support-receipt.read{color:#dbeafe;font-weight:800}\n.mj-support-receipt.sent{color:rgba(255,255,255,.6)}\n.mj-support-compose{display:flex;gap:8px;padding:12px 14px;border-top:1px solid var(--border,rgba(148,163,184,.15));background:var(--card,var(--elevated,#10141d))}\n.mj-support-compose input[type=text]{flex:1;min-width:0;padding:12px 13px;border-radius:12px;border:1px solid var(--border,rgba(148,163,184,.2));background:var(--bg,rgba(255,255,255,.05));color:var(--text,#fff);font:inherit;font-size:13px;outline:none}\n.mj-support-compose input[type=text]:focus{border-color:var(--primary,#60a5fa)}\n.mj-support-compose button[type=submit]{padding:0 16px;border:0;border-radius:11px;background:var(--primary,#3b82f6);color:#fff;font-size:12px;font-weight:800;cursor:pointer}\n.mj-support-compose .mj-attach-btn{width:42px;flex:0 0 42px;border:1px solid var(--border,rgba(148,163,184,.18));border-radius:11px;background:transparent;color:var(--text,#fff);font-size:17px}\n@media(max-width:600px){.mj-support-panel{position:fixed;top:auto;left:auto;right:12px;bottom:88px;width:calc(100vw - 24px);height:min(680px,calc(100dvh - 112px));max-height:calc(100dvh - 112px);min-height:0;border-radius:22px}.mj-support-panel-head{padding:21px 18px 17px}.mj-support-tabs{padding:12px 14px 0}.mj-support-ticket-list{padding:15px 14px 18px}.mj-support-cats{grid-template-columns:repeat(3,minmax(0,1fr))}.mj-support-eta{width:100%;margin-left:16px}.mj-support-compose{padding-bottom:max(12px,env(safe-area-inset-bottom))}}\n@media(prefers-reduced-motion:reduce){.mj-support-panel,.mj-support-panel *{animation:none!important;transition:none!important}}\n";
  document.head.appendChild(style);

  var greyStyle=document.createElement('style');
  greyStyle.id='mj-grey-support-experience';
  greyStyle.textContent=`
  #mjSupportPanel.mj-support-panel{width:min(430px,calc(100vw - 24px));height:min(760px,calc(100dvh - 28px));min-height:540px;right:12px;bottom:12px;padding:0;border:1px solid rgba(255,255,255,.09);border-radius:27px;background:#101113;color:#f5f5f5;backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:0 28px 100px rgba(0,0,0,.58);font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  #mjSupportPanel .mj-support-screen{min-height:0;flex:1;overflow:hidden;background:#101113}
  #mjSupportPanel .mj-support-welcome{display:flex;flex-direction:column}
  #mjSupportPanel .mj-grey-head{height:68px;flex:0 0 68px;padding:0 20px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid rgba(255,255,255,.055)}
  #mjSupportPanel .mj-grey-mark{width:34px;height:34px;border:3px solid #c9cbd0;border-radius:50%;position:relative;display:grid;place-items:center;opacity:.9}
  #mjSupportPanel .mj-grey-mark:before{content:"";position:absolute;width:15px;height:15px;border:3px solid #c9cbd0;border-right-color:transparent;border-radius:50%;transform:rotate(-35deg)}
  #mjSupportPanel .mj-grey-mark span{width:8px;height:3px;background:#c9cbd0;position:absolute;right:-1px;top:14px}
  #mjSupportPanel .mj-grey-head-actions,#mjSupportPanel .mj-grey-avatars{display:flex;align-items:center}
  #mjSupportPanel .mj-grey-head-actions{gap:13px}
  #mjSupportPanel .mj-grey-avatars span{width:29px;height:29px;margin-left:-7px;border:2px solid #101113;border-radius:50%;display:grid;place-items:center;background:#454950;color:#fff;font-size:9px;font-weight:800}
  #mjSupportPanel .mj-grey-avatars span:first-child{margin-left:0;background:#686d76}
  #mjSupportPanel .mj-grey-avatars span:nth-child(2){background:#3c5960}
  #mjSupportPanel .mj-grey-avatars span:nth-child(3){background:#725a4d}
  #mjSupportPanel .mj-grey-round-btn{width:37px;height:37px;flex:0 0 37px;border-radius:50%;border:1px solid rgba(255,255,255,.1);background:#1b1d20;color:#e8e8e8;display:grid;place-items:center;font-size:23px;line-height:1;cursor:pointer}
  #mjSupportPanel .mj-grey-round-btn i{font-size:14px}
  #mjSupportPanel .mj-grey-home-scroll{overflow-y:auto;min-height:0;flex:1;padding:23px 21px 25px;scrollbar-width:thin}
  #mjSupportPanel .mj-grey-greeting{margin:3px 0 24px}
  #mjSupportPanel .mj-grey-greeting p{margin:0 0 7px;color:#b9bbc0;font-size:15px}
  #mjSupportPanel .mj-grey-greeting p strong{color:#fff;font-weight:750}
  #mjSupportPanel .mj-grey-greeting h2{margin:0;font-size:29px;line-height:1.18;letter-spacing:-1.1px;font-weight:760;color:#fff}
  #mjSupportPanel .mj-grey-primary-links{border:1px solid #303236;border-radius:15px;overflow:hidden;background:#151619}
  #mjSupportPanel .mj-grey-link-row{width:100%;min-height:58px;padding:0 16px;display:flex;align-items:center;justify-content:space-between;border:0;border-bottom:1px solid #303236;background:transparent;color:#f4f4f5;text-decoration:none;font-family:inherit;font-size:14px;font-weight:600;text-align:left;cursor:pointer}
  #mjSupportPanel .mj-grey-link-row:last-child{border-bottom:0}
  #mjSupportPanel .mj-grey-link-row i{font-size:17px;color:#aeb1b8}
  #mjSupportPanel .mj-grey-send-link{width:100%;padding:18px 2px 17px;border:0;background:transparent;color:#f5f5f5;display:flex;justify-content:space-between;align-items:center;font-family:inherit;font-size:14px;font-weight:650;text-align:left;cursor:pointer}
  #mjSupportPanel .mj-grey-send-link span,#mjSupportPanel .mj-grey-inbox-cta span{font-size:25px;color:#b8bbc0;line-height:1}
  #mjSupportPanel .mj-grey-search-wrap{margin:0 0 10px}
  #mjSupportPanel .mj-grey-search{height:48px;padding:0 14px;display:flex;align-items:center;gap:10px;border:1px solid #303236;border-radius:12px;background:#17181b}
  #mjSupportPanel .mj-grey-search input{width:100%;min-width:0;border:0;outline:0;background:transparent;color:#f4f4f5;font-family:inherit;font-size:13px}
  #mjSupportPanel .mj-grey-search input::placeholder{color:#898c93}
  #mjSupportPanel .mj-grey-search i{color:#a6a9af;font-size:14px}
  #mjSupportPanel .mj-grey-quick-links{border:1px solid #303236;border-radius:13px;overflow:hidden;background:#151619}
  #mjSupportPanel .mj-grey-quick-links a{min-height:46px;padding:10px 13px;display:flex;align-items:center;justify-content:space-between;gap:10px;border-bottom:1px solid #2a2c30;color:#d8d9dc;text-decoration:none;font-size:11px;line-height:1.4}
  #mjSupportPanel .mj-grey-quick-links a:last-child{border-bottom:0}
  #mjSupportPanel .mj-grey-quick-links a span{font-size:19px;color:#8e9299}
  #mjSupportPanel .mj-grey-featured{margin-top:22px}
  #mjSupportPanel .mj-grey-section-title{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;font-size:12px;font-weight:750;color:#f0f0f1}
  #mjSupportPanel .mj-grey-section-title a{color:#aeb8ca;text-decoration:none;font-size:10px}
  #mjSupportPanel .mj-grey-article{display:block;padding:14px;margin-bottom:9px;border:1px solid #303236;border-radius:13px;background:#17181b;text-decoration:none}
  #mjSupportPanel .mj-grey-article strong{display:block;margin-bottom:5px;color:#f4f4f5;font-size:12px}
  #mjSupportPanel .mj-grey-article span{display:block;color:#a4a6ad;font-size:10px;line-height:1.5}
  #mjSupportPanel .mj-support-inbox-screen{display:flex;flex-direction:column}
  #mjSupportPanel .mj-grey-inbox-head{height:70px;flex:0 0 70px;padding:0 16px;display:grid;grid-template-columns:40px 1fr auto;align-items:center;gap:8px;border-bottom:1px solid rgba(255,255,255,.06)}
  #mjSupportPanel .mj-grey-inbox-head h3{margin:0;text-align:center;font-size:16px;font-weight:700;color:#f5f5f5}
  #mjSupportPanel .mj-grey-inbox-actions{display:flex;gap:7px}
  #mjSupportPanel .mj-grey-inbox-content{flex:1;min-height:0;overflow-y:auto;padding:18px}
  #mjSupportPanel .mj-grey-inbox-cta{margin:0 18px 20px;min-height:51px;padding:0 16px;border:0;border-radius:13px;background:#d7d8da;color:#17181b;display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:750;cursor:pointer}
  #mjSupportPanel .mj-grey-inbox-cta span{color:#55585e}
  #mjSupportPanel .mj-grey-empty{position:absolute;left:20px;right:20px;top:50%;transform:translateY(-50%);text-align:center;pointer-events:none}
  #mjSupportPanel .mj-grey-empty-icon{width:58px;height:58px;margin:0 auto 19px;border:1px solid #34363a;border-radius:19px;display:grid;place-items:center;color:#b8bbc0;font-size:24px;background:#191a1d}
  #mjSupportPanel .mj-grey-empty h4{margin:0 0 7px;font-size:17px;color:#f5f5f5}
  #mjSupportPanel .mj-grey-empty p{margin:0;color:#9b9da4;font-size:12px}
  #mjSupportPanel .mj-support-ticket-list{position:relative}
  #mjSupportPanel .mj-support-ticket-item{border:1px solid #303236;background:#17181b;border-radius:13px;padding:14px;margin-bottom:9px}
  #mjSupportPanel .mj-support-ticket-item .t-title{color:#f5f5f5}
  #mjSupportPanel .mj-support-ticket-item .t-meta{color:#9b9da4}
  #mjSupportPanel .mj-grey-chat-head{height:68px;flex:0 0 68px;padding:0 14px;display:flex;align-items:center;gap:12px;border-bottom:1px solid #2b2d31}
  #mjSupportPanel .mj-grey-chat-head>div{flex:1;min-width:0}
  #mjSupportPanel .mj-grey-chat-head h3{margin:0;font-size:14px;color:#f5f5f5}
  #mjSupportPanel .mj-grey-chat-head p{margin:3px 0 0;font-size:10px;color:#9b9da4}
  #mjSupportPanel .mj-grey-chat-label{padding:9px 15px;color:#9b9da4;font-size:11px}
  #mjSupportPanel .mj-support-chat-view{flex-direction:column;background:#101113}
  #mjSupportPanel .mj-support-chat-view.active{display:flex}
  #mjSupportPanel .mj-support-messages{background:#101113}
  #mjSupportPanel .mj-support-msg.bot{background:#222429;color:#f3f3f4}
  #mjSupportPanel .mj-support-compose{background:#151619;border-top:1px solid #303236}
  #mjSupportPanel .mj-support-compose input[type=text]{background:#202226;color:#f4f4f5;border-color:#393b40}
  #mjSupportPanel .mj-support-compose button[type=submit]{background:#d7d8da;color:#17181b}
  #mjSupportPanel .mj-support-actions{padding:10px 14px}
  @media(max-width:600px){#mjSupportPanel.mj-support-panel{position:fixed;right:12px;bottom:88px;width:calc(100vw - 24px);height:min(680px,calc(100dvh - 112px));max-height:calc(100dvh - 112px);min-height:0;border-radius:22px;border:1px solid rgba(255,255,255,.09);padding-bottom:env(safe-area-inset-bottom)}#mjSupportPanel .mj-grey-home-scroll{padding:22px 20px 32px}#mjSupportPanel .mj-grey-inbox-cta{margin-bottom:calc(16px + env(safe-area-inset-bottom))}}
  `;
  document.head.appendChild(greyStyle);

  // A dedicated viewport backdrop makes the help centre a true modal layer.
  var overlayStyle = document.createElement('style');
  overlayStyle.id = 'mj-support-overlay-style';
  overlayStyle.textContent = `
    #mjSupportBackdrop{display:none;position:fixed;inset:0;z-index:100499;background:rgba(5,7,12,.48);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);touch-action:manipulation}
    #mjSupportBackdrop.open{display:block}
    #mjSupportPanel.mj-support-panel{position:fixed;z-index:100500;max-height:calc(100dvh - 32px);min-height:0}
    @media(max-width:600px){
      #mjSupportBackdrop{inset:0 0 0 0}
      #mjSupportPanel.mj-support-panel{left:12px!important;right:12px!important;top:auto!important;bottom:calc(76px + env(safe-area-inset-bottom))!important;width:auto!important;height:min(680px,calc(100dvh - 104px - env(safe-area-inset-bottom)))!important;max-height:calc(100dvh - 104px - env(safe-area-inset-bottom))!important;min-height:0!important;border-radius:22px!important}
    }
    @media(min-width:601px){#mjSupportPanel.mj-support-panel{right:24px;bottom:24px;width:min(430px,calc(100vw - 48px));height:min(720px,calc(100dvh - 48px));border-radius:24px}}
  `;
  document.head.appendChild(overlayStyle);
  var supportBackdrop = document.getElementById('mjSupportBackdrop');
  if (!supportBackdrop) {
    supportBackdrop = document.createElement('div');
    supportBackdrop.id = 'mjSupportBackdrop';
    supportBackdrop.setAttribute('aria-hidden','true');
    supportBackdrop.addEventListener('click', function(){ window.closeMjSupportPanel(); });
    document.body.appendChild(supportBackdrop);
  }
  document.addEventListener('keydown', function(event){
    if (event.key === 'Escape' && document.getElementById('mjSupportPanel')?.classList.contains('open')) {
      window.closeMjSupportPanel();
    }
  });

  var markup=`<div id=\"mjSupportPanel\" class=\"mj-support-panel\" aria-hidden=\"true\">
  <section id=\"mjSupportWelcome\" class=\"mj-support-screen mj-support-welcome\">
    <header class=\"mj-grey-head\">
      <div class=\"mj-grey-mark\" aria-label=\"MJ HUB\"><span></span></div>
      <div class=\"mj-grey-head-actions\">
        <div class=\"mj-grey-avatars\" aria-label=\"Support team\"><span>J</span><span>M</span><span>S</span></div>
        <button type=\"button\" class=\"mj-grey-round-btn\" onclick=\"closeMjSupportPanel()\" aria-label=\"Close support\">×</button>
      </div>
    </header>
    <div class=\"mj-grey-home-scroll\">
      <div class=\"mj-grey-greeting\"><p>Hello <strong id=\"mjSupportGreetingName\">there</strong> 👋,</p><h2>How can we help?</h2></div>
      <div class=\"mj-grey-primary-links\">
        <button type=\"button\" class=\"mj-grey-link-row\" onclick=\"mjSupportShowTab('inbox')\"><span>Messages</span><i class=\"fa-regular fa-message\"></i></button>
        <a class=\"mj-grey-link-row\" href=\"/faq.html\"><span>Help</span><i class=\"fa-regular fa-circle-question\"></i></a>
      </div>
      <button type=\"button\" class=\"mj-grey-send-link\" onclick=\"mjSupportStartNew()\">Send us a message <span>›</span></button>
      <div class=\"mj-grey-search-wrap\"><label class=\"mj-grey-search\"><input id=\"mjSupportHelpSearch\" type=\"search\" placeholder=\"Search for help\" aria-label=\"Search for help\"><i class=\"fa-solid fa-magnifying-glass\"></i></label></div>
      <div class=\"mj-grey-quick-links\" id=\"mjSupportQuickLinks\">
        <a href=\"/faq.html\">How to contact MJ HUB Support <span>›</span></a>
        <a href=\"/faq.html\">FAQs on wallet funding <span>›</span></a>
        <a href=\"/faq.html\">How to resolve a failed order <span>›</span></a>
        <a href=\"/faq.html\">How to manage your account <span>›</span></a>
      </div>
      <div class=\"mj-grey-featured\"><div class=\"mj-grey-section-title\">Popular help articles <a href=\"/faq.html\">View all</a></div>
        <a class=\"mj-grey-article\" href=\"/faq.html\"><strong>How to fund your MJ HUB wallet</strong><span>Steps for adding funds and tracking your payment.</span></a>
        <a class=\"mj-grey-article\" href=\"/faq.html\"><strong>What to do when an order is delayed</strong><span>How to check order status and contact our team.</span></a>
      </div>
    </div>
  </section>
  <section id=\"mjSupportHome\" class=\"mj-support-screen mj-support-inbox-screen\" style=\"display:none\">
    <header class=\"mj-grey-inbox-head\">
      <button type=\"button\" class=\"mj-grey-round-btn\" onclick=\"mjSupportShowTab('home')\" aria-label=\"Back to support home\">‹</button>
      <h3>Messages</h3>
      <div class=\"mj-grey-inbox-actions\"><button type=\"button\" class=\"mj-grey-round-btn\" onclick=\"mjSupportStartNew()\" aria-label=\"Compose message\"><i class=\"fa-regular fa-pen-to-square\"></i></button><button type=\"button\" class=\"mj-grey-round-btn\" onclick=\"closeMjSupportPanel()\" aria-label=\"Close\">×</button></div>
    </header>
    <div class=\"mj-support-ticket-list mj-grey-inbox-content\"><div id=\"mjPrevTicketList\"></div></div>
    <button type=\"button\" class=\"mj-grey-inbox-cta\" onclick=\"mjSupportStartNew()\">Send us a message <span>›</span></button>
  </section>
  <section id=\"mjSupportChat\" class=\"mj-support-chat-view mj-support-screen\">
    <header class=\"mj-grey-chat-head\"><button type=\"button\" class=\"mj-grey-round-btn\" onclick=\"mjSupportShowTab('inbox')\" aria-label=\"Back to messages\">‹</button><div><h3>Messages</h3><p id=\"mjSupportStatus\">MJ HUB Support</p></div><button type=\"button\" class=\"mj-grey-round-btn\" onclick=\"closeMjSupportPanel()\" aria-label=\"Close\">×</button></header>
    <div class=\"mj-grey-chat-label\" id=\"mjChatTicketLabel\"></div>
    <div class=\"mj-support-messages\" id=\"mjSupportMessages\"></div>
    <div class=\"mj-support-actions\" id=\"mjSupportQuickActions\"></div>
    <form class=\"mj-support-compose\" onsubmit=\"return mjSupportSend(event)\">
      <input type=\"file\" id=\"mjSupportFiles\" accept=\"image/*\" multiple hidden>
      <button type=\"button\" class=\"mj-attach-btn\" onclick=\"document.getElementById('mjSupportFiles').click()\" aria-label=\"Attach image\">📎</button>
      <input type=\"text\" id=\"mjSupportInput\" placeholder=\"Type your message…\" maxlength=\"1000\" autocomplete=\"off\">
      <button type=\"submit\">Send</button>
    </form>
  </section>
</div>
`;
  if (!existingPanel && !document.getElementById('mjSupportPanel')) {
    document.body.insertAdjacentHTML('beforeend', markup);
  }

  // The dashboard may render the panel inside a transformed content wrapper.
  // Move it to body so position:fixed is anchored to the viewport, not page flow.
  var supportPanel = document.getElementById('mjSupportPanel');
  if (supportPanel && supportPanel.parentNode !== document.body) {
    document.body.appendChild(supportPanel);
  }

  var helpSearch=document.getElementById('mjSupportHelpSearch');
  if(helpSearch){
    helpSearch.addEventListener('input',function(){
      var term=String(helpSearch.value||'').trim().toLowerCase();
      var groups=[document.getElementById('mjSupportQuickLinks'),document.querySelector('#mjSupportWelcome .mj-grey-featured')];
      groups.forEach(function(group){
        if(!group)return;
        Array.prototype.forEach.call(group.children,function(item){
          var match=!term||String(item.textContent||'').toLowerCase().indexOf(term)!==-1;
          item.style.display=match?'':'none';
        });
      });
    });
  }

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
  // Always portal the panel to body before opening to avoid transformed
  // dashboard ancestors trapping the fixed panel in normal page layout.
  if (p.parentNode !== document.body) document.body.appendChild(p);
  if (window.matchMedia && window.matchMedia('(max-width: 600px)').matches) {
    p.style.setProperty('position', 'fixed', 'important');
    p.style.setProperty('top', 'auto', 'important');
    p.style.setProperty('left', '12px', 'important');
    p.style.setProperty('right', '12px', 'important');
    p.style.setProperty('bottom', '88px', 'important');
    p.style.setProperty('width', 'auto', 'important');
    p.style.setProperty('height', 'min(680px, calc(100dvh - 112px))', 'important');
    p.style.setProperty('max-height', 'calc(100dvh - 112px)', 'important');
    p.style.setProperty('min-height', '0', 'important');
    p.style.setProperty('z-index', '100500', 'important');
  }
  var backdrop = document.getElementById('mjSupportBackdrop');
  if (backdrop) { backdrop.classList.add('open'); backdrop.setAttribute('aria-hidden','false'); }
  document.body.classList.add('mj-support-modal-open');
  p.classList.add('open');
  p.setAttribute('aria-hidden', 'false');
  mjSupportShowTab('home');
  try {
    window.mjSupportClient.auth.getSession().then(function(sessionResult) {
      var sessionUser = sessionResult && sessionResult.data && sessionResult.data.session && sessionResult.data.session.user;
      var meta = sessionUser && sessionUser.user_metadata || {};
      var displayName = String(meta.full_name || meta.name || (sessionUser && sessionUser.email ? sessionUser.email.split('@')[0] : 'there')).trim().split(/\s+/)[0];
      var greeting = document.getElementById('mjSupportGreetingName');
      if (greeting) greeting.textContent = displayName || 'there';
    }).catch(function () {});
  } catch (e) {}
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
  var backdrop = document.getElementById('mjSupportBackdrop');
  if (backdrop) { backdrop.classList.remove('open'); backdrop.setAttribute('aria-hidden','true'); }
  document.body.classList.remove('mj-support-modal-open');
  var floatingWidget = document.getElementById('support-widget');
  if (floatingWidget) floatingWidget.style.visibility = '';
  if (window.mjSupportStopPoll) window.mjSupportStopPoll();
};

window.mjSupportShowTab = function(which) {
  var welcome = document.getElementById('mjSupportWelcome');
  var inbox = document.getElementById('mjSupportHome');
  var chat = document.getElementById('mjSupportChat');
  if (which === 'home') {
    if (welcome) welcome.style.display = 'flex';
    if (inbox) inbox.style.display = 'none';
    if (chat) chat.classList.remove('active');
    if (window.mjSupportStopPoll) window.mjSupportStopPoll();
    if (window._mjSup) window._mjSup.ticketId = null;
    return;
  }
  if (which === 'inbox' || which === 'prev') {
    if (welcome) welcome.style.display = 'none';
    if (inbox) inbox.style.display = 'flex';
    if (chat) chat.classList.remove('active');
    if (window.mjSupportStopPoll) window.mjSupportStopPoll();
    if (which === 'prev' || which === 'inbox') mjSupportLoadPrevious();
    return;
  }
  if (which === 'chat') {
    if (welcome) welcome.style.display = 'none';
    if (inbox) inbox.style.display = 'none';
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
      list.innerHTML = '<div class="mj-grey-empty"><div class="mj-grey-empty-icon"><i class="fa-regular fa-message"></i></div><h4>No messages</h4><p>Messages from the team will be shown here</p></div>';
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
  if (typeof window.openMjSupportPanel === 'function') window.openMjSupportPanel();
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