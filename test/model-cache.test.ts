import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'

import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test'

import type { PiModelConfig } from '../src/models.ts'

// 缓存路径由 homedir() 推导，测试前把 HOME 指到临时目录，避免污染真实 ~/.pi
const tmpHome = await fs.mkdtemp(join(os.tmpdir(), 'cb-cache-test-'))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => tmpHome }
})

const {
  readCachedModels,
  readCachedImageModels,
  readCachedVideoModels,
  writeCachedModels,
  getModelCachePath
} = await import('../src/model-cache.ts')

function model(id: string, extra: Partial<PiModelConfig> = {}): PiModelConfig {
  return {
    id,
    name: id,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 32000,
    ...extra
  }
}

describe('model-cache', () => {
  const cachePath = getModelCachePath()

  beforeEach(async () => {
    await fs.rm(cachePath, { force: true })
  })
  afterEach(async () => {
    await fs.rm(cachePath, { force: true })
  })

  it('缓存路径落在 pi agent 目录下', () => {
    expect(cachePath).toContain('codebuddy-models-cache.json')
  })

  it('无缓存时返回空数组（不抛错）', async () => {
    await expect(readCachedModels()).resolves.toEqual([])
  })

  it('写入后可原样读回', async () => {
    const models = [model('hy4-preview', { contextWindow: 1000000, maxTokens: 64000 })]
    await writeCachedModels(models)
    const got = await readCachedModels()
    expect(got).toHaveLength(1)
    expect(got[0]!.id).toBe('hy4-preview')
    expect(got[0]!.contextWindow).toBe(1000000)
    expect(got[0]!.maxTokens).toBe(64000)
  })

  it('空数组不写盘（避免用空列表覆盖有效缓存）', async () => {
    await writeCachedModels([model('auto')])
    await writeCachedModels([])
    expect(await readCachedModels()).toHaveLength(1)
  })

  it('损坏的 JSON 返回空数组而不抛错', async () => {
    await fs.mkdir(join(tmpHome, '.pi', 'agent'), { recursive: true })
    await fs.writeFile(cachePath, '{{{broken', 'utf8')
    await expect(readCachedModels()).resolves.toEqual([])
  })

  it('version 不匹配返回空数组', async () => {
    await fs.mkdir(join(tmpHome, '.pi', 'agent'), { recursive: true })
    await fs.writeFile(
      cachePath,
      JSON.stringify({ version: 999, updatedAt: Date.now(), models: [model('x')] }),
      'utf8'
    )
    await expect(readCachedModels()).resolves.toEqual([])
  })

  it('过滤缺 id 的非法条目', async () => {
    await fs.mkdir(join(tmpHome, '.pi', 'agent'), { recursive: true })
    await fs.writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        models: [model('keep'), { name: 'no-id' }, 'garbage']
      }),
      'utf8'
    )
    const got = await readCachedModels()
    expect(got).toHaveLength(1)
    expect(got[0]!.id).toBe('keep')
  })

  it('过期缓存仍作为启动种子返回（有模型好过只有 auto）', async () => {
    await fs.mkdir(join(tmpHome, '.pi', 'agent'), { recursive: true })
    const stale = Date.now() - 30 * 24 * 60 * 60 * 1000
    await fs.writeFile(
      cachePath,
      JSON.stringify({ version: 1, updatedAt: stale, models: [model('old')] }),
      'utf8'
    )
    expect(await readCachedModels()).toHaveLength(1)
  })

  it('写入失败不抛出（只读环境下不阻断启动）', async () => {
    // 把 agent 目录替换成一个文件，mkdir 必然失败，验证 writeCachedModels 不向上抛
    const agentDir = join(tmpHome, '.pi', 'agent')
    await fs.rm(agentDir, { recursive: true, force: true })
    await fs.mkdir(join(tmpHome, '.pi'), { recursive: true })
    await fs.writeFile(agentDir, 'not-a-dir', 'utf8')
    await expect(writeCachedModels([model('x')])).resolves.toBeUndefined()
    await fs.rm(agentDir, { force: true })
  })
})

