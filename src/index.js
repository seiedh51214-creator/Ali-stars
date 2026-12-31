const money = n => Number(n || 0).toLocaleString("fa-IR");
const parseNumeric = value => Number(String(value ?? "").replace(/[۰-۹]/g, d => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[٬,،\s]/g, ""));
const isAdmin = (id, env) => String(id) === String(env.ADMIN_TELEGRAM_ID);

async function tg(env, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.description || "Telegram API error");
  return j.result;
}
async function emojiId(env, key) {
  const row = await env.DB.prepare("SELECT setting_value FROM bot_settings WHERE setting_key=?").bind("emoji_" + key).first();
  return row?.setting_value || null;
}
function emojiKeyForButton(data) {
  if (!data) return "button";
  if (data === "shop:stars") return "stars";
  if (data === "shop:gift") return "gifts";
  if (data.startsWith("product:view:")) return "product";
  if (data.startsWith("product:")) return "order";
  if (data.startsWith("orders:")) return "order";
  if (data.startsWith("pay:")) return "success";
  if (data.includes("cancel") || data === "ui:cancel") return "cancel";
  if (data.startsWith("admin:")) return "admin";
  return "button";
}
function emojiKeyForMessage(text) {
  const t = String(text || "");
  if (/استارز|Stars/i.test(t)) return "stars";
  if (/گیفت|هدیه/i.test(t)) return "gifts";
  if (/سفارش|رسید|پرداخت|تحویل/i.test(t)) return "order";
  if (/محصول موردنظرت|فهرست محصولات|محصولات فعال/i.test(t)) return "catalog";
  if (/محصول|کالا/i.test(t)) return "product";
  if (/مدیریت|پنل/i.test(t)) return "admin";
  if (/لغو|انصراف/i.test(t)) return "cancel";
  return "message";
}
async function decorateMarkup(env, source) {
  const markup = source ? structuredClone(source) : { inline_keyboard: [] };
  if (!markup.inline_keyboard) return markup;
  const cache = new Map();
  for (const row of markup.inline_keyboard) {
    for (const button of row) {
      if (!button.callback_data || button.icon_custom_emoji_id) continue;
      const key = emojiKeyForButton(button.callback_data);
      if (!cache.has(key)) cache.set(key, await emojiId(env, key));
      const id = cache.get(key);
      if (id) button.icon_custom_emoji_id = id;
    }
  }
  return markup;
}
async function richText(env, text, key) {
  const id = await emojiId(env, key);
  if (!id) return { text, entities: undefined };
  const fallback = ({stars:"⭐",gifts:"🎁",order:"📦",product:"✨",admin:"⚙️",cancel:"✖️",success:"✅",button:"✨",message:"✨"})[key] || "✨";
  return { text: fallback + " " + text, entities: [{ type: "custom_emoji", offset: 0, length: 2, custom_emoji_id: id }] };
}
async function sendRichMessage(env, chat, text, markup) {
  const key = emojiKeyForMessage(text);
  const rich = await richText(env, text, key);
  const decorated = await decorateMarkup(env, markup);
  const payload = { chat_id: chat, text: rich.text, ...(rich.entities ? { entities: rich.entities } : {}), ...(decorated && (decorated.inline_keyboard?.length || decorated.keyboard?.length || decorated.remove_keyboard || decorated.force_reply) ? { reply_markup: decorated } : {}) };
  try { return await tg(env, "sendMessage", payload); }
  catch (error) {
    if (!rich.entities && !decorated.inline_keyboard?.some(row => row.some(b => b.icon_custom_emoji_id))) throw error;
    const fallbackMarkup = structuredClone(decorated);
    for (const row of fallbackMarkup.inline_keyboard || []) for (const button of row) delete button.icon_custom_emoji_id;
    return tg(env, "sendMessage", { chat_id: chat, text, ...(fallbackMarkup.inline_keyboard?.length ? { reply_markup: fallbackMarkup } : {}) });
  }
}
const msg = async (env, chat, text, reply_markup) => {
  const markup = reply_markup ? structuredClone(reply_markup) : { inline_keyboard: [] };
  if (markup.inline_keyboard && !markup.inline_keyboard.some(row => row.some(b => b.callback_data === "ui:cancel"))) {
    markup.inline_keyboard.push([{ text: "✖️ لغو عملیات", callback_data: "ui:cancel" }]);
  }
  const buttons=(markup.inline_keyboard||[]).flat();
  if(buttons.length && buttons.every(b=>b.callback_data && b.text && !b.url && !b.web_app && !b.request_contact)){
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS bot_reply_menus(telegram_id TEXT NOT NULL,button_text TEXT NOT NULL,callback_data TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT(datetime('now')),PRIMARY KEY(telegram_id,button_text))").run();
    await env.DB.prepare("DELETE FROM bot_reply_menus WHERE telegram_id=?").bind(String(chat)).run();
    const rows=[];
    for(let i=0;i<buttons.length;i+=2)rows.push(buttons.slice(i,i+2));
    const statements=buttons.map(b=>env.DB.prepare("INSERT OR REPLACE INTO bot_reply_menus(telegram_id,button_text,callback_data) VALUES(?,?,?)").bind(String(chat),b.text,b.callback_data));
    if(statements.length)await env.DB.batch(statements);
    return sendRichMessage(env,chat,text,{keyboard:rows.map(row=>row.map(b=>({text:b.text}))),resize_keyboard:true,is_persistent:true});
  }
  return sendRichMessage(env, chat, text, markup);
};

async function getSession(env, id) {
  const r = await env.DB.prepare("SELECT state,data_json FROM admin_sessions WHERE telegram_id=?").bind(String(id)).first();
  if (!r) return null;
  try { return { state: r.state, data: JSON.parse(r.data_json || "{}") }; }
  catch { return { state: r.state, data: {} }; }
}
async function setSession(env, id, state, data = {}) {
  await env.DB.prepare("INSERT INTO admin_sessions(telegram_id,state,data_json,updated_at) VALUES(?,?,?,datetime('now')) ON CONFLICT(telegram_id) DO UPDATE SET state=excluded.state,data_json=excluded.data_json,updated_at=datetime('now')")
    .bind(String(id), state, JSON.stringify(data)).run();
}
async function clearSession(env, id) {
  await env.DB.prepare("DELETE FROM admin_sessions WHERE telegram_id=?").bind(String(id)).run();
}
async function sendSticker(env, chat, key) {
  const row = await env.DB.prepare("SELECT setting_value FROM bot_settings WHERE setting_key=?").bind("sticker_" + key).first();
  if (!row?.setting_value) return false;
  try { await tg(env, "sendSticker", { chat_id: chat, sticker: row.setting_value }); return true; }
  catch (e) { console.error("sticker send failed", key, String(e)); return false; }
}
async function sendMenu(chat, env) {
  await sendSticker(env, chat, "welcome");
  try { await tg(env, "setChatMenuButton", { menu_button: { type: "default" } }); } catch (error) { console.error("menu button reset failed", String(error)); }
  const commands = isAdmin(chat, env)
    ? "\n\nدستورهای قابل استفاده:\n/start یا /menu — نمایش منو\n/admin — پنل مدیریت\n/cancel — لغو مرحله جاری\n/myid — نمایش شناسه تلگرام\n/done شناسه — ثبت تحویل سفارش\n/broadcast متن — ارسال پیام همگانی"
    : "\n\nدستورهای قابل استفاده:\n/start یا /menu — نمایش فروشگاه\n/cancel — خروج از مرحله جاری\n/myid — نمایش شناسه تلگرام\nبرای دیدن سفارش‌ها از دکمه «سفارش‌های من» استفاده کن.";
  return msg(env, chat, "به فروشگاه ALI STARS خوش آمدی! ✨\nاز منوی زیر محصول موردنظرت را انتخاب کن:"+commands, {
    inline_keyboard: [
      [{ text: "⭐ خرید Telegram Stars", callback_data: "shop:stars" }],
      [{ text: "🎁 خرید Telegram Gifts", callback_data: "shop:gift" }],
      [{ text: "📦 سفارش‌های من", callback_data: "orders:mine" }]
    ]
  });
}
async function finishProduct(env, chat, adminId, photoFileId = null) {
  const s = await getSession(env, adminId);
  if (!s || s.state !== "product_photo") return;
  const d = s.data;
  await env.DB.prepare("INSERT INTO products(type,title,description,price_toman,stars_amount,photo_file_id) VALUES(?,?,?,?,?,?)")
    .bind(d.type, d.title, d.description || null, Number(d.price_toman), d.type === "stars" ? Number(d.stars_amount) : null, photoFileId).run();
  await clearSession(env, adminId);
  await sendSticker(env, chat, "product_added");
  await msg(env, chat, `محصول «${d.title}» با موفقیت ثبت شد. ✅\n${d.type === "stars" ? "تعداد استارز: " + money(d.stars_amount) + "\n" : ""}قیمت: ${money(d.price_toman)} تومان`, {
    inline_keyboard: [[{ text: "➕ افزودن محصول دیگر", callback_data: "admin:add" }], [{ text: "📋 فهرست محصولات", callback_data: "admin:products" }], [{ text: "🏠 منوی مدیریت", callback_data: "admin:home" }]]
  });
}


const MINI_APP_URL = "https://seiedh51214-creator.github.io/Ali-stars/";
const REQUIRED_CHANNEL = "@stars_gift_iran";
const CHANNEL_URL = "https://t.me/stars_gift_iran";

async function isChannelMember(env, telegramId) {
  try {
    const member = await tg(env, "getChatMember", { chat_id: REQUIRED_CHANNEL, user_id: Number(telegramId) });
    return ["creator", "administrator", "member"].includes(member.status) ||
      (member.status === "restricted" && member.is_member === true);
  } catch (error) {
    console.error("channel membership check failed", String(error));
    return false;
  }
}
async function showJoinPrompt(env, chat) {
  return sendRichMessage(env, chat, "برای استفاده از ربات ALI STARS ابتدا باید عضو کانال رسمی ما شوی. پس از عضویت، دکمهٔ بررسی عضویت را بزن.", {
    inline_keyboard: [
      [{ text: "📢 عضویت در کانال", url: CHANNEL_URL }],
      [{ text: "🔄 بررسی عضویت", callback_data: "channel:check" }]
    ]
  });
}
function apiCors(request) {
  const origin = request.headers.get("Origin") || "";
  const allowedOrigins = ["https://seiedh51214-creator.github.io"];
  const allowed = allowedOrigins.includes(origin) ? origin : "https://seiedh51214-creator.github.io";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
function apiJson(request, data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...apiCors(request) } });
}
async function verifyMiniAppInitData(initData, env) {
  if (!initData || initData.length > 8192) return null;
  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");
    if (!receivedHash) return null;
    params.delete("hash");
    params.delete("signature");
    const authDate = Number(params.get("auth_date"));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDate) || authDate > now + 60 || now - authDate > 86400) return null;
    const dataCheck = [...params.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => k + "=" + v).join("\n");
    const enc = new TextEncoder();
    // Telegram Mini Apps: secret_key = HMAC_SHA256(key=bot_token, data="WebAppData")
    const botKey = await crypto.subtle.importKey("raw", enc.encode(env.BOT_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const secret = await crypto.subtle.sign("HMAC", botKey, enc.encode("WebAppData"));
    const signingKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", signingKey, enc.encode(dataCheck)));
    const actualHash = [...signature].map(b => b.toString(16).padStart(2, "0")).join("");
    if (actualHash.length !== receivedHash.length) return null;
    let mismatch = 0;
    for (let i=0;i<actualHash.length;i++) mismatch |= actualHash.charCodeAt(i) ^ receivedHash.toLowerCase().charCodeAt(i);
    if (mismatch !== 0) return null;
    const user = JSON.parse(params.get("user") || "null");
    if (!user || !Number.isSafeInteger(Number(user.id))) return null;
    return user;
  } catch (error) {
    console.error("Mini App initData validation failed", String(error));
    return null;
  }
}

