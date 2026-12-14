// SSE 行缓冲：按 `\n` 切分增量字节流
//
// SSE 的行以 `\n` 结尾，但一次 read() 可能切在某行中间，故需要一个跨 chunk 的缓冲。
// 供 reasoning-leak 的正文改写与 finish-reason 的取值归一化共用。

export interface SseLineReader {
  /** 追加一个 chunk，返回其中已完整的行。 */
  push(chunk: Uint8Array): string[]
  /** 流结束：返回剩余未换行的尾巴（可能为空串）。 */
  end(): string
}

export function createSseLineReader(decoder: TextDecoder): SseLineReader {
  let buf = ''
  return {
    push(chunk: Uint8Array): string[] {
      buf += decoder.decode(chunk, { stream: true })
      const lines: string[] = []
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        lines.push(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
      }
      return lines
    },
    end(): string {
      const rest = buf + decoder.decode()
      buf = ''
      return rest
    }
  }
}
