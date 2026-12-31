// lib/krEarnings.js
// -----------------------------------------------------------------------------
// 국내 실적 캘린더 — 코스피200·코스닥150 편입 종목의 실적 발표 예정일과 잠정실적.
// api/calendar.js?type=earnings_kr 이 부릅니다. lib/에 두는 이유는 fetchWithTimeout.js와
// 같습니다(Vercel Hobby 서버리스 함수 12개 제한).
//
// 소스 (전부 무료):
//   1. 편입 종목: KRX 정보데이터시스템 "지수구성종목"(MDCSTAT00601) — 코스피200(1/028),
//      코스닥150(2/203). 하루 한 번 다시 받아서 정기변경이 저절로 반영됩니다. 시총도 같이 옵니다.
//   2. 발표 예정일: DART "기업설명회(IR)개최(안내공시)"(거래소공시 I003). 원문(document.xml)의
//      일시·개최목적을 읽어서, 목적/내용에 "실적"이 들어간 IR만 실적 발표로 봅니다(NDR·컨퍼런스 제외).
//   3. 발표 결과: DART "영업(잠정)실적(공정공시)"·"연결재무제표기준영업(잠정)실적(공정공시)"
//      (공정공시 I002). 원문 표에서 매출액·영업이익·순이익(당기, 전년동기)을 읽습니다.
//      연결·별도가 같은 날 같이 나오면 연결을 씁니다. 자회사 실적 공시는 제외합니다.
//   컨센서스는 넣지 않았습니다(무료 공식 API 없음).
//
// 시간 제한: DART 목록 API가 미국 리전에서 한 페이지에 2초 안팎 걸려서, 첫 페이지로 전체
// 페이지 수를 알아낸 뒤 나머지 페이지는 동시에 받습니다. 원문은 접수번호별로 한 번만 읽고
// 결과를 Upstash에 남겨(earnings:kr:state), 다음부터는 새 공시만 읽습니다. 한 번에 시간
// 예산을 넘기면 읽은 데까지만 저장하고 나머지는 다음 호출이 이어서 읽습니다.
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");
const { unzipEntries, decodeXml } = require("./zipText");

const DART_API_KEY = process.env.DART_API_KEY;
const STATE_KEY = "earnings:kr:state";

const INDEXES = [
  { key: "KOSPI200", label: "코스피200", indIdx: "1", indIdx2: "028" },
  { key: "KOSDAQ150", label: "코스닥150", indIdx: "2", indIdx2: "203" },
];

const IR_LOOKBACK_DAYS = 35;      // IR 안내공시는 보통 1~3주 전에 나옵니다
const KEEP_DAYS = 45;             // 이보다 오래된 공시·원문 결과는 저장에서 지웁니다
const WINDOW_AHEAD_DAYS = 7;      // 화면: 지난 영업일 ~ 오늘+7일
const STATE_FRESH_MS = 30 * 60 * 1000;
const MEMBERS_FRESH_MS = 20 * 60 * 60 * 1000;
const DOC_CONCURRENCY = 8;
const LIST_CONCURRENCY = 6;
const DOC_MAX_TRIES = 3;

// ---------------------------------------------------------------------------
// 날짜 유틸 (KST 기준, 문자열 YYYYMMDD / YYYY-MM-DD)
// ---------------------------------------------------------------------------
function kstToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
}
function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const compact = (iso) => iso.replace(/-/g, "");
const expand = (c) => `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}`;
function weekday(iso) { return new Date(iso + "T00:00:00Z").getUTCDay(); }
function prevBusinessDay(iso) {
  let d = addDays(iso, -1);
  while (weekday(d) === 0 || weekday(d) === 6) d = addDays(d, -1);
  return d;
}
function dayDiff(a, b) {
  return Math.round((new Date(a + "T00:00:00Z") - new Date(b + "T00:00:00Z")) / 86400000);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

// ---------------------------------------------------------------------------
// Upstash
// ---------------------------------------------------------------------------
const { redisGet, redisSet, hasRedis } = require("./upstash");
const loadState = () => redisGet(STATE_KEY);
const saveState = (state) => redisSet(STATE_KEY, state);

// ---------------------------------------------------------------------------
// 1. 편입 종목 (KRX)
// ---------------------------------------------------------------------------
async function fetchIndexMembers(index, trdDd) {
  const body = new URLSearchParams({
    bld: "dbms/MDC/STAT/standard/MDCSTAT00601",
    indIdx: index.indIdx, indIdx2: index.indIdx2, trdDd, money: "3", csvxls_isNo: "false",
  }).toString();
  const res = await fetchWithTimeout("https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Referer: "https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd?menuId=MDC0201010106",
      "User-Agent": "Mozilla/5.0",
    },
    body,
  }, 8000);
  if (!res.ok) throw new Error(`KRX 지수구성종목 조회 실패 (${index.label}, ${res.status})`);
  const rows = (await res.json()).output || [];
  return rows.map((r) => ({
    code: String(r.ISU_SRT_CD || "").trim(),
    name: String(r.ISU_ABBRV || "").trim(),
    mcap: Number(String(r.MKTCAP || "").replace(/,/g, "")) || null, // 원
  })).filter((r) => r.code);
}

