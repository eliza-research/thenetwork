import { describe, expect, test } from "vitest";
import { meetupOfficialGates } from "../src/apps/meetup/gates.ts";

describe("sim-meetup-minor-gate-evidence", () => {
  test("sim-meetup-minor-gate-evidence", () => {
    const gates = meetupOfficialGates({ ...zeroAggregate, venueChecksTotal: 0, minorExternalContacts: 0 }, { quick: false });
    expect(gates.find(g => g.id === "meetup_minor_external_contact")!.pass).toBe(false);
  });
});
