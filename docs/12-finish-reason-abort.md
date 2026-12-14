# `Provider finish_reason: abort` 调查与修复

日期：2026-12-14
结论：**不是 API 结构变动导致的**。上游返回了 OpenAI 规范之外的
`finish_reason: "abort"`，而 pi-ai 不认识该值，把它判成硬错误。已在本插件内
归一化为 `stop`。

起因：使用中偶发 `Error: Provider finish_reason: abort`，两次。
用户提示「看看是不是 API 有变动」，并要求**不要频繁请求以免触发账号风控**。

## 结论摘要

| 问题               | 答案                                                                  |
| ------------------ | --------------------------------------------------------------------- |
| 错误文案由谁产生   | pi-ai 的 `mapStopReason()` 的 `default` 分支，**不是本插件**          |
| 触发条件           | 上游返回非标准 `finish_reason: "abort"`                               |
| `abort` 是标准值吗 | **不是**。OpenAI 规范只有 stop / length / tool_calls / content_filter |
| 是本插件引入的吗   | 不是。本插件此前完全不处理 `finish_reason`，原样透传                  |
| API 结构有变动吗   | **有**，但与本错误无关（见第五节）                                    |
| 修法               | SSE 层把 `abort` 归一化为 `stop`（`src/finish-reason.ts`）            |

## 一、错误来源定位

`Provider finish_reason: <值>` 这个字符串只出现在 pi-ai 里：

```
pi-ai/dist/bundle/chunks/openai-completions-*.js
pi-ai/dist/bundle/chunks/openrouter-chat-images-*.js
```

生成它的是 `mapStopReason`：

```js
function mapStopReason(reason) {
  if (reason === null) return { stopReason: 'stop' }
  switch (reason) {
    case 'stop':
    case 'end':
      return { stopReason: 'stop' }
    case 'length':
      return { stopReason: 'length' }
    case 'function_call':
    case 'tool_calls':
      return { stopReason: 'toolUse' }
    case 'content_filter':
      return { stopReason: 'error', errorMessage: 'Provider finish_reason: content_filter' }
    case 'network_error':
      return { stopReason: 'error', errorMessage: 'Provider finish_reason: network_error' }
    default:
      return { stopReason: 'error', errorMessage: `Provider finish_reason: ${reason}` }
  }
}
```

**`abort` 落进 `default`。** 于是上游的一次主动中断变成 `stopReason: "error"`，
pi 不会重试，直接向用户显示该错误。

`grep 'case"abort"'` 在 dist 里确实命中一处，但那是 RPC 命令的
`case "abort": session.abort()`，与 finish_reason 无关。

## 二、`abort` 是上游私有值

OpenAI Chat Completions 规范的 `finish_reason` 取值：
`stop` / `length` / `function_call` / `tool_calls` / `content_filter` / `null`。
**没有 `abort`。**

实测本网关正常流的取值分布（单次请求，逐块统计）：

```
11  "finish_reason":""      ← 中间块
 1  "finish_reason":"stop"  ← 末块
```

即：正常路径不会出现 `abort`，它只在特定的中断路径下产生。

### 没能复现的部分

无法稳定复现 `abort`：客户端主动断开（curl 3 秒后掐断）**不会**让上游回吐
`abort`（连接断了就读不到后续字节）。因此具体触发条件不明，可能涉及：

- 上游后端在生成中途主动终止
- 网关侧的某种限流 / 风控中止
- 模型侧异常退出

**本次未查明触发条件，只做了兼容处理。** 若日后能稳定复现，应补充记录。

## 三、修法

新增 `src/finish-reason.ts`，在 SSE 层把私有值映射为标准值：

```ts
const FINISH_REASON_ALIASES: Record<string, string> = {
  abort: 'stop'
}
```

映射为 `stop` 的理由：上游是主动中断流，已产出的正文是完整的，按正常结束处理
对用户最有利（正文照常入 transcript，pi 正常收尾）。

实现要点：

- 只改写 `finish_reason` 字段的值，**其余字节逐字节保留**（含 JSON 原有空白、
  SSE 注释行、空行、`data: [DONE]`）
- 用正则 `("finish_reason"\s*:\s*")([^"]*)(")`，只匹配带引号的精确值，
  不会误伤 `"aborted"` / `"aborts"`
