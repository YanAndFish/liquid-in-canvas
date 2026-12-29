/// <reference path="./html-in-canvas.d.ts" />

export function clearElementGeometry(canvas: HTMLCanvasElement, element: Element): void {
  if (typeof canvas.clearElementGeometry !== 'function')
    return
  if (element.isConnected && element.parentElement?.closest('canvas') === canvas)
    canvas.clearElementGeometry(element)
}
