'use strict';

const COLORS = ['#14b8a6', '#06b6d4', '#0ea5e9', '#10b981', '#0d9488', '#22d3ee'];

const state = {
  token: localStorage.getItem('vatelimo_token') || '',
  user: null,
  authMode: 'login',
  activeView: 'chats',
  folder: 'all',
  chats: [],
  activeChatId: null,
  activeChat: null,
  messages: [],
  contacts: [],
  createType: 'group',
  ws: null,
  searchTimer: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text == null ? '' : String(text);
  return div.innerHTML;
}

function initials(name) {
  const parts = String(name || 'V').trim().split(/\s+/);
  return (parts[0]?.[0] || 'V').toUpperCase() + (parts[1]?.[0] || '').toUpperCase();
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Ошибка запроса');
  return data;
}

function applyTheme(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', mode);
  const toggle = $('toggle-theme');
  if (toggle) toggle.checked = mode === 'dark';
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
function setAuthMode(mode) {
  state.authMode = mode;
  $('tab-login').classList.toggle('active', mode === 'login');
  $('tab-register').classList.toggle('active', mode === 'register');
  $('field-display-name').classList.toggle('hidden', mode === 'login');
  $('auth-submit').textContent = mode === 'login' ? 'Sign In — Войти' : 'Sign Up — Создать аккаунт';
  $('auth-error').classList.add('hidden');
}

function showAuth() {
  disconnectWs();
  $('auth-screen').classList.remove('hidden');
  $('app-shell').classList.add('hidden');
}

function showApp() {
  $('auth-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  applyTheme(state.user.theme);
  renderProfile();
  renderNumbers();
  connectWs();
  loadChats();
  loadContacts();
  loadWallet();
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
function connectWs() {
  disconnectWs();
  if (!state.token) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(state.token)}`);
  state.ws = ws;

  ws.addEventListener('message', (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === 'new_message') {
        const msg = payload.message;
        const chat = state.chats.find((c) => c.id === msg.chatId);
        if (chat) {
          chat.lastMessage = {
            id: msg.id,
            text: msg.text,
            senderName: msg.senderName,
            senderUsername: msg.senderUsername,
            createdAt: msg.createdAt,
          };
          renderChatList();
        } else {
          loadChats();
        }
        if (state.activeChatId === msg.chatId) {
          if (!state.messages.some((m) => m.id === msg.id)) {
            state.messages.push(msg);
            renderMessages();
          }
        }
      } else if (payload.type === 'pin_updated') {
        const chat = state.chats.find((c) => c.id === payload.chatId);
        if (chat) chat.pinnedMessage = payload.pinnedMessage;
        if (state.activeChatId === payload.chatId && state.activeChat) {
          state.activeChat.pinnedMessage = payload.pinnedMessage;
          renderPinnedBar();
        }
      } else if (payload.type === 'wallet_update') {
        state.user.walletBalance = payload.balance;
        $('wallet-balance').textContent = `${payload.balance} VTL`;
        loadWallet();
      } else if (payload.type === 'chat_created') {
        loadChats();
      }
    } catch {
      // ignore malformed payloads
    }
  });

  ws.addEventListener('close', () => {
    if (state.ws === ws) state.ws = null;
  });
}

function disconnectWs() {
  if (state.ws) {
    state.ws.close();
    state.ws = null;
  }
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll('.rail-btn[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${viewName}`);
  });
  if (viewName === 'contacts') loadContacts();
  if (viewName === 'channels') renderChannelsGrid();
  if (viewName === 'wallet') loadWallet();
  if (viewName === 'numbers') renderNumbers();
  if (viewName === 'settings') renderProfile();
}

// ---------------------------------------------------------------------------
// Chats & Messages
// ---------------------------------------------------------------------------
async function loadChats() {
  const data = await api('/api/chats');
  state.chats = data.chats;
  renderChatList();
  renderChannelsGrid();
}

function getFilteredChats() {
  if (state.folder === 'all') return state.chats;
  return state.chats.filter((c) => c.type === state.folder);
}

