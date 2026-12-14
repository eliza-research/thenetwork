import { describe, expect, it } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";

const uidOf = (uid: string) => {
  const startMs = 1_700_000_000_000;
  const ics = buildMeetupIcs({ uid, dtstampMs: startMs, startMs, summary: "Coffee", location: "Cafe" });
  return ics.split("\r\n").find((line) => line.startsWith("UID:"))!.slice(4);
};

describe("meetup ICS uid", () => {
  it("does not give two different uids the same UID after sanitizing", () => {
    expect(uidOf("abcd")).toBe("abcd");
    expect(uidOf("a/b/c/d")).not.toBe(uidOf("abcd"));
    expect(uidOf("a b c d")).not.toBe(uidOf("a/b/c/d"));
    expect(uidOf("ab")).not.toBe(uidOf("a/b"));
  });

  it("is stable for the same uid", () => {
    expect(uidOf("a/b/c/d")).toBe(uidOf("a/b/c/d"));
    expect(uidOf("meetup-1@thenetwork.invalid")).toBe("meetup-1@thenetwork.invalid");
  });
});
