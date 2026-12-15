import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand re-enable suggestions", () => {
  test("re-enable reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("re-enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("re-enable work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("re-enable without a category opens nothing", () => {
    expect(participationCommand("re-enable my photos")).toBeUndefined();
    expect(participationCommand("re-enable sam")).toBeUndefined();
  });
});
