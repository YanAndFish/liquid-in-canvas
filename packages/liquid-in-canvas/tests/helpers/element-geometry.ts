import { vi } from 'vitest'

export function installElementGeometry(canvas: HTMLCanvasElement, size: { width: number, height: number }) {
  const requireOwned = (element: Element, method: string) => {
    if (!element.isConnected || element.parentElement?.closest('canvas') !== canvas)
      throw new DOMException(`${method} can only be called on an element's nearest ancestor <canvas>.`, 'InvalidStateError')
  }
  canvas.updateElementGeometry = vi.fn((element: Element) => requireOwned(element, 'updateElementGeometry'))
  canvas.clearElementGeometry = vi.fn((element: Element) => requireOwned(element, 'clearElementGeometry'))
  canvas.getElementImageDefaultSize = (element) => {
    requireOwned(element, 'getElementImageDefaultSize')
    return size
  }
  return requireOwned
}
