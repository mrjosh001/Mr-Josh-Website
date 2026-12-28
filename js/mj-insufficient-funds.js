/* MJ HUB inline insufficient-balance funding sheet.
 * Uses the existing PocketFi VA + webhook-backed deposit verification endpoints.
 * It never submits or retries the interrupted purchase.
 */
(function () {
  'use strict';
  if (window.MJHubFunding) return;

  var state = { busy: false, timer: null, startedAt: 0, amount: 0, sessionId: '', overlay: null };
  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    if (text != null) node.textContent = text;
    return node;
  }
  function money(n) { return '₦' + Math.round(Number(n) || 0).toLocaleString('en-NG'); }
  function apiUrl(action) { return '/api/deposit?action=' + encodeURIComponent(action); }
  async function auth() {
    var sb = window.supabase;
    if (!sb || !sb.createClient) throw new Error('Secure sign-in service is unavailable. Refresh and try again.');
    var client = window.__MJHUB_SUPABASE_CLIENT__;
    if (!client) {
      var url = window.SUPABASE_URL || window.MJ_SUPABASE_URL;
      var key = window.SUPABASE_ANON_KEY || window.MJ_SUPABASE_ANON_KEY;
      if (!url || !key) throw new Error('Could not connect to your account. Please refresh and try again.');
      client = sb.createClient(url, key);
    }
    var result = await client.auth.getSession();
    var session = result && result.data && result.data.session;
    if (!session || !session.access_token) throw new Error('Your session has expired. Sign in again.');
    return { token: session.access_token, client: client };
  }
  async function post(action, token, body) {
    var response = await fetch(apiUrl(action), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify(body || {})
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || data.success === false) throw new Error(data.message || 'Funding request failed. Please try again.');
    return data;
  }
  function stopPolling() {
    if (state.timer) window.clearInterval(state.timer);
    state.timer = null;
  }
  function close() {
    stopPolling();
    if (state.overlay) state.overlay.remove();
    state.overlay = null;
    state.busy = false;
  }
  function showError(message) {
    var node = state.overlay && state.overlay.querySelector('[data-error]');
    if (node) node.textContent = message || '';
  }
  function buildSheet() {
    var overlay = el('div', { class: 'mjhub-fund-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mjhub-fund-title' });
    overlay.innerHTML = '<section class="mjhub-fund-sheet"><button type="button" class="mjhub-fund-close" aria-label="Close">×</button><div class="mjhub-fund-mark">MJ</div><p class="mjhub-fund-kicker">SECURE WALLET FUNDING</p><h2 id="mjhub-fund-title">Add funds and continue</h2><p class="mjhub-fund-copy">Your purchase details are staying on this page. Fund your wallet below, then return and confirm the purchase.</p><div class="mjhub-fund-amount"><span>Wallet credit</span><strong data-credit></strong></div><div class="mjhub-fund-fields" data-fields><label>Full legal name<input autocomplete="name" name="full_name" placeholder="As shown on your bank account"></label><label>Phone number<input autocomplete="tel" inputmode="tel" name="phone" placeholder="08012345678"></label><button type="button" class="mjhub-fund-primary" data-generate>Continue</button></div><div class="mjhub-fund-details" data-details hidden><div class="mjhub-fund-detail"><span>Bank</span><strong data-bank></strong></div><div class="mjhub-fund-detail"><span>Account name</span><strong data-account-name></strong></div><div class="mjhub-fund-account"><span>Transfer exactly</span><strong data-send></strong><button type="button" data-copy>Copy amount</button></div><div class="mjhub-fund-detail"><span>Account number</span><strong data-account></strong><button type="button" data-copy-account>Copy account</button></div><p class="mjhub-fund-note">Use this account for this transfer only. Your wallet updates after the payment is confirmed.</p><p class="mjhub-fund-status" data-status>Waiting for transfer confirmation…</p><button type="button" class="mjhub-fund-secondary" data-done disabled>Return to purchase</button></div><p class="mjhub-fund-error" data-error role="alert"></p></section>';
    document.body.appendChild(overlay);
    state.overlay = overlay;
    overlay.querySelector('.mjhub-fund-close').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    overlay.querySelector('[data-copy]').addEventListener('click', function () {
      navigator.clipboard && navigator.clipboard.writeText(String(state.gross || ''));
    });
    overlay.querySelector('[data-copy-account]').addEventListener('click', function () {
      var value = overlay.querySelector('[data-account]').textContent;
      navigator.clipboard && navigator.clipboard.writeText(value);
    });
    overlay.querySelector('[data-generate]').addEventListener('click', begin);
    overlay.querySelector('[data-done]').addEventListener('click', function () {
      close();
      window.dispatchEvent(new CustomEvent('mjhub:wallet-funded', { detail: { amount: state.amount } }));
    });
    return overlay;
  }
  async function begin() {
    if (state.busy) return;
    state.busy = true;
    var btn = state.overlay.querySelector('[data-generate]');
    btn.disabled = true;
    btn.textContent = 'Preparing account…';
    showError('');
    try {
      var session = await auth();
      var va = await post('virtual_account', session.token, {
        create: true,
        full_name: state.overlay.querySelector('[name="full_name"]').value.trim(),
        phone: state.overlay.querySelector('[name="phone"]').value.trim()
      });
      var account = va.data || {};
      if (!account.account_number) throw new Error('Your transfer account could not be prepared. Please try again.');
      var intent = await post('va_begin', session.token, { amount: state.amount });
      var details = intent.data || {};
      state.gross = Number(details.exact_to_send);
      state.startedAt = Date.now();
      state.sessionId = details.session_id || '';
      state.token = session.token;
      state.overlay.querySelector('[data-bank]').textContent = account.bank || 'Bank transfer';
      state.overlay.querySelector('[data-account-name]').textContent = account.account_name || 'MJ HUB';
      state.overlay.querySelector('[data-account]').textContent = details.account_number || account.account_number;
      state.overlay.querySelector('[data-send]').textContent = money(state.gross);
      state.overlay.querySelector('[data-fields]').hidden = true;
      state.overlay.querySelector('[data-details]').hidden = false;
      state.busy = false;
      poll();
      state.timer = window.setInterval(poll, 5000);
    } catch (error) {
      state.busy = false;
      btn.disabled = false;
      btn.textContent = 'Try again';
      showError(error.message || 'Could not prepare funding. Please try again.');
    }
  }
  async function poll() {
    if (!state.overlay || !state.token || state.credited) return;
    try {
      var result = await post('verify_deposit', state.token, { amount: state.amount, since: state.startedAt });
      if (result.credited) {
        state.credited = true;
        stopPolling();
        state.overlay.querySelector('[data-status]').textContent = 'Payment confirmed. Your wallet has been updated.';
        state.overlay.querySelector('[data-done]').disabled = false;
        state.overlay.querySelector('[data-done]').textContent = 'Return to purchase';
      }
    } catch (_) { /* transient checks stay invisible; webhook remains the source of truth */ }
  }
  function open(amount) {
    var n = Math.ceil(Number(amount) || 0);
    if (!(n >= 500) || state.overlay) return;
    state.amount = n;
    state.credited = false;
    state.gross = 0;
    var overlay = buildSheet();
    overlay.querySelector('[data-credit]').textContent = money(n);
  }
  var style = el('style');
  style.textContent = '.mjhub-fund-overlay{position:fixed;inset:0;z-index:2147483000;background:rgba(2,6,23,.72);backdrop-filter:blur(12px);display:flex;align-items:center;justify-content:center;padding:18px}.mjhub-fund-sheet{position:relative;width:min(100%,440px);max-height:92dvh;overflow:auto;background:var(--card-solid,#101827);color:var(--text,#f8fafc);border:1px solid var(--border,rgba(148,163,184,.2));border-radius:24px;padding:26px;box-shadow:0 24px 80px #0008;font:inherit}.mjhub-fund-close{position:absolute;right:16px;top:12px;border:0;background:transparent;color:inherit;font-size:30px;cursor:pointer}.mjhub-fund-mark{width:42px;height:42px;border-radius:14px;background:#2563eb;color:white;display:grid;place-items:center;font-weight:800}.mjhub-fund-kicker{font-size:10px;letter-spacing:1.8px;color:#60a5fa;font-weight:800;margin:18px 0 6px}.mjhub-fund-sheet h2{font-size:23px;margin:0 0 8px}.mjhub-fund-copy,.mjhub-fund-note{color:var(--muted,#94a3b8);font-size:13px;line-height:1.55}.mjhub-fund-amount,.mjhub-fund-detail,.mjhub-fund-account{background:rgba(148,163,184,.08);border:1px solid var(--border,rgba(148,163,184,.16));border-radius:14px;padding:13px;margin:14px 0;display:flex;justify-content:space-between;gap:12px;align-items:center}.mjhub-fund-amount span,.mjhub-fund-detail span,.mjhub-fund-account span{font-size:12px;color:var(--muted,#94a3b8)}.mjhub-fund-fields label{display:block;font-size:12px;margin:14px 0;color:var(--muted,#94a3b8)}.mjhub-fund-fields input{display:block;width:100%;margin-top:7px;padding:13px;border:1px solid var(--border,rgba(148,163,184,.2));border-radius:12px;background:var(--input-bg,#0b1220);color:var(--text,#fff);font:inherit}.mjhub-fund-primary,.mjhub-fund-secondary{width:100%;border:0;border-radius:13px;padding:14px;background:#2563eb;color:white;font-weight:700;cursor:pointer}.mjhub-fund-primary:disabled,.mjhub-fund-secondary:disabled{opacity:.5;cursor:not-allowed}.mjhub-fund-account{display:block}.mjhub-fund-account strong{display:block;font-size:25px;margin:6px 0}.mjhub-fund-account button,.mjhub-fund-detail button{border:0;background:transparent;color:#60a5fa;font-weight:700}.mjhub-fund-status{font-size:13px;color:#60a5fa;text-align:center}.mjhub-fund-error{color:#f87171;font-size:12px;min-height:18px}.mjhub-fund-secondary{margin-top:8px}.mjhub-fund-details[hidden],.mjhub-fund-fields[hidden]{display:none!important}@media(prefers-reduced-motion:no-preference){.mjhub-fund-sheet{animation:mjFundIn .18s ease-out}@keyframes mjFundIn{from{transform:translateY(12px);opacity:.6}to{transform:none;opacity:1}}}';
  document.head.appendChild(style);
  window.MJHubFunding = { open: open, close: close };
})();