async function ensureColumn(env, table, column, definition) {
  const info=await env.DB.prepare("PRAGMA table_info("+table+")").all();
  if(!(info.results||[]).some(row=>row.name===column)) {
    await env.DB.prepare("ALTER TABLE "+table+" ADD COLUMN "+column+" "+definition).run();
  }
}
async function ensureCommerceColumns(env) {
  await ensureColumn(env,"users","phone_number","TEXT");
  await ensureColumn(env,"orders","support_phone","TEXT");
  await ensureColumn(env,"orders","gift_telegram_id","TEXT");
  await ensureColumn(env,"orders","subtotal_toman","INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(env,"orders","discount_toman","INTEGER NOT NULL DEFAULT 0");
  await ensureColumn(env,"orders","archived_at","TEXT");
  await ensureColumn(env,"orders","customer_hidden_at","TEXT");
}
async function loyaltyDiscount(env,userId,subtotal) { const row=await env.DB.prepare("SELECT COALESCE(SUM(total_toman),0) AS spent FROM orders WHERE user_id=? AND status IN ('approved','fulfilled')").bind(userId).first(); const spent=Number(row?.spent||0); const eligible=spent>1000000; return {spent,eligible,discount:eligible?Math.floor(Number(subtotal)*3/100):0}; }

async function ensureWebAuthTables(env) { await ensureCommerceColumns(env);
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS web_login_challenges(token TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'pending',telegram_id TEXT,session_hash TEXT,expires_at INTEGER NOT NULL,created_at TEXT DEFAULT (datetime('now')))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS web_sessions(token_hash TEXT PRIMARY KEY,telegram_id TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at TEXT DEFAULT (datetime('now')))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'general',order_id INTEGER,is_read INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT(datetime('now')))").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id,is_read,created_at DESC)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS support_threads(id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'open',expires_at INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT(datetime('now')),updated_at TEXT NOT NULL DEFAULT(datetime('now')))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS support_messages(id INTEGER PRIMARY KEY AUTOINCREMENT,thread_id INTEGER NOT NULL,sender_role TEXT NOT NULL CHECK(sender_role IN('user','admin')),sender_telegram_id TEXT NOT NULL,message_text TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT(datetime('now')))").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_support_threads_expiry ON support_threads(expires_at,status)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_support_messages_thread ON support_messages(thread_id,id)").run();
}
async function sha256(value) {
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,"0")).join("");
}
function randomToken() {
  const bytes=crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map(x=>x.toString(16).padStart(2,"0")).join("");
}
async function miniAppUser(request, env) {
  await ensureWebAuthTables(env);
  const initData = request.headers.get("X-Telegram-Init-Data") || "";
  let user = await verifyMiniAppInitData(initData, env);
  if (!user) {
    const bearer=(request.headers.get("Authorization")||"").replace(/^Bearer\s+/i,"");
    if (bearer && bearer.length===64) {
      await ensureWebAuthTables(env);
      const tokenHash=await sha256(bearer);
      const session=await env.DB.prepare("SELECT telegram_id FROM web_sessions WHERE token_hash=? AND expires_at>?").bind(tokenHash,Math.floor(Date.now()/1000)).first();
      if(session) {
        const dbUser=await env.DB.prepare("SELECT telegram_id,username,first_name FROM users WHERE telegram_id=?").bind(String(session.telegram_id)).first();
        if(dbUser) user={id:Number(dbUser.telegram_id),username:dbUser.username||"",first_name:dbUser.first_name||""};
      }
    }
  }
  if (!user) return { error: "نشست معتبر نیست. از طریق ربات تلگرام وارد شو.", status: 401 };
  const blockedUser=await env.DB.prepare("SELECT is_blocked FROM users WHERE telegram_id=?").bind(String(user.id)).first();
  if(blockedUser?.is_blocked && !isAdmin(user.id,env)) return { error: "دسترسی این حساب به فروشگاه غیرفعال شده است.", status: 403 };
  // Website access is independent of optional channel membership.
  await env.DB.prepare("INSERT INTO users(telegram_id,username,first_name) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name")
    .bind(String(user.id), user.username || null, user.first_name || null).run();
  const profile=await env.DB.prepare("SELECT phone_number FROM users WHERE telegram_id=?").bind(String(user.id)).first();
  user.phone_number=profile?.phone_number||"";
  return { user };
}
async function handleApi(request, env, url) {
  const path = url.pathname;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: apiCors(request) });
  if (path === "/api/login/start" && request.method === "POST") {
    await ensureWebAuthTables(env);
    const token=randomToken().slice(0,56), expires=Math.floor(Date.now()/1000)+600;
    await env.DB.prepare("INSERT INTO web_login_challenges(token,status,expires_at) VALUES(?,'pending',?)").bind(token,expires).run();
    const me=await tg(env,"getMe",{});
    return apiJson(request,{ok:true,challenge:token,bot_url:"https://t.me/"+me.username+"?start=web_"+token,expires_in:600});
  }
  if (path === "/api/login/status" && request.method === "GET") {
    await ensureWebAuthTables(env);
    const token=url.searchParams.get("challenge")||"";
    if(!/^[a-f0-9]{56}$/.test(token))return apiJson(request,{ok:false,error:"درخواست ورود معتبر نیست."},400);
    const row=await env.DB.prepare("SELECT status,telegram_id,session_hash,expires_at FROM web_login_challenges WHERE token=?").bind(token).first();
    if(!row||row.expires_at<Math.floor(Date.now()/1000))return apiJson(request,{ok:false,error:"مهلت ورود تمام شده است."},410);
    if(row.status!=="verified")return apiJson(request,{ok:true,status:"pending"});
    const raw=await env.DB.prepare("SELECT token_hash FROM web_sessions WHERE token_hash=? AND expires_at>?").bind(await sha256(row.session_hash),Math.floor(Date.now()/1000)).first();
    if(!raw)return apiJson(request,{ok:false,error:"نشست ورود منقضی شده است."},410);
    const u=await env.DB.prepare("SELECT telegram_id,username,first_name FROM users WHERE telegram_id=?").bind(String(row.telegram_id)).first();
    return apiJson(request,{ok:true,status:"verified",session_token:row.session_hash,user:{id:String(u.telegram_id),username:u.username||"",first_name:u.first_name||"",role:isAdmin(u.telegram_id,env)?"admin":"customer"}});
  }
  if (path === "/api/login/logout" && request.method === "POST") {
    await ensureWebAuthTables(env);
    const bearer=(request.headers.get("Authorization")||"").replace(/^Bearer\s+/i,"");
    if(bearer.length===64)await env.DB.prepare("DELETE FROM web_sessions WHERE token_hash=?").bind(await sha256(bearer)).run();
    return apiJson(request,{ok:true});
  }
  if (path === "/api/products" && request.method === "GET") {
    const r = await env.DB.prepare("SELECT id,type,title,description,price_toman,stars_amount,photo_file_id FROM products WHERE active=1 ORDER BY sort_order,id").all();
    const products = (r.results || []).map(p => ({
      id: p.id, type: p.type, title: p.title, description: p.description || "",
      price_toman: p.price_toman, stars_amount: p.stars_amount,
      photo_url: p.photo_file_id ? url.origin + "/api/product-image?id=" + p.id : null
    }));
    return apiJson(request, { ok: true, products });
  }
  if (path === "/api/product-image" && request.method === "GET") {
    const id = Number(url.searchParams.get("id"));
    if (!Number.isSafeInteger(id) || id < 1) return new Response("Not found", { status: 404, headers: apiCors(request) });
    const product = await env.DB.prepare("SELECT photo_file_id FROM products WHERE id=? AND active=1").bind(id).first();
    if (!product?.photo_file_id) return new Response("Not found", { status: 404, headers: apiCors(request) });
    const tgResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getFile?file_id=" + encodeURIComponent(product.photo_file_id));
    const tgResult = await tgResponse.json();
    if (!tgResult.ok || !tgResult.result?.file_path) return new Response("Image unavailable", { status: 404, headers: apiCors(request) });
    const imageResponse = await fetch("https://api.telegram.org/file/bot" + env.BOT_TOKEN + "/" + tgResult.result.file_path);
    if (!imageResponse.ok) return new Response("Image unavailable", { status: 502, headers: apiCors(request) });
    const headers = new Headers(apiCors(request));
    headers.set("Content-Type", imageResponse.headers.get("Content-Type") || "image/jpeg");
    headers.set("Cache-Control", "public, max-age=3600");
    return new Response(imageResponse.body, { status: 200, headers });
  }
  if (path === "/api/session" && request.method === "GET") {
    const auth = await miniAppUser(request, env);
    if (auth.error) return apiJson(request, { ok: false, error: auth.error, needJoin: !!auth.needJoin }, auth.status);
    return apiJson(request, { ok: true, user: { id: String(auth.user.id), first_name: auth.user.first_name || "", username: auth.user.username || "", phone_number: auth.user.phone_number || "", role: isAdmin(auth.user.id, env) ? "admin" : "customer" }, channel: REQUIRED_CHANNEL });
  }
  if (path === "/api/notifications" && request.method === "GET") {
    const auth=await miniAppUser(request,env);if(auth.error)return apiJson(request,{ok:false,error:auth.error},auth.status);
    const user=await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(String(auth.user.id)).first();
    const rows=await env.DB.prepare("SELECT id,title,body,kind,order_id,is_read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50").bind(user.id).all();
    return apiJson(request,{ok:true,notifications:rows.results||[]});
  }
  if (path === "/api/notifications/read" && request.method === "POST") {
    const auth=await miniAppUser(request,env);if(auth.error)return apiJson(request,{ok:false,error:auth.error},auth.status);
    const user=await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(String(auth.user.id)).first();
    await env.DB.prepare("UPDATE notifications SET is_read=1 WHERE user_id=?").bind(user.id).run();
    return apiJson(request,{ok:true});
  }
  if (path === "/api/support/messages" && (request.method === "GET" || request.method === "POST")) {
    const auth=await miniAppUser(request,env);if(auth.error)return apiJson(request,{ok:false,error:auth.error},auth.status);
    const user=await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(String(auth.user.id)).first();
    const now=Math.floor(Date.now()/1000);
    await env.DB.prepare("DELETE FROM support_messages WHERE thread_id IN (SELECT id FROM support_threads WHERE expires_at<=?)").bind(now).run();
    await env.DB.prepare("DELETE FROM support_threads WHERE expires_at<=?").bind(now).run();
    if(request.method==="GET"){
      const thread=await env.DB.prepare("SELECT id,expires_at,status FROM support_threads WHERE user_id=? AND status='open' AND expires_at>? ORDER BY id DESC LIMIT 1").bind(user.id,now).first();
      const rows=thread?await env.DB.prepare("SELECT id,sender_role,message_text,created_at FROM support_messages WHERE thread_id=? ORDER BY id").bind(thread.id).all():{results:[]};
      return apiJson(request,{ok:true,thread:thread||null,messages:rows.results||[]});
    }
    let body;try{body=await request.json()}catch{return apiJson(request,{ok:false,error:"پیام معتبر نیست."},400)}
    const message=String(body.message||"").trim();if(!message||message.length>2000)return apiJson(request,{ok:false,error:"پیام باید بین ۱ تا ۲۰۰۰ نویسه باشد."},400);
    let thread=await env.DB.prepare("SELECT id FROM support_threads WHERE user_id=? AND status='open' AND expires_at>? ORDER BY id DESC LIMIT 1").bind(user.id,now).first();
    if(!thread){const created=await env.DB.prepare("INSERT INTO support_threads(user_id,expires_at) VALUES(?,?)").bind(user.id,now+86400).run();thread={id:created.meta.last_row_id};}
    await env.DB.batch([
      env.DB.prepare("INSERT INTO support_messages(thread_id,sender_role,sender_telegram_id,message_text) VALUES(?,'user',?,?)").bind(thread.id,String(auth.user.id),message),
      env.DB.prepare("UPDATE support_threads SET expires_at=?,updated_at=datetime('now'),status='open' WHERE id=?").bind(now+86400,thread.id)
    ]);
    try{await msg(env,env.ADMIN_TELEGRAM_ID,"📩 پیام پشتیبانی جدید\nگفت‌وگو #"+thread.id+"\nکاربر: "+String(auth.user.id)+"\n"+message);}catch(e){console.error("support admin alert failed",String(e));}
    return apiJson(request,{ok:true,thread_id:thread.id,expires_at:now+86400});
  }
  if (path.startsWith("/api/admin/")) {
    const auth = await miniAppUser(request, env);
    if (auth.error) return apiJson(request, { ok:false, error:auth.error, needJoin:!!auth.needJoin }, auth.status);
    if (!isAdmin(auth.user.id, env)) return apiJson(request, { ok:false, error:"دسترسی مدیریت لازم است." }, 403);
    if (path === "/api/admin/support" && request.method === "GET") {
      const now=Math.floor(Date.now()/1000);
      await env.DB.prepare("DELETE FROM support_messages WHERE thread_id IN (SELECT id FROM support_threads WHERE expires_at<=?)").bind(now).run();
      await env.DB.prepare("DELETE FROM support_threads WHERE expires_at<=?").bind(now).run();
      const rows=await env.DB.prepare("SELECT t.id,t.status,t.expires_at,t.updated_at,u.telegram_id,u.username,u.first_name,(SELECT message_text FROM support_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_message,(SELECT COUNT(*) FROM support_messages m WHERE m.thread_id=t.id) AS message_count FROM support_threads t JOIN users u ON u.id=t.user_id WHERE t.expires_at>? ORDER BY t.updated_at DESC LIMIT 100").bind(Math.floor(Date.now()/1000)).all();
      return apiJson(request,{ok:true,threads:rows.results||[]});
    }
    if (path === "/api/admin/support/messages" && request.method === "GET") {
      const id=Number(url.searchParams.get("thread"));if(!Number.isSafeInteger(id)||id<1)return apiJson(request,{ok:false,error:"شناسه گفت‌وگو معتبر نیست."},400);
      const thread=await env.DB.prepare("SELECT t.id,t.expires_at,t.status,u.telegram_id FROM support_threads t JOIN users u ON u.id=t.user_id WHERE t.id=?").bind(id).first();
      if(!thread)return apiJson(request,{ok:false,error:"گفت‌وگو پیدا نشد."},404);
      const rows=await env.DB.prepare("SELECT id,sender_role,sender_telegram_id,message_text,created_at FROM support_messages WHERE thread_id=? ORDER BY id").bind(id).all();
      return apiJson(request,{ok:true,thread,messages:rows.results||[]});
    }
    if (path === "/api/admin/support/reply" && request.method === "POST") {
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const id=Number(b.thread_id),message=String(b.message||"").trim();if(!Number.isSafeInteger(id)||id<1||!message||message.length>2000)return apiJson(request,{ok:false,error:"اطلاعات پاسخ معتبر نیست."},400);
      const thread=await env.DB.prepare("SELECT t.id,t.user_id,u.telegram_id FROM support_threads t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.status='open' AND t.expires_at>?").bind(id,Math.floor(Date.now()/1000)).first();
      if(!thread)return apiJson(request,{ok:false,error:"مهلت این گفت‌وگو تمام شده است."},410);
      await env.DB.batch([
        env.DB.prepare("INSERT INTO support_messages(thread_id,sender_role,sender_telegram_id,message_text) VALUES(?,'admin',?,?)").bind(id,String(auth.user.id),message),
        env.DB.prepare("UPDATE support_threads SET expires_at=?,updated_at=datetime('now') WHERE id=?").bind(Math.floor(Date.now()/1000)+86400,id),
        env.DB.prepare("INSERT INTO notifications(user_id,title,body,kind) VALUES(?,?,?,'support')").bind(thread.user_id,"پاسخ پشتیبانی",message)
      ]);
      try{await msg(env,thread.telegram_id,"📩 پاسخ پشتیبانی ALI STARS\n"+message);}catch(e){console.error("support reply telegram failed",String(e));}
      return apiJson(request,{ok:true});
    }
    if (path === "/api/admin/receipt" && request.method === "GET") {
      const orderId=Number(url.searchParams.get("id"));
      if(!Number.isSafeInteger(orderId)||orderId<1)return new Response("Not found",{status:404,headers:apiCors(request)});
      const receipt=await env.DB.prepare("SELECT telegram_file_id FROM payment_submissions WHERE order_id=? ORDER BY rowid DESC LIMIT 1").bind(orderId).first();
      if(!receipt?.telegram_file_id)return new Response("Receipt not found",{status:404,headers:apiCors(request)});
      const file=await tg(env,"getFile",{file_id:receipt.telegram_file_id});
      const imageResponse=await fetch("https://api.telegram.org/file/bot"+env.BOT_TOKEN+"/"+file.file_path);
      if(!imageResponse.ok)return new Response("Receipt unavailable",{status:502,headers:apiCors(request)});
      const headers=new Headers(apiCors(request));headers.set("Content-Type",imageResponse.headers.get("Content-Type")||"image/jpeg");headers.set("Cache-Control","private, no-store");
      return new Response(imageResponse.body,{status:200,headers});
    }
    if (path === "/api/admin/payment-settings" && request.method === "GET") {
      const row=await env.DB.prepare("SELECT setting_value FROM bot_settings WHERE setting_key=?").bind("payment_details").first();
      return apiJson(request,{ok:true,details:row?.setting_value||""});
    }
    if (path === "/api/admin/payment-settings" && request.method === "PUT") {
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const details=String(b.details||"").trim();
      if(details.length>1200)return apiJson(request,{ok:false,error:"اطلاعات پرداخت حداکثر ۱۲۰۰ نویسه باشد."},400);
      await env.DB.prepare("INSERT INTO bot_settings(setting_key,setting_value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=datetime('now')").bind("payment_details",details).run();
      return apiJson(request,{ok:true});
    }
    if (path === "/api/admin/summary" && request.method === "GET") {
      const [products,users,orders,pending,revenue] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE active=1").first(),
        env.DB.prepare("SELECT COUNT(*) AS n FROM users").first(),
        env.DB.prepare("SELECT COUNT(*) AS n FROM orders").first(),
        env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE status IN ('awaiting_payment','payment_submitted')").first(),
        env.DB.prepare("SELECT COALESCE(SUM(total_toman),0) AS n FROM orders WHERE status IN ('approved','fulfilled')").first()
      ]);
      return apiJson(request,{ok:true,stats:{products:products?.n||0,users:users?.n||0,orders:orders?.n||0,pending:pending?.n||0,revenue:revenue?.n||0}});
    }
    if (path === "/api/admin/orders" && request.method === "GET") {
      await ensureCommerceColumns(env);
      const view=url.searchParams.get("view")==="archived"?"archived":"active";
      const r=await env.DB.prepare("SELECT o.id,o.status,o.total_toman,o.subtotal_toman,o.discount_toman,o.created_at,o.archived_at,o.gift_username,o.gift_telegram_id,o.support_phone,u.telegram_id,u.username,u.first_name,(SELECT json_group_array(json_object('title',i.product_title_snapshot,'quantity',i.quantity,'unit_price_toman',i.unit_price_toman)) FROM order_items i WHERE i.order_id=o.id) AS items_json,EXISTS(SELECT 1 FROM payment_submissions ps WHERE ps.order_id=o.id) AS has_receipt FROM orders o JOIN users u ON u.id=o.user_id WHERE ((?='archived' AND o.archived_at IS NOT NULL) OR (?='active' AND o.archived_at IS NULL)) ORDER BY o.id DESC LIMIT 200").bind(view,view).all();
      return apiJson(request,{ok:true,view,orders:(r.results||[]).map(o=>({...o,items:JSON.parse(o.items_json||"[]")}))});
    }
    if (path === "/api/admin/order-archive" && request.method === "POST") {
      await ensureCommerceColumns(env);
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const id=Number(b.id),action=String(b.action||"archive");
      if(!Number.isSafeInteger(id)||id<1||!["archive","restore"].includes(action))return apiJson(request,{ok:false,error:"درخواست بایگانی معتبر نیست."},400);
      const order=await env.DB.prepare("SELECT id,status,archived_at FROM orders WHERE id=?").bind(id).first();
      if(!order)return apiJson(request,{ok:false,error:"سفارش پیدا نشد."},404);
      if(action==="archive"&&!["fulfilled","cancelled"].includes(order.status))return apiJson(request,{ok:false,error:"فقط سفارش‌های تحویل‌شده یا لغوشده قابل بایگانی هستند."},409);
      if(action==="archive"&&order.archived_at)return apiJson(request,{ok:false,error:"این سفارش قبلاً بایگانی شده است."},409);
      if(action==="restore"&&!order.archived_at)return apiJson(request,{ok:false,error:"این سفارش در بایگانی نیست."},409);
      await env.DB.batch([
        env.DB.prepare("UPDATE orders SET archived_at=? WHERE id=?").bind(action==="archive"?new Date().toISOString():null,id),
        env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind(action==="archive"?"order_archived":"order_restored","order",String(id),"status="+order.status)
      ]);
      return apiJson(request,{ok:true,archived:action==="archive"});
    }
    if (path === "/api/admin/users" && request.method === "GET") {
      const r=await env.DB.prepare("SELECT id,telegram_id,username,first_name,is_blocked FROM users ORDER BY id DESC LIMIT 200").all();
      return apiJson(request,{ok:true,users:r.results||[]});
    }
    if (path === "/api/admin/product-image" && request.method === "POST") {
      let form;try{form=await request.formData()}catch{return apiJson(request,{ok:false,error:"فایل تصویر معتبر نیست."},400)}
      const id=Number(form.get("id")),photo=form.get("photo");
      if(!Number.isSafeInteger(id)||id<1||!photo||typeof photo==="string"||!String(photo.type||"").startsWith("image/")||photo.size>5*1024*1024)return apiJson(request,{ok:false,error:"تصویر باید معتبر و حداکثر ۵ مگابایت باشد."},400);
      const upload=new FormData();upload.append("chat_id",String(env.ADMIN_TELEGRAM_ID));upload.append("photo",photo,"product-image");
      const response=await fetch("https://api.telegram.org/bot"+env.BOT_TOKEN+"/sendPhoto",{method:"POST",body:upload});
      const result=await response.json();if(!result.ok)return apiJson(request,{ok:false,error:"ارسال تصویر به تلگرام ناموفق بود."},502);
      const photos=result.result?.photo||[];const fileId=photos[photos.length-1]?.file_id;
      if(!fileId)return apiJson(request,{ok:false,error:"شناسه تصویر دریافت نشد."},502);
      await env.DB.prepare("UPDATE products SET photo_file_id=?,updated_at=datetime('now') WHERE id=?").bind(fileId,id).run();
      return apiJson(request,{ok:true});
    }
    if (path === "/api/admin/products" && request.method === "GET") {
      const r=await env.DB.prepare("SELECT id,type,title,description,price_toman,stars_amount,active,photo_file_id FROM products ORDER BY sort_order,id DESC").all();
      return apiJson(request,{ok:true,products:(r.results||[]).map(p=>({...p,photo_url:p.photo_file_id?url.origin+"/api/product-image?id="+p.id:null}))});
    }
    if (path === "/api/admin/products" && request.method === "POST") {
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const type=b.type==="gift"?"gift":"stars", title=String(b.title||"").trim(), price=Number(b.price_toman), amount=type==="stars"?Number(b.stars_amount):null;
      if(title.length<2||title.length>80||!Number.isSafeInteger(price)||price<1||(type==="stars"&&(!Number.isSafeInteger(amount)||amount<1)))return apiJson(request,{ok:false,error:"اطلاعات محصول معتبر نیست."},400);
      const result=await env.DB.prepare("INSERT INTO products(type,title,description,price_toman,stars_amount) VALUES(?,?,?,?,?)").bind(type,title,String(b.description||"").slice(0,500)||null,price,amount).run();
      return apiJson(request,{ok:true,id:result.meta.last_row_id},201);
    }
    if (path === "/api/admin/products" && request.method === "PUT") {
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const id=Number(b.id),title=String(b.title||"").trim(),price=Number(b.price_toman),amount=b.stars_amount==null?null:Number(b.stars_amount);
      if(!Number.isSafeInteger(id)||id<1||title.length<2||title.length>80||!Number.isSafeInteger(price)||price<1)return apiJson(request,{ok:false,error:"اطلاعات محصول معتبر نیست."},400);
      await env.DB.prepare("UPDATE products SET title=?,description=?,price_toman=?,stars_amount=?,active=?,updated_at=datetime('now') WHERE id=?").bind(title,String(b.description||"").slice(0,500)||null,price,amount,b.active===false?0:1,id).run();
      return apiJson(request,{ok:true});
    }
    if (path === "/api/admin/products" && request.method === "DELETE") {
      const id=Number(url.searchParams.get("id"));if(!Number.isSafeInteger(id)||id<1)return apiJson(request,{ok:false,error:"شناسه محصول معتبر نیست."},400);
      await env.DB.prepare("UPDATE order_items SET product_id=NULL WHERE product_id=?").bind(id).run();
      await env.DB.prepare("DELETE FROM products WHERE id=?").bind(id).run();
      return apiJson(request,{ok:true});
    }
    if (path === "/api/admin/user-block" && request.method === "POST") {
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const telegramId=String(b.telegram_id||"");
      if(!/^\\d{4,20}$/.test(telegramId))return apiJson(request,{ok:false,error:"شناسه کاربر معتبر نیست."},400);
      await env.DB.prepare("UPDATE users SET is_blocked=? WHERE telegram_id=?").bind(b.blocked?1:0,telegramId).run();
      return apiJson(request,{ok:true});
    }
    if (path === "/api/admin/broadcast" && request.method === "POST") {
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const message=String(b.message||"").trim();
      if(!message||message.length>3000)return apiJson(request,{ok:false,error:"متن پیام باید بین ۱ تا ۳۰۰۰ نویسه باشد."},400);
      const users=await env.DB.prepare("SELECT telegram_id FROM users WHERE is_blocked=0").all();
      let sent=0,failed=0;
      for(const u of users.results||[]){try{await msg(env,u.telegram_id,message);sent++;}catch{failed++;}}
      await env.DB.prepare("INSERT INTO broadcasts(message_text,sent_count,failed_count) VALUES(?,?,?)").bind(message,sent,failed).run();
      return apiJson(request,{ok:true,sent,failed});
    }
    if (path === "/api/admin/order-status" && request.method === "POST") {
      let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
      const id=Number(b.id),next=String(b.status||"");
      if(!Number.isSafeInteger(id)||id<1||!["approved","rejected","fulfilled","cancelled"].includes(next))return apiJson(request,{ok:false,error:"وضعیت سفارش معتبر نیست."},400);
      const order=await env.DB.prepare("SELECT o.id,o.user_id,o.status,u.telegram_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?").bind(id).first();
      if(!order)return apiJson(request,{ok:false,error:"سفارش پیدا نشد."},404);
      const allowed={
        payment_submitted:["approved","rejected"],
        approved:["fulfilled"],
        awaiting_payment:["cancelled"],
        rejected:["cancelled"]
      };
      if(!(allowed[order.status]||[]).includes(next))return apiJson(request,{ok:false,error:"این تغییر وضعیت برای مرحله فعلی سفارش مجاز نیست."},409);
      const statements=[];
      statements.push(env.DB.prepare("UPDATE orders SET status=?,updated_at=datetime('now') WHERE id=? AND status=?").bind(next,id,order.status));
      if(next==="approved"||next==="rejected") {
        const receipt=await env.DB.prepare("SELECT id,status FROM payment_submissions WHERE order_id=? ORDER BY id DESC LIMIT 1").bind(id).first();
        if(!receipt||receipt.status!=="pending")return apiJson(request,{ok:false,error:"رسید در انتظار بررسی برای این سفارش پیدا نشد."},409);
        statements.push(env.DB.prepare("UPDATE payment_submissions SET status=?,reviewed_at=datetime('now') WHERE id=? AND status='pending'").bind(next,receipt.id));
      }
      statements.push(env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind("order_status_changed","order",String(id),order.status+" -> "+next));
      if(next==="approved")statements.push(env.DB.prepare("INSERT INTO notifications(user_id,title,body,kind,order_id) VALUES(?,?,?,?,?)").bind(order.user_id,"تأیید رسید","رسید سفارش #"+id+" توسط مدیر تأیید شد. وضعیت سفارش در بخش سفارش‌های من قابل مشاهده است. ✅","receipt_approved",id));
      else if(next==="rejected")statements.push(env.DB.prepare("INSERT INTO notifications(user_id,title,body,kind,order_id) VALUES(?,?,?,?,?)").bind(order.user_id,"رسید نیازمند اصلاح","رسید سفارش #"+id+" تأیید نشد. لطفاً جزئیات سفارش را بررسی و در صورت نیاز دوباره ارسال کن.","receipt_rejected",id));
      await env.DB.batch(statements);
      const notices={approved:"پرداخت سفارش شما تأیید شد. برای ادامه مراحل، منتظر پیام بعدی باشید. ✅",rejected:"رسید پرداخت سفارش شما تأیید نشد. لطفاً برای پیگیری با پشتیبانی ارتباط بگیر.",fulfilled:"سفارش شما تحویل داده شد. ممنون از اعتمادت به ALI STARS! ⭐",cancelled:"سفارش شما لغو شد."};
      if(notices[next]){try{await msg(env,order.telegram_id,"وضعیت سفارش #"+id+" تغییر کرد.\n"+notices[next]);}catch(error){console.error("order notification failed",String(error));}}
      return apiJson(request,{ok:true});
    }
    return apiJson(request,{ok:false,error:"مسیر مدیریت پیدا نشد."},404);
  }
  if (path === "/api/orders/receipt" && request.method === "POST") {
    const auth=await miniAppUser(request,env);
    if(auth.error)return apiJson(request,{ok:false,error:auth.error,needJoin:!!auth.needJoin},auth.status);
    let form;try{form=await request.formData()}catch{return apiJson(request,{ok:false,error:"فایل رسید معتبر نیست."},400)}
    const orderId=Number(form.get("orderId")),photo=form.get("photo");
    if(!Number.isSafeInteger(orderId)||orderId<1||!photo||typeof photo==="string"||!String(photo.type||"").startsWith("image/")||photo.size>5*1024*1024)return apiJson(request,{ok:false,error:"رسید باید تصویر معتبر و حداکثر ۵ مگابایت باشد."},400);
    const order=await env.DB.prepare("SELECT o.id,o.status,u.telegram_id FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=? AND u.telegram_id=?").bind(orderId,String(auth.user.id)).first();
    if(!order)return apiJson(request,{ok:false,error:"سفارش متعلق به این حساب نیست."},404);
    if(!["awaiting_payment","rejected"].includes(order.status))return apiJson(request,{ok:false,error:"این سفارش در وضعیت دریافت رسید نیست."},409);
    const upload=new FormData();upload.append("chat_id",String(env.ADMIN_TELEGRAM_ID));upload.append("photo",photo,"payment-receipt");upload.append("caption","رسید جدید سفارش #"+orderId+" از کاربر "+String(auth.user.id));
    const response=await fetch("https://api.telegram.org/bot"+env.BOT_TOKEN+"/sendPhoto",{method:"POST",body:upload});
    let result;try{result=await response.json()}catch{return apiJson(request,{ok:false,error:"ارسال رسید به مدیر ناموفق بود."},502)}
    if(!response.ok||!result.ok)return apiJson(request,{ok:false,error:"ارسال رسید به مدیر ناموفق بود."},502);
    const photos=result.result?.photo||[],fileId=photos[photos.length-1]?.file_id;
    if(!fileId)return apiJson(request,{ok:false,error:"شناسه رسید دریافت نشد."},502);
    const dbBuyer=await env.DB.prepare("SELECT user_id FROM orders WHERE id=?").bind(orderId).first();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO payment_submissions(order_id,telegram_file_id) VALUES(?,?)").bind(orderId,fileId),
      env.DB.prepare("UPDATE orders SET status='payment_submitted',updated_at=datetime('now') WHERE id=? AND status IN ('awaiting_payment','rejected')").bind(orderId),
      env.DB.prepare("INSERT INTO notifications(user_id,title,body,kind,order_id) VALUES(?,?,?,?,?)").bind(dbBuyer.user_id,"رسید ثبت شد","رسید سفارش #"+orderId+" با موفقیت ثبت شد. لطفاً زمان بررسی مدیر را در نظر بگیر؛ پس از تأیید، اعلان «تأیید رسید» در همین بخش نمایش داده می‌شود.","receipt_submitted",orderId),
      env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind("website_receipt_submitted","order",String(orderId),"website")
    ]);
    return apiJson(request,{ok:true});
  }
  if (path === "/api/orders/hide" && request.method === "POST") {
    await ensureCommerceColumns(env);
    const auth=await miniAppUser(request,env);if(auth.error)return apiJson(request,{ok:false,error:auth.error},auth.status);
    let b;try{b=await request.json()}catch{return apiJson(request,{ok:false,error:"درخواست نامعتبر است."},400)}
    const id=Number(b.id);if(!Number.isSafeInteger(id)||id<1)return apiJson(request,{ok:false,error:"شناسه سفارش معتبر نیست."},400);
    const user=await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(String(auth.user.id)).first();
    const result=await env.DB.prepare("UPDATE orders SET customer_hidden_at=datetime('now') WHERE id=? AND user_id=? AND status IN ('fulfilled','cancelled') AND customer_hidden_at IS NULL").bind(id,user.id).run();
    if(!result.meta.changes)return apiJson(request,{ok:false,error:"فقط سفارش‌های تحویل‌شده یا لغوشدهٔ همین حساب را می‌توان از فهرست پنهان کرد."},409);
    await env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind("customer_order_hidden","order",String(id),"customer account list only").run();
    return apiJson(request,{ok:true});
  }
  if (path === "/api/orders" && (request.method === "GET" || request.method === "POST")) {
    const auth = await miniAppUser(request, env);
    if (auth.error) return apiJson(request, { ok: false, error: auth.error, needJoin: !!auth.needJoin }, auth.status);
    const dbUser = await env.DB.prepare("SELECT id FROM users WHERE telegram_id=?").bind(String(auth.user.id)).first();
    if (request.method === "GET") {
      const r = await env.DB.prepare("SELECT o.id,o.status,o.total_toman,o.subtotal_toman,o.discount_toman,o.gift_username,o.gift_telegram_id,o.support_phone,o.created_at,(SELECT json_group_array(json_object('title',i.product_title_snapshot,'quantity',i.quantity,'unit_price_toman',i.unit_price_toman)) FROM order_items i WHERE i.order_id=o.id) AS items_json FROM orders o WHERE o.user_id=? AND o.customer_hidden_at IS NULL ORDER BY o.id DESC LIMIT 50").bind(dbUser.id).all();
      const loyalty=await loyaltyDiscount(env,dbUser.id,0); return apiJson(request, { ok: true, loyalty_spent:loyalty.spent, loyalty_eligible:loyalty.eligible, orders: (r.results || []).map(o=>({...o,items:JSON.parse(o.items_json||"[]")})) });
    }
    let body;
    try { body = await request.json(); } catch { return apiJson(request, { ok: false, error: "درخواست نامعتبر است." }, 400); }
    const items=Array.isArray(body.items)?body.items:[];
    const recipientUsername=String(body.recipientUsername||"").trim().replace(/^@/,"");
    const recipientId=String(body.recipientTelegramId||"").trim().replace(/[۰-۹]/g,d=>String("۰۱۲۳۴۵۶۷۸۹".indexOf(d))).replace(/[٠-٩]/g,d=>String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
    if(!items.length||items.length>30)return apiJson(request,{ok:false,error:"سبد خرید خالی یا بیش از حد بزرگ است."},400);
    if(!/^[A-Za-z0-9_]{5,32}$/.test(recipientUsername)||!/^\d{5,15}$/.test(recipientId))return apiJson(request,{ok:false,error:"آیدی تلگرام گیرنده و شناسه عددی معتبر لازم است."},400);
    const buyer=await env.DB.prepare("SELECT phone_number FROM users WHERE id=?").bind(dbUser.id).first();
    if(!buyer?.phone_number)return apiJson(request,{ok:false,error:"شماره تلگرام حساب هنوز تأیید نشده است. یک بار دیگر با اشتراک‌گذاری شماره خودت وارد شو."},409);
    const normalized=[];let subtotal=0;
    for(const entry of items){const productId=Number(entry.productId),quantity=Number(entry.quantity);if(!Number.isSafeInteger(productId)||productId<1||!Number.isSafeInteger(quantity)||quantity<1||quantity>20)return apiJson(request,{ok:false,error:"محصول یا تعداد در سبد معتبر نیست."},400);const p=await env.DB.prepare("SELECT id,type,title,price_toman,stars_amount FROM products WHERE id=? AND active=1").bind(productId).first();if(!p)return apiJson(request,{ok:false,error:"یکی از محصولات سبد دیگر موجود نیست. سبد را به‌روزرسانی کن."},409);subtotal+=Number(p.price_toman)*quantity;if(!Number.isSafeInteger(subtotal)||subtotal>2000000000)return apiJson(request,{ok:false,error:"مجموع سفارش معتبر نیست."},400);normalized.push({...p,quantity});}
    await ensureCommerceColumns(env); const loyalty=await loyaltyDiscount(env,dbUser.id,subtotal); const total=subtotal-loyalty.discount; const created=await env.DB.prepare("INSERT INTO orders(user_id,total_toman,gift_username,gift_telegram_id,support_phone,subtotal_toman,discount_toman) VALUES(?,?,?,?,?,?,?)").bind(dbUser.id,total,"@"+recipientUsername,recipientId,buyer.phone_number,subtotal,loyalty.discount).run();
    const orderId=created.meta.last_row_id;
    for(const p of normalized)await env.DB.prepare("INSERT INTO order_items(order_id,product_id,product_title_snapshot,quantity,unit_price_toman) VALUES(?,?,?,?,?)").bind(orderId,p.id,p.title,p.quantity,p.price_toman).run();
    const payment=await env.DB.prepare("SELECT setting_value FROM bot_settings WHERE setting_key=?").bind("payment_details").first();
    try{await msg(env,env.ADMIN_TELEGRAM_ID,"🛒 سفارش جدید #"+orderId+"\nگیرنده: @"+recipientUsername+" · ID "+recipientId+"\nشماره پیگیری خریدار: "+buyer.phone_number+"\nمبلغ: "+money(total)+" تومان");}catch(e){console.error("admin order notification failed",String(e));}
    return apiJson(request,{ok:true,order:{id:orderId,total_toman:total,subtotal_toman:subtotal,discount_toman:loyalty.discount,loyalty_eligible:loyalty.eligible,loyalty_spent_before:loyalty.spent,items:normalized.map(p=>({title:p.title,quantity:p.quantity,unit_price_toman:p.price_toman})),recipient_username:"@"+recipientUsername,recipient_telegram_id:recipientId,support_phone:buyer.phone_number},payment_details:payment?.setting_value||env.PAYMENT_DETAILS||"اطلاعات پرداخت هنوز توسط مدیر تنظیم نشده است."});
  }
  return apiJson(request, { ok: false, error: "مسیر پیدا نشد." }, 404);
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/health") {
      let database = false, telegram = false;
      try { const row = await env.DB.prepare("SELECT 1 AS ok").first(); database = row?.ok === 1; } catch (error) { console.error("health database check failed", String(error)); }
      if (env.BOT_TOKEN) {
        try { const response = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/getMe"); const result = await response.json(); telegram = response.ok && result.ok === true; } catch (error) { console.error("health Telegram check failed", String(error)); }
      }
      const ok = database && telegram;
      return Response.json({ ok, service: "ALI STARS", database, telegram, botChannelGate: REQUIRED_CHANNEL }, { status: ok ? 200 : 503, headers: apiCors(req) });
    }
    if (u.pathname.startsWith("/api/")) {
      if (!env.DB || !env.BOT_TOKEN) return apiJson(req, { ok: false, error: "API configuration missing" }, 503);
      try { return await handleApi(req, env, u); }
      catch (error) { console.error("API error", String(error)); return apiJson(req, { ok: false, error: "خطای موقت سرور." }, 500); }
    }
    if (u.pathname !== "/telegram/webhook" || req.method !== "POST") return new Response("Not found", { status: 404 });
    if (!env.DB || !env.BOT_TOKEN || !env.ADMIN_TELEGRAM_ID) return Response.json({ ok: false, error: "Worker secrets or DB binding missing" }, { status: 503 });
    let update;
    try { update = await req.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
    try {
      if (update.message) await handleMessage(update.message, env);
      if (update.callback_query) await handleCallback(update.callback_query, env);
    } catch (e) { console.error("update error", String(e)); }
    return Response.json({ ok: true });
  }
};

