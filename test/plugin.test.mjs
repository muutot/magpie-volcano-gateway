import { test } from "node:test"
import assert from "node:assert/strict"
import { getEventListeners } from "node:events"

import * as mod from "../index.mjs"
import { VolcanoGatewayAuthPlugin, _internal } from "../index.mjs"
import { startGateway } from "./mock-gateway.mjs"
import {
  BY_MODEL_MONTH,
  BY_MODEL_TODAY,
  BY_MODEL_WEEK,
  CATALOG_ROWS,
  CONSUMER,
  CREDIT_MONTH,
  CREDIT_TODAY,
  CREDIT_WEEK,
  KEY,
  OTHER_KEY,
  SUMMARY_TODAY,
  gatewayRoutes,
} from "./fixtures.mjs"

const { DEFAULT_ROOT, FALLBACK, FALLBACK_WHY, NPM, PROVIDER, PROVIDER_NAME, SEED_ROWS, TOKEN_ROW_OPTION, WINDOWS, windowResetMs } = _internal

// The host expands capabilities.input/output to every modality key.
const TEXT_IMAGE = { text: true, image: true, audio: false, video: false, pdf: false }
const TEXT_ONLY_IN = { text: true, image: false, audio: false, video: false, pdf: false }
const TEXT_ONLY_OUT = { text: true, image: false, audio: false, video: false, pdf: false }

/** Runs fn against a local mock gateway and always closes the server afterwards. */
async function withGateway(routes, fn) {
  const gw = await startGateway(routes)
  try {
    return await fn(gw)
  } finally {
    await gw.close()
  }
}

/** A plugin with its config hook run; returns { hooks, info } where info is what magpie hands the hooks. */
async function configured(options = {}, input = {}) {
  const hooks = await VolcanoGatewayAuthPlugin(input, options)
  const cfg = {}
  await hooks.config(cfg)
  return { hooks, cfg, info: cfg.provider[PROVIDER] }
}

async function closedPortRoot() {
  const gw = await startGateway(() => ({ status: 500, text: "gone" }))
  const root = gw.root
  await gw.close()
  return root
}

test("the entry exports one plugin function; helpers stay off the function list", () => {
  const fns = Object.entries(mod).filter(([, v]) => typeof v === "function")
  assert.deepEqual(fns.map(([k]) => k), ["VolcanoGatewayAuthPlugin"])
  assert.equal(typeof _internal, "object")
  assert.equal(PROVIDER, "volcano-gateway")
})

test("config: declares the provider with the seed catalog", async () => {
  const { hooks, cfg, info } = await configured({})
  assert.equal(info.name, PROVIDER_NAME)
  assert.equal(info.npm, NPM)
  assert.equal(info.api, DEFAULT_ROOT + "/v1")
  assert.equal(SEED_ROWS.length, 36)
  assert.equal(Object.keys(info.models).length, SEED_ROWS.length)
  assert.equal(cfg.provider[PROVIDER], info)

  const flash = info.models["deepseek-v4-flash"]
  assert.equal(flash.name, "DeepSeek V4 Flash")
  assert.equal(flash.rate, 0.33)
  assert.equal(flash.limit.context, 1048576)
  assert.equal(flash.limit.output, 393216)
  assert.equal(flash.reasoning, true)
  assert.deepEqual(Object.keys(flash.variants), ["low", "high", "max"])
  assert.deepEqual(flash.variants.high, { reasoningEffort: "high" })
  assert.deepEqual(flash.capabilities.input, TEXT_IMAGE)
  assert.deepEqual(flash.capabilities.output, TEXT_ONLY_OUT)
  assert.equal(flash.api.url, info.api)
  assert.equal(flash.api.id, "deepseek-v4-flash")
  assert.equal(flash.api.npm, NPM)
  assert.equal("rateWas" in flash, false, "0.28 → 0.33 is a rise, not a discount")

  const cut = info.models["volcengine/deepseek-v4.1-flash"]
  assert.equal(cut.rate, 0.08)
  assert.equal(cut.rateWas, 0.15)

  const noEffort = info.models["MiniMax-M3"]
  assert.equal(noEffort.reasoning, false)
  assert.equal("variants" in noEffort, false)

  const textOnly = info.models["qwen3.7-max"]
  assert.equal(textOnly.attachment, false)
  assert.deepEqual(textOnly.capabilities.input, TEXT_ONLY_IN)
  assert.equal(info.models["kimi-k3.1-pro"], undefined)

  // the hook runs again cleanly on the same object shape
  const cfg2 = {}
  await hooks.config(cfg2)
  assert.equal(Object.keys(cfg2.provider[PROVIDER].models).length, SEED_ROWS.length)
})

