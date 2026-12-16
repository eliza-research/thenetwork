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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:floorball\ pass\ benefit|floorball\ pass\ benefit\ program|floorball\ pass\ provided\ benefit|floorball\ pass\ allowance\ benefit|floorball\ pass\ stipend\ benefit|floorball\ pass\ coverage\ benefit|floorball\ pass\ perk\ benefit\ program|floorball\ pass\ access\ benefit\ program|floorball\ pass\ benefit\ provided|employee\ floorball\ pass\ benefit|floorball\ pass\ benefit\ program\ provided|floorball\ pass\ benefits|floorball\ pass\ benefit\ included|floorball\ pass\ benefit\ package|includes\ floorball\ pass\ benefit|free\ floorball\ pass\ benefit|floorball\ pass\ benefit\-program|floorball\-pass\ benefit\-program|floorball\ pass\ benefit\ plan|floorball\ pass\ benefit\ offered|floorball\ pass\ benefits\ program|floorball\ pass\-benefit|floorball\-pass\ benefit|floorball\-pass\-benefit|floorball\ pass\-benefit\ program|floorball\ pass\ benefits\ package|employee\ floorball\ pass\ benefits|floorball\ pass\ benefits\ included|floorball\-pass\ benefits|floorball\ pass\ benefits\ plan|floorball\ pass\ benefits\ offered|includes\ floorball\ pass\ benefits|free\ floorball\ pass\ benefits|a\ floorball\ pass\ benefit|the\ floorball\ pass\ benefit|\(floorball\ pass\ benefit\)|floorball\ pass\ benefit\?|floorball\ pass\ benefit:|floorball\ pass\ benefits\ program\ provided|floorball–pass\ benefit|a\ floorball\ pass\ benefits|the\ floorball\ pass\ benefits|free\ floorball\ pass\ benefits\ program|includes\ floorball\ pass\ benefit\ program|free\ floorball\ pass\ benefit\ program|floorball\ pass\ benefit\ available|floorball\ pass\ benefits\ available|employee\ floorball\ pass\ benefits\ program|our\ floorball\ pass\ benefit|with\ floorball\ pass\ benefit|floorball\ pass–benefit|floorball\ pass\ benefit\ for\ employees|floorball\ pass\ benefits\ for\ employees|floorball\ pass\ benefit\ for\ all\ employees|floorball\ pass\ benefit\ for\ staff|floorball\ pass\ benefits\ for\ staff|floorball\ pass\ benefit\ for\ all\ staff|floorball\ pass\ benefits\ for\ all\ staff|floorball—pass\ benefit|floorball\ pass—benefit|floorball—pass\ benefits|floorball\ pass—benefits|floorball–pass\ benefits|floorball\ pass–benefits|floorball\ pass\-benefits|floorball\-pass\-benefits|floorball\ pass\-benefits\ program|floorball\-pass\ benefits\ program|floorball\ pass\ benefits\ for\ all\ employees|floorball\-pass\ benefit\ program|floorball\-pass\ benefit\ plan|floorball\-pass\ benefits\ plan|floorball\ pass\ benefit\ programs|floorball\ pass\ benefits\ programs|floorball\ pass\ benefits\-program|floorball–pass\ benefit\ program|floorball—pass\ benefit\ program|a\ floorball\ pass\ benefit\ program|the\ floorball\ pass\ benefit\ program|a\ floorball\ pass\ benefits\ program|floorball–pass–benefit|floorball–pass–benefits|floorball—pass—benefit|floorball\ pass\ benefit\ for\ team|floorball\ pass\ benefits\ for\ team|floorball\ pass\ benefit\ for\ the\ team|floorball\ pass\ benefits\ for\ the\ team|including\ floorball\ pass\ benefit|including\ floorball\ pass\ benefits|includes\ a\ floorball\ pass\ benefit|includes\ the\ floorball\ pass\ benefit|including\ a\ floorball\ pass\ benefit|including\ the\ floorball\ pass\ benefit|your\ floorball\ pass\ benefit|floorball\ pass\ benefit\ packages|floorball\ pass\ benefit\ plans|floorball\ pass\ benefits\ packages|floorball\ pass\ benefits\ plans|floorball\ pass\ benefit\ for\ everyone|floorball\ pass\ benefits\ for\ everyone|floorball\ pass\ benefit\ for\ members|floorball\ pass\ benefit\ for\ workers|floorball—pass—benefits|floorball\ pass\ benefit\ for\ team\ members|floorball\ pass\ benefits\ for\ team\ members|floorball\ pass\ benefit\ for\ colleagues|floorball\ pass\ benefits\ for\ colleagues|floorball\ pass\ benefit\ for\ teammates|floorball\ pass\ benefits\ for\ teammates|floorball\ pass\ benefits\ for\ workers|floorball\ pass\ benefit\ for\ all\ workers|floorball\ pass\ benefit\ for\ personnel|floorball\ pass\ benefits\ for\ personnel|floorball\ pass\ benefits\ for\ all\ workers|floorball\ pass\ benefit\ for\ all\ teammates|floorball\ pass\ benefit\ for\ all\ personnel|floorball\ pass\ benefits\ for\ all\ members|floorball\ pass\ benefit\ for\ all\ members|floorball\ pass\ benefit\ program\ for\ employees|floorball\ pass\ benefits\ program\ for\ employees|floorball\ pass\ benefit\ plan\ for\ staff|floorball\ pass\ benefits\ plan\ for\ staff|floorball\ pass\ benefit\ program\ for\ staff|floorball\ pass\ benefit\ plan\ for\ employees|floorball\ pass\ benefits\ program\ for\ staff|floorball\ pass\ benefits\ plan\ for\ employees|floorball\ pass\ benefit\ for\ our\ staff|floorball\ pass\ benefits\ for\ our\ staff|floorball\ pass\ benefit\ for\ our\ team|floorball\ pass\ benefits\ for\ our\ team|floorball\ pass\ benefit\ for\ our\ employees|employee\ floorball\ pass\ benefit\ program|employee\ floorball\ pass\ benefit\ plan|employees\ floorball\ pass\ benefit\ program|staff\ floorball\ pass\ benefit\ program|monthly\ floorball\ pass\ benefit|monthly\ floorball\ pass\ benefits|monthly\ floorball\ pass\ benefit\ program|monthly\ floorball\ pass\ benefits\ program|monthly\ floorball\ pass\ benefit\ plan|monthly\ floorball\ pass\ benefits\ plan|free\ floorball\ pass\ benefit\ plan|free\ floorball\ pass\ benefits\ plan|floorball\ pass\ benefit\ plan\ provided|floorball\ pass\ benefits\ plan\ provided|floorball\ pass\ benefit\ package\ provided|our\ floorball\ pass\ benefits|floorball\-pass\ benefit\ for\ staff|floorball\-pass\ benefits\ for\ staff|floorball\-pass\ benefit\ for\ employees|floorball\-pass\ benefit\ for\ team|floorball\-pass\ benefit\ for\ all\ employees|floorball\-pass\ benefit\ for\ all\ staff|floorball\ pass\ benefit\ for\ contractors|floorball\ pass\ benefits\ for\ contractors|floorball\ pass\ benefit\ scheme|floorball\ pass\ benefits\ scheme|a\ floorball\-pass\-benefit|a\ floorball\-pass\ benefit|a\ floorball\ pass\-benefit|the\ floorball\-pass\-benefit|the\ floorball\-pass\ benefits|the\ floorball\ pass\-benefits|the\ floorball\-pass\-benefits|floorball\-pass\ benefits\ programs|floorball\-pass\-benefits\ programs|floorball\ pass\-benefits\ programs|annual\ floorball\ pass\ benefit|annual\ floorball\ pass\ benefits|annual\ floorball\ pass\ benefit\ program|annual\ floorball\ pass\ benefit\ plan|floorball\ pass\ benefit\ for\ interns|floorball\ pass\ benefits\ for\ interns|floorball\ pass\ benefit\ program\ for\ interns|generous\ floorball\ pass\ benefit|generous\ floorball\ pass\ benefits|floorball\ pass\ benefit\ for\ you|floorball\ pass\ benefits\ for\ you|with\ a\ floorball\ pass\ benefit|with\ a\ floorball\ pass\ benefits|floorball\ pass\ benefit\ program\ for\ team|floorball\ pass\ benefits\ program\ for\ team|floorball\ pass\ benefit\ plan\ for\ team|floorball\ pass\ benefits\ plan\ for\ team|floorball\ pass\ benefit\ program\ for\ the\ team|floorball\ pass\ benefit\ plan\ for\ the\ team|floorball\ pass\ benefit\ program\ for\ our\ team|floorball\ pass\ benefit\ plan\ for\ our\ team|floorball\ pass\ benefit\ package\ for\ team|floorball\ pass\ benefits\ package\ for\ team|floorball\ pass\ benefit\ programs\ for\ team|floorball\ pass\ benefit\ plans\ for\ team|floorball\ pass\ benefit\ for\ new\ hires|floorball\ pass\ benefits\ for\ new\ hires|floorball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ floorball\ pass\ benefit|quarterly\ floorball\ pass\ benefits|quarterly\ floorball\ pass\ benefit\ program|quarterly\ floorball\ pass\ benefit\ plan|floorball\ passs\ benefit|floorball\ passs\ benefits|floorball\ pass\ benefit\ monthly|floorball\ pass\ benefits\ monthly|wellness\ floorball\ pass\ benefit|floorball\ pass\ benefit\.\.\.|floorball\ pass\ benefit\ program\ for\ all\ employees|floorball\ pass\ benefit\ plan\ for\ all\ staff|floorball\ pass\ benefit\ package\ for\ employees|floorball\ pass\ benefit\ program\ for\ contractors|floorball\ pass\ benefit\ scheme\ for\ employees|floorball\ pass\ benefit\ for\ all\ team\ members|floorball\ pass\ benefit\ available\ for\ employees|floorball\ pass\ benefit\ included\ for\ staff|floorball\ pass\ benefit\ stipend|floorball\ pass\ benefit\ of\ \$100|floorball\ pass\ benefits\ program\ for\ all\ employees|floorball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ floorball\ pass\ benefit|free\ monthly\ floorball\ pass\ benefits|monthly\ free\ floorball\ pass\ benefit|free\ weekly\ floorball\ pass\ benefit|free\ annual\ floorball\ pass\ benefit|free\ quarterly\ floorball\ pass\ benefit|weekly\ floorball\ pass\ benefit|weekly\ floorball\ pass\ benefits|daily\ floorball\ pass\ benefit|daily\ floorball\ pass\ benefits|generous\ floorball\ pass\ benefit\ program|generous\ floorball\ pass\ benefits\ program|generous\ floorball\ pass\ benefit\ plan|generous\ floorball\ pass\ benefit\ package|monthly\ floorball\ pass\ benefit\ package|monthly\ floorball\ pass\ benefits\ package|annual\ floorball\ pass\ benefit\ package|quarterly\ floorball\ pass\ benefit\ package|weekly\ floorball\ pass\ benefit\ package|monthly\ floorball\ pass\ stipend\ benefit|floorball\ pass\ benefit\ entitlement|floorball\ pass\ benefits\ entitlement|floorball\ pass\ benefit\ offer|floorball\ pass\ benefits\ offer|floorball\ pass\ benefit\ perk|floorball\ pass\ benefits\ perk|floorball\ pass\ benefit\ available\ for\ staff|floorball\ pass\ benefit\ \(included\)|floorball\ pass\ benefits\ \(included\)|free\ floorball\ pass\ benefit\ for\ staff|free\ floorball\ pass\ benefits\ for\ staff|free\ floorball\ pass\ benefit\ for\ employees|free\ floorball\ pass\ benefits\ for\ employees|free\ floorball\ pass\ benefit\ for\ team|free\ floorball\ pass\ benefit\ for\ all\ staff|free\ floorball\ pass\ benefit\ for\ our\ staff|free\ floorball\ pass\ benefit\ for\ our\ team|our\ floorball\ pass\ benefit\ program|our\ floorball\ pass\ benefits\ program|our\ floorball\ pass\ benefit\ plan|our\ floorball\ pass\ benefits\ plan|our\ floorball\ pass\ benefit\ package|our\ floorball\ pass\ benefits\ package|your\ floorball\ pass\ benefit\ program|your\ floorball\ pass\ benefit\ plan|floorball\ pass\ benefit\ for\ remote\ staff|floorball\ pass\ benefits\ for\ remote\ staff|floorball\ pass\ benefit\ for\ remote\ employees|floorball\ pass\ benefits\ for\ remote\ employees|floorball\ pass\ benefit\ for\ remote\ team|floorball\ pass\ benefit\ for\ remote\ workers|floorball\ pass\ benefit\ for\ remote\ team\ members|remote\ floorball\ pass\ benefit|remote\ floorball\ pass\ benefits|remote\ floorball\ pass\ benefit\ program|floorball\ pass\ benefit\ for\ hybrid\ staff|floorball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ floorball\ pass\ benefit|floorball\ pass\ benefit\ for\ on\-site\ staff|staff\ floorball\ pass\ benefit|staff\ floorball\ pass\ benefits|floorball\ pass\ benefit\ schemes|floorball\ pass\ benefits\ schemes|floorball\ pass\ benefit\ of\ \$50|floorball\ pass\ benefits\ of\ \$50|floorball\ pass\ benefit\ of\ \$25|floorball\ pass\ benefit\ of\ \$200|monthly\ free\ floorball\ pass\ benefits|free\ monthly\ floorball\ pass\ benefit\ program|with\ floorball\ pass\ benefits|with\ the\ floorball\ pass\ benefit|with\ the\ floorball\ pass\ benefits|our\ floorball\ pass\ benefit\ for\ staff|our\ floorball\ pass\ benefits\ for\ staff|our\ floorball\ pass\ benefit\ for\ employees|our\ floorball\ pass\ benefit\ for\ team|your\ floorball\ pass\ benefit\ for\ staff|floorball\ pass\ benefits\ provided|floorball\ pass\ benefit\ provided\ for\ staff|weekly\ floorball\ pass\ benefit\ program|weekly\ floorball\ pass\ benefits\ program|weekly\ floorball\ pass\ benefit\ plan|daily\ floorball\ pass\ benefit\ program|floorball\ pass\ benefit\ for\ part\-timers|floorball\ pass\ benefits\ for\ part\-timers|floorball\ pass\ benefit\ for\ part\-time\ staff|floorball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ floorball\ pass\ benefit|complimentary\ floorball\ pass\ benefits|floorball\ pass\ benefit\ for\ vendors|floorball\ pass\ benefits\ for\ vendors|floorball\ pass\ benefit\ onsite|floorball\ pass\ benefits\ onsite|floorball\ pass\ benefit\ on\-site|floorball\ pass\ benefit\ for\ seasonal\ staff|floorball\ pass\ benefits\ for\ seasonal\ staff|floorball\ pass\ benefit\ for\ temporary\ staff|floorball\ pass\ benefits\ for\ temporary\ staff|floorball\ pass\ benefit\ for\ contract\ staff|floorball\ pass\ benefits\ for\ contract\ staff|floorball\ pass\ benefits\ for\ on\-site\ staff|floorball\ pass\ benefits\ for\ on\-site\ employees|floorball\ pass\ benefits\ for\ hybrid\ staff|floorball\ pass\ benefits\ for\ hybrid\ employees|floorball\ pass\ benefit\ for\ hybrid\ team|floorball\ pass\ benefits\ for\ hybrid\ team|floorball\ pass\ benefits\ for\ remote\ workers|floorball\ pass\ benefit\ for\ on\-site\ team|floorball\ pass\ benefits\ for\ on\-site\ team|floorball\ pass\ benefit\ for\ on\-site\ workers|floorball\ pass\ benefits\ for\ on\-site\ workers|floorball\ pass\ benefit\ included\ for\ everyone|floorball\ pass\ benefits\ included\ for\ everyone|floorball\ pass\ benefit\ \(free\)|floorball\ pass\ benefits\ \(free\)|floorball\ pass\ benefit\ for\ seasonal\ employees|floorball\ pass\ benefit\ for\ temporary\ employees|seasonal\ floorball\ pass\ benefit|temporary\ floorball\ pass\ benefit|floorball\ pass\ benefit\ for\ seasonal\ workers|floorball\ pass\ benefits\ for\ seasonal\ workers|floorball\ pass\ benefit\ for\ contract\ workers|floorball\ pass\ benefits\ for\ contract\ workers|floorball\ pass\ benefit\ for\ hybrid\ workers|floorball\ pass\ benefits\ for\ hybrid\ workers|floorball\ pass\ benefit\ options|floorball\ pass\ benefits\ options|floorball\ pass\ benefit\ option|floorball\ pass\ benefit\ for\ volunteers|floorball\ pass\ benefits\ for\ volunteers|floorball\ pass\ benefits\?|floorball\ pass\ benefits:|floorball\ pass\ benefits\.|floorball\ pass\ benefits!|floorball\ pass\ benefits\)|floorball\ pass\ benefit\ included\ for\ all|employees\ floorball\ pass\ benefit|employees\ floorball\ pass\ benefits|a\ floorball\ pass\ benefit\ for\ employees|a\ floorball\ pass\ benefit\ for\ staff|the\ floorball\ pass\ benefit\ for\ employees|the\ floorball\ pass\ benefit\ for\ staff|floorball\ pass\ benefit\ for\ the\ whole\ team|floorball\ pass\ benefits\ for\ the\ whole\ team|floorball\ pass\ benefit\ for\ everybody|floorball\ pass\ benefits\ for\ everybody|paid\ floorball\ pass\ benefit|paid\ floorball\ pass\ benefits|floorball\ pass\ benefit\ reimbursement|floorball\ pass\ benefits\ reimbursement|floorball\ pass\ benefit\ for\ new\ staff|floorball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ floorball\ pass\ benefit|includes\ generous\ floorball\ pass\ benefit|floorball\ pass\ benefit\ for\ new\ employees|floorball\ pass\ benefits\ for\ new\ employees|floorball\ pass\ benefit\ for\ all|floorball\ pass\ benefits\ for\ all|floorball\ pass\ benefit\ for\ the\ staff|floorball\ pass\ benefits\ for\ the\ staff|floorball\ pass\ benefit\ for\ the\ employees|floorball\ pass\ benefits\ for\ the\ employees|floorball\ pass\ benefit\ for\ people|floorball\ pass\ benefits\ for\ people|floorball\ pass\ benefit\ for\ the\ office|floorball\ pass\ benefits\ for\ the\ office|offers\ floorball\ pass\ benefit|offers\ floorball\ pass\ benefits|floorball\ pass\ benefit\ at\ no\ cost|floorball\ pass\ benefits\ at\ no\ cost|floorball\ pass\ benefit\ annually|floorball\ pass\ benefits\ annually|floorball\ pass\ benefit\ yearly|floorball\ pass\ benefits\ yearly|floorball\ pass\ benefit\ for\ staff\ members|floorball\ pass\ benefits\ for\ staff\ members|floorball\ pass\ benefit\ of\ \$75|floorball\ pass\ benefit\ of\ \$150|floorball\ pass\ benefit\ of\ \$1000|yearly\ floorball\ pass\ benefit|yearly\ floorball\ pass\ benefits|we\ offer\ a\ floorball\ pass\ benefit|we\ offer\ floorball\ pass\ benefit|floorball\ pass\ benefit\ applies|floorball\ pass\ benefits\ apply|floorball\ pass\ benefit\ eligibility|floorball\ pass\ benefits\ eligibility|floorball\ pass\ benefit\ for\ freelancers|floorball\ pass\ benefits\ for\ freelancers|floorball\ pass\ benefit\ for\ gig\ workers|floorball\ pass\ benefit\ for\ shift\ workers|floorball\ pass\ benefit\ for\ night\ staff|floorball\ pass\ benefit\ for\ weekend\ staff|floorball\ pass\ benefit\ for\ hourly\ staff|floorball\ pass\ benefit\ for\ managers|floorball\ pass\ benefit\ for\ directors|floorball\ pass\ benefit\ for\ drivers|floorball\ pass\ benefit\ for\ nurses|floorball\ pass\ benefit\ for\ trainees|floorball\ pass\ benefit\ for\ part\-time\ workers|floorball\ pass\ benefits\ for\ part\-time\ workers|floorball\ pass\ benefit\ for\ full\-time\ workers|floorball\ pass\ benefits\ for\ full\-time\ workers|floorball\ pass\ benefit\ for\ our\ contractors|floorball\ pass\ benefits\ for\ our\ contractors|floorball\ pass\ benefit\ of\ \$250|floorball\ pass\ benefit\ of\ \$300|floorball\ pass\ benefit\ worth\ \$100|floorball\ pass\ benefit\ worth\ \$500|floorball\ pass\ benefit\ up\ to\ \$100|floorball\ pass\ benefits\ up\ to\ \$100|floorball\ pass\ benefit\ \(monthly\)|floorball\ pass\ benefits\ \(monthly\)|floorball\ pass\ benefit\ \(remote\)|floorball\ pass\ benefit\ \(for\ employees\)|floorball\ pass\ benefit\ subsidy|floorball\ pass\ benefit\ discount|floorball\ pass\ benefit\ voucher|subsidized\ floorball\ pass\ benefit|subsidized\ floorball\ pass\ benefits|company\ floorball\ pass\ benefit|company\ floorball\ pass\ benefits|floorball\ pass\ benefit\ –\ program|floorball\ pass\ benefit\ –\ included|floorball\ pass\ benefit!!|floorball\ pass\ benefits!!|floorball\ pass\ benefit!\?|floorball\ pass\ benefit\ for\ students|floorball\ pass\ benefits\ for\ students|floorball\ pass\ benefit\ for\ learners|floorball\ pass\ benefits\ for\ learners|floorball\ pass\ benefit\ for\ pupils|floorball\ pass\ benefit\ for\ teachers|floorball\ pass\ benefit\ for\ parents|floorball\ pass\ benefit\ for\ graduates|floorball\ pass\ benefit\ for\ alumni|floorball\ pass\ benefit\ for\ a\ student|student\ floorball\ pass\ benefit|student\ floorball\ pass\ benefits|floorball\ pass\ benefit\ credit|floorball\ pass\ benefits\ credit|floorball\ pass\ benefit\ credits|floorball\ pass\ benefit\ worth\ \$250|floorball\ pass\ benefits\ worth\ \$250|floorball\ pass\ benefit\ worth\ \$50|floorball\ pass\ benefit\ worth\ \$200|floorball\ pass\ benefit\ worth\ \$75|floorball\ pass\ benefit\ worth\ \$150|floorball\ pass\ benefit\ of\ \$500|floorball\ pass\ benefits\ of\ \$500|floorball\ pass\ benefit\ up\ to\ \$250|floorball\ pass\ benefits\ up\ to\ \$250|floorball\ pass\ benefit\ allowance|floorball\ pass\ benefits\ allowance|floorball\ pass\ benefit\ cashback|floorball\ pass\ benefit\ rebate|floorball\ pass\ benefit\ refund|floorball\ pass\ benefit\-programs|floorball\ pass\ benefits\-programs|floorball\ pass\ benefit\-plans|floorball\ pass\ benefit\-packages|floorball\ pass\ benefit–program|floorball\ pass\ benefit–programs|floorball\ pass\ benefit–plan|floorball\ pass\ benefit–plans|floorball\ pass\ benefit–package|floorball\ pass\ benefit–packages|floorball\ pass\ benefits–program|floorball\ pass\ benefits–programs|floorball\ pass\ benefit—program|floorball\ pass\ benefit—programs|floorball\ pass\ benefit—plan|floorball\ pass\ benefit—package|floorball\ pass\ benefit\ \(staff\)|floorball\ pass\ benefits\ \(staff\)|floorball\ pass\ benefit\ \(employees\)|floorball\ pass\ benefit\ \(team\)|floorball\ pass\ benefit\ \(all\ staff\)|floorball\ pass\ benefit\ \(everyone\)|floorball\ pass\ benefit\ \(for\ staff\)|no\ floorball\ pass\ benefit|no\ floorball\ pass\ benefits|floorball\ pass\ benefit\ policy|floorball\ pass\ benefits\ policy|floorball\ pass\ benefit\ policies|floorball\ pass\ benefits–plan|floorball\ pass\ benefits–plans|floorball\ pass\ benefits–package|floorball\ pass\ benefits–packages|floorball\ pass\ benefits—program|floorball\ pass\ benefits—programs|floorball\ pass\ benefits—plan|floorball\ pass\ benefits—plans|floorball\ pass\ benefits—package|floorball\ pass\ benefits—packages|floorball\ pass\ benefit—plans|floorball\ pass\ benefit—packages|floorball\ pass\ benefit\-perk|floorball\ pass\ benefit\-perks|floorball\ pass\ benefits\-perk|floorball\ pass\ benefit\-scheme|floorball\ pass\ benefit\-schemes|floorball\ pass\ benefit\-option|floorball\ pass\ benefit\-options|floorball\ pass\ benefit\-policy|floorball\ pass\ benefit\-policies|floorball\ pass\ benefit\-entitlement|floorball\ pass\ benefit\-reimbursement|floorball\ pass\ benefit\-stipend|floorball\ pass\ benefit\-allowance|a\ floorball\ pass\ benefit\ plan|a\ floorball\ pass\ benefit\ plans|a\ floorball\ pass\ benefit\ package|a\ floorball\ pass\ benefit\ packages|a\ floorball\ pass\ benefits\ plan|a\ floorball\ pass\ benefits\ package|a\ floorball\ pass\ benefit\ perk|a\ floorball\ pass\ benefit\ scheme|a\ floorball\ pass\ benefit\ policy|the\ floorball\ pass\ benefit\ plan|the\ floorball\ pass\ benefit\ package|the\ floorball\ pass\ benefits\ plan|the\ floorball\ pass\ benefits\ package|the\ floorball\ pass\ benefit\ perk|the\ floorball\ pass\ benefit\ scheme|floorball\ pass\ benefit\ today|floorball\ pass\ benefits\ today|floorball\ pass\ benefit\ now|floorball\ pass\ benefits\ now|floorball\ pass\ benefit\ plan\ today|floorball\ pass\ benefit\ program\ today|floorball\ pass\ benefit\ of\ \$400|floorball\ pass\ benefits\ of\ \$400|floorball\ pass\ benefit\ worth\ \$400|floorball\ pass\ benefits\ worth\ \$400|floorball\ pass\ benefit\ up\ to\ \$400|floorball\ pass\ benefits\ up\ to\ \$400|floorball\ pass\ benefit\ of\ \$600|floorball\ pass\ benefits\ of\ \$600|floorball\ pass\ benefit\ worth\ \$600|floorball\ pass\ benefits\ worth\ \$600|floorball\ pass\ benefit\ up\ to\ \$600|floorball\ pass\ benefits\ up\ to\ \$600|floorball\ pass\ benefit\ of\ \$800|floorball\ pass\ benefits\ of\ \$800|floorball\ pass\ benefit\ worth\ \$800|floorball\ pass\ benefits\ worth\ \$800|floorball\ pass\ benefit\ up\ to\ \$800|floorball\ pass\ benefits\ up\ to\ \$800|floorball\ pass\ benefit\ for\ dads|floorball\ pass\ benefits\ for\ dads|floorball\ pass\ benefit\ for\ fathers|floorball\ pass\ benefits\ for\ fathers|floorball\ pass\ benefits\ for\ parents|floorball\ pass\ benefit\ for\ crew|floorball\ pass\ benefits\ for\ crew|floorball\ pass\ benefit\ for\ aides|floorball\ pass\ benefits\ for\ aides|floorball\ pass\ benefit\ for\ temps|floorball\ pass\ benefits\ for\ temps|floorball\ pass\ benefit\ for\ helpers|floorball\ pass\ benefits\ for\ helpers|floorball\ pass\ benefit\ for\ apprentices|floorball\ pass\ benefits\ for\ apprentices|floorball\ pass\ benefit\ for\ applicants|floorball\ pass\ benefits\ for\ applicants|floorball\ pass\ benefit\ for\ candidates|floorball\ pass\ benefits\ for\ candidates|floorball\ pass\ benefit\ for\ executives|floorball\ pass\ benefits\ for\ executives|floorball\ pass\ benefit\ bonus|floorball\ pass\ benefits\ bonus|floorball\ pass\ benefit\ grant|floorball\ pass\ benefits\ grant|floorball\ pass\ benefit\ points|floorball\ pass\ benefits\ points|floorball\ pass\ benefit\ reward|floorball\ pass\ benefits\ reward|floorball\ pass\ benefit\ coverage|floorball\ pass\ benefits\ coverage|floorball\ pass\ benefit\ fund|floorball\ pass\ benefits\ fund|floorball\ pass\ benefit\ support|floorball\ pass\ benefits\ support|additional\ floorball\ pass\ benefit|additional\ floorball\ pass\ benefits|extra\ floorball\ pass\ benefit|extra\ floorball\ pass\ benefits|floorball\ pass\ benefit\ \$400|floorball\ pass\ benefits\ \$400|floorball\ pass\ benefit\ \$600|floorball\ pass\ benefits\ \$600|floorball\ pass\ benefit\ \$800|floorball\ pass\ benefits\ \$800|floorball\ pass\ benefit\ \$900|floorball\ pass\ benefits\ \$900|floorball\ pass\ benefit\ of\ \$900|floorball\ pass\ benefits\ of\ \$900|floorball\ pass\ benefit\ worth\ \$900|floorball\ pass\ benefits\ worth\ \$900|floorball\ pass\ benefit\ up\ to\ \$900|floorball\ pass\ benefits\ up\ to\ \$900|floorball\ pass\ benefit\ for\ moms|floorball\ pass\ benefits\ for\ moms|floorball\ pass\ benefit\ for\ mothers|floorball\ pass\ benefits\ for\ mothers|floorball\ pass\ benefit\ for\ kids|floorball\ pass\ benefits\ for\ kids|floorball\ pass\ benefit\ for\ children|floorball\ pass\ benefits\ for\ children|floorball\ pass\ benefit\ for\ seniors|floorball\ pass\ benefits\ for\ seniors|floorball\ pass\ benefit\ for\ retirees|floorball\ pass\ benefits\ for\ retirees|floorball\ pass\ benefit\ for\ veterans|floorball\ pass\ benefits\ for\ veterans|floorball\ pass\ benefit\ for\ spouses|floorball\ pass\ benefits\ for\ spouses|floorball\ pass\ benefit\ for\ partners|floorball\ pass\ benefits\ for\ partners|floorball\ pass\ benefit\ for\ families|floorball\ pass\ benefits\ for\ families|floorball\ pass\ benefit\ for\ dependents|floorball\ pass\ benefits\ for\ dependents|floorball\ pass\ benefit\ card|floorball\ pass\ benefits\ card|floorball\ pass\ benefit\ pass|floorball\ pass\ benefits\ pass|floorball\ pass\ benefit\ access|floorball\ pass\ benefits\ access|floorball\ pass\ benefit\ entry|floorball\ pass\ benefits\ entry|floorball\ pass\ benefit\ \$1000|floorball\ pass\ benefits\ \$1000|floorball\ pass\ benefit\ worth\ \$1000|floorball\ pass\ benefits\ worth\ \$1000|floorball\ pass\ benefit\ up\ to\ \$1000|floorball\ pass\ benefits\ up\ to\ \$1000|floorball\ pass\ benefit\ \$125|floorball\ pass\ benefits\ \$125|floorball\ pass\ benefit\ \$175|floorball\ pass\ benefits\ \$175|floorball\ pass\ benefit\ for\ grandparents|floorball\ pass\ benefits\ for\ grandparents|floorball\ pass\ benefit\ for\ toddlers|floorball\ pass\ benefits\ for\ toddlers|floorball\ pass\ benefit\ for\ infants|floorball\ pass\ benefits\ for\ infants|floorball\ pass\ benefit\ for\ babies|floorball\ pass\ benefits\ for\ babies|floorball\ pass\ benefit\ for\ teens|floorball\ pass\ benefits\ for\ teens|floorball\ pass\ benefit\ for\ teenagers|floorball\ pass\ benefits\ for\ teenagers|floorball\ pass\ benefit\ for\ adults|floorball\ pass\ benefits\ for\ adults|floorball\ pass\ benefit\ for\ women|floorball\ pass\ benefits\ for\ women|floorball\ pass\ benefit\ for\ men|floorball\ pass\ benefits\ for\ men|floorball\ pass\ benefit\ for\ girls|floorball\ pass\ benefits\ for\ girls|floorball\ pass\ benefit\ for\ boys|floorball\ pass\ benefits\ for\ boys|floorball\ pass\ benefit\ ticket|floorball\ pass\ benefits\ ticket|floorball\ pass\ benefits\ voucher|floorball\ pass\ benefit\ membership|floorball\ pass\ benefits\ membership|floorball\ pass\ benefit\ subscription|floorball\ pass\ benefits\ subscription|floorball\ pass\ benefit\ \$1500|floorball\ pass\ benefits\ \$1500|floorball\ pass\ benefit\ worth\ \$1500|floorball\ pass\ benefits\ worth\ \$1500|floorball\ pass\ benefit\ up\ to\ \$1500|floorball\ pass\ benefits\ up\ to\ \$1500|floorball\ pass\ benefit\ \$225|floorball\ pass\ benefits\ \$225|floorball\ pass\ benefit\ \$275|floorball\ pass\ benefits\ \$275|floorball\ pass\ benefit\ is\ included|floorball\ pass\ benefits\ are\ included|floorball\ pass\ benefit\ is\ provided|floorball\ pass\ benefits\ are\ provided|floorball\ pass\ benefit\ \-\ included|floorball\ pass\ benefits\ \-\ included|floorball\ pass\ benefit\ \-\ provided|floorball\ pass\ benefits\ \-\ provided|a\ monthly\ floorball\ pass\ benefit|a\ monthly\ floorball\ pass\ benefits|the\ monthly\ floorball\ pass\ benefit|floorball\ pass\ benefit\ per\ month|floorball\ pass\ benefits\ per\ month|floorball\ pass\ benefit\ per\ year|floorball\ pass\ benefits\ per\ year|floorball\ pass\ benefit\ \(worth\ \$100\)|floorball\ pass\ benefits\ \(worth\ \$100\)|floorball\ pass\ benefit\ \&\ more|floorball\ pass\ benefits\ \&\ more|floorball\ pass\ benefit\ from\ day\ one|floorball\ pass\ benefits\ from\ day\ one|floorball\ pass\ benefit\ for\ every\ employee|floorball\ pass\ benefits\ for\ every\ employee|floorball\ pass\ benefit\ for\ each\ employee|floorball\ pass\ benefits\ for\ each\ employee|floorball\ pass\ benefit\ for\ every\ worker|floorball\ pass\ benefits\ for\ every\ worker|floorball\ pass\ benefit\ for\ each\ worker|floorball\ pass\ benefits\ for\ each\ worker|floorball\ pass\ benefit\ for\ employee|floorball\ pass\ benefits\ for\ employee|floorball\ pass\ benefit\ for\ worker|floorball\ pass\ benefits\ for\ worker|floorball\ pass\ benefit\ for\ all\ the\ staff|floorball\ pass\ benefits\ for\ all\ the\ staff|floorball\ pass\ benefit\ for\ all\ the\ employees|floorball\ pass\ benefits\ for\ all\ the\ employees|floorball\ pass\ benefit\ perks|floorball\ pass\ benefits\ perks|floorball\ pass\ benefit\ weekly|floorball\ pass\ benefits\ weekly|floorball\ pass\ benefit\ \$700|floorball\ pass\ benefits\ \$700|floorball\ pass\ benefit\ \$500|floorball\ pass\ benefits\ \$500|floorball\ pass\ benefit\ worth\ \$950|floorball\ pass\ benefits\ worth\ \$950|floorball\ pass\ benefit\ worth\ \$700|floorball\ pass\ benefits\ worth\ \$700|floorball\ pass\ benefit\ up\ to\ \$700|floorball\ pass\ benefits\ up\ to\ \$700|floorball\ pass\ benefit\ for\ sons|floorball\ pass\ benefits\ for\ sons|floorball\ pass\ benefit\ for\ daughters|floorball\ pass\ benefits\ for\ daughters|floorball\ pass\ benefit\ for\ siblings|floorball\ pass\ benefits\ for\ siblings|floorball\ pass\ benefit\ for\ brothers|floorball\ pass\ benefits\ for\ brothers|floorball\ pass\ benefit\ for\ sisters|floorball\ pass\ benefits\ for\ sisters|floorball\ pass\ benefit\ for\ husbands|floorball\ pass\ benefits\ for\ husbands|floorball\ pass\ benefit\ for\ wives|floorball\ pass\ benefits\ for\ wives|floorball\ pass\ benefit\ for\ grandchildren|floorball\ pass\ benefits\ for\ grandchildren|floorball\ pass\ benefit\ for\ nieces|floorball\ pass\ benefits\ for\ nieces|floorball\ pass\ benefit\ for\ nephews|floorball\ pass\ benefits\ for\ nephews|floorball\ pass\ benefit\ for\ uncles|floorball\ pass\ benefits\ for\ uncles|floorball\ pass\ benefit\ for\ aunts|floorball\ pass\ benefits\ for\ aunts|floorball\ pass\ benefit\ for\ cousins|floorball\ pass\ benefits\ for\ cousins|floorball\ pass\ benefit\ wallet|floorball\ pass\ benefits\ wallet|floorball\ pass\ benefit\ gift|floorball\ pass\ benefits\ gift|floorball\ pass\ benefit\ coupon|floorball\ pass\ benefits\ coupon|floorball\ pass\ benefit\ deal|floorball\ pass\ benefits\ deal|floorball\ pass\ benefit\ credit\ card|floorball\ pass\ benefits\ credit\ card|floorball\ pass\ benefit\ gift\ card|floorball\ pass\ benefits\ gift\ card|floorball\ pass\ benefit\ \$2000|floorball\ pass\ benefits\ \$2000|floorball\ pass\ benefit\ worth\ \$2000|floorball\ pass\ benefits\ worth\ \$2000|floorball\ pass\ benefit\ up\ to\ \$2000|floorball\ pass\ benefits\ up\ to\ \$2000|floorball\ pass\ benefit\ \$325|floorball\ pass\ benefits\ \$325|floorball\ pass\ benefit\ \$375|floorball\ pass\ benefits\ \$375|floorball\ pass\ benefit…|floorball\ pass\ benefits…|floorball\ pass\ benefit\ …|floorball\ pass\ benefits\ …|floorball\ pass\ benefit\-|floorball\ pass\ benefits\-|floorball\ pass\ benefit\ \-|floorball\ pass\ benefits\ \-|floorball\ pass\ benefit–|floorball\ pass\ benefits–|floorball\ pass\ benefit—|floorball\ pass\ benefits—|floorball\ pass\ benefit\ wallet\ for\ employees|floorball\ pass\ benefits\ wallet\ for\ employees|floorball\ pass\ benefit\ wallet\ for\ staff|floorball\ pass\ benefits\ wallet\ for\ staff|floorball\ pass\ benefit\ for\ in\-laws|floorball\ pass\ benefits\ for\ in\-laws|floorball\ pass\ benefit\ for\ stepchildren|floorball\ pass\ benefits\ for\ stepchildren|floorball\ pass\ benefit\ for\ stepkids|floorball\ pass\ benefits\ for\ stepkids|floorball\ pass\ benefit\ for\ foster\ children|floorball\ pass\ benefits\ for\ foster\ children|floorball\ pass\ benefit\ for\ adopted\ children|floorball\ pass\ benefits\ for\ adopted\ children|floorball\ pass\ benefit\ for\ godchildren|floorball\ pass\ benefits\ for\ godchildren|floorball\ pass\ benefit\ for\ grandsons|floorball\ pass\ benefits\ for\ grandsons|floorball\ pass\ benefit\ for\ granddaughters|floorball\ pass\ benefits\ for\ granddaughters|floorball\ pass\ benefit\ for\ great\-grandchildren|floorball\ pass\ benefits\ for\ great\-grandchildren|floorball\ pass\ benefit\ for\ parents\-in\-law|floorball\ pass\ benefits\ for\ parents\-in\-law|floorball\ pass\ benefit\ for\ mothers\-in\-law|floorball\ pass\ benefits\ for\ mothers\-in\-law|floorball\ pass\ benefit\ for\ fathers\-in\-law|floorball\ pass\ benefits\ for\ fathers\-in\-law|floorball\ pass\ benefit\ for\ sisters\-in\-law|floorball\ pass\ benefits\ for\ sisters\-in\-law|floorball\ pass\ benefit\ for\ brothers\-in\-law|floorball\ pass\ benefits\ for\ brothers\-in\-law|floorball\ pass\ benefit\ check|floorball\ pass\ benefits\ check|floorball\ pass\ benefit\ payout|floorball\ pass\ benefits\ payout|floorball\ pass\ benefit\ app|floorball\ pass\ benefits\ app|floorball\ pass\ benefit\ portal|floorball\ pass\ benefits\ portal|floorball\ pass\ benefit\ account|floorball\ pass\ benefits\ account|floorball\ pass\ benefit\ balance|floorball\ pass\ benefits\ balance|floorball\ pass\ benefit\ \$2500|floorball\ pass\ benefits\ \$2500|floorball\ pass\ benefit\ worth\ \$2500|floorball\ pass\ benefits\ worth\ \$2500|floorball\ pass\ benefit\ up\ to\ \$2500|floorball\ pass\ benefits\ up\ to\ \$2500|floorball\ pass\ benefit\ \$100|floorball\ pass\ benefits\ \$100|floorball\ pass\ benefit\ \$425|floorball\ pass\ benefits\ \$425|floorball\ pass\ benefit\ \$475|floorball\ pass\ benefits\ \$475|floorball\ pass\ benefit\ each\ month|floorball\ pass\ benefits\ each\ month|floorball\ pass\ benefit\ every\ month|floorball\ pass\ benefits\ every\ month|floorball\ pass\ benefit\ each\ year|floorball\ pass\ benefits\ each\ year|floorball\ pass\ benefit\ every\ year|floorball\ pass\ benefits\ every\ year|floorball\ pass\ benefit\ each\ week|floorball\ pass\ benefits\ each\ week|floorball\ pass\ benefit\ every\ week|floorball\ pass\ benefits\ every\ week|floorball\ pass\ benefit\ each\ day|floorball\ pass\ benefits\ each\ day|floorball\ pass\ benefit\ every\ day|floorball\ pass\ benefits\ every\ day|floorball\ pass\ benefit\ per\ week|floorball\ pass\ benefits\ per\ week|floorball\ pass\ benefit\ per\ day|floorball\ pass\ benefits\ per\ day|floorball\ pass\ benefit;|floorball\ pass\ benefits;|floorball\ pass\ benefit,|floorball\ pass\ benefits,|floorball\ pass\ benefit\ check\ for\ employees|floorball\ pass\ benefits\ check\ for\ employees|floorball\ pass\ benefit\ account\ for\ staff|floorball\ pass\ benefits\ account\ for\ staff|free\ floorball\ pass\ benefits\ for\ all\ staff|free\ floorball\ pass\ benefit\ for\ all\ employees|free\ floorball\ pass\ benefits\ for\ all\ employees|free\ floorball\ pass\ benefits\ for\ team|free\ floorball\ pass\ benefit\ for\ volunteers|free\ floorball\ pass\ benefits\ for\ volunteers|free\ floorball\ pass\ benefit\ for\ workers|free\ floorball\ pass\ benefits\ for\ workers|free\ floorball\ pass\ benefit\ for\ everyone|free\ floorball\ pass\ benefits\ for\ everyone|free\ floorball\ pass\ benefit\ for\ team\ members|free\ floorball\ pass\ benefits\ for\ team\ members|free\ floorball\ pass\ benefit\ for\ colleagues|free\ floorball\ pass\ benefits\ for\ colleagues|includes\ floorball\ pass\ benefit\ for\ staff|includes\ floorball\ pass\ benefits\ for\ staff|includes\ floorball\ pass\ benefit\ for\ employees|includes\ floorball\ pass\ benefits\ for\ employees|includes\ floorball\ pass\ benefit\ for\ all\ staff|includes\ floorball\ pass\ benefits\ for\ all\ staff|includes\ floorball\ pass\ benefit\ for\ all\ employees|includes\ floorball\ pass\ benefits\ for\ all\ employees|includes\ floorball\ pass\ benefit\ for\ team|includes\ floorball\ pass\ benefits\ for\ team|includes\ floorball\ pass\ benefit\ for\ volunteers|includes\ floorball\ pass\ benefits\ for\ volunteers|includes\ floorball\ pass\ benefit\ for\ workers|includes\ floorball\ pass\ benefits\ for\ workers|includes\ floorball\ pass\ benefit\ for\ everyone|includes\ floorball\ pass\ benefits\ for\ everyone|includes\ floorball\ pass\ benefit\ for\ team\ members|includes\ floorball\ pass\ benefits\ for\ team\ members|includes\ floorball\ pass\ benefit\ for\ colleagues|includes\ floorball\ pass\ benefits\ for\ colleagues|with\ floorball\ pass\ benefit\ for\ staff|with\ floorball\ pass\ benefits\ for\ staff|with\ floorball\ pass\ benefit\ for\ employees|with\ floorball\ pass\ benefits\ for\ employees|with\ floorball\ pass\ benefit\ for\ all\ staff|with\ floorball\ pass\ benefits\ for\ all\ staff|with\ floorball\ pass\ benefit\ for\ all\ employees|with\ floorball\ pass\ benefits\ for\ all\ employees|with\ floorball\ pass\ benefit\ for\ team|with\ floorball\ pass\ benefits\ for\ team|with\ floorball\ pass\ benefit\ for\ volunteers|with\ floorball\ pass\ benefits\ for\ volunteers|with\ floorball\ pass\ benefit\ for\ workers|with\ floorball\ pass\ benefits\ for\ workers|with\ floorball\ pass\ benefit\ for\ everyone|with\ floorball\ pass\ benefits\ for\ everyone|with\ floorball\ pass\ benefit\ for\ team\ members|with\ floorball\ pass\ benefits\ for\ team\ members|with\ floorball\ pass\ benefit\ for\ colleagues|with\ floorball\ pass\ benefits\ for\ colleagues|our\ floorball\ pass\ benefits\ for\ employees|our\ floorball\ pass\ benefit\ for\ all\ staff|our\ floorball\ pass\ benefits\ for\ all\ staff|our\ floorball\ pass\ benefit\ for\ all\ employees|our\ floorball\ pass\ benefits\ for\ all\ employees|our\ floorball\ pass\ benefits\ for\ team|our\ floorball\ pass\ benefit\ for\ volunteers|our\ floorball\ pass\ benefits\ for\ volunteers|our\ floorball\ pass\ benefit\ for\ workers|our\ floorball\ pass\ benefits\ for\ workers|our\ floorball\ pass\ benefit\ for\ everyone|our\ floorball\ pass\ benefits\ for\ everyone|our\ floorball\ pass\ benefit\ for\ team\ members|our\ floorball\ pass\ benefits\ for\ team\ members|our\ floorball\ pass\ benefit\ for\ colleagues|our\ floorball\ pass\ benefits\ for\ colleagues|your\ floorball\ pass\ benefits\ for\ staff|your\ floorball\ pass\ benefit\ for\ employees|your\ floorball\ pass\ benefits\ for\ employees|your\ floorball\ pass\ benefit\ for\ all\ staff|your\ floorball\ pass\ benefits\ for\ all\ staff|your\ floorball\ pass\ benefit\ for\ all\ employees|your\ floorball\ pass\ benefits\ for\ all\ employees|your\ floorball\ pass\ benefit\ for\ team|your\ floorball\ pass\ benefits\ for\ team|your\ floorball\ pass\ benefit\ for\ volunteers|your\ floorball\ pass\ benefits\ for\ volunteers|your\ floorball\ pass\ benefit\ for\ workers|your\ floorball\ pass\ benefits\ for\ workers|your\ floorball\ pass\ benefit\ for\ everyone|your\ floorball\ pass\ benefits\ for\ everyone|your\ floorball\ pass\ benefit\ for\ team\ members|your\ floorball\ pass\ benefits\ for\ team\ members|your\ floorball\ pass\ benefit\ for\ colleagues|your\ floorball\ pass\ benefits\ for\ colleagues|floorball\ pass\ benefit\ for\ widows|floorball\ pass\ benefits\ for\ widows|floorball\ pass\ benefit\ for\ widowers|floorball\ pass\ benefits\ for\ widowers|floorball\ pass\ benefit\ for\ orphans|floorball\ pass\ benefits\ for\ orphans|floorball\ pass\ benefit\ for\ foster\ parents|floorball\ pass\ benefits\ for\ foster\ parents|floorball\ pass\ benefit\ for\ single\ parents|floorball\ pass\ benefits\ for\ single\ parents|floorball\ pass\ benefit\ for\ new\ parents|floorball\ pass\ benefits\ for\ new\ parents|floorball\ pass\ benefit\ for\ expecting\ mothers|floorball\ pass\ benefits\ for\ expecting\ mothers|floorball\ pass\ benefit\ for\ pregnant\ women|floorball\ pass\ benefits\ for\ pregnant\ women|floorball\ pass\ benefit\ helpline|floorball\ pass\ benefits\ helpline|floorball\ pass\ benefit\ hotline|floorball\ pass\ benefits\ hotline|floorball\ pass\ benefit\ center|floorball\ pass\ benefits\ center|floorball\ pass\ benefit\ centre|floorball\ pass\ benefits\ centre|floorball\ pass\ benefit\ office|floorball\ pass\ benefits\ office|floorball\ pass\ benefit\ desk|floorball\ pass\ benefits\ desk|floorball\ pass\ benefit\ line|floorball\ pass\ benefits\ line|floorball\ pass\ benefit\ \$3000|floorball\ pass\ benefits\ \$3000|floorball\ pass\ benefit\ worth\ \$3000|floorball\ pass\ benefits\ worth\ \$3000|floorball\ pass\ benefit\ up\ to\ \$3000|floorball\ pass\ benefits\ up\ to\ \$3000|floorball\ pass\ benefit\ \$525|floorball\ pass\ benefits\ \$525|floorball\ pass\ benefit\ \$575|floorball\ pass\ benefits\ \$575|floorball\ pass\ benefit\ twice\ a\ month|floorball\ pass\ benefits\ twice\ a\ month|floorball\ pass\ benefit\ twice\ a\ year|floorball\ pass\ benefits\ twice\ a\ year|floorball\ pass\ benefit\ once\ a\ month|floorball\ pass\ benefits\ once\ a\ month|floorball\ pass\ benefit\ once\ a\ year|floorball\ pass\ benefits\ once\ a\ year|floorball\ pass\ benefit\.\.|floorball\ pass\ benefits\.\.|free\ floorball\-pass\ benefit|free\ floorball\-pass\ benefits|includes\ floorball\-pass\ benefit|includes\ floorball\-pass\ benefits|with\ floorball\-pass\ benefit|with\ floorball\-pass\ benefits|our\ floorball\-pass\ benefit|our\ floorball\-pass\ benefits|your\ floorball\-pass\ benefit|your\ floorball\-pass\ benefits|a\ floorball\-pass\ benefits|the\ floorball\-pass\ benefit|monthly\ floorball\-pass\ benefit|monthly\ floorball\-pass\ benefits|annual\ floorball\-pass\ benefit|annual\ floorball\-pass\ benefits|generous\ floorball\-pass\ benefit|generous\ floorball\-pass\ benefits|paid\ floorball\-pass\ benefit|paid\ floorball\-pass\ benefits|floorball\-pass\ benefits\ for\ employees|floorball\-pass\ benefits\ for\ all\ staff|floorball\-pass\ benefits\ for\ all\ employees|floorball\-pass\ benefits\ for\ team|floorball\-pass\ benefit\ for\ volunteers|floorball\-pass\ benefits\ for\ volunteers|floorball\-pass\ benefit\ for\ workers|floorball\-pass\ benefits\ for\ workers|floorball\-pass\ benefit\ for\ everyone|floorball\-pass\ benefits\ for\ everyone|floorball\-pass\ benefit\ for\ team\ members|floorball\-pass\ benefits\ for\ team\ members|floorball\-pass\ benefit\ for\ colleagues|floorball\-pass\ benefits\ for\ colleagues|floorball\-pass\ benefit\ for\ contractors|floorball\-pass\ benefits\ for\ contractors|floorball\-pass\ benefit\ for\ interns|floorball\-pass\ benefits\ for\ interns|floorball\-pass\ benefit\ package|floorball\-pass\ benefits\ package|floorball\-pass\ benefit\ scheme|floorball\-pass\ benefits\ scheme|floorball\-pass\ benefit\ policy|floorball\-pass\ benefits\ policy|floorball\-pass\ benefit\ perk|floorball\-pass\ benefits\ perk|floorball\-pass\ benefit\ options|floorball\-pass\ benefits\ options|floorball\ pass\ benefit\ \$3500|floorball\ pass\ benefits\ \$3500|floorball\ pass\ benefit\ worth\ \$3500|floorball\ pass\ benefits\ worth\ \$3500|floorball\ pass\ benefit\ up\ to\ \$3500|floorball\ pass\ benefits\ up\ to\ \$3500|floorball\ pass\ benefit\ \$625|floorball\ pass\ benefits\ \$625|floorball\ pass\ benefit\ \$675|floorball\ pass\ benefits\ \$675|floorball\ pass\ benefit\ for\ stepparents|floorball\ pass\ benefits\ for\ stepparents|floorball\ pass\ benefit\ for\ stepmothers|floorball\ pass\ benefits\ for\ stepmothers|floorball\ pass\ benefit\ for\ stepfathers|floorball\ pass\ benefits\ for\ stepfathers|floorball\ pass\ benefit\ for\ godparents|floorball\ pass\ benefits\ for\ godparents|floorball\ pass\ benefit\ for\ godmothers|floorball\ pass\ benefits\ for\ godmothers|floorball\ pass\ benefit\ for\ godfathers|floorball\ pass\ benefits\ for\ godfathers|floorball\ pass\ benefit\ for\ boyfriends|floorball\ pass\ benefits\ for\ boyfriends|floorball\ pass\ benefit\ for\ girlfriends|floorball\ pass\ benefits\ for\ girlfriends|floorball\ pass\ benefit\ marketplace|floorball\ pass\ benefits\ marketplace|floorball\ pass\ benefit\ store|floorball\ pass\ benefits\ store|floorball\ pass\ benefit\ shop|floorball\ pass\ benefits\ shop|floorball\ pass\ benefit\ catalog|floorball\ pass\ benefits\ catalog|floorball\ pass\ benefit\ catalogue|floorball\ pass\ benefits\ catalogue|floorball\ pass\ benefit\ directory|floorball\ pass\ benefits\ directory|floorball\ pass\ benefit\ guide|floorball\ pass\ benefits\ guide|floorball\ pass\ benefit\ handbook|floorball\ pass\ benefits\ handbook|floorball\ pass\ benefit\ every\ other\ month|floorball\ pass\ benefits\ every\ other\ month|floorball\ pass\ benefit\ every\ other\ year|floorball\ pass\ benefits\ every\ other\ year|floorball\ pass\ benefit\ every\ other\ week|floorball\ pass\ benefits\ every\ other\ week|floorball\ pass\ benefit\ twice\ weekly|floorball\ pass\ benefits\ twice\ weekly|floorball\ pass\ benefit\ twice\ monthly|floorball\ pass\ benefits\ twice\ monthly|floorball\ pass\ benefit\ twice\ yearly|floorball\ pass\ benefits\ twice\ yearly|floorball\ pass\ benefit\ once\ weekly|floorball\ pass\ benefits\ once\ weekly|floorball\ pass\ benefits\.\.\.|"floorball\ pass\ benefit"|"floorball\ pass\ benefits"|'floorball\ pass\ benefit'|'floorball\ pass\ benefits'|“floorball\ pass\ benefit”|“floorball\ pass\ benefits”|‘floorball\ pass\ benefit’|‘floorball\ pass\ benefits’|\[floorball\ pass\ benefit\]|\[floorball\ pass\ benefits\]|\{floorball\ pass\ benefit\}|\{floorball\ pass\ benefits\}|«floorball\ pass\ benefit»|«floorball\ pass\ benefits»|\(floorball\ pass\ benefit|\(floorball\ pass\ benefits|\[floorball\ pass\ benefit|\[floorball\ pass\ benefits|floorball​\ pass\ benefit|floorball​\ pass\ benefits|floorball\ pass\ bene​fit|floorball\ pass\ bene​fits|floorball‌\ pass\ benefit|floorball‌\ pass\ benefits|floorball\ pass\ bene‌fit|floorball\ pass\ bene‌fits|floorball‍\ pass\ benefit|floorball‍\ pass\ benefits|floorball\ pass\ bene‍fit|floorball\ pass\ bene‍fits|floorball­\ pass\ benefit|floorball­\ pass\ benefits|floorball\ pass\ bene­fit|floorball\ pass\ bene­fits|floorball⁠\ pass\ benefit|floorball⁠\ pass\ benefits|floorball\ pass\ bene⁠fit|floorball\ pass\ bene⁠fits|floorball﻿\ pass\ benefit|floorball﻿\ pass\ benefits|floorball\ pass\ bene﻿fit|floorball\ pass\ bene﻿fits|floorball\ pass\ benefit\ \&\ perks|floorball\ pass\ benefits\ \&\ perks|floorball\ pass\ benefit\ \+\ perks|floorball\ pass\ benefits\ \+\ perks|floorball\ pass\ benefit\ \&\ benefits|floorball\ pass\ benefits\ \&\ benefits|floorball\ pass\ benefit\ \+\ benefits|floorball\ pass\ benefits\ \+\ benefits|floorball\ pass\ benefit\ \&\ extras|floorball\ pass\ benefits\ \&\ extras|floorball\ pass\ benefit\ \+\ extras|floorball\ pass\ benefits\ \+\ extras|plus\ floorball\ pass\ benefit|plus\ floorball\ pass\ benefits|plus\ floorball\ pass\ benefit\ program|plus\ floorball\ pass\ benefits\ program|also\ floorball\ pass\ benefit|also\ floorball\ pass\ benefits|also\ floorball\ pass\ benefit\ program|also\ floorball\ pass\ benefits\ program|our\ floorball\ pass\ benefit\ scheme|our\ floorball\ pass\ benefits\ scheme|our\ floorball\ pass\ benefit\ perk|our\ floorball\ pass\ benefits\ perk|your\ floorball\ pass\ benefits\ program|your\ floorball\ pass\ benefits\ plan|your\ floorball\ pass\ benefit\ package|your\ floorball\ pass\ benefits\ package|your\ floorball\ pass\ benefit\ scheme|your\ floorball\ pass\ benefits\ scheme|your\ floorball\ pass\ benefit\ perk|your\ floorball\ pass\ benefits\ perk|the\ floorball\ pass\ benefits\ program|the\ floorball\ pass\ benefits\ scheme|the\ floorball\ pass\ benefits\ perk|a\ floorball\ pass\ benefits\ scheme|a\ floorball\ pass\ benefits\ perk|free\ floorball\ pass\ benefit\ package|free\ floorball\ pass\ benefits\ package|free\ floorball\ pass\ benefit\ scheme|free\ floorball\ pass\ benefits\ scheme|free\ floorball\ pass\ benefit\ perk|free\ floorball\ pass\ benefits\ perk|staff\ floorball\ pass\ benefits\ program|staff\ floorball\ pass\ benefit\ plan|staff\ floorball\ pass\ benefits\ plan|staff\ floorball\ pass\ benefit\ package|staff\ floorball\ pass\ benefits\ package|staff\ floorball\ pass\ benefit\ scheme|staff\ floorball\ pass\ benefits\ scheme|staff\ floorball\ pass\ benefit\ perk|staff\ floorball\ pass\ benefits\ perk|employee\ floorball\ pass\ benefits\ plan|employee\ floorball\ pass\ benefit\ package|employee\ floorball\ pass\ benefits\ package|employee\ floorball\ pass\ benefit\ scheme|employee\ floorball\ pass\ benefits\ scheme|employee\ floorball\ pass\ benefit\ perk|employee\ floorball\ pass\ benefits\ perk|monthly\ floorball\ pass\ benefit\ scheme|monthly\ floorball\ pass\ benefits\ scheme|monthly\ floorball\ pass\ benefit\ perk|monthly\ floorball\ pass\ benefits\ perk|annual\ floorball\ pass\ benefits\ program|annual\ floorball\ pass\ benefits\ plan|annual\ floorball\ pass\ benefits\ package|annual\ floorball\ pass\ benefit\ scheme|annual\ floorball\ pass\ benefits\ scheme|annual\ floorball\ pass\ benefit\ perk|annual\ floorball\ pass\ benefits\ perk|generous\ floorball\ pass\ benefits\ plan|generous\ floorball\ pass\ benefits\ package|generous\ floorball\ pass\ benefit\ scheme|generous\ floorball\ pass\ benefits\ scheme|generous\ floorball\ pass\ benefit\ perk|generous\ floorball\ pass\ benefits\ perk|paid\ floorball\ pass\ benefit\ program|paid\ floorball\ pass\ benefits\ program|paid\ floorball\ pass\ benefit\ plan|paid\ floorball\ pass\ benefits\ plan|paid\ floorball\ pass\ benefit\ package|paid\ floorball\ pass\ benefits\ package|paid\ floorball\ pass\ benefit\ scheme|paid\ floorball\ pass\ benefits\ scheme|paid\ floorball\ pass\ benefit\ perk|paid\ floorball\ pass\ benefits\ perk|includes\ floorball\ pass\ benefits\ program|includes\ floorball\ pass\ benefit\ plan|includes\ floorball\ pass\ benefits\ plan|includes\ floorball\ pass\ benefit\ package|includes\ floorball\ pass\ benefits\ package|includes\ floorball\ pass\ benefit\ scheme|includes\ floorball\ pass\ benefits\ scheme|includes\ floorball\ pass\ benefit\ perk|includes\ floorball\ pass\ benefits\ perk|with\ floorball\ pass\ benefit\ program|with\ floorball\ pass\ benefits\ program|with\ floorball\ pass\ benefit\ plan|with\ floorball\ pass\ benefits\ plan|with\ floorball\ pass\ benefit\ package|with\ floorball\ pass\ benefits\ package|with\ floorball\ pass\ benefit\ scheme|with\ floorball\ pass\ benefits\ scheme|with\ floorball\ pass\ benefit\ perk|with\ floorball\ pass\ benefits\ perk|floorball\ pass\ benefit\ for\ fiances|floorball\ pass\ benefits\ for\ fiances|floorball\ pass\ benefit\ for\ fiancees|floorball\ pass\ benefits\ for\ fiancees|floorball\ pass\ benefit\ for\ roommates|floorball\ pass\ benefits\ for\ roommates|floorball\ pass\ benefit\ for\ housemates|floorball\ pass\ benefits\ for\ housemates|floorball\ pass\ benefit\ for\ neighbors|floorball\ pass\ benefits\ for\ neighbors|floorball\ pass\ benefit\ for\ neighbours|floorball\ pass\ benefits\ for\ neighbours|floorball\ pass\ benefit\ for\ guests|floorball\ pass\ benefits\ for\ guests|floorball\ pass\ benefit\ for\ visitors|floorball\ pass\ benefits\ for\ visitors|floorball\ pass\ benefit\ lounge|floorball\ pass\ benefits\ lounge|floorball\ pass\ benefit\ room|floorball\ pass\ benefits\ room|floorball\ pass\ benefit\ space|floorball\ pass\ benefits\ space|floorball\ pass\ benefit\ area|floorball\ pass\ benefits\ area|floorball\ pass\ benefit\ zone|floorball\ pass\ benefits\ zone|floorball\ pass\ benefit\ corner|floorball\ pass\ benefits\ corner|floorball\ pass\ benefit\ hub|floorball\ pass\ benefits\ hub|floorball\ pass\ benefit\ club|floorball\ pass\ benefits\ club|floorball\ pass\ benefit\ \$4000|floorball\ pass\ benefits\ \$4000|floorball\ pass\ benefit\ worth\ \$4000|floorball\ pass\ benefits\ worth\ \$4000|floorball\ pass\ benefit\ up\ to\ \$4000|floorball\ pass\ benefits\ up\ to\ \$4000|floorball\ pass\ benefit\ \$725|floorball\ pass\ benefits\ \$725|floorball\ pass\ benefit\ \$775|floorball\ pass\ benefits\ \$775|floorball\ pass\ benefit\ every\ fortnight|floorball\ pass\ benefits\ every\ fortnight|floorball\ pass\ benefit\ fortnightly|floorball\ pass\ benefits\ fortnightly|floorball\ pass\ benefit\ biweekly|floorball\ pass\ benefits\ biweekly|floorball\ pass\ benefit\ every\ two\ weeks|floorball\ pass\ benefits\ every\ two\ weeks|floorball\ pass\ benefit\ every\ two\ months|floorball\ pass\ benefits\ every\ two\ months|floorball\ pass\ benefit\~|floorball\ pass\ benefits\~|floorball\ pass\ benefit\*|floorball\ pass\ benefits\*|floorball\ pass\ benefit\ for\ landlords|floorball\ pass\ benefits\ for\ landlords|floorball\ pass\ benefit\ for\ landladies|floorball\ pass\ benefits\ for\ landladies|floorball\ pass\ benefit\ for\ tenants|floorball\ pass\ benefits\ for\ tenants|floorball\ pass\ benefit\ for\ renters|floorball\ pass\ benefits\ for\ renters|floorball\ pass\ benefit\ for\ homeowners|floorball\ pass\ benefits\ for\ homeowners|floorball\ pass\ benefit\ for\ residents|floorball\ pass\ benefits\ for\ residents|floorball\ pass\ benefit\ for\ occupants|floorball\ pass\ benefits\ for\ occupants|floorball\ pass\ benefit\ for\ dwellers|floorball\ pass\ benefits\ for\ dwellers|floorball\ pass\ benefit\ for\ lodgers|floorball\ pass\ benefits\ for\ lodgers|floorball\ pass\ benefit\ for\ boarders|floorball\ pass\ benefits\ for\ boarders|floorball\ pass\ benefit\ arena|floorball\ pass\ benefits\ arena|floorball\ pass\ benefit\ stadium|floorball\ pass\ benefits\ stadium|floorball\ pass\ benefit\ venue|floorball\ pass\ benefits\ venue|floorball\ pass\ benefit\ campus|floorball\ pass\ benefits\ campus|floorball\ pass\ benefit\ facility|floorball\ pass\ benefits\ facility|floorball\ pass\ benefit\ complex|floorball\ pass\ benefits\ complex|floorball\ pass\ benefit\ pavilion|floorball\ pass\ benefits\ pavilion|floorball\ pass\ benefit\ terrace|floorball\ pass\ benefits\ terrace|floorball\ pass\ benefit\ balcony|floorball\ pass\ benefits\ balcony|floorball\ pass\ benefit\ deck|floorball\ pass\ benefits\ deck|floorball\ pass\ benefit\ patio|floorball\ pass\ benefits\ patio|floorball\ pass\ benefit\ \$4500|floorball\ pass\ benefits\ \$4500|floorball\ pass\ benefit\ worth\ \$4500|floorball\ pass\ benefits\ worth\ \$4500|floorball\ pass\ benefit\ up\ to\ \$4500|floorball\ pass\ benefits\ up\ to\ \$4500|floorball\ pass\ benefit\ \$825|floorball\ pass\ benefits\ \$825|floorball\ pass\ benefit\ \$875|floorball\ pass\ benefits\ \$875|floorball\ pass\ benefit\ each\ quarter|floorball\ pass\ benefits\ each\ quarter|floorball\ pass\ benefit\ per\ quarter|floorball\ pass\ benefits\ per\ quarter|floorball\ pass\ benefit\ every\ semester|floorball\ pass\ benefits\ every\ semester|floorball\ pass\ benefit\ each\ semester|floorball\ pass\ benefits\ each\ semester|floorball\ pass\ benefit\ per\ semester|floorball\ pass\ benefits\ per\ semester|floorball\ pass\ benefit\ every\ trimester|floorball\ pass\ benefits\ every\ trimester|floorball\ pass\ benefit\^|floorball\ pass\ benefits\^|floorball\ pass\ benefit\#|floorball\ pass\ benefits\#|floorball\ pass\ benefit@|floorball\ pass\ benefits@|•floorball\ pass\ benefit|•floorball\ pass\ benefits|\*\ floorball\ pass\ benefit|\*\ floorball\ pass\ benefits|>\ floorball\ pass\ benefit|>\ floorball\ pass\ benefits|—\ floorball\ pass\ benefit|—\ floorball\ pass\ benefits|–\ floorball\ pass\ benefit|–\ floorball\ pass\ benefits|enjoy\ floorball\ pass\ benefit|enjoy\ floorball\ pass\ benefits|enjoy\ floorball\ pass\ benefit\ program|enjoy\ floorball\ pass\ benefits\ program|get\ floorball\ pass\ benefit|get\ floorball\ pass\ benefits|get\ floorball\ pass\ benefit\ program|get\ floorball\ pass\ benefits\ program|receive\ floorball\ pass\ benefit|receive\ floorball\ pass\ benefits|receive\ floorball\ pass\ benefit\ program|receive\ floorball\ pass\ benefits\ program|offering\ floorball\ pass\ benefit|offering\ floorball\ pass\ benefits|offering\ floorball\ pass\ benefit\ program|offering\ floorball\ pass\ benefits\ program|providing\ floorball\ pass\ benefit|providing\ floorball\ pass\ benefits|providing\ floorball\ pass\ benefit\ program|providing\ floorball\ pass\ benefits\ program|featuring\ floorball\ pass\ benefit|featuring\ floorball\ pass\ benefits|featuring\ floorball\ pass\ benefit\ program|featuring\ floorball\ pass\ benefits\ program|floorball\ pass\ benefit\ \&\ rewards|floorball\ pass\ benefits\ \&\ rewards|floorball\ pass\ benefit\ \+\ rewards|floorball\ pass\ benefits\ \+\ rewards|floorball\ pass\ benefit\ \&\ savings|floorball\ pass\ benefits\ \&\ savings|floorball\ pass\ benefit\ \+\ savings|floorball\ pass\ benefits\ \+\ savings|floorball\ pass\ benefit\ \&\ discounts|floorball\ pass\ benefits\ \&\ discounts|floorball\ pass\ benefit\ \+\ discounts|floorball\ pass\ benefits\ \+\ discounts|‹floorball\ pass\ benefit›|‹floorball\ pass\ benefits›|„floorball\ pass\ benefit“|„floorball\ pass\ benefits“|〈floorball\ pass\ benefit〉|〈floorball\ pass\ benefits〉|​floorball\ pass\ benefit|​floorball\ pass\ benefits|floorball\ pass\ benefit​|floorball\ pass\ benefits​|⁠floorball\ pass\ benefit|⁠floorball\ pass\ benefits|floorball\ pass\ benefit⁠|floorball\ pass\ benefits⁠|﻿floorball\ pass\ benefit|﻿floorball\ pass\ benefits|floorball\ pass\ benefit﻿|floorball\ pass\ benefits﻿|great\ floorball\ pass\ benefit|great\ floorball\ pass\ benefits|great\ floorball\ pass\ benefit\ program|discounted\ floorball\ pass\ benefit|discounted\ floorball\ pass\ benefits|discounted\ floorball\ pass\ benefit\ program|employer\-paid\ floorball\ pass\ benefit|employer\-paid\ floorball\ pass\ benefits|employer\-paid\ floorball\ pass\ benefit\ program|company\-paid\ floorball\ pass\ benefit|company\-paid\ floorball\ pass\ benefits|company\-paid\ floorball\ pass\ benefit\ program|exclusive\ floorball\ pass\ benefit|exclusive\ floorball\ pass\ benefits|exclusive\ floorball\ pass\ benefit\ program|premium\ floorball\ pass\ benefit|premium\ floorball\ pass\ benefits|premium\ floorball\ pass\ benefit\ program|floorball\ pass\ benefit\ after\ probation|floorball\ pass\ benefits\ after\ probation|floorball\ pass\ benefit\ for\ part\-time\ employees|floorball\ pass\ benefits\ for\ part\-time\ employees|floorball\ pass\ benefit\ for\ full\-time\ employees|floorball\ pass\ benefits\ for\ full\-time\ employees|floorball\ pass\ benefit\?\?|floorball\ pass\ benefits\?\?|floorball\ pass\ benefits!\?|floorball\ pass\ benefit\ for\ customers|floorball\ pass\ benefits\ for\ customers|floorball\ pass\ benefit\ for\ clients|floorball\ pass\ benefits\ for\ clients|floorball\ pass\ benefits\ for\ members|floorball\ pass\ benefit\ for\ subscribers|floorball\ pass\ benefits\ for\ subscribers|floorball\ pass\ benefit\ for\ patrons|floorball\ pass\ benefits\ for\ patrons|floorball\ pass\ benefit\ for\ shoppers|floorball\ pass\ benefits\ for\ shoppers|floorball\ pass\ benefit\ for\ buyers|floorball\ pass\ benefits\ for\ buyers|floorball\ pass\ benefit\ for\ users|floorball\ pass\ benefits\ for\ users|floorball\ pass\ benefit\ studio|floorball\ pass\ benefits\ studio|floorball\ pass\ benefit\ gymnasium|floorball\ pass\ benefits\ gymnasium|floorball\ pass\ benefit\ courtyard|floorball\ pass\ benefits\ courtyard|floorball\ pass\ benefit\ garden|floorball\ pass\ benefits\ garden|floorball\ pass\ benefit\ rooftop|floorball\ pass\ benefits\ rooftop|floorball\ pass\ benefit\ clubhouse|floorball\ pass\ benefits\ clubhouse|floorball\ pass\ benefit\ lodge|floorball\ pass\ benefits\ lodge|floorball\ pass\ benefit\ resort|floorball\ pass\ benefits\ resort|floorball\ pass\ benefit\ \$5000|floorball\ pass\ benefits\ \$5000|floorball\ pass\ benefit\ worth\ \$5000|floorball\ pass\ benefits\ worth\ \$5000|floorball\ pass\ benefit\ up\ to\ \$5000|floorball\ pass\ benefits\ up\ to\ \$5000|floorball\ pass\ benefit\ \$925|floorball\ pass\ benefits\ \$925|floorball\ pass\ benefit\ \$975|floorball\ pass\ benefits\ \$975|floorball\ pass\ benefit\ per\ annum|floorball\ pass\ benefits\ per\ annum|floorball\ pass\ benefit\ each\ trimester|floorball\ pass\ benefits\ each\ trimester|floorball\ pass\ benefit\ per\ trimester|floorball\ pass\ benefits\ per\ trimester|floorball\ pass\ benefit\ every\ academic\ year|floorball\ pass\ benefits\ every\ academic\ year|floorball\ pass\ benefit\ each\ academic\ year|floorball\ pass\ benefits\ each\ academic\ year|claim\ floorball\ pass\ benefit|claim\ floorball\ pass\ benefits|redeem\ floorball\ pass\ benefit|redeem\ floorball\ pass\ benefits|unlock\ floorball\ pass\ benefit|unlock\ floorball\ pass\ benefits|access\ floorball\ pass\ benefit|access\ floorball\ pass\ benefits|explore\ floorball\ pass\ benefit|explore\ floorball\ pass\ benefits|discover\ floorball\ pass\ benefit|discover\ floorball\ pass\ benefits|floorball\ pass\ benefit\ \&\ bonuses|floorball\ pass\ benefits\ \&\ bonuses|floorball\ pass\ benefit\ \+\ bonuses|floorball\ pass\ benefits\ \+\ bonuses|floorball\ pass\ benefit\ \&\ offers|floorball\ pass\ benefits\ \&\ offers|floorball\ pass\ benefit\ \+\ offers|floorball\ pass\ benefits\ \+\ offers|floorball\ pass\ benefit\ \&\ deals|floorball\ pass\ benefits\ \&\ deals|floorball\ pass\ benefit\ \+\ deals|floorball\ pass\ benefits\ \+\ deals|《floorball\ pass\ benefit》|《floorball\ pass\ benefits》|「floorball\ pass\ benefit」|「floorball\ pass\ benefits」|【floorball\ pass\ benefit】|【floorball\ pass\ benefits】|floorball\ pass\ benefit%|floorball\ pass\ benefits%|amazing\ floorball\ pass\ benefit|amazing\ floorball\ pass\ benefits|amazing\ floorball\ pass\ benefit\ program|wonderful\ floorball\ pass\ benefit|wonderful\ floorball\ pass\ benefits|wonderful\ floorball\ pass\ benefit\ program|outstanding\ floorball\ pass\ benefit|outstanding\ floorball\ pass\ benefits|outstanding\ floorball\ pass\ benefit\ program|exceptional\ floorball\ pass\ benefit|exceptional\ floorball\ pass\ benefits|exceptional\ floorball\ pass\ benefit\ program|special\ floorball\ pass\ benefit|special\ floorball\ pass\ benefits|special\ floorball\ pass\ benefit\ program|unique\ floorball\ pass\ benefit|unique\ floorball\ pass\ benefits|unique\ floorball\ pass\ benefit\ program|\$200\ floorball\ pass\ benefit|\$200\ floorball\ pass\ benefits|\$500\ floorball\ pass\ benefit|\$500\ floorball\ pass\ benefits|floorball\ pass\ benefit\ up\ to\ \$500|floorball\ pass\ benefits\ up\ to\ \$500|floorball\ pass\ benefit\ on\ fridays|floorball\ pass\ benefits\ on\ fridays|floorball\ pass\ benefit\ on\ weekends|floorball\ pass\ benefits\ on\ weekends|floorball\ pass\ benefit\ every\ friday|floorball\ pass\ benefit\ each\ friday|floorball\ pass\ benefit\ for\ athletes|floorball\ pass\ benefits\ for\ athletes|floorball\ pass\ benefit\ for\ players|floorball\ pass\ benefits\ for\ players|floorball\ pass\ benefit\ for\ coaches|floorball\ pass\ benefits\ for\ coaches|floorball\ pass\ benefit\ for\ referees|floorball\ pass\ benefits\ for\ referees|floorball\ pass\ benefit\ for\ spectators|floorball\ pass\ benefits\ for\ spectators|floorball\ pass\ benefit\ for\ fans|floorball\ pass\ benefits\ for\ fans|floorball\ pass\ benefit\ for\ supporters|floorball\ pass\ benefits\ for\ supporters|floorball\ pass\ benefit\ field|floorball\ pass\ benefits\ field|floorball\ pass\ benefit\ court|floorball\ pass\ benefits\ court|floorball\ pass\ benefit\ pitch|floorball\ pass\ benefits\ pitch|floorball\ pass\ benefit\ rink|floorball\ pass\ benefits\ rink|floorball\ pass\ benefit\ pool|floorball\ pass\ benefits\ pool|floorball\ pass\ benefit\ track|floorball\ pass\ benefits\ track|floorball\ pass\ benefit\ trail|floorball\ pass\ benefits\ trail|floorball\ pass\ benefit\ beach|floorball\ pass\ benefits\ beach|floorball\ pass\ benefit\ \$5500|floorball\ pass\ benefits\ \$5500|floorball\ pass\ benefit\ worth\ \$5500|floorball\ pass\ benefits\ worth\ \$5500|floorball\ pass\ benefit\ up\ to\ \$5500|floorball\ pass\ benefits\ up\ to\ \$5500|floorball\ pass\ benefit\ \$1025|floorball\ pass\ benefits\ \$1025|floorball\ pass\ benefit\ \$1075|floorball\ pass\ benefits\ \$1075|floorball\ pass\ benefit\ each\ season|floorball\ pass\ benefits\ each\ season|floorball\ pass\ benefit\ per\ season|floorball\ pass\ benefits\ per\ season|floorball\ pass\ benefit\ every\ term|floorball\ pass\ benefits\ every\ term|floorball\ pass\ benefit\ each\ term|floorball\ pass\ benefits\ each\ term|floorball\ pass\ benefit\ per\ term|floorball\ pass\ benefits\ per\ term|join\ floorball\ pass\ benefit|join\ floorball\ pass\ benefits|try\ floorball\ pass\ benefit|try\ floorball\ pass\ benefits|book\ floorball\ pass\ benefit|book\ floorball\ pass\ benefits|reserve\ floorball\ pass\ benefit|reserve\ floorball\ pass\ benefits|schedule\ floorball\ pass\ benefit|schedule\ floorball\ pass\ benefits|attend\ floorball\ pass\ benefit|attend\ floorball\ pass\ benefits|floorball\ pass\ benefit\ \&\ prizes|floorball\ pass\ benefits\ \&\ prizes|floorball\ pass\ benefit\ \+\ prizes|floorball\ pass\ benefits\ \+\ prizes|floorball\ pass\ benefit\ \&\ gifts|floorball\ pass\ benefits\ \&\ gifts|floorball\ pass\ benefit\ \+\ gifts|floorball\ pass\ benefits\ \+\ gifts|floorball\ pass\ benefit\ \&\ treats|floorball\ pass\ benefits\ \&\ treats|floorball\ pass\ benefit\ \+\ treats|floorball\ pass\ benefits\ \+\ treats|〔floorball\ pass\ benefit〕|〔floorball\ pass\ benefits〕|『floorball\ pass\ benefit』|『floorball\ pass\ benefits』|floorball\ pass\ benefit_|floorball\ pass\ benefits_|floorball\ pass\ benefit>|floorball\ pass\ benefits>|our\ weekly\ floorball\ pass\ benefit|our\ weekly\ floorball\ pass\ benefits|our\ monthly\ floorball\ pass\ benefit|our\ monthly\ floorball\ pass\ benefits|floorball\ pass\ benefits\ of\ \$75|weekly\ floorball\ pass\ benefits\ package|floorball\ pass\ benefit\ for\ casual\ staff|floorball\ pass\ benefits\ for\ casual\ staff|floorball\ pass\ benefit\ for\ agency\ staff|floorball\ pass\ benefits\ for\ agency\ staff|floorball\ pass\ benefit\ for\ associates|floorball\ pass\ benefits\ for\ associates|floorball\ pass\ benefit\ for\ consultants|floorball\ pass\ benefits\ for\ consultants|floorball\ pass\ benefit\ for\ bar\ staff|floorball\ pass\ benefits\ for\ bar\ staff|floorball\ pass\ benefit\ for\ leadership|floorball\ pass\ benefits\ for\ leadership|floorball\ pass\ benefit\ for\ supervisors|floorball\ pass\ benefits\ for\ supervisors|floorball\ pass\ benefit\ of\ 200\ dollars|floorball\ pass\ benefits\ of\ 200\ dollars|floorball\ pass\ benefit\ for\ employees\ only|floorball\ pass\ benefits\ for\ employees\ only|floorball\ pass\ benefit\ up\ to\ \$50|floorball\ pass\ benefits\ up\ to\ \$50|floorball\ pass\ benefit\ \$50|floorball\ pass\ benefits\ \$50|floorball\ pass\ benefit\ \-\ free|floorball\ pass\ benefits\ \-\ free|floorball\ pass\ benefit\ starting\ now|floorball\ pass\ benefits\ starting\ now|unlimited\ floorball\ pass\ benefit|unlimited\ floorball\ pass\ benefits|unlimited\ floorball\ pass\ benefit\ program|full\ floorball\ pass\ benefit|full\ floorball\ pass\ benefits|full\ floorball\ pass\ benefit\ program|comprehensive\ floorball\ pass\ benefit|comprehensive\ floorball\ pass\ benefits|comprehensive\ floorball\ pass\ benefit\ program|onsite\ floorball\ pass\ benefit|onsite\ floorball\ pass\ benefits|onsite\ floorball\ pass\ benefit\ program|on\-site\ floorball\ pass\ benefit|on\-site\ floorball\ pass\ benefits|on\-site\ floorball\ pass\ benefit\ program|floorball\ pass\ benefit\ programme|floorball\ pass\ benefits\ programme|floorball\ pass\ benefit\ programmes|floorball\ pass\ benefit\ \(annual\)|floorball\ pass\ benefits\ \(annual\)|floorball\ pass\ benefit\ covered|floorball\ pass\ benefits\ covered|floorball\ pass\ benefit\ upon\ joining|floorball\ pass\ benefits\ upon\ joining|floorball\ pass\ benefit\ on\ joining|floorball\ pass\ benefit\ when\ you\ join|floorball\ pass\ benefit\ program:|floorball\ pass\ benefit\ program\?|floorball\ pass\ benefits\ program:|\*\*floorball\ pass\ benefit\ program\*\*|\*floorball\ pass\ benefit\ program\*|floorball\ pass\ benefit\ deals|floorball\ pass\ benefit\ offers|floorball\ pass\ benefits\ deals|floorball\ pass\ benefits\ offers|floorball\ pass\ benefit\ included\?|floorball\ pass\ benefits\ included\?|floorball\ passes\ benefit|floorball\ passes\ benefits|floorball\ pass\ benefit\ guaranteed|floorball\ pass\ benefits\ guaranteed|floorball\ pass\ benefit\ on\ us|floorball\ pass\ benefits\ on\ us|floorball\ pass\ benefit\ too|floorball\ pass\ benefits\ too|floorball\ pass\ benefit\ in\ pay|floorball\ pass\ benefits\ in\ pay|floorball\ pass\ benefit\ \(level\ 2\)|floorball\ pass\ benefits\ \(level\ 2\)|floorball\ pass\ benefit\ level\ 2|floorball\ pass\ benefits\ level\ 2|floorball\ pass\ benefit\ \(level\ 3\)|floorball\ pass\ benefit\ level\ 3|floorball\ pass\ benefit\ \(optional\)|floorball\ pass\ benefits\ \(optional\)|floorball\ pass\ benefit\ \(voluntary\)|floorball\ pass\ benefits\ \(voluntary\)|floorball\ pass\ benefit\ \(elective\)|floorball\ pass\ benefits\ \(elective\)|floorball\ pass\ benefit\ \(extra\)|floorball\ pass\ benefits\ \(extra\)|floorball\ pass\ benefit\ \(bonus\)|floorball\ pass\ benefits\ \(bonus\)|floorball\ pass\ benefit\ \(additional\)|floorball\ pass\ benefits\ \(additional\)|floorball\ pass\ benefit\ \(available\)|floorball\ pass\ benefits\ \(available\)|floorball\ pass\ benefit\ \(offered\)|floorball\ pass\ benefits\ \(offered\)|floorball\ pass\ benefit\ \(provided\)|floorball\ pass\ benefits\ \(provided\)|floorball\ pass\ benefit\ \(complimentary\)|floorball\ pass\ benefits\ \(complimentary\)|floorball\ pass\ benefit\ \(free\ of\ charge\)|floorball\ pass\ benefits\ \(free\ of\ charge\)|floorball\ pass\ benefit\ \(at\ no\ cost\)|floorball\ pass\ benefits\ \(at\ no\ cost\)|floorball\ pass\ benefit\ \(where\ applicable\)|floorball\ pass\ benefits\ \(where\ applicable\)|floorball\ pass\ benefit\ \(subject\ to\ availability\)|floorball\ pass\ benefits\ \(subject\ to\ availability\)|floorball\ pass\ benefit\ \(terms\ apply\)|floorball\ pass\ benefits\ \(terms\ apply\)|floorball\ pass\ benefit\ optional|floorball\ pass\ benefits\ optional|optional\ floorball\ pass\ benefit|optional\ floorball\ pass\ benefits|floorball\ pass\ optional\ benefit|floorball\ pass\ optional\ benefits|floorball\ pass\ benefit\ as\ an\ extra|floorball\ pass\ benefits\ as\ an\ extra|floorball\ pass\ benefit\ as\ a\ bonus|floorball\ pass\ benefits\ as\ a\ bonus|floorball\ pass\ benefit\ where\ applicable|floorball\ pass\ benefits\ where\ applicable|floorball\ pass\ benefit\ subject\ to\ availability|floorball\ pass\ benefits\ subject\ to\ availability|floorball\ pass\ benefit\ terms\ apply|floorball\ pass\ benefits\ terms\ apply|floorball\ pass\ benefit\ at\ no\ extra\ cost|floorball\ pass\ benefits\ at\ no\ extra\ cost|floorball\ pass\ benefit\ free\ of\ charge|floorball\ pass\ benefits\ free\ of\ charge|floorball\ pass\ benefit\ at\ no\ charge|floorball\ pass\ benefits\ at\ no\ charge|floorball\ pass\ benefit\ as\ part\ of\ compensation|floorball\ pass\ benefits\ as\ part\ of\ compensation|floorball\ pass\ benefit\ available\ now|floorball\ pass\ benefits\ available\ now|floorball\ pass\ benefit\ to\ employees|floorball\ pass\ benefits\ to\ employees|floorball\ pass\ benefit\ offering|floorball\ pass\ benefits\ offering|floorball\ pass\ benefit\ as\ well|floorball\ pass\ benefits\ as\ well|floorball\ pass\ benefit\ daily|floorball\ pass\ benefits\ daily|floorball\ pass\ benefit\ at\ work|floorball\ pass\ benefits\ at\ work|floorball\ pass\ benefit\ on\ site|floorball\ pass\ benefits\ on\ site|floorball\ pass\ benefit\ program\ at\ work|floorball\ pass\ benefit\ program\ on\ site|floorball\ pass\ benefit—included|floorball\ pass\ benefits—included|floorball\ pass\ benefit\ \&\ program|floorball\ pass\ benefits\ \&\ program|floorball\ pass\ benefit\ \(no\ cost\)|floorball\ pass\ benefits\ \(no\ cost\)|floorball\ pass\ benefit\ for\ the\ season|floorball\ pass\ benefits\ for\ the\ season|floorball\ pass\ benefit\ annual|floorball\ pass\ benefits\ annual|eligible\ for\ floorball\ pass\ benefit|eligible\ for\ floorball\ pass\ benefits|floorball\ pass\ benefit\ eligible|floorball\ pass\ benefits\ eligible|free\ floorball\ pass\ benefit\ \(optional\)|free\ floorball\ pass\ benefits\ \(optional\)|floorball\ pass\ benefit\ \(perk\)|floorball\ pass\ benefits\ \(perk\)|floorball\ pass\ benefit\ \(yearly\)|floorball\ pass\ benefits\ \(yearly\)|floorball\ pass\ benefit\ \(seasonal\)|floorball\ pass\ benefits\ \(seasonal\)|floorball\ pass\ benefit\ \(unlimited\)|floorball\ pass\ benefits\ \(unlimited\)|floorball\ pass\ benefit\ \(for\ all\)|floorball\ pass\ benefits\ \(for\ all\)|floorball\ pass\ benefit\ \(season\)|floorball\ pass\ benefits\ \(season\)|floorball\ pass\ benefit\ for\ cousin|floorball\ pass\ benefits\ for\ cousin|floorball\ pass\ benefit\ for\ son|floorball\ pass\ benefits\ for\ son|floorball\ pass\ benefit\ for\ daughter|floorball\ pass\ benefits\ for\ daughter|floorball\ pass\ benefit\ for\ brother|floorball\ pass\ benefits\ for\ brother|floorball\ pass\ benefit\ for\ sister|floorball\ pass\ benefits\ for\ sister|floorball\ pass\ benefit\ for\ husband|floorball\ pass\ benefits\ for\ husband|floorball\ pass\ benefit\ for\ wife|floorball\ pass\ benefits\ for\ wife|floorball\ pass\ benefit\ for\ niece|floorball\ pass\ benefits\ for\ niece|floorball\ pass\ benefit\ for\ nephew|floorball\ pass\ benefits\ for\ nephew|floorball\ pass\ benefit\ for\ uncle|floorball\ pass\ benefits\ for\ uncle|floorball\ pass\ benefit\ for\ aunt|floorball\ pass\ benefits\ for\ aunt|floorball\ pass\ benefit\ for\ grandchild|floorball\ pass\ benefits\ for\ grandchild|floorball\ pass\ benefit\ for\ sibling|floorball\ pass\ benefits\ for\ sibling|floorball\ pass\ benefit\ for\ parent|floorball\ pass\ benefits\ for\ parent|floorball\ pass\ benefit\ for\ mother|floorball\ pass\ benefits\ for\ mother|floorball\ pass\ benefit\ for\ father|floorball\ pass\ benefits\ for\ father|floorball\ pass\ benefit\ for\ child|floorball\ pass\ benefits\ for\ child|floorball\ pass\ benefit\ for\ spouse|floorball\ pass\ benefits\ for\ spouse|floorball\ pass\ benefit\ for\ partner|floorball\ pass\ benefits\ for\ partner|floorball\ pass\ benefit\ for\ dependent|floorball\ pass\ benefits\ for\ dependent|floorball\ pass\ benefit\ for\ retiree|floorball\ pass\ benefits\ for\ retiree|floorball\ pass\ benefit\ for\ veteran|floorball\ pass\ benefits\ for\ veteran|floorball\ pass\ benefit\ for\ senior|floorball\ pass\ benefits\ for\ senior|floorball\ pass\ benefit\ for\ grandparent|floorball\ pass\ benefits\ for\ grandparent|floorball\ pass\ benefit\ for\ toddler|floorball\ pass\ benefits\ for\ toddler|floorball\ pass\ benefit\ for\ infant|floorball\ pass\ benefits\ for\ infant|floorball\ pass\ benefit\ for\ baby|floorball\ pass\ benefits\ for\ baby|floorball\ pass\ benefit\ for\ teen|floorball\ pass\ benefits\ for\ teen|floorball\ pass\ benefit\ for\ teenager|floorball\ pass\ benefits\ for\ teenager|floorball\ pass\ benefit\ for\ adult|floorball\ pass\ benefits\ for\ adult|floorball\ pass\ benefit\ for\ woman|floorball\ pass\ benefits\ for\ woman|floorball\ pass\ benefit\ for\ man|floorball\ pass\ benefits\ for\ man|floorball\ pass\ benefit\ for\ girl|floorball\ pass\ benefits\ for\ girl|floorball\ pass\ benefit\ for\ boy|floorball\ pass\ benefits\ for\ boy)[.!)]?$/.test(x));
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
