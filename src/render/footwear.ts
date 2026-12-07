import * as THREE from 'three'

/**
 * 鞋：脚踝以下的模型换成鞋（设计文档 §2.4，issue #44）。
 *
 * 上游鞋壳（MakeHuman `clothing_shoes` / `clothing_boots`）是「贴着脚面生成的一层皮」：
 * 鞋面与脚背、鞋口与脚踝几乎共面。套上去就是 v3.7 记下的那个毛病——鞋帮边缘与鞋底露在外头，
 * 脚趾从鞋腔里穿出来。靠「沿法线外推」只能把壳推离皮肤，推不出「鞋比脚厚」这件事：
 * 鞋要把脚整个包住，而壳本身是按脚型生成的，再推也还是脚型。
 *
 * 所以按作者的要求改成**替换**：穿鞋时人物的脚（`foot_*` / `ball_*` 偏重的顶点）不画，
 * 脚面完全由鞋承担。这样就不存在「脚从鞋里露出来」这回事——鞋自己的鞋头就是脚型。
 * 脱鞋时把索引换回来，赤足的脚还是原来那只脚（捏 / 合体 / 姿势各阶段都不受影响：
 * 它们在换装之前，索引一直是全量那份）。
 *
 * 只在**渲染索引**上做手脚：`PartSlot.index`（算体积、算贴桌最低点用的那份）永远是全量，
 * 否则穿着鞋踩一次「脚大」滑杆，泥量换算和贴桌高度都会跟着变。
 */

/** 脚踝以下的骨：脚掌与脚趾（MakeHuman game_engine 骨架） */
const ANKLE_BONES = ['foot_l', 'foot_r', 'ball_l', 'ball_r']

/**
 * 一个三角形里至少有这么多「脚踝以下」的顶点，就整片去掉。
 *
 * 定在 1，不是 2（够用就好的直觉是 2，也正是最初的实现）：留一条「一头在脚、一头在小腿」
 * 的三角形，蒙皮后它会从切口一直拉到脚趾，穿鞋时在鞋头前面露成桌面上的碎屑。
 * 资产测试（src/assets/outfit.test.ts 的切口环）也用这个常量，两边不许各写一份。
 */
export const CUT_ANKLE_VERTS = 1

export function isAnkleBone(name: string): boolean {
  return ANKLE_BONES.includes(name)
}

/**
 * 把鞋面上绑在 `ball_*` 的权重整体挪到同侧 `foot_*`（原地改，返回改了几条通道）。
 *
 * 上游鞋壳的脚面那一段是 **100% 绑 `ball_*`**（1846 个顶点里 902 个在 `calf_*`（鞋筒）、
 * 944 个在 `ball_*`（脚面），`foot_*` 一个都没有），而本项目骨架的姿势数据把 `ball_*`
 * 转了近 180°（`src/data/pose.json`：`ball_l [180, 0, -177]`，`ball_r [180, 0, 177]`，
 * 用来把模型里那根轴向反了的骨掰正）。
 *
 * 身体的脚扛得住这一下：脚面顶点是 `foot_*` 与 `ball_*` 混着给的，靠近脚踝处 blend 到
 * `foot_*`，扭转只落在脚趾那一段。鞋扛不住——整片脚面刚性绑在 `ball_*` 上，一转就整段
 * 翻折起来：看上去鞋面像一片被掀起的盖子，鞋筒还立在脚踝上，中间裂开一道缝。
 *
 * 换成 `foot_*` 之后，鞋的脚面与身体的脚背吃同一个变换（`foot_*` 只是姿态里的几度微调），
 * 鞋就贴着地面躺平了，鞋筒（`calf_*`）与脚面之间也重新接上。丢掉的只有「脚趾在鞋里弯折」
 * 这一件事——鞋本来就该是硬的。
 */
