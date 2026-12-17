import { test } from "node:test"
import assert from "node:assert/strict"

import {
  DEFAULT_CONTEXT,
  DEFAULT_ROOT,
  FALLBACK,
  FALLBACK_WHY,
  MODALITIES,
  NPM,
  TZ_OFFSET_MS,
  USAGE_ACTION_REFRESH,
  USAGE_REFRESH_DEFAULT_MINUTES,
  USAGE_REFRESH_MAX_MINUTES,
  USAGE_REFRESH_MIN_MINUTES,
  apiBase,
  baseFor,
  buildUsage,
  creditFromByModel,
  creditOfRow,
  creditWasOfRow,
  effortLevels,
  finite,
  fmtCount,
  fmtCredit,
  fmtPct,
  fmtTokens,
  gatewayRoot,
  keepModels,
  keyOf,
  limitFor,
  modelsFromRows,
  sanitizeUsageEntry,
  toModel,
  todayTokens,
  usageBackoffMs,
  usageCacheDue,
  usageDayKey,
  usageRefreshIntervalMs,
  windowResetMs,
  windowSpanSecs,
} from "../core.mjs"
import {
  BY_MODEL_TODAY,
  CONSUMER,
  CREDIT_MONTH,
  CREDIT_TODAY,
  CREDIT_WEEK,
  SUMMARY_TODAY,
} from "./fixtures.mjs"

// 2026-12-17 10:00 UTC+8 (a Thursday)
const NOW = Date.UTC(2026, 11, 17, 2, 0, 0)

// The host expands capabilities.input/output to every modality key; the plugin publishes full maps.
const TEXT_IMAGE = { text: true, image: true, audio: false, video: false, pdf: false }
const TEXT_ONLY_IN = { text: true, image: false, audio: false, video: false, pdf: false }
const TEXT_ONLY_OUT = { text: true, image: false, audio: false, video: false, pdf: false }

test("gatewayRoot and apiBase normalise the address", () => {
  assert.equal(gatewayRoot(undefined), DEFAULT_ROOT)
  assert.equal(gatewayRoot(""), DEFAULT_ROOT)
  assert.equal(gatewayRoot("   "), DEFAULT_ROOT)
  assert.equal(gatewayRoot("https://gw.example/"), "https://gw.example")
  assert.equal(gatewayRoot("https://gw.example/v1"), "https://gw.example")
  assert.equal(gatewayRoot("https://gw.example/v1/"), "https://gw.example")
  assert.equal(gatewayRoot("https://gw.example/api/v1"), "https://gw.example/api")
  assert.equal(gatewayRoot("https://gw.example/v2.5"), "https://gw.example")
  assert.equal(gatewayRoot(42), DEFAULT_ROOT)
  assert.equal(apiBase("https://gw.example/v1"), "https://gw.example/v1")
  assert.equal(apiBase("https://gw.example"), "https://gw.example/v1")
  assert.equal(apiBase("https://gw.example/v1/"), "https://gw.example/v1")
  assert.equal(apiBase(undefined), DEFAULT_ROOT + "/v1")
  assert.equal(baseFor({ api: "http://127.0.0.1:1234/v1" }, {}), "http://127.0.0.1:1234/v1")
  assert.equal(baseFor({}, { baseUrl: "https://x.example/" }), "https://x.example/v1")
  assert.equal(baseFor(undefined, undefined), DEFAULT_ROOT + "/v1")
})

test("keyOf trims the saved key and ignores other shapes", () => {
  assert.equal(keyOf({ type: "api", key: "  abc-123 \n" }), "abc-123")
  assert.equal(keyOf({ type: "oauth", access: "x" }), "")
  assert.equal(keyOf(null), "")
  assert.equal(keyOf(undefined), "")
})

test("limitFor: provider-wide options, per-account overrides, 0 = no limit", () => {
  assert.equal(limitFor(undefined, CONSUMER, "today"), 0)
  assert.equal(limitFor({}, CONSUMER, "today"), 0)
  assert.equal(limitFor({ dailyCreditLimit: 50, weeklyCreditLimit: "300", monthlyCreditLimit: -1 }, CONSUMER, "today"), 50)
  assert.equal(limitFor({ weeklyCreditLimit: "300" }, CONSUMER, "week"), 300)
  assert.equal(limitFor({ monthlyCreditLimit: -1 }, CONSUMER, "month"), 0)
  assert.equal(limitFor({ dailyCreditLimit: "abc" }, CONSUMER, "today"), 0)
  assert.equal(limitFor({ dailyCreditLimit: 50 }, CONSUMER, "nope"), 0)

  const opts = {
    dailyCreditLimit: 50,
    weeklyCreditLimit: 300,
    monthlyCreditLimit: 1000,
    limits: { [CONSUMER]: { daily: 20, weekly: 0 }, "api-key-other": { daily: 5 } },
  }
  assert.equal(limitFor(opts, CONSUMER, "today"), 20, "per-account daily override wins")
  assert.equal(limitFor(opts, CONSUMER, "week"), 300, "per-account 0 falls back to the global limit")
  assert.equal(limitFor(opts, CONSUMER, "month"), 1000, "missing per-account key falls back")
  assert.equal(limitFor(opts, "api-key-other", "today"), 5)
  assert.equal(limitFor(opts, "api-key-unknown", "today"), 50)
  assert.equal(limitFor(opts, "", "today"), 50, "no consumer id: global limit")
  assert.equal(limitFor({ limits: { [CONSUMER]: { daily: "15" } } }, CONSUMER, "today"), 15)
})

