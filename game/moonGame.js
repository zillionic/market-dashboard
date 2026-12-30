// game/moonGame.js
// -----------------------------------------------------------------------------
// 숨은 미니게임 "moon". 입력창 밖에서 키보드로 m-o-o-n 을 치면 티커 벨트 바로 위에
// 게임 화면이 나타납니다. 캐릭터 그림은 game/moonSprites.js 에 따로 있습니다.
//
// - 점프: 게임 화면 마우스 왼쪽 클릭, ↑ 키, 스페이스
// - 닫기: Esc 또는 오른쪽 위 × 버튼
// - 장애물(음봉 캔들)은 티커 벨트와 같은 속도로 출발하고, 점수가 오를수록 티커 벨트와
//   함께 빨라집니다. 게임이 끝나거나 닫히면 티커 속도는 원래대로 돌아갑니다.
// - 출발 속도가 느린 만큼 점프는 달처럼 둥실 오래 떠 있고, 빨라질수록 짧아집니다
//   (어느 속도에서든 캔들 하나는 넘을 수 있게 맞춤).
// - 게임이 닫혀 있을 땐 그리기 루프가 돌지 않습니다(키 입력만 듣습니다).
//
// index.html 쪽 연결: window.DASH_TICKER = { baseSpeed, setSpeedMultiplier(m), setGameActive(b) }
// -----------------------------------------------------------------------------
(function () {
  "use strict";

  const SECRET = "moon";
  const HI_KEY = "moonGameHi";
  const CANVAS_H = 96;          // 게임 화면 높이(px)
  const GROUND_PAD = 8;         // 바닥선 아래 여백
  const CHAR_X = 44;            // 캐릭터 왼쪽 위치
  const JUMP_H = 58;            // 점프 높이(px) — 가장 높은 캔들(36px)보다 넉넉히
  const JUMP_REACH = 130;       // 점프 한 번에 앞으로 가는 거리 목표(px)
  const AIR_MIN = 0.5, AIR_MAX = 2.6; // 체공 시간 범위(초)
  const MAX_MUL = 12;           // 최고 배속(티커 벨트 기준)
  const SCORE_PER_SEC = 10;
  const MUL_PER_SCORE = 1 / 40; // 점수 40점마다 1배씩 빨라짐

  // 음봉 캔들(단위: 픽셀 칸). 윗꼬리 / 몸통 / 아랫꼬리
  const CANDLES = [
    { top: 1, body: 5, bottom: 1 },
    { top: 2, body: 6, bottom: 1 },
    { top: 2, body: 9, bottom: 1 },
  ];
  const CANDLE_W = 5; // 몸통 폭(칸)
  const CANDLE_COLOR = { dark: "#7f8692", light: "#6f7682" };
  const GROUND_COLOR = { dark: "#3a3f48", light: "#c3c9d2" };
  const MOON_COLOR = { dark: "#5c626d", light: "#c3c9d2" };

  const S = window.MOON_GAME_SPRITES;
  if (!S) return;
  const P = S.pixelSize || 3;

  // ---------- 스프라이트 준비 (충돌 상자는 그림에서 자동 계산) ----------
  const frameNames = Object.keys(S.frames);
  const spriteW = S.frames[frameNames[0]][0].length;
  const spriteH = S.frames[frameNames[0]].length;
  const bounds = {};
  frameNames.forEach(n => {
    let x0 = spriteW, x1 = -1, y0 = spriteH, y1 = -1;
    S.frames[n].forEach((row, y) => [...row].forEach((c, x) => {
      if (c !== "." && c !== " ") { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }));
    bounds[n] = { x0, x1, y0, y1 };
  });

  const theme = () => document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  const cssVar = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  const ticker = () => window.DASH_TICKER || { baseSpeed: 40, setSpeedMultiplier() {}, setGameActive() {} };

  // ---------- DOM ----------
  let wrap, canvas, ctx, W = 0;
  function build() {
    if (wrap) return;
    const style = document.createElement("style");
    style.textContent = `
      .moon-game{ position:relative; margin:-10px 0 4px; height:${CANVAS_H}px; }
      .moon-game[hidden]{ display:none; }
      .moon-game canvas{ display:block; width:100%; height:${CANVAS_H}px; cursor:pointer; touch-action:manipulation; }
      .moon-game-close{ position:absolute; top:2px; left:2px; width:22px; height:22px; padding:0; line-height:20px;
        border:1px solid var(--line); border-radius:6px; background:var(--panel); color:var(--ink-dim);
        font-size:14px; cursor:pointer; }
      .moon-game-close:hover{ color:var(--ink); }`;
    document.head.appendChild(style);

    wrap = document.createElement("div");
    wrap.className = "moon-game";
    wrap.hidden = true;
    canvas = document.createElement("canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "숨은 게임: 클릭하거나 위쪽 화살표를 눌러 점프");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "moon-game-close";
    close.setAttribute("aria-label", "게임 닫기");
    close.textContent = "×";
    close.addEventListener("click", closeGame);
    wrap.append(canvas, close);

    const tickerWrap = document.querySelector(".ticker-wrap");
    tickerWrap.parentNode.insertBefore(wrap, tickerWrap);
    ctx = canvas.getContext("2d");

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      action();
    });
    window.addEventListener("resize", () => { if (isOpen) resize(); });
  }

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    W = Math.max(300, Math.round(wrap.clientWidth));
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(CANVAS_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  // ---------- 게임 상태 ----------
  let isOpen = false, state = "ready"; // ready | running | over
  let rafId = null, lastT = null;
  let score = 0, hi = 0, mul = 1, runTime = 0;
  let y = 0, vy = 0, g = 0, onGround = true; // y: 바닥에서 위로 얼마나 떠 있는지(px)
  let obstacles = [], specks = [], nextGap = 0;

  try { hi = Number(localStorage.getItem(HI_KEY)) || 0; } catch (e) { hi = 0; }

  const groundY = () => CANVAS_H - GROUND_PAD;
  const speed = () => ticker().baseSpeed * mul;
  const airTime = (v) => Math.min(AIR_MAX, Math.max(AIR_MIN, JUMP_REACH / v));
  const rand = (a, b) => a + Math.random() * (b - a);

  function reset() {
    score = 0; mul = 1; runTime = 0;
    y = 0; vy = 0; onGround = true;
    obstacles = [];
    specks = Array.from({ length: Math.ceil(W / 40) }, () => ({ x: rand(0, W), dy: Math.floor(rand(2, 6)), w: Math.floor(rand(1, 4)) * 2 }));
    // 첫 캔들은 너무 멀지 않게 (티커 속도로 출발하니까)
    spawn(CHAR_X + 300);
    nextGap = minGap() * rand(1, 1.8);
  }

  function minGap() {
    const v = speed();
    return Math.max(170, v * airTime(v) * 1.35 + 50);
  }

  function spawn(x) {
    const tallOk = mul >= 1.5;
    const pool = tallOk ? CANDLES : CANDLES.slice(0, 2);
    const count = (mul >= 3 && Math.random() < 0.28) ? 2 : (mul >= 6 && Math.random() < 0.15 ? 3 : 1);
    for (let i = 0; i < count; i++) {
      const c = count > 1 ? CANDLES[Math.floor(Math.random() * (mul >= 6 ? 2 : 1))] : pool[Math.floor(Math.random() * pool.length)];
      obstacles.push({ x: x + i * (CANDLE_W + 2) * P, c });
    }
  }

  function jump() {
    if (!onGround) return;
    const T = airTime(speed());
    g = 8 * JUMP_H / (T * T);
    vy = 4 * JUMP_H / T;
    onGround = false;
  }

  function action() {
    if (state === "ready") { state = "running"; jump(); }
    else if (state === "running") jump();
    else if (state === "over") { reset(); state = "running"; ticker().setSpeedMultiplier(1); }
    ensureLoop();
  }

  function gameOver() {
    state = "over";
    if (Math.floor(score) > hi) {
      hi = Math.floor(score);
      try { localStorage.setItem(HI_KEY, String(hi)); } catch (e) { /* 저장 불가 시 무시 */ }
    }
    mul = 1;
    ticker().setSpeedMultiplier(1);
  }

  // ---------- 충돌 ----------
  function charBox() {
    const b = bounds[currentFrame()];
    const top = groundY() - y - spriteH * P;
    return {
      x0: CHAR_X + b.x0 * P + P, x1: CHAR_X + (b.x1 + 1) * P - P,
      y0: top + b.y0 * P + P, y1: top + (b.y1 + 1) * P - 2,
    };
  }
  function candleBox(o) {
    const h = (o.c.top + o.c.body + o.c.bottom) * P;
    return { x0: o.x + 2, x1: o.x + CANDLE_W * P - 2, y0: groundY() - h + P, y1: groundY() };
  }
  const hit = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

  // ---------- 루프 ----------
  function ensureLoop() {
    if (rafId === null && isOpen && state === "running") { lastT = null; rafId = requestAnimationFrame(frame); }
  }

  function frame(t) {
    rafId = null;
    if (!isOpen) return;
    const dt = lastT === null ? 0 : Math.min(0.05, (t - lastT) / 1000);
    lastT = t;
    if (state === "running") update(dt);
    draw();
    if (isOpen && state === "running") rafId = requestAnimationFrame(frame);
  }

  function update(dt) {
    runTime += dt;
    score += dt * SCORE_PER_SEC;
    mul = Math.min(MAX_MUL, 1 + score * MUL_PER_SCORE);
    ticker().setSpeedMultiplier(mul);
    const dx = speed() * dt;

    if (!onGround) {
      y += vy * dt; vy -= g * dt;
      if (y <= 0) { y = 0; vy = 0; onGround = true; }
    }

    obstacles.forEach(o => { o.x -= dx; });
    obstacles = obstacles.filter(o => o.x > -CANDLE_W * P * 2);
    const last = obstacles[obstacles.length - 1];
    if (!last || last.x < W - nextGap) {
      spawn(W + 10);
      nextGap = minGap() * rand(1, 2.2);
    }
    specks.forEach(s => { s.x -= dx; if (s.x < -10) { s.x += W + 20; s.dy = Math.floor(rand(2, 6)); } });

    const cb = charBox();
    if (obstacles.some(o => hit(cb, candleBox(o)))) gameOver();
  }

  function currentFrame() {
    if (!onGround || state === "over") return S.frames.jump ? "jump" : frameNames[0];
    if (state !== "running") return S.frames.run1 ? "run1" : frameNames[0];
    const step = Math.floor(runTime * 7 * Math.sqrt(mul)) % 2;
    return step ? (S.frames.run2 ? "run2" : frameNames[0]) : (S.frames.run1 ? "run1" : frameNames[0]);
  }

  // ---------- 그리기 ----------
  function draw() {
    if (!ctx || !W) return;
    const th = theme();
    const gy = groundY();
    ctx.clearRect(0, 0, W, CANVAS_H);

    // 달 (moon) — 오른쪽 위 점수 옆에 작게
    drawMoon(W - 190, 10, MOON_COLOR[th]);

    // 바닥선과 바닥 점
    ctx.fillStyle = GROUND_COLOR[th];
    ctx.fillRect(0, gy, W, 1);
    specks.forEach(s => ctx.fillRect(Math.round(s.x), gy + s.dy, s.w, 1));

    // 캔들
    ctx.fillStyle = CANDLE_COLOR[th];
    obstacles.forEach(o => {
      const x = Math.round(o.x), c = o.c;
      const h = (c.top + c.body + c.bottom) * P;
      const top = gy - h;
      const wickX = x + Math.floor(CANDLE_W / 2) * P;
      ctx.fillRect(wickX, top, P, c.top * P);                       // 윗꼬리
      ctx.fillRect(x, top + c.top * P, CANDLE_W * P, c.body * P);   // 몸통(음봉, 채움)
      ctx.fillRect(wickX, top + (c.top + c.body) * P, P, c.bottom * P); // 아랫꼬리
    });

    // 캐릭터
    const rows = S.frames[currentFrame()];
    const top = Math.round(gy - y - spriteH * P);
    rows.forEach((row, ry) => [...row].forEach((ch, rx) => {
      const col = S.palette[ch];
      if (!col) return;
      ctx.fillStyle = col[th] || col.dark;
      ctx.fillRect(CHAR_X + rx * P, top + ry * P, P, P);
    }));

    // 점수
    const dim = cssVar("--ink-dim", "#8c93a3");
    const faint = cssVar("--ink-faint", "#7e8494");
    ctx.textBaseline = "top";
    ctx.textAlign = "right";
    ctx.font = "600 12px 'JetBrains Mono', monospace";
    const pad = (n) => String(Math.floor(n)).padStart(5, "0");
    ctx.fillStyle = faint;
    ctx.fillText(`HI ${pad(hi)}`, W - 64, 10);
    ctx.fillStyle = dim;
    ctx.fillText(pad(score), W - 8, 10);
    if (state === "running") {
      ctx.font = "500 11px 'JetBrains Mono', monospace";
      ctx.fillStyle = faint;
      ctx.fillText(`x${mul.toFixed(1)}`, W - 8, 26);
    }

    // 안내 문구
    if (state !== "running") {
      ctx.textAlign = "center";
      ctx.fillStyle = dim;
      ctx.font = "600 13px 'JetBrains Mono', Pretendard, monospace";
      const msg = state === "ready" ? "클릭 또는 ↑ 로 시작" : "GAME OVER";
      ctx.fillText(msg, W / 2, 26);
      ctx.font = "500 11px Pretendard, sans-serif";
      ctx.fillStyle = faint;
      ctx.fillText(state === "ready" ? "점프: 클릭 · ↑ · 스페이스   닫기: Esc" : "클릭 또는 ↑ 로 다시 시작   닫기: Esc", W / 2, 46);
    }
  }

  function drawMoon(x, yTop, color) {
    // 7x7 픽셀 초승달 비슷한 둥근 달
    const m = [".XXXXX.", "XXX.XXX", "XXXXX.X", "XX.XXXX", "XXXXXXX", "XXXX.XX", ".XXXXX."];
    ctx.fillStyle = color;
    const q = 2;
    m.forEach((row, ry) => [...row].forEach((c, rx) => { if (c === "X") ctx.fillRect(x + rx * q, yTop + ry * q, q, q); }));
  }

  // ---------- 열기/닫기 ----------
  function openGame() {
    build();
    if (isOpen) return;
    isOpen = true;
    wrap.hidden = false;
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    ticker().setGameActive(true);
    resize();
    reset();
    state = "ready";
    draw();
  }

  function closeGame() {
    if (!isOpen) return;
    isOpen = false;
    state = "ready";
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
    mul = 1;
    ticker().setSpeedMultiplier(1);
    ticker().setGameActive(false);
    wrap.hidden = true;
  }

  // ---------- 키 입력 ----------
  let typed = "";
  const isEditable = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

  document.addEventListener("keydown", (e) => {
    if (isEditable(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (isOpen) {
      if (e.key === "Escape") { e.preventDefault(); closeGame(); return; }
      if (e.key === "ArrowUp" || e.code === "Space" || e.key === " ") {
        e.preventDefault();
        if (state === "over" && e.repeat) return; // 꾹 누른 채로 바로 재시작되지 않게
        action();
        return;
      }
    }
    // 한/영 상태와 상관없이 m-o-o-n 자판 위치로 인식
    const m = /^Key([A-Z])$/.exec(e.code || "");
    if (!m) { if (e.key && e.key.length === 1) typed = ""; return; }
    typed = (typed + m[1].toLowerCase()).slice(-SECRET.length);
    if (typed === SECRET && !isOpen) { typed = ""; openGame(); }
  });
})();
