import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand freeze", () => {
  test("freeze pauses matching like pause", () => {
    expect(participationCommand("pause my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("freeze my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("freeze my introductions")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
  });

  test("freezing something else or a dated freeze is not the bare pause", () => {
    expect(participationCommand("freeze my phone")).toBeUndefined();
    expect(participationCommand("freeze my matches tomorrow")).toBeUndefined();
  });
});
