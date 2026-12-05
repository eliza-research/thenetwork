// spec/meetupCoordination.md, "Pivot to backup on closed or full venue, but quarantine only on closure"
import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, HOUR, MINUTE } from "@thenetwork/core";
import { MeetupCoordinator, VenueManager, parseArrivalText, type MeetupCoordHost } from "../src/index.ts";
import { START } from "./mini.ts";

describe("venue shut report pivots the meetup", () => {
  test("a direct 'is shut' report reads as venue_closed and pivots with quarantine", () => {
    expect(parseArrivalText("The cafe is shut.")?.state).toBe("venue_closed");
    expect(parseArrivalText("It's shut, nobody is inside.")?.state).toBe("venue_closed");
    expect(parseArrivalText("They are shut.")?.state).toBe("venue_closed");
    expect(parseArrivalText("they shut down.")?.state).toBe("venue_closed");
    expect(parseArrivalText("it's not shut")).toBeUndefined();
    expect(parseArrivalText("if it's shut we can move")).toBeUndefined();
    expect(parseArrivalText("it was shut yesterday")).toBeUndefined();
    expect(parseArrivalText("they shut the kitchen early but the bar is open")).toBeUndefined();
    expect(parseArrivalText("they shut at 9pm")).toBeUndefined();
    expect(parseArrivalText("they're shut out of the game")).toBeUndefined();
    expect(parseArrivalText("they are shut out")).toBeUndefined();
    expect(parseArrivalText("it's shut up in here")).toBeUndefined();

    const startMs = START + 2 * HOUR;
    const sfVenues = ALL_SEED_VENUES.filter(v => v.city === "sf");
    const primary = sfVenues[0]!;
    const backup = sfVenues[1]!;
    const vm = new VenueManager();
    const sent: { to: string; body: string; kind: string }[] = [];
    const parties: Record<string, { firstName: string; age: number }> = {
      a: { firstName: "Ana", age: 29 },
      b: { firstName: "Ben", age: 31 },
    };
    const host: MeetupCoordHost = {
      venues: vm,
      ratesPhotos: false,
      party: (_id, memberId) => {
        const p = parties[memberId];
        return p ? { id: memberId, firstName: p.firstName, age: p.age, optedOut: false, confirmed: true } : undefined;
      },
      blocked: () => false,
      panicTriggered: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { sent.push({ to, body, kind: meta.kind }); },
    };
    const coord = new MeetupCoordinator(host);
    coord.registerMeetup({
      meetupId: "m-shut",
      app: "ntwrk",
      city: "sf",
      startMs,
      participants: ["a", "b"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
    });

    const res = coord.handleInbound("a", "The cafe is shut.", startMs - 10 * MINUTE);
    expect(res.handled).toBe(true);
    expect(res.state).toBe("venue_closed");
    expect(res.pivotedToVenueId).toBe(backup.id);
    expect(vm.getVenue(primary.id)?.closureReports).toBe(1);
    expect(sent.filter(s => s.kind === "backup_pivot")).toHaveLength(2);
    expect(sent[0]!.body).toContain(backup.name);
  });
});
