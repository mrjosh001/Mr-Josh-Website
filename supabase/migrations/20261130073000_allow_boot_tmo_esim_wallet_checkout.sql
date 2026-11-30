begin;

alter table public.esim_orders drop constraint if exists esim_orders_plan_id_check;
alter table public.esim_orders add constraint esim_orders_plan_id_check
  check (plan_id = any (array['1m','3m','6m','12m','boot_tmo_1m']::text[]));

create or replace function public.create_esim_wallet_order(p_user_id uuid,p_plan_id text,p_plan_name text,p_amount_ngn numeric,p_imei text,p_customer_email text,p_request_id text,p_usd_rate numeric default 1450)
returns jsonb language plpgsql security definer set search_path=public as $function$
declare v_ngn numeric(14,2); v_usd numeric(14,2); v_ngn_debit numeric(14,2):=0; v_usd_debit numeric(14,2):=0; v_usd_needed numeric(14,2); v_order public.esim_orders%rowtype; v_ref text; v_rate constant numeric(14,4):=1450; v_debit_id bigint;
begin
 if p_user_id is null or p_plan_id not in ('1m','3m','6m','12m','boot_tmo_1m') or p_amount_ngn is null or p_amount_ngn<=0 or p_imei is null or p_imei !~ '^[0-9]{15}$' or p_customer_email is null or length(trim(p_customer_email))<5 or p_request_id is null or length(trim(p_request_id))<10 then raise exception 'INVALID_ORDER'; end if;
 select * into v_order from public.esim_orders where request_id=p_request_id for update;
 if found then if v_order.user_id<>p_user_id then raise exception 'REQUEST_ID_CONFLICT'; end if;
 return jsonb_build_object('success',true,'created',false,'order_id',v_order.id,'order_ref',v_order.order_ref,'plan_id',v_order.plan_id,'plan_name',v_order.plan_name,'amount_ngn',v_order.amount_ngn,'imei',v_order.imei,'customer_email',v_order.customer_email,'status',v_order.status,'wallet_ngn_debited',v_order.wallet_ngn_debited,'wallet_usd_debited',v_order.wallet_usd_debited,'wallet_debit_id',v_order.wallet_debit_id,'customer_email_sent_at',v_order.customer_email_sent_at,'admin_email_sent_at',v_order.admin_email_sent_at,'created_at',v_order.created_at); end if;
 select coalesce(balance,0),coalesce(balance_usd,0) into v_ngn,v_usd from public.profiles where id=p_user_id for update; if not found then raise exception 'PROFILE_NOT_FOUND'; end if;
 v_ngn_debit:=least(v_ngn,p_amount_ngn); v_usd_needed:=ceil(greatest(p_amount_ngn-v_ngn_debit,0)/v_rate*100)/100; if v_usd<v_usd_needed then raise exception 'INSUFFICIENT_WALLET'; end if; v_usd_debit:=v_usd_needed;
 update public.profiles set balance=round(v_ngn-v_ngn_debit,2),balance_usd=round(v_usd-v_usd_debit,2),updated_at=now() where id=p_user_id;
 v_ref:='ESIM-'||upper(substr(replace(gen_random_uuid()::text,'-',''),1,12));
 insert into public.wallet_debits(user_id,total_ngn,ngn_amt,usd_amt,ngn_before,usd_before) values(p_user_id,p_amount_ngn,v_ngn_debit,v_usd_debit,v_ngn,v_usd) returning id into v_debit_id;
 insert into public.esim_orders(user_id,order_ref,request_id,plan_id,plan_name,amount_ngn,imei,customer_email,wallet_ngn_debited,wallet_usd_debited,wallet_debit_id,status)
 values(p_user_id,v_ref,p_request_id,p_plan_id,p_plan_name,p_amount_ngn,p_imei,lower(trim(p_customer_email)),v_ngn_debit,v_usd_debit,v_debit_id,'paid') returning * into v_order;
 insert into public.transactions(user_id,customer_id,type,category,title,subtitle,amount,status,amount_ngn,amount_usd,product_details,external_reference,currency,meta)
 select p_user_id,pr.customer_id,'esim','esim','eSIM — '||p_plan_name,'Order '||v_ref,'₦'||to_char(p_amount_ngn,'FM999,999,999,990.00'),'completed',v_ngn_debit,v_usd_debit,jsonb_build_object('order_ref',v_ref,'plan_id',p_plan_id,'plan_name',p_plan_name,'imei',p_imei,'customer_email',lower(trim(p_customer_email)),'wallet_ngn_debited',v_ngn_debit,'wallet_usd_debited',v_usd_debit)::text,v_ref,'NGN',jsonb_build_object('source','esim_checkout','wallet_debit_id',v_debit_id,'usd_ngn_rate',v_rate) from public.profiles pr where pr.id=p_user_id;
 return jsonb_build_object('success',true,'created',true,'order_id',v_order.id,'order_ref',v_order.order_ref,'plan_id',v_order.plan_id,'plan_name',v_order.plan_name,'amount_ngn',v_order.amount_ngn,'imei',v_order.imei,'customer_email',v_order.customer_email,'status',v_order.status,'wallet_ngn_debited',v_order.wallet_ngn_debited,'wallet_usd_debited',v_order.wallet_usd_debited,'wallet_debit_id',v_order.wallet_debit_id,'customer_email_sent_at',v_order.customer_email_sent_at,'admin_email_sent_at',v_order.admin_email_sent_at,'created_at',v_order.created_at);
end;$function$;

commit;
