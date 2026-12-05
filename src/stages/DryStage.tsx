import { useRef, useState } from 'react'
import { t } from '../content/text'
import { store, useSession } from '../game/session'
import { acquireOutfitRig } from '../render/outfitStore'
import { acquirePartRig } from '../render/partStore'
import { useStudio } from '../render/StudioScene'
import { isDried, TRANSITION_MS } from '../sim/dry'
import { poseOf } from '../sim/pose'
import { morphWeights } from '../sim/shape'
import { PARTS } from '../sim/split'

type Phase = 'idle' | 'drying' | 'done'

/**
 * ⑤ 阴干：在 ④ 衣服之后的整身上点一次，身体与衣服 / 头发的材质从湿泥色过场到干坯色。
 *
 * 设计文档 §2 的顺序不可跳、不可倒：阴干必须作用在「合体 + 姿势 + 穿好衣服」的整身上，
 * 不能从捏阶段直接跳进来。数据真相是会话里的 `s5_dried` 单向门；过场只是材质插值。
 * 过场进行中不写 localStorage：点击时只改内存，结束 / 页面隐藏时再落盘。
 */
export function DryStage({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const { session, canSave, discarded } = useSession()
  const [phase, setPhase] = useState<Phase>(() => (isDried(session) ? 'done' : 'idle'))
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  const phaseRef = useRef<Phase>(phase)
  const startRef = useRef(false)
  const progressRef = useRef(isDried(session) ? 1 : 0)
  const readyRef = useRef(false)
  const applyRef = useRef<((t: number) => void) | null>(null)
  phaseRef.current = phase

  useStudio((studio) => {
    // 部位网格全阶段共享（partStore）：阴干只借用，不拥有
    const parts = acquirePartRig(studio)
    let disposed = false

    setReady(false)
    setFailed(false)
    readyRef.current = false
    applyRef.current = null

    parts.ready
      .then(async () => {
        if (disposed) return
        const s = store.get().session
        parts.setSplit(s.s1_split)
        for (const part of PARTS) {
          parts.showPart(part)
          parts.setWeights(part, morphWeights(part, s.s2_shape[part]))
        }
        // 整身就位：阴干必须作用在合体、摆好姿势、穿好衣服的整身上
        parts.enterFigure()
        parts.restorePose(null)
        parts.showFigure()
        parts.restorePose(poseOf(s))

        const rig = acquireOutfitRig(parts)
        await rig.ready
        if (disposed) return
        rig.show(s.s4_outfit)

        const frame = parts.figureFrame()
        if (frame) studio.focusOn(frame.center, frame.radius, 0.2)

        const apply = (progress: number) => {
          parts.setDrying(progress)
          rig.setDrying(progress)
        }
        applyRef.current = apply

        // 读档时已经干过：直接显示终态，不再播过场（单向门）
        const dried = isDried(store.get().session)
        progressRef.current = dried ? 1 : 0
        apply(progressRef.current)
        readyRef.current = true
        setReady(true)
        if (dried) {
          phaseRef.current = 'done'
          setPhase('done')
        }
      })
      .catch((err) => {
        // 资产缺失 / 解析失败：留在场景里并说明，按钮不可用，不白屏
        console.error('[dry] 人物网格加载失败', err)
        if (!disposed) setFailed(true)
      })

    studio.frame = (dt) => {
      if (disposed || !startRef.current) return
      progressRef.current = Math.min(1, progressRef.current + (dt * 1000) / TRANSITION_MS)
      applyRef.current?.(progressRef.current)
      if (progressRef.current >= 1) {
        startRef.current = false
        store.flush()
        phaseRef.current = 'done'
        setPhase('done')
      }
    }

    return () => {
      disposed = true
      studio.frame = null
      studio.releaseFocus()
      // 衣服 rig 是共享缓存：只收起部位，不 dispose
      applyRef.current = null
      // rig 是共享缓存：只把部位收起来，不 remove / dispose，留给 StudioScene 统一释放
      for (const part of PARTS) parts.hidePart(part)
      readyRef.current = false
      startRef.current = false
    }
  })

  function startDrying() {
    if (!readyRef.current || phaseRef.current !== 'idle') return
    phaseRef.current = 'drying'
    startRef.current = true
    progressRef.current = 0
    // 先只改内存：过场中不落盘；页面隐藏时 App 的 flush 会把终态写下去
    store.markDried()
    setPhase('drying')
  }

  return (
    <div className="stage">
      <div className="stage-head">
        <h1>{t('dry.title')}</h1>
        <p className="hint">{phase === 'done' ? t('dry.hint.done') : t('dry.hint')}</p>
        <div className="stage-actions">
          <button type="button" className="ghost" onClick={onBack}>
            {t('dry.back')}
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              store.flush()
              onNext()
            }}
            disabled={phase !== 'done'}
          >
            {t('dry.next')}
          </button>
        </div>
      </div>

      <div className="dry-panel">
        <p className="dry-status" aria-live="polite">
          {failed
            ? t('dry.failed')
            : phase === 'drying'
              ? t('dry.drying')
              : phase === 'done'
                ? t('dry.done.hint')
                : t('dry.ready')}
        </p>
        <div className="actions">
          <button type="button" onClick={startDrying} disabled={!ready || failed || phase !== 'idle'}>
            {phase === 'drying' ? t('dry.drying') : phase === 'done' ? t('dry.done') : t('dry.action')}
          </button>
        </div>
        {(!canSave || discarded) && (
          <p className="save-note">{!canSave ? t('split.memoryOnly') : t('split.discarded')}</p>
        )}
      </div>
    </div>
  )
}