test("windowResetMs: Today resets at midnight UTC+8", () => {
  assert.equal(new Date(windowResetMs("today", NOW)).toISOString(), "2026-12-17T16:00:00.000Z")
  // one second before the reset, it is one second away
  const almost = Date.UTC(2026, 11, 17, 15, 59, 59)
  assert.equal(windowResetMs("today", almost), Date.UTC(2026, 11, 17, 16, 0, 0))
  // exactly at midnight UTC+8 the window is the new day
  const midnight = Date.UTC(2026, 11, 17, 16, 0, 0)
  assert.equal(windowResetMs("today", midnight), Date.UTC(2026, 11, 18, 16, 0, 0))
  // an unrecognised window behaves like today
  assert.equal(windowResetMs("other", NOW), windowResetMs("today", NOW))
})

test("windowResetMs: This week resets Monday 00:00 UTC+8", () => {
  // Thursday → next Monday
  assert.equal(new Date(windowResetMs("week", NOW)).toISOString(), "2026-12-20T16:00:00.000Z")
  // Sunday 10:00 UTC+8 → the next day
  const sunday = Date.UTC(2026, 11, 20, 2, 0, 0)
  assert.equal(new Date(windowResetMs("week", sunday)).toISOString(), "2026-12-20T16:00:00.000Z")
  // Monday 00:00 UTC+8 → a full week later
  const monday = Date.UTC(2026, 11, 20, 16, 0, 0)
  assert.equal(new Date(windowResetMs("week", monday)).toISOString(), "2026-12-27T16:00:00.000Z")
  // Wednesday 23:59:59 UTC+8 → the coming Monday
  const wedLate = Date.UTC(2026, 11, 23, 15, 59, 59)
  assert.equal(new Date(windowResetMs("week", wedLate)).toISOString(), "2026-12-27T16:00:00.000Z")
})

test("windowResetMs: This month resets on the 1st 00:00 UTC+8", () => {
  assert.equal(new Date(windowResetMs("month", NOW)).toISOString(), "2026-12-31T16:00:00.000Z")
  // year boundary
  const dec31 = Date.UTC(2026, 11, 31, 15, 59, 59)
  assert.equal(new Date(windowResetMs("month", dec31)).toISOString(), "2026-12-31T16:00:00.000Z")
  const jan1 = Date.UTC(2026, 11, 31, 16, 0, 0)
  assert.equal(new Date(windowResetMs("month", jan1)).toISOString(), "2027-01-31T16:00:00.000Z")
  // leap February
  assert.equal(new Date(windowResetMs("month", Date.UTC(2028, 1, 10, 4, 0, 0))).toISOString(), "2028-02-29T16:00:00.000Z")
})

test("windowSpanSecs: 1 day, 7 days, and the length of the current UTC+8 month", () => {
  assert.equal(windowSpanSecs("today", NOW), 86400)
  assert.equal(windowSpanSecs("week", NOW), 7 * 86400)
  assert.equal(windowSpanSecs("month", NOW), 31 * 86400, "December has 31 days")
  assert.equal(windowSpanSecs("month", Date.UTC(2028, 1, 10, 4, 0, 0)), 29 * 86400, "February 2028 leaps")
  assert.equal(windowSpanSecs("month", Date.UTC(2026, 1, 10, 4, 0, 0)), 28 * 86400, "February 2026 does not")
  assert.equal(windowSpanSecs("month", Date.UTC(2026, 3, 10, 4, 0, 0)), 30 * 86400, "April has 30 days")
  // 2026-12-31 23:00 UTC+8 is still December; 2027-01-01 00:30 UTC+8 is January (31 days too)
  assert.equal(windowSpanSecs("month", Date.UTC(2026, 11, 31, 15, 0, 0)), 31 * 86400)
  // a window's reset minus its span is its start: 00:00 UTC+8 on the 1st
  assert.equal(windowResetMs("month", NOW) - windowSpanSecs("month", NOW) * 1000, Date.UTC(2026, 11, 1) - TZ_OFFSET_MS)
})

test("finite reads numbers and numeric strings only", () => {
  assert.equal(finite(1.5), 1.5)
  assert.equal(finite("2.5"), 2.5)
  assert.equal(finite(" 3 "), 3)
  assert.equal(finite(0), 0)
  assert.equal(finite(""), undefined)
  assert.equal(finite("  "), undefined)
  assert.equal(finite(null), undefined)
  assert.equal(finite(undefined), undefined)
  assert.equal(finite(NaN), undefined)
  assert.equal(finite(Infinity), undefined)
  assert.equal(finite("abc"), undefined)
  assert.equal(finite(true), undefined)
})

test("formatting helpers", () => {
  assert.equal(fmtCredit(6.6328413332), "6.63")
  assert.equal(fmtCredit(294.28), "294.28")
  assert.equal(fmtCredit(100), "100")
  assert.equal(fmtCredit(0), "0")
  assert.equal(fmtCredit(2.5), "2.5")
  assert.equal(fmtCredit(0.004), "0")
  assert.equal(fmtCredit(1e6), "1M")
  assert.equal(fmtCredit(undefined), "—")
  // a rounded mantissa that reaches 1000 is carried into the next unit
  assert.equal(fmtCredit(999999.999), "1M", "never \"1000000\"")
  assert.equal(fmtCredit(999994999), "999.99M", "just below the carry")
  assert.equal(fmtCredit(999995000), "1B", "never \"1000M\"")

  assert.equal(fmtTokens(999), "999")
  assert.equal(fmtTokens(1234), "1.2K")
  assert.equal(fmtTokens(4500000), "4.5M")
  assert.equal(fmtTokens(1.23e9), "1.23B")
  assert.equal(fmtTokens(-1), "—")
  assert.equal(fmtTokens(999.5), "1K", "999.5 rounds to 1000, not \"1000\"")
  assert.equal(fmtTokens(999950), "1M", "never \"1000K\"")
  assert.equal(fmtTokens(999950000), "1B", "never \"1000M\"")

  assert.equal(fmtCount(1234), "1,234")
  assert.equal(fmtCount(999), "999")
  assert.equal(fmtCount(1234567), "1,234,567")
  assert.equal(fmtCount(undefined), "—")

  assert.equal(fmtPct(0.8), "80%")
  assert.equal(fmtPct(0.804), "80.4%")
  assert.equal(fmtPct(1), "100%")
  assert.equal(fmtPct(0), "0%")
  assert.equal(fmtPct(0.5), "50%")
  assert.equal(fmtPct(undefined), "")
})

