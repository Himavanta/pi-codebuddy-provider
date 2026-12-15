import { createHash } from 'node:crypto'

// 生图：miora-media 服务（codebuddy 的 ImageGen 后端）
//
// 端点：GET {server}/miora/v1/capabilities → 拿到 image.generate 的模型清单
//       POST {server}/miora/v1/tasks        → 提交任务（异步，succeeded 时带 artifacts）
//       POST {server}/miora/v1/uploads      → 上传参考图
//       POST {server}/miora/v1/tasks/batch-get → 轮询
//
// pi 的 image 模型不出现在 /model，只能在 codemode（models.generateImages）或
// 扩展内调用。本地 pi-ai 1.10.0 的 ImagesOptions 只声明 metadata，但
// Models.generateImages 会原样透传 options（applyAuth: requestOptions = {...providerOptions,...}），
// 故 aspectRatio / size 这类键能到达这里；按文档约定读取，缺失则用模型默认。
//
// 类型名以本地 pi-ai/types.d.ts 为准：接口是 AssistantImages / ImageContent /
// TextContent（文档里的 ImagesResult / ImageBlock / TextBlock 在 1.10.0 里不存在）。
import type {
  AssistantImages,
  ImageContent,
  ImagesContext,
  ImagesOptions,
  TextContent
} from '@earendil-works/pi-ai'

import type { ServerInfo } from './config.ts'

/** pi 里给 image 模型用的自定义 api key（provider 的 images 表按它索引） */
export const MIORA_IMAGE_API = 'miora-media'

/**
 * miora 模型 → pi 的 image 模型配置。
 *
 * 注意：**这些模型必须同时出现在 registerProvider 的 models 与 refreshModels 的返回里**。
 * pi 的 provider-composer 把 refreshModels 的返回值当成完整 models 列表
 * （currentExtension 会用 refreshedExtensionModels 替掉 extension.models），
 * 只在注册时给而不在 refreshModels 里给，会被冲掉。
 */
export function toPiImageModels(
  list: MioraImageModel[],
  deps: { serverUrl: string; providerId: string }
) {
  return list.map((m) => ({
    type: 'image' as const,
    id: m.model_id,
    name: m.label || m.model_id,
    api: MIORA_IMAGE_API,
    provider: deps.providerId,
    baseUrl: `${deps.serverUrl}${MIORA_PREFIX}`,
    input: ['text'] as ('text' | 'image')[],
    output: ['image'] as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }))
}

/** capability key：生图（与 /model:image-gen 用的是同一个） */
export const IMAGE_CAPABILITY = 'image.generate'
/** capability key：生视频（与 /model:video-gen 用的是同一个） */
export const VIDEO_CAPABILITY = 'video.generate'
/** miora 的 API 前缀（相对 server url） */
export const MIORA_PREFIX = '/miora/v1'
/** 轮询：最小/最大间隔与总超时（跟随客户端常量） */
const POLL_MIN_MS = 500
const POLL_MAX_MS = 10_000
const POLL_DEFAULT_MS = 2_000
const WAIT_TIMEOUT_MS = 600_000

/** capabilities 里的一个模型（生图 / 生视频共用：两者都只有 model_id 与 label） */
export interface MioraMediaModel {
  model_id: string
  label?: string
  description?: string
  default?: boolean
}

/** capabilities 里的一个生图模型 */
export type MioraImageModel = MioraMediaModel

/** capabilities 里的一个生视频模型（字段与生图同形，语义不同） */
export type MioraVideoModel = MioraMediaModel

/** /capabilities 响应 */
interface CapabilitiesResponse {
  code?: number
  msg?: string
  data?: {
    capabilities?: Array<{
      key?: string
      models?: MioraImageModel[]
    }>
  }
}

/** /tasks 响应里的任务 */
export interface MioraTask {
  task_id?: string
  status?: string
  stage?: string
  progress?: number
  next_poll_after_ms?: number
  model?: string
  artifacts?: Array<{
    kind?: string
    url?: string
    mime_type?: string
    expired?: boolean
    expires_at?: number
  }>
  billing?: { actual_credit?: number; estimated_credit?: string }
  error?: { message?: string; code?: string }
}

/** miora 服务的请求头（Bearer 同 oauth access token；UA 用当前 CLI 版本） */
function mioraHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }
}

