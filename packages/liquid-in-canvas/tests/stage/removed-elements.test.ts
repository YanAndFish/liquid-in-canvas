import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CanvasStage } from '../../src/CanvasStage'
import { mountLiquidGlass } from '../../src/mount'
import { installElementGeometry } from '../helpers/element-geometry'
import { createFakeGpu } from '../helpers/fake-gpu'

const mocks = vi.hoisted(() => ({
  createStageDevice: vi.fn(),
}))

vi.mock('../../src/gpu', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/gpu')>(),
  createStageDevice: mocks.createStageDevice,
}))

vi.mock('../../src/support', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/support')>(),
  detectStageSupport: () => ({ supported: true, report: {}, missing: [] }),
}))

const topLayer = new Set<Element>()
const resizeCallbacks: ((entries: { target: Element, contentRect: DOMRect }[]) => void)[] = []

function sized<T extends HTMLElement>(element: T, rect: DOMRect): T {
  Object.defineProperties(element, {
    offsetWidth: { value: rect.width },
    offsetHeight: { value: rect.height },
    offsetParent: {
      get: () => element.parentElement,
    },
  })
  element.getBoundingClientRect = () => rect
  element.getClientRects = () => [rect] as unknown as DOMRectList
  return element
}

function glass(): HTMLElement {
  const element = sized(document.createElement('div'), new DOMRect(20, 20, 160, 60))
  element.setAttribute('data-liquid-glass', '')
  return element
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

async function setup(root: HTMLElement = document.createElement('div')) {
  const canvas = document.createElement('canvas')
  Object.defineProperties(canvas, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
  })
  canvas.requestPaint = vi.fn()
  const requireOwned = installElementGeometry(canvas, { width: 160, height: 60 })
  const { device, queue } = createFakeGpu()
  const failures = new Map<Element, Error>()
  const uploads: Element[] = []
  queue.drawElementImageToTexture.mockImplementation(({ source }: { source: Element }) => {
    requireOwned(source, 'drawElementImageToTexture')
    const failure = failures.get(source)
    if (failure)
      throw failure
    uploads.push(source)
  })
  const pass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    draw: vi.fn(),
    end: vi.fn(),
  }
  Object.assign(device, {
    lost: new Promise(() => {}),
    addEventListener: vi.fn(),
    destroy: vi.fn(),
    createCommandEncoder: () => ({
      beginRenderPass: () => pass,
      finish: () => ({}),
    }),
  })
  mocks.createStageDevice.mockResolvedValue({
    device,
    context: {
      getCurrentTexture: () => ({
        createView: () => ({}),
      }),
    },
    format: 'bgra8unorm-srgb',
  })

  const page = sized(document.createElement('main'), new DOMRect(0, 0, 800, 600))
  const overlay = document.createElement('div')
  overlay.setAttribute('data-stage-overlay', '')
  page.append(glass(), glass(), glass())
  root.append(page, overlay)
  canvas.append(root)
  document.body.append(canvas)

  const onFault = vi.fn()
  const stage = new CanvasStage({ canvas, onFault })
  await stage.init()
  stage.start(root)
  const paint = (changedElements: Element[] = []) => {
    queue.submit.mockClear()
    canvas.dispatchEvent(Object.assign(new Event('paint'), { changedElements }))
    return queue.submit.mock.calls.length
  }
  expect(paint()).toBe(1)
  expect(page.querySelectorAll('[drawable]')).toHaveLength(3)
  return {
    canvas,
    root,
    page,
    overlay,
    stage,
    onFault,
    paint,
    failures,
    uploads,
  }
}

function mountCanvas(root: HTMLElement, prepare: (canvas: HTMLCanvasElement) => void = () => {}) {
  return mountLiquidGlass({
    root,
    mode: 'canvas',
    beforeStart: () => {
      const canvas = root.parentElement as HTMLCanvasElement
      canvas.requestPaint = vi.fn()
      installElementGeometry(canvas, { width: 160, height: 60 })
      prepare(canvas)
    },
  })
}

