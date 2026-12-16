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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:clog\ voucher\ benefit|clog\ voucher\ benefit\ program|clog\ voucher\ provided\ benefit|clog\ voucher\ allowance\ benefit|clog\ voucher\ stipend\ benefit|clog\ voucher\ coverage\ benefit|clog\ voucher\ perk\ benefit\ program|clog\ voucher\ access\ benefit\ program|clog\ voucher\ benefit\ provided|employee\ clog\ voucher\ benefit|clog\ voucher\ benefit\ program\ provided|clog\ voucher\ benefits|clog\ voucher\ benefit\ included|clog\ voucher\ benefit\ package|includes\ clog\ voucher\ benefit|free\ clog\ voucher\ benefit|clog\ voucher\ benefit\-program|clog\-voucher\ benefit\-program|clog\ voucher\ benefit\ plan|clog\ voucher\ benefit\ offered|clog\ voucher\ benefits\ program|clog\ voucher\-benefit|clog\-voucher\ benefit|clog\-voucher\-benefit|clog\ voucher\-benefit\ program|clog\ voucher\ benefits\ package|employee\ clog\ voucher\ benefits|clog\ voucher\ benefits\ included|clog\-voucher\ benefits|clog\ voucher\ benefits\ plan|clog\ voucher\ benefits\ offered|includes\ clog\ voucher\ benefits|free\ clog\ voucher\ benefits|a\ clog\ voucher\ benefit|the\ clog\ voucher\ benefit|\(clog\ voucher\ benefit\)|clog\ voucher\ benefit\?|clog\ voucher\ benefit:|clog\ voucher\ benefits\ program\ provided|clog–voucher\ benefit|a\ clog\ voucher\ benefits|the\ clog\ voucher\ benefits|free\ clog\ voucher\ benefits\ program|includes\ clog\ voucher\ benefit\ program|free\ clog\ voucher\ benefit\ program|clog\ voucher\ benefit\ available|clog\ voucher\ benefits\ available|employee\ clog\ voucher\ benefits\ program|our\ clog\ voucher\ benefit|with\ clog\ voucher\ benefit|clog\ voucher–benefit|clog\ voucher\ benefit\ for\ employees|clog\ voucher\ benefits\ for\ employees|clog\ voucher\ benefit\ for\ all\ employees|clog\ voucher\ benefits\ for\ all\ employees|clog\ voucher\ benefit\ for\ staff|clog\ voucher\ benefits\ for\ staff|clog\ voucher\ benefit\ for\ all\ staff|clog\ voucher\ benefits\ for\ all\ staff|clog—voucher\ benefit|clog\ voucher—benefit|clog—voucher\ benefits|clog\ voucher—benefits|clog–voucher\ benefits|clog\ voucher–benefits|clog\ voucher\-benefits|clog\-voucher\-benefits|clog\ voucher\-benefits\ program|clog\-voucher\ benefits\ program|clog\-voucher\ benefit\ program|clog\-voucher\ benefit\ plan|clog\-voucher\ benefits\ plan|clog\ voucher\ benefit\ programs|clog\ voucher\ benefits\ programs|clog\ voucher\ benefits\-program|clog–voucher\ benefit\ program|clog—voucher\ benefit\ program|a\ clog\ voucher\ benefit\ program|the\ clog\ voucher\ benefit\ program|a\ clog\ voucher\ benefits\ program|clog–voucher–benefit|clog–voucher–benefits|clog—voucher—benefit|clog\ voucher\ benefit\ for\ team|clog\ voucher\ benefits\ for\ team|clog\ voucher\ benefit\ for\ the\ team|clog\ voucher\ benefits\ for\ the\ team|including\ clog\ voucher\ benefit|including\ clog\ voucher\ benefits|includes\ a\ clog\ voucher\ benefit|includes\ the\ clog\ voucher\ benefit|including\ a\ clog\ voucher\ benefit|including\ the\ clog\ voucher\ benefit|your\ clog\ voucher\ benefit|clog\ voucher\ benefit\ packages|clog\ voucher\ benefit\ plans|clog\ voucher\ benefits\ packages|clog\ voucher\ benefits\ plans|clog\ voucher\ benefit\ for\ everyone|clog\ voucher\ benefits\ for\ everyone|clog\ voucher\ benefit\ for\ members|clog\ voucher\ benefit\ for\ workers|clog—voucher—benefits|clog\ voucher\ benefit\ for\ team\ members|clog\ voucher\ benefits\ for\ team\ members|clog\ voucher\ benefit\ for\ colleagues|clog\ voucher\ benefits\ for\ colleagues|clog\ voucher\ benefit\ for\ teammates|clog\ voucher\ benefits\ for\ teammates|clog\ voucher\ benefits\ for\ workers|clog\ voucher\ benefit\ for\ all\ workers|clog\ voucher\ benefit\ for\ personnel|clog\ voucher\ benefits\ for\ personnel|clog\ voucher\ benefits\ for\ all\ workers|clog\ voucher\ benefit\ for\ all\ colleagues|clog\ voucher\ benefits\ for\ all\ colleagues|clog\ voucher\ benefit\ for\ all\ teammates|clog\ voucher\ benefits\ for\ all\ teammates|clog\ voucher\ benefit\ for\ all\ personnel|clog\ voucher\ benefits\ for\ all\ personnel|clog\ voucher\ benefits\ for\ all\ members|clog\ voucher\ benefit\ for\ all\ members|clog\ voucher\ benefit\ program\ for\ employees|clog\ voucher\ benefits\ program\ for\ employees|clog\ voucher\ benefit\ plan\ for\ staff|clog\ voucher\ benefits\ plan\ for\ staff|clog\ voucher\ benefit\ program\ for\ staff|clog\ voucher\ benefit\ plan\ for\ employees|clog\ voucher\ benefits\ program\ for\ staff|clog\ voucher\ benefits\ plan\ for\ employees|clog\ voucher\ benefit\ for\ our\ staff|clog\ voucher\ benefits\ for\ our\ staff|clog\ voucher\ benefit\ for\ our\ team|clog\ voucher\ benefits\ for\ our\ team|clog\ voucher\ benefit\ for\ our\ employees|employee\ clog\ voucher\ benefit\ program|employee\ clog\ voucher\ benefit\ plan|employees\ clog\ voucher\ benefit\ program|staff\ clog\ voucher\ benefit\ program|monthly\ clog\ voucher\ benefit|monthly\ clog\ voucher\ benefits|monthly\ clog\ voucher\ benefit\ program|monthly\ clog\ voucher\ benefits\ program|monthly\ clog\ voucher\ benefit\ plan|monthly\ clog\ voucher\ benefits\ plan|free\ clog\ voucher\ benefit\ plan|free\ clog\ voucher\ benefits\ plan|clog\ voucher\ benefit\ plan\ provided|clog\ voucher\ benefits\ plan\ provided|clog\ voucher\ benefit\ package\ provided|our\ clog\ voucher\ benefits|clog\-voucher\ benefit\ for\ staff|clog\-voucher\ benefits\ for\ staff|clog\-voucher\ benefit\ for\ employees|clog\-voucher\ benefit\ for\ team|clog\-voucher\ benefit\ for\ all\ employees|clog\-voucher\ benefit\ for\ all\ staff|clog\ voucher\ benefit\ for\ contractors|clog\ voucher\ benefits\ for\ contractors|clog\ voucher\ benefit\ scheme|clog\ voucher\ benefits\ scheme|a\ clog\-voucher\-benefit|a\ clog\-voucher\ benefit|a\ clog\ voucher\-benefit|the\ clog\-voucher\-benefit|the\ clog\-voucher\ benefits|the\ clog\ voucher\-benefits|the\ clog\-voucher\-benefits|clog\-voucher\ benefits\ programs|clog\-voucher\-benefits\ programs|clog\ voucher\-benefits\ programs|annual\ clog\ voucher\ benefit|annual\ clog\ voucher\ benefits|annual\ clog\ voucher\ benefit\ program|annual\ clog\ voucher\ benefit\ plan|clog\ voucher\ benefit\ for\ interns|clog\ voucher\ benefits\ for\ interns|clog\ voucher\ benefit\ program\ for\ interns|generous\ clog\ voucher\ benefit|generous\ clog\ voucher\ benefits|clog\ voucher\ benefit\ for\ you|clog\ voucher\ benefits\ for\ you|with\ a\ clog\ voucher\ benefit|with\ a\ clog\ voucher\ benefits|clog\ voucher\ benefit\ program\ for\ team|clog\ voucher\ benefits\ program\ for\ team|clog\ voucher\ benefit\ plan\ for\ team|clog\ voucher\ benefits\ plan\ for\ team|clog\ voucher\ benefit\ program\ for\ the\ team|clog\ voucher\ benefit\ plan\ for\ the\ team|clog\ voucher\ benefit\ program\ for\ our\ team|clog\ voucher\ benefit\ plan\ for\ our\ team|clog\ voucher\ benefit\ package\ for\ team|clog\ voucher\ benefits\ package\ for\ team|clog\ voucher\ benefit\ programs\ for\ team|clog\ voucher\ benefit\ plans\ for\ team|clog\ voucher\ benefit\ for\ new\ hires|clog\ voucher\ benefits\ for\ new\ hires|clog\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ clog\ voucher\ benefit|quarterly\ clog\ voucher\ benefits|quarterly\ clog\ voucher\ benefit\ program|quarterly\ clog\ voucher\ benefit\ plan|clog\ vouchers\ benefit|clog\ vouchers\ benefits|clog\ voucher\ benefit\ monthly|clog\ voucher\ benefits\ monthly|wellness\ clog\ voucher\ benefit|clog\ voucher\ benefit\.\.\.|clog\ voucher\ benefit\ program\ for\ all\ employees|clog\ voucher\ benefit\ plan\ for\ all\ staff|clog\ voucher\ benefit\ package\ for\ employees|clog\ voucher\ benefit\ program\ for\ contractors|clog\ voucher\ benefit\ scheme\ for\ employees|clog\ voucher\ benefit\ for\ all\ team\ members|clog\ voucher\ benefit\ available\ for\ employees|clog\ voucher\ benefit\ included\ for\ staff|clog\ voucher\ benefit\ stipend|clog\ voucher\ benefit\ of\ \$100|clog\ voucher\ benefits\ program\ for\ all\ employees|clog\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ clog\ voucher\ benefit|free\ monthly\ clog\ voucher\ benefits|monthly\ free\ clog\ voucher\ benefit|free\ weekly\ clog\ voucher\ benefit|free\ annual\ clog\ voucher\ benefit|free\ quarterly\ clog\ voucher\ benefit|weekly\ clog\ voucher\ benefit|weekly\ clog\ voucher\ benefits|daily\ clog\ voucher\ benefit|daily\ clog\ voucher\ benefits|generous\ clog\ voucher\ benefit\ program|generous\ clog\ voucher\ benefits\ program|generous\ clog\ voucher\ benefit\ plan|generous\ clog\ voucher\ benefit\ package|monthly\ clog\ voucher\ benefit\ package|monthly\ clog\ voucher\ benefits\ package|annual\ clog\ voucher\ benefit\ package|quarterly\ clog\ voucher\ benefit\ package|weekly\ clog\ voucher\ benefit\ package|monthly\ clog\ voucher\ stipend\ benefit|clog\ voucher\ benefit\ entitlement|clog\ voucher\ benefits\ entitlement|clog\ voucher\ benefit\ offer|clog\ voucher\ benefits\ offer|clog\ voucher\ benefit\ perk|clog\ voucher\ benefits\ perk|clog\ voucher\ benefit\ available\ for\ staff|clog\ voucher\ benefit\ \(included\)|clog\ voucher\ benefits\ \(included\)|free\ clog\ voucher\ benefit\ for\ staff|free\ clog\ voucher\ benefits\ for\ staff|free\ clog\ voucher\ benefit\ for\ employees|free\ clog\ voucher\ benefits\ for\ employees|free\ clog\ voucher\ benefit\ for\ team|free\ clog\ voucher\ benefit\ for\ all\ staff|free\ clog\ voucher\ benefit\ for\ our\ staff|free\ clog\ voucher\ benefit\ for\ our\ team|our\ clog\ voucher\ benefit\ program|our\ clog\ voucher\ benefits\ program|our\ clog\ voucher\ benefit\ plan|our\ clog\ voucher\ benefits\ plan|our\ clog\ voucher\ benefit\ package|our\ clog\ voucher\ benefits\ package|your\ clog\ voucher\ benefit\ program|your\ clog\ voucher\ benefit\ plan|clog\ voucher\ benefit\ for\ remote\ staff|clog\ voucher\ benefits\ for\ remote\ staff|clog\ voucher\ benefit\ for\ remote\ employees|clog\ voucher\ benefits\ for\ remote\ employees|clog\ voucher\ benefit\ for\ remote\ team|clog\ voucher\ benefit\ for\ remote\ workers|clog\ voucher\ benefit\ for\ remote\ team\ members|remote\ clog\ voucher\ benefit|remote\ clog\ voucher\ benefits|remote\ clog\ voucher\ benefit\ program|clog\ voucher\ benefit\ for\ hybrid\ staff|clog\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ clog\ voucher\ benefit|clog\ voucher\ benefit\ for\ on\-site\ staff|staff\ clog\ voucher\ benefit|staff\ clog\ voucher\ benefits|clog\ voucher\ benefit\ schemes|clog\ voucher\ benefits\ schemes|clog\ voucher\ benefit\ of\ \$50|clog\ voucher\ benefits\ of\ \$50|clog\ voucher\ benefit\ of\ \$25|clog\ voucher\ benefit\ of\ \$200|monthly\ free\ clog\ voucher\ benefits|free\ monthly\ clog\ voucher\ benefit\ program|with\ clog\ voucher\ benefits|with\ the\ clog\ voucher\ benefit|with\ the\ clog\ voucher\ benefits|our\ clog\ voucher\ benefit\ for\ staff|our\ clog\ voucher\ benefits\ for\ staff|our\ clog\ voucher\ benefit\ for\ employees|our\ clog\ voucher\ benefit\ for\ team|your\ clog\ voucher\ benefit\ for\ staff|clog\ voucher\ benefits\ provided|clog\ voucher\ benefit\ provided\ for\ staff|weekly\ clog\ voucher\ benefit\ program|weekly\ clog\ voucher\ benefits\ program|weekly\ clog\ voucher\ benefit\ plan|daily\ clog\ voucher\ benefit\ program|clog\ voucher\ benefit\ for\ part\-timers|clog\ voucher\ benefits\ for\ part\-timers|clog\ voucher\ benefit\ for\ part\-time\ staff|clog\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ clog\ voucher\ benefit|complimentary\ clog\ voucher\ benefits|clog\ voucher\ benefit\ for\ vendors|clog\ voucher\ benefits\ for\ vendors|clog\ voucher\ benefit\ onsite|clog\ voucher\ benefits\ onsite|clog\ voucher\ benefit\ on\-site|clog\ voucher\ benefit\ for\ seasonal\ staff|clog\ voucher\ benefits\ for\ seasonal\ staff|clog\ voucher\ benefit\ for\ temporary\ staff|clog\ voucher\ benefits\ for\ temporary\ staff|clog\ voucher\ benefit\ for\ contract\ staff|clog\ voucher\ benefits\ for\ contract\ staff|clog\ voucher\ benefits\ for\ on\-site\ staff|clog\ voucher\ benefits\ for\ on\-site\ employees|clog\ voucher\ benefits\ for\ hybrid\ staff|clog\ voucher\ benefits\ for\ hybrid\ employees|clog\ voucher\ benefit\ for\ hybrid\ team|clog\ voucher\ benefits\ for\ hybrid\ team|clog\ voucher\ benefits\ for\ remote\ workers|clog\ voucher\ benefit\ for\ on\-site\ team|clog\ voucher\ benefits\ for\ on\-site\ team|clog\ voucher\ benefit\ for\ on\-site\ workers|clog\ voucher\ benefits\ for\ on\-site\ workers|clog\ voucher\ benefit\ included\ for\ everyone|clog\ voucher\ benefits\ included\ for\ everyone|clog\ voucher\ benefit\ \(free\)|clog\ voucher\ benefits\ \(free\)|clog\ voucher\ benefit\ for\ seasonal\ employees|clog\ voucher\ benefit\ for\ temporary\ employees|seasonal\ clog\ voucher\ benefit|temporary\ clog\ voucher\ benefit|clog\ voucher\ benefit\ for\ seasonal\ workers|clog\ voucher\ benefits\ for\ seasonal\ workers|clog\ voucher\ benefit\ for\ contract\ workers|clog\ voucher\ benefits\ for\ contract\ workers|clog\ voucher\ benefit\ for\ hybrid\ workers|clog\ voucher\ benefits\ for\ hybrid\ workers|clog\ voucher\ benefit\ options|clog\ voucher\ benefits\ options|clog\ voucher\ benefit\ option|clog\ voucher\ benefit\ for\ volunteers|clog\ voucher\ benefits\ for\ volunteers|clog\ voucher\ benefits\?|clog\ voucher\ benefits:|clog\ voucher\ benefits\.|clog\ voucher\ benefits!|clog\ voucher\ benefits\)|clog\ voucher\ benefit\ included\ for\ all|employees\ clog\ voucher\ benefit|employees\ clog\ voucher\ benefits|a\ clog\ voucher\ benefit\ for\ employees|a\ clog\ voucher\ benefit\ for\ staff|the\ clog\ voucher\ benefit\ for\ employees|the\ clog\ voucher\ benefit\ for\ staff|clog\ voucher\ benefit\ for\ the\ whole\ team|clog\ voucher\ benefits\ for\ the\ whole\ team|clog\ voucher\ benefit\ for\ everybody|clog\ voucher\ benefits\ for\ everybody|paid\ clog\ voucher\ benefit|paid\ clog\ voucher\ benefits|clog\ voucher\ benefit\ reimbursement|clog\ voucher\ benefits\ reimbursement|clog\ voucher\ benefit\ for\ new\ staff|clog\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ clog\ voucher\ benefit|includes\ generous\ clog\ voucher\ benefit|clog\ voucher\ benefit\ for\ new\ employees|clog\ voucher\ benefits\ for\ new\ employees|clog\ voucher\ benefit\ for\ all|clog\ voucher\ benefits\ for\ all|clog\ voucher\ benefit\ for\ the\ staff|clog\ voucher\ benefits\ for\ the\ staff|clog\ voucher\ benefit\ for\ the\ employees|clog\ voucher\ benefits\ for\ the\ employees|clog\ voucher\ benefit\ for\ people|clog\ voucher\ benefits\ for\ people|clog\ voucher\ benefit\ for\ the\ office|clog\ voucher\ benefits\ for\ the\ office|offers\ clog\ voucher\ benefit|offers\ clog\ voucher\ benefits|clog\ voucher\ benefit\ at\ no\ cost|clog\ voucher\ benefits\ at\ no\ cost|clog\ voucher\ benefit\ annually|clog\ voucher\ benefits\ annually|clog\ voucher\ benefit\ yearly|clog\ voucher\ benefits\ yearly|clog\ voucher\ benefit\ for\ staff\ members|clog\ voucher\ benefits\ for\ staff\ members|clog\ voucher\ benefit\ of\ \$75|clog\ voucher\ benefit\ of\ \$150|clog\ voucher\ benefit\ of\ \$1000|yearly\ clog\ voucher\ benefit|yearly\ clog\ voucher\ benefits|we\ offer\ a\ clog\ voucher\ benefit|we\ offer\ clog\ voucher\ benefit|clog\ voucher\ benefit\ applies|clog\ voucher\ benefits\ apply|clog\ voucher\ benefit\ eligibility|clog\ voucher\ benefits\ eligibility|clog\ voucher\ benefit\ for\ freelancers|clog\ voucher\ benefits\ for\ freelancers|clog\ voucher\ benefit\ for\ gig\ workers|clog\ voucher\ benefit\ for\ shift\ workers|clog\ voucher\ benefit\ for\ night\ staff|clog\ voucher\ benefit\ for\ weekend\ staff|clog\ voucher\ benefit\ for\ hourly\ staff|clog\ voucher\ benefit\ for\ managers|clog\ voucher\ benefit\ for\ directors|clog\ voucher\ benefit\ for\ drivers|clog\ voucher\ benefit\ for\ nurses|clog\ voucher\ benefit\ for\ trainees|clog\ voucher\ benefit\ for\ part\-time\ workers|clog\ voucher\ benefits\ for\ part\-time\ workers|clog\ voucher\ benefit\ for\ full\-time\ workers|clog\ voucher\ benefits\ for\ full\-time\ workers|clog\ voucher\ benefit\ for\ our\ contractors|clog\ voucher\ benefits\ for\ our\ contractors|clog\ voucher\ benefit\ of\ \$250|clog\ voucher\ benefit\ of\ \$300|clog\ voucher\ benefit\ worth\ \$100|clog\ voucher\ benefit\ worth\ \$500|clog\ voucher\ benefit\ up\ to\ \$100|clog\ voucher\ benefits\ up\ to\ \$100|clog\ voucher\ benefit\ \(monthly\)|clog\ voucher\ benefits\ \(monthly\)|clog\ voucher\ benefit\ \(remote\)|clog\ voucher\ benefit\ \(for\ employees\)|clog\ voucher\ benefit\ subsidy|clog\ voucher\ benefit\ discount|clog\ voucher\ benefit\ voucher|subsidized\ clog\ voucher\ benefit|subsidized\ clog\ voucher\ benefits|company\ clog\ voucher\ benefit|company\ clog\ voucher\ benefits|clog\ voucher\ benefit\ –\ program|clog\ voucher\ benefit\ –\ included|clog\ voucher\ benefit!!|clog\ voucher\ benefits!!|clog\ voucher\ benefit!\?|clog\ voucher\ benefit\ for\ students|clog\ voucher\ benefits\ for\ students|clog\ voucher\ benefit\ for\ learners|clog\ voucher\ benefits\ for\ learners|clog\ voucher\ benefit\ for\ pupils|clog\ voucher\ benefit\ for\ teachers|clog\ voucher\ benefit\ for\ parents|clog\ voucher\ benefit\ for\ graduates|clog\ voucher\ benefit\ for\ alumni|clog\ voucher\ benefit\ for\ a\ student|student\ clog\ voucher\ benefit|student\ clog\ voucher\ benefits|clog\ voucher\ benefit\ credit|clog\ voucher\ benefits\ credit|clog\ voucher\ benefit\ credits|clog\ voucher\ benefit\ worth\ \$250|clog\ voucher\ benefits\ worth\ \$250|clog\ voucher\ benefit\ worth\ \$50|clog\ voucher\ benefit\ worth\ \$200|clog\ voucher\ benefit\ worth\ \$75|clog\ voucher\ benefit\ worth\ \$150|clog\ voucher\ benefit\ of\ \$500|clog\ voucher\ benefits\ of\ \$500|clog\ voucher\ benefit\ up\ to\ \$250|clog\ voucher\ benefits\ up\ to\ \$250|clog\ voucher\ benefit\ allowance|clog\ voucher\ benefits\ allowance|clog\ voucher\ benefit\ cashback|clog\ voucher\ benefit\ rebate|clog\ voucher\ benefit\ refund|clog\ voucher\ benefit\-programs|clog\ voucher\ benefits\-programs|clog\ voucher\ benefit\-plans|clog\ voucher\ benefit\-packages|clog\ voucher\ benefit–program|clog\ voucher\ benefit–programs|clog\ voucher\ benefit–plan|clog\ voucher\ benefit–plans|clog\ voucher\ benefit–package|clog\ voucher\ benefit–packages|clog\ voucher\ benefits–program|clog\ voucher\ benefits–programs|clog\ voucher\ benefit—program|clog\ voucher\ benefit—programs|clog\ voucher\ benefit—plan|clog\ voucher\ benefit—package|clog\ voucher\ benefit\ \(staff\)|clog\ voucher\ benefits\ \(staff\)|clog\ voucher\ benefit\ \(employees\)|clog\ voucher\ benefit\ \(team\)|clog\ voucher\ benefit\ \(all\ staff\)|clog\ voucher\ benefit\ \(everyone\)|clog\ voucher\ benefit\ \(for\ staff\)|no\ clog\ voucher\ benefit|no\ clog\ voucher\ benefits|clog\ voucher\ benefit\ policy|clog\ voucher\ benefits\ policy|clog\ voucher\ benefit\ policies|clog\ voucher\ benefits–plan|clog\ voucher\ benefits–plans|clog\ voucher\ benefits–package|clog\ voucher\ benefits–packages|clog\ voucher\ benefits—program|clog\ voucher\ benefits—programs|clog\ voucher\ benefits—plan|clog\ voucher\ benefits—plans|clog\ voucher\ benefits—package|clog\ voucher\ benefits—packages|clog\ voucher\ benefit—plans|clog\ voucher\ benefit—packages|clog\ voucher\ benefit\-perk|clog\ voucher\ benefit\-perks|clog\ voucher\ benefits\-perk|clog\ voucher\ benefit\-scheme|clog\ voucher\ benefit\-schemes|clog\ voucher\ benefit\-option|clog\ voucher\ benefit\-options|clog\ voucher\ benefit\-policy|clog\ voucher\ benefit\-policies|clog\ voucher\ benefit\-entitlement|clog\ voucher\ benefit\-reimbursement|clog\ voucher\ benefit\-stipend|clog\ voucher\ benefit\-allowance|a\ clog\ voucher\ benefit\ plan|a\ clog\ voucher\ benefit\ plans|a\ clog\ voucher\ benefit\ package|a\ clog\ voucher\ benefit\ packages|a\ clog\ voucher\ benefits\ plan|a\ clog\ voucher\ benefits\ package|a\ clog\ voucher\ benefit\ perk|a\ clog\ voucher\ benefit\ scheme|a\ clog\ voucher\ benefit\ policy|the\ clog\ voucher\ benefit\ plan|the\ clog\ voucher\ benefit\ package|the\ clog\ voucher\ benefits\ plan|the\ clog\ voucher\ benefits\ package|the\ clog\ voucher\ benefit\ perk|the\ clog\ voucher\ benefit\ scheme|clog\ voucher\ benefit\ today|clog\ voucher\ benefits\ today|clog\ voucher\ benefit\ now|clog\ voucher\ benefits\ now|clog\ voucher\ benefit\ plan\ today|clog\ voucher\ benefit\ program\ today|clog\ voucher\ benefit\ of\ \$400|clog\ voucher\ benefits\ of\ \$400|clog\ voucher\ benefit\ worth\ \$400|clog\ voucher\ benefits\ worth\ \$400|clog\ voucher\ benefit\ up\ to\ \$400|clog\ voucher\ benefits\ up\ to\ \$400|clog\ voucher\ benefit\ of\ \$600|clog\ voucher\ benefits\ of\ \$600|clog\ voucher\ benefit\ worth\ \$600|clog\ voucher\ benefits\ worth\ \$600|clog\ voucher\ benefit\ up\ to\ \$600|clog\ voucher\ benefits\ up\ to\ \$600|clog\ voucher\ benefit\ of\ \$800|clog\ voucher\ benefits\ of\ \$800|clog\ voucher\ benefit\ worth\ \$800|clog\ voucher\ benefits\ worth\ \$800|clog\ voucher\ benefit\ up\ to\ \$800|clog\ voucher\ benefits\ up\ to\ \$800|clog\ voucher\ benefit\ for\ dads|clog\ voucher\ benefits\ for\ dads|clog\ voucher\ benefit\ for\ fathers|clog\ voucher\ benefits\ for\ fathers|clog\ voucher\ benefits\ for\ parents|clog\ voucher\ benefit\ for\ crew|clog\ voucher\ benefits\ for\ crew|clog\ voucher\ benefit\ for\ aides|clog\ voucher\ benefits\ for\ aides|clog\ voucher\ benefit\ for\ temps|clog\ voucher\ benefits\ for\ temps|clog\ voucher\ benefit\ for\ helpers|clog\ voucher\ benefits\ for\ helpers|clog\ voucher\ benefit\ for\ apprentices|clog\ voucher\ benefits\ for\ apprentices|clog\ voucher\ benefit\ for\ applicants|clog\ voucher\ benefits\ for\ applicants|clog\ voucher\ benefit\ for\ candidates|clog\ voucher\ benefits\ for\ candidates|clog\ voucher\ benefit\ for\ executives|clog\ voucher\ benefits\ for\ executives|clog\ voucher\ benefit\ bonus|clog\ voucher\ benefits\ bonus|clog\ voucher\ benefit\ grant|clog\ voucher\ benefits\ grant|clog\ voucher\ benefit\ points|clog\ voucher\ benefits\ points|clog\ voucher\ benefit\ reward|clog\ voucher\ benefits\ reward|clog\ voucher\ benefit\ coverage|clog\ voucher\ benefits\ coverage|clog\ voucher\ benefit\ fund|clog\ voucher\ benefits\ fund|clog\ voucher\ benefit\ support|clog\ voucher\ benefits\ support|additional\ clog\ voucher\ benefit|additional\ clog\ voucher\ benefits|extra\ clog\ voucher\ benefit|extra\ clog\ voucher\ benefits|clog\ voucher\ benefit\ \$400|clog\ voucher\ benefits\ \$400|clog\ voucher\ benefit\ \$600|clog\ voucher\ benefits\ \$600|clog\ voucher\ benefit\ \$800|clog\ voucher\ benefits\ \$800|clog\ voucher\ benefit\ \$900|clog\ voucher\ benefits\ \$900|clog\ voucher\ benefit\ of\ \$900|clog\ voucher\ benefits\ of\ \$900|clog\ voucher\ benefit\ worth\ \$900|clog\ voucher\ benefits\ worth\ \$900|clog\ voucher\ benefit\ up\ to\ \$900|clog\ voucher\ benefits\ up\ to\ \$900|clog\ voucher\ benefit\ for\ moms|clog\ voucher\ benefits\ for\ moms|clog\ voucher\ benefit\ for\ mothers|clog\ voucher\ benefits\ for\ mothers|clog\ voucher\ benefit\ for\ kids|clog\ voucher\ benefits\ for\ kids|clog\ voucher\ benefit\ for\ children|clog\ voucher\ benefits\ for\ children|clog\ voucher\ benefit\ for\ seniors|clog\ voucher\ benefits\ for\ seniors|clog\ voucher\ benefit\ for\ retirees|clog\ voucher\ benefits\ for\ retirees|clog\ voucher\ benefit\ for\ veterans|clog\ voucher\ benefits\ for\ veterans|clog\ voucher\ benefit\ for\ spouses|clog\ voucher\ benefits\ for\ spouses|clog\ voucher\ benefit\ for\ partners|clog\ voucher\ benefits\ for\ partners|clog\ voucher\ benefit\ for\ families|clog\ voucher\ benefits\ for\ families|clog\ voucher\ benefit\ for\ dependents|clog\ voucher\ benefits\ for\ dependents|clog\ voucher\ benefit\ card|clog\ voucher\ benefits\ card|clog\ voucher\ benefit\ pass|clog\ voucher\ benefits\ pass|clog\ voucher\ benefit\ access|clog\ voucher\ benefits\ access|clog\ voucher\ benefit\ entry|clog\ voucher\ benefits\ entry|clog\ voucher\ benefit\ \$1000|clog\ voucher\ benefits\ \$1000|clog\ voucher\ benefit\ worth\ \$1000|clog\ voucher\ benefits\ worth\ \$1000|clog\ voucher\ benefit\ up\ to\ \$1000|clog\ voucher\ benefits\ up\ to\ \$1000|clog\ voucher\ benefit\ \$125|clog\ voucher\ benefits\ \$125|clog\ voucher\ benefit\ \$175|clog\ voucher\ benefits\ \$175|clog\ voucher\ benefit\ for\ grandparents|clog\ voucher\ benefits\ for\ grandparents|clog\ voucher\ benefit\ for\ toddlers|clog\ voucher\ benefits\ for\ toddlers|clog\ voucher\ benefit\ for\ infants|clog\ voucher\ benefits\ for\ infants|clog\ voucher\ benefit\ for\ babies|clog\ voucher\ benefits\ for\ babies|clog\ voucher\ benefit\ for\ teens|clog\ voucher\ benefits\ for\ teens|clog\ voucher\ benefit\ for\ teenagers|clog\ voucher\ benefits\ for\ teenagers|clog\ voucher\ benefit\ for\ adults|clog\ voucher\ benefits\ for\ adults|clog\ voucher\ benefit\ for\ women|clog\ voucher\ benefits\ for\ women|clog\ voucher\ benefit\ for\ men|clog\ voucher\ benefits\ for\ men|clog\ voucher\ benefit\ for\ girls|clog\ voucher\ benefits\ for\ girls|clog\ voucher\ benefit\ for\ boys|clog\ voucher\ benefits\ for\ boys|clog\ voucher\ benefit\ ticket|clog\ voucher\ benefits\ ticket|clog\ voucher\ benefits\ voucher|clog\ voucher\ benefit\ membership|clog\ voucher\ benefits\ membership|clog\ voucher\ benefit\ subscription|clog\ voucher\ benefits\ subscription|clog\ voucher\ benefit\ \$1500|clog\ voucher\ benefits\ \$1500|clog\ voucher\ benefit\ worth\ \$1500|clog\ voucher\ benefits\ worth\ \$1500|clog\ voucher\ benefit\ up\ to\ \$1500|clog\ voucher\ benefits\ up\ to\ \$1500|clog\ voucher\ benefit\ \$225|clog\ voucher\ benefits\ \$225|clog\ voucher\ benefit\ \$275|clog\ voucher\ benefits\ \$275|clog\ voucher\ benefit\ is\ included|clog\ voucher\ benefits\ are\ included|clog\ voucher\ benefit\ is\ provided|clog\ voucher\ benefits\ are\ provided|clog\ voucher\ benefit\ \-\ included|clog\ voucher\ benefits\ \-\ included|clog\ voucher\ benefit\ \-\ provided|clog\ voucher\ benefits\ \-\ provided|a\ monthly\ clog\ voucher\ benefit|a\ monthly\ clog\ voucher\ benefits|the\ monthly\ clog\ voucher\ benefit|clog\ voucher\ benefit\ per\ month|clog\ voucher\ benefits\ per\ month|clog\ voucher\ benefit\ per\ year|clog\ voucher\ benefits\ per\ year|clog\ voucher\ benefit\ \(worth\ \$100\)|clog\ voucher\ benefits\ \(worth\ \$100\)|clog\ voucher\ benefit\ \&\ more|clog\ voucher\ benefits\ \&\ more|clog\ voucher\ benefit\ from\ day\ one|clog\ voucher\ benefits\ from\ day\ one|clog\ voucher\ benefit\ for\ every\ employee|clog\ voucher\ benefits\ for\ every\ employee|clog\ voucher\ benefit\ for\ each\ employee|clog\ voucher\ benefits\ for\ each\ employee|clog\ voucher\ benefit\ for\ every\ worker|clog\ voucher\ benefits\ for\ every\ worker|clog\ voucher\ benefit\ for\ each\ worker|clog\ voucher\ benefits\ for\ each\ worker|clog\ voucher\ benefit\ for\ employee|clog\ voucher\ benefits\ for\ employee|clog\ voucher\ benefit\ for\ worker|clog\ voucher\ benefits\ for\ worker|clog\ voucher\ benefit\ for\ all\ the\ staff|clog\ voucher\ benefits\ for\ all\ the\ staff|clog\ voucher\ benefit\ for\ all\ the\ employees|clog\ voucher\ benefits\ for\ all\ the\ employees|clog\ voucher\ benefit\ perks|clog\ voucher\ benefits\ perks|clog\ voucher\ benefit\ weekly|clog\ voucher\ benefits\ weekly|clog\ voucher\ benefit\ \$700|clog\ voucher\ benefits\ \$700|clog\ voucher\ benefit\ \$500|clog\ voucher\ benefits\ \$500|clog\ voucher\ benefit\ worth\ \$950|clog\ voucher\ benefits\ worth\ \$950|clog\ voucher\ benefit\ worth\ \$700|clog\ voucher\ benefits\ worth\ \$700|clog\ voucher\ benefit\ up\ to\ \$700|clog\ voucher\ benefits\ up\ to\ \$700|clog\ voucher\ benefit\ for\ sons|clog\ voucher\ benefits\ for\ sons|clog\ voucher\ benefit\ for\ daughters|clog\ voucher\ benefits\ for\ daughters|clog\ voucher\ benefit\ for\ siblings|clog\ voucher\ benefits\ for\ siblings|clog\ voucher\ benefit\ for\ brothers|clog\ voucher\ benefits\ for\ brothers|clog\ voucher\ benefit\ for\ sisters|clog\ voucher\ benefits\ for\ sisters|clog\ voucher\ benefit\ for\ husbands|clog\ voucher\ benefits\ for\ husbands|clog\ voucher\ benefit\ for\ wives|clog\ voucher\ benefits\ for\ wives|clog\ voucher\ benefit\ for\ grandchildren|clog\ voucher\ benefits\ for\ grandchildren|clog\ voucher\ benefit\ for\ nieces|clog\ voucher\ benefits\ for\ nieces|clog\ voucher\ benefit\ for\ nephews|clog\ voucher\ benefits\ for\ nephews|clog\ voucher\ benefit\ for\ uncles|clog\ voucher\ benefits\ for\ uncles|clog\ voucher\ benefit\ for\ aunts|clog\ voucher\ benefits\ for\ aunts|clog\ voucher\ benefit\ for\ cousins|clog\ voucher\ benefits\ for\ cousins|clog\ voucher\ benefit\ wallet|clog\ voucher\ benefits\ wallet|clog\ voucher\ benefit\ gift|clog\ voucher\ benefits\ gift|clog\ voucher\ benefit\ coupon|clog\ voucher\ benefits\ coupon|clog\ voucher\ benefit\ deal|clog\ voucher\ benefits\ deal|clog\ voucher\ benefit\ credit\ card|clog\ voucher\ benefits\ credit\ card|clog\ voucher\ benefit\ gift\ card|clog\ voucher\ benefits\ gift\ card|clog\ voucher\ benefit\ \$2000|clog\ voucher\ benefits\ \$2000|clog\ voucher\ benefit\ worth\ \$2000|clog\ voucher\ benefits\ worth\ \$2000|clog\ voucher\ benefit\ up\ to\ \$2000|clog\ voucher\ benefits\ up\ to\ \$2000|clog\ voucher\ benefit\ \$325|clog\ voucher\ benefits\ \$325|clog\ voucher\ benefit\ \$375|clog\ voucher\ benefits\ \$375|clog\ voucher\ benefit…|clog\ voucher\ benefits…|clog\ voucher\ benefit\ …|clog\ voucher\ benefits\ …|clog\ voucher\ benefit\-|clog\ voucher\ benefits\-|clog\ voucher\ benefit\ \-|clog\ voucher\ benefits\ \-|clog\ voucher\ benefit–|clog\ voucher\ benefits–|clog\ voucher\ benefit—|clog\ voucher\ benefits—|clog\ voucher\ benefit\ wallet\ for\ employees|clog\ voucher\ benefits\ wallet\ for\ employees|clog\ voucher\ benefit\ wallet\ for\ staff|clog\ voucher\ benefits\ wallet\ for\ staff|clog\ voucher\ benefit\ for\ in\-laws|clog\ voucher\ benefits\ for\ in\-laws|clog\ voucher\ benefit\ for\ stepchildren|clog\ voucher\ benefits\ for\ stepchildren|clog\ voucher\ benefit\ for\ stepkids|clog\ voucher\ benefits\ for\ stepkids|clog\ voucher\ benefit\ for\ foster\ children|clog\ voucher\ benefits\ for\ foster\ children|clog\ voucher\ benefit\ for\ adopted\ children|clog\ voucher\ benefits\ for\ adopted\ children|clog\ voucher\ benefit\ for\ godchildren|clog\ voucher\ benefits\ for\ godchildren|clog\ voucher\ benefit\ for\ grandsons|clog\ voucher\ benefits\ for\ grandsons|clog\ voucher\ benefit\ for\ granddaughters|clog\ voucher\ benefits\ for\ granddaughters|clog\ voucher\ benefit\ for\ great\-grandchildren|clog\ voucher\ benefits\ for\ great\-grandchildren|clog\ voucher\ benefit\ for\ parents\-in\-law|clog\ voucher\ benefits\ for\ parents\-in\-law|clog\ voucher\ benefit\ for\ mothers\-in\-law|clog\ voucher\ benefits\ for\ mothers\-in\-law|clog\ voucher\ benefit\ for\ fathers\-in\-law|clog\ voucher\ benefits\ for\ fathers\-in\-law|clog\ voucher\ benefit\ for\ sisters\-in\-law|clog\ voucher\ benefits\ for\ sisters\-in\-law|clog\ voucher\ benefit\ for\ brothers\-in\-law|clog\ voucher\ benefits\ for\ brothers\-in\-law|clog\ voucher\ benefit\ check|clog\ voucher\ benefits\ check|clog\ voucher\ benefit\ payout|clog\ voucher\ benefits\ payout|clog\ voucher\ benefit\ app|clog\ voucher\ benefits\ app|clog\ voucher\ benefit\ portal|clog\ voucher\ benefits\ portal|clog\ voucher\ benefit\ account|clog\ voucher\ benefits\ account|clog\ voucher\ benefit\ balance|clog\ voucher\ benefits\ balance|clog\ voucher\ benefit\ \$2500|clog\ voucher\ benefits\ \$2500|clog\ voucher\ benefit\ worth\ \$2500|clog\ voucher\ benefits\ worth\ \$2500|clog\ voucher\ benefit\ up\ to\ \$2500|clog\ voucher\ benefits\ up\ to\ \$2500|clog\ voucher\ benefit\ \$100|clog\ voucher\ benefits\ \$100|clog\ voucher\ benefit\ \$425|clog\ voucher\ benefits\ \$425|clog\ voucher\ benefit\ \$475|clog\ voucher\ benefits\ \$475|clog\ voucher\ benefit\ each\ month|clog\ voucher\ benefits\ each\ month|clog\ voucher\ benefit\ every\ month|clog\ voucher\ benefits\ every\ month|clog\ voucher\ benefit\ each\ year|clog\ voucher\ benefits\ each\ year|clog\ voucher\ benefit\ every\ year|clog\ voucher\ benefits\ every\ year|clog\ voucher\ benefit\ each\ week|clog\ voucher\ benefits\ each\ week|clog\ voucher\ benefit\ every\ week|clog\ voucher\ benefits\ every\ week|clog\ voucher\ benefit\ each\ day|clog\ voucher\ benefits\ each\ day|clog\ voucher\ benefit\ every\ day|clog\ voucher\ benefits\ every\ day|clog\ voucher\ benefit\ per\ week|clog\ voucher\ benefits\ per\ week|clog\ voucher\ benefit\ per\ day|clog\ voucher\ benefits\ per\ day|clog\ voucher\ benefit;|clog\ voucher\ benefits;|clog\ voucher\ benefit,|clog\ voucher\ benefits,|clog\ voucher\ benefit\ check\ for\ employees|clog\ voucher\ benefits\ check\ for\ employees|clog\ voucher\ benefit\ account\ for\ staff|clog\ voucher\ benefits\ account\ for\ staff|free\ clog\ voucher\ benefits\ for\ all\ staff|free\ clog\ voucher\ benefit\ for\ all\ employees|free\ clog\ voucher\ benefits\ for\ all\ employees|free\ clog\ voucher\ benefits\ for\ team|free\ clog\ voucher\ benefit\ for\ volunteers|free\ clog\ voucher\ benefits\ for\ volunteers|free\ clog\ voucher\ benefit\ for\ workers|free\ clog\ voucher\ benefits\ for\ workers|free\ clog\ voucher\ benefit\ for\ everyone|free\ clog\ voucher\ benefits\ for\ everyone|free\ clog\ voucher\ benefit\ for\ team\ members|free\ clog\ voucher\ benefits\ for\ team\ members|free\ clog\ voucher\ benefit\ for\ colleagues|free\ clog\ voucher\ benefits\ for\ colleagues|includes\ clog\ voucher\ benefit\ for\ staff|includes\ clog\ voucher\ benefits\ for\ staff|includes\ clog\ voucher\ benefit\ for\ employees|includes\ clog\ voucher\ benefits\ for\ employees|includes\ clog\ voucher\ benefit\ for\ all\ staff|includes\ clog\ voucher\ benefits\ for\ all\ staff|includes\ clog\ voucher\ benefit\ for\ all\ employees|includes\ clog\ voucher\ benefits\ for\ all\ employees|includes\ clog\ voucher\ benefit\ for\ team|includes\ clog\ voucher\ benefits\ for\ team|includes\ clog\ voucher\ benefit\ for\ volunteers|includes\ clog\ voucher\ benefits\ for\ volunteers|includes\ clog\ voucher\ benefit\ for\ workers|includes\ clog\ voucher\ benefits\ for\ workers|includes\ clog\ voucher\ benefit\ for\ everyone|includes\ clog\ voucher\ benefits\ for\ everyone|includes\ clog\ voucher\ benefit\ for\ team\ members|includes\ clog\ voucher\ benefits\ for\ team\ members|includes\ clog\ voucher\ benefit\ for\ colleagues|includes\ clog\ voucher\ benefits\ for\ colleagues|with\ clog\ voucher\ benefit\ for\ staff|with\ clog\ voucher\ benefits\ for\ staff|with\ clog\ voucher\ benefit\ for\ employees|with\ clog\ voucher\ benefits\ for\ employees|with\ clog\ voucher\ benefit\ for\ all\ staff|with\ clog\ voucher\ benefits\ for\ all\ staff|with\ clog\ voucher\ benefit\ for\ all\ employees|with\ clog\ voucher\ benefits\ for\ all\ employees|with\ clog\ voucher\ benefit\ for\ team|with\ clog\ voucher\ benefits\ for\ team|with\ clog\ voucher\ benefit\ for\ volunteers|with\ clog\ voucher\ benefits\ for\ volunteers|with\ clog\ voucher\ benefit\ for\ workers|with\ clog\ voucher\ benefits\ for\ workers|with\ clog\ voucher\ benefit\ for\ everyone|with\ clog\ voucher\ benefits\ for\ everyone|with\ clog\ voucher\ benefit\ for\ team\ members|with\ clog\ voucher\ benefits\ for\ team\ members|with\ clog\ voucher\ benefit\ for\ colleagues|with\ clog\ voucher\ benefits\ for\ colleagues|our\ clog\ voucher\ benefits\ for\ employees|our\ clog\ voucher\ benefit\ for\ all\ staff|our\ clog\ voucher\ benefits\ for\ all\ staff|our\ clog\ voucher\ benefit\ for\ all\ employees|our\ clog\ voucher\ benefits\ for\ all\ employees|our\ clog\ voucher\ benefits\ for\ team|our\ clog\ voucher\ benefit\ for\ volunteers|our\ clog\ voucher\ benefits\ for\ volunteers|our\ clog\ voucher\ benefit\ for\ workers|our\ clog\ voucher\ benefits\ for\ workers|our\ clog\ voucher\ benefit\ for\ everyone|our\ clog\ voucher\ benefits\ for\ everyone|our\ clog\ voucher\ benefit\ for\ team\ members|our\ clog\ voucher\ benefits\ for\ team\ members|our\ clog\ voucher\ benefit\ for\ colleagues|our\ clog\ voucher\ benefits\ for\ colleagues|your\ clog\ voucher\ benefits\ for\ staff|your\ clog\ voucher\ benefit\ for\ employees|your\ clog\ voucher\ benefits\ for\ employees|your\ clog\ voucher\ benefit\ for\ all\ staff|your\ clog\ voucher\ benefits\ for\ all\ staff|your\ clog\ voucher\ benefit\ for\ all\ employees|your\ clog\ voucher\ benefits\ for\ all\ employees|your\ clog\ voucher\ benefit\ for\ team|your\ clog\ voucher\ benefits\ for\ team|your\ clog\ voucher\ benefit\ for\ volunteers|your\ clog\ voucher\ benefits\ for\ volunteers|your\ clog\ voucher\ benefit\ for\ workers|your\ clog\ voucher\ benefits\ for\ workers|your\ clog\ voucher\ benefit\ for\ everyone|your\ clog\ voucher\ benefits\ for\ everyone|your\ clog\ voucher\ benefit\ for\ team\ members|your\ clog\ voucher\ benefits\ for\ team\ members|your\ clog\ voucher\ benefit\ for\ colleagues|your\ clog\ voucher\ benefits\ for\ colleagues|clog\ voucher\ benefit\ for\ widows|clog\ voucher\ benefits\ for\ widows|clog\ voucher\ benefit\ for\ widowers|clog\ voucher\ benefits\ for\ widowers|clog\ voucher\ benefit\ for\ orphans|clog\ voucher\ benefits\ for\ orphans|clog\ voucher\ benefit\ for\ foster\ parents|clog\ voucher\ benefits\ for\ foster\ parents|clog\ voucher\ benefit\ for\ single\ parents|clog\ voucher\ benefits\ for\ single\ parents|clog\ voucher\ benefit\ for\ new\ parents|clog\ voucher\ benefits\ for\ new\ parents|clog\ voucher\ benefit\ for\ expecting\ mothers|clog\ voucher\ benefits\ for\ expecting\ mothers|clog\ voucher\ benefit\ for\ pregnant\ women|clog\ voucher\ benefits\ for\ pregnant\ women|clog\ voucher\ benefit\ helpline|clog\ voucher\ benefits\ helpline|clog\ voucher\ benefit\ hotline|clog\ voucher\ benefits\ hotline|clog\ voucher\ benefit\ center|clog\ voucher\ benefits\ center|clog\ voucher\ benefit\ centre|clog\ voucher\ benefits\ centre|clog\ voucher\ benefit\ office|clog\ voucher\ benefits\ office|clog\ voucher\ benefit\ desk|clog\ voucher\ benefits\ desk|clog\ voucher\ benefit\ line|clog\ voucher\ benefits\ line|clog\ voucher\ benefit\ \$3000|clog\ voucher\ benefits\ \$3000|clog\ voucher\ benefit\ worth\ \$3000|clog\ voucher\ benefits\ worth\ \$3000|clog\ voucher\ benefit\ up\ to\ \$3000|clog\ voucher\ benefits\ up\ to\ \$3000|clog\ voucher\ benefit\ \$525|clog\ voucher\ benefits\ \$525|clog\ voucher\ benefit\ \$575|clog\ voucher\ benefits\ \$575|clog\ voucher\ benefit\ twice\ a\ month|clog\ voucher\ benefits\ twice\ a\ month|clog\ voucher\ benefit\ twice\ a\ year|clog\ voucher\ benefits\ twice\ a\ year|clog\ voucher\ benefit\ once\ a\ month|clog\ voucher\ benefits\ once\ a\ month|clog\ voucher\ benefit\ once\ a\ year|clog\ voucher\ benefits\ once\ a\ year|clog\ voucher\ benefit\.\.|clog\ voucher\ benefits\.\.|free\ clog\-voucher\ benefit|free\ clog\-voucher\ benefits|includes\ clog\-voucher\ benefit|includes\ clog\-voucher\ benefits|with\ clog\-voucher\ benefit|with\ clog\-voucher\ benefits|our\ clog\-voucher\ benefit|our\ clog\-voucher\ benefits|your\ clog\-voucher\ benefit|your\ clog\-voucher\ benefits|a\ clog\-voucher\ benefits|the\ clog\-voucher\ benefit|monthly\ clog\-voucher\ benefit|monthly\ clog\-voucher\ benefits|annual\ clog\-voucher\ benefit|annual\ clog\-voucher\ benefits|generous\ clog\-voucher\ benefit|generous\ clog\-voucher\ benefits|paid\ clog\-voucher\ benefit|paid\ clog\-voucher\ benefits|clog\-voucher\ benefits\ for\ employees|clog\-voucher\ benefits\ for\ all\ staff|clog\-voucher\ benefits\ for\ all\ employees|clog\-voucher\ benefits\ for\ team|clog\-voucher\ benefit\ for\ volunteers|clog\-voucher\ benefits\ for\ volunteers|clog\-voucher\ benefit\ for\ workers|clog\-voucher\ benefits\ for\ workers|clog\-voucher\ benefit\ for\ everyone|clog\-voucher\ benefits\ for\ everyone|clog\-voucher\ benefit\ for\ team\ members|clog\-voucher\ benefits\ for\ team\ members|clog\-voucher\ benefit\ for\ colleagues|clog\-voucher\ benefits\ for\ colleagues|clog\-voucher\ benefit\ for\ contractors|clog\-voucher\ benefits\ for\ contractors|clog\-voucher\ benefit\ for\ interns|clog\-voucher\ benefits\ for\ interns|clog\-voucher\ benefit\ package|clog\-voucher\ benefits\ package|clog\-voucher\ benefit\ scheme|clog\-voucher\ benefits\ scheme|clog\-voucher\ benefit\ policy|clog\-voucher\ benefits\ policy|clog\-voucher\ benefit\ perk|clog\-voucher\ benefits\ perk|clog\-voucher\ benefit\ options|clog\-voucher\ benefits\ options|clog\ voucher\ benefit\ \$3500|clog\ voucher\ benefits\ \$3500|clog\ voucher\ benefit\ worth\ \$3500|clog\ voucher\ benefits\ worth\ \$3500|clog\ voucher\ benefit\ up\ to\ \$3500|clog\ voucher\ benefits\ up\ to\ \$3500|clog\ voucher\ benefit\ \$625|clog\ voucher\ benefits\ \$625|clog\ voucher\ benefit\ \$675|clog\ voucher\ benefits\ \$675|clog\ voucher\ benefit\ for\ stepparents|clog\ voucher\ benefits\ for\ stepparents|clog\ voucher\ benefit\ for\ stepmothers|clog\ voucher\ benefits\ for\ stepmothers|clog\ voucher\ benefit\ for\ stepfathers|clog\ voucher\ benefits\ for\ stepfathers|clog\ voucher\ benefit\ for\ godparents|clog\ voucher\ benefits\ for\ godparents|clog\ voucher\ benefit\ for\ godmothers|clog\ voucher\ benefits\ for\ godmothers|clog\ voucher\ benefit\ for\ godfathers|clog\ voucher\ benefits\ for\ godfathers|clog\ voucher\ benefit\ for\ boyfriends|clog\ voucher\ benefits\ for\ boyfriends|clog\ voucher\ benefit\ for\ girlfriends|clog\ voucher\ benefits\ for\ girlfriends|clog\ voucher\ benefit\ marketplace|clog\ voucher\ benefits\ marketplace|clog\ voucher\ benefit\ store|clog\ voucher\ benefits\ store|clog\ voucher\ benefit\ shop|clog\ voucher\ benefits\ shop|clog\ voucher\ benefit\ catalog|clog\ voucher\ benefits\ catalog|clog\ voucher\ benefit\ catalogue|clog\ voucher\ benefits\ catalogue|clog\ voucher\ benefit\ directory|clog\ voucher\ benefits\ directory|clog\ voucher\ benefit\ guide|clog\ voucher\ benefits\ guide|clog\ voucher\ benefit\ handbook|clog\ voucher\ benefits\ handbook|clog\ voucher\ benefit\ every\ other\ month|clog\ voucher\ benefits\ every\ other\ month|clog\ voucher\ benefit\ every\ other\ year|clog\ voucher\ benefits\ every\ other\ year|clog\ voucher\ benefit\ every\ other\ week|clog\ voucher\ benefits\ every\ other\ week|clog\ voucher\ benefit\ twice\ weekly|clog\ voucher\ benefits\ twice\ weekly|clog\ voucher\ benefit\ twice\ monthly|clog\ voucher\ benefits\ twice\ monthly|clog\ voucher\ benefit\ twice\ yearly|clog\ voucher\ benefits\ twice\ yearly|clog\ voucher\ benefit\ once\ weekly|clog\ voucher\ benefits\ once\ weekly|clog\ voucher\ benefits\.\.\.|"clog\ voucher\ benefit"|"clog\ voucher\ benefits"|'clog\ voucher\ benefit'|'clog\ voucher\ benefits'|“clog\ voucher\ benefit”|“clog\ voucher\ benefits”|‘clog\ voucher\ benefit’|‘clog\ voucher\ benefits’|\[clog\ voucher\ benefit\]|\[clog\ voucher\ benefits\]|\{clog\ voucher\ benefit\}|\{clog\ voucher\ benefits\}|«clog\ voucher\ benefit»|«clog\ voucher\ benefits»|\(clog\ voucher\ benefit|\(clog\ voucher\ benefits|\[clog\ voucher\ benefit|\[clog\ voucher\ benefits|clog​\ voucher\ benefit|clog​\ voucher\ benefits|clog\ voucher\ bene​fit|clog\ voucher\ bene​fits|clog‌\ voucher\ benefit|clog‌\ voucher\ benefits|clog\ voucher\ bene‌fit|clog\ voucher\ bene‌fits|clog‍\ voucher\ benefit|clog‍\ voucher\ benefits|clog\ voucher\ bene‍fit|clog\ voucher\ bene‍fits|clog­\ voucher\ benefit|clog­\ voucher\ benefits|clog\ voucher\ bene­fit|clog\ voucher\ bene­fits|clog⁠\ voucher\ benefit|clog⁠\ voucher\ benefits|clog\ voucher\ bene⁠fit|clog\ voucher\ bene⁠fits|clog﻿\ voucher\ benefit|clog﻿\ voucher\ benefits|clog\ voucher\ bene﻿fit|clog\ voucher\ bene﻿fits|clog\ voucher\ benefit\ \&\ perks|clog\ voucher\ benefits\ \&\ perks|clog\ voucher\ benefit\ \+\ perks|clog\ voucher\ benefits\ \+\ perks|clog\ voucher\ benefit\ \&\ benefits|clog\ voucher\ benefits\ \&\ benefits|clog\ voucher\ benefit\ \+\ benefits|clog\ voucher\ benefits\ \+\ benefits|clog\ voucher\ benefit\ \&\ extras|clog\ voucher\ benefits\ \&\ extras|clog\ voucher\ benefit\ \+\ extras|clog\ voucher\ benefits\ \+\ extras|plus\ clog\ voucher\ benefit|plus\ clog\ voucher\ benefits|plus\ clog\ voucher\ benefit\ program|plus\ clog\ voucher\ benefits\ program|also\ clog\ voucher\ benefit|also\ clog\ voucher\ benefits|also\ clog\ voucher\ benefit\ program|also\ clog\ voucher\ benefits\ program|our\ clog\ voucher\ benefit\ scheme|our\ clog\ voucher\ benefits\ scheme|our\ clog\ voucher\ benefit\ perk|our\ clog\ voucher\ benefits\ perk|your\ clog\ voucher\ benefits\ program|your\ clog\ voucher\ benefits\ plan|your\ clog\ voucher\ benefit\ package|your\ clog\ voucher\ benefits\ package|your\ clog\ voucher\ benefit\ scheme|your\ clog\ voucher\ benefits\ scheme|your\ clog\ voucher\ benefit\ perk|your\ clog\ voucher\ benefits\ perk|the\ clog\ voucher\ benefits\ program|the\ clog\ voucher\ benefits\ scheme|the\ clog\ voucher\ benefits\ perk|a\ clog\ voucher\ benefits\ scheme|a\ clog\ voucher\ benefits\ perk|free\ clog\ voucher\ benefit\ package|free\ clog\ voucher\ benefits\ package|free\ clog\ voucher\ benefit\ scheme|free\ clog\ voucher\ benefits\ scheme|free\ clog\ voucher\ benefit\ perk|free\ clog\ voucher\ benefits\ perk|staff\ clog\ voucher\ benefits\ program|staff\ clog\ voucher\ benefit\ plan|staff\ clog\ voucher\ benefits\ plan|staff\ clog\ voucher\ benefit\ package|staff\ clog\ voucher\ benefits\ package|staff\ clog\ voucher\ benefit\ scheme|staff\ clog\ voucher\ benefits\ scheme|staff\ clog\ voucher\ benefit\ perk|staff\ clog\ voucher\ benefits\ perk|employee\ clog\ voucher\ benefits\ plan|employee\ clog\ voucher\ benefit\ package|employee\ clog\ voucher\ benefits\ package|employee\ clog\ voucher\ benefit\ scheme|employee\ clog\ voucher\ benefits\ scheme|employee\ clog\ voucher\ benefit\ perk|employee\ clog\ voucher\ benefits\ perk|monthly\ clog\ voucher\ benefit\ scheme|monthly\ clog\ voucher\ benefits\ scheme|monthly\ clog\ voucher\ benefit\ perk|monthly\ clog\ voucher\ benefits\ perk|annual\ clog\ voucher\ benefits\ program|annual\ clog\ voucher\ benefits\ plan|annual\ clog\ voucher\ benefits\ package|annual\ clog\ voucher\ benefit\ scheme|annual\ clog\ voucher\ benefits\ scheme|annual\ clog\ voucher\ benefit\ perk|annual\ clog\ voucher\ benefits\ perk|generous\ clog\ voucher\ benefits\ plan|generous\ clog\ voucher\ benefits\ package|generous\ clog\ voucher\ benefit\ scheme|generous\ clog\ voucher\ benefits\ scheme|generous\ clog\ voucher\ benefit\ perk|generous\ clog\ voucher\ benefits\ perk|paid\ clog\ voucher\ benefit\ program|paid\ clog\ voucher\ benefits\ program|paid\ clog\ voucher\ benefit\ plan|paid\ clog\ voucher\ benefits\ plan|paid\ clog\ voucher\ benefit\ package|paid\ clog\ voucher\ benefits\ package|paid\ clog\ voucher\ benefit\ scheme|paid\ clog\ voucher\ benefits\ scheme|paid\ clog\ voucher\ benefit\ perk|paid\ clog\ voucher\ benefits\ perk|includes\ clog\ voucher\ benefits\ program|includes\ clog\ voucher\ benefit\ plan|includes\ clog\ voucher\ benefits\ plan|includes\ clog\ voucher\ benefit\ package|includes\ clog\ voucher\ benefits\ package|includes\ clog\ voucher\ benefit\ scheme|includes\ clog\ voucher\ benefits\ scheme|includes\ clog\ voucher\ benefit\ perk|includes\ clog\ voucher\ benefits\ perk|with\ clog\ voucher\ benefit\ program|with\ clog\ voucher\ benefits\ program|with\ clog\ voucher\ benefit\ plan|with\ clog\ voucher\ benefits\ plan|with\ clog\ voucher\ benefit\ package|with\ clog\ voucher\ benefits\ package|with\ clog\ voucher\ benefit\ scheme|with\ clog\ voucher\ benefits\ scheme|with\ clog\ voucher\ benefit\ perk|with\ clog\ voucher\ benefits\ perk|clog\ voucher\ benefit\ for\ fiances|clog\ voucher\ benefits\ for\ fiances|clog\ voucher\ benefit\ for\ fiancees|clog\ voucher\ benefits\ for\ fiancees|clog\ voucher\ benefit\ for\ roommates|clog\ voucher\ benefits\ for\ roommates|clog\ voucher\ benefit\ for\ housemates|clog\ voucher\ benefits\ for\ housemates|clog\ voucher\ benefit\ for\ neighbors|clog\ voucher\ benefits\ for\ neighbors|clog\ voucher\ benefit\ for\ neighbours|clog\ voucher\ benefits\ for\ neighbours|clog\ voucher\ benefit\ for\ guests|clog\ voucher\ benefits\ for\ guests|clog\ voucher\ benefit\ for\ visitors|clog\ voucher\ benefits\ for\ visitors|clog\ voucher\ benefit\ lounge|clog\ voucher\ benefits\ lounge|clog\ voucher\ benefit\ room|clog\ voucher\ benefits\ room|clog\ voucher\ benefit\ space|clog\ voucher\ benefits\ space|clog\ voucher\ benefit\ area|clog\ voucher\ benefits\ area|clog\ voucher\ benefit\ zone|clog\ voucher\ benefits\ zone|clog\ voucher\ benefit\ corner|clog\ voucher\ benefits\ corner|clog\ voucher\ benefit\ hub|clog\ voucher\ benefits\ hub|clog\ voucher\ benefit\ club|clog\ voucher\ benefits\ club|clog\ voucher\ benefit\ \$4000|clog\ voucher\ benefits\ \$4000|clog\ voucher\ benefit\ worth\ \$4000|clog\ voucher\ benefits\ worth\ \$4000|clog\ voucher\ benefit\ up\ to\ \$4000|clog\ voucher\ benefits\ up\ to\ \$4000|clog\ voucher\ benefit\ \$725|clog\ voucher\ benefits\ \$725|clog\ voucher\ benefit\ \$775|clog\ voucher\ benefits\ \$775|clog\ voucher\ benefit\ every\ fortnight|clog\ voucher\ benefits\ every\ fortnight|clog\ voucher\ benefit\ fortnightly|clog\ voucher\ benefits\ fortnightly|clog\ voucher\ benefit\ biweekly|clog\ voucher\ benefits\ biweekly|clog\ voucher\ benefit\ every\ two\ weeks|clog\ voucher\ benefits\ every\ two\ weeks|clog\ voucher\ benefit\ every\ two\ months|clog\ voucher\ benefits\ every\ two\ months|clog\ voucher\ benefit\~|clog\ voucher\ benefits\~|clog\ voucher\ benefit\*|clog\ voucher\ benefits\*|clog\ voucher\ benefit\ for\ landlords|clog\ voucher\ benefits\ for\ landlords|clog\ voucher\ benefit\ for\ landladies|clog\ voucher\ benefits\ for\ landladies|clog\ voucher\ benefit\ for\ tenants|clog\ voucher\ benefits\ for\ tenants|clog\ voucher\ benefit\ for\ renters|clog\ voucher\ benefits\ for\ renters|clog\ voucher\ benefit\ for\ homeowners|clog\ voucher\ benefits\ for\ homeowners|clog\ voucher\ benefit\ for\ residents|clog\ voucher\ benefits\ for\ residents|clog\ voucher\ benefit\ for\ occupants|clog\ voucher\ benefits\ for\ occupants|clog\ voucher\ benefit\ for\ dwellers|clog\ voucher\ benefits\ for\ dwellers|clog\ voucher\ benefit\ for\ lodgers|clog\ voucher\ benefits\ for\ lodgers|clog\ voucher\ benefit\ for\ boarders|clog\ voucher\ benefits\ for\ boarders|clog\ voucher\ benefit\ arena|clog\ voucher\ benefits\ arena|clog\ voucher\ benefit\ stadium|clog\ voucher\ benefits\ stadium|clog\ voucher\ benefit\ venue|clog\ voucher\ benefits\ venue|clog\ voucher\ benefit\ campus|clog\ voucher\ benefits\ campus|clog\ voucher\ benefit\ facility|clog\ voucher\ benefits\ facility|clog\ voucher\ benefit\ complex|clog\ voucher\ benefits\ complex|clog\ voucher\ benefit\ pavilion|clog\ voucher\ benefits\ pavilion|clog\ voucher\ benefit\ terrace|clog\ voucher\ benefits\ terrace|clog\ voucher\ benefit\ balcony|clog\ voucher\ benefits\ balcony|clog\ voucher\ benefit\ deck|clog\ voucher\ benefits\ deck|clog\ voucher\ benefit\ patio|clog\ voucher\ benefits\ patio|clog\ voucher\ benefit\ \$4500|clog\ voucher\ benefits\ \$4500|clog\ voucher\ benefit\ worth\ \$4500|clog\ voucher\ benefits\ worth\ \$4500|clog\ voucher\ benefit\ up\ to\ \$4500|clog\ voucher\ benefits\ up\ to\ \$4500|clog\ voucher\ benefit\ \$825|clog\ voucher\ benefits\ \$825|clog\ voucher\ benefit\ \$875|clog\ voucher\ benefits\ \$875|clog\ voucher\ benefit\ each\ quarter|clog\ voucher\ benefits\ each\ quarter|clog\ voucher\ benefit\ per\ quarter|clog\ voucher\ benefits\ per\ quarter|clog\ voucher\ benefit\ every\ semester|clog\ voucher\ benefits\ every\ semester|clog\ voucher\ benefit\ each\ semester|clog\ voucher\ benefits\ each\ semester|clog\ voucher\ benefit\ per\ semester|clog\ voucher\ benefits\ per\ semester|clog\ voucher\ benefit\ every\ trimester|clog\ voucher\ benefits\ every\ trimester|clog\ voucher\ benefit\^|clog\ voucher\ benefits\^|clog\ voucher\ benefit\#|clog\ voucher\ benefits\#|clog\ voucher\ benefit@|clog\ voucher\ benefits@|•clog\ voucher\ benefit|•clog\ voucher\ benefits|\*\ clog\ voucher\ benefit|\*\ clog\ voucher\ benefits|>\ clog\ voucher\ benefit|>\ clog\ voucher\ benefits|—\ clog\ voucher\ benefit|—\ clog\ voucher\ benefits|–\ clog\ voucher\ benefit|–\ clog\ voucher\ benefits|enjoy\ clog\ voucher\ benefit|enjoy\ clog\ voucher\ benefits|enjoy\ clog\ voucher\ benefit\ program|enjoy\ clog\ voucher\ benefits\ program|get\ clog\ voucher\ benefit|get\ clog\ voucher\ benefits|get\ clog\ voucher\ benefit\ program|get\ clog\ voucher\ benefits\ program|receive\ clog\ voucher\ benefit|receive\ clog\ voucher\ benefits|receive\ clog\ voucher\ benefit\ program|receive\ clog\ voucher\ benefits\ program|offering\ clog\ voucher\ benefit|offering\ clog\ voucher\ benefits|offering\ clog\ voucher\ benefit\ program|offering\ clog\ voucher\ benefits\ program|providing\ clog\ voucher\ benefit|providing\ clog\ voucher\ benefits|providing\ clog\ voucher\ benefit\ program|providing\ clog\ voucher\ benefits\ program|featuring\ clog\ voucher\ benefit|featuring\ clog\ voucher\ benefits|featuring\ clog\ voucher\ benefit\ program|featuring\ clog\ voucher\ benefits\ program|clog\ voucher\ benefit\ \&\ rewards|clog\ voucher\ benefits\ \&\ rewards|clog\ voucher\ benefit\ \+\ rewards|clog\ voucher\ benefits\ \+\ rewards|clog\ voucher\ benefit\ \&\ savings|clog\ voucher\ benefits\ \&\ savings|clog\ voucher\ benefit\ \+\ savings|clog\ voucher\ benefits\ \+\ savings|clog\ voucher\ benefit\ \&\ discounts|clog\ voucher\ benefits\ \&\ discounts|clog\ voucher\ benefit\ \+\ discounts|clog\ voucher\ benefits\ \+\ discounts|‹clog\ voucher\ benefit›|‹clog\ voucher\ benefits›|„clog\ voucher\ benefit“|„clog\ voucher\ benefits“|〈clog\ voucher\ benefit〉|〈clog\ voucher\ benefits〉|​clog\ voucher\ benefit|​clog\ voucher\ benefits|clog\ voucher\ benefit​|clog\ voucher\ benefits​|⁠clog\ voucher\ benefit|⁠clog\ voucher\ benefits|clog\ voucher\ benefit⁠|clog\ voucher\ benefits⁠|﻿clog\ voucher\ benefit|﻿clog\ voucher\ benefits|clog\ voucher\ benefit﻿|clog\ voucher\ benefits﻿|great\ clog\ voucher\ benefit|great\ clog\ voucher\ benefits|great\ clog\ voucher\ benefit\ program|discounted\ clog\ voucher\ benefit|discounted\ clog\ voucher\ benefits|discounted\ clog\ voucher\ benefit\ program|employer\-paid\ clog\ voucher\ benefit|employer\-paid\ clog\ voucher\ benefits|employer\-paid\ clog\ voucher\ benefit\ program|company\-paid\ clog\ voucher\ benefit|company\-paid\ clog\ voucher\ benefits|company\-paid\ clog\ voucher\ benefit\ program|exclusive\ clog\ voucher\ benefit|exclusive\ clog\ voucher\ benefits|exclusive\ clog\ voucher\ benefit\ program|premium\ clog\ voucher\ benefit|premium\ clog\ voucher\ benefits|premium\ clog\ voucher\ benefit\ program|clog\ voucher\ benefit\ after\ probation|clog\ voucher\ benefits\ after\ probation|clog\ voucher\ benefit\ for\ part\-time\ employees|clog\ voucher\ benefits\ for\ part\-time\ employees|clog\ voucher\ benefit\ for\ full\-time\ employees|clog\ voucher\ benefits\ for\ full\-time\ employees|clog\ voucher\ benefit\?\?|clog\ voucher\ benefits\?\?|clog\ voucher\ benefits!\?|clog\ voucher\ benefit\ for\ customers|clog\ voucher\ benefits\ for\ customers|clog\ voucher\ benefit\ for\ clients|clog\ voucher\ benefits\ for\ clients|clog\ voucher\ benefits\ for\ members|clog\ voucher\ benefit\ for\ subscribers|clog\ voucher\ benefits\ for\ subscribers|clog\ voucher\ benefit\ for\ patrons|clog\ voucher\ benefits\ for\ patrons|clog\ voucher\ benefit\ for\ shoppers|clog\ voucher\ benefits\ for\ shoppers|clog\ voucher\ benefit\ for\ buyers|clog\ voucher\ benefits\ for\ buyers|clog\ voucher\ benefit\ for\ users|clog\ voucher\ benefits\ for\ users|clog\ voucher\ benefit\ studio|clog\ voucher\ benefits\ studio|clog\ voucher\ benefit\ gymnasium|clog\ voucher\ benefits\ gymnasium|clog\ voucher\ benefit\ courtyard|clog\ voucher\ benefits\ courtyard|clog\ voucher\ benefit\ garden|clog\ voucher\ benefits\ garden|clog\ voucher\ benefit\ rooftop|clog\ voucher\ benefits\ rooftop|clog\ voucher\ benefit\ clubhouse|clog\ voucher\ benefits\ clubhouse|clog\ voucher\ benefit\ lodge|clog\ voucher\ benefits\ lodge|clog\ voucher\ benefit\ resort|clog\ voucher\ benefits\ resort|clog\ voucher\ benefit\ \$5000|clog\ voucher\ benefits\ \$5000|clog\ voucher\ benefit\ worth\ \$5000|clog\ voucher\ benefits\ worth\ \$5000|clog\ voucher\ benefit\ up\ to\ \$5000|clog\ voucher\ benefits\ up\ to\ \$5000|clog\ voucher\ benefit\ \$925|clog\ voucher\ benefits\ \$925|clog\ voucher\ benefit\ \$975|clog\ voucher\ benefits\ \$975|clog\ voucher\ benefit\ per\ annum|clog\ voucher\ benefits\ per\ annum|clog\ voucher\ benefit\ each\ trimester|clog\ voucher\ benefits\ each\ trimester|clog\ voucher\ benefit\ per\ trimester|clog\ voucher\ benefits\ per\ trimester|clog\ voucher\ benefit\ every\ academic\ year|clog\ voucher\ benefits\ every\ academic\ year|clog\ voucher\ benefit\ each\ academic\ year|clog\ voucher\ benefits\ each\ academic\ year|claim\ clog\ voucher\ benefit|claim\ clog\ voucher\ benefits|redeem\ clog\ voucher\ benefit|redeem\ clog\ voucher\ benefits|unlock\ clog\ voucher\ benefit|unlock\ clog\ voucher\ benefits|access\ clog\ voucher\ benefit|access\ clog\ voucher\ benefits|explore\ clog\ voucher\ benefit|explore\ clog\ voucher\ benefits|discover\ clog\ voucher\ benefit|discover\ clog\ voucher\ benefits|clog\ voucher\ benefit\ \&\ bonuses|clog\ voucher\ benefits\ \&\ bonuses|clog\ voucher\ benefit\ \+\ bonuses|clog\ voucher\ benefits\ \+\ bonuses|clog\ voucher\ benefit\ \&\ offers|clog\ voucher\ benefits\ \&\ offers|clog\ voucher\ benefit\ \+\ offers|clog\ voucher\ benefits\ \+\ offers|clog\ voucher\ benefit\ \&\ deals|clog\ voucher\ benefits\ \&\ deals|clog\ voucher\ benefit\ \+\ deals|clog\ voucher\ benefits\ \+\ deals|《clog\ voucher\ benefit》|《clog\ voucher\ benefits》|「clog\ voucher\ benefit」|「clog\ voucher\ benefits」|【clog\ voucher\ benefit】|【clog\ voucher\ benefits】|clog\ voucher\ benefit%|clog\ voucher\ benefits%|amazing\ clog\ voucher\ benefit|amazing\ clog\ voucher\ benefits|amazing\ clog\ voucher\ benefit\ program|wonderful\ clog\ voucher\ benefit|wonderful\ clog\ voucher\ benefits|wonderful\ clog\ voucher\ benefit\ program|outstanding\ clog\ voucher\ benefit|outstanding\ clog\ voucher\ benefits|outstanding\ clog\ voucher\ benefit\ program|exceptional\ clog\ voucher\ benefit|exceptional\ clog\ voucher\ benefits|exceptional\ clog\ voucher\ benefit\ program|special\ clog\ voucher\ benefit|special\ clog\ voucher\ benefits|special\ clog\ voucher\ benefit\ program|unique\ clog\ voucher\ benefit|unique\ clog\ voucher\ benefits|unique\ clog\ voucher\ benefit\ program|\$200\ clog\ voucher\ benefit|\$200\ clog\ voucher\ benefits|\$500\ clog\ voucher\ benefit|\$500\ clog\ voucher\ benefits|clog\ voucher\ benefit\ up\ to\ \$500|clog\ voucher\ benefits\ up\ to\ \$500|clog\ voucher\ benefit\ on\ fridays|clog\ voucher\ benefits\ on\ fridays|clog\ voucher\ benefit\ on\ weekends|clog\ voucher\ benefits\ on\ weekends|clog\ voucher\ benefit\ every\ friday|clog\ voucher\ benefit\ each\ friday|clog\ voucher\ benefit\ for\ athletes|clog\ voucher\ benefits\ for\ athletes|clog\ voucher\ benefit\ for\ players|clog\ voucher\ benefits\ for\ players|clog\ voucher\ benefit\ for\ coaches|clog\ voucher\ benefits\ for\ coaches|clog\ voucher\ benefit\ for\ referees|clog\ voucher\ benefits\ for\ referees|clog\ voucher\ benefit\ for\ spectators|clog\ voucher\ benefits\ for\ spectators|clog\ voucher\ benefit\ for\ fans|clog\ voucher\ benefits\ for\ fans|clog\ voucher\ benefit\ for\ supporters|clog\ voucher\ benefits\ for\ supporters|clog\ voucher\ benefit\ field|clog\ voucher\ benefits\ field|clog\ voucher\ benefit\ court|clog\ voucher\ benefits\ court|clog\ voucher\ benefit\ pitch|clog\ voucher\ benefits\ pitch|clog\ voucher\ benefit\ rink|clog\ voucher\ benefits\ rink|clog\ voucher\ benefit\ pool|clog\ voucher\ benefits\ pool|clog\ voucher\ benefit\ track|clog\ voucher\ benefits\ track|clog\ voucher\ benefit\ trail|clog\ voucher\ benefits\ trail|clog\ voucher\ benefit\ beach|clog\ voucher\ benefits\ beach|clog\ voucher\ benefit\ \$5500|clog\ voucher\ benefits\ \$5500|clog\ voucher\ benefit\ worth\ \$5500|clog\ voucher\ benefits\ worth\ \$5500|clog\ voucher\ benefit\ up\ to\ \$5500|clog\ voucher\ benefits\ up\ to\ \$5500|clog\ voucher\ benefit\ \$1025|clog\ voucher\ benefits\ \$1025|clog\ voucher\ benefit\ \$1075|clog\ voucher\ benefits\ \$1075|clog\ voucher\ benefit\ each\ season|clog\ voucher\ benefits\ each\ season|clog\ voucher\ benefit\ per\ season|clog\ voucher\ benefits\ per\ season|clog\ voucher\ benefit\ every\ term|clog\ voucher\ benefits\ every\ term|clog\ voucher\ benefit\ each\ term|clog\ voucher\ benefits\ each\ term|clog\ voucher\ benefit\ per\ term|clog\ voucher\ benefits\ per\ term|join\ clog\ voucher\ benefit|join\ clog\ voucher\ benefits|try\ clog\ voucher\ benefit|try\ clog\ voucher\ benefits|book\ clog\ voucher\ benefit|book\ clog\ voucher\ benefits|reserve\ clog\ voucher\ benefit|reserve\ clog\ voucher\ benefits|schedule\ clog\ voucher\ benefit|schedule\ clog\ voucher\ benefits|attend\ clog\ voucher\ benefit|attend\ clog\ voucher\ benefits|clog\ voucher\ benefit\ \&\ prizes|clog\ voucher\ benefits\ \&\ prizes|clog\ voucher\ benefit\ \+\ prizes|clog\ voucher\ benefits\ \+\ prizes|clog\ voucher\ benefit\ \&\ gifts|clog\ voucher\ benefits\ \&\ gifts|clog\ voucher\ benefit\ \+\ gifts|clog\ voucher\ benefits\ \+\ gifts|clog\ voucher\ benefit\ \&\ treats|clog\ voucher\ benefits\ \&\ treats|clog\ voucher\ benefit\ \+\ treats|clog\ voucher\ benefits\ \+\ treats|〔clog\ voucher\ benefit〕|〔clog\ voucher\ benefits〕|『clog\ voucher\ benefit』|『clog\ voucher\ benefits』|clog\ voucher\ benefit_|clog\ voucher\ benefits_|clog\ voucher\ benefit>|clog\ voucher\ benefits>|our\ weekly\ clog\ voucher\ benefit|our\ weekly\ clog\ voucher\ benefits|our\ monthly\ clog\ voucher\ benefit|our\ monthly\ clog\ voucher\ benefits|clog\ voucher\ benefits\ of\ \$75|weekly\ clog\ voucher\ benefits\ package|clog\ voucher\ benefit\ for\ casual\ staff|clog\ voucher\ benefits\ for\ casual\ staff|clog\ voucher\ benefit\ for\ agency\ staff|clog\ voucher\ benefits\ for\ agency\ staff|clog\ voucher\ benefit\ for\ associates|clog\ voucher\ benefits\ for\ associates|clog\ voucher\ benefit\ for\ consultants|clog\ voucher\ benefits\ for\ consultants|clog\ voucher\ benefit\ for\ bar\ staff|clog\ voucher\ benefits\ for\ bar\ staff|clog\ voucher\ benefit\ for\ leadership|clog\ voucher\ benefits\ for\ leadership|clog\ voucher\ benefit\ for\ supervisors|clog\ voucher\ benefits\ for\ supervisors|clog\ voucher\ benefit\ of\ 200\ dollars|clog\ voucher\ benefits\ of\ 200\ dollars|clog\ voucher\ benefit\ for\ employees\ only|clog\ voucher\ benefits\ for\ employees\ only|clog\ voucher\ benefit\ up\ to\ \$50|clog\ voucher\ benefits\ up\ to\ \$50|clog\ voucher\ benefit\ \$50|clog\ voucher\ benefits\ \$50|clog\ voucher\ benefit\ \-\ free|clog\ voucher\ benefits\ \-\ free|clog\ voucher\ benefit\ starting\ now|clog\ voucher\ benefits\ starting\ now|unlimited\ clog\ voucher\ benefit|unlimited\ clog\ voucher\ benefits|unlimited\ clog\ voucher\ benefit\ program|full\ clog\ voucher\ benefit|full\ clog\ voucher\ benefits|full\ clog\ voucher\ benefit\ program|comprehensive\ clog\ voucher\ benefit|comprehensive\ clog\ voucher\ benefits|comprehensive\ clog\ voucher\ benefit\ program|onsite\ clog\ voucher\ benefit|onsite\ clog\ voucher\ benefits|onsite\ clog\ voucher\ benefit\ program|on\-site\ clog\ voucher\ benefit|on\-site\ clog\ voucher\ benefits|on\-site\ clog\ voucher\ benefit\ program|clog\ voucher\ benefit\ programme|clog\ voucher\ benefits\ programme|clog\ voucher\ benefit\ programmes|clog\ voucher\ benefit\ \(annual\)|clog\ voucher\ benefits\ \(annual\)|clog\ voucher\ benefit\ covered|clog\ voucher\ benefits\ covered|clog\ voucher\ benefit\ upon\ joining|clog\ voucher\ benefits\ upon\ joining|clog\ voucher\ benefit\ on\ joining|clog\ voucher\ benefit\ when\ you\ join|clog\ voucher\ benefit\ program:|clog\ voucher\ benefit\ program\?|clog\ voucher\ benefits\ program:|\*\*clog\ voucher\ benefit\ program\*\*|\*clog\ voucher\ benefit\ program\*|clog\ voucher\ benefit\ deals|clog\ voucher\ benefit\ offers|clog\ voucher\ benefits\ deals|clog\ voucher\ benefits\ offers|clog\ voucher\ benefit\ included\?|clog\ voucher\ benefits\ included\?|clog\ voucher\ benefit\ guaranteed|clog\ voucher\ benefits\ guaranteed|clog\ voucher\ benefit\ on\ us|clog\ voucher\ benefits\ on\ us|clog\ voucher\ benefit\ too|clog\ voucher\ benefits\ too|clog\ voucher\ benefit\ in\ pay|clog\ voucher\ benefits\ in\ pay|clog\ voucher\ benefit\ \(level\ 2\)|clog\ voucher\ benefits\ \(level\ 2\)|clog\ voucher\ benefit\ level\ 2|clog\ voucher\ benefits\ level\ 2|clog\ voucher\ benefit\ \(level\ 3\)|clog\ voucher\ benefit\ level\ 3|clog\ voucher\ benefit\ \(optional\)|clog\ voucher\ benefits\ \(optional\)|clog\ voucher\ benefit\ \(voluntary\)|clog\ voucher\ benefits\ \(voluntary\)|clog\ voucher\ benefit\ \(elective\)|clog\ voucher\ benefits\ \(elective\)|clog\ voucher\ benefit\ \(extra\)|clog\ voucher\ benefits\ \(extra\)|clog\ voucher\ benefit\ \(bonus\)|clog\ voucher\ benefits\ \(bonus\)|clog\ voucher\ benefit\ \(additional\)|clog\ voucher\ benefits\ \(additional\)|clog\ voucher\ benefit\ \(available\)|clog\ voucher\ benefits\ \(available\)|clog\ voucher\ benefit\ \(offered\)|clog\ voucher\ benefits\ \(offered\)|clog\ voucher\ benefit\ \(provided\)|clog\ voucher\ benefits\ \(provided\)|clog\ voucher\ benefit\ \(complimentary\)|clog\ voucher\ benefits\ \(complimentary\)|clog\ voucher\ benefit\ \(free\ of\ charge\)|clog\ voucher\ benefits\ \(free\ of\ charge\)|clog\ voucher\ benefit\ \(at\ no\ cost\)|clog\ voucher\ benefits\ \(at\ no\ cost\)|clog\ voucher\ benefit\ \(where\ applicable\)|clog\ voucher\ benefits\ \(where\ applicable\)|clog\ voucher\ benefit\ \(subject\ to\ availability\)|clog\ voucher\ benefits\ \(subject\ to\ availability\)|clog\ voucher\ benefit\ \(terms\ apply\)|clog\ voucher\ benefits\ \(terms\ apply\)|clog\ voucher\ benefit\ optional|clog\ voucher\ benefits\ optional|optional\ clog\ voucher\ benefit|optional\ clog\ voucher\ benefits|clog\ voucher\ optional\ benefit|clog\ voucher\ optional\ benefits|clog\ voucher\ benefit\ as\ an\ extra|clog\ voucher\ benefits\ as\ an\ extra|clog\ voucher\ benefit\ as\ a\ bonus|clog\ voucher\ benefits\ as\ a\ bonus|clog\ voucher\ benefit\ where\ applicable|clog\ voucher\ benefits\ where\ applicable|clog\ voucher\ benefit\ subject\ to\ availability|clog\ voucher\ benefits\ subject\ to\ availability|clog\ voucher\ benefit\ terms\ apply|clog\ voucher\ benefits\ terms\ apply|clog\ voucher\ benefit\ at\ no\ extra\ cost|clog\ voucher\ benefits\ at\ no\ extra\ cost|clog\ voucher\ benefit\ free\ of\ charge|clog\ voucher\ benefits\ free\ of\ charge|clog\ voucher\ benefit\ at\ no\ charge|clog\ voucher\ benefits\ at\ no\ charge|clog\ voucher\ benefit\ as\ part\ of\ compensation|clog\ voucher\ benefits\ as\ part\ of\ compensation|clog\ voucher\ benefit\ available\ now|clog\ voucher\ benefits\ available\ now|clog\ voucher\ benefit\ to\ employees|clog\ voucher\ benefits\ to\ employees|clog\ voucher\ benefit\ offering|clog\ voucher\ benefits\ offering|clog\ voucher\ benefit\ as\ well|clog\ voucher\ benefits\ as\ well|clog\ voucher\ benefit\ daily|clog\ voucher\ benefits\ daily|clog\ voucher\ benefit\ at\ work|clog\ voucher\ benefits\ at\ work|clog\ voucher\ benefit\ on\ site|clog\ voucher\ benefits\ on\ site|clog\ voucher\ benefit\ program\ at\ work|clog\ voucher\ benefit\ program\ on\ site|clog\ voucher\ benefit—included|clog\ voucher\ benefits—included|clog\ voucher\ benefit\ \&\ program|clog\ voucher\ benefits\ \&\ program|clog\ voucher\ benefit\ \(no\ cost\)|clog\ voucher\ benefits\ \(no\ cost\)|clog\ voucher\ benefit\ for\ the\ season|clog\ voucher\ benefits\ for\ the\ season|clog\ voucher\ benefit\ annual|clog\ voucher\ benefits\ annual|eligible\ for\ clog\ voucher\ benefit|eligible\ for\ clog\ voucher\ benefits|clog\ voucher\ benefit\ eligible|clog\ voucher\ benefits\ eligible|free\ clog\ voucher\ benefit\ \(optional\)|free\ clog\ voucher\ benefits\ \(optional\)|clog\ voucher\ benefit\ \(perk\)|clog\ voucher\ benefits\ \(perk\)|clog\ voucher\ benefit\ \(yearly\)|clog\ voucher\ benefits\ \(yearly\)|clog\ voucher\ benefit\ \(seasonal\)|clog\ voucher\ benefits\ \(seasonal\)|clog\ voucher\ benefit\ \(unlimited\)|clog\ voucher\ benefits\ \(unlimited\)|clog\ voucher\ benefit\ \(for\ all\)|clog\ voucher\ benefits\ \(for\ all\)|clog\ voucher\ benefit\ \(season\)|clog\ voucher\ benefits\ \(season\)|clog\ voucher\ benefit\ for\ cousin|clog\ voucher\ benefits\ for\ cousin|clog\ voucher\ benefit\ for\ son|clog\ voucher\ benefits\ for\ son|clog\ voucher\ benefit\ for\ daughter|clog\ voucher\ benefits\ for\ daughter|clog\ voucher\ benefit\ for\ brother|clog\ voucher\ benefits\ for\ brother|clog\ voucher\ benefit\ for\ sister|clog\ voucher\ benefits\ for\ sister|clog\ voucher\ benefit\ for\ husband|clog\ voucher\ benefits\ for\ husband|clog\ voucher\ benefit\ for\ wife|clog\ voucher\ benefits\ for\ wife|clog\ voucher\ benefit\ for\ niece|clog\ voucher\ benefits\ for\ niece|clog\ voucher\ benefit\ for\ nephew|clog\ voucher\ benefits\ for\ nephew|clog\ voucher\ benefit\ for\ uncle|clog\ voucher\ benefits\ for\ uncle|clog\ voucher\ benefit\ for\ aunt|clog\ voucher\ benefits\ for\ aunt|clog\ voucher\ benefit\ for\ grandchild|clog\ voucher\ benefits\ for\ grandchild|clog\ voucher\ benefit\ for\ sibling|clog\ voucher\ benefits\ for\ sibling|clog\ voucher\ benefit\ for\ parent|clog\ voucher\ benefits\ for\ parent|clog\ voucher\ benefit\ for\ mother|clog\ voucher\ benefits\ for\ mother|clog\ voucher\ benefit\ for\ father|clog\ voucher\ benefits\ for\ father|clog\ voucher\ benefit\ for\ child|clog\ voucher\ benefits\ for\ child|clog\ voucher\ benefit\ for\ spouse|clog\ voucher\ benefits\ for\ spouse|clog\ voucher\ benefit\ for\ partner|clog\ voucher\ benefits\ for\ partner|clog\ voucher\ benefit\ for\ dependent|clog\ voucher\ benefits\ for\ dependent|clog\ voucher\ benefit\ for\ retiree|clog\ voucher\ benefits\ for\ retiree|clog\ voucher\ benefit\ for\ veteran|clog\ voucher\ benefits\ for\ veteran|clog\ voucher\ benefit\ for\ senior|clog\ voucher\ benefits\ for\ senior|clog\ voucher\ benefit\ for\ grandparent|clog\ voucher\ benefits\ for\ grandparent|clog\ voucher\ benefit\ for\ toddler|clog\ voucher\ benefits\ for\ toddler|clog\ voucher\ benefit\ for\ infant|clog\ voucher\ benefits\ for\ infant|clog\ voucher\ benefit\ for\ baby|clog\ voucher\ benefits\ for\ baby|clog\ voucher\ benefit\ for\ teen|clog\ voucher\ benefits\ for\ teen|clog\ voucher\ benefit\ for\ teenager|clog\ voucher\ benefits\ for\ teenager|clog\ voucher\ benefit\ for\ adult|clog\ voucher\ benefits\ for\ adult|clog\ voucher\ benefit\ for\ woman|clog\ voucher\ benefits\ for\ woman|clog\ voucher\ benefit\ for\ man|clog\ voucher\ benefits\ for\ man|clog\ voucher\ benefit\ for\ girl|clog\ voucher\ benefits\ for\ girl|clog\ voucher\ benefit\ for\ boy|clog\ voucher\ benefits\ for\ boy|clog\ voucher\ benefit\ for\ your\ family|clog\ voucher\ benefits\ for\ your\ family|clog\ voucher\ benefit\ for\ family|clog\ voucher\ benefits\ for\ family|clog\ voucher\ benefit\ for\ your\ friends|clog\ voucher\ benefits\ for\ your\ friends|clog\ voucher\ benefit\ program\ included|clog\ voucher\ benefits\ program\ included|clog\ voucher\ benefit\ package\ included|clog\ voucher\ benefits\ package\ included|clog\ voucher\ benefit\ plan\ included|clog\ voucher\ benefits\ plan\ included|clog\ voucher\ benefit\ for\ coworkers|clog\ voucher\ benefits\ for\ coworkers|clog\ voucher\ benefit\ for\ co\-workers|clog\ voucher\ benefits\ for\ co\-workers|clog\ voucher\ benefit\ for\ coworker|clog\ voucher\ benefits\ for\ coworker|clog\ voucher\ benefit\ tomorrow|clog\ voucher\ benefits\ tomorrow|clog\ voucher\ benefit\ forever|clog\ voucher\ benefits\ forever|clog\ voucher\ benefit\ plus|clog\ voucher\ benefits\ plus|clog\ voucher\ benefit\ tonight|clog\ voucher\ benefits\ tonight|clog\ voucher\ benefit\ always|clog\ voucher\ benefits\ always|clog\ voucher\ benefit\ gym|clog\ voucher\ benefits\ gym|clog\ voucher\ benefit\ \(gym\)|clog\ voucher\ benefits\ \(gym\)|clog\ voucher\ benefit\ for\ friend|clog\ voucher\ benefits\ for\ friend|clog\ voucher\ benefit\ for\ friends|clog\ voucher\ benefits\ for\ friends|clog\ voucher\ benefit\ for\ grandma|clog\ voucher\ benefits\ for\ grandma|clog\ voucher\ benefit\ for\ grandpa|clog\ voucher\ benefits\ for\ grandpa|clog\ voucher\ benefit\ for\ roommate|clog\ voucher\ benefits\ for\ roommate|clog\ voucher\ benefit\ for\ boyfriend|clog\ voucher\ benefits\ for\ boyfriend|clog\ voucher\ benefit\ for\ girlfriend|clog\ voucher\ benefits\ for\ girlfriend|clog\ voucher\ benefit\ of\ \$650|clog\ voucher\ benefits\ of\ \$650|clog\ voucher\ benefit\ worth\ \$650|clog\ voucher\ benefits\ worth\ \$650|clog\ voucher\ benefit\ up\ to\ \$650|clog\ voucher\ benefits\ up\ to\ \$650|clog\ voucher\ benefit\ \$650|clog\ voucher\ benefits\ \$650|clog\ voucher\ benefit\ of\ \$750|clog\ voucher\ benefits\ of\ \$750|clog\ voucher\ benefit\ worth\ \$750|clog\ voucher\ benefits\ worth\ \$750|clog\ voucher\ benefit\ up\ to\ \$750|clog\ voucher\ benefits\ up\ to\ \$750|clog\ voucher\ benefit\ \$750|clog\ voucher\ benefits\ \$750|clog\ voucher\ benefit\ of\ \$850|clog\ voucher\ benefits\ of\ \$850|clog\ voucher\ benefit\ worth\ \$850|clog\ voucher\ benefits\ worth\ \$850|clog\ voucher\ benefit\ up\ to\ \$850|clog\ voucher\ benefits\ up\ to\ \$850|clog\ voucher\ benefit\ \$850|clog\ voucher\ benefits\ \$850|clog\ voucher\ benefit\ \(pool\)|clog\ voucher\ benefits\ \(pool\)|clog\ voucher\ benefit\ \(court\)|clog\ voucher\ benefits\ \(court\)|clog\ voucher\ benefit\ \(field\)|clog\ voucher\ benefits\ \(field\)|clog\ voucher\ benefit\ \(track\)|clog\ voucher\ benefits\ \(track\)|clog\ voucher\ benefit\ \(rink\)|clog\ voucher\ benefits\ \(rink\)|clog\ voucher\ benefit\ \(studio\)|clog\ voucher\ benefits\ \(studio\)|clog\ voucher\ benefit"|clog\ voucher\ benefits"|clog\ voucher\ benefit'|clog\ voucher\ benefits'|clog\ voucher\ benefit\]|clog\ voucher\ benefits\]|clog\ voucher\ benefit\}|clog\ voucher\ benefits\}|clog\ voucher\ benefit”|clog\ voucher\ benefits”|clog\ voucher\ benefit’|clog\ voucher\ benefits’|clog\ voucher\ benefit»|clog\ voucher\ benefits»|employer\ clog\ voucher\ benefit|employer\ clog\ voucher\ benefits|clog\ voucher\ benefit\ paid|clog\ voucher\ benefits\ paid|clog\ voucher\ benefit\ quarterly|clog\ voucher\ benefits\ quarterly|clog\ voucher\ benefit\ 2x\ a\ month|clog\ voucher\ benefits\ 2x\ a\ month|clog\ voucher\ benefit\ 2x\ per\ month|clog\ voucher\ benefits\ 2x\ per\ month|clog\ voucher\ benefit\ 2x\ monthly|clog\ voucher\ benefits\ 2x\ monthly|\-\ clog\ voucher\ benefit|\-\ clog\ voucher\ benefits|•\ clog\ voucher\ benefit|•\ clog\ voucher\ benefits|·\ clog\ voucher\ benefit|·\ clog\ voucher\ benefits|clog\ voucher\ benefit\ —|clog\ voucher\ benefits\ —|clog\ voucher\ benefit\ •|clog\ voucher\ benefits\ •|clog\ voucher\ benefit\ \(sauna\)|clog\ voucher\ benefits\ \(sauna\)|clog\ voucher\ benefit\ \(spa\)|clog\ voucher\ benefits\ \(spa\)|clog\ voucher\ benefit\ sauna|clog\ voucher\ benefits\ sauna|clog\ voucher\ benefit\ spa|clog\ voucher\ benefits\ spa|clog\ voucher\ benefit\ for\ pets|clog\ voucher\ benefits\ for\ pets|clog\ voucher\ benefit\ for\ pet|clog\ voucher\ benefits\ for\ pet|clog\ voucher\ benefit\ plus\ perks|clog\ voucher\ benefits\ plus\ perks|clog\ voucher\ benefit\ plus\ benefits|clog\ voucher\ benefits\ plus\ benefits|clog\ voucher\ benefit\ plus\ extras|clog\ voucher\ benefits\ plus\ extras|clog\ voucher\ benefit\ plus\ rewards|clog\ voucher\ benefits\ plus\ rewards|clog\ voucher\ benefit\ plus\ bonuses|clog\ voucher\ benefits\ plus\ bonuses|clog\ voucher\ benefit\ of\ \$450|clog\ voucher\ benefits\ of\ \$450|clog\ voucher\ benefit\ worth\ \$450|clog\ voucher\ benefits\ worth\ \$450|clog\ voucher\ benefit\ up\ to\ \$450|clog\ voucher\ benefits\ up\ to\ \$450|clog\ voucher\ benefit\ \$450|clog\ voucher\ benefits\ \$450|clog\ voucher\ benefit\ of\ \$550|clog\ voucher\ benefits\ of\ \$550|clog\ voucher\ benefit\ worth\ \$550|clog\ voucher\ benefits\ worth\ \$550|clog\ voucher\ benefit\ up\ to\ \$550|clog\ voucher\ benefits\ up\ to\ \$550|clog\ voucher\ benefit\ \$550|clog\ voucher\ benefits\ \$550|clog\ voucher\ benefit\ of\ \$350|clog\ voucher\ benefits\ of\ \$350|clog\ voucher\ benefit\ worth\ \$350|clog\ voucher\ benefits\ worth\ \$350|clog\ voucher\ benefit\ up\ to\ \$350|clog\ voucher\ benefits\ up\ to\ \$350|clog\ voucher\ benefit\ \$350|clog\ voucher\ benefits\ \$350|\$350\ clog\ voucher\ benefit|\$350\ clog\ voucher\ benefits|up\ to\ \$350\ clog\ voucher\ benefit|up\ to\ \$350\ clog\ voucher\ benefits|clog\ voucher\ benefit\ of\ \$1050|clog\ voucher\ benefits\ of\ \$1050|clog\ voucher\ benefit\ worth\ \$1050|clog\ voucher\ benefits\ worth\ \$1050|clog\ voucher\ benefit\ up\ to\ \$1050|clog\ voucher\ benefits\ up\ to\ \$1050|clog\ voucher\ benefit\ \$1050|clog\ voucher\ benefits\ \$1050|\$1050\ clog\ voucher\ benefit|\$1050\ clog\ voucher\ benefits|up\ to\ \$1050\ clog\ voucher\ benefit|up\ to\ \$1050\ clog\ voucher\ benefits|clog\ voucher\ benefit\ for\ dogs|clog\ voucher\ benefits\ for\ dogs|clog\ voucher\ benefit\ for\ cats|clog\ voucher\ benefits\ for\ cats|clog\ voucher\ benefit\ for\ pet\ owners|clog\ voucher\ benefits\ for\ pet\ owners|clog\ voucher\ benefit\ \(dogs\)|clog\ voucher\ benefits\ \(dogs\)|clog\ voucher\ benefit\ \(cats\)|clog\ voucher\ benefits\ \(cats\)|clog\ voucher\ benefit\ 3x\ a\ month|clog\ voucher\ benefits\ 3x\ a\ month|clog\ voucher\ benefit\ 3x\ per\ month|clog\ voucher\ benefits\ 3x\ per\ month|clog\ voucher\ benefit\ 3x\ monthly|clog\ voucher\ benefits\ 3x\ monthly|clog\ voucher\ benefit\ twice\ per\ month|clog\ voucher\ benefits\ twice\ per\ month|clog\ voucher\ benefit\ once\ per\ month|clog\ voucher\ benefits\ once\ per\ month|clog\ voucher\ benefit\ for\ teams|clog\ voucher\ benefits\ for\ teams|clog\ voucher\ benefit\ for\ the\ teams|clog\ voucher\ benefits\ for\ the\ teams|clog\ voucher\ benefit\ payment|clog\ voucher\ benefits\ payment|clog\ voucher\ benefit\ payments|clog\ voucher\ benefits\ payments|clog\ voucher\ benefit\ contribution|clog\ voucher\ benefits\ contribution|clog\ voucher\ benefit\ contributions|clog\ voucher\ benefits\ contributions|clog\ voucher\ benefit\ program\ \$400|clog\ voucher\ benefits\ program\ \$400|clog\ voucher\ benefit\ package\ \$400|clog\ voucher\ benefits\ package\ \$400|clog\ voucher\ benefit\ plan\ \$400|clog\ voucher\ benefits\ plan\ \$400|clog\ voucher\ benefit\ program\ worth\ \$400|clog\ voucher\ benefits\ program\ worth\ \$400|clog\ voucher\ benefit\ package\ worth\ \$400|clog\ voucher\ benefits\ package\ worth\ \$400|free\ clog\ voucher\ benefit\ \$400|free\ clog\ voucher\ benefits\ \$400|clog\ voucher\ benefit\ for\ staff\?|clog\ voucher\ benefits\ for\ staff\?|clog\ voucher\ benefit\ for\ employees\?|clog\ voucher\ benefits\ for\ employees\?|clog\ voucher\ benefit\ for\ staff:|clog\ voucher\ benefits\ for\ staff:|clog\ voucher\ benefit\ for\ employees:|clog\ voucher\ benefits\ for\ employees:|clog\ voucher\ benefit\ for\ team\?|clog\ voucher\ benefits\ for\ team\?|clog\ voucher\ benefit\ for\ teams\?|clog\ voucher\ benefits\ for\ teams\?|clog\ voucher\ benefits\ for\ directors|clog\ voucher\ benefits\ on\ joining|the\ clog\ voucher\ benefits\ for\ employees|clog\ voucher\ benefits\ package\ provided|clog\ voucher\ benefits\ for\ gig\ workers|clog\ voucher\ benefits\ worth\ \$200|clog\ voucher\ benefits\ program\ on\ site|clog\ voucher\ benefit\ \$250|clog\ voucher\ benefit\ for\ ferrets|clog\ voucher\ benefits\ for\ ferrets|clog\ voucher\ benefit\ administration|clog\ voucher\ benefits\ administration|clog\ voucher\ benefit\ provided\ monthly|clog\ voucher\ benefits\ provided\ monthly|clog\ voucher\ benefits\ for\ nurses|clog\ voucher\ benefits\ for\ drivers|clog\ voucher\ benefit\ for\ all\ nurses|clog\ voucher\ benefits\ for\ all\ nurses|clog\ voucher\ benefit\ of\ \$12345|clog\ voucher\ benefits\ of\ \$12345|clog\ voucher\ benefit\ worth\ \$12345|clog\ voucher\ benefits\ worth\ \$12345|clog\ voucher\ benefit\ up\ to\ \$12345|clog\ voucher\ benefits\ up\ to\ \$12345|clog\ voucher\ benefit\ \$12345|clog\ voucher\ benefits\ \$12345|\$12345\ clog\ voucher\ benefit|\$12345\ clog\ voucher\ benefits|up\ to\ \$12345\ clog\ voucher\ benefit|up\ to\ \$12345\ clog\ voucher\ benefits|a\ clog\-voucher\-benefits|a\ clog\-voucher\-benefit\ program|a\ clog\-voucher\-benefits\ program|a\ clog\-voucher\-benefit\ plan|a\ clog\-voucher\-benefits\ plan|a\ clog\-voucher\-benefit\ package|a\ clog\-voucher\-benefits\ package|the\ clog\-voucher\-benefit\ program|the\ clog\-voucher\-benefits\ program|the\ clog\-voucher\-benefit\ plan|the\ clog\-voucher\-benefits\ plan|the\ clog\-voucher\-benefit\ package|the\ clog\-voucher\-benefits\ package|complimentary\ clog\ voucher\ benefit\ for\ volunteers|complimentary\ clog\ voucher\ benefits\ for\ volunteers|complimentary\ clog\ voucher\ benefit\ for\ dependents|complimentary\ clog\ voucher\ benefits\ for\ dependents|complimentary\ clog\ voucher\ benefit\ for\ staff|complimentary\ clog\ voucher\ benefits\ for\ staff|complimentary\ clog\ voucher\ benefit\ for\ employees|complimentary\ clog\ voucher\ benefits\ for\ employees|complimentary\ clog\-voucher\-benefit|complimentary\ clog\-voucher\-benefits|yearly\ clog\ voucher\ benefit\ for\ volunteers|yearly\ clog\ voucher\ benefits\ for\ volunteers|yearly\ clog\ voucher\ benefit\ for\ dependents|yearly\ clog\ voucher\ benefits\ for\ dependents|yearly\ clog\ voucher\ benefit\ for\ staff|yearly\ clog\ voucher\ benefits\ for\ staff|yearly\ clog\ voucher\ benefit\ for\ employees|yearly\ clog\ voucher\ benefits\ for\ employees|yearly\ clog\-voucher\-benefit|yearly\ clog\-voucher\-benefits|clog\ voucher\ benefit\ for\ all\ volunteers|clog\ voucher\ benefits\ for\ all\ volunteers|clog\ voucher\ benefit\ for\ all\ dependents|clog\ voucher\ benefits\ for\ all\ dependents|clog\ voucher\ benefit\ program\ for\ volunteers|clog\ voucher\ benefits\ program\ for\ volunteers|clog\ voucher\ benefit\ program\ for\ dependents|clog\ voucher\ benefits\ program\ for\ dependents|clog\ voucher\ benefit\ plan\ for\ volunteers|clog\ voucher\ benefits\ plan\ for\ volunteers|clog\ voucher\ benefit\ plan\ for\ dependents|clog\ voucher\ benefits\ plan\ for\ dependents|the\ clog\ voucher\-benefit|free\ clog\-voucher\-benefit|free\ clog\-voucher\-benefits|monthly\ clog\-voucher\-benefit|monthly\ clog\-voucher\-benefits|our\ clog\-voucher\-benefit|our\ clog\-voucher\-benefits|your\ clog\-voucher\-benefit|your\ clog\-voucher\-benefits|with\ clog\-voucher\-benefit|with\ clog\-voucher\-benefits|includes\ clog\-voucher\-benefit|includes\ clog\-voucher\-benefits|includes\ a\ clog\-voucher\-benefit|includes\ a\ clog\-voucher\-benefits|includes\ the\ clog\-voucher\-benefit|includes\ the\ clog\-voucher\-benefits|with\ a\ clog\-voucher\-benefit|with\ a\ clog\-voucher\-benefits|with\ the\ clog\-voucher\-benefit|with\ the\ clog\-voucher\-benefits|free\ clog\ voucher\-benefit|free\ clog\ voucher\-benefits|monthly\ clog\ voucher\-benefit|monthly\ clog\ voucher\-benefits|our\ clog\ voucher\-benefit|our\ clog\ voucher\-benefits|clog\-voucher\-benefit\ program|clog\-voucher\-benefits\ program|free\ clog\-voucher\-benefit\ program|monthly\ clog\-voucher\-benefit\ program|clog\-voucher\-benefit\ plan|clog\-voucher\-benefits\ plan|free\ clog\-voucher\-benefit\ plan|monthly\ clog\-voucher\-benefit\ plan|clog\-voucher\-benefit\ package|clog\-voucher\-benefits\ package|free\ clog\-voucher\-benefit\ package|monthly\ clog\-voucher\-benefit\ package|\(clog\-voucher\-benefit\)|\(clog\-voucher\-benefits\)|\(clog\ voucher\ benefits\)|\(clog\-voucher\ benefit\)|\(clog\-voucher\ benefits\)|clog\-voucher\-benefit\.\.\.|clog\-voucher\-benefits\.\.\.|excellent\ clog\ voucher\ benefit|excellent\ clog\ voucher\ benefits|excellent\ clog\-voucher\-benefit|excellent\ clog\-voucher\-benefits|generous\ clog\-voucher\-benefit|generous\ clog\-voucher\-benefits|a\ generous\ clog\ voucher\ benefit|a\ generous\ clog\ voucher\ benefits|a\ generous\ clog\-voucher\-benefit|a\ generous\ clog\-voucher\-benefits|the\ generous\ clog\ voucher\ benefit|the\ generous\ clog\ voucher\ benefits|the\ generous\ clog\-voucher\-benefit|the\ generous\ clog\-voucher\-benefits|great\ clog\-voucher\-benefit|great\ clog\-voucher\-benefits|fantastic\ clog\ voucher\ benefit|fantastic\ clog\ voucher\ benefits|fantastic\ clog\-voucher\-benefit|fantastic\ clog\-voucher\-benefits|amazing\ clog\-voucher\-benefit|amazing\ clog\-voucher\-benefits|superb\ clog\ voucher\ benefit|superb\ clog\ voucher\ benefits|superb\ clog\-voucher\-benefit|superb\ clog\-voucher\-benefits|outstanding\ clog\-voucher\-benefit|outstanding\ clog\-voucher\-benefits|incredible\ clog\ voucher\ benefit|incredible\ clog\ voucher\ benefits|incredible\ clog\-voucher\-benefit|incredible\ clog\-voucher\-benefits|clog\ voucher\ benefit\ provided\ to\ staff|clog\ voucher\ benefits\ provided\ to\ staff|clog\ voucher\ benefit\ provided\ to\ employees|clog\ voucher\ benefits\ provided\ to\ employees|clog\ voucher\ benefit\ provided\ to\ all\ staff|clog\ voucher\ benefits\ provided\ to\ all\ staff|clog\ voucher\ benefit\ provided\ to\ all\ employees|clog\ voucher\ benefits\ provided\ to\ all\ employees|clog\ voucher\ benefit\ on\ offer|clog\ voucher\ benefits\ on\ offer|clog\ voucher\ benefit\ after\ 30\ days|clog\ voucher\ benefits\ after\ 30\ days|clog\ voucher\ benefit\ after\ 60\ days|clog\ voucher\ benefits\ after\ 60\ days|clog\ voucher\ benefit\ after\ 90\ days|clog\ voucher\ benefits\ after\ 90\ days|clog\ voucher\ benefit\ after\ 3\ months|clog\ voucher\ benefits\ after\ 3\ months|clog\ voucher\ benefit\ after\ six\ months|clog\ voucher\ benefits\ after\ six\ months|clog\ voucher\ benefits\ worth\ \$500|clog\ voucher\ benefits\ worth\ \$100|clog\ voucher\ benefit\ valued\ at\ \$500|clog\ voucher\ benefits\ valued\ at\ \$500|clog\ voucher\ benefit\ worth\ 500|clog\ voucher\ benefits\ worth\ 500|clog\ voucher\ benefit\ worth\ 500\ dollars|clog\ voucher\ benefits\ worth\ 500\ dollars|a\ clog\ voucher\ benefit\ on\ offer|the\ clog\ voucher\ benefit\ on\ offer|clog﻿voucher﻿benefit|clog﻿voucher﻿benefits|clog\ voucher﻿benefit|clog\ voucher﻿benefits|clog﻿voucher\ benefit|plus\ a\ clog\ voucher\ benefit|plus\ a\ clog\ voucher\ benefits|plus\ a\ clog\-voucher\-benefit|plus\ a\ clog\-voucher\-benefits|also\ a\ clog\ voucher\ benefit|also\ a\ clog\ voucher\ benefits|also\ a\ clog\-voucher\-benefit|also\ a\ clog\-voucher\-benefits|plus\ the\ clog\ voucher\ benefit|plus\ the\ clog\ voucher\ benefits|plus\ the\ clog\-voucher\-benefit|plus\ the\ clog\-voucher\-benefits|also\ the\ clog\ voucher\ benefit|also\ the\ clog\ voucher\ benefits|also\ the\ clog\-voucher\-benefit|also\ the\ clog\-voucher\-benefits|plus\ clog\-voucher\-benefit|plus\ clog\-voucher\-benefits|also\ clog\-voucher\-benefit|also\ clog\-voucher\-benefits|clog\ voucher\ benefit\ worth\ up\ to\ \$500|clog\ voucher\ benefits\ worth\ up\ to\ \$500|clog\ voucher\ benefit\ worth\ up\ to\ \$100|clog\ voucher\ benefits\ worth\ up\ to\ \$100|clog\ voucher\ benefit\ worth\ up\ to\ \$250|clog\ voucher\ benefits\ worth\ up\ to\ \$250|clog\ voucher\ benefit\ worth\ up\ to\ \$1000|clog\ voucher\ benefits\ worth\ up\ to\ \$1000|clog\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|clog\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|clog\ voucher\ benefit\ on\ offer\ now|clog\ voucher\ benefits\ on\ offer\ now|clog\ voucher\ benefit\ after\ three\ months|clog\ voucher\ benefits\ after\ three\ months|clog\ voucher\ benefit\ after\ 6\ months|clog\ voucher\ benefits\ after\ 6\ months|clog\ voucher\ benefit\ after\ one\ year|clog\ voucher\ benefits\ after\ one\ year|clog\ voucher\ benefit\ after\ 1\ year|clog\ voucher\ benefits\ after\ 1\ year|clog\ voucher\ benefit\ after\ 12\ months|clog\ voucher\ benefits\ after\ 12\ months|clog\ voucher\ benefit\ from\ day\ 1|clog\ voucher\ benefits\ from\ day\ 1|clog\ voucher\ benefit\ starting\ day\ one|clog\ voucher\ benefits\ starting\ day\ one|clog\ voucher\ benefit\ after\ 90\ days\ of\ employment|clog\ voucher\ benefits\ after\ 90\ days\ of\ employment|clog\ voucher\ benefit\ provided\ to\ all\ team\ members|clog\ voucher\ benefits\ provided\ to\ all\ team\ members|clog\ voucher\ benefits\ for\ all\ team\ members|a\ clog\ voucher\ benefit\ worth\ \$500|the\ clog\ voucher\ benefit\ worth\ \$500|a\ clog\ voucher\ benefits\ on\ offer|the\ clog\ voucher\ benefits\ on\ offer|a\ clog\ voucher\ benefit\ on\ offer\ now|the\ clog\ voucher\ benefit\ on\ offer\ now|plus\ a\ clog\ voucher\ benefit\ program|also\ a\ clog\ voucher\ benefit\ program|clog\ voucher\ benefit\ program\ on\ offer|clog\ voucher\ benefits\ program\ on\ offer|clog\ voucher\ benefit\ perk\ on\ offer|clog\ voucher\ benefits\ perk\ on\ offer|clog\ voucher\ benefit\ etc|clog\ voucher\ benefits\ etc|clog\ voucher\ benefit\ etc\.|clog\ voucher\ benefits\ etc\.|clog\ voucher\ benefit\ provided!|clog\ voucher\ benefits\ provided!|clog\ voucher\ benefit\ as\ standard|clog\ voucher\ benefits\ as\ standard|clog\ voucher\ benefit\ included\ now|clog\ voucher\ benefits\ included\ now|clog\ voucher\ benefit\ included\ daily|clog\ voucher\ benefits\ included\ daily|clog\ voucher\ benefit\ included\ weekly|clog\ voucher\ benefits\ included\ weekly|clog\ voucher\ benefit\ included\ monthly|clog\ voucher\ benefits\ included\ monthly|clog\ voucher\ benefit\ included\ today|clog\ voucher\ benefits\ included\ today|clog\ voucher\ benefit\ provided\ now|clog\ voucher\ benefits\ provided\ now|clog\ voucher\ benefit\ provided\ daily|clog\ voucher\ benefits\ provided\ daily|clog\ voucher\ benefit\ provided\ today|clog\ voucher\ benefits\ provided\ today|a\ clog\ voucher\ benefit!|a\ clog\ voucher\ benefits!|the\ clog\ voucher\ benefit!|a\ clog\ voucher\ benefit\ included\ now|the\ clog\ voucher\ benefit\ included\ now|a\ clog\ voucher\ benefit\ etc|the\ clog\ voucher\ benefit\ etc|clog\-voucher\-benefit\ etc|clog\-voucher\-benefits\ etc|clog\-voucher\-benefit\ included\ now|clog\-voucher\-benefits\ included\ now|clog\ voucher\ benefit\ upon\ hire|clog\ voucher\ benefits\ upon\ hire|clog\ voucher\ benefit\ on\ hire|clog\ voucher\ benefits\ on\ hire|clog\ voucher\ benefit\ at\ hire|clog\ voucher\ benefits\ at\ hire|clog\ voucher\ benefit\ upon\ hiring|clog\ voucher\ benefits\ upon\ hiring|clog\ voucher\ benefit\ when\ hired|clog\ voucher\ benefits\ when\ hired|clog\ voucher\ benefit\ after\ hiring|clog\ voucher\ benefits\ after\ hiring|clog\ voucher\ benefit\ upon\ starting|clog\ voucher\ benefits\ upon\ starting|clog\ voucher\ benefit\ on\ starting|clog\ voucher\ benefits\ on\ starting|clog\ voucher\ benefit\ upon\ joining\ us|clog\ voucher\ benefits\ upon\ joining\ us|clog\ voucher\ benefit\ upon\ employment|clog\ voucher\ benefits\ upon\ employment|clog\ voucher\ benefit\ on\ employment|clog\ voucher\ benefits\ on\ employment|clog\ voucher\ benefit\ from\ hire|clog\ voucher\ benefits\ from\ hire|clog\ voucher\ benefit\ upon\ onboarding|clog\ voucher\ benefits\ upon\ onboarding|clog\ voucher\ benefit\ after\ onboarding|clog\ voucher\ benefits\ after\ onboarding|clog\ voucher\ benefit\ upon\ acceptance|clog\ voucher\ benefits\ upon\ acceptance|clog\ voucher\ benefit\ on\ acceptance|clog\ voucher\ benefits\ on\ acceptance|a\ clog\ voucher\ benefit\ upon\ hire|the\ clog\ voucher\ benefit\ upon\ hire|clog\-voucher\-benefit\ upon\ hire|clog\-voucher\-benefits\ upon\ hire|clog\ voucher\ benefit\ effective\ immediately|clog\ voucher\ benefits\ effective\ immediately|clog\ voucher\ benefit\ effective\ on\ hire|clog\ voucher\ benefits\ effective\ on\ hire|clog\ voucher\ benefit\ effective\ upon\ hire|clog\ voucher\ benefits\ effective\ upon\ hire|clog\ voucher\ benefit\ starting\ immediately|clog\ voucher\ benefits\ starting\ immediately|clog\ voucher\ benefit\ available\ immediately|clog\ voucher\ benefits\ available\ immediately|clog\ voucher\ benefit\ from\ the\ start|clog\ voucher\ benefits\ from\ the\ start|clog\ voucher\ benefit\ right\ away|clog\ voucher\ benefits\ right\ away|clog\ voucher\ benefit\ on\ day\ one|clog\ voucher\ benefits\ on\ day\ one|clog\ voucher\ benefit\ from\ your\ first\ day|clog\ voucher\ benefits\ from\ your\ first\ day|clog\ voucher\ benefit\ on\ your\ first\ day|clog\ voucher\ benefits\ on\ your\ first\ day|clog\ voucher\ benefit\ from\ your\ start\ date|clog\ voucher\ benefits\ from\ your\ start\ date|clog\ voucher\ benefit\ on\ your\ start\ date|clog\ voucher\ benefits\ on\ your\ start\ date|clog\ voucher\ benefit\ upon\ your\ start\ date|clog\ voucher\ benefits\ upon\ your\ start\ date|clog\ voucher\ benefit\ effective\ day\ one|clog\ voucher\ benefits\ effective\ day\ one|clog\ voucher\ benefit\ starting\ day\ 1|clog\ voucher\ benefits\ starting\ day\ 1|clog\ voucher\ benefit\ from\ the\ first\ day|clog\ voucher\ benefits\ from\ the\ first\ day|a\ clog\ voucher\ benefit\ effective\ immediately|the\ clog\ voucher\ benefit\ effective\ immediately|clog\-voucher\-benefit\ effective\ immediately|clog\-voucher\-benefits\ effective\ immediately|clog\ voucher\ benefit\ on\ request|clog\ voucher\ benefits\ on\ request|clog\ voucher\ benefit\ upon\ request|clog\ voucher\ benefits\ upon\ request|clog\ voucher\ benefit\ by\ request|clog\ voucher\ benefits\ by\ request|clog\ voucher\ benefit\ available\ on\ request|clog\ voucher\ benefits\ available\ on\ request|clog\ voucher\ benefit\ available\ upon\ request|clog\ voucher\ benefits\ available\ upon\ request|clog\ voucher\ benefit\ on\ demand|clog\ voucher\ benefits\ on\ demand|clog\ voucher\ benefit\ upon\ demand|clog\ voucher\ benefits\ upon\ demand|clog\ voucher\ benefit\ by\ demand|clog\ voucher\ benefits\ by\ demand|clog\ voucher\ benefit\ available\ on\ demand|clog\ voucher\ benefits\ available\ on\ demand|clog\ voucher\ benefit\ when\ requested|clog\ voucher\ benefits\ when\ requested|clog\ voucher\ benefit\ if\ requested|clog\ voucher\ benefits\ if\ requested|clog\ voucher\ benefit\ as\ requested|clog\ voucher\ benefits\ as\ requested|clog\ voucher\ benefit\ on\ application|clog\ voucher\ benefits\ on\ application|clog\ voucher\ benefit\ upon\ application|clog\ voucher\ benefits\ upon\ application|clog\ voucher\ benefit\ by\ application|clog\ voucher\ benefits\ by\ application|clog\ voucher\ benefit\ when\ you\ apply|clog\ voucher\ benefits\ when\ you\ apply|a\ clog\ voucher\ benefit\ on\ request|the\ clog\ voucher\ benefit\ on\ request|clog\-voucher\-benefit\ on\ request|clog\-voucher\-benefits\ on\ request|clog\ voucher\ benefit\ tax\-free|clog\ voucher\ benefits\ tax\-free|clog\ voucher\ benefit\ tax\ free|clog\ voucher\ benefits\ tax\ free|clog\ voucher\ benefit\ pre\-tax|clog\ voucher\ benefits\ pre\-tax|clog\ voucher\ benefit\ post\-tax|clog\ voucher\ benefits\ post\-tax|clog\ voucher\ benefit\ after\ tax|clog\ voucher\ benefits\ after\ tax|clog\ voucher\ benefit\ before\ tax|clog\ voucher\ benefits\ before\ tax|clog\ voucher\ benefit\ tax\ exempt|clog\ voucher\ benefits\ tax\ exempt|clog\ voucher\ benefit\ tax\-exempt|clog\ voucher\ benefits\ tax\-exempt|clog\ voucher\ benefit\ grossed\ up|clog\ voucher\ benefits\ grossed\ up|clog\ voucher\ benefit\ net\ of\ tax|clog\ voucher\ benefits\ net\ of\ tax|clog\ voucher\ benefit\ tax\ advantaged|clog\ voucher\ benefits\ tax\ advantaged|clog\ voucher\ benefit\ tax\-advantaged|clog\ voucher\ benefits\ tax\-advantaged|clog\ voucher\ benefit\ with\ tax\ relief|clog\ voucher\ benefits\ with\ tax\ relief|clog\ voucher\ benefit\ including\ tax\ relief|clog\ voucher\ benefits\ including\ tax\ relief|clog\ voucher\ benefit\ tax\ deductible|clog\ voucher\ benefits\ tax\ deductible|clog\ voucher\ benefit\ tax\-deductible|clog\ voucher\ benefits\ tax\-deductible|a\ clog\ voucher\ benefit\ tax\-free|the\ clog\ voucher\ benefit\ tax\-free|clog\-voucher\-benefit\ tax\-free|clog\-voucher\-benefits\ tax\-free|clog\ voucher\ benefit\ paid\ in\ cash|clog\ voucher\ benefits\ paid\ in\ cash|clog\ voucher\ benefit\ paid\ by\ card|clog\ voucher\ benefits\ paid\ by\ card|clog\ voucher\ benefit\ paid\ via\ payroll|clog\ voucher\ benefits\ paid\ via\ payroll|clog\ voucher\ benefit\ in\ cash|clog\ voucher\ benefits\ in\ cash|clog\ voucher\ benefit\ by\ cheque|clog\ voucher\ benefits\ by\ cheque|clog\ voucher\ benefit\ by\ check|clog\ voucher\ benefits\ by\ check|clog\ voucher\ benefit\ via\ bank\ transfer|clog\ voucher\ benefits\ via\ bank\ transfer|clog\ voucher\ benefit\ by\ bank\ transfer|clog\ voucher\ benefits\ by\ bank\ transfer|clog\ voucher\ benefit\ direct\ deposit|clog\ voucher\ benefits\ direct\ deposit|clog\ voucher\ benefit\ in\ advance|clog\ voucher\ benefits\ in\ advance|clog\ voucher\ benefit\ in\ arrears|clog\ voucher\ benefits\ in\ arrears|clog\ voucher\ benefit\ upfront|clog\ voucher\ benefits\ upfront|clog\ voucher\ benefit\ on\ payday|clog\ voucher\ benefits\ on\ payday|clog\ voucher\ benefit\ paid\ monthly|clog\ voucher\ benefits\ paid\ monthly|clog\ voucher\ benefit\ paid\ weekly|clog\ voucher\ benefits\ paid\ weekly|clog\ voucher\ benefit\ paid\ annually|clog\ voucher\ benefits\ paid\ annually|a\ clog\ voucher\ benefit\ paid\ in\ cash|the\ clog\ voucher\ benefit\ paid\ in\ cash|clog\-voucher\-benefit\ paid\ in\ cash|clog\-voucher\-benefits\ paid\ in\ cash|clog\ voucher\ benefit\ subject\ to\ approval|clog\ voucher\ benefits\ subject\ to\ approval|clog\ voucher\ benefit\ upon\ approval|clog\ voucher\ benefits\ upon\ approval|clog\ voucher\ benefit\ after\ approval|clog\ voucher\ benefits\ after\ approval|clog\ voucher\ benefit\ with\ manager\ approval|clog\ voucher\ benefits\ with\ manager\ approval|clog\ voucher\ benefit\ subject\ to\ eligibility|clog\ voucher\ benefits\ subject\ to\ eligibility|clog\ voucher\ benefit\ if\ eligible|clog\ voucher\ benefits\ if\ eligible|clog\ voucher\ benefit\ when\ eligible|clog\ voucher\ benefits\ when\ eligible|clog\ voucher\ benefit\ for\ eligible\ employees|clog\ voucher\ benefits\ for\ eligible\ employees|clog\ voucher\ benefit\ for\ eligible\ staff|clog\ voucher\ benefits\ for\ eligible\ staff|clog\ voucher\ benefit\ while\ supplies\ last|clog\ voucher\ benefits\ while\ supplies\ last|clog\ voucher\ benefit\ limited\ availability|clog\ voucher\ benefits\ limited\ availability|clog\ voucher\ benefit\ first\ come\ first\ served|clog\ voucher\ benefits\ first\ come\ first\ served|clog\ voucher\ benefit\ subject\ to\ change|clog\ voucher\ benefits\ subject\ to\ change|clog\ voucher\ benefit\ may\ change|clog\ voucher\ benefits\ may\ change|clog\ voucher\ benefit\ at\ company\ discretion|clog\ voucher\ benefits\ at\ company\ discretion|clog\ voucher\ benefit\ with\ approval|clog\ voucher\ benefits\ with\ approval|a\ clog\ voucher\ benefit\ subject\ to\ approval|the\ clog\ voucher\ benefit\ subject\ to\ approval|clog\-voucher\-benefit\ subject\ to\ approval|clog\-voucher\-benefits\ subject\ to\ approval|clog\ voucher\ benefit\ via\ payroll|clog\ voucher\ benefits\ via\ payroll|clog\ voucher\ benefit\ through\ payroll|clog\ voucher\ benefits\ through\ payroll|clog\ voucher\ benefit\ enrollment|clog\ voucher\ benefits\ enrollment|clog\ voucher\ benefit\ enrolment|clog\ voucher\ benefits\ enrolment|clog\ voucher\ benefit\ for\ households|clog\ voucher\ benefits\ for\ households|clog\ voucher\ benefit\ \(hybrid\)|clog\ voucher\ benefits\ \(hybrid\)|clog\ voucher\ benefits\ \(remote\)|clog\ voucher\ benefit\ \(onsite\)|clog\ voucher\ benefits\ \(onsite\)|clog\ voucher\ benefit\ payroll\ deduction|clog\ voucher\ benefits\ payroll\ deduction|competitive\ clog\ voucher\ benefit|competitive\ clog\ voucher\ benefits|a\ competitive\ clog\ voucher\ benefit|the\ competitive\ clog\ voucher\ benefit|clog\-voucher\-benefit\ via\ payroll|clog\-voucher\-benefits\ via\ payroll|clog\-voucher\-benefit\ enrollment|clog\-voucher\-benefits\ enrollment|competitive\ clog\-voucher\-benefit|competitive\ clog\-voucher\-benefits)[.!)]?$/.test(x));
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
