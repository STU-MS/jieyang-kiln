import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assetId } from './manifest'
import { OUTFIT_PIECES, OUTFIT_SLOTS, piecesInSlot } from '../sim/outfit'

/**
 * 衣服 / 发型资产的契约（issue #29 + PR #25 评审）：
 * 现成 CC0 蒙皮网格套在人物身上，靠的是「同一骨架 + 同一模型空间」；
 * 泥胎阶段不能自带颜色（颜色由 #31 上釉决定），但 UV 必须留着给上釉用。
 * 这些是纯数据检查，跑得快；视觉效果另由真浏览器截图取证。
 */

interface GlbJson {
  meshes: {
    name?: string
    primitives: { attributes: Record<string, number>; targets?: unknown[]; material?: number }[]
    extras?: { targetNames?: string[] }
  }[]
  skins?: { joints: number[] }[]
  nodes: { name?: string }[]
  materials?: unknown[]
  textures?: unknown[]
  images?: unknown[]
  accessors?: {
    bufferView?: number
    byteOffset?: number
    componentType: number
    count: number
    type: string
    min?: number[]
    max?: number[]
  }[]
  bufferViews?: { byteOffset?: number; byteStride?: number }[]
}

/** 仓库根：向上找 package.json，不把目录层级写进断言。 */
function repoRoot(): string {
  let dir = process.cwd()
  for (;;) {
    if (existsSync(resolve(dir, 'package.json'))) return dir
    const up = dirname(dir)
    if (up === dir) throw new Error('向上找不到 package.json，定位不到仓库根')
    dir = up
  }
}

/** 读 GLB 的 JSON 块。不走 GLTFLoader：这些是纯几何，node 里没有图片解码器也能读。 */
function glbJson(url: string): { json: GlbJson; bytes: number } {
  const path = resolve(repoRoot(), 'public', url)
  const buf = readFileSync(path)
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error(`不是 GLB：${url}`)
  const length = buf.readUInt32LE(12)
  return { json: JSON.parse(buf.subarray(20, 20 + length).toString('utf8')) as GlbJson, bytes: buf.byteLength }
}

function jointNames(json: GlbJson): string[] {
  const skin = json.skins?.[0]
  if (!skin) return []
  return skin.joints.map((i) => json.nodes[i]?.name ?? '')
}

/** 带二进制块的 GLB：读顶点与权重要用它（JSON 块里只有包围盒） */
function glbBinary(url: string): { json: GlbJson; buf: Buffer; binStart: number } {
  const path = resolve(repoRoot(), 'public', url)
  const buf = readFileSync(path)
  const jsonLength = buf.readUInt32LE(12)
  const json = JSON.parse(buf.subarray(20, 20 + jsonLength).toString('utf8')) as GlbJson
  return { json, buf, binStart: 20 + jsonLength + 8 }
}

const COMPONENT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const TYPE_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

/** 读一个 accessor，逐元素返回（只支持这里用到的整型 / 浮点） */
function readAccessor(glb: { json: GlbJson; buf: Buffer; binStart: number }, index: number): number[][] {
  const acc = glb.json.accessors?.[index]
  if (!acc) throw new Error(`accessor ${index} 不存在`)
  const view = glb.json.bufferViews?.[acc.bufferView ?? -1]
  if (!view) throw new Error(`accessor ${index} 没有 bufferView`)
  const components = TYPE_COUNT[acc.type] ?? 1
  const size = COMPONENT_SIZE[acc.componentType] ?? 4
  const stride = view.byteStride ?? components * size
  const base = glb.binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const rows: number[][] = []
  for (let i = 0; i < acc.count; i++) {
    const row: number[] = []
    for (let c = 0; c < components; c++) {
      const at = base + i * stride + c * size
      if (acc.componentType === 5126) row.push(glb.buf.readFloatLE(at))
      else if (acc.componentType === 5123) row.push(glb.buf.readUInt16LE(at))
      else if (acc.componentType === 5121) row.push(glb.buf.readUInt8(at))
      else if (acc.componentType === 5125) row.push(glb.buf.readUInt32LE(at))
      else row.push(glb.buf.readInt16LE(at))
    }
    rows.push(row)
  }
  return rows
}

function morphNames(json: GlbJson): string[] {
  return json.meshes[0]?.extras?.targetNames ?? []
}

const body = glbJson(assetId('body.clay').url)
const bodyJoints = new Set(jointNames(body.json))
const bodyMorphs = new Set(morphNames(body.json))

