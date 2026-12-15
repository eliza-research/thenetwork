import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand commend suggestions", () => {
  test("commend reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("commend dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("commend work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("commend without a category opens nothing", () => {
    expect(participationCommand("commend my photos")).toBeUndefined();
    expect(participationCommand("commend sam")).toBeUndefined();
  });
});
