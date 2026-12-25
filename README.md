# dsh-predict-probe

立项 2026-12-25（§363 的落地件）：让 DSH 吃到 OpenAI `prediction`（c 段）的加速。
三件事 = 接线 / 源 / 后备，一件一个文件。

## 1. 接线（index.js + cordis.patch.yml）

DSH 模型调用钩子 = `'llm/stream'` waterfall（`this: LlmRuntime, options: GenerateOptions, next`）。
插件 `apply(ctx)` 里 `ctx.on('llm/stream', ...)`，在 `next()` 之前往 `options.prediction`
塞 `{"type":"content","content":<期望文本>}`（引擎 oai.cpp:2870-2891 读的就是这个形状）。
注册 idiom 抄 modlens（`dsh/index.js:1180` 的 `ctx.on('agent/pre-step', ...)` 同族）。

**未验证项**：extra key 能否穿过 pi-ai 序列化到 HTTP body。本插件的第一跑就是验证它：
跑通 + 账本有 `src != none` 的行 = 接线通；若账本全 `none` 而源存在 = passthrough 断 → 走后备。

## 2. 源（index.js 的 source 策略）

- `session-last-reply`（默认）：插件记住自己为「同一 messages 集合」流过的回复；
  下一次同集合请求（retry/steering 重发）把它当 prediction 注入 = 期望文本在 history 外的真 source 3。
  首轮无 prior = 基线，天然带内 A/B。
- `last-assistant`（对照臂）：messages 里最后一条 assistant = 期望文本**已在 history**
  （a 段已索引）⇒ 预期增益 ≈ 0；用来量冗余惩罚与验证管道通不通。
- `off`：只记账不注入（纯基线）。

账本 `ledger.jsonl` 每请求一行：`ts / src / predChars / nMessages / model` +
流尾 timings（实测 2026-12-25：流式末 chunk 带**顶层 `timings`** =
`predicted_n / predicted_ms / predicted_per_second / ttft_ms / total_ms / prompt_n / cache_n …`，
**没有** draft 字段）+ **每请求接受量** `draftProposed / draftAccepted`
（= `/metrics` 的 `radiance:draft_tokens_total` / `draft_accepted_total` 前后差；
OAI timings 不带 draft，接受量只能这么拿；并发请求会污染差值 ⇒ A/B 跑单流）。

## 3. 后备（shim.mjs）

passthrough 断时的路：body-owning proxy（默认 8097 → 8099）。proxy 自己拼 body，
不依赖 pi-ai：`injectPrediction(body)` 与插件同源（resolvePrediction）。
`node shim.mjs` 起；客户端（或 curl）把 baseUrl 指过来即可。账本 `ledger-shim.jsonl`。

## A/B 协议（读法）

1. `config.source = off` 跑 N 轮真实流 → 基线账本。
2. `config.source = session-last-reply` 同 N 轮 → 处理组。
3. 比同 prompt 形态的账本 `draftAccepted`（接受量）与 `predicted_per_second`（tok/s）。
4. 判据：处理组 ≥ +5% 接受量 = DSH 吃到 ③；≈ 0 = DSH 的 ③ 份额薄（源都在 history 里），
   20% 归 Continue 那类 edit/tab 客户端。

配置入口：profiles/web/cordis.patch.yml 的 insert 条目 config
（`enabled / source / maxChars / ledgerPath`）；改完 reload GUI。

## 测试

`node test.mjs` —— resolver / hash / shim 注入 / apply+fake stream+账本字段全断言。
