CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT,telegram_id TEXT NOT NULL UNIQUE,username TEXT,first_name TEXT,created_at TEXT NOT NULL DEFAULT(datetime('now')),is_blocked INTEGER NOT NULL DEFAULT 0 CHECK(is_blocked IN(0,1)),phone_number TEXT);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY AUTOINCREMENT,type TEXT NOT NULL CHECK(type IN('stars','gift')),title TEXT NOT NULL,description TEXT,price_toman INTEGER NOT NULL CHECK(price_toman>=0),stars_amount INTEGER,photo_file_id TEXT,active INTEGER NOT NULL DEFAULT 1 CHECK(active IN(0,1)),sort_order INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT(datetime('now')),updated_at TEXT NOT NULL DEFAULT(datetime('now')),gift_username TEXT,gift_telegram_id TEXT,gift_message TEXT,support_phone TEXT,subtotal_toman INTEGER NOT NULL DEFAULT 0,discount_toman INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER NOT NULL REFERENCES users(id),status TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK(status IN('awaiting_payment','payment_submitted','approved','rejected','fulfilled','cancelled')),total_toman INTEGER NOT NULL CHECK(total_toman>=0),customer_note TEXT,admin_note TEXT,created_at TEXT NOT NULL DEFAULT(datetime('now')),updated_at TEXT NOT NULL DEFAULT(datetime('now')),archived_at TEXT,customer_hidden_at TEXT);
CREATE TABLE IF NOT EXISTS order_items(id INTEGER PRIMARY KEY AUTOINCREMENT,order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,product_id INTEGER REFERENCES products(id),product_title_snapshot TEXT NOT NULL,quantity INTEGER NOT NULL CHECK(quantity>0),unit_price_toman INTEGER NOT NULL CHECK(unit_price_toman>=0));
CREATE TABLE IF NOT EXISTS payment_submissions(id INTEGER PRIMARY KEY AUTOINCREMENT,order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,telegram_file_id TEXT,reference_text TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','approved','rejected')),reviewed_at TEXT,created_at TEXT NOT NULL DEFAULT(datetime('now')));
CREATE TABLE IF NOT EXISTS broadcasts(id INTEGER PRIMARY KEY AUTOINCREMENT,message_text TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT(datetime('now')),sent_count INTEGER NOT NULL DEFAULT 0,failed_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS admin_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,action TEXT NOT NULL,target_type TEXT,target_id TEXT,details TEXT,created_at TEXT NOT NULL DEFAULT(datetime('now')));
CREATE TABLE IF NOT EXISTS admin_sessions(telegram_id TEXT PRIMARY KEY,state TEXT NOT NULL,data_json TEXT NOT NULL DEFAULT '{}',updated_at TEXT NOT NULL DEFAULT(datetime('now')));
CREATE TABLE IF NOT EXISTS bot_settings(setting_key TEXT PRIMARY KEY,setting_value TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT(datetime('now')));
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_products_active_type ON products(active,type,sort_order);
CREATE INDEX IF NOT EXISTS idx_payment_submissions_order ON payment_submissions(order_id,created_at DESC);

CREATE TABLE IF NOT EXISTS web_login_challenges(token TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'pending',telegram_id TEXT,session_hash TEXT,expires_at INTEGER NOT NULL,created_at TEXT DEFAULT(datetime('now')));
CREATE TABLE IF NOT EXISTS web_sessions(token_hash TEXT PRIMARY KEY,telegram_id TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at TEXT DEFAULT(datetime('now')));
CREATE INDEX IF NOT EXISTS idx_web_sessions_expiry ON web_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_web_challenges_expiry ON web_login_challenges(expires_at);

CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER NOT NULL REFERENCES users(id),title TEXT NOT NULL,body TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'general',order_id INTEGER,is_read INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT(datetime('now')));
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id,is_read,created_at DESC);
CREATE TABLE IF NOT EXISTS support_threads(id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER NOT NULL REFERENCES users(id),status TEXT NOT NULL DEFAULT 'open',expires_at INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT(datetime('now')),updated_at TEXT NOT NULL DEFAULT(datetime('now')));
CREATE TABLE IF NOT EXISTS support_messages(id INTEGER PRIMARY KEY AUTOINCREMENT,thread_id INTEGER NOT NULL REFERENCES support_threads(id),sender_role TEXT NOT NULL CHECK(sender_role IN('user','admin')),sender_telegram_id TEXT NOT NULL,message_text TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT(datetime('now')));
CREATE INDEX IF NOT EXISTS idx_support_threads_expiry ON support_threads(expires_at,status);
CREATE INDEX IF NOT EXISTS idx_support_messages_thread ON support_messages(thread_id,id);

CREATE INDEX IF NOT EXISTS idx_orders_archived ON orders(archived_at,id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_customer_visible ON orders(user_id,customer_hidden_at,id DESC);