async function completeBotPurchase(env, chat, telegramId, purchase, buyerPhone, giftMessage = null) {
  const product = await env.DB.prepare("SELECT * FROM products WHERE id=? AND active=1").bind(Number(purchase.product_id)).first();
  const buyer = await env.DB.prepare("SELECT id,username FROM users WHERE telegram_id=?").bind(String(telegramId)).first();
  if (!product || !buyer) { await clearSession(env, telegramId); return msg(env, chat, "محصول دیگر در دسترس نیست؛ دوباره از فروشگاه اقدام کن."); }
  const recipientUsername = String(purchase.recipient_username || "").trim().replace(/^@/, "");
  const phone = String(buyerPhone || "").trim();
  if (!/^[A-Za-z0-9_]{5,32}$/.test(recipientUsername)) {
    await clearSession(env, telegramId);
    return msg(env, chat, "یوزرنیم گیرنده معتبر نیست. سفارش ثبت نشد؛ دوباره از فروشگاه اقدام کن.");
  }
  if (!/^\+?[0-9]{7,16}$/.test(phone)) {
    await clearSession(env, telegramId);
    return msg(env, chat, "شماره تماس معتبر نیست. سفارش ثبت نشد؛ دوباره از فروشگاه اقدام کن.");
  }
  await ensureCommerceColumns(env);
  const subtotal = Number(product.price_toman);
  const loyalty = await loyaltyDiscount(env, buyer.id, subtotal);
  const total = subtotal - loyalty.discount;
  const recipientTelegramId=String(purchase.recipient_telegram_id||"").trim();
  if(product.type==="gift"&&!/^\d{5,15}$/.test(recipientTelegramId)){
    await clearSession(env,telegramId);
    return msg(env,chat,"شناسه عددی گیرنده معتبر نیست؛ سفارش ثبت نشد. دوباره از فروشگاه اقدام کن.");
  }
  const created = await env.DB.prepare("INSERT INTO orders(user_id,total_toman,gift_username,gift_telegram_id,gift_message,support_phone,subtotal_toman,discount_toman) VALUES(?,?,?,?,?,?,?,?)")
    .bind(buyer.id, total, "@" + recipientUsername, product.type==="gift"?recipientTelegramId:null, giftMessage, phone, subtotal, loyalty.discount).run();
  const orderId = created.meta.last_row_id;
  await env.DB.prepare("INSERT INTO order_items(order_id,product_id,product_title_snapshot,quantity,unit_price_toman) VALUES(?,?,?,?,?)")
    .bind(orderId, product.id, product.title, 1, product.price_toman).run();
  await clearSession(env, telegramId);
  const payment = await env.DB.prepare("SELECT setting_value FROM bot_settings WHERE setting_key=?").bind("payment_details").first();
  const productType = product.type === "stars" ? "Telegram Stars" : "Telegram Gift";
  const discountLine = loyalty.discount ? "\nتخفیف وفاداری ۳٪: " + money(loyalty.discount) + " تومان" : "";
  const warning = "⚠️ قبل از واریز وجه، یوزرنیم گیرنده را دوباره بررسی کن. پس از پرداخت، امکان دارد اصلاح گیرنده ممکن نباشد و باید مشخص باشد سفارش برای کدام حساب است.\nبرای پرداخت، با اجازه و همراهی والد یا سرپرست اقدام کن.";
  const adminText = "🛒 سفارش جدید #" + orderId + "\nنوع: " + productType + "\nمحصول: " + product.title + "\nیوزرنیم گیرنده: @" + recipientUsername + (product.type==="gift"?"\nشناسه عددی گیرنده: "+recipientTelegramId:"") + "\nشماره تماس خریدار: " + phone + "\nشناسه تلگرام خریدار: " + telegramId + "\nمبلغ نهایی: " + money(total) + " تومان\n" + warning;
  try { await msg(env, env.ADMIN_TELEGRAM_ID, adminText); } catch (error) { console.error("admin bot order notification failed", String(error)); }
  return msg(env, chat, "سفارش #" + orderId + " ثبت شد.\nنوع: " + productType + "\nمحصول: " + product.title + "\nیوزرنیم گیرنده: @" + recipientUsername + (product.type==="gift"?"\nشناسه عددی گیرنده: "+recipientTelegramId:"") + "\nشماره تماس پیگیری: " + phone + discountLine + "\nمبلغ نهایی: " + money(total) + " تومان\n\n" + warning + "\n\n" + (payment?.setting_value || env.PAYMENT_DETAILS || "اطلاعات پرداخت توسط مدیر تنظیم نشده است.") + "\n\nپس از انجام پرداخت با همراهی سرپرست، از بخش «سفارش‌های من» سفارش دقیق را انتخاب و تصویر رسید همان سفارش را ارسال کن.", { inline_keyboard: [[{ text: "📦 سفارش‌های من", callback_data: "orders:mine" }], [{ text: "🏠 فروشگاه", callback_data: "shop:home" }]] });
}

