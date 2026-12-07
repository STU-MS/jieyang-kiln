/**
 * 离线做鞋型变体（issue #44）：在已验证可用的 MakeHuman 鞋资产上「切 + 封 + 拉」。
 *
 * 为什么是「切」而不是「压」：这一批鞋壳的开口边界并不在一个平面上（实测鞋筒顶那一圈
 * 从 y=0.17 到 y=0.211，斜的），直接把边界环拉平成盖子会在鞋口外围支棱出一圈翻边、
 * 鞋底下面戳出一片尖角。所以统一走**平面切割**：给一个高度 `--collar`，高于它的部分
 * 连同跨过它的三角形一起被切掉（跨界的三角形按顶点插值拆开），切口天然落在同一个平面上，
 * 再用这个平面上的环封成实心。切开的面是平的，盖子就只是把洞堵住，不改外形。
 *
 * 封口 = 用户要的「填充至与鞋齐平」：切口平面就是新鞋口的顶面，鞋腔到这里是满的。
 * 小腿照常从顶面穿过去（脚整个在鞋里，与鞋重叠），再没有「小腿与鞋口之间一圈空隙」。
 *
 * 改型 = 用户要的「鞋子种类加多一点」，四个互不冲突的参数，都是相对位移：
 *   --shaft y,d   高于 y 的部分整段拉伸 d 米（高筒靴 / 雨靴）
 *   --sole d      低于 --sole-band 的部分整体下移 d 米（厚底）
 *   --grow k      鞋底外扩比例（厚底的沿条）
 *   --wide k      整鞋 x/z 同比缩放（宽楦 / 窄楦）
 *
 * 顶点数会变（切割会造新顶点），所有属性与 4 条 morph 通道同步插值补齐，
 * 人物的 weight / muscle 形变照样跟得上。
 *
 * 用法：
 *   node tools/make-shoe-variants.mjs <输入.glb> <输出.glb> --collar 0.19
 *        [--shaft y,d] [--sole d] [--sole-band 0.012] [--grow 0.08] [--wide 1]
 */
import { NodeIO } from '@gltf-transform/core'
import { KHRMeshQuantization } from '@gltf-transform/extensions'
import { dequantize } from '@gltf-transform/functions'

const args = process.argv.slice(2)
const num = (name, fallback) => {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const v = Number(args[i + 1])
  return Number.isFinite(v) ? v : fallback
}
const pair = (name) => {
  const i = args.indexOf(name)
  if (i < 0) return null
  const [a, b] = args[i + 1].split(',').map(Number)
  return Number.isFinite(a) && Number.isFinite(b) ? { y: a, d: b } : null
}
const positional = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'))
const [input, output] = positional
const collar = num('--collar', NaN)
if (!input || !output || !Number.isFinite(collar)) {
  console.error('用法：node tools/make-shoe-variants.mjs <输入.glb> <输出.glb> --collar 0.19 [--shaft y,d] [--sole d]')
  process.exit(1)
}
const shaft = pair('--shaft')
const sole = num('--sole', 0)
const soleBand = num('--sole-band', 0.012)
const grow = num('--grow', 0.08)
const wide = num('--wide', 1)
const long = num('--long', 1)
// 调试用：跳过封口，专门用来验证「鞋腔是封住的」那条资产测试真的会红
const doCap = !args.includes('--no-cap')

const io = new NodeIO().registerExtensions([KHRMeshQuantization])
const doc = await io.read(input)
// 上游资产的 morph delta 是归一化的 int16（KHR_mesh_quantization）。先解量化：解完就是
// 普通的 float，morph 通道的 min/max 也就跟着变成米，后面写回去时不会再带归一化标记
// （three 的 GLTFLoader 遇到「归一化 + FLOAT」直接抛异常，整件加载失败）。
await doc.transform(dequantize())
const root = doc.getRoot()
const buffer = root.listBuffers()[0]
const prim = root.listMeshes()[0].listPrimitives()[0]

