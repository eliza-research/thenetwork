import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand unpause wording", () => {
  test("unpause reads the same objects pause and resume read", () => {
    for (const text of ["unpause", "unpause me", "unpause matching", "unpause my matching", "unpause matches", "unpause my matches", "unpause introductions", "unpause my introductions"]) {
      expect(participationCommand(text), text).toEqual({ kind: "mode", pause: false });
    }
    expect(participationCommand("pause my matches")).toEqual({ kind: "mode", pause: true });
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
  });

  test("someone else's matches or another setting is not the command", () => {
    for (const text of ["unpause his matches", "unpause dating", "unpause my texts"]) {
      expect(participationCommand(text), text).toBeUndefined();
    }
  });
});
