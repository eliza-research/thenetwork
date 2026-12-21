import { LAUNCH_CITIES, seedVenuesForCity, type CityId, type VenueRecord } from "@thenetwork/core";
import { cofounderDeliveryIdPrefix } from "@thenetwork/core/rules/cofounderDispatch";
import { venueBookingLinkAllowed, venueBookingLinkMayDeliver } from "@thenetwork/core/rules/venueBookingLink";
import { VENUES } from "./geo.ts";

interface VenueBooking {
  stage: string;
  review?: { decision?: string; invalidated?: string };
  participants: readonly string[];
  meetingAt?: number;
  scheduleRevision?: number;
  venueId?: string;
  venue?: string;
  venueArea?: string;
  city?: CityId;
  publicEventRevision?: string;
  plan?: { eventId?: string };
  seat?: object;
}

export const venueBookingNoticePrefix = "venue-booking:";
const cofounderRevealPrefix = `${cofounderDeliveryIdPrefix}reveal:`;

const wholeCount = (value: number): number => Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;

export function venueBookingNoticeKey(opportunity: string, member: string, venue: string, revision = 0): string {
  const rev = wholeCount(revision);
  return venueBookingNoticePrefix + [opportunity, member, venue].map(encodeURIComponent).join(":")
    + (rev > 0 ? `:r${rev}` : "");
}

export const bookingNoticePrefix = "booking-notice:";

export function bookingNoticeKey(opportunity: string, member: string, revision: number, seq: number): string {
  return bookingNoticePrefix + [opportunity, member].map(encodeURIComponent).join(":") + `:r${wholeCount(revision)}:${wholeCount(seq)}`;
}

export function bookingNoticeRevision(id: string): number {
  const key = venueBookingNoticeBase(id) ?? (id.startsWith(cofounderRevealPrefix) ? id.slice(cofounderRevealPrefix.length) : id);
  if (key.startsWith(venueBookingNoticePrefix)) {
    const parts = key.slice(venueBookingNoticePrefix.length).split(":");
    const match = parts.length === 4 ? /^r(\d+)$/.exec(parts[3]!) : null;
    return match ? Number(match[1]) : 0;
  }
  if (key.startsWith(bookingNoticePrefix)) {
    const parts = key.slice(bookingNoticePrefix.length).split(":");
    const match = parts.length === 4 && /^\d+$/.test(parts[3]!) ? /^r(\d+)$/.exec(parts[2]!) : null;
    return match ? Number(match[1]) : 0;
  }
  return 0;
}

export function venueBookingNoticeBase(id: string): string | undefined {
  const key = id.startsWith(cofounderRevealPrefix) ? id.slice(cofounderRevealPrefix.length) : id;
  if (key.startsWith(venueBookingNoticePrefix)) return key;
}

function seedBookingUrl(
  matcher: (venue: VenueRecord) => boolean,
  city?: CityId,
): string | undefined {
  const cities: readonly CityId[] = city ? [city] : LAUNCH_CITIES;
  for (const c of cities) {
    const seed = seedVenuesForCity(c).find(matcher) as (VenueRecord & { bookingUrl?: string }) | undefined;
    if (seed?.bookingUrl) return seed.bookingUrl;
  }
  return undefined;
}

export function venueBookingLink(venueName: string, city?: CityId): string | undefined;
export function venueBookingLink(booking: VenueBooking, recipient: string, accepted: boolean, now: number, city?: CityId): string | undefined;
export function venueBookingLink(
  bookingOrVenueName: VenueBooking | string,
  recipientOrCity?: string | CityId,
  accepted?: boolean,
  now?: number,
  city?: CityId,
): string | undefined {
  if (typeof bookingOrVenueName === "string") {
    const norm = (value: string) => value.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").replace(/[.!]+$/, "");
    const query = norm(bookingOrVenueName);
    if (!query) return undefined;
    const matches = (venue: { name: string; id: string }) => norm(venue.name) === query || norm(venue.id) === query;
    const nyc = !recipientOrCity || recipientOrCity === "nyc" ? VENUES.find(matches) : undefined;
    if (nyc?.bookingUrl) return nyc.bookingUrl;
    return seedBookingUrl(matches, recipientOrCity);
  }
  const booking = bookingOrVenueName;
  if (booking.publicEventRevision || booking.plan?.eventId || booking.seat) return;
  const bookingCity = city ?? booking.city;
  const curated = !bookingCity || bookingCity === "nyc"
    ? VENUES.find(venue => venue.id === booking.venueId && venue.name === booking.venue && venue.neighborhood === booking.venueArea)
    : undefined;
  const link = curated?.bookingUrl ?? seedBookingUrl(
    venue => venue.id === booking.venueId && venue.name === booking.venue && venue.neighborhood === booking.venueArea,
    bookingCity,
  );
  const reviewed = booking.review?.decision === "approve" && !booking.review.invalidated;
  const currentNow = now ?? 0;
  const future = Number.isFinite(booking.meetingAt) && Number.isFinite(currentNow) && (booking.meetingAt as number) > currentNow;
  if (venueBookingLinkAllowed(reviewed, booking.stage === "scheduled", !!accepted && !!recipientOrCity && booking.participants.includes(recipientOrCity), !!link, future)) return link;
}

export function approvedVenueBookingLink(booking: VenueBooking, recipient: string, accepted: boolean, now: number, text: string, exactMessage: boolean, city?: CityId, noticeRevision = 0): string | undefined {
  const link = venueBookingLink(booking, recipient, accepted, now, city);
  const exactFinalLine = !!link && text.endsWith(`\n${link}`) && text.indexOf(link) === text.lastIndexOf(link);
  if (venueBookingLinkMayDeliver(!!link, (booking.scheduleRevision ?? 0) === noticeRevision, exactMessage, exactFinalLine)) return link;
}