describe('model-cache · 生图模型', () => {
  const cachePath = getModelCachePath()
  beforeEach(async () => {
    await fs.rm(cachePath, { force: true })
  })
  afterEach(async () => {
    await fs.rm(cachePath, { force: true })
  })

  it('无缓存时返回空数组', async () => {
    await expect(readCachedImageModels()).resolves.toEqual([])
    await expect(readCachedVideoModels()).resolves.toEqual([])
  })

  it('写入后可读回（model_id / label）', async () => {
    await writeCachedModels([model('chat-1')], {
      'image.generate': [{ model_id: 'hy-image-3.5', label: 'Hy Image 3.5' }]
    })
    const got = await readCachedImageModels()
    expect(got).toEqual([{ model_id: 'hy-image-3.5', label: 'Hy Image 3.5' }])
  })

  it('chat 与生图共存同一文件：各写一次不互相覆盖', async () => {
    await writeCachedModels([model('chat-1')])
    await writeCachedModels([], { 'image.generate': [{ model_id: 'mm-1', label: 'MiniMax' }] })
    // chat 还在（未被 [ ] 覆盖），生图也在
    expect((await readCachedModels()).map((m) => m.id)).toEqual(['chat-1'])
    expect((await readCachedImageModels()).map((m) => m.model_id)).toEqual(['mm-1'])
  })

  it('只写 chat 不会抹掉已有的生图缓存', async () => {
    await writeCachedModels([model('chat-1')], { 'image.generate': [{ model_id: 'mm-1' }] })
    await writeCachedModels([model('chat-2')])
    expect(await readCachedImageModels()).toEqual([{ model_id: 'mm-1' }])
  })

  it('只写生图不会抹掉已有的 chat 缓存', async () => {
    await writeCachedModels([model('chat-1')], { 'image.generate': [{ model_id: 'mm-1' }] })
    await writeCachedModels([], { 'image.generate': [{ model_id: 'mm-2' }] })
    expect((await readCachedModels()).map((m) => m.id)).toEqual(['chat-1'])
  })

  it('旧缓存文件没有 imageModels 字段 → 返回 []', async () => {
    await fs.mkdir(join(tmpHome, '.pi', 'agent'), { recursive: true })
    await fs.writeFile(
      cachePath,
      JSON.stringify({ version: 1, updatedAt: Date.now(), models: [model('x')] }),
      'utf8'
    )
    await expect(readCachedImageModels()).resolves.toEqual([])
  })

  it('过滤缺 model_id 的非法条目', async () => {
    await fs.mkdir(join(tmpHome, '.pi', 'agent'), { recursive: true })
    await fs.writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        models: [],
        imageModels: [{ model_id: 'ok' }, { label: 'no-id' }, 'garbage']
      }),
      'utf8'
    )
    expect(await readCachedImageModels()).toEqual([{ model_id: 'ok' }])
  })
})

describe('model-cache · 并发写（回归）', () => {
  const cachePath = getModelCachePath()
  beforeEach(async () => {
    await fs.rm(cachePath, { force: true })
  })
  afterEach(async () => {
    await fs.rm(cachePath, { force: true })
  })

  it('chat 与生图同时写 → 两者的字段都保留（不互相覆盖）', async () => {
    // 复现真实时序：session_start 里两条 discovery 并行跑，几乎同时写缓存。
    // 不加串行队列时，先写的 image 会被后写的 chat 覆盖掉（实测到过）。
    await Promise.all([
      writeCachedModels([model('chat-1')]),
      writeCachedModels([], { 'image.generate': [{ model_id: 'mm-1', label: 'MM' }] })
    ])
    expect((await readCachedModels()).map((m) => m.id)).toEqual(['chat-1'])
    expect((await readCachedImageModels()).map((m) => m.model_id)).toEqual(['mm-1'])
  })

  it('连发多次仍不丢字段', async () => {
    await Promise.all([
      writeCachedModels([model('c1')]),
      writeCachedModels([], { 'image.generate': [{ model_id: 'i1' }] }),
      writeCachedModels([model('c2')]),
      writeCachedModels([], { 'image.generate': [{ model_id: 'i2' }] })
    ])
    const models = await readCachedModels()
    const images = await readCachedImageModels()
    expect(models.length).toBeGreaterThan(0)
    expect(images.length).toBeGreaterThan(0)
  })
})

describe('model-cache · 生视频模型（mediaModels 分桶）', () => {
  const cachePath = getModelCachePath()
  beforeEach(async () => {
    await fs.rm(cachePath, { force: true })
  })
  afterEach(async () => {
    await fs.rm(cachePath, { force: true })
  })

  it('video.generate 单独落入 mediaModels 桶', async () => {
    await writeCachedModels([model('chat-1')], {
      'video.generate': [{ model_id: 'kling-video-v4', label: 'Kling 4.0' }]
    })
    expect(await readCachedVideoModels()).toEqual([
      { model_id: 'kling-video-v4', label: 'Kling 4.0' }
    ])
    // 生图不存在 → 仍为空
    await expect(readCachedImageModels()).resolves.toEqual([])
  })

  it('生图与生视频共存且互不干扰', async () => {
    await writeCachedModels([model('chat-1')], {
      'image.generate': [{ model_id: 'hy-image-3.5' }],
      'video.generate': [{ model_id: 'kling-video-v4' }]
    })
    expect((await readCachedImageModels()).map((m) => m.model_id)).toEqual(['hy-image-3.5'])
    expect((await readCachedVideoModels()).map((m) => m.model_id)).toEqual(['kling-video-v4'])
  })

  it('只写 video 不会抹掉已有 image 桶', async () => {
    await writeCachedModels([model('chat-1')], {
      'image.generate': [{ model_id: 'hy-image-3.5' }]
    })
    await writeCachedModels([], { 'video.generate': [{ model_id: 'kling-video-v4' }] })
    expect((await readCachedImageModels()).map((m) => m.model_id)).toEqual(['hy-image-3.5'])
    expect((await readCachedVideoModels()).map((m) => m.model_id)).toEqual(['kling-video-v4'])
  })

  it('旧缓存只有 imageModels（无 mediaModels）→ 仍能读出生图', async () => {
    await fs.mkdir(join(tmpHome, '.pi', 'agent'), { recursive: true })
    await fs.writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        models: [model('chat-1')],
        imageModels: [{ model_id: 'hy-image-3.5' }]
      }),
      'utf8'
    )
    expect(await readCachedImageModels()).toEqual([{ model_id: 'hy-image-3.5' }])
    await expect(readCachedVideoModels()).resolves.toEqual([])
  })
})
