import type { LiquidGlassLayerOptions } from '../../src/liquid-glass/LiquidGlassLayer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DrawList } from '../../src/frame.hot'
import { createElementTexture } from '../../src/gpu'
import { LiquidGlassLayer } from '../../src/liquid-glass/LiquidGlassLayer'
import { installElementGeometry } from '../helpers/element-geometry'
import { createFakeGpu } from '../helpers/fake-gpu'

const RECT = new DOMRect(20, 20, 160, 60)

function rendered(element: Element): boolean {
  if (!element.isConnected)
    return false
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (getComputedStyle(current).display === 'none')
      return false
  }
  return true
}

class LayoutResizeObserver {
  static readonly active = new Set<LayoutResizeObserver>()
  readonly targets = new Map<HTMLElement, number>()
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    LayoutResizeObserver.active.add(this)
  }

  observe(target: HTMLElement): void {
    this.targets.set(target, -1)
  }

  unobserve(target: HTMLElement): void {
    this.targets.delete(target)
  }

  disconnect(): void {
    this.targets.clear()
    LayoutResizeObserver.active.delete(this)
  }

  static watches(element: HTMLElement): boolean {
    return [...this.active].some(observer => observer.targets.has(element))
  }

  static layout(): number {
    let delivered = 0
    for (const observer of [...this.active]) {
      const entries: ResizeObserverEntry[] = []
      for (const [target, previous] of observer.targets) {
        const inline = getComputedStyle(target).display === 'inline'
        const width = inline ? 0 : target.offsetWidth
        if (width === previous)
          continue
        observer.targets.set(target, width)
        entries.push({ target } as unknown as ResizeObserverEntry)
      }
      delivered += entries.length
      if (entries.length)
        observer.callback(entries, observer as unknown as ResizeObserver)
    }
    return delivered
  }
}

function sized(tag = 'div'): HTMLElement {
  const element = document.createElement(tag)
  Object.defineProperties(element, {
    offsetLeft: { value: RECT.left },
    offsetTop: { value: RECT.top },
    offsetWidth: {
      configurable: true,
      get: () => rendered(element)
        ? RECT.width
        : 0,
    },
    offsetHeight: {
      get: () => rendered(element)
        ? RECT.height
        : 0,
    },
    offsetParent: {
      get: () => rendered(element)
        ? element.parentElement
        : null,
    },
  })
  element.getBoundingClientRect = () => rendered(element)
    ? RECT
    : new DOMRect()
  element.getClientRects = () => (rendered(element)
    ? [RECT]
    : []) as unknown as DOMRectList
  element.checkVisibility = () => rendered(element)
  return element
}

function glass(tag = 'div'): HTMLElement {
  const element = sized(tag)
  element.setAttribute('data-liquid-glass', '')
  return element
}

function hiddenContainer(...children: HTMLElement[]): HTMLElement {
  const container = sized()
  container.style.display = 'none'
  container.append(...children)
  return container
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function setup() {
  const canvas = document.createElement('canvas')
  Object.defineProperties(canvas, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
  })
  installElementGeometry(canvas, { width: 160, height: 60 })
  const root = sized()
  canvas.append(root)
  document.body.append(canvas)
  const { gpu } = createFakeGpu()
  const backdrop = createElementTexture(gpu, 800, 600)
  const onInvalidate = vi.fn<LiquidGlassLayerOptions['onInvalidate']>()
  const onFault = vi.fn<LiquidGlassLayerOptions['onFault']>()
  const layer = new LiquidGlassLayer({
    canvas,
    root,
    gpu,
    getBackdrop: () => backdrop,
    onInvalidate,
    onFault,
  })
  const list = new DrawList()
  const paint = (): void => {
    gpu.frame.begin()
    list.reset()
    layer.sync(undefined, list)
  }
  const registered = (element: HTMLElement): boolean => layer.surfaces.some(surface => surface.element === element)
  return {
    canvas,
    root,
    layer,
    onInvalidate,
    onFault,
    paint,
    registered,
  }
}

const topLayer = new Set<Element>()

beforeEach(() => {
  topLayer.clear()
  const computedStyle = globalThis.getComputedStyle
  vi.stubGlobal('getComputedStyle', (element: Element, pseudo?: string | null) => {
    const style = computedStyle(element, pseudo)
    const getPropertyValue = style.getPropertyValue.bind(style)
    style.getPropertyValue = name => name === 'overlay'
      ? topLayer.has(element)
        ? 'auto'
        : 'none'
      : getPropertyValue(name)
    return style
  })
  vi.stubGlobal('DOMMatrix', class {
    translate() {
      return this
    }
  })
  vi.stubGlobal('ResizeObserver', LayoutResizeObserver)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})

