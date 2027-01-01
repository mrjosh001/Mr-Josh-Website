import { createClient } from '@supabase/supabase-js';
import { applyMarkup } from '../lib/pricing.js';
import { rateLimit, applyRateLimitHeaders } from '../lib/rateLimit.js';
import { rejectClientSuppliedSecrets, applyApiCors, handleOptions, setNoStore } from '../lib/secure.js';
import { sendError } from '../lib/errors.js';
import { deleteUserStorageObjects } from '../lib/delete-user-storage.js';
import { sendPushToUser, sendPushToAdmins } from '../lib/push.js';
import { sendEmailWithFallback } from '../lib/email-provider.js';

/**
 * POST /api/admin
 * Single consolidated admin endpoint. Folds together what used to be 5
 * separate files (admin-ban-user, admin-delete-user, admin-inventory,
 * admin-product, admin-update-user) — Vercel's Hobby plan caps a
 * deployment at 12 serverless functions, and each api/*.js file counts as
 * one, so 19 files across the whole api/ folder was over budget. This file
 * does exactly what those 5 did, unchanged, just routed by a `resource`
 * field instead of by filename.
 *
 * Body shape: { resource: 'user' | 'product' | 'inventory' | 'secrets_status' | ..., action: '...', ...fields }
 *
 *   resource: 'user'
 *     action: 'ban'     — { user_id, banned }
 *     action: 'delete'  — { user_id }
 *     action: 'update'  — { user_id, full_name, username, email, phone_number, balance, balance_usd, is_admin }
 *
 *   resource: 'product'
 *     action: 'update' | 'insert' | 'delete' — same fields as the old admin-product.js
 *
 *   resource: 'inventory'
 *     action: 'bulk_upload' | 'stock_count' — same fields as the old admin-inventory.js
 *
 *   resource: 'sms'
 *     action: 'update' — { id, price, is_available } — GrizzlySMS number_services
 *     pricing only. Supplier fields (country/service/supplier_price/stock)
 *     are read-only here and only ever change via /api/grizzly-sync.
 *     action: 'bulk_reprice' — { mode: 'unpriced_only' | 'all' } — applies
 *     the standard markup (lib/pricing.js) across many rows at once instead
 *     of editing them one at a time in the table.
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

/** 3% lifetime referral on deposits — shared logic (kept here so no extra serverless file) */
async function payReferralCommission(refereeUserId, depositAmountNgn, depositReference) {
  const COMMISSION_RATE = 0.03;
  const amount = Number(depositAmountNgn) || 0;
  if (amount < 1 || !refereeUserId) return { paid: false, reason: 'skip' };

  const { data: referee } = await supabase
    .from('profiles')
    .select('id, referred_by, customer_id')
    .eq('id', refereeUserId)
    .maybeSingle();
  if (!referee?.referred_by) return { paid: false, reason: 'no_referrer' };

  const commission = Math.floor(amount * COMMISSION_RATE * 100) / 100;
  if (commission < 0.01) return { paid: false, reason: 'too_small' };

  if (depositReference) {
    const { data: existing } = await supabase
      .from('referral_earnings')
      .select('id')
      .eq('deposit_reference', String(depositReference))
      .maybeSingle();
    if (existing) return { paid: false, reason: 'already_paid' };
  }

  const referrerId = referee.referred_by;
  const { data: refProf } = await supabase
    .from('profiles')
    .select('id, balance, customer_id')
    .eq('id', referrerId)
    .maybeSingle();
  if (!refProf) return { paid: false, reason: 'referrer_missing' };

  const nextBal = (Number(refProf.balance) || 0) + commission;
  const { error: balErr } = await supabase
    .from('profiles')
    .update({ balance: nextBal })
    .eq('id', referrerId);
  if (balErr) {
    console.error('[referral] balance update', balErr.message);
    return { paid: false, reason: balErr.message };
  }

  try {
    await supabase.from('referral_earnings').insert({
      referrer_id: referrerId,
      referee_id: refereeUserId,
      deposit_reference: depositReference ? String(depositReference) : null,
      deposit_amount_ngn: amount,
      commission_ngn: commission
    });
  } catch (e) {
    console.warn('[referral] earnings insert', e?.message || e);
  }

  // Must appear under Deposit in user transaction history
  try {
    await supabase.from('transactions').insert({
      user_id: referrerId,
      customer_id: refProf.customer_id || null,
      type: 'deposit',
      category: 'deposit',
      title: 'Referral bonus',
      subtitle: `3% of friend's deposit · ₦${amount.toLocaleString()}`,
      amount: '₦' + commission.toLocaleString(),
      amount_ngn: commission,
      status: 'completed',
      channel: 'Referral',
      payment_provider: 'Referral',
      created_at: new Date().toISOString()
    });
  } catch (e) {
    console.warn('[referral] tx insert', e?.message || e);
  }

  return { paid: true, commission, referrer_id: referrerId, new_balance: nextBal };
}


const PERMANENT_BAN_DURATION = '876000h';

function truthyFlag(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

async function requireAdmin(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { ok: false, status: 401, message: 'Missing admin session' };

  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return { ok: false, status: 401, message: 'Invalid session' };

  const { data: profile } = await supabase
    .from('profiles')
    .select('is_admin, is_sub_admin, customer_id, full_name, email, username')
    .eq('id', user.id)
    .maybeSingle();

  const isAdmin = profile && truthyFlag(profile.is_admin);
  if (!isAdmin) return { ok: false, status: 403, message: 'Admin privileges required' };

  return { ok: true, adminId: user.id, isAdmin: true, isSubAdmin: false, profile, email: (profile && profile.email) || user.email || '' };
}

/** Main admin OR sub-admin (vendor) */
async function requireStaff(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { ok: false, status: 401, message: 'Missing session' };

  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return { ok: false, status: 401, message: 'Invalid session' };

  const { data: profile } = await supabase
    .from('profiles')
    .select('is_admin, is_sub_admin, customer_id, full_name, email, username')
    .eq('id', user.id)
    .maybeSingle();

  const isAdmin = profile && truthyFlag(profile.is_admin);
  const isSubAdmin = profile && truthyFlag(profile.is_sub_admin);
  if (!isAdmin && !isSubAdmin) {
    return { ok: false, status: 403, message: 'Staff privileges required' };
  }

  return {
    ok: true,
    adminId: user.id,
    userId: user.id,
    isAdmin,
    isSubAdmin,
    profile
  };
}

// ---------- resource: sub_admin (main admin only) ----------

async function subAdminAssign(body) {
  const email = (body.email || '').toString().trim().toLowerCase();
  const customerId = (body.customer_id || body.customerId || '').toString().trim();
  if (!email && !customerId) {
    return { status: 400, body: { success: false, message: 'Provide email or customer_id' } };
  }

  let q = supabase.from('profiles').select('id, email, customer_id, full_name, username, is_admin, is_sub_admin');
  if (customerId) q = q.eq('customer_id', customerId);
  else q = q.ilike('email', email);

  const { data: row, error } = await q.maybeSingle();
  if (error) return { status: 500, body: { success: false, message: error.message } };
  if (!row) return { status: 404, body: { success: false, message: 'User not found' } };
  if (truthyFlag(row.is_admin)) {
    return { status: 400, body: { success: false, message: 'Cannot convert a main admin into sub-admin' } };
  }

  const { error: upErr } = await supabase
    .from('profiles')
    .update({ is_sub_admin: true })
    .eq('id', row.id);
  if (upErr) {
    // column missing
    if (/is_sub_admin|column/i.test(upErr.message || '')) {
      return {
        status: 500,
        body: {
          success: false,
          message: 'Run sql/sub_admin.sql in Supabase first (is_sub_admin column missing)'
        }
      };
    }
    return { status: 500, body: { success: false, message: upErr.message } };
  }

  return {
    status: 200,
    body: {
      success: true,
      message: 'Sub-admin assigned',
      data: { id: row.id, email: row.email, customer_id: row.customer_id, full_name: row.full_name }
    }
  };
}

async function subAdminRevoke(body) {
  const userId = body.user_id || body.id;
  const email = (body.email || '').toString().trim().toLowerCase();
  const customerId = (body.customer_id || '').toString().trim();
  if (!userId && !email && !customerId) {
    return { status: 400, body: { success: false, message: 'Provide user_id, email, or customer_id' } };
  }

  let q = supabase.from('profiles').update({ is_sub_admin: false });
  if (userId) q = q.eq('id', userId);
  else if (customerId) q = q.eq('customer_id', customerId);
  else q = q.ilike('email', email);

  const { error } = await q;
  if (error) return { status: 500, body: { success: false, message: error.message } };
  return { status: 200, body: { success: true, message: 'Sub-admin access revoked' } };
}

async function subAdminList() {
  // profiles may not have created_at — select only columns that exist on this project
  const { data, error } = await supabase
    .from('profiles')
    .select('id, email, customer_id, full_name, username, is_sub_admin')
    .eq('is_sub_admin', true);
  if (error) return { status: 500, body: { success: false, message: error.message } };
  const rows = data || [];
  rows.sort((a, b) => String(a.email || '').localeCompare(String(b.email || '')));
  return { status: 200, body: { success: true, data: rows } };
}

// ---------- resource: vendor (sub-admin portal) ----------

async function vendorProductsList(staff) {
  const ownerId = staff.userId;
  let q = supabase
    .from('products')
    .select('id, product_key, name, description, display_description, price, supplier_price, stock_quantity, is_available, category, source, fulfillment_mode, owner_id, updated_at')
    // Keep customer-visible products at the top; hidden/unavailable rows remain below.
    .order('is_available', { ascending: false })
    .order('updated_at', { ascending: false })
    .limit(500);
  if (!staff.isAdmin) q = q.eq('owner_id', ownerId);
  else q = q.not('owner_id', 'is', null); // main admin: all vendor-owned
  const { data, error } = await q;
  if (error) {
    if (/owner_id|column/i.test(error.message || '')) {
      return { status: 500, body: { success: false, message: 'Run sql/sub_admin.sql (owner_id on products)' } };
    }
    return { status: 500, body: { success: false, message: error.message } };
  }
  return { status: 200, body: { success: true, data: data || [] } };
}



async function assertVendorOwnsProduct(staff, productKey) {
  const { data: product, error } = await supabase
    .from('products')
    .select('id, product_key, name, owner_id, source, is_shared, fulfillment_mode')
    .eq('product_key', productKey)
    .maybeSingle();
  if (error || !product) {
    return { ok: false, status: 404, message: 'Product not found' };
  }
  if (!staff.isAdmin && product.owner_id !== staff.userId) {
    return { ok: false, status: 403, message: 'You can only manage inventory for your own products' };
  }
  return { ok: true, product };
}

async function vendorInventory(body, staff) {
  const action = body.inventory_action || body.action_detail || body.inv_action;
  const product_key = String(body.product_key || '').trim();
  if (!product_key) {
    return { status: 400, body: { success: false, message: 'product_key is required' } };
  }

  const owned = await assertVendorOwnsProduct(staff, product_key);
  if (!owned.ok) return { status: owned.status, body: { success: false, message: owned.message } };
  const product = owned.product;

  // stock counts
  if (action === 'stock_count' || action === 'status') {
    const { count: available } = await supabase
      .from('product_inventory')
      .select('id', { count: 'exact', head: true })
      .eq('product_key', product_key)
      .eq('status', 'available');
    const { count: sold } = await supabase
      .from('product_inventory')
      .select('id', { count: 'exact', head: true })
      .eq('product_key', product_key)
      .eq('status', 'sold');
    await supabase
      .from('products')
      .update({
        stock_quantity: available || 0,
        is_available: String(product.fulfillment_mode || 'stock') === 'admin' ? true : (available || 0) > 0,
        is_shared: false,
        source: 'manual',
        updated_at: new Date().toISOString()
      })
      .eq('product_key', product_key);
    return {
      status: 200,
      body: {
        success: true,
        data: {
          product_key,
          product_name: product.name,
          available: available || 0,
          sold: sold || 0
        }
      }
    };
  }

  if (action === 'bulk_upload') {
    const text = String(body.text || '');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) {
      return { status: 400, body: { success: false, message: 'Paste at least one credential line' } };
    }

    const { data: existingRows } = await supabase
      .from('product_inventory')
      .select('credential')
      .eq('product_key', product_key);
    const existingSet = new Set((existingRows || []).map((r) => r.credential));
    const newLines = lines.filter((l) => !existingSet.has(l));
    const skippedDuplicates = lines.length - newLines.length;

    if (newLines.length) {
      const rows = newLines.map((credential) => ({
        product_key,
        credential,
        status: 'available'
      }));
      const CHUNK = 500;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const { error: insErr } = await supabase
          .from('product_inventory')
          .insert(rows.slice(i, i + CHUNK));
        if (insErr) {
          return {
            status: 500,
            body: { success: false, message: 'Upload failed: ' + insErr.message }
          };
        }
      }
    }

    const { count: available } = await supabase
      .from('product_inventory')
      .select('id', { count: 'exact', head: true })
      .eq('product_key', product_key)
      .eq('status', 'available');

    await supabase
      .from('products')
      .update({
        stock_quantity: available || 0,
        is_available: (available || 0) > 0,
        is_shared: false,
        source: 'manual',
        updated_at: new Date().toISOString()
      })
      .eq('product_key', product_key);

    return {
      status: 200,
      body: {
        success: true,
        data: {
          product_key,
          product_name: product.name,
          inserted: newLines.length,
          skipped_duplicates: skippedDuplicates,
          available_stock: available || 0,
          message: 'Each line is one unique log. Sold lines cannot be sold again.'
        }
      }
    };
  }

  return {
    status: 400,
    body: { success: false, message: 'Unknown inventory action. Use bulk_upload or stock_count.' }
  };
}

async function vendorCategoriesList() {
  // Distinct categories already on the platform (all products)
  const { data, error } = await supabase
    .from('products')
    .select('category')
    .not('category', 'is', null)
    .limit(2000);
  if (error) return { status: 500, body: { success: false, message: error.message } };
  const set = new Set();
  for (const row of data || []) {
    const c = String(row.category || '').trim();
    if (c) set.add(c);
  }
  const list = Array.from(set).sort((a, b) => a.localeCompare(b));
  return { status: 200, body: { success: true, data: list } };
}

async function vendorProductUpsert(body, staff) {
  const fields = body.fields || body;
  const productKey = (fields.product_key || body.product_key || '').toString().trim();
  // New products receive a generated manual_ key when the editor has no existing key.
  // Existing products are resolved by id or product_key below.

  // Load existing if any
  let existing = null;
  if (body.id) {
    const { data } = await supabase.from('products').select('*').eq('id', body.id).maybeSingle();
    existing = data;
  } else if (productKey) {
    const { data } = await supabase.from('products').select('*').eq('product_key', productKey).maybeSingle();
    existing = data;
  }

  if (existing && !staff.isAdmin && existing.owner_id !== staff.userId) {
    return { status: 403, body: { success: false, message: 'You can only edit your own products' } };
  }
  if (existing && String(existing.source || '').toLowerCase() === 'bulkmail' && fields.stock_quantity != null) {
    return { status: 403, body: { success: false, message: 'BulkMail stock is supplier-managed and can only be changed by catalogue sync.' } };
  }

  const payload = {};
  if (fields.name != null) payload.name = String(fields.name).trim();
  if (fields.description != null) payload.description = fields.description;
  if (fields.display_description != null) payload.display_description = fields.display_description;
  if (fields.price != null) payload.price = Number(fields.price) || 0;
  // An explicit admin price on a BulkMail product must survive future supplier catalogue syncs.
  if (fields.price != null && existing && String(existing.source || '').toLowerCase() === 'bulkmail') payload.price_manual = true;
  if (fields.stock_quantity != null) payload.stock_quantity = Number(fields.stock_quantity) || 0;
  if (fields.fulfillment_mode != null) {
    const mode = String(fields.fulfillment_mode).trim().toLowerCase();
    if (!['stock', 'admin'].includes(mode)) return { status: 400, body: { success: false, message: 'Invalid fulfilment method.' } };
    payload.fulfillment_mode = mode;
    if (mode === 'admin' && fields.is_available == null) payload.is_available = true;
  }
  if (fields.is_available != null) { payload.is_available = !!fields.is_available; payload.admin_hidden = !payload.is_available; }
  if (fields.category != null) {
    const cat = String(fields.category).trim();
    if (!staff.isAdmin && cat) {
      const { data: cats } = await supabase.from('products').select('category').not('category', 'is', null).limit(2000);
      const allowed = new Set((cats || []).map((r) => String(r.category || '').trim()).filter(Boolean));
      if (allowed.size && !allowed.has(cat)) {
        return { status: 400, body: { success: false, message: 'Category must be one of the existing site categories' } };
      }
    }
    payload.category = cat;
  }
  if (fields.login_format != null || fields.credential_format != null) {
    // store format hint in display_description prefix if empty description
    const fmt = fields.login_format || fields.credential_format;
    if (fmt && !payload.display_description) payload.display_description = String(fmt);
  }
  payload.updated_at = new Date().toISOString();

  if (!existing) {
    // Create manual product owned by this vendor
    const key = productKey || ('manual_v_' + staff.userId.slice(0, 8) + '_' + Date.now());
    const insertRow = {
      product_key: key,
      name: payload.name || 'Manual product',
      description: payload.description || null,
      display_description: payload.display_description || fields.credential_format || null,
      price: payload.price != null ? payload.price : 1000,
      supplier_price: 0,
      stock_quantity: payload.stock_quantity != null ? payload.stock_quantity : 0,
      fulfillment_mode: payload.fulfillment_mode || 'stock',
      is_available: payload.is_available != null ? payload.is_available : true,
      category: payload.category || 'MANUAL',
      source: 'manual',
      owner_id: staff.userId,
      updated_at: payload.updated_at
    };
    const { data, error } = await supabase.from('products').insert(insertRow).select('*').maybeSingle();
    if (error) {
      if (/owner_id|column/i.test(error.message || '')) {
        return { status: 500, body: { success: false, message: 'Run sql/sub_admin.sql (owner_id on products)' } };
      }
      return { status: 500, body: { success: false, message: error.message } };
    }
    return { status: 200, body: { success: true, data, message: 'Product created' } };
  }

  const { data, error } = await supabase
    .from('products')
    .update(payload)
    .eq('id', existing.id)
    .select('*')
    .maybeSingle();
  if (error) return { status: 500, body: { success: false, message: error.message } };
  return { status: 200, body: { success: true, data, message: 'Product updated' } };
}

