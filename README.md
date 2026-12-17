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
- **用量窗口**（`magpie quota volcano-gateway` 与 GUI 卡片）：Today / This week / This month 三个 Credit 窗口，数据来自 `GET /v1/usage/by-model?window=today|week|month` 各行 `credit` 之和（任一行 credit 缺失则视为暂不可用，不显示不完整的和）。
  - 窗口边界按网关的 `Asia/Shanghai`（UTC+8）自然日：今日到次日 00:00，本周到下周一 00:00，本月到下月 1 日 00:00。
  - 另有一行 **Tokens**：今日总 token、请求数、缓存命中率。来自 `GET /v1/usage/summary?window=today`；summary 不可用时退回把 `GET /v1/usage/by-model?window=today` 各行相加（行缺少 `total_tokens`/`request_count` 时不显示该行，不拿残缺的和充数）。缓存命中率取网关的 `cache_hit_rate`，缺失时按 `cached_tokens / req_tokens` 计算（网关的定义是命中 token / 提示 token，不是 / 总 token）；两者缺一就不显示这一段。
- **可选限额**：为窗口设 Credit 上限后，该窗口变成真正的配额（上报 `used`/`amount`/`limit`，magpie 的用量路由会读取它并在用尽时避开该账号）；未设限额的窗口只是信息行（`aside: true`，只带显示文本，不报 `amount`/`limit`/`used`，magpie 按纯文本行显示，不参与路由）。Tokens 行始终是信息行。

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

示例：

```sh
magpie plugin options magpie-volcano-gateway '{"dailyCreditLimit": 50, "weeklyCreditLimit": 200, "monthlyCreditLimit": 800}'
magpie plugin options magpie-volcano-gateway '{"limits": {"api-key-xxxxxxxx": {"daily": 10}}}'
magpie plugin options magpie-volcano-gateway        # 查看当前设置
magpie plugin options magpie-volcano-gateway off    # 清空
```

> `limits` 的键是账号 consumer id（`api-key-…`），不是 API Key 本身；用 `magpie quota volcano-gateway --json` 输出的 `alias`（人读输出里 `按量计费 · ` 后面那段）确认。

### 开关（auth.options）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `token-row` | 开 | 在 Credit 窗口下显示今日 **Tokens** 行（token 数 / 请求数 / 缓存命中率）。 |

```sh
magpie plugin options magpie-volcano-gateway '{"token-row": false}'
magpie plugin options magpie-volcano-gateway '{"token-row": true}'
```

也可以在 magpie 的 provider 编辑器里以 Off/On 开关设置（保存在 `settings.json` 的 `pluginOptions.volcano-gateway["token-row"]`）。键名必须匹配主机规则 `^[a-z0-9_-]{1,40}$`（小写），这也是这里用 `token-row` 而不是驼峰的原因。

## 网关接口

插件只访问 `baseUrl`（默认官方网关），每个请求带 `Authorization: Bearer <API Key>`，超时 15 秒，互不依赖：

- `GET /v1/models` — 登录校验、模型目录
- `GET /v1/usage/summary?window=today` — 今日 Tokens 行、账号 consumer id
- `GET /v1/usage/by-model?window=today|week|month` — 三个窗口的 Credit

`auth.usage` 四个请求并行发出；部分失败时仍显示能读到的部分（对应窗口显示“Credit 暂不可用”），全部失败或返回的 2xx 全都不是用量结构（HTML、别的 JSON）时显示错误；任一返回 401/403 则报告需要重新登录并把账号标记为过期（`signIn: "expired"`）。下一次成功读取会自动清除标记。

账号 id（`consumer`）由 `/v1/usage/summary` 给出；summary 没给出时，插件用本次会话里之前从 `/v1/models` 响应（`authorize`、models hook、usage）缓存的 `consumer`；仍然不知道且配置了 `limits` 时，会再请求一次 `GET /v1/models` 读它（该响应同样回显 `consumer`），这样 summary 失败时按账号的限额仍然生效。

未设置任何限额时，三个 Credit 窗口与 Tokens 行都只是文本行（`aside: true`，不带 `amount`/`limit`，magpie 直接显示 `display` 文本）；路由、限额相关的判断只看设置了限额的窗口。

## 开发

无运行时依赖，Node ≥ 20（`node:test` + 本地 mock 网关）：

```sh
cd magpie-volcano-gateway
npm test
```

| 文件 | 内容 |
| --- | --- |
| `index.mjs` | magpie 插件的唯一导出 `VolcanoGatewayAuthPlugin(input, options)`：`config` / `provider.models` / `auth`（methods、options、loader、usage）。`_internal` 只给测试与调试用（magpie 会忽略非函数导出里的对象）。 |
| `core.mjs` | 纯函数：URL 规范化、限额解析、UTC+8 窗口重置、格式、模型映射（`toModel` / `modelsFromRows`）、`getJson`、`creditFromByModel`、`todayTokens`、`buildUsage`。只用 Web 标准 API（`fetch`、`AbortController`、`Date`），在 Bun 主机与 Node 测试里通用。 |
| `seed.mjs` | 2026-12-17 的网关模型目录快照（公开元数据），按 `toModel` 同一路径映射。 |
| `test/` | `core.test.mjs`、`plugin.test.mjs`、`mock-gateway.mjs`、`fixtures.mjs`（虚构的网关数据，无真实 Key/用量）。 |

## 许可

MIT（见 `LICENSE`）。
