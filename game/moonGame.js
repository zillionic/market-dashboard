// game/moonGame.js
// -----------------------------------------------------------------------------
// 숨은 미니게임 "moon". 입력창 밖에서 키보드로 m-o-o-n 을 치거나, 폰에서 "시황 대시보드"
// 제목을 1.5초 안에 5번 탭하면 티커 벨트 바로 위에 게임 화면이 나타납니다. 캐릭터 그림은 game/moonSprites.js 에 따로 있습니다.
//
// - 점프: 게임 화면 마우스 왼쪽 클릭, ↑ 키, 스페이스
// - 닫기: Esc 또는 오른쪽 위 × 버튼
// - 장애물(음봉 캔들)은 티커 벨트와 같은 속도로 출발하고, 점수가 오를수록 티커 벨트와
//   함께 빨라집니다. 게임이 끝나거나 닫히면 티커 속도는 원래대로 돌아갑니다.
// - 속도 상한은 없음: 화면 폭에서 캔들을 보고 반응할 시간(0.6초)이 남는 한계까지 계속 빨라지고
//   간격·붙은 캔들·높은 캔들 비율도 함께 어려워집니다. 티커도 끝까지 같은 속도로 따라갑니다.
// - 점프는 일반 플랫포머 방식: 빠르게 올라가고, 내려올 땐 중력을 더 세게(빠른 낙하).
//   짧게 누르면 낮게, 꾹 누르면 높게 뜁니다(가변 점프). 착지 직전에 누른 점프는
//   착지하자마자 나갑니다(입력 버퍼). 체공시간은 속도와 상관없이 최대 약 0.6초.
// - 티커 속도(40px/s) 그대로면 0.6초 점프로는 캔들을 넘을 수 없어서, 출발 후 2.5초
//   동안 티커와 장애물이 함께 4배까지 빨라진 뒤(첫 캔들은 그 뒤에 도착) 점수에 따라
//   계속 함께 빨라집니다.
// - 게임이 닫혀 있을 땐 그리기 루프가 돌지 않습니다(키 입력만 듣습니다).
//
// index.html 쪽 연결: window.DASH_TICKER = { baseSpeed, setSpeedMultiplier(m), setGameActive(b) }
// -----------------------------------------------------------------------------
(function () {
  "use strict";

  const SECRET = "moon";
  const HI_KEY = "moonGameHi";
  const CANVAS_H = 118;         // 게임 화면 높이(px)
  const GROUND_PAD = 8;         // 바닥선 아래 여백
  const CHAR_AT = 0.25;         // 캐릭터 중심을 게임 화면 폭의 1/4 지점에 둠 (폭이 바뀌면 같이 이동)
  // 점프 감각 (단위 px, 초). 꾹 눌렀을 때 높이 JUMP_H, 상승 RISE_T초 + 낙하는 더 빠르게.
  const JUMP_H = 66;            // 최대 점프 높이 — 가장 높은 캔들(42px)보다 넉넉히
  const RISE_T = 0.35;          // 최고점까지 걸리는 시간
  const G_UP = 2 * JUMP_H / (RISE_T * RISE_T);   // 올라갈 때 중력
  const V_JUMP = G_UP * RISE_T;                  // 점프 초속
  const FALL_MUL = 2.2;         // 내려올 때 중력 배수(빠른 낙하) → 낙하 약 0.23초
  const CUT_MUL = 1.6;          // 키를 일찍 떼면 올라가는 중에도 중력 배수
  const MIN_HOLD = 0.09;        // 아무리 짧게 눌러도 이 시간만큼은 꾹 누른 것처럼 상승
                                // → 가장 짧은 점프 높이 약 52px (가장 낮은 캔들 21px의 2배 넘게, 가장 높은 42px 캔들은 꾹 눌러야 여유)
  const MAX_FALL = 900;         // 최대 낙하 속도
  const BUFFER_T = 0.12;        // 착지 전 이 시간 안에 누른 점프는 착지 즉시 실행
  const FULL_AIR = RISE_T + RISE_T / Math.sqrt(FALL_MUL); // 꾹 누른 점프 체공시간(약 0.59초)
  const WARMUP_T = 2.5, WARMUP_MUL = 4; // 출발 후 2.5초 동안 1배 → 4배
  // 속도 상한: 고정 배수 대신 "사람이 이론상 넘을 수 있는 한계". 점프 물리상 빠를수록 공중에서
  // 더 멀리 가므로 점프 자체에는 한계가 없고, 막히는 건 캔들을 보고 반응할 시간뿐이라
  // 캔들이 화면 오른쪽 끝에서 주인공까지 오는 시간이 SEE_T초 밑으로는 내려가지 않게 함.
  const SEE_T = 0.6;            // 반응 0.25초 + 최고점까지 0.35초
  const RAMP_SCORE = 1700;      // 한계에 다가가는 완만함(클수록 천천히). PC 기준 1분 약 13배, 2분 약 19배, 5분 약 29배
  const SCORE_PER_SEC = 10;

  // 음봉 캔들(단위: 픽셀 칸). 높이는 매번 아래 범위 안에서 무작위(윗꼬리 1~2칸 + 몸통 + 아랫꼬리 1칸)
  const TIERS = {
    low:  [7, 8],    // 21~24px — 톡 짧게 눌러도 넘음
    mid:  [9, 11],   // 27~33px
    high: [12, 14],  // 36~42px — 꾹 눌러야 여유 (4.5배부터 등장)
  };
  const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  function makeCandle(tier) {
    const total = randInt(TIERS[tier][0], TIERS[tier][1]);
    const top = randInt(1, 2), bottom = 1;
    return { top, body: total - top - bottom, bottom };
  }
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
  let wrap, canvas, ctx, W = 0, charX = 40;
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
      .moon-game-close:hover{ color:var(--ink); }
      @media (pointer: coarse){ .moon-game-close{ width:36px; height:36px; line-height:34px; font-size:18px; } }`;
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
      press();
    });
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    window.addEventListener("resize", () => { if (isOpen) resize(); });
  }

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    W = Math.max(300, Math.round(wrap.clientWidth));
    charX = Math.max(40, Math.round(W * CHAR_AT - (spriteW * P) / 2));
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(CANVAS_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  // ---------- 게임 상태 ----------
  let isOpen = false, state = "ready"; // ready | running | over
  let rafId = null, lastT = null;
  let score = 0, hi = 0, mul = 1, runTime = 0;
  let y = 0, vy = 0, onGround = true; // y: 바닥에서 위로 얼마나 떠 있는지(px), vy: 위로 +
  let jumpHeld = false, bufferT = 0;   // 점프 키를 누르고 있는지, 버퍼 남은 시간
  let jumpAge = 0;                     // 이번 점프를 시작한 뒤 지난 시간
  let obstacles = [], specks = [], nextGap = 0;

  try { hi = Number(localStorage.getItem(HI_KEY)) || 0; } catch (e) { hi = 0; }

  const groundY = () => CANVAS_H - GROUND_PAD;
  const speed = () => ticker().baseSpeed * mul;
  const rand = (a, b) => a + Math.random() * (b - a);

  function reset() {
    score = 0; mul = 1; runTime = 0;
    y = 0; vy = 0; onGround = true; bufferT = 0;
    obstacles = [];
    specks = Array.from({ length: Math.ceil(W / 40) }, () => ({ x: rand(0, W), dy: Math.floor(rand(2, 6)), w: Math.floor(rand(1, 4)) * 2 }));
    // 첫 캔들은 워밍업(1배→4배)이 끝날 무렵 도착하는 거리에
    spawn(charX + rand(420, 540), makeCandle("low")); // 첫 캔들은 낮은 것, 거리는 무작위
    nextGap = minGap() * rand(1, 1.8);
  }

  // 화면 폭으로 정해지는 최고 배속(PC 1120px 폭 약 34배, 폰 360px 폭 약 10배)
  function maxMul() {
    const lookahead = W - (charX + spriteW * P);
    return Math.max(WARMUP_MUL + 1, lookahead / SEE_T / ticker().baseSpeed);
  }
  // 0(워밍업 직후) → 1(한계 속도) 난이도. 간격·붙은 캔들·높은 캔들 비율도 이걸 따라 올라감
  function difficulty() {
    return Math.min(1, Math.max(0, (mul - WARMUP_MUL) / (maxMul() - WARMUP_MUL)));
  }

  function minGap() {
    // 착지 후 다시 뛸 틈은 항상 남김(최소: 체공시간×1.25 + 40px ≈ 착지 뒤 0.15초 이상)
    const v = speed(), d = difficulty();
    return Math.max(180, v * FULL_AIR * (1.4 - 0.15 * d) + 60 - 20 * d);
  }

  function spawn(x, fixed) {
    if (fixed) { obstacles.push({ x, c: fixed }); return; }
    // 매번 무작위: 몇 개 붙어 나올지, 각 캔들의 높이 구간과 높이, 다음 캔들까지 간격(update의 nextGap)
    // 난이도가 오를수록 붙어 나오는 캔들·높은 캔들이 잦아짐
    const d = difficulty();
    const pHigh = mul >= 4.5 ? 0.33 + 0.27 * d : 0;   // 높은 캔들 비율 33% → 60%
    const p3 = mul >= 6 ? 0.15 + 0.25 * d : 0;        // 3개 붙음 15% → 40%
    const p2 = mul >= 3 ? 0.25 + 0.1 * d : 0;         // 2개 붙음 25% → 35%
    const r = Math.random();
    const count = r < p3 ? 3 : r < p3 + p2 ? 2 : 1;
    for (let i = 0; i < count; i++) {
      // 여러 개 붙을 땐 낮은·중간 것만(넘을 수 있게)
      const tier = count > 1 ? (Math.random() < 0.6 - 0.2 * d ? "low" : "mid")
        : (Math.random() < pHigh ? "high" : (Math.random() < 0.5 ? "low" : "mid"));
      obstacles.push({ x: x + i * (CANDLE_W + 2) * P, c: makeCandle(tier) });
    }
  }

  function jump() {
    if (!onGround) { bufferT = BUFFER_T; return; } // 공중이면 착지 때 쓰도록 기억
    vy = V_JUMP;
    onGround = false;
    bufferT = 0;
    jumpAge = 0;
  }

  // 점프 키(↑·스페이스·마우스)를 누를 때 / 뗄 때
  function press() { jumpHeld = true; action(); }
  function release() { jumpHeld = false; }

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
      // 뒤로 휘날리는 넥타이·뒷다리 쪽(왼쪽)은 넉넉히 빼서 억울한 충돌을 줄임
      x0: charX + b.x0 * P + 3 * P, x1: charX + (b.x1 + 1) * P - P,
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
    const w = Math.min(1, runTime / WARMUP_T);
    const warm = 1 + (WARMUP_MUL - 1) * (w * (2 - w)); // 부드럽게 1→4배
    // 워밍업 뒤엔 한계 속도를 향해 처음엔 빠르게, 한계 근처에선 아주 완만하게
    const after = Math.max(0, score - WARMUP_T * SCORE_PER_SEC);
    const cap = maxMul();
    mul = w < 1 ? warm : cap - (cap - WARMUP_MUL) * Math.exp(-after / RAMP_SCORE);
    ticker().setSpeedMultiplier(mul); // 티커(바닥)와 캔들은 끝까지 같은 속도
    // 아주 빠를 때 캔들이 한 프레임에 주인공을 뚫고 지나가지 않게 잘게 나눠 계산
    const steps = Math.max(1, Math.ceil(speed() * dt / 6));
    for (let i = 0; i < steps && state === "running"; i++) step(dt / steps);
  }

  function step(dt) {
    const dx = speed() * dt;

    if (bufferT > 0) bufferT = Math.max(0, bufferT - dt);
    if (!onGround) {
      jumpAge += dt;
      let g = G_UP;
      if (vy <= 0) g = G_UP * FALL_MUL;                          // 내려올 땐 빠르게
      else if (!jumpHeld && jumpAge >= MIN_HOLD) g = G_UP * CUT_MUL; // 일찍 떼면 낮은 점프(최소 높이는 보장)
      vy = Math.max(-MAX_FALL, vy - g * dt);
      y += vy * dt;
      if (y <= 0) {
        y = 0; vy = 0; onGround = true;
        if (bufferT > 0) jump();                 // 착지 직전에 누른 점프
      }
    }

    obstacles.forEach(o => { o.x -= dx; });
    obstacles = obstacles.filter(o => o.x > -CANDLE_W * P * 2);
    const last = obstacles[obstacles.length - 1];
    if (!last || last.x < W - nextGap) {
      spawn(W + 10);
      nextGap = minGap() * rand(1, 2.2 - 1.0 * difficulty()); // 어려워질수록 간격 들쭉날쭉 폭도 좁아짐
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
    if (W >= 640) drawMoon(W - 190, 10, MOON_COLOR[th]); // 좁은 화면에선 안내 문구와 겹쳐서 생략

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
      ctx.fillRect(charX + rx * P, top + ry * P, P, P);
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
      const touch = window.matchMedia && window.matchMedia("(pointer: coarse)").matches; // 폰·태블릿
      const msg = state === "ready" ? (touch ? "탭해서 시작" : "클릭 또는 ↑ 로 시작") : "GAME OVER";
      ctx.fillText(msg, W / 2, 26);
      ctx.font = "500 11px Pretendard, sans-serif";
      ctx.fillStyle = faint;
      const sub = touch
        ? (state === "ready" ? "점프: 화면 탭 (길게 누르면 높이)   닫기: ×" : "탭해서 다시 시작   닫기: ×")
        : (state === "ready" ? "점프: 클릭 · ↑ · 스페이스   닫기: Esc" : "클릭 또는 ↑ 로 다시 시작   닫기: Esc");
      ctx.fillText(sub, W / 2, 46);
    }
  }

  function drawMoon(x, yTop, color) {
    // 픽셀 초승달 (게임 이름 moon 장식)
    const m = [
      "...XXX..",
      ".XXX....",
      "XXX.....",
      "XX......",
      "XX......",
      "XXX.....",
      ".XXX....",
      "...XXX..",
    ];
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

  // ---------- 폰: "시황 대시보드" 제목을 1.5초 안에 5번 탭하면 열림 (PC 클릭도 같음) ----------
  const TAP_COUNT = 5, TAP_WINDOW = 1500;
  const titleEl = document.querySelector("header h1") || document.querySelector("h1");
  if (titleEl) {
    // 제목에서만 두 번 탭 확대·글자 선택을 꺼서 연타해도 화면이 확대되거나 선택되지 않게 (다른 곳은 그대로)
    titleEl.style.touchAction = "manipulation";
    titleEl.style.userSelect = "none";
    titleEl.style.webkitUserSelect = "none";
    titleEl.style.webkitTouchCallout = "none";
    titleEl.style.webkitTapHighlightColor = "transparent";
    let taps = [];
    titleEl.addEventListener("click", () => {
      const now = Date.now();
      taps = taps.filter(t => now - t < TAP_WINDOW);
      taps.push(now);
      if (taps.length >= TAP_COUNT) { taps = []; if (!isOpen) openGame(); }
    });
  }

  // ---------- 키 입력 ----------
  document.addEventListener("keyup", (e) => {
    if (e.key === "ArrowUp" || e.code === "Space" || e.key === " ") release();
  });
  let typed = "";
  const isEditable = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

  document.addEventListener("keydown", (e) => {
    if (isEditable(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (isOpen) {
      if (e.key === "Escape") { e.preventDefault(); closeGame(); return; }
      if (e.key === "ArrowUp" || e.code === "Space" || e.key === " ") {
        e.preventDefault();
        if (e.repeat) return; // 꾹 누르고 있는 동안 반복 입력은 무시(점프 높이는 누른 시간으로)
        press();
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
