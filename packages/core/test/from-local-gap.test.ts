// spec/quietHours.md, "Story: Avoid unsolicited messages during quiet hours"
import { describe, expect, test } from "vitest";
import { fromLocal, localParts } from "../src/time.ts";

describe("fromLocal spring-forward gap", () => {
  test("returns the first instant after the gap in zones whose transition is not on a UTC quarter hour", () => {
    const lordHowe = fromLocal(2026, 10, 4, 2.25, "Australia/Lord_Howe");
    expect(localParts(lordHowe, "Australia/Lord_Howe")).toMatchObject({ hour: 2, minute: 30 });
    const chatham = fromLocal(2026, 9, 27, 3, "Pacific/Chatham");
    expect(localParts(chatham, "Pacific/Chatham")).toMatchObject({ hour: 3, minute: 45 });
    const newYork = fromLocal(2026, 3, 8, 2.5, "America/New_York");
    expect(localParts(newYork, "America/New_York")).toMatchObject({ hour: 3, minute: 0 });
  });
});
