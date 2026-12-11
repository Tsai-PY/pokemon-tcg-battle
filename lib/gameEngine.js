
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


// lib/gameEngine.js
// Complete PTCG Battle Simulation & Rule Engine

class PTCGGame {
  constructor(id, player1Config, player2Config) {
    this.id = id;
    this.createdAt = new Date().toISOString();
    this.status = 'setup'; // 'setup', 'mulligan', 'active', 'finished'
    this.winner = null;
    this.winReason = '';
    this.turnNumber = 0;
    this.activePlayerIndex = 0; // 0 or 1
    this.firstPlayerIndex = 0; // Who went first
    this.logs = [];

    // Player state structure:
    // { id, name, isAi, deckCards, hand, active, bench, prizes, discard, turnFlags: { energyAttached, supporterPlayed, retreated } }
    this.players = [
      this._initPlayer(player1Config, 0),
      this._initPlayer(player2Config, 1)
    ];

    this.log(`===== 寶可夢紙牌對戰開始 =====`);
    this.log(`玩家 1: ${this.players[0].name} vs 玩家 2: ${this.players[1].name}`);
  }

  log(msg) {
    const entry = {
      timestamp: Date.now(),
      turn: this.turnNumber,
      message: msg
    };
    this.logs.push(entry);
    return entry;
  }

  _initPlayer(config, idx) {
    // Flatten 60-card deck
    const flattened = [];
    let count = 0;
    for (const entry of (config.deck.cardEntries || [])) {
      const cardData = entry.card || require('./cardDb').recognizeOrSynthesizeCard(entry.name);
      const c = parseInt(entry.count, 10) || 1;
      for (let i = 0; i < c; i++) {
        count++;
        flattened.push({
          ...cardData,
          instanceId: `p${idx}_c${count}_${Math.random().toString(36).substring(7)}`,
          attachedEnergy: [],
          attachedTool: null,
          damage: 0,
          turnPlayed: 0
        });
      }
    }

    // Ensure 60 cards
    return {
      index: idx,
      id: config.id || `p_${idx}`,
      name: config.name || `訓練家 ${idx + 1}`,
      isAi: !!config.isAi,
      deck: this._shuffle(flattened),
      hand: [],
      active: null, // { card, attachedEnergy: [], attachedTool: null, damage: 0, turnPlayed: 0 }
      bench: [], // array of up to 5 pokemon
      prizes: [], // 6 prize cards face down
      discard: [], // discard pile
      turnFlags: {
        energyAttached: false,
        supporterPlayed: false,
        retreated: false,
        attacked: false
      }
    };
  }

