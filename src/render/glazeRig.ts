import * as THREE from 'three'
import type { GlazeLayer } from '../game/types'
import { parseHex } from '../sim/color'
import { fire } from '../sim/fire'
import {
  BARE_ID,
  GLAZES,
  eraseDab,
  eraseStroke,
  paintDab,
  paintStroke,
  type Brush,
} from '../sim/glaze'
import { canvasPixelOfUv } from './glazeSurface'
import type { PaintTarget, PartRig } from './parts'
import type { Studio } from './studio'

/**
 * 上釉的渲染层：一张 UV 画布 + 每个部位一层「釉面网格」。
 *
 * - 釉面网格是部位主网格的子对象，共享几何、索引与 morph 权重数组——滑杆改形后釉层跟着变，不用重新烘焙。
 * - 画布是「生釉」的样子：有釉的像素不透明，露出釉色；露胎像素全透明，看到下面的泥胎。
 * - 入窑不重画几何，只把 fire() 的结果贴到同一组网格上：生釉色换成烧成色，露胎换成陶泥熏褐。
 * - 数据真相始终是 `GlazeLayer`（釉种 + 厚度两张字节图），画布只是它的显示。
 */
export interface GlazeRig {
  readonly layer: GlazeLayer
  /** 部位主网格 + UV 密度：算笔刷世界半径用 */
  readonly targets: readonly PaintTarget[]
  /** 一笔开始：这一笔覆盖到的像素只加一层（刷新快慢不影响厚度） */
  beginStroke(): void
  endStroke(): void
  paintDot(u: number, v: number, glazeId: number, uvRadius: number): void
  paintLine(from: { u: number; v: number }, to: { u: number; v: number }, glazeId: number, uvRadius: number): void
  eraseDot(u: number, v: number, uvRadius: number): void
  eraseLine(from: { u: number; v: number }, to: { u: number; v: number }, uvRadius: number): void
  /** 清空整块坯（全部回到露胎） */
  clear(): void
  /** 笔刷光标：贴在命中点、沿法线摆正、直径按 UV 密度换算成世界尺寸 */
  setCursor(target: PaintTarget, point: THREE.Vector3, normal: THREE.Vector3, uvRadius: number): void
  hideCursor(): void
  /** 入窑 / 退回生釉 */
  setFired(on: boolean): void
  dispose(): void
}

const Z = new THREE.Vector3(0, 0, 1)
const SCALE = new THREE.Vector3()

