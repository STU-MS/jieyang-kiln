import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * ④ 衣服的会话行为：点一件就落盘、各槽位各自覆盖、'none' 会持久化、全脱 / 恢复默认。
 * localStorage 用内存替身（外部边界才用替身，docs/testing.md）。
 */

function installStorage() {
  const map = new Map<string, string>()
  let writes = 0
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      writes++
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
  return {
    map,
    writes: () => writes,
    saved: () => JSON.parse(map.get('jieyang.taosu.save') ?? '{}'),
  }
}

async function freshModule() {
  vi.resetModules()
  return import('./session')
}

describe('会话：衣服阶段', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it('点一件就落盘，按槽位记（不记旧式的单个 id）', async () => {
    const disk = installStorage()
    const { store } = await freshModule()
    store.setOutfitSlot('top', 'shirt')
    expect(store.get().session.s4_outfit).toEqual({ top: 'shirt' })
    expect(disk.saved().s4_outfit).toEqual({ top: 'shirt' })
  })

  it('换上衣只动上衣，别的槽位留着', async () => {
    const { store } = await freshModule()
    store.setOutfitSlot('top', 'shirt')
    store.setOutfitSlot('outerwear', 'jacket')
    store.setOutfitSlot('top', 'hoodie')
    expect(store.get().session.s4_outfit).toEqual({ top: 'hoodie', outerwear: 'jacket' })
  })

  it('选 none 会落盘：读档不会冒出默认件', async () => {
    const disk = installStorage()
    const { store } = await freshModule()
    store.setOutfitSlot('top', 'shirt')
    store.setOutfitSlot('top', 'none')
    expect(store.get().session.s4_outfit).toEqual({ top: 'none' })
    expect(disk.saved().s4_outfit).toEqual({ top: 'none' })
  })

  it('连点同一槽同一件不反复写盘', async () => {
    const disk = installStorage()
    const { store } = await freshModule()
    store.setOutfitSlot('top', 'hoodie')
    const before = disk.writes()
    store.setOutfitSlot('top', 'hoodie')
    store.setOutfitSlot('top', 'hoodie')
    expect(disk.writes()).toBe(before)
  })

  it('全脱：五槽都写 none，读档后仍是裸身', async () => {
    const disk = installStorage()
    const { store } = await freshModule()
    store.setOutfitSlot('top', 'hoodie')
    store.clearOutfit()
    expect(store.get().session.s4_outfit).toEqual({
      hair: 'none', top: 'none', bottom: 'none', shoes: 'none', outerwear: 'none',
    })
    expect(disk.saved().s4_outfit.top).toBe('none')
  })

  it('恢复默认：移除字段，读档时按 defaults 全身穿齐', async () => {
    const disk = installStorage()
    const { store } = await freshModule()
    store.setOutfitSlot('top', 'hoodie')
    store.resetOutfit()
    expect(store.get().session.s4_outfit).toBeUndefined()
    expect(disk.saved().s4_outfit).toBeUndefined()
  })

  it('未注册的槽位 / 件抛错，状态不动', async () => {
    installStorage()
    const { store } = await freshModule()
    expect(() => store.setOutfitSlot('hat' as never, 'bob01')).toThrow()
    expect(() => store.setOutfitSlot('top', 'bob01')).toThrow()
    expect(store.get().session.s4_outfit).toBeUndefined()
  })

  it('读档：各槽位选择原样恢复', async () => {
    const disk = installStorage()
    const first = await freshModule()
    first.store.setOutfitSlot('hair', 'ponytail01')
    first.store.setOutfitSlot('bottom', 'skirt')
    vi.resetModules()
    const second = await freshModule()
    expect(second.store.get().session.s4_outfit).toEqual({ hair: 'ponytail01', bottom: 'skirt' })
    expect(disk.saved().s4_outfit).toEqual({ hair: 'ponytail01', bottom: 'skirt' })
  })
})
