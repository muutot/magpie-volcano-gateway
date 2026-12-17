import { test, after } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { getEventListeners } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"

import * as mod from "../index.mjs"
import { VolcanoGatewayAuthPlugin, _internal } from "../index.mjs"
import { USAGE_STATE_FILE, _resetUsageMemory, resolveUsageStateFile, usageAccountId } from "../store.mjs"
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

// Each plugin gets its own usage cache file unless the test names one (to check
// persistence across restarts or a shared cache); the folder is removed after the run.
let tmpRoot = ""
let cacheSeq = 0
function freshCacheFile() {
  tmpRoot ||= fs.mkdtempSync(path.join(os.tmpdir(), "volcano-gateway-test-"))
  return path.join(tmpRoot, `usage-cache-${++cacheSeq}.json`)
}
after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true })
})

/** A plugin with its config hook run; returns { hooks, info } where info is what magpie hands the hooks. */
async function configured(options = {}, input = {}) {
  const opts = { ...options }
  if (!opts.cacheFile) opts.cacheFile = freshCacheFile()
  const hooks = await VolcanoGatewayAuthPlugin(input, opts)
  const cfg = {}
  await hooks.config(cfg)
  return { hooks, cfg, info: cfg.provider[PROVIDER] }
}

// 2026-12-17 10:00 UTC+8, a Thursday.
const T0 = Date.UTC(2026, 11, 17, 2, 0, 0)
function makeClock(start = T0) {
  let now = start
  const fn = () => now
  fn.advance = (ms) => {
    now += ms
  }
  fn.set = (ms) => {
    now = ms
  }
  return fn
}
const usageCalls = (gw) => gw.requests.filter((r) => r.path.startsWith("/v1/usage/")).length
const readState = (file) => JSON.parse(fs.readFileSync(file, "utf8"))
const stateEntries = (file) => Object.values(readState(file).accounts ?? {})
const signedIn = (key = KEY) => ({ type: "api", key })
const useUsage = (p, key = KEY, opts = {}) => p.hooks.auth.usage(async () => signedIn(key), p.info, opts)
const useAction = (p, id = "refresh", opts = {}) => p.hooks.auth.action(async () => signedIn(), p.info, { id, ...opts })
const execFileAsync = promisify(execFile)
async function until(cond, ms = 2000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition")
    await new Promise((r) => setTimeout(r, 5))
  }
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
    assert.match(o.key, /^[A-Za-z0-9_-]{1,40}$/)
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

test("package metadata: declares an inline SVG provider icon", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const icon = pkg.magpie?.icon
  assert.match(icon ?? "", /^data:image\/svg\+xml;base64,/)
  const svg = Buffer.from(icon.slice(icon.indexOf(",") + 1), "base64").toString("utf8")
  assert.match(svg, /^<svg\b/)
  assert.ok(icon.length <= 1.5 * 1024 * 1024)
})

test("usage: reports the gateway consumer id as the account user", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const first = await p.hooks.auth.usage(async () => ({ type: "api", key: KEY }), p.info, {})
    assert.equal(first.user, CONSUMER)
    assert.equal(usageCalls(gw), 4)

    // A restarted host with no auth metadata still reports the cached consumer id.
    _resetUsageMemory(cacheFile)
    const restarted = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const cached = await restarted.hooks.auth.usage(async () => ({ type: "api", key: KEY }), restarted.info, {})
    assert.equal(cached.user, CONSUMER)
    assert.equal(usageCalls(gw), 4)
  })
})

test("loader: answers the gateway base and the saved key", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    assert.deepEqual(await hooks.auth.loader(async () => signedIn(KEY), info), { baseURL: gw.base, apiKey: KEY })
    assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api", key: ` ${KEY} ` }), info), { baseURL: gw.base, apiKey: KEY })
    assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api" }), info), {})
    assert.deepEqual(await hooks.auth.loader(async () => null, info), {})
    // no provider info: the configured baseUrl is still used
    assert.deepEqual(await hooks.auth.loader(async () => signedIn(KEY)), { baseURL: gw.base, apiKey: KEY })
  })
})

test("usage: Credit windows from by-model and the Tokens row from the summary", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root })
    const before = Date.now()
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info)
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
    assert.equal(u.error, "火山网关返回 HTTP 500")
    assert.deepEqual(u.windows, [])
    assert.equal(u.signIn, undefined)
    assert.ok(!/sign|登录/i.test(u.error), "plain failures never read as a sign-in problem")
  })

  const root = await closedPortRoot()
  const { hooks, info } = await configured({ baseUrl: root })
  const down = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
        const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
      const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
    assert.equal(u.user, CONSUMER)
    assert.equal(u.windows[0].limit, 10)
    assert.equal(gw.requests.filter((r) => r.path === "/v1/models").length, 1)
  })

  // the sign-in check learned it too (authorize validates against /v1/models)
  await withGateway(summaryDown, async (gw) => {
    const { hooks, info } = await configured({ baseUrl: gw.root, limits: { [CONSUMER]: { weekly: 40 } } })
    const res = await hooks.auth.methods[0].authorize({ key: KEY })
    assert.equal(res.type, "success")
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
      const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
      const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
      const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
      const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
    assert.equal(u.windows.length, 3)
    assert.deepEqual(calls, [[PROVIDER, TOKEN_ROW_OPTION]])
    assert.ok(!u.windows.some((w) => w.name === "Tokens"))
  })

  await withGateway(gatewayRoutes(), async (gw) => {
    const input = { magpie: { option: () => true } }
    const { hooks, info } = await configured({ baseUrl: gw.root }, input)
    const u = await hooks.auth.usage(async () => signedIn(KEY), info, {})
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
    assert.deepEqual(await hooks.auth.usage(async () => signedIn(KEY), info, { signal: ac.signal }), {})
    assert.equal(gw.requests.length, 0)
  })
})

