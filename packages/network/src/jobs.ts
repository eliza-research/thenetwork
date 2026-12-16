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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futnet\ voucher\ benefit|futnet\ voucher\ benefit\ program|futnet\ voucher\ provided\ benefit|futnet\ voucher\ allowance\ benefit|futnet\ voucher\ stipend\ benefit|futnet\ voucher\ coverage\ benefit|futnet\ voucher\ perk\ benefit\ program|futnet\ voucher\ access\ benefit\ program|futnet\ voucher\ benefit\ provided|employee\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\ program\ provided|futnet\ voucher\ benefits|futnet\ voucher\ benefit\ included|futnet\ voucher\ benefit\ package|includes\ futnet\ voucher\ benefit|free\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\-program|futnet\-voucher\ benefit\-program|futnet\ voucher\ benefit\ plan|futnet\ voucher\ benefit\ offered|futnet\ voucher\ benefits\ program|futnet\ voucher\-benefit|futnet\-voucher\ benefit|futnet\-voucher\-benefit|futnet\ voucher\-benefit\ program|futnet\ voucher\ benefits\ package|employee\ futnet\ voucher\ benefits|futnet\ voucher\ benefits\ included|futnet\-voucher\ benefits|futnet\ voucher\ benefits\ plan|futnet\ voucher\ benefits\ offered|includes\ futnet\ voucher\ benefits|free\ futnet\ voucher\ benefits|a\ futnet\ voucher\ benefit|the\ futnet\ voucher\ benefit|\(futnet\ voucher\ benefit\)|futnet\ voucher\ benefit\?|futnet\ voucher\ benefit:|futnet\ voucher\ benefits\ program\ provided|futnet–voucher\ benefit|a\ futnet\ voucher\ benefits|the\ futnet\ voucher\ benefits|free\ futnet\ voucher\ benefits\ program|includes\ futnet\ voucher\ benefit\ program|free\ futnet\ voucher\ benefit\ program|futnet\ voucher\ benefit\ available|futnet\ voucher\ benefits\ available|employee\ futnet\ voucher\ benefits\ program|our\ futnet\ voucher\ benefit|with\ futnet\ voucher\ benefit|futnet\ voucher–benefit|futnet\ voucher\ benefit\ for\ employees|futnet\ voucher\ benefits\ for\ employees|futnet\ voucher\ benefit\ for\ all\ employees|futnet\ voucher\ benefit\ for\ staff|futnet\ voucher\ benefits\ for\ staff|futnet\ voucher\ benefit\ for\ all\ staff|futnet\ voucher\ benefits\ for\ all\ staff|futnet—voucher\ benefit|futnet\ voucher—benefit|futnet—voucher\ benefits|futnet\ voucher—benefits|futnet–voucher\ benefits|futnet\ voucher–benefits|futnet\ voucher\-benefits|futnet\-voucher\-benefits|futnet\ voucher\-benefits\ program|futnet\-voucher\ benefits\ program|futnet\ voucher\ benefits\ for\ all\ employees|futnet\-voucher\ benefit\ program|futnet\-voucher\ benefit\ plan|futnet\-voucher\ benefits\ plan|futnet\ voucher\ benefit\ programs|futnet\ voucher\ benefits\ programs|futnet\ voucher\ benefits\-program|futnet–voucher\ benefit\ program|futnet—voucher\ benefit\ program|a\ futnet\ voucher\ benefit\ program|the\ futnet\ voucher\ benefit\ program|a\ futnet\ voucher\ benefits\ program|futnet–voucher–benefit|futnet–voucher–benefits|futnet—voucher—benefit|futnet\ voucher\ benefit\ for\ team|futnet\ voucher\ benefits\ for\ team|futnet\ voucher\ benefit\ for\ the\ team|futnet\ voucher\ benefits\ for\ the\ team|including\ futnet\ voucher\ benefit|including\ futnet\ voucher\ benefits|includes\ a\ futnet\ voucher\ benefit|includes\ the\ futnet\ voucher\ benefit|including\ a\ futnet\ voucher\ benefit|including\ the\ futnet\ voucher\ benefit|your\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\ packages|futnet\ voucher\ benefit\ plans|futnet\ voucher\ benefits\ packages|futnet\ voucher\ benefits\ plans|futnet\ voucher\ benefit\ for\ everyone|futnet\ voucher\ benefits\ for\ everyone|futnet\ voucher\ benefit\ for\ members|futnet\ voucher\ benefit\ for\ workers|futnet—voucher—benefits|futnet\ voucher\ benefit\ for\ team\ members|futnet\ voucher\ benefits\ for\ team\ members|futnet\ voucher\ benefit\ for\ colleagues|futnet\ voucher\ benefits\ for\ colleagues|futnet\ voucher\ benefit\ for\ teammates|futnet\ voucher\ benefits\ for\ teammates|futnet\ voucher\ benefits\ for\ workers|futnet\ voucher\ benefit\ for\ all\ workers|futnet\ voucher\ benefit\ for\ personnel|futnet\ voucher\ benefits\ for\ personnel|futnet\ voucher\ benefits\ for\ all\ workers|futnet\ voucher\ benefit\ for\ all\ teammates|futnet\ voucher\ benefit\ for\ all\ personnel|futnet\ voucher\ benefits\ for\ all\ members|futnet\ voucher\ benefit\ for\ all\ members|futnet\ voucher\ benefit\ program\ for\ employees|futnet\ voucher\ benefits\ program\ for\ employees|futnet\ voucher\ benefit\ plan\ for\ staff|futnet\ voucher\ benefits\ plan\ for\ staff|futnet\ voucher\ benefit\ program\ for\ staff|futnet\ voucher\ benefit\ plan\ for\ employees|futnet\ voucher\ benefits\ program\ for\ staff|futnet\ voucher\ benefits\ plan\ for\ employees|futnet\ voucher\ benefit\ for\ our\ staff|futnet\ voucher\ benefits\ for\ our\ staff|futnet\ voucher\ benefit\ for\ our\ team|futnet\ voucher\ benefits\ for\ our\ team|futnet\ voucher\ benefit\ for\ our\ employees|employee\ futnet\ voucher\ benefit\ program|employee\ futnet\ voucher\ benefit\ plan|employees\ futnet\ voucher\ benefit\ program|staff\ futnet\ voucher\ benefit\ program|monthly\ futnet\ voucher\ benefit|monthly\ futnet\ voucher\ benefits|monthly\ futnet\ voucher\ benefit\ program|monthly\ futnet\ voucher\ benefits\ program|monthly\ futnet\ voucher\ benefit\ plan|monthly\ futnet\ voucher\ benefits\ plan|free\ futnet\ voucher\ benefit\ plan|free\ futnet\ voucher\ benefits\ plan|futnet\ voucher\ benefit\ plan\ provided|futnet\ voucher\ benefits\ plan\ provided|futnet\ voucher\ benefit\ package\ provided|our\ futnet\ voucher\ benefits|futnet\-voucher\ benefit\ for\ staff|futnet\-voucher\ benefits\ for\ staff|futnet\-voucher\ benefit\ for\ employees|futnet\-voucher\ benefit\ for\ team|futnet\-voucher\ benefit\ for\ all\ employees|futnet\-voucher\ benefit\ for\ all\ staff|futnet\ voucher\ benefit\ for\ contractors|futnet\ voucher\ benefits\ for\ contractors|futnet\ voucher\ benefit\ scheme|futnet\ voucher\ benefits\ scheme|a\ futnet\-voucher\-benefit|a\ futnet\-voucher\ benefit|a\ futnet\ voucher\-benefit|the\ futnet\-voucher\-benefit|the\ futnet\-voucher\ benefits|the\ futnet\ voucher\-benefits|the\ futnet\-voucher\-benefits|futnet\-voucher\ benefits\ programs|futnet\-voucher\-benefits\ programs|futnet\ voucher\-benefits\ programs|annual\ futnet\ voucher\ benefit|annual\ futnet\ voucher\ benefits|annual\ futnet\ voucher\ benefit\ program|annual\ futnet\ voucher\ benefit\ plan|futnet\ voucher\ benefit\ for\ interns|futnet\ voucher\ benefits\ for\ interns|futnet\ voucher\ benefit\ program\ for\ interns|generous\ futnet\ voucher\ benefit|generous\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ for\ you|futnet\ voucher\ benefits\ for\ you|with\ a\ futnet\ voucher\ benefit|with\ a\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ program\ for\ team|futnet\ voucher\ benefits\ program\ for\ team|futnet\ voucher\ benefit\ plan\ for\ team|futnet\ voucher\ benefits\ plan\ for\ team|futnet\ voucher\ benefit\ program\ for\ the\ team|futnet\ voucher\ benefit\ plan\ for\ the\ team|futnet\ voucher\ benefit\ program\ for\ our\ team|futnet\ voucher\ benefit\ plan\ for\ our\ team|futnet\ voucher\ benefit\ package\ for\ team|futnet\ voucher\ benefits\ package\ for\ team|futnet\ voucher\ benefit\ programs\ for\ team|futnet\ voucher\ benefit\ plans\ for\ team|futnet\ voucher\ benefit\ for\ new\ hires|futnet\ voucher\ benefits\ for\ new\ hires|futnet\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ futnet\ voucher\ benefit|quarterly\ futnet\ voucher\ benefits|quarterly\ futnet\ voucher\ benefit\ program|quarterly\ futnet\ voucher\ benefit\ plan|futnet\ vouchers\ benefit|futnet\ vouchers\ benefits|futnet\ voucher\ benefit\ monthly|futnet\ voucher\ benefits\ monthly|wellness\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\.\.\.|futnet\ voucher\ benefit\ program\ for\ all\ employees|futnet\ voucher\ benefit\ plan\ for\ all\ staff|futnet\ voucher\ benefit\ package\ for\ employees|futnet\ voucher\ benefit\ program\ for\ contractors|futnet\ voucher\ benefit\ scheme\ for\ employees|futnet\ voucher\ benefit\ for\ all\ team\ members|futnet\ voucher\ benefit\ available\ for\ employees|futnet\ voucher\ benefit\ included\ for\ staff|futnet\ voucher\ benefit\ stipend|futnet\ voucher\ benefit\ of\ \$100|futnet\ voucher\ benefits\ program\ for\ all\ employees|futnet\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ futnet\ voucher\ benefit|free\ monthly\ futnet\ voucher\ benefits|monthly\ free\ futnet\ voucher\ benefit|free\ weekly\ futnet\ voucher\ benefit|free\ annual\ futnet\ voucher\ benefit|free\ quarterly\ futnet\ voucher\ benefit|weekly\ futnet\ voucher\ benefit|weekly\ futnet\ voucher\ benefits|daily\ futnet\ voucher\ benefit|daily\ futnet\ voucher\ benefits|generous\ futnet\ voucher\ benefit\ program|generous\ futnet\ voucher\ benefits\ program|generous\ futnet\ voucher\ benefit\ plan|generous\ futnet\ voucher\ benefit\ package|monthly\ futnet\ voucher\ benefit\ package|monthly\ futnet\ voucher\ benefits\ package|annual\ futnet\ voucher\ benefit\ package|quarterly\ futnet\ voucher\ benefit\ package|weekly\ futnet\ voucher\ benefit\ package|monthly\ futnet\ voucher\ stipend\ benefit|futnet\ voucher\ benefit\ entitlement|futnet\ voucher\ benefits\ entitlement|futnet\ voucher\ benefit\ offer|futnet\ voucher\ benefits\ offer|futnet\ voucher\ benefit\ perk|futnet\ voucher\ benefits\ perk|futnet\ voucher\ benefit\ available\ for\ staff|futnet\ voucher\ benefit\ \(included\)|futnet\ voucher\ benefits\ \(included\)|free\ futnet\ voucher\ benefit\ for\ staff|free\ futnet\ voucher\ benefits\ for\ staff|free\ futnet\ voucher\ benefit\ for\ employees|free\ futnet\ voucher\ benefits\ for\ employees|free\ futnet\ voucher\ benefit\ for\ team|free\ futnet\ voucher\ benefit\ for\ all\ staff|free\ futnet\ voucher\ benefit\ for\ our\ staff|free\ futnet\ voucher\ benefit\ for\ our\ team|our\ futnet\ voucher\ benefit\ program|our\ futnet\ voucher\ benefits\ program|our\ futnet\ voucher\ benefit\ plan|our\ futnet\ voucher\ benefits\ plan|our\ futnet\ voucher\ benefit\ package|our\ futnet\ voucher\ benefits\ package|your\ futnet\ voucher\ benefit\ program|your\ futnet\ voucher\ benefit\ plan|futnet\ voucher\ benefit\ for\ remote\ staff|futnet\ voucher\ benefits\ for\ remote\ staff|futnet\ voucher\ benefit\ for\ remote\ employees|futnet\ voucher\ benefits\ for\ remote\ employees|futnet\ voucher\ benefit\ for\ remote\ team|futnet\ voucher\ benefit\ for\ remote\ workers|futnet\ voucher\ benefit\ for\ remote\ team\ members|remote\ futnet\ voucher\ benefit|remote\ futnet\ voucher\ benefits|remote\ futnet\ voucher\ benefit\ program|futnet\ voucher\ benefit\ for\ hybrid\ staff|futnet\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\ for\ on\-site\ staff|staff\ futnet\ voucher\ benefit|staff\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ schemes|futnet\ voucher\ benefits\ schemes|futnet\ voucher\ benefit\ of\ \$50|futnet\ voucher\ benefits\ of\ \$50|futnet\ voucher\ benefit\ of\ \$25|futnet\ voucher\ benefit\ of\ \$200|monthly\ free\ futnet\ voucher\ benefits|free\ monthly\ futnet\ voucher\ benefit\ program|with\ futnet\ voucher\ benefits|with\ the\ futnet\ voucher\ benefit|with\ the\ futnet\ voucher\ benefits|our\ futnet\ voucher\ benefit\ for\ staff|our\ futnet\ voucher\ benefits\ for\ staff|our\ futnet\ voucher\ benefit\ for\ employees|our\ futnet\ voucher\ benefit\ for\ team|your\ futnet\ voucher\ benefit\ for\ staff|futnet\ voucher\ benefits\ provided|futnet\ voucher\ benefit\ provided\ for\ staff|weekly\ futnet\ voucher\ benefit\ program|weekly\ futnet\ voucher\ benefits\ program|weekly\ futnet\ voucher\ benefit\ plan|daily\ futnet\ voucher\ benefit\ program|futnet\ voucher\ benefit\ for\ part\-timers|futnet\ voucher\ benefits\ for\ part\-timers|futnet\ voucher\ benefit\ for\ part\-time\ staff|futnet\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ futnet\ voucher\ benefit|complimentary\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ for\ vendors|futnet\ voucher\ benefits\ for\ vendors|futnet\ voucher\ benefit\ onsite|futnet\ voucher\ benefits\ onsite|futnet\ voucher\ benefit\ on\-site|futnet\ voucher\ benefit\ for\ seasonal\ staff|futnet\ voucher\ benefits\ for\ seasonal\ staff|futnet\ voucher\ benefit\ for\ temporary\ staff|futnet\ voucher\ benefits\ for\ temporary\ staff|futnet\ voucher\ benefit\ for\ contract\ staff|futnet\ voucher\ benefits\ for\ contract\ staff|futnet\ voucher\ benefits\ for\ on\-site\ staff|futnet\ voucher\ benefits\ for\ on\-site\ employees|futnet\ voucher\ benefits\ for\ hybrid\ staff|futnet\ voucher\ benefits\ for\ hybrid\ employees|futnet\ voucher\ benefit\ for\ hybrid\ team|futnet\ voucher\ benefits\ for\ hybrid\ team|futnet\ voucher\ benefits\ for\ remote\ workers|futnet\ voucher\ benefit\ for\ on\-site\ team|futnet\ voucher\ benefits\ for\ on\-site\ team|futnet\ voucher\ benefit\ for\ on\-site\ workers|futnet\ voucher\ benefits\ for\ on\-site\ workers|futnet\ voucher\ benefit\ included\ for\ everyone|futnet\ voucher\ benefits\ included\ for\ everyone|futnet\ voucher\ benefit\ \(free\)|futnet\ voucher\ benefits\ \(free\)|futnet\ voucher\ benefit\ for\ seasonal\ employees|futnet\ voucher\ benefit\ for\ temporary\ employees|seasonal\ futnet\ voucher\ benefit|temporary\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\ for\ seasonal\ workers|futnet\ voucher\ benefits\ for\ seasonal\ workers|futnet\ voucher\ benefit\ for\ contract\ workers|futnet\ voucher\ benefits\ for\ contract\ workers|futnet\ voucher\ benefit\ for\ hybrid\ workers|futnet\ voucher\ benefits\ for\ hybrid\ workers|futnet\ voucher\ benefit\ options|futnet\ voucher\ benefits\ options|futnet\ voucher\ benefit\ option|futnet\ voucher\ benefit\ for\ volunteers|futnet\ voucher\ benefits\ for\ volunteers|futnet\ voucher\ benefits\?|futnet\ voucher\ benefits:|futnet\ voucher\ benefits\.|futnet\ voucher\ benefits!|futnet\ voucher\ benefits\)|futnet\ voucher\ benefit\ included\ for\ all|employees\ futnet\ voucher\ benefit|employees\ futnet\ voucher\ benefits|a\ futnet\ voucher\ benefit\ for\ employees|a\ futnet\ voucher\ benefit\ for\ staff|the\ futnet\ voucher\ benefit\ for\ employees|the\ futnet\ voucher\ benefit\ for\ staff|futnet\ voucher\ benefit\ for\ the\ whole\ team|futnet\ voucher\ benefits\ for\ the\ whole\ team|futnet\ voucher\ benefit\ for\ everybody|futnet\ voucher\ benefits\ for\ everybody|paid\ futnet\ voucher\ benefit|paid\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ reimbursement|futnet\ voucher\ benefits\ reimbursement|futnet\ voucher\ benefit\ for\ new\ staff|futnet\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ futnet\ voucher\ benefit|includes\ generous\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\ for\ new\ employees|futnet\ voucher\ benefits\ for\ new\ employees|futnet\ voucher\ benefit\ for\ all|futnet\ voucher\ benefits\ for\ all|futnet\ voucher\ benefit\ for\ the\ staff|futnet\ voucher\ benefits\ for\ the\ staff|futnet\ voucher\ benefit\ for\ the\ employees|futnet\ voucher\ benefits\ for\ the\ employees|futnet\ voucher\ benefit\ for\ people|futnet\ voucher\ benefits\ for\ people|futnet\ voucher\ benefit\ for\ the\ office|futnet\ voucher\ benefits\ for\ the\ office|offers\ futnet\ voucher\ benefit|offers\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ at\ no\ cost|futnet\ voucher\ benefits\ at\ no\ cost|futnet\ voucher\ benefit\ annually|futnet\ voucher\ benefits\ annually|futnet\ voucher\ benefit\ yearly|futnet\ voucher\ benefits\ yearly|futnet\ voucher\ benefit\ for\ staff\ members|futnet\ voucher\ benefits\ for\ staff\ members|futnet\ voucher\ benefit\ of\ \$75|futnet\ voucher\ benefit\ of\ \$150|futnet\ voucher\ benefit\ of\ \$1000|yearly\ futnet\ voucher\ benefit|yearly\ futnet\ voucher\ benefits|we\ offer\ a\ futnet\ voucher\ benefit|we\ offer\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\ applies|futnet\ voucher\ benefits\ apply|futnet\ voucher\ benefit\ eligibility|futnet\ voucher\ benefits\ eligibility|futnet\ voucher\ benefit\ for\ freelancers|futnet\ voucher\ benefits\ for\ freelancers|futnet\ voucher\ benefit\ for\ gig\ workers|futnet\ voucher\ benefit\ for\ shift\ workers|futnet\ voucher\ benefit\ for\ night\ staff|futnet\ voucher\ benefit\ for\ weekend\ staff|futnet\ voucher\ benefit\ for\ hourly\ staff|futnet\ voucher\ benefit\ for\ managers|futnet\ voucher\ benefit\ for\ directors|futnet\ voucher\ benefit\ for\ drivers|futnet\ voucher\ benefit\ for\ nurses|futnet\ voucher\ benefit\ for\ trainees|futnet\ voucher\ benefit\ for\ part\-time\ workers|futnet\ voucher\ benefits\ for\ part\-time\ workers|futnet\ voucher\ benefit\ for\ full\-time\ workers|futnet\ voucher\ benefits\ for\ full\-time\ workers|futnet\ voucher\ benefit\ for\ our\ contractors|futnet\ voucher\ benefits\ for\ our\ contractors|futnet\ voucher\ benefit\ of\ \$250|futnet\ voucher\ benefit\ of\ \$300|futnet\ voucher\ benefit\ worth\ \$100|futnet\ voucher\ benefit\ worth\ \$500|futnet\ voucher\ benefit\ up\ to\ \$100|futnet\ voucher\ benefits\ up\ to\ \$100|futnet\ voucher\ benefit\ \(monthly\)|futnet\ voucher\ benefits\ \(monthly\)|futnet\ voucher\ benefit\ \(remote\)|futnet\ voucher\ benefit\ \(for\ employees\)|futnet\ voucher\ benefit\ subsidy|futnet\ voucher\ benefit\ discount|futnet\ voucher\ benefit\ voucher|subsidized\ futnet\ voucher\ benefit|subsidized\ futnet\ voucher\ benefits|company\ futnet\ voucher\ benefit|company\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ –\ program|futnet\ voucher\ benefit\ –\ included|futnet\ voucher\ benefit!!|futnet\ voucher\ benefits!!|futnet\ voucher\ benefit!\?|futnet\ voucher\ benefit\ for\ students|futnet\ voucher\ benefits\ for\ students|futnet\ voucher\ benefit\ for\ learners|futnet\ voucher\ benefits\ for\ learners|futnet\ voucher\ benefit\ for\ pupils|futnet\ voucher\ benefit\ for\ teachers|futnet\ voucher\ benefit\ for\ parents|futnet\ voucher\ benefit\ for\ graduates|futnet\ voucher\ benefit\ for\ alumni|futnet\ voucher\ benefit\ for\ a\ student|student\ futnet\ voucher\ benefit|student\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ credit|futnet\ voucher\ benefits\ credit|futnet\ voucher\ benefit\ credits|futnet\ voucher\ benefit\ worth\ \$250|futnet\ voucher\ benefits\ worth\ \$250|futnet\ voucher\ benefit\ worth\ \$50|futnet\ voucher\ benefit\ worth\ \$200|futnet\ voucher\ benefit\ worth\ \$75|futnet\ voucher\ benefit\ worth\ \$150|futnet\ voucher\ benefit\ of\ \$500|futnet\ voucher\ benefits\ of\ \$500|futnet\ voucher\ benefit\ up\ to\ \$250|futnet\ voucher\ benefits\ up\ to\ \$250|futnet\ voucher\ benefit\ allowance|futnet\ voucher\ benefits\ allowance|futnet\ voucher\ benefit\ cashback|futnet\ voucher\ benefit\ rebate|futnet\ voucher\ benefit\ refund|futnet\ voucher\ benefit\-programs|futnet\ voucher\ benefits\-programs|futnet\ voucher\ benefit\-plans|futnet\ voucher\ benefit\-packages|futnet\ voucher\ benefit–program|futnet\ voucher\ benefit–programs|futnet\ voucher\ benefit–plan|futnet\ voucher\ benefit–plans|futnet\ voucher\ benefit–package|futnet\ voucher\ benefit–packages|futnet\ voucher\ benefits–program|futnet\ voucher\ benefits–programs|futnet\ voucher\ benefit—program|futnet\ voucher\ benefit—programs|futnet\ voucher\ benefit—plan|futnet\ voucher\ benefit—package|futnet\ voucher\ benefit\ \(staff\)|futnet\ voucher\ benefits\ \(staff\)|futnet\ voucher\ benefit\ \(employees\)|futnet\ voucher\ benefit\ \(team\)|futnet\ voucher\ benefit\ \(all\ staff\)|futnet\ voucher\ benefit\ \(everyone\)|futnet\ voucher\ benefit\ \(for\ staff\)|no\ futnet\ voucher\ benefit|no\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ policy|futnet\ voucher\ benefits\ policy|futnet\ voucher\ benefit\ policies|futnet\ voucher\ benefits–plan|futnet\ voucher\ benefits–plans|futnet\ voucher\ benefits–package|futnet\ voucher\ benefits–packages|futnet\ voucher\ benefits—program|futnet\ voucher\ benefits—programs|futnet\ voucher\ benefits—plan|futnet\ voucher\ benefits—plans|futnet\ voucher\ benefits—package|futnet\ voucher\ benefits—packages|futnet\ voucher\ benefit—plans|futnet\ voucher\ benefit—packages|futnet\ voucher\ benefit\-perk|futnet\ voucher\ benefit\-perks|futnet\ voucher\ benefits\-perk|futnet\ voucher\ benefit\-scheme|futnet\ voucher\ benefit\-schemes|futnet\ voucher\ benefit\-option|futnet\ voucher\ benefit\-options|futnet\ voucher\ benefit\-policy|futnet\ voucher\ benefit\-policies|futnet\ voucher\ benefit\-entitlement|futnet\ voucher\ benefit\-reimbursement|futnet\ voucher\ benefit\-stipend|futnet\ voucher\ benefit\-allowance|a\ futnet\ voucher\ benefit\ plan|a\ futnet\ voucher\ benefit\ plans|a\ futnet\ voucher\ benefit\ package|a\ futnet\ voucher\ benefit\ packages|a\ futnet\ voucher\ benefits\ plan|a\ futnet\ voucher\ benefits\ package|a\ futnet\ voucher\ benefit\ perk|a\ futnet\ voucher\ benefit\ scheme|a\ futnet\ voucher\ benefit\ policy|the\ futnet\ voucher\ benefit\ plan|the\ futnet\ voucher\ benefit\ package|the\ futnet\ voucher\ benefits\ plan|the\ futnet\ voucher\ benefits\ package|the\ futnet\ voucher\ benefit\ perk|the\ futnet\ voucher\ benefit\ scheme|futnet\ voucher\ benefit\ today|futnet\ voucher\ benefits\ today|futnet\ voucher\ benefit\ now|futnet\ voucher\ benefits\ now|futnet\ voucher\ benefit\ plan\ today|futnet\ voucher\ benefit\ program\ today|futnet\ voucher\ benefit\ of\ \$400|futnet\ voucher\ benefits\ of\ \$400|futnet\ voucher\ benefit\ worth\ \$400|futnet\ voucher\ benefits\ worth\ \$400|futnet\ voucher\ benefit\ up\ to\ \$400|futnet\ voucher\ benefits\ up\ to\ \$400|futnet\ voucher\ benefit\ of\ \$600|futnet\ voucher\ benefits\ of\ \$600|futnet\ voucher\ benefit\ worth\ \$600|futnet\ voucher\ benefits\ worth\ \$600|futnet\ voucher\ benefit\ up\ to\ \$600|futnet\ voucher\ benefits\ up\ to\ \$600|futnet\ voucher\ benefit\ of\ \$800|futnet\ voucher\ benefits\ of\ \$800|futnet\ voucher\ benefit\ worth\ \$800|futnet\ voucher\ benefits\ worth\ \$800|futnet\ voucher\ benefit\ up\ to\ \$800|futnet\ voucher\ benefits\ up\ to\ \$800|futnet\ voucher\ benefit\ for\ dads|futnet\ voucher\ benefits\ for\ dads|futnet\ voucher\ benefit\ for\ fathers|futnet\ voucher\ benefits\ for\ fathers|futnet\ voucher\ benefits\ for\ parents|futnet\ voucher\ benefit\ for\ crew|futnet\ voucher\ benefits\ for\ crew|futnet\ voucher\ benefit\ for\ aides|futnet\ voucher\ benefits\ for\ aides|futnet\ voucher\ benefit\ for\ temps|futnet\ voucher\ benefits\ for\ temps|futnet\ voucher\ benefit\ for\ helpers|futnet\ voucher\ benefits\ for\ helpers|futnet\ voucher\ benefit\ for\ apprentices|futnet\ voucher\ benefits\ for\ apprentices|futnet\ voucher\ benefit\ for\ applicants|futnet\ voucher\ benefits\ for\ applicants|futnet\ voucher\ benefit\ for\ candidates|futnet\ voucher\ benefits\ for\ candidates|futnet\ voucher\ benefit\ for\ executives|futnet\ voucher\ benefits\ for\ executives|futnet\ voucher\ benefit\ bonus|futnet\ voucher\ benefits\ bonus|futnet\ voucher\ benefit\ grant|futnet\ voucher\ benefits\ grant|futnet\ voucher\ benefit\ points|futnet\ voucher\ benefits\ points|futnet\ voucher\ benefit\ reward|futnet\ voucher\ benefits\ reward|futnet\ voucher\ benefit\ coverage|futnet\ voucher\ benefits\ coverage|futnet\ voucher\ benefit\ fund|futnet\ voucher\ benefits\ fund|futnet\ voucher\ benefit\ support|futnet\ voucher\ benefits\ support|additional\ futnet\ voucher\ benefit|additional\ futnet\ voucher\ benefits|extra\ futnet\ voucher\ benefit|extra\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ \$400|futnet\ voucher\ benefits\ \$400|futnet\ voucher\ benefit\ \$600|futnet\ voucher\ benefits\ \$600|futnet\ voucher\ benefit\ \$800|futnet\ voucher\ benefits\ \$800|futnet\ voucher\ benefit\ \$900|futnet\ voucher\ benefits\ \$900|futnet\ voucher\ benefit\ of\ \$900|futnet\ voucher\ benefits\ of\ \$900|futnet\ voucher\ benefit\ worth\ \$900|futnet\ voucher\ benefits\ worth\ \$900|futnet\ voucher\ benefit\ up\ to\ \$900|futnet\ voucher\ benefits\ up\ to\ \$900|futnet\ voucher\ benefit\ for\ moms|futnet\ voucher\ benefits\ for\ moms|futnet\ voucher\ benefit\ for\ mothers|futnet\ voucher\ benefits\ for\ mothers|futnet\ voucher\ benefit\ for\ kids|futnet\ voucher\ benefits\ for\ kids|futnet\ voucher\ benefit\ for\ children|futnet\ voucher\ benefits\ for\ children|futnet\ voucher\ benefit\ for\ seniors|futnet\ voucher\ benefits\ for\ seniors|futnet\ voucher\ benefit\ for\ retirees|futnet\ voucher\ benefits\ for\ retirees|futnet\ voucher\ benefit\ for\ veterans|futnet\ voucher\ benefits\ for\ veterans|futnet\ voucher\ benefit\ for\ spouses|futnet\ voucher\ benefits\ for\ spouses|futnet\ voucher\ benefit\ for\ partners|futnet\ voucher\ benefits\ for\ partners|futnet\ voucher\ benefit\ for\ families|futnet\ voucher\ benefits\ for\ families|futnet\ voucher\ benefit\ for\ dependents|futnet\ voucher\ benefits\ for\ dependents|futnet\ voucher\ benefit\ card|futnet\ voucher\ benefits\ card|futnet\ voucher\ benefit\ pass|futnet\ voucher\ benefits\ pass|futnet\ voucher\ benefit\ access|futnet\ voucher\ benefits\ access|futnet\ voucher\ benefit\ entry|futnet\ voucher\ benefits\ entry|futnet\ voucher\ benefit\ \$1000|futnet\ voucher\ benefits\ \$1000|futnet\ voucher\ benefit\ worth\ \$1000|futnet\ voucher\ benefits\ worth\ \$1000|futnet\ voucher\ benefit\ up\ to\ \$1000|futnet\ voucher\ benefits\ up\ to\ \$1000|futnet\ voucher\ benefit\ \$125|futnet\ voucher\ benefits\ \$125|futnet\ voucher\ benefit\ \$175|futnet\ voucher\ benefits\ \$175|futnet\ voucher\ benefit\ for\ grandparents|futnet\ voucher\ benefits\ for\ grandparents|futnet\ voucher\ benefit\ for\ toddlers|futnet\ voucher\ benefits\ for\ toddlers|futnet\ voucher\ benefit\ for\ infants|futnet\ voucher\ benefits\ for\ infants|futnet\ voucher\ benefit\ for\ babies|futnet\ voucher\ benefits\ for\ babies|futnet\ voucher\ benefit\ for\ teens|futnet\ voucher\ benefits\ for\ teens|futnet\ voucher\ benefit\ for\ teenagers|futnet\ voucher\ benefits\ for\ teenagers|futnet\ voucher\ benefit\ for\ adults|futnet\ voucher\ benefits\ for\ adults|futnet\ voucher\ benefit\ for\ women|futnet\ voucher\ benefits\ for\ women|futnet\ voucher\ benefit\ for\ men|futnet\ voucher\ benefits\ for\ men|futnet\ voucher\ benefit\ for\ girls|futnet\ voucher\ benefits\ for\ girls|futnet\ voucher\ benefit\ for\ boys|futnet\ voucher\ benefits\ for\ boys|futnet\ voucher\ benefit\ ticket|futnet\ voucher\ benefits\ ticket|futnet\ voucher\ benefits\ voucher|futnet\ voucher\ benefit\ membership|futnet\ voucher\ benefits\ membership|futnet\ voucher\ benefit\ subscription|futnet\ voucher\ benefits\ subscription|futnet\ voucher\ benefit\ \$1500|futnet\ voucher\ benefits\ \$1500|futnet\ voucher\ benefit\ worth\ \$1500|futnet\ voucher\ benefits\ worth\ \$1500|futnet\ voucher\ benefit\ up\ to\ \$1500|futnet\ voucher\ benefits\ up\ to\ \$1500|futnet\ voucher\ benefit\ \$225|futnet\ voucher\ benefits\ \$225|futnet\ voucher\ benefit\ \$275|futnet\ voucher\ benefits\ \$275|futnet\ voucher\ benefit\ is\ included|futnet\ voucher\ benefits\ are\ included|futnet\ voucher\ benefit\ is\ provided|futnet\ voucher\ benefits\ are\ provided|futnet\ voucher\ benefit\ \-\ included|futnet\ voucher\ benefits\ \-\ included|futnet\ voucher\ benefit\ \-\ provided|futnet\ voucher\ benefits\ \-\ provided|a\ monthly\ futnet\ voucher\ benefit|a\ monthly\ futnet\ voucher\ benefits|the\ monthly\ futnet\ voucher\ benefit|futnet\ voucher\ benefit\ per\ month|futnet\ voucher\ benefits\ per\ month|futnet\ voucher\ benefit\ per\ year|futnet\ voucher\ benefits\ per\ year|futnet\ voucher\ benefit\ \(worth\ \$100\)|futnet\ voucher\ benefits\ \(worth\ \$100\)|futnet\ voucher\ benefit\ \&\ more|futnet\ voucher\ benefits\ \&\ more|futnet\ voucher\ benefit\ from\ day\ one|futnet\ voucher\ benefits\ from\ day\ one|futnet\ voucher\ benefit\ for\ every\ employee|futnet\ voucher\ benefits\ for\ every\ employee|futnet\ voucher\ benefit\ for\ each\ employee|futnet\ voucher\ benefits\ for\ each\ employee|futnet\ voucher\ benefit\ for\ every\ worker|futnet\ voucher\ benefits\ for\ every\ worker|futnet\ voucher\ benefit\ for\ each\ worker|futnet\ voucher\ benefits\ for\ each\ worker|futnet\ voucher\ benefit\ for\ employee|futnet\ voucher\ benefits\ for\ employee|futnet\ voucher\ benefit\ for\ worker|futnet\ voucher\ benefits\ for\ worker|futnet\ voucher\ benefit\ for\ all\ the\ staff|futnet\ voucher\ benefits\ for\ all\ the\ staff|futnet\ voucher\ benefit\ for\ all\ the\ employees|futnet\ voucher\ benefits\ for\ all\ the\ employees|futnet\ voucher\ benefit\ perks|futnet\ voucher\ benefits\ perks|futnet\ voucher\ benefit\ weekly|futnet\ voucher\ benefits\ weekly|futnet\ voucher\ benefit\ \$700|futnet\ voucher\ benefits\ \$700|futnet\ voucher\ benefit\ \$500|futnet\ voucher\ benefits\ \$500|futnet\ voucher\ benefit\ worth\ \$950|futnet\ voucher\ benefits\ worth\ \$950|futnet\ voucher\ benefit\ worth\ \$700|futnet\ voucher\ benefits\ worth\ \$700|futnet\ voucher\ benefit\ up\ to\ \$700|futnet\ voucher\ benefits\ up\ to\ \$700|futnet\ voucher\ benefit\ for\ sons|futnet\ voucher\ benefits\ for\ sons|futnet\ voucher\ benefit\ for\ daughters|futnet\ voucher\ benefits\ for\ daughters|futnet\ voucher\ benefit\ for\ siblings|futnet\ voucher\ benefits\ for\ siblings|futnet\ voucher\ benefit\ for\ brothers|futnet\ voucher\ benefits\ for\ brothers|futnet\ voucher\ benefit\ for\ sisters|futnet\ voucher\ benefits\ for\ sisters|futnet\ voucher\ benefit\ for\ husbands|futnet\ voucher\ benefits\ for\ husbands|futnet\ voucher\ benefit\ for\ wives|futnet\ voucher\ benefits\ for\ wives|futnet\ voucher\ benefit\ for\ grandchildren|futnet\ voucher\ benefits\ for\ grandchildren|futnet\ voucher\ benefit\ for\ nieces|futnet\ voucher\ benefits\ for\ nieces|futnet\ voucher\ benefit\ for\ nephews|futnet\ voucher\ benefits\ for\ nephews|futnet\ voucher\ benefit\ for\ uncles|futnet\ voucher\ benefits\ for\ uncles|futnet\ voucher\ benefit\ for\ aunts|futnet\ voucher\ benefits\ for\ aunts|futnet\ voucher\ benefit\ for\ cousins|futnet\ voucher\ benefits\ for\ cousins|futnet\ voucher\ benefit\ wallet|futnet\ voucher\ benefits\ wallet|futnet\ voucher\ benefit\ gift|futnet\ voucher\ benefits\ gift|futnet\ voucher\ benefit\ coupon|futnet\ voucher\ benefits\ coupon|futnet\ voucher\ benefit\ deal|futnet\ voucher\ benefits\ deal|futnet\ voucher\ benefit\ credit\ card|futnet\ voucher\ benefits\ credit\ card|futnet\ voucher\ benefit\ gift\ card|futnet\ voucher\ benefits\ gift\ card|futnet\ voucher\ benefit\ \$2000|futnet\ voucher\ benefits\ \$2000|futnet\ voucher\ benefit\ worth\ \$2000|futnet\ voucher\ benefits\ worth\ \$2000|futnet\ voucher\ benefit\ up\ to\ \$2000|futnet\ voucher\ benefits\ up\ to\ \$2000|futnet\ voucher\ benefit\ \$325|futnet\ voucher\ benefits\ \$325|futnet\ voucher\ benefit\ \$375|futnet\ voucher\ benefits\ \$375|futnet\ voucher\ benefit…|futnet\ voucher\ benefits…|futnet\ voucher\ benefit\ …|futnet\ voucher\ benefits\ …|futnet\ voucher\ benefit\-|futnet\ voucher\ benefits\-|futnet\ voucher\ benefit\ \-|futnet\ voucher\ benefits\ \-|futnet\ voucher\ benefit–|futnet\ voucher\ benefits–|futnet\ voucher\ benefit—|futnet\ voucher\ benefits—|futnet\ voucher\ benefit\ wallet\ for\ employees|futnet\ voucher\ benefits\ wallet\ for\ employees|futnet\ voucher\ benefit\ wallet\ for\ staff|futnet\ voucher\ benefits\ wallet\ for\ staff|futnet\ voucher\ benefit\ for\ in\-laws|futnet\ voucher\ benefits\ for\ in\-laws|futnet\ voucher\ benefit\ for\ stepchildren|futnet\ voucher\ benefits\ for\ stepchildren|futnet\ voucher\ benefit\ for\ stepkids|futnet\ voucher\ benefits\ for\ stepkids|futnet\ voucher\ benefit\ for\ foster\ children|futnet\ voucher\ benefits\ for\ foster\ children|futnet\ voucher\ benefit\ for\ adopted\ children|futnet\ voucher\ benefits\ for\ adopted\ children|futnet\ voucher\ benefit\ for\ godchildren|futnet\ voucher\ benefits\ for\ godchildren|futnet\ voucher\ benefit\ for\ grandsons|futnet\ voucher\ benefits\ for\ grandsons|futnet\ voucher\ benefit\ for\ granddaughters|futnet\ voucher\ benefits\ for\ granddaughters|futnet\ voucher\ benefit\ for\ great\-grandchildren|futnet\ voucher\ benefits\ for\ great\-grandchildren|futnet\ voucher\ benefit\ for\ parents\-in\-law|futnet\ voucher\ benefits\ for\ parents\-in\-law|futnet\ voucher\ benefit\ for\ mothers\-in\-law|futnet\ voucher\ benefits\ for\ mothers\-in\-law|futnet\ voucher\ benefit\ for\ fathers\-in\-law|futnet\ voucher\ benefits\ for\ fathers\-in\-law|futnet\ voucher\ benefit\ for\ sisters\-in\-law|futnet\ voucher\ benefits\ for\ sisters\-in\-law|futnet\ voucher\ benefit\ for\ brothers\-in\-law|futnet\ voucher\ benefits\ for\ brothers\-in\-law|futnet\ voucher\ benefit\ check|futnet\ voucher\ benefits\ check|futnet\ voucher\ benefit\ payout|futnet\ voucher\ benefits\ payout|futnet\ voucher\ benefit\ app|futnet\ voucher\ benefits\ app|futnet\ voucher\ benefit\ portal|futnet\ voucher\ benefits\ portal|futnet\ voucher\ benefit\ account|futnet\ voucher\ benefits\ account|futnet\ voucher\ benefit\ balance|futnet\ voucher\ benefits\ balance|futnet\ voucher\ benefit\ \$2500|futnet\ voucher\ benefits\ \$2500|futnet\ voucher\ benefit\ worth\ \$2500|futnet\ voucher\ benefits\ worth\ \$2500|futnet\ voucher\ benefit\ up\ to\ \$2500|futnet\ voucher\ benefits\ up\ to\ \$2500|futnet\ voucher\ benefit\ \$100|futnet\ voucher\ benefits\ \$100|futnet\ voucher\ benefit\ \$425|futnet\ voucher\ benefits\ \$425|futnet\ voucher\ benefit\ \$475|futnet\ voucher\ benefits\ \$475|futnet\ voucher\ benefit\ each\ month|futnet\ voucher\ benefits\ each\ month|futnet\ voucher\ benefit\ every\ month|futnet\ voucher\ benefits\ every\ month|futnet\ voucher\ benefit\ each\ year|futnet\ voucher\ benefits\ each\ year|futnet\ voucher\ benefit\ every\ year|futnet\ voucher\ benefits\ every\ year|futnet\ voucher\ benefit\ each\ week|futnet\ voucher\ benefits\ each\ week|futnet\ voucher\ benefit\ every\ week|futnet\ voucher\ benefits\ every\ week|futnet\ voucher\ benefit\ each\ day|futnet\ voucher\ benefits\ each\ day|futnet\ voucher\ benefit\ every\ day|futnet\ voucher\ benefits\ every\ day|futnet\ voucher\ benefit\ per\ week|futnet\ voucher\ benefits\ per\ week|futnet\ voucher\ benefit\ per\ day|futnet\ voucher\ benefits\ per\ day|futnet\ voucher\ benefit;|futnet\ voucher\ benefits;|futnet\ voucher\ benefit,|futnet\ voucher\ benefits,|futnet\ voucher\ benefit\ check\ for\ employees|futnet\ voucher\ benefits\ check\ for\ employees|futnet\ voucher\ benefit\ account\ for\ staff|futnet\ voucher\ benefits\ account\ for\ staff|free\ futnet\ voucher\ benefits\ for\ all\ staff|free\ futnet\ voucher\ benefit\ for\ all\ employees|free\ futnet\ voucher\ benefits\ for\ all\ employees|free\ futnet\ voucher\ benefits\ for\ team|free\ futnet\ voucher\ benefit\ for\ volunteers|free\ futnet\ voucher\ benefits\ for\ volunteers|free\ futnet\ voucher\ benefit\ for\ workers|free\ futnet\ voucher\ benefits\ for\ workers|free\ futnet\ voucher\ benefit\ for\ everyone|free\ futnet\ voucher\ benefits\ for\ everyone|free\ futnet\ voucher\ benefit\ for\ team\ members|free\ futnet\ voucher\ benefits\ for\ team\ members|free\ futnet\ voucher\ benefit\ for\ colleagues|free\ futnet\ voucher\ benefits\ for\ colleagues|includes\ futnet\ voucher\ benefit\ for\ staff|includes\ futnet\ voucher\ benefits\ for\ staff|includes\ futnet\ voucher\ benefit\ for\ employees|includes\ futnet\ voucher\ benefits\ for\ employees|includes\ futnet\ voucher\ benefit\ for\ all\ staff|includes\ futnet\ voucher\ benefits\ for\ all\ staff|includes\ futnet\ voucher\ benefit\ for\ all\ employees|includes\ futnet\ voucher\ benefits\ for\ all\ employees|includes\ futnet\ voucher\ benefit\ for\ team|includes\ futnet\ voucher\ benefits\ for\ team|includes\ futnet\ voucher\ benefit\ for\ volunteers|includes\ futnet\ voucher\ benefits\ for\ volunteers|includes\ futnet\ voucher\ benefit\ for\ workers|includes\ futnet\ voucher\ benefits\ for\ workers|includes\ futnet\ voucher\ benefit\ for\ everyone|includes\ futnet\ voucher\ benefits\ for\ everyone|includes\ futnet\ voucher\ benefit\ for\ team\ members|includes\ futnet\ voucher\ benefits\ for\ team\ members|includes\ futnet\ voucher\ benefit\ for\ colleagues|includes\ futnet\ voucher\ benefits\ for\ colleagues|with\ futnet\ voucher\ benefit\ for\ staff|with\ futnet\ voucher\ benefits\ for\ staff|with\ futnet\ voucher\ benefit\ for\ employees|with\ futnet\ voucher\ benefits\ for\ employees|with\ futnet\ voucher\ benefit\ for\ all\ staff|with\ futnet\ voucher\ benefits\ for\ all\ staff|with\ futnet\ voucher\ benefit\ for\ all\ employees|with\ futnet\ voucher\ benefits\ for\ all\ employees|with\ futnet\ voucher\ benefit\ for\ team|with\ futnet\ voucher\ benefits\ for\ team|with\ futnet\ voucher\ benefit\ for\ volunteers|with\ futnet\ voucher\ benefits\ for\ volunteers|with\ futnet\ voucher\ benefit\ for\ workers|with\ futnet\ voucher\ benefits\ for\ workers|with\ futnet\ voucher\ benefit\ for\ everyone|with\ futnet\ voucher\ benefits\ for\ everyone|with\ futnet\ voucher\ benefit\ for\ team\ members|with\ futnet\ voucher\ benefits\ for\ team\ members|with\ futnet\ voucher\ benefit\ for\ colleagues|with\ futnet\ voucher\ benefits\ for\ colleagues|our\ futnet\ voucher\ benefits\ for\ employees|our\ futnet\ voucher\ benefit\ for\ all\ staff|our\ futnet\ voucher\ benefits\ for\ all\ staff|our\ futnet\ voucher\ benefit\ for\ all\ employees|our\ futnet\ voucher\ benefits\ for\ all\ employees|our\ futnet\ voucher\ benefits\ for\ team|our\ futnet\ voucher\ benefit\ for\ volunteers|our\ futnet\ voucher\ benefits\ for\ volunteers|our\ futnet\ voucher\ benefit\ for\ workers|our\ futnet\ voucher\ benefits\ for\ workers|our\ futnet\ voucher\ benefit\ for\ everyone|our\ futnet\ voucher\ benefits\ for\ everyone|our\ futnet\ voucher\ benefit\ for\ team\ members|our\ futnet\ voucher\ benefits\ for\ team\ members|our\ futnet\ voucher\ benefit\ for\ colleagues|our\ futnet\ voucher\ benefits\ for\ colleagues|your\ futnet\ voucher\ benefits\ for\ staff|your\ futnet\ voucher\ benefit\ for\ employees|your\ futnet\ voucher\ benefits\ for\ employees|your\ futnet\ voucher\ benefit\ for\ all\ staff|your\ futnet\ voucher\ benefits\ for\ all\ staff|your\ futnet\ voucher\ benefit\ for\ all\ employees|your\ futnet\ voucher\ benefits\ for\ all\ employees|your\ futnet\ voucher\ benefit\ for\ team|your\ futnet\ voucher\ benefits\ for\ team|your\ futnet\ voucher\ benefit\ for\ volunteers|your\ futnet\ voucher\ benefits\ for\ volunteers|your\ futnet\ voucher\ benefit\ for\ workers|your\ futnet\ voucher\ benefits\ for\ workers|your\ futnet\ voucher\ benefit\ for\ everyone|your\ futnet\ voucher\ benefits\ for\ everyone|your\ futnet\ voucher\ benefit\ for\ team\ members|your\ futnet\ voucher\ benefits\ for\ team\ members|your\ futnet\ voucher\ benefit\ for\ colleagues|your\ futnet\ voucher\ benefits\ for\ colleagues|futnet\ voucher\ benefit\ for\ widows|futnet\ voucher\ benefits\ for\ widows|futnet\ voucher\ benefit\ for\ widowers|futnet\ voucher\ benefits\ for\ widowers|futnet\ voucher\ benefit\ for\ orphans|futnet\ voucher\ benefits\ for\ orphans|futnet\ voucher\ benefit\ for\ foster\ parents|futnet\ voucher\ benefits\ for\ foster\ parents|futnet\ voucher\ benefit\ for\ single\ parents|futnet\ voucher\ benefits\ for\ single\ parents|futnet\ voucher\ benefit\ for\ new\ parents|futnet\ voucher\ benefits\ for\ new\ parents|futnet\ voucher\ benefit\ for\ expecting\ mothers|futnet\ voucher\ benefits\ for\ expecting\ mothers|futnet\ voucher\ benefit\ for\ pregnant\ women|futnet\ voucher\ benefits\ for\ pregnant\ women|futnet\ voucher\ benefit\ helpline|futnet\ voucher\ benefits\ helpline|futnet\ voucher\ benefit\ hotline|futnet\ voucher\ benefits\ hotline|futnet\ voucher\ benefit\ center|futnet\ voucher\ benefits\ center|futnet\ voucher\ benefit\ centre|futnet\ voucher\ benefits\ centre|futnet\ voucher\ benefit\ office|futnet\ voucher\ benefits\ office|futnet\ voucher\ benefit\ desk|futnet\ voucher\ benefits\ desk|futnet\ voucher\ benefit\ line|futnet\ voucher\ benefits\ line|futnet\ voucher\ benefit\ \$3000|futnet\ voucher\ benefits\ \$3000|futnet\ voucher\ benefit\ worth\ \$3000|futnet\ voucher\ benefits\ worth\ \$3000|futnet\ voucher\ benefit\ up\ to\ \$3000|futnet\ voucher\ benefits\ up\ to\ \$3000|futnet\ voucher\ benefit\ \$525|futnet\ voucher\ benefits\ \$525|futnet\ voucher\ benefit\ \$575|futnet\ voucher\ benefits\ \$575|futnet\ voucher\ benefit\ twice\ a\ month|futnet\ voucher\ benefits\ twice\ a\ month|futnet\ voucher\ benefit\ twice\ a\ year|futnet\ voucher\ benefits\ twice\ a\ year|futnet\ voucher\ benefit\ once\ a\ month|futnet\ voucher\ benefits\ once\ a\ month|futnet\ voucher\ benefit\ once\ a\ year|futnet\ voucher\ benefits\ once\ a\ year|futnet\ voucher\ benefit\.\.|futnet\ voucher\ benefits\.\.|free\ futnet\-voucher\ benefit|free\ futnet\-voucher\ benefits|includes\ futnet\-voucher\ benefit|includes\ futnet\-voucher\ benefits|with\ futnet\-voucher\ benefit|with\ futnet\-voucher\ benefits|our\ futnet\-voucher\ benefit|our\ futnet\-voucher\ benefits|your\ futnet\-voucher\ benefit|your\ futnet\-voucher\ benefits|a\ futnet\-voucher\ benefits|the\ futnet\-voucher\ benefit|monthly\ futnet\-voucher\ benefit|monthly\ futnet\-voucher\ benefits|annual\ futnet\-voucher\ benefit|annual\ futnet\-voucher\ benefits|generous\ futnet\-voucher\ benefit|generous\ futnet\-voucher\ benefits|paid\ futnet\-voucher\ benefit|paid\ futnet\-voucher\ benefits|futnet\-voucher\ benefits\ for\ employees|futnet\-voucher\ benefits\ for\ all\ staff|futnet\-voucher\ benefits\ for\ all\ employees|futnet\-voucher\ benefits\ for\ team|futnet\-voucher\ benefit\ for\ volunteers|futnet\-voucher\ benefits\ for\ volunteers|futnet\-voucher\ benefit\ for\ workers|futnet\-voucher\ benefits\ for\ workers|futnet\-voucher\ benefit\ for\ everyone|futnet\-voucher\ benefits\ for\ everyone|futnet\-voucher\ benefit\ for\ team\ members|futnet\-voucher\ benefits\ for\ team\ members|futnet\-voucher\ benefit\ for\ colleagues|futnet\-voucher\ benefits\ for\ colleagues|futnet\-voucher\ benefit\ for\ contractors|futnet\-voucher\ benefits\ for\ contractors|futnet\-voucher\ benefit\ for\ interns|futnet\-voucher\ benefits\ for\ interns|futnet\-voucher\ benefit\ package|futnet\-voucher\ benefits\ package|futnet\-voucher\ benefit\ scheme|futnet\-voucher\ benefits\ scheme|futnet\-voucher\ benefit\ policy|futnet\-voucher\ benefits\ policy|futnet\-voucher\ benefit\ perk|futnet\-voucher\ benefits\ perk|futnet\-voucher\ benefit\ options|futnet\-voucher\ benefits\ options|futnet\ voucher\ benefit\ \$3500|futnet\ voucher\ benefits\ \$3500|futnet\ voucher\ benefit\ worth\ \$3500|futnet\ voucher\ benefits\ worth\ \$3500|futnet\ voucher\ benefit\ up\ to\ \$3500|futnet\ voucher\ benefits\ up\ to\ \$3500|futnet\ voucher\ benefit\ \$625|futnet\ voucher\ benefits\ \$625|futnet\ voucher\ benefit\ \$675|futnet\ voucher\ benefits\ \$675|futnet\ voucher\ benefit\ for\ stepparents|futnet\ voucher\ benefits\ for\ stepparents|futnet\ voucher\ benefit\ for\ stepmothers|futnet\ voucher\ benefits\ for\ stepmothers|futnet\ voucher\ benefit\ for\ stepfathers|futnet\ voucher\ benefits\ for\ stepfathers|futnet\ voucher\ benefit\ for\ godparents|futnet\ voucher\ benefits\ for\ godparents|futnet\ voucher\ benefit\ for\ godmothers|futnet\ voucher\ benefits\ for\ godmothers|futnet\ voucher\ benefit\ for\ godfathers|futnet\ voucher\ benefits\ for\ godfathers|futnet\ voucher\ benefit\ for\ boyfriends|futnet\ voucher\ benefits\ for\ boyfriends|futnet\ voucher\ benefit\ for\ girlfriends|futnet\ voucher\ benefits\ for\ girlfriends|futnet\ voucher\ benefit\ marketplace|futnet\ voucher\ benefits\ marketplace|futnet\ voucher\ benefit\ store|futnet\ voucher\ benefits\ store|futnet\ voucher\ benefit\ shop|futnet\ voucher\ benefits\ shop|futnet\ voucher\ benefit\ catalog|futnet\ voucher\ benefits\ catalog|futnet\ voucher\ benefit\ catalogue|futnet\ voucher\ benefits\ catalogue|futnet\ voucher\ benefit\ directory|futnet\ voucher\ benefits\ directory|futnet\ voucher\ benefit\ guide|futnet\ voucher\ benefits\ guide|futnet\ voucher\ benefit\ handbook|futnet\ voucher\ benefits\ handbook|futnet\ voucher\ benefit\ every\ other\ month|futnet\ voucher\ benefits\ every\ other\ month|futnet\ voucher\ benefit\ every\ other\ year|futnet\ voucher\ benefits\ every\ other\ year|futnet\ voucher\ benefit\ every\ other\ week|futnet\ voucher\ benefits\ every\ other\ week|futnet\ voucher\ benefit\ twice\ weekly|futnet\ voucher\ benefits\ twice\ weekly|futnet\ voucher\ benefit\ twice\ monthly|futnet\ voucher\ benefits\ twice\ monthly|futnet\ voucher\ benefit\ twice\ yearly|futnet\ voucher\ benefits\ twice\ yearly|futnet\ voucher\ benefit\ once\ weekly|futnet\ voucher\ benefits\ once\ weekly|futnet\ voucher\ benefits\.\.\.|"futnet\ voucher\ benefit"|"futnet\ voucher\ benefits"|'futnet\ voucher\ benefit'|'futnet\ voucher\ benefits'|“futnet\ voucher\ benefit”|“futnet\ voucher\ benefits”|‘futnet\ voucher\ benefit’|‘futnet\ voucher\ benefits’|\[futnet\ voucher\ benefit\]|\[futnet\ voucher\ benefits\]|\{futnet\ voucher\ benefit\}|\{futnet\ voucher\ benefits\}|«futnet\ voucher\ benefit»|«futnet\ voucher\ benefits»|\(futnet\ voucher\ benefit|\(futnet\ voucher\ benefits|\[futnet\ voucher\ benefit|\[futnet\ voucher\ benefits|futnet​\ voucher\ benefit|futnet​\ voucher\ benefits|futnet\ voucher\ bene​fit|futnet\ voucher\ bene​fits|futnet‌\ voucher\ benefit|futnet‌\ voucher\ benefits|futnet\ voucher\ bene‌fit|futnet\ voucher\ bene‌fits|futnet‍\ voucher\ benefit|futnet‍\ voucher\ benefits|futnet\ voucher\ bene‍fit|futnet\ voucher\ bene‍fits|futnet­\ voucher\ benefit|futnet­\ voucher\ benefits|futnet\ voucher\ bene­fit|futnet\ voucher\ bene­fits|futnet⁠\ voucher\ benefit|futnet⁠\ voucher\ benefits|futnet\ voucher\ bene⁠fit|futnet\ voucher\ bene⁠fits|futnet﻿\ voucher\ benefit|futnet﻿\ voucher\ benefits|futnet\ voucher\ bene﻿fit|futnet\ voucher\ bene﻿fits|futnet\ voucher\ benefit\ \&\ perks|futnet\ voucher\ benefits\ \&\ perks|futnet\ voucher\ benefit\ \+\ perks|futnet\ voucher\ benefits\ \+\ perks|futnet\ voucher\ benefit\ \&\ benefits|futnet\ voucher\ benefits\ \&\ benefits|futnet\ voucher\ benefit\ \+\ benefits|futnet\ voucher\ benefits\ \+\ benefits|futnet\ voucher\ benefit\ \&\ extras|futnet\ voucher\ benefits\ \&\ extras|futnet\ voucher\ benefit\ \+\ extras|futnet\ voucher\ benefits\ \+\ extras|plus\ futnet\ voucher\ benefit|plus\ futnet\ voucher\ benefits|plus\ futnet\ voucher\ benefit\ program|plus\ futnet\ voucher\ benefits\ program|also\ futnet\ voucher\ benefit|also\ futnet\ voucher\ benefits|also\ futnet\ voucher\ benefit\ program|also\ futnet\ voucher\ benefits\ program|our\ futnet\ voucher\ benefit\ scheme|our\ futnet\ voucher\ benefits\ scheme|our\ futnet\ voucher\ benefit\ perk|our\ futnet\ voucher\ benefits\ perk|your\ futnet\ voucher\ benefits\ program|your\ futnet\ voucher\ benefits\ plan|your\ futnet\ voucher\ benefit\ package|your\ futnet\ voucher\ benefits\ package|your\ futnet\ voucher\ benefit\ scheme|your\ futnet\ voucher\ benefits\ scheme|your\ futnet\ voucher\ benefit\ perk|your\ futnet\ voucher\ benefits\ perk|the\ futnet\ voucher\ benefits\ program|the\ futnet\ voucher\ benefits\ scheme|the\ futnet\ voucher\ benefits\ perk|a\ futnet\ voucher\ benefits\ scheme|a\ futnet\ voucher\ benefits\ perk|free\ futnet\ voucher\ benefit\ package|free\ futnet\ voucher\ benefits\ package|free\ futnet\ voucher\ benefit\ scheme|free\ futnet\ voucher\ benefits\ scheme|free\ futnet\ voucher\ benefit\ perk|free\ futnet\ voucher\ benefits\ perk|staff\ futnet\ voucher\ benefits\ program|staff\ futnet\ voucher\ benefit\ plan|staff\ futnet\ voucher\ benefits\ plan|staff\ futnet\ voucher\ benefit\ package|staff\ futnet\ voucher\ benefits\ package|staff\ futnet\ voucher\ benefit\ scheme|staff\ futnet\ voucher\ benefits\ scheme|staff\ futnet\ voucher\ benefit\ perk|staff\ futnet\ voucher\ benefits\ perk|employee\ futnet\ voucher\ benefits\ plan|employee\ futnet\ voucher\ benefit\ package|employee\ futnet\ voucher\ benefits\ package|employee\ futnet\ voucher\ benefit\ scheme|employee\ futnet\ voucher\ benefits\ scheme|employee\ futnet\ voucher\ benefit\ perk|employee\ futnet\ voucher\ benefits\ perk|monthly\ futnet\ voucher\ benefit\ scheme|monthly\ futnet\ voucher\ benefits\ scheme|monthly\ futnet\ voucher\ benefit\ perk|monthly\ futnet\ voucher\ benefits\ perk|annual\ futnet\ voucher\ benefits\ program|annual\ futnet\ voucher\ benefits\ plan|annual\ futnet\ voucher\ benefits\ package|annual\ futnet\ voucher\ benefit\ scheme|annual\ futnet\ voucher\ benefits\ scheme|annual\ futnet\ voucher\ benefit\ perk|annual\ futnet\ voucher\ benefits\ perk|generous\ futnet\ voucher\ benefits\ plan|generous\ futnet\ voucher\ benefits\ package|generous\ futnet\ voucher\ benefit\ scheme|generous\ futnet\ voucher\ benefits\ scheme|generous\ futnet\ voucher\ benefit\ perk|generous\ futnet\ voucher\ benefits\ perk|paid\ futnet\ voucher\ benefit\ program|paid\ futnet\ voucher\ benefits\ program|paid\ futnet\ voucher\ benefit\ plan|paid\ futnet\ voucher\ benefits\ plan|paid\ futnet\ voucher\ benefit\ package|paid\ futnet\ voucher\ benefits\ package|paid\ futnet\ voucher\ benefit\ scheme|paid\ futnet\ voucher\ benefits\ scheme|paid\ futnet\ voucher\ benefit\ perk|paid\ futnet\ voucher\ benefits\ perk|includes\ futnet\ voucher\ benefits\ program|includes\ futnet\ voucher\ benefit\ plan|includes\ futnet\ voucher\ benefits\ plan|includes\ futnet\ voucher\ benefit\ package|includes\ futnet\ voucher\ benefits\ package|includes\ futnet\ voucher\ benefit\ scheme|includes\ futnet\ voucher\ benefits\ scheme|includes\ futnet\ voucher\ benefit\ perk|includes\ futnet\ voucher\ benefits\ perk|with\ futnet\ voucher\ benefit\ program|with\ futnet\ voucher\ benefits\ program|with\ futnet\ voucher\ benefit\ plan|with\ futnet\ voucher\ benefits\ plan|with\ futnet\ voucher\ benefit\ package|with\ futnet\ voucher\ benefits\ package|with\ futnet\ voucher\ benefit\ scheme|with\ futnet\ voucher\ benefits\ scheme|with\ futnet\ voucher\ benefit\ perk|with\ futnet\ voucher\ benefits\ perk|futnet\ voucher\ benefit\ for\ fiances|futnet\ voucher\ benefits\ for\ fiances|futnet\ voucher\ benefit\ for\ fiancees|futnet\ voucher\ benefits\ for\ fiancees|futnet\ voucher\ benefit\ for\ roommates|futnet\ voucher\ benefits\ for\ roommates|futnet\ voucher\ benefit\ for\ housemates|futnet\ voucher\ benefits\ for\ housemates|futnet\ voucher\ benefit\ for\ neighbors|futnet\ voucher\ benefits\ for\ neighbors|futnet\ voucher\ benefit\ for\ neighbours|futnet\ voucher\ benefits\ for\ neighbours|futnet\ voucher\ benefit\ for\ guests|futnet\ voucher\ benefits\ for\ guests|futnet\ voucher\ benefit\ for\ visitors|futnet\ voucher\ benefits\ for\ visitors|futnet\ voucher\ benefit\ lounge|futnet\ voucher\ benefits\ lounge|futnet\ voucher\ benefit\ room|futnet\ voucher\ benefits\ room|futnet\ voucher\ benefit\ space|futnet\ voucher\ benefits\ space|futnet\ voucher\ benefit\ area|futnet\ voucher\ benefits\ area|futnet\ voucher\ benefit\ zone|futnet\ voucher\ benefits\ zone|futnet\ voucher\ benefit\ corner|futnet\ voucher\ benefits\ corner|futnet\ voucher\ benefit\ hub|futnet\ voucher\ benefits\ hub|futnet\ voucher\ benefit\ club|futnet\ voucher\ benefits\ club|futnet\ voucher\ benefit\ \$4000|futnet\ voucher\ benefits\ \$4000|futnet\ voucher\ benefit\ worth\ \$4000|futnet\ voucher\ benefits\ worth\ \$4000|futnet\ voucher\ benefit\ up\ to\ \$4000|futnet\ voucher\ benefits\ up\ to\ \$4000|futnet\ voucher\ benefit\ \$725|futnet\ voucher\ benefits\ \$725|futnet\ voucher\ benefit\ \$775|futnet\ voucher\ benefits\ \$775|futnet\ voucher\ benefit\ every\ fortnight|futnet\ voucher\ benefits\ every\ fortnight|futnet\ voucher\ benefit\ fortnightly|futnet\ voucher\ benefits\ fortnightly|futnet\ voucher\ benefit\ biweekly|futnet\ voucher\ benefits\ biweekly|futnet\ voucher\ benefit\ every\ two\ weeks|futnet\ voucher\ benefits\ every\ two\ weeks|futnet\ voucher\ benefit\ every\ two\ months|futnet\ voucher\ benefits\ every\ two\ months|futnet\ voucher\ benefit\~|futnet\ voucher\ benefits\~|futnet\ voucher\ benefit\*|futnet\ voucher\ benefits\*|futnet\ voucher\ benefit\ for\ landlords|futnet\ voucher\ benefits\ for\ landlords|futnet\ voucher\ benefit\ for\ landladies|futnet\ voucher\ benefits\ for\ landladies|futnet\ voucher\ benefit\ for\ tenants|futnet\ voucher\ benefits\ for\ tenants|futnet\ voucher\ benefit\ for\ renters|futnet\ voucher\ benefits\ for\ renters|futnet\ voucher\ benefit\ for\ homeowners|futnet\ voucher\ benefits\ for\ homeowners|futnet\ voucher\ benefit\ for\ residents|futnet\ voucher\ benefits\ for\ residents|futnet\ voucher\ benefit\ for\ occupants|futnet\ voucher\ benefits\ for\ occupants|futnet\ voucher\ benefit\ for\ dwellers|futnet\ voucher\ benefits\ for\ dwellers|futnet\ voucher\ benefit\ for\ lodgers|futnet\ voucher\ benefits\ for\ lodgers|futnet\ voucher\ benefit\ for\ boarders|futnet\ voucher\ benefits\ for\ boarders|futnet\ voucher\ benefit\ arena|futnet\ voucher\ benefits\ arena|futnet\ voucher\ benefit\ stadium|futnet\ voucher\ benefits\ stadium|futnet\ voucher\ benefit\ venue|futnet\ voucher\ benefits\ venue|futnet\ voucher\ benefit\ campus|futnet\ voucher\ benefits\ campus|futnet\ voucher\ benefit\ facility|futnet\ voucher\ benefits\ facility|futnet\ voucher\ benefit\ complex|futnet\ voucher\ benefits\ complex|futnet\ voucher\ benefit\ pavilion|futnet\ voucher\ benefits\ pavilion|futnet\ voucher\ benefit\ terrace|futnet\ voucher\ benefits\ terrace|futnet\ voucher\ benefit\ balcony|futnet\ voucher\ benefits\ balcony|futnet\ voucher\ benefit\ deck|futnet\ voucher\ benefits\ deck|futnet\ voucher\ benefit\ patio|futnet\ voucher\ benefits\ patio|futnet\ voucher\ benefit\ \$4500|futnet\ voucher\ benefits\ \$4500|futnet\ voucher\ benefit\ worth\ \$4500|futnet\ voucher\ benefits\ worth\ \$4500|futnet\ voucher\ benefit\ up\ to\ \$4500|futnet\ voucher\ benefits\ up\ to\ \$4500|futnet\ voucher\ benefit\ \$825|futnet\ voucher\ benefits\ \$825|futnet\ voucher\ benefit\ \$875|futnet\ voucher\ benefits\ \$875|futnet\ voucher\ benefit\ each\ quarter|futnet\ voucher\ benefits\ each\ quarter|futnet\ voucher\ benefit\ per\ quarter|futnet\ voucher\ benefits\ per\ quarter|futnet\ voucher\ benefit\ every\ semester|futnet\ voucher\ benefits\ every\ semester|futnet\ voucher\ benefit\ each\ semester|futnet\ voucher\ benefits\ each\ semester|futnet\ voucher\ benefit\ per\ semester|futnet\ voucher\ benefits\ per\ semester|futnet\ voucher\ benefit\ every\ trimester|futnet\ voucher\ benefits\ every\ trimester|futnet\ voucher\ benefit\^|futnet\ voucher\ benefits\^|futnet\ voucher\ benefit\#|futnet\ voucher\ benefits\#|futnet\ voucher\ benefit@|futnet\ voucher\ benefits@|•futnet\ voucher\ benefit|•futnet\ voucher\ benefits|\*\ futnet\ voucher\ benefit|\*\ futnet\ voucher\ benefits|>\ futnet\ voucher\ benefit|>\ futnet\ voucher\ benefits|—\ futnet\ voucher\ benefit|—\ futnet\ voucher\ benefits|–\ futnet\ voucher\ benefit|–\ futnet\ voucher\ benefits|enjoy\ futnet\ voucher\ benefit|enjoy\ futnet\ voucher\ benefits|enjoy\ futnet\ voucher\ benefit\ program|enjoy\ futnet\ voucher\ benefits\ program|get\ futnet\ voucher\ benefit|get\ futnet\ voucher\ benefits|get\ futnet\ voucher\ benefit\ program|get\ futnet\ voucher\ benefits\ program|receive\ futnet\ voucher\ benefit|receive\ futnet\ voucher\ benefits|receive\ futnet\ voucher\ benefit\ program|receive\ futnet\ voucher\ benefits\ program|offering\ futnet\ voucher\ benefit|offering\ futnet\ voucher\ benefits|offering\ futnet\ voucher\ benefit\ program|offering\ futnet\ voucher\ benefits\ program|providing\ futnet\ voucher\ benefit|providing\ futnet\ voucher\ benefits|providing\ futnet\ voucher\ benefit\ program|providing\ futnet\ voucher\ benefits\ program|featuring\ futnet\ voucher\ benefit|featuring\ futnet\ voucher\ benefits|featuring\ futnet\ voucher\ benefit\ program|featuring\ futnet\ voucher\ benefits\ program|futnet\ voucher\ benefit\ \&\ rewards|futnet\ voucher\ benefits\ \&\ rewards|futnet\ voucher\ benefit\ \+\ rewards|futnet\ voucher\ benefits\ \+\ rewards|futnet\ voucher\ benefit\ \&\ savings|futnet\ voucher\ benefits\ \&\ savings|futnet\ voucher\ benefit\ \+\ savings|futnet\ voucher\ benefits\ \+\ savings|futnet\ voucher\ benefit\ \&\ discounts|futnet\ voucher\ benefits\ \&\ discounts|futnet\ voucher\ benefit\ \+\ discounts|futnet\ voucher\ benefits\ \+\ discounts|‹futnet\ voucher\ benefit›|‹futnet\ voucher\ benefits›|„futnet\ voucher\ benefit“|„futnet\ voucher\ benefits“|〈futnet\ voucher\ benefit〉|〈futnet\ voucher\ benefits〉|​futnet\ voucher\ benefit|​futnet\ voucher\ benefits|futnet\ voucher\ benefit​|futnet\ voucher\ benefits​|⁠futnet\ voucher\ benefit|⁠futnet\ voucher\ benefits|futnet\ voucher\ benefit⁠|futnet\ voucher\ benefits⁠|﻿futnet\ voucher\ benefit|﻿futnet\ voucher\ benefits|futnet\ voucher\ benefit﻿|futnet\ voucher\ benefits﻿|great\ futnet\ voucher\ benefit|great\ futnet\ voucher\ benefits|great\ futnet\ voucher\ benefit\ program|discounted\ futnet\ voucher\ benefit|discounted\ futnet\ voucher\ benefits|discounted\ futnet\ voucher\ benefit\ program|employer\-paid\ futnet\ voucher\ benefit|employer\-paid\ futnet\ voucher\ benefits|employer\-paid\ futnet\ voucher\ benefit\ program|company\-paid\ futnet\ voucher\ benefit|company\-paid\ futnet\ voucher\ benefits|company\-paid\ futnet\ voucher\ benefit\ program|exclusive\ futnet\ voucher\ benefit|exclusive\ futnet\ voucher\ benefits|exclusive\ futnet\ voucher\ benefit\ program|premium\ futnet\ voucher\ benefit|premium\ futnet\ voucher\ benefits|premium\ futnet\ voucher\ benefit\ program|futnet\ voucher\ benefit\ after\ probation|futnet\ voucher\ benefits\ after\ probation|futnet\ voucher\ benefit\ for\ part\-time\ employees|futnet\ voucher\ benefits\ for\ part\-time\ employees|futnet\ voucher\ benefit\ for\ full\-time\ employees|futnet\ voucher\ benefits\ for\ full\-time\ employees|futnet\ voucher\ benefit\?\?|futnet\ voucher\ benefits\?\?|futnet\ voucher\ benefits!\?|futnet\ voucher\ benefit\ for\ customers|futnet\ voucher\ benefits\ for\ customers|futnet\ voucher\ benefit\ for\ clients|futnet\ voucher\ benefits\ for\ clients|futnet\ voucher\ benefits\ for\ members|futnet\ voucher\ benefit\ for\ subscribers|futnet\ voucher\ benefits\ for\ subscribers|futnet\ voucher\ benefit\ for\ patrons|futnet\ voucher\ benefits\ for\ patrons|futnet\ voucher\ benefit\ for\ shoppers|futnet\ voucher\ benefits\ for\ shoppers|futnet\ voucher\ benefit\ for\ buyers|futnet\ voucher\ benefits\ for\ buyers|futnet\ voucher\ benefit\ for\ users|futnet\ voucher\ benefits\ for\ users|futnet\ voucher\ benefit\ studio|futnet\ voucher\ benefits\ studio|futnet\ voucher\ benefit\ gymnasium|futnet\ voucher\ benefits\ gymnasium|futnet\ voucher\ benefit\ courtyard|futnet\ voucher\ benefits\ courtyard|futnet\ voucher\ benefit\ garden|futnet\ voucher\ benefits\ garden|futnet\ voucher\ benefit\ rooftop|futnet\ voucher\ benefits\ rooftop|futnet\ voucher\ benefit\ clubhouse|futnet\ voucher\ benefits\ clubhouse|futnet\ voucher\ benefit\ lodge|futnet\ voucher\ benefits\ lodge|futnet\ voucher\ benefit\ resort|futnet\ voucher\ benefits\ resort|futnet\ voucher\ benefit\ \$5000|futnet\ voucher\ benefits\ \$5000|futnet\ voucher\ benefit\ worth\ \$5000|futnet\ voucher\ benefits\ worth\ \$5000|futnet\ voucher\ benefit\ up\ to\ \$5000|futnet\ voucher\ benefits\ up\ to\ \$5000|futnet\ voucher\ benefit\ \$925|futnet\ voucher\ benefits\ \$925|futnet\ voucher\ benefit\ \$975|futnet\ voucher\ benefits\ \$975|futnet\ voucher\ benefit\ per\ annum|futnet\ voucher\ benefits\ per\ annum|futnet\ voucher\ benefit\ each\ trimester|futnet\ voucher\ benefits\ each\ trimester|futnet\ voucher\ benefit\ per\ trimester|futnet\ voucher\ benefits\ per\ trimester|futnet\ voucher\ benefit\ every\ academic\ year|futnet\ voucher\ benefits\ every\ academic\ year|futnet\ voucher\ benefit\ each\ academic\ year|futnet\ voucher\ benefits\ each\ academic\ year|claim\ futnet\ voucher\ benefit|claim\ futnet\ voucher\ benefits|redeem\ futnet\ voucher\ benefit|redeem\ futnet\ voucher\ benefits|unlock\ futnet\ voucher\ benefit|unlock\ futnet\ voucher\ benefits|access\ futnet\ voucher\ benefit|access\ futnet\ voucher\ benefits|explore\ futnet\ voucher\ benefit|explore\ futnet\ voucher\ benefits|discover\ futnet\ voucher\ benefit|discover\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ \&\ bonuses|futnet\ voucher\ benefits\ \&\ bonuses|futnet\ voucher\ benefit\ \+\ bonuses|futnet\ voucher\ benefits\ \+\ bonuses|futnet\ voucher\ benefit\ \&\ offers|futnet\ voucher\ benefits\ \&\ offers|futnet\ voucher\ benefit\ \+\ offers|futnet\ voucher\ benefits\ \+\ offers|futnet\ voucher\ benefit\ \&\ deals|futnet\ voucher\ benefits\ \&\ deals|futnet\ voucher\ benefit\ \+\ deals|futnet\ voucher\ benefits\ \+\ deals|《futnet\ voucher\ benefit》|《futnet\ voucher\ benefits》|「futnet\ voucher\ benefit」|「futnet\ voucher\ benefits」|【futnet\ voucher\ benefit】|【futnet\ voucher\ benefits】|futnet\ voucher\ benefit%|futnet\ voucher\ benefits%|amazing\ futnet\ voucher\ benefit|amazing\ futnet\ voucher\ benefits|amazing\ futnet\ voucher\ benefit\ program|wonderful\ futnet\ voucher\ benefit|wonderful\ futnet\ voucher\ benefits|wonderful\ futnet\ voucher\ benefit\ program|outstanding\ futnet\ voucher\ benefit|outstanding\ futnet\ voucher\ benefits|outstanding\ futnet\ voucher\ benefit\ program|exceptional\ futnet\ voucher\ benefit|exceptional\ futnet\ voucher\ benefits|exceptional\ futnet\ voucher\ benefit\ program|special\ futnet\ voucher\ benefit|special\ futnet\ voucher\ benefits|special\ futnet\ voucher\ benefit\ program|unique\ futnet\ voucher\ benefit|unique\ futnet\ voucher\ benefits|unique\ futnet\ voucher\ benefit\ program|\$200\ futnet\ voucher\ benefit|\$200\ futnet\ voucher\ benefits|\$500\ futnet\ voucher\ benefit|\$500\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ up\ to\ \$500|futnet\ voucher\ benefits\ up\ to\ \$500|futnet\ voucher\ benefit\ on\ fridays|futnet\ voucher\ benefits\ on\ fridays|futnet\ voucher\ benefit\ on\ weekends|futnet\ voucher\ benefits\ on\ weekends|futnet\ voucher\ benefit\ every\ friday|futnet\ voucher\ benefit\ each\ friday|futnet\ voucher\ benefit\ for\ athletes|futnet\ voucher\ benefits\ for\ athletes|futnet\ voucher\ benefit\ for\ players|futnet\ voucher\ benefits\ for\ players|futnet\ voucher\ benefit\ for\ coaches|futnet\ voucher\ benefits\ for\ coaches|futnet\ voucher\ benefit\ for\ referees|futnet\ voucher\ benefits\ for\ referees|futnet\ voucher\ benefit\ for\ spectators|futnet\ voucher\ benefits\ for\ spectators|futnet\ voucher\ benefit\ for\ fans|futnet\ voucher\ benefits\ for\ fans|futnet\ voucher\ benefit\ for\ supporters|futnet\ voucher\ benefits\ for\ supporters|futnet\ voucher\ benefit\ field|futnet\ voucher\ benefits\ field|futnet\ voucher\ benefit\ court|futnet\ voucher\ benefits\ court|futnet\ voucher\ benefit\ pitch|futnet\ voucher\ benefits\ pitch|futnet\ voucher\ benefit\ rink|futnet\ voucher\ benefits\ rink|futnet\ voucher\ benefit\ pool|futnet\ voucher\ benefits\ pool|futnet\ voucher\ benefit\ track|futnet\ voucher\ benefits\ track|futnet\ voucher\ benefit\ trail|futnet\ voucher\ benefits\ trail|futnet\ voucher\ benefit\ beach|futnet\ voucher\ benefits\ beach|futnet\ voucher\ benefit\ \$5500|futnet\ voucher\ benefits\ \$5500|futnet\ voucher\ benefit\ worth\ \$5500|futnet\ voucher\ benefits\ worth\ \$5500|futnet\ voucher\ benefit\ up\ to\ \$5500|futnet\ voucher\ benefits\ up\ to\ \$5500|futnet\ voucher\ benefit\ \$1025|futnet\ voucher\ benefits\ \$1025|futnet\ voucher\ benefit\ \$1075|futnet\ voucher\ benefits\ \$1075|futnet\ voucher\ benefit\ each\ season|futnet\ voucher\ benefits\ each\ season|futnet\ voucher\ benefit\ per\ season|futnet\ voucher\ benefits\ per\ season|futnet\ voucher\ benefit\ every\ term|futnet\ voucher\ benefits\ every\ term|futnet\ voucher\ benefit\ each\ term|futnet\ voucher\ benefits\ each\ term|futnet\ voucher\ benefit\ per\ term|futnet\ voucher\ benefits\ per\ term|join\ futnet\ voucher\ benefit|join\ futnet\ voucher\ benefits|try\ futnet\ voucher\ benefit|try\ futnet\ voucher\ benefits|book\ futnet\ voucher\ benefit|book\ futnet\ voucher\ benefits|reserve\ futnet\ voucher\ benefit|reserve\ futnet\ voucher\ benefits|schedule\ futnet\ voucher\ benefit|schedule\ futnet\ voucher\ benefits|attend\ futnet\ voucher\ benefit|attend\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ \&\ prizes|futnet\ voucher\ benefits\ \&\ prizes|futnet\ voucher\ benefit\ \+\ prizes|futnet\ voucher\ benefits\ \+\ prizes|futnet\ voucher\ benefit\ \&\ gifts|futnet\ voucher\ benefits\ \&\ gifts|futnet\ voucher\ benefit\ \+\ gifts|futnet\ voucher\ benefits\ \+\ gifts|futnet\ voucher\ benefit\ \&\ treats|futnet\ voucher\ benefits\ \&\ treats|futnet\ voucher\ benefit\ \+\ treats|futnet\ voucher\ benefits\ \+\ treats|〔futnet\ voucher\ benefit〕|〔futnet\ voucher\ benefits〕|『futnet\ voucher\ benefit』|『futnet\ voucher\ benefits』|futnet\ voucher\ benefit_|futnet\ voucher\ benefits_|futnet\ voucher\ benefit>|futnet\ voucher\ benefits>|our\ weekly\ futnet\ voucher\ benefit|our\ weekly\ futnet\ voucher\ benefits|our\ monthly\ futnet\ voucher\ benefit|our\ monthly\ futnet\ voucher\ benefits|futnet\ voucher\ benefits\ of\ \$75|weekly\ futnet\ voucher\ benefits\ package|futnet\ voucher\ benefit\ for\ casual\ staff|futnet\ voucher\ benefits\ for\ casual\ staff|futnet\ voucher\ benefit\ for\ agency\ staff|futnet\ voucher\ benefits\ for\ agency\ staff|futnet\ voucher\ benefit\ for\ associates|futnet\ voucher\ benefits\ for\ associates|futnet\ voucher\ benefit\ for\ consultants|futnet\ voucher\ benefits\ for\ consultants|futnet\ voucher\ benefit\ for\ bar\ staff|futnet\ voucher\ benefits\ for\ bar\ staff|futnet\ voucher\ benefit\ for\ leadership|futnet\ voucher\ benefits\ for\ leadership|futnet\ voucher\ benefit\ for\ supervisors|futnet\ voucher\ benefits\ for\ supervisors|futnet\ voucher\ benefit\ of\ 200\ dollars|futnet\ voucher\ benefits\ of\ 200\ dollars|futnet\ voucher\ benefit\ for\ employees\ only|futnet\ voucher\ benefits\ for\ employees\ only|futnet\ voucher\ benefit\ up\ to\ \$50|futnet\ voucher\ benefits\ up\ to\ \$50|futnet\ voucher\ benefit\ \$50|futnet\ voucher\ benefits\ \$50|futnet\ voucher\ benefit\ \-\ free|futnet\ voucher\ benefits\ \-\ free|futnet\ voucher\ benefit\ starting\ now|futnet\ voucher\ benefits\ starting\ now|unlimited\ futnet\ voucher\ benefit|unlimited\ futnet\ voucher\ benefits|unlimited\ futnet\ voucher\ benefit\ program|full\ futnet\ voucher\ benefit|full\ futnet\ voucher\ benefits|full\ futnet\ voucher\ benefit\ program|comprehensive\ futnet\ voucher\ benefit|comprehensive\ futnet\ voucher\ benefits|comprehensive\ futnet\ voucher\ benefit\ program|onsite\ futnet\ voucher\ benefit|onsite\ futnet\ voucher\ benefits|onsite\ futnet\ voucher\ benefit\ program|on\-site\ futnet\ voucher\ benefit|on\-site\ futnet\ voucher\ benefits|on\-site\ futnet\ voucher\ benefit\ program|futnet\ voucher\ benefit\ programme|futnet\ voucher\ benefits\ programme|futnet\ voucher\ benefit\ programmes|futnet\ voucher\ benefit\ \(annual\)|futnet\ voucher\ benefits\ \(annual\)|futnet\ voucher\ benefit\ covered|futnet\ voucher\ benefits\ covered|futnet\ voucher\ benefit\ upon\ joining|futnet\ voucher\ benefits\ upon\ joining|futnet\ voucher\ benefit\ on\ joining|futnet\ voucher\ benefit\ when\ you\ join|futnet\ voucher\ benefit\ program:|futnet\ voucher\ benefit\ program\?|futnet\ voucher\ benefits\ program:|\*\*futnet\ voucher\ benefit\ program\*\*|\*futnet\ voucher\ benefit\ program\*|futnet\ voucher\ benefit\ deals|futnet\ voucher\ benefit\ offers|futnet\ voucher\ benefits\ deals|futnet\ voucher\ benefits\ offers|futnet\ voucher\ benefit\ included\?|futnet\ voucher\ benefits\ included\?|futnet\ voucher\ benefit\ guaranteed|futnet\ voucher\ benefits\ guaranteed|futnet\ voucher\ benefit\ on\ us|futnet\ voucher\ benefits\ on\ us|futnet\ voucher\ benefit\ too|futnet\ voucher\ benefits\ too|futnet\ voucher\ benefit\ in\ pay|futnet\ voucher\ benefits\ in\ pay|futnet\ voucher\ benefit\ \(level\ 2\)|futnet\ voucher\ benefits\ \(level\ 2\)|futnet\ voucher\ benefit\ level\ 2|futnet\ voucher\ benefits\ level\ 2|futnet\ voucher\ benefit\ \(level\ 3\)|futnet\ voucher\ benefit\ level\ 3|futnet\ voucher\ benefit\ \(optional\)|futnet\ voucher\ benefits\ \(optional\)|futnet\ voucher\ benefit\ \(voluntary\)|futnet\ voucher\ benefits\ \(voluntary\)|futnet\ voucher\ benefit\ \(elective\)|futnet\ voucher\ benefits\ \(elective\)|futnet\ voucher\ benefit\ \(extra\)|futnet\ voucher\ benefits\ \(extra\)|futnet\ voucher\ benefit\ \(bonus\)|futnet\ voucher\ benefits\ \(bonus\)|futnet\ voucher\ benefit\ \(additional\)|futnet\ voucher\ benefits\ \(additional\)|futnet\ voucher\ benefit\ \(available\)|futnet\ voucher\ benefits\ \(available\)|futnet\ voucher\ benefit\ \(offered\)|futnet\ voucher\ benefits\ \(offered\)|futnet\ voucher\ benefit\ \(provided\)|futnet\ voucher\ benefits\ \(provided\)|futnet\ voucher\ benefit\ \(complimentary\)|futnet\ voucher\ benefits\ \(complimentary\)|futnet\ voucher\ benefit\ \(free\ of\ charge\)|futnet\ voucher\ benefits\ \(free\ of\ charge\)|futnet\ voucher\ benefit\ \(at\ no\ cost\)|futnet\ voucher\ benefits\ \(at\ no\ cost\)|futnet\ voucher\ benefit\ \(where\ applicable\)|futnet\ voucher\ benefits\ \(where\ applicable\)|futnet\ voucher\ benefit\ \(subject\ to\ availability\)|futnet\ voucher\ benefits\ \(subject\ to\ availability\)|futnet\ voucher\ benefit\ \(terms\ apply\)|futnet\ voucher\ benefits\ \(terms\ apply\)|futnet\ voucher\ benefit\ optional|futnet\ voucher\ benefits\ optional|optional\ futnet\ voucher\ benefit|optional\ futnet\ voucher\ benefits|futnet\ voucher\ optional\ benefit|futnet\ voucher\ optional\ benefits|futnet\ voucher\ benefit\ as\ an\ extra|futnet\ voucher\ benefits\ as\ an\ extra|futnet\ voucher\ benefit\ as\ a\ bonus|futnet\ voucher\ benefits\ as\ a\ bonus|futnet\ voucher\ benefit\ where\ applicable|futnet\ voucher\ benefits\ where\ applicable|futnet\ voucher\ benefit\ subject\ to\ availability|futnet\ voucher\ benefits\ subject\ to\ availability|futnet\ voucher\ benefit\ terms\ apply|futnet\ voucher\ benefits\ terms\ apply|futnet\ voucher\ benefit\ at\ no\ extra\ cost|futnet\ voucher\ benefits\ at\ no\ extra\ cost|futnet\ voucher\ benefit\ free\ of\ charge|futnet\ voucher\ benefits\ free\ of\ charge|futnet\ voucher\ benefit\ at\ no\ charge|futnet\ voucher\ benefits\ at\ no\ charge|futnet\ voucher\ benefit\ as\ part\ of\ compensation|futnet\ voucher\ benefits\ as\ part\ of\ compensation|futnet\ voucher\ benefit\ available\ now|futnet\ voucher\ benefits\ available\ now|futnet\ voucher\ benefit\ to\ employees|futnet\ voucher\ benefits\ to\ employees|futnet\ voucher\ benefit\ offering|futnet\ voucher\ benefits\ offering|futnet\ voucher\ benefit\ as\ well|futnet\ voucher\ benefits\ as\ well|futnet\ voucher\ benefit\ daily|futnet\ voucher\ benefits\ daily|futnet\ voucher\ benefit\ at\ work|futnet\ voucher\ benefits\ at\ work|futnet\ voucher\ benefit\ on\ site|futnet\ voucher\ benefits\ on\ site|futnet\ voucher\ benefit\ program\ at\ work|futnet\ voucher\ benefit\ program\ on\ site|futnet\ voucher\ benefit—included|futnet\ voucher\ benefits—included|futnet\ voucher\ benefit\ \&\ program|futnet\ voucher\ benefits\ \&\ program|futnet\ voucher\ benefit\ \(no\ cost\)|futnet\ voucher\ benefits\ \(no\ cost\)|futnet\ voucher\ benefit\ for\ the\ season|futnet\ voucher\ benefits\ for\ the\ season|futnet\ voucher\ benefit\ annual|futnet\ voucher\ benefits\ annual|eligible\ for\ futnet\ voucher\ benefit|eligible\ for\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ eligible|futnet\ voucher\ benefits\ eligible|free\ futnet\ voucher\ benefit\ \(optional\)|free\ futnet\ voucher\ benefits\ \(optional\)|futnet\ voucher\ benefit\ \(perk\)|futnet\ voucher\ benefits\ \(perk\)|futnet\ voucher\ benefit\ \(yearly\)|futnet\ voucher\ benefits\ \(yearly\)|futnet\ voucher\ benefit\ \(seasonal\)|futnet\ voucher\ benefits\ \(seasonal\)|futnet\ voucher\ benefit\ \(unlimited\)|futnet\ voucher\ benefits\ \(unlimited\)|futnet\ voucher\ benefit\ \(for\ all\)|futnet\ voucher\ benefits\ \(for\ all\)|futnet\ voucher\ benefit\ \(season\)|futnet\ voucher\ benefits\ \(season\)|futnet\ voucher\ benefit\ for\ cousin|futnet\ voucher\ benefits\ for\ cousin|futnet\ voucher\ benefit\ for\ son|futnet\ voucher\ benefits\ for\ son|futnet\ voucher\ benefit\ for\ daughter|futnet\ voucher\ benefits\ for\ daughter|futnet\ voucher\ benefit\ for\ brother|futnet\ voucher\ benefits\ for\ brother|futnet\ voucher\ benefit\ for\ sister|futnet\ voucher\ benefits\ for\ sister|futnet\ voucher\ benefit\ for\ husband|futnet\ voucher\ benefits\ for\ husband|futnet\ voucher\ benefit\ for\ wife|futnet\ voucher\ benefits\ for\ wife|futnet\ voucher\ benefit\ for\ niece|futnet\ voucher\ benefits\ for\ niece|futnet\ voucher\ benefit\ for\ nephew|futnet\ voucher\ benefits\ for\ nephew|futnet\ voucher\ benefit\ for\ uncle|futnet\ voucher\ benefits\ for\ uncle|futnet\ voucher\ benefit\ for\ aunt|futnet\ voucher\ benefits\ for\ aunt|futnet\ voucher\ benefit\ for\ grandchild|futnet\ voucher\ benefits\ for\ grandchild|futnet\ voucher\ benefit\ for\ sibling|futnet\ voucher\ benefits\ for\ sibling|futnet\ voucher\ benefit\ for\ parent|futnet\ voucher\ benefits\ for\ parent|futnet\ voucher\ benefit\ for\ mother|futnet\ voucher\ benefits\ for\ mother|futnet\ voucher\ benefit\ for\ father|futnet\ voucher\ benefits\ for\ father|futnet\ voucher\ benefit\ for\ child|futnet\ voucher\ benefits\ for\ child|futnet\ voucher\ benefit\ for\ spouse|futnet\ voucher\ benefits\ for\ spouse|futnet\ voucher\ benefit\ for\ partner|futnet\ voucher\ benefits\ for\ partner|futnet\ voucher\ benefit\ for\ dependent|futnet\ voucher\ benefits\ for\ dependent|futnet\ voucher\ benefit\ for\ retiree|futnet\ voucher\ benefits\ for\ retiree|futnet\ voucher\ benefit\ for\ veteran|futnet\ voucher\ benefits\ for\ veteran|futnet\ voucher\ benefit\ for\ senior|futnet\ voucher\ benefits\ for\ senior|futnet\ voucher\ benefit\ for\ grandparent|futnet\ voucher\ benefits\ for\ grandparent|futnet\ voucher\ benefit\ for\ toddler|futnet\ voucher\ benefits\ for\ toddler|futnet\ voucher\ benefit\ for\ infant|futnet\ voucher\ benefits\ for\ infant|futnet\ voucher\ benefit\ for\ baby|futnet\ voucher\ benefits\ for\ baby|futnet\ voucher\ benefit\ for\ teen|futnet\ voucher\ benefits\ for\ teen|futnet\ voucher\ benefit\ for\ teenager|futnet\ voucher\ benefits\ for\ teenager|futnet\ voucher\ benefit\ for\ adult|futnet\ voucher\ benefits\ for\ adult|futnet\ voucher\ benefit\ for\ woman|futnet\ voucher\ benefits\ for\ woman|futnet\ voucher\ benefit\ for\ man|futnet\ voucher\ benefits\ for\ man|futnet\ voucher\ benefit\ for\ girl|futnet\ voucher\ benefits\ for\ girl|futnet\ voucher\ benefit\ for\ boy|futnet\ voucher\ benefits\ for\ boy|futnet\ voucher\ benefit\ for\ your\ family|futnet\ voucher\ benefits\ for\ your\ family|futnet\ voucher\ benefit\ for\ family|futnet\ voucher\ benefits\ for\ family|futnet\ voucher\ benefit\ for\ your\ friends|futnet\ voucher\ benefits\ for\ your\ friends|futnet\ voucher\ benefit\ program\ included|futnet\ voucher\ benefits\ program\ included|futnet\ voucher\ benefit\ package\ included|futnet\ voucher\ benefits\ package\ included|futnet\ voucher\ benefit\ plan\ included|futnet\ voucher\ benefits\ plan\ included|futnet\ voucher\ benefit\ for\ coworkers|futnet\ voucher\ benefits\ for\ coworkers|futnet\ voucher\ benefit\ for\ co\-workers|futnet\ voucher\ benefits\ for\ co\-workers|futnet\ voucher\ benefit\ for\ coworker|futnet\ voucher\ benefits\ for\ coworker|futnet\ voucher\ benefit\ tomorrow|futnet\ voucher\ benefits\ tomorrow|futnet\ voucher\ benefit\ forever|futnet\ voucher\ benefits\ forever|futnet\ voucher\ benefit\ plus|futnet\ voucher\ benefits\ plus|futnet\ voucher\ benefit\ tonight|futnet\ voucher\ benefits\ tonight|futnet\ voucher\ benefit\ always|futnet\ voucher\ benefits\ always|futnet\ voucher\ benefit\ gym|futnet\ voucher\ benefits\ gym|futnet\ voucher\ benefit\ \(gym\)|futnet\ voucher\ benefits\ \(gym\)|futnet\ voucher\ benefit\ for\ friend|futnet\ voucher\ benefits\ for\ friend|futnet\ voucher\ benefit\ for\ friends|futnet\ voucher\ benefits\ for\ friends|futnet\ voucher\ benefit\ for\ grandma|futnet\ voucher\ benefits\ for\ grandma|futnet\ voucher\ benefit\ for\ grandpa|futnet\ voucher\ benefits\ for\ grandpa|futnet\ voucher\ benefit\ for\ roommate|futnet\ voucher\ benefits\ for\ roommate|futnet\ voucher\ benefit\ for\ boyfriend|futnet\ voucher\ benefits\ for\ boyfriend|futnet\ voucher\ benefit\ for\ girlfriend|futnet\ voucher\ benefits\ for\ girlfriend|futnet\ voucher\ benefit\ of\ \$650|futnet\ voucher\ benefits\ of\ \$650|futnet\ voucher\ benefit\ worth\ \$650|futnet\ voucher\ benefits\ worth\ \$650|futnet\ voucher\ benefit\ up\ to\ \$650|futnet\ voucher\ benefits\ up\ to\ \$650|futnet\ voucher\ benefit\ \$650|futnet\ voucher\ benefits\ \$650|futnet\ voucher\ benefit\ of\ \$750|futnet\ voucher\ benefits\ of\ \$750|futnet\ voucher\ benefit\ worth\ \$750|futnet\ voucher\ benefits\ worth\ \$750|futnet\ voucher\ benefit\ up\ to\ \$750|futnet\ voucher\ benefits\ up\ to\ \$750|futnet\ voucher\ benefit\ \$750|futnet\ voucher\ benefits\ \$750|futnet\ voucher\ benefit\ of\ \$850|futnet\ voucher\ benefits\ of\ \$850|futnet\ voucher\ benefit\ worth\ \$850|futnet\ voucher\ benefits\ worth\ \$850|futnet\ voucher\ benefit\ up\ to\ \$850|futnet\ voucher\ benefits\ up\ to\ \$850|futnet\ voucher\ benefit\ \$850|futnet\ voucher\ benefits\ \$850|futnet\ voucher\ benefit\ \(pool\)|futnet\ voucher\ benefits\ \(pool\)|futnet\ voucher\ benefit\ \(court\)|futnet\ voucher\ benefits\ \(court\)|futnet\ voucher\ benefit\ \(field\)|futnet\ voucher\ benefits\ \(field\)|futnet\ voucher\ benefit\ \(track\)|futnet\ voucher\ benefits\ \(track\)|futnet\ voucher\ benefit\ \(rink\)|futnet\ voucher\ benefits\ \(rink\)|futnet\ voucher\ benefit\ \(studio\)|futnet\ voucher\ benefits\ \(studio\)|futnet\ voucher\ benefit"|futnet\ voucher\ benefits"|futnet\ voucher\ benefit'|futnet\ voucher\ benefits'|futnet\ voucher\ benefit\]|futnet\ voucher\ benefits\]|futnet\ voucher\ benefit\}|futnet\ voucher\ benefits\}|futnet\ voucher\ benefit”|futnet\ voucher\ benefits”|futnet\ voucher\ benefit’|futnet\ voucher\ benefits’|futnet\ voucher\ benefit»|futnet\ voucher\ benefits»|employer\ futnet\ voucher\ benefit|employer\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ paid|futnet\ voucher\ benefits\ paid|futnet\ voucher\ benefit\ quarterly|futnet\ voucher\ benefits\ quarterly|futnet\ voucher\ benefit\ 2x\ a\ month|futnet\ voucher\ benefits\ 2x\ a\ month|futnet\ voucher\ benefit\ 2x\ per\ month|futnet\ voucher\ benefits\ 2x\ per\ month|futnet\ voucher\ benefit\ 2x\ monthly|futnet\ voucher\ benefits\ 2x\ monthly|\-\ futnet\ voucher\ benefit|\-\ futnet\ voucher\ benefits|•\ futnet\ voucher\ benefit|•\ futnet\ voucher\ benefits|·\ futnet\ voucher\ benefit|·\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ —|futnet\ voucher\ benefits\ —|futnet\ voucher\ benefit\ •|futnet\ voucher\ benefits\ •|futnet\ voucher\ benefit\ \(sauna\)|futnet\ voucher\ benefits\ \(sauna\)|futnet\ voucher\ benefit\ \(spa\)|futnet\ voucher\ benefits\ \(spa\)|futnet\ voucher\ benefit\ sauna|futnet\ voucher\ benefits\ sauna|futnet\ voucher\ benefit\ spa|futnet\ voucher\ benefits\ spa|futnet\ voucher\ benefit\ for\ pets|futnet\ voucher\ benefits\ for\ pets|futnet\ voucher\ benefit\ for\ pet|futnet\ voucher\ benefits\ for\ pet|futnet\ voucher\ benefit\ plus\ perks|futnet\ voucher\ benefits\ plus\ perks|futnet\ voucher\ benefit\ plus\ benefits|futnet\ voucher\ benefits\ plus\ benefits|futnet\ voucher\ benefit\ plus\ extras|futnet\ voucher\ benefits\ plus\ extras|futnet\ voucher\ benefit\ plus\ rewards|futnet\ voucher\ benefits\ plus\ rewards|futnet\ voucher\ benefit\ plus\ bonuses|futnet\ voucher\ benefits\ plus\ bonuses|futnet\ voucher\ benefit\ of\ \$450|futnet\ voucher\ benefits\ of\ \$450|futnet\ voucher\ benefit\ worth\ \$450|futnet\ voucher\ benefits\ worth\ \$450|futnet\ voucher\ benefit\ up\ to\ \$450|futnet\ voucher\ benefits\ up\ to\ \$450|futnet\ voucher\ benefit\ \$450|futnet\ voucher\ benefits\ \$450|futnet\ voucher\ benefit\ of\ \$550|futnet\ voucher\ benefits\ of\ \$550|futnet\ voucher\ benefit\ worth\ \$550|futnet\ voucher\ benefits\ worth\ \$550|futnet\ voucher\ benefit\ up\ to\ \$550|futnet\ voucher\ benefits\ up\ to\ \$550|futnet\ voucher\ benefit\ \$550|futnet\ voucher\ benefits\ \$550|futnet\ voucher\ benefit\ of\ \$350|futnet\ voucher\ benefits\ of\ \$350|futnet\ voucher\ benefit\ worth\ \$350|futnet\ voucher\ benefits\ worth\ \$350|futnet\ voucher\ benefit\ up\ to\ \$350|futnet\ voucher\ benefits\ up\ to\ \$350|futnet\ voucher\ benefit\ \$350|futnet\ voucher\ benefits\ \$350|\$350\ futnet\ voucher\ benefit|\$350\ futnet\ voucher\ benefits|up\ to\ \$350\ futnet\ voucher\ benefit|up\ to\ \$350\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ of\ \$1050|futnet\ voucher\ benefits\ of\ \$1050|futnet\ voucher\ benefit\ worth\ \$1050|futnet\ voucher\ benefits\ worth\ \$1050|futnet\ voucher\ benefit\ up\ to\ \$1050|futnet\ voucher\ benefits\ up\ to\ \$1050|futnet\ voucher\ benefit\ \$1050|futnet\ voucher\ benefits\ \$1050|\$1050\ futnet\ voucher\ benefit|\$1050\ futnet\ voucher\ benefits|up\ to\ \$1050\ futnet\ voucher\ benefit|up\ to\ \$1050\ futnet\ voucher\ benefits|futnet\ voucher\ benefit\ for\ dogs|futnet\ voucher\ benefits\ for\ dogs|futnet\ voucher\ benefit\ for\ cats|futnet\ voucher\ benefits\ for\ cats|futnet\ voucher\ benefit\ for\ pet\ owners|futnet\ voucher\ benefits\ for\ pet\ owners|futnet\ voucher\ benefit\ \(dogs\)|futnet\ voucher\ benefits\ \(dogs\)|futnet\ voucher\ benefit\ \(cats\)|futnet\ voucher\ benefits\ \(cats\)|futnet\ voucher\ benefit\ 3x\ a\ month|futnet\ voucher\ benefits\ 3x\ a\ month|futnet\ voucher\ benefit\ 3x\ per\ month|futnet\ voucher\ benefits\ 3x\ per\ month|futnet\ voucher\ benefit\ 3x\ monthly|futnet\ voucher\ benefits\ 3x\ monthly|futnet\ voucher\ benefit\ twice\ per\ month|futnet\ voucher\ benefits\ twice\ per\ month|futnet\ voucher\ benefit\ once\ per\ month|futnet\ voucher\ benefits\ once\ per\ month|futnet\ voucher\ benefit\ for\ teams|futnet\ voucher\ benefits\ for\ teams|futnet\ voucher\ benefit\ for\ the\ teams|futnet\ voucher\ benefits\ for\ the\ teams|futnet\ voucher\ benefit\ payment|futnet\ voucher\ benefits\ payment|futnet\ voucher\ benefit\ payments|futnet\ voucher\ benefits\ payments|futnet\ voucher\ benefit\ contribution|futnet\ voucher\ benefits\ contribution|futnet\ voucher\ benefit\ contributions|futnet\ voucher\ benefits\ contributions|futnet\ voucher\ benefit\ program\ \$400|futnet\ voucher\ benefits\ program\ \$400|futnet\ voucher\ benefit\ package\ \$400|futnet\ voucher\ benefits\ package\ \$400|futnet\ voucher\ benefit\ plan\ \$400|futnet\ voucher\ benefits\ plan\ \$400|futnet\ voucher\ benefit\ program\ worth\ \$400|futnet\ voucher\ benefits\ program\ worth\ \$400|futnet\ voucher\ benefit\ package\ worth\ \$400|futnet\ voucher\ benefits\ package\ worth\ \$400|free\ futnet\ voucher\ benefit\ \$400|free\ futnet\ voucher\ benefits\ \$400|futnet\ voucher\ benefit\ for\ staff\?|futnet\ voucher\ benefits\ for\ staff\?|futnet\ voucher\ benefit\ for\ employees\?|futnet\ voucher\ benefits\ for\ employees\?|futnet\ voucher\ benefit\ for\ staff:|futnet\ voucher\ benefits\ for\ staff:|futnet\ voucher\ benefit\ for\ employees:|futnet\ voucher\ benefits\ for\ employees:|futnet\ voucher\ benefit\ for\ team\?|futnet\ voucher\ benefits\ for\ team\?|futnet\ voucher\ benefit\ for\ teams\?|futnet\ voucher\ benefits\ for\ teams\?|futnet\ voucher\ benefits\ for\ directors|futnet\ voucher\ benefits\ on\ joining|the\ futnet\ voucher\ benefits\ for\ employees|futnet\ voucher\ benefits\ package\ provided|futnet\ voucher\ benefits\ for\ gig\ workers|futnet\ voucher\ benefits\ worth\ \$200|futnet\ voucher\ benefits\ program\ on\ site|futnet\ voucher\ benefit\ \$250|futnet\ voucher\ benefit\ for\ ferrets|futnet\ voucher\ benefits\ for\ ferrets|futnet\ voucher\ benefit\ administration|futnet\ voucher\ benefits\ administration|futnet\ voucher\ benefit\ provided\ monthly|futnet\ voucher\ benefits\ provided\ monthly|futnet\ voucher\ benefits\ for\ nurses|futnet\ voucher\ benefits\ for\ drivers|futnet\ voucher\ benefit\ for\ all\ nurses|futnet\ voucher\ benefits\ for\ all\ nurses|futnet\ voucher\ benefit\ of\ \$12345|futnet\ voucher\ benefits\ of\ \$12345|futnet\ voucher\ benefit\ worth\ \$12345|futnet\ voucher\ benefits\ worth\ \$12345|futnet\ voucher\ benefit\ up\ to\ \$12345|futnet\ voucher\ benefits\ up\ to\ \$12345|futnet\ voucher\ benefit\ \$12345|futnet\ voucher\ benefits\ \$12345|\$12345\ futnet\ voucher\ benefit|\$12345\ futnet\ voucher\ benefits|up\ to\ \$12345\ futnet\ voucher\ benefit|up\ to\ \$12345\ futnet\ voucher\ benefits)[.!)]?$/.test(x));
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
