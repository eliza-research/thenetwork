import type { Facet } from "@thenetwork/core";
import { personMinorSignalOpen } from "../../../core/src/generated/safetyCase.ts";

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

export function verificationPassed(tags: readonly string[], check: "age" | "liveness"): boolean {
  const prefix = `verify:${check}:`;
  const pass = prefix + "pass";
  const normalized = tags.map(tag => tag.trim().toLowerCase());
  return normalized.includes(pass) && !normalized.some(tag => tag.startsWith(prefix) && tag !== pass);
}
