import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand get suggestions", () => {
  test("get reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("get without a category opens nothing", () => {
    expect(participationCommand("get my photos")).toBeUndefined();
    expect(participationCommand("get sam")).toBeUndefined();
  });
});
