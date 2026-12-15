import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand push for suggestions", () => {
  test("push for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("push for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("push for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("push for without a category opens nothing", () => {
    expect(participationCommand("push for my photos")).toBeUndefined();
    expect(participationCommand("push for sam")).toBeUndefined();
  });
});
