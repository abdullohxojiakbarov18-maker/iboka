'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const { WebSocketServer } = require('ws');
const { createTelegramBot } = require('./bot');

// Lightweight .env loader (no external dependency)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.VATELIMO_DB || path.join(__dirname, 'vatelimo.db');

const AVATAR_COLORS = ['#14b8a6', '#06b6d4', '#0ea5e9', '#10b981', '#0d9488', '#22d3ee'];

const GIFT_CATALOG = {
  star: { label: 'Звезда VATELIMO', emoji: '⭐' },
  diamond: { label: 'Бирюзовый кристалл', emoji: '💎' },
  shield: { label: 'Щит приватности', emoji: '🛡️' },
  rocket: { label: 'Ракета', emoji: '🚀' },
  crown: { label: 'Корона', emoji: '👑' },
};

// ---------------------------------------------------------------------------
// Database setup (Node.js built-in node:sqlite)
// ---------------------------------------------------------------------------
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    virtual_number TEXT NOT NULL UNIQUE,
    bio TEXT NOT NULL DEFAULT '',
    avatar_color TEXT NOT NULL DEFAULT '#14b8a6',
    hide_number INTEGER NOT NULL DEFAULT 1,
    two_fa_enabled INTEGER NOT NULL DEFAULT 0,
    theme TEXT NOT NULL DEFAULT 'dark',
    wallet_balance INTEGER NOT NULL DEFAULT 500,
    verified INTEGER NOT NULL DEFAULT 0,
    is_system INTEGER NOT NULL DEFAULT 0,
    level INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL CHECK (type IN ('direct', 'group', 'channel')),
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    handle TEXT UNIQUE COLLATE NOCASE,
    creator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    pinned_message_id INTEGER,
    is_public INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS chat_members (
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (chat_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS wallet_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    to_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL,
    gift_type TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    actor_username TEXT NOT NULL DEFAULT 'system',
    details TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const tgBot = createTelegramBot({
  db,
  token: process.env.TG_BOT_TOKEN,
  adminChatId: process.env.TG_ADMIN_CHAT_ID,
  publicUrl: process.env.PUBLIC_URL,
});

function logActivity(action, actorUsername, details) {
  tgBot.notifyAdmin(action, actorUsername, details).catch(() => {});
}

// ---------------------------------------------------------------------------
// Crypto & helper utilities
// ---------------------------------------------------------------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function generateVirtualNumber() {
  for (let attempt = 0; attempt < 25; attempt++) {
    const part1 = crypto.randomInt(1000, 9999);
    const part2 = crypto.randomInt(1000, 9999);
    const candidate = `+VTL-${part1}-${part2}`;
    const existing = db.prepare('SELECT id FROM users WHERE virtual_number = ?').get(candidate);
    if (!existing) return candidate;
  }
  return `+VTL-${Date.now().toString().slice(-8)}`;
}

function sanitizePublicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio,
    avatarColor: row.avatar_color,
    verified: Boolean(row.verified),
    level: row.level,
    virtualNumber: row.hide_number ? null : row.virtual_number,
    hideNumber: Boolean(row.hide_number),
  };
}

function sanitizeMe(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio,
    avatarColor: row.avatar_color,
    virtualNumber: row.virtual_number,
    hideNumber: Boolean(row.hide_number),
    twoFaEnabled: Boolean(row.two_fa_enabled),
    theme: row.theme || 'dark',
    walletBalance: row.wallet_balance,
    verified: Boolean(row.verified),
    level: row.level,
    createdAt: row.created_at,
  };
}