test("effortLevels: trims, drops empties, dedupes, keeps the vendor's order", () => {
  assert.deepEqual(effortLevels({ effort: { supported_levels: ["low", "high", "max"] } }), ["low", "high", "max"])
  assert.deepEqual(effortLevels({ effort: { supported_levels: ["high", "low", "high", " max ", ""] } }), ["high", "low", "max"])
  assert.deepEqual(effortLevels({ effort: { supported_levels: ["low", null, 3] } }), ["low"])
  assert.deepEqual(effortLevels({}), [])
  assert.deepEqual(effortLevels(null), [])
})

test("creditOfRow and creditWasOfRow", () => {
  assert.equal(creditOfRow({ credit: 0.33 }), 0.33)
  assert.equal(creditOfRow({ credit: "0.5" }), 0.5)
  assert.equal(creditOfRow({ credit: 0 }), undefined)
  assert.equal(creditOfRow({ credit: null }), undefined)
  assert.equal(creditOfRow({}), undefined)

  // price rose: no discount running
  assert.equal(creditWasOfRow({ credit: 0.33, credit_history: [{ from: "2026-08-01", credit: 0.28 }, { from: "2026-09-14", credit: 0.33 }] }), undefined)
  // price fell: the figure before the cut
  assert.equal(creditWasOfRow({ credit: 0.08, credit_history: [{ from: "2026-10-19", credit: 0.2 }, { from: "2026-11-03", credit: 0.15 }, { from: "2026-12-15", credit: 0.08 }] }), 0.15)
  // unsorted history is sorted by date
  assert.equal(creditWasOfRow({ credit: 0.08, credit_history: [{ from: "2026-11-03", credit: 0.15 }, { from: "2026-10-19", credit: 0.2 }, { from: "2026-12-15", credit: 0.08 }] }), 0.15)
  // single entry, no history, or same price: nothing to strike through
  assert.equal(creditWasOfRow({ credit: 1.47, credit_history: [{ from: "2026-09-01", credit: 1.47 }] }), undefined)
  assert.equal(creditWasOfRow({ credit: 2.64 }), undefined)
  assert.equal(creditWasOfRow({ credit: 1, credit_history: [{ from: "2026-01-01", credit: 1 }] }), undefined)
  // history lagging behind a price already cut in `credit`
  assert.equal(creditWasOfRow({ credit: 0.05, credit_history: [{ from: "2026-11-03", credit: 0.1 }] }), 0.1)
  // history lagging behind a price rise: no discount to show
  assert.equal(creditWasOfRow({ credit: 0.5, credit_history: [{ from: "2026-11-03", credit: 0.3 }] }), undefined)
  // rows without a usable credit carry no rate at all
  assert.equal(creditWasOfRow({ credit: 0, credit_history: [{ from: "2026-01-01", credit: 1 }] }), undefined)
  // entries without a usable credit are ignored
  assert.equal(creditWasOfRow({ credit: 0.08, credit_history: [{ from: "2026-10-19", credit: 0.2 }, { from: "2026-11-03", credit: null }, { from: "2026-12-15", credit: 0.08 }] }), 0.2)
})

test("toModel maps a reasoning, vision, discounted gateway row", () => {
  const row = {
    id: "volcengine/deepseek-v4.1-flash",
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
    max_tokens: 393216,
  }
  const m = toModel(row, { api: "https://gw.example/v1" })
  assert.deepEqual(m, {
    id: "volcengine/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash (Volcengine 1214)",
    api: { id: "volcengine/deepseek-v4.1-flash", url: "https://gw.example/v1", npm: NPM },
    limit: { context: 1048576, output: 393216 },
    reasoning: true,
    tool_call: true,
    attachment: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    capabilities: {
      reasoning: true,
      toolcall: true,
      attachment: true,
      input: TEXT_IMAGE,
      output: TEXT_ONLY_OUT,
    },
    variants: {
      low: { reasoningEffort: "low" },
      high: { reasoningEffort: "high" },
      max: { reasoningEffort: "max" },
    },
    rate: 0.08,
    rateWas: 0.15,
  })
})

test("toModel: a model without effort levels is not reasoning", () => {
  const m = toModel({ id: "MiniMax-M3", name: "MiniMax-M3", credit: 1.47, context_window: 1000000, max_output_tokens: 524288, input_modalities: ["text", "image"], output_modalities: ["text"] })
  assert.equal(m.reasoning, false)
  assert.equal(m.capabilities.reasoning, false)
  assert.equal("variants" in m, false)
  assert.equal(m.rate, 1.47)
  assert.equal("rateWas" in m, false)
  assert.equal(m.attachment, true)
  assert.deepEqual(m.capabilities.input, TEXT_IMAGE)
})

test("toModel: a text-only model still gets the full modality map", () => {
  const m = toModel({ id: "qwen3.7-max", name: "Qwen3.7-Max", credit: 2.64, context_window: 1000000, max_output_tokens: 131072, input_modalities: ["text"], output_modalities: ["text"] })
  assert.equal(m.attachment, false)
  assert.equal(m.capabilities.attachment, false)
  // Every modality key is present (false when unsupported): a sparse { text: true }
  // reads to magpie's host as "no modality was said", dropping text and image both.
  assert.deepEqual(m.capabilities.input, TEXT_ONLY_IN)
  assert.deepEqual(m.capabilities.output, TEXT_ONLY_OUT)
  assert.deepEqual(m.modalities.input, ["text"])
  assert.equal(m.rate, 2.64)
})

