// 生图：miora-media 服务对接
//
// 端点是 {server}/miora/v1，响应结构来自 2026-12-15 实测：
//   GET  /capabilities        → data.capabilities[].models[]（image.generate 4 个）
//   POST /tasks               → data 直接是一个 task（succeeded 时带 artifacts）
//   POST /tasks/batch-get     → data.tasks[]
// 生成是异步任务；但实测同步路径（小图）首次提交就 succeeded。

import { describe, it, expect, vi } from 'vite-plus/test'

import {
  IMAGE_CAPABILITY,
  VIDEO_CAPABILITY,
  fetchImageModels,
  fetchVideoModels,
  generateImagesWith,
  toPiImageModels,
  uploadReference
} from '../src/image-gen.ts'

const SERVER = { url: 'https://cb.test', domain: 'www.codebuddy.cn' }

/** 构造一个 Response，body 按 JSON 或文本 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('fetchImageModels', () => {
  it('取 image.generate 的模型清单', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(url)
      return jsonResponse({
        code: 0,
        data: {
          // video 放在前面：若不按 key 过滤会取错组
          capabilities: [
            { key: 'video.generate', models: [{ model_id: 'kling-video-v4' }] },
            {
              key: 'image.generate',
              models: [
                { model_id: 'hy-image-3.5', label: 'Hy Image 3.5' },
                { model_id: 'kling-image-v4', label: 'Kling 4.0' }
              ]
            }
          ]
        }
      })
    })
    const list = await fetchImageModels('tok', SERVER, undefined, fetchMock as any)
    expect(list.map((m) => m.model_id)).toEqual(['hy-image-3.5', 'kling-image-v4'])
    // 只应取 image.generate 那组，不能把 video 模型混进来
    expect(list.some((m) => m.model_id.includes('video'))).toBe(false)
    expect(calls[0]).toContain('/miora/v1/capabilities')
  })

  it('没有 image.generate 组 → 返回空数组', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: 0, data: { capabilities: [{ key: 'video.generate', models: [] }] } })
    )
    expect(await fetchImageModels('tok', SERVER, undefined, fetchMock as any)).toEqual([])
  })

  it('code≠0 → 抛错', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 14003, msg: 'too many requests' }))
    await expect(fetchImageModels('tok', SERVER, undefined, fetchMock as any)).rejects.toThrow(
      'too many requests'
    )
  })
})

describe('generateImagesWith', () => {
  it('成功：提交 → 直接 succeeded → 下载产物转 base64', async () => {
    const calls: Array<{ url: string; body?: any }> = []
    let phase = 0
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/miora/v1/tasks')) {
        phase = 1
        return jsonResponse({
          code: 0,
          data: {
            task_id: 'mmt_1',
            status: 'succeeded',
            artifacts: [
              {
                kind: 'image',
                url: 'https://cdn.test/a.png',
                mime_type: 'image/png',
                expired: false
              }
            ]
          }
        })
      }
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        return jsonResponse({
          code: 0,
          data: { tasks: [{ task_id: 'mmt_1', status: 'succeeded' }] }
        })
      }
      // 产物下载
      return new Response(Buffer.from([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    })

    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: '一只猫' }] },
      { aspectRatio: '1:1', size: '1K' } as any,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('stop')
    expect(r.output).toHaveLength(1)
    expect(r.output[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect((r.output[0] as any).data).toBe(Buffer.from([1, 2, 3]).toString('base64'))
    expect(r.api).toBe('miora-media')
    expect(r.provider).toBe('codebuddy')
    expect(r.timestamp).toBeGreaterThan(0)
    // 提交体应带 capability / model / params（aspect_ratio / resolution 已映射）
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body).toMatchObject({
      capability: IMAGE_CAPABILITY,
      model: 'hy-image-3.5',
      params: { prompt: '一只猫', aspect_ratio: '1:1', resolution: '1K' }
    })
    expect(phase).toBe(1)
  })

  it('缺少 prompt → 直接 error 且不打请求', async () => {
    const fetchMock = vi.fn()
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [] },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('error')
    expect(r.errorMessage).toContain('prompt')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('任务 failed → error 且带上游 message', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'mmt_2', status: 'failed', error: { message: '内容审核未通过' } }
        })
      }
      return jsonResponse({ code: 0, data: { tasks: [] } })
    })
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: 'x' }] },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('error')
    expect(r.errorMessage).toBe('内容审核未通过')
  })

  it('提交 HTTP 非 2xx → error 而不抛错（pi 约定）', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: 14003, msg: 'too many requests' }, 429)
    )
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: 'x' }] },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('error')
    expect(r.errorMessage).toContain('too many requests')
  })

  it('signal 已 abort → stopReason = aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    // 真实 fetch 在 signal 已 abort 时会立即 reject
    const fetchMock = vi.fn(async () => {
      if (ac.signal.aborted) throw new Error('aborted')
      return jsonResponse({ code: 0, data: { task_id: 't', status: 'succeeded' } })
    })
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: 'x' }] },
      undefined,
      ac.signal,
      fetchMock as any
    )
    expect(r.stopReason).toBe('aborted')
  })
})

describe('generateImagesWith · n 多张', () => {
  /** 统一的 fetch mock：提交返回 artifacts（数量可控），产物按 index 区分 */
  function mockWith(
    artifacts: Array<{ kind: string; url?: string; mime_type?: string; expired?: boolean }>
  ) {
    const calls: Array<{ url: string; body?: any }> = []
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'mmt_n', status: 'succeeded', artifacts }
        })
      }
      if (url.endsWith('/jobs')) return jsonResponse({ code: 0, data: { tasks: [] } })
      return new Response(Buffer.from([7]), {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    })
    return { calls, fetchMock }
  }

  const two = [
    { kind: 'image', url: 'https://cdn.test/a.png', mime_type: 'image/png', expired: false },
    { kind: 'image', url: 'https://cdn.test/b.png', mime_type: 'image/png', expired: false }
  ]

  it('n=2 → 提交体带 n，两个产物都变成 ImageContent', async () => {
    const { calls, fetchMock } = mockWith(two)
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: '两只猫' }] },
      { n: 2 } as any,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('stop')
    expect(r.output).toHaveLength(2)
    expect(r.output.every((b: any) => b.type === 'image')).toBe(true)
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body.params.n).toBe(2)
  })

  it('不给 n → 提交体不带 n', async () => {
    const { calls, fetchMock } = mockWith([two[0]])
    await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: '一只猫' }] },
      undefined,
      undefined,
      fetchMock as any
    )
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect('n' in (submit?.body.params ?? {})).toBe(false)
  })

  it.each([0, -1, 1.5, NaN, '2'])('n 非法值 %s 被忽略（不传 n，不抛错）', async (bad) => {
    const { calls, fetchMock } = mockWith([two[0]])
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: 'x' }] },
      { n: bad } as any,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('stop')
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect('n' in (submit?.body.params ?? {})).toBe(false)
  })

  it('多个 artifact 中非 image / 已过期 / 无 url 的被跳过', async () => {
    const { fetchMock } = mockWith([
      two[0],
      { kind: 'video', url: 'https://cdn.test/x.mp4', mime_type: 'video/mp4', expired: false },
      { kind: 'image', url: 'https://cdn.test/old.png', mime_type: 'image/png', expired: true },
      { kind: 'image', mime_type: 'image/png', expired: false },
      two[1]
    ])
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: 'x' }] },
      { n: 5 } as any,
      undefined,
      fetchMock as any
    )
    expect(r.output).toHaveLength(2)
  })
})

