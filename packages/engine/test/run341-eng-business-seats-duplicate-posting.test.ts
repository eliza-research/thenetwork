import { describe, expect, test } from "vitest";
import { businessSeats, seatIdOf } from "../src/packs/business/seats.ts";
import { JOB_INTENT } from "../src/packs/business/schema.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";

describe("eng-business-seats-duplicate-posting", () => {
  test("eng-business-seats-duplicate-posting", () => {
    const input = emptyInput(1000); input.members.push(baseMember("owner"));
    const posting = { id: "post-1", memberId: "owner", category: "professional" as const, objective: "Hire", details: JOB_INTENT, status: "active" as const, createdAt: 1, horizonDays: 30 };
    input.intents.push(posting, { ...posting });
    const projected = businessSeats(input);
    expect(projected.members.filter(m => m.id === seatIdOf("post-1"))).toHaveLength(1);
    expect(projected.intents.filter(i => i.id === "post-1")).toHaveLength(1);
  });
});