- 负载不含 `finish_reason` 时直接返回，不做 JSON 解析
- 该层是**协议兼容**，与 `rewriteLeakedReasoning` 开关无关

`auth-fetch.ts` 的 `wrapSseResponse` 串起两件事：先归一化 finish_reason，
再按需改写思考泄漏。

顺带把 `reasoning-leak.ts` 里私有的 `createSseLineReader` 抽到
`src/sse-lines.ts`，供两处共用。

## 四、验证

A/B 对照，用**真实抓取的 SSE 形状**（含 `object` / `created` / `logprobs` /
`usage` 等字段，`data: …\n\n` 双换行分隔），仅把末块改为 `abort`，
走**真实的 pi-ai 管线**（`openAICompletionsApi().streamSimple`）：

```
未包装 → type=error  errorMessage="Provider finish_reason: abort"   正文="三个字"
已包装 → type=done   errorMessage=undefined                          正文="三个字"
```

**未包装这行精确复现了用户报错**；包装后正常结束，正文完整。

单元测试（`test/finish-reason.test.ts`，11 例）覆盖：`abort→stop` 改写、
保留原空白格式、标准值不改、空 `finish_reason` 不改、不含该字段时不解析、
不误伤 `aborted`、多 choice 同时改写、跨 chunk 拆行（chunkSize=1）、
结尾无换行、非 data 行透传。

`vp test` 206 通过；`vp check` 0 error。

## 五、API 有没有变动：有，但与本次错误无关

对照 `docs/09` 记录的 2026-10-14 数据：

| 项               | 2026-10-14 | 2026-12-14 |
| ---------------- | ---------- | ---------- |
| `agents`         | 15         | 15         |
| `models` 数组    | 24         | 26         |
| `craft` 分派清单 | 15         | **18**     |

`craft` 新增：`hy4std`、`hy4flash`、`hy4flash-free`、`minimax-m4`、`glm-5.4`；
`step-5-preview` 改名为 `step-5`；同时 `hy4-preview`、`glm-5.1`、`kimi-k3-1`
等已从清单移除。

当前 `craft` 18 个：

```
auto, hy4std, hy4flash, hy4flash-free, step-5, space-bunny, minimax-m4,
deepseek-v4.1-flash, deepseek-v4-pro, glm-5.4, glm-5.3, glm-5.3-flash,
glm-5.2, kimi-k3.1-pro, kimi-k3-1, kimi-k2.8-preview, minimax-m3.1-flash,
mimo-v2.6-pro
```

**模型发现会自动跟上**（缓存 TTL 5 分钟 / 下次启动），无需改代码。

`/v3/config` 的结构与 `code` 语义未见变化（`code=0`，字段同前）。

## 六、待确认

1. **`abort` 的稳定触发条件未查明**（见第二节）。当前只是兼容，不是根治。
2. **未确认是否还有其它非标准值**。若日后再遇到 `Provider finish_reason: xxx`，
   把 `xxx` 加进 `FINISH_REASON_ALIASES` 即可；需先判断该值语义最接近哪个标准值。
3. **未验证 `abort` 是否伴随正文截断**。本次按「正文完整」处理（映射为 `stop`）。
   若实测发现 `abort` 时正文常被截断，应改为映射 `length`（pi 会以此为
   「输出达上限」处理）。当前无证据支持这一点。

## 附：排查方法

```bash
# 1) 错误文案出处
PI=~/.pi/agent/install/releases/$(cat ~/.pi/agent/install/current-version)/node_modules/@earendil-works/pi-coding-agent
grep -rn "Provider finish_reason" "$PI/dist" | head

# 2) 正常流的 finish_reason 分布（单发即可，勿频繁请求）
TOKEN=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.env.HOME+'/.pi/agent/codebuddy-auth.json','utf8')).access)")
curl -s -N -X POST "https://copilot.tencent.com/v2/chat/completions" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "Accept: text/event-stream" \
  --data '{"model":"deepseek-v4.1-flash","stream":true,"messages":[{"role":"user","content":"hi"}],"max_tokens":20}' \
  | grep -oE '"finish_reason":"[^"]*"' | sort | uniq -c
```

**风控提示**：本次调查全程保持低频——单发、间隔数秒、无并发。`abort` 无法通过
客户端断开复现（连接一断就读不到后续字节），故没有做批量试探。
