export const BLUR_SIGMAS = [2, 6, 16, 40, 80] as const

export interface GaussianTap {
  offset: number
  weight: number
}

export function gaussianKernel(): GaussianTap[] {
  const taps = Array.from({ length: 25 }, (_, index) => {
    const offset = (index - 12) / 4
    return {
      offset,
      weight: Math.exp(-offset * offset / 2),
    }
  })
  const sum = taps.reduce((total, tap) => total + tap.weight, 0)
  return taps.map(tap => ({ ...tap, weight: tap.weight / sum }))
}

export function gaussianLinearKernel(): GaussianTap[] {
  const discrete = gaussianKernel()
  const targetVariance = discrete.reduce((sum, tap) => sum + tap.offset * tap.offset * tap.weight, 0)
  const center = Math.floor(discrete.length / 2)
  const paired: GaussianTap[] = []
  for (let i = 0; i < center; i += 2) {
    const a = discrete[i]!
    const b = discrete[i + 1]!
    const weight = a.weight + b.weight
    paired.push({
      offset: (a.offset * a.weight + b.offset * b.weight) / weight,
      weight,
    })
  }
  const middle = discrete[center]!
  const rawVariance = paired.reduce((sum, tap) => sum + 2 * tap.offset * tap.offset * tap.weight, 0)
  const scale = rawVariance > 0
    ? Math.sqrt(targetVariance / rawVariance)
    : 1
  const left = paired.map(tap => ({
    offset: tap.offset * scale,
    weight: tap.weight,
  }))
  const right = left.map(tap => ({
    offset: -tap.offset,
    weight: tap.weight,
  })).reverse()
  return [
    ...left,
    middle,
    ...right,
  ]
}

export function incrementalSigma(previous: number, target: number): number {
  return Math.sqrt(Math.max(0, target * target - previous * previous))
}
