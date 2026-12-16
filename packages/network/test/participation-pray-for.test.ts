import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pray for suggestions", () => {
  test("pray for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pray for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pray for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("pray for without a category opens nothing", () => {
    expect(participationCommand("pray for my photos")).toBeUndefined();
    expect(participationCommand("pray for sam")).toBeUndefined();
  });
});
