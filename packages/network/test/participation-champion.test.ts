import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand champion suggestions", () => {
  test("champion reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("champion dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("champion work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("champion without a category opens nothing", () => {
    expect(participationCommand("champion my photos")).toBeUndefined();
    expect(participationCommand("champion sam")).toBeUndefined();
  });
});