describe('衣服资产：与人物同骨架、同空间', () => {
  it('人物网格本身有骨骼与 morph（下面几条对比的基准）', () => {
    expect(bodyJoints.size).toBe(53)
    expect(bodyMorphs.size).toBeGreaterThan(0)
  })

  it('每个分件都有定义、注册了资产 id、文件存在', () => {
    for (const piece of OUTFIT_PIECES) {
      expect(piece.asset, `${piece.key} 缺 asset`).toBeTruthy()
      const entry = assetId(piece.asset)
      expect(entry.url).not.toBe('')
      expect(entry.license).toContain('CC0')
      expect(existsSync(resolve(repoRoot(), 'public', entry.url)), `${piece.key} 文件不在`).toBe(true)
    }
  })

  it('每个分件的骨骼与人物逐一同名：同名才绑得上同一骨架', () => {
    for (const piece of OUTFIT_PIECES) {
      const joints = jointNames(glbJson(assetId(piece.asset).url).json)
      expect(joints.length, `${piece.key} 没有蒙皮`).toBeGreaterThan(0)
      for (const name of joints) {
        expect(bodyJoints.has(name), `${piece.key} 的骨骼 ${name} 在人物上没有`).toBe(true)
      }
    }
  })

  it('每个分件都带蒙皮顶点属性（JOINTS_0 / WEIGHTS_0）', () => {
    for (const piece of OUTFIT_PIECES) {
      const prim = glbJson(assetId(piece.asset).url).json.meshes[0]?.primitives[0]
      expect(prim, `${piece.key} 没有网格`).toBeTruthy()
      expect(Object.keys(prim!.attributes)).toEqual(
        expect.arrayContaining(['POSITION', 'NORMAL', 'TEXCOORD_0', 'JOINTS_0', 'WEIGHTS_0']),
      )
    }
  })

  it('衣服的 morph 名都是人物上的名字：权重按名对齐，名字对不上就等于没跟随', () => {
    for (const piece of OUTFIT_PIECES) {
      const names = morphNames(glbJson(assetId(piece.asset).url).json)
      if (names.length === 0) continue // 发型不随体重变宽，可以一条都没有
      for (const name of names) {
        expect(bodyMorphs.has(name), `${piece.key} 的 morph ${name} 在人物上没有`).toBe(true)
      }
    }
  })

  it('每个分件压在体积预算内：衣服 600 KB，头发 2 MB（要带 alpha 遮罩）', () => {
    for (const piece of OUTFIT_PIECES) {
      const { bytes } = glbJson(assetId(piece.asset).url)
      // 头发多一张 alpha 遮罩：没有它整片壳会把脸盖住（#29 第三次评审）
      const limit = (piece.slot === 'hair' ? 2048 : 600) * 1024
      expect(bytes, `${piece.key} 超预算`).toBeLessThanOrEqual(limit)
    }
  })
})

describe('发型位置：静止位在头上、上半身由 head 骨控制（PR #25 第三次评审）', () => {
  // 上一版只核了骨架同名与 morph 名，管不到「头发到底戴没戴在头上」：
  // 八个发型都整团垂在脖子一圈，测试却是全绿的。这两条按几何与权重核。
  const headBand = { low: 1.63, high: 1.72 }
  /** 脖子以上的顶点用这条界线；它以下的属于垂到肩背的发梢，由脊椎骨带着才是对的 */
  const HEAD_ONLY_LINE = 1.5

  it('每个发型的最高点落在人物头顶区间', () => {
    for (const piece of OUTFIT_PIECES.filter((item) => item.slot === 'hair')) {
      const json = glbJson(assetId(piece.asset).url).json
      const prim = json.meshes[0].primitives[0]
      const pos = json.accessors?.[prim.attributes.POSITION] as { min: number[]; max: number[] } | undefined
      expect(pos, `${piece.key} 读不到 POSITION 包围盒`).toBeTruthy()
      const top = (pos as { max: number[] }).max[1]
      const bottom = (pos as { min: number[] }).min[1]
      expect(top, `${piece.key} 顶太低（${top.toFixed(3)}），戴不到头上`).toBeGreaterThanOrEqual(headBand.low)
      expect(top, `${piece.key} 顶太高（${top.toFixed(3)}），悬在头顶上方`).toBeLessThanOrEqual(headBand.high)
      // 头罩至少要盖住整颗头：下沿不能高过发际线
      expect(bottom, `${piece.key} 下沿太高，只盖住头顶一小片`).toBeLessThan(1.55)
    }
  })

  it('头部区间内的顶点，主权重骨是 head', () => {
    for (const piece of OUTFIT_PIECES.filter((item) => item.slot === 'hair')) {
      const url = assetId(piece.asset).url
      const glb = glbBinary(url)
      const prim = glb.json.meshes[0].primitives[0]
      const jointNamesOf = (glb.json.skins?.[0]?.joints ?? []).map((i) => glb.json.nodes[i]?.name ?? '')
      const pos = readAccessor(glb, prim.attributes.POSITION)
      const joints = readAccessor(glb, prim.attributes.JOINTS_0)
      const weights = readAccessor(glb, prim.attributes.WEIGHTS_0)
      let inHead = 0
      let byHead = 0
      const others = new Map<string, number>()
      for (let v = 0; v < pos.length; v++) {
        if (pos[v][1] < HEAD_ONLY_LINE) continue
        inHead++
        let best = -1
        let bestWeight = -1
        for (let k = 0; k < joints[v].length; k++) {
          if (weights[v][k] > bestWeight) {
            bestWeight = weights[v][k]
            best = joints[v][k]
          }
        }
        const name = jointNamesOf[best] ?? '?'
        if (name === 'head') byHead++
        else others.set(name, (others.get(name) ?? 0) + 1)
      }
      expect(inHead, `${piece.key} 在头部区间没有顶点`).toBeGreaterThan(0)
      const ratio = byHead / inHead
      expect(
        ratio,
        `${piece.key} 头部顶点只有 ${(ratio * 100).toFixed(1)}% 由 head 骨控制，其余是 ${[...others]
          .map(([n, c]) => `${n}:${c}`)
          .join(' ')}`,
      ).toBeGreaterThanOrEqual(0.9)
    }
  })
})

