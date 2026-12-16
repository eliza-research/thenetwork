import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crank up suggestions", () => {
  test("crank up reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crank up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crank up work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crank up without a category opens nothing", () => {
    expect(participationCommand("crank up my photos")).toBeUndefined();
    expect(participationCommand("crank up sam")).toBeUndefined();
  });
});
