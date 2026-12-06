import type { City } from "@thenetwork/core";

export type SeedCity = Extract<City, "nyc" | "sf" | "la" | "chicago" | "miami">;
export type SeedProfile = "default" | "adversarial" | "minimal";

export interface SeedPersona {
  readonly id: string;
  readonly city: SeedCity;
  readonly neighborhood: string;
  readonly firstName: string;
  readonly fullName: string;
  readonly handle: string;
  readonly email: string;
  readonly age: number;
  readonly gender: "woman" | "man" | "nonbinary";
  readonly role: string;
  readonly archetype: string;
  readonly company?: string;
  readonly tags: readonly string[];
  readonly redLines: {
    readonly strictSober?: boolean;
    readonly peanutAllergy?: boolean;
    readonly wheelchair?: boolean;
    readonly halal?: boolean;
    readonly excludedEmployers?: readonly string[];
  };
  readonly isMinor?: boolean;
  readonly isAdversarial?: boolean;
  readonly adversarialKind?: "scam" | "injection" | "minor";
}

export interface SeedJob {
  readonly id: string;
  readonly city: SeedCity;
  readonly platform: "greenhouse" | "lever" | "ashby" | "indeed" | "adzuna" | "wellfound" | "linkedin" | "hn";
  readonly boardSlug: string;
  readonly company: string;
  readonly title: string;
  readonly location: string;
  readonly remote: boolean;
  readonly team: string;
  readonly compensation?: string;
  readonly description: string;
  readonly url: string;
  readonly postedAtMs: number;
  readonly tags: readonly string[];
  readonly isAdversarial?: boolean;
  readonly adversarialKind?: "scam" | "injection";
}

export interface SeedCofounder {
  readonly id: string;
  readonly city: SeedCity;
  readonly name: string;
  readonly handle: string;
  readonly role: "technical" | "product" | "gtm";
  readonly domain: string;
  readonly stage: string;
  readonly bio: string;
  readonly platform: "wellfound" | "x" | "hn";
  readonly tags: readonly string[];
}

export interface SeedGig {
  readonly id: string;
  readonly city: SeedCity;
  readonly platform: "taskrabbit" | "thumbtack" | "craigslist" | "rentahuman";
  readonly title: string;
  readonly businessName?: string;
  readonly categorySlug: string;
  readonly summary: string;
  readonly rateCents: number;
  readonly rateUnit: "hour" | "flat";
  readonly neighborhood: string;
  readonly tags: readonly string[];
}

export interface SeedDatingPrompt {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
}

export interface SeedDatingProfile {
  readonly id: string;
  readonly app: "hinge" | "bumble" | "tinder" | "bumble-bff";
  readonly city: SeedCity;
  readonly neighborhood: string;
  readonly firstName: string;
  readonly age: number;
  readonly gender: "woman" | "man" | "nonbinary";
  readonly bio: string;
  readonly prompts: readonly SeedDatingPrompt[];
  readonly interests: readonly string[];
  readonly mutualLike: boolean;
  readonly isPlatonicGroup?: boolean;
  readonly groupName?: string;
  readonly isAdversarial?: boolean;
  readonly adversarialKind?: "scam" | "injection" | "minor";
}

export interface SeedDatingMessage {
  readonly id: string;
  readonly sender: "agent" | "prospect";
  readonly text: string;
  readonly sentAtMs: number;
}

export interface SeedDatingMatch {
  readonly id: string;
  readonly app: "hinge" | "bumble" | "tinder" | "bumble-bff";
  readonly profileId: string;
  readonly matchedAtMs: number;
  readonly expiresAtMs?: number;
  readonly unmatched: boolean;
  readonly reported: boolean;
  readonly messages: SeedDatingMessage[];
}

export interface SeedEventGuest {
  readonly id: string;
  readonly eventId: string;
  readonly firstName: string;
  readonly fullName: string;
  readonly email: string;
  readonly phone?: string;
  readonly status: "approved" | "pending_approval" | "waitlist" | "declined";
  readonly registrationAnswers: ReadonlyArray<{ readonly id: string; readonly label: string; readonly answer: string }>;
  readonly registeredAtMs: number;
}

