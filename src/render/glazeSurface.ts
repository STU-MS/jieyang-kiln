import glazeData from '../data/glaze.json'

/**
 * 上釉的几何换算（设计文档 §2.6）：UV ↔ 画布像素 ↔ 世界尺寸。
 * 纯函数，不碰 canvas / Three.js——渲染层拿结果去画，单测直接测这里。
 */

const BRUSH = glazeData.brush

/** 笔刷滑杆值（0–1）→ UV 半径。数值全部来自数据表。 */
export function brushUvRadius(t: number): number {
  const k = Math.min(Math.max(t, 0), 1)
  return BRUSH.minUv + (BRUSH.maxUv - BRUSH.minUv) * k
}

/** 滑杆初始位置：数据表的默认笔刷大小。 */
export function brushDefault(): number {
  const span = BRUSH.maxUv - BRUSH.minUv
  if (span <= 0) return 0
  return Math.min(Math.max((BRUSH.defaultUv - BRUSH.minUv) / span, 0), 1)
}

/**
 * 贴图 UV → 画布像素坐标。
 * three 的纹理默认 flipY=true，画布第 0 行对应 v=1，所以 y 要翻过来；
 * 这样「釉层数组的第 (px,py) 个像素」和「画布上的 (px,py)」是同一个点，存档与绘制不会错位。
 */
export function canvasPixelOfUv(u: number, v: number, width: number, height: number): { x: number; y: number } {
  return { x: u * width, y: (1 - v) * height }
}

/**
 * UV 密度：UV 单位 / 世界单位，按「ΣUV面积 ÷ Σ世界面积」开方取平均。
 * 用于把 UV 半径换算成世界半径，让笔刷光标在坯体上大小正确（脸和手密度不同，各算各的）。
 * 退化几何（面积为 0）返回 1，不抛错。
 */
export function uvDensityOf(uv: ArrayLike<number>, position: ArrayLike<number>, index: ArrayLike<number>): number {
  let uvArea = 0
  let worldArea = 0
  const tris = Math.floor(index.length / 3)
  for (let t = 0; t < tris; t++) {
    const a = index[t * 3]
    const b = index[t * 3 + 1]
    const c = index[t * 3 + 2]
    uvArea += triArea2(uv[a * 2], uv[a * 2 + 1], uv[b * 2], uv[b * 2 + 1], uv[c * 2], uv[c * 2 + 1])
    worldArea += triArea3(
      position[a * 3],
      position[a * 3 + 1],
      position[a * 3 + 2],
      position[b * 3],
      position[b * 3 + 1],
      position[b * 3 + 2],
      position[c * 3],
      position[c * 3 + 1],
      position[c * 3 + 2],
    )
  }
  if (uvArea <= 1e-12 || worldArea <= 1e-12) return 1
  return Math.sqrt(uvArea / worldArea)
}

function triArea2(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2
}

function triArea3(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): number {
  const ux = bx - ax
  const uy = by - ay
  const uz = bz - az
  const vx = cx - ax
  const vy = cy - ay
  const vz = cz - az
  const nx = uy * vz - uz * vy
  const ny = uz * vx - ux * vz
  const nz = ux * vy - uy * vx
  return Math.sqrt(nx * nx + ny * ny + nz * nz) / 2
}
