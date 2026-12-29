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

beforeEach(() => {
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

  it('用 CSS 显示的玻璃直接到位，不从来源分裂', () => {
    const { root, layer } = setup()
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
    expect(layer.morphPending).toBe(false)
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
