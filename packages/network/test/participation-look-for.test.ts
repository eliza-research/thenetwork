import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand look for suggestions", () => {
  test("look for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("look for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("look for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("look for without a category opens nothing", () => {
    expect(participationCommand("look for my photos")).toBeUndefined();
    expect(participationCommand("look for sam")).toBeUndefined();
  });
});
