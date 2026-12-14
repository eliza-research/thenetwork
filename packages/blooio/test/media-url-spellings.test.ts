import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";

const eventWith = (attachments: string[]) =>
  parseBlooioWebhook(
    JSON.stringify({ type: "message.received", id: "e1", data: { message_id: "m1", sender: "+1555", text: "hi", attachments } }),
    1000,
  );

describe("webhook media url spellings", () => {
  test("spellings of the same media url arrive once", () => {
    const event = eventWith([
      "https://media.blooio.com/a.jpg",
      "HTTPS://MEDIA.blooio.com./a.jpg",
      "https://media.blooio.com:443/a.jpg",
    ]);
    expect(event.kind).toBe("message");
    if (event.kind === "message") expect(event.mediaUrls).toEqual(["https://media.blooio.com/a.jpg"]);
  });

  test("different media and query variants stay separate", () => {
    const event = eventWith([
      "https://media.blooio.com/a.jpg?size=1",
      "https://media.blooio.com/a.jpg?size=2",
      "https://media.blooio.com/b.jpg",
    ]);
    expect(event.kind).toBe("message");
    if (event.kind === "message") {
      expect(event.mediaUrls).toEqual([
        "https://media.blooio.com/a.jpg?size=1",
        "https://media.blooio.com/a.jpg?size=2",
        "https://media.blooio.com/b.jpg",
      ]);
    }
  });
});
