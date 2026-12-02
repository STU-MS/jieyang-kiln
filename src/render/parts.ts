import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { assetId } from '../assets/manifest'
import shapeData from '../data/shape.json'
import splitData from '../data/split.json'
import type { Part, Split } from '../game/types'
import { PARTS } from '../sim/split'
import { poseOf, poseYaw } from '../sim/shape'
import { chunkRadius, chunkVolume, createClayMaterial, SPLIT_ANIM, SPLIT_SECONDS } from './clay'
import { createClayBlob, type BlobBall, type ClayBlob } from './metaball'
import { statureDelta } from './stature'

/**
 * ② 捏：人物部位网格。
 *
 * 一份裁剪过的 MakeHuman CC0 网格（`body.clay`）加载进来后按**骨骼权重**切成头 / 身 / 臂 / 腿四块，
 * 四块共享顶点数据、各有自己的索引，所以内存只多三份索引。切面不做封口片，靠部位之间轻微重叠遮挡
 * （设计文档 §2.2）。
 *
 * 泥块 → 部位的出生动画走「势场液态倒放」：部位内部按网格填满小球（只填实体内部，左右手臂之间自然空着），
 * 播放时这些球**先全部叠在球心**（看着就是那颗泥块球），再边移动边长大散到各自位置（= 一颗球摊成一簇球），
 * 同时泥块球收缩让位、整簇抬到部位高度，末段交叉淡出到真实网格。节奏与势场实现都和拆泥共用
 * （`SPLIT_ANIM` + `createClayBlob`），所以两段是同一个语言的正反播放。
 *
 * 体积：部位显示尺寸由「这块泥的体积 ÷ 部位体积」开立方反解（泥给多少，部位就有多大）；
 * 滑杆改形后用同一个体积反算统一缩放补偿，形变不改变泥量。
 *
 * 坐标：原点在桌面中心（rig.group 已挪到 tableTop），y 向上；部位在各自工位上方，底部贴桌面。
 */

const BIRTH = shapeData.birth

/** 出生动画时长（秒）：与拆泥同一个常量，倒放才是同一套节奏。 */
export const BIRTH_SECONDS = SPLIT_SECONDS
const DISPLAY = BIRTH.display
const FILL = BIRTH.fill
const BLOB = BIRTH.blob
const CAP = BIRTH.cap
/** 贴桌余量：躺下的部位背面与桌面共面会 z-fighting，表面会碎成一块块 */
const SEAT_CLEARANCE = BIRTH.pose.seatClearance
const TL = BIRTH.timeline
/** 拆泥动画的节奏表：出生动画倒着用同一份（fit / travel / stagger / swap / swapFade） */
const ANIM = SPLIT_ANIM
const STATIONS = splitData.stations as unknown as Record<Part, readonly [number, number]>
const DEFAULT_SPLIT = splitData.default as Split
/** 泥块的压扁比：出生动画第一帧必须和桌上那块扁球一模一样 */
const CHUNK_SQUASH = splitData.chunk.squash

/** 部位的骨架归组（骨骼名来自 MakeHuman 的 game_engine 骨架）。 */
function partOfBone(name: string): Part | null {
  if (name === 'head' || name === 'neck_01') return 'head'
  if (name === 'pelvis' || name === 'Root' || name.startsWith('spine_') || name.startsWith('clavicle_')) return 'body'
  if (name.includes('arm') || name.startsWith('hand_') || isFinger(name)) return 'arms'
  if (name.startsWith('thigh_') || name.startsWith('calf_') || name.startsWith('foot_') || name.startsWith('ball_')) return 'legs'
  return null
}

function isFinger(name: string): boolean {
  return /^(index|middle|pinky|ring|thumb)_/.test(name)
}

function isArmBone(name: string): boolean {
  return name.includes('arm') || name.startsWith('hand_') || isFinger(name)
}

function isLegBone(name: string): boolean {
  return name.startsWith('thigh_') || name.startsWith('calf_') || name.startsWith('foot_') || name.startsWith('ball_')
}

function sideOf(name: string): 'l' | 'r' | null {
  if (name.endsWith('_l')) return 'l'
  if (name.endsWith('_r')) return 'r'
  return null
}

export interface PartRig {
  readonly group: THREE.Group
  /** GLB 加载 + 切块完成；失败时 reject，调用方退回泥块继续渲染 */
  readonly ready: Promise<void>
  /** 拆泥比例 → 每个部位的显示尺寸（体积按占比） */
  setSplit(split: Split): void
  /** 出生动画某帧，p ∈ [0,1]：0 = 刚被点开的那团泥 */
  poseBirth(part: Part, p: number): void
  /** 直接显示成形后的部位（动画收尾 / 读档恢复） */
  showPart(part: Part): void
  /** 滑杆值 → morph 权重（原生 target 与 gen_* 都在这里生效） */
  setWeights(part: Part, weights: Record<string, number>): void
  /** 聚焦时拖动：转部位本身（横向 = 绕竖轴，纵向 = 前后倾一点，别掀到桌下去） */
  spin(part: Part, dx: number, dy: number): void
  /** 点选已出生的部位：射线打在可见的部位网格上就返回它 */
  hitTest(raycaster: THREE.Raycaster): Part | null
  /** 收起某部位（回到泥块状态）：网格与势场球都藏起来 */
  hidePart(part: Part): void
  /** 该部位在画面里的中心与半径（世界坐标）：镜头聚焦用 */
  frameOf(part: Part): { center: THREE.Vector3; radius: number; pitch: number } | null
  dispose(): void
}

interface PartSlot {
  /** 部位网格的挂点（工位上方，底部贴桌面） */
  readonly holder: THREE.Group
  readonly mesh: THREE.Mesh
  readonly material: THREE.MeshStandardMaterial
  /** 部位几何在原始网格坐标里的中心（x、z）与最低点（y），用于把部件摆到工位 */
  readonly offset: THREE.Vector3
  /** 这个部位自己的包围盒（只算自己的三角形，不是整张模型的） */
  readonly bounds: Bounds
  /** 未缩放的包围盒半尺寸 */
  readonly halfExtent: number
  /** 内部填充球按连通性分成的团（左右手臂各一团、头/身各一团），相对包围盒中心、未缩放 */
  readonly clusters: readonly FillCluster[]
  /** 所有填充球摊平（算包围盒用） */
  readonly balls: readonly FillBall[]
  /** 包围盒中心离底面的高度（部位本地坐标）：势场球以这里为原点 */
  readonly lift: number
  /** 该部位自己的几何（共享顶点 + 本部位的索引）：算体积用 */
  readonly geometry: THREE.BufferGeometry
  readonly index: Uint32Array
  /** 体积积分的参考点（包围盒中心），切开的部位用它当锥顶 */
  readonly pivot: THREE.Vector3
  /** 部位自身（静置、中性形变）的体积：显示缩放由泥块体积反解 */
  readonly volume: number
  /** 体积反解出来的显示缩放（拆泥占比变了才变） */
  displayScale: number
  /** 形变后的体积补偿缩放：滑杆只改形，不改泥量 */
  morphScale: number
  /** 当前朝向：拖动累积的偏航 / 俯仰 */
  turn: { yaw: number; pitch: number }
  /** 每个网格岛一个独立势场（见 ClusterField） */
  blobs: ClusterField[]
  /** 工位朝向：先绕世界 Y 转 yaw 让正面朝摄像机，再绕世界 Z 转 lie 躺到桌上 */
  readonly pose: THREE.Quaternion
  /** 聚焦这个部位时的俯角（弧度）：平躺的部件要大一点才看得见正面 */
  readonly focusPitch: number
  /** 朝向定下来之后，让部位最低点贴住桌面的竖直位移（holder 局部） */
  seatY: number
  /** 工位在桌面上的水平位置（出生动画的球从这里长出来） */
  readonly station: THREE.Vector2
}

/** 一个网格岛对应的势场与它的团数据。 */
interface ClusterField {
  readonly blob: ClayBlob
  /** 势场方块半边长（世界） */
  readonly extent: number
  /** 团质心（相对包围盒中心、未缩放） */
  readonly cx: number
  readonly cy: number
  readonly cz: number
  /** 这一团折成一颗球时的半径（未缩放） */
  readonly radius: number
  /** 团内成员（相对包围盒中心、未缩放） */
  readonly balls: readonly FillBall[]
  /** 团内合并补偿系数（成员全叠在质心时合成表面 = 团球） */
  memberFit: number
}

