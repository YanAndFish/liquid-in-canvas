const PENDING_FRAMES = 10
const RENDERED: CheckVisibilityOptions = { visibilityProperty: true, contentVisibilityAuto: true }

function isMissingPaintRecord(cause: unknown): boolean {
  return cause instanceof DOMException
    && cause.name === 'InvalidStateError'
    && cause.message.includes('No cached paint record')
}

function boxless(element: Element): boolean {
  return getComputedStyle(element).display === 'contents'
}

function rendered(element: Element): boolean {
  return typeof element.checkVisibility !== 'function' || element.checkVisibility(RENDERED)
}

export function inTopLayer(canvas: HTMLCanvasElement, element: Element): boolean {
  for (let node: Element | null = element; node && node !== canvas; node = node.parentElement) {
    if (getComputedStyle(node).getPropertyValue('overlay') === 'auto')
      return true
  }
  return false
}

export class PaintRecordWatch {
  private readonly canvas: HTMLCanvasElement
  private pending = 0

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
  }

  found(): void {
    this.pending = 0
  }

  missed(element: Element, cause: unknown): void {
    if (!isMissingPaintRecord(cause) || boxless(element))
      throw cause
    if (!rendered(element) || inTopLayer(this.canvas, element)) {
      this.pending = 0
      return
    }
    if (++this.pending > PENDING_FRAMES)
      throw cause
    this.canvas.requestPaint()
  }
}
