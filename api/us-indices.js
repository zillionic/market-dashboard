// api/us-indices.js
// -----------------------------------------------------------------------------
// Vercel 서버리스 함수 — Yahoo Finance 비공식 차트 API로 S&P500/Nasdaq/Dow 조회
// 완전 무료, 키(인증) 불필요.
//
// ⚠️ 이전 버전은 Yahoo가 주는 meta.marketState 필드로 장중/마감을 판단했는데,
// 이 지수 심볼들(^GSPC 등)에는 그 필드가 거의 항상 null로 와서 실제로 장이
// 열려있어도 "마감"으로 잘못 표시되는 버그가 있었습니다. 그래서 이번 버전은
// Yahoo 값을 믿지 않고, 뉴욕 시간을 직접 계산해서 정규장 여부를 판단합니다.
// (미국 공휴일은 lib/marketHolidays.js의 US 목록으로 판정합니다.)
//
// 호출: GET https://<your-project>.vercel.app/api/us-indices
//
// marketState 값: PRE(프리마켓) / REGULAR(정규장) / POST(애프터마켓) / CLOSED(마감·주말)
// -----------------------------------------------------------------------------

const { fetchWithTimeout } = require("../lib/fetchWithTimeout");

const SYMBOLS = {
  sp500: "^GSPC",
  nasdaq: "^IXIC",
  dow: "^DJI",
};

// 휴장일은 lib/marketHolidays.js 한 곳에서 관리합니다.
const { US_HOLIDAYS } = require("../lib/marketHolidays");

function getMarketState() {
  const nyParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(new Date());

  const get = (type) => nyParts.find((p) => p.type === type)?.value;
  const weekday = get("weekday"); // "Mon".."Sun"
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  const minutesNow = hour * 60 + minute;

  const nyDateStr = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }); // YYYY-MM-DD

  const isWeekend = weekday === "Sat" || weekday === "Sun";
  const isHoliday = US_HOLIDAYS.includes(nyDateStr);

  if (isWeekend || isHoliday) return "CLOSED";

  const PRE_START = 4 * 60;        // 04:00
  const REGULAR_START = 9 * 60 + 30; // 09:30
  const REGULAR_END = 16 * 60;      // 16:00
  const POST_END = 20 * 60;         // 20:00

  if (minutesNow >= REGULAR_START && minutesNow < REGULAR_END) return "REGULAR";
  if (minutesNow >= PRE_START && minutesNow < REGULAR_START) return "PRE";
  if (minutesNow >= REGULAR_END && minutesNow < POST_END) return "POST";
  return "CLOSED";
}

async function fetchOne(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      // Yahoo가 브라우저처럼 보이지 않는 요청을 막는 경우가 있어 User-Agent를 지정합니다.
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    },
  }, 8000);
  if (!res.ok) throw new Error(`Yahoo Finance 응답 실패 (${res.status}) for ${symbol}`);

  const json = await res.json();
  const meta = json?.chart?.result?.[0]?.meta;
  if (!meta) throw new Error(`Yahoo Finance 데이터 없음: ${symbol}`);

  const close = meta.regularMarketPrice;         // 장중이면 실시간가, 마감이면 종가
  const prevClose = meta.chartPreviousClose ?? meta.previousClose;
  if (!Number.isFinite(close) || !Number.isFinite(prevClose)) {
    throw new Error(`Yahoo Finance 필드 누락: ${symbol}`);
  }

  const change = close - prevClose;
  const pct = (change / prevClose) * 100;

  return {
    symbol,
    close: Number(close.toFixed(2)),
    change: Number(change.toFixed(2)),
    pct: Number(pct.toFixed(2)),
    regularMarketTime: meta.regularMarketTime || null, // unix seconds, 마감 날짜 계산용
  };
}

module.exports = async function handler(req, res) {
  // [임시 측정용] 함수 실행 시간 — region-probe 브랜치 전용, main에 넣지 않음
  { const t0 = Date.now(); const oj = res.json.bind(res); res.json = (b) => { res.setHeader("x-fn-ms", String(Date.now() - t0)); return oj(b); }; }

  try {
    const [sp500, nasdaq, dow] = await Promise.all([
      fetchOne(SYMBOLS.sp500),
      fetchOne(SYMBOLS.nasdaq),
      fetchOne(SYMBOLS.dow),
    ]);

    const marketState = getMarketState(); // 뉴욕 시간 기준 직접 계산 (Yahoo 필드 사용 안 함)
    const isOpen = marketState === "REGULAR";

    // 마감 상태일 때 "며칠자 마감인지" 보여주기 위한 날짜 (뉴욕 달력 기준).
    const asOfDate = sp500.regularMarketTime
      ? new Date(sp500.regularMarketTime * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" })
      : null;

    // 캐시 없이 매번 새로 가져옵니다.
    // 장중 1분 갱신 화면이라 20초만 CDN에 둡니다(여러 기기·탭이 열려 있어도 Yahoo 호출은 20초에 한 번).
    res.setHeader("Cache-Control", "s-maxage=20, stale-while-revalidate=20");

    res.status(200).json({
      marketState,
      isOpen,
      asOfDate, // "YYYY-MM-DD"
      sp500,
      nasdaq,
      dow,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}
