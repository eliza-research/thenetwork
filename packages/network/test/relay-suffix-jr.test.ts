import { describe, expect, test } from "vitest";
import { RelayDesk } from "../src/relay.ts";

function desk(firstName: string) {
  const members: Record<string, unknown> = {
    me: { id: "me", firstName: "Me", age: 30, optedOut: false, held: false, markedMinor: false },
    them: { id: "them", firstName, age: 30, optedOut: false, held: false, markedMinor: false },
  };
  const host = {
    app: "test", now: () => 1,
    member: (id: string) => members[id],
    matchesOf: () => [{ id: "m1", participants: ["me", "them"], acceptedBy: ["me", "them"], status: "mutual", negativeFeedback: false, at: 1 }],
    blocked: () => false,
    privateFacts: () => ({ forbidden: [], canaries: [] }),
    ratesPhotos: false,
    send: () => "sent",
    minorSignal: () => {},
    severeBlock: () => {},
    classifierFailed: () => {},
  };
  return new RelayDesk(host as never);
}

describe("relay suffix target", () => {
  test("Sarah Jr. selects Sarah, another name does not", () => {
    expect(desk("Sarah").matchFor("me" as never, undefined, "Sarah Jr.").match?.id).toBe("m1");
    expect(desk("Sarah").matchFor("me" as never, undefined, "Sarah Sr").match?.id).toBe("m1");
    expect(desk("Sarah").matchFor("me" as never, undefined, "Sarah").match?.id).toBe("m1");
    expect(desk("Sarah").matchFor("me" as never, undefined, "Sally Jr.").match).toBeUndefined();
  });
});
