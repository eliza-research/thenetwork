import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("amped about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("amped about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("buzzing about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("buzzing about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("raving about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("raving about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("gushing about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gushing about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("drooling over dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("drooling over work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("amped about my photos")).toBeUndefined();
    expect(participationCommand("buzzing about my photos")).toBeUndefined();
    expect(participationCommand("raving about my photos")).toBeUndefined();
    expect(participationCommand("gushing about my photos")).toBeUndefined();
    expect(participationCommand("drooling over my photos")).toBeUndefined();
    expect(participationCommand("amped about sam")).toBeUndefined();
  });
});
