/* MJ HUB installed-app PIN unlock. Supabase Auth remains the source of account identity. */
const MJ_PIN_IDLE_MS = 5 * 60 * 1000;
const MJ_PIN_DEVICE_KEY = 'mjhub-pin-device-id';
const MJ_PIN_RESET_KEY = 'mjhub-pin-reset-requested';
const MJ_PIN_UNLOCK_KEY = 'mjhub-pin-unlocked-device';
const MJ_PIN_ACTIVITY_KEY = 'mjhub-pin-last-activity';

function isInstalledMjHubApp() {
    // Passcode protection applies to the MJ HUB mobile experience on Android
    // and iPhone/iPad, whether installed as a PWA or opened in the browser.
    try {
        const ua = String(window.navigator.userAgent || '');
        const mobileDevice = /Android|iPhone|iPad|iPod/i.test(ua) ||
            (window.navigator.platform === 'MacIntel' && Number(window.navigator.maxTouchPoints || 0) > 1);
        return mobileDevice;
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
            overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:22px;background:rgba(5,8,16,.98);color:#f8fafc;font-family:system-ui,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';
            document.body.appendChild(overlay);
        }
        const isVerify = mode === 'verify';
        const isReset = mode === 'reset';
        const isError = mode === 'error';
        if (isError) {
            overlay.innerHTML = '<div style="width:min(390px,100%);padding:28px 22px;border:1px solid rgba(148,163,184,.22);border-radius:24px;background:#111827;text-align:center">' +
                '<div style="font-size:28px;margin-bottom:14px">🔒</div><h1 style="font-size:22px;margin:0 0 10px">Secure connection required</h1>' +
                '<p style="color:#aab6c8;font-size:14px;line-height:1.55">MJ HUB could not verify this device right now. Check your internet connection and try again.</p>' +
                '<button id="mjPinRetry" type="button" style="width:100%;height:50px;border:0;border-radius:13px;background:#6366f1;color:white;font-weight:700">Retry</button></div>';
            overlay.querySelector('#mjPinRetry').addEventListener('click', () => {
                overlay.remove(); window.__mjPinGateOpen = false; resolve('retry');
            });
            return;
        }
        const title = isVerify ? 'Welcome back' : (isReset ? 'Create a new PIN' : 'Secure your MJ HUB app');
        const subtitle = isVerify
            ? 'Enter your six-digit PIN to unlock this device.'
            : 'Create a six-digit PIN for quick and secure access on this device.';
        overlay.innerHTML = '<div style="width:min(390px,100%);padding:28px 22px;border:1px solid rgba(148,163,184,.22);border-radius:24px;background:linear-gradient(160deg,#111827,#090d17);box-shadow:0 24px 80px rgba(0,0,0,.45);text-align:center">' +
            '<div style="width:58px;height:58px;margin:0 auto 18px;border-radius:18px;display:grid;place-items:center;background:rgba(99,102,241,.16);font-size:27px">🔐</div>' +
            '<h1 id="mjPinTitle" style="font-size:23px;font-weight:750;margin:0 0 9px">' + title + '</h1>' +
            '<p id="mjPinSubtitle" style="font-size:14px;line-height:1.55;color:#aab6c8;margin:0 0 22px">' + subtitle + '</p>' +
            '<form id="mjPinForm" autocomplete="off"><input id="mjPinInput" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" minlength="6" autocomplete="one-time-code" aria-label="Six-digit PIN" placeholder="••••••" style="box-sizing:border-box;width:100%;height:58px;border:1px solid #475569;border-radius:14px;background:#080d18;color:#fff;text-align:center;font-size:25px;letter-spacing:12px;padding:0 12px;outline:none">' +
            '<p id="mjPinMessage" role="status" aria-live="polite" style="min-height:22px;color:#fca5a5;font-size:13px;margin:12px 0 8px"></p>' +
            '<button id="mjPinSubmit" type="submit" style="width:100%;height:50px;border:0;border-radius:13px;background:#6366f1;color:white;font-weight:700;font-size:15px">Continue</button></form>' +
            (isVerify ? '<button id="mjPinForgot" type="button" style="margin-top:16px;border:0;background:transparent;color:#c7d2fe;font-size:13px">Forgot PIN? Sign in again</button>' : '') +
            '<p style="margin:20px 0 0;color:#64748b;font-size:11px">Protected by MJ HUB and Supabase</p></div>';
        const input = overlay.querySelector('#mjPinInput');
        const message = overlay.querySelector('#mjPinMessage');
        const submit = overlay.querySelector('#mjPinSubmit');
        const form = overlay.querySelector('#mjPinForm');
        if (lockedUntil && Date.parse(lockedUntil) > Date.now()) {
            const remaining = Math.ceil((Date.parse(lockedUntil) - Date.now()) / 60000);
            message.textContent = 'This device is temporarily locked. Try again in about ' + remaining + ' minute(s).';
            input.disabled = true;
            submit.disabled = true;
            submit.style.opacity = '.5';
        }
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (busy || input.disabled) return;
            const pin = String(input.value || '').trim();
            if (!/^\d{6}$/.test(pin)) { message.textContent = 'Enter exactly six digits.'; input.focus(); return; }
            if (!isVerify && !firstPin) {
                firstPin = pin;
                input.value = '';
                overlay.querySelector('#mjPinTitle').textContent = 'Confirm your PIN';
                overlay.querySelector('#mjPinSubtitle').textContent = 'Enter the same six-digit PIN once more.';
                submit.textContent = 'Confirm PIN';
                message.textContent = '';
                input.focus();
                return;
            }
            if (!isVerify && firstPin !== pin) {
                firstPin = '';
                input.value = '';
                overlay.querySelector('#mjPinTitle').textContent = isReset ? 'Create a new PIN' : 'Secure your MJ HUB app';
                overlay.querySelector('#mjPinSubtitle').textContent = 'The PINs did not match. Create your six-digit PIN again.';
                submit.textContent = 'Continue';
                message.textContent = 'PINs do not match. Try again.';
                input.focus();
                return;
            }
            busy = true;
            submit.disabled = true;
            submit.textContent = isVerify ? 'Checking…' : 'Saving…';
            message.style.color = '#aab6c8';
            message.textContent = 'Securing your device…';
            try {
                await mjPinRequest({ action: isVerify ? 'verify' : (isReset ? 'reset' : 'enroll'), device_id: deviceId, pin });
                try {
                    sessionStorage.setItem(MJ_PIN_UNLOCK_KEY, deviceId);
                    sessionStorage.setItem(MJ_PIN_ACTIVITY_KEY, String(Date.now()));
                    localStorage.setItem(MJ_PIN_ACTIVITY_KEY, String(Date.now()));
                    localStorage.removeItem(MJ_PIN_RESET_KEY);
                } catch (e) {}
                overlay.remove();
                window.__mjPinGateOpen = false;
                resolve(true);
            } catch (error) {
                message.style.color = '#fca5a5';
                message.textContent = error.message || 'Could not verify PIN.';
                input.value = '';
                input.focus();
                submit.disabled = false;
                submit.textContent = isVerify ? 'Unlock MJ HUB' : 'Try again';
                busy = false;
            }
        });
        const forgot = overlay.querySelector('#mjPinForgot');
        if (forgot) forgot.addEventListener('click', async () => {
            if (busy) return;
            busy = true;
            forgot.disabled = true;
            forgot.textContent = 'Signing out…';
            try {
                localStorage.setItem(MJ_PIN_RESET_KEY, deviceId);
                await mjPinClient().auth.signOut();
                window.location.href = 'auth.html?reason=pin-reset';
            } catch (e) {
                message.textContent = 'Could not start PIN recovery. Please try again.';
                forgot.disabled = false;
                forgot.textContent = 'Forgot PIN? Sign in again';
                busy = false;
            }
        });
        setTimeout(() => { try { input.focus(); } catch (e) {} }, 60);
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
    shield.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:22px;background:rgba(5,8,16,.98);color:#f8fafc;font-family:system-ui,-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;';
    shield.innerHTML = '<div style="text-align:center;color:#cbd5e1"><div style="font-size:28px;margin-bottom:12px">🔐</div><strong>Securing MJ HUB…</strong><p style="font-size:13px;color:#94a3b8">Checking this device</p></div>';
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
