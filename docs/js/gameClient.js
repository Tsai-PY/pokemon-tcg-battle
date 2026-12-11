// public/js/gameClient.js
// PTCG Battle Field Controller & WebSocket / REST Synchronization

let currentGameId = null;
let currentGameState = null;
let currentPlayerIndex = 0; // 0 (player 1) or 1 (player 2)
let socket = null;
let selectedHandCard = null;


// ==================== PTCG 招式能量啟動條件判定 ====================
function getEnergyType(card) {
  if (!card) return 'Colorless';
  if (card.energyType) return card.energyType;
  const name = card.name || '';
  if (/草/i.test(name)) return 'Grass';
  if (/電|雷/i.test(name)) return 'Lightning';
  if (/鋼|鐵/i.test(name)) return 'Metal';
  if (/火/i.test(name)) return 'Fire';
  if (/水|冰/i.test(name)) return 'Water';
  if (/超|妖/i.test(name)) return 'Psychic';
  if (/鬥|石/i.test(name)) return 'Fighting';
  if (/惡|暗/i.test(name)) return 'Darkness';
  return 'Colorless';
}

function formatEnergyType(type) {
  const map = {
    'Grass': '草',
    'Lightning': '電',
    'Metal': '鋼',
    'Fire': '火',
    'Water': '水',
    'Psychic': '超',
    'Fighting': '鬥',
    'Darkness': '惡',
    'Dragon': '龍',
    'Colorless': '無色'
  };
  return map[type] || type;
}

function checkEnergyCost(attackCost = [], attachedEnergies = []) {
  if (!attackCost || attackCost.length === 0) return { canPay: true, missing: [] };

  const available = (attachedEnergies || []).map(e => getEnergyType(e));
  const specificCosts = attackCost.filter(c => c !== 'Colorless');
  const colorlessCostCount = attackCost.filter(c => c === 'Colorless').length;

  const missing = [];
  const pool = [...available];

  // 1. 優先匹配指定屬性能量
  for (const costType of specificCosts) {
    const idx = pool.indexOf(costType);
    if (idx !== -1) {
      pool.splice(idx, 1);
    } else {
      missing.push(costType);
    }
  }

  // 2. 剩餘任意屬性能量皆可用於抵扣「無色(Colorless)」能量
  const remainingColorlessNeeded = Math.max(0, colorlessCostCount - pool.length);
  for (let i = 0; i < remainingColorlessNeeded; i++) {
    missing.push('Colorless');
  }

  return {
    canPay: missing.length === 0,
    missing,
    attachedCount: attachedEnergies ? attachedEnergies.length : 0,
    requiredCount: attackCost.length
  };
}


// Start a game from Matchmaking screen
async function startGame() {
  const token = localStorage.getItem('ptcg_token');
  const modeCard = document.querySelector('.mode-card.selected');
  const mode = modeCard ? modeCard.getAttribute('data-mode') : 'pve';

  const deckSlot = parseInt(document.getElementById('match-player-deck-select').value, 10) || 1;
  const oppDeckSlot = parseInt(document.getElementById('match-opp-deck-select').value, 10) || 2;

  try {
    const res = await fetch('/api/games/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ mode, deckSlot, oppDeckSlot })
    });
    const data = await res.json();

    if (!data.success) {
      alert('建立對戰失敗：' + data.message);
      return;
    }

    currentGameId = data.gameId;
    currentPlayerIndex = 0;
    currentGameState = data.state;

    switchView('view-battle');
    initGameWebSocket(currentGameId);
    renderGameState(currentGameState);
    startBattlePolling();

    sfx.playFanfare();
  } catch (err) {
    console.error('startGame error:', err);
    alert('啟動對戰發生錯誤');
  }
}

// WebSocket Connection
function initGameWebSocket(gameId) {
  if (socket) {
    try { socket.close(); } catch (e) {}
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/`;

  try {
    socket = new WebSocket(wsUrl);

    socket.onopen = () => {
      if (gameId) {
        socket.send(JSON.stringify({
          type: 'join',
          gameId,
          playerIndex: currentPlayerIndex
        }));
      }
    };

    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'state') {
          currentGameState = msg.state;
          renderGameState(currentGameState);
        } else if (msg.type === 'game_start' && msg.gameId) {
          onRoomGameStart(msg.gameId, 0);
        } else if (msg.type === 'error') {
          alert('操作無效：' + msg.message);
        }
      } catch (e) {
        console.error('WS parse error:', e);
      }
    };

    socket.onerror = (err) => {
      console.warn('WS error, using REST fallback', err);
    };
  } catch (e) {
    console.warn('WS init failed, using REST fallback', e);
  }
}

// P2P State for direct Internet Cross-Device Battle (Laptop <-> iPad)
let p2pPeer = null;
let p2pConnection = null;
let isP2PHost = false;
let p2pGame = null;
let p2pRoomCode = null;
let currentHostedRoomCode = null;
let roomWaitPollingTimer = null;
let p2pHeartbeatTimer = null;
let p2pActionRetryTimer = null;
let p2pReconnecting = false;
let p2pStateSeq = 0;
let lastReceivedStateSeq = 0;
let lastReconnectAt = 0;
let lastManualSyncAt = 0;
let p2pManualSyncTimer = null;
let p2pJoinRetryTimer = null;
const p2pChunkBuffers = new Map();
let p2pChunkSeq = 0;

// 純字串 6KB 分片傳輸：使用 PeerJS 'raw' 序列化繞過 BinaryPack 在 iPad Safari 超過 16KB 卡死的 Bug
function p2pSendSafe(conn, obj) {
  if (!conn) return false;
  if (!conn.open) {
    // 若剛建立尚未觸發 open，排隊等 open 後立刻補送，避免丟失開局封包
    if (!conn._p2pClosed) {
      if (!conn._p2pPendingQueue) conn._p2pPendingQueue = [];
      if (conn._p2pPendingQueue.length < 20) {
        conn._p2pPendingQueue.push(obj);
        if (!conn._p2pQueueBound) {
          conn._p2pQueueBound = true;
          conn.once('open', () => {
            const q = conn._p2pPendingQueue || [];
            conn._p2pPendingQueue = [];
            q.forEach(item => p2pSendSafe(conn, item));
          });
        }
        return true;
      }
    }
    return false;
  }
  try {
    // 向下相容：若對方仍是舊版快取（未使用 'raw' 序列化），直接傳送精簡物件
    if (conn.serialization && conn.serialization !== 'raw') {
      conn.send(obj);
      return true;
    }
    const str = JSON.stringify(obj);
    // 3000 字元即使全為中文 UTF-8（3 bytes/字）也僅 9KB，絕對低於 iPad Safari 16KB SCTP 上限
    const MAX_CHUNK = 3000;
    if (str.length <= MAX_CHUNK) {
      conn.send('J:' + str);
      return true;
    }
    const cid = `${Date.now()}_${++p2pChunkSeq}`;
    const total = Math.ceil(str.length / MAX_CHUNK);
    for (let i = 0; i < total; i++) {
      const part = str.slice(i * MAX_CHUNK, (i + 1) * MAX_CHUNK);
      conn.send(`C:${cid}:${i}:${total}:${part}`);
    }
    return true;
  } catch (e) {
    console.error('p2pSendSafe error:', e);
    return false;
  }
}

function p2pDecodeIncoming(raw) {
  try {
    if (typeof raw === 'string') {
      if (raw.startsWith('J:')) return JSON.parse(raw.slice(2));
      if (raw.startsWith('C:')) {
        const p1 = raw.indexOf(':', 2);
        const p2 = raw.indexOf(':', p1 + 1);
        const p3 = raw.indexOf(':', p2 + 1);
        if (p1 === -1 || p2 === -1 || p3 === -1) return null;
        const cid = raw.slice(2, p1);
        const idx = parseInt(raw.slice(p1 + 1, p2), 10);
        const total = parseInt(raw.slice(p2 + 1, p3), 10);
        const part = raw.slice(p3 + 1);
        let entry = p2pChunkBuffers.get(cid);
        if (!entry) {
          entry = { parts: new Array(total), received: 0, ts: Date.now() };
          p2pChunkBuffers.set(cid, entry);
        }
        if (entry.parts[idx] === undefined) {
          entry.parts[idx] = part;
          entry.received++;
        }
        if (entry.received >= total) {
          p2pChunkBuffers.delete(cid);
          return JSON.parse(entry.parts.join(''));
        }
        return null;
      }
      return JSON.parse(raw);
    }
    return raw;
  } catch (e) {
    console.error('p2pDecodeIncoming error:', e);
    return null;
  }
}

function resetP2PSession() {
  if (p2pHeartbeatTimer) { clearInterval(p2pHeartbeatTimer); p2pHeartbeatTimer = null; }
  if (p2pActionRetryTimer) { clearTimeout(p2pActionRetryTimer); p2pActionRetryTimer = null; }
  if (p2pManualSyncTimer) { clearTimeout(p2pManualSyncTimer); p2pManualSyncTimer = null; }
  if (p2pJoinRetryTimer) { clearInterval(p2pJoinRetryTimer); p2pJoinRetryTimer = null; }
  p2pChunkBuffers.clear();
  if (p2pConnection) { try { p2pConnection.close(); } catch (e) {} p2pConnection = null; }
  if (p2pPeer) { try { p2pPeer.destroy(); } catch (e) {} p2pPeer = null; }
  isP2PHost = false;
  p2pGame = null;
  p2pRoomCode = null;
  p2pReconnecting = false;
  p2pStateSeq = 0;
  lastReceivedStateSeq = 0;
  lastReconnectAt = 0;
  const bar = document.getElementById('p2p-sync-bar');
  if (bar) bar.style.display = 'none';
}

function updateP2PStatusUI(text, color = '#34d399') {
  const bar = document.getElementById('p2p-sync-bar');
  const dot = document.getElementById('p2p-status-dot');
  if (bar) bar.style.display = 'flex';
  if (dot) {
    dot.textContent = text;
    dot.style.color = color;
  }
}

function startP2PHeartbeat() {
  if (p2pHeartbeatTimer) clearInterval(p2pHeartbeatTimer);
  p2pHeartbeatTimer = setInterval(() => {
    if (!currentGameId || !currentGameId.startsWith('p2p_room_') || (currentGameState && currentGameState.status === 'finished')) {
      clearInterval(p2pHeartbeatTimer);
      p2pHeartbeatTimer = null;
      return;
    }
    if (p2pConnection && p2pConnection.open) {
      p2pSendSafe(p2pConnection, { type: 'ping', ts: Date.now() });
    } else if (!isP2PHost && p2pRoomCode && !p2pReconnecting) {
      attemptP2PReconnect();
    }
  }, 6000);
}

function attemptP2PReconnect() {
  if (isP2PHost || !p2pRoomCode || p2pReconnecting) return;
  const now = Date.now();
  if (now - lastReconnectAt < 4000) return; // 4 秒防抖，杜絕 iPad Safari 連線風暴當機
  lastReconnectAt = now;
  p2pReconnecting = true;
  updateP2PStatusUI('🟡 正在重新連線至房主...', '#fbbf24');

  // 最多 6 秒自動解鎖重連旗標，避免卡死
  const guardTimer = setTimeout(() => {
    if (p2pReconnecting) {
      p2pReconnecting = false;
      updateP2PStatusUI('🟡 重連逾時，請再點「同步盤面」', '#fbbf24');
    }
  }, 6000);

  try {
    if (p2pConnection) {
      try { p2pConnection.close(); } catch (e) {}
      p2pConnection = null;
    }
    const targetPeerId = `ptcg-room-${p2pRoomCode}`;
    const openConn = () => {
      try {
        clearTimeout(guardTimer);
        if (!p2pPeer || p2pPeer.destroyed) { p2pReconnecting = false; return; }
        // 使用 PeerJS 1.5.4 合法的 serialization: 'raw' 搭配自訂 6KB 純字串分片，徹底消除 iPad Safari BinaryPack 卡死
        const conn = p2pPeer.connect(targetPeerId, { reliable: true, serialization: 'raw' });
        attachGuestP2PConnHandlers(conn, true);
      } catch (e) {
        p2pReconnecting = false;
      }
    };

    // 僅在 Peer 不存在或已銷毀時才重建，避免在 iPad Safari 頻繁 destroy 導致卡死
    if (!p2pPeer || p2pPeer.destroyed) {
      p2pPeer = new Peer();
      p2pPeer.on('open', openConn);
      p2pPeer.on('error', () => {
        clearTimeout(guardTimer);
        p2pReconnecting = false;
        updateP2PStatusUI('🟡 連線中斷，請稍候再點「同步盤面」', '#fbbf24');
      });
    } else if (p2pPeer.disconnected) {
      p2pPeer.once('open', openConn);
      p2pPeer.reconnect();
    } else {
      openConn();
    }
  } catch (e) {
    clearTimeout(guardTimer);
    p2pReconnecting = false;
  }
}

function onRoomGameStart(gameId, playerIndex, initialState = null) {
  if (roomWaitPollingTimer) {
    clearInterval(roomWaitPollingTimer);
    roomWaitPollingTimer = null;
  }

  // Reset host waiting box
  const infoBox = document.getElementById('room-created-info');
  const btnCreate = document.getElementById('btn-do-create-room');
  if (infoBox) infoBox.style.display = 'none';
  if (btnCreate) {
    btnCreate.style.display = 'block';
    btnCreate.disabled = false;
    btnCreate.textContent = '⚡ 建立對戰房間並產生代號與 QR 碼';
  }

  currentGameId = gameId;
  currentPlayerIndex = playerIndex;
  currentGameState = initialState;

  switchView('view-battle');
  // 若已建立 P2P WebRTC 直連，跳過無效的 WebSocket 連線與 REST 輪詢，避免阻塞與延遲
  if (!(p2pConnection && p2pConnection.open)) {
    initGameWebSocket(currentGameId);
  } else {
    stopBattlePolling();
  }

  if (initialState) {
    renderGameState(initialState);
  } else {
    // Fetch initial state
    fetch(`/api/games/${gameId}`)
      .then(res => res.json())
      .then(d => {
        if (d.success) {
          currentGameState = d.state;
          renderGameState(d.state);
        }
      });
  }

  try { sfx.playFanfare(); } catch (e) {}
}

function attachGuestP2PConnHandlers(conn, isRejoin, rCode, dSlot, joinBtn) {
  p2pConnection = conn;
  isP2PHost = false;

  conn.on('open', () => {
    p2pReconnecting = false;
    if (p2pManualSyncTimer) { clearTimeout(p2pManualSyncTimer); p2pManualSyncTimer = null; }
    updateP2PStatusUI('🟢 P2P 連線穩定', '#34d399');
    startP2PHeartbeat();
    try {
      if (isRejoin) {
        p2pSendSafe(conn, { type: 'rejoin', gameId: currentGameId });
      } else {
        if (joinBtn) joinBtn.textContent = '已連上房主，載入盤面...';
        const myUser = JSON.parse(localStorage.getItem('ptcg_user') || '{}');
        const localDecks = window.getLocalDecks ? window.getLocalDecks() : [];
        const chosenDeck = localDecks.find(d => d.slot === dSlot) || null;
        const joinPayload = {
          type: 'guest_join',
          roomCode: rCode,
          deckSlot: dSlot,
          deckData: chosenDeck ? { id: chosenDeck.id, slot: chosenDeck.slot, name: chosenDeck.name, cardEntries: chosenDeck.cardEntries } : null,
          guestName: myUser.name || '挑戰者'
        };
        p2pSendSafe(conn, joinPayload);
        // 若 2 秒內未收到房主回傳 game_start，自動補送最多 3 次確保必進戰鬥畫面
        if (p2pJoinRetryTimer) clearInterval(p2pJoinRetryTimer);
        let retries = 0;
        p2pJoinRetryTimer = setInterval(() => {
          retries++;
          if (retries > 3 || !conn.open || (currentGameId && currentGameId.startsWith('p2p_room_'))) {
            clearInterval(p2pJoinRetryTimer);
            p2pJoinRetryTimer = null;
            return;
          }
          p2pSendSafe(conn, joinPayload);
        }, 2000);
      }
    } catch (e) {}
  });

  conn.on('close', () => {
    conn._p2pClosed = true;
    if (p2pConnection !== conn) return;
    p2pConnection = null;
    p2pReconnecting = false;
    if (currentGameId && currentGameId.startsWith('p2p_room_') && (!currentGameState || currentGameState.status !== 'finished')) {
      updateP2PStatusUI('🟡 連線暫時中斷，等待自動重連...', '#fbbf24');
    }
  });

  conn.on('error', () => {
    if (p2pConnection !== conn) return;
    p2pReconnecting = false;
    if (currentGameId && currentGameId.startsWith('p2p_room_')) {
      updateP2PStatusUI('🟡 連線異常，點「同步盤面」重連', '#fbbf24');
    }
  });

  conn.on('data', (raw) => {
    try {
      const data = p2pDecodeIncoming(raw);
      if (!data || typeof data !== 'object') return;
      if (data.type === 'ping') {
        p2pSendSafe(conn, { type: 'pong', ts: data.ts });
        return;
      }
      if (data.type === 'pong') {
        updateP2PStatusUI('🟢 P2P 連線穩定', '#34d399');
        return;
      }
      if (p2pActionRetryTimer) { clearTimeout(p2pActionRetryTimer); p2pActionRetryTimer = null; }
      if (p2pManualSyncTimer) { clearTimeout(p2pManualSyncTimer); p2pManualSyncTimer = null; }
      if (data.type === 'game_start') {
        if (p2pJoinRetryTimer) { clearInterval(p2pJoinRetryTimer); p2pJoinRetryTimer = null; }
        if (joinBtn) {
          joinBtn.disabled = false;
          joinBtn.textContent = '🚪 輸入代碼加入對戰';
        }
        lastReceivedStateSeq = data.stateSeq || 1;
        onRoomGameStart(data.gameId, 1, data.state);
      } else if (data.type === 'state') {
        if (data.gameId && currentGameId && data.gameId !== currentGameId) return;
        if (typeof data.forPlayerIndex === 'number' && data.forPlayerIndex !== currentPlayerIndex) return;
        if (typeof data.stateSeq === 'number' && data.stateSeq < lastReceivedStateSeq) return;
        if (typeof data.stateSeq === 'number') lastReceivedStateSeq = data.stateSeq;
        updateP2PStatusUI('🟢 P2P 連線穩定', '#34d399');
        currentGameState = data.state;
        renderGameState(data.state);
      } else if (data.type === 'error' && data.message) {
        alert('操作提示：' + data.message);
      }
    } catch (e) {
      console.error('Guest P2P data handler error:', e);
    }
  });
}

// iPad 喚醒／切回分頁或網路恢復時溫和觸發同步（受防抖保護）
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && currentGameId && currentGameId.startsWith('p2p_room_') && (!currentGameState || currentGameState.status !== 'finished')) {
    setTimeout(() => requestP2PManualSync(), 500);
  }
});
window.addEventListener('online', () => {
  if (currentGameId && currentGameId.startsWith('p2p_room_') && (!currentGameState || currentGameState.status !== 'finished')) {
    setTimeout(() => requestP2PManualSync(), 500);
  }
});

function requestP2PManualSync() {
  const now = Date.now();
  if (now - lastManualSyncAt < 1500) return; // 防止連點造成多次重建
  lastManualSyncAt = now;

  try {
    if (isP2PHost && p2pGame && p2pGame.id === currentGameId) {
      const hostState = p2pGame.getState(0);
      currentGameState = hostState;
      renderGameState(hostState);
      if (p2pConnection && p2pConnection.open) {
        p2pSendSafe(p2pConnection, {
          type: 'state',
          gameId: p2pGame.id,
          forPlayerIndex: 1,
          stateSeq: p2pStateSeq,
          state: stripStateForP2P(p2pGame.getState(1))
        });
        updateP2PStatusUI('🟢 已同步最新盤面給對手', '#34d399');
      } else {
        updateP2PStatusUI('🟡 等待對手自動重連...', '#fbbf24');
      }
    } else {
      if (p2pConnection && p2pConnection.open) {
        updateP2PStatusUI('🟡 正在向房主請求同步...', '#fbbf24');
        p2pSendSafe(p2pConnection, { type: 'sync_request', gameId: currentGameId });
        // 溫和逾時提示，不強制 destroy 活著的 Peer（避免 iPad Safari 當機）
        if (p2pManualSyncTimer) clearTimeout(p2pManualSyncTimer);
        p2pManualSyncTimer = setTimeout(() => {
          p2pManualSyncTimer = null;
          updateP2PStatusUI('🟡 等待房主回應（可於電腦端按「同步盤面」）', '#fbbf24');
        }, 3000);
      } else {
        p2pReconnecting = false;
        attemptP2PReconnect();
      }
    }
  } catch (err) {
    console.error('requestP2PManualSync error:', err);
    p2pReconnecting = false;
    updateP2PStatusUI('🟡 同步異常，請稍候再試', '#fbbf24');
  }
}

// 輕量化 P2P 同步狀態：移除冗長 Base64 圖片與無用欄位，將封包縮小 50~100 倍以達到 <50ms 瞬間反應
function stripCardForP2P(c) {
  if (!c || c.hidden) return c;
  const out = { ...c };
  if (typeof out.imageUrl === 'string' && out.imageUrl.length > 260) {
    delete out.imageUrl;
  }
  if (Array.isArray(out.attachedEnergy)) {
    out.attachedEnergy = out.attachedEnergy.map(e => ({
      instanceId: e.instanceId, id: e.id, name: e.name, supertype: e.supertype, subtypes: e.subtypes, energyType: e.energyType
    }));
  }
  if (out.attachedTool) {
    out.attachedTool = {
      instanceId: out.attachedTool.instanceId, id: out.attachedTool.id, name: out.attachedTool.name, supertype: out.attachedTool.supertype, subtypes: out.attachedTool.subtypes
    };
  }
  delete out.underlyingCards;
  return out;
}

function stripStateForP2P(state) {
  if (!state) return state;
  return {
    id: state.id,
    status: state.status,
    winner: state.winner,
    winReason: state.winReason,
    turnNumber: state.turnNumber,
    activePlayerIndex: state.activePlayerIndex,
    firstPlayerIndex: state.firstPlayerIndex,
    logs: (state.logs || []).slice(-20),
    players: (state.players || []).map(p => ({
      index: p.index,
      name: p.name,
      isAi: p.isAi,
      deckCount: p.deckCount,
      deckCards: (p.deckCards || []).map(c => ({
        instanceId: c.instanceId, id: c.id, name: c.name, supertype: c.supertype,
        subtypes: c.subtypes, hp: c.hp, types: c.types, energyType: c.energyType,
        evolvesFrom: c.evolvesFrom, isEx: c.isEx
      })),
      prizeCount: p.prizeCount,
      discardCount: p.discardCount,
      discard: (p.discard || []).map(c => ({
        instanceId: c.instanceId, id: c.id, name: c.name, supertype: c.supertype,
        subtypes: c.subtypes, energyType: c.energyType
      })),
      active: p.active ? stripCardForP2P(p.active) : null,
      bench: (p.bench || []).map(b => stripCardForP2P(b)),
      hand: (p.hand || []).map(h => stripCardForP2P(h)),
      handCount: p.handCount,
      koDuringLastOpponentTurn: Boolean(p.koDuringLastOpponentTurn),
      turnFlags: p.turnFlags
    }))
  };
}

function executeP2PAction(g, pIdx, actionType, payload) {
  try {
    let res = { success: false, message: '未知操作' };
    if (actionType === 'bench') res = g.playBasic(pIdx, payload.cardInstanceId);
    else if (actionType === 'attach_energy') res = g.attachEnergy(pIdx, payload.cardInstanceId, payload.targetSlot);
    else if (actionType === 'attach_tool') res = g.attachTool(pIdx, payload.cardInstanceId, payload.targetSlot);
    else if (actionType === 'evolve') res = g.evolve(pIdx, payload.cardInstanceId, payload.targetSlot);
    else if (actionType === 'play_item') res = g.playItem(pIdx, payload.cardInstanceId, payload.params || payload);
    else if (actionType === 'play_supporter') res = g.playSupporter(pIdx, payload.cardInstanceId, payload.params || payload);
    else if (actionType === 'use_ability') res = g.useAbility(pIdx, payload.params || payload);
    else if (actionType === 'retreat') res = g.retreat(pIdx, payload.benchIndex);
    else if (actionType === 'attack') res = g.attack(pIdx, payload.attackIndex || 0, payload.params || payload);
    else if (actionType === 'end_turn') { g.nextTurn(); res = { success: true }; }
    return res;
  } catch (err) {
    console.error('executeP2PAction error:', err);
    return { success: false, message: '執行操作時發生例外：' + (err.message || err) };
  }
}

let isAttackActionInFlight = false;
let isRetreatSelectionMode = false;

// Send Action to Engine (P2P WebRTC, WS, or REST)
async function sendGameAction(actionType, payload = {}) {
  if (actionType === 'attack') {
    if (isAttackActionInFlight) return;
    if (currentGameState && (currentGameState.status === 'finished' || currentGameState.activePlayerIndex !== currentPlayerIndex)) {
      return;
    }
    const curP = currentGameState && currentGameState.players && currentGameState.players[currentPlayerIndex];
    if (curP && curP.turnFlags && curP.turnFlags.attacked) {
      alert('每回合只能使出 1 次招式，使出招式後回合即結束！');
      return;
    }
    isAttackActionInFlight = true;
  }

  try {
    // 1. P2P WebRTC Mode (Cross-Device Internet play)
    if (currentGameId && currentGameId.startsWith('p2p_room_')) {
      if (isP2PHost && p2pGame) {
        const actionRes = executeP2PAction(p2pGame, 0, actionType, payload);
        if (actionRes && !actionRes.success) {
          alert('操作提示：' + actionRes.message);
          return;
        }
        p2pStateSeq++;
        const hostState = p2pGame.getState(0);
        if (p2pConnection && p2pConnection.open) {
          const guestState = stripStateForP2P(p2pGame.getState(1));
          p2pSendSafe(p2pConnection, {
            type: 'state',
            gameId: p2pGame.id,
            forPlayerIndex: 1,
            stateSeq: p2pStateSeq,
            state: guestState
          });
        }
        currentGameState = hostState;
        requestAnimationFrame(() => renderGameState(hostState));
      } else {
        if (p2pConnection && p2pConnection.open) {
          p2pSendSafe(p2pConnection, {
            type: 'action',
            actionType,
            payload
          });
          // 若 2.5 秒內未收到房主回傳最新盤面，自動補送 sync_request 防止卡在「思考中」
          if (p2pActionRetryTimer) clearTimeout(p2pActionRetryTimer);
          p2pActionRetryTimer = setTimeout(() => {
            if (p2pConnection && p2pConnection.open) {
              p2pSendSafe(p2pConnection, { type: 'sync_request', gameId: currentGameId });
            } else {
              attemptP2PReconnect();
            }
          }, 2500);
        } else {
          attemptP2PReconnect();
          alert('連線正在自動重連中，請稍候 1 秒再操作或點擊「🔄 同步盤面」！');
        }
      }
      return;
    }

    // 2. WebSocket Mode
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({
        type: actionType,
        gameId: currentGameId,
        playerIndex: currentPlayerIndex,
        payload
      }));
      return;
    }

    // 3. Fallback to REST
    const res = await fetch(`/api/games/${currentGameId}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: actionType,
        playerIndex: currentPlayerIndex,
        ...payload,
        params: payload
      })
    });
    const data = await res.json();
    if (data.success && data.state) {
      currentGameState = data.state;
      renderGameState(currentGameState);
    } else if (!data.success) {
      alert('操作提示：' + data.message);
    }
  } catch (err) {
    console.error('sendGameAction REST fallback error:', err);
  } finally {
    if (actionType === 'attack') {
      isAttackActionInFlight = false;
    }
  }
}