test("usage cache: one fetch per interval, timestamp kept across restarts", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })

    const first = await useUsage(p0)
    assert.equal(usageCalls(gw), 4)
    assert.equal(first.user, CONSUMER)
    assert.equal(first.plan, "按量计费")
    assert.deepEqual(
      first.windows.map((w) => w.display),
      ["7 积分", "25 积分", "120 积分", "今日 4.5M tokens · 1,234 次请求 · 缓存命中 80%"]
    )
    assert.deepEqual(first.actions.map((a) => a.id), ["refresh"])
    assert.equal(first.actions[0].label, "Refresh usage now")
    assert.equal(first.actions[0].labels.zh, "立即刷新用量")

    assert.equal(readState(cacheFile).version, 1)
    const entries = stateEntries(cacheFile)
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.equal(entry.updatedAt, T0)
    assert.equal(entry.attemptedAt, T0)
    assert.equal(entry.day, "2026-12-17")
    assert.equal(entry.failures, 0)
    assert.equal(entry.lastError, "")
    assert.equal(entry.refused, false)
    assert.equal(entry.reading.consumer, CONSUMER)
    assert.deepEqual(entry.reading.credits, { today: CREDIT_TODAY, week: CREDIT_WEEK, month: CREDIT_MONTH })
    assert.deepEqual(entry.reading.tokens, { total: 4500000, requests: 1234, cached: 3360000, rate: 0.8 })
    assert.equal(fs.readFileSync(cacheFile, "utf8").includes(KEY), false, "the API key is never written to the cache")

    // within the interval the same plugin is served from the cache
    clock.advance(30 * 60_000)
    const cached = await useUsage(p0)
    assert.equal(usageCalls(gw), 4)
    assert.equal(cached.windows[0].display, "7 积分")
    assert.deepEqual(cached.actions.map((a) => a.id), ["refresh"])

    // a restarted host (fresh plugin) honours the stored timestamp: still cached at 40 and 59 minutes
    clock.advance(10 * 60_000) // T0 + 40m
    _resetUsageMemory(cacheFile)
    const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const afterRestart = await useUsage(p1)
    assert.equal(usageCalls(gw), 4)
    assert.equal(afterRestart.user, CONSUMER)
    assert.equal(afterRestart.windows[2].display, "120 积分")

    clock.advance(19 * 60_000) // T0 + 59m
    _resetUsageMemory(cacheFile)
    const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p2)
    assert.equal(usageCalls(gw), 4)

    // at one hour the next read runs, and its timestamp becomes the new anchor
    clock.advance(60_000) // T0 + 60m
    _resetUsageMemory(cacheFile)
    const p3 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const refreshed = await useUsage(p3)
    assert.equal(usageCalls(gw), 8)
    assert.equal(refreshed.windows[0].display, "7 积分")
    const [entry2] = stateEntries(cacheFile)
    assert.equal(entry2.updatedAt, T0 + 60 * 60_000)
    assert.equal(entry2.attemptedAt, T0 + 60 * 60_000)
    assert.equal(entry2.failures, 0)

    clock.advance(30 * 60_000)
    _resetUsageMemory(cacheFile)
    const p4 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p4)
    assert.equal(usageCalls(gw), 8, "the new timestamp survives another restart")
  })
})

test("usage cache: the refresh interval option is clamped to 5–720 minutes", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    for (const [minutes, earlyMin, dueMin] of [
      [1, 4, 5],
      [9999, 719, 720],
      [30, 29, 30],
    ]) {
      const before = usageCalls(gw)
      const clock = makeClock(T0)
      const cacheFile = freshCacheFile()
      const options = { baseUrl: gw.root, now: clock, cacheFile, usageRefreshMinutes: minutes }
      const p0 = await configured(options)
      await useUsage(p0)
      assert.equal(usageCalls(gw) - before, 4, `${minutes}m: first read`)

      clock.advance(earlyMin * 60_000)
      _resetUsageMemory(cacheFile)
      const p1 = await configured(options)
      await useUsage(p1)
      assert.equal(usageCalls(gw) - before, 4, `${minutes}m: cached just before ${dueMin}m`)

      clock.advance((dueMin - earlyMin) * 60_000)
      _resetUsageMemory(cacheFile)
      const p2 = await configured(options)
      await useUsage(p2)
      assert.equal(usageCalls(gw) - before, 8, `${minutes}m: refreshed at ${dueMin}m`)
    }
  })
})