  _shuffle(array) {
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  /**
   * STEP 1: 對戰準備 (Setup)
   * 1. 洗牌與抽 7 張手牌
   * 2. 檢驗基礎寶可夢 (Mulligan 調度檢查)
   * 3. 放置戰鬥寶可夢與備戰寶可夢
   * 4. 設置 6 張獎賞卡
   * 5. 翻開寶可夢，決定先後攻
   */
  startSetup() {
    this.status = 'setup';

    // 抽7張手牌
    for (const player of this.players) {
      this._dealInitialHand(player);
    }

    // 檢查起手基礎寶可夢：如果一開始任何一方都沒有可以放上戰鬥場的寶可夢，則直接幫雙方重新抽牌開始新的一局
    let attempts = 0;
    while (attempts < 50) {
      const p0HasBasic = this._hasBasicPokemon(this.players[0].hand);
      const p1HasBasic = this._hasBasicPokemon(this.players[1].hand);

      if (p0HasBasic && p1HasBasic) {
        break;
      }

      attempts++;
      if (!p0HasBasic && !p1HasBasic) {
        this.log(`【重新抽牌開局】雙方（${this.players[0].name} 與 ${this.players[1].name}）起手手牌中皆沒有可放上戰鬥場的「基礎寶可夢」！依規則直接為雙方重新洗牌並抽 7 張牌，開始新的一局。`);
      } else if (!p0HasBasic) {
        this.log(`【重新抽牌開局】${this.players[0].name} 起手手牌中沒有可放上戰鬥場的「基礎寶可夢」！依規則直接為雙方重新洗牌並抽 7 張牌，開始新的一局。`);
      } else {
        this.log(`【重新抽牌開局】${this.players[1].name} 起手手牌中沒有可放上戰鬥場的「基礎寶可夢」！依規則直接為雙方重新洗牌並抽 7 張牌，開始新的一局。`);
      }

      // 雙方將手牌洗回牌庫並重新抽 7 張手牌
      for (const player of this.players) {
        player.deck.push(...player.hand);
        player.hand = [];
        player.deck = this._shuffle(player.deck);
        this._dealInitialHand(player);
      }
    }

    // 自動或引導設置初始寶可夢
    for (const player of this.players) {
      const basics = player.hand.filter(c => c.supertype === 'pokemon' && c.subtypes && c.subtypes.includes('Basic'));
      if (basics.length > 0) {
        // First basic goes to Active
        const activeCard = basics[0];
        player.hand = player.hand.filter(c => c.instanceId !== activeCard.instanceId);
        activeCard.turnPlayed = 0;
        player.active = {
          ...activeCard,
          attachedEnergy: [],
          attachedTool: null,
          damage: 0,
          turnPlayed: 0
        };

        // Up to 2 other basics go to Bench automatically for smooth setup
        for (let i = 1; i < Math.min(basics.length, 3); i++) {
          const benchCard = basics[i];
          player.hand = player.hand.filter(c => c.instanceId !== benchCard.instanceId);
          benchCard.turnPlayed = 0;
          player.bench.push({
            ...benchCard,
            attachedEnergy: [],
            attachedTool: null,
            damage: 0,
            turnPlayed: 0
          });
        }
      }

      // 設置 6 張獎賞卡 (從牌庫上方覆蓋抽6張)
      player.prizes = player.deck.splice(0, 6);
    }

    // 決定先後攻 (猜拳 / 擲硬幣)
    const coinFlip = Math.random() < 0.5 ? 0 : 1;
    this.firstPlayerIndex = coinFlip;
    this.activePlayerIndex = coinFlip;
    this.turnNumber = 1;
    this.status = 'active';

    this.log(`【先後攻判定】擲硬幣結果：由 ${this.players[coinFlip].name} 獲得【先攻】！`);
    this.log(`【翻開寶可夢】雙方將場上的寶可夢翻開為正面！`);
    this.log(`雙方各設置了 6 張獎賞卡，對戰正式開始！`);

    // Reset turn flags
    this._resetTurnFlags(this.players[this.activePlayerIndex]);

    // Rule: First player CANNOT draw a card on Turn 1 (先攻玩家第一回合不能抽牌)
    this.log(`【第 1 回合 - ${this.players[this.activePlayerIndex].name}（先攻）】`);
    this.log(`★ 規則限制：先攻第一回合「不能抽牌」、「不能使出招式」、「不能使用支援者卡」、「不能進化」。`);

    return this.getState();
  }

  _dealInitialHand(player) {
    player.hand = player.deck.splice(0, 7);
  }

  _hasBasicPokemon(hand) {
    return hand.some(c => c.supertype === 'pokemon' && c.subtypes && c.subtypes.includes('Basic'));
  }

  _resetTurnFlags(player) {
    player.turnFlags = {
      energyAttached: false,
      supporterPlayed: false,
      retreated: false,
      attacked: false,
      flipTheScriptUsed: false
    };
  }

  /**
   * Start a new turn (includes Pokémon Checkup between turns)
   */
  nextTurn() {
    if (this.status === 'finished') return;

    const endingPlayer = this.players[this.activePlayerIndex];
    // 寶可夢檢查 (Pokémon Checkup): 結算剛結束回合一方的麻痺自動解除，以及雙方戰鬥場的中毒/灼傷/睡眠
    this._processPokemonCheckup(this.activePlayerIndex);
    if (this.status === 'finished') return;

    // 剛結束回合一方的「上個對手回合昏厥」視窗結束
    endingPlayer.koDuringLastOpponentTurn = false;

    this.turnNumber++;
    this.activePlayerIndex = 1 - this.activePlayerIndex;
    const current = this.players[this.activePlayerIndex];
    this._resetTurnFlags(current);

    this.log(`----------------------------------------`);
    this.log(`【第 ${this.turnNumber} 回合】輪到 ${current.name} 的回合！`);

    // Draw 1 card from deck
    if (current.deck.length === 0) {
      // 勝負條件 4: 回合開始時牌庫已無牌可抽
      this.finishGame(1 - this.activePlayerIndex, `對手 ${current.name} 在回合開始時牌庫已無牌可抽（抽牌失敗），判決敗北！`);
      return;
    }

    const drawn = current.deck.shift();
    current.hand.push(drawn);
    this.log(`${current.name} 從牌庫抽了 1 張卡牌（剩餘牌庫：${current.deck.length} 張）。`);
  }

  /**
   * Apply a Special Condition to a Pokémon
   * 規則：中毒與灼傷可疊加；麻痺、睡眠、混亂互不相容（後蓋前）
   */
  _applySpecialCondition(target, condition) {
    if (!target) return;
    if (!Array.isArray(target.statusConditions)) target.statusConditions = [];
    const exclusive = ['paralyzed', 'asleep', 'confused'];
    if (exclusive.includes(condition)) {
      target.statusConditions = target.statusConditions.filter(c => !exclusive.includes(c));
    }
    if (!target.statusConditions.includes(condition)) {
      target.statusConditions.push(condition);
    }
    const labels = {
      poisoned: '☠️ 中毒',
      burned: '🔥 灼傷',
      paralyzed: '⚡ 麻痺',
      asleep: '💤 睡眠',
      confused: '💫 混亂'
    };
    this.log(`✨ 特殊狀態：「${target.name}」陷入了【${labels[condition] || condition}】狀態！`);
  }

  /**
   * Process Pokémon Checkup between turns
   */
  _processPokemonCheckup(endingPlayerIndex) {
    const labels = { poisoned: '中毒', burned: '灼傷', paralyzed: '麻痺', asleep: '睡眠', confused: '混亂' };
    for (let idx = 0; idx < this.players.length; idx++) {
      const owner = this.players[idx];
      const opp = this.players[1 - idx];
      const active = owner.active;
      if (!active || !Array.isArray(active.statusConditions) || active.statusConditions.length === 0) continue;

      // 1. 中毒 (Poison): +10 傷害
      if (active.statusConditions.includes('poisoned')) {
        active.damage = (active.damage || 0) + 10;
        const maxHp = active.hp + (active.maxHpBonus || 0);
        this.log(`☠️【寶可夢檢查】「${active.name}」因中毒受到 10 點持續傷害！（HP: ${Math.max(0, maxHp - active.damage)}/${maxHp}）`);
      }

      // 2. 灼傷 (Burn): +20 傷害，隨後擲硬幣正面則解除
      if (active.statusConditions.includes('burned')) {
        active.damage = (active.damage || 0) + 20;
        const maxHp = active.hp + (active.maxHpBonus || 0);
        this.log(`🔥【寶可夢檢查】「${active.name}」因灼傷受到 20 點持續傷害！（HP: ${Math.max(0, maxHp - active.damage)}/${maxHp}）`);
        if (Math.random() < 0.5) {
          active.statusConditions = active.statusConditions.filter(c => c !== 'burned');
          this.log(`🪙 灼傷擲硬幣為正面！「${active.name}」的灼傷狀態解除了！`);
        } else {
          this.log(`🪙 灼傷擲硬幣為反面，「${active.name}」仍處於灼傷狀態。`);
        }
      }

      // 3. 睡眠 (Asleep): 擲硬幣正面則醒來
      if (active.statusConditions.includes('asleep')) {
        if (Math.random() < 0.5) {
          active.statusConditions = active.statusConditions.filter(c => c !== 'asleep');
          this.log(`🪙 睡眠擲硬幣為正面！「${active.name}」醒來了！`);
        } else {
          this.log(`💤 睡眠擲硬幣為反面，「${active.name}」仍在沉睡中。`);
        }
      }

      // 4. 麻痺 (Paralyzed): 自己回合結束時自動解除
      if (idx === endingPlayerIndex && active.statusConditions.includes('paralyzed')) {
        active.statusConditions = active.statusConditions.filter(c => c !== 'paralyzed');
        this.log(`⚡【寶可夢檢查】${owner.name} 回合結束，「${active.name}」的${labels.paralyzed}狀態自動解除了！`);
      }

      // Check Knock Out from Poison / Burn
      const effectiveMaxHp = active.hp + (active.maxHpBonus || 0);
      if (active.damage >= effectiveMaxHp) {
        this._handleKnockOut(owner, opp, active);
        if (this.status === 'finished') return;
      }
    }
  }

  /**
   * Action: Play Basic Pokémon to Bench (上限 5 隻)
   */
  playBasicToBench(playerIndex, cardInstanceId) {
    const player = this.players[playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };
    if (player.bench.length >= 5) return { success: false, message: '備戰區已滿（上限 5 隻）！' };

    const cardIdx = player.hand.findIndex(c => c.instanceId === cardInstanceId);
    if (cardIdx === -1) return { success: false, message: '手牌中找不到該卡牌' };

    const card = player.hand[cardIdx];
    if (card.supertype !== 'pokemon' || !card.subtypes || !card.subtypes.includes('Basic')) {
      return { success: false, message: '只有「基礎寶可夢」可以直接放置於備戰區！' };
    }

    player.hand.splice(cardIdx, 1);
    const benchPokemon = {
      ...card,
      attachedEnergy: [],
      attachedTool: null,
      damage: 0,
      turnPlayed: this.turnNumber
    };
    player.bench.push(benchPokemon);

    this.log(`${player.name} 將「${card.name}」放置到了備戰區（目前備戰區：${player.bench.length}/5）。`);
    return { success: true };
  }

  /**
   * Action: Evolve Pokémon
   * Rule: Cannot evolve on Turn 1 (both players), and cannot evolve on the turn the Pokémon was put into play.
   */
  evolvePokemon(playerIndex, cardInstanceId, targetSlot) {
    const player = this.players[playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };

    // Cannot evolve on Turn 1 of the game
    if (this.turnNumber <= 2) {
      return { success: false, message: '對戰前兩回合（雙方第一回合）皆不可進行寶可夢進化！' };
    }

    const cardIdx = player.hand.findIndex(c => c.instanceId === cardInstanceId);
    if (cardIdx === -1) return { success: false, message: '手牌中找不到該卡牌' };

    const evoCard = player.hand[cardIdx];
    if (evoCard.supertype !== 'pokemon' || (!evoCard.subtypes.includes('Stage 1') && !evoCard.subtypes.includes('Stage 2'))) {
      return { success: false, message: '該卡牌不是進化寶可夢！' };
    }

    // Find target in Active or Bench
    let target = null;
    let isBench = false;
    let benchIdx = -1;

    if (targetSlot === 'active') {
      target = player.active;
    } else if (typeof targetSlot === 'number' && player.bench[targetSlot]) {
      target = player.bench[targetSlot];
      isBench = true;
      benchIdx = targetSlot;
    }

    if (!target) return { success: false, message: '找不到目標寶可夢' };

    // Check if target was played this turn
    if (target.turnPlayed === this.turnNumber) {
      return { success: false, message: `剛下場的寶可夢「${target.name}」當回合不可進化！` };
    }

    // Check evolution matching
    if (evoCard.evolvesFrom && target.name !== evoCard.evolvesFrom) {
      return { success: false, message: `「${evoCard.name}」需要由「${evoCard.evolvesFrom}」進化，無法疊在「${target.name}」上！` };
    }

    // Execute evolution: Retain damage, energy, tool
    player.hand.splice(cardIdx, 1);
    const prevName = target.name;
    const evolvedObj = {
      ...evoCard,
      attachedEnergy: target.attachedEnergy || [],
      attachedTool: target.attachedTool || null,
      damage: target.damage || 0,
      statusConditions: [],
      turnPlayed: this.turnNumber,
      underlyingCards: [...(target.underlyingCards || []), target]
    };

    if (isBench) {
      player.bench[benchIdx] = evolvedObj;
    } else {
      player.active = evolvedObj;
    }

    this.log(`✨ 進化成功！${player.name} 的「${prevName}」成功進化為「${evoCard.name}」！（HP: ${evoCard.hp}）`);

    // Check Evolution Abilities (e.g. 噴火龍ex 煉獄支配)
    if (evoCard.id === 'charizard_ex') {
      // Find up to 3 fire energy from deck and attach
      const fireEnergies = player.deck.filter(c => c.supertype === 'energy' && c.energyType === 'Fire').slice(0, 3);
      if (fireEnergies.length > 0) {
        for (const e of fireEnergies) {
          player.deck = player.deck.filter(c => c.instanceId !== e.instanceId);
          evolvedObj.attachedEnergy.push(e);
        }
        this.log(`🔥【特性：煉獄支配】「噴火龍ex」發動特性！從牌庫檢索了 ${fireEnergies.length} 張基本火能量附著於自身！`);
      }
    }

    return { success: true };
  }

  /**
   * Action: Attach 1 Energy per turn from hand to a Pokémon
   */
  attachEnergy(playerIndex, cardInstanceId, targetSlot) {
    const player = this.players[playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };
    if (player.turnFlags.energyAttached) {
      return { success: false, message: '每回合只能手動附加 1 張能量卡！' };
    }

    const cardIdx = player.hand.findIndex(c => c.instanceId === cardInstanceId);
    if (cardIdx === -1) return { success: false, message: '手牌中找不到該卡牌' };

    const energyCard = player.hand[cardIdx];
    if (energyCard.supertype !== 'energy') {
      return { success: false, message: '該卡牌不是能量卡！' };
    }

    let target = null;
    if (targetSlot === 'active') {
      target = player.active;
    } else if (typeof targetSlot === 'number' && player.bench[targetSlot]) {
      target = player.bench[targetSlot];
    }

    if (!target) return { success: false, message: '找不到目標寶可夢' };

    player.hand.splice(cardIdx, 1);
    target.attachedEnergy.push(energyCard);
    player.turnFlags.energyAttached = true;

    this.log(`${player.name} 將「${energyCard.name}」附加到了「${target.name}」身上（目前已有 ${target.attachedEnergy.length} 個能量）。`);
    return { success: true };
  }

  /**
   * Action: Use Pokémon Ability (發動寶可夢特性，例如花舞鳥ex「激動渦輪」)
   */
  useAbility(playerIndex, params = {}) {
    if (this.status === 'finished') return { success: false, message: '對戰已結束！' };
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };
    const player = this.players[playerIndex];
    const abilityId = params.abilityId || '';

    if (abilityId === 'excited_turbo' || params.abilityName === '激動渦輪') {
      const myField = [player.active, ...(player.bench || [])].filter(Boolean);
      const hasOricorio = myField.some(c =>
        c.id === 'oricorio_ex' ||
        (c.name && c.name.includes('花舞鳥ex')) ||
        (c.ability && c.ability.name === '激動渦輪')
      );
      if (!hasOricorio) {
        return { success: false, message: '您的場上沒有「花舞鳥ex」，無法發動特性【激動渦輪】！' };
      }

      const isFireMegaEx = (c) =>
        c &&
        Array.isArray(c.types) && c.types.includes('Fire') &&
        ((c.name && c.name.includes('超級')) || (c.id && c.id.includes('mega_'))) &&
        (c.isEx || (Array.isArray(c.subtypes) && c.subtypes.includes('ex')) || (c.name && /ex$/i.test(c.name)));

      if (!myField.some(isFireMegaEx)) {
        return { success: false, message: '發動【激動渦輪】的條件未滿足：自己的場上必須有【火】屬性的「超級進化寶可夢ex」（例如超級噴火龍Xex）！' };
      }

      const energyIdx = player.hand.findIndex(c =>
        c.instanceId === params.energyCardId &&
        c.supertype === 'energy' &&
        !(c.subtypes && c.subtypes.includes('Special')) &&
        (c.energyType === 'Fire' || (c.name && c.name.includes('火')))
      );
      if (energyIdx === -1) {
        return { success: false, message: '手牌中找不到指定的「基本火能量」卡！' };
      }

      const benchIdx = typeof params.benchIndex === 'number' ? params.benchIndex : parseInt(params.benchIndex, 10);
      const target = player.bench[benchIdx];
      if (!target) {
        return { success: false, message: '找不到目標備戰寶可夢（【激動渦輪】僅能附於備戰區的火寶可夢身上）！' };
      }
      if (!Array.isArray(target.types) || !target.types.includes('Fire')) {
        return { success: false, message: `「${target.name}」不是【火】屬性寶可夢，無法使用【激動渦輪】附能！` };
      }

      const energyCard = player.hand.splice(energyIdx, 1)[0];
      if (!Array.isArray(target.attachedEnergy)) target.attachedEnergy = [];
      target.attachedEnergy.push(energyCard);
      this.log(`🔥【特性：激動渦輪】${player.name} 發動「花舞鳥ex」的特性，將手牌的「${energyCard.name}」附於備戰區火寶可夢「${target.name}」身上（目前已有 ${target.attachedEnergy.length} 個能量）！`);
      return { success: true };
    }

    if (abilityId === 'flip_the_script' || params.abilityName === '扭轉乾坤' || params.abilityName === '逆轉情勢') {
      const myField = [player.active, ...(player.bench || [])].filter(Boolean);
      const hasFezandipiti = myField.some(c =>
        c.id === 'fezandipiti_ex' ||
        (c.name && c.name.includes('吉雉雞ex')) ||
        (c.ability && (c.ability.name === '扭轉乾坤' || c.ability.name === '逆轉情勢'))
      );
      if (!hasFezandipiti) {
        return { success: false, message: '您的場上沒有「吉雉雞ex」，無法發動特性【扭轉乾坤】！' };
      }
      if (!player.koDuringLastOpponentTurn) {
        return { success: false, message: '發動【扭轉乾坤】的條件未滿足：必須在上個對手的回合有自己的寶可夢【昏厥】才能使用！' };
      }
      if (player.turnFlags && player.turnFlags.flipTheScriptUsed) {
        return { success: false, message: '這個回合已經使出過【扭轉乾坤】，每回合限使用 1 次！' };
      }
      if (player.deck.length === 0) {
        return { success: false, message: '您的牌庫已經沒有牌可抽了！' };
      }
      const drawCount = Math.min(3, player.deck.length);
      for (let i = 0; i < drawCount; i++) {
        player.hand.push(player.deck.shift());
      }
      if (!player.turnFlags) this._resetTurnFlags(player);
      player.turnFlags.flipTheScriptUsed = true;
      this.log(`🔄【特性：扭轉乾坤】${player.name} 發動「吉雉雞ex」的特性，從牌庫抽出了 ${drawCount} 張卡（剩餘牌庫：${player.deck.length} 張）！`);
      return { success: true };
    }

    return { success: false, message: '未知的寶可夢特性！' };
  }