async function completeManualFulfillment(body, admin) {
  const orderId = String(body.order_id || '').trim();
  const delivery = String(body.delivery_details || body.login_credentials || '').trim();
  if (!orderId) return { status: 400, body: { success: false, message: 'order_id is required' } };
  if (!delivery) return { status: 400, body: { success: false, message: 'Enter the product delivery details before completing this order.' } };
  if (delivery.length > 20000) return { status: 400, body: { success: false, message: 'Delivery details are too long (maximum 20,000 characters).' } };

  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('id, order_id, user_id, product_code, product_name, amount, quantity, status')
    .eq('order_id', orderId)
    .maybeSingle();
  if (orderError) return { status: 500, body: { success: false, message: 'Could not load order: ' + orderError.message } };
  if (!order) return { status: 404, body: { success: false, message: 'Order not found' } };
  if (String(order.status || '').toLowerCase() !== 'processing') {
    return { status: 409, body: { success: false, message: 'This order is no longer awaiting manual fulfilment.' } };
  }

  const productKey = String(order.product_code || '').trim();
  if (!productKey) return { status: 409, body: { success: false, message: 'This order is not linked to a manual product.' } };
  const { data: product, error: productError } = await supabase
    .from('products')
    .select('product_key, source, fulfillment_mode')
    .eq('product_key', productKey)
    .maybeSingle();
  if (productError) return { status: 500, body: { success: false, message: 'Could not verify product fulfilment mode: ' + productError.message } };
  if (!product || String(product.source || '').toLowerCase() !== 'manual' || String(product.fulfillment_mode || 'stock') !== 'admin') {
    return { status: 403, body: { success: false, message: 'This order is not an admin-fulfilled manual product.' } };
  }

  const now = new Date().toISOString();
  const { data: updated, error: updateError } = await supabase
    .from('orders')
    .update({
      status: 'completed',
      login_credentials: delivery,
      login_credentials_raw: delivery,
      fulfilled_by: admin.adminId,
      fulfilled_at: now
    })
    .eq('id', order.id)
    .eq('status', 'processing')
    .select('id, order_id')
    .maybeSingle();
  if (updateError) return { status: 500, body: { success: false, message: 'Could not complete order: ' + updateError.message } };
  if (!updated) return { status: 409, body: { success: false, message: 'Another admin has already updated this order. Refresh the order list.' } };

  const { data: profile } = await supabase
    .from('profiles')
    .select('email, full_name')
    .eq('id', order.user_id)
    .maybeSingle();
  const customerName = String(profile?.full_name || 'there').trim();
  const safe = (value) => String(value || '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const email = String(profile?.email || '').trim();
  let emailSent = false;
  let emailError = null;
  if (email) {
    try {
      await sendEmailWithFallback({
        from: process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ HUB <onboarding@resend.dev>',
        to: email,
        subject: 'Your MJ HUB order has been successfully delivered',
        html: '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#172033;line-height:1.6"><h2>Your order is ready</h2><p>Hello ' + safe(customerName) + ',</p><p>Your order for <strong>' + safe(order.product_name || 'your product') + '</strong> has been completed successfully.</p><p><strong>Order ID:</strong> ' + safe(order.order_id) + '</p><p>Log in to MJ HUB and open <strong>My Orders</strong> to view your delivery details.</p><p><a href="https://app.mjhub.store/dashboard.html#orders">View My Orders</a></p><p style="color:#667085;font-size:13px">For security, delivery details are available inside your account and are not included in this email.</p><p>MJ HUB Support</p></div>'
      }, { context: 'manual-product-completion' });
      emailSent = true;
    } catch (e) {
      emailError = e?.message || String(e);
      console.error('[manual-fulfilment] completion email failed', { order_id: orderId, error: emailError });
    }
  }

  let pushResult = { sent: 0, failed: 0 };
  try {
    pushResult = await sendPushToUser(supabase, order.user_id, {
      title: 'Your order was successful',
      body: (order.product_name || 'Your product') + ' has been delivered. Open My Orders to view the details.',
      url: '/dashboard.html#orders',
      type: 'purchase',
      tag: 'manual-order-' + orderId
    });
  } catch (e) {
    console.warn('[manual-fulfilment] customer push failed', e?.message || e);
  }

  return {
    status: 200,
    body: {
      success: true,
      message: 'Order completed and customer account updated.',
      data: { order_id: orderId, status: 'completed', email_sent: emailSent, email_error: emailError, push_sent: Number(pushResult?.sent || 0) }
    }
  };
}

async function vendorProductDelete(body, staff) {
  const id = body.id;
  const productKey = body.product_key;
  if (!id && !productKey) {
    return { status: 400, body: { success: false, message: 'id or product_key required' } };
  }
  let q = supabase.from('products').select('id, owner_id, product_key');
  if (id) q = q.eq('id', id);
  else q = q.eq('product_key', productKey);
  const { data: row, error } = await q.maybeSingle();
  if (error || !row) return { status: 404, body: { success: false, message: 'Product not found' } };
  if (!staff.isAdmin && row.owner_id !== staff.userId) {
    return { status: 403, body: { success: false, message: 'You can only delete your own products' } };
  }
  const { error: delErr } = await supabase.from('products').delete().eq('id', row.id);
  if (delErr) return { status: 500, body: { success: false, message: delErr.message } };
  return { status: 200, body: { success: true, message: 'Product deleted' } };
}

async function vendorStats(staff) {
  const ownerId = staff.isAdmin && staff.bodyOwnerId ? staff.bodyOwnerId : staff.userId;
  const { data: products, error: pErr } = await supabase
    .from('products')
    .select('id, product_key, name, price')
    .eq('owner_id', ownerId);
  if (pErr) {
    if (/owner_id|column/i.test(pErr.message || '')) {
      return { status: 500, body: { success: false, message: 'Run sql/sub_admin.sql first' } };
    }
    return { status: 500, body: { success: false, message: pErr.message } };
  }
  const ids = (products || []).map((p) => p.id).filter(Boolean);
  const keys = (products || []).map((p) => p.product_key).filter(Boolean);
  if (!ids.length && !keys.length) {
    return {
      status: 200,
      body: {
        success: true,
        data: { products: 0, orders: 0, revenue_ngn: 0, recent_orders: [] }
      }
    };
  }

  let orders = [];
  // Match by product_id or product_code
  const { data: byId } = await supabase
    .from('orders')
    .select('id, order_id, product_id, product_code, product_name, quantity, amount, status, created_at, login_credentials')
    .in('product_id', ids.length ? ids : ['00000000-0000-0000-0000-000000000000'])
    .eq('status', 'completed')
    .order('created_at', { ascending: false })
    .limit(200);
  const { data: byKey } = keys.length
    ? await supabase
        .from('orders')
        .select('id, order_id, product_id, product_code, product_name, quantity, amount, status, created_at, login_credentials')
        .in('product_code', keys)
        .eq('status', 'completed')
        .order('created_at', { ascending: false })
        .limit(200)
    : { data: [] };

  const map = new Map();
  for (const o of [...(byId || []), ...(byKey || [])]) {
    map.set(o.id || o.order_id, o);
  }
  orders = Array.from(map.values());
  const revenue = orders.reduce((s, o) => s + (Number(o.amount) || 0), 0);
  const units = orders.reduce((s, o) => s + (Number(o.quantity) || 1), 0);

  return {
    status: 200,
    body: {
      success: true,
      data: {
        products: (products || []).length,
        orders: orders.length,
        units_sold: units,
        revenue_ngn: revenue,
        recent_orders: orders.slice(0, 50).map((o) => ({
          order_id: o.order_id,
          product_name: o.product_name,
          quantity: o.quantity,
          amount: o.amount,
          status: o.status,
          created_at: o.created_at
          // credentials intentionally omitted from list (privacy)
        }))
      }
    }
  };
}



// ---------- resource: user ----------

async function userBan(body, adminId) {
  const { user_id, banned } = body;
  if (!user_id) return { status: 400, body: { success: false, message: 'user_id is required' } };
  if (typeof banned !== 'boolean') return { status: 400, body: { success: false, message: 'banned (true/false) is required' } };
  if (user_id === adminId) return { status: 400, body: { success: false, message: 'You cannot ban your own account.' } };

  const { error: banError } = await supabase.auth.admin.updateUserById(user_id, {
    ban_duration: banned ? PERMANENT_BAN_DURATION : 'none'
  });
  if (banError) return { status: 500, body: { success: false, message: 'Ban update failed: ' + banError.message } };

  const { error: profileError } = await supabase.from('profiles').update({ is_banned: banned }).eq('id', user_id);
  if (profileError) {
    return {
      status: 200,
      body: { success: true, warning: `User ${banned ? 'banned' : 'unbanned'} successfully, but the profile flag failed to update: ${profileError.message}. (Does profiles.is_banned exist?)` }
    };
  }
  return { status: 200, body: { success: true } };
}

async function userDelete(body, adminId) {
  const { user_id } = body;
  if (!user_id) return { status: 400, body: { success: false, message: 'user_id is required' } };
  if (user_id === adminId) return { status: 400, body: { success: false, message: 'You cannot delete your own account.' } };

  // Remove user-owned Storage files through the Storage API before Auth
  // deletion. Supabase Auth rejects deletion while the user owns any objects.
  let storageCleanup;
  try {
    storageCleanup = await deleteUserStorageObjects(supabase, user_id);
  } catch (error) {
    console.error('admin userDelete: Storage cleanup failed', error);
    return { status: 500, body: { success: false, message: 'Account was not deleted because Storage cleanup failed: ' + error.message } };
  }

  // Remove referral relationships that would otherwise retain this account.
  const { error: unlinkErr } = await supabase.from('profiles').update({ referred_by: null }).eq('referred_by', user_id);
  if (unlinkErr) {
    return { status: 500, body: { success: false, message: 'Could not unlink referral records: ' + unlinkErr.message } };
  }

  const { error: earningsErr } = await supabase.from('referral_earnings').delete().or(`referrer_id.eq.${user_id},referee_id.eq.${user_id}`);
  if (earningsErr) {
    return { status: 500, body: { success: false, message: 'Could not remove referral records: ' + earningsErr.message } };
  }

  // Delete Auth first so we never report success while login credentials remain.
  const { error: authDeleteError } = await supabase.auth.admin.deleteUser(user_id);
  if (authDeleteError) {
    return { status: 500, body: { success: false, message: 'Supabase could not delete the login account: ' + authDeleteError.message } };
  }

  const { error: profileError } = await supabase.from('profiles').delete().eq('id', user_id);
  if (profileError) {
    console.error('admin userDelete: Auth account deleted but profile cleanup failed', profileError);
    return { status: 500, body: { success: false, auth_deleted: true, message: 'Login account was deleted, but profile cleanup failed: ' + profileError.message } };
  }

  return { status: 200, body: { success: true, storage_objects_removed: storageCleanup.removed } };
}

async function userUpdate(body) {
  // balance changes only allowed here (admin JWT already verified).
  // Negative balances ARE allowed — this is a legitimate state used for
  // corrections (e.g. reversing a duplicate charge until the customer's
  // next deposit nets it out), not just a bug guard. It used to be
  // blocked here entirely, which meant the only way to apply a
  // correction like that was direct SQL with the profile-protection
  // triggers manually disabled — this makes that a normal, audited
  // admin-panel action instead.
  if (body.balance != null) {
    const b = Number(body.balance);
    if (!Number.isFinite(b) || b > 50_000_000) {
      return { status: 400, body: { success: false, message: 'Invalid balance value' } };
    }
  }
  if (body.balance_usd != null) {
    const b = Number(body.balance_usd);
    if (!Number.isFinite(b) || b > 1_000_000) {
      return { status: 400, body: { success: false, message: 'Invalid USD balance' } };
    }
  }

  const { user_id, full_name, username, email, phone_number, balance, balance_usd, is_admin } = body;
  if (!user_id) return { status: 400, body: { success: false, message: 'user_id is required' } };
  if (balance == null || isNaN(Number(balance))) {
    return { status: 400, body: { success: false, message: 'A valid balance is required' } };
  }

  const { data: existing, error: fetchErr } = await supabase
    .from('profiles')
    .select('balance, customer_id, email, full_name, username, phone_number, is_admin')
    .eq('id', user_id)
    .single();
  if (fetchErr || !existing) return { status: 404, body: { success: false, message: 'Customer not found' } };

  const prevBalance = Number(existing.balance || 0);
  const newBalance = Number(balance);
  const amountAdded = newBalance - prevBalance;

  const nextEmail = String(email || '').trim().toLowerCase();
  if (nextEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
    return { status: 400, body: { success: false, message: 'Enter a valid customer email address' } };
  }
  const payload = {
    full_name: full_name ?? null,
    username: username ?? null,
    email: nextEmail || null,
    phone_number: phone_number || null,
    balance: newBalance,
    is_admin: !!is_admin
  };
  if (balance_usd !== undefined && balance_usd !== null && !isNaN(Number(balance_usd))) {
    payload.balance_usd = Number(balance_usd);
  }

  // Only the main-admin endpoint reaches this function. Keep Supabase Auth
  // email and the public profile email in sync when customer care corrects it.
  const { data: authUserResult, error: authFetchError } = await supabase.auth.admin.getUserById(user_id);
  if (authFetchError || !authUserResult?.user) {
    return { status: 500, body: { success: false, message: 'Could not verify the customer login account: ' + (authFetchError?.message || 'User not found') } };
  }
  const authEmail = String(authUserResult.user.email || '').trim().toLowerCase();
  const emailChanged = !!nextEmail && nextEmail !== authEmail;
  const requestedName = String(full_name ?? '').trim();
  const requestedUsername = String(username ?? '').trim();
  const previousMetadata = authUserResult.user.user_metadata || {};
  const currentAuthName = String(previousMetadata.full_name || '').trim();
  const currentAuthUsername = String(previousMetadata.username || '').trim();
  const authIdentityChanged = emailChanged ||
    requestedName !== currentAuthName ||
    requestedUsername !== currentAuthUsername;

  if (authIdentityChanged) {
    const authPatch = {
      user_metadata: {
        ...previousMetadata,
        full_name: requestedName,
        username: requestedUsername
      }
    };
    if (emailChanged) {
      authPatch.email = nextEmail;
      authPatch.email_confirm = true;
    }
    const { error: authIdentityError } = await supabase.auth.admin.updateUserById(user_id, authPatch);
    if (authIdentityError) {
      return { status: 409, body: { success: false, message: 'Customer identity could not be synchronized to Supabase Auth: ' + authIdentityError.message } };
    }
  }

  const { error: updateErr } = await supabase.from('profiles').update(payload).eq('id', user_id);
  if (updateErr) {
    if (authIdentityChanged) {
      const rollbackPatch = { user_metadata: previousMetadata };
      if (emailChanged) { rollbackPatch.email = authEmail; rollbackPatch.email_confirm = true; }
      const { error: rollbackError } = await supabase.auth.admin.updateUserById(user_id, rollbackPatch);
      if (rollbackError) console.error('[admin userUpdate] Auth identity rollback failed', rollbackError);
    }
    return { status: 500, body: { success: false, message: 'Profile update failed: ' + updateErr.message } };
  }

  let depositRecorded = false;
  if (amountAdded > 0) {
    const { error: txErr } = await supabase.from('transactions').insert({
      user_id,
      customer_id: existing.customer_id || null,
      type: 'deposit',
      category: 'deposit',
      title: 'Manual Deposit',
      subtitle: 'Funded by admin',
      amount: '₦' + amountAdded.toLocaleString(),
      amount_ngn: amountAdded,
      status: 'Success',
      channel: 'Manual Deposit',
      payment_provider: 'Admin'
    });
    if (txErr) {
      return {
        status: 200,
        body: { success: true, warning: `Balance updated, but the deposit record failed to save: ${txErr.message}`, data: { amount_added: amountAdded, deposit_recorded: false } }
      };
    }
    depositRecorded = true;
    // Lifetime 3% to referrer when admin manually funds a referred user
    try {
      const refKey = 'manual_' + user_id + '_' + Date.now();
      const r = await payReferralCommission(user_id, amountAdded, refKey);
      if (r?.paid) console.log('[referral] manual deposit commission', r.commission);
    } catch (e) {
      console.warn('[referral] manual deposit', e?.message || e);
    }
  } else if (amountAdded < 0) {
    // Admin balance corrections (deductions) update the wallet only —
    // do NOT write a "Balance correction / Manual Adjustment" row into
    // the customer's transaction history.
    depositRecorded = false;
  }

  return { status: 200, body: { success: true, data: { amount_added: amountAdded, deposit_recorded: depositRecorded } } };
}

// ---------- resource: sms (number_services / GrizzlySMS) ----------
// Deliberately narrow: this is the ONLY write path for number_services
// besides grizzly-sync.js. It only ever touches `price` and `is_available`
// — the two fields the admin controls. Every other column (country_name,
// service_name, supplier_price, available_quantity, providers_raw) is
// supplier-owned and only changes via a sync, never through this endpoint,
// so an admin's pricing decision can never be silently overwritten and a
// sync can never accidentally touch pricing.
async function smsUpdate(body) {
  const { id, price, is_available } = body;
  if (!id) return { status: 400, body: { success: false, message: 'id is required' } };
  if (price == null || isNaN(Number(price)) || Number(price) < 0) {
    return { status: 400, body: { success: false, message: 'A valid selling price is required' } };
  }

  // Editing a price by hand here means "keep this exact price" — tag it so
  // Reprice All (and the daily sync) never overwrites it again.
  const payload = { price: Number(price), price_source: 'manual' };
  if (is_available !== undefined) payload.is_available = !!is_available;

  const { data, error } = await supabase.from('number_services').update(payload).eq('id', id).select().maybeSingle();
  if (error) return { status: 500, body: { success: false, message: 'Update failed: ' + error.message } };
  if (!data) return { status: 404, body: { success: false, message: 'SMS number listing not found' } };

  return { status: 200, body: { success: true, data } };
}

/**
 * Per-provider price override within a pooled SMS number listing.
 * number_services.pool_price_overrides is a jsonb map of { [provider_id]: price }.
 * Passing price as null/''/undefined clears that provider's override, which
 * makes it fall back to the listing's normal auto/manual price again — this
 * mirrors how smsUpdate's own price_source:'manual' tagging works, just
 * scoped to one provider inside a pool instead of the whole listing.
 */
async function smsUpdatePoolPrice(body) {
  const { id, provider_id, price } = body;
  if (!id) return { status: 400, body: { success: false, message: 'id is required' } };
  const providerId = provider_id != null ? String(provider_id).trim() : '';
  if (!providerId) return { status: 400, body: { success: false, message: 'provider_id is required' } };
  const priceNum = Number(price);
  const clearing = price === null || price === '' || price === undefined;
  if (!clearing && (!Number.isFinite(priceNum) || priceNum < 0)) {
    return { status: 400, body: { success: false, message: 'A valid price is required (or omit/blank it to clear the override and go back to the auto price)' } };
  }
  const { data: row, error: fetchErr } = await supabase
    .from('number_services')
    .select('pool_price_overrides')
    .eq('id', id)
    .single();
  if (fetchErr || !row) return { status: 404, body: { success: false, message: 'SMS number listing not found' } };
  const overrides = { ...(row.pool_price_overrides && typeof row.pool_price_overrides === 'object' ? row.pool_price_overrides : {}) };
  if (clearing) {
    delete overrides[providerId];
  } else {
    overrides[providerId] = priceNum;
  }
  const { data, error } = await supabase
    .from('number_services')
    .update({ pool_price_overrides: overrides })
    .eq('id', id)
    .select('id, pool_price_overrides')
    .maybeSingle();
  if (error) return { status: 500, body: { success: false, message: 'Update failed: ' + error.message } };
  return { status: 200, body: { success: true, data } };
}

/**
 * Bulk-apply the standard markup to number_services rows in one pass —
 * for when there are too many country/service combos to reprice by hand.
 *
 * Both modes now behave the same way the daily sync already does: a price
 * set by hand via smsUpdate (price_source = 'manual') is never touched,
 * no matter which mode is used.
 *
 * mode: 'unpriced_only' (default) — only rows with price 0 or null.
 * mode: 'all' — reprices every system-priced row (price_source = 'system'),
 *       i.e. every row that hasn't been manually overridden. Use this to
 *       reroll margins across the board without disturbing manual edits.
 */
async function smsBulkReprice(body) {
  const mode = body.mode === 'all' ? 'all' : 'unpriced_only';
  const usdToNgn = 1450;

  // Manual overrides are off-limits in every mode — this is what makes
  // bulk reprice behave like the daily sync, which already never touches
  // customer selling price on existing rows.
  let query = supabase.from('number_services').select('id, supplier_price, price').neq('price_source', 'manual');
  if (mode === 'unpriced_only') query = query.or('price.is.null,price.eq.0');

  const { data: rows, error } = await query;
  if (error) return { status: 500, body: { success: false, message: 'Fetch failed: ' + error.message } };
  if (!rows || !rows.length) {
    return {
      status: 200,
      body: { success: true, updated: 0, total: 0, message: mode === 'unpriced_only' ? 'Nothing to do — every row already has a price.' : 'No system-priced listings to reprice (everything left is manually priced).' }
    };
  }

  const CONCURRENCY = 20;
  let updated = 0;
  const errors = [];
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const batch = rows.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (row) => {
      const newPrice = applyMarkup(Number(row.supplier_price || 0), usdToNgn);
      const { error: updErr } = await supabase.from('number_services').update({ price: newPrice, price_source: 'system' }).eq('id', row.id);
      if (updErr) errors.push(`${row.id}: ${updErr.message}`);
      else updated += 1;
    }));
  }

  return { status: 200, body: { success: true, updated, total: rows.length, errors: errors.slice(0, 10) } };
}

// ---------- resource: product ----------

async function productUpdate(body) {
  const { id, product_key, ...fields } = body;
  if (!id && !product_key) return { status: 400, body: { success: false, message: 'id or product_key required' } };

  // BulkMail stock is supplier-owned. Admin product edits may change price,
  // description and visibility, but only the BulkMail sync may change stock.
  let currentProductQuery = supabase.from('products').select('id, product_key, source, stock_quantity, fulfillment_mode');
  if (id) currentProductQuery = currentProductQuery.eq('id', id);
  else currentProductQuery = currentProductQuery.eq('product_key', product_key);
  const { data: currentProduct, error: currentProductError } = await currentProductQuery.maybeSingle();
  if (currentProductError) return { status: 400, body: { success: false, message: currentProductError.message } };
  if (currentProduct && String(currentProduct.source || '').toLowerCase() === 'bulkmail' && fields.stock_quantity !== undefined) {
    return { status: 403, body: { success: false, message: 'BulkMail stock is supplier-managed and can only be changed by catalogue sync.' } };
  }

  const payload = {};
  if (fields.name !== undefined) payload.name = fields.name;
  if (fields.category !== undefined) payload.category = String(fields.category).trim();
  if (fields.description !== undefined) payload.description = fields.description;
  if (fields.display_description !== undefined) payload.display_description = fields.display_description;
  if (fields.price !== undefined) payload.price = Number(fields.price);
  if (fields.fulfillment_mode !== undefined) {
    const mode = String(fields.fulfillment_mode).trim().toLowerCase();
    if (!['stock', 'admin'].includes(mode)) return { status: 400, body: { success: false, message: 'Invalid fulfilment method.' } };
    payload.fulfillment_mode = mode;
    if (mode === 'admin') {
      payload.source = 'manual';
      payload.is_available = fields.is_available === undefined ? true : !!fields.is_available;
      // Manual fulfilment products can still have a finite available-unit count.
      // Preserve the existing count unless the admin explicitly edits it.
      if (fields.stock_quantity !== undefined) {
        const stock = Number(fields.stock_quantity);
        if (!Number.isInteger(stock) || stock < 0) return { status: 400, body: { success: false, message: 'Stock quantity must be a non-negative whole number.' } };
        payload.stock_quantity = stock;
      }
      payload.is_shared = false;
      payload.shared_credential = null;
    }
  }

  if (fields.stock_quantity !== undefined) {
    const stock = Number(fields.stock_quantity);
    if (!Number.isInteger(stock) || stock < 0) return { status: 400, body: { success: false, message: 'Stock quantity must be a non-negative whole number.' } };
    payload.stock_quantity = stock;
  }
  // Admin visibility is an explicit override for supplier-managed products.
  // Sujan sync respects admin_hidden, so update both flags atomically or an
  // admin "Enable" action can leave the product permanently hidden.
  if (fields.is_available !== undefined) {
    payload.is_available = !!fields.is_available;
    payload.admin_hidden = !payload.is_available;
  }
  if (fields.is_shared !== undefined) payload.is_shared = !!fields.is_shared;
  if (fields.shared_credential !== undefined) payload.shared_credential = fields.shared_credential || null;
  // Preserve BulkMail supplier stock even when other product fields are edited.
  // Non-BulkMail shared products retain their existing unlimited-stock behavior.
  if (payload.is_shared && String(currentProduct?.source || '').toLowerCase() !== 'bulkmail') {
    if (payload.is_available !== false) payload.stock_quantity = 99999;
  }
  payload.updated_at = new Date().toISOString();

  let error = null, data = null;
  if (id) {
    const result = await supabase.from('products').update(payload).eq('id', id).select().maybeSingle();
    error = result.error; data = result.data;
  }
  if ((!data || error) && product_key) {
    const result = await supabase.from('products').update(payload).eq('product_key', product_key).select().maybeSingle();
    error = result.error; data = result.data;
  }
  if ((!data || error) && id) {
    const result = await supabase.from('products').update(payload).eq('product_key', id).select().maybeSingle();
    error = result.error; data = result.data;
  }

  if (error) return { status: 400, body: { success: false, message: error.message } };
  return { status: 200, body: { success: true, data } };
}

async function productInsert(body) {
  const fields = body;
  const productKey = fields.product_key || `manual_${Date.now()}`;
  const payload = {
    name: fields.name,
    category: fields.category ? String(fields.category).trim() : 'OTHER',
    description: fields.description || null,
    display_description: fields.display_description || fields.description || null,
    price: Number(fields.price) || 0,
    supplier_price: Number(fields.supplier_price) || 0,
    stock_quantity: (fields.is_shared && fields.fulfillment_mode !== 'admin' && fields.is_available !== false) ? 99999 : Math.max(0, Math.floor(Number(fields.stock_quantity) || 0)),
    is_available: fields.is_available !== false,
    is_shared: !!fields.is_shared,
    shared_credential: fields.shared_credential || null,
    product_key: productKey,
    fulfillment_mode: fields.fulfillment_mode === 'admin' ? 'admin' : 'stock',
    source: (fields.fulfillment_mode === 'admin' || String(productKey).startsWith('manual_')) ? 'manual' : (fields.source || null),
    updated_at: new Date().toISOString()
  };

  const { data, error } = await supabase.from('products').insert([payload]).select().maybeSingle();
  if (error) return { status: 400, body: { success: false, message: error.message } };
  return { status: 200, body: { success: true, data } };
}

async function productDelete(body) {
  const { id, product_key } = body;
  if (!id && !product_key) return { status: 400, body: { success: false, message: 'id or product_key required' } };

  let resolvedKey = product_key || null;
  if (!resolvedKey && id) {
    const { data: lookup } = await supabase.from('products').select('product_key').eq('id', id).maybeSingle();
    resolvedKey = lookup?.product_key || null;
  }

  if (resolvedKey) {
    await supabase.from('product_inventory').delete().eq('product_key', resolvedKey).eq('status', 'available');
  }

  let query = supabase.from('products').delete();
  query = id ? query.eq('id', id) : query.eq('product_key', product_key);
  const { error, count } = await query.select();

  if (error) {
    const isFkError = /foreign key|violates|constraint/i.test(error.message || '');
    return {
      status: 400,
      body: {
        success: false,
        message: isFkError
          ? 'This product has past orders attached to it, so it can\'t be deleted (that would break customer order history). Set it to "Hidden" instead to stop selling it.'
          : error.message
      }
    };
  }
  return { status: 200, body: { success: true, deleted: Array.isArray(count) ? count.length : 1 } };
}

// ---------- resource: inventory ----------

