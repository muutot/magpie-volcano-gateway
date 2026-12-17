// core.mjs — Volcano Gateway (火山网关) helpers shared by the plugin entry and its tests.
//
// Everything here uses web-standard APIs only (fetch, AbortController, Date, JSON), so
// the same code runs inside magpie's Bun plugin host and under Node's test runner.
// Provider id: volcano-gateway; model references are written volcano-gateway/<model>.

export const PROVIDER = "volcano-gateway"
export const PROVIDER_NAME = "火山网关"
export const NPM = "@ai-sdk/openai-compatible"
export const DEFAULT_ROOT = "https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com"
// The fallback used when a catalog row has no context window.
export const DEFAULT_CONTEXT = 131072
const TIMEOUT_MS = 15_000
const PLAN = "按量计费"

// The gateway's usage windows are Asia/Shanghai (UTC+8, no DST) calendar windows:
// today starts at 00:00 UTC+8, the week on Monday 00:00 UTC+8, the month on the 1st 00:00 UTC+8.
export const TZ_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_SECS = 86400

// Window names are magpie's own i18n keys ("Today", "This week", "This month" → 今天 / 本周 / 本月),
// and "credits" is the unit magpie translates to 积分.
export const WINDOWS = [
  { key: "today", name: "Today", limitKey: "daily" },
  { key: "week", name: "This week", limitKey: "weekly" },
  { key: "month", name: "This month", limitKey: "monthly" },
]

// The switch's key must match the host's OPTION_KEY: /^[a-z0-9_-]{1,40}$/ (lowercase only;
// a camelCase key such as "tokenRow" is silently dropped by optionsOf()).
export const TOKEN_ROW_OPTION = "token-row"
// The switch magpie's provider editor shows under "Plugin options" (auth.options).
export const AUTH_OPTIONS = [
  {
    key: TOKEN_ROW_OPTION,
    label: "Show today's tokens",
    labels: { zh: "显示今日 Token 用量", "zh-TW": "顯示今日 Token 用量" },
    description: "Adds a Tokens row (today's tokens, requests and cache hit rate) under the Credit windows.",
    descriptions: {
      zh: "在 Credit 窗口下增加一行：今日 Token 数、请求数与缓存命中率。",
      "zh-TW": "在 Credit 視窗下增加一行：今日 Token 數、請求數與快取命中率。",
    },
    default: true,
  },
]

// Marks a models hook result as "keep the list magpie already had" (host.js: provider.models).
export const FALLBACK = Symbol.for("magpie.fellBack")
export const FALLBACK_WHY = Symbol.for("magpie.fellBackWhy")

export const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
export const str = (v) => (typeof v === "string" ? v.trim() : "")

