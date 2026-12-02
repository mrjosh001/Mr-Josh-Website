/* MJ HUB installed-app PIN unlock. Supabase Auth remains the source of account identity. */
const MJ_PIN_IDLE_MS = 5 * 60 * 1000;
const MJ_PIN_DEVICE_KEY = 'mjhub-pin-device-id';
const MJ_PIN_RESET_KEY = 'mjhub-pin-reset-requested';
const MJ_PIN_UNLOCK_KEY = 'mjhub-pin-unlocked-device';
const MJ_PIN_ACTIVITY_KEY = 'mjhub-pin-last-activity';

function isInstalledMjHubApp() {
    // The passcode gate belongs only to the installed MJ HUB PWA.
    // A phone or tablet opening the ordinary website in Safari/Chrome
    // must never be treated as the installed app.
    try {
        const standalone = window.matchMedia &&
            (window.matchMedia('(display-mode: standalone)').matches ||
             window.matchMedia('(display-mode: minimal-ui)').matches ||
             window.matchMedia('(display-mode: fullscreen)').matches);
        const iosStandalone = window.navigator && window.navigator.standalone === true;
        return Boolean(standalone || iosStandalone);
    } catch (e) { return false; }
}

function mjPinDeviceId() {
    let id = '';
    try { id = localStorage.getItem(MJ_PIN_DEVICE_KEY) || ''; } catch (e) {}
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') id = window.crypto.randomUUID();
        else {
            const bytes = new Uint8Array(16);
            window.crypto.getRandomValues(bytes);
            bytes[6] = (bytes[6] & 15) | 64;
            bytes[8] = (bytes[8] & 63) | 128;
            const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
            id = hex.slice(0,8) + '-' + hex.slice(8,12) + '-' + hex.slice(12,16) + '-' + hex.slice(16,20) + '-' + hex.slice(20);
        }
        try { localStorage.setItem(MJ_PIN_DEVICE_KEY, id); } catch (e) {}
    }
    return id;
}

function mjPinClient() {
    if (typeof supabaseClient !== 'undefined' && supabaseClient) return supabaseClient;
    if (window.__mjPinClient) return window.__mjPinClient;
    if (!window.supabase) throw new Error('Supabase client is not available.');
    // Customer pages that do not expose their page client globally share the
    // same project auth storage key through this lightweight client.
    window.__mjPinClient = window.supabase.createClient(
        'https://atczodlljmlayvldxfmv.supabase.co',
        'sb_publishable_dwbeKLcSG7-nfKzZz8x8Zw_U9FtwJTy',
        { auth: { persistSession: true, autoRefreshToken: true, storage: window.localStorage } }
    );
    return window.__mjPinClient;
}

async function mjPinRequest(payload) {
    const client = mjPinClient();
    const { data, error } = await client.functions.invoke('mj-device-pin', { body: payload });
    if (error) {
        let message = error.message || 'PIN verification is unavailable.';
        try {
            if (error.context && typeof error.context.json === 'function') {
                const details = await error.context.json();
                if (details && details.error) message = details.error;
            }
        } catch (e) {}
        throw new Error(message);
    }
    if (!data || data.error) throw new Error((data && data.error) || 'PIN service returned an invalid response.');
    return data;
}

