import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand approve suggestions", () => {
  test("approve reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("approve dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("approve work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("approve without a category opens nothing", () => {
    expect(participationCommand("approve my photos")).toBeUndefined();
    expect(participationCommand("approve sam")).toBeUndefined();
  });
});
