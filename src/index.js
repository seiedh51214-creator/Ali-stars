const money = n => Number(n).toLocaleString("fa-IR");
const admin = (id, env) => String(id) === String(env.ADMIN_TELEGRAM_ID);
async function tg(env, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)});
  const j = await r.json(); if (!j.ok) throw new Error(j.description || "Telegram API error"); return j.result;
}
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/health") return Response.json({ok:true,service:"ALI STARS",database:!!env.DB,telegramConfigured:!!env.BOT_TOKEN});
    if (u.pathname !== "/telegram/webhook" || req.method !== "POST") return new Response("Not found",{status:404});
    if (!env.DB || !env.BOT_TOKEN || !env.ADMIN_TELEGRAM_ID) return Response.json({ok:false,error:"Worker secrets or DB binding missing"},{status:503});
    let update; try { update=await req.json(); } catch { return new Response("Bad JSON",{status:400}); }
    try { if(update.message) await message(update.message,env); if(update.callback_query) await callback(update.callback_query,env); }
    catch(e) { console.error("update error",String(e)); }
    return Response.json({ok:true});
  }
};
async function message(m,env) {
  const id=String(m.from.id), chat=String(m.chat.id);
  await env.DB.prepare("INSERT INTO users(telegram_id,username,first_name) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name").bind(id,m.from.username||null,m.from.first_name||null).run();
  if(m.photo?.length) {
    const o=await env.DB.prepare("SELECT o.id FROM orders o JOIN users u ON u.id=o.user_id WHERE u.telegram_id=? AND o.status='awaiting_payment' ORDER BY o.id DESC LIMIT 1").bind(id).first();
    if(!o) return tg(env,"sendMessage",{chat_id:chat,text:"سفارش در انتظار پرداخت پیدا نشد."});
    const file=m.photo[m.photo.length-1].file_id;
    await env.DB.prepare("INSERT INTO payment_submissions(order_id,telegram_file_id) VALUES(?,?)").bind(o.id,file).run();
    await env.DB.prepare("UPDATE orders SET status='payment_submitted',updated_at=datetime('now') WHERE id=?").bind(o.id).run();
    await tg(env,"sendMessage",{chat_id:chat,text:`رسید سفارش #${o.id} دریافت شد و برای بررسی مدیر ارسال شد. ✅`});
    return tg(env,"sendPhoto",{chat_id:env.ADMIN_TELEGRAM_ID,photo:file,caption:`رسید جدید سفارش #${o.id} از کاربر ${id}`,reply_markup:{inline_keyboard:[[{text:"تأیید پرداخت",callback_data:`pay:approve:${o.id}`},{text:"رد پرداخت",callback_data:`pay:reject:${o.id}`}]]}});
  }
  const t=(m.text||"").trim();
  if(t==="/start"||t==="/menu") return menu(chat,env);
  if(t==="/myid") return tg(env,"sendMessage",{chat_id:chat,text:`شناسه تلگرام: ${id}`});
  if(t==="/admin"&&admin(id,env)) return tg(env,"sendMessage",{chat_id:chat,text:"پنل مدیریت ALI STARS",reply_markup:{inline_keyboard:[[{text:"سفارش‌ها",callback_data:"admin:orders"}],[{text:"محصولات",callback_data:"admin:products"}],[{text:"کاربران",callback_data:"admin:users"}]]}});
  if(t.startsWith("/addproduct ")&&admin(id,env)) {
    const p=t.slice(12).split("|").map(x=>x.trim());
    if(p.length<3||!["stars","gift"].includes(p[0])||!/^\d+$/.test(p[2])) return tg(env,"sendMessage",{chat_id:chat,text:"قالب: /addproduct stars|عنوان|قیمت_تومان|توضیحات"});
    await env.DB.prepare("INSERT INTO products(type,title,price_toman,description) VALUES(?,?,?,?)").bind(p[0],p[1],Number(p[2]),p[3]||null).run();
    return tg(env,"sendMessage",{chat_id:chat,text:"محصول ثبت شد. ✅"});
  }
  if(t.startsWith("/price ")&&admin(id,env)) {
    const [pid,price]=t.slice(7).trim().split(/\s+/);
    if(!/^\d+$/.test(pid||"")||!/^\d+$/.test(price||"")) return tg(env,"sendMessage",{chat_id:chat,text:"قالب: /price شناسه قیمت_تومان"});
    await env.DB.prepare("UPDATE products SET price_toman=?,updated_at=datetime('now') WHERE id=?").bind(Number(price),Number(pid)).run();
    return tg(env,"sendMessage",{chat_id:chat,text:"قیمت تغییر کرد. ✅"});
  }
  if(t.startsWith("/done ")&&admin(id,env)) {
    const oid=Number(t.slice(6).trim()); if(!Number.isSafeInteger(oid)) return;
    const o=await env.DB.prepare("SELECT user_id FROM orders WHERE id=? AND status='approved'").bind(oid).first();
    if(!o) return tg(env,"sendMessage",{chat_id:chat,text:"سفارش تأییدشده پیدا نشد."});
    await env.DB.prepare("UPDATE orders SET status='fulfilled',updated_at=datetime('now') WHERE id=?").bind(oid).run();
    const u=await env.DB.prepare("SELECT telegram_id FROM users WHERE id=?").bind(o.user_id).first();
    await tg(env,"sendMessage",{chat_id:u.telegram_id,text:`سفارش #${oid} تحویل داده شد. ممنون از خریدت! ⭐`});
    return tg(env,"sendMessage",{chat_id:chat,text:"تحویل سفارش ثبت شد. ✅"});
  }
  if(t.startsWith("/broadcast ")&&admin(id,env)) {
    const body=t.slice(11).trim(); if(!body) return;
    const users=await env.DB.prepare("SELECT telegram_id FROM users WHERE is_blocked=0").all(); let sent=0,failed=0;
    for(const u of users.results||[]) { try { await tg(env,"sendMessage",{chat_id:u.telegram_id,text:body}); sent++; } catch { failed++; } }
    await env.DB.prepare("INSERT INTO broadcasts(message_text,sent_count,failed_count) VALUES(?,?,?)").bind(body,sent,failed).run();
    return tg(env,"sendMessage",{chat_id:chat,text:`ارسال انجام شد. موفق: ${sent} | ناموفق: ${failed}`});
  }
  return tg(env,"sendMessage",{chat_id:chat,text:"برای مشاهده منو /start را بفرست."});
}
async function menu(chat,env) {
  return tg(env,"sendMessage",{chat_id:chat,text:"به فروشگاه ALI STARS خوش آمدی! ⭐\nمحصول موردنظرت را انتخاب کن:",reply_markup:{inline_keyboard:[[{text:"⭐ خرید Telegram Stars",callback_data:"shop:stars"}],[{text:"🎁 خرید Telegram Gifts",callback_data:"shop:gift"}],[{text:"📦 سفارش‌های من",callback_data:"orders:mine"}]]}});
}
async function callback(q,env) {
  const chat=String(q.message.chat.id), uid=String(q.from.id), d=q.data||"";
  await tg(env,"answerCallbackQuery",{callback_query_id:q.id});
  if(d.startsWith("shop:")) {
    const type=d.split(":")[1]; if(!["stars","gift"].includes(type)) return;
    const r=await env.DB.prepare("SELECT id,title,price_toman FROM products WHERE type=? AND active=1 ORDER BY sort_order,id").bind(type).all();
    const rows=(r.results||[]).map(p=>[{text:`${p.title} — ${money(p.price_toman)} تومان`,callback_data:`product:${p.id}`}]);
    return tg(env,"sendMessage",{chat_id:chat,text:rows.length?"محصول را انتخاب کن:":"فعلاً محصولی در این دسته ثبت نشده است.",reply_markup:{inline_keyboard:rows}});
  }
  if(d.startsWith("product:")) {
    const pid=Number(d.split(":")[1]), p=await env.DB.prepare("SELECT * FROM products WHERE id=? AND active=1").bind(pid).first();
    if(!p) return tg(env,"sendMessage",{chat_id:chat,text:"محصول در دسترس نیست."});
    const u=await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(uid).first();
    const r=await env.DB.prepare("INSERT INTO orders(user_id,total_toman) VALUES(?,?)").bind(u.id,p.price_toman).run(), oid=r.meta.last_row_id;
    await env.DB.prepare("INSERT INTO order_items(order_id,product_id,product_title_snapshot,quantity,unit_price_toman) VALUES(?,?,?,?,?)").bind(oid,p.id,p.title,1,p.price_toman).run();
    return tg(env,"sendMessage",{chat_id:chat,text:`سفارش #${oid} ثبت شد.\n${p.title}\nمبلغ: ${money(p.price_toman)} تومان\n\n${env.PAYMENT_DETAILS||"اطلاعات پرداخت هنوز توسط مدیر تنظیم نشده است."}\n\nپس از پرداخت، تصویر رسید را همین‌جا ارسال کن.`});
  }
  if(d==="orders:mine") {
    const r=await env.DB.prepare("SELECT id,status,total_toman FROM orders WHERE user_id=(SELECT id FROM users WHERE telegram_id=?) ORDER BY id DESC LIMIT 10").bind(uid).all();
    const labels={awaiting_payment:"در انتظار پرداخت",payment_submitted:"رسید ارسال شده",approved:"پرداخت تأیید شده",rejected:"پرداخت رد شده",fulfilled:"تحویل شده",cancelled:"لغو شده"};
    const lines=(r.results||[]).map(o=>`#${o.id} — ${labels[o.status]||o.status} — ${money(o.total_toman)} تومان`);
    return tg(env,"sendMessage",{chat_id:chat,text:lines.join("\n")||"هنوز سفارشی نداری."});
  }
  if(d.startsWith("pay:")) {
    if(!admin(uid,env)) return tg(env,"sendMessage",{chat_id:chat,text:"دسترسی غیرمجاز."});
    const [,action,num]=d.split(":"), oid=Number(num); if(!["approve","reject"].includes(action)) return;
    const o=await env.DB.prepare("SELECT user_id,status FROM orders WHERE id=?").bind(oid).first();
    if(!o||o.status!=="payment_submitted") return tg(env,"sendMessage",{chat_id:chat,text:"رسید این سفارش در انتظار بررسی نیست."});
    const next=action==="approve"?"approved":"rejected";
    await env.DB.prepare("UPDATE orders SET status=?,updated_at=datetime('now') WHERE id=?").bind(next,oid).run();
    await env.DB.prepare("UPDATE payment_submissions SET status=?,reviewed_at=datetime('now') WHERE order_id=? AND status='pending'").bind(next,oid).run();
    const u=await env.DB.prepare("SELECT telegram_id FROM users WHERE id=?").bind(o.user_id).first();
    await tg(env,"sendMessage",{chat_id:u.telegram_id,text:action==="approve"?`پرداخت سفارش #${oid} تأیید شد؛ منتظر تحویل مدیر باش. ✅`:`رسید سفارش #${oid} تأیید نشد؛ با پشتیبانی تماس بگیر.`});
    return tg(env,"sendMessage",{chat_id:chat,text:action==="approve"?"پرداخت تأیید شد.":"پرداخت رد شد."});
  }
  if(d.startsWith("admin:")) {
    if(!admin(uid,env)) return tg(env,"sendMessage",{chat_id:chat,text:"دسترسی غیرمجاز."});
    if(d==="admin:users") { const r=await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first(); return tg(env,"sendMessage",{chat_id:chat,text:`کاربران ثبت‌شده: ${money(r.n)}`}); }
    if(d==="admin:products") { const r=await env.DB.prepare("SELECT id,type,title,price_toman,active FROM products ORDER BY id DESC LIMIT 25").all(); return tg(env,"sendMessage",{chat_id:chat,text:(r.results||[]).map(p=>`#${p.id} [${p.type}] ${p.title} — ${money(p.price_toman)} تومان`).join("\n")||"محصولی ثبت نشده."}); }
    if(d==="admin:orders") { const r=await env.DB.prepare("SELECT id,status,total_toman FROM orders ORDER BY id DESC LIMIT 25").all(); return tg(env,"sendMessage",{chat_id:chat,text:(r.results||[]).map(o=>`#${o.id} — ${o.status} — ${money(o.total_toman)} تومان`).join("\n")||"سفارشی وجود ندارد."}); }
  }
}