// KRX 업종 분류(MDCSTAT03901) → { 종목코드: 업종명 }. 업종 칸 표시용이라 실패해도 빈 값으로 둡니다.
async function fetchSectors(trdDd) {
  const out = {};
  await Promise.all(["STK", "KSQ"].map(async (mktId) => {
    try {
      const body = new URLSearchParams({
        bld: "dbms/MDC/STAT/standard/MDCSTAT03901", locale: "ko_KR", mktId, segTpCd: "ALL", trdDd, money: "1",
      }).toString();
      const res = await fetchWithTimeout("https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          Referer: "https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd",
          "User-Agent": "Mozilla/5.0",
        },
        body,
      }, 9000);
      if (!res.ok) throw new Error(`KRX 업종 분류 조회 실패 (${mktId}, ${res.status})`);
      const j = await res.json(); const rows = j.output || j.OutBlock_1 || j.block1 || [];
      rows.forEach((r) => { const c = String(r.ISU_SRT_CD || "").trim(); if (c) out[c] = String(r.IDX_IND_NM || "").trim(); });
    } catch (err) {
      console.warn("KRX 업종 분류 조회 실패, 업종 칸은 비워둡니다:", err);
    }
  }));
  return out;
}

// 오늘(장 마감 전이면 어제)부터 거슬러 올라가 두 지수 모두 값이 있는 가장 최근 거래일 기준.
async function fetchMembers(todayIso) {
  // 장중 시총이 섞이지 않게 저녁(18시 KST) 전에는 전 거래일 기준으로 받습니다.
  const hourKst = Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false }));
  let d = todayIso === kstToday() && hourKst < 18 ? addDays(todayIso, -1) : todayIso;
  for (let i = 0; i < 8; i++) {
    if (weekday(d) !== 0 && weekday(d) !== 6) {
      const lists = await Promise.all(INDEXES.map((ix) => fetchIndexMembers(ix, compact(d))));
      if (lists.every((l) => l.length > 0)) {
        const sectors = await fetchSectors(compact(d));
        const members = {};
        lists.forEach((list, i) => list.forEach((m) => {
          members[m.code] = { name: m.name, index: INDEXES[i].label, mcap: m.mcap, sector: sectors[m.code] || null };
        }));
        return { asOf: d, counts: lists.map((l) => l.length), members };
      }
    }
    d = addDays(d, -1);
  }
  throw new Error("KRX 지수구성종목: 최근 8일 안에 값이 없습니다");
}

// ---------------------------------------------------------------------------
// 2. DART 공시 목록
// ---------------------------------------------------------------------------
const IR_TITLE = /기업설명회/;
const PRELIM_TITLE = /영업\(잠정\)실적/;
const PNL_TITLE = /손익구조/;           // 매출액또는손익구조30%(대규모법인은15%)이상변경 — "변동 주요원인"이 적혀 있음
const SUBSIDIARY_TITLE = /자회사/;
const PRELIM_PARSER_V = 2;             // 2: 전분기 실적·기타 사항(사유) 추가. 이전 버전으로 읽은 원문은 다시 읽습니다.

async function dartListPage({ bgn, end, cls, ty, page }) {
  const url = `https://opendart.fss.or.kr/api/list.json?crtfc_key=${DART_API_KEY}&bgn_de=${bgn}&end_de=${end}` +
    `&corp_cls=${cls}&pblntf_detail_ty=${ty}&page_no=${page}&page_count=100`;
  const res = await fetchWithTimeout(url, {}, 10000);
  if (!res.ok) throw new Error(`DART 목록 오류 (${res.status})`);
  const json = await res.json();
  if (json.status === "013") return { list: [], totalPage: 0 };
  if (json.status !== "000") throw new Error(`DART 목록 오류 (status ${json.status}): ${json.message || ""}`);
  const list = Array.isArray(json.list) ? json.list : json.list ? [json.list] : [];
  return { list, totalPage: Number(json.total_page) || 1 };
}

