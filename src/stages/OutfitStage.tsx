import { useRef, useState } from 'react'
import { t } from '../content/text'
import { store, useSession } from '../game/session'
import { acquireOutfitRig } from '../render/outfitStore'
import type { OutfitRig } from '../render/outfitRig'
import { acquirePartRig } from '../render/partStore'
import { useStudio } from '../render/StudioScene'
import {
  OUTFIT_SLOTS,
  piecesInSlot,
  resolveOutfit,
  type OutfitSlotKey,
} from '../sim/outfit'
import { poseOf } from '../sim/pose'
import { morphWeights } from '../sim/shape'
import { PARTS } from '../sim/split'

/**
 * ④ 衣服（设计文档 §2.4、issue #29）：在合体并摆好姿势的整身上换装。
 *
 * 侧边抽屉按槽位分区（发型 / 上衣 / 下身 / 鞋 / 外套），每区各选一件，像芭比换装。
 * 没选过的槽位用数据表 defaults，一进阶段就是从头到脚穿齐的泥胎，不会半裸。
 * 所有分件都是社区现成的 CC0 蒙皮网格，绑同一骨架、挂身体主网格下，姿势与滑杆自然跟随。
 * 颜色统一走 createClayMaterial()——泥胎色，釉色由 #31 上釉阶段决定。
 * 选择即落盘。
 */
export function OutfitStage({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const { session, canSave, discarded } = useSession()
  const [active, setActive] = useState<OutfitSlotKey>('top')
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  const readyRef = useRef(false)
  const outfitRef = useRef<OutfitRig | null>(null)

  useStudio((studio) => {
    // 部位网格全阶段共享（partStore）：衣服只借用，不拥有
    const parts = acquirePartRig(studio)
    let disposed = false

    setReady(false)
    setFailed(false)
    readyRef.current = false

    parts.ready
      .then(async () => {
        if (disposed) return
        const s = store.get().session
        parts.setSplit(s.s1_split)
        for (const part of PARTS) {
          parts.showPart(part)
          parts.setWeights(part, morphWeights(part, s.s2_shape[part]))
        }
        // 整身就位、姿势到终态之后才挂衣服：衣服的挂点是 body 主网格
        parts.enterFigure()
        // 先回静止位再合体：上一阶段留下的姿势与贴桌补偿要清掉
        parts.restorePose(null)
        parts.showFigure()
        parts.restorePose(poseOf(s))

        const outfit = acquireOutfitRig(parts)
        outfitRef.current = outfit
        await outfit.ready
        if (disposed) return
        outfit.show(store.get().session.s4_outfit)
        // 取景固定看整身：换件衣服镜头就推近拉远的话，各槽位搭配没法对比
        const frame = parts.figureFrame()
        if (frame) studio.focusOn(frame.center, frame.radius, 0.2)
        readyRef.current = true
        setReady(true)
      })
      .catch((err) => {
        console.error('[outfit] 人物网格加载失败', err)
        if (!disposed) setFailed(true)
      })

    return () => {
      disposed = true
      studio.releaseFocus()
      // 衣服 rig 是共享缓存：只把部位收起来，不 dispose，阴干阶段继续用同一份
      outfitRef.current = null
      for (const part of PARTS) parts.hidePart(part)
      readyRef.current = false
    }
  })

  /** 选一件：先落盘，再换网格。 */
  function wear(slot: OutfitSlotKey, key: string) {
    if (!readyRef.current) return
    store.setOutfitSlot(slot, key)
    const outfit = outfitRef.current
    if (!outfit) return
    outfit.show(store.get().session.s4_outfit)
    outfit.syncWeights()
  }

  /** 全脱：五槽写 none，读档后仍是裸身。 */
  function undress() {
    if (!readyRef.current) return
    store.clearOutfit()
    outfitRef.current?.show(store.get().session.s4_outfit)
    outfitRef.current?.syncWeights()
  }

  /** 恢复默认搭配。 */
  function wearDefaults() {
    if (!readyRef.current) return
    store.resetOutfit()
    outfitRef.current?.show(undefined)
    outfitRef.current?.syncWeights()
  }

  const worn = resolveOutfit(session.s4_outfit)

  return (
    <div className="stage stage-with-drawer">
      <div className="stage-head">
        <h1>{t('outfit.title')}</h1>
        <p className="hint">{failed ? t('outfit.failed') : t('outfit.hint')}</p>
        <div className="stage-actions">
          <button type="button" className="ghost" onClick={onBack}>
            {t('outfit.back')}
          </button>
          <button type="button" onClick={onNext} disabled={!ready || failed}>
            {t('outfit.next')}
          </button>
        </div>
      </div>

      <aside className="outfit-drawer" aria-label={t('outfit.title')}>
        <div className="drawer-title">{t('outfit.drawer')}</div>
        <div className="outfit-tabs" role="tablist">
          {OUTFIT_SLOTS.map((slot) => (
            <button
              key={slot.key}
              type="button"
              role="tab"
              aria-selected={active === slot.key}
              className={active === slot.key ? 'is-active' : undefined}
              onClick={() => setActive(slot.key)}
              disabled={!ready || failed}
            >
              {t(`outfit.slot.${slot.key}`)}
            </button>
          ))}
        </div>

        <div className="outfit-options" role="tabpanel">
          <button
            type="button"
            className={!worn[active] || worn[active] === 'none' ? 'is-active is-bare' : 'is-bare'}
            onClick={() => wear(active, 'none')}
            disabled={!ready || failed}
            aria-pressed={!worn[active] || worn[active] === 'none'}
          >
            {t('outfit.none')}
          </button>
          {piecesInSlot(active).map((piece) => (
            <button
              key={piece.key}
              type="button"
              className={worn[active] === piece.key ? 'is-active' : undefined}
              onClick={() => wear(active, piece.key)}
              disabled={!ready || failed}
              aria-pressed={worn[active] === piece.key}
            >
              {t(`outfit.piece.${piece.key}`)}
            </button>
          ))}
        </div>

        <div className="drawer-footer">
          <button type="button" className="ghost" onClick={undress} disabled={!ready || failed}>
            {t('outfit.undress')}
          </button>
          <button type="button" className="ghost" onClick={wearDefaults} disabled={!ready || failed}>
            {t('outfit.reset')}
          </button>
        </div>
        {(!canSave || discarded) && (
          <p className="save-note">{!canSave ? t('split.memoryOnly') : t('split.discarded')}</p>
        )}
      </aside>
    </div>
  )
}
