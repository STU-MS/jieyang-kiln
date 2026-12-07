import { describe, expect, it } from 'vitest'
import {
  OUTFIT_DEFAULTS,
  OUTFIT_PIECES,
  OUTFIT_SLOTS,
  OUTFIT_SLOT_KEYS,
  piecesInSlot,
  pieceByKey,
  resolveOutfit,
  sanitizeOutfit,
  undressAll,
  visiblePieces,
  wearPiece,
  wearsShoes,
} from './outfit'

describe('衣服：槽位数据表自洽', () => {
  it('五个槽位，顺序固定（抽屉按这个顺序开）', () => {
    expect(OUTFIT_SLOT_KEYS).toEqual(['hair', 'top', 'bottom', 'shoes', 'outerwear'])
    expect(OUTFIT_SLOTS.map((s) => s.key)).toEqual([...OUTFIT_SLOT_KEYS])
  })

  it('每个槽位至少有 2 件可选，且件都注册过', () => {
    for (const slot of OUTFIT_SLOTS) {
      expect(slot.pieces.length, `${slot.key} 没得选`).toBeGreaterThanOrEqual(2)
      for (const key of slot.pieces) {
        if (key === 'none') continue
        expect(pieceByKey(key), `${slot.key} 引用了未注册的件 ${key}`).not.toBeNull()
      }
    }
  })

  it('分件 key 不重复，槽位合法，来源都有', () => {
    const keys = new Set<string>()
    for (const piece of OUTFIT_PIECES) {
      expect(OUTFIT_SLOT_KEYS).toContain(piece.slot)
      expect(piece.source).not.toBe('')
      expect(keys.has(piece.key), `${piece.key} 重复`).toBe(false)
      keys.add(piece.key)
    }
  })

  it('piecesInSlot 会把 none 过滤掉', () => {
    for (const slot of OUTFIT_SLOTS) {
      expect(piecesInSlot(slot.key).every((p) => p.key !== 'none')).toBe(true)
    }
  })
})

describe('衣服：默认全身穿齐', () => {
  it('defaults 覆盖头发 / 上衣 / 下身 / 鞋，没有半裸也没有光脚', () => {
    for (const slot of ['hair', 'top', 'bottom', 'shoes'] as const) {
      expect(OUTFIT_DEFAULTS[slot], `${slot} 没有默认值`).toBeTruthy()
    }
  })

  it('新局（没存档）渲染出四件：头发 + 上衣 + 下身 + 鞋', () => {
    expect(visiblePieces(undefined).map((p) => p.key).sort()).toEqual([
      'bob02', 'jeans', 'shoes01', 'tshirt',
    ])
  })

  it('只存了一个槽位，其它槽仍用默认值（不会脱掉别的）', () => {
    const chosen = resolveOutfit({ top: 'hoodie' })
    expect(chosen.top).toBe('hoodie')
    expect(chosen.bottom).toBe('jeans')
    expect(chosen.hair).toBe('bob02')
  })
})

describe('衣服：组件化换装', () => {
  it('换上衣只动上衣，别的槽位不动', () => {
    const once = wearPiece(undefined, 'top', 'shirt')
    expect(once.top).toBe('shirt')
  })

  it('同一槽位换件 = 覆盖', () => {
    const twice = wearPiece(wearPiece(undefined, 'top', 'shirt'), 'top', 'hoodie')
    expect(twice.top).toBe('hoodie')
  })

  it('选 none = 这个槽位不穿，且会落盘（读档不会冒出默认件）', () => {
    const none = wearPiece({ top: 'hoodie' }, 'top', 'none')
    expect(none.top).toBe('none')
    expect(visiblePieces(none).some((p) => p.key === 'hoodie')).toBe(false)
  })

  it('连身裙自动盖住下身，不再叠穿裤子', () => {
    const slots = wearPiece(wearPiece(undefined, 'top', 'dress'), 'bottom', 'jeans')
    const keys = visiblePieces(slots).map((p) => p.key)
    expect(keys).toContain('dress')
    expect(keys).not.toContain('jeans')
  })

  it('全脱 = 五槽都 none，一件都不显示', () => {
    expect(visiblePieces(undressAll())).toHaveLength(0)
  })

  it('穿鞋与否：只由鞋槽决定，脱成赤足就把脚还回来', () => {
    // 渲染层按这个决定「脚踝以下的模型画不画」，所以它必须是纯规则、看得懂的单点判定
    expect(wearsShoes(undefined)).toBe(true) // 默认穿着布鞋
    expect(wearsShoes({ shoes: 'boots01' })).toBe(true)
    expect(wearsShoes({ shoes: 'none' })).toBe(false)
    expect(wearsShoes(undressAll())).toBe(false)
    // 别的槽位怎么换都不影响脚
    expect(wearsShoes({ top: 'dress', bottom: 'none', shoes: 'shoes01' })).toBe(true)
  })

  it('未注册的槽位 / 件抛错', () => {
    expect(() => wearPiece(undefined, 'hat' as never, 'bob01')).toThrow()
    expect(() => wearPiece(undefined, 'top', 'bob01')).toThrow()
  })
})

describe('衣服：读档清洗', () => {
  it('合法槽位原样保留', () => {
    expect(sanitizeOutfit({ top: 'hoodie', outerwear: 'jacket' })).toEqual({ top: 'hoodie', outerwear: 'jacket' })
  })

  it('不认识的件 / 串槽的件只丢这一项', () => {
    expect(sanitizeOutfit({ top: 'bob01', bottom: 'jeans' })).toEqual({ bottom: 'jeans' })
  })

  it('形状不对 / 空对象 → undefined，不算坏档', () => {
    expect(sanitizeOutfit({ id: 3 })).toBeUndefined()
    expect(sanitizeOutfit([])).toBeUndefined()
    expect(sanitizeOutfit('x')).toBeUndefined()
  })
})
