/**
 * 色值工具：数据表里的颜色是 `#rrggbb`，渲染层与烧成查表都要用。
 * 纯函数，不依赖 DOM；格式不对直接抛（数据表写错要当场炸，不要静默变黑）。
 */
export interface Rgb {
  r: number
  g: number
  b: number
}

export function parseHex(hex: string): Rgb {
  const m = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!m) throw new Error(`色值不是 #rrggbb：${hex}`)
  const n = Number.parseInt(m[1], 16)
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff }
}

/** 乘性调明度（0 = 全黑，1 = 原色），逐通道四舍五入。 */
export function shadeRgb(c: Rgb, f: number): Rgb {
  return {
    r: Math.round(c.r * f),
    g: Math.round(c.g * f),
    b: Math.round(c.b * f),
  }
}