/** A finite number from a number or numeric string; undefined for anything else (null, "", NaN…). */
export function finite(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

/** A positive whole number (context/output limits), else 0. */
function toInt(v) {
  const n = finite(v)
  return n !== undefined && n > 0 ? Math.floor(n) : 0
}

/** A positive limit; 0 and anything unusable mean "no limit". */
function toLimit(v) {
  const n = finite(v)
  return n !== undefined && n > 0 ? n : 0
}

// ---- URLs ---------------------------------------------------------------------

/**
 * gatewayRoot normalises a gateway address to its root: it trims, drops trailing
 * slashes and a trailing API version such as "/v1", so both the root and the
 * OpenAI-compatible base the gateway documents are accepted. Empty means the
 * live gateway.
 */
export function gatewayRoot(value) {
  let s = str(value)
  if (!s) s = DEFAULT_ROOT
  s = s.replace(/\/+$/, "").replace(/\/v\d+(?:\.\d+)?$/i, "")
  return s || DEFAULT_ROOT
}

/** apiBase is the OpenAI-compatible base: root + "/v1". */
export function apiBase(value) {
  return gatewayRoot(value) + "/v1"
}

/**
 * baseFor picks where a hook talks to the gateway. The config hook has already
 * folded options.baseUrl and the user's provider config into provider.api, so it
 * is the first choice; options.baseUrl then covers a provider info without one.
 */
export function baseFor(provider, options) {
  const fromProvider = str(provider?.api)
  if (fromProvider) return apiBase(fromProvider)
  return apiBase(options?.baseUrl)
}

// ---- keys and limits ----------------------------------------------------------

/** keyOf reads the API key out of an auth entry ({ type: "api", key }). */
export function keyOf(auth) {
  return str(auth?.key)
}

/**
 * limitFor is the Credit limit of one window for one account. A per-account entry
 * in options.limits (keyed by the gateway's consumer id, the "consumer" field of
 * /v1/usage/summary, e.g. "api-key-…") wins over the provider-wide dailyCreditLimit / weeklyCreditLimit /
 * monthlyCreditLimit options. 0, negative or missing means no limit.
 */
export function limitFor(options, consumer, window) {
  const spec = WINDOWS.find((w) => w.key === window)
  if (!spec) return 0
  const table = isObj(options?.limits) ? options.limits : null
  const own = table && consumer ? table[consumer] : null
  if (isObj(own)) {
    const v = toLimit(own[spec.limitKey])
    if (v > 0) return v
  }
  return toLimit(options?.[spec.limitKey + "CreditLimit"])
}

// ---- time ---------------------------------------------------------------------

/**
 * windowResetMs is when the gateway's window rolls over, in epoch milliseconds:
 * midnight UTC+8 for "today", Monday 00:00 UTC+8 for "week", the 1st 00:00 UTC+8
 * for "month".
 */
export function windowResetMs(window, now = Date.now()) {
  const local = new Date(now + TZ_OFFSET_MS)
  const y = local.getUTCFullYear()
  const m = local.getUTCMonth()
  const d = local.getUTCDate()
  if (window === "week") {
    const wd = local.getUTCDay() // 0 = Sunday
    const sinceMonday = (wd + 6) % 7
    return Date.UTC(y, m, d - sinceMonday + 7) - TZ_OFFSET_MS
  }
  if (window === "month") return Date.UTC(y, m + 1, 1) - TZ_OFFSET_MS
  return Date.UTC(y, m, d + 1) - TZ_OFFSET_MS
}

/** windowSpanSecs is how long the current window of this kind runs, in seconds. */
export function windowSpanSecs(window, now = Date.now()) {
  if (window === "week") return 7 * DAY_SECS
  if (window === "month") {
    const local = new Date(now + TZ_OFFSET_MS)
    // Day 0 of the next month is the last day of this one.
    return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0)).getUTCDate() * DAY_SECS
  }
  return DAY_SECS
}

// ---- formatting ---------------------------------------------------------------

const trimZero = (s) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s)

/**
 * fmtCredit writes a Credit figure as magpie's count fields do: at most two
 * decimals. A rounded mantissa that reaches 1000 is carried into the next unit
 * (999,999.999 → "1M"), never left as "1000M".
 */
export function fmtCredit(n) {
  const v = finite(n)
  if (v === undefined) return "—"
  const abs = Math.abs(v)
  if (abs >= 1e9) return trimZero((v / 1e9).toFixed(2)) + "B"
  if (abs >= 1e6) {
    const m = trimZero((v / 1e6).toFixed(2))
    return Math.abs(Number(m)) >= 1000 ? trimZero((v / 1e9).toFixed(2)) + "B" : m + "M"
  }
  const plain = trimZero(v.toFixed(2))
  return Math.abs(Number(plain)) >= 1e6 ? trimZero((v / 1e6).toFixed(2)) + "M" : plain
}

/** fmtTokens is a compact token count: 850, 12.3K, 4.5M, 1.23B (rounded up a unit at the boundary). */
export function fmtTokens(n) {
  const v = finite(n)
  if (v === undefined || v < 0) return "—"
  if (v >= 1e9) return trimZero((v / 1e9).toFixed(2)) + "B"
  if (v >= 1e6) {
    const m = trimZero((v / 1e6).toFixed(1))
    return Number(m) >= 1000 ? trimZero((v / 1e9).toFixed(2)) + "B" : m + "M"
  }
  if (v >= 1e3) {
    const k = trimZero((v / 1e3).toFixed(1))
    return Number(k) >= 1000 ? trimZero((v / 1e6).toFixed(1)) + "M" : k + "K"
  }
  const whole = Math.round(v)
  return whole >= 1000 ? trimZero((v / 1e3).toFixed(1)) + "K" : String(whole)
}

