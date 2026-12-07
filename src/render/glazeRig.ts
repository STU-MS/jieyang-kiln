import * as THREE from 'three'
import fireData from '../data/fire.json'
import type { GlazeLayer, GlazeLayers } from '../game/types'
import { parseHex } from '../sim/color'
import { fire } from '../sim/fire'
import {
  BARE_ID,
  GLAZES,
  GLAZE_CANVAS,
  createLayer,
  eraseDab,
  eraseStroke,
  paintDab,
  paintStroke,
  type Brush,
} from '../sim/glaze'
import { canvasPixelOfUv, uvDensityOf } from './glazeSurface'
import type { OutfitRig } from './outfitRig'
import type { PartRig } from './parts'
import type { Studio } from './studio'

/**
 * ⑥ 上釉的渲染层（issue #31）：**每个可刷目标一张 UV 画布** + 往泥胎材质里注入一层釉。
 *
 * 为什么不是一张图：身体四块共用全身图集，但衣服是独立资产、UV 各是一张图。
 * 合成一张会串色（实测：刷裤腿会在额头发际出现一道青边），所以按目标分开：
 * `body`（头/身/臂/腿共用）、`top`、`bottom`、`outerwear` 各一张。
 *
 * 为什么不叠网格：人物与衣服都是蒙皮网格，克隆一层要自己解绑骨、摆位、处理 z-fighting，
 * 稍有不慎就错位。这里直接改材质——片元着色器按同一套 UV 采样釉层贴图，
 * 有釉的像素混上去，露胎保持透明；摆位、蒙皮、姿势、换装全部沿用原来那套。
 *
 * 数据真相仍是 `GlazeLayers`；画布只是它的显示。入窑只换采样到的贴图。
 */
export interface GlazeRig {
  /** 保存用：每个目标一张图（只含已创建的目标） */
  readonly layers: GlazeLayers
  /** 可刷网格：身体四块 + 当前穿着的衣服（头发不参与） */
  readonly targets: readonly THREE.Mesh[]
  beginStroke(): void
  endStroke(): void
  paintDot(u: number, v: number, glazeId: number, uvRadius: number): void
  paintLine(from: { u: number; v: number }, to: { u: number; v: number }, glazeId: number, uvRadius: number): void
  eraseDot(u: number, v: number, uvRadius: number): void
  eraseLine(from: { u: number; v: number }, to: { u: number; v: number }, uvRadius: number): void
  clear(): void
  /** 当前笔刷落在哪个目标上：拖拽跨目标时切图 */
  beginOn(mesh: THREE.Mesh): void
  /** 某个网格对应的釉层目标 key（'body' / 'top' / …） */
  keyOf(mesh: THREE.Mesh): string
  /** 命中点落在哪个子块上（'arms_l' / 'arms_r' …），用来提示与填色 */
  labelAt(mesh: THREE.Mesh, u: number, v: number): string | null
  /** 落笔前拍一张快照，供撤销用（只拷这一张图的字节） */
  snapshot(mesh: THREE.Mesh): { key: string; ids: Uint8Array; thickness: Uint8Array } | null
  /** 撤销：把快照写回去并重绘 */
  restore(snapshot: { key: string; ids: Uint8Array; thickness: Uint8Array }): void
  /** 油漆桶：把点中的块填成一种釉（BARE_ID = 擦回露胎） */
  fillAt(mesh: THREE.Mesh, u: number, v: number, glazeId: number): void
  setCursor(mesh: THREE.Mesh, point: THREE.Vector3, normal: THREE.Vector3, uvRadius: number): void
  hideCursor(): void
  /**
   * ⑦ 烧制过场的起点：先把成品贴图烧好（不切换显示），火线放到坯体下方。
   * 过场期间由 setFireFront 逐帧推进，火线以下的像素已经是烧成色。
   */
  beginFiring(): void
  /** 火线的世界高度（米）：低于它的像素显示烧成色，高于它的仍是生釉色。 */
  setFireFront(y: number): void
  /** 直接切终态（减少动态效果 / 不开过场）：整尊一次性烧成。 */
  setFired(on: boolean): void
  dispose(): void
}

const Z = new THREE.Vector3(0, 0, 1)
const SCALE = new THREE.Vector3()

