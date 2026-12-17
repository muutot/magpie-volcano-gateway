// index.mjs — magpie provider plugin for the 火山网关 (Volcano Gateway).
//
// What it gives magpie:
//   - sign-in with a Volcano Gateway API key (a UUID-shaped key from the gateway console),
//     checked against GET /v1/models before it is saved;
//   - the gateway's live model catalog (GET /v1/models): context and output limits,
//     image input, reasoning effort levels as variants, the Credit multiplier (rate)
//     and the rate before a running discount (rateWas);
//   - usage (auth.usage): Today / This week / This month Credit figures from
//     /v1/usage/by-model, with optional Credit limits, plus a Tokens row from
//     /v1/usage/summary. Readings are cached per account (default: refresh once
//     an hour, once more when a UTC+8 day is crossed, manual refreshes at once,
//     and failures back off).
//
// Options (the plugin's second argument; set with
//   magpie plugin options magpie-volcano-gateway '{"dailyCreditLimit": 50}'
// — they live in the plugins.json entry's options and are not shown in magpie's
// provider editor, which only renders the declared switches below):
//   baseUrl               gateway root or its /v1 base (default: the live gateway)
//   dailyCreditLimit      Credit cap for the Today window (UTC+8); 0 = no limit
//   weeklyCreditLimit     Credit cap for the This week window (from Monday 00:00 UTC+8)
//   monthlyCreditLimit    Credit cap for the This month window (UTC+8); 0 = no limit
//   limits                per-account overrides keyed by the gateway's consumer id
//                         (the "consumer" field of /v1/usage/summary):
//                         { "api-key-…": { "daily": 20, "weekly": 100, "monthly": 400 } }
//   usageRefreshMinutes   how often a cached reading is refreshed, in minutes:
//                         default 60, clamped to 5–720 (5 minutes – 12 hours)
//   cacheFile             where the usage cache is kept (default: the magpie config
//                         folder the host runs in; relative paths resolve there)
// A window with a positive limit is a real cap: it is reported as a share magpie's
// routing reads. Windows without a limit are informational text rows.
// The "显示今日 Token 用量" / "Show today's tokens" switch (key "token-row", shown
// in the provider editor's Plugin options) is an auth option (input.magpie.option).

import {
  AUTH_OPTIONS,
  DEFAULT_ROOT,
  FALLBACK,
  FALLBACK_WHY,
  NPM,
  PROVIDER,
  PROVIDER_NAME,
  TOKEN_ROW_OPTION,
  USAGE_ACTION_REFRESH,
  WINDOWS,
  apiBase,
  baseFor,
  buildUsage,
  creditFromByModel,
  describeFailure,
  describeListFailure,
  finite,
  getJson,
  isObj,
  keepModels,
  keyOf,
  limitFor,
  modelsFromRows,
  str,
  todayTokens,
  usageCacheDue,
  usageDayKey,
  usageRefreshIntervalMs,
  windowResetMs,
} from "./core.mjs"
import { SEED_ROWS } from "./seed.mjs"
import {
  forgetUsageAccount,
  readUsageAccount,
  resolveUsageStateFile,
  updateUsageAccount,
  usageAccountId,
} from "./store.mjs"

// What a usable usage answer looks like: a 2xx whose body has the documented
// shape (and for the summary, the totals the Tokens row is built from). Anything
// else (HTML, some other JSON) says nothing about usage.
const usableSummary = (r) =>
  r.ok &&
  isObj(r.body) &&
  isObj(r.body.data) &&
  finite(r.body.data.total_tokens) !== undefined &&
  finite(r.body.data.request_count) !== undefined
const usableRows = (r) => r.ok && isObj(r.body) && Array.isArray(r.body.data)

// The usage card's own button: magpie runs auth.action on the click and reads the
// card again afterwards. It is how a manual refresh reaches the gateway at once
// even on a magpie that does not pass usageOpts.asked to plugins other than agy.
const USAGE_ACTIONS = [
  {
    id: USAGE_ACTION_REFRESH,
    label: "Refresh usage now",
    labels: { zh: "立即刷新用量", "zh-TW": "立即重新整理用量" },
  },
]

/**
 * VolcanoGatewayAuthPlugin is the one export the magpie plugin host calls. Every
 * exported function is treated as a plugin, so helpers live in core.mjs (and in
 * _internal below) rather than being exported on their own.
 */