/** 发一个 miora 请求并解出 data；非 2xx 或 code≠0 一律抛错（调用方转成 error 结果） */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export async function mioraCall<T>(
  accessToken: string,
  server: ServerInfo,
  path: string,
  init: { method: string; body?: unknown },
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>,
  fetchFn: FetchLike = fetch as unknown as FetchLike
): Promise<T> {
  const res = await fetchFn(`${server.url}${MIORA_PREFIX}${path}`, {
    method: init.method,
    headers: { ...mioraHeaders(accessToken), ...extraHeaders },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal
  })
  const text = await res.text()
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`miora ${path} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`)
  }
  if (!res.ok || (body?.code !== undefined && body.code !== 0)) {
    throw new Error(body?.msg || body?.error_msg || `miora ${path} 失败（HTTP ${res.status}）`)
  }
  return (body?.data ?? body) as T
}

/** 按 capability key 取模型清单（当前账号可用）；缺该组或空 → [] */
export async function fetchMediaModels(
  accessToken: string,
  server: ServerInfo,
  capability: string,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<MioraMediaModel[]> {
  const data = await mioraCall<CapabilitiesResponse['data']>(
    accessToken,
    server,
    '/capabilities',
    { method: 'GET' },
    signal,
    undefined,
    fetchFn
  )
  const group = (data?.capabilities ?? []).find((c) => c.key === capability)
  return (group?.models ?? []).filter(
    (m) => typeof m.model_id === 'string' && m.model_id.length > 0
  )
}

/** 取 image.generate 的模型清单（当前账号可用） */
export function fetchImageModels(
  accessToken: string,
  server: ServerInfo,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<MioraImageModel[]> {
  return fetchMediaModels(accessToken, server, IMAGE_CAPABILITY, signal, fetchFn)
}

/** 取 video.generate 的模型清单（当前账号可用） */
export function fetchVideoModels(
  accessToken: string,
  server: ServerInfo,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<MioraVideoModel[]> {
  return fetchMediaModels(accessToken, server, VIDEO_CAPABILITY, signal, fetchFn)
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const t = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(new Error('aborted'))
      },
      { once: true }
    )
  })

export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

/** 轮询任务直到终态（succeeded / failed / cancelled）或超时 */
async function waitForTask(
  accessToken: string,
  server: ServerInfo,
  task: MioraTask,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<MioraTask> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  let cur = task
  while (!TERMINAL.has(cur.status ?? '')) {
    if (Date.now() > deadline) throw new Error('生图任务超时（600s）')
    const delay = Math.min(
      POLL_MAX_MS,
      Math.max(POLL_MIN_MS, cur.next_poll_after_ms ?? POLL_DEFAULT_MS)
    )
    await sleep(delay, signal)
    const ids = [cur.task_id].filter(Boolean) as string[]
    const got = await mioraCall<MioraTask[] | MioraTask>(
      accessToken,
      server,
      '/tasks/batch-get',
      { method: 'POST', body: { task_ids: ids } },
      signal,
      undefined,
      fetchFn
    )
    const list = Array.isArray(got) ? got : ((got as any)?.tasks ?? [got])
    const next = list.find((t: MioraTask) => t?.task_id === cur.task_id) ?? list[0]
    if (!next) throw new Error('生图任务查询返回空')
    cur = next
  }
  return cur
}

/** 把上游 `ImagesOptions`（只有 aspectRatio/size）转成 miora 的 params */
/**
 * 构造 /tasks 的 params。若 input 里有 image 块（img2img / 参考图），先上传它们拿到
 * file_key，再放进 references。
 */