/** fmtCount is a whole count with thousands separators: 1,234. */
export function fmtCount(n) {
  const v = finite(n)
  if (v === undefined) return "—"
  return String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/** fmtPct writes a 0–1 rate as a percentage: 0.8 → "80%". */
export function fmtPct(rate) {
  const v = finite(rate)
  if (v === undefined) return ""
  const pct = Math.max(0, Math.min(100, v * 100))
  return trimZero(pct.toFixed(1)) + "%"
}

// ---- model catalog ------------------------------------------------------------

/** effortLevels lists the reasoning levels the gateway says a model takes, in its order. */
export function effortLevels(row) {
  const raw = Array.isArray(row?.effort?.supported_levels) ? row.effort.supported_levels : []
  const out = []
  for (const v of raw) {
    const s = str(v)
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/** creditOfRow is a model's Credit multiplier (credit per million tokens), when the row has one. */
export function creditOfRow(row) {
  const c = finite(row?.credit)
  return c !== undefined && c > 0 ? c : undefined
}

/**
 * creditWasOfRow is the rate before a discount that is running now: when the
 * current Credit is lower than the one before it in the row's credit_history,
 * that earlier figure is what magpie shows struck through beside the rate.
 */
export function creditWasOfRow(row) {
  const current = creditOfRow(row)
  if (current === undefined) return undefined
  const hist = Array.isArray(row?.credit_history) ? row.credit_history : []
  const items = hist
    .map((h) => ({ from: str(h?.from), credit: finite(h?.credit) }))
    .filter((h) => h.credit !== undefined && h.credit > 0)
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
  if (!items.length) return undefined
  const newest = items[items.length - 1].credit
  // The history may lag behind a price the catalog already shows: compare with
  // the newest figure it does hold.
  if (newest !== current) return newest > current ? newest : undefined
  const prev = items.length > 1 ? items[items.length - 2].credit : undefined
  return prev !== undefined && prev > current ? prev : undefined
}

function stringList(v, fallback) {
  const list = Array.isArray(v) ? v.map((x) => str(x)).filter(Boolean) : []
  const out = []
  for (const s of list) if (!out.includes(s)) out.push(s)
  return out.length ? out : fallback.slice()
}

// The modality keys magpie's host expands capabilities.input/output to. Every key
// must be present: a sparse { text: true } map reads as "nobody said anything about
// any other modality" and the host reports the model as not accepting text/images.
export const MODALITIES = ["text", "image", "audio", "video", "pdf"]

/**
 * toModel maps one GET /v1/models row to the model magpie and OpenCode expect:
 * the models hook's shape (with capabilities) plus the top-level fields the config
 * hook's models read (reasoning, tool_call, modalities). The seed snapshot in
 * seed.mjs goes through the same mapping.
 */
export function toModel(row, { api = "" } = {}) {
  if (!isObj(row)) return null
  const id = str(row.id)
  if (!id) return null
  const name = str(row.name) || id
  const context =
    toInt(row.context_window) || toInt(row.context_length) || toInt(row.context_window_tokens) || DEFAULT_CONTEXT
  const output = toInt(row.max_output_tokens) || toInt(row.max_tokens)
  const levels = effortLevels(row)
  const inputList = stringList(row.input_modalities, ["text"])
  const outputList = stringList(row.output_modalities, ["text"])
  const input = Object.fromEntries(MODALITIES.map((k) => [k, inputList.includes(k)]))
  const outputCaps = Object.fromEntries(MODALITIES.map((k) => [k, outputList.includes(k)]))
  const vision = input.image === true
  const reasoning = levels.length > 0
  const rate = creditOfRow(row)
  const rateWas = creditWasOfRow(row)
  return {
    id,
    name,
    api: { id, url: api, npm: NPM },
    limit: { context, output },
    // OpenCode's config model fields (the config hook's model shape).
    reasoning,
    tool_call: true,
    attachment: vision,
    modalities: { input: inputList, output: outputList },
    // OpenCode's Model fields (what the models hook returns and magpie reads).
    capabilities: {
      reasoning,
      toolcall: true,
      attachment: vision,
      input,
      output: outputCaps,
    },
    ...(reasoning ? { variants: Object.fromEntries(levels.map((l) => [l, { reasoningEffort: l }])) } : {}),
    ...(rate !== undefined ? { rate } : {}),
    ...(rateWas !== undefined ? { rateWas } : {}),
  }
}

/** modelsFromRows maps catalog rows to a { [id]: model } map, skipping rows without an id. */
export function modelsFromRows(rows, { api = "" } = {}) {
  const out = {}
  for (const row of Array.isArray(rows) ? rows : []) {
    const m = toModel(row, { api })
    if (!m) continue
    // defineProperty rather than assignment: a row id of "__proto__" must become
    // an ordinary own key, not a write to the map's prototype.
    Object.defineProperty(out, m.id, { value: m, enumerable: true, writable: true, configurable: true })
  }
  return out
}

/**
 * keepModels returns the list magpie gave the models hook, marked as a fallback so
 * magpie keeps the list it already had and shows `why` under the account's models.
 */
export function keepModels(models, why) {
  const out = { ...(isObj(models) ? models : {}) }
  out[FALLBACK] = true
  if (why) out[FALLBACK_WHY] = why
  return out
}

/** describeFailure is the sentence shown for a failed gateway call. */
export function describeFailure(res) {
  if (!res) return "火山网关没有响应"
  if (res.status === 401 || res.status === 403) return `火山网关拒绝了这个 API Key（HTTP ${res.status}），请重新登录`
  if (res.status > 0) return `火山网关返回 HTTP ${res.status}`
  return res.error || "连不上火山网关"
}

/** describeListFailure is describeFailure for a models listing, without sign-in wording unless the key was refused. */
export function describeListFailure(res) {
  if (!res) return "火山网关没有响应"
  if (res.status > 0) return `火山网关返回 HTTP ${res.status}`
  return res.error || "连不上火山网关"
}

// ---- HTTP ---------------------------------------------------------------------

function netReason(e) {
  const raw = e?.cause?.code || e?.cause?.message || e?.message || String(e || "network error")
  return String(raw).replace(/\s+/g, " ").trim().slice(0, 160)
}

/**
 * getJson performs one authenticated GET against the gateway and never throws:
 * it answers { ok, status, body, error, aborted }. A network failure has status 0;
 * a timeout or a connection error is worded in `error`. `signal` is the caller's
 * abort signal (magpie's listing or usage deadline); it is combined with timeoutMs.
 */
export async function getJson(url, { key, signal, timeoutMs = TIMEOUT_MS } = {}) {
  const ctl = new AbortController()
  let timedOut = false
  const onAbort = () => {
    try {
      ctl.abort(signal.reason)
    } catch {
      ctl.abort()
    }
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    ctl.abort()
  }, timeoutMs)
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: ctl.signal,
    })
    const text = await res.text()
    let body = null
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = null
      }
    }
    return { ok: res.ok, status: res.status, body, error: "", aborted: false }
  } catch (e) {
    const aborted = !!signal?.aborted && !timedOut
    return {
      ok: false,
      status: 0,
      body: null,
      error: aborted
        ? ""
        : timedOut
          ? `火山网关响应超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`
          : `连不上火山网关（${netReason(e)}）`,
      aborted,
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onAbort)
  }
}

