/*
 * selftest-core.js —— 离线 AI 自测核心（不参与正常游戏流程）
 * 职责：固定种子随机、可控虚拟时钟、AI 对 AI 单局模拟、相邻关卡批量对测、7×7 矩阵统计。
 * 设计要点：
 *  - ai.js 的 chooseMove 固定把调用方当“白方”。要让它执黑，传入把黑白棋子互换的镜像棋盘，
 *    返回坐标在真实棋盘上等价有效，从而无需改动 ai.js 即可让任意关卡执黑或执白。
 *  - 固定种子：覆盖 Math.random 为 mulberry32；Zobrist 哈希在 ai.js 内用固定初值。
 *  - 可复现：搜索截止依赖时间，因此用虚拟时钟替代 performance.now，让“思考毫秒数”按虚拟步进，
 *    与真实机器速度无关；同一 seed 与同一虚拟步进下，重跑得到同一结果。
 *  - 本文件不操作 DOM，浏览器与 Node 均可加载（依赖 window.GomokuGame / window.GomokuAI）。
 */
(function (global) {
  'use strict';

  var Game = global.GomokuGame;
  var AI = global.GomokuAI;
  if (!Game || !AI) throw new Error('selftest-core 需要在 game.js 与 ai.js 之后加载');

  /* ---------------- 固定种子随机 ---------------- */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  var originalRandom = Math.random;
  var currentRandom = originalRandom;

  function installSeed(seed) {
    currentRandom = mulberry32(seed >>> 0);
    Math.random = currentRandom;
  }
  function restoreRandom() { Math.random = originalRandom; }

  /* ---------------- 可控虚拟时钟 ---------------- */
  // 让 ai.js 的 now() 返回虚拟时间：每次步进固定毫秒，使搜索截止可复现。
  var originalNow = null;
  var virtualTime = 0;
  var stepMs = 2;

  function installClock(step) {
    stepMs = step || 2;
    virtualTime = 0;
    if (!originalNow) {
      originalNow = (global.performance && typeof performance.now === 'function')
        ? performance.now.bind(performance)
        : function () { return Date.now(); };
    }
    global.__selftestRealNow = originalNow;
    if (global.performance) {
      // 每次读取虚拟时间都自动步进：ai.js 搜索内部按节点周期读到递增时间，
      // 于是搜索在固定的“虚拟毫秒预算”处截止，与真实机器速度无关，可复现。
      global.performance.now = function () {
        virtualTime += stepMs;
        return virtualTime;
      };
    }
  }
  function advanceClock() { virtualTime += stepMs; }
  function restoreClock() {
    if (originalNow && global.performance) global.performance.now = originalNow;
  }
  function realNow() {
    return originalNow ? originalNow() : Date.now();
  }

  /* ---------------- 棋盘镜像：让 AI 可执黑 ---------------- */
  function swapStone(v) { return v === Game.BLACK ? Game.WHITE : (v === Game.WHITE ? Game.BLACK : Game.EMPTY); }
  function mirrored(board) {
    var out = [];
    for (var y = 0; y < Game.SIZE; y++) {
      var row = [];
      for (var x = 0; x < Game.SIZE; x++) row.push(swapStone(board[y][x]));
      out.push(row);
    }
    return out;
  }
  function stoneOf(role) { return role === 'black' ? Game.BLACK : Game.WHITE; }

  // role 为“该 AI 在本局真实执子颜色”。执黑时用镜像盘，执白时直接用原盘。
  function chooseForRole(board, role, level, limit) {
    var view = role === 'black' ? mirrored(board) : board;
    return AI.chooseMove(view, level, limit);
  }

  /* ---------------- 单局模拟 ---------------- */
  var MAX_PLIES = 225; // 15×15 棋盘容量

  function playOneGame(blackLevel, whiteLevel, opts) {
    opts = opts || {};
    var board = Game.createBoard();
    // 默认按真实关卡时限；若 opts.limit 明确给出则统一覆盖（便于统一截止档测试）
    var limitByLevel = { 1: 300, 2: 300, 3: 300, 4: 300, 5: 300, 6: 600, 7: 1500 };
    var limit = (opts.limit === 0 || opts.limit == null) ? null : (opts.limit || 300);
    var capture = opts.capture !== false;
    var plies = 0;
    var winner = 'draw'; // 'black' | 'white' | 'draw'
    var aiStepTimes = { black: [], white: [] };
    var aiStepTimesByLevel = {};

    AI.clearTT(); // 每局清空置换表，避免跨局污染，保证可复现

    while (plies < MAX_PLIES) {
      var role = plies % 2 === 0 ? 'black' : 'white';
      var level = role === 'black' ? blackLevel : whiteLevel;
      var t0 = realNow();
      var stepLimit = limit == null ? (limitByLevel[level] || 300) : limit;
      var mv = chooseForRole(board, role, level, stepLimit);
      var dt = realNow() - t0;
      if (capture) {
        aiStepTimes[role].push(dt);
        (aiStepTimesByLevel[level] = aiStepTimesByLevel[level] || []).push(dt);
      }
      // 虚拟时钟按步推进：即使真实机器很快，搜索的“截止节奏”也固定
      advanceClock();
      if (!mv || !Game.inside(mv.x, mv.y) || Game.stoneAt(board, mv.x, mv.y) !== Game.EMPTY) break;

      var stone = stoneOf(role);
      board[mv.y][mv.x] = stone;
      plies++;
      if (Game.isWinAt(board, mv.x, mv.y, role)) { winner = role; break; }
    }
    return {
      blackLevel: blackLevel,
      whiteLevel: whiteLevel,
      winner: winner,
      plies: plies,
      aiStepTimes: aiStepTimes,
      aiStepTimesByLevel: aiStepTimesByLevel,
      // 该局是否达到 225 手仍无胜负
      exhausted: plies >= MAX_PLIES && winner === 'draw'
    };
  }

  /* ---------------- 批量对测 ---------------- */
  // 相邻关卡对：低关固定执黑打一批，再交换先后手打一批。
  // 局数分档：L1-L4 每对 40 局；L5-L6 每对 20 局；涉及 L7 每对 10 局。
  function gamesForPair(low, high) {
    if (high === 7 || low === 7) return 10;
    if (low >= 5) return 20;
    return 40;
  }

  function buildSchedule() {
    var schedule = [];
    for (var low = 1; low <= 6; low++) {
      var high = low + 1;
      var n = gamesForPair(low, high);
      for (var i = 0; i < n; i++) {
        // 同一对里奇数局低关执黑、偶数局低关执白，交换先后手
        var lowIsBlack = (i % 2 === 0);
        schedule.push({
          pair: low + '-' + high,
          low: low,
          high: high,
          blackLevel: lowIsBlack ? low : high,
          whiteLevel: lowIsBlack ? high : low,
          index: i,
          total: n
        });
      }
    }
    return schedule;
  }

  function avg(list) {
    if (!list || !list.length) return 0;
    var s = 0;
    for (var i = 0; i < list.length; i++) s += list[i];
    return s / list.length;
  }

  // results: 每局结果数组；返回 7×7 矩阵、每关平均手数、每关平均单步耗时。
  function summarize(results) {
    var matrix = [];
    var i, j;
    for (i = 1; i <= 7; i++) {
      var row = [];
      for (j = 1; j <= 7; j++) row.push(null);
      matrix.push(row);
    }
    // pairWins[low+'_'+high] = { games, lowWins, highWins, draws }
    var pairWins = {};
    var levelPlies = {};   // level -> 手数数组（按参与该局的等级记录）
    var levelStepMs = {};  // level -> 单步耗时数组
    var levelGames = {};

    results.forEach(function (r) {
      var lo = Math.min(r.blackLevel, r.whiteLevel);
      var hi = Math.max(r.blackLevel, r.whiteLevel);
      var key = lo + '_' + hi;
      var p = pairWins[key] || (pairWins[key] = { games: 0, lowWins: 0, highWins: 0, draws: 0 });
      p.games++;
      var lowColor = (r.blackLevel === lo) ? 'black' : 'white';
      if (r.winner === 'draw') p.draws++;
      else if (r.winner === lowColor) p.lowWins++;
      else p.highWins++;

      [r.blackLevel, r.whiteLevel].forEach(function (lv) {
        (levelPlies[lv] = levelPlies[lv] || []).push(r.plies);
        (levelGames[lv] = levelGames[lv] || 0);
        levelGames[lv]++;
      });
      Object.keys(r.aiStepTimesByLevel).forEach(function (lv) {
        if (!levelStepMs[lv]) levelStepMs[lv] = [];
        levelStepMs[lv] = levelStepMs[lv].concat(r.aiStepTimesByLevel[lv]);
      });
    });

    Object.keys(pairWins).forEach(function (key) {
      var parts = key.split('_');
      var lo = parseInt(parts[0], 10), hi = parseInt(parts[1], 10);
      var p = pairWins[key];
      // 矩阵单元 matrix[lo][hi] = 低关对高关的“得分率”：胜=1，和=0.5（该视角）
      var score = (p.lowWins + 0.5 * p.draws) / p.games;
      matrix[lo - 1][hi - 1] = Number((score * 100).toFixed(1));
      matrix[hi - 1][lo - 1] = Number(((1 - score) * 100).toFixed(1));
    });

    var perLevel = [];
    for (i = 1; i <= 7; i++) {
      perLevel.push({
        level: i,
        games: levelGames[i] || 0,
        avgPlies: Number(avg(levelPlies[i]).toFixed(2)),
        avgStepMs: Number(avg(levelStepMs[i]).toFixed(3)),
        steps: (levelStepMs[i] || []).length
      });
    }
    return { matrix: matrix, perLevel: perLevel, pairWins: pairWins, totalGames: results.length };
  }

  /* ---------------- 五档优化基准（实测，非估算） ---------------- */
  // 用同一批固定局面，分别测：纯 Minimax / 候选剪枝 / +αβ / +迭代加深 / +置换表。
  function makeBenchmarkBoards(count) {
    var boards = [];
    var seed = 20261212;
    var rand = mulberry32(seed);
    for (var b = 0; b < count; b++) {
      var board = Game.createBoard();
      var role = 'black';
      for (var s = 0; s < 6; s++) {
        var empties = Game.legalMoves(board);
        var m = empties[Math.floor(rand() * empties.length)];
        board[m.y][m.x] = stoneOf(role);
        role = role === 'black' ? 'white' : 'black';
      }
      boards.push(board);
    }
    return boards;
  }

  function hashString(board) {
    var s = '';
    for (var y = 0; y < Game.SIZE; y++) for (var x = 0; x < Game.SIZE; x++) s += board[y][x];
    return s;
  }

  function runBenchmark(opts) {
    opts = opts || {};
    var boards = opts.boards || makeBenchmarkBoards(opts.positions || 5);
    var targetDepth = opts.depth || 2;
    var aiRole = 'white';
    var WIN = 90000000;

    function search(board, depth, alpha, beta, side, ctx, cfg, plyFromRoot) {
      ctx.nodes++;
      if (cfg.useTT) {
        var tk = hashString(board) + '|' + depth + '|' + side;
        var hit = ctx.tt[tk];
        if (hit && hit.depth >= depth) {
          ctx.ttHits++;
          return hit.val;
        }
      }
      if (depth <= 0) return AI.evaluate(board, aiRole);
      var cand = cfg.usePrune
        ? AI.candidateMoves(board, side, cfg.topN || 14)
        : Game.legalMoves(board).map(function (m) { return { x: m.x, y: m.y }; });
      if (!cand.length) return AI.evaluate(board, aiRole);
      // 排序：进攻分优先，稳定顺序
      cand = cand.slice().sort(function (a, b) { return b.attack - a.attack; });
      var maximizing = side === aiRole;
      var best = maximizing ? -Infinity : Infinity;
      var origAlpha = alpha, origBeta = beta;
      for (var i = 0; i < cand.length; i++) {
        var m = cand[i];
        if (board[m.y][m.x] !== Game.EMPTY) continue;
        var stone = stoneOf(side);
        board[m.y][m.x] = stone;
        var val;
        if (Game.isWinAt(board, m.x, m.y, side)) {
          val = maximizing ? (WIN - plyFromRoot) : -(WIN - plyFromRoot);
        } else {
          val = search(board, depth - 1, alpha, beta, side === 'black' ? 'white' : 'black', ctx, cfg, plyFromRoot + 1);
        }
        board[m.y][m.x] = Game.EMPTY;
        if (maximizing) {
          if (val > best) best = val;
          if (cfg.useAB && best > alpha) alpha = best;
        } else {
          if (val < best) best = val;
          if (cfg.useAB && best < beta) beta = best;
        }
        if (cfg.useAB && alpha >= beta) break;
      }
      if (cfg.useTT) {
        ctx.tt[hashString(board) + '|' + depth + '|' + side] = { depth: depth, val: best };
      }
      return best;
    }

    function ids(board, depth, ctx, cfg) {
      var start = Math.min(2, depth); // depth=1 时也从 1 起跑，保证浅层基准有数据
      for (var d = start; d <= depth; d++) {
        // 迭代加深：逐层加深到目标深度，节点数按各层累加统计。
        search(board, d, -Infinity, Infinity, aiRole, ctx, cfg, 0);
      }
    }

    var configs = [
      { name: '纯 Minimax', cfg: { usePrune: false, useAB: false, useTT: false, useIDS: false } },
      { name: '加候选点剪枝', cfg: { usePrune: true, useAB: false, useTT: false, useIDS: false } },
      { name: '加 Alpha-Beta', cfg: { usePrune: true, useAB: true, useTT: false, useIDS: false } },
      { name: '加迭代加深', cfg: { usePrune: true, useAB: true, useTT: false, useIDS: true } },
      { name: '加置换表', cfg: { usePrune: true, useAB: true, useTT: true, useIDS: true } }
    ];

    return configs.map(function (c) {
      var totalNodes = 0, totalMs = 0, totalHits = 0;
      boards.forEach(function (board) {
        var ctx = { nodes: 0, ttHits: 0, tt: Object.create(null) };
        var t0 = realNow();
        if (c.cfg.useIDS) ids(board, targetDepth, ctx, c.cfg);
        else search(board, targetDepth, -Infinity, Infinity, aiRole, ctx, c.cfg, 0);
        totalMs += realNow() - t0;
        totalNodes += ctx.nodes;
        totalHits += ctx.ttHits;
      });
      return {
        name: c.name,
        depth: targetDepth,
        positions: boards.length,
        avgNodes: Math.round(totalNodes / boards.length),
        avgMs: Number((totalMs / boards.length).toFixed(2)),
        ttHits: totalHits
      };
    });
  }

  /* ---------------- 对外 ---------------- */
  global.GomokuSelfTest = {
    installSeed: installSeed,
    restoreRandom: restoreRandom,
    installClock: installClock,
    advanceClock: advanceClock,
    restoreClock: restoreClock,
    realNow: realNow,
    mirrored: mirrored,
    chooseForRole: chooseForRole,
    playOneGame: playOneGame,
    gamesForPair: gamesForPair,
    buildSchedule: buildSchedule,
    summarize: summarize,
    makeBenchmarkBoards: makeBenchmarkBoards,
    runBenchmark: runBenchmark,
    mulberry32: mulberry32
  };
})(typeof window !== 'undefined' ? window : globalThis);