let battlePollingTimer = null;

function startBattlePolling() {
  if (battlePollingTimer) clearInterval(battlePollingTimer);
  // P2P WebRTC 模式直接由點對點推送狀態，不需要每秒無效輪詢
  if (p2pConnection && p2pConnection.open) return;
  battlePollingTimer = setInterval(async () => {
    if (!currentGameId || !currentGameState || currentGameState.status === 'finished' || (p2pConnection && p2pConnection.open)) {
      stopBattlePolling();
      return;
    }
    // 非 P2P 模式下，每 300ms 檢查一次狀態以縮短等待反應時間
    if (currentGameState.activePlayerIndex !== currentPlayerIndex) {
      try {
        const res = await fetch(`/api/games/${currentGameId}`);
        const data = await res.json();
        if (data && data.success && data.state) {
          renderGameState(data.state);
        }
      } catch (e) {}
    }
  }, 300);
}

function stopBattlePolling() {
  if (battlePollingTimer) {
    clearInterval(battlePollingTimer);
    battlePollingTimer = null;
  }
}

// Render complete battle field matching photo S__12115980.jpg
function renderGameState(state) {
  if (!state) return;
  currentGameState = state;

  const player = state.players[currentPlayerIndex];
  const opponent = state.players[1 - currentPlayerIndex];
  const isMyTurn = state.activePlayerIndex === currentPlayerIndex;

  // Turn Header & Status
  const turnLabel = document.getElementById('battle-turn-label');
  const activeLabel = document.getElementById('battle-current-player-label');
  const endTurnBtn = document.getElementById('btn-action-end-turn');
  const attackBtn = document.getElementById('btn-action-attack');

  if (turnLabel) turnLabel.textContent = `第 ${state.turnNumber} 回合`;
  if (activeLabel) {
    const activePlayerName = state.players[state.activePlayerIndex].name;
    activeLabel.textContent = `輪到：${activePlayerName} ${isMyTurn ? '（您的回合）' : '（思考中...）'}`;
    activeLabel.style.color = isMyTurn ? '#34d399' : '#f59e0b';
  }

  const retreatBtn = document.getElementById('btn-action-retreat');
  const isFinished = state.status === 'finished';
  const hasAttacked = !!(player.turnFlags && player.turnFlags.attacked);
  const activeStatus = (player.active && Array.isArray(player.active.statusConditions)) ? player.active.statusConditions : [];
  const isImmobilized = activeStatus.includes('paralyzed') || activeStatus.includes('asleep');
  isRetreatSelectionMode = false;

  if (activeLabel && isMyTurn && activeStatus.length > 0) {
    const statusLabels = {
      poisoned: '☠️ 中毒',
      burned: '🔥 灼傷',
      paralyzed: '⚡ 麻痺',
      asleep: '💤 睡眠',
      confused: '💫 混亂'
    };
    const statusText = activeStatus.map(s => statusLabels[s] || s).join('、');
    activeLabel.textContent += ` 【戰鬥場異常：${statusText}】`;
  }

  if (endTurnBtn) {
    endTurnBtn.disabled = !isMyTurn || isFinished;
    endTurnBtn.style.opacity = (isMyTurn && !isFinished) ? '1' : '0.5';
  }
  if (attackBtn) {
    const canAttack = isMyTurn && !isFinished && state.turnNumber > 1 && !hasAttacked && !!player.active && !isImmobilized;
    attackBtn.disabled = !canAttack;
    attackBtn.style.opacity = canAttack ? '1' : '0.5';
  }
  if (retreatBtn) {
    const canRetreat = isMyTurn && !isFinished && !hasAttacked && player.bench && player.bench.length > 0 && !(player.turnFlags && (player.turnFlags.retreated || player.turnFlags.retreatedThisTurn)) && !isImmobilized;
    retreatBtn.disabled = !canRetreat;
    retreatBtn.style.opacity = canRetreat ? '1' : '0.5';
    retreatBtn.textContent = '🏃 撤退寶可夢';
    retreatBtn.classList.remove('btn-danger');
    retreatBtn.classList.add('btn-secondary');
  }

  // 1. OPPONENT FIELD (TOP)
  // Top-Left: 棄牌區
  const oppDiscardContent = document.getElementById('opp-discard-content');
  if (oppDiscardContent) {
    const oppLastDiscard = opponent.discard && opponent.discard.length > 0 ? opponent.discard[opponent.discard.length - 1] : null;
    oppDiscardContent.innerHTML = oppLastDiscard ? renderCardHtml(oppLastDiscard) : '';
  }

  // Mid-Left: 牌庫
  const oppDeckCount = document.getElementById('opp-deck-count');
  if (oppDeckCount) oppDeckCount.textContent = opponent.deckCount;

  // Top-Center: 備戰區 (5 Bench Slots)
  const oppBenchRow = document.getElementById('opp-bench-row');
  if (oppBenchRow) {
    const slots = oppBenchRow.querySelectorAll('.bench-card-slot');
    slots.forEach((slotEl, idx) => {
      const bPokemon = opponent.bench[idx];
      slotEl.innerHTML = bPokemon ? renderCardHtml(bPokemon) : `<span class="mat-slot-label">備戰區</span>`;
      if (bPokemon) {
        slotEl.onclick = () => inspectCard(bPokemon, 'opp_bench', idx);
      } else {
        slotEl.onclick = null;
      }
    });
  }

  // Center-Top: 戰鬥場 (Active)
  const oppActiveZone = document.getElementById('opp-active-zone');
  if (oppActiveZone) {
    oppActiveZone.innerHTML = opponent.active ? renderCardHtml(opponent.active) : `<span class="mat-slot-label">戰鬥場</span>`;
    if (opponent.active) {
      oppActiveZone.onclick = () => inspectCard(opponent.active, 'opp_active');
    }
  }

  // Top-Right: 獎賞卡 (6 Prize Cards)
  const oppPrizeZone = document.getElementById('opp-prize-zone');
  if (oppPrizeZone) {
    let prizeHtml = `<span class="mat-slot-label" style="top: -20px; font-size: 0.75rem;">獎賞卡 (${opponent.prizeCount}/6)</span>`;
    for (let i = 0; i < opponent.prizeCount; i++) {
      prizeHtml += `<div class="ptcg-card ptcg-card-back prize-card"></div>`;
    }
    oppPrizeZone.innerHTML = prizeHtml;
  }

  // 2. PLAYER FIELD (BOTTOM)
  // Bottom-Left: 獎賞卡 (6 Prize Cards)
  const playerPrizeZone = document.getElementById('player-prize-zone');
  if (playerPrizeZone) {
    let prizeHtml = `<span class="mat-slot-label" style="top: -20px; font-size: 0.75rem;">獎賞卡 (${player.prizeCount}/6)</span>`;
    for (let i = 0; i < player.prizeCount; i++) {
      prizeHtml += `<div class="ptcg-card ptcg-card-back prize-card"></div>`;
    }
    playerPrizeZone.innerHTML = prizeHtml;
  }

  // Center-Front: 戰鬥場 (Active)
  const playerActiveZone = document.getElementById('player-active-zone');
  if (playerActiveZone) {
    playerActiveZone.innerHTML = player.active ? renderCardHtml(player.active) : `<span class="mat-slot-label">戰鬥場</span>`;
    if (player.active) {
      playerActiveZone.onclick = () => inspectCard(player.active, 'self_active');
    }
  }

  // Center-Back: 備戰區 (5 Bench Slots)
  const playerBenchRow = document.getElementById('player-bench-row');
  if (playerBenchRow) {
    const slots = playerBenchRow.querySelectorAll('.bench-card-slot');
    slots.forEach((slotEl, idx) => {
      const bPokemon = player.bench[idx];
      slotEl.classList.remove('retreat-target-highlight');
      slotEl.innerHTML = bPokemon ? renderCardHtml(bPokemon) : `<span class="mat-slot-label">備戰區</span>`;
      if (bPokemon) {
        slotEl.onclick = () => {
          if (isRetreatSelectionMode) {
            confirmDirectRetreat(idx);
          } else {
            inspectCard(bPokemon, 'self_bench', idx);
          }
        };
      } else {
        slotEl.onclick = null;
      }
    });
  }

  // Mid-Right: 牌庫
  const playerDeckCount = document.getElementById('player-deck-count');
  if (playerDeckCount) playerDeckCount.textContent = player.deckCount;

  // Bottom-Right: 棄牌區
  const playerDiscardContent = document.getElementById('player-discard-content');
  if (playerDiscardContent) {
    const playerLastDiscard = player.discard && player.discard.length > 0 ? player.discard[player.discard.length - 1] : null;
    playerDiscardContent.innerHTML = playerLastDiscard ? renderCardHtml(playerLastDiscard) : '';
  }

  // 3. DOCKED HAND BAR
  const handContainer = document.getElementById('player-hand-container');
  if (handContainer) {
    handContainer.innerHTML = '';
    (player.hand || []).forEach(card => {
      const cardWrapper = document.createElement('div');
      cardWrapper.className = 'hand-card-item';
      cardWrapper.innerHTML = renderCardHtml(card);
      cardWrapper.onclick = () => inspectCard(card, 'hand');
      handContainer.appendChild(cardWrapper);
    });
  }

  // 4. COMBAT LOGS
  const logBox = document.getElementById('combat-log-box');
  const logCount = document.getElementById('log-count');
  if (logBox && state.logs) {
    if (logCount) logCount.textContent = `${state.logs.length} 條記錄`;
    logBox.innerHTML = '';
    state.logs.forEach(log => {
      const logDiv = document.createElement('div');
      let typeClass = '';
      if (log.message.includes('回合') || log.message.includes('=====') || log.message.includes('先攻')) {
        typeClass = 'turn-header';
      } else if (log.message.includes('攻擊') || log.message.includes('傷害') || log.message.includes('⚔️')) {
        typeClass = 'attack';
      } else if (log.message.includes('昏厥') || log.message.includes('獎賞卡') || log.message.includes('🏆') || log.message.includes('勝利')) {
        typeClass = 'ko';
      }
      logDiv.className = `log-entry ${typeClass}`;
      logDiv.textContent = log.message;
      logBox.appendChild(logDiv);
    });
    logBox.scrollTop = logBox.scrollHeight;
  }

  // 5. GAME OVER CHECK
  if (state.status === 'finished') {
    showGameOverModal(state);
  }
}

