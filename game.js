/*
 * game.js —— 规则层（纯逻辑，不直接操作 DOM）
 * 职责：棋盘状态、落子校验、胜负判定、悔棋、对局状态流转。
 */
(function (global) {
  'use strict';

  var SIZE = 15;
  var CENTER = 7;
  var EMPTY = 0;
  var BLACK = 1;
  var WHITE = 2;
  var ROLE_STONE = { black: BLACK, white: WHITE };
  var STONE_ROLE = { 1: 'black', 2: 'white' };

  function createBoard() {
    var board = [];
    for (var y = 0; y < SIZE; y++) {
      var row = [];
      for (var x = 0; x < SIZE; x++) row.push(EMPTY);
      board.push(row);
    }
    return board;
  }

  function inside(x, y) {
    return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < SIZE && y >= 0 && y < SIZE;
  }

  function stoneAt(board, x, y) {
    return inside(x, y) ? board[y][x] : null;
  }

  function roleToStone(role) {
    return ROLE_STONE[role] || EMPTY;
  }

  function isWinAt(board, x, y, role) {
    var stone = ROLE_STONE[role];
    if (!stone || !inside(x, y) || stoneAt(board, x, y) !== stone) return false;
    var dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
    for (var i = 0; i < dirs.length; i++) {
      var dx = dirs[i][0], dy = dirs[i][1];
      var count = 1;
      for (var s = 1; s < SIZE; s++) {
        var nx = x + dx * s, ny = y + dy * s;
        if (!inside(nx, ny) || stoneAt(board, nx, ny) !== stone) break;
        count++;
      }
      for (var s2 = 1; s2 < SIZE; s2++) {
        var nx2 = x - dx * s2, ny2 = y - dy * s2;
        if (!inside(nx2, ny2) || stoneAt(board, nx2, ny2) !== stone) break;
        count++;
      }
      if (count >= 5) return true;
    }
    return false;
  }

  function isFull(board) {
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] === EMPTY) return false;
      }
    }
    return true;
  }

  function legalMoves(board) {
    var out = [];
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] === EMPTY) out.push({ x: x, y: y });
      }
    }
    return out;
  }

  // 第 2 关使用：已有棋子周围 radius 格内的空点；全空时返回天元（第 1 关用 legalMoves 全盘随机）
  function nearbyMoves(board, radius) {
    var hasStone = false;
    for (var y = 0; y < SIZE; y++) {
      for (var x = 0; x < SIZE; x++) {
        if (board[y][x] !== EMPTY) { hasStone = true; break; }
      }
      if (hasStone) break;
    }
    if (!hasStone) return [{ x: 7, y: 7 }];

    var r = typeof radius === 'number' ? radius : 2;
    var seen = Object.create(null);
    var out = [];
    for (var sy = 0; sy < SIZE; sy++) {
      for (var sx = 0; sx < SIZE; sx++) {
        if (board[sy][sx] === EMPTY) continue;
        for (var dy = -r; dy <= r; dy++) {
          for (var dx = -r; dx <= r; dx++) {
            var nx = sx + dx, ny = sy + dy;
            if (!inside(nx, ny) || board[ny][nx] !== EMPTY) continue;
            var key = nx + ',' + ny;
            if (!seen[key]) { seen[key] = 1; out.push({ x: nx, y: ny }); }
          }
        }
      }
    }
    return out.length ? out : legalMoves(board);
  }

  function buildBoardFromMoves(moves) {
    var board = createBoard();
    for (var i = 0; i < moves.length; i++) {
      var m = moves[i];
      if (!m || !inside(m.x, m.y) || !ROLE_STONE[m.role]) continue;
      board[m.y][m.x] = ROLE_STONE[m.role];
    }
    return board;
  }

  function makeId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function createMatch(cfg) {
    cfg = cfg || {};
    return {
      id: cfg.id || makeId(),
      playerName: cfg.playerName || '',
      level: cfg.level,
      firstPlayer: cfg.firstPlayer === 'ai' ? 'ai' : 'player',
      board: createBoard(),
      moves: [],
      result: 'playing',
      startTime: cfg.startTime || Date.now(),
      endTime: null,
      duration: 0,
      // 每局只允许悔棋一次；旧存档缺失该字段时按 false 处理（见 fromRecord / normalizeRecord）
      undoUsed: false,
      turn: cfg.firstPlayer === 'ai' ? 'ai' : 'player'
    };
  }

  function toRecord(match) {
    return {
      id: match.id,
      playerName: match.playerName,
      level: match.level,
      firstPlayer: match.firstPlayer,
      moves: match.moves.map(function (m) {
        return { x: m.x, y: m.y, role: m.role, t: m.t };
      }),
      result: match.result,
      startTime: match.startTime,
      endTime: match.endTime,
      duration: match.duration || 0,
      undoUsed: match.undoUsed === true
    };
  }

  function fromRecord(record) {
    var match = createMatch({
      id: record.id,
      playerName: record.playerName,
      level: record.level,
      firstPlayer: record.firstPlayer,
      startTime: record.startTime
    });
    match.board = buildBoardFromMoves(record.moves || []);
    match.moves = (record.moves || []).map(function (m) {
      return { x: m.x, y: m.y, role: m.role, t: m.t };
    });
    match.result = record.result;
    match.endTime = record.endTime;
    match.duration = record.duration || 0;
    match.undoUsed = record.undoUsed === true;
    if (match.result === 'playing') {
      match.turn = match.moves.length === 0
        ? match.firstPlayer
        : (match.moves[match.moves.length - 1].role === 'black' ? 'ai' : 'player');
    }
    return match;
  }

  function validateHumanMove(match, x, y) {
    if (match.result !== 'playing') {
      return { ok: false, code: 'GAME_OVER', message: '对局已结束（胜、负或和棋），不能继续落子。' };
    }
    if (!inside(x, y)) {
      return { ok: false, code: 'OUT_OF_RANGE', message: '落子超出棋盘范围，请点击 15×15 棋盘内的交叉点。' };
    }
    if (stoneAt(match.board, x, y) !== EMPTY) {
      return { ok: false, code: 'OCCUPIED', message: '该位置已有棋子，请换一个空交叉点。' };
    }
    if (match.turn !== 'player') {
      return { ok: false, code: 'NOT_YOUR_TURN', message: '现在不是你的回合，请等待电脑落子。' };
    }
    return { ok: true, code: 'OK', message: '' };
  }

  function applyMove(match, x, y, role) {
    if (match.result !== 'playing') {
      return { ok: false, code: 'GAME_OVER', message: '对局已结束，不能继续落子。' };
    }
    if (!inside(x, y)) {
      return { ok: false, code: 'OUT_OF_RANGE', message: '落子超出棋盘范围。' };
    }
    if (stoneAt(match.board, x, y) !== EMPTY) {
      return { ok: false, code: 'OCCUPIED', message: '该位置已有棋子。' };
    }
    var stone = ROLE_STONE[role];
    if (!stone) {
      return { ok: false, code: 'BAD_ROLE', message: '棋子角色非法。' };
    }
    var expected = stone === BLACK ? 'player' : 'ai';
    if (match.turn !== expected) {
      return { ok: false, code: 'WRONG_TURN', message: '当前轮次与落子角色不一致。' };
    }

    match.board[y][x] = stone;
    match.moves.push({ x: x, y: y, role: role, t: Date.now() });
    match.turn = stone === BLACK ? 'ai' : 'player';

    if (isWinAt(match.board, x, y, role)) {
      finish(match, stone === BLACK ? 'playerWin' : 'aiWin');
    } else if (isFull(match.board)) {
      finish(match, 'draw');
    } else {
      match.endTime = null;
      match.duration = 0;
    }
    return { ok: true, win: match.result !== 'playing' && match.result !== 'draw', result: match.result };
  }

  function finish(match, result) {
    match.result = result;
    match.endTime = Date.now();
    match.duration = Math.max(0, Math.round((match.endTime - match.startTime) / 1000));
    return match;
  }

  function undo(match) {
    if (match.undoUsed === true) {
      return { ok: false, code: 'UNDO_LIMIT', message: '每局只能悔棋一次，本局已经用过了。' };
    }
    if (!match.moves.length) {
      return { ok: false, code: 'NO_MOVES', message: '当前没有可悔的棋步，棋盘上还没有落子。' };
    }
    var count = match.moves.length >= 2 ? 2 : 1;
    var removed = match.moves.splice(match.moves.length - count, count);
    match.board = buildBoardFromMoves(match.moves);
    match.result = 'playing';
    match.endTime = null;
    match.duration = 0;
    // 悔棋后统一交还给玩家，便于重新落子
    match.turn = 'player';
    match.undoUsed = true;
    return { ok: true, removed: removed, count: count };
  }

  function formatCoord(x, y) {
    var letter = String.fromCharCode(65 + x); // A–O
    return letter + (y + 1);
  }

  global.GomokuGame = {
    SIZE: SIZE,
    EMPTY: EMPTY,
    BLACK: BLACK,
    WHITE: WHITE,
    createBoard: createBoard,
    inside: inside,
    stoneAt: stoneAt,
    legalMoves: legalMoves,
    nearbyMoves: nearbyMoves,
    buildBoardFromMoves: buildBoardFromMoves,
    isWinAt: isWinAt,
    isFull: isFull,
    createMatch: createMatch,
    toRecord: toRecord,
    fromRecord: fromRecord,
    validateHumanMove: validateHumanMove,
    applyMove: applyMove,
    finish: finish,
    undo: undo,
    formatCoord: formatCoord
  };
})(window);
