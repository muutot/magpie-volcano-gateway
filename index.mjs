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
//     /v1/usage/summary.
//
// Options (the plugin's second argument; set with
//   magpie plugin options magpie-volcano-gateway '{"dailyCreditLimit": 50}'
// — they live in the plugins.json entry's options and are not shown in magpie's
// provider editor, which only renders the declared switches below):
//   baseUrl             gateway root or its /v1 base (default: the live gateway)
//   dailyCreditLimit    Credit cap for the Today window (UTC+8); 0 = no limit
//   weeklyCreditLimit   Credit cap for the This week window (from Monday 00:00 UTC+8)
//   monthlyCreditLimit  Credit cap for the This month window (UTC+8); 0 = no limit
//   limits              per-account overrides keyed by the gateway's consumer id
//                       (the "consumer" field of /v1/usage/summary):
//                       { "api-key-…": { "daily": 20, "weekly": 100, "monthly": 400 } }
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
  windowResetMs,
} from "./core.mjs"
import { SEED_ROWS } from "./seed.mjs"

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
        // One round trip each, in parallel: today's summary (consumer id and token
        // totals) and the Credit sums of the three windows from by-model.
        const [sumToday, byToday, byWeek, byMonth] = await Promise.all([
          getJson(`${base}/usage/summary?window=today`, { key, signal }),
          getJson(`${base}/usage/by-model?window=today`, { key, signal }),
          getJson(`${base}/usage/by-model?window=week`, { key, signal }),
          getJson(`${base}/usage/by-model?window=month`, { key, signal }),
        ])
        const all = [sumToday, byToday, byWeek, byMonth]
        if (signal?.aborted || all.every((r) => r.aborted)) return {}
        const refused = all.find((r) => r.status === 401 || r.status === 403)
        if (refused) {
          return {
            error: `火山网关拒绝了这个 API Key（HTTP ${refused.status}），请重新登录`,
            signIn: "expired",
            windows: [],
          }
        }
        if (all.every((r) => !r.ok)) return { error: describeFailure(all[0]), windows: [] }
        // A 2xx that is not the usage shape (HTML, some other JSON) is as useless
        // as an error: if none of the four carries data, say so.
        const summaryOk = usableSummary(sumToday)
        const rowsOk = { today: usableRows(byToday), week: usableRows(byWeek), month: usableRows(byMonth) }
        if (!summaryOk && !rowsOk.today && !rowsOk.week && !rowsOk.month) {
          return { error: "火山网关返回的用量数据无法解析", windows: [] }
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
        let consumer = str(summary?.consumer) || consumers.get(key) || ""
        const hasAccountLimits = isObj(opts.limits) && Object.keys(opts.limits).length > 0
        if (!consumer && hasAccountLimits) {
          const echo = await getJson(`${base}/models`, { key, signal })
          if (signal?.aborted) return {}
          if (echo.ok) {
            rememberConsumer(key, echo)
            consumer = consumers.get(key) || ""
          }
        }
        return buildUsage({
          now: Date.now(),
          credits,
          consumer,
          summary,
          byModelToday: rowsOk.today ? byToday.body : null,
          limitOf: (window) => limitFor(opts, consumer, window),
          tokenRow: showTokenRow(),
        })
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