function unpainted(): DOMException {
  return new DOMException('Failed to execute \'drawElementImageToTexture\' on \'GPUQueue\': No cached paint record for element.', 'InvalidStateError')
}

function setShown(root: HTMLElement, shown: boolean): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-liquid-glass]'))
    element.checkVisibility = () => shown
}

function setTopLayer(element: Element, active: boolean): void {
  topLayer[active
    ? 'add'
    : 'delete'](element)
}

function nestedCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.setAttribute('content', 'drawable')
  return canvas
}

beforeEach(() => {
  resizeCallbacks.length = 0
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
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: (entries: { target: Element, contentRect: DOMRect }[]) => void) {
      resizeCallbacks.push(callback)
    }

    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})

afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('元素离开画布', () => {
  it('整页移除后注销其中的玻璃，下一帧照常绘制，新页面的玻璃正常注册', async () => {
    const { canvas, root, page, stage, onFault, paint } = await setup()
    const removed = [...page.children]
    page.remove()
    await flush()
    expect(paint()).toBe(1)
    expect(onFault).not.toHaveBeenCalled()
    expect(removed.some(element => element.hasAttribute('drawable'))).toBe(false)
    expect(canvas.clearElementGeometry).not.toHaveBeenCalled()

    const next = sized(document.createElement('main'), new DOMRect(0, 0, 800, 600))
    next.append(glass())
    root.prepend(next)
    await flush()
    expect(paint()).toBe(1)
    expect(next.firstElementChild!.hasAttribute('drawable')).toBe(true)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('变更记录送达之前就绘制时，由帧内清理注销已移除的玻璃', async () => {
    const { page, stage, onFault, paint } = await setup()
    page.remove()
    expect(paint()).toBe(1)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('玻璃移到根元素之外时注销，不再更新它的几何', async () => {
    const { canvas, page, stage, onFault, paint } = await setup()
    const element = page.firstElementChild as HTMLElement
    document.body.append(element)
    vi.mocked(canvas.updateElementGeometry).mockClear()
    Object.defineProperty(element, 'offsetLeft', { value: 300, configurable: true })
    expect(paint()).toBe(1)
    await flush()
    expect(paint()).toBe(1)
    expect(element.hasAttribute('drawable')).toBe(false)
    expect(canvas.updateElementGeometry).not.toHaveBeenCalledWith(element, expect.anything())
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('仍在画布里的玻璃注销时清除几何', async () => {
    const { canvas, page, stage } = await setup()
    const element = page.firstElementChild!
    element.removeAttribute('data-liquid-glass')
    await flush()
    expect(canvas.clearElementGeometry).toHaveBeenCalledExactlyOnceWith(element)
    stage.dispose()
  })

  it('玻璃之下的元素移除后释放，不影响所在的玻璃', async () => {
    const { page, stage, onFault, paint } = await setup()
    const host = page.firstElementChild!
    const picture = sized(document.createElement('div'), new DOMRect(30, 30, 80, 40))
    picture.setAttribute('data-glass-place', 'below')
    host.append(picture)
    await flush()
    paint()
    expect(picture.hasAttribute('drawable')).toBe(true)
    picture.remove()
    await flush()
    expect(paint()).toBe(1)
    expect(picture.hasAttribute('drawable')).toBe(false)
    expect(host.hasAttribute('drawable')).toBe(true)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('玻璃之下的元素移出画布后，变更记录送达之前就绘制时不更新它的几何', async () => {
    const { canvas, page, stage, onFault, paint } = await setup()
    const host = page.firstElementChild!
    const picture = sized(document.createElement('div'), new DOMRect(30, 30, 80, 40))
    picture.setAttribute('data-glass-place', 'below')
    host.append(picture)
    await flush()
    paint()
    expect(canvas.updateElementGeometry).toHaveBeenCalledWith(picture, expect.anything())
    document.body.append(picture)
    Object.defineProperty(picture, 'offsetLeft', { value: 500 })
    vi.mocked(canvas.updateElementGeometry).mockClear()
    expect(paint()).toBe(1)
    expect(canvas.updateElementGeometry).not.toHaveBeenCalledWith(picture, expect.anything())
    await flush()
    expect(paint()).toBe(1)
    expect(picture.hasAttribute('drawable')).toBe(false)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it.each([
    [
      '根元素移除',
      (root: HTMLElement) => root.remove(),
    ],
    [
      '根元素移到别处',
      (root: HTMLElement) => document.body.append(root),
    ],
    [
      '画布连同根元素移除',
      (_: HTMLElement, canvas: HTMLCanvasElement) => canvas.remove(),
    ],
  ])('%s期间暂停绘制，放回后恢复，并注册期间添加的玻璃', async (_, detach) => {
    const { canvas, root, page, stage, onFault, paint } = await setup()
    detach(root, canvas)
    expect(paint()).toBe(0)
    const added = glass()
    page.append(added)
    await flush()
    expect(paint()).toBe(0)
    expect(added.hasAttribute('drawable')).toBe(false)

    if (!canvas.isConnected)
      document.body.append(canvas)
    if (root.parentElement !== canvas)
      canvas.append(root)
    expect(paint()).toBe(1)
    expect(added.hasAttribute('drawable')).toBe(true)
    expect(canvas.updateElementGeometry).toHaveBeenCalledWith(added, expect.anything())
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('根元素不在画布期间改变尺寸，放回后按新尺寸绘制', async () => {
    const { canvas, root, stage, onFault, paint } = await setup()
    root.remove()
    resizeCallbacks[0]!([
      {
        target: canvas,
        contentRect: new DOMRect(0, 0, 400, 300),
      },
    ])
    vi.mocked(canvas.updateElementGeometry).mockClear()
    expect(paint()).toBe(0)
    expect(canvas.updateElementGeometry).not.toHaveBeenCalled()
    canvas.append(root)
    expect(paint()).toBe(1)
    expect(stage.getMetrics()).toMatchObject({ cssWidth: 400, cssHeight: 300 })
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it.each([
    ['变更记录送达之前', false],
    ['变更记录送达之后', true],
  ])('玻璃移进根元素里的另一块画布时注销，移回后重新注册（%s绘制）', async (_, observed) => {
    const { canvas, page, stage, onFault, paint } = await setup()
    const element = page.firstElementChild as HTMLElement
    const inner = nestedCanvas()
    page.append(inner)
    await flush()
    inner.append(element)
    Object.defineProperty(element, 'offsetLeft', { value: 300, configurable: true })
    vi.mocked(canvas.updateElementGeometry).mockClear()
    if (observed)
      await flush()
    expect(paint()).toBe(1)
    expect(element.hasAttribute('drawable')).toBe(false)
    const setAttribute = vi.spyOn(element, 'setAttribute')
    element.className = 'changed'
    await flush()
    expect(paint()).toBe(1)
    expect(setAttribute).not.toHaveBeenCalledWith('drawable', '')
    expect(canvas.updateElementGeometry).not.toHaveBeenCalledWith(element, expect.anything())

    page.append(element)
    await flush()
    expect(paint()).toBe(1)
    expect(element.hasAttribute('drawable')).toBe(true)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it.each([
    ['变更记录送达之前', false],
    ['变更记录送达之后', true],
  ])('玻璃之下的元素移进玻璃里的另一块画布时释放，移回后恢复（%s绘制）', async (_, observed) => {
    const { canvas, page, stage, onFault, paint } = await setup()
    const host = page.firstElementChild!
    const picture = sized(document.createElement('div'), new DOMRect(30, 30, 80, 40))
    picture.setAttribute('data-glass-place', 'below')
    const inner = nestedCanvas()
    host.append(picture, inner)
    await flush()
    paint()
    expect(picture.hasAttribute('drawable')).toBe(true)
    inner.append(picture)
    Object.defineProperty(picture, 'offsetLeft', { value: 500, configurable: true })
    vi.mocked(canvas.updateElementGeometry).mockClear()
    if (observed)
      await flush()
    expect(paint()).toBe(1)
    await flush()
    expect(paint()).toBe(1)
    expect(picture.hasAttribute('drawable')).toBe(false)
    expect(canvas.updateElementGeometry).not.toHaveBeenCalledWith(picture, expect.anything())

    host.append(picture)
    await flush()
    expect(paint()).toBe(1)
    expect(picture.hasAttribute('drawable')).toBe(true)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('根元素隐藏时跳过绘制，不请求重绘，也不报告故障，恢复后继续', async () => {
    const { canvas, root, stage, onFault, paint, failures } = await setup()
    failures.set(root, unpainted())
    root.checkVisibility = () => false
    vi.mocked(canvas.requestPaint).mockClear()
    for (let i = 0; i < 40; i++)
      expect(paint()).toBe(0)
    expect(canvas.requestPaint).not.toHaveBeenCalled()
    failures.delete(root)
    root.checkVisibility = () => true
    expect(paint()).toBe(1)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('根元素刚放回、还没有绘制记录时请求下一帧，有记录后恢复', async () => {
    const { canvas, root, stage, onFault, paint, failures } = await setup()
    for (let round = 0; round < 10; round++) {
      failures.set(root, unpainted())
      vi.mocked(canvas.requestPaint).mockClear()
      expect(paint()).toBe(0)
      expect(paint()).toBe(0)
      expect(canvas.requestPaint).toHaveBeenCalledTimes(2)
      failures.delete(root)
      expect(paint()).toBe(1)
    }
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it.each([
    ['根元素', 'root', 0],
    ['前景层', 'overlay', 1],
  ] as const)('%s在浏览器顶层期间跳过上传，不报告故障，退出后恢复', async (_, target, submitted) => {
    const { canvas, stage, onFault, paint, failures, uploads, ...elements } = await setup()
    elements.overlay.append(document.createElement('span'))
    const element = elements[target]
    for (let round = 0; round < 2; round++) {
      setTopLayer(element, true)
      failures.set(element, unpainted())
      vi.mocked(canvas.requestPaint).mockClear()
      for (let i = 0; i < 40; i++)
        expect(paint()).toBe(submitted)
      if (target === 'root')
        expect(canvas.requestPaint).not.toHaveBeenCalled()

      setTopLayer(element, false)
      expect(paint()).toBe(submitted)
      expect(canvas.requestPaint).toHaveBeenCalled()
      failures.delete(element)
      uploads.length = 0
      expect(paint()).toBe(1)
      expect(uploads).toContain(element)
    }
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('前景层的祖先在浏览器顶层期间只跳过前景层，不报告故障，退出后恢复', async () => {
    const { root, overlay, stage, onFault, paint, failures, uploads } = await setup()
    const wrapper = document.createElement('div')
    root.append(wrapper)
    wrapper.append(overlay)
    overlay.append(document.createElement('span'))
    setTopLayer(wrapper, true)
    failures.set(overlay, unpainted())
    for (let i = 0; i < 40; i++)
      expect(paint()).toBe(1)
    setTopLayer(wrapper, false)
    failures.delete(overlay)
    uploads.length = 0
    expect(paint()).toBe(1)
    expect(uploads).toContain(overlay)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('画布所在的顶层不影响判断，元素一直没有绘制记录时仍然报告故障', async () => {
    const { canvas, root, stage, onFault, paint, failures } = await setup()
    setTopLayer(canvas, true)
    const failure = unpainted()
    failures.set(root, failure)
    for (let i = 0; i < 40; i++)
      paint()
    expect(onFault).toHaveBeenCalledExactlyOnceWith(failure)
    stage.dispose()
  })

  it('退出顶层后一直没有绘制记录时仍然报告故障', async () => {
    const { root, stage, onFault, paint, failures } = await setup()
    const failure = unpainted()
    failures.set(root, failure)
    setTopLayer(root, true)
    for (let i = 0; i < 40; i++)
      paint()
    expect(onFault).not.toHaveBeenCalled()
    setTopLayer(root, false)
    for (let i = 0; i < 40; i++)
      paint()
    expect(onFault).toHaveBeenCalledExactlyOnceWith(failure)
    stage.dispose()
  })

  it.each(['root', 'overlay'] as const)('可见的元素一直没有绘制记录时报告故障（%s）', async (target) => {
    const context = await setup()
    context.overlay.append(document.createElement('span'))
    const failure = unpainted()
    context.failures.set(context[target], failure)
    for (let i = 0; i < 40; i++)
      context.paint()
    expect(context.onFault).toHaveBeenCalledExactlyOnceWith(failure)
    context.stage.dispose()
  })

  it.each([
    ['根元素', 'root'],
    ['前景层', 'overlay'],
  ] as const)('%s为 display: contents 时没有盒子，立即报告故障', async (_, target) => {
    const context = await setup()
    context.overlay.append(document.createElement('span'))
    context[target].style.display = 'contents'
    context[target].checkVisibility = () => false
    const failure = unpainted()
    context.failures.set(context[target], failure)
    context.paint()
    expect(context.onFault).toHaveBeenCalledExactlyOnceWith(failure)
    context.stage.dispose()
  })

  it.each([
    [
      '移出画布',
      (root: HTMLElement) => root.remove(),
      (root: HTMLElement, canvas: HTMLCanvasElement) => canvas.append(root),
    ],
    [
      '隐藏',
      (root: HTMLElement) => setShown(root, false),
      (root: HTMLElement) => setShown(root, true),
    ],
    [
      '进入浏览器顶层',
      (root: HTMLElement) => setTopLayer(root, true),
      (root: HTMLElement) => setTopLayer(root, false),
    ],
  ])('根元素%s期间不反复请求重绘，恢复后重新上传玻璃内容', async (_, hide, show) => {
    vi.useFakeTimers()
    const { canvas, root, page, stage, paint, uploads } = await setup()
    hide(root)
    window.dispatchEvent(new Event('resize'))
    await vi.advanceTimersByTimeAsync(3000)
    vi.mocked(canvas.requestPaint).mockClear()
    await vi.advanceTimersByTimeAsync(5000)
    expect(canvas.requestPaint).not.toHaveBeenCalled()

    show(root, canvas)
    uploads.length = 0
    expect(paint()).toBe(1)
    expect(uploads).toEqual(expect.arrayContaining([...page.children]))
    stage.dispose()
  })

  it('玻璃在浏览器顶层期间不为玻璃之下的元素反复请求重绘，退出后恢复上传', async () => {
    vi.useFakeTimers()
    const { canvas, page, stage, onFault, paint, failures, uploads } = await setup()
    const host = page.firstElementChild!
    const picture = sized(document.createElement('div'), new DOMRect(30, 30, 80, 40))
    picture.setAttribute('data-glass-place', 'below')
    host.append(picture)
    await vi.advanceTimersByTimeAsync(0)
    paint([...page.children])
    setTopLayer(host, true)
    failures.set(host, unpainted()).set(picture, unpainted())
    paint([picture])
    await vi.advanceTimersByTimeAsync(3000)
    for (let i = 0; i < 5; i++) {
      paint()
      vi.mocked(canvas.requestPaint).mockClear()
      await vi.advanceTimersByTimeAsync(1000)
      expect(canvas.requestPaint).not.toHaveBeenCalled()
    }

    setTopLayer(host, false)
    paint()
    vi.mocked(canvas.requestPaint).mockClear()
    await vi.advanceTimersByTimeAsync(1000)
    expect(canvas.requestPaint).toHaveBeenCalled()
    failures.clear()
    uploads.length = 0
    expect(paint()).toBe(1)
    expect(uploads).toContain(picture)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('根元素隐藏期间添加的玻璃没有尺寸，恢复后的第一帧注册', async () => {
    const { root, page, stage, onFault, paint, failures } = await setup()
    failures.set(root, unpainted())
    root.checkVisibility = () => false
    let rect = new DOMRect()
    const added = document.createElement('div')
    added.setAttribute('data-liquid-glass', '')
    Object.defineProperties(added, {
      offsetWidth: {
        get: () => rect.width,
      },
      offsetHeight: {
        get: () => rect.height,
      },
      offsetParent: {
        get: () => page,
      },
    })
    added.getClientRects = () => [rect] as unknown as DOMRectList
    page.append(added)
    await flush()
    expect(paint()).toBe(0)
    expect(added.hasAttribute('drawable')).toBe(false)

    failures.delete(root)
    root.checkVisibility = () => true
    rect = new DOMRect(20, 100, 160, 60)
    expect(paint()).toBe(1)
    expect(added.hasAttribute('drawable')).toBe(true)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it('前景层还没有绘制记录时只跳过前景层', async () => {
    const { overlay, stage, onFault, paint, failures } = await setup()
    overlay.append(document.createElement('span'))
    failures.set(overlay, unpainted())
    expect(paint()).toBe(1)
    failures.delete(overlay)
    expect(paint()).toBe(1)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it.each([
    [
      '根元素',
      'root',
      new DOMException('Canvas is lost.', 'InvalidStateError'),
    ],
    [
      '根元素',
      'root',
      new TypeError('Only drawable descendants of the <canvas> element can be passed.'),
    ],
    [
      '前景层',
      'overlay',
      new DOMException('Canvas is lost.', 'InvalidStateError'),
    ],
  ] as const)('%s上传遇到其他错误时仍然报告故障', async (_, target, failure) => {
    const context = await setup()
    context.overlay.append(document.createElement('span'))
    context.failures.set(context[target], failure)
    expect(context.paint()).toBe(0)
    expect(context.onFault).toHaveBeenCalledExactlyOnceWith(failure)
    context.stage.dispose()
  })

  it('前景层移除后停止上传，放回后恢复', async () => {
    const { root, overlay, stage, onFault, paint } = await setup()
    overlay.append(document.createElement('span'))
    expect(paint()).toBe(1)
    overlay.remove()
    expect(paint()).toBe(1)
    root.append(overlay)
    expect(paint()).toBe(1)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
  })

  it.each([
    [
      '根元素的内容已清空',
      (root: HTMLElement) => root.replaceChildren(),
    ],
    [
      '根元素已移出画布',
      (root: HTMLElement) => document.body.append(root),
    ],
    [
      '画布已移出文档',
      (root: HTMLElement) => root.parentElement!.remove(),
    ],
  ])('%s时可以销毁舞台', async (_, detach) => {
    const { root, page, overlay, stage } = await setup()
    detach(root)
    expect(() => stage.dispose()).not.toThrow()
    expect(page.querySelector('[drawable]')).toBeNull()
    expect(overlay.hasAttribute('drawable')).toBe(false)
  })
})

describe('两个舞台之间移动', () => {
  it.each([
    ['后创建的舞台移到先创建的舞台', 1, 0],
    ['先创建的舞台移到后创建的舞台', 0, 1],
  ])('玻璃从%s后正常显示，移走后去掉 drawable', async (_, from, to) => {
    const stages = [await setup(), await setup()]
    const source = stages[from]!
    const target = stages[to]!
    const element = source.page.firstElementChild as HTMLElement
    target.page.append(element)
    await flush()
    expect(element.hasAttribute('drawable')).toBe(true)
    target.uploads.length = 0
    Object.defineProperty(element, 'offsetLeft', { value: 300, configurable: true })
    vi.mocked(target.canvas.updateElementGeometry).mockClear()
    expect(target.paint()).toBe(1)
    expect(target.canvas.updateElementGeometry).toHaveBeenCalledWith(element, expect.anything())
    expect(target.paint([element])).toBe(1)
    expect(target.uploads).toContain(element)
    expect(source.paint()).toBe(1)

    element.remove()
    await flush()
    expect(element.hasAttribute('drawable')).toBe(false)
    for (const { stage, onFault } of stages) {
      expect(onFault).not.toHaveBeenCalled()
      stage.dispose()
    }
  })

  it('玻璃之下的元素移到先创建的舞台后仍然单独绘制', async () => {
    const first = await setup()
    const second = await setup()
    const picture = sized(document.createElement('div'), new DOMRect(30, 30, 80, 40))
    picture.setAttribute('data-glass-place', 'below')
    second.page.firstElementChild!.append(picture)
    await flush()
    second.paint()
    expect(picture.hasAttribute('drawable')).toBe(true)
    first.page.firstElementChild!.append(picture)
    await flush()
    first.paint()
    second.paint()
    expect(picture.hasAttribute('drawable')).toBe(true)
    expect(first.onFault).not.toHaveBeenCalled()
    expect(second.onFault).not.toHaveBeenCalled()
    first.stage.dispose()
    second.stage.dispose()
    expect(picture.hasAttribute('drawable')).toBe(false)
  })

  it('把另一个舞台里玻璃之下的元素作为根元素启动舞台，前一个舞台释放它时保留 drawable', async () => {
    const outer = await setup()
    const picture = sized(document.createElement('div'), new DOMRect(30, 30, 80, 40))
    picture.setAttribute('data-glass-place', 'below')
    outer.page.firstElementChild!.append(picture)
    await flush()
    outer.paint()
    expect(picture.hasAttribute('drawable')).toBe(true)
    const inner = await setup(picture)
    await flush()
    expect(outer.paint()).toBe(1)
    expect(picture.hasAttribute('drawable')).toBe(true)
    expect(inner.paint()).toBe(1)
    expect(outer.onFault).not.toHaveBeenCalled()
    expect(inner.onFault).not.toHaveBeenCalled()
    inner.stage.dispose()
    outer.stage.dispose()
  })

  it('页面自己写的 drawable 在注销后保留', async () => {
    const { page, stage } = await setup()
    const element = glass()
    element.setAttribute('drawable', '')
    page.append(element)
    await flush()
    element.remove()
    await flush()
    expect(element.hasAttribute('drawable')).toBe(true)
    stage.dispose()
  })

  it('drawable 被页面去掉后仍然可以销毁舞台', async () => {
    const { root, overlay, page, stage } = await setup()
    for (const element of [root, overlay, ...page.children])
      element.removeAttribute('drawable')
    expect(() => stage.dispose()).not.toThrow()
  })
})

describe('mountLiquidGlass 与 drawable', () => {
  it.each(['前景层', '玻璃之下的元素'])('外层舞台的%s单独挂载并销毁后，外层舞台继续绘制', async (kind) => {
    const { page, overlay, stage, onFault, paint } = await setup()
    const picture = sized(document.createElement('div'), new DOMRect(30, 30, 80, 40))
    picture.setAttribute('data-glass-place', 'below')
    page.firstElementChild!.append(picture)
    overlay.append(document.createElement('span'))
    await flush()
    paint()
    const target = kind === '前景层'
      ? overlay
      : picture
    expect(target.hasAttribute('drawable')).toBe(true)

    const mount = await mountCanvas(target)
    mount.dispose()
    expect(target.hasAttribute('drawable')).toBe(true)
    await flush()
    expect(paint()).toBe(1)
    expect(target.hasAttribute('drawable')).toBe(true)
    expect(onFault).not.toHaveBeenCalled()
    stage.dispose()
    expect(target.hasAttribute('drawable')).toBe(false)
  })

  it.each([true, false])('销毁后根元素的 drawable 恢复为挂载前的状态（页面自己写了：%s）', async (authored) => {
    const { stage } = await setup()
    const root = document.createElement('div')
    root.toggleAttribute('drawable', authored)
    document.body.append(root)
    const mount = await mountCanvas(root)
    expect(root.hasAttribute('drawable')).toBe(true)
    mount.dispose()
    expect(root.hasAttribute('drawable')).toBe(authored)
    stage.dispose()
  })

  it('初始化或启动中途失败时不残留 drawable', async () => {
    const { stage } = await setup()
    const root = document.createElement('div')
    document.body.append(root)
    const failure = new Error('failed')
    await expect(mountCanvas(root, (canvas) => {
      canvas.updateElementGeometry = () => {
        throw failure
      }
    })).rejects.toBe(failure)
    expect(root.hasAttribute('drawable')).toBe(false)
    expect(root.parentElement).toBe(document.body)

    mocks.createStageDevice.mockRejectedValueOnce(failure)
    await expect(mountCanvas(root)).rejects.toBe(failure)
    expect(root.hasAttribute('drawable')).toBe(false)
    expect(root.parentElement).toBe(document.body)
    stage.dispose()
  })
})
