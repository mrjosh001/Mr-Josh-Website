import { WALLET_USD_RATE } from '../lib/wallet-rate.js';
import { createClient } from '@supabase/supabase-js';
import { sendPushToUser } from '../lib/push.js';
import { sendEmailWithFallback } from '../lib/email-provider.js';
import { runEsimRenewalReminders } from '../lib/esim-renewal-reminders.js';

const ESIM_URL = process.env.ESIM_SUPABASE_URL;
const ESIM_SERVICE_KEY = process.env.ESIM_SUPABASE_SERVICE_ROLE_KEY;
const ADMIN_EMAIL = 'mjhubhelp@gmail.com';
const MAX_QR_BYTES = 3 * 1024 * 1024; // 3 MB
const STATE_SELECTION_ADDON_NGN = 5000;
const US_STATE_SELECTION_OPTIONS = new Set(['California','New York','Texas','Florida','Georgia','Illinois','New Jersey','Pennsylvania','Washington','Massachusetts','Maryland','Virginia','North Carolina','Ohio','Michigan']);

/**
 * Default plans. These are ALSO the safety net: if the `esim_plans` table does
 * not exist yet (or is empty / unreachable) the site keeps working with these
 * exact prices. Once the table exists, prices are edited from the admin
 * dashboard (eSIM Orders → Plan prices) and this file never needs editing.
 *   amount        = what the customer pays (₦)
 *   supplier_cost = what MJ HUB pays the supplier (₦), used for profit only
 */

/** Supported carrier networks shown on the eSIM checkout. */
const ALLOWED_CARRIERS = {
  tmobile: { id: 'tmobile', label: 'T-Mobile' },
  att: { id: 'att', label: 'AT&T' },
  lyca: { id: 'lyca', label: 'Lyca Mobile' },
  boot_tmo: { id: 'boot_tmo', label: 'Boot by T-Mobile' },
  lyca_uk: { id: 'lyca_uk', label: 'Lyca Mobile UK' }
};

function normalizeCarrier(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (key === 'tmobile' || key === 'tmo') return ALLOWED_CARRIERS.tmobile;
  if (key === 'att' || key === 'atandt') return ALLOWED_CARRIERS.att;
  if (key === 'lyca' || key === 'lycamobile') return ALLOWED_CARRIERS.lyca;
  if (key === 'boottmo' || key === 'boot') return ALLOWED_CARRIERS.boot_tmo;
  if (key === 'lycauk' || key === 'lycamobileuk') return ALLOWED_CARRIERS.lyca_uk;
  return null;
}

/** Base plan durations (T-Mobile default selling prices, reduced by ₦2,000). */
const DEFAULT_PLANS = [
  { id: '1m',  name: '1 month',  amount: 29000, supplier_cost: 20000, days: 30,  sort: 1, active: true },
  { id: '3m',  name: '3 months', amount: 50000, supplier_cost: 40000, days: 90,  sort: 2, active: true },
  { id: '6m',  name: '6 months', amount: 71000, supplier_cost: 60000, days: 180, sort: 3, active: true },
  { id: '12m', name: '1 year',   amount: 93000, supplier_cost: 80000, days: 365, sort: 4, active: true }
];

/** Per-carrier customer prices (₦), reduced by ₦2,000; supplier costs are unchanged. */
const CARRIER_PLAN_PRICES = {
  tmobile: { '1m': 29000, '3m': 50000, '6m': 71000, '12m': 93000 },
  lyca:    { '1m': 27000, '3m': 46000, '6m': 71000, '12m': 93000 },
  att:     { '1m': 31000, '3m': 53000, '6m': 73000, '12m': 95000 }
};

/** Per-carrier supplier cost (₦). Lyca 1m/3m differ; AT&T + rest of Lyca match T-Mobile. */
const CARRIER_SUPPLIER_COST = {
  tmobile: { '1m': 20000, '3m': 40000, '6m': 60000, '12m': 80000 },
  att:     { '1m': 20000, '3m': 40000, '6m': 60000, '12m': 80000 },
  lyca:    { '1m': 17000, '3m': 36000, '6m': 60000, '12m': 80000 }
};

const PLAN_DAYS = { '1m': 30, '3m': 90, '6m': 180, '12m': 365, 'real_tmobile_1m': 30, 'boot_tmo_1m': 30, 'national_plus_1m': 30, 'national_plus_3m': 90, 'national_plus_6m': 180, 'national_plus_9m': 270 };

const supabase = ESIM_URL && ESIM_SERVICE_KEY
  ? createClient(ESIM_URL, ESIM_SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    })
  : null;

async function notifyUserPush(userId, title, body, url, type) {
  if (!userId) return;
  try {
    await sendPushToUser(supabase, userId, {
      title: String(title || 'MJ HUB').slice(0, 80),
      body: String(body || '').slice(0, 180),
      url: url || '/dashboard.html',
      type: String(type || 'activity').slice(0, 40)
    });
  } catch (e) { console.warn('[push]', e?.message || e); }
}

/**
 * Plans = defaults, then optional esim_plans table overrides (T-Mobile base),
 * then per-carrier selling prices when carrierId is provided.
 */
async function getPlans(carrierId) {
  const cid = String(carrierId || '').toLowerCase();
  try {
    if (supabase) {
      let query = supabase.from('esim_carrier_plans').select('*');
      if (cid) query = query.eq('carrier_id', cid);
      const { data, error } = await query.order('sort_order', { ascending: true });
      if (!error && Array.isArray(data) && data.length) {
        return data.map((row) => ({
          id: String(row.plan_id),
          name: String(row.plan_name),
          amount: Number(row.amount_ngn),
          supplier_cost: row.supplier_cost_ngn == null ? null : Number(row.supplier_cost_ngn),
          days: Number(row.days),
          sort: Number(row.sort_order || 0),
          active: row.is_active === true && row.carrier_active === true,
          carrier_id: row.carrier_id,
          carrier_label: row.carrier_label,
          carrier_active: row.carrier_active === true,
          data_label: row.data_label || undefined,
          plan_description: row.plan_description || undefined
        }));
      }
      if (error && !/does not exist|schema cache/i.test(String(error.message || ''))) {
        console.error('[esim plans] database read failed:', error.message);
        throw error;
      }
    }
  } catch (e) {
    console.error('[esim plans] database read failed:', e?.message || e);
    throw e;
  }

  // Compatibility fallback for deployments where the carrier-plan migration
  // has not yet been applied. Never use this fallback after a successful DB read.
  if (cid === 'boot_tmo') {
    return [{
      id: 'boot_tmo_1m', name: 'Monthly Unlimited', amount: 25000,
      supplier_cost: null, days: 30, data_label: '30GB premium 5G/4G LTE',
      plan_description: 'Unlimited talk, text and data. Includes 30GB of premium 5G/4G LTE data; after 30GB, data continues at reduced speeds. No contract required.',
      sort: 1, active: true, carrier_id: cid, carrier_label: 'Boot by T-Mobile', carrier_active: true
    }];
  }
  const defaults = DEFAULT_PLANS.map((p) => ({ ...p }));
  const priceMap = CARRIER_PLAN_PRICES[cid];
  const costMap = CARRIER_SUPPLIER_COST[cid];
  if (priceMap || costMap) {
    for (const p of defaults) {
      if (priceMap && priceMap[p.id] != null) p.amount = Number(priceMap[p.id]);
      if (costMap && costMap[p.id] != null) p.supplier_cost = Number(costMap[p.id]);
    }
  }
  return defaults.map(p => ({ ...p, carrier_id: cid, carrier_active: true }));
}

function carrierLabelForOrder(order) {
  const raw = String(order?.carrier_label || order?.carrier || '').trim();
  const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const known = {
    tmobile: 'T-Mobile', tmo: 'T-Mobile',
    att: 'AT&T', atandt: 'AT&T',
    lyca: 'Lyca Mobile', lycamobile: 'Lyca Mobile',
    boottmo: 'Boot by T-Mobile', boot: 'Boot by T-Mobile',
    lycauk: 'Lyca Mobile UK'
  };
  if (known[key]) return known[key];
  const fromPlan = String(order?.plan_name || '').split(/[·|]/)[0].trim();
  if (/^boot(?:\s+by\s+t-?mobile)?$/i.test(fromPlan)) return 'Boot by T-Mobile';
  if (/^t\s?-?\s?mobile$/i.test(fromPlan)) return 'T-Mobile';
  if (/^at\s?&\s?t$/i.test(fromPlan)) return 'AT&T';
  if (/^lyca(\s+mobile)?$/i.test(fromPlan)) return 'Lyca Mobile';
  return raw || fromPlan || '—';
}

function cleanPlanName(order) {
  const name = String(order?.plan_name || order?.plan_id || 'eSIM plan').trim();
  const carrier = carrierLabelForOrder(order);
  const prefix = carrier + ' · ';
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

function formatNgn(value) {
  return '₦' + Number(value || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 });
}

/**
 * Send through Resend. `attachments` is optional:
 *   [{ filename, content (base64), content_id? }]
 * An attachment with content_id is embedded in the body via <img src="cid:...">.
 */
/** Display name in the inbox, e.g. "MJ HUB Mobile <orders@domain>". */
function fromAddress(displayName) {
  const base = String(process.env.RESEND_FROM_EMAIL || '').trim();
  if (!base) return base;
  const m = base.match(/<([^>]+)>/);
  const addr = (m ? m[1] : base).trim();
  if (!displayName || !addr) return base;
  return String(displayName).replace(/[<>]/g, '').trim() + ' <' + addr + '>';
}

