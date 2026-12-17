import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fascinated by suggestions", () => {
  test("fascinated by reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fascinated by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fascinated by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fascinated by without a category opens nothing", () => {
    expect(participationCommand("fascinated by my photos")).toBeUndefined();
    expect(participationCommand("fascinated by sam")).toBeUndefined();
  });
});