/** 把位置 / UV 摊平成普通数组：GLTF 的 UV 可能是交错缓冲，不能按 stride 直接下标。 */
function flatSurface(geo: THREE.BufferGeometry): { position: Float32Array; uv: Float32Array } {
  const pos = geo.attributes.position
  const uv = geo.attributes.uv
  const index = geo.index
  if (!pos || !uv || !index) throw new Error('釉面需要带 UV 与索引的网格')
  const position = new Float32Array(pos.count * 3)
  const uvs = new Float32Array(pos.count * 2)
  for (let i = 0; i < pos.count; i++) {
    position[i * 3] = pos.getX(i)
    position[i * 3 + 1] = pos.getY(i)
    position[i * 3 + 2] = pos.getZ(i)
    uvs[i * 2] = uv.getX(i)
    uvs[i * 2 + 1] = uv.getY(i)
  }
  return { position, uv: uvs }
}

const PATCHED = new WeakMap<THREE.Material, THREE.Material['onBeforeCompile']>()

interface Channel {
  readonly key: string
  readonly layer: GlazeLayer
  readonly canvas: HTMLCanvasElement
  readonly ctx: CanvasRenderingContext2D
  readonly image: ImageData
  readonly texture: THREE.CanvasTexture
  readonly uniform: THREE.IUniform<THREE.Texture>
  /** 成品贴图（懒烧）：过场开始才生成，之前指向生釉贴图占位 */
  readonly firedUniform: THREE.IUniform<THREE.Texture>
  fired: THREE.CanvasTexture | null
}

