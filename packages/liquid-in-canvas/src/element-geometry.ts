/// <reference path="./html-in-canvas.d.ts" />

export function ownsElement(canvas: HTMLCanvasElement, element: Element): boolean {
  return element.isConnected && element.parentElement?.closest('canvas') === canvas
}

export function sharesCanvas(container: Element, element: Element): boolean {
  if (!container.contains(element))
    return false
  const owner = element.parentElement?.closest('canvas')
  return !owner || owner.contains(container)
}

export function isMissingPaintRecord(cause: unknown): boolean {
  return cause instanceof DOMException
    && cause.name === 'InvalidStateError'
    && cause.message.includes('No cached paint record')
}

export function clearElementGeometry(canvas: HTMLCanvasElement, element: Element): void {
  if (typeof canvas.clearElementGeometry === 'function' && ownsElement(canvas, element))
    canvas.clearElementGeometry(element)
}