async function handleMessage(m, env) {
  const id = String(m.from.id), chat = String(m.chat.id);
  await env.DB.prepare("INSERT INTO users(telegram_id,username,first_name) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name")
    .bind(id, m.from.username || null, m.from.first_name || null).run();

  const t = (m.text || "").trim();
  if(!isAdmin(id,env)){const blocked=await env.DB.prepare("SELECT is_blocked FROM users WHERE telegram_id=?").bind(id).first();if(blocked?.is_blocked)return msg(env,chat,"دسترسی این حساب به ربات و فروشگاه غیرفعال شده است.");}
  const loginMatch=t.match(/^\/start\s+web_([a-f0-9]{56})$/);
  if(loginMatch) {
    await ensureWebAuthTables(env);
    const challenge=await env.DB.prepare("SELECT token FROM web_login_challenges WHERE token=? AND status='pending' AND expires_at>?").bind(loginMatch[1],Math.floor(Date.now()/1000)).first();
    if(!challenge)return msg(env,chat,"لینک ورود معتبر نیست یا مهلت آن تمام شده است. دوباره از سایت درخواست ورود کن.");
    await setSession(env,id,"web_login",{challenge:loginMatch[1]});
    return tg(env,"sendMessage",{chat_id:chat,text:"برای تأیید ورود به سایت ALI STARS، دکمه زیر را بزن و شمارهتلفن حساب تلگرامت را به اشتراک بگذار. فقط شماره‌ای پذیرفته می‌شود که متعلق به همین حساب تلگرام باشد.",reply_markup:{keyboard:[[{text:"📱 تأیید شماره و ورود به سایت",request_contact:true}]],resize_keyboard:true,one_time_keyboard:true}});
  }
  if(m.contact) {
    const purchaseSession=await getSession(env,id);
    if(purchaseSession?.state==="purchase_phone") {
      if(Number(m.contact.user_id)!==Number(m.from.id)) return msg(env,chat,"این شماره متعلق به حساب تلگرامت نیست. لطفاً فقط شماره خودت را با دکمه اشتراک‌گذاری کن.");
      const phone=String(m.contact.phone_number||"").trim();
      if(!/^\+?[0-9]{7,16}$/.test(phone)) return msg(env,chat,"شماره تماس معتبر نیست؛ دوباره از دکمه ارسال شماره تماس من استفاده کن.");
      await env.DB.prepare("UPDATE users SET phone_number=? WHERE telegram_id=?").bind(phone,id).run();
      const data={...purchaseSession.data,buyer_phone:phone};
      if(data.product_type==="gift") {
        await setSession(env,id,"purchase_gift_message",data);
        return tg(env,"sendMessage",{chat_id:chat,text:"شماره تماس تأیید و ذخیره شد. ✅\n\nاگر می‌خواهی متنی همراه گیفت ارسال شود، آن را بفرست؛ در غیر این صورت /skip را ارسال کن.\n\n⚠️ پیش از پرداخت، یوزرنیم گیرنده را دوباره بررسی کن؛ اشتباه در آن ممکن است باعث تحویل به حساب نادرست شود.",reply_markup:{remove_keyboard:true}});
      }
      return completeBotPurchase(env,chat,id,data,phone,null);
    }
    const loginSession=await getSession(env,id);
    if(loginSession?.state==="web_login") {
      if(Number(m.contact.user_id)!==Number(m.from.id))return msg(env,chat,"این شماره متعلق به حساب تلگرامت نیست. لطفاً از دکمه اشتراک‌گذاری شماره خودت استفاده کن.");
      // Channel membership is optional for website login.
      await ensureWebAuthTables(env);
      const phone=String(m.contact.phone_number||"").trim();
      if(!/^\+?[0-9]{7,16}$/.test(phone))return msg(env,chat,"شماره تلفن معتبر نیست. دوباره شماره خودت را از دکمه تلگرام ارسال کن.");
      await env.DB.prepare("UPDATE users SET phone_number=? WHERE telegram_id=?").bind(phone,id).run();
      const challenge=loginSession.data.challenge;
      const token=await env.DB.prepare("SELECT token FROM web_login_challenges WHERE token=? AND status='pending' AND expires_at>?").bind(challenge,Math.floor(Date.now()/1000)).first();
      if(!token){await clearSession(env,id);return tg(env,"sendMessage",{chat_id:chat,text:"درخواست ورود منقضی شده است. دوباره از سایت اقدام کن.",reply_markup:{remove_keyboard:true}});}
      const raw=randomToken(),hash=await sha256(raw),expires=Math.floor(Date.now()/1000)+2592000;
      await env.DB.prepare("INSERT INTO web_sessions(token_hash,telegram_id,expires_at) VALUES(?,?,?)").bind(hash,id,expires).run();
      await env.DB.prepare("UPDATE web_login_challenges SET status='verified',telegram_id=?,session_hash=? WHERE token=?").bind(id,raw,challenge).run();
      await clearSession(env,id);
      return tg(env,"sendMessage",{chat_id:chat,text:"شماره تلفن و حساب تلگرامت تأیید شد. حالا به سایت برگرد؛ ورود به‌صورت خودکار تکمیل می‌شود. ✅",reply_markup:{remove_keyboard:true}});
    }
  }
  // Keep purchase conversation state ahead of the generic menu/channel fallback.
  if(!isAdmin(id,env)) {
    const purchase=await getSession(env,id);
    if(purchase?.state==="purchase_username"&&m.text) {
      const username=m.text.trim().replace(/^@/,"");
      if(!/^[A-Za-z0-9_]{5,32}$/.test(username))return msg(env,chat,"یوزرنیم معتبر نیست؛ نمونه: @username. لطفاً دقیق وارد کن.");
      const data={...purchase.data,recipient_username:"@"+username};
      if(data.product_type==="gift") {
        await setSession(env,id,"purchase_gift_id",data);
        return tg(env,"sendMessage",{chat_id:chat,text:"یوزرنیم گیرنده ثبت شد: @"+username+" ✅\n\nحالا شناسه عددی تلگرام گیرنده را بفرست. فقط عدد باشد؛ مثلاً 123456789. این شناسه برای تطبیق دقیق گیرندهٔ گیفت لازم است.\n\nبرای لغو سفارش /cancel را بفرست.",reply_markup:{remove_keyboard:true}});
      }
      await setSession(env,id,"purchase_phone",{...data});
      return tg(env,"sendMessage",{chat_id:chat,text:"یوزرنیم گیرنده ثبت شد: @"+username+" ✅\n\nحالا شماره تماس خودت را با دکمه زیر به اشتراک بگذار تا در صورت بروز مشکل سفارش قابل پیگیری باشد. فقط شماره متعلق به همین حساب تلگرام پذیرفته می‌شود.",reply_markup:{keyboard:[[{text:"📱 ارسال شماره تماس من",request_contact:true}],[{text:"/cancel"}]],resize_keyboard:true,one_time_keyboard:true}});
    }
    if(purchase?.state==="purchase_gift_id"&&m.text) {
      const recipientId=m.text.trim();
      if(!/^\d{5,15}$/.test(recipientId))return msg(env,chat,"شناسه عددی معتبر نیست. فقط عدد شناسه تلگرام گیرنده را بفرست؛ نه یوزرنیم و نه شماره تلفن.");
      const data={...purchase.data,recipient_telegram_id:recipientId};
      await setSession(env,id,"purchase_phone",data);
      return tg(env,"sendMessage",{chat_id:chat,text:"شناسه عددی گیرنده ثبت شد: "+recipientId+" ✅\n\nحالا شماره تماس خودت را با دکمه زیر به اشتراک بگذار تا سفارش در صورت نیاز پیگیری شود. فقط شماره متعلق به همین حساب تلگرام پذیرفته می‌شود.",reply_markup:{keyboard:[[{text:"📱 ارسال شماره تماس من",request_contact:true}],[{text:"/cancel"}]],resize_keyboard:true,one_time_keyboard:true}});
    }
    if(purchase?.state==="purchase_gift_message"&&m.text) {
      const giftMessage=m.text.trim()==="/skip"?null:m.text.trim();
      if(giftMessage&&(giftMessage.startsWith("/")||giftMessage.length>200))return msg(env,chat,"متن همراه باید حداکثر ۲۰۰ نویسه باشد؛ برای بدون متن /skip را بفرست.");
      return completeBotPurchase(env,chat,id,purchase.data,purchase.data.buyer_phone,giftMessage);
    }
  }
  if (!isAdmin(id, env) && !await isChannelMember(env, id)) return showJoinPrompt(env, chat);
  if (t === "/start" || t === "/menu") {
    if (isAdmin(id, env)) await clearSession(env, id);
    return sendMenu(chat, env);
  }
  if (t === "/cancel") {
    await clearSession(env, id);
    return msg(env, chat, "مرحلهٔ جاری لغو شد. برای شروع دوباره /start را بفرست.");
  }

  const replyAction=await env.DB.prepare("SELECT callback_data FROM bot_reply_menus WHERE telegram_id=? AND button_text=?").bind(String(id),t).first().catch(()=>null);
  if(replyAction?.callback_data){
    return handleCallback({id:"reply_"+String(m.message_id||Date.now()),from:m.from,message:m,data:replyAction.callback_data},env);
  }

  if (!isAdmin(id, env)) {
    const purchase = await getSession(env, id);
    if (purchase?.state === "purchase_username" && m.text) {
      const username = m.text.trim().replace(/^@/, "");
      if (!/^[A-Za-z0-9_]{5,32}$/.test(username)) return msg(env, chat, "یوزرنیم معتبر نیست؛ نمونه: @username. لطفاً دقیق وارد کن.");
      const data = { ...purchase.data, recipient_username: "@" + username };
      await setSession(env, id, "purchase_phone", data);
      return tg(env, "sendMessage", { chat_id: chat, text: "یوزرنیم گیرنده ثبت شد: @" + username + "\n\nحالا شماره تماس خودت را با دکمه زیر به اشتراک بگذار تا اگر درباره سفارش مشکلی پیش آمد بتوانیم پیگیری کنیم. فقط شماره متعلق به همین حساب تلگرام پذیرفته می‌شود.\n\n⚠️ یوزرنیم را با دقت بررسی کن؛ پس از واریز وجه باید بدانیم سفارش برای کدام حساب است.", reply_markup: { keyboard: [[{ text: "📱 ارسال شماره تماس من", request_contact: true }], [{ text: "/cancel" }]], resize_keyboard: true, one_time_keyboard: true } });
    }
    if (purchase?.state === "purchase_gift_message" && m.text) {
      const giftMessage = m.text.trim() === "/skip" ? null : m.text.trim();
      if (giftMessage && (giftMessage.startsWith("/") || giftMessage.length > 200)) return msg(env, chat, "متن همراه باید حداکثر ۲۰۰ نویسه باشد؛ برای بدون متن /skip را بفرست.");
      return completeBotPurchase(env, chat, id, purchase.data, purchase.data.buyer_phone, giftMessage);
    }
  }
  if (isAdmin(id, env)) {
    const session = await getSession(env, id);
    if (session?.state === "payment_details" && m.text) {
      const details=m.text.trim();
      if(details!=="/clear"&&details.length>1200)return msg(env,chat,"اطلاعات پرداخت حداکثر ۱۲۰۰ نویسه باشد. دوباره بفرست.");
      await env.DB.prepare("INSERT INTO bot_settings(setting_key,setting_value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=datetime('now')").bind("payment_details",details==="/clear"?"":details).run();
      await clearSession(env,id);
      return msg(env,chat,details==="/clear"?"اطلاعات پرداخت پاک شد.":"اطلاعات پرداخت ذخیره شد و در ربات و سایت نمایش داده می‌شود. ✅",{inline_keyboard:[[ {text:"⚙️ پنل مدیریت",callback_data:"admin:home"} ]]});
    }
    if (session?.state === "emoji_upload") {
      const entity = (m.entities || []).find(e => e.type === "custom_emoji" && e.custom_emoji_id);
      if (!entity) return msg(env, chat, "ایموجی اختصاصی شناسایی نشد. یک پیام بفرست که داخل آن فقط یک Custom Emoji متحرک تلگرام باشد.");
      await env.DB.prepare("INSERT INTO bot_settings(setting_key,setting_value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=datetime('now')")
        .bind("emoji_" + session.data.key, entity.custom_emoji_id).run();
      await clearSession(env, id);
      return msg(env, chat, "شناسه ایموجی اختصاصی ذخیره شد. اگر دسترسی Premium ربات اجازه بدهد، در متن‌ها و آیکون دکمه‌ها نمایش داده می‌شود. ✅", { inline_keyboard: [[{ text: "✨ تنظیم ایموجی‌های دیگر", callback_data: "admin:emojis" }], [{ text: "🏠 پنل مدیریت", callback_data: "admin:home" }]] });
    }
    if (session?.state === "sticker_upload" && m.sticker?.file_id) {
      await env.DB.prepare("INSERT INTO bot_settings(setting_key,setting_value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=datetime('now')")
        .bind("sticker_" + session.data.key, m.sticker.file_id).run();
      await clearSession(env, id);
      return msg(env, chat, "استیکر ذخیره شد. از این به بعد در بخش مربوطه نمایش داده می‌شود. ✅", { inline_keyboard: [[{ text: "🎞 تنظیم استیکرهای دیگر", callback_data: "admin:stickers" }], [{ text: "🏠 پنل مدیریت", callback_data: "admin:home" }]] });
    }
    if (session?.state === "product_title" && m.text) {
      const title = m.text.trim();
      if (title.length < 2 || title.length > 80) return msg(env, chat, "نام محصول باید بین ۲ تا ۸۰ نویسه باشد. دوباره بفرست.");
      const next = { ...session.data, title };
      await setSession(env, id, next.type === "stars" ? "product_stars" : "product_price", next);
      return msg(env, chat, next.type === "stars" ? "حالا تعداد Telegram Stars را فقط به‌صورت عدد بفرست. مثال: 100" : "قیمت محصول را به تومان و فقط به‌صورت عدد بفرست.");
    }
    if (session?.state === "product_stars" && m.text) {
      const amount = parseNumeric(m.text.trim());
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 10000000) return msg(env, chat, "تعداد استارز معتبر نیست. یک عدد صحیح مثبت بفرست.");
      const next = { ...session.data, stars_amount: amount };
      await setSession(env, id, "product_price", next);
      return msg(env, chat, "قیمت فروش این مقدار استارز را به تومان و فقط به‌صورت عدد بفرست. مثال: 250000");
    }
    if (session?.state === "product_price" && m.text) {
      const price=parseNumeric(m.text.trim());
      if(!Number.isSafeInteger(price)||price<1||price>100000000000)return msg(env,chat,"قیمت معتبر نیست. مبلغ را به تومان و به‌صورت عدد صحیح بفرست.");
      const next={...session.data,price_toman:price};
      await setSession(env,id,"product_description",next);
      return msg(env,chat,"توضیحات محصول را بفرست (حداکثر ۵۰۰ نویسه) یا اگر توضیحی نداری /skip را ارسال کن.");
    }
    if(session?.state==="product_description"&&m.text){
      const description=m.text.trim()==="/skip"?null:m.text.trim();
      if(description&&description.length>500)return msg(env,chat,"توضیحات حداکثر ۵۰۰ نویسه باشد.");
      const next={...session.data,description};
      await setSession(env,id,"product_photo",next);
      return msg(env,chat,"حالا عکس محصول را به‌صورت Photo ارسال کن؛ برای ثبت بدون عکس /skip را بفرست. برای لغو /cancel.");
    }
    if (session?.state === "product_photo") {
      if (m.photo?.length) return finishProduct(env, chat, id, m.photo[m.photo.length - 1].file_id);
      if (m.text?.trim() === "/skip") return finishProduct(env, chat, id, null);
      if (m.text?.trim() === "/cancel") { await clearSession(env, id); return msg(env, chat, "افزودن محصول لغو شد."); }
      return msg(env, chat, "لطفاً عکس محصول را ارسال کن یا برای ثبت بدون عکس /skip را بفرست. برای لغو /cancel.");
    }
    if (session && ["edit_price","edit_title","edit_stars","edit_description"].includes(session.state) && m.text) {
      const pid=Number(session.data.product_id), value=m.text.trim();
      const p=await env.DB.prepare("SELECT id,type FROM products WHERE id=?").bind(pid).first();
      if(!p){await clearSession(env,id);return msg(env,chat,"محصول پیدا نشد یا حذف شده است.");}
      if(session.state==="edit_price"){const n=parseNumeric(value);if(!Number.isSafeInteger(n)||n<1||n>100000000000)return msg(env,chat,"قیمت معتبر نیست؛ مبلغ را به تومان و فقط به‌صورت عدد بفرست.");await env.DB.prepare("UPDATE products SET price_toman=?,updated_at=datetime('now') WHERE id=?").bind(n,pid).run();}
      else if(session.state==="edit_title"){if(value.length<2||value.length>80)return msg(env,chat,"نام باید بین ۲ تا ۸۰ نویسه باشد.");await env.DB.prepare("UPDATE products SET title=?,updated_at=datetime('now') WHERE id=?").bind(value,pid).run();}
      else if(session.state==="edit_stars"){const n=parseNumeric(value);if(!Number.isSafeInteger(n)||n<1||n>10000000)return msg(env,chat,"تعداد استارز معتبر نیست؛ یک عدد صحیح مثبت بفرست.");await env.DB.prepare("UPDATE products SET stars_amount=?,updated_at=datetime('now') WHERE id=? AND type='stars'").bind(n,pid).run();}
      else {const description=value==="/clear"?null:value;if(description&&description.length>500)return msg(env,chat,"توضیحات حداکثر ۵۰۰ نویسه باشد.");await env.DB.prepare("UPDATE products SET description=?,updated_at=datetime('now') WHERE id=?").bind(description,pid).run();}
      await clearSession(env,id);
      await sendSticker(env, chat, "product_updated");
      return msg(env,chat,"تغییرات محصول ذخیره شد. ✅",{inline_keyboard:[[ {text:"⚙️ مدیریت همین محصول",callback_data:`admin:product:${pid}`} ],[{text:"📋 فهرست محصولات",callback_data:"admin:products"}]]});
    }
    if(session?.state==="edit_photo"){
      const pid=Number(session.data.product_id);
      if(m.photo?.length){await env.DB.prepare("UPDATE products SET photo_file_id=?,updated_at=datetime('now') WHERE id=?").bind(m.photo[m.photo.length-1].file_id,pid).run();await clearSession(env,id);return msg(env,chat,"عکس محصول به‌روزرسانی شد. ✅",{inline_keyboard:[[ {text:"⚙️ مدیریت محصول",callback_data:`admin:product:${pid}`} ]]});}
      if(m.text?.trim()==="/removephoto"){await env.DB.prepare("UPDATE products SET photo_file_id=NULL,updated_at=datetime('now') WHERE id=?").bind(pid).run();await clearSession(env,id);return msg(env,chat,"عکس محصول حذف شد. ✅",{inline_keyboard:[[ {text:"⚙️ مدیریت محصول",callback_data:`admin:product:${pid}`} ]]});}
      return msg(env,chat,"عکس جدید را به‌صورت Photo بفرست یا برای حذف عکس /removephoto را ارسال کن. برای لغو /cancel.");
    }
    if (m.sticker) return msg(env, chat, "برای تنظیم استیکر، ابتدا از پنل مدیریت بخش «تنظیم استیکرها» را انتخاب کن.");
  }

  if (m.photo?.length) {
    const receiptSession=await getSession(env,id);
    if(receiptSession?.state!=="receipt_upload"||!receiptSession.data?.order_id) {
      return msg(env,chat,"برای جلوگیری از اتصال رسید به سفارش اشتباه، ابتدا از بخش «سفارش‌های من» سفارش موردنظر را انتخاب و دکمه ارسال رسید همان سفارش را بزن.");
    }
    const order=await env.DB.prepare("SELECT id,status FROM orders WHERE id=? AND user_id=(SELECT id FROM users WHERE telegram_id=?)").bind(Number(receiptSession.data.order_id),id).first();
    if(!order||!["awaiting_payment","rejected"].includes(order.status)) {
      await clearSession(env,id);
      return msg(env,chat,"این سفارش دیگر در وضعیت دریافت رسید نیست. سفارش‌ها را دوباره بررسی کن.");
    }
    return receiveReceipt(m,env,id,chat,order);
  }

  if (t === "/myid") return msg(env, chat, `شناسه تلگرام: ${id}`);
  if (t === "/admin" && isAdmin(id, env)) return adminHome(chat, env);
  if (t.startsWith("/done ") && isAdmin(id, env)) {
    const oid = Number(t.slice(6).trim());
    if (!Number.isSafeInteger(oid)) return msg(env, chat, "شناسه سفارش معتبر نیست.");
    const o = await env.DB.prepare("SELECT user_id FROM orders WHERE id=? AND status='approved'").bind(oid).first();
    if (!o) return msg(env, chat, "سفارش تأییدشده پیدا نشد.");
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET status='fulfilled',updated_at=datetime('now') WHERE id=? AND status='approved'").bind(oid),
      env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind("bot_order_fulfilled","order",String(oid),"approved -> fulfilled")
    ]);
    const u = await env.DB.prepare("SELECT telegram_id FROM users WHERE id=?").bind(o.user_id).first();
    await sendSticker(env, u.telegram_id, "delivery");
    await msg(env, u.telegram_id, `سفارش #${oid} تحویل داده شد. ممنون از خریدت! ⭐`);
    return msg(env, chat, "تحویل سفارش ثبت شد. ✅");
  }
  if (t.startsWith("/broadcast ") && isAdmin(id, env)) {
    const body = t.slice(11).trim(); if (!body) return;
    const users = await env.DB.prepare("SELECT telegram_id FROM users WHERE is_blocked=0").all(); let sent = 0, failed = 0;
    for (const u of users.results || []) { try { await msg(env, u.telegram_id, body); sent++; } catch { failed++; } }
    await env.DB.prepare("INSERT INTO broadcasts(message_text,sent_count,failed_count) VALUES(?,?,?)").bind(body, sent, failed).run();
    return msg(env, chat, `ارسال انجام شد. موفق: ${sent} | ناموفق: ${failed}`);
  }
  return msg(env, chat, "برای مشاهده منو /start را بفرست.");
}

