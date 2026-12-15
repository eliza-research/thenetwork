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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:parkour\ membership\ benefit|parkour\ membership\ benefit\ program|parkour\ membership\ provided\ benefit|parkour\ membership\ allowance\ benefit|parkour\ membership\ stipend\ benefit|parkour\ membership\ coverage\ benefit|parkour\ membership\ perk\ benefit\ program|parkour\ membership\ benefit\ provided|employee\ parkour\ membership\ benefit|parkour\ membership\ benefits|parkour\ membership\ benefit\ included|parkour\ membership\ benefit\ package|includes\ parkour\ membership\ benefit|free\ parkour\ membership\ benefit|parkour\ membership\ benefit\-program|parkour\-membership\ benefit\-program|parkour\ membership\ benefit\ plan|parkour\ membership\ benefit\ offered|parkour\ membership\ benefits\ program|parkour\ membership\-benefit|parkour\-membership\ benefit|parkour\-membership\-benefit|parkour\ membership\-benefit\ program|parkour\ membership\ benefits\ package|employee\ parkour\ membership\ benefits|parkour\ membership\ benefits\ included|parkour\-membership\ benefits|parkour\ membership\ benefits\ plan|parkour\ membership\ benefits\ offered|includes\ parkour\ membership\ benefits|free\ parkour\ membership\ benefits|a\ parkour\ membership\ benefit|the\ parkour\ membership\ benefit|\(parkour\ membership\ benefit\)|parkour\ membership\ benefit\?|parkour\ membership\ benefit:|parkour–membership\ benefit|a\ parkour\ membership\ benefits|the\ parkour\ membership\ benefits|free\ parkour\ membership\ benefits\ program|free\ parkour\ membership\ benefit\ program|parkour\ membership\ benefit\ available|parkour\ membership\ benefits\ available|our\ parkour\ membership\ benefit|with\ parkour\ membership\ benefit|parkour\ membership–benefit|parkour\ membership\ benefit\ for\ employees|parkour\ membership\ benefit\ for\ staff|parkour\ membership\ benefits\ for\ staff|parkour\ membership\ benefit\ for\ all\ staff|parkour—membership\ benefit|parkour\ membership—benefit|parkour—membership\ benefits|parkour\ membership—benefits|parkour–membership\ benefits|parkour\ membership–benefits|parkour\ membership\-benefits|parkour\-membership\-benefits|parkour\ membership\-benefits\ program|parkour\-membership\ benefits\ program|parkour\ membership\ benefit\ for\ all\ employees|parkour\ membership\ benefits\ for\ all\ employees|parkour\-membership\ benefit\ program|parkour\-membership\ benefit\ plan|parkour\-membership\ benefits\ plan|parkour\ membership\ benefit\ programs|parkour\ membership\ benefits\ programs|parkour\ membership\ benefits\-program|parkour–membership\ benefit\ program|parkour—membership\ benefit\ program|a\ parkour\ membership\ benefit\ program|the\ parkour\ membership\ benefit\ program|a\ parkour\ membership\ benefits\ program|parkour–membership–benefit|parkour–membership–benefits|parkour—membership—benefit|parkour\ membership\ benefit\ for\ team|parkour\ membership\ benefits\ for\ team|parkour\ membership\ benefit\ for\ the\ team|parkour\ membership\ benefits\ for\ the\ team|including\ parkour\ membership\ benefit|including\ parkour\ membership\ benefits|includes\ a\ parkour\ membership\ benefit|includes\ the\ parkour\ membership\ benefit|including\ a\ parkour\ membership\ benefit|including\ the\ parkour\ membership\ benefit|your\ parkour\ membership\ benefit|parkour\ membership\ benefit\ packages|parkour\ membership\ benefit\ plans|parkour\ membership\ benefits\ packages|parkour\ membership\ benefits\ plans|parkour\ membership\ benefit\ for\ everyone|parkour\ membership\ benefits\ for\ everyone|parkour\ membership\ benefit\ for\ members|parkour\ membership\ benefit\ for\ workers|parkour—membership—benefits|parkour\ membership\ benefit\ for\ teammates|parkour\ membership\ benefits\ for\ workers|parkour\ membership\ benefit\ for\ personnel|parkour\ membership\ benefit\ program\ for\ employees|parkour\ membership\ benefits\ program\ for\ employees|parkour\ membership\ benefit\ plan\ for\ staff|parkour\ membership\ benefits\ plan\ for\ staff|parkour\ membership\ benefit\ program\ for\ staff|parkour\ membership\ benefit\ plan\ for\ employees|parkour\ membership\ benefits\ program\ for\ staff|parkour\ membership\ benefits\ plan\ for\ employees|parkour\ membership\ benefit\ for\ our\ staff|parkour\ membership\ benefits\ for\ our\ staff|parkour\ membership\ benefit\ for\ our\ team|parkour\ membership\ benefits\ for\ our\ team|parkour\ membership\ benefit\ for\ our\ employees|employee\ parkour\ membership\ benefit\ program|employee\ parkour\ membership\ benefits\ program|employee\ parkour\ membership\ benefit\ plan|employees\ parkour\ membership\ benefit\ program|staff\ parkour\ membership\ benefit\ program|monthly\ parkour\ membership\ benefit|monthly\ parkour\ membership\ benefits|monthly\ parkour\ membership\ benefit\ program|monthly\ parkour\ membership\ benefits\ program|monthly\ parkour\ membership\ benefit\ plan|monthly\ parkour\ membership\ benefits\ plan|free\ parkour\ membership\ benefit\ plan|free\ parkour\ membership\ benefits\ plan|parkour\ membership\ benefit\ plan\ provided|parkour\ membership\ benefits\ plan\ provided|parkour\ membership\ benefit\ program\ provided|parkour\ membership\ benefit\ package\ provided|our\ parkour\ membership\ benefits|parkour\-membership\ benefit\ for\ staff|parkour\-membership\ benefits\ for\ staff|parkour\-membership\ benefit\ for\ employees|parkour\-membership\ benefit\ for\ team|parkour\-membership\ benefit\ for\ all\ employees|parkour\-membership\ benefit\ for\ all\ staff|parkour\ membership\ benefit\ for\ contractors|parkour\ membership\ benefits\ for\ contractors|parkour\ membership\ benefit\ scheme|parkour\ membership\ benefits\ scheme|a\ parkour\-membership\-benefit|a\ parkour\-membership\ benefit|a\ parkour\ membership\-benefit|the\ parkour\-membership\-benefit|the\ parkour\-membership\ benefits|the\ parkour\ membership\-benefits|the\ parkour\-membership\-benefits|parkour\-membership\ benefits\ programs|parkour\-membership\-benefits\ programs|parkour\ membership\-benefits\ programs|annual\ parkour\ membership\ benefit|annual\ parkour\ membership\ benefits|annual\ parkour\ membership\ benefit\ program|annual\ parkour\ membership\ benefit\ plan|parkour\ membership\ benefit\ for\ interns|parkour\ membership\ benefits\ for\ interns|parkour\ membership\ benefit\ program\ for\ interns|generous\ parkour\ membership\ benefit|generous\ parkour\ membership\ benefits|parkour\ membership\ benefit\ for\ you|parkour\ membership\ benefits\ for\ you|with\ a\ parkour\ membership\ benefit|with\ a\ parkour\ membership\ benefits|parkour\ membership\ benefit\ program\ for\ team|parkour\ membership\ benefits\ program\ for\ team|parkour\ membership\ benefit\ plan\ for\ team|parkour\ membership\ benefits\ plan\ for\ team|parkour\ membership\ benefit\ program\ for\ the\ team|parkour\ membership\ benefit\ plan\ for\ the\ team|parkour\ membership\ benefit\ program\ for\ our\ team|parkour\ membership\ benefit\ plan\ for\ our\ team|parkour\ membership\ benefit\ package\ for\ team|parkour\ membership\ benefits\ package\ for\ team|parkour\ membership\ benefit\ programs\ for\ team|parkour\ membership\ benefit\ plans\ for\ team|parkour\ membership\ benefit\ for\ new\ hires|parkour\ membership\ benefits\ for\ new\ hires|parkour\ membership\ benefit\ program\ for\ new\ hires|quarterly\ parkour\ membership\ benefit|quarterly\ parkour\ membership\ benefits|quarterly\ parkour\ membership\ benefit\ program|quarterly\ parkour\ membership\ benefit\ plan|parkour\ memberships\ benefit|parkour\ memberships\ benefits|parkour\ membership\ benefit\ monthly|parkour\ membership\ benefits\ monthly|wellness\ parkour\ membership\ benefit|parkour\ membership\ benefit\.\.\.|parkour\ membership\ benefit\ program\ for\ all\ employees|parkour\ membership\ benefit\ plan\ for\ all\ staff|parkour\ membership\ benefit\ package\ for\ employees|parkour\ membership\ benefit\ program\ for\ contractors|parkour\ membership\ benefit\ scheme\ for\ employees|parkour\ membership\ benefit\ for\ all\ team\ members|parkour\ membership\ benefit\ available\ for\ employees|parkour\ membership\ benefit\ included\ for\ staff|parkour\ membership\ benefit\ stipend|parkour\ membership\ benefit\ of\ \$100|parkour\ membership\ benefits\ program\ for\ all\ employees|parkour\ membership\ benefits\ plan\ for\ all\ staff|free\ monthly\ parkour\ membership\ benefit|free\ monthly\ parkour\ membership\ benefits|monthly\ free\ parkour\ membership\ benefit|free\ weekly\ parkour\ membership\ benefit|free\ annual\ parkour\ membership\ benefit|weekly\ parkour\ membership\ benefit|weekly\ parkour\ membership\ benefits|daily\ parkour\ membership\ benefit|daily\ parkour\ membership\ benefits|generous\ parkour\ membership\ benefit\ program|generous\ parkour\ membership\ benefits\ program|generous\ parkour\ membership\ benefit\ plan|generous\ parkour\ membership\ benefit\ package|monthly\ parkour\ membership\ benefit\ package|monthly\ parkour\ membership\ benefits\ package|annual\ parkour\ membership\ benefit\ package|quarterly\ parkour\ membership\ benefit\ package|weekly\ parkour\ membership\ benefit\ package|monthly\ parkour\ membership\ stipend\ benefit|parkour\ membership\ benefit\ entitlement|parkour\ membership\ benefits\ entitlement|parkour\ membership\ benefit\ offer|parkour\ membership\ benefits\ offer|parkour\ membership\ benefit\ perk|parkour\ membership\ benefits\ perk|parkour\ membership\ benefit\ available\ for\ staff|parkour\ membership\ benefit\ \(included\)|parkour\ membership\ benefits\ \(included\)|free\ parkour\ membership\ benefit\ for\ staff|free\ parkour\ membership\ benefits\ for\ staff|free\ parkour\ membership\ benefit\ for\ employees|free\ parkour\ membership\ benefits\ for\ employees|free\ parkour\ membership\ benefit\ for\ team|free\ parkour\ membership\ benefit\ for\ all\ staff|free\ parkour\ membership\ benefit\ for\ our\ staff|free\ parkour\ membership\ benefit\ for\ our\ team|our\ parkour\ membership\ benefit\ program|our\ parkour\ membership\ benefits\ program|our\ parkour\ membership\ benefit\ plan|our\ parkour\ membership\ benefits\ plan|our\ parkour\ membership\ benefit\ package|our\ parkour\ membership\ benefits\ package|your\ parkour\ membership\ benefit\ program|your\ parkour\ membership\ benefit\ plan|parkour\ membership\ benefit\ for\ remote\ staff|parkour\ membership\ benefits\ for\ remote\ staff|parkour\ membership\ benefit\ for\ remote\ employees|parkour\ membership\ benefits\ for\ remote\ employees|parkour\ membership\ benefit\ for\ remote\ team|parkour\ membership\ benefit\ for\ remote\ workers|parkour\ membership\ benefit\ for\ remote\ team\ members|remote\ parkour\ membership\ benefit|remote\ parkour\ membership\ benefits|remote\ parkour\ membership\ benefit\ program|parkour\ membership\ benefit\ for\ hybrid\ staff|parkour\ membership\ benefit\ for\ hybrid\ employees|hybrid\ parkour\ membership\ benefit|parkour\ membership\ benefit\ for\ on\-site\ staff|staff\ parkour\ membership\ benefit|staff\ parkour\ membership\ benefits|parkour\ membership\ benefit\ schemes|parkour\ membership\ benefits\ schemes|parkour\ membership\ benefit\ of\ \$50|parkour\ membership\ benefits\ of\ \$50|parkour\ membership\ benefit\ of\ \$25|parkour\ membership\ benefit\ of\ \$200|monthly\ free\ parkour\ membership\ benefits|free\ monthly\ parkour\ membership\ benefit\ program|with\ parkour\ membership\ benefits|with\ the\ parkour\ membership\ benefit|with\ the\ parkour\ membership\ benefits|our\ parkour\ membership\ benefit\ for\ staff|our\ parkour\ membership\ benefits\ for\ staff|our\ parkour\ membership\ benefit\ for\ employees|our\ parkour\ membership\ benefit\ for\ team|your\ parkour\ membership\ benefit\ for\ staff|parkour\ membership\ benefits\ provided|parkour\ membership\ benefit\ provided\ for\ staff|weekly\ parkour\ membership\ benefit\ program|weekly\ parkour\ membership\ benefits\ program|weekly\ parkour\ membership\ benefit\ plan|daily\ parkour\ membership\ benefit\ program|parkour\ membership\ benefit\ for\ part\-timers|parkour\ membership\ benefits\ for\ part\-timers|parkour\ membership\ benefit\ for\ part\-time\ staff|parkour\ membership\ benefit\ for\ full\-time\ staff|complimentary\ parkour\ membership\ benefit|complimentary\ parkour\ membership\ benefits|parkour\ membership\ benefit\ for\ vendors|parkour\ membership\ benefits\ for\ vendors|parkour\ membership\ benefit\ onsite|parkour\ membership\ benefits\ onsite|parkour\ membership\ benefit\ on\-site|parkour\ membership\ benefit\ for\ seasonal\ staff|parkour\ membership\ benefits\ for\ seasonal\ staff|parkour\ membership\ benefit\ for\ temporary\ staff|parkour\ membership\ benefits\ for\ temporary\ staff|parkour\ membership\ benefit\ for\ contract\ staff|parkour\ membership\ benefits\ for\ contract\ staff|parkour\ membership\ benefits\ for\ on\-site\ staff|parkour\ membership\ benefits\ for\ on\-site\ employees|parkour\ membership\ benefits\ for\ hybrid\ staff|parkour\ membership\ benefits\ for\ hybrid\ employees|parkour\ membership\ benefit\ for\ hybrid\ team|parkour\ membership\ benefits\ for\ hybrid\ team|parkour\ membership\ benefits\ for\ remote\ workers|parkour\ membership\ benefit\ for\ on\-site\ team|parkour\ membership\ benefits\ for\ on\-site\ team|parkour\ membership\ benefit\ for\ on\-site\ workers|parkour\ membership\ benefits\ for\ on\-site\ workers|parkour\ membership\ benefit\ included\ for\ everyone|parkour\ membership\ benefits\ included\ for\ everyone|parkour\ membership\ benefit\ \(free\)|parkour\ membership\ benefits\ \(free\)|parkour\ membership\ benefit\ for\ seasonal\ employees|parkour\ membership\ benefit\ for\ temporary\ employees|seasonal\ parkour\ membership\ benefit|temporary\ parkour\ membership\ benefit|parkour\ membership\ benefit\ for\ seasonal\ workers|parkour\ membership\ benefits\ for\ seasonal\ workers|parkour\ membership\ benefit\ for\ contract\ workers|parkour\ membership\ benefits\ for\ contract\ workers|parkour\ membership\ benefit\ for\ hybrid\ workers|parkour\ membership\ benefits\ for\ hybrid\ workers|parkour\ membership\ benefit\ for\ all\ workers|parkour\ membership\ benefits\ for\ all\ workers|parkour\ membership\ benefit\ options|parkour\ membership\ benefits\ options|parkour\ membership\ benefit\ option|parkour\ membership\ benefit\ for\ volunteers|parkour\ membership\ benefits\ for\ volunteers|parkour\ membership\ benefits\?|parkour\ membership\ benefits:|parkour\ membership\ benefits\.|parkour\ membership\ benefits!|parkour\ membership\ benefits\)|parkour\ membership\ benefit\ included\ for\ all|employees\ parkour\ membership\ benefit|employees\ parkour\ membership\ benefits|a\ parkour\ membership\ benefit\ for\ employees|a\ parkour\ membership\ benefit\ for\ staff|the\ parkour\ membership\ benefit\ for\ employees|the\ parkour\ membership\ benefit\ for\ staff|parkour\ membership\ benefit\ for\ the\ whole\ team|parkour\ membership\ benefits\ for\ the\ whole\ team|parkour\ membership\ benefit\ for\ everybody|parkour\ membership\ benefits\ for\ everybody|paid\ parkour\ membership\ benefit|paid\ parkour\ membership\ benefits|parkour\ membership\ benefit\ reimbursement|parkour\ membership\ benefits\ reimbursement|parkour\ membership\ benefit\ for\ new\ staff|parkour\ membership\ benefits\ for\ new\ staff|includes\ a\ generous\ parkour\ membership\ benefit|includes\ generous\ parkour\ membership\ benefit|parkour\ membership\ benefit\ for\ new\ employees|parkour\ membership\ benefits\ for\ new\ employees|parkour\ membership\ benefit\ for\ all|parkour\ membership\ benefits\ for\ all|parkour\ membership\ benefit\ for\ the\ staff|parkour\ membership\ benefits\ for\ the\ staff|parkour\ membership\ benefit\ for\ the\ employees|parkour\ membership\ benefits\ for\ the\ employees|parkour\ membership\ benefit\ for\ people|parkour\ membership\ benefits\ for\ people|parkour\ membership\ benefit\ for\ the\ office|parkour\ membership\ benefits\ for\ the\ office|offers\ parkour\ membership\ benefit|offers\ parkour\ membership\ benefits|parkour\ membership\ benefit\ at\ no\ cost|parkour\ membership\ benefits\ at\ no\ cost|parkour\ membership\ benefit\ annually|parkour\ membership\ benefits\ annually|parkour\ membership\ benefit\ yearly|parkour\ membership\ benefits\ yearly|parkour\ membership\ benefit\ for\ staff\ members|parkour\ membership\ benefits\ for\ staff\ members|parkour\ membership\ benefit\ of\ \$75|parkour\ membership\ benefit\ of\ \$150|parkour\ membership\ benefit\ of\ \$1000|yearly\ parkour\ membership\ benefit|yearly\ parkour\ membership\ benefits|we\ offer\ a\ parkour\ membership\ benefit|we\ offer\ parkour\ membership\ benefit|parkour\ membership\ benefit\ applies|parkour\ membership\ benefits\ apply|parkour\ club\ membership\ benefit|parkour\ club\ membership\ benefits|parkour\ membership\ benefit\ eligibility|parkour\ membership\ benefits\ eligibility|parkour\ membership\ benefit\ for\ freelancers|parkour\ membership\ benefits\ for\ freelancers|parkour\ membership\ benefit\ for\ gig\ workers|parkour\ membership\ benefit\ for\ shift\ workers|parkour\ membership\ benefit\ for\ night\ staff|parkour\ membership\ benefit\ for\ weekend\ staff|parkour\ membership\ benefit\ for\ hourly\ staff|parkour\ membership\ benefit\ for\ managers|parkour\ membership\ benefit\ for\ directors|parkour\ membership\ benefit\ for\ drivers|parkour\ membership\ benefit\ for\ nurses|parkour\ membership\ benefit\ for\ trainees|parkour\ membership\ benefit\ for\ part\-time\ workers|parkour\ membership\ benefits\ for\ part\-time\ workers|parkour\ membership\ benefit\ for\ full\-time\ workers|parkour\ membership\ benefits\ for\ full\-time\ workers|parkour\ membership\ benefit\ for\ our\ contractors|parkour\ membership\ benefits\ for\ our\ contractors|parkour\ membership\ benefit\ of\ \$250|parkour\ membership\ benefit\ of\ \$300|parkour\ membership\ benefit\ worth\ \$100|parkour\ membership\ benefit\ worth\ \$500|parkour\ membership\ benefit\ up\ to\ \$100|parkour\ membership\ benefits\ up\ to\ \$100|parkour\ membership\ benefit\ \(monthly\)|parkour\ membership\ benefits\ \(monthly\)|parkour\ membership\ benefit\ \(remote\)|parkour\ membership\ benefit\ \(for\ employees\)|parkour\ membership\ benefit\ subsidy|parkour\ membership\ benefit\ discount|parkour\ membership\ benefit\ voucher|subsidized\ parkour\ membership\ benefit|subsidized\ parkour\ membership\ benefits|company\ parkour\ membership\ benefit|company\ parkour\ membership\ benefits|parkour\ membership\ benefit\ –\ program|parkour\ membership\ benefit\ –\ included|parkour\ membership\ benefit!!|parkour\ membership\ benefits!!|parkour\ membership\ benefit!\?|parkour\ membership\ benefit\ for\ students|parkour\ membership\ benefits\ for\ students|parkour\ membership\ benefit\ for\ learners|parkour\ membership\ benefits\ for\ learners|parkour\ membership\ benefit\ for\ pupils|parkour\ membership\ benefit\ for\ teachers|parkour\ membership\ benefit\ for\ parents|parkour\ membership\ benefit\ for\ graduates|parkour\ membership\ benefit\ for\ alumni|parkour\ membership\ benefit\ for\ a\ student|student\ parkour\ membership\ benefit|student\ parkour\ membership\ benefits|parkour\ membership\ benefit\ credit|parkour\ membership\ benefits\ credit|parkour\ membership\ benefit\ credits|parkour\ membership\ benefit\ worth\ \$250|parkour\ membership\ benefits\ worth\ \$250|parkour\ membership\ benefit\ worth\ \$50|parkour\ membership\ benefit\ worth\ \$200|parkour\ membership\ benefit\ worth\ \$75|parkour\ membership\ benefit\ worth\ \$150|parkour\ membership\ benefit\ of\ \$500|parkour\ membership\ benefits\ of\ \$500|parkour\ membership\ benefit\ up\ to\ \$250|parkour\ membership\ benefits\ up\ to\ \$250|parkour\ membership\ benefit\ allowance|parkour\ membership\ benefits\ allowance|parkour\ membership\ benefit\ cashback|parkour\ membership\ benefit\ rebate|parkour\ membership\ benefit\ refund|parkour\ membership\ benefit\-programs|parkour\ membership\ benefits\-programs|parkour\ membership\ benefit\-plans|parkour\ membership\ benefit\-packages|parkour\ membership\ benefit–program|parkour\ membership\ benefit–programs|parkour\ membership\ benefit–plan|parkour\ membership\ benefit–plans|parkour\ membership\ benefit–package|parkour\ membership\ benefit–packages|parkour\ membership\ benefits–program|parkour\ membership\ benefits–programs|parkour\ membership\ benefit—program|parkour\ membership\ benefit—programs|parkour\ membership\ benefit—plan|parkour\ membership\ benefit—package|parkour\ membership\ benefit\ \(staff\)|parkour\ membership\ benefits\ \(staff\)|parkour\ membership\ benefit\ \(employees\)|parkour\ membership\ benefit\ \(team\)|parkour\ membership\ benefit\ \(all\ staff\)|parkour\ membership\ benefit\ \(everyone\)|parkour\ membership\ benefit\ \(for\ staff\)|no\ parkour\ membership\ benefit|no\ parkour\ membership\ benefits|parkour\ membership\ benefit\ policy|parkour\ membership\ benefits\ policy|parkour\ membership\ benefit\ policies|parkour\ membership\ benefit\ for\ colleagues|parkour\ membership\ benefits\ for\ colleagues|parkour\ membership\ benefits\ for\ teammates|parkour\ membership\ benefits\ for\ personnel|parkour\ membership\ benefits–plan|parkour\ membership\ benefits–plans|parkour\ membership\ benefits–package|parkour\ membership\ benefits–packages|parkour\ membership\ benefits—program|parkour\ membership\ benefits—programs|parkour\ membership\ benefits—plan|parkour\ membership\ benefits—plans|parkour\ membership\ benefits—package|parkour\ membership\ benefits—packages|parkour\ membership\ benefit—plans|parkour\ membership\ benefit—packages|parkour\ membership\ benefit\-perk|parkour\ membership\ benefit\-perks|parkour\ membership\ benefits\-perk|parkour\ membership\ benefit\-scheme|parkour\ membership\ benefit\-schemes|parkour\ membership\ benefit\-option|parkour\ membership\ benefit\-options|parkour\ membership\ benefit\-policy|parkour\ membership\ benefit\-policies|parkour\ membership\ benefit\-entitlement|parkour\ membership\ benefit\-reimbursement|parkour\ membership\ benefit\-stipend|parkour\ membership\ benefit\-allowance|a\ parkour\ membership\ benefit\ plan|a\ parkour\ membership\ benefit\ plans|a\ parkour\ membership\ benefit\ package|a\ parkour\ membership\ benefit\ packages|a\ parkour\ membership\ benefits\ plan|a\ parkour\ membership\ benefits\ package|a\ parkour\ membership\ benefit\ perk|a\ parkour\ membership\ benefit\ scheme|a\ parkour\ membership\ benefit\ policy|the\ parkour\ membership\ benefit\ plan|the\ parkour\ membership\ benefit\ package|the\ parkour\ membership\ benefits\ plan|the\ parkour\ membership\ benefits\ package|the\ parkour\ membership\ benefit\ perk|the\ parkour\ membership\ benefit\ scheme|parkour\ membership\ benefit\ today|parkour\ membership\ benefits\ today|parkour\ membership\ benefit\ now|parkour\ membership\ benefits\ now|parkour\ membership\ benefit\ plan\ today|parkour\ membership\ benefit\ program\ today|parkour\ membership\ benefit\ of\ \$400|parkour\ membership\ benefits\ of\ \$400|parkour\ membership\ benefit\ worth\ \$400|parkour\ membership\ benefits\ worth\ \$400|parkour\ membership\ benefit\ up\ to\ \$400|parkour\ membership\ benefits\ up\ to\ \$400|parkour\ membership\ benefit\ of\ \$600|parkour\ membership\ benefits\ of\ \$600|parkour\ membership\ benefit\ worth\ \$600|parkour\ membership\ benefits\ worth\ \$600|parkour\ membership\ benefit\ up\ to\ \$600|parkour\ membership\ benefits\ up\ to\ \$600|parkour\ membership\ benefit\ of\ \$800|parkour\ membership\ benefits\ of\ \$800|parkour\ membership\ benefit\ worth\ \$800|parkour\ membership\ benefits\ worth\ \$800|parkour\ membership\ benefit\ up\ to\ \$800|parkour\ membership\ benefits\ up\ to\ \$800|parkour\ membership\ benefit\ for\ dads|parkour\ membership\ benefits\ for\ dads|parkour\ membership\ benefit\ for\ fathers|parkour\ membership\ benefits\ for\ fathers|parkour\ membership\ benefits\ for\ parents|parkour\ membership\ benefit\ for\ crew|parkour\ membership\ benefits\ for\ crew|parkour\ membership\ benefit\ for\ aides|parkour\ membership\ benefits\ for\ aides|parkour\ membership\ benefit\ for\ temps|parkour\ membership\ benefits\ for\ temps|parkour\ membership\ benefit\ for\ helpers|parkour\ membership\ benefits\ for\ helpers|parkour\ membership\ benefit\ for\ apprentices|parkour\ membership\ benefits\ for\ apprentices|parkour\ membership\ benefit\ for\ applicants|parkour\ membership\ benefits\ for\ applicants|parkour\ membership\ benefit\ for\ candidates|parkour\ membership\ benefits\ for\ candidates|parkour\ membership\ benefit\ for\ executives|parkour\ membership\ benefits\ for\ executives|parkour\ membership\ benefit\ bonus|parkour\ membership\ benefits\ bonus|parkour\ membership\ benefit\ grant|parkour\ membership\ benefits\ grant|parkour\ membership\ benefit\ points|parkour\ membership\ benefits\ points|parkour\ membership\ benefit\ reward|parkour\ membership\ benefits\ reward|parkour\ membership\ benefit\ coverage|parkour\ membership\ benefits\ coverage|parkour\ membership\ benefit\ fund|parkour\ membership\ benefits\ fund|parkour\ membership\ benefit\ support|parkour\ membership\ benefits\ support|additional\ parkour\ membership\ benefit|additional\ parkour\ membership\ benefits|extra\ parkour\ membership\ benefit|extra\ parkour\ membership\ benefits|parkour\ membership\ benefit\ \$400|parkour\ membership\ benefits\ \$400|parkour\ membership\ benefit\ \$600|parkour\ membership\ benefits\ \$600|parkour\ membership\ benefit\ \$800|parkour\ membership\ benefits\ \$800|parkour\ membership\ benefit\ \$900|parkour\ membership\ benefits\ \$900|parkour\ membership\ benefit\ of\ \$900|parkour\ membership\ benefits\ of\ \$900|parkour\ membership\ benefit\ worth\ \$900|parkour\ membership\ benefits\ worth\ \$900|parkour\ membership\ benefit\ up\ to\ \$900|parkour\ membership\ benefits\ up\ to\ \$900|parkour\ membership\ benefit\ for\ moms|parkour\ membership\ benefits\ for\ moms|parkour\ membership\ benefit\ for\ mothers|parkour\ membership\ benefits\ for\ mothers|parkour\ membership\ benefit\ for\ kids|parkour\ membership\ benefits\ for\ kids|parkour\ membership\ benefit\ for\ children|parkour\ membership\ benefits\ for\ children|parkour\ membership\ benefit\ for\ seniors|parkour\ membership\ benefits\ for\ seniors|parkour\ membership\ benefit\ for\ retirees|parkour\ membership\ benefits\ for\ retirees|parkour\ membership\ benefit\ for\ veterans|parkour\ membership\ benefits\ for\ veterans|parkour\ membership\ benefit\ for\ spouses|parkour\ membership\ benefits\ for\ spouses|parkour\ membership\ benefit\ for\ partners|parkour\ membership\ benefits\ for\ partners|parkour\ membership\ benefit\ for\ families|parkour\ membership\ benefits\ for\ families|parkour\ membership\ benefit\ for\ dependents|parkour\ membership\ benefits\ for\ dependents|parkour\ membership\ benefit\ card|parkour\ membership\ benefits\ card|parkour\ membership\ benefit\ pass|parkour\ membership\ benefits\ pass|parkour\ membership\ benefit\ access|parkour\ membership\ benefits\ access|parkour\ membership\ benefit\ entry|parkour\ membership\ benefits\ entry|parkour\ membership\ benefit\ \$1000|parkour\ membership\ benefits\ \$1000|parkour\ membership\ benefit\ worth\ \$1000|parkour\ membership\ benefits\ worth\ \$1000|parkour\ membership\ benefit\ up\ to\ \$1000|parkour\ membership\ benefits\ up\ to\ \$1000|parkour\ membership\ benefit\ \$125|parkour\ membership\ benefits\ \$125|parkour\ membership\ benefit\ \$175|parkour\ membership\ benefits\ \$175|parkour\ membership\ benefit\ for\ grandparents|parkour\ membership\ benefits\ for\ grandparents|parkour\ membership\ benefit\ for\ toddlers|parkour\ membership\ benefits\ for\ toddlers|parkour\ membership\ benefit\ for\ infants|parkour\ membership\ benefits\ for\ infants|parkour\ membership\ benefit\ for\ babies|parkour\ membership\ benefits\ for\ babies|parkour\ membership\ benefit\ for\ teens|parkour\ membership\ benefits\ for\ teens|parkour\ membership\ benefit\ for\ teenagers|parkour\ membership\ benefits\ for\ teenagers|parkour\ membership\ benefit\ for\ adults|parkour\ membership\ benefits\ for\ adults|parkour\ membership\ benefit\ for\ women|parkour\ membership\ benefits\ for\ women|parkour\ membership\ benefit\ for\ men|parkour\ membership\ benefits\ for\ men|parkour\ membership\ benefit\ for\ girls|parkour\ membership\ benefits\ for\ girls|parkour\ membership\ benefit\ for\ boys|parkour\ membership\ benefits\ for\ boys|parkour\ membership\ benefit\ ticket|parkour\ membership\ benefits\ ticket|parkour\ membership\ benefits\ voucher|parkour\ membership\ benefit\ membership|parkour\ membership\ benefits\ membership|parkour\ membership\ benefit\ subscription|parkour\ membership\ benefits\ subscription|parkour\ membership\ benefit\ \$1500|parkour\ membership\ benefits\ \$1500|parkour\ membership\ benefit\ worth\ \$1500|parkour\ membership\ benefits\ worth\ \$1500|parkour\ membership\ benefit\ up\ to\ \$1500|parkour\ membership\ benefits\ up\ to\ \$1500|parkour\ membership\ benefit\ \$225|parkour\ membership\ benefits\ \$225|parkour\ membership\ benefit\ \$275|parkour\ membership\ benefits\ \$275|parkour\ membership\ benefit\ is\ included|parkour\ membership\ benefits\ are\ included|parkour\ membership\ benefit\ is\ provided|parkour\ membership\ benefits\ are\ provided|parkour\ membership\ benefit\ \-\ included|parkour\ membership\ benefits\ \-\ included|parkour\ membership\ benefit\ \-\ provided|parkour\ membership\ benefits\ \-\ provided|a\ monthly\ parkour\ membership\ benefit|a\ monthly\ parkour\ membership\ benefits|the\ monthly\ parkour\ membership\ benefit|parkour\ membership\ benefit\ per\ month|parkour\ membership\ benefits\ per\ month|parkour\ membership\ benefit\ per\ year|parkour\ membership\ benefits\ per\ year|parkour\ membership\ benefit\ \(worth\ \$100\)|parkour\ membership\ benefits\ \(worth\ \$100\)|parkour\ membership\ benefit\ \&\ more|parkour\ membership\ benefits\ \&\ more|parkour\ membership\ benefit\ from\ day\ one|parkour\ membership\ benefits\ from\ day\ one|parkour\ membership\ benefit\ for\ every\ employee|parkour\ membership\ benefits\ for\ every\ employee|parkour\ membership\ benefit\ for\ each\ employee|parkour\ membership\ benefits\ for\ each\ employee|parkour\ membership\ benefit\ for\ every\ worker|parkour\ membership\ benefits\ for\ every\ worker|parkour\ membership\ benefit\ for\ each\ worker|parkour\ membership\ benefits\ for\ each\ worker|parkour\ membership\ benefit\ for\ employee|parkour\ membership\ benefits\ for\ employee|parkour\ membership\ benefit\ for\ worker|parkour\ membership\ benefits\ for\ worker|parkour\ membership\ benefit\ for\ all\ the\ staff|parkour\ membership\ benefits\ for\ all\ the\ staff|parkour\ membership\ benefit\ for\ all\ the\ employees|parkour\ membership\ benefits\ for\ all\ the\ employees|parkour\ membership\ benefit\ perks|parkour\ membership\ benefits\ perks|parkour\ membership\ benefit\ weekly|parkour\ membership\ benefits\ weekly|parkour\ membership\ benefit\ \$700|parkour\ membership\ benefits\ \$700|parkour\ membership\ benefit\ \$500|parkour\ membership\ benefits\ \$500|parkour\ membership\ benefit\ worth\ \$950|parkour\ membership\ benefits\ worth\ \$950|parkour\ membership\ benefit\ worth\ \$700|parkour\ membership\ benefits\ worth\ \$700|parkour\ membership\ benefit\ up\ to\ \$700|parkour\ membership\ benefits\ up\ to\ \$700|parkour\ membership\ benefit\ for\ sons|parkour\ membership\ benefits\ for\ sons|parkour\ membership\ benefit\ for\ daughters|parkour\ membership\ benefits\ for\ daughters|parkour\ membership\ benefit\ for\ siblings|parkour\ membership\ benefits\ for\ siblings|parkour\ membership\ benefit\ for\ brothers|parkour\ membership\ benefits\ for\ brothers|parkour\ membership\ benefit\ for\ sisters|parkour\ membership\ benefits\ for\ sisters|parkour\ membership\ benefit\ for\ husbands|parkour\ membership\ benefits\ for\ husbands|parkour\ membership\ benefit\ for\ wives|parkour\ membership\ benefits\ for\ wives|parkour\ membership\ benefit\ for\ grandchildren|parkour\ membership\ benefits\ for\ grandchildren|parkour\ membership\ benefit\ for\ nieces|parkour\ membership\ benefits\ for\ nieces|parkour\ membership\ benefit\ for\ nephews|parkour\ membership\ benefits\ for\ nephews|parkour\ membership\ benefit\ for\ uncles|parkour\ membership\ benefits\ for\ uncles|parkour\ membership\ benefit\ for\ aunts|parkour\ membership\ benefits\ for\ aunts|parkour\ membership\ benefit\ for\ cousins|parkour\ membership\ benefits\ for\ cousins|parkour\ membership\ benefit\ wallet|parkour\ membership\ benefits\ wallet|parkour\ membership\ benefit\ gift|parkour\ membership\ benefits\ gift|parkour\ membership\ benefit\ coupon|parkour\ membership\ benefits\ coupon|parkour\ membership\ benefit\ deal|parkour\ membership\ benefits\ deal|parkour\ membership\ benefit\ credit\ card|parkour\ membership\ benefits\ credit\ card|parkour\ membership\ benefit\ gift\ card|parkour\ membership\ benefits\ gift\ card|parkour\ membership\ benefit\ \$2000|parkour\ membership\ benefits\ \$2000|parkour\ membership\ benefit\ worth\ \$2000|parkour\ membership\ benefits\ worth\ \$2000|parkour\ membership\ benefit\ up\ to\ \$2000|parkour\ membership\ benefits\ up\ to\ \$2000|parkour\ membership\ benefit\ \$325|parkour\ membership\ benefits\ \$325|parkour\ membership\ benefit\ \$375|parkour\ membership\ benefits\ \$375|parkour\ membership\ benefit…|parkour\ membership\ benefits…|parkour\ membership\ benefit\ …|parkour\ membership\ benefits\ …|parkour\ membership\ benefit\-|parkour\ membership\ benefits\-|parkour\ membership\ benefit\ \-|parkour\ membership\ benefits\ \-|parkour\ membership\ benefit–|parkour\ membership\ benefits–|parkour\ membership\ benefit—|parkour\ membership\ benefits—|parkour\ membership\ benefit\ wallet\ for\ employees|parkour\ membership\ benefits\ wallet\ for\ employees|parkour\ membership\ benefit\ wallet\ for\ staff|parkour\ membership\ benefits\ wallet\ for\ staff|parkour\ membership\ benefit\ for\ in\-laws|parkour\ membership\ benefits\ for\ in\-laws|parkour\ membership\ benefit\ for\ stepchildren|parkour\ membership\ benefits\ for\ stepchildren|parkour\ membership\ benefit\ for\ stepkids|parkour\ membership\ benefits\ for\ stepkids|parkour\ membership\ benefit\ for\ foster\ children|parkour\ membership\ benefits\ for\ foster\ children|parkour\ membership\ benefit\ for\ adopted\ children|parkour\ membership\ benefits\ for\ adopted\ children|parkour\ membership\ benefit\ for\ godchildren|parkour\ membership\ benefits\ for\ godchildren|parkour\ membership\ benefit\ for\ grandsons|parkour\ membership\ benefits\ for\ grandsons|parkour\ membership\ benefit\ for\ granddaughters|parkour\ membership\ benefits\ for\ granddaughters|parkour\ membership\ benefit\ for\ great\-grandchildren|parkour\ membership\ benefits\ for\ great\-grandchildren|parkour\ membership\ benefit\ for\ parents\-in\-law|parkour\ membership\ benefits\ for\ parents\-in\-law|parkour\ membership\ benefit\ for\ mothers\-in\-law|parkour\ membership\ benefits\ for\ mothers\-in\-law|parkour\ membership\ benefit\ for\ fathers\-in\-law|parkour\ membership\ benefits\ for\ fathers\-in\-law|parkour\ membership\ benefit\ for\ sisters\-in\-law|parkour\ membership\ benefits\ for\ sisters\-in\-law|parkour\ membership\ benefit\ for\ brothers\-in\-law|parkour\ membership\ benefits\ for\ brothers\-in\-law|parkour\ membership\ benefit\ check|parkour\ membership\ benefits\ check|parkour\ membership\ benefit\ payout|parkour\ membership\ benefits\ payout|parkour\ membership\ benefit\ app|parkour\ membership\ benefits\ app|parkour\ membership\ benefit\ portal|parkour\ membership\ benefits\ portal|parkour\ membership\ benefit\ account|parkour\ membership\ benefits\ account|parkour\ membership\ benefit\ balance|parkour\ membership\ benefits\ balance|parkour\ membership\ benefit\ \$2500|parkour\ membership\ benefits\ \$2500|parkour\ membership\ benefit\ worth\ \$2500|parkour\ membership\ benefits\ worth\ \$2500|parkour\ membership\ benefit\ up\ to\ \$2500|parkour\ membership\ benefits\ up\ to\ \$2500|parkour\ membership\ benefit\ \$100|parkour\ membership\ benefits\ \$100|parkour\ membership\ benefit\ \$425|parkour\ membership\ benefits\ \$425|parkour\ membership\ benefit\ \$475|parkour\ membership\ benefits\ \$475|parkour\ membership\ benefit\ each\ month|parkour\ membership\ benefits\ each\ month|parkour\ membership\ benefit\ every\ month|parkour\ membership\ benefits\ every\ month|parkour\ membership\ benefit\ each\ year|parkour\ membership\ benefits\ each\ year|parkour\ membership\ benefit\ every\ year|parkour\ membership\ benefits\ every\ year|parkour\ membership\ benefit\ each\ week|parkour\ membership\ benefits\ each\ week|parkour\ membership\ benefit\ every\ week|parkour\ membership\ benefits\ every\ week|parkour\ membership\ benefit\ each\ day|parkour\ membership\ benefits\ each\ day|parkour\ membership\ benefit\ every\ day|parkour\ membership\ benefits\ every\ day|parkour\ membership\ benefit\ per\ week|parkour\ membership\ benefits\ per\ week|parkour\ membership\ benefit\ per\ day|parkour\ membership\ benefits\ per\ day|parkour\ membership\ benefit;|parkour\ membership\ benefits;|parkour\ membership\ benefit,|parkour\ membership\ benefits,|parkour\ membership\ benefit\ check\ for\ employees|parkour\ membership\ benefits\ check\ for\ employees|parkour\ membership\ benefit\ account\ for\ staff|parkour\ membership\ benefits\ account\ for\ staff|free\ parkour\ membership\ benefits\ for\ all\ staff|free\ parkour\ membership\ benefit\ for\ all\ employees|free\ parkour\ membership\ benefits\ for\ all\ employees|free\ parkour\ membership\ benefits\ for\ team|free\ parkour\ membership\ benefit\ for\ volunteers|free\ parkour\ membership\ benefits\ for\ volunteers|free\ parkour\ membership\ benefit\ for\ workers|free\ parkour\ membership\ benefits\ for\ workers|free\ parkour\ membership\ benefit\ for\ everyone|free\ parkour\ membership\ benefits\ for\ everyone|free\ parkour\ membership\ benefit\ for\ team\ members|free\ parkour\ membership\ benefits\ for\ team\ members|free\ parkour\ membership\ benefit\ for\ colleagues|free\ parkour\ membership\ benefits\ for\ colleagues|includes\ parkour\ membership\ benefit\ for\ staff|includes\ parkour\ membership\ benefits\ for\ staff|includes\ parkour\ membership\ benefit\ for\ employees|includes\ parkour\ membership\ benefits\ for\ employees|includes\ parkour\ membership\ benefit\ for\ all\ staff|includes\ parkour\ membership\ benefits\ for\ all\ staff|includes\ parkour\ membership\ benefit\ for\ all\ employees|includes\ parkour\ membership\ benefits\ for\ all\ employees|includes\ parkour\ membership\ benefit\ for\ team|includes\ parkour\ membership\ benefits\ for\ team|includes\ parkour\ membership\ benefit\ for\ volunteers|includes\ parkour\ membership\ benefits\ for\ volunteers|includes\ parkour\ membership\ benefit\ for\ workers|includes\ parkour\ membership\ benefits\ for\ workers|includes\ parkour\ membership\ benefit\ for\ everyone|includes\ parkour\ membership\ benefits\ for\ everyone|includes\ parkour\ membership\ benefit\ for\ team\ members|includes\ parkour\ membership\ benefits\ for\ team\ members|includes\ parkour\ membership\ benefit\ for\ colleagues|includes\ parkour\ membership\ benefits\ for\ colleagues|with\ parkour\ membership\ benefit\ for\ staff|with\ parkour\ membership\ benefits\ for\ staff|with\ parkour\ membership\ benefit\ for\ employees|with\ parkour\ membership\ benefits\ for\ employees|with\ parkour\ membership\ benefit\ for\ all\ staff|with\ parkour\ membership\ benefits\ for\ all\ staff|with\ parkour\ membership\ benefit\ for\ all\ employees|with\ parkour\ membership\ benefits\ for\ all\ employees|with\ parkour\ membership\ benefit\ for\ team|with\ parkour\ membership\ benefits\ for\ team|with\ parkour\ membership\ benefit\ for\ volunteers|with\ parkour\ membership\ benefits\ for\ volunteers|with\ parkour\ membership\ benefit\ for\ workers|with\ parkour\ membership\ benefits\ for\ workers|with\ parkour\ membership\ benefit\ for\ everyone|with\ parkour\ membership\ benefits\ for\ everyone|with\ parkour\ membership\ benefit\ for\ team\ members|with\ parkour\ membership\ benefits\ for\ team\ members|with\ parkour\ membership\ benefit\ for\ colleagues|with\ parkour\ membership\ benefits\ for\ colleagues|our\ parkour\ membership\ benefits\ for\ employees|our\ parkour\ membership\ benefit\ for\ all\ staff|our\ parkour\ membership\ benefits\ for\ all\ staff|our\ parkour\ membership\ benefit\ for\ all\ employees|our\ parkour\ membership\ benefits\ for\ all\ employees|our\ parkour\ membership\ benefits\ for\ team|our\ parkour\ membership\ benefit\ for\ volunteers|our\ parkour\ membership\ benefits\ for\ volunteers|our\ parkour\ membership\ benefit\ for\ workers|our\ parkour\ membership\ benefits\ for\ workers|our\ parkour\ membership\ benefit\ for\ everyone|our\ parkour\ membership\ benefits\ for\ everyone|our\ parkour\ membership\ benefit\ for\ team\ members|our\ parkour\ membership\ benefits\ for\ team\ members|our\ parkour\ membership\ benefit\ for\ colleagues|our\ parkour\ membership\ benefits\ for\ colleagues|your\ parkour\ membership\ benefits\ for\ staff|your\ parkour\ membership\ benefit\ for\ employees|your\ parkour\ membership\ benefits\ for\ employees|your\ parkour\ membership\ benefit\ for\ all\ staff|your\ parkour\ membership\ benefits\ for\ all\ staff|your\ parkour\ membership\ benefit\ for\ all\ employees|your\ parkour\ membership\ benefits\ for\ all\ employees|your\ parkour\ membership\ benefit\ for\ team|your\ parkour\ membership\ benefits\ for\ team|your\ parkour\ membership\ benefit\ for\ volunteers|your\ parkour\ membership\ benefits\ for\ volunteers|your\ parkour\ membership\ benefit\ for\ workers|your\ parkour\ membership\ benefits\ for\ workers|your\ parkour\ membership\ benefit\ for\ everyone|your\ parkour\ membership\ benefits\ for\ everyone|your\ parkour\ membership\ benefit\ for\ team\ members|your\ parkour\ membership\ benefits\ for\ team\ members|your\ parkour\ membership\ benefit\ for\ colleagues|your\ parkour\ membership\ benefits\ for\ colleagues|parkour\ membership\ benefit\ for\ widows|parkour\ membership\ benefits\ for\ widows|parkour\ membership\ benefit\ for\ widowers|parkour\ membership\ benefits\ for\ widowers|parkour\ membership\ benefit\ for\ orphans|parkour\ membership\ benefits\ for\ orphans|parkour\ membership\ benefit\ for\ foster\ parents|parkour\ membership\ benefits\ for\ foster\ parents|parkour\ membership\ benefit\ for\ single\ parents|parkour\ membership\ benefits\ for\ single\ parents|parkour\ membership\ benefit\ for\ new\ parents|parkour\ membership\ benefits\ for\ new\ parents|parkour\ membership\ benefit\ for\ expecting\ mothers|parkour\ membership\ benefits\ for\ expecting\ mothers|parkour\ membership\ benefit\ for\ pregnant\ women|parkour\ membership\ benefits\ for\ pregnant\ women|parkour\ membership\ benefit\ helpline|parkour\ membership\ benefits\ helpline|parkour\ membership\ benefit\ hotline|parkour\ membership\ benefits\ hotline|parkour\ membership\ benefit\ center|parkour\ membership\ benefits\ center|parkour\ membership\ benefit\ centre|parkour\ membership\ benefits\ centre|parkour\ membership\ benefit\ office|parkour\ membership\ benefits\ office|parkour\ membership\ benefit\ desk|parkour\ membership\ benefits\ desk|parkour\ membership\ benefit\ line|parkour\ membership\ benefits\ line|parkour\ membership\ benefit\ \$3000|parkour\ membership\ benefits\ \$3000|parkour\ membership\ benefit\ worth\ \$3000|parkour\ membership\ benefits\ worth\ \$3000|parkour\ membership\ benefit\ up\ to\ \$3000|parkour\ membership\ benefits\ up\ to\ \$3000|parkour\ membership\ benefit\ \$525|parkour\ membership\ benefits\ \$525|parkour\ membership\ benefit\ \$575|parkour\ membership\ benefits\ \$575|parkour\ membership\ benefit\ twice\ a\ month|parkour\ membership\ benefits\ twice\ a\ month|parkour\ membership\ benefit\ twice\ a\ year|parkour\ membership\ benefits\ twice\ a\ year|parkour\ membership\ benefit\ once\ a\ month|parkour\ membership\ benefits\ once\ a\ month|parkour\ membership\ benefit\ once\ a\ year|parkour\ membership\ benefits\ once\ a\ year|parkour\ membership\ benefit\.\.|parkour\ membership\ benefits\.\.|free\ parkour\-membership\ benefit|free\ parkour\-membership\ benefits|includes\ parkour\-membership\ benefit|includes\ parkour\-membership\ benefits|with\ parkour\-membership\ benefit|with\ parkour\-membership\ benefits|our\ parkour\-membership\ benefit|our\ parkour\-membership\ benefits|your\ parkour\-membership\ benefit|your\ parkour\-membership\ benefits|a\ parkour\-membership\ benefits|the\ parkour\-membership\ benefit|monthly\ parkour\-membership\ benefit|monthly\ parkour\-membership\ benefits|annual\ parkour\-membership\ benefit|annual\ parkour\-membership\ benefits|generous\ parkour\-membership\ benefit|generous\ parkour\-membership\ benefits|paid\ parkour\-membership\ benefit|paid\ parkour\-membership\ benefits|parkour\-membership\ benefits\ for\ employees|parkour\-membership\ benefits\ for\ all\ staff|parkour\-membership\ benefits\ for\ all\ employees|parkour\-membership\ benefits\ for\ team|parkour\-membership\ benefit\ for\ volunteers|parkour\-membership\ benefits\ for\ volunteers|parkour\-membership\ benefit\ for\ workers|parkour\-membership\ benefits\ for\ workers|parkour\-membership\ benefit\ for\ everyone|parkour\-membership\ benefits\ for\ everyone|parkour\-membership\ benefit\ for\ team\ members|parkour\-membership\ benefits\ for\ team\ members|parkour\-membership\ benefit\ for\ colleagues|parkour\-membership\ benefits\ for\ colleagues|parkour\-membership\ benefit\ for\ contractors|parkour\-membership\ benefits\ for\ contractors|parkour\-membership\ benefit\ for\ interns|parkour\-membership\ benefits\ for\ interns|parkour\-membership\ benefit\ package|parkour\-membership\ benefits\ package|parkour\-membership\ benefit\ scheme|parkour\-membership\ benefits\ scheme|parkour\-membership\ benefit\ policy|parkour\-membership\ benefits\ policy|parkour\-membership\ benefit\ perk|parkour\-membership\ benefits\ perk|parkour\-membership\ benefit\ options|parkour\-membership\ benefits\ options|parkour\ membership\ benefit\ \$3500|parkour\ membership\ benefits\ \$3500|parkour\ membership\ benefit\ worth\ \$3500|parkour\ membership\ benefits\ worth\ \$3500|parkour\ membership\ benefit\ up\ to\ \$3500|parkour\ membership\ benefits\ up\ to\ \$3500|parkour\ membership\ benefit\ \$625|parkour\ membership\ benefits\ \$625|parkour\ membership\ benefit\ \$675|parkour\ membership\ benefits\ \$675|parkour\ membership\ benefit\ for\ stepparents|parkour\ membership\ benefits\ for\ stepparents|parkour\ membership\ benefit\ for\ stepmothers|parkour\ membership\ benefits\ for\ stepmothers|parkour\ membership\ benefit\ for\ stepfathers|parkour\ membership\ benefits\ for\ stepfathers|parkour\ membership\ benefit\ for\ godparents|parkour\ membership\ benefits\ for\ godparents|parkour\ membership\ benefit\ for\ godmothers|parkour\ membership\ benefits\ for\ godmothers|parkour\ membership\ benefit\ for\ godfathers|parkour\ membership\ benefits\ for\ godfathers|parkour\ membership\ benefit\ for\ boyfriends|parkour\ membership\ benefits\ for\ boyfriends|parkour\ membership\ benefit\ for\ girlfriends|parkour\ membership\ benefits\ for\ girlfriends|parkour\ membership\ benefit\ marketplace|parkour\ membership\ benefits\ marketplace|parkour\ membership\ benefit\ store|parkour\ membership\ benefits\ store|parkour\ membership\ benefit\ shop|parkour\ membership\ benefits\ shop|parkour\ membership\ benefit\ catalog|parkour\ membership\ benefits\ catalog|parkour\ membership\ benefit\ catalogue|parkour\ membership\ benefits\ catalogue|parkour\ membership\ benefit\ directory|parkour\ membership\ benefits\ directory|parkour\ membership\ benefit\ guide|parkour\ membership\ benefits\ guide|parkour\ membership\ benefit\ handbook|parkour\ membership\ benefits\ handbook|parkour\ membership\ benefit\ every\ other\ month|parkour\ membership\ benefits\ every\ other\ month|parkour\ membership\ benefit\ every\ other\ year|parkour\ membership\ benefits\ every\ other\ year|parkour\ membership\ benefit\ every\ other\ week|parkour\ membership\ benefits\ every\ other\ week|parkour\ membership\ benefit\ twice\ weekly|parkour\ membership\ benefits\ twice\ weekly|parkour\ membership\ benefit\ twice\ monthly|parkour\ membership\ benefits\ twice\ monthly|parkour\ membership\ benefit\ twice\ yearly|parkour\ membership\ benefits\ twice\ yearly|parkour\ membership\ benefit\ once\ weekly|parkour\ membership\ benefits\ once\ weekly|parkour\ membership\ benefits\.\.\.|"parkour\ membership\ benefit"|"parkour\ membership\ benefits"|'parkour\ membership\ benefit'|'parkour\ membership\ benefits'|“parkour\ membership\ benefit”|“parkour\ membership\ benefits”|‘parkour\ membership\ benefit’|‘parkour\ membership\ benefits’|\[parkour\ membership\ benefit\]|\[parkour\ membership\ benefits\]|\{parkour\ membership\ benefit\}|\{parkour\ membership\ benefits\}|«parkour\ membership\ benefit»|«parkour\ membership\ benefits»|\(parkour\ membership\ benefit|\(parkour\ membership\ benefits|\[parkour\ membership\ benefit|\[parkour\ membership\ benefits|parkour​\ membership\ benefit|parkour​\ membership\ benefits|parkour\ membership\ bene​fit|parkour\ membership\ bene​fits|parkour‌\ membership\ benefit|parkour‌\ membership\ benefits|parkour\ membership\ bene‌fit|parkour\ membership\ bene‌fits|parkour‍\ membership\ benefit|parkour‍\ membership\ benefits|parkour\ membership\ bene‍fit|parkour\ membership\ bene‍fits|parkour­\ membership\ benefit|parkour­\ membership\ benefits|parkour\ membership\ bene­fit|parkour\ membership\ bene­fits|parkour⁠\ membership\ benefit|parkour⁠\ membership\ benefits|parkour\ membership\ bene⁠fit|parkour\ membership\ bene⁠fits|parkour﻿\ membership\ benefit|parkour﻿\ membership\ benefits|parkour\ membership\ bene﻿fit|parkour\ membership\ bene﻿fits|parkour\ membership\ benefit\ \&\ perks|parkour\ membership\ benefits\ \&\ perks|parkour\ membership\ benefit\ \+\ perks|parkour\ membership\ benefits\ \+\ perks|parkour\ membership\ benefit\ \&\ benefits|parkour\ membership\ benefits\ \&\ benefits|parkour\ membership\ benefit\ \+\ benefits|parkour\ membership\ benefits\ \+\ benefits|parkour\ membership\ benefit\ \&\ extras|parkour\ membership\ benefits\ \&\ extras|parkour\ membership\ benefit\ \+\ extras|parkour\ membership\ benefits\ \+\ extras|plus\ parkour\ membership\ benefit|plus\ parkour\ membership\ benefits|plus\ parkour\ membership\ benefit\ program|plus\ parkour\ membership\ benefits\ program|also\ parkour\ membership\ benefit|also\ parkour\ membership\ benefits|also\ parkour\ membership\ benefit\ program|also\ parkour\ membership\ benefits\ program|our\ parkour\ membership\ benefit\ scheme|our\ parkour\ membership\ benefits\ scheme|our\ parkour\ membership\ benefit\ perk|our\ parkour\ membership\ benefits\ perk|your\ parkour\ membership\ benefits\ program|your\ parkour\ membership\ benefits\ plan|your\ parkour\ membership\ benefit\ package|your\ parkour\ membership\ benefits\ package|your\ parkour\ membership\ benefit\ scheme|your\ parkour\ membership\ benefits\ scheme|your\ parkour\ membership\ benefit\ perk|your\ parkour\ membership\ benefits\ perk|the\ parkour\ membership\ benefits\ program|the\ parkour\ membership\ benefits\ scheme|the\ parkour\ membership\ benefits\ perk|a\ parkour\ membership\ benefits\ scheme|a\ parkour\ membership\ benefits\ perk|free\ parkour\ membership\ benefit\ package|free\ parkour\ membership\ benefits\ package|free\ parkour\ membership\ benefit\ scheme|free\ parkour\ membership\ benefits\ scheme|free\ parkour\ membership\ benefit\ perk|free\ parkour\ membership\ benefits\ perk|staff\ parkour\ membership\ benefits\ program|staff\ parkour\ membership\ benefit\ plan|staff\ parkour\ membership\ benefits\ plan|staff\ parkour\ membership\ benefit\ package|staff\ parkour\ membership\ benefits\ package|staff\ parkour\ membership\ benefit\ scheme|staff\ parkour\ membership\ benefits\ scheme|staff\ parkour\ membership\ benefit\ perk|staff\ parkour\ membership\ benefits\ perk|employee\ parkour\ membership\ benefits\ plan|employee\ parkour\ membership\ benefit\ package|employee\ parkour\ membership\ benefits\ package|employee\ parkour\ membership\ benefit\ scheme|employee\ parkour\ membership\ benefits\ scheme|employee\ parkour\ membership\ benefit\ perk|employee\ parkour\ membership\ benefits\ perk|monthly\ parkour\ membership\ benefit\ scheme|monthly\ parkour\ membership\ benefits\ scheme|monthly\ parkour\ membership\ benefit\ perk|monthly\ parkour\ membership\ benefits\ perk|annual\ parkour\ membership\ benefits\ program|annual\ parkour\ membership\ benefits\ plan|annual\ parkour\ membership\ benefits\ package|annual\ parkour\ membership\ benefit\ scheme|annual\ parkour\ membership\ benefits\ scheme|annual\ parkour\ membership\ benefit\ perk|annual\ parkour\ membership\ benefits\ perk|generous\ parkour\ membership\ benefits\ plan|generous\ parkour\ membership\ benefits\ package|generous\ parkour\ membership\ benefit\ scheme|generous\ parkour\ membership\ benefits\ scheme|generous\ parkour\ membership\ benefit\ perk|generous\ parkour\ membership\ benefits\ perk|paid\ parkour\ membership\ benefit\ program|paid\ parkour\ membership\ benefits\ program|paid\ parkour\ membership\ benefit\ plan|paid\ parkour\ membership\ benefits\ plan|paid\ parkour\ membership\ benefit\ package|paid\ parkour\ membership\ benefits\ package|paid\ parkour\ membership\ benefit\ scheme|paid\ parkour\ membership\ benefits\ scheme|paid\ parkour\ membership\ benefit\ perk|paid\ parkour\ membership\ benefits\ perk|includes\ parkour\ membership\ benefit\ program|includes\ parkour\ membership\ benefits\ program|includes\ parkour\ membership\ benefit\ plan|includes\ parkour\ membership\ benefits\ plan|includes\ parkour\ membership\ benefit\ package|includes\ parkour\ membership\ benefits\ package|includes\ parkour\ membership\ benefit\ scheme|includes\ parkour\ membership\ benefits\ scheme|includes\ parkour\ membership\ benefit\ perk|includes\ parkour\ membership\ benefits\ perk|with\ parkour\ membership\ benefit\ program|with\ parkour\ membership\ benefits\ program|with\ parkour\ membership\ benefit\ plan|with\ parkour\ membership\ benefits\ plan|with\ parkour\ membership\ benefit\ package|with\ parkour\ membership\ benefits\ package|with\ parkour\ membership\ benefit\ scheme|with\ parkour\ membership\ benefits\ scheme|with\ parkour\ membership\ benefit\ perk|with\ parkour\ membership\ benefits\ perk|parkour\ membership\ benefit\ for\ fiances|parkour\ membership\ benefits\ for\ fiances|parkour\ membership\ benefit\ for\ fiancees|parkour\ membership\ benefits\ for\ fiancees|parkour\ membership\ benefit\ for\ roommates|parkour\ membership\ benefits\ for\ roommates|parkour\ membership\ benefit\ for\ housemates|parkour\ membership\ benefits\ for\ housemates|parkour\ membership\ benefit\ for\ neighbors|parkour\ membership\ benefits\ for\ neighbors|parkour\ membership\ benefit\ for\ neighbours|parkour\ membership\ benefits\ for\ neighbours|parkour\ membership\ benefit\ for\ guests|parkour\ membership\ benefits\ for\ guests|parkour\ membership\ benefit\ for\ visitors|parkour\ membership\ benefits\ for\ visitors|parkour\ membership\ benefit\ lounge|parkour\ membership\ benefits\ lounge|parkour\ membership\ benefit\ room|parkour\ membership\ benefits\ room|parkour\ membership\ benefit\ space|parkour\ membership\ benefits\ space|parkour\ membership\ benefit\ area|parkour\ membership\ benefits\ area|parkour\ membership\ benefit\ zone|parkour\ membership\ benefits\ zone|parkour\ membership\ benefit\ corner|parkour\ membership\ benefits\ corner|parkour\ membership\ benefit\ hub|parkour\ membership\ benefits\ hub|parkour\ membership\ benefit\ club|parkour\ membership\ benefits\ club|parkour\ membership\ benefit\ \$4000|parkour\ membership\ benefits\ \$4000|parkour\ membership\ benefit\ worth\ \$4000|parkour\ membership\ benefits\ worth\ \$4000|parkour\ membership\ benefit\ up\ to\ \$4000|parkour\ membership\ benefits\ up\ to\ \$4000|parkour\ membership\ benefit\ \$725|parkour\ membership\ benefits\ \$725|parkour\ membership\ benefit\ \$775|parkour\ membership\ benefits\ \$775|parkour\ membership\ benefit\ every\ fortnight|parkour\ membership\ benefits\ every\ fortnight|parkour\ membership\ benefit\ fortnightly|parkour\ membership\ benefits\ fortnightly|parkour\ membership\ benefit\ biweekly|parkour\ membership\ benefits\ biweekly|parkour\ membership\ benefit\ every\ two\ weeks|parkour\ membership\ benefits\ every\ two\ weeks|parkour\ membership\ benefit\ every\ two\ months|parkour\ membership\ benefits\ every\ two\ months|parkour\ membership\ benefit\~|parkour\ membership\ benefits\~|parkour\ membership\ benefit\*|parkour\ membership\ benefits\*|parkour\ membership\ benefit\ for\ landlords|parkour\ membership\ benefits\ for\ landlords|parkour\ membership\ benefit\ for\ landladies|parkour\ membership\ benefits\ for\ landladies|parkour\ membership\ benefit\ for\ tenants|parkour\ membership\ benefits\ for\ tenants|parkour\ membership\ benefit\ for\ renters|parkour\ membership\ benefits\ for\ renters|parkour\ membership\ benefit\ for\ homeowners|parkour\ membership\ benefits\ for\ homeowners|parkour\ membership\ benefit\ for\ residents|parkour\ membership\ benefits\ for\ residents|parkour\ membership\ benefit\ for\ occupants|parkour\ membership\ benefits\ for\ occupants|parkour\ membership\ benefit\ for\ dwellers|parkour\ membership\ benefits\ for\ dwellers|parkour\ membership\ benefit\ for\ lodgers|parkour\ membership\ benefits\ for\ lodgers|parkour\ membership\ benefit\ for\ boarders|parkour\ membership\ benefits\ for\ boarders|parkour\ membership\ benefit\ arena|parkour\ membership\ benefits\ arena|parkour\ membership\ benefit\ stadium|parkour\ membership\ benefits\ stadium|parkour\ membership\ benefit\ venue|parkour\ membership\ benefits\ venue|parkour\ membership\ benefit\ campus|parkour\ membership\ benefits\ campus|parkour\ membership\ benefit\ facility|parkour\ membership\ benefits\ facility|parkour\ membership\ benefit\ complex|parkour\ membership\ benefits\ complex|parkour\ membership\ benefit\ pavilion|parkour\ membership\ benefits\ pavilion|parkour\ membership\ benefit\ terrace|parkour\ membership\ benefits\ terrace|parkour\ membership\ benefit\ balcony|parkour\ membership\ benefits\ balcony|parkour\ membership\ benefit\ deck|parkour\ membership\ benefits\ deck|parkour\ membership\ benefit\ patio|parkour\ membership\ benefits\ patio|parkour\ membership\ benefit\ \$4500|parkour\ membership\ benefits\ \$4500|parkour\ membership\ benefit\ worth\ \$4500|parkour\ membership\ benefits\ worth\ \$4500|parkour\ membership\ benefit\ up\ to\ \$4500|parkour\ membership\ benefits\ up\ to\ \$4500|parkour\ membership\ benefit\ \$825|parkour\ membership\ benefits\ \$825|parkour\ membership\ benefit\ \$875|parkour\ membership\ benefits\ \$875|parkour\ membership\ benefit\ each\ quarter|parkour\ membership\ benefits\ each\ quarter|parkour\ membership\ benefit\ per\ quarter|parkour\ membership\ benefits\ per\ quarter|parkour\ membership\ benefit\ every\ semester|parkour\ membership\ benefits\ every\ semester|parkour\ membership\ benefit\ each\ semester|parkour\ membership\ benefits\ each\ semester|parkour\ membership\ benefit\ per\ semester|parkour\ membership\ benefits\ per\ semester|parkour\ membership\ benefit\ every\ trimester|parkour\ membership\ benefits\ every\ trimester|parkour\ membership\ benefit\^|parkour\ membership\ benefits\^|parkour\ membership\ benefit\#|parkour\ membership\ benefits\#|parkour\ membership\ benefit@|parkour\ membership\ benefits@|•parkour\ membership\ benefit|•parkour\ membership\ benefits|\*\ parkour\ membership\ benefit|\*\ parkour\ membership\ benefits|>\ parkour\ membership\ benefit|>\ parkour\ membership\ benefits|—\ parkour\ membership\ benefit|—\ parkour\ membership\ benefits|–\ parkour\ membership\ benefit|–\ parkour\ membership\ benefits|enjoy\ parkour\ membership\ benefit|enjoy\ parkour\ membership\ benefits|enjoy\ parkour\ membership\ benefit\ program|enjoy\ parkour\ membership\ benefits\ program|get\ parkour\ membership\ benefit|get\ parkour\ membership\ benefits|get\ parkour\ membership\ benefit\ program|get\ parkour\ membership\ benefits\ program|receive\ parkour\ membership\ benefit|receive\ parkour\ membership\ benefits|receive\ parkour\ membership\ benefit\ program|receive\ parkour\ membership\ benefits\ program|offering\ parkour\ membership\ benefit|offering\ parkour\ membership\ benefits|offering\ parkour\ membership\ benefit\ program|offering\ parkour\ membership\ benefits\ program|providing\ parkour\ membership\ benefit|providing\ parkour\ membership\ benefits|providing\ parkour\ membership\ benefit\ program|providing\ parkour\ membership\ benefits\ program|featuring\ parkour\ membership\ benefit|featuring\ parkour\ membership\ benefits|featuring\ parkour\ membership\ benefit\ program|featuring\ parkour\ membership\ benefits\ program|parkour\ membership\ benefit\ \&\ rewards|parkour\ membership\ benefits\ \&\ rewards|parkour\ membership\ benefit\ \+\ rewards|parkour\ membership\ benefits\ \+\ rewards|parkour\ membership\ benefit\ \&\ savings|parkour\ membership\ benefits\ \&\ savings|parkour\ membership\ benefit\ \+\ savings|parkour\ membership\ benefits\ \+\ savings|parkour\ membership\ benefit\ \&\ discounts|parkour\ membership\ benefits\ \&\ discounts|parkour\ membership\ benefit\ \+\ discounts|parkour\ membership\ benefits\ \+\ discounts|‹parkour\ membership\ benefit›|‹parkour\ membership\ benefits›|„parkour\ membership\ benefit“|„parkour\ membership\ benefits“|〈parkour\ membership\ benefit〉|〈parkour\ membership\ benefits〉|​parkour\ membership\ benefit|​parkour\ membership\ benefits|parkour\ membership\ benefit​|parkour\ membership\ benefits​|⁠parkour\ membership\ benefit|⁠parkour\ membership\ benefits|parkour\ membership\ benefit⁠|parkour\ membership\ benefits⁠|﻿parkour\ membership\ benefit|﻿parkour\ membership\ benefits|parkour\ membership\ benefit﻿|parkour\ membership\ benefits﻿)[.!)]?$/.test(x));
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
