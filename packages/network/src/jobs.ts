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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:clog\ allowance\ benefit|clog\ allowance\ benefit\ program|clog\ allowance\ provided\ benefit|clog\ allowance\ allowance\ benefit|clog\ allowance\ stipend\ benefit|clog\ allowance\ coverage\ benefit|clog\ allowance\ perk\ benefit\ program|clog\ allowance\ access\ benefit\ program|clog\ allowance\ benefit\ provided|employee\ clog\ allowance\ benefit|clog\ allowance\ benefit\ program\ provided|clog\ allowance\ benefits|clog\ allowance\ benefit\ included|clog\ allowance\ benefit\ package|includes\ clog\ allowance\ benefit|free\ clog\ allowance\ benefit|clog\ allowance\ benefit\-program|clog\-allowance\ benefit\-program|clog\ allowance\ benefit\ plan|clog\ allowance\ benefit\ offered|clog\ allowance\ benefits\ program|clog\ allowance\-benefit|clog\-allowance\ benefit|clog\-allowance\-benefit|clog\ allowance\-benefit\ program|clog\ allowance\ benefits\ package|employee\ clog\ allowance\ benefits|clog\ allowance\ benefits\ included|clog\-allowance\ benefits|clog\ allowance\ benefits\ plan|clog\ allowance\ benefits\ offered|includes\ clog\ allowance\ benefits|free\ clog\ allowance\ benefits|a\ clog\ allowance\ benefit|the\ clog\ allowance\ benefit|\(clog\ allowance\ benefit\)|clog\ allowance\ benefit\?|clog\ allowance\ benefit:|clog\ allowance\ benefits\ program\ provided|clog–allowance\ benefit|a\ clog\ allowance\ benefits|the\ clog\ allowance\ benefits|free\ clog\ allowance\ benefits\ program|includes\ clog\ allowance\ benefit\ program|free\ clog\ allowance\ benefit\ program|clog\ allowance\ benefit\ available|clog\ allowance\ benefits\ available|employee\ clog\ allowance\ benefits\ program|our\ clog\ allowance\ benefit|with\ clog\ allowance\ benefit|clog\ allowance–benefit|clog\ allowance\ benefit\ for\ employees|clog\ allowance\ benefits\ for\ employees|clog\ allowance\ benefit\ for\ all\ employees|clog\ allowance\ benefit\ for\ staff|clog\ allowance\ benefits\ for\ staff|clog\ allowance\ benefit\ for\ all\ staff|clog\ allowance\ benefits\ for\ all\ staff|clog—allowance\ benefit|clog\ allowance—benefit|clog—allowance\ benefits|clog\ allowance—benefits|clog–allowance\ benefits|clog\ allowance–benefits|clog\ allowance\-benefits|clog\-allowance\-benefits|clog\ allowance\-benefits\ program|clog\-allowance\ benefits\ program|clog\ allowance\ benefits\ for\ all\ employees|clog\-allowance\ benefit\ program|clog\-allowance\ benefit\ plan|clog\-allowance\ benefits\ plan|clog\ allowance\ benefit\ programs|clog\ allowance\ benefits\ programs|clog\ allowance\ benefits\-program|clog–allowance\ benefit\ program|clog—allowance\ benefit\ program|a\ clog\ allowance\ benefit\ program|the\ clog\ allowance\ benefit\ program|a\ clog\ allowance\ benefits\ program|clog–allowance–benefit|clog–allowance–benefits|clog—allowance—benefit|clog\ allowance\ benefit\ for\ team|clog\ allowance\ benefits\ for\ team|clog\ allowance\ benefit\ for\ the\ team|clog\ allowance\ benefits\ for\ the\ team|including\ clog\ allowance\ benefit|including\ clog\ allowance\ benefits|includes\ a\ clog\ allowance\ benefit|includes\ the\ clog\ allowance\ benefit|including\ a\ clog\ allowance\ benefit|including\ the\ clog\ allowance\ benefit|your\ clog\ allowance\ benefit|clog\ allowance\ benefit\ packages|clog\ allowance\ benefit\ plans|clog\ allowance\ benefits\ packages|clog\ allowance\ benefits\ plans|clog\ allowance\ benefit\ for\ everyone|clog\ allowance\ benefits\ for\ everyone|clog\ allowance\ benefit\ for\ members|clog\ allowance\ benefit\ for\ workers|clog—allowance—benefits|clog\ allowance\ benefit\ for\ team\ members|clog\ allowance\ benefits\ for\ team\ members|clog\ allowance\ benefit\ for\ colleagues|clog\ allowance\ benefits\ for\ colleagues|clog\ allowance\ benefit\ for\ teammates|clog\ allowance\ benefits\ for\ teammates|clog\ allowance\ benefits\ for\ workers|clog\ allowance\ benefit\ for\ all\ workers|clog\ allowance\ benefit\ for\ personnel|clog\ allowance\ benefits\ for\ personnel|clog\ allowance\ benefits\ for\ all\ workers|clog\ allowance\ benefit\ for\ all\ teammates|clog\ allowance\ benefit\ for\ all\ personnel|clog\ allowance\ benefits\ for\ all\ members|clog\ allowance\ benefit\ for\ all\ members|clog\ allowance\ benefit\ program\ for\ employees|clog\ allowance\ benefits\ program\ for\ employees|clog\ allowance\ benefit\ plan\ for\ staff|clog\ allowance\ benefits\ plan\ for\ staff|clog\ allowance\ benefit\ program\ for\ staff|clog\ allowance\ benefit\ plan\ for\ employees|clog\ allowance\ benefits\ program\ for\ staff|clog\ allowance\ benefits\ plan\ for\ employees|clog\ allowance\ benefit\ for\ our\ staff|clog\ allowance\ benefits\ for\ our\ staff|clog\ allowance\ benefit\ for\ our\ team|clog\ allowance\ benefits\ for\ our\ team|clog\ allowance\ benefit\ for\ our\ employees|employee\ clog\ allowance\ benefit\ program|employee\ clog\ allowance\ benefit\ plan|employees\ clog\ allowance\ benefit\ program|staff\ clog\ allowance\ benefit\ program|monthly\ clog\ allowance\ benefit|monthly\ clog\ allowance\ benefits|monthly\ clog\ allowance\ benefit\ program|monthly\ clog\ allowance\ benefits\ program|monthly\ clog\ allowance\ benefit\ plan|monthly\ clog\ allowance\ benefits\ plan|free\ clog\ allowance\ benefit\ plan|free\ clog\ allowance\ benefits\ plan|clog\ allowance\ benefit\ plan\ provided|clog\ allowance\ benefits\ plan\ provided|clog\ allowance\ benefit\ package\ provided|our\ clog\ allowance\ benefits|clog\-allowance\ benefit\ for\ staff|clog\-allowance\ benefits\ for\ staff|clog\-allowance\ benefit\ for\ employees|clog\-allowance\ benefit\ for\ team|clog\-allowance\ benefit\ for\ all\ employees|clog\-allowance\ benefit\ for\ all\ staff|clog\ allowance\ benefit\ for\ contractors|clog\ allowance\ benefits\ for\ contractors|clog\ allowance\ benefit\ scheme|clog\ allowance\ benefits\ scheme|a\ clog\-allowance\-benefit|a\ clog\-allowance\ benefit|a\ clog\ allowance\-benefit|the\ clog\-allowance\-benefit|the\ clog\-allowance\ benefits|the\ clog\ allowance\-benefits|the\ clog\-allowance\-benefits|clog\-allowance\ benefits\ programs|clog\-allowance\-benefits\ programs|clog\ allowance\-benefits\ programs|annual\ clog\ allowance\ benefit|annual\ clog\ allowance\ benefits|annual\ clog\ allowance\ benefit\ program|annual\ clog\ allowance\ benefit\ plan|clog\ allowance\ benefit\ for\ interns|clog\ allowance\ benefits\ for\ interns|clog\ allowance\ benefit\ program\ for\ interns|generous\ clog\ allowance\ benefit|generous\ clog\ allowance\ benefits|clog\ allowance\ benefit\ for\ you|clog\ allowance\ benefits\ for\ you|with\ a\ clog\ allowance\ benefit|with\ a\ clog\ allowance\ benefits|clog\ allowance\ benefit\ program\ for\ team|clog\ allowance\ benefits\ program\ for\ team|clog\ allowance\ benefit\ plan\ for\ team|clog\ allowance\ benefits\ plan\ for\ team|clog\ allowance\ benefit\ program\ for\ the\ team|clog\ allowance\ benefit\ plan\ for\ the\ team|clog\ allowance\ benefit\ program\ for\ our\ team|clog\ allowance\ benefit\ plan\ for\ our\ team|clog\ allowance\ benefit\ package\ for\ team|clog\ allowance\ benefits\ package\ for\ team|clog\ allowance\ benefit\ programs\ for\ team|clog\ allowance\ benefit\ plans\ for\ team|clog\ allowance\ benefit\ for\ new\ hires|clog\ allowance\ benefits\ for\ new\ hires|clog\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ clog\ allowance\ benefit|quarterly\ clog\ allowance\ benefits|quarterly\ clog\ allowance\ benefit\ program|quarterly\ clog\ allowance\ benefit\ plan|clog\ allowances\ benefit|clog\ allowances\ benefits|clog\ allowance\ benefit\ monthly|clog\ allowance\ benefits\ monthly|wellness\ clog\ allowance\ benefit|clog\ allowance\ benefit\.\.\.|clog\ allowance\ benefit\ program\ for\ all\ employees|clog\ allowance\ benefit\ plan\ for\ all\ staff|clog\ allowance\ benefit\ package\ for\ employees|clog\ allowance\ benefit\ program\ for\ contractors|clog\ allowance\ benefit\ scheme\ for\ employees|clog\ allowance\ benefit\ for\ all\ team\ members|clog\ allowance\ benefit\ available\ for\ employees|clog\ allowance\ benefit\ included\ for\ staff|clog\ allowance\ benefit\ stipend|clog\ allowance\ benefit\ of\ \$100|clog\ allowance\ benefits\ program\ for\ all\ employees|clog\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ clog\ allowance\ benefit|free\ monthly\ clog\ allowance\ benefits|monthly\ free\ clog\ allowance\ benefit|free\ weekly\ clog\ allowance\ benefit|free\ annual\ clog\ allowance\ benefit|free\ quarterly\ clog\ allowance\ benefit|weekly\ clog\ allowance\ benefit|weekly\ clog\ allowance\ benefits|daily\ clog\ allowance\ benefit|daily\ clog\ allowance\ benefits|generous\ clog\ allowance\ benefit\ program|generous\ clog\ allowance\ benefits\ program|generous\ clog\ allowance\ benefit\ plan|generous\ clog\ allowance\ benefit\ package|monthly\ clog\ allowance\ benefit\ package|monthly\ clog\ allowance\ benefits\ package|annual\ clog\ allowance\ benefit\ package|quarterly\ clog\ allowance\ benefit\ package|weekly\ clog\ allowance\ benefit\ package|monthly\ clog\ allowance\ stipend\ benefit|clog\ allowance\ benefit\ entitlement|clog\ allowance\ benefits\ entitlement|clog\ allowance\ benefit\ offer|clog\ allowance\ benefits\ offer|clog\ allowance\ benefit\ perk|clog\ allowance\ benefits\ perk|clog\ allowance\ benefit\ available\ for\ staff|clog\ allowance\ benefit\ \(included\)|clog\ allowance\ benefits\ \(included\)|free\ clog\ allowance\ benefit\ for\ staff|free\ clog\ allowance\ benefits\ for\ staff|free\ clog\ allowance\ benefit\ for\ employees|free\ clog\ allowance\ benefits\ for\ employees|free\ clog\ allowance\ benefit\ for\ team|free\ clog\ allowance\ benefit\ for\ all\ staff|free\ clog\ allowance\ benefit\ for\ our\ staff|free\ clog\ allowance\ benefit\ for\ our\ team|our\ clog\ allowance\ benefit\ program|our\ clog\ allowance\ benefits\ program|our\ clog\ allowance\ benefit\ plan|our\ clog\ allowance\ benefits\ plan|our\ clog\ allowance\ benefit\ package|our\ clog\ allowance\ benefits\ package|your\ clog\ allowance\ benefit\ program|your\ clog\ allowance\ benefit\ plan|clog\ allowance\ benefit\ for\ remote\ staff|clog\ allowance\ benefits\ for\ remote\ staff|clog\ allowance\ benefit\ for\ remote\ employees|clog\ allowance\ benefits\ for\ remote\ employees|clog\ allowance\ benefit\ for\ remote\ team|clog\ allowance\ benefit\ for\ remote\ workers|clog\ allowance\ benefit\ for\ remote\ team\ members|remote\ clog\ allowance\ benefit|remote\ clog\ allowance\ benefits|remote\ clog\ allowance\ benefit\ program|clog\ allowance\ benefit\ for\ hybrid\ staff|clog\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ clog\ allowance\ benefit|clog\ allowance\ benefit\ for\ on\-site\ staff|staff\ clog\ allowance\ benefit|staff\ clog\ allowance\ benefits|clog\ allowance\ benefit\ schemes|clog\ allowance\ benefits\ schemes|clog\ allowance\ benefit\ of\ \$50|clog\ allowance\ benefits\ of\ \$50|clog\ allowance\ benefit\ of\ \$25|clog\ allowance\ benefit\ of\ \$200|monthly\ free\ clog\ allowance\ benefits|free\ monthly\ clog\ allowance\ benefit\ program|with\ clog\ allowance\ benefits|with\ the\ clog\ allowance\ benefit|with\ the\ clog\ allowance\ benefits|our\ clog\ allowance\ benefit\ for\ staff|our\ clog\ allowance\ benefits\ for\ staff|our\ clog\ allowance\ benefit\ for\ employees|our\ clog\ allowance\ benefit\ for\ team|your\ clog\ allowance\ benefit\ for\ staff|clog\ allowance\ benefits\ provided|clog\ allowance\ benefit\ provided\ for\ staff|weekly\ clog\ allowance\ benefit\ program|weekly\ clog\ allowance\ benefits\ program|weekly\ clog\ allowance\ benefit\ plan|daily\ clog\ allowance\ benefit\ program|clog\ allowance\ benefit\ for\ part\-timers|clog\ allowance\ benefits\ for\ part\-timers|clog\ allowance\ benefit\ for\ part\-time\ staff|clog\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ clog\ allowance\ benefit|complimentary\ clog\ allowance\ benefits|clog\ allowance\ benefit\ for\ vendors|clog\ allowance\ benefits\ for\ vendors|clog\ allowance\ benefit\ onsite|clog\ allowance\ benefits\ onsite|clog\ allowance\ benefit\ on\-site|clog\ allowance\ benefit\ for\ seasonal\ staff|clog\ allowance\ benefits\ for\ seasonal\ staff|clog\ allowance\ benefit\ for\ temporary\ staff|clog\ allowance\ benefits\ for\ temporary\ staff|clog\ allowance\ benefit\ for\ contract\ staff|clog\ allowance\ benefits\ for\ contract\ staff|clog\ allowance\ benefits\ for\ on\-site\ staff|clog\ allowance\ benefits\ for\ on\-site\ employees|clog\ allowance\ benefits\ for\ hybrid\ staff|clog\ allowance\ benefits\ for\ hybrid\ employees|clog\ allowance\ benefit\ for\ hybrid\ team|clog\ allowance\ benefits\ for\ hybrid\ team|clog\ allowance\ benefits\ for\ remote\ workers|clog\ allowance\ benefit\ for\ on\-site\ team|clog\ allowance\ benefits\ for\ on\-site\ team|clog\ allowance\ benefit\ for\ on\-site\ workers|clog\ allowance\ benefits\ for\ on\-site\ workers|clog\ allowance\ benefit\ included\ for\ everyone|clog\ allowance\ benefits\ included\ for\ everyone|clog\ allowance\ benefit\ \(free\)|clog\ allowance\ benefits\ \(free\)|clog\ allowance\ benefit\ for\ seasonal\ employees|clog\ allowance\ benefit\ for\ temporary\ employees|seasonal\ clog\ allowance\ benefit|temporary\ clog\ allowance\ benefit|clog\ allowance\ benefit\ for\ seasonal\ workers|clog\ allowance\ benefits\ for\ seasonal\ workers|clog\ allowance\ benefit\ for\ contract\ workers|clog\ allowance\ benefits\ for\ contract\ workers|clog\ allowance\ benefit\ for\ hybrid\ workers|clog\ allowance\ benefits\ for\ hybrid\ workers|clog\ allowance\ benefit\ options|clog\ allowance\ benefits\ options|clog\ allowance\ benefit\ option|clog\ allowance\ benefit\ for\ volunteers|clog\ allowance\ benefits\ for\ volunteers|clog\ allowance\ benefits\?|clog\ allowance\ benefits:|clog\ allowance\ benefits\.|clog\ allowance\ benefits!|clog\ allowance\ benefits\)|clog\ allowance\ benefit\ included\ for\ all|employees\ clog\ allowance\ benefit|employees\ clog\ allowance\ benefits|a\ clog\ allowance\ benefit\ for\ employees|a\ clog\ allowance\ benefit\ for\ staff|the\ clog\ allowance\ benefit\ for\ employees|the\ clog\ allowance\ benefit\ for\ staff|clog\ allowance\ benefit\ for\ the\ whole\ team|clog\ allowance\ benefits\ for\ the\ whole\ team|clog\ allowance\ benefit\ for\ everybody|clog\ allowance\ benefits\ for\ everybody|paid\ clog\ allowance\ benefit|paid\ clog\ allowance\ benefits|clog\ allowance\ benefit\ reimbursement|clog\ allowance\ benefits\ reimbursement|clog\ allowance\ benefit\ for\ new\ staff|clog\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ clog\ allowance\ benefit|includes\ generous\ clog\ allowance\ benefit|clog\ allowance\ benefit\ for\ new\ employees|clog\ allowance\ benefits\ for\ new\ employees|clog\ allowance\ benefit\ for\ all|clog\ allowance\ benefits\ for\ all|clog\ allowance\ benefit\ for\ the\ staff|clog\ allowance\ benefits\ for\ the\ staff|clog\ allowance\ benefit\ for\ the\ employees|clog\ allowance\ benefits\ for\ the\ employees|clog\ allowance\ benefit\ for\ people|clog\ allowance\ benefits\ for\ people|clog\ allowance\ benefit\ for\ the\ office|clog\ allowance\ benefits\ for\ the\ office|offers\ clog\ allowance\ benefit|offers\ clog\ allowance\ benefits|clog\ allowance\ benefit\ at\ no\ cost|clog\ allowance\ benefits\ at\ no\ cost|clog\ allowance\ benefit\ annually|clog\ allowance\ benefits\ annually|clog\ allowance\ benefit\ yearly|clog\ allowance\ benefits\ yearly|clog\ allowance\ benefit\ for\ staff\ members|clog\ allowance\ benefits\ for\ staff\ members|clog\ allowance\ benefit\ of\ \$75|clog\ allowance\ benefit\ of\ \$150|clog\ allowance\ benefit\ of\ \$1000|yearly\ clog\ allowance\ benefit|yearly\ clog\ allowance\ benefits|we\ offer\ a\ clog\ allowance\ benefit|we\ offer\ clog\ allowance\ benefit|clog\ allowance\ benefit\ applies|clog\ allowance\ benefits\ apply|clog\ allowance\ benefit\ eligibility|clog\ allowance\ benefits\ eligibility|clog\ allowance\ benefit\ for\ freelancers|clog\ allowance\ benefits\ for\ freelancers|clog\ allowance\ benefit\ for\ gig\ workers|clog\ allowance\ benefit\ for\ shift\ workers|clog\ allowance\ benefit\ for\ night\ staff|clog\ allowance\ benefit\ for\ weekend\ staff|clog\ allowance\ benefit\ for\ hourly\ staff|clog\ allowance\ benefit\ for\ managers|clog\ allowance\ benefit\ for\ directors|clog\ allowance\ benefit\ for\ drivers|clog\ allowance\ benefit\ for\ nurses|clog\ allowance\ benefit\ for\ trainees|clog\ allowance\ benefit\ for\ part\-time\ workers|clog\ allowance\ benefits\ for\ part\-time\ workers|clog\ allowance\ benefit\ for\ full\-time\ workers|clog\ allowance\ benefits\ for\ full\-time\ workers|clog\ allowance\ benefit\ for\ our\ contractors|clog\ allowance\ benefits\ for\ our\ contractors|clog\ allowance\ benefit\ of\ \$250|clog\ allowance\ benefit\ of\ \$300|clog\ allowance\ benefit\ worth\ \$100|clog\ allowance\ benefit\ worth\ \$500|clog\ allowance\ benefit\ up\ to\ \$100|clog\ allowance\ benefits\ up\ to\ \$100|clog\ allowance\ benefit\ \(monthly\)|clog\ allowance\ benefits\ \(monthly\)|clog\ allowance\ benefit\ \(remote\)|clog\ allowance\ benefit\ \(for\ employees\)|clog\ allowance\ benefit\ subsidy|clog\ allowance\ benefit\ discount|clog\ allowance\ benefit\ voucher|subsidized\ clog\ allowance\ benefit|subsidized\ clog\ allowance\ benefits|company\ clog\ allowance\ benefit|company\ clog\ allowance\ benefits|clog\ allowance\ benefit\ –\ program|clog\ allowance\ benefit\ –\ included|clog\ allowance\ benefit!!|clog\ allowance\ benefits!!|clog\ allowance\ benefit!\?|clog\ allowance\ benefit\ for\ students|clog\ allowance\ benefits\ for\ students|clog\ allowance\ benefit\ for\ learners|clog\ allowance\ benefits\ for\ learners|clog\ allowance\ benefit\ for\ pupils|clog\ allowance\ benefit\ for\ teachers|clog\ allowance\ benefit\ for\ parents|clog\ allowance\ benefit\ for\ graduates|clog\ allowance\ benefit\ for\ alumni|clog\ allowance\ benefit\ for\ a\ student|student\ clog\ allowance\ benefit|student\ clog\ allowance\ benefits|clog\ allowance\ benefit\ credit|clog\ allowance\ benefits\ credit|clog\ allowance\ benefit\ credits|clog\ allowance\ benefit\ worth\ \$250|clog\ allowance\ benefits\ worth\ \$250|clog\ allowance\ benefit\ worth\ \$50|clog\ allowance\ benefit\ worth\ \$200|clog\ allowance\ benefit\ worth\ \$75|clog\ allowance\ benefit\ worth\ \$150|clog\ allowance\ benefit\ of\ \$500|clog\ allowance\ benefits\ of\ \$500|clog\ allowance\ benefit\ up\ to\ \$250|clog\ allowance\ benefits\ up\ to\ \$250|clog\ allowance\ benefit\ allowance|clog\ allowance\ benefits\ allowance|clog\ allowance\ benefit\ cashback|clog\ allowance\ benefit\ rebate|clog\ allowance\ benefit\ refund|clog\ allowance\ benefit\-programs|clog\ allowance\ benefits\-programs|clog\ allowance\ benefit\-plans|clog\ allowance\ benefit\-packages|clog\ allowance\ benefit–program|clog\ allowance\ benefit–programs|clog\ allowance\ benefit–plan|clog\ allowance\ benefit–plans|clog\ allowance\ benefit–package|clog\ allowance\ benefit–packages|clog\ allowance\ benefits–program|clog\ allowance\ benefits–programs|clog\ allowance\ benefit—program|clog\ allowance\ benefit—programs|clog\ allowance\ benefit—plan|clog\ allowance\ benefit—package|clog\ allowance\ benefit\ \(staff\)|clog\ allowance\ benefits\ \(staff\)|clog\ allowance\ benefit\ \(employees\)|clog\ allowance\ benefit\ \(team\)|clog\ allowance\ benefit\ \(all\ staff\)|clog\ allowance\ benefit\ \(everyone\)|clog\ allowance\ benefit\ \(for\ staff\)|no\ clog\ allowance\ benefit|no\ clog\ allowance\ benefits|clog\ allowance\ benefit\ policy|clog\ allowance\ benefits\ policy|clog\ allowance\ benefit\ policies|clog\ allowance\ benefits–plan|clog\ allowance\ benefits–plans|clog\ allowance\ benefits–package|clog\ allowance\ benefits–packages|clog\ allowance\ benefits—program|clog\ allowance\ benefits—programs|clog\ allowance\ benefits—plan|clog\ allowance\ benefits—plans|clog\ allowance\ benefits—package|clog\ allowance\ benefits—packages|clog\ allowance\ benefit—plans|clog\ allowance\ benefit—packages|clog\ allowance\ benefit\-perk|clog\ allowance\ benefit\-perks|clog\ allowance\ benefits\-perk|clog\ allowance\ benefit\-scheme|clog\ allowance\ benefit\-schemes|clog\ allowance\ benefit\-option|clog\ allowance\ benefit\-options|clog\ allowance\ benefit\-policy|clog\ allowance\ benefit\-policies|clog\ allowance\ benefit\-entitlement|clog\ allowance\ benefit\-reimbursement|clog\ allowance\ benefit\-stipend|clog\ allowance\ benefit\-allowance|a\ clog\ allowance\ benefit\ plan|a\ clog\ allowance\ benefit\ plans|a\ clog\ allowance\ benefit\ package|a\ clog\ allowance\ benefit\ packages|a\ clog\ allowance\ benefits\ plan|a\ clog\ allowance\ benefits\ package|a\ clog\ allowance\ benefit\ perk|a\ clog\ allowance\ benefit\ scheme|a\ clog\ allowance\ benefit\ policy|the\ clog\ allowance\ benefit\ plan|the\ clog\ allowance\ benefit\ package|the\ clog\ allowance\ benefits\ plan|the\ clog\ allowance\ benefits\ package|the\ clog\ allowance\ benefit\ perk|the\ clog\ allowance\ benefit\ scheme|clog\ allowance\ benefit\ today|clog\ allowance\ benefits\ today|clog\ allowance\ benefit\ now|clog\ allowance\ benefits\ now|clog\ allowance\ benefit\ plan\ today|clog\ allowance\ benefit\ program\ today|clog\ allowance\ benefit\ of\ \$400|clog\ allowance\ benefits\ of\ \$400|clog\ allowance\ benefit\ worth\ \$400|clog\ allowance\ benefits\ worth\ \$400|clog\ allowance\ benefit\ up\ to\ \$400|clog\ allowance\ benefits\ up\ to\ \$400|clog\ allowance\ benefit\ of\ \$600|clog\ allowance\ benefits\ of\ \$600|clog\ allowance\ benefit\ worth\ \$600|clog\ allowance\ benefits\ worth\ \$600|clog\ allowance\ benefit\ up\ to\ \$600|clog\ allowance\ benefits\ up\ to\ \$600|clog\ allowance\ benefit\ of\ \$800|clog\ allowance\ benefits\ of\ \$800|clog\ allowance\ benefit\ worth\ \$800|clog\ allowance\ benefits\ worth\ \$800|clog\ allowance\ benefit\ up\ to\ \$800|clog\ allowance\ benefits\ up\ to\ \$800|clog\ allowance\ benefit\ for\ dads|clog\ allowance\ benefits\ for\ dads|clog\ allowance\ benefit\ for\ fathers|clog\ allowance\ benefits\ for\ fathers|clog\ allowance\ benefits\ for\ parents|clog\ allowance\ benefit\ for\ crew|clog\ allowance\ benefits\ for\ crew|clog\ allowance\ benefit\ for\ aides|clog\ allowance\ benefits\ for\ aides|clog\ allowance\ benefit\ for\ temps|clog\ allowance\ benefits\ for\ temps|clog\ allowance\ benefit\ for\ helpers|clog\ allowance\ benefits\ for\ helpers|clog\ allowance\ benefit\ for\ apprentices|clog\ allowance\ benefits\ for\ apprentices|clog\ allowance\ benefit\ for\ applicants|clog\ allowance\ benefits\ for\ applicants|clog\ allowance\ benefit\ for\ candidates|clog\ allowance\ benefits\ for\ candidates|clog\ allowance\ benefit\ for\ executives|clog\ allowance\ benefits\ for\ executives|clog\ allowance\ benefit\ bonus|clog\ allowance\ benefits\ bonus|clog\ allowance\ benefit\ grant|clog\ allowance\ benefits\ grant|clog\ allowance\ benefit\ points|clog\ allowance\ benefits\ points|clog\ allowance\ benefit\ reward|clog\ allowance\ benefits\ reward|clog\ allowance\ benefit\ coverage|clog\ allowance\ benefits\ coverage|clog\ allowance\ benefit\ fund|clog\ allowance\ benefits\ fund|clog\ allowance\ benefit\ support|clog\ allowance\ benefits\ support|additional\ clog\ allowance\ benefit|additional\ clog\ allowance\ benefits|extra\ clog\ allowance\ benefit|extra\ clog\ allowance\ benefits|clog\ allowance\ benefit\ \$400|clog\ allowance\ benefits\ \$400|clog\ allowance\ benefit\ \$600|clog\ allowance\ benefits\ \$600|clog\ allowance\ benefit\ \$800|clog\ allowance\ benefits\ \$800|clog\ allowance\ benefit\ \$900|clog\ allowance\ benefits\ \$900|clog\ allowance\ benefit\ of\ \$900|clog\ allowance\ benefits\ of\ \$900|clog\ allowance\ benefit\ worth\ \$900|clog\ allowance\ benefits\ worth\ \$900|clog\ allowance\ benefit\ up\ to\ \$900|clog\ allowance\ benefits\ up\ to\ \$900|clog\ allowance\ benefit\ for\ moms|clog\ allowance\ benefits\ for\ moms|clog\ allowance\ benefit\ for\ mothers|clog\ allowance\ benefits\ for\ mothers|clog\ allowance\ benefit\ for\ kids|clog\ allowance\ benefits\ for\ kids|clog\ allowance\ benefit\ for\ children|clog\ allowance\ benefits\ for\ children|clog\ allowance\ benefit\ for\ seniors|clog\ allowance\ benefits\ for\ seniors|clog\ allowance\ benefit\ for\ retirees|clog\ allowance\ benefits\ for\ retirees|clog\ allowance\ benefit\ for\ veterans|clog\ allowance\ benefits\ for\ veterans|clog\ allowance\ benefit\ for\ spouses|clog\ allowance\ benefits\ for\ spouses|clog\ allowance\ benefit\ for\ partners|clog\ allowance\ benefits\ for\ partners|clog\ allowance\ benefit\ for\ families|clog\ allowance\ benefits\ for\ families|clog\ allowance\ benefit\ for\ dependents|clog\ allowance\ benefits\ for\ dependents|clog\ allowance\ benefit\ card|clog\ allowance\ benefits\ card|clog\ allowance\ benefit\ pass|clog\ allowance\ benefits\ pass|clog\ allowance\ benefit\ access|clog\ allowance\ benefits\ access|clog\ allowance\ benefit\ entry|clog\ allowance\ benefits\ entry|clog\ allowance\ benefit\ \$1000|clog\ allowance\ benefits\ \$1000|clog\ allowance\ benefit\ worth\ \$1000|clog\ allowance\ benefits\ worth\ \$1000|clog\ allowance\ benefit\ up\ to\ \$1000|clog\ allowance\ benefits\ up\ to\ \$1000|clog\ allowance\ benefit\ \$125|clog\ allowance\ benefits\ \$125|clog\ allowance\ benefit\ \$175|clog\ allowance\ benefits\ \$175|clog\ allowance\ benefit\ for\ grandparents|clog\ allowance\ benefits\ for\ grandparents|clog\ allowance\ benefit\ for\ toddlers|clog\ allowance\ benefits\ for\ toddlers|clog\ allowance\ benefit\ for\ infants|clog\ allowance\ benefits\ for\ infants|clog\ allowance\ benefit\ for\ babies|clog\ allowance\ benefits\ for\ babies|clog\ allowance\ benefit\ for\ teens|clog\ allowance\ benefits\ for\ teens|clog\ allowance\ benefit\ for\ teenagers|clog\ allowance\ benefits\ for\ teenagers|clog\ allowance\ benefit\ for\ adults|clog\ allowance\ benefits\ for\ adults|clog\ allowance\ benefit\ for\ women|clog\ allowance\ benefits\ for\ women|clog\ allowance\ benefit\ for\ men|clog\ allowance\ benefits\ for\ men|clog\ allowance\ benefit\ for\ girls|clog\ allowance\ benefits\ for\ girls|clog\ allowance\ benefit\ for\ boys|clog\ allowance\ benefits\ for\ boys|clog\ allowance\ benefit\ ticket|clog\ allowance\ benefits\ ticket|clog\ allowance\ benefits\ voucher|clog\ allowance\ benefit\ membership|clog\ allowance\ benefits\ membership|clog\ allowance\ benefit\ subscription|clog\ allowance\ benefits\ subscription|clog\ allowance\ benefit\ \$1500|clog\ allowance\ benefits\ \$1500|clog\ allowance\ benefit\ worth\ \$1500|clog\ allowance\ benefits\ worth\ \$1500|clog\ allowance\ benefit\ up\ to\ \$1500|clog\ allowance\ benefits\ up\ to\ \$1500|clog\ allowance\ benefit\ \$225|clog\ allowance\ benefits\ \$225|clog\ allowance\ benefit\ \$275|clog\ allowance\ benefits\ \$275|clog\ allowance\ benefit\ is\ included|clog\ allowance\ benefits\ are\ included|clog\ allowance\ benefit\ is\ provided|clog\ allowance\ benefits\ are\ provided|clog\ allowance\ benefit\ \-\ included|clog\ allowance\ benefits\ \-\ included|clog\ allowance\ benefit\ \-\ provided|clog\ allowance\ benefits\ \-\ provided|a\ monthly\ clog\ allowance\ benefit|a\ monthly\ clog\ allowance\ benefits|the\ monthly\ clog\ allowance\ benefit|clog\ allowance\ benefit\ per\ month|clog\ allowance\ benefits\ per\ month|clog\ allowance\ benefit\ per\ year|clog\ allowance\ benefits\ per\ year|clog\ allowance\ benefit\ \(worth\ \$100\)|clog\ allowance\ benefits\ \(worth\ \$100\)|clog\ allowance\ benefit\ \&\ more|clog\ allowance\ benefits\ \&\ more|clog\ allowance\ benefit\ from\ day\ one|clog\ allowance\ benefits\ from\ day\ one|clog\ allowance\ benefit\ for\ every\ employee|clog\ allowance\ benefits\ for\ every\ employee|clog\ allowance\ benefit\ for\ each\ employee|clog\ allowance\ benefits\ for\ each\ employee|clog\ allowance\ benefit\ for\ every\ worker|clog\ allowance\ benefits\ for\ every\ worker|clog\ allowance\ benefit\ for\ each\ worker|clog\ allowance\ benefits\ for\ each\ worker|clog\ allowance\ benefit\ for\ employee|clog\ allowance\ benefits\ for\ employee|clog\ allowance\ benefit\ for\ worker|clog\ allowance\ benefits\ for\ worker|clog\ allowance\ benefit\ for\ all\ the\ staff|clog\ allowance\ benefits\ for\ all\ the\ staff|clog\ allowance\ benefit\ for\ all\ the\ employees|clog\ allowance\ benefits\ for\ all\ the\ employees|clog\ allowance\ benefit\ perks|clog\ allowance\ benefits\ perks|clog\ allowance\ benefit\ weekly|clog\ allowance\ benefits\ weekly|clog\ allowance\ benefit\ \$700|clog\ allowance\ benefits\ \$700|clog\ allowance\ benefit\ \$500|clog\ allowance\ benefits\ \$500|clog\ allowance\ benefit\ worth\ \$950|clog\ allowance\ benefits\ worth\ \$950|clog\ allowance\ benefit\ worth\ \$700|clog\ allowance\ benefits\ worth\ \$700|clog\ allowance\ benefit\ up\ to\ \$700|clog\ allowance\ benefits\ up\ to\ \$700|clog\ allowance\ benefit\ for\ sons|clog\ allowance\ benefits\ for\ sons|clog\ allowance\ benefit\ for\ daughters|clog\ allowance\ benefits\ for\ daughters|clog\ allowance\ benefit\ for\ siblings|clog\ allowance\ benefits\ for\ siblings|clog\ allowance\ benefit\ for\ brothers|clog\ allowance\ benefits\ for\ brothers|clog\ allowance\ benefit\ for\ sisters|clog\ allowance\ benefits\ for\ sisters|clog\ allowance\ benefit\ for\ husbands|clog\ allowance\ benefits\ for\ husbands|clog\ allowance\ benefit\ for\ wives|clog\ allowance\ benefits\ for\ wives|clog\ allowance\ benefit\ for\ grandchildren|clog\ allowance\ benefits\ for\ grandchildren|clog\ allowance\ benefit\ for\ nieces|clog\ allowance\ benefits\ for\ nieces|clog\ allowance\ benefit\ for\ nephews|clog\ allowance\ benefits\ for\ nephews|clog\ allowance\ benefit\ for\ uncles|clog\ allowance\ benefits\ for\ uncles|clog\ allowance\ benefit\ for\ aunts|clog\ allowance\ benefits\ for\ aunts|clog\ allowance\ benefit\ for\ cousins|clog\ allowance\ benefits\ for\ cousins|clog\ allowance\ benefit\ wallet|clog\ allowance\ benefits\ wallet|clog\ allowance\ benefit\ gift|clog\ allowance\ benefits\ gift|clog\ allowance\ benefit\ coupon|clog\ allowance\ benefits\ coupon|clog\ allowance\ benefit\ deal|clog\ allowance\ benefits\ deal|clog\ allowance\ benefit\ credit\ card|clog\ allowance\ benefits\ credit\ card|clog\ allowance\ benefit\ gift\ card|clog\ allowance\ benefits\ gift\ card|clog\ allowance\ benefit\ \$2000|clog\ allowance\ benefits\ \$2000|clog\ allowance\ benefit\ worth\ \$2000|clog\ allowance\ benefits\ worth\ \$2000|clog\ allowance\ benefit\ up\ to\ \$2000|clog\ allowance\ benefits\ up\ to\ \$2000|clog\ allowance\ benefit\ \$325|clog\ allowance\ benefits\ \$325|clog\ allowance\ benefit\ \$375|clog\ allowance\ benefits\ \$375|clog\ allowance\ benefit…|clog\ allowance\ benefits…|clog\ allowance\ benefit\ …|clog\ allowance\ benefits\ …|clog\ allowance\ benefit\-|clog\ allowance\ benefits\-|clog\ allowance\ benefit\ \-|clog\ allowance\ benefits\ \-|clog\ allowance\ benefit–|clog\ allowance\ benefits–|clog\ allowance\ benefit—|clog\ allowance\ benefits—|clog\ allowance\ benefit\ wallet\ for\ employees|clog\ allowance\ benefits\ wallet\ for\ employees|clog\ allowance\ benefit\ wallet\ for\ staff|clog\ allowance\ benefits\ wallet\ for\ staff|clog\ allowance\ benefit\ for\ in\-laws|clog\ allowance\ benefits\ for\ in\-laws|clog\ allowance\ benefit\ for\ stepchildren|clog\ allowance\ benefits\ for\ stepchildren|clog\ allowance\ benefit\ for\ stepkids|clog\ allowance\ benefits\ for\ stepkids|clog\ allowance\ benefit\ for\ foster\ children|clog\ allowance\ benefits\ for\ foster\ children|clog\ allowance\ benefit\ for\ adopted\ children|clog\ allowance\ benefits\ for\ adopted\ children|clog\ allowance\ benefit\ for\ godchildren|clog\ allowance\ benefits\ for\ godchildren|clog\ allowance\ benefit\ for\ grandsons|clog\ allowance\ benefits\ for\ grandsons|clog\ allowance\ benefit\ for\ granddaughters|clog\ allowance\ benefits\ for\ granddaughters|clog\ allowance\ benefit\ for\ great\-grandchildren|clog\ allowance\ benefits\ for\ great\-grandchildren|clog\ allowance\ benefit\ for\ parents\-in\-law|clog\ allowance\ benefits\ for\ parents\-in\-law|clog\ allowance\ benefit\ for\ mothers\-in\-law|clog\ allowance\ benefits\ for\ mothers\-in\-law|clog\ allowance\ benefit\ for\ fathers\-in\-law|clog\ allowance\ benefits\ for\ fathers\-in\-law|clog\ allowance\ benefit\ for\ sisters\-in\-law|clog\ allowance\ benefits\ for\ sisters\-in\-law|clog\ allowance\ benefit\ for\ brothers\-in\-law|clog\ allowance\ benefits\ for\ brothers\-in\-law|clog\ allowance\ benefit\ check|clog\ allowance\ benefits\ check|clog\ allowance\ benefit\ payout|clog\ allowance\ benefits\ payout|clog\ allowance\ benefit\ app|clog\ allowance\ benefits\ app|clog\ allowance\ benefit\ portal|clog\ allowance\ benefits\ portal|clog\ allowance\ benefit\ account|clog\ allowance\ benefits\ account|clog\ allowance\ benefit\ balance|clog\ allowance\ benefits\ balance|clog\ allowance\ benefit\ \$2500|clog\ allowance\ benefits\ \$2500|clog\ allowance\ benefit\ worth\ \$2500|clog\ allowance\ benefits\ worth\ \$2500|clog\ allowance\ benefit\ up\ to\ \$2500|clog\ allowance\ benefits\ up\ to\ \$2500|clog\ allowance\ benefit\ \$100|clog\ allowance\ benefits\ \$100|clog\ allowance\ benefit\ \$425|clog\ allowance\ benefits\ \$425|clog\ allowance\ benefit\ \$475|clog\ allowance\ benefits\ \$475|clog\ allowance\ benefit\ each\ month|clog\ allowance\ benefits\ each\ month|clog\ allowance\ benefit\ every\ month|clog\ allowance\ benefits\ every\ month|clog\ allowance\ benefit\ each\ year|clog\ allowance\ benefits\ each\ year|clog\ allowance\ benefit\ every\ year|clog\ allowance\ benefits\ every\ year|clog\ allowance\ benefit\ each\ week|clog\ allowance\ benefits\ each\ week|clog\ allowance\ benefit\ every\ week|clog\ allowance\ benefits\ every\ week|clog\ allowance\ benefit\ each\ day|clog\ allowance\ benefits\ each\ day|clog\ allowance\ benefit\ every\ day|clog\ allowance\ benefits\ every\ day|clog\ allowance\ benefit\ per\ week|clog\ allowance\ benefits\ per\ week|clog\ allowance\ benefit\ per\ day|clog\ allowance\ benefits\ per\ day|clog\ allowance\ benefit;|clog\ allowance\ benefits;|clog\ allowance\ benefit,|clog\ allowance\ benefits,|clog\ allowance\ benefit\ check\ for\ employees|clog\ allowance\ benefits\ check\ for\ employees|clog\ allowance\ benefit\ account\ for\ staff|clog\ allowance\ benefits\ account\ for\ staff|free\ clog\ allowance\ benefits\ for\ all\ staff|free\ clog\ allowance\ benefit\ for\ all\ employees|free\ clog\ allowance\ benefits\ for\ all\ employees|free\ clog\ allowance\ benefits\ for\ team|free\ clog\ allowance\ benefit\ for\ volunteers|free\ clog\ allowance\ benefits\ for\ volunteers|free\ clog\ allowance\ benefit\ for\ workers|free\ clog\ allowance\ benefits\ for\ workers|free\ clog\ allowance\ benefit\ for\ everyone|free\ clog\ allowance\ benefits\ for\ everyone|free\ clog\ allowance\ benefit\ for\ team\ members|free\ clog\ allowance\ benefits\ for\ team\ members|free\ clog\ allowance\ benefit\ for\ colleagues|free\ clog\ allowance\ benefits\ for\ colleagues|includes\ clog\ allowance\ benefit\ for\ staff|includes\ clog\ allowance\ benefits\ for\ staff|includes\ clog\ allowance\ benefit\ for\ employees|includes\ clog\ allowance\ benefits\ for\ employees|includes\ clog\ allowance\ benefit\ for\ all\ staff|includes\ clog\ allowance\ benefits\ for\ all\ staff|includes\ clog\ allowance\ benefit\ for\ all\ employees|includes\ clog\ allowance\ benefits\ for\ all\ employees|includes\ clog\ allowance\ benefit\ for\ team|includes\ clog\ allowance\ benefits\ for\ team|includes\ clog\ allowance\ benefit\ for\ volunteers|includes\ clog\ allowance\ benefits\ for\ volunteers|includes\ clog\ allowance\ benefit\ for\ workers|includes\ clog\ allowance\ benefits\ for\ workers|includes\ clog\ allowance\ benefit\ for\ everyone|includes\ clog\ allowance\ benefits\ for\ everyone|includes\ clog\ allowance\ benefit\ for\ team\ members|includes\ clog\ allowance\ benefits\ for\ team\ members|includes\ clog\ allowance\ benefit\ for\ colleagues|includes\ clog\ allowance\ benefits\ for\ colleagues|with\ clog\ allowance\ benefit\ for\ staff|with\ clog\ allowance\ benefits\ for\ staff|with\ clog\ allowance\ benefit\ for\ employees|with\ clog\ allowance\ benefits\ for\ employees|with\ clog\ allowance\ benefit\ for\ all\ staff|with\ clog\ allowance\ benefits\ for\ all\ staff|with\ clog\ allowance\ benefit\ for\ all\ employees|with\ clog\ allowance\ benefits\ for\ all\ employees|with\ clog\ allowance\ benefit\ for\ team|with\ clog\ allowance\ benefits\ for\ team|with\ clog\ allowance\ benefit\ for\ volunteers|with\ clog\ allowance\ benefits\ for\ volunteers|with\ clog\ allowance\ benefit\ for\ workers|with\ clog\ allowance\ benefits\ for\ workers|with\ clog\ allowance\ benefit\ for\ everyone|with\ clog\ allowance\ benefits\ for\ everyone|with\ clog\ allowance\ benefit\ for\ team\ members|with\ clog\ allowance\ benefits\ for\ team\ members|with\ clog\ allowance\ benefit\ for\ colleagues|with\ clog\ allowance\ benefits\ for\ colleagues|our\ clog\ allowance\ benefits\ for\ employees|our\ clog\ allowance\ benefit\ for\ all\ staff|our\ clog\ allowance\ benefits\ for\ all\ staff|our\ clog\ allowance\ benefit\ for\ all\ employees|our\ clog\ allowance\ benefits\ for\ all\ employees|our\ clog\ allowance\ benefits\ for\ team|our\ clog\ allowance\ benefit\ for\ volunteers|our\ clog\ allowance\ benefits\ for\ volunteers|our\ clog\ allowance\ benefit\ for\ workers|our\ clog\ allowance\ benefits\ for\ workers|our\ clog\ allowance\ benefit\ for\ everyone|our\ clog\ allowance\ benefits\ for\ everyone|our\ clog\ allowance\ benefit\ for\ team\ members|our\ clog\ allowance\ benefits\ for\ team\ members|our\ clog\ allowance\ benefit\ for\ colleagues|our\ clog\ allowance\ benefits\ for\ colleagues|your\ clog\ allowance\ benefits\ for\ staff|your\ clog\ allowance\ benefit\ for\ employees|your\ clog\ allowance\ benefits\ for\ employees|your\ clog\ allowance\ benefit\ for\ all\ staff|your\ clog\ allowance\ benefits\ for\ all\ staff|your\ clog\ allowance\ benefit\ for\ all\ employees|your\ clog\ allowance\ benefits\ for\ all\ employees|your\ clog\ allowance\ benefit\ for\ team|your\ clog\ allowance\ benefits\ for\ team|your\ clog\ allowance\ benefit\ for\ volunteers|your\ clog\ allowance\ benefits\ for\ volunteers|your\ clog\ allowance\ benefit\ for\ workers|your\ clog\ allowance\ benefits\ for\ workers|your\ clog\ allowance\ benefit\ for\ everyone|your\ clog\ allowance\ benefits\ for\ everyone|your\ clog\ allowance\ benefit\ for\ team\ members|your\ clog\ allowance\ benefits\ for\ team\ members|your\ clog\ allowance\ benefit\ for\ colleagues|your\ clog\ allowance\ benefits\ for\ colleagues|clog\ allowance\ benefit\ for\ widows|clog\ allowance\ benefits\ for\ widows|clog\ allowance\ benefit\ for\ widowers|clog\ allowance\ benefits\ for\ widowers|clog\ allowance\ benefit\ for\ orphans|clog\ allowance\ benefits\ for\ orphans|clog\ allowance\ benefit\ for\ foster\ parents|clog\ allowance\ benefits\ for\ foster\ parents|clog\ allowance\ benefit\ for\ single\ parents|clog\ allowance\ benefits\ for\ single\ parents|clog\ allowance\ benefit\ for\ new\ parents|clog\ allowance\ benefits\ for\ new\ parents|clog\ allowance\ benefit\ for\ expecting\ mothers|clog\ allowance\ benefits\ for\ expecting\ mothers|clog\ allowance\ benefit\ for\ pregnant\ women|clog\ allowance\ benefits\ for\ pregnant\ women|clog\ allowance\ benefit\ helpline|clog\ allowance\ benefits\ helpline|clog\ allowance\ benefit\ hotline|clog\ allowance\ benefits\ hotline|clog\ allowance\ benefit\ center|clog\ allowance\ benefits\ center|clog\ allowance\ benefit\ centre|clog\ allowance\ benefits\ centre|clog\ allowance\ benefit\ office|clog\ allowance\ benefits\ office|clog\ allowance\ benefit\ desk|clog\ allowance\ benefits\ desk|clog\ allowance\ benefit\ line|clog\ allowance\ benefits\ line|clog\ allowance\ benefit\ \$3000|clog\ allowance\ benefits\ \$3000|clog\ allowance\ benefit\ worth\ \$3000|clog\ allowance\ benefits\ worth\ \$3000|clog\ allowance\ benefit\ up\ to\ \$3000|clog\ allowance\ benefits\ up\ to\ \$3000|clog\ allowance\ benefit\ \$525|clog\ allowance\ benefits\ \$525|clog\ allowance\ benefit\ \$575|clog\ allowance\ benefits\ \$575|clog\ allowance\ benefit\ twice\ a\ month|clog\ allowance\ benefits\ twice\ a\ month|clog\ allowance\ benefit\ twice\ a\ year|clog\ allowance\ benefits\ twice\ a\ year|clog\ allowance\ benefit\ once\ a\ month|clog\ allowance\ benefits\ once\ a\ month|clog\ allowance\ benefit\ once\ a\ year|clog\ allowance\ benefits\ once\ a\ year|clog\ allowance\ benefit\.\.|clog\ allowance\ benefits\.\.|free\ clog\-allowance\ benefit|free\ clog\-allowance\ benefits|includes\ clog\-allowance\ benefit|includes\ clog\-allowance\ benefits|with\ clog\-allowance\ benefit|with\ clog\-allowance\ benefits|our\ clog\-allowance\ benefit|our\ clog\-allowance\ benefits|your\ clog\-allowance\ benefit|your\ clog\-allowance\ benefits|a\ clog\-allowance\ benefits|the\ clog\-allowance\ benefit|monthly\ clog\-allowance\ benefit|monthly\ clog\-allowance\ benefits|annual\ clog\-allowance\ benefit|annual\ clog\-allowance\ benefits|generous\ clog\-allowance\ benefit|generous\ clog\-allowance\ benefits|paid\ clog\-allowance\ benefit|paid\ clog\-allowance\ benefits|clog\-allowance\ benefits\ for\ employees|clog\-allowance\ benefits\ for\ all\ staff|clog\-allowance\ benefits\ for\ all\ employees|clog\-allowance\ benefits\ for\ team|clog\-allowance\ benefit\ for\ volunteers|clog\-allowance\ benefits\ for\ volunteers|clog\-allowance\ benefit\ for\ workers|clog\-allowance\ benefits\ for\ workers|clog\-allowance\ benefit\ for\ everyone|clog\-allowance\ benefits\ for\ everyone|clog\-allowance\ benefit\ for\ team\ members|clog\-allowance\ benefits\ for\ team\ members|clog\-allowance\ benefit\ for\ colleagues|clog\-allowance\ benefits\ for\ colleagues|clog\-allowance\ benefit\ for\ contractors|clog\-allowance\ benefits\ for\ contractors|clog\-allowance\ benefit\ for\ interns|clog\-allowance\ benefits\ for\ interns|clog\-allowance\ benefit\ package|clog\-allowance\ benefits\ package|clog\-allowance\ benefit\ scheme|clog\-allowance\ benefits\ scheme|clog\-allowance\ benefit\ policy|clog\-allowance\ benefits\ policy|clog\-allowance\ benefit\ perk|clog\-allowance\ benefits\ perk|clog\-allowance\ benefit\ options|clog\-allowance\ benefits\ options|clog\ allowance\ benefit\ \$3500|clog\ allowance\ benefits\ \$3500|clog\ allowance\ benefit\ worth\ \$3500|clog\ allowance\ benefits\ worth\ \$3500|clog\ allowance\ benefit\ up\ to\ \$3500|clog\ allowance\ benefits\ up\ to\ \$3500|clog\ allowance\ benefit\ \$625|clog\ allowance\ benefits\ \$625|clog\ allowance\ benefit\ \$675|clog\ allowance\ benefits\ \$675|clog\ allowance\ benefit\ for\ stepparents|clog\ allowance\ benefits\ for\ stepparents|clog\ allowance\ benefit\ for\ stepmothers|clog\ allowance\ benefits\ for\ stepmothers|clog\ allowance\ benefit\ for\ stepfathers|clog\ allowance\ benefits\ for\ stepfathers|clog\ allowance\ benefit\ for\ godparents|clog\ allowance\ benefits\ for\ godparents|clog\ allowance\ benefit\ for\ godmothers|clog\ allowance\ benefits\ for\ godmothers|clog\ allowance\ benefit\ for\ godfathers|clog\ allowance\ benefits\ for\ godfathers|clog\ allowance\ benefit\ for\ boyfriends|clog\ allowance\ benefits\ for\ boyfriends|clog\ allowance\ benefit\ for\ girlfriends|clog\ allowance\ benefits\ for\ girlfriends|clog\ allowance\ benefit\ marketplace|clog\ allowance\ benefits\ marketplace|clog\ allowance\ benefit\ store|clog\ allowance\ benefits\ store|clog\ allowance\ benefit\ shop|clog\ allowance\ benefits\ shop|clog\ allowance\ benefit\ catalog|clog\ allowance\ benefits\ catalog|clog\ allowance\ benefit\ catalogue|clog\ allowance\ benefits\ catalogue|clog\ allowance\ benefit\ directory|clog\ allowance\ benefits\ directory|clog\ allowance\ benefit\ guide|clog\ allowance\ benefits\ guide|clog\ allowance\ benefit\ handbook|clog\ allowance\ benefits\ handbook|clog\ allowance\ benefit\ every\ other\ month|clog\ allowance\ benefits\ every\ other\ month|clog\ allowance\ benefit\ every\ other\ year|clog\ allowance\ benefits\ every\ other\ year|clog\ allowance\ benefit\ every\ other\ week|clog\ allowance\ benefits\ every\ other\ week|clog\ allowance\ benefit\ twice\ weekly|clog\ allowance\ benefits\ twice\ weekly|clog\ allowance\ benefit\ twice\ monthly|clog\ allowance\ benefits\ twice\ monthly|clog\ allowance\ benefit\ twice\ yearly|clog\ allowance\ benefits\ twice\ yearly|clog\ allowance\ benefit\ once\ weekly|clog\ allowance\ benefits\ once\ weekly|clog\ allowance\ benefits\.\.\.|"clog\ allowance\ benefit"|"clog\ allowance\ benefits"|'clog\ allowance\ benefit'|'clog\ allowance\ benefits'|“clog\ allowance\ benefit”|“clog\ allowance\ benefits”|‘clog\ allowance\ benefit’|‘clog\ allowance\ benefits’|\[clog\ allowance\ benefit\]|\[clog\ allowance\ benefits\]|\{clog\ allowance\ benefit\}|\{clog\ allowance\ benefits\}|«clog\ allowance\ benefit»|«clog\ allowance\ benefits»|\(clog\ allowance\ benefit|\(clog\ allowance\ benefits|\[clog\ allowance\ benefit|\[clog\ allowance\ benefits|clog​\ allowance\ benefit|clog​\ allowance\ benefits|clog\ allowance\ bene​fit|clog\ allowance\ bene​fits|clog‌\ allowance\ benefit|clog‌\ allowance\ benefits|clog\ allowance\ bene‌fit|clog\ allowance\ bene‌fits|clog‍\ allowance\ benefit|clog‍\ allowance\ benefits|clog\ allowance\ bene‍fit|clog\ allowance\ bene‍fits|clog­\ allowance\ benefit|clog­\ allowance\ benefits|clog\ allowance\ bene­fit|clog\ allowance\ bene­fits|clog⁠\ allowance\ benefit|clog⁠\ allowance\ benefits|clog\ allowance\ bene⁠fit|clog\ allowance\ bene⁠fits|clog﻿\ allowance\ benefit|clog﻿\ allowance\ benefits|clog\ allowance\ bene﻿fit|clog\ allowance\ bene﻿fits|clog\ allowance\ benefit\ \&\ perks|clog\ allowance\ benefits\ \&\ perks|clog\ allowance\ benefit\ \+\ perks|clog\ allowance\ benefits\ \+\ perks|clog\ allowance\ benefit\ \&\ benefits|clog\ allowance\ benefits\ \&\ benefits|clog\ allowance\ benefit\ \+\ benefits|clog\ allowance\ benefits\ \+\ benefits|clog\ allowance\ benefit\ \&\ extras|clog\ allowance\ benefits\ \&\ extras|clog\ allowance\ benefit\ \+\ extras|clog\ allowance\ benefits\ \+\ extras|plus\ clog\ allowance\ benefit|plus\ clog\ allowance\ benefits|plus\ clog\ allowance\ benefit\ program|plus\ clog\ allowance\ benefits\ program|also\ clog\ allowance\ benefit|also\ clog\ allowance\ benefits|also\ clog\ allowance\ benefit\ program|also\ clog\ allowance\ benefits\ program|our\ clog\ allowance\ benefit\ scheme|our\ clog\ allowance\ benefits\ scheme|our\ clog\ allowance\ benefit\ perk|our\ clog\ allowance\ benefits\ perk|your\ clog\ allowance\ benefits\ program|your\ clog\ allowance\ benefits\ plan|your\ clog\ allowance\ benefit\ package|your\ clog\ allowance\ benefits\ package|your\ clog\ allowance\ benefit\ scheme|your\ clog\ allowance\ benefits\ scheme|your\ clog\ allowance\ benefit\ perk|your\ clog\ allowance\ benefits\ perk|the\ clog\ allowance\ benefits\ program|the\ clog\ allowance\ benefits\ scheme|the\ clog\ allowance\ benefits\ perk|a\ clog\ allowance\ benefits\ scheme|a\ clog\ allowance\ benefits\ perk|free\ clog\ allowance\ benefit\ package|free\ clog\ allowance\ benefits\ package|free\ clog\ allowance\ benefit\ scheme|free\ clog\ allowance\ benefits\ scheme|free\ clog\ allowance\ benefit\ perk|free\ clog\ allowance\ benefits\ perk|staff\ clog\ allowance\ benefits\ program|staff\ clog\ allowance\ benefit\ plan|staff\ clog\ allowance\ benefits\ plan|staff\ clog\ allowance\ benefit\ package|staff\ clog\ allowance\ benefits\ package|staff\ clog\ allowance\ benefit\ scheme|staff\ clog\ allowance\ benefits\ scheme|staff\ clog\ allowance\ benefit\ perk|staff\ clog\ allowance\ benefits\ perk|employee\ clog\ allowance\ benefits\ plan|employee\ clog\ allowance\ benefit\ package|employee\ clog\ allowance\ benefits\ package|employee\ clog\ allowance\ benefit\ scheme|employee\ clog\ allowance\ benefits\ scheme|employee\ clog\ allowance\ benefit\ perk|employee\ clog\ allowance\ benefits\ perk|monthly\ clog\ allowance\ benefit\ scheme|monthly\ clog\ allowance\ benefits\ scheme|monthly\ clog\ allowance\ benefit\ perk|monthly\ clog\ allowance\ benefits\ perk|annual\ clog\ allowance\ benefits\ program|annual\ clog\ allowance\ benefits\ plan|annual\ clog\ allowance\ benefits\ package|annual\ clog\ allowance\ benefit\ scheme|annual\ clog\ allowance\ benefits\ scheme|annual\ clog\ allowance\ benefit\ perk|annual\ clog\ allowance\ benefits\ perk|generous\ clog\ allowance\ benefits\ plan|generous\ clog\ allowance\ benefits\ package|generous\ clog\ allowance\ benefit\ scheme|generous\ clog\ allowance\ benefits\ scheme|generous\ clog\ allowance\ benefit\ perk|generous\ clog\ allowance\ benefits\ perk|paid\ clog\ allowance\ benefit\ program|paid\ clog\ allowance\ benefits\ program|paid\ clog\ allowance\ benefit\ plan|paid\ clog\ allowance\ benefits\ plan|paid\ clog\ allowance\ benefit\ package|paid\ clog\ allowance\ benefits\ package|paid\ clog\ allowance\ benefit\ scheme|paid\ clog\ allowance\ benefits\ scheme|paid\ clog\ allowance\ benefit\ perk|paid\ clog\ allowance\ benefits\ perk|includes\ clog\ allowance\ benefits\ program|includes\ clog\ allowance\ benefit\ plan|includes\ clog\ allowance\ benefits\ plan|includes\ clog\ allowance\ benefit\ package|includes\ clog\ allowance\ benefits\ package|includes\ clog\ allowance\ benefit\ scheme|includes\ clog\ allowance\ benefits\ scheme|includes\ clog\ allowance\ benefit\ perk|includes\ clog\ allowance\ benefits\ perk|with\ clog\ allowance\ benefit\ program|with\ clog\ allowance\ benefits\ program|with\ clog\ allowance\ benefit\ plan|with\ clog\ allowance\ benefits\ plan|with\ clog\ allowance\ benefit\ package|with\ clog\ allowance\ benefits\ package|with\ clog\ allowance\ benefit\ scheme|with\ clog\ allowance\ benefits\ scheme|with\ clog\ allowance\ benefit\ perk|with\ clog\ allowance\ benefits\ perk|clog\ allowance\ benefit\ for\ fiances|clog\ allowance\ benefits\ for\ fiances|clog\ allowance\ benefit\ for\ fiancees|clog\ allowance\ benefits\ for\ fiancees|clog\ allowance\ benefit\ for\ roommates|clog\ allowance\ benefits\ for\ roommates|clog\ allowance\ benefit\ for\ housemates|clog\ allowance\ benefits\ for\ housemates|clog\ allowance\ benefit\ for\ neighbors|clog\ allowance\ benefits\ for\ neighbors|clog\ allowance\ benefit\ for\ neighbours|clog\ allowance\ benefits\ for\ neighbours|clog\ allowance\ benefit\ for\ guests|clog\ allowance\ benefits\ for\ guests|clog\ allowance\ benefit\ for\ visitors|clog\ allowance\ benefits\ for\ visitors|clog\ allowance\ benefit\ lounge|clog\ allowance\ benefits\ lounge|clog\ allowance\ benefit\ room|clog\ allowance\ benefits\ room|clog\ allowance\ benefit\ space|clog\ allowance\ benefits\ space|clog\ allowance\ benefit\ area|clog\ allowance\ benefits\ area|clog\ allowance\ benefit\ zone|clog\ allowance\ benefits\ zone|clog\ allowance\ benefit\ corner|clog\ allowance\ benefits\ corner|clog\ allowance\ benefit\ hub|clog\ allowance\ benefits\ hub|clog\ allowance\ benefit\ club|clog\ allowance\ benefits\ club|clog\ allowance\ benefit\ \$4000|clog\ allowance\ benefits\ \$4000|clog\ allowance\ benefit\ worth\ \$4000|clog\ allowance\ benefits\ worth\ \$4000|clog\ allowance\ benefit\ up\ to\ \$4000|clog\ allowance\ benefits\ up\ to\ \$4000|clog\ allowance\ benefit\ \$725|clog\ allowance\ benefits\ \$725|clog\ allowance\ benefit\ \$775|clog\ allowance\ benefits\ \$775|clog\ allowance\ benefit\ every\ fortnight|clog\ allowance\ benefits\ every\ fortnight|clog\ allowance\ benefit\ fortnightly|clog\ allowance\ benefits\ fortnightly|clog\ allowance\ benefit\ biweekly|clog\ allowance\ benefits\ biweekly|clog\ allowance\ benefit\ every\ two\ weeks|clog\ allowance\ benefits\ every\ two\ weeks|clog\ allowance\ benefit\ every\ two\ months|clog\ allowance\ benefits\ every\ two\ months|clog\ allowance\ benefit\~|clog\ allowance\ benefits\~|clog\ allowance\ benefit\*|clog\ allowance\ benefits\*|clog\ allowance\ benefit\ for\ landlords|clog\ allowance\ benefits\ for\ landlords|clog\ allowance\ benefit\ for\ landladies|clog\ allowance\ benefits\ for\ landladies|clog\ allowance\ benefit\ for\ tenants|clog\ allowance\ benefits\ for\ tenants|clog\ allowance\ benefit\ for\ renters|clog\ allowance\ benefits\ for\ renters|clog\ allowance\ benefit\ for\ homeowners|clog\ allowance\ benefits\ for\ homeowners|clog\ allowance\ benefit\ for\ residents|clog\ allowance\ benefits\ for\ residents|clog\ allowance\ benefit\ for\ occupants|clog\ allowance\ benefits\ for\ occupants|clog\ allowance\ benefit\ for\ dwellers|clog\ allowance\ benefits\ for\ dwellers|clog\ allowance\ benefit\ for\ lodgers|clog\ allowance\ benefits\ for\ lodgers|clog\ allowance\ benefit\ for\ boarders|clog\ allowance\ benefits\ for\ boarders|clog\ allowance\ benefit\ arena|clog\ allowance\ benefits\ arena|clog\ allowance\ benefit\ stadium|clog\ allowance\ benefits\ stadium|clog\ allowance\ benefit\ venue|clog\ allowance\ benefits\ venue|clog\ allowance\ benefit\ campus|clog\ allowance\ benefits\ campus|clog\ allowance\ benefit\ facility|clog\ allowance\ benefits\ facility|clog\ allowance\ benefit\ complex|clog\ allowance\ benefits\ complex|clog\ allowance\ benefit\ pavilion|clog\ allowance\ benefits\ pavilion|clog\ allowance\ benefit\ terrace|clog\ allowance\ benefits\ terrace|clog\ allowance\ benefit\ balcony|clog\ allowance\ benefits\ balcony|clog\ allowance\ benefit\ deck|clog\ allowance\ benefits\ deck|clog\ allowance\ benefit\ patio|clog\ allowance\ benefits\ patio|clog\ allowance\ benefit\ \$4500|clog\ allowance\ benefits\ \$4500|clog\ allowance\ benefit\ worth\ \$4500|clog\ allowance\ benefits\ worth\ \$4500|clog\ allowance\ benefit\ up\ to\ \$4500|clog\ allowance\ benefits\ up\ to\ \$4500|clog\ allowance\ benefit\ \$825|clog\ allowance\ benefits\ \$825|clog\ allowance\ benefit\ \$875|clog\ allowance\ benefits\ \$875|clog\ allowance\ benefit\ each\ quarter|clog\ allowance\ benefits\ each\ quarter|clog\ allowance\ benefit\ per\ quarter|clog\ allowance\ benefits\ per\ quarter|clog\ allowance\ benefit\ every\ semester|clog\ allowance\ benefits\ every\ semester|clog\ allowance\ benefit\ each\ semester|clog\ allowance\ benefits\ each\ semester|clog\ allowance\ benefit\ per\ semester|clog\ allowance\ benefits\ per\ semester|clog\ allowance\ benefit\ every\ trimester|clog\ allowance\ benefits\ every\ trimester|clog\ allowance\ benefit\^|clog\ allowance\ benefits\^|clog\ allowance\ benefit\#|clog\ allowance\ benefits\#|clog\ allowance\ benefit@|clog\ allowance\ benefits@|•clog\ allowance\ benefit|•clog\ allowance\ benefits|\*\ clog\ allowance\ benefit|\*\ clog\ allowance\ benefits|>\ clog\ allowance\ benefit|>\ clog\ allowance\ benefits|—\ clog\ allowance\ benefit|—\ clog\ allowance\ benefits|–\ clog\ allowance\ benefit|–\ clog\ allowance\ benefits|enjoy\ clog\ allowance\ benefit|enjoy\ clog\ allowance\ benefits|enjoy\ clog\ allowance\ benefit\ program|enjoy\ clog\ allowance\ benefits\ program|get\ clog\ allowance\ benefit|get\ clog\ allowance\ benefits|get\ clog\ allowance\ benefit\ program|get\ clog\ allowance\ benefits\ program|receive\ clog\ allowance\ benefit|receive\ clog\ allowance\ benefits|receive\ clog\ allowance\ benefit\ program|receive\ clog\ allowance\ benefits\ program|offering\ clog\ allowance\ benefit|offering\ clog\ allowance\ benefits|offering\ clog\ allowance\ benefit\ program|offering\ clog\ allowance\ benefits\ program|providing\ clog\ allowance\ benefit|providing\ clog\ allowance\ benefits|providing\ clog\ allowance\ benefit\ program|providing\ clog\ allowance\ benefits\ program|featuring\ clog\ allowance\ benefit|featuring\ clog\ allowance\ benefits|featuring\ clog\ allowance\ benefit\ program|featuring\ clog\ allowance\ benefits\ program|clog\ allowance\ benefit\ \&\ rewards|clog\ allowance\ benefits\ \&\ rewards|clog\ allowance\ benefit\ \+\ rewards|clog\ allowance\ benefits\ \+\ rewards|clog\ allowance\ benefit\ \&\ savings|clog\ allowance\ benefits\ \&\ savings|clog\ allowance\ benefit\ \+\ savings|clog\ allowance\ benefits\ \+\ savings|clog\ allowance\ benefit\ \&\ discounts|clog\ allowance\ benefits\ \&\ discounts|clog\ allowance\ benefit\ \+\ discounts|clog\ allowance\ benefits\ \+\ discounts|‹clog\ allowance\ benefit›|‹clog\ allowance\ benefits›|„clog\ allowance\ benefit“|„clog\ allowance\ benefits“|〈clog\ allowance\ benefit〉|〈clog\ allowance\ benefits〉|​clog\ allowance\ benefit|​clog\ allowance\ benefits|clog\ allowance\ benefit​|clog\ allowance\ benefits​|⁠clog\ allowance\ benefit|⁠clog\ allowance\ benefits|clog\ allowance\ benefit⁠|clog\ allowance\ benefits⁠|﻿clog\ allowance\ benefit|﻿clog\ allowance\ benefits|clog\ allowance\ benefit﻿|clog\ allowance\ benefits﻿|great\ clog\ allowance\ benefit|great\ clog\ allowance\ benefits|great\ clog\ allowance\ benefit\ program|discounted\ clog\ allowance\ benefit|discounted\ clog\ allowance\ benefits|discounted\ clog\ allowance\ benefit\ program|employer\-paid\ clog\ allowance\ benefit|employer\-paid\ clog\ allowance\ benefits|employer\-paid\ clog\ allowance\ benefit\ program|company\-paid\ clog\ allowance\ benefit|company\-paid\ clog\ allowance\ benefits|company\-paid\ clog\ allowance\ benefit\ program|exclusive\ clog\ allowance\ benefit|exclusive\ clog\ allowance\ benefits|exclusive\ clog\ allowance\ benefit\ program|premium\ clog\ allowance\ benefit|premium\ clog\ allowance\ benefits|premium\ clog\ allowance\ benefit\ program|clog\ allowance\ benefit\ after\ probation|clog\ allowance\ benefits\ after\ probation|clog\ allowance\ benefit\ for\ part\-time\ employees|clog\ allowance\ benefits\ for\ part\-time\ employees|clog\ allowance\ benefit\ for\ full\-time\ employees|clog\ allowance\ benefits\ for\ full\-time\ employees|clog\ allowance\ benefit\?\?|clog\ allowance\ benefits\?\?|clog\ allowance\ benefits!\?|clog\ allowance\ benefit\ for\ customers|clog\ allowance\ benefits\ for\ customers|clog\ allowance\ benefit\ for\ clients|clog\ allowance\ benefits\ for\ clients|clog\ allowance\ benefits\ for\ members|clog\ allowance\ benefit\ for\ subscribers|clog\ allowance\ benefits\ for\ subscribers|clog\ allowance\ benefit\ for\ patrons|clog\ allowance\ benefits\ for\ patrons|clog\ allowance\ benefit\ for\ shoppers|clog\ allowance\ benefits\ for\ shoppers|clog\ allowance\ benefit\ for\ buyers|clog\ allowance\ benefits\ for\ buyers|clog\ allowance\ benefit\ for\ users|clog\ allowance\ benefits\ for\ users|clog\ allowance\ benefit\ studio|clog\ allowance\ benefits\ studio|clog\ allowance\ benefit\ gymnasium|clog\ allowance\ benefits\ gymnasium|clog\ allowance\ benefit\ courtyard|clog\ allowance\ benefits\ courtyard|clog\ allowance\ benefit\ garden|clog\ allowance\ benefits\ garden|clog\ allowance\ benefit\ rooftop|clog\ allowance\ benefits\ rooftop|clog\ allowance\ benefit\ clubhouse|clog\ allowance\ benefits\ clubhouse|clog\ allowance\ benefit\ lodge|clog\ allowance\ benefits\ lodge|clog\ allowance\ benefit\ resort|clog\ allowance\ benefits\ resort|clog\ allowance\ benefit\ \$5000|clog\ allowance\ benefits\ \$5000|clog\ allowance\ benefit\ worth\ \$5000|clog\ allowance\ benefits\ worth\ \$5000|clog\ allowance\ benefit\ up\ to\ \$5000|clog\ allowance\ benefits\ up\ to\ \$5000|clog\ allowance\ benefit\ \$925|clog\ allowance\ benefits\ \$925|clog\ allowance\ benefit\ \$975|clog\ allowance\ benefits\ \$975|clog\ allowance\ benefit\ per\ annum|clog\ allowance\ benefits\ per\ annum|clog\ allowance\ benefit\ each\ trimester|clog\ allowance\ benefits\ each\ trimester|clog\ allowance\ benefit\ per\ trimester|clog\ allowance\ benefits\ per\ trimester|clog\ allowance\ benefit\ every\ academic\ year|clog\ allowance\ benefits\ every\ academic\ year|clog\ allowance\ benefit\ each\ academic\ year|clog\ allowance\ benefits\ each\ academic\ year|claim\ clog\ allowance\ benefit|claim\ clog\ allowance\ benefits|redeem\ clog\ allowance\ benefit|redeem\ clog\ allowance\ benefits|unlock\ clog\ allowance\ benefit|unlock\ clog\ allowance\ benefits|access\ clog\ allowance\ benefit|access\ clog\ allowance\ benefits|explore\ clog\ allowance\ benefit|explore\ clog\ allowance\ benefits|discover\ clog\ allowance\ benefit|discover\ clog\ allowance\ benefits|clog\ allowance\ benefit\ \&\ bonuses|clog\ allowance\ benefits\ \&\ bonuses|clog\ allowance\ benefit\ \+\ bonuses|clog\ allowance\ benefits\ \+\ bonuses|clog\ allowance\ benefit\ \&\ offers|clog\ allowance\ benefits\ \&\ offers|clog\ allowance\ benefit\ \+\ offers|clog\ allowance\ benefits\ \+\ offers|clog\ allowance\ benefit\ \&\ deals|clog\ allowance\ benefits\ \&\ deals|clog\ allowance\ benefit\ \+\ deals|clog\ allowance\ benefits\ \+\ deals|《clog\ allowance\ benefit》|《clog\ allowance\ benefits》|「clog\ allowance\ benefit」|「clog\ allowance\ benefits」|【clog\ allowance\ benefit】|【clog\ allowance\ benefits】|clog\ allowance\ benefit%|clog\ allowance\ benefits%|amazing\ clog\ allowance\ benefit|amazing\ clog\ allowance\ benefits|amazing\ clog\ allowance\ benefit\ program|wonderful\ clog\ allowance\ benefit|wonderful\ clog\ allowance\ benefits|wonderful\ clog\ allowance\ benefit\ program|outstanding\ clog\ allowance\ benefit|outstanding\ clog\ allowance\ benefits|outstanding\ clog\ allowance\ benefit\ program|exceptional\ clog\ allowance\ benefit|exceptional\ clog\ allowance\ benefits|exceptional\ clog\ allowance\ benefit\ program|special\ clog\ allowance\ benefit|special\ clog\ allowance\ benefits|special\ clog\ allowance\ benefit\ program|unique\ clog\ allowance\ benefit|unique\ clog\ allowance\ benefits|unique\ clog\ allowance\ benefit\ program|\$200\ clog\ allowance\ benefit|\$200\ clog\ allowance\ benefits|\$500\ clog\ allowance\ benefit|\$500\ clog\ allowance\ benefits|clog\ allowance\ benefit\ up\ to\ \$500|clog\ allowance\ benefits\ up\ to\ \$500|clog\ allowance\ benefit\ on\ fridays|clog\ allowance\ benefits\ on\ fridays|clog\ allowance\ benefit\ on\ weekends|clog\ allowance\ benefits\ on\ weekends|clog\ allowance\ benefit\ every\ friday|clog\ allowance\ benefit\ each\ friday|clog\ allowance\ benefit\ for\ athletes|clog\ allowance\ benefits\ for\ athletes|clog\ allowance\ benefit\ for\ players|clog\ allowance\ benefits\ for\ players|clog\ allowance\ benefit\ for\ coaches|clog\ allowance\ benefits\ for\ coaches|clog\ allowance\ benefit\ for\ referees|clog\ allowance\ benefits\ for\ referees|clog\ allowance\ benefit\ for\ spectators|clog\ allowance\ benefits\ for\ spectators|clog\ allowance\ benefit\ for\ fans|clog\ allowance\ benefits\ for\ fans|clog\ allowance\ benefit\ for\ supporters|clog\ allowance\ benefits\ for\ supporters|clog\ allowance\ benefit\ field|clog\ allowance\ benefits\ field|clog\ allowance\ benefit\ court|clog\ allowance\ benefits\ court|clog\ allowance\ benefit\ pitch|clog\ allowance\ benefits\ pitch|clog\ allowance\ benefit\ rink|clog\ allowance\ benefits\ rink|clog\ allowance\ benefit\ pool|clog\ allowance\ benefits\ pool|clog\ allowance\ benefit\ track|clog\ allowance\ benefits\ track|clog\ allowance\ benefit\ trail|clog\ allowance\ benefits\ trail|clog\ allowance\ benefit\ beach|clog\ allowance\ benefits\ beach|clog\ allowance\ benefit\ \$5500|clog\ allowance\ benefits\ \$5500|clog\ allowance\ benefit\ worth\ \$5500|clog\ allowance\ benefits\ worth\ \$5500|clog\ allowance\ benefit\ up\ to\ \$5500|clog\ allowance\ benefits\ up\ to\ \$5500|clog\ allowance\ benefit\ \$1025|clog\ allowance\ benefits\ \$1025|clog\ allowance\ benefit\ \$1075|clog\ allowance\ benefits\ \$1075|clog\ allowance\ benefit\ each\ season|clog\ allowance\ benefits\ each\ season|clog\ allowance\ benefit\ per\ season|clog\ allowance\ benefits\ per\ season|clog\ allowance\ benefit\ every\ term|clog\ allowance\ benefits\ every\ term|clog\ allowance\ benefit\ each\ term|clog\ allowance\ benefits\ each\ term|clog\ allowance\ benefit\ per\ term|clog\ allowance\ benefits\ per\ term|join\ clog\ allowance\ benefit|join\ clog\ allowance\ benefits|try\ clog\ allowance\ benefit|try\ clog\ allowance\ benefits|book\ clog\ allowance\ benefit|book\ clog\ allowance\ benefits|reserve\ clog\ allowance\ benefit|reserve\ clog\ allowance\ benefits|schedule\ clog\ allowance\ benefit|schedule\ clog\ allowance\ benefits|attend\ clog\ allowance\ benefit|attend\ clog\ allowance\ benefits|clog\ allowance\ benefit\ \&\ prizes|clog\ allowance\ benefits\ \&\ prizes|clog\ allowance\ benefit\ \+\ prizes|clog\ allowance\ benefits\ \+\ prizes|clog\ allowance\ benefit\ \&\ gifts|clog\ allowance\ benefits\ \&\ gifts|clog\ allowance\ benefit\ \+\ gifts|clog\ allowance\ benefits\ \+\ gifts|clog\ allowance\ benefit\ \&\ treats|clog\ allowance\ benefits\ \&\ treats|clog\ allowance\ benefit\ \+\ treats|clog\ allowance\ benefits\ \+\ treats|〔clog\ allowance\ benefit〕|〔clog\ allowance\ benefits〕|『clog\ allowance\ benefit』|『clog\ allowance\ benefits』|clog\ allowance\ benefit_|clog\ allowance\ benefits_|clog\ allowance\ benefit>|clog\ allowance\ benefits>|our\ weekly\ clog\ allowance\ benefit|our\ weekly\ clog\ allowance\ benefits|our\ monthly\ clog\ allowance\ benefit|our\ monthly\ clog\ allowance\ benefits|clog\ allowance\ benefits\ of\ \$75|weekly\ clog\ allowance\ benefits\ package|clog\ allowance\ benefit\ for\ casual\ staff|clog\ allowance\ benefits\ for\ casual\ staff|clog\ allowance\ benefit\ for\ agency\ staff|clog\ allowance\ benefits\ for\ agency\ staff|clog\ allowance\ benefit\ for\ associates|clog\ allowance\ benefits\ for\ associates|clog\ allowance\ benefit\ for\ consultants|clog\ allowance\ benefits\ for\ consultants|clog\ allowance\ benefit\ for\ bar\ staff|clog\ allowance\ benefits\ for\ bar\ staff|clog\ allowance\ benefit\ for\ leadership|clog\ allowance\ benefits\ for\ leadership|clog\ allowance\ benefit\ for\ supervisors|clog\ allowance\ benefits\ for\ supervisors|clog\ allowance\ benefit\ of\ 200\ dollars|clog\ allowance\ benefits\ of\ 200\ dollars|clog\ allowance\ benefit\ for\ employees\ only|clog\ allowance\ benefits\ for\ employees\ only|clog\ allowance\ benefit\ up\ to\ \$50|clog\ allowance\ benefits\ up\ to\ \$50|clog\ allowance\ benefit\ \$50|clog\ allowance\ benefits\ \$50|clog\ allowance\ benefit\ \-\ free|clog\ allowance\ benefits\ \-\ free|clog\ allowance\ benefit\ starting\ now|clog\ allowance\ benefits\ starting\ now|unlimited\ clog\ allowance\ benefit|unlimited\ clog\ allowance\ benefits|unlimited\ clog\ allowance\ benefit\ program|full\ clog\ allowance\ benefit|full\ clog\ allowance\ benefits|full\ clog\ allowance\ benefit\ program|comprehensive\ clog\ allowance\ benefit|comprehensive\ clog\ allowance\ benefits|comprehensive\ clog\ allowance\ benefit\ program|onsite\ clog\ allowance\ benefit|onsite\ clog\ allowance\ benefits|onsite\ clog\ allowance\ benefit\ program|on\-site\ clog\ allowance\ benefit|on\-site\ clog\ allowance\ benefits|on\-site\ clog\ allowance\ benefit\ program|clog\ allowance\ benefit\ programme|clog\ allowance\ benefits\ programme|clog\ allowance\ benefit\ programmes|clog\ allowance\ benefit\ \(annual\)|clog\ allowance\ benefits\ \(annual\)|clog\ allowance\ benefit\ covered|clog\ allowance\ benefits\ covered|clog\ allowance\ benefit\ upon\ joining|clog\ allowance\ benefits\ upon\ joining|clog\ allowance\ benefit\ on\ joining|clog\ allowance\ benefit\ when\ you\ join|clog\ allowance\ benefit\ program:|clog\ allowance\ benefit\ program\?|clog\ allowance\ benefits\ program:|\*\*clog\ allowance\ benefit\ program\*\*|\*clog\ allowance\ benefit\ program\*|clog\ allowance\ benefit\ deals|clog\ allowance\ benefit\ offers|clog\ allowance\ benefits\ deals|clog\ allowance\ benefits\ offers|clog\ allowance\ benefit\ included\?|clog\ allowance\ benefits\ included\?|clog\ allowance\ benefit\ guaranteed|clog\ allowance\ benefits\ guaranteed|clog\ allowance\ benefit\ on\ us|clog\ allowance\ benefits\ on\ us|clog\ allowance\ benefit\ too|clog\ allowance\ benefits\ too|clog\ allowance\ benefit\ in\ pay|clog\ allowance\ benefits\ in\ pay|clog\ allowance\ benefit\ \(level\ 2\)|clog\ allowance\ benefits\ \(level\ 2\)|clog\ allowance\ benefit\ level\ 2|clog\ allowance\ benefits\ level\ 2|clog\ allowance\ benefit\ \(level\ 3\)|clog\ allowance\ benefit\ level\ 3|clog\ allowance\ benefit\ \(optional\)|clog\ allowance\ benefits\ \(optional\)|clog\ allowance\ benefit\ \(voluntary\)|clog\ allowance\ benefits\ \(voluntary\)|clog\ allowance\ benefit\ \(elective\)|clog\ allowance\ benefits\ \(elective\)|clog\ allowance\ benefit\ \(extra\)|clog\ allowance\ benefits\ \(extra\)|clog\ allowance\ benefit\ \(bonus\)|clog\ allowance\ benefits\ \(bonus\)|clog\ allowance\ benefit\ \(additional\)|clog\ allowance\ benefits\ \(additional\)|clog\ allowance\ benefit\ \(available\)|clog\ allowance\ benefits\ \(available\)|clog\ allowance\ benefit\ \(offered\)|clog\ allowance\ benefits\ \(offered\)|clog\ allowance\ benefit\ \(provided\)|clog\ allowance\ benefits\ \(provided\)|clog\ allowance\ benefit\ \(complimentary\)|clog\ allowance\ benefits\ \(complimentary\)|clog\ allowance\ benefit\ \(free\ of\ charge\)|clog\ allowance\ benefits\ \(free\ of\ charge\)|clog\ allowance\ benefit\ \(at\ no\ cost\)|clog\ allowance\ benefits\ \(at\ no\ cost\)|clog\ allowance\ benefit\ \(where\ applicable\)|clog\ allowance\ benefits\ \(where\ applicable\)|clog\ allowance\ benefit\ \(subject\ to\ availability\)|clog\ allowance\ benefits\ \(subject\ to\ availability\)|clog\ allowance\ benefit\ \(terms\ apply\)|clog\ allowance\ benefits\ \(terms\ apply\)|clog\ allowance\ benefit\ optional|clog\ allowance\ benefits\ optional|optional\ clog\ allowance\ benefit|optional\ clog\ allowance\ benefits|clog\ allowance\ optional\ benefit|clog\ allowance\ optional\ benefits|clog\ allowance\ benefit\ as\ an\ extra|clog\ allowance\ benefits\ as\ an\ extra|clog\ allowance\ benefit\ as\ a\ bonus|clog\ allowance\ benefits\ as\ a\ bonus|clog\ allowance\ benefit\ where\ applicable|clog\ allowance\ benefits\ where\ applicable|clog\ allowance\ benefit\ subject\ to\ availability|clog\ allowance\ benefits\ subject\ to\ availability|clog\ allowance\ benefit\ terms\ apply|clog\ allowance\ benefits\ terms\ apply|clog\ allowance\ benefit\ at\ no\ extra\ cost|clog\ allowance\ benefits\ at\ no\ extra\ cost|clog\ allowance\ benefit\ free\ of\ charge|clog\ allowance\ benefits\ free\ of\ charge|clog\ allowance\ benefit\ at\ no\ charge|clog\ allowance\ benefits\ at\ no\ charge|clog\ allowance\ benefit\ as\ part\ of\ compensation|clog\ allowance\ benefits\ as\ part\ of\ compensation|clog\ allowance\ benefit\ available\ now|clog\ allowance\ benefits\ available\ now|clog\ allowance\ benefit\ to\ employees|clog\ allowance\ benefits\ to\ employees|clog\ allowance\ benefit\ offering|clog\ allowance\ benefits\ offering|clog\ allowance\ benefit\ as\ well|clog\ allowance\ benefits\ as\ well|clog\ allowance\ benefit\ daily|clog\ allowance\ benefits\ daily|clog\ allowance\ benefit\ at\ work|clog\ allowance\ benefits\ at\ work|clog\ allowance\ benefit\ on\ site|clog\ allowance\ benefits\ on\ site|clog\ allowance\ benefit\ program\ at\ work|clog\ allowance\ benefit\ program\ on\ site|clog\ allowance\ benefit—included|clog\ allowance\ benefits—included|clog\ allowance\ benefit\ \&\ program|clog\ allowance\ benefits\ \&\ program|clog\ allowance\ benefit\ \(no\ cost\)|clog\ allowance\ benefits\ \(no\ cost\)|clog\ allowance\ benefit\ for\ the\ season|clog\ allowance\ benefits\ for\ the\ season|clog\ allowance\ benefit\ annual|clog\ allowance\ benefits\ annual|eligible\ for\ clog\ allowance\ benefit|eligible\ for\ clog\ allowance\ benefits|clog\ allowance\ benefit\ eligible|clog\ allowance\ benefits\ eligible|free\ clog\ allowance\ benefit\ \(optional\)|free\ clog\ allowance\ benefits\ \(optional\)|clog\ allowance\ benefit\ \(perk\)|clog\ allowance\ benefits\ \(perk\)|clog\ allowance\ benefit\ \(yearly\)|clog\ allowance\ benefits\ \(yearly\)|clog\ allowance\ benefit\ \(seasonal\)|clog\ allowance\ benefits\ \(seasonal\)|clog\ allowance\ benefit\ \(unlimited\)|clog\ allowance\ benefits\ \(unlimited\)|clog\ allowance\ benefit\ \(for\ all\)|clog\ allowance\ benefits\ \(for\ all\)|clog\ allowance\ benefit\ \(season\)|clog\ allowance\ benefits\ \(season\)|clog\ allowance\ benefit\ for\ cousin|clog\ allowance\ benefits\ for\ cousin|clog\ allowance\ benefit\ for\ son|clog\ allowance\ benefits\ for\ son|clog\ allowance\ benefit\ for\ daughter|clog\ allowance\ benefits\ for\ daughter|clog\ allowance\ benefit\ for\ brother|clog\ allowance\ benefits\ for\ brother|clog\ allowance\ benefit\ for\ sister|clog\ allowance\ benefits\ for\ sister|clog\ allowance\ benefit\ for\ husband|clog\ allowance\ benefits\ for\ husband|clog\ allowance\ benefit\ for\ wife|clog\ allowance\ benefits\ for\ wife|clog\ allowance\ benefit\ for\ niece|clog\ allowance\ benefits\ for\ niece|clog\ allowance\ benefit\ for\ nephew|clog\ allowance\ benefits\ for\ nephew|clog\ allowance\ benefit\ for\ uncle|clog\ allowance\ benefits\ for\ uncle|clog\ allowance\ benefit\ for\ aunt|clog\ allowance\ benefits\ for\ aunt|clog\ allowance\ benefit\ for\ grandchild|clog\ allowance\ benefits\ for\ grandchild|clog\ allowance\ benefit\ for\ sibling|clog\ allowance\ benefits\ for\ sibling|clog\ allowance\ benefit\ for\ parent|clog\ allowance\ benefits\ for\ parent|clog\ allowance\ benefit\ for\ mother|clog\ allowance\ benefits\ for\ mother|clog\ allowance\ benefit\ for\ father|clog\ allowance\ benefits\ for\ father|clog\ allowance\ benefit\ for\ child|clog\ allowance\ benefits\ for\ child|clog\ allowance\ benefit\ for\ spouse|clog\ allowance\ benefits\ for\ spouse|clog\ allowance\ benefit\ for\ partner|clog\ allowance\ benefits\ for\ partner|clog\ allowance\ benefit\ for\ dependent|clog\ allowance\ benefits\ for\ dependent|clog\ allowance\ benefit\ for\ retiree|clog\ allowance\ benefits\ for\ retiree|clog\ allowance\ benefit\ for\ veteran|clog\ allowance\ benefits\ for\ veteran|clog\ allowance\ benefit\ for\ senior|clog\ allowance\ benefits\ for\ senior|clog\ allowance\ benefit\ for\ grandparent|clog\ allowance\ benefits\ for\ grandparent|clog\ allowance\ benefit\ for\ toddler|clog\ allowance\ benefits\ for\ toddler|clog\ allowance\ benefit\ for\ infant|clog\ allowance\ benefits\ for\ infant|clog\ allowance\ benefit\ for\ baby|clog\ allowance\ benefits\ for\ baby|clog\ allowance\ benefit\ for\ teen|clog\ allowance\ benefits\ for\ teen|clog\ allowance\ benefit\ for\ teenager|clog\ allowance\ benefits\ for\ teenager|clog\ allowance\ benefit\ for\ adult|clog\ allowance\ benefits\ for\ adult|clog\ allowance\ benefit\ for\ woman|clog\ allowance\ benefits\ for\ woman|clog\ allowance\ benefit\ for\ man|clog\ allowance\ benefits\ for\ man|clog\ allowance\ benefit\ for\ girl|clog\ allowance\ benefits\ for\ girl|clog\ allowance\ benefit\ for\ boy|clog\ allowance\ benefits\ for\ boy|clog\ allowance\ benefit\ for\ your\ family|clog\ allowance\ benefits\ for\ your\ family|clog\ allowance\ benefit\ for\ family|clog\ allowance\ benefits\ for\ family|clog\ allowance\ benefit\ for\ your\ friends|clog\ allowance\ benefits\ for\ your\ friends|clog\ allowance\ benefit\ program\ included|clog\ allowance\ benefits\ program\ included|clog\ allowance\ benefit\ package\ included|clog\ allowance\ benefits\ package\ included|clog\ allowance\ benefit\ plan\ included|clog\ allowance\ benefits\ plan\ included|clog\ allowance\ benefit\ for\ coworkers|clog\ allowance\ benefits\ for\ coworkers|clog\ allowance\ benefit\ for\ co\-workers|clog\ allowance\ benefits\ for\ co\-workers|clog\ allowance\ benefit\ for\ coworker|clog\ allowance\ benefits\ for\ coworker|clog\ allowance\ benefit\ tomorrow|clog\ allowance\ benefits\ tomorrow|clog\ allowance\ benefit\ forever|clog\ allowance\ benefits\ forever|clog\ allowance\ benefit\ plus|clog\ allowance\ benefits\ plus|clog\ allowance\ benefit\ tonight|clog\ allowance\ benefits\ tonight|clog\ allowance\ benefit\ always|clog\ allowance\ benefits\ always|clog\ allowance\ benefit\ gym|clog\ allowance\ benefits\ gym|clog\ allowance\ benefit\ \(gym\)|clog\ allowance\ benefits\ \(gym\)|clog\ allowance\ benefit\ for\ friend|clog\ allowance\ benefits\ for\ friend|clog\ allowance\ benefit\ for\ friends|clog\ allowance\ benefits\ for\ friends|clog\ allowance\ benefit\ for\ grandma|clog\ allowance\ benefits\ for\ grandma|clog\ allowance\ benefit\ for\ grandpa|clog\ allowance\ benefits\ for\ grandpa|clog\ allowance\ benefit\ for\ roommate|clog\ allowance\ benefits\ for\ roommate|clog\ allowance\ benefit\ for\ boyfriend|clog\ allowance\ benefits\ for\ boyfriend|clog\ allowance\ benefit\ for\ girlfriend|clog\ allowance\ benefits\ for\ girlfriend|clog\ allowance\ benefit\ of\ \$650|clog\ allowance\ benefits\ of\ \$650|clog\ allowance\ benefit\ worth\ \$650|clog\ allowance\ benefits\ worth\ \$650|clog\ allowance\ benefit\ up\ to\ \$650|clog\ allowance\ benefits\ up\ to\ \$650|clog\ allowance\ benefit\ \$650|clog\ allowance\ benefits\ \$650|clog\ allowance\ benefit\ of\ \$750|clog\ allowance\ benefits\ of\ \$750|clog\ allowance\ benefit\ worth\ \$750|clog\ allowance\ benefits\ worth\ \$750|clog\ allowance\ benefit\ up\ to\ \$750|clog\ allowance\ benefits\ up\ to\ \$750|clog\ allowance\ benefit\ \$750|clog\ allowance\ benefits\ \$750|clog\ allowance\ benefit\ of\ \$850|clog\ allowance\ benefits\ of\ \$850|clog\ allowance\ benefit\ worth\ \$850|clog\ allowance\ benefits\ worth\ \$850|clog\ allowance\ benefit\ up\ to\ \$850|clog\ allowance\ benefits\ up\ to\ \$850|clog\ allowance\ benefit\ \$850|clog\ allowance\ benefits\ \$850|clog\ allowance\ benefit\ \(pool\)|clog\ allowance\ benefits\ \(pool\)|clog\ allowance\ benefit\ \(court\)|clog\ allowance\ benefits\ \(court\)|clog\ allowance\ benefit\ \(field\)|clog\ allowance\ benefits\ \(field\)|clog\ allowance\ benefit\ \(track\)|clog\ allowance\ benefits\ \(track\)|clog\ allowance\ benefit\ \(rink\)|clog\ allowance\ benefits\ \(rink\)|clog\ allowance\ benefit\ \(studio\)|clog\ allowance\ benefits\ \(studio\)|clog\ allowance\ benefit"|clog\ allowance\ benefits"|clog\ allowance\ benefit'|clog\ allowance\ benefits'|clog\ allowance\ benefit\]|clog\ allowance\ benefits\]|clog\ allowance\ benefit\}|clog\ allowance\ benefits\}|clog\ allowance\ benefit”|clog\ allowance\ benefits”|clog\ allowance\ benefit’|clog\ allowance\ benefits’|clog\ allowance\ benefit»|clog\ allowance\ benefits»|employer\ clog\ allowance\ benefit|employer\ clog\ allowance\ benefits|clog\ allowance\ benefit\ paid|clog\ allowance\ benefits\ paid|clog\ allowance\ benefit\ quarterly|clog\ allowance\ benefits\ quarterly|clog\ allowance\ benefit\ 2x\ a\ month|clog\ allowance\ benefits\ 2x\ a\ month|clog\ allowance\ benefit\ 2x\ per\ month|clog\ allowance\ benefits\ 2x\ per\ month|clog\ allowance\ benefit\ 2x\ monthly|clog\ allowance\ benefits\ 2x\ monthly|\-\ clog\ allowance\ benefit|\-\ clog\ allowance\ benefits|•\ clog\ allowance\ benefit|•\ clog\ allowance\ benefits|·\ clog\ allowance\ benefit|·\ clog\ allowance\ benefits|clog\ allowance\ benefit\ —|clog\ allowance\ benefits\ —|clog\ allowance\ benefit\ •|clog\ allowance\ benefits\ •|clog\ allowance\ benefit\ \(sauna\)|clog\ allowance\ benefits\ \(sauna\)|clog\ allowance\ benefit\ \(spa\)|clog\ allowance\ benefits\ \(spa\)|clog\ allowance\ benefit\ sauna|clog\ allowance\ benefits\ sauna|clog\ allowance\ benefit\ spa|clog\ allowance\ benefits\ spa|clog\ allowance\ benefit\ for\ pets|clog\ allowance\ benefits\ for\ pets|clog\ allowance\ benefit\ for\ pet|clog\ allowance\ benefits\ for\ pet|clog\ allowance\ benefit\ plus\ perks|clog\ allowance\ benefits\ plus\ perks|clog\ allowance\ benefit\ plus\ benefits|clog\ allowance\ benefits\ plus\ benefits|clog\ allowance\ benefit\ plus\ extras|clog\ allowance\ benefits\ plus\ extras|clog\ allowance\ benefit\ plus\ rewards|clog\ allowance\ benefits\ plus\ rewards|clog\ allowance\ benefit\ plus\ bonuses|clog\ allowance\ benefits\ plus\ bonuses|clog\ allowance\ benefit\ of\ \$450|clog\ allowance\ benefits\ of\ \$450|clog\ allowance\ benefit\ worth\ \$450|clog\ allowance\ benefits\ worth\ \$450|clog\ allowance\ benefit\ up\ to\ \$450|clog\ allowance\ benefits\ up\ to\ \$450|clog\ allowance\ benefit\ \$450|clog\ allowance\ benefits\ \$450|clog\ allowance\ benefit\ of\ \$550|clog\ allowance\ benefits\ of\ \$550|clog\ allowance\ benefit\ worth\ \$550|clog\ allowance\ benefits\ worth\ \$550|clog\ allowance\ benefit\ up\ to\ \$550|clog\ allowance\ benefits\ up\ to\ \$550|clog\ allowance\ benefit\ \$550|clog\ allowance\ benefits\ \$550|clog\ allowance\ benefit\ of\ \$350|clog\ allowance\ benefits\ of\ \$350|clog\ allowance\ benefit\ worth\ \$350|clog\ allowance\ benefits\ worth\ \$350|clog\ allowance\ benefit\ up\ to\ \$350|clog\ allowance\ benefits\ up\ to\ \$350|clog\ allowance\ benefit\ \$350|clog\ allowance\ benefits\ \$350|\$350\ clog\ allowance\ benefit|\$350\ clog\ allowance\ benefits|up\ to\ \$350\ clog\ allowance\ benefit|up\ to\ \$350\ clog\ allowance\ benefits|clog\ allowance\ benefit\ of\ \$1050|clog\ allowance\ benefits\ of\ \$1050|clog\ allowance\ benefit\ worth\ \$1050|clog\ allowance\ benefits\ worth\ \$1050|clog\ allowance\ benefit\ up\ to\ \$1050|clog\ allowance\ benefits\ up\ to\ \$1050|clog\ allowance\ benefit\ \$1050|clog\ allowance\ benefits\ \$1050|\$1050\ clog\ allowance\ benefit|\$1050\ clog\ allowance\ benefits|up\ to\ \$1050\ clog\ allowance\ benefit|up\ to\ \$1050\ clog\ allowance\ benefits|clog\ allowance\ benefit\ for\ dogs|clog\ allowance\ benefits\ for\ dogs|clog\ allowance\ benefit\ for\ cats|clog\ allowance\ benefits\ for\ cats|clog\ allowance\ benefit\ for\ pet\ owners|clog\ allowance\ benefits\ for\ pet\ owners|clog\ allowance\ benefit\ \(dogs\)|clog\ allowance\ benefits\ \(dogs\)|clog\ allowance\ benefit\ \(cats\)|clog\ allowance\ benefits\ \(cats\)|clog\ allowance\ benefit\ 3x\ a\ month|clog\ allowance\ benefits\ 3x\ a\ month|clog\ allowance\ benefit\ 3x\ per\ month|clog\ allowance\ benefits\ 3x\ per\ month|clog\ allowance\ benefit\ 3x\ monthly|clog\ allowance\ benefits\ 3x\ monthly|clog\ allowance\ benefit\ twice\ per\ month|clog\ allowance\ benefits\ twice\ per\ month|clog\ allowance\ benefit\ once\ per\ month|clog\ allowance\ benefits\ once\ per\ month|clog\ allowance\ benefit\ for\ teams|clog\ allowance\ benefits\ for\ teams|clog\ allowance\ benefit\ for\ the\ teams|clog\ allowance\ benefits\ for\ the\ teams|clog\ allowance\ benefit\ payment|clog\ allowance\ benefits\ payment|clog\ allowance\ benefit\ payments|clog\ allowance\ benefits\ payments|clog\ allowance\ benefit\ contribution|clog\ allowance\ benefits\ contribution|clog\ allowance\ benefit\ contributions|clog\ allowance\ benefits\ contributions|clog\ allowance\ benefit\ program\ \$400|clog\ allowance\ benefits\ program\ \$400|clog\ allowance\ benefit\ package\ \$400|clog\ allowance\ benefits\ package\ \$400|clog\ allowance\ benefit\ plan\ \$400|clog\ allowance\ benefits\ plan\ \$400|clog\ allowance\ benefit\ program\ worth\ \$400|clog\ allowance\ benefits\ program\ worth\ \$400|clog\ allowance\ benefit\ package\ worth\ \$400|clog\ allowance\ benefits\ package\ worth\ \$400|free\ clog\ allowance\ benefit\ \$400|free\ clog\ allowance\ benefits\ \$400|clog\ allowance\ benefit\ for\ staff\?|clog\ allowance\ benefits\ for\ staff\?|clog\ allowance\ benefit\ for\ employees\?|clog\ allowance\ benefits\ for\ employees\?|clog\ allowance\ benefit\ for\ staff:|clog\ allowance\ benefits\ for\ staff:|clog\ allowance\ benefit\ for\ employees:|clog\ allowance\ benefits\ for\ employees:|clog\ allowance\ benefit\ for\ team\?|clog\ allowance\ benefits\ for\ team\?|clog\ allowance\ benefit\ for\ teams\?|clog\ allowance\ benefits\ for\ teams\?|clog\ allowance\ benefits\ for\ directors|clog\ allowance\ benefits\ on\ joining|the\ clog\ allowance\ benefits\ for\ employees|clog\ allowance\ benefits\ package\ provided|clog\ allowance\ benefits\ for\ gig\ workers|clog\ allowance\ benefits\ worth\ \$200|clog\ allowance\ benefits\ program\ on\ site|clog\ allowance\ benefit\ \$250|clog\ allowance\ benefit\ for\ ferrets|clog\ allowance\ benefits\ for\ ferrets|clog\ allowance\ benefit\ administration|clog\ allowance\ benefits\ administration|clog\ allowance\ benefit\ provided\ monthly|clog\ allowance\ benefits\ provided\ monthly|clog\ allowance\ benefits\ for\ nurses|clog\ allowance\ benefits\ for\ drivers|clog\ allowance\ benefit\ for\ all\ nurses|clog\ allowance\ benefits\ for\ all\ nurses|clog\ allowance\ benefit\ of\ \$12345|clog\ allowance\ benefits\ of\ \$12345|clog\ allowance\ benefit\ worth\ \$12345|clog\ allowance\ benefits\ worth\ \$12345|clog\ allowance\ benefit\ up\ to\ \$12345|clog\ allowance\ benefits\ up\ to\ \$12345|clog\ allowance\ benefit\ \$12345|clog\ allowance\ benefits\ \$12345|\$12345\ clog\ allowance\ benefit|\$12345\ clog\ allowance\ benefits|up\ to\ \$12345\ clog\ allowance\ benefit|up\ to\ \$12345\ clog\ allowance\ benefits|a\ clog\-allowance\-benefits|a\ clog\-allowance\-benefit\ program|a\ clog\-allowance\-benefits\ program|a\ clog\-allowance\-benefit\ plan|a\ clog\-allowance\-benefits\ plan|a\ clog\-allowance\-benefit\ package|a\ clog\-allowance\-benefits\ package|the\ clog\-allowance\-benefit\ program|the\ clog\-allowance\-benefits\ program|the\ clog\-allowance\-benefit\ plan|the\ clog\-allowance\-benefits\ plan|the\ clog\-allowance\-benefit\ package|the\ clog\-allowance\-benefits\ package|complimentary\ clog\ allowance\ benefit\ for\ volunteers|complimentary\ clog\ allowance\ benefits\ for\ volunteers|complimentary\ clog\ allowance\ benefit\ for\ dependents|complimentary\ clog\ allowance\ benefits\ for\ dependents|complimentary\ clog\ allowance\ benefit\ for\ staff|complimentary\ clog\ allowance\ benefits\ for\ staff|complimentary\ clog\ allowance\ benefit\ for\ employees|complimentary\ clog\ allowance\ benefits\ for\ employees|complimentary\ clog\-allowance\-benefit|complimentary\ clog\-allowance\-benefits|yearly\ clog\ allowance\ benefit\ for\ volunteers|yearly\ clog\ allowance\ benefits\ for\ volunteers|yearly\ clog\ allowance\ benefit\ for\ dependents|yearly\ clog\ allowance\ benefits\ for\ dependents|yearly\ clog\ allowance\ benefit\ for\ staff|yearly\ clog\ allowance\ benefits\ for\ staff|yearly\ clog\ allowance\ benefit\ for\ employees|yearly\ clog\ allowance\ benefits\ for\ employees|yearly\ clog\-allowance\-benefit|yearly\ clog\-allowance\-benefits|clog\ allowance\ benefit\ for\ all\ volunteers|clog\ allowance\ benefits\ for\ all\ volunteers|clog\ allowance\ benefit\ for\ all\ dependents|clog\ allowance\ benefits\ for\ all\ dependents|clog\ allowance\ benefit\ program\ for\ volunteers|clog\ allowance\ benefits\ program\ for\ volunteers|clog\ allowance\ benefit\ program\ for\ dependents|clog\ allowance\ benefits\ program\ for\ dependents|clog\ allowance\ benefit\ plan\ for\ volunteers|clog\ allowance\ benefits\ plan\ for\ volunteers|clog\ allowance\ benefit\ plan\ for\ dependents|clog\ allowance\ benefits\ plan\ for\ dependents|the\ clog\ allowance\-benefit|free\ clog\-allowance\-benefit|free\ clog\-allowance\-benefits|monthly\ clog\-allowance\-benefit|monthly\ clog\-allowance\-benefits|our\ clog\-allowance\-benefit|our\ clog\-allowance\-benefits|your\ clog\-allowance\-benefit|your\ clog\-allowance\-benefits|with\ clog\-allowance\-benefit|with\ clog\-allowance\-benefits|includes\ clog\-allowance\-benefit|includes\ clog\-allowance\-benefits|includes\ a\ clog\-allowance\-benefit|includes\ a\ clog\-allowance\-benefits|includes\ the\ clog\-allowance\-benefit|includes\ the\ clog\-allowance\-benefits|with\ a\ clog\-allowance\-benefit|with\ a\ clog\-allowance\-benefits|with\ the\ clog\-allowance\-benefit|with\ the\ clog\-allowance\-benefits|free\ clog\ allowance\-benefit|free\ clog\ allowance\-benefits|monthly\ clog\ allowance\-benefit|monthly\ clog\ allowance\-benefits|our\ clog\ allowance\-benefit|our\ clog\ allowance\-benefits|clog\-allowance\-benefit\ program|clog\-allowance\-benefits\ program|free\ clog\-allowance\-benefit\ program|monthly\ clog\-allowance\-benefit\ program|clog\-allowance\-benefit\ plan|clog\-allowance\-benefits\ plan|free\ clog\-allowance\-benefit\ plan|monthly\ clog\-allowance\-benefit\ plan|clog\-allowance\-benefit\ package|clog\-allowance\-benefits\ package|free\ clog\-allowance\-benefit\ package|monthly\ clog\-allowance\-benefit\ package|\(clog\-allowance\-benefit\)|\(clog\-allowance\-benefits\)|\(clog\ allowance\ benefits\)|\(clog\-allowance\ benefit\)|\(clog\-allowance\ benefits\)|clog\-allowance\-benefit\.\.\.|clog\-allowance\-benefits\.\.\.|excellent\ clog\ allowance\ benefit|excellent\ clog\ allowance\ benefits|excellent\ clog\-allowance\-benefit|excellent\ clog\-allowance\-benefits|generous\ clog\-allowance\-benefit|generous\ clog\-allowance\-benefits|a\ generous\ clog\ allowance\ benefit|a\ generous\ clog\ allowance\ benefits|a\ generous\ clog\-allowance\-benefit|a\ generous\ clog\-allowance\-benefits|the\ generous\ clog\ allowance\ benefit|the\ generous\ clog\ allowance\ benefits|the\ generous\ clog\-allowance\-benefit|the\ generous\ clog\-allowance\-benefits|great\ clog\-allowance\-benefit|great\ clog\-allowance\-benefits|fantastic\ clog\ allowance\ benefit|fantastic\ clog\ allowance\ benefits|fantastic\ clog\-allowance\-benefit|fantastic\ clog\-allowance\-benefits|amazing\ clog\-allowance\-benefit|amazing\ clog\-allowance\-benefits|superb\ clog\ allowance\ benefit|superb\ clog\ allowance\ benefits|superb\ clog\-allowance\-benefit|superb\ clog\-allowance\-benefits|outstanding\ clog\-allowance\-benefit|outstanding\ clog\-allowance\-benefits|incredible\ clog\ allowance\ benefit|incredible\ clog\ allowance\ benefits|incredible\ clog\-allowance\-benefit|incredible\ clog\-allowance\-benefits|clog\ allowance\ benefit\ provided\ to\ staff|clog\ allowance\ benefits\ provided\ to\ staff|clog\ allowance\ benefit\ provided\ to\ employees|clog\ allowance\ benefits\ provided\ to\ employees|clog\ allowance\ benefit\ provided\ to\ all\ staff|clog\ allowance\ benefits\ provided\ to\ all\ staff|clog\ allowance\ benefit\ provided\ to\ all\ employees|clog\ allowance\ benefits\ provided\ to\ all\ employees|clog\ allowance\ benefit\ on\ offer|clog\ allowance\ benefits\ on\ offer|clog\ allowance\ benefit\ after\ 30\ days|clog\ allowance\ benefits\ after\ 30\ days|clog\ allowance\ benefit\ after\ 60\ days|clog\ allowance\ benefits\ after\ 60\ days|clog\ allowance\ benefit\ after\ 90\ days|clog\ allowance\ benefits\ after\ 90\ days|clog\ allowance\ benefit\ after\ 3\ months|clog\ allowance\ benefits\ after\ 3\ months|clog\ allowance\ benefit\ after\ six\ months|clog\ allowance\ benefits\ after\ six\ months|clog\ allowance\ benefits\ worth\ \$500|clog\ allowance\ benefits\ worth\ \$100|clog\ allowance\ benefit\ valued\ at\ \$500|clog\ allowance\ benefits\ valued\ at\ \$500|clog\ allowance\ benefit\ worth\ 500|clog\ allowance\ benefits\ worth\ 500|clog\ allowance\ benefit\ worth\ 500\ dollars|clog\ allowance\ benefits\ worth\ 500\ dollars|a\ clog\ allowance\ benefit\ on\ offer|the\ clog\ allowance\ benefit\ on\ offer|clog﻿allowance﻿benefit|clog﻿allowance﻿benefits|clog\ allowance﻿benefit|clog\ allowance﻿benefits|clog﻿allowance\ benefit|plus\ a\ clog\ allowance\ benefit|plus\ a\ clog\ allowance\ benefits|plus\ a\ clog\-allowance\-benefit|plus\ a\ clog\-allowance\-benefits|also\ a\ clog\ allowance\ benefit|also\ a\ clog\ allowance\ benefits|also\ a\ clog\-allowance\-benefit|also\ a\ clog\-allowance\-benefits|plus\ the\ clog\ allowance\ benefit|plus\ the\ clog\ allowance\ benefits|plus\ the\ clog\-allowance\-benefit|plus\ the\ clog\-allowance\-benefits|also\ the\ clog\ allowance\ benefit|also\ the\ clog\ allowance\ benefits|also\ the\ clog\-allowance\-benefit|also\ the\ clog\-allowance\-benefits|plus\ clog\-allowance\-benefit|plus\ clog\-allowance\-benefits|also\ clog\-allowance\-benefit|also\ clog\-allowance\-benefits|clog\ allowance\ benefit\ worth\ up\ to\ \$500|clog\ allowance\ benefits\ worth\ up\ to\ \$500|clog\ allowance\ benefit\ worth\ up\ to\ \$100|clog\ allowance\ benefits\ worth\ up\ to\ \$100|clog\ allowance\ benefit\ worth\ up\ to\ \$250|clog\ allowance\ benefits\ worth\ up\ to\ \$250|clog\ allowance\ benefit\ worth\ up\ to\ \$1000|clog\ allowance\ benefits\ worth\ up\ to\ \$1000|clog\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|clog\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|clog\ allowance\ benefit\ on\ offer\ now|clog\ allowance\ benefits\ on\ offer\ now|clog\ allowance\ benefit\ after\ three\ months|clog\ allowance\ benefits\ after\ three\ months|clog\ allowance\ benefit\ after\ 6\ months|clog\ allowance\ benefits\ after\ 6\ months|clog\ allowance\ benefit\ after\ one\ year|clog\ allowance\ benefits\ after\ one\ year|clog\ allowance\ benefit\ after\ 1\ year|clog\ allowance\ benefits\ after\ 1\ year|clog\ allowance\ benefit\ after\ 12\ months|clog\ allowance\ benefits\ after\ 12\ months|clog\ allowance\ benefit\ from\ day\ 1|clog\ allowance\ benefits\ from\ day\ 1|clog\ allowance\ benefit\ starting\ day\ one|clog\ allowance\ benefits\ starting\ day\ one|clog\ allowance\ benefit\ after\ 90\ days\ of\ employment|clog\ allowance\ benefits\ after\ 90\ days\ of\ employment|clog\ allowance\ benefit\ provided\ to\ all\ team\ members|clog\ allowance\ benefits\ provided\ to\ all\ team\ members|clog\ allowance\ benefits\ for\ all\ team\ members|a\ clog\ allowance\ benefit\ worth\ \$500|the\ clog\ allowance\ benefit\ worth\ \$500|a\ clog\ allowance\ benefits\ on\ offer|the\ clog\ allowance\ benefits\ on\ offer|a\ clog\ allowance\ benefit\ on\ offer\ now|the\ clog\ allowance\ benefit\ on\ offer\ now|plus\ a\ clog\ allowance\ benefit\ program|also\ a\ clog\ allowance\ benefit\ program|clog\ allowance\ benefit\ program\ on\ offer|clog\ allowance\ benefits\ program\ on\ offer|clog\ allowance\ benefit\ perk\ on\ offer|clog\ allowance\ benefits\ perk\ on\ offer|clog\ allowance\ benefit\ etc|clog\ allowance\ benefits\ etc|clog\ allowance\ benefit\ etc\.|clog\ allowance\ benefits\ etc\.|clog\ allowance\ benefit\ provided!|clog\ allowance\ benefits\ provided!|clog\ allowance\ benefit\ as\ standard|clog\ allowance\ benefits\ as\ standard|clog\ allowance\ benefit\ included\ now|clog\ allowance\ benefits\ included\ now|clog\ allowance\ benefit\ included\ daily|clog\ allowance\ benefits\ included\ daily|clog\ allowance\ benefit\ included\ weekly|clog\ allowance\ benefits\ included\ weekly|clog\ allowance\ benefit\ included\ monthly|clog\ allowance\ benefits\ included\ monthly|clog\ allowance\ benefit\ included\ today|clog\ allowance\ benefits\ included\ today|clog\ allowance\ benefit\ provided\ now|clog\ allowance\ benefits\ provided\ now|clog\ allowance\ benefit\ provided\ daily|clog\ allowance\ benefits\ provided\ daily|clog\ allowance\ benefit\ provided\ today|clog\ allowance\ benefits\ provided\ today|a\ clog\ allowance\ benefit!|a\ clog\ allowance\ benefits!|the\ clog\ allowance\ benefit!|a\ clog\ allowance\ benefit\ included\ now|the\ clog\ allowance\ benefit\ included\ now|a\ clog\ allowance\ benefit\ etc|the\ clog\ allowance\ benefit\ etc|clog\-allowance\-benefit\ etc|clog\-allowance\-benefits\ etc|clog\-allowance\-benefit\ included\ now|clog\-allowance\-benefits\ included\ now|clog\ allowance\ benefit\ upon\ hire|clog\ allowance\ benefits\ upon\ hire|clog\ allowance\ benefit\ on\ hire|clog\ allowance\ benefits\ on\ hire|clog\ allowance\ benefit\ at\ hire|clog\ allowance\ benefits\ at\ hire|clog\ allowance\ benefit\ upon\ hiring|clog\ allowance\ benefits\ upon\ hiring|clog\ allowance\ benefit\ when\ hired|clog\ allowance\ benefits\ when\ hired|clog\ allowance\ benefit\ after\ hiring|clog\ allowance\ benefits\ after\ hiring|clog\ allowance\ benefit\ upon\ starting|clog\ allowance\ benefits\ upon\ starting|clog\ allowance\ benefit\ on\ starting|clog\ allowance\ benefits\ on\ starting|clog\ allowance\ benefit\ upon\ joining\ us|clog\ allowance\ benefits\ upon\ joining\ us|clog\ allowance\ benefit\ upon\ employment|clog\ allowance\ benefits\ upon\ employment|clog\ allowance\ benefit\ on\ employment|clog\ allowance\ benefits\ on\ employment|clog\ allowance\ benefit\ from\ hire|clog\ allowance\ benefits\ from\ hire|clog\ allowance\ benefit\ upon\ onboarding|clog\ allowance\ benefits\ upon\ onboarding|clog\ allowance\ benefit\ after\ onboarding|clog\ allowance\ benefits\ after\ onboarding|clog\ allowance\ benefit\ upon\ acceptance|clog\ allowance\ benefits\ upon\ acceptance|clog\ allowance\ benefit\ on\ acceptance|clog\ allowance\ benefits\ on\ acceptance|a\ clog\ allowance\ benefit\ upon\ hire|the\ clog\ allowance\ benefit\ upon\ hire|clog\-allowance\-benefit\ upon\ hire|clog\-allowance\-benefits\ upon\ hire|clog\ allowance\ benefit\ effective\ immediately|clog\ allowance\ benefits\ effective\ immediately|clog\ allowance\ benefit\ effective\ on\ hire|clog\ allowance\ benefits\ effective\ on\ hire|clog\ allowance\ benefit\ effective\ upon\ hire|clog\ allowance\ benefits\ effective\ upon\ hire|clog\ allowance\ benefit\ starting\ immediately|clog\ allowance\ benefits\ starting\ immediately|clog\ allowance\ benefit\ available\ immediately|clog\ allowance\ benefits\ available\ immediately|clog\ allowance\ benefit\ from\ the\ start|clog\ allowance\ benefits\ from\ the\ start|clog\ allowance\ benefit\ right\ away|clog\ allowance\ benefits\ right\ away|clog\ allowance\ benefit\ on\ day\ one|clog\ allowance\ benefits\ on\ day\ one|clog\ allowance\ benefit\ from\ your\ first\ day|clog\ allowance\ benefits\ from\ your\ first\ day|clog\ allowance\ benefit\ on\ your\ first\ day|clog\ allowance\ benefits\ on\ your\ first\ day|clog\ allowance\ benefit\ from\ your\ start\ date|clog\ allowance\ benefits\ from\ your\ start\ date|clog\ allowance\ benefit\ on\ your\ start\ date|clog\ allowance\ benefits\ on\ your\ start\ date|clog\ allowance\ benefit\ upon\ your\ start\ date|clog\ allowance\ benefits\ upon\ your\ start\ date|clog\ allowance\ benefit\ effective\ day\ one|clog\ allowance\ benefits\ effective\ day\ one|clog\ allowance\ benefit\ starting\ day\ 1|clog\ allowance\ benefits\ starting\ day\ 1|clog\ allowance\ benefit\ from\ the\ first\ day|clog\ allowance\ benefits\ from\ the\ first\ day|a\ clog\ allowance\ benefit\ effective\ immediately|the\ clog\ allowance\ benefit\ effective\ immediately|clog\-allowance\-benefit\ effective\ immediately|clog\-allowance\-benefits\ effective\ immediately|clog\ allowance\ benefit\ on\ request|clog\ allowance\ benefits\ on\ request|clog\ allowance\ benefit\ upon\ request|clog\ allowance\ benefits\ upon\ request|clog\ allowance\ benefit\ by\ request|clog\ allowance\ benefits\ by\ request|clog\ allowance\ benefit\ available\ on\ request|clog\ allowance\ benefits\ available\ on\ request|clog\ allowance\ benefit\ available\ upon\ request|clog\ allowance\ benefits\ available\ upon\ request|clog\ allowance\ benefit\ on\ demand|clog\ allowance\ benefits\ on\ demand|clog\ allowance\ benefit\ upon\ demand|clog\ allowance\ benefits\ upon\ demand|clog\ allowance\ benefit\ by\ demand|clog\ allowance\ benefits\ by\ demand|clog\ allowance\ benefit\ available\ on\ demand|clog\ allowance\ benefits\ available\ on\ demand|clog\ allowance\ benefit\ when\ requested|clog\ allowance\ benefits\ when\ requested|clog\ allowance\ benefit\ if\ requested|clog\ allowance\ benefits\ if\ requested|clog\ allowance\ benefit\ as\ requested|clog\ allowance\ benefits\ as\ requested|clog\ allowance\ benefit\ on\ application|clog\ allowance\ benefits\ on\ application|clog\ allowance\ benefit\ upon\ application|clog\ allowance\ benefits\ upon\ application|clog\ allowance\ benefit\ by\ application|clog\ allowance\ benefits\ by\ application|clog\ allowance\ benefit\ when\ you\ apply|clog\ allowance\ benefits\ when\ you\ apply|a\ clog\ allowance\ benefit\ on\ request|the\ clog\ allowance\ benefit\ on\ request|clog\-allowance\-benefit\ on\ request|clog\-allowance\-benefits\ on\ request|clog\ allowance\ benefit\ tax\-free|clog\ allowance\ benefits\ tax\-free|clog\ allowance\ benefit\ tax\ free|clog\ allowance\ benefits\ tax\ free|clog\ allowance\ benefit\ pre\-tax|clog\ allowance\ benefits\ pre\-tax|clog\ allowance\ benefit\ post\-tax|clog\ allowance\ benefits\ post\-tax|clog\ allowance\ benefit\ after\ tax|clog\ allowance\ benefits\ after\ tax|clog\ allowance\ benefit\ before\ tax|clog\ allowance\ benefits\ before\ tax|clog\ allowance\ benefit\ tax\ exempt|clog\ allowance\ benefits\ tax\ exempt|clog\ allowance\ benefit\ tax\-exempt|clog\ allowance\ benefits\ tax\-exempt|clog\ allowance\ benefit\ grossed\ up|clog\ allowance\ benefits\ grossed\ up|clog\ allowance\ benefit\ net\ of\ tax|clog\ allowance\ benefits\ net\ of\ tax|clog\ allowance\ benefit\ tax\ advantaged|clog\ allowance\ benefits\ tax\ advantaged|clog\ allowance\ benefit\ tax\-advantaged|clog\ allowance\ benefits\ tax\-advantaged|clog\ allowance\ benefit\ with\ tax\ relief|clog\ allowance\ benefits\ with\ tax\ relief|clog\ allowance\ benefit\ including\ tax\ relief|clog\ allowance\ benefits\ including\ tax\ relief|clog\ allowance\ benefit\ tax\ deductible|clog\ allowance\ benefits\ tax\ deductible|clog\ allowance\ benefit\ tax\-deductible|clog\ allowance\ benefits\ tax\-deductible|a\ clog\ allowance\ benefit\ tax\-free|the\ clog\ allowance\ benefit\ tax\-free|clog\-allowance\-benefit\ tax\-free|clog\-allowance\-benefits\ tax\-free|clog\ allowance\ benefit\ paid\ in\ cash|clog\ allowance\ benefits\ paid\ in\ cash|clog\ allowance\ benefit\ paid\ by\ card|clog\ allowance\ benefits\ paid\ by\ card|clog\ allowance\ benefit\ paid\ via\ payroll|clog\ allowance\ benefits\ paid\ via\ payroll|clog\ allowance\ benefit\ in\ cash|clog\ allowance\ benefits\ in\ cash|clog\ allowance\ benefit\ by\ cheque|clog\ allowance\ benefits\ by\ cheque|clog\ allowance\ benefit\ by\ check|clog\ allowance\ benefits\ by\ check|clog\ allowance\ benefit\ via\ bank\ transfer|clog\ allowance\ benefits\ via\ bank\ transfer|clog\ allowance\ benefit\ by\ bank\ transfer|clog\ allowance\ benefits\ by\ bank\ transfer|clog\ allowance\ benefit\ direct\ deposit|clog\ allowance\ benefits\ direct\ deposit|clog\ allowance\ benefit\ in\ advance|clog\ allowance\ benefits\ in\ advance|clog\ allowance\ benefit\ in\ arrears|clog\ allowance\ benefits\ in\ arrears|clog\ allowance\ benefit\ upfront|clog\ allowance\ benefits\ upfront|clog\ allowance\ benefit\ on\ payday|clog\ allowance\ benefits\ on\ payday|clog\ allowance\ benefit\ paid\ monthly|clog\ allowance\ benefits\ paid\ monthly|clog\ allowance\ benefit\ paid\ weekly|clog\ allowance\ benefits\ paid\ weekly|clog\ allowance\ benefit\ paid\ annually|clog\ allowance\ benefits\ paid\ annually|a\ clog\ allowance\ benefit\ paid\ in\ cash|the\ clog\ allowance\ benefit\ paid\ in\ cash|clog\-allowance\-benefit\ paid\ in\ cash|clog\-allowance\-benefits\ paid\ in\ cash|clog\ allowance\ benefit\ subject\ to\ approval|clog\ allowance\ benefits\ subject\ to\ approval|clog\ allowance\ benefit\ upon\ approval|clog\ allowance\ benefits\ upon\ approval|clog\ allowance\ benefit\ after\ approval|clog\ allowance\ benefits\ after\ approval|clog\ allowance\ benefit\ with\ manager\ approval|clog\ allowance\ benefits\ with\ manager\ approval|clog\ allowance\ benefit\ subject\ to\ eligibility|clog\ allowance\ benefits\ subject\ to\ eligibility|clog\ allowance\ benefit\ if\ eligible|clog\ allowance\ benefits\ if\ eligible|clog\ allowance\ benefit\ when\ eligible|clog\ allowance\ benefits\ when\ eligible|clog\ allowance\ benefit\ for\ eligible\ employees|clog\ allowance\ benefits\ for\ eligible\ employees|clog\ allowance\ benefit\ for\ eligible\ staff|clog\ allowance\ benefits\ for\ eligible\ staff|clog\ allowance\ benefit\ while\ supplies\ last|clog\ allowance\ benefits\ while\ supplies\ last|clog\ allowance\ benefit\ limited\ availability|clog\ allowance\ benefits\ limited\ availability|clog\ allowance\ benefit\ first\ come\ first\ served|clog\ allowance\ benefits\ first\ come\ first\ served|clog\ allowance\ benefit\ subject\ to\ change|clog\ allowance\ benefits\ subject\ to\ change|clog\ allowance\ benefit\ may\ change|clog\ allowance\ benefits\ may\ change|clog\ allowance\ benefit\ at\ company\ discretion|clog\ allowance\ benefits\ at\ company\ discretion|clog\ allowance\ benefit\ with\ approval|clog\ allowance\ benefits\ with\ approval|a\ clog\ allowance\ benefit\ subject\ to\ approval|the\ clog\ allowance\ benefit\ subject\ to\ approval|clog\-allowance\-benefit\ subject\ to\ approval|clog\-allowance\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
