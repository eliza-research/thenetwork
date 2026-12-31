/** One leaf of a brand's tokens.json: the key path to it and its value. */
export interface TokenLeaf {
  path: string[]
  value: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The leaves of a parsed tokens.json. An empty object is a leaf of its own, so a brand that
 * drops or adds one is seen; an array is a leaf, compared by value below. Paths stay as key
 * segments, so a key containing a dot never reads as a nested key.
 */
export function tokenLeaves(value: unknown, path: string[] = []): TokenLeaf[] {
  if (!isRecord(value) || Object.keys(value).length === 0) return [{ path, value }]
  return Object.entries(value).flatMap(([key, each]) => tokenLeaves(each, [...path, key]))
}

/** The map key of one leaf path. Segment boundaries survive, unlike a dot join. */
export const tokenLeafKey = (path: readonly string[]): string => JSON.stringify(path)

/** Two leaf values are the same token value: arrays and empty objects compare by content. */
export const sameTokenLeafValue = (one: unknown, other: unknown): boolean =>
  JSON.stringify(one) === JSON.stringify(other)
