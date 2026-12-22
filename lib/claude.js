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

async function callClaude({ prompt, maxTokens, timeoutMs, label = "", model = MODEL_MAIN }) {
  const body = {
    model,
    max_tokens: maxTokens,
    messages: [{ role: "user", content: prompt }],
  };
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

module.exports = { callClaude, stripJsonFence, MODEL_MAIN, MODEL_LIGHT };
