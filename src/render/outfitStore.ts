import type { PartRig } from './parts'
import { createOutfitRig, type OutfitRig } from './outfitRig'

/**
 * 衣服 rig 的进程内缓存：和部位 rig 一样，衣服不是每个阶段各加载一遍。
 *
 * 衣服必须跟着 ④ 衣服 → ⑤ 阴干一路复用：阴干阶段如果重新创建一份 OutfitRig，
 * 既会重复加载 17 个 GLB，也有生命周期风险（旧阶段清理 vs 新阶段创建）。
 * 这里按 PartRig 缓存一份，阶段只 show / setDrying，不 dispose。
 */
let cached: { parts: PartRig; rig: OutfitRig } | null = null

/** 取当前整身的衣服 rig；首次调用时创建。 */
export function acquireOutfitRig(parts: PartRig): OutfitRig {
  if (cached && cached.parts === parts) return cached.rig
  // 换了整身（重开 / StudioScene 重建）：旧衣服跟着旧整身一起收掉
  if (cached) cached.rig.dispose()
  const rig = createOutfitRig({ parts })
  cached = { parts, rig }
  return rig
}

/** 显式释放（测试 / 整身销毁时用）。 */
export function releaseOutfitRig(parts: PartRig): void {
  if (!cached || cached.parts !== parts) return
  cached.rig.dispose()
  cached = null
}