export function createPartRig(opts: { tableTop: THREE.Vector3 }): PartRig {
  const group = new THREE.Group()
  group.position.copy(opts.tableTop)

  const slots = {} as Record<Part, PartSlot | null>
  let split: Split = { ...DEFAULT_SPLIT }
  let disposed = false
  const ready = build()

  async function build(): Promise<void> {
    const gltf = await new GLTFLoader().loadAsync(assetId('body.clay').url)
    if (disposed) return
    const root = gltf.scene
    root.updateMatrixWorld(true)

    let source: THREE.SkinnedMesh | null = null
    root.traverse((obj) => {
      const mesh = obj as THREE.SkinnedMesh
      if (!source && mesh.isSkinnedMesh) source = mesh
    })
    if (!source) throw new Error('人物网格里没有蒙皮网格')

    const src: THREE.SkinnedMesh = source
    const geo = src.geometry
    const boneNames = skeletonNames(src)
    const partOfVertex = classifyVertices(geo, boneNames)
    const triangles = splitTriangles(geo, partOfVertex)

    const names = morphNames(src)
    const bones = bonePositions(src, boneNames)
    const generated = generateMorphs(geo, partOfVertex, bones, boneNames)
    for (const g of generated) {
      geo.morphAttributes.position.push(new THREE.BufferAttribute(g.delta, 3))
      names.push(g.name)
    }
    // morph 法线不同步（原生 target 的法线删掉，避免与生成式 target 数量对不上）；顶点法线仍在，光照够用
    delete geo.morphAttributes.normal

    for (const part of PARTS) {
      const idx = triangles[part]
      if (idx.length === 0) {
        slots[part] = null
        continue
      }
      const partGeo = new THREE.BufferGeometry()
      for (const [key, attr] of Object.entries(geo.attributes)) partGeo.setAttribute(key, attr)
      // morph 的 delta 数组直接共享（四块部位用同一批 target，只是各自的索引不同）
      partGeo.morphAttributes = geo.morphAttributes
      partGeo.morphTargetsRelative = geo.morphTargetsRelative
      const partIdx = idx
      partGeo.setIndex(new THREE.BufferAttribute(partIdx, 1))

      const material = createClayMaterial() as THREE.MeshStandardMaterial
      // 双面：没封上的切口（比如身体那条扭曲大环）看到的是泥色内壁，而不是穿到房间
      if (CAP.innerSide) material.side = THREE.DoubleSide
      const mesh = new THREE.Mesh(partGeo, material)
      mesh.visible = false
      mesh.castShadow = true
      mesh.receiveShadow = true
      mesh.morphTargetDictionary = names.reduce<Record<string, number>>((a, n, i) => {
        a[n] = i
        return a
      }, {})
      mesh.morphTargetInfluences = new Array(names.length).fill(0)

      const bounds = boundsOf(geo, partIdx)
      const offset = new THREE.Vector3(bounds.center.x, bounds.min.y, bounds.center.z)
      mesh.position.set(-offset.x, -offset.y, -offset.z)
      // 中性形变下的体积：显示尺寸与滑杆补偿都以它为基准
      const restVolume = volumeOf(partGeo, partIdx, [] as unknown as ArrayLike<number>, bounds.center)

      // 切口封口：部位是开口网格，不封的话侧面能看穿成空壳。封口面做成 mesh 的子对象，
      // 变换 / 可见性 / 透明度全都跟着 mesh 走，morph 权重也共享同一个数组。
      const capTris = CAP.enabled ? capCuts(geo, partIdx, CAP) : null
      const capGeo = capTris ? buildCap(geo, capTris, CAP.lift) : null
      if (capGeo) {
        const capMesh = new THREE.Mesh(capGeo, material)
        capMesh.morphTargetDictionary = mesh.morphTargetDictionary
        capMesh.morphTargetInfluences = mesh.morphTargetInfluences
        capMesh.castShadow = true
        capMesh.receiveShadow = true
        // 拾取只认部位主网格，封口面不参与
        capMesh.raycast = () => {}
        mesh.add(capMesh)
      }

      const holder = new THREE.Group()
      holder.add(mesh)
      group.add(holder)

      const clusters = fillClusters(partGeo, partIdx, bounds, restVolume)
      const flat = clusters.flatMap((c) => c.balls)

      slots[part] = {
        holder,
        mesh,
        material,
        offset,
        bounds,
        geometry: partGeo,
        index: partIdx,
        pivot: bounds.center.clone(),
        volume: restVolume,
        halfExtent: Math.max(bounds.half.x, bounds.half.y, bounds.half.z),
        clusters,
        balls: flat,
        lift: bounds.center.y - bounds.min.y,
        displayScale: 1,
        morphScale: 1,
        turn: { yaw: 0, pitch: 0 },
        blobs: [],
        pose: poseQuatOf(part),
        focusPitch: (poseOf(part).focusPitch * Math.PI) / 180,
        seatY: 0,
        station: new THREE.Vector2(STATIONS[part][0], STATIONS[part][1]),
      }
    }

    layout()
  }

  /**
   * 朝向定下来后让部位最低点贴住桌面。
   * 必须用「这个部位自己的包围盒」——四个部位共享同一份 position 属性，
   * three 的 Box3.setFromObject 取的是几何体整体包围盒（整张模型），会算错几十厘米。
   */
  function seat(slot: PartSlot): void {
    slot.holder.position.y = 0
    group.updateMatrixWorld(true)
    const box = boxOf(slot)
    // 贴桌留一点余量：躺下的部位背面正好和桌面共面会 z-fighting，表面会碎成一块块
    slot.seatY = group.position.y - box.min.y + SEAT_CLEARANCE
    slot.holder.position.y = slot.seatY
    group.updateMatrixWorld(true)
  }

  /** 部位包围盒放到世界坐标（用部位自己的 bounds × 当前变换）。 */
  function boxOf(slot: PartSlot): THREE.Box3 {
    // 用 mesh 的世界矩阵（holder 变换 × 网格自身 −offset 平移），包围盒才对得上渲染位置
    return new THREE.Box3(slot.bounds.min.clone(), slot.bounds.max.clone()).applyMatrix4(slot.mesh.matrixWorld)
  }

  /** 工位朝向：先绕世界 Y 转 yaw（正面朝摄像机），再绕世界 Z 转 lie（躺到桌上）。 */
  function poseQuatOf(part: Part): THREE.Quaternion {
    const lie = poseOf(part).lie * THREE.MathUtils.DEG2RAD
    const yaw = poseYaw() * THREE.MathUtils.DEG2RAD
    const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw)
    const qLie = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), lie)
    return qLie.multiply(qYaw)
  }

  /** 拖动累积的朝向（在工位朝向上再叠一层）。 */
  function dragQuat(slot: PartSlot): THREE.Quaternion {
    const e = new THREE.Euler(slot.turn.pitch, slot.turn.yaw, 0)
    return new THREE.Quaternion().setFromEuler(e)
  }

  /** 拆泥占比 → 显示缩放与工位摆放。部位体积随占比变，泥多的那条胳膊就是粗。 */
  function layout(): void {
    for (const part of PARTS) {
      const slot = slots[part]
      if (!slot) continue
      const share = Math.max(split[part], 1e-4)
      // 体积对应：这块泥的体积 = 部位显示体积 → 缩放 = (泥块体积 / 部位体积)^(1/3)
      const scale = DISPLAY.scaleGain * Math.cbrt(chunkVolume(share) / Math.max(slot.volume, 1e-9))
      slot.displayScale = scale
      slot.holder.position.set(slot.station.x, 0, slot.station.y)
      slot.holder.quaternion.copy(slot.pose).multiply(dragQuat(slot))
      // 缩放挂在 holder 上：部位自己的偏移量不变，形变补偿也只是乘一个标量
      slot.holder.scale.setScalar(scale * slot.morphScale)
      slot.mesh.scale.setScalar(1)
      slot.mesh.position.set(-slot.offset.x, -slot.offset.y, -slot.offset.z)
      seat(slot)
      disposeBlobs(slot)
    }
  }

  /** 每个网格岛建一个势场：手臂两团各一个，永远不会被势场连起来。 */
  function ensureBlobs(part: Part): PartSlot {
    const slot = slots[part]
    if (!slot) throw new Error(`没有部位网格：${part}`)
    if (slot.blobs.length > 0) return slot
    const total = slot.holder.scale.x
    const rot = new THREE.Matrix4().makeRotationFromQuaternion(slot.pose)
    slot.blobs = slot.clusters.map((cluster) => {
      // 场盒子只要装得下这一团的成员，不必覆盖整个部位 → 细手臂也能拿到高分辨率
      let reach = cluster.radius
      for (const ball of cluster.balls) {
        const local = new THREE.Vector3(ball.x - cluster.cx, ball.y - cluster.cy, ball.z - cluster.cz)
          .applyMatrix4(rot)
          .multiplyScalar(total)
        reach = Math.max(reach, local.length() + ball.radius * total)
      }
      // 场盒子还要装得下出生第一帧那颗球（半径 = 泥块半径）：球顶到盒壁时 marching cubes
      // 在盒面处不闭合，表面会破洞（白洞）。ballHeadroom 是留给盒壁的余量。
      const reachWorld = Math.max(reach * total, chunkRadius(split[part]) * BLOB.ballHeadroom, 0.02)
      const extent = reachWorld * 1.2
      const blob = createClayBlob(createClayMaterial(), {
        resolution: BLOB.resolution,
        maxPolyCount: BLOB.maxPolyCount,
        extent,
        squash: 1,
        // 部位势场不用「按占比换算半径」那套（球半径直接由采样给出），这个值只占位
        fieldRadius: 0.2,
      })
      blob.mesh.visible = false
      group.add(blob.mesh)
      return {
        blob,
        extent,
        cx: cluster.cx,
        cy: cluster.cy,
        cz: cluster.cz,
        radius: cluster.radius,
        balls: cluster.balls,
        memberFit: memberFitOf(cluster),
      }
    })
    return slot
  }

  /** 团内补偿：成员全叠在质心时，合成表面正好等于团球。 */
  function memberFitOf(cluster: FillCluster): number {
    const sumSq = cluster.balls.reduce((acc, b) => acc + b.radius * b.radius, 0)
    const merged = Math.sqrt((2 * sumSq) / (cluster.balls.length + 1))
    if (merged <= 1e-9) return 1
    return Math.min(Math.max(cluster.radius / merged, 0.05), 3)
  }

  function disposeBlobs(slot: PartSlot): void {
    for (const field of slot.blobs) {
      field.blob.dispose()
      group.remove(field.blob.mesh)
    }
    slot.blobs = []
  }

  const rig: PartRig = {
    group,
    ready,
    setSplit(next) {
      split = { ...next }
      layout()
    },
    poseBirth(part, p) {
      const slot = ensureBlobs(part)
      const t = clamp01(p)
      const mix = clamp01((t - ANIM.swap) / ANIM.swapFade)
      const splitK = eased(span(t, TL.split[0], TL.split[1])) // 一颗球 → 每岛一颗球
      const rise = eased(span(t, TL.travel[0], TL.travel[1])) // 抬到工位、按工位朝向躺好

      const total = slot.holder.scale.x
      const r0 = chunkRadius(split[part])
      // 竖向压扁始终是世界竖直方向：起点与桌面泥块一致（0.72），抬升中回到正球
      const squash = CHUNK_SQUASH + (1 - CHUNK_SQUASH) * rise
      const restY = r0 * squash
      const lift = slot.lift * total
      const rot = new THREE.Matrix4().makeRotationFromQuaternion(slot.pose)
      // 部位自身坐标（相对包围盒中心）→ 组坐标：先按工位朝向转（正面朝摄像机、身/手/脚躺平），再落到工位
      const anchor = new THREE.Vector3(slot.station.x, slot.seatY, slot.station.y)
      const toGroup = (x: number, y: number, z: number): THREE.Vector3 =>
        new THREE.Vector3(x, y + lift, z).applyMatrix4(rot).add(anchor)
      // 起点：工位上还没抬起来的那颗扁球
      const start = new THREE.Vector3(slot.station.x, restY, slot.station.y)

      const fields = slot.blobs
      const radii = fields.map((f) => f.radius * total * BLOB.fieldBias)
      const rMax = radii.reduce((a, b) => Math.max(a, b), 1e-6)
      // 阶段 1：各团的球叠在部位中心，统一缩到「合成后正好等于泥块半径」
      const shrink = Math.min(r0 / rMax, 1)
      const fit = shrink + (1 - shrink) * splitK

      fields.forEach((field, i) => {
        const blob = field.blob
        const extent = field.extent
        // 团球沿「自己质心的方向」从部位中心拉开（躺下以后就是朝各自该去的位置铺开）
        const target = toGroup(field.cx * total * splitK, field.cy * total * splitK, field.cz * total * splitK)
        blob.mesh.position.copy(start).lerp(target, rise)
        blob.mesh.scale.set(extent, extent * squash, extent)

        const balls: BlobBall[] = []
        const R = radii[i]
        if (splitK < 0.999) {
          if (R * fit > 1e-4) balls.push({ x: 0, y: 0, z: 0, radius: R * fit })
        } else {
          // 团内成员接手：全部先叠在团质心（合成表面 = 团球，交接无跳变），再边移动边长大
          const span0 = TL.spread[0] + (i / Math.max(fields.length, 1)) * FILL.staggerSpan * 0.5
          const end = Math.max(TL.spread[1], span0 + 0.05)
          field.balls.forEach((b, j) => {
            const late = (j / Math.max(field.balls.length - 1, 1)) * FILL.staggerSpan * 0.4
            const k = eased(span(t, span0 + late, end))
            // 成员在「团质心」坐标系里散开，同样按工位朝向转过去
            const local = new THREE.Vector3(b.x - field.cx, b.y - field.cy, b.z - field.cz)
              .applyMatrix4(rot)
              .multiplyScalar(total * k)
            const mFit = field.memberFit + (1 - field.memberFit) * k
            balls.push({
              x: local.x,
              y: local.y,
              z: local.z,
              radius: b.radius * total * BLOB.fieldBias * mFit,
            })
          })
        }

        blob.update(balls)
        blob.setOpacity(1 - mix)
      })

      fade(slot, mix)
    },
    showPart(part) {
      const slot = slots[part]
      if (!slot) return
      for (const field of slot.blobs) field.blob.setOpacity(0)
      fade(slot, 1)
    },
    hitTest(raycaster) {
      const meshes = PARTS.map((part) => slots[part]?.mesh).filter((m): m is THREE.Mesh => !!m && m.visible)
      if (meshes.length === 0) return null
      const hit = raycaster.intersectObjects(meshes, false)[0]
      if (!hit) return null
      return PARTS.find((part) => slots[part]?.mesh === hit.object) ?? null
    },
    spin(part, dx, dy) {
      const slot = slots[part]
      if (!slot) return
      slot.turn.yaw += dx * 0.01
      slot.turn.pitch = THREE.MathUtils.clamp(slot.turn.pitch + dy * 0.01, -0.3, 0.55)
      slot.holder.quaternion.copy(slot.pose).multiply(dragQuat(slot))
      seat(slot)
    },
    hidePart(part) {
      const slot = slots[part]
      if (!slot) return
      slot.mesh.visible = false
      disposeBlobs(slot)
    },
    frameOf(part) {
      const slot = slots[part]
      if (!slot) return null
      group.updateMatrixWorld(true)
      const box = boxOf(slot)
      return {
        center: box.getCenter(new THREE.Vector3()),
        radius: box.getSize(new THREE.Vector3()).length() / 2,
        pitch: slot.focusPitch,
      }
    },
    setWeights(part, weights) {
      const slot = slots[part]
      if (!slot) return
      const dict = slot.mesh.morphTargetDictionary ?? {}
      const influences = slot.mesh.morphTargetInfluences
      if (!influences) return
      for (const [name, index] of Object.entries(dict)) influences[index] = weights[name] ?? 0
      // 体积守恒：把形变后的体积算出来，用统一缩放补回去——滑杆只改形状，泥量始终就是那块泥
      const now = volumeOf(slot.geometry, slot.index, influences, slot.pivot)
      const ratio = now > 1e-12 ? Math.cbrt(slot.volume / now) : 1
      slot.morphScale = Math.min(Math.max(ratio, 0.6), 1.6)
      slot.holder.scale.setScalar(slot.displayScale * slot.morphScale)
    },
    dispose() {
      disposed = true
      for (const part of PARTS) {
        const slot = slots[part]
        if (!slot) continue
        disposeBlobs(slot)
        slot.mesh.geometry.dispose()
        slot.material.dispose()
        group.remove(slot.holder)
      }
    },
  }

  return rig

  // ─── 内部工具（闭包内共享 slots / split） ───

  function fade(slot: PartSlot, alpha: number): void {
    const mat = slot.material
    if (alpha <= 0.001) {
      slot.mesh.visible = false
      slot.mesh.castShadow = false
      return
    }
    slot.mesh.visible = true
    const opaque = alpha > 0.999
    if (mat.transparent === opaque) {
      mat.transparent = !opaque
      mat.depthWrite = opaque
      mat.needsUpdate = true
    }
    mat.opacity = opaque ? 1 : alpha
    slot.mesh.castShadow = opaque
  }
}