// ---- usage --------------------------------------------------------------------

/**
 * creditFromByModel sums the Credit of GET /v1/usage/by-model's rows: the vendor's
 * own figure for the window. null means "not known": the body is not a list, or
 * any row's credit is missing or not a finite number, because a partial sum read
 * as a full one would understate what was spent. An empty list is a window with no
 * usage: 0.
 */
export function creditFromByModel(body) {
  const rows = Array.isArray(body?.data) ? body.data : null
  if (!rows) return null
  let sum = 0
  for (const row of rows) {
    const c = finite(row?.credit)
    if (c === undefined) return null
    sum += c
  }
  return sum
}

/**
 * todayTokens reads today's token totals from GET /v1/usage/summary, falling back
 * to summing GET /v1/usage/by-model's rows when the summary is unavailable.
 * Returns { total, requests, cached, rate } or null when neither source answered.
 *
 * The cache hit rate is the gateway's own cache_hit_rate when present; otherwise
 * cached_tokens / req_tokens (the gateway counts the hit rate against prompt
 * tokens, not against total_tokens = req + rsp). When the rate or the prompt
 * token count is missing the rate stays undefined — the row then leaves the
 * cache figure out rather than showing a made-up 0%.
 */
export function todayTokens(summary, byModel) {
  const d = isObj(summary?.data) ? summary.data : null
  if (d) {
    const total = finite(d.total_tokens)
    const requests = finite(d.request_count)
    if (total !== undefined && requests !== undefined) {
      const cached = finite(d.cached_tokens)
      let rate = finite(d.cache_hit_rate)
      if (rate === undefined && cached !== undefined) {
        const prompt = finite(d.req_tokens)
        if (prompt !== undefined && prompt > 0) rate = cached / prompt
      }
      return { total, requests, cached: cached ?? 0, rate }
    }
  }
  const rows = Array.isArray(byModel?.data) ? byModel.data : null
  if (!rows) return null
  if (!rows.length) return { total: 0, requests: 0, cached: 0, rate: undefined }
  let total = 0
  let requests = 0
  let cached = 0
  let prompt = 0
  let cachedKnown = true
  let promptKnown = true
  for (const row of rows) {
    // A row without its totals makes the sum a partial one: unknown, not zero.
    if (!isObj(row)) return null
    const t = finite(row.total_tokens)
    const rq = finite(row.request_count)
    if (t === undefined || rq === undefined) return null
    total += t
    requests += rq
    const c = finite(row.cached_tokens)
    if (c === undefined) cachedKnown = false
    else cached += c
    const p = finite(row.req_tokens)
    if (p === undefined) promptKnown = false
    else prompt += p
  }
  const rate = cachedKnown && promptKnown && prompt > 0 ? cached / prompt : undefined
  return { total, requests, cached: cachedKnown ? cached : 0, rate }
}

