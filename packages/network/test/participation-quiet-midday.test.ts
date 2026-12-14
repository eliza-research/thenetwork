import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quiet hours midday", () => {
  test("midday reads as noon in a quiet-hours range", () => {
    expect(participationCommand("quiet hours from noon to 6 pm")).toEqual({ kind: "quiet", hours: [12, 18] });
    expect(participationCommand("quiet hours from midday to 6 pm")).toEqual({ kind: "quiet", hours: [12, 18] });
    expect(participationCommand("quiet hours 12 midday to 8 pm")).toEqual({ kind: "quiet", hours: [12, 20] });
  });

  test("midday alone or a lookalike word sets no hours", () => {
    expect(participationCommand("quiet hours from midday")).toEqual({ kind: "quiet", hours: undefined });
    expect(participationCommand("quiet hours from middayish to 6 pm")).toEqual({ kind: "quiet", hours: undefined });
  });
});
