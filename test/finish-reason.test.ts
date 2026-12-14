// 上游 finish_reason 归一化
//
// 背景：CodeBuddy 网关返回 OpenAI 规范之外的 `finish_reason: "abort"`。pi-ai 的
// mapStopReason 只认识 stop / length / function_call / tool_calls / content_filter /
// network_error，其余走 default 分支产出
//   stopReason: "error", errorMessage: "Provider finish_reason: abort"
// 于是本该可恢复的中断变成硬错误。本模块在 SSE 层把私有值映射为标准值。

import { describe, it, expect } from 'vite-plus/test'

import { normalizeFinishReasonPayload, normalizeFinishReasonStream } from '../src/finish-reason.ts'

describe('normalizeFinishReasonPayload', () => {
  it('abort → stop（保留其余字段与空白）', () => {
    const payload = '{"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"abort"}]}'
    const out = normalizeFinishReasonPayload(payload)
    expect(out).not.toBeNull()
    expect(out).toContain('"finish_reason":"stop"')
    // 其余内容逐字节不变
    expect(out).toBe(payload.replace('"abort"', '"stop"'))
  })

  it('保留 JSON 里原有的空格格式', () => {
    const payload = '{"finish_reason" : "abort" }'
    expect(normalizeFinishReasonPayload(payload)).toBe('{"finish_reason" : "stop" }')
  })

  it('标准值原样返回 null（无需改写）', () => {
    for (const v of ['stop', 'length', 'tool_calls', 'function_call', 'content_filter']) {
      expect(normalizeFinishReasonPayload(`{"finish_reason":"${v}"}`)).toBeNull()
    }
  })

  it('空字符串 finish_reason 不改写（流式中间块）', () => {
    expect(normalizeFinishReasonPayload('{"finish_reason":""}')).toBeNull()
  })

  it('不带 finish_reason 的负载不做 JSON 解析（性能与安全）', () => {
    expect(normalizeFinishReasonPayload('{"choices":[{"delta":{"content":"abort"}}]}')).toBeNull()
    expect(normalizeFinishReasonPayload('[DONE]')).toBeNull()
    expect(normalizeFinishReasonPayload('')).toBeNull()
  })

  it('不误伤 "aborted" 之类的近似值', () => {
    expect(normalizeFinishReasonPayload('{"finish_reason":"aborted"}')).toBeNull()
    expect(normalizeFinishReasonPayload('{"finish_reason":"aborts"}')).toBeNull()
  })

  it('多个 choice 同时改写', () => {
    const p = '{"choices":[{"finish_reason":"abort"},{"finish_reason":"abort"}]}'
    expect(normalizeFinishReasonPayload(p)).toBe(
      '{"choices":[{"finish_reason":"stop"},{"finish_reason":"stop"}]}'
    )
  })
})

describe('normalizeFinishReasonStream', () => {
  /** 把字符串切成指定大小的 chunk 喂进流，便于验证跨 chunk 拆行 */
  function streamOf(text: string, chunkSize = 7): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(text)
    return new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(bytes.slice(i, i + chunkSize))
        }
        controller.close()
      }
    })
  }

  async function collect(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let out = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      out += decoder.decode(value, { stream: true })
    }
    return out + decoder.decode()
  }

  it('改写 data 行里的 abort，非 data 行原样透传', async () => {
    const input =
      ': keep-alive\n' +
      'data: {"choices":[{"finish_reason":""}]}\n' +
      'data: {"choices":[{"finish_reason":"abort"}]}\n' +
      '\n' +
      'data: [DONE]\n'
    const out = await collect(normalizeFinishReasonStream(streamOf(input)))
    expect(out).toContain('"finish_reason":"stop"')
    expect(out).not.toContain('"abort"')
    // 注释行、空行、DONE 都要保留
    expect(out).toContain(': keep-alive\n')
    expect(out).toContain('data: [DONE]\n')
  })

  it('跨 chunk 拆行仍能改写', async () => {
    const input = 'data: {"choices":[{"finish_reason":"abort"}]}\n'
    // chunkSize=1：每个字节单独到达，行缓冲必须攒够整行
    const out = await collect(normalizeFinishReasonStream(streamOf(input, 1)))
    expect(out).toBe('data: {"choices":[{"finish_reason":"stop"}]}\n')
  })

  it('结尾无换行的残行也能处理', async () => {
    const input = 'data: {"choices":[{"finish_reason":"abort"}]}'
    const out = await collect(normalizeFinishReasonStream(streamOf(input)))
    expect(out).toBe('data: {"choices":[{"finish_reason":"stop"}]}')
  })

  it('标准 finish_reason 逐字节不变', async () => {
    const input = 'data: {"choices":[{"finish_reason":"length"}]}\n'
    expect(await collect(normalizeFinishReasonStream(streamOf(input)))).toBe(input)
  })
})
