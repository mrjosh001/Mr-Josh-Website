import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ITERATIONS = 310_000;
const LOCK_MS = 15 * 60 * 1000;
const REAUTH_WINDOW_SECONDS = 10 * 60;
const encoder = new TextEncoder();

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});

function corsHeaders(origin: string | null) {
  const allowed = origin === 'https://app.mjhub.store' ||
    origin === 'https://www.mjhub.store' ||
    (!!origin && /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin));
  return {
    'Access-Control-Allow-Origin': allowed && origin ? origin : 'https://app.mjhub.store',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(body: unknown, status = 200, origin: string | null = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function derivePinHash(pin: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return bytesToBase64(new Uint8Array(bits));
}

function equalConstantTime(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function jwtClaims(token: string): Record<string, unknown> {
  const part = token.split('.')[1];
  if (!part) return {};
  const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('Origin');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, origin);

  try {
    const authorization = req.headers.get('Authorization') || '';
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) return json({ error: 'Sign in again to continue.' }, 401, origin);
    const token = tokenMatch[1];

    // verify_jwt is enabled at the Edge Function gateway; getUser also confirms
    // the token belongs to an active Supabase user before any PIN record is read.
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData.user) return json({ error: 'Your session is no longer valid. Sign in again.' }, 401, origin);
    const userId = userData.user.id;

    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { return json({ error: 'Invalid request.' }, 400, origin); }
    const action = String(body.action || '');
    const deviceId = String(body.device_id || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deviceId)) {
      return json({ error: 'Invalid device registration.' }, 400, origin);
    }

    const { data: existing, error: readError } = await admin
      .from('mj_device_pin_unlocks')
      .select('user_id, device_id, pin_salt, pin_hash, failed_attempts, locked_until')
      .eq('user_id', userId)
      .eq('device_id', deviceId)
      .maybeSingle();
    if (readError) throw readError;

    if (action === 'status') {
      return json({
        has_pin: !!existing,
        locked_until: existing?.locked_until || null,
      }, 200, origin);
    }

    if (!['enroll', 'verify', 'reset'].includes(action)) {
      return json({ error: 'Unsupported PIN action.' }, 400, origin);
    }

    if (action === 'verify') {
      if (!existing) return json({ error: 'PIN setup is required on this device.' }, 404, origin);
      const lockedUntil = existing.locked_until ? Date.parse(existing.locked_until) : 0;
      if (lockedUntil > Date.now()) {
        return json({ error: 'Too many incorrect attempts. Try again later.', locked_until: existing.locked_until }, 429, origin);
      }
      const pin = String(body.pin || '');
      if (!/^\d{6}$/.test(pin)) return json({ error: 'Enter your six-digit PIN.' }, 400, origin);
      const candidate = base64ToBytes(await derivePinHash(pin, base64ToBytes(existing.pin_salt)));
      const expected = base64ToBytes(existing.pin_hash);
      if (!equalConstantTime(candidate, expected)) {
        const { data: limits, error: limitError } = await admin.rpc('mj_pin_record_failure', {
          p_user_id: userId,
          p_device_id: deviceId,
        });
        if (limitError) throw limitError;
        const limit = Array.isArray(limits) ? limits[0] : limits;
        const isLocked = !!limit?.locked_until && Date.parse(limit.locked_until) > Date.now();
        return json({
          error: isLocked ? 'Too many incorrect attempts. This device is locked for 15 minutes.' : 'Incorrect PIN. Try again.',
          failed_attempts: limit?.failed_attempts ?? null,
          locked_until: limit?.locked_until || null,
        }, isLocked ? 429 : 401, origin);
      }
      const { error: updateError } = await admin.from('mj_device_pin_unlocks').update({
        failed_attempts: 0,
        locked_until: null,
        last_verified_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }).eq('user_id', userId).eq('device_id', deviceId);
      if (updateError) throw updateError;
      return json({ success: true }, 200, origin);
    }

    const pin = String(body.pin || '');
    if (!/^\d{6}$/.test(pin)) return json({ error: 'Choose a six-digit PIN.' }, 400, origin);
    if (action === 'enroll' && existing) {
      return json({ error: 'A PIN is already registered on this device. Use PIN recovery.' }, 409, origin);
    }
    if (action === 'reset') {
      if (!existing) return json({ error: 'No PIN is registered on this device.' }, 404, origin);
      const claims = jwtClaims(token);
      // Supabase access tokens carry the authentication method reference (AMR)
      // with its original authentication timestamp. auth_time is generally an
      // OIDC ID-token claim, so use it only if present and otherwise use AMR.
      const amr = Array.isArray(claims.amr) ? claims.amr as Array<Record<string, unknown>> : [];
      const amrTimes = amr
        .filter((entry) => String(entry.method || '') !== 'token_refresh')
        .map((entry) => Number(entry.timestamp || 0))
        .filter((value) => Number.isFinite(value) && value > 0);
      const authTime = Number(claims.auth_time || (amrTimes.length ? Math.max(...amrTimes) : 0));
      if (!authTime || (Date.now() / 1000) - authTime > REAUTH_WINDOW_SECONDS || authTime > (Date.now() / 1000) + 60) {
        return json({ error: 'For security, sign in again before resetting your PIN.' }, 403, origin);
      }
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const pinHash = await derivePinHash(pin, salt);
    const record = {
      user_id: userId,
      device_id: deviceId,
      pin_salt: bytesToBase64(salt),
      pin_hash: pinHash,
      failed_attempts: 0,
      locked_until: null,
      updated_at: new Date().toISOString(),
    };
    const write = action === 'reset'
      ? await admin.from('mj_device_pin_unlocks').update(record).eq('user_id', userId).eq('device_id', deviceId)
      : await admin.from('mj_device_pin_unlocks').insert(record);
    if (write.error) throw write.error;
    return json({ success: true }, 200, origin);
  } catch (error) {
    console.error('[mj-device-pin]', error);
    return json({ error: 'PIN service is temporarily unavailable. Please try again.' }, 500, origin);
  }
});
