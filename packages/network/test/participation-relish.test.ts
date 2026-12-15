import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand relish suggestions", () => {
  test("relish reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("relish dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("relish work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("relish without a category opens nothing", () => {
    expect(participationCommand("relish my photos")).toBeUndefined();
    expect(participationCommand("relish sam")).toBeUndefined();
  });
});
