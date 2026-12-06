import { sendPushToUser, sendPushToAdmins } from '../lib/push.js';
import { quoteCoupon, redeemCoupon } from '../lib/coupons.js';
import { createClient } from '@supabase/supabase-js';
import { debitWallet, refundWalletDebit } from '../lib/wallet.js';
import {
  joinRawLogDetails,
  formatCredentials
} from '../lib/formatCredentials.js';
import { claimLogPurchaseCooldown } from '../lib/logPurchaseProtection.js';
import esimHandler from './esim.js';
import { applyApiCors, handleOptions } from '../lib/secure.js';

/**
 * POST /api/order-manual
 * Manual / shared stock products → always write to `orders`
 * (same table My Orders + admin LOGS read).
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function formatManualMultiLogCredentials(items, formatHint) {
  if (!Array.isArray(items)) return '';
  return items
    .map((item) => {
      const raw = item && (item.details ?? item.login_credentials ?? item.raw ?? '');
      return raw ? formatCredentials(raw, formatHint) : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function isManualProduct(product) {
  if (!product) return false;
  if (product.source && String(product.source).trim().toLowerCase() === 'manual') return true;
  return String(product.product_key || '').startsWith('manual_');
}

async function claimInventoryRows(productKey, qty, userId, orderRef) {
  const { data: candidates, error } = await supabase
    .from('product_inventory')
    .select('id, credential')
    .eq('product_key', productKey)
    .eq('status', 'available')
    .order('id', { ascending: true })
    .limit(qty + 10);

  if (error) throw new Error('Could not read inventory: ' + error.message);
  if (!candidates || !candidates.length) return [];

  const claimed = [];
  for (const row of candidates) {
    if (claimed.length >= qty) break;
    const { data: updated, error: updErr } = await supabase
      .from('product_inventory')
      .update({
        status: 'sold',
        sold_to: userId,
        order_id: orderRef,
        sold_at: new Date().toISOString()
      })
      .eq('id', row.id)
      .eq('status', 'available')
      .select('id, credential')
      .maybeSingle();

    if (!updErr && updated) claimed.push(updated);
  }
  return claimed;
}

async function releaseClaims(rows) {
  if (!rows || !rows.length) return;
  const ids = rows
    .filter((r) => r && !r.shared && r.id != null && !String(r.id).startsWith('shared-'))
    .map((r) => r.id);
  if (!ids.length) return;
  await supabase
    .from('product_inventory')
    .update({ status: 'available', sold_to: null, order_id: null, sold_at: null })
    .in('id', ids);
}

async function syncStockCount(productKey) {
  const { count } = await supabase
    .from('product_inventory')
    .select('id', { count: 'exact', head: true })
    .eq('product_key', productKey)
    .eq('status', 'available');

  const available = count || 0;
  await supabase
    .from('products')
    .update({ stock_quantity: available, is_available: available > 0 })
    .eq('product_key', productKey);

  return available;
}

async function reserveAdminFulfillmentStock(productId, quantity) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const { data: current, error: readError } = await supabase
      .from('products')
      .select('stock_quantity')
      .eq('id', productId)
      .maybeSingle();
    if (readError || !current) throw new Error('Could not verify available stock. Please retry.');
    const available = Math.max(0, Math.floor(Number(current.stock_quantity) || 0));
    if (available < quantity) {
      const err = new Error('Only ' + available + ' unit(s) remain in stock. Please reduce the quantity or try again later.');
      err.code = 'INSUFFICIENT_MANUAL_STOCK';
      throw err;
    }
    const remaining = available - quantity;
    const { data: updated, error: updateError } = await supabase
      .from('products')
      .update({ stock_quantity: remaining, updated_at: new Date().toISOString() })
      .eq('id', productId)
      .eq('stock_quantity', current.stock_quantity)
      .select('id, stock_quantity')
      .maybeSingle();
    if (updateError) throw new Error('Could not reserve product stock: ' + updateError.message);
    if (updated) return { productId, quantity, remaining };
  }
  const err = new Error('Stock is being updated by another order. Please retry.');
  err.code = 'STOCK_RESERVATION_CONFLICT';
  throw err;
}

async function releaseAdminFulfillmentStock(reservation) {
  if (!reservation) return;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const { data: current, error } = await supabase
      .from('products')
      .select('stock_quantity')
      .eq('id', reservation.productId)
      .maybeSingle();
    if (error || !current) throw new Error('Could not reload stock while releasing reservation.');
    const available = Math.max(0, Math.floor(Number(current.stock_quantity) || 0));
    const { data: updated, error: updateError } = await supabase
      .from('products')
      .update({ stock_quantity: available + reservation.quantity, updated_at: new Date().toISOString() })
      .eq('id', reservation.productId)
      .eq('stock_quantity', current.stock_quantity)
      .select('id')
      .maybeSingle();
    if (updateError) throw new Error(updateError.message);
    if (updated) return;
  }
  throw new Error('Stock reservation release conflicted repeatedly.');
}

async function requireAuthUser(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token || token.includes('service_role')) {
    return { error: { status: 401, message: 'Not signed in' } };
  }
  try {
    const {
      data: { user },
      error
    } = await supabase.auth.getUser(token);
    if (error || !user) {
      return { error: { status: 401, message: 'Invalid or expired session' } };
    }
    return { user };
  } catch (err) {
    console.error('[order-manual] auth lookup threw', err?.message || err);
    return { error: { status: 503, message: 'Authentication is temporarily unavailable. Please try again.' } };
  }
}

/**
 * Insert into orders using only columns that exist on THIS project.
 * login_credentials_raw is saved when the column exists (true supplier payload for admin).
 */
