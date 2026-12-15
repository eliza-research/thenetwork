import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cherish suggestions", () => {
  test("cherish reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cherish dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cherish work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("cherish without a category opens nothing", () => {
    expect(participationCommand("cherish my photos")).toBeUndefined();
    expect(participationCommand("cherish sam")).toBeUndefined();
  });
});
