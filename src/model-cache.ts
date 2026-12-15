// 持久化已发现的模型列表，消除启动时的模型发现竞态
//
// 问题：会话恢复走同步路径，而模型发现（GET /v3/config）是异步且带 5s 超时。
// 扩展初始化时只注册了 fallback（仅 `auto`），随后才 `void discoverAndReregister(...)`。
// 若会话在发现返回前恢复，getModel("codebuddy","hy4-preview") === undefined
//   → warning "Could not restore model ... (model no longer exists)"
//   → 回落到 auto，表现为"每次都得重新配一次模型"。
//
// 方案：把上次成功发现的模型落盘，启动时先同步载入缓存再注册，
// 网络发现完成后刷新缓存。缓存只是启动期的种子，不替代网络发现。
//
// 刻意不写 models.json：codebuddy 是扩展注册的 provider，其鉴权由 auth-fetch
// 拦截器注入（自定义 streamSimple）。在 models.json 里声明同 id 的原生 provider
// 会引入 baseUrl/api 的重复定义，并可能与 pi-model-manager 的跨进程锁相互干扰。

import * as fs from 'fs/promises'
import { homedir } from 'os'
import { dirname, join } from 'path'

import { CONFIG_DIR_NAME } from '@earendil-works/pi-coding-agent'

import type { PiModelConfig } from './models.ts'

/** 多模态模型缓存（生图 / 生视频共用：只需要 id 与显示名，不存 8.7KB 的 capabilities） */
export interface CachedMediaModel {
  model_id: string
  label?: string
}

/** @deprecated 旧名，保留导出供已有引用使用 */
export type CachedImageModel = CachedMediaModel

/** 旧版缓存字段 `imageModels` 对应的 capability key */
const LEGACY_IMAGE_CAPABILITY = 'image.generate'

const CACHE_VERSION = 1
// 缓存过期只用于日志提示；过期后仍会作为启动种子使用（有 15 个模型好过只有 auto）
const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

interface CacheDocument {
  version: number
  updatedAt: number
  models: PiModelConfig[]
  /** 按 capability key 分桶的多模态模型（image.generate / video.generate） */
  mediaModels?: Record<string, CachedMediaModel[]>
  /** 旧版字段：仅生图。新代码读写 mediaModels，此处只读兼容旧缓存文件 */
  imageModels?: CachedMediaModel[]
}

export function getModelCachePath(): string {
  return join(homedir(), CONFIG_DIR_NAME || '.pi', 'agent', 'codebuddy-models-cache.json')
}

function isValidModel(value: unknown): value is PiModelConfig {
  if (typeof value !== 'object' || value === null) return false
  const m = value as Record<string, unknown>
  return typeof m.id === 'string' && m.id.length > 0
}

function isValidMediaModel(value: unknown): value is CachedMediaModel {
  if (typeof value !== 'object' || value === null) return false
  const m = value as Record<string, unknown>
  return typeof m.model_id === 'string' && m.model_id.length > 0
}

