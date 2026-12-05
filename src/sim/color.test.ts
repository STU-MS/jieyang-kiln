import { describe, expect, it } from 'vitest'
import { parseHex, shadeRgb } from './color'

describe('色值：数据表的 #rrggbb', () => {
  it('解析成 0–255 三通道', () => {
    expect(parseHex('#A8442F')).toEqual({ r: 168, g: 68, b: 47 })
    expect(parseHex('#000000')).toEqual({ r: 0, g: 0, b: 0 })
    expect(parseHex('#FFFFFF')).toEqual({ r: 255, g: 255, b: 255 })
  })

  it('小写也认', () => {
    expect(parseHex('#a8442f')).toEqual({ r: 168, g: 68, b: 47 })
  })

  it('写错就当场抛，不静默变黑', () => {
    for (const bad of ['red', '#fff', '#gggggg', 'A8442F', '#A8442F00']) {
      expect(() => parseHex(bad)).toThrow()
    }
  })
})

describe('色值：乘性明度', () => {
  it('系数 1 原样返回，0 全黑', () => {
    const c = { r: 200, g: 100, b: 50 }
    expect(shadeRgb(c, 1)).toEqual(c)
    expect(shadeRgb(c, 0)).toEqual({ r: 0, g: 0, b: 0 })
  })

  it('四舍五入而不是截断', () => {
    expect(shadeRgb({ r: 100, g: 100, b: 100 }, 0.885)).toEqual({ r: 89, g: 89, b: 89 })
  })
})
