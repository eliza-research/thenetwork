import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { Mini } from "./mini.ts";

test("a decimal-hour ETA reaches the other confirmed meetup participant in minutes", async () => {
  const participants = ["a", "b"];
  const world = new Mini(participants.map((id, index) => ({
    id, name: index === 0 ? "Ari" : "Bren", age: 30, area: "Greenpoint", interests: ["climbing"],
    wants: [{ objective: "find a climbing partner", category: "hobby" }],
  })), { arrivalBriefs: true });
  world.verify(...participants);
  await world.onboard(...participants);
  const oppId = world.propose(participants);
  await world.answerProbes(participants);

  const meetup = () => world.net.exportState().meetups?.meetups.find(item => item.meetupId === oppId);
  const booking = world.net.exportState().opps.find(item => item.id === oppId);
  expect(booking).toMatchObject({ stage: "scheduled", bookedTold: expect.arrayContaining(participants) });
  expect(meetup()).toMatchObject({ confirmed: expect.arrayContaining(participants), closed: false });
  if (booking?.meetingAt === undefined) throw new Error("Expected a booked meeting");
  world.clock.set(booking.meetingAt - 10 * MINUTE);
  const mark = world.mark();
  await world.say("a", "ETA: .5 hours");

  expect(meetup()?.updates).toContainEqual(expect.objectContaining({ memberId: "a", state: "en_route", etaMinutes: 30 }));
  expect(world.to("b", mark).map(message => message.body)).toEqual(["Ari is on the way (about 30 min out)."]);
});