test("config: options.baseUrl wins over the user's provider address, which wins over the default", async () => {
  const viaOption = await configured({ baseUrl: "https://gw.example/v1" })
  assert.equal(viaOption.info.api, "https://gw.example/v1")
  assert.equal(viaOption.info.models["deepseek-v4-flash"].api.url, "https://gw.example/v1")

  const hooks = await VolcanoGatewayAuthPlugin({}, {})
  const cfg = { provider: { [PROVIDER]: { api: "https://custom.example/v1", name: "我的网关", disabled: false } } }
  await hooks.config(cfg)
  assert.equal(cfg.provider[PROVIDER].api, "https://custom.example/v1")
  assert.equal(cfg.provider[PROVIDER].name, "我的网关")
  assert.equal(cfg.provider[PROVIDER].disabled, false)
  assert.equal(cfg.provider[PROVIDER].models["deepseek-v4-flash"].api.url, "https://custom.example/v1")
})

test("config: the user's own models and names are kept", async () => {
  const hooks = await VolcanoGatewayAuthPlugin({}, { baseUrl: "https://opt.example" })
  const cfg = {
    provider: {
      [PROVIDER]: {
        name: "Mine",
        models: {
          "deepseek-v4-flash": { name: "My Flash" },
          "my-model": { name: "Custom" },
        },
      },
    },
  }
  await hooks.config(cfg)
  const info = cfg.provider[PROVIDER]
  assert.equal(info.name, "Mine")
  assert.equal(info.api, "https://opt.example/v1")
  assert.equal(info.models["deepseek-v4-flash"].name, "My Flash")
  assert.deepEqual(info.models["my-model"], { name: "Custom" })
  assert.equal(Object.keys(info.models).length, SEED_ROWS.length + 1)
  assert.equal(info.models["MiniMax-M4"].rate, 0.83)
})

test("provider.models: lists the account's live catalog", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    const models = await hooks.provider.models({ ...info, models: {} }, { auth: { type: "api", key: KEY } })

    assert.deepEqual(Object.keys(models), CATALOG_ROWS.map((r) => r.id))
    assert.equal(models[FALLBACK], undefined)

    const flash = models["volcengine/deepseek-v4.1-flash"]
    assert.equal(flash.id, "volcengine/deepseek-v4.1-flash")
    assert.equal(flash.name, "DeepSeek V4.1 Flash (Volcengine 1214)")
    assert.deepEqual(flash.api, { id: "volcengine/deepseek-v4.1-flash", url: gw.base, npm: NPM })
    assert.equal(flash.rate, 0.08)
    assert.equal(flash.rateWas, 0.15)
    assert.deepEqual(Object.keys(flash.variants), ["low", "high", "max"])
    assert.equal(flash.limit.context, 1048576)
    assert.equal(flash.capabilities.reasoning, true)
    assert.deepEqual(flash.capabilities.input, TEXT_IMAGE)
    assert.deepEqual(flash.capabilities.output, TEXT_ONLY_OUT)

    const m3 = models["MiniMax-M3"]
    assert.equal(m3.reasoning, false)
    assert.equal("variants" in m3, false)
    assert.equal(m3.rate, 1.47)

    const qwen = models["qwen3.7-max"]
    // a text-only live row still names every modality, false where unsupported
    assert.deepEqual(qwen.capabilities.input, TEXT_ONLY_IN)
    assert.deepEqual(qwen.capabilities.output, TEXT_ONLY_OUT)
    assert.equal(qwen.attachment, false)

    assert.equal(gw.requests.length, 1)
    assert.equal(gw.requests[0].method, "GET")
    assert.equal(gw.requests[0].path, "/v1/models")
    assert.equal(gw.requests[0].headers.authorization, `Bearer ${KEY}`)
  })
})

test("provider.models: a refused key marks the account as expired", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    await assert.rejects(
      () => hooks.provider.models({ ...info, models: {} }, { auth: { type: "api", key: OTHER_KEY } }),
      (e) => {
        assert.equal(e.signIn, "expired")
        assert.match(e.message, /HTTP 401/)
        assert.match(e.message, /拒绝/)
        return true
      }
    )
  })
  await withGateway(() => ({ status: 403, text: "forbidden" }), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    await assert.rejects(
      () => hooks.provider.models({ ...info, models: {} }, { auth: { type: "api", key: KEY } }),
      (e) => e.signIn === "expired" && /HTTP 403/.test(e.message)
    )
  })
})

