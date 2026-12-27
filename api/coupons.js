import { createClient } from '@supabase/supabase-js';
const db=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY);
export default async function handler(req,res){
 res.setHeader('Cache-Control','private, no-store, max-age=0');
 if(req.method!=='GET')return res.status(405).json({success:false,message:'Method not allowed'});
 const h=req.headers.authorization||'',token=h.startsWith('Bearer ')?h.slice(7).trim():'';
 if(!token||token.includes('service_role'))return res.status(401).json({success:false,message:'Sign in required'});
 const {data:{user},error:ae}=await db.auth.getUser(token);
 if(ae||!user)return res.status(401).json({success:false,message:'Session expired. Sign in again.'});
 try{
  const [cr,pr,rr]=await Promise.all([
   db.from('coupons').select('id,code,percent_off,amount_off_ngn,min_order_ngn,max_uses,max_uses_per_user,starts_at,ends_at,active,applies_to,audience_type,registration_window_type,registration_days,registration_start_at,registration_end_at').is('deleted_at',null).eq('active',true).order('created_at',{ascending:false}),
   db.from('profiles').select('created_at').eq('id',user.id).maybeSingle(),
   db.from('coupon_redemptions').select('coupon_id,user_id')
  ]);
  if(cr.error)throw cr.error;if(pr.error)throw pr.error;if(rr.error)throw rr.error;
  const now=Date.now(),joined=pr.data?.created_at?new Date(pr.data.created_at).getTime():NaN;
  const rows=(cr.data||[]).map(c=>{
   const used=(rr.data||[]).filter(x=>x.coupon_id===c.id),mine=used.filter(x=>x.user_id===user.id).length;
   const start=c.starts_at?new Date(c.starts_at).getTime():0,end=c.ends_at?new Date(c.ends_at).getTime():Infinity;
   let status=start>now?'upcoming':'available',reason='';
   if(end<now)status='expired';
   else if(c.max_uses!=null&&used.length>=Number(c.max_uses)){status='used_up';reason='This coupon has reached its total usage limit.';}
   else if(c.max_uses_per_user!=null&&Number(c.max_uses_per_user)>0&&mine>=Number(c.max_uses_per_user)){status='used';reason='You have reached your usage limit for this coupon.';}
   if(String(c.audience_type||'all').toLowerCase()==='new_users'){
    const mode=String(c.registration_window_type||'').toLowerCase();let eligible=false;
    if(Number.isFinite(joined)&&mode==='rolling'){const days=Number(c.registration_days||0);eligible=days>0&&joined>=now-days*86400000&&joined<=now;}
    if(Number.isFinite(joined)&&mode==='fixed'){const a=c.registration_start_at?new Date(c.registration_start_at).getTime():NaN,b=c.registration_end_at?new Date(c.registration_end_at).getTime():NaN;eligible=Number.isFinite(a)&&Number.isFinite(b)&&b>=a&&joined>=a&&joined<=b;}
    if(!eligible&&status==='available'){status='not_eligible';reason='Only accounts registered within the specified new-user window can use this code.';}
   }
   return {...c,status,reason,uses_count:used.length,user_uses:mine};
  }).filter(c=>['available','upcoming','not_eligible','used','used_up'].includes(c.status));
  return res.status(200).json({success:true,coupons:rows});
 }catch(e){console.error('[coupons] list',e?.message||e);return res.status(500).json({success:false,message:'Could not load coupons right now.'});}
}