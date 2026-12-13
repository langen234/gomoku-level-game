/*
 * store.js —— 数据层
 * localStorage key 统一使用 gomoku_ 前缀；写入失败时降级为内存存储并通知入口层。
 * 本文件不依赖 DOM，通过 setNoticeHandler 回调把提示交给 main.js 显示。
 * 本轮新增：gomoku_progress 闯关进度、对局记录 mode/runId/levelAtRun 字段、分模式统计与闯关分组。
 */
(function (global) {
  'use strict';

  var Game = global.GomokuGame;
  var AI = global.GomokuAI;

  var PREFIX = 'gomoku_';
  var KEY_RECORDS = PREFIX + 'records';
  var KEY_SETTINGS = PREFIX + 'settings';
  var KEY_PROGRESS = PREFIX + 'progress';

  var DEFAULT_SETTINGS = {
    theme: 'wood',
    showCoord: true,
    sound: false,
    lastPlayerName: ''
  };

  var DEFAULT_PROGRESS = {
    currentLevel: 1,
    lives: 1,
    maxUnlocked: 1,
    bestLevel: 1,
    bestClearTime: null,
    clearCount: 0,
    runId: '',
    runStartTime: 0
  };

  var memoryStore = Object.create(null);
  var useMemory = false;
  var noticeHandler = function (msg, type) {
    if (global.console && console.warn) console.warn('[store] ' + msg);
  };

  function setNoticeHandler(fn) {
    if (typeof fn === 'function') noticeHandler = fn;
  }

  function notify(msg, type) {
    noticeHandler(msg, type || 'error');
  }

  function readRaw(key) {
    if (useMemory) return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : null;
    try {
      return global.localStorage.getItem(key);
    } catch (e) {
      useMemory = true;
      notify('本地存储读取失败，已切换为内存存储（刷新后数据可能丢失）。', 'error');
      return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : null;
    }
  }

  function writeRaw(key, value) {
    if (useMemory) {
      memoryStore[key] = value;
      return false;
    }
    try {
      global.localStorage.setItem(key, value);
      return true;
    } catch (e) {
      useMemory = true;
      memoryStore[key] = value;
      notify('本地存储写入失败（隐私模式或容量超限），已切换为内存存储：本次操作仍有效，但刷新后数据可能丢失。', 'error');
      return false;
    }
  }

  function isStorageDegraded() {
    return useMemory;
  }

  function cloneProgress() {
    return Object.assign({}, DEFAULT_PROGRESS);
  }

  function isValidMove(m) {
    return m && typeof m === 'object'
      && Number.isInteger(m.x) && m.x >= 0 && m.x < Game.SIZE
      && Number.isInteger(m.y) && m.y >= 0 && m.y < Game.SIZE
      && (m.role === 'black' || m.role === 'white')
      && typeof m.t === 'number' && isFinite(m.t);
  }

  function isValidRecord(r) {
    if (!r || typeof r !== 'object') return false;
    if (typeof r.id !== 'string' || !r.id) return false;
    if (typeof r.playerName !== 'string' || !r.playerName.trim() || r.playerName.length > 10) return false;
    if (!AI.isValidLevel(r.level)) return false;
    if (r.firstPlayer !== 'player' && r.firstPlayer !== 'ai') return false;
    if (!Array.isArray(r.moves)) return false;
    if (['playing', 'playerWin', 'aiWin', 'draw'].indexOf(r.result) < 0) return false;
    if (typeof r.startTime !== 'number' || !isFinite(r.startTime)) return false;
    if (r.endTime !== null && (typeof r.endTime !== 'number' || !isFinite(r.endTime))) return false;
    if (typeof r.duration !== 'number' || !isFinite(r.duration)) return false;
    if (r.result === 'playing' && r.endTime !== null) return false;

    // 新增字段：缺失视为旧版存档，兼容；出现但非法则视为损坏。
    if (r.mode !== undefined && r.mode !== 'gauntlet' && r.mode !== 'practice') return false;
    if (r.runId !== undefined && typeof r.runId !== 'string') return false;
    if (r.levelAtRun !== undefined && !AI.isValidLevel(r.levelAtRun)) return false;
    if (r.undoUsed !== undefined && typeof r.undoUsed !== 'boolean') return false;

    var occupied = Object.create(null);
    var expected = r.firstPlayer === 'player' ? 'black' : 'white';
    for (var i = 0; i < r.moves.length; i++) {
      var m = r.moves[i];
      if (!isValidMove(m)) return false;
      var key = m.x + ',' + m.y;
      if (occupied[key]) return false; // 同一交叉点重复落子，视为损坏
      occupied[key] = 1;
      if (m.role !== expected) return false; // 未交替落子，视为损坏
      expected = expected === 'black' ? 'white' : 'black';
    }
    return true;
  }

  function normalizeRecord(r) {
    if (!r.mode) r.mode = 'practice';
    if (typeof r.runId !== 'string') r.runId = '';
    if (!AI.isValidLevel(r.levelAtRun)) r.levelAtRun = r.level;
    if (typeof r.undoUsed !== 'boolean') r.undoUsed = false; // 旧存档兼容：默认未用悔棋
    return r;
  }

  function getRecords() {
    var raw = readRaw(KEY_RECORDS);
    if (raw === null) return [];
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      notify('对局存档解析失败，已清空损坏的存档。', 'error');
      writeRaw(KEY_RECORDS, '[]');
      return [];
    }
    if (!Array.isArray(parsed)) {
      notify('对局存档格式错误，已清空损坏的存档。', 'error');
      writeRaw(KEY_RECORDS, '[]');
      return [];
    }
    var clean = parsed.filter(isValidRecord).map(normalizeRecord);
    if (clean.length !== parsed.length) {
      notify('检测到 ' + (parsed.length - clean.length) + ' 条损坏的存档（含未完成的对局），已自动丢弃。', 'error');
      writeRaw(KEY_RECORDS, JSON.stringify(clean));
    }
    return clean;
  }

  function saveRecords(records) {
    return writeRaw(KEY_RECORDS, JSON.stringify(records || []));
  }

  function addRecord(record) {
    var records = getRecords();
    records.push(normalizeRecord(record));
    saveRecords(records);
    return record;
  }

  function updateRecord(id, patch) {
    var records = getRecords();
    for (var i = 0; i < records.length; i++) {
      if (records[i].id === id) {
        Object.keys(patch).forEach(function (k) { records[i][k] = patch[k]; });
        normalizeRecord(records[i]);
        saveRecords(records);
        return records[i];
      }
    }
    return null;
  }

  function deleteRecord(id) {
    var records = getRecords();
    var next = records.filter(function (r) { return r.id !== id; });
    if (next.length === records.length) return false;
    saveRecords(next);
    return true;
  }

  function getPlayingRecord(name) {
    var records = getRecords();
    for (var i = records.length - 1; i >= 0; i--) {
      if (records[i].result === 'playing' && (!name || records[i].playerName === name)) return records[i];
    }
    return null;
  }

  function getSettings() {
    var raw = readRaw(KEY_SETTINGS);
    if (!raw) return Object.assign({}, DEFAULT_SETTINGS);
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return Object.assign({}, DEFAULT_SETTINGS);
      return {
        theme: parsed.theme === 'dark' ? 'dark' : 'wood',
        showCoord: parsed.showCoord !== false,
        sound: parsed.sound === true,
        lastPlayerName: typeof parsed.lastPlayerName === 'string' ? parsed.lastPlayerName.slice(0, 10) : ''
      };
    } catch (e) {
      notify('设置数据损坏，已恢复默认设置。', 'error');
      return Object.assign({}, DEFAULT_SETTINGS);
    }
  }

  function saveSettings(settings) {
    var s = getSettings();
    Object.assign(s, settings || {});
    writeRaw(KEY_SETTINGS, JSON.stringify(s));
    return s;
  }

  function isValidProgress(p) {
    if (!p || typeof p !== 'object') return false;
    // 闯关固定 1 条命：只允许 0（失败待结算）或 1（本轮进行中）。
    if (!Number.isInteger(p.lives) || p.lives < 0 || p.lives > 1) return false;
    if (!Number.isInteger(p.currentLevel) || p.currentLevel < 1 || p.currentLevel > 7) return false;
    if (!Number.isInteger(p.maxUnlocked) || p.maxUnlocked < 1 || p.maxUnlocked > 7) return false;
    if (!Number.isInteger(p.bestLevel) || p.bestLevel < 1 || p.bestLevel > 7) return false;
    if (p.bestLevel < p.maxUnlocked) return false;
    if (!Number.isInteger(p.clearCount) || p.clearCount < 0) return false;
    if (p.bestClearTime !== null && (typeof p.bestClearTime !== 'number' || !isFinite(p.bestClearTime) || p.bestClearTime < 0)) return false;
    if (typeof p.runId !== 'string') return false;
    if (typeof p.runStartTime !== 'number' || !isFinite(p.runStartTime) || p.runStartTime < 0) return false;
    return true;
  }

  function getProgress() {
    var raw = readRaw(KEY_PROGRESS);
    if (raw === null) return cloneProgress();
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      parsed = null;
    }
    if (!isValidProgress(parsed)) {
      // 兼容旧版进度：旧数据带 hardcore 字段且 lives 可能为 2/3。
      // 本版固定 1 命，将旧进度归一化为 1 命并保留历史记录，避免玩家进度丢失。
      if (parsed && typeof parsed === 'object' && typeof parsed.hardcore === 'boolean') {
        var migrated = {
          currentLevel: parsed.currentLevel,
          lives: Number.isInteger(parsed.lives) && parsed.lives >= 0 ? Math.min(1, parsed.lives) : 1,
          maxUnlocked: parsed.maxUnlocked,
          bestLevel: parsed.bestLevel,
          bestClearTime: parsed.bestClearTime,
          clearCount: parsed.clearCount,
          runId: parsed.runId,
          runStartTime: parsed.runStartTime
        };
        if (isValidProgress(migrated)) {
          notify('闯关规则已更新为固定 1 条命，旧进度已自动迁移（历史记录保留）。', 'success');
          writeRaw(KEY_PROGRESS, JSON.stringify(migrated));
          return migrated;
        }
      }
      notify('闯关进度数据损坏或字段缺失，已重置为第 1 关（历史最高关卡与最快通关用时已从进度文件中移除，请重新积累）。', 'error');
      writeRaw(KEY_PROGRESS, JSON.stringify(DEFAULT_PROGRESS));
      return cloneProgress();
    }
    return {
      currentLevel: parsed.currentLevel,
      lives: parsed.lives,
      maxUnlocked: parsed.maxUnlocked,
      bestLevel: parsed.bestLevel,
      bestClearTime: parsed.bestClearTime,
      clearCount: parsed.clearCount,
      runId: parsed.runId,
      runStartTime: parsed.runStartTime
    };
  }

  function saveProgress(progress) {
    var p = progress || cloneProgress();
    if (!isValidProgress(p)) {
      notify('闯关进度写入被拒绝：字段不合法，已忽略本次写入。', 'error');
      return getProgress();
    }
    writeRaw(KEY_PROGRESS, JSON.stringify({
      currentLevel: p.currentLevel,
      lives: p.lives,
      maxUnlocked: p.maxUnlocked,
      bestLevel: p.bestLevel,
      bestClearTime: p.bestClearTime,
      clearCount: p.clearCount,
      runId: p.runId,
      runStartTime: p.runStartTime
    }));
    return p;
  }

  function blankStat() {
    return { total: 0, playing: 0, wins: 0, losses: 0, draws: 0, rate: 0 };
  }

  function computeStats(records) {
    var wins = 0, losses = 0, draws = 0, playing = 0;
    var perLevel = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 };
    var byMode = { gauntlet: blankStat(), practice: blankStat() };

    (records || []).forEach(function (r) {
      var key = r.mode === 'gauntlet' ? 'gauntlet' : 'practice';
      var s = byMode[key];
      s.total++;
      if (r.result === 'playerWin') {
        wins++; s.wins++; perLevel[r.level] = (perLevel[r.level] || 0) + 1;
      } else if (r.result === 'aiWin') { losses++; s.losses++; }
      else if (r.result === 'draw') { draws++; s.draws++; }
      else { playing++; s.playing++; }
    });

    var finished = wins + losses + draws; // 分母只算已结束对局；和棋计入分母但不计入分子
    Object.keys(byMode).forEach(function (k) {
      var s = byMode[k];
      var f = s.wins + s.losses + s.draws;
      s.rate = f ? s.wins / f : 0;
    });

    // 当前连败：按结束时间（未完成对局用开始时间）倒序，连续 aiWin 才算。
    var lossStreak = 0;
    (records || []).slice().sort(function (a, b) {
      return (b.endTime || b.startTime) - (a.endTime || a.startTime);
    }).some(function (r) {
      if (r.result === 'aiWin') { lossStreak++; return false; }
      return true;
    });

    return {
      total: (records || []).length,
      playing: playing,
      wins: wins,
      losses: losses,
      draws: draws,
      rate: finished ? wins / finished : 0,
      perLevel: perLevel,
      byMode: byMode,
      lossStreak: lossStreak
    };
  }

  function groupRuns(records) {
    var map = Object.create(null);
    var out = [];
    (records || []).forEach(function (r) {
      if (r.mode !== 'gauntlet' || !r.runId) return;
      var g = map[r.runId];
      if (!g) {
        g = {
          runId: r.runId,
          playerName: r.playerName,
          start: r.startTime,
          end: r.startTime,
          reached: 0,
          wins: 0,
          losses: 0,
          draws: 0,
          playing: 0,
          cleared: false
        };
        map[r.runId] = g;
        out.push(g);
      }
      g.start = Math.min(g.start, r.startTime);
      g.end = Math.max(g.end, r.endTime || r.startTime);
      g.reached = Math.max(g.reached, r.levelAtRun || r.level);
      if (r.result === 'playerWin') g.wins++;
      else if (r.result === 'aiWin') g.losses++;
      else if (r.result === 'draw') g.draws++;
      else g.playing++;
      if (r.level === 7 && r.result === 'playerWin') g.cleared = true;
    });
    out.forEach(function (g) {
      g.duration = Math.max(0, Math.round((g.end - g.start) / 1000));
    });
    return out.sort(function (a, b) { return b.start - a.start; });
  }

  global.GomokuStore = {
    KEY_RECORDS: KEY_RECORDS,
    KEY_SETTINGS: KEY_SETTINGS,
    KEY_PROGRESS: KEY_PROGRESS,
    DEFAULT_PROGRESS: DEFAULT_PROGRESS,
    isValidRecord: isValidRecord,
    isValidProgress: isValidProgress,
    setNoticeHandler: setNoticeHandler,
    isStorageDegraded: isStorageDegraded,
    getRecords: getRecords,
    saveRecords: saveRecords,
    addRecord: addRecord,
    updateRecord: updateRecord,
    deleteRecord: deleteRecord,
    getPlayingRecord: getPlayingRecord,
    getSettings: getSettings,
    saveSettings: saveSettings,
    getProgress: getProgress,
    saveProgress: saveProgress,
    computeStats: computeStats,
    groupRuns: groupRuns
  };
})(window);
