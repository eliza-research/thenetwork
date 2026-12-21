# Confirm a Career job search

## Story: Tell Career what work to look for

> As an adult candidate, I want to review and confirm what Career will look for before I can receive an introduction.

### Only the current adult Career member can manage this search

Accept a job-search command only in the verified member's own signed Career conversation. Check current account status, safety holds, age and the member's work-introduction preference again for every action. This saves the person's own search. It does not authorize contact, publish a slate, change send limits or switch on live hiring.

```quint
pure def careerSearchOwner(appName: str, signedDirect: bool, liveAccount: bool, adult: bool, workAllowed: bool): bool =
  appName == "career" and signedDirect and liveAccount and adult and workAllowed

pure def lawCareerSearchRequiresCurrentAdult(liveAccount: bool, adult: bool, workAllowed: bool): bool =
  careerSearchOwner("career", true, liveAccount, adult, workAllowed) implies (liveAccount and adult and workAllowed)
```

### Use the five-city hiring catalogue and the stated work terms

The hiring catalogue covers the occupational families, skills, commute areas across all five launch cities (NYC, SF, LA, Chicago, Miami), workplace modes, and employment job types (`full_time`, `part_time`, `contract`, `internship`). Accept a catalogue role, a stated experience level, a US-dollar yearly minimum, and the types of workplace the candidate accepts. Onsite and hybrid work need an explicitly accepted commute area. Skills and job types are optional and self-claimed. The candidate may state a private company exclusion, sponsorship preference or when they can start. Keep an omitted value unknown. Never turn sensitive data, proxy fields, or free-form profile text into hiring criteria.

```quint
pure val careerSearchRoles = Set("software_engineer", "data_analyst", "accountant", "registered_nurse",
  "customer_support", "sales_rep", "warehouse_logistics")
pure val careerSearchSkills = Set("javascript", "python", "system_design", "sql", "cloud", "testing",
  "statistics", "excel", "tableau", "machine_learning", "gaap", "reconciliation", "tax", "quickbooks", "audit",
  "patient_care", "medication_admin", "ehr", "triage", "iv_therapy", "care_planning", "communication", "crm",
  "ticketing", "deescalation", "troubleshooting", "prospecting", "negotiation", "closing", "account_management",
  "inventory", "shipping", "safety_compliance", "forklift", "scheduling", "cdl_driving")
pure val careerSearchAreas = Set(
  "manhattan", "brooklyn", "queens", "bronx", "jersey_city",
  "san_francisco", "oakland", "east_bay", "peninsula", "south_bay",
  "dtla", "santa_monica", "culver_city", "west_hollywood", "venice", "silver_lake", "pasadena", "burbank",
  "the_loop", "west_loop", "river_north", "lincoln_park", "wicker_park", "logan_square",
  "brickell", "wynwood", "coral_gables", "miami_beach", "coconut_grove", "downtown_miami"
)
pure val careerSearchModes = Set("remote", "hybrid", "onsite")
pure val careerSearchJobTypes = Set("full_time", "part_time", "contract", "internship")

pure def careerSearchTermsAllowed(roleKnown: bool, level: int, floorCents: int, hasMode: bool,
    needsArea: bool, hasArea: bool): bool =
  roleKnown and level >= 1 and level <= 5 and floorCents >= 0 and floorCents <= 99900000
    and hasMode and (not(needsArea) or hasArea)

pure def careerSearchSkillAllowed(skillKnown: bool, level: int): bool =
  skillKnown and level >= 0 and level <= 5

pure def careerSearchStartAllowed(weeks: int): bool = weeks >= 0 and weeks <= 52

pure def careerSearchJobTypeAllowed(jobType: str): bool = careerSearchJobTypes.contains(jobType)
```

### Read back the whole draft and accept only its exact confirmation

Keep one private draft per member for 15 minutes. A new draft replaces the earlier one. A command confirming the draft must quote its exact reference. Its receipt time must be at or after the draft time, and the service must process it before the deadline. The current member can discard the draft. An ordinary affirmative reply, a late response or an older reference cannot save it. Store the accepted facts and active search together with the confirmation reply. Replace only facts from this candidate search. The normal standing-intent controls can pause or close the search. Its normal intent horizon is 90 days.

```quint
pure val careerSearchDraftMs = 900000
pure val careerSearchHorizonDays = 90

pure def careerSearchTurnCurrent(received: int, at: int): bool =
  received >= 0 and received <= at and at - received < careerSearchDraftMs

pure def careerSearchConfirmable(sameReference: bool, staged: int, received: int, at: int): bool =
  sameReference and staged >= 0 and staged <= received and received <= at and at - staged < careerSearchDraftMs

pure def lawOldCareerSearchReferenceCannotSave(staged: int, received: int, at: int): bool =
  not(careerSearchConfirmable(false, staged, received, at))

pure def lawExpiredCareerSearchCannotSave(staged: int, received: int): bool =
  not(careerSearchConfirmable(true, staged, received, staged + careerSearchDraftMs))
```