test("toModel: modalities outside the host's five keys", () => {
  assert.deepEqual(MODALITIES, ["text", "image", "audio", "video", "pdf"])
  const m = toModel({ id: "a", input_modalities: ["text", "audio", "pdf"], output_modalities: ["text", "audio"] })
  assert.deepEqual(m.capabilities.input, { text: true, image: false, audio: true, video: false, pdf: true })
  assert.deepEqual(m.capabilities.output, { text: true, image: false, audio: true, video: false, pdf: false })
  assert.equal(m.attachment, false)

  // an unknown modality still goes into the OpenCode modalities list but not the capability map
  const odd = toModel({ id: "b", input_modalities: ["text", "file"] })
  assert.deepEqual(odd.modalities.input, ["text", "file"])
  assert.deepEqual(odd.capabilities.input, TEXT_ONLY_IN)
})

test("toModel: fallbacks for sparse rows", () => {
  const m = toModel({ id: "x", name: "", max_tokens: 4096 })
  assert.equal(m.name, "x")
  assert.equal(m.limit.context, DEFAULT_CONTEXT)
  assert.equal(m.limit.output, 4096, "max_tokens stands in for max_output_tokens")
  assert.deepEqual(m.modalities, { input: ["text"], output: ["text"] })
  assert.deepEqual(m.capabilities.input, TEXT_ONLY_IN)
  assert.deepEqual(m.capabilities.output, TEXT_ONLY_OUT)
  assert.equal(m.attachment, false)
  assert.equal("rate" in m, false)
  assert.equal("rateWas" in m, false)
  assert.equal(m.api.url, "")
  assert.equal(m.api.npm, NPM)

  const noOut = toModel({ id: "y", context_window: 262144 })
  assert.deepEqual(noOut.limit, { context: 262144, output: 0 })

  const dupEffort = toModel({ id: "z", effort: { supported_levels: ["high", "low", "high", "max"] } })
  assert.deepEqual(Object.keys(dupEffort.variants), ["high", "low", "max"])
  assert.deepEqual(dupEffort.variants.high, { reasoningEffort: "high" })

  assert.equal(toModel({}), null)
  assert.equal(toModel({ id: "  " }), null)
  assert.equal(toModel(null), null)
  assert.equal(toModel("deepseek"), null)
})

test("modelsFromRows keys models by id and skips unusable rows", () => {
  const models = modelsFromRows(
    [
      { id: "a", credit: 1 },
      { name: "no id" },
      null,
      { id: "b", credit: 2 },
      { id: "a", name: "duplicate wins" },
    ],
    { api: "https://gw.example/v1" }
  )
  assert.deepEqual(Object.keys(models), ["a", "b"])
  assert.equal(models.a.name, "duplicate wins")
  assert.equal(models.b.api.url, "https://gw.example/v1")
  assert.deepEqual(modelsFromRows(undefined), {})
  assert.deepEqual(modelsFromRows([]), {})

  // a row id of "__proto__" becomes an ordinary own key, not a write to the prototype
  const weird = modelsFromRows([{ id: "__proto__", name: "Proto" }, { id: "ok" }])
  assert.deepEqual(Object.keys(weird), ["__proto__", "ok"])
  assert.equal(Object.hasOwn(weird, "__proto__"), true)
  assert.equal(weird["__proto__"].name, "Proto")
  assert.equal(Object.getPrototypeOf(weird), Object.prototype)
  assert.equal(Object.getPrototypeOf(weird["__proto__"]), Object.prototype)
  assert.equal({}.name, undefined, "Object.prototype was not touched")
})

test("keepModels marks the list as a fallback without touching the original", () => {
  const given = { a: { id: "a" } }
  const out = keepModels(given, "火山网关返回 HTTP 502")
  assert.notEqual(out, given)
  assert.equal(out.a, given.a)
  assert.equal(out[FALLBACK], true)
  assert.equal(out[FALLBACK_WHY], "火山网关返回 HTTP 502")
  assert.equal(given[FALLBACK], undefined, "the host's object is left as it was")
  assert.equal(FALLBACK, Symbol.for("magpie.fellBack"))
  assert.equal(FALLBACK_WHY, Symbol.for("magpie.fellBackWhy"))
  // without a reason the mark is still set (older magpie reads the mark alone)
  const bare = keepModels({}, "")
  assert.equal(bare[FALLBACK], true)
  assert.equal(FALLBACK_WHY in bare, false)
  assert.deepEqual(Object.keys(keepModels(undefined, "x")), [])
})

test("creditFromByModel sums rows; null when any row's credit is unknown; empty = 0", () => {
  assert.equal(creditFromByModel({ data: [{ credit: 1.5 }, { credit: 2.5 }] }), 4)
  assert.equal(creditFromByModel({ data: [{ credit: 6.5 }, { credit: 0.5 }] }), CREDIT_TODAY)
  assert.equal(creditFromByModel({ data: [] }), 0, "no rows is a window with no usage")
  assert.equal(creditFromByModel({ data: [{ credit: 0 }] }), 0)
  assert.equal(creditFromByModel({ data: [{ credit: 1 }, { credit: null }] }), null)
  assert.equal(creditFromByModel({ data: [{ credit: 1 }, {}] }), null, "missing credit is unknown, not 0")
  assert.equal(creditFromByModel({ data: [{ credit: 1 }, { credit: "NaN" }] }), null)
  assert.equal(creditFromByModel({ data: [{ credit: "1.5" }, { credit: 0.5 }] }), 2)
  assert.equal(creditFromByModel({ data: [{ credit: 1 }, { credit: Infinity }] }), null)
  assert.equal(creditFromByModel({ data: "nope" }), null)
  assert.equal(creditFromByModel({}), null)
  assert.equal(creditFromByModel(null), null)
  assert.equal(creditFromByModel(undefined), null)
})

