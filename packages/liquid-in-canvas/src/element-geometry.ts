/// <reference path="./html-in-canvas.d.ts" />

export function ownsElement(canvas: HTMLCanvasElement, element: Element): boolean {
  return element.isConnected && element.parentElement?.closest('canvas') === canvas
}

export function clearElementGeometry(canvas: HTMLCanvasElement, element: Element): void {
  if (typeof canvas.clearElementGeometry === 'function' && ownsElement(canvas, element))
    canvas.clearElementGeometry(element)
}
