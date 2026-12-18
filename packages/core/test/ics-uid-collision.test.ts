import { describe, expect, test } from "vitest";
import { buildMeetupIcs } from "../src/ics.ts";

const uidLine = (uid: string) => buildMeetupIcs({
  uid, dtstampMs: 1_700_000_000_000, startMs: 1_700_003_600_000, summary: "Coffee", location: "Cafe",
}).split("\r\n").find((line) => line.startsWith("UID:"));

describe("buildMeetupIcs uid collisions", () => {
  test("uids that differ only in stripped characters stay distinct", () => {
    expect(uidLine("plan:a@x.example")).not.toBe(uidLine("plana@x.example"));
    expect(uidLine("plan/a@x.example")).not.toBe(uidLine("plan a@x.example"));
    expect(uidLine("a!")).not.toBe(uidLine("b?"));
  });

  test("a plain uid keeps its exact line", () => {
    expect(uidLine("meetup-1@thenetwork.example")).toBe("UID:meetup-1@thenetwork.example");
    expect(uidLine("meetup-2@thenetwork.example")).toBe("UID:meetup-2@thenetwork.example");
  });
});
