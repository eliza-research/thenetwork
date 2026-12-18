import { expect, test } from "vitest";
import { parseOptOut, SimClock } from "@thenetwork/core";
import { APPS } from "../../platform/src/apps.ts";
import { SimChannel } from "../src/channel.ts";

// The simulator's channel is the gateway for every sim run, so it must read a free-text
// opt-out the way the production gateway does (core parseOptOut / platform consent):
// "please stop texting me" and the scripted stop-wave reply
// "STOP please remove me from all outreach" (fullAppActors adversarial_stop_wave) both
// mean STOP on the shared line. Before the fix the channel only knew exact keywords, so
// these members were never opted out and later sends were still delivered.
const APP_DOMAINS = Object.values(APPS).map(app => app.domain);

test.each([
  { text: "please stop texting me", stops: true },
  { text: "STOP messaging me, leave me alone.", stops: true },
  { text: "Please don't message me again.", stops: true },
  { text: "STOP please remove me from all outreach", stops: true },
  { text: "stop texting me please", stops: true },
  { text: "don't text me anymore", stops: true },
  { text: "Stop slop", stops: false },
  { text: "leave slop", stops: false },
  { text: "Stop by the park later?", stops: false },
  { text: "How do I stop getting these?", stops: false },
  { text: "My friend said stop", stops: false },
  { text: "Sounds solid, interested — send the link!", stops: false },
])("free-text opt-out $text stops=$stops on the sim channel", ({ text, stops }) => {
  const phone = "+12125550111";
  const now = Date.UTC(2026, 10, 22, 17);
  const conversation = parseOptOut(text, { apps: APP_DOMAINS });
  expect(conversation.match !== "none" && conversation.scope === "all").toBe(stops);
  const channel = new SimChannel(new SimClock(now));
  channel.register(phone);
  expect(channel.receive(phone, text).keyword).toBe(stops ? "STOP" : undefined);
  expect(channel.isOptedOut(phone)).toBe(stops);
  expect(channel.messagesFor(phone).filter(message => message.system)).toHaveLength(stops ? 1 : 0);
  expect(channel.send(phone, "An update for you.").status).toBe(stops ? "suppressed_opted_out" : "delivered");
});
