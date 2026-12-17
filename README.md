# 火山网关（magpie-volcano-gateway）

火山网关（Volcano Gateway / volceapi）的 [magpie](https://magpie.l0ng.ai) 供应商插件：API Key 登录、实时模型目录（含 Credit 系数与推理档位），以及今日 / 本周 / 本月 Credit 用量窗口。

## 功能

- **登录**：`magpie plugin login volcano-gateway` 询问火山网关 API Key（UUID 形式），先向 `GET /v1/models` 校验再保存；401/403 会直接拒绝并说明原因。
- **模型目录**：登录后由 `GET /v1/models` 实时生成，替换内置的种子快照（`seed.mjs`，2026-12-17 的 36 个模型，用于登录前/首次列出前）。
  - 上下文 `context_window`、输出上限 `max_output_tokens`
  - 图片输入（`input_modalities` 含 `image`）
  - 推理档位：`effort.supported_levels` → 模型的 reasoning variants（如 `low` / `high` / `max`）
  - **Credit 系数**：`credit` → 模型的 `rate`（magpie 里显示为 `×`）；若 `credit_history` 显示当前价低于上一档（正在打折），上一档作为 `rateWas`（删除线原价）显示。涨价不显示 `rateWas`。magpie 折叠 provider 配置时会丢掉 `rate`/`rateWas`，所以插件在 models hook 里按模型 id 从种子快照补回（已有 `rate` 的模型不改动），登录前后都能看到系数。
  - 网关失败（非 401/403）或返回空列表时回落到上一次的模型列表（magpie 继续使用上次成功的列表，插件同时带上失败原因）；401/403 把账号标记为需要重新登录。
- **图标**：插件在 `package.json` 的 `magpie.icon` 里声明了火山图标（内嵌 SVG data URI），magpie 会把它用于插件卡片和火山网关供应商行。magpie 的供应商编辑器只给自定义供应商显示“图标”选择器；插件供应商的图标由插件声明，不在该编辑器里单独修改（要换图改 `magpie.icon` 或 `auth.icon` 后刷新/重启插件即可）。
- **用量窗口**（`magpie quota volcano-gateway` 与 GUI 卡片）：Today / This week / This month 三个 Credit 窗口，数据来自 `GET /v1/usage/by-model?window=today|week|month` 各行 `credit` 之和（任一行 credit 缺失则视为暂不可用，不显示不完整的和）。
  - 窗口边界按网关的 `Asia/Shanghai`（UTC+8）自然日：今日到次日 00:00，本周到下周一 00:00，本月到下月 1 日 00:00。
  - 另有一行 **Tokens**：今日总 token、请求数、缓存命中率。来自 `GET /v1/usage/summary?window=today`；summary 不可用时退回把 `GET /v1/usage/by-model?window=today` 各行相加（行缺少 `total_tokens`/`request_count` 时不显示该行，不拿残缺的和充数）。缓存命中率取网关的 `cache_hit_rate`，缺失时按 `cached_tokens / req_tokens` 计算（网关的定义是命中 token / 提示 token，不是 / 总 token）；两者缺一就不显示这一段。
- **可选限额**：为窗口设 Credit 上限后，该窗口变成真正的配额（上报 `used`/`amount`/`limit`，magpie 的用量路由会读取它并在用尽时避开该账号）；未设限额的窗口只是信息行（`aside: true`，只带显示文本，不报 `amount`/`limit`/`used`，magpie 按纯文本行显示，不参与路由）。Tokens 行始终是信息行。
- **用量缓存、自动刷新与退避**：每个账号的用量读数（三个窗口的 Credit、Tokens 行、consumer id）缓存在本地，默认 **每 60 分钟**向网关读一轮（`usageRefreshMinutes` 可设，最小 5 分钟、最大 12 小时，即 720 分钟；超出会被夹到边界）。
  - 记录上次成功更新时间 `updatedAt`、上次尝试 `attemptedAt` 和网关自然日 `day`（UTC+8）。缓存文件在 magpie 配置目录（插件主机的当前目录）的 `volcano-gateway-usage-cache.json`，可用 `cacheFile` 改路径。
  - **重启**：软件 / 插件主机重启后仍读取同一缓存文件和上次时间戳；除非跨天，否则仍然等到上次请求满一个间隔才再读，不会一启动就请求。
  - **跨天**：UTC+8 网关自然日变化（和“今日”窗口的边界一致）时，即使还没到间隔，也强制读一次。跨天后如果这次读取失败，不会把昨天的读数当成今天显示，而是显示错误并按退避重试。
  - **失败退避**：失败或部分成功后等待 1、2、4、8… 分钟再试（上限 60 分钟，且不超过刷新间隔）；退避期间不请求网关，同一天内已有缓存继续显示（保留原更新时间），没有缓存则显示上次的错误。一次完整成功会把失败计数清零；部分成功（例如某个窗口暂不可用）保留已读到的部分并进入退避，恢复完整后清零。
  - **手动刷新立即请求**：卡片上的“立即刷新用量”按钮（`auth.action`，id `refresh`；GUI 点击，或 CLI `magpie quota action volcano-gateway refresh --yes`）绕过缓存间隔和退避直接读网关；magpie 紧接着的卡片重读会直接使用这份新缓存，不会重复请求。
    - magpie 0.1.6649 只把 `usageOpts.asked` 传给 agy 插件，Usage 页面每张卡片的圆形刷新按钮（`POST /api/usage/quotas/refresh`）和 CLI `magpie quota refresh` 调用插件时不带手动标记，也不会清掉插件自己的缓存间隔；因此它们可能仍显示缓存值（`magpie quota refresh` 每次是新进程，没有上一次 hook 时间可参考）。要保证立即请求，请用卡片上的“立即刷新用量”按钮或上面的 `magpie quota action` 命令。
    - 作为兼容，插件仍把 59 秒内再次到达的 `auth.usage` 视为手动刷新（例如 magpie 清掉自己的 1 分钟登录缓存后立刻调用插件），并忽略 15 秒内刚读过的重复调用；主机若传入 `usageOpts.asked: true` 则始终立即刷新。
  - 同一账号同时到达的读取会合并成一轮用量请求（通常 4 个，见下文）；重新登录（`authorize` 成功）会清掉该账号的缓存并作废登录前尚未完成的读取，下次读取立即请求。密钥被 401/403 拒绝时始终报告需要重新登录（`signIn: "expired"`），不显示缓存；之后即使遇到超时或 5xx 也保持该状态，直到下一次成功读取（或重新登录）。

## 安装

从 npm 安装：

```sh
magpie plugin add magpie-volcano-gateway
magpie plugin login volcano-gateway
magpie provider refresh volcano-gateway     # 可选：立即拉取账号的实时模型目录
magpie quota volcano-gateway                # 查看用量
```

也可以直接从 GitHub 安装（`magpie plugin add` 支持 `github:owner/repo`），或把仓库检出到本地后按路径添加（原地加载，改代码后重启/刷新生效）：

```sh
magpie plugin add github:muutot/magpie-volcano-gateway
magpie plugin add ./magpie-volcano-gateway
```

退出登录：`magpie plugin logout volcano-gateway`。

## 配置

### 插件选项（工厂第二参数）

用 `magpie plugin options magpie-volcano-gateway '<json>'` 设置（保存在 `plugins.json` 该插件的 `options` 里；magpie 的 provider 编辑器只显示声明的开关，也就是下一节的 `token-row`，不显示这些工厂参数）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | 官方网关 | 网关根地址或 `/v1` 基地址（末尾的 `/v1` 会被规范化掉再拼回）。官方根地址：`https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com` |
| `dailyCreditLimit` | `0` | Today 窗口的 Credit 上限；`0` = 不限 |
| `weeklyCreditLimit` | `0` | This week 窗口的 Credit 上限；`0` = 不限 |
| `monthlyCreditLimit` | `0` | This month 窗口的 Credit 上限；`0` = 不限 |
| `limits` | `{}` | 按账号（网关 consumer id，即 `/v1/usage/summary` 的 `consumer` 字段，也显示为 `magpie quota` 的 alias，形如 `api-key-…`）覆盖全局上限：`{"api-key-…": {"daily": 20, "weekly": 100, "monthly": 400}}`。账号自己的值 > 0 时优先，否则回落到全局上限。 |
| `usageRefreshMinutes` | `60` | 自动读取用量的间隔（分钟），范围 5–720（5 分钟–12 小时），超出会被夹到边界，无法解析时用默认 60。 |
| `cacheFile` | magpie 配置目录下的 `volcano-gateway-usage-cache.json` | 用量缓存文件路径；相对路径按插件主机的当前目录（magpie 配置目录）解析。 |

示例：

```sh
magpie plugin options magpie-volcano-gateway '{"dailyCreditLimit": 50, "weeklyCreditLimit": 200, "monthlyCreditLimit": 800}'
magpie plugin options magpie-volcano-gateway '{"limits": {"api-key-xxxxxxxx": {"daily": 10}}}'
magpie plugin options magpie-volcano-gateway '{"usageRefreshMinutes": 30}'
magpie plugin options magpie-volcano-gateway        # 查看当前设置
magpie plugin options magpie-volcano-gateway off    # 清空
```

> `limits` 的键是账号 consumer id（`api-key-…`），不是 API Key 本身；用 `magpie quota volcano-gateway --json` 输出的 `alias`（人读输出里 `按量计费 · ` 后面那段，或缓存文件里的 `consumer`）确认。

### 开关（auth.options）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `token-row` | 开 | 在 Credit 窗口下显示今日 **Tokens** 行（token 数 / 请求数 / 缓存命中率）。 |

```sh
magpie plugin options magpie-volcano-gateway '{"token-row": false}'
magpie plugin options magpie-volcano-gateway '{"token-row": true}'
```

也可以在 magpie 的 provider 编辑器里以 Off/On 开关设置（保存在 `settings.json` 的 `pluginOptions.volcano-gateway["token-row"]`）。键名必须匹配主机规则 `^[A-Za-z0-9_-]{1,40}$`；这里用 `token-row` 只是本插件的小写命名习惯。

### 图标

magpie 的供应商编辑器只给用户自定义供应商显示图标选择器；插件供应商的图标由插件自己提供（`auth.icon` 或 `package.json` 的 `magpie.icon`，支持 `https://` 图片或 `data:image/...` URI，最大 1 MB），不能在编辑器里直接设置。本插件在 `package.json` 的 `magpie.icon` 内置了一个火山 SVG 图标；要换图标，把 `magpie.icon` 改成自己的 `https://` 地址或 `data:image/...` 后重新加载插件/重启 magpie。

## 网关接口

插件只访问 `baseUrl`（默认官方网关），每个请求带 `Authorization: Bearer <API Key>`，超时 15 秒，互不依赖：

- `GET /v1/models` — 登录校验、模型目录
- `GET /v1/usage/summary?window=today` — 今日 Tokens 行、账号 consumer id
- `GET /v1/usage/by-model?window=today|week|month` — 三个窗口的 Credit

`auth.usage` 每轮并行发出 4 个用量请求（受上面的缓存与退避控制，自动轮询通常默认每小时最多一轮；若 summary 失败、配置了 `limits` 且还不知道 consumer，会再补 1 个 `GET /v1/models`，见下一段）；部分失败时仍显示能读到的部分（对应窗口显示“Credit 暂不可用”），全部失败或返回的 2xx 全都不是用量结构（HTML、别的 JSON）时显示错误；任一返回 401/403 则报告需要重新登录并把账号标记为过期（`signIn: "expired"`），即使本地有缓存也直接报告过期。下一次成功读取会自动清除标记。

账号 id（`consumer`）由 `/v1/usage/summary` 给出；summary 没给出时，插件用本次会话里之前从 `/v1/models` 响应（`authorize`、models hook、usage）缓存的 `consumer`；仍然不知道且配置了 `limits` 时，会再请求一次 `GET /v1/models` 读它（该响应同样回显 `consumer`），这样 summary 失败时按账号的限额仍然生效。缓存的读数里也保存了 `consumer`，重启后按账号的限额依然有效。

未设置任何限额时，三个 Credit 窗口与 Tokens 行都只是文本行（`aside: true`，不带 `amount`/`limit`，magpie 直接显示 `display` 文本）；路由、限额相关的判断只看设置了限额的窗口。

## 用量缓存文件

- 默认路径：magpie 配置目录（插件主机启动时的工作目录，如 `~/.config/magpie/volcano-gateway-usage-cache.json`）；`cacheFile` 可指定绝对或相对路径。
- 结构：`{"version": 1, "accounts": {"<账号哈希>": {"reading": {"credits": {"today": …, "week": …, "month": …}, "consumer": "…", "tokens": {…}}, "updatedAt": …, "attemptedAt": …, "day": "YYYY-MM-DD", "failures": 0, "lastError": "", "refused": false}}}`。`updatedAt` 是上次成功读取的完成时间戳（毫秒），`attemptedAt` 是上次尝试（成功或失败）的完成时间戳，`day` 是 UTC+8 自然日（按完成时刻计），`failures` 是连续失败/部分失败次数（退避用）。
- 账号键是 `SHA-256(apiBase(baseUrl) + "\n" + trim(API Key))` 的十六进制哈希（`apiBase` 是规范化后的、以 `/v1` 结尾的基地址，例如 `https://gw.example/v1`），**不保存 API Key**。
- 文件损坏、缺失或无法解析时视为空缓存并在下次成功读取后重写；文件不可写（权限、路径被占用等）时回退到主机进程内的内存缓存，不影响用量显示，重新登录的删除也会以墓碑保留到写入成功。写入在短时跨进程锁（同目录 `.lock` 文件）内进行，使用临时文件加原子重命名，Windows 下重命名被占用时退回原地写。正常删除该文件即可清空所有账号的缓存。

## 开发

无运行时依赖，Node ≥ 20（`node:test` + 本地 mock 网关）：

```sh
cd magpie-volcano-gateway
npm test
```

| 文件 | 内容 |
| --- | --- |
| `index.mjs` | magpie 插件的唯一导出 `VolcanoGatewayAuthPlugin(input, options)`：`config` / `provider.models` / `auth`（methods、options、loader、usage、action）。`_internal` 只给测试与调试用（magpie 会忽略非函数导出里的对象）。 |
| `core.mjs` | 纯函数：URL 规范化、限额解析、UTC+8 窗口重置、格式、模型映射（`toModel` / `modelsFromRows`）、`getJson`、`creditFromByModel`、`todayTokens`、`buildUsage`，以及用量缓存的间隔钳制、UTC+8 日键、退避与到点判断（`usageRefreshIntervalMs` / `usageDayKey` / `usageBackoffMs` / `usageCacheDue` / `sanitizeUsageEntry`）。只用 Web 标准 API（`fetch`、`AbortController`、`Date`），在 Bun 主机与 Node 测试里通用。 |
| `store.mjs` | 用量缓存文件读写：按 `SHA-256(apiBase(baseUrl) + "\n" + key)` 记账号，短时跨进程锁、原子写入、损坏/不可写时回退内存缓存，并在内存里保留未落盘的删除墓碑。 |
| `seed.mjs` | 2026-12-17 的网关模型目录快照（公开元数据），按 `toModel` 同一路径映射。 |
| `test/` | `core.test.mjs`、`plugin.test.mjs`、`mock-gateway.mjs`、`fixtures.mjs`（虚构的网关数据，无真实 Key/用量）。 |

## 许可

MIT（见 `LICENSE`）。