async function inventorySyncStockCount(productKey) {
  const { count } = await supabase
    .from('product_inventory')
    .select('id', { count: 'exact', head: true })
    .eq('product_key', productKey)
    .eq('status', 'available');

  const available = count || 0;

  // Never auto-unhide products. Admin "Hidden" must stick.
  // Shared listings keep infinite stock display; unique inventory only updates quantity.
  const { data: prod } = await supabase
    .from('products')
    .select('is_shared, is_available')
    .eq('product_key', productKey)
    .maybeSingle();

  if (prod?.is_shared) {
    await supabase.from('products').update({
      stock_quantity: 99999,
      updated_at: new Date().toISOString()
    }).eq('product_key', productKey);
    return available;
  }

  const upd = {
    stock_quantity: available,
    updated_at: new Date().toISOString()
  };
  // Only auto-hide when stock hits 0. Do not force is_available true when stock > 0.
  if (available === 0) upd.is_available = false;
  await supabase.from('products').update(upd).eq('product_key', productKey);
  return available;
}

async function inventoryHandle(body) {
  const { action, product_key } = body;
  if (!product_key) return { status: 400, body: { success: false, message: 'product_key is required' } };

  const { data: product, error: prodErr } = await supabase
    .from('products')
    .select('id, product_key, name, is_shared, shared_inventory_ids')
    .eq('product_key', product_key)
    .maybeSingle();

  if (prodErr || !product) {
    return { status: 404, body: { success: false, message: `No product found with product_key "${product_key}". Create it first (Stage 2).` } };
  }

  if (action === 'stock_count') {
    const available = await inventorySyncStockCount(product_key);
    return { status: 200, body: { success: true, data: { product_key, available } } };
  }

  // This list is built from actual database inventory, not hardcoded stock types.
  // Existing shared selections remain visible so an admin can review or change the pool.
  if (action === 'available_stock') {
    const data = [];
    for (let offset = 0; ; offset += 1000) {
      const { data: page, error } = await supabase
        .from('product_inventory')
        .select('id, credential, status, created_at')
        .eq('product_key', product_key)
        .in('status', ['available', 'shared'])
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(offset, offset + 999);
      if (error) return { status: 500, body: { success: false, message: 'Could not load available stock: ' + error.message } };
      data.push(...(page || []));
      if (!page || page.length < 1000) break;
    }
    return {
      status: 200,
      body: {
        success: true,
        data: data.map((row, index) => ({
          id: row.id,
          credential: row.credential,
          status: row.status,
          created_at: row.created_at,
          position: index + 1
        }))
      }
    };
  }

  if (action === 'set_shared_pool') {
    const ids = Array.isArray(body.inventory_ids)
      ? [...new Set(body.inventory_ids.map((id) => String(id).trim()).filter(Boolean))]
      : [];
    if (!ids.length) {
      return { status: 400, body: { success: false, message: 'Select at least one available stock account for rotation.' } };
    }
    const { data, error } = await supabase.rpc('configure_shared_inventory', {
      p_product_key: product_key,
      p_inventory_ids: ids,
      p_enabled: true
    });
    if (error) return { status: 400, body: { success: false, message: error.message || 'Could not enable shared rotation.' } };
    return {
      status: 200,
      body: {
        success: true,
        data: {
          product_key,
          mode: 'shared_rotation',
          selected: Number(data || ids.length),
          message: 'Shared rotation enabled. Selected accounts will rotate and remain reusable.'
        }
      }
    };
  }

  if (action === 'clear_shared') {
    const { data, error } = await supabase.rpc('configure_shared_inventory', {
      p_product_key: product_key,
      p_inventory_ids: [],
      p_enabled: false
    });
    if (error) return { status: 400, body: { success: false, message: error.message || 'Could not turn off shared rotation.' } };
    return {
      status: 200,
      body: {
        success: true,
        data: {
          product_key,
          mode: 'unique',
          available: Number(data || 0),
          message: 'Shared rotation is off. The selected accounts are available again for Unique Logs.'
        }
      }
    };
  }

  if (action === 'set_shared') {
    return {
      status: 400,
      body: {
        success: false,
        message: 'The old single-credential Shared mode is retired. Upload stock first, then select the accounts for Shared rotation.'
      }
    };
  }

  if (action === 'bulk_upload') {
    const text = String(body.text || '');
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) return { status: 400, body: { success: false, message: 'No credential lines found in the pasted text.' } };

    const { data: existingRows, error: existingErr } = await supabase
      .from('product_inventory')
      .select('credential')
      .eq('product_key', product_key);
    if (existingErr) return { status: 500, body: { success: false, message: 'Could not check duplicate stock: ' + existingErr.message } };
    const existingSet = new Set((existingRows || []).map(r => r.credential));
    const newLines = lines.filter(l => !existingSet.has(l));
    const skippedDuplicates = lines.length - newLines.length;

    if (newLines.length) {
      const uploadBaseTime = Date.now();
      const rows = newLines.map((credential, index) => ({ product_key, credential, status: 'available', created_at: new Date(uploadBaseTime + index).toISOString() }));
      const CHUNK = 500;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const { error: insErr } = await supabase.from('product_inventory').insert(rows.slice(i, i + CHUNK));
        if (insErr) return { status: 500, body: { success: false, message: 'Insert failed partway through: ' + insErr.message } };
      }
    }

    const available = await inventorySyncStockCount(product_key);
    return {
      status: 200,
      body: {
        success: true,
        data: {
          product_key,
          product_name: product.name,
          inserted: newLines.length,
          skipped_duplicates: skippedDuplicates,
          available_stock: available,
          message: 'Uploaded stock is now available for Unique Logs or can be selected for Shared rotation.'
        }
      }
    };
  }

  return { status: 400, body: { success: false, message: 'Unknown inventory action.' } };
}

async function listProfilesHandle() {
  // Service role — bypasses RLS so admin always sees every customer + live balances
  let { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, email, phone, phone_number, customer_id, is_admin, is_banned, balance, balance_usd, updated_at, avatar_url, username')
    .order('full_name', { ascending: true })
    .limit(5000);
  if (error && /column|schema cache|Could not find/i.test(error.message || '')) {
    ({ data, error } = await supabase.from('profiles').select('*').order('full_name', { ascending: true }).limit(5000));
  }
  if (error) {
    return { status: 500, body: { success: false, message: 'Could not load profiles: ' + error.message } };
  }
  return { status: 200, body: { success: true, data: data || [] } };
}

async function walletSummaryHandle() {
  // Read only NGN balances independently of the full customer directory.
  let total = 0;
  let count = 0;
  const pageSize = 1000;
  for (let from = 0; from < 5000; from += pageSize) {
    const { data, error } = await supabase
      .from('profiles')
      .select('balance')
      .range(from, from + pageSize - 1);
    if (error) {
      return { status: 500, body: { success: false, message: 'Could not load wallet summary: ' + error.message } };
    }
    const rows = data || [];
    count += rows.length;
    total += rows.reduce((sum, row) => sum + (Number(row.balance) || 0), 0);
    if (rows.length < pageSize) break;
  }
  return { status: 200, body: { success: true, total_balance: total, profiles_count: count } };
}

async function listOrdersHandle() {
  // Service role: every log sale including manual_ / restock products
  let { data, error } = await supabase
    .from('orders')
    // Return only fields used by the LOGS Orders list and order-detail modal.
    // Avoid transferring unrelated order metadata on every tab open.
    .select('id, order_id, user_id, product_code, product_name, product_type, description, quantity, amount, status, created_at, login_credentials, login_credentials_raw')
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) {
    return { status: 500, body: { success: false, message: 'Could not load orders: ' + error.message } };
  }
  const rows = data || [];
  const userIds = [...new Set(rows.map((o) => o.user_id).filter(Boolean))];
  let profileMap = new Map();
  if (userIds.length) {
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, email, full_name, customer_id')
      .in('id', userIds);
    for (const p of profiles || []) profileMap.set(p.id, p);
  }
  const enriched = rows.map((o) => {
    const p = profileMap.get(o.user_id) || {};
    const code = String(o.product_code || o.product_key || '');
    const isManual =
      String(o.source || '').toLowerCase() === 'manual' ||
      String(o.product_type || '').toLowerCase() === 'manual_product' ||
      code.startsWith('manual_');
    return {
      ...o,
      customer_email: p.email || o.customer_email || null,
      customer_name: p.full_name || o.customer_name || null,
      customer_id: p.customer_id || o.customer_id || null,
      source: o.source || (isManual ? 'manual' : o.source || null),
      is_manual: isManual
    };
  });
  return { status: 200, body: { success: true, data: enriched } };
}

async function listSmsOrdersHandle() {
  let { data, error } = await supabase
    .from('number_orders')
    .select('*')
    .is('archived_at', null)
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) {
    return { status: 500, body: { success: false, message: 'Could not load SMS orders: ' + error.message } };
  }
  return { status: 200, body: { success: true, data: data || [] } };
}

/** Admin: inbox message count for a GotSMS rent (service-role path, no user ownership check). */
async function smsOrdersInboxCountHandle(body = {}) {
  const rentId = String(body.rent_id || body.rentId || '').trim();
  const orderId = String(body.order_id || body.orderId || '').trim();
  const source = String(body.source || '').toLowerCase();

  // SMS-Bus long rental: count via rent get/sms
  if (source === 'smsbus_rent' || (orderId && !rentId)) {
    if (!orderId) return { status: 400, body: { success: false, message: 'order_id required', count: 0 } };
    const token = process.env.SMSBUS_API_TOKEN || process.env.SMS_BUS_TOKEN || '';
    if (!token) return { status: 503, body: { success: false, message: 'SMS rental not configured', count: 0 } };
    try {
      const { data: row } = await supabase
        .from('number_orders')
        .select('id, phone_number, country_name, service_name')
        .eq('source', 'smsbus_rent')
        .eq('order_id', orderId)
        .maybeSingle();
      if (!row) return { status: 404, body: { success: false, message: 'Order not found', count: 0 } };
      let mobile = String(row.phone_number || '').replace(/\D/g, '');
      if (mobile.length > 10 && mobile.startsWith('1')) mobile = mobile.slice(1);
      // area_code: prefer 2-letter from service/country
      let area = String(row.country_name || '').trim();
      const areaMap = { Canada: 'CA', 'United States': 'US', 'United Kingdom': 'GB' };
      if (areaMap[area]) area = areaMap[area];
      if (area.length > 3) {
        // try extract from service_name
        const m = String(row.service_name || '').match(/\b([A-Z]{2})\b/);
        area = m ? m[1] : area.slice(0, 2).toUpperCase();
      }
      area = String(area || 'CA').toUpperCase();
      const q = new URLSearchParams({ token, area_code: area, mobile_number: mobile });
      const res = await fetch('https://api.sms-bus.com/v1/rent/get/sms?' + q.toString(), {
        method: 'GET', headers: { Accept: 'application/json' }
      });
      const json = await res.json().catch(() => ({}));
      let list = [];
      const d = json && json.data;
      if (Array.isArray(d)) list = d;
      else if (d && typeof d === 'object' && (d.content || d.body || d.text || d.message)) list = [d];
      else if (typeof d === 'string' && d.trim()) list = [{ content: d }];
      const count = list.filter((m) => m && (String(m.content || m.body || m.text || m.message || m.code || '').trim())).length;
      if (count > 0 && row.id) {
        try {
          if (!/sms\s*received/i.test(String(row.service_name || ''))) {
            await supabase.from('number_orders').update({
              service_name: (row.service_name || 'Rental') + ' · SMS received', status: 'completed', status: 'completed'
            }).eq('id', row.id);
          }
        } catch (_) {}
      }
      return { status: 200, body: { success: true, count, order_id: orderId } };
    } catch (e) {
      return { status: 502, body: { success: false, message: e.message || 'Inbox check failed', count: 0 } };
    }
  }

  // GotSMS path
  if (!rentId) return { status: 400, body: { success: false, message: 'rent_id required', count: 0 } };
  const token = process.env.GOTSMS_API_TOKEN || process.env.GOT_SMS_TOKEN || '';
  if (!token) {
    return { status: 503, body: { success: false, message: 'GotSMS is not configured (set GOTSMS_API_TOKEN)', count: 0 } };
  }
  try {
    const url = 'https://app.gotsms.com/api/numbers/' + encodeURIComponent(rentId) + '/messages';
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    });
    const json = await res.json().catch(() => ({}));
    let list = [];
    if (Array.isArray(json?.data)) list = json.data;
    else if (Array.isArray(json?.messages)) list = json.messages;
    else if (Array.isArray(json?.data?.messages)) list = json.data.messages;
    else if (Array.isArray(json)) list = json;
    const count = list.filter((m) => {
      if (!m) return false;
      const code = String(m.code || m.otp || m.sms_code || '').trim();
      const bodyTxt = String(m.body || m.text || m.message || m.content || '').trim();
      return !!(code || bodyTxt);
    }).length;
    if (count > 0) {
      try {
        const key = 'gotsms-' + rentId;
        const { data: row } = await supabase
          .from('number_orders')
          .select('id, service_name')
          .eq('source', 'gotsms')
          .eq('idempotency_key', key)
          .maybeSingle();
        if (row && !/sms\s*received/i.test(String(row.service_name || ''))) {
          await supabase
            .from('number_orders')
            .update({ service_name: (row.service_name || 'USA rental') + ' · SMS received', status: 'completed', status: 'completed' })
            .eq('id', row.id);
        }
      } catch (_) {}
    }
    return {
      status: 200,
      body: { success: true, count, rent_id: rentId, supplier_ok: res.ok, supplier_status: res.status },
    };
  } catch (e) {
    return { status: 502, body: { success: false, message: e.message || 'GotSMS messages failed', count: 0 } };
  }
}

async function wipeUnusedSmsNumbersHandle() {
  // Remove only old, terminal SMS number orders with no received verification code.
  // Rental rows store an expiry timestamp in number_orders.code, not an SMS code.
  // Their actual inbox/code data lives in notes.inbox (SMSBus) or
  // virtualsms_rent_messages (VirtualSMS), so inspect those sources separately.
  const cutoff = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
  const deadStatuses = ['expired', 'cancelled', 'canceled', 'refunded', 'failed'];

  const { data: rows, error: selErr } = await supabase
    .from('number_orders')
    .select('id, source, status, code, notes, created_at, user_id, order_id, idempotency_key, wallet_debit_id, service_name')
    .lt('created_at', cutoff)
    .in('status', deadStatuses)
    .limit(5000);

  if (selErr) {
    return { status: 500, body: { success: false, message: 'Could not scan SMS orders: ' + selErr.message } };
  }

  const candidates = rows || [];
  const virtualRentalIds = candidates
    .filter((r) => String(r.source || '').toLowerCase() === 'virtualsms_rent')
    .map((r) => r.id)
    .filter(Boolean);
  const virtualRentalWithCode = new Set();

  if (virtualRentalIds.length) {
    const { data: messages, error: messageErr } = await supabase
      .from('virtualsms_rent_messages')
      .select('rental_id, code, content')
      .in('rental_id', virtualRentalIds);
    if (messageErr) {
      return {
        status: 500,
        body: {
          success: false,
          message: 'Could not verify VirtualSMS rental inbox codes. No SMS orders were deleted: ' + messageErr.message
        }
      };
    }
    for (const message of messages || []) {
      if (String(message.code || message.content || '').trim()) virtualRentalWithCode.add(String(message.rental_id));
    }
  }

  const toWipe = candidates.filter((r) => {
    const source = String(r.source || '').toLowerCase();
    const serviceName = String(r.service_name || '');
    if (/sms\s*received/i.test(serviceName)) return false;

    let notes = r.notes;
    if (typeof notes === 'string') {
      try { notes = JSON.parse(notes); } catch (_) { notes = null; }
    }
    const inbox = notes && Array.isArray(notes.inbox) ? notes.inbox : [];
    const inboxHasSms = inbox.some((item) => {
      if (!item || typeof item !== 'object') return false;
      return !!String(item.code || item.otp || item.sms_code || item.body || item.text || item.message || item.content || '').trim();
    });
    if (inboxHasSms) return false;

    // Rental providers (including GotSMS) store an ISO expiry timestamp in
    // number_orders.code. That timestamp is not a received verification code.
    const storedCode = String(r.code || '').trim();
    const looksLikeExpiry = /^\d{4}-\d{2}-\d{2}t/i.test(storedCode);
    const hasActualCode = !!storedCode && !looksLikeExpiry;

    if (source === 'virtualsms_rent') {
      return !virtualRentalWithCode.has(String(r.id)) && !hasActualCode;
    }
    if (source === 'smsbus_rent' || source === 'gotsms') {
      return !hasActualCode;
    }

    // Standard OTP activations store the received code directly in code.
    return !hasActualCode;
  });

  if (!toWipe.length) {
    return { status: 200, body: { success: true, wiped: 0, transactions_removed: 0, transactions_unmatched: 0, skipped_linked_records: 0, message: 'Nothing to remove.' } };
  }

  // Preserve rental orders referenced by durable refund, transfer, or reactivation
  // records. These rows are financial/audit history and use ON DELETE RESTRICT.
  // Never delete linked transactions first and then discover the parent cannot
  // be removed: filter protected parents before doing any transaction cleanup.
  const candidateIds = toWipe.map((r) => r.id).filter(Boolean);
  const protectedOrderIds = new Set();
  const linkedLookups = [
    supabase.from('smsbus_rent_refund_credits').select('rental_order_id').in('rental_order_id', candidateIds),
    supabase.from('smsbus_rent_transfers').select('rental_order_id').in('rental_order_id', candidateIds),
    supabase.from('herosms_reactivations').select('parent_order_id').in('parent_order_id', candidateIds)
  ];
  const linkedResults = await Promise.all(linkedLookups);
  for (let i = 0; i < linkedResults.length; i += 1) {
    const result = linkedResults[i];
    if (result.error) {
      return {
        status: 500,
        body: {
          success: false,
          message: 'Could not verify SMS order dependencies. No transactions or SMS orders were deleted: ' + result.error.message,
          wiped: 0,
          transactions_removed: 0
        }
      };
    }
  }
  for (const row of linkedResults[0].data || []) if (row.rental_order_id) protectedOrderIds.add(String(row.rental_order_id));
  for (const row of linkedResults[1].data || []) if (row.rental_order_id) protectedOrderIds.add(String(row.rental_order_id));
  for (const row of linkedResults[2].data || []) if (row.parent_order_id) protectedOrderIds.add(String(row.parent_order_id));

  // Linked refund/transfer/reactivation rows must remain for financial integrity,
  // but they should not remain visible as active customer/admin SMS history.
  const linkedRowsToArchive = toWipe.filter((r) => protectedOrderIds.has(String(r.id)));
  let archived_linked_records = 0;
  if (linkedRowsToArchive.length) {
    const { data: archivedRows, error: archiveErr } = await supabase
      .from('number_orders')
      .update({ archived_at: new Date().toISOString() })
      .in('id', linkedRowsToArchive.map((r) => r.id))
      .is('archived_at', null)
      .select('id');
    if (archiveErr) {
      return {
        status: 500,
        body: {
          success: false,
          message: 'Could not archive refund-linked SMS orders. No SMS transactions or orders were deleted: ' + archiveErr.message,
          wiped: 0,
          transactions_removed: 0
        }
      };
    }
    archived_linked_records = (archivedRows || []).length;
  }

  const safeToWipe = toWipe.filter((r) => !protectedOrderIds.has(String(r.id)));
  const skipped_linked_records = toWipe.length - safeToWipe.length;

  if (!safeToWipe.length) {
    return {
      status: 200,
      body: {
        success: true,
        wiped: 0,
        transactions_removed: 0,
        transactions_unmatched: 0,
        skipped_linked_records,
        archived_linked_records,
        message: archived_linked_records + ' refund-linked order(s) archived from history; financial audit records retained.'
      }
    };
  }

  // Resolve every transaction match before deleting anything. The transactions
  // schema has no order_id/reference columns, so use its real linkage fields.
  const transactionIds = new Set();
  let transactions_unmatched = 0;

  for (const order of safeToWipe) {
    if (!order.id || !order.user_id) continue;
    const matchedForOrder = new Set();
    const base = () => supabase
      .from('transactions')
      .select('id, user_id, category, type, notes, meta')
      .eq('user_id', order.user_id)
      .eq('category', 'MJ SMS');

    const lookups = [
      base().filter('meta->>number_order_id', 'eq', String(order.id)),
      base().ilike('notes', '%number_order_id:' + String(order.id) + '%')
    ];

    if (order.order_id) {
      lookups.push(base().ilike('notes', '%sms_order:' + String(order.order_id) + '%'));
    }
    if (order.idempotency_key) {
      lookups.push(base().ilike('notes', '%' + String(order.idempotency_key) + '%'));
    }
    if (order.wallet_debit_id != null) {
      lookups.push(base().eq('external_reference', String(order.wallet_debit_id)));
    }

    for (const lookup of lookups) {
      const { data: matches, error } = await lookup;
      if (error) {
        return {
          status: 500,
          body: {
            success: false,
            message: 'Could not identify linked SMS transactions. No SMS orders were deleted: ' + error.message,
            wiped: 0,
            transactions_removed: 0
          }
        };
      }
      for (const tx of matches || []) {
        if (tx.id != null && tx.user_id === order.user_id && String(tx.category || '').toLowerCase() === 'mj sms') {
          matchedForOrder.add(tx.id);
        }
      }
    }

    if (matchedForOrder.size === 0) transactions_unmatched += 1;
    for (const id of matchedForOrder) transactionIds.add(id);
  }

  let transactions_removed = 0;
  const txIds = Array.from(transactionIds);
  for (let i = 0; i < txIds.length; i += 200) {
    const chunk = txIds.slice(i, i + 200);
    const { error, count } = await supabase
      .from('transactions')
      .delete({ count: 'exact' })
      .in('id', chunk);
    if (error) {
      return {
        status: 500,
        body: {
          success: false,
          message: 'Transaction cleanup failed. SMS orders were kept; some matching transaction rows may already have been removed: ' + error.message,
          wiped: 0,
          transactions_removed
        }
      };
    }
    transactions_removed += typeof count === 'number' ? count : chunk.length;
  }

  let wiped = 0;
  const ids = safeToWipe.map((r) => r.id).filter(Boolean);
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { error, count } = await supabase
      .from('number_orders')
      .delete({ count: 'exact' })
      .in('id', chunk);
    if (error) {
      return {
        status: 500,
        body: {
          success: false,
          message: 'SMS order cleanup failed after transaction cleanup: ' + error.message,
          wiped,
          transactions_removed,
          transactions_unmatched,
          skipped_linked_records
        }
      };
    }
    wiped += typeof count === 'number' ? count : chunk.length;
  }

  return {
    status: 200,
    body: {
      success: true,
      wiped,
      transactions_removed,
      transactions_unmatched,
      skipped_linked_records,
      archived_linked_records,
      message: wiped + ' unused number(s) removed; ' + transactions_removed + ' linked transaction record(s) removed; ' + archived_linked_records + ' refund-linked order(s) archived.'
    }
  };
}

async function listBoosterOrdersHandle() {
  let { data, error } = await supabase
    .from('booster_orders')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) {
    return { status: 500, body: { success: false, message: 'Could not load booster orders: ' + error.message } };
  }
  return { status: 200, body: { success: true, data: data || [] } };
}


// ---------- resource: supplier_balances ----------
// Fetches your account balance from each supplier so you can see who needs
// a top-up without logging into each one separately. Folded into this file
// (rather than its own api/*.js) because Vercel's Hobby plan caps a
// deployment at 12 Serverless Functions and this project is already there.

