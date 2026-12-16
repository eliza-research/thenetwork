import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sharpen suggestions", () => {
  test("sharpen reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sharpen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sharpen work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sharpen without a category opens nothing", () => {
    expect(participationCommand("sharpen my photos")).toBeUndefined();
    expect(participationCommand("sharpen sam")).toBeUndefined();
  });
});