// Card Action Modal Popup
function inspectCard(card, location, slotIndex = null) {
  if (!card) return;
  selectedHandCard = { card, location, slotIndex };

  const modal = document.getElementById('card-action-popup');
  const content = document.getElementById('card-action-content');
  if (!modal || !content) return;

  const player = currentGameState.players[currentPlayerIndex];
  const isMyTurn = currentGameState.activePlayerIndex === currentPlayerIndex;

  let actionsHtml = '';

  if (location === 'hand' && isMyTurn) {
    // 1. Play Basic Pokemon to Bench
    if (card.supertype === 'pokemon' && card.subtypes && card.subtypes.includes('Basic')) {
      if (player.bench.length < 5) {
        actionsHtml += `<button class="btn btn-primary" onclick="doPlayBasicToBench('${card.instanceId}')">🐾 放置到備戰區（目前 ${player.bench.length}/5）</button>`;
      }
    }

    // 2. Evolve Pokemon (Active or Bench)
    if (card.supertype === 'pokemon' && (card.subtypes.includes('Stage 1') || card.subtypes.includes('Stage 2'))) {
      if (currentGameState.turnNumber > 2) {
        if (player.active && player.active.name === card.evolvesFrom && player.active.turnPlayed < currentGameState.turnNumber) {
          actionsHtml += `<button class="btn btn-accent" onclick="doEvolvePokemon('${card.instanceId}', 'active')">✨ 進化戰鬥場的「${player.active.name}」</button>`;
        }
        player.bench.forEach((b, bIdx) => {
          if (b.name === card.evolvesFrom && b.turnPlayed < currentGameState.turnNumber) {
            actionsHtml += `<button class="btn btn-accent" onclick="doEvolvePokemon('${card.instanceId}', ${bIdx})">✨ 進化備戰區的「${b.name}」</button>`;
          }
        });
      }
    }

    // 3. Attach Energy (Max 1 per turn)
    if (card.supertype === 'energy' && !player.turnFlags.energyAttached) {
      if (player.active) {
        actionsHtml += `<button class="btn btn-success" onclick="doAttachEnergy('${card.instanceId}', 'active')">⚡ 附加至戰鬥場「${player.active.name}」</button>`;
      }
      player.bench.forEach((b, bIdx) => {
        actionsHtml += `<button class="btn btn-success" onclick="doAttachEnergy('${card.instanceId}', ${bIdx})">⚡ 附加至備戰區「${b.name}」</button>`;
      });
    }

    // 3b. 花舞鳥ex 特性【激動渦輪】：若場上有花舞鳥ex與火屬性超級進化寶可夢ex，手牌基本火能量可直接附於備戰區火寶可夢（不限次數）
    const isBasicFireCard = card.supertype === 'energy' && !(card.subtypes && card.subtypes.includes('Special')) && (card.energyType === 'Fire' || (card.name && card.name.includes('火')));
    if (isBasicFireCard && canUseExcitedTurbo(player)) {
      const fireBench = (player.bench || []).map((b, idx) => ({ b, idx })).filter(x => x.b && Array.isArray(x.b.types) && x.b.types.includes('Fire'));
      fireBench.forEach(({ b, idx }) => {
        actionsHtml += `<button class="btn btn-warning" onclick="doUseExcitedTurbo('${card.instanceId}', ${idx})" style="font-weight: 800; background: linear-gradient(135deg, #f97316, #dc2626); color: #fff;">🔥【激動渦輪】附於備戰區火寶可夢「${b.name}」（不限次數）</button>`;
      });
    }

    // 4. Attach Tool
    const isToolCard = (card.supertype === 'trainer' && card.subtypes && card.subtypes.includes('Tool')) ||
                       card.supertype === 'tool' ||
                       (card.subtypes && card.subtypes.includes('Tool')) ||
                       (card.name && (card.name.includes('護符') || card.name.includes('鈴鐺響') || card.name.includes('演進') || card.name.includes('氣球') || card.name.includes('斗篷')));
    if (isToolCard) {
      if (player.active && !player.active.attachedTool) {
        actionsHtml += `<button class="btn btn-secondary" onclick="doAttachTool('${card.instanceId}', 'active')">🛡️ 貼在戰鬥場「${player.active.name}」</button>`;
      }
      player.bench.forEach((b, bIdx) => {
        if (!b.attachedTool) {
          actionsHtml += `<button class="btn btn-secondary" onclick="doAttachTool('${card.instanceId}', ${bIdx})">🛡️ 貼在備戰區「${b.name}」</button>`;
        }
      });
    }

    // 5. Play Item Card
    if (card.supertype === 'trainer' && card.subtypes && card.subtypes.includes('Item')) {
      if (card.name.includes('高級球') || card.id === 'ultra_ball') {
        const discardableHand = (player.hand || []).filter(c => c.instanceId !== card.instanceId);
        if (discardableHand.length < 2) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🟡 高級球（其他手牌僅剩 ${discardableHand.length} 張，不足 2 張無法丟棄）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-warning" onclick="openUltraBallModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #f59e0b, #d97706); color: #fff; box-shadow: 0 0 12px rgba(245, 158, 11, 0.4);">🟡 使用高級球（丟 2 張手牌，從牌庫選 1 隻寶可夢）</button>`;
        }
      } else if (card.name.includes('大地之器') || card.id === 'earthen_vessel' || card.effect === 'earthen_vessel_search_energy') {
        const discardableHand = (player.hand || []).filter(c => c.instanceId !== card.instanceId);
        if (discardableHand.length < 1) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🏺 大地之器（沒有其他手牌可丟棄，無法使用）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-warning" onclick="openEarthenVesselModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #d97706, #b45309); color: #fff; box-shadow: 0 0 12px rgba(217, 119, 6, 0.4);">🏺 使用大地之器（丟 1 張手牌，從牌庫選最多 2 張基本能量）</button>`;
        }
      } else if (card.name.includes('巢穴球') || card.id === 'nest_ball') {
        if (player.bench.length >= 5) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">⚾ 巢穴球（備戰區已滿 5 隻）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-primary" onclick="openNestBallModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #10b981, #059669); color: #fff;">⚾ 使用巢穴球（從牌庫選 1 隻基礎寶可夢放置備戰區）</button>`;
        }
      } else if (card.id === 'poke_pad' || card.name.includes('寶可平板') || card.name.includes('寶可夢平板')) {
        actionsHtml += `<button class="btn btn-primary" onclick="openPokePadModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #0ea5e9, #0284c7); color: #fff; box-shadow: 0 0 12px rgba(14, 165, 233, 0.4);">📱 使用寶可平板（從牌庫選 1 張無規則寶可夢加入手牌）</button>`;
      } else if (card.id === 'rare_candy' || card.effect === 'rare_candy_evolve' || card.name.includes('神奇糖果')) {
        if (currentGameState.turnNumber <= 2) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🍬 神奇糖果（自己的最初回合不可使用）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-primary" onclick="openRareCandyModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #3b82f6, #6366f1); color: #fff; box-shadow: 0 0 12px rgba(99, 102, 241, 0.45);">🍬 使用神奇糖果（跳過 1 階直接進化為 2 階寶可夢）</button>`;
        }
      } else if (card.id === 'switch_card' || card.effect === 'switch_active_bench' || card.name.includes('交替') || card.name.includes('寶可夢交換')) {
        if (!player.bench || player.bench.length === 0) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🔄 寶可夢交替（備戰區無寶可夢可互換）</button>`;
        } else {
          player.bench.forEach((b, bIdx) => {
            actionsHtml += `<button class="btn btn-primary" onclick="doPlaySwitchCard('${card.instanceId}', ${bIdx})" style="font-weight: 800; background: linear-gradient(135deg, #14b8a6, #0d9488); color: #fff;">🔄 與備戰區「${b.name}」互換（免能量・不限次數）</button>`;
          });
        }
      } else if (card.id === 'miracle_patch' || card.name.includes('奇跡修正檔') || card.name.includes('奇蹟修正檔')) {
        const hasPsychicInDiscard = (player.discard || []).some(c =>
          c && c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special')) &&
          (c.energyType === 'Psychic' || (c.name && c.name.includes('超')))
        );
        const psychicBench = (player.bench || [])
          .map((b, idx) => ({ b, idx }))
          .filter(x => x.b && Array.isArray(x.b.types) && x.b.types.includes('Psychic'));
        if (!hasPsychicInDiscard) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🔮 奇跡修正檔（棄牌區沒有「基本超能量」）</button>`;
        } else if (psychicBench.length === 0) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🔮 奇跡修正檔（備戰區沒有【超】屬性寶可夢）</button>`;
        } else {
          psychicBench.forEach(({ b, idx }) => {
            actionsHtml += `<button class="btn btn-primary" onclick="doPlayMiraclePatch('${card.instanceId}', ${idx})" style="font-weight: 800; background: linear-gradient(135deg, #a855f7, #7e22ce); color: #fff;">🔮 從棄牌區附「基本超能量」至備戰區「${b.name}」</button>`;
          });
        }
      } else if (card.id === 'buddy_buddy_poffin' || card.name.includes('好友寶芬') || card.name.includes('好朋友寶芬')) {
        if (player.bench && player.bench.length >= 5) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🍞 好友寶芬（備戰區已滿 5 隻）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-primary" onclick="openPoffinModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #f59e0b, #ea580c); color: #fff;">🍞 使用好友寶芬（從牌庫選最多 2 張 HP≤70 基礎寶可夢放備戰區）</button>`;
        }
      } else if (card.id === 'night_stretcher' || card.name.includes('夜間擔架')) {
        const hasRecoverable = (player.discard || []).some(c =>
          c && (c.supertype === 'pokemon' || (c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special'))))
        );
        if (!hasRecoverable) {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">🛏️ 夜間擔架（棄牌區沒有寶可夢或基本能量）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-primary" onclick="openNightStretcherModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #06b6d4, #0284c7); color: #fff;">🛏️ 使用夜間擔架（從棄牌區選 1 張寶可夢或基本能量加入手牌）</button>`;
        }
      } else if (card.id === 'unfair_stamp_red' || card.id === 'red_card' || (card.name && card.name.includes('紅牌'))) {
        const oppPrizes = (currentGameState.players[1 - currentPlayerIndex] && typeof currentGameState.players[1 - currentPlayerIndex].prizeCount === 'number')
          ? currentGameState.players[1 - currentPlayerIndex].prizeCount
          : 6;
        if (oppPrizes <= 3) {
          actionsHtml += `<button class="btn btn-warning" onclick="doPlayItem('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #ef4444, #b91c1c); color: #fff; box-shadow: 0 0 12px rgba(239, 68, 68, 0.5);">🟥 使用${card.name}（對手手牌洗回牌庫下方並改抽 3 張）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.65; cursor: not-allowed;">🟥 ${card.name}（對手剩餘獎賞卡需 ≤ 3 張，目前對手剩餘 ${oppPrizes} 張）</button>`;
        }
      } else {
        actionsHtml += `<button class="btn btn-primary" onclick="doPlayItem('${card.instanceId}')">🎒 使用此物品卡</button>`;
      }
    }

    // 6. Play Supporter Card (Max 1 per turn, not Turn 1)
    if (card.supertype === 'trainer' && card.subtypes && card.subtypes.includes('Supporter')) {
      if (!player.turnFlags.supporterPlayed && currentGameState.turnNumber > 1) {
        const isBossOrders = card.id === 'boss_orders' || card.effect === 'boss_orders_switch' || (card.name && card.name.includes('老大'));
        if (isBossOrders) {
          const opponent = currentGameState.players[1 - currentPlayerIndex];
          if (!opponent.bench || opponent.bench.length === 0) {
            actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.6; cursor: not-allowed;">📢 老大的指令（對手備戰區無寶可夢可調換）</button>`;
          } else {
            opponent.bench.forEach((b, bIdx) => {
              actionsHtml += `<button class="btn btn-primary" onclick="doPlayBossOrders('${card.instanceId}', ${bIdx})">📢 強制將對手備戰區「${b.name}」換上戰鬥場</button>`;
            });
          }
        } else if (card.id === 'firebreather' || (card.name && card.name.includes('吹火人'))) {
          actionsHtml += `<button class="btn btn-warning" onclick="openFirebreatherModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #ef4444, #dc2626); color: #fff; box-shadow: 0 0 12px rgba(239, 68, 68, 0.4);">🔥 使用吹火人（從牌庫選最多 7 張基本火能量）</button>`;
        } else if (card.id === 'dawn_supporter' || (card.name && card.name.includes('小光'))) {
          actionsHtml += `<button class="btn btn-warning" onclick="openDawnModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #ec4899, #db2777); color: #fff; box-shadow: 0 0 12px rgba(236, 72, 153, 0.4);">🌟 使用小光（從牌庫選基礎、1階、2階寶可夢各 1 張）</button>`;
        } else if (card.id === 'hilda_supporter' || (card.name && card.name.includes('鬥子'))) {
          actionsHtml += `<button class="btn btn-warning" onclick="openHildaModal('${card.instanceId}')" style="font-weight: 800; background: linear-gradient(135deg, #8b5cf6, #6d28d9); color: #fff; box-shadow: 0 0 12px rgba(139, 92, 246, 0.4);">🧢 使用鬥子（從牌庫選進化寶可夢與能量卡各 1 張）</button>`;
        } else {
          actionsHtml += `<button class="btn btn-primary" onclick="doPlaySupporter('${card.instanceId}')">👤 使用此支援者卡</button>`;
        }
      } else if (currentGameState.turnNumber === 1) {
        actionsHtml += `<div class="form-hint" style="color: #f87171;">⚠️ 先攻第一回合不可使用支援者卡</div>`;
      }
    }
  } else if (location === 'self_active' && isMyTurn && currentGameState.status !== 'finished') {
    // Active actions: Attacks & Retreat
    const selfStatus = Array.isArray(card.statusConditions) ? card.statusConditions : [];
    const selfImmobilized = selfStatus.includes('paralyzed') || selfStatus.includes('asleep');
    if (selfImmobilized) {
      const reason = selfStatus.includes('paralyzed') ? '⚡麻痺' : '💤睡眠';
      actionsHtml += `<div class="form-hint" style="color: #fbbf24; font-weight: bold;">⚠️ 處於${reason}狀態，本回合無法攻擊或撤退！</div>`;
    }
    if (currentGameState.turnNumber > 1 && !(player.turnFlags && player.turnFlags.attacked) && !selfImmobilized) {
      actionsHtml += `<button class="btn btn-accent" onclick="openAttackChoiceModal()">⚔️ 選擇招式進行攻擊</button>`;
    }
    if (!player.turnFlags.retreated && !(player.turnFlags && player.turnFlags.attacked) && player.bench.length > 0 && !selfImmobilized) {
      actionsHtml += `<button class="btn btn-secondary" onclick="openRetreatChoiceModal()">🏃 撤退至備戰區</button>`;
    }
  }

  // 場上（戰鬥場或備戰區）點擊花舞鳥ex / 吉雉雞ex：顯示特性發動按鈕
  if ((location === 'self_active' || location === 'self_bench') && isMyTurn && currentGameState.status !== 'finished') {
    const isOricorio = card.id === 'oricorio_ex' || (card.name && card.name.includes('花舞鳥ex')) || (card.ability && card.ability.name === '激動渦輪');
    if (isOricorio) {
      if (canUseExcitedTurbo(player)) {
        actionsHtml += `<button class="btn btn-warning" onclick="openExcitedTurboModal()" style="font-weight: 800; background: linear-gradient(135deg, #f97316, #dc2626); color: #fff; box-shadow: 0 0 12px rgba(249, 115, 22, 0.5);">🔥 發動特性【激動渦輪】（從手牌貼基本火能量至備戰區火寶可夢・不限次數）</button>`;
      } else {
        actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.65; cursor: not-allowed;">🔥 特性【激動渦輪】（場上需有火屬性「超級進化寶可夢ex」才可發動）</button>`;
      }
    }

    const isFezandipiti = card.id === 'fezandipiti_ex' || (card.name && card.name.includes('吉雉雞ex')) || (card.ability && (card.ability.name === '扭轉乾坤' || card.ability.name === '逆轉情勢'));
    if (isFezandipiti) {
      const usedThisTurn = Boolean(player.turnFlags && player.turnFlags.flipTheScriptUsed);
      const koTriggered = Boolean(player.koDuringLastOpponentTurn);
      if (koTriggered && !usedThisTurn) {
        actionsHtml += `<button class="btn btn-warning" onclick="doUseFlipTheScript()" style="font-weight: 800; background: linear-gradient(135deg, #a855f7, #6d28d9); color: #fff; box-shadow: 0 0 14px rgba(168, 85, 247, 0.6);">🔄 發動特性【扭轉乾坤】（從自己的牌庫抽出 3 張卡・每回合限 1 次）</button>`;
      } else if (usedThisTurn) {
        actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.65; cursor: not-allowed;">🔄 特性【扭轉乾坤】（本回合已經使用過，無法再次使用）</button>`;
      } else {
        actionsHtml += `<button class="btn btn-secondary" disabled style="opacity: 0.65; cursor: not-allowed;">🔄 特性【扭轉乾坤】（上個對手的回合需有自己的寶可夢【昏厥】才可使用）</button>`;
      }
    }
  }

  // Card stats formatting
  let attacksListHtml = '';
  if (card.attacks && card.attacks.length > 0) {
    attacksListHtml = `
      <div style="background: #0f172a; padding: 10px; border-radius: 8px;">
        <strong style="color: #38bdf8; font-size: 0.9rem;">招式技能：</strong>
        ${card.attacks.map(at => `
          <div style="margin-top: 6px; border-top: 1px dashed #334155; padding-top: 4px;">
            <div style="display: flex; justify-content: space-between;">
              <strong>${at.name} [${(at.cost || []).join('、')}]</strong>
              <span style="color: #ef4444; font-weight: bold;">${at.damage || 0} 點</span>
            </div>
            ${at.text ? `<div style="font-size: 0.75rem; color: #94a3b8; margin-top: 2px;">${at.text}</div>` : ''}
          </div>
        `).join('')}
      </div>
    `;
  }

  let abilityHtml = '';
  if (card.ability) {
    abilityHtml = `
      <div style="background: rgba(234, 179, 8, 0.1); border: 1px solid rgba(234, 179, 8, 0.3); padding: 8px; border-radius: 8px; font-size: 0.8rem;">
        <strong style="color: #eab308;">【特性：${card.ability.name}】</strong>
        <p style="color: #cbd5e1; margin-top: 2px;">${card.ability.text}</p>
      </div>
    `;
  }

  const cardImgUrl = (window.getCardImageUrl ? window.getCardImageUrl(card.name, card) : null);
  const cardPhotoHtml = `
    <div style="width: 140px; flex-shrink: 0; display: flex; flex-direction: column; gap: 6px;">
      <div style="width: 140px; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 14px rgba(0,0,0,0.6); border: 2px solid #475569;">
        ${cardImgUrl ? `<img src="${cardImgUrl}" alt="${card.name}" style="width: 100%; height: auto; display: block;" onerror="this.parentElement.style.display='none';" />` : `<div style="height: 196px; display: flex; align-items: center; justify-content: center; font-size: 3rem; background: #0f172a;">${window.getCardArtEmoji ? window.getCardArtEmoji(card) : '🎴'}</div>`}
      </div>
      <button type="button" class="btn btn-secondary btn-sm" onclick="openCardPhotoModalForCard('${card.name}')" style="font-size: 0.75rem; padding: 4px 6px; width: 100%;">📷 更換照片</button>
    </div>
  `;

  const guide = (window.getCardUsageGuide ? window.getCardUsageGuide(card) : null);
  const guideHtml = guide ? `
    <div class="card-usage-guide-box">
      <div class="guide-badge-row">
        <span class="guide-badge ${guide.categoryClass || 'guide-badge-item'}">${guide.categoryBadge}</span>
        <span class="guide-badge ${guide.timingClass || 'guide-badge-timing'}">${guide.timingBadge}</span>
      </div>
      <div class="guide-section">
        <div class="guide-title"><span class="guide-icon">📜</span> 卡片效果說明</div>
        <div class="guide-desc">${guide.effectText}</div>
      </div>
      <div class="guide-section">
        <div class="guide-title"><span class="guide-icon">⏱️</span> 使用時機與規則</div>
        <div class="guide-desc guide-desc-rule">${guide.timingText}</div>
      </div>
      <div class="guide-section">
        <div class="guide-title"><span class="guide-icon">💡</span> 實用對戰技巧</div>
        <div class="guide-desc guide-desc-tactics">${guide.tacticsTip}</div>
      </div>
    </div>
  ` : (card.text ? `<div style="font-size: 0.85rem; color: #cbd5e1; background: #0f172a; padding: 8px; border-radius: 6px;">${card.text}</div>` : '');

  content.innerHTML = `
    <div style="display: flex; gap: 14px; align-items: flex-start; margin-bottom: 12px; flex-wrap: wrap;">
      ${cardPhotoHtml}
      <div style="flex: 1; min-width: 220px; display: flex; flex-direction: column; gap: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #334155; padding-bottom: 6px;">
          <h3 style="font-size: 1.25rem; font-weight: 800; color: #ffcb05; margin: 0;">${card.name}</h3>
          <span style="font-size: 0.85rem; color: #94a3b8;">${card.subtypes ? card.subtypes.join(' / ') : ''}</span>
        </div>
        ${card.hp ? `<div style="font-size: 0.95rem; font-weight: bold; color: #ef4444;">當前 HP: ${card.currentHp || card.hp} / ${card.maxHp || card.hp} (傷害: ${card.damage || 0})</div>` : ''}
        ${(Array.isArray(card.statusConditions) && card.statusConditions.length > 0) ? `
          <div style="background: rgba(168, 85, 247, 0.14); border: 1px solid rgba(192, 132, 252, 0.45); padding: 8px; border-radius: 8px; font-size: 0.8rem;">
            <strong style="color: #e9d5ff;">目前特殊狀態：</strong>
            <div style="margin-top: 4px; display: flex; flex-direction: column; gap: 3px; color: #f1f5f9;">
              ${card.statusConditions.map(c => {
                const desc = {
                  poisoned: '☠️ <b>中毒</b>：寶可夢檢查時受到 10 點持續傷害',
                  burned: '🔥 <b>灼傷</b>：寶可夢檢查時受到 20 點持續傷害（擲硬幣正面則解除）',
                  paralyzed: '⚡ <b>麻痺</b>：無法攻擊或撤退，自己回合結束時解除',
                  asleep: '💤 <b>睡眠</b>：無法攻擊或撤退，寶可夢檢查擲硬幣正面則醒來',
                  confused: '💫 <b>混亂</b>：攻擊前擲硬幣，反面則攻擊失敗並對自己造成 30 點傷害'
                };
                return `<div>${desc[c] || c}</div>`;
              }).join('')}
            </div>
          </div>
        ` : ''}
        ${abilityHtml}
        ${guideHtml}
      </div>
    </div>

    ${attacksListHtml}

    <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 10px;">
      ${actionsHtml}
      <button class="btn btn-secondary" onclick="closeCardActionModal()">關閉</button>
    </div>
  `;

  modal.classList.add('active');
}

