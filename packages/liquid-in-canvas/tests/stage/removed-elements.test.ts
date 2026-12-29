import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CanvasStage } from '../../src/CanvasStage'
import { installElementGeometry } from '../helpers/element-geometry'
import { createFakeGpu } from '../helpers/fake-gpu'

const mocks = vi.hoisted(() => ({
  createStageDevice: vi.fn(),
}))

vi.mock('../../src/gpu', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/gpu')>(),
  createStageDevice: mocks.createStageDevice,
}))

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

async function setup() {
  const canvas = document.createElement('canvas')
  Object.defineProperties(canvas, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
  })
  canvas.requestPaint = vi.fn()
  const requireOwned = installElementGeometry(canvas, { width: 160, height: 60 })
  const { device, queue } = createFakeGpu()
  queue.drawElementImageToTexture.mockImplementation(({ source }: { source: Element }) => requireOwned(source, 'drawElementImageToTexture'))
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

  const root = document.createElement('div')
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
  const paint = () => {
    queue.submit.mockClear()
    canvas.dispatchEvent(new Event('paint'))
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
  }
}

beforeEach(() => {
  resizeCallbacks.length = 0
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
    disconnect() {}
  })
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
})

afterEach(() => {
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
    element.getClientRects = () => [
      new DOMRect(300, 300, 160, 60),
    ] as unknown as DOMRectList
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