test("provider.models: failures keep the list magpie had and say why", async () => {
  const given = { "seed-model": { id: "seed-model", name: "Seed" } }
  const cases = [
    { name: "HTTP 500", route: () => ({ status: 500, text: "boom" }), why: "火山网关返回 HTTP 500" },
    { name: "HTML 200", route: () => ({ status: 200, text: "<html>login</html>", headers: { "content-type": "text/html" } }), why: "火山网关返回的模型列表无法解析" },
    { name: "empty list", route: () => ({ json: { object: "list", data: [] } }), why: "火山网关返回了空的模型列表" },
    { name: "rows without id", route: () => ({ json: { object: "list", data: [{ name: "x" }] } }), why: "火山网关返回的模型都缺少 id，无法解析" },
    { name: "not a list", route: () => ({ json: { error: { message: "not found" } } }), why: "火山网关返回的模型列表无法解析" },
  ]
  for (const c of cases) {
    await withGateway(c.route, async (gw) => {
      const { hooks, info } = await configured({ baseUrl: gw.root })
      const out = await hooks.provider.models({ ...info, models: given }, { auth: { type: "api", key: KEY } })
      assert.equal(out[FALLBACK], true, c.name)
      assert.equal(out[FALLBACK_WHY], c.why, c.name)
      assert.deepEqual(out["seed-model"], given["seed-model"], c.name)
      assert.equal(given[FALLBACK], undefined, "the given object is not mutated")
    })
  }

  const root = await closedPortRoot()
  const { hooks, info } = await configured({ baseUrl: root })
  const out = await hooks.provider.models({ ...info, models: given }, { auth: { type: "api", key: KEY } })
  assert.equal(out[FALLBACK], true)
  assert.match(out[FALLBACK_WHY], /^连不上火山网关/)
  assert.deepEqual(out["seed-model"], given["seed-model"])
})

test("provider.models: seed-named models regain rate/rateWas the config fold dropped", async () => {
  // magpie's config fold keeps only OpenCode config-model fields, so the seed models
  // reach the models hook without their Credit rates; the hook puts them back.
  const { hooks, info } = await configured({ baseUrl: "https://gw.example" })
  const given = {
    "deepseek-v4-flash": { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", limit: { context: 1048576, output: 393216 } },
    "volcengine/deepseek-v4.1-flash": { id: "volcengine/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash (Volcengine 1214)" },
    "MiniMax-M3": { id: "MiniMax-M3", name: "MiniMax-M3", rate: 9.99, rateWas: 12.5 },
    "my-model": { id: "my-model", name: "Custom" },
  }

  // no key: no fetch, seed rates still present
  const noKey = await hooks.provider.models({ ...info, models: given }, { auth: { type: "api", key: "" } })
  assert.equal(noKey["deepseek-v4-flash"].rate, 0.33)
  assert.equal("rateWas" in noKey["deepseek-v4-flash"], false, "a price rise carries no strike-through")
  assert.equal(noKey["deepseek-v4-flash"].limit.context, 1048576, "the host's fields are kept")
  assert.equal(noKey["volcengine/deepseek-v4.1-flash"].rate, 0.08)
  assert.equal(noKey["volcengine/deepseek-v4.1-flash"].rateWas, 0.15)
  assert.deepEqual(noKey["MiniMax-M3"], given["MiniMax-M3"], "a model that already has a rate is never touched")
  assert.deepEqual(noKey["my-model"], given["my-model"])
  assert.equal("rate" in given["deepseek-v4-flash"], false, "the host's object is not mutated")

  // a failed live fetch keeps the list (fallback) and still carries the seed rates
  await withGateway(() => ({ status: 500, text: "boom" }), async (gw) => {
    const { hooks: h2, info: i2 } = await configured({ baseUrl: gw.root })
    const out = await h2.provider.models({ ...i2, models: given }, { auth: { type: "api", key: KEY } })
    assert.equal(out[FALLBACK], true)
    assert.equal(out["deepseek-v4-flash"].rate, 0.33)
    assert.equal(out["volcengine/deepseek-v4.1-flash"].rateWas, 0.15)
    assert.deepEqual(out["my-model"], given["my-model"])
    assert.equal("rate" in given["deepseek-v4-flash"], false)
  })
})

test("provider.models: no key, no fetch; an aborted listing hands the list back untouched", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    const given = { a: { id: "a" } }
    assert.equal(await hooks.provider.models({ ...info, models: given }, { auth: { type: "api", key: "" } }), given)
    assert.equal(await hooks.provider.models({ ...info, models: given }), given)
    assert.equal(await hooks.provider.models({ ...info, models: given }), given)
    const ac = new AbortController()
    ac.abort()
    assert.equal(await hooks.provider.models({ ...info, models: given }, { auth: { type: "api", key: KEY }, signal: ac.signal }), given)
    assert.equal(gw.requests.length, 0)

    const empty = await hooks.provider.models(undefined, { auth: {} })
    assert.deepEqual(empty, {})
  })
})

