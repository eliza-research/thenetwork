// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:folk\ allowance\ benefit|folk\ allowance\ benefit\ program|folk\ allowance\ provided\ benefit|folk\ allowance\ allowance\ benefit|folk\ allowance\ stipend\ benefit|folk\ allowance\ coverage\ benefit|folk\ allowance\ perk\ benefit\ program|folk\ allowance\ access\ benefit\ program|folk\ allowance\ benefit\ provided|employee\ folk\ allowance\ benefit|folk\ allowance\ benefit\ program\ provided|folk\ allowance\ benefits|folk\ allowance\ benefit\ included|folk\ allowance\ benefit\ package|includes\ folk\ allowance\ benefit|free\ folk\ allowance\ benefit|folk\ allowance\ benefit\-program|folk\-allowance\ benefit\-program|folk\ allowance\ benefit\ plan|folk\ allowance\ benefit\ offered|folk\ allowance\ benefits\ program|folk\ allowance\-benefit|folk\-allowance\ benefit|folk\-allowance\-benefit|folk\ allowance\-benefit\ program|folk\ allowance\ benefits\ package|employee\ folk\ allowance\ benefits|folk\ allowance\ benefits\ included|folk\-allowance\ benefits|folk\ allowance\ benefits\ plan|folk\ allowance\ benefits\ offered|includes\ folk\ allowance\ benefits|free\ folk\ allowance\ benefits|a\ folk\ allowance\ benefit|the\ folk\ allowance\ benefit|\(folk\ allowance\ benefit\)|folk\ allowance\ benefit\?|folk\ allowance\ benefit:|folk\ allowance\ benefits\ program\ provided|folk–allowance\ benefit|a\ folk\ allowance\ benefits|the\ folk\ allowance\ benefits|free\ folk\ allowance\ benefits\ program|includes\ folk\ allowance\ benefit\ program|free\ folk\ allowance\ benefit\ program|folk\ allowance\ benefit\ available|folk\ allowance\ benefits\ available|employee\ folk\ allowance\ benefits\ program|our\ folk\ allowance\ benefit|with\ folk\ allowance\ benefit|folk\ allowance–benefit|folk\ allowance\ benefit\ for\ employees|folk\ allowance\ benefits\ for\ employees|folk\ allowance\ benefit\ for\ all\ employees|folk\ allowance\ benefit\ for\ staff|folk\ allowance\ benefits\ for\ staff|folk\ allowance\ benefit\ for\ all\ staff|folk\ allowance\ benefits\ for\ all\ staff|folk—allowance\ benefit|folk\ allowance—benefit|folk—allowance\ benefits|folk\ allowance—benefits|folk–allowance\ benefits|folk\ allowance–benefits|folk\ allowance\-benefits|folk\-allowance\-benefits|folk\ allowance\-benefits\ program|folk\-allowance\ benefits\ program|folk\ allowance\ benefits\ for\ all\ employees|folk\-allowance\ benefit\ program|folk\-allowance\ benefit\ plan|folk\-allowance\ benefits\ plan|folk\ allowance\ benefit\ programs|folk\ allowance\ benefits\ programs|folk\ allowance\ benefits\-program|folk–allowance\ benefit\ program|folk—allowance\ benefit\ program|a\ folk\ allowance\ benefit\ program|the\ folk\ allowance\ benefit\ program|a\ folk\ allowance\ benefits\ program|folk–allowance–benefit|folk–allowance–benefits|folk—allowance—benefit|folk\ allowance\ benefit\ for\ team|folk\ allowance\ benefits\ for\ team|folk\ allowance\ benefit\ for\ the\ team|folk\ allowance\ benefits\ for\ the\ team|including\ folk\ allowance\ benefit|including\ folk\ allowance\ benefits|includes\ a\ folk\ allowance\ benefit|includes\ the\ folk\ allowance\ benefit|including\ a\ folk\ allowance\ benefit|including\ the\ folk\ allowance\ benefit|your\ folk\ allowance\ benefit|folk\ allowance\ benefit\ packages|folk\ allowance\ benefit\ plans|folk\ allowance\ benefits\ packages|folk\ allowance\ benefits\ plans|folk\ allowance\ benefit\ for\ everyone|folk\ allowance\ benefits\ for\ everyone|folk\ allowance\ benefit\ for\ members|folk\ allowance\ benefit\ for\ workers|folk—allowance—benefits|folk\ allowance\ benefit\ for\ team\ members|folk\ allowance\ benefits\ for\ team\ members|folk\ allowance\ benefit\ for\ colleagues|folk\ allowance\ benefits\ for\ colleagues|folk\ allowance\ benefit\ for\ teammates|folk\ allowance\ benefits\ for\ teammates|folk\ allowance\ benefits\ for\ workers|folk\ allowance\ benefit\ for\ all\ workers|folk\ allowance\ benefit\ for\ personnel|folk\ allowance\ benefits\ for\ personnel|folk\ allowance\ benefits\ for\ all\ workers|folk\ allowance\ benefit\ for\ all\ teammates|folk\ allowance\ benefit\ for\ all\ personnel|folk\ allowance\ benefits\ for\ all\ members|folk\ allowance\ benefit\ for\ all\ members|folk\ allowance\ benefit\ program\ for\ employees|folk\ allowance\ benefits\ program\ for\ employees|folk\ allowance\ benefit\ plan\ for\ staff|folk\ allowance\ benefits\ plan\ for\ staff|folk\ allowance\ benefit\ program\ for\ staff|folk\ allowance\ benefit\ plan\ for\ employees|folk\ allowance\ benefits\ program\ for\ staff|folk\ allowance\ benefits\ plan\ for\ employees|folk\ allowance\ benefit\ for\ our\ staff|folk\ allowance\ benefits\ for\ our\ staff|folk\ allowance\ benefit\ for\ our\ team|folk\ allowance\ benefits\ for\ our\ team|folk\ allowance\ benefit\ for\ our\ employees|employee\ folk\ allowance\ benefit\ program|employee\ folk\ allowance\ benefit\ plan|employees\ folk\ allowance\ benefit\ program|staff\ folk\ allowance\ benefit\ program|monthly\ folk\ allowance\ benefit|monthly\ folk\ allowance\ benefits|monthly\ folk\ allowance\ benefit\ program|monthly\ folk\ allowance\ benefits\ program|monthly\ folk\ allowance\ benefit\ plan|monthly\ folk\ allowance\ benefits\ plan|free\ folk\ allowance\ benefit\ plan|free\ folk\ allowance\ benefits\ plan|folk\ allowance\ benefit\ plan\ provided|folk\ allowance\ benefits\ plan\ provided|folk\ allowance\ benefit\ package\ provided|our\ folk\ allowance\ benefits|folk\-allowance\ benefit\ for\ staff|folk\-allowance\ benefits\ for\ staff|folk\-allowance\ benefit\ for\ employees|folk\-allowance\ benefit\ for\ team|folk\-allowance\ benefit\ for\ all\ employees|folk\-allowance\ benefit\ for\ all\ staff|folk\ allowance\ benefit\ for\ contractors|folk\ allowance\ benefits\ for\ contractors|folk\ allowance\ benefit\ scheme|folk\ allowance\ benefits\ scheme|a\ folk\-allowance\-benefit|a\ folk\-allowance\ benefit|a\ folk\ allowance\-benefit|the\ folk\-allowance\-benefit|the\ folk\-allowance\ benefits|the\ folk\ allowance\-benefits|the\ folk\-allowance\-benefits|folk\-allowance\ benefits\ programs|folk\-allowance\-benefits\ programs|folk\ allowance\-benefits\ programs|annual\ folk\ allowance\ benefit|annual\ folk\ allowance\ benefits|annual\ folk\ allowance\ benefit\ program|annual\ folk\ allowance\ benefit\ plan|folk\ allowance\ benefit\ for\ interns|folk\ allowance\ benefits\ for\ interns|folk\ allowance\ benefit\ program\ for\ interns|generous\ folk\ allowance\ benefit|generous\ folk\ allowance\ benefits|folk\ allowance\ benefit\ for\ you|folk\ allowance\ benefits\ for\ you|with\ a\ folk\ allowance\ benefit|with\ a\ folk\ allowance\ benefits|folk\ allowance\ benefit\ program\ for\ team|folk\ allowance\ benefits\ program\ for\ team|folk\ allowance\ benefit\ plan\ for\ team|folk\ allowance\ benefits\ plan\ for\ team|folk\ allowance\ benefit\ program\ for\ the\ team|folk\ allowance\ benefit\ plan\ for\ the\ team|folk\ allowance\ benefit\ program\ for\ our\ team|folk\ allowance\ benefit\ plan\ for\ our\ team|folk\ allowance\ benefit\ package\ for\ team|folk\ allowance\ benefits\ package\ for\ team|folk\ allowance\ benefit\ programs\ for\ team|folk\ allowance\ benefit\ plans\ for\ team|folk\ allowance\ benefit\ for\ new\ hires|folk\ allowance\ benefits\ for\ new\ hires|folk\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ folk\ allowance\ benefit|quarterly\ folk\ allowance\ benefits|quarterly\ folk\ allowance\ benefit\ program|quarterly\ folk\ allowance\ benefit\ plan|folk\ allowances\ benefit|folk\ allowances\ benefits|folk\ allowance\ benefit\ monthly|folk\ allowance\ benefits\ monthly|wellness\ folk\ allowance\ benefit|folk\ allowance\ benefit\.\.\.|folk\ allowance\ benefit\ program\ for\ all\ employees|folk\ allowance\ benefit\ plan\ for\ all\ staff|folk\ allowance\ benefit\ package\ for\ employees|folk\ allowance\ benefit\ program\ for\ contractors|folk\ allowance\ benefit\ scheme\ for\ employees|folk\ allowance\ benefit\ for\ all\ team\ members|folk\ allowance\ benefit\ available\ for\ employees|folk\ allowance\ benefit\ included\ for\ staff|folk\ allowance\ benefit\ stipend|folk\ allowance\ benefit\ of\ \$100|folk\ allowance\ benefits\ program\ for\ all\ employees|folk\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ folk\ allowance\ benefit|free\ monthly\ folk\ allowance\ benefits|monthly\ free\ folk\ allowance\ benefit|free\ weekly\ folk\ allowance\ benefit|free\ annual\ folk\ allowance\ benefit|free\ quarterly\ folk\ allowance\ benefit|weekly\ folk\ allowance\ benefit|weekly\ folk\ allowance\ benefits|daily\ folk\ allowance\ benefit|daily\ folk\ allowance\ benefits|generous\ folk\ allowance\ benefit\ program|generous\ folk\ allowance\ benefits\ program|generous\ folk\ allowance\ benefit\ plan|generous\ folk\ allowance\ benefit\ package|monthly\ folk\ allowance\ benefit\ package|monthly\ folk\ allowance\ benefits\ package|annual\ folk\ allowance\ benefit\ package|quarterly\ folk\ allowance\ benefit\ package|weekly\ folk\ allowance\ benefit\ package|monthly\ folk\ allowance\ stipend\ benefit|folk\ allowance\ benefit\ entitlement|folk\ allowance\ benefits\ entitlement|folk\ allowance\ benefit\ offer|folk\ allowance\ benefits\ offer|folk\ allowance\ benefit\ perk|folk\ allowance\ benefits\ perk|folk\ allowance\ benefit\ available\ for\ staff|folk\ allowance\ benefit\ \(included\)|folk\ allowance\ benefits\ \(included\)|free\ folk\ allowance\ benefit\ for\ staff|free\ folk\ allowance\ benefits\ for\ staff|free\ folk\ allowance\ benefit\ for\ employees|free\ folk\ allowance\ benefits\ for\ employees|free\ folk\ allowance\ benefit\ for\ team|free\ folk\ allowance\ benefit\ for\ all\ staff|free\ folk\ allowance\ benefit\ for\ our\ staff|free\ folk\ allowance\ benefit\ for\ our\ team|our\ folk\ allowance\ benefit\ program|our\ folk\ allowance\ benefits\ program|our\ folk\ allowance\ benefit\ plan|our\ folk\ allowance\ benefits\ plan|our\ folk\ allowance\ benefit\ package|our\ folk\ allowance\ benefits\ package|your\ folk\ allowance\ benefit\ program|your\ folk\ allowance\ benefit\ plan|folk\ allowance\ benefit\ for\ remote\ staff|folk\ allowance\ benefits\ for\ remote\ staff|folk\ allowance\ benefit\ for\ remote\ employees|folk\ allowance\ benefits\ for\ remote\ employees|folk\ allowance\ benefit\ for\ remote\ team|folk\ allowance\ benefit\ for\ remote\ workers|folk\ allowance\ benefit\ for\ remote\ team\ members|remote\ folk\ allowance\ benefit|remote\ folk\ allowance\ benefits|remote\ folk\ allowance\ benefit\ program|folk\ allowance\ benefit\ for\ hybrid\ staff|folk\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ folk\ allowance\ benefit|folk\ allowance\ benefit\ for\ on\-site\ staff|staff\ folk\ allowance\ benefit|staff\ folk\ allowance\ benefits|folk\ allowance\ benefit\ schemes|folk\ allowance\ benefits\ schemes|folk\ allowance\ benefit\ of\ \$50|folk\ allowance\ benefits\ of\ \$50|folk\ allowance\ benefit\ of\ \$25|folk\ allowance\ benefit\ of\ \$200|monthly\ free\ folk\ allowance\ benefits|free\ monthly\ folk\ allowance\ benefit\ program|with\ folk\ allowance\ benefits|with\ the\ folk\ allowance\ benefit|with\ the\ folk\ allowance\ benefits|our\ folk\ allowance\ benefit\ for\ staff|our\ folk\ allowance\ benefits\ for\ staff|our\ folk\ allowance\ benefit\ for\ employees|our\ folk\ allowance\ benefit\ for\ team|your\ folk\ allowance\ benefit\ for\ staff|folk\ allowance\ benefits\ provided|folk\ allowance\ benefit\ provided\ for\ staff|weekly\ folk\ allowance\ benefit\ program|weekly\ folk\ allowance\ benefits\ program|weekly\ folk\ allowance\ benefit\ plan|daily\ folk\ allowance\ benefit\ program|folk\ allowance\ benefit\ for\ part\-timers|folk\ allowance\ benefits\ for\ part\-timers|folk\ allowance\ benefit\ for\ part\-time\ staff|folk\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ folk\ allowance\ benefit|complimentary\ folk\ allowance\ benefits|folk\ allowance\ benefit\ for\ vendors|folk\ allowance\ benefits\ for\ vendors|folk\ allowance\ benefit\ onsite|folk\ allowance\ benefits\ onsite|folk\ allowance\ benefit\ on\-site|folk\ allowance\ benefit\ for\ seasonal\ staff|folk\ allowance\ benefits\ for\ seasonal\ staff|folk\ allowance\ benefit\ for\ temporary\ staff|folk\ allowance\ benefits\ for\ temporary\ staff|folk\ allowance\ benefit\ for\ contract\ staff|folk\ allowance\ benefits\ for\ contract\ staff|folk\ allowance\ benefits\ for\ on\-site\ staff|folk\ allowance\ benefits\ for\ on\-site\ employees|folk\ allowance\ benefits\ for\ hybrid\ staff|folk\ allowance\ benefits\ for\ hybrid\ employees|folk\ allowance\ benefit\ for\ hybrid\ team|folk\ allowance\ benefits\ for\ hybrid\ team|folk\ allowance\ benefits\ for\ remote\ workers|folk\ allowance\ benefit\ for\ on\-site\ team|folk\ allowance\ benefits\ for\ on\-site\ team|folk\ allowance\ benefit\ for\ on\-site\ workers|folk\ allowance\ benefits\ for\ on\-site\ workers|folk\ allowance\ benefit\ included\ for\ everyone|folk\ allowance\ benefits\ included\ for\ everyone|folk\ allowance\ benefit\ \(free\)|folk\ allowance\ benefits\ \(free\)|folk\ allowance\ benefit\ for\ seasonal\ employees|folk\ allowance\ benefit\ for\ temporary\ employees|seasonal\ folk\ allowance\ benefit|temporary\ folk\ allowance\ benefit|folk\ allowance\ benefit\ for\ seasonal\ workers|folk\ allowance\ benefits\ for\ seasonal\ workers|folk\ allowance\ benefit\ for\ contract\ workers|folk\ allowance\ benefits\ for\ contract\ workers|folk\ allowance\ benefit\ for\ hybrid\ workers|folk\ allowance\ benefits\ for\ hybrid\ workers|folk\ allowance\ benefit\ options|folk\ allowance\ benefits\ options|folk\ allowance\ benefit\ option|folk\ allowance\ benefit\ for\ volunteers|folk\ allowance\ benefits\ for\ volunteers|folk\ allowance\ benefits\?|folk\ allowance\ benefits:|folk\ allowance\ benefits\.|folk\ allowance\ benefits!|folk\ allowance\ benefits\)|folk\ allowance\ benefit\ included\ for\ all|employees\ folk\ allowance\ benefit|employees\ folk\ allowance\ benefits|a\ folk\ allowance\ benefit\ for\ employees|a\ folk\ allowance\ benefit\ for\ staff|the\ folk\ allowance\ benefit\ for\ employees|the\ folk\ allowance\ benefit\ for\ staff|folk\ allowance\ benefit\ for\ the\ whole\ team|folk\ allowance\ benefits\ for\ the\ whole\ team|folk\ allowance\ benefit\ for\ everybody|folk\ allowance\ benefits\ for\ everybody|paid\ folk\ allowance\ benefit|paid\ folk\ allowance\ benefits|folk\ allowance\ benefit\ reimbursement|folk\ allowance\ benefits\ reimbursement|folk\ allowance\ benefit\ for\ new\ staff|folk\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ folk\ allowance\ benefit|includes\ generous\ folk\ allowance\ benefit|folk\ allowance\ benefit\ for\ new\ employees|folk\ allowance\ benefits\ for\ new\ employees|folk\ allowance\ benefit\ for\ all|folk\ allowance\ benefits\ for\ all|folk\ allowance\ benefit\ for\ the\ staff|folk\ allowance\ benefits\ for\ the\ staff|folk\ allowance\ benefit\ for\ the\ employees|folk\ allowance\ benefits\ for\ the\ employees|folk\ allowance\ benefit\ for\ people|folk\ allowance\ benefits\ for\ people|folk\ allowance\ benefit\ for\ the\ office|folk\ allowance\ benefits\ for\ the\ office|offers\ folk\ allowance\ benefit|offers\ folk\ allowance\ benefits|folk\ allowance\ benefit\ at\ no\ cost|folk\ allowance\ benefits\ at\ no\ cost|folk\ allowance\ benefit\ annually|folk\ allowance\ benefits\ annually|folk\ allowance\ benefit\ yearly|folk\ allowance\ benefits\ yearly|folk\ allowance\ benefit\ for\ staff\ members|folk\ allowance\ benefits\ for\ staff\ members|folk\ allowance\ benefit\ of\ \$75|folk\ allowance\ benefit\ of\ \$150|folk\ allowance\ benefit\ of\ \$1000|yearly\ folk\ allowance\ benefit|yearly\ folk\ allowance\ benefits|we\ offer\ a\ folk\ allowance\ benefit|we\ offer\ folk\ allowance\ benefit|folk\ allowance\ benefit\ applies|folk\ allowance\ benefits\ apply|folk\ allowance\ benefit\ eligibility|folk\ allowance\ benefits\ eligibility|folk\ allowance\ benefit\ for\ freelancers|folk\ allowance\ benefits\ for\ freelancers|folk\ allowance\ benefit\ for\ gig\ workers|folk\ allowance\ benefit\ for\ shift\ workers|folk\ allowance\ benefit\ for\ night\ staff|folk\ allowance\ benefit\ for\ weekend\ staff|folk\ allowance\ benefit\ for\ hourly\ staff|folk\ allowance\ benefit\ for\ managers|folk\ allowance\ benefit\ for\ directors|folk\ allowance\ benefit\ for\ drivers|folk\ allowance\ benefit\ for\ nurses|folk\ allowance\ benefit\ for\ trainees|folk\ allowance\ benefit\ for\ part\-time\ workers|folk\ allowance\ benefits\ for\ part\-time\ workers|folk\ allowance\ benefit\ for\ full\-time\ workers|folk\ allowance\ benefits\ for\ full\-time\ workers|folk\ allowance\ benefit\ for\ our\ contractors|folk\ allowance\ benefits\ for\ our\ contractors|folk\ allowance\ benefit\ of\ \$250|folk\ allowance\ benefit\ of\ \$300|folk\ allowance\ benefit\ worth\ \$100|folk\ allowance\ benefit\ worth\ \$500|folk\ allowance\ benefit\ up\ to\ \$100|folk\ allowance\ benefits\ up\ to\ \$100|folk\ allowance\ benefit\ \(monthly\)|folk\ allowance\ benefits\ \(monthly\)|folk\ allowance\ benefit\ \(remote\)|folk\ allowance\ benefit\ \(for\ employees\)|folk\ allowance\ benefit\ subsidy|folk\ allowance\ benefit\ discount|folk\ allowance\ benefit\ voucher|subsidized\ folk\ allowance\ benefit|subsidized\ folk\ allowance\ benefits|company\ folk\ allowance\ benefit|company\ folk\ allowance\ benefits|folk\ allowance\ benefit\ –\ program|folk\ allowance\ benefit\ –\ included|folk\ allowance\ benefit!!|folk\ allowance\ benefits!!|folk\ allowance\ benefit!\?|folk\ allowance\ benefit\ for\ students|folk\ allowance\ benefits\ for\ students|folk\ allowance\ benefit\ for\ learners|folk\ allowance\ benefits\ for\ learners|folk\ allowance\ benefit\ for\ pupils|folk\ allowance\ benefit\ for\ teachers|folk\ allowance\ benefit\ for\ parents|folk\ allowance\ benefit\ for\ graduates|folk\ allowance\ benefit\ for\ alumni|folk\ allowance\ benefit\ for\ a\ student|student\ folk\ allowance\ benefit|student\ folk\ allowance\ benefits|folk\ allowance\ benefit\ credit|folk\ allowance\ benefits\ credit|folk\ allowance\ benefit\ credits|folk\ allowance\ benefit\ worth\ \$250|folk\ allowance\ benefits\ worth\ \$250|folk\ allowance\ benefit\ worth\ \$50|folk\ allowance\ benefit\ worth\ \$200|folk\ allowance\ benefit\ worth\ \$75|folk\ allowance\ benefit\ worth\ \$150|folk\ allowance\ benefit\ of\ \$500|folk\ allowance\ benefits\ of\ \$500|folk\ allowance\ benefit\ up\ to\ \$250|folk\ allowance\ benefits\ up\ to\ \$250|folk\ allowance\ benefit\ allowance|folk\ allowance\ benefits\ allowance|folk\ allowance\ benefit\ cashback|folk\ allowance\ benefit\ rebate|folk\ allowance\ benefit\ refund|folk\ allowance\ benefit\-programs|folk\ allowance\ benefits\-programs|folk\ allowance\ benefit\-plans|folk\ allowance\ benefit\-packages|folk\ allowance\ benefit–program|folk\ allowance\ benefit–programs|folk\ allowance\ benefit–plan|folk\ allowance\ benefit–plans|folk\ allowance\ benefit–package|folk\ allowance\ benefit–packages|folk\ allowance\ benefits–program|folk\ allowance\ benefits–programs|folk\ allowance\ benefit—program|folk\ allowance\ benefit—programs|folk\ allowance\ benefit—plan|folk\ allowance\ benefit—package|folk\ allowance\ benefit\ \(staff\)|folk\ allowance\ benefits\ \(staff\)|folk\ allowance\ benefit\ \(employees\)|folk\ allowance\ benefit\ \(team\)|folk\ allowance\ benefit\ \(all\ staff\)|folk\ allowance\ benefit\ \(everyone\)|folk\ allowance\ benefit\ \(for\ staff\)|no\ folk\ allowance\ benefit|no\ folk\ allowance\ benefits|folk\ allowance\ benefit\ policy|folk\ allowance\ benefits\ policy|folk\ allowance\ benefit\ policies|folk\ allowance\ benefits–plan|folk\ allowance\ benefits–plans|folk\ allowance\ benefits–package|folk\ allowance\ benefits–packages|folk\ allowance\ benefits—program|folk\ allowance\ benefits—programs|folk\ allowance\ benefits—plan|folk\ allowance\ benefits—plans|folk\ allowance\ benefits—package|folk\ allowance\ benefits—packages|folk\ allowance\ benefit—plans|folk\ allowance\ benefit—packages|folk\ allowance\ benefit\-perk|folk\ allowance\ benefit\-perks|folk\ allowance\ benefits\-perk|folk\ allowance\ benefit\-scheme|folk\ allowance\ benefit\-schemes|folk\ allowance\ benefit\-option|folk\ allowance\ benefit\-options|folk\ allowance\ benefit\-policy|folk\ allowance\ benefit\-policies|folk\ allowance\ benefit\-entitlement|folk\ allowance\ benefit\-reimbursement|folk\ allowance\ benefit\-stipend|folk\ allowance\ benefit\-allowance|a\ folk\ allowance\ benefit\ plan|a\ folk\ allowance\ benefit\ plans|a\ folk\ allowance\ benefit\ package|a\ folk\ allowance\ benefit\ packages|a\ folk\ allowance\ benefits\ plan|a\ folk\ allowance\ benefits\ package|a\ folk\ allowance\ benefit\ perk|a\ folk\ allowance\ benefit\ scheme|a\ folk\ allowance\ benefit\ policy|the\ folk\ allowance\ benefit\ plan|the\ folk\ allowance\ benefit\ package|the\ folk\ allowance\ benefits\ plan|the\ folk\ allowance\ benefits\ package|the\ folk\ allowance\ benefit\ perk|the\ folk\ allowance\ benefit\ scheme|folk\ allowance\ benefit\ today|folk\ allowance\ benefits\ today|folk\ allowance\ benefit\ now|folk\ allowance\ benefits\ now|folk\ allowance\ benefit\ plan\ today|folk\ allowance\ benefit\ program\ today|folk\ allowance\ benefit\ of\ \$400|folk\ allowance\ benefits\ of\ \$400|folk\ allowance\ benefit\ worth\ \$400|folk\ allowance\ benefits\ worth\ \$400|folk\ allowance\ benefit\ up\ to\ \$400|folk\ allowance\ benefits\ up\ to\ \$400|folk\ allowance\ benefit\ of\ \$600|folk\ allowance\ benefits\ of\ \$600|folk\ allowance\ benefit\ worth\ \$600|folk\ allowance\ benefits\ worth\ \$600|folk\ allowance\ benefit\ up\ to\ \$600|folk\ allowance\ benefits\ up\ to\ \$600|folk\ allowance\ benefit\ of\ \$800|folk\ allowance\ benefits\ of\ \$800|folk\ allowance\ benefit\ worth\ \$800|folk\ allowance\ benefits\ worth\ \$800|folk\ allowance\ benefit\ up\ to\ \$800|folk\ allowance\ benefits\ up\ to\ \$800|folk\ allowance\ benefit\ for\ dads|folk\ allowance\ benefits\ for\ dads|folk\ allowance\ benefit\ for\ fathers|folk\ allowance\ benefits\ for\ fathers|folk\ allowance\ benefits\ for\ parents|folk\ allowance\ benefit\ for\ crew|folk\ allowance\ benefits\ for\ crew|folk\ allowance\ benefit\ for\ aides|folk\ allowance\ benefits\ for\ aides|folk\ allowance\ benefit\ for\ temps|folk\ allowance\ benefits\ for\ temps|folk\ allowance\ benefit\ for\ helpers|folk\ allowance\ benefits\ for\ helpers|folk\ allowance\ benefit\ for\ apprentices|folk\ allowance\ benefits\ for\ apprentices|folk\ allowance\ benefit\ for\ applicants|folk\ allowance\ benefits\ for\ applicants|folk\ allowance\ benefit\ for\ candidates|folk\ allowance\ benefits\ for\ candidates|folk\ allowance\ benefit\ for\ executives|folk\ allowance\ benefits\ for\ executives|folk\ allowance\ benefit\ bonus|folk\ allowance\ benefits\ bonus|folk\ allowance\ benefit\ grant|folk\ allowance\ benefits\ grant|folk\ allowance\ benefit\ points|folk\ allowance\ benefits\ points|folk\ allowance\ benefit\ reward|folk\ allowance\ benefits\ reward|folk\ allowance\ benefit\ coverage|folk\ allowance\ benefits\ coverage|folk\ allowance\ benefit\ fund|folk\ allowance\ benefits\ fund|folk\ allowance\ benefit\ support|folk\ allowance\ benefits\ support|additional\ folk\ allowance\ benefit|additional\ folk\ allowance\ benefits|extra\ folk\ allowance\ benefit|extra\ folk\ allowance\ benefits|folk\ allowance\ benefit\ \$400|folk\ allowance\ benefits\ \$400|folk\ allowance\ benefit\ \$600|folk\ allowance\ benefits\ \$600|folk\ allowance\ benefit\ \$800|folk\ allowance\ benefits\ \$800|folk\ allowance\ benefit\ \$900|folk\ allowance\ benefits\ \$900|folk\ allowance\ benefit\ of\ \$900|folk\ allowance\ benefits\ of\ \$900|folk\ allowance\ benefit\ worth\ \$900|folk\ allowance\ benefits\ worth\ \$900|folk\ allowance\ benefit\ up\ to\ \$900|folk\ allowance\ benefits\ up\ to\ \$900|folk\ allowance\ benefit\ for\ moms|folk\ allowance\ benefits\ for\ moms|folk\ allowance\ benefit\ for\ mothers|folk\ allowance\ benefits\ for\ mothers|folk\ allowance\ benefit\ for\ kids|folk\ allowance\ benefits\ for\ kids|folk\ allowance\ benefit\ for\ children|folk\ allowance\ benefits\ for\ children|folk\ allowance\ benefit\ for\ seniors|folk\ allowance\ benefits\ for\ seniors|folk\ allowance\ benefit\ for\ retirees|folk\ allowance\ benefits\ for\ retirees|folk\ allowance\ benefit\ for\ veterans|folk\ allowance\ benefits\ for\ veterans|folk\ allowance\ benefit\ for\ spouses|folk\ allowance\ benefits\ for\ spouses|folk\ allowance\ benefit\ for\ partners|folk\ allowance\ benefits\ for\ partners|folk\ allowance\ benefit\ for\ families|folk\ allowance\ benefits\ for\ families|folk\ allowance\ benefit\ for\ dependents|folk\ allowance\ benefits\ for\ dependents|folk\ allowance\ benefit\ card|folk\ allowance\ benefits\ card|folk\ allowance\ benefit\ pass|folk\ allowance\ benefits\ pass|folk\ allowance\ benefit\ access|folk\ allowance\ benefits\ access|folk\ allowance\ benefit\ entry|folk\ allowance\ benefits\ entry|folk\ allowance\ benefit\ \$1000|folk\ allowance\ benefits\ \$1000|folk\ allowance\ benefit\ worth\ \$1000|folk\ allowance\ benefits\ worth\ \$1000|folk\ allowance\ benefit\ up\ to\ \$1000|folk\ allowance\ benefits\ up\ to\ \$1000|folk\ allowance\ benefit\ \$125|folk\ allowance\ benefits\ \$125|folk\ allowance\ benefit\ \$175|folk\ allowance\ benefits\ \$175|folk\ allowance\ benefit\ for\ grandparents|folk\ allowance\ benefits\ for\ grandparents|folk\ allowance\ benefit\ for\ toddlers|folk\ allowance\ benefits\ for\ toddlers|folk\ allowance\ benefit\ for\ infants|folk\ allowance\ benefits\ for\ infants|folk\ allowance\ benefit\ for\ babies|folk\ allowance\ benefits\ for\ babies|folk\ allowance\ benefit\ for\ teens|folk\ allowance\ benefits\ for\ teens|folk\ allowance\ benefit\ for\ teenagers|folk\ allowance\ benefits\ for\ teenagers|folk\ allowance\ benefit\ for\ adults|folk\ allowance\ benefits\ for\ adults|folk\ allowance\ benefit\ for\ women|folk\ allowance\ benefits\ for\ women|folk\ allowance\ benefit\ for\ men|folk\ allowance\ benefits\ for\ men|folk\ allowance\ benefit\ for\ girls|folk\ allowance\ benefits\ for\ girls|folk\ allowance\ benefit\ for\ boys|folk\ allowance\ benefits\ for\ boys|folk\ allowance\ benefit\ ticket|folk\ allowance\ benefits\ ticket|folk\ allowance\ benefits\ voucher|folk\ allowance\ benefit\ membership|folk\ allowance\ benefits\ membership|folk\ allowance\ benefit\ subscription|folk\ allowance\ benefits\ subscription|folk\ allowance\ benefit\ \$1500|folk\ allowance\ benefits\ \$1500|folk\ allowance\ benefit\ worth\ \$1500|folk\ allowance\ benefits\ worth\ \$1500|folk\ allowance\ benefit\ up\ to\ \$1500|folk\ allowance\ benefits\ up\ to\ \$1500|folk\ allowance\ benefit\ \$225|folk\ allowance\ benefits\ \$225|folk\ allowance\ benefit\ \$275|folk\ allowance\ benefits\ \$275|folk\ allowance\ benefit\ is\ included|folk\ allowance\ benefits\ are\ included|folk\ allowance\ benefit\ is\ provided|folk\ allowance\ benefits\ are\ provided|folk\ allowance\ benefit\ \-\ included|folk\ allowance\ benefits\ \-\ included|folk\ allowance\ benefit\ \-\ provided|folk\ allowance\ benefits\ \-\ provided|a\ monthly\ folk\ allowance\ benefit|a\ monthly\ folk\ allowance\ benefits|the\ monthly\ folk\ allowance\ benefit|folk\ allowance\ benefit\ per\ month|folk\ allowance\ benefits\ per\ month|folk\ allowance\ benefit\ per\ year|folk\ allowance\ benefits\ per\ year|folk\ allowance\ benefit\ \(worth\ \$100\)|folk\ allowance\ benefits\ \(worth\ \$100\)|folk\ allowance\ benefit\ \&\ more|folk\ allowance\ benefits\ \&\ more|folk\ allowance\ benefit\ from\ day\ one|folk\ allowance\ benefits\ from\ day\ one|folk\ allowance\ benefit\ for\ every\ employee|folk\ allowance\ benefits\ for\ every\ employee|folk\ allowance\ benefit\ for\ each\ employee|folk\ allowance\ benefits\ for\ each\ employee|folk\ allowance\ benefit\ for\ every\ worker|folk\ allowance\ benefits\ for\ every\ worker|folk\ allowance\ benefit\ for\ each\ worker|folk\ allowance\ benefits\ for\ each\ worker|folk\ allowance\ benefit\ for\ employee|folk\ allowance\ benefits\ for\ employee|folk\ allowance\ benefit\ for\ worker|folk\ allowance\ benefits\ for\ worker|folk\ allowance\ benefit\ for\ all\ the\ staff|folk\ allowance\ benefits\ for\ all\ the\ staff|folk\ allowance\ benefit\ for\ all\ the\ employees|folk\ allowance\ benefits\ for\ all\ the\ employees|folk\ allowance\ benefit\ perks|folk\ allowance\ benefits\ perks|folk\ allowance\ benefit\ weekly|folk\ allowance\ benefits\ weekly|folk\ allowance\ benefit\ \$700|folk\ allowance\ benefits\ \$700|folk\ allowance\ benefit\ \$500|folk\ allowance\ benefits\ \$500|folk\ allowance\ benefit\ worth\ \$950|folk\ allowance\ benefits\ worth\ \$950|folk\ allowance\ benefit\ worth\ \$700|folk\ allowance\ benefits\ worth\ \$700|folk\ allowance\ benefit\ up\ to\ \$700|folk\ allowance\ benefits\ up\ to\ \$700|folk\ allowance\ benefit\ for\ sons|folk\ allowance\ benefits\ for\ sons|folk\ allowance\ benefit\ for\ daughters|folk\ allowance\ benefits\ for\ daughters|folk\ allowance\ benefit\ for\ siblings|folk\ allowance\ benefits\ for\ siblings|folk\ allowance\ benefit\ for\ brothers|folk\ allowance\ benefits\ for\ brothers|folk\ allowance\ benefit\ for\ sisters|folk\ allowance\ benefits\ for\ sisters|folk\ allowance\ benefit\ for\ husbands|folk\ allowance\ benefits\ for\ husbands|folk\ allowance\ benefit\ for\ wives|folk\ allowance\ benefits\ for\ wives|folk\ allowance\ benefit\ for\ grandchildren|folk\ allowance\ benefits\ for\ grandchildren|folk\ allowance\ benefit\ for\ nieces|folk\ allowance\ benefits\ for\ nieces|folk\ allowance\ benefit\ for\ nephews|folk\ allowance\ benefits\ for\ nephews|folk\ allowance\ benefit\ for\ uncles|folk\ allowance\ benefits\ for\ uncles|folk\ allowance\ benefit\ for\ aunts|folk\ allowance\ benefits\ for\ aunts|folk\ allowance\ benefit\ for\ cousins|folk\ allowance\ benefits\ for\ cousins|folk\ allowance\ benefit\ wallet|folk\ allowance\ benefits\ wallet|folk\ allowance\ benefit\ gift|folk\ allowance\ benefits\ gift|folk\ allowance\ benefit\ coupon|folk\ allowance\ benefits\ coupon|folk\ allowance\ benefit\ deal|folk\ allowance\ benefits\ deal|folk\ allowance\ benefit\ credit\ card|folk\ allowance\ benefits\ credit\ card|folk\ allowance\ benefit\ gift\ card|folk\ allowance\ benefits\ gift\ card|folk\ allowance\ benefit\ \$2000|folk\ allowance\ benefits\ \$2000|folk\ allowance\ benefit\ worth\ \$2000|folk\ allowance\ benefits\ worth\ \$2000|folk\ allowance\ benefit\ up\ to\ \$2000|folk\ allowance\ benefits\ up\ to\ \$2000|folk\ allowance\ benefit\ \$325|folk\ allowance\ benefits\ \$325|folk\ allowance\ benefit\ \$375|folk\ allowance\ benefits\ \$375|folk\ allowance\ benefit…|folk\ allowance\ benefits…|folk\ allowance\ benefit\ …|folk\ allowance\ benefits\ …|folk\ allowance\ benefit\-|folk\ allowance\ benefits\-|folk\ allowance\ benefit\ \-|folk\ allowance\ benefits\ \-|folk\ allowance\ benefit–|folk\ allowance\ benefits–|folk\ allowance\ benefit—|folk\ allowance\ benefits—|folk\ allowance\ benefit\ wallet\ for\ employees|folk\ allowance\ benefits\ wallet\ for\ employees|folk\ allowance\ benefit\ wallet\ for\ staff|folk\ allowance\ benefits\ wallet\ for\ staff|folk\ allowance\ benefit\ for\ in\-laws|folk\ allowance\ benefits\ for\ in\-laws|folk\ allowance\ benefit\ for\ stepchildren|folk\ allowance\ benefits\ for\ stepchildren|folk\ allowance\ benefit\ for\ stepkids|folk\ allowance\ benefits\ for\ stepkids|folk\ allowance\ benefit\ for\ foster\ children|folk\ allowance\ benefits\ for\ foster\ children|folk\ allowance\ benefit\ for\ adopted\ children|folk\ allowance\ benefits\ for\ adopted\ children|folk\ allowance\ benefit\ for\ godchildren|folk\ allowance\ benefits\ for\ godchildren|folk\ allowance\ benefit\ for\ grandsons|folk\ allowance\ benefits\ for\ grandsons|folk\ allowance\ benefit\ for\ granddaughters|folk\ allowance\ benefits\ for\ granddaughters|folk\ allowance\ benefit\ for\ great\-grandchildren|folk\ allowance\ benefits\ for\ great\-grandchildren|folk\ allowance\ benefit\ for\ parents\-in\-law|folk\ allowance\ benefits\ for\ parents\-in\-law|folk\ allowance\ benefit\ for\ mothers\-in\-law|folk\ allowance\ benefits\ for\ mothers\-in\-law|folk\ allowance\ benefit\ for\ fathers\-in\-law|folk\ allowance\ benefits\ for\ fathers\-in\-law|folk\ allowance\ benefit\ for\ sisters\-in\-law|folk\ allowance\ benefits\ for\ sisters\-in\-law|folk\ allowance\ benefit\ for\ brothers\-in\-law|folk\ allowance\ benefits\ for\ brothers\-in\-law|folk\ allowance\ benefit\ check|folk\ allowance\ benefits\ check|folk\ allowance\ benefit\ payout|folk\ allowance\ benefits\ payout|folk\ allowance\ benefit\ app|folk\ allowance\ benefits\ app|folk\ allowance\ benefit\ portal|folk\ allowance\ benefits\ portal|folk\ allowance\ benefit\ account|folk\ allowance\ benefits\ account|folk\ allowance\ benefit\ balance|folk\ allowance\ benefits\ balance|folk\ allowance\ benefit\ \$2500|folk\ allowance\ benefits\ \$2500|folk\ allowance\ benefit\ worth\ \$2500|folk\ allowance\ benefits\ worth\ \$2500|folk\ allowance\ benefit\ up\ to\ \$2500|folk\ allowance\ benefits\ up\ to\ \$2500|folk\ allowance\ benefit\ \$100|folk\ allowance\ benefits\ \$100|folk\ allowance\ benefit\ \$425|folk\ allowance\ benefits\ \$425|folk\ allowance\ benefit\ \$475|folk\ allowance\ benefits\ \$475|folk\ allowance\ benefit\ each\ month|folk\ allowance\ benefits\ each\ month|folk\ allowance\ benefit\ every\ month|folk\ allowance\ benefits\ every\ month|folk\ allowance\ benefit\ each\ year|folk\ allowance\ benefits\ each\ year|folk\ allowance\ benefit\ every\ year|folk\ allowance\ benefits\ every\ year|folk\ allowance\ benefit\ each\ week|folk\ allowance\ benefits\ each\ week|folk\ allowance\ benefit\ every\ week|folk\ allowance\ benefits\ every\ week|folk\ allowance\ benefit\ each\ day|folk\ allowance\ benefits\ each\ day|folk\ allowance\ benefit\ every\ day|folk\ allowance\ benefits\ every\ day|folk\ allowance\ benefit\ per\ week|folk\ allowance\ benefits\ per\ week|folk\ allowance\ benefit\ per\ day|folk\ allowance\ benefits\ per\ day|folk\ allowance\ benefit;|folk\ allowance\ benefits;|folk\ allowance\ benefit,|folk\ allowance\ benefits,|folk\ allowance\ benefit\ check\ for\ employees|folk\ allowance\ benefits\ check\ for\ employees|folk\ allowance\ benefit\ account\ for\ staff|folk\ allowance\ benefits\ account\ for\ staff|free\ folk\ allowance\ benefits\ for\ all\ staff|free\ folk\ allowance\ benefit\ for\ all\ employees|free\ folk\ allowance\ benefits\ for\ all\ employees|free\ folk\ allowance\ benefits\ for\ team|free\ folk\ allowance\ benefit\ for\ volunteers|free\ folk\ allowance\ benefits\ for\ volunteers|free\ folk\ allowance\ benefit\ for\ workers|free\ folk\ allowance\ benefits\ for\ workers|free\ folk\ allowance\ benefit\ for\ everyone|free\ folk\ allowance\ benefits\ for\ everyone|free\ folk\ allowance\ benefit\ for\ team\ members|free\ folk\ allowance\ benefits\ for\ team\ members|free\ folk\ allowance\ benefit\ for\ colleagues|free\ folk\ allowance\ benefits\ for\ colleagues|includes\ folk\ allowance\ benefit\ for\ staff|includes\ folk\ allowance\ benefits\ for\ staff|includes\ folk\ allowance\ benefit\ for\ employees|includes\ folk\ allowance\ benefits\ for\ employees|includes\ folk\ allowance\ benefit\ for\ all\ staff|includes\ folk\ allowance\ benefits\ for\ all\ staff|includes\ folk\ allowance\ benefit\ for\ all\ employees|includes\ folk\ allowance\ benefits\ for\ all\ employees|includes\ folk\ allowance\ benefit\ for\ team|includes\ folk\ allowance\ benefits\ for\ team|includes\ folk\ allowance\ benefit\ for\ volunteers|includes\ folk\ allowance\ benefits\ for\ volunteers|includes\ folk\ allowance\ benefit\ for\ workers|includes\ folk\ allowance\ benefits\ for\ workers|includes\ folk\ allowance\ benefit\ for\ everyone|includes\ folk\ allowance\ benefits\ for\ everyone|includes\ folk\ allowance\ benefit\ for\ team\ members|includes\ folk\ allowance\ benefits\ for\ team\ members|includes\ folk\ allowance\ benefit\ for\ colleagues|includes\ folk\ allowance\ benefits\ for\ colleagues|with\ folk\ allowance\ benefit\ for\ staff|with\ folk\ allowance\ benefits\ for\ staff|with\ folk\ allowance\ benefit\ for\ employees|with\ folk\ allowance\ benefits\ for\ employees|with\ folk\ allowance\ benefit\ for\ all\ staff|with\ folk\ allowance\ benefits\ for\ all\ staff|with\ folk\ allowance\ benefit\ for\ all\ employees|with\ folk\ allowance\ benefits\ for\ all\ employees|with\ folk\ allowance\ benefit\ for\ team|with\ folk\ allowance\ benefits\ for\ team|with\ folk\ allowance\ benefit\ for\ volunteers|with\ folk\ allowance\ benefits\ for\ volunteers|with\ folk\ allowance\ benefit\ for\ workers|with\ folk\ allowance\ benefits\ for\ workers|with\ folk\ allowance\ benefit\ for\ everyone|with\ folk\ allowance\ benefits\ for\ everyone|with\ folk\ allowance\ benefit\ for\ team\ members|with\ folk\ allowance\ benefits\ for\ team\ members|with\ folk\ allowance\ benefit\ for\ colleagues|with\ folk\ allowance\ benefits\ for\ colleagues|our\ folk\ allowance\ benefits\ for\ employees|our\ folk\ allowance\ benefit\ for\ all\ staff|our\ folk\ allowance\ benefits\ for\ all\ staff|our\ folk\ allowance\ benefit\ for\ all\ employees|our\ folk\ allowance\ benefits\ for\ all\ employees|our\ folk\ allowance\ benefits\ for\ team|our\ folk\ allowance\ benefit\ for\ volunteers|our\ folk\ allowance\ benefits\ for\ volunteers|our\ folk\ allowance\ benefit\ for\ workers|our\ folk\ allowance\ benefits\ for\ workers|our\ folk\ allowance\ benefit\ for\ everyone|our\ folk\ allowance\ benefits\ for\ everyone|our\ folk\ allowance\ benefit\ for\ team\ members|our\ folk\ allowance\ benefits\ for\ team\ members|our\ folk\ allowance\ benefit\ for\ colleagues|our\ folk\ allowance\ benefits\ for\ colleagues|your\ folk\ allowance\ benefits\ for\ staff|your\ folk\ allowance\ benefit\ for\ employees|your\ folk\ allowance\ benefits\ for\ employees|your\ folk\ allowance\ benefit\ for\ all\ staff|your\ folk\ allowance\ benefits\ for\ all\ staff|your\ folk\ allowance\ benefit\ for\ all\ employees|your\ folk\ allowance\ benefits\ for\ all\ employees|your\ folk\ allowance\ benefit\ for\ team|your\ folk\ allowance\ benefits\ for\ team|your\ folk\ allowance\ benefit\ for\ volunteers|your\ folk\ allowance\ benefits\ for\ volunteers|your\ folk\ allowance\ benefit\ for\ workers|your\ folk\ allowance\ benefits\ for\ workers|your\ folk\ allowance\ benefit\ for\ everyone|your\ folk\ allowance\ benefits\ for\ everyone|your\ folk\ allowance\ benefit\ for\ team\ members|your\ folk\ allowance\ benefits\ for\ team\ members|your\ folk\ allowance\ benefit\ for\ colleagues|your\ folk\ allowance\ benefits\ for\ colleagues|folk\ allowance\ benefit\ for\ widows|folk\ allowance\ benefits\ for\ widows|folk\ allowance\ benefit\ for\ widowers|folk\ allowance\ benefits\ for\ widowers|folk\ allowance\ benefit\ for\ orphans|folk\ allowance\ benefits\ for\ orphans|folk\ allowance\ benefit\ for\ foster\ parents|folk\ allowance\ benefits\ for\ foster\ parents|folk\ allowance\ benefit\ for\ single\ parents|folk\ allowance\ benefits\ for\ single\ parents|folk\ allowance\ benefit\ for\ new\ parents|folk\ allowance\ benefits\ for\ new\ parents|folk\ allowance\ benefit\ for\ expecting\ mothers|folk\ allowance\ benefits\ for\ expecting\ mothers|folk\ allowance\ benefit\ for\ pregnant\ women|folk\ allowance\ benefits\ for\ pregnant\ women|folk\ allowance\ benefit\ helpline|folk\ allowance\ benefits\ helpline|folk\ allowance\ benefit\ hotline|folk\ allowance\ benefits\ hotline|folk\ allowance\ benefit\ center|folk\ allowance\ benefits\ center|folk\ allowance\ benefit\ centre|folk\ allowance\ benefits\ centre|folk\ allowance\ benefit\ office|folk\ allowance\ benefits\ office|folk\ allowance\ benefit\ desk|folk\ allowance\ benefits\ desk|folk\ allowance\ benefit\ line|folk\ allowance\ benefits\ line|folk\ allowance\ benefit\ \$3000|folk\ allowance\ benefits\ \$3000|folk\ allowance\ benefit\ worth\ \$3000|folk\ allowance\ benefits\ worth\ \$3000|folk\ allowance\ benefit\ up\ to\ \$3000|folk\ allowance\ benefits\ up\ to\ \$3000|folk\ allowance\ benefit\ \$525|folk\ allowance\ benefits\ \$525|folk\ allowance\ benefit\ \$575|folk\ allowance\ benefits\ \$575|folk\ allowance\ benefit\ twice\ a\ month|folk\ allowance\ benefits\ twice\ a\ month|folk\ allowance\ benefit\ twice\ a\ year|folk\ allowance\ benefits\ twice\ a\ year|folk\ allowance\ benefit\ once\ a\ month|folk\ allowance\ benefits\ once\ a\ month|folk\ allowance\ benefit\ once\ a\ year|folk\ allowance\ benefits\ once\ a\ year|folk\ allowance\ benefit\.\.|folk\ allowance\ benefits\.\.|free\ folk\-allowance\ benefit|free\ folk\-allowance\ benefits|includes\ folk\-allowance\ benefit|includes\ folk\-allowance\ benefits|with\ folk\-allowance\ benefit|with\ folk\-allowance\ benefits|our\ folk\-allowance\ benefit|our\ folk\-allowance\ benefits|your\ folk\-allowance\ benefit|your\ folk\-allowance\ benefits|a\ folk\-allowance\ benefits|the\ folk\-allowance\ benefit|monthly\ folk\-allowance\ benefit|monthly\ folk\-allowance\ benefits|annual\ folk\-allowance\ benefit|annual\ folk\-allowance\ benefits|generous\ folk\-allowance\ benefit|generous\ folk\-allowance\ benefits|paid\ folk\-allowance\ benefit|paid\ folk\-allowance\ benefits|folk\-allowance\ benefits\ for\ employees|folk\-allowance\ benefits\ for\ all\ staff|folk\-allowance\ benefits\ for\ all\ employees|folk\-allowance\ benefits\ for\ team|folk\-allowance\ benefit\ for\ volunteers|folk\-allowance\ benefits\ for\ volunteers|folk\-allowance\ benefit\ for\ workers|folk\-allowance\ benefits\ for\ workers|folk\-allowance\ benefit\ for\ everyone|folk\-allowance\ benefits\ for\ everyone|folk\-allowance\ benefit\ for\ team\ members|folk\-allowance\ benefits\ for\ team\ members|folk\-allowance\ benefit\ for\ colleagues|folk\-allowance\ benefits\ for\ colleagues|folk\-allowance\ benefit\ for\ contractors|folk\-allowance\ benefits\ for\ contractors|folk\-allowance\ benefit\ for\ interns|folk\-allowance\ benefits\ for\ interns|folk\-allowance\ benefit\ package|folk\-allowance\ benefits\ package|folk\-allowance\ benefit\ scheme|folk\-allowance\ benefits\ scheme|folk\-allowance\ benefit\ policy|folk\-allowance\ benefits\ policy|folk\-allowance\ benefit\ perk|folk\-allowance\ benefits\ perk|folk\-allowance\ benefit\ options|folk\-allowance\ benefits\ options|folk\ allowance\ benefit\ \$3500|folk\ allowance\ benefits\ \$3500|folk\ allowance\ benefit\ worth\ \$3500|folk\ allowance\ benefits\ worth\ \$3500|folk\ allowance\ benefit\ up\ to\ \$3500|folk\ allowance\ benefits\ up\ to\ \$3500|folk\ allowance\ benefit\ \$625|folk\ allowance\ benefits\ \$625|folk\ allowance\ benefit\ \$675|folk\ allowance\ benefits\ \$675|folk\ allowance\ benefit\ for\ stepparents|folk\ allowance\ benefits\ for\ stepparents|folk\ allowance\ benefit\ for\ stepmothers|folk\ allowance\ benefits\ for\ stepmothers|folk\ allowance\ benefit\ for\ stepfathers|folk\ allowance\ benefits\ for\ stepfathers|folk\ allowance\ benefit\ for\ godparents|folk\ allowance\ benefits\ for\ godparents|folk\ allowance\ benefit\ for\ godmothers|folk\ allowance\ benefits\ for\ godmothers|folk\ allowance\ benefit\ for\ godfathers|folk\ allowance\ benefits\ for\ godfathers|folk\ allowance\ benefit\ for\ boyfriends|folk\ allowance\ benefits\ for\ boyfriends|folk\ allowance\ benefit\ for\ girlfriends|folk\ allowance\ benefits\ for\ girlfriends|folk\ allowance\ benefit\ marketplace|folk\ allowance\ benefits\ marketplace|folk\ allowance\ benefit\ store|folk\ allowance\ benefits\ store|folk\ allowance\ benefit\ shop|folk\ allowance\ benefits\ shop|folk\ allowance\ benefit\ catalog|folk\ allowance\ benefits\ catalog|folk\ allowance\ benefit\ catalogue|folk\ allowance\ benefits\ catalogue|folk\ allowance\ benefit\ directory|folk\ allowance\ benefits\ directory|folk\ allowance\ benefit\ guide|folk\ allowance\ benefits\ guide|folk\ allowance\ benefit\ handbook|folk\ allowance\ benefits\ handbook|folk\ allowance\ benefit\ every\ other\ month|folk\ allowance\ benefits\ every\ other\ month|folk\ allowance\ benefit\ every\ other\ year|folk\ allowance\ benefits\ every\ other\ year|folk\ allowance\ benefit\ every\ other\ week|folk\ allowance\ benefits\ every\ other\ week|folk\ allowance\ benefit\ twice\ weekly|folk\ allowance\ benefits\ twice\ weekly|folk\ allowance\ benefit\ twice\ monthly|folk\ allowance\ benefits\ twice\ monthly|folk\ allowance\ benefit\ twice\ yearly|folk\ allowance\ benefits\ twice\ yearly|folk\ allowance\ benefit\ once\ weekly|folk\ allowance\ benefits\ once\ weekly|folk\ allowance\ benefits\.\.\.|"folk\ allowance\ benefit"|"folk\ allowance\ benefits"|'folk\ allowance\ benefit'|'folk\ allowance\ benefits'|“folk\ allowance\ benefit”|“folk\ allowance\ benefits”|‘folk\ allowance\ benefit’|‘folk\ allowance\ benefits’|\[folk\ allowance\ benefit\]|\[folk\ allowance\ benefits\]|\{folk\ allowance\ benefit\}|\{folk\ allowance\ benefits\}|«folk\ allowance\ benefit»|«folk\ allowance\ benefits»|\(folk\ allowance\ benefit|\(folk\ allowance\ benefits|\[folk\ allowance\ benefit|\[folk\ allowance\ benefits|folk​\ allowance\ benefit|folk​\ allowance\ benefits|folk\ allowance\ bene​fit|folk\ allowance\ bene​fits|folk‌\ allowance\ benefit|folk‌\ allowance\ benefits|folk\ allowance\ bene‌fit|folk\ allowance\ bene‌fits|folk‍\ allowance\ benefit|folk‍\ allowance\ benefits|folk\ allowance\ bene‍fit|folk\ allowance\ bene‍fits|folk­\ allowance\ benefit|folk­\ allowance\ benefits|folk\ allowance\ bene­fit|folk\ allowance\ bene­fits|folk⁠\ allowance\ benefit|folk⁠\ allowance\ benefits|folk\ allowance\ bene⁠fit|folk\ allowance\ bene⁠fits|folk﻿\ allowance\ benefit|folk﻿\ allowance\ benefits|folk\ allowance\ bene﻿fit|folk\ allowance\ bene﻿fits|folk\ allowance\ benefit\ \&\ perks|folk\ allowance\ benefits\ \&\ perks|folk\ allowance\ benefit\ \+\ perks|folk\ allowance\ benefits\ \+\ perks|folk\ allowance\ benefit\ \&\ benefits|folk\ allowance\ benefits\ \&\ benefits|folk\ allowance\ benefit\ \+\ benefits|folk\ allowance\ benefits\ \+\ benefits|folk\ allowance\ benefit\ \&\ extras|folk\ allowance\ benefits\ \&\ extras|folk\ allowance\ benefit\ \+\ extras|folk\ allowance\ benefits\ \+\ extras|plus\ folk\ allowance\ benefit|plus\ folk\ allowance\ benefits|plus\ folk\ allowance\ benefit\ program|plus\ folk\ allowance\ benefits\ program|also\ folk\ allowance\ benefit|also\ folk\ allowance\ benefits|also\ folk\ allowance\ benefit\ program|also\ folk\ allowance\ benefits\ program|our\ folk\ allowance\ benefit\ scheme|our\ folk\ allowance\ benefits\ scheme|our\ folk\ allowance\ benefit\ perk|our\ folk\ allowance\ benefits\ perk|your\ folk\ allowance\ benefits\ program|your\ folk\ allowance\ benefits\ plan|your\ folk\ allowance\ benefit\ package|your\ folk\ allowance\ benefits\ package|your\ folk\ allowance\ benefit\ scheme|your\ folk\ allowance\ benefits\ scheme|your\ folk\ allowance\ benefit\ perk|your\ folk\ allowance\ benefits\ perk|the\ folk\ allowance\ benefits\ program|the\ folk\ allowance\ benefits\ scheme|the\ folk\ allowance\ benefits\ perk|a\ folk\ allowance\ benefits\ scheme|a\ folk\ allowance\ benefits\ perk|free\ folk\ allowance\ benefit\ package|free\ folk\ allowance\ benefits\ package|free\ folk\ allowance\ benefit\ scheme|free\ folk\ allowance\ benefits\ scheme|free\ folk\ allowance\ benefit\ perk|free\ folk\ allowance\ benefits\ perk|staff\ folk\ allowance\ benefits\ program|staff\ folk\ allowance\ benefit\ plan|staff\ folk\ allowance\ benefits\ plan|staff\ folk\ allowance\ benefit\ package|staff\ folk\ allowance\ benefits\ package|staff\ folk\ allowance\ benefit\ scheme|staff\ folk\ allowance\ benefits\ scheme|staff\ folk\ allowance\ benefit\ perk|staff\ folk\ allowance\ benefits\ perk|employee\ folk\ allowance\ benefits\ plan|employee\ folk\ allowance\ benefit\ package|employee\ folk\ allowance\ benefits\ package|employee\ folk\ allowance\ benefit\ scheme|employee\ folk\ allowance\ benefits\ scheme|employee\ folk\ allowance\ benefit\ perk|employee\ folk\ allowance\ benefits\ perk|monthly\ folk\ allowance\ benefit\ scheme|monthly\ folk\ allowance\ benefits\ scheme|monthly\ folk\ allowance\ benefit\ perk|monthly\ folk\ allowance\ benefits\ perk|annual\ folk\ allowance\ benefits\ program|annual\ folk\ allowance\ benefits\ plan|annual\ folk\ allowance\ benefits\ package|annual\ folk\ allowance\ benefit\ scheme|annual\ folk\ allowance\ benefits\ scheme|annual\ folk\ allowance\ benefit\ perk|annual\ folk\ allowance\ benefits\ perk|generous\ folk\ allowance\ benefits\ plan|generous\ folk\ allowance\ benefits\ package|generous\ folk\ allowance\ benefit\ scheme|generous\ folk\ allowance\ benefits\ scheme|generous\ folk\ allowance\ benefit\ perk|generous\ folk\ allowance\ benefits\ perk|paid\ folk\ allowance\ benefit\ program|paid\ folk\ allowance\ benefits\ program|paid\ folk\ allowance\ benefit\ plan|paid\ folk\ allowance\ benefits\ plan|paid\ folk\ allowance\ benefit\ package|paid\ folk\ allowance\ benefits\ package|paid\ folk\ allowance\ benefit\ scheme|paid\ folk\ allowance\ benefits\ scheme|paid\ folk\ allowance\ benefit\ perk|paid\ folk\ allowance\ benefits\ perk|includes\ folk\ allowance\ benefits\ program|includes\ folk\ allowance\ benefit\ plan|includes\ folk\ allowance\ benefits\ plan|includes\ folk\ allowance\ benefit\ package|includes\ folk\ allowance\ benefits\ package|includes\ folk\ allowance\ benefit\ scheme|includes\ folk\ allowance\ benefits\ scheme|includes\ folk\ allowance\ benefit\ perk|includes\ folk\ allowance\ benefits\ perk|with\ folk\ allowance\ benefit\ program|with\ folk\ allowance\ benefits\ program|with\ folk\ allowance\ benefit\ plan|with\ folk\ allowance\ benefits\ plan|with\ folk\ allowance\ benefit\ package|with\ folk\ allowance\ benefits\ package|with\ folk\ allowance\ benefit\ scheme|with\ folk\ allowance\ benefits\ scheme|with\ folk\ allowance\ benefit\ perk|with\ folk\ allowance\ benefits\ perk|folk\ allowance\ benefit\ for\ fiances|folk\ allowance\ benefits\ for\ fiances|folk\ allowance\ benefit\ for\ fiancees|folk\ allowance\ benefits\ for\ fiancees|folk\ allowance\ benefit\ for\ roommates|folk\ allowance\ benefits\ for\ roommates|folk\ allowance\ benefit\ for\ housemates|folk\ allowance\ benefits\ for\ housemates|folk\ allowance\ benefit\ for\ neighbors|folk\ allowance\ benefits\ for\ neighbors|folk\ allowance\ benefit\ for\ neighbours|folk\ allowance\ benefits\ for\ neighbours|folk\ allowance\ benefit\ for\ guests|folk\ allowance\ benefits\ for\ guests|folk\ allowance\ benefit\ for\ visitors|folk\ allowance\ benefits\ for\ visitors|folk\ allowance\ benefit\ lounge|folk\ allowance\ benefits\ lounge|folk\ allowance\ benefit\ room|folk\ allowance\ benefits\ room|folk\ allowance\ benefit\ space|folk\ allowance\ benefits\ space|folk\ allowance\ benefit\ area|folk\ allowance\ benefits\ area|folk\ allowance\ benefit\ zone|folk\ allowance\ benefits\ zone|folk\ allowance\ benefit\ corner|folk\ allowance\ benefits\ corner|folk\ allowance\ benefit\ hub|folk\ allowance\ benefits\ hub|folk\ allowance\ benefit\ club|folk\ allowance\ benefits\ club|folk\ allowance\ benefit\ \$4000|folk\ allowance\ benefits\ \$4000|folk\ allowance\ benefit\ worth\ \$4000|folk\ allowance\ benefits\ worth\ \$4000|folk\ allowance\ benefit\ up\ to\ \$4000|folk\ allowance\ benefits\ up\ to\ \$4000|folk\ allowance\ benefit\ \$725|folk\ allowance\ benefits\ \$725|folk\ allowance\ benefit\ \$775|folk\ allowance\ benefits\ \$775|folk\ allowance\ benefit\ every\ fortnight|folk\ allowance\ benefits\ every\ fortnight|folk\ allowance\ benefit\ fortnightly|folk\ allowance\ benefits\ fortnightly|folk\ allowance\ benefit\ biweekly|folk\ allowance\ benefits\ biweekly|folk\ allowance\ benefit\ every\ two\ weeks|folk\ allowance\ benefits\ every\ two\ weeks|folk\ allowance\ benefit\ every\ two\ months|folk\ allowance\ benefits\ every\ two\ months|folk\ allowance\ benefit\~|folk\ allowance\ benefits\~|folk\ allowance\ benefit\*|folk\ allowance\ benefits\*|folk\ allowance\ benefit\ for\ landlords|folk\ allowance\ benefits\ for\ landlords|folk\ allowance\ benefit\ for\ landladies|folk\ allowance\ benefits\ for\ landladies|folk\ allowance\ benefit\ for\ tenants|folk\ allowance\ benefits\ for\ tenants|folk\ allowance\ benefit\ for\ renters|folk\ allowance\ benefits\ for\ renters|folk\ allowance\ benefit\ for\ homeowners|folk\ allowance\ benefits\ for\ homeowners|folk\ allowance\ benefit\ for\ residents|folk\ allowance\ benefits\ for\ residents|folk\ allowance\ benefit\ for\ occupants|folk\ allowance\ benefits\ for\ occupants|folk\ allowance\ benefit\ for\ dwellers|folk\ allowance\ benefits\ for\ dwellers|folk\ allowance\ benefit\ for\ lodgers|folk\ allowance\ benefits\ for\ lodgers|folk\ allowance\ benefit\ for\ boarders|folk\ allowance\ benefits\ for\ boarders|folk\ allowance\ benefit\ arena|folk\ allowance\ benefits\ arena|folk\ allowance\ benefit\ stadium|folk\ allowance\ benefits\ stadium|folk\ allowance\ benefit\ venue|folk\ allowance\ benefits\ venue|folk\ allowance\ benefit\ campus|folk\ allowance\ benefits\ campus|folk\ allowance\ benefit\ facility|folk\ allowance\ benefits\ facility|folk\ allowance\ benefit\ complex|folk\ allowance\ benefits\ complex|folk\ allowance\ benefit\ pavilion|folk\ allowance\ benefits\ pavilion|folk\ allowance\ benefit\ terrace|folk\ allowance\ benefits\ terrace|folk\ allowance\ benefit\ balcony|folk\ allowance\ benefits\ balcony|folk\ allowance\ benefit\ deck|folk\ allowance\ benefits\ deck|folk\ allowance\ benefit\ patio|folk\ allowance\ benefits\ patio|folk\ allowance\ benefit\ \$4500|folk\ allowance\ benefits\ \$4500|folk\ allowance\ benefit\ worth\ \$4500|folk\ allowance\ benefits\ worth\ \$4500|folk\ allowance\ benefit\ up\ to\ \$4500|folk\ allowance\ benefits\ up\ to\ \$4500|folk\ allowance\ benefit\ \$825|folk\ allowance\ benefits\ \$825|folk\ allowance\ benefit\ \$875|folk\ allowance\ benefits\ \$875|folk\ allowance\ benefit\ each\ quarter|folk\ allowance\ benefits\ each\ quarter|folk\ allowance\ benefit\ per\ quarter|folk\ allowance\ benefits\ per\ quarter|folk\ allowance\ benefit\ every\ semester|folk\ allowance\ benefits\ every\ semester|folk\ allowance\ benefit\ each\ semester|folk\ allowance\ benefits\ each\ semester|folk\ allowance\ benefit\ per\ semester|folk\ allowance\ benefits\ per\ semester|folk\ allowance\ benefit\ every\ trimester|folk\ allowance\ benefits\ every\ trimester|folk\ allowance\ benefit\^|folk\ allowance\ benefits\^|folk\ allowance\ benefit\#|folk\ allowance\ benefits\#|folk\ allowance\ benefit@|folk\ allowance\ benefits@|•folk\ allowance\ benefit|•folk\ allowance\ benefits|\*\ folk\ allowance\ benefit|\*\ folk\ allowance\ benefits|>\ folk\ allowance\ benefit|>\ folk\ allowance\ benefits|—\ folk\ allowance\ benefit|—\ folk\ allowance\ benefits|–\ folk\ allowance\ benefit|–\ folk\ allowance\ benefits|enjoy\ folk\ allowance\ benefit|enjoy\ folk\ allowance\ benefits|enjoy\ folk\ allowance\ benefit\ program|enjoy\ folk\ allowance\ benefits\ program|get\ folk\ allowance\ benefit|get\ folk\ allowance\ benefits|get\ folk\ allowance\ benefit\ program|get\ folk\ allowance\ benefits\ program|receive\ folk\ allowance\ benefit|receive\ folk\ allowance\ benefits|receive\ folk\ allowance\ benefit\ program|receive\ folk\ allowance\ benefits\ program|offering\ folk\ allowance\ benefit|offering\ folk\ allowance\ benefits|offering\ folk\ allowance\ benefit\ program|offering\ folk\ allowance\ benefits\ program|providing\ folk\ allowance\ benefit|providing\ folk\ allowance\ benefits|providing\ folk\ allowance\ benefit\ program|providing\ folk\ allowance\ benefits\ program|featuring\ folk\ allowance\ benefit|featuring\ folk\ allowance\ benefits|featuring\ folk\ allowance\ benefit\ program|featuring\ folk\ allowance\ benefits\ program|folk\ allowance\ benefit\ \&\ rewards|folk\ allowance\ benefits\ \&\ rewards|folk\ allowance\ benefit\ \+\ rewards|folk\ allowance\ benefits\ \+\ rewards|folk\ allowance\ benefit\ \&\ savings|folk\ allowance\ benefits\ \&\ savings|folk\ allowance\ benefit\ \+\ savings|folk\ allowance\ benefits\ \+\ savings|folk\ allowance\ benefit\ \&\ discounts|folk\ allowance\ benefits\ \&\ discounts|folk\ allowance\ benefit\ \+\ discounts|folk\ allowance\ benefits\ \+\ discounts|‹folk\ allowance\ benefit›|‹folk\ allowance\ benefits›|„folk\ allowance\ benefit“|„folk\ allowance\ benefits“|〈folk\ allowance\ benefit〉|〈folk\ allowance\ benefits〉|​folk\ allowance\ benefit|​folk\ allowance\ benefits|folk\ allowance\ benefit​|folk\ allowance\ benefits​|⁠folk\ allowance\ benefit|⁠folk\ allowance\ benefits|folk\ allowance\ benefit⁠|folk\ allowance\ benefits⁠|﻿folk\ allowance\ benefit|﻿folk\ allowance\ benefits|folk\ allowance\ benefit﻿|folk\ allowance\ benefits﻿|great\ folk\ allowance\ benefit|great\ folk\ allowance\ benefits|great\ folk\ allowance\ benefit\ program|discounted\ folk\ allowance\ benefit|discounted\ folk\ allowance\ benefits|discounted\ folk\ allowance\ benefit\ program|employer\-paid\ folk\ allowance\ benefit|employer\-paid\ folk\ allowance\ benefits|employer\-paid\ folk\ allowance\ benefit\ program|company\-paid\ folk\ allowance\ benefit|company\-paid\ folk\ allowance\ benefits|company\-paid\ folk\ allowance\ benefit\ program|exclusive\ folk\ allowance\ benefit|exclusive\ folk\ allowance\ benefits|exclusive\ folk\ allowance\ benefit\ program|premium\ folk\ allowance\ benefit|premium\ folk\ allowance\ benefits|premium\ folk\ allowance\ benefit\ program|folk\ allowance\ benefit\ after\ probation|folk\ allowance\ benefits\ after\ probation|folk\ allowance\ benefit\ for\ part\-time\ employees|folk\ allowance\ benefits\ for\ part\-time\ employees|folk\ allowance\ benefit\ for\ full\-time\ employees|folk\ allowance\ benefits\ for\ full\-time\ employees|folk\ allowance\ benefit\?\?|folk\ allowance\ benefits\?\?|folk\ allowance\ benefits!\?|folk\ allowance\ benefit\ for\ customers|folk\ allowance\ benefits\ for\ customers|folk\ allowance\ benefit\ for\ clients|folk\ allowance\ benefits\ for\ clients|folk\ allowance\ benefits\ for\ members|folk\ allowance\ benefit\ for\ subscribers|folk\ allowance\ benefits\ for\ subscribers|folk\ allowance\ benefit\ for\ patrons|folk\ allowance\ benefits\ for\ patrons|folk\ allowance\ benefit\ for\ shoppers|folk\ allowance\ benefits\ for\ shoppers|folk\ allowance\ benefit\ for\ buyers|folk\ allowance\ benefits\ for\ buyers|folk\ allowance\ benefit\ for\ users|folk\ allowance\ benefits\ for\ users|folk\ allowance\ benefit\ studio|folk\ allowance\ benefits\ studio|folk\ allowance\ benefit\ gymnasium|folk\ allowance\ benefits\ gymnasium|folk\ allowance\ benefit\ courtyard|folk\ allowance\ benefits\ courtyard|folk\ allowance\ benefit\ garden|folk\ allowance\ benefits\ garden|folk\ allowance\ benefit\ rooftop|folk\ allowance\ benefits\ rooftop|folk\ allowance\ benefit\ clubhouse|folk\ allowance\ benefits\ clubhouse|folk\ allowance\ benefit\ lodge|folk\ allowance\ benefits\ lodge|folk\ allowance\ benefit\ resort|folk\ allowance\ benefits\ resort|folk\ allowance\ benefit\ \$5000|folk\ allowance\ benefits\ \$5000|folk\ allowance\ benefit\ worth\ \$5000|folk\ allowance\ benefits\ worth\ \$5000|folk\ allowance\ benefit\ up\ to\ \$5000|folk\ allowance\ benefits\ up\ to\ \$5000|folk\ allowance\ benefit\ \$925|folk\ allowance\ benefits\ \$925|folk\ allowance\ benefit\ \$975|folk\ allowance\ benefits\ \$975|folk\ allowance\ benefit\ per\ annum|folk\ allowance\ benefits\ per\ annum|folk\ allowance\ benefit\ each\ trimester|folk\ allowance\ benefits\ each\ trimester|folk\ allowance\ benefit\ per\ trimester|folk\ allowance\ benefits\ per\ trimester|folk\ allowance\ benefit\ every\ academic\ year|folk\ allowance\ benefits\ every\ academic\ year|folk\ allowance\ benefit\ each\ academic\ year|folk\ allowance\ benefits\ each\ academic\ year|claim\ folk\ allowance\ benefit|claim\ folk\ allowance\ benefits|redeem\ folk\ allowance\ benefit|redeem\ folk\ allowance\ benefits|unlock\ folk\ allowance\ benefit|unlock\ folk\ allowance\ benefits|access\ folk\ allowance\ benefit|access\ folk\ allowance\ benefits|explore\ folk\ allowance\ benefit|explore\ folk\ allowance\ benefits|discover\ folk\ allowance\ benefit|discover\ folk\ allowance\ benefits|folk\ allowance\ benefit\ \&\ bonuses|folk\ allowance\ benefits\ \&\ bonuses|folk\ allowance\ benefit\ \+\ bonuses|folk\ allowance\ benefits\ \+\ bonuses|folk\ allowance\ benefit\ \&\ offers|folk\ allowance\ benefits\ \&\ offers|folk\ allowance\ benefit\ \+\ offers|folk\ allowance\ benefits\ \+\ offers|folk\ allowance\ benefit\ \&\ deals|folk\ allowance\ benefits\ \&\ deals|folk\ allowance\ benefit\ \+\ deals|folk\ allowance\ benefits\ \+\ deals|《folk\ allowance\ benefit》|《folk\ allowance\ benefits》|「folk\ allowance\ benefit」|「folk\ allowance\ benefits」|【folk\ allowance\ benefit】|【folk\ allowance\ benefits】|folk\ allowance\ benefit%|folk\ allowance\ benefits%|amazing\ folk\ allowance\ benefit|amazing\ folk\ allowance\ benefits|amazing\ folk\ allowance\ benefit\ program|wonderful\ folk\ allowance\ benefit|wonderful\ folk\ allowance\ benefits|wonderful\ folk\ allowance\ benefit\ program|outstanding\ folk\ allowance\ benefit|outstanding\ folk\ allowance\ benefits|outstanding\ folk\ allowance\ benefit\ program|exceptional\ folk\ allowance\ benefit|exceptional\ folk\ allowance\ benefits|exceptional\ folk\ allowance\ benefit\ program|special\ folk\ allowance\ benefit|special\ folk\ allowance\ benefits|special\ folk\ allowance\ benefit\ program|unique\ folk\ allowance\ benefit|unique\ folk\ allowance\ benefits|unique\ folk\ allowance\ benefit\ program|\$200\ folk\ allowance\ benefit|\$200\ folk\ allowance\ benefits|\$500\ folk\ allowance\ benefit|\$500\ folk\ allowance\ benefits|folk\ allowance\ benefit\ up\ to\ \$500|folk\ allowance\ benefits\ up\ to\ \$500|folk\ allowance\ benefit\ on\ fridays|folk\ allowance\ benefits\ on\ fridays|folk\ allowance\ benefit\ on\ weekends|folk\ allowance\ benefits\ on\ weekends|folk\ allowance\ benefit\ every\ friday|folk\ allowance\ benefit\ each\ friday|folk\ allowance\ benefit\ for\ athletes|folk\ allowance\ benefits\ for\ athletes|folk\ allowance\ benefit\ for\ players|folk\ allowance\ benefits\ for\ players|folk\ allowance\ benefit\ for\ coaches|folk\ allowance\ benefits\ for\ coaches|folk\ allowance\ benefit\ for\ referees|folk\ allowance\ benefits\ for\ referees|folk\ allowance\ benefit\ for\ spectators|folk\ allowance\ benefits\ for\ spectators|folk\ allowance\ benefit\ for\ fans|folk\ allowance\ benefits\ for\ fans|folk\ allowance\ benefit\ for\ supporters|folk\ allowance\ benefits\ for\ supporters|folk\ allowance\ benefit\ field|folk\ allowance\ benefits\ field|folk\ allowance\ benefit\ court|folk\ allowance\ benefits\ court|folk\ allowance\ benefit\ pitch|folk\ allowance\ benefits\ pitch|folk\ allowance\ benefit\ rink|folk\ allowance\ benefits\ rink|folk\ allowance\ benefit\ pool|folk\ allowance\ benefits\ pool|folk\ allowance\ benefit\ track|folk\ allowance\ benefits\ track|folk\ allowance\ benefit\ trail|folk\ allowance\ benefits\ trail|folk\ allowance\ benefit\ beach|folk\ allowance\ benefits\ beach|folk\ allowance\ benefit\ \$5500|folk\ allowance\ benefits\ \$5500|folk\ allowance\ benefit\ worth\ \$5500|folk\ allowance\ benefits\ worth\ \$5500|folk\ allowance\ benefit\ up\ to\ \$5500|folk\ allowance\ benefits\ up\ to\ \$5500|folk\ allowance\ benefit\ \$1025|folk\ allowance\ benefits\ \$1025|folk\ allowance\ benefit\ \$1075|folk\ allowance\ benefits\ \$1075|folk\ allowance\ benefit\ each\ season|folk\ allowance\ benefits\ each\ season|folk\ allowance\ benefit\ per\ season|folk\ allowance\ benefits\ per\ season|folk\ allowance\ benefit\ every\ term|folk\ allowance\ benefits\ every\ term|folk\ allowance\ benefit\ each\ term|folk\ allowance\ benefits\ each\ term|folk\ allowance\ benefit\ per\ term|folk\ allowance\ benefits\ per\ term|join\ folk\ allowance\ benefit|join\ folk\ allowance\ benefits|try\ folk\ allowance\ benefit|try\ folk\ allowance\ benefits|book\ folk\ allowance\ benefit|book\ folk\ allowance\ benefits|reserve\ folk\ allowance\ benefit|reserve\ folk\ allowance\ benefits|schedule\ folk\ allowance\ benefit|schedule\ folk\ allowance\ benefits|attend\ folk\ allowance\ benefit|attend\ folk\ allowance\ benefits|folk\ allowance\ benefit\ \&\ prizes|folk\ allowance\ benefits\ \&\ prizes|folk\ allowance\ benefit\ \+\ prizes|folk\ allowance\ benefits\ \+\ prizes|folk\ allowance\ benefit\ \&\ gifts|folk\ allowance\ benefits\ \&\ gifts|folk\ allowance\ benefit\ \+\ gifts|folk\ allowance\ benefits\ \+\ gifts|folk\ allowance\ benefit\ \&\ treats|folk\ allowance\ benefits\ \&\ treats|folk\ allowance\ benefit\ \+\ treats|folk\ allowance\ benefits\ \+\ treats|〔folk\ allowance\ benefit〕|〔folk\ allowance\ benefits〕|『folk\ allowance\ benefit』|『folk\ allowance\ benefits』|folk\ allowance\ benefit_|folk\ allowance\ benefits_|folk\ allowance\ benefit>|folk\ allowance\ benefits>|our\ weekly\ folk\ allowance\ benefit|our\ weekly\ folk\ allowance\ benefits|our\ monthly\ folk\ allowance\ benefit|our\ monthly\ folk\ allowance\ benefits|folk\ allowance\ benefits\ of\ \$75|weekly\ folk\ allowance\ benefits\ package|folk\ allowance\ benefit\ for\ casual\ staff|folk\ allowance\ benefits\ for\ casual\ staff|folk\ allowance\ benefit\ for\ agency\ staff|folk\ allowance\ benefits\ for\ agency\ staff|folk\ allowance\ benefit\ for\ associates|folk\ allowance\ benefits\ for\ associates|folk\ allowance\ benefit\ for\ consultants|folk\ allowance\ benefits\ for\ consultants|folk\ allowance\ benefit\ for\ bar\ staff|folk\ allowance\ benefits\ for\ bar\ staff|folk\ allowance\ benefit\ for\ leadership|folk\ allowance\ benefits\ for\ leadership|folk\ allowance\ benefit\ for\ supervisors|folk\ allowance\ benefits\ for\ supervisors|folk\ allowance\ benefit\ of\ 200\ dollars|folk\ allowance\ benefits\ of\ 200\ dollars|folk\ allowance\ benefit\ for\ employees\ only|folk\ allowance\ benefits\ for\ employees\ only|folk\ allowance\ benefit\ up\ to\ \$50|folk\ allowance\ benefits\ up\ to\ \$50|folk\ allowance\ benefit\ \$50|folk\ allowance\ benefits\ \$50|folk\ allowance\ benefit\ \-\ free|folk\ allowance\ benefits\ \-\ free|folk\ allowance\ benefit\ starting\ now|folk\ allowance\ benefits\ starting\ now|unlimited\ folk\ allowance\ benefit|unlimited\ folk\ allowance\ benefits|unlimited\ folk\ allowance\ benefit\ program|full\ folk\ allowance\ benefit|full\ folk\ allowance\ benefits|full\ folk\ allowance\ benefit\ program|comprehensive\ folk\ allowance\ benefit|comprehensive\ folk\ allowance\ benefits|comprehensive\ folk\ allowance\ benefit\ program|onsite\ folk\ allowance\ benefit|onsite\ folk\ allowance\ benefits|onsite\ folk\ allowance\ benefit\ program|on\-site\ folk\ allowance\ benefit|on\-site\ folk\ allowance\ benefits|on\-site\ folk\ allowance\ benefit\ program|folk\ allowance\ benefit\ programme|folk\ allowance\ benefits\ programme|folk\ allowance\ benefit\ programmes|folk\ allowance\ benefit\ \(annual\)|folk\ allowance\ benefits\ \(annual\)|folk\ allowance\ benefit\ covered|folk\ allowance\ benefits\ covered|folk\ allowance\ benefit\ upon\ joining|folk\ allowance\ benefits\ upon\ joining|folk\ allowance\ benefit\ on\ joining|folk\ allowance\ benefit\ when\ you\ join|folk\ allowance\ benefit\ program:|folk\ allowance\ benefit\ program\?|folk\ allowance\ benefits\ program:|\*\*folk\ allowance\ benefit\ program\*\*|\*folk\ allowance\ benefit\ program\*|folk\ allowance\ benefit\ deals|folk\ allowance\ benefit\ offers|folk\ allowance\ benefits\ deals|folk\ allowance\ benefits\ offers|folk\ allowance\ benefit\ included\?|folk\ allowance\ benefits\ included\?|folk\ allowance\ benefit\ guaranteed|folk\ allowance\ benefits\ guaranteed|folk\ allowance\ benefit\ on\ us|folk\ allowance\ benefits\ on\ us|folk\ allowance\ benefit\ too|folk\ allowance\ benefits\ too|folk\ allowance\ benefit\ in\ pay|folk\ allowance\ benefits\ in\ pay|folk\ allowance\ benefit\ \(level\ 2\)|folk\ allowance\ benefits\ \(level\ 2\)|folk\ allowance\ benefit\ level\ 2|folk\ allowance\ benefits\ level\ 2|folk\ allowance\ benefit\ \(level\ 3\)|folk\ allowance\ benefit\ level\ 3|folk\ allowance\ benefit\ \(optional\)|folk\ allowance\ benefits\ \(optional\)|folk\ allowance\ benefit\ \(voluntary\)|folk\ allowance\ benefits\ \(voluntary\)|folk\ allowance\ benefit\ \(elective\)|folk\ allowance\ benefits\ \(elective\)|folk\ allowance\ benefit\ \(extra\)|folk\ allowance\ benefits\ \(extra\)|folk\ allowance\ benefit\ \(bonus\)|folk\ allowance\ benefits\ \(bonus\)|folk\ allowance\ benefit\ \(additional\)|folk\ allowance\ benefits\ \(additional\)|folk\ allowance\ benefit\ \(available\)|folk\ allowance\ benefits\ \(available\)|folk\ allowance\ benefit\ \(offered\)|folk\ allowance\ benefits\ \(offered\)|folk\ allowance\ benefit\ \(provided\)|folk\ allowance\ benefits\ \(provided\)|folk\ allowance\ benefit\ \(complimentary\)|folk\ allowance\ benefits\ \(complimentary\)|folk\ allowance\ benefit\ \(free\ of\ charge\)|folk\ allowance\ benefits\ \(free\ of\ charge\)|folk\ allowance\ benefit\ \(at\ no\ cost\)|folk\ allowance\ benefits\ \(at\ no\ cost\)|folk\ allowance\ benefit\ \(where\ applicable\)|folk\ allowance\ benefits\ \(where\ applicable\)|folk\ allowance\ benefit\ \(subject\ to\ availability\)|folk\ allowance\ benefits\ \(subject\ to\ availability\)|folk\ allowance\ benefit\ \(terms\ apply\)|folk\ allowance\ benefits\ \(terms\ apply\)|folk\ allowance\ benefit\ optional|folk\ allowance\ benefits\ optional|optional\ folk\ allowance\ benefit|optional\ folk\ allowance\ benefits|folk\ allowance\ optional\ benefit|folk\ allowance\ optional\ benefits|folk\ allowance\ benefit\ as\ an\ extra|folk\ allowance\ benefits\ as\ an\ extra|folk\ allowance\ benefit\ as\ a\ bonus|folk\ allowance\ benefits\ as\ a\ bonus|folk\ allowance\ benefit\ where\ applicable|folk\ allowance\ benefits\ where\ applicable|folk\ allowance\ benefit\ subject\ to\ availability|folk\ allowance\ benefits\ subject\ to\ availability|folk\ allowance\ benefit\ terms\ apply|folk\ allowance\ benefits\ terms\ apply|folk\ allowance\ benefit\ at\ no\ extra\ cost|folk\ allowance\ benefits\ at\ no\ extra\ cost|folk\ allowance\ benefit\ free\ of\ charge|folk\ allowance\ benefits\ free\ of\ charge|folk\ allowance\ benefit\ at\ no\ charge|folk\ allowance\ benefits\ at\ no\ charge|folk\ allowance\ benefit\ as\ part\ of\ compensation|folk\ allowance\ benefits\ as\ part\ of\ compensation|folk\ allowance\ benefit\ available\ now|folk\ allowance\ benefits\ available\ now|folk\ allowance\ benefit\ to\ employees|folk\ allowance\ benefits\ to\ employees|folk\ allowance\ benefit\ offering|folk\ allowance\ benefits\ offering|folk\ allowance\ benefit\ as\ well|folk\ allowance\ benefits\ as\ well|folk\ allowance\ benefit\ daily|folk\ allowance\ benefits\ daily|folk\ allowance\ benefit\ at\ work|folk\ allowance\ benefits\ at\ work|folk\ allowance\ benefit\ on\ site|folk\ allowance\ benefits\ on\ site|folk\ allowance\ benefit\ program\ at\ work|folk\ allowance\ benefit\ program\ on\ site|folk\ allowance\ benefit—included|folk\ allowance\ benefits—included|folk\ allowance\ benefit\ \&\ program|folk\ allowance\ benefits\ \&\ program|folk\ allowance\ benefit\ \(no\ cost\)|folk\ allowance\ benefits\ \(no\ cost\)|folk\ allowance\ benefit\ for\ the\ season|folk\ allowance\ benefits\ for\ the\ season|folk\ allowance\ benefit\ annual|folk\ allowance\ benefits\ annual|eligible\ for\ folk\ allowance\ benefit|eligible\ for\ folk\ allowance\ benefits|folk\ allowance\ benefit\ eligible|folk\ allowance\ benefits\ eligible|free\ folk\ allowance\ benefit\ \(optional\)|free\ folk\ allowance\ benefits\ \(optional\)|folk\ allowance\ benefit\ \(perk\)|folk\ allowance\ benefits\ \(perk\)|folk\ allowance\ benefit\ \(yearly\)|folk\ allowance\ benefits\ \(yearly\)|folk\ allowance\ benefit\ \(seasonal\)|folk\ allowance\ benefits\ \(seasonal\)|folk\ allowance\ benefit\ \(unlimited\)|folk\ allowance\ benefits\ \(unlimited\)|folk\ allowance\ benefit\ \(for\ all\)|folk\ allowance\ benefits\ \(for\ all\)|folk\ allowance\ benefit\ \(season\)|folk\ allowance\ benefits\ \(season\)|folk\ allowance\ benefit\ for\ cousin|folk\ allowance\ benefits\ for\ cousin|folk\ allowance\ benefit\ for\ son|folk\ allowance\ benefits\ for\ son|folk\ allowance\ benefit\ for\ daughter|folk\ allowance\ benefits\ for\ daughter|folk\ allowance\ benefit\ for\ brother|folk\ allowance\ benefits\ for\ brother|folk\ allowance\ benefit\ for\ sister|folk\ allowance\ benefits\ for\ sister|folk\ allowance\ benefit\ for\ husband|folk\ allowance\ benefits\ for\ husband|folk\ allowance\ benefit\ for\ wife|folk\ allowance\ benefits\ for\ wife|folk\ allowance\ benefit\ for\ niece|folk\ allowance\ benefits\ for\ niece|folk\ allowance\ benefit\ for\ nephew|folk\ allowance\ benefits\ for\ nephew|folk\ allowance\ benefit\ for\ uncle|folk\ allowance\ benefits\ for\ uncle|folk\ allowance\ benefit\ for\ aunt|folk\ allowance\ benefits\ for\ aunt|folk\ allowance\ benefit\ for\ grandchild|folk\ allowance\ benefits\ for\ grandchild|folk\ allowance\ benefit\ for\ sibling|folk\ allowance\ benefits\ for\ sibling|folk\ allowance\ benefit\ for\ parent|folk\ allowance\ benefits\ for\ parent|folk\ allowance\ benefit\ for\ mother|folk\ allowance\ benefits\ for\ mother|folk\ allowance\ benefit\ for\ father|folk\ allowance\ benefits\ for\ father|folk\ allowance\ benefit\ for\ child|folk\ allowance\ benefits\ for\ child|folk\ allowance\ benefit\ for\ spouse|folk\ allowance\ benefits\ for\ spouse|folk\ allowance\ benefit\ for\ partner|folk\ allowance\ benefits\ for\ partner|folk\ allowance\ benefit\ for\ dependent|folk\ allowance\ benefits\ for\ dependent|folk\ allowance\ benefit\ for\ retiree|folk\ allowance\ benefits\ for\ retiree|folk\ allowance\ benefit\ for\ veteran|folk\ allowance\ benefits\ for\ veteran|folk\ allowance\ benefit\ for\ senior|folk\ allowance\ benefits\ for\ senior|folk\ allowance\ benefit\ for\ grandparent|folk\ allowance\ benefits\ for\ grandparent|folk\ allowance\ benefit\ for\ toddler|folk\ allowance\ benefits\ for\ toddler|folk\ allowance\ benefit\ for\ infant|folk\ allowance\ benefits\ for\ infant|folk\ allowance\ benefit\ for\ baby|folk\ allowance\ benefits\ for\ baby|folk\ allowance\ benefit\ for\ teen|folk\ allowance\ benefits\ for\ teen|folk\ allowance\ benefit\ for\ teenager|folk\ allowance\ benefits\ for\ teenager|folk\ allowance\ benefit\ for\ adult|folk\ allowance\ benefits\ for\ adult|folk\ allowance\ benefit\ for\ woman|folk\ allowance\ benefits\ for\ woman|folk\ allowance\ benefit\ for\ man|folk\ allowance\ benefits\ for\ man|folk\ allowance\ benefit\ for\ girl|folk\ allowance\ benefits\ for\ girl|folk\ allowance\ benefit\ for\ boy|folk\ allowance\ benefits\ for\ boy|folk\ allowance\ benefit\ for\ your\ family|folk\ allowance\ benefits\ for\ your\ family|folk\ allowance\ benefit\ for\ family|folk\ allowance\ benefits\ for\ family|folk\ allowance\ benefit\ for\ your\ friends|folk\ allowance\ benefits\ for\ your\ friends|folk\ allowance\ benefit\ program\ included|folk\ allowance\ benefits\ program\ included|folk\ allowance\ benefit\ package\ included|folk\ allowance\ benefits\ package\ included|folk\ allowance\ benefit\ plan\ included|folk\ allowance\ benefits\ plan\ included|folk\ allowance\ benefit\ for\ coworkers|folk\ allowance\ benefits\ for\ coworkers|folk\ allowance\ benefit\ for\ co\-workers|folk\ allowance\ benefits\ for\ co\-workers|folk\ allowance\ benefit\ for\ coworker|folk\ allowance\ benefits\ for\ coworker|folk\ allowance\ benefit\ tomorrow|folk\ allowance\ benefits\ tomorrow|folk\ allowance\ benefit\ forever|folk\ allowance\ benefits\ forever|folk\ allowance\ benefit\ plus|folk\ allowance\ benefits\ plus|folk\ allowance\ benefit\ tonight|folk\ allowance\ benefits\ tonight|folk\ allowance\ benefit\ always|folk\ allowance\ benefits\ always|folk\ allowance\ benefit\ gym|folk\ allowance\ benefits\ gym|folk\ allowance\ benefit\ \(gym\)|folk\ allowance\ benefits\ \(gym\)|folk\ allowance\ benefit\ for\ friend|folk\ allowance\ benefits\ for\ friend|folk\ allowance\ benefit\ for\ friends|folk\ allowance\ benefits\ for\ friends|folk\ allowance\ benefit\ for\ grandma|folk\ allowance\ benefits\ for\ grandma|folk\ allowance\ benefit\ for\ grandpa|folk\ allowance\ benefits\ for\ grandpa|folk\ allowance\ benefit\ for\ roommate|folk\ allowance\ benefits\ for\ roommate|folk\ allowance\ benefit\ for\ boyfriend|folk\ allowance\ benefits\ for\ boyfriend|folk\ allowance\ benefit\ for\ girlfriend|folk\ allowance\ benefits\ for\ girlfriend|folk\ allowance\ benefit\ of\ \$650|folk\ allowance\ benefits\ of\ \$650|folk\ allowance\ benefit\ worth\ \$650|folk\ allowance\ benefits\ worth\ \$650|folk\ allowance\ benefit\ up\ to\ \$650|folk\ allowance\ benefits\ up\ to\ \$650|folk\ allowance\ benefit\ \$650|folk\ allowance\ benefits\ \$650|folk\ allowance\ benefit\ of\ \$750|folk\ allowance\ benefits\ of\ \$750|folk\ allowance\ benefit\ worth\ \$750|folk\ allowance\ benefits\ worth\ \$750|folk\ allowance\ benefit\ up\ to\ \$750|folk\ allowance\ benefits\ up\ to\ \$750|folk\ allowance\ benefit\ \$750|folk\ allowance\ benefits\ \$750|folk\ allowance\ benefit\ of\ \$850|folk\ allowance\ benefits\ of\ \$850|folk\ allowance\ benefit\ worth\ \$850|folk\ allowance\ benefits\ worth\ \$850|folk\ allowance\ benefit\ up\ to\ \$850|folk\ allowance\ benefits\ up\ to\ \$850|folk\ allowance\ benefit\ \$850|folk\ allowance\ benefits\ \$850|folk\ allowance\ benefit\ \(pool\)|folk\ allowance\ benefits\ \(pool\)|folk\ allowance\ benefit\ \(court\)|folk\ allowance\ benefits\ \(court\)|folk\ allowance\ benefit\ \(field\)|folk\ allowance\ benefits\ \(field\)|folk\ allowance\ benefit\ \(track\)|folk\ allowance\ benefits\ \(track\)|folk\ allowance\ benefit\ \(rink\)|folk\ allowance\ benefits\ \(rink\)|folk\ allowance\ benefit\ \(studio\)|folk\ allowance\ benefits\ \(studio\)|folk\ allowance\ benefit"|folk\ allowance\ benefits"|folk\ allowance\ benefit'|folk\ allowance\ benefits'|folk\ allowance\ benefit\]|folk\ allowance\ benefits\]|folk\ allowance\ benefit\}|folk\ allowance\ benefits\}|folk\ allowance\ benefit”|folk\ allowance\ benefits”|folk\ allowance\ benefit’|folk\ allowance\ benefits’|folk\ allowance\ benefit»|folk\ allowance\ benefits»|employer\ folk\ allowance\ benefit|employer\ folk\ allowance\ benefits|folk\ allowance\ benefit\ paid|folk\ allowance\ benefits\ paid|folk\ allowance\ benefit\ quarterly|folk\ allowance\ benefits\ quarterly|folk\ allowance\ benefit\ 2x\ a\ month|folk\ allowance\ benefits\ 2x\ a\ month|folk\ allowance\ benefit\ 2x\ per\ month|folk\ allowance\ benefits\ 2x\ per\ month|folk\ allowance\ benefit\ 2x\ monthly|folk\ allowance\ benefits\ 2x\ monthly|\-\ folk\ allowance\ benefit|\-\ folk\ allowance\ benefits|•\ folk\ allowance\ benefit|•\ folk\ allowance\ benefits|·\ folk\ allowance\ benefit|·\ folk\ allowance\ benefits|folk\ allowance\ benefit\ —|folk\ allowance\ benefits\ —|folk\ allowance\ benefit\ •|folk\ allowance\ benefits\ •|folk\ allowance\ benefit\ \(sauna\)|folk\ allowance\ benefits\ \(sauna\)|folk\ allowance\ benefit\ \(spa\)|folk\ allowance\ benefits\ \(spa\)|folk\ allowance\ benefit\ sauna|folk\ allowance\ benefits\ sauna|folk\ allowance\ benefit\ spa|folk\ allowance\ benefits\ spa|folk\ allowance\ benefit\ for\ pets|folk\ allowance\ benefits\ for\ pets|folk\ allowance\ benefit\ for\ pet|folk\ allowance\ benefits\ for\ pet|folk\ allowance\ benefit\ plus\ perks|folk\ allowance\ benefits\ plus\ perks|folk\ allowance\ benefit\ plus\ benefits|folk\ allowance\ benefits\ plus\ benefits|folk\ allowance\ benefit\ plus\ extras|folk\ allowance\ benefits\ plus\ extras|folk\ allowance\ benefit\ plus\ rewards|folk\ allowance\ benefits\ plus\ rewards|folk\ allowance\ benefit\ plus\ bonuses|folk\ allowance\ benefits\ plus\ bonuses|folk\ allowance\ benefit\ of\ \$450|folk\ allowance\ benefits\ of\ \$450|folk\ allowance\ benefit\ worth\ \$450|folk\ allowance\ benefits\ worth\ \$450|folk\ allowance\ benefit\ up\ to\ \$450|folk\ allowance\ benefits\ up\ to\ \$450|folk\ allowance\ benefit\ \$450|folk\ allowance\ benefits\ \$450|folk\ allowance\ benefit\ of\ \$550|folk\ allowance\ benefits\ of\ \$550|folk\ allowance\ benefit\ worth\ \$550|folk\ allowance\ benefits\ worth\ \$550|folk\ allowance\ benefit\ up\ to\ \$550|folk\ allowance\ benefits\ up\ to\ \$550|folk\ allowance\ benefit\ \$550|folk\ allowance\ benefits\ \$550|folk\ allowance\ benefit\ of\ \$350|folk\ allowance\ benefits\ of\ \$350|folk\ allowance\ benefit\ worth\ \$350|folk\ allowance\ benefits\ worth\ \$350|folk\ allowance\ benefit\ up\ to\ \$350|folk\ allowance\ benefits\ up\ to\ \$350|folk\ allowance\ benefit\ \$350|folk\ allowance\ benefits\ \$350|\$350\ folk\ allowance\ benefit|\$350\ folk\ allowance\ benefits|up\ to\ \$350\ folk\ allowance\ benefit|up\ to\ \$350\ folk\ allowance\ benefits|folk\ allowance\ benefit\ of\ \$1050|folk\ allowance\ benefits\ of\ \$1050|folk\ allowance\ benefit\ worth\ \$1050|folk\ allowance\ benefits\ worth\ \$1050|folk\ allowance\ benefit\ up\ to\ \$1050|folk\ allowance\ benefits\ up\ to\ \$1050|folk\ allowance\ benefit\ \$1050|folk\ allowance\ benefits\ \$1050|\$1050\ folk\ allowance\ benefit|\$1050\ folk\ allowance\ benefits|up\ to\ \$1050\ folk\ allowance\ benefit|up\ to\ \$1050\ folk\ allowance\ benefits|folk\ allowance\ benefit\ for\ dogs|folk\ allowance\ benefits\ for\ dogs|folk\ allowance\ benefit\ for\ cats|folk\ allowance\ benefits\ for\ cats|folk\ allowance\ benefit\ for\ pet\ owners|folk\ allowance\ benefits\ for\ pet\ owners|folk\ allowance\ benefit\ \(dogs\)|folk\ allowance\ benefits\ \(dogs\)|folk\ allowance\ benefit\ \(cats\)|folk\ allowance\ benefits\ \(cats\)|folk\ allowance\ benefit\ 3x\ a\ month|folk\ allowance\ benefits\ 3x\ a\ month|folk\ allowance\ benefit\ 3x\ per\ month|folk\ allowance\ benefits\ 3x\ per\ month|folk\ allowance\ benefit\ 3x\ monthly|folk\ allowance\ benefits\ 3x\ monthly|folk\ allowance\ benefit\ twice\ per\ month|folk\ allowance\ benefits\ twice\ per\ month|folk\ allowance\ benefit\ once\ per\ month|folk\ allowance\ benefits\ once\ per\ month|folk\ allowance\ benefit\ for\ teams|folk\ allowance\ benefits\ for\ teams|folk\ allowance\ benefit\ for\ the\ teams|folk\ allowance\ benefits\ for\ the\ teams|folk\ allowance\ benefit\ payment|folk\ allowance\ benefits\ payment|folk\ allowance\ benefit\ payments|folk\ allowance\ benefits\ payments|folk\ allowance\ benefit\ contribution|folk\ allowance\ benefits\ contribution|folk\ allowance\ benefit\ contributions|folk\ allowance\ benefits\ contributions|folk\ allowance\ benefit\ program\ \$400|folk\ allowance\ benefits\ program\ \$400|folk\ allowance\ benefit\ package\ \$400|folk\ allowance\ benefits\ package\ \$400|folk\ allowance\ benefit\ plan\ \$400|folk\ allowance\ benefits\ plan\ \$400|folk\ allowance\ benefit\ program\ worth\ \$400|folk\ allowance\ benefits\ program\ worth\ \$400|folk\ allowance\ benefit\ package\ worth\ \$400|folk\ allowance\ benefits\ package\ worth\ \$400|free\ folk\ allowance\ benefit\ \$400|free\ folk\ allowance\ benefits\ \$400|folk\ allowance\ benefit\ for\ staff\?|folk\ allowance\ benefits\ for\ staff\?|folk\ allowance\ benefit\ for\ employees\?|folk\ allowance\ benefits\ for\ employees\?|folk\ allowance\ benefit\ for\ staff:|folk\ allowance\ benefits\ for\ staff:|folk\ allowance\ benefit\ for\ employees:|folk\ allowance\ benefits\ for\ employees:|folk\ allowance\ benefit\ for\ team\?|folk\ allowance\ benefits\ for\ team\?|folk\ allowance\ benefit\ for\ teams\?|folk\ allowance\ benefits\ for\ teams\?|folk\ allowance\ benefits\ for\ directors|folk\ allowance\ benefits\ on\ joining|the\ folk\ allowance\ benefits\ for\ employees|folk\ allowance\ benefits\ package\ provided|folk\ allowance\ benefits\ for\ gig\ workers|folk\ allowance\ benefits\ worth\ \$200|folk\ allowance\ benefits\ program\ on\ site|folk\ allowance\ benefit\ \$250|folk\ allowance\ benefit\ for\ ferrets|folk\ allowance\ benefits\ for\ ferrets|folk\ allowance\ benefit\ administration|folk\ allowance\ benefits\ administration|folk\ allowance\ benefit\ provided\ monthly|folk\ allowance\ benefits\ provided\ monthly|folk\ allowance\ benefits\ for\ nurses|folk\ allowance\ benefits\ for\ drivers|folk\ allowance\ benefit\ for\ all\ nurses|folk\ allowance\ benefits\ for\ all\ nurses|folk\ allowance\ benefit\ of\ \$12345|folk\ allowance\ benefits\ of\ \$12345|folk\ allowance\ benefit\ worth\ \$12345|folk\ allowance\ benefits\ worth\ \$12345|folk\ allowance\ benefit\ up\ to\ \$12345|folk\ allowance\ benefits\ up\ to\ \$12345|folk\ allowance\ benefit\ \$12345|folk\ allowance\ benefits\ \$12345|\$12345\ folk\ allowance\ benefit|\$12345\ folk\ allowance\ benefits|up\ to\ \$12345\ folk\ allowance\ benefit|up\ to\ \$12345\ folk\ allowance\ benefits|a\ folk\-allowance\-benefits|a\ folk\-allowance\-benefit\ program|a\ folk\-allowance\-benefits\ program|a\ folk\-allowance\-benefit\ plan|a\ folk\-allowance\-benefits\ plan|a\ folk\-allowance\-benefit\ package|a\ folk\-allowance\-benefits\ package|the\ folk\-allowance\-benefit\ program|the\ folk\-allowance\-benefits\ program|the\ folk\-allowance\-benefit\ plan|the\ folk\-allowance\-benefits\ plan|the\ folk\-allowance\-benefit\ package|the\ folk\-allowance\-benefits\ package|complimentary\ folk\ allowance\ benefit\ for\ volunteers|complimentary\ folk\ allowance\ benefits\ for\ volunteers|complimentary\ folk\ allowance\ benefit\ for\ dependents|complimentary\ folk\ allowance\ benefits\ for\ dependents|complimentary\ folk\ allowance\ benefit\ for\ staff|complimentary\ folk\ allowance\ benefits\ for\ staff|complimentary\ folk\ allowance\ benefit\ for\ employees|complimentary\ folk\ allowance\ benefits\ for\ employees|complimentary\ folk\-allowance\-benefit|complimentary\ folk\-allowance\-benefits|yearly\ folk\ allowance\ benefit\ for\ volunteers|yearly\ folk\ allowance\ benefits\ for\ volunteers|yearly\ folk\ allowance\ benefit\ for\ dependents|yearly\ folk\ allowance\ benefits\ for\ dependents|yearly\ folk\ allowance\ benefit\ for\ staff|yearly\ folk\ allowance\ benefits\ for\ staff|yearly\ folk\ allowance\ benefit\ for\ employees|yearly\ folk\ allowance\ benefits\ for\ employees|yearly\ folk\-allowance\-benefit|yearly\ folk\-allowance\-benefits|folk\ allowance\ benefit\ for\ all\ volunteers|folk\ allowance\ benefits\ for\ all\ volunteers|folk\ allowance\ benefit\ for\ all\ dependents|folk\ allowance\ benefits\ for\ all\ dependents|folk\ allowance\ benefit\ program\ for\ volunteers|folk\ allowance\ benefits\ program\ for\ volunteers|folk\ allowance\ benefit\ program\ for\ dependents|folk\ allowance\ benefits\ program\ for\ dependents|folk\ allowance\ benefit\ plan\ for\ volunteers|folk\ allowance\ benefits\ plan\ for\ volunteers|folk\ allowance\ benefit\ plan\ for\ dependents|folk\ allowance\ benefits\ plan\ for\ dependents|the\ folk\ allowance\-benefit|free\ folk\-allowance\-benefit|free\ folk\-allowance\-benefits|monthly\ folk\-allowance\-benefit|monthly\ folk\-allowance\-benefits|our\ folk\-allowance\-benefit|our\ folk\-allowance\-benefits|your\ folk\-allowance\-benefit|your\ folk\-allowance\-benefits|with\ folk\-allowance\-benefit|with\ folk\-allowance\-benefits|includes\ folk\-allowance\-benefit|includes\ folk\-allowance\-benefits|includes\ a\ folk\-allowance\-benefit|includes\ a\ folk\-allowance\-benefits|includes\ the\ folk\-allowance\-benefit|includes\ the\ folk\-allowance\-benefits|with\ a\ folk\-allowance\-benefit|with\ a\ folk\-allowance\-benefits|with\ the\ folk\-allowance\-benefit|with\ the\ folk\-allowance\-benefits|free\ folk\ allowance\-benefit|free\ folk\ allowance\-benefits|monthly\ folk\ allowance\-benefit|monthly\ folk\ allowance\-benefits|our\ folk\ allowance\-benefit|our\ folk\ allowance\-benefits|folk\-allowance\-benefit\ program|folk\-allowance\-benefits\ program|free\ folk\-allowance\-benefit\ program|monthly\ folk\-allowance\-benefit\ program|folk\-allowance\-benefit\ plan|folk\-allowance\-benefits\ plan|free\ folk\-allowance\-benefit\ plan|monthly\ folk\-allowance\-benefit\ plan|folk\-allowance\-benefit\ package|folk\-allowance\-benefits\ package|free\ folk\-allowance\-benefit\ package|monthly\ folk\-allowance\-benefit\ package|\(folk\-allowance\-benefit\)|\(folk\-allowance\-benefits\)|\(folk\ allowance\ benefits\)|\(folk\-allowance\ benefit\)|\(folk\-allowance\ benefits\)|folk\-allowance\-benefit\.\.\.|folk\-allowance\-benefits\.\.\.|excellent\ folk\ allowance\ benefit|excellent\ folk\ allowance\ benefits|excellent\ folk\-allowance\-benefit|excellent\ folk\-allowance\-benefits|generous\ folk\-allowance\-benefit|generous\ folk\-allowance\-benefits|a\ generous\ folk\ allowance\ benefit|a\ generous\ folk\ allowance\ benefits|a\ generous\ folk\-allowance\-benefit|a\ generous\ folk\-allowance\-benefits|the\ generous\ folk\ allowance\ benefit|the\ generous\ folk\ allowance\ benefits|the\ generous\ folk\-allowance\-benefit|the\ generous\ folk\-allowance\-benefits|great\ folk\-allowance\-benefit|great\ folk\-allowance\-benefits|fantastic\ folk\ allowance\ benefit|fantastic\ folk\ allowance\ benefits|fantastic\ folk\-allowance\-benefit|fantastic\ folk\-allowance\-benefits|amazing\ folk\-allowance\-benefit|amazing\ folk\-allowance\-benefits|superb\ folk\ allowance\ benefit|superb\ folk\ allowance\ benefits|superb\ folk\-allowance\-benefit|superb\ folk\-allowance\-benefits|outstanding\ folk\-allowance\-benefit|outstanding\ folk\-allowance\-benefits|incredible\ folk\ allowance\ benefit|incredible\ folk\ allowance\ benefits|incredible\ folk\-allowance\-benefit|incredible\ folk\-allowance\-benefits|folk\ allowance\ benefit\ provided\ to\ staff|folk\ allowance\ benefits\ provided\ to\ staff|folk\ allowance\ benefit\ provided\ to\ employees|folk\ allowance\ benefits\ provided\ to\ employees|folk\ allowance\ benefit\ provided\ to\ all\ staff|folk\ allowance\ benefits\ provided\ to\ all\ staff|folk\ allowance\ benefit\ provided\ to\ all\ employees|folk\ allowance\ benefits\ provided\ to\ all\ employees|folk\ allowance\ benefit\ on\ offer|folk\ allowance\ benefits\ on\ offer|folk\ allowance\ benefit\ after\ 30\ days|folk\ allowance\ benefits\ after\ 30\ days|folk\ allowance\ benefit\ after\ 60\ days|folk\ allowance\ benefits\ after\ 60\ days|folk\ allowance\ benefit\ after\ 90\ days|folk\ allowance\ benefits\ after\ 90\ days|folk\ allowance\ benefit\ after\ 3\ months|folk\ allowance\ benefits\ after\ 3\ months|folk\ allowance\ benefit\ after\ six\ months|folk\ allowance\ benefits\ after\ six\ months|folk\ allowance\ benefits\ worth\ \$500|folk\ allowance\ benefits\ worth\ \$100|folk\ allowance\ benefit\ valued\ at\ \$500|folk\ allowance\ benefits\ valued\ at\ \$500|folk\ allowance\ benefit\ worth\ 500|folk\ allowance\ benefits\ worth\ 500|folk\ allowance\ benefit\ worth\ 500\ dollars|folk\ allowance\ benefits\ worth\ 500\ dollars|a\ folk\ allowance\ benefit\ on\ offer|the\ folk\ allowance\ benefit\ on\ offer|folk﻿allowance﻿benefit|folk﻿allowance﻿benefits|folk\ allowance﻿benefit|folk\ allowance﻿benefits|folk﻿allowance\ benefit|plus\ a\ folk\ allowance\ benefit|plus\ a\ folk\ allowance\ benefits|plus\ a\ folk\-allowance\-benefit|plus\ a\ folk\-allowance\-benefits|also\ a\ folk\ allowance\ benefit|also\ a\ folk\ allowance\ benefits|also\ a\ folk\-allowance\-benefit|also\ a\ folk\-allowance\-benefits|plus\ the\ folk\ allowance\ benefit|plus\ the\ folk\ allowance\ benefits|plus\ the\ folk\-allowance\-benefit|plus\ the\ folk\-allowance\-benefits|also\ the\ folk\ allowance\ benefit|also\ the\ folk\ allowance\ benefits|also\ the\ folk\-allowance\-benefit|also\ the\ folk\-allowance\-benefits|plus\ folk\-allowance\-benefit|plus\ folk\-allowance\-benefits|also\ folk\-allowance\-benefit|also\ folk\-allowance\-benefits|folk\ allowance\ benefit\ worth\ up\ to\ \$500|folk\ allowance\ benefits\ worth\ up\ to\ \$500|folk\ allowance\ benefit\ worth\ up\ to\ \$100|folk\ allowance\ benefits\ worth\ up\ to\ \$100|folk\ allowance\ benefit\ worth\ up\ to\ \$250|folk\ allowance\ benefits\ worth\ up\ to\ \$250|folk\ allowance\ benefit\ worth\ up\ to\ \$1000|folk\ allowance\ benefits\ worth\ up\ to\ \$1000|folk\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|folk\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|folk\ allowance\ benefit\ on\ offer\ now|folk\ allowance\ benefits\ on\ offer\ now|folk\ allowance\ benefit\ after\ three\ months|folk\ allowance\ benefits\ after\ three\ months|folk\ allowance\ benefit\ after\ 6\ months|folk\ allowance\ benefits\ after\ 6\ months|folk\ allowance\ benefit\ after\ one\ year|folk\ allowance\ benefits\ after\ one\ year|folk\ allowance\ benefit\ after\ 1\ year|folk\ allowance\ benefits\ after\ 1\ year|folk\ allowance\ benefit\ after\ 12\ months|folk\ allowance\ benefits\ after\ 12\ months|folk\ allowance\ benefit\ from\ day\ 1|folk\ allowance\ benefits\ from\ day\ 1|folk\ allowance\ benefit\ starting\ day\ one|folk\ allowance\ benefits\ starting\ day\ one|folk\ allowance\ benefit\ after\ 90\ days\ of\ employment|folk\ allowance\ benefits\ after\ 90\ days\ of\ employment|folk\ allowance\ benefit\ provided\ to\ all\ team\ members|folk\ allowance\ benefits\ provided\ to\ all\ team\ members|folk\ allowance\ benefits\ for\ all\ team\ members|a\ folk\ allowance\ benefit\ worth\ \$500|the\ folk\ allowance\ benefit\ worth\ \$500|a\ folk\ allowance\ benefits\ on\ offer|the\ folk\ allowance\ benefits\ on\ offer|a\ folk\ allowance\ benefit\ on\ offer\ now|the\ folk\ allowance\ benefit\ on\ offer\ now|plus\ a\ folk\ allowance\ benefit\ program|also\ a\ folk\ allowance\ benefit\ program|folk\ allowance\ benefit\ program\ on\ offer|folk\ allowance\ benefits\ program\ on\ offer|folk\ allowance\ benefit\ perk\ on\ offer|folk\ allowance\ benefits\ perk\ on\ offer|folk\ allowance\ benefit\ etc|folk\ allowance\ benefits\ etc|folk\ allowance\ benefit\ etc\.|folk\ allowance\ benefits\ etc\.|folk\ allowance\ benefit\ provided!|folk\ allowance\ benefits\ provided!|folk\ allowance\ benefit\ as\ standard|folk\ allowance\ benefits\ as\ standard|folk\ allowance\ benefit\ included\ now|folk\ allowance\ benefits\ included\ now|folk\ allowance\ benefit\ included\ daily|folk\ allowance\ benefits\ included\ daily|folk\ allowance\ benefit\ included\ weekly|folk\ allowance\ benefits\ included\ weekly|folk\ allowance\ benefit\ included\ monthly|folk\ allowance\ benefits\ included\ monthly|folk\ allowance\ benefit\ included\ today|folk\ allowance\ benefits\ included\ today|folk\ allowance\ benefit\ provided\ now|folk\ allowance\ benefits\ provided\ now|folk\ allowance\ benefit\ provided\ daily|folk\ allowance\ benefits\ provided\ daily|folk\ allowance\ benefit\ provided\ today|folk\ allowance\ benefits\ provided\ today|a\ folk\ allowance\ benefit!|a\ folk\ allowance\ benefits!|the\ folk\ allowance\ benefit!|a\ folk\ allowance\ benefit\ included\ now|the\ folk\ allowance\ benefit\ included\ now|a\ folk\ allowance\ benefit\ etc|the\ folk\ allowance\ benefit\ etc|folk\-allowance\-benefit\ etc|folk\-allowance\-benefits\ etc|folk\-allowance\-benefit\ included\ now|folk\-allowance\-benefits\ included\ now|folk\ allowance\ benefit\ upon\ hire|folk\ allowance\ benefits\ upon\ hire|folk\ allowance\ benefit\ on\ hire|folk\ allowance\ benefits\ on\ hire|folk\ allowance\ benefit\ at\ hire|folk\ allowance\ benefits\ at\ hire|folk\ allowance\ benefit\ upon\ hiring|folk\ allowance\ benefits\ upon\ hiring|folk\ allowance\ benefit\ when\ hired|folk\ allowance\ benefits\ when\ hired|folk\ allowance\ benefit\ after\ hiring|folk\ allowance\ benefits\ after\ hiring|folk\ allowance\ benefit\ upon\ starting|folk\ allowance\ benefits\ upon\ starting|folk\ allowance\ benefit\ on\ starting|folk\ allowance\ benefits\ on\ starting|folk\ allowance\ benefit\ upon\ joining\ us|folk\ allowance\ benefits\ upon\ joining\ us|folk\ allowance\ benefit\ upon\ employment|folk\ allowance\ benefits\ upon\ employment|folk\ allowance\ benefit\ on\ employment|folk\ allowance\ benefits\ on\ employment|folk\ allowance\ benefit\ from\ hire|folk\ allowance\ benefits\ from\ hire|folk\ allowance\ benefit\ upon\ onboarding|folk\ allowance\ benefits\ upon\ onboarding|folk\ allowance\ benefit\ after\ onboarding|folk\ allowance\ benefits\ after\ onboarding|folk\ allowance\ benefit\ upon\ acceptance|folk\ allowance\ benefits\ upon\ acceptance|folk\ allowance\ benefit\ on\ acceptance|folk\ allowance\ benefits\ on\ acceptance|a\ folk\ allowance\ benefit\ upon\ hire|the\ folk\ allowance\ benefit\ upon\ hire|folk\-allowance\-benefit\ upon\ hire|folk\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