test("todayTokens prefers the summary, falls back to summing by-model", () => {
  assert.deepEqual(todayTokens(SUMMARY_TODAY, null), {
    total: 4500000,
    requests: 1234,
    cached: 3360000,
    rate: 0.8,
  })

  // summary without cache_hit_rate computes it from cached_tokens / req_tokens
  // (the prompt tokens), not from total_tokens = req + rsp
  const noRate = { data: { req_tokens: 1000, rsp_tokens: 1000, total_tokens: 2000, cached_tokens: 250, request_count: 3 } }
  const t1 = todayTokens(noRate, null)
  assert.equal(t1.rate, 0.25)
  assert.equal(t1.total, 2000)

  // no cached_tokens → the rate is unknown, not 0%
  const noCached = todayTokens({ data: { req_tokens: 1000, total_tokens: 1000, request_count: 1 } }, null)
  assert.equal(noCached.rate, undefined)
  assert.equal(noCached.cached, 0)

  // no req_tokens → still unknown (total_tokens is not the hit-rate denominator)
  const noPrompt = todayTokens({ data: { total_tokens: 2000, cached_tokens: 500, request_count: 2 } }, null)
  assert.equal(noPrompt.rate, undefined)
  assert.equal(noPrompt.cached, 500)

  // a rate the gateway sent is kept as is
  const givenRate = { data: { req_tokens: 1000, total_tokens: 1000, cached_tokens: 800, request_count: 1, cache_hit_rate: 0.77 } }
  assert.equal(todayTokens(givenRate, null).rate, 0.77)

  // summary missing the data block: sum by-model instead
  const t2 = todayTokens({ object: "usage_summary" }, BY_MODEL_TODAY)
  assert.equal(t2.total, 4500000)
  assert.equal(t2.requests, 1234)
  assert.equal(t2.cached, 3360000)
  assert.equal(t2.rate, 3360000 / 4200000)

  // by-model rows without cached_tokens or req_tokens leave the rate unknown, not 0%
  const quietRows = todayTokens(null, {
    data: [
      { total_tokens: 100, request_count: 1 },
      { total_tokens: 100, request_count: 2, req_tokens: 100, cached_tokens: 50 },
    ],
  })
  assert.equal(quietRows.total, 200)
  assert.equal(quietRows.requests, 3)
  assert.equal(quietRows.rate, undefined)
  assert.equal(todayTokens(null, { data: [{ total_tokens: 100, request_count: 1, cached_tokens: 50 }] }).rate, undefined)

  // a by-model row without total_tokens or request_count makes the sum a partial one → null
  assert.equal(todayTokens(null, { data: [{ model: "m", credit: 1 }] }), null)
  assert.equal(todayTokens(null, { data: [{ total_tokens: 100, request_count: 1 }, { total_tokens: 100 }] }), null)
  assert.equal(todayTokens(null, { data: [null] }), null)

  // nothing came back
  assert.equal(todayTokens(null, null), null)
  assert.equal(todayTokens({}, { data: "nope" }), null)

  // by-model with no rows is today with no usage
  assert.deepEqual(todayTokens(null, { data: [] }), { total: 0, requests: 0, cached: 0, rate: undefined })
})

test("buildUsage: no limits → informational Credit windows plus a Tokens row", () => {
  const u = buildUsage({
    now: NOW,
    credits: { today: CREDIT_TODAY, week: CREDIT_WEEK, month: CREDIT_MONTH },
    consumer: CONSUMER,
    summary: SUMMARY_TODAY,
  })
  assert.equal(u.plan, "按量计费")
  assert.equal(u.user, CONSUMER)
  assert.equal(u.windows.length, 4)

  const [today, week, month, tokens] = u.windows
  // Unlimited windows are plain text rows: no amount/limit/used, or magpie's
  // quotaOfPlugin() would read an amount without a limit as used = 0 and draw "0%".
  assert.deepEqual(today, {
    name: "Today",
    aside: true,
    display: "7 积分",
    resetsAt: "2026-12-17T16:00:00.000Z",
    span: 86400,
  })
  assert.equal("used" in today, false, "no limit, no share")
  assert.equal("amount" in today, false, "no amount on an informational row")
  assert.equal("limit" in today, false)
  assert.equal("unit" in today, false)
  assert.deepEqual(week, {
    name: "This week",
    aside: true,
    display: "25 积分",
    resetsAt: "2026-12-20T16:00:00.000Z",
    span: 604800,
  })
  assert.equal(month.name, "This month")
  assert.equal("amount" in month, false)
  assert.equal(month.display, "120 积分")
  assert.equal(month.resetsAt, "2026-12-31T16:00:00.000Z")
  assert.equal(month.span, 31 * 86400)
  assert.equal(month.aside, true)

  assert.deepEqual(tokens, {
    name: "Tokens",
    aside: true,
    display: "今日 4.5M tokens · 1,234 次请求 · 缓存命中 80%",
  })
})

test("buildUsage: a window with a limit is a real share magpie's routing reads", () => {
  const limits = { today: 50, week: 300, month: 0 }
  const u = buildUsage({
    now: NOW,
    credits: { today: CREDIT_TODAY, week: CREDIT_WEEK, month: CREDIT_MONTH },
    consumer: CONSUMER,
    summary: SUMMARY_TODAY,
    limitOf: (w) => limits[w],
  })
  const [today, week, month] = u.windows
  assert.equal(today.used, (CREDIT_TODAY / 50) * 100)
  assert.equal(today.amount, CREDIT_TODAY)
  assert.equal(today.limit, 50)
  assert.equal(today.unit, "credits")
  assert.equal(today.aside, undefined, "capped windows stay on so routing weighs them")
  assert.equal(today.display, "7 / 50 积分")

  assert.equal(week.used, (CREDIT_WEEK / 300) * 100)
  assert.equal(week.limit, 300)
  assert.equal(week.aside, undefined)
  assert.equal(week.display, "25 / 300 积分")

  assert.equal("used" in month, false)
  assert.equal("amount" in month, false)
  assert.equal(month.aside, true)
  assert.equal(month.display, "120 积分")
})