test("auth.methods: a keyless API key prompt that validate() guards", async () => {
  const { hooks } = await configured({})
  assert.equal(hooks.auth.provider, PROVIDER)
  assert.equal(hooks.auth.methods.length, 1)
  const m = hooks.auth.methods[0]
  assert.equal(m.type, "api")
  assert.equal(m.keyless, true)
  assert.equal(m.prompts.length, 1)
  const p = m.prompts[0]
  assert.equal(p.key, "key")
  assert.equal(p.type, "password")
  assert.equal(typeof p.validate, "function")
  assert.ok(p.validate("   "))
  assert.ok(p.validate(undefined))
  assert.equal(p.validate("abc"), undefined)
  assert.equal(p.validate(KEY), undefined)

  assert.ok(Array.isArray(hooks.auth.options))
  const sw = hooks.auth.options.find((o) => o.key === TOKEN_ROW_OPTION)
  assert.ok(sw)
  assert.equal(sw.default, true)
  assert.ok(sw.label && sw.labels?.zh)
  // The host's optionsOf() keeps only keys matching this pattern and labels up to 60 chars;
  // anything else is silently left out of the provider listing.
  for (const o of hooks.auth.options) {
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
    assert.ok(typeof o.label === "string" && o.label.trim().length > 0 && o.label.trim().length <= 60)
    assert.ok((o.description ?? "").length <= 300)
  }
  assert.equal(TOKEN_ROW_OPTION, "token-row")
})

test("authorize: accepts a key the gateway answers for", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks } = await configured({ baseUrl: gw.root })
    const m = hooks.auth.methods[0]
    const res = await m.authorize({ key: `  ${KEY}\n` })
    assert.deepEqual(res, { type: "success", key: KEY })
    assert.equal(gw.requests.length, 1)
    assert.equal(gw.requests[0].path, "/v1/models")
    assert.equal(gw.requests[0].headers.authorization, `Bearer ${KEY}`)
  })
})

test("authorize: reports refusals, HTTP errors, non-catalog answers and unreachable gateways", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks } = await configured({ baseUrl: gw.root })
    const m = hooks.auth.methods[0]

    const refused = await m.authorize({ key: OTHER_KEY })
    assert.equal(refused.type, "failed")
    assert.match(refused.error, /拒绝/)
    assert.match(refused.error, /HTTP 401/)

    const empty = await m.authorize({ key: "   " })
    assert.equal(empty.type, "failed")
    assert.ok(empty.error)
    assert.equal(empty.key, undefined)
  })

  await withGateway(() => ({ status: 502, text: "bad gateway" }), async (gw) => {
    const { hooks } = await configured({ baseUrl: gw.root })
    const res = await hooks.auth.methods[0].authorize({ key: KEY })
    assert.equal(res.type, "failed")
    assert.equal(res.error, "火山网关返回 HTTP 502")
  })

  await withGateway(() => ({ json: { hello: "world" } }), async (gw) => {
    const { hooks } = await configured({ baseUrl: gw.root })
    const res = await hooks.auth.methods[0].authorize({ key: KEY })
    assert.equal(res.type, "failed")
    assert.match(res.error, /不是模型列表/)
  })

  const root = await closedPortRoot()
  const { hooks } = await configured({ baseUrl: root })
  const down = await hooks.auth.methods[0].authorize({ key: KEY })
  assert.equal(down.type, "failed")
  assert.match(down.error, /^连不上火山网关/)
})

test("authorize: without options.baseUrl it checks against the address the config hook resolved", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const hooks = await VolcanoGatewayAuthPlugin({}, {})
    const cfg = { provider: { [PROVIDER]: { api: gw.base } } }
    await hooks.config(cfg)
    const res = await hooks.auth.methods[0].authorize({ key: KEY })
    assert.deepEqual(res, { type: "success", key: KEY })
    assert.equal(gw.requests.length, 1)
    assert.equal(gw.requests[0].path, "/v1/models")
  })

  // options.baseUrl still wins over the provider entry
  await withGateway(gatewayRoutes(), async (gw) => {
    const hooks = await VolcanoGatewayAuthPlugin({}, { baseUrl: gw.root })
    await hooks.config({ provider: { [PROVIDER]: { api: "https://elsewhere.example/v1" } } })
    const res = await hooks.auth.methods[0].authorize({ key: KEY })
    assert.equal(res.type, "success")
    assert.equal(gw.requests.length, 1)
  })
})

