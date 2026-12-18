import { describe, expect, test } from "vitest";
import { phoneChangeLinkReply, phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkReply", () => {
  test("the texted link is the bare origin plus /phone", () => {
    expect(phoneChangeLinkReply("https://ntwrk.party")).toContain("open https://ntwrk.party/phone and");
    expect(phoneChangeLinkReply("https://ntwrk.party/")).toContain("open https://ntwrk.party/phone and");
    expect(phoneChangeLinkReply(" https://ntwrk.party/?ref=sms#top ")).toContain("open https://ntwrk.party/phone and");
    expect(phoneChangeLinkReply("https://ntwrk.party/app")).toContain("open https://ntwrk.party/phone and");
  });

  test("credentials in a configured origin are not texted", () => {
    const reply = phoneChangeLinkReply("https://user:pass@ntwrk.party");
    expect(reply).toContain("open https://ntwrk.party/phone and");
    expect(reply).not.toContain("pass");
  });

  test("request reading is unchanged", () => {
    expect(phoneChangeLinkRequest("change my number")).toBe(true);
    expect(phoneChangeLinkRequest("change my number please")).toBe(false);
  });
});