// queries: [{bgn,end,cls,ty}] — 각 쿼리 첫 페이지를 동시에, 그다음 남은 페이지를 동시에 받습니다.
// deadline을 주면 그 시각이 지난 뒤의 페이지는 건너뛰고 complete=false로 알려줍니다.
async function dartList(queries, deadline = null) {
  const firsts = await Promise.all(queries.map((q) => dartListPage({ ...q, page: 1 })));
  const rest = [];
  firsts.forEach((f, i) => { for (let p = 2; p <= f.totalPage; p++) rest.push({ ...queries[i], page: p }); });
  let complete = true;
  const pages = await mapLimit(rest, LIST_CONCURRENCY, (q) => {
    if (deadline && Date.now() > deadline) { complete = false; return { list: [] }; }
    return dartListPage(q);
  });
  const rows = [...firsts, ...pages].flatMap((p) => p.list);
  if (deadline) return { rows, complete };
  return rows;
}

function slimRow(r) {
  return {
    no: r.rcept_no, dt: r.rcept_dt, code: String(r.stock_code || "").trim(),
    corp: r.corp_name, title: String(r.report_nm || "").replace(/\s+/g, " ").trim(),
  };
}

// ---------------------------------------------------------------------------
// 3. 공시 원문 읽기
// ---------------------------------------------------------------------------
async function fetchDocCells(rceptNo) {
  const res = await fetchWithTimeout(
    `https://opendart.fss.or.kr/api/document.xml?crtfc_key=${DART_API_KEY}&rcept_no=${encodeURIComponent(rceptNo)}`, {}, 10000);
  if (!res.ok) throw new Error(`DART 원문 오류 (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.slice(0, 2).toString("latin1") !== "PK") {
    // 오류일 때는 zip 대신 XML/JSON 메시지가 옵니다(예: 조회 한도 초과).
    throw new Error(`DART 원문 오류: ${buf.slice(0, 200).toString("utf8").replace(/\s+/g, " ")}`);
  }
  const html = unzipEntries(buf).map((e) => decodeXml(e.data)).join("\n");
  return htmlCells(html);
}

function htmlCells(html) {
  return (html.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map((c) => c
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ").trim());
}

const DATE_IN_TEXT = /(20\d{2})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})/;
const TIME_IN_TEXT = /(\d{1,2})\s*:\s*(\d{2})/;

function isoFromMatch(m) {
  return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}

// "2026년 3분기" → "3Q26", "2026년 연간/결산" → "FY26", "2026년 상반기" → "1H26"
function periodFromText(text) {
  const t = String(text || "");
  let m = t.match(/(20\d{2})\s*년?\s*(?:도)?\s*([1-4])\s*분기/);
  if (m) return `${m[2]}Q${m[1].slice(2)}`;
  m = t.match(/(20\d{2})\s*년?\s*(?:도)?\s*(?:연간|결산|연결\s*결산|사업연도)/);
  if (m) return `FY${m[1].slice(2)}`;
  m = t.match(/(20\d{2})\s*년?\s*(?:도)?\s*(?:상반기|반기)/);
  if (m) return `1H${m[1].slice(2)}`;
  m = t.match(/([1-4])Q\s*'?(\d{2})/i);
  if (m) return `${m[1]}Q${m[2]}`;
  return null;
}

function parseIr(cells) {
  let date = null, time = null;
  const start = cells.findIndex((c) => /일시|행사일/.test(c));
  for (let i = Math.max(0, start); i < Math.min(cells.length, (start < 0 ? 0 : start) + 14); i++) {
    const m = cells[i].match(DATE_IN_TEXT);
    if (m) {
      date = isoFromMatch(m);
      for (let j = i; j < Math.min(cells.length, i + 5); j++) {
        const tm = cells[j].replace(DATE_IN_TEXT, "").match(TIME_IN_TEXT);
        if (tm) { time = `${tm[1].padStart(2, "0")}:${tm[2]}`; break; }
      }
      break;
    }
  }
  const after = (re) => { const i = cells.findIndex((c) => re.test(c) && c.length < 30); return i >= 0 ? (cells[i + 1] || "") : ""; };
  const purpose = after(/목적/);
  const content = after(/주요.*내용/);
  const method = after(/개최방법|실시방법/);
  const text = `${purpose} ${content}`;
  // 증권사 컨퍼런스·NDR 참가처럼 "지난 실적을 다시 설명하는" IR은 발표일이 아니라서 뺍니다.
  // ("컨퍼런스 콜"은 실적 발표 방식이라 남깁니다.)
  const notRelease = /corporate\s*day|NDR|non[-\s]*deal|컨퍼런스(?!\s*콜)|conference(?!\s*call)|포럼|forum|참가|참석|세미나|summit/i.test(purpose) ||
    /one[-\s]*on[-\s]*one|1\s*:\s*1|group\s*meeting|그룹\s*미팅|NDR/i.test(method);
  return {
    date, time,
    purpose: purpose.slice(0, 80),
    isEarnings: /실적/.test(text) && !notRelease,
    period: periodFromText(text),
  };
}

const UNIT_MULT = { "원": 1, "천원": 1e3, "백만원": 1e6, "억원": 1e8, "십억원": 1e9, "조원": 1e12 };

function parseNum(s) {
  if (s === undefined || s === null) return null;
  let t = String(s).replace(/[,\s]/g, "");
  if (!t || t === "-") return null;
  let neg = false;
  if (/^[△-]/.test(t)) { neg = true; t = t.slice(1); }
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  const n = Number(t);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

// 기간 문자열 두 개(시작·끝)로 라벨: 3개월 → "3Q26", 6개월 → "1H26", 12개월 → "FY26"
function periodFromRange(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const s = new Date(startIso + "T00:00:00Z"), e = new Date(endIso + "T00:00:00Z");
  const months = (e.getUTCFullYear() - s.getUTCFullYear()) * 12 + (e.getUTCMonth() - s.getUTCMonth()) + 1;
  const yy = String(e.getUTCFullYear()).slice(2);
  if (months === 3) return `${Math.ceil((e.getUTCMonth() + 1) / 3)}Q${yy}`;
  if (months === 6) return `${e.getUTCMonth() + 1 <= 6 ? 1 : 2}H${yy}`;
  if (months === 12) return `FY${yy}`;
  return null;
}

// 공시 원문 표에서 "4. 기타 투자판단과 관련한 중요사항" 같은 머리 칸 바로 뒤의 글을 꺼냅니다.
function textAfter(cells, headRe) {
  const i = cells.findIndex((c) => headRe.test(c) && c.length < 60);
  if (i < 0) return "";
  for (let j = i + 1; j < Math.min(cells.length, i + 4); j++) {
    const t = cells[j].trim();
    if (t.length >= 8 && !headRe.test(t)) return t;
  }
  return "";
}

// 사유 글에서 형식 문구(외부감사 전, 변동 가능, 회계기준 등)를 빼고, 증감 이유를 말하는 문장 하나만 짧게.
const BOILERPLATE = /감사|검토|확정|변경될\s*수|달라질\s*수|K-?IFRS|회계기준|정보제공|공정공시|예측정보|투자자|참고하시|유의하시|관련공시|단위|기준으로\s*작성|연결실체|잠정치/;
const REASON_WORDS = /증가|감소|개선|악화|영향|기인|따라|따른|상승|하락|확대|축소|회복|둔화|호조|부진|인식|발생|반영|환입|손상|판매|수요|가격|물량|원가|비용/;
// 원인을 말하는 표현이 있어야 사유로 씁니다(단순 수치 설명·용어 정의는 뺌).
const CAUSE_WORDS = /기인|따른|따라|영향|인해|인한|포함|반영|덕분|효과|때문/;
const NOT_CAUSE = /제외한|정의|산출|의미|조정\s*영업이익|기재|표시|작성|해당\s*금액은/;
function shortReason(text, maxLen = 80) {
  const parts = String(text || "")
    .replace(/[※*□■◆▶●○◎·•]/g, "\n")
    .split(/\n|(?<=[다음함됨임])\.\s+|(?<=\.)\s+(?=[-가-힣])|\s-\s|\s\d\)\s|\s[가-하]\.\s/)
    .map((t) => t.replace(/^(?:\s|[-–—:]|\d{1,2}[.)]\s*|[가-하][.)]\s*)+/, "").replace(/^[^,]{0,24}중,\s*/, "").replace(/\s+/g, " ").trim())
    .map((t) => t.replace(/^(또한|한편|다만)\s*/, "").replace(/^상기\s*(실적|금액|수치|내용)(은|는|에는)\s*/, ""))
    .filter((t) => t.length >= 6 && !BOILERPLATE.test(t) && CAUSE_WORDS.test(t) && !NOT_CAUSE.test(t) &&
      (REASON_WORDS.test(t) || /이익|손실|매출|수익|credit|세액/i.test(t)));
  if (!parts.length) return null;
  let r = parts[0].replace(/[.。]+$/, "");
  if (r.length > maxLen) r = r.slice(0, maxLen - 1).replace(/[\s,·(]+[^\s,·(]*$/, "") + "…";
  return r;
}

// 손익구조 변경 공시: 변동 주요원인 칸
function parseProfitChange(cells) {
  const raw = textAfter(cells, /변동\s*주요\s*원인|주요\s*변동\s*원인|변동\s*원인/);
  return { reason: shortReason(raw), basis: cells.some((c) => /연결/.test(c) && c.length < 40) ? "연결" : "별도" };
}

function parsePrelim(cells) {
  const unitCell = cells.find((c) => /단위/.test(c)) || "";
  const um = unitCell.match(/단위\s*[:：]?\s*(조원|십억원|억원|백만원|천원|원)/);
  const mult = um ? UNIT_MULT[um[1]] : null;

  let period = null;
  const pi = cells.findIndex((c) => c.replace(/\s/g, "") === "당기실적");
  if (pi >= 0) {
    const s = (cells[pi + 1] || "").match(DATE_IN_TEXT);
    const e = (cells[pi + 3] || cells[pi + 2] || "").match(DATE_IN_TEXT);
    if (s && e) period = periodFromRange(isoFromMatch(s), isoFromMatch(e));
  }
  if (!period) period = periodFromText(cells.find((c) => /^\(.*(분기|년).*\)$/.test(c)) || "");

  let revLabel = null;
  const row = (labelRe, onLabel) => {
    for (let i = 0; i < cells.length - 7; i++) {
      const label = cells[i].replace(/\s/g, "");
      if (labelRe.test(label) && cells[i + 1].replace(/\s/g, "") === "당해실적") {
        // 당해실적 행: 당기 | 전기(전분기) | 증감률 | 흑적 | 전년동기 | 증감률 | 흑적
        const cur = parseNum(cells[i + 2]);
        const prevQ = parseNum(cells[i + 3]);
        const prevY = parseNum(cells[i + 6]);
        if (cur === null || !mult) return null;
        if (onLabel) onLabel(label);
        return { cur: cur * mult, prevQ: prevQ !== null ? prevQ * mult : null, prevY: prevY !== null ? prevY * mult : null };
      }
    }
    return null;
  };
  const revenue = row(/^(매출액|영업수익|매출|수익\(매출액\)|순영업수익)$/, (l) => { revLabel = /영업수익/.test(l) ? "영업수익" : "매출"; });
  return {
    period,
    unitOk: !!mult,
    revenue,
    revLabel,
    op: row(/^영업이익(\(손실\))?$/),
    net: row(/^지배기업(의)?소유주(지분)?(순이익|에귀속되는당기순이익)/) || row(/^당기순이익(\(손실\))?$/),
    reason: shortReason(textAfter(cells, /기타\s*투자\s*판단/)),
  };
}

// ---------------------------------------------------------------------------
// 4. 결과 합치기
// ---------------------------------------------------------------------------
// 흑자·적자 전환 여부와 증감률(%). base가 비교 대상(전분기 또는 전년동기).
function changeVs(cur, base) {
  if (base === null || base === undefined) return null;
  if (base > 0 && cur >= 0) return { pct: Math.round(((cur - base) / base) * 1000) / 10 };
  if (base > 0 && cur < 0) return { turn: "적자전환" };
  if (base <= 0 && cur > 0) return { turn: "흑자전환" };
  if (base < 0 && cur <= 0) return { turn: "적자지속" };
  return null;
}

function withChange(v) {
  if (!v || v.cur === null) return null;
  const out = { cur: v.cur };
  const q = changeVs(v.cur, v.prevQ);
  if (q) { if (q.turn) out.qoqTurn = q.turn; else out.qoq = q.pct; }
  if (v.prevY !== null && v.prevY !== undefined) {
    if (v.prevY > 0) out.yoy = Math.round(((v.cur - v.prevY) / v.prevY) * 1000) / 10;
    else if (v.prevY <= 0 && v.cur > 0) out.turn = "흑자전환";
    else if (v.prevY < 0 && v.cur < 0) out.turn = "적자지속";
    if (v.prevY > 0 && v.cur < 0) { out.turn = "적자전환"; delete out.yoy; }
  }
  return out;
}

function buildEvents({ rows, docs, members, todayIso }) {
  // 손익구조 변경 공시(변동 주요원인) — 같은 회사 잠정실적 앞뒤 3일 안이면 사유로 씁니다.
  const pnlByCode = new Map();
  for (const r of rows) {
    if (!PNL_TITLE.test(r.title) || SUBSIDIARY_TITLE.test(r.title) || !members[r.code]) continue;
    const d = docs[r.no];
    if (!d || !d.ok || !d.pnl || !d.pnl.reason) continue;
    const list = pnlByCode.get(r.code) || [];
    list.push({ ...r, basis: /연결/.test(r.title) ? "연결" : d.pnl.basis, reason: d.pnl.reason });
    pnlByCode.set(r.code, list);
  }
  const pnlReasonFor = (code, dt) => {
    const list = (pnlByCode.get(code) || []).filter((p) => Math.abs(dayDiff(expand(p.dt), expand(dt))) <= 3);
    list.sort((a, b) => (a.basis === "연결" ? -1 : 1) - (b.basis === "연결" ? -1 : 1) || b.no.localeCompare(a.no));
    return list[0] ? { text: list[0].reason, source: "손익구조 변경 공시·연간", rceptNo: list[0].no } : null;
  };

  const from = prevBusinessDay(todayIso);
  const to = addDays(todayIso, WINDOW_AHEAD_DAYS);
  const inMembers = rows.filter((r) => members[r.code]);

  // IR (실적 발표용만). 같은 회사·같은 날 여러 건(국내·해외 IR, 정정)이면 최신 접수번호 하나.
  const irByKey = new Map();
  for (const r of inMembers) {
    if (!IR_TITLE.test(r.title)) continue;
    const d = docs[r.no];
    if (!d || !d.ok || !d.ir || !d.ir.isEarnings || !d.ir.date) continue;
    const key = `${r.code}|${d.ir.date}`;
    const prev = irByKey.get(key);
    if (!prev || r.no > prev.no) irByKey.set(key, { ...r, ir: d.ir });
  }

  // 잠정실적. 같은 회사·같은 날·같은 기간이면 연결 > 별도, 그다음 최신 접수번호.
  const preByKey = new Map();
  for (const r of inMembers) {
    if (!PRELIM_TITLE.test(r.title) || SUBSIDIARY_TITLE.test(r.title)) continue;
    const d = docs[r.no];
    if (!d || !d.ok || !d.prelim || (!d.prelim.revenue && !d.prelim.op)) continue;
    const basis = /연결/.test(r.title) ? "연결" : "별도";
    const key = `${r.code}|${r.dt}|${d.prelim.period || ""}`;
    const prev = preByKey.get(key);
    const better = !prev || (basis === "연결" && prev.basis !== "연결") || (basis === prev.basis && r.no > prev.no);
    if (better) preByKey.set(key, { ...r, basis, prelim: d.prelim });
  }

  // 실적 발표 뒤 해외 IR·개인투자자 IR처럼 같은 실적을 다시 설명하는 IR이 더 붙는 경우가 많아서,
  // 같은 회사·같은 분기는 가장 이른 IR 하나만 발표일로 봅니다(분기를 못 읽은 IR은 앞뒤 10일 안에
  // 같은 회사 IR이 이미 있으면 후속 IR로 보고 뺍니다).
  // 분기가 끝난 지 100일이 넘은 IR은 그 분기 실적 발표가 아니라 지난 실적을 다시 설명하는 자리입니다.
  const periodEnd = (p) => {
    const m = String(p || "").match(/^(?:([1-4])Q|FY|([12])H)(\d{2})$/);
    if (!m) return null;
    const y = 2000 + Number(m[3]);
    const month = m[1] ? Number(m[1]) * 3 : m[2] ? Number(m[2]) * 6 : 12;
    return new Date(Date.UTC(y, month, 0)).toISOString().slice(0, 10);
  };
  for (const [k, ir] of irByKey) {
    const end = periodEnd(ir.ir.period);
    if (end) { const gap = dayDiff(ir.ir.date, end); if (gap < 0 || gap > 100) irByKey.delete(k); }
  }
  const irs = [...irByKey.values()].sort((a, b) => a.ir.date.localeCompare(b.ir.date) || a.no.localeCompare(b.no));
  const keptIrs = [];
  for (const ir of irs) {
    const dup = keptIrs.find((k) => k.code === ir.code && (
      (k.ir.period && ir.ir.period) ? k.ir.period === ir.ir.period : Math.abs(dayDiff(k.ir.date, ir.ir.date)) <= 10));
    if (!dup) keptIrs.push(ir);
  }

  const events = [];
  const usedPrelim = new Set();
  for (const ir of keptIrs) {
    // IR 7일 전 ~ 2일 뒤에 나온 같은 회사·같은 분기 잠정실적을 이 발표의 결과로 붙입니다
    // (잠정실적을 먼저 공시하고 며칠 뒤 컨퍼런스 콜을 여는 회사가 많습니다).
    let match = null;
    for (const [k, p] of preByKey) {
      if (p.code !== ir.code || usedPrelim.has(k)) continue;
      const diff = dayDiff(expand(p.dt), ir.ir.date);
      const samePeriod = !ir.ir.period || !p.prelim.period || ir.ir.period === p.prelim.period;
      if (diff >= -7 && diff <= 2 && samePeriod) {
        if (!match || p.no > match[1].no) match = [k, p];
      }
    }
    if (match) usedPrelim.add(match[0]);
    // 잠정실적이 IR보다 3일 이상 먼저 나왔으면 그 공시일을 발표일로 보고, IR 날짜는 따로 적습니다.
    const early = match && dayDiff(expand(match[1].dt), ir.ir.date) < -2;
    if (match) match[1].reason = reasonOf(match[1], pnlReasonFor);
    events.push(makeEvent(ir.code, members, {
      date: early ? expand(match[1].dt) : ir.ir.date, time: early ? null : ir.ir.time,
      irDate: early ? ir.ir.date : null, irTime: early ? ir.ir.time : null,
      period: ir.ir.period || (match && match[1].prelim.period) || null,
      irRceptNo: ir.no, prelim: match ? match[1] : null,
    }));
  }
  for (const [k, p] of preByKey) {
    if (usedPrelim.has(k)) continue;
    p.reason = reasonOf(p, pnlReasonFor);
    events.push(makeEvent(p.code, members, { date: expand(p.dt), time: null, period: p.prelim.period, irRceptNo: null, prelim: p }));
  }

  return events
    .filter((e) => e.date >= from && e.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date) || (b.mcap || 0) - (a.mcap || 0));
}

// 사유: 잠정실적 공시 본문(기타 사항)에 적힌 게 있으면 그것, 없으면 손익구조 변경 공시의 변동 원인.
function reasonOf(p, pnlReasonFor) {
  if (p.prelim.reason) return { text: p.prelim.reason, source: "잠정실적 공시", rceptNo: p.no };
  return pnlReasonFor(p.code, p.dt);
}

function makeEvent(code, members, { date, time, irDate = null, irTime = null, period, irRceptNo, prelim }) {
  const m = members[code];
  const ev = { date, time: time || null, code, name: m.name, index: m.index, sector: m.sector || null, mcap: m.mcap, period: period || null, irRceptNo };
  if (irDate) { ev.irDate = irDate; ev.irTime = irTime || null; }
  if (prelim) {
    ev.result = {
      rceptNo: prelim.no, date: expand(prelim.dt), basis: prelim.basis, corrected: /정정/.test(prelim.title),
      revLabel: prelim.prelim.revLabel || "매출",
      revenue: withChange(prelim.prelim.revenue), op: withChange(prelim.prelim.op), net: withChange(prelim.prelim.net),
      reason: prelim.reason || null,
    };
  }
  return ev;
}

// ---------------------------------------------------------------------------
// 5. 갱신
// ---------------------------------------------------------------------------
// opts.today(YYYY-MM-DD)를 주면 그날 기준으로 계산만 하고 저장은 하지 않습니다(지난 실적 시즌 점검용).
async function getKrEarnings({ force = false, today = null, budgetMs = 25000 } = {}) {
  if (!DART_API_KEY) return { events: [], unavailable: "DART_API_KEY 없음" };
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  const todayIso = today || kstToday();
  const persist = hasRedis() && !today;

  let state = persist ? await loadState().catch((err) => { console.warn("국내 실적 상태 조회 실패:", err); return null; }) : null;
  state = state || { members: null, membersFetchedAt: 0, rows: [], listedThrough: null, docs: {}, updatedAt: 0 };

  const fresh = !force && state.updatedAt && Date.now() - state.updatedAt < STATE_FRESH_MS && state.members;
  if (!fresh) {
    // 편입 종목
    if (!state.members || today || Date.now() - state.membersFetchedAt > MEMBERS_FRESH_MS) {
      try {
        const m = await fetchMembers(today ? prevBusinessDay(todayIso) : todayIso);
        state.members = m; state.membersFetchedAt = Date.now();
      } catch (err) {
        console.warn("KRX 편입 종목 갱신 실패, 이전 목록 유지:", err);
        if (!state.members) throw err;
      }
    }
    const members = state.members.members;

    // 공시 목록: IR은 35일 전부터, 잠정실적은 화면 시작일 8일 전부터(IR 7일 전에 나온 잠정실적까지
    // 묶기 위해). 저장해둔 게 있으면 그 다음 날짜만.
    const irFrom = addDays(todayIso, -IR_LOOKBACK_DAYS);
    const preFrom = addDays(prevBusinessDay(todayIso), -8);
    const since = state.listedThrough ? addDays(state.listedThrough, -1) : null;
    const bgnIr = compact(since && since > irFrom ? since : irFrom);
    const bgnPre = compact(since && since > preFrom ? since : preFrom);
    const end = compact(todayIso);
    const queries = [];
    for (const cls of ["Y", "K"]) {
      queries.push({ bgn: bgnIr, end, cls, ty: "I003" });
      queries.push({ bgn: bgnPre, end, cls, ty: "I002" });
    }
    const listed = await dartList(queries);
    const byNo = new Map(state.rows.map((r) => [r.no, r]));
    for (const raw of listed) {
      const r = slimRow(raw);
      if (!members[r.code]) continue;
      if (!IR_TITLE.test(r.title) && !PRELIM_TITLE.test(r.title)) continue;
      byNo.set(r.no, r);
    }
    // 손익구조 변경 공시는 수시공시(I001) 전체에서 골라야 해서 목록이 깁니다. 사유 보강용이라
    // 따로 시도하고, 실패하거나 시간 안에 다 못 받으면 다음 호출이 이어서 받습니다.
    try {
      const sinceP = state.pnlListedThrough ? addDays(state.pnlListedThrough, -1) : null;
      const bgnP = compact(sinceP && sinceP > preFrom ? sinceP : preFrom);
      if (deadline - Date.now() > 12000) {
        const { rows: pnlRows, complete } = await dartList(
          ["Y", "K"].map((cls) => ({ bgn: bgnP, end, cls, ty: "I001" })), deadline - 9000);
        for (const raw of pnlRows) {
          const r = slimRow(raw);
          if (members[r.code] && PNL_TITLE.test(r.title)) byNo.set(r.no, r);
        }
        if (complete) state.pnlListedThrough = todayIso;
      }
    } catch (err) {
      console.warn("손익구조 변경 공시 목록 조회 실패(사유만 빠짐):", err);
    }

    const keepFrom = compact(addDays(todayIso, -KEEP_DAYS));
    state.rows = [...byNo.values()].filter((r) => r.dt >= keepFrom);
    state.listedThrough = todayIso;

    // 원문: 아직 안 읽은 것만. 시간 예산 안에서 최신 공시부터.
    const todo = state.rows
      .filter((r) => !SUBSIDIARY_TITLE.test(r.title))
      .filter((r) => {
        const d = state.docs[r.no];
        if (d && d.ok && d.prelim && d.v !== PRELIM_PARSER_V) return true; // 옛 형식으로 읽은 잠정실적
        return !d || (!d.ok && (d.tries || 0) < DOC_MAX_TRIES);
      })
      .sort((a, b) => b.no.localeCompare(a.no));
    await mapLimit(todo, DOC_CONCURRENCY, async (r) => {
      if (Date.now() > deadline - 2500) return;
      const prevTries = (state.docs[r.no] && state.docs[r.no].tries) || 0;
      try {
        const cells = await fetchDocCells(r.no);
        state.docs[r.no] = IR_TITLE.test(r.title)
          ? { ok: true, ir: parseIr(cells) }
          : PNL_TITLE.test(r.title)
            ? { ok: true, pnl: parseProfitChange(cells) }
            : { ok: true, v: PRELIM_PARSER_V, prelim: parsePrelim(cells) };
      } catch (err) {
        // 옛 형식으로 읽어 둔 잠정실적은 다시 읽기에 실패해도 지우지 않고 그대로 둡니다.
        if (state.docs[r.no] && state.docs[r.no].ok) return;
        state.docs[r.no] = { ok: false, tries: prevTries + 1, error: String(err).slice(0, 160) };
      }
    });
    Object.keys(state.docs).forEach((no) => { if (no.slice(0, 8) < keepFrom) delete state.docs[no]; });
    state.pendingDocs = todo.filter((r) => !state.docs[r.no] || (!state.docs[r.no].ok && state.docs[r.no].tries < DOC_MAX_TRIES)).length;
    // 옛 형식 재읽기가 시간 안에 안 끝나서 남은 것은 다음 호출이 이어서 읽습니다(화면은 옛 값으로 계속 보임).
    state.updatedAt = Date.now();
    if (persist) await saveState(state).catch((err) => console.warn("국내 실적 상태 저장 실패:", err));
  }

  const events = buildEvents({ rows: state.rows, docs: state.docs, members: state.members.members, todayIso });
  return {
    events,
    asOf: todayIso,
    window: { from: prevBusinessDay(todayIso), to: addDays(todayIso, WINDOW_AHEAD_DAYS) },
    membersAsOf: state.members.asOf,
    memberCounts: state.members.counts,
    updatedAt: new Date(state.updatedAt).toISOString(),
    pendingDocs: state.pendingDocs || 0,
    tookMs: Date.now() - startedAt,
  };
}

module.exports = { getKrEarnings, parseIr, parsePrelim, parseProfitChange, shortReason, htmlCells, periodFromText, periodFromRange, parseNum, buildEvents, withChange };