test("usage cache: crossing the UTC+8 day reads once, even within the interval", async () => {
  // 2026-12-17 23:50 UTC+8
  const late = Date.UTC(2026, 11, 17, 15, 50, 0)
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(late)
    const cacheFile = freshCacheFile()
    const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p0)
    assert.equal(usageCalls(gw), 4)
    assert.equal(stateEntries(cacheFile)[0].day, "2026-12-17")

    // 2026-12-18 00:05 UTC+8: ten minutes after the last read, but a new day
    clock.advance(15 * 60_000)
    _resetUsageMemory(cacheFile)
    const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const nextDay = await useUsage(p1)
    assert.equal(usageCalls(gw), 8)
    assert.equal(nextDay.error, undefined)
    assert.equal(nextDay.windows[0].display, "7 积分")
    const [entry] = stateEntries(cacheFile)
    assert.equal(entry.day, "2026-12-18")
    assert.equal(entry.updatedAt, late + 15 * 60_000)
    assert.equal(entry.failures, 0)

    // later on the new day the interval applies again
    clock.advance(5 * 60_000)
    _resetUsageMemory(cacheFile)
    const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const again = await useUsage(p2)
    assert.equal(usageCalls(gw), 8)
    assert.equal(again.windows[0].display, "7 积分")
  })
})

test("usage cache: a failed day-crossing read is not served yesterday's figures and backs off", async () => {
  const late = Date.UTC(2026, 11, 17, 15, 50, 0)
  let mode = "ok"
  const routes = gatewayRoutes()
  await withGateway(
    (call) => (mode === "fail" ? { status: 500, text: "boom" } : routes(call)),
    async (gw) => {
      const clock = makeClock(late)
      const cacheFile = freshCacheFile()
      const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p0)
      assert.equal(usageCalls(gw), 4)

      clock.advance(15 * 60_000) // 00:05 UTC+8, next day
      mode = "fail"
      _resetUsageMemory(cacheFile)
      const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const failed = await useUsage(p1)
      assert.equal(usageCalls(gw), 8)
      assert.equal(failed.error, "火山网关返回 HTTP 500")
      assert.equal(failed.signIn, undefined)
      assert.deepEqual(failed.windows, [])
      let [entry] = stateEntries(cacheFile)
      assert.equal(entry.day, "2026-12-18")
      assert.equal(entry.failures, 1)
      assert.equal(entry.updatedAt, late, "the old reading is kept for the record, not shown")

      // 30 s later: inside the 1-minute backoff, same error, no request
      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const waiting = await useUsage(p2)
      assert.equal(usageCalls(gw), 8)
      assert.equal(waiting.error, "火山网关返回 HTTP 500")
      assert.deepEqual(waiting.windows, [])

      // 1 minute after the failed attempt: retried, still failing, backoff doubles
      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p3 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const failedAgain = await useUsage(p3)
      assert.equal(usageCalls(gw), 12)
      assert.equal(failedAgain.error, "火山网关返回 HTTP 500")
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 2)

      // two minutes later it recovers
      mode = "ok"
      clock.advance(2 * 60_000)
      _resetUsageMemory(cacheFile)
      const p4 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const recovered = await useUsage(p4)
      assert.equal(usageCalls(gw), 16)
      assert.equal(recovered.error, undefined)
      assert.equal(recovered.windows[0].display, "7 积分")
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 0)
      assert.equal(entry.day, "2026-12-18")
      assert.equal(entry.updatedAt, clock())
    }
  )
})

test("usage cache: failures back off exponentially and keep serving the same day's cached reading", async () => {
  let mode = "ok"
  const routes = gatewayRoutes()
  await withGateway(
    (call) => (mode === "fail" ? { status: 502, text: "bad gateway" } : routes(call)),
    async (gw) => {
      const clock = makeClock(T0)
      const cacheFile = freshCacheFile()
      const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p0)
      assert.equal(usageCalls(gw), 4)

      // at the hourly refresh the gateway fails: one round tried, cached figures still shown
      clock.advance(60 * 60_000)
      mode = "fail"
      _resetUsageMemory(cacheFile)
      const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const stale = await useUsage(p1)
      assert.equal(usageCalls(gw), 8)
      assert.equal(stale.error, undefined)
      assert.equal(stale.user, CONSUMER)
      assert.equal(stale.windows[0].display, "7 积分")
      let [entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 1)
      assert.equal(entry.updatedAt, T0)
      const firstFailAt = clock()

      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const cached = await useUsage(p2)
      assert.equal(usageCalls(gw), 8)
      assert.equal(cached.windows[0].display, "7 积分")

      // backoff 1: retry after 1 minute, fails again → backoff 2 minutes
      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p3 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p3)
      assert.equal(usageCalls(gw), 12)
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 2)
      assert.equal(entry.attemptedAt, firstFailAt + 60_000)
      const secondFailAt = clock()

      clock.advance(60_000)
      _resetUsageMemory(cacheFile)
      const p4 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p4)
      assert.equal(usageCalls(gw), 12, "still inside the 2-minute backoff")

      clock.advance(60_000)
      _resetUsageMemory(cacheFile)
      const p5 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p5)
      assert.equal(usageCalls(gw), 16)
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 3)
      assert.equal(entry.attemptedAt, secondFailAt + 2 * 60_000)

      // backoff 3: retry after 4 minutes; this time the gateway answers
      mode = "ok"
      clock.advance(4 * 60_000)
      _resetUsageMemory(cacheFile)
      const p6 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const fresh = await useUsage(p6)
      assert.equal(usageCalls(gw), 20)
      assert.equal(fresh.error, undefined)
      assert.equal(fresh.windows[0].display, "7 积分")
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 0)
      assert.equal(entry.updatedAt, clock())
      assert.equal(entry.lastError, "")

      // a good read resets the hourly schedule
      clock.advance(60_000)
      _resetUsageMemory(cacheFile)
      const p7 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p7)
      assert.equal(usageCalls(gw), 20)
    }
  )
})

