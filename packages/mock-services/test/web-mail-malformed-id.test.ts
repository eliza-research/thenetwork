import { describe, expect, it } from "vitest";
import type { ServiceContext } from "../src/http-helpers.ts";
import { handleUtilityWeb } from "../src/web/utility.ts";

function contextWithMail(): ServiceContext {
  const email = {
    id: "a b",
    provider: "resend",
    subject: "Hello",
    from: "sender@example.com",
    to: ["member@example.com"],
    status: "sent",
    text: "Body",
    createdAtMs: 0,
    opened: false,
  };
  return { state: { emailMessages: new Map([[email.id, email]]) } } as unknown as ServiceContext;
}

async function mailDetail(path: string) {
  const url = new URL(`http://localhost${path}`);
  return handleUtilityWeb(contextWithMail(), new Request(url), url);
}

describe("handleUtilityWeb mail detail", () => {
  it("answers 404, not a thrown URIError, for a malformed percent-encoded id", async () => {
    for (const path of ["/web/mail/%", "/web/mail/%zz", "/web/mail/%E0%A4%A"]) {
      const result = await mailDetail(path);
      expect(result?.response.status).toBe(404);
    }
  });

  it("still decodes a valid percent-encoded id", async () => {
    const result = await mailDetail("/web/mail/a%20b");
    expect(result?.response.status).toBe(200);
    await expect(result?.response.text()).resolves.toContain("Hello");
  });

  it("still answers 404 for an unknown id", async () => {
    const result = await mailDetail("/web/mail/nope");
    expect(result?.response.status).toBe(404);
  });
});
