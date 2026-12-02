/**
 * 躯干高矮：沿模型竖直轴（Y）把躯干拉长 / 缩短，截面按体积守恒收放。
 *
 * 直接用 MakeHuman 的 `height_tall` / `height_short` 不行：那两条是**全身身高** morph，
 * 对躯干来说主要是整体上移（躯干顶点平均 +0.55 m，包围盒只从 0.643 m 拉到 0.868 m），
 * 拖滑杆看到的不是「变高」而是「部位挪了位置、顺带变了一点大小」。
 */
export interface Delta3 {
  readonly x: number
  readonly y: number
  readonly z: number
}

/**
 * @param rel 顶点相对躯干中心的偏移
 * @param k 轴向倍率（>1 更高，<1 更矮）；截面按 1/√k 收放，体积不变
 */
export function statureDelta(rel: Delta3, k: number): Delta3 {
  const radial = 1 / Math.sqrt(k)
  return {
    x: rel.x * (radial - 1),
    y: rel.y * (k - 1),
    z: rel.z * (radial - 1),
  }
}