/** Recursively hunt a parsed JSON object for a plausible balance field. */
function findBalance(obj, depth = 0) {
  if (obj == null || depth > 5) return null;
  if (typeof obj === 'number') return obj;
  if (typeof obj === 'string' && /^-?\d+(\.\d+)?$/.test(obj.trim())) return Number(obj);
  if (typeof obj !== 'object') return null;

  // Prefer explicit balance keys first (incl. minor-unit / reseller variants).
  const keys = [
    'balance', 'balance_minor', 'available_balance', 'availableBalance',
    'wallet_balance', 'walletBalance', 'account_balance', 'accountBalance',
    'credit', 'credits', 'credit_balance', 'funds', 'funds_available',
    'amount', 'available', 'remaining', 'wallet', 'summ'
  ];
  for (const k of keys) {
    if (obj[k] === undefined || obj[k] === null) continue;
    if (typeof obj[k] === 'object') continue;
    const n = Number(obj[k]);
    if (!Number.isNaN(n)) {
      // Sujan catalog uses price_minor (kobo). Same convention for balance_minor.
      if (k === 'balance_minor' || k === 'available_minor') return n / 100;
      return n;
    }
  }
  for (const k of ['data', 'account', 'wallet', 'profile', 'result', 'user', 'reseller', 'meta']) {
    if (obj[k] && typeof obj[k] === 'object') {
      const found = findBalance(obj[k], depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * String.prototype.slice() cuts by UTF-16 code unit, not by character. If a
 * multi-byte character (emoji, unusual symbol, whatever a third-party
 * supplier's raw response happens to contain right at that boundary) sits
 * across the cut point, slice() can chop it in half, leaving an orphaned
 * surrogate half in the string. That's invalid Unicode on its own, and
 * while Node happily JSON.stringifies it anyway, Safari's strict native
 * JSON/body parser throws an opaque "The string did not match the expected
 * pattern" TypeError when the browser hits one — Chrome is more lenient,
 * which is why this only ever showed up on iPhone. This never surfaces
 * from our own data, only from raw text we're echoing back from Fadded /
 * LogsDomain / GrizzlySMS for debugging, so strip any orphaned surrogate
 * left over from truncation before it ever reaches the response body.
 */
function safeSlice(str, max) {
  if (typeof str !== 'string') return str;
  return str
    .slice(0, max)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g, '');
}

async function tryJsonEndpoints(urls, headers, currencyGuess) {
  let lastRaw = null;
  let lastStatus = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, { method: 'GET', headers });
      const text = await res.text();
      lastRaw = safeSlice(text, 300);
      lastStatus = res.status;
      if (!res.ok) continue;
      let json;
      try { json = JSON.parse(text); } catch { continue; }
      const balance = findBalance(json);
      if (balance !== null) return { ok: true, balance, currency: currencyGuess, source_url: url };
    } catch (err) {
      lastRaw = safeSlice(String(err.message || err), 300);
    }
  }
  return { ok: false, error: `No balance field found (last status ${lastStatus})`, raw: lastRaw };
}

async function getFaddedBalance() {
  const apiKey = String(process.env.FADDED_API_KEY || '').trim();
  if (!apiKey) return { ok: false, error: 'Missing FADDED_API_KEY' };

  // Fadded's documented reseller API uses api.fadded.net (not fadded.net).
  // GET /balance returns { success, data: { balance, currency } }.
  const url = 'https://api.fadded.net/api/v1/reseller/balance';
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Api-Key': apiKey,
        Accept: 'application/json'
      }
    });
    const raw = await res.text();
    let json;
    try { json = JSON.parse(raw); } catch (_) { json = null; }

    if (!res.ok) {
      return {
        ok: false,
        error: (json && (json.message || json.error)) || `Fadded balance request failed (HTTP ${res.status})`,
        raw: safeSlice(raw, 300)
      };
    }
    if (!json || json.success !== true) {
      return {
        ok: false,
        error: (json && (json.message || json.error)) || 'Fadded returned an unsuccessful balance response',
        raw: safeSlice(raw, 300)
      };
    }

    const balance = json?.data?.balance;
    if (balance == null || !Number.isFinite(Number(balance))) {
      return { ok: false, error: 'Fadded balance response did not contain a valid data.balance', raw: safeSlice(raw, 300) };
    }

    return {
      ok: true,
      balance: Number(balance),
      currency: String(json?.data?.currency || 'NGN').toUpperCase(),
      source_url: url
    };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err?.message || err), 500) };
  }
}


async function getSmsBusBalance() {
  const apiKey = process.env.SMSBUS_API_TOKEN || process.env.SMS_BUS_TOKEN;
  if (!apiKey) return { ok: false, error: 'Missing SMSBUS_API_TOKEN' };
  const url = `https://sms-bus.com/api/control/get/balance?token=${encodeURIComponent(apiKey)}`;
  try {
    const r = await fetch(url, { headers: { Accept: 'application/json' } });
    const raw = await r.text();
    let data = {};
    try { data = JSON.parse(raw); } catch (_) {}
    if (!(data.code === 200 || data.code === '200')) {
      return { ok: false, error: data.message || 'SMS-Bus balance error', raw: safeSlice(raw, 200) };
    }
    let bal = data.data;
    if (bal && typeof bal === 'object') bal = bal.balance ?? bal.amount ?? bal.credit ?? bal;
    return { ok: true, balance: bal, currency: 'USD', raw: safeSlice(raw, 120) };
  } catch (e) {
    return { ok: false, error: e.message || 'SMS-Bus fetch failed' };
  }
}

async function getLogsDomainBalance() {
  const apiKey = process.env.LOGSDOMAIN_API_KEY;
  if (!apiKey) return { ok: false, error: 'Missing LOGSDOMAIN_API_KEY' };
  const base = 'https://logsdomain.com/api/v1';
  return tryJsonEndpoints(
    [`${base}/wallet`],
    { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    'NGN'
  );
}

async function getGrizzlyBalance() {
  const apiKey = process.env.GRIZZLYSMS_API_KEY;
  if (!apiKey) return { ok: false, error: 'Missing GRIZZLYSMS_API_KEY' };
  const base = 'https://api.grizzlysms.com/stubs/handler_api.php';

  try {
    const qs = new URLSearchParams({ api_key: apiKey, action: 'getBalanceV2' });
    const res = await fetch(`${base}?${qs.toString()}`, { method: 'GET' });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = null; }
    if (json) {
      const balance = findBalance(json);
      if (balance !== null) return { ok: true, balance, currency: 'USD', source_url: 'getBalanceV2' };
    }
  } catch (err) {
    // fall through to legacy
  }

  try {
    const qs = new URLSearchParams({ api_key: apiKey, action: 'getBalance' });
    const res = await fetch(`${base}?${qs.toString()}`, { method: 'GET' });
    const text = (await res.text()).trim();
    if (text.startsWith('ACCESS_BALANCE:')) {
      const balance = Number(text.split(':')[1]);
      if (!Number.isNaN(balance)) return { ok: true, balance, currency: 'USD', source_url: 'getBalance' };
    }
    return { ok: false, error: text || `HTTP ${res.status}`, raw: safeSlice(text, 300) };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}

async function getSujanBalance() {
  const apiKey = String(process.env.SUJAN_API_KEY || '').trim();
  if (!apiKey) return { ok: false, error: 'Missing SUJAN_API_KEY' };
  const root = 'https://api.sujandepartment.com';
  const base = root + '/reseller/v1';
  // Docs only document products + orders. Balance path is not documented, so we
  // probe several paths and both common auth styles (Bearer + X-Api-Key).
  const urls = [
    `${base}/balance`,
    `${base}/wallet`,
    `${base}/account`,
    `${base}/profile`,
    `${base}/me`,
    `${base}/user`,
    `${base}/reseller`,
    `${root}/reseller/v1/balance`,
    `${root}/api/v1/balance`,
    `${root}/api/reseller/balance`
  ];
  const headerSets = [
    { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    { 'X-Api-Key': apiKey, Accept: 'application/json' },
    { 'X-API-KEY': apiKey, Accept: 'application/json' },
    { Authorization: apiKey, Accept: 'application/json' }
  ];

  let lastRaw = null;
  let lastStatus = null;
  for (const headers of headerSets) {
    for (const url of urls) {
      try {
        const res = await fetch(url, { method: 'GET', headers });
        const text = await res.text();
        lastRaw = safeSlice(text, 300);
        lastStatus = res.status;
        if (!res.ok) continue;
        let json;
        try { json = JSON.parse(text); } catch { continue; }
        const balance = findBalance(json);
        if (balance !== null) {
          return { ok: true, balance, currency: 'NGN', source_url: url };
        }
      } catch (err) {
        lastRaw = safeSlice(String(err.message || err), 300);
      }
    }
  }

  if (lastStatus === 403) {
    return {
      ok: false,
      error: 'Forbidden (403) — Sujan has no public balance endpoint or this key cannot read it',
      raw: lastRaw
    };
  }
  if (lastStatus === 401) {
    return { ok: false, error: 'Unauthorized (401) — check SUJAN_API_KEY', raw: lastRaw };
  }
  if (lastStatus === 404) {
    return {
      ok: false,
      error: 'No balance endpoint on Sujan API (404). Catalog/orders still work.',
      raw: lastRaw
    };
  }
  return {
    ok: false,
    error: `No balance field found (last status ${lastStatus})`,
    raw: lastRaw
  };
}


async function fetchOwletBalance() {
  const key = String(process.env.OWLET_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
  if (!key) return { ok: false, error: 'OWLET_API_KEY not set', balance: null };
  try {
    const body = new URLSearchParams({ key, action: 'balance' });
    const res = await fetch((process.env.OWLET_API_URL || 'https://theowlet.com/api/v2').replace(/\/$/, ''), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString()
    });
    const json = await res.json();
    if (json?.error) return { ok: false, error: String(json.error), balance: null, currency: 'USD' };
    return { ok: true, balance: json.balance, currency: json.currency || 'USD', raw: json };
  } catch (e) {
    return { ok: false, error: e.message || String(e), balance: null };
  }
}


async function getClassyBalance() {
  const apiKey = process.env.CLASSYTEE_API_KEY;
  if (!apiKey) return { ok: false, error: 'Missing CLASSYTEE_API_KEY' };
  const base = (process.env.CLASSYTEE_BASE_URL || 'https://classyteelogs.com.ng').replace(/\/$/, '');
  // Docs: GET /api/v1/balance — Authorization: Bearer KEY
  return tryJsonEndpoints(
    [`${base}/api/v1/balance`, `${base}/api/v1/wallet`, `${base}/api/v1/profile`],
    { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    'NGN'
  );
}


async function getGotsmsBalance() {
  const token = process.env.GOTSMS_API_TOKEN || process.env.GOT_SMS_TOKEN;
  if (!token) return { ok: false, error: 'Missing GOTSMS_API_TOKEN' };
  try {
    const res = await fetch('https://app.gotsms.com/api/account', {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      return { ok: false, error: data.message || ('HTTP ' + res.status), raw: safeSlice(JSON.stringify(data), 200) };
    }
    const bal = data?.data?.balance ?? data?.balance;
    if (bal == null) return { ok: false, error: 'No balance field', raw: safeSlice(JSON.stringify(data), 200) };
    return { ok: true, balance: bal, currency: 'USD' };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}



async function getJapBalance() {
  const key = String(process.env.JAP_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
  const url = String(process.env.JAP_API_URL || 'https://justanotherpanel.com/api/v2').replace(/\/$/, '');
  if (!key) return { ok: false, error: 'Missing JAP_API_KEY' };
  try {
    const body = new URLSearchParams({ key, action: 'balance' });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString()
    });
    const data = await res.json().catch(() => ({}));
    if (data.error) return { ok: false, error: String(data.error), raw: safeSlice(JSON.stringify(data), 200) };
    const bal = data.balance ?? data?.data?.balance;
    if (bal == null) return { ok: false, error: 'No balance field', raw: safeSlice(JSON.stringify(data), 200) };
    return { ok: true, balance: bal, currency: data.currency || 'USD' };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}

async function getCasperBalance() {
  const key = String(process.env.CASPER_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
  const url = String(process.env.CASPER_API_URL || 'https://caspersmm.com/api/v2').replace(/\/$/, '');
  if (!key) return { ok: false, error: 'Missing CASPER_API_KEY' };
  try {
    const body = new URLSearchParams({ key, action: 'balance' });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString()
    });
    const data = await res.json().catch(() => ({}));
    if (data.error) return { ok: false, error: String(data.error), raw: safeSlice(JSON.stringify(data), 200) };
    const bal = data.balance ?? data?.data?.balance;
    if (bal == null) return { ok: false, error: 'No balance field', raw: safeSlice(JSON.stringify(data), 200) };
    return { ok: true, balance: bal, currency: data.currency || 'USD' };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}

async function getPeakerrBalance() {
  const key = String(process.env.PEAKERR_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
  const url = String(process.env.PEAKERR_API_URL || 'https://peakerr.com/api/v2').replace(/\/$/, '');
  if (!key) return { ok: false, error: 'Missing PEAKERR_API_KEY' };
  try {
    const body = new URLSearchParams({ key, action: 'balance' });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString()
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) return { ok: false, error: String(data.error || data.message || ('HTTP ' + res.status)), raw: safeSlice(JSON.stringify(data), 200) };
    const bal = data.balance ?? data?.data?.balance;
    if (bal == null) return { ok: false, error: 'No balance field', raw: safeSlice(JSON.stringify(data), 200) };
    return { ok: true, balance: bal, currency: String(data.currency || data?.data?.currency || 'USD').toUpperCase() };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}

async function getSmmkingsBalance() {
  const key = String(process.env.SMMKINGS_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
  const url = String(process.env.SMMKINGS_API_URL || 'https://smmkings.com/api/v2').replace(/\/$/, '');
  if (!key) return { ok: false, error: 'Missing SMMKINGS_API_KEY' };
  try {
    const body = new URLSearchParams({ key, action: 'balance' });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString()
    });
    const data = await res.json().catch(() => ({}));
    if (data.error) return { ok: false, error: String(data.error), raw: safeSlice(JSON.stringify(data), 200) };
    const bal = data.balance ?? data?.data?.balance;
    if (bal == null) return { ok: false, error: 'No balance field', raw: safeSlice(JSON.stringify(data), 200) };
    return { ok: true, balance: bal, currency: data.currency || 'USD' };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}


async function getVirtualsmsBalance() {
  // VirtualSMS Platform Rental and OTP share the same prepaid wallet.
  // Use the documented modern REST balance route, not the legacy handler.
  const apiKey = String(process.env.VIRTUALSMS_API_KEY || process.env.VIRTUAL_SMS_API_KEY || '').trim();
  if (!apiKey) return { ok: false, error: 'Missing VIRTUALSMS_API_KEY' };
  try {
    const r = await fetch('https://virtualsms.io/api/v1/customer/balance', {
      method: 'GET',
      headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(6000)
    });
    const data = await r.json().catch(() => ({}));
    const balance = data?.balance ?? data?.data?.balance ?? data?.balance_usd;
    if (!r.ok || data?.success === false) return { ok: false, error: data?.message || data?.error || ('HTTP ' + r.status) };
    if (balance == null || !Number.isFinite(Number(balance))) return { ok: false, error: 'Balance field missing from VirtualSMS response' };
    return { ok: true, balance: Number(balance), currency: 'USD', source_url: '/api/v1/customer/balance' };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 160) };
  }
}

async function getHerosmsBalance() {
  const apiKey = process.env.HEROSMS_API_KEY;
  if (!apiKey) return { ok: false, error: 'Missing HEROSMS_API_KEY' };
  const base = String(process.env.HEROSMS_BASE_URL || 'https://hero-sms.com/stubs/handler_api.php').trim();
  try {
    const qs = new URLSearchParams({ api_key: apiKey, action: 'getBalance' });
    const r = await fetch(base + (base.includes('?') ? '&' : '?') + qs.toString(), {
      signal: AbortSignal.timeout(15000)
    });
    const text = (await r.text()).trim();
    if (text.startsWith('ACCESS_BALANCE:')) {
      const balance = Number(text.split(':')[1]);
      if (Number.isFinite(balance)) return { ok: true, balance, currency: 'USD', source_url: 'getBalance' };
    }
    if (text === 'BAD_KEY') return { ok: false, error: 'HEROSMS_API_KEY was rejected' };
    if (/^-?\d+(\.\d+)?$/.test(text)) {
      const balance = Number(text);
      if (Number.isFinite(balance)) return { ok: true, balance, currency: 'USD', source_url: 'plain' };
    }
    return { ok: false, error: ('Unexpected reply: ' + text).slice(0, 120) };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 160) };
  }
}

async function getAccszoneBalance() {
  const apiKey = process.env.ACCSZONE_API_KEY || process.env.ACCS_ZONE_API_KEY;
  if (!apiKey) return { ok: false, error: 'Missing ACCSZONE_API_KEY' };
  try {
    const res = await fetch('https://accszone.com/api/v1/user/balance', {
      headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      return {
        ok: false,
        error: data.message || data.error_code || ('HTTP ' + res.status),
        raw: safeSlice(JSON.stringify(data), 200)
      };
    }
    const bal = data?.data?.balance ?? data?.balance;
    if (bal == null) return { ok: false, error: 'No balance field', raw: safeSlice(JSON.stringify(data), 200) };
    return { ok: true, balance: bal, currency: 'USD' };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}

async function getBulkmailBalance() {
  const apiKey = process.env.BULKMAIL_API_KEY || process.env.BULK_MAIL_API_KEY;
  if (!apiKey) return { ok: false, error: 'Missing BULKMAIL_API_KEY' };
  try {
    const res = await fetch('https://bulkmail.shop/api/v2/wallet/balance', {
      headers: {
        'X-API-Key': apiKey,
        Accept: 'application/json',
        'Content-Type': 'application/json'
      }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      return { ok: false, error: data.error || data.message || ('HTTP ' + res.status), raw: safeSlice(JSON.stringify(data), 200) };
    }
    const bal = data?.data?.balance ?? data?.balance;
    if (bal == null) return { ok: false, error: 'No balance field', raw: safeSlice(JSON.stringify(data), 200) };
    const currency = (data?.data?.currency || data?.currency || 'USD');
    return { ok: true, balance: bal, currency: String(currency).toUpperCase() };
  } catch (err) {
    return { ok: false, error: safeSlice(String(err.message || err), 500) };
  }
}

async function supplierBalancesFetch() {
  // Balance cards must never wait on the slowest provider indefinitely.
  // All suppliers are requested concurrently; each result is isolated and
  // capped so one stalled upstream cannot block every other balance card.
  const safeBalance = async (name, task, timeoutMs = 6500) => {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(task).catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 180) })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, error: 'Timed out after ' + Math.round(timeoutMs / 1000) + 's' }), timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const [fadded, logsdomain, grizzly, sujan, owlet, classy, smsbus, gotsms, bulkmail, jap, smmkings, casper, peakerr, virtualsms, herosms, accszone] = await Promise.all([
    safeBalance('Fadded', getFaddedBalance),
    safeBalance('LogsDomain', getLogsDomainBalance),
    safeBalance('Grizzly', getGrizzlyBalance),
    safeBalance('Sujan', getSujanBalance),
    safeBalance('Owlet', fetchOwletBalance),
    safeBalance('Classy', getClassyBalance),
    safeBalance('SMS-Bus', getSmsBusBalance),
    safeBalance('GotSMS', getGotsmsBalance),
    safeBalance('BulkMail', getBulkmailBalance),
    safeBalance('JAP', getJapBalance),
    safeBalance('SMMKings', getSmmkingsBalance),
    safeBalance('Casper', getCasperBalance),
    safeBalance('Peakerr', getPeakerrBalance),
    safeBalance('VirtualSMS', getVirtualsmsBalance),
    safeBalance('HeroSMS', getHerosmsBalance),
    safeBalance('AccsZone', getAccszoneBalance)
  ]);
  return {
    status: 200,
    body: {
      success: true,
      suppliers: { fadded, logsdomain, grizzly, sujan, owlet, classy, smsbus, gotsms, bulkmail, jap, smmkings, casper, peakerr, virtualsms, herosms, accszone },
      fetched_at: new Date().toISOString()
    }
  };
}

const PERIOD_DAYS = { today: 1, '7days': 7, month: 30, '3months': 90, '6months': 180, '12months': 365 };

/** Nigeria (Africa/Lagos, WAT = UTC+1, no DST) calendar helpers for overview periods */
function lagosYmd(d = new Date()) {
  return d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }); // YYYY-MM-DD
}
function shiftYmd(ymd, days) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const utc = Date.UTC(y, (m || 1) - 1, d || 1) + (Number(days) || 0) * 86400000;
  const x = new Date(utc);
  const yy = x.getUTCFullYear();
  const mm = String(x.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(x.getUTCDate()).padStart(2, '0');
  return yy + '-' + mm + '-' + dd;
}
function lagosDayStartIso(ymd) {
  // 00:00:00 WAT
  return new Date(String(ymd) + 'T00:00:00+01:00').toISOString();
}
function lagosDayEndIso(ymd) {
  // 23:59:59.999 WAT
  return new Date(String(ymd) + 'T23:59:59.999+01:00').toISOString();
}
function overviewRangeLagos(period, body = {}) {
  const today = lagosYmd();
  if (period === 'custom') {
    const from = String(body.from || '').trim() || shiftYmd(today, -6);
    const to = String(body.to || '').trim() || today;
    return { cutoff: lagosDayStartIso(from), endAt: lagosDayEndIso(to), fromYmd: from, toYmd: to };
  }
  if (period === 'today') {
    return { cutoff: lagosDayStartIso(today), endAt: lagosDayEndIso(today), fromYmd: today, toYmd: today };
  }
  if (period === 'month') {
    const start = today.slice(0, 8) + '01';
    return { cutoff: lagosDayStartIso(start), endAt: lagosDayEndIso(today), fromYmd: start, toYmd: today };
  }
  // Rolling calendar days inclusive of today (7days = today + previous 6)
  const days = PERIOD_DAYS[period] || 7;
  const from = shiftYmd(today, -(days - 1));
  return { cutoff: lagosDayStartIso(from), endAt: lagosDayEndIso(today), fromYmd: from, toYmd: today };
}



/**
 * Real account signup dates, for the admin Customers table's "Joined"
 * column. Deliberately NOT reading profiles.created_at — that column is
 * either missing or unpopulated for existing accounts (confirmed: showed
 * "—" for every user in the dashboard). Supabase Auth's own created_at is
 * the authoritative signup timestamp for every account regardless of
 * whether/when anything was added to the profiles table, so this reads
 * from there instead via the admin API (requires the service-role client,
 * which is why this can't just be a client-side query against `profiles`).
 */
async function getUserJoinDates() {
  const joinDates = {};
  const emailVerified = {};
  let page = 1;
  const perPage = 1000;
  // Paginate defensively — listUsers defaults to 50/page; loop until a page
  // comes back short of a full page, so this keeps working correctly as
  // the user base grows past 1000 without silently truncating.
  for (let i = 0; i < 20; i++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) return { status: 500, body: { success: false, message: 'listUsers failed: ' + error.message } };
    const users = data?.users || [];
    for (const u of users) {
      if (u.id && u.created_at) joinDates[u.id] = u.created_at;
      if (u.id) {
        // Supabase Auth: confirmed when email_confirmed_at is set
        emailVerified[u.id] = !!(u.email_confirmed_at || u.confirmed_at);
      }
    }
    if (users.length < perPage) break;
    page += 1;
  }
  return { status: 200, body: { success: true, join_dates: joinDates, email_verified: emailVerified } };
}

