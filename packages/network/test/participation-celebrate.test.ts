import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand celebrate suggestions", () => {
  test("celebrate reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("celebrate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("celebrate work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("celebrate without a category opens nothing", () => {
    expect(participationCommand("celebrate my photos")).toBeUndefined();
    expect(participationCommand("celebrate sam")).toBeUndefined();
  });
});
