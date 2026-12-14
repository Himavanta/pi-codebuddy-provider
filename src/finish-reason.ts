// 上游 finish_reason 归一化
//
// CodeBuddy 网关会返回 OpenAI 规范之外的 finish_reason 值。目前实测到 `"abort"`。
// pi-ai 的 mapStopReason 只认识 stop / length / function_call / tool_calls /
// content_filter / network_error（dist/bundle/chunks/openai-completions-*.js），
// 其余一律走 default 分支，产出
//   stopReason: "error"
//   errorMessage: "Provider finish_reason: abort"
// 于是一次本该可恢复的中断变成了硬错误，pi 也不会重试。
//
// 这里在 SSE 层把未知值改写成语义最接近的标准值，代价最小：
//   abort → stop    上游主动中断流；已产出的正文是完整的，按正常结束处理
//
// 只改 finish_reason，不动 delta / usage / 其余字段，逐字节保留原 JSON 结构之外的部分。

import { createSseLineReader } from './sse-lines.ts'

/** 上游私有 finish_reason → OpenAI 标准值。未列出的值原样保留。 */
const FINISH_REASON_ALIASES: Record<string, string> = {
  abort: 'stop'
}

/** `"finish_reason":"abort"` —— 只匹配带引号的精确值，避免碰到 "aborted" 之类 */
const FINISH_REASON_RE = /("finish_reason"\s*:\s*")([^"]*)(")/g

/**
 * 把一条 SSE `data:` 负载里的非标准 finish_reason 改写为标准值。
 * 返回 null 表示无需改写（调用方应原样透传原字节）。
 */
export function normalizeFinishReasonPayload(payload: string): string | null {
  if (!payload.includes('finish_reason')) return null
  let touched = false
  const next = payload.replace(FINISH_REASON_RE, (whole, head: string, value: string, tail) => {
    const mapped = FINISH_REASON_ALIASES[value]
    if (mapped === undefined) return whole
    touched = true
    return `${head}${mapped}${tail}`
  })
  return touched ? next : null
}

/** SSE 的 `data:` 行前缀（可能带前导空格） */
const DATA_PREFIX_RE = /^(data:\s?)(.*)$/s

/**
 * 包一层 SSE 字节流，只改写非标准 finish_reason，其余字节原样透传。
 *
 * 与 reasoning-leak 的改写相互独立：那个只处理 `delta.content`，这个只处理
 * `finish_reason`，两者可同时启用。
 */
export function normalizeFinishReasonStream(
  source: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const reader = createSseLineReader(new TextDecoder('utf-8'))
  const rewriteLine = (line: string): string => {
    const m = DATA_PREFIX_RE.exec(line)
    if (!m) return line
    const [, prefix, payload] = m
    const next = normalizeFinishReasonPayload(payload)
    return next === null ? line : prefix + next
  }
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        for (const line of reader.push(chunk)) {
          controller.enqueue(encoder.encode(rewriteLine(line) + '\n'))
        }
      },
      flush(controller) {
        const rest = reader.end()
        if (rest.length > 0) controller.enqueue(encoder.encode(rewriteLine(rest)))
      }
    })
  )
}