function mjPinGate(mode, deviceId, lockedUntil) {
    return new Promise(resolve => {
        if (window.__mjPinGateOpen) { resolve(false); return; }
        window.__mjPinGateOpen = true;
        let firstPin = '';
        let busy = false;
        let overlay = document.getElementById('mjPinGate');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'mjPinGate';
            document.body.appendChild(overlay);
        }
        const isVerify = mode === 'verify';
        const isReset = mode === 'reset';
        const isError = mode === 'error';
        overlay.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;min-height:100vh;min-height:100dvh;z-index:2147483647;display:flex;align-items:stretch;justify-content:stretch;overflow:auto;padding:0;background:var(--mj-pin-page,#fff);color:var(--mj-pin-text,#111827);font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;';
        if (isError) {
            overlay.innerHTML = '<style>#mjPinGate{--mj-pin-page:#fff;--mj-pin-card:transparent;--mj-pin-text:#111827;--mj-pin-muted:#8992a3;--mj-pin-soft:#eff5ff;--mj-pin-key:#171923;--mj-pin-line:#e8ebf1;--mj-pin-blue:#1769e8}@media(prefers-color-scheme:dark){#mjPinGate{--mj-pin-page:#090d16;--mj-pin-card:transparent;--mj-pin-text:#f5f7fb;--mj-pin-muted:#9aa8bd;--mj-pin-soft:#172b49;--mj-pin-key:#f5f7fb;--mj-pin-line:#293449;--mj-pin-blue:#65a4ff}}#mjPinGate .mj-pin-shell{width:100%;min-height:100%;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom));text-align:center}#mjPinGate h1{font-size:22px;color:var(--mj-pin-text);margin:0}#mjPinGate p{color:var(--mj-pin-muted);max-width:420px;line-height:1.6}#mjPinGate .mj-pin-primary{width:min(100%,340px);height:50px;border:0;border-radius:14px;background:var(--mj-pin-blue);color:#fff;font-weight:700;font-size:15px}</style><div class="mj-pin-shell"><h1>Secure connection required</h1><p>MJ HUB could not verify this device right now. Check your internet connection and try again.</p><button class="mj-pin-primary" id="mjPinRetry" type="button">Try again</button></div>';
            overlay.querySelector('#mjPinRetry').addEventListener('click', () => {
                overlay.remove(); window.__mjPinGateOpen = false; resolve('retry');
            });
            return;
        }
        const title = isVerify ? 'Enter Passcode' : (isReset ? 'Create New Passcode' : 'Secure Your MJ HUB');
        const subtitle = isVerify ? 'Unlock your account to continue' : 'Create a six-digit passcode for quick access';
        overlay.innerHTML = '<style>' +
            '#mjPinGate{--mj-blue:#1769e8;--mj-ink:#111827;--mj-muted:#8992a3;--mj-line:#e8ebf1;--mj-pin-page:#fff;--mj-pin-card:transparent;--mj-pin-soft:#eff5ff;--mj-pin-key:#171923;}' +
            '@media(prefers-color-scheme:dark){#mjPinGate{--mj-blue:#65a4ff;--mj-ink:#f5f7fb;--mj-muted:#9aa8bd;--mj-line:#293449;--mj-pin-page:#090d16;--mj-pin-card:transparent;--mj-pin-soft:#172b49;--mj-pin-key:#f5f7fb;}}' +
            '#mjPinGate *{box-sizing:border-box}#mjPinGate .mj-pin-shell{width:100%;min-height:100%;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:calc(22px + env(safe-area-inset-top)) 24px calc(20px + env(safe-area-inset-bottom));background:transparent;}' +
            '#mjPinGate .mj-pin-brand{display:flex;align-items:center;gap:9px;font-size:17px;font-weight:850;letter-spacing:-.5px;color:var(--mj-ink)}#mjPinGate .mj-pin-brand img{width:34px;height:34px;object-fit:contain;border-radius:10px;background:var(--mj-pin-soft);padding:3px}#mjPinGate .mj-pin-brand span{color:var(--mj-ink)}' +
            '#mjPinGate .mj-pin-main{width:100%;display:flex;flex-direction:column;align-items:center;margin:auto 0;padding:34px 0 24px}' +
            '#mjPinGate .mj-pin-mark{width:58px;height:58px;border-radius:18px;display:grid;place-items:center;background:var(--mj-pin-soft);margin-bottom:24px;padding:9px}#mjPinGate .mj-pin-mark img{width:100%;height:100%;object-fit:contain;border-radius:10px}' +
            '#mjPinGate h1{font-size:22px;font-weight:750;letter-spacing:-.55px;margin:0;color:var(--mj-ink);text-align:center}' +
            '#mjPinGate .mj-pin-sub{font-size:13px;color:var(--mj-muted);margin:10px 0 0;text-align:center;line-height:1.5}' +
            '#mjPinGate .mj-pin-dots{display:flex;gap:17px;margin:32px 0 8px;min-height:16px;align-items:center}' +
            '#mjPinGate .mj-pin-dot{width:12px;height:12px;border-radius:50%;background:var(--mj-pin-line);transition:background .15s,transform .15s}' +
            '#mjPinGate .mj-pin-dot.filled{background:var(--mj-blue);transform:scale(1.08)}' +
            '#mjPinGate .mj-pin-message{min-height:22px;margin:9px 0 0;font-size:12px;color:#dc2626;text-align:center}' +
            '#mjPinGate .mj-pin-pad{width:min(310px,100%);display:grid;grid-template-columns:repeat(3,1fr);column-gap:16px;row-gap:12px;margin-top:12px}' +
            '#mjPinGate .mj-pin-key{height:62px;border:0;border-radius:18px;background:transparent;color:var(--mj-pin-key);font-size:25px;font-weight:650;cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation}' +
            '#mjPinGate .mj-pin-key:active{background:var(--mj-pin-soft);transform:scale(.97)}' +
            '#mjPinGate .mj-pin-key.utility{font-size:13px;font-weight:750;color:var(--mj-pin-key);background:var(--mj-pin-soft);border:1px solid var(--mj-pin-line);border-radius:14px;min-height:48px;display:flex;align-items:center;justify-content:center;opacity:1}#mjPinGate .mj-pin-key.utility:active{background:var(--mj-pin-line);transform:scale(.96)}#mjPinGate .mj-pin-key.utility:disabled{opacity:.55}' +
            '#mjPinGate .mj-pin-bottom{width:100%;display:flex;justify-content:center;padding:16px 0 8px}' +
            '#mjPinGate .mj-pin-forgot{border:0;background:transparent;color:var(--mj-blue);font-size:13px;font-weight:650;padding:12px;cursor:pointer}' +
            '#mjPinGate .mj-pin-foot{font-size:10px;color:#a3aab6;text-align:center;padding-top:4px}' +
            '#mjPinGate .mj-pin-primary{width:100%;height:50px;border:0;border-radius:14px;background:var(--mj-blue);color:#fff;font-weight:700;font-size:15px;margin-top:18px}' +
            '@media(min-width:700px){#mjPinGate .mj-pin-main{max-width:420px}#mjPinGate .mj-pin-pad{width:min(340px,100%);row-gap:16px}#mjPinGate .mj-pin-key{height:70px}}@media(max-height:650px){#mjPinGate .mj-pin-shell{min-height:100dvh;padding-top:calc(8px + env(safe-area-inset-top));padding-bottom:calc(8px + env(safe-area-inset-bottom))}#mjPinGate .mj-pin-main{padding:12px 0}#mjPinGate .mj-pin-mark{display:none}#mjPinGate .mj-pin-dots{margin:18px 0 0}#mjPinGate .mj-pin-key{height:48px}}' +
            '</style><div class="mj-pin-shell">' +
            '<div class="mj-pin-main"><div class="mj-pin-mark"><img src="/img/IMG_3027.png" alt="MJ HUB"></div><h1 id="mjPinTitle">' + title + '</h1><p class="mj-pin-sub" id="mjPinSubtitle">' + subtitle + '</p>' +
            '<div class="mj-pin-dots" id="mjPinDots" aria-label="Passcode entry progress">' + Array.from({length:6},(_,i)=>'<span class="mj-pin-dot" data-index="'+i+'"></span>').join('') + '</div>' +
            '<p id="mjPinMessage" class="mj-pin-message" role="status" aria-live="polite"></p>' +
            '<div class="mj-pin-pad" id="mjPinPad">' +
            ['1','2','3','4','5','6','7','8','9','clear','0','delete'].map(key=>'<button type="button" class="mj-pin-key '+(key==='clear'||key==='delete'?'utility':'')+'" data-key="'+key+'">'+(key==='clear'?'Clear':key==='delete'?'⌫':key)+'</button>').join('') +
            '</div><form id="mjPinForm" style="display:none"><input id="mjPinInput" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" aria-label="Six-digit passcode"></form></div>' +
            '<div class="mj-pin-bottom">' + (isVerify ? '<button id="mjPinForgot" class="mj-pin-forgot" type="button">Forgot Passcode?</button>' : '<span class="mj-pin-foot">Your passcode is securely protected by MJ HUB</span>') + '</div></div>';
        let entered = '';
        const message = overlay.querySelector('#mjPinMessage');
        const titleEl = overlay.querySelector('#mjPinTitle');
        const subtitleEl = overlay.querySelector('#mjPinSubtitle');
        const dots = Array.from(overlay.querySelectorAll('.mj-pin-dot'));
        const renderDots = () => dots.forEach((dot,i)=>dot.classList.toggle('filled',i<entered.length));
        const setError = text => { message.textContent=text||''; };
        if (lockedUntil && Date.parse(lockedUntil) > Date.now()) {
            const remaining = Math.ceil((Date.parse(lockedUntil) - Date.now()) / 60000);
            setError('Temporarily locked. Try again in about ' + remaining + ' minute(s).');
            overlay.querySelectorAll('.mj-pin-key').forEach(button=>button.disabled=true);
        }
        const resetEntry = () => { entered=''; renderDots(); };
        const complete = async pin => {
            if (busy) return;
            if (!isVerify && !firstPin) {
                firstPin = pin;
                resetEntry();
                titleEl.textContent = 'Confirm Passcode';
                subtitleEl.textContent = 'Enter your six-digit passcode again';
                setError('');
                return;
            }
            if (!isVerify && firstPin !== pin) {
                firstPin = '';
                resetEntry();
                titleEl.textContent = isReset ? 'Create New Passcode' : 'Secure Your MJ HUB';
                subtitleEl.textContent = 'Passcodes did not match. Please start again.';
                setError('Passcodes do not match.');
                return;
            }
            busy=true;
            overlay.querySelectorAll('.mj-pin-key').forEach(button=>button.disabled=true);
            setError(isVerify?'Verifying passcode…':'Saving passcode securely…');
            message.style.color='#687386';
            try {
                await mjPinRequest({action:isVerify?'verify':(isReset?'reset':'enroll'),device_id:deviceId,pin});
                try {
                    sessionStorage.setItem(MJ_PIN_UNLOCK_KEY,deviceId);
                    sessionStorage.setItem(MJ_PIN_ACTIVITY_KEY,String(Date.now()));
                    localStorage.setItem(MJ_PIN_ACTIVITY_KEY,String(Date.now()));
                    localStorage.removeItem(MJ_PIN_RESET_KEY);
                } catch(e) {}
                overlay.remove();window.__mjPinGateOpen=false;resolve(true);
            } catch(error) {
                busy=false;resetEntry();message.style.color='#dc2626';
                setError(error.message||'Could not verify passcode. Try again.');
                overlay.querySelectorAll('.mj-pin-key').forEach(button=>button.disabled=false);
            }
        };
        overlay.querySelector('#mjPinPad').addEventListener('click',event=>{
            const button=event.target.closest('[data-key]');
            if(!button||busy||button.disabled)return;
            const key=button.getAttribute('data-key');
            if(key==='clear'){resetEntry();setError('');return;}
            if(key==='delete'){entered=entered.slice(0,-1);renderDots();setError('');return;}
            if(!/^[0-9]$/.test(key)||entered.length>=6)return;
            entered+=key;renderDots();setError('');
            if(entered.length===6) complete(entered);
        });
        const forgot=overlay.querySelector('#mjPinForgot');
        if(forgot)forgot.addEventListener('click',async()=>{
            if(busy)return;busy=true;forgot.disabled=true;forgot.textContent='Starting recovery…';
            try{
                localStorage.setItem(MJ_PIN_RESET_KEY,deviceId);
                await mjPinClient().auth.signOut();
                window.location.href='auth.html?reason=pin-reset';
            }catch(e){setError('Could not start passcode recovery. Please try again.');forgot.disabled=false;forgot.textContent='Forgot Passcode?';busy=false;}
        });
    });
}
async function mjRequirePinUnlock(session, force) {
    if (!isInstalledMjHubApp()) return true;
    const deviceId = mjPinDeviceId();
    const lastActivity = Number(localStorage.getItem(MJ_PIN_ACTIVITY_KEY) || 0);
    const marker = sessionStorage.getItem(MJ_PIN_UNLOCK_KEY) === deviceId;
    if (!force && marker && lastActivity && Date.now() - lastActivity < MJ_PIN_IDLE_MS) {
        mjStartPinIdleLock(session, deviceId);
        return true;
    }
    try {
        const status = await mjPinRequest({ action: 'status', device_id: deviceId });
        const resetRequested = localStorage.getItem(MJ_PIN_RESET_KEY) === deviceId;
        const mode = resetRequested ? 'reset' : (status.has_pin ? 'verify' : 'setup');
        const unlocked = await mjPinGate(mode, deviceId, status.locked_until);
        if (unlocked) mjStartPinIdleLock(session, deviceId);
        return unlocked;
    } catch (error) {
        const retry = await mjPinGate('error', deviceId, null);
        return retry === 'retry' ? mjRequirePinUnlock(session, true) : false;
    }
}

