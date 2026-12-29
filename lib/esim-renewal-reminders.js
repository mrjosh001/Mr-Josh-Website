import { createClient } from '@supabase/supabase-js';
import { sendEmailWithFallback } from '../lib/email-provider.js';
import { sendPushToUser } from '../lib/push.js';

const SUPABASE_URL = process.env.ESIM_SUPABASE_URL;
const SERVICE_KEY = process.env.ESIM_SUPABASE_SERVICE_ROLE_KEY;
const supabase = SUPABASE_URL && SERVICE_KEY
  ? createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    })
  : null;

const PLAN_DAYS = { '1m': 30, '3m': 90, '6m': 180, '12m': 365, 'real_tmobile_1m': 30, 'boot_tmo_1m': 30, 'national_plus_1m': 30, 'national_plus_3m': 90, 'national_plus_6m': 180, 'national_plus_9m': 270 };
const STAGES = {
  5: { key: '5d', column: 'reminder_5d_sent_at', claim: 'reminder_5d_claimed_at', label: 'days' },
  1: { key: '1d', column: 'reminder_1d_sent_at', claim: 'reminder_1d_claimed_at', label: '1 day', subject: 'Your MJ HUB Mobile eSIM expires tomorrow' },
  0: { key: 'expiry', column: 'reminder_expiry_sent_at', claim: 'reminder_expiry_claimed_at', label: 'today', subject: 'Your MJ HUB Mobile eSIM expires today' },
  postExpiry: { key: 'post_expiry', column: 'reminder_post_expiry_sent_at', claim: 'reminder_post_expiry_claimed_at', label: 'service update', subject: 'Your MJ HUB Mobile eSIM service has expired' }
};
const CARRIERS = { tmobile: 'T-Mobile', att: 'AT&T', lyca: 'Lyca Mobile', boot_tmo: 'Boot by T-Mobile', lyca_uk: 'Lyca Mobile UK' };

