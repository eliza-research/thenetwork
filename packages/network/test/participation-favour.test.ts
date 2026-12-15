import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand favour suggestions", () => {
  test("favour reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("favour dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("favour work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("favour without a category opens nothing", () => {
    expect(participationCommand("favour my photos")).toBeUndefined();
    expect(participationCommand("favour sam")).toBeUndefined();
  });
});