export function retargetBallToFoot(
  geo: THREE.BufferGeometry,
  boneNames: readonly string[],
): number {
  const skinIndex = geo.attributes.skinIndex as THREE.BufferAttribute | undefined
  if (!skinIndex) throw new Error('鞋网格没有蒙皮权重，改不了绑定骨')

  // 同侧的配对：`ball_l` → `foot_l`、`ball_r` → `foot_r`
  const footOf = new Map<string, number>()
  boneNames.forEach((name, i) => {
    if (name.startsWith('foot_')) footOf.set(name.slice('foot_'.length), i)
  })
  if (footOf.size === 0) throw new Error('骨架里没有 foot_* 骨，鞋的绑定骨改不过去')

  let moved = 0
  for (let v = 0; v < skinIndex.count; v++) {
    for (let k = 0; k < 4; k++) {
      const index = skinIndex.getComponent(v, k)
      const name = boneNames[index] ?? ''
      if (!name.startsWith('ball_')) continue
      const target = footOf.get(name.slice('ball_'.length))
      if (target === undefined) continue
      skinIndex.setComponent(v, k, target)
      moved++
    }
  }
  // 权重不动、只换骨，所以不用重新归一化（各通道的权重和还是 1）
  //
  // 改完必须换成一个**新的普通 BufferAttribute**，不能只标脏。
  // GLB 里的属性常常交错存放（POSITION / NORMAL / JOINTS_0 共用一个 InterleavedBuffer），
  // 此时 skinIndex 是 InterleavedBufferAttribute：`needsUpdate` 在它身上不保证把数据送去 GPU，
  // 结果极具迷惑性——CPU 侧（getVertexPosition）算出来是一只好鞋，画面里鞋面却还是被 ball_*
  // 掀翻成一片、只剩鞋筒立着（鞋筒绑 calf_*，不走这条改动，所以看着"新鞋筒 + 旧鞋面"）。
  if (moved > 0) {
    const count = skinIndex.count
    const next = new Uint16Array(count * 4)
    for (let v = 0; v < count; v++) {
      for (let k = 0; k < 4; k++) next[v * 4 + k] = skinIndex.getComponent(v, k)
    }
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(next, 4))
  }
  return moved
}

/**
 * 去掉脚踝以下的三角形，返回新的索引（入参不动）。
 *
 * 判定按**主权重骨**（权重最大的那根），与 `parts.ts` 分部位用的是同一套规则——
 * 一个顶点只要主要由脚骨带动，它就属于「脚踝以下」。
 *
 * 三角形里**只要有一个**顶点属于脚，整片就去掉。不能用「两个以上」：那会在切口上留下
 * 一圈「一头在脚、一头在小腿」的细长三角形，蒙皮后从脚踝一直拉到脚趾——画面里就是
 * 鞋头前面桌面上散着几片碎屑（实拍确认过，把鞋藏掉那些碎片还在，所以是腿上的残留）。
 * 一个顶点都不许沾，切口才是干净的一圈，正好落在鞋筒里。
 */
export function withoutFeet(
  geo: THREE.BufferGeometry,
  index: ArrayLike<number>,
  boneNames: readonly string[],
): Uint32Array {
  const skinIndex = geo.attributes.skinIndex
  const skinWeight = geo.attributes.skinWeight
  if (!skinIndex || !skinWeight) throw new Error('人物网格没有蒙皮权重，切不了脚')

  const vertexCount = geo.attributes.position.count
  const ankleDown = new Uint8Array(vertexCount)
  for (let v = 0; v < vertexCount; v++) {
    let best = -1
    let bestWeight = -1
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(v, k)
      if (w > bestWeight) {
        bestWeight = w
        best = skinIndex.getComponent(v, k)
      }
    }
    ankleDown[v] = best >= 0 && isAnkleBone(boneNames[best] ?? '') ? 1 : 0
  }

  const kept: number[] = []
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i]
    const b = index[i + 1]
    const c = index[i + 2]
    if (ankleDown[a] + ankleDown[b] + ankleDown[c] >= CUT_ANKLE_VERTS) continue
    kept.push(a, b, c)
  }
  if (kept.length === 0) throw new Error('去掉脚踝以下之后一个三角形都不剩，索引切错了')
  return new Uint32Array(kept)
}