// ─── 网格切分 ───

function skeletonNames(mesh: THREE.SkinnedMesh): string[] {
  return mesh.skeleton.bones.map((b) => b.name)
}

/** 每个顶点的归属部位：取权重最大的那根骨。 */
function classifyVertices(geo: THREE.BufferGeometry, boneNames: readonly string[]): Part[] {
  const skinIndex = geo.attributes.skinIndex
  const skinWeight = geo.attributes.skinWeight
  const count = geo.attributes.position.count
  const out: Part[] = new Array(count)
  for (let v = 0; v < count; v++) {
    let best = -1
    let bestW = -1
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(v, k)
      if (w > bestW) {
        bestW = w
        best = skinIndex.getComponent(v, k)
      }
    }
    const part = best >= 0 ? partOfBone(boneNames[best] ?? '') : null
    out[v] = part ?? 'body'
  }
  return out
}

/** 三角形归属：三个顶点取多数（平票取第一个顶点）。 */
function splitTriangles(geo: THREE.BufferGeometry, partOfVertex: readonly Part[]): Record<Part, Uint32Array> {
  const index = geo.index
  if (!index) throw new Error('人物网格不是索引几何，切不了部位')
  const lists: Record<Part, number[]> = { head: [], body: [], arms: [], legs: [] }
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i)
    const b = index.getX(i + 1)
    const c = index.getX(i + 2)
    const pa = partOfVertex[a]
    const pb = partOfVertex[b]
    const pc = partOfVertex[c]
    const part = pa === pb || pa === pc ? pa : pb === pc ? pb : pa
    lists[part].push(a, b, c)
  }
  const out = {} as Record<Part, Uint32Array>
  for (const part of PARTS) out[part] = new Uint32Array(lists[part])
  return out
}