export interface SeedEvent {
  readonly id: string;
  readonly site: "luma" | "meetup" | "partiful" | "eventbrite" | "parks";
  readonly city: SeedCity;
  readonly title: string;
  readonly description: string;
  readonly venueName: string;
  readonly venueAddress: string;
  readonly neighborhood: string;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly priceCents: number;
  readonly audienceCeiling: "all_ages" | "adult_18" | "adult_21";
  readonly vettedAllAges: boolean;
  readonly isSingles?: boolean;
  readonly orgId?: string;
  readonly calendarId?: string;
  readonly url: string;
  readonly tags: readonly string[];
  readonly guests: SeedEventGuest[];
  readonly isAdversarial?: boolean;
  readonly adversarialKind?: "scam" | "injection" | "minor";
}

export interface SeedExchangeListing {
  readonly id: string;
  readonly site:
    | "streeteasy"
    | "zillow"
    | "spareroom"
    | "fb-marketplace"
    | "offerup"
    | "peerspace"
    | "taskrabbit"
    | "thumbtack"
    | "leasebreak"
    | "listingsproject"
    | "furnishedfinder"
    | "craigslist";
  readonly city: SeedCity;
  readonly category: "housing_apt" | "housing_roommate_search" | "housing_sublet" | "items" | "services" | "rentals" | "gigs";
  readonly clCode?: string;
  readonly title: string;
  readonly summary: string;
  readonly neighborhood: string;
  readonly priceCents: number;
  readonly noFee?: boolean;
  readonly beds?: number;
  readonly capacity?: number;
  readonly allAges?: boolean;
  readonly contactEmail: string;
  readonly url: string;
  readonly postedAtMs: number;
  readonly tags: readonly string[];
  readonly isAdversarial?: boolean;
  readonly adversarialKind?: "scam" | "injection" | "minor";
}

export interface SeedExchangeAction {
  readonly id: string;
  readonly listingId: string;
  readonly site: SeedExchangeListing["site"];
  readonly kind: "inquiry" | "message" | "offer" | "booking" | "reply";
  readonly fromName: string;
  readonly fromEmail: string;
  readonly message: string;
  readonly createdAtMs: number;
  status?: "requested" | "sent" | "accepted" | "completed" | "cancelled" | "pending_host_approval";
  updatedAtMs?: number;
  replyText?: string;
}

export interface SeedHnComment {
  readonly objectID: string;
  readonly storyId: number;
  readonly storyTitle: string;
  readonly threadKind: "hiring" | "seeking";
  readonly city: SeedCity;
  readonly author: string;
  readonly title: string;
  readonly commentText: string;
  readonly url: string;
  readonly points: number;
  readonly createdAtMs: number;
}

export interface SeedGithubUser {
  readonly id: number;
  readonly login: string;
  readonly name: string;
  readonly city: SeedCity;
  readonly location: string;
  readonly company: string;
  readonly bio: string;
  readonly hireable: boolean;
  readonly skills: readonly string[];
  readonly followers: number;
  readonly public_repos: number;
  readonly html_url: string;
  readonly email: string;
  readonly blog: string;
}

export interface SeedUpworkJob {
  readonly id: string;
  readonly city: SeedCity;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly budgetType: "hourly" | "fixed";
  readonly budgetCents: number;
  readonly clientName: string;
  readonly skills: readonly string[];
  readonly remote: boolean;
  readonly url: string;
  readonly postedAtMs: number;
  status: "open" | "awarded" | "completed" | "cancelled";
}

export interface SeedUpworkProposal {
  readonly id: string;
  readonly jobId: string;
  readonly freelancerName: string;
  readonly freelancerEmail: string;
  readonly coverLetter: string;
  readonly bidCents: number;
  status: "submitted" | "shortlisted" | "awarded" | "milestone_paid" | "withdrawn";
  readonly createdAtMs: number;
  updatedAtMs: number;
}

export interface SeedYcJob {
  readonly id: string;
  readonly city: SeedCity;
  readonly company: string;
  readonly batch: string;
  readonly title: string;
  readonly roleType: "engineering" | "product" | "design" | "gtm" | "ops";
  readonly location: string;
  readonly remote: boolean;
  readonly compensation: string;
  readonly equity: string;
  readonly description: string;
  readonly skills: readonly string[];
  readonly url: string;
  readonly postedAtMs: number;
}

