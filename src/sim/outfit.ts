import data from '../data/outfit.json'
import type { AssetId } from '../assets/manifest'

/**
 * 衣服规则（设计文档 §2.4，issue #29）：按槽位组件化换装，像芭比娃娃一样逐项挑。
 *
 * 上游资产是分件的（hair / top / bottom / shoes / outerwear），单穿一件身上总有一半
 * 是裸的。所以这里把「穿了什么」拆成五个槽位，每槽各自选一件；数据表还给出 defaults，
 * 没穿过的玩家一进衣服阶段就是从头到脚穿齐的泥胎，不会出现半裸。
 *
 * 颜色不归这里管：所有资产裁掉了自带贴图，运行时统一挂 createClayMaterial()。
 * 上釉阶段（#31）才给整尊上色，靠的还是资产里保留的 TEXCOORD_0。
 */
export type OutfitSlotKey = 'hair' | 'top' | 'bottom' | 'shoes' | 'outerwear'
export const OUTFIT_SLOT_KEYS: readonly OutfitSlotKey[] = ['hair', 'top', 'bottom', 'shoes', 'outerwear']

export interface OutfitPiece {
  readonly key: string
  readonly slot: OutfitSlotKey
  readonly asset: AssetId
  readonly source: string
}

export interface OutfitSlotDef {
  readonly key: OutfitSlotKey
  /** 该槽位可选的件；'none' = 这个槽位不穿（保留给外套与发型） */
  readonly pieces: readonly string[]
}

/** 存档里记的就是这五个槽位；缺失的键 = 用 defaults。 */
export type OutfitSlots = Partial<Record<OutfitSlotKey, string>>

export const OUTFIT_SLOTS: readonly OutfitSlotDef[] = data.slots as readonly OutfitSlotDef[]
export const OUTFIT_PIECES: readonly OutfitPiece[] = data.pieces as readonly OutfitPiece[]
export const OUTFIT_DEFAULTS: OutfitSlots = data.defaults as OutfitSlots

const PIECE_BY_KEY = new Map<string, OutfitPiece>(OUTFIT_PIECES.map((p) => [p.key, p]))
const SLOT_KEYS = new Set<string>(OUTFIT_SLOT_KEYS)

export function pieceByKey(key: string): OutfitPiece | null {
  return PIECE_BY_KEY.get(key) ?? null
}

export function piecesInSlot(slot: OutfitSlotKey): readonly OutfitPiece[] {
  const def = OUTFIT_SLOTS.find((s) => s.key === slot)
  if (!def) throw new Error(`未注册的槽位：${slot}`)
  return def.pieces.filter((key) => key !== 'none').map((key) => pieceByKeyOrThrow(key))
}

function pieceByKeyOrThrow(key: string): OutfitPiece {
  const piece = PIECE_BY_KEY.get(key)
  if (!piece) throw new Error(`未注册的衣服分件：${key}`)
  return piece
}

/** 槽位 + 存档选择 = 实际要穿的件。没存过的槽位用 defaults，所以默认就是全身穿好。 */
export function resolveOutfit(saved: OutfitSlots | undefined): OutfitSlots {
  const result: OutfitSlots = { ...OUTFIT_DEFAULTS }
  if (saved) {
    for (const key of OUTFIT_SLOT_KEYS) {
      const value = saved[key]
      if (value !== undefined) result[key] = value
    }
  }
  return result
}

/** 存档清洗：只收注册的槽位 + 注册的件（或 'none'）。全不穿 = 返回 undefined（不落盘）。 */
export function sanitizeOutfit(raw: unknown): OutfitSlots | undefined {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const src = raw as Record<string, unknown>
  const out: OutfitSlots = {}
  let any = false
  for (const slot of OUTFIT_SLOT_KEYS) {
    const value = src[slot]
    if (typeof value !== 'string') continue
    if (value !== 'none' && !PIECE_BY_KEY.has(value)) continue
    const piece = PIECE_BY_KEY.get(value)
    if (piece && piece.slot !== slot) continue
    out[slot] = value
    any = true
  }
  return any ? out : undefined
}

/** 选一件（'none' = 这个槽位不穿）。不改入参。 */
export function wearPiece(slots: OutfitSlots | undefined, slot: OutfitSlotKey, key: string): OutfitSlots {
  const def = OUTFIT_SLOTS.find((s) => s.key === slot)
  if (!def || !SLOT_KEYS.has(slot)) throw new Error(`未注册的槽位：${slot}`)
  // 'none' 是所有槽位共用的「不穿」，只有 outerwear 在数据表里显式列了它
  if (key !== 'none' && !def.pieces.includes(key)) throw new Error(`槽位 ${slot} 没有这件：${key}`)
  const next: OutfitSlots = { ...(slots ?? {}) }
  // 'none' 要落盘，不然读档回来 defaults 又把这件穿上
  next[slot] = key
  return next
}

/** 全脱：五槽都写 'none'，读档后仍是裸身。 */
export function undressAll(): OutfitSlots {
  return { hair: 'none', top: 'none', bottom: 'none', shoes: 'none', outerwear: 'none' }
}

/** 连身裙自己盖住下身：这时 bottom 不再显示，避免两层布叠在一起。 */
export function visiblePieces(slots: OutfitSlots | undefined): readonly OutfitPiece[] {
  const chosen = resolveOutfit(slots)
  const keys = new Set<string>()
  for (const slot of OUTFIT_SLOT_KEYS) {
    const key = chosen[slot]
    if (!key || key === 'none') continue
    if (slot === 'bottom' && chosen.top === 'dress') continue
    keys.add(key)
  }
  return OUTFIT_PIECES.filter((p) => keys.has(p.key))
}

/**
 * 脚上有没有鞋（#44）。
 *
 * 渲染层靠它决定「脚踝以下的模型还画不画」：穿着鞋时人物的脚整片不画，脚面由鞋承担，
 * 这样鞋自己的鞋头就是脚型，不会出现脚趾从鞋腔穿出来（v3.7 的老问题）。
 * 脱成赤足就画回来——泥胎赤足本来就是允许的状态，上釉前不违和。
 */
export function wearsShoes(slots: OutfitSlots | undefined): boolean {
  return visiblePieces(slots).some((piece) => piece.slot === 'shoes')
}
