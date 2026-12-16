import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand gallop after suggestions", () => {
  test("gallop after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gallop after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gallop after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("gallop after without a category opens nothing", () => {
    expect(participationCommand("gallop after my photos")).toBeUndefined();
    expect(participationCommand("gallop after sam")).toBeUndefined();
  });
});
