import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand root for suggestions", () => {
  test("root for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("root for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("root for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("root for without a category opens nothing", () => {
    expect(participationCommand("root for my photos")).toBeUndefined();
    expect(participationCommand("root for sam")).toBeUndefined();
  });
});
