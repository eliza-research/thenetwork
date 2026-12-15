import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hope for suggestions", () => {
  test("hope for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hope for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hope for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hope for without a category opens nothing", () => {
    expect(participationCommand("hope for my photos")).toBeUndefined();
    expect(participationCommand("hope for sam")).toBeUndefined();
  });
});
