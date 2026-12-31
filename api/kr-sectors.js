// api/kr-sectors.js
// -----------------------------------------------------------------------------
// Vercel 서버리스 함수 — KRX Open API로 KOSPI/KOSDAQ 업종지수 등락률 TOP5 · BOTTOM5 조회
//
// 배포 전 설정 (필수):
//   Vercel 프로젝트 > Settings > Environment Variables 에 추가
//     이름: KRX_AUTH_KEY
//     값:  KRX Open API에서 발급받은 인증키 (data.krx.co.kr, openapi.krx.co.kr)
//   ※ 인증키를 코드에 직접 넣지 마세요. 이 파일은 서버에서만 실행되므로
//     환경변수로 넣으면 클라이언트(브라우저)에는 절대 노출되지 않습니다.
//
// 배포 후 호출 방법:
//   GET https://<your-project>.vercel.app/api/kr-sectors            → KOSPI, 가장 최근 발표된 거래일
//   GET https://<your-project>.vercel.app/api/kr-sectors?market=KOSDAQ
//   GET https://<your-project>.vercel.app/api/kr-sectors?basDd=20260807  → 특정 날짜 강제 지정
//
// ※ 이번 버전에서 바뀐 점: KRX는 장 마감 후 데이터 처리에 시간이 걸려서, 당일
//   날짜로 조회하면 아직 데이터가 없을 수 있습니다. 데이터가 없으면 하루씩
//   뒤로 가며(주말 자동 스킵) 최대 7일 전까지 자동 재시도해서, 접속 시점과
//   무관하게 항상 "가장 최근 발표된" 실제 데이터를 반환합니다.
//
// 응답 예시:
//   {
//     "market": "KOSPI",
//     "basDd": "20260807",              ← 실제로 데이터를 찾은 날짜 (요청한 날짜와 다를 수 있음)
//     "requestedBasDd": "20260812",     ← 처음 요청했던 날짜
//     "top5":    [{ "name": "코스피 화학", "pct": 3.21, "close": 4820.11 }, ...],
//     "bottom5": [{ "name": "코스피 유통업", "pct": -2.15, "close": 512.4 }, ...],
//     "rawCount": 21,
//     "updatedAt": "2026-08-08T01:00:00.000Z"
//   }
//
// 대시보드 쪽에서는 이 JSON을 받아 DATA.kr.sectorsTop / DATA.kr.sectorsBottom 형태로
// 매핑하면 됩니다. 단, "reason"(왜 올랐는지 한 줄 설명)은 KRX API에 없는 정보라
// 여전히 사람(또는 Claude)이 채워야 합니다 — 숫자만 자동화되는 구조입니다.
// -----------------------------------------------------------------------------

const { fetchWithTimeout } = require("../lib/fetchWithTimeout");
const { isCompositeOrSizeIndex, fetchSectorHistory, buildRotation, weekdaysBack, basDdToDate, LOOKBACK_WEEKDAYS } = require("../lib/krxSectors");
const { isPreviewEnv, sampleSectorHistory } = require("../lib/previewFixture");
const { fetchFlows } = require("../lib/krxFlows");
const { getStockList, getQuickView, getQuickOverview } = require("../lib/quickView");

const ENDPOINTS = {
  KOSPI: "https://data-dbg.krx.co.kr/svc/apis/idx/kospi_dd_trd",
  KOSDAQ: "https://data-dbg.krx.co.kr/svc/apis/idx/kosdaq_dd_trd",
};

