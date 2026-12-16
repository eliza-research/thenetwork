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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ program|ecossaise\ pass\ provided\ benefit|ecossaise\ pass\ allowance\ benefit|ecossaise\ pass\ stipend\ benefit|ecossaise\ pass\ coverage\ benefit|ecossaise\ pass\ perk\ benefit\ program|ecossaise\ pass\ access\ benefit\ program|ecossaise\ pass\ benefit\ provided|employee\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ program\ provided|ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ included|ecossaise\ pass\ benefit\ package|includes\ ecossaise\ pass\ benefit|free\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\-program|ecossaise\-pass\ benefit\-program|ecossaise\ pass\ benefit\ plan|ecossaise\ pass\ benefit\ offered|ecossaise\ pass\ benefits\ program|ecossaise\ pass\-benefit|ecossaise\-pass\ benefit|ecossaise\-pass\-benefit|ecossaise\ pass\-benefit\ program|ecossaise\ pass\ benefits\ package|employee\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefits\ included|ecossaise\-pass\ benefits|ecossaise\ pass\ benefits\ plan|ecossaise\ pass\ benefits\ offered|includes\ ecossaise\ pass\ benefits|free\ ecossaise\ pass\ benefits|a\ ecossaise\ pass\ benefit|the\ ecossaise\ pass\ benefit|\(ecossaise\ pass\ benefit\)|ecossaise\ pass\ benefit\?|ecossaise\ pass\ benefit:|ecossaise\ pass\ benefits\ program\ provided|ecossaise–pass\ benefit|a\ ecossaise\ pass\ benefits|the\ ecossaise\ pass\ benefits|free\ ecossaise\ pass\ benefits\ program|includes\ ecossaise\ pass\ benefit\ program|free\ ecossaise\ pass\ benefit\ program|ecossaise\ pass\ benefit\ available|ecossaise\ pass\ benefits\ available|employee\ ecossaise\ pass\ benefits\ program|our\ ecossaise\ pass\ benefit|with\ ecossaise\ pass\ benefit|ecossaise\ pass–benefit|ecossaise\ pass\ benefit\ for\ employees|ecossaise\ pass\ benefits\ for\ employees|ecossaise\ pass\ benefit\ for\ all\ employees|ecossaise\ pass\ benefit\ for\ staff|ecossaise\ pass\ benefits\ for\ staff|ecossaise\ pass\ benefit\ for\ all\ staff|ecossaise\ pass\ benefits\ for\ all\ staff|ecossaise—pass\ benefit|ecossaise\ pass—benefit|ecossaise—pass\ benefits|ecossaise\ pass—benefits|ecossaise–pass\ benefits|ecossaise\ pass–benefits|ecossaise\ pass\-benefits|ecossaise\-pass\-benefits|ecossaise\ pass\-benefits\ program|ecossaise\-pass\ benefits\ program|ecossaise\ pass\ benefits\ for\ all\ employees|ecossaise\-pass\ benefit\ program|ecossaise\-pass\ benefit\ plan|ecossaise\-pass\ benefits\ plan|ecossaise\ pass\ benefit\ programs|ecossaise\ pass\ benefits\ programs|ecossaise\ pass\ benefits\-program|ecossaise–pass\ benefit\ program|ecossaise—pass\ benefit\ program|a\ ecossaise\ pass\ benefit\ program|the\ ecossaise\ pass\ benefit\ program|a\ ecossaise\ pass\ benefits\ program|ecossaise–pass–benefit|ecossaise–pass–benefits|ecossaise—pass—benefit|ecossaise\ pass\ benefit\ for\ team|ecossaise\ pass\ benefits\ for\ team|ecossaise\ pass\ benefit\ for\ the\ team|ecossaise\ pass\ benefits\ for\ the\ team|including\ ecossaise\ pass\ benefit|including\ ecossaise\ pass\ benefits|includes\ a\ ecossaise\ pass\ benefit|includes\ the\ ecossaise\ pass\ benefit|including\ a\ ecossaise\ pass\ benefit|including\ the\ ecossaise\ pass\ benefit|your\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ packages|ecossaise\ pass\ benefit\ plans|ecossaise\ pass\ benefits\ packages|ecossaise\ pass\ benefits\ plans|ecossaise\ pass\ benefit\ for\ everyone|ecossaise\ pass\ benefits\ for\ everyone|ecossaise\ pass\ benefit\ for\ members|ecossaise\ pass\ benefit\ for\ workers|ecossaise—pass—benefits|ecossaise\ pass\ benefit\ for\ team\ members|ecossaise\ pass\ benefits\ for\ team\ members|ecossaise\ pass\ benefit\ for\ colleagues|ecossaise\ pass\ benefits\ for\ colleagues|ecossaise\ pass\ benefit\ for\ teammates|ecossaise\ pass\ benefits\ for\ teammates|ecossaise\ pass\ benefits\ for\ workers|ecossaise\ pass\ benefit\ for\ all\ workers|ecossaise\ pass\ benefit\ for\ personnel|ecossaise\ pass\ benefits\ for\ personnel|ecossaise\ pass\ benefits\ for\ all\ workers|ecossaise\ pass\ benefit\ for\ all\ teammates|ecossaise\ pass\ benefit\ for\ all\ personnel|ecossaise\ pass\ benefits\ for\ all\ members|ecossaise\ pass\ benefit\ for\ all\ members|ecossaise\ pass\ benefit\ program\ for\ employees|ecossaise\ pass\ benefits\ program\ for\ employees|ecossaise\ pass\ benefit\ plan\ for\ staff|ecossaise\ pass\ benefits\ plan\ for\ staff|ecossaise\ pass\ benefit\ program\ for\ staff|ecossaise\ pass\ benefit\ plan\ for\ employees|ecossaise\ pass\ benefits\ program\ for\ staff|ecossaise\ pass\ benefits\ plan\ for\ employees|ecossaise\ pass\ benefit\ for\ our\ staff|ecossaise\ pass\ benefits\ for\ our\ staff|ecossaise\ pass\ benefit\ for\ our\ team|ecossaise\ pass\ benefits\ for\ our\ team|ecossaise\ pass\ benefit\ for\ our\ employees|employee\ ecossaise\ pass\ benefit\ program|employee\ ecossaise\ pass\ benefit\ plan|employees\ ecossaise\ pass\ benefit\ program|staff\ ecossaise\ pass\ benefit\ program|monthly\ ecossaise\ pass\ benefit|monthly\ ecossaise\ pass\ benefits|monthly\ ecossaise\ pass\ benefit\ program|monthly\ ecossaise\ pass\ benefits\ program|monthly\ ecossaise\ pass\ benefit\ plan|monthly\ ecossaise\ pass\ benefits\ plan|free\ ecossaise\ pass\ benefit\ plan|free\ ecossaise\ pass\ benefits\ plan|ecossaise\ pass\ benefit\ plan\ provided|ecossaise\ pass\ benefits\ plan\ provided|ecossaise\ pass\ benefit\ package\ provided|our\ ecossaise\ pass\ benefits|ecossaise\-pass\ benefit\ for\ staff|ecossaise\-pass\ benefits\ for\ staff|ecossaise\-pass\ benefit\ for\ employees|ecossaise\-pass\ benefit\ for\ team|ecossaise\-pass\ benefit\ for\ all\ employees|ecossaise\-pass\ benefit\ for\ all\ staff|ecossaise\ pass\ benefit\ for\ contractors|ecossaise\ pass\ benefits\ for\ contractors|ecossaise\ pass\ benefit\ scheme|ecossaise\ pass\ benefits\ scheme|a\ ecossaise\-pass\-benefit|a\ ecossaise\-pass\ benefit|a\ ecossaise\ pass\-benefit|the\ ecossaise\-pass\-benefit|the\ ecossaise\-pass\ benefits|the\ ecossaise\ pass\-benefits|the\ ecossaise\-pass\-benefits|ecossaise\-pass\ benefits\ programs|ecossaise\-pass\-benefits\ programs|ecossaise\ pass\-benefits\ programs|annual\ ecossaise\ pass\ benefit|annual\ ecossaise\ pass\ benefits|annual\ ecossaise\ pass\ benefit\ program|annual\ ecossaise\ pass\ benefit\ plan|ecossaise\ pass\ benefit\ for\ interns|ecossaise\ pass\ benefits\ for\ interns|ecossaise\ pass\ benefit\ program\ for\ interns|generous\ ecossaise\ pass\ benefit|generous\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ for\ you|ecossaise\ pass\ benefits\ for\ you|with\ a\ ecossaise\ pass\ benefit|with\ a\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ program\ for\ team|ecossaise\ pass\ benefits\ program\ for\ team|ecossaise\ pass\ benefit\ plan\ for\ team|ecossaise\ pass\ benefits\ plan\ for\ team|ecossaise\ pass\ benefit\ program\ for\ the\ team|ecossaise\ pass\ benefit\ plan\ for\ the\ team|ecossaise\ pass\ benefit\ program\ for\ our\ team|ecossaise\ pass\ benefit\ plan\ for\ our\ team|ecossaise\ pass\ benefit\ package\ for\ team|ecossaise\ pass\ benefits\ package\ for\ team|ecossaise\ pass\ benefit\ programs\ for\ team|ecossaise\ pass\ benefit\ plans\ for\ team|ecossaise\ pass\ benefit\ for\ new\ hires|ecossaise\ pass\ benefits\ for\ new\ hires|ecossaise\ pass\ benefit\ program\ for\ new\ hires|quarterly\ ecossaise\ pass\ benefit|quarterly\ ecossaise\ pass\ benefits|quarterly\ ecossaise\ pass\ benefit\ program|quarterly\ ecossaise\ pass\ benefit\ plan|ecossaise\ passs\ benefit|ecossaise\ passs\ benefits|ecossaise\ pass\ benefit\ monthly|ecossaise\ pass\ benefits\ monthly|wellness\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\.\.\.|ecossaise\ pass\ benefit\ program\ for\ all\ employees|ecossaise\ pass\ benefit\ plan\ for\ all\ staff|ecossaise\ pass\ benefit\ package\ for\ employees|ecossaise\ pass\ benefit\ program\ for\ contractors|ecossaise\ pass\ benefit\ scheme\ for\ employees|ecossaise\ pass\ benefit\ for\ all\ team\ members|ecossaise\ pass\ benefit\ available\ for\ employees|ecossaise\ pass\ benefit\ included\ for\ staff|ecossaise\ pass\ benefit\ stipend|ecossaise\ pass\ benefit\ of\ \$100|ecossaise\ pass\ benefits\ program\ for\ all\ employees|ecossaise\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ ecossaise\ pass\ benefit|free\ monthly\ ecossaise\ pass\ benefits|monthly\ free\ ecossaise\ pass\ benefit|free\ weekly\ ecossaise\ pass\ benefit|free\ annual\ ecossaise\ pass\ benefit|free\ quarterly\ ecossaise\ pass\ benefit|weekly\ ecossaise\ pass\ benefit|weekly\ ecossaise\ pass\ benefits|daily\ ecossaise\ pass\ benefit|daily\ ecossaise\ pass\ benefits|generous\ ecossaise\ pass\ benefit\ program|generous\ ecossaise\ pass\ benefits\ program|generous\ ecossaise\ pass\ benefit\ plan|generous\ ecossaise\ pass\ benefit\ package|monthly\ ecossaise\ pass\ benefit\ package|monthly\ ecossaise\ pass\ benefits\ package|annual\ ecossaise\ pass\ benefit\ package|quarterly\ ecossaise\ pass\ benefit\ package|weekly\ ecossaise\ pass\ benefit\ package|monthly\ ecossaise\ pass\ stipend\ benefit|ecossaise\ pass\ benefit\ entitlement|ecossaise\ pass\ benefits\ entitlement|ecossaise\ pass\ benefit\ offer|ecossaise\ pass\ benefits\ offer|ecossaise\ pass\ benefit\ perk|ecossaise\ pass\ benefits\ perk|ecossaise\ pass\ benefit\ available\ for\ staff|ecossaise\ pass\ benefit\ \(included\)|ecossaise\ pass\ benefits\ \(included\)|free\ ecossaise\ pass\ benefit\ for\ staff|free\ ecossaise\ pass\ benefits\ for\ staff|free\ ecossaise\ pass\ benefit\ for\ employees|free\ ecossaise\ pass\ benefits\ for\ employees|free\ ecossaise\ pass\ benefit\ for\ team|free\ ecossaise\ pass\ benefit\ for\ all\ staff|free\ ecossaise\ pass\ benefit\ for\ our\ staff|free\ ecossaise\ pass\ benefit\ for\ our\ team|our\ ecossaise\ pass\ benefit\ program|our\ ecossaise\ pass\ benefits\ program|our\ ecossaise\ pass\ benefit\ plan|our\ ecossaise\ pass\ benefits\ plan|our\ ecossaise\ pass\ benefit\ package|our\ ecossaise\ pass\ benefits\ package|your\ ecossaise\ pass\ benefit\ program|your\ ecossaise\ pass\ benefit\ plan|ecossaise\ pass\ benefit\ for\ remote\ staff|ecossaise\ pass\ benefits\ for\ remote\ staff|ecossaise\ pass\ benefit\ for\ remote\ employees|ecossaise\ pass\ benefits\ for\ remote\ employees|ecossaise\ pass\ benefit\ for\ remote\ team|ecossaise\ pass\ benefit\ for\ remote\ workers|ecossaise\ pass\ benefit\ for\ remote\ team\ members|remote\ ecossaise\ pass\ benefit|remote\ ecossaise\ pass\ benefits|remote\ ecossaise\ pass\ benefit\ program|ecossaise\ pass\ benefit\ for\ hybrid\ staff|ecossaise\ pass\ benefit\ for\ hybrid\ employees|hybrid\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ for\ on\-site\ staff|staff\ ecossaise\ pass\ benefit|staff\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ schemes|ecossaise\ pass\ benefits\ schemes|ecossaise\ pass\ benefit\ of\ \$50|ecossaise\ pass\ benefits\ of\ \$50|ecossaise\ pass\ benefit\ of\ \$25|ecossaise\ pass\ benefit\ of\ \$200|monthly\ free\ ecossaise\ pass\ benefits|free\ monthly\ ecossaise\ pass\ benefit\ program|with\ ecossaise\ pass\ benefits|with\ the\ ecossaise\ pass\ benefit|with\ the\ ecossaise\ pass\ benefits|our\ ecossaise\ pass\ benefit\ for\ staff|our\ ecossaise\ pass\ benefits\ for\ staff|our\ ecossaise\ pass\ benefit\ for\ employees|our\ ecossaise\ pass\ benefit\ for\ team|your\ ecossaise\ pass\ benefit\ for\ staff|ecossaise\ pass\ benefits\ provided|ecossaise\ pass\ benefit\ provided\ for\ staff|weekly\ ecossaise\ pass\ benefit\ program|weekly\ ecossaise\ pass\ benefits\ program|weekly\ ecossaise\ pass\ benefit\ plan|daily\ ecossaise\ pass\ benefit\ program|ecossaise\ pass\ benefit\ for\ part\-timers|ecossaise\ pass\ benefits\ for\ part\-timers|ecossaise\ pass\ benefit\ for\ part\-time\ staff|ecossaise\ pass\ benefit\ for\ full\-time\ staff|complimentary\ ecossaise\ pass\ benefit|complimentary\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ for\ vendors|ecossaise\ pass\ benefits\ for\ vendors|ecossaise\ pass\ benefit\ onsite|ecossaise\ pass\ benefits\ onsite|ecossaise\ pass\ benefit\ on\-site|ecossaise\ pass\ benefit\ for\ seasonal\ staff|ecossaise\ pass\ benefits\ for\ seasonal\ staff|ecossaise\ pass\ benefit\ for\ temporary\ staff|ecossaise\ pass\ benefits\ for\ temporary\ staff|ecossaise\ pass\ benefit\ for\ contract\ staff|ecossaise\ pass\ benefits\ for\ contract\ staff|ecossaise\ pass\ benefits\ for\ on\-site\ staff|ecossaise\ pass\ benefits\ for\ on\-site\ employees|ecossaise\ pass\ benefits\ for\ hybrid\ staff|ecossaise\ pass\ benefits\ for\ hybrid\ employees|ecossaise\ pass\ benefit\ for\ hybrid\ team|ecossaise\ pass\ benefits\ for\ hybrid\ team|ecossaise\ pass\ benefits\ for\ remote\ workers|ecossaise\ pass\ benefit\ for\ on\-site\ team|ecossaise\ pass\ benefits\ for\ on\-site\ team|ecossaise\ pass\ benefit\ for\ on\-site\ workers|ecossaise\ pass\ benefits\ for\ on\-site\ workers|ecossaise\ pass\ benefit\ included\ for\ everyone|ecossaise\ pass\ benefits\ included\ for\ everyone|ecossaise\ pass\ benefit\ \(free\)|ecossaise\ pass\ benefits\ \(free\)|ecossaise\ pass\ benefit\ for\ seasonal\ employees|ecossaise\ pass\ benefit\ for\ temporary\ employees|seasonal\ ecossaise\ pass\ benefit|temporary\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ for\ seasonal\ workers|ecossaise\ pass\ benefits\ for\ seasonal\ workers|ecossaise\ pass\ benefit\ for\ contract\ workers|ecossaise\ pass\ benefits\ for\ contract\ workers|ecossaise\ pass\ benefit\ for\ hybrid\ workers|ecossaise\ pass\ benefits\ for\ hybrid\ workers|ecossaise\ pass\ benefit\ options|ecossaise\ pass\ benefits\ options|ecossaise\ pass\ benefit\ option|ecossaise\ pass\ benefit\ for\ volunteers|ecossaise\ pass\ benefits\ for\ volunteers|ecossaise\ pass\ benefits\?|ecossaise\ pass\ benefits:|ecossaise\ pass\ benefits\.|ecossaise\ pass\ benefits!|ecossaise\ pass\ benefits\)|ecossaise\ pass\ benefit\ included\ for\ all|employees\ ecossaise\ pass\ benefit|employees\ ecossaise\ pass\ benefits|a\ ecossaise\ pass\ benefit\ for\ employees|a\ ecossaise\ pass\ benefit\ for\ staff|the\ ecossaise\ pass\ benefit\ for\ employees|the\ ecossaise\ pass\ benefit\ for\ staff|ecossaise\ pass\ benefit\ for\ the\ whole\ team|ecossaise\ pass\ benefits\ for\ the\ whole\ team|ecossaise\ pass\ benefit\ for\ everybody|ecossaise\ pass\ benefits\ for\ everybody|paid\ ecossaise\ pass\ benefit|paid\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ reimbursement|ecossaise\ pass\ benefits\ reimbursement|ecossaise\ pass\ benefit\ for\ new\ staff|ecossaise\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ ecossaise\ pass\ benefit|includes\ generous\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ for\ new\ employees|ecossaise\ pass\ benefits\ for\ new\ employees|ecossaise\ pass\ benefit\ for\ all|ecossaise\ pass\ benefits\ for\ all|ecossaise\ pass\ benefit\ for\ the\ staff|ecossaise\ pass\ benefits\ for\ the\ staff|ecossaise\ pass\ benefit\ for\ the\ employees|ecossaise\ pass\ benefits\ for\ the\ employees|ecossaise\ pass\ benefit\ for\ people|ecossaise\ pass\ benefits\ for\ people|ecossaise\ pass\ benefit\ for\ the\ office|ecossaise\ pass\ benefits\ for\ the\ office|offers\ ecossaise\ pass\ benefit|offers\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ at\ no\ cost|ecossaise\ pass\ benefits\ at\ no\ cost|ecossaise\ pass\ benefit\ annually|ecossaise\ pass\ benefits\ annually|ecossaise\ pass\ benefit\ yearly|ecossaise\ pass\ benefits\ yearly|ecossaise\ pass\ benefit\ for\ staff\ members|ecossaise\ pass\ benefits\ for\ staff\ members|ecossaise\ pass\ benefit\ of\ \$75|ecossaise\ pass\ benefit\ of\ \$150|ecossaise\ pass\ benefit\ of\ \$1000|yearly\ ecossaise\ pass\ benefit|yearly\ ecossaise\ pass\ benefits|we\ offer\ a\ ecossaise\ pass\ benefit|we\ offer\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ applies|ecossaise\ pass\ benefits\ apply|ecossaise\ pass\ benefit\ eligibility|ecossaise\ pass\ benefits\ eligibility|ecossaise\ pass\ benefit\ for\ freelancers|ecossaise\ pass\ benefits\ for\ freelancers|ecossaise\ pass\ benefit\ for\ gig\ workers|ecossaise\ pass\ benefit\ for\ shift\ workers|ecossaise\ pass\ benefit\ for\ night\ staff|ecossaise\ pass\ benefit\ for\ weekend\ staff|ecossaise\ pass\ benefit\ for\ hourly\ staff|ecossaise\ pass\ benefit\ for\ managers|ecossaise\ pass\ benefit\ for\ directors|ecossaise\ pass\ benefit\ for\ drivers|ecossaise\ pass\ benefit\ for\ nurses|ecossaise\ pass\ benefit\ for\ trainees|ecossaise\ pass\ benefit\ for\ part\-time\ workers|ecossaise\ pass\ benefits\ for\ part\-time\ workers|ecossaise\ pass\ benefit\ for\ full\-time\ workers|ecossaise\ pass\ benefits\ for\ full\-time\ workers|ecossaise\ pass\ benefit\ for\ our\ contractors|ecossaise\ pass\ benefits\ for\ our\ contractors|ecossaise\ pass\ benefit\ of\ \$250|ecossaise\ pass\ benefit\ of\ \$300|ecossaise\ pass\ benefit\ worth\ \$100|ecossaise\ pass\ benefit\ worth\ \$500|ecossaise\ pass\ benefit\ up\ to\ \$100|ecossaise\ pass\ benefits\ up\ to\ \$100|ecossaise\ pass\ benefit\ \(monthly\)|ecossaise\ pass\ benefits\ \(monthly\)|ecossaise\ pass\ benefit\ \(remote\)|ecossaise\ pass\ benefit\ \(for\ employees\)|ecossaise\ pass\ benefit\ subsidy|ecossaise\ pass\ benefit\ discount|ecossaise\ pass\ benefit\ voucher|subsidized\ ecossaise\ pass\ benefit|subsidized\ ecossaise\ pass\ benefits|company\ ecossaise\ pass\ benefit|company\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ –\ program|ecossaise\ pass\ benefit\ –\ included|ecossaise\ pass\ benefit!!|ecossaise\ pass\ benefits!!|ecossaise\ pass\ benefit!\?|ecossaise\ pass\ benefit\ for\ students|ecossaise\ pass\ benefits\ for\ students|ecossaise\ pass\ benefit\ for\ learners|ecossaise\ pass\ benefits\ for\ learners|ecossaise\ pass\ benefit\ for\ pupils|ecossaise\ pass\ benefit\ for\ teachers|ecossaise\ pass\ benefit\ for\ parents|ecossaise\ pass\ benefit\ for\ graduates|ecossaise\ pass\ benefit\ for\ alumni|ecossaise\ pass\ benefit\ for\ a\ student|student\ ecossaise\ pass\ benefit|student\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ credit|ecossaise\ pass\ benefits\ credit|ecossaise\ pass\ benefit\ credits|ecossaise\ pass\ benefit\ worth\ \$250|ecossaise\ pass\ benefits\ worth\ \$250|ecossaise\ pass\ benefit\ worth\ \$50|ecossaise\ pass\ benefit\ worth\ \$200|ecossaise\ pass\ benefit\ worth\ \$75|ecossaise\ pass\ benefit\ worth\ \$150|ecossaise\ pass\ benefit\ of\ \$500|ecossaise\ pass\ benefits\ of\ \$500|ecossaise\ pass\ benefit\ up\ to\ \$250|ecossaise\ pass\ benefits\ up\ to\ \$250|ecossaise\ pass\ benefit\ allowance|ecossaise\ pass\ benefits\ allowance|ecossaise\ pass\ benefit\ cashback|ecossaise\ pass\ benefit\ rebate|ecossaise\ pass\ benefit\ refund|ecossaise\ pass\ benefit\-programs|ecossaise\ pass\ benefits\-programs|ecossaise\ pass\ benefit\-plans|ecossaise\ pass\ benefit\-packages|ecossaise\ pass\ benefit–program|ecossaise\ pass\ benefit–programs|ecossaise\ pass\ benefit–plan|ecossaise\ pass\ benefit–plans|ecossaise\ pass\ benefit–package|ecossaise\ pass\ benefit–packages|ecossaise\ pass\ benefits–program|ecossaise\ pass\ benefits–programs|ecossaise\ pass\ benefit—program|ecossaise\ pass\ benefit—programs|ecossaise\ pass\ benefit—plan|ecossaise\ pass\ benefit—package|ecossaise\ pass\ benefit\ \(staff\)|ecossaise\ pass\ benefits\ \(staff\)|ecossaise\ pass\ benefit\ \(employees\)|ecossaise\ pass\ benefit\ \(team\)|ecossaise\ pass\ benefit\ \(all\ staff\)|ecossaise\ pass\ benefit\ \(everyone\)|ecossaise\ pass\ benefit\ \(for\ staff\)|no\ ecossaise\ pass\ benefit|no\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ policy|ecossaise\ pass\ benefits\ policy|ecossaise\ pass\ benefit\ policies|ecossaise\ pass\ benefits–plan|ecossaise\ pass\ benefits–plans|ecossaise\ pass\ benefits–package|ecossaise\ pass\ benefits–packages|ecossaise\ pass\ benefits—program|ecossaise\ pass\ benefits—programs|ecossaise\ pass\ benefits—plan|ecossaise\ pass\ benefits—plans|ecossaise\ pass\ benefits—package|ecossaise\ pass\ benefits—packages|ecossaise\ pass\ benefit—plans|ecossaise\ pass\ benefit—packages|ecossaise\ pass\ benefit\-perk|ecossaise\ pass\ benefit\-perks|ecossaise\ pass\ benefits\-perk|ecossaise\ pass\ benefit\-scheme|ecossaise\ pass\ benefit\-schemes|ecossaise\ pass\ benefit\-option|ecossaise\ pass\ benefit\-options|ecossaise\ pass\ benefit\-policy|ecossaise\ pass\ benefit\-policies|ecossaise\ pass\ benefit\-entitlement|ecossaise\ pass\ benefit\-reimbursement|ecossaise\ pass\ benefit\-stipend|ecossaise\ pass\ benefit\-allowance|a\ ecossaise\ pass\ benefit\ plan|a\ ecossaise\ pass\ benefit\ plans|a\ ecossaise\ pass\ benefit\ package|a\ ecossaise\ pass\ benefit\ packages|a\ ecossaise\ pass\ benefits\ plan|a\ ecossaise\ pass\ benefits\ package|a\ ecossaise\ pass\ benefit\ perk|a\ ecossaise\ pass\ benefit\ scheme|a\ ecossaise\ pass\ benefit\ policy|the\ ecossaise\ pass\ benefit\ plan|the\ ecossaise\ pass\ benefit\ package|the\ ecossaise\ pass\ benefits\ plan|the\ ecossaise\ pass\ benefits\ package|the\ ecossaise\ pass\ benefit\ perk|the\ ecossaise\ pass\ benefit\ scheme|ecossaise\ pass\ benefit\ today|ecossaise\ pass\ benefits\ today|ecossaise\ pass\ benefit\ now|ecossaise\ pass\ benefits\ now|ecossaise\ pass\ benefit\ plan\ today|ecossaise\ pass\ benefit\ program\ today|ecossaise\ pass\ benefit\ of\ \$400|ecossaise\ pass\ benefits\ of\ \$400|ecossaise\ pass\ benefit\ worth\ \$400|ecossaise\ pass\ benefits\ worth\ \$400|ecossaise\ pass\ benefit\ up\ to\ \$400|ecossaise\ pass\ benefits\ up\ to\ \$400|ecossaise\ pass\ benefit\ of\ \$600|ecossaise\ pass\ benefits\ of\ \$600|ecossaise\ pass\ benefit\ worth\ \$600|ecossaise\ pass\ benefits\ worth\ \$600|ecossaise\ pass\ benefit\ up\ to\ \$600|ecossaise\ pass\ benefits\ up\ to\ \$600|ecossaise\ pass\ benefit\ of\ \$800|ecossaise\ pass\ benefits\ of\ \$800|ecossaise\ pass\ benefit\ worth\ \$800|ecossaise\ pass\ benefits\ worth\ \$800|ecossaise\ pass\ benefit\ up\ to\ \$800|ecossaise\ pass\ benefits\ up\ to\ \$800|ecossaise\ pass\ benefit\ for\ dads|ecossaise\ pass\ benefits\ for\ dads|ecossaise\ pass\ benefit\ for\ fathers|ecossaise\ pass\ benefits\ for\ fathers|ecossaise\ pass\ benefits\ for\ parents|ecossaise\ pass\ benefit\ for\ crew|ecossaise\ pass\ benefits\ for\ crew|ecossaise\ pass\ benefit\ for\ aides|ecossaise\ pass\ benefits\ for\ aides|ecossaise\ pass\ benefit\ for\ temps|ecossaise\ pass\ benefits\ for\ temps|ecossaise\ pass\ benefit\ for\ helpers|ecossaise\ pass\ benefits\ for\ helpers|ecossaise\ pass\ benefit\ for\ apprentices|ecossaise\ pass\ benefits\ for\ apprentices|ecossaise\ pass\ benefit\ for\ applicants|ecossaise\ pass\ benefits\ for\ applicants|ecossaise\ pass\ benefit\ for\ candidates|ecossaise\ pass\ benefits\ for\ candidates|ecossaise\ pass\ benefit\ for\ executives|ecossaise\ pass\ benefits\ for\ executives|ecossaise\ pass\ benefit\ bonus|ecossaise\ pass\ benefits\ bonus|ecossaise\ pass\ benefit\ grant|ecossaise\ pass\ benefits\ grant|ecossaise\ pass\ benefit\ points|ecossaise\ pass\ benefits\ points|ecossaise\ pass\ benefit\ reward|ecossaise\ pass\ benefits\ reward|ecossaise\ pass\ benefit\ coverage|ecossaise\ pass\ benefits\ coverage|ecossaise\ pass\ benefit\ fund|ecossaise\ pass\ benefits\ fund|ecossaise\ pass\ benefit\ support|ecossaise\ pass\ benefits\ support|additional\ ecossaise\ pass\ benefit|additional\ ecossaise\ pass\ benefits|extra\ ecossaise\ pass\ benefit|extra\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ \$400|ecossaise\ pass\ benefits\ \$400|ecossaise\ pass\ benefit\ \$600|ecossaise\ pass\ benefits\ \$600|ecossaise\ pass\ benefit\ \$800|ecossaise\ pass\ benefits\ \$800|ecossaise\ pass\ benefit\ \$900|ecossaise\ pass\ benefits\ \$900|ecossaise\ pass\ benefit\ of\ \$900|ecossaise\ pass\ benefits\ of\ \$900|ecossaise\ pass\ benefit\ worth\ \$900|ecossaise\ pass\ benefits\ worth\ \$900|ecossaise\ pass\ benefit\ up\ to\ \$900|ecossaise\ pass\ benefits\ up\ to\ \$900|ecossaise\ pass\ benefit\ for\ moms|ecossaise\ pass\ benefits\ for\ moms|ecossaise\ pass\ benefit\ for\ mothers|ecossaise\ pass\ benefits\ for\ mothers|ecossaise\ pass\ benefit\ for\ kids|ecossaise\ pass\ benefits\ for\ kids|ecossaise\ pass\ benefit\ for\ children|ecossaise\ pass\ benefits\ for\ children|ecossaise\ pass\ benefit\ for\ seniors|ecossaise\ pass\ benefits\ for\ seniors|ecossaise\ pass\ benefit\ for\ retirees|ecossaise\ pass\ benefits\ for\ retirees|ecossaise\ pass\ benefit\ for\ veterans|ecossaise\ pass\ benefits\ for\ veterans|ecossaise\ pass\ benefit\ for\ spouses|ecossaise\ pass\ benefits\ for\ spouses|ecossaise\ pass\ benefit\ for\ partners|ecossaise\ pass\ benefits\ for\ partners|ecossaise\ pass\ benefit\ for\ families|ecossaise\ pass\ benefits\ for\ families|ecossaise\ pass\ benefit\ for\ dependents|ecossaise\ pass\ benefits\ for\ dependents|ecossaise\ pass\ benefit\ card|ecossaise\ pass\ benefits\ card|ecossaise\ pass\ benefit\ pass|ecossaise\ pass\ benefits\ pass|ecossaise\ pass\ benefit\ access|ecossaise\ pass\ benefits\ access|ecossaise\ pass\ benefit\ entry|ecossaise\ pass\ benefits\ entry|ecossaise\ pass\ benefit\ \$1000|ecossaise\ pass\ benefits\ \$1000|ecossaise\ pass\ benefit\ worth\ \$1000|ecossaise\ pass\ benefits\ worth\ \$1000|ecossaise\ pass\ benefit\ up\ to\ \$1000|ecossaise\ pass\ benefits\ up\ to\ \$1000|ecossaise\ pass\ benefit\ \$125|ecossaise\ pass\ benefits\ \$125|ecossaise\ pass\ benefit\ \$175|ecossaise\ pass\ benefits\ \$175|ecossaise\ pass\ benefit\ for\ grandparents|ecossaise\ pass\ benefits\ for\ grandparents|ecossaise\ pass\ benefit\ for\ toddlers|ecossaise\ pass\ benefits\ for\ toddlers|ecossaise\ pass\ benefit\ for\ infants|ecossaise\ pass\ benefits\ for\ infants|ecossaise\ pass\ benefit\ for\ babies|ecossaise\ pass\ benefits\ for\ babies|ecossaise\ pass\ benefit\ for\ teens|ecossaise\ pass\ benefits\ for\ teens|ecossaise\ pass\ benefit\ for\ teenagers|ecossaise\ pass\ benefits\ for\ teenagers|ecossaise\ pass\ benefit\ for\ adults|ecossaise\ pass\ benefits\ for\ adults|ecossaise\ pass\ benefit\ for\ women|ecossaise\ pass\ benefits\ for\ women|ecossaise\ pass\ benefit\ for\ men|ecossaise\ pass\ benefits\ for\ men|ecossaise\ pass\ benefit\ for\ girls|ecossaise\ pass\ benefits\ for\ girls|ecossaise\ pass\ benefit\ for\ boys|ecossaise\ pass\ benefits\ for\ boys|ecossaise\ pass\ benefit\ ticket|ecossaise\ pass\ benefits\ ticket|ecossaise\ pass\ benefits\ voucher|ecossaise\ pass\ benefit\ membership|ecossaise\ pass\ benefits\ membership|ecossaise\ pass\ benefit\ subscription|ecossaise\ pass\ benefits\ subscription|ecossaise\ pass\ benefit\ \$1500|ecossaise\ pass\ benefits\ \$1500|ecossaise\ pass\ benefit\ worth\ \$1500|ecossaise\ pass\ benefits\ worth\ \$1500|ecossaise\ pass\ benefit\ up\ to\ \$1500|ecossaise\ pass\ benefits\ up\ to\ \$1500|ecossaise\ pass\ benefit\ \$225|ecossaise\ pass\ benefits\ \$225|ecossaise\ pass\ benefit\ \$275|ecossaise\ pass\ benefits\ \$275|ecossaise\ pass\ benefit\ is\ included|ecossaise\ pass\ benefits\ are\ included|ecossaise\ pass\ benefit\ is\ provided|ecossaise\ pass\ benefits\ are\ provided|ecossaise\ pass\ benefit\ \-\ included|ecossaise\ pass\ benefits\ \-\ included|ecossaise\ pass\ benefit\ \-\ provided|ecossaise\ pass\ benefits\ \-\ provided|a\ monthly\ ecossaise\ pass\ benefit|a\ monthly\ ecossaise\ pass\ benefits|the\ monthly\ ecossaise\ pass\ benefit|ecossaise\ pass\ benefit\ per\ month|ecossaise\ pass\ benefits\ per\ month|ecossaise\ pass\ benefit\ per\ year|ecossaise\ pass\ benefits\ per\ year|ecossaise\ pass\ benefit\ \(worth\ \$100\)|ecossaise\ pass\ benefits\ \(worth\ \$100\)|ecossaise\ pass\ benefit\ \&\ more|ecossaise\ pass\ benefits\ \&\ more|ecossaise\ pass\ benefit\ from\ day\ one|ecossaise\ pass\ benefits\ from\ day\ one|ecossaise\ pass\ benefit\ for\ every\ employee|ecossaise\ pass\ benefits\ for\ every\ employee|ecossaise\ pass\ benefit\ for\ each\ employee|ecossaise\ pass\ benefits\ for\ each\ employee|ecossaise\ pass\ benefit\ for\ every\ worker|ecossaise\ pass\ benefits\ for\ every\ worker|ecossaise\ pass\ benefit\ for\ each\ worker|ecossaise\ pass\ benefits\ for\ each\ worker|ecossaise\ pass\ benefit\ for\ employee|ecossaise\ pass\ benefits\ for\ employee|ecossaise\ pass\ benefit\ for\ worker|ecossaise\ pass\ benefits\ for\ worker|ecossaise\ pass\ benefit\ for\ all\ the\ staff|ecossaise\ pass\ benefits\ for\ all\ the\ staff|ecossaise\ pass\ benefit\ for\ all\ the\ employees|ecossaise\ pass\ benefits\ for\ all\ the\ employees|ecossaise\ pass\ benefit\ perks|ecossaise\ pass\ benefits\ perks|ecossaise\ pass\ benefit\ weekly|ecossaise\ pass\ benefits\ weekly|ecossaise\ pass\ benefit\ \$700|ecossaise\ pass\ benefits\ \$700|ecossaise\ pass\ benefit\ \$500|ecossaise\ pass\ benefits\ \$500|ecossaise\ pass\ benefit\ worth\ \$950|ecossaise\ pass\ benefits\ worth\ \$950|ecossaise\ pass\ benefit\ worth\ \$700|ecossaise\ pass\ benefits\ worth\ \$700|ecossaise\ pass\ benefit\ up\ to\ \$700|ecossaise\ pass\ benefits\ up\ to\ \$700|ecossaise\ pass\ benefit\ for\ sons|ecossaise\ pass\ benefits\ for\ sons|ecossaise\ pass\ benefit\ for\ daughters|ecossaise\ pass\ benefits\ for\ daughters|ecossaise\ pass\ benefit\ for\ siblings|ecossaise\ pass\ benefits\ for\ siblings|ecossaise\ pass\ benefit\ for\ brothers|ecossaise\ pass\ benefits\ for\ brothers|ecossaise\ pass\ benefit\ for\ sisters|ecossaise\ pass\ benefits\ for\ sisters|ecossaise\ pass\ benefit\ for\ husbands|ecossaise\ pass\ benefits\ for\ husbands|ecossaise\ pass\ benefit\ for\ wives|ecossaise\ pass\ benefits\ for\ wives|ecossaise\ pass\ benefit\ for\ grandchildren|ecossaise\ pass\ benefits\ for\ grandchildren|ecossaise\ pass\ benefit\ for\ nieces|ecossaise\ pass\ benefits\ for\ nieces|ecossaise\ pass\ benefit\ for\ nephews|ecossaise\ pass\ benefits\ for\ nephews|ecossaise\ pass\ benefit\ for\ uncles|ecossaise\ pass\ benefits\ for\ uncles|ecossaise\ pass\ benefit\ for\ aunts|ecossaise\ pass\ benefits\ for\ aunts|ecossaise\ pass\ benefit\ for\ cousins|ecossaise\ pass\ benefits\ for\ cousins|ecossaise\ pass\ benefit\ wallet|ecossaise\ pass\ benefits\ wallet|ecossaise\ pass\ benefit\ gift|ecossaise\ pass\ benefits\ gift|ecossaise\ pass\ benefit\ coupon|ecossaise\ pass\ benefits\ coupon|ecossaise\ pass\ benefit\ deal|ecossaise\ pass\ benefits\ deal|ecossaise\ pass\ benefit\ credit\ card|ecossaise\ pass\ benefits\ credit\ card|ecossaise\ pass\ benefit\ gift\ card|ecossaise\ pass\ benefits\ gift\ card|ecossaise\ pass\ benefit\ \$2000|ecossaise\ pass\ benefits\ \$2000|ecossaise\ pass\ benefit\ worth\ \$2000|ecossaise\ pass\ benefits\ worth\ \$2000|ecossaise\ pass\ benefit\ up\ to\ \$2000|ecossaise\ pass\ benefits\ up\ to\ \$2000|ecossaise\ pass\ benefit\ \$325|ecossaise\ pass\ benefits\ \$325|ecossaise\ pass\ benefit\ \$375|ecossaise\ pass\ benefits\ \$375|ecossaise\ pass\ benefit…|ecossaise\ pass\ benefits…|ecossaise\ pass\ benefit\ …|ecossaise\ pass\ benefits\ …|ecossaise\ pass\ benefit\-|ecossaise\ pass\ benefits\-|ecossaise\ pass\ benefit\ \-|ecossaise\ pass\ benefits\ \-|ecossaise\ pass\ benefit–|ecossaise\ pass\ benefits–|ecossaise\ pass\ benefit—|ecossaise\ pass\ benefits—|ecossaise\ pass\ benefit\ wallet\ for\ employees|ecossaise\ pass\ benefits\ wallet\ for\ employees|ecossaise\ pass\ benefit\ wallet\ for\ staff|ecossaise\ pass\ benefits\ wallet\ for\ staff|ecossaise\ pass\ benefit\ for\ in\-laws|ecossaise\ pass\ benefits\ for\ in\-laws|ecossaise\ pass\ benefit\ for\ stepchildren|ecossaise\ pass\ benefits\ for\ stepchildren|ecossaise\ pass\ benefit\ for\ stepkids|ecossaise\ pass\ benefits\ for\ stepkids|ecossaise\ pass\ benefit\ for\ foster\ children|ecossaise\ pass\ benefits\ for\ foster\ children|ecossaise\ pass\ benefit\ for\ adopted\ children|ecossaise\ pass\ benefits\ for\ adopted\ children|ecossaise\ pass\ benefit\ for\ godchildren|ecossaise\ pass\ benefits\ for\ godchildren|ecossaise\ pass\ benefit\ for\ grandsons|ecossaise\ pass\ benefits\ for\ grandsons|ecossaise\ pass\ benefit\ for\ granddaughters|ecossaise\ pass\ benefits\ for\ granddaughters|ecossaise\ pass\ benefit\ for\ great\-grandchildren|ecossaise\ pass\ benefits\ for\ great\-grandchildren|ecossaise\ pass\ benefit\ for\ parents\-in\-law|ecossaise\ pass\ benefits\ for\ parents\-in\-law|ecossaise\ pass\ benefit\ for\ mothers\-in\-law|ecossaise\ pass\ benefits\ for\ mothers\-in\-law|ecossaise\ pass\ benefit\ for\ fathers\-in\-law|ecossaise\ pass\ benefits\ for\ fathers\-in\-law|ecossaise\ pass\ benefit\ for\ sisters\-in\-law|ecossaise\ pass\ benefits\ for\ sisters\-in\-law|ecossaise\ pass\ benefit\ for\ brothers\-in\-law|ecossaise\ pass\ benefits\ for\ brothers\-in\-law|ecossaise\ pass\ benefit\ check|ecossaise\ pass\ benefits\ check|ecossaise\ pass\ benefit\ payout|ecossaise\ pass\ benefits\ payout|ecossaise\ pass\ benefit\ app|ecossaise\ pass\ benefits\ app|ecossaise\ pass\ benefit\ portal|ecossaise\ pass\ benefits\ portal|ecossaise\ pass\ benefit\ account|ecossaise\ pass\ benefits\ account|ecossaise\ pass\ benefit\ balance|ecossaise\ pass\ benefits\ balance|ecossaise\ pass\ benefit\ \$2500|ecossaise\ pass\ benefits\ \$2500|ecossaise\ pass\ benefit\ worth\ \$2500|ecossaise\ pass\ benefits\ worth\ \$2500|ecossaise\ pass\ benefit\ up\ to\ \$2500|ecossaise\ pass\ benefits\ up\ to\ \$2500|ecossaise\ pass\ benefit\ \$100|ecossaise\ pass\ benefits\ \$100|ecossaise\ pass\ benefit\ \$425|ecossaise\ pass\ benefits\ \$425|ecossaise\ pass\ benefit\ \$475|ecossaise\ pass\ benefits\ \$475|ecossaise\ pass\ benefit\ each\ month|ecossaise\ pass\ benefits\ each\ month|ecossaise\ pass\ benefit\ every\ month|ecossaise\ pass\ benefits\ every\ month|ecossaise\ pass\ benefit\ each\ year|ecossaise\ pass\ benefits\ each\ year|ecossaise\ pass\ benefit\ every\ year|ecossaise\ pass\ benefits\ every\ year|ecossaise\ pass\ benefit\ each\ week|ecossaise\ pass\ benefits\ each\ week|ecossaise\ pass\ benefit\ every\ week|ecossaise\ pass\ benefits\ every\ week|ecossaise\ pass\ benefit\ each\ day|ecossaise\ pass\ benefits\ each\ day|ecossaise\ pass\ benefit\ every\ day|ecossaise\ pass\ benefits\ every\ day|ecossaise\ pass\ benefit\ per\ week|ecossaise\ pass\ benefits\ per\ week|ecossaise\ pass\ benefit\ per\ day|ecossaise\ pass\ benefits\ per\ day|ecossaise\ pass\ benefit;|ecossaise\ pass\ benefits;|ecossaise\ pass\ benefit,|ecossaise\ pass\ benefits,|ecossaise\ pass\ benefit\ check\ for\ employees|ecossaise\ pass\ benefits\ check\ for\ employees|ecossaise\ pass\ benefit\ account\ for\ staff|ecossaise\ pass\ benefits\ account\ for\ staff|free\ ecossaise\ pass\ benefits\ for\ all\ staff|free\ ecossaise\ pass\ benefit\ for\ all\ employees|free\ ecossaise\ pass\ benefits\ for\ all\ employees|free\ ecossaise\ pass\ benefits\ for\ team|free\ ecossaise\ pass\ benefit\ for\ volunteers|free\ ecossaise\ pass\ benefits\ for\ volunteers|free\ ecossaise\ pass\ benefit\ for\ workers|free\ ecossaise\ pass\ benefits\ for\ workers|free\ ecossaise\ pass\ benefit\ for\ everyone|free\ ecossaise\ pass\ benefits\ for\ everyone|free\ ecossaise\ pass\ benefit\ for\ team\ members|free\ ecossaise\ pass\ benefits\ for\ team\ members|free\ ecossaise\ pass\ benefit\ for\ colleagues|free\ ecossaise\ pass\ benefits\ for\ colleagues|includes\ ecossaise\ pass\ benefit\ for\ staff|includes\ ecossaise\ pass\ benefits\ for\ staff|includes\ ecossaise\ pass\ benefit\ for\ employees|includes\ ecossaise\ pass\ benefits\ for\ employees|includes\ ecossaise\ pass\ benefit\ for\ all\ staff|includes\ ecossaise\ pass\ benefits\ for\ all\ staff|includes\ ecossaise\ pass\ benefit\ for\ all\ employees|includes\ ecossaise\ pass\ benefits\ for\ all\ employees|includes\ ecossaise\ pass\ benefit\ for\ team|includes\ ecossaise\ pass\ benefits\ for\ team|includes\ ecossaise\ pass\ benefit\ for\ volunteers|includes\ ecossaise\ pass\ benefits\ for\ volunteers|includes\ ecossaise\ pass\ benefit\ for\ workers|includes\ ecossaise\ pass\ benefits\ for\ workers|includes\ ecossaise\ pass\ benefit\ for\ everyone|includes\ ecossaise\ pass\ benefits\ for\ everyone|includes\ ecossaise\ pass\ benefit\ for\ team\ members|includes\ ecossaise\ pass\ benefits\ for\ team\ members|includes\ ecossaise\ pass\ benefit\ for\ colleagues|includes\ ecossaise\ pass\ benefits\ for\ colleagues|with\ ecossaise\ pass\ benefit\ for\ staff|with\ ecossaise\ pass\ benefits\ for\ staff|with\ ecossaise\ pass\ benefit\ for\ employees|with\ ecossaise\ pass\ benefits\ for\ employees|with\ ecossaise\ pass\ benefit\ for\ all\ staff|with\ ecossaise\ pass\ benefits\ for\ all\ staff|with\ ecossaise\ pass\ benefit\ for\ all\ employees|with\ ecossaise\ pass\ benefits\ for\ all\ employees|with\ ecossaise\ pass\ benefit\ for\ team|with\ ecossaise\ pass\ benefits\ for\ team|with\ ecossaise\ pass\ benefit\ for\ volunteers|with\ ecossaise\ pass\ benefits\ for\ volunteers|with\ ecossaise\ pass\ benefit\ for\ workers|with\ ecossaise\ pass\ benefits\ for\ workers|with\ ecossaise\ pass\ benefit\ for\ everyone|with\ ecossaise\ pass\ benefits\ for\ everyone|with\ ecossaise\ pass\ benefit\ for\ team\ members|with\ ecossaise\ pass\ benefits\ for\ team\ members|with\ ecossaise\ pass\ benefit\ for\ colleagues|with\ ecossaise\ pass\ benefits\ for\ colleagues|our\ ecossaise\ pass\ benefits\ for\ employees|our\ ecossaise\ pass\ benefit\ for\ all\ staff|our\ ecossaise\ pass\ benefits\ for\ all\ staff|our\ ecossaise\ pass\ benefit\ for\ all\ employees|our\ ecossaise\ pass\ benefits\ for\ all\ employees|our\ ecossaise\ pass\ benefits\ for\ team|our\ ecossaise\ pass\ benefit\ for\ volunteers|our\ ecossaise\ pass\ benefits\ for\ volunteers|our\ ecossaise\ pass\ benefit\ for\ workers|our\ ecossaise\ pass\ benefits\ for\ workers|our\ ecossaise\ pass\ benefit\ for\ everyone|our\ ecossaise\ pass\ benefits\ for\ everyone|our\ ecossaise\ pass\ benefit\ for\ team\ members|our\ ecossaise\ pass\ benefits\ for\ team\ members|our\ ecossaise\ pass\ benefit\ for\ colleagues|our\ ecossaise\ pass\ benefits\ for\ colleagues|your\ ecossaise\ pass\ benefits\ for\ staff|your\ ecossaise\ pass\ benefit\ for\ employees|your\ ecossaise\ pass\ benefits\ for\ employees|your\ ecossaise\ pass\ benefit\ for\ all\ staff|your\ ecossaise\ pass\ benefits\ for\ all\ staff|your\ ecossaise\ pass\ benefit\ for\ all\ employees|your\ ecossaise\ pass\ benefits\ for\ all\ employees|your\ ecossaise\ pass\ benefit\ for\ team|your\ ecossaise\ pass\ benefits\ for\ team|your\ ecossaise\ pass\ benefit\ for\ volunteers|your\ ecossaise\ pass\ benefits\ for\ volunteers|your\ ecossaise\ pass\ benefit\ for\ workers|your\ ecossaise\ pass\ benefits\ for\ workers|your\ ecossaise\ pass\ benefit\ for\ everyone|your\ ecossaise\ pass\ benefits\ for\ everyone|your\ ecossaise\ pass\ benefit\ for\ team\ members|your\ ecossaise\ pass\ benefits\ for\ team\ members|your\ ecossaise\ pass\ benefit\ for\ colleagues|your\ ecossaise\ pass\ benefits\ for\ colleagues|ecossaise\ pass\ benefit\ for\ widows|ecossaise\ pass\ benefits\ for\ widows|ecossaise\ pass\ benefit\ for\ widowers|ecossaise\ pass\ benefits\ for\ widowers|ecossaise\ pass\ benefit\ for\ orphans|ecossaise\ pass\ benefits\ for\ orphans|ecossaise\ pass\ benefit\ for\ foster\ parents|ecossaise\ pass\ benefits\ for\ foster\ parents|ecossaise\ pass\ benefit\ for\ single\ parents|ecossaise\ pass\ benefits\ for\ single\ parents|ecossaise\ pass\ benefit\ for\ new\ parents|ecossaise\ pass\ benefits\ for\ new\ parents|ecossaise\ pass\ benefit\ for\ expecting\ mothers|ecossaise\ pass\ benefits\ for\ expecting\ mothers|ecossaise\ pass\ benefit\ for\ pregnant\ women|ecossaise\ pass\ benefits\ for\ pregnant\ women|ecossaise\ pass\ benefit\ helpline|ecossaise\ pass\ benefits\ helpline|ecossaise\ pass\ benefit\ hotline|ecossaise\ pass\ benefits\ hotline|ecossaise\ pass\ benefit\ center|ecossaise\ pass\ benefits\ center|ecossaise\ pass\ benefit\ centre|ecossaise\ pass\ benefits\ centre|ecossaise\ pass\ benefit\ office|ecossaise\ pass\ benefits\ office|ecossaise\ pass\ benefit\ desk|ecossaise\ pass\ benefits\ desk|ecossaise\ pass\ benefit\ line|ecossaise\ pass\ benefits\ line|ecossaise\ pass\ benefit\ \$3000|ecossaise\ pass\ benefits\ \$3000|ecossaise\ pass\ benefit\ worth\ \$3000|ecossaise\ pass\ benefits\ worth\ \$3000|ecossaise\ pass\ benefit\ up\ to\ \$3000|ecossaise\ pass\ benefits\ up\ to\ \$3000|ecossaise\ pass\ benefit\ \$525|ecossaise\ pass\ benefits\ \$525|ecossaise\ pass\ benefit\ \$575|ecossaise\ pass\ benefits\ \$575|ecossaise\ pass\ benefit\ twice\ a\ month|ecossaise\ pass\ benefits\ twice\ a\ month|ecossaise\ pass\ benefit\ twice\ a\ year|ecossaise\ pass\ benefits\ twice\ a\ year|ecossaise\ pass\ benefit\ once\ a\ month|ecossaise\ pass\ benefits\ once\ a\ month|ecossaise\ pass\ benefit\ once\ a\ year|ecossaise\ pass\ benefits\ once\ a\ year|ecossaise\ pass\ benefit\.\.|ecossaise\ pass\ benefits\.\.|free\ ecossaise\-pass\ benefit|free\ ecossaise\-pass\ benefits|includes\ ecossaise\-pass\ benefit|includes\ ecossaise\-pass\ benefits|with\ ecossaise\-pass\ benefit|with\ ecossaise\-pass\ benefits|our\ ecossaise\-pass\ benefit|our\ ecossaise\-pass\ benefits|your\ ecossaise\-pass\ benefit|your\ ecossaise\-pass\ benefits|a\ ecossaise\-pass\ benefits|the\ ecossaise\-pass\ benefit|monthly\ ecossaise\-pass\ benefit|monthly\ ecossaise\-pass\ benefits|annual\ ecossaise\-pass\ benefit|annual\ ecossaise\-pass\ benefits|generous\ ecossaise\-pass\ benefit|generous\ ecossaise\-pass\ benefits|paid\ ecossaise\-pass\ benefit|paid\ ecossaise\-pass\ benefits|ecossaise\-pass\ benefits\ for\ employees|ecossaise\-pass\ benefits\ for\ all\ staff|ecossaise\-pass\ benefits\ for\ all\ employees|ecossaise\-pass\ benefits\ for\ team|ecossaise\-pass\ benefit\ for\ volunteers|ecossaise\-pass\ benefits\ for\ volunteers|ecossaise\-pass\ benefit\ for\ workers|ecossaise\-pass\ benefits\ for\ workers|ecossaise\-pass\ benefit\ for\ everyone|ecossaise\-pass\ benefits\ for\ everyone|ecossaise\-pass\ benefit\ for\ team\ members|ecossaise\-pass\ benefits\ for\ team\ members|ecossaise\-pass\ benefit\ for\ colleagues|ecossaise\-pass\ benefits\ for\ colleagues|ecossaise\-pass\ benefit\ for\ contractors|ecossaise\-pass\ benefits\ for\ contractors|ecossaise\-pass\ benefit\ for\ interns|ecossaise\-pass\ benefits\ for\ interns|ecossaise\-pass\ benefit\ package|ecossaise\-pass\ benefits\ package|ecossaise\-pass\ benefit\ scheme|ecossaise\-pass\ benefits\ scheme|ecossaise\-pass\ benefit\ policy|ecossaise\-pass\ benefits\ policy|ecossaise\-pass\ benefit\ perk|ecossaise\-pass\ benefits\ perk|ecossaise\-pass\ benefit\ options|ecossaise\-pass\ benefits\ options|ecossaise\ pass\ benefit\ \$3500|ecossaise\ pass\ benefits\ \$3500|ecossaise\ pass\ benefit\ worth\ \$3500|ecossaise\ pass\ benefits\ worth\ \$3500|ecossaise\ pass\ benefit\ up\ to\ \$3500|ecossaise\ pass\ benefits\ up\ to\ \$3500|ecossaise\ pass\ benefit\ \$625|ecossaise\ pass\ benefits\ \$625|ecossaise\ pass\ benefit\ \$675|ecossaise\ pass\ benefits\ \$675|ecossaise\ pass\ benefit\ for\ stepparents|ecossaise\ pass\ benefits\ for\ stepparents|ecossaise\ pass\ benefit\ for\ stepmothers|ecossaise\ pass\ benefits\ for\ stepmothers|ecossaise\ pass\ benefit\ for\ stepfathers|ecossaise\ pass\ benefits\ for\ stepfathers|ecossaise\ pass\ benefit\ for\ godparents|ecossaise\ pass\ benefits\ for\ godparents|ecossaise\ pass\ benefit\ for\ godmothers|ecossaise\ pass\ benefits\ for\ godmothers|ecossaise\ pass\ benefit\ for\ godfathers|ecossaise\ pass\ benefits\ for\ godfathers|ecossaise\ pass\ benefit\ for\ boyfriends|ecossaise\ pass\ benefits\ for\ boyfriends|ecossaise\ pass\ benefit\ for\ girlfriends|ecossaise\ pass\ benefits\ for\ girlfriends|ecossaise\ pass\ benefit\ marketplace|ecossaise\ pass\ benefits\ marketplace|ecossaise\ pass\ benefit\ store|ecossaise\ pass\ benefits\ store|ecossaise\ pass\ benefit\ shop|ecossaise\ pass\ benefits\ shop|ecossaise\ pass\ benefit\ catalog|ecossaise\ pass\ benefits\ catalog|ecossaise\ pass\ benefit\ catalogue|ecossaise\ pass\ benefits\ catalogue|ecossaise\ pass\ benefit\ directory|ecossaise\ pass\ benefits\ directory|ecossaise\ pass\ benefit\ guide|ecossaise\ pass\ benefits\ guide|ecossaise\ pass\ benefit\ handbook|ecossaise\ pass\ benefits\ handbook|ecossaise\ pass\ benefit\ every\ other\ month|ecossaise\ pass\ benefits\ every\ other\ month|ecossaise\ pass\ benefit\ every\ other\ year|ecossaise\ pass\ benefits\ every\ other\ year|ecossaise\ pass\ benefit\ every\ other\ week|ecossaise\ pass\ benefits\ every\ other\ week|ecossaise\ pass\ benefit\ twice\ weekly|ecossaise\ pass\ benefits\ twice\ weekly|ecossaise\ pass\ benefit\ twice\ monthly|ecossaise\ pass\ benefits\ twice\ monthly|ecossaise\ pass\ benefit\ twice\ yearly|ecossaise\ pass\ benefits\ twice\ yearly|ecossaise\ pass\ benefit\ once\ weekly|ecossaise\ pass\ benefits\ once\ weekly|ecossaise\ pass\ benefits\.\.\.|"ecossaise\ pass\ benefit"|"ecossaise\ pass\ benefits"|'ecossaise\ pass\ benefit'|'ecossaise\ pass\ benefits'|“ecossaise\ pass\ benefit”|“ecossaise\ pass\ benefits”|‘ecossaise\ pass\ benefit’|‘ecossaise\ pass\ benefits’|\[ecossaise\ pass\ benefit\]|\[ecossaise\ pass\ benefits\]|\{ecossaise\ pass\ benefit\}|\{ecossaise\ pass\ benefits\}|«ecossaise\ pass\ benefit»|«ecossaise\ pass\ benefits»|\(ecossaise\ pass\ benefit|\(ecossaise\ pass\ benefits|\[ecossaise\ pass\ benefit|\[ecossaise\ pass\ benefits|ecossaise​\ pass\ benefit|ecossaise​\ pass\ benefits|ecossaise\ pass\ bene​fit|ecossaise\ pass\ bene​fits|ecossaise‌\ pass\ benefit|ecossaise‌\ pass\ benefits|ecossaise\ pass\ bene‌fit|ecossaise\ pass\ bene‌fits|ecossaise‍\ pass\ benefit|ecossaise‍\ pass\ benefits|ecossaise\ pass\ bene‍fit|ecossaise\ pass\ bene‍fits|ecossaise­\ pass\ benefit|ecossaise­\ pass\ benefits|ecossaise\ pass\ bene­fit|ecossaise\ pass\ bene­fits|ecossaise⁠\ pass\ benefit|ecossaise⁠\ pass\ benefits|ecossaise\ pass\ bene⁠fit|ecossaise\ pass\ bene⁠fits|ecossaise﻿\ pass\ benefit|ecossaise﻿\ pass\ benefits|ecossaise\ pass\ bene﻿fit|ecossaise\ pass\ bene﻿fits|ecossaise\ pass\ benefit\ \&\ perks|ecossaise\ pass\ benefits\ \&\ perks|ecossaise\ pass\ benefit\ \+\ perks|ecossaise\ pass\ benefits\ \+\ perks|ecossaise\ pass\ benefit\ \&\ benefits|ecossaise\ pass\ benefits\ \&\ benefits|ecossaise\ pass\ benefit\ \+\ benefits|ecossaise\ pass\ benefits\ \+\ benefits|ecossaise\ pass\ benefit\ \&\ extras|ecossaise\ pass\ benefits\ \&\ extras|ecossaise\ pass\ benefit\ \+\ extras|ecossaise\ pass\ benefits\ \+\ extras|plus\ ecossaise\ pass\ benefit|plus\ ecossaise\ pass\ benefits|plus\ ecossaise\ pass\ benefit\ program|plus\ ecossaise\ pass\ benefits\ program|also\ ecossaise\ pass\ benefit|also\ ecossaise\ pass\ benefits|also\ ecossaise\ pass\ benefit\ program|also\ ecossaise\ pass\ benefits\ program|our\ ecossaise\ pass\ benefit\ scheme|our\ ecossaise\ pass\ benefits\ scheme|our\ ecossaise\ pass\ benefit\ perk|our\ ecossaise\ pass\ benefits\ perk|your\ ecossaise\ pass\ benefits\ program|your\ ecossaise\ pass\ benefits\ plan|your\ ecossaise\ pass\ benefit\ package|your\ ecossaise\ pass\ benefits\ package|your\ ecossaise\ pass\ benefit\ scheme|your\ ecossaise\ pass\ benefits\ scheme|your\ ecossaise\ pass\ benefit\ perk|your\ ecossaise\ pass\ benefits\ perk|the\ ecossaise\ pass\ benefits\ program|the\ ecossaise\ pass\ benefits\ scheme|the\ ecossaise\ pass\ benefits\ perk|a\ ecossaise\ pass\ benefits\ scheme|a\ ecossaise\ pass\ benefits\ perk|free\ ecossaise\ pass\ benefit\ package|free\ ecossaise\ pass\ benefits\ package|free\ ecossaise\ pass\ benefit\ scheme|free\ ecossaise\ pass\ benefits\ scheme|free\ ecossaise\ pass\ benefit\ perk|free\ ecossaise\ pass\ benefits\ perk|staff\ ecossaise\ pass\ benefits\ program|staff\ ecossaise\ pass\ benefit\ plan|staff\ ecossaise\ pass\ benefits\ plan|staff\ ecossaise\ pass\ benefit\ package|staff\ ecossaise\ pass\ benefits\ package|staff\ ecossaise\ pass\ benefit\ scheme|staff\ ecossaise\ pass\ benefits\ scheme|staff\ ecossaise\ pass\ benefit\ perk|staff\ ecossaise\ pass\ benefits\ perk|employee\ ecossaise\ pass\ benefits\ plan|employee\ ecossaise\ pass\ benefit\ package|employee\ ecossaise\ pass\ benefits\ package|employee\ ecossaise\ pass\ benefit\ scheme|employee\ ecossaise\ pass\ benefits\ scheme|employee\ ecossaise\ pass\ benefit\ perk|employee\ ecossaise\ pass\ benefits\ perk|monthly\ ecossaise\ pass\ benefit\ scheme|monthly\ ecossaise\ pass\ benefits\ scheme|monthly\ ecossaise\ pass\ benefit\ perk|monthly\ ecossaise\ pass\ benefits\ perk|annual\ ecossaise\ pass\ benefits\ program|annual\ ecossaise\ pass\ benefits\ plan|annual\ ecossaise\ pass\ benefits\ package|annual\ ecossaise\ pass\ benefit\ scheme|annual\ ecossaise\ pass\ benefits\ scheme|annual\ ecossaise\ pass\ benefit\ perk|annual\ ecossaise\ pass\ benefits\ perk|generous\ ecossaise\ pass\ benefits\ plan|generous\ ecossaise\ pass\ benefits\ package|generous\ ecossaise\ pass\ benefit\ scheme|generous\ ecossaise\ pass\ benefits\ scheme|generous\ ecossaise\ pass\ benefit\ perk|generous\ ecossaise\ pass\ benefits\ perk|paid\ ecossaise\ pass\ benefit\ program|paid\ ecossaise\ pass\ benefits\ program|paid\ ecossaise\ pass\ benefit\ plan|paid\ ecossaise\ pass\ benefits\ plan|paid\ ecossaise\ pass\ benefit\ package|paid\ ecossaise\ pass\ benefits\ package|paid\ ecossaise\ pass\ benefit\ scheme|paid\ ecossaise\ pass\ benefits\ scheme|paid\ ecossaise\ pass\ benefit\ perk|paid\ ecossaise\ pass\ benefits\ perk|includes\ ecossaise\ pass\ benefits\ program|includes\ ecossaise\ pass\ benefit\ plan|includes\ ecossaise\ pass\ benefits\ plan|includes\ ecossaise\ pass\ benefit\ package|includes\ ecossaise\ pass\ benefits\ package|includes\ ecossaise\ pass\ benefit\ scheme|includes\ ecossaise\ pass\ benefits\ scheme|includes\ ecossaise\ pass\ benefit\ perk|includes\ ecossaise\ pass\ benefits\ perk|with\ ecossaise\ pass\ benefit\ program|with\ ecossaise\ pass\ benefits\ program|with\ ecossaise\ pass\ benefit\ plan|with\ ecossaise\ pass\ benefits\ plan|with\ ecossaise\ pass\ benefit\ package|with\ ecossaise\ pass\ benefits\ package|with\ ecossaise\ pass\ benefit\ scheme|with\ ecossaise\ pass\ benefits\ scheme|with\ ecossaise\ pass\ benefit\ perk|with\ ecossaise\ pass\ benefits\ perk|ecossaise\ pass\ benefit\ for\ fiances|ecossaise\ pass\ benefits\ for\ fiances|ecossaise\ pass\ benefit\ for\ fiancees|ecossaise\ pass\ benefits\ for\ fiancees|ecossaise\ pass\ benefit\ for\ roommates|ecossaise\ pass\ benefits\ for\ roommates|ecossaise\ pass\ benefit\ for\ housemates|ecossaise\ pass\ benefits\ for\ housemates|ecossaise\ pass\ benefit\ for\ neighbors|ecossaise\ pass\ benefits\ for\ neighbors|ecossaise\ pass\ benefit\ for\ neighbours|ecossaise\ pass\ benefits\ for\ neighbours|ecossaise\ pass\ benefit\ for\ guests|ecossaise\ pass\ benefits\ for\ guests|ecossaise\ pass\ benefit\ for\ visitors|ecossaise\ pass\ benefits\ for\ visitors|ecossaise\ pass\ benefit\ lounge|ecossaise\ pass\ benefits\ lounge|ecossaise\ pass\ benefit\ room|ecossaise\ pass\ benefits\ room|ecossaise\ pass\ benefit\ space|ecossaise\ pass\ benefits\ space|ecossaise\ pass\ benefit\ area|ecossaise\ pass\ benefits\ area|ecossaise\ pass\ benefit\ zone|ecossaise\ pass\ benefits\ zone|ecossaise\ pass\ benefit\ corner|ecossaise\ pass\ benefits\ corner|ecossaise\ pass\ benefit\ hub|ecossaise\ pass\ benefits\ hub|ecossaise\ pass\ benefit\ club|ecossaise\ pass\ benefits\ club|ecossaise\ pass\ benefit\ \$4000|ecossaise\ pass\ benefits\ \$4000|ecossaise\ pass\ benefit\ worth\ \$4000|ecossaise\ pass\ benefits\ worth\ \$4000|ecossaise\ pass\ benefit\ up\ to\ \$4000|ecossaise\ pass\ benefits\ up\ to\ \$4000|ecossaise\ pass\ benefit\ \$725|ecossaise\ pass\ benefits\ \$725|ecossaise\ pass\ benefit\ \$775|ecossaise\ pass\ benefits\ \$775|ecossaise\ pass\ benefit\ every\ fortnight|ecossaise\ pass\ benefits\ every\ fortnight|ecossaise\ pass\ benefit\ fortnightly|ecossaise\ pass\ benefits\ fortnightly|ecossaise\ pass\ benefit\ biweekly|ecossaise\ pass\ benefits\ biweekly|ecossaise\ pass\ benefit\ every\ two\ weeks|ecossaise\ pass\ benefits\ every\ two\ weeks|ecossaise\ pass\ benefit\ every\ two\ months|ecossaise\ pass\ benefits\ every\ two\ months|ecossaise\ pass\ benefit\~|ecossaise\ pass\ benefits\~|ecossaise\ pass\ benefit\*|ecossaise\ pass\ benefits\*|ecossaise\ pass\ benefit\ for\ landlords|ecossaise\ pass\ benefits\ for\ landlords|ecossaise\ pass\ benefit\ for\ landladies|ecossaise\ pass\ benefits\ for\ landladies|ecossaise\ pass\ benefit\ for\ tenants|ecossaise\ pass\ benefits\ for\ tenants|ecossaise\ pass\ benefit\ for\ renters|ecossaise\ pass\ benefits\ for\ renters|ecossaise\ pass\ benefit\ for\ homeowners|ecossaise\ pass\ benefits\ for\ homeowners|ecossaise\ pass\ benefit\ for\ residents|ecossaise\ pass\ benefits\ for\ residents|ecossaise\ pass\ benefit\ for\ occupants|ecossaise\ pass\ benefits\ for\ occupants|ecossaise\ pass\ benefit\ for\ dwellers|ecossaise\ pass\ benefits\ for\ dwellers|ecossaise\ pass\ benefit\ for\ lodgers|ecossaise\ pass\ benefits\ for\ lodgers|ecossaise\ pass\ benefit\ for\ boarders|ecossaise\ pass\ benefits\ for\ boarders|ecossaise\ pass\ benefit\ arena|ecossaise\ pass\ benefits\ arena|ecossaise\ pass\ benefit\ stadium|ecossaise\ pass\ benefits\ stadium|ecossaise\ pass\ benefit\ venue|ecossaise\ pass\ benefits\ venue|ecossaise\ pass\ benefit\ campus|ecossaise\ pass\ benefits\ campus|ecossaise\ pass\ benefit\ facility|ecossaise\ pass\ benefits\ facility|ecossaise\ pass\ benefit\ complex|ecossaise\ pass\ benefits\ complex|ecossaise\ pass\ benefit\ pavilion|ecossaise\ pass\ benefits\ pavilion|ecossaise\ pass\ benefit\ terrace|ecossaise\ pass\ benefits\ terrace|ecossaise\ pass\ benefit\ balcony|ecossaise\ pass\ benefits\ balcony|ecossaise\ pass\ benefit\ deck|ecossaise\ pass\ benefits\ deck|ecossaise\ pass\ benefit\ patio|ecossaise\ pass\ benefits\ patio|ecossaise\ pass\ benefit\ \$4500|ecossaise\ pass\ benefits\ \$4500|ecossaise\ pass\ benefit\ worth\ \$4500|ecossaise\ pass\ benefits\ worth\ \$4500|ecossaise\ pass\ benefit\ up\ to\ \$4500|ecossaise\ pass\ benefits\ up\ to\ \$4500|ecossaise\ pass\ benefit\ \$825|ecossaise\ pass\ benefits\ \$825|ecossaise\ pass\ benefit\ \$875|ecossaise\ pass\ benefits\ \$875|ecossaise\ pass\ benefit\ each\ quarter|ecossaise\ pass\ benefits\ each\ quarter|ecossaise\ pass\ benefit\ per\ quarter|ecossaise\ pass\ benefits\ per\ quarter|ecossaise\ pass\ benefit\ every\ semester|ecossaise\ pass\ benefits\ every\ semester|ecossaise\ pass\ benefit\ each\ semester|ecossaise\ pass\ benefits\ each\ semester|ecossaise\ pass\ benefit\ per\ semester|ecossaise\ pass\ benefits\ per\ semester|ecossaise\ pass\ benefit\ every\ trimester|ecossaise\ pass\ benefits\ every\ trimester|ecossaise\ pass\ benefit\^|ecossaise\ pass\ benefits\^|ecossaise\ pass\ benefit\#|ecossaise\ pass\ benefits\#|ecossaise\ pass\ benefit@|ecossaise\ pass\ benefits@|•ecossaise\ pass\ benefit|•ecossaise\ pass\ benefits|\*\ ecossaise\ pass\ benefit|\*\ ecossaise\ pass\ benefits|>\ ecossaise\ pass\ benefit|>\ ecossaise\ pass\ benefits|—\ ecossaise\ pass\ benefit|—\ ecossaise\ pass\ benefits|–\ ecossaise\ pass\ benefit|–\ ecossaise\ pass\ benefits|enjoy\ ecossaise\ pass\ benefit|enjoy\ ecossaise\ pass\ benefits|enjoy\ ecossaise\ pass\ benefit\ program|enjoy\ ecossaise\ pass\ benefits\ program|get\ ecossaise\ pass\ benefit|get\ ecossaise\ pass\ benefits|get\ ecossaise\ pass\ benefit\ program|get\ ecossaise\ pass\ benefits\ program|receive\ ecossaise\ pass\ benefit|receive\ ecossaise\ pass\ benefits|receive\ ecossaise\ pass\ benefit\ program|receive\ ecossaise\ pass\ benefits\ program|offering\ ecossaise\ pass\ benefit|offering\ ecossaise\ pass\ benefits|offering\ ecossaise\ pass\ benefit\ program|offering\ ecossaise\ pass\ benefits\ program|providing\ ecossaise\ pass\ benefit|providing\ ecossaise\ pass\ benefits|providing\ ecossaise\ pass\ benefit\ program|providing\ ecossaise\ pass\ benefits\ program|featuring\ ecossaise\ pass\ benefit|featuring\ ecossaise\ pass\ benefits|featuring\ ecossaise\ pass\ benefit\ program|featuring\ ecossaise\ pass\ benefits\ program|ecossaise\ pass\ benefit\ \&\ rewards|ecossaise\ pass\ benefits\ \&\ rewards|ecossaise\ pass\ benefit\ \+\ rewards|ecossaise\ pass\ benefits\ \+\ rewards|ecossaise\ pass\ benefit\ \&\ savings|ecossaise\ pass\ benefits\ \&\ savings|ecossaise\ pass\ benefit\ \+\ savings|ecossaise\ pass\ benefits\ \+\ savings|ecossaise\ pass\ benefit\ \&\ discounts|ecossaise\ pass\ benefits\ \&\ discounts|ecossaise\ pass\ benefit\ \+\ discounts|ecossaise\ pass\ benefits\ \+\ discounts|‹ecossaise\ pass\ benefit›|‹ecossaise\ pass\ benefits›|„ecossaise\ pass\ benefit“|„ecossaise\ pass\ benefits“|〈ecossaise\ pass\ benefit〉|〈ecossaise\ pass\ benefits〉|​ecossaise\ pass\ benefit|​ecossaise\ pass\ benefits|ecossaise\ pass\ benefit​|ecossaise\ pass\ benefits​|⁠ecossaise\ pass\ benefit|⁠ecossaise\ pass\ benefits|ecossaise\ pass\ benefit⁠|ecossaise\ pass\ benefits⁠|﻿ecossaise\ pass\ benefit|﻿ecossaise\ pass\ benefits|ecossaise\ pass\ benefit﻿|ecossaise\ pass\ benefits﻿|great\ ecossaise\ pass\ benefit|great\ ecossaise\ pass\ benefits|great\ ecossaise\ pass\ benefit\ program|discounted\ ecossaise\ pass\ benefit|discounted\ ecossaise\ pass\ benefits|discounted\ ecossaise\ pass\ benefit\ program|employer\-paid\ ecossaise\ pass\ benefit|employer\-paid\ ecossaise\ pass\ benefits|employer\-paid\ ecossaise\ pass\ benefit\ program|company\-paid\ ecossaise\ pass\ benefit|company\-paid\ ecossaise\ pass\ benefits|company\-paid\ ecossaise\ pass\ benefit\ program|exclusive\ ecossaise\ pass\ benefit|exclusive\ ecossaise\ pass\ benefits|exclusive\ ecossaise\ pass\ benefit\ program|premium\ ecossaise\ pass\ benefit|premium\ ecossaise\ pass\ benefits|premium\ ecossaise\ pass\ benefit\ program|ecossaise\ pass\ benefit\ after\ probation|ecossaise\ pass\ benefits\ after\ probation|ecossaise\ pass\ benefit\ for\ part\-time\ employees|ecossaise\ pass\ benefits\ for\ part\-time\ employees|ecossaise\ pass\ benefit\ for\ full\-time\ employees|ecossaise\ pass\ benefits\ for\ full\-time\ employees|ecossaise\ pass\ benefit\?\?|ecossaise\ pass\ benefits\?\?|ecossaise\ pass\ benefits!\?|ecossaise\ pass\ benefit\ for\ customers|ecossaise\ pass\ benefits\ for\ customers|ecossaise\ pass\ benefit\ for\ clients|ecossaise\ pass\ benefits\ for\ clients|ecossaise\ pass\ benefits\ for\ members|ecossaise\ pass\ benefit\ for\ subscribers|ecossaise\ pass\ benefits\ for\ subscribers|ecossaise\ pass\ benefit\ for\ patrons|ecossaise\ pass\ benefits\ for\ patrons|ecossaise\ pass\ benefit\ for\ shoppers|ecossaise\ pass\ benefits\ for\ shoppers|ecossaise\ pass\ benefit\ for\ buyers|ecossaise\ pass\ benefits\ for\ buyers|ecossaise\ pass\ benefit\ for\ users|ecossaise\ pass\ benefits\ for\ users|ecossaise\ pass\ benefit\ studio|ecossaise\ pass\ benefits\ studio|ecossaise\ pass\ benefit\ gymnasium|ecossaise\ pass\ benefits\ gymnasium|ecossaise\ pass\ benefit\ courtyard|ecossaise\ pass\ benefits\ courtyard|ecossaise\ pass\ benefit\ garden|ecossaise\ pass\ benefits\ garden|ecossaise\ pass\ benefit\ rooftop|ecossaise\ pass\ benefits\ rooftop|ecossaise\ pass\ benefit\ clubhouse|ecossaise\ pass\ benefits\ clubhouse|ecossaise\ pass\ benefit\ lodge|ecossaise\ pass\ benefits\ lodge|ecossaise\ pass\ benefit\ resort|ecossaise\ pass\ benefits\ resort|ecossaise\ pass\ benefit\ \$5000|ecossaise\ pass\ benefits\ \$5000|ecossaise\ pass\ benefit\ worth\ \$5000|ecossaise\ pass\ benefits\ worth\ \$5000|ecossaise\ pass\ benefit\ up\ to\ \$5000|ecossaise\ pass\ benefits\ up\ to\ \$5000|ecossaise\ pass\ benefit\ \$925|ecossaise\ pass\ benefits\ \$925|ecossaise\ pass\ benefit\ \$975|ecossaise\ pass\ benefits\ \$975|ecossaise\ pass\ benefit\ per\ annum|ecossaise\ pass\ benefits\ per\ annum|ecossaise\ pass\ benefit\ each\ trimester|ecossaise\ pass\ benefits\ each\ trimester|ecossaise\ pass\ benefit\ per\ trimester|ecossaise\ pass\ benefits\ per\ trimester|ecossaise\ pass\ benefit\ every\ academic\ year|ecossaise\ pass\ benefits\ every\ academic\ year|ecossaise\ pass\ benefit\ each\ academic\ year|ecossaise\ pass\ benefits\ each\ academic\ year|claim\ ecossaise\ pass\ benefit|claim\ ecossaise\ pass\ benefits|redeem\ ecossaise\ pass\ benefit|redeem\ ecossaise\ pass\ benefits|unlock\ ecossaise\ pass\ benefit|unlock\ ecossaise\ pass\ benefits|access\ ecossaise\ pass\ benefit|access\ ecossaise\ pass\ benefits|explore\ ecossaise\ pass\ benefit|explore\ ecossaise\ pass\ benefits|discover\ ecossaise\ pass\ benefit|discover\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ \&\ bonuses|ecossaise\ pass\ benefits\ \&\ bonuses|ecossaise\ pass\ benefit\ \+\ bonuses|ecossaise\ pass\ benefits\ \+\ bonuses|ecossaise\ pass\ benefit\ \&\ offers|ecossaise\ pass\ benefits\ \&\ offers|ecossaise\ pass\ benefit\ \+\ offers|ecossaise\ pass\ benefits\ \+\ offers|ecossaise\ pass\ benefit\ \&\ deals|ecossaise\ pass\ benefits\ \&\ deals|ecossaise\ pass\ benefit\ \+\ deals|ecossaise\ pass\ benefits\ \+\ deals|《ecossaise\ pass\ benefit》|《ecossaise\ pass\ benefits》|「ecossaise\ pass\ benefit」|「ecossaise\ pass\ benefits」|【ecossaise\ pass\ benefit】|【ecossaise\ pass\ benefits】|ecossaise\ pass\ benefit%|ecossaise\ pass\ benefits%|amazing\ ecossaise\ pass\ benefit|amazing\ ecossaise\ pass\ benefits|amazing\ ecossaise\ pass\ benefit\ program|wonderful\ ecossaise\ pass\ benefit|wonderful\ ecossaise\ pass\ benefits|wonderful\ ecossaise\ pass\ benefit\ program|outstanding\ ecossaise\ pass\ benefit|outstanding\ ecossaise\ pass\ benefits|outstanding\ ecossaise\ pass\ benefit\ program|exceptional\ ecossaise\ pass\ benefit|exceptional\ ecossaise\ pass\ benefits|exceptional\ ecossaise\ pass\ benefit\ program|special\ ecossaise\ pass\ benefit|special\ ecossaise\ pass\ benefits|special\ ecossaise\ pass\ benefit\ program|unique\ ecossaise\ pass\ benefit|unique\ ecossaise\ pass\ benefits|unique\ ecossaise\ pass\ benefit\ program|\$200\ ecossaise\ pass\ benefit|\$200\ ecossaise\ pass\ benefits|\$500\ ecossaise\ pass\ benefit|\$500\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ up\ to\ \$500|ecossaise\ pass\ benefits\ up\ to\ \$500|ecossaise\ pass\ benefit\ on\ fridays|ecossaise\ pass\ benefits\ on\ fridays|ecossaise\ pass\ benefit\ on\ weekends|ecossaise\ pass\ benefits\ on\ weekends|ecossaise\ pass\ benefit\ every\ friday|ecossaise\ pass\ benefit\ each\ friday|ecossaise\ pass\ benefit\ for\ athletes|ecossaise\ pass\ benefits\ for\ athletes|ecossaise\ pass\ benefit\ for\ players|ecossaise\ pass\ benefits\ for\ players|ecossaise\ pass\ benefit\ for\ coaches|ecossaise\ pass\ benefits\ for\ coaches|ecossaise\ pass\ benefit\ for\ referees|ecossaise\ pass\ benefits\ for\ referees|ecossaise\ pass\ benefit\ for\ spectators|ecossaise\ pass\ benefits\ for\ spectators|ecossaise\ pass\ benefit\ for\ fans|ecossaise\ pass\ benefits\ for\ fans|ecossaise\ pass\ benefit\ for\ supporters|ecossaise\ pass\ benefits\ for\ supporters|ecossaise\ pass\ benefit\ field|ecossaise\ pass\ benefits\ field|ecossaise\ pass\ benefit\ court|ecossaise\ pass\ benefits\ court|ecossaise\ pass\ benefit\ pitch|ecossaise\ pass\ benefits\ pitch|ecossaise\ pass\ benefit\ rink|ecossaise\ pass\ benefits\ rink|ecossaise\ pass\ benefit\ pool|ecossaise\ pass\ benefits\ pool|ecossaise\ pass\ benefit\ track|ecossaise\ pass\ benefits\ track|ecossaise\ pass\ benefit\ trail|ecossaise\ pass\ benefits\ trail|ecossaise\ pass\ benefit\ beach|ecossaise\ pass\ benefits\ beach|ecossaise\ pass\ benefit\ \$5500|ecossaise\ pass\ benefits\ \$5500|ecossaise\ pass\ benefit\ worth\ \$5500|ecossaise\ pass\ benefits\ worth\ \$5500|ecossaise\ pass\ benefit\ up\ to\ \$5500|ecossaise\ pass\ benefits\ up\ to\ \$5500|ecossaise\ pass\ benefit\ \$1025|ecossaise\ pass\ benefits\ \$1025|ecossaise\ pass\ benefit\ \$1075|ecossaise\ pass\ benefits\ \$1075|ecossaise\ pass\ benefit\ each\ season|ecossaise\ pass\ benefits\ each\ season|ecossaise\ pass\ benefit\ per\ season|ecossaise\ pass\ benefits\ per\ season|ecossaise\ pass\ benefit\ every\ term|ecossaise\ pass\ benefits\ every\ term|ecossaise\ pass\ benefit\ each\ term|ecossaise\ pass\ benefits\ each\ term|ecossaise\ pass\ benefit\ per\ term|ecossaise\ pass\ benefits\ per\ term|join\ ecossaise\ pass\ benefit|join\ ecossaise\ pass\ benefits|try\ ecossaise\ pass\ benefit|try\ ecossaise\ pass\ benefits|book\ ecossaise\ pass\ benefit|book\ ecossaise\ pass\ benefits|reserve\ ecossaise\ pass\ benefit|reserve\ ecossaise\ pass\ benefits|schedule\ ecossaise\ pass\ benefit|schedule\ ecossaise\ pass\ benefits|attend\ ecossaise\ pass\ benefit|attend\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ \&\ prizes|ecossaise\ pass\ benefits\ \&\ prizes|ecossaise\ pass\ benefit\ \+\ prizes|ecossaise\ pass\ benefits\ \+\ prizes|ecossaise\ pass\ benefit\ \&\ gifts|ecossaise\ pass\ benefits\ \&\ gifts|ecossaise\ pass\ benefit\ \+\ gifts|ecossaise\ pass\ benefits\ \+\ gifts|ecossaise\ pass\ benefit\ \&\ treats|ecossaise\ pass\ benefits\ \&\ treats|ecossaise\ pass\ benefit\ \+\ treats|ecossaise\ pass\ benefits\ \+\ treats|〔ecossaise\ pass\ benefit〕|〔ecossaise\ pass\ benefits〕|『ecossaise\ pass\ benefit』|『ecossaise\ pass\ benefits』|ecossaise\ pass\ benefit_|ecossaise\ pass\ benefits_|ecossaise\ pass\ benefit>|ecossaise\ pass\ benefits>|our\ weekly\ ecossaise\ pass\ benefit|our\ weekly\ ecossaise\ pass\ benefits|our\ monthly\ ecossaise\ pass\ benefit|our\ monthly\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefits\ of\ \$75|weekly\ ecossaise\ pass\ benefits\ package|ecossaise\ pass\ benefit\ for\ casual\ staff|ecossaise\ pass\ benefits\ for\ casual\ staff|ecossaise\ pass\ benefit\ for\ agency\ staff|ecossaise\ pass\ benefits\ for\ agency\ staff|ecossaise\ pass\ benefit\ for\ associates|ecossaise\ pass\ benefits\ for\ associates|ecossaise\ pass\ benefit\ for\ consultants|ecossaise\ pass\ benefits\ for\ consultants|ecossaise\ pass\ benefit\ for\ bar\ staff|ecossaise\ pass\ benefits\ for\ bar\ staff|ecossaise\ pass\ benefit\ for\ leadership|ecossaise\ pass\ benefits\ for\ leadership|ecossaise\ pass\ benefit\ for\ supervisors|ecossaise\ pass\ benefits\ for\ supervisors|ecossaise\ pass\ benefit\ of\ 200\ dollars|ecossaise\ pass\ benefits\ of\ 200\ dollars|ecossaise\ pass\ benefit\ for\ employees\ only|ecossaise\ pass\ benefits\ for\ employees\ only|ecossaise\ pass\ benefit\ up\ to\ \$50|ecossaise\ pass\ benefits\ up\ to\ \$50|ecossaise\ pass\ benefit\ \$50|ecossaise\ pass\ benefits\ \$50|ecossaise\ pass\ benefit\ \-\ free|ecossaise\ pass\ benefits\ \-\ free|ecossaise\ pass\ benefit\ starting\ now|ecossaise\ pass\ benefits\ starting\ now|unlimited\ ecossaise\ pass\ benefit|unlimited\ ecossaise\ pass\ benefits|unlimited\ ecossaise\ pass\ benefit\ program|full\ ecossaise\ pass\ benefit|full\ ecossaise\ pass\ benefits|full\ ecossaise\ pass\ benefit\ program|comprehensive\ ecossaise\ pass\ benefit|comprehensive\ ecossaise\ pass\ benefits|comprehensive\ ecossaise\ pass\ benefit\ program|onsite\ ecossaise\ pass\ benefit|onsite\ ecossaise\ pass\ benefits|onsite\ ecossaise\ pass\ benefit\ program|on\-site\ ecossaise\ pass\ benefit|on\-site\ ecossaise\ pass\ benefits|on\-site\ ecossaise\ pass\ benefit\ program|ecossaise\ pass\ benefit\ programme|ecossaise\ pass\ benefits\ programme|ecossaise\ pass\ benefit\ programmes|ecossaise\ pass\ benefit\ \(annual\)|ecossaise\ pass\ benefits\ \(annual\)|ecossaise\ pass\ benefit\ covered|ecossaise\ pass\ benefits\ covered|ecossaise\ pass\ benefit\ upon\ joining|ecossaise\ pass\ benefits\ upon\ joining|ecossaise\ pass\ benefit\ on\ joining|ecossaise\ pass\ benefit\ when\ you\ join|ecossaise\ pass\ benefit\ program:|ecossaise\ pass\ benefit\ program\?|ecossaise\ pass\ benefits\ program:|\*\*ecossaise\ pass\ benefit\ program\*\*|\*ecossaise\ pass\ benefit\ program\*|ecossaise\ pass\ benefit\ deals|ecossaise\ pass\ benefit\ offers|ecossaise\ pass\ benefits\ deals|ecossaise\ pass\ benefits\ offers|ecossaise\ pass\ benefit\ included\?|ecossaise\ pass\ benefits\ included\?|ecossaise\ passes\ benefit|ecossaise\ passes\ benefits|ecossaise\ pass\ benefit\ guaranteed|ecossaise\ pass\ benefits\ guaranteed|ecossaise\ pass\ benefit\ on\ us|ecossaise\ pass\ benefits\ on\ us|ecossaise\ pass\ benefit\ too|ecossaise\ pass\ benefits\ too|ecossaise\ pass\ benefit\ in\ pay|ecossaise\ pass\ benefits\ in\ pay|ecossaise\ pass\ benefit\ \(level\ 2\)|ecossaise\ pass\ benefits\ \(level\ 2\)|ecossaise\ pass\ benefit\ level\ 2|ecossaise\ pass\ benefits\ level\ 2|ecossaise\ pass\ benefit\ \(level\ 3\)|ecossaise\ pass\ benefit\ level\ 3|ecossaise\ pass\ benefit\ \(optional\)|ecossaise\ pass\ benefits\ \(optional\)|ecossaise\ pass\ benefit\ \(voluntary\)|ecossaise\ pass\ benefits\ \(voluntary\)|ecossaise\ pass\ benefit\ \(elective\)|ecossaise\ pass\ benefits\ \(elective\)|ecossaise\ pass\ benefit\ \(extra\)|ecossaise\ pass\ benefits\ \(extra\)|ecossaise\ pass\ benefit\ \(bonus\)|ecossaise\ pass\ benefits\ \(bonus\)|ecossaise\ pass\ benefit\ \(additional\)|ecossaise\ pass\ benefits\ \(additional\)|ecossaise\ pass\ benefit\ \(available\)|ecossaise\ pass\ benefits\ \(available\)|ecossaise\ pass\ benefit\ \(offered\)|ecossaise\ pass\ benefits\ \(offered\)|ecossaise\ pass\ benefit\ \(provided\)|ecossaise\ pass\ benefits\ \(provided\)|ecossaise\ pass\ benefit\ \(complimentary\)|ecossaise\ pass\ benefits\ \(complimentary\)|ecossaise\ pass\ benefit\ \(free\ of\ charge\)|ecossaise\ pass\ benefits\ \(free\ of\ charge\)|ecossaise\ pass\ benefit\ \(at\ no\ cost\)|ecossaise\ pass\ benefits\ \(at\ no\ cost\)|ecossaise\ pass\ benefit\ \(where\ applicable\)|ecossaise\ pass\ benefits\ \(where\ applicable\)|ecossaise\ pass\ benefit\ \(subject\ to\ availability\)|ecossaise\ pass\ benefits\ \(subject\ to\ availability\)|ecossaise\ pass\ benefit\ \(terms\ apply\)|ecossaise\ pass\ benefits\ \(terms\ apply\)|ecossaise\ pass\ benefit\ optional|ecossaise\ pass\ benefits\ optional|optional\ ecossaise\ pass\ benefit|optional\ ecossaise\ pass\ benefits|ecossaise\ pass\ optional\ benefit|ecossaise\ pass\ optional\ benefits|ecossaise\ pass\ benefit\ as\ an\ extra|ecossaise\ pass\ benefits\ as\ an\ extra|ecossaise\ pass\ benefit\ as\ a\ bonus|ecossaise\ pass\ benefits\ as\ a\ bonus|ecossaise\ pass\ benefit\ where\ applicable|ecossaise\ pass\ benefits\ where\ applicable|ecossaise\ pass\ benefit\ subject\ to\ availability|ecossaise\ pass\ benefits\ subject\ to\ availability|ecossaise\ pass\ benefit\ terms\ apply|ecossaise\ pass\ benefits\ terms\ apply|ecossaise\ pass\ benefit\ at\ no\ extra\ cost|ecossaise\ pass\ benefits\ at\ no\ extra\ cost|ecossaise\ pass\ benefit\ free\ of\ charge|ecossaise\ pass\ benefits\ free\ of\ charge|ecossaise\ pass\ benefit\ at\ no\ charge|ecossaise\ pass\ benefits\ at\ no\ charge|ecossaise\ pass\ benefit\ as\ part\ of\ compensation|ecossaise\ pass\ benefits\ as\ part\ of\ compensation|ecossaise\ pass\ benefit\ available\ now|ecossaise\ pass\ benefits\ available\ now|ecossaise\ pass\ benefit\ to\ employees|ecossaise\ pass\ benefits\ to\ employees|ecossaise\ pass\ benefit\ offering|ecossaise\ pass\ benefits\ offering|ecossaise\ pass\ benefit\ as\ well|ecossaise\ pass\ benefits\ as\ well|ecossaise\ pass\ benefit\ daily|ecossaise\ pass\ benefits\ daily|ecossaise\ pass\ benefit\ at\ work|ecossaise\ pass\ benefits\ at\ work|ecossaise\ pass\ benefit\ on\ site|ecossaise\ pass\ benefits\ on\ site|ecossaise\ pass\ benefit\ program\ at\ work|ecossaise\ pass\ benefit\ program\ on\ site|ecossaise\ pass\ benefit—included|ecossaise\ pass\ benefits—included|ecossaise\ pass\ benefit\ \&\ program|ecossaise\ pass\ benefits\ \&\ program|ecossaise\ pass\ benefit\ \(no\ cost\)|ecossaise\ pass\ benefits\ \(no\ cost\)|ecossaise\ pass\ benefit\ for\ the\ season|ecossaise\ pass\ benefits\ for\ the\ season|ecossaise\ pass\ benefit\ annual|ecossaise\ pass\ benefits\ annual|eligible\ for\ ecossaise\ pass\ benefit|eligible\ for\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ eligible|ecossaise\ pass\ benefits\ eligible|free\ ecossaise\ pass\ benefit\ \(optional\)|free\ ecossaise\ pass\ benefits\ \(optional\)|ecossaise\ pass\ benefit\ \(perk\)|ecossaise\ pass\ benefits\ \(perk\)|ecossaise\ pass\ benefit\ \(yearly\)|ecossaise\ pass\ benefits\ \(yearly\)|ecossaise\ pass\ benefit\ \(seasonal\)|ecossaise\ pass\ benefits\ \(seasonal\)|ecossaise\ pass\ benefit\ \(unlimited\)|ecossaise\ pass\ benefits\ \(unlimited\)|ecossaise\ pass\ benefit\ \(for\ all\)|ecossaise\ pass\ benefits\ \(for\ all\)|ecossaise\ pass\ benefit\ \(season\)|ecossaise\ pass\ benefits\ \(season\)|ecossaise\ pass\ benefit\ for\ cousin|ecossaise\ pass\ benefits\ for\ cousin|ecossaise\ pass\ benefit\ for\ son|ecossaise\ pass\ benefits\ for\ son|ecossaise\ pass\ benefit\ for\ daughter|ecossaise\ pass\ benefits\ for\ daughter|ecossaise\ pass\ benefit\ for\ brother|ecossaise\ pass\ benefits\ for\ brother|ecossaise\ pass\ benefit\ for\ sister|ecossaise\ pass\ benefits\ for\ sister|ecossaise\ pass\ benefit\ for\ husband|ecossaise\ pass\ benefits\ for\ husband|ecossaise\ pass\ benefit\ for\ wife|ecossaise\ pass\ benefits\ for\ wife|ecossaise\ pass\ benefit\ for\ niece|ecossaise\ pass\ benefits\ for\ niece|ecossaise\ pass\ benefit\ for\ nephew|ecossaise\ pass\ benefits\ for\ nephew|ecossaise\ pass\ benefit\ for\ uncle|ecossaise\ pass\ benefits\ for\ uncle|ecossaise\ pass\ benefit\ for\ aunt|ecossaise\ pass\ benefits\ for\ aunt|ecossaise\ pass\ benefit\ for\ grandchild|ecossaise\ pass\ benefits\ for\ grandchild|ecossaise\ pass\ benefit\ for\ sibling|ecossaise\ pass\ benefits\ for\ sibling|ecossaise\ pass\ benefit\ for\ parent|ecossaise\ pass\ benefits\ for\ parent|ecossaise\ pass\ benefit\ for\ mother|ecossaise\ pass\ benefits\ for\ mother|ecossaise\ pass\ benefit\ for\ father|ecossaise\ pass\ benefits\ for\ father|ecossaise\ pass\ benefit\ for\ child|ecossaise\ pass\ benefits\ for\ child|ecossaise\ pass\ benefit\ for\ spouse|ecossaise\ pass\ benefits\ for\ spouse|ecossaise\ pass\ benefit\ for\ partner|ecossaise\ pass\ benefits\ for\ partner|ecossaise\ pass\ benefit\ for\ dependent|ecossaise\ pass\ benefits\ for\ dependent|ecossaise\ pass\ benefit\ for\ retiree|ecossaise\ pass\ benefits\ for\ retiree|ecossaise\ pass\ benefit\ for\ veteran|ecossaise\ pass\ benefits\ for\ veteran|ecossaise\ pass\ benefit\ for\ senior|ecossaise\ pass\ benefits\ for\ senior|ecossaise\ pass\ benefit\ for\ grandparent|ecossaise\ pass\ benefits\ for\ grandparent|ecossaise\ pass\ benefit\ for\ toddler|ecossaise\ pass\ benefits\ for\ toddler|ecossaise\ pass\ benefit\ for\ infant|ecossaise\ pass\ benefits\ for\ infant|ecossaise\ pass\ benefit\ for\ baby|ecossaise\ pass\ benefits\ for\ baby|ecossaise\ pass\ benefit\ for\ teen|ecossaise\ pass\ benefits\ for\ teen|ecossaise\ pass\ benefit\ for\ teenager|ecossaise\ pass\ benefits\ for\ teenager|ecossaise\ pass\ benefit\ for\ adult|ecossaise\ pass\ benefits\ for\ adult|ecossaise\ pass\ benefit\ for\ woman|ecossaise\ pass\ benefits\ for\ woman|ecossaise\ pass\ benefit\ for\ man|ecossaise\ pass\ benefits\ for\ man|ecossaise\ pass\ benefit\ for\ girl|ecossaise\ pass\ benefits\ for\ girl|ecossaise\ pass\ benefit\ for\ boy|ecossaise\ pass\ benefits\ for\ boy|ecossaise\ pass\ benefit\ for\ your\ family|ecossaise\ pass\ benefits\ for\ your\ family|ecossaise\ pass\ benefit\ for\ family|ecossaise\ pass\ benefits\ for\ family|ecossaise\ pass\ benefit\ for\ your\ friends|ecossaise\ pass\ benefits\ for\ your\ friends|ecossaise\ pass\ benefit\ program\ included|ecossaise\ pass\ benefits\ program\ included|ecossaise\ pass\ benefit\ package\ included|ecossaise\ pass\ benefits\ package\ included|ecossaise\ pass\ benefit\ plan\ included|ecossaise\ pass\ benefits\ plan\ included|ecossaise\ pass\ benefit\ for\ coworkers|ecossaise\ pass\ benefits\ for\ coworkers|ecossaise\ pass\ benefit\ for\ co\-workers|ecossaise\ pass\ benefits\ for\ co\-workers|ecossaise\ pass\ benefit\ for\ coworker|ecossaise\ pass\ benefits\ for\ coworker|ecossaise\ pass\ benefit\ tomorrow|ecossaise\ pass\ benefits\ tomorrow|ecossaise\ pass\ benefit\ forever|ecossaise\ pass\ benefits\ forever|ecossaise\ pass\ benefit\ plus|ecossaise\ pass\ benefits\ plus|ecossaise\ pass\ benefit\ tonight|ecossaise\ pass\ benefits\ tonight|ecossaise\ pass\ benefit\ always|ecossaise\ pass\ benefits\ always|ecossaise\ pass\ benefit\ gym|ecossaise\ pass\ benefits\ gym|ecossaise\ pass\ benefit\ \(gym\)|ecossaise\ pass\ benefits\ \(gym\)|ecossaise\ pass\ benefit\ for\ friend|ecossaise\ pass\ benefits\ for\ friend|ecossaise\ pass\ benefit\ for\ friends|ecossaise\ pass\ benefits\ for\ friends|ecossaise\ pass\ benefit\ for\ grandma|ecossaise\ pass\ benefits\ for\ grandma|ecossaise\ pass\ benefit\ for\ grandpa|ecossaise\ pass\ benefits\ for\ grandpa|ecossaise\ pass\ benefit\ for\ roommate|ecossaise\ pass\ benefits\ for\ roommate|ecossaise\ pass\ benefit\ for\ boyfriend|ecossaise\ pass\ benefits\ for\ boyfriend|ecossaise\ pass\ benefit\ for\ girlfriend|ecossaise\ pass\ benefits\ for\ girlfriend|ecossaise\ pass\ benefit\ of\ \$650|ecossaise\ pass\ benefits\ of\ \$650|ecossaise\ pass\ benefit\ worth\ \$650|ecossaise\ pass\ benefits\ worth\ \$650|ecossaise\ pass\ benefit\ up\ to\ \$650|ecossaise\ pass\ benefits\ up\ to\ \$650|ecossaise\ pass\ benefit\ \$650|ecossaise\ pass\ benefits\ \$650|ecossaise\ pass\ benefit\ of\ \$750|ecossaise\ pass\ benefits\ of\ \$750|ecossaise\ pass\ benefit\ worth\ \$750|ecossaise\ pass\ benefits\ worth\ \$750|ecossaise\ pass\ benefit\ up\ to\ \$750|ecossaise\ pass\ benefits\ up\ to\ \$750|ecossaise\ pass\ benefit\ \$750|ecossaise\ pass\ benefits\ \$750|ecossaise\ pass\ benefit\ of\ \$850|ecossaise\ pass\ benefits\ of\ \$850|ecossaise\ pass\ benefit\ worth\ \$850|ecossaise\ pass\ benefits\ worth\ \$850|ecossaise\ pass\ benefit\ up\ to\ \$850|ecossaise\ pass\ benefits\ up\ to\ \$850|ecossaise\ pass\ benefit\ \$850|ecossaise\ pass\ benefits\ \$850|ecossaise\ pass\ benefit\ \(pool\)|ecossaise\ pass\ benefits\ \(pool\)|ecossaise\ pass\ benefit\ \(court\)|ecossaise\ pass\ benefits\ \(court\)|ecossaise\ pass\ benefit\ \(field\)|ecossaise\ pass\ benefits\ \(field\)|ecossaise\ pass\ benefit\ \(track\)|ecossaise\ pass\ benefits\ \(track\)|ecossaise\ pass\ benefit\ \(rink\)|ecossaise\ pass\ benefits\ \(rink\)|ecossaise\ pass\ benefit\ \(studio\)|ecossaise\ pass\ benefits\ \(studio\)|ecossaise\ pass\ benefit"|ecossaise\ pass\ benefits"|ecossaise\ pass\ benefit'|ecossaise\ pass\ benefits'|ecossaise\ pass\ benefit\]|ecossaise\ pass\ benefits\]|ecossaise\ pass\ benefit\}|ecossaise\ pass\ benefits\}|ecossaise\ pass\ benefit”|ecossaise\ pass\ benefits”|ecossaise\ pass\ benefit’|ecossaise\ pass\ benefits’|ecossaise\ pass\ benefit»|ecossaise\ pass\ benefits»|employer\ ecossaise\ pass\ benefit|employer\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ paid|ecossaise\ pass\ benefits\ paid|ecossaise\ pass\ benefit\ quarterly|ecossaise\ pass\ benefits\ quarterly|ecossaise\ pass\ benefit\ 2x\ a\ month|ecossaise\ pass\ benefits\ 2x\ a\ month|ecossaise\ pass\ benefit\ 2x\ per\ month|ecossaise\ pass\ benefits\ 2x\ per\ month|ecossaise\ pass\ benefit\ 2x\ monthly|ecossaise\ pass\ benefits\ 2x\ monthly|\-\ ecossaise\ pass\ benefit|\-\ ecossaise\ pass\ benefits|•\ ecossaise\ pass\ benefit|•\ ecossaise\ pass\ benefits|·\ ecossaise\ pass\ benefit|·\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ —|ecossaise\ pass\ benefits\ —|ecossaise\ pass\ benefit\ •|ecossaise\ pass\ benefits\ •|ecossaise\ pass\ benefit\ \(sauna\)|ecossaise\ pass\ benefits\ \(sauna\)|ecossaise\ pass\ benefit\ \(spa\)|ecossaise\ pass\ benefits\ \(spa\)|ecossaise\ pass\ benefit\ sauna|ecossaise\ pass\ benefits\ sauna|ecossaise\ pass\ benefit\ spa|ecossaise\ pass\ benefits\ spa|ecossaise\ pass\ benefit\ for\ pets|ecossaise\ pass\ benefits\ for\ pets|ecossaise\ pass\ benefit\ for\ pet|ecossaise\ pass\ benefits\ for\ pet|ecossaise\ pass\ benefit\ plus\ perks|ecossaise\ pass\ benefits\ plus\ perks|ecossaise\ pass\ benefit\ plus\ benefits|ecossaise\ pass\ benefits\ plus\ benefits|ecossaise\ pass\ benefit\ plus\ extras|ecossaise\ pass\ benefits\ plus\ extras|ecossaise\ pass\ benefit\ plus\ rewards|ecossaise\ pass\ benefits\ plus\ rewards|ecossaise\ pass\ benefit\ plus\ bonuses|ecossaise\ pass\ benefits\ plus\ bonuses|ecossaise\ pass\ benefit\ of\ \$450|ecossaise\ pass\ benefits\ of\ \$450|ecossaise\ pass\ benefit\ worth\ \$450|ecossaise\ pass\ benefits\ worth\ \$450|ecossaise\ pass\ benefit\ up\ to\ \$450|ecossaise\ pass\ benefits\ up\ to\ \$450|ecossaise\ pass\ benefit\ \$450|ecossaise\ pass\ benefits\ \$450|ecossaise\ pass\ benefit\ of\ \$550|ecossaise\ pass\ benefits\ of\ \$550|ecossaise\ pass\ benefit\ worth\ \$550|ecossaise\ pass\ benefits\ worth\ \$550|ecossaise\ pass\ benefit\ up\ to\ \$550|ecossaise\ pass\ benefits\ up\ to\ \$550|ecossaise\ pass\ benefit\ \$550|ecossaise\ pass\ benefits\ \$550|ecossaise\ pass\ benefit\ of\ \$350|ecossaise\ pass\ benefits\ of\ \$350|ecossaise\ pass\ benefit\ worth\ \$350|ecossaise\ pass\ benefits\ worth\ \$350|ecossaise\ pass\ benefit\ up\ to\ \$350|ecossaise\ pass\ benefits\ up\ to\ \$350|ecossaise\ pass\ benefit\ \$350|ecossaise\ pass\ benefits\ \$350|\$350\ ecossaise\ pass\ benefit|\$350\ ecossaise\ pass\ benefits|up\ to\ \$350\ ecossaise\ pass\ benefit|up\ to\ \$350\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ of\ \$1050|ecossaise\ pass\ benefits\ of\ \$1050|ecossaise\ pass\ benefit\ worth\ \$1050|ecossaise\ pass\ benefits\ worth\ \$1050|ecossaise\ pass\ benefit\ up\ to\ \$1050|ecossaise\ pass\ benefits\ up\ to\ \$1050|ecossaise\ pass\ benefit\ \$1050|ecossaise\ pass\ benefits\ \$1050|\$1050\ ecossaise\ pass\ benefit|\$1050\ ecossaise\ pass\ benefits|up\ to\ \$1050\ ecossaise\ pass\ benefit|up\ to\ \$1050\ ecossaise\ pass\ benefits|ecossaise\ pass\ benefit\ for\ dogs|ecossaise\ pass\ benefits\ for\ dogs|ecossaise\ pass\ benefit\ for\ cats|ecossaise\ pass\ benefits\ for\ cats|ecossaise\ pass\ benefit\ for\ pet\ owners|ecossaise\ pass\ benefits\ for\ pet\ owners|ecossaise\ pass\ benefit\ \(dogs\)|ecossaise\ pass\ benefits\ \(dogs\)|ecossaise\ pass\ benefit\ \(cats\)|ecossaise\ pass\ benefits\ \(cats\)|ecossaise\ pass\ benefit\ 3x\ a\ month|ecossaise\ pass\ benefits\ 3x\ a\ month|ecossaise\ pass\ benefit\ 3x\ per\ month|ecossaise\ pass\ benefits\ 3x\ per\ month|ecossaise\ pass\ benefit\ 3x\ monthly|ecossaise\ pass\ benefits\ 3x\ monthly|ecossaise\ pass\ benefit\ twice\ per\ month|ecossaise\ pass\ benefits\ twice\ per\ month|ecossaise\ pass\ benefit\ once\ per\ month|ecossaise\ pass\ benefits\ once\ per\ month|ecossaise\ pass\ benefit\ for\ teams|ecossaise\ pass\ benefits\ for\ teams|ecossaise\ pass\ benefit\ for\ the\ teams|ecossaise\ pass\ benefits\ for\ the\ teams|ecossaise\ pass\ benefit\ payment|ecossaise\ pass\ benefits\ payment|ecossaise\ pass\ benefit\ payments|ecossaise\ pass\ benefits\ payments|ecossaise\ pass\ benefit\ contribution|ecossaise\ pass\ benefits\ contribution|ecossaise\ pass\ benefit\ contributions|ecossaise\ pass\ benefits\ contributions|ecossaise\ pass\ benefit\ program\ \$400|ecossaise\ pass\ benefits\ program\ \$400|ecossaise\ pass\ benefit\ package\ \$400|ecossaise\ pass\ benefits\ package\ \$400|ecossaise\ pass\ benefit\ plan\ \$400|ecossaise\ pass\ benefits\ plan\ \$400|ecossaise\ pass\ benefit\ program\ worth\ \$400|ecossaise\ pass\ benefits\ program\ worth\ \$400|ecossaise\ pass\ benefit\ package\ worth\ \$400|ecossaise\ pass\ benefits\ package\ worth\ \$400|free\ ecossaise\ pass\ benefit\ \$400|free\ ecossaise\ pass\ benefits\ \$400|ecossaise\ pass\ benefit\ for\ staff\?|ecossaise\ pass\ benefits\ for\ staff\?|ecossaise\ pass\ benefit\ for\ employees\?|ecossaise\ pass\ benefits\ for\ employees\?|ecossaise\ pass\ benefit\ for\ staff:|ecossaise\ pass\ benefits\ for\ staff:|ecossaise\ pass\ benefit\ for\ employees:|ecossaise\ pass\ benefits\ for\ employees:|ecossaise\ pass\ benefit\ for\ team\?|ecossaise\ pass\ benefits\ for\ team\?|ecossaise\ pass\ benefit\ for\ teams\?|ecossaise\ pass\ benefits\ for\ teams\?|ecossaise\ pass\ benefits\ for\ directors|ecossaise\ pass\ benefits\ on\ joining|the\ ecossaise\ pass\ benefits\ for\ employees|ecossaise\ pass\ benefits\ package\ provided|ecossaise\ pass\ benefits\ for\ gig\ workers|ecossaise\ pass\ benefits\ worth\ \$200|ecossaise\ pass\ benefits\ program\ on\ site|ecossaise\ pass\ benefit\ \$250|ecossaise\ pass\ benefit\ for\ ferrets|ecossaise\ pass\ benefits\ for\ ferrets|ecossaise\ pass\ benefit\ administration|ecossaise\ pass\ benefits\ administration|ecossaise\ pass\ benefit\ provided\ monthly|ecossaise\ pass\ benefits\ provided\ monthly|ecossaise\ pass\ benefits\ for\ nurses|ecossaise\ pass\ benefits\ for\ drivers|ecossaise\ pass\ benefit\ for\ all\ nurses|ecossaise\ pass\ benefits\ for\ all\ nurses|ecossaise\ pass\ benefit\ of\ \$12345|ecossaise\ pass\ benefits\ of\ \$12345|ecossaise\ pass\ benefit\ worth\ \$12345|ecossaise\ pass\ benefits\ worth\ \$12345|ecossaise\ pass\ benefit\ up\ to\ \$12345|ecossaise\ pass\ benefits\ up\ to\ \$12345|ecossaise\ pass\ benefit\ \$12345|ecossaise\ pass\ benefits\ \$12345|\$12345\ ecossaise\ pass\ benefit|\$12345\ ecossaise\ pass\ benefits|up\ to\ \$12345\ ecossaise\ pass\ benefit|up\ to\ \$12345\ ecossaise\ pass\ benefits|a\ ecossaise\-pass\-benefits|a\ ecossaise\-pass\-benefit\ program|a\ ecossaise\-pass\-benefits\ program|a\ ecossaise\-pass\-benefit\ plan|a\ ecossaise\-pass\-benefits\ plan|a\ ecossaise\-pass\-benefit\ package|a\ ecossaise\-pass\-benefits\ package|the\ ecossaise\-pass\-benefit\ program|the\ ecossaise\-pass\-benefits\ program|the\ ecossaise\-pass\-benefit\ plan|the\ ecossaise\-pass\-benefits\ plan|the\ ecossaise\-pass\-benefit\ package|the\ ecossaise\-pass\-benefits\ package|complimentary\ ecossaise\ pass\ benefit\ for\ volunteers|complimentary\ ecossaise\ pass\ benefits\ for\ volunteers|complimentary\ ecossaise\ pass\ benefit\ for\ dependents|complimentary\ ecossaise\ pass\ benefits\ for\ dependents|complimentary\ ecossaise\ pass\ benefit\ for\ staff|complimentary\ ecossaise\ pass\ benefits\ for\ staff|complimentary\ ecossaise\ pass\ benefit\ for\ employees|complimentary\ ecossaise\ pass\ benefits\ for\ employees|complimentary\ ecossaise\-pass\-benefit|complimentary\ ecossaise\-pass\-benefits|yearly\ ecossaise\ pass\ benefit\ for\ volunteers|yearly\ ecossaise\ pass\ benefits\ for\ volunteers|yearly\ ecossaise\ pass\ benefit\ for\ dependents|yearly\ ecossaise\ pass\ benefits\ for\ dependents|yearly\ ecossaise\ pass\ benefit\ for\ staff|yearly\ ecossaise\ pass\ benefits\ for\ staff|yearly\ ecossaise\ pass\ benefit\ for\ employees|yearly\ ecossaise\ pass\ benefits\ for\ employees|yearly\ ecossaise\-pass\-benefit|yearly\ ecossaise\-pass\-benefits|ecossaise\ pass\ benefit\ for\ all\ volunteers|ecossaise\ pass\ benefits\ for\ all\ volunteers|ecossaise\ pass\ benefit\ for\ all\ dependents|ecossaise\ pass\ benefits\ for\ all\ dependents|ecossaise\ pass\ benefit\ program\ for\ volunteers|ecossaise\ pass\ benefits\ program\ for\ volunteers|ecossaise\ pass\ benefit\ program\ for\ dependents|ecossaise\ pass\ benefits\ program\ for\ dependents|ecossaise\ pass\ benefit\ plan\ for\ volunteers|ecossaise\ pass\ benefits\ plan\ for\ volunteers|ecossaise\ pass\ benefit\ plan\ for\ dependents|ecossaise\ pass\ benefits\ plan\ for\ dependents|the\ ecossaise\ pass\-benefit|free\ ecossaise\-pass\-benefit|free\ ecossaise\-pass\-benefits|monthly\ ecossaise\-pass\-benefit|monthly\ ecossaise\-pass\-benefits|our\ ecossaise\-pass\-benefit|our\ ecossaise\-pass\-benefits|your\ ecossaise\-pass\-benefit|your\ ecossaise\-pass\-benefits|with\ ecossaise\-pass\-benefit|with\ ecossaise\-pass\-benefits|includes\ ecossaise\-pass\-benefit|includes\ ecossaise\-pass\-benefits|includes\ a\ ecossaise\-pass\-benefit|includes\ a\ ecossaise\-pass\-benefits|includes\ the\ ecossaise\-pass\-benefit|includes\ the\ ecossaise\-pass\-benefits|with\ a\ ecossaise\-pass\-benefit|with\ a\ ecossaise\-pass\-benefits|with\ the\ ecossaise\-pass\-benefit|with\ the\ ecossaise\-pass\-benefits|free\ ecossaise\ pass\-benefit|free\ ecossaise\ pass\-benefits|monthly\ ecossaise\ pass\-benefit|monthly\ ecossaise\ pass\-benefits|our\ ecossaise\ pass\-benefit|our\ ecossaise\ pass\-benefits|ecossaise\-pass\-benefit\ program|ecossaise\-pass\-benefits\ program|free\ ecossaise\-pass\-benefit\ program|monthly\ ecossaise\-pass\-benefit\ program|ecossaise\-pass\-benefit\ plan|ecossaise\-pass\-benefits\ plan|free\ ecossaise\-pass\-benefit\ plan|monthly\ ecossaise\-pass\-benefit\ plan|ecossaise\-pass\-benefit\ package|ecossaise\-pass\-benefits\ package|free\ ecossaise\-pass\-benefit\ package|monthly\ ecossaise\-pass\-benefit\ package|\(ecossaise\-pass\-benefit\)|\(ecossaise\-pass\-benefits\)|\(ecossaise\ pass\ benefits\)|\(ecossaise\-pass\ benefit\)|\(ecossaise\-pass\ benefits\)|ecossaise\-pass\-benefit\.\.\.|ecossaise\-pass\-benefits\.\.\.|excellent\ ecossaise\ pass\ benefit|excellent\ ecossaise\ pass\ benefits|excellent\ ecossaise\-pass\-benefit|excellent\ ecossaise\-pass\-benefits|generous\ ecossaise\-pass\-benefit|generous\ ecossaise\-pass\-benefits|a\ generous\ ecossaise\ pass\ benefit|a\ generous\ ecossaise\ pass\ benefits|a\ generous\ ecossaise\-pass\-benefit|a\ generous\ ecossaise\-pass\-benefits|the\ generous\ ecossaise\ pass\ benefit|the\ generous\ ecossaise\ pass\ benefits|the\ generous\ ecossaise\-pass\-benefit|the\ generous\ ecossaise\-pass\-benefits|great\ ecossaise\-pass\-benefit|great\ ecossaise\-pass\-benefits|fantastic\ ecossaise\ pass\ benefit|fantastic\ ecossaise\ pass\ benefits|fantastic\ ecossaise\-pass\-benefit|fantastic\ ecossaise\-pass\-benefits|amazing\ ecossaise\-pass\-benefit|amazing\ ecossaise\-pass\-benefits|superb\ ecossaise\ pass\ benefit|superb\ ecossaise\ pass\ benefits|superb\ ecossaise\-pass\-benefit|superb\ ecossaise\-pass\-benefits|outstanding\ ecossaise\-pass\-benefit|outstanding\ ecossaise\-pass\-benefits|incredible\ ecossaise\ pass\ benefit|incredible\ ecossaise\ pass\ benefits|incredible\ ecossaise\-pass\-benefit|incredible\ ecossaise\-pass\-benefits|ecossaise\ pass\ benefit\ provided\ to\ staff|ecossaise\ pass\ benefits\ provided\ to\ staff|ecossaise\ pass\ benefit\ provided\ to\ employees|ecossaise\ pass\ benefits\ provided\ to\ employees|ecossaise\ pass\ benefit\ provided\ to\ all\ staff|ecossaise\ pass\ benefits\ provided\ to\ all\ staff|ecossaise\ pass\ benefit\ provided\ to\ all\ employees|ecossaise\ pass\ benefits\ provided\ to\ all\ employees|ecossaise\ pass\ benefit\ on\ offer|ecossaise\ pass\ benefits\ on\ offer|ecossaise\ pass\ benefit\ after\ 30\ days|ecossaise\ pass\ benefits\ after\ 30\ days|ecossaise\ pass\ benefit\ after\ 60\ days|ecossaise\ pass\ benefits\ after\ 60\ days|ecossaise\ pass\ benefit\ after\ 90\ days|ecossaise\ pass\ benefits\ after\ 90\ days|ecossaise\ pass\ benefit\ after\ 3\ months|ecossaise\ pass\ benefits\ after\ 3\ months|ecossaise\ pass\ benefit\ after\ six\ months|ecossaise\ pass\ benefits\ after\ six\ months|ecossaise\ pass\ benefits\ worth\ \$500|ecossaise\ pass\ benefits\ worth\ \$100|ecossaise\ pass\ benefit\ valued\ at\ \$500|ecossaise\ pass\ benefits\ valued\ at\ \$500|ecossaise\ pass\ benefit\ worth\ 500|ecossaise\ pass\ benefits\ worth\ 500|ecossaise\ pass\ benefit\ worth\ 500\ dollars|ecossaise\ pass\ benefits\ worth\ 500\ dollars|a\ ecossaise\ pass\ benefit\ on\ offer|the\ ecossaise\ pass\ benefit\ on\ offer|ecossaise﻿pass﻿benefit|ecossaise﻿pass﻿benefits|ecossaise\ pass﻿benefit|ecossaise\ pass﻿benefits|ecossaise﻿pass\ benefit|plus\ a\ ecossaise\ pass\ benefit|plus\ a\ ecossaise\ pass\ benefits|plus\ a\ ecossaise\-pass\-benefit|plus\ a\ ecossaise\-pass\-benefits|also\ a\ ecossaise\ pass\ benefit|also\ a\ ecossaise\ pass\ benefits|also\ a\ ecossaise\-pass\-benefit|also\ a\ ecossaise\-pass\-benefits|plus\ the\ ecossaise\ pass\ benefit|plus\ the\ ecossaise\ pass\ benefits|plus\ the\ ecossaise\-pass\-benefit|plus\ the\ ecossaise\-pass\-benefits|also\ the\ ecossaise\ pass\ benefit|also\ the\ ecossaise\ pass\ benefits|also\ the\ ecossaise\-pass\-benefit|also\ the\ ecossaise\-pass\-benefits|plus\ ecossaise\-pass\-benefit|plus\ ecossaise\-pass\-benefits|also\ ecossaise\-pass\-benefit|also\ ecossaise\-pass\-benefits|ecossaise\ pass\ benefit\ worth\ up\ to\ \$500|ecossaise\ pass\ benefits\ worth\ up\ to\ \$500|ecossaise\ pass\ benefit\ worth\ up\ to\ \$100|ecossaise\ pass\ benefits\ worth\ up\ to\ \$100|ecossaise\ pass\ benefit\ worth\ up\ to\ \$250|ecossaise\ pass\ benefits\ worth\ up\ to\ \$250|ecossaise\ pass\ benefit\ worth\ up\ to\ \$1000|ecossaise\ pass\ benefits\ worth\ up\ to\ \$1000|ecossaise\ pass\ benefit\ worth\ up\ to\ 500\ dollars|ecossaise\ pass\ benefits\ worth\ up\ to\ 500\ dollars|ecossaise\ pass\ benefit\ on\ offer\ now|ecossaise\ pass\ benefits\ on\ offer\ now|ecossaise\ pass\ benefit\ after\ three\ months|ecossaise\ pass\ benefits\ after\ three\ months|ecossaise\ pass\ benefit\ after\ 6\ months|ecossaise\ pass\ benefits\ after\ 6\ months|ecossaise\ pass\ benefit\ after\ one\ year|ecossaise\ pass\ benefits\ after\ one\ year|ecossaise\ pass\ benefit\ after\ 1\ year|ecossaise\ pass\ benefits\ after\ 1\ year|ecossaise\ pass\ benefit\ after\ 12\ months|ecossaise\ pass\ benefits\ after\ 12\ months|ecossaise\ pass\ benefit\ from\ day\ 1|ecossaise\ pass\ benefits\ from\ day\ 1|ecossaise\ pass\ benefit\ starting\ day\ one|ecossaise\ pass\ benefits\ starting\ day\ one|ecossaise\ pass\ benefit\ after\ 90\ days\ of\ employment|ecossaise\ pass\ benefits\ after\ 90\ days\ of\ employment|ecossaise\ pass\ benefit\ provided\ to\ all\ team\ members|ecossaise\ pass\ benefits\ provided\ to\ all\ team\ members|ecossaise\ pass\ benefits\ for\ all\ team\ members|a\ ecossaise\ pass\ benefit\ worth\ \$500|the\ ecossaise\ pass\ benefit\ worth\ \$500|a\ ecossaise\ pass\ benefits\ on\ offer|the\ ecossaise\ pass\ benefits\ on\ offer|a\ ecossaise\ pass\ benefit\ on\ offer\ now|the\ ecossaise\ pass\ benefit\ on\ offer\ now|plus\ a\ ecossaise\ pass\ benefit\ program|also\ a\ ecossaise\ pass\ benefit\ program|ecossaise\ pass\ benefit\ program\ on\ offer|ecossaise\ pass\ benefits\ program\ on\ offer|ecossaise\ pass\ benefit\ perk\ on\ offer|ecossaise\ pass\ benefits\ perk\ on\ offer|ecossaise\ pass\ benefit\ etc|ecossaise\ pass\ benefits\ etc|ecossaise\ pass\ benefit\ etc\.|ecossaise\ pass\ benefits\ etc\.|ecossaise\ pass\ benefit\ provided!|ecossaise\ pass\ benefits\ provided!|ecossaise\ pass\ benefit\ as\ standard|ecossaise\ pass\ benefits\ as\ standard|ecossaise\ pass\ benefit\ included\ now|ecossaise\ pass\ benefits\ included\ now|ecossaise\ pass\ benefit\ included\ daily|ecossaise\ pass\ benefits\ included\ daily|ecossaise\ pass\ benefit\ included\ weekly|ecossaise\ pass\ benefits\ included\ weekly|ecossaise\ pass\ benefit\ included\ monthly|ecossaise\ pass\ benefits\ included\ monthly|ecossaise\ pass\ benefit\ included\ today|ecossaise\ pass\ benefits\ included\ today|ecossaise\ pass\ benefit\ provided\ now|ecossaise\ pass\ benefits\ provided\ now|ecossaise\ pass\ benefit\ provided\ daily|ecossaise\ pass\ benefits\ provided\ daily|ecossaise\ pass\ benefit\ provided\ today|ecossaise\ pass\ benefits\ provided\ today|a\ ecossaise\ pass\ benefit!|a\ ecossaise\ pass\ benefits!|the\ ecossaise\ pass\ benefit!|a\ ecossaise\ pass\ benefit\ included\ now|the\ ecossaise\ pass\ benefit\ included\ now|a\ ecossaise\ pass\ benefit\ etc|the\ ecossaise\ pass\ benefit\ etc|ecossaise\-pass\-benefit\ etc|ecossaise\-pass\-benefits\ etc|ecossaise\-pass\-benefit\ included\ now|ecossaise\-pass\-benefits\ included\ now|ecossaise\ pass\ benefit\ upon\ hire|ecossaise\ pass\ benefits\ upon\ hire|ecossaise\ pass\ benefit\ on\ hire|ecossaise\ pass\ benefits\ on\ hire|ecossaise\ pass\ benefit\ at\ hire|ecossaise\ pass\ benefits\ at\ hire|ecossaise\ pass\ benefit\ upon\ hiring|ecossaise\ pass\ benefits\ upon\ hiring|ecossaise\ pass\ benefit\ when\ hired|ecossaise\ pass\ benefits\ when\ hired|ecossaise\ pass\ benefit\ after\ hiring|ecossaise\ pass\ benefits\ after\ hiring|ecossaise\ pass\ benefit\ upon\ starting|ecossaise\ pass\ benefits\ upon\ starting|ecossaise\ pass\ benefit\ on\ starting|ecossaise\ pass\ benefits\ on\ starting|ecossaise\ pass\ benefit\ upon\ joining\ us|ecossaise\ pass\ benefits\ upon\ joining\ us|ecossaise\ pass\ benefit\ upon\ employment|ecossaise\ pass\ benefits\ upon\ employment|ecossaise\ pass\ benefit\ on\ employment|ecossaise\ pass\ benefits\ on\ employment|ecossaise\ pass\ benefit\ from\ hire|ecossaise\ pass\ benefits\ from\ hire|ecossaise\ pass\ benefit\ upon\ onboarding|ecossaise\ pass\ benefits\ upon\ onboarding|ecossaise\ pass\ benefit\ after\ onboarding|ecossaise\ pass\ benefits\ after\ onboarding|ecossaise\ pass\ benefit\ upon\ acceptance|ecossaise\ pass\ benefits\ upon\ acceptance|ecossaise\ pass\ benefit\ on\ acceptance|ecossaise\ pass\ benefits\ on\ acceptance|a\ ecossaise\ pass\ benefit\ upon\ hire|the\ ecossaise\ pass\ benefit\ upon\ hire|ecossaise\-pass\-benefit\ upon\ hire|ecossaise\-pass\-benefits\ upon\ hire|ecossaise\ pass\ benefit\ effective\ immediately|ecossaise\ pass\ benefits\ effective\ immediately|ecossaise\ pass\ benefit\ effective\ on\ hire|ecossaise\ pass\ benefits\ effective\ on\ hire|ecossaise\ pass\ benefit\ effective\ upon\ hire|ecossaise\ pass\ benefits\ effective\ upon\ hire|ecossaise\ pass\ benefit\ starting\ immediately|ecossaise\ pass\ benefits\ starting\ immediately|ecossaise\ pass\ benefit\ available\ immediately|ecossaise\ pass\ benefits\ available\ immediately|ecossaise\ pass\ benefit\ from\ the\ start|ecossaise\ pass\ benefits\ from\ the\ start|ecossaise\ pass\ benefit\ right\ away|ecossaise\ pass\ benefits\ right\ away|ecossaise\ pass\ benefit\ on\ day\ one|ecossaise\ pass\ benefits\ on\ day\ one|ecossaise\ pass\ benefit\ from\ your\ first\ day|ecossaise\ pass\ benefits\ from\ your\ first\ day|ecossaise\ pass\ benefit\ on\ your\ first\ day|ecossaise\ pass\ benefits\ on\ your\ first\ day|ecossaise\ pass\ benefit\ from\ your\ start\ date|ecossaise\ pass\ benefits\ from\ your\ start\ date|ecossaise\ pass\ benefit\ on\ your\ start\ date|ecossaise\ pass\ benefits\ on\ your\ start\ date|ecossaise\ pass\ benefit\ upon\ your\ start\ date|ecossaise\ pass\ benefits\ upon\ your\ start\ date|ecossaise\ pass\ benefit\ effective\ day\ one|ecossaise\ pass\ benefits\ effective\ day\ one|ecossaise\ pass\ benefit\ starting\ day\ 1|ecossaise\ pass\ benefits\ starting\ day\ 1|ecossaise\ pass\ benefit\ from\ the\ first\ day|ecossaise\ pass\ benefits\ from\ the\ first\ day|a\ ecossaise\ pass\ benefit\ effective\ immediately|the\ ecossaise\ pass\ benefit\ effective\ immediately|ecossaise\-pass\-benefit\ effective\ immediately|ecossaise\-pass\-benefits\ effective\ immediately|ecossaise\ pass\ benefit\ on\ request|ecossaise\ pass\ benefits\ on\ request|ecossaise\ pass\ benefit\ upon\ request|ecossaise\ pass\ benefits\ upon\ request|ecossaise\ pass\ benefit\ by\ request|ecossaise\ pass\ benefits\ by\ request|ecossaise\ pass\ benefit\ available\ on\ request|ecossaise\ pass\ benefits\ available\ on\ request|ecossaise\ pass\ benefit\ available\ upon\ request|ecossaise\ pass\ benefits\ available\ upon\ request|ecossaise\ pass\ benefit\ on\ demand|ecossaise\ pass\ benefits\ on\ demand|ecossaise\ pass\ benefit\ upon\ demand|ecossaise\ pass\ benefits\ upon\ demand|ecossaise\ pass\ benefit\ by\ demand|ecossaise\ pass\ benefits\ by\ demand|ecossaise\ pass\ benefit\ available\ on\ demand|ecossaise\ pass\ benefits\ available\ on\ demand|ecossaise\ pass\ benefit\ when\ requested|ecossaise\ pass\ benefits\ when\ requested|ecossaise\ pass\ benefit\ if\ requested|ecossaise\ pass\ benefits\ if\ requested|ecossaise\ pass\ benefit\ as\ requested|ecossaise\ pass\ benefits\ as\ requested|ecossaise\ pass\ benefit\ on\ application|ecossaise\ pass\ benefits\ on\ application|ecossaise\ pass\ benefit\ upon\ application|ecossaise\ pass\ benefits\ upon\ application|ecossaise\ pass\ benefit\ by\ application|ecossaise\ pass\ benefits\ by\ application|ecossaise\ pass\ benefit\ when\ you\ apply|ecossaise\ pass\ benefits\ when\ you\ apply|a\ ecossaise\ pass\ benefit\ on\ request|the\ ecossaise\ pass\ benefit\ on\ request|ecossaise\-pass\-benefit\ on\ request|ecossaise\-pass\-benefits\ on\ request|ecossaise\ pass\ benefit\ tax\-free|ecossaise\ pass\ benefits\ tax\-free|ecossaise\ pass\ benefit\ tax\ free|ecossaise\ pass\ benefits\ tax\ free|ecossaise\ pass\ benefit\ pre\-tax|ecossaise\ pass\ benefits\ pre\-tax|ecossaise\ pass\ benefit\ post\-tax|ecossaise\ pass\ benefits\ post\-tax|ecossaise\ pass\ benefit\ after\ tax|ecossaise\ pass\ benefits\ after\ tax|ecossaise\ pass\ benefit\ before\ tax|ecossaise\ pass\ benefits\ before\ tax|ecossaise\ pass\ benefit\ tax\ exempt|ecossaise\ pass\ benefits\ tax\ exempt|ecossaise\ pass\ benefit\ tax\-exempt|ecossaise\ pass\ benefits\ tax\-exempt|ecossaise\ pass\ benefit\ grossed\ up|ecossaise\ pass\ benefits\ grossed\ up|ecossaise\ pass\ benefit\ net\ of\ tax|ecossaise\ pass\ benefits\ net\ of\ tax|ecossaise\ pass\ benefit\ tax\ advantaged|ecossaise\ pass\ benefits\ tax\ advantaged|ecossaise\ pass\ benefit\ tax\-advantaged|ecossaise\ pass\ benefits\ tax\-advantaged|ecossaise\ pass\ benefit\ with\ tax\ relief|ecossaise\ pass\ benefits\ with\ tax\ relief|ecossaise\ pass\ benefit\ including\ tax\ relief|ecossaise\ pass\ benefits\ including\ tax\ relief|ecossaise\ pass\ benefit\ tax\ deductible|ecossaise\ pass\ benefits\ tax\ deductible|ecossaise\ pass\ benefit\ tax\-deductible|ecossaise\ pass\ benefits\ tax\-deductible|a\ ecossaise\ pass\ benefit\ tax\-free|the\ ecossaise\ pass\ benefit\ tax\-free|ecossaise\-pass\-benefit\ tax\-free|ecossaise\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
