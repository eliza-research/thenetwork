import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stop", () => {
  test("stop pauses matching like pause", () => {
    expect(participationCommand("pause my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("stop my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("stop my introductions")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
  });

  test("stopping something else or a dated stop is not the bare pause", () => {
    expect(participationCommand("stop my phone")).toBeUndefined();
    expect(participationCommand("stop my matches tomorrow")).toBeUndefined();
  });
});