// ---------------------------------------------------------------------------
// Seed official channel & system user on first launch
// ---------------------------------------------------------------------------
function seedInitialData() {
  let systemUser = db.prepare('SELECT * FROM users WHERE username = ?').get('vatelimo');
  if (!systemUser) {
    const info = db
      .prepare(
        `INSERT INTO users (username, display_name, password_hash, virtual_number, bio, avatar_color, hide_number, verified, is_system, level, wallet_balance)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 99, 100000)`
      )
      .run(
        'vatelimo',
        'VATELIMO Official',
        hashPassword(crypto.randomBytes(24).toString('hex')),
        '+VTL-0000-0001',
        'Официальный аккаунт мессенджера VATELIMO. Приватность и свобода общения.',
        '#00e5d1'
      );
    systemUser = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  }

  let newsChannel = db.prepare('SELECT * FROM chats WHERE handle = ?').get('vatelimo_news');
  if (!newsChannel) {
    const info = db
      .prepare(
        `INSERT INTO chats (type, title, description, handle, creator_id, is_public)
         VALUES ('channel', ?, ?, 'vatelimo_news', ?, 1)`
      )
      .run(
        'VATELIMO News',
        'Новости, обновления и советы по безопасности VATELIMO.',
        systemUser.id
      );
    const channelId = Number(info.lastInsertRowid);
    db.prepare('INSERT OR IGNORE INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
      channelId,
      systemUser.id,
      'owner'
    );

    const m1 = db
      .prepare('INSERT INTO messages (chat_id, sender_id, text) VALUES (?, ?, ?)')
      .run(
        channelId,
        systemUser.id,
        'Добро пожаловать в VATELIMO! Здесь вы общаетесь по уникальному @username и внутреннему виртуальному номеру +VTL — без раскрытия личной SIM-карты.'
      );
    db.prepare('INSERT INTO messages (chat_id, sender_id, text) VALUES (?, ?, ?)').run(
      channelId,
      systemUser.id,
      'Совет по безопасности: никогда не вводите коды из SMS или других мессенджеров в сторонних мини-приложениях.'
    );
    db.prepare('UPDATE chats SET pinned_message_id = ? WHERE id = ?').run(m1.lastInsertRowid, channelId);
  }

  let privacyChannel = db.prepare('SELECT * FROM chats WHERE handle = ?').get('vatelimo_privacy');
  if (!privacyChannel) {
    const info = db
      .prepare(
        `INSERT INTO chats (type, title, description, handle, creator_id, is_public)
         VALUES ('channel', ?, ?, 'vatelimo_privacy', ?, 1)`
      )
      .run(
        'Приватность и защита',
        'Настройки конфиденциальности, виртуальные номера и защита от мошенников.',
        systemUser.id
      );
    const channelId = Number(info.lastInsertRowid);
    db.prepare('INSERT OR IGNORE INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
      channelId,
      systemUser.id,
      'owner'
    );
    db.prepare('INSERT INTO messages (chat_id, sender_id, text) VALUES (?, ?, ?)').run(
      channelId,
      systemUser.id,
      'В разделе «VATELIMO Numbers» вы можете скрыть свой виртуальный номер от других пользователей или выпустить новый номер в один клик.'
    );
  }
}

seedInitialData();

// ---------------------------------------------------------------------------
// Express app & WebSocket setup
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

/** @type {Map<number, Set<import('ws').WebSocket>>} */
const socketsByUser = new Map();

function registerSocket(userId, ws) {
  let set = socketsByUser.get(userId);
  if (!set) {
    set = new Set();
    socketsByUser.set(userId, set);
  }
  set.add(ws);
}

function unregisterSocket(userId, ws) {
  const set = socketsByUser.get(userId);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) socketsByUser.delete(userId);
}

function sendToUser(userId, payload) {
  const set = socketsByUser.get(userId);
  if (!set) return;
  const serialized = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === 1) ws.send(serialized);
  }
}

function broadcastToChat(chatId, payload) {
  const members = db.prepare('SELECT user_id FROM chat_members WHERE chat_id = ?').all(chatId);
  const serialized = JSON.stringify(payload);
  for (const m of members) {
    const set = socketsByUser.get(m.user_id);
    if (!set) continue;
    for (const ws of set) {
      if (ws.readyState === 1) ws.send(serialized);
    }
  }
}

function getUserByToken(token) {
  if (!token) return null;
  return db
    .prepare(
      `SELECT u.* FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`
    )
    .get(token);
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const user = getUserByToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Требуется авторизация' });
  }
  req.user = user;
  req.token = token;
  next();
}

wss.on('connection', (ws, req) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const token = url.searchParams.get('token') || '';
    const user = getUserByToken(token);
    if (!user) {
      ws.close(4001, 'Unauthorized');
      return;
    }
    registerSocket(user.id, ws);
    ws.send(JSON.stringify({ type: 'ready', userId: user.id }));
    ws.on('close', () => unregisterSocket(user.id, ws));
    ws.on('error', () => unregisterSocket(user.id, ws));
  } catch {
    ws.close(4000, 'Bad request');
  }
});

