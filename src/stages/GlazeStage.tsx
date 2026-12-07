import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { f, t } from '../content/text'
import { store, useSession } from '../game/session'
import type { GlazeLayers } from '../game/types'
import { playFiring, type FiringCutscene } from '../render/fireCutscene'
import { brushDefault, brushUvRadius } from '../render/glazeSurface'
import { createGlazeRig, type GlazeRig } from '../render/glazeRig'
import { createOutfitRig, type OutfitRig } from '../render/outfitRig'
import { acquirePartRig } from '../render/partStore'
import { useStudio } from '../render/StudioScene'
import type { Studio } from '../render/studio'
import { swatches } from '../sim/fire'
import { BARE_ID, GLAZES, GLAZE_CANVAS, MAX_LAYERS, isEmpty } from '../sim/glaze'
import { poseOf } from '../sim/pose'
import { morphWeights } from '../sim/shape'
import { PARTS } from '../sim/split'

/**
 * ⑥ 上釉（issue #31）：在合体并摆好姿势、穿好衣服的整身上刷釉。
 *
 * 看到的是生釉色，入窑后才变成烧成色（设计文档 §2.6）。数据真相是会话里的 `s6_glaze`
 * （釉种 + 厚度），画布只是它的显示；每笔结束落盘一次，不在 pointermove 里写 localStorage。
 *
 * 一张画布刷全身：身体四块与衣服共用同一套 MakeHuman UV（见 glazeRig 注释），
 * 所以刷在袍子上的釉，开窑时身体与衣服一起变色。
 *
 * 入窑不是一个瞬间：⑦ 烧制过场（3.4 秒）把「生釉色 → 烧成色」的切换藏在火光底下，
 * 火线从脚爬到头顶，火光灭了再开窑。成品色仍然是 `fire()` 算出来的，过场不参与计算。
 */