/**
 * Overview stats for the admin dashboard. Computed with SQL aggregation
 * (count/sum) rather than pulling raw rows to the client, so it's accurate
 * regardless of how many orders exist — the existing client-side "Revenue"
 * panel for logs only looks at the 200 most-recently-cached orders, which
 * quietly under-counts once there are more than 200 in the selected period.
 *
 * Adds what wasn't tracked here before: how many logs have been sold, and
 * SMS number order count / amount spent / profit — SMS numbers previously
 * weren't reflected in the overview at all.
 */
async function getOverviewStats(body) {
  const period = body.period === 'custom'
    ? 'custom'
    : (PERIOD_DAYS[body.period] ? body.period : '7days');
  // Inclusive Lagos calendar window (WAT), not rolling UTC hours
  const range = overviewRangeLagos(period, body);
  let cutoff = range.cutoff;
  let endAt = range.endAt;
  // Use the configured wallet/pricing FX rate; retain the historical default only as fallback.
  const configuredFx = Number(process.env.USD_TO_NGN_RATE || process.env.USD_TO_NGN || 1450);
  const usdToNgn = Number.isFinite(configuredFx) && configuredFx > 0 ? configuredFx : 1450;

  // Fetch only the selected-period orders, in bounded pages. Supabase's default
  // response cap silently truncates at 1,000 rows; a single unpaged request also
  // makes long periods appear fast but financially incomplete.
  async function fetchAllRows(makeQuery) {
    const rows = [];
    const pageSize = 1000;
    for (let from = 0; from < 100000; from += pageSize) {
      const page = await makeQuery().range(from, from + pageSize - 1);
      if (page.error) return { data: rows, error: page.error };
      const batch = page.data || [];
      rows.push(...batch);
      if (batch.length < pageSize) return { data: rows, error: null };
    }
    return { data: rows, error: new Error('Overview order query exceeded the 100,000-row safety limit') };
  }

  const logsQueryForPage = () => {
    let q = supabase.from('orders')
      .select('amount, quantity, product_code, product_name, product_id, product_type, order_id, status')
      .eq('status', 'completed')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: true });
    if (endAt) q = q.lte('created_at', endAt);
    return q;
  };
  const smsQueryForPage = () => {
    let q = supabase.from('number_orders')
      .select('price, currency, supplier_price, source, status, refunded, archived_at, service_id, country_id, service_name, created_at')
      .gte('created_at', cutoff)
      .is('archived_at', null)
      .order('created_at', { ascending: true });
    if (endAt) q = q.lte('created_at', endAt);
    return q;
  };
  const boostQueryForPage = () => {
    let q = supabase.from('booster_orders')
      .select('price_ngn, refund_ngn, charge_usd, quantity, source, service_id, service_name, raw, status, created_at')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: true });
    if (endAt) q = q.lte('created_at', endAt);
    return q;
  };
  // MJ Mails has its own order table. Include it once here; do not add its
  // matching transactions rows as that would double-count the same purchase.
  const mailQueryForPage = () => {
    let q = supabase.from('mj_mail_orders')
      .select('retail_price_ngn, supplier_cost, supplier_currency, status, refunded, created_at')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: true });
    if (endAt) q = q.lte('created_at', endAt);
    return q;
  };

  let [logsRes, smsRes, boostRes, mailRes] = await Promise.all([
    fetchAllRows(logsQueryForPage),
    fetchAllRows(smsQueryForPage),
    fetchAllRows(boostQueryForPage),
    fetchAllRows(mailQueryForPage)
  ]);
  if (logsRes.error && /column|schema cache/i.test(logsRes.error.message || '')) {
    logsRes = await fetchAllRows(() => {
      let q = supabase.from('orders')
        .select('amount, quantity, product_code, product_name, product_id, product_type, order_id, status')
          .eq('status', 'completed')
        .gte('created_at', cutoff)
        .order('created_at', { ascending: true });
      if (endAt) q = q.lte('created_at', endAt);
      return q;
    });
  }

  if (logsRes.error) return { status: 500, body: { success: false, message: 'Logs stats failed: ' + logsRes.error.message } };
  if (smsRes.error) return { status: 500, body: { success: false, message: 'SMS stats failed: ' + smsRes.error.message } };
  if (mailRes.error) return { status: 500, body: { success: false, message: 'MJ Mails stats failed: ' + mailRes.error.message } };

  // Resolve only catalogue rows referenced by these orders. Loading every product
  // and every supplier service on each dashboard refresh was the main avoidable
  // latency: catalogue size grew with the business, not with the selected period.
  async function fetchMatchingCatalogRows(table, columns, field, values) {
    const unique = Array.from(new Set((values || []).map(v => String(v || '').trim()).filter(Boolean)));
    if (!unique.length) return [];
    const chunks = [];
    for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
    const results = await Promise.all(chunks.map(ids =>
      supabase.from(table).select(columns).in(field, ids)
    ));
    return results.flatMap(result => result.error ? [] : (result.data || []));
  }

  async function fetchMatchingCatalogRowsBySource(table, columns, values, sources) {
    const ids = Array.from(new Set((values || []).map(v => String(v || '').trim()).filter(Boolean)));
    const srcs = Array.from(new Set((sources || []).map(v => String(v || '').trim()).filter(Boolean)));
    if (!ids.length || !srcs.length) return [];
    const jobs = [];
    for (let i = 0; i < ids.length; i += 100) jobs.push(supabase.from(table).select(columns).in('source', srcs).in('service_id', ids.slice(i, i + 100)));
    const results = await Promise.all(jobs);
    return results.flatMap(result => result.error ? [] : (result.data || []));
  }

  const logRowsForLookup = logsRes.data || [];
  const smsRowsForLookup = smsRes.data || [];
  const boostRowsForLookup = boostRes.error ? [] : (boostRes.data || []);
  const productKeys = logRowsForLookup.map(r => r.product_key || r.product_code);
  const productIds = logRowsForLookup.map(r => r.product_id);
  const productNames = logRowsForLookup.map(r => r.product_name);
  const proxyOrderRefs = logRowsForLookup.filter(r => String(r.product_type || '').toLowerCase() === 'proxy').map(r => r.order_id);
  const smsServiceIds = smsRowsForLookup.filter(r => !(Number(r.supplier_price) > 0)).map(r => r.service_id);
  const boostServiceIds = boostRowsForLookup
    .filter(r => !(Number(r.raw && r.raw._mj_supplier_cost_usd) > 0))
    .map(r => r.service_id);

  const [productsByKey, productsById, productsByName, smsSvcRows, boostSvcRows, proxyOrderRows] = await Promise.all([
    fetchMatchingCatalogRows('products', 'id, product_key, name, supplier_price', 'product_key', productKeys),
    fetchMatchingCatalogRows('products', 'id, product_key, name, supplier_price', 'id', productIds),
    fetchMatchingCatalogRows('products', 'id, product_key, name, supplier_price', 'name', productNames),
    fetchMatchingCatalogRowsBySource('number_services', 'id, service_id, country_id, supplier_price, source', smsServiceIds, [...new Set(smsRowsForLookup.map(r => String(r.source || '').trim()).filter(Boolean))]),
    fetchMatchingCatalogRowsBySource('booster_services', 'id, source, service_id, supplier_rate_usd, category, name', boostServiceIds, [...new Set(boostRowsForLookup.map(r => String(r.source || '').trim()).filter(Boolean))]),
    fetchMatchingCatalogRows('bulkmail_proxy_orders', 'order_ref, supplier_price_usd', 'order_ref', proxyOrderRefs)
  ]);
  const productsRes = { data: [...productsByKey, ...productsById, ...productsByName], error: null };
  const smsSvcRes = { data: smsSvcRows, error: null };
  const boostSvcRes = { data: boostSvcRows, error: null };

  // Catalog supplier USD for Server 1 + Server 2
  const svcCostUsd = new Map();
  function putSvcCost(key, usd) {
    if (!(usd > 0) || !Number.isFinite(usd) || !key) return;
    if (!svcCostUsd.has(key)) svcCostUsd.set(key, usd);
  }
  for (const s of (smsSvcRes.error ? [] : (smsSvcRes.data || []))) {
    const sid = String(s.service_id || '').trim();
    const cid = s.country_id != null ? String(s.country_id).trim() : '';
    let src = String(s.source || '').toLowerCase().trim();
    if (src.includes('grizzly')) src = 'grizzlysms';
    if (src.includes('virtualsms') || src.includes('virtual_sms')) src = 'virtualsms';
    if (src.includes('gotsms') || src.includes('got_sms')) src = 'gotsms';
    if (src.includes('smsbus_rent') || src.includes('sms_bus_rent')) src = 'smsbus_rent';
    else if (src.includes('smsbus') || src.includes('sms_bus') || src.includes('sms-bus')) src = 'smsbus';
    const usd = Number(s.supplier_price || 0);
    if (!(usd > 0) || !sid) continue;
    putSvcCost(src + ':' + cid + ':' + sid, usd);
    putSvcCost(src + ':' + sid, usd);
    putSvcCost(cid + ':' + sid, usd);
  }

  function resolveSupplierUsd(r) {
    const usd = Number(r.supplier_price || 0);
    // number_orders.supplier_price is stored in supplier USD by the SMS order flows.
    if (Number.isFinite(usd) && usd > 0) return usd;

    const sid = r.service_id != null ? String(r.service_id).trim() : '';
    const cid = r.country_id != null ? String(r.country_id).trim() : '';
    let src = String(r.source || '').toLowerCase().trim();
    if (src.includes('grizzly')) src = 'grizzlysms';
    if (src.includes('virtualsms') || src.includes('virtual_sms')) src = 'virtualsms';
    if (src.includes('gotsms') || src.includes('got_sms')) src = 'gotsms';
    if (src.includes('smsbus_rent') || src.includes('sms_bus_rent')) src = 'smsbus_rent';
    else if (src.includes('smsbus') || src.includes('sms_bus') || src.includes('sms-bus')) src = 'smsbus';

    for (const k of [
      src && cid && sid ? src + ':' + cid + ':' + sid : null,
      src && sid ? src + ':' + sid : null,
      cid && sid ? cid + ':' + sid : null
    ]) {
      if (k && svcCostUsd.has(k)) {
        const v = Number(svcCostUsd.get(k));
        if (v > 0) return v;
      }
    }
    return 0;
  }

  // ----- SMS: Server 1 + Server 2 + USA rental (gotsms) + global rental (smsbus_rent) -----
  // supplier cost ₦ = supplier USD × configured USD/NGN rate
  // profit ₦        = customer paid ₦ − supplier cost ₦
  // OTP orders end as completed; rentals stay active for the plan duration —
  // both must count once paid (exclude only cancelled / refunded / expired).
  const smsRows = (smsRes.data || []).filter((r) => {
    if (r.archived_at) return false;
    const st = String(r.status || '').toLowerCase();
    if (r.refunded === true) return false;
    if (['cancelled', 'canceled', 'refunded', 'failed'].includes(st)) return false;
    const src = String(r.source || '').toLowerCase();
    // USA real (gotsms) + global long rental (smsbus_rent)
    const isRental = src.includes('gotsms') || src.includes('smsbus_rent') ||
      (src.includes('rent') && !src.includes('grizzly'));
    if (isRental) {
      // Only count when a code/SMS was received
      const name = String(r.service_name || '');
      const gotCode =
        /sms\s*received/i.test(name) ||
        st === 'completed' ||
        st === 'complete' ||
        st === 'success';
      return gotCode;
    }
    // OTP (grizzlysms / smsbus): only successful code deliveries
    return st === 'completed' || st === 'complete' || st === 'success';
  });
  const smsPaidNgn = (r) => String(r.currency || 'NGN').toUpperCase() === 'USD' ? Number(r.price || 0) * usdToNgn : Number(r.price || 0);
  const smsAmountSpent = smsRows.reduce((s, r) => s + smsPaidNgn(r), 0);
  let smsSupplierCostNgn = 0;
  let smsMissingCost = 0;
  const smsProfit = smsRows.reduce((s, r) => {
    const paidNgn = smsPaidNgn(r);
    if (!(paidNgn > 0)) return s;

    const supplierUsd = resolveSupplierUsd(r);
    let costNgn = supplierUsd > 0 ? supplierUsd * usdToNgn : 0;
    if (!(costNgn > 0)) { smsMissingCost += 1; return s; }
    if (costNgn < 0) costNgn = 0;
    smsSupplierCostNgn += costNgn;

    return s + (paidNgn - costNgn);
  }, 0);

  // ----- LOGS (product orders): customer paid (amount) minus product supplier_price -----
  const logRows = logsRes.data || [];
  const productList = productsRes.error ? [] : (productsRes.data || []);
  const productByKey = new Map();
  const productById = new Map();
  const productByName = new Map();
  const proxyCostByOrderRef = new Map((proxyOrderRows || []).map(r => [String(r.order_ref || ''), Number(r.supplier_price_usd || 0)]));
  for (const p of productList) {
    if (p.product_key) productByKey.set(String(p.product_key), p);
    if (p.id != null) productById.set(String(p.id), p);
    if (p.name) productByName.set(String(p.name).toLowerCase(), p);
  }
  // Units sold (sum quantity). One order with qty 3 counts as 3.
  const logsOrderCount = logRows.length;
  const logsSoldCount = logRows.reduce((s, r) => s + Math.max(1, Number(r.quantity) || 1), 0);
  let logsMissingCost = 0;
  const logsAmountSpent = logRows.reduce((s, r) => s + Number(r.amount || 0), 0);
  const logsProfit = logRows.reduce((s, r) => {
    const paid = Number(r.amount || 0);
    const qty = Math.max(1, Number(r.quantity) || 1);
    const key = r.product_key || r.product_code;
    if (String(r.product_type || '').toLowerCase() === 'proxy') {
      const supplierUsd = proxyCostByOrderRef.get(String(r.order_id || '')) || 0;
      const costNgn = supplierUsd > 0 ? supplierUsd * usdToNgn : 0;
      if (!(costNgn > 0) || !Number.isFinite(costNgn)) { logsMissingCost += 1; return s; }
      return s + (paid - costNgn);
    }
    let product = null;
    if (key) product = productByKey.get(String(key));
    if (!product && r.product_id != null) product = productById.get(String(r.product_id));
    if (!product && r.product_name) product = productByName.get(String(r.product_name).toLowerCase());
    // products.supplier_price is NGN (Fadded / LogsDomain / Sujan catalog)
    const unitCost = product ? Number(product.supplier_price || 0) : 0;
    if (!(unitCost > 0) || !Number.isFinite(unitCost)) { logsMissingCost += 1; return s; }
    // amount on order rows is the line total; supplier cost scales by quantity.
    const cost = unitCost * qty;
    return s + (paid - cost);
  }, 0);

  // Booster supplier rates are stored in booster_services as USD per 1,000 units
  // (Telegram Premium is the exception: its rate is per subscription).
  const boostSupplierRates = new Map();
  const boostCatalogRows = boostSvcRes?.error ? [] : (boostSvcRes?.data || []);
  for (const service of boostCatalogRows) {
    const src = String(service.source || '').toLowerCase().trim();
    const sid = String(service.service_id || '').trim();
    const rate = Number(service.supplier_rate_usd || 0);
    if (src && sid && Number.isFinite(rate) && rate > 0) {
      boostSupplierRates.set(src + ':' + sid, {
        rate,
        premium: /telegram\s+premium/i.test(String(service.category || '') + ' ' + String(service.name || ''))
      });
    }
  }

  // Boosters: never fail the whole overview if this table is missing/empty
  let boostRows = [];
  if (boostRes.error) {
    console.warn('[overview] booster_orders:', boostRes.error.message);
    // Retry with minimal columns
    let retryQ = supabase.from('booster_orders').select('price_ngn, quantity, source, service_id, service_name, status, created_at').gte('created_at', cutoff);
    if (endAt) retryQ = retryQ.lte('created_at', endAt);
    const retry = await retryQ;
    if (!retry.error) boostRows = retry.data || [];
  } else {
    boostRows = boostRes.data || [];
  }
  boostRows = boostRows.filter(r => {
    const st = String(r.status || '').toLowerCase();
    return !['failed', 'cancelled', 'canceled', 'refunded'].includes(st);
  });
  const boostOrderCount = boostRows.length;
  const boostNetPaid = (r) => Math.max(0, Number(r.price_ngn || 0) - Number(r.refund_ngn || 0));
  const boostAmountSpent = boostRows.reduce((s, r) => s + boostNetPaid(r), 0);
  // Profit = customer paid (price_ngn) minus supplier charge.
  // Owlet status "charge" is stored in charge_usd but is often already NGN
  // (Naira panel). Only convert when the value clearly looks like USD.
  let boostSupplierCostNgn = 0;
  let boostMissingCost = 0;
  const boostProfit = boostRows.reduce((s, r) => {
    const paid = boostNetPaid(r);
    if (!(paid > 0)) return s;
    const quantity = Math.max(1, Number(r.quantity) || 1);
    const source = String(r.source || '').toLowerCase().trim();
    const serviceId = String(r.service_id || '').trim();
    const catalog = source && serviceId ? boostSupplierRates.get(source + ':' + serviceId) : null;
    const snapshotUsd = Number(r.raw && r.raw._mj_supplier_cost_usd);
    let costNgn = 0;

    // New orders carry an immutable order-time supplier-cost snapshot in raw.
    if (Number.isFinite(snapshotUsd) && snapshotUsd > 0) {
      costNgn = snapshotUsd * usdToNgn;
    } else if (catalog && catalog.rate > 0) {
      // Supplier catalogue rates are per 1,000 units, except Telegram Premium.
      const premium = catalog.premium || /telegram\s+premium/i.test(String(r.category || '') + ' ' + String(r.service_name || ''));
      const supplierUsd = premium ? catalog.rate : catalog.rate * quantity / 1000;
      costNgn = supplierUsd * usdToNgn;
    } else {
      // Legacy fallback only: old charge_usd values may be either USD or NGN.
      const charge = Number(r.charge_usd);
      if (Number.isFinite(charge) && charge > 0) {
        const asUsd = charge * usdToNgn;
        costNgn = charge < 100 && asUsd <= paid * 1.5 ? asUsd : charge;
      }
    }

    if (!(costNgn > 0) || !Number.isFinite(costNgn)) { boostMissingCost += 1; return s; }
    boostSupplierCostNgn += costNgn;
    return s + (paid - costNgn);
  }, 0);

  // MJ Mails: retail_price_ngn is the customer's NGN-equivalent charge even
  // when the wallet debit was in USD. supplier_currency 840 is USD (ISO 4217).
  const mailRows = (mailRes.data || []).filter(r => {
    const st = String(r.status || '').toLowerCase();
    return r.refunded !== true && ['completed', 'success', 'delivered'].includes(st);
  });
  const mailOrderCount = mailRows.length;
  const mailAmountSpent = mailRows.reduce((sum, r) => sum + Math.max(0, Number(r.retail_price_ngn || 0)), 0);
  let mailSupplierCostNgn = 0;
  let mailMissingCost = 0;
  const mailProfit = mailRows.reduce((sum, r) => {
    const paid = Math.max(0, Number(r.retail_price_ngn || 0));
    const supplierCost = Number(r.supplier_cost || 0);
    if (!(paid > 0)) return sum;
    if (!(supplierCost > 0) || !Number.isFinite(supplierCost)) { mailMissingCost += 1; return sum; }
    const currency = String(r.supplier_currency == null ? '' : r.supplier_currency).toUpperCase();
    const costNgn = (currency === '840' || currency === 'USD') ? supplierCost * usdToNgn : supplierCost;
    if (!(costNgn > 0) || !Number.isFinite(costNgn)) { mailMissingCost += 1; return sum; }
    mailSupplierCostNgn += costNgn;
    return sum + (paid - costNgn);
  }, 0);

  return {
    status: 200,
    body: {
      success: true,
      period,
      logs_order_count: logsOrderCount,
      logs_sold_count: logsSoldCount,
      logs_orders_missing_supplier_cost: logsMissingCost,
      logs_amount_spent: Math.round(logsAmountSpent),
      logs_profit: Math.round(logsProfit),
      sms_order_count: smsRows.length,
      sms_amount_spent: Math.round(smsAmountSpent),
      sms_profit: Math.round(smsProfit),
      sms_supplier_cost_ngn: Math.round(smsSupplierCostNgn),
      sms_fx_rate: usdToNgn,
      sms_orders_missing_supplier_cost: smsMissingCost,
      boost_order_count: boostOrderCount,
      boost_amount_spent: Math.round(boostAmountSpent),
      boost_supplier_cost_ngn: Math.round(boostSupplierCostNgn),
      boost_orders_missing_supplier_cost: boostMissingCost,
      boost_profit: Math.round(boostProfit),
      mail_order_count: mailOrderCount,
      mail_amount_spent: Math.round(mailAmountSpent),
      mail_supplier_cost_ngn: Math.round(mailSupplierCostNgn),
      mail_orders_missing_supplier_cost: mailMissingCost,
      mail_profit: Math.round(mailProfit)
    }
  };
}


// ---------- resource: secrets_status (booleans only — never secret values) ----------
function secretsStatusHandle() {
  const names = [
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'GRIZZLYSMS_API_KEY',
    'LOGSDOMAIN_API_KEY',
    'FADDED_API_KEY',
    'OWLET_API_KEY',
    'SUJAN_API_KEY',
    'POCKETFI_SECRET_KEY',
    'POCKETFI_PUBLIC_KEY',
    'POCKETFI_BUSINESS_ID',
    'POCKETFI_WEBHOOK_SECRET',
    'CRON_SECRET',
    'APP_URL',
    'SITE_URL',
  ];
  const secrets = {};
  for (const name of names) {
    const v = process.env[name];
    const prev = process.env[`${name}_PREVIOUS`];
    secrets[name] = {
      configured: !!(v && String(v).trim()),
      hasPrevious: !!(prev && String(prev).trim()),
    };
  }
  return {
    status: 200,
    body: {
      success: true,
      env: process.env.VERCEL_ENV || process.env.NODE_ENV || 'unknown',
      secrets,
      note: 'Values are never returned. Configure keys in Vercel → Settings → Environment Variables.',
    },
  };
}

// ---------- router ----------

/* ===========================================================================




 * EMAIL BROADCAST — resource: 'email_broadcast'
 *   action: 'preview' — no fields — returns { would_send, sample: [5 emails] }
 *   action: 'send'    — { subject, body } — actually sends via Resend
 *   action: 'one'     — { to, subject, body } — one customer (email or Customer ID)
 *
 * Recipients: pages through profiles (1000 at a time), keeps rows with a
 * plausible email (contains '@'), skips email_unsubscribed = true, dedupes
 * by lowercased email. Same eligibility rule the existing nudge-email system
 * in api/order.js already uses, so "who's subscribed" means one consistent
 * thing everywhere in this codebase.
 *
 * Sending: Resend batch (50) first. On Resend quota/rate-limit, switches to
 * Mailtrap for remaining recipients only. Same message is never sent twice.
 * Progress is saved so a later send continues from next_index.
 * After a real send, logs one row to notifications as "[Email] {subject}"
 * (type email_log) for the admin Recently Sent list.
 *
 * Env: RESEND_API_KEY, RESEND_FROM_EMAIL
 *      MAILTRAP_API_TOKEN (or MAILTRAP_API_KEY), MAILTRAP_FROM_EMAIL
 * ========================================================================= */

