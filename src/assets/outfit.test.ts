import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assetId } from './manifest'
import { OUTFIT_PIECES, OUTFIT_SLOTS, piecesInSlot } from '../sim/outfit'
import { CUT_ANKLE_VERTS, isAnkleBone } from '../render/footwear'

/**
 * 衣服 / 发型资产的契约（issue #29 + PR #25 评审）：
 * 现成 CC0 蒙皮网格套在人物身上，靠的是「同一骨架 + 同一模型空间」；
 * 泥胎阶段不能自带颜色（颜色由 #31 上釉决定），但 UV 必须留着给上釉用。
 * 这些是纯数据检查，跑得快；视觉效果另由真浏览器截图取证。
 */

interface GlbJson {
  meshes: {
    name?: string
    primitives: {
      attributes: Record<string, number>
      indices?: number
      targets?: unknown[]
      material?: number
    }[]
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

/**
 * 鞋（issue #44）：穿鞋时「脚踝以下的模型换成鞋」，所以鞋必须自己站得住。
 *
 * v3.7 把鞋槽整个去掉，理由是「鞋头面片缺失、脚趾始终露在外面」。复核下来两条都不成立：
 * 鞋头有面（z>0.17 有 279 个三角形、朝前的法线 128 个）、鞋底也在（内衬把底封了，
 * 脚掌范围内往下打射线处处命中）。真正的毛病是**壳按脚型生成**：把脚型壳套在脚上，
 * 两者贴合到同一个曲面，脚自然从鞋腔里穿出来，再怎么沿法线外推也还是脚型。
 *
 * 所以改成替换：脚不画了，鞋自己就是脚。这样鞋要交代四件事——
 * 底是封的（脚不在里面，看进去就是空的）、把脚整个包住、鞋筒盖过脚踝的切口、
 * 脚踝以下的权重落在脚掌 / 脚趾上（脚那块的形变与姿势由鞋接）。
 */
describe('鞋资产：脚踝以下换成鞋（#44）', () => {
  const shoes = OUTFIT_PIECES.filter((piece) => piece.slot === 'shoes')
  /** 人物单脚在模型空间的包围盒（与 body.clay 实测一致，见 tools 里的取法） */
  const FOOT = { x: [0.143, 0.234] as const, y: [0.0, 0.096] as const, z: [-0.029, 0.205] as const }

  it('鞋槽至少有两件可选（布鞋 / 短靴）', () => {
    expect(shoes.length).toBeGreaterThanOrEqual(2)
  })

  it('鞋底是封住的：人物脚掌范围内每一格，往下打射线都打在鞋底上', () => {
    for (const piece of shoes) {
      const glb = glbBinary(assetId(piece.asset).url)
      const prim = glb.json.meshes[0].primitives[0]
      const pos = readAccessor(glb, prim.attributes.POSITION)
      const idx = readAccessor(glb, prim.indices as number)
      const base = Math.min(...pos.map((p) => p[1]))
      // 脚掌范围往里收 10 mm：边缘是鞋墙，本来就没有底
      const x0 = FOOT.x[0] + 0.01
      const x1 = FOOT.x[1] - 0.01
      const z0 = FOOT.z[0] + 0.01
      const z1 = FOOT.z[1] - 0.01
      let tested = 0
      const open: string[] = []
      for (let i = 0; i < 6; i++) {
        for (let j = 0; j < 9; j++) {
          const px = x0 + ((i + 0.5) / 6) * (x1 - x0)
          const pz = z0 + ((j + 0.5) / 9) * (z1 - z0)
          let lowest = Infinity
          for (let t = 0; t < idx.length; t += 3) {
            const [a, b, c] = [pos[idx[t][0]], pos[idx[t + 1][0]], pos[idx[t + 2][0]]]
            // 竖直射线与三角形求交：只看 xz 平面的重心坐标，再插值出 y
            const det = (b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2])
            if (Math.abs(det) < 1e-12) continue
            const u = ((px - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (pz - a[2])) / det
            const v = ((b[0] - a[0]) * (pz - a[2]) - (px - a[0]) * (b[2] - a[2])) / det
            if (u < 0 || v < 0 || u + v > 1) continue
            lowest = Math.min(lowest, a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]))
          }
          tested++
          // 2 cm 容差：鞋底本身是折面（足弓比前掌高、鞋跟又低下去），不是一张平面
          if (lowest > base + 0.02) open.push(`(${px.toFixed(3)},${pz.toFixed(3)})→${lowest.toFixed(3)}`)
        }
      }
      expect(tested).toBeGreaterThan(40)
      expect(open, `${piece.key} 的鞋底有 ${open.length} 处没封上：${open.slice(0, 4).join(' ')}`).toEqual([])
    }
  })

  it('鞋腔是封住的：一条敞边都不剩，脚踝开口那里往下打也不会漏到鞋底', () => {
    // 作者要求「对鞋内进行自动填充」（#44）。上游鞋壳是开筒的，腿与鞋口之间有一圈真正的洞；
    // tools/make-shoe-variants.mjs 把网格的每一个边界环都用「补一个中心点 + 扇形」封掉。
    // 这里两条验收：
    // ① 水密——每条边都正好被两个三角形用到。只要有一个环没封上，就会留下只被用一次的边。
    // ② 填充高度——从鞋口正中往下打，命中的面必须远高于脚踝的切口（0.096），
    //    而不是一路漏到鞋底。封盖是顺着歪掉的鞋口封的（鞋口本身就不是一个水平面），
    //    所以不要求与最高点齐平，只要求「填到了鞋口附近」。
    for (const piece of shoes) {
      const glb = glbBinary(assetId(piece.asset).url)
      const prim = glb.json.meshes[0].primitives[0]
      const pos = readAccessor(glb, prim.attributes.POSITION)
      const idx = readAccessor(glb, prim.indices as number)

      const edgeUse = new Map<string, number>()
      for (let t = 0; t < idx.length; t += 3) {
        const tri = [idx[t][0], idx[t + 1][0], idx[t + 2][0]]
        for (let k = 0; k < 3; k++) {
          const a = tri[k]
          const b = tri[(k + 1) % 3]
          const key = a < b ? `${a}_${b}` : `${b}_${a}`
          edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1)
        }
      }
      const open = [...edgeUse.entries()].filter(([, n]) => n === 1).map(([k]) => k)
      expect(open.length, `${piece.key} 还有 ${open.length} 条敞边没封上：${open.slice(0, 4).join(' ')}`).toBe(
        0,
      )

      // 鞋口那一圈：最高一层顶点（切口边 + 封盖的环），用它算鞋口中心与半径，
      // 不写死坐标——六款的鞋口高度、楦宽都不一样
      const top = Math.max(...pos.map((p) => p[1]))
      const rim = pos.filter((p) => p[0] > 0 && p[1] > top - 0.002)
      expect(rim.length, `${piece.key} 的鞋口那一层几乎没有顶点`).toBeGreaterThan(4)
      const cx = rim.reduce((s, p) => s + p[0], 0) / rim.length
      const cz = rim.reduce((s, p) => s + p[2], 0) / rim.length
      const rx = (Math.max(...rim.map((p) => p[0])) - Math.min(...rim.map((p) => p[0]))) / 2
      const rz = (Math.max(...rim.map((p) => p[2])) - Math.min(...rim.map((p) => p[2]))) / 2

      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          const px = cx + i * rx * 0.3
          const pz = cz + j * rz * 0.3
          let highest = -Infinity
          for (let t = 0; t < idx.length; t += 3) {
            const [a, b, c] = [pos[idx[t][0]], pos[idx[t + 1][0]], pos[idx[t + 2][0]]]
            const det = (b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2])
            if (Math.abs(det) < 1e-12) continue
            const u = ((px - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (pz - a[2])) / det
            const v = ((b[0] - a[0]) * (pz - a[2]) - (px - a[0]) * (b[2] - a[2])) / det
            if (u < 0 || v < 0 || u + v > 1) continue
            highest = Math.max(highest, a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]))
          }
          expect(highest, `${piece.key} 在 (${px.toFixed(3)},${pz.toFixed(3)}) 漏空了`).toBeGreaterThan(
            FOOT.y[1] + 0.015,
          )
        }
      }
    }
  })

  it('鞋把脚整个包住：鞋的包围盒盖住人物单脚，鞋筒也容得下小腿', () => {
    // 脚不画了以后，「鞋比脚大」这件事必须由资产保证：小于脚就是脚从鞋里穿出来
    const body = glbJson(assetId('body.clay').url).json
    const bodyPrim = body.meshes[0].primitives[0]
    const bodyPos = body.accessors?.[bodyPrim.attributes.POSITION] as { min: number[]; max: number[] }
    for (const piece of shoes) {
      const json = glbJson(assetId(piece.asset).url).json
      const prim = json.meshes[0].primitives[0]
      const box = json.accessors?.[prim.attributes.POSITION] as { min: number[]; max: number[] }
      // 两只脚在一个网格里：x 只与「单脚那一半」比，y / z 与整只脚比
      expect(box.max[0], `${piece.key} 在 x 方向没盖住脚`).toBeGreaterThanOrEqual(FOOT.x[1])
      expect(box.min[2], `${piece.key} 的鞋跟没包住脚跟`).toBeLessThanOrEqual(FOOT.z[0])
      expect(box.max[2], `${piece.key} 的鞋头没包住脚尖`).toBeGreaterThanOrEqual(FOOT.z[1])
      expect(box.min[1], `${piece.key} 的鞋底比脚底高`).toBeLessThanOrEqual(0)
      // 鞋筒要高过脚踝：腿踝以下不画了，切口得在鞋筒里面
      expect(box.max[1], `${piece.key} 太矮，盖不住脚踝的切口`).toBeGreaterThan(FOOT.y[1] * 1.5)
    }
    expect(bodyPos.max[1]).toBeGreaterThan(1.5)
  })

  it('鞋筒盖过脚踝的切口：腿的切口环整个落在鞋筒的横截面里', () => {
    // 这条是「替换」能不能成立的关键。脚被去掉以后，腿在脚踝处留下一圈开口的切口；
    // 鞋筒如果比小腿细、或者比切口低，从侧面就能看见一圈空心的断腿。
    // 判别用与运行时同一套骨集（footwear 的 isAnkleBone），不另立一份。
    const glb = glbBinary(assetId('body.clay').url)
    const prim = glb.json.meshes[0].primitives[0]
    const names = jointNames(glb.json)
    const pos = readAccessor(glb, prim.attributes.POSITION)
    const idx = readAccessor(glb, prim.indices as number)
    const joints = readAccessor(glb, prim.attributes.JOINTS_0)
    const weights = readAccessor(glb, prim.attributes.WEIGHTS_0)
    const ankleDown = new Uint8Array(pos.length)
    for (let v = 0; v < pos.length; v++) {
      let best = 0
      for (let k = 0; k < joints[v].length; k++) if (weights[v][k] > weights[v][best]) best = k
      ankleDown[v] = isAnkleBone(names[joints[v][best]] ?? '') ? 1 : 0
    }
    // 切口环 = 被去掉的三角形里、自己还留在画面上的那些顶点。
    // 门槛与 footwear.withoutFeet 一致：沾一个脚骨顶点就整片去掉
    const cut = new Set<number>()
    for (let t = 0; t < idx.length; t += 3) {
      const tri = [idx[t][0], idx[t + 1][0], idx[t + 2][0]]
      if (tri.reduce((n, v) => n + ankleDown[v], 0) < CUT_ANKLE_VERTS) continue
      for (const v of tri) if (!ankleDown[v]) cut.add(v)
    }
    expect(cut.size, '人物脚踝处没有切口，脚骨判定错了').toBeGreaterThan(10)

    for (const side of [1, -1]) {
      const ring = [...cut].filter((v) => (pos[v][0] > 0 ? 1 : -1) === side)
      const ringBox = {
        x: [Math.min(...ring.map((v) => pos[v][0])), Math.max(...ring.map((v) => pos[v][0]))],
        y: [Math.min(...ring.map((v) => pos[v][1])), Math.max(...ring.map((v) => pos[v][1]))],
        z: [Math.min(...ring.map((v) => pos[v][2])), Math.max(...ring.map((v) => pos[v][2]))],
      }
      for (const piece of shoes) {
        const shoe = glbBinary(assetId(piece.asset).url)
        const shoePrim = shoe.json.meshes[0].primitives[0]
        const shoePos = readAccessor(shoe, shoePrim.attributes.POSITION)
        // 只取切口那一层的顶点：鞋筒在脚掌处当然比脚宽，比的是脚踝这一圈
        const band = shoePos.filter(
          (p) => (p[0] > 0 ? 1 : -1) === side && p[1] >= ringBox.y[0] && p[1] <= ringBox.y[1],
        )
        expect(band.length, `${piece.key} 在脚踝高度没有面，鞋筒太矮`).toBeGreaterThan(20)
        const bx = [Math.min(...band.map((p) => p[0])), Math.max(...band.map((p) => p[0]))]
        const bz = [Math.min(...band.map((p) => p[2])), Math.max(...band.map((p) => p[2]))]
        expect(bx[0], `${piece.key} 的鞋筒在小腿内侧比切口窄`).toBeLessThan(ringBox.x[0])
        expect(bx[1], `${piece.key} 的鞋筒在小腿外侧比切口窄`).toBeGreaterThan(ringBox.x[1])
        expect(bz[0], `${piece.key} 的鞋筒在后侧比切口窄`).toBeLessThan(ringBox.z[0])
        expect(bz[1], `${piece.key} 的鞋筒在前侧比切口窄`).toBeGreaterThan(ringBox.z[1])
      }
    }
  })

  it('脚踝以下由脚骨带动：权重只落在脚掌 / 脚趾 / 小腿这一段', () => {
    // 作者要求「鞋承担脚面区域的绑定/蒙皮骨架」。鞋壳是照脚那一段绑的：脚掌与脚趾
    // （ball_* / foot_*）占大头，脚踝一带留给 calf_* 做过渡——这正是上游 MakeHuman
    // 的绑法（脚踝处权重混小腿，转身时鞋口才不会被拉断），所以断言按这一段骨集来看，
    // 不是「必须 100% 是 foot_*」。
    for (const piece of shoes) {
      const glb = glbBinary(assetId(piece.asset).url)
      const prim = glb.json.meshes[0].primitives[0]
      const jointNamesOf = (glb.json.skins?.[0]?.joints ?? []).map((i) => glb.json.nodes[i]?.name ?? '')
      const pos = readAccessor(glb, prim.attributes.POSITION)
      const joints = readAccessor(glb, prim.attributes.JOINTS_0)
      const weights = readAccessor(glb, prim.attributes.WEIGHTS_0)
      let inFoot = 0
      let footWeight = 0
      let totalWeight = 0
      const strays = new Map<string, number>()
      for (let v = 0; v < pos.length; v++) {
        if (pos[v][1] > 0.05) continue
        inFoot++
        let best = 0
        for (let k = 0; k < joints[v].length; k++) if (weights[v][k] > weights[v][best]) best = k
        const dominant = jointNamesOf[joints[v][best]] ?? '?'
        if (!/^(foot|ball|calf)_/.test(dominant)) strays.set(dominant, (strays.get(dominant) ?? 0) + 1)
        for (let k = 0; k < joints[v].length; k++) {
          const name = jointNamesOf[joints[v][k]] ?? ''
          totalWeight += weights[v][k]
          if (name.startsWith('foot_') || name.startsWith('ball_')) footWeight += weights[v][k]
        }
      }
      expect(inFoot, `${piece.key} 在脚踝以下没有顶点`).toBeGreaterThan(100)
      expect(
        [...strays].map(([n, c]) => `${n}:${c}`).join(' '),
        `${piece.key} 脚踝以下有顶点绑到了这一串以外的骨上`,
      ).toBe('')
      const share = footWeight / totalWeight
      expect(
        share,
        `${piece.key} 脚踝以下只有 ${(share * 100).toFixed(1)}% 的权重在脚掌 / 脚趾上，鞋不跟脚动`,
      ).toBeGreaterThanOrEqual(0.65)
    }
  })
})
