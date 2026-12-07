import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { assetId } from '../assets/manifest'
import type { Part } from '../game/types'
import type { PartRig } from './parts'
import { createClayMaterial } from './clay'
import { retargetBallToFoot } from './footwear'
import { dryColorAt, dryGainAt } from '../sim/dry'
import {
  OUTFIT_PIECES,
  visiblePieces,
  wearsShoes,
  type OutfitPiece,
  type OutfitSlotKey,
  type OutfitSlots,
} from '../sim/outfit'

/**
 * ④ 衣服 / 发型（设计文档 §2.4、issue #29）：社区现成的 CC0 蒙皮网格，套在合体后的整身上。
 *
 * 按槽位组件化：hair / top / bottom / outerwear 各选一件，一起显示。
 * 资产本身是 MakeHuman 骨架上的蒙皮网格，骨骼与人物逐一同名（53 根）、顶点在同一模型空间，
 * 所以直接 bind 同一 Skeleton（恒等 bindMatrix + DetachedBindMode），姿势与滑杆自然跟随。
 *
 * 三件必须自己做的事：
 * ① 挂点。挂成 body 主网格的子对象，再把本地矩阵补成「它覆盖的那个部位」的变换
 *    （见 PART_OF_SLOT）——四块部位的本地偏移不一样，统一吃躯干那份会让头发掉到脖子上。
 * ② 形变通道。人物滑杆大量走运行时生成的 gen_*（躯干伸缩、手臂加长……），现成 GLB 里没有。
 *    对几何跑同一套生成器（parts.generatedMorphsFor），按人物名字顺序补齐整张表，缺的补零占位。
 * ③ 材质。整尊泥胎阶段衣服和身体同色——丢掉 GLB 自带材质与贴图，统一挂 createClayMaterial()。
 *    颜色只由 #31 上釉决定；TEXCOORD_0 必须保留，上釉靠它把釉刷到衣服 / 头发上。
 */
export interface OutfitRig {
  /** 全部分件加载完（个别失败不影响整体，失败件显示时跳过） */
  readonly ready: Promise<void>
  /** 按槽位显示一整套；传 undefined = 用数据表 defaults（全身穿齐） */
  show(slots: OutfitSlots | undefined): void
  /** 把人物当前的 morph 权重同步到已穿的分件 */
  syncWeights(): void
  /** 与身体同一份泥胎材质（供行为测试与后续上釉阶段取用） */
  readonly clayMaterial: THREE.Material
  /**
   * ⑤ 阴干：衣服 / 头发跟着整身一起过场。
   * 保持「衣服比泥胎深一号」的相对色，按身体同一色比缩放，不直接刷成干坯色。
   */
  setDrying(t: number): void
  /** 当前穿着、且已经加载好的分件：上釉时往它们身上挂釉面层（#31）。带槽位，头发要排除。 */
  wornMeshes(): Array<{ slot: OutfitSlotKey; mesh: THREE.SkinnedMesh }>
  dispose(): void
}

/** 恒等 bindMatrix：与 parts.ts 的部位网格同一套解算（骨架在孤儿树上，世界变换恒等） */
const IDENTITY_BIND = new THREE.Matrix4()

/**
 * 沿法线外扩多少（米）。上游资产是「贴着人体表面生成」的壳，鞋面与脚背、袜口与脚踝
 * 几乎重合，深度测试里身体会赢：看上去穿了鞋还是光脚。各槽位的合理厚度不一样——
 * 衣料只是一层布（4 mm 够），鞋是包住整只脚的厚壳、还要给脚趾留空间，得往外多推；
 * 外套要罩在上下身外面，同理比内搭厚。
 * 只挪现成网格的表面，不重新造面；morph delta 是相对位移，不受影响。
 */
