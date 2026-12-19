import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participation command quiet hours at 24:00", () => {
  test("24:00 reads as midnight at either end of the window", () => {
    expect(participationCommand("Quiet hours 22:00 to 24:00")).toEqual({ kind: "quiet", hours: [22, 0] });
    expect(participationCommand("Quiet hours 24:00 to 8:00")).toEqual({ kind: "quiet", hours: [0, 8] });
  });

  test("times past 24:00 and the forms that already worked read the same", () => {
    expect(participationCommand("Quiet hours 22:00 to 24:30")).toEqual({ kind: "quiet", hours: undefined });
    expect(participationCommand("Quiet hours 22:00 to 25:00")).toEqual({ kind: "quiet", hours: undefined });
    expect(participationCommand("Quiet hours 22:00 to 0:00")).toEqual({ kind: "quiet", hours: [22, 0] });
    expect(participationCommand("Quiet hours 10 pm to 8 am")).toEqual({ kind: "quiet", hours: [22, 8] });
  });
});