/**
 * 回归：refreshModels 的返回值必须带上 image 模型。
 *
 * pi 的 provider-composer 把 refreshModels 的返回值当成**完整** models 列表
 * （provider-composer.js 的 currentExtension 用 refreshedExtensionModels 替掉
 * extension.models）。若 refreshModels 只返回 chat 模型，注册时给的 image 模型
 * 会被冲掉 —— 表现为 getModelsOfType('image') 恒为空。
 */
describe('toPiImageModels', () => {
  it('生成 type:image 的 pi 模型，api 用 miora-media', () => {
    const out = toPiImageModels([{ model_id: 'hy-image-3.5', label: 'Hy Image 3.5' }], {
      serverUrl: 'https://cb.test',
      providerId: 'codebuddy'
    })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      type: 'image',
      id: 'hy-image-3.5',
      name: 'Hy Image 3.5',
      api: 'miora-media',
      provider: 'codebuddy',
      baseUrl: 'https://cb.test/miora/v1',
      input: ['text'],
      output: ['image']
    })
  })

  it('label 缺失时用 model_id 当 name', () => {
    const out = toPiImageModels([{ model_id: 'x-1' }], {
      serverUrl: 'https://cb.test',
      providerId: 'codebuddy'
    })
    expect(out[0].name).toBe('x-1')
  })
})

