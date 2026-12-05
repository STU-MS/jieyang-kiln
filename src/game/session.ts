import { useSyncExternalStore } from 'react'
import { newSession, type GameSession, type GlazeLayers, type Part } from './types'
import { defaultSplit } from '../sim/split'
import { clampShapeValue, defaultShapeState } from '../sim/shape'
import { setPose as setSessionPose, type PoseName } from '../sim/pose'
import { markDried as markSessionDried } from '../sim/dry'
import { undressAll, wearPiece, type OutfitSlotKey } from '../sim/outfit'
import { isEmpty } from '../sim/glaze'
import { loadSession, writeSession } from '../persist/storage'

interface Snap {
  session: GameSession
  /** 存档可写；false = 隐私模式 / 配额满，本局只在内存 */
  canSave: boolean
  /** 读档时丢了坏档（v1.x / 结构不对） */
  discarded: boolean
}

function freshId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
}

let snap: Snap | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const l of listeners) l()
}

/** 读一次存档决定起点；之后不再读（测试可 resetSession() 后再调）。 */
function boot(): Snap {
  if (snap) return snap
  const loaded = loadSession()
  snap = {
    session: loaded.session ?? newSession(freshId(), defaultSplit()),
    canSave: !loaded.memoryOnly,
    discarded: loaded.discarded,
  }
  return snap
}

function commit(next: GameSession): void {
  const s = boot()
  const ok = writeSession(next)
  snap = { ...s, session: next, canSave: ok }
  emit()
}

export const store = {
  get: (): Snap => boot(),
  subscribe(l: () => void): () => void {
    listeners.add(l)
    return () => {
      listeners.delete(l)
    }
  },
  /** 拖分隔块：只改内存里的 s1_split，不落盘（拖一下写一次太密；确认 / 隐藏时落盘） */
  preview(split: GameSession['s1_split']): void {
    snap = { ...boot(), session: { ...boot().session, s1_split: split } }
    emit()
  },
  /** 确认拆泥：标记 confirmed 并落盘（幂等：重复确认不改变数据） */
  confirm(): void {
    const s = boot()
    if (s.session.s1_confirmed) return
    commit({ ...s.session, s1_confirmed: true })
  },
  /** 重分：取消「已拆」标记，回到可拖状态，比例保持不变。落盘（幂等） */
  reopen(): void {
    const s = boot()
    if (!s.session.s1_confirmed) return
    commit({ ...s.session, s1_confirmed: false })
  },
  /**
   * 拖形态滑杆：只改内存、不落盘（拖一下写一次太密；退出部位 / 标记动画时落盘）。
   * 传进来的值越界或非数字时夹到 [0,1]，非数字退回中性。
   */
  setShape(part: Part, sliderId: string, value: number): void {
    const s = boot()
    const shape = s.session.s2_shape
    const next = {
      ...shape,
      [part]: { ...shape[part], [sliderId]: clampShapeValue(value) },
    }
    snap = { ...s, session: { ...s.session, s2_shape: next } }
    emit()
  },
  /** 从头再来：四个部位回到初始泥块、滑杆全部回中性，落盘（不可撤销的那一次点击，UI 负责确认） */
  resetShape(): void {
    const s = boot()
    commit({ ...s.session, s2_shape: defaultShapeState() })
  },
  /** 出生变形动画播完：标记该部位 animated 并落盘（幂等；会把当前内存里的滑杆值一并写下去） */
  markAnimated(part: Part): void {
    const s = boot()
    const shape = s.session.s2_shape
    if (shape.animated[part]) return
    commit({ ...s.session, s2_shape: { ...shape, animated: { ...shape.animated, [part]: true } } })
  },
  /** ③ 选姿势：点击即落盘（姿势是数据，1 秒补帧是表现）。重复选同一预设不改数据。 */
  setPose(name: PoseName): void {
    const s = boot()
    const next = setSessionPose(s.session, name)
    if (next === s.session) return
    commit(next)
  },
  /**
   * ④ 换衣服：点击即落盘。换穿别的件 = 覆盖（不叠穿），点「不穿」= 脱掉、字段移除。
   * 穿的还是当前这件 → 不动数据，避免每点一次写一次盘。
   */
  /** 换某个槽位的件（'none' = 这个槽位不穿）。连点同一件不反复写盘。 */
  setOutfitSlot(slot: OutfitSlotKey, key: string): void {
    const s = boot()
    const before = s.session.s4_outfit
    const picked = wearPiece(before, slot, key)
    const after = Object.keys(picked).length ? picked : undefined
    if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return
    commit({ ...s.session, s4_outfit: after })
  },
  /** 全脱：五槽都写 'none'，读档后仍是裸身。 */
  clearOutfit(): void {
    const s = boot()
    commit({ ...s.session, s4_outfit: undressAll() })
  },
  /** 恢复默认搭配：移除字段，读档时按 defaults 全身穿齐。 */
  resetOutfit(): void {
    const s = boot()
    if (!s.session.s4_outfit) return
    commit({ ...s.session, s4_outfit: undefined })
  },
  /**
   * ⑤ 阴干：只改内存，不立刻落盘——过场进行中不写 localStorage，
   * 终态由阶段结束或页面隐藏时 flush（设计文档 §2.5）。单向门，重复调用幂等。
   */
  markDried(): void {
    const s = boot()
    const next = markSessionDried(s.session)
    if (next === s.session) return
    snap = { ...s, session: next }
    emit()
  },
  /**
   * ⑥ 上釉：整组釉层落盘（身体一张图 + 每个衣服分件各一张）。
   * 一笔一次，不在 pointermove 里写；擦成空白的图直接从 map 里删掉，不占存档。
   */
  setGlaze(layers: GlazeLayers): void {
    const s = boot()
    const kept: GlazeLayers = {}
    for (const [key, layer] of Object.entries(layers)) {
      if (!isEmpty(layer)) kept[key] = layer
    }
    if (Object.keys(kept).length === 0) {
      if (s.session.s6_glaze === undefined) return
      const { s6_glaze: _drop, ...rest } = s.session
      commit(rest)
      return
    }
    commit({ ...s.session, s6_glaze: kept })
  },
  /** 把釉层清掉（全部擦除 / 重来时用），字段移除。 */
  clearGlaze(): void {
    const s = boot()
    if (s.session.s6_glaze === undefined) return
    const { s6_glaze: _drop, ...rest } = s.session
    commit(rest)
  },
  /** 落盘当前内存态（页面隐藏时调用） */
  flush(): boolean {
    const s = boot()
    const ok = writeSession(s.session)
    if (ok !== s.canSave) {
      snap = { ...s, canSave: ok }
      emit()
    }
    return ok
  },
}

export function useSession(): Snap {
  return useSyncExternalStore(store.subscribe, store.get)
}

/** 测试 / 重开用：清内存，下次 get 重新读档。 */
export function resetSession(): void {
  snap = null
}
