// 生视频：miora-media 的 video.generate（text 模式）
//
// 与生图共用 /tasks + /tasks/batch-get 异步协议；产物是 video/mp4，
// 下载到本地文件后把路径返回给调用方。单测用打桩 fetch，不发真实请求。

import { describe, it, expect, vi } from 'vite-plus/test'

import { generateVideoWith } from '../src/video-gen.ts'

const SERVER = { url: 'https://cb.test', domain: 'www.codebuddy.cn' }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('generateVideoWith', () => {
  it('成功：提交 → 轮询 → succeeded → 下载 mp4 保存到文件', async () => {
    const calls: Array<{ url: string; method?: string; body?: any }> = []
    let polled = 0
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({
        url,
        method: init?.method,
        body: init?.body ? JSON.parse(init.body) : undefined
      })
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'vt_1', status: 'running', progress: 5, next_poll_after_ms: 1 }
        })
      }
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        polled++
        const status = polled >= 2 ? 'succeeded' : 'running'
        return jsonResponse({
          code: 0,
          data: {
            tasks: [
              {
                task_id: 'vt_1',
                status,
                progress: status === 'succeeded' ? 100 : 50,
                artifacts:
                  status === 'succeeded'
                    ? [{ kind: 'video', url: 'https://cdn.test/v.mp4', mime_type: 'video/mp4' }]
                    : [],
                billing: { actual_credit: 23.22 },
                model: 'minimax-video-h3-lite'
              }
            ]
          }
        })
      }
      // 产物下载
      return new Response(Buffer.from('mp4-bytes'), {
        status: 200,
        headers: { 'content-type': 'video/mp4' }
      })
    })

    const r = await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      {
        prompt: 'a red ball',
        seconds: 4,
        resolution: '480P',
        aspectRatio: '16:9',
        outputDir: '/tmp/vtest-out-1'
      },
      undefined,
      fetchMock as any
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.result.taskId).toBe('vt_1')
    expect(r.result.model).toBe('minimax-video-h3-lite')
    expect(r.result.credit).toBe(23.22)
    expect(r.result.path).toContain('/tmp/vtest-out-1')
    expect(r.result.path).toMatch(/\.mp4$/)
    // 提交体：capability=video.generate + params（seconds/resolution/aspect_ratio 已映射）
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body).toMatchObject({
      capability: 'video.generate',
      params: {
        type: 'text',
        prompt: 'a red ball',
        seconds: 4,
        resolution: '480P',
        aspect_ratio: '16:9'
      }
    })
    // model 未传时 JSON 里不应有该键（undefined 会被 JSON.stringify 丢弃）
    expect('model' in (submit?.body ?? {})).toBe(false)
    // 产物已写盘
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(r.result.path, 'utf8')).toBe('mp4-bytes')
  }, 30_000)

  it('任务失败 → ok:false 带错误信息', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'vt_2', status: 'failed', error: { message: 'model is busy' } }
        })
      }
      return jsonResponse({ code: 0, data: { tasks: [] } })
    })
    const r = await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      { prompt: 'x' },
      undefined,
      fetchMock as any
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toBe('model is busy')
  }, 30_000)

  it('提交 HTTP 400 → ok:false 带上游 msg', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: 400, msg: 'seconds must be 4-15' }, 400)
    )
    const r = await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      { prompt: 'x', seconds: 2 },
      undefined,
      fetchMock as any
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain('seconds must be 4-15')
  }, 30_000)

  it('成功但没有视频产物 → ok:false', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'vt_3', status: 'succeeded', artifacts: [] }
        })
      }
      return jsonResponse({ code: 0, data: { tasks: [] } })
    })
    const r = await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      { prompt: 'x' },
      undefined,
      fetchMock as any
    )
    expect(r.ok).toBe(false)
  }, 30_000)

  it('产物保存到指定 outputDir', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: {
            task_id: 'vt_4',
            status: 'succeeded',
            artifacts: [{ kind: 'video', url: 'https://cdn.test/v.mp4', mime_type: 'video/mp4' }]
          }
        })
      }
      return new Response(Buffer.from('v'), {
        status: 200,
        headers: { 'content-type': 'video/mp4' }
      })
    })
    const r = await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      { prompt: 'x', outputDir: '/tmp/vtest-out' },
      undefined,
      fetchMock as any
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.result.path.startsWith('/tmp/vtest-out/')).toBe(true)
  }, 30_000)
})