// ---------------------------------------------------------------------------
// Chat hydration helpers
// ---------------------------------------------------------------------------
function getChatSummary(chatRow, currentUserId) {
  const membership = db
    .prepare('SELECT role FROM chat_members WHERE chat_id = ? AND user_id = ?')
    .get(chatRow.id, currentUserId);
  const memberCount = db
    .prepare('SELECT COUNT(*) AS cnt FROM chat_members WHERE chat_id = ?')
    .get(chatRow.id).cnt;

  const lastMsg = db
    .prepare(
      `SELECT m.id, m.text, m.created_at, u.display_name AS sender_name, u.username AS sender_username
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = ?
       ORDER BY m.id DESC
       LIMIT 1`
    )
    .get(chatRow.id);

  let pinnedMessage = null;
  if (chatRow.pinned_message_id) {
    const pm = db
      .prepare('SELECT id, text, created_at FROM messages WHERE id = ? AND chat_id = ?')
      .get(chatRow.pinned_message_id, chatRow.id);
    if (pm) {
      pinnedMessage = { id: pm.id, text: pm.text, createdAt: pm.created_at };
    }
  }

  let title = chatRow.title;
  let avatarColor = '#14b8a6';
  let peer = null;

  if (chatRow.type === 'direct') {
    const other = db
      .prepare(
        `SELECT u.* FROM chat_members cm
         JOIN users u ON u.id = cm.user_id
         WHERE cm.chat_id = ? AND cm.user_id != ?
         LIMIT 1`
      )
      .get(chatRow.id, currentUserId);
    if (other) {
      title = other.display_name;
      avatarColor = other.avatar_color;
      peer = sanitizePublicUser(other);
    }
  } else if (chatRow.type === 'channel') {
    avatarColor = '#06b6d4';
  } else {
    avatarColor = '#10b981';
  }

  return {
    id: chatRow.id,
    type: chatRow.type,
    title,
    description: chatRow.description,
    handle: chatRow.handle,
    isPublic: Boolean(chatRow.is_public),
    joined: Boolean(membership),
    role: membership ? membership.role : null,
    memberCount,
    avatarColor,
    peer,
    pinnedMessage,
    lastMessage: lastMsg
      ? {
          id: lastMsg.id,
          text: lastMsg.text,
          senderName: lastMsg.sender_name,
          senderUsername: lastMsg.sender_username,
          createdAt: lastMsg.created_at,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// API routes — Auth
// ---------------------------------------------------------------------------
app.post('/api/auth/register', (req, res) => {
  const username = String(req.body?.username || '').trim().replace(/^@/, '');
  const displayName = String(req.body?.displayName || '').trim() || username;
  const password = String(req.body?.password || '');

  if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
    return res.status(400).json({
      error: 'Username должен содержать 3–24 символа (латиница, цифры или _).',
    });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Пароль должен быть не короче 6 символов.' });
  }
  if (displayName.length > 48) {
    return res.status(400).json({ error: 'Имя слишком длинное (макс. 48 символов).' });
  }

  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) {
    return res.status(409).json({ error: 'Этот @username уже занят.' });
  }

  const virtualNumber = generateVirtualNumber();
  const avatarColor = AVATAR_COLORS[crypto.randomInt(0, AVATAR_COLORS.length)];
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, virtual_number, bio, avatar_color, hide_number, wallet_balance)
       VALUES (?, ?, ?, ?, '', ?, 1, 500)`
    )
    .run(username, displayName, hashPassword(password), virtualNumber, avatarColor);

  const userId = Number(info.lastInsertRowid);

  // Automatically subscribe new users to official VATELIMO News channel
  const newsChannel = db.prepare('SELECT id FROM chats WHERE handle = ?').get('vatelimo_news');
  if (newsChannel) {
    db.prepare('INSERT OR IGNORE INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
      newsChannel.id,
      userId,
      'subscriber'
    );
  }

  // Welcome demo coin bonus entry
  db.prepare(
    'INSERT INTO wallet_transactions (from_user_id, to_user_id, amount, gift_type, note) VALUES (NULL, ?, 500, ?, ?)'
  ).run(userId, 'star', 'Приветственный бонус VATELIMO');

  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, userId);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

  logActivity('register', user.username, `Имя: ${user.display_name}, номер: ${virtualNumber}`);
  res.status(201).json({ token, user: sanitizeMe(user) });
});

app.post('/api/auth/login', (req, res) => {
  const username = String(req.body?.username || '').trim().replace(/^@/, '');
  const password = String(req.body?.password || '');

  const user = db.prepare('SELECT * FROM users WHERE username = ? AND is_system = 0').get(username);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Неверный @username или пароль.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, user.id);

  logActivity('login', user.username, 'Успешный вход на сайт');
  res.json({ token, user: sanitizeMe(user) });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  logActivity('logout', req.user.username, 'Выход из аккаунта');
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: sanitizeMe(req.user) });
});

app.patch('/api/me', requireAuth, (req, res) => {
  const updates = [];
  const params = [];

  if (typeof req.body?.displayName === 'string') {
    const val = req.body.displayName.trim();
    if (!val || val.length > 48) {
      return res.status(400).json({ error: 'Имя должно быть от 1 до 48 символов.' });
    }
    updates.push('display_name = ?');
    params.push(val);
  }
  if (typeof req.body?.bio === 'string') {
    updates.push('bio = ?');
    params.push(req.body.bio.trim().slice(0, 160));
  }
  if (typeof req.body?.hideNumber === 'boolean') {
    updates.push('hide_number = ?');
    params.push(req.body.hideNumber ? 1 : 0);
  }
  if (typeof req.body?.twoFaEnabled === 'boolean') {
    updates.push('two_fa_enabled = ?');
    params.push(req.body.twoFaEnabled ? 1 : 0);
  }
  if (req.body?.theme === 'dark' || req.body?.theme === 'light') {
    updates.push('theme = ?');
    params.push(req.body.theme);
  }
  if (typeof req.body?.avatarColor === 'string' && AVATAR_COLORS.includes(req.body.avatarColor)) {
    updates.push('avatar_color = ?');
    params.push(req.body.avatarColor);
  }

  if (updates.length > 0) {
    params.push(req.user.id);
    db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  }

  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (updates.length > 0) {
    logActivity('profile_update', req.user.username, `Имя: ${updated.display_name}, тема: ${updated.theme}`);
  }
  res.json({ user: sanitizeMe(updated) });
});

// ---------------------------------------------------------------------------
// API routes — Virtual Numbers
// ---------------------------------------------------------------------------
app.post('/api/numbers/regenerate', requireAuth, (req, res) => {
  const nextNumber = generateVirtualNumber();
  db.prepare('UPDATE users SET virtual_number = ? WHERE id = ?').run(nextNumber, req.user.id);
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  logActivity('number_regen', req.user.username, `Выпущен новый номер: ${nextNumber}`);
  res.json({ user: sanitizeMe(updated), virtualNumber: nextNumber });
});

// ---------------------------------------------------------------------------
// API routes — Contacts & Search
// ---------------------------------------------------------------------------
app.get('/api/contacts', requireAuth, (req, res) => {
  const rows = db
    .prepare('SELECT * FROM users WHERE id != ? ORDER BY is_system ASC, display_name ASC LIMIT 100')
    .all(req.user.id);
  res.json({ contacts: rows.map(sanitizePublicUser) });
});

app.get('/api/search', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim().replace(/^@/, '').toLowerCase();
  if (!q) return res.json({ users: [], channels: [] });

  const like = `%${q}%`;
  const userRows = db
    .prepare(
      `SELECT * FROM users
       WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(display_name) LIKE ?)
       LIMIT 20`
    )
    .all(req.user.id, like, like);

  const channelRows = db
    .prepare(
      `SELECT * FROM chats
       WHERE type = 'channel' AND is_public = 1
         AND (LOWER(title) LIKE ? OR LOWER(COALESCE(handle, '')) LIKE ? OR LOWER(description) LIKE ?)
       LIMIT 20`
    )
    .all(like, like, like);

  res.json({
    users: userRows.map(sanitizePublicUser),
    channels: channelRows.map((c) => getChatSummary(c, req.user.id)),
  });
});

// ---------------------------------------------------------------------------
// API routes — Chats, Groups & Channels
// ---------------------------------------------------------------------------
app.get('/api/chats', requireAuth, (req, res) => {
  const memberChats = db
    .prepare(
      `SELECT c.* FROM chats c
       JOIN chat_members cm ON cm.chat_id = c.id
       WHERE cm.user_id = ?
       ORDER BY c.id DESC`
    )
    .all(req.user.id);

  const publicChannels = db
    .prepare(
      `SELECT c.* FROM chats c
       WHERE c.type = 'channel' AND c.is_public = 1
         AND c.id NOT IN (SELECT chat_id FROM chat_members WHERE user_id = ?)`
    )
    .all(req.user.id);

  const chats = [...memberChats, ...publicChannels].map((c) => getChatSummary(c, req.user.id));
  chats.sort((a, b) => {
    const aTime = a.lastMessage?.id || 0;
    const bTime = b.lastMessage?.id || 0;
    return bTime - aTime || b.id - a.id;
  });

  res.json({ chats });
});

app.post('/api/chats/direct', requireAuth, (req, res) => {
  const targetId = Number(req.body?.userId);
  if (!Number.isInteger(targetId) || targetId === req.user.id) {
    return res.status(400).json({ error: 'Некорректный получатель.' });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
  if (!target) return res.status(404).json({ error: 'Пользователь не найден.' });

  const existing = db
    .prepare(
      `SELECT c.* FROM chats c
       JOIN chat_members m1 ON m1.chat_id = c.id AND m1.user_id = ?
       JOIN chat_members m2 ON m2.chat_id = c.id AND m2.user_id = ?
       WHERE c.type = 'direct'
       LIMIT 1`
    )
    .get(req.user.id, targetId);

  if (existing) {
    return res.json({ chat: getChatSummary(existing, req.user.id) });
  }

  const info = db
    .prepare("INSERT INTO chats (type, title, creator_id, is_public) VALUES ('direct', '', ?, 0)")
    .run(req.user.id);
  const chatId = Number(info.lastInsertRowid);
  db.prepare('INSERT INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
    chatId,
    req.user.id,
    'owner'
  );
  db.prepare('INSERT INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
    chatId,
    targetId,
    'member'
  );

  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  sendToUser(targetId, { type: 'chat_created', chat: getChatSummary(chat, targetId) });
  logActivity('chat_direct', req.user.username, `Начат личный чат с @${target.username}`);
  res.status(201).json({ chat: getChatSummary(chat, req.user.id) });
});

app.post('/api/chats/group', requireAuth, (req, res) => {
  const type = req.body?.type === 'channel' ? 'channel' : 'group';
  const title = String(req.body?.title || '').trim();
  const description = String(req.body?.description || '').trim().slice(0, 200);
  const rawHandle = String(req.body?.handle || '').trim().replace(/^@/, '');
  const handle = type === 'channel' && rawHandle ? rawHandle : null;

  if (title.length < 2 || title.length > 60) {
    return res.status(400).json({ error: 'Название должно быть от 2 до 60 символов.' });
  }
  if (handle && !/^[a-zA-Z0-9_]{3,32}$/.test(handle)) {
    return res.status(400).json({ error: 'Адрес канала: 3–32 символа (латиница, цифры, _).' });
  }
  if (handle) {
    const dup = db.prepare('SELECT id FROM chats WHERE handle = ?').get(handle);
    if (dup) return res.status(409).json({ error: 'Этот @адрес канала уже занят.' });
  }

  const info = db
    .prepare(
      'INSERT INTO chats (type, title, description, handle, creator_id, is_public) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(type, title, description, handle, req.user.id, type === 'channel' ? 1 : 0);
  const chatId = Number(info.lastInsertRowid);

  db.prepare('INSERT INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
    chatId,
    req.user.id,
    'owner'
  );

  const memberIds = Array.isArray(req.body?.memberIds) ? req.body.memberIds : [];
  for (const id of memberIds) {
    const uid = Number(id);
    if (Number.isInteger(uid) && uid !== req.user.id) {
      db.prepare('INSERT OR IGNORE INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
        chatId,
        uid,
        'member'
      );
    }
  }

  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  const summary = getChatSummary(chat, req.user.id);
  broadcastToChat(chatId, { type: 'chat_created', chat: summary });
  logActivity('chat_create', req.user.username, `${type === 'channel' ? 'Канал' : 'Группа'}: ${title}`);
  res.status(201).json({ chat: summary });
});

app.post('/api/chats/:id/join', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  if (!chat || !chat.is_public) {
    return res.status(404).json({ error: 'Канал не найден.' });
  }
  db.prepare('INSERT OR IGNORE INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)').run(
    chatId,
    req.user.id,
    'subscriber'
  );
  logActivity('channel_join', req.user.username, `Подписка на «${chat.title}»`);
  res.json({ chat: getChatSummary(chat, req.user.id) });
});

app.get('/api/chats/:id/messages', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден.' });

  const member = db
    .prepare('SELECT role FROM chat_members WHERE chat_id = ? AND user_id = ?')
    .get(chatId, req.user.id);
  if (!member && !chat.is_public) {
    return res.status(403).json({ error: 'Нет доступа к этому чату.' });
  }

  const rows = db
    .prepare(
      `SELECT m.id, m.chat_id, m.sender_id, m.text, m.created_at,
              u.display_name AS sender_name, u.username AS sender_username,
              u.avatar_color AS sender_color, u.verified AS sender_verified
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = ?
       ORDER BY m.id ASC
       LIMIT 200`
    )
    .all(chatId);

  res.json({
    chat: getChatSummary(chat, req.user.id),
    messages: rows.map((r) => ({
      id: r.id,
      chatId: r.chat_id,
      senderId: r.sender_id,
      senderName: r.sender_name,
      senderUsername: r.sender_username,
      senderColor: r.sender_color,
      senderVerified: Boolean(r.sender_verified),
      text: r.text,
      createdAt: r.created_at,
    })),
  });
});

app.post('/api/chats/:id/messages', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Сообщение не может быть пустым.' });
  if (text.length > 2000) return res.status(400).json({ error: 'Максимум 2000 символов.' });

  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден.' });

  const member = db
    .prepare('SELECT role FROM chat_members WHERE chat_id = ? AND user_id = ?')
    .get(chatId, req.user.id);
  if (!member) {
    return res.status(403).json({ error: 'Вы не состоите в этом чате.' });
  }
  if (chat.type === 'channel' && member.role !== 'owner' && member.role !== 'admin') {
    return res.status(403).json({ error: 'Публиковать в канале могут только администраторы.' });
  }

  const info = db
    .prepare('INSERT INTO messages (chat_id, sender_id, text) VALUES (?, ?, ?)')
    .run(chatId, req.user.id, text);
  const row = db
    .prepare(
      `SELECT m.id, m.chat_id, m.sender_id, m.text, m.created_at,
              u.display_name AS sender_name, u.username AS sender_username,
              u.avatar_color AS sender_color, u.verified AS sender_verified
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.id = ?`
    )
    .get(info.lastInsertRowid);

  const message = {
    id: row.id,
    chatId: row.chat_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    senderUsername: row.sender_username,
    senderColor: row.sender_color,
    senderVerified: Boolean(row.sender_verified),
    text: row.text,
    createdAt: row.created_at,
  };

  broadcastToChat(chatId, { type: 'new_message', message });
  const chatLabel = chat.title || `Личный чат #${chatId}`;
  logActivity('message_sent', req.user.username, `${chatLabel} (${text.length} симв.)`);
  res.status(201).json({ message });
});

