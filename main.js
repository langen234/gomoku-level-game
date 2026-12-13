/*
 * main.js —— 入口 / 渲染 / 交互
 * 三个原始视图 + 关卡地图 + 结算页通过显示隐藏切换；所有提示均为用户可见的 toast / banner / confirm。
 * 闯关模式使用单一 state.progress 状态机；state.ui 只保存瞬时界面状态（介绍卡、结果面板、结算页）。
 */
(function (global) {
  'use strict';

  var Game = global.GomokuGame;
  var AI = global.GomokuAI;
  var Store = global.GomokuStore;

  // 渲染层常量：四周留白与格宽相等，逻辑尺寸 = 留白*2 + 格宽*14
  var CELL = 36;
  var PAD = CELL;
  var LOGICAL_SIZE = PAD * 2 + CELL * (Game.SIZE - 1); // 576
  var dpr = 1;

  var state = {
    match: null,
    thinking: false,
    locked: false,
    timerId: null,
    replay: null,
    settings: null,
    toastTimer: null,
    audioCtx: null,
    hover: null,
    progress: null,
    boardAnim: null,   // 落子动画：{ x, y, start }
    rafId: null,       // requestAnimationFrame 句柄
    ui: {
      mode: 'gauntlet',
      intro: null,
      result: null,
      settlement: null,
      busy: false,
      settledId: '',
      justCleared: 0
    }
  };

  // 关卡说明与策略提示：ai.js 不得改动，因此在本层初始化时挂到 LEVELS 的 desc/tip 字段，
  // 介绍卡统一从 AI.getLevel(level).tip 读取，不另建平行配置表。
  var LEVEL_TEXTS = {
    1: { desc: '只在已有棋子周围两格内落子，空盘下天元；能连五就连五，你连五时必堵。', tip: '它落子还是有章法的，会贴着棋子下，先把自己的三连做顺，别急着冲。' },
    2: { desc: '会从候选点里挑，但大部分时候随手下，失误很多。', tip: '它开始会看棋形了，但仍常常选错点，稳住形状就能占到便宜。' },
    3: { desc: '会识别活三、眠三与四并优先堵你的威胁，但偶尔不选最优着。', tip: '它会堵你的活三，但不再每手都走最强点，试着做双三让它堵不过来。' },
    4: { desc: '比学徒更稳，优先走评分最高的着法，靠后名次才可能失误。', tip: '它失误更少了，稳住形状、等它漏出活四再收割。' },
    5: { desc: '三层搜索加 αβ 剪枝，候选点收窄到前 12 个，能算到你下一步的反击。', tip: '它比第四关多看一层，别只做单一路进攻，先消掉它自己的活三再推进。' },
    6: { desc: '四层迭代加深与置换表，单步限时 600ms，会算连续威胁。', tip: '它看得较远，尽量让两手威胁同时成立，别给它单点防守的机会。' },
    7: { desc: '先跑 12 层 VCF 冲四杀（400ms），未果再六层搜索，总时限 1000ms。', tip: '它一旦抓到冲四机会就会连续进攻，先堵住它的冲四起点。' }
  };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function showToast(msg, type) {
    var el = $('globalToast');
    el.textContent = msg;
    el.className = 'toast' + (type ? ' ' + type : '');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3200);
  }

  function showStorageBanner() {
    $('storageBanner').classList.remove('hidden');
  }

  function showView(name) {
    ['home', 'map', 'game', 'settlement', 'records'].forEach(function (v) {
      $('view-' + v).classList.toggle('hidden', v !== name);
    });
  }

  function levelName(level) {
    var l = AI.getLevel(Number(level));
    return l ? l.id + ' · ' + l.name : '未知关卡(' + level + ')';
  }

  function modeText(mode) {
    return mode === 'gauntlet' ? '闯关' : '自由练习';
  }

  function resultText(result) {
    return {
      playing: '进行中',
      playerWin: '玩家胜',
      aiWin: '电脑胜',
      draw: '和棋'
    }[result] || '未知';
  }

  function formatDuration(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
  }

  function formatTime(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '—';
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function fullLives() {
    // 闯关固定 1 条命，没有模式选择。
    return 1;
  }

  function newRunId() {
    return 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  }

  function saveProgress(patch) {
    if (patch && state.progress) Object.assign(state.progress, patch);
    state.progress = Store.saveProgress(state.progress);
    return state.progress;
  }

  // Web Audio 合成音效：落子 / 胜利 / 失败三种，均无外链文件，受 sound 设置统一开关。
  function playTone(ctx, freq, start, duration, peak, type) {
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = type || 'sine';
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(peak, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + duration + 0.02);
  }

  function playSound(kind) {
    if (!state.settings || !state.settings.sound) return;
    try {
      var Ctx = global.AudioContext || global.webkitAudioContext;
      if (!Ctx) return;
      state.audioCtx = state.audioCtx || new Ctx();
      var ctx = state.audioCtx;
      var t = ctx.currentTime;
      if (kind === 'win') {
        // 上行三音，明亮收尾
        playTone(ctx, 523.25, t, 0.14, 0.07, 'triangle');
        playTone(ctx, 659.25, t + 0.12, 0.14, 0.07, 'triangle');
        playTone(ctx, 783.99, t + 0.24, 0.26, 0.08, 'triangle');
      } else if (kind === 'lose') {
        // 下行两音，低沉短促
        playTone(ctx, 311.13, t, 0.16, 0.06, 'sine');
        playTone(ctx, 207.65, t + 0.14, 0.30, 0.06, 'sine');
      } else {
        // 落子：短促木质敲击
        playTone(ctx, 880, t, 0.08, 0.05, 'sine');
      }
    } catch (e) { /* 音效失败不影响对局 */ }
  }

  function playBeep() { playSound('move'); }

  /* ---------------- 棋盘绘制（本轮未改动渲染层） ---------------- */

  function currentBoard() {
    if (state.replay) {
      return Game.buildBoardFromMoves(state.replay.record.moves.slice(0, state.replay.index));
    }
    return state.match ? state.match.board : Game.createBoard();
  }

  function lastMove() {
    if (state.replay) {
      var ms = state.replay.record.moves;
      return state.replay.index > 0 ? ms[state.replay.index - 1] : null;
    }
    var m = state.match && state.match.moves;
    return m && m.length ? m[m.length - 1] : null;
  }

  // 主题调色板：深色棋盘底 #3B2E24 / 网格 #8B6A45 且棋子高光减弱；浅色保持木色系。
  function palette() {
    if (state.settings && state.settings.theme === 'dark') {
      return {
        boardA: '#3B2E24', boardB: '#33261E',
        line: '#8B6A45', star: '#A98A63', coord: '#B09270',
        black0: '#3A3A3A', black1: '#0C0C0C',
        white0: '#EFEFEF', white1: '#CCCCCC',
        blackStroke: '#000000', whiteStroke: '#B4B4B4',
        shadow: 'rgba(0,0,0,0.50)', lastBlack: '#F2F2F2', lastWhite: '#141414'
      };
    }
    return {
      boardA: '#E5C193', boardB: '#DDB585',
      line: '#8B6A45', star: '#6B4E31', coord: '#8B6A45',
      black0: '#4A4A4A', black1: '#111111',
      white0: '#FFFFFF', white1: '#DCDCDC',
      blackStroke: '#000000', whiteStroke: '#C0C0C0',
      shadow: 'rgba(0,0,0,0.35)', lastBlack: '#FFFFFF', lastWhite: '#1A1A1A'
    };
  }

  function setupCanvas() {
    var canvas = $('board');
    dpr = Math.max(1, global.devicePixelRatio || 1);
    // 物理像素 = 逻辑尺寸 × dpr；CSS 显示尺寸交给 style.css（手机端 92vw）
    canvas.width = Math.round(LOGICAL_SIZE * dpr);
    canvas.height = Math.round(LOGICAL_SIZE * dpr);
    canvas.style.width = '';
    canvas.style.height = 'auto';
    canvas.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function snap(v) { return Math.round(v); }
  function gridX(x) { return snap(PAD + x * CELL); }
  function gridY(y) { return snap(PAD + y * CELL); }

  function canHover() {
    return !state.replay && state.match && state.match.result === 'playing'
      && !state.thinking && !state.locked && state.match.turn === 'player';
  }

  function nowMs() {
    return (global.performance && typeof performance.now === 'function') ? performance.now() : Date.now();
  }

  // 落子缩放动画进度：0→1，120ms 内从 0.6 放大到 1（ease-out）
  function animScale(x, y) {
    if (!state.boardAnim || state.boardAnim.x !== x || state.boardAnim.y !== y) return 1;
    var t = (nowMs() - state.boardAnim.start) / 120;
    if (t >= 1) return 1;
    if (t < 0) t = 0;
    var ease = 1 - Math.pow(1 - t, 3);
    return 0.6 + 0.4 * ease;
  }

  function drawBoard() {
    var canvas = $('board');
    var ctx = canvas.getContext('2d');
    // 每次重绘都重置变换，避免 scale 累积
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
    var pal = palette();

    // 低饱和棋盘底色：极淡线性渐变，纯 Canvas 绘制
    var boardGradient = ctx.createLinearGradient(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);
    boardGradient.addColorStop(0, pal.boardA);
    boardGradient.addColorStop(1, pal.boardB);
    ctx.fillStyle = boardGradient;
    ctx.fillRect(0, 0, LOGICAL_SIZE, LOGICAL_SIZE);

    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (var i = 0; i < Game.SIZE; i++) {
      var p = snap(PAD + i * CELL);
      ctx.moveTo(snap(PAD), p);
      ctx.lineTo(snap(PAD + (Game.SIZE - 1) * CELL), p);
      ctx.moveTo(p, snap(PAD));
      ctx.lineTo(p, snap(PAD + (Game.SIZE - 1) * CELL));
    }
    ctx.stroke();

    if (state.settings && state.settings.showCoord) {
      ctx.fillStyle = pal.coord;
      ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (var c = 0; c < Game.SIZE; c++) {
        ctx.fillText(String.fromCharCode(65 + c), gridX(c), snap(PAD - 14));
        ctx.fillText(String(c + 1), snap(PAD - 16), gridY(c));
      }
    }

    ctx.fillStyle = pal.star;
    [[3, 3], [3, 11], [7, 7], [11, 3], [11, 11]].forEach(function (pt) {
      ctx.beginPath();
      ctx.arc(gridX(pt[0]), gridY(pt[1]), 3.5, 0, Math.PI * 2);
      ctx.fill();
    });

    var board = currentBoard();
    var lm = lastMove();
    for (var y = 0; y < Game.SIZE; y++) {
      for (var x = 0; x < Game.SIZE; x++) {
        var v = board[y][x];
        if (v === Game.EMPTY) continue;
        var isNew = (!state.replay && lm && lm.x === x && lm.y === y) ? 1 : 0;
        drawStone(ctx, gridX(x), gridY(y), v, 1, isNew ? animScale(x, y) : 1, pal);
      }
    }

    // 桌面端悬停预览：仅在玩家回合、空交叉点显示 40% 透明黑子
    if (state.hover && canHover()
      && Game.stoneAt(board, state.hover.x, state.hover.y) === Game.EMPTY) {
      drawStone(ctx, gridX(state.hover.x), gridY(state.hover.y), Game.BLACK, 0.4, 1, pal);
    }

    // 最后一手：棋子中心高对比小圆点，常亮（不随缩放动画闪烁）
    if (lm) {
      ctx.fillStyle = lm.role === 'black' ? pal.lastBlack : pal.lastWhite;
      ctx.beginPath();
      ctx.arc(gridX(lm.x), gridY(lm.y), 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // AI 思考态：棋盘右下角旋转的圆形进度指示（纯 Canvas）
    if (state.thinking && !state.replay) {
      var ccx = snap(LOGICAL_SIZE - 26), ccy = snap(LOGICAL_SIZE - 26), rr = 10;
      var ang = (nowMs() % 900) / 900 * Math.PI * 2;
      ctx.save();
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(ccx, ccy, rr, 0, Math.PI * 2);
      ctx.globalAlpha = 0.28;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(ccx, ccy, rr, ang, ang + Math.PI * 1.2);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawStone(ctx, cx, cy, stone, alpha, scale, pal) {
    var a = alpha == null ? 1 : alpha;
    var sc = scale == null ? 1 : scale;
    var p = pal || palette();
    var r = CELL * 0.44 * sc;
    var gradient = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.35, r * 0.1, cx, cy, r);
    if (stone === Game.BLACK) {
      gradient.addColorStop(0, p.black0);
      gradient.addColorStop(1, p.black1);
    } else {
      gradient.addColorStop(0, p.white0);
      gradient.addColorStop(1, p.white1);
    }

    ctx.save();
    ctx.globalAlpha = a;
    ctx.shadowColor = p.shadow;
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.globalAlpha = a;
    ctx.strokeStyle = stone === Game.BLACK ? p.blackStroke : p.whiteStroke;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // 需要逐帧重绘：落子动画进行中，或 AI 思考进度在转动
  function needsAnimation() {
    if (state.thinking && !state.replay) return true;
    if (state.boardAnim && (nowMs() - state.boardAnim.start) < 120) return true;
    return false;
  }

  function ensureAnimation() {
    if (!needsAnimation()) return;
    if (state.rafId !== null) return;
    function frame() {
      state.rafId = null;
      drawBoard();
      if (!needsAnimation()) {
        state.boardAnim = null;
        return;
      }
      state.rafId = (global.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); })(frame);
    }
    state.rafId = (global.requestAnimationFrame || function (cb) { return setTimeout(cb, 16); })(frame);
  }

  function markPlaced(x, y) {
    state.boardAnim = { x: x, y: y, start: nowMs() };
    ensureAnimation();
  }

  function eventToGrid(e) {
    var canvas = $('board');
    var rect = canvas.getBoundingClientRect();
    // 映射到逻辑坐标，而不是 dpr 放大后的物理像素
    var px = (e.clientX - rect.left) * (LOGICAL_SIZE / rect.width);
    var py = (e.clientY - rect.top) * (LOGICAL_SIZE / rect.height);
    var gx = Math.round((px - PAD) / CELL);
    var gy = Math.round((py - PAD) / CELL);
    if (!Game.inside(gx, gy)) return null;
    // 触控容差放宽到格宽的 45%（约 16px），比桌面更宽容；超出则忽略避免误判
    var dx = px - (PAD + gx * CELL);
    var dy = py - (PAD + gy * CELL);
    if (Math.sqrt(dx * dx + dy * dy) > CELL * 0.45) return null;
    return { x: gx, y: gy };
  }

  function handleBoardMove(e) {
    var pos = eventToGrid(e);
    if (!pos || !canHover() || Game.stoneAt(state.match.board, pos.x, pos.y) !== Game.EMPTY) {
      if (state.hover) { state.hover = null; drawBoard(); }
      return;
    }
    if (!state.hover || state.hover.x !== pos.x || state.hover.y !== pos.y) {
      state.hover = pos;
      drawBoard();
    }
  }

  function clearHover() {
    if (state.hover) { state.hover = null; drawBoard(); }
  }

  /* ---------------- 信息渲染 ---------------- */

  function renderInfo() {
    var replayBar = $('replayBar');
    if (state.replay) {
      var r = state.replay.record;
      $('gameInfo').textContent = '玩家：' + r.playerName + ' ｜ 关卡：' + levelName(r.level) +
        ' ｜ 模式：' + modeText(r.mode) + ' ｜ 开始：' + formatTime(r.startTime);
      $('infoTurn').textContent = '回放模式';
      $('infoMoves').textContent = state.replay.index + ' / ' + r.moves.length;
      $('infoTime').textContent = formatDuration(r.duration);
      $('infoResult').textContent = resultText(r.result);
      $('turnTip').textContent = '回放中：第 ' + state.replay.index + ' / ' + r.moves.length + ' 手（只读，不能落子）';
      $('replayStatus').textContent = '回放 第 ' + state.replay.index + ' / ' + r.moves.length + ' 手';
      $('undoBtn').disabled = true;
      $('undoBtn').textContent = '悔棋（限 1 次）';
      $('resignBtn').disabled = true;
      replayBar.classList.remove('hidden');
      renderRecent(r.moves.slice(0, state.replay.index));
      return;
    }

    replayBar.classList.add('hidden');
    if (!state.match) {
      $('gameInfo').textContent = '尚未开始对局';
      $('turnTip').textContent = '';
      renderRecent([]);
      return;
    }

    var m = state.match;
    var finished = m.result !== 'playing';
    var prefix = m.mode === 'gauntlet'
      ? '闯关第 ' + (m.levelAtRun || m.level) + ' 关 ｜ 生命 ' + state.progress.lives + ' ｜ '
      : '';
    $('gameInfo').textContent = prefix + '玩家：' + m.playerName + ' ｜ 关卡：' + levelName(m.level) +
      ' ｜ 先手：' + (m.firstPlayer === 'player' ? '玩家' : '电脑') +
      ' ｜ 结果：' + resultText(m.result);
    $('infoTurn').textContent = finished ? '已结束' : (m.turn === 'player' ? '玩家（黑）' : '电脑（白）');
    $('infoMoves').textContent = String(m.moves.length);
    $('infoTime').textContent = formatDuration(finished
      ? m.duration
      : Math.round((Date.now() - m.startTime) / 1000));
    $('infoResult').textContent = resultText(m.result);

    if (finished) {
      $('turnTip').textContent = '对局已结束：' + resultText(m.result);
    } else if (state.thinking) {
      $('turnTip').textContent = '电脑（白）正在思考，请稍候…';
    } else if (m.turn === 'ai') {
      $('turnTip').textContent = '轮到电脑（白）落子…';
    } else {
      $('turnTip').textContent = '轮到你落子（黑棋），点击棋盘交叉点。';
    }

    // 用完后不禁用：保留可点击以便给出明确的异常提示（Game.undo 返回 UNDO_LIMIT）
    $('undoBtn').disabled = finished || state.thinking;
    $('undoBtn').textContent = m.undoUsed === true ? '悔棋已用完（1/1）' : '悔棋（限 1 次，回退两手）';
    $('resignBtn').disabled = finished;
    renderRecent(m.moves);
  }

  function renderRecent(moves) {
    var ol = $('recentMoves');
    ol.textContent = '';
    if (!moves || !moves.length) {
      var empty = document.createElement('li');
      empty.textContent = '暂无落子';
      ol.appendChild(empty);
      return;
    }
    moves.slice(-8).reverse().forEach(function (m, idx) {
      var li = document.createElement('li');
      li.textContent = (m.role === 'black' ? '黑（玩家）' : '白（电脑）') + ' ' +
        Game.formatCoord(m.x, m.y) + (state.replay ? ' · 第' + (moves.length - idx) + '手' : '');
      if (m.role === 'black') li.className = 'mine';
      ol.appendChild(li);
    });
  }

  function startTimer() {
    stopTimer();
    // 计时器只服务于对局页的单局用时；地图、结算、战绩等页面不再刷新任何计时显示
    state.timerId = setInterval(function () {
      if ($('view-game').classList.contains('hidden')) return;
      if (state.replay) return;
      if (!state.match || state.match.result !== 'playing') return;
      var base = state.match.startTime;
      if (!base) return;
      $('infoTime').textContent = formatDuration(Math.round((Date.now() - base) / 1000));
    }, 1000);
  }

  function stopTimer() {
    if (state.timerId) clearInterval(state.timerId);
    state.timerId = null;
  }

  /* ---------------- 对局流程 ---------------- */

  function enrichRecord(rec, match) {
    rec.mode = match.mode || 'practice';
    rec.runId = match.runId || '';
    rec.levelAtRun = match.levelAtRun || match.level;
    rec.undoUsed = match.undoUsed === true;
    return rec;
  }

  function persistMatch() {
    if (!state.match) return;
    var records = Store.getRecords();
    var rec = enrichRecord(Game.toRecord(state.match), state.match);
    var found = false;
    for (var i = 0; i < records.length; i++) {
      if (records[i].id === rec.id) { records[i] = rec; found = true; break; }
    }
    if (!found) records.push(rec);
    Store.saveRecords(records);
    renderRecords();
    refreshContinueButton();
  }

  // 胜负反馈：胜利横幅 / 失败暗角卡片，各停留 1.2 秒后回调进入结算，不使用 alert。
  function showFeedback(result, done) {
    var isWin = result === 'playerWin';
    var el = $(isWin ? 'winBanner' : 'loseOverlay');
    if (isWin) {
      $('winBannerText').textContent = '五子连珠 · 胜利！';
    } else {
      $('loseOverlayText').textContent = '本局失利';
    }
    el.classList.remove('hidden');
    playSound(isWin ? 'win' : 'lose');
    setTimeout(function () {
      el.classList.add('hidden');
      if (typeof done === 'function') done();
    }, 1200);
  }

  function settleResult(m) {
    if (m.mode === 'gauntlet') {
      handleGauntletEnd(m);
      return;
    }
    var msg = m.result === 'playerWin' ? '恭喜，你赢了！本局已写入战绩。'
      : m.result === 'aiWin' ? '本局电脑获胜，战绩已记录。'
        : '本局和棋，战绩已记录。';
    showToast(msg, m.result === 'playerWin' ? 'success' : 'error');
    renderInfo();
  }

  function onGameEnd() {
    stopTimer();
    var m = state.match;
    if (!m) return;
    if (state.ui.settledId === m.id) return;
    state.ui.settledId = m.id;

    // 胜负：先播放 1.2 秒反馈动效，再进入后续结算 / 下一关；和棋直接结算。
    if (m.result === 'playerWin' || m.result === 'aiWin') {
      state.ui.busy = true;
      showFeedback(m.result, function () {
        state.ui.busy = false;
        settleResult(m);
      });
      renderInfo();
    } else {
      settleResult(m);
    }
  }

  function setThinking(on) {
    state.thinking = on;
    var boardEl = $('board');
    if (boardEl) boardEl.classList.toggle('is-thinking', !!on);
  }

  function scheduleAI() {
    if (!state.match || state.match.result !== 'playing') return;
    setThinking(true);
    state.locked = true;
    renderInfo();
    ensureAnimation(); // 立即启动思考态圆形进度

    setTimeout(function () {
      if (!state.match || state.match.result !== 'playing' || state.replay || state.ui.intro) {
        setThinking(false);
        state.locked = false;
        drawBoard();
        return;
      }
      if (!AI.isValidLevel(state.match.level)) {
        showToast('关卡号非法（应为 1–7），本局已停止。', 'error');
        setThinking(false);
        state.locked = false;
        drawBoard();
        return;
      }
      var last = state.match.moves.length ? state.match.moves[state.match.moves.length - 1] : null;
      var move = AI.chooseMove(state.match.level, state.match.board, {
        humanRole: 'black', aiRole: 'white', lastMove: last
      });
      setThinking(false);
      state.locked = false;
      if (!move) {
        showToast('棋盘已无空位，无法继续落子。', 'error');
        drawBoard();
        return;
      }
      var res = Game.applyMove(state.match, move.x, move.y, 'white');
      if (!res.ok) {
        showToast('电脑落子失败：' + res.message, 'error');
        drawBoard();
        return;
      }
      playBeep();
      persistMatch();
      markPlaced(move.x, move.y); // 触发落子缩放动画
      drawBoard();
      renderInfo();
      if (state.match.result !== 'playing') onGameEnd();
    }, 420);
  }

  /* ---------------- 闯关状态机 ---------------- */

  function currentMode() {
    return $('modePractice').checked ? 'practice' : 'gauntlet';
  }

  function applyModeUI() {
    var mode = currentMode();
    state.ui.mode = mode;
    $('practiceFields').classList.toggle('hidden', mode !== 'practice');
    $('startBtn').textContent = mode === 'gauntlet' ? '开始闯关' : '开始自由练习';
    refreshLevelOptions();
  }

  function refreshLevelOptions() {
    var sel = $('levelSelect');
    if (!sel || !state.progress) return;
    Array.prototype.forEach.call(sel.options, function (opt) {
      opt.disabled = Number(opt.value) > state.progress.maxUnlocked;
    });
    if (Number(sel.value) > state.progress.maxUnlocked) sel.value = '1';
  }

  function validateName() {
    var name = $('playerName').value.trim();
    if (!name) { showToast('玩家名不能为空，请输入 1–10 个字。', 'error'); return null; }
    if (name.length > 10) { showToast('玩家名超过 10 个字，请缩短后重试。', 'error'); return null; }
    return name;
  }

  function startGauntlet() {
    if (state.ui.busy) return;
    if (state.progress.lives <= 0) {
      rebuildSettlement('fail');
      showToast('本轮生命已耗尽，请先查看失败结算。', 'error');
      return;
    }
    if (state.ui.settlement) {
      showSettlement();
      showToast('本轮已结束，请先在结算页确认后再开始新一轮。', 'error');
      return;
    }

    var playing = Store.getPlayingRecord();
    if (playing && playing.mode === 'gauntlet' && playing.runId === state.progress.runId) {
      restoreMatch(playing);
      showToast('已恢复本轮未完成的对局：第 ' + (playing.levelAtRun || playing.level) + ' 关。', 'success');
      return;
    }
    if (playing && playing.mode === 'gauntlet') {
      showToast('存在旧闯关未完成存档，请到战绩页删除或继续后再开始新一轮。', 'error');
      return;
    }

    // 已创建本轮但还没落第一子：继续当前关，不重复生成 runId。
    if (state.progress.runId) {
      showIntro(state.progress.currentLevel, 'gauntlet');
      return;
    }

    state.ui.busy = true;
    saveProgress({
      currentLevel: 1,
      lives: fullLives(),
      runId: newRunId(),
      runStartTime: Date.now()
    });
    state.ui.busy = false;
    showIntro(1, 'gauntlet');
  }

  function handleStart() {
    if (state.ui.busy) return;
    if (currentMode() === 'gauntlet') { startGauntlet(); return; }

    var name = validateName();
    if (!name) return;
    var level = parseInt($('levelSelect').value, 10);
    if (!AI.isValidLevel(level)) { showToast('关卡号非法（应为 1–7），请重新选择。', 'error'); return; }
    if (level > state.progress.maxUnlocked) {
      showToast('先通过第 ' + (level - 1) + ' 关才能解锁第 ' + level + ' 关。', 'error');
      return;
    }
    var first = $('firstPlayer').value;
    if (first !== 'player' && first !== 'ai') {
      showToast('先手选择非法，请选择玩家先或电脑先。', 'error');
      return;
    }
    var playing = Store.getPlayingRecord(name);
    if (playing) {
      showToast('玩家名“' + name + '”已有一条未完成存档，请先继续该对局或删除后再开始。', 'error');
      return;
    }
    showIntro(level, 'practice');
  }

  function showIntro(level, mode) {
    if (!AI.isValidLevel(level)) { showToast('关卡号非法（应为 1–7），无法进入。', 'error'); return; }
    var info = AI.getLevel(level);
    state.ui.intro = { level: level, mode: mode };
    $('introEyebrow').textContent = mode === 'gauntlet' ? '闯关模式 · 关卡介绍' : '自由练习 · 关卡介绍';
    $('introTitle').textContent = '第 ' + level + ' 关 · ' + info.name;
    $('introDesc').textContent = info.desc || '暂无说明。';
    $('introTip').textContent = '策略提示：' + (info.tip || '先看清对手的习惯再出手。');
    $('introModal').classList.remove('hidden');
  }

  function hideIntro() {
    state.ui.intro = null;
    $('introModal').classList.add('hidden');
  }

  function beginMatch(level, mode) {
    if (state.ui.busy) return;
    var name = validateName();
    if (!name) return;

    if (mode === 'gauntlet') {
      if (state.progress.lives <= 0) { rebuildSettlement('fail'); return; }
      if (!state.progress.runId) { showToast('请先开始新一轮闯关。', 'error'); return; }
      if (level !== state.progress.currentLevel) {
        showToast('闯关需要按顺序进行，当前应挑战第 ' + state.progress.currentLevel + ' 关。', 'error');
        return;
      }
    } else {
      if (!AI.isValidLevel(level)) { showToast('关卡号非法（应为 1–7），请重新选择。', 'error'); return; }
      if (level > state.progress.maxUnlocked) {
        showToast('先通过第 ' + (level - 1) + ' 关才能解锁第 ' + level + ' 关。', 'error');
        return;
      }
    }

    var playing = Store.getPlayingRecord(name);
    if (playing) {
      showToast('玩家名“' + name + '”已有一条未完成存档，请先继续该对局或删除后再开始。', 'error');
      return;
    }

    var first = mode === 'gauntlet' ? 'player' : $('firstPlayer').value;
    if (first !== 'player' && first !== 'ai') {
      showToast('先手选择非法，请选择玩家先或电脑先。', 'error');
      return;
    }

    state.ui.busy = true;
    var match = Game.createMatch({ playerName: name, level: level, firstPlayer: first });
    match.mode = mode;
    match.runId = mode === 'gauntlet' ? state.progress.runId : '';
    match.levelAtRun = level;

    Store.saveSettings({ lastPlayerName: name });
    Store.addRecord(enrichRecord(Game.toRecord(match), match));

    hideIntro();
    state.replay = null;
    stopAutoReplay();
    state.match = match;
    state.thinking = false;
    state.locked = false;
    state.hover = null;
    state.ui.result = null;
    $('gauntletResult').classList.add('hidden');
    showView('game');
    drawBoard();
    renderInfo();
    startTimer();
    refreshContinueButton();
    renderRecords();
    state.ui.busy = false;

    if (first === 'ai') scheduleAI();
    else showToast(mode === 'gauntlet'
      ? '第 ' + level + ' 关已开始，玩家执黑先行。'
      : '自由练习已开始并写入存档：玩家执黑先行。', 'success');
  }

  function restoreMatch(rec) {
    hideIntro();
    state.replay = null;
    stopAutoReplay();
    state.match = Game.fromRecord(rec);
    state.match.mode = rec.mode || 'practice';
    state.match.runId = rec.runId || '';
    state.match.levelAtRun = rec.levelAtRun || rec.level;
    state.match.undoUsed = rec.undoUsed === true;
    state.thinking = false;
    state.locked = false;
    state.hover = null;
    state.ui.result = null;
    $('gauntletResult').classList.add('hidden');
    if (state.match.mode === 'gauntlet' && state.match.runId === state.progress.runId
      && state.match.levelAtRun !== state.progress.currentLevel) {
      saveProgress({ currentLevel: state.match.levelAtRun });
    }
    showView('game');
    drawBoard();
    renderInfo();
    startTimer();
    refreshContinueButton();
    if (state.match.turn === 'ai') scheduleAI();
  }

  function handleContinue() {
    var rec = Store.getPlayingRecord();
    if (!rec) { showToast('没有未完成的对局可以继续。', 'error'); return; }
    restoreMatch(rec);
    showToast('已恢复未完成的对局。', 'success');
  }

  function handleGauntletEnd(m) {
    if (!m.runId || m.runId !== state.progress.runId) {
      showToast('本轮已结束，该对局结果不计入闯关进度。', 'error');
      renderInfo();
      return;
    }

    var runRecords = Store.getRecords().filter(function (r) {
      return r.mode === 'gauntlet' && r.runId === m.runId;
    });
    var wins = 0, losses = 0, draws = 0;
    runRecords.forEach(function (r) {
      if (r.result === 'playerWin') wins++;
      else if (r.result === 'aiWin') losses++;
      else if (r.result === 'draw') draws++;
    });
    var level = m.levelAtRun || m.level;
    var duration = Math.max(0, Math.round((Date.now() - state.progress.runStartTime) / 1000));

    if (m.result === 'playerWin') {
      if (level >= 7) {
        var newBest = state.progress.bestClearTime === null || duration < state.progress.bestClearTime;
        saveProgress({
          bestLevel: 7,
          maxUnlocked: 7,
          bestClearTime: newBest ? duration : state.progress.bestClearTime,
          clearCount: state.progress.clearCount + 1,
          currentLevel: 1,
          lives: fullLives()
          // runId 保留到结算页确认，避免刷新后丢失结算上下文；确认后由 resetRun 换新 runId。
        });
        state.ui.settlement = {
          type: 'clear', runId: m.runId, reached: 7, duration: duration,
          wins: wins, losses: losses, draws: draws, newBest: newBest
        };
        renderInfo();
        showSettlement();
        showToast('恭喜通关！本轮用时 ' + formatDuration(duration) + '。', 'success');
      } else {
        var next = level + 1;
        saveProgress({
          currentLevel: next,
          maxUnlocked: Math.max(state.progress.maxUnlocked, next),
          bestLevel: Math.max(state.progress.bestLevel, next)
        });
        state.ui.justCleared = level; // 本关打勾回弹 300ms
        renderInfo();
        renderMap();
        showToast('通过第 ' + level + ' 关！已解锁第 ' + next + ' 关。', 'success');
        showIntro(next, 'gauntlet');
      }
      return;
    }

    if (m.result === 'aiWin') {
      var left = state.progress.lives - 1;
      if (left > 0) {
        saveProgress({ lives: left });
        state.ui.result = { type: 'loss', level: level, lives: left };
        showResultPanel('你在第 ' + level + ' 关被击败，剩余生命 ' + left + '。', true);
        renderInfo();
      } else {
        saveProgress({ lives: 0, currentLevel: 1 });
        state.ui.settlement = {
          type: 'fail', runId: m.runId, reached: level, duration: duration,
          wins: wins, losses: losses, draws: draws, newBest: false
        };
        renderInfo();
        showSettlement();
      }
      return;
    }

    // 和棋：不扣生命、不解锁，允许重试本关或重开一轮。
    state.ui.result = { type: 'draw', level: level, lives: state.progress.lives };
    showResultPanel('第 ' + level + ' 关和棋：不扣生命，也不解锁下一关。可重试本关或重新开始。', true);
    renderInfo();
  }

  function showResultPanel(text, withButtons) {
    $('gauntletResultText').textContent = text;
    $('gauntletResult').classList.remove('hidden');
    $('retryBtn').classList.toggle('hidden', !withButtons);
    $('restartBtn').classList.toggle('hidden', !withButtons);
  }

  function hideResultPanel() {
    $('gauntletResult').classList.add('hidden');
    state.ui.result = null;
  }

  function resetRunAndIntro() {
    saveProgress({
      currentLevel: 1,
      lives: fullLives(),
      maxUnlocked: state.progress.maxUnlocked,
      bestLevel: state.progress.bestLevel,
      bestClearTime: state.progress.bestClearTime,
      clearCount: state.progress.clearCount,
      runId: newRunId(),
      runStartTime: Date.now()
    });
    state.ui.settlement = null;
    hideResultPanel();
    renderMap();
    showIntro(1, 'gauntlet');
  }

  function showSettlement() {
    var s = state.ui.settlement;
    if (!s) return;
    $('settlementTitle').textContent = s.type === 'clear' ? '通关结算' : '挑战失败结算';
    var lines = [
      '本轮到达关卡：第 ' + s.reached + ' 关',
      '总用时：' + formatDuration(s.duration),
      '胜负场次：' + s.wins + ' 胜 / ' + s.losses + ' 负 / ' + s.draws + ' 和',
      '是否刷新最高记录：' + (s.newBest ? '是（最快通关用时刷新）' : '否'),
      '历史最高关卡：第 ' + state.progress.bestLevel + ' 关',
      '累计通关次数：' + state.progress.clearCount + ' 次',
      '最快通关用时：' + (state.progress.bestClearTime === null ? '—' : formatDuration(state.progress.bestClearTime))
    ];
    var body = $('settlementBody');
    body.textContent = '';
    lines.forEach(function (line) {
      var p = document.createElement('p');
      p.textContent = line;
      if (line.indexOf('是（最快通关用时刷新）') >= 0) p.className = 'record-new';
      body.appendChild(p);
    });
    $('settlementMainBtn').textContent = s.type === 'clear' ? '开始新一轮闯关' : '从第 1 关重来';
    $('settlementHomeBtn').classList.toggle('hidden', s.type !== 'clear');
    showView('settlement');
  }

  function rebuildSettlement(type) {
    var runId = state.progress.runId;
    var runRecords = runId ? Store.getRecords().filter(function (r) {
      return r.mode === 'gauntlet' && r.runId === runId;
    }) : [];
    var wins = 0, losses = 0, draws = 0, reached = 1, start = state.progress.runStartTime, end = start;
    runRecords.forEach(function (r) {
      if (r.result === 'playerWin') wins++;
      else if (r.result === 'aiWin') losses++;
      else if (r.result === 'draw') draws++;
      reached = Math.max(reached, r.levelAtRun || r.level);
      start = Math.min(start, r.startTime);
      end = Math.max(end, r.endTime || r.startTime);
    });
    var duration = Math.max(0, Math.round((end - start) / 1000));
    if (type === 'clear') {
      reached = 7;
      state.ui.settlement = {
        type: 'clear', runId: runId, reached: 7, duration: duration,
        wins: wins, losses: losses, draws: draws,
        newBest: state.progress.bestClearTime !== null && duration <= state.progress.bestClearTime
      };
    } else {
      state.ui.settlement = {
        type: 'fail', runId: runId, reached: reached, duration: duration,
        wins: wins, losses: losses, draws: draws, newBest: false
      };
    }
    return state.ui.settlement;
  }

  /* ---------------- 关卡地图 ---------------- */

  function renderMap() {
    if (!state.progress) return;
    var p = state.progress;
    var maxLives = fullLives();
    var hearts = '';
    for (var i = 0; i < maxLives; i++) hearts += (i < p.lives ? '♥' : '♡') + ' ';
    $('mapHearts').textContent = hearts.trim();
    $('mapMeta').textContent = '最高解锁：第 ' + p.maxUnlocked + ' 关 ｜ 历史最高：第 ' + p.bestLevel +
      ' 关 ｜ 通关 ' + p.clearCount + ' 次 ｜ 最快通关：' +
      (p.bestClearTime === null ? '—' : formatDuration(p.bestClearTime));

    var list = $('levelMap');
    list.textContent = '';
    for (var lv = 1; lv <= 7; lv++) {
      var info = AI.getLevel(lv);
      var li = document.createElement('li');
      var cls = 'map-node';
      var badge = String(lv);
      var status = '已解锁';
      if (p.runId && p.lives > 0 && lv < p.currentLevel) {
        cls += ' cleared'; badge = '✓'; status = '本轮已通过';
      } else if (p.runId && p.lives > 0 && lv === p.currentLevel) {
        cls += ' current'; status = '当前关卡';
      } else if (lv > p.maxUnlocked) {
        cls += ' locked'; badge = '锁'; status = '未解锁';
      }
      li.className = cls;

      var b = document.createElement('span');
      b.className = 'node-badge';
      if (cls.indexOf('cleared') >= 0 && lv === state.ui.justCleared) b.classList.add('pop-in');
      b.textContent = badge;
      li.appendChild(b);

      var text = document.createElement('span');
      text.className = 'node-text';
      var title = document.createElement('div');
      title.className = 'node-title';
      title.textContent = '第 ' + lv + ' 关 · ' + info.name + '（' + status + '）';
      var desc = document.createElement('div');
      desc.className = 'node-desc';
      desc.textContent = info.desc || '';
      text.appendChild(title);
      text.appendChild(desc);
      li.appendChild(text);
      list.appendChild(li);
    }

    $('mapEnterBtn').textContent = p.lives <= 0 ? '查看失败结算'
      : (p.runId ? '进入第 ' + p.currentLevel + ' 关' : '开始新一轮闯关');

    // 回弹动画只播放一次：本帧渲染完成后清除标记
    if (state.ui.justCleared) {
      var justCleared = state.ui.justCleared;
      state.ui.justCleared = 0;
      setTimeout(function () {
        var nodes = $('levelMap').querySelectorAll ? $('levelMap').querySelectorAll('.node-badge.pop-in') : [];
        Array.prototype.forEach.call(nodes, function (n) { n.classList.remove('pop-in'); });
      }, 360);
    }
  }

  function openMap() {
    // 进入关卡地图即离开对局 / 回放上下文：先清干净回放态，避免地图页与结算页残留“回放中”的界面文案
    if (state.replay) {
      stopAutoReplay();
      state.replay = null;
    }
    renderMap();
    showView('map');
  }

  /* ---------------- 对局操作 ---------------- */

  function handleBoardClick(e) {
    if (state.ui.intro) { showToast('请先完成关卡介绍卡后再落子。', 'error'); return; }
    if (state.replay) {
      showToast('回放模式下不能落子，请先退出回放。', 'error');
      return;
    }
    if (state.thinking) {
      showToast('AI 正在思考，请稍候再落子。', 'error');
      return;
    }
    if (state.locked) {
      showToast('操作过快，当前落子尚未完成，请稍后再点。', 'error');
      return;
    }
    if (!state.match) {
      showToast('请先返回首页开始一局对局。', 'error');
      return;
    }
    var pos = eventToGrid(e);
    if (!pos) return;

    var check = Game.validateHumanMove(state.match, pos.x, pos.y);
    if (!check.ok) { showToast(check.message, 'error'); return; }

    state.locked = true; // 落子加锁：防止快速连点导致回合错乱
    try {
      var res = Game.applyMove(state.match, pos.x, pos.y, 'black');
      state.locked = false;
      if (!res.ok) { showToast('落子失败：' + res.message, 'error'); return; }
      playBeep();
      persistMatch();
      markPlaced(pos.x, pos.y); // 触发落子缩放动画
      drawBoard();
      renderInfo();
      if (state.match.result !== 'playing') onGameEnd();
      else scheduleAI();
    } catch (err) {
      state.locked = false;
      showToast('落子处理失败：' + (err && err.message ? err.message : '未知错误'), 'error');
    }
  }

  function handleUndo() {
    if (state.replay) { showToast('回放模式下不能悔棋，请先退出回放。', 'error'); return; }
    if (!state.match) { showToast('当前没有进行中的对局。', 'error'); return; }
    if (state.thinking) { showToast('AI 正在思考，请稍候再悔棋。', 'error'); return; }
    var res = Game.undo(state.match);
    if (!res.ok) { showToast(res.message, 'error'); return; }
    persistMatch();
    drawBoard();
    renderInfo();
    showToast('已回退 ' + res.count + ' 手，轮到你重新落子。', 'success');
  }

  function handleResign() {
    if (state.replay) { showToast('回放模式下不能认输，请先退出回放。', 'error'); return; }
    if (!state.match) { showToast('当前没有进行中的对局。', 'error'); return; }
    if (state.match.result !== 'playing') { showToast('对局已结束，不能再次认输。', 'error'); return; }
    if (!global.confirm('确定要认输吗？本局将记为电脑胜。' +
      (state.match.mode === 'gauntlet' ? '闯关中会扣 1 条命。' : ''))) return;
    Game.finish(state.match, 'aiWin');
    persistMatch();
    drawBoard();
    renderInfo();
    onGameEnd();
  }

  function handleBack() {
    stopTimer();
    stopAutoReplay();
    state.match = null;
    state.replay = null;
    state.thinking = false;
    state.locked = false;
    hideIntro();
    showView('home');
    refreshContinueButton();
  }

  /* ---------------- 战绩页 ---------------- */

  function refreshContinueButton() {
    var rec = Store.getPlayingRecord();
    $('continueBtn').classList.toggle('hidden', !rec);
  }

  function addStatItem(parent, num, label, cls) {
    var d = document.createElement('div');
    d.className = 'stat-item' + (cls ? ' ' + cls : '');
    var n = document.createElement('span');
    n.className = 'num';
    n.textContent = num;
    var l = document.createElement('span');
    l.className = 'label';
    l.textContent = label;
    d.appendChild(n); d.appendChild(l);
    parent.appendChild(d);
  }

  function renderRecords() {
    if (!state.progress) return;
    var records = Store.getRecords();
    var stats = Store.computeStats(records);
    var statsEl = $('stats');
    statsEl.textContent = '';

    addStatItem(statsEl, String(stats.total), '总场次');
    addStatItem(statsEl, String(stats.wins), '玩家胜');
    addStatItem(statsEl, String(stats.losses), '电脑胜');
    addStatItem(statsEl, String(stats.draws), '和棋');
    addStatItem(statsEl, (stats.rate * 100).toFixed(1) + '%', '总胜率（已结束）');
    addStatItem(statsEl, String(stats.playing), '进行中');
    addStatItem(statsEl, (stats.byMode.gauntlet.rate * 100).toFixed(1) + '%', '闯关胜率', 'stat-highlight');
    addStatItem(statsEl, (stats.byMode.practice.rate * 100).toFixed(1) + '%', '练习胜率', 'stat-highlight');
    addStatItem(statsEl, String(state.progress.bestLevel), '历史最高关卡', 'stat-highlight');
    addStatItem(statsEl, String(state.progress.clearCount), '通关次数', 'stat-highlight');
    addStatItem(statsEl, state.progress.bestClearTime === null ? '—' : formatDuration(state.progress.bestClearTime), '最快通关用时', 'stat-highlight');
    addStatItem(statsEl, String(stats.lossStreak), '当前连败次数', 'stat-highlight');

    var lv = document.createElement('div');
    lv.className = 'stat-item stat-levels';
    lv.textContent = '各关卡胜场：' + [1, 2, 3, 4, 5, 6, 7].map(function (i) {
      return i + '关 ' + (stats.perLevel[i] || 0) + ' 胜';
    }).join(' ｜ ');
    statsEl.appendChild(lv);

    var recordView = $('recordView').value;
    $('gamesTableWrap').classList.toggle('hidden', recordView !== 'games');
    $('runsTableWrap').classList.toggle('hidden', recordView !== 'runs');

    var mode = $('filterMode').value;
    var level = $('filterLevel').value;
    var result = $('filterResult').value;
    var kw = $('searchName').value.trim().toLowerCase();

    if (recordView === 'games') renderGameRows(records, mode, level, result, kw);
    else renderRunRows(records, mode, level, result, kw);
  }

  function renderGameRows(records, mode, level, result, kw) {
    var list = records.filter(function (r) {
      if (mode !== 'all' && r.mode !== mode) return false;
      if (level !== 'all' && Number(r.level) !== Number(level)) return false;
      if (result !== 'all' && r.result !== result) return false;
      if (kw && r.playerName.toLowerCase().indexOf(kw) < 0) return false;
      return true;
    }).sort(function (a, b) { return b.startTime - a.startTime; });

    var body = $('recordsBody');
    body.textContent = '';
    if (!list.length) {
      var tr = document.createElement('tr');
      tr.className = 'empty-row';
      var td = document.createElement('td');
      td.colSpan = 9;
      td.textContent = '暂无符合条件的对局记录';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }

    list.forEach(function (r) {
      var tr = document.createElement('tr');
      function cell(text) {
        var td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
        return td;
      }

      cell(r.playerName);
      cell(modeText(r.mode));
      cell(levelName(r.level) + (r.mode === 'gauntlet' ? '（本轮第 ' + r.levelAtRun + ' 关）' : ''));
      cell(r.firstPlayer === 'player' ? '玩家' : '电脑');
      var resultTd = cell(resultText(r.result));
      var tag = document.createElement('span');
      tag.className = 'tag tag-' + r.result;
      tag.textContent = resultText(r.result);
      resultTd.textContent = '';
      resultTd.appendChild(tag);
      cell(String(r.moves.length));
      cell(formatDuration(r.duration));
      cell(formatTime(r.startTime) + (r.runId ? ' ｜ ' + r.runId : ''));

      var actionTd = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'actions';

      var btnReplay = document.createElement('button');
      btnReplay.type = 'button';
      btnReplay.className = 'btn btn-small';
      btnReplay.textContent = '回放';
      btnReplay.addEventListener('click', function () { startReplay(r); });

      var btnRename = document.createElement('button');
      btnRename.type = 'button';
      btnRename.className = 'btn btn-small';
      btnRename.textContent = '重命名';
      btnRename.addEventListener('click', function () { renameRecord(r); });

      var btnDelete = document.createElement('button');
      btnDelete.type = 'button';
      btnDelete.className = 'btn btn-small btn-danger';
      btnDelete.textContent = '删除';
      btnDelete.addEventListener('click', function () { deleteRecord(r); });

      actions.appendChild(btnReplay);
      actions.appendChild(btnRename);
      actions.appendChild(btnDelete);
      actionTd.appendChild(actions);
      tr.appendChild(actionTd);
      body.appendChild(tr);
    });
  }

  function renderRunRows(records, mode, level, result, kw) {
    var runs = Store.groupRuns(records);
    if (mode === 'practice') runs = [];
    if (level !== 'all') runs = runs.filter(function (g) { return g.reached === Number(level); });
    if (result !== 'all') {
      runs = runs.filter(function (g) {
        return records.some(function (r) {
          return r.mode === 'gauntlet' && r.runId === g.runId && r.result === result;
        });
      });
    }
    if (kw) runs = runs.filter(function (g) { return g.playerName.toLowerCase().indexOf(kw) >= 0; });

    var body = $('runsBody');
    body.textContent = '';
    if (!runs.length) {
      var tr = document.createElement('tr');
      tr.className = 'empty-row';
      var td = document.createElement('td');
      td.colSpan = 7;
      td.textContent = mode === 'practice' ? '自由练习没有闯关轮次记录' : '暂无符合条件的闯关记录';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    runs.forEach(function (g) {
      var tr = document.createElement('tr');
      function cell(text) {
        var td = document.createElement('td');
        td.textContent = text;
        tr.appendChild(td);
      }
      cell(g.runId);
      cell(g.playerName);
      cell('第 ' + g.reached + ' 关');
      cell(formatDuration(g.duration));
      cell(g.wins + ' / ' + g.losses + ' / ' + g.draws);
      cell(formatTime(g.start));
      cell(g.cleared ? '已通关' : (g.playing ? '进行中' : '挑战结束'));
      body.appendChild(tr);
    });
  }

  function renameRecord(record) {
    var input = global.prompt('请输入新的存档名（1–10 字，不能与其他存档重名）：', record.playerName);
    if (input === null) return;
    var name = input.trim();
    if (!name) { showToast('存档名不能为空。', 'error'); return; }
    if (name.length > 10) { showToast('存档名超过 10 个字，请缩短后重试。', 'error'); return; }
    var dup = Store.getRecords().some(function (r) { return r.id !== record.id && r.playerName === name; });
    if (dup) { showToast('存档名“' + name + '”已存在，不能与其他存档重名。', 'error'); return; }
    Store.updateRecord(record.id, { playerName: name });
    renderRecords();
    refreshContinueButton();
    showToast('存档已重命名为“' + name + '”。', 'success');
  }

  function deleteRecord(record) {
    // 进行中的对局与已结束的记录区别提示，并明确删除后的后果
    var isPlaying = record.result === 'playing';
    var tip = isPlaying
      ? '注意：这条记录是“进行中”的对局，删除后本轮将无法继续（闯关进度仍需从当前关卡重新开始）。\n'
      : '';
    if (!global.confirm(tip + '确定删除玩家“' + record.playerName + '”的这条对局记录吗？删除后不可恢复。')) return;
    // 删除的正是内存里这局（或正在回放的那局）时，一并清理界面态，避免“删掉后又随下一手写回”
    var inMemory = !!(state.match && state.match.id === record.id);
    var inReplay = !!(state.replay && state.replay.record && state.replay.record.id === record.id);
    if (Store.deleteRecord(record.id)) {
      if (inMemory) {
        stopTimer();
        state.match = null;
        state.thinking = false;
        state.locked = false;
      }
      if (inReplay) {
        stopAutoReplay();
        state.replay = null;
      }
      renderRecords();
      refreshContinueButton();
      // 清掉界面上的残留，回到首页重新开始
      if (inMemory || inReplay) {
        hideIntro();
        showView('home');
        showToast('进行中的对局已删除，请重新开始一局。', 'error');
        return;
      }
      showToast('对局记录已删除。', 'success');
    } else {
      showToast('未找到该对局记录，删除失败。', 'error');
    }
  }

  /* ---------------- 回放 ---------------- */

  function startReplay(record) {
    stopTimer();
    stopAutoReplay();
    hideIntro();
    state.match = null;
    state.thinking = false;
    state.locked = false;
    state.replay = { record: record, index: 0, timer: null };
    showView('game');
    drawBoard();
    renderInfo();
    showToast('已进入回放模式，可逐手查看本局。', 'success');
  }

  function stopAutoReplay() {
    if (state.replay && state.replay.timer) {
      clearInterval(state.replay.timer);
      state.replay.timer = null;
    }
    if ($('replayAuto')) $('replayAuto').textContent = '自动播放';
  }

  function replayStep(delta) {
    if (!state.replay) return false;
    var total = state.replay.record.moves.length;
    var next = Math.max(0, Math.min(total, state.replay.index + delta));
    state.replay.index = next;
    drawBoard();
    renderInfo();
    return next >= total;
  }

  function toggleAutoReplay() {
    if (!state.replay) return;
    if (state.replay.timer) { stopAutoReplay(); return; }
    if (state.replay.index >= state.replay.record.moves.length) replayStep(-state.replay.record.moves.length);
    $('replayAuto').textContent = '暂停播放';
    state.replay.timer = setInterval(function () {
      if (!state.replay) { stopAutoReplay(); return; }
      if (replayStep(1)) stopAutoReplay();
    }, 700);
  }

  function exitReplay() {
    stopAutoReplay();
    state.replay = null;
    if (state.progress.runId && state.progress.lives > 0) openMap();
    else { showView('home'); }
    refreshContinueButton();
  }

  /* ---------------- 设置 ---------------- */

  function applySettings() {
    var s = state.settings;
    var dark = s.theme === 'dark';
    document.body.classList.toggle('theme-dark', dark);
    $('themeSelect').value = s.theme;
    $('showCoord').checked = s.showCoord;
    $('sound').checked = s.sound;
    $('themeToggleIcon').textContent = dark ? '☾' : '☀';
    $('themeToggleText').textContent = dark ? '深色' : '浅色';
    if ($('view-game') && !$('view-game').classList.contains('hidden')) drawBoard();
  }

  // 右上角主题按钮：复用既有 settings.theme，与设置下拉框保持同步并写入存储。
  function onThemeToggle() {
    state.settings.theme = state.settings.theme === 'dark' ? 'wood' : 'dark';
    state.settings = Store.saveSettings(state.settings);
    applySettings();
    showToast('已切换到' + (state.settings.theme === 'dark' ? '深色' : '浅色') + '主题。', 'success');
  }

  function onSettingChange() {
    state.settings.theme = $('themeSelect').value === 'dark' ? 'dark' : 'wood';
    state.settings.showCoord = $('showCoord').checked;
    state.settings.sound = $('sound').checked;
    state.settings = Store.saveSettings(state.settings);
    showToast('设置已保存。', 'success');
    applySettings();
  }

  /* ---------------- 初始化 ---------------- */

  function bindEvents() {
    $('startBtn').addEventListener('click', handleStart);
    $('continueBtn').addEventListener('click', handleContinue);
    $('mapBtn').addEventListener('click', openMap);
    $('mapEnterBtn').addEventListener('click', function () {
      if (state.progress.lives <= 0) { rebuildSettlement('fail'); showSettlement(); return; }
      if (!state.progress.runId) { startGauntlet(); return; }
      showIntro(state.progress.currentLevel, 'gauntlet');
    });
    $('mapHomeBtn').addEventListener('click', function () { showView('home'); });
    $('toRecordsBtn').addEventListener('click', function () { renderRecords(); showView('records'); });
    $('recordsBack').addEventListener('click', function () { showView('home'); });
    $('board').addEventListener('click', handleBoardClick);
    $('board').addEventListener('mousemove', handleBoardMove);
    $('board').addEventListener('mouseleave', clearHover);
    global.addEventListener('resize', function () { setupCanvas(); drawBoard(); });
    $('undoBtn').addEventListener('click', handleUndo);
    $('resignBtn').addEventListener('click', handleResign);
    $('backBtn').addEventListener('click', handleBack);

    $('introStartBtn').addEventListener('click', function () {
      if (!state.ui.intro) return;
      var level = state.ui.intro.level;
      var mode = state.ui.intro.mode;
      beginMatch(level, mode);
    });
    $('introCancelBtn').addEventListener('click', function () {
      hideIntro();
      if (state.progress.runId) openMap();
    });

    $('retryBtn').addEventListener('click', function () {
      if (!state.ui.result) return;
      var level = state.ui.result.level;
      hideResultPanel();
      showIntro(level, 'gauntlet');
    });
    $('restartBtn').addEventListener('click', function () {
      state.ui.settlement = null;
      resetRunAndIntro();
    });
    $('settlementMainBtn').addEventListener('click', function () {
      if (state.ui.busy) return;
      state.ui.busy = true;
      resetRunAndIntro();
      state.ui.busy = false;
    });
    $('settlementHomeBtn').addEventListener('click', function () {
      saveProgress({ runId: '', runStartTime: 0, currentLevel: 1, lives: fullLives() });
      state.ui.settlement = null;
      showView('home');
      refreshContinueButton();
    });

    $('replayPrev').addEventListener('click', function () { replayStep(-1); });
    $('replayNext').addEventListener('click', function () { replayStep(1); });
    $('replayAuto').addEventListener('click', toggleAutoReplay);
    $('replayExit').addEventListener('click', exitReplay);

    $('recordView').addEventListener('change', renderRecords);
    $('filterMode').addEventListener('change', renderRecords);
    $('filterLevel').addEventListener('change', renderRecords);
    $('filterResult').addEventListener('change', renderRecords);
    $('searchName').addEventListener('input', renderRecords);

    $('themeToggleBtn').addEventListener('click', onThemeToggle);
    $('themeSelect').addEventListener('change', onSettingChange);
    $('showCoord').addEventListener('change', onSettingChange);
    $('sound').addEventListener('change', onSettingChange);
    $('modeGauntlet').addEventListener('change', applyModeUI);
    $('modePractice').addEventListener('change', applyModeUI);
  }

  function init() {
    Store.setNoticeHandler(function (msg, type) {
      showToast(msg, type);
      if (Store.isStorageDegraded()) showStorageBanner();
    });

    AI.LEVELS.forEach(function (l) {
      var t = LEVEL_TEXTS[l.id];
      if (t) { l.desc = t.desc; l.tip = t.tip; }
    });

    state.progress = Store.getProgress();
    state.settings = Store.getSettings();
    $('playerName').value = state.settings.lastPlayerName || '';
    setupCanvas();
    applySettings();
    applyModeUI();
    bindEvents();

    // 启动时校验存档；损坏的未完成对局由 store 层提示并丢弃。
    var records = Store.getRecords();
    var playing = Store.getPlayingRecord();
    var hasClearedRun = records.some(function (r) {
      return r.mode === 'gauntlet' && r.runId && r.runId === state.progress.runId
        && r.level === 7 && r.result === 'playerWin';
    });

    if (state.progress.runId && playing && playing.mode === 'gauntlet'
      && playing.runId === state.progress.runId) {
      restoreMatch(playing);
      showToast('已恢复到本轮第 ' + (playing.levelAtRun || playing.level) + ' 关，剩余生命 ' + state.progress.lives + '。', 'success');
    } else if (state.progress.runId && hasClearedRun) {
      rebuildSettlement('clear');
      showSettlement();
      showToast('检测到上一轮已通关，请先确认结算。', 'success');
    } else if (state.progress.lives <= 0) {
      rebuildSettlement('fail');
      showSettlement();
    } else if (state.progress.runId && state.progress.lives > 0) {
      openMap();
      showToast('本轮仍在闯关中：第 ' + state.progress.currentLevel + ' 关，剩余生命 ' + state.progress.lives + '。', 'success');
    } else {
      showView('home');
    }

    refreshContinueButton();
    renderRecords();
    renderMap();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