describe('fetchVideoModels', () => {
  it('取 video.generate 的模型清单（不混入 image）', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        code: 0,
        data: {
          capabilities: [
            { key: 'image.generate', models: [{ model_id: 'hy-image-3.5' }] },
            {
              key: 'video.generate',
              models: [
                { model_id: 'kling-video-v4', label: 'Kling 4.0' },
                { model_id: 'minimax-h3', label: 'MiniMax H3' }
              ]
            }
          ]
        }
      })
    )
    const list = await fetchVideoModels('tok', SERVER, undefined, fetchMock as any)
    expect(list.map((m) => m.model_id)).toEqual(['kling-video-v4', 'minimax-h3'])
    expect(list.some((m) => m.model_id.includes('image'))).toBe(false)
  })

  it('没有 video.generate 组 → 返回空数组', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ code: 0, data: { capabilities: [{ key: 'image.generate', models: [] }] } })
    )
    expect(await fetchVideoModels('tok', SERVER, undefined, fetchMock as any)).toEqual([])
  })

  it('VIDEO_CAPABILITY 常量为 video.generate', () => {
    expect(VIDEO_CAPABILITY).toBe('video.generate')
  })
})

describe('图生图 / 参考图（img2img）', () => {
  /** 打桩 fetch：/uploads → 给 upload.url；PUT → 200；/tasks → succeeded */
  function mockImg2Img() {
    const calls: Array<{ url: string; method?: string; body?: any }> = []
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
      })
      if (url.endsWith('/miora/v1/uploads')) {
        return jsonResponse({
          code: 0,
          data: {
            file_key: 'fk-1',
            reused: false,
            upload: {
              url: 'https://cos.test/put',
              method: 'PUT',
              headers: { 'Content-Type': 'image/png' }
            }
          }
        })
      }
      if (url === 'https://cos.test/put') return new Response('', { status: 200 })
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: {
            task_id: 't1',
            status: 'succeeded',
            artifacts: [{ kind: 'image', url: 'https://cdn.test/a.png', mime_type: 'image/png' }]
          }
        })
      }
      return new Response(Buffer.from([1]), {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    })
    return { calls, fetchMock }
  }

  it('uploadReference：POST /uploads 后 PUT 二进制，返回 file_key', async () => {
    const { calls, fetchMock } = mockImg2Img()
    const fk = await uploadReference(
      { accessToken: 'tok', server: SERVER },
      { data: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/png' },
      undefined,
      fetchMock as any
    )
    expect(fk).toBe('fk-1')
    const up = calls.find((c) => c.url.endsWith('/uploads'))
    expect(up?.body).toMatchObject({ mime_type: 'image/png', bytes: 3 })
    expect(up?.body.sha256).toHaveLength(64)
    const put = calls.find((c) => c.url === 'https://cos.test/put')
    expect(put?.method).toBe('PUT')
  })

  it('uploadReference：reused 时不再 PUT', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(url)
      return jsonResponse({
        code: 0,
        data: { file_key: 'fk-reused', reused: true }
      })
    })
    const fk = await uploadReference(
      { accessToken: 'tok', server: SERVER },
      { data: Buffer.from([1]).toString('base64'), mimeType: 'image/png' },
      undefined,
      fetchMock as any
    )
    expect(fk).toBe('fk-reused')
    expect(calls).toHaveLength(1)
  })

  it('带图片块 → 上传并写入 params.references[].file_key', async () => {
    const { calls, fetchMock } = mockImg2Img()
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      {
        input: [
          { type: 'text', text: 'change to blue' },
          { type: 'image', data: Buffer.from([9]).toString('base64'), mimeType: 'image/png' }
        ]
      },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('stop')
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body.params.references).toEqual([{ file_key: 'fk-1' }])
    expect(submit?.body.params.prompt).toBe('change to blue')
  })

  it('无图片块 → 不带 references 字段', async () => {
    const { calls, fetchMock } = mockImg2Img()
    await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: 'plain' }] },
      undefined,
      undefined,
      fetchMock as any
    )
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect('references' in (submit?.body.params ?? {})).toBe(false)
  })

  it('多张参考图 → 各自上传，references 数量对应', async () => {
    const { calls, fetchMock } = mockImg2Img()
    await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      {
        input: [
          { type: 'text', text: 'merge' },
          { type: 'image', data: Buffer.from([1]).toString('base64'), mimeType: 'image/png' },
          { type: 'image', data: Buffer.from([2]).toString('base64'), mimeType: 'image/png' }
        ]
      },
      undefined,
      undefined,
      fetchMock as any
    )
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect((submit?.body.params.references ?? []).length).toBe(2)
  })
})

