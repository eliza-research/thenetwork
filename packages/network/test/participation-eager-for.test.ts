import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand eager for suggestions", () => {
  test("eager for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("eager for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("eager for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("eager for without a category opens nothing", () => {
    expect(participationCommand("eager for my photos")).toBeUndefined();
    expect(participationCommand("eager for sam")).toBeUndefined();
  });
});
