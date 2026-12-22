import { describe, expect, test } from "vitest";
import { profileReadRequest } from "../service/profile-read.ts";

describe("profileReadRequest trailing app", () => {
  test("an app named after the profile resolves like an app named before it", () => {
    expect(profileReadRequest("show my profile on slop.date")).toMatchObject({
      decision: { intent: "NamedRead" },
      app: "love",
    });
    expect(profileReadRequest("show my saved profile on friends.help")).toMatchObject({
      decision: { intent: "NamedRead" },
      app: "friendship",
    });
    expect(profileReadRequest("what is on my profile on peon.biz")).toMatchObject({
      decision: { intent: "NamedRead" },
      app: "career",
    });
    expect(profileReadRequest("show the profile you saved on the network")).toMatchObject({
      decision: { intent: "NamedRead" },
      app: "ntwrk",
    });
  });

  test("the same app before and after the profile still resolves", () => {
    expect(profileReadRequest("show my friends profile on friends.help")).toMatchObject({
      decision: { intent: "NamedRead" },
      app: "friendship",
    });
  });

  test("conflicting apps ask which app, an unknown trailing phrase stays ordinary", () => {
    expect(profileReadRequest("show my friends profile on slop.date")?.decision.intent).toBe("UnclearRead");
    expect(profileReadRequest("show my profile on monday")).toBeUndefined();
  });

  test("another person's profile with a trailing app is still refused", () => {
    expect(profileReadRequest("show her profile on slop.date")?.decision.intent).toBe("OtherProfile");
    expect(profileReadRequest("show my friend's profile on friends.help")?.decision.intent).toBe("OtherProfile");
  });

  test("a trailing app does not turn a change request into a read", () => {
    expect(profileReadRequest("show my profile on slop.date and change my job")).toBeUndefined();
    expect(profileReadRequest("i want to change my profile on slop.date")).toBeUndefined();
  });
});
