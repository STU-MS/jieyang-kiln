import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { isAnkleBone, retargetBallToFoot, withoutFeet } from './footwear'

/**
 * 「穿鞋时脚踝以下的模型不画」（issue #44）。
 *
 * 这条只测规则本身：哪些三角形该留在画面上、哪些该整片去掉。
 * 真实网格上跑一次的结果是「腿那一块 4266 个三角形被去掉、切口落在 y≈0.09」，
 * 由真浏览器走查取证；这里用一副手搭的小几何，红了就能立刻指到判定条件上。
 */

/** 三个骨名：躯干、左脚、右脚脚趾。顶点按主权重骨分配到这三根上 */
const BONES = ['pelvis', 'foot_l', 'ball_r']

function fixture(triangles: number[][], boneOfVertex: number[]): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(boneOfVertex.length * 3), 3))
  const skinIndex = new Uint16Array(boneOfVertex.length * 4)
  const skinWeight = new Float32Array(boneOfVertex.length * 4)
  boneOfVertex.forEach((bone, v) => {
    skinIndex[v * 4] = bone
    skinWeight[v * 4] = 1
  })
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4))
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4))
  geo.setIndex(new THREE.BufferAttribute(new Uint32Array(triangles.flat()), 1))
  return geo
}

describe('鞋：脚踝以下的三角形不画', () => {
  it('脚骨的判定按骨名：只有脚掌与脚趾算「脚踝以下」', () => {
    expect(isAnkleBone('foot_l')).toBe(true)
    expect(isAnkleBone('ball_r')).toBe(true)
    // 小腿在脚踝以上：鞋筒要跟着它走，不能算脚
    expect(isAnkleBone('calf_l')).toBe(false)
    expect(isAnkleBone('thigh_r')).toBe(false)
    expect(isAnkleBone('hand_l')).toBe(false)
  })

  it('三个顶点里只要沾到一个脚 → 整片去掉；一个不沾才留下', () => {
    // 顶点：0-3 在躯干上，4 是左脚、5 是右脚脚趾
    // 沾一个就去掉是刻意的：留 [2,3,4] 这种「一头在脚、一头不在」的三角形，蒙皮后会从切口
    // 拉出一条细刺，穿鞋时在鞋头前面露成桌面上的碎屑（实拍抓到过）
    const geo = fixture(
      [
        [0, 1, 2],
        [1, 2, 3],
        [2, 3, 4],
        [3, 4, 5],
      ],
      [0, 0, 0, 0, 1, 2],
    )
    const kept = withoutFeet(geo, geo.getIndex()!.array as Uint32Array, BONES)
    expect([...kept]).toEqual([0, 1, 2, 1, 2, 3])
  })

  it('不新增顶点：只在索引上删三角形，蒙皮与 morph 的对应关系原样保留', () => {
    const bones = [0, 0, 0, 0, 1, 2]
    const geo = fixture(
      [
        [0, 1, 2],
        [3, 4, 5],
      ],
      bones,
    )
    const before = geo.attributes.position.count
    const kept = withoutFeet(geo, geo.getIndex()!.array as Uint32Array, BONES)
    expect(geo.attributes.position.count).toBe(before)
    expect(Math.max(...kept)).toBeLessThan(before)
    // 入参一份都没动：说话的是返回值
    expect([...(geo.getIndex()!.array as Uint32Array)]).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('脚全被去掉时直接报错，不返回空索引（空索引会让整块部位消失）', () => {
    const geo = fixture([[0, 1, 2]], [1, 2, 1])
    expect(() => withoutFeet(geo, geo.getIndex()!.array as Uint32Array, BONES)).toThrow(/一个三角形都不剩/)
  })
})

/**
 * 鞋的脚面绑错骨（issue #44 实拍暴露的那条）。
 *
 * 上游鞋壳的脚面 100% 绑 `ball_*`，而姿势数据把 `ball_*` 转了近 180°（掰正模型里轴向反了的骨）。
 * 身体的脚是 `foot_*` / `ball_*` 混权重，扛得住；鞋是整片刚性绑一根骨，直接翻折成一片盖子。
 * 规则：把 `ball_l/r` 的通道换成同侧 `foot_l/r`，权重一个不动。
 */

/** 四骨：躯干、小腿、左脚掌、右脚脚掌。顺序里有 foot 也有 ball，够验同侧配对 */
const SHOE_BONES = ['pelvis', 'calf_l', 'foot_l', 'foot_r', 'ball_l', 'ball_r']

function shoeFixture(channels: Array<[number, number, number, number, number[]]>): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(channels.length * 3), 3))
  const skinIndex = new Uint16Array(channels.length * 4)
  const skinWeight = new Float32Array(channels.length * 4)
  channels.forEach(([a, b, c, d, weights], v) => {
    skinIndex[v * 4] = a
    skinIndex[v * 4 + 1] = b
    skinIndex[v * 4 + 2] = c
    skinIndex[v * 4 + 3] = d
    weights.forEach((w, k) => {
      skinWeight[v * 4 + k] = w
    })
  })
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4))
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4))
  return geo
}

describe('鞋：脚面那段从 ball 挪到同侧 foot', () => {
  it('两侧各归各的脚：左鞋面去 foot_l、右鞋面去 foot_r', () => {
    // 顶点 0：左鞋面（ball_l 0.9 + calf_l 0.1）；顶点 1：右鞋面（ball_r 全权重）
    const geo = shoeFixture([
      [4, 1, 0, 0, [0.9, 0.1, 0, 0]],
      [5, 0, 0, 0, [1, 0, 0, 0]],
    ])
    const moved = retargetBallToFoot(geo, SHOE_BONES)
    expect(moved).toBe(2)
    const idx = geo.attributes.skinIndex as THREE.BufferAttribute
    expect(idx.getComponent(0, 0)).toBe(2) // foot_l
    expect(idx.getComponent(1, 0)).toBe(3) // foot_r
    // 小腿那条通道不许跟着换：鞋筒要留住，否则鞋口不跟小腿走
    expect(idx.getComponent(0, 1)).toBe(1) // calf_l
  })

  it('权重一个都不动：换的是骨，不是分量（换完权重和仍是 1）', () => {
    const geo = shoeFixture([[4, 1, 0, 0, [0.75, 0.25, 0, 0]]])
    retargetBallToFoot(geo, SHOE_BONES)
    const w = geo.attributes.skinWeight as THREE.BufferAttribute
    expect([w.getComponent(0, 0), w.getComponent(0, 1)]).toEqual([0.75, 0.25])
    expect(w.getComponent(0, 0) + w.getComponent(0, 1)).toBeCloseTo(1, 6)
  })

  it('本来就没有 ball 通道的网格不动，返回 0（重复调用也安全）', () => {
    const geo = shoeFixture([[2, 0, 0, 0, [1, 0, 0, 0]]])
    expect(retargetBallToFoot(geo, SHOE_BONES)).toBe(0)
    retargetBallToFoot(geo, SHOE_BONES)
    expect(geo.attributes.skinIndex.getComponent(0, 0)).toBe(2)
  })

  it('骨架里连 foot_* 都没有就直接报错，不静默放过（否则鞋还是翻的）', () => {
    const geo = shoeFixture([[1, 0, 0, 0, [1, 0, 0, 0]]])
    expect(() => retargetBallToFoot(geo, ['pelvis', 'ball_l'])).toThrow(/没有 foot_\* 骨/)
  })

  it('网格缺蒙皮属性时报错，而不是当成「不用改」', () => {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3))
    expect(() => retargetBallToFoot(geo, SHOE_BONES)).toThrow(/没有蒙皮权重/)
  })
})