/** 读顶点坐标的最小接口（普通 / 交错 BufferAttribute 都能用） */
type CapSource = {
  getX(i: number): number
  getY(i: number): number
  getZ(i: number): number
}

/** 取第 i 个顶点的坐标 */
function vertexAt(src: CapSource, i: number, target: THREE.Vector3): THREE.Vector3 {
  return target.set(src.getX(i), src.getY(i), src.getZ(i))
}

/** 试着封一段弧：共面就剖分，不共面就从中点劈成两半递归，直到每段都近似共面。 */
function capChain(chain: number[], pos: CapSource, cfg: typeof CAP, out: number[]): void {
  const tried = capOne(chain, pos)
  if (tried && tried.ratio <= cfg.maxFaceRatio) {
    out.push(...tried.faces)
    return
  }
  // 已经小到不能再劈：宁可留个小口，也不吐重叠面（会穿出表面变亮片）
  if (chain.length < Math.max(cfg.minLoopVerts, 3) * 2) return
  const mid = chain.length >> 1
  capChain(chain.slice(0, mid), pos, cfg, out)
  capChain(chain.slice(mid), pos, cfg, out)
}

/** 把一段弧投影到最佳拟合平面、三角剖分，并返回「剖分面积 ÷ 投影多边形面积」。 */
function capOne(chain: number[], pos: CapSource): { faces: number[]; ratio: number } | null {
  if (chain.length < 3) return null
  const p = new THREE.Vector3()
  const nrm = new THREE.Vector3()
  const centroid = new THREE.Vector3()
  for (let i = 0; i < chain.length; i++) {
    const a = vertexAt(pos, chain[i], new THREE.Vector3())
    const b = vertexAt(pos, chain[(i + 1) % chain.length], new THREE.Vector3())
    nrm.x += (a.y - b.y) * (a.z + b.z)
    nrm.y += (a.z - b.z) * (a.x + b.x)
    nrm.z += (a.x - b.x) * (a.y + b.y)
    centroid.add(a)
  }
  centroid.divideScalar(chain.length)
  if (nrm.lengthSq() < 1e-16) return null
  nrm.normalize()
  const u = new THREE.Vector3(1, 0, 0)
  if (Math.abs(nrm.x) > 0.9) u.set(0, 1, 0)
  u.crossVectors(nrm, u).normalize()
  const v = new THREE.Vector3().crossVectors(nrm, u).normalize()
  const flat = chain.map((vi) => {
    vertexAt(pos, vi, p).sub(centroid)
    return new THREE.Vector2(p.dot(u), p.dot(v))
  })

  let poly = 0
  for (let i = 0; i < flat.length; i++) {
    const a = flat[i]
    const b = flat[(i + 1) % flat.length]
    poly += a.x * b.y - b.x * a.y
  }
  poly = Math.abs(poly) / 2
  if (poly < 1e-12) return null

  // three 自带的 earcut 实现，不引新依赖
  const tris = THREE.ShapeUtils.triangulateShape(flat, [])
  let cap = 0
  const faces: number[] = []
  for (const [i0, i1, i2] of tris) {
    const a = flat[i0]
    const b = flat[i1]
    const c = flat[i2]
    cap += Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2
    faces.push(chain[i0], chain[i1], chain[i2])
  }
  return { faces, ratio: cap / poly }
}

/**
 * 一条开边环常常是**几个口被短桥连成的链**（身体那条 354 点的大环就是 3 段），
 * 整条投影必然自交。按「相邻顶点间距 > 中位边长 × chainGap」处断开成弧，
 * 每段首尾连弦当闭合轮廓，各段独立封口——每段都近似共面，剖分不会跨出去。
 */
function splitLoop(loop: number[], geo: THREE.BufferGeometry, chainGap: number): number[][] {
  if (loop.length < 6) return [loop]
  const pos = geo.attributes.position
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const gaps: number[] = []
  for (let i = 0; i < loop.length; i++) {
    a.fromBufferAttribute(pos, loop[i])
    b.fromBufferAttribute(pos, loop[(i + 1) % loop.length])
    gaps.push(a.distanceTo(b))
  }
  const median = [...gaps].sort((x, y) => x - y)[gaps.length >> 1]
  const limit = median * chainGap
  const chains: number[][] = [[loop[0]]]
  for (let i = 1; i < loop.length; i++) {
    if (gaps[i - 1] > limit) chains.push([loop[i]])
    else chains[chains.length - 1].push(loop[i])
  }
  // 首尾本来相接就别断开
  if (chains.length > 1 && gaps[loop.length - 1] <= limit) chains[0] = [...chains.pop()!, ...chains[0]]
  return chains.filter((c) => c.length >= 3)
}

/**
 * 切口封口：部位是按骨骼权重从整张皮上切下来的**开口**网格，切口处是空壳，从侧面能看进去。
 * 做法是把「只被一个三角面用到的边」（开边）串成闭环，逐环投影到最佳拟合平面后三角剖分，
 * 把剖出来的索引加回部位。
 *
 * 关键：封口面**只复用切口上已有的顶点**，一个顶点都不新增 —— 所以 morph target 自动跟着
 * 封口面一起变形（M4 的滑杆不需要为它写任何绑定逻辑），也不多占一份 position / skin 内存。
 */
function capCuts(geo: THREE.BufferGeometry, idx: ArrayLike<number>, cfg: typeof CAP): number[] | null {
  const vertexCount = geo.attributes.position.count
  const triCount = Math.floor(idx.length / 3)
  // 一条边如果只被一个三角面用到，它就是切口边。key 用 min*count+max 压成整数
  const edges = new Map<number, number>()
  const key = (a: number, b: number): number => (a < b ? a * vertexCount + b : b * vertexCount + a)
  for (let t = 0; t < triCount; t++) {
    const a = idx[t * 3]
    const b = idx[t * 3 + 1]
    const c = idx[t * 3 + 2]
    for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
      const k = key(u, v)
      edges.set(k, (edges.get(k) ?? 0) + 1)
    }
  }

  const adj = new Map<number, number[]>()
  for (const [k, count] of edges) {
    if (count !== 1) continue
    const a = Math.floor(k / vertexCount)
    const b = k % vertexCount
    for (const [u, v] of [[a, b], [b, a]] as const) {
      const list = adj.get(u)
      if (list) list.push(v)
      else adj.set(u, [v])
    }
  }

  const loops: number[][] = []
  const seen = new Set<number>()
  for (const start of adj.keys()) {
    if (seen.has(start)) continue
    const loop = [start]
    seen.add(start)
    let cur = start
    for (;;) {
      const next = adj.get(cur)?.find((v) => !seen.has(v))
      if (next === undefined) break
      seen.add(next)
      loop.push(next)
      cur = next
    }
    if (loop.length >= Math.max(cfg.minLoopVerts, 3)) loops.push(...splitLoop(loop, geo, cfg.chainGap))
  }
  if (loops.length === 0) return null

  const pos = geo.attributes.position
  // 顶点 id 列表，每三个一组一个三角形
  const tris: number[] = []
  for (const chain of loops) capChain(chain, pos, cfg, tris)
  return tris.length > 0 ? tris : null
}

/**
 * 把封口三角形做成一个独立小网格。
 *
 * 不能直接拼进部位索引里复用皮肤顶点：皮肤顶点的法线朝外，封口面用了那套法线会被照成黑的
 * （看起来还像洞）。这里复制用到的顶点、复制它们对应的 morph delta、自己重算法线。
 * morph 的 delta 也复制了，所以拉滑杆时封口面跟皮肤一起动，不用额外绑定。
 */
