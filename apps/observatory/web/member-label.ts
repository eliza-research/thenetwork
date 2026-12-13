/** Display labels for members and areas: padding never leaves an empty slot. */

/** The member's full name for display, or the fallback when the name is blank. */
export function memberDisplayName(name: string | undefined, fallback: string): string {
  const trimmed = name?.trim();
  return trimmed ? trimmed : fallback;
}

/** The member's first name for display, or the fallback when the name is blank. */
export function memberFirstName(name: string | undefined, fallback: string): string {
  const trimmed = name?.trim();
  return trimmed ? trimmed.split(/\s+/)[0]! : fallback;
}

/** The area label for display, or undefined when the area is blank. */
export function areaLabel(area: string | undefined): string | undefined {
  const trimmed = area?.trim();
  return trimmed ? trimmed : undefined;
}
