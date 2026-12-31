import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participation quiet hours stated with between", () => {
  test("a between-and range reads as the same hours as the to form", () => {
    expect(participationCommand("Quiet hours between 10 pm and 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("Quiet hours between 22:00 and 08:00")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("Set my quiet hours between 9:30 pm and 7 am.")).toEqual({ kind: "quiet", hours: [21.5, 7] });
  });

  test("the forms that already worked read the same", () => {
    expect(participationCommand("Quiet hours 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
    expect(participationCommand("Quiet hours from 10 pm until 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
  });

  test("a between range with an unreadable end is still not a setting", () => {
    expect(participationCommand("Quiet hours between 10 pm and banana")).toEqual({ kind: "quiet", hours: undefined });
    expect(participationCommand("Quiet hours between 10 pm and 25:00")).toEqual({ kind: "quiet", hours: undefined });
  });
});