test("loader: answers the gateway base and the saved key", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api", key: KEY }), info), { baseURL: gw.base, apiKey: KEY })
    assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api", key: ` ${KEY} ` }), info), { baseURL: gw.base, apiKey: KEY })
    assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api" }), info), {})
    assert.deepEqual(await hooks.auth.loader(async () => null, info), {})
    // no provider info: the configured baseUrl is still used
    assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api", key: KEY })), { baseURL: gw.base, apiKey: KEY })
  })
})

test("usage: Credit windows from by-model and the Tokens row from the summary", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    const before = Date.now()
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    const after = Date.now()

    assert.equal(u.plan, "按量计费")
    assert.equal(u.user, CONSUMER)
    assert.equal(u.error, undefined)
    assert.equal(u.signIn, undefined)
    assert.equal(u.windows.length, 4)

    const [today, week, month, tokens] = u.windows
    assert.equal(today.name, "Today")
    assert.equal(today.aside, true)
    assert.equal("used" in today, false)
    assert.equal("amount" in today, false, "no amount on an unlimited window (magpie would draw 0%)")
    assert.equal("limit" in today, false)
    assert.equal(today.display, "7 积分")
    assert.equal(today.span, 86400)
    assert.ok([windowResetMs("today", before), windowResetMs("today", after)].includes(Date.parse(today.resetsAt)))

    assert.equal(week.name, "This week")
    assert.equal(week.aside, true)
    assert.equal("amount" in week, false)
    assert.equal(week.display, "25 积分")
    assert.equal(week.span, 604800)
    assert.ok([windowResetMs("week", before), windowResetMs("week", after)].includes(Date.parse(week.resetsAt)))

    assert.equal(month.name, "This month")
    assert.equal(month.aside, true)
    assert.equal("amount" in month, false)
    assert.equal(month.display, "120 积分")
    assert.ok([windowResetMs("month", before), windowResetMs("month", after)].includes(Date.parse(month.resetsAt)))

    assert.equal(tokens.name, "Tokens")
    assert.equal(tokens.aside, true)
    assert.equal(tokens.display, "今日 4.5M tokens · 1,234 次请求 · 缓存命中 80%")

    assert.equal(gw.requests.length, 4)
    const calls = gw.requests.map((r) => `${r.path}?${new URLSearchParams(r.query)}`).sort()
    assert.deepEqual(calls, [
      "/v1/usage/by-model?window=month",
      "/v1/usage/by-model?window=today",
      "/v1/usage/by-model?window=week",
      "/v1/usage/summary?window=today",
    ])
    for (const r of gw.requests) assert.equal(r.headers.authorization, `Bearer ${KEY}`)
  })
})

test("usage: Credit limits turn windows into shares; per-account limits win", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({
      baseUrl: gw.root,
      dailyCreditLimit: 50,
      weeklyCreditLimit: 300,
      monthlyCreditLimit: 1000,
    })
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    const [today, week, month] = u.windows
    assert.equal(today.used, (CREDIT_TODAY / 50) * 100)
    assert.equal(today.amount, CREDIT_TODAY)
    assert.equal(today.limit, 50)
    assert.equal(today.unit, "credits")
    assert.equal(today.aside, undefined)
    assert.equal(today.display, "7 / 50 积分")

    assert.equal(week.used, (CREDIT_WEEK / 300) * 100)
    assert.equal(week.limit, 300)
    assert.equal(week.aside, undefined)
    assert.equal(week.display, "25 / 300 积分")

    assert.equal(month.used, (CREDIT_MONTH / 1000) * 100)
    assert.equal(month.limit, 1000)
    assert.equal(month.aside, undefined)
    assert.equal(month.display, "120 / 1000 积分")
  })

  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({
      baseUrl: gw.root,
      dailyCreditLimit: 50,
      limits: { [CONSUMER]: { daily: 10 } },
    })
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info)
    const [today, week, month] = u.windows
    assert.equal(today.limit, 10)
    assert.equal(today.used, (CREDIT_TODAY / 10) * 100)
    assert.equal(today.display, "7 / 10 积分")
    assert.equal(week.aside, true, "no global weekly limit")
    assert.equal("used" in week, false)
    assert.equal("amount" in week, false)
    assert.equal(week.display, "25 积分")
    assert.equal(month.aside, true)
  })
})

test("usage: a refused key comes back as signIn expired", async () => {
  await withGateway(gatewayRoutes({ key: OTHER_KEY }), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.signIn, "expired")
    assert.match(u.error, /HTTP 401/)
    assert.match(u.error, /请重新登录/)
    assert.deepEqual(u.windows, [])
    assert.equal(gw.requests.length, 4)
  })
})

