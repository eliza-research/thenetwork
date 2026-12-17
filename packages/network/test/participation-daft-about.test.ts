import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand daft about suggestions", () => {
  test("daft about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("daft about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("daft about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("daft about without a category opens nothing", () => {
    expect(participationCommand("daft about my photos")).toBeUndefined();
    expect(participationCommand("daft about sam")).toBeUndefined();
  });
});