/**
 * buildUsage turns the readings into the usage result magpie's auth.usage returns.
 *
 * credits: { today, week, month } — Credit spent in each window (number), or null when unknown.
 * limitOf(window) → the window's Credit limit (0 = none).
 *
 * A window with a limit is a real cap: used, amount and limit are set, and `aside`
 * stays off so magpie's routing weighs the account by it (as a quota guard
 * quota guard skips a key at its limit).
 *
 * A window without a limit is an informational row only: `aside: true` and no
 * amount/limit/used at all. The host's quotaOfPlugin() in magpie reads a window
 * with an amount but no limit as used = 0 and draws a "0% used" meter; with no
 * amount (or limit) it keeps the row as plain text showing `display`.
 */
export function buildUsage({
  now = Date.now(),
  credits = {},
  consumer = "",
  summary = null,
  byModelToday = null,
  limitOf,
  tokenRow = true,
} = {}) {
  const windows = []
  const limitForWindow = typeof limitOf === "function" ? limitOf : () => 0
  for (const w of WINDOWS) {
    const resetsAt = new Date(windowResetMs(w.key, now)).toISOString()
    const span = windowSpanSecs(w.key, now)
    const raw = finite(credits?.[w.key])
    const has = raw !== undefined
    const amount = has ? Math.max(0, raw) : 0
    const limit = toLimit(limitForWindow(w.key))
    if (limit > 0) {
      if (has) {
        // magpie's `used` must stay finite (host num(Infinity) is 0): a share that
        // overflows the float range pins at a huge finite number instead.
        const ratio = amount / limit
        const used = Number.isFinite(ratio) ? Math.min(ratio * 100, 1e9) : 1e9
        windows.push({
          name: w.name,
          used,
          amount,
          limit,
          unit: "credits",
          display: `${fmtCredit(amount)} / ${fmtCredit(limit)} 积分`,
          resetsAt,
          span,
        })
      } else {
        // No share to tell: the row is its text alone (routing doesn't read it).
        windows.push({
          name: w.name,
          limit,
          unit: "credits",
          display: `— / ${fmtCredit(limit)} 积分（Credit 暂不可用）`,
          resetsAt,
          span,
        })
      }
    } else if (has) {
      windows.push({
        name: w.name,
        aside: true,
        display: `${fmtCredit(amount)} 积分`,
        resetsAt,
        span,
      })
    } else {
      windows.push({ name: w.name, aside: true, display: "Credit 暂不可用", resetsAt, span })
    }
  }
  if (tokenRow) {
    const t = todayTokens(summary, byModelToday)
    if (t) {
      const parts = [`今日 ${fmtTokens(t.total)} tokens`, `${fmtCount(t.requests)} 次请求`]
      const pct = fmtPct(t.rate)
      if (pct) parts.push(`缓存命中 ${pct}`)
      windows.push({ name: "Tokens", aside: true, display: parts.join(" · ") })
    }
  }
  return {
    ...(consumer ? { user: consumer } : {}),
    plan: PLAN,
    windows,
  }
}
