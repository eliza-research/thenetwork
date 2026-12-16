import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand admit suggestions", () => {
  test("admit reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("admit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("admit work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("admit without a category opens nothing", () => {
    expect(participationCommand("admit my photos")).toBeUndefined();
    expect(participationCommand("admit sam")).toBeUndefined();
  });
});