test("usage cache: first failure has nothing to show, backs off, and manual ask bypasses it; refusal always asks for sign-in", async () => {
  let mode = "fail"
  const routes = gatewayRoutes()
  await withGateway(
    (call) => {
      if (mode === "fail") return { status: 500, text: "boom" }
      if (mode === "refuse") return { status: 401, text: "Consumer authentication failed." }
      return routes(call)
    },
    async (gw) => {
      const clock = makeClock(T0)
      const cacheFile = freshCacheFile()
      const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const first = await useUsage(p0)
      assert.equal(usageCalls(gw), 4)
      assert.equal(first.error, "火山网关返回 HTTP 500")
      assert.deepEqual(first.windows, [])
      let [entry] = stateEntries(cacheFile)
      assert.equal(entry.updatedAt, 0)
      assert.equal(entry.attemptedAt, T0)
      assert.equal(entry.failures, 1)
      assert.equal(entry.refused, false)

      // 30 s later: backoff holds, the stored error is returned without asking the gateway
      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const held = await useUsage(p1)
      assert.equal(usageCalls(gw), 4)
      assert.equal(held.error, "火山网关返回 HTTP 500")
      assert.deepEqual(held.windows, [])

      // an explicit ask (manual refresh) ignores the backoff
      const asked = await useUsage(p0, KEY, { asked: true })
      assert.equal(usageCalls(gw), 8)
      assert.equal(asked.error, "火山网关返回 HTTP 500")
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 2)
      assert.equal(entry.attemptedAt, T0 + 30_000)

      // two minutes after that failure the retry runs and the key is refused
      clock.advance(2 * 60_000)
      mode = "refuse"
      _resetUsageMemory(cacheFile)
      const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const refused = await useUsage(p2)
      assert.equal(usageCalls(gw), 12)
      assert.equal(refused.signIn, "expired")
      assert.match(refused.error, /HTTP 401/)
      assert.deepEqual(refused.windows, [])
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.refused, true)

      // refusal is not hidden by the backoff: still reported as expired sign-in
      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p3 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const refusedAgain = await useUsage(p3)
      assert.equal(usageCalls(gw), 12)
      assert.equal(refusedAgain.signIn, "expired")
      assert.match(refusedAgain.error, /HTTP 401/)
      assert.deepEqual(refusedAgain.windows, [])
    }
  )
})

test("usage cache: a partial read is shown, retried after backoff, and reset once complete", async () => {
  let weekDown = true
  const routes = gatewayRoutes()
  await withGateway(
    (call) => {
      if (weekDown && call.path === "/v1/usage/by-model" && call.query.window === "week") {
        return { status: 500, text: "boom" }
      }
      return routes(call)
    },
    async (gw) => {
      const clock = makeClock(T0)
      const cacheFile = freshCacheFile()
      const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const partial = await useUsage(p0)
      assert.equal(usageCalls(gw), 4)
      assert.equal(partial.error, undefined)
      assert.equal(partial.user, CONSUMER)
      assert.equal(partial.windows[0].display, "7 积分")
      assert.equal(partial.windows[1].display, "Credit 暂不可用")
      assert.equal(partial.windows[2].display, "120 积分")
      assert.equal(partial.windows[3].display, "今日 4.5M tokens · 1,234 次请求 · 缓存命中 80%")
      let [entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 1)
      assert.equal(entry.updatedAt, T0)
      assert.equal(entry.reading.credits.week, null)
      assert.equal(entry.lastError, "火山网关返回的用量数据不完整")

      // inside the 1-minute backoff the partial reading is served from cache
      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const cached = await useUsage(p1)
      assert.equal(usageCalls(gw), 4)
      assert.equal(cached.windows[1].display, "Credit 暂不可用")

      // 1 minute after the partial attempt the week endpoint answers: full reset
      weekDown = false
      clock.advance(30_000)
      _resetUsageMemory(cacheFile)
      const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const full = await useUsage(p2)
      assert.equal(usageCalls(gw), 8)
      assert.equal(full.error, undefined)
      assert.equal(full.windows[1].display, "25 积分")
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 0)
      assert.equal(entry.updatedAt, clock())
      assert.equal(entry.lastError, "")
      assert.equal(entry.reading.credits.week, CREDIT_WEEK)
    }
  )
})

test("usage refresh: asked and the card action read immediately; the action's follow-up hook reuses that read", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p)
    assert.equal(usageCalls(gw), 4)

    // usageOpts.asked (hosts that pass it) bypasses the interval
    clock.advance(10 * 60_000)
    const asked = await useUsage(p, KEY, { asked: true })
    assert.equal(usageCalls(gw), 8)
    assert.equal(asked.error, undefined)
    assert.equal(stateEntries(cacheFile)[0].updatedAt, T0 + 10 * 60_000)

    // the card action "refresh" bypasses the interval too
    clock.advance(5 * 60_000)
    const refreshed = await useAction(p)
    assert.match(refreshed.message, /用量已刷新/)
    assert.equal(refreshed.messages.zh, "用量已刷新")
    assert.equal(usageCalls(gw), 12)
    assert.equal(stateEntries(cacheFile)[0].updatedAt, T0 + 15 * 60_000)

    // magpie reads the card again right after the action: served from the fresh cache
    const followUp = await useUsage(p)
    assert.equal(usageCalls(gw), 12)
    assert.equal(followUp.windows[0].display, "7 积分")

    // unknown actions and an already-cancelled action touch neither the gateway nor the cache
    const unknown = await useAction(p, "bogus")
    assert.match(unknown.message, /未知操作：bogus/)
    const ac = new AbortController()
    ac.abort()
    const cancelled = await useAction(p, "refresh", { signal: ac.signal })
    assert.equal(cancelled.message, "已取消")
    assert.equal(usageCalls(gw), 12)
    assert.equal(stateEntries(cacheFile)[0].updatedAt, T0 + 15 * 60_000)
  })
})

