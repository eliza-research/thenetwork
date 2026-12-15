import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand call for suggestions", () => {
  test("call for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("call for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("call for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("call for without a category opens nothing", () => {
    expect(participationCommand("call for my photos")).toBeUndefined();
    expect(participationCommand("call for sam")).toBeUndefined();
  });
});