function toBasDd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${dd}`;
}

const KR_MARKET_CLOSE_HOUR = 15;
const KR_MARKET_CLOSE_MINUTE = 30; // 코스피·코스닥 정규장 마감 15:30 KST

// 업종 TOP5/BOTTOM5는 항상 "마감 기준"으로만 보여줍니다. 오늘 장이 아직 안 끝났으면
// (KRX가 그날 누적치를 장중에도 올려주는 경우가 있어) 오늘 날짜는 후보에서 아예 빼고
// 전 거래일부터 찾습니다. 오늘 장이 끝났으면(15:30 KST 이후) 오늘부터 시도합니다.
// 주말은 건너뜀. TODO: 한국 공휴일까지 완벽히 거르려면 공휴일 목록을 추가해 skip 조건에
// 넣어주세요. 공휴일은 목록에 없어도 어차피 그날 KRX 데이터가 비어있을 것이므로 자동으로
// 스킵됩니다.
function candidateDates(maxDays = 7) {
  const nowKST = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul" }));
  const marketClosedToday =
    nowKST.getHours() > KR_MARKET_CLOSE_HOUR ||
    (nowKST.getHours() === KR_MARKET_CLOSE_HOUR && nowKST.getMinutes() >= KR_MARKET_CLOSE_MINUTE);

  const d = nowKST;
  if (!marketClosedToday) d.setDate(d.getDate() - 1);

  const dates = [];
  while (dates.length < maxDays) {
    const day = d.getDay(); // 0=일 6=토
    if (day !== 0 && day !== 6) dates.push(toBasDd(d));
    d.setDate(d.getDate() - 1);
  }
  return dates;
}

async function fetchForDate(endpoint, basDd, authKey) {
  const krxRes = await fetchWithTimeout(`${endpoint}?basDd=${basDd}`, {
    headers: { AUTH_KEY: authKey },
  }, 8000);
  if (!krxRes.ok) {
    const text = await krxRes.text().catch(() => "");
    throw new Error(`KRX API 오류 (${krxRes.status}): ${text}`);
  }
  const data = await krxRes.json();
  return data.OutBlock_1 || [];
}

// 업종 로테이션 (?view=rotation[&market=KOSPI][&basDd=YYYYMMDD][&compareBasDd=YYYYMMDD]) — 계산 규칙은 lib/krxSectors.js 참고.
// basDd를 주면 그 장 기준(지난 기록 화면·주간 요약용), 없으면 마감된 가장 최근 장 기준입니다.
async function handleRotation(req, res) {
  const market = (req.query.market || "KOSPI").toUpperCase();
  if (!["KOSPI", "KOSDAQ"].includes(market)) {
    res.status(400).json({ error: "market은 KOSPI 또는 KOSDAQ 이어야 합니다." });
    return;
  }
  const basDd = req.query.basDd;
  if (basDd !== undefined && !/^\d{8}$/.test(basDd)) {
    res.status(400).json({ error: "basDd는 YYYYMMDD 형식이어야 합니다." });
    return;
  }
  // compareBasDd(YYYYMMDD): 주간 요약용. 그 날(휴장이면 그 전 거래일) 분류와 비교해 changed를 계산합니다.
  const compareBasDd = req.query.compareBasDd;
  if (compareBasDd !== undefined) {
    if (!/^\d{8}$/.test(compareBasDd) || !basDd || compareBasDd >= basDd) {
      res.status(400).json({ error: "compareBasDd는 basDd보다 앞선 YYYYMMDD 날짜여야 합니다." });
      return;
    }
    if ((basDdToDate(basDd) - basDdToDate(compareBasDd)) / 86400000 > 31) {
      res.status(400).json({ error: "compareBasDd는 basDd로부터 31일 이내여야 합니다." });
      return;
    }
  }
  // 비교일 기준으로도 1개월(20거래일) 계산이 되도록, 비교일까지의 평일만큼 더 거슬러 조회합니다.
  const extraWeekdays = compareBasDd ? weekdaysBack(40, basDd).filter((b) => b > compareBasDd).length : 0;
  const weekdays = LOOKBACK_WEEKDAYS + extraWeekdays;
  const AUTH_KEY = process.env.KRX_AUTH_KEY;
  try {
    let history, sample = false;
    if (AUTH_KEY) {
      history = await fetchSectorHistory({ market, anchorBasDd: basDd, weekdays, authKey: AUTH_KEY });
    } else if (isPreviewEnv() && market === "KOSPI") {
      history = sampleSectorHistory(basDd, weekdays);
      sample = true;
    } else {
      res.status(500).json({ error: "KRX_AUTH_KEY 환경변수가 설정되지 않았습니다." });
      return;
    }
    const rotation = buildRotation(history.days, market, { compareBasDd });
    if (!rotation) {
      res.status(404).json({ error: "업종 데이터를 찾지 못했습니다.", tried: history.tried, errors: history.errors });
      return;
    }
    // 하루치 데이터가 일부 빠진 채로(일시 오류) 오래 캐시되지 않게, 1개월 계산에 필요한 21거래일이 안 되면 짧게만 캐시합니다.
    const complete = history.days.length >= 22 && !history.errors && (!compareBasDd || rotation.compareComplete);
    const cache = !complete ? "s-maxage=300" : basDd ? "s-maxage=86400" : "s-maxage=3600, stale-while-revalidate=600";
    res.setHeader("Cache-Control", cache);
    res.status(200).json({ ...rotation, sample, fetchErrors: history.errors, updatedAt: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}


// 국내 외국인·기관 수급 (?view=flows[&basDd=YYYYMMDD]) — 규칙·출처는 lib/krxFlows.js 참고.
// basDd를 주면 그 장 기준(지난 기록 화면용), 없으면 자료가 나온 가장 최근 장(18:00 KST 전에는 전 거래일부터) 기준입니다.
async function handleFlows(req, res) {
  const basDd = req.query.basDd;
  if (basDd !== undefined && !/^\d{8}$/.test(basDd)) {
    res.status(400).json({ error: "basDd는 YYYYMMDD 형식이어야 합니다." });
    return;
  }
  try {
    const flows = await fetchFlows({ basDd });
    if (!flows.basDd) {
      res.setHeader("Cache-Control", "s-maxage=300");
      res.status(404).json({ error: basDd ? `${basDd} 수급 자료가 없습니다(휴장일이거나 아직 미발표).` : "최근 7거래일 안에서 수급 자료를 찾지 못했습니다.", tried: flows.tried });
      return;
    }
    const complete = flows.markets.KOSPI && flows.markets.KOSDAQ && !flows.errors.length;
    // 지난 장 자료는 바뀌지 않아 길게, 최근 장은 30분, 일부가 빠졌으면 5분만 캐시합니다.
    const cache = !complete ? "s-maxage=300" : basDd ? "s-maxage=86400" : "s-maxage=1800, stale-while-revalidate=600";
    res.setHeader("Cache-Control", cache);
    res.status(200).json({ ...flows, updatedAt: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}

// 종목 퀵뷰 (?view=quick-list → 검색창용 전 종목 목록, ?view=quick&code=XXXXXX → 종목 한 장,
// ?view=quick-ovw&code=XXXXXX → 기업개요만) — lib/quickView.js 참고.
async function handleQuick(req, res) {
  try {
    if (req.query.view === "quick-list") {
      const list = await getStockList();
      res.setHeader("Cache-Control", "s-maxage=21600, stale-while-revalidate=86400");
      res.status(200).json(list);
      return;
    }
    const code = String(req.query.code || "").trim().toUpperCase();
    if (!/^[0-9A-Z]{6}$/.test(code)) {
      res.status(400).json({ error: "code는 6자리 종목코드여야 합니다." });
      return;
    }
    if (req.query.view === "quick-ovw") {
      const o = await getQuickOverview(code);
      // 요약이 된 건 하루, 원문으로 대신했거나 못 받았으면 10분만(다시 시도하게)
      res.setHeader("Cache-Control", o.overview && o.overview.summarized ? "s-maxage=86400, stale-while-revalidate=86400" : "s-maxage=600");
      res.status(200).json(o);
      return;
    }
    const data = await getQuickView(code);
    // 장중 값이 섞이므로 5분만 캐시합니다. 일부가 빠졌으면 1분.
    res.setHeader("Cache-Control", data.errors.length ? "s-maxage=60" : "s-maxage=300, stale-while-revalidate=300");
    res.status(200).json(data);
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.status(err.status || 500).json({ error: err.message || String(err) });
  }
}

module.exports = async function handler(req, res) {
  if (req.query.view === "rotation") return handleRotation(req, res);
  if (req.query.view === "flows") return handleFlows(req, res);
  if (req.query.view === "quick" || req.query.view === "quick-list" || req.query.view === "quick-ovw") return handleQuick(req, res);

  const AUTH_KEY = process.env.KRX_AUTH_KEY;
  if (!AUTH_KEY) {
    res.status(500).json({ error: "KRX_AUTH_KEY 환경변수가 설정되지 않았습니다." });
    return;
  }

  const market = (req.query.market || "KOSPI").toUpperCase();
  const endpoint = ENDPOINTS[market];
  if (!endpoint) {
    res.status(400).json({ error: "market은 KOSPI 또는 KOSDAQ 이어야 합니다." });
    return;
  }

  // 날짜를 직접 지정한 경우 재시도 없이 그 날짜만 조회 (디버깅/특정일 조회용).
  const forcedBasDd = req.query.basDd;
  const attempts = forcedBasDd ? [forcedBasDd] : candidateDates(7);
  const requestedBasDd = forcedBasDd || attempts[0];

  try {
    let rows = [];
    let usedBasDd = null;

    // 이전엔 후보 날짜(최대 7개)를 하나씩 순서대로 await하는 직렬 루프였고 각 호출에
    // 타임아웃도 없었습니다 — KRX 응답이 하나라도 멈추면 그 뒤 날짜는 아예 시도조차
    // 못 하고 무한 대기, 이 엔드포인트는 대시보드가 열릴 때마다 직접 호출하므로
    // cron보다도 체감 영향이 큽니다. cron-briefing.js의 fetchKrSectors()와 동일하게
    // 7개 날짜를 동시에 조회하고, 원래 순서(가장 최근 날짜 우선) 중 데이터가 있는
    // 첫 결과를 채택합니다.
    const settled = await Promise.allSettled(attempts.map((basDd) => fetchForDate(endpoint, basDd, AUTH_KEY)));
    for (let i = 0; i < attempts.length; i++) {
      const result = settled[i];
      if (result.status === "fulfilled" && result.value.length > 0) {
        rows = result.value;
        usedBasDd = attempts[i];
        break;
      }
    }

    if (!usedBasDd) {
      res.status(404).json({
        error: `최근 ${attempts.length}일 이내 발표된 데이터를 찾지 못했습니다.`,
        triedDates: attempts,
      });
      return;
    }

    const compositeRow = rows.find((r) => r.IDX_NM && r.IDX_NM.trim() === (market === "KOSPI" ? "코스피" : "코스닥"));
    const composite = compositeRow
      ? {
          name: compositeRow.IDX_NM.trim(),
          close: Number(compositeRow.CLSPRC_IDX),
          pct: Number(compositeRow.FLUC_RT),
          change: Number(compositeRow.CMPPREVDD_IDX),
        }
      : null;

    // 대시보드는 코스피 업종만 시황(TOP5/BOTTOM5)에 쓰고, 코스닥은 지수 카드 폴백용
    // composite 값만 필요해서 ?compositeOnly=1로 부르면 업종 순위 계산을 건너뜁니다.
    const compositeOnly = req.query.compositeOnly === "1";
    let sectors = [], top5 = [], bottom5 = [];
    if (!compositeOnly) {
      sectors = rows
        .filter((r) => r.IDX_NM && !isCompositeOrSizeIndex(r.IDX_NM))
        .map((r) => ({
          name: r.IDX_NM.trim(),
          pct: Number(r.FLUC_RT),
          close: Number(r.CLSPRC_IDX),
        }))
        .filter((r) => !Number.isNaN(r.pct));

      sectors.sort((a, b) => b.pct - a.pct);

      top5 = sectors.slice(0, 5);
      bottom5 = sectors.slice(-5).reverse();
    }

    // 1시간 캐시 — 하루 여러 번 눌러도 KRX 호출 횟수(일 10,000회 제한)를 아낍니다.
    res.setHeader("Cache-Control", "s-maxage=3600, stale-while-revalidate=600");
    res.status(200).json({
      market,
      basDd: usedBasDd,
      requestedBasDd,
      composite,
      top5,
      bottom5,
      rawCount: sectors.length,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}