const take = (name) => Array.from(prim.getAttribute(name).getArray())
const POS = take('POSITION')
const NRM = take('NORMAL')
const UV = take('TEXCOORD_0')
const JNT = take('JOINTS_0')
const WGT = take('WEIGHTS_0')
const targets = prim.listTargets()
/** 归一化整型要除回去才是真值；直接当浮点写进去，人物一调体重鞋子就会炸开 */
const DENORM = new Map([
  [Int8Array, 127],
  [Uint8Array, 255],
  [Int16Array, 32767],
  [Uint16Array, 65535],
])
const MORPH = targets.map((t) => {
  const acc = t.getAttribute('POSITION')
  const arr = acc.getArray()
  const k = acc.getNormalized() ? (DENORM.get(arr.constructor) ?? 1) : 1
  return Array.from(arr, (v) => v / k)
})
const srcIndex = Array.from(prim.getIndices().getArray())
let verts = POS.length / 3

// ---- ① 改型（相对位移，顶点数不变） ----
let xMax = -Infinity
let zMin = Infinity
let zMax = -Infinity
for (let i = 0; i < verts; i++) {
  xMax = Math.max(xMax, POS[i * 3])
  zMin = Math.min(zMin, POS[i * 3 + 2])
  zMax = Math.max(zMax, POS[i * 3 + 2])
}
const midZ = (zMin + zMax) / 2
const leftX = xMax / 2
let shaftMoved = 0
let soleMoved = 0
for (let i = 0; i < verts; i++) {
  let x = POS[i * 3]
  let y = POS[i * 3 + 1]
  let z = POS[i * 3 + 2]
  const cx = x > 0 ? leftX : -leftX
  if (shaft) {
    // 6 cm 过渡带：再往上的顶点位移量相同，鞋筒就是整段平移而不是被拉成锥形
    const w = Math.min(1, Math.max(0, (y - shaft.y) / 0.06))
    if (w > 0) {
      y += shaft.d * w
      shaftMoved++
    }
  }
  if (sole !== 0) {
    // 加厚鞋底是**把鞋帮整体抬起来**，不是把鞋底往下压：
    // 往下压的话，鞋底会在脚掌到脚跟之间越压越斜（前掌沉、后跟不太动），鞋底成一张斜面，
    // 而且加厚多少鞋就往下穿出桌面多少。抬鞋帮则是鞋底那块原样不动、跟地面的接触高度不变，
    // 只在鞋底上沿 2 cm 内平滑过渡出侧面那一圈——看上去就是厚底。
    const t = Math.min(1, Math.max(0, (y - soleBand) / 0.02))
    y += sole * t * t * (3 - 2 * t)
  }

  if (grow !== 0 && y < soleBand + 0.04) {
    // 鞋底那一圈往外扩：厚底鞋的沿条，越靠近底越宽
    const w = 1 - Math.max(0, y - soleBand) / 0.04
    const k = 1 + grow * w
    x = cx + (x - cx) * k
    z = midZ + (z - midZ) * k
    soleMoved++
  }
  if (wide !== 1) {
    // 只收鞋帮，不收鞋底：底必须整块盖住脚掌，收窄了脚就会从鞋边探出来
    // （src/assets/outfit.test.ts 的「鞋底是封住的」就是拿人物脚掌的范围往下打射线）
    const k = Math.min(1, Math.max(0, y / 0.04))
    const w = 1 + (wide - 1) * k
    x = cx + (x - cx) * w
    z = midZ + (z - midZ) * w
  }
  // 鞋长以脚跟为原点缩：鞋头长短变了，鞋跟还贴着脚后跟
  if (long !== 1) z = zMin + (z - zMin) * long
  POS[i * 3] = x
  POS[i * 3 + 1] = y
  POS[i * 3 + 2] = z
}

// ---- ② 平面切割 ----
const EPS = 1e-6
const lerp = (a, b, t) => a + (b - a) * t

