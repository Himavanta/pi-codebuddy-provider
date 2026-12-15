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
// 本模块先实现 text 模式；frames / reference 模式需先经 /uploads 上传，暂未做。
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { ServerInfo } from './config.ts'
import { mioraCall, sleep, TERMINAL, type FetchLike, type MioraTask } from './image-gen.ts'

export interface VideoGenParams {
  prompt: string
  model?: string
  seconds?: number
  resolution?: string
  aspectRatio?: string
  /** 产物保存目录；缺省用当前工作目录下的 generated-videos/ */
  outputDir?: string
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
    const taskParams = buildVideoTaskParams(params)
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

/** 组装 text 模式的视频任务 params（/capabilities 的 params_schema） */
function buildVideoTaskParams(params: VideoGenParams): Record<string, unknown> {
  const body: Record<string, unknown> = { type: 'text', prompt: params.prompt }
  if (typeof params.seconds === 'number' && params.seconds >= 1) body.seconds = params.seconds
  if (typeof params.resolution === 'string' && params.resolution)
    body.resolution = params.resolution
  if (typeof params.aspectRatio === 'string' && params.aspectRatio) {
    body.aspect_ratio = params.aspectRatio
  }
  return body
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
