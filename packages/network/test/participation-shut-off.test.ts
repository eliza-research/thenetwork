import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shut off suggestions", () => {
  test("shut off reads like turn off for two categories", () => {
    expect(participationCommand("turn off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shut off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shut off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shut off without a category opens nothing", () => {
    expect(participationCommand("shut off my photos")).toBeUndefined();
    expect(participationCommand("shut off sam")).toBeUndefined();
  });
});
