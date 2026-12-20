import { describe, expect, test } from "vitest";
import { createSecretKey, randomBytes } from "node:crypto";
import { BoundedHomeHelpVenue } from "../src/bounded-home-help-venue.ts";

const planId = "123e4567-e89b-42d3-a456-426614174000";
const expiresAt = Date.UTC(2027, 0, 1);
const plan = {
  app: "ntwrk", id: planId, revision: 1, phase: "Approved", approval: {},
  requesterId: "member-a", helperIds: ["member-b"], draft: { expiresAt },
};

describe("BoundedHomeHelpVenue padded address", () => {
  test("padding does not count against the address limit; an over-long address still does", async () => {
    const stored: unknown[][] = [];
    const tx = (async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      stored.push(values);
      return [{ plan_id: planId }];
    }) as never;
    const venue = new BoundedHomeHelpVenue(
      async () => plan as never,
      createSecretKey(randomBytes(32)),
      () => expiresAt - 1000,
    );
    const actor = { app: "ntwrk", memberId: "member-a" } as never;
    const address = `1 ${"x".repeat(288)}`;
    await expect(venue.submit(tx, actor, { id: planId, revision: 1, address: `  ${address}                    ` })).resolves.toBe(true);
    expect(stored).toHaveLength(1);
    await expect(venue.submit(tx, actor, { id: planId, revision: 1, address: "y".repeat(301) })).resolves.toBe(false);
    expect(stored).toHaveLength(1);
  });
});
