/*
 * ai.js —— AI 层（L1/L2 为随机基线，L3/L4 为轻度贪心；L3–L7 为本轮真实算法）
 * 对外入口：chooseMove(board, level, timeLimit)
 * 为兼容上一轮入口，也接受 chooseMove(level, board, context)。
 * 本文件不操作页面结构；调试面板由本文件按需动态注入，关闭时不存在。
 */
(function (global) {
  'use strict';

  var Game = global.GomokuGame;
  var SIZE = Game ? Game.SIZE : 15;

  var LEVELS = [
    { id: 1, name: '随机小兵', depth: 0, mode: 'random', noise: 1.0, vcf: false },
    { id: 2, name: '新手', depth: 1, mode: 'block5', noise: 0.8, vcf: false },
    { id: 3, name: '学徒', depth: 1, mode: 'greedy', noise: 0, vcf: false },
    { id: 4, name: '熟练', depth: 1, mode: 'greedy', noise: 0.35, vcf: false },
    { id: 5, name: '老手', depth: 3, mode: 'search', noise: 0, vcf: false },
    { id: 6, name: '高手', depth: 4, mode: 'search', noise: 0, vcf: false },
    { id: 7, name: '大师', depth: 6, mode: 'search', noise: 0, vcf: true, timeLimit: 1000 }
  ];

  var SCORE = {
    FIVE: 10000000,
    LIVE_FOUR: 1000000,
    RUSH_FOUR: 100000,
    LIVE_THREE: 50000,
    SLEEP_THREE: 5000,
    LIVE_TWO: 1000,
    SLEEP_TWO: 200
  };

  var INF = 100000000;
  var WIN_SCORE = 90000000;
  var DEFENSE_FACTOR = 1.1;
  var CANDIDATE_LIMIT = 14;
  var TT_LIMIT = 1000000;

  var TT = Object.create(null);
  var ttCount = 0;
  var lastDebug = null;
  var debugEl = null;
  var debugVisible = false;

  function now() {
    return (global.performance && global.performance.now)
      ? global.performance.now() : Date.now();
  }

  function isValidLevel(level) {
    return typeof level === 'number' && level >= 1 && level <= 7 && Number.isInteger(level);
  }

  function getLevel(level) {
    return LEVELS.find(function (l) { return l.id === level; }) || null;
  }

  function roleStone(role) { return role === 'black' ? Game.BLACK : Game.WHITE; }
  function opponent(role) { return role === 'black' ? 'white' : 'black'; }

  function randomPick(list) {
    if (!list || !list.length) return null;
    return list[Math.floor(Math.random() * list.length)];
  }

  function randomLegal(board) { return randomPick(Game.legalMoves(board)); }
  function randomNearby(board) { return randomPick(Game.nearbyMoves(board, 2)); }

  // 轻度贪心用：按权重从前 N 个候选点里随机挑一个，权重和应为 1
  function weightedPick(list, weights) {
    if (!list || !list.length) return null;
    var r = Math.random();
    var acc = 0;
    for (var i = 0; i < list.length; i++) {
      acc += (weights[i] || 0);
      if (r <= acc) return list[i];
    }
    return list[list.length - 1];
  }

  /* ---------------- Zobrist ---------------- */
  var zSeed = 0x1a2b3c4d;
  function nextRand() {
    zSeed ^= zSeed << 13;
    zSeed ^= zSeed >>> 17;
    zSeed ^= zSeed << 5;
    return zSeed >>> 0;
  }
  var ZOBRIST = [];
  for (var zi = 0; zi < SIZE; zi++) {
    ZOBRIST[zi] = [];
    for (var zj = 0; zj < SIZE; zj++) {
      ZOBRIST[zi][zj] = [0, nextRand(), nextRand()];
    }
  }

  function hashBoard(board) {
    var h = 0;
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        var s = board[y][x];
        if (s) h ^= ZOBRIST[y][x][s];
      }
    }
    return h >>> 0;
  }

  function clearTT() {
    TT = Object.create(null);
    ttCount = 0;
  }

  function ttGet(key) { return TT[key] || null; }

  function ttPut(key, entry) {
    if (ttCount >= TT_LIMIT) clearTT();
    if (!TT[key]) ttCount++;
    TT[key] = entry;
  }

  /* ---------------- 棋型识别与评估 ---------------- */

  function lineThrough(board, x, y, dx, dy) {
    var arr = [];
    var idx = 0;
    var sx = x, sy = y;
    while (Game.inside(sx - dx, sy - dy)) { sx -= dx; sy -= dy; }
    while (Game.inside(sx, sy)) {
      arr.push(board[sy][sx]);
      if (sx === x && sy === y) idx = arr.length - 1;
      sx += dx; sy += dy;
    }
    return { arr: arr, idx: idx };
  }

  function consecutive(arr, i, stone) {
    var count = 1;
    var k = i - 1;
    while (k >= 0 && arr[k] === stone) { count++; k--; }
    k = i + 1;
    while (k < arr.length && arr[k] === stone) { count++; k++; }
    return count;
  }

  function hasFiveAtLine(arr, i, stone) {
    return consecutive(arr, i, stone) >= 5;
  }

  function makesFourAtLine(arr, i, stone) {
    var count = consecutive(arr, i, stone);
    if (count !== 4) return false;
    var leftOpen = i > 0 && arr[i - 1] === Game.EMPTY;
    var rightOpen = i < arr.length - 1 && arr[i + 1] === Game.EMPTY;
    return leftOpen || rightOpen;
  }

  // 沿一条线判断在 idx 落子后形成的棋型分值
  function analyzeLine(arr, idx, stone) {
    var count = consecutive(arr, idx, stone);
    if (count >= 5) return SCORE.FIVE;

    var leftEmpty = idx > 0 && arr[idx - 1] === Game.EMPTY;
    var rightEmpty = idx < arr.length - 1 && arr[idx + 1] === Game.EMPTY;

    var winPoints = 0;
    var fourPoints = 0;
    var from = Math.max(0, idx - 4);
    var to = Math.min(arr.length - 1, idx + 4);
    for (var i = from; i <= to; i++) {
      if (arr[i] !== Game.EMPTY) continue;
      arr[i] = stone;
      if (hasFiveAtLine(arr, i, stone)) winPoints++;
      if (makesFourAtLine(arr, i, stone)) fourPoints++;
      arr[i] = Game.EMPTY;
    }

    if (count === 4 || winPoints >= 1) {
      if (winPoints >= 2 || (count === 4 && leftEmpty && rightEmpty)) return SCORE.LIVE_FOUR;
      return SCORE.RUSH_FOUR;
    }
    if (count === 3 || fourPoints >= 1) {
      if (fourPoints >= 2 || (count === 3 && leftEmpty && rightEmpty)) return SCORE.LIVE_THREE;
      return SCORE.SLEEP_THREE;
    }
    if (count === 2) {
      return (leftEmpty && rightEmpty) ? SCORE.LIVE_TWO : SCORE.SLEEP_TWO;
    }
    return 0;
  }

  var DIRECTIONS = [[1, 0], [0, 1], [1, 1], [1, -1]];

  function directionScore(board, x, y, role) {
    var stone = roleStone(role);
    var total = 0;
    for (var i = 0; i < DIRECTIONS.length; i++) {
      var line = lineThrough(board, x, y, DIRECTIONS[i][0], DIRECTIONS[i][1]);
      total += analyzeLine(line.arr, line.idx, stone);
    }
    return total;
  }

  // 进攻分：role 落这里；防守分：对手落这里
  function scorePoint(board, x, y, role) {
    if (!Game.inside(x, y) || board[y][x] !== Game.EMPTY) {
      return { attack: 0, defend: 0, total: 0 };
    }
    var stone = roleStone(role);
    board[y][x] = stone;
    var attack = directionScore(board, x, y, role);
    board[y][x] = Game.EMPTY;

    var foe = opponent(role);
    var foeStone = roleStone(foe);
    board[y][x] = foeStone;
    var defend = directionScore(board, x, y, foe);
    board[y][x] = Game.EMPTY;

    return { attack: attack, defend: defend, total: attack + defend * DEFENSE_FACTOR };
  }

  function scoreLineForRole(arr, stone) {
    var score = 0;
    var i = 0;
    while (i < arr.length) {
      if (arr[i] !== stone) { i++; continue; }
      var j = i;
      while (j < arr.length && arr[j] === stone) j++;
      var len = j - i;
      var leftEmpty = i > 0 && arr[i - 1] === Game.EMPTY;
      var rightEmpty = j < arr.length && arr[j] === Game.EMPTY;

      var winPoints = 0;
      var fourPoints = 0;
      var from = Math.max(0, i - 4);
      var to = Math.min(arr.length - 1, j + 3);
      for (var k = from; k <= to; k++) {
        if (arr[k] !== Game.EMPTY) continue;
        arr[k] = stone;
        if (hasFiveAtLine(arr, k, stone)) winPoints++;
        if (makesFourAtLine(arr, k, stone)) fourPoints++;
        arr[k] = Game.EMPTY;
      }

      if (len >= 5) score += SCORE.FIVE;
      else if (len === 4 || winPoints >= 1) {
        score += (winPoints >= 2 || (len === 4 && leftEmpty && rightEmpty))
          ? SCORE.LIVE_FOUR : SCORE.RUSH_FOUR;
      } else if (len === 3 || fourPoints >= 1) {
        score += (fourPoints >= 2 || (len === 3 && leftEmpty && rightEmpty))
          ? SCORE.LIVE_THREE : SCORE.SLEEP_THREE;
      } else if (len === 2) {
        score += (leftEmpty && rightEmpty) ? SCORE.LIVE_TWO : SCORE.SLEEP_TWO;
      }
      i = j;
    }
    return score;
  }

  // evaluate(board, role) = 该角色总分 − 对方总分 × 1.1
  function evaluate(board, role) {
    var mine = 0;
    var foe = 0;
    var myStone = roleStone(role);
    var foeStone = roleStone(opponent(role));

    for (var d = 0; d < DIRECTIONS.length; d++) {
      var dx = DIRECTIONS[d][0], dy = DIRECTIONS[d][1];
      for (var y = 0; y < SIZE; y++) {
        for (var x = 0; x < SIZE; x++) {
          if (!Game.inside(x - dx, y - dy)) {
            var arr = [];
            var sx = x, sy = y;
            while (Game.inside(sx, sy)) {
              arr.push(board[sy][sx]);
              sx += dx; sy += dy;
            }
            mine += scoreLineForRole(arr, myStone);
            foe += scoreLineForRole(arr, foeStone);
          }
        }
      }
    }
    return mine - foe * DEFENSE_FACTOR;
  }

  /* ---------------- 候选点与必胜/必败 ---------------- */

  function hasNeighbor(board, x, y) {
    for (var dy = -2; dy <= 2; dy++) {
      for (var dx = -2; dx <= 2; dx++) {
        if (!dx && !dy) continue;
        var nx = x + dx, ny = y + dy;
        if (Game.inside(nx, ny) && board[ny][nx] !== Game.EMPTY) return true;
      }
    }
    return false;
  }

  function boardEmpty(board) {
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] !== Game.EMPTY) return false;
      }
    }
    return true;
  }

  function boardFull(board) {
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] === Game.EMPTY) return false;
      }
    }
    return true;
  }

  function candidateMoves(board, role, topN) {
    if (boardEmpty(board)) return [{ x: 7, y: 7, score: 0 }];
    topN = topN || CANDIDATE_LIMIT;
    var list = [];
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] !== Game.EMPTY || !hasNeighbor(board, x, y)) continue;
        var s = scorePoint(board, x, y, role);
        list.push({ x: x, y: y, score: s.total, attack: s.attack, defend: s.defend });
      }
    }
    list.sort(function (a, b) { return b.score - a.score; });
    return list.slice(0, topN);
  }

  function allEmptyMoves(board) {
    var list = [];
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] === Game.EMPTY) list.push({ x: x, y: y, score: 0 });
      }
    }
    return list;
  }

  function findImmediateWin(board, role) {
    var stone = roleStone(role);
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] !== Game.EMPTY || !hasNeighbor(board, x, y)) continue;
        board[y][x] = stone;
        var win = Game.isWinAt(board, x, y, role);
        board[y][x] = Game.EMPTY;
        if (win) return { x: x, y: y };
      }
    }
    return null;
  }

  function findWinningMoves(board, role) {
    var out = [];
    var stone = roleStone(role);
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] !== Game.EMPTY) continue;
        board[y][x] = stone;
        if (Game.isWinAt(board, x, y, role)) out.push({ x: x, y: y });
        board[y][x] = Game.EMPTY;
      }
    }
    return out;
  }

  function openingMove(board) {
    if (!boardEmpty(board)) return null;
    return { x: 7, y: 7 };
  }

  var OPENING_TABLE = [
    { x: 7, y: 7 }, { x: 7, y: 6 }, { x: 8, y: 7 },
    { x: 6, y: 7 }, { x: 8, y: 8 }, { x: 6, y: 6 }
  ];

  function firstTwoOpening(board) {
    var stones = 0;
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) if (board[y][x] !== Game.EMPTY) stones++;
    }
    if (stones > 2) return null;
    for (var i = 0; i < OPENING_TABLE.length; i++) {
      var m = OPENING_TABLE[i];
      if (Game.inside(m.x, m.y) && board[m.y][m.x] === Game.EMPTY) return { x: m.x, y: m.y };
    }
    return null;
  }

  /* ---------------- Minimax + Alpha-Beta + 置换表 ---------------- */

  function makeMove(ctx, board, x, y, stone, hash) {
    board[y][x] = stone;
    ctx.nodes++;
    // 每 256 个节点校验一次时限（原为 1024）：4 倍 CPU 降速实测下，1024 粒度的超时溢出可达 200ms，
    // 256 粒度把溢出压到 ~50ms，且 now() 调用频率仍可忽略。
    if ((ctx.nodes & 255) === 0 && ctx.deadline < INF && now() > ctx.deadline) {
      ctx.timedOut = true;
    }
    return (hash ^ ZOBRIST[y][x][stone]) >>> 0;
  }

  function unmakeMove(board, x, y) {
    board[y][x] = Game.EMPTY;
  }

  // 返回值 {score, move}；score 始终以 aiRole 为根视角
  function search(board, depth, alpha, beta, side, aiRole, hash, ctx, opts) {
    if (ctx.timedOut) return { score: evaluate(board, aiRole), move: null };

    var alphaOrig = alpha;
    var betaOrig = beta;
    var key = hash >>> 0;

    if (opts.useTT) {
      var entry = ttGet(key);
      if (entry && entry.depth >= depth) {
        ctx.ttHits++;
        if (entry.flag === 0) return { score: entry.score, move: entry.bestMove };
        if (entry.flag === 1) alpha = Math.max(alpha, entry.score);
        if (entry.flag === 2) beta = Math.min(beta, entry.score);
        if (alpha >= beta) return { score: entry.score, move: entry.bestMove };
      }
    }

    if (depth <= 0 || boardFull(board)) {
      return { score: evaluate(board, aiRole), move: null };
    }

    var moves = opts.usePrune
      ? candidateMoves(board, side, opts.topN || CANDIDATE_LIMIT)
      : allEmptyMoves(board);

    if (opts.useTT && entry && entry.bestMove) {
      moves = moves.slice();
      var found = -1;
      for (var mi = 0; mi < moves.length; mi++) {
        if (moves[mi].x === entry.bestMove.x && moves[mi].y === entry.bestMove.y) { found = mi; break; }
      }
      if (found > 0) moves.unshift(moves.splice(found, 1)[0]);
    }

    var sideStone = roleStone(side);
    var maximizing = side === aiRole;
    var bestScore = maximizing ? -INF : INF;
    var bestMove = moves.length ? { x: moves[0].x, y: moves[0].y } : null;

    for (var i = 0; i < moves.length; i++) {
      var m = moves[i];
      var nextHash = makeMove(ctx, board, m.x, m.y, sideStone, hash);
      var val;
      if (Game.isWinAt(board, m.x, m.y, side)) {
        val = side === aiRole ? (WIN_SCORE - (opts.maxDepth - depth)) : -(WIN_SCORE - (opts.maxDepth - depth));
      } else {
        val = search(board, depth - 1, alpha, beta, opponent(side), aiRole, nextHash, ctx, opts).score;
      }
      unmakeMove(board, m.x, m.y);

      if (maximizing) {
        if (val > bestScore) { bestScore = val; bestMove = { x: m.x, y: m.y }; }
        if (opts.useAB) alpha = Math.max(alpha, bestScore);
      } else {
        if (val < bestScore) { bestScore = val; bestMove = { x: m.x, y: m.y }; }
        if (opts.useAB) beta = Math.min(beta, bestScore);
      }
      if (ctx.timedOut) break;
      if (opts.useAB && alpha >= beta) break;
    }

    if (opts.useTT && bestMove) {
      var flag = bestScore <= alphaOrig ? 2 : (bestScore >= betaOrig ? 1 : 0);
      ttPut(key, { depth: depth, score: bestScore, flag: flag, bestMove: bestMove });
    }
    return { score: bestScore, move: bestMove };
  }

  function searchMove(board, aiRole, maxDepth, ctx, opts) {
    var best = null;
    for (var depth = 2; depth <= maxDepth; depth++) {
      opts.maxDepth = maxDepth;
      var res = search(board, depth, -INF, INF, aiRole, aiRole, hashBoard(board), ctx, opts);
      if (ctx.timedOut) break;
      if (res.move) best = res.move;
    }
    return best;
  }

  /* ---------------- VCF 冲四杀（第 7 关） ---------------- */

  function vcfSearch(board, aiRole, deadline, ctx, visited, depthLeft) {
    if (depthLeft <= 0 || now() > deadline) return null;

    var win = findImmediateWin(board, aiRole);
    if (win) return win;

    var key = hashBoard(board) + ':' + depthLeft;
    if (visited[key]) return null;
    visited[key] = 1;

    var moves = candidateMoves(board, aiRole, CANDIDATE_LIMIT)
      .filter(function (m) { return m.attack >= SCORE.RUSH_FOUR; });
    moves.sort(function (a, b) { return b.attack - a.attack; });

    var stone = roleStone(aiRole);
    var foeStone = roleStone(opponent(aiRole));

    for (var i = 0; i < moves.length; i++) {
      if (now() > deadline) return null;
      var m = moves[i];
      board[m.y][m.x] = stone;
      ctx.nodes++;

      if (Game.isWinAt(board, m.x, m.y, aiRole)) {
        board[m.y][m.x] = Game.EMPTY;
        return { x: m.x, y: m.y };
      }

      var wins = findWinningMoves(board, aiRole);
      var result = null;
      if (wins.length >= 2) {
        result = { x: m.x, y: m.y }; // 活四双杀，对手挡不住
      } else if (wins.length === 1) {
        var block = wins[0];
        board[block.y][block.x] = foeStone;
        result = vcfSearch(board, aiRole, deadline, ctx, visited, depthLeft - 1);
        board[block.y][block.x] = Game.EMPTY;
        if (result) result = { x: m.x, y: m.y };
      }
      board[m.y][m.x] = Game.EMPTY;
      if (result) return result;
    }
    return null;
  }

  /* ---------------- 调试面板（动态注入，不改 index.html） ---------------- */

  function ensureDebugPanel() {
    if (!global.document || debugEl) return;
    debugEl = global.document.createElement('div');
    debugEl.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:9999;' +
      'background:rgba(20,20,20,.88);color:#eaeaea;padding:8px 12px;border-radius:6px;' +
      'font:12px/1.6 Consolas,monospace;display:none;min-width:210px;pointer-events:none;' +
      'box-shadow:0 4px 18px rgba(0,0,0,.3);';
    global.document.body.appendChild(debugEl);
    global.document.addEventListener('keydown', function (e) {
      if (e.ctrlKey && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
        toggleDebug();
      }
    });
  }

  function toggleDebug() {
    ensureDebugPanel();
    if (!debugEl) return;
    debugVisible = !debugVisible;
    debugEl.style.display = debugVisible ? 'block' : 'none';
    if (debugVisible) renderDebug();
    return debugVisible;
  }

  function renderDebug() {
    if (!debugEl || !lastDebug) return;
    var d = lastDebug;
    debugEl.textContent = 'AI DEBUG (Ctrl+Shift+D)\n' +
      '关卡 L' + d.level + ' · ' + d.mode + '\n' +
      '深度 ' + d.depth + ' · 节点 ' + d.nodes + '\n' +
      '耗时 ' + d.elapsed.toFixed(1) + 'ms · TT命中 ' + d.ttHits + '\n' +
      '着点 ' + (d.move ? String.fromCharCode(65 + d.move.x) + (d.move.y + 1) : '无');
    debugEl.style.whiteSpace = 'pre';
  }

  function recordDebug(info) {
    lastDebug = info;
    renderDebug();
  }

  /* ---------------- 统一入口 ---------------- */

  function chooseMove(board, level, timeLimit) {
    // 兼容上一轮调用：chooseMove(level, board, context)
    if (typeof board === 'number' && Array.isArray(level)) {
      var oldLevel = board;
      var oldCtx = timeLimit;
      board = level;
      level = oldLevel;
      timeLimit = (oldCtx && typeof oldCtx === 'object' && oldCtx.timeLimit)
        ? oldCtx.timeLimit : undefined;
    }
    if (!Array.isArray(board) || !isValidLevel(level)) return null;

    var t0 = now();
    var def = getLevel(level);
    var limit = typeof timeLimit === 'number'
      ? timeLimit
      : (def && def.timeLimit ? def.timeLimit : (level >= 6 ? 600 : 300));
    var aiRole = 'white';
    var ctx = {
      nodes: 0,
      ttHits: 0,
      deadline: t0 + limit,
      timedOut: false
    };
    var move = null;
    var mode = def ? def.mode : 'random';
    var depth = def ? def.depth : 0;

    var win = findImmediateWin(board, aiRole);
    var mustBlock = win ? null : findImmediateWin(board, opponent(aiRole));

    if (level === 1) {
      // 第 1 关「随机小兵」：周边 2 格随机（空盘天元），不再全盘乱撒，略有章法但仍最弱
      move = win || mustBlock || randomNearby(board);
    } else if (level === 2) {
      // 第 2 关「新手」：候选点 Top5 里按权重随机，偶尔能连成形，但失误很多
      var g2 = candidateMoves(board, aiRole, 5);
      move = win || mustBlock || weightedPick(g2, [0.40, 0.25, 0.17, 0.11, 0.07]);
      ctx.nodes = g2.length;
      mode = 'greedy-top5';
    } else {
      var book = firstTwoOpening(board);
      if (book) {
        move = book;
        mode = 'opening';
      } else if (win) {
        move = win;
        mode = 'win5';
      } else if (mustBlock) {
        move = mustBlock;
        mode = 'block5';
      } else if (level === 3) {
        // 第 3 关「学徒」：候选 Top3 按权重随机，仍会识别棋型但不再必走最优，稍微好赢一点
        var g3 = candidateMoves(board, aiRole, CANDIDATE_LIMIT);
        var p3 = weightedPick(g3.slice(0, 3), [0.60, 0.27, 0.13]);
        move = p3 ? { x: p3.x, y: p3.y } : null;
        ctx.nodes = g3.length;
        mode = 'greedy-soft';
      } else if (level === 4) {
        // 第 4 关「熟练」：从第 4 名起才可能失误，整体比第 3 关更稳
        var g4 = candidateMoves(board, aiRole, CANDIDATE_LIMIT);
        var p4 = weightedPick(g4.slice(0, 4), [0.72, 0.18, 0.07, 0.03]);
        move = p4 ? { x: p4.x, y: p4.y } : null;
        ctx.nodes = g4.length;
        mode = 'greedy-noise';
      } else if (level === 5) {
        // 第 5 关「老手」：三层 αβ、候选窗口收窄到 12 且不用置换表，
        // 比第 4 关多看一手反击，但搜索面比第 6 关窄，保持梯次
        move = searchMove(board, aiRole, 3, ctx, {
          usePrune: true, useAB: true, useTT: false, topN: 12
        });
        mode = 'search-d3-n12';
      } else if (level === 6) {
        ctx.deadline = t0 + Math.min(limit, 600);
        move = searchMove(board, aiRole, 4, ctx, {
          usePrune: true, useAB: true, useTT: true, topN: CANDIDATE_LIMIT
        });
        mode = 'ids-d4-tt';
      } else if (level === 7) {
        var vcfDeadline = t0 + Math.min(600, limit * 0.4);
        var visited = Object.create(null);
        var vcfMove = vcfSearch(board, aiRole, vcfDeadline, ctx, visited, 12);
        if (vcfMove) {
          move = vcfMove;
          mode = 'vcf';
        } else {
          ctx.deadline = t0 + limit;
          move = searchMove(board, aiRole, 6, ctx, {
            usePrune: true, useAB: true, useTT: true, topN: CANDIDATE_LIMIT
          });
          mode = 'ids-d6-tt';
        }
      }
    }

    var elapsed = now() - t0;
    recordDebug({
      level: level,
      mode: mode,
      depth: depth,
      nodes: ctx.nodes,
      elapsed: elapsed,
      ttHits: ctx.ttHits,
      move: move
    });
    return move;
  }

  /* ---------------- 实测基准（供作业文档使用） ---------------- */

  function makeBenchmarkBoards(count) {
    var boards = [];
    var seed = 987654321;
    function rand() {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    }
    for (var b = 0; b < count; b++) {
      var board = Game.createBoard();
      var role = 'black';
      for (var step = 0; step < 6; step++) {
        var empties = Game.legalMoves(board);
        var m = empties[Math.floor(rand() * empties.length)];
        board[m.y][m.x] = roleStone(role);
        role = opponent(role);
      }
      boards.push(board);
    }
    return boards;
  }

  function benchmark(options) {
    options = options || {};
    var depth = options.depth || 2;
    var boards = options.boards || makeBenchmarkBoards(5);
    var configs = [
      { name: '纯 Minimax', opts: { usePrune: false, useAB: false, useTT: false, topN: CANDIDATE_LIMIT } },
      { name: '候选点剪枝', opts: { usePrune: true, useAB: false, useTT: false, topN: CANDIDATE_LIMIT } },
      { name: '加 Alpha-Beta', opts: { usePrune: true, useAB: true, useTT: false, topN: CANDIDATE_LIMIT } },
      { name: '加置换表', opts: { usePrune: true, useAB: true, useTT: true, topN: CANDIDATE_LIMIT } }
    ];
    return configs.map(function (cfg) {
      var totalNodes = 0;
      var totalMs = 0;
      boards.forEach(function (board) {
        clearTT();
        var ctx = { nodes: 0, ttHits: 0, deadline: Infinity, timedOut: false };
        var t0 = now();
        search(board, depth, -INF, INF, 'white', 'white', hashBoard(board), ctx, cfg.opts);
        totalMs += now() - t0;
        totalNodes += ctx.nodes;
      });
      return {
        name: cfg.name,
        depth: depth,
        positions: boards.length,
        avgNodes: Math.round(totalNodes / boards.length),
        avgMs: Number((totalMs / boards.length).toFixed(2))
      };
    });
  }

  global.GomokuAI = {
    LEVELS: LEVELS,
    SCORE: SCORE,
    isValidLevel: isValidLevel,
    getLevel: getLevel,
    chooseMove: chooseMove,
    evaluate: evaluate,
    scorePoint: scorePoint,
    candidateMoves: candidateMoves,
    benchmark: benchmark,
    clearTT: clearTT,
    toggleDebug: toggleDebug,
    get lastDebug() { return lastDebug; }
  };
})(window);