function buildCap(geo: THREE.BufferGeometry, tris: readonly number[], lift: number): THREE.BufferGeometry | null {
  const pos = geo.attributes.position
  const nrm = geo.attributes.normal
  const remap = new Map<number, number>()
  const order: number[] = []
  for (const v of tris) {
    if (remap.has(v)) continue
    remap.set(v, order.length)
    order.push(v)
  }
  const count = order.length
  if (count === 0) return null

  // 顶点沿自己法线往内沉一点：封口面与皮肤共面会 z-fighting，边缘的锯齿也会闪
  const position = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    const v = order[i]
    position[i * 3] = pos.getX(v) - (nrm?.getX(v) ?? 0) * lift
    position[i * 3 + 1] = pos.getY(v) - (nrm?.getY(v) ?? 0) * lift
    position[i * 3 + 2] = pos.getZ(v) - (nrm?.getZ(v) ?? 0) * lift
  }

  const cap = new THREE.BufferGeometry()
  cap.setAttribute('position', new THREE.BufferAttribute(position, 3))
  cap.setIndex(tris.map((v) => remap.get(v)!))
  // morph delta 逐条照抄，条数与顺序必须与部位网格的 morphTargetDictionary 一致：
  // 每个 target 对应一个 BufferAttribute，拼成一条数组赋给 morphAttributes.position。
  // 只抄第一条会让封口面只跟 target 0 动——其余滑杆一拉，皮肤走了封口留在原地。
  // 用 getX/Y/Z 读：normalized 整数会自己归一化成米，与渲染用的值一致。
  const sources = geo.morphAttributes.position ?? []
  cap.morphAttributes.position = sources.map((src) => {
    const deltas = new Float32Array(count * 3)
    for (let i = 0; i < count; i++) {
      const v = order[i]
      deltas[i * 3] = src.getX(v)
      deltas[i * 3 + 1] = src.getY(v)
      deltas[i * 3 + 2] = src.getZ(v)
    }
    return new THREE.BufferAttribute(deltas, 3)
  })
  cap.morphTargetsRelative = geo.morphTargetsRelative
  cap.computeVertexNormals()
  return cap
}

interface Bounds {
  readonly min: THREE.Vector3
  readonly max: THREE.Vector3
  readonly center: THREE.Vector3
  readonly half: THREE.Vector3
}

function boundsOf(geo: THREE.BufferGeometry, idx: ArrayLike<number>): Bounds {
  const pos = geo.attributes.position
  const min = new THREE.Vector3(Infinity, Infinity, Infinity)
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
  const v = new THREE.Vector3()
  for (let i = 0; i < idx.length; i++) {
    v.fromBufferAttribute(pos, idx[i])
    min.min(v)
    max.max(v)
  }
  return { min, max, center: min.clone().add(max).multiplyScalar(0.5), half: max.clone().sub(min).multiplyScalar(0.5) }
}

/**
 * 直接读 morph delta 原始数组时的归一化系数。KHR_mesh_quantization 的 target 是
 * normalized 整数（Int16Array 等），`BufferAttribute.getX()` 会自动归一化，
 * 但绕过 getX、直接下标 `.array[midx]` 拿到的是 ±32767 的原始整数，必须乘这个系数。
 * 体积积分为了性能直接读数组，所以需要它；封口照拄用 getX/Y/Z，不需再乘。
 */
function morphScaleOf(attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): number {
  if (!attr.normalized) return 1
  const array = attr.array
  if (array instanceof Int8Array) return 1 / 127
  if (array instanceof Uint8Array) return 1 / 255
  if (array instanceof Int16Array) return 1 / 32767
  if (array instanceof Uint16Array) return 1 / 65535
  return 1
}

/**
 * 部位体积（三角形四面体带符号求和）。部位是按骨骼权重切开的开口网格，
 * 这里以包围盒中心为锥顶把切面补齐——对本游戏「泥量 → 尺寸」的换算够用，也不依赖封口片。
 */
function volumeOf(
  geo: THREE.BufferGeometry,
  idx: ArrayLike<number>,
  influences: ArrayLike<number>,
  pivot: THREE.Vector3,
): number {
  const pos = geo.attributes.position
  const morphs = geo.morphAttributes.position ?? []
  const relative = geo.morphTargetsRelative
  const base = new THREE.Vector3()
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const read = (v: number, out: THREE.Vector3): void => {
    base.fromBufferAttribute(pos, v)
    out.copy(base)
    for (let m = 0; m < morphs.length; m++) {
      const rawWeight = influences[m] ?? 0
      if (!rawWeight) continue
      const w = rawWeight * morphScaleOf(morphs[m])
      const arr = morphs[m].array
      if (relative) {
        out.x += arr[v * 3] * w
        out.y += arr[v * 3 + 1] * w
        out.z += arr[v * 3 + 2] * w
      } else {
        out.x += (arr[v * 3] - base.x) * w
        out.y += (arr[v * 3 + 1] - base.y) * w
        out.z += (arr[v * 3 + 2] - base.z) * w
      }
    }
    out.sub(pivot)
  }
  let sum = 0
  for (let i = 0; i < idx.length; i += 3) {
    read(idx[i], a)
    read(idx[i + 1], b)
    read(idx[i + 2], c)
    sum += a.dot(b.clone().cross(c)) / 6
  }
  return Math.abs(sum)
}

function morphNames(mesh: THREE.SkinnedMesh): string[] {
  const dict = mesh.morphTargetDictionary
  if (dict) {
    return Object.entries(dict)
      .sort((a, b) => a[1] - b[1])
      .map(([name]) => name)
  }
  // 没有 dictionary 时按 GLB 的 morph 顺序补名字（我们自己的裁剪脚本保留了 20 个原生 target）
  const count = mesh.geometry.morphAttributes.position?.length ?? 0
  return Array.from({ length: count }, (_, i) => `morph_${i}`)
}

// ─── 生成式 morph（MakeHuman 没有四肢/肩腰/头大小这类 target） ───

interface BonePositions {
  get(name: string): THREE.Vector3 | null
  getSide(prefix: 'upperarm' | 'thigh' | 'lowerarm' | 'calf', side: 'l' | 'r'): THREE.Vector3 | null
}

function bonePositions(mesh: THREE.SkinnedMesh, boneNames: readonly string[]): BonePositions {
  const toLocal = mesh.matrixWorld.clone().invert()
  const map = new Map<string, THREE.Vector3>()
  for (const bone of mesh.skeleton.bones) {
    map.set(bone.name, new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld).applyMatrix4(toLocal))
  }
  // 有些骨架把上臂写成 upperarm_l / lowerarm_l；按前缀取第一个命中的
  const byPrefix = (prefix: string): THREE.Vector3 | null => {
    for (const name of boneNames) {
      if (name.startsWith(prefix)) return map.get(name) ?? null
    }
    return null
  }
  return {
    get(name) {
      return map.get(name) ?? null
    },
    getSide(prefix, side) {
      return byPrefix(`${prefix}_${side}`)
    },
  }
}

interface GeneratedMorph {
  readonly name: string
  readonly delta: Float32Array
}

/**
 * 生成式 morph：按骨骼权重把「部位」整块做形变，写成顶点偏移（morph target 的 delta）。
 * 四肢的长短 / 粗细走**体积守恒**的缩放：加长就按 1/√k 变细，加粗就按 1/k² 变短。
 */
