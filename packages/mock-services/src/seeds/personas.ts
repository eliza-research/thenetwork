import type { SeedCity, SeedPersona } from "./types.ts";

interface PersonaSeedSpec {
  readonly city: SeedCity;
  readonly neighborhood: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly age: number;
  readonly gender: "woman" | "man" | "nonbinary";
  readonly role: string;
  readonly archetype: string;
  readonly company?: string;
  readonly tags: readonly string[];
  readonly redLines?: SeedPersona["redLines"];
}

const PERSONA_SPECS: readonly PersonaSeedSpec[] = [
  // NYC (20)
  { city: "nyc", neighborhood: "West Village", firstName: "Elena", lastName: "Vance", age: 31, gender: "woman", role: "VP Engineering", archetype: "hiring_manager", company: "Helios Systems", tags: ["skill:distributed_systems", "interest:running"], redLines: { excludedEmployers: ["Acme Corp"] } },
  { city: "nyc", neighborhood: "Williamsburg", firstName: "Marcus", lastName: "Chen", age: 29, gender: "man", role: "Staff Engineer", archetype: "job_seeker", company: "Acme Corp", tags: ["skill:typescript", "interest:bouldering"], redLines: { strictSober: true, excludedEmployers: ["Acme Corp"] } },
  { city: "nyc", neighborhood: "SoHo", firstName: "Clara", lastName: "Bell", age: 28, gender: "woman", role: "Creative Director", archetype: "founder", company: "Bell Studio", tags: ["art_type:design", "interest:coffee"] },
  { city: "nyc", neighborhood: "East Village", firstName: "Devon", lastName: "Patel", age: 33, gender: "man", role: "General Partner", archetype: "investor", company: "Harbor Ventures", tags: ["work:investor", "interest:tennis"] },
  { city: "nyc", neighborhood: "Flatiron", firstName: "Nadia", lastName: "Haddad", age: 27, gender: "woman", role: "ML Researcher", archetype: "researcher", company: "Lattice AI", tags: ["skill:machine_learning", "interest:books"], redLines: { halal: true, strictSober: true } },
  { city: "nyc", neighborhood: "Park Slope", firstName: "Owen", lastName: "Gallagher", age: 35, gender: "man", role: "Chef & Restaurateur", archetype: "hospitality_vip", company: "Hearth Brooklyn", tags: ["interest:cooking", "interest:wine"] },
  { city: "nyc", neighborhood: "Lower East Side", firstName: "Maya", lastName: "Sato", age: 26, gender: "woman", role: "Product Designer", archetype: "creative", company: "Northstar Studio", tags: ["art_type:illustration", "interest:ceramics"] },
  { city: "nyc", neighborhood: "Greenpoint", firstName: "Liam", lastName: "O'Connor", age: 30, gender: "man", role: "Run Club Captain", archetype: "community_host", tags: ["interest:running", "interest:coffee"] },
  { city: "nyc", neighborhood: "Upper West Side", firstName: "Hannah", lastName: "Rosen", age: 34, gender: "woman", role: "Editorial Director", archetype: "media_vip", tags: ["interest:books", "interest:film"], redLines: { peanutAllergy: true } },
  { city: "nyc", neighborhood: "Chelsea", firstName: "Mateo", lastName: "Rivas", age: 32, gender: "man", role: "Founder", archetype: "cofounder", company: "Arcadia Labs", tags: ["work:cofounder", "interest:cycling"] },
  { city: "nyc", neighborhood: "Carroll Gardens", firstName: "Priya", lastName: "Nair", age: 29, gender: "woman", role: "Staff Product Manager", archetype: "builder", company: "Ramp", tags: ["skill:product", "interest:board_games"], redLines: { wheelchair: true } },
  { city: "nyc", neighborhood: "Astoria", firstName: "Theo", lastName: "Karas", age: 28, gender: "man", role: "Photographer", archetype: "creator", tags: ["art_type:photography", "interest:walking"] },
  { city: "nyc", neighborhood: "Fort Greene", firstName: "Zoe", lastName: "Brooks", age: 31, gender: "woman", role: "Supper Club Host", archetype: "event_host", tags: ["interest:cooking", "interest:jazz"] },
  { city: "nyc", neighborhood: "Tribeca", firstName: "Julian", lastName: "Mercer", age: 38, gender: "man", role: "Angel Investor", archetype: "investor", tags: ["work:investor", "interest:chess"] },
  { city: "nyc", neighborhood: "Bushwick", firstName: "Sasha", lastName: "Vega", age: 25, gender: "nonbinary", role: "Sound Designer", archetype: "creative", tags: ["art_type:music", "interest:climbing"] },
  { city: "nyc", neighborhood: "Midtown West", firstName: "Rachel", lastName: "Kim", age: 30, gender: "woman", role: "Engineering Manager", archetype: "hiring_manager", company: "Modal", tags: ["skill:python", "interest:tea"] },
  { city: "nyc", neighborhood: "Cobble Hill", firstName: "Sam", lastName: "Alvarez", age: 36, gender: "man", role: "Architect", archetype: "seller", tags: ["art_type:architecture", "interest:furniture"] },
  { city: "nyc", neighborhood: "Nolita", firstName: "Camille", lastName: "Laurent", age: 27, gender: "woman", role: "Gallery Curator", archetype: "creative", tags: ["art_type:fine_art", "interest:coffee"] },
  { city: "nyc", neighborhood: "Upper East Side", firstName: "David", lastName: "Gold", age: 41, gender: "man", role: "Clinical Researcher", archetype: "researcher", tags: ["skill:biotech", "interest:running"] },
  { city: "nyc", neighborhood: "DUMBO", firstName: "Aisha", lastName: "Bello", age: 29, gender: "woman", role: "Founding Engineer", archetype: "cofounder", company: "Foundry AI", tags: ["skill:systems", "interest:pickleball"], redLines: { halal: true } },

  // SF (14)
  { city: "sf", neighborhood: "Hayes Valley", firstName: "Avery", lastName: "Lin", age: 30, gender: "woman", role: "Staff ML Engineer", archetype: "builder", company: "Anthropic", tags: ["skill:machine_learning", "interest:tea"] },
  { city: "sf", neighborhood: "Mission District", firstName: "Caleb", lastName: "Wright", age: 28, gender: "man", role: "Founding Engineer", archetype: "cofounder", company: "Cursor Twin", tags: ["skill:rust", "interest:bouldering"] },
  { city: "sf", neighborhood: "North Beach", firstName: "Sofia", lastName: "Conti", age: 32, gender: "woman", role: "Design Lead", archetype: "creative", company: "Figma", tags: ["art_type:design", "interest:espresso"] },
  { city: "sf", neighborhood: "SoMa", firstName: "Rohan", lastName: "Mehta", age: 34, gender: "man", role: "Seed Investor", archetype: "investor", company: "Bayline Capital", tags: ["work:investor", "interest:cycling"] },
  { city: "sf", neighborhood: "Noe Valley", firstName: "Grace", lastName: "Park", age: 31, gender: "woman", role: "VP Product", archetype: "hiring_manager", company: "Linear", tags: ["skill:product", "interest:hiking"], redLines: { peanutAllergy: true } },
  { city: "sf", neighborhood: "Lower Haight", firstName: "Eli", lastName: "Foster", age: 27, gender: "man", role: "Tabletop Club Host", archetype: "event_host", tags: ["interest:board_games", "interest:coffee"] },
  { city: "sf", neighborhood: "Potrero Hill", firstName: "Tessa", lastName: "Morgan", age: 29, gender: "woman", role: "Robotics Engineer", archetype: "builder", company: "Scale AI", tags: ["skill:robotics", "interest:climbing"], redLines: { strictSober: true } },
  { city: "sf", neighborhood: "Marina", firstName: "Lucas", lastName: "Bennett", age: 33, gender: "man", role: "GTM Lead", archetype: "cofounder", company: "Stripe", tags: ["skill:sales", "interest:running"] },
  { city: "sf", neighborhood: "Inner Sunset", firstName: "Mei", lastName: "Zhou", age: 26, gender: "woman", role: "Illustrator", archetype: "creative", tags: ["art_type:illustration", "interest:walking"] },
  { city: "sf", neighborhood: "Russian Hill", firstName: "Noah", lastName: "Kaplan", age: 35, gender: "man", role: "Security Architect", archetype: "hiring_manager", company: "Plaid", tags: ["skill:security", "interest:books"] },
  { city: "sf", neighborhood: "Castro", firstName: "Jordan", lastName: "Reed", age: 28, gender: "nonbinary", role: "Community Organizer", archetype: "community_host", tags: ["interest:outdoors", "interest:coffee"] },
  { city: "sf", neighborhood: "Dogpatch", firstName: "Amara", lastName: "Okafor", age: 31, gender: "woman", role: "Hardware Founder", archetype: "founder", company: "Solaris Robotics", tags: ["work:founder", "interest:bouldering"] },
  { city: "sf", neighborhood: "Oakland", firstName: "Ben", lastName: "Morales", age: 37, gender: "man", role: "Woodworker & Seller", archetype: "seller", tags: ["art_type:craft", "interest:cycling"] },
  { city: "sf", neighborhood: "Berkeley", firstName: "Leila", lastName: "Farah", age: 29, gender: "woman", role: "AI Safety Researcher", archetype: "researcher", tags: ["skill:machine_learning", "interest:tea"], redLines: { halal: true, wheelchair: true } },

  // LA (14)
  { city: "la", neighborhood: "Silver Lake", firstName: "Chloe", lastName: "Vargas", age: 28, gender: "woman", role: "Film Producer", archetype: "creative", company: "Silverline Pictures", tags: ["art_type:film", "interest:coffee"] },
  { city: "la", neighborhood: "Arts District", firstName: "Andre", lastName: "Scott", age: 32, gender: "man", role: "Aerospace Systems Lead", archetype: "hiring_manager", company: "Anduril", tags: ["skill:systems", "interest:hiking"] },
  { city: "la", neighborhood: "Culver City", firstName: "Nina", lastName: "Cho", age: 29, gender: "woman", role: "Staff Designer", archetype: "builder", company: "Whatnot", tags: ["art_type:design", "interest:tennis"] },
  { city: "la", neighborhood: "Venice", firstName: "Dylan", lastName: "Hayes", age: 31, gender: "man", role: "Surf & Run Host", archetype: "community_host", tags: ["interest:running", "interest:outdoors"] },
  { city: "la", neighborhood: "West Hollywood", firstName: "Isabella", lastName: "Cruz", age: 27, gender: "woman", role: "Founder", archetype: "founder", company: "Luma Botanica", tags: ["work:founder", "interest:pilates"], redLines: { strictSober: true } },
  { city: "la", neighborhood: "Los Feliz", firstName: "Miles", lastName: "Turner", age: 34, gender: "man", role: "Screenwriter", archetype: "creative", tags: ["art_type:writing", "interest:books"] },
  { city: "la", neighborhood: "Santa Monica", firstName: "Kira", lastName: "Novak", age: 30, gender: "woman", role: "ML Engineer", archetype: "job_seeker", company: "Acme Corp", tags: ["skill:python", "interest:beach_volleyball"], redLines: { excludedEmployers: ["Acme Corp"] } },
  { city: "la", neighborhood: "Echo Park", firstName: "Rafael", lastName: "Gomez", age: 29, gender: "man", role: "Music Supervisor", archetype: "event_host", tags: ["art_type:music", "interest:vinyl"] },
  { city: "la", neighborhood: "Highland Park", firstName: "Talia", lastName: "Stone", age: 26, gender: "woman", role: "Ceramicist", archetype: "seller", tags: ["art_type:ceramics", "interest:coffee"] },
  { city: "la", neighborhood: "Beverly Grove", firstName: "Victor", lastName: "Lim", age: 36, gender: "man", role: "Venture Partner", archetype: "investor", company: "Pacific Seed", tags: ["work:investor", "interest:golf"] },
  { city: "la", neighborhood: "Mar Vista", firstName: "Simone", lastName: "Grant", age: 31, gender: "woman", role: "Product Lead", archetype: "cofounder", company: "Patreon", tags: ["skill:product", "interest:cycling"], redLines: { wheelchair: true } },
  { city: "la", neighborhood: "Koreatown", firstName: "Daniel", lastName: "Shin", age: 28, gender: "man", role: "Full-Stack Engineer", archetype: "builder", company: "Marigold AI", tags: ["skill:typescript", "interest:cooking"] },
  { city: "la", neighborhood: "Pasadena", firstName: "Farah", lastName: "Nasser", age: 33, gender: "woman", role: "Research Scientist", archetype: "researcher", tags: ["skill:robotics", "interest:hiking"], redLines: { halal: true } },
  { city: "la", neighborhood: "Mid-City", firstName: "Gabe", lastName: "Ross", age: 27, gender: "man", role: "Event Photographer", archetype: "creator", tags: ["art_type:photography", "interest:board_games"] },

  // Chicago (6)
  { city: "chicago", neighborhood: "West Loop", firstName: "Samir", lastName: "Patel", age: 32, gender: "man", role: "Staff Platform Engineer", archetype: "cofounder", company: "Lakefront Clearing", tags: ["skill:distributed_systems", "interest:coffee"] },
  { city: "chicago", neighborhood: "Logan Square", firstName: "Hannah", lastName: "Brooks", age: 29, gender: "woman", role: "Community Director", archetype: "community_host", company: "Logan Square Hearth", tags: ["interest:running", "interest:books"] },
  { city: "chicago", neighborhood: "Fulton Market", firstName: "Marcus", lastName: "Lindholm", age: 35, gender: "man", role: "Founder & CTO", archetype: "founder", company: "Prairie Freight AI", tags: ["work:founder", "skill:typescript"] },
  { city: "chicago", neighborhood: "Wicker Park", firstName: "Priya", lastName: "Desai", age: 27, gender: "woman", role: "Product Designer", archetype: "creative", company: "Fulton AI", tags: ["art_type:design", "interest:board_games"], redLines: { strictSober: true } },
  { city: "chicago", neighborhood: "Lincoln Park", firstName: "Owen", lastName: "Kowalski", age: 31, gender: "man", role: "Engineering Manager", archetype: "hiring_manager", company: "Midwest Ventures", tags: ["skill:python", "interest:running"] },
  { city: "chicago", neighborhood: "Hyde Park", firstName: "Amina", lastName: "Farouk", age: 28, gender: "woman", role: "ML Researcher", archetype: "researcher", company: "Fulton AI", tags: ["skill:machine_learning", "interest:tea"], redLines: { halal: true } },

  // Miami (6)
  { city: "miami", neighborhood: "Wynwood", firstName: "Valeria", lastName: "Ortiz", age: 29, gender: "woman", role: "Partnerships Director", archetype: "hospitality_vip", company: "Wynwood Courtyard Roasters", tags: ["art_type:design", "interest:coffee"] },
  { city: "miami", neighborhood: "Brickell", firstName: "Diego", lastName: "Navarro", age: 33, gender: "man", role: "Founder", archetype: "founder", company: "Biscayne Treasury", tags: ["work:founder", "skill:typescript"] },
  { city: "miami", neighborhood: "Coconut Grove", firstName: "Camila", lastName: "Herrera", age: 28, gender: "woman", role: "Staff Backend Engineer", archetype: "cofounder", company: "CoralPay", tags: ["skill:postgres", "interest:running"] },
  { city: "miami", neighborhood: "Coral Gables", firstName: "Mateo", lastName: "Delgado", age: 31, gender: "man", role: "Product Lead", archetype: "builder", company: "Wynwood Labs", tags: ["skill:product", "interest:cooking"] },
  { city: "miami", neighborhood: "Design District", firstName: "Sofia", lastName: "Reyes", age: 26, gender: "woman", role: "Gallery Curator", archetype: "creative", company: "Grove Arts", tags: ["art_type:fine_art", "interest:books"] },
  { city: "miami", neighborhood: "Edgewater", firstName: "Lucas", lastName: "Moreno", age: 34, gender: "man", role: "Seed Investor", archetype: "investor", company: "Atlantic Seed", tags: ["work:investor", "interest:cycling"] },
];

export function buildSeedPersonas(cities: readonly SeedCity[]): SeedPersona[] {
  const allowed = new Set(cities);
  return PERSONA_SPECS.filter((p) => allowed.has(p.city)).map((p, idx) => {
    const handle = `${p.firstName.toLowerCase()}-${p.lastName.toLowerCase().replace(/[^a-z]/g, "")}`;
    return {
      id: `persona_${p.city}_${String(idx + 1).padStart(2, "0")}`,
      city: p.city,
      neighborhood: p.neighborhood,
      firstName: p.firstName,
      fullName: `${p.firstName} ${p.lastName}`,
      handle,
      email: `${handle}@twin.ntwrk.test`,
      age: p.age,
      gender: p.gender,
      role: p.role,
      archetype: p.archetype,
      ...(p.company ? { company: p.company } : {}),
      tags: p.tags,
      redLines: p.redLines ?? {},
    };
  });
}
