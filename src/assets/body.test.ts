import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { describe, expect, it } from 'vitest'
import shape from '../data/shape.json'
import { assetId } from './manifest'

/**
 * 人物网格的 morph 契约：`src/data/shape.json` 里每根滑杆指向的原生 target
 * 都必须带真实顶点位移。数据表与资产脱节时，游戏里的表现就是「滑杆拖了没反应」。
 */

const PARTS = (shape as unknown as { parts: Record<string, { sliders: { channels: { morph: string }[] }[] }> }).parts

/** 滑杆引用的原生 morph 名（gen_* 由运行时按骨骼权重生成，不在 GLB 里）。 */
function nativeMorphs(): string[] {
  const names = Object.values(PARTS)
    .flatMap((part) => part.sliders)
    .flatMap((slider) => slider.channels)
    .map((channel) => channel.morph)
    .filter((name) => !name.startsWith('gen_'))
  return [...new Set(names)]
}

/** 仓库根：向上找 package.json，不把目录层级写进断言。 */
function repoRoot(): string {
  let dir = process.cwd()
  for (;;) {
    if (existsSync(resolve(dir, 'package.json'))) return dir
    const up = dirname(dir)
    if (up === dir) throw new Error('向上找不到 package.json，定位不到仓库根')
    dir = up
  }
}

async function loadBody(): Promise<GLTF> {
  const path = resolve(repoRoot(), 'public', assetId('body.clay').url)
  const file = readFileSync(path)
  const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
  return new Promise((resolveLoad, reject) => new GLTFLoader().parse(buffer, '', resolveLoad, reject))
}

interface MorphMesh {
  morphTargetDictionary?: Record<string, number>
  geometry: { morphAttributes: { position?: { array: ArrayLike<number> }[] } }
}

function findMorphMesh(gltf: GLTF): MorphMesh | null {
  let found: MorphMesh | null = null
  gltf.scene.traverse((obj) => {
    const mesh = obj as unknown as MorphMesh
    if (!found && mesh.morphTargetDictionary) found = mesh
  })
  return found
}

describe('人物网格的滑杆数据', () => {
  it('滑杆用到的原生 morph 都在，且每条都真的会动顶点', async () => {
    const mesh = findMorphMesh(await loadBody())
    expect(mesh).not.toBeNull()

    const dictionary = mesh!.morphTargetDictionary ?? {}
    const targets = mesh!.geometry.morphAttributes.position ?? []
    for (const name of nativeMorphs()) {
      const index = dictionary[name]
      expect(index, `GLB 里没有 ${name}`).toBeTypeOf('number')
      const array = targets[index].array
      let moved = 0
      for (let i = 0; i < array.length; i++) if (array[i] !== 0) moved++
      expect(moved, `${name} 整条 morph 全零，拖滑杆不会动`).toBeGreaterThan(0)
    }
  })

  it('滑杆 morph 只能就地变形，不能整体搬运部位', async () => {
    // 全身身高 morph（height_tall / height_short）拿来当部位高矮时，躯干顶点平均被平移
    // 0.24–0.44 m：拖滑杆看到的是部位挪了位置、顺带变了一点大小，而不是「变高」。
    // 部位滑杆的位移必须围绕自身，整体平移量压到 2 cm 以内。
    const mesh = findMorphMesh(await loadBody())
    expect(mesh).not.toBeNull()

    const dictionary = mesh!.morphTargetDictionary ?? {}
    const targets = mesh!.geometry.morphAttributes.position ?? []
    for (const name of nativeMorphs()) {
      const index = dictionary[name]
      if (index === undefined) continue
      const attr = targets[index] as unknown as { count: number; getX(i: number): number; getY(i: number): number; getZ(i: number): number }
      let moved = 0
      let sumX = 0
      let sumY = 0
      let sumZ = 0
      for (let i = 0; i < attr.count; i++) {
        const x = attr.getX(i)
        const y = attr.getY(i)
        const z = attr.getZ(i)
        if (x === 0 && y === 0 && z === 0) continue
        moved++
        sumX += x
        sumY += y
        sumZ += z
      }
      if (moved === 0) continue
      const mean = Math.hypot(sumX / moved, sumY / moved, sumZ / moved)
      expect(mean, `${name} 整体平移 ${mean.toFixed(3)} m：拖滑杆会挪走整个部位，不是就地变形`).toBeLessThan(0.02)
    }
  })

  it('gen_* 不进 GLB：这些 target 由运行时按骨骼权重生成', async () => {
    const gltf = await loadBody()
    const names: string[] = []
    gltf.scene.traverse((obj) => {
      const dictionary = (obj as unknown as MorphMesh).morphTargetDictionary
      if (dictionary) names.push(...Object.keys(dictionary))
    })
    expect(names.filter((name) => name.startsWith('gen_'))).toEqual([])
  })
})
