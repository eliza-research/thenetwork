import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand continue", () => {
  test("continue resumes matching like resume", () => {
    expect(participationCommand("resume my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("continue my matches")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("continue my introductions")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("pause my matches")).toEqual({ kind: "mode", pause: true });
  });

  test("continuing something else or a dated continue is not the bare resume", () => {
    expect(participationCommand("continue my phone")).toBeUndefined();
    expect(participationCommand("continue my matches tomorrow")).toBeUndefined();
  });
});
