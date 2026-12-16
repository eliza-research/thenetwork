import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dial up suggestions", () => {
  test("dial up reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dial up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dial up work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("dial up without a category opens nothing", () => {
    expect(participationCommand("dial up my photos")).toBeUndefined();
    expect(participationCommand("dial up sam")).toBeUndefined();
  });
});