test("usage refresh: a hook called again sooner than magpie's minute cache is a manual read, with a short grace window", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p)
    assert.equal(usageCalls(gw), 4)

    // 20 s later: magpie's one-minute login cache could only have been cleared by a user action
    clock.advance(20_000)
    await useUsage(p)
    assert.equal(usageCalls(gw), 8)
    assert.equal(stateEntries(cacheFile)[0].updatedAt, T0 + 20_000)

    // 5 s later (e.g. the Usage page opened right after a read): inside the grace window, cached
    clock.advance(5_000)
    await useUsage(p)
    assert.equal(usageCalls(gw), 8)

    // a minute after that hook is an ordinary poll again: no extra read inside the interval
    clock.advance(60_000)
    await useUsage(p)
    assert.equal(usageCalls(gw), 8)
    clock.advance(60_000)
    await useUsage(p)
    assert.equal(usageCalls(gw), 8)
  })
})

test("usage cache: the reading is rebuilt with the current options on every call", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p0)
    assert.equal(usageCalls(gw), 4)

    clock.advance(5 * 60_000)

    // limits and the Tokens switch belong to the plugin's options, not the stored reading
    const p1 = await configured(
      { baseUrl: gw.root, now: clock, cacheFile, dailyCreditLimit: 50 },
      { magpie: { option: () => false } }
    )
    const limited = await useUsage(p1)
    assert.equal(usageCalls(gw), 4)
    assert.equal(limited.windows.length, 3)
    assert.equal(limited.user, CONSUMER)
    assert.equal(limited.windows[0].limit, 50)
    assert.equal(limited.windows[0].used, (CREDIT_TODAY / 50) * 100)
    assert.equal(limited.windows[0].display, "7 / 50 积分")

    const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile, limits: { [CONSUMER]: { weekly: 100 } } })
    const perAccount = await useUsage(p2)
    assert.equal(usageCalls(gw), 4)
    assert.equal(perAccount.windows.length, 4)
    assert.equal(perAccount.user, CONSUMER)
    assert.equal(perAccount.windows[1].limit, 100)
    assert.equal(perAccount.windows[1].used, (CREDIT_WEEK / 100) * 100)
    assert.equal(perAccount.windows[1].display, "25 / 100 积分")
  })
})

test("usage cache: a corrupt state file is replaced; accounts share the file without storing raw keys", async () => {
  const routes = { [KEY]: gatewayRoutes(), [OTHER_KEY]: gatewayRoutes({ key: OTHER_KEY }) }
  await withGateway(
    (call) => {
      const key = (call.headers.authorization ?? "").replace(/^Bearer /, "")
      return (routes[key] ?? (() => ({ status: 401, text: "Consumer authentication failed." })))(call)
    },
    async (gw) => {
      const clock = makeClock(T0)
      const corruptFile = freshCacheFile()
      fs.writeFileSync(corruptFile, "{not json", "utf8")
      const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile: corruptFile })
      const u0 = await useUsage(p0)
      assert.equal(usageCalls(gw), 4)
      assert.equal(u0.windows[0].display, "7 积分")
      const repaired = readState(corruptFile)
      assert.equal(repaired.version, 1)
      assert.equal(Object.keys(repaired.accounts).length, 1)
      assert.equal(stateEntries(corruptFile)[0].updatedAt, T0)

      clock.advance(30_000)
      _resetUsageMemory(corruptFile)
      const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile: corruptFile })
      await useUsage(p1)
      assert.equal(usageCalls(gw), 4, "the repaired cache is served normally")

      // two keys share one cache file, each with its own entry
      const shared = freshCacheFile()
      const before = usageCalls(gw)
      const p2 = await configured({ baseUrl: gw.root, now: clock, cacheFile: shared })
      await useUsage(p2, KEY)
      await useUsage(p2, OTHER_KEY)
      assert.equal(usageCalls(gw) - before, 8)
      const state = readState(shared)
      assert.equal(Object.keys(state.accounts).length, 2)
      const raw = fs.readFileSync(shared, "utf8")
      assert.equal(raw.includes(KEY), false)
      assert.equal(raw.includes(OTHER_KEY), false)

      _resetUsageMemory(shared)
      const p3 = await configured({ baseUrl: gw.root, now: clock, cacheFile: shared })
      await useUsage(p3, KEY)
      await useUsage(p3, OTHER_KEY)
      assert.equal(usageCalls(gw) - before, 8, "both accounts are served from the shared cache")
    }
  )
})

test("usage cache: when the cache file cannot be written, state stays in memory for the host's life", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    fs.mkdirSync(cacheFile) // a directory where the file should be
    const p0 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const first = await useUsage(p0)
    assert.equal(usageCalls(gw), 4)
    assert.equal(first.windows[0].display, "7 积分")

    clock.advance(30_000)
    const p1 = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const second = await useUsage(p1)
    assert.equal(usageCalls(gw), 4, "the in-memory entry still caches the reading")
    assert.equal(second.windows[0].display, "7 积分")
    assert.equal(fs.statSync(cacheFile).isDirectory(), true)
  })
})