function durationDaysForOrder(order) {
  const saved = Number(order?.plan_days);
  if (Number.isInteger(saved) && saved > 0 && saved <= 730) return saved;
  return PLAN_DAYS[String(order?.plan_id || '').trim()] || 0;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

function localDateKey(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(value);
  const get = (type) => parts.find((part) => part.type === type)?.value || '';
  return get('year') + '-' + get('month') + '-' + get('day');
}

function dateKeyNumber(key) {
  const [year, month, day] = key.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function formatExpiry(value) {
  return new Intl.DateTimeFormat('en-NG', {
    timeZone: 'Africa/Lagos', day: 'numeric', month: 'long', year: 'numeric'
  }).format(value);
}

function maskPhone(value) {
  const raw = String(value || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7) return '';
  const countryCodeLength = raw.startsWith('+') ? Math.max(1, Math.min(3, digits.length - 10)) : 0;
  const prefix = raw.startsWith('+') ? '+' + digits.slice(0, countryCodeLength) : digits.slice(0, 2);
  return prefix + ' •••• ' + digits.slice(-4);
}

function maskImei(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length < 7) return '';
  return digits.slice(0, 2) + '•••••••••' + digits.slice(-4);
}

function buildReminderEmail({ fullName, order, stage, expiry, daysRemaining, activationEstimated }) {
  const greeting = fullName ? 'Hello ' + escapeHtml(fullName) + ',' : 'Hello,';
  const carrier = String(order.carrier_label || '').trim() || CARRIERS[String(order.carrier || '').toLowerCase()] || String(order.carrier || '').trim();
  const plan = String(order.plan_name || 'Your eSIM plan').trim();
  const phone = maskPhone(order.phone_number);
  const imei = maskImei(order.imei);
  const isUrgent = daysRemaining <= 1;
  const isExpired = daysRemaining < 0;
  const isPostExpiry = stage.key === 'post_expiry';
  const headline = isPostExpiry
    ? 'Your eSIM service is no longer active.'
    : isExpired
    ? (activationEstimated ? 'Your eSIM plan may have expired.' : 'Your eSIM plan has expired.')
    : daysRemaining === 0
    ? 'Your eSIM plan expires today.'
    : daysRemaining === 1
      ? 'Only 1 day left to renew.'
      : 'Your eSIM is expiring soon.';
  const urgency = isPostExpiry
    ? (activationEstimated
      ? 'Based on your original order date, your estimated eSIM plan period ended on ' + formatExpiry(expiry) + '.'
      : 'Your eSIM plan expired on ' + formatExpiry(expiry) + '. The plan is now beyond its 24-hour expiry period.')
    : activationEstimated
    ? (isExpired
      ? 'Based on your original order date, your eSIM plan is estimated to have expired on ' + formatExpiry(expiry) + '.'
      : daysRemaining === 0
        ? 'Based on your original order date, your eSIM plan is estimated to expire today.'
        : daysRemaining === 1
          ? 'Based on your original order date, your eSIM plan is estimated to expire tomorrow.'
          : 'Based on your original order date, your eSIM plan is estimated to expire in ' + daysRemaining + ' days.')
    : isExpired
      ? 'Your eSIM plan expired on ' + formatExpiry(expiry) + '.'
      : daysRemaining === 0
        ? 'Your eSIM plan is scheduled to expire today.'
        : daysRemaining === 1
          ? 'Your eSIM plan is scheduled to expire tomorrow.'
          : 'Your eSIM plan is scheduled to expire in ' + daysRemaining + ' days.';
  const detailRows = [
    carrier ? '<tr><td class="muted" style="padding:7px 0;color:#64748b">Network</td><td style="padding:7px 0;text-align:right;font-weight:700">' + escapeHtml(carrier) + '</td></tr>' : '',
    plan ? '<tr><td class="muted" style="padding:7px 0;color:#64748b">Plan</td><td style="padding:7px 0;text-align:right;font-weight:700">' + escapeHtml(plan) + '</td></tr>' : '',
    phone ? '<tr><td class="muted" style="padding:7px 0;color:#64748b">Phone number</td><td style="padding:7px 0;text-align:right;font-weight:700;letter-spacing:.4px">' + escapeHtml(phone) + '</td></tr>' : '',
    imei ? '<tr><td class="muted" style="padding:7px 0;color:#64748b">IMEI</td><td style="padding:7px 0;text-align:right;font-weight:700;letter-spacing:.4px">' + escapeHtml(imei) + '</td></tr>' : ''
  ].filter(Boolean).join('');
  const appUrl = String(process.env.APP_URL || 'https://mjhub.store').replace(/\/$/, '');
  const renewUrl = appUrl + '/esim-orders.html';
  const countdown = isPostExpiry ? 'SERVICE EXPIRED' : daysRemaining < 0 ? 'PLAN EXPIRED' : daysRemaining === 0 ? 'EXPIRES TODAY' : daysRemaining === 1 ? '1 DAY LEFT' : daysRemaining + ' DAYS LEFT';
  const renewalAction = isPostExpiry
    ? 'Your previous plan is no longer active. Renew your eSIM plan or purchase another available plan to restore service. Availability and renewal eligibility depend on your carrier.'
    : isExpired
    ? (activationEstimated
      ? 'Your estimated plan period has ended. Check your line status, then renew your eSIM plan or top up your eSIM balance if you want to continue service.'
      : 'Your plan has expired. Renew your eSIM plan or top up your eSIM balance to restore or continue your service, subject to carrier availability.')
    : 'To avoid interruption to your messaging, calling, and mobile data services, please renew your eSIM plan or top up your eSIM balance before it expires.';
  const text = [
    'MJ HUB Mobile',
    headline,
    urgency,
    renewalAction,
    'Keep your connection active with MJ HUB Mobile.',
    (activationEstimated ? 'Estimated expiry date (based on order date): ' : 'Expiry date: ') + formatExpiry(expiry),
    phone ? 'Phone number: ' + phone : '',
    imei ? 'IMEI: ' + imei : '',
    'Renew your plan or top up your balance: ' + renewUrl
  ].filter(Boolean).join('\n\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(stage.subject)}</title>
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
body{margin:0;padding:24px 12px;background:#f1f5f9;color:#172033;font-family:Arial,Helvetica,sans-serif}
.email-shell{max-width:600px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden}
.email-header{padding:25px 24px;background:#fff;color:#172033;border-bottom:1px solid #e2e8f0}
.email-body{padding:28px 24px;background:#fff;color:#172033;line-height:1.65}
.details{padding:16px 18px;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:12px}
.muted{color:#64748b}
.cta{display:block;padding:15px 18px;border-radius:10px;background:#1769d2;color:#fff!important;text-decoration:none;text-align:center;font-weight:700}
.footer{padding:18px 24px;background:#f8fafc;color:#64748b;text-align:center;font-size:12px}
@media(prefers-color-scheme:dark){
 body{background:#0b1220!important;color:#e5e7eb!important}
 .email-shell{background:#111827!important;border-color:#334155!important}
 .email-header,.email-body{background:#111827!important;color:#f3f4f6!important;border-color:#334155!important}
 .details{background:#1f2937!important;border-color:#374151!important}
 .muted{color:#cbd5e1!important}
 .footer{background:#0f172a!important;color:#9ca3af!important}
 h1,h2,strong,td{color:#f3f4f6}
 .cta{background:#3b82f6!important;color:#fff!important}
}
</style>
</head>
<body>
<div class="email-shell">
  <div class="email-header"><div style="font-size:20px;font-weight:800;letter-spacing:.2px">MJ HUB Mobile</div></div>
  <div class="email-body">
    <div style="font-size:12px;font-weight:700;letter-spacing:1px;color:#2563eb;margin-bottom:10px">${isPostExpiry ? 'eSIM SERVICE UPDATE' : 'eSIM RENEWAL REMINDER'}</div>
    <h1 style="font-size:26px;line-height:1.25;margin:0 0 14px;color:inherit">${headline}</h1>
    <p style="margin:0 0 18px">${greeting}</p>
    <p style="margin:0 0 20px">${urgency} ${renewalAction}</p>
    <div class="details">
      <div style="font-weight:700;margin-bottom:10px">Your eSIM information</div>
      <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px">
        ${detailRows}
        <tr><td class="muted" style="padding:7px 0;color:#64748b">Expiry date</td><td style="padding:7px 0;text-align:right;font-weight:700">${escapeHtml(formatExpiry(expiry))}</td></tr>
      </table>
      <div style="margin-top:14px;padding-top:13px;border-top:1px solid #cbd5e1;text-align:center;font-size:18px;font-weight:800;color:${isUrgent ? '#dc2626' : '#1769d2'}">${countdown}</div>
    </div>
    <p style="margin:20px 0">Keep your connection active and enjoy continued access to your services with MJ HUB Mobile.</p>
    <a class="cta" href="${escapeHtml(renewUrl)}">RENEW PLAN / TOP UP BALANCE</a>
    <p style="margin:16px 0 0;font-size:12px;color:#64748b;text-align:center">Sign in to your MJ HUB account to manage your eSIM.</p>
  </div>
  <div class="footer">MJ HUB Mobile</div>
</div>
</body>
</html>`;
  return { html, text };
}

function getSender() {
  const configured = String(process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || '').trim();
  const match = configured.match(/<([^>]+)>/);
  const address = match ? match[1].trim() : configured;
  return address.includes('@') ? 'MJ HUB Mobile <' + address + '>' : 'MJ HUB Mobile <noreply@mjhub.store>';
}

async function claimReminder(orderId, stage, now) {
  const leaseCutoff = new Date(now.getTime() - 26 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase.from('esim_orders')
    .update({ [stage.claim]: now.toISOString() })
    .eq('id', orderId)
    .is(stage.column, null)
    .or(stage.claim + '.is.null,' + stage.claim + '.lt.' + leaseCutoff)
    .select('id')
    .maybeSingle();
  if (error) throw error;
  return Boolean(data?.id);
}

async function processReminder(order, profile, now) {
  const days = durationDaysForOrder(order);
  if (!days) return { skipped: true, reason: 'missing_duration' };
  // Match the customer eSIM orders page: use confirmed delivery/activation when
  // available, otherwise estimate from the original order date for legacy rows.
  const activationValue = order.activated_at || order.created_at;
  if (!activationValue) return { skipped: true, reason: 'missing_activation' };
  const activationEstimated = !order.activated_at;
  const expiry = new Date(new Date(activationValue).getTime() + days * 86400000);
  if (!Number.isFinite(expiry.getTime())) return { skipped: true, reason: 'invalid_expiry' };

  // A refill creates a new order linked to this one. Never send stale expiry
  // notices for a line that already has a paid, processing, or completed renewal.
  const { data: renewals, error: renewalError } = await supabase.from('esim_orders')
    .select('id,status')
    .eq('renewed_from_order_id', order.id)
    .in('status', ['paid', 'processing', 'completed'])
    .limit(1);
  if (renewalError) throw renewalError;
  if (renewals?.length) return { skipped: true, reason: 'renewed' };

  const daysRemaining = Math.round((dateKeyNumber(localDateKey(expiry)) - dateKeyNumber(localDateKey(now))) / 86400000);
  const postExpiryDue = now.getTime() >= expiry.getTime() + 24 * 60 * 60 * 1000;
  if (!postExpiryDue && daysRemaining > 5) return { skipped: true, reason: 'not_due' };
  const stage = postExpiryDue
    ? STAGES.postExpiry
    : daysRemaining <= 0 ? STAGES[0] : daysRemaining === 1 ? STAGES[1] : STAGES[5];
  stage.subject = postExpiryDue
    ? 'Your MJ HUB Mobile eSIM service has expired'
    : daysRemaining < 0
      ? 'Your MJ HUB Mobile eSIM plan has expired'
      : daysRemaining === 0
        ? 'Your MJ HUB Mobile eSIM expires today'
        : daysRemaining === 1
          ? 'Your MJ HUB Mobile eSIM expires tomorrow'
          : 'Your MJ HUB Mobile eSIM expires in ' + daysRemaining + ' days';
  const email = String(order.customer_email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { skipped: true, reason: 'missing_customer_email' };
  if (!(await claimReminder(order.id, stage, now))) return { skipped: true, reason: 'already_claimed_or_sent' };

  try {
    const { html, text } = buildReminderEmail({
      fullName: String(profile?.full_name || '').trim(),
      order,
      stage,
      expiry,
      daysRemaining,
      activationEstimated
    });
    await sendEmailWithFallback({
      from: getSender(),
      to: [email],
      subject: stage.subject,
      html,
      text
    }, { context: 'esim-renewal-' + stage.key });
    const { error: sentError } = await supabase.from('esim_orders').update({
      [stage.column]: now.toISOString(),
      [stage.claim]: null,
      reminder_error: null
    }).eq('id', order.id);
    if (sentError) throw sentError;

    // Only notify after the reminder email provider accepted the message and
    // its sent timestamp was persisted. The stable tag helps clients collapse
    // duplicate browser notifications for the same order and reminder stage.
    if (order.user_id) {
      const reminderMessage = stage.key === 'post_expiry'
        ? 'Your eSIM service has expired. Open My eSIM to review your plan.'
        : daysRemaining === 0
          ? 'Your eSIM plan expires today. Open My eSIM to renew.'
          : daysRemaining === 1
            ? 'Your eSIM plan expires tomorrow. Open My eSIM to renew.'
            : 'Your eSIM plan expires in ' + daysRemaining + ' days. Open My eSIM to renew.';
      try {
        await sendPushToUser(supabase, order.user_id, {
          title: stage.key === 'post_expiry' ? 'Your eSIM service has expired' : 'Your eSIM expiry reminder',
          body: reminderMessage,
          url: '/esim-orders.html',
          type: 'esim',
          tag: 'esim-expiry-' + order.id + '-' + stage.key
        });
      } catch (notificationError) {
        console.warn('[esim renewal reminder] popup notification failed for order ' + order.id + ':', notificationError?.message || notificationError);
      }
    }
    return { sent: true, stage: stage.key, activationEstimated };
  } catch (error) {
    await supabase.from('esim_orders').update({
      [stage.claim]: null,
      reminder_error: String(error?.message || error).slice(0, 1000)
    }).eq('id', order.id);
    console.error('[esim renewal reminder] send failed for order ' + order.id + ':', error?.message || error);
    return { failed: true, stage: stage.key };
  }
}

export async function runEsimRenewalReminders() {
  if (!supabase) throw new Error('eSIM database connection is not configured.');
  const now = new Date();
  const totals = { scanned: 0, sent: 0, failed: 0, skipped: 0, estimated_activation: 0, missing_activation: 0, missing_duration: 0 };
  let offset = 0;
  const pageSize = 500;
  while (true) {
    const { data: orders, error } = await supabase.from('esim_orders')
      .select('id,order_ref,user_id,plan_id,plan_name,plan_days,carrier,carrier_label,imei,phone_number,customer_email,activated_at,created_at,renewed_from_order_id,status')
      .eq('status', 'completed')
      // Include renewal orders too. Each order has its own reminder-stage timestamps,
      // so reminders remain idempotent without excluding renewed eSIMs.
      .gte('created_at', new Date(now.getTime() - 740 * 86400000).toISOString())
      .order('created_at', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    if (!orders?.length) break;
    const userIds = [...new Set(orders.map((order) => order.user_id).filter(Boolean))];
    let profilesById = {};
    if (userIds.length) {
      const { data: profiles, error: profileError } = await supabase.from('profiles')
        .select('id,full_name')
        .in('id', userIds);
      if (profileError) console.warn('[esim renewal reminder] profile lookup failed:', profileError.message);
      profilesById = Object.fromEntries((profiles || []).map((profile) => [profile.id, profile]));
    }
    for (const order of orders) {
      totals.scanned += 1;
      const result = await processReminder(order, profilesById[order.user_id], now);
      if (result.sent) {
        totals.sent += 1;
        if (result.activationEstimated) totals.estimated_activation += 1;
      }
      else if (result.failed) totals.failed += 1;
      else {
        totals.skipped += 1;
        if (result.reason === 'missing_activation') {
          totals.missing_activation += 1;
          console.warn('[esim renewal reminder] activation timestamp missing; manual verification required for ' + String(order.order_ref || order.id));
        } else if (result.reason === 'missing_duration') totals.missing_duration += 1;
      }
    }
    if (orders.length < pageSize) break;
    offset += pageSize;
  }
  console.info('[esim renewal reminder] run completed', JSON.stringify(totals));
  return { date: now.toISOString(), ...totals };
}
