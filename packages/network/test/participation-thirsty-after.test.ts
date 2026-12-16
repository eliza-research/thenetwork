import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand thirsty after suggestions", () => {
  test("thirsty after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirsty after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirsty after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("thirsty after without a category opens nothing", () => {
    expect(participationCommand("thirsty after my photos")).toBeUndefined();
    expect(participationCommand("thirsty after sam")).toBeUndefined();
  });
});