export function createGlazeRig(opts: {
  studio: Studio
  parts: PartRig
  outfit: OutfitRig | null
  layers: GlazeLayers
}): GlazeRig {
  const rawById = new Map<number, { r: number; g: number; b: number }>(GLAZES.map((g) => [g.id, parseHex(g.raw)]))
  const channels = new Map<string, Channel>()

  // 火线：所有目标共用同一份 uniform 对象，改一处全跟着走。
  // 默认在坯体下方 1000 m，等价于「一个像素都不算烧成」，与注入前行为一致。
  const UNSET_FRONT = -1000
  const FIRE_EDGE: number = fireData.front.edge
  const fireFront: THREE.IUniform<number> = { value: UNSET_FRONT }
  const fireEdge: THREE.IUniform<number> = { value: FIRE_EDGE }
  // 火线要自己发光：只靠换颜色的话，在火光把色相搅乱的那几秒里根本看不出有一条线在爬
  const fireGlow: THREE.IUniform<THREE.Color> = {
    value: new THREE.Color(fireData.front.glow.color).multiplyScalar(fireData.front.glow.strength),
  }
  const fireGlowWidth: THREE.IUniform<number> = { value: fireData.front.glow.width }

  interface Target {
    /** 上色目标 id：'head' / 'arms_l' / 'top' … */
    readonly key: string
    /** 釉层图挂在哪个 key 上（左右手臂共用一张 'arms'） */
    readonly layerKey: string
    readonly mesh: THREE.Mesh
    /** 左/右这类子块用 UV 掩码限制填充范围；整块为 null */
    readonly mask: Uint8Array | null
  }
  const targets: Target[] = []

  /** 把一块部位的三角形按骨骼左右分成两张 UV 掩码（这样左右手臂能分开上色）。 */
  function sideMasks(mesh: THREE.Mesh, skeleton: THREE.Skeleton, W: number, H: number): { left: Uint8Array; right: Uint8Array } {
    const geo = mesh.geometry as THREE.BufferGeometry
    const index = geo.index
    const skinIndex = geo.attributes.skinIndex
    const skinWeight = geo.attributes.skinWeight
    const uv = geo.attributes.uv
    const pos = geo.attributes.position
    const left = new Uint8Array(W * H)
    const right = new Uint8Array(W * H)
    if (!index || !skinIndex || !skinWeight || !uv) return { left, right }
    const names = skeleton.bones.map((b) => b.name)
    // 顶点 → 主导骨的左右（1 = 左, -1 = 右, 0 = 中线/不参与）
    const side = new Int8Array(pos.count)
    for (let v = 0; v < pos.count; v++) {
      let best = -1
      let bw = -1
      for (let k = 0; k < 4; k++) {
        const w = skinWeight.getComponent(v, k)
        if (w > bw) {
          bw = w
          best = skinIndex.getComponent(v, k)
        }
      }
      const name = best >= 0 ? names[best] : ''
      side[v] = name.endsWith('_l') ? 1 : name.endsWith('_r') ? -1 : 0
    }
    const idx = index.array
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t]
      const b = idx[t + 1]
      const c = idx[t + 2]
      const s = side[a]
      if (s === 0 || side[b] !== s || side[c] !== s) continue
      const mask = s === 1 ? left : right
      // 与 canvasPixelOfUv 同一套坐标：v 轴翻过来
      const ax = uv.getX(a) * W
      const ay = (1 - uv.getY(a)) * H
      const bx = uv.getX(b) * W
      const by = (1 - uv.getY(b)) * H
      const cx = uv.getX(c) * W
      const cy = (1 - uv.getY(c)) * H
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)))
      const x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx)))
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)))
      const y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy)))
      const d = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
      if (Math.abs(d) < 1e-9) continue
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          const qx = px + 0.5
          const qy = py + 0.5
          const w1 = ((bx - qx) * (cy - qy) - (cx - qx) * (by - qy)) / d
          const w2 = ((cx - qx) * (ay - qy) - (ax - qx) * (cy - qy)) / d
          if (w1 >= -1e-9 && w2 >= -1e-9 && w1 + w2 <= 1 + 1e-9) mask[py * W + px] = 1
        }
      }
    }
    return { left, right }
  }

  const skeleton = opts.parts.figureSkin()?.skeleton ?? null
  const W = 1024
  const H = 1024
  const layerOf = new WeakMap<THREE.Object3D, string>()

  // 每个可上色块一条目标：头 / 躯干 / 左右手臂 / 左右腿 / 各衣服分件
  for (const part of ['head', 'body', 'arms', 'legs'] as const) {
    const mesh = opts.parts.figurePart(part)
    if (!mesh) continue
    if ((part === 'arms' || part === 'legs') && skeleton) {
      const { left, right } = sideMasks(mesh, skeleton, W, H)
      targets.push({ key: `${part}_l`, layerKey: part, mesh, mask: left })
      targets.push({ key: `${part}_r`, layerKey: part, mesh, mask: right })
    } else {
      targets.push({ key: part, layerKey: part, mesh, mask: null })
    }
    layerOf.set(mesh, part)
  }
  if (opts.outfit) {
    // 头发不参与：发壳是独立资产、UV 不在这些图集上
    for (const { slot, mesh } of opts.outfit.wornMeshes()) {
      if (slot === 'hair') continue
      targets.push({ key: slot, layerKey: slot, mesh, mask: null })
      layerOf.set(mesh, slot)
    }
  }

  function channelOf(key: string): Channel {
    const hit = channels.get(key)
    if (hit) return hit
    const layer = opts.layers[key] ?? createLayer()
    const canvas = document.createElement('canvas')
    canvas.width = layer.width
    canvas.height = layer.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('取不到 2d 画布上下文')
    const image = ctx.createImageData(layer.width, layer.height)
    const texture = new THREE.CanvasTexture(canvas)
    texture.colorSpace = THREE.SRGBColorSpace
    texture.minFilter = THREE.LinearFilter
    texture.magFilter = THREE.LinearFilter
    texture.generateMipmaps = false
    const ch: Channel = {
      key,
      layer,
      canvas,
      ctx,
      image,
      texture,
      uniform: { value: texture },
      firedUniform: { value: texture },
      fired: null,
    }
    channels.set(key, ch)
    // 记回保存用的 map：懒创建的目标也要能被 hasPaint / setGlaze 看见
    opts.layers[key] = layer
    rebuild(ch)
    return ch
  }

  /** 把釉层数组里某个像素写到画布缓存。露胎 = 透明。 */
  function writePixel(ch: Channel, i: number): void {
    const o = i * 4
    const c = rawById.get(ch.layer.glazeIds[i])
    if (!c) {
      ch.image.data[o + 3] = 0
      return
    }
    ch.image.data[o] = c.r
    ch.image.data[o + 1] = c.g
    ch.image.data[o + 2] = c.b
    ch.image.data[o + 3] = 255
  }

  function flush(ch: Channel, x0: number, y0: number, x1: number, y1: number): void {
    const W = ch.layer.width
    const H = ch.layer.height
    const ax = Math.max(0, Math.min(W - 1, Math.floor(x0)))
    const ay = Math.max(0, Math.min(H - 1, Math.floor(y0)))
    const bx = Math.max(0, Math.min(W - 1, Math.ceil(x1)))
    const by = Math.max(0, Math.min(H - 1, Math.ceil(y1)))
    if (bx < ax || by < ay) return
    for (let py = ay; py <= by; py++) {
      for (let px = ax; px <= bx; px++) writePixel(ch, py * W + px)
    }
    ch.ctx.putImageData(ch.image, 0, 0, ax, ay, bx - ax + 1, by - ay + 1)
    ch.texture.needsUpdate = true
  }

  function rebuild(ch: Channel): void {
    flush(ch, 0, 0, ch.layer.width - 1, ch.layer.height - 1)
  }

  /**
   * 懒烧：成品贴图在「入窑」那一刻才生成。`fire()` 是纯函数，所以成品不用落盘。
   * 烧好像素写进一张独立画布，与生釉贴图并存——过场要逐帧在两者之间插值。
   */
  function bakeFired(): void {
    for (const ch of channels.values()) {
      if (!ch.fired) {
        const baked = fire(ch.layer)
        const c = document.createElement('canvas')
        c.width = baked.width
        c.height = baked.height
        c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(baked.rgba), baked.width, baked.height), 0, 0)
        ch.fired = new THREE.CanvasTexture(c)
        ch.fired.colorSpace = THREE.SRGBColorSpace
        ch.fired.minFilter = THREE.LinearFilter
        ch.fired.generateMipmaps = false
      }
      ch.firedUniform.value = ch.fired
    }
  }

  // ── 注入材质：每个可刷网格一份材质（衣服在 outfitRig 里已按件克隆） ──
  const patchedMeshes = new Set<THREE.Mesh>()
  for (const target of targets) {
    const { mesh, layerKey } = target
    if (patchedMeshes.has(mesh)) continue
    patchedMeshes.add(mesh)
    const ch = channelOf(layerKey)
    const mat = mesh.material as THREE.MeshStandardMaterial
    if (!mat || PATCHED.has(mat)) continue
    const prev = mat.onBeforeCompile
    mat.onBeforeCompile = (shader, renderer) => {
      prev?.call(mat, shader, renderer)
      shader.uniforms.uGlazeMap = ch.uniform
      shader.uniforms.uFiredMap = ch.firedUniform
      shader.uniforms.uFireFront = fireFront
      shader.uniforms.uFireEdge = fireEdge
      shader.uniforms.uFireGlow = fireGlow
      shader.uniforms.uFireGlowWidth = fireGlowWidth
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vGlazeUv;\nvarying float vFireY;')
        .replace('#include <uv_vertex>', '#include <uv_vertex>\nvGlazeUv = uv;')
        // 火线按世界高度推进：蒙皮 / morph 之后才是身体真正的世界高度，
        // 所以必须取 project_vertex 之前的 transformed（此时已被 skinning_vertex 改写过）。
        .replace('#include <project_vertex>', 'vFireY = ( modelMatrix * vec4( transformed, 1.0 ) ).y;\n#include <project_vertex>')
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           uniform sampler2D uGlazeMap;
           uniform sampler2D uFiredMap;
           uniform float uFireFront;
           uniform float uFireEdge;
           uniform vec3 uFireGlow;
           uniform float uFireGlowWidth;
           varying vec2 vGlazeUv;
           varying float vFireY;`,
        )
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
           vec4 glaze = texture2D( uGlazeMap, vGlazeUv );
           vec4 baked = texture2D( uFiredMap, vGlazeUv );
           vec3 raw = mix( diffuseColor.rgb, glaze.rgb, glaze.a );
           // 火线以下 = 已烧成；过火的一瞬间用 edge 做一段过渡，避免锯齿边
           float burnt = 1.0 - smoothstep( uFireFront - uFireEdge, uFireFront + uFireEdge, vFireY );
           diffuseColor.rgb = mix( raw, baked.rgb, burnt );`,
        )
        // 釉面比泥胎亮：有釉的像素压粗糙度，看起来才像一层釉而不是颜料
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
           float glazeSheen = texture2D( uGlazeMap, vGlazeUv ).a;
           roughnessFactor = mix( roughnessFactor, 0.18, glazeSheen );`,
        )
        // 火线自己发光：不参与光照，直接加到自发光项上，所以房间压得再暗也看得见它在爬
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
           float fireBand = ( vFireY - uFireFront ) / max( uFireEdge * uFireGlowWidth, 1e-4 );
           totalEmissiveRadiance += uFireGlow * exp( -fireBand * fireBand );`,
        )
    }
    mat.needsUpdate = true
    PATCHED.set(mat, prev)
    
  }

  const density = new Map<THREE.Mesh, number>()
  for (const mesh of patchedMeshes) {
    try {
      const { position, uv } = flatSurface(mesh.geometry as THREE.BufferGeometry)
      density.set(mesh, uvDensityOf(uv, position, (mesh.geometry as THREE.BufferGeometry).index!.array as ArrayLike<number>))
    } catch (err) {
      console.error('[glaze] UV 密度算不出来', err)
      density.set(mesh, 0.6)
    }
  }

  // 笔刷光标：一圈白线，压在坯体表面
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.92, 1, 48),
    new THREE.MeshBasicMaterial({ color: '#f8f1e6', transparent: true, opacity: 0.9, depthTest: false, depthWrite: false }),
  )
  ring.renderOrder = 20
  ring.frustumCulled = false
  ring.visible = false
  opts.studio.scene.add(ring)

  let strokeSeen: Set<number> | null = null
  let active: Channel | null = null

  const channelFor = (mesh: THREE.Mesh): Channel => {
    const key = keyOf(mesh)
    return channelOf(key)
  }

  const keyOf = (mesh: THREE.Mesh): string => layerOf.get(mesh) ?? 'body'

  /** 命中像素落在哪个子块上（左右手臂靠 UV 掩码区分）。 */
  const resolveTarget = (mesh: THREE.Mesh, u: number, v: number): Target | null => {
    const list = targets.filter((t) => t.mesh === mesh)
    if (list.length === 0) return null
    if (list.length === 1) return list[0]
    const p = canvasPixelOfUv(u, v, W, H)
    const px = Math.min(W - 1, Math.max(0, Math.floor(p.x)))
    const py = Math.min(H - 1, Math.max(0, Math.floor(p.y)))
    return list.find((t) => t.mask?.[py * W + px]) ?? list[0]
  }

  function brushAt(u: number, v: number, uvRadius: number): Brush {
    const p = canvasPixelOfUv(u, v, GLAZE_CANVAS, GLAZE_CANVAS)
    return { x: p.x, y: p.y, radius: uvRadius * GLAZE_CANVAS }
  }

  function boxOf(a: { x: number; y: number }, b: { x: number; y: number }, r: number) {
    return {
      x0: Math.min(a.x, b.x) - r - 1,
      y0: Math.min(a.y, b.y) - r - 1,
      x1: Math.max(a.x, b.x) + r + 1,
      y1: Math.max(a.y, b.y) + r + 1,
    }
  }

  return {
    layers: opts.layers,
    targets: [...new Set(targets.map((t) => t.mesh))],
    beginStroke() {
      strokeSeen = new Set<number>()
    },
    beginOn(mesh: THREE.Mesh) {
      active = channelFor(mesh)
      strokeSeen = new Set<number>()
    },
    keyOf,
    labelAt(mesh: THREE.Mesh, u: number, v: number) {
      return resolveTarget(mesh, u, v)?.key ?? null
    },
    snapshot(mesh: THREE.Mesh) {
      const key = keyOf(mesh)
      const ch = channelOf(key)
      return { key, ids: ch.layer.glazeIds.slice(), thickness: ch.layer.thickness.slice() }
    },
    restore(snap) {
      const ch = channelOf(snap.key)
      ch.layer.glazeIds.set(snap.ids)
      ch.layer.thickness.set(snap.thickness)
      rebuild(ch)
    },
    fillAt(mesh: THREE.Mesh, u: number, v: number, glazeId: number) {
      const target = resolveTarget(mesh, u, v)
      if (!target) return
      const ch = channelOf(target.layerKey)
      const mask = target.mask
      const ids = ch.layer.glazeIds
      const th = ch.layer.thickness
      const raw = glazeId === BARE_ID ? null : rawById.get(glazeId)
      // ImageData 是 RGBA 字节序；Uint32 视图一次写一个像素
      const px = raw ? ((255 << 24) | (raw.b << 16) | (raw.g << 8) | raw.r) >>> 0 : 0
      const u32 = new Uint32Array(ch.image.data.buffer)
      for (let i = 0; i < ids.length; i++) {
        if (mask && !mask[i]) continue
        ids[i] = glazeId
        th[i] = glazeId === BARE_ID ? 0 : 1
        u32[i] = px
      }
      ch.ctx.putImageData(ch.image, 0, 0)
      ch.texture.needsUpdate = true
    },
    endStroke() {
      strokeSeen = null
    },
    paintDot(u, v, glazeId, uvRadius) {
      const ch = active ?? channelOf('body')
      const dab = { ...brushAt(u, v, uvRadius), glazeId }
      paintDab(ch.layer, dab, strokeSeen ?? undefined)
      const box = boxOf(dab, dab, dab.radius)
      flush(ch, box.x0, box.y0, box.x1, box.y1)
    },
    paintLine(from, to, glazeId, uvRadius) {
      const ch = active ?? channelOf('body')
      const a = { ...brushAt(from.u, from.v, uvRadius), glazeId }
      const b = { ...brushAt(to.u, to.v, uvRadius), glazeId }
      paintStroke(ch.layer, a, b, strokeSeen ?? undefined)
      const box = boxOf(a, b, Math.max(a.radius, b.radius))
      flush(ch, box.x0, box.y0, box.x1, box.y1)
    },
    eraseDot(u, v, uvRadius) {
      const ch = active ?? channelOf('body')
      const dab = brushAt(u, v, uvRadius)
      eraseDab(ch.layer, dab, strokeSeen ?? undefined)
      const box = boxOf(dab, dab, dab.radius)
      flush(ch, box.x0, box.y0, box.x1, box.y1)
    },
    eraseLine(from, to, uvRadius) {
      const ch = active ?? channelOf('body')
      const a = brushAt(from.u, from.v, uvRadius)
      const b = brushAt(to.u, to.v, uvRadius)
      eraseStroke(ch.layer, a, b, strokeSeen ?? undefined)
      const box = boxOf(a, b, Math.max(a.radius, b.radius))
      flush(ch, box.x0, box.y0, box.x1, box.y1)
    },
    clear() {
      for (const ch of channels.values()) {
        ch.layer.glazeIds.fill(BARE_ID)
        ch.layer.thickness.fill(0)
        rebuild(ch)
      }
    },
    setCursor(mesh, point, normal, uvRadius) {
      mesh.getWorldScale(SCALE)
      const perUv = Math.max(density.get(mesh) ?? 0.6, 1e-6)
      const worldRadius = (uvRadius / perUv) * Math.abs(SCALE.x)
      ring.position.copy(point).addScaledVector(normal, 0.0015)
      ring.quaternion.setFromUnitVectors(Z, normal)
      ring.scale.setScalar(Math.max(worldRadius, 0.0005))
      ring.visible = true
    },
    hideCursor() {
      ring.visible = false
    },
    beginFiring() {
      bakeFired()
      fireFront.value = UNSET_FRONT
    },
    setFireFront(y) {
      fireFront.value = y
    },
    setFired(on) {
      if (on) {
        bakeFired()
        // 火线推到头以上：整尊一次性烧成（减少动态效果时直给终态）
        fireFront.value = 1e6
      } else {
        fireFront.value = UNSET_FRONT
      }
      if (on) ring.visible = false
    },
    dispose() {
      for (const { mesh } of targets) {
        const mat = mesh.material as THREE.MeshStandardMaterial
        const prev = mat ? PATCHED.get(mat) : undefined
        if (!mat || !prev) continue
        // 恢复原来的 onBeforeCompile（泥胎噪声），否则离开上釉阶段材质还想去采样已释放的釉层贴图
        mat.onBeforeCompile = prev
        mat.needsUpdate = true
        PATCHED.delete(mat)
      }
      for (const ch of channels.values()) {
        ch.texture.dispose()
        ch.fired?.dispose()
      }
      opts.studio.scene.remove(ring)
      ring.geometry.dispose()
      ;(ring.material as THREE.Material).dispose()
    },
  }
}