function generateMorphs(
  geo: THREE.BufferGeometry,
  partOfVertex: readonly Part[],
  bones: BonePositions,
  boneNames: readonly string[],
): GeneratedMorph[] {
  const pos = geo.attributes.position
  const skinIndex = geo.attributes.skinIndex
  const skinWeight = geo.attributes.skinWeight
  const normal = geo.attributes.normal
  const count = pos.count

  const weightWhere = (v: number, pred: (name: string) => boolean): number => {
    let sum = 0
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(v, k)
      if (w <= 0) continue
      const name = boneNames[skinIndex.getComponent(v, k)] ?? ''
      if (pred(name)) sum += w
    }
    return Math.min(1, sum)
  }

  const p = new THREE.Vector3()
  /** 同名通道合并（左右手共用 gen_hand_size 之类），最后再落成数组 */
  const merged = new Map<string, Float32Array>()
  const wanted = new Set(
    Object.values(shapeData.parts)
      .flatMap((part) => part.sliders)
      .flatMap((slider) => slider.channels)
      .map((channel) => channel.morph)
      .filter((name) => name.startsWith('gen_')),
  )

  const headPivot = bones.get('head')
  const spinePivot = bones.get('pelvis') ?? bones.get('spine_01')
  const front = headFrontDirection(geo, partOfVertex, bones)

  function add(name: string, fn: (v: number, x: number, y: number, z: number) => THREE.Vector3 | null): void {
    if (!wanted.has(name)) return
    let delta = merged.get(name)
    if (!delta) {
      delta = new Float32Array(count * 3)
      merged.set(name, delta)
    }
    for (let v = 0; v < count; v++) {
      p.fromBufferAttribute(pos, v)
      const d = fn(v, p.x, p.y, p.z)
      if (!d) continue
      delta[v * 3] += d.x
      delta[v * 3 + 1] += d.y
      delta[v * 3 + 2] += d.z
    }
  }

  // 头整体缩放：以头顶骨为支点放 8%
  if (headPivot) {
    const pivot = headPivot.clone()
    add('gen_head_scale', (v, x, y, z) => {
      const w = weightWhere(v, (n) => n === 'head')
      if (w <= 0) return null
      return new THREE.Vector3(x - pivot.x, y - pivot.y, z - pivot.z).multiplyScalar(0.08 * w)
    })
  }

  // 脸颊鼓出：脸前半、下巴到眼之间的区域沿法线往外推
  if (headPivot && normal) {
    const pivot = headPivot.clone()
    add('gen_cheek_puff', (v, x, y, z) => {
      const w = weightWhere(v, (n) => n === 'head' || n === 'neck_01')
      if (w <= 0) return null
      const rel = new THREE.Vector3(x - pivot.x, y - pivot.y, z - pivot.z)
      const flat = new THREE.Vector3(rel.x, 0, rel.z)
      if (flat.lengthSq() < 1e-10) return null
      const frontness = Math.max(0, flat.normalize().dot(front))
      if (frontness <= 0) return null
      const h = clamp01((rel.y + 0.06) / 0.12) // 0 = 下巴附近，1 = 眼以上
      const band = Math.max(0, 1 - Math.abs(h - 0.42) / 0.28)
      const k = 0.012 * w * frontness * band
      if (k <= 0) return null
      return new THREE.Vector3(normal.getX(v), normal.getY(v), normal.getZ(v)).multiplyScalar(k)
    })

    // 眉毛上翘：眼以上的前半张脸往上提一点
    add('gen_brow_tilt', (v, x, y, z) => {
      const w = weightWhere(v, (n) => n === 'head')
      if (w <= 0) return null
      const rel = new THREE.Vector3(x - pivot.x, y - pivot.y, z - pivot.z)
      const flat = new THREE.Vector3(rel.x, 0, rel.z)
      if (flat.lengthSq() < 1e-10) return null
      const frontness = Math.max(0, flat.normalize().dot(front))
      const h = clamp01((rel.y + 0.04) / 0.14)
      const band = Math.max(0, 1 - Math.abs(h - 0.74) / 0.16)
      const k = 0.01 * w * frontness * band
      if (k <= 0) return null
      return new THREE.Vector3(0, k, 0)
    })
  }

  // 身体高矮：躯干沿竖直轴缩放，截面按体积守恒收放
  // 原生 height_tall / height_short 是全身身高 morph——躯干那部分主要是整体上移
  //（平均 +0.55 m，包围盒只从 0.643 m 拉到 0.868 m），拖起来像「挪位置 + 变大小」，
  // 所以高矮改成运行时按骨骼权重生成，只用 pelvis / spine / clavicle 的顶点。
  const bodyPivot = bodyPivotOf(geo, partOfVertex)
  if (bodyPivot) {
    const pivot = bodyPivot
    const stature = (k: number) => (v: number, x: number, y: number, z: number) => {
      const w = weightWhere(v, (n) => n === 'pelvis' || n === 'Root' || n.startsWith('spine_') || n.startsWith('clavicle_'))
      if (w <= 0) return null
      const d = statureDelta({ x: x - pivot.x, y: y - pivot.y, z: z - pivot.z }, k)
      return new THREE.Vector3(d.x, d.y, d.z).multiplyScalar(w)
    }
    add('gen_body_height_tall', stature(1.12))
    add('gen_body_height_short', stature(1 / 1.12))
  }

  // 肩宽：锁骨 / 上臂权重区沿 x 往外开
  if (spinePivot) {
    const cx = spinePivot.x
    add('gen_shoulder', (v, x) => {
      const w = weightWhere(v, (n) => n.startsWith('clavicle_') || n.startsWith('upperarm_'))
      if (w <= 0) return null
      const sign = x >= cx ? 1 : -1
      return new THREE.Vector3(sign * 0.03 * w, 0.008 * w, 0)
    })

    // 腰粗：腰一圈径向变粗 10%
    const px = spinePivot.x
    const pz = spinePivot.z
    add('gen_waist', (v, x, _y, z) => {
      const w = weightWhere(v, (n) => n === 'spine_01' || n === 'pelvis' || n === 'spine_02')
      if (w <= 0) return null
      return new THREE.Vector3((x - px) * 0.1 * w, 0, (z - pz) * 0.1 * w)
    })
  }

  // 四肢：长短 / 粗细（体积守恒）
  for (const side of ['l', 'r'] as const) {
    const shoulder = bones.getSide('upperarm', side)
    const wrist = bones.get(`hand_${side}`) ?? bones.getSide('lowerarm', side)
    if (shoulder && wrist) {
      const limb = { a: shoulder, b: wrist, pred: (n: string) => isArmBone(n) && sideOf(n) === side }
      pushLimbMorphs(add, weightWhere, limb, 'gen_arm_length', 'gen_arm_thickness')
      // 手大：以手腕为支点放大 25%
      const pivot = wrist.clone()
      add('gen_hand_size', (v, x, y, z) => {
        const w = weightWhere(v, (n) => (n.startsWith('hand_') || isFinger(n)) && sideOf(n) === side)
        if (w <= 0) return null
        return new THREE.Vector3(x - pivot.x, y - pivot.y, z - pivot.z).multiplyScalar(0.25 * w)
      })
    }

    const hip = bones.getSide('thigh', side)
    const ankle = bones.get(`foot_${side}`) ?? bones.getSide('calf', side)
    if (hip && ankle) {
      const limb = { a: hip, b: ankle, pred: (n: string) => isLegBone(n) && sideOf(n) === side }
      pushLimbMorphs(add, weightWhere, limb, 'gen_leg_length', 'gen_leg_thickness')
      const pivot = ankle.clone()
      add('gen_foot_size', (v, x, y, z) => {
        const w = weightWhere(v, (n) => (n.startsWith('foot_') || n.startsWith('ball_')) && sideOf(n) === side)
        if (w <= 0) return null
        return new THREE.Vector3(x - pivot.x, y - pivot.y, z - pivot.z).multiplyScalar(0.22 * w)
      })
    }
  }

  // 没被上面覆盖到的生成式通道（数据表新增时）补一条零 delta，避免权重指向不存在的 target
  for (const name of wanted) {
    if (!merged.has(name)) merged.set(name, new Float32Array(count * 3))
  }
  return [...merged].map(([name, delta]) => ({ name, delta }))
}

function pushLimbMorphs(
  add: (name: string, fn: (v: number, x: number, y: number, z: number) => THREE.Vector3 | null) => void,
  weightWhere: (v: number, pred: (name: string) => boolean) => number,
  limb: { a: THREE.Vector3; b: THREE.Vector3; pred: (name: string) => boolean },
  lengthName: string,
  thicknessName: string,
): void {
  const axis = limb.b.clone().sub(limb.a)
  if (axis.lengthSq() < 1e-10) return
  axis.normalize()
  const pivot = limb.a.clone()

  const scale = (axial: number, radial: number) => (v: number, x: number, y: number, z: number) => {
    const w = weightWhere(v, limb.pred)
    if (w <= 0) return null
    const rel = new THREE.Vector3(x - pivot.x, y - pivot.y, z - pivot.z)
    const along = rel.dot(axis)
    const radialVec = rel.clone().addScaledVector(axis, -along)
    return new THREE.Vector3()
      .addScaledVector(axis, along * (axial - 1))
      .addScaledVector(radialVec, radial - 1)
      .multiplyScalar(w)
  }

  // 长短：拉长 12%，径向按 1/√1.12 变细（体积不变）
  add(lengthName, scale(1.12, 1 / Math.sqrt(1.12)))
  // 粗细：径向变粗 12%，轴向按 1/1.12² 缩短（体积不变）
  add(thicknessName, scale(1 / (1.12 * 1.12), 1.12))
}

/**
 * 躯干高矮的缩放支点：水平取包围盒中心、竖直取底面。
 * 支点在底面时变高只往上长，不会把胯部压进台面里。
 */