function renderChatList() {
  const list = $('chat-list');
  const chats = getFilteredChats();
  if (chats.length === 0) {
    list.innerHTML = '<div class="muted" style="padding:18px;text-align:center;">Пока нет чатов в этой папке.</div>';
    return;
  }

  list.innerHTML = chats
    .map((chat) => {
      const preview = chat.lastMessage
        ? `${chat.type !== 'direct' ? escapeHtml(chat.lastMessage.senderName) + ': ' : ''}${escapeHtml(chat.lastMessage.text)}`
        : escapeHtml(chat.description || 'Нет сообщений');
      const pill =
        chat.type === 'channel'
          ? '<span class="chat-type-pill">Канал</span>'
          : chat.type === 'group'
            ? '<span class="chat-type-pill">Группа</span>'
            : '';
      return `
        <button class="chat-item ${chat.id === state.activeChatId ? 'active' : ''}" data-chat-id="${chat.id}">
          <div class="avatar" style="background:${escapeHtml(chat.avatarColor)}">${escapeHtml(initials(chat.title))}</div>
          <div class="chat-item-body">
            <div class="chat-item-top">
              <span class="chat-item-title">${escapeHtml(chat.title)}</span>
              ${pill}
            </div>
            <div class="chat-item-preview">${preview}</div>
          </div>
        </button>
      `;
    })
    .join('');

  list.querySelectorAll('.chat-item').forEach((btn) => {
    btn.addEventListener('click', () => openChat(Number(btn.dataset.chatId)));
  });
}

async function openChat(chatId) {
  state.activeChatId = chatId;
  const data = await api(`/api/chats/${chatId}/messages`);
  state.activeChat = data.chat;
  state.messages = data.messages;

  const idx = state.chats.findIndex((c) => c.id === chatId);
  if (idx >= 0) state.chats[idx] = data.chat;
  renderChatList();

  $('view-chats').classList.add('in-chat');
  $('chat-empty').classList.add('hidden');
  $('chat-active').classList.remove('hidden');

  const av = $('active-avatar');
  av.style.background = data.chat.avatarColor;
  av.textContent = initials(data.chat.title);

  $('active-title').textContent = data.chat.title;
  $('active-badge').classList.toggle('hidden', !data.chat.peer?.verified && data.chat.handle !== 'vatelimo_news');

  if (data.chat.type === 'direct' && data.chat.peer) {
    const numText = data.chat.peer.virtualNumber ? ` • ${data.chat.peer.virtualNumber}` : ' • номер скрыт';
    $('active-subtitle').textContent = `@${data.chat.peer.username}${numText}`;
  } else if (data.chat.type === 'channel') {
    const handleText = data.chat.handle ? `@${data.chat.handle} • ` : '';
    $('active-subtitle').textContent = `${handleText}${data.chat.memberCount} подписчиков`;
  } else {
    $('active-subtitle').textContent = `${data.chat.memberCount} участников`;
  }

  const canJoin = data.chat.type === 'channel' && !data.chat.joined;
  $('btn-join-channel').classList.toggle('hidden', !canJoin);

  const canPost =
    data.chat.joined &&
    (data.chat.type !== 'channel' || data.chat.role === 'owner' || data.chat.role === 'admin');
  $('message-form').classList.toggle('hidden', !canPost);
  $('readonly-notice').classList.toggle('hidden', canPost || canJoin);

  renderPinnedBar();
  renderMessages();
}

function renderPinnedBar() {
  const pm = state.activeChat?.pinnedMessage;
  $('pinned-bar').classList.toggle('hidden', !pm);
  if (pm) $('pinned-text').textContent = pm.text;
}

function renderMessages() {
  const container = $('message-list');
  if (state.messages.length === 0) {
    container.innerHTML = '<div class="muted" style="margin:auto;text-align:center;">Сообщений пока нет. Напишите первым!</div>';
    return;
  }

  container.innerHTML = state.messages
    .map((m) => {
      const own = m.senderId === state.user.id;
      const showSender = !own && state.activeChat?.type !== 'direct';
      return `
        <div class="msg-row ${own ? 'own' : ''}">
          <div class="msg-bubble">
            ${showSender ? `<div class="msg-sender">${escapeHtml(m.senderName)}</div>` : ''}
            <div>${escapeHtml(m.text)}</div>
          </div>
          <div class="msg-meta">
            <span>${formatTime(m.createdAt)}</span>
            ${state.activeChat?.joined ? `<button class="pin-action" data-pin-id="${m.id}">📌 Закрепить</button>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.pin-action').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/chats/${state.activeChatId}/pin`, {
        method: 'POST',
        body: JSON.stringify({ messageId: Number(btn.dataset.pinId) }),
      });
    });
  });

  container.scrollTop = container.scrollHeight;
}

