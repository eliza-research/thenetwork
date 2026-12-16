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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:conga\ pass\ benefit|conga\ pass\ benefit\ program|conga\ pass\ provided\ benefit|conga\ pass\ allowance\ benefit|conga\ pass\ stipend\ benefit|conga\ pass\ coverage\ benefit|conga\ pass\ perk\ benefit\ program|conga\ pass\ access\ benefit\ program|conga\ pass\ benefit\ provided|employee\ conga\ pass\ benefit|conga\ pass\ benefit\ program\ provided|conga\ pass\ benefits|conga\ pass\ benefit\ included|conga\ pass\ benefit\ package|includes\ conga\ pass\ benefit|free\ conga\ pass\ benefit|conga\ pass\ benefit\-program|conga\-pass\ benefit\-program|conga\ pass\ benefit\ plan|conga\ pass\ benefit\ offered|conga\ pass\ benefits\ program|conga\ pass\-benefit|conga\-pass\ benefit|conga\-pass\-benefit|conga\ pass\-benefit\ program|conga\ pass\ benefits\ package|employee\ conga\ pass\ benefits|conga\ pass\ benefits\ included|conga\-pass\ benefits|conga\ pass\ benefits\ plan|conga\ pass\ benefits\ offered|includes\ conga\ pass\ benefits|free\ conga\ pass\ benefits|a\ conga\ pass\ benefit|the\ conga\ pass\ benefit|\(conga\ pass\ benefit\)|conga\ pass\ benefit\?|conga\ pass\ benefit:|conga\ pass\ benefits\ program\ provided|conga–pass\ benefit|a\ conga\ pass\ benefits|the\ conga\ pass\ benefits|free\ conga\ pass\ benefits\ program|includes\ conga\ pass\ benefit\ program|free\ conga\ pass\ benefit\ program|conga\ pass\ benefit\ available|conga\ pass\ benefits\ available|employee\ conga\ pass\ benefits\ program|our\ conga\ pass\ benefit|with\ conga\ pass\ benefit|conga\ pass–benefit|conga\ pass\ benefit\ for\ employees|conga\ pass\ benefits\ for\ employees|conga\ pass\ benefit\ for\ all\ employees|conga\ pass\ benefits\ for\ all\ employees|conga\ pass\ benefit\ for\ staff|conga\ pass\ benefits\ for\ staff|conga\ pass\ benefit\ for\ all\ staff|conga\ pass\ benefits\ for\ all\ staff|conga—pass\ benefit|conga\ pass—benefit|conga—pass\ benefits|conga\ pass—benefits|conga–pass\ benefits|conga\ pass–benefits|conga\ pass\-benefits|conga\-pass\-benefits|conga\ pass\-benefits\ program|conga\-pass\ benefits\ program|conga\-pass\ benefit\ program|conga\-pass\ benefit\ plan|conga\-pass\ benefits\ plan|conga\ pass\ benefit\ programs|conga\ pass\ benefits\ programs|conga\ pass\ benefits\-program|conga–pass\ benefit\ program|conga—pass\ benefit\ program|a\ conga\ pass\ benefit\ program|the\ conga\ pass\ benefit\ program|a\ conga\ pass\ benefits\ program|conga–pass–benefit|conga–pass–benefits|conga—pass—benefit|conga\ pass\ benefit\ for\ team|conga\ pass\ benefits\ for\ team|conga\ pass\ benefit\ for\ the\ team|conga\ pass\ benefits\ for\ the\ team|including\ conga\ pass\ benefit|including\ conga\ pass\ benefits|includes\ a\ conga\ pass\ benefit|includes\ the\ conga\ pass\ benefit|including\ a\ conga\ pass\ benefit|including\ the\ conga\ pass\ benefit|your\ conga\ pass\ benefit|conga\ pass\ benefit\ packages|conga\ pass\ benefit\ plans|conga\ pass\ benefits\ packages|conga\ pass\ benefits\ plans|conga\ pass\ benefit\ for\ everyone|conga\ pass\ benefits\ for\ everyone|conga\ pass\ benefit\ for\ members|conga\ pass\ benefit\ for\ workers|conga—pass—benefits|conga\ pass\ benefit\ for\ team\ members|conga\ pass\ benefits\ for\ team\ members|conga\ pass\ benefit\ for\ the\ team\ members|conga\ pass\ benefits\ for\ the\ team\ members|conga\ pass\ benefit\ for\ all\ team\ members|conga\ pass\ benefit\ for\ colleagues|conga\ pass\ benefits\ for\ colleagues|conga\ pass\ benefit\ for\ teammates|conga\ pass\ benefits\ for\ teammates|conga\ pass\ benefits\ for\ workers|conga\ pass\ benefit\ for\ all\ workers|conga\ pass\ benefit\ for\ personnel|conga\ pass\ benefits\ for\ personnel|conga\ pass\ benefits\ for\ all\ workers|conga\ pass\ benefits\ for\ all\ team\ members|conga\ pass\ benefit\ for\ all\ colleagues|conga\ pass\ benefits\ for\ all\ colleagues|conga\ pass\ benefit\ for\ all\ teammates|conga\ pass\ benefits\ for\ all\ teammates|conga\ pass\ benefit\ for\ all\ personnel|conga\ pass\ benefits\ for\ all\ personnel|conga\ pass\ benefits\ for\ all\ members|conga\ pass\ benefit\ for\ all\ members|conga\ pass\ benefit\ program\ for\ employees|conga\ pass\ benefits\ program\ for\ employees|conga\ pass\ benefit\ plan\ for\ staff|conga\ pass\ benefits\ plan\ for\ staff|conga\ pass\ benefit\ program\ for\ staff|conga\ pass\ benefit\ plan\ for\ employees|conga\ pass\ benefits\ program\ for\ staff|conga\ pass\ benefits\ plan\ for\ employees|conga\ pass\ benefit\ for\ our\ staff|conga\ pass\ benefits\ for\ our\ staff|conga\ pass\ benefit\ for\ our\ team|conga\ pass\ benefits\ for\ our\ team|conga\ pass\ benefit\ for\ our\ employees|employee\ conga\ pass\ benefit\ program|employee\ conga\ pass\ benefit\ plan|employees\ conga\ pass\ benefit\ program|staff\ conga\ pass\ benefit\ program|monthly\ conga\ pass\ benefit|monthly\ conga\ pass\ benefits|monthly\ conga\ pass\ benefit\ program|monthly\ conga\ pass\ benefits\ program|monthly\ conga\ pass\ benefit\ plan|monthly\ conga\ pass\ benefits\ plan|free\ conga\ pass\ benefit\ plan|free\ conga\ pass\ benefits\ plan|conga\ pass\ benefit\ plan\ provided|conga\ pass\ benefits\ plan\ provided|conga\ pass\ benefit\ package\ provided|our\ conga\ pass\ benefits|conga\-pass\ benefit\ for\ staff|conga\-pass\ benefits\ for\ staff|conga\-pass\ benefit\ for\ employees|conga\-pass\ benefit\ for\ team|conga\-pass\ benefit\ for\ all\ employees|conga\-pass\ benefit\ for\ all\ staff|conga\ pass\ benefit\ for\ contractors|conga\ pass\ benefits\ for\ contractors|conga\ pass\ benefit\ scheme|conga\ pass\ benefits\ scheme|a\ conga\-pass\-benefit|a\ conga\-pass\ benefit|a\ conga\ pass\-benefit|the\ conga\-pass\-benefit|the\ conga\-pass\ benefits|the\ conga\ pass\-benefits|the\ conga\-pass\-benefits|conga\-pass\ benefits\ programs|conga\-pass\-benefits\ programs|conga\ pass\-benefits\ programs|annual\ conga\ pass\ benefit|annual\ conga\ pass\ benefits|annual\ conga\ pass\ benefit\ program|annual\ conga\ pass\ benefit\ plan|conga\ pass\ benefit\ for\ interns|conga\ pass\ benefits\ for\ interns|conga\ pass\ benefit\ program\ for\ interns|generous\ conga\ pass\ benefit|generous\ conga\ pass\ benefits|conga\ pass\ benefit\ for\ you|conga\ pass\ benefits\ for\ you|with\ a\ conga\ pass\ benefit|with\ a\ conga\ pass\ benefits|conga\ pass\ benefit\ program\ for\ team|conga\ pass\ benefits\ program\ for\ team|conga\ pass\ benefit\ plan\ for\ team|conga\ pass\ benefits\ plan\ for\ team|conga\ pass\ benefit\ program\ for\ the\ team|conga\ pass\ benefit\ plan\ for\ the\ team|conga\ pass\ benefit\ program\ for\ our\ team|conga\ pass\ benefit\ plan\ for\ our\ team|conga\ pass\ benefit\ package\ for\ team|conga\ pass\ benefits\ package\ for\ team|conga\ pass\ benefit\ programs\ for\ team|conga\ pass\ benefit\ plans\ for\ team|conga\ pass\ benefit\ for\ new\ hires|conga\ pass\ benefits\ for\ new\ hires|conga\ pass\ benefit\ program\ for\ new\ hires|quarterly\ conga\ pass\ benefit|quarterly\ conga\ pass\ benefits|quarterly\ conga\ pass\ benefit\ program|quarterly\ conga\ pass\ benefit\ plan|conga\ passs\ benefit|conga\ passs\ benefits|conga\ pass\ benefit\ monthly|conga\ pass\ benefits\ monthly|wellness\ conga\ pass\ benefit|conga\ pass\ benefit\.\.\.|conga\ pass\ benefit\ program\ for\ all\ employees|conga\ pass\ benefit\ plan\ for\ all\ staff|conga\ pass\ benefit\ package\ for\ employees|conga\ pass\ benefit\ program\ for\ contractors|conga\ pass\ benefit\ scheme\ for\ employees|conga\ pass\ benefit\ available\ for\ employees|conga\ pass\ benefit\ included\ for\ staff|conga\ pass\ benefit\ stipend|conga\ pass\ benefit\ of\ \$100|conga\ pass\ benefits\ program\ for\ all\ employees|conga\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ conga\ pass\ benefit|free\ monthly\ conga\ pass\ benefits|monthly\ free\ conga\ pass\ benefit|free\ weekly\ conga\ pass\ benefit|free\ annual\ conga\ pass\ benefit|free\ quarterly\ conga\ pass\ benefit|weekly\ conga\ pass\ benefit|weekly\ conga\ pass\ benefits|daily\ conga\ pass\ benefit|daily\ conga\ pass\ benefits|generous\ conga\ pass\ benefit\ program|generous\ conga\ pass\ benefits\ program|generous\ conga\ pass\ benefit\ plan|generous\ conga\ pass\ benefit\ package|monthly\ conga\ pass\ benefit\ package|monthly\ conga\ pass\ benefits\ package|annual\ conga\ pass\ benefit\ package|quarterly\ conga\ pass\ benefit\ package|weekly\ conga\ pass\ benefit\ package|monthly\ conga\ pass\ stipend\ benefit|conga\ pass\ benefit\ entitlement|conga\ pass\ benefits\ entitlement|conga\ pass\ benefit\ offer|conga\ pass\ benefits\ offer|conga\ pass\ benefit\ perk|conga\ pass\ benefits\ perk|conga\ pass\ benefit\ available\ for\ staff|conga\ pass\ benefit\ \(included\)|conga\ pass\ benefits\ \(included\)|free\ conga\ pass\ benefit\ for\ staff|free\ conga\ pass\ benefits\ for\ staff|free\ conga\ pass\ benefit\ for\ employees|free\ conga\ pass\ benefits\ for\ employees|free\ conga\ pass\ benefit\ for\ team|free\ conga\ pass\ benefit\ for\ all\ staff|free\ conga\ pass\ benefit\ for\ our\ staff|free\ conga\ pass\ benefit\ for\ our\ team|our\ conga\ pass\ benefit\ program|our\ conga\ pass\ benefits\ program|our\ conga\ pass\ benefit\ plan|our\ conga\ pass\ benefits\ plan|our\ conga\ pass\ benefit\ package|our\ conga\ pass\ benefits\ package|your\ conga\ pass\ benefit\ program|your\ conga\ pass\ benefit\ plan|conga\ pass\ benefit\ for\ remote\ staff|conga\ pass\ benefits\ for\ remote\ staff|conga\ pass\ benefit\ for\ remote\ employees|conga\ pass\ benefits\ for\ remote\ employees|conga\ pass\ benefit\ for\ remote\ team|conga\ pass\ benefit\ for\ remote\ workers|conga\ pass\ benefit\ for\ remote\ team\ members|remote\ conga\ pass\ benefit|remote\ conga\ pass\ benefits|remote\ conga\ pass\ benefit\ program|conga\ pass\ benefit\ for\ hybrid\ staff|conga\ pass\ benefit\ for\ hybrid\ employees|hybrid\ conga\ pass\ benefit|conga\ pass\ benefit\ for\ on\-site\ staff|staff\ conga\ pass\ benefit|staff\ conga\ pass\ benefits|conga\ pass\ benefit\ schemes|conga\ pass\ benefits\ schemes|conga\ pass\ benefit\ of\ \$50|conga\ pass\ benefits\ of\ \$50|conga\ pass\ benefit\ of\ \$25|conga\ pass\ benefit\ of\ \$200|monthly\ free\ conga\ pass\ benefits|free\ monthly\ conga\ pass\ benefit\ program|with\ conga\ pass\ benefits|with\ the\ conga\ pass\ benefit|with\ the\ conga\ pass\ benefits|our\ conga\ pass\ benefit\ for\ staff|our\ conga\ pass\ benefits\ for\ staff|our\ conga\ pass\ benefit\ for\ employees|our\ conga\ pass\ benefit\ for\ team|your\ conga\ pass\ benefit\ for\ staff|conga\ pass\ benefits\ provided|conga\ pass\ benefit\ provided\ for\ staff|weekly\ conga\ pass\ benefit\ program|weekly\ conga\ pass\ benefits\ program|weekly\ conga\ pass\ benefit\ plan|daily\ conga\ pass\ benefit\ program|conga\ pass\ benefit\ for\ part\-timers|conga\ pass\ benefits\ for\ part\-timers|conga\ pass\ benefit\ for\ part\-time\ staff|conga\ pass\ benefit\ for\ full\-time\ staff|complimentary\ conga\ pass\ benefit|complimentary\ conga\ pass\ benefits|conga\ pass\ benefit\ for\ vendors|conga\ pass\ benefits\ for\ vendors|conga\ pass\ benefit\ onsite|conga\ pass\ benefits\ onsite|conga\ pass\ benefit\ on\-site|conga\ pass\ benefit\ for\ seasonal\ staff|conga\ pass\ benefits\ for\ seasonal\ staff|conga\ pass\ benefit\ for\ temporary\ staff|conga\ pass\ benefits\ for\ temporary\ staff|conga\ pass\ benefit\ for\ contract\ staff|conga\ pass\ benefits\ for\ contract\ staff|conga\ pass\ benefits\ for\ on\-site\ staff|conga\ pass\ benefits\ for\ on\-site\ employees|conga\ pass\ benefits\ for\ hybrid\ staff|conga\ pass\ benefits\ for\ hybrid\ employees|conga\ pass\ benefit\ for\ hybrid\ team|conga\ pass\ benefits\ for\ hybrid\ team|conga\ pass\ benefits\ for\ remote\ workers|conga\ pass\ benefit\ for\ on\-site\ team|conga\ pass\ benefits\ for\ on\-site\ team|conga\ pass\ benefit\ for\ on\-site\ workers|conga\ pass\ benefits\ for\ on\-site\ workers|conga\ pass\ benefit\ included\ for\ everyone|conga\ pass\ benefits\ included\ for\ everyone|conga\ pass\ benefit\ \(free\)|conga\ pass\ benefits\ \(free\)|conga\ pass\ benefit\ for\ seasonal\ employees|conga\ pass\ benefit\ for\ temporary\ employees|seasonal\ conga\ pass\ benefit|temporary\ conga\ pass\ benefit|conga\ pass\ benefit\ for\ seasonal\ workers|conga\ pass\ benefits\ for\ seasonal\ workers|conga\ pass\ benefit\ for\ contract\ workers|conga\ pass\ benefits\ for\ contract\ workers|conga\ pass\ benefit\ for\ hybrid\ workers|conga\ pass\ benefits\ for\ hybrid\ workers|conga\ pass\ benefit\ options|conga\ pass\ benefits\ options|conga\ pass\ benefit\ option|conga\ pass\ benefit\ for\ volunteers|conga\ pass\ benefits\ for\ volunteers|conga\ pass\ benefits\?|conga\ pass\ benefits:|conga\ pass\ benefits\.|conga\ pass\ benefits!|conga\ pass\ benefits\)|conga\ pass\ benefit\ included\ for\ all|employees\ conga\ pass\ benefit|employees\ conga\ pass\ benefits|a\ conga\ pass\ benefit\ for\ employees|a\ conga\ pass\ benefit\ for\ staff|the\ conga\ pass\ benefit\ for\ employees|the\ conga\ pass\ benefit\ for\ staff|conga\ pass\ benefit\ for\ the\ whole\ team|conga\ pass\ benefits\ for\ the\ whole\ team|conga\ pass\ benefit\ for\ everybody|conga\ pass\ benefits\ for\ everybody|paid\ conga\ pass\ benefit|paid\ conga\ pass\ benefits|conga\ pass\ benefit\ reimbursement|conga\ pass\ benefits\ reimbursement|conga\ pass\ benefit\ for\ new\ staff|conga\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ conga\ pass\ benefit|includes\ generous\ conga\ pass\ benefit|conga\ pass\ benefit\ for\ new\ employees|conga\ pass\ benefits\ for\ new\ employees|conga\ pass\ benefit\ for\ all|conga\ pass\ benefits\ for\ all|conga\ pass\ benefit\ for\ the\ staff|conga\ pass\ benefits\ for\ the\ staff|conga\ pass\ benefit\ for\ the\ employees|conga\ pass\ benefits\ for\ the\ employees|conga\ pass\ benefit\ for\ people|conga\ pass\ benefits\ for\ people|conga\ pass\ benefit\ for\ the\ office|conga\ pass\ benefits\ for\ the\ office|offers\ conga\ pass\ benefit|offers\ conga\ pass\ benefits|conga\ pass\ benefit\ at\ no\ cost|conga\ pass\ benefits\ at\ no\ cost|conga\ pass\ benefit\ annually|conga\ pass\ benefits\ annually|conga\ pass\ benefit\ yearly|conga\ pass\ benefits\ yearly|conga\ pass\ benefit\ for\ staff\ members|conga\ pass\ benefits\ for\ staff\ members|conga\ pass\ benefit\ of\ \$75|conga\ pass\ benefit\ of\ \$150|conga\ pass\ benefit\ of\ \$1000|yearly\ conga\ pass\ benefit|yearly\ conga\ pass\ benefits|we\ offer\ a\ conga\ pass\ benefit|we\ offer\ conga\ pass\ benefit|conga\ pass\ benefit\ applies|conga\ pass\ benefits\ apply|conga\ pass\ benefit\ eligibility|conga\ pass\ benefits\ eligibility|conga\ pass\ benefit\ for\ freelancers|conga\ pass\ benefits\ for\ freelancers|conga\ pass\ benefit\ for\ gig\ workers|conga\ pass\ benefit\ for\ shift\ workers|conga\ pass\ benefit\ for\ night\ staff|conga\ pass\ benefit\ for\ weekend\ staff|conga\ pass\ benefit\ for\ hourly\ staff|conga\ pass\ benefit\ for\ managers|conga\ pass\ benefit\ for\ directors|conga\ pass\ benefit\ for\ drivers|conga\ pass\ benefit\ for\ nurses|conga\ pass\ benefit\ for\ trainees|conga\ pass\ benefit\ for\ part\-time\ workers|conga\ pass\ benefits\ for\ part\-time\ workers|conga\ pass\ benefit\ for\ full\-time\ workers|conga\ pass\ benefits\ for\ full\-time\ workers|conga\ pass\ benefit\ for\ our\ contractors|conga\ pass\ benefits\ for\ our\ contractors|conga\ pass\ benefit\ of\ \$250|conga\ pass\ benefit\ of\ \$300|conga\ pass\ benefit\ worth\ \$100|conga\ pass\ benefit\ worth\ \$500|conga\ pass\ benefit\ up\ to\ \$100|conga\ pass\ benefits\ up\ to\ \$100|conga\ pass\ benefit\ \(monthly\)|conga\ pass\ benefits\ \(monthly\)|conga\ pass\ benefit\ \(remote\)|conga\ pass\ benefit\ \(for\ employees\)|conga\ pass\ benefit\ subsidy|conga\ pass\ benefit\ discount|conga\ pass\ benefit\ voucher|subsidized\ conga\ pass\ benefit|subsidized\ conga\ pass\ benefits|company\ conga\ pass\ benefit|company\ conga\ pass\ benefits|conga\ pass\ benefit\ –\ program|conga\ pass\ benefit\ –\ included|conga\ pass\ benefit!!|conga\ pass\ benefits!!|conga\ pass\ benefit!\?|conga\ pass\ benefit\ for\ students|conga\ pass\ benefits\ for\ students|conga\ pass\ benefit\ for\ learners|conga\ pass\ benefits\ for\ learners|conga\ pass\ benefit\ for\ pupils|conga\ pass\ benefit\ for\ teachers|conga\ pass\ benefit\ for\ parents|conga\ pass\ benefit\ for\ graduates|conga\ pass\ benefit\ for\ alumni|conga\ pass\ benefit\ for\ a\ student|student\ conga\ pass\ benefit|student\ conga\ pass\ benefits|conga\ pass\ benefit\ credit|conga\ pass\ benefits\ credit|conga\ pass\ benefit\ credits|conga\ pass\ benefit\ worth\ \$250|conga\ pass\ benefits\ worth\ \$250|conga\ pass\ benefit\ worth\ \$50|conga\ pass\ benefit\ worth\ \$200|conga\ pass\ benefit\ worth\ \$75|conga\ pass\ benefit\ worth\ \$150|conga\ pass\ benefit\ of\ \$500|conga\ pass\ benefits\ of\ \$500|conga\ pass\ benefit\ up\ to\ \$250|conga\ pass\ benefits\ up\ to\ \$250|conga\ pass\ benefit\ allowance|conga\ pass\ benefits\ allowance|conga\ pass\ benefit\ cashback|conga\ pass\ benefit\ rebate|conga\ pass\ benefit\ refund|conga\ pass\ benefit\-programs|conga\ pass\ benefits\-programs|conga\ pass\ benefit\-plans|conga\ pass\ benefit\-packages|conga\ pass\ benefit–program|conga\ pass\ benefit–programs|conga\ pass\ benefit–plan|conga\ pass\ benefit–plans|conga\ pass\ benefit–package|conga\ pass\ benefit–packages|conga\ pass\ benefits–program|conga\ pass\ benefits–programs|conga\ pass\ benefit—program|conga\ pass\ benefit—programs|conga\ pass\ benefit—plan|conga\ pass\ benefit—package|conga\ pass\ benefit\ \(staff\)|conga\ pass\ benefits\ \(staff\)|conga\ pass\ benefit\ \(employees\)|conga\ pass\ benefit\ \(team\)|conga\ pass\ benefit\ \(all\ staff\)|conga\ pass\ benefit\ \(everyone\)|conga\ pass\ benefit\ \(for\ staff\)|no\ conga\ pass\ benefit|no\ conga\ pass\ benefits|conga\ pass\ benefit\ policy|conga\ pass\ benefits\ policy|conga\ pass\ benefit\ policies|conga\ pass\ benefits–plan|conga\ pass\ benefits–plans|conga\ pass\ benefits–package|conga\ pass\ benefits–packages|conga\ pass\ benefits—program|conga\ pass\ benefits—programs|conga\ pass\ benefits—plan|conga\ pass\ benefits—plans|conga\ pass\ benefits—package|conga\ pass\ benefits—packages|conga\ pass\ benefit—plans|conga\ pass\ benefit—packages|conga\ pass\ benefit\-perk|conga\ pass\ benefit\-perks|conga\ pass\ benefits\-perk|conga\ pass\ benefit\-scheme|conga\ pass\ benefit\-schemes|conga\ pass\ benefit\-option|conga\ pass\ benefit\-options|conga\ pass\ benefit\-policy|conga\ pass\ benefit\-policies|conga\ pass\ benefit\-entitlement|conga\ pass\ benefit\-reimbursement|conga\ pass\ benefit\-stipend|conga\ pass\ benefit\-allowance|a\ conga\ pass\ benefit\ plan|a\ conga\ pass\ benefit\ plans|a\ conga\ pass\ benefit\ package|a\ conga\ pass\ benefit\ packages|a\ conga\ pass\ benefits\ plan|a\ conga\ pass\ benefits\ package|a\ conga\ pass\ benefit\ perk|a\ conga\ pass\ benefit\ scheme|a\ conga\ pass\ benefit\ policy|the\ conga\ pass\ benefit\ plan|the\ conga\ pass\ benefit\ package|the\ conga\ pass\ benefits\ plan|the\ conga\ pass\ benefits\ package|the\ conga\ pass\ benefit\ perk|the\ conga\ pass\ benefit\ scheme|conga\ pass\ benefit\ today|conga\ pass\ benefits\ today|conga\ pass\ benefit\ now|conga\ pass\ benefits\ now|conga\ pass\ benefit\ plan\ today|conga\ pass\ benefit\ program\ today|conga\ pass\ benefit\ of\ \$400|conga\ pass\ benefits\ of\ \$400|conga\ pass\ benefit\ worth\ \$400|conga\ pass\ benefits\ worth\ \$400|conga\ pass\ benefit\ up\ to\ \$400|conga\ pass\ benefits\ up\ to\ \$400|conga\ pass\ benefit\ of\ \$600|conga\ pass\ benefits\ of\ \$600|conga\ pass\ benefit\ worth\ \$600|conga\ pass\ benefits\ worth\ \$600|conga\ pass\ benefit\ up\ to\ \$600|conga\ pass\ benefits\ up\ to\ \$600|conga\ pass\ benefit\ of\ \$800|conga\ pass\ benefits\ of\ \$800|conga\ pass\ benefit\ worth\ \$800|conga\ pass\ benefits\ worth\ \$800|conga\ pass\ benefit\ up\ to\ \$800|conga\ pass\ benefits\ up\ to\ \$800|conga\ pass\ benefit\ for\ dads|conga\ pass\ benefits\ for\ dads|conga\ pass\ benefit\ for\ fathers|conga\ pass\ benefits\ for\ fathers|conga\ pass\ benefits\ for\ parents|conga\ pass\ benefit\ for\ crew|conga\ pass\ benefits\ for\ crew|conga\ pass\ benefit\ for\ aides|conga\ pass\ benefits\ for\ aides|conga\ pass\ benefit\ for\ temps|conga\ pass\ benefits\ for\ temps|conga\ pass\ benefit\ for\ helpers|conga\ pass\ benefits\ for\ helpers|conga\ pass\ benefit\ for\ apprentices|conga\ pass\ benefits\ for\ apprentices|conga\ pass\ benefit\ for\ applicants|conga\ pass\ benefits\ for\ applicants|conga\ pass\ benefit\ for\ candidates|conga\ pass\ benefits\ for\ candidates|conga\ pass\ benefit\ for\ executives|conga\ pass\ benefits\ for\ executives|conga\ pass\ benefit\ bonus|conga\ pass\ benefits\ bonus|conga\ pass\ benefit\ grant|conga\ pass\ benefits\ grant|conga\ pass\ benefit\ points|conga\ pass\ benefits\ points|conga\ pass\ benefit\ reward|conga\ pass\ benefits\ reward|conga\ pass\ benefit\ coverage|conga\ pass\ benefits\ coverage|conga\ pass\ benefit\ fund|conga\ pass\ benefits\ fund|conga\ pass\ benefit\ support|conga\ pass\ benefits\ support|additional\ conga\ pass\ benefit|additional\ conga\ pass\ benefits|extra\ conga\ pass\ benefit|extra\ conga\ pass\ benefits|conga\ pass\ benefit\ \$400|conga\ pass\ benefits\ \$400|conga\ pass\ benefit\ \$600|conga\ pass\ benefits\ \$600|conga\ pass\ benefit\ \$800|conga\ pass\ benefits\ \$800|conga\ pass\ benefit\ \$900|conga\ pass\ benefits\ \$900|conga\ pass\ benefit\ of\ \$900|conga\ pass\ benefits\ of\ \$900|conga\ pass\ benefit\ worth\ \$900|conga\ pass\ benefits\ worth\ \$900|conga\ pass\ benefit\ up\ to\ \$900|conga\ pass\ benefits\ up\ to\ \$900|conga\ pass\ benefit\ for\ moms|conga\ pass\ benefits\ for\ moms|conga\ pass\ benefit\ for\ mothers|conga\ pass\ benefits\ for\ mothers|conga\ pass\ benefit\ for\ kids|conga\ pass\ benefits\ for\ kids|conga\ pass\ benefit\ for\ children|conga\ pass\ benefits\ for\ children|conga\ pass\ benefit\ for\ seniors|conga\ pass\ benefits\ for\ seniors|conga\ pass\ benefit\ for\ retirees|conga\ pass\ benefits\ for\ retirees|conga\ pass\ benefit\ for\ veterans|conga\ pass\ benefits\ for\ veterans|conga\ pass\ benefit\ for\ spouses|conga\ pass\ benefits\ for\ spouses|conga\ pass\ benefit\ for\ partners|conga\ pass\ benefits\ for\ partners|conga\ pass\ benefit\ for\ families|conga\ pass\ benefits\ for\ families|conga\ pass\ benefit\ for\ dependents|conga\ pass\ benefits\ for\ dependents|conga\ pass\ benefit\ card|conga\ pass\ benefits\ card|conga\ pass\ benefit\ pass|conga\ pass\ benefits\ pass|conga\ pass\ benefit\ access|conga\ pass\ benefits\ access|conga\ pass\ benefit\ entry|conga\ pass\ benefits\ entry|conga\ pass\ benefit\ \$1000|conga\ pass\ benefits\ \$1000|conga\ pass\ benefit\ worth\ \$1000|conga\ pass\ benefits\ worth\ \$1000|conga\ pass\ benefit\ up\ to\ \$1000|conga\ pass\ benefits\ up\ to\ \$1000|conga\ pass\ benefit\ \$125|conga\ pass\ benefits\ \$125|conga\ pass\ benefit\ \$175|conga\ pass\ benefits\ \$175|conga\ pass\ benefit\ for\ grandparents|conga\ pass\ benefits\ for\ grandparents|conga\ pass\ benefit\ for\ toddlers|conga\ pass\ benefits\ for\ toddlers|conga\ pass\ benefit\ for\ infants|conga\ pass\ benefits\ for\ infants|conga\ pass\ benefit\ for\ babies|conga\ pass\ benefits\ for\ babies|conga\ pass\ benefit\ for\ teens|conga\ pass\ benefits\ for\ teens|conga\ pass\ benefit\ for\ teenagers|conga\ pass\ benefits\ for\ teenagers|conga\ pass\ benefit\ for\ adults|conga\ pass\ benefits\ for\ adults|conga\ pass\ benefit\ for\ women|conga\ pass\ benefits\ for\ women|conga\ pass\ benefit\ for\ men|conga\ pass\ benefits\ for\ men|conga\ pass\ benefit\ for\ girls|conga\ pass\ benefits\ for\ girls|conga\ pass\ benefit\ for\ boys|conga\ pass\ benefits\ for\ boys|conga\ pass\ benefit\ ticket|conga\ pass\ benefits\ ticket|conga\ pass\ benefits\ voucher|conga\ pass\ benefit\ membership|conga\ pass\ benefits\ membership|conga\ pass\ benefit\ subscription|conga\ pass\ benefits\ subscription|conga\ pass\ benefit\ \$1500|conga\ pass\ benefits\ \$1500|conga\ pass\ benefit\ worth\ \$1500|conga\ pass\ benefits\ worth\ \$1500|conga\ pass\ benefit\ up\ to\ \$1500|conga\ pass\ benefits\ up\ to\ \$1500|conga\ pass\ benefit\ \$225|conga\ pass\ benefits\ \$225|conga\ pass\ benefit\ \$275|conga\ pass\ benefits\ \$275|conga\ pass\ benefit\ is\ included|conga\ pass\ benefits\ are\ included|conga\ pass\ benefit\ is\ provided|conga\ pass\ benefits\ are\ provided|conga\ pass\ benefit\ \-\ included|conga\ pass\ benefits\ \-\ included|conga\ pass\ benefit\ \-\ provided|conga\ pass\ benefits\ \-\ provided|a\ monthly\ conga\ pass\ benefit|a\ monthly\ conga\ pass\ benefits|the\ monthly\ conga\ pass\ benefit|conga\ pass\ benefit\ per\ month|conga\ pass\ benefits\ per\ month|conga\ pass\ benefit\ per\ year|conga\ pass\ benefits\ per\ year|conga\ pass\ benefit\ \(worth\ \$100\)|conga\ pass\ benefits\ \(worth\ \$100\)|conga\ pass\ benefit\ \&\ more|conga\ pass\ benefits\ \&\ more|conga\ pass\ benefit\ from\ day\ one|conga\ pass\ benefits\ from\ day\ one|conga\ pass\ benefit\ for\ every\ employee|conga\ pass\ benefits\ for\ every\ employee|conga\ pass\ benefit\ for\ each\ employee|conga\ pass\ benefits\ for\ each\ employee|conga\ pass\ benefit\ for\ every\ worker|conga\ pass\ benefits\ for\ every\ worker|conga\ pass\ benefit\ for\ each\ worker|conga\ pass\ benefits\ for\ each\ worker|conga\ pass\ benefit\ for\ employee|conga\ pass\ benefits\ for\ employee|conga\ pass\ benefit\ for\ worker|conga\ pass\ benefits\ for\ worker|conga\ pass\ benefit\ for\ all\ the\ staff|conga\ pass\ benefits\ for\ all\ the\ staff|conga\ pass\ benefit\ for\ all\ the\ employees|conga\ pass\ benefits\ for\ all\ the\ employees|conga\ pass\ benefit\ perks|conga\ pass\ benefits\ perks|conga\ pass\ benefit\ weekly|conga\ pass\ benefits\ weekly|conga\ pass\ benefit\ \$700|conga\ pass\ benefits\ \$700|conga\ pass\ benefit\ \$500|conga\ pass\ benefits\ \$500|conga\ pass\ benefit\ worth\ \$950|conga\ pass\ benefits\ worth\ \$950|conga\ pass\ benefit\ worth\ \$700|conga\ pass\ benefits\ worth\ \$700|conga\ pass\ benefit\ up\ to\ \$700|conga\ pass\ benefits\ up\ to\ \$700|conga\ pass\ benefit\ for\ sons|conga\ pass\ benefits\ for\ sons|conga\ pass\ benefit\ for\ daughters|conga\ pass\ benefits\ for\ daughters|conga\ pass\ benefit\ for\ siblings|conga\ pass\ benefits\ for\ siblings|conga\ pass\ benefit\ for\ brothers|conga\ pass\ benefits\ for\ brothers|conga\ pass\ benefit\ for\ sisters|conga\ pass\ benefits\ for\ sisters|conga\ pass\ benefit\ for\ husbands|conga\ pass\ benefits\ for\ husbands|conga\ pass\ benefit\ for\ wives|conga\ pass\ benefits\ for\ wives|conga\ pass\ benefit\ for\ grandchildren|conga\ pass\ benefits\ for\ grandchildren|conga\ pass\ benefit\ for\ nieces|conga\ pass\ benefits\ for\ nieces|conga\ pass\ benefit\ for\ nephews|conga\ pass\ benefits\ for\ nephews|conga\ pass\ benefit\ for\ uncles|conga\ pass\ benefits\ for\ uncles|conga\ pass\ benefit\ for\ aunts|conga\ pass\ benefits\ for\ aunts|conga\ pass\ benefit\ for\ cousins|conga\ pass\ benefits\ for\ cousins|conga\ pass\ benefit\ wallet|conga\ pass\ benefits\ wallet|conga\ pass\ benefit\ gift|conga\ pass\ benefits\ gift|conga\ pass\ benefit\ coupon|conga\ pass\ benefits\ coupon|conga\ pass\ benefit\ deal|conga\ pass\ benefits\ deal|conga\ pass\ benefit\ credit\ card|conga\ pass\ benefits\ credit\ card|conga\ pass\ benefit\ gift\ card|conga\ pass\ benefits\ gift\ card|conga\ pass\ benefit\ \$2000|conga\ pass\ benefits\ \$2000|conga\ pass\ benefit\ worth\ \$2000|conga\ pass\ benefits\ worth\ \$2000|conga\ pass\ benefit\ up\ to\ \$2000|conga\ pass\ benefits\ up\ to\ \$2000|conga\ pass\ benefit\ \$325|conga\ pass\ benefits\ \$325|conga\ pass\ benefit\ \$375|conga\ pass\ benefits\ \$375|conga\ pass\ benefit…|conga\ pass\ benefits…|conga\ pass\ benefit\ …|conga\ pass\ benefits\ …|conga\ pass\ benefit\-|conga\ pass\ benefits\-|conga\ pass\ benefit\ \-|conga\ pass\ benefits\ \-|conga\ pass\ benefit–|conga\ pass\ benefits–|conga\ pass\ benefit—|conga\ pass\ benefits—|conga\ pass\ benefit\ wallet\ for\ employees|conga\ pass\ benefits\ wallet\ for\ employees|conga\ pass\ benefit\ wallet\ for\ staff|conga\ pass\ benefits\ wallet\ for\ staff|conga\ pass\ benefit\ for\ in\-laws|conga\ pass\ benefits\ for\ in\-laws|conga\ pass\ benefit\ for\ stepchildren|conga\ pass\ benefits\ for\ stepchildren|conga\ pass\ benefit\ for\ stepkids|conga\ pass\ benefits\ for\ stepkids|conga\ pass\ benefit\ for\ foster\ children|conga\ pass\ benefits\ for\ foster\ children|conga\ pass\ benefit\ for\ adopted\ children|conga\ pass\ benefits\ for\ adopted\ children|conga\ pass\ benefit\ for\ godchildren|conga\ pass\ benefits\ for\ godchildren|conga\ pass\ benefit\ for\ grandsons|conga\ pass\ benefits\ for\ grandsons|conga\ pass\ benefit\ for\ granddaughters|conga\ pass\ benefits\ for\ granddaughters|conga\ pass\ benefit\ for\ great\-grandchildren|conga\ pass\ benefits\ for\ great\-grandchildren|conga\ pass\ benefit\ for\ parents\-in\-law|conga\ pass\ benefits\ for\ parents\-in\-law|conga\ pass\ benefit\ for\ mothers\-in\-law|conga\ pass\ benefits\ for\ mothers\-in\-law|conga\ pass\ benefit\ for\ fathers\-in\-law|conga\ pass\ benefits\ for\ fathers\-in\-law|conga\ pass\ benefit\ for\ sisters\-in\-law|conga\ pass\ benefits\ for\ sisters\-in\-law|conga\ pass\ benefit\ for\ brothers\-in\-law|conga\ pass\ benefits\ for\ brothers\-in\-law|conga\ pass\ benefit\ check|conga\ pass\ benefits\ check|conga\ pass\ benefit\ payout|conga\ pass\ benefits\ payout|conga\ pass\ benefit\ app|conga\ pass\ benefits\ app|conga\ pass\ benefit\ portal|conga\ pass\ benefits\ portal|conga\ pass\ benefit\ account|conga\ pass\ benefits\ account|conga\ pass\ benefit\ balance|conga\ pass\ benefits\ balance|conga\ pass\ benefit\ \$2500|conga\ pass\ benefits\ \$2500|conga\ pass\ benefit\ worth\ \$2500|conga\ pass\ benefits\ worth\ \$2500|conga\ pass\ benefit\ up\ to\ \$2500|conga\ pass\ benefits\ up\ to\ \$2500|conga\ pass\ benefit\ \$100|conga\ pass\ benefits\ \$100|conga\ pass\ benefit\ \$425|conga\ pass\ benefits\ \$425|conga\ pass\ benefit\ \$475|conga\ pass\ benefits\ \$475|conga\ pass\ benefit\ each\ month|conga\ pass\ benefits\ each\ month|conga\ pass\ benefit\ every\ month|conga\ pass\ benefits\ every\ month|conga\ pass\ benefit\ each\ year|conga\ pass\ benefits\ each\ year|conga\ pass\ benefit\ every\ year|conga\ pass\ benefits\ every\ year|conga\ pass\ benefit\ each\ week|conga\ pass\ benefits\ each\ week|conga\ pass\ benefit\ every\ week|conga\ pass\ benefits\ every\ week|conga\ pass\ benefit\ each\ day|conga\ pass\ benefits\ each\ day|conga\ pass\ benefit\ every\ day|conga\ pass\ benefits\ every\ day|conga\ pass\ benefit\ per\ week|conga\ pass\ benefits\ per\ week|conga\ pass\ benefit\ per\ day|conga\ pass\ benefits\ per\ day|conga\ pass\ benefit;|conga\ pass\ benefits;|conga\ pass\ benefit,|conga\ pass\ benefits,|conga\ pass\ benefit\ check\ for\ employees|conga\ pass\ benefits\ check\ for\ employees|conga\ pass\ benefit\ account\ for\ staff|conga\ pass\ benefits\ account\ for\ staff|free\ conga\ pass\ benefits\ for\ all\ staff|free\ conga\ pass\ benefit\ for\ all\ employees|free\ conga\ pass\ benefits\ for\ all\ employees|free\ conga\ pass\ benefits\ for\ team|free\ conga\ pass\ benefit\ for\ volunteers|free\ conga\ pass\ benefits\ for\ volunteers|free\ conga\ pass\ benefit\ for\ workers|free\ conga\ pass\ benefits\ for\ workers|free\ conga\ pass\ benefit\ for\ everyone|free\ conga\ pass\ benefits\ for\ everyone|free\ conga\ pass\ benefit\ for\ team\ members|free\ conga\ pass\ benefits\ for\ team\ members|free\ conga\ pass\ benefit\ for\ colleagues|free\ conga\ pass\ benefits\ for\ colleagues|includes\ conga\ pass\ benefit\ for\ staff|includes\ conga\ pass\ benefits\ for\ staff|includes\ conga\ pass\ benefit\ for\ employees|includes\ conga\ pass\ benefits\ for\ employees|includes\ conga\ pass\ benefit\ for\ all\ staff|includes\ conga\ pass\ benefits\ for\ all\ staff|includes\ conga\ pass\ benefit\ for\ all\ employees|includes\ conga\ pass\ benefits\ for\ all\ employees|includes\ conga\ pass\ benefit\ for\ team|includes\ conga\ pass\ benefits\ for\ team|includes\ conga\ pass\ benefit\ for\ volunteers|includes\ conga\ pass\ benefits\ for\ volunteers|includes\ conga\ pass\ benefit\ for\ workers|includes\ conga\ pass\ benefits\ for\ workers|includes\ conga\ pass\ benefit\ for\ everyone|includes\ conga\ pass\ benefits\ for\ everyone|includes\ conga\ pass\ benefit\ for\ team\ members|includes\ conga\ pass\ benefits\ for\ team\ members|includes\ conga\ pass\ benefit\ for\ colleagues|includes\ conga\ pass\ benefits\ for\ colleagues|with\ conga\ pass\ benefit\ for\ staff|with\ conga\ pass\ benefits\ for\ staff|with\ conga\ pass\ benefit\ for\ employees|with\ conga\ pass\ benefits\ for\ employees|with\ conga\ pass\ benefit\ for\ all\ staff|with\ conga\ pass\ benefits\ for\ all\ staff|with\ conga\ pass\ benefit\ for\ all\ employees|with\ conga\ pass\ benefits\ for\ all\ employees|with\ conga\ pass\ benefit\ for\ team|with\ conga\ pass\ benefits\ for\ team|with\ conga\ pass\ benefit\ for\ volunteers|with\ conga\ pass\ benefits\ for\ volunteers|with\ conga\ pass\ benefit\ for\ workers|with\ conga\ pass\ benefits\ for\ workers|with\ conga\ pass\ benefit\ for\ everyone|with\ conga\ pass\ benefits\ for\ everyone|with\ conga\ pass\ benefit\ for\ team\ members|with\ conga\ pass\ benefits\ for\ team\ members|with\ conga\ pass\ benefit\ for\ colleagues|with\ conga\ pass\ benefits\ for\ colleagues|our\ conga\ pass\ benefits\ for\ employees|our\ conga\ pass\ benefit\ for\ all\ staff|our\ conga\ pass\ benefits\ for\ all\ staff|our\ conga\ pass\ benefit\ for\ all\ employees|our\ conga\ pass\ benefits\ for\ all\ employees|our\ conga\ pass\ benefits\ for\ team|our\ conga\ pass\ benefit\ for\ volunteers|our\ conga\ pass\ benefits\ for\ volunteers|our\ conga\ pass\ benefit\ for\ workers|our\ conga\ pass\ benefits\ for\ workers|our\ conga\ pass\ benefit\ for\ everyone|our\ conga\ pass\ benefits\ for\ everyone|our\ conga\ pass\ benefit\ for\ team\ members|our\ conga\ pass\ benefits\ for\ team\ members|our\ conga\ pass\ benefit\ for\ colleagues|our\ conga\ pass\ benefits\ for\ colleagues|your\ conga\ pass\ benefits\ for\ staff|your\ conga\ pass\ benefit\ for\ employees|your\ conga\ pass\ benefits\ for\ employees|your\ conga\ pass\ benefit\ for\ all\ staff|your\ conga\ pass\ benefits\ for\ all\ staff|your\ conga\ pass\ benefit\ for\ all\ employees|your\ conga\ pass\ benefits\ for\ all\ employees|your\ conga\ pass\ benefit\ for\ team|your\ conga\ pass\ benefits\ for\ team|your\ conga\ pass\ benefit\ for\ volunteers|your\ conga\ pass\ benefits\ for\ volunteers|your\ conga\ pass\ benefit\ for\ workers|your\ conga\ pass\ benefits\ for\ workers|your\ conga\ pass\ benefit\ for\ everyone|your\ conga\ pass\ benefits\ for\ everyone|your\ conga\ pass\ benefit\ for\ team\ members|your\ conga\ pass\ benefits\ for\ team\ members|your\ conga\ pass\ benefit\ for\ colleagues|your\ conga\ pass\ benefits\ for\ colleagues|conga\ pass\ benefit\ for\ widows|conga\ pass\ benefits\ for\ widows|conga\ pass\ benefit\ for\ widowers|conga\ pass\ benefits\ for\ widowers|conga\ pass\ benefit\ for\ orphans|conga\ pass\ benefits\ for\ orphans|conga\ pass\ benefit\ for\ foster\ parents|conga\ pass\ benefits\ for\ foster\ parents|conga\ pass\ benefit\ for\ single\ parents|conga\ pass\ benefits\ for\ single\ parents|conga\ pass\ benefit\ for\ new\ parents|conga\ pass\ benefits\ for\ new\ parents|conga\ pass\ benefit\ for\ expecting\ mothers|conga\ pass\ benefits\ for\ expecting\ mothers|conga\ pass\ benefit\ for\ pregnant\ women|conga\ pass\ benefits\ for\ pregnant\ women|conga\ pass\ benefit\ helpline|conga\ pass\ benefits\ helpline|conga\ pass\ benefit\ hotline|conga\ pass\ benefits\ hotline|conga\ pass\ benefit\ center|conga\ pass\ benefits\ center|conga\ pass\ benefit\ centre|conga\ pass\ benefits\ centre|conga\ pass\ benefit\ office|conga\ pass\ benefits\ office|conga\ pass\ benefit\ desk|conga\ pass\ benefits\ desk|conga\ pass\ benefit\ line|conga\ pass\ benefits\ line|conga\ pass\ benefit\ \$3000|conga\ pass\ benefits\ \$3000|conga\ pass\ benefit\ worth\ \$3000|conga\ pass\ benefits\ worth\ \$3000|conga\ pass\ benefit\ up\ to\ \$3000|conga\ pass\ benefits\ up\ to\ \$3000|conga\ pass\ benefit\ \$525|conga\ pass\ benefits\ \$525|conga\ pass\ benefit\ \$575|conga\ pass\ benefits\ \$575|conga\ pass\ benefit\ twice\ a\ month|conga\ pass\ benefits\ twice\ a\ month|conga\ pass\ benefit\ twice\ a\ year|conga\ pass\ benefits\ twice\ a\ year|conga\ pass\ benefit\ once\ a\ month|conga\ pass\ benefits\ once\ a\ month|conga\ pass\ benefit\ once\ a\ year|conga\ pass\ benefits\ once\ a\ year|conga\ pass\ benefit\.\.|conga\ pass\ benefits\.\.|free\ conga\-pass\ benefit|free\ conga\-pass\ benefits|includes\ conga\-pass\ benefit|includes\ conga\-pass\ benefits|with\ conga\-pass\ benefit|with\ conga\-pass\ benefits|our\ conga\-pass\ benefit|our\ conga\-pass\ benefits|your\ conga\-pass\ benefit|your\ conga\-pass\ benefits|a\ conga\-pass\ benefits|the\ conga\-pass\ benefit|monthly\ conga\-pass\ benefit|monthly\ conga\-pass\ benefits|annual\ conga\-pass\ benefit|annual\ conga\-pass\ benefits|generous\ conga\-pass\ benefit|generous\ conga\-pass\ benefits|paid\ conga\-pass\ benefit|paid\ conga\-pass\ benefits|conga\-pass\ benefits\ for\ employees|conga\-pass\ benefits\ for\ all\ staff|conga\-pass\ benefits\ for\ all\ employees|conga\-pass\ benefits\ for\ team|conga\-pass\ benefit\ for\ volunteers|conga\-pass\ benefits\ for\ volunteers|conga\-pass\ benefit\ for\ workers|conga\-pass\ benefits\ for\ workers|conga\-pass\ benefit\ for\ everyone|conga\-pass\ benefits\ for\ everyone|conga\-pass\ benefit\ for\ team\ members|conga\-pass\ benefits\ for\ team\ members|conga\-pass\ benefit\ for\ colleagues|conga\-pass\ benefits\ for\ colleagues|conga\-pass\ benefit\ for\ contractors|conga\-pass\ benefits\ for\ contractors|conga\-pass\ benefit\ for\ interns|conga\-pass\ benefits\ for\ interns|conga\-pass\ benefit\ package|conga\-pass\ benefits\ package|conga\-pass\ benefit\ scheme|conga\-pass\ benefits\ scheme|conga\-pass\ benefit\ policy|conga\-pass\ benefits\ policy|conga\-pass\ benefit\ perk|conga\-pass\ benefits\ perk|conga\-pass\ benefit\ options|conga\-pass\ benefits\ options|conga\ pass\ benefit\ \$3500|conga\ pass\ benefits\ \$3500|conga\ pass\ benefit\ worth\ \$3500|conga\ pass\ benefits\ worth\ \$3500|conga\ pass\ benefit\ up\ to\ \$3500|conga\ pass\ benefits\ up\ to\ \$3500|conga\ pass\ benefit\ \$625|conga\ pass\ benefits\ \$625|conga\ pass\ benefit\ \$675|conga\ pass\ benefits\ \$675|conga\ pass\ benefit\ for\ stepparents|conga\ pass\ benefits\ for\ stepparents|conga\ pass\ benefit\ for\ stepmothers|conga\ pass\ benefits\ for\ stepmothers|conga\ pass\ benefit\ for\ stepfathers|conga\ pass\ benefits\ for\ stepfathers|conga\ pass\ benefit\ for\ godparents|conga\ pass\ benefits\ for\ godparents|conga\ pass\ benefit\ for\ godmothers|conga\ pass\ benefits\ for\ godmothers|conga\ pass\ benefit\ for\ godfathers|conga\ pass\ benefits\ for\ godfathers|conga\ pass\ benefit\ for\ boyfriends|conga\ pass\ benefits\ for\ boyfriends|conga\ pass\ benefit\ for\ girlfriends|conga\ pass\ benefits\ for\ girlfriends|conga\ pass\ benefit\ marketplace|conga\ pass\ benefits\ marketplace|conga\ pass\ benefit\ store|conga\ pass\ benefits\ store|conga\ pass\ benefit\ shop|conga\ pass\ benefits\ shop|conga\ pass\ benefit\ catalog|conga\ pass\ benefits\ catalog|conga\ pass\ benefit\ catalogue|conga\ pass\ benefits\ catalogue|conga\ pass\ benefit\ directory|conga\ pass\ benefits\ directory|conga\ pass\ benefit\ guide|conga\ pass\ benefits\ guide|conga\ pass\ benefit\ handbook|conga\ pass\ benefits\ handbook|conga\ pass\ benefit\ every\ other\ month|conga\ pass\ benefits\ every\ other\ month|conga\ pass\ benefit\ every\ other\ year|conga\ pass\ benefits\ every\ other\ year|conga\ pass\ benefit\ every\ other\ week|conga\ pass\ benefits\ every\ other\ week|conga\ pass\ benefit\ twice\ weekly|conga\ pass\ benefits\ twice\ weekly|conga\ pass\ benefit\ twice\ monthly|conga\ pass\ benefits\ twice\ monthly|conga\ pass\ benefit\ twice\ yearly|conga\ pass\ benefits\ twice\ yearly|conga\ pass\ benefit\ once\ weekly|conga\ pass\ benefits\ once\ weekly|conga\ pass\ benefits\.\.\.|"conga\ pass\ benefit"|"conga\ pass\ benefits"|'conga\ pass\ benefit'|'conga\ pass\ benefits'|“conga\ pass\ benefit”|“conga\ pass\ benefits”|‘conga\ pass\ benefit’|‘conga\ pass\ benefits’|\[conga\ pass\ benefit\]|\[conga\ pass\ benefits\]|\{conga\ pass\ benefit\}|\{conga\ pass\ benefits\}|«conga\ pass\ benefit»|«conga\ pass\ benefits»|\(conga\ pass\ benefit|\(conga\ pass\ benefits|\[conga\ pass\ benefit|\[conga\ pass\ benefits|conga​\ pass\ benefit|conga​\ pass\ benefits|conga\ pass\ bene​fit|conga\ pass\ bene​fits|conga‌\ pass\ benefit|conga‌\ pass\ benefits|conga\ pass\ bene‌fit|conga\ pass\ bene‌fits|conga‍\ pass\ benefit|conga‍\ pass\ benefits|conga\ pass\ bene‍fit|conga\ pass\ bene‍fits|conga­\ pass\ benefit|conga­\ pass\ benefits|conga\ pass\ bene­fit|conga\ pass\ bene­fits|conga⁠\ pass\ benefit|conga⁠\ pass\ benefits|conga\ pass\ bene⁠fit|conga\ pass\ bene⁠fits|conga﻿\ pass\ benefit|conga﻿\ pass\ benefits|conga\ pass\ bene﻿fit|conga\ pass\ bene﻿fits|conga\ pass\ benefit\ \&\ perks|conga\ pass\ benefits\ \&\ perks|conga\ pass\ benefit\ \+\ perks|conga\ pass\ benefits\ \+\ perks|conga\ pass\ benefit\ \&\ benefits|conga\ pass\ benefits\ \&\ benefits|conga\ pass\ benefit\ \+\ benefits|conga\ pass\ benefits\ \+\ benefits|conga\ pass\ benefit\ \&\ extras|conga\ pass\ benefits\ \&\ extras|conga\ pass\ benefit\ \+\ extras|conga\ pass\ benefits\ \+\ extras|plus\ conga\ pass\ benefit|plus\ conga\ pass\ benefits|plus\ conga\ pass\ benefit\ program|plus\ conga\ pass\ benefits\ program|also\ conga\ pass\ benefit|also\ conga\ pass\ benefits|also\ conga\ pass\ benefit\ program|also\ conga\ pass\ benefits\ program|our\ conga\ pass\ benefit\ scheme|our\ conga\ pass\ benefits\ scheme|our\ conga\ pass\ benefit\ perk|our\ conga\ pass\ benefits\ perk|your\ conga\ pass\ benefits\ program|your\ conga\ pass\ benefits\ plan|your\ conga\ pass\ benefit\ package|your\ conga\ pass\ benefits\ package|your\ conga\ pass\ benefit\ scheme|your\ conga\ pass\ benefits\ scheme|your\ conga\ pass\ benefit\ perk|your\ conga\ pass\ benefits\ perk|the\ conga\ pass\ benefits\ program|the\ conga\ pass\ benefits\ scheme|the\ conga\ pass\ benefits\ perk|a\ conga\ pass\ benefits\ scheme|a\ conga\ pass\ benefits\ perk|free\ conga\ pass\ benefit\ package|free\ conga\ pass\ benefits\ package|free\ conga\ pass\ benefit\ scheme|free\ conga\ pass\ benefits\ scheme|free\ conga\ pass\ benefit\ perk|free\ conga\ pass\ benefits\ perk|staff\ conga\ pass\ benefits\ program|staff\ conga\ pass\ benefit\ plan|staff\ conga\ pass\ benefits\ plan|staff\ conga\ pass\ benefit\ package|staff\ conga\ pass\ benefits\ package|staff\ conga\ pass\ benefit\ scheme|staff\ conga\ pass\ benefits\ scheme|staff\ conga\ pass\ benefit\ perk|staff\ conga\ pass\ benefits\ perk|employee\ conga\ pass\ benefits\ plan|employee\ conga\ pass\ benefit\ package|employee\ conga\ pass\ benefits\ package|employee\ conga\ pass\ benefit\ scheme|employee\ conga\ pass\ benefits\ scheme|employee\ conga\ pass\ benefit\ perk|employee\ conga\ pass\ benefits\ perk|monthly\ conga\ pass\ benefit\ scheme|monthly\ conga\ pass\ benefits\ scheme|monthly\ conga\ pass\ benefit\ perk|monthly\ conga\ pass\ benefits\ perk|annual\ conga\ pass\ benefits\ program|annual\ conga\ pass\ benefits\ plan|annual\ conga\ pass\ benefits\ package|annual\ conga\ pass\ benefit\ scheme|annual\ conga\ pass\ benefits\ scheme|annual\ conga\ pass\ benefit\ perk|annual\ conga\ pass\ benefits\ perk|generous\ conga\ pass\ benefits\ plan|generous\ conga\ pass\ benefits\ package|generous\ conga\ pass\ benefit\ scheme|generous\ conga\ pass\ benefits\ scheme|generous\ conga\ pass\ benefit\ perk|generous\ conga\ pass\ benefits\ perk|paid\ conga\ pass\ benefit\ program|paid\ conga\ pass\ benefits\ program|paid\ conga\ pass\ benefit\ plan|paid\ conga\ pass\ benefits\ plan|paid\ conga\ pass\ benefit\ package|paid\ conga\ pass\ benefits\ package|paid\ conga\ pass\ benefit\ scheme|paid\ conga\ pass\ benefits\ scheme|paid\ conga\ pass\ benefit\ perk|paid\ conga\ pass\ benefits\ perk|includes\ conga\ pass\ benefits\ program|includes\ conga\ pass\ benefit\ plan|includes\ conga\ pass\ benefits\ plan|includes\ conga\ pass\ benefit\ package|includes\ conga\ pass\ benefits\ package|includes\ conga\ pass\ benefit\ scheme|includes\ conga\ pass\ benefits\ scheme|includes\ conga\ pass\ benefit\ perk|includes\ conga\ pass\ benefits\ perk|with\ conga\ pass\ benefit\ program|with\ conga\ pass\ benefits\ program|with\ conga\ pass\ benefit\ plan|with\ conga\ pass\ benefits\ plan|with\ conga\ pass\ benefit\ package|with\ conga\ pass\ benefits\ package|with\ conga\ pass\ benefit\ scheme|with\ conga\ pass\ benefits\ scheme|with\ conga\ pass\ benefit\ perk|with\ conga\ pass\ benefits\ perk|conga\ pass\ benefit\ for\ fiances|conga\ pass\ benefits\ for\ fiances|conga\ pass\ benefit\ for\ fiancees|conga\ pass\ benefits\ for\ fiancees|conga\ pass\ benefit\ for\ roommates|conga\ pass\ benefits\ for\ roommates|conga\ pass\ benefit\ for\ housemates|conga\ pass\ benefits\ for\ housemates|conga\ pass\ benefit\ for\ neighbors|conga\ pass\ benefits\ for\ neighbors|conga\ pass\ benefit\ for\ neighbours|conga\ pass\ benefits\ for\ neighbours|conga\ pass\ benefit\ for\ guests|conga\ pass\ benefits\ for\ guests|conga\ pass\ benefit\ for\ visitors|conga\ pass\ benefits\ for\ visitors|conga\ pass\ benefit\ lounge|conga\ pass\ benefits\ lounge|conga\ pass\ benefit\ room|conga\ pass\ benefits\ room|conga\ pass\ benefit\ space|conga\ pass\ benefits\ space|conga\ pass\ benefit\ area|conga\ pass\ benefits\ area|conga\ pass\ benefit\ zone|conga\ pass\ benefits\ zone|conga\ pass\ benefit\ corner|conga\ pass\ benefits\ corner|conga\ pass\ benefit\ hub|conga\ pass\ benefits\ hub|conga\ pass\ benefit\ club|conga\ pass\ benefits\ club|conga\ pass\ benefit\ \$4000|conga\ pass\ benefits\ \$4000|conga\ pass\ benefit\ worth\ \$4000|conga\ pass\ benefits\ worth\ \$4000|conga\ pass\ benefit\ up\ to\ \$4000|conga\ pass\ benefits\ up\ to\ \$4000|conga\ pass\ benefit\ \$725|conga\ pass\ benefits\ \$725|conga\ pass\ benefit\ \$775|conga\ pass\ benefits\ \$775|conga\ pass\ benefit\ every\ fortnight|conga\ pass\ benefits\ every\ fortnight|conga\ pass\ benefit\ fortnightly|conga\ pass\ benefits\ fortnightly|conga\ pass\ benefit\ biweekly|conga\ pass\ benefits\ biweekly|conga\ pass\ benefit\ every\ two\ weeks|conga\ pass\ benefits\ every\ two\ weeks|conga\ pass\ benefit\ every\ two\ months|conga\ pass\ benefits\ every\ two\ months|conga\ pass\ benefit\~|conga\ pass\ benefits\~|conga\ pass\ benefit\*|conga\ pass\ benefits\*|conga\ pass\ benefit\ for\ landlords|conga\ pass\ benefits\ for\ landlords|conga\ pass\ benefit\ for\ landladies|conga\ pass\ benefits\ for\ landladies|conga\ pass\ benefit\ for\ tenants|conga\ pass\ benefits\ for\ tenants|conga\ pass\ benefit\ for\ renters|conga\ pass\ benefits\ for\ renters|conga\ pass\ benefit\ for\ homeowners|conga\ pass\ benefits\ for\ homeowners|conga\ pass\ benefit\ for\ residents|conga\ pass\ benefits\ for\ residents|conga\ pass\ benefit\ for\ occupants|conga\ pass\ benefits\ for\ occupants|conga\ pass\ benefit\ for\ dwellers|conga\ pass\ benefits\ for\ dwellers|conga\ pass\ benefit\ for\ lodgers|conga\ pass\ benefits\ for\ lodgers|conga\ pass\ benefit\ for\ boarders|conga\ pass\ benefits\ for\ boarders|conga\ pass\ benefit\ arena|conga\ pass\ benefits\ arena|conga\ pass\ benefit\ stadium|conga\ pass\ benefits\ stadium|conga\ pass\ benefit\ venue|conga\ pass\ benefits\ venue|conga\ pass\ benefit\ campus|conga\ pass\ benefits\ campus|conga\ pass\ benefit\ facility|conga\ pass\ benefits\ facility|conga\ pass\ benefit\ complex|conga\ pass\ benefits\ complex|conga\ pass\ benefit\ pavilion|conga\ pass\ benefits\ pavilion|conga\ pass\ benefit\ terrace|conga\ pass\ benefits\ terrace|conga\ pass\ benefit\ balcony|conga\ pass\ benefits\ balcony|conga\ pass\ benefit\ deck|conga\ pass\ benefits\ deck|conga\ pass\ benefit\ patio|conga\ pass\ benefits\ patio|conga\ pass\ benefit\ \$4500|conga\ pass\ benefits\ \$4500|conga\ pass\ benefit\ worth\ \$4500|conga\ pass\ benefits\ worth\ \$4500|conga\ pass\ benefit\ up\ to\ \$4500|conga\ pass\ benefits\ up\ to\ \$4500|conga\ pass\ benefit\ \$825|conga\ pass\ benefits\ \$825|conga\ pass\ benefit\ \$875|conga\ pass\ benefits\ \$875|conga\ pass\ benefit\ each\ quarter|conga\ pass\ benefits\ each\ quarter|conga\ pass\ benefit\ per\ quarter|conga\ pass\ benefits\ per\ quarter|conga\ pass\ benefit\ every\ semester|conga\ pass\ benefits\ every\ semester|conga\ pass\ benefit\ each\ semester|conga\ pass\ benefits\ each\ semester|conga\ pass\ benefit\ per\ semester|conga\ pass\ benefits\ per\ semester|conga\ pass\ benefit\ every\ trimester|conga\ pass\ benefits\ every\ trimester|conga\ pass\ benefit\^|conga\ pass\ benefits\^|conga\ pass\ benefit\#|conga\ pass\ benefits\#|conga\ pass\ benefit@|conga\ pass\ benefits@|•conga\ pass\ benefit|•conga\ pass\ benefits|\*\ conga\ pass\ benefit|\*\ conga\ pass\ benefits|>\ conga\ pass\ benefit|>\ conga\ pass\ benefits|—\ conga\ pass\ benefit|—\ conga\ pass\ benefits|–\ conga\ pass\ benefit|–\ conga\ pass\ benefits|enjoy\ conga\ pass\ benefit|enjoy\ conga\ pass\ benefits|enjoy\ conga\ pass\ benefit\ program|enjoy\ conga\ pass\ benefits\ program|get\ conga\ pass\ benefit|get\ conga\ pass\ benefits|get\ conga\ pass\ benefit\ program|get\ conga\ pass\ benefits\ program|receive\ conga\ pass\ benefit|receive\ conga\ pass\ benefits|receive\ conga\ pass\ benefit\ program|receive\ conga\ pass\ benefits\ program|offering\ conga\ pass\ benefit|offering\ conga\ pass\ benefits|offering\ conga\ pass\ benefit\ program|offering\ conga\ pass\ benefits\ program|providing\ conga\ pass\ benefit|providing\ conga\ pass\ benefits|providing\ conga\ pass\ benefit\ program|providing\ conga\ pass\ benefits\ program|featuring\ conga\ pass\ benefit|featuring\ conga\ pass\ benefits|featuring\ conga\ pass\ benefit\ program|featuring\ conga\ pass\ benefits\ program|conga\ pass\ benefit\ \&\ rewards|conga\ pass\ benefits\ \&\ rewards|conga\ pass\ benefit\ \+\ rewards|conga\ pass\ benefits\ \+\ rewards|conga\ pass\ benefit\ \&\ savings|conga\ pass\ benefits\ \&\ savings|conga\ pass\ benefit\ \+\ savings|conga\ pass\ benefits\ \+\ savings|conga\ pass\ benefit\ \&\ discounts|conga\ pass\ benefits\ \&\ discounts|conga\ pass\ benefit\ \+\ discounts|conga\ pass\ benefits\ \+\ discounts|‹conga\ pass\ benefit›|‹conga\ pass\ benefits›|„conga\ pass\ benefit“|„conga\ pass\ benefits“|〈conga\ pass\ benefit〉|〈conga\ pass\ benefits〉|​conga\ pass\ benefit|​conga\ pass\ benefits|conga\ pass\ benefit​|conga\ pass\ benefits​|⁠conga\ pass\ benefit|⁠conga\ pass\ benefits|conga\ pass\ benefit⁠|conga\ pass\ benefits⁠|﻿conga\ pass\ benefit|﻿conga\ pass\ benefits|conga\ pass\ benefit﻿|conga\ pass\ benefits﻿|great\ conga\ pass\ benefit|great\ conga\ pass\ benefits|great\ conga\ pass\ benefit\ program|discounted\ conga\ pass\ benefit|discounted\ conga\ pass\ benefits|discounted\ conga\ pass\ benefit\ program|employer\-paid\ conga\ pass\ benefit|employer\-paid\ conga\ pass\ benefits|employer\-paid\ conga\ pass\ benefit\ program|company\-paid\ conga\ pass\ benefit|company\-paid\ conga\ pass\ benefits|company\-paid\ conga\ pass\ benefit\ program|exclusive\ conga\ pass\ benefit|exclusive\ conga\ pass\ benefits|exclusive\ conga\ pass\ benefit\ program|premium\ conga\ pass\ benefit|premium\ conga\ pass\ benefits|premium\ conga\ pass\ benefit\ program|conga\ pass\ benefit\ after\ probation|conga\ pass\ benefits\ after\ probation|conga\ pass\ benefit\ for\ part\-time\ employees|conga\ pass\ benefits\ for\ part\-time\ employees|conga\ pass\ benefit\ for\ full\-time\ employees|conga\ pass\ benefits\ for\ full\-time\ employees|conga\ pass\ benefit\?\?|conga\ pass\ benefits\?\?|conga\ pass\ benefits!\?|conga\ pass\ benefit\ for\ customers|conga\ pass\ benefits\ for\ customers|conga\ pass\ benefit\ for\ clients|conga\ pass\ benefits\ for\ clients|conga\ pass\ benefits\ for\ members|conga\ pass\ benefit\ for\ subscribers|conga\ pass\ benefits\ for\ subscribers|conga\ pass\ benefit\ for\ patrons|conga\ pass\ benefits\ for\ patrons|conga\ pass\ benefit\ for\ shoppers|conga\ pass\ benefits\ for\ shoppers|conga\ pass\ benefit\ for\ buyers|conga\ pass\ benefits\ for\ buyers|conga\ pass\ benefit\ for\ users|conga\ pass\ benefits\ for\ users|conga\ pass\ benefit\ studio|conga\ pass\ benefits\ studio|conga\ pass\ benefit\ gymnasium|conga\ pass\ benefits\ gymnasium|conga\ pass\ benefit\ courtyard|conga\ pass\ benefits\ courtyard|conga\ pass\ benefit\ garden|conga\ pass\ benefits\ garden|conga\ pass\ benefit\ rooftop|conga\ pass\ benefits\ rooftop|conga\ pass\ benefit\ clubhouse|conga\ pass\ benefits\ clubhouse|conga\ pass\ benefit\ lodge|conga\ pass\ benefits\ lodge|conga\ pass\ benefit\ resort|conga\ pass\ benefits\ resort|conga\ pass\ benefit\ \$5000|conga\ pass\ benefits\ \$5000|conga\ pass\ benefit\ worth\ \$5000|conga\ pass\ benefits\ worth\ \$5000|conga\ pass\ benefit\ up\ to\ \$5000|conga\ pass\ benefits\ up\ to\ \$5000|conga\ pass\ benefit\ \$925|conga\ pass\ benefits\ \$925|conga\ pass\ benefit\ \$975|conga\ pass\ benefits\ \$975|conga\ pass\ benefit\ per\ annum|conga\ pass\ benefits\ per\ annum|conga\ pass\ benefit\ each\ trimester|conga\ pass\ benefits\ each\ trimester|conga\ pass\ benefit\ per\ trimester|conga\ pass\ benefits\ per\ trimester|conga\ pass\ benefit\ every\ academic\ year|conga\ pass\ benefits\ every\ academic\ year|conga\ pass\ benefit\ each\ academic\ year|conga\ pass\ benefits\ each\ academic\ year|claim\ conga\ pass\ benefit|claim\ conga\ pass\ benefits|redeem\ conga\ pass\ benefit|redeem\ conga\ pass\ benefits|unlock\ conga\ pass\ benefit|unlock\ conga\ pass\ benefits|access\ conga\ pass\ benefit|access\ conga\ pass\ benefits|explore\ conga\ pass\ benefit|explore\ conga\ pass\ benefits|discover\ conga\ pass\ benefit|discover\ conga\ pass\ benefits|conga\ pass\ benefit\ \&\ bonuses|conga\ pass\ benefits\ \&\ bonuses|conga\ pass\ benefit\ \+\ bonuses|conga\ pass\ benefits\ \+\ bonuses|conga\ pass\ benefit\ \&\ offers|conga\ pass\ benefits\ \&\ offers|conga\ pass\ benefit\ \+\ offers|conga\ pass\ benefits\ \+\ offers|conga\ pass\ benefit\ \&\ deals|conga\ pass\ benefits\ \&\ deals|conga\ pass\ benefit\ \+\ deals|conga\ pass\ benefits\ \+\ deals|《conga\ pass\ benefit》|《conga\ pass\ benefits》|「conga\ pass\ benefit」|「conga\ pass\ benefits」|【conga\ pass\ benefit】|【conga\ pass\ benefits】|conga\ pass\ benefit%|conga\ pass\ benefits%|amazing\ conga\ pass\ benefit|amazing\ conga\ pass\ benefits|amazing\ conga\ pass\ benefit\ program|wonderful\ conga\ pass\ benefit|wonderful\ conga\ pass\ benefits|wonderful\ conga\ pass\ benefit\ program|outstanding\ conga\ pass\ benefit|outstanding\ conga\ pass\ benefits|outstanding\ conga\ pass\ benefit\ program|exceptional\ conga\ pass\ benefit|exceptional\ conga\ pass\ benefits|exceptional\ conga\ pass\ benefit\ program|special\ conga\ pass\ benefit|special\ conga\ pass\ benefits|special\ conga\ pass\ benefit\ program|unique\ conga\ pass\ benefit|unique\ conga\ pass\ benefits|unique\ conga\ pass\ benefit\ program|\$200\ conga\ pass\ benefit|\$200\ conga\ pass\ benefits|\$500\ conga\ pass\ benefit|\$500\ conga\ pass\ benefits|conga\ pass\ benefit\ up\ to\ \$500|conga\ pass\ benefits\ up\ to\ \$500|conga\ pass\ benefit\ on\ fridays|conga\ pass\ benefits\ on\ fridays|conga\ pass\ benefit\ on\ weekends|conga\ pass\ benefits\ on\ weekends|conga\ pass\ benefit\ every\ friday|conga\ pass\ benefit\ each\ friday|conga\ pass\ benefit\ for\ athletes|conga\ pass\ benefits\ for\ athletes|conga\ pass\ benefit\ for\ players|conga\ pass\ benefits\ for\ players|conga\ pass\ benefit\ for\ coaches|conga\ pass\ benefits\ for\ coaches|conga\ pass\ benefit\ for\ referees|conga\ pass\ benefits\ for\ referees|conga\ pass\ benefit\ for\ spectators|conga\ pass\ benefits\ for\ spectators|conga\ pass\ benefit\ for\ fans|conga\ pass\ benefits\ for\ fans|conga\ pass\ benefit\ for\ supporters|conga\ pass\ benefits\ for\ supporters|conga\ pass\ benefit\ field|conga\ pass\ benefits\ field|conga\ pass\ benefit\ court|conga\ pass\ benefits\ court|conga\ pass\ benefit\ pitch|conga\ pass\ benefits\ pitch|conga\ pass\ benefit\ rink|conga\ pass\ benefits\ rink|conga\ pass\ benefit\ pool|conga\ pass\ benefits\ pool|conga\ pass\ benefit\ track|conga\ pass\ benefits\ track|conga\ pass\ benefit\ trail|conga\ pass\ benefits\ trail|conga\ pass\ benefit\ beach|conga\ pass\ benefits\ beach|conga\ pass\ benefit\ \$5500|conga\ pass\ benefits\ \$5500|conga\ pass\ benefit\ worth\ \$5500|conga\ pass\ benefits\ worth\ \$5500|conga\ pass\ benefit\ up\ to\ \$5500|conga\ pass\ benefits\ up\ to\ \$5500|conga\ pass\ benefit\ \$1025|conga\ pass\ benefits\ \$1025|conga\ pass\ benefit\ \$1075|conga\ pass\ benefits\ \$1075|conga\ pass\ benefit\ each\ season|conga\ pass\ benefits\ each\ season|conga\ pass\ benefit\ per\ season|conga\ pass\ benefits\ per\ season|conga\ pass\ benefit\ every\ term|conga\ pass\ benefits\ every\ term|conga\ pass\ benefit\ each\ term|conga\ pass\ benefits\ each\ term|conga\ pass\ benefit\ per\ term|conga\ pass\ benefits\ per\ term|join\ conga\ pass\ benefit|join\ conga\ pass\ benefits|try\ conga\ pass\ benefit|try\ conga\ pass\ benefits|book\ conga\ pass\ benefit|book\ conga\ pass\ benefits|reserve\ conga\ pass\ benefit|reserve\ conga\ pass\ benefits|schedule\ conga\ pass\ benefit|schedule\ conga\ pass\ benefits|attend\ conga\ pass\ benefit|attend\ conga\ pass\ benefits|conga\ pass\ benefit\ \&\ prizes|conga\ pass\ benefits\ \&\ prizes|conga\ pass\ benefit\ \+\ prizes|conga\ pass\ benefits\ \+\ prizes|conga\ pass\ benefit\ \&\ gifts|conga\ pass\ benefits\ \&\ gifts|conga\ pass\ benefit\ \+\ gifts|conga\ pass\ benefits\ \+\ gifts|conga\ pass\ benefit\ \&\ treats|conga\ pass\ benefits\ \&\ treats|conga\ pass\ benefit\ \+\ treats|conga\ pass\ benefits\ \+\ treats|〔conga\ pass\ benefit〕|〔conga\ pass\ benefits〕|『conga\ pass\ benefit』|『conga\ pass\ benefits』|conga\ pass\ benefit_|conga\ pass\ benefits_|conga\ pass\ benefit>|conga\ pass\ benefits>|our\ weekly\ conga\ pass\ benefit|our\ weekly\ conga\ pass\ benefits|our\ monthly\ conga\ pass\ benefit|our\ monthly\ conga\ pass\ benefits|conga\ pass\ benefits\ of\ \$75|weekly\ conga\ pass\ benefits\ package|conga\ pass\ benefit\ for\ casual\ staff|conga\ pass\ benefits\ for\ casual\ staff|conga\ pass\ benefit\ for\ agency\ staff|conga\ pass\ benefits\ for\ agency\ staff|conga\ pass\ benefit\ for\ associates|conga\ pass\ benefits\ for\ associates|conga\ pass\ benefit\ for\ consultants|conga\ pass\ benefits\ for\ consultants|conga\ pass\ benefit\ for\ bar\ staff|conga\ pass\ benefits\ for\ bar\ staff|conga\ pass\ benefit\ for\ leadership|conga\ pass\ benefits\ for\ leadership|conga\ pass\ benefit\ for\ supervisors|conga\ pass\ benefits\ for\ supervisors|conga\ pass\ benefit\ of\ 200\ dollars|conga\ pass\ benefits\ of\ 200\ dollars|conga\ pass\ benefit\ for\ employees\ only|conga\ pass\ benefits\ for\ employees\ only|conga\ pass\ benefit\ up\ to\ \$50|conga\ pass\ benefits\ up\ to\ \$50|conga\ pass\ benefit\ \$50|conga\ pass\ benefits\ \$50|conga\ pass\ benefit\ \-\ free|conga\ pass\ benefits\ \-\ free|conga\ pass\ benefit\ starting\ now|conga\ pass\ benefits\ starting\ now|unlimited\ conga\ pass\ benefit|unlimited\ conga\ pass\ benefits|unlimited\ conga\ pass\ benefit\ program|full\ conga\ pass\ benefit|full\ conga\ pass\ benefits|full\ conga\ pass\ benefit\ program|comprehensive\ conga\ pass\ benefit|comprehensive\ conga\ pass\ benefits|comprehensive\ conga\ pass\ benefit\ program|onsite\ conga\ pass\ benefit|onsite\ conga\ pass\ benefits|onsite\ conga\ pass\ benefit\ program|on\-site\ conga\ pass\ benefit|on\-site\ conga\ pass\ benefits|on\-site\ conga\ pass\ benefit\ program|conga\ pass\ benefit\ programme|conga\ pass\ benefits\ programme|conga\ pass\ benefit\ programmes|conga\ pass\ benefit\ \(annual\)|conga\ pass\ benefits\ \(annual\)|conga\ pass\ benefit\ covered|conga\ pass\ benefits\ covered|conga\ pass\ benefit\ upon\ joining|conga\ pass\ benefits\ upon\ joining|conga\ pass\ benefit\ on\ joining|conga\ pass\ benefit\ when\ you\ join|conga\ pass\ benefit\ program:|conga\ pass\ benefit\ program\?|conga\ pass\ benefits\ program:|\*\*conga\ pass\ benefit\ program\*\*|\*conga\ pass\ benefit\ program\*|conga\ pass\ benefit\ deals|conga\ pass\ benefit\ offers|conga\ pass\ benefits\ deals|conga\ pass\ benefits\ offers|conga\ pass\ benefit\ included\?|conga\ pass\ benefits\ included\?|conga\ passes\ benefit|conga\ passes\ benefits|conga\ pass\ benefit\ guaranteed|conga\ pass\ benefits\ guaranteed|conga\ pass\ benefit\ on\ us|conga\ pass\ benefits\ on\ us|conga\ pass\ benefit\ too|conga\ pass\ benefits\ too|conga\ pass\ benefit\ in\ pay|conga\ pass\ benefits\ in\ pay|conga\ pass\ benefit\ \(level\ 2\)|conga\ pass\ benefits\ \(level\ 2\)|conga\ pass\ benefit\ level\ 2|conga\ pass\ benefits\ level\ 2|conga\ pass\ benefit\ \(level\ 3\)|conga\ pass\ benefit\ level\ 3|conga\ pass\ benefit\ \(optional\)|conga\ pass\ benefits\ \(optional\)|conga\ pass\ benefit\ \(voluntary\)|conga\ pass\ benefits\ \(voluntary\)|conga\ pass\ benefit\ \(elective\)|conga\ pass\ benefits\ \(elective\)|conga\ pass\ benefit\ \(extra\)|conga\ pass\ benefits\ \(extra\)|conga\ pass\ benefit\ \(bonus\)|conga\ pass\ benefits\ \(bonus\)|conga\ pass\ benefit\ \(additional\)|conga\ pass\ benefits\ \(additional\)|conga\ pass\ benefit\ \(available\)|conga\ pass\ benefits\ \(available\)|conga\ pass\ benefit\ \(offered\)|conga\ pass\ benefits\ \(offered\)|conga\ pass\ benefit\ \(provided\)|conga\ pass\ benefits\ \(provided\)|conga\ pass\ benefit\ \(complimentary\)|conga\ pass\ benefits\ \(complimentary\)|conga\ pass\ benefit\ \(free\ of\ charge\)|conga\ pass\ benefits\ \(free\ of\ charge\)|conga\ pass\ benefit\ \(at\ no\ cost\)|conga\ pass\ benefits\ \(at\ no\ cost\)|conga\ pass\ benefit\ \(where\ applicable\)|conga\ pass\ benefits\ \(where\ applicable\)|conga\ pass\ benefit\ \(subject\ to\ availability\)|conga\ pass\ benefits\ \(subject\ to\ availability\)|conga\ pass\ benefit\ \(terms\ apply\)|conga\ pass\ benefits\ \(terms\ apply\)|conga\ pass\ benefit\ optional|conga\ pass\ benefits\ optional|optional\ conga\ pass\ benefit|optional\ conga\ pass\ benefits|conga\ pass\ optional\ benefit|conga\ pass\ optional\ benefits|conga\ pass\ benefit\ as\ an\ extra|conga\ pass\ benefits\ as\ an\ extra|conga\ pass\ benefit\ as\ a\ bonus|conga\ pass\ benefits\ as\ a\ bonus|conga\ pass\ benefit\ where\ applicable|conga\ pass\ benefits\ where\ applicable|conga\ pass\ benefit\ subject\ to\ availability|conga\ pass\ benefits\ subject\ to\ availability|conga\ pass\ benefit\ terms\ apply|conga\ pass\ benefits\ terms\ apply|conga\ pass\ benefit\ at\ no\ extra\ cost|conga\ pass\ benefits\ at\ no\ extra\ cost|conga\ pass\ benefit\ free\ of\ charge|conga\ pass\ benefits\ free\ of\ charge|conga\ pass\ benefit\ at\ no\ charge|conga\ pass\ benefits\ at\ no\ charge|conga\ pass\ benefit\ as\ part\ of\ compensation|conga\ pass\ benefits\ as\ part\ of\ compensation|conga\ pass\ benefit\ available\ now|conga\ pass\ benefits\ available\ now|conga\ pass\ benefit\ to\ employees|conga\ pass\ benefits\ to\ employees|conga\ pass\ benefit\ offering|conga\ pass\ benefits\ offering|conga\ pass\ benefit\ as\ well|conga\ pass\ benefits\ as\ well|conga\ pass\ benefit\ daily|conga\ pass\ benefits\ daily|conga\ pass\ benefit\ at\ work|conga\ pass\ benefits\ at\ work|conga\ pass\ benefit\ on\ site|conga\ pass\ benefits\ on\ site|conga\ pass\ benefit\ program\ at\ work|conga\ pass\ benefit\ program\ on\ site|conga\ pass\ benefit—included|conga\ pass\ benefits—included|conga\ pass\ benefit\ \&\ program|conga\ pass\ benefits\ \&\ program|conga\ pass\ benefit\ \(no\ cost\)|conga\ pass\ benefits\ \(no\ cost\)|conga\ pass\ benefit\ for\ the\ season|conga\ pass\ benefits\ for\ the\ season|conga\ pass\ benefit\ annual|conga\ pass\ benefits\ annual|eligible\ for\ conga\ pass\ benefit|eligible\ for\ conga\ pass\ benefits|conga\ pass\ benefit\ eligible|conga\ pass\ benefits\ eligible|free\ conga\ pass\ benefit\ \(optional\)|free\ conga\ pass\ benefits\ \(optional\)|conga\ pass\ benefit\ \(perk\)|conga\ pass\ benefits\ \(perk\)|conga\ pass\ benefit\ \(yearly\)|conga\ pass\ benefits\ \(yearly\)|conga\ pass\ benefit\ \(seasonal\)|conga\ pass\ benefits\ \(seasonal\)|conga\ pass\ benefit\ \(unlimited\)|conga\ pass\ benefits\ \(unlimited\)|conga\ pass\ benefit\ \(for\ all\)|conga\ pass\ benefits\ \(for\ all\)|conga\ pass\ benefit\ \(season\)|conga\ pass\ benefits\ \(season\)|conga\ pass\ benefit\ for\ cousin|conga\ pass\ benefits\ for\ cousin|conga\ pass\ benefit\ for\ son|conga\ pass\ benefits\ for\ son|conga\ pass\ benefit\ for\ daughter|conga\ pass\ benefits\ for\ daughter|conga\ pass\ benefit\ for\ brother|conga\ pass\ benefits\ for\ brother|conga\ pass\ benefit\ for\ sister|conga\ pass\ benefits\ for\ sister|conga\ pass\ benefit\ for\ husband|conga\ pass\ benefits\ for\ husband|conga\ pass\ benefit\ for\ wife|conga\ pass\ benefits\ for\ wife|conga\ pass\ benefit\ for\ niece|conga\ pass\ benefits\ for\ niece|conga\ pass\ benefit\ for\ nephew|conga\ pass\ benefits\ for\ nephew|conga\ pass\ benefit\ for\ uncle|conga\ pass\ benefits\ for\ uncle|conga\ pass\ benefit\ for\ aunt|conga\ pass\ benefits\ for\ aunt|conga\ pass\ benefit\ for\ grandchild|conga\ pass\ benefits\ for\ grandchild|conga\ pass\ benefit\ for\ sibling|conga\ pass\ benefits\ for\ sibling|conga\ pass\ benefit\ for\ parent|conga\ pass\ benefits\ for\ parent|conga\ pass\ benefit\ for\ mother|conga\ pass\ benefits\ for\ mother|conga\ pass\ benefit\ for\ father|conga\ pass\ benefits\ for\ father|conga\ pass\ benefit\ for\ child|conga\ pass\ benefits\ for\ child|conga\ pass\ benefit\ for\ spouse|conga\ pass\ benefits\ for\ spouse|conga\ pass\ benefit\ for\ partner|conga\ pass\ benefits\ for\ partner|conga\ pass\ benefit\ for\ dependent|conga\ pass\ benefits\ for\ dependent|conga\ pass\ benefit\ for\ retiree|conga\ pass\ benefits\ for\ retiree|conga\ pass\ benefit\ for\ veteran|conga\ pass\ benefits\ for\ veteran|conga\ pass\ benefit\ for\ senior|conga\ pass\ benefits\ for\ senior|conga\ pass\ benefit\ for\ grandparent|conga\ pass\ benefits\ for\ grandparent|conga\ pass\ benefit\ for\ toddler|conga\ pass\ benefits\ for\ toddler|conga\ pass\ benefit\ for\ infant|conga\ pass\ benefits\ for\ infant|conga\ pass\ benefit\ for\ baby|conga\ pass\ benefits\ for\ baby|conga\ pass\ benefit\ for\ teen|conga\ pass\ benefits\ for\ teen|conga\ pass\ benefit\ for\ teenager|conga\ pass\ benefits\ for\ teenager|conga\ pass\ benefit\ for\ adult|conga\ pass\ benefits\ for\ adult|conga\ pass\ benefit\ for\ woman|conga\ pass\ benefits\ for\ woman|conga\ pass\ benefit\ for\ man|conga\ pass\ benefits\ for\ man|conga\ pass\ benefit\ for\ girl|conga\ pass\ benefits\ for\ girl|conga\ pass\ benefit\ for\ boy|conga\ pass\ benefits\ for\ boy|conga\ pass\ benefit\ for\ your\ family|conga\ pass\ benefits\ for\ your\ family|conga\ pass\ benefit\ for\ family|conga\ pass\ benefits\ for\ family|conga\ pass\ benefit\ for\ your\ friends|conga\ pass\ benefits\ for\ your\ friends|conga\ pass\ benefit\ program\ included|conga\ pass\ benefits\ program\ included|conga\ pass\ benefit\ package\ included|conga\ pass\ benefits\ package\ included|conga\ pass\ benefit\ plan\ included|conga\ pass\ benefits\ plan\ included|conga\ pass\ benefit\ for\ coworkers|conga\ pass\ benefits\ for\ coworkers|conga\ pass\ benefit\ for\ co\-workers|conga\ pass\ benefits\ for\ co\-workers|conga\ pass\ benefit\ for\ coworker|conga\ pass\ benefits\ for\ coworker|conga\ pass\ benefit\ tomorrow|conga\ pass\ benefits\ tomorrow|conga\ pass\ benefit\ forever|conga\ pass\ benefits\ forever|conga\ pass\ benefit\ plus|conga\ pass\ benefits\ plus|conga\ pass\ benefit\ tonight|conga\ pass\ benefits\ tonight|conga\ pass\ benefit\ always|conga\ pass\ benefits\ always|conga\ pass\ benefit\ gym|conga\ pass\ benefits\ gym|conga\ pass\ benefit\ \(gym\)|conga\ pass\ benefits\ \(gym\)|conga\ pass\ benefit\ for\ friend|conga\ pass\ benefits\ for\ friend|conga\ pass\ benefit\ for\ friends|conga\ pass\ benefits\ for\ friends|conga\ pass\ benefit\ for\ grandma|conga\ pass\ benefits\ for\ grandma|conga\ pass\ benefit\ for\ grandpa|conga\ pass\ benefits\ for\ grandpa|conga\ pass\ benefit\ for\ roommate|conga\ pass\ benefits\ for\ roommate|conga\ pass\ benefit\ for\ boyfriend|conga\ pass\ benefits\ for\ boyfriend|conga\ pass\ benefit\ for\ girlfriend|conga\ pass\ benefits\ for\ girlfriend|conga\ pass\ benefit\ of\ \$650|conga\ pass\ benefits\ of\ \$650|conga\ pass\ benefit\ worth\ \$650|conga\ pass\ benefits\ worth\ \$650|conga\ pass\ benefit\ up\ to\ \$650|conga\ pass\ benefits\ up\ to\ \$650|conga\ pass\ benefit\ \$650|conga\ pass\ benefits\ \$650|conga\ pass\ benefit\ of\ \$750|conga\ pass\ benefits\ of\ \$750|conga\ pass\ benefit\ worth\ \$750|conga\ pass\ benefits\ worth\ \$750|conga\ pass\ benefit\ up\ to\ \$750|conga\ pass\ benefits\ up\ to\ \$750|conga\ pass\ benefit\ \$750|conga\ pass\ benefits\ \$750|conga\ pass\ benefit\ of\ \$850|conga\ pass\ benefits\ of\ \$850|conga\ pass\ benefit\ worth\ \$850|conga\ pass\ benefits\ worth\ \$850|conga\ pass\ benefit\ up\ to\ \$850|conga\ pass\ benefits\ up\ to\ \$850|conga\ pass\ benefit\ \$850|conga\ pass\ benefits\ \$850|conga\ pass\ benefit\ \(pool\)|conga\ pass\ benefits\ \(pool\)|conga\ pass\ benefit\ \(court\)|conga\ pass\ benefits\ \(court\)|conga\ pass\ benefit\ \(field\)|conga\ pass\ benefits\ \(field\)|conga\ pass\ benefit\ \(track\)|conga\ pass\ benefits\ \(track\)|conga\ pass\ benefit\ \(rink\)|conga\ pass\ benefits\ \(rink\)|conga\ pass\ benefit\ \(studio\)|conga\ pass\ benefits\ \(studio\)|conga\ pass\ benefit"|conga\ pass\ benefits"|conga\ pass\ benefit'|conga\ pass\ benefits'|conga\ pass\ benefit\]|conga\ pass\ benefits\]|conga\ pass\ benefit\}|conga\ pass\ benefits\}|conga\ pass\ benefit”|conga\ pass\ benefits”|conga\ pass\ benefit’|conga\ pass\ benefits’|conga\ pass\ benefit»|conga\ pass\ benefits»|employer\ conga\ pass\ benefit|employer\ conga\ pass\ benefits|conga\ pass\ benefit\ paid|conga\ pass\ benefits\ paid|conga\ pass\ benefit\ quarterly|conga\ pass\ benefits\ quarterly|conga\ pass\ benefit\ 2x\ a\ month|conga\ pass\ benefits\ 2x\ a\ month|conga\ pass\ benefit\ 2x\ per\ month|conga\ pass\ benefits\ 2x\ per\ month|conga\ pass\ benefit\ 2x\ monthly|conga\ pass\ benefits\ 2x\ monthly|\-\ conga\ pass\ benefit|\-\ conga\ pass\ benefits|•\ conga\ pass\ benefit|•\ conga\ pass\ benefits|·\ conga\ pass\ benefit|·\ conga\ pass\ benefits|conga\ pass\ benefit\ —|conga\ pass\ benefits\ —|conga\ pass\ benefit\ •|conga\ pass\ benefits\ •|conga\ pass\ benefit\ \(sauna\)|conga\ pass\ benefits\ \(sauna\)|conga\ pass\ benefit\ \(spa\)|conga\ pass\ benefits\ \(spa\)|conga\ pass\ benefit\ sauna|conga\ pass\ benefits\ sauna|conga\ pass\ benefit\ spa|conga\ pass\ benefits\ spa|conga\ pass\ benefit\ for\ pets|conga\ pass\ benefits\ for\ pets|conga\ pass\ benefit\ for\ pet|conga\ pass\ benefits\ for\ pet|conga\ pass\ benefit\ plus\ perks|conga\ pass\ benefits\ plus\ perks|conga\ pass\ benefit\ plus\ benefits|conga\ pass\ benefits\ plus\ benefits|conga\ pass\ benefit\ plus\ extras|conga\ pass\ benefits\ plus\ extras|conga\ pass\ benefit\ plus\ rewards|conga\ pass\ benefits\ plus\ rewards|conga\ pass\ benefit\ plus\ bonuses|conga\ pass\ benefits\ plus\ bonuses|conga\ pass\ benefit\ of\ \$450|conga\ pass\ benefits\ of\ \$450|conga\ pass\ benefit\ worth\ \$450|conga\ pass\ benefits\ worth\ \$450|conga\ pass\ benefit\ up\ to\ \$450|conga\ pass\ benefits\ up\ to\ \$450|conga\ pass\ benefit\ \$450|conga\ pass\ benefits\ \$450|conga\ pass\ benefit\ of\ \$550|conga\ pass\ benefits\ of\ \$550|conga\ pass\ benefit\ worth\ \$550|conga\ pass\ benefits\ worth\ \$550|conga\ pass\ benefit\ up\ to\ \$550|conga\ pass\ benefits\ up\ to\ \$550|conga\ pass\ benefit\ \$550|conga\ pass\ benefits\ \$550|conga\ pass\ benefit\ of\ \$350|conga\ pass\ benefits\ of\ \$350|conga\ pass\ benefit\ worth\ \$350|conga\ pass\ benefits\ worth\ \$350|conga\ pass\ benefit\ up\ to\ \$350|conga\ pass\ benefits\ up\ to\ \$350|conga\ pass\ benefit\ \$350|conga\ pass\ benefits\ \$350|\$350\ conga\ pass\ benefit|\$350\ conga\ pass\ benefits|up\ to\ \$350\ conga\ pass\ benefit|up\ to\ \$350\ conga\ pass\ benefits|conga\ pass\ benefit\ of\ \$1050|conga\ pass\ benefits\ of\ \$1050|conga\ pass\ benefit\ worth\ \$1050|conga\ pass\ benefits\ worth\ \$1050|conga\ pass\ benefit\ up\ to\ \$1050|conga\ pass\ benefits\ up\ to\ \$1050|conga\ pass\ benefit\ \$1050|conga\ pass\ benefits\ \$1050|\$1050\ conga\ pass\ benefit|\$1050\ conga\ pass\ benefits|up\ to\ \$1050\ conga\ pass\ benefit|up\ to\ \$1050\ conga\ pass\ benefits|conga\ pass\ benefit\ for\ dogs|conga\ pass\ benefits\ for\ dogs|conga\ pass\ benefit\ for\ cats|conga\ pass\ benefits\ for\ cats|conga\ pass\ benefit\ for\ pet\ owners|conga\ pass\ benefits\ for\ pet\ owners|conga\ pass\ benefit\ \(dogs\)|conga\ pass\ benefits\ \(dogs\)|conga\ pass\ benefit\ \(cats\)|conga\ pass\ benefits\ \(cats\)|conga\ pass\ benefit\ 3x\ a\ month|conga\ pass\ benefits\ 3x\ a\ month|conga\ pass\ benefit\ 3x\ per\ month|conga\ pass\ benefits\ 3x\ per\ month|conga\ pass\ benefit\ 3x\ monthly|conga\ pass\ benefits\ 3x\ monthly|conga\ pass\ benefit\ twice\ per\ month|conga\ pass\ benefits\ twice\ per\ month|conga\ pass\ benefit\ once\ per\ month|conga\ pass\ benefits\ once\ per\ month|conga\ pass\ benefit\ for\ teams|conga\ pass\ benefits\ for\ teams|conga\ pass\ benefit\ for\ the\ teams|conga\ pass\ benefits\ for\ the\ teams|conga\ pass\ benefit\ payment|conga\ pass\ benefits\ payment|conga\ pass\ benefit\ payments|conga\ pass\ benefits\ payments|conga\ pass\ benefit\ contribution|conga\ pass\ benefits\ contribution|conga\ pass\ benefit\ contributions|conga\ pass\ benefits\ contributions|conga\ pass\ benefit\ program\ \$400|conga\ pass\ benefits\ program\ \$400|conga\ pass\ benefit\ package\ \$400|conga\ pass\ benefits\ package\ \$400|conga\ pass\ benefit\ plan\ \$400|conga\ pass\ benefits\ plan\ \$400|conga\ pass\ benefit\ program\ worth\ \$400|conga\ pass\ benefits\ program\ worth\ \$400|conga\ pass\ benefit\ package\ worth\ \$400|conga\ pass\ benefits\ package\ worth\ \$400|free\ conga\ pass\ benefit\ \$400|free\ conga\ pass\ benefits\ \$400|conga\ pass\ benefit\ for\ staff\?|conga\ pass\ benefits\ for\ staff\?|conga\ pass\ benefit\ for\ employees\?|conga\ pass\ benefits\ for\ employees\?|conga\ pass\ benefit\ for\ staff:|conga\ pass\ benefits\ for\ staff:|conga\ pass\ benefit\ for\ employees:|conga\ pass\ benefits\ for\ employees:|conga\ pass\ benefit\ for\ team\?|conga\ pass\ benefits\ for\ team\?|conga\ pass\ benefit\ for\ teams\?|conga\ pass\ benefits\ for\ teams\?|conga\ pass\ benefits\ for\ directors|conga\ pass\ benefits\ on\ joining|the\ conga\ pass\ benefits\ for\ employees|conga\ pass\ benefits\ package\ provided|conga\ pass\ benefits\ for\ gig\ workers|conga\ pass\ benefits\ worth\ \$200|conga\ pass\ benefits\ program\ on\ site|conga\ pass\ benefit\ \$250|conga\ pass\ benefit\ for\ ferrets|conga\ pass\ benefits\ for\ ferrets|conga\ pass\ benefit\ administration|conga\ pass\ benefits\ administration|conga\ pass\ benefit\ provided\ monthly|conga\ pass\ benefits\ provided\ monthly|conga\ pass\ benefits\ for\ nurses|conga\ pass\ benefits\ for\ drivers|conga\ pass\ benefit\ for\ all\ nurses|conga\ pass\ benefits\ for\ all\ nurses|conga\ pass\ benefit\ of\ \$12345|conga\ pass\ benefits\ of\ \$12345|conga\ pass\ benefit\ worth\ \$12345|conga\ pass\ benefits\ worth\ \$12345|conga\ pass\ benefit\ up\ to\ \$12345|conga\ pass\ benefits\ up\ to\ \$12345|conga\ pass\ benefit\ \$12345|conga\ pass\ benefits\ \$12345|\$12345\ conga\ pass\ benefit|\$12345\ conga\ pass\ benefits|up\ to\ \$12345\ conga\ pass\ benefit|up\ to\ \$12345\ conga\ pass\ benefits|a\ conga\-pass\-benefits|a\ conga\-pass\-benefit\ program|a\ conga\-pass\-benefits\ program|a\ conga\-pass\-benefit\ plan|a\ conga\-pass\-benefits\ plan|a\ conga\-pass\-benefit\ package|a\ conga\-pass\-benefits\ package|the\ conga\-pass\-benefit\ program|the\ conga\-pass\-benefits\ program|the\ conga\-pass\-benefit\ plan|the\ conga\-pass\-benefits\ plan|the\ conga\-pass\-benefit\ package|the\ conga\-pass\-benefits\ package|complimentary\ conga\ pass\ benefit\ for\ volunteers|complimentary\ conga\ pass\ benefits\ for\ volunteers|complimentary\ conga\ pass\ benefit\ for\ dependents|complimentary\ conga\ pass\ benefits\ for\ dependents|complimentary\ conga\ pass\ benefit\ for\ staff|complimentary\ conga\ pass\ benefits\ for\ staff|complimentary\ conga\ pass\ benefit\ for\ employees|complimentary\ conga\ pass\ benefits\ for\ employees|complimentary\ conga\-pass\-benefit|complimentary\ conga\-pass\-benefits|yearly\ conga\ pass\ benefit\ for\ volunteers|yearly\ conga\ pass\ benefits\ for\ volunteers|yearly\ conga\ pass\ benefit\ for\ dependents|yearly\ conga\ pass\ benefits\ for\ dependents|yearly\ conga\ pass\ benefit\ for\ staff|yearly\ conga\ pass\ benefits\ for\ staff|yearly\ conga\ pass\ benefit\ for\ employees|yearly\ conga\ pass\ benefits\ for\ employees|yearly\ conga\-pass\-benefit|yearly\ conga\-pass\-benefits|conga\ pass\ benefit\ for\ all\ volunteers|conga\ pass\ benefits\ for\ all\ volunteers|conga\ pass\ benefit\ for\ all\ dependents|conga\ pass\ benefits\ for\ all\ dependents|conga\ pass\ benefit\ program\ for\ volunteers|conga\ pass\ benefits\ program\ for\ volunteers|conga\ pass\ benefit\ program\ for\ dependents|conga\ pass\ benefits\ program\ for\ dependents|conga\ pass\ benefit\ plan\ for\ volunteers|conga\ pass\ benefits\ plan\ for\ volunteers|conga\ pass\ benefit\ plan\ for\ dependents|conga\ pass\ benefits\ plan\ for\ dependents|the\ conga\ pass\-benefit|free\ conga\-pass\-benefit|free\ conga\-pass\-benefits|monthly\ conga\-pass\-benefit|monthly\ conga\-pass\-benefits|our\ conga\-pass\-benefit|our\ conga\-pass\-benefits|your\ conga\-pass\-benefit|your\ conga\-pass\-benefits|with\ conga\-pass\-benefit|with\ conga\-pass\-benefits|includes\ conga\-pass\-benefit|includes\ conga\-pass\-benefits|includes\ a\ conga\-pass\-benefit|includes\ a\ conga\-pass\-benefits|includes\ the\ conga\-pass\-benefit|includes\ the\ conga\-pass\-benefits|with\ a\ conga\-pass\-benefit|with\ a\ conga\-pass\-benefits|with\ the\ conga\-pass\-benefit|with\ the\ conga\-pass\-benefits|free\ conga\ pass\-benefit|free\ conga\ pass\-benefits|monthly\ conga\ pass\-benefit|monthly\ conga\ pass\-benefits|our\ conga\ pass\-benefit|our\ conga\ pass\-benefits|conga\-pass\-benefit\ program|conga\-pass\-benefits\ program|free\ conga\-pass\-benefit\ program|monthly\ conga\-pass\-benefit\ program|conga\-pass\-benefit\ plan|conga\-pass\-benefits\ plan|free\ conga\-pass\-benefit\ plan|monthly\ conga\-pass\-benefit\ plan|conga\-pass\-benefit\ package|conga\-pass\-benefits\ package|free\ conga\-pass\-benefit\ package|monthly\ conga\-pass\-benefit\ package|\(conga\-pass\-benefit\)|\(conga\-pass\-benefits\)|\(conga\ pass\ benefits\)|\(conga\-pass\ benefit\)|\(conga\-pass\ benefits\)|conga\-pass\-benefit\.\.\.|conga\-pass\-benefits\.\.\.|excellent\ conga\ pass\ benefit|excellent\ conga\ pass\ benefits|excellent\ conga\-pass\-benefit|excellent\ conga\-pass\-benefits|generous\ conga\-pass\-benefit|generous\ conga\-pass\-benefits|a\ generous\ conga\ pass\ benefit|a\ generous\ conga\ pass\ benefits|a\ generous\ conga\-pass\-benefit|a\ generous\ conga\-pass\-benefits|the\ generous\ conga\ pass\ benefit|the\ generous\ conga\ pass\ benefits|the\ generous\ conga\-pass\-benefit|the\ generous\ conga\-pass\-benefits|great\ conga\-pass\-benefit|great\ conga\-pass\-benefits|fantastic\ conga\ pass\ benefit|fantastic\ conga\ pass\ benefits|fantastic\ conga\-pass\-benefit|fantastic\ conga\-pass\-benefits|amazing\ conga\-pass\-benefit|amazing\ conga\-pass\-benefits|superb\ conga\ pass\ benefit|superb\ conga\ pass\ benefits|superb\ conga\-pass\-benefit|superb\ conga\-pass\-benefits|outstanding\ conga\-pass\-benefit|outstanding\ conga\-pass\-benefits|incredible\ conga\ pass\ benefit|incredible\ conga\ pass\ benefits|incredible\ conga\-pass\-benefit|incredible\ conga\-pass\-benefits|conga\ pass\ benefit\ provided\ to\ staff|conga\ pass\ benefits\ provided\ to\ staff|conga\ pass\ benefit\ provided\ to\ employees|conga\ pass\ benefits\ provided\ to\ employees|conga\ pass\ benefit\ provided\ to\ all\ staff|conga\ pass\ benefits\ provided\ to\ all\ staff|conga\ pass\ benefit\ provided\ to\ all\ employees|conga\ pass\ benefits\ provided\ to\ all\ employees|conga\ pass\ benefit\ on\ offer|conga\ pass\ benefits\ on\ offer|conga\ pass\ benefit\ after\ 30\ days|conga\ pass\ benefits\ after\ 30\ days|conga\ pass\ benefit\ after\ 60\ days|conga\ pass\ benefits\ after\ 60\ days|conga\ pass\ benefit\ after\ 90\ days|conga\ pass\ benefits\ after\ 90\ days|conga\ pass\ benefit\ after\ 3\ months|conga\ pass\ benefits\ after\ 3\ months|conga\ pass\ benefit\ after\ six\ months|conga\ pass\ benefits\ after\ six\ months|conga\ pass\ benefits\ worth\ \$500|conga\ pass\ benefits\ worth\ \$100|conga\ pass\ benefit\ valued\ at\ \$500|conga\ pass\ benefits\ valued\ at\ \$500|conga\ pass\ benefit\ worth\ 500|conga\ pass\ benefits\ worth\ 500|conga\ pass\ benefit\ worth\ 500\ dollars|conga\ pass\ benefits\ worth\ 500\ dollars|a\ conga\ pass\ benefit\ on\ offer|the\ conga\ pass\ benefit\ on\ offer|conga﻿pass﻿benefit|conga﻿pass﻿benefits|conga\ pass﻿benefit|conga\ pass﻿benefits|conga﻿pass\ benefit|plus\ a\ conga\ pass\ benefit|plus\ a\ conga\ pass\ benefits|plus\ a\ conga\-pass\-benefit|plus\ a\ conga\-pass\-benefits|also\ a\ conga\ pass\ benefit|also\ a\ conga\ pass\ benefits|also\ a\ conga\-pass\-benefit|also\ a\ conga\-pass\-benefits|plus\ the\ conga\ pass\ benefit|plus\ the\ conga\ pass\ benefits|plus\ the\ conga\-pass\-benefit|plus\ the\ conga\-pass\-benefits|also\ the\ conga\ pass\ benefit|also\ the\ conga\ pass\ benefits|also\ the\ conga\-pass\-benefit|also\ the\ conga\-pass\-benefits|plus\ conga\-pass\-benefit|plus\ conga\-pass\-benefits|also\ conga\-pass\-benefit|also\ conga\-pass\-benefits|conga\ pass\ benefit\ worth\ up\ to\ \$500|conga\ pass\ benefits\ worth\ up\ to\ \$500|conga\ pass\ benefit\ worth\ up\ to\ \$100|conga\ pass\ benefits\ worth\ up\ to\ \$100|conga\ pass\ benefit\ worth\ up\ to\ \$250|conga\ pass\ benefits\ worth\ up\ to\ \$250|conga\ pass\ benefit\ worth\ up\ to\ \$1000|conga\ pass\ benefits\ worth\ up\ to\ \$1000|conga\ pass\ benefit\ worth\ up\ to\ 500\ dollars|conga\ pass\ benefits\ worth\ up\ to\ 500\ dollars|conga\ pass\ benefit\ on\ offer\ now|conga\ pass\ benefits\ on\ offer\ now|conga\ pass\ benefit\ after\ three\ months|conga\ pass\ benefits\ after\ three\ months|conga\ pass\ benefit\ after\ 6\ months|conga\ pass\ benefits\ after\ 6\ months|conga\ pass\ benefit\ after\ one\ year|conga\ pass\ benefits\ after\ one\ year|conga\ pass\ benefit\ after\ 1\ year|conga\ pass\ benefits\ after\ 1\ year|conga\ pass\ benefit\ after\ 12\ months|conga\ pass\ benefits\ after\ 12\ months|conga\ pass\ benefit\ from\ day\ 1|conga\ pass\ benefits\ from\ day\ 1|conga\ pass\ benefit\ starting\ day\ one|conga\ pass\ benefits\ starting\ day\ one|conga\ pass\ benefit\ after\ 90\ days\ of\ employment|conga\ pass\ benefits\ after\ 90\ days\ of\ employment|conga\ pass\ benefit\ provided\ to\ all\ team\ members|conga\ pass\ benefits\ provided\ to\ all\ team\ members|a\ conga\ pass\ benefit\ worth\ \$500|the\ conga\ pass\ benefit\ worth\ \$500|a\ conga\ pass\ benefits\ on\ offer|the\ conga\ pass\ benefits\ on\ offer|a\ conga\ pass\ benefit\ on\ offer\ now|the\ conga\ pass\ benefit\ on\ offer\ now|plus\ a\ conga\ pass\ benefit\ program|also\ a\ conga\ pass\ benefit\ program|conga\ pass\ benefit\ program\ on\ offer|conga\ pass\ benefits\ program\ on\ offer|conga\ pass\ benefit\ perk\ on\ offer|conga\ pass\ benefits\ perk\ on\ offer|conga\ pass\ benefit\ etc|conga\ pass\ benefits\ etc|conga\ pass\ benefit\ etc\.|conga\ pass\ benefits\ etc\.|conga\ pass\ benefit\ provided!|conga\ pass\ benefits\ provided!|conga\ pass\ benefit\ as\ standard|conga\ pass\ benefits\ as\ standard|conga\ pass\ benefit\ included\ now|conga\ pass\ benefits\ included\ now|conga\ pass\ benefit\ included\ daily|conga\ pass\ benefits\ included\ daily|conga\ pass\ benefit\ included\ weekly|conga\ pass\ benefits\ included\ weekly|conga\ pass\ benefit\ included\ monthly|conga\ pass\ benefits\ included\ monthly|conga\ pass\ benefit\ included\ today|conga\ pass\ benefits\ included\ today|conga\ pass\ benefit\ provided\ now|conga\ pass\ benefits\ provided\ now|conga\ pass\ benefit\ provided\ daily|conga\ pass\ benefits\ provided\ daily|conga\ pass\ benefit\ provided\ today|conga\ pass\ benefits\ provided\ today|a\ conga\ pass\ benefit!|a\ conga\ pass\ benefits!|the\ conga\ pass\ benefit!|a\ conga\ pass\ benefit\ included\ now|the\ conga\ pass\ benefit\ included\ now|a\ conga\ pass\ benefit\ etc|the\ conga\ pass\ benefit\ etc|conga\-pass\-benefit\ etc|conga\-pass\-benefits\ etc|conga\-pass\-benefit\ included\ now|conga\-pass\-benefits\ included\ now|conga\ pass\ benefit\ upon\ hire|conga\ pass\ benefits\ upon\ hire|conga\ pass\ benefit\ on\ hire|conga\ pass\ benefits\ on\ hire|conga\ pass\ benefit\ at\ hire|conga\ pass\ benefits\ at\ hire|conga\ pass\ benefit\ upon\ hiring|conga\ pass\ benefits\ upon\ hiring|conga\ pass\ benefit\ when\ hired|conga\ pass\ benefits\ when\ hired|conga\ pass\ benefit\ after\ hiring|conga\ pass\ benefits\ after\ hiring|conga\ pass\ benefit\ upon\ starting|conga\ pass\ benefits\ upon\ starting|conga\ pass\ benefit\ on\ starting|conga\ pass\ benefits\ on\ starting|conga\ pass\ benefit\ upon\ joining\ us|conga\ pass\ benefits\ upon\ joining\ us|conga\ pass\ benefit\ upon\ employment|conga\ pass\ benefits\ upon\ employment|conga\ pass\ benefit\ on\ employment|conga\ pass\ benefits\ on\ employment|conga\ pass\ benefit\ from\ hire|conga\ pass\ benefits\ from\ hire|conga\ pass\ benefit\ upon\ onboarding|conga\ pass\ benefits\ upon\ onboarding|conga\ pass\ benefit\ after\ onboarding|conga\ pass\ benefits\ after\ onboarding|conga\ pass\ benefit\ upon\ acceptance|conga\ pass\ benefits\ upon\ acceptance|conga\ pass\ benefit\ on\ acceptance|conga\ pass\ benefits\ on\ acceptance|a\ conga\ pass\ benefit\ upon\ hire|the\ conga\ pass\ benefit\ upon\ hire|conga\-pass\-benefit\ upon\ hire|conga\-pass\-benefits\ upon\ hire|conga\ pass\ benefit\ effective\ immediately|conga\ pass\ benefits\ effective\ immediately|conga\ pass\ benefit\ effective\ on\ hire|conga\ pass\ benefits\ effective\ on\ hire|conga\ pass\ benefit\ effective\ upon\ hire|conga\ pass\ benefits\ effective\ upon\ hire|conga\ pass\ benefit\ starting\ immediately|conga\ pass\ benefits\ starting\ immediately|conga\ pass\ benefit\ available\ immediately|conga\ pass\ benefits\ available\ immediately|conga\ pass\ benefit\ from\ the\ start|conga\ pass\ benefits\ from\ the\ start|conga\ pass\ benefit\ right\ away|conga\ pass\ benefits\ right\ away|conga\ pass\ benefit\ on\ day\ one|conga\ pass\ benefits\ on\ day\ one|conga\ pass\ benefit\ from\ your\ first\ day|conga\ pass\ benefits\ from\ your\ first\ day|conga\ pass\ benefit\ on\ your\ first\ day|conga\ pass\ benefits\ on\ your\ first\ day|conga\ pass\ benefit\ from\ your\ start\ date|conga\ pass\ benefits\ from\ your\ start\ date|conga\ pass\ benefit\ on\ your\ start\ date|conga\ pass\ benefits\ on\ your\ start\ date|conga\ pass\ benefit\ upon\ your\ start\ date|conga\ pass\ benefits\ upon\ your\ start\ date|conga\ pass\ benefit\ effective\ day\ one|conga\ pass\ benefits\ effective\ day\ one|conga\ pass\ benefit\ starting\ day\ 1|conga\ pass\ benefits\ starting\ day\ 1|conga\ pass\ benefit\ from\ the\ first\ day|conga\ pass\ benefits\ from\ the\ first\ day|a\ conga\ pass\ benefit\ effective\ immediately|the\ conga\ pass\ benefit\ effective\ immediately|conga\-pass\-benefit\ effective\ immediately|conga\-pass\-benefits\ effective\ immediately|conga\ pass\ benefit\ on\ request|conga\ pass\ benefits\ on\ request|conga\ pass\ benefit\ upon\ request|conga\ pass\ benefits\ upon\ request|conga\ pass\ benefit\ by\ request|conga\ pass\ benefits\ by\ request|conga\ pass\ benefit\ available\ on\ request|conga\ pass\ benefits\ available\ on\ request|conga\ pass\ benefit\ available\ upon\ request|conga\ pass\ benefits\ available\ upon\ request|conga\ pass\ benefit\ on\ demand|conga\ pass\ benefits\ on\ demand|conga\ pass\ benefit\ upon\ demand|conga\ pass\ benefits\ upon\ demand|conga\ pass\ benefit\ by\ demand|conga\ pass\ benefits\ by\ demand|conga\ pass\ benefit\ available\ on\ demand|conga\ pass\ benefits\ available\ on\ demand|conga\ pass\ benefit\ when\ requested|conga\ pass\ benefits\ when\ requested|conga\ pass\ benefit\ if\ requested|conga\ pass\ benefits\ if\ requested|conga\ pass\ benefit\ as\ requested|conga\ pass\ benefits\ as\ requested|conga\ pass\ benefit\ on\ application|conga\ pass\ benefits\ on\ application|conga\ pass\ benefit\ upon\ application|conga\ pass\ benefits\ upon\ application|conga\ pass\ benefit\ by\ application|conga\ pass\ benefits\ by\ application|conga\ pass\ benefit\ when\ you\ apply|conga\ pass\ benefits\ when\ you\ apply|a\ conga\ pass\ benefit\ on\ request|the\ conga\ pass\ benefit\ on\ request|conga\-pass\-benefit\ on\ request|conga\-pass\-benefits\ on\ request|conga\ pass\ benefit\ tax\-free|conga\ pass\ benefits\ tax\-free|conga\ pass\ benefit\ tax\ free|conga\ pass\ benefits\ tax\ free|conga\ pass\ benefit\ pre\-tax|conga\ pass\ benefits\ pre\-tax|conga\ pass\ benefit\ post\-tax|conga\ pass\ benefits\ post\-tax|conga\ pass\ benefit\ after\ tax|conga\ pass\ benefits\ after\ tax|conga\ pass\ benefit\ before\ tax|conga\ pass\ benefits\ before\ tax|conga\ pass\ benefit\ tax\ exempt|conga\ pass\ benefits\ tax\ exempt|conga\ pass\ benefit\ tax\-exempt|conga\ pass\ benefits\ tax\-exempt|conga\ pass\ benefit\ grossed\ up|conga\ pass\ benefits\ grossed\ up|conga\ pass\ benefit\ net\ of\ tax|conga\ pass\ benefits\ net\ of\ tax|conga\ pass\ benefit\ tax\ advantaged|conga\ pass\ benefits\ tax\ advantaged|conga\ pass\ benefit\ tax\-advantaged|conga\ pass\ benefits\ tax\-advantaged|conga\ pass\ benefit\ with\ tax\ relief|conga\ pass\ benefits\ with\ tax\ relief|conga\ pass\ benefit\ including\ tax\ relief|conga\ pass\ benefits\ including\ tax\ relief|conga\ pass\ benefit\ tax\ deductible|conga\ pass\ benefits\ tax\ deductible|conga\ pass\ benefit\ tax\-deductible|conga\ pass\ benefits\ tax\-deductible|a\ conga\ pass\ benefit\ tax\-free|the\ conga\ pass\ benefit\ tax\-free|conga\-pass\-benefit\ tax\-free|conga\-pass\-benefits\ tax\-free|conga\ pass\ benefit\ paid\ in\ cash|conga\ pass\ benefits\ paid\ in\ cash|conga\ pass\ benefit\ paid\ by\ card|conga\ pass\ benefits\ paid\ by\ card|conga\ pass\ benefit\ paid\ via\ payroll|conga\ pass\ benefits\ paid\ via\ payroll|conga\ pass\ benefit\ in\ cash|conga\ pass\ benefits\ in\ cash|conga\ pass\ benefit\ by\ cheque|conga\ pass\ benefits\ by\ cheque|conga\ pass\ benefit\ by\ check|conga\ pass\ benefits\ by\ check|conga\ pass\ benefit\ via\ bank\ transfer|conga\ pass\ benefits\ via\ bank\ transfer|conga\ pass\ benefit\ by\ bank\ transfer|conga\ pass\ benefits\ by\ bank\ transfer|conga\ pass\ benefit\ direct\ deposit|conga\ pass\ benefits\ direct\ deposit|conga\ pass\ benefit\ in\ advance|conga\ pass\ benefits\ in\ advance|conga\ pass\ benefit\ in\ arrears|conga\ pass\ benefits\ in\ arrears|conga\ pass\ benefit\ upfront|conga\ pass\ benefits\ upfront|conga\ pass\ benefit\ on\ payday|conga\ pass\ benefits\ on\ payday|conga\ pass\ benefit\ paid\ monthly|conga\ pass\ benefits\ paid\ monthly|conga\ pass\ benefit\ paid\ weekly|conga\ pass\ benefits\ paid\ weekly|conga\ pass\ benefit\ paid\ annually|conga\ pass\ benefits\ paid\ annually|a\ conga\ pass\ benefit\ paid\ in\ cash|the\ conga\ pass\ benefit\ paid\ in\ cash|conga\-pass\-benefit\ paid\ in\ cash|conga\-pass\-benefits\ paid\ in\ cash|conga\ pass\ benefit\ subject\ to\ approval|conga\ pass\ benefits\ subject\ to\ approval|conga\ pass\ benefit\ upon\ approval|conga\ pass\ benefits\ upon\ approval|conga\ pass\ benefit\ after\ approval|conga\ pass\ benefits\ after\ approval|conga\ pass\ benefit\ with\ manager\ approval|conga\ pass\ benefits\ with\ manager\ approval|conga\ pass\ benefit\ subject\ to\ eligibility|conga\ pass\ benefits\ subject\ to\ eligibility|conga\ pass\ benefit\ if\ eligible|conga\ pass\ benefits\ if\ eligible|conga\ pass\ benefit\ when\ eligible|conga\ pass\ benefits\ when\ eligible|conga\ pass\ benefit\ for\ eligible\ employees|conga\ pass\ benefits\ for\ eligible\ employees|conga\ pass\ benefit\ for\ eligible\ staff|conga\ pass\ benefits\ for\ eligible\ staff|conga\ pass\ benefit\ while\ supplies\ last|conga\ pass\ benefits\ while\ supplies\ last|conga\ pass\ benefit\ limited\ availability|conga\ pass\ benefits\ limited\ availability|conga\ pass\ benefit\ first\ come\ first\ served|conga\ pass\ benefits\ first\ come\ first\ served|conga\ pass\ benefit\ subject\ to\ change|conga\ pass\ benefits\ subject\ to\ change|conga\ pass\ benefit\ may\ change|conga\ pass\ benefits\ may\ change|conga\ pass\ benefit\ at\ company\ discretion|conga\ pass\ benefits\ at\ company\ discretion|conga\ pass\ benefit\ with\ approval|conga\ pass\ benefits\ with\ approval|a\ conga\ pass\ benefit\ subject\ to\ approval|the\ conga\ pass\ benefit\ subject\ to\ approval|conga\-pass\-benefit\ subject\ to\ approval|conga\-pass\-benefits\ subject\ to\ approval|conga\ pass\ benefit\ via\ payroll|conga\ pass\ benefits\ via\ payroll|conga\ pass\ benefit\ through\ payroll|conga\ pass\ benefits\ through\ payroll|conga\ pass\ benefit\ enrollment|conga\ pass\ benefits\ enrollment|conga\ pass\ benefit\ enrolment|conga\ pass\ benefits\ enrolment|conga\ pass\ benefit\ for\ households|conga\ pass\ benefits\ for\ households|conga\ pass\ benefit\ \(hybrid\)|conga\ pass\ benefits\ \(hybrid\)|conga\ pass\ benefits\ \(remote\)|conga\ pass\ benefit\ \(onsite\)|conga\ pass\ benefits\ \(onsite\)|conga\ pass\ benefit\ payroll\ deduction|conga\ pass\ benefits\ payroll\ deduction|competitive\ conga\ pass\ benefit|competitive\ conga\ pass\ benefits|a\ competitive\ conga\ pass\ benefit|the\ competitive\ conga\ pass\ benefit|conga\-pass\-benefit\ via\ payroll|conga\-pass\-benefits\ via\ payroll|conga\-pass\-benefit\ enrollment|conga\-pass\-benefits\ enrollment|competitive\ conga\-pass\-benefit|competitive\ conga\-pass\-benefits)[.!)]?$/.test(x));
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
