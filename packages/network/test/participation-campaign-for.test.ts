import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand campaign for suggestions", () => {
  test("campaign for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("campaign for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("campaign for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("campaign for without a category opens nothing", () => {
    expect(participationCommand("campaign for my photos")).toBeUndefined();
    expect(participationCommand("campaign for sam")).toBeUndefined();
  });
});