  /**
   * Action: Attach Pokémon Tool (每隻寶可夢限貼 1 張)
   */
  attachTool(playerIndex, cardInstanceId, targetSlot) {
    const player = this.players[playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };

    const cardIdx = player.hand.findIndex(c => c.instanceId === cardInstanceId);
    if (cardIdx === -1) return { success: false, message: '手牌中找不到該卡牌' };

    const toolCard = player.hand[cardIdx];
    const isTool = (toolCard.subtypes && toolCard.subtypes.includes('Tool')) ||
                   toolCard.supertype === 'tool' ||
                   (toolCard.name && (toolCard.name.includes('護符') || toolCard.name.includes('鈴鐺響') || toolCard.name.includes('演進') || toolCard.name.includes('氣球') || toolCard.name.includes('斗篷') || toolCard.name.includes('道具')));
    if (!isTool) {
      return { success: false, message: '該卡牌不是寶可夢道具卡！' };
    }

    let target = targetSlot === 'active' ? player.active : player.bench[targetSlot];
    if (!target) return { success: false, message: '找不到目標寶可夢' };
    if (target.attachedTool) return { success: false, message: `「${target.name}」身上已經貼有道具卡「${target.attachedTool.name}」，每隻寶可夢限貼 1 張道具！` };

    player.hand.splice(cardIdx, 1);
    target.attachedTool = toolCard;

    // Apply immediate tool buffs (e.g. 勇氣護符 +50 HP, 英雄斗篷 +100 HP, 氣球 撤退能量 -2)
    const isBasic = (target.subtypes && target.subtypes.includes('Basic')) || target.stage === 'Basic' || !target.stage;
    if ((toolCard.id === 'bravery_charm' || (toolCard.name && toolCard.name.includes('勇氣護符'))) && isBasic) {
      target.maxHpBonus = (target.maxHpBonus || 0) + 50;
      this.log(`🛡️「勇氣護符」生效！基礎寶可夢「${target.name}」的最大 HP 提升 50！`);
    } else if (toolCard.id === 'heros_cape' || (toolCard.name && toolCard.name.includes('英雄斗篷'))) {
      target.maxHpBonus = (target.maxHpBonus || 0) + 100;
      this.log(`🦸「英雄斗篷」生效！「${target.name}」的最大 HP 提升 100！`);
    } else if (toolCard.id === 'air_balloon' || (toolCard.name && toolCard.name.includes('氣球'))) {
      const baseCost = typeof target.retreatCost === 'number' ? target.retreatCost : 0;
      const newCost = Math.max(0, baseCost - 2);
      this.log(`🎈「氣球」生效！「${target.name}」撤退所需的能量減少 2 個（目前撤退需求：${newCost} 個能量）！`);
    }

    this.log(`${player.name} 為「${target.name}」貼上了寶可夢道具「${toolCard.name}」。`);
    return { success: true };
  }