test("usage cache: a fresh sign-in clears that account's cached reading", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p)
    assert.equal(usageCalls(gw), 4)
    assert.equal(stateEntries(cacheFile).length, 1)

    clock.advance(10 * 60_000)
    const res = await p.hooks.auth.methods[0].authorize({ key: KEY })
    assert.equal(res.type, "success")
    assert.equal(stateEntries(cacheFile).length, 0)

    const after = await useUsage(p)
    assert.equal(usageCalls(gw), 8)
    assert.equal(after.windows[0].display, "7 积分")
    assert.equal(stateEntries(cacheFile).length, 1)
  })
})

test("usage cache: concurrent reads of one account share a single upstream round", async () => {
  const routes = gatewayRoutes()
  await withGateway(
    (call) => (call.path.startsWith("/v1/usage/") ? { ...routes(call), delayMs: 60 } : routes(call)),
    async (gw) => {
      const clock = makeClock(T0)
      const p = await configured({ baseUrl: gw.root, now: clock })
      const [a, b, c] = await Promise.all([useUsage(p), useUsage(p), useUsage(p)])
      assert.equal(usageCalls(gw), 4)
      for (const u of [a, b, c]) {
        assert.equal(u.error, undefined)
        assert.equal(u.windows[0].display, "7 积分")
      }
    }
  )
})

test("usage cache: default and relative cacheFile paths resolve from the host's working directory", () => {
  const before = process.cwd()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "volcano-gateway-cwd-"))
  try {
    process.chdir(dir)
    assert.equal(resolveUsageStateFile(), path.join(dir, USAGE_STATE_FILE))
    assert.equal(resolveUsageStateFile(""), path.join(dir, USAGE_STATE_FILE))
    assert.equal(resolveUsageStateFile("   "), path.join(dir, USAGE_STATE_FILE))
    assert.equal(resolveUsageStateFile(null), path.join(dir, USAGE_STATE_FILE))
    assert.equal(resolveUsageStateFile(USAGE_STATE_FILE), path.join(dir, USAGE_STATE_FILE))
    assert.equal(resolveUsageStateFile("nested/usage.json"), path.join(dir, "nested", "usage.json"))
    assert.equal(resolveUsageStateFile("  nested/usage.json  "), path.join(dir, "nested", "usage.json"))
  } finally {
    process.chdir(before)
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const abs = freshCacheFile()
  assert.equal(resolveUsageStateFile(abs), path.resolve(abs))
  assert.equal(resolveUsageStateFile(`  ${abs}  `), path.resolve(abs))
})

test("usage cache: deleting or corrupting the cache file clears the reading even in the same host", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p)
    assert.equal(usageCalls(gw), 4)
    assert.equal(stateEntries(cacheFile)[0].updatedAt, T0)

    // delete while the host's in-memory mirror is clean: the next hook must refetch
    clock.advance(10 * 60_000)
    fs.rmSync(cacheFile, { force: true })
    const afterDelete = await useUsage(p)
    assert.equal(usageCalls(gw), 8)
    assert.equal(afterDelete.windows[0].display, "7 积分")
    assert.equal(stateEntries(cacheFile)[0].updatedAt, T0 + 10 * 60_000)

    // corrupt it: treated as an empty cache, refetched, and repaired
    clock.advance(10 * 60_000)
    fs.writeFileSync(cacheFile, "{not json", "utf8")
    const afterCorrupt = await useUsage(p)
    assert.equal(usageCalls(gw), 12)
    assert.equal(afterCorrupt.windows[0].display, "7 积分")
    assert.equal(readState(cacheFile).version, 1)
    assert.equal(stateEntries(cacheFile)[0].updatedAt, T0 + 20 * 60_000)
  })
})

test("usage cache: a fresh sign-in cannot be undone by an old cache file when writing fails", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    fs.mkdirSync(cacheFile) // writes fail: the file path is a directory
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p)
    assert.equal(usageCalls(gw), 4)

    // sign in while writes fail: the deletion is only in memory, with a tombstone
    clock.advance(10 * 60_000)
    const res = await p.hooks.auth.methods[0].authorize({ key: KEY })
    assert.equal(res.type, "success")

    // the old account entry turns up on disk again (e.g. the file becomes writable)
    fs.rmSync(cacheFile, { recursive: true, force: true })
    const id = usageAccountId(p.info.api, KEY)
    const stale = {
      version: 1,
      accounts: {
        [id]: {
          reading: { credits: { today: 99, week: 99, month: 99 }, consumer: CONSUMER, tokens: null },
          updatedAt: T0,
          attemptedAt: T0,
          day: "2026-12-17",
          failures: 0,
          lastError: "",
          refused: false,
        },
      },
    }
    fs.writeFileSync(cacheFile, JSON.stringify(stale), "utf8")

    const after = await useUsage(p)
    assert.equal(usageCalls(gw), 8, "the forgotten entry is not served from the stale file")
    assert.equal(after.windows[0].display, "7 积分")
    const [entry] = stateEntries(cacheFile)
    assert.equal(entry.updatedAt, T0 + 10 * 60_000)
    assert.equal(entry.reading.credits.today, CREDIT_TODAY)
  })
})

