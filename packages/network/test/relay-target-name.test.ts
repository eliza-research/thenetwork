import { describe, expect, test } from "vitest";
import { RelayDesk, type RelayHost, type RelayMatch } from "../src/relay.ts";

const match = (id: string, to: string, at: number): RelayMatch => ({
  id, participants: ["me", to], acceptedBy: ["me", to], status: "mutual", negativeFeedback: false, at,
});

function desk(matches: RelayMatch[], names: Record<string, string>): RelayDesk {
  const host: RelayHost = {
    app: "test",
    now: () => 1_000,
    member: id => ({ id, firstName: names[id] ?? "", age: 30, optedOut: false, held: false, markedMinor: false }),
    matchesOf: () => matches,
    blocked: () => false,
    privateFacts: () => ({ forbidden: [], canaries: [] }),
    ratesPhotos: false,
    send: () => "sent",
    minorSignal: () => {},
    severeBlock: () => {},
    classifierFailed: () => {},
  };
  return new RelayDesk(host);
}

describe("RelayDesk.matchFor target name", () => {
  const matches = [match("new", "bo", 200), match("old", "maya", 100)];
  const names = { me: "Me", bo: "Bo", maya: "Maya" };

  test("naming the older match selects it", () => {
    const r = desk(matches, names).matchFor("me", undefined, "Maya");
    expect(r.choice).toBe("RelayToNamedMatch");
    expect(r.match?.id).toBe("old");
  });

  test("naming the newest match selects it without asking which", () => {
    const r = desk(matches, names).matchFor("me", undefined, "bo");
    expect(r.choice).toBe("RelayToNamedMatch");
    expect(r.match?.id).toBe("new");
  });

  test("two live matches with the same first name stay ambiguous", () => {
    const dup = [match("m1", "maya1", 200), match("m2", "maya2", 100)];
    const r = desk(dup, { me: "Me", maya1: "Maya", maya2: "Maya" }).matchFor("me", undefined, "Maya");
    expect(r.choice).toBe("RelayAmbiguousName");
    expect(r.match).toBeUndefined();
  });

  test("an unknown name and a mismatched selected match are refused", () => {
    expect(desk(matches, names).matchFor("me", undefined, "Zed").choice).toBe("RelayToNoMatch");
    expect(desk(matches, names).matchFor("me", "new", "Maya").choice).toBe("RelayToNoMatch");
    expect(desk(matches, names).matchFor("me", "old", "Maya").match?.id).toBe("old");
  });
});
