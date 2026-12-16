import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand come for suggestions", () => {
  test("come for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("come for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("come for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("come for without a category opens nothing", () => {
    expect(participationCommand("come for my photos")).toBeUndefined();
    expect(participationCommand("come for sam")).toBeUndefined();
  });
});
