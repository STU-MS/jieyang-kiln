import * as THREE from 'three'
import data from '../data/fire.json'
import { FIRING_BEATS, FIRING_MS, firingLook, type FiringLook } from '../sim/firing'
import type { GlazeRig } from './glazeRig'
import type { Studio } from './studio'

/**
 * ⑦ 烧制的过场（设计文档 §2.7）：**纯表现，不改玩法数据**。
 *
 * 成品色在上釉阶段就定死了（`sim/fire.ts` 的 `fire()` 是纯函数），这里只做三件事：
 *   ① 压暗房间、点一盏贴地的橘红火——玩家自己把这理解成「进了窑」，于是不用建窑；
 *   ② 让 `GlazeRig` 的火线从脚爬到头顶，火线以下已经是烧成色，色变就藏在火光底下；
 *   ③ 火光熄灭 ⇒ 屏息 ⇒ 白光进来（开窑），这时的颜色是提着火气看到的真实成品色。
 *
 * 资源纪律：火灯、烟精灵、生成的烟贴图全部在过场结束时释放，三点布光的强度必须
 * 还原成进入前的值——过场是一次性的，不是常驻装饰。
 */
export interface FiringOverlays {
  /** 暗角层：透明度跟 look.vignette 走 */
  readonly shade: HTMLElement | null
  /** 开窑白光层：透明度跟 look.open 走 */
  readonly open: HTMLElement | null
}

export interface FiringCutscene {
  /** 停掉并释放全部资源；重复调用安全（正常播完也会走这条路） */
  dispose(): void
}

export interface FiringOptions {
  readonly studio: Studio
  readonly rig: GlazeRig
  /** 坯体在世界里的位置与上下界：火线要按真实身高推进 */
  readonly anchor: { readonly center: THREE.Vector3; readonly foot: number; readonly head: number }
  readonly overlays: FiringOverlays
  /** 过场播放完毕：调用方在这里把釉层切成成品终态并弹结果 */
  readonly onDone: () => void
}

const FIRE = data.fire
const SMOKE = data.smoke
const PUSH = data.cameraPush

const clamp01 = (v: number): number => Math.min(Math.max(v, 0), 1)
const smooth = (u: number): number => u * u * (3 - 2 * u)

/** 一团软圆点当烟：程序生成，不引入贴图资产。 */
function smokeTexture(): THREE.Texture {
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('取不到 2d 画布上下文')
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  g.addColorStop(0, 'rgba(255,255,255,0.9)')
  g.addColorStop(0.45, 'rgba(255,255,255,0.3)')
  g.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, size, size)
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.minFilter = THREE.LinearFilter
  tex.generateMipmaps = false
  return tex
}