export async function VolcanoGatewayAuthPlugin(input = {}, options = {}) {
  const opts = isObj(options) ? options : {}
  const magpie = input?.magpie

  // The gateway's consumer id for each signed-in key, learned from earlier
  // answers — /v1/models and /v1/usage/summary both echo `consumer` — so that
  // per-account limits still apply when today's summary call fails.
  const consumers = new Map()
  // The gateway base the config hook resolved (options.baseUrl, then the user's
  // provider entry); authorize() is not handed providerInfo, so it reads this.
  let resolvedApi = ""
  // Credit rates from the seed snapshot, to put back on seed-named models that
  // reached the models hook without them: magpie's config fold drops rate/rateWas
  // from the configured models, so the models hook is where they survive.
  const seedRates = new Map()
  for (const [id, m] of Object.entries(modelsFromRows(SEED_ROWS))) {
    if (m.rate === undefined) continue
    seedRates.set(id, m.rateWas !== undefined ? { rate: m.rate, rateWas: m.rateWas } : { rate: m.rate })
  }
  const withSeedRates = (models) => {
    if (!isObj(models)) return models
    let out = null
    for (const [id, m] of Object.entries(models)) {
      // A model that already carries a rate is a live/hosted one: never touch it.
      if (!isObj(m) || m.rate !== undefined) continue
      const seed = seedRates.get(id)
      if (!seed) continue
      out ??= { ...models }
      out[id] = { ...m, ...seed }
    }
    return out ?? models
  }
  const rememberConsumer = (key, res) => {
    const c = str(res?.body?.consumer)
    if (c) consumers.set(key, c)
  }

  // The provider editor's switch (auth.options): shown when the host supports it,
  // on by default for an older host that does not.
  const showTokenRow = () => {
    if (typeof magpie?.option !== "function") return true
    try {
      return magpie.option(PROVIDER, TOKEN_ROW_OPTION) === true
    } catch {
      return true
    }
  }

  // ---- usage cache ------------------------------------------------------------
  // magpie calls auth.usage at least once a minute (its own login cache is one
  // minute), so the plugin caches each account's reading itself: one upstream
  // round of four GETs per interval, one more on crossing a UTC+8 day, none while
  // a failure backoff runs. State lives in a file so a restart keeps the last
  // read's timestamp and reading.
  const nowFn = typeof opts.now === "function" ? opts.now : () => Date.now()
  const stateFile = resolveUsageStateFile(opts.cacheFile)
  const inflight = new Map() // account id -> { promise, controller, waiters }
  const lastHookAt = new Map() // account id -> when this host last finished auth.usage
  const generations = new Map() // account id -> bumped on a fresh sign-in to invalidate older reads
  // Magpie caches a login's reading for a minute; a read arriving sooner than
  // that is usually one the user started (the host cleared its cache). This is
  // only a best-effort hint: magpie 0.1.6649 passes usageOpts.asked to agy
  // plugins alone, and its Usage-page/CLI refresh does not clear this plugin's
  // own interval. The card action below is the reliable manual-refresh path.
  const MANUAL_HOOK_GAP_MS = 59_000
  const MANUAL_FORCE_MIN_ATTEMPT_AGE_MS = 15_000

  const seedConsumer = (key, reading) => {
    const c = str(reading?.consumer)
    if (c) consumers.set(key, c)
  }

  const usageResult = (reading, key, now) => {
    seedConsumer(key, reading)
    const consumer = str(reading?.consumer)
    return {
      ...buildUsage({
        now,
        credits: isObj(reading?.credits) ? reading.credits : {},
        consumer,
        tokens: reading?.tokens ?? null,
        limitOf: (window) => limitFor(opts, consumer, window),
        tokenRow: showTokenRow(),
      }),
      actions: USAGE_ACTIONS,
    }
  }

  const renderOutcome = (outcome, key, now) => {
    const entry = outcome?.entry ?? null
    const reading = entry?.reading ?? null
    const today = usageDayKey(now)
    const refusal = outcome?.kind === "refused" || entry?.refused === true
    if (refusal) {
      const error =
        outcome?.kind === "refused"
          ? outcome.error
          : str(entry?.lastError) || outcome?.error || "火山网关拒绝了这个 API Key，请重新登录"
      return { error, signIn: "expired", windows: [], actions: USAGE_ACTIONS }
    }
    // A cached reading is served only for the day it was read on: yesterday's
    // figures must not stand in for today's when the day-crossing read failed.
    if (reading && usageDayKey(entry.updatedAt) === today) return usageResult(reading, key, now)
    const error = outcome?.error || str(entry?.lastError) || "火山网关暂时不可用"
    return { error, windows: [], actions: USAGE_ACTIONS }
  }

  // A slower read that started before another attempt finished must not overwrite
  // that newer attempt's result when it comes back later. A timestamp ahead of
  // this read's completion is corrupt/clock skew, not a newer attempt, so it must
  // not block the read from replacing it.
  const isStale = (prev, startedAt, now) => {
    const at = finite(prev?.attemptedAt)
    const st = finite(startedAt)
    const end = finite(now)
    return at !== undefined && st !== undefined && at > st && (end === undefined || at <= end)
  }

  const recordFailure = (id, { now, today, resetFailures, error, refused, startedAt }) =>
    updateUsageAccount(stateFile, id, (prev) => {
      if (isStale(prev, startedAt, now)) return prev
      const baseFailures = prev && !resetFailures && prev.day === today ? prev.failures : 0
      const failures = Math.min(50, baseFailures + 1)
      // A refusal lasts until a successful read: a later timeout/500 does not sign
      // the key back in or expose the reading from before the refusal.
      const wasRefused = prev?.refused === true
      const message = wasRefused && refused !== true ? str(prev?.lastError) || str(error) : str(error)
      return {
        ...(prev?.reading ? { reading: prev.reading, updatedAt: prev.updatedAt } : { updatedAt: 0 }),
        attemptedAt: now,
        day: today,
        failures,
        lastError: message.slice(0, 300),
        refused: refused === true || wasRefused,
      }
    })

  const recordSuccess = (id, { now, today, reading, complete, startedAt }) =>
    updateUsageAccount(stateFile, id, (prev) => {
      if (isStale(prev, startedAt, now)) return prev
      const baseFailures = prev && prev.day === today ? prev.failures : 0
      const failures = complete ? 0 : Math.min(50, baseFailures + 1)
      return {
        reading,
        updatedAt: now,
        attemptedAt: now,
        day: today,
        failures,
        lastError: complete ? "" : "火山网关返回的用量数据不完整",
        refused: false,
      }
    })

  // doFetch is one upstream read of all four endpoints, then one cache update.
  // It never throws and answers { kind: "ok" | "partial" | "refused" | "failed" | "aborted", error?, entry? }.
  // startedAt marks when the read began (so a slower older read cannot overwrite a
  // newer attempt); the recorded timestamps are taken when the read finishes.
  const doFetch = async (key, base, { startedAt, resetFailures, signal, gen }) => {
    const id = usageAccountId(base, key)
    const current = () => (generations.get(id) ?? 0) === gen
    const finished = () => {
      const at = nowFn()
      return { now: at, today: usageDayKey(at) }
    }
    try {
      // One round trip each, in parallel: today's summary (consumer id and token
      // totals) and the Credit sums of the three windows from by-model.
      const [sumToday, byToday, byWeek, byMonth] = await Promise.all([
        getJson(`${base}/usage/summary?window=today`, { key, signal }),
        getJson(`${base}/usage/by-model?window=today`, { key, signal }),
        getJson(`${base}/usage/by-model?window=week`, { key, signal }),
        getJson(`${base}/usage/by-model?window=month`, { key, signal }),
      ])
      const all = [sumToday, byToday, byWeek, byMonth]
      if (signal?.aborted || all.every((r) => r.aborted) || !current()) return { kind: "aborted" }
      const refused = all.find((r) => r.status === 401 || r.status === 403)
      if (refused) {
        const error = `火山网关拒绝了这个 API Key（HTTP ${refused.status}），请重新登录`
        const { now, today } = finished()
        const entry = recordFailure(id, { now, today, resetFailures, error, refused: true, startedAt })
        return { kind: "refused", error, entry }
      }
      const summaryOk = usableSummary(sumToday)
      const rowsOk = { today: usableRows(byToday), week: usableRows(byWeek), month: usableRows(byMonth) }
      // A 2xx that is not the usage shape (HTML, some other JSON) is as useless
      // as an error: if none of the four carries data, say so.
      if (!summaryOk && !rowsOk.today && !rowsOk.week && !rowsOk.month) {
        const error = all.every((r) => !r.ok) ? describeFailure(all[0]) : "火山网关返回的用量数据无法解析"
        const { now, today } = finished()
        const entry = recordFailure(id, { now, today, resetFailures, error, refused: false, startedAt })
        return { kind: "failed", error, entry }
      }
      const summary = summaryOk ? sumToday.body : null
      if (summary) rememberConsumer(key, sumToday)
      const credits = {
        today: rowsOk.today ? creditFromByModel(byToday.body) : null,
        week: rowsOk.week ? creditFromByModel(byWeek.body) : null,
        month: rowsOk.month ? creditFromByModel(byMonth.body) : null,
      }
      // The summary names the account. When it did not answer (or had no
      // consumer) fall back to what earlier answers said and, if per-account
      // limits are configured, ask /v1/models once — the gateway echoes the
      // consumer id there too.
      let consumer =
        str(summary?.consumer) || consumers.get(key) || str(readUsageAccount(stateFile, id)?.reading?.consumer) || ""
      const hasAccountLimits = isObj(opts.limits) && Object.keys(opts.limits).length > 0
      if (!consumer && hasAccountLimits) {
        const echo = await getJson(`${base}/models`, { key, signal })
        if (signal?.aborted || echo.aborted || !current()) return { kind: "aborted" }
        if (echo.ok) {
          rememberConsumer(key, echo)
          consumer = consumers.get(key) || ""
        }
      }
      const tokens = todayTokens(summary, rowsOk.today ? byToday.body : null)
      const complete =
        credits.today !== null && credits.week !== null && credits.month !== null && tokens !== null
      const reading = { credits, consumer, tokens }
      const { now, today } = finished()
      const entry = recordSuccess(id, { now, today, reading, complete, startedAt })
      return { kind: complete ? "ok" : "partial", error: "", entry }
    } catch (e) {
      if (signal?.aborted || !current()) return { kind: "aborted" }
      const error = `火山网关用量请求失败（${String(e?.message || e).slice(0, 160)}）`
      const { now, today } = finished()
      const entry = recordFailure(id, { now, today, resetFailures, error, refused: false, startedAt })
      return { kind: "failed", error, entry }
    }
  }

  const releaseFlight = (flight) => {
    flight.waiters--
    if (flight.waiters <= 0 && !flight.controller.signal.aborted) flight.controller.abort()
  }

  const awaitFlight = (flight, signal) => {
    if (!signal) return flight.promise
    if (signal.aborted) {
      releaseFlight(flight)
      return Promise.resolve({ kind: "aborted" })
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (v) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        resolve(v)
      }
      const onAbort = () => {
        finish({ kind: "aborted" })
        releaseFlight(flight)
      }
      signal.addEventListener("abort", onAbort, { once: true })
      flight.promise.then(
        (v) => finish(v),
        (e) => finish({ kind: "failed", error: String(e?.message || e), entry: null })
      )
    })
  }

  // runUsage serves a cached entry or starts (or joins) one upstream read.
  const runUsage = async (key, base, { force = false, signal } = {}) => {
    const id = usageAccountId(base, key)
    const now = nowFn()
    const entry = readUsageAccount(stateFile, id)
    const decision = force
      ? { due: true, reason: "manual", resetFailures: false }
      : usageCacheDue(entry, now, usageRefreshIntervalMs(opts))
    if (!decision.due) return { kind: "cache", entry }
    let flight = inflight.get(id)
    // A flight whose last waiter left is aborted but stays in the map until its
    // fetches settle: a new caller must start a fresh read, not join the dead one.
    if (flight?.controller.signal.aborted) {
      if (inflight.get(id) === flight) inflight.delete(id)
      flight = null
    }
    if (!flight) {
      const controller = new AbortController()
      const gen = generations.get(id) ?? 0
      let created
      const promise = doFetch(key, base, {
        startedAt: now,
        resetFailures: decision.resetFailures,
        signal: controller.signal,
        gen,
      }).finally(() => {
        if (inflight.get(id) === created) inflight.delete(id)
      })
      created = { promise, controller, waiters: 1 }
      flight = created
      inflight.set(id, flight)
    } else {
      flight.waiters++
    }
    return awaitFlight(flight, signal)
  }

  const actionMessage = (outcome) => {
    switch (outcome?.kind) {
      case "ok":
        return {
          message: "用量已刷新",
          messages: { zh: "用量已刷新", "zh-TW": "用量已重新整理", en: "Usage refreshed" },
        }
      case "partial":
        return {
          message: "用量已刷新（部分数据暂不可用）",
          messages: {
            zh: "用量已刷新（部分数据暂不可用）",
            "zh-TW": "用量已重新整理（部分資料暫不可用）",
            en: "Usage refreshed (some data unavailable)",
          },
        }
      case "refused":
      case "failed": {
        const why = str(outcome.error) || "火山网关暂时不可用"
        return {
          message: `刷新失败：${why}`,
          messages: {
            zh: `刷新失败：${why}`,
            "zh-TW": `重新整理失敗：${why}`,
            en: `Refresh failed: ${why}`,
          },
        }
      }
      case "aborted":
        return { message: "已取消", messages: { zh: "已取消", "zh-TW": "已取消", en: "Cancelled" } }
      default:
        return { message: "用量已是最新", messages: { zh: "用量已是最新", "zh-TW": "用量已是最新", en: "Usage is already up to date" } }
    }
  }

  const apiKeyMethod = {
    type: "api",
    label: "Volcano Gateway API Key",
    labels: { zh: "火山网关 API Key", "zh-TW": "火山閘道 API Key" },
    // magpie asks for an API method's key itself and does not hand it to authorize;
    // keyless makes the secret question below the only one, so authorize can check
    // the key it is given and return it.
    keyless: true,
    prompts: [
      {
        type: "password",
        key: "key",
        message: "火山网关 API Key（控制台里的 Key，UUID 格式）",
        messages: {
          en: "Volcano Gateway API key (the UUID-shaped key from the gateway console)",
          "zh-TW": "火山閘道 API Key（控制台裡的 Key，UUID 格式）",
        },
        placeholder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        validate: (v) => (str(v) ? undefined : "请输入 API Key / Enter the API key"),
      },
    ],
    async authorize(inputs, ctx = {}) {
      const key = str(inputs?.key)
      if (!key) return { type: "failed", error: "请输入火山网关 API Key" }
      // Check the key against the gateway before saving it. Prefer options.baseUrl,
      // then the address the config hook resolved (the user's provider entry).
      const base = apiBase(str(opts.baseUrl) || resolvedApi || DEFAULT_ROOT)
      const res = await getJson(`${base}/models`, { key, signal: ctx?.signal })
      if (res.aborted) return { type: "failed", error: "已取消" }
      if (res.status === 401 || res.status === 403) {
        return { type: "failed", error: `火山网关拒绝了这个 API Key（HTTP ${res.status}），请检查后重试` }
      }
      if (res.status > 0 && !res.ok) return { type: "failed", error: `火山网关返回 HTTP ${res.status}` }
      if (!res.ok) return { type: "failed", error: res.error || "连不上火山网关" }
      if (!Array.isArray(res.body?.data)) {
        return { type: "failed", error: "火山网关返回的不是模型列表，请检查网关地址（baseUrl）" }
      }
      rememberConsumer(key, res)
      // A fresh sign-in starts a fresh usage cache: invalidate any read that began
      // before it (it must not write its old refusal/reading afterwards) and forget
      // the stored entry (only writes when an entry exists).
      const id = usageAccountId(base, key)
      generations.set(id, (generations.get(id) ?? 0) + 1)
      const flight = inflight.get(id)
      if (flight) {
        inflight.delete(id)
        flight.controller.abort()
      }
      lastHookAt.delete(id)
      forgetUsageAccount(stateFile, id)
      return { type: "success", key }
    },
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      const was = isObj(cfg.provider[PROVIDER]) ? cfg.provider[PROVIDER] : {}
      // options.baseUrl wins, then the user's own provider entry, then the live gateway.
      const api = apiBase(str(opts.baseUrl) || str(was.api) || DEFAULT_ROOT)
      resolvedApi = api
      cfg.provider[PROVIDER] = {
        ...was,
        name: str(was.name) || PROVIDER_NAME,
        npm: str(was.npm) || NPM,
        api,
        models: {
          // Seed entries from the last known catalog; the models hook replaces them
          // with the signed-in account's live list. The user's own models win.
          ...modelsFromRows(SEED_ROWS, { api }),
          ...(isObj(was.models) ? was.models : {}),
        },
      }
    },

    provider: {
      id: PROVIDER,
      async models(providerInfo, { auth, signal } = {}) {
        const given = isObj(providerInfo?.models) ? providerInfo.models : {}
        const key = keyOf(auth)
        if (!key) return withSeedRates(providerInfo?.models ?? given)
        const base = baseFor(providerInfo, opts)
        const res = await getJson(`${base}/models`, { key, signal })
        // The host gave up on this listing: hand back what it gave us.
        if (res.aborted) return providerInfo?.models ?? given
        if (res.status === 401 || res.status === 403) {
          // Mark the account as needing a new sign-in (host.js: signIn "expired").
          throw Object.assign(new Error(`火山网关拒绝了这个 API Key（HTTP ${res.status}），请重新登录`), { signIn: "expired" })
        }
        // Keep the list magpie already had (the last good one) and say why.
        if (!res.ok) return keepModels(withSeedRates(given), describeListFailure(res))
        rememberConsumer(key, res)
        const rows = Array.isArray(res.body?.data) ? res.body.data : null
        if (!rows) return keepModels(withSeedRates(given), "火山网关返回的模型列表无法解析")
        const models = modelsFromRows(rows, { api: base })
        if (!Object.keys(models).length) {
          return keepModels(withSeedRates(given), rows.length ? "火山网关返回的模型都缺少 id，无法解析" : "火山网关返回了空的模型列表")
        }
        return models
      },
    },

    auth: {
      provider: PROVIDER,
      methods: [apiKeyMethod],
      options: AUTH_OPTIONS,

      async loader(getAuth, providerInfo) {
        const auth = await getAuth()
        const key = keyOf(auth)
        if (!key) return {}
        return { baseURL: baseFor(providerInfo, opts), apiKey: key }
      },

      async usage(getAuth, providerInfo, usageOpts = {}) {
        const auth = await getAuth()
        const key = keyOf(auth)
        if (!key) return {}
        const signal = usageOpts?.signal
        if (signal?.aborted) return {}
        const base = baseFor(providerInfo, opts)
        const id = usageAccountId(base, key)
        const now = nowFn()
        const prevHook = lastHookAt.get(id)
        const asked = usageOpts?.asked === true
        const quick = prevHook !== undefined && now - prevHook >= 0 && now - prevHook < MANUAL_HOOK_GAP_MS
        let force = asked || quick
        if (force && !asked) {
          // Don't repeat a read that just ran (a page opened right after an
          // automatic read, or the hook called right after the card action).
          const entry = readUsageAccount(stateFile, id)
          const at = finite(entry?.attemptedAt)
          if (at !== undefined && now - at < MANUAL_FORCE_MIN_ATTEMPT_AGE_MS) force = false
        }
        let outcome
        try {
          outcome = await runUsage(key, base, { force, signal })
        } finally {
          // Completion time, not entry time: concurrent calls see the same previous
          // hook (so they are not mistaken for a manual refresh), and a slow read's
          // follow-up still falls inside the grace window.
          lastHookAt.set(id, nowFn())
        }
        if (outcome.kind === "aborted") return {}
        return renderOutcome(outcome, key, nowFn())
      },

      async action(getAuth, providerInfo, actionOpts = {}) {
        const id = str(actionOpts?.id)
        if (id !== USAGE_ACTION_REFRESH) return { message: `未知操作：${id}` }
        const auth = await getAuth()
        const key = keyOf(auth)
        if (!key) return { message: "尚未登录" }
        const signal = actionOpts?.signal
        if (signal?.aborted) return { message: "已取消" }
        const base = baseFor(providerInfo, opts)
        // The action reads at once and writes the fresh reading to the cache.
        // magpie's immediate card re-read (the same login user) takes that cache
        // rather than starting a second read.
        lastHookAt.delete(usageAccountId(base, key))
        const outcome = await runUsage(key, base, { force: true, signal })
        return actionMessage(outcome)
      },
    },
  }
}

// for tests and debugging; magpie ignores non-function exports other than { server }.
// Only what the tests reach through the plugin entry: everything else is in core.mjs.
export const _internal = {
  DEFAULT_ROOT,
  FALLBACK,
  FALLBACK_WHY,
  NPM,
  PROVIDER,
  PROVIDER_NAME,
  SEED_ROWS,
  TOKEN_ROW_OPTION,
  WINDOWS,
  getJson,
  windowResetMs,
}
