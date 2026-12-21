-- Keep provider identity and provider-side order payloads out of customer SMS transactions.
-- The transaction table is customer-readable; supplier integration details remain in number_orders/server-side logs.
create or replace function public.mj_sanitize_customer_transaction_labels()
returns trigger
language plpgsql
set search_path = public
as $function$
declare
  v_title_original text := coalesce(new.title, '');
  v_subtitle_original text := coalesce(new.subtitle, '');
  v_title text;
  v_subtitle text;
  v_supplier_pattern constant text :=
    '(sms[[:space:]_-]*bus|smsbus|got[[:space:]_-]*sms|gotsms|virtual[[:space:]_-]*sms|grizzly[[:space:]_-]*sms|hero[[:space:]_-]*sms|herosms|sms[[:space:]_-]*server[[:space:]_-]*[123])';
begin
  v_title := regexp_replace(v_title_original, 'https?://[^[:space:]]+', '', 'gi');
  v_title := regexp_replace(v_title, '[[:alnum:]._-]*(gotsms|got-sms|smsbus|sms-bus|grizzlysms|virtualsms|hero-sms)[[:alnum:]._-]*\.(org|com|io|net)', '', 'gi');
  v_title := regexp_replace(v_title, v_supplier_pattern, '', 'gi');
  v_title := btrim(regexp_replace(v_title, '[[:space:]|·•,:;_-]+', ' ', 'g'));

  if v_title = '' and v_title_original ~* v_supplier_pattern then
    if v_title_original ~* '(refund|cancel)' then
      v_title := 'MJ SMS refund';
    elsif v_title_original ~* 'rent' then
      v_title := 'Number rental';
    elsif coalesce(new.category, '') ilike '%sms%' or v_title_original ~* '(sms|otp|number)' then
      v_title := 'MJ SMS';
    else
      v_title := 'Transaction';
    end if;
  end if;

  v_subtitle := regexp_replace(v_subtitle_original, 'https?://[^[:space:]]+', '', 'gi');
  v_subtitle := regexp_replace(v_subtitle, '[[:alnum:]._-]*(gotsms|got-sms|smsbus|sms-bus|grizzlysms|virtualsms|hero-sms)[[:alnum:]._-]*\.(org|com|io|net)', '', 'gi');
  v_subtitle := regexp_replace(v_subtitle, v_supplier_pattern, '', 'gi');
  v_subtitle := btrim(regexp_replace(v_subtitle, '[[:space:]|·•,:;_-]+', ' ', 'g'));

  if v_subtitle_original ~* '(api[_ -]?key|authorization:|bearer[[:space:]]|raw (supplier|provider)?[[:space:]]*response|supplier (error|response)|provider (error|response)|json payload)' then
    if v_subtitle_original ~* '(renewal|renew)' then
      v_subtitle := 'Rental renewal';
    else
      v_subtitle := 'Order update';
    end if;
  end if;

  new.title := nullif(v_title, '');
  new.subtitle := nullif(v_subtitle, '');

  -- Never return supplier/provider payloads in customer-readable SMS transactions.
  if upper(coalesce(new.category, '')) = 'MJ SMS' then
    new.supplier_order := null;
  end if;
  return new;
end;
$function$;

-- Remove previously stored supplier-side payloads from all customer SMS transaction rows.
update public.transactions
set supplier_order = null
where upper(coalesce(category, '')) = 'MJ SMS'
  and supplier_order is not null;