async function receiveReceipt(m, env, id, chat, order) {
  const file = m.photo[m.photo.length - 1].file_id;
  const details=await env.DB.prepare("SELECT gift_username,support_phone,total_toman FROM orders WHERE id=?").bind(order.id).first();
  const caption="رسید سفارش #"+order.id+"\nگیرنده: "+(details?.gift_username||"—")+"\nشماره پیگیری خریدار: "+(details?.support_phone||"—")+"\nمبلغ: "+money(details?.total_toman||0)+" تومان\nشناسه خریدار: "+id;
  try {
    await tg(env,"sendPhoto",{chat_id:env.ADMIN_TELEGRAM_ID,photo:file,caption,reply_markup:{inline_keyboard:[[{text:"تأیید پرداخت",callback_data:"pay:approve:"+order.id},{text:"رد پرداخت",callback_data:"pay:reject:"+order.id}]]}});
  } catch(error) {
    console.error("receipt delivery to admin failed",String(error));
    return msg(env,chat,"ارسال رسید برای مدیر ناموفق بود. لطفاً دوباره تلاش کن؛ سفارش هنوز در انتظار پرداخت است.");
  }
  await ensureWebAuthTables(env);
  const owner=await env.DB.prepare("SELECT user_id FROM orders WHERE id=?").bind(order.id).first();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO payment_submissions(order_id,telegram_file_id) VALUES(?,?)").bind(order.id,file),
    env.DB.prepare("UPDATE orders SET status='payment_submitted',updated_at=datetime('now') WHERE id=? AND status IN ('awaiting_payment','rejected')").bind(order.id),
    env.DB.prepare("INSERT INTO notifications(user_id,title,body,kind,order_id) VALUES(?,?,?,?,?)").bind(owner.user_id,"رسید ثبت شد","رسید سفارش #"+order.id+" دریافت شد. لطفاً زمان بررسی مدیر را در نظر بگیر؛ پس از تأیید، اعلان «تأیید رسید» را در حساب کاربری می‌بینی.","receipt_submitted",order.id),
    env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind("telegram_receipt_submitted","order",String(order.id),"telegram")
  ]);
  await clearSession(env,id);
  await sendSticker(env, chat, "receipt_received");
  return msg(env, chat, "رسید سفارش #"+order.id+" دریافت و برای بررسی مدیر ارسال شد. ✅");
}

