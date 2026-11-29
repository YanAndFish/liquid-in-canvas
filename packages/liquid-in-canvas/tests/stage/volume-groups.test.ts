import type { BackdropBlur } from '../../src/liquid-glass/blur.hot'
import type { VolumeSurface } from '../../src/liquid-glass/fusion.hot'
import { describe, expect, it } from 'vitest'
import { HEADER_FLOATS } from '../../src/frame'
import { DrawList } from '../../src/frame.hot'
import { MASK_FLOATS } from '../../src/liquid-glass/content-shader'
import { parseGlassOptions } from '../../src/liquid-glass/options'
import { memberCornered } from '../../src/liquid-glass/volume-members.hot'
import { createMaskedBlitShader, VOLUME_GROUP_FLOATS, VOLUME_MEMBER_FLOATS } from '../../src/liquid-glass/volume-shader'
import { VolumeGroups, VolumePlanner, writeVolumeGroup } from '../../src/liquid-glass/VolumeGroups.hot'
import { glassVolumeRenderOrder } from '../../src/render-order'
import { createFakeGpu } from '../helpers/fake-gpu'

function surface(id: number, left: number, attributes: Record<string, string> = {}): VolumeSurface {
  const element = document.createElement('div')
  for (const [name, value] of Object.entries(attributes))
    element.setAttribute(name, value)
  const options = parseGlassOptions(element, 'light')
  return {
    id,
    left,
    top: 0,
    width: 100,
    height: 100,
    layer: options.layer,
    host: null,
    clip: [0, 0, 1000, 1000],
    opacity: 1,
    brightness: 1,
    paintOrder: 0,
    press: 0,
    materialize: 1,
    options,
    fusion: options.fusion,
  }
}

const SHADING = {
  scale: 1,
  pixelWidth: 2000,
  pixelHeight: 1200,
  cssWidth: 1000,
  cssHeight: 600,
  split: Infinity,
}

function setup() {
  const fake = createFakeGpu()
  const blur = {
    views: [{}, {}, {}, {}, {}],
    generation: 0,
  } as unknown as BackdropBlur
  const groups = new VolumeGroups(fake.gpu, [blur])
  const list = new DrawList()
  const frame = (surfaces: VolumeSurface[], shading = SHADING) => {
    fake.gpu.frame.begin()
    list.reset()
    groups.plan(surfaces, surfaces.length, {} as GPUTextureView, shading, list)
    return list.items.slice(0, list.count).map(item => ({ ...item }))
  }
  const labels = () => fake.pipelines.map(pipeline => String(pipeline.label))
  return { ...fake, frame, labels }
}

