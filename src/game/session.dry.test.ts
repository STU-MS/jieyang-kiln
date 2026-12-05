import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * ⑤ 阴干：状态层的单向门 + 「过场中不落盘」。
 * localStorage 用内存替身（testing.md：替身只出现在外部边界）。
 */

function installStorage(opts: { failWrite?: boolean } = {}) {
  const map = new Map<string, string>()
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (opts.failWrite) throw new Error('QuotaExceededError')
      map.set(k, v)
    },
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size
    },
  }
  vi.stubGlobal('localStorage', storage)
  return map
}

async function freshModule() {
  vi.resetModules()
  return import('./session')
}

describe('会话：⑤ 阴干', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it('标记阴干只改内存、不落盘；flush 后落盘，重载仍是干坯', async () => {
    const map = installStorage()
    const a = await freshModule()
    a.store.confirm()
    const before = map.get('jieyang.taosu.save')
    expect(before).toBeTruthy()

    a.store.markDried()
    expect(a.store.get().session.s5_dried).toBe(true)
    // 过场中不落盘：存档内容一个字节都没动
    expect(map.get('jieyang.taosu.save')).toBe(before)

    expect(a.store.flush()).toBe(true)
    expect(map.get('jieyang.taosu.save')).toContain('"s5_dried":true')

    const b = await freshModule()
    expect(b.store.get().session.s5_dried).toBe(true)
  })

  it('重复标记幂等：数据与对象都不变', async () => {
    installStorage()
    const { store } = await freshModule()
    store.markDried()
    const first = store.get().session
    store.markDried()
    expect(store.get().session).toBe(first)
  })

  it('写档失败（隐私模式 / 配额满）：内存态照常推进，canSave=false，不抛错', async () => {
    installStorage({ failWrite: true })
    const { store } = await freshModule()
    expect(() => {
      store.confirm()
      store.markDried()
    }).not.toThrow()
    expect(store.get().session.s5_dried).toBe(true)
    expect(store.get().canSave).toBe(false)
    expect(store.flush()).toBe(false)
  })
})