/** 在 i→j 边上按 t 插一个新顶点，所有属性与 morph delta 一起插，蒙皮骨取近端 */
const edgeCache = new Map()
function edgeVertex(i, j, t) {
  // 同一条边会被两个相邻三角形各切一次：必须复用同一个顶点，否则切口是两排互不相连的点，
  // 成不了环、也就封不上
  const key = i < j ? `${i}_${j}` : `${j}_${i}`
  const hit = edgeCache.get(key)
  if (hit !== undefined) return hit
  const v = verts++
  edgeCache.set(key, v)
  for (let k = 0; k < 3; k++) POS.push(lerp(POS[i * 3 + k], POS[j * 3 + k], t))
  const nx = lerp(NRM[i * 3], NRM[j * 3], t)
  const ny = lerp(NRM[i * 3 + 1], NRM[j * 3 + 1], t)
  const nz = lerp(NRM[i * 3 + 2], NRM[j * 3 + 2], t)
  const len = Math.hypot(nx, ny, nz) || 1
  NRM.push(nx / len, ny / len, nz / len)
  UV.push(lerp(UV[i * 2], UV[j * 2], t), lerp(UV[i * 2 + 1], UV[j * 2 + 1], t))
  // 蒙皮骨是整数索引，插值没有意义：取最近的那一端，权重和照样是 1
  const src = t > 0.5 ? j : i
  for (let k = 0; k < 4; k++) {
    JNT.push(JNT[src * 4 + k])
    WGT.push(WGT[src * 4 + k])
  }
  for (const m of MORPH) {
    for (let k = 0; k < 3; k++) m.push(lerp(m[i * 3 + k], m[j * 3 + k], t))
  }
  // 新顶点必须精确落在切面上，四舍五入的误差会让封盖出现极细的缝
  POS[(v * 3) + 1] = collar
  return v
}

const index = []
/** 切口线：每个被切到的三角形都恰好造出两个新顶点，它们之间的线段就是切口的一段 */
const cutEdges = []
let cutFaces = 0
for (let f = 0; f < srcIndex.length; f += 3) {
  const tri = [srcIndex[f], srcIndex[f + 1], srcIndex[f + 2]]
  const inside = tri.map((v) => POS[v * 3 + 1] <= collar + EPS)
  const insideCount = inside.filter(Boolean).length
  if (insideCount === 0) continue
  if (insideCount === 3) {
    index.push(tri[0], tri[1], tri[2])
    continue
  }
  // 跨界：绕一圈输出「在里面的顶点」和「过零点的交点」，得到 3~4 边的凸多边形再扇形三角化
  cutFaces++
  const poly = []
  const fresh = []
  for (let k = 0; k < 3; k++) {
    const i = tri[k]
    const j = tri[(k + 1) % 3]
    if (inside[k]) poly.push(i)
    if (inside[k] !== inside[(k + 1) % 3]) {
      const yi = POS[i * 3 + 1]
      const yj = POS[j * 3 + 1]
      const nv = edgeVertex(i, j, (collar - yi) / (yj - yi))
      poly.push(nv)
      fresh.push(nv)
    }
  }
  for (let k = 1; k + 1 < poly.length; k++) index.push(poly[0], poly[k], poly[k + 1])
  if (fresh.length === 2) cutEdges.push(fresh)
}

// ---- ③ 封口：把每一个开口都封成实心 ----
/**
 * 只被一个存活三角形用到的边 = 一个洞口的边界。
 *
 * 不能用「切割自己造出来的边」来成环：鞋筒顶那一圈本来就不是水平的（实测 0.17~0.211），
 * 一刀切下去会在几处断开，切口成了一段段弧，各封各的就会在弧与弧之间留缝（射线打进去
 * 直接落到鞋底）。所以改成**按网格自己的边界环封**：切完以后网格上还剩几个洞就封几个，
 * 天然闭合。
 */
