import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand value suggestions", () => {
  test("value reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("value dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("value work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("value without a category opens nothing", () => {
    expect(participationCommand("value my photos")).toBeUndefined();
    expect(participationCommand("value sam")).toBeUndefined();
  });
});
