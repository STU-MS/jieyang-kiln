import data from '../data/fire.json'

/**
 * 烧制过场（设计文档 §2.7）：**纯表现，不改任何玩法数据**。
 *
 * 成品色怎么算在建窑那一刻就已经定死了（`sim/fire.ts` 的 `fire()` 是纯函数），
 * 过场只是把「生釉色 → 烧成色」这个切换藏在火光底下：火光把色相搅乱，
 * 火线从脚爬到头顶，火线以下已经是成品色。玩家看到的是「火走过去，颜色变了」。
 *
 * 这里是纯时间轴：给进度，返回这一帧的灯光 / 火线 / 白光，不碰 Three.js、不碰 DOM。
 */
export const FIRING_MS: number = data.durationMs

/** 节拍（过场进度的归一值），渲染层与测试都从这张表读，不各写一份。 */
export const FIRING_BEATS = {
  dim: data.beats.dim,
  ignite: data.beats.ignite,
  climb: data.beats.climb,
  openStart: data.beats.openStart,
} as const

/** 这一帧的光照与颜色参数，渲染层照着调，不再自己算曲线。 */
export interface FiringLook {
  /** 房间主光 / 补光 / 环境光的保留比例：1 = 原样，dimAmbient = 最暗。 */
  readonly ambient: number
  /** 火光 0–1（乘数据表里的峰值强度与闪烁）。 */
  readonly firelight: number
  /** 火线的世界高度（米）。低于它的像素显示烧成色，高于它的还是生釉色。 */
  readonly front: number
  /** 开窑白光 0–1。 */
  readonly open: number
  /** 暗角 0–1：把所有注意力收到坯体上。 */
  readonly vignette: number
  /** 过场是否已到终态。 */
  readonly done: boolean
}

export interface FiringBounds {
  /** 坯体最低点（世界 Y，米） */
  readonly foot: number
  /** 坯体最高点（世界 Y，米） */
  readonly head: number
}

const AMBIENT_MIN: number = data.dimAmbient
const FRONT_POWER: number = data.front.power
const OVERSHOOT: number = data.front.overshoot
/** 白光在开窑那一段里达到峰值的时刻（段内比例），之后就退下去让成品能被看清 */
const OPEN_PEAK_AT: number = data.open.peakAt

const clamp01 = (v: number): number => Math.min(Math.max(v, 0), 1)

/** 0–1 的平滑起落：过场的每一段都用它，避免线性插值的「机械感」。 */
const smooth = (u: number): number => u * u * (3 - 2 * u)

/** 进度落在 [from, to] 里的比例，夹取到 0–1。 */
function segment(p: number, from: number, to: number): number {
  return clamp01((p - from) / Math.max(to - from, 1e-6))
}

/**
 * 过场进度 t（0–1）对应的这一帧。
 * 火线在点火段之前停在脚底以下——颜色必须在火真正烧到坯体时才开始变，
 * 否则「点火」那一段就已经烧成，火线就没有意义了。
 */
export function firingLook(t: number, bounds: FiringBounds): FiringLook {
  const p = clamp01(t)
  const foot = Math.min(bounds.foot, bounds.head)
  const head = Math.max(bounds.foot, bounds.head)

  // 三段曲线：压暗兜到底、点火从 0 到满、熄灭从满到 0、开窑从 0 到满
  const dim = smooth(segment(p, 0, FIRING_BEATS.dim))
  const ignite = smooth(segment(p, FIRING_BEATS.dim, FIRING_BEATS.ignite))
  const climb = segment(p, FIRING_BEATS.ignite, FIRING_BEATS.climb)
  const snuff = smooth(segment(p, FIRING_BEATS.climb, FIRING_BEATS.openStart))
  // 白光不是「越开越亮」到底：冲到顶就把画面交还给成品，否则最后一眼永远看不到烧出来的颜色
  const opening = segment(p, FIRING_BEATS.openStart, 1)
  const open = opening <= OPEN_PEAK_AT
    ? smooth(opening / OPEN_PEAK_AT)
    : 1 - smooth(segment(opening, OPEN_PEAK_AT, 1))
  // 醒过来的进程：单调 0→1，只管房间亮度与暗角。不能用 open——白光冲顶后要退下去，
  // 而房间不能跟着退回黑里。
  const wake = smooth(opening)

  // 火线：开烧前在脚底以下半米（怎么算都不会有像素被判为已烧），
  // 爬升段按 u^power 加速（火往上舔得快），段末越过头顶 OVERSHOOT 米。
  const front = climb <= 0 ? foot - 0.5 : foot + (head + OVERSHOOT - foot) * Math.pow(climb, FRONT_POWER)

  return {
    ambient: 1 - dim * (1 - AMBIENT_MIN) * (1 - wake),
    firelight: ignite * (1 - snuff),
    front,
    open,
    vignette: dim * (1 - wake),
    done: p >= 1,
  }
}
