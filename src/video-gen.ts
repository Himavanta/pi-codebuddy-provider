// 生视频：miora-media 服务（codebuddy 的 VideoGen 后端）
//
// 与生图同一套异步任务协议：POST /miora/v1/tasks（capability=video.generate）→
// 轮询 /tasks/batch-get → succeeded 后从 artifacts 下载视频。实测最小任务
// （minimax-video-h3-lite，4s 480P）约 45s 完成，扣 23.22 credit。
//
// pi 1.10.0 没有 video 模型类型（只有 chat/image/classifier），所以视频生成
// 以**扩展工具**（registerTool）暴露给模型，不依赖任何第三方插件（如
// pi-video-gen），产物保存到本地文件并把路径返回给模型。
//
// params 支持（来自 /capabilities 的 params_schema）：
//   type: "text" | "frames" | "reference"
//   prompt / seconds / resolution / aspect_ratio / audio / watermark
//   first_frame / last_frame / reference_images / reference_videos / reference_audios
// 三种模式都已实现：text（文生视频）、frames（首尾帧，输入是图片）、
// reference（参考图 / 视频 / 音频）。帧与参考素材接受文件路径或 data URL，
// 经 /uploads 上传后以 file_key 提交。
import { readFile } from 'node:fs/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'

import type { ServerInfo } from './config.ts'
import {
  mioraCall,
  sleep,
  TERMINAL,
  uploadReference,
  type FetchLike,
  type MioraTask
} from './image-gen.ts'

export interface VideoGenParams {
  prompt: string
  model?: string
  seconds?: number
  resolution?: string
  aspectRatio?: string
  /** 首帧（frames 模式）：图片文件路径或 data URL */
  firstFrame?: string
  /** 尾帧（frames 模式）：图片文件路径或 data URL；需与首帧同用 */
  lastFrame?: string
  /** 参考图（reference 模式）：文件路径或 data URL 数组 */
  referenceImages?: string[]
  /** 参考视频：文件路径或 data URL 数组 */
  referenceVideos?: string[]
  /** 参考音频：文件路径或 data URL 数组 */
  referenceAudios?: string[]
  /** 产物保存目录；缺省用当前工作目录下的 generated-videos/ */
  outputDir?: string
}

/** 参考素材的解析结果 */
interface MediaInput {
  data: string
  mimeType: string
}

export interface VideoGenResult {
  /** 本地文件路径 */
  path: string
  taskId: string
  model: string
  credit?: number
}

const VIDEO_POLL_MAX_MS = 10_000
const VIDEO_POLL_MIN_MS = 500
const VIDEO_POLL_DEFAULT_MS = 2_000