test("buildUsage: overspent windows keep a share past 100", () => {
  const u = buildUsage({
    now: NOW,
    credits: { today: 60, week: 0, month: 0 },
    limitOf: (w) => (w === "today" ? 50 : 0),
    tokenRow: false,
  })
  assert.equal(u.windows[0].used, 120)
  assert.equal(u.windows[0].amount, 60)
  assert.equal(u.windows[0].display, "60 / 50 积分")
  assert.equal(u.windows[1].display, "0 积分")
  assert.equal("amount" in u.windows[1], false, "an unlimited window with 0 spend is still a text row")
  assert.equal(u.windows.length, 3, "token row off")
  assert.equal(u.user, undefined, "no consumer → no user field")
})

test("buildUsage: an overflowed share stays a finite used magpie can read", () => {
  // host num(Infinity) is 0, which would read as a fresh account: pin a huge finite share
  const huge = buildUsage({ now: NOW, credits: { today: 1e308 }, limitOf: (w) => (w === "today" ? 50 : 0), tokenRow: false })
  assert.equal(huge.windows[0].used, 1e9)
  assert.ok(Number.isFinite(huge.windows[0].used))

  const tiny = buildUsage({ now: NOW, credits: { today: 1 }, limitOf: (w) => (w === "today" ? Number.MIN_VALUE : 0), tokenRow: false })
  assert.equal(tiny.windows[0].used, 1e9)

  // ordinary overspending is not capped
  const over = buildUsage({ now: NOW, credits: { today: 250 }, limitOf: (w) => (w === "today" ? 50 : 0), tokenRow: false })
  assert.equal(over.windows[0].used, 500)
})

test("buildUsage: unknown Credit with and without a limit", () => {
  const u = buildUsage({
    now: NOW,
    credits: { today: null, week: undefined, month: 10 },
    limitOf: (w) => (w === "today" ? 50 : 0),
    tokenRow: false,
  })
  const [today, week, month] = u.windows
  assert.equal("used" in today, false)
  assert.equal(today.limit, 50)
  assert.equal(today.unit, "credits")
  assert.equal(today.aside, undefined)
  assert.equal(today.display, "— / 50 积分（Credit 暂不可用）")
  assert.equal(today.resetsAt, "2026-12-17T16:00:00.000Z")

  assert.deepEqual(week, {
    name: "This week",
    aside: true,
    display: "Credit 暂不可用",
    resetsAt: "2026-12-20T16:00:00.000Z",
    span: 604800,
  })
  assert.equal("amount" in month, false)
  assert.equal(month.display, "10 积分")
})

test("buildUsage: token row switch and fallbacks", () => {
  const base = { now: NOW, credits: { today: 1, week: 1, month: 1 }, summary: SUMMARY_TODAY }
  assert.equal(buildUsage({ ...base, tokenRow: false }).windows.length, 3)
  assert.equal(buildUsage({ ...base, tokenRow: true }).windows.length, 4)

  // summary unavailable → by-model today's rows are summed for the Tokens row
  const fallback = buildUsage({
    ...base,
    summary: null,
    byModelToday: BY_MODEL_TODAY,
    tokenRow: true,
  })
  const tok = fallback.windows[3]
  assert.equal(tok.name, "Tokens")
  assert.equal(tok.display, "今日 4.5M tokens · 1,234 次请求 · 缓存命中 80%")

  // no summary and no by-model today → no Tokens row
  assert.equal(buildUsage({ ...base, summary: null, byModelToday: null, tokenRow: true }).windows.length, 3)

  // a zero-usage day still shows a Tokens row, without a cache rate
  const zero = buildUsage({ ...base, summary: null, byModelToday: { data: [] }, tokenRow: true })
  assert.deepEqual(zero.windows[3], { name: "Tokens", aside: true, display: "今日 0 tokens · 0 次请求" })
})

test("buildUsage: an explicit tokens reading (cached usage) overrides summary/by-model", () => {
  const tokens = { total: 1234, requests: 7, cached: 100, rate: 0.5 }
  const u = buildUsage({ now: NOW, credits: { today: 1, week: 2, month: 3 }, tokens, summary: SUMMARY_TODAY })
  assert.equal(u.windows[3].name, "Tokens")
  assert.equal(u.windows[3].display, "今日 1.2K tokens · 7 次请求 · 缓存命中 50%")

  // null tokens → no Tokens row, even when a summary is present
  assert.equal(buildUsage({ now: NOW, credits: { today: 1 }, tokens: null, summary: SUMMARY_TODAY }).windows.length, 3)

  // undefined → computed from summary as before
  assert.equal(buildUsage({ now: NOW, credits: { today: 1 }, summary: SUMMARY_TODAY }).windows.length, 4)
})

test("usageRefreshIntervalMs: default 60 minutes, clamped to 5–720", () => {
  assert.equal(USAGE_REFRESH_DEFAULT_MINUTES, 60)
  assert.equal(USAGE_REFRESH_MIN_MINUTES, 5)
  assert.equal(USAGE_REFRESH_MAX_MINUTES, 720)
  assert.equal(USAGE_ACTION_REFRESH, "refresh")
  assert.equal(usageRefreshIntervalMs(undefined), 60 * 60_000)
  assert.equal(usageRefreshIntervalMs({}), 60 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 30 }), 30 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: "45" }), 45 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 5 }), 5 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 720 }), 720 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 0 }), 5 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: -10 }), 5 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 4.9 }), 5 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 721 }), 720 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 99999 }), 720 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: "abc" }), 60 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: null }), 60 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: true }), 60 * 60_000)
  assert.equal(usageRefreshIntervalMs({ usageRefreshMinutes: 5.5 }), Math.round(5.5 * 60_000))
})