async function adminHome(chat, env) {
  return msg(env, chat, "پنل مدیریت ALI STARS ⚙️\nاز بخش موردنظر استفاده کن:", {
    inline_keyboard: [
      [{ text: "➕ افزودن محصول", callback_data: "admin:add" }, { text: "📦 مدیریت محصولات", callback_data: "admin:products" }],
      [{ text: "🧾 سفارش‌ها", callback_data: "admin:orders" }, { text: "👥 کاربران", callback_data: "admin:users" }],
      [{ text: "💳 تنظیم روش پرداخت و شماره کارت", callback_data: "admin:payment" }],
      [{ text: "✨ تنظیم ایموجی‌های اختصاصی متحرک", callback_data: "admin:emojis" }],
      [{ text: "🎞 تنظیم استیکرهای ارسالی", callback_data: "admin:stickers" }]
    ]
  });
}

async function showProducts(chat, env, type) {
  const r = await env.DB.prepare("SELECT id,type,title,description,price_toman,stars_amount,photo_file_id FROM products WHERE type=? AND active=1 ORDER BY sort_order,id").bind(type).all();
  const products = r.results || [];
  if (!products.length) {
    await sendSticker(env, chat, "catalog");
    return msg(env, chat, type === "stars" ? "فعلاً بسته‌ای از Telegram Stars ثبت نشده است." : "فعلاً گیفتی ثبت نشده است.", { inline_keyboard: [[{ text: "↩️ بازگشت به فروشگاه", callback_data: "shop:home" }]] });
  }
  await sendSticker(env, chat, "catalog");
  const keyboard = products.slice(0, 90).map(p => [{
    text: `${p.type === "stars" ? "⭐" : "🎁"} ${p.title.slice(0, 24)} — ${money(p.price_toman)} تومان`,
    callback_data: `product:view:${p.id}`
  }]);
  keyboard.push([{ text: "↩️ بازگشت به فروشگاه", callback_data: "shop:home" }]);
  return msg(env, chat, "محصول موردنظرت را انتخاب کن تا عکس و مشخصات کامل آن نمایش داده شود:", { inline_keyboard: keyboard });
}

function callbackStickerKey(data) {
  if (data === "shop:home") return "welcome";
  if (data === "shop:stars") return "menu_stars";
  if (data === "shop:gift") return "menu_gifts";
  if (data === "orders:mine") return "menu_orders";
  if (data === "ui:cancel" || data === "admin:cancel") return "cancel";
  if (data === "admin:home") return "admin_home";
  if (data === "admin:products") return "admin_products";
  if (data === "admin:add") return "product_added";
  if (data.startsWith("product:view:")) return "product_detail";
  if (data.startsWith("product:")) return "order_created";
  if (data.startsWith("order:cancel")) return "order_cancelled";
  if (data.startsWith("pay:approve:")) return "payment_approved";
  if (data.startsWith("pay:reject:")) return "payment_rejected";
  if (data.startsWith("admin:delete")) return "product_deleted";
  if (data.startsWith("admin:field:") || data.startsWith("admin:toggle:")) return "product_updated";
  if (data.startsWith("admin:")) return "admin_home";
  return "success";
}