// ---------------------------------------------------------------------------
// Contacts & Channels
// ---------------------------------------------------------------------------
async function loadContacts() {
  const data = await api('/api/contacts');
  state.contacts = data.contacts;
  const grid = $('contacts-list');
  if (data.contacts.length === 0) {
    grid.innerHTML = '<div class="info-card muted">Пока нет других пользователей. Зарегистрируйте второй аккаунт в другом окне браузера, чтобы проверить чаты!</div>';
    return;
  }

  grid.innerHTML = data.contacts
    .map(
      (c) => `
      <div class="contact-card">
        <div class="contact-top">
          <div class="avatar" style="background:${escapeHtml(c.avatarColor)}">${escapeHtml(initials(c.displayName))}</div>
          <div>
            <strong>${escapeHtml(c.displayName)} ${c.verified ? '<span class="verified-badge">✓</span>' : ''}</strong>
            <div class="muted">@${escapeHtml(c.username)}</div>
          </div>
        </div>
        <div class="muted">${c.virtualNumber ? `Номер: ${escapeHtml(c.virtualNumber)}` : 'Виртуальный номер скрыт'}</div>
        <button class="btn btn-primary btn-sm" data-direct-user="${c.id}">Написать</button>
      </div>
    `
    )
    .join('');

  grid.querySelectorAll('[data-direct-user]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { chat } = await api('/api/chats/direct', {
        method: 'POST',
        body: JSON.stringify({ userId: Number(btn.dataset.directUser) }),
      });
      switchView('chats');
      await loadChats();
      openChat(chat.id);
    });
  });
}

function renderChannelsGrid() {
  const grid = $('channels-grid');
  const channels = state.chats.filter((c) => c.type === 'channel');
  if (channels.length === 0) {
    grid.innerHTML = '<div class="info-card muted">Каналов пока нет.</div>';
    return;
  }
  grid.innerHTML = channels
    .map(
      (ch) => `
      <div class="contact-card">
        <div class="contact-top">
          <div class="avatar" style="background:${escapeHtml(ch.avatarColor)}">${escapeHtml(initials(ch.title))}</div>
          <div>
            <strong>${escapeHtml(ch.title)}</strong>
            <div class="muted">${ch.handle ? '@' + escapeHtml(ch.handle) : 'Публичный канал'} • ${ch.memberCount} подп.</div>
          </div>
        </div>
        <p class="muted">${escapeHtml(ch.description || 'Без описания')}</p>
        <button class="btn btn-primary btn-sm" data-open-channel="${ch.id}">
          ${ch.joined ? 'Открыть канал' : 'Перейти и подписаться'}
        </button>
      </div>
    `
    )
    .join('');

  grid.querySelectorAll('[data-open-channel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView('chats');
      openChat(Number(btn.dataset.openChannel));
    });
  });
}

// ---------------------------------------------------------------------------
// Numbers, Wallet, Profile
// ---------------------------------------------------------------------------
function renderNumbers() {
  if (!state.user) return;
  $('my-virtual-number').textContent = state.user.virtualNumber;
  $('toggle-hide-number').checked = Boolean(state.user.hideNumber);
}

async function loadWallet() {
  const data = await api('/api/wallet');
  state.user.walletBalance = data.balance;
  $('wallet-balance').textContent = `${data.balance} VTL`;

  const list = $('wallet-txs');
  if (data.transactions.length === 0) {
    list.innerHTML = '<div class="muted">Операций пока нет.</div>';
    return;
  }
  list.innerHTML = data.transactions
    .map((tx) => {
      const sign = tx.direction === 'in' ? '+' : '-';
      const who = tx.direction === 'in' ? `От @${escapeHtml(tx.fromUsername)}` : `Кому @${escapeHtml(tx.toUsername)}`;
      const gift = tx.gift ? `${tx.gift.emoji} ${escapeHtml(tx.gift.label)}` : '';
      return `
        <div class="tx-item">
          <div>
            <strong>${who}</strong>
            <div class="muted">${gift}${gift && tx.note ? ' • ' : ''}${escapeHtml(tx.note || '')}</div>
          </div>
          <span class="tx-amount ${tx.direction}">${sign}${tx.amount} VTL</span>
        </div>
      `;
    })
    .join('');
}

