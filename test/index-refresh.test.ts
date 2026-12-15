// 工厂注册与 refreshModels 的 image 模型（回归）
//
// 关键：pi 的 provider-composer 把 refreshModels 的返回值当作**完整** models 列表
// （currentExtension 用 refreshedExtensionModels 替换 extension.models）。
// 若 refreshModels 只返回 chat，注册时给的 image 模型会被冲掉 —— 表现为
// getModelsOfType('image') 恒为空（用户实测到过）。
//
// 这里用假 ExtensionAPI + 打桩 fetch（不联网）跑真实工厂，验证 refreshModels
// 的返回值里 chat 与 image 两类都在。

import { describe, it, expect, vi, afterEach } from 'vite-plus/test'

/** 假 ExtensionAPI：记录 registerProvider 配置与事件回调 */
function fakePi() {
  const registrations: any[] = []
  const listeners = new Map<string, Array<(...a: any[]) => any>>()
  const api: any = {
    on: (ev: string, fn: any) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn])
    },
    registerProvider: (_id: string, cfg: any) => registrations.push(cfg),
    getActiveTools: () => [],
    getAllTools: () => [],
    registerTool: () => {},
    registerCommand: () => {},
    getSettings: () => ({})
  }
  return { api, registrations, listeners }
}

/** 打桩 fetch：/v3/config 给 chat，/miora/v1/capabilities 给 image */
function stubFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
    const url = String(input)
    if (url.includes('/miora/v1/capabilities')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            capabilities: [
              { key: 'image.generate', models: [{ model_id: 'hy-image-3.5', label: 'Hy 3.5' }] }
            ]
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })
  })
}

afterEach(() => vi.restoreAllMocks())

describe('工厂 · refreshModels 必须带上 image 模型', () => {
  it('返回 chat + image 两类（回归）', async () => {
    const spy = stubFetch()
    const { api, registrations, listeners } = fakePi()
    const mod = await import('../src/index.ts')
    await mod.default(api)

    // 触发 session_start，让后台的生图发现跑起来
    for (const fn of listeners.get('session_start') ?? []) await fn({}, { hasUI: false })
    await new Promise((r) => setTimeout(r, 50))

    const latest = registrations[registrations.length - 1]
    expect(typeof latest?.refreshModels).toBe('function')

    const out = await latest.refreshModels({
      credential: undefined,
      allowNetwork: false,
      signal: new AbortController().signal
    })
    const types = out.map((m: any) => m.type ?? 'chat')
    expect(types).toContain('chat')
    expect(types).toContain('image')
    // 确认 image 模型进来自 miora 那份 stub（而非空数组）
    expect(out.some((m: any) => m.id === 'hy-image-3.5')).toBe(true)
    expect(spy).toHaveBeenCalled()
  }, 60_000)
})