export function GlazeStage({ onBack }: { onBack: () => void }) {
  const { session, canSave, discarded } = useSession()
  const [tool, setTool] = useState<number>(GLAZES[0]?.id ?? 1)
  const [size, setSize] = useState<number>(() => brushDefault())
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [fired, setFired] = useState(false)
  const [firing, setFiring] = useState(false)
  const [painted, setPainted] = useState(false)
  const [showResult, setShowResult] = useState(false)
  /** 调试用：URL 带 ?fps 时显示帧率，方便判断刷釉卡在哪 */
  const [showFps] = useState(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('fps'))
  const [fps, setFps] = useState(0)

  const rigRef = useRef<GlazeRig | null>(null)
  const outfitRef = useRef<OutfitRig | null>(null)
  const studioRef = useRef<Studio | null>(null)
  const toolRef = useRef(tool)
  const sizeRef = useRef(size)
  const firedRef = useRef(fired)
  /** 撤销栈：每笔开始前拍一张当前釉层的快照（只拷那一张图的两个字节数组） */
  const undoRef = useRef<Array<{ key: string; ids: Uint8Array; thickness: Uint8Array }>>([])
  const [undoCount, setUndoCount] = useState(0)
  /** 过场句柄：只活一次，开场建、收尾（或卸载）销毁 */
  const cutsceneRef = useRef<FiringCutscene | null>(null)
  /** 过场的启动器：需要 studio / 整身 / 釉层，只有 useStudio 的闭包里拿得到 */
  const startRef = useRef<(() => boolean) | null>(null)
  const shadeRef = useRef<HTMLDivElement>(null)
  const openRef = useRef<HTMLDivElement>(null)

  toolRef.current = tool
  sizeRef.current = size
  firedRef.current = fired

  useEffect(() => {
    if (!ready) return
    rigRef.current?.hideCursor()
  }, [tool, size, ready])

  // ?fps：半秒统计一次帧率
  useEffect(() => {
    if (!showFps) return
    let raf = 0
    let frames = 0
    let last = performance.now()
    const tick = (now: number) => {
      frames++
      if (now - last >= 500) {
        setFps(Math.round((frames * 1000) / (now - last)))
        frames = 0
        last = now
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [showFps])

  useStudio((studio) => {
    studioRef.current = studio
    const parts = acquirePartRig(studio)
    const layers = restoreLayers(session.s6_glaze)
    let disposed = false

    setReady(false)
    setFailed(false)
    setPainted(hasPaint(layers))

    parts.ready
      .then(async () => {
        if (disposed) return
        const s = store.get().session
        // 整身就位：四块部位按滑杆成形、合体、按存档姿势摆好
        parts.setSplit(s.s1_split)
        for (const part of PARTS) {
          parts.showPart(part)
          parts.setWeights(part, morphWeights(part, s.s2_shape[part]))
        }
        parts.enterFigure()
        parts.restorePose(null)
        parts.showFigure()
        parts.restorePose(poseOf(s))
        if (disposed) return

        // 衣服跟着进：上釉要能刷到袍子上
        const outfit = createOutfitRig({ parts })
        outfitRef.current = outfit
        await outfit.ready
        if (disposed) return
        outfit.show(s.s4_outfit)

        const rig = createGlazeRig({ studio, parts, outfit, layers })
        rigRef.current = rig
        const frame = parts.figureFrame()
        if (frame) studio.focusOn(frame.center, frame.radius, 0.25)
        setReady(true)
      })
      .catch((err) => {
        console.error('[glaze] 坯体加载失败', err)
        if (!disposed) setFailed(true)
      })

    studio.setSideInset(window.innerWidth >= 700 ? 300 : 0)

    // 启动器：入窑时拿当前整身的上下界当火线行程。已有一场在跑就不重开。
    startRef.current = () => {
      const rig = rigRef.current
      const frame = parts.figureFrame()
      if (!rig || !frame || cutsceneRef.current) return false
      setFiring(true)
      cutsceneRef.current = playFiring({
        studio,
        rig,
        anchor: { center: frame.center, foot: frame.foot, head: frame.head },
        overlays: { shade: shadeRef.current, open: openRef.current },
        onDone: () => {
          cutsceneRef.current = null
          rig.setFired(true)
          setFiring(false)
          setFired(true)
          setShowResult(true)
        },
      })
      return true
    }

    const canvas = studio.canvas
    const raycaster = new THREE.Raycaster()
    const ndc = new THREE.Vector2()
    let mode: 'none' | 'paint' | 'orbit' = 'none'
    let last = { x: 0, y: 0 }
    let lastUv: { u: number; v: number } | null = null

    type Hit = { mesh: THREE.Mesh; point: THREE.Vector3; normal: THREE.Vector3; uv: { u: number; v: number } }

    // 射线拾取是这里最贵的一步（蒙皮网格逐三角形求交）。命中过的网格缓存下来先测：
    // 连续刷同一块布料时只测那一块，不必每次都扫全部网格。
    let lastHitMesh: THREE.Mesh | null = null

    const hitAt = (clientX: number, clientY: number): Hit | null => {
      if (!canvas) return null
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return null
      ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1)
      raycaster.setFromCamera(ndc, studio.camera)
      const rig = rigRef.current
      if (!rig) return null
      if (lastHitMesh && lastHitMesh.visible) {
        const cached = raycaster.intersectObject(lastHitMesh, false)[0]
        if (cached?.uv) {
          return {
            mesh: lastHitMesh,
            point: cached.point.clone(),
            normal: cached.face ? cached.face.normal.clone().transformDirection(lastHitMesh.matrixWorld) : new THREE.Vector3(0, 1, 0),
            uv: { u: cached.uv.x, v: cached.uv.y },
          }
        }
      }
      const meshes = rig.targets.filter((m) => m.visible)
      if (meshes.length === 0) return null
      const hit = raycaster.intersectObjects(meshes, false)[0]
      if (!hit || !hit.uv) {
        lastHitMesh = null
        return null
      }
      lastHitMesh = hit.object as THREE.Mesh
      return {
        mesh: hit.object as THREE.Mesh,
        point: hit.point.clone(),
        normal: hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : new THREE.Vector3(0, 1, 0),
        uv: { u: hit.uv.x, v: hit.uv.y },
      }
    }

    const applyTool = (hit: Hit) => {
      const rig = rigRef.current
      if (!rig) return
      const radius = brushUvRadius(sizeRef.current)
      if (toolRef.current === BARE_ID) rig.eraseDot(hit.uv.u, hit.uv.v, radius)
      else rig.paintDot(hit.uv.u, hit.uv.v, toolRef.current, radius)
    }

    const extend = (hit: Hit) => {
      const rig = rigRef.current
      if (!rig || !lastUv) return
      const radius = brushUvRadius(sizeRef.current)
      if (toolRef.current === BARE_ID) rig.eraseLine(lastUv, hit.uv, radius)
      else rig.paintLine(lastUv, hit.uv, toolRef.current, radius)
      lastUv = hit.uv
    }

    const commit = () => {
      const rig = rigRef.current
      if (!rig) return
      store.setGlaze(rig.layers)
      setPainted(hasPaint(rig.layers))
    }

    const onDown = (e: PointerEvent) => {
      try {
        canvas?.setPointerCapture(e.pointerId)
      } catch {
        // 某些指针类型不支持捕获，退化为普通事件
      }
      if (e.button === 2 || e.button === 1) {
        mode = 'orbit'
        last = { x: e.clientX, y: e.clientY }
        return
      }
      if (e.button !== 0) return
      if (firedRef.current || cutsceneRef.current) return
      const hit = hitAt(e.clientX, e.clientY)
      if (!hit || !rigRef.current) {
        // 鼠标左键点空 = 不动作；触屏没有右键，单指拖空白当转视角
        if (e.pointerType === 'touch') {
          mode = 'orbit'
          last = { x: e.clientX, y: e.clientY }
        }
        return
      }
      mode = 'paint'
      lastUv = hit.uv
      // 落笔前拍快照：撤销（Ctrl+Z / 撤销按钮）回到这一笔之前
      const snap = rigRef.current.snapshot(hit.mesh)
      if (snap) {
        undoRef.current.push(snap)
        if (undoRef.current.length > 8) undoRef.current.shift()
        setUndoCount(undoRef.current.length)
      }
      rigRef.current.beginOn(hit.mesh)
      applyTool(hit)
    }

    // 指针事件按 rAF 合并：一帧最多拾取一次、最多落一笔。不合并的话每个 pointermove
    // 都要跑一次蒙皮网格逐三角形求交，刷起来会明显卡顿。
    let pendingMove: PointerEvent | null = null
    let moveFrame = 0
    let lastHoverAt = 0
    let lastPaintAt = 0

    const handleMove = (e: PointerEvent) => {
      if (mode !== 'none' && e.buttons === 0) {
        onUp()
        return
      }
      if (mode === 'orbit') {
        studio.orbitBy(e.clientX - last.x, e.clientY - last.y)
        last = { x: e.clientX, y: e.clientY }
        return
      }
      if (mode === 'paint') {
        // 落笔限到 ~30Hz：每一笔都要重传一次釉层贴图，60Hz 会把带宽吃满。
        // 笔迹仍然连续——paintLine 会从上一笔的 UV 补间过来。
        const now = performance.now()
        if (now - lastPaintAt < 33) return
        lastPaintAt = now
        const hit = hitAt(e.clientX, e.clientY)
        if (hit) extend(hit)
        return
      }
      // 悬停只更新光标：限到 ~25Hz，够跟手，又不跟刷釉抢射线预算
      const now = performance.now()
      if (now - lastHoverAt < 40) return
      lastHoverAt = now
      const rig = rigRef.current
      if (!rig || firedRef.current) return
      const hit = hitAt(e.clientX, e.clientY)
      if (hit) rig.setCursor(hit.mesh, hit.point, hit.normal, brushUvRadius(sizeRef.current))
      else rig.hideCursor()
    }

    const onMove = (e: PointerEvent) => {
      pendingMove = e
      if (moveFrame) return
      moveFrame = requestAnimationFrame(() => {
        moveFrame = 0
        const ev = pendingMove
        pendingMove = null
        if (ev) handleMove(ev)
      })
    }

    const onUp = (e?: PointerEvent) => {
      if (mode === 'paint') {
        rigRef.current?.endStroke()
        commit()
      }
      mode = 'none'
      lastUv = null
      pendingMove = null
      if (e) {
        try {
          canvas?.releasePointerCapture(e.pointerId)
        } catch {
          // 没捕获成功过就忽略
        }
      }
    }

    const onLeave = () => {
      if (mode === 'none') rigRef.current?.hideCursor()
    }

    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      studio.dollyBy(Math.exp(e.deltaY * 0.0012))
    }

    const onContext = (e: MouseEvent) => e.preventDefault()

    canvas?.addEventListener('pointerdown', onDown)
    canvas?.addEventListener('pointermove', onMove)
    canvas?.addEventListener('pointerup', onUp)
    canvas?.addEventListener('pointercancel', onUp)
    canvas?.addEventListener('pointerleave', onLeave)
    canvas?.addEventListener('wheel', onWheel, { passive: false })
    canvas?.addEventListener('contextmenu', onContext)

    return () => {
      disposed = true
      // 过场没播完就离开：停掉 rAF、还回灯光强度、释放火灯与烟
      cutsceneRef.current?.dispose()
      cutsceneRef.current = null
      startRef.current = null
      pendingMove = null
      if (moveFrame) cancelAnimationFrame(moveFrame)
      canvas?.removeEventListener('pointerdown', onDown)
      canvas?.removeEventListener('pointermove', onMove)
      canvas?.removeEventListener('pointerup', onUp)
      canvas?.removeEventListener('pointercancel', onUp)
      canvas?.removeEventListener('pointerleave', onLeave)
      canvas?.removeEventListener('wheel', onWheel)
      canvas?.removeEventListener('contextmenu', onContext)
      studio.setSideInset(0)
      studio.releaseFocus(0)
      rigRef.current?.dispose()
      rigRef.current = null
      outfitRef.current?.dispose()
      outfitRef.current = null
      for (const part of PARTS) parts.hidePart(part)
      setReady(false)
    }
  })

  /** 撤销上一笔：把落笔前的快照写回去并重绘（#42） */
  function undo() {
    const rig = rigRef.current
    const snap = undoRef.current.pop()
    if (!rig || !snap) return
    rig.restore(snap)
    setUndoCount(undoRef.current.length)
    store.setGlaze(rig.layers)
    setPainted(hasPaint(rig.layers))
  }

  // Ctrl / Cmd + Z：烧制中与烧成后不响应
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return
      if (firedRef.current || !rigRef.current) return
      e.preventDefault()
      undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // undo 只读 ref 与 setState，挂一次就够
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function fireNow() {
    const rig = rigRef.current
    if (!rig) return
    store.setGlaze(rig.layers)
    rig.hideCursor()
    if (fired) {
      setShowResult(true)
      return
    }
    // 系统设了「减少动态效果」就不过场：过场是表现，不能挡住成品
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    if (!reduced && startRef.current?.()) return
    rig.setFired(true)
    setFired(true)
    setShowResult(true)
  }

  function clearAll() {
    if (!window.confirm(t('glaze.clear.confirm'))) return
    const rig = rigRef.current
    if (!rig) return
    rig.clear()
    rig.setFired(false)
    setFired(false)
    setShowResult(false)
    store.clearGlaze()
    setPainted(false)
    undoRef.current = []
    setUndoCount(0)
  }

  return (
    <>
      {showFps && <div className="fps-meter">{fps} fps</div>}
      <div className="stage">
        <div className="stage-head">
          <h1>{t('glaze.title')}</h1>
          <p className="hint">{failed ? t('glaze.failed') : !ready ? t('glaze.loading') : firing ? t('glaze.firing') : t('glaze.hint')}</p>
          <div className="stage-actions">
            <button type="button" className="ghost" onClick={onBack} disabled={fired || firing}>
              {t('glaze.back')}
            </button>
          </div>
        </div>
        {(!canSave || discarded) && <p className="save-note">{!canSave ? t('split.memoryOnly') : t('split.discarded')}</p>}
      </div>

      <aside className="glaze-panel" aria-label={t('glaze.title')}>
        <div className="glaze-jars" role="radiogroup" aria-label={t('glaze.jars')}>
          {GLAZES.map((g) => (
            <button
              key={g.id}
              type="button"
              role="radio"
              aria-checked={tool === g.id}
              className={`glaze-jar${tool === g.id ? ' is-on' : ''}`}
              disabled={!ready || fired || firing}
              onClick={() => setTool(g.id)}
            >
              <i className="jar-chip" style={{ background: g.raw }} aria-hidden="true" />
              <span>{t(`glaze.${g.key}`)}</span>
            </button>
          ))}
        </div>

        {/* 材料与工具分开：露胎是橡皮、不是第六罐釉；视角也要有看得见的按钮 */}
        <div className="glaze-tools" aria-label={t('glaze.tools')}>
          <button
            type="button"
            aria-pressed={tool === BARE_ID}
            className={`glaze-tool${tool === BARE_ID ? ' is-on' : ''}`}
            disabled={!ready || fired || firing}
            onClick={() => setTool(BARE_ID)}
          >
            <i className="jar-chip is-bare" aria-hidden="true" />
            <span>{t('glaze.erase')}</span>
          </button>
          <button
            type="button"
            className="glaze-tool"
            disabled={!ready || fired || firing || undoCount === 0}
            onClick={undo}
          >
            {t('glaze.undo')}
          </button>
          <button
            type="button"
            className="glaze-tool"
            disabled={!ready || fired || firing}
            aria-label={t('glaze.rotate.left')}
            onClick={() => studioRef.current?.orbitBy(220, 0)}
          >
            ⟲
          </button>
          <button
            type="button"
            className="glaze-tool"
            disabled={!ready || fired || firing}
            aria-label={t('glaze.rotate.right')}
            onClick={() => studioRef.current?.orbitBy(-220, 0)}
          >
            ⟳
          </button>
        </div>

        <label className="glaze-brush">
          <span>
            {t('glaze.brush')} · {Math.round(brushUvRadius(size) * GLAZE_CANVAS)} px
          </span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={size}
            disabled={!ready || fired || firing}
            aria-label={t('glaze.brush')}
            onChange={(e) => setSize(Number(e.target.value))}
          />
        </label>

        <p className="glaze-tip">{f('glaze.tip', { n: MAX_LAYERS })}</p>
        {ready && !painted && !fired && <p className="glaze-tip">{t('glaze.fire.locked')}</p>}

        <div className="actions">
          <button type="button" className="ghost" disabled={!ready || fired || firing || !painted} onClick={clearAll}>
            {t('glaze.clear')}
          </button>
          <button
            type="button"
            disabled={!ready || firing || !painted || (fired && showResult)}
            onClick={() => {
              if (fired) setShowResult(true)
              else fireNow()
            }}
          >
            {fired ? t('glaze.result.title') : t('glaze.fire')}
          </button>
        </div>
      </aside>

      {showResult && (
        <section className="result-panel" aria-label={t('glaze.result.title')}>
          <header>
            <h2>{t('glaze.result.title')}</h2>
            <p>{t('glaze.result.hint')}</p>
          </header>
          <ul className="result-swatches">
            {swatches().map((s) => (
              <li key={s.key}>
                {s.raw ? (
                  <>
                    <span className="chip" style={{ background: s.raw }} aria-hidden="true" />
                    <span className="arrow">→</span>
                  </>
                ) : null}
                <span className="chip" style={{ background: s.fired }} aria-hidden="true" />
                <span className="name">{t(`glaze.${s.key}`)}</span>
              </li>
            ))}
          </ul>
          <div className="actions">
            <button type="button" className="ghost" onClick={() => setShowResult(false)}>
              {t('glaze.result.keep')}
            </button>
          </div>
        </section>
      )}

      {/*
        烧制过场的两层遮罩：常驻 DOM，不随 firing 挂载 / 卸载。
        过场每帧直接写 style.opacity（不走 React state），60 帧不重建节点也不触发重渲染。
      */}
      <div className="fire-shade" ref={shadeRef} aria-hidden="true" />
      <div className="fire-open" ref={openRef} aria-hidden="true" />
    </>
  )
}

/** 读档的釉层：尺寸对得上才用，否则丢掉那一张（旧存档是 512 的，不该让上釉阶段崩）。 */
function restoreLayers(saved: GlazeLayers | undefined): GlazeLayers {
  const out: GlazeLayers = {}
  for (const [key, layer] of Object.entries(saved ?? {})) {
    if (layer.width === GLAZE_CANVAS && layer.height === GLAZE_CANVAS) out[key] = layer
  }
  return out
}

/** 这一局有没有刷过釉（任何一张图非空）。 */
function hasPaint(layers: GlazeLayers): boolean {
  return Object.values(layers).some((layer) => !isEmpty(layer))
}
