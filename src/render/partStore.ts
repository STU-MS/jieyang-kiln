import type { Part } from '../game/types'
import { PARTS } from '../sim/split'
import { createPartRig, type PartRig } from './parts'
import type { Studio } from './studio'

/**
 * 部位网格的进程内缓存：加载 + 切块 + 封口 + 填球要一秒多，
 * 不能每进一个阶段重来一遍。上釉阶段复用捏阶段的同一份网格（同一份 morph 权重数组）。
 * 释放交给 StudioScene 卸载时的 scene.dispose（几何与材质都挂在场景里）。
 */
let cached: { studio: Studio; rig: PartRig } | null = null

/** 取当前工作室的部位 rig；首次调用时创建并挂进场景。 */
export function acquirePartRig(studio: Studio): PartRig {
  if (cached && cached.studio === studio) return cached.rig
  const rig = createPartRig({ tableTop: studio.tableTop })
  studio.scene.add(rig.group)
  cached = { studio, rig }
  return rig
}

/** 回到拆泥 / 重开一局：四个部位全收起来（rig 留着，下次进捏不用再加载）。 */
export function hideAllParts(): void {
  if (!cached) return
  for (const part of PARTS as readonly Part[]) cached.rig.hidePart(part)
}