async function buildImageParams(
  context: ImagesContext,
  options: ImagesOptions | undefined,
  deps: { accessToken: string; server: ServerInfo },
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<Record<string, unknown>> {
  const prompt = context.input
    .filter((b): b is TextContent => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()
  const params: Record<string, unknown> = { prompt }
  const opt = options as Record<string, unknown> | undefined
  if (typeof opt?.aspectRatio === 'string' && opt.aspectRatio) params.aspect_ratio = opt.aspectRatio
  if (typeof opt?.size === 'string' && opt.size) params.resolution = opt.size
  // n：上游 params_schema 里是 integer，minimum 1。只在给了合法正整数时传，
  // 不限就不传（让上游用默认）。
  if (typeof opt?.n === 'number' && Number.isInteger(opt.n) && opt.n >= 1) params.n = opt.n
  // 参考图（ImageContent 块）→ 上传拿 file_key → 放进 references
  //
  // 也支持在 image 块上直接带 artifact（尚未上传的引用）：
  //   { type: 'image', data: '', mimeType: '', artifact: { task_id, index } }
  // codemode 的 checkImagesContext 只校验必需字段（data / mimeType 为字符串），
  // 额外字段会原样透传到这里；优先用 artifact（免重传）。
  const images = context.input.filter((b): b is ImageContent => b.type === 'image')
  if (images.length > 0) {
    const refs = await Promise.all(
      images.map(async (img) => {
        const artifact = (img as { artifact?: { task_id?: string; index?: number } }).artifact
        if (
          artifact &&
          typeof artifact.task_id === 'string' &&
          typeof artifact.index === 'number'
        ) {
          return { artifact: { task_id: artifact.task_id, index: artifact.index } }
        }
        return { file_key: await uploadReference(deps, img, signal, fetchFn) }
      })
    )
    params.references = refs
  }
  return params
}

/** img2img / 参考图：先上传得到 file_key，再作为 references 提交。 */
export interface UploadResponse {
  media_id?: string
  file_key?: string
  reused?: boolean
  upload?: { url?: string; method?: string; headers?: Record<string, string> }
  expires_at?: number
}

/**
 * 上传一张参考图，返回 file_key。
 *
 * 两步：POST /uploads（带 mime_type / bytes / sha256）→ 得到 upload.url 与 headers，
 * 若不 reused 则 PUT 二进制到该 URL（与客户端 miora-media upload 一致）。
 */
export async function uploadReference(
  deps: { accessToken: string; server: ServerInfo },
  image: { data: string; mimeType: string },
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<string> {
  const { accessToken, server } = deps
  const buf = Buffer.from(image.data, 'base64')
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const up = await mioraCall<UploadResponse>(
    accessToken,
    server,
    '/uploads',
    { method: 'POST', body: { mime_type: image.mimeType, bytes: buf.length, sha256 } },
    signal,
    undefined,
    fetchFn
  )
  if (!up?.file_key) throw new Error('上传未返回 file_key')
  if (up.reused) return up.file_key
  if (!up.upload?.url) throw new Error('上传未返回 upload url')
  const res = await (fetchFn ?? (fetch as unknown as FetchLike))(up.upload.url, {
    method: up.upload.method || 'PUT',
    headers: up.upload.headers ?? {},
    body: buf,
    signal
  })
  if (!res.ok) throw new Error(`上传参考图失败（HTTP ${res.status}）`)
  return up.file_key
}

/** 把任务产物抓成 pi 的 ImageContent（base64）；非图片或已过期则跳过 */
async function artifactsToBlocks(
  task: MioraTask,
  signal?: AbortSignal,
  fetchFn: FetchLike = fetch as unknown as FetchLike
): Promise<ImageContent[]> {
  const blocks: ImageContent[] = []
  for (const a of task.artifacts ?? []) {
    if (a.kind !== 'image' || !a.url || a.expired) continue
    const res = await fetchFn(a.url, { signal })
    if (!res.ok) throw new Error(`下载生成结果失败（HTTP ${res.status}）`)
    const buf = Buffer.from(await res.arrayBuffer())
    blocks.push({
      type: 'image',
      data: buf.toString('base64'),
      mimeType: a.mime_type || res.headers.get('content-type')?.split(';')[0] || 'image/png'
    })
  }
  return blocks
}

/**
 * 调一次生图，返回 pi 的 AssistantImages。
 * 与 pi 的约定一致：不抛错，失败写进 stopReason/errorMessage。
 */
export async function generateImagesWith(
  deps: { accessToken: string; server: ServerInfo; modelId: string },
  context: ImagesContext,
  options?: ImagesOptions,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<AssistantImages> {
  const { accessToken, server, modelId } = deps
  const base: AssistantImages = {
    api: 'miora-media',
    provider: 'codebuddy',
    model: modelId,
    output: [],
    stopReason: 'error',
    timestamp: Date.now()
  }
  try {
    const params = await buildImageParams(
      context,
      options,
      { accessToken, server },
      signal,
      fetchFn
    )
    if (!params.prompt) return { ...base, stopReason: 'error', errorMessage: '缺少 prompt' }
    const idempotencyKey = `${modelId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const submitted = await mioraCall<MioraTask>(
      accessToken,
      server,
      '/tasks',
      {
        method: 'POST',
        body: { capability: IMAGE_CAPABILITY, model: modelId, params }
      },
      signal,
      { 'Idempotency-Key': idempotencyKey.slice(0, 64) },
      fetchFn
    )
    const finished = await waitForTask(accessToken, server, submitted, signal, fetchFn)
    if (finished.status !== 'succeeded') {
      return {
        ...base,
        stopReason: signal?.aborted ? 'aborted' : 'error',
        errorMessage: finished.error?.message || `生图任务 ${finished.status}`
      }
    }
    const output = await artifactsToBlocks(finished, signal, fetchFn)
    // task_id 记为 responseId：调用方可把它当作下次的 artifact 引用（见 buildImageParams）
    return { ...base, output, stopReason: 'stop', responseId: finished.task_id }
  } catch (e) {
    const aborted = signal?.aborted === true || (e instanceof Error && e.message === 'aborted')
    return {
      ...base,
      stopReason: aborted ? 'aborted' : 'error',
      errorMessage: e instanceof Error ? e.message : String(e)
    }
  }
}
