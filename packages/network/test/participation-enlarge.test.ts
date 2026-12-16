import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enlarge suggestions", () => {
  test("enlarge reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enlarge dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enlarge work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enlarge without a category opens nothing", () => {
    expect(participationCommand("enlarge my photos")).toBeUndefined();
    expect(participationCommand("enlarge sam")).toBeUndefined();
  });
});