describe('artifact 引用（引用上次生成结果当参考图）', () => {
  function mockWithReferences() {
    const calls: Array<{ url: string; body?: any }> = []
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: {
            task_id: 'mmt_new',
            status: 'succeeded',
            artifacts: [{ kind: 'image', url: 'https://cdn.test/out.png', mime_type: 'image/png' }]
          }
        })
      }
      return new Response(Buffer.from([1]), {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    })
    return { calls, fetchMock }
  }

  it('image 块带 artifact → 直接引用，不上传', async () => {
    const { calls, fetchMock } = mockWithReferences()
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      {
        input: [
          { type: 'text', text: 'make it red' },
          {
            type: 'image',
            data: '',
            mimeType: 'image/png',
            artifact: { task_id: 'mmt_prev', index: 0 }
          } as any
        ]
      },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(r.stopReason).toBe('stop')
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit?.body.params.references).toEqual([
      { artifact: { task_id: 'mmt_prev', index: 0 } }
    ])
    // 不应该发起 /uploads
    expect(calls.some((c) => c.url.endsWith('/uploads'))).toBe(false)
  })

  it('没有 artifact → 走上传路径', async () => {
    const calls: any[] = []
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/miora/v1/uploads')) {
        return jsonResponse({
          code: 0,
          data: { file_key: 'fk-x', reused: true }
        })
      }
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 't', status: 'succeeded', artifacts: [] }
        })
      }
      return new Response(Buffer.from([1]), { status: 200 })
    })
    await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      {
        input: [
          { type: 'text', text: 'x' },
          { type: 'image', data: Buffer.from([1]).toString('base64'), mimeType: 'image/png' }
        ]
      },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(calls.some((c) => c.url.endsWith('/uploads'))).toBe(true)
    const submit = calls.find((c) => c.url.endsWith('/miora/v1/tasks'))
    expect(submit.body.params.references).toEqual([{ file_key: 'fk-x' }])
  })

  it('artifact 缺 task_id 或缺 index → 回退走上传', async () => {
    const calls: any[] = []
    const fetchMock = vi.fn(async (url: string, init?: any) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined })
      if (url.endsWith('/miora/v1/uploads'))
        return jsonResponse({ code: 0, data: { file_key: 'fk', reused: true } })
      if (url.endsWith('/miora/v1/tasks'))
        return jsonResponse({ code: 0, data: { task_id: 't', status: 'succeeded', artifacts: [] } })
      return new Response('', { status: 200 })
    })
    await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      {
        input: [
          { type: 'text', text: 'x' },
          {
            type: 'image',
            data: Buffer.from([1]).toString('base64'),
            mimeType: 'image/png',
            artifact: { task_id: 'only-id' }
          } as any
        ]
      },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(calls.some((c) => c.url.endsWith('/uploads'))).toBe(true)
  })

  it('成功结果的 responseId = task_id（供下次 artifact 引用）', async () => {
    const { fetchMock } = mockWithReferences()
    const r = await generateImagesWith(
      { accessToken: 'tok', server: SERVER, modelId: 'hy-image-3.5' },
      { input: [{ type: 'text', text: 'x' }] },
      undefined,
      undefined,
      fetchMock as any
    )
    expect(r.responseId).toBe('mmt_new')
  })
})
