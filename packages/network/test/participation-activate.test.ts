import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand activate", () => {
  test("activate turns a category on like enable and turn on", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("activate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("activate work suggestions")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("activating something else or a refusal is not a category command", () => {
    expect(participationCommand("activate my phone")).toBeUndefined();
    expect(participationCommand("don't activate dating suggestions")).toBeUndefined();
  });
});
