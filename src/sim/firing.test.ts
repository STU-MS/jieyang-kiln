import { describe, expect, it } from 'vitest'
import { FIRING_BEATS, FIRING_MS, firingLook } from './firing'

/** 一尊站着的整身：脚在世界 0.02 m，头顶 1.78 m（与合体后人物量级一致）。 */
const FIGURE = { foot: 0.02, head: 1.78 }

/** 取某个节拍的中间时刻：过场是节拍表驱动的，测试不写死秒数。 */
const between = (a: number, b: number) => (a + b) / 2

describe('烧制过场的节拍（设计文档 §2.7）', () => {
  it('开场那一刻还是生釉态：火没点、火线在脚底以下、没有开窑', () => {
    const look = firingLook(0, FIGURE)
    expect(look.front).toBeLessThan(FIGURE.foot)
    expect(look.firelight).toBe(0)
    expect(look.open).toBe(0)
    expect(look.ambient).toBeCloseTo(1, 5)
    expect(look.done).toBe(false)
  })

  it('点火段：火在亮，但还没烧到坯体（颜色不能提前变）', () => {
    const look = firingLook(between(FIRING_BEATS.dim, FIRING_BEATS.ignite), FIGURE)
    expect(look.firelight).toBeGreaterThan(0)
    expect(look.firelight).toBeLessThan(1)
    expect(look.front).toBeLessThanOrEqual(FIGURE.foot)
    expect(look.open).toBe(0)
  })

  it('爬升段中点：火线严格落在脚与头之间', () => {
    const look = firingLook(between(FIRING_BEATS.ignite, FIRING_BEATS.climb), FIGURE)
    expect(look.front).toBeGreaterThan(FIGURE.foot)
    expect(look.front).toBeLessThan(FIGURE.head)
    expect(look.firelight).toBeCloseTo(1, 5)
  })

  it('爬升段结束时整尊已经烧成：火线越过头顶', () => {
    const look = firingLook(FIRING_BEATS.climb, FIGURE)
    expect(look.front).toBeGreaterThanOrEqual(FIGURE.head)
  })

  it('收场：白光让位、房间回到正常亮度、暗角退干净', () => {
    const look = firingLook(1, FIGURE)
    // 白光冲到顶就要退下去：最后一眼必须能看清烧出来的颜色，不能被白光盖住
    expect(look.open).toBeLessThan(0.2)
    expect(look.ambient).toBeCloseTo(1, 5)
    expect(look.vignette).toBeCloseTo(0, 5)
    expect(look.firelight).toBeCloseTo(0, 5)
    expect(look.done).toBe(true)
  })

  it('开窑那一段会闪一下白光（峰值 ≥ 0.9），不是一路淡入', () => {
    let peak = 0
    for (let i = 0; i <= 100; i++) {
      const p = FIRING_BEATS.openStart + ((1 - FIRING_BEATS.openStart) * i) / 100
      peak = Math.max(peak, firingLook(p, FIGURE).open)
    }
    expect(peak).toBeGreaterThanOrEqual(0.9)
  })

  it('火线只往上走，不回头（采样 200 帧）', () => {
    let prev = Number.NEGATIVE_INFINITY
    for (let i = 0; i <= 200; i++) {
      const look = firingLook(i / 200, FIGURE)
      expect(look.front).toBeGreaterThanOrEqual(prev)
      prev = look.front
    }
  })

  it('进度越界夹取：t<0 等于开场，t>1 等于收场', () => {
    expect(firingLook(-3, FIGURE)).toEqual(firingLook(0, FIGURE))
    expect(firingLook(4, FIGURE)).toEqual(firingLook(1, FIGURE))
  })

  it('节拍表是递增的，时长是正数', () => {
    expect(FIRING_MS).toBeGreaterThan(0)
    expect(FIRING_BEATS.dim).toBeGreaterThan(0)
    expect(FIRING_BEATS.ignite).toBeGreaterThan(FIRING_BEATS.dim)
    expect(FIRING_BEATS.climb).toBeGreaterThan(FIRING_BEATS.ignite)
    expect(FIRING_BEATS.openStart).toBeGreaterThan(FIRING_BEATS.climb)
    expect(FIRING_BEATS.openStart).toBeLessThan(1)
  })
})