test("usage cache: a refusal stays reported until a successful read, even after later failures", async () => {
  let mode = "ok"
  const routes = gatewayRoutes()
  await withGateway(
    (call) => {
      if (call.path.startsWith("/v1/usage/")) {
        if (mode === "refuse") return { status: 401, text: "Consumer authentication failed." }
        if (mode === "fail") return { status: 500, text: "boom" }
      }
      return routes(call)
    },
    async (gw) => {
      const clock = makeClock(T0)
      const cacheFile = freshCacheFile()
      const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p)
      assert.equal(usageCalls(gw), 4)

      clock.advance(60 * 60_000)
      mode = "refuse"
      const refused = await useUsage(p)
      assert.equal(usageCalls(gw), 8)
      assert.equal(refused.signIn, "expired")
      assert.match(refused.error, /HTTP 401/)
      assert.deepEqual(refused.windows, [])
      let [entry] = stateEntries(cacheFile)
      assert.equal(entry.refused, true)
      assert.equal(entry.failures, 1)
      assert.equal(entry.updatedAt, T0)
      assert.match(entry.lastError, /HTTP 401/)

      // the next retry fails with a plain 500: still an expired sign-in, never the old reading
      clock.advance(60_000)
      mode = "fail"
      const failed = await useUsage(p)
      assert.equal(usageCalls(gw), 12)
      assert.equal(failed.signIn, "expired")
      assert.match(failed.error, /HTTP 401/)
      assert.deepEqual(failed.windows, [])
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.refused, true)
      assert.equal(entry.failures, 2)
      assert.equal(entry.updatedAt, T0)
      assert.match(entry.lastError, /HTTP 401/)

      // only a successful read signs the account back in
      clock.advance(2 * 60_000)
      mode = "ok"
      const recovered = await useUsage(p)
      assert.equal(usageCalls(gw), 16)
      assert.equal(recovered.error, undefined)
      assert.equal(recovered.signIn, undefined)
      assert.equal(recovered.windows[0].display, "7 积分")
      ;[entry] = stateEntries(cacheFile)
      assert.equal(entry.refused, false)
      assert.equal(entry.failures, 0)
      assert.equal(entry.lastError, "")
      assert.equal(entry.updatedAt, T0 + 63 * 60_000)
    }
  )
})

test("usage cache: a read finishing after UTC+8 midnight is dated and served on the new day", async () => {
  const start = Date.UTC(2026, 11, 17, 15, 59, 59) // 2026-12-18 00:00:02 UTC+8 once bumped
  const clock = makeClock(start)
  let bumped = false
  const routes = gatewayRoutes()
  await withGateway(
    (call) => {
      if (!bumped && call.path.startsWith("/v1/usage/")) {
        bumped = true
        clock.advance(3000)
      }
      return routes(call)
    },
    async (gw) => {
      const cacheFile = freshCacheFile()
      const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const first = await useUsage(p)
      assert.equal(usageCalls(gw), 4)
      assert.equal(first.error, undefined)
      assert.equal(first.windows[0].display, "7 积分")
      let [entry] = stateEntries(cacheFile)
      assert.equal(entry.day, "2026-12-18")
      assert.equal(entry.updatedAt, start + 3000)
      assert.equal(entry.attemptedAt, start + 3000)

      // magpie's follow-up read right after the response takes the cache, not another round
      const second = await useUsage(p)
      assert.equal(usageCalls(gw), 4)
      assert.equal(second.error, undefined)
      assert.equal(second.windows[0].display, "7 积分")
    }
  )
})

test("usage cache: a slow manual read's follow-up hook falls inside the grace window", async () => {
  const clock = makeClock(T0)
  let arms = false
  let bumped = false
  const routes = gatewayRoutes()
  await withGateway(
    (call) => {
      if (arms && !bumped && call.path.startsWith("/v1/usage/")) {
        bumped = true
        clock.advance(16_000)
      }
      return routes(call)
    },
    async (gw) => {
      const cacheFile = freshCacheFile()
      const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      await useUsage(p)
      assert.equal(usageCalls(gw), 4)

      clock.advance(10 * 60_000)
      arms = true
      const manual = await useUsage(p, KEY, { asked: true })
      assert.equal(usageCalls(gw), 8)
      assert.equal(manual.error, undefined)
      assert.equal(stateEntries(cacheFile)[0].updatedAt, T0 + 10 * 60_000 + 16_000)

      const followUp = await useUsage(p)
      assert.equal(usageCalls(gw), 8, "the follow-up read is still cached after a slow read")
      assert.equal(followUp.windows[0].display, "7 积分")
    }
  )
})

test("usage cache: concurrent cache-hit calls are not mistaken for a manual refresh", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    await useUsage(p)
    assert.equal(usageCalls(gw), 4)

    clock.advance(10 * 60_000)
    const all = await Promise.all([useUsage(p), useUsage(p), useUsage(p)])
    assert.equal(usageCalls(gw), 4)
    for (const u of all) {
      assert.equal(u.error, undefined)
      assert.equal(u.windows[0].display, "7 积分")
    }
  })
})

