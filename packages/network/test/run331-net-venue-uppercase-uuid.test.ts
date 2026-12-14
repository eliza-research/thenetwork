import { describe, expect, test } from "vitest";
import { createSecretKey, randomBytes } from "node:crypto";
import { BoundedHomeHelpVenue } from "../src/bounded-home-help-venue.ts";

describe("net-venue-uppercase-uuid", () => {
  test("net-venue-uppercase-uuid", async () => {
    const id = "123e4567-e89b-12d3-a456-426614174000"; const plan = { app: "ntwrk", id, revision: 1, phase: "Approved", approval: true, requesterId: "m1", helperIds: [], draft: { expiresAt: 2000 } }; const venue = new BoundedHomeHelpVenue(async () => plan as never, createSecretKey(randomBytes(32)), () => 1000); const tx = async () => [{ plan_id: id }]; await expect(venue.submit(tx as never, { app: "ntwrk", memberId: "m1" } as never, { id: id.toUpperCase(), revision: 1, address: "1 Main St" })).resolves.toBe(true);
    const id2 = "123e4567-e89b-12d3-a456-426614174000"; const plan2 = { app: "ntwrk", id: id2, revision: 1, phase: "Approved", approval: true, requesterId: "m1", helperIds: [], draft: { expiresAt: 2000 } }; const venue2 = new BoundedHomeHelpVenue(async () => plan2 as never, createSecretKey(randomBytes(32)), () => 1000); const tx2 = async () => [{ plan_id: id2 }]; await expect(venue2.submit(tx2 as never, { app: "ntwrk", memberId: "m1" } as never, { id: id2, revision: 1, address: "1 Main St" })).resolves.toBe(true);
  });
});
