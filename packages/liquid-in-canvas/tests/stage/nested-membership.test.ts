import type { LiquidGlassLayerOptions } from '../../src/liquid-glass/LiquidGlassLayer'
import type { GlassSurface } from '../../src/liquid-glass/surface'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrawList } from '../../src/frame.hot'
import { createElementTexture } from '../../src/gpu'
import { LiquidGlassLayer } from '../../src/liquid-glass/LiquidGlassLayer'
import { installElementGeometry } from '../helpers/element-geometry'
import { createFakeGpu } from '../helpers/fake-gpu'

const observed = new Set<Element>()

function sized(rect = new DOMRect(20, 20, 160, 60)): HTMLElement {
  const element = document.createElement('div')
  Object.defineProperties(element, {
    offsetLeft: { value: rect.left },
    offsetTop: { value: rect.top },
    offsetWidth: { value: rect.width, configurable: true },
    offsetHeight: { value: rect.height, configurable: true },
    offsetParent: {
      configurable: true,
      get: () => element.parentElement,
    },
  })
  element.getBoundingClientRect = () => rect
  element.getClientRects = () => [rect] as unknown as DOMRectList
  element.checkVisibility = () => element.isConnected
  return element
}

function glass(attributes: Record<string, string> = {}): HTMLElement {
  const element = sized()
  element.setAttribute('data-liquid-glass', '')
  for (const [name, value] of Object.entries(attributes))
    element.setAttribute(name, value)
  return element
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function setup(...children: HTMLElement[]) {
  const canvas = document.createElement('canvas')
  Object.defineProperties(canvas, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
  })
  installElementGeometry(canvas, { width: 160, height: 60 })
  const root = sized(new DOMRect(0, 0, 800, 600))
  root.append(...children)
  canvas.append(root)
  document.body.append(canvas)
  const { gpu, queue } = createFakeGpu()
  const backdrop = createElementTexture(gpu, 800, 600)
  const onFault = vi.fn<LiquidGlassLayerOptions['onFault']>()
  const layer = new LiquidGlassLayer({
    canvas,
    root,
    gpu,
    getBackdrop: () => backdrop,
    onInvalidate: vi.fn(),
    onFault,
  })
  layer.start()
  const list = new DrawList()
  const paint = (): void => {
    gpu.frame.begin()
    list.reset()
    layer.sync(Object.assign(new Event('paint'), {
      changedElements: [root],
    }), list)
  }
  const surfaceOf = (element: HTMLElement): GlassSurface | undefined =>
    layer.surfaces.find(surface => surface.element === element)
  const hosts = (...elements: HTMLElement[]): (HTMLElement | null | undefined)[] =>
    elements.map((element) => {
      const surface = surfaceOf(element)
      return surface && (surface.host?.element ?? null)
    })
  paint()
  return {
    canvas,
    root,
    layer,
    queue,
    onFault,
    paint,
    surfaceOf,
    hosts,
  }
}

beforeEach(() => {
  vi.stubGlobal('DOMMatrix', class {
    translate() {
      return this
    }
  })
  vi.stubGlobal('ResizeObserver', class {
    observe(element: Element) {
      observed.add(element)
    }

    unobserve(element: Element) {
      observed.delete(element)
    }

    disconnect() {
      observed.clear()
    }
  })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})

