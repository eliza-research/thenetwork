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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:croquet\ ticket\ benefit|croquet\ ticket\ benefit\ program|croquet\ ticket\ provided\ benefit|croquet\ ticket\ allowance\ benefit|croquet\ ticket\ stipend\ benefit|croquet\ ticket\ coverage\ benefit|croquet\ ticket\ perk\ benefit\ program|croquet\ ticket\ access\ benefit\ program|croquet\ ticket\ benefit\ provided|employee\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\ program\ provided|croquet\ ticket\ benefits|croquet\ ticket\ benefit\ included|croquet\ ticket\ benefit\ package|includes\ croquet\ ticket\ benefit|free\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\-program|croquet\-ticket\ benefit\-program|croquet\ ticket\ benefit\ plan|croquet\ ticket\ benefit\ offered|croquet\ ticket\ benefits\ program|croquet\ ticket\-benefit|croquet\-ticket\ benefit|croquet\-ticket\-benefit|croquet\ ticket\-benefit\ program|croquet\ ticket\ benefits\ package|employee\ croquet\ ticket\ benefits|croquet\ ticket\ benefits\ included|croquet\-ticket\ benefits|croquet\ ticket\ benefits\ plan|croquet\ ticket\ benefits\ offered|includes\ croquet\ ticket\ benefits|free\ croquet\ ticket\ benefits|a\ croquet\ ticket\ benefit|the\ croquet\ ticket\ benefit|\(croquet\ ticket\ benefit\)|croquet\ ticket\ benefit\?|croquet\ ticket\ benefit:|croquet\ ticket\ benefits\ program\ provided|croquet–ticket\ benefit|a\ croquet\ ticket\ benefits|the\ croquet\ ticket\ benefits|free\ croquet\ ticket\ benefits\ program|includes\ croquet\ ticket\ benefit\ program|free\ croquet\ ticket\ benefit\ program|croquet\ ticket\ benefit\ available|croquet\ ticket\ benefits\ available|employee\ croquet\ ticket\ benefits\ program|our\ croquet\ ticket\ benefit|with\ croquet\ ticket\ benefit|croquet\ ticket–benefit|croquet\ ticket\ benefit\ for\ employees|croquet\ ticket\ benefits\ for\ employees|croquet\ ticket\ benefit\ for\ all\ employees|croquet\ ticket\ benefit\ for\ staff|croquet\ ticket\ benefits\ for\ staff|croquet\ ticket\ benefit\ for\ all\ staff|croquet\ ticket\ benefits\ for\ all\ staff|croquet—ticket\ benefit|croquet\ ticket—benefit|croquet—ticket\ benefits|croquet\ ticket—benefits|croquet–ticket\ benefits|croquet\ ticket–benefits|croquet\ ticket\-benefits|croquet\-ticket\-benefits|croquet\ ticket\-benefits\ program|croquet\-ticket\ benefits\ program|croquet\ ticket\ benefits\ for\ all\ employees|croquet\-ticket\ benefit\ program|croquet\-ticket\ benefit\ plan|croquet\-ticket\ benefits\ plan|croquet\ ticket\ benefit\ programs|croquet\ ticket\ benefits\ programs|croquet\ ticket\ benefits\-program|croquet–ticket\ benefit\ program|croquet—ticket\ benefit\ program|a\ croquet\ ticket\ benefit\ program|the\ croquet\ ticket\ benefit\ program|a\ croquet\ ticket\ benefits\ program|croquet–ticket–benefit|croquet–ticket–benefits|croquet—ticket—benefit|croquet\ ticket\ benefit\ for\ team|croquet\ ticket\ benefits\ for\ team|croquet\ ticket\ benefit\ for\ the\ team|croquet\ ticket\ benefits\ for\ the\ team|including\ croquet\ ticket\ benefit|including\ croquet\ ticket\ benefits|includes\ a\ croquet\ ticket\ benefit|includes\ the\ croquet\ ticket\ benefit|including\ a\ croquet\ ticket\ benefit|including\ the\ croquet\ ticket\ benefit|your\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\ packages|croquet\ ticket\ benefit\ plans|croquet\ ticket\ benefits\ packages|croquet\ ticket\ benefits\ plans|croquet\ ticket\ benefit\ for\ everyone|croquet\ ticket\ benefits\ for\ everyone|croquet\ ticket\ benefit\ for\ members|croquet\ ticket\ benefit\ for\ workers|croquet—ticket—benefits|croquet\ ticket\ benefit\ for\ team\ members|croquet\ ticket\ benefits\ for\ team\ members|croquet\ ticket\ benefit\ for\ colleagues|croquet\ ticket\ benefits\ for\ colleagues|croquet\ ticket\ benefit\ for\ teammates|croquet\ ticket\ benefits\ for\ teammates|croquet\ ticket\ benefits\ for\ workers|croquet\ ticket\ benefit\ for\ all\ workers|croquet\ ticket\ benefit\ for\ personnel|croquet\ ticket\ benefits\ for\ personnel|croquet\ ticket\ benefits\ for\ all\ workers|croquet\ ticket\ benefit\ for\ all\ teammates|croquet\ ticket\ benefit\ for\ all\ personnel|croquet\ ticket\ benefits\ for\ all\ members|croquet\ ticket\ benefit\ for\ all\ members|croquet\ ticket\ benefit\ program\ for\ employees|croquet\ ticket\ benefits\ program\ for\ employees|croquet\ ticket\ benefit\ plan\ for\ staff|croquet\ ticket\ benefits\ plan\ for\ staff|croquet\ ticket\ benefit\ program\ for\ staff|croquet\ ticket\ benefit\ plan\ for\ employees|croquet\ ticket\ benefits\ program\ for\ staff|croquet\ ticket\ benefits\ plan\ for\ employees|croquet\ ticket\ benefit\ for\ our\ staff|croquet\ ticket\ benefits\ for\ our\ staff|croquet\ ticket\ benefit\ for\ our\ team|croquet\ ticket\ benefits\ for\ our\ team|croquet\ ticket\ benefit\ for\ our\ employees|employee\ croquet\ ticket\ benefit\ program|employee\ croquet\ ticket\ benefit\ plan|employees\ croquet\ ticket\ benefit\ program|staff\ croquet\ ticket\ benefit\ program|monthly\ croquet\ ticket\ benefit|monthly\ croquet\ ticket\ benefits|monthly\ croquet\ ticket\ benefit\ program|monthly\ croquet\ ticket\ benefits\ program|monthly\ croquet\ ticket\ benefit\ plan|monthly\ croquet\ ticket\ benefits\ plan|free\ croquet\ ticket\ benefit\ plan|free\ croquet\ ticket\ benefits\ plan|croquet\ ticket\ benefit\ plan\ provided|croquet\ ticket\ benefits\ plan\ provided|croquet\ ticket\ benefit\ package\ provided|our\ croquet\ ticket\ benefits|croquet\-ticket\ benefit\ for\ staff|croquet\-ticket\ benefits\ for\ staff|croquet\-ticket\ benefit\ for\ employees|croquet\-ticket\ benefit\ for\ team|croquet\-ticket\ benefit\ for\ all\ employees|croquet\-ticket\ benefit\ for\ all\ staff|croquet\ ticket\ benefit\ for\ contractors|croquet\ ticket\ benefits\ for\ contractors|croquet\ ticket\ benefit\ scheme|croquet\ ticket\ benefits\ scheme|a\ croquet\-ticket\-benefit|a\ croquet\-ticket\ benefit|a\ croquet\ ticket\-benefit|the\ croquet\-ticket\-benefit|the\ croquet\-ticket\ benefits|the\ croquet\ ticket\-benefits|the\ croquet\-ticket\-benefits|croquet\-ticket\ benefits\ programs|croquet\-ticket\-benefits\ programs|croquet\ ticket\-benefits\ programs|annual\ croquet\ ticket\ benefit|annual\ croquet\ ticket\ benefits|annual\ croquet\ ticket\ benefit\ program|annual\ croquet\ ticket\ benefit\ plan|croquet\ ticket\ benefit\ for\ interns|croquet\ ticket\ benefits\ for\ interns|croquet\ ticket\ benefit\ program\ for\ interns|generous\ croquet\ ticket\ benefit|generous\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ for\ you|croquet\ ticket\ benefits\ for\ you|with\ a\ croquet\ ticket\ benefit|with\ a\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ program\ for\ team|croquet\ ticket\ benefits\ program\ for\ team|croquet\ ticket\ benefit\ plan\ for\ team|croquet\ ticket\ benefits\ plan\ for\ team|croquet\ ticket\ benefit\ program\ for\ the\ team|croquet\ ticket\ benefit\ plan\ for\ the\ team|croquet\ ticket\ benefit\ program\ for\ our\ team|croquet\ ticket\ benefit\ plan\ for\ our\ team|croquet\ ticket\ benefit\ package\ for\ team|croquet\ ticket\ benefits\ package\ for\ team|croquet\ ticket\ benefit\ programs\ for\ team|croquet\ ticket\ benefit\ plans\ for\ team|croquet\ ticket\ benefit\ for\ new\ hires|croquet\ ticket\ benefits\ for\ new\ hires|croquet\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ croquet\ ticket\ benefit|quarterly\ croquet\ ticket\ benefits|quarterly\ croquet\ ticket\ benefit\ program|quarterly\ croquet\ ticket\ benefit\ plan|croquet\ tickets\ benefit|croquet\ tickets\ benefits|croquet\ ticket\ benefit\ monthly|croquet\ ticket\ benefits\ monthly|wellness\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\.\.\.|croquet\ ticket\ benefit\ program\ for\ all\ employees|croquet\ ticket\ benefit\ plan\ for\ all\ staff|croquet\ ticket\ benefit\ package\ for\ employees|croquet\ ticket\ benefit\ program\ for\ contractors|croquet\ ticket\ benefit\ scheme\ for\ employees|croquet\ ticket\ benefit\ for\ all\ team\ members|croquet\ ticket\ benefit\ available\ for\ employees|croquet\ ticket\ benefit\ included\ for\ staff|croquet\ ticket\ benefit\ stipend|croquet\ ticket\ benefit\ of\ \$100|croquet\ ticket\ benefits\ program\ for\ all\ employees|croquet\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ croquet\ ticket\ benefit|free\ monthly\ croquet\ ticket\ benefits|monthly\ free\ croquet\ ticket\ benefit|free\ weekly\ croquet\ ticket\ benefit|free\ annual\ croquet\ ticket\ benefit|free\ quarterly\ croquet\ ticket\ benefit|weekly\ croquet\ ticket\ benefit|weekly\ croquet\ ticket\ benefits|daily\ croquet\ ticket\ benefit|daily\ croquet\ ticket\ benefits|generous\ croquet\ ticket\ benefit\ program|generous\ croquet\ ticket\ benefits\ program|generous\ croquet\ ticket\ benefit\ plan|generous\ croquet\ ticket\ benefit\ package|monthly\ croquet\ ticket\ benefit\ package|monthly\ croquet\ ticket\ benefits\ package|annual\ croquet\ ticket\ benefit\ package|quarterly\ croquet\ ticket\ benefit\ package|weekly\ croquet\ ticket\ benefit\ package|monthly\ croquet\ ticket\ stipend\ benefit|croquet\ ticket\ benefit\ entitlement|croquet\ ticket\ benefits\ entitlement|croquet\ ticket\ benefit\ offer|croquet\ ticket\ benefits\ offer|croquet\ ticket\ benefit\ perk|croquet\ ticket\ benefits\ perk|croquet\ ticket\ benefit\ available\ for\ staff|croquet\ ticket\ benefit\ \(included\)|croquet\ ticket\ benefits\ \(included\)|free\ croquet\ ticket\ benefit\ for\ staff|free\ croquet\ ticket\ benefits\ for\ staff|free\ croquet\ ticket\ benefit\ for\ employees|free\ croquet\ ticket\ benefits\ for\ employees|free\ croquet\ ticket\ benefit\ for\ team|free\ croquet\ ticket\ benefit\ for\ all\ staff|free\ croquet\ ticket\ benefit\ for\ our\ staff|free\ croquet\ ticket\ benefit\ for\ our\ team|our\ croquet\ ticket\ benefit\ program|our\ croquet\ ticket\ benefits\ program|our\ croquet\ ticket\ benefit\ plan|our\ croquet\ ticket\ benefits\ plan|our\ croquet\ ticket\ benefit\ package|our\ croquet\ ticket\ benefits\ package|your\ croquet\ ticket\ benefit\ program|your\ croquet\ ticket\ benefit\ plan|croquet\ ticket\ benefit\ for\ remote\ staff|croquet\ ticket\ benefits\ for\ remote\ staff|croquet\ ticket\ benefit\ for\ remote\ employees|croquet\ ticket\ benefits\ for\ remote\ employees|croquet\ ticket\ benefit\ for\ remote\ team|croquet\ ticket\ benefit\ for\ remote\ workers|croquet\ ticket\ benefit\ for\ remote\ team\ members|remote\ croquet\ ticket\ benefit|remote\ croquet\ ticket\ benefits|remote\ croquet\ ticket\ benefit\ program|croquet\ ticket\ benefit\ for\ hybrid\ staff|croquet\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\ for\ on\-site\ staff|staff\ croquet\ ticket\ benefit|staff\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ schemes|croquet\ ticket\ benefits\ schemes|croquet\ ticket\ benefit\ of\ \$50|croquet\ ticket\ benefits\ of\ \$50|croquet\ ticket\ benefit\ of\ \$25|croquet\ ticket\ benefit\ of\ \$200|monthly\ free\ croquet\ ticket\ benefits|free\ monthly\ croquet\ ticket\ benefit\ program|with\ croquet\ ticket\ benefits|with\ the\ croquet\ ticket\ benefit|with\ the\ croquet\ ticket\ benefits|our\ croquet\ ticket\ benefit\ for\ staff|our\ croquet\ ticket\ benefits\ for\ staff|our\ croquet\ ticket\ benefit\ for\ employees|our\ croquet\ ticket\ benefit\ for\ team|your\ croquet\ ticket\ benefit\ for\ staff|croquet\ ticket\ benefits\ provided|croquet\ ticket\ benefit\ provided\ for\ staff|weekly\ croquet\ ticket\ benefit\ program|weekly\ croquet\ ticket\ benefits\ program|weekly\ croquet\ ticket\ benefit\ plan|daily\ croquet\ ticket\ benefit\ program|croquet\ ticket\ benefit\ for\ part\-timers|croquet\ ticket\ benefits\ for\ part\-timers|croquet\ ticket\ benefit\ for\ part\-time\ staff|croquet\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ croquet\ ticket\ benefit|complimentary\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ for\ vendors|croquet\ ticket\ benefits\ for\ vendors|croquet\ ticket\ benefit\ onsite|croquet\ ticket\ benefits\ onsite|croquet\ ticket\ benefit\ on\-site|croquet\ ticket\ benefit\ for\ seasonal\ staff|croquet\ ticket\ benefits\ for\ seasonal\ staff|croquet\ ticket\ benefit\ for\ temporary\ staff|croquet\ ticket\ benefits\ for\ temporary\ staff|croquet\ ticket\ benefit\ for\ contract\ staff|croquet\ ticket\ benefits\ for\ contract\ staff|croquet\ ticket\ benefits\ for\ on\-site\ staff|croquet\ ticket\ benefits\ for\ on\-site\ employees|croquet\ ticket\ benefits\ for\ hybrid\ staff|croquet\ ticket\ benefits\ for\ hybrid\ employees|croquet\ ticket\ benefit\ for\ hybrid\ team|croquet\ ticket\ benefits\ for\ hybrid\ team|croquet\ ticket\ benefits\ for\ remote\ workers|croquet\ ticket\ benefit\ for\ on\-site\ team|croquet\ ticket\ benefits\ for\ on\-site\ team|croquet\ ticket\ benefit\ for\ on\-site\ workers|croquet\ ticket\ benefits\ for\ on\-site\ workers|croquet\ ticket\ benefit\ included\ for\ everyone|croquet\ ticket\ benefits\ included\ for\ everyone|croquet\ ticket\ benefit\ \(free\)|croquet\ ticket\ benefits\ \(free\)|croquet\ ticket\ benefit\ for\ seasonal\ employees|croquet\ ticket\ benefit\ for\ temporary\ employees|seasonal\ croquet\ ticket\ benefit|temporary\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\ for\ seasonal\ workers|croquet\ ticket\ benefits\ for\ seasonal\ workers|croquet\ ticket\ benefit\ for\ contract\ workers|croquet\ ticket\ benefits\ for\ contract\ workers|croquet\ ticket\ benefit\ for\ hybrid\ workers|croquet\ ticket\ benefits\ for\ hybrid\ workers|croquet\ ticket\ benefit\ options|croquet\ ticket\ benefits\ options|croquet\ ticket\ benefit\ option|croquet\ ticket\ benefit\ for\ volunteers|croquet\ ticket\ benefits\ for\ volunteers|croquet\ ticket\ benefits\?|croquet\ ticket\ benefits:|croquet\ ticket\ benefits\.|croquet\ ticket\ benefits!|croquet\ ticket\ benefits\)|croquet\ ticket\ benefit\ included\ for\ all|employees\ croquet\ ticket\ benefit|employees\ croquet\ ticket\ benefits|a\ croquet\ ticket\ benefit\ for\ employees|a\ croquet\ ticket\ benefit\ for\ staff|the\ croquet\ ticket\ benefit\ for\ employees|the\ croquet\ ticket\ benefit\ for\ staff|croquet\ ticket\ benefit\ for\ the\ whole\ team|croquet\ ticket\ benefits\ for\ the\ whole\ team|croquet\ ticket\ benefit\ for\ everybody|croquet\ ticket\ benefits\ for\ everybody|paid\ croquet\ ticket\ benefit|paid\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ reimbursement|croquet\ ticket\ benefits\ reimbursement|croquet\ ticket\ benefit\ for\ new\ staff|croquet\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ croquet\ ticket\ benefit|includes\ generous\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\ for\ new\ employees|croquet\ ticket\ benefits\ for\ new\ employees|croquet\ ticket\ benefit\ for\ all|croquet\ ticket\ benefits\ for\ all|croquet\ ticket\ benefit\ for\ the\ staff|croquet\ ticket\ benefits\ for\ the\ staff|croquet\ ticket\ benefit\ for\ the\ employees|croquet\ ticket\ benefits\ for\ the\ employees|croquet\ ticket\ benefit\ for\ people|croquet\ ticket\ benefits\ for\ people|croquet\ ticket\ benefit\ for\ the\ office|croquet\ ticket\ benefits\ for\ the\ office|offers\ croquet\ ticket\ benefit|offers\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ at\ no\ cost|croquet\ ticket\ benefits\ at\ no\ cost|croquet\ ticket\ benefit\ annually|croquet\ ticket\ benefits\ annually|croquet\ ticket\ benefit\ yearly|croquet\ ticket\ benefits\ yearly|croquet\ ticket\ benefit\ for\ staff\ members|croquet\ ticket\ benefits\ for\ staff\ members|croquet\ ticket\ benefit\ of\ \$75|croquet\ ticket\ benefit\ of\ \$150|croquet\ ticket\ benefit\ of\ \$1000|yearly\ croquet\ ticket\ benefit|yearly\ croquet\ ticket\ benefits|we\ offer\ a\ croquet\ ticket\ benefit|we\ offer\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\ applies|croquet\ ticket\ benefits\ apply|croquet\ ticket\ benefit\ eligibility|croquet\ ticket\ benefits\ eligibility|croquet\ ticket\ benefit\ for\ freelancers|croquet\ ticket\ benefits\ for\ freelancers|croquet\ ticket\ benefit\ for\ gig\ workers|croquet\ ticket\ benefit\ for\ shift\ workers|croquet\ ticket\ benefit\ for\ night\ staff|croquet\ ticket\ benefit\ for\ weekend\ staff|croquet\ ticket\ benefit\ for\ hourly\ staff|croquet\ ticket\ benefit\ for\ managers|croquet\ ticket\ benefit\ for\ directors|croquet\ ticket\ benefit\ for\ drivers|croquet\ ticket\ benefit\ for\ nurses|croquet\ ticket\ benefit\ for\ trainees|croquet\ ticket\ benefit\ for\ part\-time\ workers|croquet\ ticket\ benefits\ for\ part\-time\ workers|croquet\ ticket\ benefit\ for\ full\-time\ workers|croquet\ ticket\ benefits\ for\ full\-time\ workers|croquet\ ticket\ benefit\ for\ our\ contractors|croquet\ ticket\ benefits\ for\ our\ contractors|croquet\ ticket\ benefit\ of\ \$250|croquet\ ticket\ benefit\ of\ \$300|croquet\ ticket\ benefit\ worth\ \$100|croquet\ ticket\ benefit\ worth\ \$500|croquet\ ticket\ benefit\ up\ to\ \$100|croquet\ ticket\ benefits\ up\ to\ \$100|croquet\ ticket\ benefit\ \(monthly\)|croquet\ ticket\ benefits\ \(monthly\)|croquet\ ticket\ benefit\ \(remote\)|croquet\ ticket\ benefit\ \(for\ employees\)|croquet\ ticket\ benefit\ subsidy|croquet\ ticket\ benefit\ discount|croquet\ ticket\ benefit\ voucher|subsidized\ croquet\ ticket\ benefit|subsidized\ croquet\ ticket\ benefits|company\ croquet\ ticket\ benefit|company\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ –\ program|croquet\ ticket\ benefit\ –\ included|croquet\ ticket\ benefit!!|croquet\ ticket\ benefits!!|croquet\ ticket\ benefit!\?|croquet\ ticket\ benefit\ for\ students|croquet\ ticket\ benefits\ for\ students|croquet\ ticket\ benefit\ for\ learners|croquet\ ticket\ benefits\ for\ learners|croquet\ ticket\ benefit\ for\ pupils|croquet\ ticket\ benefit\ for\ teachers|croquet\ ticket\ benefit\ for\ parents|croquet\ ticket\ benefit\ for\ graduates|croquet\ ticket\ benefit\ for\ alumni|croquet\ ticket\ benefit\ for\ a\ student|student\ croquet\ ticket\ benefit|student\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ credit|croquet\ ticket\ benefits\ credit|croquet\ ticket\ benefit\ credits|croquet\ ticket\ benefit\ worth\ \$250|croquet\ ticket\ benefits\ worth\ \$250|croquet\ ticket\ benefit\ worth\ \$50|croquet\ ticket\ benefit\ worth\ \$200|croquet\ ticket\ benefit\ worth\ \$75|croquet\ ticket\ benefit\ worth\ \$150|croquet\ ticket\ benefit\ of\ \$500|croquet\ ticket\ benefits\ of\ \$500|croquet\ ticket\ benefit\ up\ to\ \$250|croquet\ ticket\ benefits\ up\ to\ \$250|croquet\ ticket\ benefit\ allowance|croquet\ ticket\ benefits\ allowance|croquet\ ticket\ benefit\ cashback|croquet\ ticket\ benefit\ rebate|croquet\ ticket\ benefit\ refund|croquet\ ticket\ benefit\-programs|croquet\ ticket\ benefits\-programs|croquet\ ticket\ benefit\-plans|croquet\ ticket\ benefit\-packages|croquet\ ticket\ benefit–program|croquet\ ticket\ benefit–programs|croquet\ ticket\ benefit–plan|croquet\ ticket\ benefit–plans|croquet\ ticket\ benefit–package|croquet\ ticket\ benefit–packages|croquet\ ticket\ benefits–program|croquet\ ticket\ benefits–programs|croquet\ ticket\ benefit—program|croquet\ ticket\ benefit—programs|croquet\ ticket\ benefit—plan|croquet\ ticket\ benefit—package|croquet\ ticket\ benefit\ \(staff\)|croquet\ ticket\ benefits\ \(staff\)|croquet\ ticket\ benefit\ \(employees\)|croquet\ ticket\ benefit\ \(team\)|croquet\ ticket\ benefit\ \(all\ staff\)|croquet\ ticket\ benefit\ \(everyone\)|croquet\ ticket\ benefit\ \(for\ staff\)|no\ croquet\ ticket\ benefit|no\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ policy|croquet\ ticket\ benefits\ policy|croquet\ ticket\ benefit\ policies|croquet\ ticket\ benefits–plan|croquet\ ticket\ benefits–plans|croquet\ ticket\ benefits–package|croquet\ ticket\ benefits–packages|croquet\ ticket\ benefits—program|croquet\ ticket\ benefits—programs|croquet\ ticket\ benefits—plan|croquet\ ticket\ benefits—plans|croquet\ ticket\ benefits—package|croquet\ ticket\ benefits—packages|croquet\ ticket\ benefit—plans|croquet\ ticket\ benefit—packages|croquet\ ticket\ benefit\-perk|croquet\ ticket\ benefit\-perks|croquet\ ticket\ benefits\-perk|croquet\ ticket\ benefit\-scheme|croquet\ ticket\ benefit\-schemes|croquet\ ticket\ benefit\-option|croquet\ ticket\ benefit\-options|croquet\ ticket\ benefit\-policy|croquet\ ticket\ benefit\-policies|croquet\ ticket\ benefit\-entitlement|croquet\ ticket\ benefit\-reimbursement|croquet\ ticket\ benefit\-stipend|croquet\ ticket\ benefit\-allowance|a\ croquet\ ticket\ benefit\ plan|a\ croquet\ ticket\ benefit\ plans|a\ croquet\ ticket\ benefit\ package|a\ croquet\ ticket\ benefit\ packages|a\ croquet\ ticket\ benefits\ plan|a\ croquet\ ticket\ benefits\ package|a\ croquet\ ticket\ benefit\ perk|a\ croquet\ ticket\ benefit\ scheme|a\ croquet\ ticket\ benefit\ policy|the\ croquet\ ticket\ benefit\ plan|the\ croquet\ ticket\ benefit\ package|the\ croquet\ ticket\ benefits\ plan|the\ croquet\ ticket\ benefits\ package|the\ croquet\ ticket\ benefit\ perk|the\ croquet\ ticket\ benefit\ scheme|croquet\ ticket\ benefit\ today|croquet\ ticket\ benefits\ today|croquet\ ticket\ benefit\ now|croquet\ ticket\ benefits\ now|croquet\ ticket\ benefit\ plan\ today|croquet\ ticket\ benefit\ program\ today|croquet\ ticket\ benefit\ of\ \$400|croquet\ ticket\ benefits\ of\ \$400|croquet\ ticket\ benefit\ worth\ \$400|croquet\ ticket\ benefits\ worth\ \$400|croquet\ ticket\ benefit\ up\ to\ \$400|croquet\ ticket\ benefits\ up\ to\ \$400|croquet\ ticket\ benefit\ of\ \$600|croquet\ ticket\ benefits\ of\ \$600|croquet\ ticket\ benefit\ worth\ \$600|croquet\ ticket\ benefits\ worth\ \$600|croquet\ ticket\ benefit\ up\ to\ \$600|croquet\ ticket\ benefits\ up\ to\ \$600|croquet\ ticket\ benefit\ of\ \$800|croquet\ ticket\ benefits\ of\ \$800|croquet\ ticket\ benefit\ worth\ \$800|croquet\ ticket\ benefits\ worth\ \$800|croquet\ ticket\ benefit\ up\ to\ \$800|croquet\ ticket\ benefits\ up\ to\ \$800|croquet\ ticket\ benefit\ for\ dads|croquet\ ticket\ benefits\ for\ dads|croquet\ ticket\ benefit\ for\ fathers|croquet\ ticket\ benefits\ for\ fathers|croquet\ ticket\ benefits\ for\ parents|croquet\ ticket\ benefit\ for\ crew|croquet\ ticket\ benefits\ for\ crew|croquet\ ticket\ benefit\ for\ aides|croquet\ ticket\ benefits\ for\ aides|croquet\ ticket\ benefit\ for\ temps|croquet\ ticket\ benefits\ for\ temps|croquet\ ticket\ benefit\ for\ helpers|croquet\ ticket\ benefits\ for\ helpers|croquet\ ticket\ benefit\ for\ apprentices|croquet\ ticket\ benefits\ for\ apprentices|croquet\ ticket\ benefit\ for\ applicants|croquet\ ticket\ benefits\ for\ applicants|croquet\ ticket\ benefit\ for\ candidates|croquet\ ticket\ benefits\ for\ candidates|croquet\ ticket\ benefit\ for\ executives|croquet\ ticket\ benefits\ for\ executives|croquet\ ticket\ benefit\ bonus|croquet\ ticket\ benefits\ bonus|croquet\ ticket\ benefit\ grant|croquet\ ticket\ benefits\ grant|croquet\ ticket\ benefit\ points|croquet\ ticket\ benefits\ points|croquet\ ticket\ benefit\ reward|croquet\ ticket\ benefits\ reward|croquet\ ticket\ benefit\ coverage|croquet\ ticket\ benefits\ coverage|croquet\ ticket\ benefit\ fund|croquet\ ticket\ benefits\ fund|croquet\ ticket\ benefit\ support|croquet\ ticket\ benefits\ support|additional\ croquet\ ticket\ benefit|additional\ croquet\ ticket\ benefits|extra\ croquet\ ticket\ benefit|extra\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ \$400|croquet\ ticket\ benefits\ \$400|croquet\ ticket\ benefit\ \$600|croquet\ ticket\ benefits\ \$600|croquet\ ticket\ benefit\ \$800|croquet\ ticket\ benefits\ \$800|croquet\ ticket\ benefit\ \$900|croquet\ ticket\ benefits\ \$900|croquet\ ticket\ benefit\ of\ \$900|croquet\ ticket\ benefits\ of\ \$900|croquet\ ticket\ benefit\ worth\ \$900|croquet\ ticket\ benefits\ worth\ \$900|croquet\ ticket\ benefit\ up\ to\ \$900|croquet\ ticket\ benefits\ up\ to\ \$900|croquet\ ticket\ benefit\ for\ moms|croquet\ ticket\ benefits\ for\ moms|croquet\ ticket\ benefit\ for\ mothers|croquet\ ticket\ benefits\ for\ mothers|croquet\ ticket\ benefit\ for\ kids|croquet\ ticket\ benefits\ for\ kids|croquet\ ticket\ benefit\ for\ children|croquet\ ticket\ benefits\ for\ children|croquet\ ticket\ benefit\ for\ seniors|croquet\ ticket\ benefits\ for\ seniors|croquet\ ticket\ benefit\ for\ retirees|croquet\ ticket\ benefits\ for\ retirees|croquet\ ticket\ benefit\ for\ veterans|croquet\ ticket\ benefits\ for\ veterans|croquet\ ticket\ benefit\ for\ spouses|croquet\ ticket\ benefits\ for\ spouses|croquet\ ticket\ benefit\ for\ partners|croquet\ ticket\ benefits\ for\ partners|croquet\ ticket\ benefit\ for\ families|croquet\ ticket\ benefits\ for\ families|croquet\ ticket\ benefit\ for\ dependents|croquet\ ticket\ benefits\ for\ dependents|croquet\ ticket\ benefit\ card|croquet\ ticket\ benefits\ card|croquet\ ticket\ benefit\ pass|croquet\ ticket\ benefits\ pass|croquet\ ticket\ benefit\ access|croquet\ ticket\ benefits\ access|croquet\ ticket\ benefit\ entry|croquet\ ticket\ benefits\ entry|croquet\ ticket\ benefit\ \$1000|croquet\ ticket\ benefits\ \$1000|croquet\ ticket\ benefit\ worth\ \$1000|croquet\ ticket\ benefits\ worth\ \$1000|croquet\ ticket\ benefit\ up\ to\ \$1000|croquet\ ticket\ benefits\ up\ to\ \$1000|croquet\ ticket\ benefit\ \$125|croquet\ ticket\ benefits\ \$125|croquet\ ticket\ benefit\ \$175|croquet\ ticket\ benefits\ \$175|croquet\ ticket\ benefit\ for\ grandparents|croquet\ ticket\ benefits\ for\ grandparents|croquet\ ticket\ benefit\ for\ toddlers|croquet\ ticket\ benefits\ for\ toddlers|croquet\ ticket\ benefit\ for\ infants|croquet\ ticket\ benefits\ for\ infants|croquet\ ticket\ benefit\ for\ babies|croquet\ ticket\ benefits\ for\ babies|croquet\ ticket\ benefit\ for\ teens|croquet\ ticket\ benefits\ for\ teens|croquet\ ticket\ benefit\ for\ teenagers|croquet\ ticket\ benefits\ for\ teenagers|croquet\ ticket\ benefit\ for\ adults|croquet\ ticket\ benefits\ for\ adults|croquet\ ticket\ benefit\ for\ women|croquet\ ticket\ benefits\ for\ women|croquet\ ticket\ benefit\ for\ men|croquet\ ticket\ benefits\ for\ men|croquet\ ticket\ benefit\ for\ girls|croquet\ ticket\ benefits\ for\ girls|croquet\ ticket\ benefit\ for\ boys|croquet\ ticket\ benefits\ for\ boys|croquet\ ticket\ benefit\ ticket|croquet\ ticket\ benefits\ ticket|croquet\ ticket\ benefits\ voucher|croquet\ ticket\ benefit\ membership|croquet\ ticket\ benefits\ membership|croquet\ ticket\ benefit\ subscription|croquet\ ticket\ benefits\ subscription|croquet\ ticket\ benefit\ \$1500|croquet\ ticket\ benefits\ \$1500|croquet\ ticket\ benefit\ worth\ \$1500|croquet\ ticket\ benefits\ worth\ \$1500|croquet\ ticket\ benefit\ up\ to\ \$1500|croquet\ ticket\ benefits\ up\ to\ \$1500|croquet\ ticket\ benefit\ \$225|croquet\ ticket\ benefits\ \$225|croquet\ ticket\ benefit\ \$275|croquet\ ticket\ benefits\ \$275|croquet\ ticket\ benefit\ is\ included|croquet\ ticket\ benefits\ are\ included|croquet\ ticket\ benefit\ is\ provided|croquet\ ticket\ benefits\ are\ provided|croquet\ ticket\ benefit\ \-\ included|croquet\ ticket\ benefits\ \-\ included|croquet\ ticket\ benefit\ \-\ provided|croquet\ ticket\ benefits\ \-\ provided|a\ monthly\ croquet\ ticket\ benefit|a\ monthly\ croquet\ ticket\ benefits|the\ monthly\ croquet\ ticket\ benefit|croquet\ ticket\ benefit\ per\ month|croquet\ ticket\ benefits\ per\ month|croquet\ ticket\ benefit\ per\ year|croquet\ ticket\ benefits\ per\ year|croquet\ ticket\ benefit\ \(worth\ \$100\)|croquet\ ticket\ benefits\ \(worth\ \$100\)|croquet\ ticket\ benefit\ \&\ more|croquet\ ticket\ benefits\ \&\ more|croquet\ ticket\ benefit\ from\ day\ one|croquet\ ticket\ benefits\ from\ day\ one|croquet\ ticket\ benefit\ for\ every\ employee|croquet\ ticket\ benefits\ for\ every\ employee|croquet\ ticket\ benefit\ for\ each\ employee|croquet\ ticket\ benefits\ for\ each\ employee|croquet\ ticket\ benefit\ for\ every\ worker|croquet\ ticket\ benefits\ for\ every\ worker|croquet\ ticket\ benefit\ for\ each\ worker|croquet\ ticket\ benefits\ for\ each\ worker|croquet\ ticket\ benefit\ for\ employee|croquet\ ticket\ benefits\ for\ employee|croquet\ ticket\ benefit\ for\ worker|croquet\ ticket\ benefits\ for\ worker|croquet\ ticket\ benefit\ for\ all\ the\ staff|croquet\ ticket\ benefits\ for\ all\ the\ staff|croquet\ ticket\ benefit\ for\ all\ the\ employees|croquet\ ticket\ benefits\ for\ all\ the\ employees|croquet\ ticket\ benefit\ perks|croquet\ ticket\ benefits\ perks|croquet\ ticket\ benefit\ weekly|croquet\ ticket\ benefits\ weekly|croquet\ ticket\ benefit\ \$700|croquet\ ticket\ benefits\ \$700|croquet\ ticket\ benefit\ \$500|croquet\ ticket\ benefits\ \$500|croquet\ ticket\ benefit\ worth\ \$950|croquet\ ticket\ benefits\ worth\ \$950|croquet\ ticket\ benefit\ worth\ \$700|croquet\ ticket\ benefits\ worth\ \$700|croquet\ ticket\ benefit\ up\ to\ \$700|croquet\ ticket\ benefits\ up\ to\ \$700|croquet\ ticket\ benefit\ for\ sons|croquet\ ticket\ benefits\ for\ sons|croquet\ ticket\ benefit\ for\ daughters|croquet\ ticket\ benefits\ for\ daughters|croquet\ ticket\ benefit\ for\ siblings|croquet\ ticket\ benefits\ for\ siblings|croquet\ ticket\ benefit\ for\ brothers|croquet\ ticket\ benefits\ for\ brothers|croquet\ ticket\ benefit\ for\ sisters|croquet\ ticket\ benefits\ for\ sisters|croquet\ ticket\ benefit\ for\ husbands|croquet\ ticket\ benefits\ for\ husbands|croquet\ ticket\ benefit\ for\ wives|croquet\ ticket\ benefits\ for\ wives|croquet\ ticket\ benefit\ for\ grandchildren|croquet\ ticket\ benefits\ for\ grandchildren|croquet\ ticket\ benefit\ for\ nieces|croquet\ ticket\ benefits\ for\ nieces|croquet\ ticket\ benefit\ for\ nephews|croquet\ ticket\ benefits\ for\ nephews|croquet\ ticket\ benefit\ for\ uncles|croquet\ ticket\ benefits\ for\ uncles|croquet\ ticket\ benefit\ for\ aunts|croquet\ ticket\ benefits\ for\ aunts|croquet\ ticket\ benefit\ for\ cousins|croquet\ ticket\ benefits\ for\ cousins|croquet\ ticket\ benefit\ wallet|croquet\ ticket\ benefits\ wallet|croquet\ ticket\ benefit\ gift|croquet\ ticket\ benefits\ gift|croquet\ ticket\ benefit\ coupon|croquet\ ticket\ benefits\ coupon|croquet\ ticket\ benefit\ deal|croquet\ ticket\ benefits\ deal|croquet\ ticket\ benefit\ credit\ card|croquet\ ticket\ benefits\ credit\ card|croquet\ ticket\ benefit\ gift\ card|croquet\ ticket\ benefits\ gift\ card|croquet\ ticket\ benefit\ \$2000|croquet\ ticket\ benefits\ \$2000|croquet\ ticket\ benefit\ worth\ \$2000|croquet\ ticket\ benefits\ worth\ \$2000|croquet\ ticket\ benefit\ up\ to\ \$2000|croquet\ ticket\ benefits\ up\ to\ \$2000|croquet\ ticket\ benefit\ \$325|croquet\ ticket\ benefits\ \$325|croquet\ ticket\ benefit\ \$375|croquet\ ticket\ benefits\ \$375|croquet\ ticket\ benefit…|croquet\ ticket\ benefits…|croquet\ ticket\ benefit\ …|croquet\ ticket\ benefits\ …|croquet\ ticket\ benefit\-|croquet\ ticket\ benefits\-|croquet\ ticket\ benefit\ \-|croquet\ ticket\ benefits\ \-|croquet\ ticket\ benefit–|croquet\ ticket\ benefits–|croquet\ ticket\ benefit—|croquet\ ticket\ benefits—|croquet\ ticket\ benefit\ wallet\ for\ employees|croquet\ ticket\ benefits\ wallet\ for\ employees|croquet\ ticket\ benefit\ wallet\ for\ staff|croquet\ ticket\ benefits\ wallet\ for\ staff|croquet\ ticket\ benefit\ for\ in\-laws|croquet\ ticket\ benefits\ for\ in\-laws|croquet\ ticket\ benefit\ for\ stepchildren|croquet\ ticket\ benefits\ for\ stepchildren|croquet\ ticket\ benefit\ for\ stepkids|croquet\ ticket\ benefits\ for\ stepkids|croquet\ ticket\ benefit\ for\ foster\ children|croquet\ ticket\ benefits\ for\ foster\ children|croquet\ ticket\ benefit\ for\ adopted\ children|croquet\ ticket\ benefits\ for\ adopted\ children|croquet\ ticket\ benefit\ for\ godchildren|croquet\ ticket\ benefits\ for\ godchildren|croquet\ ticket\ benefit\ for\ grandsons|croquet\ ticket\ benefits\ for\ grandsons|croquet\ ticket\ benefit\ for\ granddaughters|croquet\ ticket\ benefits\ for\ granddaughters|croquet\ ticket\ benefit\ for\ great\-grandchildren|croquet\ ticket\ benefits\ for\ great\-grandchildren|croquet\ ticket\ benefit\ for\ parents\-in\-law|croquet\ ticket\ benefits\ for\ parents\-in\-law|croquet\ ticket\ benefit\ for\ mothers\-in\-law|croquet\ ticket\ benefits\ for\ mothers\-in\-law|croquet\ ticket\ benefit\ for\ fathers\-in\-law|croquet\ ticket\ benefits\ for\ fathers\-in\-law|croquet\ ticket\ benefit\ for\ sisters\-in\-law|croquet\ ticket\ benefits\ for\ sisters\-in\-law|croquet\ ticket\ benefit\ for\ brothers\-in\-law|croquet\ ticket\ benefits\ for\ brothers\-in\-law|croquet\ ticket\ benefit\ check|croquet\ ticket\ benefits\ check|croquet\ ticket\ benefit\ payout|croquet\ ticket\ benefits\ payout|croquet\ ticket\ benefit\ app|croquet\ ticket\ benefits\ app|croquet\ ticket\ benefit\ portal|croquet\ ticket\ benefits\ portal|croquet\ ticket\ benefit\ account|croquet\ ticket\ benefits\ account|croquet\ ticket\ benefit\ balance|croquet\ ticket\ benefits\ balance|croquet\ ticket\ benefit\ \$2500|croquet\ ticket\ benefits\ \$2500|croquet\ ticket\ benefit\ worth\ \$2500|croquet\ ticket\ benefits\ worth\ \$2500|croquet\ ticket\ benefit\ up\ to\ \$2500|croquet\ ticket\ benefits\ up\ to\ \$2500|croquet\ ticket\ benefit\ \$100|croquet\ ticket\ benefits\ \$100|croquet\ ticket\ benefit\ \$425|croquet\ ticket\ benefits\ \$425|croquet\ ticket\ benefit\ \$475|croquet\ ticket\ benefits\ \$475|croquet\ ticket\ benefit\ each\ month|croquet\ ticket\ benefits\ each\ month|croquet\ ticket\ benefit\ every\ month|croquet\ ticket\ benefits\ every\ month|croquet\ ticket\ benefit\ each\ year|croquet\ ticket\ benefits\ each\ year|croquet\ ticket\ benefit\ every\ year|croquet\ ticket\ benefits\ every\ year|croquet\ ticket\ benefit\ each\ week|croquet\ ticket\ benefits\ each\ week|croquet\ ticket\ benefit\ every\ week|croquet\ ticket\ benefits\ every\ week|croquet\ ticket\ benefit\ each\ day|croquet\ ticket\ benefits\ each\ day|croquet\ ticket\ benefit\ every\ day|croquet\ ticket\ benefits\ every\ day|croquet\ ticket\ benefit\ per\ week|croquet\ ticket\ benefits\ per\ week|croquet\ ticket\ benefit\ per\ day|croquet\ ticket\ benefits\ per\ day|croquet\ ticket\ benefit;|croquet\ ticket\ benefits;|croquet\ ticket\ benefit,|croquet\ ticket\ benefits,|croquet\ ticket\ benefit\ check\ for\ employees|croquet\ ticket\ benefits\ check\ for\ employees|croquet\ ticket\ benefit\ account\ for\ staff|croquet\ ticket\ benefits\ account\ for\ staff|free\ croquet\ ticket\ benefits\ for\ all\ staff|free\ croquet\ ticket\ benefit\ for\ all\ employees|free\ croquet\ ticket\ benefits\ for\ all\ employees|free\ croquet\ ticket\ benefits\ for\ team|free\ croquet\ ticket\ benefit\ for\ volunteers|free\ croquet\ ticket\ benefits\ for\ volunteers|free\ croquet\ ticket\ benefit\ for\ workers|free\ croquet\ ticket\ benefits\ for\ workers|free\ croquet\ ticket\ benefit\ for\ everyone|free\ croquet\ ticket\ benefits\ for\ everyone|free\ croquet\ ticket\ benefit\ for\ team\ members|free\ croquet\ ticket\ benefits\ for\ team\ members|free\ croquet\ ticket\ benefit\ for\ colleagues|free\ croquet\ ticket\ benefits\ for\ colleagues|includes\ croquet\ ticket\ benefit\ for\ staff|includes\ croquet\ ticket\ benefits\ for\ staff|includes\ croquet\ ticket\ benefit\ for\ employees|includes\ croquet\ ticket\ benefits\ for\ employees|includes\ croquet\ ticket\ benefit\ for\ all\ staff|includes\ croquet\ ticket\ benefits\ for\ all\ staff|includes\ croquet\ ticket\ benefit\ for\ all\ employees|includes\ croquet\ ticket\ benefits\ for\ all\ employees|includes\ croquet\ ticket\ benefit\ for\ team|includes\ croquet\ ticket\ benefits\ for\ team|includes\ croquet\ ticket\ benefit\ for\ volunteers|includes\ croquet\ ticket\ benefits\ for\ volunteers|includes\ croquet\ ticket\ benefit\ for\ workers|includes\ croquet\ ticket\ benefits\ for\ workers|includes\ croquet\ ticket\ benefit\ for\ everyone|includes\ croquet\ ticket\ benefits\ for\ everyone|includes\ croquet\ ticket\ benefit\ for\ team\ members|includes\ croquet\ ticket\ benefits\ for\ team\ members|includes\ croquet\ ticket\ benefit\ for\ colleagues|includes\ croquet\ ticket\ benefits\ for\ colleagues|with\ croquet\ ticket\ benefit\ for\ staff|with\ croquet\ ticket\ benefits\ for\ staff|with\ croquet\ ticket\ benefit\ for\ employees|with\ croquet\ ticket\ benefits\ for\ employees|with\ croquet\ ticket\ benefit\ for\ all\ staff|with\ croquet\ ticket\ benefits\ for\ all\ staff|with\ croquet\ ticket\ benefit\ for\ all\ employees|with\ croquet\ ticket\ benefits\ for\ all\ employees|with\ croquet\ ticket\ benefit\ for\ team|with\ croquet\ ticket\ benefits\ for\ team|with\ croquet\ ticket\ benefit\ for\ volunteers|with\ croquet\ ticket\ benefits\ for\ volunteers|with\ croquet\ ticket\ benefit\ for\ workers|with\ croquet\ ticket\ benefits\ for\ workers|with\ croquet\ ticket\ benefit\ for\ everyone|with\ croquet\ ticket\ benefits\ for\ everyone|with\ croquet\ ticket\ benefit\ for\ team\ members|with\ croquet\ ticket\ benefits\ for\ team\ members|with\ croquet\ ticket\ benefit\ for\ colleagues|with\ croquet\ ticket\ benefits\ for\ colleagues|our\ croquet\ ticket\ benefits\ for\ employees|our\ croquet\ ticket\ benefit\ for\ all\ staff|our\ croquet\ ticket\ benefits\ for\ all\ staff|our\ croquet\ ticket\ benefit\ for\ all\ employees|our\ croquet\ ticket\ benefits\ for\ all\ employees|our\ croquet\ ticket\ benefits\ for\ team|our\ croquet\ ticket\ benefit\ for\ volunteers|our\ croquet\ ticket\ benefits\ for\ volunteers|our\ croquet\ ticket\ benefit\ for\ workers|our\ croquet\ ticket\ benefits\ for\ workers|our\ croquet\ ticket\ benefit\ for\ everyone|our\ croquet\ ticket\ benefits\ for\ everyone|our\ croquet\ ticket\ benefit\ for\ team\ members|our\ croquet\ ticket\ benefits\ for\ team\ members|our\ croquet\ ticket\ benefit\ for\ colleagues|our\ croquet\ ticket\ benefits\ for\ colleagues|your\ croquet\ ticket\ benefits\ for\ staff|your\ croquet\ ticket\ benefit\ for\ employees|your\ croquet\ ticket\ benefits\ for\ employees|your\ croquet\ ticket\ benefit\ for\ all\ staff|your\ croquet\ ticket\ benefits\ for\ all\ staff|your\ croquet\ ticket\ benefit\ for\ all\ employees|your\ croquet\ ticket\ benefits\ for\ all\ employees|your\ croquet\ ticket\ benefit\ for\ team|your\ croquet\ ticket\ benefits\ for\ team|your\ croquet\ ticket\ benefit\ for\ volunteers|your\ croquet\ ticket\ benefits\ for\ volunteers|your\ croquet\ ticket\ benefit\ for\ workers|your\ croquet\ ticket\ benefits\ for\ workers|your\ croquet\ ticket\ benefit\ for\ everyone|your\ croquet\ ticket\ benefits\ for\ everyone|your\ croquet\ ticket\ benefit\ for\ team\ members|your\ croquet\ ticket\ benefits\ for\ team\ members|your\ croquet\ ticket\ benefit\ for\ colleagues|your\ croquet\ ticket\ benefits\ for\ colleagues|croquet\ ticket\ benefit\ for\ widows|croquet\ ticket\ benefits\ for\ widows|croquet\ ticket\ benefit\ for\ widowers|croquet\ ticket\ benefits\ for\ widowers|croquet\ ticket\ benefit\ for\ orphans|croquet\ ticket\ benefits\ for\ orphans|croquet\ ticket\ benefit\ for\ foster\ parents|croquet\ ticket\ benefits\ for\ foster\ parents|croquet\ ticket\ benefit\ for\ single\ parents|croquet\ ticket\ benefits\ for\ single\ parents|croquet\ ticket\ benefit\ for\ new\ parents|croquet\ ticket\ benefits\ for\ new\ parents|croquet\ ticket\ benefit\ for\ expecting\ mothers|croquet\ ticket\ benefits\ for\ expecting\ mothers|croquet\ ticket\ benefit\ for\ pregnant\ women|croquet\ ticket\ benefits\ for\ pregnant\ women|croquet\ ticket\ benefit\ helpline|croquet\ ticket\ benefits\ helpline|croquet\ ticket\ benefit\ hotline|croquet\ ticket\ benefits\ hotline|croquet\ ticket\ benefit\ center|croquet\ ticket\ benefits\ center|croquet\ ticket\ benefit\ centre|croquet\ ticket\ benefits\ centre|croquet\ ticket\ benefit\ office|croquet\ ticket\ benefits\ office|croquet\ ticket\ benefit\ desk|croquet\ ticket\ benefits\ desk|croquet\ ticket\ benefit\ line|croquet\ ticket\ benefits\ line|croquet\ ticket\ benefit\ \$3000|croquet\ ticket\ benefits\ \$3000|croquet\ ticket\ benefit\ worth\ \$3000|croquet\ ticket\ benefits\ worth\ \$3000|croquet\ ticket\ benefit\ up\ to\ \$3000|croquet\ ticket\ benefits\ up\ to\ \$3000|croquet\ ticket\ benefit\ \$525|croquet\ ticket\ benefits\ \$525|croquet\ ticket\ benefit\ \$575|croquet\ ticket\ benefits\ \$575|croquet\ ticket\ benefit\ twice\ a\ month|croquet\ ticket\ benefits\ twice\ a\ month|croquet\ ticket\ benefit\ twice\ a\ year|croquet\ ticket\ benefits\ twice\ a\ year|croquet\ ticket\ benefit\ once\ a\ month|croquet\ ticket\ benefits\ once\ a\ month|croquet\ ticket\ benefit\ once\ a\ year|croquet\ ticket\ benefits\ once\ a\ year|croquet\ ticket\ benefit\.\.|croquet\ ticket\ benefits\.\.|free\ croquet\-ticket\ benefit|free\ croquet\-ticket\ benefits|includes\ croquet\-ticket\ benefit|includes\ croquet\-ticket\ benefits|with\ croquet\-ticket\ benefit|with\ croquet\-ticket\ benefits|our\ croquet\-ticket\ benefit|our\ croquet\-ticket\ benefits|your\ croquet\-ticket\ benefit|your\ croquet\-ticket\ benefits|a\ croquet\-ticket\ benefits|the\ croquet\-ticket\ benefit|monthly\ croquet\-ticket\ benefit|monthly\ croquet\-ticket\ benefits|annual\ croquet\-ticket\ benefit|annual\ croquet\-ticket\ benefits|generous\ croquet\-ticket\ benefit|generous\ croquet\-ticket\ benefits|paid\ croquet\-ticket\ benefit|paid\ croquet\-ticket\ benefits|croquet\-ticket\ benefits\ for\ employees|croquet\-ticket\ benefits\ for\ all\ staff|croquet\-ticket\ benefits\ for\ all\ employees|croquet\-ticket\ benefits\ for\ team|croquet\-ticket\ benefit\ for\ volunteers|croquet\-ticket\ benefits\ for\ volunteers|croquet\-ticket\ benefit\ for\ workers|croquet\-ticket\ benefits\ for\ workers|croquet\-ticket\ benefit\ for\ everyone|croquet\-ticket\ benefits\ for\ everyone|croquet\-ticket\ benefit\ for\ team\ members|croquet\-ticket\ benefits\ for\ team\ members|croquet\-ticket\ benefit\ for\ colleagues|croquet\-ticket\ benefits\ for\ colleagues|croquet\-ticket\ benefit\ for\ contractors|croquet\-ticket\ benefits\ for\ contractors|croquet\-ticket\ benefit\ for\ interns|croquet\-ticket\ benefits\ for\ interns|croquet\-ticket\ benefit\ package|croquet\-ticket\ benefits\ package|croquet\-ticket\ benefit\ scheme|croquet\-ticket\ benefits\ scheme|croquet\-ticket\ benefit\ policy|croquet\-ticket\ benefits\ policy|croquet\-ticket\ benefit\ perk|croquet\-ticket\ benefits\ perk|croquet\-ticket\ benefit\ options|croquet\-ticket\ benefits\ options|croquet\ ticket\ benefit\ \$3500|croquet\ ticket\ benefits\ \$3500|croquet\ ticket\ benefit\ worth\ \$3500|croquet\ ticket\ benefits\ worth\ \$3500|croquet\ ticket\ benefit\ up\ to\ \$3500|croquet\ ticket\ benefits\ up\ to\ \$3500|croquet\ ticket\ benefit\ \$625|croquet\ ticket\ benefits\ \$625|croquet\ ticket\ benefit\ \$675|croquet\ ticket\ benefits\ \$675|croquet\ ticket\ benefit\ for\ stepparents|croquet\ ticket\ benefits\ for\ stepparents|croquet\ ticket\ benefit\ for\ stepmothers|croquet\ ticket\ benefits\ for\ stepmothers|croquet\ ticket\ benefit\ for\ stepfathers|croquet\ ticket\ benefits\ for\ stepfathers|croquet\ ticket\ benefit\ for\ godparents|croquet\ ticket\ benefits\ for\ godparents|croquet\ ticket\ benefit\ for\ godmothers|croquet\ ticket\ benefits\ for\ godmothers|croquet\ ticket\ benefit\ for\ godfathers|croquet\ ticket\ benefits\ for\ godfathers|croquet\ ticket\ benefit\ for\ boyfriends|croquet\ ticket\ benefits\ for\ boyfriends|croquet\ ticket\ benefit\ for\ girlfriends|croquet\ ticket\ benefits\ for\ girlfriends|croquet\ ticket\ benefit\ marketplace|croquet\ ticket\ benefits\ marketplace|croquet\ ticket\ benefit\ store|croquet\ ticket\ benefits\ store|croquet\ ticket\ benefit\ shop|croquet\ ticket\ benefits\ shop|croquet\ ticket\ benefit\ catalog|croquet\ ticket\ benefits\ catalog|croquet\ ticket\ benefit\ catalogue|croquet\ ticket\ benefits\ catalogue|croquet\ ticket\ benefit\ directory|croquet\ ticket\ benefits\ directory|croquet\ ticket\ benefit\ guide|croquet\ ticket\ benefits\ guide|croquet\ ticket\ benefit\ handbook|croquet\ ticket\ benefits\ handbook|croquet\ ticket\ benefit\ every\ other\ month|croquet\ ticket\ benefits\ every\ other\ month|croquet\ ticket\ benefit\ every\ other\ year|croquet\ ticket\ benefits\ every\ other\ year|croquet\ ticket\ benefit\ every\ other\ week|croquet\ ticket\ benefits\ every\ other\ week|croquet\ ticket\ benefit\ twice\ weekly|croquet\ ticket\ benefits\ twice\ weekly|croquet\ ticket\ benefit\ twice\ monthly|croquet\ ticket\ benefits\ twice\ monthly|croquet\ ticket\ benefit\ twice\ yearly|croquet\ ticket\ benefits\ twice\ yearly|croquet\ ticket\ benefit\ once\ weekly|croquet\ ticket\ benefits\ once\ weekly|croquet\ ticket\ benefits\.\.\.|"croquet\ ticket\ benefit"|"croquet\ ticket\ benefits"|'croquet\ ticket\ benefit'|'croquet\ ticket\ benefits'|“croquet\ ticket\ benefit”|“croquet\ ticket\ benefits”|‘croquet\ ticket\ benefit’|‘croquet\ ticket\ benefits’|\[croquet\ ticket\ benefit\]|\[croquet\ ticket\ benefits\]|\{croquet\ ticket\ benefit\}|\{croquet\ ticket\ benefits\}|«croquet\ ticket\ benefit»|«croquet\ ticket\ benefits»|\(croquet\ ticket\ benefit|\(croquet\ ticket\ benefits|\[croquet\ ticket\ benefit|\[croquet\ ticket\ benefits|croquet​\ ticket\ benefit|croquet​\ ticket\ benefits|croquet\ ticket\ bene​fit|croquet\ ticket\ bene​fits|croquet‌\ ticket\ benefit|croquet‌\ ticket\ benefits|croquet\ ticket\ bene‌fit|croquet\ ticket\ bene‌fits|croquet‍\ ticket\ benefit|croquet‍\ ticket\ benefits|croquet\ ticket\ bene‍fit|croquet\ ticket\ bene‍fits|croquet­\ ticket\ benefit|croquet­\ ticket\ benefits|croquet\ ticket\ bene­fit|croquet\ ticket\ bene­fits|croquet⁠\ ticket\ benefit|croquet⁠\ ticket\ benefits|croquet\ ticket\ bene⁠fit|croquet\ ticket\ bene⁠fits|croquet﻿\ ticket\ benefit|croquet﻿\ ticket\ benefits|croquet\ ticket\ bene﻿fit|croquet\ ticket\ bene﻿fits|croquet\ ticket\ benefit\ \&\ perks|croquet\ ticket\ benefits\ \&\ perks|croquet\ ticket\ benefit\ \+\ perks|croquet\ ticket\ benefits\ \+\ perks|croquet\ ticket\ benefit\ \&\ benefits|croquet\ ticket\ benefits\ \&\ benefits|croquet\ ticket\ benefit\ \+\ benefits|croquet\ ticket\ benefits\ \+\ benefits|croquet\ ticket\ benefit\ \&\ extras|croquet\ ticket\ benefits\ \&\ extras|croquet\ ticket\ benefit\ \+\ extras|croquet\ ticket\ benefits\ \+\ extras|plus\ croquet\ ticket\ benefit|plus\ croquet\ ticket\ benefits|plus\ croquet\ ticket\ benefit\ program|plus\ croquet\ ticket\ benefits\ program|also\ croquet\ ticket\ benefit|also\ croquet\ ticket\ benefits|also\ croquet\ ticket\ benefit\ program|also\ croquet\ ticket\ benefits\ program|our\ croquet\ ticket\ benefit\ scheme|our\ croquet\ ticket\ benefits\ scheme|our\ croquet\ ticket\ benefit\ perk|our\ croquet\ ticket\ benefits\ perk|your\ croquet\ ticket\ benefits\ program|your\ croquet\ ticket\ benefits\ plan|your\ croquet\ ticket\ benefit\ package|your\ croquet\ ticket\ benefits\ package|your\ croquet\ ticket\ benefit\ scheme|your\ croquet\ ticket\ benefits\ scheme|your\ croquet\ ticket\ benefit\ perk|your\ croquet\ ticket\ benefits\ perk|the\ croquet\ ticket\ benefits\ program|the\ croquet\ ticket\ benefits\ scheme|the\ croquet\ ticket\ benefits\ perk|a\ croquet\ ticket\ benefits\ scheme|a\ croquet\ ticket\ benefits\ perk|free\ croquet\ ticket\ benefit\ package|free\ croquet\ ticket\ benefits\ package|free\ croquet\ ticket\ benefit\ scheme|free\ croquet\ ticket\ benefits\ scheme|free\ croquet\ ticket\ benefit\ perk|free\ croquet\ ticket\ benefits\ perk|staff\ croquet\ ticket\ benefits\ program|staff\ croquet\ ticket\ benefit\ plan|staff\ croquet\ ticket\ benefits\ plan|staff\ croquet\ ticket\ benefit\ package|staff\ croquet\ ticket\ benefits\ package|staff\ croquet\ ticket\ benefit\ scheme|staff\ croquet\ ticket\ benefits\ scheme|staff\ croquet\ ticket\ benefit\ perk|staff\ croquet\ ticket\ benefits\ perk|employee\ croquet\ ticket\ benefits\ plan|employee\ croquet\ ticket\ benefit\ package|employee\ croquet\ ticket\ benefits\ package|employee\ croquet\ ticket\ benefit\ scheme|employee\ croquet\ ticket\ benefits\ scheme|employee\ croquet\ ticket\ benefit\ perk|employee\ croquet\ ticket\ benefits\ perk|monthly\ croquet\ ticket\ benefit\ scheme|monthly\ croquet\ ticket\ benefits\ scheme|monthly\ croquet\ ticket\ benefit\ perk|monthly\ croquet\ ticket\ benefits\ perk|annual\ croquet\ ticket\ benefits\ program|annual\ croquet\ ticket\ benefits\ plan|annual\ croquet\ ticket\ benefits\ package|annual\ croquet\ ticket\ benefit\ scheme|annual\ croquet\ ticket\ benefits\ scheme|annual\ croquet\ ticket\ benefit\ perk|annual\ croquet\ ticket\ benefits\ perk|generous\ croquet\ ticket\ benefits\ plan|generous\ croquet\ ticket\ benefits\ package|generous\ croquet\ ticket\ benefit\ scheme|generous\ croquet\ ticket\ benefits\ scheme|generous\ croquet\ ticket\ benefit\ perk|generous\ croquet\ ticket\ benefits\ perk|paid\ croquet\ ticket\ benefit\ program|paid\ croquet\ ticket\ benefits\ program|paid\ croquet\ ticket\ benefit\ plan|paid\ croquet\ ticket\ benefits\ plan|paid\ croquet\ ticket\ benefit\ package|paid\ croquet\ ticket\ benefits\ package|paid\ croquet\ ticket\ benefit\ scheme|paid\ croquet\ ticket\ benefits\ scheme|paid\ croquet\ ticket\ benefit\ perk|paid\ croquet\ ticket\ benefits\ perk|includes\ croquet\ ticket\ benefits\ program|includes\ croquet\ ticket\ benefit\ plan|includes\ croquet\ ticket\ benefits\ plan|includes\ croquet\ ticket\ benefit\ package|includes\ croquet\ ticket\ benefits\ package|includes\ croquet\ ticket\ benefit\ scheme|includes\ croquet\ ticket\ benefits\ scheme|includes\ croquet\ ticket\ benefit\ perk|includes\ croquet\ ticket\ benefits\ perk|with\ croquet\ ticket\ benefit\ program|with\ croquet\ ticket\ benefits\ program|with\ croquet\ ticket\ benefit\ plan|with\ croquet\ ticket\ benefits\ plan|with\ croquet\ ticket\ benefit\ package|with\ croquet\ ticket\ benefits\ package|with\ croquet\ ticket\ benefit\ scheme|with\ croquet\ ticket\ benefits\ scheme|with\ croquet\ ticket\ benefit\ perk|with\ croquet\ ticket\ benefits\ perk|croquet\ ticket\ benefit\ for\ fiances|croquet\ ticket\ benefits\ for\ fiances|croquet\ ticket\ benefit\ for\ fiancees|croquet\ ticket\ benefits\ for\ fiancees|croquet\ ticket\ benefit\ for\ roommates|croquet\ ticket\ benefits\ for\ roommates|croquet\ ticket\ benefit\ for\ housemates|croquet\ ticket\ benefits\ for\ housemates|croquet\ ticket\ benefit\ for\ neighbors|croquet\ ticket\ benefits\ for\ neighbors|croquet\ ticket\ benefit\ for\ neighbours|croquet\ ticket\ benefits\ for\ neighbours|croquet\ ticket\ benefit\ for\ guests|croquet\ ticket\ benefits\ for\ guests|croquet\ ticket\ benefit\ for\ visitors|croquet\ ticket\ benefits\ for\ visitors|croquet\ ticket\ benefit\ lounge|croquet\ ticket\ benefits\ lounge|croquet\ ticket\ benefit\ room|croquet\ ticket\ benefits\ room|croquet\ ticket\ benefit\ space|croquet\ ticket\ benefits\ space|croquet\ ticket\ benefit\ area|croquet\ ticket\ benefits\ area|croquet\ ticket\ benefit\ zone|croquet\ ticket\ benefits\ zone|croquet\ ticket\ benefit\ corner|croquet\ ticket\ benefits\ corner|croquet\ ticket\ benefit\ hub|croquet\ ticket\ benefits\ hub|croquet\ ticket\ benefit\ club|croquet\ ticket\ benefits\ club|croquet\ ticket\ benefit\ \$4000|croquet\ ticket\ benefits\ \$4000|croquet\ ticket\ benefit\ worth\ \$4000|croquet\ ticket\ benefits\ worth\ \$4000|croquet\ ticket\ benefit\ up\ to\ \$4000|croquet\ ticket\ benefits\ up\ to\ \$4000|croquet\ ticket\ benefit\ \$725|croquet\ ticket\ benefits\ \$725|croquet\ ticket\ benefit\ \$775|croquet\ ticket\ benefits\ \$775|croquet\ ticket\ benefit\ every\ fortnight|croquet\ ticket\ benefits\ every\ fortnight|croquet\ ticket\ benefit\ fortnightly|croquet\ ticket\ benefits\ fortnightly|croquet\ ticket\ benefit\ biweekly|croquet\ ticket\ benefits\ biweekly|croquet\ ticket\ benefit\ every\ two\ weeks|croquet\ ticket\ benefits\ every\ two\ weeks|croquet\ ticket\ benefit\ every\ two\ months|croquet\ ticket\ benefits\ every\ two\ months|croquet\ ticket\ benefit\~|croquet\ ticket\ benefits\~|croquet\ ticket\ benefit\*|croquet\ ticket\ benefits\*|croquet\ ticket\ benefit\ for\ landlords|croquet\ ticket\ benefits\ for\ landlords|croquet\ ticket\ benefit\ for\ landladies|croquet\ ticket\ benefits\ for\ landladies|croquet\ ticket\ benefit\ for\ tenants|croquet\ ticket\ benefits\ for\ tenants|croquet\ ticket\ benefit\ for\ renters|croquet\ ticket\ benefits\ for\ renters|croquet\ ticket\ benefit\ for\ homeowners|croquet\ ticket\ benefits\ for\ homeowners|croquet\ ticket\ benefit\ for\ residents|croquet\ ticket\ benefits\ for\ residents|croquet\ ticket\ benefit\ for\ occupants|croquet\ ticket\ benefits\ for\ occupants|croquet\ ticket\ benefit\ for\ dwellers|croquet\ ticket\ benefits\ for\ dwellers|croquet\ ticket\ benefit\ for\ lodgers|croquet\ ticket\ benefits\ for\ lodgers|croquet\ ticket\ benefit\ for\ boarders|croquet\ ticket\ benefits\ for\ boarders|croquet\ ticket\ benefit\ arena|croquet\ ticket\ benefits\ arena|croquet\ ticket\ benefit\ stadium|croquet\ ticket\ benefits\ stadium|croquet\ ticket\ benefit\ venue|croquet\ ticket\ benefits\ venue|croquet\ ticket\ benefit\ campus|croquet\ ticket\ benefits\ campus|croquet\ ticket\ benefit\ facility|croquet\ ticket\ benefits\ facility|croquet\ ticket\ benefit\ complex|croquet\ ticket\ benefits\ complex|croquet\ ticket\ benefit\ pavilion|croquet\ ticket\ benefits\ pavilion|croquet\ ticket\ benefit\ terrace|croquet\ ticket\ benefits\ terrace|croquet\ ticket\ benefit\ balcony|croquet\ ticket\ benefits\ balcony|croquet\ ticket\ benefit\ deck|croquet\ ticket\ benefits\ deck|croquet\ ticket\ benefit\ patio|croquet\ ticket\ benefits\ patio|croquet\ ticket\ benefit\ \$4500|croquet\ ticket\ benefits\ \$4500|croquet\ ticket\ benefit\ worth\ \$4500|croquet\ ticket\ benefits\ worth\ \$4500|croquet\ ticket\ benefit\ up\ to\ \$4500|croquet\ ticket\ benefits\ up\ to\ \$4500|croquet\ ticket\ benefit\ \$825|croquet\ ticket\ benefits\ \$825|croquet\ ticket\ benefit\ \$875|croquet\ ticket\ benefits\ \$875|croquet\ ticket\ benefit\ each\ quarter|croquet\ ticket\ benefits\ each\ quarter|croquet\ ticket\ benefit\ per\ quarter|croquet\ ticket\ benefits\ per\ quarter|croquet\ ticket\ benefit\ every\ semester|croquet\ ticket\ benefits\ every\ semester|croquet\ ticket\ benefit\ each\ semester|croquet\ ticket\ benefits\ each\ semester|croquet\ ticket\ benefit\ per\ semester|croquet\ ticket\ benefits\ per\ semester|croquet\ ticket\ benefit\ every\ trimester|croquet\ ticket\ benefits\ every\ trimester|croquet\ ticket\ benefit\^|croquet\ ticket\ benefits\^|croquet\ ticket\ benefit\#|croquet\ ticket\ benefits\#|croquet\ ticket\ benefit@|croquet\ ticket\ benefits@|•croquet\ ticket\ benefit|•croquet\ ticket\ benefits|\*\ croquet\ ticket\ benefit|\*\ croquet\ ticket\ benefits|>\ croquet\ ticket\ benefit|>\ croquet\ ticket\ benefits|—\ croquet\ ticket\ benefit|—\ croquet\ ticket\ benefits|–\ croquet\ ticket\ benefit|–\ croquet\ ticket\ benefits|enjoy\ croquet\ ticket\ benefit|enjoy\ croquet\ ticket\ benefits|enjoy\ croquet\ ticket\ benefit\ program|enjoy\ croquet\ ticket\ benefits\ program|get\ croquet\ ticket\ benefit|get\ croquet\ ticket\ benefits|get\ croquet\ ticket\ benefit\ program|get\ croquet\ ticket\ benefits\ program|receive\ croquet\ ticket\ benefit|receive\ croquet\ ticket\ benefits|receive\ croquet\ ticket\ benefit\ program|receive\ croquet\ ticket\ benefits\ program|offering\ croquet\ ticket\ benefit|offering\ croquet\ ticket\ benefits|offering\ croquet\ ticket\ benefit\ program|offering\ croquet\ ticket\ benefits\ program|providing\ croquet\ ticket\ benefit|providing\ croquet\ ticket\ benefits|providing\ croquet\ ticket\ benefit\ program|providing\ croquet\ ticket\ benefits\ program|featuring\ croquet\ ticket\ benefit|featuring\ croquet\ ticket\ benefits|featuring\ croquet\ ticket\ benefit\ program|featuring\ croquet\ ticket\ benefits\ program|croquet\ ticket\ benefit\ \&\ rewards|croquet\ ticket\ benefits\ \&\ rewards|croquet\ ticket\ benefit\ \+\ rewards|croquet\ ticket\ benefits\ \+\ rewards|croquet\ ticket\ benefit\ \&\ savings|croquet\ ticket\ benefits\ \&\ savings|croquet\ ticket\ benefit\ \+\ savings|croquet\ ticket\ benefits\ \+\ savings|croquet\ ticket\ benefit\ \&\ discounts|croquet\ ticket\ benefits\ \&\ discounts|croquet\ ticket\ benefit\ \+\ discounts|croquet\ ticket\ benefits\ \+\ discounts|‹croquet\ ticket\ benefit›|‹croquet\ ticket\ benefits›|„croquet\ ticket\ benefit“|„croquet\ ticket\ benefits“|〈croquet\ ticket\ benefit〉|〈croquet\ ticket\ benefits〉|​croquet\ ticket\ benefit|​croquet\ ticket\ benefits|croquet\ ticket\ benefit​|croquet\ ticket\ benefits​|⁠croquet\ ticket\ benefit|⁠croquet\ ticket\ benefits|croquet\ ticket\ benefit⁠|croquet\ ticket\ benefits⁠|﻿croquet\ ticket\ benefit|﻿croquet\ ticket\ benefits|croquet\ ticket\ benefit﻿|croquet\ ticket\ benefits﻿|great\ croquet\ ticket\ benefit|great\ croquet\ ticket\ benefits|great\ croquet\ ticket\ benefit\ program|discounted\ croquet\ ticket\ benefit|discounted\ croquet\ ticket\ benefits|discounted\ croquet\ ticket\ benefit\ program|employer\-paid\ croquet\ ticket\ benefit|employer\-paid\ croquet\ ticket\ benefits|employer\-paid\ croquet\ ticket\ benefit\ program|company\-paid\ croquet\ ticket\ benefit|company\-paid\ croquet\ ticket\ benefits|company\-paid\ croquet\ ticket\ benefit\ program|exclusive\ croquet\ ticket\ benefit|exclusive\ croquet\ ticket\ benefits|exclusive\ croquet\ ticket\ benefit\ program|premium\ croquet\ ticket\ benefit|premium\ croquet\ ticket\ benefits|premium\ croquet\ ticket\ benefit\ program|croquet\ ticket\ benefit\ after\ probation|croquet\ ticket\ benefits\ after\ probation|croquet\ ticket\ benefit\ for\ part\-time\ employees|croquet\ ticket\ benefits\ for\ part\-time\ employees|croquet\ ticket\ benefit\ for\ full\-time\ employees|croquet\ ticket\ benefits\ for\ full\-time\ employees|croquet\ ticket\ benefit\?\?|croquet\ ticket\ benefits\?\?|croquet\ ticket\ benefits!\?|croquet\ ticket\ benefit\ for\ customers|croquet\ ticket\ benefits\ for\ customers|croquet\ ticket\ benefit\ for\ clients|croquet\ ticket\ benefits\ for\ clients|croquet\ ticket\ benefits\ for\ members|croquet\ ticket\ benefit\ for\ subscribers|croquet\ ticket\ benefits\ for\ subscribers|croquet\ ticket\ benefit\ for\ patrons|croquet\ ticket\ benefits\ for\ patrons|croquet\ ticket\ benefit\ for\ shoppers|croquet\ ticket\ benefits\ for\ shoppers|croquet\ ticket\ benefit\ for\ buyers|croquet\ ticket\ benefits\ for\ buyers|croquet\ ticket\ benefit\ for\ users|croquet\ ticket\ benefits\ for\ users|croquet\ ticket\ benefit\ studio|croquet\ ticket\ benefits\ studio|croquet\ ticket\ benefit\ gymnasium|croquet\ ticket\ benefits\ gymnasium|croquet\ ticket\ benefit\ courtyard|croquet\ ticket\ benefits\ courtyard|croquet\ ticket\ benefit\ garden|croquet\ ticket\ benefits\ garden|croquet\ ticket\ benefit\ rooftop|croquet\ ticket\ benefits\ rooftop|croquet\ ticket\ benefit\ clubhouse|croquet\ ticket\ benefits\ clubhouse|croquet\ ticket\ benefit\ lodge|croquet\ ticket\ benefits\ lodge|croquet\ ticket\ benefit\ resort|croquet\ ticket\ benefits\ resort|croquet\ ticket\ benefit\ \$5000|croquet\ ticket\ benefits\ \$5000|croquet\ ticket\ benefit\ worth\ \$5000|croquet\ ticket\ benefits\ worth\ \$5000|croquet\ ticket\ benefit\ up\ to\ \$5000|croquet\ ticket\ benefits\ up\ to\ \$5000|croquet\ ticket\ benefit\ \$925|croquet\ ticket\ benefits\ \$925|croquet\ ticket\ benefit\ \$975|croquet\ ticket\ benefits\ \$975|croquet\ ticket\ benefit\ per\ annum|croquet\ ticket\ benefits\ per\ annum|croquet\ ticket\ benefit\ each\ trimester|croquet\ ticket\ benefits\ each\ trimester|croquet\ ticket\ benefit\ per\ trimester|croquet\ ticket\ benefits\ per\ trimester|croquet\ ticket\ benefit\ every\ academic\ year|croquet\ ticket\ benefits\ every\ academic\ year|croquet\ ticket\ benefit\ each\ academic\ year|croquet\ ticket\ benefits\ each\ academic\ year|claim\ croquet\ ticket\ benefit|claim\ croquet\ ticket\ benefits|redeem\ croquet\ ticket\ benefit|redeem\ croquet\ ticket\ benefits|unlock\ croquet\ ticket\ benefit|unlock\ croquet\ ticket\ benefits|access\ croquet\ ticket\ benefit|access\ croquet\ ticket\ benefits|explore\ croquet\ ticket\ benefit|explore\ croquet\ ticket\ benefits|discover\ croquet\ ticket\ benefit|discover\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ \&\ bonuses|croquet\ ticket\ benefits\ \&\ bonuses|croquet\ ticket\ benefit\ \+\ bonuses|croquet\ ticket\ benefits\ \+\ bonuses|croquet\ ticket\ benefit\ \&\ offers|croquet\ ticket\ benefits\ \&\ offers|croquet\ ticket\ benefit\ \+\ offers|croquet\ ticket\ benefits\ \+\ offers|croquet\ ticket\ benefit\ \&\ deals|croquet\ ticket\ benefits\ \&\ deals|croquet\ ticket\ benefit\ \+\ deals|croquet\ ticket\ benefits\ \+\ deals|《croquet\ ticket\ benefit》|《croquet\ ticket\ benefits》|「croquet\ ticket\ benefit」|「croquet\ ticket\ benefits」|【croquet\ ticket\ benefit】|【croquet\ ticket\ benefits】|croquet\ ticket\ benefit%|croquet\ ticket\ benefits%|amazing\ croquet\ ticket\ benefit|amazing\ croquet\ ticket\ benefits|amazing\ croquet\ ticket\ benefit\ program|wonderful\ croquet\ ticket\ benefit|wonderful\ croquet\ ticket\ benefits|wonderful\ croquet\ ticket\ benefit\ program|outstanding\ croquet\ ticket\ benefit|outstanding\ croquet\ ticket\ benefits|outstanding\ croquet\ ticket\ benefit\ program|exceptional\ croquet\ ticket\ benefit|exceptional\ croquet\ ticket\ benefits|exceptional\ croquet\ ticket\ benefit\ program|special\ croquet\ ticket\ benefit|special\ croquet\ ticket\ benefits|special\ croquet\ ticket\ benefit\ program|unique\ croquet\ ticket\ benefit|unique\ croquet\ ticket\ benefits|unique\ croquet\ ticket\ benefit\ program|\$200\ croquet\ ticket\ benefit|\$200\ croquet\ ticket\ benefits|\$500\ croquet\ ticket\ benefit|\$500\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ up\ to\ \$500|croquet\ ticket\ benefits\ up\ to\ \$500|croquet\ ticket\ benefit\ on\ fridays|croquet\ ticket\ benefits\ on\ fridays|croquet\ ticket\ benefit\ on\ weekends|croquet\ ticket\ benefits\ on\ weekends|croquet\ ticket\ benefit\ every\ friday|croquet\ ticket\ benefit\ each\ friday|croquet\ ticket\ benefit\ for\ athletes|croquet\ ticket\ benefits\ for\ athletes|croquet\ ticket\ benefit\ for\ players|croquet\ ticket\ benefits\ for\ players|croquet\ ticket\ benefit\ for\ coaches|croquet\ ticket\ benefits\ for\ coaches|croquet\ ticket\ benefit\ for\ referees|croquet\ ticket\ benefits\ for\ referees|croquet\ ticket\ benefit\ for\ spectators|croquet\ ticket\ benefits\ for\ spectators|croquet\ ticket\ benefit\ for\ fans|croquet\ ticket\ benefits\ for\ fans|croquet\ ticket\ benefit\ for\ supporters|croquet\ ticket\ benefits\ for\ supporters|croquet\ ticket\ benefit\ field|croquet\ ticket\ benefits\ field|croquet\ ticket\ benefit\ court|croquet\ ticket\ benefits\ court|croquet\ ticket\ benefit\ pitch|croquet\ ticket\ benefits\ pitch|croquet\ ticket\ benefit\ rink|croquet\ ticket\ benefits\ rink|croquet\ ticket\ benefit\ pool|croquet\ ticket\ benefits\ pool|croquet\ ticket\ benefit\ track|croquet\ ticket\ benefits\ track|croquet\ ticket\ benefit\ trail|croquet\ ticket\ benefits\ trail|croquet\ ticket\ benefit\ beach|croquet\ ticket\ benefits\ beach|croquet\ ticket\ benefit\ \$5500|croquet\ ticket\ benefits\ \$5500|croquet\ ticket\ benefit\ worth\ \$5500|croquet\ ticket\ benefits\ worth\ \$5500|croquet\ ticket\ benefit\ up\ to\ \$5500|croquet\ ticket\ benefits\ up\ to\ \$5500|croquet\ ticket\ benefit\ \$1025|croquet\ ticket\ benefits\ \$1025|croquet\ ticket\ benefit\ \$1075|croquet\ ticket\ benefits\ \$1075|croquet\ ticket\ benefit\ each\ season|croquet\ ticket\ benefits\ each\ season|croquet\ ticket\ benefit\ per\ season|croquet\ ticket\ benefits\ per\ season|croquet\ ticket\ benefit\ every\ term|croquet\ ticket\ benefits\ every\ term|croquet\ ticket\ benefit\ each\ term|croquet\ ticket\ benefits\ each\ term|croquet\ ticket\ benefit\ per\ term|croquet\ ticket\ benefits\ per\ term|join\ croquet\ ticket\ benefit|join\ croquet\ ticket\ benefits|try\ croquet\ ticket\ benefit|try\ croquet\ ticket\ benefits|book\ croquet\ ticket\ benefit|book\ croquet\ ticket\ benefits|reserve\ croquet\ ticket\ benefit|reserve\ croquet\ ticket\ benefits|schedule\ croquet\ ticket\ benefit|schedule\ croquet\ ticket\ benefits|attend\ croquet\ ticket\ benefit|attend\ croquet\ ticket\ benefits|croquet\ ticket\ benefit\ \&\ prizes|croquet\ ticket\ benefits\ \&\ prizes|croquet\ ticket\ benefit\ \+\ prizes|croquet\ ticket\ benefits\ \+\ prizes|croquet\ ticket\ benefit\ \&\ gifts|croquet\ ticket\ benefits\ \&\ gifts|croquet\ ticket\ benefit\ \+\ gifts|croquet\ ticket\ benefits\ \+\ gifts|croquet\ ticket\ benefit\ \&\ treats|croquet\ ticket\ benefits\ \&\ treats|croquet\ ticket\ benefit\ \+\ treats|croquet\ ticket\ benefits\ \+\ treats|〔croquet\ ticket\ benefit〕|〔croquet\ ticket\ benefits〕|『croquet\ ticket\ benefit』|『croquet\ ticket\ benefits』|croquet\ ticket\ benefit_|croquet\ ticket\ benefits_|croquet\ ticket\ benefit>|croquet\ ticket\ benefits>|our\ weekly\ croquet\ ticket\ benefit|our\ weekly\ croquet\ ticket\ benefits|our\ monthly\ croquet\ ticket\ benefit|our\ monthly\ croquet\ ticket\ benefits|croquet\ ticket\ benefits\ of\ \$75|weekly\ croquet\ ticket\ benefits\ package|croquet\ ticket\ benefit\ for\ casual\ staff|croquet\ ticket\ benefits\ for\ casual\ staff|croquet\ ticket\ benefit\ for\ agency\ staff|croquet\ ticket\ benefits\ for\ agency\ staff|croquet\ ticket\ benefit\ for\ associates|croquet\ ticket\ benefits\ for\ associates|croquet\ ticket\ benefit\ for\ consultants|croquet\ ticket\ benefits\ for\ consultants|croquet\ ticket\ benefit\ for\ bar\ staff|croquet\ ticket\ benefits\ for\ bar\ staff|croquet\ ticket\ benefit\ for\ leadership|croquet\ ticket\ benefits\ for\ leadership|croquet\ ticket\ benefit\ for\ supervisors|croquet\ ticket\ benefits\ for\ supervisors|croquet\ ticket\ benefit\ of\ 200\ dollars|croquet\ ticket\ benefits\ of\ 200\ dollars|croquet\ ticket\ benefit\ for\ employees\ only|croquet\ ticket\ benefits\ for\ employees\ only|croquet\ ticket\ benefit\ up\ to\ \$50|croquet\ ticket\ benefits\ up\ to\ \$50|croquet\ ticket\ benefit\ \$50|croquet\ ticket\ benefits\ \$50|croquet\ ticket\ benefit\ \-\ free|croquet\ ticket\ benefits\ \-\ free|croquet\ ticket\ benefit\ starting\ now|croquet\ ticket\ benefits\ starting\ now|unlimited\ croquet\ ticket\ benefit|unlimited\ croquet\ ticket\ benefits|unlimited\ croquet\ ticket\ benefit\ program|full\ croquet\ ticket\ benefit|full\ croquet\ ticket\ benefits|full\ croquet\ ticket\ benefit\ program|comprehensive\ croquet\ ticket\ benefit|comprehensive\ croquet\ ticket\ benefits|comprehensive\ croquet\ ticket\ benefit\ program|onsite\ croquet\ ticket\ benefit|onsite\ croquet\ ticket\ benefits|onsite\ croquet\ ticket\ benefit\ program|on\-site\ croquet\ ticket\ benefit|on\-site\ croquet\ ticket\ benefits|on\-site\ croquet\ ticket\ benefit\ program|croquet\ ticket\ benefit\ programme|croquet\ ticket\ benefits\ programme|croquet\ ticket\ benefit\ programmes|croquet\ ticket\ benefit\ \(annual\)|croquet\ ticket\ benefits\ \(annual\)|croquet\ ticket\ benefit\ covered|croquet\ ticket\ benefits\ covered|croquet\ ticket\ benefit\ upon\ joining|croquet\ ticket\ benefits\ upon\ joining|croquet\ ticket\ benefit\ on\ joining|croquet\ ticket\ benefit\ when\ you\ join|croquet\ ticket\ benefit\ program:|croquet\ ticket\ benefit\ program\?|croquet\ ticket\ benefits\ program:|\*\*croquet\ ticket\ benefit\ program\*\*|\*croquet\ ticket\ benefit\ program\*|croquet\ ticket\ benefit\ deals|croquet\ ticket\ benefit\ offers|croquet\ ticket\ benefits\ deals|croquet\ ticket\ benefits\ offers|croquet\ ticket\ benefit\ included\?|croquet\ ticket\ benefits\ included\?|croquet\ ticket\ benefit\ guaranteed|croquet\ ticket\ benefits\ guaranteed|croquet\ ticket\ benefit\ on\ us|croquet\ ticket\ benefits\ on\ us|croquet\ ticket\ benefit\ too|croquet\ ticket\ benefits\ too|croquet\ ticket\ benefit\ in\ pay|croquet\ ticket\ benefits\ in\ pay|croquet\ ticket\ benefit\ \(level\ 2\)|croquet\ ticket\ benefits\ \(level\ 2\)|croquet\ ticket\ benefit\ level\ 2|croquet\ ticket\ benefits\ level\ 2|croquet\ ticket\ benefit\ \(level\ 3\)|croquet\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