function renderProfile() {
  if (!state.user) return;
  const av = $('profile-avatar');
  av.style.background = state.user.avatarColor;
  av.textContent = initials(state.user.displayName);
  $('profile-username').textContent = `@${state.user.username}`;
  $('profile-level').textContent = `Уровень ${state.user.level} • ${state.user.virtualNumber}`;
  $('profile-display-name').value = state.user.displayName;
  $('profile-bio').value = state.user.bio || '';
  $('toggle-2fa').checked = Boolean(state.user.twoFaEnabled);
  $('toggle-theme').checked = state.user.theme !== 'light';

  const picker = $('color-picker');
  picker.innerHTML = COLORS.map(
    (c) => `<button type="button" class="color-dot ${c === state.user.avatarColor ? 'active' : ''}" data-color="${c}" style="background:${c}"></button>`
  ).join('');
  picker.querySelectorAll('.color-dot').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const { user } = await api('/api/me', {
        method: 'PATCH',
        body: JSON.stringify({ avatarColor: btn.dataset.color }),
      });
      state.user = user;
      renderProfile();
    });
  });
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
async function runSearch(q) {
  const box = $('search-results');
  if (!q.trim()) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const data = await api(`/api/search?q=${encodeURIComponent(q)}`);
  const items = [];
  for (const u of data.users) {
    items.push(`<button class="search-item" data-search-user="${u.id}"><span><b>${escapeHtml(u.displayName)}</b> <span class="muted">@${escapeHtml(u.username)}</span></span><span class="chat-type-pill">Чат</span></button>`);
  }
  for (const c of data.channels) {
    items.push(`<button class="search-item" data-search-channel="${c.id}"><span><b>${escapeHtml(c.title)}</b> <span class="muted">${c.handle ? '@' + escapeHtml(c.handle) : ''}</span></span><span class="chat-type-pill">Канал</span></button>`);
  }
  box.classList.remove('hidden');
  box.innerHTML = items.length ? items.join('') : '<div class="muted" style="padding:8px;">Ничего не найдено</div>';

  box.querySelectorAll('[data-search-user]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      box.classList.add('hidden');
      $('chat-search').value = '';
      const { chat } = await api('/api/chats/direct', {
        method: 'POST',
        body: JSON.stringify({ userId: Number(btn.dataset.searchUser) }),
      });
      await loadChats();
      openChat(chat.id);
    });
  });
  box.querySelectorAll('[data-search-channel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      box.classList.add('hidden');
      $('chat-search').value = '';
      openChat(Number(btn.dataset.searchChannel));
    });
  });
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
function openCreateModal(defaultType = 'group') {
  setCreateType(defaultType);
  $('create-title').value = '';
  $('create-handle').value = '';
  $('create-desc').value = '';
  $('create-error').classList.add('hidden');
  $('create-modal').classList.remove('hidden');
}

function setCreateType(type) {
  state.createType = type;
  document.querySelectorAll('[data-ctype]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ctype === type);
  });
  $('field-channel-handle').classList.toggle('hidden', type !== 'channel');
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------
$('tab-login').addEventListener('click', () => setAuthMode('login'));
$('tab-register').addEventListener('click', () => setAuthMode('register'));

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('auth-error').classList.add('hidden');
  try {
    const endpoint = state.authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
    const body = {
      username: $('auth-username').value.trim(),
      password: $('auth-password').value,
    };
    if (state.authMode === 'register') {
      body.displayName = $('auth-display-name').value.trim();
    }
    const data = await api(endpoint, { method: 'POST', body: JSON.stringify(body) });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('vatelimo_token', data.token);
    showApp();
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').classList.remove('hidden');
  }
});

document.querySelectorAll('.rail-btn[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

$('theme-quick-toggle').addEventListener('click', async () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  if (state.user) {
    const { user } = await api('/api/me', { method: 'PATCH', body: JSON.stringify({ theme: next }) });
    state.user = user;
  }
});

$('folder-tabs').querySelectorAll('.folder-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.folder = btn.dataset.folder;
    $('folder-tabs').querySelectorAll('.folder-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    renderChatList();
  });
});

$('chat-search').addEventListener('input', (e) => {
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => runSearch(e.target.value), 180);
});

$('btn-back-list').addEventListener('click', () => {
  $('view-chats').classList.remove('in-chat');
});

$('btn-join-channel').addEventListener('click', async () => {
  if (!state.activeChatId) return;
  await api(`/api/chats/${state.activeChatId}/join`, { method: 'POST' });
  await loadChats();
  openChat(state.activeChatId);
});

$('btn-unpin').addEventListener('click', async () => {
  if (!state.activeChatId) return;
  await api(`/api/chats/${state.activeChatId}/pin`, {
    method: 'POST',
    body: JSON.stringify({ messageId: null }),
  });
});