const OUTSET: Record<OutfitSlotKey, number> = {
  // 头发是贴着头皮的共形壳：外推少了深度竞争全输给皮肤（看着是光头），
  // 头发自身厚度按模型空间算约 2~3 cm，这里取 22 mm 刚好把它顶到头骨外面
  hair: 0.022,
  top: 0.004,
  bottom: 0.004,
  // 鞋只推 3 mm。别的槽位要靠外推把壳推离皮肤，鞋不用——穿鞋时脚根本不画（parts.setFootwear），
  // 不存在深度竞争；鞋筒本来就有 5~9 mm 余量容得下小腿。推多了就成雨靴了。
  shoes: 0.003,
  outerwear: 0.008,
}

/**
 * 槽位 → 它覆盖的身体部位。
 *
 * 分件必须跟着「自己那块身体」的变换走，不能统一挂在躯干下：四块部位的本地矩阵各不相同
 * （build() 里每块都做了 position = -该部位包围盒底部，合体时再各自摆到整身位），差的正是
 * 各部位的高度。头发按躯干那份偏移会整整下移一个头高、落到脖子上（#29 第三次评审），
 * 衣服按躯干那份偏移则会跟身体错位——之前那些「放大 / 抬高」的补丁都是在掩盖这个错位。
 */
/**
 * 头骨在模型空间里的中心高度：发壳以它为心放大才会同比例包住头，而不是整体上下平移。
 *
 * 上游发型的顶本来就在头骨上方 3~28 mm（`short02` 1.674 对头骨 1.659），位置天生是对的，
 * 所以**不要**再做绝对高度对齐——按固定高度平移会把发际线推出额头，看起来像一顶悬空的帽子。
 */
const HEAD_CENTER_Y = 1.5

/** 发壳顶比人物头顶再高出多少（模型空间米）：一层发厚，挡住头骨顶尖 */
const HAIR_THICK = 0.028

const PART_OF_SLOT: Record<OutfitSlotKey, Part> = {
  hair: 'head',
  top: 'body',
  bottom: 'legs',
  // 两只脚都在腿那一块里（腿部位的索引同时覆盖左右小腿与脚），鞋跟着腿的变换走
  shoes: 'legs',
  outerwear: 'body',
}

/**
 * 以**头骨中心**为心放大头发。
 *
 * 发壳是贴着头骨生成的，尺寸和头几乎一样：直接套上去就淹没在头皮里（深度竞争输给皮肤，
 * 只剩两侧露出、像围了一圈领子）；整体上移又会把发际线推到额头以上，变成发际线后退。
 * 以头骨中心同比例放大，发际线与发梢的相对位置都不变，只是整体离头皮远一圈。
 */
function growAroundHead(geo: THREE.BufferGeometry, growXZ: number, growY: number): void {
  const p = geo.attributes.position as THREE.BufferAttribute
  geo.computeBoundingBox()
  const bb = geo.boundingBox as THREE.Box3
  const cx = (bb.min.x + bb.max.x) / 2
  const cz = (bb.min.z + bb.max.z) / 2
  for (let i = 0; i < p.count; i++) {
    p.setXYZ(
      i,
      cx + (p.getX(i) - cx) * growXZ,
      HEAD_CENTER_Y + (p.getY(i) - HEAD_CENTER_Y) * growY,
      cz + (p.getZ(i) - cz) * growXZ,
    )
  }
  p.needsUpdate = true
  for (const t of geo.morphAttributes.position ?? []) {
    for (let i = 0; i < t.count; i++) t.setXYZ(i, t.getX(i) * growXZ, t.getY(i) * growY, t.getZ(i) * growXZ)
  }
  geo.computeBoundingBox()
  geo.computeBoundingSphere()
}

interface Piece {
  readonly key: string
  readonly slot: OutfitSlotKey
  readonly mesh: THREE.SkinnedMesh
  /** 名字 → 在本件 geometry.morphAttributes.position 里的下标 */
  readonly dict: Record<string, number>
}