async function insertLogOrder(row) {
  const optional = [
    'login_credentials_raw',
    'supplier_ref',
    'guide_url',
    'product_type',
    'description',
    'product_id',
    'product_code'
  ];

  let attempt = { ...row };
    if (!attempt.created_at) attempt.created_at = new Date().toISOString();

  let lastErr = null;
  for (let i = 0; i <= optional.length; i++) {
    const { error } = await supabase.from('orders').insert(attempt);
    if (!error) return null;
    lastErr = error;
    const msg = String(error.message || '');
    if (!/column|schema cache|Could not find/i.test(msg)) return error;
    if (i >= optional.length) break;
    const drop = optional[i];
    if (Object.prototype.hasOwnProperty.call(attempt, drop)) {
      const { [drop]: _removed, ...rest } = attempt;
      attempt = rest;
    }
  }

  // Minimal row — matches what your successful SQL repairs used
  const minimal = {
    order_id: row.order_id,
    user_id: row.user_id,
    product_name: row.product_name || row.product_code || 'Manual product',
    quantity: row.quantity || 1,
    amount: row.amount || 0,
    status: row.status || 'completed',
    login_credentials: row.login_credentials || null,
    created_at: row.created_at || new Date().toISOString()
  };
  const { error: minErr } = await supabase.from('orders').insert(minimal);
  if (minErr) {
    console.error('[order-manual] minimal orders insert failed', minErr.message);
    return minErr;
  }
  return null;
}


/** Idempotency: same external_order_id for same user → return existing order, no second charge/delivery */
async function findExistingLogOrder(userId, orderRef) {
  if (!orderRef || !userId) return null;
  try {
    const { data } = await supabase
      .from('orders')
      .select('order_id, product_name, quantity, amount, status, login_credentials, supplier_ref, created_at')
      .eq('order_id', String(orderRef))
      .eq('user_id', userId)
      .maybeSingle();
    if (data && String(data.status || '').toLowerCase() !== 'failed') return data;
  } catch (_) {}
  return null;
}

