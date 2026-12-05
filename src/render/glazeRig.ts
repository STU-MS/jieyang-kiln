import * as THREE from 'three'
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
  setCursor(mesh: THREE.Mesh, point: THREE.Vector3, normal: THREE.Vector3, uvRadius: number): void
  hideCursor(): void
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
  const targets: Array<{ key: string; mesh: THREE.Mesh }> = []

  const addTarget = (mesh: THREE.Mesh, key: string) => {
    targets.push({ key, mesh })
  }
  for (const part of ['head', 'body', 'arms', 'legs'] as const) {
    const mesh = opts.parts.figurePart(part)
    if (mesh) addTarget(mesh, 'body')
  }
  if (opts.outfit) {
    // 头发不参与：发壳是独立资产、UV 不在这些图集上
    for (const { slot, mesh } of opts.outfit.wornMeshes()) {
      if (slot !== 'hair') addTarget(mesh, slot)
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
    const ch: Channel = { key, layer, canvas, ctx, image, texture, uniform: { value: texture }, fired: null }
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

  // ── 注入材质：每个可刷网格一份材质（衣服在 outfitRig 里已按件克隆） ──
  for (const { key, mesh } of targets) {
    const ch = channelOf(key)
    const mat = mesh.material as THREE.MeshStandardMaterial
    if (!mat || PATCHED.has(mat)) continue
    const prev = mat.onBeforeCompile
    mat.onBeforeCompile = (shader, renderer) => {
      prev?.call(mat, shader, renderer)
      shader.uniforms.uGlazeMap = ch.uniform
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vGlazeUv;')
        .replace('#include <uv_vertex>', '#include <uv_vertex>\nvGlazeUv = uv;')
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uGlazeMap;\nvarying vec2 vGlazeUv;')
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
           vec4 glaze = texture2D( uGlazeMap, vGlazeUv );
           diffuseColor.rgb = mix( diffuseColor.rgb, glaze.rgb, glaze.a );`,
        )
    }
    mat.needsUpdate = true
    PATCHED.set(mat, prev)
    ;(mesh as THREE.Mesh & { userData: { glazeKey?: string } }).userData.glazeKey = key
  }

  const density = new Map<THREE.Mesh, number>()
  for (const { mesh } of targets) {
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
    const key = (mesh as THREE.Mesh & { userData: { glazeKey?: string } }).userData.glazeKey
    return key ? channelOf(key) : channelOf('body')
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
    targets: targets.map((t) => t.mesh),
    beginStroke() {
      strokeSeen = new Set<number>()
    },
    beginOn(mesh: THREE.Mesh) {
      active = channelFor(mesh)
      strokeSeen = new Set<number>()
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
    setFired(on) {
      for (const ch of channels.values()) {
        if (on) {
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
          ch.uniform.value = ch.fired
        } else {
          ch.uniform.value = ch.texture
        }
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