function bodyPivotOf(geo: THREE.BufferGeometry, partOfVertex: readonly Part[]): THREE.Vector3 | null {
  const pos = geo.attributes.position
  const min = new THREE.Vector3(Infinity, Infinity, Infinity)
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
  for (let v = 0; v < pos.count; v++) {
    if (partOfVertex[v] !== 'body') continue
    min.x = Math.min(min.x, pos.getX(v))
    min.y = Math.min(min.y, pos.getY(v))
    min.z = Math.min(min.z, pos.getZ(v))
    max.x = Math.max(max.x, pos.getX(v))
    max.y = Math.max(max.y, pos.getY(v))
    max.z = Math.max(max.z, pos.getZ(v))
  }
  if (!Number.isFinite(min.x)) return null
  return new THREE.Vector3((min.x + max.x) / 2, min.y, (min.z + max.z) / 2)
}

/** 判定「脸朝哪边」：头部前半张脸的顶点在水平面上偏出去最多的方向。 */
function headFrontDirection(geo: THREE.BufferGeometry, partOfVertex: readonly Part[], bones: BonePositions): THREE.Vector3 {
  const head = bones.get('head')
  const pos = geo.attributes.position
  if (!head) return new THREE.Vector3(0, 0, 1)
  const acc = new THREE.Vector3()
  for (let v = 0; v < pos.count; v++) {
    if (partOfVertex[v] !== 'head') continue
    const dx = pos.getX(v) - head.x
    const dz = pos.getZ(v) - head.z
    const len = Math.hypot(dx, dz)
    if (len <= 0) continue
    // 只统计头部中段（鼻子、颧骨一带），避开后脑
    acc.x += (dx / len) * len
    acc.z += (dz / len) * len
  }
  if (acc.lengthSq() < 1e-10) return new THREE.Vector3(0, 0, 1)
  acc.y = 0
  return acc.normalize()
}

// ─── 部位内部的填充球（出生动画的终点） ───

interface Triangles {
  /** 每个三角形 9 个数（a、b、c 三个顶点） */
  readonly pos: Float32Array
  /** 每个三角形 3 个数的面法线（朝外） */
  readonly nrm: Float32Array
  /** 每个三角形的包围盒：6 个数（min xyz、max xyz），用于快速剔除 */
  readonly box: Float32Array
  /** 每个三角形属于哪个网格岛（左右手臂是两个岛） */
  readonly island: Int32Array
  readonly count: number
  readonly islandCount: number
}

/** 网格岛：部位是两个分离的壳（左右手臂 / 左右腿）时，靠连通性把它们分开。 */
function meshIslands(idx: ArrayLike<number>, vertexCount: number): { triIsland: Int32Array; count: number } {
  const parent = new Int32Array(vertexCount)
  for (let i = 0; i < vertexCount; i++) parent[i] = i
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }
  const tris = Math.floor(idx.length / 3)
  for (let t = 0; t < tris; t++) {
    const a = idx[t * 3]
    const b = idx[t * 3 + 1]
    const c = idx[t * 3 + 2]
    union(a, b)
    union(b, c)
  }
  const ids = new Map<number, number>()
  const triIsland = new Int32Array(tris)
  for (let t = 0; t < tris; t++) {
    const root = find(idx[t * 3])
    let id = ids.get(root)
    if (id === undefined) {
      id = ids.size
      ids.set(root, id)
    }
    triIsland[t] = id
  }
  return { triIsland, count: ids.size }
}

function trianglesOf(geo: THREE.BufferGeometry, idx: ArrayLike<number>): Triangles {
  const attr = geo.attributes.position
  const count = Math.floor(idx.length / 3)
  const islands = meshIslands(idx, attr.count)
  const pos = new Float32Array(count * 9)
  const nrm = new Float32Array(count * 3)
  const box = new Float32Array(count * 6)
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  for (let t = 0; t < count; t++) {
    a.fromBufferAttribute(attr, idx[t * 3])
    b.fromBufferAttribute(attr, idx[t * 3 + 1])
    c.fromBufferAttribute(attr, idx[t * 3 + 2])
    pos.set([a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z], t * 9)
    const n = b.clone().sub(a).cross(c.clone().sub(a)).normalize()
    nrm.set([n.x, n.y, n.z], t * 3)
    box.set(
      [
        Math.min(a.x, b.x, c.x),
        Math.min(a.y, b.y, c.y),
        Math.min(a.z, b.z, c.z),
        Math.max(a.x, b.x, c.x),
        Math.max(a.y, b.y, c.y),
        Math.max(a.z, b.z, c.z),
      ],
      t * 6,
    )
  }
  return { pos, nrm, box, island: islands.triIsland, count, islandCount: islands.count }
}

/** 点到三角形表面最近距离 + 是否在实体内部（按最近面的外法线定向）。 */
function nearestSurface(tris: Triangles, p: THREE.Vector3): { dist: number; inside: boolean; tri: number } {
  let best = Infinity
  let bestT = -1
  for (let t = 0; t < tris.count; t++) {
    // 先用三角面包围盒快速剔除
    const b = t * 6
    const dx = Math.max(tris.box[b] - p.x, 0, p.x - tris.box[b + 3])
    const dy = Math.max(tris.box[b + 1] - p.y, 0, p.y - tris.box[b + 4])
    const dz = Math.max(tris.box[b + 2] - p.z, 0, p.z - tris.box[b + 5])
    if (dx * dx + dy * dy + dz * dz >= best) continue
    const i = t * 9
    const d = pointTriangleDistanceSq(p, tris.pos[i], tris.pos[i + 1], tris.pos[i + 2], tris.pos[i + 3], tris.pos[i + 4], tris.pos[i + 5], tris.pos[i + 6], tris.pos[i + 7], tris.pos[i + 8])
    if (d < best) {
      best = d
      bestT = t
    }
  }
  if (bestT < 0) return { dist: Infinity, inside: false, tri: -1 }
  const n = bestT * 3
  // 最近点方向与面外法线的夹角 → 判定内外（局部凸性足够用，左右手臂各判各的，不会互相连）
  const i = bestT * 9
  const cp = closestPointOnTriangle(p, tris.pos[i], tris.pos[i + 1], tris.pos[i + 2], tris.pos[i + 3], tris.pos[i + 4], tris.pos[i + 5], tris.pos[i + 6], tris.pos[i + 7], tris.pos[i + 8])
  const inside = (p.x - cp.x) * tris.nrm[n] + (p.y - cp.y) * tris.nrm[n + 1] + (p.z - cp.z) * tris.nrm[n + 2] < 0
  return { dist: Math.sqrt(best), inside, tri: bestT }
}

function closestPointOnTriangle(p: THREE.Vector3, ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): THREE.Vector3 {
  const abx = bx - ax
  const aby = by - ay
  const abz = bz - az
  const acx = cx - ax
  const acy = cy - ay
  const acz = cz - az
  const apx = p.x - ax
  const apy = p.y - ay
  const apz = p.z - az
  const d1 = abx * apx + aby * apy + abz * apz
  const d2 = acx * apx + acy * apy + acz * apz
  if (d1 <= 0 && d2 <= 0) return new THREE.Vector3(ax, ay, az)
  const bpx = p.x - bx
  const bpy = p.y - by
  const bpz = p.z - bz
  const d3 = abx * bpx + aby * bpy + abz * bpz
  const d4 = acx * bpx + acy * bpy + acz * bpz
  if (d3 >= 0 && d4 <= d3) return new THREE.Vector3(bx, by, bz)
  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    return new THREE.Vector3(ax + abx * v, ay + aby * v, az + abz * v)
  }
  const cpx = p.x - cx
  const cpy = p.y - cy
  const cpz = p.z - cz
  const d5 = abx * cpx + aby * cpy + abz * cpz
  const d6 = acx * cpx + acy * cpy + acz * cpz
  if (d6 >= 0 && d5 <= d6) return new THREE.Vector3(cx, cy, cz)
  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    return new THREE.Vector3(ax + acx * w, ay + acy * w, az + acz * w)
  }
  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6))
    return new THREE.Vector3(bx + (cx - bx) * w, by + (cy - by) * w, bz + (cz - bz) * w)
  }
  const denom = 1 / (va + vb + vc)
  const v = vb * denom
  const w = vc * denom
  return new THREE.Vector3(ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w)
}

function pointTriangleDistanceSq(p: THREE.Vector3, ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): number {
  const q = closestPointOnTriangle(p, ax, ay, az, bx, by, bz, cx, cy, cz)
  const dx = p.x - q.x
  const dy = p.y - q.y
  const dz = p.z - q.z
  return dx * dx + dy * dy + dz * dz
}

/**
 * 部位内部填球：按「体积 ÷ 每部位球数」反解网格间距（球数封顶，保证势场不超预算），
 * 只留实体内部的采样点，半径取「间距 × 比例」与「局部厚度 × 系数」的较小者。
 * 左右手臂之间的空档在网格之外，天然没有球——势场不会把两条手臂黏成蹼。
 */