test("usageDayKey: the gateway's day is UTC+8", () => {
  assert.equal(usageDayKey(Date.UTC(2026, 11, 17, 15, 59, 59, 999)), "2026-12-17")
  assert.equal(usageDayKey(Date.UTC(2026, 11, 17, 16, 0, 0, 0)), "2026-12-18")
  assert.equal(usageDayKey(0), "1970-01-01")
  assert.equal(usageDayKey("nope"), "")
  assert.equal(usageDayKey(undefined), "")
  assert.equal(usageDayKey(NaN), "")
  assert.equal(usageDayKey(Infinity), "")
  // outside the Date range or outside years 0000–9999: no calendar day, never a throw
  assert.equal(usageDayKey(1e16), "")
  assert.equal(usageDayKey(-1e16), "")
  assert.equal(usageDayKey(-8.64e15), "")
  assert.equal(usageDayKey(8.64e15), "")
  assert.equal(usageDayKey(1e15), "")
  assert.equal(usageDayKey(Date.UTC(10000, 0, 1)), "")
  assert.equal(usageDayKey(Date.UTC(-1, 0, 1)), "")
})

test("usageBackoffMs: exponential 1,2,4… minutes capped at 60 minutes and the interval", () => {
  const min = 60_000
  assert.equal(usageBackoffMs(1), 1 * min)
  assert.equal(usageBackoffMs(2), 2 * min)
  assert.equal(usageBackoffMs(3), 4 * min)
  assert.equal(usageBackoffMs(4), 8 * min)
  assert.equal(usageBackoffMs(5), 16 * min)
  assert.equal(usageBackoffMs(6), 32 * min)
  assert.equal(usageBackoffMs(7), 60 * min)
  assert.equal(usageBackoffMs(50), 60 * min)
  assert.equal(usageBackoffMs(0), 1 * min)
  assert.equal(usageBackoffMs(-3), 1 * min)
  assert.equal(usageBackoffMs("3"), 4 * min)
  assert.equal(usageBackoffMs(1, 5 * min), 1 * min)
  assert.equal(usageBackoffMs(3, 5 * min), 4 * min)
  assert.equal(usageBackoffMs(4, 5 * min), 5 * min)
  assert.equal(usageBackoffMs(10, 5 * min), 5 * min)
  assert.equal(usageBackoffMs(7, 30 * min), 30 * min)
  assert.equal(usageBackoffMs(7, 720 * min), 60 * min)
  assert.equal(usageBackoffMs(1, 0), 1 * min)
})

test("usageCacheDue: first read, new UTC+8 day, interval, and failure backoff", () => {
  const min = 60_000
  const interval = 60 * min
  const t0 = Date.UTC(2026, 11, 17, 2, 0, 0) // 2026-12-17 10:00 UTC+8
  const fresh = { reading: {}, updatedAt: t0, attemptedAt: t0, day: "2026-12-17", failures: 0 }

  assert.deepEqual(usageCacheDue(null, t0, interval), { due: true, reason: "first", resetFailures: false })
  assert.deepEqual(usageCacheDue({}, t0, interval), { due: true, reason: "first", resetFailures: false })

  assert.deepEqual(usageCacheDue(fresh, t0 + 59 * min, interval), {
    due: false,
    reason: "interval",
    at: t0 + 60 * min,
    resetFailures: false,
  })
  assert.equal(usageCacheDue(fresh, t0 + 60 * min, interval).due, true)
  // changing the interval moves the due time from the last reading's timestamp
  assert.equal(usageCacheDue(fresh, t0 + 30 * min, 30 * min).due, true)
  assert.equal(usageCacheDue(fresh, t0 + 29 * min, 30 * min).due, false)

  // a new UTC+8 day is due at once, even inside the interval, and resets the backoff
  const late = Date.UTC(2026, 11, 17, 15, 50, 0) // 23:50 UTC+8
  const lateEntry = { ...fresh, updatedAt: late, attemptedAt: late, day: usageDayKey(late) }
  assert.equal(usageCacheDue(lateEntry, late + 5 * min, interval).due, false)
  assert.deepEqual(usageCacheDue(lateEntry, late + 15 * min, interval), {
    due: true,
    reason: "day",
    resetFailures: true,
  })
  assert.equal(usageCacheDue({ ...fresh, day: "" }, t0 + min, interval).reason, "day")

  // failures wait 1, 2, 4… minutes after the attempt instead of the interval
  const failed1 = { ...fresh, failures: 1 }
  assert.equal(usageCacheDue(failed1, t0 + 30 * 1000, interval).due, false)
  assert.equal(usageCacheDue(failed1, t0 + 60 * 1000, interval).due, true)
  const failed2 = { ...fresh, failures: 2 }
  const d2 = usageCacheDue(failed2, t0 + 119 * 1000, interval)
  assert.equal(d2.due, false)
  assert.equal(d2.reason, "backoff")
  assert.equal(d2.at, t0 + 120 * 1000)
  assert.equal(usageCacheDue(failed2, t0 + 120 * 1000, interval).due, true)

  // a 5-minute interval caps the backoff at 5 minutes
  const failed6 = { ...fresh, failures: 6 }
  assert.equal(usageCacheDue(failed6, t0 + 4 * min, 5 * min).due, false)
  assert.equal(usageCacheDue(failed6, t0 + 5 * min, 5 * min).due, true)

  // timestamps ahead of the clock (clock adjusted back, corrupt file) never freeze reads
  const futureGood = { ...fresh, updatedAt: t0 + 10 * min, attemptedAt: t0 + 10 * min }
  const dueGood = usageCacheDue(futureGood, t0, interval)
  assert.equal(dueGood.due, true)
  assert.equal(dueGood.reason, "interval")
  const futureFail = { ...fresh, failures: 2, attemptedAt: t0 + 10 * min }
  const dueFail = usageCacheDue(futureFail, t0, interval)
  assert.equal(dueFail.due, true)
  assert.equal(dueFail.reason, "backoff")
  assert.equal(dueFail.resetFailures, false)
  // an unreasonably far future day is not today's day
  const futureDay = { ...fresh, updatedAt: Date.UTC(2100, 0, 1), attemptedAt: Date.UTC(2100, 0, 1), day: "2100-01-01" }
  const dueDay = usageCacheDue(futureDay, t0, interval)
  assert.equal(dueDay.due, true)
  assert.equal(dueDay.reason, "day")
  assert.equal(dueDay.resetFailures, true)
})

