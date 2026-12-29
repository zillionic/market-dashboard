// api/briefing.js
// -----------------------------------------------------------------------------
// 대시보드가 페이지 로드 시 호출하는 "읽기 전용" 엔드포인트입니다.
// cron-briefing.js가 매일 아침 저장해둔 요약을 Upstash에서 그대로 읽어오기만 해서,
// 여기엔 Claude API 호출이 없습니다 (몇 번을 새로고침해도 비용 0원).
//
// 호출: GET https://<your-project>.vercel.app/api/briefing
//
// 날짜별 아카이브(지난 시황 다시 보기)도 함수 개수 제한(Hobby 12개) 때문에 여기서 같이 읽습니다:
//   GET /api/briefing?archive=list         → { entries: [{ date, krDate, usDate, krComplete }, ...] } (최신순)
//   GET /api/briefing?date=YYYY-MM-DD      → 그날 기록 하나 (저장 구조는 lib/archive.js 참고)
// 주간 요약 탭(MP회의 준비용)도 같은 이유로 여기서 만듭니다:
//   GET /api/briefing?weekly=1[&week=YYYY-MM-DD] → 그 날짜가 속한 주(월~일) 요약 (lib/weekly.js 참고)
// -----------------------------------------------------------------------------

const { readIndex, readDay, DATE_RE } = require("../lib/archive");
const { buildWeekly } = require("../lib/weekly");

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

module.exports = async function handler(req, res) {
  if (req.query.weekly !== undefined) {
    const week = req.query.week;
    if (week !== undefined && !DATE_RE.test(week)) {
      res.status(400).json({ error: "week는 YYYY-MM-DD 형식이어야 합니다." });
      return;
    }
    try {
      const data = await buildWeekly({ week });
      // 지난 주는 거의 바뀌지 않아 길게, 이번 주는 30분만 캐시합니다.
      res.setHeader("Cache-Control", data.isCurrentWeek ? "public, s-maxage=1800, stale-while-revalidate=600" : "public, s-maxage=21600");
      res.status(200).json(data);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  if (req.query.archive === "list") {
    try {
      const entries = await readIndex();
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ entries });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  if (req.query.date !== undefined) {
    if (!DATE_RE.test(req.query.date)) {
      res.status(400).json({ error: "date는 YYYY-MM-DD 형식이어야 합니다." });
      return;
    }
    try {
      const entry = await readDay(req.query.date);
      if (!entry) {
        res.status(404).json({ error: `${req.query.date} 기록이 없습니다.` });
        return;
      }
      // 지난 기록은 다음 날 국내 업종이 한 번 채워지는 것 말고는 바뀌지 않아서 잠깐 캐시해도 됩니다.
      res.setHeader("Cache-Control", entry.krComplete ? "public, s-maxage=3600" : "no-store");
      res.status(200).json(entry);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
    return;
  }

  try {
    const r = await fetch(`${UPSTASH_URL}/get/briefing:latest`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
    });
    if (!r.ok) throw new Error(`Upstash 조회 실패: ${r.status}`);

    const json = await r.json();
    if (!json.result) {
      res.status(404).json({ error: "아직 생성된 시황 요약이 없습니다. cron-briefing이 한 번은 실행돼야 합니다." });
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(JSON.parse(json.result));
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
}
