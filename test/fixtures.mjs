// fixtures.mjs — made-up Volcano Gateway data shaped like the live API, for the tests.
// No real keys, consumer ids or usage figures.

export const KEY = "11111111-2222-3333-4444-555555555555"
export const OTHER_KEY = "99999999-8888-7777-6666-555555555555"
export const CONSUMER = "api-key-test0001"

export const CATALOG_ROWS = [
  {
    id: "deepseek-v4-flash",
    object: "model",
    created: 1700000000,
    owned_by: "APIG_Volcengine",
    credit: 0.33,
    credit_history: [
      { from: "2026-08-01", credit: 0.28 },
      { from: "2026-09-14", credit: 0.33 },
    ],
    name: "DeepSeek V4 Flash",
    context_window: 1048576,
    max_output_tokens: 393216,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
    supported_protocols: ["chat", "response", "anthropic"],
    max_tokens: 393216,
  },
  {
    id: "volcengine/deepseek-v4.1-flash",
    object: "model",
    created: 1700000000,
    owned_by: "APIG_Volcengine",
    credit: 0.08,
    credit_history: [
      { from: "2026-10-19", credit: 0.2 },
      { from: "2026-11-03", credit: 0.15 },
      { from: "2026-12-15", credit: 0.08 },
    ],
    name: "DeepSeek V4.1 Flash (Volcengine 1214)",
    context_window: 1048576,
    max_output_tokens: 393216,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    effort: { supported_levels: ["low", "high", "max"], default_level: "high" },
    supported_protocols: ["chat", "response", "anthropic"],
    max_tokens: 393216,
  },
  {
    id: "MiniMax-M3",
    object: "model",
    created: 1700000000,
    owned_by: "APIG_Volcengine",
    credit: 1.47,
    credit_history: [{ from: "2026-09-01", credit: 1.47 }],
    name: "MiniMax-M3",
    context_window: 1000000,
    max_output_tokens: 524288,
    input_modalities: ["text", "image"],
    output_modalities: ["text"],
    supported_protocols: ["chat", "anthropic"],
    max_tokens: 524288,
  },
  {
    id: "qwen3.7-max",
    object: "model",
    created: 1700000000,
    owned_by: "APIG_Volcengine",
    credit: 2.64,
    name: "Qwen3.7-Max",
    context_window: 1000000,
    max_output_tokens: 131072,
    input_modalities: ["text"],
    output_modalities: ["text"],
    supported_protocols: ["chat", "response", "anthropic"],
    max_tokens: 131072,
  },
]

// cache_hit_rate = cached_tokens / req_tokens = 3,360,000 / 4,200,000 = 0.8;
// total_tokens = req_tokens + rsp_tokens = 4,500,000.
export const SUMMARY_TODAY = {
  object: "usage_summary",
  date: "2026-12-17",
  timezone: "Asia/Shanghai",
  consumer: CONSUMER,
  data: {
    req_tokens: 4200000,
    rsp_tokens: 300000,
    total_tokens: 4500000,
    cached_tokens: 3360000,
    cache_hit_rate: 0.8,
    request_count: 1234,
  },
  compare: { window: "yesterday", req_tokens: 1000000, rsp_tokens: 100000, cached_tokens: 800000, request_count: 400 },
  as_of: 1797482745,
  data_freshness_sec: 300,
}

// Rows sum to today's summary: total 4,500,000, requests 1,234, cached 3,360,000,
// req_tokens 4,200,000, credit 7.
export const BY_MODEL_TODAY = {
  object: "list",
  window: "today",
  data: [
    {
      model: "deepseek-v4.1-flash",
      req_tokens: 4000000,
      rsp_tokens: 280000,
      cached_tokens: 3300000,
      total_tokens: 4280000,
      request_count: 1100,
      share: 0.9511,
      daily: [{ date: "2026-12-17", total_tokens: 4280000, credit: 6.5 }],
      credit: 6.5,
      credit_breakdown: { input: 1.5, cached: 1.8, output: 3.2 },
    },
    {
      model: "hy4-flash",
      req_tokens: 200000,
      rsp_tokens: 20000,
      cached_tokens: 60000,
      total_tokens: 220000,
      request_count: 134,
      share: 0.0489,
      daily: [{ date: "2026-12-17", total_tokens: 220000, credit: 0.5 }],
      credit: 0.5,
      credit_breakdown: { input: 0.1, cached: 0.1, output: 0.3 },
    },
  ],
}

// Credits: 6.5 + 12.25 + 6.25 = 25.
export const BY_MODEL_WEEK = {
  object: "list",
  window: "week",
  data: [
    { model: "deepseek-v4.1-flash", total_tokens: 9000000, request_count: 2500, credit: 6.5 },
    { model: "hy4-flash", total_tokens: 2000000, request_count: 500, credit: 12.25 },
    { model: "glm-5.3-flash", total_tokens: 500000, request_count: 100, credit: 6.25 },
  ],
}

// Credits: 40.5 + 30.25 + 25.25 + 14 + 10 = 120.
export const BY_MODEL_MONTH = {
  object: "list",
  window: "month",
  data: [
    { model: "hy4-flash", total_tokens: 35600000, request_count: 9029, credit: 40.5 },
    { model: "deepseek-v4.1-flash", total_tokens: 11900000, request_count: 5312, credit: 30.25 },
    { model: "glm-5.3-flash", total_tokens: 1950000, request_count: 1703, credit: 25.25 },
    { model: "glm-5.4", total_tokens: 702000, request_count: 236, credit: 14.0 },
    { model: "MiniMax-M4", total_tokens: 555000, request_count: 360, credit: 10.0 },
  ],
}

export const CREDIT_TODAY = 6.5 + 0.5
export const CREDIT_WEEK = 6.5 + 12.25 + 6.25
export const CREDIT_MONTH = 40.5 + 30.25 + 25.25 + 14.0 + 10.0

const NOT_FOUND = { status: 404, json: { error: { message: "not found", type: "invalid_request_error", code: "not_found" } } }

/**
 * gatewayRoutes: a handler for startGateway() that answers like the Volcano Gateway
 * for `key`. Like the real gateway, GET /v1/models echoes the `consumer`
 * id of the key.
 */
export function gatewayRoutes({ key = KEY } = {}) {
  const usage = { today: BY_MODEL_TODAY, week: BY_MODEL_WEEK, month: BY_MODEL_MONTH }
  return (call) => {
    if (call.headers.authorization !== `Bearer ${key}`) {
      return { status: 401, text: "Consumer authentication failed." }
    }
    if (call.path === "/v1/models") {
      return { json: { object: "list", consumer: CONSUMER, data: CATALOG_ROWS } }
    }
    if (call.path === "/v1/usage/summary") return { json: SUMMARY_TODAY }
    if (call.path === "/v1/usage/by-model") {
      const w = call.query.window
      return { json: Object.hasOwn(usage, w) ? usage[w] : { object: "list", window: w, data: [] } }
    }
    return NOT_FOUND
  }
}