async function handleCallback(q, env) {
  const chat = String(q.message.chat.id), uid = String(q.from.id), d = q.data || "";
  if(!String(q.id||"").startsWith("reply_")) await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
  if (d === "channel:check") {
    if (isAdmin(uid, env) || await isChannelMember(env, uid)) {
      const loginSession=await getSession(env,uid);
      if(loginSession?.state==="web_login") return tg(env,"sendMessage",{chat_id:chat,text:"عضویت تأیید شد. حالا شماره تلفن همین حساب تلگرام را با دکمه زیر به اشتراک بگذار.",reply_markup:{keyboard:[[{text:"📱 تأیید شماره و ورود به سایت",request_contact:true}]],resize_keyboard:true,one_time_keyboard:true}});
      return sendMenu(chat, env);
    }
    return showJoinPrompt(env, chat);
  }
  if (!isAdmin(uid, env) && !await isChannelMember(env, uid)) return showJoinPrompt(env, chat);
  if (!d.startsWith("admin:sticker:")) {
    const eventKey = callbackStickerKey(d);
    if (eventKey) await sendSticker(env, chat, eventKey);
  }
  if (d === "ui:cancel") {
    if (isAdmin(uid, env)) { await clearSession(env, uid); return adminHome(chat, env); }
    return sendMenu(chat, env);
  }
  if (d === "shop:home") return sendMenu(chat, env);
  if (d === "shop:stars" || d === "shop:gift") return showProducts(chat, env, d.split(":")[1]);
  if(d.startsWith("admin:")&&!isAdmin(uid,env))return msg(env,chat,"دسترسی غیرمجاز.");
  if(d==="admin:cancel"){await clearSession(env,uid);return adminHome(chat,env);}
  if (d === "admin:home") { await clearSession(env,uid); return adminHome(chat, env); }
  if (d === "admin:add") {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    await clearSession(env, uid);
    return msg(env, chat, "نوع محصول جدید را انتخاب کن:", { inline_keyboard: [[{ text: "⭐ بسته استارز", callback_data: "admin:add:stars" }], [{ text: "🎁 تلگرام گیفت", callback_data: "admin:add:gift" }], [{ text: "لغو", callback_data: "admin:home" }]] });
  }
  if (d === "admin:add:stars" || d === "admin:add:gift") {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const type = d.split(":")[2];
    await setSession(env, uid, "product_title", { type });
    return msg(env, chat, (type === "stars" ? "نام بسته استارز را بفرست. مثال: بسته ۱۰۰ استارز" : "نام گیفت را بفرست. مثال: گیفت گل رز")+"\nبرای لغو /cancel را بفرست.",{inline_keyboard:[[ {text:"✖️ لغو عملیات",callback_data:"admin:cancel"} ]]});
  }
  if (d === "admin:payment") {
    if(!isAdmin(uid,env))return msg(env,chat,"دسترسی غیرمجاز.");
    const current=await env.DB.prepare("SELECT setting_value FROM bot_settings WHERE setting_key=?").bind("payment_details").first();
    await setSession(env,uid,"payment_details",{});
    return msg(env,chat,"اطلاعات پرداخت را در یک پیام بفرست؛ مثلاً:\nروش پرداخت: کارت‌به‌کارت\nشماره کارت: ...\nبه نام: ...\n\nاین متن در صفحه سفارش سایت و پیام سفارش ربات نمایش داده می‌شود. برای پاک‌کردن اطلاعات فعلی /clear و برای لغو /cancel را بفرست.\n\nاطلاعات فعلی:\n"+(current?.setting_value||"ثبت نشده است."));
  }
  if (d === "admin:emojis") {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const keys = [
      ["message","همه پیام‌ها"],["stars","بخش استارز"],["gifts","بخش گیفت"],["catalog","فهرست محصولات"],
      ["product","جزئیات محصول"],["order","سفارش‌ها و پرداخت"],["success","موفقیت و تأیید"],["cancel","لغو عملیات"],
      ["admin","پنل مدیریت"],["button","دکمه‌های عمومی"]
    ];
    const rows = keys.map(([key,label]) => [{ text: "✨ " + label, callback_data: "admin:emoji:" + key }]);
    rows.push([{ text: "↩️ بازگشت", callback_data: "admin:home" }]);
    return msg(env, chat, "برای هر بخش، روی دکمه بزن و سپس یک پیام حاوی ایموجی متحرک اختصاصی تلگرام ارسال کن. شناسه Custom Emoji از پیام استخراج و ذخیره می‌شود.", { inline_keyboard: rows });
  }
  if (d.startsWith("admin:emoji:")) {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const key = d.split(":")[2];
    if (!["message","stars","gifts","catalog","product","order","success","cancel","admin","button"].includes(key)) return;
    await setSession(env, uid, "emoji_upload", { key });
    return msg(env, chat, "اکنون یک پیام بفرست که داخل آن ایموجی متحرک اختصاصی (Custom Emoji) موردنظر باشد. ارسال ایموجی معمولی کافی نیست.");
  }
  if (d === "admin:stickers") {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    return msg(env, chat, "برای هر بخش، یک استیکر متحرک از تلگرام بفرست. ابتدا دکمه را بزن، سپس خود استیکر را ارسال کن:", {
      inline_keyboard: [
        [{ text: "👋 خوش‌آمدگویی", callback_data: "admin:sticker:welcome" }, { text: "💬 همه پیام‌ها", callback_data: "admin:sticker:message" }],
        [{ text: "⭐ انتخاب استارز", callback_data: "admin:sticker:menu_stars" }, { text: "🎁 انتخاب گیفت", callback_data: "admin:sticker:menu_gifts" }],
        [{ text: "📦 سفارش‌های من", callback_data: "admin:sticker:menu_orders" }, { text: "🛍 فهرست محصولات", callback_data: "admin:sticker:catalog" }],
        [{ text: "🔎 جزئیات محصول", callback_data: "admin:sticker:product_detail" }, { text: "🧾 ثبت سفارش", callback_data: "admin:sticker:order_created" }],
        [{ text: "✖️ لغو عملیات", callback_data: "admin:sticker:cancel" }, { text: "🚫 لغو سفارش", callback_data: "admin:sticker:order_cancelled" }],
        [{ text: "📨 دریافت رسید", callback_data: "admin:sticker:receipt_received" }, { text: "✅ پرداخت تأیید", callback_data: "admin:sticker:payment_approved" }],
        [{ text: "❌ پرداخت رد", callback_data: "admin:sticker:payment_rejected" }, { text: "🚚 تحویل سفارش", callback_data: "admin:sticker:delivery" }],
        [{ text: "⚙️ پنل مدیریت", callback_data: "admin:sticker:admin_home" }, { text: "➕ افزودن محصول", callback_data: "admin:sticker:product_added" }],
        [{ text: "📋 مدیریت محصولات", callback_data: "admin:sticker:admin_products" }, { text: "📝 ویرایش محصول", callback_data: "admin:sticker:product_updated" }],
        [{ text: "🗑 حذف محصول", callback_data: "admin:sticker:product_deleted" }, { text: "🎉 موفقیت عمومی", callback_data: "admin:sticker:success" }],
        [{ text: "🗑 حذف استیکرهای تنظیم‌شده", callback_data: "admin:stickers:remove" }],
        [{ text: "↩️ بازگشت", callback_data: "admin:home" }]
      ]
    });
  }
  if (d === "admin:stickers:remove") {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const keys = ["welcome","message","menu_stars","menu_gifts","menu_orders","catalog","product_detail","order_created","cancel","order_cancelled","receipt_received","payment_approved","payment_rejected","delivery","admin_home","product_added","admin_products","product_updated","product_deleted","success"];
    const labels = {welcome:"خوش‌آمدگویی",message:"همه پیام‌ها",menu_stars:"بخش استارز",menu_gifts:"بخش گیفت",menu_orders:"سفارش‌های من",catalog:"فهرست محصولات",product_detail:"جزئیات محصول",order_created:"ثبت سفارش",cancel:"لغو عملیات",order_cancelled:"لغو سفارش",receipt_received:"دریافت رسید",payment_approved:"تأیید پرداخت",payment_rejected:"رد پرداخت",delivery:"تحویل سفارش",admin_home:"پنل مدیریت",product_added:"افزودن محصول",admin_products:"مدیریت محصولات",product_updated:"ویرایش محصول",product_deleted:"حذف محصول",success:"موفقیت عمومی"};
    const rows = [];
    for (const key of keys) {
      const row = await env.DB.prepare("SELECT setting_value FROM bot_settings WHERE setting_key=?").bind("sticker_" + key).first();
      if (row?.setting_value) rows.push([{text:"🗑 " + labels[key],callback_data:"admin:stickerremove:" + key}]);
    }
    rows.push([{text:"↩️ بازگشت به استیکرها",callback_data:"admin:stickers"}]);
    return msg(env, chat, rows.length > 1 ? "استیکری را که می‌خواهی حذف کنی انتخاب کن. فقط استیکر ذخیره‌شده حذف می‌شود و تنظیمات ایموجی‌های اختصاصی دست‌نخورده می‌ماند." : "هنوز هیچ استیکری در پنل ذخیره نشده است.", {inline_keyboard:rows});
  }
  if (d.startsWith("admin:stickerremove:")) {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const key = d.split(":")[2];
    if (!["welcome","message","menu_stars","menu_gifts","menu_orders","catalog","product_detail","order_created","cancel","order_cancelled","receipt_received","payment_approved","payment_rejected","delivery","admin_home","product_added","admin_products","product_updated","product_deleted","success"].includes(key)) return;
    return msg(env, chat, "از حذف این استیکر مطمئنی؟", {inline_keyboard:[
      [{text:"بله، حذف شود",callback_data:"admin:stickerremoveconfirm:" + key},{text:"انصراف",callback_data:"admin:stickers:remove"}]
    ]});
  }
  if (d.startsWith("admin:stickerremoveconfirm:")) {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const key = d.split(":")[2];
    if (!["welcome","message","menu_stars","menu_gifts","menu_orders","catalog","product_detail","order_created","cancel","order_cancelled","receipt_received","payment_approved","payment_rejected","delivery","admin_home","product_added","admin_products","product_updated","product_deleted","success"].includes(key)) return;
    await env.DB.prepare("DELETE FROM bot_settings WHERE setting_key=?").bind("sticker_" + key).run();
    return msg(env, chat, "استیکر انتخاب‌شده حذف شد. 🗑", {inline_keyboard:[
      [{text:"🗑 حذف استیکرهای دیگر",callback_data:"admin:stickers:remove"}],
      [{text:"🎞 تنظیم استیکرها",callback_data:"admin:stickers"}],
      [{text:"🏠 پنل مدیریت",callback_data:"admin:home"}]
    ]});
  }
  if (d.startsWith("admin:sticker:")) {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const key = d.split(":")[2];
    if (!["welcome","message","menu_stars","menu_gifts","menu_orders","catalog","product_detail","order_created","cancel","order_cancelled","receipt_received","payment_approved","payment_rejected","delivery","admin_home","product_added","admin_products","product_updated","product_deleted","success"].includes(key)) return;
    await setSession(env, uid, "sticker_upload", { key });
    return msg(env, chat, "حالا استیکر متحرک موردنظر را همین‌جا ارسال کن. فایل استیکر در تنظیمات ربات ذخیره می‌شود.");
  }
  if (d === "admin:products") {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const r=await env.DB.prepare("SELECT id,type,title,price_toman,stars_amount,active FROM products ORDER BY id DESC LIMIT 30").all();
    const rows=r.results||[];
    if(!rows.length)await msg(env,chat,"هنوز محصولی ثبت نشده است.");
    for(const p of rows)await msg(env,chat,`#${p.id} | ${p.type==="stars"?"⭐ استارز":"🎁 گیفت"}\n${p.title}\n${p.stars_amount?"تعداد: "+money(p.stars_amount)+" Stars\n":""}قیمت: ${money(p.price_toman)} تومان\nوضعیت: ${p.active?"فعال":"غیرفعال"}`,{inline_keyboard:[[ {text:"⚙️ ویرایش و مدیریت",callback_data:`admin:product:${p.id}`} ],[{text:p.active?"⏸ غیرفعال‌کردن":"▶️ فعال‌کردن",callback_data:`admin:toggle:${p.id}`},{text:"🗑 حذف",callback_data:`admin:deleteask:${p.id}`} ]]});
    return msg(env, chat, "برای ثبت محصول جدید:", { inline_keyboard: [[{ text: "➕ افزودن محصول", callback_data: "admin:add" }], [{ text: "🏠 پنل مدیریت", callback_data: "admin:home" }]] });
  }
  if(d.startsWith("admin:product:")){
    const pid=Number(d.split(":")[2]),p=await env.DB.prepare("SELECT * FROM products WHERE id=?").bind(pid).first();
    if(!p)return msg(env,chat,"محصول پیدا نشد.");
    return msg(env,chat,`مدیریت محصول #${pid}\n${p.title}\nقیمت: ${money(p.price_toman)} تومان`,{inline_keyboard:[
      [{text:"✏️ تغییر نام",callback_data:`admin:field:title:${pid}`},{text:"💰 تغییر قیمت",callback_data:`admin:field:price:${pid}`}],
      ...(p.type==="stars"?[[{text:"⭐ تغییر تعداد استارز",callback_data:`admin:field:stars:${pid}`}]]:[]),
      [{text:"📝 تغییر توضیحات",callback_data:`admin:field:description:${pid}`}],
      [{text:"🖼 تغییر یا حذف عکس",callback_data:`admin:field:photo:${pid}`}],
      [{text:p.active?"⏸ غیرفعال‌کردن":"▶️ فعال‌کردن",callback_data:`admin:toggle:${pid}`},{text:"🗑 حذف محصول",callback_data:`admin:deleteask:${pid}`}],
      [{text:"📋 بازگشت به فهرست",callback_data:"admin:products"}]
    ]});
  }
  if(d.startsWith("admin:field:")){
    const [, ,field,raw]=d.split(":"),pid=Number(raw),p=await env.DB.prepare("SELECT id,type FROM products WHERE id=?").bind(pid).first();
    if(!p)return msg(env,chat,"محصول پیدا نشد.");
    const states={title:"edit_title",price:"edit_price",stars:"edit_stars",description:"edit_description",photo:"edit_photo"};
    if(!states[field]||(field==="stars"&&p.type!=="stars"))return msg(env,chat,"این گزینه معتبر نیست.");
    await setSession(env,uid,states[field],{product_id:pid});
    const prompts={title:"نام جدید محصول را بفرست.",price:"قیمت جدید را به تومان و فقط عددی بفرست.",stars:"تعداد جدید استارز را عددی بفرست.",description:"توضیحات جدید را بفرست؛ برای پاک‌کردن /clear را ارسال کن.",photo:"عکس جدید را به‌صورت Photo بفرست؛ برای حذف عکس /removephoto را ارسال کن."};
    return msg(env,chat,prompts[field]+"\nبرای لغو /cancel را بفرست.",{inline_keyboard:[[ {text:"✖️ لغو عملیات",callback_data:"admin:cancel"} ]]});
  }
  if(d.startsWith("admin:deleteask:")){
    const pid=Number(d.split(":")[2]),p=await env.DB.prepare("SELECT id,title FROM products WHERE id=?").bind(pid).first();
    if(!p)return msg(env,chat,"محصول پیدا نشد.");
    return msg(env,chat,`آیا از حذف محصول «${p.title}» مطمئنی؟ سوابق سفارش‌های قبلی حفظ می‌شوند.`,{inline_keyboard:[[ {text:"بله، حذف شود",callback_data:`admin:delete:${pid}`},{text:"نه، انصراف",callback_data:`admin:product:${pid}`} ]]});
  }
  if(d.startsWith("admin:delete:")){
    const pid=Number(d.split(":")[2]),p=await env.DB.prepare("SELECT id,title FROM products WHERE id=?").bind(pid).first();
    if(!p)return msg(env,chat,"این محصول قبلاً حذف شده است.");
    await env.DB.prepare("UPDATE order_items SET product_id=NULL WHERE product_id=?").bind(pid).run();
    await env.DB.prepare("DELETE FROM products WHERE id=?").bind(pid).run();
    await sendSticker(env, chat, "product_deleted");
    await env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES('product_deleted','product',?,?)").bind(String(pid),p.title).run();
    return msg(env,chat,`محصول «${p.title}» حذف شد. سوابق سفارش‌ها محفوظ ماندند. ✅`,{inline_keyboard:[[ {text:"📋 مدیریت محصولات",callback_data:"admin:products"} ],[{text:"🏠 پنل مدیریت",callback_data:"admin:home"}]]});
  }
  if (d.startsWith("admin:editprice:")) {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const pid = Number(d.split(":")[2]);
    const p = await env.DB.prepare("SELECT id,title FROM products WHERE id=?").bind(pid).first();
    if (!p) return msg(env, chat, "محصول پیدا نشد.");
    await setSession(env, uid, "edit_price", { product_id: pid });
    return msg(env, chat, `قیمت جدید محصول «${p.title}» را به تومان و فقط به‌صورت عدد بفرست. برای لغو /cancel`);
  }
  if(d.startsWith("admin:toggle:")){
    const pid=Number(d.split(":")[2]),p=await env.DB.prepare("SELECT id,title,active FROM products WHERE id=?").bind(pid).first();
    if(!p)return msg(env,chat,"محصول پیدا نشد.");
    await env.DB.prepare("UPDATE products SET active=?,updated_at=datetime('now') WHERE id=?").bind(p.active?0:1,pid).run();
    return msg(env,chat,p.active?"محصول از فروشگاه مخفی شد.":"محصول دوباره در فروشگاه نمایش داده می‌شود.",{inline_keyboard:[[ {text:"⚙️ مدیریت محصول",callback_data:`admin:product:${pid}`} ],[{text:"📋 فهرست محصولات",callback_data:"admin:products"}]]});
  }
  if (d.startsWith("admin:order:archive:") || d.startsWith("admin:order:restore:")) {
    if(!isAdmin(uid,env))return msg(env,chat,"دسترسی غیرمجاز.");
    await ensureCommerceColumns(env);
    const action=d.startsWith("admin:order:archive:")?"archive":"restore";
    const oid=Number(d.split(":")[3]);
    const order=await env.DB.prepare("SELECT id,status,archived_at FROM orders WHERE id=?").bind(oid).first();
    if(!order)return msg(env,chat,"سفارش پیدا نشد.");
    if(action==="archive"&&!["fulfilled","cancelled"].includes(order.status))return msg(env,chat,"فقط سفارش تحویل‌شده یا لغوشده قابل بایگانی است.");
    if(action==="archive"&&order.archived_at)return msg(env,chat,"این سفارش قبلاً بایگانی شده است.");
    if(action==="restore"&&!order.archived_at)return msg(env,chat,"این سفارش در بایگانی نیست.");
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET archived_at=? WHERE id=?").bind(action==="archive"?new Date().toISOString():null,oid),
      env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind(action==="archive"?"order_archived":"order_restored","order",String(oid),"via telegram bot")
    ]);
    return msg(env,chat,action==="archive"?"سفارش #"+oid+" به بایگانی منتقل شد؛ سوابق پرداخت و گزارش‌ها حفظ شدند.":"سفارش #"+oid+" از بایگانی خارج شد.",{inline_keyboard:[[ {text:"📦 سفارش‌های فعال",callback_data:"admin:orders"} ],[{text:"🗄 سفارش‌های بایگانی‌شده",callback_data:"admin:orders:archived"} ]]});
  }
  if (d === "admin:users" || d === "admin:orders" || d === "admin:orders:archived") {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    if (d === "admin:users") {
      const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
      return msg(env, chat, `کاربران ثبت‌شده: ${money(r.n)}`);
    }
    await ensureCommerceColumns(env);
    const archived=d==="admin:orders:archived";
    const r = await env.DB.prepare("SELECT o.id,o.status,o.total_toman,o.gift_username,o.support_phone,o.archived_at,u.telegram_id,u.username,(SELECT status FROM payment_submissions ps WHERE ps.order_id=o.id ORDER BY ps.id DESC LIMIT 1) AS receipt_status,EXISTS(SELECT 1 FROM payment_submissions ps WHERE ps.order_id=o.id) AS has_receipt FROM orders o JOIN users u ON u.id=o.user_id WHERE "+(archived?"o.archived_at IS NOT NULL":"o.archived_at IS NULL")+" ORDER BY o.id DESC LIMIT 20").all();
    const rows=[];
    for(const o of (r.results||[])){
      rows.push([{text:"#"+o.id+" — "+({awaiting_payment:"در انتظار پرداخت",payment_submitted:"رسید در انتظار بررسی",approved:"پرداخت تأیید شده",rejected:"رسید رد شده",fulfilled:"تحویل شده",cancelled:"لغو شده"}[o.status]||o.status)+" — "+money(o.total_toman)+" تومان",callback_data:archived?"admin:orders:archived":"admin:orders"}]);
      if(o.status==="payment_submitted"&&o.receipt_status==="pending")rows.push([{text:"✅ تأیید رسید سفارش #"+o.id,callback_data:"pay:approve:"+o.id},{text:"❌ رد رسید سفارش #"+o.id,callback_data:"pay:reject:"+o.id}]);
      if(o.gift_username||o.support_phone)rows.push([{text:"جزئیات #"+o.id+": "+(o.gift_username||"بدون گیرنده")+" | تماس "+(o.support_phone||"—"),callback_data:archived?"admin:orders:archived":"admin:orders"}]);
      if(archived)rows.push([{text:"↩️ بازگردانی سفارش #"+o.id,callback_data:"admin:order:restore:"+o.id}]);
      else if(["fulfilled","cancelled"].includes(o.status))rows.push([{text:"🗄 بایگانی سفارش #"+o.id,callback_data:"admin:order:archive:"+o.id}]);
    }
    rows.push([{text:archived?"↻ به‌روزرسانی بایگانی":"↻ به‌روزرسانی سفارش‌ها",callback_data:archived?"admin:orders:archived":"admin:orders"}],[{text:archived?"📦 سفارش‌های فعال":"🗄 سفارش‌های بایگانی‌شده",callback_data:archived?"admin:orders":"admin:orders:archived"}],[{text:"↩️ بازگشت به مدیریت",callback_data:"admin:home"}]);
    return msg(env, chat, (r.results||[]).length?(archived?"فهرست سفارش‌های بایگانی‌شده:":"فهرست سفارش‌ها و رسیدها:"):"سفارشی در این بخش وجود ندارد.",{inline_keyboard:rows});
  }
  if (d.startsWith("order:hide:")) {
    await ensureCommerceColumns(env);
    const oid=Number(d.split(":")[2]);
    const result=await env.DB.prepare("UPDATE orders SET customer_hidden_at=datetime('now') WHERE id=? AND user_id=(SELECT id FROM users WHERE telegram_id=?) AND status IN ('fulfilled','cancelled') AND customer_hidden_at IS NULL").bind(oid,uid).run();
    if(!result.meta.changes)return msg(env,chat,"فقط سفارش تحویل‌شده یا لغوشدهٔ خودت را می‌توانی از فهرست پنهان کنی.");
    return msg(env,chat,"سفارش #"+oid+" از فهرست سفارش‌های تو پنهان شد؛ سوابق فروشگاه حذف نشده است.",{inline_keyboard:[[ {text:"📦 سفارش‌های من",callback_data:"orders:mine"} ]]});
  }
  if (d.startsWith("order:cancelask:")) {
    const oid=Number(d.split(":")[2]);
    const o=await env.DB.prepare("SELECT id FROM orders WHERE id=? AND user_id=(SELECT id FROM users WHERE telegram_id=?) AND status='awaiting_payment'").bind(oid,uid).first();
    if(!o)return msg(env,chat,"این سفارش قابل لغو نیست یا قبلاً تغییر وضعیت داده است.");
    return msg(env,chat,`آیا می‌خواهی سفارش #${oid} را لغو کنی؟`,{inline_keyboard:[[ {text:"بله، لغو سفارش",callback_data:`order:cancel:${oid}`},{text:"بازگشت",callback_data:"orders:mine"} ]]});
  }
  if (d.startsWith("order:cancel:")) {
    const oid=Number(d.split(":")[2]);
    const r=await env.DB.prepare("UPDATE orders SET status='cancelled',updated_at=datetime('now') WHERE id=? AND user_id=(SELECT id FROM users WHERE telegram_id=?) AND status='awaiting_payment'").bind(oid,uid).run();
    if(!r.meta.changes)return msg(env,chat,"این سفارش قابل لغو نیست یا قبلاً تغییر وضعیت داده است.");
    return msg(env,chat,`سفارش #${oid} لغو شد.`,{inline_keyboard:[[ {text:"📦 سفارش‌های من",callback_data:"orders:mine"} ],[{text:"🏠 فروشگاه",callback_data:"shop:home"}]]});
  }
  if (d.startsWith("product:view:")) {
    const pid = Number(d.split(":")[2]);
    const p = await env.DB.prepare("SELECT * FROM products WHERE id=? AND active=1").bind(pid).first();
    if (!p) return msg(env, chat, "این محصول دیگر در دسترس نیست.");
    const productName = String(p.title || "").replace(/[\r\n]+/g, " ").trim();
    const productDescription = String(p.description || "برای این محصول توضیحی ثبت نشده است.").trim();
    const detailLines = [
      p.type === "stars" ? "⭐ بستهٔ تلگرام استارز" : "🎁 هدیهٔ تلگرام",
      "",
      "نام محصول: " + productName,
      ...(p.type === "stars" && p.stars_amount ? ["تعداد استارز: " + money(p.stars_amount)] : []),
      "قیمت: " + money(p.price_toman) + " تومان",
      "",
      "توضیحات: " + productDescription
    ];
    const details = detailLines.join("\n");
    const keyboard = { inline_keyboard: [[{ text: "🛒 سفارش این محصول", callback_data: `product:${p.id}` }], [{ text: "↩️ بازگشت به محصولات", callback_data: p.type === "stars" ? "shop:stars" : "shop:gift" }]] };
    if (p.photo_file_id) {
      const rich = await richText(env, details, "product");
      const decorated = await decorateMarkup(env, keyboard);
      try {
        return await tg(env, "sendPhoto", { chat_id: chat, photo: p.photo_file_id, caption: rich.text, ...(rich.entities ? { caption_entities: rich.entities } : {}), reply_markup: decorated });
      } catch (error) {
        const fallback = structuredClone(decorated);
        for (const row of fallback.inline_keyboard || []) for (const button of row) delete button.icon_custom_emoji_id;
        return tg(env, "sendPhoto", { chat_id: chat, photo: p.photo_file_id, caption: details, reply_markup: fallback });
      }
    }
    return msg(env, chat, details, keyboard);
  }
  if (d.startsWith("product:")) {
    const pid = Number(d.split(":")[1]);
    const p = await env.DB.prepare("SELECT * FROM products WHERE id=? AND active=1").bind(pid).first();
    if (!p) return msg(env, chat, "این محصول دیگر در دسترس نیست.");
    await setSession(env, uid, "purchase_username", { product_id: pid, product_type: p.type });
    const kind = p.type === "stars" ? "Telegram Stars" : "Telegram Gift";
    return msg(env, chat, "برای خرید " + kind + "، ابتدا یوزرنیم تلگرام گیرنده را وارد کن. مثال: @username\n\n⚠️ یوزرنیم را با دقت کامل وارد و بررسی کن؛ پس از واریز وجه باید مشخص باشد سفارش برای کدام حساب است. اشتباه در یوزرنیم ممکن است باعث تحویل به حساب نادرست شود.", {inline_keyboard:[[ {text:"✖️ لغو سفارش",callback_data:"ui:cancel"} ]]});
  }
  if (d.startsWith("receipt:start:")) {
    const oid=Number(d.split(":")[2]);
    if(!Number.isSafeInteger(oid)||oid<1)return msg(env,chat,"شناسه سفارش معتبر نیست.");
    const order=await env.DB.prepare("SELECT id,status FROM orders WHERE id=? AND user_id=(SELECT id FROM users WHERE telegram_id=?)").bind(oid,uid).first();
    if(!order||!["awaiting_payment","rejected"].includes(order.status))return msg(env,chat,"این سفارش در وضعیت دریافت رسید نیست.");
    await setSession(env,uid,"receipt_upload",{order_id:oid});
    return msg(env,chat,"تصویر رسید مربوط به سفارش #"+oid+" را همین‌جا ارسال کن.\n⚠️ قبل از ارسال، شماره سفارش را بررسی کن تا رسید به سفارش اشتباه وصل نشود.",{inline_keyboard:[[{text:"✖️ لغو ارسال رسید",callback_data:"receipt:cancel"}]]});
  }
  if (d === "receipt:cancel") {
    await clearSession(env,uid);
    return msg(env,chat,"ارسال رسید لغو شد.",{inline_keyboard:[[ {text:"📦 سفارش‌های من",callback_data:"orders:mine"} ]]});
  }
  if (d === "orders:mine") {
    await ensureCommerceColumns(env);
    const r = await env.DB.prepare("SELECT id,status,total_toman FROM orders WHERE user_id=(SELECT id FROM users WHERE telegram_id=?) AND customer_hidden_at IS NULL ORDER BY id DESC LIMIT 10").bind(uid).all();
    const labels = { awaiting_payment: "در انتظار پرداخت", payment_submitted: "رسید ارسال شده", approved: "پرداخت تأیید شده", rejected: "رسید رد شده", fulfilled: "تحویل شده", cancelled: "لغو شده" };
    const rows=[];
    for(const o of (r.results||[])) {
      rows.push([{text:"#"+o.id+" — "+(labels[o.status]||o.status)+" — "+money(o.total_toman)+" تومان",callback_data:"orders:mine"}]);
      if(["awaiting_payment","rejected"].includes(o.status))rows.push([{text:"📤 ارسال رسید سفارش #"+o.id,callback_data:"receipt:start:"+o.id}]);
      if(["fulfilled","cancelled"].includes(o.status))rows.push([{text:"🗑 حذف از فهرست من #"+o.id,callback_data:"order:hide:"+o.id}]);
    }
    rows.push([{text:"🏠 فروشگاه",callback_data:"shop:home"}]);
    return msg(env, chat, (r.results||[]).map(o=>"#"+o.id+" — "+(labels[o.status]||o.status)+" — "+money(o.total_toman)+" تومان").join("\n") || "هنوز سفارشی نداری.", {inline_keyboard:rows});
  }
  if (d.startsWith("pay:")) {
    if (!isAdmin(uid, env)) return msg(env, chat, "دسترسی غیرمجاز.");
    const [, action, num] = d.split(":"), oid = Number(num);
    if (!["approve", "reject"].includes(action)) return;
    const o = await env.DB.prepare("SELECT user_id,status FROM orders WHERE id=?").bind(oid).first();
    if (!o || o.status !== "payment_submitted") return msg(env, chat, "رسید این سفارش در انتظار بررسی نیست یا قبلاً وضعیتش تغییر کرده است.");
    const receipt=await env.DB.prepare("SELECT id,status FROM payment_submissions WHERE order_id=? ORDER BY id DESC LIMIT 1").bind(oid).first();
    if(!receipt||receipt.status!=="pending")return msg(env,chat,"رسید در انتظار بررسی برای این سفارش پیدا نشد.");
    const next = action === "approve" ? "approved" : "rejected";
    await ensureWebAuthTables(env);
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET status=?,updated_at=datetime('now') WHERE id=? AND status='payment_submitted'").bind(next,oid),
      env.DB.prepare("UPDATE payment_submissions SET status=?,reviewed_at=datetime('now') WHERE id=? AND status='pending'").bind(next,receipt.id),
      env.DB.prepare("INSERT INTO notifications(user_id,title,body,kind,order_id) VALUES(?,?,?,?,?)").bind(o.user_id,action==="approve"?"تأیید رسید":"رسید نیازمند اصلاح",action==="approve"?"رسید سفارش #"+oid+" توسط مدیر تأیید شد. وضعیت سفارش در بخش سفارش‌های من قابل مشاهده است.":"رسید سفارش #"+oid+" تأیید نشد؛ برای پیگیری دوباره با پشتیبانی تماس بگیر.",action==="approve"?"receipt_approved":"receipt_rejected",oid),
      env.DB.prepare("INSERT INTO admin_audit(action,target_type,target_id,details) VALUES(?,?,?,?)").bind("bot_payment_review","order",String(oid),next)
    ]);
    const u = await env.DB.prepare("SELECT telegram_id FROM users WHERE id=?").bind(o.user_id).first();
    await sendSticker(env, u.telegram_id, action === "approve" ? "payment_approved" : "payment_rejected");
    await msg(env, u.telegram_id, action === "approve" ? `پرداخت سفارش #${oid} تأیید شد؛ منتظر تحویل مدیر باش. ✅` : `رسید سفارش #${oid} تأیید نشد؛ با پشتیبانی تماس بگیر.`);
    await msg(env, chat, action === "approve" ? "رسید تأیید شد و وضعیت سفارش در سایت نیز به‌روزرسانی شد. ✅" : "رسید رد شد و وضعیت سفارش در سایت نیز به‌روزرسانی شد.");
    return msg(env,chat,action === "approve" ? "رسید تأیید شد و وضعیت سفارش در سایت نیز به‌روزرسانی شد. ✅" : "رسید رد شد و وضعیت سفارش در سایت نیز به‌روزرسانی شد.",{inline_keyboard:[[ {text:"↻ مشاهده سفارش‌ها",callback_data:"admin:orders"} ],[{text:"⚙️ پنل مدیریت",callback_data:"admin:home"}]]});
  }
}