async function sendEmail({ to, subject, html, attachments, replyTo, fromName }) {
  const from = fromName
    ? fromAddress(fromName)
    : (process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ HUB <noreply@mjhub.store>');
  return sendEmailWithFallback({
    from,
    to: [to],
    subject,
    html,
    ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
    ...(replyTo ? { reply_to: replyTo } : {})
  }, { context: 'esim-email' });
}

async function sendOrderEmails(order) {
  const orderRef = escapeHtml(order.order_ref);
  const planName = escapeHtml(order.plan_name);
  const email = escapeHtml(order.customer_email);
  const imei = escapeHtml(order.imei);
  const amount = formatNgn(order.amount_ngn);
  const carrierRaw = carrierLabelForOrder(order);
  const cleanName = cleanPlanName(order);
  const dataLabel = String(order.data_label || '').trim();
  const planDescription = String(order.plan_description || '').trim();
  const planDays = Number(order.plan_days || 0);
  const carrier = escapeHtml(carrierRaw);
  const createdAt = new Date(order.created_at || Date.now()).toLocaleString('en-NG', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos'
  });
  const createdAtSafe = escapeHtml(createdAt);

  let fullName = '';
  if (order.user_id) {
    try {
      const { data: profile } = await supabase.from('profiles').select('full_name').eq('id', order.user_id).maybeSingle();
      fullName = String(profile?.full_name || '').trim();
    } catch (_) {}
  }

  const stateSelection = String(order.state_selection || '').trim();
  const addonAmountNgn = stateSelection ? STATE_SELECTION_ADDON_NGN : 0;
  const invoiceHtml = buildInvoiceEmail({
    fullName,
    stateSelection,
    addonAmountNgn,
    orderRef: order.order_ref,
    planName: cleanName,
    carrier: carrierRaw,
    dataLabel,
    planDescription,
    planDays,
    email: order.customer_email,
    imei: order.imei,
    amountNgn: order.amount_ngn,
    createdAt,
    createdIso: order.created_at || new Date().toISOString()
  });

  const adminHtml = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6">
      <h2 style="color:#315fe8">New eSIM order</h2>
      <p>Customer paid. Deliver when the line is ready.</p>
      <table style="border-collapse:collapse;width:100%">
        <tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Order</td><td style="padding:9px;border-bottom:1px solid #e5e7eb"><strong>${orderRef}</strong></td></tr>
        <tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Plan</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${escapeHtml(cleanName)}</td></tr>
        ${dataLabel ? `<tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Included data</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${escapeHtml(dataLabel)}</td></tr>` : ''}
        ${planDays ? `<tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Validity</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${planDays} days</td></tr>` : ''}
        ${planDescription ? `<tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Plan details</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${escapeHtml(planDescription)}</td></tr>` : ''}
        <tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Network</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${carrier}</td></tr>
        ${stateSelection ? `<tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Optional add-on</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">US number state selection: ${escapeHtml(stateSelection)} (${formatNgn(addonAmountNgn)})</td></tr>` : ''}
        <tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Amount paid</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${amount}</td></tr>
        <tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Customer</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${email}</td></tr>
        <tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">IMEI</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${imei}</td></tr>
        <tr><td style="padding:9px;border-bottom:1px solid #e5e7eb">Paid at</td><td style="padding:9px;border-bottom:1px solid #e5e7eb">${createdAtSafe}</td></tr>
      </table>
      <p style="margin-top:14px">Admin → eSIM Orders → upload QR → Deliver.</p>
    </div>`;

  if (!order.customer_email_sent_at) {
    try {
      await sendEmail({
        to: order.customer_email,
        subject: 'Invoice for Your Recent Purchase',
        html: invoiceHtml,
        fromName: 'MJ HUB Mobile'
      });
      await supabase.from('esim_orders')
        .update({ customer_email_sent_at: new Date().toISOString() })
        .eq('id', order.id);
    } catch (e) {
      console.error('[esim invoice]', e?.message || e);
      throw e;
    }
  }
  if (!order.admin_email_sent_at) {
    try {
      await sendEmail({
        to: ADMIN_EMAIL,
        subject: 'New eSIM order ' + order.order_ref,
        html: adminHtml,
        fromName: 'MJ HUB Mobile'
      });
      await supabase.from('esim_orders')
        .update({ admin_email_sent_at: new Date().toISOString() })
        .eq('id', order.id);
    } catch (e) {
      console.error('[esim admin alert]', e?.message || e);
    }
  }
  await supabase.from('esim_orders').update({ email_error: null }).eq('id', order.id);
  const { data: latest } = await supabase.from('esim_orders')
    .select('customer_email_sent_at, admin_email_sent_at')
    .eq('id', order.id)
    .maybeSingle();
  return {
    customer: Boolean(latest?.customer_email_sent_at),
    admin: Boolean(latest?.admin_email_sent_at)
  };
}

function brandHeader(subtitle) {
  return `
    <div style="background:#0b1220;padding:28px 24px 12px;text-align:center;border-bottom:1px solid #1e293b">
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:18px;font-weight:800;letter-spacing:0.04em;color:#60a5fa">MJ HUB Mobile</div>
      ${subtitle ? `<div style="font-family:Arial,sans-serif;font-size:12px;color:#94a3b8;margin-top:6px">${subtitle}</div>` : ''}
    </div>`;
}

function brandFooter() {
  return `
    <div style="background:#0b1220;padding:18px 24px;border-top:3px solid #2563eb;font-family:Arial,sans-serif;font-size:12px;color:#94a3b8;text-align:center">
      <div style="margin-bottom:4px">MJ HUB · www.mjhub.store</div>
      <div>Support: reply to this email</div>
    </div>`;
}

/** EMAIL 1 — Invoice */
function buildInvoiceEmail({ fullName, orderRef, planName, carrier, email, imei, amountNgn, addonAmountNgn = 0, stateSelection = '', createdAt, createdIso, dataLabel, planDescription, planDays }) {
  const name = escapeHtml(String(fullName || '').trim());
  const greeting = name ? 'Dear ' + name + ',' : 'Hello,';
  const ref = escapeHtml(orderRef || '');
  const plan = escapeHtml(planName || 'eSIM plan');
  const car = escapeHtml(carrier || '—');
  const data = escapeHtml(dataLabel || '');
  const description = escapeHtml(planDescription || '');
  const validity = Number(planDays) > 0 ? escapeHtml(Number(planDays) + ' days') : '';
  const im = escapeHtml(imei || '—');
  const when = escapeHtml(createdAt || '');
  const amtNum = Number(amountNgn || 0);
  const amt = escapeHtml(formatNgn(amtNum));
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Order',
    orderNumber: String(orderRef || ''),
    orderStatus: 'https://schema.org/OrderProcessing',
    orderDate: String(createdIso || new Date().toISOString()),
    priceCurrency: 'NGN',
    price: String(amtNum),
    merchant: { '@type': 'Organization', name: 'MJ HUB Mobile', url: 'https://www.mjhub.store' },
    customer: { '@type': 'Person', email: String(email || ''), name: String(fullName || '') },
    acceptedOffer: {
      '@type': 'Offer',
      itemOffered: { '@type': 'Product', name: String(planName || 'eSIM') + (carrier ? ' · ' + carrier : '') },
      price: String(amtNum),
      priceCurrency: 'NGN'
    },
    url: 'https://www.mjhub.store/esim-orders.html'
  };
  const jsonLdStr = JSON.stringify(jsonLd).replace(/</g, '\\u003c');

  return `<!doctype html>
<html>
<head>
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    @media (prefers-color-scheme: light) {
      body { background:#f8fafc !important; color:#1e293b !important; }
      div[style*="background:#0f172a"] { background:#ffffff !important; }
      div[style*="background:#0b1220"] { background:#f1f5f9 !important; }
      div[style*="background:#1e293b"] { background:#e2e8f0 !important; }
      div[style*="background:#1c1917"] { background:#fffbeb !important; border-color:#f59e0b !important; color:#78350f !important; }
      [style*="color:#e2e8f0"], [style*="color:#cbd5e1"] { color:#334155 !important; }
      [style*="color:#fff"] { color:#0f172a !important; }
      [style*="color:#94a3b8"] { color:#64748b !important; }
      [style*="color:#93c5fd"], [style*="color:#60a5fa"] { color:#1d4ed8 !important; }
    }
  </style>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <script type="application/ld+json">${jsonLdStr}</script>
</head>
<body style="margin:0;padding:0;background:#0f172a">
  <div style="max-width:600px;margin:0 auto;font-family:Georgia,'Times New Roman',serif;color:#e2e8f0">
    ${brandHeader('')}
    <div style="background:#1e293b;padding:28px 24px;text-align:center">
      <h1 style="margin:0;font-size:28px;font-weight:400;color:#93c5fd">Invoice Summary</h1>
    </div>
    <div style="background:#0f172a;padding:28px 24px 32px;font-size:16px;line-height:1.7">
      <p style="margin:0 0 16px">${greeting}</p>
      <p style="margin:0 0 20px">Thank you for choosing MJ HUB Mobile. We appreciate your business. Below is a summary of your recent purchase:</p>
      <ul style="margin:0 0 22px;padding-left:20px;color:#cbd5e1">
        <li style="margin-bottom:8px">Order ID: <strong style="color:#fff">#${ref}</strong></li>
        <li style="margin-bottom:8px">Payment Method: <strong style="color:#fff">MJ HUB Wallet</strong></li>
        <li style="margin-bottom:8px">Order Date: <strong style="color:#fff">${when}</strong></li>
        <li style="margin-bottom:8px">Network: <strong style="color:#fff">${car}</strong></li>
        <li style="margin-bottom:8px">Plan: <strong style="color:#fff">${plan}</strong></li>
        ${validity ? `<li style="margin-bottom:8px">Validity: <strong style="color:#fff">${validity}</strong></li>` : ''}
        ${data ? `<li style="margin-bottom:8px">Included data: <strong style="color:#fff">${data}</strong></li>` : ''}
        <li style="margin-bottom:8px">IMEI: <strong style="color:#fff">${im}</strong></li>
        ${stateSelection ? `<li style="margin-bottom:8px">Optional add-on: <strong style="color:#fff">US number state selection · ${escapeHtml(stateSelection)} (${escapeHtml(formatNgn(addonAmountNgn))})</strong></li>` : ''}
        <li style="margin-bottom:8px">Total Amount: <strong style="color:#60a5fa;font-size:18px">${amt}</strong></li>
      </ul>
      ${description ? `<p style="margin:0 0 16px;color:#cbd5e1">Plan details: ${description}</p>` : ''}
      <p style="margin:0 0 16px">Your payment is confirmed. Your eSIM is being prepared. You will receive a welcome message and your QR code by email when the line is ready.</p>
      <p style="margin:0 0 16px">Order history: <a href="https://www.mjhub.store/esim-orders.html" style="color:#60a5fa">View eSIM orders</a></p>
      <p style="margin:0 0 20px">If you have any questions, reply to this email. We are here to help.</p>
      <p style="margin:0">Best regards,<br>The MJ HUB Mobile Team</p>
    </div>
    ${brandFooter()}
  </div>
</body>
</html>`;
}

/** EMAIL 2 — Welcome */
function buildWelcomeEmail({ fullName, orderRef, planName, carrier, dataLabel, planDescription, planDays, deliveryMethod = 'qr_code' }) {
  const name = escapeHtml(String(fullName || '').trim());
  const greeting = name ? 'Dear ' + name + ',' : 'Hello,';
  const ref = escapeHtml(orderRef || '');
  const plan = escapeHtml(planName || '');
  const car = escapeHtml(carrier || '');
  const data = escapeHtml(dataLabel || '');
  const description = escapeHtml(planDescription || '');
  const validity = Number(planDays) > 0 ? escapeHtml(Number(planDays) + ' days') : '';
  return `<!doctype html>
<html>
<head>
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    @media (prefers-color-scheme: light) {
      body { background:#f8fafc !important; color:#1e293b !important; }
      div[style*="background:#0f172a"] { background:#ffffff !important; }
      div[style*="background:#0b1220"] { background:#f1f5f9 !important; }
      div[style*="background:#1e293b"] { background:#e2e8f0 !important; }
      div[style*="background:#1c1917"] { background:#fffbeb !important; border-color:#f59e0b !important; color:#78350f !important; }
      [style*="color:#e2e8f0"], [style*="color:#cbd5e1"] { color:#334155 !important; }
      [style*="color:#fff"] { color:#0f172a !important; }
      [style*="color:#94a3b8"] { color:#64748b !important; }
      [style*="color:#93c5fd"], [style*="color:#60a5fa"] { color:#1d4ed8 !important; }
    }
  </style><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0f172a">
  <div style="max-width:600px;margin:0 auto;font-family:Georgia,'Times New Roman',serif;color:#e2e8f0">
    ${brandHeader('')}
    <div style="background:#1e293b;padding:28px 24px;text-align:center">
      <h1 style="margin:0;font-size:26px;font-weight:400;color:#93c5fd">Welcome to MJ HUB Mobile</h1>
    </div>
    <div style="background:#0f172a;padding:28px 24px 32px;font-size:16px;line-height:1.7">
      <p style="margin:0 0 16px">${greeting}</p>
      <p style="margin:0 0 16px">Thank you for choosing MJ HUB Mobile. Your order is confirmed and your line is being set up.</p>
      <p style="margin:0 0 16px">${deliveryMethod === 'carrier_notification' ? 'Your carrier will send an eSIM activation notification directly to your device. A separate email will contain the installation guide.' : 'In a separate email you will receive your eSIM QR code, your number when it is assigned, and clear install steps for iPhone and Android.'}</p>
      <p style="margin:0 0 8px"><strong style="color:#fff">Your order</strong></p>
      <ul style="margin:0 0 20px;padding-left:20px;color:#cbd5e1">
        <li style="margin-bottom:6px">Order ID: <strong style="color:#fff">#${ref}</strong></li>
        <li style="margin-bottom:6px">Plan: <strong style="color:#fff">${plan}</strong></li>
        ${validity ? `<li style="margin-bottom:6px">Validity: <strong style="color:#fff">${validity}</strong></li>` : ''}
        ${data ? `<li style="margin-bottom:6px">Included data: <strong style="color:#fff">${data}</strong></li>` : ''}
        ${car ? `<li style="margin-bottom:6px">Network: <strong style="color:#fff">${car}</strong></li>` : ''}
      </ul>
      ${description ? `<p style="margin:0 0 16px;color:#cbd5e1">Plan details: ${description}</p>` : ''}
      <p style="margin:0 0 8px"><strong style="color:#fff">Manage your order</strong></p>
      <ol style="margin:0 0 20px;padding-left:20px;color:#cbd5e1">
        <li style="margin-bottom:8px">Sign in at <a href="https://www.mjhub.store" style="color:#60a5fa">www.mjhub.store</a></li>
        <li style="margin-bottom:8px">Open eSIM orders on your dashboard</li>
        <li style="margin-bottom:0">Keep this email for your records</li>
      </ol>
      <p style="margin:0 0 20px">If you need help, reply to this email. Our support team will assist you.</p>
      <p style="margin:0">Best regards,<br>The MJ HUB Mobile Team</p>
    </div>
    ${brandFooter()}
  </div>
</body>
</html>`;
}

/**
 * EMAIL 3 — QR + install guide (your real activation steps)
 */
function buildDeliveryEmail({ fullName, orderRef, planName, phone, carrier, imei, dataLabel, planDescription, planDays }) {
  const name = escapeHtml(String(fullName || '').trim());
  const greeting = name ? 'Dear ' + name + ',' : 'Hello,';
  const ref = escapeHtml(orderRef || '');
  const plan = escapeHtml(planName || '');
  const car = escapeHtml(carrier || '');
  const im = escapeHtml(imei || '');
  const data = escapeHtml(dataLabel || '');
  const description = escapeHtml(planDescription || '');
  const validity = Number(planDays) > 0 ? escapeHtml(Number(planDays) + ' days') : '';
  const phoneBlock = phone
    ? `<p style="margin:0 0 18px;text-align:center;font-size:16px">Phone Number<br><strong style="color:#93c5fd;font-size:22px;letter-spacing:0.03em">${escapeHtml(phone)}</strong></p>`
    : '';
  const imeiBlock = im
    ? `<p style="margin:0 0 18px;padding:14px 16px;background:#1c1917;border:1px solid #92400e;border-radius:8px;font-size:14px;color:#fde68a;line-height:1.55"><strong>Important:</strong> This eSIM will only activate on IMEI <strong>${im}</strong>. Do not remove or delete the eSIM after install.</p>`
    : '';
  const isUkNetwork = /\bUK\b|Lyca Mobile UK/i.test(String(carrier || ''));
  const installSteps = isUkNetwork
    ? `<li style="margin-bottom:10px">Connect your phone to a stable <strong style="color:#fff">Wi-Fi network</strong>.</li>
          <li style="margin-bottom:10px">Open <strong style="color:#fff">ExpressVPN</strong>, select a <strong style="color:#fff">United Kingdom (UK) location</strong>, and connect. Keep the VPN connected during installation.</li>
          <li style="margin-bottom:10px">Open <strong style="color:#fff">Settings → Mobile Service / Cellular → Add eSIM</strong>.</li>
          <li style="margin-bottom:10px">Choose <strong style="color:#fff">Use QR Code</strong> and scan the QR code above while connected to the UK VPN location.</li>
          <li style="margin-bottom:10px">Follow the on-screen prompts to install and label your UK line.</li>
          <li style="margin-bottom:10px">When ready to use the line, select it for mobile data and enable data roaming only if your plan instructions require it.</li>
          <li style="margin-bottom:0">Keep the eSIM installed. Contact support if activation does not complete.</li>`
    : `<li style="margin-bottom:10px">Connect <strong style="color:#fff">Super VPN</strong> and set location to <strong style="color:#fff">USA Dallas</strong>.</li>
          <li style="margin-bottom:10px">Go to <strong style="color:#fff">Settings → Cellular → Add eSIM</strong>.</li>
          <li style="margin-bottom:10px">Tap <strong style="color:#fff">Use QR code</strong> and scan the code above (or use the activation notification if your phone shows one).</li>
          <li style="margin-bottom:10px">After activation, turn on <strong style="color:#fff">WiFi Calling</strong>.</li>
          <li style="margin-bottom:10px">Add a <strong style="color:#fff">USA address</strong> when asked, then continue.</li>
          <li style="margin-bottom:0">You are ready. Your eSIM is fully functional.</li>`;

  return `<!doctype html>
<html>
<head>
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    @media (prefers-color-scheme: light) {
      body { background:#f8fafc !important; color:#1e293b !important; }
      div[style*="background:#0f172a"] { background:#ffffff !important; }
      div[style*="background:#0b1220"] { background:#f1f5f9 !important; }
      div[style*="background:#1e293b"] { background:#e2e8f0 !important; }
      div[style*="background:#1c1917"] { background:#fffbeb !important; border-color:#f59e0b !important; color:#78350f !important; }
      [style*="color:#e2e8f0"], [style*="color:#cbd5e1"] { color:#334155 !important; }
      [style*="color:#fff"] { color:#0f172a !important; }
      [style*="color:#94a3b8"] { color:#64748b !important; }
      [style*="color:#93c5fd"], [style*="color:#60a5fa"] { color:#1d4ed8 !important; }
    }
  </style><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0f172a">
  <div style="max-width:600px;margin:0 auto;font-family:Georgia,'Times New Roman',serif;color:#e2e8f0">
    ${brandHeader('')}
    <div style="background:#1e293b;padding:28px 24px;text-align:center">
      <h1 style="margin:0;font-size:26px;font-weight:400;color:#93c5fd">eSIM QR Code</h1>
    </div>
    <div style="background:#0f172a;padding:28px 24px 32px;font-size:16px;line-height:1.7">
      <p style="margin:0 0 16px">${greeting}</p>
      <p style="margin:0 0 18px">Your eSIM QR code is ready. Follow the steps below to set up your line.</p>
      ${phoneBlock}
      <p style="margin:0 0 12px;text-align:center;font-weight:700;color:#fff;font-family:Arial,sans-serif">eSIM QR Code</p>
      <div style="text-align:center;margin:0 0 22px">
        <img src="cid:esim-qr" alt="eSIM QR code" width="240" style="width:240px;max-width:100%;height:auto;border:0;display:inline-block;background:#ffffff;padding:14px;border-radius:8px">
      </div>
      ${imeiBlock}

      <div style="margin:0 0 16px;padding:16px 18px;background:#1e293b;border-radius:10px">
        <p style="margin:0 0 12px;font-family:Arial,sans-serif;font-weight:700;color:#93c5fd">How to install</p>
        <ol style="margin:0;padding-left:18px;color:#cbd5e1;font-size:15px">
          ${installSteps}
        </ol>
      </div>

      <p style="margin:0 0 16px;padding:14px 16px;background:#0b1220;border:1px solid #334155;border-radius:8px;font-size:14px;color:#cbd5e1;line-height:1.55">
        <strong style="color:#fff">Note:</strong> If WiFi Calling will not turn on, switch the phone off, turn it back on, then try again.
      </p>

      ${validity || data || description ? `<p style="margin:0 0 12px;font-size:13px;color:#cbd5e1">${car ? 'Network: ' + car + ' · ' : ''}${plan ? 'Plan: ' + plan + ' · ' : ''}${validity ? 'Validity: ' + validity + ' · ' : ''}${data ? 'Data: ' + data : ''}</p>` : ''}
      ${description ? `<p style="margin:0 0 14px;font-size:13px;color:#cbd5e1">${description}</p>` : ''}
      <p style="margin:0 0 8px;font-size:14px;color:#94a3b8;font-family:Arial,sans-serif">Order #${ref}${plan ? ' · ' + plan : ''}${car ? ' · ' + car : ''}</p>
      <p style="margin:0 0 16px;font-size:14px;color:#94a3b8">A copy of the QR code is attached. Do not share it. Contact support if you face any issue.</p>
      <p style="margin:0">Best regards,<br>The MJ HUB Mobile Team</p>
    </div>
    ${brandFooter()}
  </div>
</body>
</html>`;
}

/**
 * Validates and decodes the QR image uploaded by the admin dashboard.
 * Accepts only PNG, JPEG and WEBP data URLs and rejects malformed/oversized data.
 */
/** EMAIL 4 — carrier notification installation guide; deliberately has no QR image or attachment. */
function buildNotificationDeliveryEmail({ fullName, orderRef, planName, phone, carrier, imei, dataLabel, planDescription, planDays }) {
  const name = escapeHtml(String(fullName || '').trim());
  const greeting = name ? 'Dear ' + name + ',' : 'Hello,';
  const phoneHtml = phone ? '<p style="margin:0 0 18px;text-align:center;font-size:16px">Phone Number<br><strong style="color:#93c5fd;font-size:22px">' + escapeHtml(phone) + '</strong></p>' : '';
  const imeiHtml = imei ? '<p style="margin:0 0 18px;padding:14px;background:#1c1917;border:1px solid #92400e;border-radius:8px;color:#fde68a;font-size:14px"><strong>Important:</strong> This eSIM will only activate on IMEI <strong>' + escapeHtml(imei) + '</strong>. Do not remove or delete it after installation.</p>' : '';
  const detailsHtml = [carrier ? 'Network: ' + escapeHtml(carrier) : '', planName ? 'Plan: ' + escapeHtml(planName) : '', Number(planDays) > 0 ? 'Validity: ' + Number(planDays) + ' days' : '', dataLabel ? 'Data: ' + escapeHtml(dataLabel) : ''].filter(Boolean).join(' · ');
  const descriptionHtml = planDescription ? '<p style="margin:0 0 14px;color:#cbd5e1;font-size:13px;line-height:1.5">' + escapeHtml(planDescription) + '</p>' : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><style>:root{color-scheme:light dark;supported-color-schemes:light dark}@media(prefers-color-scheme:light){body{background:#f8fafc!important;color:#1e293b!important}div[style*="background:#0f172a"]{background:#fff!important}div[style*="background:#1e293b"]{background:#e2e8f0!important}[style*="color:#e2e8f0"],[style*="color:#cbd5e1"]{color:#334155!important}[style*="color:#fff"]{color:#0f172a!important}[style*="color:#93c5fd"]{color:#1d4ed8!important}}</style></head>
<body style="margin:0;padding:0;background:#0f172a"><div style="max-width:600px;margin:0 auto;font-family:Georgia,'Times New Roman',serif;color:#e2e8f0">
${brandHeader('')}<div style="background:#1e293b;padding:28px 24px;text-align:center"><h1 style="margin:0;font-size:26px;font-weight:400;color:#93c5fd">eSIM Installation</h1></div>
<div style="background:#0f172a;padding:28px 24px 32px;font-size:16px;line-height:1.7"><p style="margin:0 0 16px">${greeting}</p><p style="margin:0 0 18px">Your carrier has sent the eSIM activation notification directly to your device. Follow the steps below to install your line.</p>${phoneHtml}${imeiHtml}
<div style="margin:0 0 16px;padding:16px 18px;background:#1e293b;border-radius:10px"><p style="margin:0 0 12px;font-family:Arial,sans-serif;font-weight:700;color:#93c5fd">How to install</p><ol style="margin:0;padding-left:18px;color:#cbd5e1;font-size:15px">
<li style="margin-bottom:10px">Connect your phone to a stable <strong style="color:#fff">Wi-Fi network</strong>.</li>
<li style="margin-bottom:10px">Connect <strong style="color:#fff">Super VPN</strong> and set location to <strong style="color:#fff">USA Dallas</strong>.</li>
<li style="margin-bottom:10px">Keep both <strong style="color:#fff">Wi-Fi and VPN turned on</strong> throughout installation.</li>
<li style="margin-bottom:10px">Check your phone for the carrier's eSIM activation notification.</li>
<li style="margin-bottom:10px">Tap the notification and follow the on-screen instructions to install your eSIM.</li>
<li style="margin-bottom:10px">After activation, turn on <strong style="color:#fff">Wi-Fi Calling</strong>.</li>
<li style="margin-bottom:10px">Add a <strong style="color:#fff">USA address</strong> when asked, then continue.</li>
<li style="margin-bottom:0">Your eSIM is ready to use.</li></ol></div>
<p style="margin:0 0 16px;padding:14px 16px;background:#0b1220;border:1px solid #334155;border-radius:8px;font-size:14px;color:#cbd5e1"><strong style="color:#fff">Note:</strong> If Wi-Fi Calling will not turn on, switch the phone off, turn it back on, then try again.</p>
${detailsHtml ? '<p style="margin:0 0 12px;font-size:13px;color:#cbd5e1">' + detailsHtml + '</p>' : ''}${descriptionHtml}
<p style="margin:0 0 8px;font-size:14px;color:#94a3b8">Order #${escapeHtml(orderRef || '')}${planName ? ' · ' + escapeHtml(planName) : ''}${carrier ? ' · ' + escapeHtml(carrier) : ''}</p>
<p style="margin:0 0 16px;font-size:14px;color:#94a3b8">Your carrier notification is the installation method for this eSIM. No QR code is required. Do not delete the eSIM after installation. Contact support if you face any issue.</p><p style="margin:0">Best regards,<br>The MJ HUB Mobile Team</p></div>${brandFooter()}</div></body></html>`;
}

async function handleNotificationDeliver(body, adminUser, res) {
  const orderId = String(body.order_id || '').trim();
  if (!/^[0-9a-f-]{8,40}$/i.test(orderId)) return res.status(400).json({ success: false, message: 'Missing or invalid order.' });
  if (body.notification_confirmed !== true) return res.status(400).json({ success: false, message: 'Confirm that the carrier notification has actually been sent before emailing the customer.' });
  const resend = body.resend === true;
  const phone = String(body.phone || '').replace(/[^0-9+ ()-]/g, '').trim().slice(0, 24);
  const { data: order, error: orderError } = await supabase.from('esim_orders').select('*').eq('id', orderId).maybeSingle();
  if (orderError || !order) return res.status(404).json({ success: false, message: 'eSIM order not found.' });
  if (/^(failed|cancelled|canceled|expired|refunded)$/i.test(String(order.status || ''))) return res.status(400).json({ success: false, message: 'This order is ' + order.status + ' and cannot be delivered.' });
  if (/^completed$/i.test(String(order.status || '')) && !resend) return res.status(409).json({ success: false, message: 'This eSIM was already delivered. Use Resend if you need to send the email again.' });
  const customerEmail = String(order.customer_email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) return res.status(400).json({ success: false, message: 'This order has no valid customer email.' });
  let fullName = '';
  if (order.user_id) {
    const { data: profile } = await supabase.from('profiles').select('full_name').eq('id', order.user_id).maybeSingle();
    fullName = String(profile?.full_name || '').trim();
  }
  const carrierLabel = carrierLabelForOrder(order);
  const welcomeHtml = buildWelcomeEmail({ fullName, orderRef: order.order_ref, planName: cleanPlanName(order), carrier: carrierLabel, dataLabel: order.data_label, planDescription: order.plan_description, planDays: order.plan_days, deliveryMethod: 'carrier_notification' });
  const html = buildNotificationDeliveryEmail({ fullName, orderRef: order.order_ref, planName: cleanPlanName(order), phone: phone || order.phone_number || '', carrier: carrierLabel, imei: order.imei, dataLabel: order.data_label, planDescription: order.plan_description, planDays: order.plan_days });
  try {
    await sendEmail({ to: customerEmail, subject: 'Welcome to MJ HUB Mobile', html: welcomeHtml, replyTo: ADMIN_EMAIL, fromName: 'MJ HUB Mobile' });
    await sendEmail({ to: customerEmail, subject: 'Set Up Your eSIM – Carrier Notification Ready', html, replyTo: ADMIN_EMAIL, fromName: 'MJ HUB Mobile' });
  } catch (error) {
    console.error('[esim notification deliver] email failed for ' + order.order_ref + ':', error?.message || error);
    await supabase.from('esim_orders').update({ email_error: String(error?.message || error).slice(0, 1000) }).eq('id', order.id);
    return res.status(502).json({ success: false, message: 'The notification email could not be sent: ' + (error?.message || 'unknown error') + '. Nothing was marked as delivered.' });
  }
  const { error: updateError } = await supabase.from('esim_orders').update({ status: 'completed', email_error: null, phone_number: phone || order.phone_number || null, activated_at: order.activated_at || new Date().toISOString() }).eq('id', order.id);
  if (updateError) return res.status(200).json({ success: true, emailed: true, warning: 'Email sent, but the order status could not be updated: ' + updateError.message });
  if (order.user_id) await notifyUserPush(order.user_id, 'Your eSIM is ready', 'Check your email for the carrier notification installation guide.', '/dashboard.html', 'esim');
  return res.status(200).json({ success: true, emailed: true, message: 'Welcome + carrier notification setup emails sent to ' + customerEmail });
}

function decodeQrDataUrl(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (!match) return null;
  const mime = 'image/' + match[1].toLowerCase();
  const encoded = match[2];
  // Reject malformed base64 instead of silently accepting Buffer's permissive decoding.
  if (encoded.length % 4 !== 0) return null;
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > MAX_QR_BYTES) return null;
  if (buffer.toString('base64') !== encoded) return null;

  // Verify the file signature matches the declared MIME type.
  const isPng = buffer.length >= 8
    && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpeg = buffer.length >= 3
    && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp = buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP';
  if ((mime === 'image/png' && !isPng)
      || (mime === 'image/jpeg' && !isJpeg)
      || (mime === 'image/webp' && !isWebp)) return null;

  return {
    buffer,
    mime,
    ext: mime === 'image/jpeg' ? 'jpg' : mime.slice('image/'.length)
  };
}

async function isAdminUser(user) {
  const { data: adminProfile } = await supabase.from('profiles')
    .select('is_admin')
    .eq('id', user.id)
    .maybeSingle();
  const flag = adminProfile && adminProfile.is_admin;
  return flag === true || flag === 'true' || flag === 1
    || String(user.email || '').toLowerCase() === ADMIN_EMAIL;
}

async function handleDeliver(body, adminUser, res) {
  const orderId = String(body.order_id || '').trim();
  if (!/^[0-9a-f-]{8,40}$/i.test(orderId)) {
    return res.status(400).json({ success: false, message: 'Missing or invalid order.' });
  }
  const resend = body.resend === true;
  const phone = String(body.phone || '').replace(/[^0-9+ ()-]/g, '').trim().slice(0, 24);

  const { data: order, error: orderError } = await supabase.from('esim_orders')
    .select('*')
    .eq('id', orderId)
    .maybeSingle();
  if (orderError || !order) {
    return res.status(404).json({ success: false, message: 'eSIM order not found.' });
  }
  if (/^(failed|cancelled|canceled|expired|refunded)$/i.test(String(order.status || ''))) {
    return res.status(400).json({ success: false, message: 'This order is ' + order.status + ' and cannot be delivered.' });
  }
  if (/^completed$/i.test(String(order.status || '')) && !resend) {
    return res.status(409).json({ success: false, message: 'This eSIM was already delivered. Use Resend if you need to send it again.' });
  }
  const customerEmail = String(order.customer_email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    return res.status(400).json({ success: false, message: 'This order has no valid customer email.' });
  }

  // The QR image comes straight from the admin dashboard upload; it is emailed and never stored.
  const qr = decodeQrDataUrl(body.qr_image);
  if (!qr) {
    return res.status(400).json({ success: false, message: 'Upload the eSIM QR code image first (PNG, JPG or WEBP under 3 MB).' });
  }

  // The customer's exact name as saved on their MJ HUB account.
  let fullName = '';
  if (order.user_id) {
    const { data: profile } = await supabase.from('profiles')
      .select('full_name')
      .eq('id', order.user_id)
      .maybeSingle();
    fullName = String(profile?.full_name || '').trim();
  }

  const base64 = qr.buffer.toString('base64');
  const carrierLabel = carrierLabelForOrder(order);
  const welcomeHtml = buildWelcomeEmail({
    fullName,
    orderRef: order.order_ref,
    planName: cleanPlanName(order),
    carrier: carrierLabel,
    dataLabel: order.data_label,
    planDescription: order.plan_description,
    planDays: order.plan_days
  });
  const html = buildDeliveryEmail({
    fullName,
    orderRef: order.order_ref,
    planName: cleanPlanName(order),
    phone,
    carrier: carrierLabel,
    imei: order.imei,
    dataLabel: order.data_label,
    planDescription: order.plan_description,
    planDays: order.plan_days
  });

  try {
    await sendEmail({
      to: customerEmail,
      subject: 'Welcome to MJ HUB Mobile',
      html: welcomeHtml,
      replyTo: ADMIN_EMAIL,
      fromName: 'MJ HUB Mobile'
    });
    await sendEmail({
      to: customerEmail,
      subject: 'Set Up Your eSIM – Your QR Code is Ready',
      html,
      replyTo: ADMIN_EMAIL,
      fromName: 'MJ HUB Mobile',
      attachments: [
        { filename: 'esim-qr-inline.' + qr.ext, content: base64, content_type: qr.mime, content_id: 'esim-qr' },
        { filename: 'esim-qr-code.' + qr.ext, content: base64 }
      ]
    });
  } catch (error) {
    console.error('[esim deliver] email failed for ' + order.order_ref + ':', error?.message || error);
    await supabase.from('esim_orders').update({ email_error: String(error?.message || error).slice(0, 1000) }).eq('id', order.id);
    return res.status(502).json({ success: false, message: 'The email could not be sent: ' + (error?.message || 'unknown error') + '. Nothing was marked as delivered.' });
  }

  // Only the existing status column is touched, so no database migration is needed.
  const { error: updateError } = await supabase.from('esim_orders')
    .update({ status: 'completed', email_error: null, phone_number: phone || order.phone_number || null, activated_at: order.activated_at || new Date().toISOString() })
    .eq('id', order.id);
  if (updateError) {
    return res.status(200).json({
      success: true,
      emailed: true,
      warning: 'Email sent to the customer, but the order status could not be updated: ' + updateError.message
    });
  }

  if (order.user_id) {
    await notifyUserPush(
      order.user_id,
      'Your eSIM is ready',
      'Check your email for the QR code and setup guide.',
      '/dashboard.html',
      'esim'
    );
  }
  return res.status(200).json({
    success: true,
    emailed: true,
    message: 'Welcome + eSIM emails sent to ' + customerEmail
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  // Vercel Cron shares this existing API function so the Hobby plan's
  // 12-serverless-function deployment limit is not exceeded.
  if (String(req.query?.action || '') === 'renewal_reminders') {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      return res.status(405).json({ success: false, message: 'Method not allowed' });
    }
    const cronSecret = String(process.env.CRON_SECRET || '').trim();
    if (!cronSecret) return res.status(503).json({ success: false, message: 'Scheduled reminder job is not configured.' });
    if (String(req.headers.authorization || '') !== 'Bearer ' + cronSecret) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    try {
      const summary = await runEsimRenewalReminders();
      return res.status(200).json({ success: true, ...summary });
    } catch (error) {
      console.error('[esim renewal reminder] job failed:', error?.message || error);
      return res.status(500).json({ success: false, message: 'The eSIM renewal reminder job failed.' });
    }
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  if (!ESIM_URL || !ESIM_SERVICE_KEY || !supabase) {
    return res.status(503).json({
      success: false,
      message: 'eSIM checkout is not configured yet. Please contact MJ HUB support.'
    });
  }

  try {
    const authHeader = req.headers.authorization || req.headers.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || token.includes('service_role')) {
      return res.status(401).json({ success: false, message: 'Please sign in again.' });
    }
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return res.status(401).json({ success: false, message: 'Your session has expired. Please sign in again.' });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});

    // ---- Customer: live plan list for the eSIM page (selling prices only — never supplier cost) ----
    if (String(body.action || '') === 'my_orders') {
      const { data, error } = await supabase
        .from('esim_orders')
        .select('id,order_ref,plan_id,plan_name,carrier,carrier_label,amount_ngn,refill_price_ngn,imei,wallet_ngn_debited,wallet_usd_debited,status,created_at,activated_at,customer_email,phone_number,renewed_from_order_id,data_label,plan_description,plan_days')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })
        .limit(100);
      if (error) {
        console.error('[esim my_orders]', error);
        return res.status(500).json({ success: false, message: 'Could not load your eSIM orders.' });
      }
      const orders = (data || []).map((order) => {
        if (String(order.status || '').toLowerCase() !== 'refunded') return order;
        return {
          ...order,
          plan_id: 'refunded',
          plan_name: 'Refunded eSIM order',
          carrier: null,
          imei: null,
          customer_email: null,
          phone_number: null,
          activated_at: null
        };
      });
      return res.status(200).json({ success: true, orders });
    }


    // Customer refill: source price and plan are locked to the original order.
    if (String(body.action || '') === 'renew') {
      const orderId=String(body.order_id||'').trim(), phone=String(body.phone_number||'').trim(), requestId=String(body.request_id||'').trim();
      if (!/^[0-9a-f-]{36}$/i.test(orderId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) || !/^\+?[0-9]{7,20}$/.test(phone.replace(/[\s().-]/g,''))) {
        return res.status(400).json({success:false,message:'Enter a valid dedicated number and retry.'});
      }
      const {data:source,error:sourceError}=await supabase.from('esim_orders')
        .select('order_ref,plan_id,plan_name,carrier,carrier_label,imei,phone_number,data_label,plan_description,plan_days,refill_price_ngn')
        .eq('id',orderId).eq('user_id',user.id).maybeSingle();
      if (sourceError || !source) {
        console.error('[esim renewal] source order lookup failed:', sourceError?.message || 'Order not found');
        return res.status(404).json({success:false,message:'Original eSIM order could not be verified. No refill payment was taken.'});
      }
      const {data:rpcData,error:rpcError}=await supabase.rpc('create_esim_renewal_wallet_order',{
        p_user_id:user.id,p_order_id:orderId,p_phone_number:phone,p_request_id:requestId,p_usd_rate:WALLET_USD_RATE
      });
      if(rpcError){
        const m=String(rpcError.message||'');
        if(/INSUFFICIENT_WALLET/i.test(m))return res.status(402).json({success:false,message:'Your combined NGN and USD wallet balance is insufficient for this refill.'});
        if(/ESIM_ORDER_NOT_FOUND/i.test(m))return res.status(404).json({success:false,message:'Original eSIM order not found.'});
        if(/ESIM_ORDER_NOT_RENEWABLE/i.test(m))return res.status(409).json({success:false,message:'This eSIM order is not eligible for refill yet.'});
        if(/INVALID_RENEWAL/i.test(m))return res.status(400).json({success:false,message:'The refill details are invalid.'});
        console.error('[esim renewal] RPC failed:',m);
        return res.status(500).json({success:false,message:'We could not confirm the wallet debit. Contact support before retrying.'});
      }
      const data=Array.isArray(rpcData)?rpcData[0]:rpcData;
      if(!data?.success||!data?.order_id)return res.status(500).json({success:false,message:'The wallet did not confirm the refill. Contact support before retrying.'});
      const {data:profile}=await supabase.from('profiles').select('balance,balance_usd').eq('id',user.id).maybeSingle();
      const carrierLabels = { tmobile: 'T-Mobile', att: 'AT&T', lyca: 'Lyca Mobile', boot_tmo: 'Boot by T-Mobile', lyca_uk: 'Lyca Mobile UK' };
      const carrierId = String(source?.carrier || '').toLowerCase();
      const carrierLabel = String(source?.carrier_label || '').trim() || carrierLabels[carrierId] || String(source?.plan_name || '').split(/[·|]/)[0].trim() || 'Not recorded';
      if (data?.order_id && source) {
        const { error: metadataSaveError } = await supabase.from('esim_orders').update({
          carrier: carrierId || null,
          carrier_label: carrierLabel,
          data_label: source.data_label || null,
          plan_description: source.plan_description || null,
          plan_days: Number(source.plan_days || PLAN_DAYS[String(source.plan_id || '')] || 0) || null
        }).eq('id', data.order_id).eq('user_id', user.id);
        if (metadataSaveError) console.error('[esim renewal] plan metadata persistence failed:', metadataSaveError.message);
      }
      await notifyUserPush(user.id,'eSIM refill payment received',(source?.plan_name||'Your eSIM plan')+' refill request has been submitted and is awaiting processing.','/esim-orders.html','esim');
      return res.status(200).json({success:true,order_id:data.order_id,order_ref:data.order_ref,amount_ngn:Number(data.amount_ngn),
        phone_number:data.phone_number,plan_name:data.plan_name||source?.plan_name||'eSIM',
        carrier:carrierId||null,carrier_label:carrierLabel,
        renewed_from_order_ref:data.renewed_from_order_ref||source?.order_ref,
        wallet:{balance_ngn:Number(profile?.balance||0),balance_usd:Number(profile?.balance_usd||0),ngn_debited:Number(data.wallet_ngn_debited||0),usd_debited:Number(data.wallet_usd_debited||0)}});
    }

    if (String(body.action || '') === 'carriers') {
      const { data, error } = await supabase.from('esim_carrier_plans')
        .select('carrier_id,carrier_label,carrier_active')
        .order('carrier_label', { ascending: true });
      if (error) {
        console.error('[esim carriers] read failed:', error.message);
        return res.status(500).json({ success: false, message: 'Could not load eSIM networks.' });
      }
      const unique = new Map();
      for (const row of (data || [])) unique.set(row.carrier_id, {
        id: row.carrier_id, label: row.carrier_label, active: row.carrier_active === true
      });
      return res.status(200).json({ success: true, carriers: Array.from(unique.values()) });
    }

    if (String(body.action || '') === 'plans') {
      const carrierInfo = normalizeCarrier(body.carrier);
      if (!carrierInfo) return res.status(400).json({ success: false, message: 'Choose a valid eSIM network.' });
      const plans = await getPlans(carrierInfo.id);
      const carrierActive = plans.length ? plans[0].carrier_active !== false : false;
      return res.status(200).json({
        success: true, carrier: carrierInfo.id, carrier_active: carrierActive,
        plans: plans.filter((p) => p.active).map((p) => ({
          id: p.id, name: p.name, amount_ngn: p.amount, days: p.days, data_label: p.data_label, plan_description: p.plan_description
        })),
        inactive_plans: carrierInfo.id === 'lyca_uk' ? plans.filter((p) => !p.active && ['national_plus_1m','national_plus_3m','national_plus_6m','national_plus_9m'].includes(p.id)).map((p) => ({
          id: p.id, name: p.name, days: p.days, data_label: p.data_label, plan_description: p.plan_description
        })) : []
      });
    }

    // Admin-only: read every carrier and plan row, including disabled entries.
    if (String(body.action || '') === 'admin_plans') {
      if (!(await isAdminUser(user))) return res.status(403).json({ success: false, message: 'Admin privileges required' });
      const { data, error } = await supabase.from('esim_carrier_plans').select('*').order('carrier_label').order('sort_order');
      if (error) {
        console.error('[esim plans] admin read failed:', error.message);
        return res.status(500).json({ success: false, message: 'eSIM plan settings table is unavailable. Apply the eSIM carrier plans migration first.' });
      }
      const carriers = new Map();
      for (const row of data || []) {
        if (!carriers.has(row.carrier_id)) carriers.set(row.carrier_id, {
          id: row.carrier_id, label: row.carrier_label, active: row.carrier_active === true, plans: []
        });
        carriers.get(row.carrier_id).plans.push({
          id: row.plan_id, name: row.plan_name, days: Number(row.days),
          amount_ngn: Number(row.amount_ngn),
          supplier_cost_ngn: row.supplier_cost_ngn == null ? '' : Number(row.supplier_cost_ngn),
          is_active: row.is_active === true,
          data_label: row.data_label || '',
          plan_description: row.plan_description || ''
        });
      }
      return res.status(200).json({ success: true, carriers: Array.from(carriers.values()) });
    }

    // Admin-only: save carrier switches, plan availability, retail and supplier prices.
    if (String(body.action || '') === 'admin_save_plans') {
      if (!(await isAdminUser(user))) return res.status(403).json({ success: false, message: 'Admin privileges required' });
      const incoming = Array.isArray(body.carriers) ? body.carriers : [];
      const allowed = new Set(Object.keys(ALLOWED_CARRIERS));
      const rows = [];
      for (const carrier of incoming) {
        const carrierId = String(carrier && carrier.id || '');
        const known = ALLOWED_CARRIERS[carrierId];
        if (!known || !allowed.has(carrierId) || !Array.isArray(carrier.plans)) continue;
        if (!carrier.plans.length) return res.status(400).json({ success: false, message: 'Each network must retain at least one plan row.' });
        for (const item of carrier.plans) {
          const planId = String(item && item.id || '');
          const amount = Math.round(Number(item.amount_ngn));
          const cost = item.supplier_cost_ngn === '' || item.supplier_cost_ngn == null ? null : Math.round(Number(item.supplier_cost_ngn));
          const days = Math.round(Number(item.days));
          if (!planId || !Number.isFinite(amount) || amount < 1000 || amount > 5000000) {
            return res.status(400).json({ success: false, message: 'Enter a valid selling price for ' + known.label + ' / ' + String(item && item.name || planId) + '.' });
          }
          if (carrierId === 'lyca_uk' && amount <= 1000 && item.is_active !== false) {
            return res.status(400).json({ success: false, message: 'Set the UK plan selling price above the setup placeholder before enabling ' + String(item && item.name || planId) + '.' });
          }
          if (cost !== null && (!Number.isFinite(cost) || cost < 0 || cost > 5000000)) {
            return res.status(400).json({ success: false, message: 'Enter a valid supplier cost for ' + known.label + ' / ' + String(item && item.name || planId) + '.' });
          }
          if (!Number.isFinite(days) || days < 1 || days > 730) return res.status(400).json({ success: false, message: 'Invalid plan duration.' });
          rows.push({
            carrier_id: carrierId, carrier_label: known.label,
            carrier_active: carrier.active !== false,
            plan_id: planId, plan_name: String(item.name || planId).slice(0, 100),
            days, amount_ngn: amount, supplier_cost_ngn: cost,
            is_active: item.is_active !== false, sort_order: Number(item.sort_order || rows.length + 1),
            data_label: String(item.data_label || '').slice(0, 120) || null,
            plan_description: String(item.plan_description || '').slice(0, 1000) || null,
            updated_at: new Date().toISOString()
          });
        }
      }
      if (!rows.length) return res.status(400).json({ success: false, message: 'No network plans were supplied.' });
      const { error: saveError } = await supabase.from('esim_carrier_plans').upsert(rows, { onConflict: 'carrier_id,plan_id' });
      if (saveError) {
        console.error('[esim plans] save failed:', saveError.message);
        return res.status(500).json({ success: false, message: 'Could not save eSIM network settings.' });
      }
      return res.status(200).json({ success: true, message: 'eSIM network and plan settings saved.' });
    }

    // Admin overview: aggregate only orders in the requested period. This avoids
    // calling admin_orders repeatedly, where each page also recalculates all-time totals.
    if (String(body.action || '') === 'admin_overview') {
      if (!(await isAdminUser(user))) return res.status(403).json({ success: false, message: 'Admin privileges required' });
      const fromMs = Date.parse(body.from || ''), toMs = Date.parse(body.to || '');
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) return res.status(400).json({ success: false, message: 'Valid from and to dates are required.' });
      const rows = []; const batchSize = 1000;
      for (let offset = 0; ; offset += batchSize) {
        const { data: batch, error } = await supabase.from('esim_orders')
          .select('id,status,amount_ngn,wallet_ngn_debited,wallet_usd_debited,plan_id,plan_name,carrier,renewed_from_order_id')
          .gte('created_at', new Date(fromMs).toISOString()).lte('created_at', new Date(toMs).toISOString())
          .order('created_at', { ascending: true }).order('id', { ascending: true }).range(offset, offset + batchSize - 1);
        if (error) { console.error('[esim overview]', error.message); return res.status(500).json({ success: false, message: 'Could not calculate eSIM overview.' }); }
        rows.push(...(batch || [])); if (!batch || batch.length < batchSize) break;
      }
      const planCosts = new Map();
      try {
        const { data: plans, error } = await supabase.from('esim_carrier_plans').select('carrier_id,plan_id,supplier_cost_ngn');
        if (!error) for (const p of (plans || [])) { const cost = Number(p.supplier_cost_ngn || 0); if (cost > 0) planCosts.set(String(p.carrier_id || '').toLowerCase() + ':' + String(p.plan_id || '').toLowerCase(), cost); }
      } catch (_) {}
      const fallback = { tmobile: { '1m':20000,'3m':40000,'6m':60000,'12m':80000 }, att: { '1m':20000,'3m':40000,'6m':60000,'12m':80000 }, lyca: { '1m':17000,'3m':36000,'6m':60000,'12m':80000 } };
      const carrierKey = (v) => { const k=String(v||'').toLowerCase().replace(/[^a-z0-9]+/g,''); if (['tmo','tmobile'].includes(k)) return 'tmobile'; if (['att','atandt'].includes(k)) return 'att'; if (['lyca','lycamobile'].includes(k)) return 'lyca'; if (['boottmo','boot'].includes(k)) return 'boot_tmo'; if (['lycauk','lycamobileuk'].includes(k)) return 'lyca_uk'; return k; };
      const planKey = (r) => { let k=String(r.plan_id||'').toLowerCase(); if (!['1m','3m','6m','12m'].includes(k)) { const n=String(r.plan_name||'').toLowerCase(); if (/1\s*month/.test(n)) k='1m'; else if (/3\s*month/.test(n)) k='3m'; else if (/6\s*month/.test(n)) k='6m'; else if (/(1\s*year|12\s*month)/.test(n)) k='12m'; } return k; };
      let count=0, amount=0, profit=0, missingCost=0;
      for (const row of rows) {
        if (/^(failed|cancelled|canceled|expired|refunded)$/i.test(String(row.status||''))) continue;
        // amount_ngn is the locked retail sale value, regardless of wallet used.
        // For legacy rows where it is absent/zero, reconstruct the NGN sale value
        // from the actual NGN and USD wallet debits at the checkout FX rate.
        const storedAmount = Number(row.amount_ngn || 0);
        const walletPaidNgn = Number(row.wallet_ngn_debited || 0) +
          Number(row.wallet_usd_debited || 0) * Number(WALLET_USD_RATE || 1450);
        const paid = storedAmount > 0 ? storedAmount : walletPaidNgn;
        if (!(paid > 0) || !Number.isFinite(paid)) continue;
        count++;
        amount += paid;
        const carrier=carrierKey(row.carrier)||'tmobile', plan=planKey(row);
        const cost=planCosts.get(carrier+':'+plan)||Number(fallback[carrier]?.[plan]||0);
        if (!(cost>0)) missingCost++; else profit+=paid-cost;
      }
      return res.status(200).json({ success:true,count,amount,profit,missingCost });
    }
    // ---- Admin: list eSIM orders (read-only) — used by the admin dashboard "eSIM Orders" page ----
    if (String(body.action || '') === 'admin_orders') {
      if (!(await isAdminUser(user))) {
        return res.status(403).json({ success: false, message: 'Admin privileges required' });
      }

      const page = Math.max(1, parseInt(body.page, 10) || 1);
      const pageSize = Math.min(100, Math.max(10, parseInt(body.page_size, 10) || 50));
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;
      const q = String(body.q || '').trim().replace(/^#+/, '').replace(/[%_,()]/g, ' ').trim();

      // Search customer profile names as well as fields stored on the order.
      let matchingUserIds = [];
      let matchingPhoneOrderIds = [];
      const phoneDigits = q.replace(/\D/g, '');
      if (q) {
        const { data: matchingProfiles, error: profileSearchError } = await supabase
          .from('profiles')
          .select('id')
          .or('full_name.ilike.%' + q + '%,email.ilike.%' + q + '%,phone_number.ilike.%' + q + '%')
          .limit(500);
        if (profileSearchError) {
          console.error('[esim admin] customer search failed:', profileSearchError.message);
          return res.status(500).json({ success: false, message: 'Could not search eSIM customers. Please try again.' });
        }
        matchingUserIds = (matchingProfiles || []).map((profile) => profile.id).filter(Boolean);

        // Phone numbers may be stored with country codes, spaces, brackets or
        // hyphens. A normal ilike search misses those formatting differences.
        // For phone-like queries, compare digits only and add matching order IDs
        // to the normal paginated order search.
        if (phoneDigits.length >= 7) {
          const phoneRows = [];
          const batchSize = 1000;
          for (let offset = 0; ; offset += batchSize) {
            const { data: batch, error: phoneSearchError } = await supabase
              .from('esim_orders')
              .select('id,phone_number')
              .not('phone_number', 'is', null)
              .range(offset, offset + batchSize - 1);
            if (phoneSearchError) {
              console.error('[esim admin] phone search failed:', phoneSearchError.message);
              return res.status(500).json({ success: false, message: 'Could not search eSIM phone numbers. Please try again.' });
            }
            phoneRows.push(...(batch || []));
            if (!batch || batch.length < batchSize) break;
          }
          matchingPhoneOrderIds = phoneRows.filter((row) => {
            const storedDigits = String(row.phone_number || '').replace(/\D/g, '');
            return storedDigits.length >= 7 &&
              (storedDigits.endsWith(phoneDigits) || phoneDigits.endsWith(storedDigits));
          }).map((row) => row.id).filter(Boolean);
        }
      }

      let query = supabase.from('esim_orders')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(from, to);
      if (q) {
        const searchTerms = [
          'order_ref.ilike.%' + q + '%',
          'customer_email.ilike.%' + q + '%',
          'imei.ilike.%' + q + '%',
          'plan_name.ilike.%' + q + '%',
          'plan_id.ilike.%' + q + '%',
          'phone_number.ilike.%' + q + '%',
          'carrier.ilike.%' + q + '%',
          'carrier_label.ilike.%' + q + '%',
          'status.ilike.%' + q + '%'
        ];
        if (matchingUserIds.length) searchTerms.push('user_id.in.(' + matchingUserIds.join(',') + ')');
        if (matchingPhoneOrderIds.length) searchTerms.push('id.in.(' + matchingPhoneOrderIds.join(',') + ')');
        query = query.or(searchTerms.join(','));
      }
      const { data, error, count } = await query;
      if (error) {
        console.error('[esim admin] list failed:', error.message);
        return res.status(500).json({ success: false, message: 'Could not load eSIM orders' });
      }

      // Attach each customer's saved name so the admin sees who to deliver to.
      const rows = data || [];
      const userIds = [...new Set(rows.map((row) => row.user_id).filter(Boolean))];
      const originalIds = [...new Set(rows.map((row) => row.renewed_from_order_id).filter(Boolean))];
      const adminIds = [...new Set(rows.map((row) => row.refill_completed_by).filter(Boolean))];
      const profileIds = [...new Set([...userIds, ...adminIds])];
      let names = {};
      let originalRefs = {};
      if (profileIds.length) {
        const { data: profiles } = await supabase.from('profiles')
          .select('id, full_name, email')
          .in('id', profileIds);
        names = Object.fromEntries((profiles || []).map((p) => [p.id, { full_name: p.full_name || '', email: p.email || '' }]));
      }
      if (originalIds.length) {
        const { data: originals, error: originalError } = await supabase.from('esim_orders')
          .select('id, order_ref')
          .in('id', originalIds);
        if (originalError) console.error('[esim admin] original renewal references failed:', originalError.message);
        else originalRefs = Object.fromEntries((originals || []).map((o) => [o.id, o.order_ref || '']));
      }
      const out = rows.map((row) => ({
        ...row,
        full_name: names[row.user_id]?.full_name || '',
        renewed_from_order_ref: row.renewed_from_order_id ? (originalRefs[row.renewed_from_order_id] || '') : '',
        refill_completed_by_name: row.refill_completed_by ? (names[row.refill_completed_by]?.full_name || names[row.refill_completed_by]?.email || '') : ''
      }));

      // Summary cards must cover every eSIM order, not just the current 20-row page
      // (or the current search result). Read only the fields needed for aggregation
      // in bounded batches so the summary remains correct as the order table grows.
      const summaryRows = [];
      const summaryBatchSize = 1000;
      for (let summaryFrom = 0; ; summaryFrom += summaryBatchSize) {
        const { data: batch, error: summaryError } = await supabase.from('esim_orders')
          .select('status,amount_ngn,renewed_from_order_id')
          .order('created_at', { ascending: false })
          .range(summaryFrom, summaryFrom + summaryBatchSize - 1);
        if (summaryError) {
          console.error('[esim admin] summary calculation failed:', summaryError.message);
          return res.status(500).json({ success: false, message: 'Could not calculate the eSIM order summary. Please refresh.' });
        }
        summaryRows.push(...(batch || []));
        if (!batch || batch.length < summaryBatchSize) break;
      }

      const isClosedSummary = (row) => /^(failed|cancelled|canceled|expired|refunded)$/i.test(String(row.status || ''));
      const isCompletedSummary = (row) => /^completed$/i.test(String(row.status || ''));
      const isRenewalSummary = (row) => Boolean(row.renewed_from_order_id);
      const summary = {
        total: summaryRows.length,
        waiting: summaryRows.filter((row) => !isRenewalSummary(row) && !isClosedSummary(row) && !isCompletedSummary(row)).length,
        renewal_pending: summaryRows.filter((row) => isRenewalSummary(row) && !isClosedSummary(row) && !isCompletedSummary(row)).length,
        completed: summaryRows.filter(isCompletedSummary).length,
        revenue_ngn: summaryRows.filter((row) => !isClosedSummary(row)).reduce((sum, row) => sum + (Number(row.amount_ngn) || 0), 0)
      };

      return res.status(200).json({
        success: true,
        data: out,
        total: count || 0,
        summary,
        page,
        page_size: pageSize
      });
    }

    // ---- Admin: refund an eSIM order only before QR delivery/refill completion ----
    if (String(body.action || '') === 'admin_refund_order') {
      if (!(await isAdminUser(user))) {
        return res.status(403).json({ success: false, message: 'Admin privileges required' });
      }
      const orderId = String(body.order_id || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return res.status(400).json({ success: false, message: 'A valid eSIM order is required.' });
      }
      const { data: order, error: orderError } = await supabase.from('esim_orders')
        .select('id,user_id,status,order_ref,refill_completed_at')
        .eq('id', orderId).maybeSingle();
      if (orderError || !order) return res.status(404).json({ success: false, message: 'eSIM order not found.' });
      if (/^completed$/i.test(String(order.status || '')) || order.refill_completed_at) {
        return res.status(409).json({ success: false, message: 'This eSIM has already been delivered or refilled. Refund blocked.' });
      }
      const { data: refundData, error: refundError } = await supabase.rpc('refund_esim_order_admin', {
        p_order_id: orderId,
        p_reason: String(body.reason || 'Admin refund before delivery').slice(0, 180)
      });
      const refund = Array.isArray(refundData) ? refundData[0] : refundData;
      if (refundError || refund?.success !== true) {
        const reason = String(refundError?.message || refund?.message || '');
        console.error('[esim admin refund] failed:', reason);
        if (/ESIM_ALREADY_DELIVERED/i.test(reason)) {
          return res.status(409).json({ success: false, message: 'This eSIM has already been delivered or activated. Refund blocked.' });
        }
        if (/ESIM_DEBIT_MISSING|ESIM_DEBIT_MISMATCH/i.test(reason)) {
          return res.status(409).json({ success: false, message: 'The original wallet debit could not be verified. No refund was made; contact support for reconciliation.' });
        }
        return res.status(409).json({ success: false, message: 'The eSIM refund could not be safely completed. No partial refund was recorded.' });
      }
      if (order.user_id) {
        await notifyUserPush(order.user_id, 'eSIM order refunded', 'Your undelivered eSIM order was refunded to your MJ HUB wallet.', '/esim-orders.html', 'esim_refund');
      }
      return res.status(200).json({
        success: true,
        already_refunded: refund.already_refunded === true,
        amount_ngn: Number(refund.amount_ngn || 0),
        amount_usd: Number(refund.amount_usd || 0),
        wallet_debit_id: refund.wallet_debit_id
      });
    }

    // ---- Admin: save the dedicated phone number on the original eSIM order ----
    if (String(body.action || '') === 'admin_set_phone_number') {
      if (!(await isAdminUser(user))) {
        return res.status(403).json({ success: false, message: 'Admin privileges required' });
      }
      const orderId = String(body.order_id || '').trim();
      const phone = String(body.phone_number || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return res.status(400).json({ success: false, message: 'A valid eSIM order is required.' });
      }
      if (!/^\+?[0-9]{7,20}$/.test(phone.replace(/[\s().-]/g, ''))) {
        return res.status(400).json({ success: false, message: 'Enter a valid eSIM phone number (7–20 digits).' });
      }
      const { data: target, error: targetError } = await supabase.from('esim_orders')
        .select('id,order_ref,status,renewed_from_order_id')
        .eq('id', orderId).maybeSingle();
      if (targetError || !target) return res.status(404).json({ success: false, message: 'eSIM order not found.' });
      if (target.renewed_from_order_id) return res.status(409).json({ success: false, message: 'Add or update the number on the original eSIM purchase, not the renewal record.' });
      if (/^(failed|cancelled|canceled|expired|refunded)$/i.test(String(target.status || ''))) {
        return res.status(409).json({ success: false, message: 'This eSIM order is closed and cannot be edited.' });
      }
      const { data: updated, error: updateError } = await supabase.from('esim_orders')
        .update({ phone_number: phone })
        .eq('id', orderId)
        .is('renewed_from_order_id', null)
        .not('status', 'in', '(failed,cancelled,canceled,expired,refunded)')
        .select('id,order_ref,phone_number')
        .maybeSingle();
      if (updateError) {
        console.error('[esim admin] phone number update failed:', updateError.message);
        return res.status(500).json({ success: false, message: 'Could not save the eSIM phone number.' });
      }
      if (!updated) return res.status(409).json({ success: false, message: 'The order changed before the number was saved. Refresh and try again.' });
      return res.status(200).json({ success: true, order: updated, message: 'eSIM phone number saved.' });
    }

    // ---- Admin: confirm a manually fulfilled renewal ----
    if (String(body.action || '') === 'admin_confirm_refill') {
      if (!(await isAdminUser(user))) {
        return res.status(403).json({ success: false, message: 'Admin privileges required' });
      }
      const orderId = String(body.order_id || '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return res.status(400).json({ success: false, message: 'A valid renewal order is required.' });
      }
      const { data: renewal, error: renewalError } = await supabase.from('esim_orders')
        .select('id,user_id,order_ref,renewed_from_order_id,status,refill_completed_at,amount_ngn,customer_email,phone_number,carrier,carrier_label,plan_name,plan_id,plan_days,customer_email_sent_at')
        .eq('id', orderId).maybeSingle();
      if (renewalError || !renewal) return res.status(404).json({ success: false, message: 'Renewal order not found.' });
      if (!renewal.renewed_from_order_id) return res.status(409).json({ success: false, message: 'This is a normal eSIM purchase, not a renewal order.' });

      const sendRefillConfirmation = async () => {
        if (renewal.customer_email_sent_at) return { sent: true, already_sent: true };
        const email = String(renewal.customer_email || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { sent: false, reason: 'missing_customer_email' };
        const { data: original } = await supabase.from('esim_orders')
          .select('activated_at,plan_days,plan_id')
          .eq('id', renewal.renewed_from_order_id).eq('user_id', renewal.user_id).maybeSingle();
        const days = Number(renewal.plan_days || original?.plan_days || PLAN_DAYS[String(renewal.plan_id || original?.plan_id || '')] || 0);
        // Renewal validity starts when the admin confirms completion, not
        // when the previous plan was activated or was due to expire.
        const completedAt = new Date(renewal.refill_completed_at || new Date().toISOString());
        const newAnchor = completedAt;
        const expiry = new Date(newAnchor.getTime() + days * 86400000);
        if (!days || !Number.isFinite(expiry.getTime())) return { sent: false, reason: 'expiry_unavailable' };
        const { error: anchorError } = await supabase.from('esim_orders').update({
          activated_at: newAnchor.toISOString(),
          reminder_5d_sent_at: null, reminder_1d_sent_at: null, reminder_expiry_sent_at: null,
          reminder_5d_claimed_at: null, reminder_1d_claimed_at: null, reminder_expiry_claimed_at: null,
          reminder_error: null
        }).eq('id', renewal.renewed_from_order_id).eq('user_id', renewal.user_id);
        if (anchorError) console.warn('[esim renewal] Could not synchronize expiry anchor before email:', anchorError.message);
        const expiryLabel = new Intl.DateTimeFormat('en-NG', {
          timeZone: 'Africa/Lagos', day: 'numeric', month: 'long', year: 'numeric'
        }).format(expiry);
        const carrier = escapeHtml(carrierLabelForOrder(renewal));
        const plan = escapeHtml(cleanPlanName(renewal));
        const phone = escapeHtml(renewal.phone_number || '');
        const ref = escapeHtml(renewal.order_ref || '');
        const amount = escapeHtml(formatNgn(renewal.amount_ngn));
        const html = '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6">' +
          '<h1 style="color:#1664dc">Your eSIM refill is complete</h1>' +
          '<p>We have received your payment and successfully refilled your eSIM.</p>' +
          '<table style="width:100%;border-collapse:collapse">' +
          '<tr><td style="padding:8px 0;color:#64748b">Payment received</td><td style="text-align:right;font-weight:700">' + amount + '</td></tr>' +
          '<tr><td style="padding:8px 0;color:#64748b">Carrier</td><td style="text-align:right;font-weight:700">' + carrier + '</td></tr>' +
          '<tr><td style="padding:8px 0;color:#64748b">Plan</td><td style="text-align:right;font-weight:700">' + plan + '</td></tr>' +
          (phone ? '<tr><td style="padding:8px 0;color:#64748b">eSIM number</td><td style="text-align:right;font-weight:700">' + phone + '</td></tr>' : '') +
          '<tr><td style="padding:8px 0;color:#64748b">Order reference</td><td style="text-align:right;font-weight:700">' + ref + '</td></tr>' +
          '<tr><td style="padding:8px 0;color:#64748b">New expiry date</td><td style="text-align:right;font-weight:700;color:#1664dc">' + escapeHtml(expiryLabel) + '</td></tr>' +
          '</table><p>Your eSIM refill has been confirmed. Thank you for choosing MJ HUB Mobile.</p>' +
          '<p style="color:#64748b;font-size:12px">If you have questions, contact MJ HUB support.</p></div>';
        try {
          await sendEmail({ to: email, subject: 'Payment received: Your eSIM has been refilled', html, fromName: 'MJ HUB Mobile', replyTo: ADMIN_EMAIL });
          const sentAt = new Date().toISOString();
          const { error: sentError } = await supabase.from('esim_orders')
            .update({ customer_email_sent_at: sentAt, email_error: null })
            .eq('id', renewal.id).is('customer_email_sent_at', null);
          if (sentError) throw sentError;
          renewal.customer_email_sent_at = sentAt;
          return { sent: true, expiry_date: expiryLabel };
        } catch (emailError) {
          await supabase.from('esim_orders').update({
            email_error: String(emailError?.message || emailError).slice(0, 1000)
          }).eq('id', renewal.id);
          const errorMessage = String(emailError?.message || emailError || 'Unknown email provider error').slice(0, 1000);
          console.error('[esim renewal] confirmation email failed:', errorMessage);
          return { sent: false, reason: 'send_failed', error_message: errorMessage };
        }
      };

      if (/^completed$/i.test(String(renewal.status || ''))) {
        const emailResult = await sendRefillConfirmation();
        return res.status(200).json({
          success: true, already_completed: true,
          message: emailResult.sent
            ? 'Refill completed. Confirmation email sent.'
            : emailResult.reason === 'missing_customer_email'
              ? 'Refill is completed, but the customer email address is missing or invalid.'
              : emailResult.reason === 'expiry_unavailable'
                ? 'Refill is completed, but the new expiry date could not be calculated.'
                : 'Refill is completed, but the confirmation email could not be sent: ' + (emailResult.error_message || 'the email provider did not accept the message.'),
          email_sent: Boolean(emailResult.sent), email_reason: emailResult.reason || null,
          email_error: emailResult.error_message || null,
          expiry_date: emailResult.expiry_date || null,
          refill_completed_at: renewal.refill_completed_at || null
        });
      }
      if (/^(failed|cancelled|canceled|expired|refunded)$/i.test(String(renewal.status || ''))) {
        return res.status(409).json({ success: false, message: 'This renewal is ' + renewal.status + ' and cannot be completed.' });
      }
      const completedAt = new Date().toISOString();
      const { data: updated, error: updateError } = await supabase.from('esim_orders')
        .update({ status: 'completed', refill_completed_at: completedAt, refill_completed_by: user.id, email_error: null })
        .eq('id', orderId).not('renewed_from_order_id', 'is', null).neq('status', 'completed')
        .select('id,status,refill_completed_at,refill_completed_by').maybeSingle();
      if (updateError) {
        console.error('[esim admin] renewal completion failed:', updateError.message);
        return res.status(500).json({ success: false, message: 'Could not record refill completion. No status was changed.' });
      }
      if (!updated) {
        const { data: latest } = await supabase.from('esim_orders').select('status,refill_completed_at').eq('id', orderId).maybeSingle();
        if (/^completed$/i.test(String(latest?.status || ''))) {
          return res.status(200).json({ success: true, already_completed: true, message: 'This refill was already marked as completed.', refill_completed_at: latest.refill_completed_at || null });
        }
        return res.status(409).json({ success: false, message: 'The renewal changed before confirmation. Refresh the order list and try again.' });
      }
      // Extend the original plan's expiry anchor only after the refill is confirmed.
      // This keeps reminder dates aligned with the renewed service period.
      try {
        const { data: original } = await supabase.from('esim_orders')
          .select('id,plan_id,plan_days,activated_at')
          .eq('id', renewal.renewed_from_order_id)
          .eq('user_id', renewal.user_id)
          .maybeSingle();
        const savedDuration = Number(original?.plan_days);
        const durationDays = Number.isInteger(savedDuration) && savedDuration > 0 && savedDuration <= 730
          ? savedDuration
          : PLAN_DAYS[String(original?.plan_id || '')] || 0;
        if (original?.activated_at && durationDays) {
          const previousExpiry = new Date(new Date(original.activated_at).getTime() + durationDays * 86400000);
          const newAnchor = previousExpiry > new Date(completedAt) ? previousExpiry : new Date(completedAt);
          const { error: anchorError } = await supabase.from('esim_orders').update({
            activated_at: newAnchor.toISOString(),
            reminder_5d_sent_at: null,
            reminder_1d_sent_at: null,
            reminder_expiry_sent_at: null,
            reminder_5d_claimed_at: null,
            reminder_1d_claimed_at: null,
            reminder_expiry_claimed_at: null,
            reminder_error: null
          }).eq('id', original.id);
          if (anchorError) console.warn('[esim renewal] Could not extend reminder expiry anchor:', anchorError.message);
        } else {
          console.warn('[esim renewal] Original eSIM has no activation timestamp; reminder expiry was not recalculated.');
        }
      } catch (anchorError) {
        console.warn('[esim renewal] Reminder expiry update failed:', anchorError?.message || anchorError);
      }
      const emailResult = await sendRefillConfirmation();
      if (renewal.user_id) await notifyUserPush(renewal.user_id, 'Your eSIM refill is completed', 'Your existing eSIM plan refill has been confirmed.', '/esim-orders.html', 'esim');
      return res.status(200).json({
        success: true,
        message: emailResult.sent
          ? 'Refill marked as completed and customer confirmation email sent.'
          : emailResult.reason === 'missing_customer_email'
            ? 'Refill marked as completed, but the customer email address is missing or invalid.'
            : emailResult.reason === 'expiry_unavailable'
              ? 'Refill marked as completed, but the new expiry date could not be calculated.'
              : 'Refill marked as completed, but the confirmation email could not be sent: ' + (emailResult.error_message || 'the email provider did not accept the message.'),
        email_sent: Boolean(emailResult.sent), email_reason: emailResult.reason || null,
        email_error: emailResult.error_message || null,
        expiry_date: emailResult.expiry_date || null,
        refill_completed_at: updated.refill_completed_at,
        refill_completed_by: updated.refill_completed_by
      });
    }

    // ---- Admin: deliver (or re-send) normal eSIM QR emails only ----
    if (String(body.action || '') === 'deliver') {
      if (!(await isAdminUser(user))) {
        return res.status(403).json({ success: false, message: 'Admin privileges required' });
      }
      const orderId = String(body.order_id || '').trim();
      if (orderId) {
        const { data: target, error: targetError } = await supabase.from('esim_orders')
          .select('renewed_from_order_id').eq('id', orderId).maybeSingle();
        if (targetError) return res.status(500).json({ success: false, message: 'Could not verify this eSIM order.' });
        if (target?.renewed_from_order_id) return res.status(409).json({ success: false, message: 'Renewal orders use Confirm Refill Completed, not QR delivery.' });
      }
      if (String(body.delivery_method || 'qr_code') === 'carrier_notification') {
        return handleNotificationDeliver(body, user, res);
      }
      return handleDeliver(body, user, res);
    }

    const planId = String(body.plan_id || '');
    const carrierInfo = normalizeCarrier(body.carrier);
    if (!carrierInfo) return res.status(400).json({ success: false, message: 'Choose a valid eSIM network.' });
    const plans = await getPlans(carrierInfo.id);
    const plan = plans.find((p) => p.id === planId && p.active);
    const imei = String(body.imei || '').replace(/\D/g, '');
    const requestId = String(body.request_id || '');
    if (!plan) return res.status(400).json({ success: false, message: 'Choose a valid eSIM plan.' });
    if (!/^\d{15}$/.test(imei)) return res.status(400).json({ success: false, message: 'Enter a valid 15-digit IMEI.' });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      return res.status(400).json({ success: false, message: 'Invalid checkout request. Refresh and try again.' });
    }
    // If the admin changed the price after the customer loaded the page, never charge a
    // different amount than the one the customer saw: stop and ask them to review it.
    const requestedState = String(body.state_selection || '').trim();
    const stateAddonEligible = carrierInfo.id === 'tmobile' || carrierInfo.id === 'att';
    if (requestedState && (!stateAddonEligible || !US_STATE_SELECTION_OPTIONS.has(requestedState))) {
      return res.status(400).json({ success: false, message: 'Choose a valid state selection for T-Mobile or AT&T, or remove the add-on.' });
    }
    const addonAmountNgn = requestedState ? STATE_SELECTION_ADDON_NGN : 0;
    const totalAmountNgn = Number(plan.amount) + addonAmountNgn;
    const expectedAmount = Number(body.expected_amount);
    if (Number.isFinite(expectedAmount) && expectedAmount > 0 && expectedAmount !== totalAmountNgn) {
      return res.status(409).json({
        success: false,
        code: 'PRICE_CHANGED',
        message: 'The price of this plan has just changed to ' + formatNgn(plan.amount) + '. Nothing was charged. Please refresh the page and review the new price.'
      });
    }
    const customerEmail = String(user.email || '').trim().toLowerCase();
    if (!customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return res.status(400).json({ success: false, message: 'Your account has no valid email address. Contact support.' });
    }

    const usdRate = WALLET_USD_RATE;
    const planLabel = carrierInfo.label + ' · ' + plan.name;
    const { data: rpcData, error: rpcError } = await supabase.rpc('create_esim_wallet_order', {
      p_user_id: user.id,
      p_plan_id: planId,
      p_plan_name: planLabel,
      p_amount_ngn: totalAmountNgn,
      p_imei: imei,
      p_customer_email: customerEmail,
      p_request_id: requestId,
      p_usd_rate: usdRate
    });
    if (rpcError) {
      const message = String(rpcError.message || '');
      if (/INSUFFICIENT_WALLET/i.test(message)) {
        const { data: profile } = await supabase.from('profiles')
          .select('balance,balance_usd')
          .eq('id', user.id).maybeSingle();
        return res.status(402).json({
          success: false,
          code: 'INSUFFICIENT_WALLET',
          message: 'Your combined NGN and USD wallet balance is not enough for this plan.',
          balance_ngn: Number(profile?.balance || 0),
          balance_usd: Number(profile?.balance_usd || 0),
          required_ngn: totalAmountNgn,
          required_amount: totalAmountNgn,
          wallet_rate: usdRate,
          shortfall_ngn: Math.max(0, Math.ceil((totalAmountNgn - (Number(profile?.balance || 0) + Number(profile?.balance_usd || 0) * usdRate)) * 100) / 100)
        });
      }
      if (/PROFILE_NOT_FOUND/i.test(message)) {
        return res.status(404).json({ success: false, message: 'Your MJ HUB wallet profile was not found.' });
      }
      if (/REQUEST_ID_CONFLICT/i.test(message)) {
        return res.status(409).json({ success: false, message: 'This checkout request has already been used. Refresh and try again.' });
      }
      if (/INVALID_ORDER/i.test(message)) {
        return res.status(400).json({ success: false, message: 'The eSIM order details are invalid. Check them and try again.' });
      }
      const diagnostic = String(message || 'Unknown wallet order error').replace(/[\r\n\t]+/g, ' ').slice(0, 220);
      console.error('[esim checkout] wallet order RPC failed:', { code: rpcError.code || null, message: diagnostic, request_id: requestId });
      const userMessage = rpcError.code === '23514'
        ? 'The selected eSIM plan is not enabled for wallet checkout yet. No payment was taken. Please contact support with reference ' + requestId + '.'
        : 'Wallet payment could not be completed: ' + diagnostic + '. No order was placed. Reference: ' + requestId + '.';
      return res.status(500).json({ success: false, code: 'ESIM_WALLET_ORDER_FAILED', request_id: requestId, message: userMessage });
    }

    const orderData = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    if (!orderData?.success || !orderData?.order_id) {
      return res.status(500).json({ success: false, message: 'The wallet did not confirm this order. Please contact support before retrying.' });
    }

    const [{ data: order }, { data: profile }] = await Promise.all([
      supabase.from('esim_orders').select('*').eq('id', orderData.order_id).maybeSingle(),
      supabase.from('profiles').select('balance,balance_usd').eq('id', user.id).maybeSingle()
    ]);
    if (!order) {
      return res.status(500).json({ success: false, message: 'Your payment was recorded but the order could not be loaded. Contact support with reference ' + orderData.order_ref + '.' });
    }

    // Persist carrier when column exists (non-fatal if migration not applied yet)
    try {
      const snapshot = {
        carrier: carrierInfo.id,
        carrier_label: carrierInfo.label,
        plan_name: plan.name,
        data_label: plan.data_label || null,
        plan_description: plan.plan_description || null,
        plan_days: Number(plan.days || 0)
      };
      const { error: snapshotError } = await supabase.from('esim_orders').update(snapshot).eq('id', order.id);
      if (snapshotError) throw snapshotError;
      Object.assign(order, snapshot);
    } catch (e) {
      console.warn('[esim] carrier column optional:', e?.message || e);
    }

    const emailStatus = await sendOrderEmails({
      ...order,
      state_selection: requestedState,
      full_name: (await supabase.from('profiles').select('full_name').eq('id', user.id).maybeSingle()).data?.full_name || ''
    }).catch((error) => {
      console.error('[esim email] Order ' + order.order_ref + ':', error?.message || error);
      return { customer: false, admin: false };
    });

    await notifyUserPush(
      order.user_id,
      'eSIM order received',
      (order.plan_name || 'Your eSIM') + ' is being processed.',
      '/dashboard.html',
      'esim'
    );
    return res.status(200).json({
      // push below after order loaded
      success: true,
      message: orderData.created ? 'eSIM order placed successfully.' : 'Your eSIM order is confirmed.',
      order: {
        order_ref: order.order_ref,
        plan_name: order.plan_name,
        amount_ngn: Number(order.amount_ngn),
        status: order.status,
        created_at: order.created_at
      },
      wallet: {
        balance_ngn: Number(profile?.balance || 0),
        balance_usd: Number(profile?.balance_usd || 0),
        ngn_debited: Number(order.wallet_ngn_debited || 0),
        usd_debited: Number(order.wallet_usd_debited || 0)
      },
      email_status: emailStatus
    });
  } catch (error) {
    console.error('[esim checkout] Unexpected error:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Something went wrong while placing your eSIM order. Please contact support before trying again.' });
  }
}
