// lib/krxFlows.js
// -----------------------------------------------------------------------------
// 국내 외국인·기관 수급 (전날 장 기준). api/kr-sectors.js?view=flows 와 lib/archive.js가 씁니다.
// lib/에 두는 이유는 fetchWithTimeout.js와 같습니다(서버리스 함수 12개 제한).
//
// 데이터: KRX 정보데이터시스템(data.krx.co.kr)의 공개 통계 화면이 쓰는 조회 주소. 인증키가 필요 없고
// 날짜를 지정해 지난 장도 그대로 다시 받을 수 있습니다. (KRX Open API에는 투자자별 매매가 없음)
//   - 투자자별 순매수 상위종목   MDCSTAT02401 (시장 STK/KSQ × 외국인 9000 / 기관합계 7050)
//   - 투자자별 거래실적(시장 합계) MDCSTAT02201 → 외국인·기관합계·개인 시장 전체 순매수
//   - 지수 구성종목             MDCSTAT00601 (코스피200 = 1/028, 코스닥150 = 2/203)
//   - 업종 분류                 MDCSTAT03901 → 종목별 업종 이름(업종별 순매수 합산용)
//
// 정리 규칙 (화면 설명 문구와 같아야 합니다):
//   - 종목 순위(순매수·순매도 상위 5)는 코스피200 / 코스닥150 구성종목만. 금액 = 순매수 거래대금(원).
//   - 업종별 순매수는 그 시장 전체 종목을 KRX 업종 분류로 묶어 더한 값.
//   - 장중 숫자가 섞이지 않도록 18:00 KST 전에는 오늘을 빼고 전 거래일부터 찾습니다.
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");

const MDC_URL = "https://data.krx.co.kr/comm/bldAttendant/getJsonData.cmd";
const MDC_HEADERS = {
  "User-Agent": "Mozilla/5.0",
  Referer: "https://data.krx.co.kr/contents/MDC/MDI/mdiLoader/index.cmd",
  "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
};
const MARKETS = {
  KOSPI: { mktId: "STK", indIdx: "1", indIdx2: "028", universe: "코스피200" },
  KOSDAQ: { mktId: "KSQ", indIdx: "2", indIdx2: "203", universe: "코스닥150" },
};
const INVESTORS = { foreign: "9000", inst: "7050" };
const TOP_N = 5;
const READY_HOUR_KST = 18; // 이 시각 전에는 오늘 장을 쓰지 않습니다.

async function mdc(bld, params, timeoutMs = 9000) {
  const body = new URLSearchParams({ bld: `dbms/MDC/STAT/standard/${bld}`, locale: "ko_KR", ...params }).toString();
  const res = await fetchWithTimeout(MDC_URL, { method: "POST", headers: MDC_HEADERS, body }, timeoutMs);
  if (!res.ok) throw new Error(`KRX 정보데이터시스템 오류 (${bld}, ${res.status})`);
  const json = await res.json();
  return json.output || json.OutBlock_1 || json.block1 || [];
}
const num = (s) => {
  const v = Number(String(s ?? "").replace(/,/g, ""));
  return Number.isFinite(v) ? v : null;
};

function nowKst() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul" }));
}
function toBasDd(d) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}
// 18:00 KST 전이면 어제부터, 이후면 오늘부터 거꾸로 평일 n개.
function candidateDates(n = 7) {
  const d = nowKst();
  if (d.getHours() < READY_HOUR_KST) d.setDate(d.getDate() - 1);
  const out = [];
  while (out.length < n) {
    const day = d.getDay();
    if (day !== 0 && day !== 6) out.push(toBasDd(d));
    d.setDate(d.getDate() - 1);
  }
  return out;
}

