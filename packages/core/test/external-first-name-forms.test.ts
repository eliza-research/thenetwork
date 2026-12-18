import { describe, expect, test } from "vitest";
import { buildPostEventExternalInviteMessage } from "../src/externalEvents.ts";

const gate = {
  eventCompleted: true,
  networkFeedbackPositive: true,
  safetyFlag: false,
  attendeeAge: 28,
  optedOut: false,
  banned: false,
  alreadyMember: false,
  invitesSent: 0,
  safeFollowupWindow: true,
};

function inviteText(attendeeFirstName: string, anchorFirstName: string): string {
  const res = buildPostEventExternalInviteMessage(gate, {
    attendeeFirstName,
    eventTitle: "Board Game Night",
    venueName: "Central Cafe",
    anchorFirstName,
    inviteUrl: "https://friends.help/join/demo-1234567890",
  });
  if (!res.ok) throw new Error(res.reason);
  return res.text;
}

describe("external attendee first name forms", () => {
  test("a last-first name greets the first name", () => {
    expect(inviteText("Smith, Jane", "Maya Chen")).toContain("Hey Jane,");
    expect(inviteText("Van Der Berg, Jane", "Maya Chen")).toContain("Hey Jane,");
  });

  test("a suffix after the comma keeps the given name first", () => {
    expect(inviteText("Jane Smith, MD", "Maya Chen")).toContain("Hey Jane,");
  });

  test("mx and quoted nickname forms read as the given name", () => {
    const text = inviteText('"Janie" Smith', "Mx. Maya Chen");
    expect(text).toContain("Hey Janie,");
    expect(text).toContain("Maya said you brought great energy");
    expect(inviteText("Dr.Jane Smith", "Maya Chen")).toContain("Hey Jane,");
  });
});