afterEach(() => {
  observed.clear()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('玻璃的嵌套关系变化', () => {
  it('外层去掉 data-liquid-glass 后，内层成为独立玻璃', async () => {
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const { canvas, layer, queue, onFault, paint, surfaceOf, hosts } = setup(outer)
    expect(hosts(outer, inner)).toEqual([null, outer])

    outer.removeAttribute('data-liquid-glass')
    await flush()
    expect(hosts(outer, inner)).toEqual([undefined, null])
    expect(inner.hasAttribute('drawable')).toBe(true)
    expect(outer.hasAttribute('drawable')).toBe(false)
    expect(observed.has(inner)).toBe(true)
    queue.drawElementImageToTexture.mockClear()
    paint()
    expect(canvas.updateElementGeometry).toHaveBeenCalledWith(inner, expect.anything())
    expect(queue.drawElementImageToTexture).toHaveBeenCalledWith(expect.objectContaining({ source: inner }), expect.anything())
    expect(surfaceOf(inner)!.volume.host).toBeNull()
    expect(onFault).not.toHaveBeenCalled()
    layer.dispose()
    expect(inner.hasAttribute('drawable')).toBe(false)
  })

  it('祖先加上 data-liquid-glass 后，内层改为嵌套，释放自己的快照', async () => {
    const outer = sized()
    const inner = glass()
    outer.append(inner)
    const { canvas, layer, onFault, paint, surfaceOf, hosts } = setup(outer)
    expect(hosts(outer, inner)).toEqual([undefined, null])

    outer.setAttribute('data-liquid-glass', '')
    await flush()
    expect(hosts(outer, inner)).toEqual([null, outer])
    expect(inner.hasAttribute('drawable')).toBe(false)
    expect(outer.hasAttribute('drawable')).toBe(true)
    expect(canvas.clearElementGeometry).toHaveBeenCalledExactlyOnceWith(inner)
    expect(observed.has(inner)).toBe(false)
    paint()
    const surface = surfaceOf(inner)!
    expect(surface.content).toBeNull()
    expect(surface.volume.host).toBe(surfaceOf(outer)!.id)
    expect(inner.style.boxShadow).toBe('')
    expect(onFault).not.toHaveBeenCalled()
    layer.dispose()
  })

  it.each([
    ['去掉外层属性', true],
    ['祖先加上属性', false],
  ])('%s时内层直接到位，不分裂、不合并，也不重新材质化', async (_, nested) => {
    const source = glass({ 'data-glass-morph': 'source' })
    const outer = nested
      ? glass()
      : sized()
    const inner = glass({
      'data-glass-morph': 'inner',
      'data-glass-morph-from': 'source',
      'data-glass-morph-to': 'source',
    })
    outer.append(inner)
    const { layer, paint, surfaceOf } = setup(source, outer)
    surfaceOf(inner)!.materialize.value = 1
    surfaceOf(inner)!.reveal = 1
    outer.toggleAttribute('data-liquid-glass')
    await flush()
    expect(layer.morphPending).toBe(false)
    paint()
    const surface = surfaceOf(inner)!
    expect(layer.ghosts).toHaveLength(0)
    expect(surface.partner).toBeNull()
    expect(surface.flow!.active).toBe(false)
    expect(surface.volume.materialize).toBe(1)
    expect(surface.reveal).toBe(1)
    layer.dispose()
  })

  it('三层里去掉一层后，剩下的两层重新确定嵌套关系', async () => {
    const outer = glass()
    const middle = glass()
    const inner = glass()
    outer.append(middle)
    middle.append(inner)
    const { layer, hosts } = setup(outer)
    expect(hosts(outer, middle, inner)).toEqual([null, outer, undefined])

    middle.removeAttribute('data-liquid-glass')
    await flush()
    expect(hosts(outer, middle, inner)).toEqual([null, undefined, outer])
    middle.setAttribute('data-liquid-glass', '')
    await flush()
    expect(hosts(outer, middle, inner)).toEqual([null, outer, undefined])
    outer.removeAttribute('data-liquid-glass')
    await flush()
    expect(hosts(outer, middle, inner)).toEqual([undefined, null, middle])
    outer.setAttribute('data-liquid-glass', '')
    await flush()
    expect(hosts(outer, middle, inner)).toEqual([null, outer, undefined])
    layer.dispose()
  })

  it('同一批变更里新挂载的玻璃仍从来源分裂', async () => {
    const source = glass({ 'data-glass-morph': 'source' })
    const outer = glass()
    outer.append(glass())
    const { layer, paint, surfaceOf } = setup(source, outer)
    outer.removeAttribute('data-liquid-glass')
    const added = glass({ 'data-glass-morph-from': 'source' })
    outer.append(added)
    await flush()
    expect(surfaceOf(added)!.pending).toBe(true)
    paint()
    expect(surfaceOf(added)!.partner).toBe(surfaceOf(source))
    layer.dispose()
  })

  it('内外两层同时去掉属性时都注销，内层照常并入目标', async () => {
    const target = glass({ 'data-glass-morph': 'target' })
    const outer = glass()
    const inner = glass({ 'data-glass-morph-to': 'target' })
    outer.append(inner)
    const { layer, paint, hosts } = setup(target, outer)
    outer.removeAttribute('data-liquid-glass')
    inner.removeAttribute('data-liquid-glass')
    await flush()
    expect(hosts(outer, inner)).toEqual([undefined, undefined])
    paint()
    expect(layer.ghosts).toHaveLength(1)
    layer.dispose()
  })

  it.each([
    ['变更记录送达之前', false],
    ['变更记录送达之后', true],
  ])('内层移出后外层被移除，内层成为独立玻璃（%s绘制）', async (_, delivered) => {
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const { root, layer, onFault, paint, hosts } = setup(outer)
    root.append(inner)
    outer.remove()
    if (delivered)
      await flush()
    paint()
    expect(hosts(outer, inner)).toEqual([undefined, null])
    expect(inner.hasAttribute('drawable')).toBe(true)
    await flush()
    paint()
    expect(hosts(outer, inner)).toEqual([undefined, null])
    expect(onFault).not.toHaveBeenCalled()
    layer.dispose()
  })

  it('没有尺寸的祖先加上属性时内层保持独立，祖先注册后改为嵌套', async () => {
    const outer = sized()
    Object.defineProperty(outer, 'offsetWidth', { value: 0, configurable: true })
    const inner = glass()
    outer.append(inner)
    const { layer, paint, hosts } = setup(outer)
    outer.setAttribute('data-liquid-glass', '')
    await flush()
    expect(hosts(outer, inner)).toEqual([undefined, null])
    Object.defineProperty(outer, 'offsetWidth', { value: 160 })
    paint()
    expect(hosts(outer, inner)).toEqual([null, outer])
    layer.dispose()
  })

  it('页面自己写的 drawable 在来回切换后保留', async () => {
    const outer = glass()
    const inner = glass({ drawable: '' })
    outer.append(inner)
    const { layer } = setup(outer)
    for (let i = 0; i < 4; i++) {
      outer.toggleAttribute('data-liquid-glass')
      await flush()
      expect(inner.hasAttribute('drawable')).toBe(true)
    }
    layer.dispose()
    expect(inner.hasAttribute('drawable')).toBe(true)
  })

  it('来回切换时，内层之下的元素始终归最外层的玻璃', async () => {
    const outer = glass()
    const inner = glass()
    const picture = sized()
    picture.setAttribute('data-glass-place', 'below')
    inner.append(picture)
    outer.append(inner)
    const { layer, paint, surfaceOf, onFault } = setup(outer)
    for (const [owner, other] of [
      [inner, outer],
      [outer, inner],
      [inner, outer],
    ] as const) {
      outer.toggleAttribute('data-liquid-glass')
      await flush()
      paint()
      expect(surfaceOf(owner)!.under.map(item => item.element)).toEqual([picture])
      expect(surfaceOf(other)?.under ?? []).toEqual([])
      expect(picture.hasAttribute('drawable')).toBe(true)
    }
    expect(onFault).not.toHaveBeenCalled()
    layer.dispose()
    expect(picture.hasAttribute('drawable')).toBe(false)
  })

  it('内层移出仍在场的外层后成为独立玻璃，移回后恢复嵌套', async () => {
    const outer = glass()
    const inner = glass({ 'data-glass-morph': 'inner', 'data-glass-morph-from': 'source', 'data-glass-morph-to': 'source' })
    const source = glass({ 'data-glass-morph': 'source' })
    outer.append(inner)
    const { root, layer, onFault, paint, surfaceOf, hosts } = setup(source, outer)
    const surface = surfaceOf(inner)
    root.append(inner)
    await flush()
    expect(hosts(outer, inner)).toEqual([null, null])
    expect(surfaceOf(inner)).toBe(surface)
    expect(inner.hasAttribute('drawable')).toBe(true)
    expect(layer.morphPending).toBe(false)
    paint()
    outer.append(inner)
    await flush()
    expect(hosts(outer, inner)).toEqual([null, outer])
    expect(surfaceOf(inner)).toBe(surface)
    expect(inner.hasAttribute('drawable')).toBe(false)
    expect(layer.morphPending).toBe(false)
    paint()
    expect(layer.ghosts).toHaveLength(0)
    expect(onFault).not.toHaveBeenCalled()
    layer.dispose()
  })

  it('内层移到另一块玻璃里时改为归入那一块', async () => {
    const first = glass()
    const second = glass()
    const inner = glass()
    first.append(inner)
    const { layer, paint, surfaceOf, hosts } = setup(first, second)
    second.append(inner)
    await flush()
    paint()
    expect(hosts(inner)).toEqual([second])
    expect(surfaceOf(inner)!.volume.host).toBe(surfaceOf(second)!.id)
    layer.dispose()
  })

  it('带着内层的玻璃移进、移出另一块玻璃时，嵌套过深的注销与补注册都不迁移', async () => {
    const source = glass({ 'data-glass-morph': 'source' })
    const outer = glass()
    const middle = glass()
    const inner = glass({ 'data-glass-morph-from': 'source', 'data-glass-morph-to': 'source' })
    middle.append(inner)
    const { root, layer, paint, hosts } = setup(source, outer, middle)
    expect(hosts(middle, inner)).toEqual([null, middle])
    outer.append(middle)
    await flush()
    expect(hosts(middle, inner)).toEqual([outer, undefined])
    expect(layer.morphPending).toBe(false)
    paint()
    root.append(middle)
    await flush()
    expect(hosts(middle, inner)).toEqual([null, middle])
    expect(layer.morphPending).toBe(false)
    layer.dispose()
  })

  it.each([
    ['普通元素', false],
    ['新的玻璃', true],
  ])('用%s包住已注册的玻璃时按新的位置确定关系', async (_, wrapsWithGlass) => {
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const { root, layer, paint, hosts } = setup(outer)
    const wrapper = wrapsWithGlass
      ? glass()
      : sized()
    wrapper.append(inner)
    root.append(wrapper)
    await flush()
    paint()
    expect(hosts(outer, inner)).toEqual([
      null,
      wrapsWithGlass ? wrapper : null,
    ])
    layer.dispose()
  })

  it('移动的玻璃里同时新挂载的玻璃仍从来源分裂', async () => {
    const source = glass({ 'data-glass-morph': 'source' })
    const outer = glass()
    const moved = glass()
    outer.append(moved)
    const { root, layer, surfaceOf, hosts } = setup(source, outer)
    const added = glass({ 'data-glass-morph-from': 'source' })
    root.append(moved)
    moved.append(added)
    await flush()
    expect(hosts(moved, added)).toEqual([null, moved])
    expect(surfaceOf(added)!.pending).toBe(true)
    layer.dispose()
  })

  it.each([
    ['嵌套玻璃', true],
    ['独立玻璃', false],
  ])('%s移进没有尺寸的玻璃时注销，等它显示后一起注册', async (_, nested) => {
    const outer = nested
      ? glass()
      : sized()
    const inner = glass()
    outer.append(inner)
    const waiting = glass()
    Object.defineProperty(waiting, 'offsetWidth', { value: 0, configurable: true })
    const { layer, paint, hosts } = setup(outer, waiting)
    waiting.append(inner)
    await flush()
    expect(hosts(waiting, inner)).toEqual([undefined, undefined])
    Object.defineProperty(waiting, 'offsetWidth', { value: 160 })
    paint()
    expect(hosts(waiting, inner)).toEqual([null, waiting])
    layer.dispose()
  })

  it('移进同时成为玻璃的元素里时改为归入它', async () => {
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const target = sized()
    const { layer, hosts } = setup(outer, target)
    target.append(inner)
    target.setAttribute('data-liquid-glass', '')
    await flush()
    expect(hosts(outer, target, inner)).toEqual([null, null, target])
    layer.dispose()
  })

  it.each([
    ['独立玻璃', false],
    ['嵌套玻璃', true],
  ])('%s移到另一个定位容器里时按新容器定位，直接到位', async (_, nested) => {
    const outer = nested
      ? glass()
      : sized()
    const element = glass({ 'data-glass-morph': '' })
    const container = sized(new DOMRect(300, 200, 400, 300))
    outer.append(element, container)
    const { layer, paint, surfaceOf } = setup(outer)
    container.append(element)
    await flush()
    paint()
    const surface = surfaceOf(element)!
    expect(surface.volume).toMatchObject({ left: 320, top: 220 })
    expect(surface.flow!.active).toBe(false)
    layer.dispose()
  })

  it('外层只靠 drawable 成为定位基准时，去掉属性后内层按新的基准定位', async () => {
    const outer = glass()
    const inner = glass()
    outer.getBoundingClientRect = () => new DOMRect(300, 200, 400, 300)
    outer.append(inner)
    Object.defineProperty(inner, 'offsetParent', {
      get: () => outer.hasAttribute('drawable')
        ? outer
        : outer.parentElement,
    })
    const { root, layer, paint, surfaceOf } = setup(outer)
    expect(surfaceOf(inner)!.anchor).toBe(outer)
    outer.removeAttribute('data-liquid-glass')
    await flush()
    paint()
    expect(surfaceOf(inner)!.anchor).toBe(root)
    expect(surfaceOf(inner)!.rect).toMatchObject({ left: 20, top: 20 })
    layer.dispose()
  })

  it.each([
    ['先移动，再加属性', false],
    ['先加属性，再移动', true],
  ])('移进同时成为玻璃的元素里时保留原来的状态（%s）', async (_, first) => {
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const target = sized()
    const { layer, paint, surfaceOf, hosts } = setup(outer, target)
    const surface = surfaceOf(inner)!
    surface.materialize.value = 1
    if (first)
      target.setAttribute('data-liquid-glass', '')
    target.append(inner)
    target.setAttribute('data-liquid-glass', '')
    await flush()
    paint()
    expect(hosts(outer, target, inner)).toEqual([null, null, target])
    expect(surfaceOf(inner)).toBe(surface)
    expect(surface.materialize.value).toBe(1)
    layer.dispose()
  })

  it('移进同时成为玻璃的元素里，原来的外层同时移除时，也保留原来的状态', async () => {
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const target = sized()
    const { layer, surfaceOf, hosts } = setup(outer, target)
    const surface = surfaceOf(inner)
    target.append(inner)
    outer.remove()
    target.setAttribute('data-liquid-glass', '')
    await flush()
    expect(hosts(outer, target, inner)).toEqual([undefined, null, target])
    expect(surfaceOf(inner)).toBe(surface)
    layer.dispose()
  })

  it.each([
    ['先移进去，再移出外层', false, false],
    ['先移出外层，再移进去', true, false],
    ['先移进去，再去掉外层属性', false, true],
    ['先去掉外层属性，再移进去', true, true],
  ])('一块玻璃移进正在变为独立玻璃的另一块时保留原来的状态（%s）', async (_, first, toggles) => {
    const outer = glass()
    const moved = glass()
    const inner = glass()
    outer.append(moved, inner)
    const { root, layer, surfaceOf, hosts } = setup(outer)
    const surface = surfaceOf(moved)
    const leave = (): void => {
      if (toggles)
        outer.removeAttribute('data-liquid-glass')
      else
        root.append(inner)
    }
    if (first)
      leave()
    inner.append(moved)
    if (!first)
      leave()
    await flush()
    expect(hosts(inner, moved)).toEqual([null, inner])
    expect(surfaceOf(moved)).toBe(surface)
    layer.dispose()
  })

  it.each([
    ['先插入', false],
    ['先去掉属性', true],
  ])('插入内层的新玻璃在外层同时去掉属性时照常分裂（%s）', async (_, first) => {
    const source = glass({ 'data-glass-morph': 'source' })
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const { layer, paint, surfaceOf, hosts } = setup(source, outer)
    const added = glass({ 'data-glass-morph-from': 'source' })
    if (first)
      outer.removeAttribute('data-liquid-glass')
    inner.append(added)
    outer.removeAttribute('data-liquid-glass')
    await flush()
    expect(hosts(inner, added)).toEqual([null, inner])
    expect(surfaceOf(added)!.pending).toBe(true)
    paint()
    expect(surfaceOf(added)!.partner).toBe(surfaceOf(source))
    layer.dispose()
  })

  it('移进同时补注册的深层玻璃里时保留原来的状态', async () => {
    const outer = glass()
    const middle = glass()
    const deep = glass()
    const element = glass()
    outer.append(middle)
    middle.append(deep)
    const { layer, surfaceOf, hosts } = setup(outer, element)
    const surface = surfaceOf(element)
    deep.append(element)
    outer.removeAttribute('data-liquid-glass')
    middle.removeAttribute('data-liquid-glass')
    await flush()
    expect(hosts(deep, element)).toEqual([null, deep])
    expect(surfaceOf(element)).toBe(surface)
    layer.dispose()
  })

  it('独立玻璃移进嵌套过深而没有注册的玻璃时注销，移出后重新注册', async () => {
    const outer = glass()
    const middle = glass()
    const deep = glass()
    const element = glass()
    outer.append(middle)
    middle.append(deep)
    const { root, layer, hosts } = setup(outer, element)
    expect(hosts(deep, element)).toEqual([undefined, null])
    deep.append(element)
    await flush()
    expect(hosts(deep, element)).toEqual([undefined, undefined])
    expect(element.hasAttribute('drawable')).toBe(false)
    root.append(element)
    await flush()
    expect(hosts(element)).toEqual([null])
    layer.dispose()
  })

  it.each([
    ['移出外层', false],
    ['移到另一块玻璃里', true],
  ])('内层%s后，内层之下的元素保留新归属写入的几何', async (_, nested) => {
    const outer = sized()
    const inner = glass()
    const picture = sized()
    picture.setAttribute('data-glass-place', 'below')
    inner.append(picture)
    outer.append(inner)
    const target = glass()
    const { canvas, root, layer, paint, surfaceOf } = setup(...(nested
      ? [target, outer]
      : [outer]))
    outer.setAttribute('data-liquid-glass', '')
    await flush()
    paint()
    expect(surfaceOf(outer)!.under).toHaveLength(1)
    const calls: string[] = []
    vi.mocked(canvas.updateElementGeometry!).mockImplementation((element) => {
      if (element === picture)
        calls.push('update')
    })
    vi.mocked(canvas.clearElementGeometry!).mockImplementation((element) => {
      if (element === picture)
        calls.push('clear')
    })
    const container = nested
      ? target
      : root
    container.append(inner)
    await flush()
    paint()
    expect(calls.at(-1)).toBe('update')
    expect(calls.filter(call => call === 'clear')).toHaveLength(1)
    expect(picture.hasAttribute('drawable')).toBe(true)
    layer.dispose()
  })

  function chain() {
    const source = glass({ 'data-glass-morph': 'source' })
    const outer = glass()
    const middle = glass()
    const deep = glass({ 'data-glass-morph': 'deep', 'data-glass-morph-from': 'source' })
    outer.append(middle)
    middle.append(deep)
    return { source, outer, middle, deep }
  }

  it.each([
    ['先移进去', false],
    ['先加属性', true],
  ])('把没有注册的玻璃移进新成为玻璃的元素里时，那个元素照常分裂或接手（%s）', async (_, first) => {
    for (const name of ['source', 'target']) {
      const { source, outer, deep } = chain()
      source.setAttribute('data-glass-morph', name)
      const target = sized()
      target.setAttribute('data-glass-morph', 'target')
      target.setAttribute('data-glass-morph-from', 'source')
      const { layer, paint, surfaceOf, hosts } = setup(source, outer, target)
      const on = (): void => target.setAttribute('data-liquid-glass', '')
      if (first)
        on()
      target.append(deep)
      if (!first)
        on()
      if (name === 'target')
        source.remove()
      await flush()
      expect(hosts(target, deep)).toEqual([null, target])
      expect(surfaceOf(target)!.pending).toBe(true)
      paint()
      expect(layer.fading).toHaveLength(0)
      expect(surfaceOf(target)!.partner?.element).toBe(name === 'source'
        ? source
        : undefined)
      expect(surfaceOf(deep)!.partner).toBeNull()
      layer.dispose()
      document.body.replaceChildren()
    }
  })

  type Chain = ReturnType<typeof chain> & { root: HTMLElement, added: HTMLElement }
  const insert = ({ deep, added }: Chain): void => deep.append(added)
  const expose = ({ outer }: Chain): void => outer.removeAttribute('data-liquid-glass')
  const exposeBoth = ({ outer, middle }: Chain): void => {
    outer.removeAttribute('data-liquid-glass')
    middle.removeAttribute('data-liquid-glass')
  }
  const move = ({ root, deep }: Chain): void => root.append(deep)
  const touch = ({ deep }: Chain): void => deep.classList.add('active')

  it.each<[string, ((context: Chain) => void)[], boolean]>([
    [
      '补注册与插入',
      [expose, insert],
      false,
    ],
    [
      '移动与插入',
      [move, insert],
      true,
    ],
    [
      '补注册与改属性',
      [exposeBoth, touch],
      false,
    ],
    [
      '移动与改属性',
      [move, touch],
      false,
    ],
  ])('补注册或移动的玻璃在同一批里有%s时也直接到位，与顺序无关', async (_, steps, splits) => {
    for (const order of [
      steps,
      [...steps].reverse(),
    ]) {
      const elements = chain()
      const added = glass({ 'data-glass-morph-from': 'source' })
      const { root, layer, paint, surfaceOf } = setup(elements.source, elements.outer)
      for (const step of order)
        step({ ...elements, root, added })
      await flush()
      paint()
      const surface = surfaceOf(elements.deep)!
      expect(surface.partner).toBeNull()
      expect(surface.flow!.active).toBe(false)
      if (splits)
        expect(surfaceOf(added)!.partner?.element).toBe(elements.source)
      layer.dispose()
      document.body.replaceChildren()
    }
  })

  it.each([
    ['先放进容器', false],
    ['先插入容器', true],
  ])('把没有注册的玻璃移进新建的容器时直接到位，容器里新建的玻璃照常分裂（%s）', async (_, first) => {
    const { source, outer, deep } = chain()
    const { root, layer, paint, surfaceOf } = setup(source, outer)
    const container = sized()
    const added = glass({ 'data-glass-morph-from': 'source' })
    if (first)
      root.append(container)
    container.append(deep, added)
    if (!first)
      root.append(container)
    await flush()
    paint()
    expect(surfaceOf(deep)!.partner).toBeNull()
    expect(surfaceOf(added)!.partner?.element).toBe(source)
    layer.dispose()
  })

  it.each([
    ['嵌套过深', true],
    ['没有尺寸', false],
  ])('独立玻璃移进%s的玻璃而注销时，原处不留淡出的画面', async (_, tooDeep) => {
    const outer = glass()
    const target = glass()
    if (tooDeep)
      outer.append(target)
    else
      Object.defineProperty(target, 'offsetWidth', { value: 0, configurable: true })
    const container = tooDeep
      ? glass()
      : target
    target.append(...(tooDeep
      ? [container]
      : []))
    const element = glass({ 'data-glass-fade': '' })
    const { layer, surfaceOf, hosts } = setup(...(tooDeep
      ? [outer]
      : [target]), element)
    const surface = surfaceOf(element)!
    expect(surface.visible).toBe(true)
    container.append(element)
    await flush()
    expect(hosts(element)).toEqual([undefined])
    expect(layer.fading).toHaveLength(0)
    expect(surface.content).toBeNull()
    layer.dispose()
  })
})
