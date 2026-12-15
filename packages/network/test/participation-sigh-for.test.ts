import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sigh for suggestions", () => {
  test("sigh for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sigh for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sigh for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sigh for without a category opens nothing", () => {
    expect(participationCommand("sigh for my photos")).toBeUndefined();
    expect(participationCommand("sigh for sam")).toBeUndefined();
  });
});
