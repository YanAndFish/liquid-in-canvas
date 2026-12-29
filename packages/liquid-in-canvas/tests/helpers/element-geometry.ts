import { vi } from 'vitest'

export function installElementGeometry(canvas: HTMLCanvasElement, size: { width: number, height: number }) {
  const requireOwned = (element: Element, method: string) => {
    if (!element.isConnected || element.parentElement?.closest('canvas') !== canvas)
      throw new DOMException(`${method} can only be called on an element's nearest ancestor <canvas>.`, 'InvalidStateError')
  }
  const requireDrawable = (element: Element, method: string) => {
    requireOwned(element, method)
    if (!element.hasAttribute('drawable'))
      throw new DOMException(`${method} requires a drawable element.`, 'InvalidStateError')
  }
  canvas.updateElementGeometry = vi.fn((element: Element) => requireDrawable(element, 'updateElementGeometry'))
  canvas.clearElementGeometry = vi.fn((element: Element) => requireDrawable(element, 'clearElementGeometry'))
  canvas.getElementImageDefaultSize = (element) => {
    requireOwned(element, 'getElementImageDefaultSize')
    return size
  }
  return requireOwned
}
