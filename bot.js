'use strict';

/**
 * VATELIMO Telegram Companion & Activity Bot
 * Uses Telegram Bot API over Node's built-in fetch (no extra dependencies).
 * Configured strictly via environment variables: TG_BOT_TOKEN, TG_ADMIN_CHAT_ID.
 */

function createTelegramBot({ db, token, adminChatId, publicUrl }) {
  const cleanToken = String(token || '').trim();
  const configuredAdminId = String(adminChatId || '').trim();
  const basePublicUrl = String(publicUrl || '').trim().replace(/\/+$/, '');
  const apiBase = cleanToken ? `https://api.telegram.org/bot${cleanToken}` : '';
  const enabled = Boolean(cleanToken);

  let polling = false;
  let offset = 0;

  async function tgCall(method, body = {}) {
    if (!enabled) return null;
    try {
      const res = await fetch(`${apiBase}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!data.ok) {
        console.error(`[TG Bot] ${method} error:`, data.description);
        return null;
      }
      return data.result;
    } catch (err) {
      console.error(`[TG Bot] ${method} network error:`, err.message);
      return null;
    }
  }

  function formatActionLabel(action) {
    const map = {
      register: '🆕 Регистрация',
      login: '🔐 Sign In (Вход)',
      logout: '🚪 Log Out (Выход)',
      profile_update: '✏️ Профиль обновлён',
      number_regen: '📱 Новый +VTL номер',
      chat_direct: '💬 Новый личный чат',
      chat_create: '👥 Создан чат/канал',
      channel_join: '📢 Подписка на канал',
      message_sent: '✉️ Сообщение',
      message_pin: '📌 Закреп сообщения',
      wallet_transfer: '💎 Перевод VTL',
    };
    return map[action] || `• ${action}`;
  }

  async function notifyAdmin(action, actorUsername, details) {
    // Always persist in SQLite so /logs works even without an active bot token
    try {
      db.prepare(
        'INSERT INTO activity_logs (action, actor_username, details) VALUES (?, ?, ?)'
      ).run(action, actorUsername || 'system', details || '');
    } catch (err) {
      console.error('[ActivityLog] DB insert error:', err.message);
    }

    if (!enabled || !configuredAdminId) return;
    const text = [
      `${formatActionLabel(action)}`,
      actorUsername ? `👤 Пользователь: @${actorUsername}` : '',
      details ? `📝 ${details}` : '',
      `🕒 ${new Date().toLocaleString('ru-RU')}`,
    ]
      .filter(Boolean)
      .join('\n');

    await tgCall('sendMessage', {
      chat_id: configuredAdminId,
      text,
      disable_web_page_preview: true,
    });
  }

  function isAuthorized(chatId) {
    if (!configuredAdminId) return true; // allow /myid discovery until admin ID is set
    return String(chatId) === configuredAdminId;
  }

  async function handleCommand(chatId, text) {
    const raw = String(text || '').trim();
    const cmd = raw.split(/\s+/)[0].split('@')[0].toLowerCase();

    if (cmd === '/myid') {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Ваш Telegram Chat ID: ${chatId}\n\nДобавьте в файл .env:\nTG_ADMIN_CHAT_ID=${chatId}`,
      });
      return;
    }

    if (cmd === '/minisayt') {
      if (basePublicUrl && basePublicUrl.startsWith('https://')) {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `📱 VATELIMO Mini — компактная версия сайта:\n${basePublicUrl}/mini\n\n🌐 Полный сайт:\n${basePublicUrl}`,
          reply_markup: {
            inline_keyboard: [
              [{ text: '🚀 Открыть VATELIMO Mini', web_app: { url: `${basePublicUrl}/mini` } }],
              [{ text: '🌐 Открыть полный сайт', url: basePublicUrl }],
            ],
          },
        });
      } else {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: [
            '📱 VATELIMO Mini готов по пути /mini.',
            'Чтобы кнопка открытия мини-сайта работала для всех 24/7, задайте публичный HTTPS-адрес в .env:',
            'PUBLIC_URL=https://your-app.onrender.com',
            '',
            'Локально можно открыть: http://localhost:3000/mini',
          ].join('\n'),
        });
      }
      return;
    }

    if (!configuredAdminId && cmd !== '/start' && cmd !== '/help') {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: `Сначала задайте TG_ADMIN_CHAT_ID в .env.\nВаш Chat ID: ${chatId}\n(Команда: /myid)`,
      });
      return;
    }

    if (!isAuthorized(chatId)) {
      await tgCall('sendMessage', {
        chat_id: chatId,
        text: '⛔ Доступ к командам VATELIMO ограничен администратором.',
      });
      return;
    }

    if (cmd === '/start' || cmd === '/help') {
      const msg = [
        '🚀 VATELIMO — Бот мониторинга и управления',
        '',
        'Доступные команды:',
        '/minisayt — открыть мини-версию сайта VATELIMO',
        '/stats — статистика сайта VATELIMO',
        '/users — список пользователей',
        '/online — активные сессии (Sign In)',
        '/channels — список каналов и подписчиков',
        '/wallet — последние переводы VTL',
        '/logs — последние 15 действий на сайте',
        '/myid — показать ваш Telegram Chat ID',
        '/help — список команд',
      ].join('\n');
      await tgCall('sendMessage', { chat_id: chatId, text: msg });
      return;
    }

    if (cmd === '/stats') {
      const users = db.prepare('SELECT COUNT(*) AS c FROM users WHERE is_system = 0').get().c;
      const sessions = db.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM sessions').get().c;
      const chats = db.prepare('SELECT COUNT(*) AS c FROM chats WHERE type = ?').get('direct').c;
      const groups = db.prepare('SELECT COUNT(*) AS c FROM chats WHERE type = ?').get('group').c;
      const channels = db.prepare('SELECT COUNT(*) AS c FROM chats WHERE type = ?').get('channel').c;
      const messages = db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
      const txs = db.prepare('SELECT COUNT(*) AS c FROM wallet_transactions').get().c;
      const logs = db.prepare('SELECT COUNT(*) AS c FROM activity_logs').get().c;

      const msg = [
        '📊 Статистика VATELIMO:',
        `• Пользователей: ${users}`,
        `• Онлайн (активные сессии): ${sessions}`,
        `• Личных чатов: ${chats}`,
        `• Групп: ${groups}`,
        `• Каналов: ${channels}`,
        `• Сообщений: ${messages}`,
        `• Операций Wallet: ${txs}`,
        `• Событий в журнале: ${logs}`,
      ].join('\n');
      await tgCall('sendMessage', { chat_id: chatId, text: msg });
      return;
    }

    if (cmd === '/users') {
      const rows = db
        .prepare(
          `SELECT username, display_name, level, wallet_balance, hide_number
           FROM users WHERE is_system = 0 ORDER BY id DESC LIMIT 20`
        )
        .all();
      if (rows.length === 0) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Пока нет зарегистрированных пользователей.' });
        return;
      }
      const lines = rows.map(
        (u, i) =>
          `${i + 1}. ${u.display_name} (@${u.username}) — ур. ${u.level} | ${u.wallet_balance} VTL | ${
            u.hide_number ? 'номер скрыт' : 'номер виден'
          }`
      );
      await tgCall('sendMessage', { chat_id: chatId, text: `👥 Пользователи (${rows.length}):\n` + lines.join('\n') });
      return;
    }

    if (cmd === '/online') {
      const rows = db
        .prepare(
          `SELECT DISTINCT u.username, u.display_name
           FROM sessions s JOIN users u ON u.id = s.user_id
           ORDER BY u.username ASC LIMIT 30`
        )
        .all();
      if (rows.length === 0) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Сейчас нет активных сессий.' });
        return;
      }
      const lines = rows.map((u) => `🟢 ${u.display_name} (@${u.username})`);
      await tgCall('sendMessage', { chat_id: chatId, text: `Активные сессии (${rows.length}):\n` + lines.join('\n') });
      return;
    }

    if (cmd === '/channels') {
      const rows = db
        .prepare(
          `SELECT c.title, c.handle,
                  (SELECT COUNT(*) FROM chat_members cm WHERE cm.chat_id = c.id) AS subs
           FROM chats c WHERE c.type = 'channel' ORDER BY c.id DESC LIMIT 20`
        )
        .all();
      if (rows.length === 0) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Каналов пока нет.' });
        return;
      }
      const lines = rows.map(
        (c, i) => `${i + 1}. ${c.title}${c.handle ? ` (@${c.handle})` : ''} — ${c.subs} подп.`
      );
      await tgCall('sendMessage', { chat_id: chatId, text: `📢 Каналы (${rows.length}):\n` + lines.join('\n') });
      return;
    }

    if (cmd === '/wallet') {
      const rows = db
        .prepare(
          `SELECT t.amount, t.gift_type, t.note,
                  COALESCE(fu.username, 'system') AS from_u,
                  tu.username AS to_u
           FROM wallet_transactions t
           LEFT JOIN users fu ON fu.id = t.from_user_id
           JOIN users tu ON tu.id = t.to_user_id
           ORDER BY t.id DESC LIMIT 15`
        )
        .all();
      if (rows.length === 0) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Операций Wallet пока нет.' });
        return;
      }
      const lines = rows.map(
        (t) =>
          `💎 @${t.from_u} → @${t.to_u}: ${t.amount} VTL${t.gift_type ? ` (${t.gift_type})` : ''}${
            t.note ? ` — ${t.note}` : ''
          }`
      );
      await tgCall('sendMessage', { chat_id: chatId, text: `Последние операции Wallet:\n` + lines.join('\n') });
      return;
    }

    if (cmd === '/logs') {
      const rows = db
        .prepare(
          'SELECT action, actor_username, details, created_at FROM activity_logs ORDER BY id DESC LIMIT 15'
        )
        .all();
      if (rows.length === 0) {
        await tgCall('sendMessage', { chat_id: chatId, text: 'Журнал событий пока пуст.' });
        return;
      }
      const lines = rows.map(
        (r) =>
          `${formatActionLabel(r.action)} | @${r.actor_username}${r.details ? ` — ${r.details}` : ''}`
      );
      await tgCall('sendMessage', { chat_id: chatId, text: `🕒 Последние действия:\n` + lines.join('\n') });
      return;
    }

    await tgCall('sendMessage', {
      chat_id: chatId,
      text: 'Неизвестная команда. Напишите /help чтобы увидеть список команд.',
    });
  }

  async function registerCommandsMenu() {
    await tgCall('setMyCommands', {
      commands: [
        { command: 'start', description: 'Запуск и меню бота' },
        { command: 'minisayt', description: 'Открыть мини-версию сайта' },
        { command: 'stats', description: 'Статистика VATELIMO' },
        { command: 'users', description: 'Список пользователей' },
        { command: 'online', description: 'Активные сессии (Sign In)' },
        { command: 'channels', description: 'Список каналов и подписчиков' },
        { command: 'wallet', description: 'Последние операции Wallet' },
        { command: 'logs', description: 'Последние действия на сайте' },
        { command: 'myid', description: 'Показать ваш Telegram Chat ID' },
        { command: 'help', description: 'Справка по командам' },
      ],
    });
  }

  async function pollLoop() {
    polling = true;
    await registerCommandsMenu();
    console.log('[TG Bot] Polling started.');
    while (polling) {
      const updates = await tgCall('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message'],
      });
      if (Array.isArray(updates)) {
        for (const u of updates) {
          offset = u.update_id + 1;
          const msg = u.message;
          if (msg && msg.text && msg.chat) {
            await handleCommand(msg.chat.id, msg.text);
          }
        }
      } else {
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  return {
    enabled,
    notifyAdmin,
    handleCommand,
    start() {
      if (!enabled) {
        console.log('[TG Bot] Disabled (set TG_BOT_TOKEN in .env to enable).');
        return;
      }
      pollLoop();
    },
    stop() {
      polling = false;
    },
  };
}

module.exports = { createTelegramBot };