  /**
   * Action: Play Item Card (每回合不限張數)
   */
  playItem(playerIndex, cardInstanceId, params = {}) {
    const player = this.players[playerIndex];
    const opponent = this.players[1 - playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };

    const cardIdx = player.hand.findIndex(c => c.instanceId === cardInstanceId);
    if (cardIdx === -1) return { success: false, message: '手牌中找不到該卡牌' };

    const itemCard = player.hand[cardIdx];
    if (itemCard.supertype !== 'trainer' || !itemCard.subtypes.includes('Item')) {
      return { success: false, message: '該卡牌不是物品卡！' };
    }

    const isEarthenVessel = itemCard.id === 'earthen_vessel' || itemCard.effect === 'earthen_vessel_search_energy' || (itemCard.name && itemCard.name.includes('大地之器'));
    if (isEarthenVessel && player.hand.length < 2) {
      return { success: false, message: '使用「大地之器」必須將 1 張其他手牌丟棄到棄牌區，目前沒有其他手牌可丟棄！' };
    }

    const isSwitchCard = itemCard.id === 'switch_card' || itemCard.effect === 'switch_active_bench' || (itemCard.name && (itemCard.name.includes('交替') || itemCard.name.includes('寶可夢交換')));
    if (isSwitchCard) {
      if (!player.active) {
        return { success: false, message: '戰鬥場上沒有寶可夢可互換！' };
      }
      if (!player.bench || player.bench.length === 0) {
        return { success: false, message: '備戰區沒有寶可夢可互換！' };
      }
      const bIdx = (typeof params.benchIndex === 'number' && player.bench[params.benchIndex]) ? params.benchIndex : 0;
      player.hand.splice(cardIdx, 1);
      player.discard.push(itemCard);
      const oldActive = player.active;
      oldActive.statusConditions = [];
      player.active = player.bench[bIdx];
      player.bench[bIdx] = oldActive;
      this.log(`🔄「${itemCard.name}」：${player.name} 將戰鬥場的「${oldActive.name}」與備戰區的「${player.active.name}」互換！`);
      return { success: true };
    }

    const isMiraclePatch = itemCard.id === 'miracle_patch' || (itemCard.name && (itemCard.name.includes('奇跡修正檔') || itemCard.name.includes('奇蹟修正檔')));
    if (isMiraclePatch) {
      const isBasicPsychicEnergy = (c) =>
        c && c.supertype === 'energy' &&
        !(c.subtypes && c.subtypes.includes('Special')) &&
        (c.energyType === 'Psychic' || (c.name && c.name.includes('超')));
      const energyDiscardIdx = params.energyCardId
        ? player.discard.findIndex(c => c.instanceId === params.energyCardId && isBasicPsychicEnergy(c))
        : player.discard.findIndex(isBasicPsychicEnergy);
      if (energyDiscardIdx === -1) {
        return { success: false, message: '棄牌區中沒有「基本超能量」卡，無法使用奇跡修正檔！' };
      }
      const bIdx = typeof params.benchIndex === 'number'
        ? params.benchIndex
        : player.bench.findIndex(b => b && Array.isArray(b.types) && b.types.includes('Psychic'));
      const target = player.bench[bIdx];
      if (!target || !Array.isArray(target.types) || !target.types.includes('Psychic')) {
        return { success: false, message: '備戰區中沒有【超】屬性寶可夢，無法使用奇跡修正檔！' };
      }
      player.hand.splice(cardIdx, 1);
      player.discard.push(itemCard);
      const pickedEnergy = player.discard.splice(energyDiscardIdx, 1)[0];
      if (!Array.isArray(target.attachedEnergy)) target.attachedEnergy = [];
      target.attachedEnergy.push(pickedEnergy);
      this.log(`🔮「${itemCard.name}」：${player.name} 從棄牌區選擇 1 張「${pickedEnergy.name}」，附於備戰區的超寶可夢「${target.name}」身上（目前已有 ${target.attachedEnergy.length} 個能量）！`);
      return { success: true };
    }

    const isPoffin = itemCard.id === 'buddy_buddy_poffin' || (itemCard.name && (itemCard.name.includes('好友寶芬') || itemCard.name.includes('好朋友寶芬')));
    if (isPoffin) {
      const openSlots = Math.max(0, 5 - player.bench.length);
      if (openSlots === 0) {
        return { success: false, message: '備戰區已滿（上限 5 隻），無法使用好友寶芬！' };
      }
      player.hand.splice(cardIdx, 1);
      player.discard.push(itemCard);
      const isHp70Basic = (c) =>
        c && c.supertype === 'pokemon' &&
        Array.isArray(c.subtypes) && c.subtypes.includes('Basic') &&
        (typeof c.hp === 'number' ? c.hp <= 70 : false);
      const maxPick = Math.min(2, openSlots);
      const targetIds = Array.isArray(params.targetCardIds) ? params.targetCardIds.slice(0, maxPick) : [];
      const placedNames = [];
      if (targetIds.length > 0) {
        targetIds.forEach(tId => {
          if (player.bench.length >= 5) return;
          const tIdx = player.deck.findIndex(c => c.instanceId === tId && isHp70Basic(c));
          if (tIdx !== -1) {
            const mon = player.deck.splice(tIdx, 1)[0];
            player.bench.push({ ...mon, attachedEnergy: [], attachedTool: null, damage: 0, statusConditions: [], turnPlayed: this.turnNumber });
            placedNames.push(mon.name);
          }
        });
      } else if (!Array.isArray(params.targetCardIds)) {
        for (let k = 0; k < maxPick; k++) {
          const autoIdx = player.deck.findIndex(isHp70Basic);
          if (autoIdx === -1) break;
          const mon = player.deck.splice(autoIdx, 1)[0];
          player.bench.push({ ...mon, attachedEnergy: [], attachedTool: null, damage: 0, statusConditions: [], turnPlayed: this.turnNumber });
          placedNames.push(mon.name);
        }
      }
      player.deck = this._shuffle(player.deck);
      if (placedNames.length > 0) {
        this.log(`🍞「${itemCard.name}」：${player.name} 從牌庫選擇了「${placedNames.join('」、「')}」（HP 70 以下基礎寶可夢）放置於備戰區，並重洗牌庫！`);
      } else {
        this.log(`🍞「${itemCard.name}」：${player.name} 檢索牌庫後未放置寶可夢，並重洗牌庫。`);
      }
      return { success: true };
    }

    const isNightStretcher = itemCard.id === 'night_stretcher' || (itemCard.name && itemCard.name.includes('夜間擔架'));
    if (isNightStretcher) {
      const isEligible = (c) =>
        c && (c.supertype === 'pokemon' || (c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special'))));
      const dIdx = params.targetCardId
        ? player.discard.findIndex(c => c.instanceId === params.targetCardId && isEligible(c))
        : player.discard.findIndex(isEligible);
      if (dIdx === -1) {
        return { success: false, message: '棄牌區中沒有寶可夢卡或基本能量卡，無法使用夜間擔架！' };
      }
      player.hand.splice(cardIdx, 1);
      const recovered = player.discard.splice(dIdx, 1)[0];
      player.discard.push(itemCard);
      // 還原乾淨卡片狀態放回手牌
      const cleanCard = { ...recovered, attachedEnergy: [], attachedTool: null, damage: 0, statusConditions: [], maxHpBonus: 0 };
      player.hand.push(cleanCard);
      this.log(`🛏️「夜間擔架」：${player.name} 從棄牌區選擇了「${cleanCard.name}」給對手看過後加入手牌！`);
      return { success: true };
    }

    const isRedCard = itemCard.id === 'unfair_stamp_red' || itemCard.id === 'red_card' || (itemCard.name && itemCard.name.includes('紅牌'));
    if (isRedCard) {
      if (opponent.prizes.length > 3) {
        return {
          success: false,
          message: `規則限制：「${itemCard.name}」只有在對手剩餘獎賞卡的張數為 3 張以下時才可使用（對手目前剩餘 ${opponent.prizes.length} 張）！`
        };
      }
      player.hand.splice(cardIdx, 1);
      player.discard.push(itemCard);
      const oppHandCount = opponent.hand.length;
      const returnedCards = this._shuffle(opponent.hand.splice(0, opponent.hand.length));
      // 放回牌庫下方
      opponent.deck.push(...returnedCards);
      // 對手從牌庫上方抽出 3 張卡
      const drawCount = Math.min(3, opponent.deck.length);
      for (let i = 0; i < drawCount; i++) {
        opponent.hand.push(opponent.deck.shift());
      }
      this.log(`🟥「${itemCard.name}」：對手剩餘 ${opponent.prizes.length} 張獎賞卡（≤3張）！${opponent.name} 將原本的 ${oppHandCount} 張手牌翻回反面重洗放回牌庫下方，並從牌庫抽出 ${drawCount} 張卡！`);
      return { success: true };
    }

    const isRareCandy = itemCard.id === 'rare_candy' || itemCard.effect === 'rare_candy_evolve' || (itemCard.name && itemCard.name.includes('神奇糖果'));
    if (isRareCandy) {
      if (this.turnNumber <= 2) {
        return { success: false, message: '規則限制：「神奇糖果」無法在自己的最初回合使用！' };
      }
      const { findCardByName } = require('./cardDb');
      const getBaseNameForStage2 = (s2) => {
        if (!s2 || !s2.evolvesFrom) return null;
        const s1 = findCardByName(s2.evolvesFrom);
        if (s1 && s1.evolvesFrom) return s1.evolvesFrom;
        const fallbackMap = {
          '火恐龍': '小火龍', '奇魯莉安': '拉魯拉絲', '比比鳥': '波波',
          '凍脊龍': '涼脊龍', '多龍奇': '多龍梅西亞', '哈克龍': '迷你龍'
        };
        return fallbackMap[s2.evolvesFrom] || null;
      };
      const stage2Idx = player.hand.findIndex(c =>
        c.instanceId === params.stage2CardId &&
        c.supertype === 'pokemon' &&
        Array.isArray(c.subtypes) && c.subtypes.includes('Stage 2')
      );
      if (stage2Idx === -1) {
        return { success: false, message: '請從手牌選擇 1 張【2階進化】寶可夢卡！' };
      }
      const stage2Card = player.hand[stage2Idx];
      const expectedBaseName = getBaseNameForStage2(stage2Card);

      let target = null;
      let isBench = false;
      let benchIdx = -1;
      if (params.targetSlot === 'active') {
        target = player.active;
      } else if (typeof params.targetSlot === 'number' && player.bench[params.targetSlot]) {
        target = player.bench[params.targetSlot];
        isBench = true;
        benchIdx = params.targetSlot;
      }
      if (!target) {
        return { success: false, message: '找不到要進化的場上【基礎】寶可夢！' };
      }
      if (!Array.isArray(target.subtypes) || !target.subtypes.includes('Basic')) {
        return { success: false, message: `「${target.name}」不是【基礎】寶可夢，無法使用神奇糖果！` };
      }
      if (target.turnPlayed === this.turnNumber) {
        return { success: false, message: `「${target.name}」是這個回合剛使出的寶可夢，無法對其使用神奇糖果！` };
      }
      if (expectedBaseName && target.name !== expectedBaseName) {
        return { success: false, message: `「${stage2Card.name}」必須由「${expectedBaseName}」跳階進化，無法放在「${target.name}」身上！` };
      }

      // 條件全數通過：消耗神奇糖果與手牌中的 2 階進化卡，完成跳階進化
      player.hand.splice(cardIdx, 1);
      player.discard.push(itemCard);
      const newS2Idx = player.hand.findIndex(c => c.instanceId === stage2Card.instanceId);
      if (newS2Idx !== -1) player.hand.splice(newS2Idx, 1);

      const prevName = target.name;
      const evolvedObj = {
        ...stage2Card,
        attachedEnergy: target.attachedEnergy || [],
        attachedTool: target.attachedTool || null,
        damage: target.damage || 0,
        statusConditions: [],
        turnPlayed: this.turnNumber,
        underlyingCards: [...(target.underlyingCards || []), target]
      };
      if (isBench) {
        player.bench[benchIdx] = evolvedObj;
      } else {
        player.active = evolvedObj;
      }
      this.log(`🍬「神奇糖果」：${player.name} 跳過 1 階進化，將場上的基礎寶可夢「${prevName}」直接進化為「${stage2Card.name}」（HP: ${stage2Card.hp}）！`);

      if (stage2Card.id === 'charizard_ex') {
        const fireEnergies = player.deck.filter(c => c.supertype === 'energy' && c.energyType === 'Fire').slice(0, 3);
        if (fireEnergies.length > 0) {
          for (const e of fireEnergies) {
            player.deck = player.deck.filter(c => c.instanceId !== e.instanceId);
            evolvedObj.attachedEnergy.push(e);
          }
          this.log(`🔥【特性：煉獄支配】「噴火龍ex」發動特性！從牌庫檢索了 ${fireEnergies.length} 張基本火能量附著於自身！`);
        }
      }
      return { success: true };
    }

    // Execute Item effect
    player.hand.splice(cardIdx, 1);
    player.discard.push(itemCard);

    if (itemCard.id === 'nest_ball' || itemCard.effect === 'search_basic_bench' || itemCard.name.includes('巢穴球')) {
      // Find basic pokemon in deck and bench it
      if (player.bench.length >= 5) {
        this.log(`${player.name} 使用了「巢穴球」，但備戰區已滿，無法放置！`);
      } else {
        let basicInDeck = null;
        if (params.targetCardId) {
          const tIdx = player.deck.findIndex(c => c.instanceId === params.targetCardId && c.supertype === 'pokemon' && (c.subtypes || []).includes('Basic'));
          if (tIdx !== -1) {
            basicInDeck = player.deck.splice(tIdx, 1)[0];
          }
        }
        if (!basicInDeck) {
          const autoIdx = player.deck.findIndex(c => c.supertype === 'pokemon' && (c.subtypes || []).includes('Basic'));
          if (autoIdx !== -1) {
            basicInDeck = player.deck.splice(autoIdx, 1)[0];
          }
        }
        if (basicInDeck) {
          player.bench.push({
            ...basicInDeck,
            attachedEnergy: [],
            attachedTool: null,
            damage: 0,
            turnPlayed: this.turnNumber
          });
          player.deck = this._shuffle(player.deck);
          this.log(`⚾「巢穴球」：${player.name} 從牌庫檢索了基礎寶可夢「${basicInDeck.name}」並直接放置於備戰區，重洗牌庫！`);
        } else {
          player.deck = this._shuffle(player.deck);
          this.log(`⚾「巢穴球」：${player.name} 的牌庫中沒有基礎寶可夢。`);
        }
      }
    } else if (itemCard.id === 'potion' || itemCard.effect === 'heal_30') {
      // Heal 30 damage from active or target
      const target = player.active;
      if (target && target.damage > 0) {
        const heal = Math.min(target.damage, 30);
        target.damage -= heal;
        this.log(`💊「傷藥」：為「${target.name}」恢復了 ${heal} 點 HP（當前傷害計數：${target.damage}）。`);
      } else {
        this.log(`💊「傷藥」：戰鬥寶可夢身上無傷害，恢復了 0 點 HP。`);
      }
    } else if (itemCard.id === 'switch_card' || itemCard.effect === 'switch_active_bench') {
      // Switch active with benched
      if (player.bench.length === 0) {
        this.log(`🔄「寶可夢交替」：備戰區無寶可夢可替換！`);
      } else {
        const benchIndex = typeof params.benchIndex === 'number' ? params.benchIndex : 0;
        const temp = player.active;
        if (temp) temp.statusConditions = [];
        player.active = player.bench[benchIndex];
        player.bench[benchIndex] = temp;
        this.log(`🔄「寶可夢交替」：${player.name} 將戰鬥場的「${temp.name}」與備戰區的「${player.active.name}」互換！`);
      }
    } else if (itemCard.id === 'ultra_ball' || itemCard.effect === 'ultra_ball_search' || itemCard.name.includes('高級球')) {
      // 1. Discard 2 selected cards
      const discardIds = params.discardCardIds || [];
      const discardedNames = [];
      discardIds.forEach(dId => {
        const dIdx = player.hand.findIndex(c => c.instanceId === dId);
        if (dIdx !== -1) {
          const disc = player.hand.splice(dIdx, 1)[0];
          player.discard.push(disc);
          discardedNames.push(disc.name);
        }
      });
      // Fallback if AI or discard not provided
      while (discardedNames.length < 2 && player.hand.length > 0) {
        const disc = player.hand.pop();
        player.discard.push(disc);
        discardedNames.push(disc.name);
      }

      // 2. Search any pokemon
      let targetPokemon = null;
      if (params.targetCardId) {
        const tIdx = player.deck.findIndex(c => c.instanceId === params.targetCardId && c.supertype === 'pokemon');
        if (tIdx !== -1) {
          targetPokemon = player.deck.splice(tIdx, 1)[0];
          player.hand.push(targetPokemon);
        }
      }
      if (!targetPokemon && (!params.targetCardId || player.isAi)) {
        const autoIdx = player.deck.findIndex(c => c.supertype === 'pokemon');
        if (autoIdx !== -1) {
          targetPokemon = player.deck.splice(autoIdx, 1)[0];
          player.hand.push(targetPokemon);
        }
      }

      // 3. Shuffle deck
      player.deck = this._shuffle(player.deck);

      const discardStr = discardedNames.length > 0 ? `丟棄了「${discardedNames.join('」與「')}」` : '丟棄了 2 張手牌';
      if (targetPokemon) {
        this.log(`🟡「高級球」：${player.name} ${discardStr}，從牌庫檢索了「${targetPokemon.name}」加入手牌，並重洗牌庫！`);
      } else {
        this.log(`🟡「高級球」：${player.name} ${discardStr}，檢索牌庫後未選擇寶可夢，重洗牌庫。`);
      }
    } else if (isEarthenVessel) {
      // 1. 必須丟棄 1 張手牌
      const discardIds = params.discardCardIds || (params.discardCardId ? [params.discardCardId] : []);
      let discardedName = '';
      if (discardIds.length > 0) {
        const dIdx = player.hand.findIndex(c => c.instanceId === discardIds[0]);
        if (dIdx !== -1) {
          const disc = player.hand.splice(dIdx, 1)[0];
          player.discard.push(disc);
          discardedName = disc.name;
        }
      }
      if (!discardedName && player.hand.length > 0) {
        const disc = player.hand.pop();
        player.discard.push(disc);
        discardedName = disc.name;
      }

      // 2. 從牌庫選擇最多 2 張基本能量卡，給對手看過後加入手牌
      const isBasicEnergy = (c) => c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special'));
      const targetIds = Array.isArray(params.targetCardIds) ? params.targetCardIds.slice(0, 2) : [];
      const addedEnergies = [];

      if (targetIds.length > 0) {
        targetIds.forEach(tId => {
          const tIdx = player.deck.findIndex(c => c.instanceId === tId && isBasicEnergy(c));
          if (tIdx !== -1) {
            const energy = player.deck.splice(tIdx, 1)[0];
            player.hand.push(energy);
            addedEnergies.push(energy.name);
          }
        });
      } else if (!Array.isArray(params.targetCardIds) && player.isAi) {
        for (let k = 0; k < 2; k++) {
          const autoIdx = player.deck.findIndex(isBasicEnergy);
          if (autoIdx === -1) break;
          const energy = player.deck.splice(autoIdx, 1)[0];
          player.hand.push(energy);
          addedEnergies.push(energy.name);
        }
      }

      // 3. 重新洗牌庫
      player.deck = this._shuffle(player.deck);

      if (addedEnergies.length > 0) {
        this.log(`🏺「大地之器」：${player.name} 丟棄了「${discardedName}」，從牌庫選擇了「${addedEnergies.join('」、「')}」給對手確認後加入手牌，並重洗牌庫！`);
      } else {
        this.log(`🏺「大地之器」：${player.name} 丟棄了「${discardedName}」，檢索牌庫後未加入基本能量卡，並重洗牌庫。`);
      }
    } else if (itemCard.id === 'poke_pad' || itemCard.name.includes('寶可平板') || itemCard.name.includes('寶可夢平板')) {
      const hasRuleBox = (c) => {
        if (!c || c.supertype !== 'pokemon') return false;
        if (c.isEx) return true;
        const subs = c.subtypes || [];
        if (subs.some(s => ['ex', 'EX', 'V', 'VMAX', 'VSTAR', 'GX', 'Radiant'].includes(s))) return true;
        const nm = c.name || '';
        return /(?:ex|EX|V|VMAX|VSTAR|GX)$/.test(nm) || nm.startsWith('光輝');
      };
      const isValidTarget = (c) => c.supertype === 'pokemon' && !hasRuleBox(c);
      let picked = null;
      if (params.targetCardId) {
        const tIdx = player.deck.findIndex(c => c.instanceId === params.targetCardId && isValidTarget(c));
        if (tIdx !== -1) {
          picked = player.deck.splice(tIdx, 1)[0];
          player.hand.push(picked);
        }
      } else if (!('targetCardId' in params) && player.isAi) {
        const autoIdx = player.deck.findIndex(isValidTarget);
        if (autoIdx !== -1) {
          picked = player.deck.splice(autoIdx, 1)[0];
          player.hand.push(picked);
        }
      }
      player.deck = this._shuffle(player.deck);
      if (picked) {
        this.log(`📱「寶可平板」：${player.name} 從牌庫選擇了「${picked.name}」（無規則寶可夢）給對手看過後加入手牌，並重洗牌庫！`);
      } else {
        this.log(`📱「寶可平板」：${player.name} 檢索牌庫後未加入寶可夢，並重洗牌庫。`);
      }
    } else if (itemCard.id === 'prime_catcher' || itemCard.isAceSpec) {
      // ACE SPEC: Switch opponent's active with bench, then switch own
      if (opponent.bench.length > 0) {
        const oppBenchIdx = typeof params.oppBenchIndex === 'number' ? params.oppBenchIndex : 0;
        const oppTemp = opponent.active;
        opponent.active = opponent.bench[oppBenchIdx];
        opponent.bench[oppBenchIdx] = oppTemp;
        this.log(`👑【ACE SPEC 王牌卡】至尊捕捉器！強行將對手的「${oppTemp.name}」換下，拉出備戰區的「${opponent.active.name}」！`);
      }
      if (player.bench.length > 0) {
        const ownBenchIdx = typeof params.ownBenchIndex === 'number' ? params.ownBenchIndex : 0;
        const ownTemp = player.active;
        player.active = player.bench[ownBenchIdx];
        player.bench[ownBenchIdx] = ownTemp;
        this.log(`👑【至尊捕捉器】同時將自己的「${ownTemp.name}」與備戰區的「${player.active.name}」互換！`);
      }
    } else {
      this.log(`${player.name} 使用了物品卡「${itemCard.name}」。`);
    }

    return { success: true };
  }

  /**
   * Action: Play Supporter Card (每回合限 1 次，先攻第一回合不能使用)
   */
  playSupporter(playerIndex, cardInstanceId, params = {}) {
    const player = this.players[playerIndex];
    const opponent = this.players[1 - playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };

    // Rule: First player cannot use Supporter on Turn 1 (先攻玩家第一回合不能使用支援者卡)
    if (this.turnNumber === 1) {
      return { success: false, message: '先攻玩家的第一回合不能使用「支援者卡」！' };
    }

    if (player.turnFlags.supporterPlayed) {
      return { success: false, message: '每回合只能使用 1 張支援者卡！' };
    }

    const cardIdx = player.hand.findIndex(c => c.instanceId === cardInstanceId);
    if (cardIdx === -1) return { success: false, message: '手牌中找不到該卡牌' };

    const suppCard = player.hand[cardIdx];
    if (suppCard.supertype !== 'trainer' || !suppCard.subtypes.includes('Supporter')) {
      return { success: false, message: '該卡牌不是支援者卡！' };
    }

    const isBossOrders = suppCard.id === 'boss_orders' || suppCard.effect === 'boss_orders_switch' || (suppCard.name && suppCard.name.includes('老大'));
    if (isBossOrders && (!opponent.bench || opponent.bench.length === 0)) {
      return { success: false, message: '對手備戰區沒有寶可夢可調換！' };
    }

    player.hand.splice(cardIdx, 1);
    player.discard.push(suppCard);
    player.turnFlags.supporterPlayed = true;

    // Supporter effects
    if (suppCard.id === 'professors_research' || suppCard.effect === 'discard_hand_draw_7') {
      // Discard entire hand and draw 7
      player.discard.push(...player.hand);
      player.hand = [];
      const drawCount = Math.min(player.deck.length, 7);
      player.hand.push(...player.deck.splice(0, drawCount));
      this.log(`🔬「博士的研究」：${player.name} 丟棄了所有手牌，並從牌庫抽取了 ${drawCount} 張卡牌！`);
    } else if (isBossOrders) {
      // Switch opponent bench with active
      const oppBenchIdx = (typeof params.oppBenchIndex === 'number' && opponent.bench[params.oppBenchIndex]) ? params.oppBenchIndex : 0;
      const temp = opponent.active;
      if (temp) temp.statusConditions = [];
      opponent.active = opponent.bench[oppBenchIdx];
      if (temp) {
        opponent.bench[oppBenchIdx] = temp;
      } else {
        opponent.bench.splice(oppBenchIdx, 1);
      }
      this.log(`📢「老大的指令」：${player.name} 強制將對手的備戰寶可夢「${opponent.active.name}」與戰鬥場「${temp ? temp.name : '空位'}」互換！`);
    } else if (suppCard.id === 'iono' || suppCard.effect === 'iono_shuffle_hand') {
      // Both players shuffle hand to bottom of deck, draw equal to remaining prize cards
      for (const p of [player, opponent]) {
        p.deck.push(...p.hand);
        p.hand = [];
        const prizeCount = Math.max(1, p.prizes.length);
        const drawCount = Math.min(p.deck.length, prizeCount);
        p.hand.push(...p.deck.splice(0, drawCount));
      }
      this.log(`⚡「奇樹」：雙方將手牌洗回牌庫下方，各自抽出與剩餘獎賞卡相同的張數（${player.name}: ${player.prizes.length} 張 / ${opponent.name}: ${opponent.prizes.length} 張）！`);
    } else if (suppCard.id === 'firebreather' || (suppCard.name && suppCard.name.includes('吹火人'))) {
      const isBasicFireEnergy = (c) =>
        c.supertype === 'energy' &&
        !(c.subtypes && c.subtypes.includes('Special')) &&
        (c.energyType === 'Fire' || (c.name && c.name.includes('火')));
      const targetIds = Array.isArray(params.targetCardIds) ? params.targetCardIds.slice(0, 7) : [];
      const addedNames = [];
      if (targetIds.length > 0) {
        targetIds.forEach(tId => {
          const tIdx = player.deck.findIndex(c => c.instanceId === tId && isBasicFireEnergy(c));
          if (tIdx !== -1) {
            const card = player.deck.splice(tIdx, 1)[0];
            player.hand.push(card);
            addedNames.push(card.name);
          }
        });
      } else if (!Array.isArray(params.targetCardIds)) {
        for (let k = 0; k < 7; k++) {
          const autoIdx = player.deck.findIndex(isBasicFireEnergy);
          if (autoIdx === -1) break;
          const card = player.deck.splice(autoIdx, 1)[0];
          player.hand.push(card);
          addedNames.push(card.name);
        }
      }
      player.deck = this._shuffle(player.deck);
      if (addedNames.length > 0) {
        this.log(`🔥「吹火人」：${player.name} 從牌庫選擇了 ${addedNames.length} 張「基本火能量」給對手看過後加入手牌，並重洗牌庫！`);
      } else {
        this.log(`🔥「吹火人」：${player.name} 檢索牌庫後未加入基本火能量，並重洗牌庫。`);
      }
    } else if (suppCard.id === 'dawn_supporter' || (suppCard.name && suppCard.name.includes('小光'))) {
      const hasStage = (c, stage) => c.supertype === 'pokemon' && Array.isArray(c.subtypes) && c.subtypes.includes(stage);
      const pickedNames = [];
      const specs = [
        { key: 'basicId', stage: 'Basic' },
        { key: 'stage1Id', stage: 'Stage 1' },
        { key: 'stage2Id', stage: 'Stage 2' }
      ];
      const hasExplicitParams = ('basicId' in params) || ('stage1Id' in params) || ('stage2Id' in params);
      for (const spec of specs) {
        const reqId = params[spec.key];
        let tIdx = -1;
        if (reqId) {
          tIdx = player.deck.findIndex(c => c.instanceId === reqId && hasStage(c, spec.stage));
        } else if (!hasExplicitParams) {
          tIdx = player.deck.findIndex(c => hasStage(c, spec.stage));
        }
        if (tIdx !== -1) {
          const picked = player.deck.splice(tIdx, 1)[0];
          player.hand.push(picked);
          pickedNames.push(picked.name);
        }
      }
      player.deck = this._shuffle(player.deck);
      if (pickedNames.length > 0) {
        this.log(`🌟「小光」：${player.name} 從牌庫選擇了「${pickedNames.join('」、「')}」給對手看過後加入手牌，並重洗牌庫！`);
      } else {
        this.log(`🌟「小光」：${player.name} 檢索牌庫後未加入寶可夢，並重洗牌庫。`);
      }
    } else if (suppCard.id === 'lillies_determination' || suppCard.effect === 'lillie_determination_draw' || (suppCard.name && suppCard.name.includes('莉莉艾的決意'))) {
      // 將自己的手牌全部放回牌庫並重洗，然後抽出 6 張（若剩餘獎賞卡為 6 張則改為抽出 8 張）
      player.deck.push(...player.hand);
      player.hand = [];
      player.deck = this._shuffle(player.deck);
      const targetDraw = (player.prizes.length === 6) ? 8 : 6;
      const drawCount = Math.min(player.deck.length, targetDraw);
      player.hand.push(...player.deck.splice(0, drawCount));
      this.log(`🌸「莉莉艾的決意」：${player.name} 將手牌全部放回牌庫重洗，並抽出了 ${drawCount} 張卡（剩餘獎賞卡 ${player.prizes.length} 張）！`);
    } else if (suppCard.id === 'lillie' || suppCard.effect === 'lillie_draw_to_6_or_8' || (suppCard.name && suppCard.name.includes('莉莉艾'))) {
      // 從牌庫抽卡直到手牌滿 6 張為止；若在自己的最初回合使用，則抽卡直到滿 8 張為止
      const targetHand = (this.turnNumber <= 2) ? 8 : 6;
      const needDraw = Math.max(0, targetHand - player.hand.length);
      const drawCount = Math.min(player.deck.length, needDraw);
      if (drawCount > 0) {
        player.hand.push(...player.deck.splice(0, drawCount));
      }
      this.log(`🌸「莉莉艾」：${player.name} 從牌庫抽了 ${drawCount} 張卡，使手牌補充至 ${player.hand.length} 張（上限 ${targetHand} 張）！`);
    } else if (suppCard.id === 'hilda_supporter' || (suppCard.name && suppCard.name.includes('鬥子'))) {
      const isEvoPokemon = (c) =>
        c && c.supertype === 'pokemon' && Array.isArray(c.subtypes) &&
        (c.subtypes.includes('Stage 1') || c.subtypes.includes('Stage 2'));
      const isEnergyCard = (c) => c && c.supertype === 'energy';
      const hasExplicit = ('evoCardId' in params) || ('energyCardId' in params);
      const pickedNames = [];

      // 1. 進化寶可夢卡 1 張
      let evoIdx = -1;
      if (params.evoCardId) {
        evoIdx = player.deck.findIndex(c => c.instanceId === params.evoCardId && isEvoPokemon(c));
      } else if (!hasExplicit) {
        evoIdx = player.deck.findIndex(isEvoPokemon);
      }
      if (evoIdx !== -1) {
        const evo = player.deck.splice(evoIdx, 1)[0];
        player.hand.push(evo);
        pickedNames.push(evo.name);
      }

      // 2. 能量卡 1 張（基本或特殊能量皆可）
      let enIdx = -1;
      if (params.energyCardId) {
        enIdx = player.deck.findIndex(c => c.instanceId === params.energyCardId && isEnergyCard(c));
      } else if (!hasExplicit) {
        enIdx = player.deck.findIndex(isEnergyCard);
      }
      if (enIdx !== -1) {
        const en = player.deck.splice(enIdx, 1)[0];
        player.hand.push(en);
        pickedNames.push(en.name);
      }

      player.deck = this._shuffle(player.deck);
      if (pickedNames.length > 0) {
        this.log(`🧢「鬥子」：${player.name} 從牌庫選擇了「${pickedNames.join('」、「')}」給對手看過後加入手牌，並重洗牌庫！`);
      } else {
        this.log(`🧢「鬥子」：${player.name} 檢索牌庫後未加入卡牌，並重洗牌庫。`);
      }
    } else {
      // General custom supporter: draw 3 cards
      const drawCount = Math.min(player.deck.length, 3);
      player.hand.push(...player.deck.splice(0, drawCount));
      this.log(`👤「${suppCard.name}」：${player.name} 發動支援者效果，從牌庫抽了 ${drawCount} 張卡牌！`);
    }

    return { success: true };
  }

  /**
   * Action: Retreat Active Pokémon (撤退戰鬥寶可夢)
   * Rule: Discard required retreat energy cost; swap Active and Bench; max once per turn.
   */
  retreatActive(playerIndex, benchIndex, energyIndicesToDiscard = []) {
    const player = this.players[playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };
    if (player.turnFlags.retreated) return { success: false, message: '每回合只能撤退 1 次！' };
    if (!player.active) return { success: false, message: '戰鬥場上沒有寶可夢' };
    if (!player.bench[benchIndex]) return { success: false, message: '備戰區找不到指定的替換寶可夢' };

    const activeStatus = player.active.statusConditions || [];
    if (activeStatus.includes('paralyzed')) {
      return { success: false, message: `「${player.active.name}」處於⚡麻痺狀態，無法撤退！` };
    }
    if (activeStatus.includes('asleep')) {
      return { success: false, message: `「${player.active.name}」處於💤睡眠狀態，無法撤退！` };
    }

    let retreatCost = typeof player.active.retreatCost === 'number' ? player.active.retreatCost : 0;
    if (player.active.attachedTool && (player.active.attachedTool.id === 'air_balloon' || (player.active.attachedTool.name && player.active.attachedTool.name.includes('氣球')))) {
      retreatCost = Math.max(0, retreatCost - 2);
    }
    const attached = player.active.attachedEnergy || [];

    if (attached.length < retreatCost) {
      return { success: false, message: `撤退需要支付 ${retreatCost} 個能量，目前只有 ${attached.length} 個能量！` };
    }

    // Discard retreat energy
    const discarded = retreatCost > 0 ? player.active.attachedEnergy.splice(0, retreatCost) : [];
    player.discard.push(...discarded);

    // Swap active and bench & clear special conditions
    const oldActive = player.active;
    oldActive.statusConditions = [];
    player.active = player.bench[benchIndex];
    player.bench[benchIndex] = oldActive;
    player.turnFlags.retreated = true;

    this.log(`🏃【撤退】${player.name} 支付了 ${retreatCost} 個能量，將「${oldActive.name}」撤退至備戰區，換上「${player.active.name}」！`);
    return { success: true };
  }

  /**
   * Action: Attack Phase (攻擊階段)
   * 1. Check energy sufficiency
   * 2. Cannot attack on Turn 1 for First player
   * 3. Damage calculation: Base DMG -> Attack effects -> Weakness (x2) -> Resistance -> Defending effects
   * 4. Apply damage and check Knock Out (昏厥)
   * 5. Take Prize cards (1 for normal, 2 for ex/V)
   * 6. Check Win conditions
   * 7. End turn automatically after attack!
   */
  attack(playerIndex, attackIndex = 0, params = {}) {
    if (this.status === 'finished') return { success: false, message: '對戰已結束！' };
    const player = this.players[playerIndex];
    const opponent = this.players[1 - playerIndex];
    if (this.activePlayerIndex !== playerIndex) return { success: false, message: '非您的回合！' };
    if (player.turnFlags && player.turnFlags.attacked) {
      return { success: false, message: '每回合只能使出 1 次招式，使出招式後回合即結束！' };
    }

    // Rule: First player cannot attack on Turn 1 (先攻玩家第一回合不能使出招式)
    if (this.turnNumber === 1) {
      return { success: false, message: '先攻玩家的第一回合不能使出招式攻擊！' };
    }

    const active = player.active;
    if (!active) return { success: false, message: '戰鬥場上無寶可夢！' };

    const activeStatus = active.statusConditions || [];
    if (activeStatus.includes('paralyzed')) {
      return { success: false, message: `「${active.name}」處於⚡麻痺狀態，無法使出招式！` };
    }
    if (activeStatus.includes('asleep')) {
      return { success: false, message: `「${active.name}」處於💤睡眠狀態，無法使出招式！` };
    }

    const attacks = active.attacks || [];
    const attack = attacks[attackIndex];
    if (!attack) return { success: false, message: '找不到該招式！' };

    // Check energy cost
    const costCheck = checkEnergyCost(attack.cost, active.attachedEnergy);
    if (!costCheck.canPay) {
      const costZh = (attack.cost || []).map(formatEnergyType).join('、');
      const missZh = (costCheck.missing || []).map(formatEnergyType).join('、');
      return {
        success: false,
        message: `招式「${attack.name}」尚未滿足啟動條件！（需要：${costZh}，缺少：${missZh}）`
      };
    }

    if (player.turnFlags) player.turnFlags.attacked = true;
    this.log(`⚔️【攻擊宣言】${player.name} 的「${active.name}」使出了招式【${attack.name}】！`);

    // Confused check (混亂：擲硬幣，反面則攻擊失敗並對自己造成 30 點傷害)
    if (activeStatus.includes('confused')) {
      if (Math.random() < 0.5) {
        this.log(`🪙 混亂擲硬幣為正面！「${active.name}」成功突破混亂使出招式！`);
      } else {
        active.damage = (active.damage || 0) + 30;
        const selfMax = active.hp + (active.maxHpBonus || 0);
        this.log(`💫 混亂擲硬幣為反面！攻擊失敗，${active.name} 對自己造成了 30 點傷害！（剩餘 HP: ${Math.max(0, selfMax - active.damage)}/${selfMax}）`);
        if (active.damage >= selfMax) {
          this._handleKnockOut(player, opponent, active);
        }
        if (this.status !== 'finished') {
          this.nextTurn();
        }
        return { success: true, confusedSelfHit: true };
      }
    }

    // Calculate damage
    let baseDamage = attack.damage || 0;

    // Special effects
    // 噴火龍ex 狂暴燃燒: 180 + 30 * opponent taken prizes
    if (active.id === 'charizard_ex' && attack.name === '狂暴燃燒') {
      const oppTakenPrizes = 6 - opponent.prizes.length;
      baseDamage = 180 + oppTakenPrizes * 30;
      this.log(`🔥「狂暴燃燒」增幅：對手已獲得 ${oppTakenPrizes} 張獎賞卡，傷害增加 ${oppTakenPrizes * 30} 點（總計 ${baseDamage} 點傷害）！`);
    }

    // 轟鳴月ex 狂暴粉碎 (Instant KO to opponent, 200 dmg to self)
    if (active.id === 'roaring_moon_ex' && attack.name === '狂暴粉碎') {
      baseDamage = 999;
      active.damage = (active.damage || 0) + 200;
      this.log(`💥「狂暴粉碎」：犧牲自身承受 200 點反作用力傷害，直接重創對手！`);
    }

    // 超級噴火龍Xex 烈獄狂火X: 丟棄自己場上寶可夢身上附加的任意數量【火】能量卡，造成其張數×90點傷害
    if (attack.name === '烈獄狂火X') {
      const isFireEnergy = (e) => getEnergyType(e) === 'Fire';
      let discardedCount = 0;
      if (Array.isArray(params.discardFireSelections)) {
        for (const sel of params.discardFireSelections) {
          const mon = sel.slot === 'active' ? player.active : player.bench[sel.slot];
          if (!mon || !Array.isArray(mon.attachedEnergy)) continue;
          const eIdx = mon.attachedEnergy.findIndex(e => e.instanceId === sel.energyId && isFireEnergy(e));
          if (eIdx !== -1) {
            const disc = mon.attachedEnergy.splice(eIdx, 1)[0];
            player.discard.push(disc);
            discardedCount++;
          }
        }
      } else {
        // AI 或未指定時：自動丟棄場上全部火能量（最多足以擊倒對手）
        const oppRemain = opponent.active ? Math.max(0, (opponent.active.hp + (opponent.active.maxHpBonus || 0)) - (opponent.active.damage || 0)) : 360;
        const needCount = Math.max(1, Math.ceil(oppRemain / 90));
        const fieldMons = [player.active, ...(player.bench || [])].filter(Boolean);
        for (const mon of fieldMons) {
          if (!Array.isArray(mon.attachedEnergy)) continue;
          for (let i = mon.attachedEnergy.length - 1; i >= 0 && discardedCount < needCount; i--) {
            if (isFireEnergy(mon.attachedEnergy[i])) {
              const disc = mon.attachedEnergy.splice(i, 1)[0];
              player.discard.push(disc);
              discardedCount++;
            }
          }
        }
      }
      baseDamage = discardedCount * 90;
      this.log(`🔥「烈獄狂火X」：${player.name} 丟棄了場上共 ${discardedCount} 張【火】能量卡，打出 ${baseDamage} 點爆發傷害（${discardedCount} × 90）！`);
    }

    // 水君V 暴雪迴旋曲: 20 + 20 * 雙方備戰區寶可夢數量
    if (attack.name === '暴雪迴旋曲') {
      const totalBench = player.bench.length + opponent.bench.length;
      baseDamage = 20 + totalBench * 20;
      this.log(`❄️「暴雪迴旋曲」：雙方備戰區共 ${totalBench} 隻寶可夢，造成 ${baseDamage} 點傷害！`);
    }

    // 超級雪妖女ex 怨言: 50 * 對手手牌數量
    if (attack.name === '怨言') {
      baseDamage = 50 * opponent.hand.length;
      this.log(`👻「怨言」：對手手牌共 ${opponent.hand.length} 張，造成 ${baseDamage} 點傷害！`);
    }

    // 沙奈朵ex 奇蹟之力: 解除自身所有特殊狀態
    if (attack.name === '奇蹟之力' && Array.isArray(active.statusConditions) && active.statusConditions.length > 0) {
      active.statusConditions = [];
      this.log(`✨「奇蹟之力」：解除了「${active.name}」身上的所有特殊狀態！`);
    }

    // 傑拉奧拉 閃電急襲: 將這隻寶可夢身上附加的能量卡全部丟棄
    if (attack.name === '閃電急襲') {
      if (Array.isArray(active.attachedEnergy) && active.attachedEnergy.length > 0) {
        const discCount = active.attachedEnergy.length;
        while (active.attachedEnergy.length > 0) {
          player.discard.push(active.attachedEnergy.pop());
        }
        this.log(`⚡「閃電急襲」：已將「${active.name}」身上附加的 ${discCount} 張能量卡全部丟棄至棄牌區！`);
      }
    }

    // 熔蟻獸 舔舔捕捉: 從自己的牌庫選擇【火】寶可夢卡與「基本【火】能量」卡合計最多3張，在給對手看過後加入手牌並重洗牌庫
    if (attack.name === '舔舔捕捉') {
      const isFirePokemonOrBasicFireEnergy = (c) =>
        (c.supertype === 'pokemon' && Array.isArray(c.types) && c.types.includes('Fire')) ||
        (c.supertype === 'energy' && !(c.subtypes && c.subtypes.includes('Special')) && (c.energyType === 'Fire' || (c.name && c.name.includes('火'))));
      const targetIds = Array.isArray(params.targetCardIds) ? params.targetCardIds.slice(0, 3) : [];
      const addedNames = [];
      if (targetIds.length > 0) {
        targetIds.forEach(tId => {
          const tIdx = player.deck.findIndex(c => c.instanceId === tId && isFirePokemonOrBasicFireEnergy(c));
          if (tIdx !== -1) {
            const card = player.deck.splice(tIdx, 1)[0];
            player.hand.push(card);
            addedNames.push(card.name);
          }
        });
      } else if (!Array.isArray(params.targetCardIds)) {
        for (let k = 0; k < 3; k++) {
          const autoIdx = player.deck.findIndex(isFirePokemonOrBasicFireEnergy);
          if (autoIdx === -1) break;
          const card = player.deck.splice(autoIdx, 1)[0];
          player.hand.push(card);
          addedNames.push(card.name);
        }
      }
      player.deck = this._shuffle(player.deck);
      if (addedNames.length > 0) {
        this.log(`👅「舔舔捕捉」：${player.name} 從牌庫選擇了「${addedNames.join('」、「')}」給對手看過後加入手牌，並重洗牌庫！`);
      } else {
        this.log(`👅「舔舔捕捉」：${player.name} 檢索牌庫後未加入卡牌，並重洗牌庫。`);
      }
    }

    let finalDamage = baseDamage;
    const oppActive = opponent.active;

    if (oppActive && finalDamage > 0) {
      const attackerTypes = active.types || ['Colorless'];
      // Weakness: x2
      if (oppActive.weakness && attackerTypes.includes(oppActive.weakness.type)) {
        finalDamage *= 2;
        this.log(`🎯【擊中弱點！】受到對手「${oppActive.name}」的【${oppActive.weakness.type}】屬性弱點影響，傷害翻倍為 ${finalDamage} 點！`);
      }
      // Resistance: -30
      if (oppActive.resistance && attackerTypes.includes(oppActive.resistance.type)) {
        finalDamage = Math.max(0, finalDamage - 30);
        this.log(`🛡️【抵抗力防禦】對手抵抗力減免 30 點傷害，剩餘 ${finalDamage} 點！`);
      }

      oppActive.damage = (oppActive.damage || 0) + finalDamage;
      const effectiveMaxHp = oppActive.hp + (oppActive.maxHpBonus || 0);
      const remainingHp = Math.max(0, effectiveMaxHp - oppActive.damage);
      this.log(`💥 對「${oppActive.name}」造成了 ${finalDamage} 點傷害！（剩餘 HP: ${remainingHp} / ${effectiveMaxHp}）`);

      // Check Knock Out (昏厥)
      if (remainingHp <= 0) {
        this._handleKnockOut(opponent, player, oppActive);
      }
    }

    // Apply Special Condition from attack if opponent active survived
    if (oppActive && opponent.active === oppActive && this.status !== 'finished') {
      const atkText = attack.text || '';
      const explicitCond = attack.statusEffect;
      if (explicitCond) {
        this._applySpecialCondition(oppActive, explicitCond);
      } else if (atkText.includes('特殊狀態') || atkText.includes('中毒') || atkText.includes('灼傷') || atkText.includes('麻痺') || atkText.includes('睡眠') || atkText.includes('混亂')) {
        if (atkText.includes('中毒')) this._applySpecialCondition(oppActive, 'poisoned');
        if (atkText.includes('灼傷')) this._applySpecialCondition(oppActive, 'burned');
        if (atkText.includes('麻痺')) this._applySpecialCondition(oppActive, 'paralyzed');
        if (atkText.includes('睡眠')) this._applySpecialCondition(oppActive, 'asleep');
        if (atkText.includes('混亂')) this._applySpecialCondition(oppActive, 'confused');
      }
    }

    // Check if attacker fainted (e.g. Roaring Moon recoil)
    if (active) {
      const selfEffectiveHp = active.hp + (active.maxHpBonus || 0);
      if (active.damage >= selfEffectiveHp) {
        this._handleKnockOut(player, opponent, active);
      }
    }

    // Attack completes turn! Pass to next turn.
    if (this.status !== 'finished') {
      this.nextTurn();
    }

    return { success: true };
  }

  _handleKnockOut(faintedPlayer, attackerPlayer, faintedPokemon) {
    this.log(`💀【昏厥（氣絕）！】${faintedPlayer.name} 的「${faintedPokemon.name}」倒下了！`);
    // 記錄在對手回合中己方寶可夢昏厥（供吉雉雞ex 特性「扭轉乾坤」判斷）
    if (faintedPlayer.index !== this.activePlayerIndex) {
      faintedPlayer.koDuringLastOpponentTurn = true;
    }

    // Move fainted Pokemon and attached cards to discard
    faintedPlayer.discard.push(faintedPokemon, ...(faintedPokemon.attachedEnergy || []));
    if (faintedPokemon.attachedTool) faintedPlayer.discard.push(faintedPokemon.attachedTool);

    // Remove from active
    if (faintedPlayer.active && faintedPlayer.active.instanceId === faintedPokemon.instanceId) {
      faintedPlayer.active = null;
    }

    // Attacker takes prize cards (1 for normal, 2 for ex/V)
    const isEx = faintedPokemon.isEx || (faintedPokemon.subtypes && faintedPokemon.subtypes.includes('ex'));
    const prizeCountToTake = isEx ? 2 : 1;
    const takenPrizes = attackerPlayer.prizes.splice(0, Math.min(attackerPlayer.prizes.length, prizeCountToTake));
    attackerPlayer.hand.push(...takenPrizes);

    this.log(`🏆【獲取獎賞卡】「${faintedPokemon.name}」是 ${isEx ? '寶可夢ex（獲得 2 張）' : '普通寶可夢（獲得 1 張）'}！${attackerPlayer.name} 取得了 ${takenPrizes.length} 張獎賞卡（剩餘目標：${attackerPlayer.prizes.length} 張）！`);

    // WIN CONDITION 1: 勝負條件 2: 拿完所有獎賞卡 (一般對戰為 6 張)
    if (attackerPlayer.prizes.length === 0) {
      this.finishGame(attackerPlayer.index, `【對戰勝利！】${attackerPlayer.name} 率先拿完了所有的 6 張獎賞卡，贏得對戰榮耀！`);
      return;
    }

    // Check if faintedPlayer has any Pokémon left
    // WIN CONDITION 2: 勝負條件 3: 對手場上（戰鬥區＋備戰區）沒有任何寶可夢可替補上戰鬥區
    if (faintedPlayer.bench.length === 0 && !faintedPlayer.active) {
      this.finishGame(attackerPlayer.index, `【對戰勝利！】${faintedPlayer.name} 場上與備戰區皆無任何寶可夢可替換，由 ${attackerPlayer.name} 獲勝！`);
      return;
    }

    // Promote new active from bench
    if (!faintedPlayer.active && faintedPlayer.bench.length > 0) {
      const newActive = faintedPlayer.bench.shift();
      faintedPlayer.active = newActive;
      this.log(`🔄 備戰替補：${faintedPlayer.name} 將備戰區的「${newActive.name}」替換推上戰鬥場！`);
    }
  }

  finishGame(winnerIndex, reason) {
    this.status = 'finished';
    this.winner = winnerIndex;
    this.winReason = reason;
    this.log(`========================================`);
    this.log(`🎉 對戰結束！獲勝者：${this.players[winnerIndex].name}！`);
    this.log(`勝利原因：${reason}`);
    this.log(`========================================`);
  }

  /**
   * Return client-safe state view
   */
  getState(forPlayerIndex = null) {
    return {
      id: this.id,
      status: this.status,
      winner: this.winner,
      winReason: this.winReason,
      turnNumber: this.turnNumber,
      activePlayerIndex: this.activePlayerIndex,
      firstPlayerIndex: this.firstPlayerIndex,
      logs: this.logs.slice(-30), // last 30 logs
      players: this.players.map((p, idx) => {
        const isSelf = forPlayerIndex === null || forPlayerIndex === idx;
        return {
          index: p.index,
          name: p.name,
          isAi: p.isAi,
          deckCount: p.deck.length,
          deckCards: isSelf ? p.deck.map(c => ({ ...c })) : [],
          prizeCount: p.prizes.length,
          discardCount: p.discard.length,
          discard: p.discard,
          active: p.active ? {
            ...p.active,
            attachedEnergyCount: (p.active.attachedEnergy || []).length,
            attachedEnergy: p.active.attachedEnergy || [],
            attachedTool: p.active.attachedTool,
            statusConditions: p.active.statusConditions || [],
            currentHp: Math.max(0, (p.active.hp + (p.active.maxHpBonus || 0)) - (p.active.damage || 0)),
            maxHp: p.active.hp + (p.active.maxHpBonus || 0)
          } : null,
          bench: p.bench.map(b => ({
            ...b,
            attachedEnergyCount: (b.attachedEnergy || []).length,
            attachedEnergy: b.attachedEnergy || [],
            attachedTool: b.attachedTool,
            statusConditions: b.statusConditions || [],
            currentHp: Math.max(0, (b.hp + (b.maxHpBonus || 0)) - (b.damage || 0)),
            maxHp: b.hp + (b.maxHpBonus || 0)
          })),
          // Reveal hand only to self or spectator
          hand: isSelf ? p.hand : p.hand.map(() => ({ hidden: true })),
          handCount: p.hand.length,
          koDuringLastOpponentTurn: Boolean(p.koDuringLastOpponentTurn),
          turnFlags: p.turnFlags
        };
      })
    };
  }
}

module.exports = {
  PTCGGame
};