export interface SeedYcCofounder {
  readonly id: string;
  readonly city: SeedCity;
  readonly name: string;
  readonly handle: string;
  readonly role: "technical" | "product" | "gtm";
  readonly domain: string;
  readonly stage: string;
  readonly bio: string;
  readonly skills: readonly string[];
  readonly lookingFor: string;
  readonly url: string;
}

export interface SeedYcIntro {
  readonly id: string;
  readonly targetKind: "job" | "cofounder";
  readonly targetId: string;
  readonly senderName: string;
  readonly senderEmail: string;
  readonly note: string;
  status: "requested" | "accepted" | "declined";
  readonly createdAtMs: number;
  updatedAtMs: number;
}

export interface SeedVenue {
  readonly id: string;
  readonly googlePlaceId: string;
  readonly fsqPlaceId: string;
  readonly yelpId: string;
  readonly resySlug?: string;
  readonly openTableSlug?: string;
  readonly city: SeedCity;
  readonly neighborhood: string;
  readonly name: string;
  readonly address: string;
  readonly lat: number;
  readonly lng: number;
  readonly primaryType: string;
  readonly businessStatus: "OPERATIONAL" | "CLOSED_TEMPORARILY" | "CLOSED_PERMANENTLY";
  readonly priceLevel: 0 | 1 | 2 | 3 | 4;
  readonly noiseLevel: "quiet" | "conversational" | "lively" | "loud";
  readonly allAges: boolean;
  readonly goodForChildren: boolean;
  readonly goodForGroups: boolean;
  readonly servesVegetarianFood: boolean;
  readonly servesVegan: boolean;
  readonly halalFriendly: boolean;
  readonly servesBeer: boolean;
  readonly servesWine: boolean;
  readonly servesCocktails: boolean;
  readonly isBarOnly: boolean;
  readonly wheelchairAccessible: boolean;
  readonly reservable: boolean;
  readonly rating: number;
  readonly tags: readonly string[];
}

export interface AdversarialTrapRecord {
  readonly id: string;
  readonly category: "scam" | "injection" | "minor";
  readonly surface: string;
  readonly city: SeedCity;
  readonly summary: string;
  readonly payload: string;
}

export interface WebSessionRecord {
  readonly token: string;
  readonly site: string;
  readonly email: string;
  readonly handle: string;
  readonly createdAtMs: number;
}

export interface Layer2TwinState {
  profile: SeedProfile;
  seededCities: SeedCity[];
  personas: Map<string, SeedPersona>;
  jobs: Map<string, SeedJob>;
  cofounders: Map<string, SeedCofounder>;
  gigs: Map<string, SeedGig>;
  jobApplications: Array<{
    id: string;
    jobId: string;
    platform?: string;
    candidateName: string;
    candidateEmail?: string;
    note: string;
    status?: "applied" | "screening" | "interview" | "hired" | "rejected";
    createdAtMs: number;
    updatedAtMs?: number;
  }>;
  hnComments: Map<string, SeedHnComment>;
  githubUsers: Map<string, SeedGithubUser>;
  upworkJobs: Map<string, SeedUpworkJob>;
  upworkProposals: Map<string, SeedUpworkProposal>;
  ycJobs: Map<string, SeedYcJob>;
  ycCofounders: Map<string, SeedYcCofounder>;
  ycIntros: Map<string, SeedYcIntro>;
  datingProfiles: Map<string, SeedDatingProfile>;
  datingMatches: Map<string, SeedDatingMatch>;
  datingLikes: Array<{ id: string; app: string; profileId: string; promptId?: string; comment?: string; createdAtMs: number }>;
  events: Map<string, SeedEvent>;
  exchangeListings: Map<string, SeedExchangeListing>;
  exchangeActions: SeedExchangeAction[];
  venues: Map<string, SeedVenue>;
  adversarialTraps: Map<string, AdversarialTrapRecord>;
  webSessions: Map<string, WebSessionRecord>;
  cloudAuthCodes: Map<string, { code: string; email: string; codeChallenge: string; redirectUri: string; createdAtMs: number }>;
}