export function createOutfitRig({ parts }: { parts: PartRig }): OutfitRig {
  const anchor = parts.figureSkin()
  if (!anchor) throw new Error('衣服需要合体后的整身网格，此时还没加载完')
  const skin = anchor

  // 人物身上全部形变通道的顺序：衣服照这张表对齐，权重就能按名字一一对上
  const names = Object.keys(skin.mesh.morphTargetDictionary ?? {})
  if (names.length === 0) throw new Error('人物网格没有 morph 通道，衣服无法跟随形体')

  // 一件材质给所有分件共用。颜色仍不归衣阶段管：#31 上釉时整尊（含衣服）都由玩家刷釉改色。
  //
  // 但「同一泥色」不等于「看不出穿没穿」——明度只压三成时，布纹与皮肤同一张同一缩放，
  // 默认搭配（T 恤 + 长裤）在画面里和裸坯几乎一样，会被当成「一半没穿」。泥胎本身允许
  // 有明度差：衣服是另取一块泥、另擀一层压出来的，含水低、颗粒细，是深一号的泥色。
  // 所以三处拉开：明度压到三成、粗糙度提到接近全哑、布纹换一张更细的重复。
  const clayMaterial = createClayMaterial() as THREE.MeshStandardMaterial
  clayMaterial.color.multiplyScalar(0.34)
  clayMaterial.roughness = 0.96
  clayMaterial.metalness = 0
  // 同一张泥胎贴图，但织纹尺度比皮肤细密一倍：大脑靠「纹理粗细」区分布料与皮肤，
  // 光靠明度在暗部会被吃掉
  if (clayMaterial.map) {
    const weave = clayMaterial.map.clone()
    weave.needsUpdate = true
    weave.repeat.set(clayMaterial.map.repeat.x * 2.2, clayMaterial.map.repeat.y * 2.2)
    clayMaterial.map = weave
  }
  // 风衣 / 裙子的开口衣摆要看得见里子，单面会露出空洞
  clayMaterial.side = THREE.DoubleSide

  /**
   * 头发的 alpha 遮罩。
   *
   * MakeHuman 的头发是一整片实心壳，靠贴图 alpha 通道（GLB 里 `alphaMode: MASK`、
   * cutoff 0.35）镂出发丝形状。只把颜色剥掉、留着 alpha 才对：剥掉整张贴图，壳就变成
   * 一张盖住整张脸的面罩——这就是 #29 第三次评审「头发压在脖子上、像围了一圈领子」。
   * 这里把 alpha 通道摊到 RGB 上做成灰度图给 `alphaMap`（three 只读它的绿通道），
   * 颜色则完全由泥胎材质决定，贴图里的发色一个像素都不参与。
   */
  function alphaMaskOf(gltf: THREE.Group): THREE.Texture | null {
    const found: THREE.Texture[] = []
    gltf.traverse((obj) => {
      const mat = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined
      if (found.length === 0 && mat?.map) found.push(mat.map)
    })
    const source = found[0]
    if (!source) return null
    const image = source.image as CanvasImageSource | undefined
    if (!image) return null
    const width = (image as HTMLImageElement).width
    const height = (image as HTMLImageElement).height
    if (!width || !height) return null
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(image, 0, 0)
    const pixels = ctx.getImageData(0, 0, width, height)
    for (let i = 0; i < pixels.data.length; i += 4) {
      const a = pixels.data[i + 3]
      pixels.data[i] = a
      pixels.data[i + 1] = a
      pixels.data[i + 2] = a
      pixels.data[i + 3] = 255
    }
    ctx.putImageData(pixels, 0, 0)
    const mask = new THREE.CanvasTexture(canvas)
    // GLB 贴图是 flipY=false 的，canvas 纹理默认反过来，不跟着改 alpha 会上下颠倒
    mask.flipY = source.flipY
    mask.colorSpace = THREE.NoColorSpace
    mask.needsUpdate = true
    return mask
  }

  /** 头发专用材质：泥胎色 + alpha 镂空。每种发型一张遮罩，所以不能共用。 */
  function hairMaterial(mask: THREE.Texture): THREE.MeshStandardMaterial {
    const mat = createClayMaterial() as THREE.MeshStandardMaterial
    mat.color.multiplyScalar(0.34)
    mat.roughness = 0.96
    mat.metalness = 0
    mat.side = THREE.DoubleSide
    mat.alphaMap = mask
    mat.alphaTest = 0.35
    return mat
  }
  const pieces = new Map<string, Piece>()
  const failed = new Set<string>()
  let disposed = false
  let current: OutfitSlots | undefined

  async function build(def: OutfitPiece): Promise<THREE.SkinnedMesh | null> {
    const key = def.key
    const gltf = await new GLTFLoader().loadAsync(assetId(def.asset).url)
    let source: THREE.SkinnedMesh | null = null
    gltf.scene.traverse((obj) => {
      const mesh = obj as THREE.SkinnedMesh
      if (!source && mesh.isSkinnedMesh) source = mesh
    })
    if (!source) throw new Error(`衣服文件里没有蒙皮网格：${key}`)
    const mesh: THREE.SkinnedMesh = source

    const geo = mesh.geometry
    // 鞋的脚面那段在上游是 100% 绑 ball_*，本骨架的姿势又把 ball_* 转了近 180°：
    // 整片脚面会被掀翻成一片「盖子」，鞋筒还立在脚踝上、中间裂开。换成同侧 foot_* 就躺平了
    // （详见 footwear.ts retargetBallToFoot）。必须在算 gen_* 之前改：生成器按骨骼权重分类顶点。
    if (def.slot === 'shoes') {
      retargetBallToFoot(
        geo,
        mesh.skeleton.bones.map((bone) => bone.name),
      )
    }
    if (def.slot === 'hair') {
      growAroundHead(geo, 1.15, 1.15)
      // 按人物「形变后」的真实头顶对齐：捏脸滑杆用 morph 改头顶高度，现成发型没有
      // 那几条通道（补零 delta），照资产自带的头顶套上去就会被头顶穿出来。
      const headTop = parts.figurePartTop('head')
      if (headTop !== null) {
        geo.computeBoundingBox()
        const dy = headTop + HAIR_THICK - (geo.boundingBox as THREE.Box3).max.y
        const hp = geo.attributes.position as THREE.BufferAttribute
        for (let i = 0; i < hp.count; i++) hp.setY(i, hp.getY(i) + dy)
        hp.needsUpdate = true
        geo.computeBoundingBox()
        geo.computeBoundingSphere()
      }
    }
    // 衣服自带的原生 morph（weight / muscle / 脸那几条）：名字 → 原本的下标
    const own = mesh.morphTargetDictionary ?? {}
    const ownTargets = geo.morphAttributes.position ?? []
    // gen_* 不在 GLB 里：对衣服几何跑一遍人物那套生成器。必须在改 morphAttributes 之前算，
    // 生成器读的是顶点位置与骨骼权重
    const generated = new Map(parts.generatedMorphsFor(geo).map((m) => [m.name, m.delta]))

    // 上游衣物是贴着身体表面生成的：鞋壳和脚面、T 恤和胸腹几乎重合，深度测试会让身体赢，
    // 表现是「穿了鞋却还是光脚」「衣服像裸身」。按槽位的厚度沿法线外推（见 OUTSET）。
    const outset = OUTSET[def.slot]
    const position = geo.attributes.position as THREE.BufferAttribute
    const normal = geo.attributes.normal as THREE.BufferAttribute
    if (normal) {
      for (let i = 0; i < position.count; i++) {
        position.setXYZ(
          i,
          position.getX(i) + normal.getX(i) * outset,
          position.getY(i) + normal.getY(i) * outset,
          position.getZ(i) + normal.getZ(i) * outset,
        )
      }
      position.needsUpdate = true
      geo.computeBoundingSphere()
    }

    const count = geo.attributes.position.count
    const targets: THREE.BufferAttribute[] = []
    const dict: Record<string, number> = {}
    for (let i = 0; i < names.length; i++) {
      const name = names[i]
      dict[name] = i
      const ownIndex = own[name]
      if (ownIndex !== undefined && ownTargets[ownIndex]) {
        targets.push(ownTargets[ownIndex] as THREE.BufferAttribute)
        continue
      }
      const delta = generated.get(name)
      // 衣服上没有这条（脸部的、身高的）：给一条全零 delta 占位。
      // 不能省——省了下标就会错位，weights 按名字查到的通道全是别人的
      targets.push(new THREE.BufferAttribute(delta ?? new Float32Array(count * 3), 3))
    }
    geo.morphAttributes.position = targets
    // 与 parts.ts 一致：morph 法线留着只会和生成式 target 数量对不上
    delete geo.morphAttributes.normal
    geo.morphTargetsRelative = true

    mesh.morphTargetDictionary = dict
    mesh.morphTargetInfluences = new Array(names.length).fill(0)

    // 泥胎阶段：丢掉 GLB 自带材质与贴图，和身体同色同质感。
    // 保留 geo.attributes.uv（TEXCOORD_0）——#31 上釉靠它把釉刷到衣服上。
    const hairMask = def.slot === 'hair' ? alphaMaskOf(gltf.scene) : null
    if (hairMask) {
      mesh.material = hairMaterial(hairMask)
    } else if (def.slot === 'hair') {
      // 拿不到遮罩也不能退回共用的衣服材质：#31 上釉会往那份材质里注入釉层，
      // 发壳的 UV 不在这张图集上，一旦共用就会把袖口/手臂的釉色刷到头发上
      mesh.material = clayMaterial.clone()
    } else {
      // 每个分件一份材质：上釉要按件注入各自的釉层贴图（#31），共用一份就只能刷同一张图
      mesh.material = clayMaterial.clone()
    }
    mesh.castShadow = true
    mesh.receiveShadow = true
    // 骨架形变后包围球不准，被视锥裁掉就会整件消失
    mesh.frustumCulled = false

    // 摘出来挂到身体主网格下。挂上去以后本地矩阵不能留恒等——四块部位各自的偏移不同，
    // 恒等就等于吃躯干那一份（见 placePiece）
    mesh.removeFromParent()
    mesh.position.set(0, 0, 0)
    mesh.quaternion.identity()
    mesh.scale.set(1, 1, 1)
    mesh.matrixAutoUpdate = false
    mesh.matrix.identity()
    mesh.bind(skin.skeleton, IDENTITY_BIND)
    mesh.bindMode = THREE.DetachedBindMode
    mesh.visible = false
    skin.mesh.add(mesh)
    placePiece(mesh, def.slot)
    return mesh
  }

  /**
   * 把分件的本地矩阵设成「body 世界逆 × 目标部位世界」。
   *
   * 分件挂在 body 下，它的 matrixWorld = body.matrixWorld × 本地矩阵；这么一设，
   * matrixWorld 就精确等于目标部位那一份，和那块身体共用同一条「模型空间 → 世界」变换，
   * 蒙皮后的顶点才会跟身体重合。姿势切换会改部位 holder 的贴桌高度，所以同步时要重算。
   */
  function placePiece(mesh: THREE.SkinnedMesh, slot: OutfitSlotKey): void {
    const target = parts.figurePart(PART_OF_SLOT[slot])
    if (!target) {
      mesh.matrix.identity()
      return
    }
    skin.mesh.updateWorldMatrix(true, false)
    target.updateWorldMatrix(true, false)
    mesh.matrix.copy(skin.mesh.matrixWorld).invert().multiply(target.matrixWorld)
    mesh.matrixWorldNeedsUpdate = true
  }

  function syncOne(piece: Piece): void {
    placePiece(piece.mesh, piece.slot)
    const merged = parts.mergedMorphWeights()
    const influences = piece.mesh.morphTargetInfluences
    if (!influences) return
    for (const [name, index] of Object.entries(piece.dict)) influences[index] = merged[name] ?? 0
  }

  function applyVisibility(): void {
    const wanted = new Set(visiblePieces(current).map((p) => p.key))
    for (const piece of pieces.values()) piece.mesh.visible = wanted.has(piece.key)
  }

  const ready = Promise.all(
    OUTFIT_PIECES.map(async (def) => {
      try {
        const mesh = await build(def)
        if (!mesh || disposed) return
        const piece: Piece = { key: def.key, slot: def.slot, mesh, dict: mesh.morphTargetDictionary ?? {} }
        pieces.set(def.key, piece)
        syncOne(piece)
        applyVisibility()
      } catch (err) {
        // 单件坏掉不该让整个阶段打不开：记下来，选到那件时就是没有
        failed.add(def.key)
        console.error(`[outfit] ${def.key} 加载失败`, err)
      }
    }),
  ).then(() => undefined)

  /** 材质第一次参与阴干时记下湿泥端的颜色 / 粗糙度，之后每帧从基准重算，不累积漂移。 */
  let dryingBases: Map<THREE.MeshStandardMaterial, { color: THREE.Color; roughness: number }> | null = null
  function dryingMaterials(): Map<THREE.MeshStandardMaterial, { color: THREE.Color; roughness: number }> {
    if (dryingBases) return dryingBases
    const bases = new Map<THREE.MeshStandardMaterial, { color: THREE.Color; roughness: number }>()
    for (const piece of pieces.values()) {
      const mat = piece.mesh.material as THREE.MeshStandardMaterial
      if (!bases.has(mat)) bases.set(mat, { color: mat.color.clone(), roughness: mat.roughness })
    }
    dryingBases = bases
    return bases
  }

  function setDrying(t: number): void {
    const u = Math.min(Math.max(t, 0), 1)
    const wet = new THREE.Color(dryColorAt(0).color)
    const now = new THREE.Color(dryColorAt(u).color)
    const ratio = new THREE.Color(
      wet.r > 1e-9 ? now.r / wet.r : 1,
      wet.g > 1e-9 ? now.g / wet.g : 1,
      wet.b > 1e-9 ? now.b / wet.b : 1,
    )
    const gain = dryGainAt(u)
    for (const [mat, base] of dryingMaterials()) {
      mat.color.copy(base.color).multiply(ratio).multiplyScalar(gain)
      mat.roughness = base.roughness + (1 - base.roughness) * u
    }
  }

  return {
    ready,
    clayMaterial,
    setDrying,
    show(slots) {
      current = slots
      applyVisibility()
      // 穿鞋 = 脚踝以下的模型换成鞋（#44）：鞋自己的鞋头就是脚，脚不再从鞋里穿出来
      parts.setFootwear(wearsShoes(slots))
      for (const piece of visiblePieces(slots)) {
        const loaded = pieces.get(piece.key)
        if (loaded) syncOne(loaded)
      }
    },
    syncWeights() {
      for (const piece of pieces.values()) syncOne(piece)
    },
    wornMeshes() {
      const wanted = new Set(visiblePieces(current).map((p) => p.key))
      const out: Array<{ slot: OutfitSlotKey; mesh: THREE.SkinnedMesh }> = []
      for (const piece of pieces.values()) {
        if (wanted.has(piece.key)) out.push({ slot: piece.slot, mesh: piece.mesh })
      }
      return out
    },
    dispose() {
      disposed = true
      // 衣服 rig 收掉时把脚还回去：下一份 rig / 别的阶段重新 show 时再按穿着重新决定
      parts.setFootwear(false)
      for (const piece of pieces.values()) {
        piece.mesh.removeFromParent()
        piece.mesh.geometry.dispose()
        // 每个分件一份材质克隆（上釉按件注入），要逐份收
        ;(piece.mesh.material as THREE.Material).dispose()
      }
      pieces.clear()
      failed.clear()
      // 材质是共用的，只 dispose 一次；身体那份是另一实例，不受影响
      // 布纹是本件 clone 出来的，要连贴图一起收
      clayMaterial.map?.dispose()
      clayMaterial.dispose()
    },
  }
}