function boundaryLoops(idx) {
  const seen = new Map()
  for (let i = 0; i < idx.length; i += 3) {
    const tri = [idx[i], idx[i + 1], idx[i + 2]]
    for (let k = 0; k < 3; k++) {
      const a = tri[k]
      const b = tri[(k + 1) % 3]
      const key = a < b ? `${a}_${b}` : `${b}_${a}`
      const rec = seen.get(key)
      if (rec) rec.count++
      else seen.set(key, { a, b, count: 1 })
    }
  }
  const next = new Map()
  for (const rec of seen.values()) {
    if (rec.count !== 1) continue
    if (!next.has(rec.a)) next.set(rec.a, [])
    next.get(rec.a).push(rec.b)
  }
  const loops = []
  const visited = new Set()
  for (const start of next.keys()) {
    if (visited.has(start)) continue
    const loop = [start]
    visited.add(start)
    let cur = (next.get(start) ?? [])[0]
    while (cur !== undefined && cur !== start && !visited.has(cur)) {
      visited.add(cur)
      loop.push(cur)
      const outs = next.get(cur) ?? []
      cur = outs.find((v) => !visited.has(v))
    }
    if (loop.length >= 3) loops.push(loop)
  }
  return loops
}

/**
 * 给一个环补一个中心顶点，扇形封死。
 *
 * 扇心必须新造一个顶点，不能拿环上某个点当扇心：鞋口的环不是凸的，从环上一点扇形会把
 * 面折到外面去、还留缺口。中心点取环心的位置，属性取环上顶点的平均（蒙皮骨取环上第一个，
 * 整圈都在脚踝一带，用哪一根都一样），delta 取平均，人物调体重时盖子跟着鞋口一起动。
 */
let caps = 0
let capTriangles = 0
for (const loop of doCap ? boundaryLoops(index) : []) {
  const n = loop.length
  let cx = 0
  let cy = 0
  let cz = 0
  let uu = 0
  let vv = 0
  let ax = 0
  let ay = 0
  let az = 0
  for (let i = 0; i < n; i++) {
    const v = loop[i]
    cx += POS[v * 3]
    cy += POS[v * 3 + 1]
    cz += POS[v * 3 + 2]
    uu += UV[v * 2]
    vv += UV[v * 2 + 1]
    // Newell 法线：环的朝向
    const w = loop[(i + 1) % n]
    ax += (POS[v * 3 + 1] - POS[w * 3 + 1]) * (POS[v * 3 + 2] + POS[w * 3 + 2])
    ay += (POS[v * 3 + 2] - POS[w * 3 + 2]) * (POS[v * 3] + POS[w * 3])
    az += (POS[v * 3] - POS[w * 3]) * (POS[v * 3 + 1] + POS[w * 3 + 1])
  }
  cx /= n
  cy /= n
  cz /= n
  uu /= n
  vv /= n
  // 鞋的开口一律朝上：法线翻到 +Y，免得盖子被当成朝下、从上面看是背面
  let len = Math.hypot(ax, ay, az)
  if (len < 1e-9) {
    ax = 0
    ay = 1
    az = 0
    len = 1
  } else if (ay < 0) {
    ax = -ax
    ay = -ay
    az = -az
  }

  const c = verts++
  POS.push(cx, cy, cz)
  NRM.push(ax / len, ay / len, az / len)
  UV.push(uu, vv)
  const src = loop[0]
  for (let k = 0; k < 4; k++) {
    JNT.push(JNT[src * 4 + k])
    WGT.push(WGT[src * 4 + k])
  }
  for (const m of MORPH) {
    let dx = 0
    let dy = 0
    let dz = 0
    for (const v of loop) {
      dx += m[v * 3]
      dy += m[v * 3 + 1]
      dz += m[v * 3 + 2]
    }
    m.push(dx / n, dy / n, dz / n)
  }

  for (let i = 0; i < n; i++) {
    const a = loop[i]
    const b = loop[(i + 1) % n]
    index.push(c, a, b)
    capTriangles++
  }
  caps++
}

