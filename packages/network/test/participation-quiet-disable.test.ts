import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand disable quiet hours", () => {
  test("disable and remove turn quiet hours off like turn off and clear", () => {
    expect(participationCommand("turn off my quiet hours")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("disable my quiet hours")).toEqual({ kind: "quiet", hours: [0, 0] });
    expect(participationCommand("please remove quiet hours")).toEqual({ kind: "quiet", hours: [0, 0] });
  });

  test("enabling quiet hours or a dated disable is not the off command", () => {
    expect(participationCommand("enable my quiet hours")).toBeUndefined();
    expect(participationCommand("disable my quiet hours tomorrow")).toBeUndefined();
  });
});
