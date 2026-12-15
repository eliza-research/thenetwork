import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand go for suggestions", () => {
  test("go for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("go for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("go for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("go for without a category opens nothing", () => {
    expect(participationCommand("go for my photos")).toBeUndefined();
    expect(participationCommand("go for sam")).toBeUndefined();
  });
});
