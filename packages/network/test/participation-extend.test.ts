import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand extend suggestions", () => {
  test("extend reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("extend dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("extend work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("extend without a category opens nothing", () => {
    expect(participationCommand("extend my photos")).toBeUndefined();
    expect(participationCommand("extend sam")).toBeUndefined();
  });
});