async function fetchBroadcastRecipients() {
  const seen = new Set();
  const recipients = [];
  const pageSize = 1000;
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('profiles')
      .select('email, full_name')
      .or('email_unsubscribed.is.null,email_unsubscribed.eq.false')
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;

    for (const row of data) {
      const email = String(row.email || '').trim();
      if (!email || !email.includes('@')) continue;
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      recipients.push({ email, full_name: String(row.full_name || '').trim() });
    }

    if (data.length < pageSize) break;
    from += pageSize;
  }

  return recipients;
}

function escapeHtmlForEmail(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Same brand template as the deposit-notification email (pocketfi.js) —
 * dark/light adaptive, logo, blue CTA — with the admin's plain-text body
 * dropped in (HTML-escaped, line breaks kept) instead of an amount card. */
function buildBroadcastEmailHtml({ name, subject, message, imageUrl, imageUrls }) {
  const safeName = escapeHtmlForEmail(String(name || '').trim() || 'there');
  const blocks = escapeHtmlForEmail(message || '').replace(/\r\n/g,'\n').replace(/\r/g,'\n').split(/\n{2,}/).filter(Boolean);
  const renderBlock = (block) => {
    const lines=block.split('\n').map(ln=>ln.trim()).filter(Boolean);
    const allBullets=lines.length>0&&lines.every(ln=>/^[•\-\*]\s+/.test(ln)||/^\d+[\.)]\s+/.test(ln));
    if(allBullets){
      const items=lines.map(ln=>ln.replace(/^[•\-\*]\s+/,'').replace(/^\d+[\.)]\s+/, ''))
        .map(ln=>'<li class="text-body" style="margin:0 0 8px;font-size:15px;line-height:1.55;color:#1e293b;">'+ln+'</li>').join('');
      return '<ul class="text-body" style="margin:0 0 16px;padding-left:20px;color:#1e293b;">'+items+'</ul>';
    }
    return '<p class="text-body" style="margin:0 0 14px;font-size:16px;line-height:1.65;color:#1e293b;">'+block.replace(/\n/g,'<br>')+'</p>';
  };
  const photos=(Array.isArray(imageUrls)?imageUrls:[]).filter(x=>x&&/^https:\/\//i.test(String(x.url||'')));
  if(!photos.length&&imageUrl&&/^https:\/\//i.test(String(imageUrl)))photos.push({url:imageUrl,position:'top'});
  const renderPhoto=(photo)=>'<div style="margin:22px 0;text-align:center;"><img src="'+escapeHtmlForEmail(photo.url)+'" alt="" width="560" style="display:block;width:100%;max-width:560px;height:auto;margin:0 auto;border:0;border-radius:12px;"></div>';
  let bodyHtml='';
  photos.filter(p=>p.position==='top').forEach(p=>bodyHtml+=renderPhoto(p));
  blocks.forEach((block,index)=>{
    bodyHtml+=renderBlock(block);
    photos.filter(p=>p.position==='middle'&&Number(p.after_paragraph||1)===index+1).forEach(p=>bodyHtml+=renderPhoto(p));
  });
  photos.filter(p=>p.position==='bottom'||(p.position==='middle'&&Number(p.after_paragraph||1)>blocks.length)).forEach(p=>bodyHtml+=renderPhoto(p));
  const appUrl = (process.env.APP_URL || process.env.SITE_URL || 'https://www.mjhub.store').replace(/\/$/, '');
  const year = new Date().getFullYear();
  const unsubUrl = `${appUrl}/dashboard.html?unsubscribe=1`;

  // Hardcoded absolute URL — live repo img/ (verified HTTP 200). Email clients need a full https URL.
  const LOGO_MARK = 'https://www.mjhub.store/img/IMG_3027.png';

  const WA_CHANNEL = process.env.WHATSAPP_CHANNEL_URL || 'https://chat.whatsapp.com/LVjbslHLHXh5zj7Os5plYb';
  const TG_CHANNEL = process.env.TELEGRAM_CHANNEL_URL || 'https://t.me/mj_hub_tg';
  const SUPPORT_WA = process.env.SUPPORT_WHATSAPP_URL || 'https://wa.me/2347026502927?text=Hello%20Admin%2C%20I%27ve%20a%20complain%20/%20enquiry%20on%20MJ%20Hub';

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>MJ Hub</title>
<style>
  :root { color-scheme: light dark; }
  @media (prefers-color-scheme: dark) {
    .page { background-color:#0b1220 !important; }
    .card { background-color:#111827 !important; border-color:#1e293b !important; }
    .text-body { color:#e2e8f0 !important; }
    .text-muted { color:#94a3b8 !important; }
    .text-strong { color:#f8fafc !important; }
    .accent { color:#93c5fd !important; }
    .panel { background-color:#0f172a !important; border-color:#1e293b !important; }
    .rule { border-color:#1e293b !important; }
    .btn-primary { background-color:#3b82f6 !important; color:#ffffff !important; }
    .btn-soft { background-color:#1e3a8a !important; color:#dbeafe !important; }
    .btn-outline { border-color:#3b82f6 !important; color:#93c5fd !important; }
  }
  @media (prefers-color-scheme: light) {
    .page { background-color:#e8eef8 !important; }
    .card { background-color:#ffffff !important; border-color:#dbe4f0 !important; }
    .text-body { color:#1e293b !important; }
    .text-muted { color:#64748b !important; }
    .text-strong { color:#0f172a !important; }
    .accent { color:#1d4ed8 !important; }
    .panel { background-color:#f1f5f9 !important; border-color:#e2e8f0 !important; }
    .rule { border-color:#e2e8f0 !important; }
    .btn-primary { background-color:#2563eb !important; color:#ffffff !important; }
    .btn-soft { background-color:#dbeafe !important; color:#1e3a8a !important; }
    .btn-outline { border-color:#2563eb !important; color:#1d4ed8 !important; }
  }
</style>
<!--[if mso]>
<style type="text/css">body,table,td{font-family:Arial,Helvetica,sans-serif!important;}</style>
<![endif]-->
</head>
<body class="page" style="margin:0;padding:0;background-color:#e8eef8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="page" style="background-color:#e8eef8;padding:20px 12px;">
    <tr><td align="center">
      <table role="presentation" width="560" cellspacing="0" cellpadding="0" class="card" style="max-width:560px;width:100%;background-color:#ffffff;border:1px solid #dbe4f0;border-radius:20px;overflow:hidden;">
        <!-- Single logo in brand blue header only -->
        <tr>
          <td align="center" style="padding:28px 24px 22px;background-color:#2563eb;">
            <img src="${LOGO_MARK}" alt="MJ Hub" width="88" height="88" style="display:block;margin:0 auto;width:88px;height:88px;border:0;outline:none;text-decoration:none;">
            <div style="margin-top:10px;font-size:13px;font-weight:800;letter-spacing:0.16em;color:#ffffff;">MJ HUB</div>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 28px 8px;">
            <p class="text-strong" style="margin:0 0 16px;font-size:18px;font-weight:700;color:#0f172a;">Hi ${safeName},</p>
            <div>${bodyHtml}</div>
            <p class="text-body" style="margin:20px 0 8px;font-size:16px;line-height:1.65;color:#1e293b;">Need quick support?</p>
            <p class="text-body" style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#1e293b;">If you have an issue, a question, or need help with your account, our support team is available. Use Chat with Support below, or open in-app support on your dashboard.</p>
            <p class="text-body" style="margin:0 0 6px;font-size:15px;line-height:1.6;color:#1e293b;">Thank you for choosing <strong class="accent" style="color:#1d4ed8;">MJ HUB</strong>.</p>
            <p class="text-body" style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#1e293b;">Warm regards,<br>The <strong class="accent" style="color:#1d4ed8;">MJ HUB</strong> Team</p>
          </td>
        </tr>
        <tr>
          <td style="padding:0 28px 24px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="panel" style="background-color:#f1f5f9;border:1px solid #e2e8f0;border-radius:16px;">
              <tr>
                <td align="center" style="padding:20px 16px;">
                  <p class="text-muted" style="margin:0 0 14px;font-size:14px;font-weight:700;color:#64748b;letter-spacing:0.04em;">Stay connected</p>
                  <a class="btn-soft" href="${WA_CHANNEL}" style="display:inline-block;background-color:#dbeafe;color:#1e3a8a;font-weight:700;font-size:14px;text-decoration:none;padding:12px 22px;border-radius:999px;margin:0 0 10px;">Join WhatsApp Channel</a><br>
                  <a class="btn-soft" href="${TG_CHANNEL}" style="display:inline-block;background-color:#dbeafe;color:#1e3a8a;font-weight:700;font-size:14px;text-decoration:none;padding:12px 22px;border-radius:999px;margin:0 0 10px;">Join Telegram Channel</a><br>
                  <a class="btn-outline" href="${SUPPORT_WA}" style="display:inline-block;background-color:transparent;color:#1d4ed8;font-weight:700;font-size:14px;text-decoration:none;padding:10px 22px;border-radius:999px;border:1.5px solid #2563eb;">Chat with Support</a>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td align="center" style="padding:0 28px 28px;">
            <a class="btn-primary" href="${appUrl}/dashboard.html" style="display:inline-block;background-color:#2563eb;color:#ffffff;font-weight:800;font-size:15px;text-decoration:none;padding:14px 28px;border-radius:999px;">Open MJ Hub</a>
          </td>
        </tr>
        <tr>
          <td style="padding:0 28px 28px;">
            <hr class="rule" style="border:none;border-top:1px solid #e2e8f0;margin:0 0 16px;">
            <p class="text-muted" style="margin:0;font-size:12px;line-height:1.5;color:#64748b;text-align:center;">
              You received this because you have an MJ Hub account.
              <a href="${unsubUrl}" style="color:#2563eb;text-decoration:none;">Unsubscribe</a><br>
              &copy; ${year} MJ Hub
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/** Detect free-tier / rate / quota exhaustion so we can fail over to the next provider. */
function isProviderQuotaError(status, json) {
  if (status === 429) return true;
  if (status === 402 || status === 403) return true;
  const msg = JSON.stringify(json || {}).toLowerCase();
  return /rate limit|quota|too many|monthly|daily limit|free tier|usage limit|exceeded|insufficient/i.test(msg);
}

function parseFromAddress(raw, fallbackEmail) {
  const s = String(raw || '').trim();
  const m = s.match(/^(.+?)\s*<([^>]+)>$/);
  if (m) {
    return {
      name: m[1].trim().replace(/^["']|["']$/g, '') || 'MJ Hub',
      email: m[2].trim()
    };
  }
  if (s.includes('@')) return { name: 'MJ Hub', email: s };
  return { name: 'MJ Hub', email: fallbackEmail || 'noreply@mjhub.store' };
}

/**
 * Mailtrap Bulk Stream SMTP fallback.
 * Only called after the Bulk API returns a definitive 401, so the API did
 * not accept the message and switching transport cannot duplicate delivery.
 *
 * Env:
 *   MAILTRAP_SMTP_HOST (default bulk.smtp.mailtrap.io)
 *   MAILTRAP_SMTP_PORT (default 587)
 *   MAILTRAP_SMTP_USER (default api)
 *   MAILTRAP_SMTP_PASSWORD (optional override; defaults to MAILTRAP_API_TOKEN)
 */
async function sendMailtrapBulkSmtp({ to, name, subject, html, from }) {
  const password = String(process.env.MAILTRAP_SMTP_PASSWORD || process.env.MAILTRAP_API_TOKEN || process.env.MAILTRAP_API_KEY || '').trim();
  if (!password) {
    return {
      ok: false,
      provider: 'mailtrap_smtp',
      quotaHit: false,
      error: 'Mailtrap Bulk API returned 401 Unauthorized. SMTP fallback is not configured; set MAILTRAP_SMTP_PASSWORD in Vercel.'
    };
  }

  const host = String(process.env.MAILTRAP_SMTP_HOST || 'bulk.smtp.mailtrap.io').trim();
  const port = Number(process.env.MAILTRAP_SMTP_PORT || 587);
  const user = String(process.env.MAILTRAP_SMTP_USER || 'api').trim();
  let transporter;
  try {
    const nodemailerModule = await import('nodemailer');
    const nodemailer = nodemailerModule.default || nodemailerModule;
    transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: port === 587,
      auth: { user, pass: password },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000
    });

    // Await the complete SMTP transaction before returning from this Vercel function.
    const info = await transporter.sendMail({
      from: { name: from.name || 'MJ HUB', address: from.email },
      to: name ? { name, address: to } : to,
      subject,
      html
    });
    return {
      ok: true,
      provider: 'mailtrap_smtp',
      providerMessageId: info.messageId || info.response || null,
      quotaHit: false
    };
  } catch (error) {
    // SMTP failures can occur after DATA was accepted; keep the result
    // unconfirmed rather than automatically sending a duplicate.
    return {
      ok: false,
      provider: 'mailtrap_smtp',
      quotaHit: false,
      uncertain: !Number(error?.responseCode),
      error: 'Mailtrap Bulk SMTP failed: ' + String(error?.message || error).slice(0, 1000)
    };
  } finally {
    if (transporter) {
      try { transporter.close(); } catch (_) {}
    }
  }
}

/**
 * Send one email via Resend or Mailtrap.
 * Returns { ok, provider, quotaHit, error }
 *
 * IMPORTANT: Only ONE provider is used per recipient.
 * Failover happens only when the active provider hits quota/rate limits.
 * The same message is never sent twice to the same user.
 */
async function sendOneEmail({ provider, to, name, subject, html, fromResend, fromMailtrap, resendKey, mailtrapKey, idempotencyKey }) {
  if (provider === 'resend') {
    if (!resendKey) return { ok: false, provider: 'resend', quotaHit: false, error: 'Missing RESEND_API_KEY' };
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
        },
        body: JSON.stringify({ from: fromResend, to: [to], subject, html })
      });
      const json = await resp.json().catch(() => ({}));
      if (resp.ok) return { ok: true, provider: 'resend', providerMessageId: json?.id || null, quotaHit: false };
      const quotaHit = isProviderQuotaError(resp.status, json); // Only quota/rate-limit responses may fail over.
      return { ok: false, provider: 'resend', quotaHit, error: json?.message || json?.error || String(resp.status) };
    } catch (e) {
      return { ok: false, provider: 'resend', quotaHit: false, uncertain: true, error: e.message };
    }
  }

  // Mailtrap supports separate transactional and bulk streams.
  // Promotional broadcasts must use the Bulk Sending API.
  if (provider === 'mailtrap' || provider === 'mailtrap_bulk') {
    if (!mailtrapKey) return { ok: false, provider, quotaHit: false, error: 'Missing MAILTRAP_API_TOKEN' };
    const from = parseFromAddress(
      fromMailtrap || fromResend,
      'noreply@mjhub.store'
    );
    try {
      const mailtrapEndpoint = provider === 'mailtrap_bulk'
        ? 'https://bulk.api.mailtrap.io/api/send'
        : 'https://send.api.mailtrap.io/api/send';
      const resp = await fetch(mailtrapEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${mailtrapKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: { email: from.email, name: from.name },
          to: [{ email: to, name: name || undefined }],
          subject,
          html
        })
      });
      const json = await resp.json().catch(() => ({}));
      if (resp.ok && (json.success === true || json.message_ids || resp.status === 200)) {
        return { ok: true, provider, providerMessageId: (json?.message_ids && json.message_ids[0]) || json?.message_id || null, quotaHit: false };
      }
      const errText = Array.isArray(json?.errors) ? json.errors.join('; ') : (json?.message || JSON.stringify(json) || String(resp.status));

      // A 401 is a definitive rejection, so try the separately configured
      // Bulk Stream SMTP credentials before marking the recipient failed.
      if (provider === 'mailtrap_bulk' && resp.status === 401) {
        return sendMailtrapBulkSmtp({ to, name, subject, html, from });
      }

      return {
        ok: false,
        provider,
        quotaHit: isProviderQuotaError(resp.status, json),
        uncertain: resp.status >= 500,
        error: errText
      };
    } catch (e) {
      return { ok: false, provider, quotaHit: false, uncertain: true, error: e.message };
    }
  }

  return { ok: false, provider: provider || 'unknown', quotaHit: false, error: 'Unknown email provider' };
}

/**
 * Resend batch (up to 50). On quota, returns quotaHit so caller can switch
 * to Mailtrap for the remaining recipients only (no double-send).
 */
async function sendResendBatch({ chunk, subject, message, imageUrl, imageUrls, from, apiKey }) {
  const payload = chunk.map((r) => ({
    from,
    to: [r.email],
    subject,
    html: buildBroadcastEmailHtml({ name: r.full_name, subject, message, imageUrl, imageUrls })
  }));
  try {
    const resp = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const json = await resp.json().catch(() => ({}));
    if (resp.ok && Array.isArray(json.data)) {
      return { ok: true, sent: json.data.length, failed: chunk.length - json.data.length, quotaHit: false };
    }
    return {
      ok: false,
      sent: 0,
      failed: chunk.length,
      quotaHit: true, // Definitive batch rejection: caller may retry remaining recipients via Mailtrap.
      error: json?.message || json?.error || String(resp.status)
    };
  } catch (e) {
    return { ok: false, sent: 0, failed: chunk.length, quotaHit: false, error: e.message };
  }
}


async function emailBroadcastUploadImage(body) {
 const match = String(body.image_data || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
 if (!match) return { status:400, body:{success:false,message:'Choose a valid JPG, PNG or WebP image.'} };
 const buffer = Buffer.from(match[2],'base64');
 if (!buffer.length || buffer.length > 2*1024*1024) return {status:400,body:{success:false,message:'Image must be 2 MB or smaller.'}};
 const ext = match[1] === 'image/jpeg' ? 'jpg' : match[1].split('/')[1];
 const path = 'broadcast/' + Date.now() + '-' + Math.random().toString(36).slice(2,9) + '.' + ext;
 try {
  try { await supabase.storage.createBucket('email-broadcast-assets',{public:true,fileSizeLimit:2*1024*1024}); } catch (_) {}
  const up = await supabase.storage.from('email-broadcast-assets').upload(path,buffer,{contentType:match[1],upsert:false});
  if (up.error) throw up.error;
  const pub = supabase.storage.from('email-broadcast-assets').getPublicUrl(path);
  if (!pub?.data?.publicUrl) throw new Error('Could not create public image URL');
  return {status:200,body:{success:true,url:pub.data.publicUrl}};
 } catch(e) { console.error('[email_broadcast] image upload failed',e); return {status:500,body:{success:false,message:'Photo upload failed: '+(e.message||'storage error')}}; }
}

async function emailBroadcastTest(body, admin) {
  const subject = String(body.subject || '').trim() || 'MJ Hub update';
  const message = String(body.message || body.body || '').trim();
  const imageUrl = String(body.image_url || '').trim();
  const imageUrls = Array.isArray(body.image_urls) ? body.image_urls : [];
  if (!message && !imageUrl && !imageUrls.length) return { status: 400, body: { success: false, message: 'Body or image is required' } };

  const to = String((admin && admin.email) || (admin && admin.profile && admin.profile.email) || '').trim();
  if (!to) {
    return { status: 400, body: { success: false, message: 'Your admin profile has no email. Add it on your profile first.' } };
  }

  const resendKey = process.env.RESEND_API_KEY;
  const mailtrapKey = process.env.MAILTRAP_API_TOKEN || process.env.MAILTRAP_API_KEY;
  const fromResend = process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ Hub <onboarding@resend.dev>';
  const fromMailtrap =
    process.env.MAILTRAP_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ Hub <noreply@mjhub.store>';

  if (!resendKey && !mailtrapKey) {
    return {
      status: 500,
      body: {
        success: false,
        message: 'Missing email keys. Set RESEND_API_KEY and/or MAILTRAP_API_TOKEN in Vercel env'
      }
    };
  }

  const html = buildBroadcastEmailHtml({
    name: (admin && admin.profile && admin.profile.full_name) || 'Admin',
    subject,
    message,
    imageUrl,
    imageUrls
  });

  // Prefer order: Resend → Mailtrap (only one succeeds)
  const chain = [];
  if (resendKey) chain.push('resend');
  if (mailtrapKey) chain.push('mailtrap_bulk');

  let result = { ok: false, error: 'No provider' };
  for (const provider of chain) {
    result = await sendOneEmail({
      provider,
      to,
      name: 'Admin',
      subject,
      html,
      fromResend,
      fromMailtrap,
      resendKey,
      mailtrapKey
    });
    if (result.ok) break;
    if (!result.quotaHit) break; // real error — stop
    // quota hit → try next provider
  }

  if (!result.ok) {
    return {
      status: 500,
      body: { success: false, message: 'Test send failed: ' + (result.error || 'unknown'), provider: result.provider }
    };
  }
  return { status: 200, body: { success: true, sent: 1, to, provider: result.provider } };
}

/**
 * One-off email to a single customer (by email or customer_id).
 * Same Resend → Mailtrap path. Never double-sends.
 */
async function emailBroadcastOne(body) {
  const subject = String(body.subject || '').trim() || 'MJ Hub update';
  const message = String(body.message || body.body || '').trim();
  const imageUrl = String(body.image_url || '').trim();
  const imageUrls = Array.isArray(body.image_urls) ? body.image_urls : [];
  if (!message && !imageUrl && !imageUrls.length) return { status: 400, body: { success: false, message: 'Body or image is required' } };

  let to = String(body.to || body.email || '').trim();
  let name = String(body.name || body.full_name || '').trim();

  if (!to && body.customer_id) {
    const { data: prof } = await supabase
      .from('profiles')
      .select('email, full_name')
      .eq('customer_id', String(body.customer_id).trim())
      .maybeSingle();
    if (prof?.email) {
      to = prof.email;
      name = name || prof.full_name || '';
    }
  }

  if (!to || !to.includes('@')) {
    return { status: 400, body: { success: false, message: 'Valid recipient email or customer_id required' } };
  }

  const resendKey = process.env.RESEND_API_KEY;
  const mailtrapKey = process.env.MAILTRAP_API_TOKEN || process.env.MAILTRAP_API_KEY;
  const fromResend = process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ Hub <onboarding@resend.dev>';
  const fromMailtrap =
    process.env.MAILTRAP_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ Hub <noreply@mjhub.store>';

  if (!resendKey && !mailtrapKey) {
    return {
      status: 500,
      body: { success: false, message: 'Missing RESEND_API_KEY and MAILTRAP_API_TOKEN' }
    };
  }

  const html = buildBroadcastEmailHtml({ name: name || 'there', subject, message, imageUrl, imageUrls });
  const prefer = resendKey ? 'resend' : 'mailtrap';
  let result = await sendOneEmail({
    provider: prefer,
    to,
    name,
    subject,
    html,
    fromResend,
    fromMailtrap,
    resendKey,
    mailtrapKey
  });
  // Only switch if quota was the reason
  if (!result.ok && result.quotaHit && prefer === 'resend' && mailtrapKey) {
    result = await sendOneEmail({
      provider: 'mailtrap',
      to,
      name,
      subject,
      html,
      fromResend,
      fromMailtrap,
      resendKey,
      mailtrapKey
    });
  }
  if (!result.ok) {
    return {
      status: 500,
      body: { success: false, message: 'Send failed: ' + (result.error || 'unknown'), provider: result.provider }
    };
  }
  return { status: 200, body: { success: true, sent: 1, to, provider: result.provider } };
}

async function emailBroadcastPreview() {
  try {
    const recipients = await fetchBroadcastRecipients();
    return {
      status: 200,
      body: {
        success: true,
        total: recipients.length,
        sample: recipients.slice(0, 5).map((r) => r.email),
        providers: {
          resend: !!process.env.RESEND_API_KEY,
          mailtrap: !!(process.env.MAILTRAP_API_TOKEN || process.env.MAILTRAP_API_KEY)
        }
      }
    };
  } catch (e) {
    return { status: 500, body: { success: false, message: 'Could not load recipients: ' + e.message } };
  }
}

/**
 * Full broadcast with Resend → Mailtrap failover and resume.
 *
 * How failover works (no double-send):
 * - Starts on Resend (batch of 50).
 * - If Resend returns quota/rate-limit, switches to Mailtrap for the
 *   *remaining* recipients only. Already-sent recipients are never retried.
 * - Progress is saved so a later send continues from next_index.
 */

async function updateEmailCampaignCounts(campaignId) {
  const { data: rows, error } = await supabase
    .from('email_broadcast_recipients')
    .select('status')
    .eq('campaign_id', campaignId);
  if (error) throw new Error(error.message);
  const counts = { pending: 0, sending: 0, sent: 0, failed: 0, unknown: 0, unsubscribed: 0 };
  for (const row of rows || []) counts[row.status] = (counts[row.status] || 0) + 1;
  const total = (rows || []).length;
  const finished = counts.pending === 0 && counts.sending === 0;
  const status = finished
    ? (counts.failed || counts.unknown ? 'partial' : 'completed')
    : 'sending';
  const { error: updateError } = await supabase.from('email_broadcast_campaigns').update({
    status,
    recipient_total: total,
    sent_count: counts.sent,
    failed_count: counts.failed,
    unknown_count: counts.unknown,
    updated_at: new Date().toISOString()
  }).eq('id', campaignId);
  if (updateError) throw new Error(updateError.message);
  return { total, ...counts, status };
}

async function processEmailCampaign(campaignId, mode = 'pending') {
  const { data: campaign, error: campaignError } = await supabase
    .from('email_broadcast_campaigns').select('*').eq('id', campaignId).maybeSingle();
  if (campaignError || !campaign) throw new Error(campaignError?.message || 'Campaign not found.');

  // A worker may terminate after claiming a recipient. Never resend that recipient blindly:
  // after 15 minutes, convert the abandoned claim to unknown for provider-side reconciliation.
  const staleBefore = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const { error: staleError } = await supabase
    .from('email_broadcast_recipients')
    .update({
      status: 'unknown',
      error: 'Worker stopped after claiming this recipient. Delivery is unconfirmed; check the provider before any manual retry.',
      updated_at: new Date().toISOString()
    })
    .eq('campaign_id', campaignId)
    .eq('status', 'sending')
    .lt('last_attempt_at', staleBefore);
  if (staleError) throw new Error(staleError.message);

  const allowed = mode === 'failed' ? ['failed'] : ['pending'];
  const { data: batch, error } = await supabase
    .from('email_broadcast_recipients')
    .select('*')
    .eq('campaign_id', campaignId)
    .in('status', allowed)
    .order('created_at', { ascending: true })
    .limit(40);
  if (error) throw new Error(error.message);

  const resendKey = process.env.RESEND_API_KEY;
  const mailtrapKey = process.env.MAILTRAP_API_TOKEN || process.env.MAILTRAP_API_KEY;
  const fromResend = process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ Hub <onboarding@resend.dev>';
  const fromMailtrap = process.env.MAILTRAP_FROM_EMAIL || process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM || 'MJ Hub <noreply@mjhub.store>';
  if (!resendKey && !mailtrapKey) throw new Error('Missing RESEND_API_KEY and MAILTRAP_API_TOKEN.');

  let processed = 0;
  for (const recipient of batch || []) {
    // Claim the row before contacting a provider. Concurrent requests cannot both send it.
    const { data: claimed, error: claimError } = await supabase
      .from('email_broadcast_recipients')
      .update({
        status: 'sending',
        attempt_count: Number(recipient.attempt_count || 0) + 1,
        last_attempt_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        error: null
      })
      .eq('id', recipient.id)
      .in('status', allowed)
      .select('id')
      .maybeSingle();
    if (claimError) throw new Error(claimError.message);
    if (!claimed) continue;

    const html = buildBroadcastEmailHtml({
      name: recipient.full_name,
      subject: campaign.subject,
      message: campaign.message,
      imageUrls: Array.isArray(campaign.image_urls) ? campaign.image_urls : []
    });
    const stableKey = 'mjhub-' + campaignId + '-' + recipient.id;
    let result = await sendOneEmail({
      provider: resendKey ? 'resend' : 'mailtrap_bulk',
      to: recipient.email,
      name: recipient.full_name,
      subject: campaign.subject,
      html,
      fromResend,
      fromMailtrap,
      resendKey,
      mailtrapKey,
      idempotencyKey: stableKey
    });

    // Only a definitive provider rejection permits failover. Network/timeout
    // outcomes remain unknown to prevent an accidental duplicate.
    if (!result.ok && result.quotaHit && resendKey && mailtrapKey && !result.uncertain) {
      result = await sendOneEmail({
        provider: 'mailtrap_bulk',
        to: recipient.email,
        name: recipient.full_name,
        subject: campaign.subject,
        html,
        fromResend,
        fromMailtrap,
        resendKey,
        mailtrapKey
      });
    }

    const nextStatus = result.ok ? 'sent' : (result.uncertain ? 'unknown' : 'failed');
    const { error: saveError } = await supabase
      .from('email_broadcast_recipients')
      .update({
        status: nextStatus,
        provider: result.provider || null,
        provider_message_id: result.providerMessageId || null,
        error: result.ok ? null : String(result.error || 'Provider rejected the message').slice(0, 2000),
        sent_at: result.ok ? new Date().toISOString() : null,
        updated_at: new Date().toISOString()
      })
      .eq('id', recipient.id);
    if (saveError) throw new Error(saveError.message);
    processed += 1;
    if (processed < (batch || []).length) await new Promise(resolve => setTimeout(resolve, 200));
  }

  const counts = await updateEmailCampaignCounts(campaignId);
  return { processed, ...counts };
}

async function emailBroadcastCampaigns() {
  const { data, error } = await supabase
    .from('email_broadcast_campaigns')
    .select('id,subject,status,recipient_total,sent_count,failed_count,unknown_count,created_at,updated_at')
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) return { status: 500, body: { success: false, message: error.message } };
  return { status: 200, body: { success: true, campaigns: data || [] } };
}

async function emailBroadcastRetry(body) {
  const campaignId = String(body.campaign_id || '').trim();
  if (!campaignId) return { status: 400, body: { success: false, message: 'campaign_id is required.' } };
  try {
    const result = await processEmailCampaign(campaignId, body.retry_failed ? 'failed' : 'pending');
    return { status: 200, body: { success: true, campaign_id: campaignId, ...result } };
  } catch (e) {
    return { status: 500, body: { success: false, message: e.message || 'Campaign retry failed.' } };
  }
}

async function emailBroadcastSend(body, admin) {
  const subject = String(body.subject || '').trim() || 'MJ Hub update';
  const message = String(body.message || body.body || '').trim();
  const imageUrl = String(body.image_url || '').trim();
  const imageUrls = Array.isArray(body.image_urls) ? body.image_urls : [];
  if (!message && !imageUrl && !imageUrls.length) return { status: 400, body: { success: false, message: 'Body or image is required' } };

  let recipients;
  try { recipients = await fetchBroadcastRecipients(); }
  catch (e) { return { status: 500, body: { success: false, message: 'Could not load recipients: ' + e.message } }; }

  const { data: campaign, error: campaignError } = await supabase
    .from('email_broadcast_campaigns')
    .insert({
      subject,
      message,
      image_urls: imageUrls.length ? imageUrls : (imageUrl ? [{ url: imageUrl, position: 'top' }] : []),
      status: 'queued',
      recipient_total: recipients.length,
      created_by: admin?.adminId || null
    })
    .select('*')
    .single();
  if (campaignError || !campaign) return { status: 500, body: { success: false, message: campaignError?.message || 'Could not create campaign.' } };

  const rows = recipients.map(r => ({
    campaign_id: campaign.id,
    email: r.email,
    email_normalized: r.email.toLowerCase(),
    full_name: r.full_name || '',
    status: 'pending'
  }));
  for (let offset = 0; offset < rows.length; offset += 500) {
    const { error: insertError } = await supabase.from('email_broadcast_recipients').insert(rows.slice(offset, offset + 500));
    if (insertError) {
      await supabase.from('email_broadcast_campaigns').update({ status: 'failed', updated_at: new Date().toISOString() }).eq('id', campaign.id);
      return { status: 500, body: { success: false, campaign_id: campaign.id, message: 'Campaign was created but its recipient snapshot could not be saved: ' + insertError.message } };
    }
  }

  try {
    const result = await processEmailCampaign(campaign.id, 'pending');
    return {
      status: 200,
      body: {
        success: true,
        campaign_id: campaign.id,
        sent: result.sent,
        failed: result.failed,
        unknown: result.unknown,
        pending: result.pending,
        total: result.total,
        status: result.status,
        message: result.pending ? 'First batch processed. Use Continue to send the remaining recipients.' : 'Campaign processing finished.'
      }
    };
  } catch (e) {
    await updateEmailCampaignCounts(campaign.id).catch(() => {});
    return { status: 500, body: { success: false, campaign_id: campaign.id, message: e.message || 'Campaign processing failed.' } };
  }
}

async function saveBroadcastProgress({ subject, message, next_index, sent, failed, provider }) {
  try {
    // Keep a single latest progress row: delete old then insert
    await supabase.from('notifications').delete().eq('type', 'email_broadcast_progress');
    await supabase.from('notifications').insert({
      user_id: null,
      title: `[Email progress] ${subject}`,
      body: JSON.stringify({ subject, message, next_index, sent, failed, provider, updated_at: new Date().toISOString() }),
      type: 'email_broadcast_progress'
    });
  } catch (e) {
    console.warn('[email_broadcast] progress save failed', e.message);
  }
}


/** ---- Web Push (phone lock-screen notifications for installed PWA) ---- */
async function requireUser(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { ok: false, status: 401, message: 'Sign in required' };
  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return { ok: false, status: 401, message: 'Invalid session' };
  return { ok: true, user };
}

function getVapidKeys() {
  const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = (process.env.VAPID_SUBJECT || 'mailto:support@mjhub.store').trim();
  return { publicKey, privateKey, subject };
}

async function pushVapidPublic() {
  const { publicKey } = getVapidKeys();
  if (!publicKey) {
    return { status: 503, body: { success: false, message: 'Push not configured. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY in Vercel env.' } };
  }
  return { status: 200, body: { success: true, publicKey } };
}

async function pushSubscribe(req, body) {
  // Device subscriptions are independent of login state. If a bearer token is
  // supplied, validate it and attach the device to that account; otherwise
  // store an anonymous device subscription.
  let userId = null;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return { status: 401, body: { success: false, message: 'Invalid session' } };
    userId = user.id;
  }
  const endpoint = String(body.endpoint || '').trim();
  const keys = body.keys || {};
  const p256dh = String(keys.p256dh || body.p256dh || '').trim();
  const auth = String(keys.auth || body.auth || '').trim();
  if (!endpoint || !p256dh || !auth) {
    return { status: 400, body: { success: false, message: 'endpoint and keys.p256dh / keys.auth required' } };
  }
  const requestedAppId = ['main', 'admin_support'].includes(String(body.app_id || 'main')) ? String(body.app_id || 'main') : 'main';
  if (requestedAppId === 'admin_support') {
    if (!userId) return { status: 401, body: { success: false, message: 'Admin sign-in required for admin alerts' } };
    const { data: profile, error: profileError } = await supabase.from('profiles').select('is_admin').eq('id', userId).maybeSingle();
    const isAdmin = !profileError && profile && (profile.is_admin === true || profile.is_admin === 1 || profile.is_admin === '1' || String(profile.is_admin).toLowerCase() === 'true');
    if (!isAdmin) return { status: 403, body: { success: false, message: 'Admin access required for admin alerts' } };
  }

  // A signed-out page refresh may re-check an existing main-app subscription.
  // Preserve its account owner instead of overwriting user_id with NULL.
  let existingOwnerId = null;
  if (!userId) {
    const { data: existingSubscription, error: existingError } = await supabase
      .from('push_subscriptions').select('user_id, app_id').eq('endpoint', endpoint).maybeSingle();
    if (existingError) return { status: 500, body: { success: false, message: existingError.message } };
    if (existingSubscription && existingSubscription.app_id === requestedAppId) {
      existingOwnerId = existingSubscription.user_id || null;
    }
  }
  const row = {
    user_id: userId || existingOwnerId,
    app_id: requestedAppId,
    endpoint,
    p256dh,
    auth,
    user_agent: String(body.user_agent || '').slice(0, 400) || null,
    updated_at: new Date().toISOString()
  };
  const { error } = await supabase.from('push_subscriptions').upsert(row, { onConflict: 'endpoint' });
  if (error) {
    return { status: 500, body: { success: false, message: error.message + (/relation|does not exist/i.test(error.message) ? ' — run push_subscriptions SQL first' : '') } };
  }
  return { status: 200, body: { success: true } };
}

async function pushUnsubscribe(req, body) {
  const endpoint = String(body.endpoint || '').trim();
  if (!endpoint) return { status: 400, body: { success: false, message: 'endpoint required' } };
  // The push endpoint is an unguessable browser-issued capability URL.
  // Permit signed-out devices to remove their own subscription.
  await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint);
  return { status: 200, body: { success: true } };
}

async function pushSend(body) {
  const { publicKey, privateKey, subject } = getVapidKeys();
  if (!publicKey || !privateKey) {
    return { status: 503, body: { success: false, message: 'VAPID keys not set on server' } };
  }
  let webpush;
  try {
    webpush = (await import('web-push')).default;
  } catch (e) {
    return { status: 500, body: { success: false, message: 'web-push package missing — add dependency and redeploy' } };
  }
  webpush.setVapidDetails(subject, publicKey, privateKey);

  // Lagos Life style: real title + body. Never default title to "MJ HUB" (looks like MJ HUB from MJ HUB).
  let title = String(body.title || '').trim().slice(0, 80);
  if (!title || /^mj\s*hub$/i.test(title)) title = 'Update';
  const msgBody = String(body.body || body.message || 'You have a new update on MJ HUB. Log in to your dashboard.').slice(0, 200);
  const url = String(body.url || '/dashboard.html').slice(0, 300);
  const payload = JSON.stringify({ title, body: msgBody, url, icon: '/img/IMG_3027.png' });

  let q = supabase.from('push_subscriptions').select('id, endpoint, p256dh, auth, user_id')
    .or('app_id.eq.main,app_id.is.null');
  if (body.user_id) q = q.eq('user_id', body.user_id);
  const { data: subs, error } = await q.limit(2000);
  if (error) return { status: 500, body: { success: false, message: error.message } };
  if (!subs || !subs.length) {
    return { status: 200, body: { success: true, sent: 0, failed: 0, message: 'No push subscribers yet' } };
  }

  let sent = 0, failed = 0;
  const stale = [];
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        payload,
        { TTL: 60 * 60 * 12 }
      );
      sent++;
    } catch (e) {
      failed++;
      const code = e?.statusCode || e?.status;
      if (code === 404 || code === 410) stale.push(s.id);
    }
  }
  if (stale.length) {
    try { await supabase.from('push_subscriptions').delete().in('id', stale); } catch (_) {}
  }
  return { status: 200, body: { success: true, sent, failed, total: subs.length } };
}


// ---------- resource: coupon ----------
function normCouponCode(code) {
  return String(code || '').trim().toUpperCase().replace(/\s+/g, '');
}

async function couponListHandle() {
  const { data, error } = await supabase
    .from('coupons')
    .select('*')
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return { status: 400, body: { success: false, message: error.message } };

  const ids = (data || []).map((c) => c.id).filter(Boolean);
  let counts = {};
  if (ids.length) {
    const { data: reds } = await supabase
      .from('coupon_redemptions')
      .select('coupon_id')
      .in('coupon_id', ids);
    (reds || []).forEach((r) => {
      const k = r.coupon_id;
      counts[k] = (counts[k] || 0) + 1;
    });
  }
  const rows = (data || []).map((c) => ({
    ...c,
    redemption_count: counts[c.id] || 0
  }));
  return { status: 200, body: { success: true, data: rows } };
}

function couponAudiencePayload(body) {
  const audience = String(body.audience_type || 'all').toLowerCase();
  if (!['all', 'new_users'].includes(audience)) {
    return { error: 'Choose All Users or New Users Only' };
  }
  if (audience === 'all') {
    return { value: {
      audience_type: 'all',
      registration_window_type: null,
      registration_days: null,
      registration_start_at: null,
      registration_end_at: null
    } };
  }

  const mode = String(body.registration_window_type || '').toLowerCase();
  if (mode === 'rolling') {
    const days = Number(body.registration_days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      return { error: 'Rolling registration window must be between 1 and 3650 days' };
    }
    return { value: {
      audience_type: 'new_users',
      registration_window_type: 'rolling',
      registration_days: days,
      registration_start_at: null,
      registration_end_at: null
    } };
  }
  if (mode === 'fixed') {
    const start = new Date(String(body.registration_start_date || '') + 'T00:00:00.000+01:00');
    const end = new Date(String(body.registration_end_date || '') + 'T23:59:59.999+01:00');
    if (!body.registration_start_date || !body.registration_end_date ||
        Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
      return { error: 'Choose a valid registration start and end date' };
    }
    return { value: {
      audience_type: 'new_users',
      registration_window_type: 'fixed',
      registration_days: null,
      registration_start_at: start.toISOString(),
      registration_end_at: end.toISOString()
    } };
  }
  return { error: 'Choose a rolling window or fixed registration dates' };
}

async function couponCreateHandle(body) {
  const code = normCouponCode(body.code);
  if (!code || code.length < 3) {
    return { status: 400, body: { success: false, message: 'Code must be at least 3 characters' } };
  }

  const percent = body.percent_off != null && body.percent_off !== '' ? Number(body.percent_off) : null;
  const amount = body.amount_off_ngn != null && body.amount_off_ngn !== '' ? Number(body.amount_off_ngn) : null;
  if ((percent == null || !(percent > 0)) && (amount == null || !(amount > 0))) {
    return { status: 400, body: { success: false, message: 'Set a % discount or a fixed ₦ amount' } };
  }
  if (percent != null && (percent <= 0 || percent > 100)) {
    return { status: 400, body: { success: false, message: '% discount must be between 1 and 100' } };
  }

  const days = body.days_valid != null && body.days_valid !== '' ? Number(body.days_valid) : null;
  let starts_at = body.starts_at ? new Date(body.starts_at) : new Date();
  let ends_at = null;
  if (body.ends_at) ends_at = new Date(body.ends_at);
  else if (days != null && days > 0) {
    ends_at = new Date(starts_at.getTime() + days * 24 * 60 * 60 * 1000);
  }

  const audience = couponAudiencePayload(body);
  if (audience.error) return { status: 400, body: { success: false, message: audience.error } };

  const row = {
    ...audience.value,
    code,
    percent_off: percent != null && percent > 0 ? percent : null,
    amount_off_ngn: amount != null && amount > 0 ? amount : null,
    min_order_ngn: body.min_order_ngn != null && body.min_order_ngn !== '' ? Number(body.min_order_ngn) : 0,
    max_uses: body.max_uses != null && body.max_uses !== '' ? Number(body.max_uses) : null,
    max_uses_per_user: body.max_uses_per_user != null && body.max_uses_per_user !== ''
      ? Number(body.max_uses_per_user)
      : null,
    starts_at: starts_at.toISOString(),
    ends_at: ends_at ? ends_at.toISOString() : null,
    active: body.active === false || body.active === 'false' ? false : true,
    applies_to: (body.applies_to || 'logs').toString().toLowerCase()
  };

  const { data, error } = await supabase.from('coupons').insert(row).select('*').maybeSingle();
  if (error) {
    const msg = /duplicate|unique/i.test(error.message)
      ? 'That code already exists'
      : error.message;
    return { status: 400, body: { success: false, message: msg } };
  }
  return { status: 200, body: { success: true, data } };
}

async function couponUpdateHandle(body) {
  const id = body.id;
  if (!id) return { status: 400, body: { success: false, message: 'Coupon id required' } };

  const payload = {};
  if (['audience_type', 'registration_window_type', 'registration_days', 'registration_start_date', 'registration_end_date'].some((key) => body[key] !== undefined)) {
    const audience = couponAudiencePayload(body);
    if (audience.error) return { status: 400, body: { success: false, message: audience.error } };
    Object.assign(payload, audience.value);
  }
  if (body.active !== undefined) payload.active = !!body.active;
  if (body.code != null && String(body.code).trim()) payload.code = normCouponCode(body.code);
  if (body.percent_off !== undefined) {
    payload.percent_off = body.percent_off === '' || body.percent_off == null ? null : Number(body.percent_off);
  }
  if (body.amount_off_ngn !== undefined) {
    payload.amount_off_ngn = body.amount_off_ngn === '' || body.amount_off_ngn == null ? null : Number(body.amount_off_ngn);
  }
  if (body.min_order_ngn !== undefined) payload.min_order_ngn = Number(body.min_order_ngn) || 0;
  if (body.max_uses !== undefined) {
    payload.max_uses = body.max_uses === '' || body.max_uses == null ? null : Number(body.max_uses);
  }
  if (body.max_uses_per_user !== undefined) {
    payload.max_uses_per_user = body.max_uses_per_user === '' || body.max_uses_per_user == null
      ? null
      : Number(body.max_uses_per_user);
  }
  if (body.applies_to != null) payload.applies_to = String(body.applies_to).toLowerCase();
  if (body.starts_at) payload.starts_at = new Date(body.starts_at).toISOString();
  if (body.ends_at !== undefined) {
    payload.ends_at = body.ends_at ? new Date(body.ends_at).toISOString() : null;
  }
  if (body.days_valid != null && body.days_valid !== '') {
    const days = Number(body.days_valid);
    if (days > 0) {
      const start = payload.starts_at ? new Date(payload.starts_at) : new Date();
      payload.ends_at = new Date(start.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
      if (!payload.starts_at) payload.starts_at = start.toISOString();
    }
  }

  if (!Object.keys(payload).length) {
    return { status: 400, body: { success: false, message: 'Nothing to update' } };
  }

  const { data, error } = await supabase
    .from('coupons')
    .update(payload)
    .eq('id', id)
    .is('deleted_at', null)
    .select('*')
    .maybeSingle();
  if (error) return { status: 400, body: { success: false, message: error.message } };
  return { status: 200, body: { success: true, data } };
}

async function couponDeleteHandle(body) {
  const id = body.id;
  if (!id) return { status: 400, body: { success: false, message: 'Coupon id required' } };
  // Archive instead of hard-delete so redemption history keeps its FK reference.
  const { data, error } = await supabase
    .from('coupons')
    .update({ active: false, deleted_at: new Date().toISOString() })
    .eq('id', id)
    .is('deleted_at', null)
    .select('id')
    .maybeSingle();
  if (error) return { status: 400, body: { success: false, message: error.message } };
  if (!data) return { status: 404, body: { success: false, message: 'Coupon not found or already archived' } };
  return { status: 200, body: { success: true } };
}

async function couponExtendHandle(body) {
  const id = body.id;
  if (!id) return { status: 400, body: { success: false, message: 'Coupon id required' } };
  const requested = new Date(body.ends_at);
  if (!body.ends_at || Number.isNaN(requested.getTime())) {
    return { status: 400, body: { success: false, message: 'A valid new expiry date is required' } };
  }
  const { data: current, error: readError } = await supabase
    .from('coupons').select('id, ends_at').eq('id', id).is('deleted_at', null).maybeSingle();
  if (readError) return { status: 400, body: { success: false, message: readError.message } };
  if (!current) return { status: 404, body: { success: false, message: 'Coupon not found' } };
  if (current.ends_at && requested.getTime() <= new Date(current.ends_at).getTime()) {
    return { status: 400, body: { success: false, message: 'New expiry must be later than the current expiry' } };
  }
  if (requested.getTime() <= Date.now()) {
    return { status: 400, body: { success: false, message: 'New expiry must be in the future' } };
  }
  const { data, error } = await supabase.from('coupons')
    .update({ ends_at: requested.toISOString(), active: true })
    .eq('id', id).is('deleted_at', null).select('*').maybeSingle();
  if (error) return { status: 400, body: { success: false, message: error.message } };
  return { status: 200, body: { success: true, data } };
}


/**
 * Self-service account deletion. This route is deliberately separate from
 * admin authorization: the caller may delete only the account identified
 * by their own verified Bearer token.
 */
async function selfServiceAccountDelete(req, res, body) {
  if (body.confirm !== 'DELETE') {
    return res.status(400).json({ success: false, message: 'Type DELETE to confirm account removal' });
  }

  const rl = rateLimit(req, { limit: 5, windowMs: 15 * 60_000, suffix: 'self-delete-account' });
  applyRateLimitHeaders(res, rl);
  if (!rl.ok) return res.status(429).json({ success: false, message: rl.message });

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ success: false, message: 'Not signed in' });

  const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !user) return res.status(401).json({ success: false, message: 'Invalid or expired session' });

  try {
    const storageCleanup = await deleteUserStorageObjects(supabase, user.id);

    const { error: unlinkErr } = await supabase.from('profiles')
      .update({ referred_by: null }).eq('referred_by', user.id);
    if (unlinkErr) {
      return res.status(500).json({ success: false, message: 'Could not unlink referral records: ' + unlinkErr.message });
    }

    const { error: earningsErr } = await supabase.from('referral_earnings')
      .delete().or(`referrer_id.eq.${user.id},referee_id.eq.${user.id}`);
    if (earningsErr) {
      return res.status(500).json({ success: false, message: 'Could not remove referral records: ' + earningsErr.message });
    }

    // Delete credentials first so a partial failure cannot leave a deleted
    // profile with a still-authenticatable account.
    const { error: authDeleteError } = await supabase.auth.admin.deleteUser(user.id);
    if (authDeleteError) {
      return res.status(500).json({ success: false, message: 'Could not delete account credentials: ' + authDeleteError.message });
    }

    const { error: profileError } = await supabase.from('profiles').delete().eq('id', user.id);
    if (profileError) {
      console.error('admin self-delete: Auth user deleted but profile cleanup failed', profileError);
      return res.status(500).json({
        success: false, auth_deleted: true,
        message: 'Your login account was deleted, but profile cleanup failed: ' + profileError.message
      });
    }

    return res.status(200).json({ success: true, storage_objects_removed: storageCleanup.removed });
  } catch (err) {
    console.error('self account deletion error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
}


async function supportPushTest(req) {
  const authHeader = String(req.headers.authorization || req.headers.Authorization || '').trim();
  const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) return { status: 401, body: { success: false, message: 'Admin sign-in required' } };
  const { data: authData, error: authError } = await supabase.auth.getUser(token);
  const user = authData && authData.user;
  if (authError || !user) return { status: 401, body: { success: false, message: 'Invalid admin session' } };
  const { data: profile, error: profileError } = await supabase.from('profiles').select('is_admin').eq('id', user.id).maybeSingle();
  const isAdmin = !profileError && profile && (profile.is_admin === true || profile.is_admin === 1 || profile.is_admin === '1' || String(profile.is_admin).toLowerCase() === 'true');
  if (!isAdmin) return { status: 403, body: { success: false, message: 'Admin access required' } };
  const delivery = await sendPushToUser(supabase, user.id, {
    appId: 'admin_support',
    title: 'MJ HUB admin push test',
    body: 'Admin support notifications are reaching this device.',
    url: '/admin-support.html',
    type: 'admin_support_test',
    tag: 'mjhub-admin-push-test-' + Date.now(),
    skipInApp: true
  });
  const sent = Number(delivery && delivery.sent || 0);
  console.info('[support-push] admin-self-test', { sent, failed: delivery && delivery.failed || 0, skipped: delivery && delivery.skipped || 0, reason: delivery && delivery.reason || null });
  return {
    status: sent > 0 ? 200 : 503,
    body: {
      success: sent > 0,
      message: sent > 0 ? 'Test notification sent to this admin device.' : 'The browser subscription exists, but the push provider did not accept the test notification.',
      delivery
    }
  };
}

async function supportMessagePush(req, body) {
  const authHeader = String(req.headers.authorization || req.headers.Authorization || '');
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return { status: 401, body: { success: false, message: 'Sign in required' } };
  const { data: authData, error: authError } = await supabase.auth.getUser(token);
  const user = authData && authData.user;
  if (authError || !user) return { status: 401, body: { success: false, message: 'Invalid session' } };
  const messageId = String(body.message_id || '').trim();
  if (!messageId) return { status: 400, body: { success: false, message: 'message_id is required' } };
  console.info('[support-push] request received', { messageId, callerId: user.id });
  const { data: message, error: messageError } = await supabase.from('support_messages').select('id,ticket_id,sender_id,sender_type,body').eq('id', messageId).maybeSingle();
  if (messageError || !message) {
    console.warn('[support-push] message lookup failed', { messageId, error: messageError && messageError.message });
    return { status: 404, body: { success: false, message: 'Support message not found' } };
  }
  const { data: ticket, error: ticketError } = await supabase.from('support_tickets').select('id,user_id,customer_id').eq('id', message.ticket_id).maybeSingle();
  if (ticketError || !ticket) {
    console.warn('[support-push] ticket lookup failed', { messageId, ticketId: message.ticket_id, error: ticketError && ticketError.message });
    return { status: 404, body: { success: false, message: 'Support conversation not found' } };
  }
  if (String(message.sender_id || '') !== String(user.id)) {
    console.warn('[support-push] sender mismatch', { messageId, callerId: user.id, senderId: message.sender_id });
    return { status: 403, body: { success: false, message: 'Message sender does not match the signed-in account' } };
  }
  const senderType = String(message.sender_type || '').toLowerCase();
  const preview = String(message.body || '').replace(/\s+/g, ' ').trim().slice(0, 110);
  if ((senderType === 'user' || senderType === 'customer' || senderType === 'system') && String(ticket.user_id) === String(user.id)) {
    const deepLink = '/admin-support.html?ticket=' + encodeURIComponent(ticket.id) + '&message=' + encodeURIComponent(messageId);
    const delivery = await sendPushToAdmins(supabase, { title: 'New customer support message', body: (ticket.customer_id ? ticket.customer_id + ': ' : '') + (preview || 'A customer needs support.'), url: deepLink, type: 'admin_support_message', tag: 'support-' + ticket.id });
    const pushSent = Number(delivery && delivery.sent || 0);
    console.info('[support-push] customer-to-admins', { messageId, senderType, delivery });
    return {
      status: pushSent > 0 ? 200 : 503,
      body: {
        success: pushSent > 0,
        message: pushSent > 0 ? 'Admin push accepted by the push provider' : 'Support message was saved, but admin push delivery failed',
        audience: 'admins',
        delivery
      }
    };
  }
  if (['admin','agent','staff','support'].includes(senderType)) {
    const { data: profile } = await supabase.from('profiles').select('is_admin').eq('id', user.id).maybeSingle();
    const isAdmin = profile && (profile.is_admin === true || profile.is_admin === 1 || profile.is_admin === '1' || String(profile.is_admin).toLowerCase() === 'true');
    if (!isAdmin) return { status: 403, body: { success: false, message: 'Admin access required' } };
    const deepLink = '/dashboard.html?supportTicket=' + encodeURIComponent(ticket.id) + '&supportMessage=' + encodeURIComponent(messageId);
    const delivery = await sendPushToUser(supabase, ticket.user_id, { appId: 'main', title: 'MJ HUB Customer Support', body: preview || 'Customer support has replied to your conversation.', url: deepLink, type: 'support_reply', tag: 'support-' + ticket.id });
    console.info('[support-push] admin-to-customer', { messageId, delivery });
    return { status: 200, body: { success: true, audience: 'customer', delivery } };
  }
  console.warn('[support-push] unsupported message or ticket owner mismatch', {
    messageId,
    senderType,
    callerId: user.id,
    ticketOwnerId: ticket.user_id
  });
  return { status: 403, body: { success: false, message: 'Unsupported support message sender or ticket owner mismatch' } };
}

/**
 * SMS purchase reconciliation queue.
 * Refunds are automatic only when the supplier returned no activation/order
 * identifiers and the recorded failure proves no supplier response was received.
 * Any supplier-issued identifier is held for supplier-side verification.
 */
async function smsReconciliationList() {
  const states = ['initiated','debited','supplier_pending','outcome_unknown','supplier_rejected','reconciliation_required','activated'];
  const { data: attempts, error } = await supabase
    .from('sms_purchase_attempts')
    .select('id,user_id,source,request_kind,country_id,service_id,provider_id,price_ngn,supplier_price_usd,wallet_debit_id,ngn_debited,usd_debited,supplier_activation_id,supplier_phone,supplier_order_id,number_order_id,state,error_code,error_message,supplier_http_status,reconciliation_attempts,created_at,updated_at,last_reconciled_at')
    .in('state', states)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) return { status: 500, body: { success: false, message: error.message } };
  const rows = attempts || [];
  const userIds = [...new Set(rows.map(r => r.user_id).filter(Boolean))];
  const debitIds = [...new Set(rows.map(r => r.wallet_debit_id).filter(Boolean))];
  const [profilesResult, debitsResult] = await Promise.all([
    userIds.length ? supabase.from('profiles').select('id,customer_id,full_name,email').in('id', userIds) : Promise.resolve({ data: [] }),
    debitIds.length ? supabase.from('wallet_debits').select('id,refunded,total_ngn,ngn_amt').in('id', debitIds) : Promise.resolve({ data: [] })
  ]);
  if (profilesResult.error) return { status: 500, body: { success: false, message: profilesResult.error.message } };
  if (debitsResult.error) return { status: 500, body: { success: false, message: debitsResult.error.message } };
  const profiles = new Map((profilesResult.data || []).map(p => [p.id, p]));
  const debits = new Map((debitsResult.data || []).map(d => [String(d.id), d]));
  const data = rows.map(a => {
    const debit = debits.get(String(a.wallet_debit_id)) || {};
    const noSupplierOrder = !a.supplier_order_id && !a.supplier_activation_id && !a.supplier_phone && !a.number_order_id;
    const eligibleState = ['initiated','debited','supplier_pending','outcome_unknown','supplier_rejected','reconciliation_required'].includes(String(a.state));
    const definiteNoResponse = eligibleState && Number(a.supplier_http_status) === 0 && noSupplierOrder;
    const safeRejected = a.state === 'supplier_rejected' && noSupplierOrder;
    return {
      ...a,
      customer: profiles.get(a.user_id) || null,
      debit_refunded: !!debit.refunded,
      debit_amount_ngn: Number(debit.ngn_amt ?? debit.total_ngn ?? a.ngn_debited ?? a.price_ngn ?? 0),
      safe_to_auto_refund: !!a.wallet_debit_id && !debit.refunded && (definiteNoResponse || safeRejected),
      reconciliation_reason: definiteNoResponse ? 'No supplier response or order reference was received.' :
        safeRejected ? 'Supplier explicitly rejected the request without creating an order.' :
        (a.supplier_order_id || a.supplier_activation_id || a.supplier_phone) ? 'Supplier reference exists. Verify supplier status before refunding.' :
        'Supplier outcome is not conclusive. Hold for review.'
    };
  });
  return { status: 200, body: { success: true, data, count: data.length, safe_refund_count: data.filter(x => x.safe_to_auto_refund).length } };
}

async function smsReconciliationRun(body, admin) {
  const attemptId = String(body.attempt_id || '').trim();
  if (!attemptId) return { status: 400, body: { success: false, message: 'attempt_id is required' } };
  const { data: attempt, error } = await supabase.from('sms_purchase_attempts')
    .select('id,user_id,state,wallet_debit_id,supplier_http_status,supplier_order_id,supplier_activation_id,supplier_phone,number_order_id,source')
    .eq('id', attemptId).maybeSingle();
  if (error) return { status: 500, body: { success: false, message: error.message } };
  if (!attempt) return { status: 404, body: { success: false, message: 'Purchase attempt not found' } };
  if (['refunded','order_persisted'].includes(String(attempt.state))) {
    return { status: 409, body: { success: false, message: 'This purchase attempt is already finalized.' } };
  }
  const noSupplierOrder = !attempt.supplier_order_id && !attempt.supplier_activation_id && !attempt.supplier_phone && !attempt.number_order_id;
  const eligibleState = ['initiated','debited','supplier_pending','outcome_unknown','supplier_rejected','reconciliation_required'].includes(String(attempt.state));
  const safeFailure = eligibleState && noSupplierOrder && (
    Number(attempt.supplier_http_status) === 0 ||
    String(attempt.state) === 'supplier_rejected'
  );
  if (!safeFailure || !attempt.wallet_debit_id) {
    await supabase.from('sms_purchase_attempts').update({
      state: 'reconciliation_required',
      last_reconciled_at: new Date().toISOString(),
      reconciliation_attempts: Number(body.reconciliation_attempts || 0) + 1
    }).eq('id', attempt.id);
    return { status: 200, body: { success: true, refunded: false, review_required: true, message: 'No refund was issued. A supplier reference exists or the failure is inconclusive; verify supplier status first.' } };
  }
  const { data: refund, error: refundError } = await supabase.rpc('refund_wallet_debit', {
    p_user_id: attempt.user_id,
    p_wallet_debit_id: attempt.wallet_debit_id
  });
  if (refundError) {
    console.error('[sms-reconciliation] exact refund failed', { attemptId, message: refundError.message });
    return { status: 500, body: { success: false, message: 'Exact wallet refund failed: ' + refundError.message } };
  }
  if (!refund || refund.success !== true) {
    return { status: 409, body: { success: false, message: refund && refund.message || 'Refund was not confirmed by the wallet ledger.' } };
  }
  const { error: updateError } = await supabase.from('sms_purchase_attempts').update({
    state: 'refunded',
    reconciled_at: new Date().toISOString(),
    last_reconciled_at: new Date().toISOString(),
    reconciliation_attempts: Number(body.reconciliation_attempts || 0) + 1,
    error_code: 'RECONCILED_SUPPLIER_UNAVAILABLE',
    error_message: 'Supplier unavailable; no order or activation reference existed. Exact wallet debit refunded.'
  }).eq('id', attempt.id).neq('state', 'refunded');
  if (updateError) {
    console.error('[sms-reconciliation] refund succeeded but attempt status update failed', { attemptId, message: updateError.message });
    return { status: 500, body: { success: false, refunded: true, message: 'Wallet refund succeeded, but attempt status needs repair: ' + updateError.message, refund } };
  }
  return { status: 200, body: { success: true, refunded: true, message: 'Purchase reconciled and exact wallet debit refunded.', refund } };
}

export default async function handler(req, res) {
  applyApiCors(req, res, { methods: 'POST, OPTIONS' });
  setNoStore(res);
  res.setHeader('Content-Type', 'application/json');
  if (handleOptions(req, res)) return;
  if (!rejectClientSuppliedSecrets(req, res)) return;
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }
  const rl = rateLimit(req, { limit: 60, windowMs: 60_000, suffix: 'admin' });
  applyRateLimitHeaders(res, rl);
  if (!rl.ok) return res.status(429).json({ success: false, message: rl.message });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const { resource, action } = body;

    // Self-service deletion must run before requireAdmin. It can only delete
    // the authenticated caller's own account, never an arbitrary user_id.
    if (resource === 'self_account' && action === 'delete') {
      return selfServiceAccountDelete(req, res, body);
    }

    // Vendor portal: sub-admin OR main admin
    if (resource === 'vendor') {
      const staff = await requireStaff(req);
      if (!staff.ok) return res.status(staff.status).json({ success: false, message: staff.message });
      let result;
      if (action === 'products') result = await vendorProductsList(staff);
      else if (action === 'categories') result = await vendorCategoriesList();
      else if (action === 'inventory') result = await vendorInventory(body, staff);
      else if (action === 'product_save') result = await vendorProductUpsert(body, staff);
      else if (action === 'product_delete') result = await vendorProductDelete(body, staff);
      else if (action === 'stats') {
        staff.bodyOwnerId = body.user_id || null;
        result = await vendorStats(staff);
      } else {
        result = { status: 400, body: { success: false, message: 'Unknown vendor action' } };
      }
      return res.status(result.status).json(result.body);
    }

    if (resource === 'support_push' && action === 'test') {
      const result = await supportPushTest(req);
      return res.status(result.status).json(result.body);
    }

    if (resource === 'support_push' && action === 'message') {
      const result = await supportMessagePush(req, body);
      return res.status(result.status).json(result.body);
    }

    // Web Push: any signed-in user can get VAPID key / subscribe / unsubscribe
    if (resource === 'push' && (action === 'vapid_public' || action === 'subscribe' || action === 'unsubscribe')) {
      let result;
      if (action === 'vapid_public') result = await pushVapidPublic();
      else if (action === 'subscribe') result = await pushSubscribe(req, body);
      else result = await pushUnsubscribe(req, body);
      return res.status(result.status).json(result.body);
    }

    // Everything else: main admin only
    const admin = await requireAdmin(req);
    if (!admin.ok) return res.status(admin.status).json({ success: false, message: admin.message });

    let result;
    if (resource === 'manual_fulfillment' && action === 'complete') {
      result = await completeManualFulfillment(body, admin);
    } else if (resource === 'sub_admin') {
      if (action === 'assign') result = await subAdminAssign(body);
      else if (action === 'revoke') result = await subAdminRevoke(body);
      else if (action === 'list') result = await subAdminList();
      else result = { status: 400, body: { success: false, message: 'Unknown sub_admin action' } };
    } else if (resource === 'user') {
      if (action === 'ban') result = await userBan(body, admin.adminId);
      else if (action === 'delete') result = await userDelete(body, admin.adminId);
      else if (action === 'update') result = await userUpdate(body);
      else result = { status: 400, body: { success: false, message: 'Unknown user action. Use "ban", "delete", or "update".' } };
    } else if (resource === 'product') {
      if (action === 'update') result = await productUpdate(body);
      else if (action === 'insert') result = await productInsert(body);
      else if (action === 'delete') result = await productDelete(body);
      else result = { status: 400, body: { success: false, message: 'Unknown product action. Use "update", "insert", or "delete".' } };
    } else if (resource === 'inventory') {
      result = await inventoryHandle(body);
    } else if (resource === 'sms') {
      if (action === 'update') result = await smsUpdate(body);
      else if (action === 'bulk_reprice') result = await smsBulkReprice(body);
      else if (action === 'update_pool_price') result = await smsUpdatePoolPrice(body);
      else result = { status: 400, body: { success: false, message: 'Unknown sms action. Use "update", "bulk_reprice", or "update_pool_price".' } };
    } else if (resource === 'profiles' && (action === 'list' || !action)) {
      result = await listProfilesHandle();
    } else if (resource === 'wallet_summary') {
      result = await walletSummaryHandle();
    } else if (resource === 'orders' && (action === 'list' || !action)) {
      result = await listOrdersHandle();
    } else if (resource === 'sms_reconciliation') {
      if (action === 'list' || !action) result = await smsReconciliationList();
      else if (action === 'reconcile') result = await smsReconciliationRun(body, admin);
      else result = { status: 400, body: { success: false, message: 'Unknown reconciliation action. Use list or reconcile.' } };
    } else if (resource === 'sms_orders') {
      if (action === 'list' || !action) result = await listSmsOrdersHandle();
      else if (action === 'wipe_unused_numbers') result = await wipeUnusedSmsNumbersHandle();
      else if (action === 'inbox_count') result = await smsOrdersInboxCountHandle(body);
      else result = { status: 400, body: { success: false, message: 'Unknown sms_orders action. Use "list", "wipe_unused_numbers", or "inbox_count".' } };
    } else if (resource === 'booster_orders' && (action === 'list' || !action)) {
      result = await listBoosterOrdersHandle();
    } else if (resource === 'supplier_balances') {
      result = await supplierBalancesFetch();
    } else if (resource === 'overview') {
      result = await getOverviewStats(body);
    } else if (resource === 'user_join_dates') {
      result = await getUserJoinDates();
    } else if (resource === 'secrets_status') {
      result = secretsStatusHandle();
    } else if (resource === 'coupon' || resource === 'coupons') {
      if (action === 'list' || !action) result = await couponListHandle();
      else if (action === 'create') result = await couponCreateHandle(body);
      else if (action === 'update') result = await couponUpdateHandle(body);
      else if (action === 'extend') result = await couponExtendHandle(body);
      else if (action === 'delete') result = await couponDeleteHandle(body);
      else result = { status: 400, body: { success: false, message: 'Unknown coupon action. Use "list", "create", "update", or "delete".' } };
    } else if (resource === 'email_broadcast') {
      if (action === 'upload_image') result = await emailBroadcastUploadImage(body);
      else if (action === 'preview') result = await emailBroadcastPreview();
      else if (action === 'send') result = await emailBroadcastSend(body, admin);
      else if (action === 'campaigns') result = await emailBroadcastCampaigns();
      else if (action === 'continue' || action === 'retry_failed') result = await emailBroadcastRetry({ ...body, retry_failed: action === 'retry_failed' });
      else if (action === 'test') result = await emailBroadcastTest(body, admin);
      else if (action === 'one' || action === 'send_one' || action === 'single') result = await emailBroadcastOne(body);
      else result = { status: 400, body: { success: false, message: 'Unknown email_broadcast action. Use "preview", "test", "one", or "send".' } };
    } else if (resource === 'push') {
      if (action === 'send') result = await pushSend(body);
      else result = { status: 400, body: { success: false, message: 'Unknown push action for admin. Use "send".' } };
    } else {
      result = { status: 400, body: { success: false, message: 'Unknown resource. Use "user", "product", "inventory", "sms", "profiles", "orders", "sms_orders", "booster_orders", "supplier_balances", "overview", "user_join_dates", "secrets_status", "sub_admin", "email_broadcast", "push", or "coupon", or "vendor".' } };
    }

    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('admin error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Server error' });
  }
}
