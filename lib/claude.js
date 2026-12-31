// lib/claude.js
// -----------------------------------------------------------------------------
// Claude Messages API 공통 호출. 예전엔 cron-briefing.js·kr-sector-reasons.js의 함수
// 8곳이 같은 fetch·헤더·오류 처리·텍스트 블록 찾기 코드를 각자 복붙해서 들고 있었습니다.
//
// model:
//   MODEL_MAIN  - 시황 요약·업종 이유·노션 시장 섹션처럼 문장 품질이 중요한 작업
//   MODEL_LIGHT - 후보 목록에서 고르기만 하는 단순 작업(뉴스 선별·공시 선별)
// MODEL_LIGHT 호출이 모델 쪽 문제(400/404)로 실패하면 MODEL_MAIN으로 한 번만 다시 시도해서,
// 모델 전환 때문에 그날 결과가 통째로 빠지는 일이 없게 합니다.
// -----------------------------------------------------------------------------
const { fetchWithTimeout } = require("./fetchWithTimeout");

const MODEL_MAIN = "claude-sonnet-5";
const MODEL_LIGHT = "claude-haiku-5-5";

// noThinking: 형식이 정해진 짧은 출력(JSON 목록·한 줄 이유)용. Sonnet 5는 thinking을 안 보내면
// 생각을 켠 채로 돌아서, 생각에 시간과 출력 한도를 먼저 쓰고 답이 늦거나 잘렸습니다
// (2026-12-31 아침: 종목 이슈 JSON 잘림, 해외 업종 이유 15초 초과). 이런 호출은 생각을 끕니다.
async function callClaude({ prompt, maxTokens, timeoutMs, label = "", model = MODEL_MAIN, noThinking = false }) {
  const body = {
    model,
    max_tokens: maxTokens,
    messages: [{ role: "user", content: prompt }],
  };
  if (noThinking && model === MODEL_MAIN) body.thinking = { type: "disabled" };
  // Haiku 5.5는 생각(thinking)이 기본으로 켜져 있어서, 단순 선별 작업에서도 출력 한도를
  // 생각에 먼저 써버려 답이 잘릴 수 있습니다. 고르기만 하는 작업이라 끄고 effort를 낮춥니다.
  if (model === MODEL_LIGHT) {
    body.thinking = { type: "disabled" };
    body.output_config = { effort: "low" };
  }

  const res = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  }, timeoutMs);

  const labelPart = label ? `${label}, ` : "";
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // 모델이 thinking 끄기를 안 받으면(400) 생각을 켠 기본 설정으로 한 번만 다시 시도합니다.
    if (body.thinking && body.thinking.type === "disabled" && model === MODEL_MAIN && res.status === 400) {
      console.warn(`Claude ${model} thinking 끄기 거부(${labelPart}400), 기본 설정으로 다시 시도합니다: ${text}`);
      return callClaude({ prompt, maxTokens, timeoutMs, label, model, noThinking: false });
    }
    if (model !== MODEL_MAIN && (res.status === 400 || res.status === 404)) {
      console.warn(`Claude ${model} 호출 실패(${labelPart}${res.status}), ${MODEL_MAIN}로 다시 시도합니다: ${text}`);
      return callClaude({ prompt, maxTokens, timeoutMs, label, model: MODEL_MAIN });
    }
    throw new Error(`Anthropic API 오류 (${labelPart}${res.status}): ${text}`);
  }

  const json = await res.json();
  const textBlock = (json.content || []).find((c) => c.type === "text");
  if (!textBlock) {
    const blockTypes = (json.content || []).map((c) => c.type).join(",");
    throw new Error(`Claude 응답${label ? `(${label})` : ""}에서 텍스트를 찾지 못했습니다. stop_reason: ${json.stop_reason} | content 블록 타입: ${blockTypes}`);
  }
  return { text: textBlock.text.trim(), stopReason: json.stop_reason };
}

// "```json ... ```"로 감싸서 답하는 경우까지 벗겨내고 JSON으로 읽습니다.
function stripJsonFence(text) {
  return text.trim().replace(/^```json\s*|^```\s*|```$/g, "");
}

// JSON 배열을 읽되, 출력이 중간에 잘렸으면(stop_reason max_tokens 등) 끝까지 닫힌 원소만
// 살려서 돌려줍니다. 하나도 못 살리면 원래 오류를 던집니다.
function parseJsonArrayLoose(text) {
  const cleaned = stripJsonFence(String(text || ""));
  try {
    const v = JSON.parse(cleaned);
    if (Array.isArray(v)) return v;
    throw new Error("JSON 배열이 아닙니다");
  } catch (err) {
    const start = cleaned.indexOf("[");
    if (start < 0) throw err;
    // 최상위 배열 안에서 깊이 1로 돌아오는 원소 끝 위치들을 찾습니다(문자열 안의 괄호는 무시).
    const ends = [];
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < cleaned.length; i++) {
      const c = cleaned[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') { inStr = false; if (depth === 1) ends.push(i + 1); }
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") { depth--; if (depth === 1) ends.push(i + 1); if (depth === 0) break; }
    }
    for (let k = ends.length - 1; k >= 0; k--) {
      try {
        const v = JSON.parse(cleaned.slice(start, ends[k]) + "]");
        if (Array.isArray(v) && v.length) return v;
      } catch { /* 더 앞에서 다시 */ }
    }
    throw err;
  }
}

// 짧은 JSON 배열 작업: 생각 끄고 부르고, 실패하면 남은 시간 안에서 한 번 더 부릅니다.
// budgetMs 안에서만 움직여서 크론 전체 시간 예산을 넘기지 않습니다.
async function callClaudeJsonArray({ prompt, maxTokens, budgetMs, label = "", model = MODEL_MAIN, minRetryMs = 8000 }) {
  const deadline = Date.now() + budgetMs;
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const left = deadline - Date.now();
    if (attempt > 1 && left < minRetryMs) break;
    try {
      // 1차는 예산의 60%만 써서, 멈춘 응답이어도 2차를 시도할 시간을 남깁니다.
      const timeoutMs = attempt === 1 ? Math.max(3000, Math.round(budgetMs * 0.6)) : Math.max(3000, left);
      const reply = await callClaude({ prompt, maxTokens, timeoutMs, label: attempt > 1 ? `${label} 재시도` : label, model, noThinking: true });
      const arr = parseJsonArrayLoose(reply.text);
      if (reply.stopReason === "max_tokens") console.warn(`Claude(${label}) 출력이 한도에서 잘려 닫힌 ${arr.length}개만 씁니다.`);
      return arr;
    } catch (err) {
      lastErr = err;
      console.warn(`Claude(${label}) ${attempt}차 실패:`, String(err).slice(0, 300));
    }
  }
  throw lastErr || new Error(`Claude(${label}) 시간 예산 부족`);
}

module.exports = { callClaude, callClaudeJsonArray, parseJsonArrayLoose, stripJsonFence, MODEL_MAIN, MODEL_LIGHT };