app.post('/api/chats/:id/pin', requireAuth, (req, res) => {
  const chatId = Number(req.params.id);
  const messageId = req.body?.messageId ? Number(req.body.messageId) : null;

  const chat = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден.' });

  const member = db
    .prepare('SELECT role FROM chat_members WHERE chat_id = ? AND user_id = ?')
    .get(chatId, req.user.id);
  if (!member) return res.status(403).json({ error: 'Нет доступа.' });

  let pinnedMessage = null;
  if (messageId) {
    const pm = db
      .prepare('SELECT id, text, created_at FROM messages WHERE id = ? AND chat_id = ?')
      .get(messageId, chatId);
    if (!pm) return res.status(404).json({ error: 'Сообщение не найдено.' });
    pinnedMessage = { id: pm.id, text: pm.text, createdAt: pm.created_at };
  }

  db.prepare('UPDATE chats SET pinned_message_id = ? WHERE id = ?').run(messageId, chatId);
  broadcastToChat(chatId, { type: 'pin_updated', chatId, pinnedMessage });
  logActivity(
    'message_pin',
    req.user.username,
    messageId ? `Закреплено сообщение #${messageId} в чате #${chatId}` : `Снят закреп в чате #${chatId}`
  );
  res.json({ pinnedMessage });
});

