import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bolster suggestions", () => {
  test("bolster reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bolster dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bolster work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bolster without a category opens nothing", () => {
    expect(participationCommand("bolster my photos")).toBeUndefined();
    expect(participationCommand("bolster sam")).toBeUndefined();
  });
});
