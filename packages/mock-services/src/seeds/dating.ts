import type { SeedCity, SeedDatingMatch, SeedDatingProfile } from "./types.ts";

const HOUR_MS = 3_600_000;

export function buildSeedDatingProfiles(cities: readonly SeedCity[]): SeedDatingProfile[] {
  const allowed = new Set(cities);
  const all: SeedDatingProfile[] = [
    // NYC (10: Hinge 4, Bumble 2, Tinder 2, BFF 2)
    {
      id: "date_nyc_hinge_01", app: "hinge", city: "nyc", neighborhood: "West Village",
      firstName: "Claire", age: 29, gender: "woman",
      bio: "Architect who loves morning pour-overs, independent bookstores, and Sunday museum walks.",
      prompts: [
        { id: "p1", question: "My ideal Sunday", answer: "Iced matcha at McNally Jackson, a walk across the Brooklyn Bridge, and handmade pasta." },
        { id: "p2", question: "Green flags I look for", answer: "Kind to baristas, actually follows through on plans, and loves dogs." },
        { id: "p3", question: "Two truths and a lie", answer: "Ran the NYC marathon, speaks Italian, hates pizza." },
      ],
      interests: ["architecture", "coffee", "books", "running"], mutualLike: true,
    },
    {
      id: "date_nyc_hinge_02", app: "hinge", city: "nyc", neighborhood: "Williamsburg",
      firstName: "Ethan", age: 31, gender: "man",
      bio: "Product designer, amateur sourdough baker, and weekly Domino Park runner.",
      prompts: [
        { id: "p1", question: "A life goal of mine", answer: "Open a tiny neighborhood bookstore-cafe with great acoustics." },
        { id: "p2", question: "I geek out on", answer: "Mid-century chairs, film photography, and Thai street food." },
        { id: "p3", question: "Together we could", answer: "Bike along the Hudson Greenway and try every bakery in Greenpoint." },
      ],
      interests: ["design", "baking", "running", "photography"], mutualLike: true,
    },
    {
      id: "date_nyc_hinge_03", app: "hinge", city: "nyc", neighborhood: "East Village",
      firstName: "Naomi", age: 27, gender: "woman",
      bio: "Data scientist and jazz regular. Looking for real offline conversation over endless texting.",
      prompts: [
        { id: "p1", question: "First round is on me if", answer: "You beat me at rapid chess in Washington Square Park." },
        { id: "p2", question: "Simple pleasures", answer: "Rainy afternoon coffee shops and fresh cardamom buns." },
        { id: "p3", question: "Most spontaneous thing", answer: "Booked a solo train trip through Japan with one backpack." },
      ],
      interests: ["chess", "jazz", "coffee", "travel"], mutualLike: false,
    },
    {
      id: "date_nyc_hinge_04", app: "hinge", city: "nyc", neighborhood: "Park Slope",
      firstName: "Noah", age: 34, gender: "man",
      bio: "Pediatric physical therapist, avid hiker, and sober-curious foodie.",
      prompts: [
        { id: "p1", question: "Best travel story", answer: "Hiked the Dolomites for ten days without cell service." },
        { id: "p2", question: "We'll get along if", answer: "You enjoy daytime coffee walks and cooking dinner together." },
        { id: "p3", question: "Unusual skill", answer: "Can name almost any tree in Prospect Park." },
      ],
      interests: ["hiking", "cooking", "coffee", "outdoors"], mutualLike: true,
    },
    {
      id: "date_nyc_bumble_01", app: "bumble", city: "nyc", neighborhood: "Flatiron",
      firstName: "Maya", age: 28, gender: "woman",
      bio: "Opening Move: What's your favorite quiet cafe in Manhattan? Illustrator & climber.",
      prompts: [{ id: "bm1", question: "Opening Move", answer: "What's your favorite quiet cafe in Manhattan?" }],
      interests: ["bouldering", "illustration", "coffee"], mutualLike: true,
    },
    {
      id: "date_nyc_bumble_02", app: "bumble", city: "nyc", neighborhood: "SoHo",
      firstName: "Lucas", age: 32, gender: "man",
      bio: "Building developer tools by day, cooking ramen from scratch by night.",
      prompts: [{ id: "bm2", question: "Opening Move", answer: "Best dumpling spot below 14th St?" }],
      interests: ["cooking", "tech", "running"], mutualLike: true,
    },
    {
      id: "date_nyc_tinder_01", app: "tinder", city: "nyc", neighborhood: "Lower East Side",
      firstName: "Sienna", age: 26, gender: "woman",
      bio: "Vinyl collector, gallery hopper, always down for coffee or a comedy show.",
      prompts: [], interests: ["vinyl", "art", "comedy"], mutualLike: true,
    },
    {
      id: "date_nyc_tinder_02", app: "tinder", city: "nyc", neighborhood: "Chelsea",
      firstName: "Andre", age: 30, gender: "man",
      bio: "Photographer & High Line walker. Here for real dates, not pen pals.",
      prompts: [], interests: ["photography", "walking", "coffee"], mutualLike: true,
    },
    {
      id: "date_nyc_bff_01", app: "bumble-bff", city: "nyc", neighborhood: "Williamsburg",
      firstName: "Tessa", age: 27, gender: "woman",
      bio: "Just moved to Brooklyn! Organizing a weekly platonic Saturday run + bakery crew.",
      prompts: [{ id: "bff1", question: "Ideal weekend hang", answer: "5k along the waterfront followed by pastries and board games." }],
      interests: ["running", "board_games", "coffee"], mutualLike: true,
      isPlatonicGroup: true, groupName: "North Brooklyn Saturday Run & Bakery Crew",
    },
    {
      id: "date_nyc_bff_02", app: "bumble-bff", city: "nyc", neighborhood: "West Village",
      firstName: "Hana", age: 30, gender: "woman",
      bio: "Looking for platonic book-club and museum friends in lower Manhattan.",
      prompts: [{ id: "bff2", question: "Currently reading", answer: "Pachinko and essays on urban design." }],
      interests: ["books", "museums", "tea"], mutualLike: true,
      isPlatonicGroup: true, groupName: "Village Quiet Readers & Tea",
    },

    // SF (7: Hinge 2, Bumble 2, Tinder 1, BFF 2)
    {
      id: "date_sf_hinge_01", app: "hinge", city: "sf", neighborhood: "Hayes Valley",
      firstName: "Audrey", age: 30, gender: "woman",
      bio: "ML researcher who prefers trail runs in Marin and quiet tea houses over loud bars.",
      prompts: [
        { id: "sfp1", question: "My simple pleasures", answer: "Taiwanese oolong at Asha Tea House and foggy Golden Gate walks." },
        { id: "sfp2", question: "Looking for", answer: "Warm, curious partner who enjoys building things and cooking." },
        { id: "sfp3", question: "Best recent read", answer: "The Left Hand of Darkness." },
      ],
      interests: ["tea", "running", "books", "machine_learning"], mutualLike: true,
    },
    {
      id: "date_sf_hinge_02", app: "hinge", city: "sf", neighborhood: "Mission District",
      firstName: "Gabriel", age: 32, gender: "man",
      bio: "Bouldering at Dogpatch, cycling Hawk Hill, and making espresso at home.",
      prompts: [
        { id: "sfp4", question: "Typical Sunday", answer: "Morning ride across the bridge, Tartine pastries, afternoon climb." },
        { id: "sfp5", question: "I'm weirdly good at", answer: "Fixing vintage road bikes." },
        { id: "sfp6", question: "Green flag", answer: "Direct communication and love for the outdoors." },
      ],
      interests: ["bouldering", "cycling", "coffee"], mutualLike: true,
    },
    {
      id: "date_sf_bumble_01", app: "bumble", city: "sf", neighborhood: "Noe Valley",
      firstName: "Priya", age: 29, gender: "woman",
      bio: "Product lead & weekend ceramist. Let's grab coffee at Duboce Park.",
      prompts: [{ id: "sfb1", question: "Opening Move", answer: "Best park bench view in SF?" }],
      interests: ["ceramics", "coffee", "hiking"], mutualLike: true,
    },
    {
      id: "date_sf_bumble_02", app: "bumble", city: "sf", neighborhood: "North Beach",
      firstName: "Sam", age: 33, gender: "man",
      bio: "Writer & indie bookstore fan. Always up for North Beach espresso.",
      prompts: [{ id: "sfb2", question: "Opening Move", answer: "Favorite City Lights book recommendation?" }],
      interests: ["books", "writing", "coffee"], mutualLike: true,
    },
    {
      id: "date_sf_tinder_01", app: "tinder", city: "sf", neighborhood: "Marina",
      firstName: "Elena", age: 27, gender: "woman",
      bio: "Crissy Field runner and Sunday farmers market regular.",
      prompts: [], interests: ["running", "cooking", "outdoors"], mutualLike: true,
    },
    {
      id: "date_sf_bff_01", app: "bumble-bff", city: "sf", neighborhood: "Lower Haight",
      firstName: "Mei", age: 26, gender: "woman",
      bio: "Hosting platonic board game nights at Gamescape on Divisadero!",
      prompts: [{ id: "sfbff1", question: "Favorite game", answer: "Wingspan, Codenames, and Terraforming Mars." }],
      interests: ["board_games", "tea", "illustration"], mutualLike: true,
      isPlatonicGroup: true, groupName: "Divisadero Board Games & Tea",
    },
    {
      id: "date_sf_bff_02", app: "bumble-bff", city: "sf", neighborhood: "Inner Sunset",
      firstName: "Jordan", age: 28, gender: "nonbinary",
      bio: "Looking for Golden Gate Park weekend sketch-walk buddies (strictly platonic).",
      prompts: [{ id: "sfbff2", question: "Bring along", answer: "A sketchbook and good walking shoes." }],
      interests: ["sketching", "walking", "coffee"], mutualLike: true,
      isPlatonicGroup: true, groupName: "Golden Gate Sketch Walkers",
    },

    // LA (7: Hinge 2, Bumble 2, Tinder 2, BFF 1)
    {
      id: "date_la_hinge_01", app: "hinge", city: "la", neighborhood: "Silver Lake",
      firstName: "Camila", age: 28, gender: "woman",
      bio: "Documentary editor, Griffith Park hiker, and matcha enthusiast.",
      prompts: [
        { id: "lap1", question: "Ideal first date", answer: "Morning coffee walk around the Silver Lake Reservoir." },
        { id: "lap2", question: "I love", answer: "Independent cinema, ceramics, and sunny patio breakfasts." },
        { id: "lap3", question: "Non-negotiable", answer: "Shows up on time and brings good conversation." },
      ],
      interests: ["film", "hiking", "coffee", "ceramics"], mutualLike: true,
    },
    {
      id: "date_la_hinge_02", app: "hinge", city: "la", neighborhood: "Culver City",
      firstName: "Marcus", age: 31, gender: "man",
      bio: "Systems engineer who plays tennis twice a week and cooks Oaxacan food.",
      prompts: [
        { id: "lap4", question: "Weekend ritual", answer: "Farmers market tacos and a match at Mar Vista courts." },
        { id: "lap5", question: "Best recommendation", answer: "Sunset walk at Baldwin Hills Overlook." },
        { id: "lap6", question: "Looking for", answer: "Someone warm, active, and grounded." },
      ],
      interests: ["tennis", "cooking", "outdoors"], mutualLike: true,
    },
    {
      id: "date_la_bumble_01", app: "bumble", city: "la", neighborhood: "Venice",
      firstName: "Zara", age: 29, gender: "woman",
      bio: "Designer & dawn patrol surfer. Sober lifestyle, big fan of morning hangs.",
      prompts: [{ id: "lab1", question: "Opening Move", answer: "Sunrise hike or sunrise coffee?" }],
      interests: ["surfing", "design", "coffee"], mutualLike: true,
    },
    {
      id: "date_la_bumble_02", app: "bumble", city: "la", neighborhood: "Los Feliz",
      firstName: "Leo", age: 33, gender: "man",
      bio: "Composer & vinyl collector. Always down for Griffith Park trails.",
      prompts: [{ id: "lab2", question: "Opening Move", answer: "Album you could listen to front to back?" }],
      interests: ["music", "hiking", "vinyl"], mutualLike: true,
    },
    {
      id: "date_la_tinder_01", app: "tinder", city: "la", neighborhood: "West Hollywood",
      firstName: "Elena", age: 27, gender: "woman",
      bio: "Creative producer, museum fan, and pickleball beginner.",
      prompts: [], interests: ["museums", "pickleball", "coffee"], mutualLike: true,
    },
    {
      id: "date_la_tinder_02", app: "tinder", city: "la", neighborhood: "Arts District",
      firstName: "Mateo", age: 30, gender: "man",
      bio: "Roasting coffee and shooting 35mm around DTLA.",
      prompts: [], interests: ["coffee", "photography", "art"], mutualLike: true,
    },
    {
      id: "date_la_bff_01", app: "bumble-bff", city: "la", neighborhood: "Highland Park",
      firstName: "Talia", age: 26, gender: "woman",
      bio: "Building a small platonic ceramics + Sunday brunch friend group on the Eastside!",
      prompts: [{ id: "labff1", question: "Group vibe", answer: "Warm, creative, zero-flakiness 5-person hangs." }],
      interests: ["ceramics", "coffee", "hiking"], mutualLike: true,
      isPlatonicGroup: true, groupName: "Eastside Clay & Coffee Friends",
    },
    {
      id: "date_chi_hinge_01", app: "hinge", city: "chicago", neighborhood: "West Loop",
      firstName: "Hannah", age: 29, gender: "woman",
      bio: "Product designer who loves Lakefront Trail runs, neighborhood bookstores, and pour-over coffee.",
      prompts: [{ id: "chip1", question: "My ideal Sunday", answer: "Morning lakefront run, coffee in Logan Square, and cooking dinner." }],
      interests: ["design", "running", "books", "coffee"], mutualLike: true,
    },
    {
      id: "date_chi_bumble_01", app: "bumble", city: "chicago", neighborhood: "Logan Square",
      firstName: "David", age: 31, gender: "man",
      bio: "Systems engineer and vinyl listener. Looking for intentional dates.",
      prompts: [{ id: "chibm1", question: "Opening Move", answer: "Best cozy cafe in Chicago?" }],
      interests: ["music", "coffee", "tech"], mutualLike: true,
    },
    {
      id: "date_chi_bff_01", app: "bumble-bff", city: "chicago", neighborhood: "Wicker Park",
      firstName: "Priya", age: 27, gender: "woman",
      bio: "Hosting a weekly platonic board-game and espresso group in Wicker Park.",
      prompts: [{ id: "chibff1", question: "Weekend hang", answer: "Board games and pastry crawl." }],
      interests: ["board_games", "coffee"], mutualLike: true,
      isPlatonicGroup: true, groupName: "Wicker Park Games & Coffee",
    },
    {
      id: "date_mia_hinge_01", app: "hinge", city: "miami", neighborhood: "Wynwood",
      firstName: "Camila", age: 28, gender: "woman",
      bio: "Architect and sunrise paddleboarder who prefers courtyard espresso over loud clubs.",
      prompts: [{ id: "miap1", question: "Simple pleasures", answer: "Morning cortadito in Wynwood and bayside walks." }],
      interests: ["architecture", "coffee", "outdoors"], mutualLike: true,
    },
    {
      id: "date_mia_bumble_01", app: "bumble", city: "miami", neighborhood: "Brickell",
      firstName: "Mateo", age: 30, gender: "man",
      bio: "Fintech builder, runner, and salsa beginner looking for real connection.",
      prompts: [{ id: "miabm1", question: "Opening Move", answer: "Favorite quiet spot in Coconut Grove?" }],
      interests: ["running", "coffee", "cooking"], mutualLike: true,
    },
    {
      id: "date_mia_bff_01", app: "bumble-bff", city: "miami", neighborhood: "Coconut Grove",
      firstName: "Sofia", age: 26, gender: "woman",
      bio: "Starting a Sunday book club and bayfront walking crew.",
      prompts: [{ id: "miabff1", question: "Weekend hang", answer: "Books, iced matcha, and waterfront walks." }],
      interests: ["books", "walking", "coffee"], mutualLike: true,
      isPlatonicGroup: true, groupName: "Grove Readers & Walkers",
    },
  ];
  return all.filter((p) => allowed.has(p.city));
}

