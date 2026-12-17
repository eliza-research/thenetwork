import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fixated on suggestions", () => {
  test("fixated on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fixated on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fixated on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fixated on without a category opens nothing", () => {
    expect(participationCommand("fixated on my photos")).toBeUndefined();
    expect(participationCommand("fixated on sam")).toBeUndefined();
  });
});
