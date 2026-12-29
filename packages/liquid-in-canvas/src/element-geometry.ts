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

const drawableClaims = new WeakMap<Element, number>()

export function claimDrawable(element: Element): boolean {
  const claims = drawableClaims.get(element) ?? 0
  if (claims === 0 && element.hasAttribute('drawable'))
    return false
  drawableClaims.set(element, claims + 1)
  element.setAttribute('drawable', '')
  return true
}

export function releaseDrawable(element: Element): void {
  const claims = drawableClaims.get(element) ?? 0
  if (claims > 1) {
    drawableClaims.set(element, claims - 1)
    return
  }
  drawableClaims.delete(element)
  element.removeAttribute('drawable')
}

export function clearElementGeometry(canvas: HTMLCanvasElement, element: Element): void {
  if (typeof canvas.clearElementGeometry === 'function' && element.hasAttribute('drawable') && ownsElement(canvas, element))
    canvas.clearElementGeometry(element)
}