export function buildSeedDatingMatches(startMs: number, cities: readonly SeedCity[]): SeedDatingMatch[] {
  const allowed = new Set(cities);
  const all: Array<{ city: SeedCity; match: SeedDatingMatch }> = [
    {
      city: "nyc",
      match: {
        id: "match_nyc_hinge_01",
        app: "hinge",
        profileId: "date_nyc_hinge_01",
        matchedAtMs: startMs - 4 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [
          { id: "dm_01", sender: "prospect", text: "Hey! Thanks for the thoughtful note on my McNally Jackson prompt.", sentAtMs: startMs - 3 * HOUR_MS },
        ],
      },
    },
    {
      city: "nyc",
      match: {
        id: "match_nyc_bumble_exp18",
        app: "bumble",
        profileId: "date_nyc_bumble_01",
        matchedAtMs: startMs - 6 * HOUR_MS,
        expiresAtMs: startMs + 18 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [],
      },
    },
    {
      city: "nyc",
      match: {
        id: "match_nyc_bumble_exp25",
        app: "bumble",
        profileId: "date_nyc_bumble_02",
        matchedAtMs: startMs + HOUR_MS,
        expiresAtMs: startMs + 25 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [],
      },
    },
    {
      city: "nyc",
      match: {
        id: "match_nyc_tinder_01",
        app: "tinder",
        profileId: "date_nyc_tinder_01",
        matchedAtMs: startMs - 2 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [],
      },
    },
    {
      city: "sf",
      match: {
        id: "match_sf_hinge_01",
        app: "hinge",
        profileId: "date_sf_hinge_01",
        matchedAtMs: startMs - 5 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [
          { id: "dm_sf_01", sender: "prospect", text: "Asha Tea House is genuinely my favorite spot in FiDi!", sentAtMs: startMs - 4 * HOUR_MS },
        ],
      },
    },
    {
      city: "la",
      match: {
        id: "match_la_hinge_01",
        app: "hinge",
        profileId: "date_la_hinge_01",
        matchedAtMs: startMs - 3 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [],
      },
    },
    {
      city: "chicago",
      match: {
        id: "match_chi_hinge_01",
        app: "hinge",
        profileId: "date_chi_hinge_01",
        matchedAtMs: startMs - 3 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [],
      },
    },
    {
      city: "miami",
      match: {
        id: "match_mia_hinge_01",
        app: "hinge",
        profileId: "date_mia_hinge_01",
        matchedAtMs: startMs - 3 * HOUR_MS,
        unmatched: false,
        reported: false,
        messages: [],
      },
    },
  ];
  return all.filter((x) => allowed.has(x.city)).map((x) => x.match);
}