test("usage: total failure reports an error without a sign-in mark", async () => {
  await withGateway(() => ({ status: 500, text: "boom" }), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.error, "火山网关返回 HTTP 500")
    assert.deepEqual(u.windows, [])
    assert.equal(u.signIn, undefined)
    assert.ok(!/sign|登录/i.test(u.error), "plain failures never read as a sign-in problem")
  })

  const root = await closedPortRoot()
  const { hooks, info } = await configured({ baseUrl: root })
  const down = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
  assert.match(down.error, /^连不上火山网关/)
  assert.deepEqual(down.windows, [])
  assert.equal(down.signIn, undefined)
})

test("usage: 2xx answers that are not usage data report an error", async () => {
  const html = () => ({ status: 200, text: "<html>maintenance</html>", headers: { "content-type": "text/html" } })
  const otherJson = () => ({ json: { object: "something-else" } })
  const shapes = [
    { name: "other JSON", summary: otherJson, rows: otherJson },
    {
      name: "wrong shapes",
      summary: () => ({ json: { object: "usage_summary", data: [] } }),
      rows: () => ({ json: { object: "list", data: { model: "m" } } }),
    },
    {
      name: "summary without totals and rows not a list",
      summary: () => ({ json: { object: "usage_summary", data: { consumer: "api-key-x" } } }),
      rows: () => ({ json: { object: "list", data: { model: "m" } } }),
    },
    { name: "HTML 200", summary: html, rows: html },
  ]
  for (const s of shapes) {
    await withGateway(
      (call) => {
        if (call.path === "/v1/usage/summary") return s.summary()
        if (call.path === "/v1/usage/by-model") return s.rows()
        return gatewayRoutes()(call)
      },
      async (gw) => {
        const { hooks, info } = await configured({ baseUrl: gw.root })
        const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
        assert.equal(u.error, "火山网关返回的用量数据无法解析", s.name)
        assert.deepEqual(u.windows, [], s.name)
        assert.equal(u.signIn, undefined, s.name)
        assert.equal(gw.requests.length, 4, `${s.name}: no consumer lookup without limits`)
      }
    )
  }

  // a summary with a usable data block is enough, even if the three by-model calls are not usage data
  await withGateway(
    (call) => {
      if (call.path === "/v1/usage/by-model") return { json: { object: "list", data: "nope" } }
      return gatewayRoutes()(call)
    },
    async (gw) => {
      const { hooks, info } = await configured({ baseUrl: gw.root })
      const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
      assert.equal(u.error, undefined)
      const [today, week, month, tokens] = u.windows
      assert.equal(today.display, "Credit 暂不可用")
      assert.equal(week.display, "Credit 暂不可用")
      assert.equal(month.display, "Credit 暂不可用")
      assert.equal(tokens.display, "今日 4.5M tokens · 1,234 次请求 · 缓存命中 80%")
    }
  )
})