function mjStartPinIdleLock(session, deviceId) {
    if (window.__mjPinIdleStarted) return;
    window.__mjPinIdleStarted = true;
    const touch = () => {
        try {
            localStorage.setItem(MJ_PIN_ACTIVITY_KEY, String(Date.now()));
            sessionStorage.setItem(MJ_PIN_ACTIVITY_KEY, String(Date.now()));
        } catch (e) {}
    };
    ['pointerdown', 'keydown', 'touchstart', 'click', 'scroll'].forEach(eventName => {
        document.addEventListener(eventName, touch, { passive: true });
    });
    const lockIfIdle = async () => {
        const last = Number(localStorage.getItem(MJ_PIN_ACTIVITY_KEY) || 0);
        if (last && Date.now() - last >= MJ_PIN_IDLE_MS && !window.__mjPinGateOpen) {
            try { sessionStorage.removeItem(MJ_PIN_UNLOCK_KEY); } catch (e) {}
            if (window.__mjPinLockPending) return;
            window.__mjPinLockPending = true;
            await mjRequirePinUnlock(session, true);
            window.__mjPinLockPending = false;
        }
    };
    window.setInterval(lockIfIdle, 15000);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') lockIfIdle();
    });
}



function mjPinBootShield() {
    if (!document.body || document.getElementById('mjPinGate')) return;
    const shield = document.createElement('div');
    shield.id = 'mjPinGate';
    shield.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:22px;background:Canvas;color:CanvasText;font-family:system-ui,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color-scheme:light dark;';
    shield.innerHTML = '<div style="text-align:center"><img src="/img/IMG_3027.png" alt="MJ HUB" style="width:52px;height:52px;object-fit:contain;border-radius:14px;margin-bottom:12px"><br><strong>Securing MJ HUB…</strong><p style="font-size:13px;opacity:.7">Checking this device</p></div>';
    document.body.appendChild(shield);
}

async function mjAutoGuardInstalledPage() {
    if (!isInstalledMjHubApp()) return;
    const path = String(location.pathname || '').toLowerCase();
    if (path.endsWith('/dashboard.html') || path === '/dashboard.html' ||
        path.endsWith('/auth.html') || path.endsWith('/check-email.html')) return;
    mjPinBootShield();
    try {
        const client = mjPinClient();
        const { data, error } = await client.auth.getSession();
        const session = data && data.session;
        if (error || !session || !session.access_token) {
            location.href = 'auth.html';
            return;
        }
        const unlocked = await mjRequirePinUnlock(session, false);
        if (unlocked) {
            const shield = document.getElementById('mjPinGate');
            if (shield) shield.remove();
        }
    } catch (error) {
        console.warn('[MJ HUB PIN] app page guard failed', error);
        const retry = await mjPinGate('error', mjPinDeviceId(), null);
        if (retry === 'retry') await mjAutoGuardInstalledPage();
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mjAutoGuardInstalledPage, { once: true });
} else {
    mjAutoGuardInstalledPage();
}