export function playFiring(opts: FiringOptions): FiringCutscene {
  const { studio, rig, anchor, overlays, onDone } = opts
  const { key, fill, hemi } = studio.lights
  // 进过场前的亮度：结束时原样还回去，别把工作室留在黑里
  const base = { key: key.intensity, fill: fill.intensity, hemi: hemi.intensity }

  const bounds = { foot: anchor.foot, head: anchor.head }
  const radius = Math.max((bounds.head - bounds.foot) / 2, 0.1)

  // 火光：贴在坯体脚下的一盏点光，不投影（投影要多一张 shadow map，过场不值）
  const fire = new THREE.PointLight(FIRE.color, 0, 0)
  fire.castShadow = false
  fire.position.set(
    anchor.center.x + FIRE.offset.x,
    bounds.foot + FIRE.offset.y,
    anchor.center.z + FIRE.offset.z,
  )
  studio.scene.add(fire)

  // 烟：一团软点，共用一张贴图与一份材质（逐个 opacity 要 18 份材质，不划算）
  const tex = smokeTexture()
  const smokeMat = new THREE.SpriteMaterial({
    map: tex,
    color: SMOKE.color,
    transparent: true,
    opacity: 0,
    depthTest: false,
    depthWrite: false,
  })
  smokeMat.depthTest = false
  const puffs: Array<{ sprite: THREE.Sprite; phase: number; angle: number; size: number }> = []
  for (let i = 0; i < SMOKE.count; i++) {
    const sprite = new THREE.Sprite(smokeMat)
    sprite.visible = false
    sprite.renderOrder = 30
    studio.scene.add(sprite)
    puffs.push({
      sprite,
      // 相位错开：同一时刻有的刚冒头、有的已经升到顶
      phase: (i % SMOKE.count) / SMOKE.count,
      angle: i * 2.39996, // 黄金角：点撒得均匀又不规整
      size: SMOKE.size * (0.6 + ((i * 37) % 11) / 11),
    })
  }

  rig.beginFiring()
  let raf = 0
  let stopped = false
  let pushed = false
  const start = performance.now()

  const release = () => {
    if (stopped) return
    stopped = true
    cancelAnimationFrame(raf)
    studio.scene.remove(fire)
    fire.dispose()
    for (const { sprite } of puffs) studio.scene.remove(sprite)
    // 精灵的 geometry 是 three 内部共用的单例，不能 dispose，只释放材质与贴图
    smokeMat.dispose()
    tex.dispose()
    key.intensity = base.key
    fill.intensity = base.fill
    hemi.intensity = base.hemi
    if (overlays.shade) overlays.shade.style.opacity = '0'
    if (overlays.open) overlays.open.style.opacity = '0'
  }

  const ended = () => {
    release()
    onDone()
  }

  const apply = (look: FiringLook, now: number) => {
    key.intensity = base.key * look.ambient
    fill.intensity = base.fill * look.ambient
    hemi.intensity = base.hemi * look.ambient

    // 闪烁：只抖强度，不抖色，否则看起来像灯坏了
    const flicker = 1 - FIRE.flicker * 0.5 * (1 + Math.sin((now / 1000) * FIRE.flickerHz * Math.PI * 2))
    fire.intensity = look.firelight * FIRE.intensity * flicker
    fire.visible = look.firelight > 0.002

    rig.setFireFront(look.front)

    if (overlays.shade) overlays.shade.style.opacity = look.vignette.toFixed(3)
    if (overlays.open) overlays.open.style.opacity = (look.open * data.open.opacity).toFixed(3)

    // 烟：从火线烧过之后开始冒，白光进来时散掉。冒烟与散烟都跟着火走，不单独定时。
    const rise = smooth(clamp01(((now - start) / FIRING_MS - FIRING_BEATS.climb * 0.85) / (1 - FIRING_BEATS.climb * 0.85)))
    const fade = Math.sin(Math.PI * rise) * SMOKE.opacity
    smokeMat.opacity = fade
    const any = fade > 0.004
    for (const puff of puffs) {
      puff.sprite.visible = any
      if (!any) continue
      const up = clamp01(rise * 1.35 - puff.phase * 0.35)
      puff.sprite.position.set(
        anchor.center.x + Math.cos(puff.angle) * SMOKE.spread * (0.4 + puff.phase),
        bounds.foot + SMOKE.rise * up,
        anchor.center.z + Math.sin(puff.angle) * SMOKE.spread + 0.12,
      )
      const s = puff.size * (0.7 + up * 1.6)
      puff.sprite.scale.set(s, s, 1)
    }

    // 开窑的白光一起，镜头往成品推一点：推的时候画面正被白光盖住，不跳
    if (!pushed && look.open > 0.45) {
      pushed = true
      studio.focusOn(anchor.center, radius * (1 - PUSH), 0.25, 0.45)
    }
  }

  const tick = (now: number) => {
    if (stopped) return
    const t = (now - start) / FIRING_MS
    const look = firingLook(t, bounds)
    apply(look, now)
    if (look.done) {
      ended()
      return
    }
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)

  return {
    dispose: release,
  }
}