test("usage cache: a slower older read does not overwrite a newer attempt", async () => {
  const clock = makeClock(T0)
  let slowFirst = true
  const routes = gatewayRoutes()
  await withGateway(
    (call) => {
      if (slowFirst && call.path.startsWith("/v1/usage/")) {
        slowFirst = false
        return { ...routes(call), delayMs: 150 }
      }
      return routes(call)
    },
    async (gw) => {
      const cacheFile = freshCacheFile()
      const slow = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const fast = await configured({ baseUrl: gw.root, now: clock, cacheFile })

      const slowPromise = useUsage(slow)
      await until(() => usageCalls(gw) >= 4)
      clock.advance(60 * 60_000) // the newer attempt happens an hour later on the same clock
      const refreshed = await useAction(fast)
      assert.match(refreshed.message, /用量已刷新/)
      assert.equal(usageCalls(gw), 8)

      const slowResult = await slowPromise
      assert.equal(slowResult.error, undefined)
      assert.equal(slowResult.windows[0].display, "7 积分")
      const [entry] = stateEntries(cacheFile)
      assert.equal(entry.updatedAt, T0 + 60 * 60_000)
      assert.equal(entry.attemptedAt, T0 + 60 * 60_000)
      assert.equal(entry.failures, 0)
      assert.equal(entry.refused, false)
    }
  )
})

test("usage cache: a future-dated cache entry is replaced by the next read", async () => {
  await withGateway(gatewayRoutes(), async (gw) => {
    const clock = makeClock(T0)
    const cacheFile = freshCacheFile()
    const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
    const id = usageAccountId(p.info.api, KEY)
    const future = Date.UTC(2100, 0, 1)
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        version: 1,
        accounts: {
          [id]: {
            reading: { credits: { today: 99, week: 99, month: 99 }, consumer: CONSUMER, tokens: null },
            updatedAt: future,
            attemptedAt: future,
            day: "2100-01-01",
            failures: 0,
            lastError: "",
            refused: false,
          },
        },
      }),
      "utf8"
    )
    const u = await useUsage(p)
    assert.equal(usageCalls(gw), 4)
    assert.equal(u.windows[0].display, "7 积分")
    const [entry] = stateEntries(cacheFile)
    assert.equal(entry.updatedAt, T0)
    assert.equal(entry.attemptedAt, T0)
    assert.equal(entry.day, "2026-12-17")
    assert.equal(entry.reading.credits.today, CREDIT_TODAY)
  })
})

test("usage cache: a fresh sign-in discards a read started before it", async () => {
  const clock = makeClock(T0)
  const routes = gatewayRoutes()
  let slowRefusal = true
  await withGateway(
    (call) => {
      if (slowRefusal && call.path.startsWith("/v1/usage/")) {
        slowRefusal = false
        return { status: 401, text: "Consumer authentication failed.", delayMs: 120 }
      }
      return routes(call)
    },
    async (gw) => {
      const cacheFile = freshCacheFile()
      const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const pending = useUsage(p)
      await until(() => usageCalls(gw) >= 4)

      const res = await p.hooks.auth.methods[0].authorize({ key: KEY })
      assert.equal(res.type, "success")
      const after = await useUsage(p)
      assert.equal(usageCalls(gw), 8)
      assert.equal(after.error, undefined)
      assert.equal(after.signIn, undefined)
      assert.equal(after.windows[0].display, "7 积分")

      const old = await pending
      assert.deepEqual(old, {})
      const [entry] = stateEntries(cacheFile)
      assert.equal(entry.refused, false)
      assert.equal(entry.failures, 0)
      assert.equal(entry.day, "2026-12-17")
      assert.equal(entry.updatedAt, T0)
      assert.equal(entry.reading.credits.today, CREDIT_TODAY)
    }
  )
})

test("usage cache: a new caller after a cancelled read starts its own request", async () => {
  const clock = makeClock(T0)
  const routes = gatewayRoutes()
  await withGateway(
    (call) => (call.path.startsWith("/v1/usage/") ? { ...routes(call), delayMs: 80 } : routes(call)),
    async (gw) => {
      const cacheFile = freshCacheFile()
      const p = await configured({ baseUrl: gw.root, now: clock, cacheFile })
      const ac = new AbortController()
      const first = useUsage(p, KEY, { signal: ac.signal })
      await until(() => usageCalls(gw) >= 4)
      ac.abort()
      assert.deepEqual(await first, {})

      const second = await useUsage(p)
      assert.equal(usageCalls(gw), 8)
      assert.equal(second.error, undefined)
      assert.equal(second.windows[0].display, "7 积分")
      const [entry] = stateEntries(cacheFile)
      assert.equal(entry.failures, 0)
      assert.equal(entry.updatedAt, T0)
    }
  )
})

test("usage cache: concurrent processes updating the cache do not lose accounts", async () => {
  const cacheFile = freshCacheFile()
  const storeUrl = pathToFileURL(fileURLToPath(new URL("../store.mjs", import.meta.url))).href
  const code = [
    `import { updateUsageAccount } from ${JSON.stringify(storeUrl)}`,
    "const [file, label] = process.argv.slice(1)",
    "for (let i = 0; i < 8; i++) {",
    `  const t = ${T0} + i`,
    "  updateUsageAccount(file, label + '-' + i, () => ({",
    "    reading: { credits: { today: i, week: null, month: null }, consumer: '', tokens: null },",
    "    updatedAt: t, attemptedAt: t, day: '2026-12-17', failures: 0, lastError: '', refused: false,",
    "  }))",
    "}",
  ].join("\n")
  const run = (label) =>
    execFileAsync(process.execPath, ["--input-type=module", "-e", code, cacheFile, label], {
      cwd: os.tmpdir(),
      timeout: 10_000,
    })
  await Promise.all([run("A"), run("B")])
  const state = readState(cacheFile)
  assert.equal(Object.keys(state.accounts).length, 16)
  for (const label of ["A", "B"]) {
    for (let i = 0; i < 8; i++) assert.ok(state.accounts[`${label}-${i}`], `${label}-${i} kept`)
  }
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