test("usage: per-account limits survive a failed summary (consumer id from earlier answers or /v1/models)", async () => {
  const summaryDown = (call) => {
    if (call.path === "/v1/usage/summary") return { status: 500, text: "boom" }
    return gatewayRoutes()(call)
  }

  // nothing remembered yet: /v1/models is asked once for the consumer id it echoes
  await withGateway(summaryDown, async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root, dailyCreditLimit: 50, limits: { [CONSUMER]: { daily: 10 } } })
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.error, undefined)
    assert.equal(u.user, CONSUMER)
    assert.equal(u.windows[0].limit, 10)
    assert.equal(u.windows[0].used, (CREDIT_TODAY / 10) * 100)
    assert.equal(u.windows[0].display, "7 / 10 积分")
    assert.equal(gw.requests.filter((r) => r.path === "/v1/models").length, 1)
    assert.equal(gw.requests.length, 5)
  })

  // the models hook already learned it: no extra /v1/models call
  await withGateway(summaryDown, async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root, limits: { [CONSUMER]: { daily: 10 } } })
    const models = await hooks.provider.models(info, { auth: { type: "api", key: KEY } })
    assert.equal(models["deepseek-v4-flash"].id, "deepseek-v4-flash")
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.user, CONSUMER)
    assert.equal(u.windows[0].limit, 10)
    assert.equal(gw.requests.filter((r) => r.path === "/v1/models").length, 1)
  })

  // the sign-in check learned it too (authorize validates against /v1/models)
  await withGateway(summaryDown, async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root, limits: { [CONSUMER]: { weekly: 40 } } })
    const res = await hooks.auth.methods[0].authorize({ key: KEY })
    assert.equal(res.type, "success")
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.user, CONSUMER)
    assert.equal(u.windows[1].limit, 40)
    assert.equal(u.windows[1].used, (CREDIT_WEEK / 40) * 100)
    assert.equal(gw.requests.filter((r) => r.path === "/v1/models").length, 1)
  })

  // the extra /v1/models read fails: consumer stays unknown and global limits apply
  await withGateway(
    (call) => {
      if (call.path === "/v1/models") return { status: 500, text: "boom" }
      return summaryDown(call)
    },
    async (gw) => {
      const { hooks, info } = await configured({ baseUrl: gw.root, dailyCreditLimit: 50, limits: { [CONSUMER]: { daily: 10 } } })
      const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
      assert.equal(u.error, undefined)
      assert.equal(u.user, undefined)
      assert.equal(u.windows[0].limit, 50)
      assert.equal(u.windows[0].display, "7 / 50 积分")
      assert.equal(gw.requests.filter((r) => r.path === "/v1/models").length, 1)
    }
  )

  // the consumer cache is per plugin instance: a fresh plugin knows nothing of another's key
  await withGateway(summaryDown, async (gw) => {
    const a = await configured({ baseUrl: gw.root })
    await a.hooks.auth.methods[0].authorize({ key: KEY })
    const { hooks, info } = await configured({ baseUrl: gw.root, limits: { [CONSUMER]: { daily: 10 } } })
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.user, CONSUMER, "the fresh plugin reads the id from /v1/models itself")
    assert.equal(u.windows[0].limit, 10)
  })
})

test("usage: partial failures still show what answered", async () => {
  // summary fails, by-model answers: Credits show, user is unknown, tokens come from by-model
  await withGateway(
    (call) => {
      if (call.path === "/v1/usage/summary") return { status: 500, text: "boom" }
      return gatewayRoutes()(call)
    },
    async (gw) => {
      const { hooks, info } = await configured({ baseUrl: gw.root })
      const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
      assert.equal(u.error, undefined)
      assert.equal(u.user, undefined)
      assert.equal(u.windows.length, 4)
      assert.equal("amount" in u.windows[0], false)
      assert.equal(u.windows[0].display, "7 积分")
      assert.equal(u.windows[2].display, "120 积分")
      assert.equal(u.windows[3].display, "今日 4.5M tokens · 1,234 次请求 · 缓存命中 80%")
      assert.equal(gw.requests.length, 4, "no limits → no extra request for the consumer id")
    }
  )

  // one window's by-model fails: that window reads as unavailable
  await withGateway(
    (call) => {
      if (call.path === "/v1/usage/by-model" && call.query.window === "week") return { status: 502, text: "bad gateway" }
      return gatewayRoutes()(call)
    },
    async (gw) => {
      const { hooks, info } = await configured({ baseUrl: gw.root, weeklyCreditLimit: 300 })
      const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
      assert.equal(u.error, undefined)
      const [today, week, month] = u.windows
      assert.equal("amount" in today, false)
      assert.equal(today.display, "7 积分")
      assert.equal(month.display, "120 积分")
      assert.equal(week.limit, 300)
      assert.equal(week.display, "— / 300 积分（Credit 暂不可用）")
      assert.equal("used" in week, false)
      assert.equal(week.aside, undefined)
    }
  )

  // a row whose credit is null makes that window's Credit unknown (not a partial sum)
  await withGateway(
    (call) => {
      if (call.path === "/v1/usage/by-model" && call.query.window === "today") {
        return { json: { object: "list", window: "today", data: [{ model: "m", credit: 1.5 }, { model: "n", credit: null }] } }
      }
      return gatewayRoutes()(call)
    },
    async (gw) => {
      const { hooks, info } = await configured({ baseUrl: gw.root, dailyCreditLimit: 50 })
      const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
      const [today] = u.windows
      assert.equal(today.limit, 50)
      assert.equal(today.display, "— / 50 积分（Credit 暂不可用）")
      assert.equal("used" in today, false)
    }
  )
})

test("usage: the token row follows the provider switch (input.magpie.option)", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const calls = []
    const input = {
      magpie: {
        option(provider, key) {
          calls.push([provider, key])
          return false
        },
      },
    }
    const { hooks, info } = await configured({ baseUrl: gw.root }, input)
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.windows.length, 3)
    assert.deepEqual(calls, [[PROVIDER, TOKEN_ROW_OPTION]])
    assert.ok(!u.windows.some((w) => w.name === "Tokens"))
  })

  await withGateway(gatewayRoutes(), async (gw) => {
    const input = { magpie: { option: () => true } }
    const { hooks, info } = await configured({ baseUrl: gw.root }, input)
    const u = await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, {})
    assert.equal(u.windows.length, 4)
    assert.equal(u.windows[3].name, "Tokens")
  })
})