function fillClusters(
  geo: THREE.BufferGeometry,
  idx: ArrayLike<number>,
  bounds: Bounds,
  volume: number,
): FillCluster[] {
  // 间距由「部位体积 ÷ 目标球数 ÷ 填充率」反解：大部位球变少、球变大，小部位反之，总数始终封顶
  let spacing = Math.max(Math.cbrt(volume / Math.max(FILL.perPart, 1) / FILL.packing), 1e-4)
  const tris = trianglesOf(geo, idx)
  // 太稀（可能被判成「都在外面」或者只剩几颗）就把网格加密再采一次
  let samples = sampleGrid(bounds, tris, spacing)
  if (samples.length < 8) {
    spacing *= 0.6
    samples = sampleGrid(bounds, tris, spacing)
  }

  // 按「最近三角面所属的网格岛」分团：左右手臂是两个岛，永远不会被并成一团。
  // 不用球间距离聚类——手臂垂在身侧时两臂空隙还没有球半径大，距离聚类一定会连起来。
  const byIsland = new Map<number, { x: number; y: number; z: number; radius: number }[]>()
  for (const s of samples) {
    if (s.island < 0) continue
    const list = byIsland.get(s.island)
    const ball = { x: s.x, y: s.y, z: s.z, radius: s.radius }
    if (list) list.push(ball)
    else byIsland.set(s.island, [ball])
  }

  const islands = [...byIsland.values()].filter((list) => list.length >= 3)
  const clusterOf = (list: FillBall[]): FillCluster => {
    const c = centroid(list)
    return { cx: c.x, cy: c.y, cz: c.z, radius: 0, balls: list }
  }
  let raw = islands.map(
    (list) => ({ ...clusterOf(list), radius: Math.cbrt((3 * (volume * (list.length / Math.max(samples.length, 1)))) / (4 * Math.PI)) }),
  )
  // 只有「左右对称的两块」（手臂、腿）才真的分成两团。
  // 头 / 身上偶尔也会切出多个岛（内壳、眼睛之类的碎片），那不是要分开摊开的东西，合回一团。
  if (raw.length > 1 && !isMirrorPair(raw)) raw = [clusterOf(islands.flat())]
  const clusters = raw.map(({ cx, cy, cz, balls }) => ({ cx, cy, cz, radius: 0, balls }))

  const trimmed = trimClusters(clusters, FILL.perPart)
  const total = trimmed.reduce((acc, c) => acc + c.balls.length, 0)
  // 团球半径：把「这个部位分到的泥」按各团球数分给它。球之间重叠 ~50%，
  // 直接把球体积相加会把团球放大两三倍（动画一开始就是一坨大球）。
  return trimmed.map((c) => ({
    ...c,
    radius: Math.cbrt((3 * (volume * (c.balls.length / Math.max(total, 1)))) / (4 * Math.PI)),
  }))
}

/** 一颗填充球（相对部位包围盒中心、未缩放） */
interface FillBall {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly radius: number
}

/** 一团填充球（一个网格岛）：出生动画里先折成一颗球，再摊开 */
interface FillCluster {
  /** 团质心（相对包围盒中心、未缩放） */
  readonly cx: number
  readonly cy: number
  readonly cz: number
  /** 这一团折成一颗球时的半径（未缩放） */
  readonly radius: number
  readonly balls: FillBall[]
}

/** 两块是不是镜像对称的一对（左右手臂 / 左右腿）：质心在 x 轴两侧、半径与球数相近。 */
function isMirrorPair(clusters: readonly FillCluster[]): boolean {
  if (clusters.length !== 2) return false
  const [a, b] = clusters
  const opposite = a.cx * b.cx < 0 && Math.abs(a.cx) > 0.03 && Math.abs(b.cx) > 0.03
  if (!opposite) return false
  const rm = Math.max(a.radius, b.radius)
  const nm = Math.max(a.balls.length, b.balls.length)
  return Math.abs(a.radius - b.radius) / rm < 0.3 && Math.abs(a.balls.length - b.balls.length) / nm < 0.4
}

/** 按各团体积（这里用球数近似）分配球数预算，保证左右手臂各拿各的份额。 */
function trimClusters(clusters: FillCluster[], budget: number): FillCluster[] {
  const totalBalls = clusters.reduce((acc, c) => acc + c.balls.length, 0)
  if (totalBalls <= budget) return clusters.map(withCentroidSort)
  return clusters.map((c) => {
    const keep = Math.max(3, Math.round((budget * c.balls.length) / totalBalls))
    const balls = c.balls.length <= keep ? c.balls : stride(c.balls, keep)
    return withCentroidSort({ ...c, balls })
  })
}

/** 等距抽样：保留覆盖范围，不偏向某一头。 */
function stride(balls: readonly FillBall[], keep: number): FillBall[] {
  const step = balls.length / keep
  const out: FillBall[] = []
  for (let i = 0; i < keep; i++) out.push(balls[Math.min(balls.length - 1, Math.floor(i * step))])
  return out
}

/** 团内球按离团质心由近到远排好（展开时先中心后外缘）。 */
function withCentroidSort(c: FillCluster): FillCluster {
  const balls = [...c.balls].sort(
    (a, b) =>
      (a.x - c.cx) ** 2 + (a.y - c.cy) ** 2 + (a.z - c.cz) ** 2 -
      ((b.x - c.cx) ** 2 + (b.y - c.cy) ** 2 + (b.z - c.cz) ** 2),
  )
  return { ...c, balls }
}

/** 球心按体积加权（用半径立方近似体积）。 */
function centroid(balls: readonly FillBall[]): { x: number; y: number; z: number } {
  let w = 0
  let x = 0
  let y = 0
  let z = 0
  for (const b of balls) {
    const vol = b.radius ** 3
    w += vol
    x += b.x * vol
    y += b.y * vol
    z += b.z * vol
  }
  if (w <= 0) return { x: balls[0]?.x ?? 0, y: balls[0]?.y ?? 0, z: balls[0]?.z ?? 0 }
  return { x: x / w, y: y / w, z: z / w }
}

/** 按给定间距在部位包围盒里打网格，采实体内部的点。 */
function sampleGrid(
  bounds: Bounds,
  tris: Triangles,
  spacing: number,
): { x: number; y: number; z: number; radius: number; island: number }[] {
  const out: { x: number; y: number; z: number; radius: number; island: number }[] = []
  const p = new THREE.Vector3()
  // 注意：这里**不能**按扫描顺序截断预算。手臂是左右两块，x 扫描会先把一侧抽满，
  // 另一侧一颗都采不到，聚类就只剩一团（动画看起来「缩成一坨」）。截断放到聚类之后按体积分。
  for (let x = bounds.min.x + spacing * 0.5; x < bounds.max.x; x += spacing) {
    for (let y = bounds.min.y + spacing * 0.5; y < bounds.max.y; y += spacing) {
      for (let z = bounds.min.z + spacing * 0.5; z < bounds.max.z; z += spacing) {
        p.set(x, y, z)
        const hit = nearestSurface(tris, p)
        if (!hit.inside || hit.dist <= 0) continue
        // 只采「贴着表面的一层壳」。部位是按骨骼切开的开口网格，切面外法线会朝里，
        // 深处的点会被误判成内部（手臂会把两臂之间的躯干也填满）——壳层离表面近，误判区采不到。
        if (hit.dist > spacing * FILL.shellDepth) continue
        // 半径：球半径与间距挂钩，最薄处也不缩成针尖
        const radius = Math.max(Math.min(spacing * FILL.radiusRatio, hit.dist * 2), spacing * FILL.minRadius)
        // 球心要够靠里，球才不会冒出表面
        if (hit.dist < radius * FILL.insideInset) continue
        // 同一个位置只留一颗：叠球会让势场过强、表面鼓包
        let crowded = false
        for (const o of out) {
          const dx = o.x - x
          const dy = o.y - y
          const dz = o.z - z
          const gap = Math.min(o.radius, radius) * 0.9
          if (dx * dx + dy * dy + dz * dz < gap * gap) {
            crowded = true
            break
          }
        }
        if (crowded) continue
        out.push({
          x: x - bounds.center.x,
          y: y - bounds.center.y,
          z: z - bounds.center.z,
          radius,
          island: hit.tri >= 0 ? tris.island[hit.tri] : -1,
        })
      }
    }
  }
  // 由近到远：展开时先中心后外缘，读起来是「从泥团里长出来」
  return out
}

/** 把 t 从 [a,b] 线性映射到 [0,1]（越界夹紧）。 */
function span(t: number, a: number, b: number): number {
  return clamp01((t - a) / Math.max(b - a, 1e-4))
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v))
}

function eased(t: number): number {
  const c = clamp01(t)
  return c * c * (3 - 2 * c)
}