async function orderManualHandler(req, res) {
  applyApiCors(req, res, { methods: 'POST, OPTIONS' });
  if (handleOptions(req, res)) return;

  // eSIM checkout shares this API route but runs in its isolated handler.
  // The existing manual-product order flow below remains unchanged.
  if (req.method === 'POST') {
    const routeBody = typeof req.body === 'string'
      ? (() => { try { return JSON.parse(req.body || '{}'); } catch (_) { return {}; } })()
      : (req.body || {});
    if (String(routeBody.action || routeBody.order_type || '').toLowerCase() === 'esim') {
      return esimHandler(req, res);
    }
  }
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  const auth = await requireAuthUser(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ success: false, message: auth.error.message });
  }
  const user_id = auth.user.id;

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  } catch (parseErr) {
    return res.status(400).json({ success: false, code: 'INVALID_REQUEST_BODY', message: 'The purchase request was invalid. Refresh the page and try again.' });
  }
  const { product_key, quantity = 1, external_order_id , coupon_code} = body;

  if (!product_key) {
    return res.status(400).json({ success: false, message: 'product_key is required' });
  }

  const qty = Math.max(1, Math.min(10, parseInt(quantity, 10) || 1));
  let originalBalance = 0;
  let total = 0;
  let productName = '';
  let customerId = null;
  let deducted = false;
  let walletDebitId = null;
  let debitResult = null;
  let claimedRows = [];
  let adminStockReservation = null;

  try {
    const { data: product, error: prodErr } = await supabase
      .from('products')
      .select(
        'id, product_key, name, price, stock_quantity, source, fulfillment_mode, display_description, description, is_shared, shared_credential, shared_inventory_ids, is_available'
      )
      .eq('product_key', product_key)
      .single();

    if (prodErr || !product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    if (!isManualProduct(product)) {
      return res.status(400).json({ success: false, message: 'This product is not a manual product' });
    }

    if (String(product.fulfillment_mode || 'stock').toLowerCase() === 'admin') {
      const available = Math.max(0, Math.floor(Number(product.stock_quantity) || 0));
      if (product.is_available === false) {
        return res.status(409).json({ success: false, code: 'PRODUCT_UNAVAILABLE', message: 'This product is currently unavailable.' });
      }
      if (available < qty) {
        return res.status(409).json({ success: false, code: 'INSUFFICIENT_MANUAL_STOCK', message: 'Only ' + available + ' unit(s) remain in stock.' });
      }
    }

    const sharedMode = product.is_shared === true || product.is_shared === 'true' || product.is_shared === 1;
    if (sharedMode && (!Array.isArray(product.shared_inventory_ids) || product.shared_inventory_ids.length === 0)) {
      return res.status(409).json({
        success: false,
        code: 'SHARED_POOL_NOT_CONFIGURED',
        message: 'Shared Logs is enabled but no accounts have been selected for rotation. Please contact support.'
      });
    }

    total = Number(product.price) * qty;
    productName = product.name;

    // Coupon (any active admin code; server re-validates)
    let couponQuote = null;
    let couponDiscount = 0;
    if (coupon_code) {
      couponQuote = await quoteCoupon(supabase, {
        code: coupon_code,
        userId: user_id,
        subtotal: total,
        appliesTo: 'logs'
      });
      if (!couponQuote.ok) {
        return res.status(400).json({ success: false, message: couponQuote.message || 'Invalid coupon code' });
      }
      couponDiscount = Number(couponQuote.discount || 0);
      total = Number(couponQuote.finalTotal);
    }

    let { data: profile, error: profileErr } = await supabase
      .from('profiles')
      .select('customer_id, balance, balance_usd')
      .eq('id', user_id)
      .maybeSingle();

    if (profileErr || !profile) {
      const email = auth.user.email || null;
      const name =
        auth.user.user_metadata?.full_name ||
        auth.user.user_metadata?.name ||
        (email ? String(email).split('@')[0] : 'User');
      const customer_id = 'MJ' + String(Date.now()).slice(-8) + Math.random().toString(36).slice(2, 5).toUpperCase();
      const { error: upErr } = await supabase.from('profiles').upsert({
        id: user_id,
        email,
        full_name: name,
        customer_id,
        balance: 0,
        balance_usd: 0,
        updated_at: new Date().toISOString()
      }, { onConflict: 'id' });
      if (upErr) {
        console.error('[order-manual] profile upsert', upErr.message || profileErr?.message);
        return res.status(400).json({ success: false, message: 'User profile not found' });
      }
      const again = await supabase
        .from('profiles')
        .select('customer_id, balance, balance_usd')
        .eq('id', user_id)
        .maybeSingle();
      profile = again.data;
      if (!profile) {
        return res.status(400).json({ success: false, message: 'User profile not found' });
      }
    }

    customerId = profile.customer_id;

    const orderRefEarly = external_order_id || null;
    if (orderRefEarly) {
      const existing = await findExistingLogOrder(user_id, orderRefEarly);
      if (existing) {
        const { data: balRow } = await supabase.from('profiles').select('balance, balance_usd').eq('id', user_id).maybeSingle();
        return res.status(200).json({
          success: true,
          replayed: true,
          message: String(existing.status || '').toLowerCase() === 'processing' ? 'Your order is being processed by our admins.' : 'Order already completed',
          pending: String(existing.status || '').toLowerCase() === 'processing',
          data: {
            order_id: existing.order_id,
            status: existing.status,
            login_credentials: existing.login_credentials,
            items: String(existing.status || '').toLowerCase() === 'processing' ? [] : (existing.login_credentials ? [{ details: existing.login_credentials }] : []),
            quantity: existing.quantity,
            new_balance: Number(balRow?.balance || 0)
          }
        });
      }
    }

    const cooldown = await claimLogPurchaseCooldown(supabase, user_id, product_key, 10);
    if (cooldown.unavailable) return res.status(503).json({ success: false, message: 'Purchase protection is temporarily unavailable. Please try again shortly.' });
    if (cooldown.blocked) return res.status(429).json({ success: false, code: 'DUPLICATE_PURCHASE_COOLDOWN', message: 'You just submitted this product. Wait 10 seconds before trying again.' });

    // Central atomic debit: NGN first, USD remainder.
    debitResult = await debitWallet(supabase, user_id, total);
    if (!debitResult.ok) {
      return res.status(402).json({
        success: false,
        message: debitResult.message || 'Insufficient combined wallet balance.',
        required: total,
        balance_ngn: debitResult.balance_ngn,
        balance_usd: debitResult.balance_usd
      });
    }
    walletDebitId = debitResult.wallet_debit_id;
    const newBalance = debitResult.balance_ngn;
    const newBalanceUsd = debitResult.balance_usd;
    deducted = true;

    const orderRef = external_order_id || `MJ-MAN-${String(user_id).slice(0, 8)}-${Date.now()}`;
    const isShared =
      product.is_shared === true || product.is_shared === 'true' || product.is_shared === 1;
    const sharedCred = (product.shared_credential || '').trim();

    // Made-to-order manual products are paid once, recorded as processing,
    // and fulfilled by an authorized MJ HUB admin. Existing stock products
    // continue through the inventory-claim path below unchanged.
    if (String(product.fulfillment_mode || 'stock').toLowerCase() === 'admin') {
      adminStockReservation = await reserveAdminFulfillmentStock(product.id, qty);
      const processingMessage = 'Your order has been received and is now being processed by our Admins. Delivery usually takes 10–30 minutes.';
      const insertErr = await insertLogOrder({
        order_id: orderRef,
        user_id,
        product_id: product.id,
        product_code: product_key,
        product_name: productName,
        product_type: 'manual_product',
        description: (product.display_description || product.description || '').trim() || 'Manual admin fulfilment',
        quantity: qty,
        amount: total,
        wallet_debit_id: walletDebitId,
        status: 'processing',
        login_credentials: processingMessage,
        login_credentials_raw: null,
        supplier_ref: null,
        guide_url: null,
        created_at: new Date().toISOString()
      });
      if (insertErr) {
        const verifiedOrder = await findExistingLogOrder(user_id, orderRef);
        if (!verifiedOrder) throw new Error('Manual fulfilment order could not be recorded: ' + (insertErr.message || 'database error'));
      }

      const { error: txErr } = await supabase.from('transactions').insert({
        user_id,
        customer_id: customerId,
        type: 'log',
        category: 'Manual Products',
        title: productName,
        subtitle: 'Manual admin fulfilment · Qty: ' + qty,
        amount: '₦' + total.toLocaleString(),
        amount_ngn: debitResult.ngn_debited,
        amount_usd: debitResult.usd_debited,
        external_reference: String(walletDebitId),
        status: 'completed'
      });
      if (txErr) console.warn('[order-manual] manual fulfilment transaction log failed', txErr.message);

      if (couponQuote && couponQuote.ok && couponQuote.coupon) {
        try {
          await redeemCoupon(supabase, {
            couponId: couponQuote.coupon.id,
            userId: user_id,
            orderRef,
            amountSaved: couponDiscount || 0
          });
        } catch (_) {}
      }

      try {
        await sendPushToAdmins(supabase, {
          title: 'Manual product order needs fulfilment',
          body: productName + ' · ' + orderRef + ' · ₦' + Number(total).toLocaleString(),
          url: '/admin.html',
          type: 'manual_fulfilment'
        });
      } catch (_) {}

      return res.status(200).json({
        success: true,
        pending: true,
        message: processingMessage,
        data: {
          order_id: orderRef,
          status: 'processing',
          product_name: productName,
          amount: total,
          quantity: qty,
          new_balance: newBalance,
          new_balance_usd: newBalanceUsd,
          wallet_debit_id: walletDebitId
        }
      });
    }

    if (isShared) {
      const { data: rotatedRows, error: rotationError } = await supabase
        .rpc('claim_shared_inventory', {
          p_product_key: product_key,
          p_quantity: qty
        });
      if (rotationError) {
        console.error('[order-manual] shared rotation claim failed', rotationError.message);
        claimedRows = [];
      } else {
        claimedRows = (rotatedRows || []).map((row) => ({
          id: row.inventory_id,
          credential: row.credential,
          shared: true,
          rotation_position: row.rotation_position
        }));
      }
    } else {
      claimedRows = await claimInventoryRows(product_key, qty, user_id, orderRef);
    }

    if (claimedRows.length < qty) {
      if (!isShared) await releaseClaims(claimedRows);
      claimedRows = [];
      const refund = await refundWalletDebit(supabase, user_id, walletDebitId);
      if (!refund.ok) throw new Error(refund.error || refund.message || 'Exact wallet refund failed');
      if (!isShared) await syncStockCount(product_key);

      await supabase.from('transactions').insert({
        user_id,
        customer_id: customerId,
        type: 'purchase_failed',
        category: productName,
        title: productName,
        subtitle: 'Failed: not enough stock available',
        amount: `₦${total.toLocaleString()}`,
        amount_ngn: debitResult.ngn_debited,
        amount_usd: debitResult.usd_debited,
        external_reference: String(walletDebitId),
        status: 'failed'
      });

        // Exact-debit RPC records the refund transaction atomically.
      try {
        await sendPushToUser(supabase, user_id, {
          title: 'Refund processed',
          body: 'Your wallet was restored for a failed order.',
          url: '/dashboard.html',
          type: 'refund'
        });
      } catch (_) {}

      return res.status(400).json({
        success: false,
        code: 'OUT_OF_STOCK',
        message:
          'Not enough stock available right now. Your balance has been refunded — please try a smaller quantity.'
      });
    }

    const orderDescription =
      (product.display_description || product.description || '').trim() || null;
    const formatHint = product.display_description || product.description || product.name || '';
    const itemsForFmt = claimedRows.map((r) => ({ details: r.credential }));
    // Supplier raw = exact upload text (never reformatted)
    const detailsText =
      joinRawLogDetails(itemsForFmt) ||
      claimedRows
        .map((r) => r.credential)
        .filter(Boolean)
        .join('\n\n');
    const combinedRaw = detailsText || null;
    // Customer view = formatted for readability (never fail the sale if formatter errors)
    let combinedCreds = detailsText;
    try {
      combinedCreds =
        formatManualMultiLogCredentials(itemsForFmt, formatHint) ||
        (claimedRows[0]
          ? formatCredentials(claimedRows[0].credential, formatHint) || claimedRows[0].credential
          : null) ||
        detailsText;
    } catch (fmtErr) {
      console.error('[order-manual] formatCredentials failed, using raw', fmtErr.message);
      combinedCreds = detailsText;
    }
    const supplierRefs = claimedRows
      .map((r) => r.id)
      .filter(Boolean)
      .map(String)
      .join(', ');

    const insertErr = await insertLogOrder({
      order_id: orderRef,
      user_id,
      product_id: product.id,
      product_code: product_key,
      product_name: productName,
      product_type: 'log',
      description: orderDescription,
      quantity: claimedRows.length || qty,
      amount: total,
      wallet_debit_id: walletDebitId,
      status: 'completed',
      login_credentials: combinedCreds || detailsText,
      login_credentials_raw: combinedRaw,
      supplier_ref: supplierRefs || orderRef,
      guide_url: 'https://t.me/mj_hub_tg',
      created_at: new Date().toISOString()
    });

    if (insertErr) {
      console.error('[order-manual] orders insert failed after retries', insertErr.message, {
        order_id: orderRef,
        product_key
      });
      // A transient/duplicate response can occur after the database accepted
      // the insert. Verify by the idempotency key before deciding to roll back.
      const verifiedOrder = await findExistingLogOrder(user_id, orderRef);
      if (!verifiedOrder) {
        throw new Error('Order record could not be confirmed after insert: ' + (insertErr.message || 'unknown database error'));
      }
    }

    await supabase.from('transactions').insert({
      user_id,
      customer_id: customerId,
      type: 'log',
      category: 'log',
      title: productName,
      subtitle: isShared ? `Qty: ${qty} · Shared` : `Qty: ${qty} · Manual`,
      amount: `₦${total.toLocaleString()}`,
      amount_ngn: debitResult.ngn_debited,
      amount_usd: debitResult.usd_debited,
      external_reference: String(walletDebitId),
      status: 'completed',
      product_details: detailsText
    });

    if (isShared) {
      await supabase
        .from('products')
        .update({ stock_quantity: 99999, is_available: true })
        .eq('product_key', product_key);
    } else {
      await syncStockCount(product_key);
    }

    try {
      
    if (typeof couponQuote !== 'undefined' && couponQuote && couponQuote.ok && couponQuote.coupon) {
      try {
        await redeemCoupon(supabase, {
          couponId: couponQuote.coupon.id,
          userId: user_id,
          orderRef: (typeof orderRef !== 'undefined' ? orderRef : null) || (typeof supplierOrderId !== 'undefined' ? supplierOrderId : null),
          amountSaved: couponDiscount || 0
        });
      } catch (_) {}
    }

    await sendPushToUser(supabase, user_id, {
        title: 'Order completed',
        body: 'Your log order is ready. Open My Orders to view details.',
        url: '/my-orders.html',
        type: 'purchase'
      });
    } catch (_) {}
    try {
      const cust = (typeof profile !== 'undefined' && profile && profile.customer_id) ? profile.customer_id
        : ((typeof customerId !== 'undefined' && customerId) ? customerId : 'Customer');
      await sendPushToAdmins(supabase, {
        title: 'New log order',
        body: String(cust) + ' bought ' + (productName || 'log') + ((typeof qty !== 'undefined' && qty) ? (' ×' + qty) : '') + ' · ₦' + Number(total || 0).toLocaleString(),
        url: '/admin.html',
        type: 'admin_sale'
      });
    } catch (_) {}
    return res.status(200).json({
      success: true,
      message: 'Order fulfilled successfully',
      data: {
        items: claimedRows.map((r) => {
          let d = r.credential;
          try {
            d =
              formatCredentials(
                r.credential,
                product.display_description || product.description || product.name
              ) || r.credential;
          } catch (_) {}
          return { details: d };
        }),
        login_credentials: combinedCreds || detailsText,
        total_amount: total,
        new_balance: newBalance,
        new_balance_usd: newBalanceUsd,
        wallet_debit_id: walletDebitId,
        order_id: orderRef,
        source: 'manual'
      }
    });
  } catch (err) {
    console.error('order-manual error:', err);
    let refundCompleted = !deducted;
    if (deducted) {
      try {
        const refund = await refundWalletDebit(supabase, user_id, walletDebitId);
        if (!refund.ok) throw new Error(refund.error || refund.message || 'Exact wallet refund failed');
        refundCompleted = true;
        // Exact-debit RPC records the refund transaction atomically.
        try {
          await sendPushToUser(supabase, user_id, {
            title: 'Refund processed',
            body: 'Your wallet was restored for a failed order.',
            url: '/dashboard.html',
            type: 'refund'
          });
        } catch (_) {}
      } catch (refundErr) {
        console.error('CRITICAL: Auto-refund failed; inventory claims are retained to prevent resale', refundErr);
      }
    }

    if (refundCompleted && adminStockReservation) {
      try {
        await releaseAdminFulfillmentStock(adminStockReservation);
        adminStockReservation = null;
      } catch (stockReleaseErr) {
        console.error('CRITICAL: Manual fulfilment stock release failed after refunded order', stockReleaseErr);
      }
    }

    // Never release credentials back to stock unless the debit was not made
    // or its exact refund has been confirmed.
    if (refundCompleted && claimedRows.length) {
      try {
        await releaseClaims(claimedRows);
        if (product_key) await syncStockCount(product_key);
      } catch (releaseErr) {
        console.error('CRITICAL: Inventory release after failed purchase did not complete', releaseErr);
      }
    }

    return res.status(500).json({
      success: false,
      code: refundCompleted && deducted ? 'PURCHASE_FAILED_REFUNDED' : (deducted ? 'REFUND_REVIEW_REQUIRED' : 'PURCHASE_FAILED'),
      message: deducted
        ? (refundCompleted ? 'Purchase could not be completed. Your balance has been refunded.' : 'Purchase could not be completed. Your refund requires support review. Please do not retry yet.')
        : 'Something went wrong. Please try again.'
    });
  }
}


// Final route boundary: prevent unexpected pre-checkout/runtime exceptions from
// escaping as Vercel's non-JSON 500 page. The paid fulfilment block above retains
// its own exact-debit refund and inventory-retention handling.
export default async function handler(req, res) {
  try {
    return await orderManualHandler(req, res);
  } catch (err) {
    const requestId = 'manual-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    console.error('[order-manual] uncaught route exception', {
      request_id: requestId,
      message: err?.message || String(err),
      name: err?.name || 'Error'
    });
    if (res.headersSent) return;
    res.setHeader('Content-Type', 'application/json');
    return res.status(500).json({
      success: false,
      code: 'ORDER_HANDLER_UNEXPECTED_ERROR',
      request_id: requestId,
      message: 'The purchase request could not be processed. Check My Orders and wallet history before trying again.'
    });
  }
}