export function createGlazeRig(opts: { studio: Studio; parts: PartRig; layer: GlazeLayer }): GlazeRig {
  const { layer } = opts
  const W = layer.width
  const H = layer.height

  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('取不到 2d 画布上下文')
  const image = ctx.createImageData(W, H)

  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = false

  const material = new THREE.MeshStandardMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    roughness: 0.25,
    metalness: 0.02,
    // 釉层贴在与皮肤同一位置：往里推一点，避免 z-fighting 出现闪斑
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.FrontSide,
  })

  const rawById = new Map<number, { r: number; g: number; b: number }>(GLAZES.map((g) => [g.id, parseHex(g.raw)]))

  // 每个部位挂一层釉面网格，权重数组与主网格共享
  const overlays: THREE.Mesh[] = []
  const targets = opts.parts.paintTargets()
  for (const target of targets) {
    const mesh = new THREE.Mesh(target.geometry, material)
    mesh.morphTargetDictionary = target.mesh.morphTargetDictionary
    mesh.morphTargetInfluences = target.mesh.morphTargetInfluences
    mesh.castShadow = false
    mesh.receiveShadow = true
    mesh.renderOrder = 2
    target.mesh.add(mesh)
    overlays.push(mesh)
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
  let firedTexture: THREE.CanvasTexture | null = null

  /** 把釉层数组里某个像素写到画布缓存。露胎 = 透明。 */
  function writePixel(i: number): void {
    const o = i * 4
    const c = rawById.get(layer.glazeIds[i])
    if (!c) {
      image.data[o + 3] = 0
      return
    }
    image.data[o] = c.r
    image.data[o + 1] = c.g
    image.data[o + 2] = c.b
    image.data[o + 3] = 255
  }

  /** 只重画一块矩形并把这块交给 GPU（整张 1024² 每次重传太贵）。 */
  function flush(x0: number, y0: number, x1: number, y1: number): void {
    const ax = Math.max(0, Math.min(W - 1, Math.floor(x0)))
    const ay = Math.max(0, Math.min(H - 1, Math.floor(y0)))
    const bx = Math.max(0, Math.min(W - 1, Math.ceil(x1)))
    const by = Math.max(0, Math.min(H - 1, Math.ceil(y1)))
    if (bx < ax || by < ay) return
    for (let py = ay; py <= by; py++) {
      for (let px = ax; px <= bx; px++) writePixel(py * W + px)
    }
    ctx!.putImageData(image, 0, 0, ax, ay, bx - ax + 1, by - ay + 1)
    texture.needsUpdate = true
  }

  function pixel(u: number, v: number, uvRadius: number): { x: number; y: number; r: number } {
    const p = canvasPixelOfUv(u, v, W, H)
    return { x: p.x, y: p.y, r: uvRadius * W }
  }

  function brushAt(u: number, v: number, uvRadius: number): Brush {
    const p = pixel(u, v, uvRadius)
    return { x: p.x, y: p.y, radius: p.r }
  }

  function boxOf(a: { x: number; y: number }, b: { x: number; y: number }, r: number) {
    return {
      x0: Math.min(a.x, b.x) - r - 1,
      y0: Math.min(a.y, b.y) - r - 1,
      x1: Math.max(a.x, b.x) + r + 1,
      y1: Math.max(a.y, b.y) + r + 1,
    }
  }

  function rebuild(): void {
    flush(0, 0, W - 1, H - 1)
  }

  rebuild()

  return {
    layer,
    targets,
    beginStroke() {
      strokeSeen = new Set<number>()
    },
    endStroke() {
      strokeSeen = null
    },
    paintDot(u, v, glazeId, uvRadius) {
      const dab = { ...brushAt(u, v, uvRadius), glazeId }
      paintDab(layer, dab, strokeSeen ?? undefined)
      const box = boxOf(dab, dab, dab.radius)
      flush(box.x0, box.y0, box.x1, box.y1)
    },
    paintLine(from, to, glazeId, uvRadius) {
      const a = { ...brushAt(from.u, from.v, uvRadius), glazeId }
      const b = { ...brushAt(to.u, to.v, uvRadius), glazeId }
      paintStroke(layer, a, b, strokeSeen ?? undefined)
      const box = boxOf(a, b, Math.max(a.radius, b.radius))
      flush(box.x0, box.y0, box.x1, box.y1)
    },
    eraseDot(u, v, uvRadius) {
      const dab = brushAt(u, v, uvRadius)
      eraseDab(layer, dab, strokeSeen ?? undefined)
      const box = boxOf(dab, dab, dab.radius)
      flush(box.x0, box.y0, box.x1, box.y1)
    },
    eraseLine(from, to, uvRadius) {
      const a = brushAt(from.u, from.v, uvRadius)
      const b = brushAt(to.u, to.v, uvRadius)
      eraseStroke(layer, a, b, strokeSeen ?? undefined)
      const box = boxOf(a, b, Math.max(a.radius, b.radius))
      flush(box.x0, box.y0, box.x1, box.y1)
    },
    clear() {
      layer.glazeIds.fill(BARE_ID)
      layer.thickness.fill(0)
      rebuild()
    },
    setCursor(target, point, normal, uvRadius) {
      target.mesh.getWorldScale(SCALE)
      // uvPerUnit 是「UV / 模型单位」，部位又被 holder 缩放：世界半径 = uv 半径 ÷ 密度 × 缩放
      const perUv = Math.max(target.uvPerUnit, 1e-6)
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
      if (on) {
        if (!firedTexture) {
          const baked = fire(layer)
          const c = document.createElement('canvas')
          c.width = baked.width
          c.height = baked.height
          c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(baked.rgba), baked.width, baked.height), 0, 0)
          firedTexture = new THREE.CanvasTexture(c)
          firedTexture.colorSpace = THREE.SRGBColorSpace
          firedTexture.minFilter = THREE.LinearFilter
          firedTexture.generateMipmaps = false
        }
        material.map = firedTexture
        material.transparent = false
        material.depthWrite = true
        material.roughness = 0.38
        material.metalness = 0.02
      } else {
        material.map = texture
        material.transparent = true
        material.depthWrite = false
        material.roughness = 0.25
      }
      material.needsUpdate = true
      if (on) ring.visible = false
    },
    dispose() {
      for (const mesh of overlays) mesh.parent?.remove(mesh)
      opts.studio.scene.remove(ring)
      ring.geometry.dispose()
      ;(ring.material as THREE.Material).dispose()
      material.dispose()
      texture.dispose()
      firedTexture?.dispose()
    },
  }
}
