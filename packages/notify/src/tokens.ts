// Task tokens: short references printed in a prefilled prompt ("Ask The Network for update T-7F3K9Q").
// They are references, not credentials. Access always comes from the assistant's OAuth grant: the
// caller's person id comes from that grant, never from the token. A token held by anyone else gets
// the same generic "no update" as an unknown token. A token only selects what to show; it never
// takes an action. Redeeming one tells us which surface the member used and that the link worked.

import { randomInt } from "node:crypto";
import type { Surface } from "./types.ts";
import { TOKEN_LENGTH } from "./reference.ts";
export { findToken, TOKEN_LENGTH, TOKEN_PATTERN } from "./reference.ts";

/** Crockford-style alphabet without 0/1/I/L/O/U, so tokens survive being read aloud or retyped. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
export const TOKEN_TTL_MS = 7 * 24 * 3600_000;

export interface TaskToken {
  token: string;
  personId: string;
  itemIds: string[];
  issuedAt: number;
  expiresAt: number;
  redeemedAt?: number;
  redeemedOn?: Surface;
}

export function newToken(rand: (max: number) => number = randomInt): string {
  let s = "";
  for (let i = 0; i < TOKEN_LENGTH; i++) {
    const index = rand(ALPHABET.length);
    // An injected random source that answers outside [0, max) would otherwise index
    // past the alphabet and spell "undefined" into the token, which then never
    // matches TOKEN_PATTERN and can never be redeemed.
    if (!Number.isInteger(index) || index < 0 || index >= ALPHABET.length) {
      throw new RangeError(`token random source returned ${index}, outside [0, ${ALPHABET.length})`);
    }
    s += ALPHABET[index];
  }
  return `T-${s}`;
}