// ---------------------------------------------------------------------------
// API routes — VATELIMO Wallet & Virtual Gifts
// ---------------------------------------------------------------------------
app.get('/api/wallet', requireAuth, (req, res) => {
  const txs = db
    .prepare(
      `SELECT t.*,
              fu.username AS from_username, fu.display_name AS from_name,
              tu.username AS to_username, tu.display_name AS to_name
       FROM wallet_transactions t
       LEFT JOIN users fu ON fu.id = t.from_user_id
       JOIN users tu ON tu.id = t.to_user_id
       WHERE t.from_user_id = ? OR t.to_user_id = ?
       ORDER BY t.id DESC
       LIMIT 50`
    )
    .all(req.user.id, req.user.id);

  res.json({
    balance: req.user.wallet_balance,
    gifts: GIFT_CATALOG,
    transactions: txs.map((t) => ({
      id: t.id,
      direction: t.to_user_id === req.user.id ? 'in' : 'out',
      fromUsername: t.from_username || 'system',
      fromName: t.from_name || 'VATELIMO',
      toUsername: t.to_username,
      toName: t.to_name,
      amount: t.amount,
      giftType: t.gift_type,
      gift: t.gift_type ? GIFT_CATALOG[t.gift_type] || null : null,
      note: t.note,
      createdAt: t.created_at,
    })),
  });
});