/** 等待视频任务到终态（与客户端同款策略：500ms~10s 退避、上限 20 分钟） */
async function waitForVideoTask(
  accessToken: string,
  server: ServerInfo,
  task: MioraTask,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<MioraTask> {
  const deadline = Date.now() + 20 * 60 * 1000
  let cur = task
  while (!TERMINAL.has(cur.status ?? '')) {
    if (Date.now() > deadline) throw new Error('视频任务超时（20 分钟）')
    const delay = Math.min(
      VIDEO_POLL_MAX_MS,
      Math.max(VIDEO_POLL_MIN_MS, cur.next_poll_after_ms ?? VIDEO_POLL_DEFAULT_MS)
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
    if (!next) throw new Error('视频任务查询返回空')
    cur = next
  }
  return cur
}

/** 下载产物视频到 outputDir，返回本地文件路径 */
async function saveVideo(
  task: MioraTask,
  outputDir: string,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<string> {
  const art = (task.artifacts ?? []).find((a) => a.kind === 'video' && a.url && !a.expired)
  if (!art) throw new Error('视频任务成功但没有视频产物')
  const res = await (fetchFn ?? (fetch as unknown as FetchLike))(art.url!, { signal })
  if (!res.ok) throw new Error(`下载视频失败（HTTP ${res.status}）`)
  const buf = Buffer.from(await res.arrayBuffer())
  await mkdir(outputDir, { recursive: true })
  const ext = art.mime_type?.includes('quicktime') ? 'mov' : 'mp4'
  const name = `${task.task_id ?? 'video'}.${ext}`
  const path = join(outputDir, name)
  await writeFile(path, buf)
  return path
}

/**
 * 生成一段视频（text 模式），返回本地文件路径。
 * 与 pi 工具约定一致：不抛错，失败写进 errorMessage。
 */
export async function generateVideoWith(
  deps: { accessToken: string; server: ServerInfo },
  params: VideoGenParams,
  signal?: AbortSignal,
  fetchFn?: FetchLike,
  onProgress?: (task: MioraTask) => void
): Promise<{ ok: true; result: VideoGenResult } | { ok: false; error: string }> {
  const { accessToken, server } = deps
  try {
    const taskParams = await buildVideoTaskParams(params, { accessToken, server }, signal, fetchFn)
    const submitted = await submitVideoTask(
      { accessToken, server, model: params.model },
      taskParams,
      signal,
      fetchFn
    )
    const finished = await waitForVideoTask(accessToken, server, submitted, signal, fetchFn)
    onProgress?.(finished)
    if (finished.status !== 'succeeded') {
      return {
        ok: false,
        error: finished.error?.message || `视频任务 ${finished.status}`
      }
    }
    const path = await saveVideo(finished, params.outputDir ?? 'generated-videos', signal, fetchFn)
    return { ok: true, result: videoResultOf(finished, params.model, path) }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 由终态 task 组装结果（credit 只在数字时带） */
function videoResultOf(task: MioraTask, fallbackModel: string | undefined, path: string) {
  const credit = task.billing?.actual_credit
  return {
    path,
    taskId: task.task_id ?? '',
    model: String(task.model ?? fallbackModel ?? ''),
    ...(typeof credit === 'number' && Number.isFinite(credit) ? { credit } : {})
  }
}

/** 扩展名 → mime（客户端同款映射 + 图片格式） */
function mimeOf(path: string): string {
  const ext = extname(path).toLowerCase()
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.bmp': 'image/bmp',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.tiff': 'image/tiff',
    '.tif': 'image/tiff',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav'
  }
  return map[ext] ?? 'application/octet-stream'
}

/** 把「文件路径或 data URL」解析成 { data(base64), mimeType } */
async function resolveMediaInput(input: string): Promise<MediaInput> {
  const m = /^data:([^;]+);base64,(.+)$/.exec(input)
  if (m) return { data: m[2], mimeType: m[1] }
  const buf = await readFile(input)
  return { data: buf.toString('base64'), mimeType: mimeOf(input) }
}

/** 解析并上传一组素材，返回 file_key 数组（跳过空项） */
async function uploadMediaList(
  deps: { accessToken: string; server: ServerInfo },
  inputs: string[] | undefined,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<Array<{ file_key: string }>> {
  if (!inputs?.length) return []
  return Promise.all(
    inputs.map(async (input) => {
      const media = await resolveMediaInput(input)
      const file_key = await uploadReference(deps, media, signal, fetchFn)
      return { file_key }
    })
  )
}

/** 组装视频任务 params：type 按客户端同款优先级推断（frames > reference > text） */
async function buildVideoTaskParams(
  params: VideoGenParams,
  deps: { accessToken: string; server: ServerInfo },
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<Record<string, unknown>> {
  const hasFrames = Boolean(params.firstFrame || params.lastFrame)
  const hasRefs = Boolean(
    params.referenceImages?.length ||
    params.referenceVideos?.length ||
    params.referenceAudios?.length
  )
  const body: Record<string, unknown> = {
    type: hasFrames ? 'frames' : hasRefs ? 'reference' : 'text',
    prompt: params.prompt
  }
  if (typeof params.seconds === 'number' && params.seconds >= 1) body.seconds = params.seconds
  if (typeof params.resolution === 'string' && params.resolution)
    body.resolution = params.resolution
  if (typeof params.aspectRatio === 'string' && params.aspectRatio) {
    body.aspect_ratio = params.aspectRatio
  }
  await addFrames(body, params, deps, signal, fetchFn)
  await addReferences(body, params, deps, signal, fetchFn)
  return body
}

/** 上传首 / 尾帧并以 file_key 写入 first_frame / last_frame */
async function addFrames(
  body: Record<string, unknown>,
  params: VideoGenParams,
  deps: { accessToken: string; server: ServerInfo },
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<void> {
  for (const key of ['firstFrame', 'lastFrame'] as const) {
    const input = params[key]
    if (!input) continue
    const media = await resolveMediaInput(input)
    const file_key = await uploadReference(deps, media, signal, fetchFn)
    body[key === 'firstFrame' ? 'first_frame' : 'last_frame'] = { file_key }
  }
}

/** 上传参考图 / 视频 / 音频并写入 reference_*（空数组不写） */
async function addReferences(
  body: Record<string, unknown>,
  params: VideoGenParams,
  deps: { accessToken: string; server: ServerInfo },
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<void> {
  const groups: Array<[keyof VideoGenParams, string]> = [
    ['referenceImages', 'reference_images'],
    ['referenceVideos', 'reference_videos'],
    ['referenceAudios', 'reference_audios']
  ]
  for (const [src, dst] of groups) {
    const list = await uploadMediaList(deps, params[src] as string[] | undefined, signal, fetchFn)
    if (list.length > 0) body[dst] = list
  }
}

/** 提交视频任务，返回初态 task */
async function submitVideoTask(
  deps: { accessToken: string; server: ServerInfo; model?: string },
  taskParams: Record<string, unknown>,
  signal?: AbortSignal,
  fetchFn?: FetchLike
): Promise<MioraTask> {
  const idempotencyKey = `vid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  return mioraCall<MioraTask>(
    deps.accessToken,
    deps.server,
    '/tasks',
    {
      method: 'POST',
      body: { capability: 'video.generate', model: deps.model, params: taskParams }
    },
    signal,
    { 'Idempotency-Key': idempotencyKey.slice(0, 64) },
    fetchFn
  )
}
