// "What you've built" (design 2.6, PRD 39.2.4). A short private story built from the member's own
// itemized entries. No number of NC, no points, no tier, no per-act price. Counts of things the
// member did ("helped 5 members") are fine; those are facts they already know. Clawed-back credits
// are left out. Misses (no-shows) are left out by default: the view acknowledges contribution.
import type { LedgerEntry } from "./types.ts";

export interface ViewOptions { includeMisses?: boolean }

const n = (k: number, one: string, many: string) => (k === 1 ? one : `${k} ${many}`);
const IRREGULAR_PLURALS: Record<string, string> = { "dwarf": "dwarves", "hoof": "hooves", "leaf": "leaves", "wolf": "wolves", "knife": "knives" };
const plural = (label: string, k: number) => {
  if (k === 1) return `${/^(?:hour|honest|honou?r|heir)/i.test(label) ? "an" : /^(?:eu|(?:university|unicorn|uniform|unique|unit|united|union|use|user|useful|usual|one|once)\b)/i.test(label) ? "a" : /^[aeiou]/i.test(label) ? "an" : "a"} ${label}`;
  const lower = label.toLowerCase();
  const irregular = Object.hasOwn(IRREGULAR_PLURALS, lower) ? IRREGULAR_PLURALS[lower]! : undefined;
  if (!irregular) return `${k} ${label.endsWith("s") || label.endsWith("S") ? label : `${label}s`}`;
  const cased = label === label.toUpperCase() ? irregular.toUpperCase() : /^[A-Z]/.test(label) ? `${irregular[0]!.toUpperCase()}${irregular.slice(1)}` : irregular;
  return `${k} ${cased}`;
};

export function whatYouBuilt(entries: readonly LedgerEntry[], opts: ViewOptions = {}): string {
  // Entry ids are unique and stable on replay: a duplicated entry is the same credit, not two.
  const seenIds = new Set<string>();
  const unique = entries.filter(e => !seenIds.has(e.id) && (seenIds.add(e.id), true));
  const reversed = new Set(unique.filter(e => e.provenance.reverses).map(e => e.provenance.reverses!));
  const kept = unique.filter(e => e.sign === 1 && !reversed.has(e.id));
  const parts: string[] = [];

  const vouches = kept.filter(e => e.category === "vouch").length;
  if (vouches) parts.push(`you've vouched for ${n(vouches, "someone who is now active", "people who are now active")}`);

  const helped = new Set(kept.filter(e => e.category === "help").flatMap(e => e.provenance.counterparts)).size;
  if (helped) parts.push(`you've helped ${n(helped, "a member", "members")}`);

  const needs = kept.filter(e => e.category === "needs_answered").length;
  if (needs) parts.push(`you answered ${n(needs, "one of the Network's asks", "of the Network's asks")}`);

  const byLabel = new Map<string, { label: string; k: number }>();
  for (const e of kept.filter(e => e.category === "organizing")) {
    const l = e.provenance.label?.trim() || "plan";
    const key = l.toLowerCase();
    const cur = byLabel.get(key);
    if (cur) cur.k += 1; else byLabel.set(key, { label: l, k: 1 });
  }
  const organized = [...byLabel.values()].map(({ label, k }) => plural(label, k));
  if (organized.length) parts.push(`you organized ${joinList(organized)}`);

  const attended = new Set(kept.filter(e => e.category === "attendance" && e.provenance.eventType === "plan_attended").map(e => e.provenance.planId)).size;
  if (attended) parts.push(`you showed up to ${n(attended, "a plan", "plans")}`);

  if (kept.some(e => e.category === "review")) parts.push("you helped review things for the Network");

  if (opts.includeMisses) {
    const missed = unique.filter(e => e.category === "no_show" && !e.provenance.forgiven).length;
    if (missed) parts.push(`${n(missed, "one plan was", "plans were")} missed after confirming`);
  }

  if (!parts.length) return "Nothing here yet. Showing up, helping someone, and vouching for people all count.";
  const s = parts.join("; ");
  return `${s[0]!.toUpperCase()}${s.slice(1)}.`;
}

function joinList(xs: string[]): string {
  if (xs.length <= 1) return xs.join("");
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}
