import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand maximize suggestions", () => {
  test("maximize reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("maximize dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("maximize work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("maximize without a category opens nothing", () => {
    expect(participationCommand("maximize my photos")).toBeUndefined();
    expect(participationCommand("maximize sam")).toBeUndefined();
  });
});
