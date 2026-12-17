import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("frothing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("frothing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("tumbling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("tumbling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("whirling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("whirling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("eddying with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("eddying with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("billowing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("billowing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("frothing with my photos")).toBeUndefined();
    expect(participationCommand("tumbling with my photos")).toBeUndefined();
    expect(participationCommand("whirling with my photos")).toBeUndefined();
    expect(participationCommand("eddying with my photos")).toBeUndefined();
    expect(participationCommand("billowing with my photos")).toBeUndefined();
  });
});