// 시장 전체 투자자별 순매수(원). 그날 자료가 없으면(휴장·미발표) null.
async function fetchMarketTotals(market, basDd) {
  const rows = await mdc("MDCSTAT02201", {
    mktId: MARKETS[market].mktId, inqTpCd: "1", trdVolVal: "2", askBid: "3", strtDd: basDd, endDd: basDd, money: "1",
  });
  if (!rows.length) return null;
  const pick = (name) => {
    const r = rows.find((x) => String(x.INVST_TP_NM || "").replace(/\s/g, "") === name);
    return r ? num(r.NETBID_TRDVAL) : null;
  };
  const totals = { foreign: pick("외국인"), inst: pick("기관합계"), indiv: pick("개인") };
  // 거래가 없는 날은 모든 값이 0으로 옵니다.
  if (![totals.foreign, totals.inst, totals.indiv].some((v) => v)) return null;
  return totals;
}

// 가장 최근 "자료가 있는" 거래일. basDd를 주면 그 날만 봅니다.
async function resolveBasDd(basDd) {
  const dates = basDd ? [basDd] : candidateDates(7);
  const results = await Promise.all(dates.map((b) => fetchMarketTotals("KOSPI", b).catch(() => undefined)));
  for (let i = 0; i < dates.length; i++) {
    if (results[i]) return { basDd: dates[i], kospiTotals: results[i] };
  }
  return { basDd: null, tried: dates, failed: results.filter((r) => r === undefined).length };
}

async function fetchMarket(market, basDd, kospiTotals) {
  const m = MARKETS[market];
  const [totals, members, foreignRows, instRows, sectorRows] = await Promise.all([
    kospiTotals && market === "KOSPI" ? kospiTotals : fetchMarketTotals(market, basDd),
    mdc("MDCSTAT00601", { indIdx: m.indIdx, indIdx2: m.indIdx2, trdDd: basDd, money: "1" }),
    mdc("MDCSTAT02401", { mktId: m.mktId, invstTpCd: INVESTORS.foreign, strtDd: basDd, endDd: basDd, share: "1", money: "1" }),
    mdc("MDCSTAT02401", { mktId: m.mktId, invstTpCd: INVESTORS.inst, strtDd: basDd, endDd: basDd, share: "1", money: "1" }),
    mdc("MDCSTAT03901", { mktId: m.mktId, segTpCd: "ALL", trdDd: basDd, money: "1" }),
  ]);
  if (!members.length) throw new Error(`${m.universe} 구성종목을 받지 못했습니다.`);
  const memberMap = new Map(members.map((r) => [r.ISU_SRT_CD, { name: r.ISU_ABBRV, chg: num(r.FLUC_RT), mktcap: num(r.MKTCAP) }]));
  const sectorOf = new Map(sectorRows.map((r) => [r.ISU_SRT_CD, String(r.IDX_IND_NM || "").trim()]));

  const ranked = (rows) => {
    const list = rows
      .filter((r) => memberMap.has(r.ISU_SRT_CD))
      .map((r) => {
        const info = memberMap.get(r.ISU_SRT_CD);
        return { code: r.ISU_SRT_CD, name: info.name || r.ISU_NM, value: num(r.NETBID_TRDVAL), chg: info.chg, sector: sectorOf.get(r.ISU_SRT_CD) || null };
      })
      .filter((r) => r.value !== null && r.value !== 0);
    const buy = list.filter((r) => r.value > 0).sort((a, b) => b.value - a.value).slice(0, TOP_N);
    const sell = list.filter((r) => r.value < 0).sort((a, b) => a.value - b.value).slice(0, TOP_N);
    return { buy, sell };
  };

  // 업종별 합계(시장 전체 종목)
  const sectorSum = new Map();
  const add = (rows, key) => rows.forEach((r) => {
    const name = sectorOf.get(r.ISU_SRT_CD);
    const v = num(r.NETBID_TRDVAL);
    if (!name || v === null) return;
    if (!sectorSum.has(name)) sectorSum.set(name, { name, foreign: 0, inst: 0 });
    sectorSum.get(name)[key] += v;
  });
  add(foreignRows, "foreign");
  add(instRows, "inst");
  const sectors = [...sectorSum.values()]
    .map((s) => ({ ...s, sum: s.foreign + s.inst }))
    .sort((a, b) => b.sum - a.sum);

  return {
    market,
    universe: m.universe,
    universeCount: members.length,
    totals: totals || null,
    foreign: ranked(foreignRows),
    inst: ranked(instRows),
    sectors,
  };
}

