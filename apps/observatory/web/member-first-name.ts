/** First-name label for a member: padding never leaves an empty slot. */

/** The member's first name for display, or the fallback when the name is blank or missing. */
export function firstNameOf(name: string | undefined, fallback: string): string {
  const trimmed = name?.trim();
  return trimmed ? trimmed.split(/\s+/)[0]! : fallback;
}