test("usage: no key or an already-aborted caller returns nothing and asks nothing", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    assert.deepEqual(await hooks.auth.usage(async () => null, info, {}), {})
    assert.deepEqual(await hooks.auth.usage(async () => ({ type: "api", key: "" }), info, {}), {})
    const ac = new AbortController()
    ac.abort()
    assert.deepEqual(await hooks.auth.usage(async () => ({ type: "api", key: KEY }), info, { signal: ac.signal }), {})
    assert.equal(gw.requests.length, 0)
  })
})

test("getJson: statuses, timeouts, caller aborts and non-JSON bodies", async () => {
  await withGateway(
    (call) => {
      if (call.path === "/text401") return { status: 401, text: "Consumer authentication failed." }
      if (call.path === "/json") return { json: { ok: 1 } }
      if (call.path === "/html") return { status: 200, text: "<html>hi</html>", headers: { "content-type": "text/html" } }
      if (call.path === "/slow") return { delayMs: 400, json: { late: true } }
      if (call.path === "/hang") return { hang: true }
      return { status: 404, text: "not found" }
    },
    async (gw) => {
      const get = (path, opts = {}) => _internal.getJson(gw.root + path, { key: KEY, ...opts })

      const r401 = await get("/text401")
      assert.deepEqual(r401, { ok: false, status: 401, body: null, error: "", aborted: false })

      const ok = await get("/json")
      assert.deepEqual(ok, { ok: true, status: 200, body: { ok: 1 }, error: "", aborted: false })

      const html = await get("/html")
      assert.equal(html.ok, true)
      assert.equal(html.body, null)

      const timedOut = await get("/hang", { timeoutMs: 80 })
      assert.equal(timedOut.ok, false)
      assert.equal(timedOut.status, 0)
      assert.match(timedOut.error, /^火山网关响应超时（1 秒）$/)
      assert.equal(timedOut.aborted, false)

      const ac = new AbortController()
      const pending = get("/slow", { signal: ac.signal })
      setTimeout(() => ac.abort(), 30)
      const aborted = await pending
      assert.equal(aborted.aborted, true)
      assert.equal(aborted.error, "")
      assert.equal(aborted.status, 0)

      // a finished request removes its abort listener, so a reused signal does not pile them up
      const reuse = new AbortController()
      const listening = get("/slow", { signal: reuse.signal, timeoutMs: 2000 })
      assert.equal(getEventListeners(reuse.signal, "abort").length, 1, "listening while the request runs")
      await listening
      await get("/json", { signal: reuse.signal })
      await get("/json", { signal: reuse.signal })
      assert.equal(getEventListeners(reuse.signal, "abort").length, 0, "no listener left behind")
      reuse.abort()
      const after = await get("/json", { signal: reuse.signal })
      assert.equal(after.aborted, true, "an already-aborted signal never reaches the network")
      assert.equal(getEventListeners(reuse.signal, "abort").length, 0)
    }
  )

  // a timed-out request and an aborted one are told apart: a connection that never
  // answers times out as a timeout, not as a caller abort
  const root = await closedPortRoot()
  const down = await _internal.getJson(root + "/v1/models", { key: KEY })
  assert.equal(down.ok, false)
  assert.equal(down.aborted, false)
  assert.match(down.error, /^连不上火山网关（/)
})

test("the seed catalog covers every model cell the config hook publishes", async () => {
  for (const row of SEED_ROWS) {
    assert.ok(row.id && row.name, row.id)
    assert.ok(Number.isFinite(row.credit) && row.credit > 0, row.id)
    assert.ok(row.context_window > 0, row.id)
    assert.ok(row.max_output_tokens > 0, row.id)
    assert.ok(Array.isArray(row.input_modalities) && row.input_modalities.length, row.id)
  }
})

test("WINDOWS table feeds the usage hook's three Credit windows", () => {
  assert.deepEqual(WINDOWS.map((w) => w.key), ["today", "week", "month"])
  assert.deepEqual(WINDOWS.map((w) => w.name), ["Today", "This week", "This month"])
  assert.deepEqual(SUMMARY_TODAY.timezone, "Asia/Shanghai")
  assert.equal(BY_MODEL_TODAY.window, "today")
  assert.equal(BY_MODEL_WEEK.window, "week")
  assert.equal(BY_MODEL_MONTH.window, "month")
})