// 억원 단위 문구 (예: +1,406억원, -523억원, 1조 이상은 -1.43조원). 1억원 미만은 "0억원" 대신 원 단위 반올림 생략.
function eok(v, { sign = true } = {}) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  const e = Math.round(v / 1e8);
  const s = Math.abs(e).toLocaleString("en-US");
  if (!sign) return `${s}억원`;
  if (Math.abs(v) >= 1e12) { const jo = Math.abs(v) / 1e12; return `${v < 0 ? "-" : "+"}${jo.toLocaleString("en-US", { maximumFractionDigits: jo >= 100 ? 1 : 2 })}조원`; }
  return `${e > 0 ? "+" : e < 0 ? "-" : ""}${s}억원`;
}

// 시황 코멘트에 붙일 한 줄 (그 장 날짜 기준). <strong>만 씁니다.
function buildComment(flows) {
  const md = `${Number(flows.basDd.slice(4, 6))}/${Number(flows.basDd.slice(6, 8))}`;
  const part = (mk, label) => {
    const t = mk?.totals;
    if (!t) return null;
    return `${label} 외국인 ${eok(t.foreign)}·기관 ${eok(t.inst)}`;
  };
  const head = [part(flows.markets.KOSPI, "코스피"), part(flows.markets.KOSDAQ, "코스닥")].filter(Boolean).join(", ");
  const k = flows.markets.KOSPI;
  const topF = k?.foreign?.buy?.[0];
  const topI = k?.inst?.buy?.[0];
  const sec = (k?.sectors || []).slice();
  const secTop = sec[0] && sec[0].sum > 0 ? sec[0] : null;
  const secBottom = sec.length && sec[sec.length - 1].sum < 0 ? sec[sec.length - 1] : null;
  const tails = [];
  if (topF || topI) {
    tails.push(topF && topI && topF.code === topI.code
      ? `코스피200 순매수 1위는 외국인·기관 모두 ${topF.name}`
      : `코스피200 순매수 1위는 ${[topF && `외국인 ${topF.name}`, topI && `기관 ${topI.name}`].filter(Boolean).join(", ")}`);
  }
  if (secTop || secBottom) {
    tails.push(`코스피 업종(외국인+기관)은 ${[secTop && `${secTop.name} 순매수`, secBottom && `${secBottom.name} 순매도`].filter(Boolean).join(", ")}가 가장 큼`);
  }
  if (!head) return "";
  return `<strong>수급(${md} 장)</strong> ${head}.${tails.length ? ` ${tails.join(". ")}.` : ""}`;
}

async function fetchFlows({ basDd } = {}) {
  const resolved = await resolveBasDd(basDd);
  if (!resolved.basDd) return { basDd: null, ...resolved };
  const [kospi, kosdaq] = await Promise.allSettled([
    fetchMarket("KOSPI", resolved.basDd, resolved.kospiTotals),
    fetchMarket("KOSDAQ", resolved.basDd),
  ]);
  const markets = {
    KOSPI: kospi.status === "fulfilled" ? kospi.value : null,
    KOSDAQ: kosdaq.status === "fulfilled" ? kosdaq.value : null,
  };
  const errors = [kospi, kosdaq].filter((r) => r.status === "rejected").map((r) => String(r.reason));
  const flows = {
    basDd: resolved.basDd,
    markets,
    errors,
    method: "종목 순위는 코스피200·코스닥150 구성종목만, 금액은 순매수 거래대금. 업종별 순매수는 그 시장 전체 종목을 KRX 업종 분류로 묶어 더한 값. 출처: KRX 정보데이터시스템.",
  };
  flows.comment = buildComment(flows);
  return flows;
}

module.exports = { fetchFlows, buildComment, candidateDates, eok, MARKETS };