app.post('/api/wallet/transfer', requireAuth, (req, res) => {
  const toUsername = String(req.body?.toUsername || '').trim().replace(/^@/, '');
  const amount = Math.floor(Number(req.body?.amount));
  const giftType = req.body?.giftType && GIFT_CATALOG[req.body.giftType] ? req.body.giftType : null;
  const note = String(req.body?.note || '').trim().slice(0, 120);

  if (!toUsername) return res.status(400).json({ error: 'Укажите @username получателя.' });
  if (!Number.isFinite(amount) || amount < 1 || amount > 10000) {
    return res.status(400).json({ error: 'Сумма должна быть от 1 до 10 000 VTL.' });
  }

  const recipient = db.prepare('SELECT * FROM users WHERE username = ?').get(toUsername);
  if (!recipient) return res.status(404).json({ error: 'Получатель не найден.' });
  if (recipient.id === req.user.id) {
    return res.status(400).json({ error: 'Нельзя отправить перевод самому себе.' });
  }

  db.exec('BEGIN');
  try {
    const sender = db.prepare('SELECT wallet_balance FROM users WHERE id = ?').get(req.user.id);
    if (sender.wallet_balance < amount) {
      db.exec('ROLLBACK');
      return res.status(400).json({ error: 'Недостаточно средств на балансе VTL.' });
    }
    db.prepare('UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ?').run(
      amount,
      req.user.id
    );
    db.prepare('UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?').run(
      amount,
      recipient.id
    );
    db.prepare(
      'INSERT INTO wallet_transactions (from_user_id, to_user_id, amount, gift_type, note) VALUES (?, ?, ?, ?, ?)'
    ).run(req.user.id, recipient.id, amount, giftType, note);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const updatedSender = db.prepare('SELECT wallet_balance FROM users WHERE id = ?').get(req.user.id);
  const updatedRecipient = db.prepare('SELECT wallet_balance FROM users WHERE id = ?').get(recipient.id);

  sendToUser(req.user.id, { type: 'wallet_update', balance: updatedSender.wallet_balance });
  sendToUser(recipient.id, { type: 'wallet_update', balance: updatedRecipient.wallet_balance });
  logActivity(
    'wallet_transfer',
    req.user.username,
    `@${req.user.username} → @${recipient.username}: ${amount} VTL${giftType ? ` (${giftType})` : ''}`
  );

  res.json({ ok: true, balance: updatedSender.wallet_balance });
});

app.get('/api/logs', requireAuth, (_req, res) => {
  const rows = db
    .prepare('SELECT id, action, actor_username, details, created_at FROM activity_logs ORDER BY id DESC LIMIT 30')
    .all();
  res.json({ logs: rows });
});

app.get('/mini', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'mini.html'));
});

// Fallback to SPA
app.get('/{*splat}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

server.listen(PORT, () => {
  console.log(`VATELIMO server running on http://localhost:${PORT}`);
  tgBot.start();
});