$('message-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('message-input');
  const text = input.value.trim();
  if (!text || !state.activeChatId) return;
  input.value = '';
  const { message } = await api(`/api/chats/${state.activeChatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
  if (!state.messages.some((m) => m.id === message.id)) {
    state.messages.push(message);
    renderMessages();
  }
});

$('btn-new-group').addEventListener('click', () => openCreateModal('group'));
$('btn-create-channel-view').addEventListener('click', () => openCreateModal('channel'));
$('btn-close-modal').addEventListener('click', () => $('create-modal').classList.add('hidden'));
document.querySelectorAll('[data-ctype]').forEach((btn) => {
  btn.addEventListener('click', () => setCreateType(btn.dataset.ctype));
});

$('create-chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('create-error').classList.add('hidden');
  try {
    const { chat } = await api('/api/chats/group', {
      method: 'POST',
      body: JSON.stringify({
        type: state.createType,
        title: $('create-title').value.trim(),
        handle: $('create-handle').value.trim(),
        description: $('create-desc').value.trim(),
      }),
    });
    $('create-modal').classList.add('hidden');
    await loadChats();
    switchView('chats');
    openChat(chat.id);
  } catch (err) {
    $('create-error').textContent = err.message;
    $('create-error').classList.remove('hidden');
  }
});

$('btn-copy-number').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(state.user.virtualNumber);
    $('btn-copy-number').textContent = 'Скопировано!';
    setTimeout(() => {
      $('btn-copy-number').textContent = 'Копировать';
    }, 1500);
  } catch {
    // ignore clipboard restrictions
  }
});

$('btn-regen-number').addEventListener('click', async () => {
  const { user } = await api('/api/numbers/regenerate', { method: 'POST' });
  state.user = user;
  renderNumbers();
  renderProfile();
});

$('toggle-hide-number').addEventListener('change', async (e) => {
  const { user } = await api('/api/me', {
    method: 'PATCH',
    body: JSON.stringify({ hideNumber: e.target.checked }),
  });
  state.user = user;
});

$('wallet-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = $('wallet-status');
  status.classList.add('hidden');
  try {
    const data = await api('/api/wallet/transfer', {
      method: 'POST',
      body: JSON.stringify({
        toUsername: $('wallet-to').value.trim(),
        amount: Number($('wallet-amount').value),
        giftType: $('wallet-gift').value || null,
        note: $('wallet-note').value.trim(),
      }),
    });
    state.user.walletBalance = data.balance;
    $('wallet-to').value = '';
    $('wallet-note').value = '';
    status.textContent = 'Перевод выполнен!';
    status.classList.remove('hidden');
    loadWallet();
  } catch (err) {
    status.textContent = err.message;
    status.classList.remove('hidden');
  }
});

$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = $('profile-status');
  status.classList.add('hidden');
  try {
    const { user } = await api('/api/me', {
      method: 'PATCH',
      body: JSON.stringify({
        displayName: $('profile-display-name').value.trim(),
        bio: $('profile-bio').value.trim(),
        twoFaEnabled: $('toggle-2fa').checked,
        theme: $('toggle-theme').checked ? 'dark' : 'light',
      }),
    });
    state.user = user;
    applyTheme(user.theme);
    renderProfile();
    status.textContent = 'Профиль сохранён.';
    status.classList.remove('hidden');
  } catch (err) {
    status.textContent = err.message;
    status.classList.remove('hidden');
  }
});

$('toggle-theme').addEventListener('change', (e) => {
  applyTheme(e.target.checked ? 'dark' : 'light');
});

async function handleLogout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  state.token = '';
  state.user = null;
  state.activeChatId = null;
  localStorage.removeItem('vatelimo_token');
  showAuth();
}

$('btn-logout').addEventListener('click', handleLogout);
$('rail-logout-btn').addEventListener('click', handleLogout);
$('rail-logo-btn').addEventListener('click', () => {
  if (confirm('Выйти из аккаунта и перейти на экран входа (Sign In)?')) {
    handleLogout();
  }
});
$('auth-logo-btn').addEventListener('click', () => {
  setAuthMode(state.authMode === 'login' ? 'register' : 'login');
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
(async function init() {
  if (!state.token) {
    showAuth();
    return;
  }
  try {
    const { user } = await api('/api/me');
    state.user = user;
    showApp();
  } catch {
    localStorage.removeItem('vatelimo_token');
    state.token = '';
    showAuth();
  }
})();