afterEach(() => {
  LayoutResizeObserver.active.clear()
  document.head.replaceChildren()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function addStyle(text: string): HTMLStyleElement {
  const style = document.createElement('style')
  style.textContent = text
  document.head.append(style)
  return style
}

describe('隐藏容器里的玻璃', () => {
  const ways: [string, (container: HTMLElement) => () => void][] = [
    [
      '改内联样式',
      (container) => {
        container.style.display = 'none'
        return () => {
          container.style.display = 'block'
        }
      },
    ],
    [
      '改类名',
      (container) => {
        addStyle('.closed { display: none }')
        container.className = 'closed'
        return () => {
          container.className = ''
        }
      },
    ],
    [
      '样式表变化',
      (container) => {
        container.id = 'panel'
        const style = addStyle('#panel { display: none }')
        return () => style.remove()
      },
    ],
  ]

  it.each(ways)('%s显示容器后，在绘制之前注册', async (_, hide) => {
    const { root, layer, onFault, registered } = setup()
    layer.start()
    const container = sized()
    const element = glass()
    container.append(element)
    const show = hide(container)
    root.append(container)
    await flush()
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(false)

    show()
    await flush()
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(true)
    expect(element.hasAttribute('drawable')).toBe(true)
    expect(onFault).not.toHaveBeenCalled()
    layer.dispose()
  })

  it.each(ways)('启动时已在隐藏容器里，%s显示后注册', async (_, hide) => {
    const { root, layer, registered } = setup()
    const container = sized()
    const element = glass()
    container.append(element)
    const show = hide(container)
    root.append(container)
    layer.start()
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(false)
    show()
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(true)
    layer.dispose()
  })

  it('玻璃自身由样式表显示时注册', () => {
    const { root, layer, registered } = setup()
    const style = addStyle('[data-liquid-glass] { display: none }')
    const element = glass()
    root.append(element)
    layer.start()
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(false)
    style.remove()
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(true)
    layer.dispose()
  })

  it('同一任务里显示来源并插入从它分裂的玻璃，两者在第一帧相连', async () => {
    const { root, layer, paint, registered } = setup()
    const source = glass()
    source.setAttribute('data-glass-morph', 'source')
    source.style.display = 'none'
    root.append(source)
    layer.start()
    LayoutResizeObserver.layout()
    paint()
    source.style.display = ''
    const element = glass()
    element.setAttribute('data-glass-morph-from', 'source')
    root.append(element)
    await flush()
    LayoutResizeObserver.layout()
    paint()
    expect([source, element].map(registered)).toEqual([true, true])
    const surface = layer.surfaces.find(item => item.element === element)!
    expect(surface.partner?.element).toBe(source)
    expect(surface.volume.linkFusion).toBeGreaterThan(0)
    layer.dispose()
  })

  it('resizeObserver 不报告的行内玻璃在显示后的第一帧注册', () => {
    const { root, layer, paint, registered } = setup()
    const element = glass('span')
    element.style.display = 'inline'
    const container = hiddenContainer(element)
    root.append(container)
    layer.start()
    paint()
    expect(registered(element)).toBe(false)
    container.style.display = 'block'
    LayoutResizeObserver.layout()
    paint()
    expect(registered(element)).toBe(true)
    layer.dispose()
  })

  it('外层玻璃显示后，嵌套在其中的玻璃一起注册；仍隐藏的留到自己显示时', () => {
    const { root, layer, registered } = setup()
    const outer = glass()
    const inner = glass()
    const later = glass()
    later.style.display = 'none'
    outer.append(inner, later)
    const container = hiddenContainer(outer)
    root.append(container)
    layer.start()
    container.style.display = 'block'
    LayoutResizeObserver.layout()
    expect([outer, inner, later].map(registered)).toEqual([true, true, false])
    later.style.display = 'block'
    LayoutResizeObserver.layout()
    expect(registered(later)).toBe(true)
    expect(layer.surfaces.filter(surface => surface.host === null)).toHaveLength(1)
    layer.dispose()
  })

  it('外层在隐藏期间不再是玻璃，里面的玻璃显示后单独注册', async () => {
    const { root, layer, registered } = setup()
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    const container = hiddenContainer(outer)
    root.append(container)
    layer.start()
    outer.removeAttribute('data-liquid-glass')
    await flush()
    container.style.display = 'block'
    LayoutResizeObserver.layout()
    expect([outer, inner].map(registered)).toEqual([false, true])
    layer.dispose()
  })

  it('自身的内联样式显示的玻璃直接到位，不从来源分裂', async () => {
    const { root, layer, paint, registered } = setup()
    const source = glass()
    source.setAttribute('data-glass-morph', 'source')
    const element = glass()
    element.setAttribute('data-glass-morph-from', 'source')
    element.style.display = 'none'
    root.append(source, element)
    layer.start()
    LayoutResizeObserver.layout()
    paint()
    element.style.display = ''
    await flush()
    LayoutResizeObserver.layout()
    paint()
    expect(registered(element)).toBe(true)
    expect(layer.surfaces.every(surface => surface.partner === null)).toBe(true)
    layer.dispose()
  })

  it('用 CSS 显示的玻璃直接到位，不从来源分裂', () => {
    const { root, layer, paint } = setup()
    const source = glass()
    source.setAttribute('data-glass-morph', 'source')
    const element = glass()
    element.setAttribute('data-glass-morph', 'panel')
    element.setAttribute('data-glass-morph-from', 'source')
    const container = hiddenContainer(element)
    root.append(source, container)
    layer.start()
    container.style.display = 'block'
    LayoutResizeObserver.layout()
    expect(layer.surfaces).toHaveLength(2)
    paint()
    expect(layer.surfaces.every(surface => surface.partner === null)).toBe(true)
    layer.dispose()
  })

  it('显示时沿用原来的观察，不在回调里重新观察同一元素', () => {
    const { root, layer, registered } = setup()
    const element = glass()
    const container = hiddenContainer(element)
    root.append(container)
    layer.start()
    LayoutResizeObserver.layout()
    container.style.display = 'block'
    expect(LayoutResizeObserver.layout()).toBe(1)
    expect(registered(element)).toBe(true)
    expect(LayoutResizeObserver.watches(element)).toBe(true)
    expect(LayoutResizeObserver.layout()).toBe(0)
    layer.dispose()
  })

  it('隐藏期间不请求重绘', async () => {
    const { root, layer, onInvalidate, paint } = setup()
    root.append(hiddenContainer(glass(), glass()))
    layer.start()
    await flush()
    onInvalidate.mockClear()
    for (let i = 0; i < 10; i++) {
      LayoutResizeObserver.layout()
      paint()
      await flush()
    }
    expect(onInvalidate).not.toHaveBeenCalled()
    layer.dispose()
  })

  it.each([
    [
      '移除',
      (element: HTMLElement) => element.parentElement!.remove(),
    ],
    [
      '移到根元素之外',
      (element: HTMLElement) => document.body.append(element),
    ],
    [
      '去掉 data-liquid-glass',
      (element: HTMLElement) => element.removeAttribute('data-liquid-glass'),
    ],
  ])('等待显示的玻璃%s后停止观察，不再注册', async (_, leave) => {
    const { root, layer, paint, registered } = setup()
    const element = glass()
    const container = hiddenContainer(element)
    root.append(container)
    layer.start()
    expect(LayoutResizeObserver.watches(element)).toBe(true)
    leave(element)
    await flush()
    expect(LayoutResizeObserver.watches(element)).toBe(false)
    container.style.display = 'block'
    LayoutResizeObserver.layout()
    paint()
    expect(registered(element)).toBe(false)
    layer.dispose()
  })

  it('注册后与销毁后都不再等待', () => {
    const { root, layer } = setup()
    const shown = glass()
    const hidden = glass()
    const container = hiddenContainer(shown)
    root.append(container, hiddenContainer(hidden))
    layer.start()
    container.style.display = 'block'
    LayoutResizeObserver.layout()
    const observers = [...LayoutResizeObserver.active].filter(observer => observer.targets.has(shown))
    expect(observers).toHaveLength(1)
    layer.dispose()
    expect(LayoutResizeObserver.active.size).toBe(0)
  })
})

describe('等待注册的玻璃与嵌套关系的变化', () => {
  function named(name: string, from?: string): HTMLElement {
    const element = glass()
    element.setAttribute('data-glass-morph', name)
    if (from)
      element.setAttribute('data-glass-morph-from', from)
    return element
  }

  function unsizedOuter(...children: HTMLElement[]): HTMLElement {
    const outer = glass()
    Object.defineProperty(outer, 'offsetWidth', { value: 0 })
    outer.append(...children)
    return outer
  }

  function partners(layer: LiquidGlassLayer): (HTMLElement | undefined)[] {
    return layer.surfaces.map(surface => surface.partner?.element)
  }

  it.each([
    [
      '只有外层变化',
      (outer: HTMLElement) => outer.removeAttribute('data-liquid-glass'),
    ],
    [
      '内层的属性随后变化',
      (outer: HTMLElement, inner: HTMLElement) => {
        outer.removeAttribute('data-liquid-glass')
        inner.classList.add('hover')
      },
    ],
    [
      '内层的属性先变化',
      (outer: HTMLElement, inner: HTMLElement) => {
        inner.classList.add('hover')
        outer.removeAttribute('data-liquid-glass')
      },
    ],
  ])('等待中的外层不再是玻璃，可见的内层当场注册，不分裂（%s）', async (_, change) => {
    const { root, layer, paint, registered } = setup()
    const inner = named('inner', 'source')
    const outer = unsizedOuter(inner)
    root.append(named('source'), outer)
    layer.start()
    paint()
    expect(registered(inner)).toBe(false)
    change(outer, inner)
    await flush()
    expect(registered(inner)).toBe(true)
    paint()
    expect(partners(layer)).toEqual([undefined, undefined])
    layer.dispose()
  })

  it('等待中的玻璃变为嵌套过深后，显示时不注册，也不再等待；外层离开后补注册', async () => {
    const { root, layer, paint, registered } = setup()
    const outer = sized()
    const middle = glass()
    const inner = glass()
    inner.style.display = 'none'
    middle.append(inner)
    outer.append(middle)
    root.append(outer)
    layer.start()
    outer.setAttribute('data-liquid-glass', '')
    await flush()
    inner.style.display = 'block'
    await flush()
    LayoutResizeObserver.layout()
    paint()
    expect([outer, middle, inner].map(registered)).toEqual([true, true, false])
    expect(LayoutResizeObserver.watches(inner)).toBe(false)
    outer.removeAttribute('data-liquid-glass')
    await flush()
    expect([outer, middle, inner].map(registered)).toEqual([false, true, true])
    layer.dispose()
  })

  it('等待中的外层不再是玻璃，同时插入其中的玻璃照常分裂', async () => {
    const { root, layer, paint } = setup()
    const source = named('source')
    const outer = unsizedOuter()
    root.append(source, outer)
    layer.start()
    paint()
    outer.removeAttribute('data-liquid-glass')
    outer.append(named('added', 'source'))
    await flush()
    paint()
    expect(partners(layer)).toEqual([undefined, source])
    layer.dispose()
  })

  it.each([
    ['容器在页面里', false],
    ['容器在另一块玻璃里', true],
  ])('等待中的外层在顶层里不再是玻璃，里面各层继续等待，离开顶层后注册（%s）', async (_, nested) => {
    const { root, layer, paint, registered } = setup()
    const outer = glass()
    const middle = glass()
    const inner = glass()
    outer.append(middle)
    middle.append(inner)
    const container = hiddenContainer(outer)
    const parent = nested
      ? glass()
      : sized()
    parent.append(container)
    root.append(parent)
    layer.start()
    topLayer.add(container)
    container.style.display = 'block'
    await flush()
    outer.removeAttribute('data-liquid-glass')
    await flush()
    LayoutResizeObserver.layout()
    paint()
    expect([middle, inner].map(registered)).toEqual([false, false])
    topLayer.delete(container)
    paint()
    expect([middle, inner].map(registered)).toEqual([true, !nested])
    expect(LayoutResizeObserver.watches(inner)).toBe(false)
    layer.dispose()
  })

  it.each([
    ['增加', false],
    ['去掉', true],
  ])('祖先%s玻璃标记时，顶层里正在等待的玻璃和它里面的玻璃继续等待，离开顶层后注册', async (_, marked) => {
    const { root, layer, paint, registered } = setup()
    const middle = glass()
    const inner = glass()
    middle.append(inner)
    const container = hiddenContainer(middle)
    const ancestor = marked
      ? glass()
      : sized()
    ancestor.append(container)
    root.append(ancestor)
    layer.start()
    topLayer.add(container)
    container.style.display = 'block'
    ancestor.toggleAttribute('data-liquid-glass')
    await flush()
    LayoutResizeObserver.layout()
    paint()
    expect([ancestor, middle, inner].map(registered)).toEqual([!marked, false, false])
    ancestor.toggleAttribute('data-liquid-glass')
    await flush()
    paint()
    expect([ancestor, middle, inner].map(registered)).toEqual([marked, false, false])
    topLayer.delete(container)
    paint()
    expect([middle, inner].map(registered)).toEqual([true, !marked])
    layer.dispose()
  })

  it('等待中的外层不再是玻璃，它的祖先同时成为玻璃，顶层里的内层继续等待', async () => {
    const { root, layer, paint, registered } = setup()
    const inner = glass()
    const outer = glass()
    outer.append(inner)
    const container = hiddenContainer(outer)
    const ancestor = sized()
    ancestor.append(container)
    root.append(ancestor)
    layer.start()
    topLayer.add(container)
    container.style.display = 'block'
    outer.removeAttribute('data-liquid-glass')
    ancestor.setAttribute('data-liquid-glass', '')
    await flush()
    expect([ancestor, inner].map(registered)).toEqual([true, false])
    topLayer.delete(container)
    paint()
    expect(registered(inner)).toBe(true)
    layer.dispose()
  })

  it.each([
    [
      '显示',
      (_: HTMLElement, container: HTMLElement) => {
        container.style.display = 'block'
      },
    ],
    [
      '不再是玻璃',
      (outer: HTMLElement) => outer.removeAttribute('data-liquid-glass'),
    ],
  ])('等待中的外层%s后，里面另一块画布里的玻璃不进入等待', async (_, change) => {
    const { root, layer } = setup()
    const foreign = glass()
    const canvas = document.createElement('canvas')
    canvas.setAttribute('content', 'drawable')
    canvas.append(foreign)
    const outer = glass()
    outer.append(canvas)
    const container = hiddenContainer(outer)
    root.append(container)
    layer.start()
    change(outer, container)
    await flush()
    LayoutResizeObserver.layout()
    expect(LayoutResizeObserver.watches(foreign)).toBe(false)
    layer.dispose()
  })

  it('已注册的外层在顶层里不再是玻璃，里面各层当场更新', async () => {
    const { root, layer, onFault, registered } = setup()
    const outer = glass()
    const middle = glass()
    const inner = glass()
    outer.append(middle)
    middle.append(inner)
    const container = sized()
    container.append(outer)
    root.append(container)
    layer.start()
    topLayer.add(container)
    outer.removeAttribute('data-liquid-glass')
    await flush()
    expect([outer, middle, inner].map(registered)).toEqual([false, true, true])
    expect(layer.surfaces.map(surface => surface.host?.element)).toEqual([undefined, middle])
    expect(onFault).not.toHaveBeenCalled()
    layer.dispose()
  })

  it('等待中的玻璃移到可见的地方时注册，不分裂，接手同时移除的同名玻璃', async () => {
    const { root, layer, paint } = setup()
    const source = named('source')
    const from = named('x')
    const to = named('x')
    const other = named('other', 'source')
    root.append(source, from, hiddenContainer(to, other))
    layer.start()
    paint()
    from.remove()
    root.append(to, other)
    await flush()
    paint()
    expect(layer.surfaces.map(surface => surface.element)).toEqual([source, to, other])
    expect(layer.surfaces[1]!.outgoing).not.toBeNull()
    expect(partners(layer)).toEqual([undefined, undefined, undefined])
    layer.dispose()
  })

  it.each([
    [
      '移到可见的地方',
      (outer: HTMLElement) => outer.parentElement!.after(outer),
    ],
    [
      '由容器显示',
      (outer: HTMLElement) => {
        outer.parentElement!.style.display = 'block'
      },
    ],
  ])('等待中的外层%s时，里面的玻璃接手同时移除的同名玻璃，不分裂', async (_, show) => {
    const { root, layer, paint } = setup()
    const from = named('x')
    const inner = named('x')
    const other = named('other', 'source')
    const outer = glass()
    outer.append(inner, other)
    root.append(named('source'), from, hiddenContainer(outer))
    layer.start()
    paint()
    from.remove()
    show(outer)
    await flush()
    LayoutResizeObserver.layout()
    const surfaceOf = (element: HTMLElement) => layer.surfaces.find(surface => surface.element === element)!
    expect(surfaceOf(inner).pending).toBe(true)
    paint()
    expect(layer.fading).toHaveLength(0)
    expect(surfaceOf(other).partner).toBeNull()
    layer.dispose()
  })

  it.each([
    [
      '插入新的玻璃',
      (outer: HTMLElement) => outer.append(glass()),
    ],
    [
      '其中一块的属性变化',
      (outer: HTMLElement) => outer.lastElementChild!.classList.add('open'),
    ],
  ])('等待中的外层显示时，因%s而注册，里面的玻璃全部注册', async (_, change) => {
    const { root, layer, registered } = setup()
    const outer = glass()
    outer.append(glass(), glass())
    const container = hiddenContainer(outer)
    root.append(container)
    layer.start()
    container.style.display = 'block'
    change(outer)
    await flush()
    expect([outer, ...outer.children].every(element => registered(element as HTMLElement))).toBe(true)
    layer.dispose()
  })

  it('等待中的玻璃移到可见的地方，同时插入从它分裂的玻璃，两者在第一帧相连', async () => {
    const { root, layer, paint } = setup()
    const source = named('source')
    root.append(hiddenContainer(source))
    layer.start()
    paint()
    root.append(source)
    root.append(named('added', 'source'))
    await flush()
    paint()
    expect(partners(layer)).toEqual([undefined, source])
    expect(layer.surfaces[1]!.volume.linkFusion).toBeGreaterThan(0)
    layer.dispose()
  })

  it.each([
    ['移动之后', false],
    ['移动之前', true],
  ])('移动的元素在%s成为玻璃时照常分裂，里面已有的玻璃直接到位', async (_, first) => {
    const { root, layer, paint } = setup()
    const source = named('source')
    const inner = named('inner', 'source')
    const target = sized()
    target.setAttribute('data-glass-morph-from', 'source')
    target.append(inner)
    const container = sized()
    container.append(target)
    root.append(source, container)
    layer.start()
    paint()
    if (first)
      target.setAttribute('data-liquid-glass', '')
    root.append(target)
    if (!first)
      target.setAttribute('data-liquid-glass', '')
    await flush()
    paint()
    const surfaceOf = (element: HTMLElement) => layer.surfaces.find(surface => surface.element === element)!
    expect(surfaceOf(target).partner?.element).toBe(source)
    expect(surfaceOf(inner).host).toBe(surfaceOf(target))
    expect(surfaceOf(inner).partner).toBeNull()
    layer.dispose()
  })
})

describe('外层玻璃离开后的内层玻璃', () => {
  it.each([
    [
      '去掉 data-liquid-glass',
      (outer: HTMLElement) => outer.removeAttribute('data-liquid-glass'),
    ],
    [
      '在内层移走后移除',
      (outer: HTMLElement, inner: HTMLElement) => {
        outer.after(inner)
        outer.remove()
      },
    ],
  ])('外层%s，内层保持注册，属性变化后不变', async (_, leave) => {
    const { root, layer, registered } = setup()
    const outer = glass()
    const inner = glass()
    outer.append(inner)
    root.append(outer)
    layer.start()
    expect([outer, inner].map(registered)).toEqual([true, true])
    leave(outer, inner)
    await flush()
    expect([outer, inner].map(registered)).toEqual([false, true])
    inner.classList.add('hover')
    await flush()
    expect([outer, inner].map(registered)).toEqual([false, true])
    layer.dispose()
  })
})

describe('隐藏的同名玻璃', () => {
  function pair() {
    const context = setup()
    const from = glass()
    const to = glass()
    for (const element of [from, to])
      element.setAttribute('data-glass-morph', 'x')
    return { ...context, from, to }
  }

  it.each([
    [
      '自身',
      (to: HTMLElement) => to,
    ],
    [
      '容器',
      (to: HTMLElement) => to.parentElement!,
    ],
  ])('%s显示的同时移除另一块，接手它的体积', async (_, target) => {
    const { root, layer, paint, from, to } = pair()
    const container = sized()
    container.append(to)
    target(to).style.display = 'none'
    root.append(from, container)
    layer.start()
    paint()
    from.remove()
    target(to).style.display = 'block'
    await flush()
    LayoutResizeObserver.layout()
    paint()
    const surface = layer.surfaces.find(item => item.element === to)!
    expect(surface.outgoing).not.toBeNull()
    expect(layer.fading).toHaveLength(0)
    layer.dispose()
  })

  it('根元素隐藏期间换上的玻璃在恢复后直接到位', async () => {
    const { root, layer, paint, from, to } = pair()
    root.append(from)
    layer.start()
    paint()
    root.style.display = 'none'
    from.remove()
    root.append(to)
    await flush()
    LayoutResizeObserver.layout()
    root.style.display = 'block'
    LayoutResizeObserver.layout()
    paint()
    expect(layer.surfaces.find(item => item.element === to)!.outgoing).toBeNull()
    layer.dispose()
  })
})

describe('浏览器顶层里的玻璃', () => {
  function popover() {
    const context = setup()
    const element = glass()
    const container = hiddenContainer(element)
    context.root.append(container)
    context.layer.start()
    LayoutResizeObserver.layout()
    const open = (): void => {
      topLayer.add(container)
      container.style.display = 'block'
    }
    return { ...context, element, container, open }
  }

  it('显示后继续等待，不注册，也不请求重绘', async () => {
    const { layer, element, paint, onInvalidate, registered, open } = popover()
    onInvalidate.mockClear()
    open()
    for (let i = 0; i < 5; i++) {
      await flush()
      LayoutResizeObserver.layout()
      paint()
    }
    expect(registered(element)).toBe(false)
    expect(element.hasAttribute('drawable')).toBe(false)
    expect(onInvalidate).not.toHaveBeenCalled()
    layer.dispose()
  })

  it.each([
    ['容器', false],
    ['玻璃自身', true],
  ])('插入后%s立即进入顶层时注册', async (_, self) => {
    const { root, layer, registered } = setup()
    layer.start()
    const element = glass()
    const container = hiddenContainer(element)
    root.append(container)
    container.style.display = 'block'
    topLayer.add(self
      ? element
      : container)
    await flush()
    expect(registered(element)).toBe(true)
    expect(element.hasAttribute('drawable')).toBe(true)
    layer.dispose()
  })

  it('进入顶层之前已由自身的属性显示时注册', async () => {
    const { root, layer, registered } = setup()
    const element = glass()
    element.style.display = 'none'
    const container = sized()
    container.append(element)
    root.append(container)
    layer.start()
    LayoutResizeObserver.layout()
    element.style.display = ''
    await Promise.resolve()
    topLayer.add(container)
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(true)
    layer.dispose()
  })

  it.each([
    [
      '自身的属性',
      (element: HTMLElement) => element.classList.add('hover'),
    ],
    [
      '自身的玻璃标记',
      (element: HTMLElement) => element.setAttribute('data-liquid-glass', 'on'),
    ],
    [
      '内部元素的属性',
      (element: HTMLElement) => element.firstElementChild!.classList.add('hover'),
    ],
  ])('等待期间%s变化时注册，不再等待，移除后停止观察', async (_, change) => {
    const { layer, element, paint, registered, open } = popover()
    const child = glass()
    element.append(document.createElement('span'), child)
    await flush()
    open()
    await flush()
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(false)
    change(element)
    await flush()
    expect([element, child].map(registered)).toEqual([true, true])
    expect(LayoutResizeObserver.layout()).toBe(0)
    paint()
    expect(layer.surfaces).toHaveLength(2)
    element.remove()
    await flush()
    expect(registered(element)).toBe(false)
    expect(LayoutResizeObserver.watches(element)).toBe(false)
    layer.dispose()
  })

  it('离开顶层后仍然显示时，尺寸不变也在下一帧注册', () => {
    const { layer, element, container, paint, registered, open } = popover()
    open()
    LayoutResizeObserver.layout()
    paint()
    expect(registered(element)).toBe(false)
    topLayer.delete(container)
    expect(LayoutResizeObserver.layout()).toBe(0)
    paint()
    expect(registered(element)).toBe(true)
    layer.dispose()
  })

  it('随顶层关闭而隐藏，之后在页面里显示时注册', () => {
    const { layer, element, container, registered, open } = popover()
    open()
    LayoutResizeObserver.layout()
    topLayer.delete(container)
    container.style.display = 'none'
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(false)
    container.style.display = 'block'
    LayoutResizeObserver.layout()
    expect(registered(element)).toBe(true)
    layer.dispose()
  })
})