describe('video_generate · frames 模式（首尾帧）', () => {
  function mockUpload() {
    const calls: Array<{ url: string; body?: any }> = []
    let uploadSeq = 0
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/miora/v1/uploads')) {
        uploadSeq++
        return jsonResponse({
          code: 0,
          data: {
            file_key: `fk-${uploadSeq}`,
            reused: false,
            upload: { url: `https://cos.test/p${uploadSeq}`, method: 'PUT', headers: {} }
          }
        })
      }
      if (url.startsWith('https://cos.test/')) return new Response('', { status: 200 })
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: {
            task_id: 'vt_f',
            status: 'succeeded',
            artifacts: [{ kind: 'video', url: 'https://cdn.test/v.mp4', mime_type: 'video/mp4' }]
          }
        })
      }
      return new Response(Buffer.from('v'), { status: 200 })
    })
    return { calls, fetchMock }
  }

  it('firstFrame + lastFrame → type=frames 且两帧都上传为 file_key', async () => {
    const { calls, fetchMock } = mockUpload()
    const r = await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      {
        prompt: 'animate',
        firstFrame: 'data:image/png;base64,QUJD',
        lastFrame: 'data:image/png;base64,REVG',
        outputDir: '/tmp/vf1'
      },
      undefined,
      fetchMock as any
    )
    expect(r.ok).toBe(true)
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body.params.type).toBe('frames')
    expect(submit?.body.params.first_frame).toEqual({ file_key: 'fk-1' })
    expect(submit?.body.params.last_frame).toEqual({ file_key: 'fk-2' })
    // 两次 /uploads
    expect(calls.filter((c) => c.url.endsWith('/uploads')).length).toBe(2)
  }, 30_000)

  it('只给 firstFrame 也能走 frames（客户端同款：first||last 任一即 frames）', async () => {
    const { calls, fetchMock } = mockUpload()
    await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      { prompt: 'x', firstFrame: 'data:image/png;base64,QUJD', outputDir: '/tmp/vf2' },
      undefined,
      fetchMock as any
    )
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body.params.type).toBe('frames')
    expect(submit?.body.params.first_frame).toEqual({ file_key: 'fk-1' })
    expect('last_frame' in (submit?.body.params ?? {})).toBe(false)
  }, 30_000)
})

describe('video_generate · reference 模式（参考素材）', () => {
  function mockUpload() {
    const calls: Array<{ url: string; body?: any }> = []
    let uploadSeq = 0
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/miora/v1/uploads')) {
        uploadSeq++
        return jsonResponse({
          code: 0,
          data: { file_key: `fk-${uploadSeq}`, reused: true }
        })
      }
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: {
            task_id: 'vt_r',
            status: 'succeeded',
            artifacts: [{ kind: 'video', url: 'https://cdn.test/v.mp4', mime_type: 'video/mp4' }]
          }
        })
      }
      return new Response(Buffer.from('v'), { status: 200 })
    })
    return { calls, fetchMock }
  }

  it('三类参考素材都上传并按组写入 reference_*', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'vref-'))
    const mp4 = join(dir, 'ref.mp4')
    const mp3 = join(dir, 'ref.mp3')
    writeFileSync(mp4, 'fake-mp4')
    writeFileSync(mp3, 'fake-mp3')
    const { calls, fetchMock } = mockUpload()
    await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      {
        prompt: 'mix',
        referenceImages: ['data:image/png;base64,QQ=='],
        referenceVideos: [mp4],
        referenceAudios: [mp3],
        outputDir: '/tmp/vr1'
      },
      undefined,
      fetchMock as any
    )
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body.params.type).toBe('reference')
    expect(submit?.body.params.reference_images).toEqual([{ file_key: 'fk-1' }])
    expect(submit?.body.params.reference_videos).toEqual([{ file_key: 'fk-2' }])
    expect(submit?.body.params.reference_audios).toEqual([{ file_key: 'fk-3' }])
    expect(calls.filter((c) => c.url.endsWith('/uploads')).length).toBe(3)
  }, 30_000)

  it('frames 优先于 reference（客户端同款优先级）', async () => {
    const { calls, fetchMock } = mockUpload()
    await generateVideoWith(
      { accessToken: 'tok', server: SERVER },
      {
        prompt: 'x',
        firstFrame: 'data:image/png;base64,QQ==',
        referenceImages: ['data:image/png;base64,Qg=='],
        outputDir: '/tmp/vr2'
      },
      undefined,
      fetchMock as any
    )
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body.params.type).toBe('frames')
  }, 30_000)
})
