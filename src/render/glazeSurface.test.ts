import { describe, expect, it } from 'vitest'
import glazeData from '../data/glaze.json'
import { brushDefault, brushUvRadius, canvasPixelOfUv, uvDensityOf } from './glazeSurface'

describe('上釉：UV → 画布像素', () => {
  it('v 轴翻过来：v=1 是画布第 0 行（three 的纹理默认 flipY）', () => {
    expect(canvasPixelOfUv(0, 1, 1024, 1024)).toEqual({ x: 0, y: 0 })
    expect(canvasPixelOfUv(1, 0, 1024, 1024)).toEqual({ x: 1024, y: 1024 })
  })

  it('中点落在画布正中', () => {
    expect(canvasPixelOfUv(0.5, 0.5, 1024, 1024)).toEqual({ x: 512, y: 512 })
  })

  it('非正方形画布按各自边长换算', () => {
    expect(canvasPixelOfUv(0.25, 0.75, 800, 400)).toEqual({ x: 200, y: 100 })
  })
})

describe('上釉：笔刷大小', () => {
  it('滑杆两端就是数据表的上下限，越界夹住', () => {
    expect(brushUvRadius(0)).toBe(glazeData.brush.minUv)
    expect(brushUvRadius(1)).toBe(glazeData.brush.maxUv)
    expect(brushUvRadius(-5)).toBe(glazeData.brush.minUv)
    expect(brushUvRadius(5)).toBe(glazeData.brush.maxUv)
  })

  it('默认值落在滑杆的对应位置，再算回去就是默认半径', () => {
    const t = brushDefault()
    expect(t).toBeGreaterThanOrEqual(0)
    expect(t).toBeLessThanOrEqual(1)
    expect(brushUvRadius(t)).toBeCloseTo(glazeData.brush.defaultUv, 10)
  })
})

describe('上釉：UV 密度', () => {
  // 1×1 的方块映射到 UV 的 0.5×0.5：UV 面积 0.25 / 世界面积 1 → 密度 0.5
  const position = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]
  const uv = [0, 0, 0.5, 0, 0.5, 0.5, 0, 0.5]
  const index = [0, 1, 2, 0, 2, 3]

  it('按面积比开方：UV 单位 / 世界单位', () => {
    expect(uvDensityOf(uv, position, index)).toBeCloseTo(0.5, 10)
  })

  it('密度与缩放无关：世界放大 10 倍，密度小 10 倍', () => {
    const big = position.map((v) => v * 10)
    expect(uvDensityOf(uv, big, index)).toBeCloseTo(0.05, 10)
  })

  it('退化几何（面积为 0）返回 1，不抛错也不返回 0', () => {
    expect(uvDensityOf([0, 0, 0, 0, 0, 0, 0, 0], position, index)).toBe(1)
    expect(uvDensityOf(uv, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], index)).toBe(1)
  })
})