// ---- ③.5 压掉切筒留下的孤立顶点 ----
/**
 * 切掉鞋筒以后，切口以上那些顶点没人引用了。留着不会画出来，但 POSITION 的包围盒
 * 仍然是原来那么高——资产测试量「鞋口最高点」就会量到一根不存在的柱子，
 * 后面的改动也容易误判。这里按实际用到的顶点重排一遍，所有属性与 delta 一起搬。
 */
{
  const used = new Uint8Array(verts)
  for (const v of index) used[v] = 1
  const remap = new Int32Array(verts).fill(-1)
  let kept = 0
  for (let v = 0; v < verts; v++) if (used[v]) remap[v] = kept++
  const POS2 = []
  const NRM2 = []
  const UV2 = []
  const JNT2 = []
  const WGT2 = []
  const MORPH2 = MORPH.map(() => [])
  for (let v = 0; v < verts; v++) {
    if (remap[v] < 0) continue
    POS2.push(POS[v * 3], POS[v * 3 + 1], POS[v * 3 + 2])
    NRM2.push(NRM[v * 3], NRM[v * 3 + 1], NRM[v * 3 + 2])
    UV2.push(UV[v * 2], UV[v * 2 + 1])
    for (let k = 0; k < 4; k++) {
      JNT2.push(JNT[v * 4 + k])
      WGT2.push(WGT[v * 4 + k])
    }
    for (let i = 0; i < MORPH.length; i++) {
      MORPH2[i].push(MORPH[i][v * 3], MORPH[i][v * 3 + 1], MORPH[i][v * 3 + 2])
    }
  }
  for (let i = 0; i < index.length; i++) index[i] = remap[index[i]]
  POS.length = 0
  POS.push(...POS2)
  NRM.length = 0
  NRM.push(...NRM2)
  UV.length = 0
  UV.push(...UV2)
  JNT.length = 0
  JNT.push(...JNT2)
  WGT.length = 0
  WGT.push(...WGT2)
  MORPH.length = 0
  for (const m of MORPH2) MORPH.push(m)
  verts = kept
}

// ---- ④ 写回 ----
function setAttr(name, array, comps, type) {
  const old = prim.getAttribute(name)
  const acc = old ?? doc.createAccessor()
  acc.setType(type).setArray(array).setBuffer(buffer)
  // 换成浮点以后必须去掉归一化标记：three 的 GLTFLoader 遇到「归一化 + FLOAT」直接抛
  // Unsupported normalized accessor component type，整件加载失败
  acc.setNormalized(false)
  if (!old) prim.setAttribute(name, acc)
}
// POSITION / NORMAL / TEXCOORD_0 / WEIGHTS_0 是浮点；JOINTS_0 沿用原分量类型（Uint8 或 Uint16）
setAttr('POSITION', new Float32Array(POS), 3, 'VEC3')
setAttr('NORMAL', new Float32Array(NRM), 3, 'VEC3')
setAttr('TEXCOORD_0', new Float32Array(UV), 2, 'VEC2')
setAttr('WEIGHTS_0', new Float32Array(WGT), 4, 'VEC4')
const jointsType = prim.getAttribute('JOINTS_0').getArray() instanceof Uint8Array ? Uint8Array : Uint16Array
setAttr('JOINTS_0', new jointsType(JNT), 4, 'VEC4')
targets.forEach((t, i) => {
  const acc = t.getAttribute('POSITION')
  acc.setArray(new Float32Array(MORPH[i])).setBuffer(buffer)
  acc.setNormalized(false)
})

const idxAcc = prim.getIndices() ?? doc.createAccessor()
idxAcc.setType('SCALAR').setArray(new Uint32Array(index)).setBuffer(buffer)
prim.setIndices(idxAcc)

await io.write(output, doc)

let yMin = Infinity
let yMax = -Infinity
for (let i = 0; i < verts; i++) {
  yMin = Math.min(yMin, POS[i * 3 + 1])
  yMax = Math.max(yMax, POS[i * 3 + 1])
}
console.log(
  `${output}: verts=${verts} tris=${index.length / 3} y[${yMin.toFixed(3)},${yMax.toFixed(3)}] ` +
    `切口 ${collar.toFixed(3)} / 切到 ${cutFaces} 面 / 封口 ${caps} 环 ${capTriangles} 面 / ` +
    `拉筒 ${shaftMoved} 点 / 改底 ${soleMoved} 点`,
)
