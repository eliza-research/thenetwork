// spec/brandIdentity.md, "Each accent has one color for light mode and one for dark mode"
import type { ComponentProps } from "react";
import { cn } from "../lib/cn.ts";

export type HeadlineProps = Omit<ComponentProps<"h1">, "children"> & {
  /** The text before the highlighted word. */
  lead: string;
  /** The highlighted word, filled with the brand color. */
  mark: string;
  /** The text after the highlighted word. */
  tail: string;
};

/** The one heading of a landing page: a short line with one word highlighted in the brand color. */
/** The headline parts as shown: trimmed, with a separating space only before a word character (never before punctuation). */
function startsWord(part: string): boolean {
  return /^[\p{L}\p{N}\p{Extended_Pictographic}"\u201c\u2018(\[]/u.test(part) || /^'(?![sS](?:\s|$|[^A-Za-z]))/.test(part);
}

export function headlineParts(lead: string, mark: string, tail: string) {
  const shownLead = lead.trim();
  const shownMark = mark.trim();
  const shownTail = tail.trim();
  return {
    lead: shownLead,
    mark: shownMark,
    tail: shownTail,
    spaceBeforeMark: Boolean(shownLead && shownMark && startsWord(shownMark)),
    spaceBeforeTail: Boolean((shownMark || shownLead) && shownTail && startsWord(shownTail)),
  };
}

export function Headline({ lead, mark, tail, className, ...props }: HeadlineProps) {
  const parts = headlineParts(lead, mark, tail);
  return (
    <h1 className={cn("max-w-4xl text-5xl leading-snug font-semibold tracking-tighter text-balance text-foreground sm:text-7xl lg:text-8xl", className)} {...props}>
      {parts.lead}
      {parts.spaceBeforeMark ? " " : null}
      {parts.mark ? <mark className="rounded-md bg-primary px-2 text-primary-foreground box-decoration-clone">{parts.mark}</mark> : null}
      {parts.spaceBeforeTail ? " " : null}
      {parts.tail}
    </h1>
  );
}
