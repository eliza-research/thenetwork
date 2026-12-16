import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand widen suggestions", () => {
  test("widen reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("widen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("widen work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("widen without a category opens nothing", () => {
    expect(participationCommand("widen my photos")).toBeUndefined();
    expect(participationCommand("widen sam")).toBeUndefined();
  });
});