function closeCardActionModal() {
  const modal = document.getElementById('card-action-popup');
  if (modal) modal.classList.remove('active');
}

// Action Handlers
function doPlayBasicToBench(cardInstanceId) {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('bench', { cardInstanceId });
}

function doEvolvePokemon(cardInstanceId, targetSlot) {
  closeCardActionModal();
  sfx.playFanfare();
  sendGameAction('evolve', { cardInstanceId, targetSlot });
}

function doAttachEnergy(cardInstanceId, targetSlot) {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('attach_energy', { cardInstanceId, targetSlot });
}

function doAttachTool(cardInstanceId, targetSlot) {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('attach_tool', { cardInstanceId, targetSlot });
}

function doPlayItem(cardInstanceId) {
  closeCardActionModal();
  const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
  const card = player && player.hand ? player.hand.find(c => c.instanceId === cardInstanceId) : null;
  if (card && (card.name.includes('高級球') || card.id === 'ultra_ball')) {
    openUltraBallModal(cardInstanceId);
    return;
  }
  if (card && (card.name.includes('大地之器') || card.id === 'earthen_vessel' || card.effect === 'earthen_vessel_search_energy')) {
    openEarthenVesselModal(cardInstanceId);
    return;
  }
  if (card && (card.name.includes('巢穴球') || card.id === 'nest_ball')) {
    openNestBallModal(cardInstanceId);
    return;
  }
  if (card && (card.id === 'poke_pad' || card.name.includes('寶可平板') || card.name.includes('寶可夢平板'))) {
    openPokePadModal(cardInstanceId);
    return;
  }
  if (card && (card.id === 'rare_candy' || card.effect === 'rare_candy_evolve' || card.name.includes('神奇糖果'))) {
    openRareCandyModal(cardInstanceId);
    return;
  }
  if (card && (card.id === 'buddy_buddy_poffin' || card.name.includes('好友寶芬') || card.name.includes('好朋友寶芬'))) {
    openPoffinModal(cardInstanceId);
    return;
  }
  if (card && (card.id === 'night_stretcher' || card.name.includes('夜間擔架'))) {
    openNightStretcherModal(cardInstanceId);
    return;
  }
  sfx.playCard();
  sendGameAction('play_item', { cardInstanceId });
}

// ================= ULTRA BALL & SEARCH MODALS =================
let searchModalState = {
  mode: null, // 'ultra_ball' | 'nest_ball' | 'earthen_vessel'
  cardInstanceId: null,
  selectedDiscardIds: [],
  selectedTargetId: null,
  selectedTargetIds: []
};

function closeCardSelectionModal() {
  const modal = document.getElementById('card-selection-modal');
  if (modal) modal.classList.remove('active');
  searchModalState = { mode: null, cardInstanceId: null, selectedDiscardIds: [], selectedTargetId: null, selectedTargetIds: [] };
}

function openUltraBallModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const discardableHand = (player.hand || []).filter(c => c.instanceId !== cardInstanceId);
  if (discardableHand.length < 2) {
    alert('⚠️ 手牌不足！使用「高級球」必須丟棄 2 張其他手牌。');
    return;
  }

  const deckCards = player.deckCards || [];
  const deckPokemons = deckCards.filter(c => c.supertype === 'pokemon');

  searchModalState = {
    mode: 'ultra_ball',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🟡 高級球（Ultra Ball）：挑選丟棄手牌與牌庫寶可夢`;

  // Render modal content
  body.innerHTML = `
    <!-- Step 1: Discard 2 Cards -->
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #f59e0b; display: flex; align-items: center; gap: 6px;">
          <span>① 請選擇要丟棄的 2 張手牌</span>
        </span>
        <span id="ub-discard-count-badge" style="background: #b45309; color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 0.85rem; font-weight: bold;">
          已選擇 0 / 2 張
        </span>
      </div>
      <div id="ub-hand-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 200px; overflow-y: auto; padding: 4px;">
        ${discardableHand.map(c => `
          <div class="ub-card-choice ub-discard-item" id="ub-discard-${c.instanceId}" onclick="toggleUltraBallDiscard('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease; user-select: none;">
            <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
              ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">${(c.supertype === 'pokemon' ? '🐾' : c.supertype === 'energy' ? '⚡' : '🎒')}</span>`}
            </div>
            <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
            <div style="font-size: 0.7rem; color: #94a3b8;">${c.supertype === 'pokemon' ? (c.hp ? `HP ${c.hp}` : '寶可夢') : (c.supertype === 'energy' ? '能量卡' : '訓練家卡')}</div>
            <div class="ub-discard-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #ef4444; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px; box-shadow: 0 2px 6px rgba(0,0,0,0.5);">✓ 丟棄</div>
          </div>
        `).join('')}
      </div>
    </div>

    <!-- Step 2: Search Pokemon from Deck -->
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #10b981; display: flex; align-items: center; gap: 6px;">
          <span>② 從牌庫中挑選 1 隻寶可夢加入手牌</span>
        </span>
        <span style="color: #94a3b8; font-size: 0.85rem;">
          牌庫剩餘 ${deckPokemons.length} 隻寶可夢
        </span>
      </div>
      ${deckPokemons.length === 0 ? `
        <div style="padding: 16px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center; font-size: 0.9rem;">
          ⚠️ 牌庫中目前沒有寶可夢卡牌（依官方規則將洗牌後結束檢索）
        </div>
      ` : `
        <div id="ub-deck-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 240px; overflow-y: auto; padding: 4px;">
          ${deckPokemons.map(c => `
            <div class="ub-card-choice ub-target-item" id="ub-target-${c.instanceId}" onclick="selectUltraBallTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease; user-select: none;">
              <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">🐾</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #38bdf8;">${c.hp ? `HP ${c.hp}` : ''} ${(c.subtypes || []).join(' ')}</div>
              <div class="ub-target-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #10b981; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px; box-shadow: 0 2px 6px rgba(0,0,0,0.5);">★ 選定</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updateUltraBallModalUI();
  modal.classList.add('active');
}

function toggleUltraBallDiscard(cardInstanceId) {
  const list = searchModalState.selectedDiscardIds;
  const idx = list.indexOf(cardInstanceId);
  if (idx !== -1) {
    list.splice(idx, 1);
  } else {
    if (list.length >= 2) {
      // 若已選 2 張，替換第 2 張或提醒
      list.shift();
    }
    list.push(cardInstanceId);
  }
  updateUltraBallModalUI();
}

function selectUltraBallTarget(cardInstanceId) {
  if (searchModalState.selectedTargetId === cardInstanceId) {
    searchModalState.selectedTargetId = null;
  } else {
    searchModalState.selectedTargetId = cardInstanceId;
  }
  updateUltraBallModalUI();
}

function updateUltraBallModalUI() {
  const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
  if (!player) return;

  const deckCards = player.deckCards || [];
  const deckPokemons = deckCards.filter(c => c.supertype === 'pokemon');

  // 1. Update Discard Selection Styles
  const discardGrid = document.getElementById('ub-hand-grid');
  if (discardGrid) {
    discardGrid.querySelectorAll('.ub-discard-item').forEach(el => {
      const cId = el.id.replace('ub-discard-', '');
      const isSelected = searchModalState.selectedDiscardIds.includes(cId);
      el.style.borderColor = isSelected ? '#ef4444' : '#334155';
      el.style.background = isSelected ? 'rgba(239, 68, 68, 0.15)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 10px rgba(239, 68, 68, 0.5)' : 'none';
      const badge = el.querySelector('.ub-discard-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }

  const countBadge = document.getElementById('ub-discard-count-badge');
  if (countBadge) {
    const count = searchModalState.selectedDiscardIds.length;
    countBadge.textContent = `已選擇 ${count} / 2 張`;
    countBadge.style.background = count === 2 ? '#10b981' : '#b45309';
  }

  // 2. Update Target Selection Styles
  const deckGrid = document.getElementById('ub-deck-grid');
  if (deckGrid) {
    deckGrid.querySelectorAll('.ub-target-item').forEach(el => {
      const cId = el.id.replace('ub-target-', '');
      const isSelected = searchModalState.selectedTargetId === cId;
      el.style.borderColor = isSelected ? '#10b981' : '#334155';
      el.style.background = isSelected ? 'rgba(16, 185, 129, 0.18)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(16, 185, 129, 0.6)' : 'none';
      const badge = el.querySelector('.ub-target-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }

  // 3. Update Confirm Button
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const discardCount = searchModalState.selectedDiscardIds.length;
    const hasTarget = Boolean(searchModalState.selectedTargetId) || deckPokemons.length === 0;

    if (discardCount < 2) {
      confirmBtn.disabled = true;
      confirmBtn.className = 'btn btn-secondary';
      confirmBtn.style.background = '#475569';
      confirmBtn.textContent = `請選擇 2 張要丟棄的手牌 (${discardCount}/2)`;
      confirmBtn.onclick = null;
    } else if (!hasTarget) {
      confirmBtn.disabled = true;
      confirmBtn.className = 'btn btn-secondary';
      confirmBtn.style.background = '#475569';
      confirmBtn.textContent = `請在步驟 ② 挑選 1 隻寶可夢`;
      confirmBtn.onclick = null;
    } else {
      confirmBtn.disabled = false;
      confirmBtn.className = 'btn btn-warning';
      confirmBtn.style.background = 'linear-gradient(135deg, #f59e0b, #d97706)';
      confirmBtn.style.color = '#fff';
      let targetName = '寶可夢';
      if (searchModalState.selectedTargetId) {
        const targetCard = deckPokemons.find(c => c.instanceId === searchModalState.selectedTargetId);
        if (targetCard) targetName = targetCard.name;
      }
      confirmBtn.textContent = searchModalState.selectedTargetId 
        ? `✨ 確認丟棄手牌並將「${targetName}」加入手牌`
        : `✨ 確認丟棄手牌並完成檢索（牌庫無怪）`;
      confirmBtn.onclick = confirmUltraBallAction;
    }
  }
}

function confirmUltraBallAction() {
  if (searchModalState.selectedDiscardIds.length !== 2) {
    alert('請選擇 2 張要丟棄的手牌！');
    return;
  }
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    discardCardIds: searchModalState.selectedDiscardIds,
    targetCardId: searchModalState.selectedTargetId
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_item', payload);
}

// Earthen Vessel Modal (大地之器：丟棄 1 張手牌，從牌庫選擇最多 2 張基本能量卡)
function openEarthenVesselModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const discardableHand = (player.hand || []).filter(c => c.instanceId !== cardInstanceId);
  if (discardableHand.length < 1) {
    alert('⚠️ 手牌不足！使用「大地之器」必須將自己的 1 張手牌丟棄到棄牌區。');
    return;
  }

  const deckCards = player.deckCards || [];
  const basicEnergies = deckCards.filter(c => c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special')));

  searchModalState = {
    mode: 'earthen_vessel',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: []
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🏺 大地之器：丟棄 1 張手牌並挑選最多 2 張基本能量`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #f59e0b;">① 請選擇要丟棄的 1 張手牌（必要條件）</span>
        <span id="ev-discard-count-badge" style="background: #b45309; color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 0.85rem; font-weight: bold;">
          已選擇 0 / 1 張
        </span>
      </div>
      <div id="ev-hand-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 200px; overflow-y: auto; padding: 4px;">
        ${discardableHand.map(c => `
          <div class="ub-card-choice ev-discard-item" id="ev-discard-${c.instanceId}" onclick="toggleEarthenVesselDiscard('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease; user-select: none;">
            <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
              ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">${(c.supertype === 'pokemon' ? '🐾' : c.supertype === 'energy' ? '⚡' : '🎒')}</span>`}
            </div>
            <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
            <div style="font-size: 0.7rem; color: #94a3b8;">${c.supertype === 'pokemon' ? (c.hp ? `HP ${c.hp}` : '寶可夢') : (c.supertype === 'energy' ? '能量卡' : '訓練家卡')}</div>
            <div class="ev-discard-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #ef4444; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 丟棄</div>
          </div>
        `).join('')}
      </div>
    </div>

    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #10b981;">② 從牌庫選擇最多 2 張基本能量卡（給對手看過後加入手牌）</span>
        <span id="ev-target-count-badge" style="background: #0f766e; color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 0.85rem; font-weight: bold;">
          已選擇 0 / 2 張（牌庫共 ${basicEnergies.length} 張）
        </span>
      </div>
      ${basicEnergies.length === 0 ? `
        <div style="padding: 16px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center; font-size: 0.9rem;">
          ⚠️ 牌庫中目前沒有基本能量卡（確認丟棄手牌後將直接重洗牌庫）
        </div>
      ` : `
        <div id="ev-deck-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 240px; overflow-y: auto; padding: 4px;">
          ${basicEnergies.map(c => `
            <div class="ub-card-choice ev-target-item" id="ev-target-${c.instanceId}" onclick="toggleEarthenVesselTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease; user-select: none;">
              <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">⚡</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #38bdf8;">基本能量卡</div>
              <div class="ev-target-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #10b981; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 加入手牌</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updateEarthenVesselUI();
  modal.classList.add('active');
}

function toggleEarthenVesselDiscard(cId) {
  if (searchModalState.selectedDiscardIds[0] === cId) {
    searchModalState.selectedDiscardIds = [];
  } else {
    searchModalState.selectedDiscardIds = [cId];
  }
  updateEarthenVesselUI();
}

function toggleEarthenVesselTarget(cId) {
  const arr = searchModalState.selectedTargetIds;
  const idx = arr.indexOf(cId);
  if (idx !== -1) {
    arr.splice(idx, 1);
  } else {
    if (arr.length >= 2) {
      arr.shift();
    }
    arr.push(cId);
  }
  updateEarthenVesselUI();
}

function updateEarthenVesselUI() {
  const handGrid = document.getElementById('ev-hand-grid');
  if (handGrid) {
    handGrid.querySelectorAll('.ev-discard-item').forEach(el => {
      const cId = el.id.replace('ev-discard-', '');
      const isSelected = searchModalState.selectedDiscardIds.includes(cId);
      el.style.borderColor = isSelected ? '#ef4444' : '#334155';
      el.style.background = isSelected ? 'rgba(239, 68, 68, 0.15)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(239, 68, 68, 0.5)' : 'none';
      const badge = el.querySelector('.ev-discard-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }

  const discardBadge = document.getElementById('ev-discard-count-badge');
  if (discardBadge) {
    const count = searchModalState.selectedDiscardIds.length;
    discardBadge.textContent = `已選擇 ${count} / 1 張`;
    discardBadge.style.background = count === 1 ? '#10b981' : '#b45309';
  }

  const deckGrid = document.getElementById('ev-deck-grid');
  if (deckGrid) {
    deckGrid.querySelectorAll('.ev-target-item').forEach(el => {
      const cId = el.id.replace('ev-target-', '');
      const isSelected = searchModalState.selectedTargetIds.includes(cId);
      el.style.borderColor = isSelected ? '#10b981' : '#334155';
      el.style.background = isSelected ? 'rgba(16, 185, 129, 0.18)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(16, 185, 129, 0.6)' : 'none';
      const badge = el.querySelector('.ev-target-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }

  const targetBadge = document.getElementById('ev-target-count-badge');
  if (targetBadge) {
    const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
    const total = player && player.deckCards ? player.deckCards.filter(c => c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special'))).length : 0;
    targetBadge.textContent = `已選擇 ${searchModalState.selectedTargetIds.length} / 2 張（牌庫共 ${total} 張）`;
  }

  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const hasDiscard = searchModalState.selectedDiscardIds.length === 1;
    if (!hasDiscard) {
      confirmBtn.disabled = true;
      confirmBtn.className = 'btn btn-secondary';
      confirmBtn.style.background = '#475569';
      confirmBtn.textContent = '請在步驟 ① 選擇 1 張要丟棄的手牌 (0/1)';
      confirmBtn.onclick = null;
    } else {
      const selCount = searchModalState.selectedTargetIds.length;
      confirmBtn.disabled = false;
      confirmBtn.className = 'btn btn-warning';
      confirmBtn.style.background = 'linear-gradient(135deg, #d97706, #b45309)';
      confirmBtn.style.color = '#fff';
      confirmBtn.textContent = selCount > 0
        ? `✨ 確認丟棄 1 張手牌並將 ${selCount} 張基本能量加入手牌`
        : `✨ 確認丟棄 1 張手牌並洗牌完成檢索（0 張能量）`;
      confirmBtn.onclick = confirmEarthenVesselAction;
    }
  }
}

function confirmEarthenVesselAction() {
  if (searchModalState.selectedDiscardIds.length !== 1) {
    alert('請選擇 1 張要丟棄的手牌！');
    return;
  }
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    discardCardIds: searchModalState.selectedDiscardIds,
    targetCardIds: searchModalState.selectedTargetIds
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_item', payload);
}

// Nest Ball Modal
function openNestBallModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  if (player.bench.length >= 5) {
    alert('⚠️ 備戰區已滿（上限 5 隻），無法使用巢穴球！');
    return;
  }

  const deckCards = player.deckCards || [];
  const basicPokemons = deckCards.filter(c => c.supertype === 'pokemon' && (c.subtypes || []).includes('Basic'));

  searchModalState = {
    mode: 'nest_ball',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `⚾ 巢穴球（Nest Ball）：從牌庫挑選基礎寶可夢`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #10b981;">
          請挑選 1 隻基礎寶可夢直接放置於備戰區（目前備戰區 ${player.bench.length}/5）
        </span>
        <span style="color: #94a3b8; font-size: 0.85rem;">
          牌庫共 ${basicPokemons.length} 隻基礎寶可夢
        </span>
      </div>
      ${basicPokemons.length === 0 ? `
        <div style="padding: 16px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center;">
          ⚠️ 牌庫中目前沒有基礎寶可夢卡牌（依官方規則將洗牌後結束檢索）
        </div>
      ` : `
        <div id="nb-deck-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 320px; overflow-y: auto; padding: 4px;">
          ${basicPokemons.map(c => `
            <div class="nb-target-item" id="nb-target-${c.instanceId}" onclick="selectNestBallTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease;">
              <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">🐾</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #10b981;">${c.hp ? `HP ${c.hp}` : ''} 基礎</div>
              <div class="nb-target-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #10b981; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">★ 選定</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updateNestBallModalUI();
  modal.classList.add('active');
}

function selectNestBallTarget(cardInstanceId) {
  if (searchModalState.selectedTargetId === cardInstanceId) {
    searchModalState.selectedTargetId = null;
  } else {
    searchModalState.selectedTargetId = cardInstanceId;
  }
  updateNestBallModalUI();
}

function updateNestBallModalUI() {
  const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
  if (!player) return;
  const deckCards = player.deckCards || [];
  const basicPokemons = deckCards.filter(c => c.supertype === 'pokemon' && (c.subtypes || []).includes('Basic'));

  const grid = document.getElementById('nb-deck-grid');
  if (grid) {
    grid.querySelectorAll('.nb-target-item').forEach(el => {
      const cId = el.id.replace('nb-target-', '');
      const isSelected = searchModalState.selectedTargetId === cId;
      el.style.borderColor = isSelected ? '#10b981' : '#334155';
      el.style.background = isSelected ? 'rgba(16, 185, 129, 0.18)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(16, 185, 129, 0.6)' : 'none';
      const badge = el.querySelector('.nb-target-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }

  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const hasTarget = Boolean(searchModalState.selectedTargetId) || basicPokemons.length === 0;
    if (!hasTarget) {
      confirmBtn.disabled = true;
      confirmBtn.className = 'btn btn-secondary';
      confirmBtn.style.background = '#475569';
      confirmBtn.textContent = '請點選 1 隻要放置備戰區的基礎寶可夢';
      confirmBtn.onclick = null;
    } else {
      confirmBtn.disabled = false;
      confirmBtn.className = 'btn btn-success';
      confirmBtn.style.background = 'linear-gradient(135deg, #10b981, #059669)';
      confirmBtn.style.color = '#fff';
      let targetName = '基礎寶可夢';
      if (searchModalState.selectedTargetId) {
        const targetCard = basicPokemons.find(c => c.instanceId === searchModalState.selectedTargetId);
        if (targetCard) targetName = targetCard.name;
      }
      confirmBtn.textContent = searchModalState.selectedTargetId
        ? `✨ 確認放置「${targetName}」至備戰區`
        : `✨ 確認結束檢索（牌庫無基礎寶可夢）`;
      confirmBtn.onclick = confirmNestBallAction;
    }
  }
}

function confirmNestBallAction() {
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    targetCardId: searchModalState.selectedTargetId
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_item', payload);
}

// 寶可平板 Modal：從牌庫選擇 1 張寶可夢卡（「擁有規則的寶可夢」除外）加入手牌並重洗牌庫
function openPokePadModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const hasRuleBox = (c) => {
    if (!c || c.supertype !== 'pokemon') return false;
    if (c.isEx) return true;
    const subs = c.subtypes || [];
    if (subs.some(s => ['ex', 'EX', 'V', 'VMAX', 'VSTAR', 'GX', 'Radiant'].includes(s))) return true;
    const nm = c.name || '';
    return /(?:ex|EX|V|VMAX|VSTAR|GX)$/.test(nm) || nm.startsWith('光輝');
  };
  const validPokemons = (player.deckCards || []).filter(c => c.supertype === 'pokemon' && !hasRuleBox(c));

  searchModalState = {
    mode: 'poke_pad',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: []
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `📱 寶可平板：選擇 1 張無規則寶可夢加入手牌`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #38bdf8;">請選擇 1 張寶可夢卡（「擁有規則的寶可夢」ex/V/光輝 已自動排除）</span>
        <span style="color: #94a3b8; font-size: 0.85rem;">牌庫符合條件：${validPokemons.length} 張</span>
      </div>
      ${validPokemons.length === 0 ? `
        <div style="padding: 16px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center; font-size: 0.9rem;">
          ⚠️ 牌庫中目前沒有符合條件的無規則寶可夢（確認後將直接重洗牌庫）
        </div>
      ` : `
        <div id="pp-deck-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 280px; overflow-y: auto; padding: 4px;">
          ${validPokemons.map(c => `
            <div class="ub-card-choice pp-target-item" id="pp-target-${c.instanceId}" onclick="selectPokePadTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease; user-select: none;">
              <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">🐾</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #38bdf8;">${c.hp ? `HP ${c.hp}` : '寶可夢'}</div>
              <div class="pp-target-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #0ea5e9; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 加入手牌</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updatePokePadUI();
  modal.classList.add('active');
}

function selectPokePadTarget(cId) {
  searchModalState.selectedTargetId = (searchModalState.selectedTargetId === cId) ? null : cId;
  updatePokePadUI();
}

function updatePokePadUI() {
  const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
  const deckCards = (player && player.deckCards) || [];
  const deckGrid = document.getElementById('pp-deck-grid');
  if (deckGrid) {
    deckGrid.querySelectorAll('.pp-target-item').forEach(el => {
      const cId = el.id.replace('pp-target-', '');
      const isSelected = searchModalState.selectedTargetId === cId;
      el.style.borderColor = isSelected ? '#0ea5e9' : '#334155';
      el.style.background = isSelected ? 'rgba(14, 165, 233, 0.18)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(14, 165, 233, 0.6)' : 'none';
      const badge = el.querySelector('.pp-target-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.className = 'btn btn-primary';
    confirmBtn.style.background = 'linear-gradient(135deg, #0ea5e9, #0284c7)';
    confirmBtn.style.color = '#fff';
    if (searchModalState.selectedTargetId) {
      const card = deckCards.find(c => c.instanceId === searchModalState.selectedTargetId);
      confirmBtn.textContent = `📱 確認將「${card ? card.name : '寶可夢'}」加入手牌並重洗牌庫`;
    } else {
      confirmBtn.textContent = `📱 確認不拿取並重洗牌庫`;
    }
    confirmBtn.onclick = confirmPokePadAction;
  }
}

function confirmPokePadAction() {
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    targetCardId: searchModalState.selectedTargetId
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_item', payload);
}

// 神奇糖果 Modal：選手牌 1 張【2階進化】寶可夢 + 場上可進化之【基礎】寶可夢
function getRareCandyBaseName(s2Card) {
  if (!s2Card || !s2Card.evolvesFrom) return null;
  if (typeof window.findCardByName === 'function') {
    const s1 = window.findCardByName(s2Card.evolvesFrom);
    if (s1 && s1.evolvesFrom) return s1.evolvesFrom;
  }
  const fallbackMap = {
    '火恐龍': '小火龍', '奇魯莉安': '拉魯拉絲', '比比鳥': '波波',
    '凍脊龍': '涼脊龍', '多龍奇': '多龍梅西亞', '哈克龍': '迷你龍'
  };
  return fallbackMap[s2Card.evolvesFrom] || null;
}

function openRareCandyModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  if (currentGameState.turnNumber <= 2) {
    alert('⚠️ 規則限制：「神奇糖果」無法對自己的最初回合使用！');
    return;
  }
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const stage2InHand = (player.hand || []).filter(
    c => c.supertype === 'pokemon' && Array.isArray(c.subtypes) && c.subtypes.includes('Stage 2')
  );
  if (stage2InHand.length === 0) {
    alert('⚠️ 您的手牌中目前沒有【2階進化】寶可夢卡，無法使用神奇糖果！');
    return;
  }

  searchModalState = {
    mode: 'rare_candy',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: [],
    rareCandyStage2Id: stage2InHand.length === 1 ? stage2InHand[0].instanceId : null,
    rareCandySlot: null
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🍬 神奇糖果：跳過 1 階直接完成 2 階進化`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="font-weight: 800; font-size: 1rem; color: #818cf8; margin-bottom: 10px;">
        ① 選擇手牌中 1 張【2階進化】寶可夢卡
      </div>
      <div id="rc-stage2-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(115px, 1fr)); gap: 10px;">
        ${stage2InHand.map(c => {
          const baseName = getRareCandyBaseName(c) || '基礎寶可夢';
          return `
            <div class="ub-card-choice rc-s2-item" id="rc-s2-${c.instanceId}" onclick="selectRareCandyStage2('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease;">
              <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">🐉</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #94a3b8;">由「${baseName}」跳階進化</div>
              <div class="rc-s2-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #6366f1; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 已選</div>
            </div>
          `;
        }).join('')}
      </div>
    </div>

    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="font-weight: 800; font-size: 1rem; color: #34d399; margin-bottom: 10px;">
        ② 選擇場上對應的【基礎】寶可夢（本回合剛出場者不可進化）
      </div>
      <div id="rc-targets-container"></div>
    </div>
  `;

  updateRareCandyUI();
  modal.classList.add('active');
}

function selectRareCandyStage2(cId) {
  searchModalState.rareCandyStage2Id = cId;
  searchModalState.rareCandySlot = null;
  updateRareCandyUI();
}

function selectRareCandySlot(slotKey) {
  searchModalState.rareCandySlot = slotKey === 'active' ? 'active' : parseInt(slotKey, 10);
  updateRareCandyUI();
}

function updateRareCandyUI() {
  const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
  if (!player) return;

  const s2Grid = document.getElementById('rc-stage2-grid');
  if (s2Grid) {
    s2Grid.querySelectorAll('.rc-s2-item').forEach(el => {
      const cId = el.id.replace('rc-s2-', '');
      const isSelected = searchModalState.rareCandyStage2Id === cId;
      el.style.borderColor = isSelected ? '#6366f1' : '#334155';
      el.style.background = isSelected ? 'rgba(99, 102, 241, 0.2)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(99, 102, 241, 0.6)' : 'none';
      const badge = el.querySelector('.rc-s2-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }

  const s2Card = (player.hand || []).find(c => c.instanceId === searchModalState.rareCandyStage2Id);
  const expectedBase = s2Card ? getRareCandyBaseName(s2Card) : null;
  const targetsContainer = document.getElementById('rc-targets-container');

  const fieldSlots = [];
  if (player.active) fieldSlots.push({ slot: 'active', label: '戰鬥場', card: player.active });
  (player.bench || []).forEach((b, idx) => {
    if (b) fieldSlots.push({ slot: idx, label: `備戰區 ${idx + 1}`, card: b });
  });

  const eligible = fieldSlots.filter(item => {
    const c = item.card;
    const isBasic = Array.isArray(c.subtypes) && c.subtypes.includes('Basic');
    const notJustPlayed = c.turnPlayed !== currentGameState.turnNumber;
    const matchesBase = !expectedBase || c.name === expectedBase;
    return isBasic && notJustPlayed && matchesBase;
  });

  if (targetsContainer) {
    if (!s2Card) {
      targetsContainer.innerHTML = `<div style="padding: 12px; color: #94a3b8; text-align: center;">請先於步驟 ① 選擇要進化的【2階進化】寶可夢卡</div>`;
    } else if (eligible.length === 0) {
      targetsContainer.innerHTML = `<div style="padding: 12px; background: #1e293b; border-radius: 8px; color: #f87171; text-align: center; font-size: 0.9rem;">⚠️ 場上目前沒有符合條件的「${expectedBase || '基礎寶可夢'}」（或該寶可夢是本回合剛出場，無法進化）</div>`;
    } else {
      targetsContainer.innerHTML = `
        <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 10px;">
          ${eligible.map(item => {
            const isSel = searchModalState.rareCandySlot === item.slot;
            return `
              <div onclick="selectRareCandySlot('${item.slot}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid ${isSel ? '#10b981' : '#334155'}; background: ${isSel ? 'rgba(16, 185, 129, 0.2)' : '#0f172a'}; box-shadow: ${isSel ? '0 0 12px rgba(16,185,129,0.6)' : 'none'}; padding: 8px; text-align: center;">
                <div style="font-size: 0.72rem; color: #38bdf8; margin-bottom: 4px;">${item.label}</div>
                <div style="font-size: 0.85rem; font-weight: bold; color: #f8fafc;">${item.card.name}</div>
                <div style="font-size: 0.72rem; color: #94a3b8;">HP ${item.card.currentHp ?? item.card.hp}/${item.card.maxHp ?? item.card.hp}</div>
                ${isSel ? `<div style="position: absolute; top: 4px; right: 4px; background: #10b981; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 5px; border-radius: 4px;">✓ 進化</div>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      `;
    }
  }

  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const ready = Boolean(s2Card) && (searchModalState.rareCandySlot !== null && searchModalState.rareCandySlot !== undefined);
    if (!ready) {
      confirmBtn.disabled = true;
      confirmBtn.className = 'btn btn-secondary';
      confirmBtn.style.background = '#475569';
      confirmBtn.textContent = !s2Card ? '請先選擇 2 階進化寶可夢' : '請選擇場上要進化的基礎寶可夢';
      confirmBtn.onclick = null;
    } else {
      confirmBtn.disabled = false;
      confirmBtn.className = 'btn btn-primary';
      confirmBtn.style.background = 'linear-gradient(135deg, #3b82f6, #6366f1)';
      confirmBtn.style.color = '#fff';
      confirmBtn.textContent = `🍬 確認使用神奇糖果進化為「${s2Card.name}」`;
      confirmBtn.onclick = confirmRareCandyAction;
    }
  }
}

function confirmRareCandyAction() {
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    stage2CardId: searchModalState.rareCandyStage2Id,
    targetSlot: searchModalState.rareCandySlot
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_item', payload);
}

// ================= 花舞鳥ex 特性【激動渦輪】=================
function canUseExcitedTurbo(player) {
  if (!player) return false;
  const field = [player.active, ...(player.bench || [])].filter(Boolean);
  const hasOricorio = field.some(c =>
    c.id === 'oricorio_ex' ||
    (c.name && c.name.includes('花舞鳥ex')) ||
    (c.ability && c.ability.name === '激動渦輪')
  );
  if (!hasOricorio) return false;
  const hasFireMegaEx = field.some(c =>
    Array.isArray(c.types) && c.types.includes('Fire') &&
    ((c.name && c.name.includes('超級')) || (c.id && c.id.includes('mega_'))) &&
    (c.isEx || (Array.isArray(c.subtypes) && c.subtypes.includes('ex')) || (c.name && /ex$/i.test(c.name)))
  );
  return hasFireMegaEx;
}

function doUseExcitedTurbo(energyCardId, benchIndex) {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('use_ability', { abilityId: 'excited_turbo', energyCardId, benchIndex });
}

function doUseFlipTheScript() {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('use_ability', { abilityId: 'flip_the_script' });
}

function openExcitedTurboModal() {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player || !canUseExcitedTurbo(player)) {
    alert('⚠️ 發動條件未滿足：自己的場上必須同時有「花舞鳥ex」與【火】屬性的「超級進化寶可夢ex」！');
    return;
  }

  const fireEnergiesInHand = (player.hand || []).filter(c =>
    c.supertype === 'energy' &&
    !(c.subtypes && c.subtypes.includes('Special')) &&
    (c.energyType === 'Fire' || (c.name && c.name.includes('火')))
  );
  const fireBench = (player.bench || [])
    .map((b, idx) => ({ b, idx }))
    .filter(x => x.b && Array.isArray(x.b.types) && x.b.types.includes('Fire'));

  if (fireEnergiesInHand.length === 0) {
    alert('⚠️ 您的手牌中目前沒有「基本火能量」卡可附加！');
    return;
  }
  if (fireBench.length === 0) {
    alert('⚠️ 您的備戰區目前沒有【火】屬性寶可夢可附加能量！');
    return;
  }

  searchModalState = {
    mode: 'excited_turbo',
    cardInstanceId: null,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: [],
    turboEnergyId: fireEnergiesInHand[0].instanceId,
    turboBenchIdx: fireBench.length === 1 ? fireBench[0].idx : null
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🔥 特性【激動渦輪】：附「基本火能量」至備戰區火寶可夢`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="font-weight: 800; font-size: 1rem; color: #fb923c; margin-bottom: 10px;">
        ① 選擇手牌中 1 張「基本火能量」（手牌共 ${fireEnergiesInHand.length} 張）
      </div>
      <div id="et-energy-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(105px, 1fr)); gap: 8px; max-height: 170px; overflow-y: auto;">
        ${fireEnergiesInHand.map(c => `
          <div class="ub-card-choice et-en-item" id="et-en-${c.instanceId}" onclick="selectExcitedTurboEnergy('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center;">
            <div style="height: 80px; display: flex; align-items: center; justify-content: center; background: #1e293b; border-radius: 6px; margin-bottom: 4px;">
              ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 1.8rem;">🔥</span>`}
            </div>
            <div style="font-size: 0.78rem; font-weight: bold; color: #f8fafc;">${c.name}</div>
          </div>
        `).join('')}
      </div>
    </div>

    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="font-weight: 800; font-size: 1rem; color: #34d399; margin-bottom: 10px;">
        ② 選擇備戰區的【火】屬性寶可夢
      </div>
      <div id="et-bench-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 10px;">
        ${fireBench.map(({ b, idx }) => `
          <div class="ub-card-choice et-bench-item" id="et-bench-${idx}" onclick="selectExcitedTurboBench(${idx})" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 8px; text-align: center;">
            <div style="font-size: 0.72rem; color: #fb923c;">備戰區 ${idx + 1}</div>
            <div style="font-size: 0.88rem; font-weight: bold; color: #f8fafc; margin-top: 2px;">${b.name}</div>
            <div style="font-size: 0.72rem; color: #94a3b8;">目前能量：${(b.attachedEnergy || []).length} 個</div>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  updateExcitedTurboUI();
  modal.classList.add('active');
}

function selectExcitedTurboEnergy(cId) {
  searchModalState.turboEnergyId = cId;
  updateExcitedTurboUI();
}

function selectExcitedTurboBench(idx) {
  searchModalState.turboBenchIdx = idx;
  updateExcitedTurboUI();
}

function updateExcitedTurboUI() {
  const enGrid = document.getElementById('et-energy-grid');
  if (enGrid) {
    enGrid.querySelectorAll('.et-en-item').forEach(el => {
      const cId = el.id.replace('et-en-', '');
      const isSel = searchModalState.turboEnergyId === cId;
      el.style.borderColor = isSel ? '#f97316' : '#334155';
      el.style.background = isSel ? 'rgba(249, 115, 22, 0.2)' : '#0f172a';
    });
  }
  const bGrid = document.getElementById('et-bench-grid');
  if (bGrid) {
    bGrid.querySelectorAll('.et-bench-item').forEach(el => {
      const idx = parseInt(el.id.replace('et-bench-', ''), 10);
      const isSel = searchModalState.turboBenchIdx === idx;
      el.style.borderColor = isSel ? '#10b981' : '#334155';
      el.style.background = isSel ? 'rgba(16, 185, 129, 0.2)' : '#0f172a';
    });
  }
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const ready = Boolean(searchModalState.turboEnergyId) && (typeof searchModalState.turboBenchIdx === 'number');
    confirmBtn.disabled = !ready;
    confirmBtn.className = ready ? 'btn btn-warning' : 'btn btn-secondary';
    confirmBtn.style.background = ready ? 'linear-gradient(135deg, #f97316, #dc2626)' : '#475569';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = ready ? '🔥 確認發動【激動渦輪】附加基本火能量' : '請選擇基本火能量與備戰區火寶可夢';
    confirmBtn.onclick = ready ? confirmExcitedTurboAction : null;
  }
}

function confirmExcitedTurboAction() {
  const payload = {
    abilityId: 'excited_turbo',
    energyCardId: searchModalState.turboEnergyId,
    benchIndex: searchModalState.turboBenchIdx
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('use_ability', payload);
}

function doPlaySupporter(cardInstanceId) {
  closeCardActionModal();
  const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
  const card = player && player.hand ? player.hand.find(c => c.instanceId === cardInstanceId) : null;
  if (card && (card.id === 'firebreather' || (card.name && card.name.includes('吹火人')))) {
    openFirebreatherModal(cardInstanceId);
    return;
  }
  if (card && (card.id === 'dawn_supporter' || (card.name && card.name.includes('小光')))) {
    openDawnModal(cardInstanceId);
    return;
  }
  if (card && (card.id === 'hilda_supporter' || (card.name && card.name.includes('鬥子')))) {
    openHildaModal(cardInstanceId);
    return;
  }
  sfx.playCard();
  sendGameAction('play_supporter', { cardInstanceId });
}

// 鬥子 Modal：從牌庫選擇「進化寶可夢卡」與「能量卡」各 1 張加入手牌並重洗牌庫
function openHildaModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const deckCards = player.deckCards || [];
  const evoPokemons = deckCards.filter(c =>
    c && c.supertype === 'pokemon' && Array.isArray(c.subtypes) &&
    (c.subtypes.includes('Stage 1') || c.subtypes.includes('Stage 2'))
  );
  const energyCards = deckCards.filter(c => c && c.supertype === 'energy');

  searchModalState = {
    mode: 'hilda',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: [],
    hildaSelection: { evoCardId: null, energyCardId: null }
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🧢 鬥子：從牌庫選擇進化寶可夢與能量卡各 1 張`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 12px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <span style="font-weight: 800; font-size: 0.95rem; color: #a78bfa;">① 選擇 1 張【進化寶可夢卡】（1階進化 / 2階進化）</span>
        <span style="color: #94a3b8; font-size: 0.82rem;">牌庫共 ${evoPokemons.length} 張</span>
      </div>
      ${evoPokemons.length === 0 ? `
        <div style="padding: 10px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center; font-size: 0.85rem;">牌庫中目前沒有進化寶可夢卡</div>
      ` : `
        <div id="hilda-evo-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(105px, 1fr)); gap: 8px; max-height: 185px; overflow-y: auto; padding: 4px;">
          ${evoPokemons.map(c => `
            <div class="ub-card-choice hilda-evo-item" id="hilda-evo-${c.instanceId}" onclick="selectHildaTarget('evoCardId', '${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; user-select: none;">
              <div style="height: 84px; display: flex; align-items: center; justify-content: center; background: #1e293b; border-radius: 6px; margin-bottom: 4px;">
                <span style="font-size: 1.8rem;">🐉</span>
              </div>
              <div style="font-size: 0.78rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.68rem; color: #a78bfa;">${c.hp ? `HP ${c.hp}` : '進化寶可夢'}</div>
              <div class="hilda-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #8b5cf6; color: #fff; font-size: 0.62rem; font-weight: bold; padding: 2px 5px; border-radius: 4px;">✓ 已選</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>

    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 12px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <span style="font-weight: 800; font-size: 0.95rem; color: #38bdf8;">② 選擇 1 張【能量卡】（基本能量或特殊能量皆可）</span>
        <span style="color: #94a3b8; font-size: 0.82rem;">牌庫共 ${energyCards.length} 張</span>
      </div>
      ${energyCards.length === 0 ? `
        <div style="padding: 10px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center; font-size: 0.85rem;">牌庫中目前沒有能量卡</div>
      ` : `
        <div id="hilda-en-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(105px, 1fr)); gap: 8px; max-height: 185px; overflow-y: auto; padding: 4px;">
          ${energyCards.map(c => `
            <div class="ub-card-choice hilda-en-item" id="hilda-en-${c.instanceId}" onclick="selectHildaTarget('energyCardId', '${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; user-select: none;">
              <div style="height: 84px; display: flex; align-items: center; justify-content: center; background: #1e293b; border-radius: 6px; margin-bottom: 4px;">
                <span style="font-size: 1.8rem;">⚡</span>
              </div>
              <div style="font-size: 0.78rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.68rem; color: #38bdf8;">${(c.subtypes && c.subtypes.includes('Special')) ? '特殊能量' : '基本能量'}</div>
              <div class="hilda-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #0ea5e9; color: #fff; font-size: 0.62rem; font-weight: bold; padding: 2px 5px; border-radius: 4px;">✓ 已選</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updateHildaUI();
  modal.classList.add('active');
}

function selectHildaTarget(key, cId) {
  if (!searchModalState.hildaSelection) return;
  searchModalState.hildaSelection[key] = (searchModalState.hildaSelection[key] === cId) ? null : cId;
  updateHildaUI();
}

function updateHildaUI() {
  const sel = searchModalState.hildaSelection || {};
  const evoGrid = document.getElementById('hilda-evo-grid');
  if (evoGrid) {
    evoGrid.querySelectorAll('.hilda-evo-item').forEach(el => {
      const cId = el.id.replace('hilda-evo-', '');
      const isSel = sel.evoCardId === cId;
      el.style.borderColor = isSel ? '#8b5cf6' : '#334155';
      el.style.background = isSel ? 'rgba(139, 92, 246, 0.2)' : '#0f172a';
      const b = el.querySelector('.hilda-badge');
      if (b) b.style.display = isSel ? 'block' : 'none';
    });
  }
  const enGrid = document.getElementById('hilda-en-grid');
  if (enGrid) {
    enGrid.querySelectorAll('.hilda-en-item').forEach(el => {
      const cId = el.id.replace('hilda-en-', '');
      const isSel = sel.energyCardId === cId;
      el.style.borderColor = isSel ? '#0ea5e9' : '#334155';
      el.style.background = isSel ? 'rgba(14, 165, 233, 0.2)' : '#0f172a';
      const b = el.querySelector('.hilda-badge');
      if (b) b.style.display = isSel ? 'block' : 'none';
    });
  }
  const count = [sel.evoCardId, sel.energyCardId].filter(Boolean).length;
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.className = 'btn btn-primary';
    confirmBtn.style.background = 'linear-gradient(135deg, #8b5cf6, #6d28d9)';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = count > 0
      ? `🧢 確認將已選 ${count} 張卡牌加入手牌並重洗牌庫`
      : `🧢 確認不拿取並重洗牌庫`;
    confirmBtn.onclick = confirmHildaAction;
  }
}

function confirmHildaAction() {
  const sel = searchModalState.hildaSelection || {};
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    evoCardId: sel.evoCardId || null,
    energyCardId: sel.energyCardId || null
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_supporter', payload);
}

// 小光 Modal：從牌庫選擇「基礎」「1階進化」「2階進化」寶可夢各 1 張加入手牌並重洗牌庫
function openDawnModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const deckCards = player.deckCards || [];
  const hasStage = (c, st) => c.supertype === 'pokemon' && Array.isArray(c.subtypes) && c.subtypes.includes(st);
  const basics = deckCards.filter(c => hasStage(c, 'Basic'));
  const stage1s = deckCards.filter(c => hasStage(c, 'Stage 1'));
  const stage2s = deckCards.filter(c => hasStage(c, 'Stage 2'));

  searchModalState = {
    mode: 'dawn',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: [],
    dawnSelection: { basicId: null, stage1Id: null, stage2Id: null }
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🌟 小光：從牌庫選擇基礎、1階進化、2階進化寶可夢各 1 張`;

  const renderGroup = (key, label, color, list) => `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 12px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <span style="font-weight: 800; font-size: 0.95rem; color: ${color};">${label}（最多 1 張）</span>
        <span id="dawn-badge-${key}" style="color: #94a3b8; font-size: 0.82rem;">牌庫共 ${list.length} 張</span>
      </div>
      ${list.length === 0 ? `
        <div style="padding: 10px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center; font-size: 0.85rem;">牌庫中無此階段寶可夢</div>
      ` : `
        <div id="dawn-grid-${key}" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(105px, 1fr)); gap: 8px; max-height: 170px; overflow-y: auto; padding: 4px;">
          ${list.map(c => `
            <div class="ub-card-choice dawn-item-${key}" id="dawn-${key}-${c.instanceId}" onclick="selectDawnTarget('${key}', '${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease; user-select: none;">
              <div style="height: 84px; overflow: hidden; border-radius: 6px; margin-bottom: 4px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 1.8rem;">🐾</span>`}
              </div>
              <div style="font-size: 0.78rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.68rem; color: ${color};">${c.hp ? `HP ${c.hp}` : '寶可夢'}</div>
              <div class="dawn-picked-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #ec4899; color: #fff; font-size: 0.62rem; font-weight: bold; padding: 2px 5px; border-radius: 4px;">✓ 已選</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  body.innerHTML = `
    ${renderGroup('basicId', '① 【基礎】寶可夢', '#38bdf8', basics)}
    ${renderGroup('stage1Id', '② 【1階進化】寶可夢', '#fbbf24', stage1s)}
    ${renderGroup('stage2Id', '③ 【2階進化】寶可夢', '#f472b6', stage2s)}
  `;

  updateDawnUI();
  modal.classList.add('active');
}

function selectDawnTarget(stageKey, cId) {
  if (!searchModalState.dawnSelection) return;
  searchModalState.dawnSelection[stageKey] = (searchModalState.dawnSelection[stageKey] === cId) ? null : cId;
  updateDawnUI();
}

function updateDawnUI() {
  const sel = searchModalState.dawnSelection || {};
  ['basicId', 'stage1Id', 'stage2Id'].forEach(key => {
    const grid = document.getElementById(`dawn-grid-${key}`);
    if (!grid) return;
    grid.querySelectorAll(`.dawn-item-${key}`).forEach(el => {
      const cId = el.id.replace(`dawn-${key}-`, '');
      const isSelected = sel[key] === cId;
      el.style.borderColor = isSelected ? '#ec4899' : '#334155';
      el.style.background = isSelected ? 'rgba(236, 72, 153, 0.18)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(236, 72, 153, 0.6)' : 'none';
      const badge = el.querySelector('.dawn-picked-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  });

  const count = [sel.basicId, sel.stage1Id, sel.stage2Id].filter(Boolean).length;
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.className = 'btn btn-warning';
    confirmBtn.style.background = 'linear-gradient(135deg, #ec4899, #db2777)';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = count > 0
      ? `🌟 確認將已選 ${count} 張寶可夢加入手牌並重洗牌庫`
      : `🌟 確認不拿取並重洗牌庫`;
    confirmBtn.onclick = confirmDawnAction;
  }
}

function confirmDawnAction() {
  const sel = searchModalState.dawnSelection || {};
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    basicId: sel.basicId || null,
    stage1Id: sel.stage1Id || null,
    stage2Id: sel.stage2Id || null
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_supporter', payload);
}

function openFirebreatherModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const isBasicFireEnergy = (c) =>
    c.supertype === 'energy' &&
    !(c.subtypes && c.subtypes.includes('Special')) &&
    (c.energyType === 'Fire' || (c.name && c.name.includes('火')));

  const fireEnergies = (player.deckCards || []).filter(isBasicFireEnergy);

  searchModalState = {
    mode: 'firebreather',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: []
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🔥 吹火人：從牌庫選擇最多 7 張「基本【火】能量」`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; flex-wrap: wrap; gap: 8px;">
        <span style="font-weight: 800; font-size: 1rem; color: #f87171;">請選擇要加入手牌的「基本火能量」卡（最多 7 張）</span>
        <div style="display: flex; align-items: center; gap: 8px;">
          ${fireEnergies.length > 0 ? `<button type="button" class="btn btn-secondary btn-sm" onclick="selectAllFirebreatherTargets()">⚡ 一鍵全選 (最多7張)</button>` : ''}
          <span id="fb-target-count-badge" style="background: #991b1b; color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 0.85rem; font-weight: bold;">
            已選擇 0 / 7 張（牌庫共 ${fireEnergies.length} 張）
          </span>
        </div>
      </div>
      ${fireEnergies.length === 0 ? `
        <div style="padding: 16px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center; font-size: 0.9rem;">
          ⚠️ 牌庫中目前沒有「基本火能量」卡（確認後將直接重洗牌庫）
        </div>
      ` : `
        <div id="fb-deck-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 280px; overflow-y: auto; padding: 4px;">
          ${fireEnergies.map(c => `
            <div class="ub-card-choice fb-target-item" id="fb-target-${c.instanceId}" onclick="toggleFirebreatherTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center; transition: all 0.2s ease; user-select: none;">
              <div style="height: 100px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">🔥</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #f87171;">基本火能量</div>
              <div class="fb-target-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #ef4444; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 加入手牌</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updateFirebreatherUI();
  modal.classList.add('active');
}

function toggleFirebreatherTarget(cId) {
  const arr = searchModalState.selectedTargetIds;
  const idx = arr.indexOf(cId);
  if (idx !== -1) {
    arr.splice(idx, 1);
  } else {
    if (arr.length >= 7) {
      arr.shift();
    }
    arr.push(cId);
  }
  updateFirebreatherUI();
}

function selectAllFirebreatherTargets() {
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  const isBasicFireEnergy = (c) =>
    c.supertype === 'energy' &&
    !(c.subtypes && c.subtypes.includes('Special')) &&
    (c.energyType === 'Fire' || (c.name && c.name.includes('火')));
  const fireEnergies = (player.deckCards || []).filter(isBasicFireEnergy).slice(0, 7);
  searchModalState.selectedTargetIds = fireEnergies.map(c => c.instanceId);
  updateFirebreatherUI();
}

function updateFirebreatherUI() {
  const deckGrid = document.getElementById('fb-deck-grid');
  if (deckGrid) {
    deckGrid.querySelectorAll('.fb-target-item').forEach(el => {
      const cId = el.id.replace('fb-target-', '');
      const isSelected = searchModalState.selectedTargetIds.includes(cId);
      el.style.borderColor = isSelected ? '#ef4444' : '#334155';
      el.style.background = isSelected ? 'rgba(239, 68, 68, 0.18)' : '#0f172a';
      el.style.boxShadow = isSelected ? '0 0 12px rgba(239, 68, 68, 0.6)' : 'none';
      const badge = el.querySelector('.fb-target-badge');
      if (badge) badge.style.display = isSelected ? 'block' : 'none';
    });
  }

  const badge = document.getElementById('fb-target-count-badge');
  if (badge) {
    const player = currentGameState ? currentGameState.players[currentPlayerIndex] : null;
    const total = player && player.deckCards ? player.deckCards.filter(c => c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special')) && (c.energyType === 'Fire' || (c.name && c.name.includes('火')))).length : 0;
    badge.textContent = `已選擇 ${searchModalState.selectedTargetIds.length} / 7 張（牌庫共 ${total} 張）`;
  }

  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const selCount = searchModalState.selectedTargetIds.length;
    confirmBtn.disabled = false;
    confirmBtn.className = 'btn btn-warning';
    confirmBtn.style.background = 'linear-gradient(135deg, #ef4444, #dc2626)';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = selCount > 0
      ? `🔥 確認將 ${selCount} 張「基本火能量」加入手牌並重洗牌庫`
      : `🔥 確認不拿取並重洗牌庫`;
    confirmBtn.onclick = confirmFirebreatherAction;
  }
}

function confirmFirebreatherAction() {
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    targetCardIds: searchModalState.selectedTargetIds
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_supporter', payload);
}

function doPlayBossOrders(cardInstanceId, oppBenchIndex) {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('play_supporter', { cardInstanceId, oppBenchIndex });
}

function doPlaySwitchCard(cardInstanceId, benchIndex) {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('play_item', { cardInstanceId, benchIndex });
}

function doPlayMiraclePatch(cardInstanceId, benchIndex) {
  closeCardActionModal();
  sfx.playCard();
  sendGameAction('play_item', { cardInstanceId, benchIndex });
}

// 好友寶芬 / 好朋友寶芬 Modal：從牌庫選擇最多 2 張 HP≤70 的基礎寶可夢放置於備戰區並重洗牌庫
function openPoffinModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const openSlots = Math.max(0, 5 - (player.bench || []).length);
  if (openSlots === 0) {
    alert('⚠️ 備戰區已滿（上限 5 隻），無法使用好友寶芬！');
    return;
  }
  const maxPick = Math.min(2, openSlots);
  const candidates = (player.deckCards || []).filter(c =>
    c && c.supertype === 'pokemon' && Array.isArray(c.subtypes) && c.subtypes.includes('Basic') &&
    (typeof c.hp === 'number' ? c.hp <= 70 : false)
  );

  searchModalState = {
    mode: 'poffin',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: [],
    poffinMaxPick: maxPick
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🍞 好友寶芬：從牌庫選擇最多 ${maxPick} 張 HP 70 以下基礎寶可夢`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #fbbf24;">請選擇 HP ≤ 70 的【基礎】寶可夢（最多 ${maxPick} 張放置於備戰區）</span>
        <span id="poffin-count-badge" style="background: #b45309; color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 0.85rem; font-weight: bold;">
          已選擇 0 / ${maxPick} 張（牌庫共 ${candidates.length} 張）
        </span>
      </div>
      ${candidates.length === 0 ? `
        <div style="padding: 16px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center;">
          ⚠️ 牌庫中目前沒有 HP 70 以下的基礎寶可夢（確認後將直接重洗牌庫）
        </div>
      ` : `
        <div id="poffin-deck-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 280px; overflow-y: auto; padding: 4px;">
          ${candidates.map(c => `
            <div class="ub-card-choice poffin-item" id="poffin-item-${c.instanceId}" onclick="togglePoffinTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center;">
              <div style="height: 95px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">🐾</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #fbbf24;">HP ${c.hp} 基礎</div>
              <div class="poffin-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #f59e0b; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 放備戰</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updatePoffinUI();
  modal.classList.add('active');
}

function togglePoffinTarget(cId) {
  const arr = searchModalState.selectedTargetIds;
  const maxPick = searchModalState.poffinMaxPick || 2;
  const idx = arr.indexOf(cId);
  if (idx !== -1) arr.splice(idx, 1);
  else {
    if (arr.length >= maxPick) arr.shift();
    arr.push(cId);
  }
  updatePoffinUI();
}

function updatePoffinUI() {
  const maxPick = searchModalState.poffinMaxPick || 2;
  const grid = document.getElementById('poffin-deck-grid');
  if (grid) {
    grid.querySelectorAll('.poffin-item').forEach(el => {
      const cId = el.id.replace('poffin-item-', '');
      const isSel = searchModalState.selectedTargetIds.includes(cId);
      el.style.borderColor = isSel ? '#f59e0b' : '#334155';
      el.style.background = isSel ? 'rgba(245, 158, 11, 0.2)' : '#0f172a';
      const b = el.querySelector('.poffin-badge');
      if (b) b.style.display = isSel ? 'block' : 'none';
    });
  }
  const badge = document.getElementById('poffin-count-badge');
  if (badge) badge.textContent = `已選擇 ${searchModalState.selectedTargetIds.length} / ${maxPick} 張`;
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const cnt = searchModalState.selectedTargetIds.length;
    confirmBtn.disabled = false;
    confirmBtn.className = 'btn btn-warning';
    confirmBtn.style.background = 'linear-gradient(135deg, #f59e0b, #ea580c)';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = cnt > 0
      ? `🍞 確認放置 ${cnt} 隻基礎寶可夢至備戰區並重洗牌庫`
      : `🍞 確認不放置並重洗牌庫`;
    confirmBtn.onclick = confirmPoffinAction;
  }
}

function confirmPoffinAction() {
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    targetCardIds: [...searchModalState.selectedTargetIds]
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_item', payload);
}

// 夜間擔架 Modal：從棄牌區選擇 1 張寶可夢卡或者基本能量卡，給對手看過後加入手牌
function openNightStretcherModal(cardInstanceId) {
  closeCardActionModal();
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const candidates = (player.discard || []).filter(c =>
    c && (c.supertype === 'pokemon' || (c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special'))))
  );
  if (candidates.length === 0) {
    alert('⚠️ 棄牌區中沒有寶可夢卡或基本能量卡，無法使用夜間擔架！');
    return;
  }

  searchModalState = {
    mode: 'night_stretcher',
    cardInstanceId,
    selectedDiscardIds: [],
    selectedTargetId: candidates.length === 1 ? candidates[0].instanceId : null,
    selectedTargetIds: []
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🛏️ 夜間擔架：從棄牌區選擇 1 張寶可夢或基本能量加入手牌`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="font-weight: 800; font-size: 1rem; color: #22d3ee; margin-bottom: 10px;">
        請從棄牌區選擇 1 張「寶可夢卡」或「基本能量卡」（共 ${candidates.length} 張可回收）
      </div>
      <div id="ns-discard-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 280px; overflow-y: auto; padding: 4px;">
        ${candidates.map(c => `
          <div class="ub-card-choice ns-item" id="ns-item-${c.instanceId}" onclick="selectNightStretcherTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center;">
            <div style="height: 95px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
              <span style="font-size: 2rem;">${c.supertype === 'energy' ? '⚡' : '🐾'}</span>
            </div>
            <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc;">${c.name}</div>
            <div style="font-size: 0.7rem; color: #22d3ee;">${c.supertype === 'energy' ? '基本能量卡' : '寶可夢卡'}</div>
            <div class="ns-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #06b6d4; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 回收</div>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  updateNightStretcherUI();
  modal.classList.add('active');
}

function selectNightStretcherTarget(cId) {
  searchModalState.selectedTargetId = cId;
  updateNightStretcherUI();
}

function updateNightStretcherUI() {
  const grid = document.getElementById('ns-discard-grid');
  if (grid) {
    grid.querySelectorAll('.ns-item').forEach(el => {
      const cId = el.id.replace('ns-item-', '');
      const isSel = searchModalState.selectedTargetId === cId;
      el.style.borderColor = isSel ? '#06b6d4' : '#334155';
      el.style.background = isSel ? 'rgba(6, 182, 212, 0.2)' : '#0f172a';
      const b = el.querySelector('.ns-badge');
      if (b) b.style.display = isSel ? 'block' : 'none';
    });
  }
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const ready = Boolean(searchModalState.selectedTargetId);
    confirmBtn.disabled = !ready;
    confirmBtn.className = ready ? 'btn btn-primary' : 'btn btn-secondary';
    confirmBtn.style.background = ready ? 'linear-gradient(135deg, #06b6d4, #0284c7)' : '#475569';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = ready ? '🛏️ 確認回收該卡牌加入手牌' : '請選擇 1 張要回收的寶可夢或基本能量';
    confirmBtn.onclick = ready ? confirmNightStretcherAction : null;
  }
}

function confirmNightStretcherAction() {
  const payload = {
    cardInstanceId: searchModalState.cardInstanceId,
    targetCardId: searchModalState.selectedTargetId
  };
  sfx.playCard();
  closeCardSelectionModal();
  sendGameAction('play_item', payload);
}

// 熔蟻獸 招式【舔舔捕捉】選牌 Modal：從牌庫選擇【火】寶可夢與「基本火能量」合計最多 3 張
function openLickCatchModal(attackIndex) {
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const isEligible = (c) =>
    (c.supertype === 'pokemon' && Array.isArray(c.types) && c.types.includes('Fire')) ||
    (c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special')) && (c.energyType === 'Fire' || (c.name && c.name.includes('火'))));
  const candidates = (player.deckCards || []).filter(isEligible);

  searchModalState = {
    mode: 'lick_catch',
    cardInstanceId: null,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: [],
    lickCatchAttackIndex: attackIndex
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `👅 熔蟻獸【舔舔捕捉】：選取火寶可夢與基本火能量（合計最多 3 張）`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.7); border: 1px solid #475569; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <span style="font-weight: 800; font-size: 1rem; color: #fb923c;">請選擇【火】寶可夢或「基本火能量」（合計最多 3 張）</span>
        <span id="lc-count-badge" style="background: #c2410c; color: #fff; padding: 3px 10px; border-radius: 999px; font-size: 0.85rem; font-weight: bold;">
          已選擇 0 / 3 張（牌庫共 ${candidates.length} 張）
        </span>
      </div>
      ${candidates.length === 0 ? `
        <div style="padding: 16px; background: #1e293b; border-radius: 8px; color: #94a3b8; text-align: center;">
          ⚠️ 牌庫中目前沒有【火】寶可夢或「基本火能量」（確認後將重洗牌庫並結束回合）
        </div>
      ` : `
        <div id="lc-deck-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; max-height: 280px; overflow-y: auto; padding: 4px;">
          ${candidates.map(c => `
            <div class="ub-card-choice lc-item" id="lc-item-${c.instanceId}" onclick="toggleLickCatchTarget('${c.instanceId}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 6px; text-align: center;">
              <div style="height: 95px; overflow: hidden; border-radius: 6px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; background: #1e293b;">
                ${c.imageUrl ? `<img src="${c.imageUrl}" style="max-height: 100%; max-width: 100%; object-fit: contain;">` : `<span style="font-size: 2rem;">${c.supertype === 'energy' ? '🔥' : '🐾'}</span>`}
              </div>
              <div style="font-size: 0.8rem; font-weight: bold; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${c.name}</div>
              <div style="font-size: 0.7rem; color: #fb923c;">${c.supertype === 'energy' ? '基本火能量' : `火寶可夢 HP ${c.hp || ''}`}</div>
              <div class="lc-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #f97316; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 加入手牌</div>
            </div>
          `).join('')}
        </div>
      `}
    </div>
  `;

  updateLickCatchUI();
  modal.classList.add('active');
}

function toggleLickCatchTarget(cId) {
  const arr = searchModalState.selectedTargetIds;
  const idx = arr.indexOf(cId);
  if (idx !== -1) arr.splice(idx, 1);
  else {
    if (arr.length >= 3) arr.shift();
    arr.push(cId);
  }
  updateLickCatchUI();
}

function updateLickCatchUI() {
  const grid = document.getElementById('lc-deck-grid');
  if (grid) {
    grid.querySelectorAll('.lc-item').forEach(el => {
      const cId = el.id.replace('lc-item-', '');
      const isSel = searchModalState.selectedTargetIds.includes(cId);
      el.style.borderColor = isSel ? '#f97316' : '#334155';
      el.style.background = isSel ? 'rgba(249, 115, 22, 0.2)' : '#0f172a';
      const b = el.querySelector('.lc-badge');
      if (b) b.style.display = isSel ? 'block' : 'none';
    });
  }
  const badge = document.getElementById('lc-count-badge');
  if (badge) {
    badge.textContent = `已選擇 ${searchModalState.selectedTargetIds.length} / 3 張`;
  }
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    const cnt = searchModalState.selectedTargetIds.length;
    confirmBtn.disabled = false;
    confirmBtn.className = 'btn btn-warning';
    confirmBtn.style.background = 'linear-gradient(135deg, #f97316, #dc2626)';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = cnt > 0
      ? `👅 確認發動【舔舔捕捉】加入 ${cnt} 張手牌並重洗牌庫`
      : `👅 確認發動【舔舔捕捉】不拿取並重洗牌庫`;
    confirmBtn.onclick = confirmLickCatchAction;
  }
}

function confirmLickCatchAction() {
  const attackIndex = searchModalState.lickCatchAttackIndex || 0;
  const targetCardIds = [...searchModalState.selectedTargetIds];
  const attackBtn = document.getElementById('btn-action-attack');
  if (attackBtn) {
    attackBtn.disabled = true;
    attackBtn.style.opacity = '0.5';
  }
  sfx.playAttack();
  closeCardSelectionModal();
  sendGameAction('attack', { attackIndex, targetCardIds });
}

// 超級噴火龍Xex 招式【烈獄狂火X】選牌 Modal：丟棄場上寶可夢身上任意數量的【火】能量卡，每張造成 90 點傷害
function openInfernoXModal(attackIndex) {
  if (!currentGameState) return;
  const player = currentGameState.players[currentPlayerIndex];
  if (!player) return;

  const fireEnergiesOnField = [];
  const collect = (mon, slot, slotLabel) => {
    if (!mon || !Array.isArray(mon.attachedEnergy)) return;
    mon.attachedEnergy.forEach((e, idx) => {
      if (getEnergyType(e) === 'Fire') {
        fireEnergiesOnField.push({
          key: `${slot}::${e.instanceId}`,
          slot,
          slotLabel,
          monName: mon.name,
          energyId: e.instanceId,
          energyName: e.name || '基本火能量'
        });
      }
    });
  };
  collect(player.active, 'active', '戰鬥場');
  (player.bench || []).forEach((b, i) => collect(b, i, `備戰區 ${i + 1}`));

  searchModalState = {
    mode: 'inferno_x',
    cardInstanceId: null,
    selectedDiscardIds: [],
    selectedTargetId: null,
    selectedTargetIds: [],
    infernoAttackIndex: attackIndex,
    infernoPool: fireEnergiesOnField,
    infernoSelectedKeys: fireEnergiesOnField.map(x => x.key) // 預設全選方便快速爆發，可自由取消
  };

  const modal = document.getElementById('card-selection-modal');
  const title = document.getElementById('card-selection-modal-title');
  const body = document.getElementById('card-selection-modal-body');
  if (!modal || !title || !body) return;

  title.innerHTML = `🔥 超級噴火龍Xex【烈獄狂火X】：選擇要丟棄的場上【火】能量`;

  body.innerHTML = `
    <div style="background: rgba(30, 41, 59, 0.75); border: 1px solid #ef4444; border-radius: 12px; padding: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; flex-wrap: wrap; gap: 8px;">
        <span style="font-weight: 800; font-size: 1rem; color: #f87171;">丟棄自己場上任意數量的【火】能量（每張 × 90 傷害）</span>
        <div style="display: flex; gap: 6px; align-items: center;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="selectAllInfernoX(true)">🔥 全選</button>
          <button type="button" class="btn btn-secondary btn-sm" onclick="selectAllInfernoX(false)">清除</button>
          <span id="ix-dmg-badge" style="background: #dc2626; color: #fff; padding: 4px 12px; border-radius: 999px; font-size: 0.9rem; font-weight: 800;"></span>
        </div>
      </div>
      <div id="ix-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(135px, 1fr)); gap: 10px; max-height: 280px; overflow-y: auto; padding: 4px;">
        ${fireEnergiesOnField.map(item => `
          <div class="ub-card-choice ix-item" id="ix-item-${item.key}" onclick="toggleInfernoXItem('${item.key}')" style="cursor: pointer; position: relative; border-radius: 8px; border: 2px solid #334155; background: #0f172a; padding: 10px 8px; text-align: center; user-select: none;">
            <div style="font-size: 1.8rem; margin-bottom: 4px;">🔥</div>
            <div style="font-size: 0.75rem; color: #fbbf24; font-weight: bold;">${item.slotLabel}</div>
            <div style="font-size: 0.85rem; font-weight: 800; color: #f8fafc;">${item.monName}</div>
            <div style="font-size: 0.72rem; color: #fca5a5;">${item.energyName}</div>
            <div class="ix-badge" style="display: none; position: absolute; top: 4px; right: 4px; background: #ef4444; color: #fff; font-size: 0.65rem; font-weight: bold; padding: 2px 6px; border-radius: 4px;">✓ 丟棄 (+90)</div>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  updateInfernoXUI();
  modal.classList.add('active');
}

function toggleInfernoXItem(key) {
  const arr = searchModalState.infernoSelectedKeys || [];
  const idx = arr.indexOf(key);
  if (idx !== -1) arr.splice(idx, 1);
  else arr.push(key);
  updateInfernoXUI();
}

function selectAllInfernoX(all) {
  searchModalState.infernoSelectedKeys = all ? (searchModalState.infernoPool || []).map(x => x.key) : [];
  updateInfernoXUI();
}

function updateInfernoXUI() {
  const sel = searchModalState.infernoSelectedKeys || [];
  const grid = document.getElementById('ix-grid');
  if (grid) {
    grid.querySelectorAll('.ix-item').forEach(el => {
      const key = el.id.replace('ix-item-', '');
      const isSel = sel.includes(key);
      el.style.borderColor = isSel ? '#ef4444' : '#334155';
      el.style.background = isSel ? 'rgba(239, 68, 68, 0.22)' : '#0f172a';
      el.style.boxShadow = isSel ? '0 0 12px rgba(239, 68, 68, 0.55)' : 'none';
      const b = el.querySelector('.ix-badge');
      if (b) b.style.display = isSel ? 'block' : 'none';
    });
  }
  const dmg = sel.length * 90;
  const badge = document.getElementById('ix-dmg-badge');
  if (badge) badge.textContent = `丟棄 ${sel.length} 張 → 傷害 ${dmg} 點`;
  const confirmBtn = document.getElementById('card-selection-confirm-btn');
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.className = 'btn btn-warning';
    confirmBtn.style.background = 'linear-gradient(135deg, #ef4444, #b91c1c)';
    confirmBtn.style.color = '#fff';
    confirmBtn.textContent = `🔥 確認丟棄 ${sel.length} 張【火】能量，發動烈獄狂火X（${dmg} 點傷害）`;
    confirmBtn.onclick = confirmInfernoXAction;
  }
}

function confirmInfernoXAction() {
  const attackIndex = searchModalState.infernoAttackIndex || 0;
  const selKeys = new Set(searchModalState.infernoSelectedKeys || []);
  const discardFireSelections = (searchModalState.infernoPool || [])
    .filter(x => selKeys.has(x.key))
    .map(x => ({ slot: x.slot, energyId: x.energyId }));
  const attackBtn = document.getElementById('btn-action-attack');
  if (attackBtn) {
    attackBtn.disabled = true;
    attackBtn.style.opacity = '0.5';
  }
  sfx.playAttack();
  closeCardSelectionModal();
  sendGameAction('attack', { attackIndex, discardFireSelections });
}

// Attacks Modal
function openAttackChoiceModal() {
  closeCardActionModal();
  if (!currentGameState || currentGameState.status === 'finished') return;
  if (currentGameState.activePlayerIndex !== currentPlayerIndex) {
    alert('目前非您的回合，請等待對手行動！');
    return;
  }
  if (currentGameState.turnNumber === 1) {
    alert('規則限制：先攻第一回合不能使出招式！');
    return;
  }
  const player = currentGameState.players[currentPlayerIndex];
  if (player.turnFlags && player.turnFlags.attacked) {
    alert('每回合只能使出 1 次招式，使出招式後回合即結束！');
    return;
  }
  if (!player.active) return;

  const attacks = player.active.attacks || [];
  const attachedEnergies = player.active.attachedEnergy || [];
  const listEl = document.getElementById('attack-choices-list');
  const modal = document.getElementById('attack-modal');
  if (!listEl || !modal) return;

  listEl.innerHTML = '';
  attacks.forEach((at, idx) => {
    const check = checkEnergyCost(at.cost, attachedEnergies);
    const costZh = (at.cost || []).map(formatEnergyType).join('、');
    const missingZh = (check.missing || []).map(formatEnergyType).join('、');

    const btn = document.createElement('button');
    btn.style.width = '100%';
    btn.style.textAlign = 'left';
    btn.style.display = 'flex';
    btn.style.justifyContent = 'space-between';
    btn.style.alignItems = 'center';
    btn.style.padding = '12px 16px';
    btn.style.borderRadius = '8px';
    btn.style.marginBottom = '8px';

    if (check.canPay) {
      btn.className = 'btn btn-accent';
      btn.innerHTML = `
        <div>
          <div style="font-size: 1rem; font-weight: bold;">${at.name} <span style="font-size: 0.85rem; color: #fde68a;">[${costZh || '無需求'}]</span></div>
          <div style="font-size: 0.75rem; color: #a7f3d0; margin-top: 2px;">⚡ 能量條件已滿足（身上已有 ${attachedEnergies.length} 個能量）</div>
        </div>
        <span style="font-weight: 800; color: #dc2626; font-size: 1.1rem;">${at.damage || 0} 點傷害</span>
      `;
      btn.onclick = () => {
        modal.classList.remove('active');
        if (at.name === '舔舔捕捉') {
          openLickCatchModal(idx);
          return;
        }
        if (at.name === '烈獄狂火X') {
          openInfernoXModal(idx);
          return;
        }
        btn.disabled = true;
        const attackBtn = document.getElementById('btn-action-attack');
        if (attackBtn) {
          attackBtn.disabled = true;
          attackBtn.style.opacity = '0.5';
        }
        sfx.playAttack();
        sendGameAction('attack', { attackIndex: idx });
      };
    } else {
      btn.className = 'btn btn-secondary';
      btn.style.opacity = '0.55';
      btn.style.cursor = 'not-allowed';
      btn.innerHTML = `
        <div>
          <div style="font-size: 1rem; font-weight: bold; color: #94a3b8;">${at.name} <span style="font-size: 0.85rem; color: #cbd5e1;">[${costZh || '無需求'}]</span></div>
          <div style="font-size: 0.75rem; color: #f87171; margin-top: 2px;">🔒 尚未滿足啟動條件（缺少：${missingZh}）</div>
        </div>
        <span style="font-weight: 800; color: #94a3b8; font-size: 1.1rem;">${at.damage || 0} 點傷害</span>
      `;
      btn.onclick = () => {
        alert(`❌【尚未達到招式啟動條件】

招式「${at.name}」需要能量：[${costZh}]
目前身上僅附加：[${attachedEnergies.map(e => formatEnergyType(getEnergyType(e))).join('、') || '無'}]
尚缺少：[${missingZh}]

請在戰鬥回合中先將對應能量卡附加到此寶可夢身上！`);
      };
    }
    listEl.appendChild(btn);
  });

  modal.classList.add('active');
}

// Direct Mouse Retreat Selection (點擊備戰區寶可夢直接撤退替換)
function openRetreatChoiceModal() {
  closeCardActionModal();
  if (isRetreatSelectionMode) {
    cancelRetreatSelection();
    return;
  }
  if (!currentGameState || currentGameState.status === 'finished') return;
  if (currentGameState.activePlayerIndex !== currentPlayerIndex) {
    alert('目前非您的回合，請等待對手行動！');
    return;
  }

  const player = currentGameState.players[currentPlayerIndex];
  if (player.turnFlags && (player.turnFlags.retreated || player.turnFlags.retreatedThisTurn)) {
    alert('每回合只能撤退 1 次！');
    return;
  }
  if (!player.active) return;
  if (!player.bench || player.bench.length === 0) {
    alert('備戰區沒有寶可夢可以替換！');
    return;
  }

  let retreatCost = typeof player.active.retreatCost === 'number' ? player.active.retreatCost : 1;
  if (player.active.attachedTool && (player.active.attachedTool.id === 'air_balloon' || (player.active.attachedTool.name && player.active.attachedTool.name.includes('氣球')))) {
    retreatCost = Math.max(0, retreatCost - 2);
  }
  const attachedCount = (player.active.attachedEnergy || []).length;
  if (attachedCount < retreatCost) {
    alert(`撤退需要 ${retreatCost} 個能量，目前只有 ${attachedCount} 個能量！`);
    return;
  }

  isRetreatSelectionMode = true;
  const playerBenchRow = document.getElementById('player-bench-row');
  if (playerBenchRow) {
    const slots = playerBenchRow.querySelectorAll('.bench-card-slot');
    slots.forEach((slotEl, idx) => {
      if (player.bench[idx]) {
        slotEl.classList.add('retreat-target-highlight');
      }
    });
  }

  const retreatBtn = document.getElementById('btn-action-retreat');
  if (retreatBtn) {
    retreatBtn.textContent = '❌ 取消撤退';
    retreatBtn.classList.remove('btn-secondary');
    retreatBtn.classList.add('btn-danger');
  }

  const activeLabel = document.getElementById('battle-current-player-label');
  if (activeLabel) {
    activeLabel.textContent = '🏃 請用滑鼠直接點選備戰區要換上戰鬥場的寶可夢！';
    activeLabel.style.color = '#38bdf8';
  }
}

function cancelRetreatSelection() {
  isRetreatSelectionMode = false;
  const playerBenchRow = document.getElementById('player-bench-row');
  if (playerBenchRow) {
    playerBenchRow.querySelectorAll('.bench-card-slot').forEach(slotEl => {
      slotEl.classList.remove('retreat-target-highlight');
    });
  }
  if (currentGameState) {
    renderGameState(currentGameState);
  }
}

function confirmDirectRetreat(benchIndex) {
  isRetreatSelectionMode = false;
  const playerBenchRow = document.getElementById('player-bench-row');
  if (playerBenchRow) {
    playerBenchRow.querySelectorAll('.bench-card-slot').forEach(slotEl => {
      slotEl.classList.remove('retreat-target-highlight');
    });
  }
  sfx.playCard();
  sendGameAction('retreat', { benchIndex });
}

// Game Over Modal
function showGameOverModal(state) {
  const modal = document.getElementById('game-over-modal');
  const title = document.getElementById('game-over-title');
  const reason = document.getElementById('game-over-reason');
  const icon = document.getElementById('game-over-icon');
  if (!modal) return;

  const isWinner = state.winner === currentPlayerIndex;
  if (title) title.textContent = isWinner ? '🎉 對戰獲勝！' : '💀 對戰敗北';
  if (title) title.style.color = isWinner ? '#34d399' : '#f87171';
  if (icon) icon.textContent = isWinner ? '🏆' : '💀';
  if (reason) reason.textContent = state.winReason || (isWinner ? '您贏得了這場比賽！' : '很遺憾，對手獲得了勝利。');

  modal.classList.add('active');
  if (isWinner) sfx.playFanfare();
}

// Event Bindings
document.addEventListener('DOMContentLoaded', () => {
  const startBtn = document.getElementById('start-game-btn');
  if (startBtn) startBtn.addEventListener('click', startGame);

  const endTurnBtn = document.getElementById('btn-action-end-turn');
  if (endTurnBtn) endTurnBtn.addEventListener('click', () => {
    sfx.playCard();
    sendGameAction('end_turn');
  });

  const attackBtn = document.getElementById('btn-action-attack');
  if (attackBtn) attackBtn.addEventListener('click', openAttackChoiceModal);

  const retreatBtn = document.getElementById('btn-action-retreat');
  if (retreatBtn) retreatBtn.addEventListener('click', openRetreatChoiceModal);

  const rulesBtn = document.getElementById('btn-action-rules');
  const rulesModal = document.getElementById('rules-modal');
  const closeRulesBtn = document.getElementById('close-rules-modal-btn');
  if (rulesBtn) rulesBtn.addEventListener('click', () => rulesModal.classList.add('active'));
  if (closeRulesBtn) closeRulesBtn.addEventListener('click', () => rulesModal.classList.remove('active'));

  const closeAttackBtn = document.getElementById('close-attack-modal-btn');
  if (closeAttackBtn) closeAttackBtn.addEventListener('click', () => {
    document.getElementById('attack-modal').classList.remove('active');
  });

  const surrenderBtn = document.getElementById('surrender-btn');
  if (surrenderBtn) surrenderBtn.addEventListener('click', () => {
    if (confirm('確定要離開並退出當前對戰嗎？')) {
      stopBattlePolling();
      resetP2PSession();
      currentGameId = null;
      currentGameState = null;
      switchView('view-decks');
    }
  });

  const gameOverBackBtn = document.getElementById('game-over-back-btn');
  if (gameOverBackBtn) gameOverBackBtn.addEventListener('click', () => {
    stopBattlePolling();
    document.getElementById('game-over-modal').classList.remove('active');
    switchView('view-decks');
  });

  // Mode Selection Cards & Online Room Handlers
async function createOnlineRoom() {
  const token = localStorage.getItem('ptcg_token');
  const deckSlot = parseInt(document.getElementById('match-player-deck-select').value, 10) || 1;
  const btn = document.getElementById('btn-do-create-room');
  const infoBox = document.getElementById('room-created-info');
  const displayCode = document.getElementById('display-room-code');
  const qrImg = document.getElementById('room-qr-img');

  btn.disabled = true;
  btn.textContent = '建立房間中...';

  try {
    let roomCode = String(Math.floor(1000 + Math.random() * 9000));

    try {
      const res = await fetch('/api/rooms/create', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ deckSlot })
      });
      const data = await res.json();
      if (data && data.success && data.roomCode) {
        roomCode = data.roomCode;
      }
    } catch (e) {
      console.warn('Backend room create fallback, using local roomCode:', roomCode);
    }

    currentHostedRoomCode = roomCode;
    displayCode.textContent = roomCode;

    // Direct Join Link (works on same wifi / internet; 附帶版本號強制繞過 iPad Safari HTML 快取)
    const joinUrl = `${window.location.origin}${window.location.pathname}?room=${roomCode}&v=20261211_01`;
    qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&data=${encodeURIComponent(joinUrl)}`;

    infoBox.style.display = 'block';
    btn.style.display = 'none';

    // 1. Initialize WebRTC P2P Host (PeerJS) for cross-device Internet play
    initP2PHost(roomCode, deckSlot);

    // 2. Connect WebSocket / polling to wait (for local backend server)
    initRoomWait(roomCode);
  } catch (err) {
    console.error('createOnlineRoom error:', err);
    alert('建立房間發生錯誤，請稍後再試！');
    btn.disabled = false;
    btn.textContent = '⚡ 建立對戰房間並產生代號與 QR 碼';
  }
}

function initP2PHost(roomCode, hostDeckSlot) {
  if (typeof Peer === 'undefined') {
    console.warn('PeerJS library not loaded');
    return;
  }
  try {
    resetP2PSession();
    p2pRoomCode = roomCode;
    isP2PHost = true;
    const peerId = `ptcg-room-${roomCode}`;
    p2pPeer = new Peer(peerId, {
      debug: 1,
      config: {
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' }
        ]
      }
    });

    p2pPeer.on('open', (id) => {
      console.log('PeerJS P2P Host opened successfully with ID:', id);
    });

    p2pPeer.on('connection', (conn) => {
      console.log('Opponent connected to P2P Host:', conn.peer);
      p2pConnection = conn;
      isP2PHost = true;
      p2pRoomCode = roomCode;
      updateP2PStatusUI('🟢 P2P 已連線（房主）', '#34d399');
      startP2PHeartbeat();

      conn.on('close', () => {
        conn._p2pClosed = true;
        if (p2pConnection !== conn) return;
        updateP2PStatusUI('🟡 對手連線中斷，等待重連...', '#fbbf24');
      });

      conn.on('data', (raw) => {
        try {
          const data = p2pDecodeIncoming(raw);
          if (!data || typeof data !== 'object') return;
          if (data.type === 'ping') {
            p2pSendSafe(conn, { type: 'pong', ts: data.ts });
            return;
          }
          if (data.type === 'pong') {
            updateP2PStatusUI('🟢 P2P 連線穩定（房主）', '#34d399');
            return;
          }
          if (data.type === 'rejoin' || data.type === 'sync_request') {
            if (p2pGame && p2pGame.id === currentGameId) {
              p2pSendSafe(conn, {
                type: 'state',
                gameId: p2pGame.id,
                forPlayerIndex: 1,
                stateSeq: p2pStateSeq,
                state: stripStateForP2P(p2pGame.getState(1))
              });
              updateP2PStatusUI('🟢 P2P 已重新同步', '#34d399');
            }
            return;
          }
          if (data.type === 'guest_join') {
            // 僅當同一房間代碼的對戰已在進行中才視為斷線重連
            if (p2pGame && currentGameId && currentGameId.startsWith(`p2p_room_${roomCode}_`)) {
              p2pSendSafe(conn, {
                type: 'game_start',
                gameId: currentGameId,
                playerIndex: 1,
                stateSeq: p2pStateSeq,
                state: stripStateForP2P(p2pGame.getState(1))
              });
              return;
            }
            const guestDeckSlot = data.deckSlot || 2;
            const decks = window.getLocalDecks ? window.getLocalDecks() : [];
            const d1 = decks.find(d => d.slot === hostDeckSlot) || decks[0];
            // 優先採用 iPad 端傳來的實際選擇牌組，確保兩邊牌組資料 100% 一致
            const d2 = (data.deckData && Array.isArray(data.deckData.cardEntries) && data.deckData.cardEntries.length > 0)
              ? data.deckData
              : (decks.find(d => d.slot === guestDeckSlot) || decks[1]);
            const gameId = `p2p_room_${roomCode}_${Date.now()}`;

            p2pGame = new window.StandaloneGame(gameId, d1, d2, false);
            p2pStateSeq = 1;

            // Send game_start to Guest (6KB 純字串分片瞬間傳送)
            p2pSendSafe(conn, {
              type: 'game_start',
              gameId,
              playerIndex: 1,
              stateSeq: p2pStateSeq,
              state: stripStateForP2P(p2pGame.getState(1))
            });

            // Transition Host to battle
            onRoomGameStart(gameId, 0, p2pGame.getState(0));
          } else if (data.type === 'action') {
            if (p2pGame) {
              const res = executeP2PAction(p2pGame, 1, data.actionType, data.payload);
              if (res && !res.success) {
                p2pSendSafe(conn, { type: 'error', message: res.message });
                return;
              }
              p2pStateSeq++;
              const stateForGuest = stripStateForP2P(p2pGame.getState(1));
              const stateForHost = p2pGame.getState(0);
              // 優先立刻送回輕量化狀態給 Guest (iPad)，再非同步重繪 Host 畫面
              p2pSendSafe(conn, {
                type: 'state',
                gameId: p2pGame.id,
                forPlayerIndex: 1,
                stateSeq: p2pStateSeq,
                state: stateForGuest
              });
              currentGameState = stateForHost;
              requestAnimationFrame(() => renderGameState(stateForHost));
            }
          }
        } catch (err) {
          console.error('Host P2P data handler error:', err);
          p2pSendSafe(conn, { type: 'error', message: '處理動作時發生錯誤，已自動同步最新盤面' });
          if (p2pGame) {
            p2pSendSafe(conn, {
              type: 'state',
              gameId: p2pGame.id,
              forPlayerIndex: 1,
              stateSeq: p2pStateSeq,
              state: stripStateForP2P(p2pGame.getState(1))
            });
          }
        }
      });
    });

    p2pPeer.on('error', (err) => {
      console.warn('PeerJS Host warning:', err);
    });
  } catch (err) {
    console.warn('initP2PHost exception:', err);
  }
}

function initRoomWait(roomCode) {
  // Ensure WebSocket is active to listen for room update
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/`;
  try {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      socket = new WebSocket(wsUrl);
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: 'wait_room', roomCode }));
      };
      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'game_start' && msg.gameId) {
            onRoomGameStart(msg.gameId, 0);
          } else if (msg.type === 'state') {
            currentGameState = msg.state;
            renderGameState(currentGameState);
          }
        } catch (e) {}
      };
    } else {
      socket.send(JSON.stringify({ type: 'wait_room', roomCode }));
    }
  } catch (e) {}

  // Fast polling fallback: checks every 600ms
  if (roomWaitPollingTimer) clearInterval(roomWaitPollingTimer);
  roomWaitPollingTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/rooms/status/${roomCode}`);
      const data = await res.json();
      if (data.success && data.status === 'playing' && data.gameId) {
        clearInterval(roomWaitPollingTimer);
        roomWaitPollingTimer = null;
        onRoomGameStart(data.gameId, 0); // Host is Player 1
      }
    } catch (e) {}
  }, 600);
}

async function joinOnlineRoom(codeToJoin = null) {
  const token = localStorage.getItem('ptcg_token');
  const roomCode = String(codeToJoin || document.getElementById('input-join-room-code').value || '').trim();
  const deckSlot = parseInt(document.getElementById('match-player-deck-select').value, 10) || 1;
  const btn = document.getElementById('btn-do-join-room');

  if (!roomCode) {
    alert('請輸入 4 位數房間代號！');
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.textContent = '連線信令中...';
  }

  // 1. Try P2P WebRTC Connection via PeerJS
  if (typeof Peer !== 'undefined') {
    try {
      if (p2pPeer) {
        try { p2pPeer.destroy(); } catch (e) {}
      }
      p2pPeer = new Peer({
        debug: 1,
        config: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' }
          ]
        }
      });

      p2pRoomCode = roomCode;
      p2pPeer.on('open', () => {
        if (btn) btn.textContent = '正在連向房主...';
        const targetPeerId = `ptcg-room-${roomCode}`;
        const conn = p2pPeer.connect(targetPeerId, { reliable: true, serialization: 'raw' });
        attachGuestP2PConnHandlers(conn, false, roomCode, deckSlot, btn);
      });
      p2pPeer.on('error', (err) => {
        console.warn('Guest PeerJS error event:', err);
        if (btn && !(currentGameId && currentGameId.startsWith('p2p_room_'))) {
          btn.disabled = false;
          btn.textContent = '🚪 輸入代碼加入對戰';
          if (err && err.type === 'peer-unavailable') {
            alert(`找不到房間 #${roomCode}，請確認房主已建立房間且代碼正確！`);
          }
        }
      });
      p2pPeer.on('disconnected', () => {
        if (currentGameId && currentGameId.startsWith('p2p_room_')) {
          updateP2PStatusUI('🟡 信令暫斷，等待恢復...', '#fbbf24');
        }
      });
    } catch (e) {
      console.warn('Guest PeerJS error:', e);
    }
  }

  // 2. Local Backend Server Fallback（僅限本機非靜態站點，避免在 GitHub Pages 上以假遊戲覆蓋真正的 P2P 對戰！）
  const isStaticHost = window.location.hostname.includes('github.io') || window.location.hostname.includes('netlify.app') || window.location.protocol === 'file:';
  if (!isStaticHost) {
    try {
      const res = await fetch('/api/rooms/join', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ roomCode, deckSlot })
      });
      const data = await res.json();

      if (data.success && !(currentGameId && currentGameId.startsWith('p2p_room_'))) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = '🚪 輸入代碼加入對戰';
        }
        onRoomGameStart(data.gameId, 1, data.state);
        return;
      }
    } catch (err) {}
  }

  setTimeout(() => {
    if (btn && btn.disabled) {
      btn.disabled = false;
      btn.textContent = '🚪 輸入代碼加入對戰';
    }
  }, 10000);
}

async function loadOpenRoomsList() {
  const listEl = document.getElementById('open-rooms-list');
  if (!listEl) return;

  try {
    const res = await fetch('/api/rooms');
    const data = await res.json();
    if (!data.success) return;

    listEl.innerHTML = '';
    if (!data.rooms || data.rooms.length === 0) {
      listEl.innerHTML = '<span style="font-size: 0.8rem; color: #64748b;">目前尚無等待中的房間，請在上方輸入代號或建立新房間。</span>';
      return;
    }

    data.rooms.forEach(r => {
      const item = document.createElement('div');
      item.style.display = 'flex';
      item.style.justifyContent = 'space-between';
      item.style.alignItems = 'center';
      item.style.padding = '8px 12px';
      item.style.background = '#1e293b';
      item.style.borderRadius = '6px';
      item.style.border = '1px solid #334155';

      item.innerHTML = `
        <div>
          <strong style="color: #ffcb05;">房間 #${r.roomCode}</strong>
          <span style="font-size: 0.8rem; color: #94a3b8; margin-left: 8px;">房主：${r.hostName}</span>
        </div>
        <button class="btn btn-success btn-sm" onclick="joinOnlineRoom('${r.roomCode}')">加入對戰</button>
      `;
      listEl.appendChild(item);
    });
  } catch (e) {}
}

  // Expose joinOnlineRoom globally for inline onclick buttons
  window.joinOnlineRoom = joinOnlineRoom;

  // Hook up mode selector and online room buttons
  document.querySelectorAll('.mode-card').forEach(card => {
    card.addEventListener('click', () => {
      document.querySelectorAll('.mode-card').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
      const mode = card.getAttribute('data-mode');
      const onlineSec = document.getElementById('online-room-section');
      const pveGroup = document.getElementById('pve-opp-deck-group');

      if (mode === 'online') {
        if (onlineSec) onlineSec.style.display = 'block';
        if (pveGroup) pveGroup.style.display = 'none';
        loadOpenRoomsList();
      } else {
        if (onlineSec) onlineSec.style.display = 'none';
        if (pveGroup) pveGroup.style.display = 'block';
      }
    });
  });

  const tabCreate = document.getElementById('btn-tab-create-room');
  const tabJoin = document.getElementById('btn-tab-join-room');
  const boxCreate = document.getElementById('box-create-room');
  const boxJoin = document.getElementById('box-join-room');

  if (tabCreate && tabJoin) {
    tabCreate.addEventListener('click', () => {
      tabCreate.className = 'btn btn-primary btn-sm';
      tabJoin.className = 'btn btn-secondary btn-sm';
      boxCreate.style.display = 'block';
      boxJoin.style.display = 'none';
    });
    tabJoin.addEventListener('click', () => {
      tabJoin.className = 'btn btn-primary btn-sm';
      tabCreate.className = 'btn btn-secondary btn-sm';
      boxCreate.style.display = 'none';
      boxJoin.style.display = 'block';
      loadOpenRoomsList();
    });
  }

  const btnDoCreate = document.getElementById('btn-do-create-room');
  if (btnDoCreate) btnDoCreate.addEventListener('click', createOnlineRoom);

  const btnDoJoin = document.getElementById('btn-do-join-room');
  if (btnDoJoin) btnDoJoin.addEventListener('click', () => joinOnlineRoom());

  // Check URL params e.g. ?room=5832
  const urlParams = new URLSearchParams(window.location.search);
  const paramRoom = urlParams.get('room');
  if (paramRoom) {
    const onlineCard = document.querySelector('.mode-card[data-mode="online"]');
    if (onlineCard) onlineCard.click();
    if (tabJoin) tabJoin.click();
    const inputCode = document.getElementById('input-join-room-code');
    if (inputCode) inputCode.value = paramRoom;
  }
});

// Expose globally for StandaloneEngine and UI callbacks
window.onRoomGameStart = onRoomGameStart;
window.renderGameState = renderGameState;
window.startBattlePolling = startBattlePolling;
window.stopBattlePolling = stopBattlePolling;
