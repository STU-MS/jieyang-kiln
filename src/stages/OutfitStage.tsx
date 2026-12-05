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
 * 鈶?琛ｆ湇锛堣璁℃枃妗?搂2.4銆乮ssue #29锛夛細鍦ㄥ悎浣撳苟鎽嗗ソ濮垮娍鐨勬暣韬笂鎹㈣銆?
 *
 * 渚ц竟鎶藉眽鎸夋Ы浣嶅垎鍖猴紙鍙戝瀷 / 涓婅。 / 涓嬭韩 / 闉?/ 澶栧锛夛紝姣忓尯鍚勯€変竴浠讹紝鍍忚姯姣旀崲瑁呫€?
 * 娌￠€夎繃鐨勬Ы浣嶇敤鏁版嵁琛?defaults锛屼竴杩涢樁娈靛氨鏄粠澶村埌鑴氱┛榻愮殑娉ヨ儙锛屼笉浼氬崐瑁搞€?
 * 鎵€鏈夊垎浠堕兘鏄ぞ鍖虹幇鎴愮殑 CC0 钂欑毊缃戞牸锛岀粦鍚屼竴楠ㄦ灦銆佹寕韬綋涓荤綉鏍间笅锛屽Э鍔夸笌婊戞潌鑷劧璺熼殢銆?
 * 棰滆壊缁熶竴璧?createClayMaterial()鈥斺€旀偿鑳庤壊锛岄噳鑹茬敱 #31 涓婇噳闃舵鍐冲畾銆?
 * 閫夋嫨鍗宠惤鐩樸€?
 */
export function OutfitStage({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const { session, canSave, discarded } = useSession()
  const [active, setActive] = useState<OutfitSlotKey>('top')
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  const readyRef = useRef(false)
  const outfitRef = useRef<OutfitRig | null>(null)

  useStudio((studio) => {
    // 閮ㄤ綅缃戞牸鍏ㄩ樁娈靛叡浜紙partStore锛夛細琛ｆ湇鍙€熺敤锛屼笉鎷ユ湁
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
        // 鏁磋韩灏变綅銆佸Э鍔垮埌缁堟€佷箣鍚庢墠鎸傝。鏈嶏細琛ｆ湇鐨勬寕鐐规槸 body 涓荤綉鏍?
        parts.enterFigure()
        // 鍏堝洖闈欐浣嶅啀鍚堜綋锛氫笂涓€闃舵鐣欎笅鐨勫Э鍔夸笌璐存琛ュ伩瑕佹竻鎺?
        parts.restorePose(null)
        parts.showFigure()
        parts.restorePose(poseOf(s))

        const outfit = acquireOutfitRig(parts)
        outfitRef.current = outfit
        await outfit.ready
        if (disposed) return
        outfit.show(store.get().session.s4_outfit)
        // 鍙栨櫙鍥哄畾鐪嬫暣韬細鎹欢琛ｆ湇闀滃ご灏辨帹杩戞媺杩滅殑璇濓紝鍚勬Ы浣嶆惌閰嶆病娉曞姣?
        const frame = parts.figureFrame()
        if (frame) studio.focusOn(frame.center, frame.radius, 0.2)
        readyRef.current = true
        setReady(true)
      })
      .catch((err) => {
        console.error('[outfit] 浜虹墿缃戞牸鍔犺浇澶辫触', err)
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

  /** 閫変竴浠讹細鍏堣惤鐩橈紝鍐嶆崲缃戞牸銆?*/
  function wear(slot: OutfitSlotKey, key: string) {
    if (!readyRef.current) return
    store.setOutfitSlot(slot, key)
    const outfit = outfitRef.current
    if (!outfit) return
    outfit.show(store.get().session.s4_outfit)
    outfit.syncWeights()
  }

  /** 鍏ㄨ劚锛氫簲妲藉啓 none锛岃妗ｅ悗浠嶆槸瑁歌韩銆?*/
  function undress() {
    if (!readyRef.current) return
    store.clearOutfit()
    outfitRef.current?.show(store.get().session.s4_outfit)
    outfitRef.current?.syncWeights()
  }

  /** 鎭㈠榛樿鎼厤銆?*/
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
