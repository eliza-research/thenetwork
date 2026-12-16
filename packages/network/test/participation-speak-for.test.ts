import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand speak for suggestions", () => {
  test("speak for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("speak for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("speak for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("speak for without a category opens nothing", () => {
    expect(participationCommand("speak for my photos")).toBeUndefined();
    expect(participationCommand("speak for sam")).toBeUndefined();
  });
});
