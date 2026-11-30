import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { f, t } from '../content/text'
import { store, useSession } from '../game/session'
import type { GlazeLayer } from '../game/types'
import { brushDefault, brushUvRadius } from '../render/glazeSurface'
import { createGlazeRig, type GlazeRig } from '../render/glazeRig'
import { acquirePartRig } from '../render/partStore'
import { useStudio } from '../render/StudioScene'
import { swatches } from '../sim/fire'
import { BARE_ID, GLAZES, GLAZE_CANVAS, MAX_LAYERS, createLayer, isEmpty } from '../sim/glaze'
import { morphWeights } from '../sim/shape'
import { PARTS } from '../sim/split'

/**
 * ⑥ 上釉：选一罐釉，在坯上刷。看到的是生釉色，入窑后才变成烧成色（设计文档 §2.6）。
 *
 * 数据真相是会话里的 `s6_glaze`（釉种 + 厚度），画布只是它的显示；
 * 每笔结束落盘一次，不在每次 pointermove 里写 localStorage。
 */
export function GlazeStage({ onRestart }: { onRestart: () => void }) {
  const { session, canSave, discarded } = useSession()
  const [tool, setTool] = useState<number>(GLAZES[0]?.id ?? 1)
  const [size, setSize] = useState<number>(() => brushDefault())
  const [ready, setReady] = useState(false)
  const [fired, setFired] = useState(false)
  const [painted, setPainted] = useState(false)
  const [showResult, setShowResult] = useState(false)

  const rigRef = useRef<GlazeRig | null>(null)
  const toolRef = useRef(tool)
  const sizeRef = useRef(size)
  const firedRef = useRef(fired)

  toolRef.current = tool
  sizeRef.current = size
  firedRef.current = fired

  useEffect(() => {
    if (!ready) return
    rigRef.current?.hideCursor()
  }, [tool, size, ready])

  useStudio((studio) => {
    const parts = acquirePartRig(studio)
    const layer = restoreLayer(session.s6_glaze)
    let disposed = false

    setReady(false)
    setPainted(!isEmpty(layer))

    parts.ready
      .then(() => {
        if (disposed) return
        // 上釉阶段四个部位都要在桌上：按当前滑杆值成形
        const now = store.get().session
        for (const part of PARTS) {
          parts.showPart(part)
          parts.setWeights(part, morphWeights(part, now.s2_shape[part]))
        }
        const rig = createGlazeRig({ studio, parts, layer })
        rigRef.current = rig
        // 总览机位：四个部位都在画面里。用每个部位自己的包围盒算，不能拿整张模型的
        // （四个部位共享整张 position 属性，Box3.setFromObject 量到的是全身高度）
        const frames = PARTS.map((part) => parts.frameOf(part)).filter((f): f is NonNullable<typeof f> => !!f)
        const center = new THREE.Vector3()
        for (const f of frames) center.add(f.center)
        if (frames.length > 0) center.divideScalar(frames.length)
        let radius = 0.2
        for (const f of frames) radius = Math.max(radius, center.distanceTo(f.center) + f.radius)
        studio.focusOn(center, radius * 0.9, 0.72, 0.6)
        setReady(true)
      })
      .catch((err) => console.error('[glaze] 坯体加载失败', err))

    // 右侧面板占宽，3D 主体往左让
    studio.setSideInset(window.innerWidth >= 700 ? 300 : 0)

    const canvas = studio.canvas
    const raycaster = new THREE.Raycaster()
    const ndc = new THREE.Vector2()
    let mode: 'none' | 'paint' | 'orbit' = 'none'
    let last = { x: 0, y: 0 }
    let lastUv: { u: number; v: number } | null = null

    type Hit = {
      target: ReturnType<typeof parts.paintTargets>[number]
      point: THREE.Vector3
      normal: THREE.Vector3
      uv: { u: number; v: number }
    }

    const targets = () => parts.paintTargets()

    const hitAt = (clientX: number, clientY: number): Hit | null => {
      if (!canvas) return null
      const r = canvas.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return null
      ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1)
      raycaster.setFromCamera(ndc, studio.camera)
      const meshes = targets()
        .map((t) => t.mesh)
        .filter((m) => m.visible)
      if (meshes.length === 0) return null
      const hit = raycaster.intersectObjects(meshes, false)[0]
      if (!hit || !hit.uv) return null
      const target = targets().find((t) => t.mesh === hit.object)
      if (!target) return null
      return {
        target,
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
      store.setGlaze(rig.layer)
      setPainted(!isEmpty(rig.layer))
    }

    const onDown = (e: PointerEvent) => {
      // 指针捕获：拖出画布（甚至拖到窗口外）也能收到 pointerup，不然会卡在「正在涂」
      try {
        canvas?.setPointerCapture(e.pointerId)
      } catch {
        // 某些浏览器/指针类型不支持捕获，退化为普通事件
      }
      if (e.button === 2 || e.button === 1) {
        mode = 'orbit'
        last = { x: e.clientX, y: e.clientY }
        return
      }
      if (e.button !== 0) return
      if (firedRef.current) return
      const hit = hitAt(e.clientX, e.clientY)
      if (!hit || !rigRef.current) {
        // 鼠标左键点空 = 不动作（免得手抖涂偏了把镜头转走）；触屏没有右键，单指拖空白当转视角
        if (e.pointerType === 'touch') {
          mode = 'orbit'
          last = { x: e.clientX, y: e.clientY }
        }
        return
      }
      mode = 'paint'
      lastUv = hit.uv
      rigRef.current.beginStroke()
      applyTool(hit)
    }

    const onMove = (e: PointerEvent) => {
      // 兜底：没收到 pointerup（指针被系统抢走）时，按键已经抬起就当作结束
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
        const hit = hitAt(e.clientX, e.clientY)
        if (hit) extend(hit)
        return
      }
      // 悬停：笔刷光标跟着走
      const rig = rigRef.current
      if (!rig || firedRef.current) return
      const hit = hitAt(e.clientX, e.clientY)
      if (hit) rig.setCursor(hit.target, hit.point, hit.normal, brushUvRadius(sizeRef.current))
      else rig.hideCursor()
    }

    const onUp = (e?: PointerEvent) => {
      if (mode === 'paint') {
        rigRef.current?.endStroke()
        commit()
      }
      mode = 'none'
      lastUv = null
      if (e) {
        try {
          canvas?.releasePointerCapture(e.pointerId)
        } catch {
          // 没捕获成功过就忽略
        }
      }
    }

    const onLeave = () => {
      // 涂的过程中离开画布不收笔（pointer capture 会继续送事件）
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
      setReady(false)
    }
  })

  function fireNow() {
    const rig = rigRef.current
    if (!rig) return
    store.setGlaze(rig.layer)
    rig.setFired(true)
    rig.hideCursor()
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
  }

  function restart() {
    store.restart()
    onRestart()
  }

  return (
    <>
      <div className="stage">
        <div className="stage-head">
          <h1>{t('glaze.title')}</h1>
          <p className="hint">{ready ? t('glaze.hint') : t('glaze.loading')}</p>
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
              disabled={!ready || fired}
              onClick={() => setTool(g.id)}
            >
              <i className="jar-chip" style={{ background: g.raw }} aria-hidden="true" />
              <span>{t(`glaze.${g.key}`)}</span>
            </button>
          ))}
          <button
            type="button"
            role="radio"
            aria-checked={tool === BARE_ID}
            className={`glaze-jar${tool === BARE_ID ? ' is-on' : ''}`}
            disabled={!ready || fired}
            onClick={() => setTool(BARE_ID)}
          >
            <i className="jar-chip is-bare" aria-hidden="true" />
            <span>{t('glaze.erase')}</span>
          </button>
        </div>

        <label className="glaze-brush">
          <span>{t('glaze.brush')}</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={size}
            disabled={!ready || fired}
            aria-label={t('glaze.brush')}
            onChange={(e) => setSize(Number(e.target.value))}
          />
        </label>

        <p className="glaze-tip">{f('glaze.tip', { n: MAX_LAYERS })}</p>

        <div className="actions">
          <button type="button" className="ghost" disabled={!ready || fired || !painted} onClick={clearAll}>
            {t('glaze.clear')}
          </button>
          <button
            type="button"
            disabled={!ready || !painted || (fired && showResult)}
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
            <button type="button" onClick={restart}>
              {t('glaze.result.restart')}
            </button>
          </div>
        </section>
      )}
    </>
  )
}

/** 读档的釉层：尺寸对得上才用，否则重开一块（旧存档是 512 的，不该让上釉阶段崩）。 */
function restoreLayer(saved: GlazeLayer | undefined): GlazeLayer {
  if (saved && saved.width === GLAZE_CANVAS && saved.height === GLAZE_CANVAS) return saved
  return createLayer(GLAZE_CANVAS, GLAZE_CANVAS)
}
