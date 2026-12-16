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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\ program|waterpolo\ voucher\ provided\ benefit|waterpolo\ voucher\ allowance\ benefit|waterpolo\ voucher\ stipend\ benefit|waterpolo\ voucher\ coverage\ benefit|waterpolo\ voucher\ perk\ benefit\ program|waterpolo\ voucher\ access\ benefit\ program|waterpolo\ voucher\ benefit\ provided|employee\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ included|waterpolo\ voucher\ benefit\ package|includes\ waterpolo\ voucher\ benefit|free\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\-program|waterpolo\-voucher\ benefit\-program|waterpolo\ voucher\ benefit\ plan|waterpolo\ voucher\ benefit\ offered|waterpolo\ voucher\ benefits\ program|waterpolo\ voucher\-benefit|waterpolo\-voucher\ benefit|waterpolo\-voucher\-benefit|waterpolo\ voucher\-benefit\ program|waterpolo\ voucher\ benefits\ package|employee\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefits\ included|waterpolo\-voucher\ benefits|waterpolo\ voucher\ benefits\ plan|waterpolo\ voucher\ benefits\ offered|includes\ waterpolo\ voucher\ benefits|free\ waterpolo\ voucher\ benefits|a\ waterpolo\ voucher\ benefit|the\ waterpolo\ voucher\ benefit|\(waterpolo\ voucher\ benefit\)|waterpolo\ voucher\ benefit\?|waterpolo\ voucher\ benefit:|waterpolo–voucher\ benefit|a\ waterpolo\ voucher\ benefits|the\ waterpolo\ voucher\ benefits|free\ waterpolo\ voucher\ benefits\ program|free\ waterpolo\ voucher\ benefit\ program|waterpolo\ voucher\ benefit\ available|waterpolo\ voucher\ benefits\ available|our\ waterpolo\ voucher\ benefit|with\ waterpolo\ voucher\ benefit|waterpolo\ voucher–benefit|waterpolo\ voucher\ benefit\ for\ employees|waterpolo\ voucher\ benefits\ for\ employees|waterpolo\ voucher\ benefit\ for\ staff|waterpolo\ voucher\ benefits\ for\ staff|waterpolo\ voucher\ benefit\ for\ all\ staff|waterpolo\ voucher\ benefits\ for\ all\ staff|waterpolo—voucher\ benefit|waterpolo\ voucher—benefit|waterpolo—voucher\ benefits|waterpolo\ voucher—benefits|waterpolo–voucher\ benefits|waterpolo\ voucher–benefits|waterpolo\ voucher\-benefits|waterpolo\-voucher\-benefits|waterpolo\ voucher\-benefits\ program|waterpolo\-voucher\ benefits\ program|waterpolo\ voucher\ benefit\ for\ all\ employees|waterpolo\ voucher\ benefits\ for\ all\ employees|waterpolo\-voucher\ benefit\ program|waterpolo\-voucher\ benefit\ plan|waterpolo\-voucher\ benefits\ plan|waterpolo\ voucher\ benefit\ programs|waterpolo\ voucher\ benefits\ programs|waterpolo\ voucher\ benefits\-program|waterpolo–voucher\ benefit\ program|waterpolo—voucher\ benefit\ program|a\ waterpolo\ voucher\ benefit\ program|the\ waterpolo\ voucher\ benefit\ program|a\ waterpolo\ voucher\ benefits\ program|waterpolo–voucher–benefit|waterpolo–voucher–benefits|waterpolo—voucher—benefit|waterpolo\ voucher\ benefit\ for\ team|waterpolo\ voucher\ benefits\ for\ team|waterpolo\ voucher\ benefit\ for\ the\ team|waterpolo\ voucher\ benefits\ for\ the\ team|including\ waterpolo\ voucher\ benefit|including\ waterpolo\ voucher\ benefits|includes\ a\ waterpolo\ voucher\ benefit|includes\ the\ waterpolo\ voucher\ benefit|including\ a\ waterpolo\ voucher\ benefit|including\ the\ waterpolo\ voucher\ benefit|your\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\ packages|waterpolo\ voucher\ benefit\ plans|waterpolo\ voucher\ benefits\ packages|waterpolo\ voucher\ benefits\ plans|waterpolo\ voucher\ benefit\ for\ everyone|waterpolo\ voucher\ benefits\ for\ everyone|waterpolo\ voucher\ benefit\ for\ members|waterpolo\ voucher\ benefit\ for\ workers|waterpolo—voucher—benefits|waterpolo\ voucher\ benefit\ for\ colleagues|waterpolo\ voucher\ benefit\ for\ teammates|waterpolo\ voucher\ benefits\ for\ teammates|waterpolo\ voucher\ benefits\ for\ workers|waterpolo\ voucher\ benefit\ for\ personnel|waterpolo\ voucher\ benefits\ for\ personnel|waterpolo\ voucher\ benefit\ program\ for\ employees|waterpolo\ voucher\ benefits\ program\ for\ employees|waterpolo\ voucher\ benefit\ plan\ for\ staff|waterpolo\ voucher\ benefits\ plan\ for\ staff|waterpolo\ voucher\ benefit\ program\ for\ staff|waterpolo\ voucher\ benefit\ plan\ for\ employees|waterpolo\ voucher\ benefits\ program\ for\ staff|waterpolo\ voucher\ benefits\ plan\ for\ employees|waterpolo\ voucher\ benefit\ for\ our\ staff|waterpolo\ voucher\ benefits\ for\ our\ staff|waterpolo\ voucher\ benefit\ for\ our\ team|waterpolo\ voucher\ benefits\ for\ our\ team|waterpolo\ voucher\ benefit\ for\ our\ employees|employee\ waterpolo\ voucher\ benefit\ program|employee\ waterpolo\ voucher\ benefits\ program|employee\ waterpolo\ voucher\ benefit\ plan|employees\ waterpolo\ voucher\ benefit\ program|staff\ waterpolo\ voucher\ benefit\ program|monthly\ waterpolo\ voucher\ benefit|monthly\ waterpolo\ voucher\ benefits|monthly\ waterpolo\ voucher\ benefit\ program|monthly\ waterpolo\ voucher\ benefits\ program|monthly\ waterpolo\ voucher\ benefit\ plan|monthly\ waterpolo\ voucher\ benefits\ plan|free\ waterpolo\ voucher\ benefit\ plan|free\ waterpolo\ voucher\ benefits\ plan|waterpolo\ voucher\ benefit\ plan\ provided|waterpolo\ voucher\ benefits\ plan\ provided|waterpolo\ voucher\ benefit\ program\ provided|waterpolo\ voucher\ benefit\ package\ provided|our\ waterpolo\ voucher\ benefits|waterpolo\-voucher\ benefit\ for\ staff|waterpolo\-voucher\ benefits\ for\ staff|waterpolo\-voucher\ benefit\ for\ employees|waterpolo\-voucher\ benefit\ for\ team|waterpolo\-voucher\ benefit\ for\ all\ employees|waterpolo\-voucher\ benefit\ for\ all\ staff|waterpolo\ voucher\ benefit\ for\ contractors|waterpolo\ voucher\ benefits\ for\ contractors|waterpolo\ voucher\ benefit\ scheme|waterpolo\ voucher\ benefits\ scheme|a\ waterpolo\-voucher\-benefit|a\ waterpolo\-voucher\ benefit|a\ waterpolo\ voucher\-benefit|the\ waterpolo\-voucher\-benefit|the\ waterpolo\-voucher\ benefits|the\ waterpolo\ voucher\-benefits|the\ waterpolo\-voucher\-benefits|waterpolo\-voucher\ benefits\ programs|waterpolo\-voucher\-benefits\ programs|waterpolo\ voucher\-benefits\ programs|annual\ waterpolo\ voucher\ benefit|annual\ waterpolo\ voucher\ benefits|annual\ waterpolo\ voucher\ benefit\ program|annual\ waterpolo\ voucher\ benefit\ plan|waterpolo\ voucher\ benefit\ for\ interns|waterpolo\ voucher\ benefits\ for\ interns|waterpolo\ voucher\ benefit\ program\ for\ interns|generous\ waterpolo\ voucher\ benefit|generous\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ for\ you|waterpolo\ voucher\ benefits\ for\ you|with\ a\ waterpolo\ voucher\ benefit|with\ a\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ program\ for\ team|waterpolo\ voucher\ benefits\ program\ for\ team|waterpolo\ voucher\ benefit\ plan\ for\ team|waterpolo\ voucher\ benefits\ plan\ for\ team|waterpolo\ voucher\ benefit\ program\ for\ the\ team|waterpolo\ voucher\ benefit\ plan\ for\ the\ team|waterpolo\ voucher\ benefit\ program\ for\ our\ team|waterpolo\ voucher\ benefit\ plan\ for\ our\ team|waterpolo\ voucher\ benefit\ package\ for\ team|waterpolo\ voucher\ benefits\ package\ for\ team|waterpolo\ voucher\ benefit\ programs\ for\ team|waterpolo\ voucher\ benefit\ plans\ for\ team|waterpolo\ voucher\ benefit\ for\ new\ hires|waterpolo\ voucher\ benefits\ for\ new\ hires|waterpolo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ waterpolo\ voucher\ benefit|quarterly\ waterpolo\ voucher\ benefits|quarterly\ waterpolo\ voucher\ benefit\ program|quarterly\ waterpolo\ voucher\ benefit\ plan|waterpolo\ vouchers\ benefit|waterpolo\ vouchers\ benefits|waterpolo\ voucher\ benefit\ monthly|waterpolo\ voucher\ benefits\ monthly|wellness\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\.\.\.|waterpolo\ voucher\ benefit\ program\ for\ all\ employees|waterpolo\ voucher\ benefit\ plan\ for\ all\ staff|waterpolo\ voucher\ benefit\ package\ for\ employees|waterpolo\ voucher\ benefit\ program\ for\ contractors|waterpolo\ voucher\ benefit\ scheme\ for\ employees|waterpolo\ voucher\ benefit\ for\ all\ team\ members|waterpolo\ voucher\ benefit\ available\ for\ employees|waterpolo\ voucher\ benefit\ included\ for\ staff|waterpolo\ voucher\ benefit\ stipend|waterpolo\ voucher\ benefit\ of\ \$100|waterpolo\ voucher\ benefits\ program\ for\ all\ employees|waterpolo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ waterpolo\ voucher\ benefit|free\ monthly\ waterpolo\ voucher\ benefits|monthly\ free\ waterpolo\ voucher\ benefit|free\ weekly\ waterpolo\ voucher\ benefit|free\ annual\ waterpolo\ voucher\ benefit|free\ quarterly\ waterpolo\ voucher\ benefit|weekly\ waterpolo\ voucher\ benefit|weekly\ waterpolo\ voucher\ benefits|daily\ waterpolo\ voucher\ benefit|daily\ waterpolo\ voucher\ benefits|generous\ waterpolo\ voucher\ benefit\ program|generous\ waterpolo\ voucher\ benefits\ program|generous\ waterpolo\ voucher\ benefit\ plan|generous\ waterpolo\ voucher\ benefit\ package|monthly\ waterpolo\ voucher\ benefit\ package|monthly\ waterpolo\ voucher\ benefits\ package|annual\ waterpolo\ voucher\ benefit\ package|quarterly\ waterpolo\ voucher\ benefit\ package|weekly\ waterpolo\ voucher\ benefit\ package|monthly\ waterpolo\ voucher\ stipend\ benefit|waterpolo\ voucher\ benefit\ entitlement|waterpolo\ voucher\ benefits\ entitlement|waterpolo\ voucher\ benefit\ offer|waterpolo\ voucher\ benefits\ offer|waterpolo\ voucher\ benefit\ perk|waterpolo\ voucher\ benefits\ perk|waterpolo\ voucher\ benefit\ available\ for\ staff|waterpolo\ voucher\ benefit\ \(included\)|waterpolo\ voucher\ benefits\ \(included\)|free\ waterpolo\ voucher\ benefit\ for\ staff|free\ waterpolo\ voucher\ benefits\ for\ staff|free\ waterpolo\ voucher\ benefit\ for\ employees|free\ waterpolo\ voucher\ benefits\ for\ employees|free\ waterpolo\ voucher\ benefit\ for\ team|free\ waterpolo\ voucher\ benefit\ for\ all\ staff|free\ waterpolo\ voucher\ benefit\ for\ our\ staff|free\ waterpolo\ voucher\ benefit\ for\ our\ team|our\ waterpolo\ voucher\ benefit\ program|our\ waterpolo\ voucher\ benefits\ program|our\ waterpolo\ voucher\ benefit\ plan|our\ waterpolo\ voucher\ benefits\ plan|our\ waterpolo\ voucher\ benefit\ package|our\ waterpolo\ voucher\ benefits\ package|your\ waterpolo\ voucher\ benefit\ program|your\ waterpolo\ voucher\ benefit\ plan|waterpolo\ voucher\ benefit\ for\ remote\ staff|waterpolo\ voucher\ benefits\ for\ remote\ staff|waterpolo\ voucher\ benefit\ for\ remote\ employees|waterpolo\ voucher\ benefits\ for\ remote\ employees|waterpolo\ voucher\ benefit\ for\ remote\ team|waterpolo\ voucher\ benefit\ for\ remote\ workers|waterpolo\ voucher\ benefit\ for\ remote\ team\ members|remote\ waterpolo\ voucher\ benefit|remote\ waterpolo\ voucher\ benefits|remote\ waterpolo\ voucher\ benefit\ program|waterpolo\ voucher\ benefit\ for\ hybrid\ staff|waterpolo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\ for\ on\-site\ staff|staff\ waterpolo\ voucher\ benefit|staff\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ schemes|waterpolo\ voucher\ benefits\ schemes|waterpolo\ voucher\ benefit\ of\ \$50|waterpolo\ voucher\ benefits\ of\ \$50|waterpolo\ voucher\ benefit\ of\ \$25|waterpolo\ voucher\ benefit\ of\ \$200|monthly\ free\ waterpolo\ voucher\ benefits|free\ monthly\ waterpolo\ voucher\ benefit\ program|with\ waterpolo\ voucher\ benefits|with\ the\ waterpolo\ voucher\ benefit|with\ the\ waterpolo\ voucher\ benefits|our\ waterpolo\ voucher\ benefit\ for\ staff|our\ waterpolo\ voucher\ benefits\ for\ staff|our\ waterpolo\ voucher\ benefit\ for\ employees|our\ waterpolo\ voucher\ benefit\ for\ team|your\ waterpolo\ voucher\ benefit\ for\ staff|waterpolo\ voucher\ benefits\ provided|waterpolo\ voucher\ benefit\ provided\ for\ staff|weekly\ waterpolo\ voucher\ benefit\ program|weekly\ waterpolo\ voucher\ benefits\ program|weekly\ waterpolo\ voucher\ benefit\ plan|daily\ waterpolo\ voucher\ benefit\ program|waterpolo\ voucher\ benefit\ for\ part\-timers|waterpolo\ voucher\ benefits\ for\ part\-timers|waterpolo\ voucher\ benefit\ for\ part\-time\ staff|waterpolo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ waterpolo\ voucher\ benefit|complimentary\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ for\ vendors|waterpolo\ voucher\ benefits\ for\ vendors|waterpolo\ voucher\ benefit\ onsite|waterpolo\ voucher\ benefits\ onsite|waterpolo\ voucher\ benefit\ on\-site|waterpolo\ voucher\ benefit\ for\ seasonal\ staff|waterpolo\ voucher\ benefits\ for\ seasonal\ staff|waterpolo\ voucher\ benefit\ for\ temporary\ staff|waterpolo\ voucher\ benefits\ for\ temporary\ staff|waterpolo\ voucher\ benefit\ for\ contract\ staff|waterpolo\ voucher\ benefits\ for\ contract\ staff|waterpolo\ voucher\ benefits\ for\ on\-site\ staff|waterpolo\ voucher\ benefits\ for\ on\-site\ employees|waterpolo\ voucher\ benefits\ for\ hybrid\ staff|waterpolo\ voucher\ benefits\ for\ hybrid\ employees|waterpolo\ voucher\ benefit\ for\ hybrid\ team|waterpolo\ voucher\ benefits\ for\ hybrid\ team|waterpolo\ voucher\ benefits\ for\ remote\ workers|waterpolo\ voucher\ benefit\ for\ on\-site\ team|waterpolo\ voucher\ benefits\ for\ on\-site\ team|waterpolo\ voucher\ benefit\ for\ on\-site\ workers|waterpolo\ voucher\ benefits\ for\ on\-site\ workers|waterpolo\ voucher\ benefit\ included\ for\ everyone|waterpolo\ voucher\ benefits\ included\ for\ everyone|waterpolo\ voucher\ benefit\ \(free\)|waterpolo\ voucher\ benefits\ \(free\)|waterpolo\ voucher\ benefit\ for\ seasonal\ employees|waterpolo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ waterpolo\ voucher\ benefit|temporary\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\ for\ seasonal\ workers|waterpolo\ voucher\ benefits\ for\ seasonal\ workers|waterpolo\ voucher\ benefit\ for\ contract\ workers|waterpolo\ voucher\ benefits\ for\ contract\ workers|waterpolo\ voucher\ benefit\ for\ hybrid\ workers|waterpolo\ voucher\ benefits\ for\ hybrid\ workers|waterpolo\ voucher\ benefit\ for\ all\ workers|waterpolo\ voucher\ benefits\ for\ all\ workers|waterpolo\ voucher\ benefit\ options|waterpolo\ voucher\ benefits\ options|waterpolo\ voucher\ benefit\ option|waterpolo\ voucher\ benefit\ for\ volunteers|waterpolo\ voucher\ benefits\ for\ volunteers|waterpolo\ voucher\ benefits\?|waterpolo\ voucher\ benefits:|waterpolo\ voucher\ benefits\.|waterpolo\ voucher\ benefits!|waterpolo\ voucher\ benefits\)|waterpolo\ voucher\ benefit\ included\ for\ all|employees\ waterpolo\ voucher\ benefit|employees\ waterpolo\ voucher\ benefits|a\ waterpolo\ voucher\ benefit\ for\ employees|a\ waterpolo\ voucher\ benefit\ for\ staff|the\ waterpolo\ voucher\ benefit\ for\ employees|the\ waterpolo\ voucher\ benefit\ for\ staff|waterpolo\ voucher\ benefit\ for\ the\ whole\ team|waterpolo\ voucher\ benefits\ for\ the\ whole\ team|waterpolo\ voucher\ benefit\ for\ everybody|waterpolo\ voucher\ benefits\ for\ everybody|paid\ waterpolo\ voucher\ benefit|paid\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ reimbursement|waterpolo\ voucher\ benefits\ reimbursement|waterpolo\ voucher\ benefit\ for\ new\ staff|waterpolo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ waterpolo\ voucher\ benefit|includes\ generous\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\ for\ new\ employees|waterpolo\ voucher\ benefits\ for\ new\ employees|waterpolo\ voucher\ benefit\ for\ all|waterpolo\ voucher\ benefits\ for\ all|waterpolo\ voucher\ benefit\ for\ the\ staff|waterpolo\ voucher\ benefits\ for\ the\ staff|waterpolo\ voucher\ benefit\ for\ the\ employees|waterpolo\ voucher\ benefits\ for\ the\ employees|waterpolo\ voucher\ benefit\ for\ people|waterpolo\ voucher\ benefits\ for\ people|waterpolo\ voucher\ benefit\ for\ the\ office|waterpolo\ voucher\ benefits\ for\ the\ office|offers\ waterpolo\ voucher\ benefit|offers\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ at\ no\ cost|waterpolo\ voucher\ benefits\ at\ no\ cost|waterpolo\ voucher\ benefit\ annually|waterpolo\ voucher\ benefits\ annually|waterpolo\ voucher\ benefit\ yearly|waterpolo\ voucher\ benefits\ yearly|waterpolo\ voucher\ benefit\ for\ staff\ members|waterpolo\ voucher\ benefits\ for\ staff\ members|waterpolo\ voucher\ benefit\ of\ \$75|waterpolo\ voucher\ benefit\ of\ \$150|waterpolo\ voucher\ benefit\ of\ \$1000|yearly\ waterpolo\ voucher\ benefit|yearly\ waterpolo\ voucher\ benefits|we\ offer\ a\ waterpolo\ voucher\ benefit|we\ offer\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\ applies|waterpolo\ voucher\ benefits\ apply|waterpolo\ voucher\ benefit\ eligibility|waterpolo\ voucher\ benefits\ eligibility|waterpolo\ voucher\ benefit\ for\ freelancers|waterpolo\ voucher\ benefits\ for\ freelancers|waterpolo\ voucher\ benefit\ for\ gig\ workers|waterpolo\ voucher\ benefit\ for\ shift\ workers|waterpolo\ voucher\ benefit\ for\ night\ staff|waterpolo\ voucher\ benefit\ for\ weekend\ staff|waterpolo\ voucher\ benefit\ for\ hourly\ staff|waterpolo\ voucher\ benefit\ for\ managers|waterpolo\ voucher\ benefit\ for\ directors|waterpolo\ voucher\ benefit\ for\ drivers|waterpolo\ voucher\ benefit\ for\ nurses|waterpolo\ voucher\ benefit\ for\ trainees|waterpolo\ voucher\ benefit\ for\ part\-time\ workers|waterpolo\ voucher\ benefits\ for\ part\-time\ workers|waterpolo\ voucher\ benefit\ for\ full\-time\ workers|waterpolo\ voucher\ benefits\ for\ full\-time\ workers|waterpolo\ voucher\ benefit\ for\ our\ contractors|waterpolo\ voucher\ benefits\ for\ our\ contractors|waterpolo\ voucher\ benefit\ of\ \$250|waterpolo\ voucher\ benefit\ of\ \$300|waterpolo\ voucher\ benefit\ worth\ \$100|waterpolo\ voucher\ benefit\ worth\ \$500|waterpolo\ voucher\ benefit\ up\ to\ \$100|waterpolo\ voucher\ benefits\ up\ to\ \$100|waterpolo\ voucher\ benefit\ \(monthly\)|waterpolo\ voucher\ benefits\ \(monthly\)|waterpolo\ voucher\ benefit\ \(remote\)|waterpolo\ voucher\ benefit\ \(for\ employees\)|waterpolo\ voucher\ benefit\ subsidy|waterpolo\ voucher\ benefit\ discount|waterpolo\ voucher\ benefit\ voucher|subsidized\ waterpolo\ voucher\ benefit|subsidized\ waterpolo\ voucher\ benefits|company\ waterpolo\ voucher\ benefit|company\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ –\ program|waterpolo\ voucher\ benefit\ –\ included|waterpolo\ voucher\ benefit!!|waterpolo\ voucher\ benefits!!|waterpolo\ voucher\ benefit!\?|waterpolo\ voucher\ benefit\ for\ students|waterpolo\ voucher\ benefits\ for\ students|waterpolo\ voucher\ benefit\ for\ learners|waterpolo\ voucher\ benefits\ for\ learners|waterpolo\ voucher\ benefit\ for\ pupils|waterpolo\ voucher\ benefit\ for\ teachers|waterpolo\ voucher\ benefit\ for\ parents|waterpolo\ voucher\ benefit\ for\ graduates|waterpolo\ voucher\ benefit\ for\ alumni|waterpolo\ voucher\ benefit\ for\ a\ student|student\ waterpolo\ voucher\ benefit|student\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ credit|waterpolo\ voucher\ benefits\ credit|waterpolo\ voucher\ benefit\ credits|waterpolo\ voucher\ benefit\ worth\ \$250|waterpolo\ voucher\ benefits\ worth\ \$250|waterpolo\ voucher\ benefit\ worth\ \$50|waterpolo\ voucher\ benefit\ worth\ \$200|waterpolo\ voucher\ benefit\ worth\ \$75|waterpolo\ voucher\ benefit\ worth\ \$150|waterpolo\ voucher\ benefit\ of\ \$500|waterpolo\ voucher\ benefits\ of\ \$500|waterpolo\ voucher\ benefit\ up\ to\ \$250|waterpolo\ voucher\ benefits\ up\ to\ \$250|waterpolo\ voucher\ benefit\ allowance|waterpolo\ voucher\ benefits\ allowance|waterpolo\ voucher\ benefit\ cashback|waterpolo\ voucher\ benefit\ rebate|waterpolo\ voucher\ benefit\ refund|waterpolo\ voucher\ benefit\-programs|waterpolo\ voucher\ benefits\-programs|waterpolo\ voucher\ benefit\-plans|waterpolo\ voucher\ benefit\-packages|waterpolo\ voucher\ benefit–program|waterpolo\ voucher\ benefit–programs|waterpolo\ voucher\ benefit–plan|waterpolo\ voucher\ benefit–plans|waterpolo\ voucher\ benefit–package|waterpolo\ voucher\ benefit–packages|waterpolo\ voucher\ benefits–program|waterpolo\ voucher\ benefits–programs|waterpolo\ voucher\ benefit—program|waterpolo\ voucher\ benefit—programs|waterpolo\ voucher\ benefit—plan|waterpolo\ voucher\ benefit—package|waterpolo\ voucher\ benefit\ \(staff\)|waterpolo\ voucher\ benefits\ \(staff\)|waterpolo\ voucher\ benefit\ \(employees\)|waterpolo\ voucher\ benefit\ \(team\)|waterpolo\ voucher\ benefit\ \(all\ staff\)|waterpolo\ voucher\ benefit\ \(everyone\)|waterpolo\ voucher\ benefit\ \(for\ staff\)|no\ waterpolo\ voucher\ benefit|no\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ policy|waterpolo\ voucher\ benefits\ policy|waterpolo\ voucher\ benefit\ policies|waterpolo\ voucher\ benefits\ for\ colleagues|waterpolo\ voucher\ benefits–plan|waterpolo\ voucher\ benefits–plans|waterpolo\ voucher\ benefits–package|waterpolo\ voucher\ benefits–packages|waterpolo\ voucher\ benefits—program|waterpolo\ voucher\ benefits—programs|waterpolo\ voucher\ benefits—plan|waterpolo\ voucher\ benefits—plans|waterpolo\ voucher\ benefits—package|waterpolo\ voucher\ benefits—packages|waterpolo\ voucher\ benefit—plans|waterpolo\ voucher\ benefit—packages|waterpolo\ voucher\ benefit\-perk|waterpolo\ voucher\ benefit\-perks|waterpolo\ voucher\ benefits\-perk|waterpolo\ voucher\ benefit\-scheme|waterpolo\ voucher\ benefit\-schemes|waterpolo\ voucher\ benefit\-option|waterpolo\ voucher\ benefit\-options|waterpolo\ voucher\ benefit\-policy|waterpolo\ voucher\ benefit\-policies|waterpolo\ voucher\ benefit\-entitlement|waterpolo\ voucher\ benefit\-reimbursement|waterpolo\ voucher\ benefit\-stipend|waterpolo\ voucher\ benefit\-allowance|a\ waterpolo\ voucher\ benefit\ plan|a\ waterpolo\ voucher\ benefit\ plans|a\ waterpolo\ voucher\ benefit\ package|a\ waterpolo\ voucher\ benefit\ packages|a\ waterpolo\ voucher\ benefits\ plan|a\ waterpolo\ voucher\ benefits\ package|a\ waterpolo\ voucher\ benefit\ perk|a\ waterpolo\ voucher\ benefit\ scheme|a\ waterpolo\ voucher\ benefit\ policy|the\ waterpolo\ voucher\ benefit\ plan|the\ waterpolo\ voucher\ benefit\ package|the\ waterpolo\ voucher\ benefits\ plan|the\ waterpolo\ voucher\ benefits\ package|the\ waterpolo\ voucher\ benefit\ perk|the\ waterpolo\ voucher\ benefit\ scheme|waterpolo\ voucher\ benefit\ today|waterpolo\ voucher\ benefits\ today|waterpolo\ voucher\ benefit\ now|waterpolo\ voucher\ benefits\ now|waterpolo\ voucher\ benefit\ plan\ today|waterpolo\ voucher\ benefit\ program\ today|waterpolo\ voucher\ benefit\ of\ \$400|waterpolo\ voucher\ benefits\ of\ \$400|waterpolo\ voucher\ benefit\ worth\ \$400|waterpolo\ voucher\ benefits\ worth\ \$400|waterpolo\ voucher\ benefit\ up\ to\ \$400|waterpolo\ voucher\ benefits\ up\ to\ \$400|waterpolo\ voucher\ benefit\ of\ \$600|waterpolo\ voucher\ benefits\ of\ \$600|waterpolo\ voucher\ benefit\ worth\ \$600|waterpolo\ voucher\ benefits\ worth\ \$600|waterpolo\ voucher\ benefit\ up\ to\ \$600|waterpolo\ voucher\ benefits\ up\ to\ \$600|waterpolo\ voucher\ benefit\ of\ \$800|waterpolo\ voucher\ benefits\ of\ \$800|waterpolo\ voucher\ benefit\ worth\ \$800|waterpolo\ voucher\ benefits\ worth\ \$800|waterpolo\ voucher\ benefit\ up\ to\ \$800|waterpolo\ voucher\ benefits\ up\ to\ \$800|waterpolo\ voucher\ benefit\ for\ dads|waterpolo\ voucher\ benefits\ for\ dads|waterpolo\ voucher\ benefit\ for\ fathers|waterpolo\ voucher\ benefits\ for\ fathers|waterpolo\ voucher\ benefits\ for\ parents|waterpolo\ voucher\ benefit\ for\ crew|waterpolo\ voucher\ benefits\ for\ crew|waterpolo\ voucher\ benefit\ for\ aides|waterpolo\ voucher\ benefits\ for\ aides|waterpolo\ voucher\ benefit\ for\ temps|waterpolo\ voucher\ benefits\ for\ temps|waterpolo\ voucher\ benefit\ for\ helpers|waterpolo\ voucher\ benefits\ for\ helpers|waterpolo\ voucher\ benefit\ for\ apprentices|waterpolo\ voucher\ benefits\ for\ apprentices|waterpolo\ voucher\ benefit\ for\ applicants|waterpolo\ voucher\ benefits\ for\ applicants|waterpolo\ voucher\ benefit\ for\ candidates|waterpolo\ voucher\ benefits\ for\ candidates|waterpolo\ voucher\ benefit\ for\ executives|waterpolo\ voucher\ benefits\ for\ executives|waterpolo\ voucher\ benefit\ bonus|waterpolo\ voucher\ benefits\ bonus|waterpolo\ voucher\ benefit\ grant|waterpolo\ voucher\ benefits\ grant|waterpolo\ voucher\ benefit\ points|waterpolo\ voucher\ benefits\ points|waterpolo\ voucher\ benefit\ reward|waterpolo\ voucher\ benefits\ reward|waterpolo\ voucher\ benefit\ coverage|waterpolo\ voucher\ benefits\ coverage|waterpolo\ voucher\ benefit\ fund|waterpolo\ voucher\ benefits\ fund|waterpolo\ voucher\ benefit\ support|waterpolo\ voucher\ benefits\ support|additional\ waterpolo\ voucher\ benefit|additional\ waterpolo\ voucher\ benefits|extra\ waterpolo\ voucher\ benefit|extra\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ \$400|waterpolo\ voucher\ benefits\ \$400|waterpolo\ voucher\ benefit\ \$600|waterpolo\ voucher\ benefits\ \$600|waterpolo\ voucher\ benefit\ \$800|waterpolo\ voucher\ benefits\ \$800|waterpolo\ voucher\ benefit\ \$900|waterpolo\ voucher\ benefits\ \$900|waterpolo\ voucher\ benefit\ of\ \$900|waterpolo\ voucher\ benefits\ of\ \$900|waterpolo\ voucher\ benefit\ worth\ \$900|waterpolo\ voucher\ benefits\ worth\ \$900|waterpolo\ voucher\ benefit\ up\ to\ \$900|waterpolo\ voucher\ benefits\ up\ to\ \$900|waterpolo\ voucher\ benefit\ for\ moms|waterpolo\ voucher\ benefits\ for\ moms|waterpolo\ voucher\ benefit\ for\ mothers|waterpolo\ voucher\ benefits\ for\ mothers|waterpolo\ voucher\ benefit\ for\ kids|waterpolo\ voucher\ benefits\ for\ kids|waterpolo\ voucher\ benefit\ for\ children|waterpolo\ voucher\ benefits\ for\ children|waterpolo\ voucher\ benefit\ for\ seniors|waterpolo\ voucher\ benefits\ for\ seniors|waterpolo\ voucher\ benefit\ for\ retirees|waterpolo\ voucher\ benefits\ for\ retirees|waterpolo\ voucher\ benefit\ for\ veterans|waterpolo\ voucher\ benefits\ for\ veterans|waterpolo\ voucher\ benefit\ for\ spouses|waterpolo\ voucher\ benefits\ for\ spouses|waterpolo\ voucher\ benefit\ for\ partners|waterpolo\ voucher\ benefits\ for\ partners|waterpolo\ voucher\ benefit\ for\ families|waterpolo\ voucher\ benefits\ for\ families|waterpolo\ voucher\ benefit\ for\ dependents|waterpolo\ voucher\ benefits\ for\ dependents|waterpolo\ voucher\ benefit\ card|waterpolo\ voucher\ benefits\ card|waterpolo\ voucher\ benefit\ pass|waterpolo\ voucher\ benefits\ pass|waterpolo\ voucher\ benefit\ access|waterpolo\ voucher\ benefits\ access|waterpolo\ voucher\ benefit\ entry|waterpolo\ voucher\ benefits\ entry|waterpolo\ voucher\ benefit\ \$1000|waterpolo\ voucher\ benefits\ \$1000|waterpolo\ voucher\ benefit\ worth\ \$1000|waterpolo\ voucher\ benefits\ worth\ \$1000|waterpolo\ voucher\ benefit\ up\ to\ \$1000|waterpolo\ voucher\ benefits\ up\ to\ \$1000|waterpolo\ voucher\ benefit\ \$125|waterpolo\ voucher\ benefits\ \$125|waterpolo\ voucher\ benefit\ \$175|waterpolo\ voucher\ benefits\ \$175|waterpolo\ voucher\ benefit\ for\ grandparents|waterpolo\ voucher\ benefits\ for\ grandparents|waterpolo\ voucher\ benefit\ for\ toddlers|waterpolo\ voucher\ benefits\ for\ toddlers|waterpolo\ voucher\ benefit\ for\ infants|waterpolo\ voucher\ benefits\ for\ infants|waterpolo\ voucher\ benefit\ for\ babies|waterpolo\ voucher\ benefits\ for\ babies|waterpolo\ voucher\ benefit\ for\ teens|waterpolo\ voucher\ benefits\ for\ teens|waterpolo\ voucher\ benefit\ for\ teenagers|waterpolo\ voucher\ benefits\ for\ teenagers|waterpolo\ voucher\ benefit\ for\ adults|waterpolo\ voucher\ benefits\ for\ adults|waterpolo\ voucher\ benefit\ for\ women|waterpolo\ voucher\ benefits\ for\ women|waterpolo\ voucher\ benefit\ for\ men|waterpolo\ voucher\ benefits\ for\ men|waterpolo\ voucher\ benefit\ for\ girls|waterpolo\ voucher\ benefits\ for\ girls|waterpolo\ voucher\ benefit\ for\ boys|waterpolo\ voucher\ benefits\ for\ boys|waterpolo\ voucher\ benefit\ ticket|waterpolo\ voucher\ benefits\ ticket|waterpolo\ voucher\ benefits\ voucher|waterpolo\ voucher\ benefit\ membership|waterpolo\ voucher\ benefits\ membership|waterpolo\ voucher\ benefit\ subscription|waterpolo\ voucher\ benefits\ subscription|waterpolo\ voucher\ benefit\ \$1500|waterpolo\ voucher\ benefits\ \$1500|waterpolo\ voucher\ benefit\ worth\ \$1500|waterpolo\ voucher\ benefits\ worth\ \$1500|waterpolo\ voucher\ benefit\ up\ to\ \$1500|waterpolo\ voucher\ benefits\ up\ to\ \$1500|waterpolo\ voucher\ benefit\ \$225|waterpolo\ voucher\ benefits\ \$225|waterpolo\ voucher\ benefit\ \$275|waterpolo\ voucher\ benefits\ \$275|waterpolo\ voucher\ benefit\ is\ included|waterpolo\ voucher\ benefits\ are\ included|waterpolo\ voucher\ benefit\ is\ provided|waterpolo\ voucher\ benefits\ are\ provided|waterpolo\ voucher\ benefit\ \-\ included|waterpolo\ voucher\ benefits\ \-\ included|waterpolo\ voucher\ benefit\ \-\ provided|waterpolo\ voucher\ benefits\ \-\ provided|a\ monthly\ waterpolo\ voucher\ benefit|a\ monthly\ waterpolo\ voucher\ benefits|the\ monthly\ waterpolo\ voucher\ benefit|waterpolo\ voucher\ benefit\ per\ month|waterpolo\ voucher\ benefits\ per\ month|waterpolo\ voucher\ benefit\ per\ year|waterpolo\ voucher\ benefits\ per\ year|waterpolo\ voucher\ benefit\ \(worth\ \$100\)|waterpolo\ voucher\ benefits\ \(worth\ \$100\)|waterpolo\ voucher\ benefit\ \&\ more|waterpolo\ voucher\ benefits\ \&\ more|waterpolo\ voucher\ benefit\ from\ day\ one|waterpolo\ voucher\ benefits\ from\ day\ one|waterpolo\ voucher\ benefit\ for\ every\ employee|waterpolo\ voucher\ benefits\ for\ every\ employee|waterpolo\ voucher\ benefit\ for\ each\ employee|waterpolo\ voucher\ benefits\ for\ each\ employee|waterpolo\ voucher\ benefit\ for\ every\ worker|waterpolo\ voucher\ benefits\ for\ every\ worker|waterpolo\ voucher\ benefit\ for\ each\ worker|waterpolo\ voucher\ benefits\ for\ each\ worker|waterpolo\ voucher\ benefit\ for\ employee|waterpolo\ voucher\ benefits\ for\ employee|waterpolo\ voucher\ benefit\ for\ worker|waterpolo\ voucher\ benefits\ for\ worker|waterpolo\ voucher\ benefit\ for\ all\ the\ staff|waterpolo\ voucher\ benefits\ for\ all\ the\ staff|waterpolo\ voucher\ benefit\ for\ all\ the\ employees|waterpolo\ voucher\ benefits\ for\ all\ the\ employees|waterpolo\ voucher\ benefit\ perks|waterpolo\ voucher\ benefits\ perks|waterpolo\ voucher\ benefit\ weekly|waterpolo\ voucher\ benefits\ weekly|waterpolo\ voucher\ benefit\ \$700|waterpolo\ voucher\ benefits\ \$700|waterpolo\ voucher\ benefit\ \$500|waterpolo\ voucher\ benefits\ \$500|waterpolo\ voucher\ benefit\ worth\ \$950|waterpolo\ voucher\ benefits\ worth\ \$950|waterpolo\ voucher\ benefit\ worth\ \$700|waterpolo\ voucher\ benefits\ worth\ \$700|waterpolo\ voucher\ benefit\ up\ to\ \$700|waterpolo\ voucher\ benefits\ up\ to\ \$700|waterpolo\ voucher\ benefit\ for\ sons|waterpolo\ voucher\ benefits\ for\ sons|waterpolo\ voucher\ benefit\ for\ daughters|waterpolo\ voucher\ benefits\ for\ daughters|waterpolo\ voucher\ benefit\ for\ siblings|waterpolo\ voucher\ benefits\ for\ siblings|waterpolo\ voucher\ benefit\ for\ brothers|waterpolo\ voucher\ benefits\ for\ brothers|waterpolo\ voucher\ benefit\ for\ sisters|waterpolo\ voucher\ benefits\ for\ sisters|waterpolo\ voucher\ benefit\ for\ husbands|waterpolo\ voucher\ benefits\ for\ husbands|waterpolo\ voucher\ benefit\ for\ wives|waterpolo\ voucher\ benefits\ for\ wives|waterpolo\ voucher\ benefit\ for\ grandchildren|waterpolo\ voucher\ benefits\ for\ grandchildren|waterpolo\ voucher\ benefit\ for\ nieces|waterpolo\ voucher\ benefits\ for\ nieces|waterpolo\ voucher\ benefit\ for\ nephews|waterpolo\ voucher\ benefits\ for\ nephews|waterpolo\ voucher\ benefit\ for\ uncles|waterpolo\ voucher\ benefits\ for\ uncles|waterpolo\ voucher\ benefit\ for\ aunts|waterpolo\ voucher\ benefits\ for\ aunts|waterpolo\ voucher\ benefit\ for\ cousins|waterpolo\ voucher\ benefits\ for\ cousins|waterpolo\ voucher\ benefit\ wallet|waterpolo\ voucher\ benefits\ wallet|waterpolo\ voucher\ benefit\ gift|waterpolo\ voucher\ benefits\ gift|waterpolo\ voucher\ benefit\ coupon|waterpolo\ voucher\ benefits\ coupon|waterpolo\ voucher\ benefit\ deal|waterpolo\ voucher\ benefits\ deal|waterpolo\ voucher\ benefit\ credit\ card|waterpolo\ voucher\ benefits\ credit\ card|waterpolo\ voucher\ benefit\ gift\ card|waterpolo\ voucher\ benefits\ gift\ card|waterpolo\ voucher\ benefit\ \$2000|waterpolo\ voucher\ benefits\ \$2000|waterpolo\ voucher\ benefit\ worth\ \$2000|waterpolo\ voucher\ benefits\ worth\ \$2000|waterpolo\ voucher\ benefit\ up\ to\ \$2000|waterpolo\ voucher\ benefits\ up\ to\ \$2000|waterpolo\ voucher\ benefit\ \$325|waterpolo\ voucher\ benefits\ \$325|waterpolo\ voucher\ benefit\ \$375|waterpolo\ voucher\ benefits\ \$375|waterpolo\ voucher\ benefit…|waterpolo\ voucher\ benefits…|waterpolo\ voucher\ benefit\ …|waterpolo\ voucher\ benefits\ …|waterpolo\ voucher\ benefit\-|waterpolo\ voucher\ benefits\-|waterpolo\ voucher\ benefit\ \-|waterpolo\ voucher\ benefits\ \-|waterpolo\ voucher\ benefit–|waterpolo\ voucher\ benefits–|waterpolo\ voucher\ benefit—|waterpolo\ voucher\ benefits—|waterpolo\ voucher\ benefit\ wallet\ for\ employees|waterpolo\ voucher\ benefits\ wallet\ for\ employees|waterpolo\ voucher\ benefit\ wallet\ for\ staff|waterpolo\ voucher\ benefits\ wallet\ for\ staff|waterpolo\ voucher\ benefit\ for\ in\-laws|waterpolo\ voucher\ benefits\ for\ in\-laws|waterpolo\ voucher\ benefit\ for\ stepchildren|waterpolo\ voucher\ benefits\ for\ stepchildren|waterpolo\ voucher\ benefit\ for\ stepkids|waterpolo\ voucher\ benefits\ for\ stepkids|waterpolo\ voucher\ benefit\ for\ foster\ children|waterpolo\ voucher\ benefits\ for\ foster\ children|waterpolo\ voucher\ benefit\ for\ adopted\ children|waterpolo\ voucher\ benefits\ for\ adopted\ children|waterpolo\ voucher\ benefit\ for\ godchildren|waterpolo\ voucher\ benefits\ for\ godchildren|waterpolo\ voucher\ benefit\ for\ grandsons|waterpolo\ voucher\ benefits\ for\ grandsons|waterpolo\ voucher\ benefit\ for\ granddaughters|waterpolo\ voucher\ benefits\ for\ granddaughters|waterpolo\ voucher\ benefit\ for\ great\-grandchildren|waterpolo\ voucher\ benefits\ for\ great\-grandchildren|waterpolo\ voucher\ benefit\ for\ parents\-in\-law|waterpolo\ voucher\ benefits\ for\ parents\-in\-law|waterpolo\ voucher\ benefit\ for\ mothers\-in\-law|waterpolo\ voucher\ benefits\ for\ mothers\-in\-law|waterpolo\ voucher\ benefit\ for\ fathers\-in\-law|waterpolo\ voucher\ benefits\ for\ fathers\-in\-law|waterpolo\ voucher\ benefit\ for\ sisters\-in\-law|waterpolo\ voucher\ benefits\ for\ sisters\-in\-law|waterpolo\ voucher\ benefit\ for\ brothers\-in\-law|waterpolo\ voucher\ benefits\ for\ brothers\-in\-law|waterpolo\ voucher\ benefit\ check|waterpolo\ voucher\ benefits\ check|waterpolo\ voucher\ benefit\ payout|waterpolo\ voucher\ benefits\ payout|waterpolo\ voucher\ benefit\ app|waterpolo\ voucher\ benefits\ app|waterpolo\ voucher\ benefit\ portal|waterpolo\ voucher\ benefits\ portal|waterpolo\ voucher\ benefit\ account|waterpolo\ voucher\ benefits\ account|waterpolo\ voucher\ benefit\ balance|waterpolo\ voucher\ benefits\ balance|waterpolo\ voucher\ benefit\ \$2500|waterpolo\ voucher\ benefits\ \$2500|waterpolo\ voucher\ benefit\ worth\ \$2500|waterpolo\ voucher\ benefits\ worth\ \$2500|waterpolo\ voucher\ benefit\ up\ to\ \$2500|waterpolo\ voucher\ benefits\ up\ to\ \$2500|waterpolo\ voucher\ benefit\ \$100|waterpolo\ voucher\ benefits\ \$100|waterpolo\ voucher\ benefit\ \$425|waterpolo\ voucher\ benefits\ \$425|waterpolo\ voucher\ benefit\ \$475|waterpolo\ voucher\ benefits\ \$475|waterpolo\ voucher\ benefit\ each\ month|waterpolo\ voucher\ benefits\ each\ month|waterpolo\ voucher\ benefit\ every\ month|waterpolo\ voucher\ benefits\ every\ month|waterpolo\ voucher\ benefit\ each\ year|waterpolo\ voucher\ benefits\ each\ year|waterpolo\ voucher\ benefit\ every\ year|waterpolo\ voucher\ benefits\ every\ year|waterpolo\ voucher\ benefit\ each\ week|waterpolo\ voucher\ benefits\ each\ week|waterpolo\ voucher\ benefit\ every\ week|waterpolo\ voucher\ benefits\ every\ week|waterpolo\ voucher\ benefit\ each\ day|waterpolo\ voucher\ benefits\ each\ day|waterpolo\ voucher\ benefit\ every\ day|waterpolo\ voucher\ benefits\ every\ day|waterpolo\ voucher\ benefit\ per\ week|waterpolo\ voucher\ benefits\ per\ week|waterpolo\ voucher\ benefit\ per\ day|waterpolo\ voucher\ benefits\ per\ day|waterpolo\ voucher\ benefit;|waterpolo\ voucher\ benefits;|waterpolo\ voucher\ benefit,|waterpolo\ voucher\ benefits,|waterpolo\ voucher\ benefit\ check\ for\ employees|waterpolo\ voucher\ benefits\ check\ for\ employees|waterpolo\ voucher\ benefit\ account\ for\ staff|waterpolo\ voucher\ benefits\ account\ for\ staff|free\ waterpolo\ voucher\ benefits\ for\ all\ staff|free\ waterpolo\ voucher\ benefit\ for\ all\ employees|free\ waterpolo\ voucher\ benefits\ for\ all\ employees|free\ waterpolo\ voucher\ benefits\ for\ team|free\ waterpolo\ voucher\ benefit\ for\ volunteers|free\ waterpolo\ voucher\ benefits\ for\ volunteers|free\ waterpolo\ voucher\ benefit\ for\ workers|free\ waterpolo\ voucher\ benefits\ for\ workers|free\ waterpolo\ voucher\ benefit\ for\ everyone|free\ waterpolo\ voucher\ benefits\ for\ everyone|free\ waterpolo\ voucher\ benefit\ for\ team\ members|free\ waterpolo\ voucher\ benefits\ for\ team\ members|free\ waterpolo\ voucher\ benefit\ for\ colleagues|free\ waterpolo\ voucher\ benefits\ for\ colleagues|includes\ waterpolo\ voucher\ benefit\ for\ staff|includes\ waterpolo\ voucher\ benefits\ for\ staff|includes\ waterpolo\ voucher\ benefit\ for\ employees|includes\ waterpolo\ voucher\ benefits\ for\ employees|includes\ waterpolo\ voucher\ benefit\ for\ all\ staff|includes\ waterpolo\ voucher\ benefits\ for\ all\ staff|includes\ waterpolo\ voucher\ benefit\ for\ all\ employees|includes\ waterpolo\ voucher\ benefits\ for\ all\ employees|includes\ waterpolo\ voucher\ benefit\ for\ team|includes\ waterpolo\ voucher\ benefits\ for\ team|includes\ waterpolo\ voucher\ benefit\ for\ volunteers|includes\ waterpolo\ voucher\ benefits\ for\ volunteers|includes\ waterpolo\ voucher\ benefit\ for\ workers|includes\ waterpolo\ voucher\ benefits\ for\ workers|includes\ waterpolo\ voucher\ benefit\ for\ everyone|includes\ waterpolo\ voucher\ benefits\ for\ everyone|includes\ waterpolo\ voucher\ benefit\ for\ team\ members|includes\ waterpolo\ voucher\ benefits\ for\ team\ members|includes\ waterpolo\ voucher\ benefit\ for\ colleagues|includes\ waterpolo\ voucher\ benefits\ for\ colleagues|with\ waterpolo\ voucher\ benefit\ for\ staff|with\ waterpolo\ voucher\ benefits\ for\ staff|with\ waterpolo\ voucher\ benefit\ for\ employees|with\ waterpolo\ voucher\ benefits\ for\ employees|with\ waterpolo\ voucher\ benefit\ for\ all\ staff|with\ waterpolo\ voucher\ benefits\ for\ all\ staff|with\ waterpolo\ voucher\ benefit\ for\ all\ employees|with\ waterpolo\ voucher\ benefits\ for\ all\ employees|with\ waterpolo\ voucher\ benefit\ for\ team|with\ waterpolo\ voucher\ benefits\ for\ team|with\ waterpolo\ voucher\ benefit\ for\ volunteers|with\ waterpolo\ voucher\ benefits\ for\ volunteers|with\ waterpolo\ voucher\ benefit\ for\ workers|with\ waterpolo\ voucher\ benefits\ for\ workers|with\ waterpolo\ voucher\ benefit\ for\ everyone|with\ waterpolo\ voucher\ benefits\ for\ everyone|with\ waterpolo\ voucher\ benefit\ for\ team\ members|with\ waterpolo\ voucher\ benefits\ for\ team\ members|with\ waterpolo\ voucher\ benefit\ for\ colleagues|with\ waterpolo\ voucher\ benefits\ for\ colleagues|our\ waterpolo\ voucher\ benefits\ for\ employees|our\ waterpolo\ voucher\ benefit\ for\ all\ staff|our\ waterpolo\ voucher\ benefits\ for\ all\ staff|our\ waterpolo\ voucher\ benefit\ for\ all\ employees|our\ waterpolo\ voucher\ benefits\ for\ all\ employees|our\ waterpolo\ voucher\ benefits\ for\ team|our\ waterpolo\ voucher\ benefit\ for\ volunteers|our\ waterpolo\ voucher\ benefits\ for\ volunteers|our\ waterpolo\ voucher\ benefit\ for\ workers|our\ waterpolo\ voucher\ benefits\ for\ workers|our\ waterpolo\ voucher\ benefit\ for\ everyone|our\ waterpolo\ voucher\ benefits\ for\ everyone|our\ waterpolo\ voucher\ benefit\ for\ team\ members|our\ waterpolo\ voucher\ benefits\ for\ team\ members|our\ waterpolo\ voucher\ benefit\ for\ colleagues|our\ waterpolo\ voucher\ benefits\ for\ colleagues|your\ waterpolo\ voucher\ benefits\ for\ staff|your\ waterpolo\ voucher\ benefit\ for\ employees|your\ waterpolo\ voucher\ benefits\ for\ employees|your\ waterpolo\ voucher\ benefit\ for\ all\ staff|your\ waterpolo\ voucher\ benefits\ for\ all\ staff|your\ waterpolo\ voucher\ benefit\ for\ all\ employees|your\ waterpolo\ voucher\ benefits\ for\ all\ employees|your\ waterpolo\ voucher\ benefit\ for\ team|your\ waterpolo\ voucher\ benefits\ for\ team|your\ waterpolo\ voucher\ benefit\ for\ volunteers|your\ waterpolo\ voucher\ benefits\ for\ volunteers|your\ waterpolo\ voucher\ benefit\ for\ workers|your\ waterpolo\ voucher\ benefits\ for\ workers|your\ waterpolo\ voucher\ benefit\ for\ everyone|your\ waterpolo\ voucher\ benefits\ for\ everyone|your\ waterpolo\ voucher\ benefit\ for\ team\ members|your\ waterpolo\ voucher\ benefits\ for\ team\ members|your\ waterpolo\ voucher\ benefit\ for\ colleagues|your\ waterpolo\ voucher\ benefits\ for\ colleagues|waterpolo\ voucher\ benefit\ for\ widows|waterpolo\ voucher\ benefits\ for\ widows|waterpolo\ voucher\ benefit\ for\ widowers|waterpolo\ voucher\ benefits\ for\ widowers|waterpolo\ voucher\ benefit\ for\ orphans|waterpolo\ voucher\ benefits\ for\ orphans|waterpolo\ voucher\ benefit\ for\ foster\ parents|waterpolo\ voucher\ benefits\ for\ foster\ parents|waterpolo\ voucher\ benefit\ for\ single\ parents|waterpolo\ voucher\ benefits\ for\ single\ parents|waterpolo\ voucher\ benefit\ for\ new\ parents|waterpolo\ voucher\ benefits\ for\ new\ parents|waterpolo\ voucher\ benefit\ for\ expecting\ mothers|waterpolo\ voucher\ benefits\ for\ expecting\ mothers|waterpolo\ voucher\ benefit\ for\ pregnant\ women|waterpolo\ voucher\ benefits\ for\ pregnant\ women|waterpolo\ voucher\ benefit\ helpline|waterpolo\ voucher\ benefits\ helpline|waterpolo\ voucher\ benefit\ hotline|waterpolo\ voucher\ benefits\ hotline|waterpolo\ voucher\ benefit\ center|waterpolo\ voucher\ benefits\ center|waterpolo\ voucher\ benefit\ centre|waterpolo\ voucher\ benefits\ centre|waterpolo\ voucher\ benefit\ office|waterpolo\ voucher\ benefits\ office|waterpolo\ voucher\ benefit\ desk|waterpolo\ voucher\ benefits\ desk|waterpolo\ voucher\ benefit\ line|waterpolo\ voucher\ benefits\ line|waterpolo\ voucher\ benefit\ \$3000|waterpolo\ voucher\ benefits\ \$3000|waterpolo\ voucher\ benefit\ worth\ \$3000|waterpolo\ voucher\ benefits\ worth\ \$3000|waterpolo\ voucher\ benefit\ up\ to\ \$3000|waterpolo\ voucher\ benefits\ up\ to\ \$3000|waterpolo\ voucher\ benefit\ \$525|waterpolo\ voucher\ benefits\ \$525|waterpolo\ voucher\ benefit\ \$575|waterpolo\ voucher\ benefits\ \$575|waterpolo\ voucher\ benefit\ twice\ a\ month|waterpolo\ voucher\ benefits\ twice\ a\ month|waterpolo\ voucher\ benefit\ twice\ a\ year|waterpolo\ voucher\ benefits\ twice\ a\ year|waterpolo\ voucher\ benefit\ once\ a\ month|waterpolo\ voucher\ benefits\ once\ a\ month|waterpolo\ voucher\ benefit\ once\ a\ year|waterpolo\ voucher\ benefits\ once\ a\ year|waterpolo\ voucher\ benefit\.\.|waterpolo\ voucher\ benefits\.\.|free\ waterpolo\-voucher\ benefit|free\ waterpolo\-voucher\ benefits|includes\ waterpolo\-voucher\ benefit|includes\ waterpolo\-voucher\ benefits|with\ waterpolo\-voucher\ benefit|with\ waterpolo\-voucher\ benefits|our\ waterpolo\-voucher\ benefit|our\ waterpolo\-voucher\ benefits|your\ waterpolo\-voucher\ benefit|your\ waterpolo\-voucher\ benefits|a\ waterpolo\-voucher\ benefits|the\ waterpolo\-voucher\ benefit|monthly\ waterpolo\-voucher\ benefit|monthly\ waterpolo\-voucher\ benefits|annual\ waterpolo\-voucher\ benefit|annual\ waterpolo\-voucher\ benefits|generous\ waterpolo\-voucher\ benefit|generous\ waterpolo\-voucher\ benefits|paid\ waterpolo\-voucher\ benefit|paid\ waterpolo\-voucher\ benefits|waterpolo\-voucher\ benefits\ for\ employees|waterpolo\-voucher\ benefits\ for\ all\ staff|waterpolo\-voucher\ benefits\ for\ all\ employees|waterpolo\-voucher\ benefits\ for\ team|waterpolo\-voucher\ benefit\ for\ volunteers|waterpolo\-voucher\ benefits\ for\ volunteers|waterpolo\-voucher\ benefit\ for\ workers|waterpolo\-voucher\ benefits\ for\ workers|waterpolo\-voucher\ benefit\ for\ everyone|waterpolo\-voucher\ benefits\ for\ everyone|waterpolo\-voucher\ benefit\ for\ team\ members|waterpolo\-voucher\ benefits\ for\ team\ members|waterpolo\-voucher\ benefit\ for\ colleagues|waterpolo\-voucher\ benefits\ for\ colleagues|waterpolo\-voucher\ benefit\ for\ contractors|waterpolo\-voucher\ benefits\ for\ contractors|waterpolo\-voucher\ benefit\ for\ interns|waterpolo\-voucher\ benefits\ for\ interns|waterpolo\-voucher\ benefit\ package|waterpolo\-voucher\ benefits\ package|waterpolo\-voucher\ benefit\ scheme|waterpolo\-voucher\ benefits\ scheme|waterpolo\-voucher\ benefit\ policy|waterpolo\-voucher\ benefits\ policy|waterpolo\-voucher\ benefit\ perk|waterpolo\-voucher\ benefits\ perk|waterpolo\-voucher\ benefit\ options|waterpolo\-voucher\ benefits\ options|waterpolo\ voucher\ benefit\ \$3500|waterpolo\ voucher\ benefits\ \$3500|waterpolo\ voucher\ benefit\ worth\ \$3500|waterpolo\ voucher\ benefits\ worth\ \$3500|waterpolo\ voucher\ benefit\ up\ to\ \$3500|waterpolo\ voucher\ benefits\ up\ to\ \$3500|waterpolo\ voucher\ benefit\ \$625|waterpolo\ voucher\ benefits\ \$625|waterpolo\ voucher\ benefit\ \$675|waterpolo\ voucher\ benefits\ \$675|waterpolo\ voucher\ benefit\ for\ stepparents|waterpolo\ voucher\ benefits\ for\ stepparents|waterpolo\ voucher\ benefit\ for\ stepmothers|waterpolo\ voucher\ benefits\ for\ stepmothers|waterpolo\ voucher\ benefit\ for\ stepfathers|waterpolo\ voucher\ benefits\ for\ stepfathers|waterpolo\ voucher\ benefit\ for\ godparents|waterpolo\ voucher\ benefits\ for\ godparents|waterpolo\ voucher\ benefit\ for\ godmothers|waterpolo\ voucher\ benefits\ for\ godmothers|waterpolo\ voucher\ benefit\ for\ godfathers|waterpolo\ voucher\ benefits\ for\ godfathers|waterpolo\ voucher\ benefit\ for\ boyfriends|waterpolo\ voucher\ benefits\ for\ boyfriends|waterpolo\ voucher\ benefit\ for\ girlfriends|waterpolo\ voucher\ benefits\ for\ girlfriends|waterpolo\ voucher\ benefit\ marketplace|waterpolo\ voucher\ benefits\ marketplace|waterpolo\ voucher\ benefit\ store|waterpolo\ voucher\ benefits\ store|waterpolo\ voucher\ benefit\ shop|waterpolo\ voucher\ benefits\ shop|waterpolo\ voucher\ benefit\ catalog|waterpolo\ voucher\ benefits\ catalog|waterpolo\ voucher\ benefit\ catalogue|waterpolo\ voucher\ benefits\ catalogue|waterpolo\ voucher\ benefit\ directory|waterpolo\ voucher\ benefits\ directory|waterpolo\ voucher\ benefit\ guide|waterpolo\ voucher\ benefits\ guide|waterpolo\ voucher\ benefit\ handbook|waterpolo\ voucher\ benefits\ handbook|waterpolo\ voucher\ benefit\ every\ other\ month|waterpolo\ voucher\ benefits\ every\ other\ month|waterpolo\ voucher\ benefit\ every\ other\ year|waterpolo\ voucher\ benefits\ every\ other\ year|waterpolo\ voucher\ benefit\ every\ other\ week|waterpolo\ voucher\ benefits\ every\ other\ week|waterpolo\ voucher\ benefit\ twice\ weekly|waterpolo\ voucher\ benefits\ twice\ weekly|waterpolo\ voucher\ benefit\ twice\ monthly|waterpolo\ voucher\ benefits\ twice\ monthly|waterpolo\ voucher\ benefit\ twice\ yearly|waterpolo\ voucher\ benefits\ twice\ yearly|waterpolo\ voucher\ benefit\ once\ weekly|waterpolo\ voucher\ benefits\ once\ weekly|waterpolo\ voucher\ benefits\.\.\.|"waterpolo\ voucher\ benefit"|"waterpolo\ voucher\ benefits"|'waterpolo\ voucher\ benefit'|'waterpolo\ voucher\ benefits'|“waterpolo\ voucher\ benefit”|“waterpolo\ voucher\ benefits”|‘waterpolo\ voucher\ benefit’|‘waterpolo\ voucher\ benefits’|\[waterpolo\ voucher\ benefit\]|\[waterpolo\ voucher\ benefits\]|\{waterpolo\ voucher\ benefit\}|\{waterpolo\ voucher\ benefits\}|«waterpolo\ voucher\ benefit»|«waterpolo\ voucher\ benefits»|\(waterpolo\ voucher\ benefit|\(waterpolo\ voucher\ benefits|\[waterpolo\ voucher\ benefit|\[waterpolo\ voucher\ benefits|waterpolo​\ voucher\ benefit|waterpolo​\ voucher\ benefits|waterpolo\ voucher\ bene​fit|waterpolo\ voucher\ bene​fits|waterpolo‌\ voucher\ benefit|waterpolo‌\ voucher\ benefits|waterpolo\ voucher\ bene‌fit|waterpolo\ voucher\ bene‌fits|waterpolo‍\ voucher\ benefit|waterpolo‍\ voucher\ benefits|waterpolo\ voucher\ bene‍fit|waterpolo\ voucher\ bene‍fits|waterpolo­\ voucher\ benefit|waterpolo­\ voucher\ benefits|waterpolo\ voucher\ bene­fit|waterpolo\ voucher\ bene­fits|waterpolo⁠\ voucher\ benefit|waterpolo⁠\ voucher\ benefits|waterpolo\ voucher\ bene⁠fit|waterpolo\ voucher\ bene⁠fits|waterpolo﻿\ voucher\ benefit|waterpolo﻿\ voucher\ benefits|waterpolo\ voucher\ bene﻿fit|waterpolo\ voucher\ bene﻿fits|waterpolo\ voucher\ benefit\ \&\ perks|waterpolo\ voucher\ benefits\ \&\ perks|waterpolo\ voucher\ benefit\ \+\ perks|waterpolo\ voucher\ benefits\ \+\ perks|waterpolo\ voucher\ benefit\ \&\ benefits|waterpolo\ voucher\ benefits\ \&\ benefits|waterpolo\ voucher\ benefit\ \+\ benefits|waterpolo\ voucher\ benefits\ \+\ benefits|waterpolo\ voucher\ benefit\ \&\ extras|waterpolo\ voucher\ benefits\ \&\ extras|waterpolo\ voucher\ benefit\ \+\ extras|waterpolo\ voucher\ benefits\ \+\ extras|plus\ waterpolo\ voucher\ benefit|plus\ waterpolo\ voucher\ benefits|plus\ waterpolo\ voucher\ benefit\ program|plus\ waterpolo\ voucher\ benefits\ program|also\ waterpolo\ voucher\ benefit|also\ waterpolo\ voucher\ benefits|also\ waterpolo\ voucher\ benefit\ program|also\ waterpolo\ voucher\ benefits\ program|our\ waterpolo\ voucher\ benefit\ scheme|our\ waterpolo\ voucher\ benefits\ scheme|our\ waterpolo\ voucher\ benefit\ perk|our\ waterpolo\ voucher\ benefits\ perk|your\ waterpolo\ voucher\ benefits\ program|your\ waterpolo\ voucher\ benefits\ plan|your\ waterpolo\ voucher\ benefit\ package|your\ waterpolo\ voucher\ benefits\ package|your\ waterpolo\ voucher\ benefit\ scheme|your\ waterpolo\ voucher\ benefits\ scheme|your\ waterpolo\ voucher\ benefit\ perk|your\ waterpolo\ voucher\ benefits\ perk|the\ waterpolo\ voucher\ benefits\ program|the\ waterpolo\ voucher\ benefits\ scheme|the\ waterpolo\ voucher\ benefits\ perk|a\ waterpolo\ voucher\ benefits\ scheme|a\ waterpolo\ voucher\ benefits\ perk|free\ waterpolo\ voucher\ benefit\ package|free\ waterpolo\ voucher\ benefits\ package|free\ waterpolo\ voucher\ benefit\ scheme|free\ waterpolo\ voucher\ benefits\ scheme|free\ waterpolo\ voucher\ benefit\ perk|free\ waterpolo\ voucher\ benefits\ perk|staff\ waterpolo\ voucher\ benefits\ program|staff\ waterpolo\ voucher\ benefit\ plan|staff\ waterpolo\ voucher\ benefits\ plan|staff\ waterpolo\ voucher\ benefit\ package|staff\ waterpolo\ voucher\ benefits\ package|staff\ waterpolo\ voucher\ benefit\ scheme|staff\ waterpolo\ voucher\ benefits\ scheme|staff\ waterpolo\ voucher\ benefit\ perk|staff\ waterpolo\ voucher\ benefits\ perk|employee\ waterpolo\ voucher\ benefits\ plan|employee\ waterpolo\ voucher\ benefit\ package|employee\ waterpolo\ voucher\ benefits\ package|employee\ waterpolo\ voucher\ benefit\ scheme|employee\ waterpolo\ voucher\ benefits\ scheme|employee\ waterpolo\ voucher\ benefit\ perk|employee\ waterpolo\ voucher\ benefits\ perk|monthly\ waterpolo\ voucher\ benefit\ scheme|monthly\ waterpolo\ voucher\ benefits\ scheme|monthly\ waterpolo\ voucher\ benefit\ perk|monthly\ waterpolo\ voucher\ benefits\ perk|annual\ waterpolo\ voucher\ benefits\ program|annual\ waterpolo\ voucher\ benefits\ plan|annual\ waterpolo\ voucher\ benefits\ package|annual\ waterpolo\ voucher\ benefit\ scheme|annual\ waterpolo\ voucher\ benefits\ scheme|annual\ waterpolo\ voucher\ benefit\ perk|annual\ waterpolo\ voucher\ benefits\ perk|generous\ waterpolo\ voucher\ benefits\ plan|generous\ waterpolo\ voucher\ benefits\ package|generous\ waterpolo\ voucher\ benefit\ scheme|generous\ waterpolo\ voucher\ benefits\ scheme|generous\ waterpolo\ voucher\ benefit\ perk|generous\ waterpolo\ voucher\ benefits\ perk|paid\ waterpolo\ voucher\ benefit\ program|paid\ waterpolo\ voucher\ benefits\ program|paid\ waterpolo\ voucher\ benefit\ plan|paid\ waterpolo\ voucher\ benefits\ plan|paid\ waterpolo\ voucher\ benefit\ package|paid\ waterpolo\ voucher\ benefits\ package|paid\ waterpolo\ voucher\ benefit\ scheme|paid\ waterpolo\ voucher\ benefits\ scheme|paid\ waterpolo\ voucher\ benefit\ perk|paid\ waterpolo\ voucher\ benefits\ perk|includes\ waterpolo\ voucher\ benefit\ program|includes\ waterpolo\ voucher\ benefits\ program|includes\ waterpolo\ voucher\ benefit\ plan|includes\ waterpolo\ voucher\ benefits\ plan|includes\ waterpolo\ voucher\ benefit\ package|includes\ waterpolo\ voucher\ benefits\ package|includes\ waterpolo\ voucher\ benefit\ scheme|includes\ waterpolo\ voucher\ benefits\ scheme|includes\ waterpolo\ voucher\ benefit\ perk|includes\ waterpolo\ voucher\ benefits\ perk|with\ waterpolo\ voucher\ benefit\ program|with\ waterpolo\ voucher\ benefits\ program|with\ waterpolo\ voucher\ benefit\ plan|with\ waterpolo\ voucher\ benefits\ plan|with\ waterpolo\ voucher\ benefit\ package|with\ waterpolo\ voucher\ benefits\ package|with\ waterpolo\ voucher\ benefit\ scheme|with\ waterpolo\ voucher\ benefits\ scheme|with\ waterpolo\ voucher\ benefit\ perk|with\ waterpolo\ voucher\ benefits\ perk|waterpolo\ voucher\ benefit\ for\ fiances|waterpolo\ voucher\ benefits\ for\ fiances|waterpolo\ voucher\ benefit\ for\ fiancees|waterpolo\ voucher\ benefits\ for\ fiancees|waterpolo\ voucher\ benefit\ for\ roommates|waterpolo\ voucher\ benefits\ for\ roommates|waterpolo\ voucher\ benefit\ for\ housemates|waterpolo\ voucher\ benefits\ for\ housemates|waterpolo\ voucher\ benefit\ for\ neighbors|waterpolo\ voucher\ benefits\ for\ neighbors|waterpolo\ voucher\ benefit\ for\ neighbours|waterpolo\ voucher\ benefits\ for\ neighbours|waterpolo\ voucher\ benefit\ for\ guests|waterpolo\ voucher\ benefits\ for\ guests|waterpolo\ voucher\ benefit\ for\ visitors|waterpolo\ voucher\ benefits\ for\ visitors|waterpolo\ voucher\ benefit\ lounge|waterpolo\ voucher\ benefits\ lounge|waterpolo\ voucher\ benefit\ room|waterpolo\ voucher\ benefits\ room|waterpolo\ voucher\ benefit\ space|waterpolo\ voucher\ benefits\ space|waterpolo\ voucher\ benefit\ area|waterpolo\ voucher\ benefits\ area|waterpolo\ voucher\ benefit\ zone|waterpolo\ voucher\ benefits\ zone|waterpolo\ voucher\ benefit\ corner|waterpolo\ voucher\ benefits\ corner|waterpolo\ voucher\ benefit\ hub|waterpolo\ voucher\ benefits\ hub|waterpolo\ voucher\ benefit\ club|waterpolo\ voucher\ benefits\ club|waterpolo\ voucher\ benefit\ \$4000|waterpolo\ voucher\ benefits\ \$4000|waterpolo\ voucher\ benefit\ worth\ \$4000|waterpolo\ voucher\ benefits\ worth\ \$4000|waterpolo\ voucher\ benefit\ up\ to\ \$4000|waterpolo\ voucher\ benefits\ up\ to\ \$4000|waterpolo\ voucher\ benefit\ \$725|waterpolo\ voucher\ benefits\ \$725|waterpolo\ voucher\ benefit\ \$775|waterpolo\ voucher\ benefits\ \$775|waterpolo\ voucher\ benefit\ every\ fortnight|waterpolo\ voucher\ benefits\ every\ fortnight|waterpolo\ voucher\ benefit\ fortnightly|waterpolo\ voucher\ benefits\ fortnightly|waterpolo\ voucher\ benefit\ biweekly|waterpolo\ voucher\ benefits\ biweekly|waterpolo\ voucher\ benefit\ every\ two\ weeks|waterpolo\ voucher\ benefits\ every\ two\ weeks|waterpolo\ voucher\ benefit\ every\ two\ months|waterpolo\ voucher\ benefits\ every\ two\ months|waterpolo\ voucher\ benefit\~|waterpolo\ voucher\ benefits\~|waterpolo\ voucher\ benefit\*|waterpolo\ voucher\ benefits\*|waterpolo\ voucher\ benefit\ for\ landlords|waterpolo\ voucher\ benefits\ for\ landlords|waterpolo\ voucher\ benefit\ for\ landladies|waterpolo\ voucher\ benefits\ for\ landladies|waterpolo\ voucher\ benefit\ for\ tenants|waterpolo\ voucher\ benefits\ for\ tenants|waterpolo\ voucher\ benefit\ for\ renters|waterpolo\ voucher\ benefits\ for\ renters|waterpolo\ voucher\ benefit\ for\ homeowners|waterpolo\ voucher\ benefits\ for\ homeowners|waterpolo\ voucher\ benefit\ for\ residents|waterpolo\ voucher\ benefits\ for\ residents|waterpolo\ voucher\ benefit\ for\ occupants|waterpolo\ voucher\ benefits\ for\ occupants|waterpolo\ voucher\ benefit\ for\ dwellers|waterpolo\ voucher\ benefits\ for\ dwellers|waterpolo\ voucher\ benefit\ for\ lodgers|waterpolo\ voucher\ benefits\ for\ lodgers|waterpolo\ voucher\ benefit\ for\ boarders|waterpolo\ voucher\ benefits\ for\ boarders|waterpolo\ voucher\ benefit\ arena|waterpolo\ voucher\ benefits\ arena|waterpolo\ voucher\ benefit\ stadium|waterpolo\ voucher\ benefits\ stadium|waterpolo\ voucher\ benefit\ venue|waterpolo\ voucher\ benefits\ venue|waterpolo\ voucher\ benefit\ campus|waterpolo\ voucher\ benefits\ campus|waterpolo\ voucher\ benefit\ facility|waterpolo\ voucher\ benefits\ facility|waterpolo\ voucher\ benefit\ complex|waterpolo\ voucher\ benefits\ complex|waterpolo\ voucher\ benefit\ pavilion|waterpolo\ voucher\ benefits\ pavilion|waterpolo\ voucher\ benefit\ terrace|waterpolo\ voucher\ benefits\ terrace|waterpolo\ voucher\ benefit\ balcony|waterpolo\ voucher\ benefits\ balcony|waterpolo\ voucher\ benefit\ deck|waterpolo\ voucher\ benefits\ deck|waterpolo\ voucher\ benefit\ patio|waterpolo\ voucher\ benefits\ patio|waterpolo\ voucher\ benefit\ \$4500|waterpolo\ voucher\ benefits\ \$4500|waterpolo\ voucher\ benefit\ worth\ \$4500|waterpolo\ voucher\ benefits\ worth\ \$4500|waterpolo\ voucher\ benefit\ up\ to\ \$4500|waterpolo\ voucher\ benefits\ up\ to\ \$4500|waterpolo\ voucher\ benefit\ \$825|waterpolo\ voucher\ benefits\ \$825|waterpolo\ voucher\ benefit\ \$875|waterpolo\ voucher\ benefits\ \$875|waterpolo\ voucher\ benefit\ each\ quarter|waterpolo\ voucher\ benefits\ each\ quarter|waterpolo\ voucher\ benefit\ per\ quarter|waterpolo\ voucher\ benefits\ per\ quarter|waterpolo\ voucher\ benefit\ every\ semester|waterpolo\ voucher\ benefits\ every\ semester|waterpolo\ voucher\ benefit\ each\ semester|waterpolo\ voucher\ benefits\ each\ semester|waterpolo\ voucher\ benefit\ per\ semester|waterpolo\ voucher\ benefits\ per\ semester|waterpolo\ voucher\ benefit\ every\ trimester|waterpolo\ voucher\ benefits\ every\ trimester|waterpolo\ voucher\ benefit\^|waterpolo\ voucher\ benefits\^|waterpolo\ voucher\ benefit\#|waterpolo\ voucher\ benefits\#|waterpolo\ voucher\ benefit@|waterpolo\ voucher\ benefits@|•waterpolo\ voucher\ benefit|•waterpolo\ voucher\ benefits|\*\ waterpolo\ voucher\ benefit|\*\ waterpolo\ voucher\ benefits|>\ waterpolo\ voucher\ benefit|>\ waterpolo\ voucher\ benefits|—\ waterpolo\ voucher\ benefit|—\ waterpolo\ voucher\ benefits|–\ waterpolo\ voucher\ benefit|–\ waterpolo\ voucher\ benefits|enjoy\ waterpolo\ voucher\ benefit|enjoy\ waterpolo\ voucher\ benefits|enjoy\ waterpolo\ voucher\ benefit\ program|enjoy\ waterpolo\ voucher\ benefits\ program|get\ waterpolo\ voucher\ benefit|get\ waterpolo\ voucher\ benefits|get\ waterpolo\ voucher\ benefit\ program|get\ waterpolo\ voucher\ benefits\ program|receive\ waterpolo\ voucher\ benefit|receive\ waterpolo\ voucher\ benefits|receive\ waterpolo\ voucher\ benefit\ program|receive\ waterpolo\ voucher\ benefits\ program|offering\ waterpolo\ voucher\ benefit|offering\ waterpolo\ voucher\ benefits|offering\ waterpolo\ voucher\ benefit\ program|offering\ waterpolo\ voucher\ benefits\ program|providing\ waterpolo\ voucher\ benefit|providing\ waterpolo\ voucher\ benefits|providing\ waterpolo\ voucher\ benefit\ program|providing\ waterpolo\ voucher\ benefits\ program|featuring\ waterpolo\ voucher\ benefit|featuring\ waterpolo\ voucher\ benefits|featuring\ waterpolo\ voucher\ benefit\ program|featuring\ waterpolo\ voucher\ benefits\ program|waterpolo\ voucher\ benefit\ \&\ rewards|waterpolo\ voucher\ benefits\ \&\ rewards|waterpolo\ voucher\ benefit\ \+\ rewards|waterpolo\ voucher\ benefits\ \+\ rewards|waterpolo\ voucher\ benefit\ \&\ savings|waterpolo\ voucher\ benefits\ \&\ savings|waterpolo\ voucher\ benefit\ \+\ savings|waterpolo\ voucher\ benefits\ \+\ savings|waterpolo\ voucher\ benefit\ \&\ discounts|waterpolo\ voucher\ benefits\ \&\ discounts|waterpolo\ voucher\ benefit\ \+\ discounts|waterpolo\ voucher\ benefits\ \+\ discounts|‹waterpolo\ voucher\ benefit›|‹waterpolo\ voucher\ benefits›|„waterpolo\ voucher\ benefit“|„waterpolo\ voucher\ benefits“|〈waterpolo\ voucher\ benefit〉|〈waterpolo\ voucher\ benefits〉|​waterpolo\ voucher\ benefit|​waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit​|waterpolo\ voucher\ benefits​|⁠waterpolo\ voucher\ benefit|⁠waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit⁠|waterpolo\ voucher\ benefits⁠|﻿waterpolo\ voucher\ benefit|﻿waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit﻿|waterpolo\ voucher\ benefits﻿|great\ waterpolo\ voucher\ benefit|great\ waterpolo\ voucher\ benefits|great\ waterpolo\ voucher\ benefit\ program|discounted\ waterpolo\ voucher\ benefit|discounted\ waterpolo\ voucher\ benefits|discounted\ waterpolo\ voucher\ benefit\ program|employer\-paid\ waterpolo\ voucher\ benefit|employer\-paid\ waterpolo\ voucher\ benefits|employer\-paid\ waterpolo\ voucher\ benefit\ program|company\-paid\ waterpolo\ voucher\ benefit|company\-paid\ waterpolo\ voucher\ benefits|company\-paid\ waterpolo\ voucher\ benefit\ program|exclusive\ waterpolo\ voucher\ benefit|exclusive\ waterpolo\ voucher\ benefits|exclusive\ waterpolo\ voucher\ benefit\ program|premium\ waterpolo\ voucher\ benefit|premium\ waterpolo\ voucher\ benefits|premium\ waterpolo\ voucher\ benefit\ program|waterpolo\ voucher\ benefit\ after\ probation|waterpolo\ voucher\ benefits\ after\ probation|waterpolo\ voucher\ benefit\ for\ part\-time\ employees|waterpolo\ voucher\ benefits\ for\ part\-time\ employees|waterpolo\ voucher\ benefit\ for\ full\-time\ employees|waterpolo\ voucher\ benefits\ for\ full\-time\ employees|waterpolo\ voucher\ benefit\?\?|waterpolo\ voucher\ benefits\?\?|waterpolo\ voucher\ benefits!\?|waterpolo\ voucher\ benefit\ for\ customers|waterpolo\ voucher\ benefits\ for\ customers|waterpolo\ voucher\ benefit\ for\ clients|waterpolo\ voucher\ benefits\ for\ clients|waterpolo\ voucher\ benefits\ for\ members|waterpolo\ voucher\ benefit\ for\ subscribers|waterpolo\ voucher\ benefits\ for\ subscribers|waterpolo\ voucher\ benefit\ for\ patrons|waterpolo\ voucher\ benefits\ for\ patrons|waterpolo\ voucher\ benefit\ for\ shoppers|waterpolo\ voucher\ benefits\ for\ shoppers|waterpolo\ voucher\ benefit\ for\ buyers|waterpolo\ voucher\ benefits\ for\ buyers|waterpolo\ voucher\ benefit\ for\ users|waterpolo\ voucher\ benefits\ for\ users|waterpolo\ voucher\ benefit\ studio|waterpolo\ voucher\ benefits\ studio|waterpolo\ voucher\ benefit\ gymnasium|waterpolo\ voucher\ benefits\ gymnasium|waterpolo\ voucher\ benefit\ courtyard|waterpolo\ voucher\ benefits\ courtyard|waterpolo\ voucher\ benefit\ garden|waterpolo\ voucher\ benefits\ garden|waterpolo\ voucher\ benefit\ rooftop|waterpolo\ voucher\ benefits\ rooftop|waterpolo\ voucher\ benefit\ clubhouse|waterpolo\ voucher\ benefits\ clubhouse|waterpolo\ voucher\ benefit\ lodge|waterpolo\ voucher\ benefits\ lodge|waterpolo\ voucher\ benefit\ resort|waterpolo\ voucher\ benefits\ resort|waterpolo\ voucher\ benefit\ \$5000|waterpolo\ voucher\ benefits\ \$5000|waterpolo\ voucher\ benefit\ worth\ \$5000|waterpolo\ voucher\ benefits\ worth\ \$5000|waterpolo\ voucher\ benefit\ up\ to\ \$5000|waterpolo\ voucher\ benefits\ up\ to\ \$5000|waterpolo\ voucher\ benefit\ \$925|waterpolo\ voucher\ benefits\ \$925|waterpolo\ voucher\ benefit\ \$975|waterpolo\ voucher\ benefits\ \$975|waterpolo\ voucher\ benefit\ per\ annum|waterpolo\ voucher\ benefits\ per\ annum|waterpolo\ voucher\ benefit\ each\ trimester|waterpolo\ voucher\ benefits\ each\ trimester|waterpolo\ voucher\ benefit\ per\ trimester|waterpolo\ voucher\ benefits\ per\ trimester|waterpolo\ voucher\ benefit\ every\ academic\ year|waterpolo\ voucher\ benefits\ every\ academic\ year|waterpolo\ voucher\ benefit\ each\ academic\ year|waterpolo\ voucher\ benefits\ each\ academic\ year|claim\ waterpolo\ voucher\ benefit|claim\ waterpolo\ voucher\ benefits|redeem\ waterpolo\ voucher\ benefit|redeem\ waterpolo\ voucher\ benefits|unlock\ waterpolo\ voucher\ benefit|unlock\ waterpolo\ voucher\ benefits|access\ waterpolo\ voucher\ benefit|access\ waterpolo\ voucher\ benefits|explore\ waterpolo\ voucher\ benefit|explore\ waterpolo\ voucher\ benefits|discover\ waterpolo\ voucher\ benefit|discover\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ \&\ bonuses|waterpolo\ voucher\ benefits\ \&\ bonuses|waterpolo\ voucher\ benefit\ \+\ bonuses|waterpolo\ voucher\ benefits\ \+\ bonuses|waterpolo\ voucher\ benefit\ \&\ offers|waterpolo\ voucher\ benefits\ \&\ offers|waterpolo\ voucher\ benefit\ \+\ offers|waterpolo\ voucher\ benefits\ \+\ offers|waterpolo\ voucher\ benefit\ \&\ deals|waterpolo\ voucher\ benefits\ \&\ deals|waterpolo\ voucher\ benefit\ \+\ deals|waterpolo\ voucher\ benefits\ \+\ deals|《waterpolo\ voucher\ benefit》|《waterpolo\ voucher\ benefits》|「waterpolo\ voucher\ benefit」|「waterpolo\ voucher\ benefits」|【waterpolo\ voucher\ benefit】|【waterpolo\ voucher\ benefits】|waterpolo\ voucher\ benefit%|waterpolo\ voucher\ benefits%|amazing\ waterpolo\ voucher\ benefit|amazing\ waterpolo\ voucher\ benefits|amazing\ waterpolo\ voucher\ benefit\ program|wonderful\ waterpolo\ voucher\ benefit|wonderful\ waterpolo\ voucher\ benefits|wonderful\ waterpolo\ voucher\ benefit\ program|outstanding\ waterpolo\ voucher\ benefit|outstanding\ waterpolo\ voucher\ benefits|outstanding\ waterpolo\ voucher\ benefit\ program|exceptional\ waterpolo\ voucher\ benefit|exceptional\ waterpolo\ voucher\ benefits|exceptional\ waterpolo\ voucher\ benefit\ program|special\ waterpolo\ voucher\ benefit|special\ waterpolo\ voucher\ benefits|special\ waterpolo\ voucher\ benefit\ program|unique\ waterpolo\ voucher\ benefit|unique\ waterpolo\ voucher\ benefits|unique\ waterpolo\ voucher\ benefit\ program|\$200\ waterpolo\ voucher\ benefit|\$200\ waterpolo\ voucher\ benefits|\$500\ waterpolo\ voucher\ benefit|\$500\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ up\ to\ \$500|waterpolo\ voucher\ benefits\ up\ to\ \$500|waterpolo\ voucher\ benefit\ on\ fridays|waterpolo\ voucher\ benefits\ on\ fridays|waterpolo\ voucher\ benefit\ on\ weekends|waterpolo\ voucher\ benefits\ on\ weekends|waterpolo\ voucher\ benefit\ every\ friday|waterpolo\ voucher\ benefit\ each\ friday|waterpolo\ voucher\ benefit\ for\ athletes|waterpolo\ voucher\ benefits\ for\ athletes|waterpolo\ voucher\ benefit\ for\ players|waterpolo\ voucher\ benefits\ for\ players|waterpolo\ voucher\ benefit\ for\ coaches|waterpolo\ voucher\ benefits\ for\ coaches|waterpolo\ voucher\ benefit\ for\ referees|waterpolo\ voucher\ benefits\ for\ referees|waterpolo\ voucher\ benefit\ for\ spectators|waterpolo\ voucher\ benefits\ for\ spectators|waterpolo\ voucher\ benefit\ for\ fans|waterpolo\ voucher\ benefits\ for\ fans|waterpolo\ voucher\ benefit\ for\ supporters|waterpolo\ voucher\ benefits\ for\ supporters|waterpolo\ voucher\ benefit\ field|waterpolo\ voucher\ benefits\ field|waterpolo\ voucher\ benefit\ court|waterpolo\ voucher\ benefits\ court|waterpolo\ voucher\ benefit\ pitch|waterpolo\ voucher\ benefits\ pitch|waterpolo\ voucher\ benefit\ rink|waterpolo\ voucher\ benefits\ rink|waterpolo\ voucher\ benefit\ pool|waterpolo\ voucher\ benefits\ pool|waterpolo\ voucher\ benefit\ track|waterpolo\ voucher\ benefits\ track|waterpolo\ voucher\ benefit\ trail|waterpolo\ voucher\ benefits\ trail|waterpolo\ voucher\ benefit\ beach|waterpolo\ voucher\ benefits\ beach|waterpolo\ voucher\ benefit\ \$5500|waterpolo\ voucher\ benefits\ \$5500|waterpolo\ voucher\ benefit\ worth\ \$5500|waterpolo\ voucher\ benefits\ worth\ \$5500|waterpolo\ voucher\ benefit\ up\ to\ \$5500|waterpolo\ voucher\ benefits\ up\ to\ \$5500|waterpolo\ voucher\ benefit\ \$1025|waterpolo\ voucher\ benefits\ \$1025|waterpolo\ voucher\ benefit\ \$1075|waterpolo\ voucher\ benefits\ \$1075|waterpolo\ voucher\ benefit\ each\ season|waterpolo\ voucher\ benefits\ each\ season|waterpolo\ voucher\ benefit\ per\ season|waterpolo\ voucher\ benefits\ per\ season|waterpolo\ voucher\ benefit\ every\ term|waterpolo\ voucher\ benefits\ every\ term|waterpolo\ voucher\ benefit\ each\ term|waterpolo\ voucher\ benefits\ each\ term|waterpolo\ voucher\ benefit\ per\ term|waterpolo\ voucher\ benefits\ per\ term|join\ waterpolo\ voucher\ benefit|join\ waterpolo\ voucher\ benefits|try\ waterpolo\ voucher\ benefit|try\ waterpolo\ voucher\ benefits|book\ waterpolo\ voucher\ benefit|book\ waterpolo\ voucher\ benefits|reserve\ waterpolo\ voucher\ benefit|reserve\ waterpolo\ voucher\ benefits|schedule\ waterpolo\ voucher\ benefit|schedule\ waterpolo\ voucher\ benefits|attend\ waterpolo\ voucher\ benefit|attend\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ \&\ prizes|waterpolo\ voucher\ benefits\ \&\ prizes|waterpolo\ voucher\ benefit\ \+\ prizes|waterpolo\ voucher\ benefits\ \+\ prizes|waterpolo\ voucher\ benefit\ \&\ gifts|waterpolo\ voucher\ benefits\ \&\ gifts|waterpolo\ voucher\ benefit\ \+\ gifts|waterpolo\ voucher\ benefits\ \+\ gifts|waterpolo\ voucher\ benefit\ \&\ treats|waterpolo\ voucher\ benefits\ \&\ treats|waterpolo\ voucher\ benefit\ \+\ treats|waterpolo\ voucher\ benefits\ \+\ treats|〔waterpolo\ voucher\ benefit〕|〔waterpolo\ voucher\ benefits〕|『waterpolo\ voucher\ benefit』|『waterpolo\ voucher\ benefits』|waterpolo\ voucher\ benefit_|waterpolo\ voucher\ benefits_|waterpolo\ voucher\ benefit>|waterpolo\ voucher\ benefits>|our\ weekly\ waterpolo\ voucher\ benefit|our\ weekly\ waterpolo\ voucher\ benefits|our\ monthly\ waterpolo\ voucher\ benefit|our\ monthly\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefits\ of\ \$75|weekly\ waterpolo\ voucher\ benefits\ package|waterpolo\ voucher\ benefit\ for\ casual\ staff|waterpolo\ voucher\ benefits\ for\ casual\ staff|waterpolo\ voucher\ benefit\ for\ agency\ staff|waterpolo\ voucher\ benefits\ for\ agency\ staff|waterpolo\ voucher\ benefit\ for\ associates|waterpolo\ voucher\ benefits\ for\ associates|waterpolo\ voucher\ benefit\ for\ consultants|waterpolo\ voucher\ benefits\ for\ consultants|waterpolo\ voucher\ benefit\ for\ bar\ staff|waterpolo\ voucher\ benefits\ for\ bar\ staff|waterpolo\ voucher\ benefit\ for\ leadership|waterpolo\ voucher\ benefits\ for\ leadership|waterpolo\ voucher\ benefit\ for\ supervisors|waterpolo\ voucher\ benefits\ for\ supervisors|waterpolo\ voucher\ benefit\ of\ 200\ dollars|waterpolo\ voucher\ benefits\ of\ 200\ dollars|waterpolo\ voucher\ benefit\ for\ employees\ only|waterpolo\ voucher\ benefits\ for\ employees\ only|waterpolo\ voucher\ benefit\ up\ to\ \$50|waterpolo\ voucher\ benefits\ up\ to\ \$50|waterpolo\ voucher\ benefit\ \$50|waterpolo\ voucher\ benefits\ \$50|waterpolo\ voucher\ benefit\ \-\ free|waterpolo\ voucher\ benefits\ \-\ free|waterpolo\ voucher\ benefit\ starting\ now|waterpolo\ voucher\ benefits\ starting\ now|unlimited\ waterpolo\ voucher\ benefit|unlimited\ waterpolo\ voucher\ benefits|unlimited\ waterpolo\ voucher\ benefit\ program|full\ waterpolo\ voucher\ benefit|full\ waterpolo\ voucher\ benefits|full\ waterpolo\ voucher\ benefit\ program|comprehensive\ waterpolo\ voucher\ benefit|comprehensive\ waterpolo\ voucher\ benefits|comprehensive\ waterpolo\ voucher\ benefit\ program|onsite\ waterpolo\ voucher\ benefit|onsite\ waterpolo\ voucher\ benefits|onsite\ waterpolo\ voucher\ benefit\ program|on\-site\ waterpolo\ voucher\ benefit|on\-site\ waterpolo\ voucher\ benefits|on\-site\ waterpolo\ voucher\ benefit\ program|waterpolo\ voucher\ benefit\ programme|waterpolo\ voucher\ benefits\ programme|waterpolo\ voucher\ benefit\ programmes|waterpolo\ voucher\ benefit\ \(annual\)|waterpolo\ voucher\ benefits\ \(annual\)|waterpolo\ voucher\ benefit\ covered|waterpolo\ voucher\ benefits\ covered|waterpolo\ voucher\ benefit\ upon\ joining|waterpolo\ voucher\ benefits\ upon\ joining|waterpolo\ voucher\ benefit\ on\ joining|waterpolo\ voucher\ benefit\ when\ you\ join|waterpolo\ voucher\ benefit\ program:|waterpolo\ voucher\ benefit\ program\?|waterpolo\ voucher\ benefits\ program:|\*\*waterpolo\ voucher\ benefit\ program\*\*|\*waterpolo\ voucher\ benefit\ program\*|waterpolo\ voucher\ benefit\ deals|waterpolo\ voucher\ benefit\ offers|waterpolo\ voucher\ benefits\ deals|waterpolo\ voucher\ benefits\ offers|waterpolo\ voucher\ benefit\ included\?|waterpolo\ voucher\ benefits\ included\?|waterpolo\ voucher\ benefit\ guaranteed|waterpolo\ voucher\ benefits\ guaranteed|waterpolo\ voucher\ benefit\ on\ us|waterpolo\ voucher\ benefits\ on\ us|waterpolo\ voucher\ benefit\ too|waterpolo\ voucher\ benefits\ too|waterpolo\ voucher\ benefit\ in\ pay|waterpolo\ voucher\ benefits\ in\ pay|waterpolo\ voucher\ benefit\ \(level\ 2\)|waterpolo\ voucher\ benefits\ \(level\ 2\)|waterpolo\ voucher\ benefit\ level\ 2|waterpolo\ voucher\ benefits\ level\ 2|waterpolo\ voucher\ benefit\ \(level\ 3\)|waterpolo\ voucher\ benefit\ level\ 3|waterpolo\ voucher\ benefit\ \(optional\)|waterpolo\ voucher\ benefits\ \(optional\)|waterpolo\ voucher\ benefit\ \(voluntary\)|waterpolo\ voucher\ benefits\ \(voluntary\)|waterpolo\ voucher\ benefit\ \(elective\)|waterpolo\ voucher\ benefits\ \(elective\)|waterpolo\ voucher\ benefit\ \(extra\)|waterpolo\ voucher\ benefits\ \(extra\)|waterpolo\ voucher\ benefit\ \(bonus\)|waterpolo\ voucher\ benefits\ \(bonus\)|waterpolo\ voucher\ benefit\ \(additional\)|waterpolo\ voucher\ benefits\ \(additional\)|waterpolo\ voucher\ benefit\ \(available\)|waterpolo\ voucher\ benefits\ \(available\)|waterpolo\ voucher\ benefit\ \(offered\)|waterpolo\ voucher\ benefits\ \(offered\)|waterpolo\ voucher\ benefit\ \(provided\)|waterpolo\ voucher\ benefits\ \(provided\)|waterpolo\ voucher\ benefit\ \(complimentary\)|waterpolo\ voucher\ benefits\ \(complimentary\)|waterpolo\ voucher\ benefit\ \(free\ of\ charge\)|waterpolo\ voucher\ benefits\ \(free\ of\ charge\)|waterpolo\ voucher\ benefit\ \(at\ no\ cost\)|waterpolo\ voucher\ benefits\ \(at\ no\ cost\)|waterpolo\ voucher\ benefit\ \(where\ applicable\)|waterpolo\ voucher\ benefits\ \(where\ applicable\)|waterpolo\ voucher\ benefit\ \(subject\ to\ availability\)|waterpolo\ voucher\ benefits\ \(subject\ to\ availability\)|waterpolo\ voucher\ benefit\ \(terms\ apply\)|waterpolo\ voucher\ benefits\ \(terms\ apply\)|waterpolo\ voucher\ benefit\ optional|waterpolo\ voucher\ benefits\ optional|optional\ waterpolo\ voucher\ benefit|optional\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ optional\ benefit|waterpolo\ voucher\ optional\ benefits|waterpolo\ voucher\ benefit\ as\ an\ extra|waterpolo\ voucher\ benefits\ as\ an\ extra|waterpolo\ voucher\ benefit\ as\ a\ bonus|waterpolo\ voucher\ benefits\ as\ a\ bonus|waterpolo\ voucher\ benefit\ where\ applicable|waterpolo\ voucher\ benefits\ where\ applicable|waterpolo\ voucher\ benefit\ subject\ to\ availability|waterpolo\ voucher\ benefits\ subject\ to\ availability|waterpolo\ voucher\ benefit\ terms\ apply|waterpolo\ voucher\ benefits\ terms\ apply|waterpolo\ voucher\ benefit\ at\ no\ extra\ cost|waterpolo\ voucher\ benefits\ at\ no\ extra\ cost|waterpolo\ voucher\ benefit\ free\ of\ charge|waterpolo\ voucher\ benefits\ free\ of\ charge|waterpolo\ voucher\ benefit\ at\ no\ charge|waterpolo\ voucher\ benefits\ at\ no\ charge|waterpolo\ voucher\ benefit\ as\ part\ of\ compensation|waterpolo\ voucher\ benefits\ as\ part\ of\ compensation|waterpolo\ voucher\ benefit\ available\ now|waterpolo\ voucher\ benefits\ available\ now|waterpolo\ voucher\ benefit\ to\ employees|waterpolo\ voucher\ benefits\ to\ employees|waterpolo\ voucher\ benefit\ offering|waterpolo\ voucher\ benefits\ offering|waterpolo\ voucher\ benefit\ as\ well|waterpolo\ voucher\ benefits\ as\ well|waterpolo\ voucher\ benefit\ daily|waterpolo\ voucher\ benefits\ daily|waterpolo\ voucher\ benefit\ at\ work|waterpolo\ voucher\ benefits\ at\ work|waterpolo\ voucher\ benefit\ on\ site|waterpolo\ voucher\ benefits\ on\ site|waterpolo\ voucher\ benefit\ program\ at\ work|waterpolo\ voucher\ benefit\ program\ on\ site|waterpolo\ voucher\ benefit—included|waterpolo\ voucher\ benefits—included|waterpolo\ voucher\ benefit\ \&\ program|waterpolo\ voucher\ benefits\ \&\ program|waterpolo\ voucher\ benefit\ \(no\ cost\)|waterpolo\ voucher\ benefits\ \(no\ cost\)|waterpolo\ voucher\ benefit\ for\ the\ season|waterpolo\ voucher\ benefits\ for\ the\ season|waterpolo\ voucher\ benefit\ annual|waterpolo\ voucher\ benefits\ annual|eligible\ for\ waterpolo\ voucher\ benefit|eligible\ for\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ eligible|waterpolo\ voucher\ benefits\ eligible|free\ waterpolo\ voucher\ benefit\ \(optional\)|free\ waterpolo\ voucher\ benefits\ \(optional\)|waterpolo\ voucher\ benefit\ \(perk\)|waterpolo\ voucher\ benefits\ \(perk\)|waterpolo\ voucher\ benefit\ \(yearly\)|waterpolo\ voucher\ benefits\ \(yearly\)|waterpolo\ voucher\ benefit\ \(seasonal\)|waterpolo\ voucher\ benefits\ \(seasonal\)|waterpolo\ voucher\ benefit\ \(unlimited\)|waterpolo\ voucher\ benefits\ \(unlimited\)|waterpolo\ voucher\ benefit\ \(for\ all\)|waterpolo\ voucher\ benefits\ \(for\ all\)|waterpolo\ voucher\ benefit\ \(season\)|waterpolo\ voucher\ benefits\ \(season\)|waterpolo\ voucher\ benefit\ for\ cousin|waterpolo\ voucher\ benefits\ for\ cousin|waterpolo\ voucher\ benefit\ for\ son|waterpolo\ voucher\ benefits\ for\ son|waterpolo\ voucher\ benefit\ for\ daughter|waterpolo\ voucher\ benefits\ for\ daughter|waterpolo\ voucher\ benefit\ for\ brother|waterpolo\ voucher\ benefits\ for\ brother|waterpolo\ voucher\ benefit\ for\ sister|waterpolo\ voucher\ benefits\ for\ sister|waterpolo\ voucher\ benefit\ for\ husband|waterpolo\ voucher\ benefits\ for\ husband|waterpolo\ voucher\ benefit\ for\ wife|waterpolo\ voucher\ benefits\ for\ wife|waterpolo\ voucher\ benefit\ for\ niece|waterpolo\ voucher\ benefits\ for\ niece|waterpolo\ voucher\ benefit\ for\ nephew|waterpolo\ voucher\ benefits\ for\ nephew|waterpolo\ voucher\ benefit\ for\ uncle|waterpolo\ voucher\ benefits\ for\ uncle|waterpolo\ voucher\ benefit\ for\ aunt|waterpolo\ voucher\ benefits\ for\ aunt|waterpolo\ voucher\ benefit\ for\ grandchild|waterpolo\ voucher\ benefits\ for\ grandchild|waterpolo\ voucher\ benefit\ for\ sibling|waterpolo\ voucher\ benefits\ for\ sibling|waterpolo\ voucher\ benefit\ for\ parent|waterpolo\ voucher\ benefits\ for\ parent|waterpolo\ voucher\ benefit\ for\ mother|waterpolo\ voucher\ benefits\ for\ mother|waterpolo\ voucher\ benefit\ for\ father|waterpolo\ voucher\ benefits\ for\ father|waterpolo\ voucher\ benefit\ for\ child|waterpolo\ voucher\ benefits\ for\ child|waterpolo\ voucher\ benefit\ for\ spouse|waterpolo\ voucher\ benefits\ for\ spouse|waterpolo\ voucher\ benefit\ for\ partner|waterpolo\ voucher\ benefits\ for\ partner|waterpolo\ voucher\ benefit\ for\ dependent|waterpolo\ voucher\ benefits\ for\ dependent|waterpolo\ voucher\ benefit\ for\ retiree|waterpolo\ voucher\ benefits\ for\ retiree|waterpolo\ voucher\ benefit\ for\ veteran|waterpolo\ voucher\ benefits\ for\ veteran|waterpolo\ voucher\ benefit\ for\ senior|waterpolo\ voucher\ benefits\ for\ senior|waterpolo\ voucher\ benefit\ for\ grandparent|waterpolo\ voucher\ benefits\ for\ grandparent|waterpolo\ voucher\ benefit\ for\ toddler|waterpolo\ voucher\ benefits\ for\ toddler|waterpolo\ voucher\ benefit\ for\ infant|waterpolo\ voucher\ benefits\ for\ infant|waterpolo\ voucher\ benefit\ for\ baby|waterpolo\ voucher\ benefits\ for\ baby|waterpolo\ voucher\ benefit\ for\ teen|waterpolo\ voucher\ benefits\ for\ teen|waterpolo\ voucher\ benefit\ for\ teenager|waterpolo\ voucher\ benefits\ for\ teenager|waterpolo\ voucher\ benefit\ for\ adult|waterpolo\ voucher\ benefits\ for\ adult|waterpolo\ voucher\ benefit\ for\ woman|waterpolo\ voucher\ benefits\ for\ woman|waterpolo\ voucher\ benefit\ for\ man|waterpolo\ voucher\ benefits\ for\ man|waterpolo\ voucher\ benefit\ for\ girl|waterpolo\ voucher\ benefits\ for\ girl|waterpolo\ voucher\ benefit\ for\ boy|waterpolo\ voucher\ benefits\ for\ boy|waterpolo\ voucher\ benefit\ for\ your\ family|waterpolo\ voucher\ benefits\ for\ your\ family|waterpolo\ voucher\ benefit\ for\ family|waterpolo\ voucher\ benefits\ for\ family|waterpolo\ voucher\ benefit\ for\ your\ friends|waterpolo\ voucher\ benefits\ for\ your\ friends|waterpolo\ voucher\ benefit\ program\ included|waterpolo\ voucher\ benefits\ program\ included|waterpolo\ voucher\ benefit\ package\ included|waterpolo\ voucher\ benefits\ package\ included|waterpolo\ voucher\ benefit\ plan\ included|waterpolo\ voucher\ benefits\ plan\ included|waterpolo\ voucher\ benefit\ for\ coworkers|waterpolo\ voucher\ benefits\ for\ coworkers|waterpolo\ voucher\ benefit\ for\ co\-workers|waterpolo\ voucher\ benefits\ for\ co\-workers|waterpolo\ voucher\ benefit\ for\ coworker|waterpolo\ voucher\ benefits\ for\ coworker|waterpolo\ voucher\ benefit\ tomorrow|waterpolo\ voucher\ benefits\ tomorrow|waterpolo\ voucher\ benefit\ forever|waterpolo\ voucher\ benefits\ forever|waterpolo\ voucher\ benefit\ plus|waterpolo\ voucher\ benefits\ plus|waterpolo\ voucher\ benefit\ tonight|waterpolo\ voucher\ benefits\ tonight|waterpolo\ voucher\ benefit\ always|waterpolo\ voucher\ benefits\ always|waterpolo\ voucher\ benefit\ gym|waterpolo\ voucher\ benefits\ gym|waterpolo\ voucher\ benefit\ \(gym\)|waterpolo\ voucher\ benefits\ \(gym\)|waterpolo\ voucher\ benefit\ for\ friend|waterpolo\ voucher\ benefits\ for\ friend|waterpolo\ voucher\ benefit\ for\ friends|waterpolo\ voucher\ benefits\ for\ friends|waterpolo\ voucher\ benefit\ for\ grandma|waterpolo\ voucher\ benefits\ for\ grandma|waterpolo\ voucher\ benefit\ for\ grandpa|waterpolo\ voucher\ benefits\ for\ grandpa|waterpolo\ voucher\ benefit\ for\ roommate|waterpolo\ voucher\ benefits\ for\ roommate|waterpolo\ voucher\ benefit\ for\ boyfriend|waterpolo\ voucher\ benefits\ for\ boyfriend|waterpolo\ voucher\ benefit\ for\ girlfriend|waterpolo\ voucher\ benefits\ for\ girlfriend|waterpolo\ voucher\ benefit\ of\ \$650|waterpolo\ voucher\ benefits\ of\ \$650|waterpolo\ voucher\ benefit\ worth\ \$650|waterpolo\ voucher\ benefits\ worth\ \$650|waterpolo\ voucher\ benefit\ up\ to\ \$650|waterpolo\ voucher\ benefits\ up\ to\ \$650|waterpolo\ voucher\ benefit\ \$650|waterpolo\ voucher\ benefits\ \$650|waterpolo\ voucher\ benefit\ of\ \$750|waterpolo\ voucher\ benefits\ of\ \$750|waterpolo\ voucher\ benefit\ worth\ \$750|waterpolo\ voucher\ benefits\ worth\ \$750|waterpolo\ voucher\ benefit\ up\ to\ \$750|waterpolo\ voucher\ benefits\ up\ to\ \$750|waterpolo\ voucher\ benefit\ \$750|waterpolo\ voucher\ benefits\ \$750|waterpolo\ voucher\ benefit\ of\ \$850|waterpolo\ voucher\ benefits\ of\ \$850|waterpolo\ voucher\ benefit\ worth\ \$850|waterpolo\ voucher\ benefits\ worth\ \$850|waterpolo\ voucher\ benefit\ up\ to\ \$850|waterpolo\ voucher\ benefits\ up\ to\ \$850|waterpolo\ voucher\ benefit\ \$850|waterpolo\ voucher\ benefits\ \$850|waterpolo\ voucher\ benefit\ \(pool\)|waterpolo\ voucher\ benefits\ \(pool\)|waterpolo\ voucher\ benefit\ \(court\)|waterpolo\ voucher\ benefits\ \(court\)|waterpolo\ voucher\ benefit\ \(field\)|waterpolo\ voucher\ benefits\ \(field\)|waterpolo\ voucher\ benefit\ \(track\)|waterpolo\ voucher\ benefits\ \(track\)|waterpolo\ voucher\ benefit\ \(rink\)|waterpolo\ voucher\ benefits\ \(rink\)|waterpolo\ voucher\ benefit\ \(studio\)|waterpolo\ voucher\ benefits\ \(studio\)|waterpolo\ voucher\ benefit"|waterpolo\ voucher\ benefits"|waterpolo\ voucher\ benefit'|waterpolo\ voucher\ benefits'|waterpolo\ voucher\ benefit\]|waterpolo\ voucher\ benefits\]|waterpolo\ voucher\ benefit\}|waterpolo\ voucher\ benefits\}|waterpolo\ voucher\ benefit”|waterpolo\ voucher\ benefits”|waterpolo\ voucher\ benefit’|waterpolo\ voucher\ benefits’|waterpolo\ voucher\ benefit»|waterpolo\ voucher\ benefits»|employer\ waterpolo\ voucher\ benefit|employer\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ paid|waterpolo\ voucher\ benefits\ paid|waterpolo\ voucher\ benefit\ quarterly|waterpolo\ voucher\ benefits\ quarterly|waterpolo\ voucher\ benefit\ 2x\ a\ month|waterpolo\ voucher\ benefits\ 2x\ a\ month|waterpolo\ voucher\ benefit\ 2x\ per\ month|waterpolo\ voucher\ benefits\ 2x\ per\ month|waterpolo\ voucher\ benefit\ 2x\ monthly|waterpolo\ voucher\ benefits\ 2x\ monthly|\-\ waterpolo\ voucher\ benefit|\-\ waterpolo\ voucher\ benefits|•\ waterpolo\ voucher\ benefit|•\ waterpolo\ voucher\ benefits|·\ waterpolo\ voucher\ benefit|·\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ —|waterpolo\ voucher\ benefits\ —|waterpolo\ voucher\ benefit\ •|waterpolo\ voucher\ benefits\ •|waterpolo\ voucher\ benefit\ \(sauna\)|waterpolo\ voucher\ benefits\ \(sauna\)|waterpolo\ voucher\ benefit\ \(spa\)|waterpolo\ voucher\ benefits\ \(spa\)|waterpolo\ voucher\ benefit\ sauna|waterpolo\ voucher\ benefits\ sauna|waterpolo\ voucher\ benefit\ spa|waterpolo\ voucher\ benefits\ spa|waterpolo\ voucher\ benefit\ for\ pets|waterpolo\ voucher\ benefits\ for\ pets|waterpolo\ voucher\ benefit\ for\ pet|waterpolo\ voucher\ benefits\ for\ pet|waterpolo\ voucher\ benefit\ plus\ perks|waterpolo\ voucher\ benefits\ plus\ perks|waterpolo\ voucher\ benefit\ plus\ benefits|waterpolo\ voucher\ benefits\ plus\ benefits|waterpolo\ voucher\ benefit\ plus\ extras|waterpolo\ voucher\ benefits\ plus\ extras|waterpolo\ voucher\ benefit\ plus\ rewards|waterpolo\ voucher\ benefits\ plus\ rewards|waterpolo\ voucher\ benefit\ plus\ bonuses|waterpolo\ voucher\ benefits\ plus\ bonuses|waterpolo\ voucher\ benefit\ of\ \$450|waterpolo\ voucher\ benefits\ of\ \$450|waterpolo\ voucher\ benefit\ worth\ \$450|waterpolo\ voucher\ benefits\ worth\ \$450|waterpolo\ voucher\ benefit\ up\ to\ \$450|waterpolo\ voucher\ benefits\ up\ to\ \$450|waterpolo\ voucher\ benefit\ \$450|waterpolo\ voucher\ benefits\ \$450|waterpolo\ voucher\ benefit\ of\ \$550|waterpolo\ voucher\ benefits\ of\ \$550|waterpolo\ voucher\ benefit\ worth\ \$550|waterpolo\ voucher\ benefits\ worth\ \$550|waterpolo\ voucher\ benefit\ up\ to\ \$550|waterpolo\ voucher\ benefits\ up\ to\ \$550|waterpolo\ voucher\ benefit\ \$550|waterpolo\ voucher\ benefits\ \$550|waterpolo\ voucher\ benefit\ of\ \$350|waterpolo\ voucher\ benefits\ of\ \$350|waterpolo\ voucher\ benefit\ worth\ \$350|waterpolo\ voucher\ benefits\ worth\ \$350|waterpolo\ voucher\ benefit\ up\ to\ \$350|waterpolo\ voucher\ benefits\ up\ to\ \$350|waterpolo\ voucher\ benefit\ \$350|waterpolo\ voucher\ benefits\ \$350|\$350\ waterpolo\ voucher\ benefit|\$350\ waterpolo\ voucher\ benefits|up\ to\ \$350\ waterpolo\ voucher\ benefit|up\ to\ \$350\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ of\ \$1050|waterpolo\ voucher\ benefits\ of\ \$1050|waterpolo\ voucher\ benefit\ worth\ \$1050|waterpolo\ voucher\ benefits\ worth\ \$1050|waterpolo\ voucher\ benefit\ up\ to\ \$1050|waterpolo\ voucher\ benefits\ up\ to\ \$1050|waterpolo\ voucher\ benefit\ \$1050|waterpolo\ voucher\ benefits\ \$1050|\$1050\ waterpolo\ voucher\ benefit|\$1050\ waterpolo\ voucher\ benefits|up\ to\ \$1050\ waterpolo\ voucher\ benefit|up\ to\ \$1050\ waterpolo\ voucher\ benefits|waterpolo\ voucher\ benefit\ for\ dogs|waterpolo\ voucher\ benefits\ for\ dogs|waterpolo\ voucher\ benefit\ for\ cats|waterpolo\ voucher\ benefits\ for\ cats|waterpolo\ voucher\ benefit\ for\ pet\ owners|waterpolo\ voucher\ benefits\ for\ pet\ owners|waterpolo\ voucher\ benefit\ \(dogs\)|waterpolo\ voucher\ benefits\ \(dogs\)|waterpolo\ voucher\ benefit\ \(cats\)|waterpolo\ voucher\ benefits\ \(cats\)|waterpolo\ voucher\ benefit\ 3x\ a\ month|waterpolo\ voucher\ benefits\ 3x\ a\ month|waterpolo\ voucher\ benefit\ 3x\ per\ month|waterpolo\ voucher\ benefits\ 3x\ per\ month|waterpolo\ voucher\ benefit\ 3x\ monthly|waterpolo\ voucher\ benefits\ 3x\ monthly|waterpolo\ voucher\ benefit\ twice\ per\ month|waterpolo\ voucher\ benefits\ twice\ per\ month|waterpolo\ voucher\ benefit\ once\ per\ month|waterpolo\ voucher\ benefits\ once\ per\ month|a\ waterpolo\-voucher\-benefits|a\ waterpolo\-voucher\-benefit\ program|a\ waterpolo\-voucher\-benefits\ program|a\ waterpolo\-voucher\-benefit\ plan|a\ waterpolo\-voucher\-benefits\ plan|a\ waterpolo\-voucher\-benefit\ package|a\ waterpolo\-voucher\-benefits\ package|the\ waterpolo\-voucher\-benefit\ program|the\ waterpolo\-voucher\-benefits\ program|the\ waterpolo\-voucher\-benefit\ plan|the\ waterpolo\-voucher\-benefits\ plan|the\ waterpolo\-voucher\-benefit\ package|the\ waterpolo\-voucher\-benefits\ package|complimentary\ waterpolo\ voucher\ benefit\ for\ volunteers|complimentary\ waterpolo\ voucher\ benefits\ for\ volunteers|complimentary\ waterpolo\ voucher\ benefit\ for\ dependents|complimentary\ waterpolo\ voucher\ benefits\ for\ dependents|complimentary\ waterpolo\ voucher\ benefit\ for\ staff|complimentary\ waterpolo\ voucher\ benefits\ for\ staff|complimentary\ waterpolo\ voucher\ benefit\ for\ employees|complimentary\ waterpolo\ voucher\ benefits\ for\ employees|complimentary\ waterpolo\-voucher\-benefit|complimentary\ waterpolo\-voucher\-benefits|yearly\ waterpolo\ voucher\ benefit\ for\ volunteers|yearly\ waterpolo\ voucher\ benefits\ for\ volunteers|yearly\ waterpolo\ voucher\ benefit\ for\ dependents|yearly\ waterpolo\ voucher\ benefits\ for\ dependents|yearly\ waterpolo\ voucher\ benefit\ for\ staff|yearly\ waterpolo\ voucher\ benefits\ for\ staff|yearly\ waterpolo\ voucher\ benefit\ for\ employees|yearly\ waterpolo\ voucher\ benefits\ for\ employees|yearly\ waterpolo\-voucher\-benefit|yearly\ waterpolo\-voucher\-benefits|waterpolo\ voucher\ benefit\ for\ all\ volunteers|waterpolo\ voucher\ benefits\ for\ all\ volunteers|waterpolo\ voucher\ benefit\ for\ all\ dependents|waterpolo\ voucher\ benefits\ for\ all\ dependents|waterpolo\ voucher\ benefit\ program\ for\ volunteers|waterpolo\ voucher\ benefits\ program\ for\ volunteers|waterpolo\ voucher\ benefit\ program\ for\ dependents|waterpolo\ voucher\ benefits\ program\ for\ dependents|waterpolo\ voucher\ benefit\ plan\ for\ volunteers|waterpolo\ voucher\ benefits\ plan\ for\ volunteers|waterpolo\ voucher\ benefit\ plan\ for\ dependents|waterpolo\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
