import { useEffect, useState } from 'react'
import { StudioScene } from './render/StudioScene'
import { CombineStage } from './stages/CombineStage'
import { DryStage } from './stages/DryStage'
import { GlazeStage } from './stages/GlazeStage'
import { OutfitStage } from './stages/OutfitStage'
import { PoseStage } from './stages/PoseStage'
import { ShapeStage } from './stages/ShapeStage'
import { SplitStage } from './stages/SplitStage'
import { store } from './game/session'

/**
 * 七段链路（设计文档 §2）：拆泥 → 捏 → 合体 → 姿势 → 衣服 → 阴干 → 上釉 → 烧制。
 * 顺序不可跳、不可倒：衣服排在姿势之后，因为衣面是 skinned 到骨骼的，骨骼没摆好就穿不上。
 * 当前实现到 ⑥ 上釉，⑤ 阴干由 PR #34 接在衣服与上釉之间（已合入，此链已插上），⑦ 烧制另开 issue。
 */
type Stage = 'split' | 'shape' | 'combine' | 'pose' | 'outfit' | 'dry' | 'glaze'

export default function App() {
  // 阶段闸门：拆泥动画播完才切到捏；已确认的存档直接进捏
  const [stage, setStage] = useState<Stage>(() => (store.get().session.s1_confirmed ? 'shape' : 'split'))
  // 从捏退回拆泥时，先倒放合并；之后正常拆泥流程不再触发
  const [mergeOnEnter, setMergeOnEnter] = useState(false)

  // 页面隐藏时落盘（切标签 / 切后台）
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') store.flush()
    }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [])

  return (
    <StudioScene>
      {stage === 'split' ? (
        <SplitStage
          mergeOnEnter={mergeOnEnter}
          onSplitDone={() => {
            store.flush()
            setStage('shape')
          }}
        />
      ) : stage === 'shape' ? (
        <ShapeStage
          onBack={() => {
            setMergeOnEnter(true)
            setStage('split')
          }}
          onNext={() => {
            store.flush()
            setStage('combine')
          }}
        />
      ) : stage === 'combine' ? (
        <CombineStage
          onBack={() => setStage('shape')}
          onNext={() => {
            store.flush()
            setStage('pose')
          }}
        />
      ) : stage === 'pose' ? (
        <PoseStage
          onBack={() => setStage('combine')}
          onNext={() => {
            store.flush()
            setStage('outfit')
          }}
        />
      ) : stage === 'outfit' ? (
        <OutfitStage
          onBack={() => setStage('pose')}
          onNext={() => {
            store.flush()
            setStage('dry')
          }}
        />
      ) : stage === 'dry' ? (
        <DryStage
          onBack={() => setStage('outfit')}
          onNext={() => {
            store.flush()
            setStage('glaze')
          }}
        />
      ) : (
        <GlazeStage onBack={() => setStage('dry')} />
      )}
    </StudioScene>
  )
}