describe('三维玻璃组', () => {
  it('成员变化时复用同等数量的管线', () => {
    const { frame, labels } = setup()
    const first = frame([
      surface(1, 0),
      surface(2, 400),
    ])
    expect(first).toHaveLength(2)
    expect(labels()).toEqual(['volume:0:1'])

    const second = frame([
      surface(5, 0),
      surface(9, 400),
    ])
    expect(second.map(item => item.pipeline)).toEqual(first.map(item => item.pipeline))
    expect(labels()).toEqual(['volume:0:1'])

    expect(frame([
      surface(5, 0),
      surface(9, 110),
    ])).toHaveLength(1)
    frame([
      surface(7, 0),
      surface(8, 400),
    ])
    frame([
      surface(3, 0),
      surface(4, 110),
    ])
    expect(labels()).toEqual(['volume:0:1', 'volume:0:2'])
  })

  it('低分辨率着色画进离屏目标，再用互不重叠的分块合成', () => {
    const { frame, labels } = setup()
    const items = frame([
      surface(1, 0),
      surface(2, 60),
    ], { ...SHADING, scale: 0.5 })
    expect(labels()).toContain('volume:1:2')
    expect(items.length).toBeGreaterThan(0)
    expect(items.every(item => String((item.pipeline as unknown as { label: string }).label) === 'blit:screen:0')).toBe(true)
  })

  it('同层邻近的玻璃合成一组，其余各自成组', () => {
    const planner = new VolumePlanner()
    const surfaces = [
      surface(1, 0),
      surface(2, 110),
      surface(3, 400),
      surface(4, 120, { 'data-glass-layer': '1' }),
    ]
    planner.build(surfaces, surfaces.length, 1000, 600)
    const plans = planner.plans.slice(0, planner.count)
    expect(plans.map(plan => plan.members.slice(0, plan.count).map(member => member.id))).toEqual([
      [1, 2],
      [3],
      [4],
    ])
    expect(plans[2]!.order).toBeGreaterThan(plans[0]!.order)
    expect(plans[2]!.order).toBe(glassVolumeRenderOrder(1, 0))
    expect(plans[0]!.bounds.left).toBe(0)
    expect(plans[0]!.bounds.right).toBeGreaterThan(210)
  })

  it('外层与 HTML 里更靠后的玻璃融合后，嵌套玻璃仍画在外层所在组之后', () => {
    const planner = new VolumePlanner()
    const bar = {
      ...surface(1, 0),
      width: 300,
      paintOrder: 0.1,
    }
    const tab = {
      ...surface(2, 10),
      width: 80,
      host: 1,
      paintOrder: 0.2,
    }
    const button = {
      ...surface(3, 310),
      paintOrder: 0.8,
    }
    const surfaces = [bar, tab, button]
    planner.build(surfaces, surfaces.length, 1000, 600)
    const plans = planner.plans.slice(0, planner.count)
    const ids = plans.map(plan => plan.members.slice(0, plan.count).map(member => member.id))
    expect(ids).toEqual([
      [1, 3],
      [2],
    ])
    expect(plans[1]!.order).toBeGreaterThan(plans[0]!.order)
    expect(plans[1]!.order).toBeLessThan(glassVolumeRenderOrder(1, 0))
    expect(plans[1]!.occluderCount).toBe(0)
    expect(plans[1]!.occluded).toBe(false)
  })

  it('外层与更高顺序的同层玻璃融合并完全盖住嵌套玻璃时，跳过嵌套玻璃绘制与背景分级', () => {
    const planner = new VolumePlanner()
    const bar = {
      ...surface(1, 40),
      top: 40,
      width: 240,
      height: 56,
      paintOrder: 0.1,
    }
    const tab = {
      ...surface(2, 60, { 'data-glass-shadow-size': '6', 'data-glass-fusion': '0' }),
      top: 46,
      width: 76,
      height: 44,
      host: 1,
      paintOrder: 0.2,
    }
    const header = {
      ...surface(3, 10, { 'data-glass-radius': '20' }),
      top: 10,
      width: 360,
      height: 116,
      paintOrder: 0.8,
    }
    planner.build([bar, tab, header], 3, 1000, 600)
    const plans = planner.plans.slice(0, planner.count)
    const nested = plans.find(plan => plan.members[0]!.id === 2)!
    expect(nested.occluded).toBe(true)
    expect(nested.occluderCount).toBe(1)
    expect(nested.occluders[0]).toBe(header)
    expect(planner.levels.map(level => level.used)).toEqual([true, false, false])

    const { frame, labels } = setup()
    const drawn = frame([bar, tab, header])
    expect(drawn).toHaveLength(1)
    expect(labels()).toEqual(['volume:0:2'])
  })

  it('外层与更高顺序的同层玻璃融合并部分盖住嵌套玻璃时，嵌套玻璃按上层玻璃轮廓遮罩合成', () => {
    const bar = {
      ...surface(1, 40),
      top: 60,
      width: 240,
      height: 56,
      paintOrder: 0.1,
    }
    const tab = {
      ...surface(2, 48, { 'data-glass-shadow-size': '6', 'data-glass-fusion': '0' }),
      top: 66,
      width: 76,
      height: 44,
      host: 1,
      paintOrder: 0.2,
    }
    const header = {
      ...surface(3, 12, { 'data-glass-radius': '24' }),
      top: 18,
      width: 360,
      height: 64,
      paintOrder: 0.8,
    }
    const planner = new VolumePlanner()
    planner.build([bar, tab, header], 3, 1000, 600)
    const nested = planner.plans.slice(0, planner.count).find(plan => plan.members[0]!.id === 2)!
    expect(nested.occluded).toBe(false)
    expect(nested.occluderCount).toBe(1)
    expect(nested.occluders[0]).toBe(header)
    expect(planner.levels.map(level => level.used)).toEqual([true, true, false])

    const full = setup()
    const drawn = full.frame([bar, tab, header])
    expect(drawn).toHaveLength(2)
    expect(full.labels()).toContain('volume:1:1')
    expect(full.labels()).toContain('volume-masked:0:1')
    expect(full.labels()).toContain('volume:0:2')

    const low = setup()
    const bandDrawn = low.frame([bar, tab, header], { ...SHADING, scale: 0.5 })
    expect(bandDrawn.length).toBeGreaterThan(0)
    expect(low.labels()).toContain('volume-masked:1:1')
    expect(low.labels()).toContain('blit:screen:0')

    const code = createMaskedBlitShader(1)
    expect(code).toContain('mask_coverage(position, u.masks[0].mask) * u.masks[0].weight.x')
    expect(code).toContain('textureSample(source, samp, uv) * visible')
  })

  it('更高顺序的同层玻璃仍在淡入或材质化时，按有效透明度遮罩嵌套玻璃而非直接隐藏', () => {
    const bar = {
      ...surface(1, 40),
      top: 40,
      width: 240,
      height: 56,
      paintOrder: 0.1,
    }
    const tab = {
      ...surface(2, 60, { 'data-glass-shadow-size': '6', 'data-glass-fusion': '0' }),
      top: 46,
      width: 76,
      height: 44,
      host: 1,
      paintOrder: 0.2,
    }
    const transparent = {
      ...surface(3, 10, { 'data-glass-radius': '20' }),
      top: 10,
      width: 360,
      height: 116,
      paintOrder: 0.8,
      materialize: 0,
    }
    const planner = new VolumePlanner()
    planner.build([bar, tab, transparent], 3, 1000, 600)
    const unmasked = planner.plans.slice(0, planner.count).find(plan => plan.members[0]!.id === 2)!
    expect(unmasked.occluded).toBe(false)
    expect(unmasked.occluderCount).toBe(0)

    const entering = {
      ...transparent,
      opacity: 0.5,
      materialize: 0.2,
    }
    planner.build([bar, tab, entering], 3, 1000, 600)
    const partial = planner.plans.slice(0, planner.count).find(plan => plan.members[0]!.id === 2)!
    expect(partial.occluded).toBe(false)
    expect(partial.occluderCount).toBe(1)

    const full = setup()
    const drawn = full.frame([bar, tab, entering])
    const maskedItem = drawn.find(item => String((item.pipeline as unknown as { label: string }).label) === 'volume-masked:0:1')!
    expect(maskedItem).toBeDefined()
    const weightOffset = maskedItem.uniform / 4 + HEADER_FLOATS + MASK_FLOATS
    expect(full.gpu.frame.data[weightOffset]).toBeCloseTo(0.3)
  })

  it('uniform 按着色器的成员布局写入', () => {
    const planner = new VolumePlanner()
    planner.build([
      surface(1, 0, { 'data-glass-tint': '#ffffff', 'data-glass-tint-alpha': '0.5', 'data-glass-lens': '0.3' }),
    ], 1, 1000, 600)
    const data = new Float32Array(HEADER_FLOATS + VOLUME_GROUP_FLOATS + VOLUME_MEMBER_FLOATS)
    writeVolumeGroup(data, 0, planner.plans[0]!)
    const member = VOLUME_GROUP_FLOATS
    expect([
      ...data.slice(member, member + 4),
    ]).toEqual([50, 50, 50, 50])
    expect(data[member + 11]).toBeCloseTo(0.3)
    expect(data[member + 20]).toBeCloseTo(0.5)
    expect(data[member + 23]).toBe(1)
    expect(data[member + 8]).toBe(30)
    expect(data[member + 24]).toBeCloseTo(24)
    expect(data[member + 25]).toBeCloseTo(30)
    expect(data[member + 26]).toBe(2.75)
    expect(data[member + 27]).toBe(1)
  })
  it('液滴形拖尾按包围盒中心写入两端圆心与半径，并标记为锥形，不按圆角拐角处理', () => {
    const planner = new VolumePlanner()
    const tail = {
      ...surface(1, 0, { 'data-glass-radius': '4' }),
      left: 0,
      top: 0,
      width: 120,
      height: 40,
      taper: {
        startX: 20,
        startY: 20,
        startRadius: 20,
        endX: 112,
        endY: 20,
        endRadius: 8,
      },
    }
    planner.build([tail], 1, 1000, 600)
    const data = new Float32Array(HEADER_FLOATS + VOLUME_GROUP_FLOATS + VOLUME_MEMBER_FLOATS)
    writeVolumeGroup(data, 0, planner.plans[0]!)
    const member = VOLUME_GROUP_FLOATS
    expect([
      ...data.slice(member, member + 2),
    ]).toEqual([60, 20])
    expect([
      ...data.slice(member + 4, member + 8),
    ]).toEqual([-40, 0, 52, 0])
    expect([
      ...data.slice(member + 33, member + 36),
    ]).toEqual([20, 8, 1])
    expect(memberCornered(data, member)).toBe(false)

    const plain = new VolumePlanner()
    plain.build([
      surface(1, 0, { 'data-glass-radius': '4' }),
    ], 1, 1000, 600)
    writeVolumeGroup(data, 0, plain.plans[0]!)
    expect([
      ...data.slice(member + 33, member + 36),
    ]).toEqual([0, 0, 0])
    expect(memberCornered(data, member)).toBe(true)
  })
})