/** 读缓存文档；缺失 / 损坏 / version 不匹配 → undefined。永不抛错。 */
async function readDocument(): Promise<CacheDocument | undefined> {
  try {
    const raw = await fs.readFile(getModelCachePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<CacheDocument>
    if (parsed?.version !== CACHE_VERSION) return undefined
    return parsed as CacheDocument
  } catch {
    return undefined
  }
}

/** 读取缓存的 chat 模型列表；缺失、损坏或为空时返回 []。永不抛错。 */
export async function readCachedModels(): Promise<PiModelConfig[]> {
  const parsed = await readDocument()
  if (!parsed) return []
  if (!Array.isArray(parsed.models)) return []
  const models = parsed.models.filter(isValidModel)
  if (models.length === 0) return []
  if (typeof parsed.updatedAt === 'number' && Date.now() - parsed.updatedAt > STALE_AFTER_MS) {
    // 过期但仍返回：种子再旧也比只有 auto 强，发现成功后会被覆盖。
    // 写 stderr 而非 stdout：pi 在非交互模式下接管 stdout（重定向到 stderr），
    // stdout 仅承载程序输出，诊断信息不能混入。
    // 用 error 级别（非 warn）：属常规路径噪声，仅备查。
    console.error('[codebuddy] model cache is stale (>7d), will refresh after discovery')
  }
  return models
}

/**
 * 读取某个 capability 的多模态模型缓存。
 * 旧缓存文件只存了 imageModels（无 mediaModels），读 image.generate 时兜底到它。
 */
export async function readCachedMediaModels(capability: string): Promise<CachedMediaModel[]> {
  const parsed = await readDocument()
  if (!parsed) return []
  const bucket = parsed.mediaModels?.[capability]
  if (Array.isArray(bucket)) return bucket.filter(isValidMediaModel)
  // 旧格式兼容：只有 imageModels 一个字段
  if (capability === LEGACY_IMAGE_CAPABILITY && Array.isArray(parsed.imageModels)) {
    return parsed.imageModels.filter(isValidMediaModel)
  }
  return []
}

/** 读缓存的生图模型（image.generate）。永不抛错。 */
export function readCachedImageModels(): Promise<CachedMediaModel[]> {
  return readCachedMediaModels(LEGACY_IMAGE_CAPABILITY)
}

/** 读缓存的生视频模型（video.generate）。永不抛错。 */
export function readCachedVideoModels(): Promise<CachedMediaModel[]> {
  return readCachedMediaModels('video.generate')
}

/**
 * 写缓存的串行队列。
 *
 * chat 与生图两条发现路径是并行跑的（各自 `void discover...`），写缓存时会先后
 * 读一下旧文档再回写整份 JSON。不加锁的话，后者的 readDocument 可能拿到前者
 * 写入之前的旧内容，把另一个字段抹掉（实测：image 先写、chat 后写，imageModels
 * 最终变成 undefined）。这里把每次写排成一队。
 */
let writeQueue: Promise<void> = Promise.resolve()

/**
 * 写入缓存（先写临时文件再 rename，避免读到半截内容）。永不抛错。
 *
 * chat 与多模态分开写：`models` 为空时不写（避免用空列表覆盖有效缓存）；
 * `mediaModels` 里没传的 capability 桶保留旧值（不会因聊天刷新而抹掉生图 / 生视频缓存）。
 */
export async function writeCachedModels(
  models: PiModelConfig[],
  mediaModels?: Record<string, CachedMediaModel[]>
): Promise<void> {
  const provided = mediaModels ?? {}
  if (!models?.length && Object.keys(provided).length === 0) return
  const run = async () => {
    const existing = await readDocument()
    const nextModels = models?.length ? models : (existing?.models ?? [])
    // 合并桶：传了的覆盖，没传的保留旧值；同时把旧 imageModels 迁到 mediaModels
    const bucketOf = (capability: string): CachedMediaModel[] => {
      const passed = provided[capability]
      if (passed?.length) return passed
      const existingBucket = existing?.mediaModels?.[capability]
      if (existingBucket?.length) return existingBucket
      if (capability === LEGACY_IMAGE_CAPABILITY && existing?.imageModels?.length) {
        return existing.imageModels
      }
      return []
    }
    const keys = new Set([...Object.keys(existing?.mediaModels ?? {}), ...Object.keys(provided)])
    if (existing?.imageModels?.length) keys.add(LEGACY_IMAGE_CAPABILITY)
    const nextMediaModels: Record<string, CachedMediaModel[]> = {}
    for (const key of keys) {
      const bucket = bucketOf(key)
      if (bucket.length > 0) nextMediaModels[key] = bucket
    }
    const path = getModelCachePath()
    const doc: CacheDocument = {
      version: CACHE_VERSION,
      updatedAt: Date.now(),
      models: nextModels,
      ...(Object.keys(nextMediaModels).length > 0 ? { mediaModels: nextMediaModels } : {})
    }
    await fs.mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.tmp`
    await fs.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8')
    await fs.rename(tmp, path)
  }
  const next = writeQueue.then(run, run).catch(() => {
    // 缓存写失败不影响运行，下次仍会重新发现
  })
  writeQueue = next
  await next
}
