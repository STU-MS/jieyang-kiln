import { describe, expect, it } from 'vitest'
import { statureDelta } from './stature'

/**
 * 身体「高矮」＝躯干沿竖直轴变长 / 变短，截面按体积守恒收放。
 * 这里守两件事：方向对（上半截往上、下半截往下），以及体积不变。
 */

/** 立方体（半边长 h）变形后的体积倍率：三条边各自乘轴向 / 截面倍率。 */
function volumeRatio(k: number): number {
  const d = statureDelta({ x: 0, y: 1, z: 0 }, k)
  const axial = 1 + d.y
  const radial = 1 + statureDelta({ x: 1, y: 0, z: 0 }, k).x
  return axial * radial * radial
}

describe('躯干高矮', () => {
  it('按轴向拉长：中线以上往上走、以下往下走，且离中心越远移得越多', () => {
    const upper = statureDelta({ x: 0, y: 0.3, z: 0 }, 1.12)
    const lower = statureDelta({ x: 0, y: -0.3, z: 0 }, 1.12)
    const nearUpper = statureDelta({ x: 0, y: 0.1, z: 0 }, 1.12)

    expect(upper.y).toBeGreaterThan(0)
    expect(lower.y).toBeLessThan(0)
    expect(upper.y).toBeGreaterThan(nearUpper.y)
    // 变矮时方向反过来
    expect(statureDelta({ x: 0, y: 0.3, z: 0 }, 1 / 1.12).y).toBeLessThan(0)
  })

  it('截面按 1/√k 收放，体积守恒', () => {
    for (const k of [1.12, 1 / 1.12, 1.3, 0.8]) {
      expect(volumeRatio(k)).toBeCloseTo(1, 6)
    }
  })

  it('k=1 是原样，不动任何顶点', () => {
    expect(statureDelta({ x: 0.2, y: 0.3, z: 0.4 }, 1)).toEqual({ x: 0, y: 0, z: 0 })
  })
})
