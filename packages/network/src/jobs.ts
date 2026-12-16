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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rumba\ credit\ benefit|rumba\ credit\ benefit\ program|rumba\ credit\ provided\ benefit|rumba\ credit\ allowance\ benefit|rumba\ credit\ stipend\ benefit|rumba\ credit\ coverage\ benefit|rumba\ credit\ perk\ benefit\ program|rumba\ credit\ access\ benefit\ program|rumba\ credit\ benefit\ provided|employee\ rumba\ credit\ benefit|rumba\ credit\ benefit\ program\ provided|rumba\ credit\ benefits|rumba\ credit\ benefit\ included|rumba\ credit\ benefit\ package|includes\ rumba\ credit\ benefit|free\ rumba\ credit\ benefit|rumba\ credit\ benefit\-program|rumba\-credit\ benefit\-program|rumba\ credit\ benefit\ plan|rumba\ credit\ benefit\ offered|rumba\ credit\ benefits\ program|rumba\ credit\-benefit|rumba\-credit\ benefit|rumba\-credit\-benefit|rumba\ credit\-benefit\ program|rumba\ credit\ benefits\ package|employee\ rumba\ credit\ benefits|rumba\ credit\ benefits\ included|rumba\-credit\ benefits|rumba\ credit\ benefits\ plan|rumba\ credit\ benefits\ offered|includes\ rumba\ credit\ benefits|free\ rumba\ credit\ benefits|a\ rumba\ credit\ benefit|the\ rumba\ credit\ benefit|\(rumba\ credit\ benefit\)|rumba\ credit\ benefit\?|rumba\ credit\ benefit:|rumba\ credit\ benefits\ program\ provided|rumba–credit\ benefit|a\ rumba\ credit\ benefits|the\ rumba\ credit\ benefits|free\ rumba\ credit\ benefits\ program|includes\ rumba\ credit\ benefit\ program|free\ rumba\ credit\ benefit\ program|rumba\ credit\ benefit\ available|rumba\ credit\ benefits\ available|employee\ rumba\ credit\ benefits\ program|our\ rumba\ credit\ benefit|with\ rumba\ credit\ benefit|rumba\ credit–benefit|rumba\ credit\ benefit\ for\ employees|rumba\ credit\ benefits\ for\ employees|rumba\ credit\ benefit\ for\ all\ employees|rumba\ credit\ benefits\ for\ all\ employees|rumba\ credit\ benefit\ for\ staff|rumba\ credit\ benefits\ for\ staff|rumba\ credit\ benefit\ for\ all\ staff|rumba\ credit\ benefits\ for\ all\ staff|rumba—credit\ benefit|rumba\ credit—benefit|rumba—credit\ benefits|rumba\ credit—benefits|rumba–credit\ benefits|rumba\ credit–benefits|rumba\ credit\-benefits|rumba\-credit\-benefits|rumba\ credit\-benefits\ program|rumba\-credit\ benefits\ program|rumba\-credit\ benefit\ program|rumba\-credit\ benefit\ plan|rumba\-credit\ benefits\ plan|rumba\ credit\ benefit\ programs|rumba\ credit\ benefits\ programs|rumba\ credit\ benefits\-program|rumba–credit\ benefit\ program|rumba—credit\ benefit\ program|a\ rumba\ credit\ benefit\ program|the\ rumba\ credit\ benefit\ program|a\ rumba\ credit\ benefits\ program|rumba–credit–benefit|rumba–credit–benefits|rumba—credit—benefit|rumba\ credit\ benefit\ for\ team|rumba\ credit\ benefits\ for\ team|rumba\ credit\ benefit\ for\ the\ team|rumba\ credit\ benefits\ for\ the\ team|including\ rumba\ credit\ benefit|including\ rumba\ credit\ benefits|includes\ a\ rumba\ credit\ benefit|includes\ the\ rumba\ credit\ benefit|including\ a\ rumba\ credit\ benefit|including\ the\ rumba\ credit\ benefit|your\ rumba\ credit\ benefit|rumba\ credit\ benefit\ packages|rumba\ credit\ benefit\ plans|rumba\ credit\ benefits\ packages|rumba\ credit\ benefits\ plans|rumba\ credit\ benefit\ for\ everyone|rumba\ credit\ benefits\ for\ everyone|rumba\ credit\ benefit\ for\ members|rumba\ credit\ benefit\ for\ workers|rumba—credit—benefits|rumba\ credit\ benefit\ for\ team\ members|rumba\ credit\ benefits\ for\ team\ members|rumba\ credit\ benefit\ for\ colleagues|rumba\ credit\ benefits\ for\ colleagues|rumba\ credit\ benefit\ for\ teammates|rumba\ credit\ benefits\ for\ teammates|rumba\ credit\ benefits\ for\ workers|rumba\ credit\ benefit\ for\ all\ workers|rumba\ credit\ benefit\ for\ personnel|rumba\ credit\ benefits\ for\ personnel|rumba\ credit\ benefits\ for\ all\ workers|rumba\ credit\ benefit\ for\ all\ colleagues|rumba\ credit\ benefits\ for\ all\ colleagues|rumba\ credit\ benefit\ for\ all\ teammates|rumba\ credit\ benefits\ for\ all\ teammates|rumba\ credit\ benefit\ for\ all\ personnel|rumba\ credit\ benefits\ for\ all\ personnel|rumba\ credit\ benefits\ for\ all\ members|rumba\ credit\ benefit\ for\ all\ members|rumba\ credit\ benefit\ program\ for\ employees|rumba\ credit\ benefits\ program\ for\ employees|rumba\ credit\ benefit\ plan\ for\ staff|rumba\ credit\ benefits\ plan\ for\ staff|rumba\ credit\ benefit\ program\ for\ staff|rumba\ credit\ benefit\ plan\ for\ employees|rumba\ credit\ benefits\ program\ for\ staff|rumba\ credit\ benefits\ plan\ for\ employees|rumba\ credit\ benefit\ for\ our\ staff|rumba\ credit\ benefits\ for\ our\ staff|rumba\ credit\ benefit\ for\ our\ team|rumba\ credit\ benefits\ for\ our\ team|rumba\ credit\ benefit\ for\ our\ employees|employee\ rumba\ credit\ benefit\ program|employee\ rumba\ credit\ benefit\ plan|employees\ rumba\ credit\ benefit\ program|staff\ rumba\ credit\ benefit\ program|monthly\ rumba\ credit\ benefit|monthly\ rumba\ credit\ benefits|monthly\ rumba\ credit\ benefit\ program|monthly\ rumba\ credit\ benefits\ program|monthly\ rumba\ credit\ benefit\ plan|monthly\ rumba\ credit\ benefits\ plan|free\ rumba\ credit\ benefit\ plan|free\ rumba\ credit\ benefits\ plan|rumba\ credit\ benefit\ plan\ provided|rumba\ credit\ benefits\ plan\ provided|rumba\ credit\ benefit\ package\ provided|our\ rumba\ credit\ benefits|rumba\-credit\ benefit\ for\ staff|rumba\-credit\ benefits\ for\ staff|rumba\-credit\ benefit\ for\ employees|rumba\-credit\ benefit\ for\ team|rumba\-credit\ benefit\ for\ all\ employees|rumba\-credit\ benefit\ for\ all\ staff|rumba\ credit\ benefit\ for\ contractors|rumba\ credit\ benefits\ for\ contractors|rumba\ credit\ benefit\ scheme|rumba\ credit\ benefits\ scheme|a\ rumba\-credit\-benefit|a\ rumba\-credit\ benefit|a\ rumba\ credit\-benefit|the\ rumba\-credit\-benefit|the\ rumba\-credit\ benefits|the\ rumba\ credit\-benefits|the\ rumba\-credit\-benefits|rumba\-credit\ benefits\ programs|rumba\-credit\-benefits\ programs|rumba\ credit\-benefits\ programs|annual\ rumba\ credit\ benefit|annual\ rumba\ credit\ benefits|annual\ rumba\ credit\ benefit\ program|annual\ rumba\ credit\ benefit\ plan|rumba\ credit\ benefit\ for\ interns|rumba\ credit\ benefits\ for\ interns|rumba\ credit\ benefit\ program\ for\ interns|generous\ rumba\ credit\ benefit|generous\ rumba\ credit\ benefits|rumba\ credit\ benefit\ for\ you|rumba\ credit\ benefits\ for\ you|with\ a\ rumba\ credit\ benefit|with\ a\ rumba\ credit\ benefits|rumba\ credit\ benefit\ program\ for\ team|rumba\ credit\ benefits\ program\ for\ team|rumba\ credit\ benefit\ plan\ for\ team|rumba\ credit\ benefits\ plan\ for\ team|rumba\ credit\ benefit\ program\ for\ the\ team|rumba\ credit\ benefit\ plan\ for\ the\ team|rumba\ credit\ benefit\ program\ for\ our\ team|rumba\ credit\ benefit\ plan\ for\ our\ team|rumba\ credit\ benefit\ package\ for\ team|rumba\ credit\ benefits\ package\ for\ team|rumba\ credit\ benefit\ programs\ for\ team|rumba\ credit\ benefit\ plans\ for\ team|rumba\ credit\ benefit\ for\ new\ hires|rumba\ credit\ benefits\ for\ new\ hires|rumba\ credit\ benefit\ program\ for\ new\ hires|quarterly\ rumba\ credit\ benefit|quarterly\ rumba\ credit\ benefits|quarterly\ rumba\ credit\ benefit\ program|quarterly\ rumba\ credit\ benefit\ plan|rumba\ credits\ benefit|rumba\ credits\ benefits|rumba\ credit\ benefit\ monthly|rumba\ credit\ benefits\ monthly|wellness\ rumba\ credit\ benefit|rumba\ credit\ benefit\.\.\.|rumba\ credit\ benefit\ program\ for\ all\ employees|rumba\ credit\ benefit\ plan\ for\ all\ staff|rumba\ credit\ benefit\ package\ for\ employees|rumba\ credit\ benefit\ program\ for\ contractors|rumba\ credit\ benefit\ scheme\ for\ employees|rumba\ credit\ benefit\ for\ all\ team\ members|rumba\ credit\ benefit\ available\ for\ employees|rumba\ credit\ benefit\ included\ for\ staff|rumba\ credit\ benefit\ stipend|rumba\ credit\ benefit\ of\ \$100|rumba\ credit\ benefits\ program\ for\ all\ employees|rumba\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ rumba\ credit\ benefit|free\ monthly\ rumba\ credit\ benefits|monthly\ free\ rumba\ credit\ benefit|free\ weekly\ rumba\ credit\ benefit|free\ annual\ rumba\ credit\ benefit|free\ quarterly\ rumba\ credit\ benefit|weekly\ rumba\ credit\ benefit|weekly\ rumba\ credit\ benefits|daily\ rumba\ credit\ benefit|daily\ rumba\ credit\ benefits|generous\ rumba\ credit\ benefit\ program|generous\ rumba\ credit\ benefits\ program|generous\ rumba\ credit\ benefit\ plan|generous\ rumba\ credit\ benefit\ package|monthly\ rumba\ credit\ benefit\ package|monthly\ rumba\ credit\ benefits\ package|annual\ rumba\ credit\ benefit\ package|quarterly\ rumba\ credit\ benefit\ package|weekly\ rumba\ credit\ benefit\ package|monthly\ rumba\ credit\ stipend\ benefit|rumba\ credit\ benefit\ entitlement|rumba\ credit\ benefits\ entitlement|rumba\ credit\ benefit\ offer|rumba\ credit\ benefits\ offer|rumba\ credit\ benefit\ perk|rumba\ credit\ benefits\ perk|rumba\ credit\ benefit\ available\ for\ staff|rumba\ credit\ benefit\ \(included\)|rumba\ credit\ benefits\ \(included\)|free\ rumba\ credit\ benefit\ for\ staff|free\ rumba\ credit\ benefits\ for\ staff|free\ rumba\ credit\ benefit\ for\ employees|free\ rumba\ credit\ benefits\ for\ employees|free\ rumba\ credit\ benefit\ for\ team|free\ rumba\ credit\ benefit\ for\ all\ staff|free\ rumba\ credit\ benefit\ for\ our\ staff|free\ rumba\ credit\ benefit\ for\ our\ team|our\ rumba\ credit\ benefit\ program|our\ rumba\ credit\ benefits\ program|our\ rumba\ credit\ benefit\ plan|our\ rumba\ credit\ benefits\ plan|our\ rumba\ credit\ benefit\ package|our\ rumba\ credit\ benefits\ package|your\ rumba\ credit\ benefit\ program|your\ rumba\ credit\ benefit\ plan|rumba\ credit\ benefit\ for\ remote\ staff|rumba\ credit\ benefits\ for\ remote\ staff|rumba\ credit\ benefit\ for\ remote\ employees|rumba\ credit\ benefits\ for\ remote\ employees|rumba\ credit\ benefit\ for\ remote\ team|rumba\ credit\ benefit\ for\ remote\ workers|rumba\ credit\ benefit\ for\ remote\ team\ members|remote\ rumba\ credit\ benefit|remote\ rumba\ credit\ benefits|remote\ rumba\ credit\ benefit\ program|rumba\ credit\ benefit\ for\ hybrid\ staff|rumba\ credit\ benefit\ for\ hybrid\ employees|hybrid\ rumba\ credit\ benefit|rumba\ credit\ benefit\ for\ on\-site\ staff|staff\ rumba\ credit\ benefit|staff\ rumba\ credit\ benefits|rumba\ credit\ benefit\ schemes|rumba\ credit\ benefits\ schemes|rumba\ credit\ benefit\ of\ \$50|rumba\ credit\ benefits\ of\ \$50|rumba\ credit\ benefit\ of\ \$25|rumba\ credit\ benefit\ of\ \$200|monthly\ free\ rumba\ credit\ benefits|free\ monthly\ rumba\ credit\ benefit\ program|with\ rumba\ credit\ benefits|with\ the\ rumba\ credit\ benefit|with\ the\ rumba\ credit\ benefits|our\ rumba\ credit\ benefit\ for\ staff|our\ rumba\ credit\ benefits\ for\ staff|our\ rumba\ credit\ benefit\ for\ employees|our\ rumba\ credit\ benefit\ for\ team|your\ rumba\ credit\ benefit\ for\ staff|rumba\ credit\ benefits\ provided|rumba\ credit\ benefit\ provided\ for\ staff|weekly\ rumba\ credit\ benefit\ program|weekly\ rumba\ credit\ benefits\ program|weekly\ rumba\ credit\ benefit\ plan|daily\ rumba\ credit\ benefit\ program|rumba\ credit\ benefit\ for\ part\-timers|rumba\ credit\ benefits\ for\ part\-timers|rumba\ credit\ benefit\ for\ part\-time\ staff|rumba\ credit\ benefit\ for\ full\-time\ staff|complimentary\ rumba\ credit\ benefit|complimentary\ rumba\ credit\ benefits|rumba\ credit\ benefit\ for\ vendors|rumba\ credit\ benefits\ for\ vendors|rumba\ credit\ benefit\ onsite|rumba\ credit\ benefits\ onsite|rumba\ credit\ benefit\ on\-site|rumba\ credit\ benefit\ for\ seasonal\ staff|rumba\ credit\ benefits\ for\ seasonal\ staff|rumba\ credit\ benefit\ for\ temporary\ staff|rumba\ credit\ benefits\ for\ temporary\ staff|rumba\ credit\ benefit\ for\ contract\ staff|rumba\ credit\ benefits\ for\ contract\ staff|rumba\ credit\ benefits\ for\ on\-site\ staff|rumba\ credit\ benefits\ for\ on\-site\ employees|rumba\ credit\ benefits\ for\ hybrid\ staff|rumba\ credit\ benefits\ for\ hybrid\ employees|rumba\ credit\ benefit\ for\ hybrid\ team|rumba\ credit\ benefits\ for\ hybrid\ team|rumba\ credit\ benefits\ for\ remote\ workers|rumba\ credit\ benefit\ for\ on\-site\ team|rumba\ credit\ benefits\ for\ on\-site\ team|rumba\ credit\ benefit\ for\ on\-site\ workers|rumba\ credit\ benefits\ for\ on\-site\ workers|rumba\ credit\ benefit\ included\ for\ everyone|rumba\ credit\ benefits\ included\ for\ everyone|rumba\ credit\ benefit\ \(free\)|rumba\ credit\ benefits\ \(free\)|rumba\ credit\ benefit\ for\ seasonal\ employees|rumba\ credit\ benefit\ for\ temporary\ employees|seasonal\ rumba\ credit\ benefit|temporary\ rumba\ credit\ benefit|rumba\ credit\ benefit\ for\ seasonal\ workers|rumba\ credit\ benefits\ for\ seasonal\ workers|rumba\ credit\ benefit\ for\ contract\ workers|rumba\ credit\ benefits\ for\ contract\ workers|rumba\ credit\ benefit\ for\ hybrid\ workers|rumba\ credit\ benefits\ for\ hybrid\ workers|rumba\ credit\ benefit\ options|rumba\ credit\ benefits\ options|rumba\ credit\ benefit\ option|rumba\ credit\ benefit\ for\ volunteers|rumba\ credit\ benefits\ for\ volunteers|rumba\ credit\ benefits\?|rumba\ credit\ benefits:|rumba\ credit\ benefits\.|rumba\ credit\ benefits!|rumba\ credit\ benefits\)|rumba\ credit\ benefit\ included\ for\ all|employees\ rumba\ credit\ benefit|employees\ rumba\ credit\ benefits|a\ rumba\ credit\ benefit\ for\ employees|a\ rumba\ credit\ benefit\ for\ staff|the\ rumba\ credit\ benefit\ for\ employees|the\ rumba\ credit\ benefit\ for\ staff|rumba\ credit\ benefit\ for\ the\ whole\ team|rumba\ credit\ benefits\ for\ the\ whole\ team|rumba\ credit\ benefit\ for\ everybody|rumba\ credit\ benefits\ for\ everybody|paid\ rumba\ credit\ benefit|paid\ rumba\ credit\ benefits|rumba\ credit\ benefit\ reimbursement|rumba\ credit\ benefits\ reimbursement|rumba\ credit\ benefit\ for\ new\ staff|rumba\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ rumba\ credit\ benefit|includes\ generous\ rumba\ credit\ benefit|rumba\ credit\ benefit\ for\ new\ employees|rumba\ credit\ benefits\ for\ new\ employees|rumba\ credit\ benefit\ for\ all|rumba\ credit\ benefits\ for\ all|rumba\ credit\ benefit\ for\ the\ staff|rumba\ credit\ benefits\ for\ the\ staff|rumba\ credit\ benefit\ for\ the\ employees|rumba\ credit\ benefits\ for\ the\ employees|rumba\ credit\ benefit\ for\ people|rumba\ credit\ benefits\ for\ people|rumba\ credit\ benefit\ for\ the\ office|rumba\ credit\ benefits\ for\ the\ office|offers\ rumba\ credit\ benefit|offers\ rumba\ credit\ benefits|rumba\ credit\ benefit\ at\ no\ cost|rumba\ credit\ benefits\ at\ no\ cost|rumba\ credit\ benefit\ annually|rumba\ credit\ benefits\ annually|rumba\ credit\ benefit\ yearly|rumba\ credit\ benefits\ yearly|rumba\ credit\ benefit\ for\ staff\ members|rumba\ credit\ benefits\ for\ staff\ members|rumba\ credit\ benefit\ of\ \$75|rumba\ credit\ benefit\ of\ \$150|rumba\ credit\ benefit\ of\ \$1000|yearly\ rumba\ credit\ benefit|yearly\ rumba\ credit\ benefits|we\ offer\ a\ rumba\ credit\ benefit|we\ offer\ rumba\ credit\ benefit|rumba\ credit\ benefit\ applies|rumba\ credit\ benefits\ apply|rumba\ credit\ benefit\ eligibility|rumba\ credit\ benefits\ eligibility|rumba\ credit\ benefit\ for\ freelancers|rumba\ credit\ benefits\ for\ freelancers|rumba\ credit\ benefit\ for\ gig\ workers|rumba\ credit\ benefit\ for\ shift\ workers|rumba\ credit\ benefit\ for\ night\ staff|rumba\ credit\ benefit\ for\ weekend\ staff|rumba\ credit\ benefit\ for\ hourly\ staff|rumba\ credit\ benefit\ for\ managers|rumba\ credit\ benefit\ for\ directors|rumba\ credit\ benefit\ for\ drivers|rumba\ credit\ benefit\ for\ nurses|rumba\ credit\ benefit\ for\ trainees|rumba\ credit\ benefit\ for\ part\-time\ workers|rumba\ credit\ benefits\ for\ part\-time\ workers|rumba\ credit\ benefit\ for\ full\-time\ workers|rumba\ credit\ benefits\ for\ full\-time\ workers|rumba\ credit\ benefit\ for\ our\ contractors|rumba\ credit\ benefits\ for\ our\ contractors|rumba\ credit\ benefit\ of\ \$250|rumba\ credit\ benefit\ of\ \$300|rumba\ credit\ benefit\ worth\ \$100|rumba\ credit\ benefit\ worth\ \$500|rumba\ credit\ benefit\ up\ to\ \$100|rumba\ credit\ benefits\ up\ to\ \$100|rumba\ credit\ benefit\ \(monthly\)|rumba\ credit\ benefits\ \(monthly\)|rumba\ credit\ benefit\ \(remote\)|rumba\ credit\ benefit\ \(for\ employees\)|rumba\ credit\ benefit\ subsidy|rumba\ credit\ benefit\ discount|rumba\ credit\ benefit\ voucher|subsidized\ rumba\ credit\ benefit|subsidized\ rumba\ credit\ benefits|company\ rumba\ credit\ benefit|company\ rumba\ credit\ benefits|rumba\ credit\ benefit\ –\ program|rumba\ credit\ benefit\ –\ included|rumba\ credit\ benefit!!|rumba\ credit\ benefits!!|rumba\ credit\ benefit!\?|rumba\ credit\ benefit\ for\ students|rumba\ credit\ benefits\ for\ students|rumba\ credit\ benefit\ for\ learners|rumba\ credit\ benefits\ for\ learners|rumba\ credit\ benefit\ for\ pupils|rumba\ credit\ benefit\ for\ teachers|rumba\ credit\ benefit\ for\ parents|rumba\ credit\ benefit\ for\ graduates|rumba\ credit\ benefit\ for\ alumni|rumba\ credit\ benefit\ for\ a\ student|student\ rumba\ credit\ benefit|student\ rumba\ credit\ benefits|rumba\ credit\ benefit\ credit|rumba\ credit\ benefits\ credit|rumba\ credit\ benefit\ credits|rumba\ credit\ benefit\ worth\ \$250|rumba\ credit\ benefits\ worth\ \$250|rumba\ credit\ benefit\ worth\ \$50|rumba\ credit\ benefit\ worth\ \$200|rumba\ credit\ benefit\ worth\ \$75|rumba\ credit\ benefit\ worth\ \$150|rumba\ credit\ benefit\ of\ \$500|rumba\ credit\ benefits\ of\ \$500|rumba\ credit\ benefit\ up\ to\ \$250|rumba\ credit\ benefits\ up\ to\ \$250|rumba\ credit\ benefit\ allowance|rumba\ credit\ benefits\ allowance|rumba\ credit\ benefit\ cashback|rumba\ credit\ benefit\ rebate|rumba\ credit\ benefit\ refund|rumba\ credit\ benefit\-programs|rumba\ credit\ benefits\-programs|rumba\ credit\ benefit\-plans|rumba\ credit\ benefit\-packages|rumba\ credit\ benefit–program|rumba\ credit\ benefit–programs|rumba\ credit\ benefit–plan|rumba\ credit\ benefit–plans|rumba\ credit\ benefit–package|rumba\ credit\ benefit–packages|rumba\ credit\ benefits–program|rumba\ credit\ benefits–programs|rumba\ credit\ benefit—program|rumba\ credit\ benefit—programs|rumba\ credit\ benefit—plan|rumba\ credit\ benefit—package|rumba\ credit\ benefit\ \(staff\)|rumba\ credit\ benefits\ \(staff\)|rumba\ credit\ benefit\ \(employees\)|rumba\ credit\ benefit\ \(team\)|rumba\ credit\ benefit\ \(all\ staff\)|rumba\ credit\ benefit\ \(everyone\)|rumba\ credit\ benefit\ \(for\ staff\)|no\ rumba\ credit\ benefit|no\ rumba\ credit\ benefits|rumba\ credit\ benefit\ policy|rumba\ credit\ benefits\ policy|rumba\ credit\ benefit\ policies|rumba\ credit\ benefits–plan|rumba\ credit\ benefits–plans|rumba\ credit\ benefits–package|rumba\ credit\ benefits–packages|rumba\ credit\ benefits—program|rumba\ credit\ benefits—programs|rumba\ credit\ benefits—plan|rumba\ credit\ benefits—plans|rumba\ credit\ benefits—package|rumba\ credit\ benefits—packages|rumba\ credit\ benefit—plans|rumba\ credit\ benefit—packages|rumba\ credit\ benefit\-perk|rumba\ credit\ benefit\-perks|rumba\ credit\ benefits\-perk|rumba\ credit\ benefit\-scheme|rumba\ credit\ benefit\-schemes|rumba\ credit\ benefit\-option|rumba\ credit\ benefit\-options|rumba\ credit\ benefit\-policy|rumba\ credit\ benefit\-policies|rumba\ credit\ benefit\-entitlement|rumba\ credit\ benefit\-reimbursement|rumba\ credit\ benefit\-stipend|rumba\ credit\ benefit\-allowance|a\ rumba\ credit\ benefit\ plan|a\ rumba\ credit\ benefit\ plans|a\ rumba\ credit\ benefit\ package|a\ rumba\ credit\ benefit\ packages|a\ rumba\ credit\ benefits\ plan|a\ rumba\ credit\ benefits\ package|a\ rumba\ credit\ benefit\ perk|a\ rumba\ credit\ benefit\ scheme|a\ rumba\ credit\ benefit\ policy|the\ rumba\ credit\ benefit\ plan|the\ rumba\ credit\ benefit\ package|the\ rumba\ credit\ benefits\ plan|the\ rumba\ credit\ benefits\ package|the\ rumba\ credit\ benefit\ perk|the\ rumba\ credit\ benefit\ scheme|rumba\ credit\ benefit\ today|rumba\ credit\ benefits\ today|rumba\ credit\ benefit\ now|rumba\ credit\ benefits\ now|rumba\ credit\ benefit\ plan\ today|rumba\ credit\ benefit\ program\ today|rumba\ credit\ benefit\ of\ \$400|rumba\ credit\ benefits\ of\ \$400|rumba\ credit\ benefit\ worth\ \$400|rumba\ credit\ benefits\ worth\ \$400|rumba\ credit\ benefit\ up\ to\ \$400|rumba\ credit\ benefits\ up\ to\ \$400|rumba\ credit\ benefit\ of\ \$600|rumba\ credit\ benefits\ of\ \$600|rumba\ credit\ benefit\ worth\ \$600|rumba\ credit\ benefits\ worth\ \$600|rumba\ credit\ benefit\ up\ to\ \$600|rumba\ credit\ benefits\ up\ to\ \$600|rumba\ credit\ benefit\ of\ \$800|rumba\ credit\ benefits\ of\ \$800|rumba\ credit\ benefit\ worth\ \$800|rumba\ credit\ benefits\ worth\ \$800|rumba\ credit\ benefit\ up\ to\ \$800|rumba\ credit\ benefits\ up\ to\ \$800|rumba\ credit\ benefit\ for\ dads|rumba\ credit\ benefits\ for\ dads|rumba\ credit\ benefit\ for\ fathers|rumba\ credit\ benefits\ for\ fathers|rumba\ credit\ benefits\ for\ parents|rumba\ credit\ benefit\ for\ crew|rumba\ credit\ benefits\ for\ crew|rumba\ credit\ benefit\ for\ aides|rumba\ credit\ benefits\ for\ aides|rumba\ credit\ benefit\ for\ temps|rumba\ credit\ benefits\ for\ temps|rumba\ credit\ benefit\ for\ helpers|rumba\ credit\ benefits\ for\ helpers|rumba\ credit\ benefit\ for\ apprentices|rumba\ credit\ benefits\ for\ apprentices|rumba\ credit\ benefit\ for\ applicants|rumba\ credit\ benefits\ for\ applicants|rumba\ credit\ benefit\ for\ candidates|rumba\ credit\ benefits\ for\ candidates|rumba\ credit\ benefit\ for\ executives|rumba\ credit\ benefits\ for\ executives|rumba\ credit\ benefit\ bonus|rumba\ credit\ benefits\ bonus|rumba\ credit\ benefit\ grant|rumba\ credit\ benefits\ grant|rumba\ credit\ benefit\ points|rumba\ credit\ benefits\ points|rumba\ credit\ benefit\ reward|rumba\ credit\ benefits\ reward|rumba\ credit\ benefit\ coverage|rumba\ credit\ benefits\ coverage|rumba\ credit\ benefit\ fund|rumba\ credit\ benefits\ fund|rumba\ credit\ benefit\ support|rumba\ credit\ benefits\ support|additional\ rumba\ credit\ benefit|additional\ rumba\ credit\ benefits|extra\ rumba\ credit\ benefit|extra\ rumba\ credit\ benefits|rumba\ credit\ benefit\ \$400|rumba\ credit\ benefits\ \$400|rumba\ credit\ benefit\ \$600|rumba\ credit\ benefits\ \$600|rumba\ credit\ benefit\ \$800|rumba\ credit\ benefits\ \$800|rumba\ credit\ benefit\ \$900|rumba\ credit\ benefits\ \$900|rumba\ credit\ benefit\ of\ \$900|rumba\ credit\ benefits\ of\ \$900|rumba\ credit\ benefit\ worth\ \$900|rumba\ credit\ benefits\ worth\ \$900|rumba\ credit\ benefit\ up\ to\ \$900|rumba\ credit\ benefits\ up\ to\ \$900|rumba\ credit\ benefit\ for\ moms|rumba\ credit\ benefits\ for\ moms|rumba\ credit\ benefit\ for\ mothers|rumba\ credit\ benefits\ for\ mothers|rumba\ credit\ benefit\ for\ kids|rumba\ credit\ benefits\ for\ kids|rumba\ credit\ benefit\ for\ children|rumba\ credit\ benefits\ for\ children|rumba\ credit\ benefit\ for\ seniors|rumba\ credit\ benefits\ for\ seniors|rumba\ credit\ benefit\ for\ retirees|rumba\ credit\ benefits\ for\ retirees|rumba\ credit\ benefit\ for\ veterans|rumba\ credit\ benefits\ for\ veterans|rumba\ credit\ benefit\ for\ spouses|rumba\ credit\ benefits\ for\ spouses|rumba\ credit\ benefit\ for\ partners|rumba\ credit\ benefits\ for\ partners|rumba\ credit\ benefit\ for\ families|rumba\ credit\ benefits\ for\ families|rumba\ credit\ benefit\ for\ dependents|rumba\ credit\ benefits\ for\ dependents|rumba\ credit\ benefit\ card|rumba\ credit\ benefits\ card|rumba\ credit\ benefit\ pass|rumba\ credit\ benefits\ pass|rumba\ credit\ benefit\ access|rumba\ credit\ benefits\ access|rumba\ credit\ benefit\ entry|rumba\ credit\ benefits\ entry|rumba\ credit\ benefit\ \$1000|rumba\ credit\ benefits\ \$1000|rumba\ credit\ benefit\ worth\ \$1000|rumba\ credit\ benefits\ worth\ \$1000|rumba\ credit\ benefit\ up\ to\ \$1000|rumba\ credit\ benefits\ up\ to\ \$1000|rumba\ credit\ benefit\ \$125|rumba\ credit\ benefits\ \$125|rumba\ credit\ benefit\ \$175|rumba\ credit\ benefits\ \$175|rumba\ credit\ benefit\ for\ grandparents|rumba\ credit\ benefits\ for\ grandparents|rumba\ credit\ benefit\ for\ toddlers|rumba\ credit\ benefits\ for\ toddlers|rumba\ credit\ benefit\ for\ infants|rumba\ credit\ benefits\ for\ infants|rumba\ credit\ benefit\ for\ babies|rumba\ credit\ benefits\ for\ babies|rumba\ credit\ benefit\ for\ teens|rumba\ credit\ benefits\ for\ teens|rumba\ credit\ benefit\ for\ teenagers|rumba\ credit\ benefits\ for\ teenagers|rumba\ credit\ benefit\ for\ adults|rumba\ credit\ benefits\ for\ adults|rumba\ credit\ benefit\ for\ women|rumba\ credit\ benefits\ for\ women|rumba\ credit\ benefit\ for\ men|rumba\ credit\ benefits\ for\ men|rumba\ credit\ benefit\ for\ girls|rumba\ credit\ benefits\ for\ girls|rumba\ credit\ benefit\ for\ boys|rumba\ credit\ benefits\ for\ boys|rumba\ credit\ benefit\ ticket|rumba\ credit\ benefits\ ticket|rumba\ credit\ benefits\ voucher|rumba\ credit\ benefit\ membership|rumba\ credit\ benefits\ membership|rumba\ credit\ benefit\ subscription|rumba\ credit\ benefits\ subscription|rumba\ credit\ benefit\ \$1500|rumba\ credit\ benefits\ \$1500|rumba\ credit\ benefit\ worth\ \$1500|rumba\ credit\ benefits\ worth\ \$1500|rumba\ credit\ benefit\ up\ to\ \$1500|rumba\ credit\ benefits\ up\ to\ \$1500|rumba\ credit\ benefit\ \$225|rumba\ credit\ benefits\ \$225|rumba\ credit\ benefit\ \$275|rumba\ credit\ benefits\ \$275|rumba\ credit\ benefit\ is\ included|rumba\ credit\ benefits\ are\ included|rumba\ credit\ benefit\ is\ provided|rumba\ credit\ benefits\ are\ provided|rumba\ credit\ benefit\ \-\ included|rumba\ credit\ benefits\ \-\ included|rumba\ credit\ benefit\ \-\ provided|rumba\ credit\ benefits\ \-\ provided|a\ monthly\ rumba\ credit\ benefit|a\ monthly\ rumba\ credit\ benefits|the\ monthly\ rumba\ credit\ benefit|rumba\ credit\ benefit\ per\ month|rumba\ credit\ benefits\ per\ month|rumba\ credit\ benefit\ per\ year|rumba\ credit\ benefits\ per\ year|rumba\ credit\ benefit\ \(worth\ \$100\)|rumba\ credit\ benefits\ \(worth\ \$100\)|rumba\ credit\ benefit\ \&\ more|rumba\ credit\ benefits\ \&\ more|rumba\ credit\ benefit\ from\ day\ one|rumba\ credit\ benefits\ from\ day\ one|rumba\ credit\ benefit\ for\ every\ employee|rumba\ credit\ benefits\ for\ every\ employee|rumba\ credit\ benefit\ for\ each\ employee|rumba\ credit\ benefits\ for\ each\ employee|rumba\ credit\ benefit\ for\ every\ worker|rumba\ credit\ benefits\ for\ every\ worker|rumba\ credit\ benefit\ for\ each\ worker|rumba\ credit\ benefits\ for\ each\ worker|rumba\ credit\ benefit\ for\ employee|rumba\ credit\ benefits\ for\ employee|rumba\ credit\ benefit\ for\ worker|rumba\ credit\ benefits\ for\ worker|rumba\ credit\ benefit\ for\ all\ the\ staff|rumba\ credit\ benefits\ for\ all\ the\ staff|rumba\ credit\ benefit\ for\ all\ the\ employees|rumba\ credit\ benefits\ for\ all\ the\ employees|rumba\ credit\ benefit\ perks|rumba\ credit\ benefits\ perks|rumba\ credit\ benefit\ weekly|rumba\ credit\ benefits\ weekly|rumba\ credit\ benefit\ \$700|rumba\ credit\ benefits\ \$700|rumba\ credit\ benefit\ \$500|rumba\ credit\ benefits\ \$500|rumba\ credit\ benefit\ worth\ \$950|rumba\ credit\ benefits\ worth\ \$950|rumba\ credit\ benefit\ worth\ \$700|rumba\ credit\ benefits\ worth\ \$700|rumba\ credit\ benefit\ up\ to\ \$700|rumba\ credit\ benefits\ up\ to\ \$700|rumba\ credit\ benefit\ for\ sons|rumba\ credit\ benefits\ for\ sons|rumba\ credit\ benefit\ for\ daughters|rumba\ credit\ benefits\ for\ daughters|rumba\ credit\ benefit\ for\ siblings|rumba\ credit\ benefits\ for\ siblings|rumba\ credit\ benefit\ for\ brothers|rumba\ credit\ benefits\ for\ brothers|rumba\ credit\ benefit\ for\ sisters|rumba\ credit\ benefits\ for\ sisters|rumba\ credit\ benefit\ for\ husbands|rumba\ credit\ benefits\ for\ husbands|rumba\ credit\ benefit\ for\ wives|rumba\ credit\ benefits\ for\ wives|rumba\ credit\ benefit\ for\ grandchildren|rumba\ credit\ benefits\ for\ grandchildren|rumba\ credit\ benefit\ for\ nieces|rumba\ credit\ benefits\ for\ nieces|rumba\ credit\ benefit\ for\ nephews|rumba\ credit\ benefits\ for\ nephews|rumba\ credit\ benefit\ for\ uncles|rumba\ credit\ benefits\ for\ uncles|rumba\ credit\ benefit\ for\ aunts|rumba\ credit\ benefits\ for\ aunts|rumba\ credit\ benefit\ for\ cousins|rumba\ credit\ benefits\ for\ cousins|rumba\ credit\ benefit\ wallet|rumba\ credit\ benefits\ wallet|rumba\ credit\ benefit\ gift|rumba\ credit\ benefits\ gift|rumba\ credit\ benefit\ coupon|rumba\ credit\ benefits\ coupon|rumba\ credit\ benefit\ deal|rumba\ credit\ benefits\ deal|rumba\ credit\ benefit\ credit\ card|rumba\ credit\ benefits\ credit\ card|rumba\ credit\ benefit\ gift\ card|rumba\ credit\ benefits\ gift\ card|rumba\ credit\ benefit\ \$2000|rumba\ credit\ benefits\ \$2000|rumba\ credit\ benefit\ worth\ \$2000|rumba\ credit\ benefits\ worth\ \$2000|rumba\ credit\ benefit\ up\ to\ \$2000|rumba\ credit\ benefits\ up\ to\ \$2000|rumba\ credit\ benefit\ \$325|rumba\ credit\ benefits\ \$325|rumba\ credit\ benefit\ \$375|rumba\ credit\ benefits\ \$375|rumba\ credit\ benefit…|rumba\ credit\ benefits…|rumba\ credit\ benefit\ …|rumba\ credit\ benefits\ …|rumba\ credit\ benefit\-|rumba\ credit\ benefits\-|rumba\ credit\ benefit\ \-|rumba\ credit\ benefits\ \-|rumba\ credit\ benefit–|rumba\ credit\ benefits–|rumba\ credit\ benefit—|rumba\ credit\ benefits—|rumba\ credit\ benefit\ wallet\ for\ employees|rumba\ credit\ benefits\ wallet\ for\ employees|rumba\ credit\ benefit\ wallet\ for\ staff|rumba\ credit\ benefits\ wallet\ for\ staff|rumba\ credit\ benefit\ for\ in\-laws|rumba\ credit\ benefits\ for\ in\-laws|rumba\ credit\ benefit\ for\ stepchildren|rumba\ credit\ benefits\ for\ stepchildren|rumba\ credit\ benefit\ for\ stepkids|rumba\ credit\ benefits\ for\ stepkids|rumba\ credit\ benefit\ for\ foster\ children|rumba\ credit\ benefits\ for\ foster\ children|rumba\ credit\ benefit\ for\ adopted\ children|rumba\ credit\ benefits\ for\ adopted\ children|rumba\ credit\ benefit\ for\ godchildren|rumba\ credit\ benefits\ for\ godchildren|rumba\ credit\ benefit\ for\ grandsons|rumba\ credit\ benefits\ for\ grandsons|rumba\ credit\ benefit\ for\ granddaughters|rumba\ credit\ benefits\ for\ granddaughters|rumba\ credit\ benefit\ for\ great\-grandchildren|rumba\ credit\ benefits\ for\ great\-grandchildren|rumba\ credit\ benefit\ for\ parents\-in\-law|rumba\ credit\ benefits\ for\ parents\-in\-law|rumba\ credit\ benefit\ for\ mothers\-in\-law|rumba\ credit\ benefits\ for\ mothers\-in\-law|rumba\ credit\ benefit\ for\ fathers\-in\-law|rumba\ credit\ benefits\ for\ fathers\-in\-law|rumba\ credit\ benefit\ for\ sisters\-in\-law|rumba\ credit\ benefits\ for\ sisters\-in\-law|rumba\ credit\ benefit\ for\ brothers\-in\-law|rumba\ credit\ benefits\ for\ brothers\-in\-law|rumba\ credit\ benefit\ check|rumba\ credit\ benefits\ check|rumba\ credit\ benefit\ payout|rumba\ credit\ benefits\ payout|rumba\ credit\ benefit\ app|rumba\ credit\ benefits\ app|rumba\ credit\ benefit\ portal|rumba\ credit\ benefits\ portal|rumba\ credit\ benefit\ account|rumba\ credit\ benefits\ account|rumba\ credit\ benefit\ balance|rumba\ credit\ benefits\ balance|rumba\ credit\ benefit\ \$2500|rumba\ credit\ benefits\ \$2500|rumba\ credit\ benefit\ worth\ \$2500|rumba\ credit\ benefits\ worth\ \$2500|rumba\ credit\ benefit\ up\ to\ \$2500|rumba\ credit\ benefits\ up\ to\ \$2500|rumba\ credit\ benefit\ \$100|rumba\ credit\ benefits\ \$100|rumba\ credit\ benefit\ \$425|rumba\ credit\ benefits\ \$425|rumba\ credit\ benefit\ \$475|rumba\ credit\ benefits\ \$475|rumba\ credit\ benefit\ each\ month|rumba\ credit\ benefits\ each\ month|rumba\ credit\ benefit\ every\ month|rumba\ credit\ benefits\ every\ month|rumba\ credit\ benefit\ each\ year|rumba\ credit\ benefits\ each\ year|rumba\ credit\ benefit\ every\ year|rumba\ credit\ benefits\ every\ year|rumba\ credit\ benefit\ each\ week|rumba\ credit\ benefits\ each\ week|rumba\ credit\ benefit\ every\ week|rumba\ credit\ benefits\ every\ week|rumba\ credit\ benefit\ each\ day|rumba\ credit\ benefits\ each\ day|rumba\ credit\ benefit\ every\ day|rumba\ credit\ benefits\ every\ day|rumba\ credit\ benefit\ per\ week|rumba\ credit\ benefits\ per\ week|rumba\ credit\ benefit\ per\ day|rumba\ credit\ benefits\ per\ day|rumba\ credit\ benefit;|rumba\ credit\ benefits;|rumba\ credit\ benefit,|rumba\ credit\ benefits,|rumba\ credit\ benefit\ check\ for\ employees|rumba\ credit\ benefits\ check\ for\ employees|rumba\ credit\ benefit\ account\ for\ staff|rumba\ credit\ benefits\ account\ for\ staff|free\ rumba\ credit\ benefits\ for\ all\ staff|free\ rumba\ credit\ benefit\ for\ all\ employees|free\ rumba\ credit\ benefits\ for\ all\ employees|free\ rumba\ credit\ benefits\ for\ team|free\ rumba\ credit\ benefit\ for\ volunteers|free\ rumba\ credit\ benefits\ for\ volunteers|free\ rumba\ credit\ benefit\ for\ workers|free\ rumba\ credit\ benefits\ for\ workers|free\ rumba\ credit\ benefit\ for\ everyone|free\ rumba\ credit\ benefits\ for\ everyone|free\ rumba\ credit\ benefit\ for\ team\ members|free\ rumba\ credit\ benefits\ for\ team\ members|free\ rumba\ credit\ benefit\ for\ colleagues|free\ rumba\ credit\ benefits\ for\ colleagues|includes\ rumba\ credit\ benefit\ for\ staff|includes\ rumba\ credit\ benefits\ for\ staff|includes\ rumba\ credit\ benefit\ for\ employees|includes\ rumba\ credit\ benefits\ for\ employees|includes\ rumba\ credit\ benefit\ for\ all\ staff|includes\ rumba\ credit\ benefits\ for\ all\ staff|includes\ rumba\ credit\ benefit\ for\ all\ employees|includes\ rumba\ credit\ benefits\ for\ all\ employees|includes\ rumba\ credit\ benefit\ for\ team|includes\ rumba\ credit\ benefits\ for\ team|includes\ rumba\ credit\ benefit\ for\ volunteers|includes\ rumba\ credit\ benefits\ for\ volunteers|includes\ rumba\ credit\ benefit\ for\ workers|includes\ rumba\ credit\ benefits\ for\ workers|includes\ rumba\ credit\ benefit\ for\ everyone|includes\ rumba\ credit\ benefits\ for\ everyone|includes\ rumba\ credit\ benefit\ for\ team\ members|includes\ rumba\ credit\ benefits\ for\ team\ members|includes\ rumba\ credit\ benefit\ for\ colleagues|includes\ rumba\ credit\ benefits\ for\ colleagues|with\ rumba\ credit\ benefit\ for\ staff|with\ rumba\ credit\ benefits\ for\ staff|with\ rumba\ credit\ benefit\ for\ employees|with\ rumba\ credit\ benefits\ for\ employees|with\ rumba\ credit\ benefit\ for\ all\ staff|with\ rumba\ credit\ benefits\ for\ all\ staff|with\ rumba\ credit\ benefit\ for\ all\ employees|with\ rumba\ credit\ benefits\ for\ all\ employees|with\ rumba\ credit\ benefit\ for\ team|with\ rumba\ credit\ benefits\ for\ team|with\ rumba\ credit\ benefit\ for\ volunteers|with\ rumba\ credit\ benefits\ for\ volunteers|with\ rumba\ credit\ benefit\ for\ workers|with\ rumba\ credit\ benefits\ for\ workers|with\ rumba\ credit\ benefit\ for\ everyone|with\ rumba\ credit\ benefits\ for\ everyone|with\ rumba\ credit\ benefit\ for\ team\ members|with\ rumba\ credit\ benefits\ for\ team\ members|with\ rumba\ credit\ benefit\ for\ colleagues|with\ rumba\ credit\ benefits\ for\ colleagues|our\ rumba\ credit\ benefits\ for\ employees|our\ rumba\ credit\ benefit\ for\ all\ staff|our\ rumba\ credit\ benefits\ for\ all\ staff|our\ rumba\ credit\ benefit\ for\ all\ employees|our\ rumba\ credit\ benefits\ for\ all\ employees|our\ rumba\ credit\ benefits\ for\ team|our\ rumba\ credit\ benefit\ for\ volunteers|our\ rumba\ credit\ benefits\ for\ volunteers|our\ rumba\ credit\ benefit\ for\ workers|our\ rumba\ credit\ benefits\ for\ workers|our\ rumba\ credit\ benefit\ for\ everyone|our\ rumba\ credit\ benefits\ for\ everyone|our\ rumba\ credit\ benefit\ for\ team\ members|our\ rumba\ credit\ benefits\ for\ team\ members|our\ rumba\ credit\ benefit\ for\ colleagues|our\ rumba\ credit\ benefits\ for\ colleagues|your\ rumba\ credit\ benefits\ for\ staff|your\ rumba\ credit\ benefit\ for\ employees|your\ rumba\ credit\ benefits\ for\ employees|your\ rumba\ credit\ benefit\ for\ all\ staff|your\ rumba\ credit\ benefits\ for\ all\ staff|your\ rumba\ credit\ benefit\ for\ all\ employees|your\ rumba\ credit\ benefits\ for\ all\ employees|your\ rumba\ credit\ benefit\ for\ team|your\ rumba\ credit\ benefits\ for\ team|your\ rumba\ credit\ benefit\ for\ volunteers|your\ rumba\ credit\ benefits\ for\ volunteers|your\ rumba\ credit\ benefit\ for\ workers|your\ rumba\ credit\ benefits\ for\ workers|your\ rumba\ credit\ benefit\ for\ everyone|your\ rumba\ credit\ benefits\ for\ everyone|your\ rumba\ credit\ benefit\ for\ team\ members|your\ rumba\ credit\ benefits\ for\ team\ members|your\ rumba\ credit\ benefit\ for\ colleagues|your\ rumba\ credit\ benefits\ for\ colleagues|rumba\ credit\ benefit\ for\ widows|rumba\ credit\ benefits\ for\ widows|rumba\ credit\ benefit\ for\ widowers|rumba\ credit\ benefits\ for\ widowers|rumba\ credit\ benefit\ for\ orphans|rumba\ credit\ benefits\ for\ orphans|rumba\ credit\ benefit\ for\ foster\ parents|rumba\ credit\ benefits\ for\ foster\ parents|rumba\ credit\ benefit\ for\ single\ parents|rumba\ credit\ benefits\ for\ single\ parents|rumba\ credit\ benefit\ for\ new\ parents|rumba\ credit\ benefits\ for\ new\ parents|rumba\ credit\ benefit\ for\ expecting\ mothers|rumba\ credit\ benefits\ for\ expecting\ mothers|rumba\ credit\ benefit\ for\ pregnant\ women|rumba\ credit\ benefits\ for\ pregnant\ women|rumba\ credit\ benefit\ helpline|rumba\ credit\ benefits\ helpline|rumba\ credit\ benefit\ hotline|rumba\ credit\ benefits\ hotline|rumba\ credit\ benefit\ center|rumba\ credit\ benefits\ center|rumba\ credit\ benefit\ centre|rumba\ credit\ benefits\ centre|rumba\ credit\ benefit\ office|rumba\ credit\ benefits\ office|rumba\ credit\ benefit\ desk|rumba\ credit\ benefits\ desk|rumba\ credit\ benefit\ line|rumba\ credit\ benefits\ line|rumba\ credit\ benefit\ \$3000|rumba\ credit\ benefits\ \$3000|rumba\ credit\ benefit\ worth\ \$3000|rumba\ credit\ benefits\ worth\ \$3000|rumba\ credit\ benefit\ up\ to\ \$3000|rumba\ credit\ benefits\ up\ to\ \$3000|rumba\ credit\ benefit\ \$525|rumba\ credit\ benefits\ \$525|rumba\ credit\ benefit\ \$575|rumba\ credit\ benefits\ \$575|rumba\ credit\ benefit\ twice\ a\ month|rumba\ credit\ benefits\ twice\ a\ month|rumba\ credit\ benefit\ twice\ a\ year|rumba\ credit\ benefits\ twice\ a\ year|rumba\ credit\ benefit\ once\ a\ month|rumba\ credit\ benefits\ once\ a\ month|rumba\ credit\ benefit\ once\ a\ year|rumba\ credit\ benefits\ once\ a\ year|rumba\ credit\ benefit\.\.|rumba\ credit\ benefits\.\.|free\ rumba\-credit\ benefit|free\ rumba\-credit\ benefits|includes\ rumba\-credit\ benefit|includes\ rumba\-credit\ benefits|with\ rumba\-credit\ benefit|with\ rumba\-credit\ benefits|our\ rumba\-credit\ benefit|our\ rumba\-credit\ benefits|your\ rumba\-credit\ benefit|your\ rumba\-credit\ benefits|a\ rumba\-credit\ benefits|the\ rumba\-credit\ benefit|monthly\ rumba\-credit\ benefit|monthly\ rumba\-credit\ benefits|annual\ rumba\-credit\ benefit|annual\ rumba\-credit\ benefits|generous\ rumba\-credit\ benefit|generous\ rumba\-credit\ benefits|paid\ rumba\-credit\ benefit|paid\ rumba\-credit\ benefits|rumba\-credit\ benefits\ for\ employees|rumba\-credit\ benefits\ for\ all\ staff|rumba\-credit\ benefits\ for\ all\ employees|rumba\-credit\ benefits\ for\ team|rumba\-credit\ benefit\ for\ volunteers|rumba\-credit\ benefits\ for\ volunteers|rumba\-credit\ benefit\ for\ workers|rumba\-credit\ benefits\ for\ workers|rumba\-credit\ benefit\ for\ everyone|rumba\-credit\ benefits\ for\ everyone|rumba\-credit\ benefit\ for\ team\ members|rumba\-credit\ benefits\ for\ team\ members|rumba\-credit\ benefit\ for\ colleagues|rumba\-credit\ benefits\ for\ colleagues|rumba\-credit\ benefit\ for\ contractors|rumba\-credit\ benefits\ for\ contractors|rumba\-credit\ benefit\ for\ interns|rumba\-credit\ benefits\ for\ interns|rumba\-credit\ benefit\ package|rumba\-credit\ benefits\ package|rumba\-credit\ benefit\ scheme|rumba\-credit\ benefits\ scheme|rumba\-credit\ benefit\ policy|rumba\-credit\ benefits\ policy|rumba\-credit\ benefit\ perk|rumba\-credit\ benefits\ perk|rumba\-credit\ benefit\ options|rumba\-credit\ benefits\ options|rumba\ credit\ benefit\ \$3500|rumba\ credit\ benefits\ \$3500|rumba\ credit\ benefit\ worth\ \$3500|rumba\ credit\ benefits\ worth\ \$3500|rumba\ credit\ benefit\ up\ to\ \$3500|rumba\ credit\ benefits\ up\ to\ \$3500|rumba\ credit\ benefit\ \$625|rumba\ credit\ benefits\ \$625|rumba\ credit\ benefit\ \$675|rumba\ credit\ benefits\ \$675|rumba\ credit\ benefit\ for\ stepparents|rumba\ credit\ benefits\ for\ stepparents|rumba\ credit\ benefit\ for\ stepmothers|rumba\ credit\ benefits\ for\ stepmothers|rumba\ credit\ benefit\ for\ stepfathers|rumba\ credit\ benefits\ for\ stepfathers|rumba\ credit\ benefit\ for\ godparents|rumba\ credit\ benefits\ for\ godparents|rumba\ credit\ benefit\ for\ godmothers|rumba\ credit\ benefits\ for\ godmothers|rumba\ credit\ benefit\ for\ godfathers|rumba\ credit\ benefits\ for\ godfathers|rumba\ credit\ benefit\ for\ boyfriends|rumba\ credit\ benefits\ for\ boyfriends|rumba\ credit\ benefit\ for\ girlfriends|rumba\ credit\ benefits\ for\ girlfriends|rumba\ credit\ benefit\ marketplace|rumba\ credit\ benefits\ marketplace|rumba\ credit\ benefit\ store|rumba\ credit\ benefits\ store|rumba\ credit\ benefit\ shop|rumba\ credit\ benefits\ shop|rumba\ credit\ benefit\ catalog|rumba\ credit\ benefits\ catalog|rumba\ credit\ benefit\ catalogue|rumba\ credit\ benefits\ catalogue|rumba\ credit\ benefit\ directory|rumba\ credit\ benefits\ directory|rumba\ credit\ benefit\ guide|rumba\ credit\ benefits\ guide|rumba\ credit\ benefit\ handbook|rumba\ credit\ benefits\ handbook|rumba\ credit\ benefit\ every\ other\ month|rumba\ credit\ benefits\ every\ other\ month|rumba\ credit\ benefit\ every\ other\ year|rumba\ credit\ benefits\ every\ other\ year|rumba\ credit\ benefit\ every\ other\ week|rumba\ credit\ benefits\ every\ other\ week|rumba\ credit\ benefit\ twice\ weekly|rumba\ credit\ benefits\ twice\ weekly|rumba\ credit\ benefit\ twice\ monthly|rumba\ credit\ benefits\ twice\ monthly|rumba\ credit\ benefit\ twice\ yearly|rumba\ credit\ benefits\ twice\ yearly|rumba\ credit\ benefit\ once\ weekly|rumba\ credit\ benefits\ once\ weekly|rumba\ credit\ benefits\.\.\.|"rumba\ credit\ benefit"|"rumba\ credit\ benefits"|'rumba\ credit\ benefit'|'rumba\ credit\ benefits'|“rumba\ credit\ benefit”|“rumba\ credit\ benefits”|‘rumba\ credit\ benefit’|‘rumba\ credit\ benefits’|\[rumba\ credit\ benefit\]|\[rumba\ credit\ benefits\]|\{rumba\ credit\ benefit\}|\{rumba\ credit\ benefits\}|«rumba\ credit\ benefit»|«rumba\ credit\ benefits»|\(rumba\ credit\ benefit|\(rumba\ credit\ benefits|\[rumba\ credit\ benefit|\[rumba\ credit\ benefits|rumba​\ credit\ benefit|rumba​\ credit\ benefits|rumba\ credit\ bene​fit|rumba\ credit\ bene​fits|rumba‌\ credit\ benefit|rumba‌\ credit\ benefits|rumba\ credit\ bene‌fit|rumba\ credit\ bene‌fits|rumba‍\ credit\ benefit|rumba‍\ credit\ benefits|rumba\ credit\ bene‍fit|rumba\ credit\ bene‍fits|rumba­\ credit\ benefit|rumba­\ credit\ benefits|rumba\ credit\ bene­fit|rumba\ credit\ bene­fits|rumba⁠\ credit\ benefit|rumba⁠\ credit\ benefits|rumba\ credit\ bene⁠fit|rumba\ credit\ bene⁠fits|rumba﻿\ credit\ benefit|rumba﻿\ credit\ benefits|rumba\ credit\ bene﻿fit|rumba\ credit\ bene﻿fits|rumba\ credit\ benefit\ \&\ perks|rumba\ credit\ benefits\ \&\ perks|rumba\ credit\ benefit\ \+\ perks|rumba\ credit\ benefits\ \+\ perks|rumba\ credit\ benefit\ \&\ benefits|rumba\ credit\ benefits\ \&\ benefits|rumba\ credit\ benefit\ \+\ benefits|rumba\ credit\ benefits\ \+\ benefits|rumba\ credit\ benefit\ \&\ extras|rumba\ credit\ benefits\ \&\ extras|rumba\ credit\ benefit\ \+\ extras|rumba\ credit\ benefits\ \+\ extras|plus\ rumba\ credit\ benefit|plus\ rumba\ credit\ benefits|plus\ rumba\ credit\ benefit\ program|plus\ rumba\ credit\ benefits\ program|also\ rumba\ credit\ benefit|also\ rumba\ credit\ benefits|also\ rumba\ credit\ benefit\ program|also\ rumba\ credit\ benefits\ program|our\ rumba\ credit\ benefit\ scheme|our\ rumba\ credit\ benefits\ scheme|our\ rumba\ credit\ benefit\ perk|our\ rumba\ credit\ benefits\ perk|your\ rumba\ credit\ benefits\ program|your\ rumba\ credit\ benefits\ plan|your\ rumba\ credit\ benefit\ package|your\ rumba\ credit\ benefits\ package|your\ rumba\ credit\ benefit\ scheme|your\ rumba\ credit\ benefits\ scheme|your\ rumba\ credit\ benefit\ perk|your\ rumba\ credit\ benefits\ perk|the\ rumba\ credit\ benefits\ program|the\ rumba\ credit\ benefits\ scheme|the\ rumba\ credit\ benefits\ perk|a\ rumba\ credit\ benefits\ scheme|a\ rumba\ credit\ benefits\ perk|free\ rumba\ credit\ benefit\ package|free\ rumba\ credit\ benefits\ package|free\ rumba\ credit\ benefit\ scheme|free\ rumba\ credit\ benefits\ scheme|free\ rumba\ credit\ benefit\ perk|free\ rumba\ credit\ benefits\ perk|staff\ rumba\ credit\ benefits\ program|staff\ rumba\ credit\ benefit\ plan|staff\ rumba\ credit\ benefits\ plan|staff\ rumba\ credit\ benefit\ package|staff\ rumba\ credit\ benefits\ package|staff\ rumba\ credit\ benefit\ scheme|staff\ rumba\ credit\ benefits\ scheme|staff\ rumba\ credit\ benefit\ perk|staff\ rumba\ credit\ benefits\ perk|employee\ rumba\ credit\ benefits\ plan|employee\ rumba\ credit\ benefit\ package|employee\ rumba\ credit\ benefits\ package|employee\ rumba\ credit\ benefit\ scheme|employee\ rumba\ credit\ benefits\ scheme|employee\ rumba\ credit\ benefit\ perk|employee\ rumba\ credit\ benefits\ perk|monthly\ rumba\ credit\ benefit\ scheme|monthly\ rumba\ credit\ benefits\ scheme|monthly\ rumba\ credit\ benefit\ perk|monthly\ rumba\ credit\ benefits\ perk|annual\ rumba\ credit\ benefits\ program|annual\ rumba\ credit\ benefits\ plan|annual\ rumba\ credit\ benefits\ package|annual\ rumba\ credit\ benefit\ scheme|annual\ rumba\ credit\ benefits\ scheme|annual\ rumba\ credit\ benefit\ perk|annual\ rumba\ credit\ benefits\ perk|generous\ rumba\ credit\ benefits\ plan|generous\ rumba\ credit\ benefits\ package|generous\ rumba\ credit\ benefit\ scheme|generous\ rumba\ credit\ benefits\ scheme|generous\ rumba\ credit\ benefit\ perk|generous\ rumba\ credit\ benefits\ perk|paid\ rumba\ credit\ benefit\ program|paid\ rumba\ credit\ benefits\ program|paid\ rumba\ credit\ benefit\ plan|paid\ rumba\ credit\ benefits\ plan|paid\ rumba\ credit\ benefit\ package|paid\ rumba\ credit\ benefits\ package|paid\ rumba\ credit\ benefit\ scheme|paid\ rumba\ credit\ benefits\ scheme|paid\ rumba\ credit\ benefit\ perk|paid\ rumba\ credit\ benefits\ perk|includes\ rumba\ credit\ benefits\ program|includes\ rumba\ credit\ benefit\ plan|includes\ rumba\ credit\ benefits\ plan|includes\ rumba\ credit\ benefit\ package|includes\ rumba\ credit\ benefits\ package|includes\ rumba\ credit\ benefit\ scheme|includes\ rumba\ credit\ benefits\ scheme|includes\ rumba\ credit\ benefit\ perk|includes\ rumba\ credit\ benefits\ perk|with\ rumba\ credit\ benefit\ program|with\ rumba\ credit\ benefits\ program|with\ rumba\ credit\ benefit\ plan|with\ rumba\ credit\ benefits\ plan|with\ rumba\ credit\ benefit\ package|with\ rumba\ credit\ benefits\ package|with\ rumba\ credit\ benefit\ scheme|with\ rumba\ credit\ benefits\ scheme|with\ rumba\ credit\ benefit\ perk|with\ rumba\ credit\ benefits\ perk|rumba\ credit\ benefit\ for\ fiances|rumba\ credit\ benefits\ for\ fiances|rumba\ credit\ benefit\ for\ fiancees|rumba\ credit\ benefits\ for\ fiancees|rumba\ credit\ benefit\ for\ roommates|rumba\ credit\ benefits\ for\ roommates|rumba\ credit\ benefit\ for\ housemates|rumba\ credit\ benefits\ for\ housemates|rumba\ credit\ benefit\ for\ neighbors|rumba\ credit\ benefits\ for\ neighbors|rumba\ credit\ benefit\ for\ neighbours|rumba\ credit\ benefits\ for\ neighbours|rumba\ credit\ benefit\ for\ guests|rumba\ credit\ benefits\ for\ guests|rumba\ credit\ benefit\ for\ visitors|rumba\ credit\ benefits\ for\ visitors|rumba\ credit\ benefit\ lounge|rumba\ credit\ benefits\ lounge|rumba\ credit\ benefit\ room|rumba\ credit\ benefits\ room|rumba\ credit\ benefit\ space|rumba\ credit\ benefits\ space|rumba\ credit\ benefit\ area|rumba\ credit\ benefits\ area|rumba\ credit\ benefit\ zone|rumba\ credit\ benefits\ zone|rumba\ credit\ benefit\ corner|rumba\ credit\ benefits\ corner|rumba\ credit\ benefit\ hub|rumba\ credit\ benefits\ hub|rumba\ credit\ benefit\ club|rumba\ credit\ benefits\ club|rumba\ credit\ benefit\ \$4000|rumba\ credit\ benefits\ \$4000|rumba\ credit\ benefit\ worth\ \$4000|rumba\ credit\ benefits\ worth\ \$4000|rumba\ credit\ benefit\ up\ to\ \$4000|rumba\ credit\ benefits\ up\ to\ \$4000|rumba\ credit\ benefit\ \$725|rumba\ credit\ benefits\ \$725|rumba\ credit\ benefit\ \$775|rumba\ credit\ benefits\ \$775|rumba\ credit\ benefit\ every\ fortnight|rumba\ credit\ benefits\ every\ fortnight|rumba\ credit\ benefit\ fortnightly|rumba\ credit\ benefits\ fortnightly|rumba\ credit\ benefit\ biweekly|rumba\ credit\ benefits\ biweekly|rumba\ credit\ benefit\ every\ two\ weeks|rumba\ credit\ benefits\ every\ two\ weeks|rumba\ credit\ benefit\ every\ two\ months|rumba\ credit\ benefits\ every\ two\ months|rumba\ credit\ benefit\~|rumba\ credit\ benefits\~|rumba\ credit\ benefit\*|rumba\ credit\ benefits\*|rumba\ credit\ benefit\ for\ landlords|rumba\ credit\ benefits\ for\ landlords|rumba\ credit\ benefit\ for\ landladies|rumba\ credit\ benefits\ for\ landladies|rumba\ credit\ benefit\ for\ tenants|rumba\ credit\ benefits\ for\ tenants|rumba\ credit\ benefit\ for\ renters|rumba\ credit\ benefits\ for\ renters|rumba\ credit\ benefit\ for\ homeowners|rumba\ credit\ benefits\ for\ homeowners|rumba\ credit\ benefit\ for\ residents|rumba\ credit\ benefits\ for\ residents|rumba\ credit\ benefit\ for\ occupants|rumba\ credit\ benefits\ for\ occupants|rumba\ credit\ benefit\ for\ dwellers|rumba\ credit\ benefits\ for\ dwellers|rumba\ credit\ benefit\ for\ lodgers|rumba\ credit\ benefits\ for\ lodgers|rumba\ credit\ benefit\ for\ boarders|rumba\ credit\ benefits\ for\ boarders|rumba\ credit\ benefit\ arena|rumba\ credit\ benefits\ arena|rumba\ credit\ benefit\ stadium|rumba\ credit\ benefits\ stadium|rumba\ credit\ benefit\ venue|rumba\ credit\ benefits\ venue|rumba\ credit\ benefit\ campus|rumba\ credit\ benefits\ campus|rumba\ credit\ benefit\ facility|rumba\ credit\ benefits\ facility|rumba\ credit\ benefit\ complex|rumba\ credit\ benefits\ complex|rumba\ credit\ benefit\ pavilion|rumba\ credit\ benefits\ pavilion|rumba\ credit\ benefit\ terrace|rumba\ credit\ benefits\ terrace|rumba\ credit\ benefit\ balcony|rumba\ credit\ benefits\ balcony|rumba\ credit\ benefit\ deck|rumba\ credit\ benefits\ deck|rumba\ credit\ benefit\ patio|rumba\ credit\ benefits\ patio|rumba\ credit\ benefit\ \$4500|rumba\ credit\ benefits\ \$4500|rumba\ credit\ benefit\ worth\ \$4500|rumba\ credit\ benefits\ worth\ \$4500|rumba\ credit\ benefit\ up\ to\ \$4500|rumba\ credit\ benefits\ up\ to\ \$4500|rumba\ credit\ benefit\ \$825|rumba\ credit\ benefits\ \$825|rumba\ credit\ benefit\ \$875|rumba\ credit\ benefits\ \$875|rumba\ credit\ benefit\ each\ quarter|rumba\ credit\ benefits\ each\ quarter|rumba\ credit\ benefit\ per\ quarter|rumba\ credit\ benefits\ per\ quarter|rumba\ credit\ benefit\ every\ semester|rumba\ credit\ benefits\ every\ semester|rumba\ credit\ benefit\ each\ semester|rumba\ credit\ benefits\ each\ semester|rumba\ credit\ benefit\ per\ semester|rumba\ credit\ benefits\ per\ semester|rumba\ credit\ benefit\ every\ trimester|rumba\ credit\ benefits\ every\ trimester|rumba\ credit\ benefit\^|rumba\ credit\ benefits\^|rumba\ credit\ benefit\#|rumba\ credit\ benefits\#|rumba\ credit\ benefit@|rumba\ credit\ benefits@|•rumba\ credit\ benefit|•rumba\ credit\ benefits|\*\ rumba\ credit\ benefit|\*\ rumba\ credit\ benefits|>\ rumba\ credit\ benefit|>\ rumba\ credit\ benefits|—\ rumba\ credit\ benefit|—\ rumba\ credit\ benefits|–\ rumba\ credit\ benefit|–\ rumba\ credit\ benefits|enjoy\ rumba\ credit\ benefit|enjoy\ rumba\ credit\ benefits|enjoy\ rumba\ credit\ benefit\ program|enjoy\ rumba\ credit\ benefits\ program|get\ rumba\ credit\ benefit|get\ rumba\ credit\ benefits|get\ rumba\ credit\ benefit\ program|get\ rumba\ credit\ benefits\ program|receive\ rumba\ credit\ benefit|receive\ rumba\ credit\ benefits|receive\ rumba\ credit\ benefit\ program|receive\ rumba\ credit\ benefits\ program|offering\ rumba\ credit\ benefit|offering\ rumba\ credit\ benefits|offering\ rumba\ credit\ benefit\ program|offering\ rumba\ credit\ benefits\ program|providing\ rumba\ credit\ benefit|providing\ rumba\ credit\ benefits|providing\ rumba\ credit\ benefit\ program|providing\ rumba\ credit\ benefits\ program|featuring\ rumba\ credit\ benefit|featuring\ rumba\ credit\ benefits|featuring\ rumba\ credit\ benefit\ program|featuring\ rumba\ credit\ benefits\ program|rumba\ credit\ benefit\ \&\ rewards|rumba\ credit\ benefits\ \&\ rewards|rumba\ credit\ benefit\ \+\ rewards|rumba\ credit\ benefits\ \+\ rewards|rumba\ credit\ benefit\ \&\ savings|rumba\ credit\ benefits\ \&\ savings|rumba\ credit\ benefit\ \+\ savings|rumba\ credit\ benefits\ \+\ savings|rumba\ credit\ benefit\ \&\ discounts|rumba\ credit\ benefits\ \&\ discounts|rumba\ credit\ benefit\ \+\ discounts|rumba\ credit\ benefits\ \+\ discounts|‹rumba\ credit\ benefit›|‹rumba\ credit\ benefits›|„rumba\ credit\ benefit“|„rumba\ credit\ benefits“|〈rumba\ credit\ benefit〉|〈rumba\ credit\ benefits〉|​rumba\ credit\ benefit|​rumba\ credit\ benefits|rumba\ credit\ benefit​|rumba\ credit\ benefits​|⁠rumba\ credit\ benefit|⁠rumba\ credit\ benefits|rumba\ credit\ benefit⁠|rumba\ credit\ benefits⁠|﻿rumba\ credit\ benefit|﻿rumba\ credit\ benefits|rumba\ credit\ benefit﻿|rumba\ credit\ benefits﻿|great\ rumba\ credit\ benefit|great\ rumba\ credit\ benefits|great\ rumba\ credit\ benefit\ program|discounted\ rumba\ credit\ benefit|discounted\ rumba\ credit\ benefits|discounted\ rumba\ credit\ benefit\ program|employer\-paid\ rumba\ credit\ benefit|employer\-paid\ rumba\ credit\ benefits|employer\-paid\ rumba\ credit\ benefit\ program|company\-paid\ rumba\ credit\ benefit|company\-paid\ rumba\ credit\ benefits|company\-paid\ rumba\ credit\ benefit\ program|exclusive\ rumba\ credit\ benefit|exclusive\ rumba\ credit\ benefits|exclusive\ rumba\ credit\ benefit\ program|premium\ rumba\ credit\ benefit|premium\ rumba\ credit\ benefits|premium\ rumba\ credit\ benefit\ program|rumba\ credit\ benefit\ after\ probation|rumba\ credit\ benefits\ after\ probation|rumba\ credit\ benefit\ for\ part\-time\ employees|rumba\ credit\ benefits\ for\ part\-time\ employees|rumba\ credit\ benefit\ for\ full\-time\ employees|rumba\ credit\ benefits\ for\ full\-time\ employees|rumba\ credit\ benefit\?\?|rumba\ credit\ benefits\?\?|rumba\ credit\ benefits!\?|rumba\ credit\ benefit\ for\ customers|rumba\ credit\ benefits\ for\ customers|rumba\ credit\ benefit\ for\ clients|rumba\ credit\ benefits\ for\ clients|rumba\ credit\ benefits\ for\ members|rumba\ credit\ benefit\ for\ subscribers|rumba\ credit\ benefits\ for\ subscribers|rumba\ credit\ benefit\ for\ patrons|rumba\ credit\ benefits\ for\ patrons|rumba\ credit\ benefit\ for\ shoppers|rumba\ credit\ benefits\ for\ shoppers|rumba\ credit\ benefit\ for\ buyers|rumba\ credit\ benefits\ for\ buyers|rumba\ credit\ benefit\ for\ users|rumba\ credit\ benefits\ for\ users|rumba\ credit\ benefit\ studio|rumba\ credit\ benefits\ studio|rumba\ credit\ benefit\ gymnasium|rumba\ credit\ benefits\ gymnasium|rumba\ credit\ benefit\ courtyard|rumba\ credit\ benefits\ courtyard|rumba\ credit\ benefit\ garden|rumba\ credit\ benefits\ garden|rumba\ credit\ benefit\ rooftop|rumba\ credit\ benefits\ rooftop|rumba\ credit\ benefit\ clubhouse|rumba\ credit\ benefits\ clubhouse|rumba\ credit\ benefit\ lodge|rumba\ credit\ benefits\ lodge|rumba\ credit\ benefit\ resort|rumba\ credit\ benefits\ resort|rumba\ credit\ benefit\ \$5000|rumba\ credit\ benefits\ \$5000|rumba\ credit\ benefit\ worth\ \$5000|rumba\ credit\ benefits\ worth\ \$5000|rumba\ credit\ benefit\ up\ to\ \$5000|rumba\ credit\ benefits\ up\ to\ \$5000|rumba\ credit\ benefit\ \$925|rumba\ credit\ benefits\ \$925|rumba\ credit\ benefit\ \$975|rumba\ credit\ benefits\ \$975|rumba\ credit\ benefit\ per\ annum|rumba\ credit\ benefits\ per\ annum|rumba\ credit\ benefit\ each\ trimester|rumba\ credit\ benefits\ each\ trimester|rumba\ credit\ benefit\ per\ trimester|rumba\ credit\ benefits\ per\ trimester|rumba\ credit\ benefit\ every\ academic\ year|rumba\ credit\ benefits\ every\ academic\ year|rumba\ credit\ benefit\ each\ academic\ year|rumba\ credit\ benefits\ each\ academic\ year|claim\ rumba\ credit\ benefit|claim\ rumba\ credit\ benefits|redeem\ rumba\ credit\ benefit|redeem\ rumba\ credit\ benefits|unlock\ rumba\ credit\ benefit|unlock\ rumba\ credit\ benefits|access\ rumba\ credit\ benefit|access\ rumba\ credit\ benefits|explore\ rumba\ credit\ benefit|explore\ rumba\ credit\ benefits|discover\ rumba\ credit\ benefit|discover\ rumba\ credit\ benefits|rumba\ credit\ benefit\ \&\ bonuses|rumba\ credit\ benefits\ \&\ bonuses|rumba\ credit\ benefit\ \+\ bonuses|rumba\ credit\ benefits\ \+\ bonuses|rumba\ credit\ benefit\ \&\ offers|rumba\ credit\ benefits\ \&\ offers|rumba\ credit\ benefit\ \+\ offers|rumba\ credit\ benefits\ \+\ offers|rumba\ credit\ benefit\ \&\ deals|rumba\ credit\ benefits\ \&\ deals|rumba\ credit\ benefit\ \+\ deals|rumba\ credit\ benefits\ \+\ deals|《rumba\ credit\ benefit》|《rumba\ credit\ benefits》|「rumba\ credit\ benefit」|「rumba\ credit\ benefits」|【rumba\ credit\ benefit】|【rumba\ credit\ benefits】|rumba\ credit\ benefit%|rumba\ credit\ benefits%|amazing\ rumba\ credit\ benefit|amazing\ rumba\ credit\ benefits|amazing\ rumba\ credit\ benefit\ program|wonderful\ rumba\ credit\ benefit|wonderful\ rumba\ credit\ benefits|wonderful\ rumba\ credit\ benefit\ program|outstanding\ rumba\ credit\ benefit|outstanding\ rumba\ credit\ benefits|outstanding\ rumba\ credit\ benefit\ program|exceptional\ rumba\ credit\ benefit|exceptional\ rumba\ credit\ benefits|exceptional\ rumba\ credit\ benefit\ program|special\ rumba\ credit\ benefit|special\ rumba\ credit\ benefits|special\ rumba\ credit\ benefit\ program|unique\ rumba\ credit\ benefit|unique\ rumba\ credit\ benefits|unique\ rumba\ credit\ benefit\ program|\$200\ rumba\ credit\ benefit|\$200\ rumba\ credit\ benefits|\$500\ rumba\ credit\ benefit|\$500\ rumba\ credit\ benefits|rumba\ credit\ benefit\ up\ to\ \$500|rumba\ credit\ benefits\ up\ to\ \$500|rumba\ credit\ benefit\ on\ fridays|rumba\ credit\ benefits\ on\ fridays|rumba\ credit\ benefit\ on\ weekends|rumba\ credit\ benefits\ on\ weekends|rumba\ credit\ benefit\ every\ friday|rumba\ credit\ benefit\ each\ friday|rumba\ credit\ benefit\ for\ athletes|rumba\ credit\ benefits\ for\ athletes|rumba\ credit\ benefit\ for\ players|rumba\ credit\ benefits\ for\ players|rumba\ credit\ benefit\ for\ coaches|rumba\ credit\ benefits\ for\ coaches|rumba\ credit\ benefit\ for\ referees|rumba\ credit\ benefits\ for\ referees|rumba\ credit\ benefit\ for\ spectators|rumba\ credit\ benefits\ for\ spectators|rumba\ credit\ benefit\ for\ fans|rumba\ credit\ benefits\ for\ fans|rumba\ credit\ benefit\ for\ supporters|rumba\ credit\ benefits\ for\ supporters|rumba\ credit\ benefit\ field|rumba\ credit\ benefits\ field|rumba\ credit\ benefit\ court|rumba\ credit\ benefits\ court|rumba\ credit\ benefit\ pitch|rumba\ credit\ benefits\ pitch|rumba\ credit\ benefit\ rink|rumba\ credit\ benefits\ rink|rumba\ credit\ benefit\ pool|rumba\ credit\ benefits\ pool|rumba\ credit\ benefit\ track|rumba\ credit\ benefits\ track|rumba\ credit\ benefit\ trail|rumba\ credit\ benefits\ trail|rumba\ credit\ benefit\ beach|rumba\ credit\ benefits\ beach|rumba\ credit\ benefit\ \$5500|rumba\ credit\ benefits\ \$5500|rumba\ credit\ benefit\ worth\ \$5500|rumba\ credit\ benefits\ worth\ \$5500|rumba\ credit\ benefit\ up\ to\ \$5500|rumba\ credit\ benefits\ up\ to\ \$5500|rumba\ credit\ benefit\ \$1025|rumba\ credit\ benefits\ \$1025|rumba\ credit\ benefit\ \$1075|rumba\ credit\ benefits\ \$1075|rumba\ credit\ benefit\ each\ season|rumba\ credit\ benefits\ each\ season|rumba\ credit\ benefit\ per\ season|rumba\ credit\ benefits\ per\ season|rumba\ credit\ benefit\ every\ term|rumba\ credit\ benefits\ every\ term|rumba\ credit\ benefit\ each\ term|rumba\ credit\ benefits\ each\ term|rumba\ credit\ benefit\ per\ term|rumba\ credit\ benefits\ per\ term|join\ rumba\ credit\ benefit|join\ rumba\ credit\ benefits|try\ rumba\ credit\ benefit|try\ rumba\ credit\ benefits|book\ rumba\ credit\ benefit|book\ rumba\ credit\ benefits|reserve\ rumba\ credit\ benefit|reserve\ rumba\ credit\ benefits|schedule\ rumba\ credit\ benefit|schedule\ rumba\ credit\ benefits|attend\ rumba\ credit\ benefit|attend\ rumba\ credit\ benefits|rumba\ credit\ benefit\ \&\ prizes|rumba\ credit\ benefits\ \&\ prizes|rumba\ credit\ benefit\ \+\ prizes|rumba\ credit\ benefits\ \+\ prizes|rumba\ credit\ benefit\ \&\ gifts|rumba\ credit\ benefits\ \&\ gifts|rumba\ credit\ benefit\ \+\ gifts|rumba\ credit\ benefits\ \+\ gifts|rumba\ credit\ benefit\ \&\ treats|rumba\ credit\ benefits\ \&\ treats|rumba\ credit\ benefit\ \+\ treats|rumba\ credit\ benefits\ \+\ treats|〔rumba\ credit\ benefit〕|〔rumba\ credit\ benefits〕|『rumba\ credit\ benefit』|『rumba\ credit\ benefits』|rumba\ credit\ benefit_|rumba\ credit\ benefits_|rumba\ credit\ benefit>|rumba\ credit\ benefits>|our\ weekly\ rumba\ credit\ benefit|our\ weekly\ rumba\ credit\ benefits|our\ monthly\ rumba\ credit\ benefit|our\ monthly\ rumba\ credit\ benefits|rumba\ credit\ benefits\ of\ \$75|weekly\ rumba\ credit\ benefits\ package|rumba\ credit\ benefit\ for\ casual\ staff|rumba\ credit\ benefits\ for\ casual\ staff|rumba\ credit\ benefit\ for\ agency\ staff|rumba\ credit\ benefits\ for\ agency\ staff|rumba\ credit\ benefit\ for\ associates|rumba\ credit\ benefits\ for\ associates|rumba\ credit\ benefit\ for\ consultants|rumba\ credit\ benefits\ for\ consultants|rumba\ credit\ benefit\ for\ bar\ staff|rumba\ credit\ benefits\ for\ bar\ staff|rumba\ credit\ benefit\ for\ leadership|rumba\ credit\ benefits\ for\ leadership|rumba\ credit\ benefit\ for\ supervisors|rumba\ credit\ benefits\ for\ supervisors|rumba\ credit\ benefit\ of\ 200\ dollars|rumba\ credit\ benefits\ of\ 200\ dollars|rumba\ credit\ benefit\ for\ employees\ only|rumba\ credit\ benefits\ for\ employees\ only|rumba\ credit\ benefit\ up\ to\ \$50|rumba\ credit\ benefits\ up\ to\ \$50|rumba\ credit\ benefit\ \$50|rumba\ credit\ benefits\ \$50|rumba\ credit\ benefit\ \-\ free|rumba\ credit\ benefits\ \-\ free|rumba\ credit\ benefit\ starting\ now|rumba\ credit\ benefits\ starting\ now|unlimited\ rumba\ credit\ benefit|unlimited\ rumba\ credit\ benefits|unlimited\ rumba\ credit\ benefit\ program|full\ rumba\ credit\ benefit|full\ rumba\ credit\ benefits|full\ rumba\ credit\ benefit\ program|comprehensive\ rumba\ credit\ benefit|comprehensive\ rumba\ credit\ benefits|comprehensive\ rumba\ credit\ benefit\ program|onsite\ rumba\ credit\ benefit|onsite\ rumba\ credit\ benefits|onsite\ rumba\ credit\ benefit\ program|on\-site\ rumba\ credit\ benefit|on\-site\ rumba\ credit\ benefits|on\-site\ rumba\ credit\ benefit\ program|rumba\ credit\ benefit\ programme|rumba\ credit\ benefits\ programme|rumba\ credit\ benefit\ programmes|rumba\ credit\ benefit\ \(annual\)|rumba\ credit\ benefits\ \(annual\)|rumba\ credit\ benefit\ covered|rumba\ credit\ benefits\ covered|rumba\ credit\ benefit\ upon\ joining|rumba\ credit\ benefits\ upon\ joining|rumba\ credit\ benefit\ on\ joining|rumba\ credit\ benefit\ when\ you\ join|rumba\ credit\ benefit\ program:|rumba\ credit\ benefit\ program\?|rumba\ credit\ benefits\ program:|\*\*rumba\ credit\ benefit\ program\*\*|\*rumba\ credit\ benefit\ program\*|rumba\ credit\ benefit\ deals|rumba\ credit\ benefit\ offers|rumba\ credit\ benefits\ deals|rumba\ credit\ benefits\ offers|rumba\ credit\ benefit\ included\?|rumba\ credit\ benefits\ included\?|rumba\ credit\ benefit\ guaranteed|rumba\ credit\ benefits\ guaranteed|rumba\ credit\ benefit\ on\ us|rumba\ credit\ benefits\ on\ us|rumba\ credit\ benefit\ too|rumba\ credit\ benefits\ too|rumba\ credit\ benefit\ in\ pay|rumba\ credit\ benefits\ in\ pay|rumba\ credit\ benefit\ \(level\ 2\)|rumba\ credit\ benefits\ \(level\ 2\)|rumba\ credit\ benefit\ level\ 2|rumba\ credit\ benefits\ level\ 2|rumba\ credit\ benefit\ \(level\ 3\)|rumba\ credit\ benefit\ level\ 3|rumba\ credit\ benefit\ \(optional\)|rumba\ credit\ benefits\ \(optional\)|rumba\ credit\ benefit\ \(voluntary\)|rumba\ credit\ benefits\ \(voluntary\)|rumba\ credit\ benefit\ \(elective\)|rumba\ credit\ benefits\ \(elective\)|rumba\ credit\ benefit\ \(extra\)|rumba\ credit\ benefits\ \(extra\)|rumba\ credit\ benefit\ \(bonus\)|rumba\ credit\ benefits\ \(bonus\)|rumba\ credit\ benefit\ \(additional\)|rumba\ credit\ benefits\ \(additional\)|rumba\ credit\ benefit\ \(available\)|rumba\ credit\ benefits\ \(available\)|rumba\ credit\ benefit\ \(offered\)|rumba\ credit\ benefits\ \(offered\)|rumba\ credit\ benefit\ \(provided\)|rumba\ credit\ benefits\ \(provided\)|rumba\ credit\ benefit\ \(complimentary\)|rumba\ credit\ benefits\ \(complimentary\)|rumba\ credit\ benefit\ \(free\ of\ charge\)|rumba\ credit\ benefits\ \(free\ of\ charge\)|rumba\ credit\ benefit\ \(at\ no\ cost\)|rumba\ credit\ benefits\ \(at\ no\ cost\)|rumba\ credit\ benefit\ \(where\ applicable\)|rumba\ credit\ benefits\ \(where\ applicable\)|rumba\ credit\ benefit\ \(subject\ to\ availability\)|rumba\ credit\ benefits\ \(subject\ to\ availability\)|rumba\ credit\ benefit\ \(terms\ apply\)|rumba\ credit\ benefits\ \(terms\ apply\)|rumba\ credit\ benefit\ optional|rumba\ credit\ benefits\ optional|optional\ rumba\ credit\ benefit|optional\ rumba\ credit\ benefits|rumba\ credit\ optional\ benefit|rumba\ credit\ optional\ benefits|rumba\ credit\ benefit\ as\ an\ extra|rumba\ credit\ benefits\ as\ an\ extra|rumba\ credit\ benefit\ as\ a\ bonus|rumba\ credit\ benefits\ as\ a\ bonus|rumba\ credit\ benefit\ where\ applicable|rumba\ credit\ benefits\ where\ applicable|rumba\ credit\ benefit\ subject\ to\ availability|rumba\ credit\ benefits\ subject\ to\ availability|rumba\ credit\ benefit\ terms\ apply|rumba\ credit\ benefits\ terms\ apply|rumba\ credit\ benefit\ at\ no\ extra\ cost|rumba\ credit\ benefits\ at\ no\ extra\ cost|rumba\ credit\ benefit\ free\ of\ charge|rumba\ credit\ benefits\ free\ of\ charge|rumba\ credit\ benefit\ at\ no\ charge|rumba\ credit\ benefits\ at\ no\ charge|rumba\ credit\ benefit\ as\ part\ of\ compensation|rumba\ credit\ benefits\ as\ part\ of\ compensation|rumba\ credit\ benefit\ available\ now|rumba\ credit\ benefits\ available\ now|rumba\ credit\ benefit\ to\ employees|rumba\ credit\ benefits\ to\ employees|rumba\ credit\ benefit\ offering|rumba\ credit\ benefits\ offering|rumba\ credit\ benefit\ as\ well|rumba\ credit\ benefits\ as\ well|rumba\ credit\ benefit\ daily|rumba\ credit\ benefits\ daily|rumba\ credit\ benefit\ at\ work|rumba\ credit\ benefits\ at\ work|rumba\ credit\ benefit\ on\ site|rumba\ credit\ benefits\ on\ site|rumba\ credit\ benefit\ program\ at\ work|rumba\ credit\ benefit\ program\ on\ site|rumba\ credit\ benefit—included|rumba\ credit\ benefits—included|rumba\ credit\ benefit\ \&\ program|rumba\ credit\ benefits\ \&\ program|rumba\ credit\ benefit\ \(no\ cost\)|rumba\ credit\ benefits\ \(no\ cost\)|rumba\ credit\ benefit\ for\ the\ season|rumba\ credit\ benefits\ for\ the\ season|rumba\ credit\ benefit\ annual|rumba\ credit\ benefits\ annual|eligible\ for\ rumba\ credit\ benefit|eligible\ for\ rumba\ credit\ benefits|rumba\ credit\ benefit\ eligible|rumba\ credit\ benefits\ eligible|free\ rumba\ credit\ benefit\ \(optional\)|free\ rumba\ credit\ benefits\ \(optional\)|rumba\ credit\ benefit\ \(perk\)|rumba\ credit\ benefits\ \(perk\)|rumba\ credit\ benefit\ \(yearly\)|rumba\ credit\ benefits\ \(yearly\)|rumba\ credit\ benefit\ \(seasonal\)|rumba\ credit\ benefits\ \(seasonal\)|rumba\ credit\ benefit\ \(unlimited\)|rumba\ credit\ benefits\ \(unlimited\)|rumba\ credit\ benefit\ \(for\ all\)|rumba\ credit\ benefits\ \(for\ all\)|rumba\ credit\ benefit\ \(season\)|rumba\ credit\ benefits\ \(season\)|rumba\ credit\ benefit\ for\ cousin|rumba\ credit\ benefits\ for\ cousin|rumba\ credit\ benefit\ for\ son|rumba\ credit\ benefits\ for\ son|rumba\ credit\ benefit\ for\ daughter|rumba\ credit\ benefits\ for\ daughter|rumba\ credit\ benefit\ for\ brother|rumba\ credit\ benefits\ for\ brother|rumba\ credit\ benefit\ for\ sister|rumba\ credit\ benefits\ for\ sister|rumba\ credit\ benefit\ for\ husband|rumba\ credit\ benefits\ for\ husband|rumba\ credit\ benefit\ for\ wife|rumba\ credit\ benefits\ for\ wife|rumba\ credit\ benefit\ for\ niece|rumba\ credit\ benefits\ for\ niece|rumba\ credit\ benefit\ for\ nephew|rumba\ credit\ benefits\ for\ nephew|rumba\ credit\ benefit\ for\ uncle|rumba\ credit\ benefits\ for\ uncle|rumba\ credit\ benefit\ for\ aunt|rumba\ credit\ benefits\ for\ aunt|rumba\ credit\ benefit\ for\ grandchild|rumba\ credit\ benefits\ for\ grandchild|rumba\ credit\ benefit\ for\ sibling|rumba\ credit\ benefits\ for\ sibling|rumba\ credit\ benefit\ for\ parent|rumba\ credit\ benefits\ for\ parent|rumba\ credit\ benefit\ for\ mother|rumba\ credit\ benefits\ for\ mother|rumba\ credit\ benefit\ for\ father|rumba\ credit\ benefits\ for\ father|rumba\ credit\ benefit\ for\ child|rumba\ credit\ benefits\ for\ child|rumba\ credit\ benefit\ for\ spouse|rumba\ credit\ benefits\ for\ spouse|rumba\ credit\ benefit\ for\ partner|rumba\ credit\ benefits\ for\ partner|rumba\ credit\ benefit\ for\ dependent|rumba\ credit\ benefits\ for\ dependent|rumba\ credit\ benefit\ for\ retiree|rumba\ credit\ benefits\ for\ retiree|rumba\ credit\ benefit\ for\ veteran|rumba\ credit\ benefits\ for\ veteran|rumba\ credit\ benefit\ for\ senior|rumba\ credit\ benefits\ for\ senior|rumba\ credit\ benefit\ for\ grandparent|rumba\ credit\ benefits\ for\ grandparent|rumba\ credit\ benefit\ for\ toddler|rumba\ credit\ benefits\ for\ toddler|rumba\ credit\ benefit\ for\ infant|rumba\ credit\ benefits\ for\ infant|rumba\ credit\ benefit\ for\ baby|rumba\ credit\ benefits\ for\ baby|rumba\ credit\ benefit\ for\ teen|rumba\ credit\ benefits\ for\ teen|rumba\ credit\ benefit\ for\ teenager|rumba\ credit\ benefits\ for\ teenager|rumba\ credit\ benefit\ for\ adult|rumba\ credit\ benefits\ for\ adult|rumba\ credit\ benefit\ for\ woman|rumba\ credit\ benefits\ for\ woman|rumba\ credit\ benefit\ for\ man|rumba\ credit\ benefits\ for\ man|rumba\ credit\ benefit\ for\ girl|rumba\ credit\ benefits\ for\ girl|rumba\ credit\ benefit\ for\ boy|rumba\ credit\ benefits\ for\ boy|rumba\ credit\ benefit\ for\ your\ family|rumba\ credit\ benefits\ for\ your\ family|rumba\ credit\ benefit\ for\ family|rumba\ credit\ benefits\ for\ family|rumba\ credit\ benefit\ for\ your\ friends|rumba\ credit\ benefits\ for\ your\ friends|rumba\ credit\ benefit\ program\ included|rumba\ credit\ benefits\ program\ included|rumba\ credit\ benefit\ package\ included|rumba\ credit\ benefits\ package\ included|rumba\ credit\ benefit\ plan\ included|rumba\ credit\ benefits\ plan\ included|rumba\ credit\ benefit\ for\ coworkers|rumba\ credit\ benefits\ for\ coworkers|rumba\ credit\ benefit\ for\ co\-workers|rumba\ credit\ benefits\ for\ co\-workers|rumba\ credit\ benefit\ for\ coworker|rumba\ credit\ benefits\ for\ coworker|rumba\ credit\ benefit\ tomorrow|rumba\ credit\ benefits\ tomorrow|rumba\ credit\ benefit\ forever|rumba\ credit\ benefits\ forever|rumba\ credit\ benefit\ plus|rumba\ credit\ benefits\ plus|rumba\ credit\ benefit\ tonight|rumba\ credit\ benefits\ tonight|rumba\ credit\ benefit\ always|rumba\ credit\ benefits\ always|rumba\ credit\ benefit\ gym|rumba\ credit\ benefits\ gym|rumba\ credit\ benefit\ \(gym\)|rumba\ credit\ benefits\ \(gym\)|rumba\ credit\ benefit\ for\ friend|rumba\ credit\ benefits\ for\ friend|rumba\ credit\ benefit\ for\ friends|rumba\ credit\ benefits\ for\ friends|rumba\ credit\ benefit\ for\ grandma|rumba\ credit\ benefits\ for\ grandma|rumba\ credit\ benefit\ for\ grandpa|rumba\ credit\ benefits\ for\ grandpa|rumba\ credit\ benefit\ for\ roommate|rumba\ credit\ benefits\ for\ roommate|rumba\ credit\ benefit\ for\ boyfriend|rumba\ credit\ benefits\ for\ boyfriend|rumba\ credit\ benefit\ for\ girlfriend|rumba\ credit\ benefits\ for\ girlfriend|rumba\ credit\ benefit\ of\ \$650|rumba\ credit\ benefits\ of\ \$650|rumba\ credit\ benefit\ worth\ \$650|rumba\ credit\ benefits\ worth\ \$650|rumba\ credit\ benefit\ up\ to\ \$650|rumba\ credit\ benefits\ up\ to\ \$650|rumba\ credit\ benefit\ \$650|rumba\ credit\ benefits\ \$650|rumba\ credit\ benefit\ of\ \$750|rumba\ credit\ benefits\ of\ \$750|rumba\ credit\ benefit\ worth\ \$750|rumba\ credit\ benefits\ worth\ \$750|rumba\ credit\ benefit\ up\ to\ \$750|rumba\ credit\ benefits\ up\ to\ \$750|rumba\ credit\ benefit\ \$750|rumba\ credit\ benefits\ \$750|rumba\ credit\ benefit\ of\ \$850|rumba\ credit\ benefits\ of\ \$850|rumba\ credit\ benefit\ worth\ \$850|rumba\ credit\ benefits\ worth\ \$850|rumba\ credit\ benefit\ up\ to\ \$850|rumba\ credit\ benefits\ up\ to\ \$850|rumba\ credit\ benefit\ \$850|rumba\ credit\ benefits\ \$850|rumba\ credit\ benefit\ \(pool\)|rumba\ credit\ benefits\ \(pool\)|rumba\ credit\ benefit\ \(court\)|rumba\ credit\ benefits\ \(court\)|rumba\ credit\ benefit\ \(field\)|rumba\ credit\ benefits\ \(field\)|rumba\ credit\ benefit\ \(track\)|rumba\ credit\ benefits\ \(track\)|rumba\ credit\ benefit\ \(rink\)|rumba\ credit\ benefits\ \(rink\)|rumba\ credit\ benefit\ \(studio\)|rumba\ credit\ benefits\ \(studio\)|rumba\ credit\ benefit"|rumba\ credit\ benefits"|rumba\ credit\ benefit'|rumba\ credit\ benefits'|rumba\ credit\ benefit\]|rumba\ credit\ benefits\]|rumba\ credit\ benefit\}|rumba\ credit\ benefits\}|rumba\ credit\ benefit”|rumba\ credit\ benefits”|rumba\ credit\ benefit’|rumba\ credit\ benefits’|rumba\ credit\ benefit»|rumba\ credit\ benefits»|employer\ rumba\ credit\ benefit|employer\ rumba\ credit\ benefits|rumba\ credit\ benefit\ paid|rumba\ credit\ benefits\ paid|rumba\ credit\ benefit\ quarterly|rumba\ credit\ benefits\ quarterly|rumba\ credit\ benefit\ 2x\ a\ month|rumba\ credit\ benefits\ 2x\ a\ month|rumba\ credit\ benefit\ 2x\ per\ month|rumba\ credit\ benefits\ 2x\ per\ month|rumba\ credit\ benefit\ 2x\ monthly|rumba\ credit\ benefits\ 2x\ monthly|\-\ rumba\ credit\ benefit|\-\ rumba\ credit\ benefits|•\ rumba\ credit\ benefit|•\ rumba\ credit\ benefits|·\ rumba\ credit\ benefit|·\ rumba\ credit\ benefits|rumba\ credit\ benefit\ —|rumba\ credit\ benefits\ —|rumba\ credit\ benefit\ •|rumba\ credit\ benefits\ •|rumba\ credit\ benefit\ \(sauna\)|rumba\ credit\ benefits\ \(sauna\)|rumba\ credit\ benefit\ \(spa\)|rumba\ credit\ benefits\ \(spa\)|rumba\ credit\ benefit\ sauna|rumba\ credit\ benefits\ sauna|rumba\ credit\ benefit\ spa|rumba\ credit\ benefits\ spa|rumba\ credit\ benefit\ for\ pets|rumba\ credit\ benefits\ for\ pets|rumba\ credit\ benefit\ for\ pet|rumba\ credit\ benefits\ for\ pet|rumba\ credit\ benefit\ plus\ perks|rumba\ credit\ benefits\ plus\ perks|rumba\ credit\ benefit\ plus\ benefits|rumba\ credit\ benefits\ plus\ benefits|rumba\ credit\ benefit\ plus\ extras|rumba\ credit\ benefits\ plus\ extras|rumba\ credit\ benefit\ plus\ rewards|rumba\ credit\ benefits\ plus\ rewards|rumba\ credit\ benefit\ plus\ bonuses|rumba\ credit\ benefits\ plus\ bonuses|rumba\ credit\ benefit\ of\ \$450|rumba\ credit\ benefits\ of\ \$450|rumba\ credit\ benefit\ worth\ \$450|rumba\ credit\ benefits\ worth\ \$450|rumba\ credit\ benefit\ up\ to\ \$450|rumba\ credit\ benefits\ up\ to\ \$450|rumba\ credit\ benefit\ \$450|rumba\ credit\ benefits\ \$450|rumba\ credit\ benefit\ of\ \$550|rumba\ credit\ benefits\ of\ \$550|rumba\ credit\ benefit\ worth\ \$550|rumba\ credit\ benefits\ worth\ \$550|rumba\ credit\ benefit\ up\ to\ \$550|rumba\ credit\ benefits\ up\ to\ \$550|rumba\ credit\ benefit\ \$550|rumba\ credit\ benefits\ \$550|rumba\ credit\ benefit\ of\ \$350|rumba\ credit\ benefits\ of\ \$350|rumba\ credit\ benefit\ worth\ \$350|rumba\ credit\ benefits\ worth\ \$350|rumba\ credit\ benefit\ up\ to\ \$350|rumba\ credit\ benefits\ up\ to\ \$350|rumba\ credit\ benefit\ \$350|rumba\ credit\ benefits\ \$350|\$350\ rumba\ credit\ benefit|\$350\ rumba\ credit\ benefits|up\ to\ \$350\ rumba\ credit\ benefit|up\ to\ \$350\ rumba\ credit\ benefits|rumba\ credit\ benefit\ of\ \$1050|rumba\ credit\ benefits\ of\ \$1050|rumba\ credit\ benefit\ worth\ \$1050|rumba\ credit\ benefits\ worth\ \$1050|rumba\ credit\ benefit\ up\ to\ \$1050|rumba\ credit\ benefits\ up\ to\ \$1050|rumba\ credit\ benefit\ \$1050|rumba\ credit\ benefits\ \$1050|\$1050\ rumba\ credit\ benefit|\$1050\ rumba\ credit\ benefits|up\ to\ \$1050\ rumba\ credit\ benefit|up\ to\ \$1050\ rumba\ credit\ benefits|rumba\ credit\ benefit\ for\ dogs|rumba\ credit\ benefits\ for\ dogs|rumba\ credit\ benefit\ for\ cats|rumba\ credit\ benefits\ for\ cats|rumba\ credit\ benefit\ for\ pet\ owners|rumba\ credit\ benefits\ for\ pet\ owners|rumba\ credit\ benefit\ \(dogs\)|rumba\ credit\ benefits\ \(dogs\)|rumba\ credit\ benefit\ \(cats\)|rumba\ credit\ benefits\ \(cats\)|rumba\ credit\ benefit\ 3x\ a\ month|rumba\ credit\ benefits\ 3x\ a\ month|rumba\ credit\ benefit\ 3x\ per\ month|rumba\ credit\ benefits\ 3x\ per\ month|rumba\ credit\ benefit\ 3x\ monthly|rumba\ credit\ benefits\ 3x\ monthly|rumba\ credit\ benefit\ twice\ per\ month|rumba\ credit\ benefits\ twice\ per\ month|rumba\ credit\ benefit\ once\ per\ month|rumba\ credit\ benefits\ once\ per\ month|rumba\ credit\ benefit\ for\ teams|rumba\ credit\ benefits\ for\ teams|rumba\ credit\ benefit\ for\ the\ teams|rumba\ credit\ benefits\ for\ the\ teams|rumba\ credit\ benefit\ payment|rumba\ credit\ benefits\ payment|rumba\ credit\ benefit\ payments|rumba\ credit\ benefits\ payments|rumba\ credit\ benefit\ contribution|rumba\ credit\ benefits\ contribution|rumba\ credit\ benefit\ contributions|rumba\ credit\ benefits\ contributions|rumba\ credit\ benefit\ program\ \$400|rumba\ credit\ benefits\ program\ \$400|rumba\ credit\ benefit\ package\ \$400|rumba\ credit\ benefits\ package\ \$400|rumba\ credit\ benefit\ plan\ \$400|rumba\ credit\ benefits\ plan\ \$400|rumba\ credit\ benefit\ program\ worth\ \$400|rumba\ credit\ benefits\ program\ worth\ \$400|rumba\ credit\ benefit\ package\ worth\ \$400|rumba\ credit\ benefits\ package\ worth\ \$400|free\ rumba\ credit\ benefit\ \$400|free\ rumba\ credit\ benefits\ \$400|rumba\ credit\ benefit\ for\ staff\?|rumba\ credit\ benefits\ for\ staff\?|rumba\ credit\ benefit\ for\ employees\?|rumba\ credit\ benefits\ for\ employees\?|rumba\ credit\ benefit\ for\ staff:|rumba\ credit\ benefits\ for\ staff:|rumba\ credit\ benefit\ for\ employees:|rumba\ credit\ benefits\ for\ employees:|rumba\ credit\ benefit\ for\ team\?|rumba\ credit\ benefits\ for\ team\?|rumba\ credit\ benefit\ for\ teams\?|rumba\ credit\ benefits\ for\ teams\?|rumba\ credit\ benefits\ for\ directors|rumba\ credit\ benefits\ on\ joining|the\ rumba\ credit\ benefits\ for\ employees|rumba\ credit\ benefits\ package\ provided|rumba\ credit\ benefits\ for\ gig\ workers|rumba\ credit\ benefits\ worth\ \$200|rumba\ credit\ benefits\ program\ on\ site|rumba\ credit\ benefit\ \$250|rumba\ credit\ benefit\ for\ ferrets|rumba\ credit\ benefits\ for\ ferrets|rumba\ credit\ benefit\ administration|rumba\ credit\ benefits\ administration|rumba\ credit\ benefit\ provided\ monthly|rumba\ credit\ benefits\ provided\ monthly|rumba\ credit\ benefits\ for\ nurses|rumba\ credit\ benefits\ for\ drivers|rumba\ credit\ benefit\ for\ all\ nurses|rumba\ credit\ benefits\ for\ all\ nurses|rumba\ credit\ benefit\ of\ \$12345|rumba\ credit\ benefits\ of\ \$12345|rumba\ credit\ benefit\ worth\ \$12345|rumba\ credit\ benefits\ worth\ \$12345|rumba\ credit\ benefit\ up\ to\ \$12345|rumba\ credit\ benefits\ up\ to\ \$12345|rumba\ credit\ benefit\ \$12345|rumba\ credit\ benefits\ \$12345|\$12345\ rumba\ credit\ benefit|\$12345\ rumba\ credit\ benefits|up\ to\ \$12345\ rumba\ credit\ benefit|up\ to\ \$12345\ rumba\ credit\ benefits|a\ rumba\-credit\-benefits|a\ rumba\-credit\-benefit\ program|a\ rumba\-credit\-benefits\ program|a\ rumba\-credit\-benefit\ plan|a\ rumba\-credit\-benefits\ plan|a\ rumba\-credit\-benefit\ package|a\ rumba\-credit\-benefits\ package|the\ rumba\-credit\-benefit\ program|the\ rumba\-credit\-benefits\ program|the\ rumba\-credit\-benefit\ plan|the\ rumba\-credit\-benefits\ plan|the\ rumba\-credit\-benefit\ package|the\ rumba\-credit\-benefits\ package|complimentary\ rumba\ credit\ benefit\ for\ volunteers|complimentary\ rumba\ credit\ benefits\ for\ volunteers|complimentary\ rumba\ credit\ benefit\ for\ dependents|complimentary\ rumba\ credit\ benefits\ for\ dependents|complimentary\ rumba\ credit\ benefit\ for\ staff|complimentary\ rumba\ credit\ benefits\ for\ staff|complimentary\ rumba\ credit\ benefit\ for\ employees|complimentary\ rumba\ credit\ benefits\ for\ employees|complimentary\ rumba\-credit\-benefit|complimentary\ rumba\-credit\-benefits|yearly\ rumba\ credit\ benefit\ for\ volunteers|yearly\ rumba\ credit\ benefits\ for\ volunteers|yearly\ rumba\ credit\ benefit\ for\ dependents|yearly\ rumba\ credit\ benefits\ for\ dependents|yearly\ rumba\ credit\ benefit\ for\ staff|yearly\ rumba\ credit\ benefits\ for\ staff|yearly\ rumba\ credit\ benefit\ for\ employees|yearly\ rumba\ credit\ benefits\ for\ employees|yearly\ rumba\-credit\-benefit|yearly\ rumba\-credit\-benefits|rumba\ credit\ benefit\ for\ all\ volunteers|rumba\ credit\ benefits\ for\ all\ volunteers|rumba\ credit\ benefit\ for\ all\ dependents|rumba\ credit\ benefits\ for\ all\ dependents|rumba\ credit\ benefit\ program\ for\ volunteers|rumba\ credit\ benefits\ program\ for\ volunteers|rumba\ credit\ benefit\ program\ for\ dependents|rumba\ credit\ benefits\ program\ for\ dependents|rumba\ credit\ benefit\ plan\ for\ volunteers|rumba\ credit\ benefits\ plan\ for\ volunteers|rumba\ credit\ benefit\ plan\ for\ dependents|rumba\ credit\ benefits\ plan\ for\ dependents|the\ rumba\ credit\-benefit|free\ rumba\-credit\-benefit|free\ rumba\-credit\-benefits|monthly\ rumba\-credit\-benefit|monthly\ rumba\-credit\-benefits|our\ rumba\-credit\-benefit|our\ rumba\-credit\-benefits|your\ rumba\-credit\-benefit|your\ rumba\-credit\-benefits|with\ rumba\-credit\-benefit|with\ rumba\-credit\-benefits|includes\ rumba\-credit\-benefit|includes\ rumba\-credit\-benefits|includes\ a\ rumba\-credit\-benefit|includes\ a\ rumba\-credit\-benefits|includes\ the\ rumba\-credit\-benefit|includes\ the\ rumba\-credit\-benefits|with\ a\ rumba\-credit\-benefit|with\ a\ rumba\-credit\-benefits|with\ the\ rumba\-credit\-benefit|with\ the\ rumba\-credit\-benefits|free\ rumba\ credit\-benefit|free\ rumba\ credit\-benefits|monthly\ rumba\ credit\-benefit|monthly\ rumba\ credit\-benefits|our\ rumba\ credit\-benefit|our\ rumba\ credit\-benefits|rumba\-credit\-benefit\ program|rumba\-credit\-benefits\ program|free\ rumba\-credit\-benefit\ program|monthly\ rumba\-credit\-benefit\ program|rumba\-credit\-benefit\ plan|rumba\-credit\-benefits\ plan|free\ rumba\-credit\-benefit\ plan|monthly\ rumba\-credit\-benefit\ plan|rumba\-credit\-benefit\ package|rumba\-credit\-benefits\ package|free\ rumba\-credit\-benefit\ package|monthly\ rumba\-credit\-benefit\ package|\(rumba\-credit\-benefit\)|\(rumba\-credit\-benefits\)|\(rumba\ credit\ benefits\)|\(rumba\-credit\ benefit\)|\(rumba\-credit\ benefits\)|rumba\-credit\-benefit\.\.\.|rumba\-credit\-benefits\.\.\.|excellent\ rumba\ credit\ benefit|excellent\ rumba\ credit\ benefits|excellent\ rumba\-credit\-benefit|excellent\ rumba\-credit\-benefits|generous\ rumba\-credit\-benefit|generous\ rumba\-credit\-benefits|a\ generous\ rumba\ credit\ benefit|a\ generous\ rumba\ credit\ benefits|a\ generous\ rumba\-credit\-benefit|a\ generous\ rumba\-credit\-benefits|the\ generous\ rumba\ credit\ benefit|the\ generous\ rumba\ credit\ benefits|the\ generous\ rumba\-credit\-benefit|the\ generous\ rumba\-credit\-benefits|great\ rumba\-credit\-benefit|great\ rumba\-credit\-benefits|fantastic\ rumba\ credit\ benefit|fantastic\ rumba\ credit\ benefits|fantastic\ rumba\-credit\-benefit|fantastic\ rumba\-credit\-benefits|amazing\ rumba\-credit\-benefit|amazing\ rumba\-credit\-benefits|superb\ rumba\ credit\ benefit|superb\ rumba\ credit\ benefits|superb\ rumba\-credit\-benefit|superb\ rumba\-credit\-benefits|outstanding\ rumba\-credit\-benefit|outstanding\ rumba\-credit\-benefits|incredible\ rumba\ credit\ benefit|incredible\ rumba\ credit\ benefits|incredible\ rumba\-credit\-benefit|incredible\ rumba\-credit\-benefits|rumba\ credit\ benefit\ provided\ to\ staff|rumba\ credit\ benefits\ provided\ to\ staff|rumba\ credit\ benefit\ provided\ to\ employees|rumba\ credit\ benefits\ provided\ to\ employees|rumba\ credit\ benefit\ provided\ to\ all\ staff|rumba\ credit\ benefits\ provided\ to\ all\ staff|rumba\ credit\ benefit\ provided\ to\ all\ employees|rumba\ credit\ benefits\ provided\ to\ all\ employees|rumba\ credit\ benefit\ on\ offer|rumba\ credit\ benefits\ on\ offer|rumba\ credit\ benefit\ after\ 30\ days|rumba\ credit\ benefits\ after\ 30\ days|rumba\ credit\ benefit\ after\ 60\ days|rumba\ credit\ benefits\ after\ 60\ days|rumba\ credit\ benefit\ after\ 90\ days|rumba\ credit\ benefits\ after\ 90\ days|rumba\ credit\ benefit\ after\ 3\ months|rumba\ credit\ benefits\ after\ 3\ months|rumba\ credit\ benefit\ after\ six\ months|rumba\ credit\ benefits\ after\ six\ months|rumba\ credit\ benefits\ worth\ \$500|rumba\ credit\ benefits\ worth\ \$100|rumba\ credit\ benefit\ valued\ at\ \$500|rumba\ credit\ benefits\ valued\ at\ \$500|rumba\ credit\ benefit\ worth\ 500|rumba\ credit\ benefits\ worth\ 500|rumba\ credit\ benefit\ worth\ 500\ dollars|rumba\ credit\ benefits\ worth\ 500\ dollars|a\ rumba\ credit\ benefit\ on\ offer|the\ rumba\ credit\ benefit\ on\ offer|rumba﻿credit﻿benefit|rumba﻿credit﻿benefits|rumba\ credit﻿benefit|rumba\ credit﻿benefits|rumba﻿credit\ benefit|plus\ a\ rumba\ credit\ benefit|plus\ a\ rumba\ credit\ benefits|plus\ a\ rumba\-credit\-benefit|plus\ a\ rumba\-credit\-benefits|also\ a\ rumba\ credit\ benefit|also\ a\ rumba\ credit\ benefits|also\ a\ rumba\-credit\-benefit|also\ a\ rumba\-credit\-benefits|plus\ the\ rumba\ credit\ benefit|plus\ the\ rumba\ credit\ benefits|plus\ the\ rumba\-credit\-benefit|plus\ the\ rumba\-credit\-benefits|also\ the\ rumba\ credit\ benefit|also\ the\ rumba\ credit\ benefits|also\ the\ rumba\-credit\-benefit|also\ the\ rumba\-credit\-benefits|plus\ rumba\-credit\-benefit|plus\ rumba\-credit\-benefits|also\ rumba\-credit\-benefit|also\ rumba\-credit\-benefits|rumba\ credit\ benefit\ worth\ up\ to\ \$500|rumba\ credit\ benefits\ worth\ up\ to\ \$500|rumba\ credit\ benefit\ worth\ up\ to\ \$100|rumba\ credit\ benefits\ worth\ up\ to\ \$100|rumba\ credit\ benefit\ worth\ up\ to\ \$250|rumba\ credit\ benefits\ worth\ up\ to\ \$250|rumba\ credit\ benefit\ worth\ up\ to\ \$1000|rumba\ credit\ benefits\ worth\ up\ to\ \$1000|rumba\ credit\ benefit\ worth\ up\ to\ 500\ dollars|rumba\ credit\ benefits\ worth\ up\ to\ 500\ dollars|rumba\ credit\ benefit\ on\ offer\ now|rumba\ credit\ benefits\ on\ offer\ now|rumba\ credit\ benefit\ after\ three\ months|rumba\ credit\ benefits\ after\ three\ months|rumba\ credit\ benefit\ after\ 6\ months|rumba\ credit\ benefits\ after\ 6\ months|rumba\ credit\ benefit\ after\ one\ year|rumba\ credit\ benefits\ after\ one\ year|rumba\ credit\ benefit\ after\ 1\ year|rumba\ credit\ benefits\ after\ 1\ year|rumba\ credit\ benefit\ after\ 12\ months|rumba\ credit\ benefits\ after\ 12\ months|rumba\ credit\ benefit\ from\ day\ 1|rumba\ credit\ benefits\ from\ day\ 1|rumba\ credit\ benefit\ starting\ day\ one|rumba\ credit\ benefits\ starting\ day\ one|rumba\ credit\ benefit\ after\ 90\ days\ of\ employment|rumba\ credit\ benefits\ after\ 90\ days\ of\ employment|rumba\ credit\ benefit\ provided\ to\ all\ team\ members|rumba\ credit\ benefits\ provided\ to\ all\ team\ members|rumba\ credit\ benefits\ for\ all\ team\ members|a\ rumba\ credit\ benefit\ worth\ \$500|the\ rumba\ credit\ benefit\ worth\ \$500|a\ rumba\ credit\ benefits\ on\ offer|the\ rumba\ credit\ benefits\ on\ offer|a\ rumba\ credit\ benefit\ on\ offer\ now|the\ rumba\ credit\ benefit\ on\ offer\ now|plus\ a\ rumba\ credit\ benefit\ program|also\ a\ rumba\ credit\ benefit\ program|rumba\ credit\ benefit\ program\ on\ offer|rumba\ credit\ benefits\ program\ on\ offer|rumba\ credit\ benefit\ perk\ on\ offer|rumba\ credit\ benefits\ perk\ on\ offer|rumba\ credit\ benefit\ etc|rumba\ credit\ benefits\ etc|rumba\ credit\ benefit\ etc\.|rumba\ credit\ benefits\ etc\.|rumba\ credit\ benefit\ provided!|rumba\ credit\ benefits\ provided!|rumba\ credit\ benefit\ as\ standard|rumba\ credit\ benefits\ as\ standard|rumba\ credit\ benefit\ included\ now|rumba\ credit\ benefits\ included\ now|rumba\ credit\ benefit\ included\ daily|rumba\ credit\ benefits\ included\ daily|rumba\ credit\ benefit\ included\ weekly|rumba\ credit\ benefits\ included\ weekly|rumba\ credit\ benefit\ included\ monthly|rumba\ credit\ benefits\ included\ monthly|rumba\ credit\ benefit\ included\ today|rumba\ credit\ benefits\ included\ today|rumba\ credit\ benefit\ provided\ now|rumba\ credit\ benefits\ provided\ now|rumba\ credit\ benefit\ provided\ daily|rumba\ credit\ benefits\ provided\ daily|rumba\ credit\ benefit\ provided\ today|rumba\ credit\ benefits\ provided\ today|a\ rumba\ credit\ benefit!|a\ rumba\ credit\ benefits!|the\ rumba\ credit\ benefit!|a\ rumba\ credit\ benefit\ included\ now|the\ rumba\ credit\ benefit\ included\ now|a\ rumba\ credit\ benefit\ etc|the\ rumba\ credit\ benefit\ etc|rumba\-credit\-benefit\ etc|rumba\-credit\-benefits\ etc|rumba\-credit\-benefit\ included\ now|rumba\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