test("sanitizeUsageEntry validates the persisted cache entry", () => {
  assert.equal(sanitizeUsageEntry(null), null)
  assert.equal(sanitizeUsageEntry({}), null)
  assert.equal(sanitizeUsageEntry({ reading: {}, updatedAt: 0 }), null)

  const t0 = Date.UTC(2026, 11, 17, 2, 0, 0) // 2026-12-17 10:00 UTC+8
  const entry = sanitizeUsageEntry({
    reading: {
      credits: { today: "7", week: null, month: 120 },
      consumer: " api-key-abc ",
      tokens: { total: 4500000, requests: 1234, cached: 3360000, rate: 0.8 },
    },
    updatedAt: t0,
    attemptedAt: t0,
    day: "2026-12-17",
    failures: 0,
    lastError: "",
    refused: false,
  })
  assert.deepEqual(entry, {
    reading: {
      credits: { today: 7, week: null, month: 120 },
      consumer: "api-key-abc",
      tokens: { total: 4500000, requests: 1234, cached: 3360000, rate: 0.8 },
    },
    updatedAt: t0,
    attemptedAt: t0,
    day: "2026-12-17",
    failures: 0,
    lastError: "",
    refused: false,
  })

  // a reading needs its timestamp; without one it is dropped, leaving a failure entry
  const noTime = sanitizeUsageEntry({ reading: entry.reading, attemptedAt: 2000, failures: 2, lastError: "boom", refused: true })
  assert.equal(noTime.reading, undefined)
  assert.equal(noTime.updatedAt, 0)
  assert.equal(noTime.attemptedAt, 2000)
  assert.equal(noTime.day, usageDayKey(2000))
  assert.equal(noTime.failures, 2)
  assert.equal(noTime.refused, true)
  assert.equal(sanitizeUsageEntry({ reading: entry.reading }), null)

  // attemptedAt falls back to updatedAt; day falls back to the attempt's day
  const fallback = sanitizeUsageEntry({ reading: entry.reading, updatedAt: 3000 })
  assert.equal(fallback.attemptedAt, 3000)
  assert.equal(fallback.day, usageDayKey(3000))

  // unusable tokens are dropped; failures are clamped; a long error is cut
  const odd = sanitizeUsageEntry({
    reading: { credits: { today: 1 }, tokens: { total: "x" } },
    updatedAt: 4000,
    failures: 999,
    lastError: "e".repeat(500),
  })
  assert.equal(odd.reading.tokens, null)
  assert.equal(odd.reading.credits.week, null)
  assert.equal(odd.failures, 50)
  assert.equal(odd.lastError.length, 300)

  // hostile or out-of-range timestamps never throw; an unusable reading is dropped
  assert.equal(sanitizeUsageEntry({ reading: entry.reading, updatedAt: 1e16, attemptedAt: 1e16 }), null)
  assert.equal(sanitizeUsageEntry({ updatedAt: 1e16 }), null)
  assert.equal(sanitizeUsageEntry({ attemptedAt: -1e16 }), null)
  const badReading = sanitizeUsageEntry({ reading: entry.reading, updatedAt: 1e16, attemptedAt: 3000 })
  assert.equal(badReading.reading, undefined)
  assert.equal(badReading.updatedAt, 0)
  assert.equal(badReading.attemptedAt, 3000)
  assert.equal(sanitizeUsageEntry({ reading: entry.reading, updatedAt: Date.UTC(10000, 0, 1) }), null)

  // updatedAt can never be newer than attemptedAt
  const clamped = sanitizeUsageEntry({ reading: entry.reading, updatedAt: t0 + 3600_000, attemptedAt: t0 })
  assert.equal(clamped.updatedAt, t0)
  assert.equal(clamped.attemptedAt, t0)
  assert.equal(clamped.reading.credits.today, 7)

  // a stored day that disagrees with attemptedAt (or is malformed) is recomputed
  assert.equal(sanitizeUsageEntry({ ...entry, day: "1999-01-01" }).day, "2026-12-17")
  assert.equal(sanitizeUsageEntry({ ...entry, day: "not-a-day" }).day, "2026-12-17")
  assert.equal(sanitizeUsageEntry({ ...entry, day: "" }).day, "2026-12-17")
  const future = sanitizeUsageEntry({
    reading: entry.reading,
    updatedAt: Date.UTC(2100, 0, 1),
    attemptedAt: Date.UTC(2100, 0, 1),
    day: "2026-12-17",
  })
  assert.equal(future.day, "2100-01-01")
  assert.equal(usageCacheDue(future, t0).due, true)
  assert.equal(usageCacheDue(future, t0).reason, "day")
})
