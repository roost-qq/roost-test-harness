# roost-test-harness

栖 Roost / dsh-roost 的本地模拟 AI 与全链路测试工具集：不接真实 QQ 网关、不调用任何官方 AI 服务，用本地模拟模型驱动真实打包版 Roost Desktop / 宿主插件，覆盖从协议层到桌面界面、从框架消息页到 `dsh-roost` 宿主工具的完整链路。

## 组成

### 1. `mock-live/` —— 常驻本地模拟 AI（当前主用）

本地常驻服务，提供与真实 LLM API 同形的 Anthropic `/v1/messages` 与 OpenAI `/v1/chat/completions`，带可编程剧本、思考块、流式断连、429 注入与请求抓包。

- 端口：`18090` 控制台 / agent API；`18100` 模拟 LLM；`18080` LLMSpy 抓包 UI（`/@roost-mock-live/mock/v1`）
- 模型名固定 `roost-test-model`，显式标注「本地模拟·非官方」，不冒充任何官方模型或服务
- 控制台可实时修改：思考时长 / 思考文字块 / 默认与自定义输出 / 工具链 / 错误注入 / 流式断连 / 结构化 JSON，并查看请求 JSON、对话视图、脱敏 headers、LLMSpy 原始抓包
- 可编程控制：`agent-client.mjs`（`callAnthropic/callOpenAI/saveScenario/pushQueue/waitFor/streamEvents/getDetail/snapshot`）；单请求覆盖走 `X-Roost-Mock-Config`（base64 JSON）/ `X-Roost-Mock-Preset` / body `metadata.roost_mock`
- 启动：双击 `mock-live/start.cmd`，或 `node mock-live/server.mjs`；停止：`mock-live/stop.cmd`；`launch.cmd` 用本地模拟 AI 拉起 Roost Desktop

**一键直测本地最新 `dsh-roost` 源码（推荐，免打包、免手动同步内核、不改桌面 asar）**：

```bash
node mock-live/run-suite.mjs                 # 自动拉起 mock-live + 框架 --mock，串跑「关审核基线 + 默认审核开启」两轮
node mock-live/run-suite.mjs --review=on     # 只跑默认审核开启轮
node mock-live/run-suite.mjs --desktop       # 追加桌面全链路（协议矩阵 + Electron UI）
```

原理：脚本先增量 `build-ts` 被测源码树（默认 `../douluo/dsh-roost`，可用 `DSH_SOURCE_DIR` 覆盖），复制真实目录到 `fixture/kernel-root/node_modules/dsh-roost`，再预写测试 profile 的 `package.json` 与 `node_modules`（自定义 bundle 名 `roost-kernel-under-test` + 本地 `dsh-roost` 副本），绕过打包版 `app.asar` 内置的旧 `dsh-roost`（桌面 bootstrap 会清理外部 `ROOST_DESKTOP_KERNEL_ROOT`，单设该变量无效）。`server.mjs` 原生识别发送前审核请求（标 `requestKind:'review'`，不抢主轮断言、不推普通剧本 turn，默认回 `{"verdict":"pass",...}`，可用 `when:{review:true}` 规则自定义审核拦截）。

测试脚本（均在 `mock-live/`，除 `run-suite.mjs` 自动拉起前置外，单独运行其它脚本需对应前置就绪）：

| 脚本 | 覆盖 |
|---|---|
| `agent-smoke.mjs` | agent API / 协议基础回归（4 项） |
| `verify.mjs` | 端到端 smoke |
| `agent-dsh-full-test.mjs` | 协议矩阵 15 项 + 桌面端 UI 9 组（真实打包 Electron；桌面默认工作区 34 内置工具） |
| `agent-dsh-tool-test.mjs` | 工具调用闭环（真实 DSH 声明工具 `list_agents`，断言 `tool_result` 无 `unknown tool`） |
| `framework-ui-verify.mjs` | 框架 `qq-bot-roost` mock 模式消息页「＋ 测试会话」UI 全链路（8 项） |
| `framework-host-chain-test.mjs` | 框架测试会话 → `roost-host/1` SSE → `dsh-roost` → 模拟 AI 全链路（11 项；群文本/群工具/私聊） |

框架侧测试会话前置：`qq-bot-roost`（mock 模式）运行 `ROOST_WEBUI_PORT=15299 node src/main.js --mock --serve --no-open`（需含「＋ 测试会话」改动）。框架宿主协议端口/token 从 `qq-bot-roost/config/bots/main.json` 读取。

### 2. `harness.js` + `lib/` —— L1 / L2 / L3 场景化测试底座

入口 `node harness.js <command> [flags]`，输出 JSON。详见 [`llms.txt`](llms.txt)。

