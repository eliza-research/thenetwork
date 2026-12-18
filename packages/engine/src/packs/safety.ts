import type { Facet } from "@thenetwork/core";
import { personMinorSignalOpen } from "../../../core/src/generated/safetyCase.ts";

/** A review covers only the evidence staff had at that time. Callers supply
 * the current facets for one member, including any linked member IDs. */
export function safetyReviewCleared(facets: readonly Facet[], now: number): boolean {
  let signalAt: number | undefined, clearedAt: number | undefined;
  for (const facet of facets) {
    const at = facet.observedAt ?? facet.validFrom;
    for (const tag of facet.tags) {
      if (tag.startsWith("safety:") || (tag.startsWith("verify:") && tag.endsWith(":fail"))) {
        signalAt = Math.max(signalAt ?? -Infinity, at ?? now);
      } else if (tag === "review:cleared" && facet.provenance === "vouched" && at !== undefined && at <= now) {
        clearedAt = Math.max(clearedAt ?? -Infinity, at);
      }
    }
  }
  return clearedAt !== undefined && !personMinorSignalOpen(signalAt !== undefined, signalAt ?? 0, true, clearedAt);
}
