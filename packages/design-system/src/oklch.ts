/**
 * The components of one opaque oklch token value, as the brand tokens write it:
 * `oklch(<lightness> <chroma> <hue>)` with a plain decimal for each component.
 * A component that is not one finite decimal is refused, so a malformed token
 * fails as malformed instead of measuring as NaN or an infinite distance.
 */
export function parseOklch(value: string): [number, number, number] {
  const decimal = String.raw`(?:\d+(?:\.\d*)?|\.\d+)`
  const match = new RegExp(`^oklch\\((${decimal}) (${decimal}) (${decimal})\\)$`).exec(value)
  if (!match) throw new Error(`${value} is not an opaque oklch color`)
  const components = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number]
  if (!components.every(Number.isFinite)) throw new Error(`${value} is not an opaque oklch color`)
  return components
}