- `harness stack` 检查 LLMSpy；`harness tools` 输出开发版工具清单；`harness gen` 生成边界用例
- `harness run --scenario ...`（L1）、`harness gui --suite=shell|electron|l3`（L2/L3）
- `harness evidence / diff / review / sync`
- 依赖：`node >= 26`、`bin/vidaimock/`（第三方 Apache-2.0 模拟服务，Windows x64）、`vendor/` 内的 `llmspy` 与 `yaml`

### 3. `config/` / `scenarios/` / `bin/` / `vendor/`

- `config/base`：VidaiMock 基础 provider / 模板；`config/pf86-shim.cjs`、`build-native.py`、`eb-test.config.mjs`：Electron 原生依赖编译/测试辅助
- `scenarios/*.yaml`：L1 场景（`smoke-multi-turn`、`smoke-tool-call`）
- `bin/vidaimock/`：第三方模拟服务（Apache-2.0，保留 `LICENSE`）
- `vendor/`：`llmspy`、`yaml` 依赖

## 环境与路径约定

- 以 Windows 工作区组织：`<workspace>/roost-test-harness`、`<workspace>/Roost-Desktop`、`<workspace>/douluo/dsh-roost`、`<workspace>/douluo/bot`（`qq-bot-roost`）
- Node 路径默认 `C:/Program Files/nodejs/node.exe`；部分脚本（`lib/paths.js` 之外的 `.cmd` / Python 工具 / `mock-live/server.mjs` fallback）沿用作者工作区路径，迁移到别处时按需改这些常量或环境变量
- 端口可用 `ROOST_HARNESS_LLMSPY_PORT` / `ROOST_HARNESS_MOCK_PORT` 避开本机已占用端口

## 模拟 AI 测试约定（重要口径）

- **只测试、不接真服务**：`mock-live` 仅连 `127.0.0.1`；不启动真实 QQ 网关、不调用真实模型 API、不把工具指向真实群
- **别被「HEAD 是最新」骗了**：`git status` / `git ls-files` 异常（如 index 被清空）时提交号新不代表磁盘新；测 GitHub 最新开发版请用 `git archive origin/main` 导出干净树替换 `fixture/kernel-root/node_modules/dsh-roost`，并加 `SKIP_KERNEL_SYNC=1`（否则 `sync-kernel.js` 会按 mtime 从本地工作树增量拷贝覆盖干净内核）、`DSH_ROOST_DIR`（工具清单从被测内核读取）
- **`dsh-roost` 已知 P0（截至 1.4.13 / `05d6487` 未修）**：最新 DSH 内核 `tools` 服务没有 `schemas()`，默认开启 `review` 时 `planNoToolsDeny` 失败被归为 `model_error`，`tone` 档默认 `onRepeatedFailure:'block'` ⇒ 全部 QQ 宿主回复被拦下。验证其它链路时 fixture 写 `review:{enabled:false}` 绕开；`CHAIN_REVIEW=on` 可复现默认审核拦下（3 会话账本 `0 -> 1`、`review-log.json` `blocked/model_error/tokens:0`）
- **同源 P1**：主轮工具收权（`planDenyTools`/`planGuestTools` 等）同样依赖 `tools.schemas()`，失败只 warn（「这一轮会拿到比预期更多的工具」）⇒ 权限分档 fail-open 放行超量工具
- **同源 P2**：`persona_view_reference_images` / `bg_list` 参数 `limit` 写裸 JSON Schema `minimum`，最新内核 value-schema DSL 不支持，注册失败
- OpenAI 标题生成辅助请求可能使用 `role:"developer"`（不是 `system`）；`classifyRequest`/`mock-live` 需同时兼容，否则 `toolCount:0` 的标题请求会抢走 `waitFor(mainOnly)`
- 框架测试会话 fixture 需把 `roostHost` 配置写到 `<DSH_HOME>/data/dsh-roost/config.json`（DSH 桌面端实际数据根，不是 `roost-data/`）；群聊/私聊测试会话默认名由 `/api/mock/sessions` 合并覆盖账本补名，避免被「mock群」盖掉
- 429 / 流式断连触发 DSH 宿主 5/5 重试，失败恢复期会吞掉同会话下一条输入；异常用例应各自独立 fixture + 独立 Electron 会话（也避开 Windows 同 `DSH_HOME` 缓存目录锁）

## 不入库内容

`fixture/`（含真实账号/会话/桌面前目录等本机数据）、`reports/`、`runs/`、`.tmp/`、`downloads/`、`mock-live/config.json`、`mock-live/seen.jsonl`、`mock-live/desktop-launch.log`、`mock-live/verify-last.*` 已在 `.gitignore` 排除。**任何真实凭据 / openid / AppSecret 都不得提交**；文中 `local-test-key` 仅为本地占位密钥。

## 许可

AGPL-3.0-only（见 [`LICENSE`](LICENSE)）。`bin/vidaimock/`、`vendor/` 第三方组件保留各自许可（VidaiMock 为 Apache-2.0）。
