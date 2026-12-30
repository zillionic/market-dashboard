// api/history.js
// -----------------------------------------------------------------------------
// 대시보드 추이 차트가 페이지 로드 시 호출하는 "읽기 전용" 엔드포인트입니다.
// cron-briefing.js가 매일 Upstash에 쌓아둔 지수별 종가 히스토리를 그대로 읽어오기만
// 해서, 여기엔 Claude API 호출이 없습니다 (몇 번을 새로고침해도 비용 0원).
//
// 호출: GET https://<your-project>.vercel.app/api/history
// 응답 예시:
//   {
//     "KOSPI": [{ "date": "08.07", "close": 6258.77 }, ...],
//     "KOSDAQ": [...],
//     "S&P 500": [...],
//     "NASDAQ": [...],
//     "DOW": [...]
//   }
// -----------------------------------------------------------------------------


const { redisGet } = require("../lib/upstash");

// Redis 키(공백 없음) → 대시보드가 쓰는 표시 이름 매핑
const KEYS = {
  KOSPI: "KOSPI",
  KOSDAQ: "KOSDAQ",
  USDKRW: "USD/KRW",
  SP500: "S&P 500",
  NASDAQ: "NASDAQ",
  DOW: "DOW",
};

module.exports = async function handler(req, res) {
  try {
    const entries = await Promise.all(
      Object.entries(KEYS).map(async ([redisKey, label]) => [label, (await redisGet(`history:${redisKey}`)) || []])
    );
    // 크론이 하루 한 번 쌓는 종가라 5분 CDN 캐시로 충분합니다.
    res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
    res.status(200).json(Object.fromEntries(entries));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}
