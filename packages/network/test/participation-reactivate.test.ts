import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand reactivate suggestions", () => {
  test("reactivate reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reactivate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reactivate work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("reactivate without a category opens nothing", () => {
    expect(participationCommand("reactivate my photos")).toBeUndefined();
    expect(participationCommand("reactivate sam")).toBeUndefined();
  });
});
