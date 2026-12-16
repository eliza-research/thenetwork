import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand apply for suggestions", () => {
  test("apply for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("apply for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("apply for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("apply for without a category opens nothing", () => {
    expect(participationCommand("apply for my photos")).toBeUndefined();
    expect(participationCommand("apply for sam")).toBeUndefined();
  });
});