describe('衣服资产：泥胎契约（PR #25 评审）', () => {
  it('衣服 GLB 里没有材质与贴图：不能自带蓝 T 恤 / 枣红裙子的颜色', () => {
    for (const piece of OUTFIT_PIECES.filter((item) => item.slot !== 'hair')) {
      const json = glbJson(assetId(piece.asset).url).json
      expect(json.materials ?? [], `${piece.key} 还带材质`).toHaveLength(0)
      expect(json.textures ?? [], `${piece.key} 还带贴图`).toHaveLength(0)
      expect(json.images ?? [], `${piece.key} 还带图片`).toHaveLength(0)
      for (const prim of json.meshes[0].primitives) {
        expect(prim.material, `${piece.key} 的 primitive 还引用材质`).toBeUndefined()
      }
    }
  })

  it('头发保留 alpha 遮罩，但颜色不参与（基色刷白）', () => {
    // MakeHuman 的头发是一整片实心壳，靠贴图 alpha 镂出发丝；剥掉贴图就变成盖住脸的面罩
    const hairs = OUTFIT_PIECES.filter((item) => item.slot === 'hair')
    for (const piece of hairs) {
      const json = glbJson(assetId(piece.asset).url).json
      expect(json.textures?.length ?? 0, `${piece.key} 缺 alpha 遮罩`).toBeGreaterThan(0)
      const mat = json.materials?.[0] as
        | { alphaMode?: string; pbrMetallicRoughness?: { baseColorFactor?: number[] } }
        | undefined
      expect(mat?.alphaMode, `${piece.key} 不是 MASK 裁剪`).toBe('MASK')
      const factor = mat?.pbrMetallicRoughness?.baseColorFactor ?? [1, 1, 1, 1]
      expect(factor.slice(0, 3), `${piece.key} 自带发色，必须刷白`).toEqual([1, 1, 1])
    }
  })

  it('TEXCOORD_0 必须留着：#31 上釉靠它把釉刷到衣服 / 头发上', () => {
    for (const piece of OUTFIT_PIECES) {
      const prim = glbJson(assetId(piece.asset).url).json.meshes[0].primitives[0]
      expect(prim.attributes.TEXCOORD_0, `${piece.key} 没有 UV`).toBeDefined()
    }
  })

  it('运行时：衣服挂泥胎材质，头发挂「泥胎色 + alpha 镂空」', () => {
    const src = readFileSync(resolve(repoRoot(), 'src/render/outfitRig.ts'), 'utf8')
    expect(src).toContain('createClayMaterial()')
    // 行首严格匹配：把这一行注释掉不算「挂了泥胎材质」（红灯用）。
    // 允许 .clone()：每个分件一份材质，上釉才能按件注入各自的釉层贴图（#31）。
    expect(src).toMatch(/^\s*mesh\.material = clayMaterial(\.clone\(\))?\s*$/m)
    // 头发的 alpha 遮罩：抹掉这行，发壳会变回盖住脸的面罩
    expect(src).toMatch(/^\s*mat\.alphaMap = mask\s*$/m)
  })
})

describe('衣服资产：按槽位凑齐全身', () => {
  it('每个槽位至少两件可选（外套可以选 none）', () => {
    for (const slot of OUTFIT_SLOTS) {
      expect(piecesInSlot(slot.key).length, `${slot.key} 没得挑`).toBeGreaterThanOrEqual(2)
    }
  })
})
