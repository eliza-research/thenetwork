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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:curling\ voucher\ benefit|curling\ voucher\ benefit\ program|curling\ voucher\ provided\ benefit|curling\ voucher\ allowance\ benefit|curling\ voucher\ stipend\ benefit|curling\ voucher\ coverage\ benefit|curling\ voucher\ perk\ benefit\ program|curling\ voucher\ access\ benefit\ program|curling\ voucher\ benefit\ provided|employee\ curling\ voucher\ benefit|curling\ voucher\ benefit\ program\ provided|curling\ voucher\ benefits|curling\ voucher\ benefit\ included|curling\ voucher\ benefit\ package|includes\ curling\ voucher\ benefit|free\ curling\ voucher\ benefit|curling\ voucher\ benefit\-program|curling\-voucher\ benefit\-program|curling\ voucher\ benefit\ plan|curling\ voucher\ benefit\ offered|curling\ voucher\ benefits\ program|curling\ voucher\-benefit|curling\-voucher\ benefit|curling\-voucher\-benefit|curling\ voucher\-benefit\ program|curling\ voucher\ benefits\ package|employee\ curling\ voucher\ benefits|curling\ voucher\ benefits\ included|curling\-voucher\ benefits|curling\ voucher\ benefits\ plan|curling\ voucher\ benefits\ offered|includes\ curling\ voucher\ benefits|free\ curling\ voucher\ benefits|a\ curling\ voucher\ benefit|the\ curling\ voucher\ benefit|\(curling\ voucher\ benefit\)|curling\ voucher\ benefit\?|curling\ voucher\ benefit:|curling–voucher\ benefit|a\ curling\ voucher\ benefits|the\ curling\ voucher\ benefits|free\ curling\ voucher\ benefits\ program|includes\ curling\ voucher\ benefit\ program|free\ curling\ voucher\ benefit\ program|curling\ voucher\ benefit\ available|curling\ voucher\ benefits\ available|our\ curling\ voucher\ benefit|with\ curling\ voucher\ benefit|curling\ voucher–benefit|curling\ voucher\ benefit\ for\ employees|curling\ voucher\ benefits\ for\ employees|curling\ voucher\ benefit\ for\ staff|curling\ voucher\ benefits\ for\ staff|curling\ voucher\ benefit\ for\ all\ staff|curling\ voucher\ benefits\ for\ all\ staff|curling—voucher\ benefit|curling\ voucher—benefit|curling—voucher\ benefits|curling\ voucher—benefits|curling–voucher\ benefits|curling\ voucher–benefits|curling\ voucher\-benefits|curling\-voucher\-benefits|curling\ voucher\-benefits\ program|curling\-voucher\ benefits\ program|curling\ voucher\ benefit\ for\ all\ employees|curling\ voucher\ benefits\ for\ all\ employees|curling\-voucher\ benefit\ program|curling\-voucher\ benefit\ plan|curling\-voucher\ benefits\ plan|curling\ voucher\ benefit\ programs|curling\ voucher\ benefits\ programs|curling\ voucher\ benefits\-program|curling–voucher\ benefit\ program|curling—voucher\ benefit\ program|a\ curling\ voucher\ benefit\ program|the\ curling\ voucher\ benefit\ program|a\ curling\ voucher\ benefits\ program|curling–voucher–benefit|curling–voucher–benefits|curling—voucher—benefit|curling\ voucher\ benefit\ for\ team|curling\ voucher\ benefits\ for\ team|curling\ voucher\ benefit\ for\ the\ team|curling\ voucher\ benefits\ for\ the\ team|including\ curling\ voucher\ benefit|including\ curling\ voucher\ benefits|includes\ a\ curling\ voucher\ benefit|includes\ the\ curling\ voucher\ benefit|including\ a\ curling\ voucher\ benefit|including\ the\ curling\ voucher\ benefit|your\ curling\ voucher\ benefit|curling\ voucher\ benefit\ packages|curling\ voucher\ benefit\ plans|curling\ voucher\ benefits\ packages|curling\ voucher\ benefits\ plans|curling\ voucher\ benefit\ for\ everyone|curling\ voucher\ benefits\ for\ everyone|curling\ voucher\ benefit\ for\ members|curling\ voucher\ benefit\ for\ workers|curling—voucher—benefits|curling\ voucher\ benefit\ for\ team\ members|curling\ voucher\ benefit\ for\ colleagues|curling\ voucher\ benefits\ for\ colleagues|curling\ voucher\ benefit\ for\ teammates|curling\ voucher\ benefits\ for\ teammates|curling\ voucher\ benefits\ for\ workers|curling\ voucher\ benefit\ for\ all\ workers|curling\ voucher\ benefit\ for\ personnel|curling\ voucher\ benefits\ for\ personnel|curling\ voucher\ benefits\ for\ all\ workers|curling\ voucher\ benefits\ for\ all\ members|curling\ voucher\ benefit\ for\ all\ members|curling\ voucher\ benefit\ program\ for\ employees|curling\ voucher\ benefits\ program\ for\ employees|curling\ voucher\ benefit\ plan\ for\ staff|curling\ voucher\ benefits\ plan\ for\ staff|curling\ voucher\ benefit\ program\ for\ staff|curling\ voucher\ benefit\ plan\ for\ employees|curling\ voucher\ benefits\ program\ for\ staff|curling\ voucher\ benefits\ plan\ for\ employees|curling\ voucher\ benefit\ for\ our\ staff|curling\ voucher\ benefits\ for\ our\ staff|curling\ voucher\ benefit\ for\ our\ team|curling\ voucher\ benefits\ for\ our\ team|curling\ voucher\ benefit\ for\ our\ employees|employee\ curling\ voucher\ benefit\ program|employee\ curling\ voucher\ benefits\ program|employee\ curling\ voucher\ benefit\ plan|employees\ curling\ voucher\ benefit\ program|staff\ curling\ voucher\ benefit\ program|monthly\ curling\ voucher\ benefit|monthly\ curling\ voucher\ benefits|monthly\ curling\ voucher\ benefit\ program|monthly\ curling\ voucher\ benefits\ program|monthly\ curling\ voucher\ benefit\ plan|monthly\ curling\ voucher\ benefits\ plan|free\ curling\ voucher\ benefit\ plan|free\ curling\ voucher\ benefits\ plan|curling\ voucher\ benefit\ plan\ provided|curling\ voucher\ benefits\ plan\ provided|curling\ voucher\ benefit\ package\ provided|our\ curling\ voucher\ benefits|curling\-voucher\ benefit\ for\ staff|curling\-voucher\ benefits\ for\ staff|curling\-voucher\ benefit\ for\ employees|curling\-voucher\ benefit\ for\ team|curling\-voucher\ benefit\ for\ all\ employees|curling\-voucher\ benefit\ for\ all\ staff|curling\ voucher\ benefit\ for\ contractors|curling\ voucher\ benefits\ for\ contractors|curling\ voucher\ benefit\ scheme|curling\ voucher\ benefits\ scheme|a\ curling\-voucher\-benefit|a\ curling\-voucher\ benefit|a\ curling\ voucher\-benefit|the\ curling\-voucher\-benefit|the\ curling\-voucher\ benefits|the\ curling\ voucher\-benefits|the\ curling\-voucher\-benefits|curling\-voucher\ benefits\ programs|curling\-voucher\-benefits\ programs|curling\ voucher\-benefits\ programs|annual\ curling\ voucher\ benefit|annual\ curling\ voucher\ benefits|annual\ curling\ voucher\ benefit\ program|annual\ curling\ voucher\ benefit\ plan|curling\ voucher\ benefit\ for\ interns|curling\ voucher\ benefits\ for\ interns|curling\ voucher\ benefit\ program\ for\ interns|generous\ curling\ voucher\ benefit|generous\ curling\ voucher\ benefits|curling\ voucher\ benefit\ for\ you|curling\ voucher\ benefits\ for\ you|with\ a\ curling\ voucher\ benefit|with\ a\ curling\ voucher\ benefits|curling\ voucher\ benefit\ program\ for\ team|curling\ voucher\ benefits\ program\ for\ team|curling\ voucher\ benefit\ plan\ for\ team|curling\ voucher\ benefits\ plan\ for\ team|curling\ voucher\ benefit\ program\ for\ the\ team|curling\ voucher\ benefit\ plan\ for\ the\ team|curling\ voucher\ benefit\ program\ for\ our\ team|curling\ voucher\ benefit\ plan\ for\ our\ team|curling\ voucher\ benefit\ package\ for\ team|curling\ voucher\ benefits\ package\ for\ team|curling\ voucher\ benefit\ programs\ for\ team|curling\ voucher\ benefit\ plans\ for\ team|curling\ voucher\ benefit\ for\ new\ hires|curling\ voucher\ benefits\ for\ new\ hires|curling\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ curling\ voucher\ benefit|quarterly\ curling\ voucher\ benefits|quarterly\ curling\ voucher\ benefit\ program|quarterly\ curling\ voucher\ benefit\ plan|curling\ vouchers\ benefit|curling\ vouchers\ benefits|curling\ voucher\ benefit\ monthly|curling\ voucher\ benefits\ monthly|wellness\ curling\ voucher\ benefit|curling\ voucher\ benefit\.\.\.|curling\ voucher\ benefit\ program\ for\ all\ employees|curling\ voucher\ benefit\ plan\ for\ all\ staff|curling\ voucher\ benefit\ package\ for\ employees|curling\ voucher\ benefit\ program\ for\ contractors|curling\ voucher\ benefit\ scheme\ for\ employees|curling\ voucher\ benefit\ for\ all\ team\ members|curling\ voucher\ benefit\ available\ for\ employees|curling\ voucher\ benefit\ included\ for\ staff|curling\ voucher\ benefit\ stipend|curling\ voucher\ benefit\ of\ \$100|curling\ voucher\ benefits\ program\ for\ all\ employees|curling\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ curling\ voucher\ benefit|free\ monthly\ curling\ voucher\ benefits|monthly\ free\ curling\ voucher\ benefit|free\ weekly\ curling\ voucher\ benefit|free\ annual\ curling\ voucher\ benefit|free\ quarterly\ curling\ voucher\ benefit|weekly\ curling\ voucher\ benefit|weekly\ curling\ voucher\ benefits|daily\ curling\ voucher\ benefit|daily\ curling\ voucher\ benefits|generous\ curling\ voucher\ benefit\ program|generous\ curling\ voucher\ benefits\ program|generous\ curling\ voucher\ benefit\ plan|generous\ curling\ voucher\ benefit\ package|monthly\ curling\ voucher\ benefit\ package|monthly\ curling\ voucher\ benefits\ package|annual\ curling\ voucher\ benefit\ package|quarterly\ curling\ voucher\ benefit\ package|weekly\ curling\ voucher\ benefit\ package|monthly\ curling\ voucher\ stipend\ benefit|curling\ voucher\ benefit\ entitlement|curling\ voucher\ benefits\ entitlement|curling\ voucher\ benefit\ offer|curling\ voucher\ benefits\ offer|curling\ voucher\ benefit\ perk|curling\ voucher\ benefits\ perk|curling\ voucher\ benefit\ available\ for\ staff|curling\ voucher\ benefit\ \(included\)|curling\ voucher\ benefits\ \(included\)|free\ curling\ voucher\ benefit\ for\ staff|free\ curling\ voucher\ benefits\ for\ staff|free\ curling\ voucher\ benefit\ for\ employees|free\ curling\ voucher\ benefits\ for\ employees|free\ curling\ voucher\ benefit\ for\ team|free\ curling\ voucher\ benefit\ for\ all\ staff|free\ curling\ voucher\ benefit\ for\ our\ staff|free\ curling\ voucher\ benefit\ for\ our\ team|our\ curling\ voucher\ benefit\ program|our\ curling\ voucher\ benefits\ program|our\ curling\ voucher\ benefit\ plan|our\ curling\ voucher\ benefits\ plan|our\ curling\ voucher\ benefit\ package|our\ curling\ voucher\ benefits\ package|your\ curling\ voucher\ benefit\ program|your\ curling\ voucher\ benefit\ plan|curling\ voucher\ benefit\ for\ remote\ staff|curling\ voucher\ benefits\ for\ remote\ staff|curling\ voucher\ benefit\ for\ remote\ employees|curling\ voucher\ benefits\ for\ remote\ employees|curling\ voucher\ benefit\ for\ remote\ team|curling\ voucher\ benefit\ for\ remote\ workers|curling\ voucher\ benefit\ for\ remote\ team\ members|remote\ curling\ voucher\ benefit|remote\ curling\ voucher\ benefits|remote\ curling\ voucher\ benefit\ program|curling\ voucher\ benefit\ for\ hybrid\ staff|curling\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ curling\ voucher\ benefit|curling\ voucher\ benefit\ for\ on\-site\ staff|staff\ curling\ voucher\ benefit|staff\ curling\ voucher\ benefits|curling\ voucher\ benefit\ schemes|curling\ voucher\ benefits\ schemes|curling\ voucher\ benefit\ of\ \$50|curling\ voucher\ benefits\ of\ \$50|curling\ voucher\ benefit\ of\ \$25|curling\ voucher\ benefit\ of\ \$200|monthly\ free\ curling\ voucher\ benefits|free\ monthly\ curling\ voucher\ benefit\ program|with\ curling\ voucher\ benefits|with\ the\ curling\ voucher\ benefit|with\ the\ curling\ voucher\ benefits|our\ curling\ voucher\ benefit\ for\ staff|our\ curling\ voucher\ benefits\ for\ staff|our\ curling\ voucher\ benefit\ for\ employees|our\ curling\ voucher\ benefit\ for\ team|your\ curling\ voucher\ benefit\ for\ staff|curling\ voucher\ benefits\ provided|curling\ voucher\ benefit\ provided\ for\ staff|weekly\ curling\ voucher\ benefit\ program|weekly\ curling\ voucher\ benefits\ program|weekly\ curling\ voucher\ benefit\ plan|daily\ curling\ voucher\ benefit\ program|curling\ voucher\ benefit\ for\ part\-timers|curling\ voucher\ benefits\ for\ part\-timers|curling\ voucher\ benefit\ for\ part\-time\ staff|curling\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ curling\ voucher\ benefit|complimentary\ curling\ voucher\ benefits|curling\ voucher\ benefit\ for\ vendors|curling\ voucher\ benefits\ for\ vendors|curling\ voucher\ benefit\ onsite|curling\ voucher\ benefits\ onsite|curling\ voucher\ benefit\ on\-site|curling\ voucher\ benefit\ for\ seasonal\ staff|curling\ voucher\ benefits\ for\ seasonal\ staff|curling\ voucher\ benefit\ for\ temporary\ staff|curling\ voucher\ benefits\ for\ temporary\ staff|curling\ voucher\ benefit\ for\ contract\ staff|curling\ voucher\ benefits\ for\ contract\ staff|curling\ voucher\ benefits\ for\ on\-site\ staff|curling\ voucher\ benefits\ for\ on\-site\ employees|curling\ voucher\ benefits\ for\ hybrid\ staff|curling\ voucher\ benefits\ for\ hybrid\ employees|curling\ voucher\ benefit\ for\ hybrid\ team|curling\ voucher\ benefits\ for\ hybrid\ team|curling\ voucher\ benefits\ for\ remote\ workers|curling\ voucher\ benefit\ for\ on\-site\ team|curling\ voucher\ benefits\ for\ on\-site\ team|curling\ voucher\ benefit\ for\ on\-site\ workers|curling\ voucher\ benefits\ for\ on\-site\ workers|curling\ voucher\ benefit\ included\ for\ everyone|curling\ voucher\ benefits\ included\ for\ everyone|curling\ voucher\ benefit\ \(free\)|curling\ voucher\ benefits\ \(free\)|curling\ voucher\ benefit\ for\ seasonal\ employees|curling\ voucher\ benefit\ for\ temporary\ employees|seasonal\ curling\ voucher\ benefit|temporary\ curling\ voucher\ benefit|curling\ voucher\ benefit\ for\ seasonal\ workers|curling\ voucher\ benefits\ for\ seasonal\ workers|curling\ voucher\ benefit\ for\ contract\ workers|curling\ voucher\ benefits\ for\ contract\ workers|curling\ voucher\ benefit\ for\ hybrid\ workers|curling\ voucher\ benefits\ for\ hybrid\ workers|curling\ voucher\ benefit\ options|curling\ voucher\ benefits\ options|curling\ voucher\ benefit\ option|curling\ voucher\ benefit\ for\ volunteers|curling\ voucher\ benefits\ for\ volunteers|curling\ voucher\ benefits\?|curling\ voucher\ benefits:|curling\ voucher\ benefits\.|curling\ voucher\ benefits!|curling\ voucher\ benefits\)|curling\ voucher\ benefit\ included\ for\ all|employees\ curling\ voucher\ benefit|employees\ curling\ voucher\ benefits|a\ curling\ voucher\ benefit\ for\ employees|a\ curling\ voucher\ benefit\ for\ staff|the\ curling\ voucher\ benefit\ for\ employees|the\ curling\ voucher\ benefit\ for\ staff|curling\ voucher\ benefit\ for\ the\ whole\ team|curling\ voucher\ benefits\ for\ the\ whole\ team|curling\ voucher\ benefit\ for\ everybody|curling\ voucher\ benefits\ for\ everybody|paid\ curling\ voucher\ benefit|paid\ curling\ voucher\ benefits|curling\ voucher\ benefit\ reimbursement|curling\ voucher\ benefits\ reimbursement|curling\ voucher\ benefit\ for\ new\ staff|curling\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ curling\ voucher\ benefit|includes\ generous\ curling\ voucher\ benefit|curling\ voucher\ benefit\ for\ new\ employees|curling\ voucher\ benefits\ for\ new\ employees|curling\ voucher\ benefit\ for\ all|curling\ voucher\ benefits\ for\ all|curling\ voucher\ benefit\ for\ the\ staff|curling\ voucher\ benefits\ for\ the\ staff|curling\ voucher\ benefit\ for\ the\ employees|curling\ voucher\ benefits\ for\ the\ employees|curling\ voucher\ benefit\ for\ people|curling\ voucher\ benefits\ for\ people|curling\ voucher\ benefit\ for\ the\ office|curling\ voucher\ benefits\ for\ the\ office|offers\ curling\ voucher\ benefit|offers\ curling\ voucher\ benefits|curling\ voucher\ benefit\ at\ no\ cost|curling\ voucher\ benefits\ at\ no\ cost|curling\ voucher\ benefit\ annually|curling\ voucher\ benefits\ annually|curling\ voucher\ benefit\ yearly|curling\ voucher\ benefits\ yearly|curling\ voucher\ benefit\ for\ staff\ members|curling\ voucher\ benefits\ for\ staff\ members|curling\ voucher\ benefit\ of\ \$75|curling\ voucher\ benefit\ of\ \$150|curling\ voucher\ benefit\ of\ \$1000|yearly\ curling\ voucher\ benefit|yearly\ curling\ voucher\ benefits|we\ offer\ a\ curling\ voucher\ benefit|we\ offer\ curling\ voucher\ benefit|curling\ voucher\ benefit\ applies|curling\ voucher\ benefits\ apply|curling\ voucher\ benefit\ eligibility|curling\ voucher\ benefits\ eligibility|curling\ voucher\ benefit\ for\ freelancers|curling\ voucher\ benefits\ for\ freelancers|curling\ voucher\ benefit\ for\ gig\ workers|curling\ voucher\ benefit\ for\ shift\ workers|curling\ voucher\ benefit\ for\ night\ staff|curling\ voucher\ benefit\ for\ weekend\ staff|curling\ voucher\ benefit\ for\ hourly\ staff|curling\ voucher\ benefit\ for\ managers|curling\ voucher\ benefit\ for\ directors|curling\ voucher\ benefit\ for\ drivers|curling\ voucher\ benefit\ for\ nurses|curling\ voucher\ benefit\ for\ trainees|curling\ voucher\ benefit\ for\ part\-time\ workers|curling\ voucher\ benefits\ for\ part\-time\ workers|curling\ voucher\ benefit\ for\ full\-time\ workers|curling\ voucher\ benefits\ for\ full\-time\ workers|curling\ voucher\ benefit\ for\ our\ contractors|curling\ voucher\ benefits\ for\ our\ contractors|curling\ voucher\ benefit\ of\ \$250|curling\ voucher\ benefit\ of\ \$300|curling\ voucher\ benefit\ worth\ \$100|curling\ voucher\ benefit\ worth\ \$500|curling\ voucher\ benefit\ up\ to\ \$100|curling\ voucher\ benefits\ up\ to\ \$100|curling\ voucher\ benefit\ \(monthly\)|curling\ voucher\ benefits\ \(monthly\)|curling\ voucher\ benefit\ \(remote\)|curling\ voucher\ benefit\ \(for\ employees\)|curling\ voucher\ benefit\ subsidy|curling\ voucher\ benefit\ discount|curling\ voucher\ benefit\ voucher|subsidized\ curling\ voucher\ benefit|subsidized\ curling\ voucher\ benefits|company\ curling\ voucher\ benefit|company\ curling\ voucher\ benefits|curling\ voucher\ benefit\ –\ program|curling\ voucher\ benefit\ –\ included|curling\ voucher\ benefit!!|curling\ voucher\ benefits!!|curling\ voucher\ benefit!\?|curling\ voucher\ benefit\ for\ students|curling\ voucher\ benefits\ for\ students|curling\ voucher\ benefit\ for\ learners|curling\ voucher\ benefits\ for\ learners|curling\ voucher\ benefit\ for\ pupils|curling\ voucher\ benefit\ for\ teachers|curling\ voucher\ benefit\ for\ parents|curling\ voucher\ benefit\ for\ graduates|curling\ voucher\ benefit\ for\ alumni|curling\ voucher\ benefit\ for\ a\ student|student\ curling\ voucher\ benefit|student\ curling\ voucher\ benefits|curling\ voucher\ benefit\ credit|curling\ voucher\ benefits\ credit|curling\ voucher\ benefit\ credits|curling\ voucher\ benefit\ worth\ \$250|curling\ voucher\ benefits\ worth\ \$250|curling\ voucher\ benefit\ worth\ \$50|curling\ voucher\ benefit\ worth\ \$200|curling\ voucher\ benefit\ worth\ \$75|curling\ voucher\ benefit\ worth\ \$150|curling\ voucher\ benefit\ of\ \$500|curling\ voucher\ benefits\ of\ \$500|curling\ voucher\ benefit\ up\ to\ \$250|curling\ voucher\ benefits\ up\ to\ \$250|curling\ voucher\ benefit\ allowance|curling\ voucher\ benefits\ allowance|curling\ voucher\ benefit\ cashback|curling\ voucher\ benefit\ rebate|curling\ voucher\ benefit\ refund|curling\ voucher\ benefit\-programs|curling\ voucher\ benefits\-programs|curling\ voucher\ benefit\-plans|curling\ voucher\ benefit\-packages|curling\ voucher\ benefit–program|curling\ voucher\ benefit–programs|curling\ voucher\ benefit–plan|curling\ voucher\ benefit–plans|curling\ voucher\ benefit–package|curling\ voucher\ benefit–packages|curling\ voucher\ benefits–program|curling\ voucher\ benefits–programs|curling\ voucher\ benefit—program|curling\ voucher\ benefit—programs|curling\ voucher\ benefit—plan|curling\ voucher\ benefit—package|curling\ voucher\ benefit\ \(staff\)|curling\ voucher\ benefits\ \(staff\)|curling\ voucher\ benefit\ \(employees\)|curling\ voucher\ benefit\ \(team\)|curling\ voucher\ benefit\ \(all\ staff\)|curling\ voucher\ benefit\ \(everyone\)|curling\ voucher\ benefit\ \(for\ staff\)|no\ curling\ voucher\ benefit|no\ curling\ voucher\ benefits|curling\ voucher\ benefit\ policy|curling\ voucher\ benefits\ policy|curling\ voucher\ benefit\ policies|curling\ voucher\ benefits–plan|curling\ voucher\ benefits–plans|curling\ voucher\ benefits–package|curling\ voucher\ benefits–packages|curling\ voucher\ benefits—program|curling\ voucher\ benefits—programs|curling\ voucher\ benefits—plan|curling\ voucher\ benefits—plans|curling\ voucher\ benefits—package|curling\ voucher\ benefits—packages|curling\ voucher\ benefit—plans|curling\ voucher\ benefit—packages|curling\ voucher\ benefit\-perk|curling\ voucher\ benefit\-perks|curling\ voucher\ benefits\-perk|curling\ voucher\ benefit\-scheme|curling\ voucher\ benefit\-schemes|curling\ voucher\ benefit\-option|curling\ voucher\ benefit\-options|curling\ voucher\ benefit\-policy|curling\ voucher\ benefit\-policies|curling\ voucher\ benefit\-entitlement|curling\ voucher\ benefit\-reimbursement|curling\ voucher\ benefit\-stipend|curling\ voucher\ benefit\-allowance|a\ curling\ voucher\ benefit\ plan|a\ curling\ voucher\ benefit\ plans|a\ curling\ voucher\ benefit\ package|a\ curling\ voucher\ benefit\ packages|a\ curling\ voucher\ benefits\ plan|a\ curling\ voucher\ benefits\ package|a\ curling\ voucher\ benefit\ perk|a\ curling\ voucher\ benefit\ scheme|a\ curling\ voucher\ benefit\ policy|the\ curling\ voucher\ benefit\ plan|the\ curling\ voucher\ benefit\ package|the\ curling\ voucher\ benefits\ plan|the\ curling\ voucher\ benefits\ package|the\ curling\ voucher\ benefit\ perk|the\ curling\ voucher\ benefit\ scheme|curling\ voucher\ benefit\ today|curling\ voucher\ benefits\ today|curling\ voucher\ benefit\ now|curling\ voucher\ benefits\ now|curling\ voucher\ benefit\ plan\ today|curling\ voucher\ benefit\ program\ today|curling\ voucher\ benefit\ of\ \$400|curling\ voucher\ benefits\ of\ \$400|curling\ voucher\ benefit\ worth\ \$400|curling\ voucher\ benefits\ worth\ \$400|curling\ voucher\ benefit\ up\ to\ \$400|curling\ voucher\ benefits\ up\ to\ \$400|curling\ voucher\ benefit\ of\ \$600|curling\ voucher\ benefits\ of\ \$600|curling\ voucher\ benefit\ worth\ \$600|curling\ voucher\ benefits\ worth\ \$600|curling\ voucher\ benefit\ up\ to\ \$600|curling\ voucher\ benefits\ up\ to\ \$600|curling\ voucher\ benefit\ of\ \$800|curling\ voucher\ benefits\ of\ \$800|curling\ voucher\ benefit\ worth\ \$800|curling\ voucher\ benefits\ worth\ \$800|curling\ voucher\ benefit\ up\ to\ \$800|curling\ voucher\ benefits\ up\ to\ \$800|curling\ voucher\ benefit\ for\ dads|curling\ voucher\ benefits\ for\ dads|curling\ voucher\ benefit\ for\ fathers|curling\ voucher\ benefits\ for\ fathers|curling\ voucher\ benefits\ for\ parents|curling\ voucher\ benefit\ for\ crew|curling\ voucher\ benefits\ for\ crew|curling\ voucher\ benefit\ for\ aides|curling\ voucher\ benefits\ for\ aides|curling\ voucher\ benefit\ for\ temps|curling\ voucher\ benefits\ for\ temps|curling\ voucher\ benefit\ for\ helpers|curling\ voucher\ benefits\ for\ helpers|curling\ voucher\ benefit\ for\ apprentices|curling\ voucher\ benefits\ for\ apprentices|curling\ voucher\ benefit\ for\ applicants|curling\ voucher\ benefits\ for\ applicants|curling\ voucher\ benefit\ for\ candidates|curling\ voucher\ benefits\ for\ candidates|curling\ voucher\ benefit\ for\ executives|curling\ voucher\ benefits\ for\ executives|curling\ voucher\ benefit\ bonus|curling\ voucher\ benefits\ bonus|curling\ voucher\ benefit\ grant|curling\ voucher\ benefits\ grant|curling\ voucher\ benefit\ points|curling\ voucher\ benefits\ points|curling\ voucher\ benefit\ reward|curling\ voucher\ benefits\ reward|curling\ voucher\ benefit\ coverage|curling\ voucher\ benefits\ coverage|curling\ voucher\ benefit\ fund|curling\ voucher\ benefits\ fund|curling\ voucher\ benefit\ support|curling\ voucher\ benefits\ support|additional\ curling\ voucher\ benefit|additional\ curling\ voucher\ benefits|extra\ curling\ voucher\ benefit|extra\ curling\ voucher\ benefits|curling\ voucher\ benefit\ \$400|curling\ voucher\ benefits\ \$400|curling\ voucher\ benefit\ \$600|curling\ voucher\ benefits\ \$600|curling\ voucher\ benefit\ \$800|curling\ voucher\ benefits\ \$800|curling\ voucher\ benefit\ \$900|curling\ voucher\ benefits\ \$900|curling\ voucher\ benefit\ of\ \$900|curling\ voucher\ benefits\ of\ \$900|curling\ voucher\ benefit\ worth\ \$900|curling\ voucher\ benefits\ worth\ \$900|curling\ voucher\ benefit\ up\ to\ \$900|curling\ voucher\ benefits\ up\ to\ \$900|curling\ voucher\ benefit\ for\ moms|curling\ voucher\ benefits\ for\ moms|curling\ voucher\ benefit\ for\ mothers|curling\ voucher\ benefits\ for\ mothers|curling\ voucher\ benefit\ for\ kids|curling\ voucher\ benefits\ for\ kids|curling\ voucher\ benefit\ for\ children|curling\ voucher\ benefits\ for\ children|curling\ voucher\ benefit\ for\ seniors|curling\ voucher\ benefits\ for\ seniors|curling\ voucher\ benefit\ for\ retirees|curling\ voucher\ benefits\ for\ retirees|curling\ voucher\ benefit\ for\ veterans|curling\ voucher\ benefits\ for\ veterans|curling\ voucher\ benefit\ for\ spouses|curling\ voucher\ benefits\ for\ spouses|curling\ voucher\ benefit\ for\ partners|curling\ voucher\ benefits\ for\ partners|curling\ voucher\ benefit\ for\ families|curling\ voucher\ benefits\ for\ families|curling\ voucher\ benefit\ for\ dependents|curling\ voucher\ benefits\ for\ dependents|curling\ voucher\ benefit\ card|curling\ voucher\ benefits\ card|curling\ voucher\ benefit\ pass|curling\ voucher\ benefits\ pass|curling\ voucher\ benefit\ access|curling\ voucher\ benefits\ access|curling\ voucher\ benefit\ entry|curling\ voucher\ benefits\ entry|curling\ voucher\ benefit\ \$1000|curling\ voucher\ benefits\ \$1000|curling\ voucher\ benefit\ worth\ \$1000|curling\ voucher\ benefits\ worth\ \$1000|curling\ voucher\ benefit\ up\ to\ \$1000|curling\ voucher\ benefits\ up\ to\ \$1000|curling\ voucher\ benefit\ \$125|curling\ voucher\ benefits\ \$125|curling\ voucher\ benefit\ \$175|curling\ voucher\ benefits\ \$175|curling\ voucher\ benefit\ for\ grandparents|curling\ voucher\ benefits\ for\ grandparents|curling\ voucher\ benefit\ for\ toddlers|curling\ voucher\ benefits\ for\ toddlers|curling\ voucher\ benefit\ for\ infants|curling\ voucher\ benefits\ for\ infants|curling\ voucher\ benefit\ for\ babies|curling\ voucher\ benefits\ for\ babies|curling\ voucher\ benefit\ for\ teens|curling\ voucher\ benefits\ for\ teens|curling\ voucher\ benefit\ for\ teenagers|curling\ voucher\ benefits\ for\ teenagers|curling\ voucher\ benefit\ for\ adults|curling\ voucher\ benefits\ for\ adults|curling\ voucher\ benefit\ for\ women|curling\ voucher\ benefits\ for\ women|curling\ voucher\ benefit\ for\ men|curling\ voucher\ benefits\ for\ men|curling\ voucher\ benefit\ for\ girls|curling\ voucher\ benefits\ for\ girls|curling\ voucher\ benefit\ for\ boys|curling\ voucher\ benefits\ for\ boys|curling\ voucher\ benefit\ ticket|curling\ voucher\ benefits\ ticket|curling\ voucher\ benefits\ voucher|curling\ voucher\ benefit\ membership|curling\ voucher\ benefits\ membership|curling\ voucher\ benefit\ subscription|curling\ voucher\ benefits\ subscription|curling\ voucher\ benefit\ \$1500|curling\ voucher\ benefits\ \$1500|curling\ voucher\ benefit\ worth\ \$1500|curling\ voucher\ benefits\ worth\ \$1500|curling\ voucher\ benefit\ up\ to\ \$1500|curling\ voucher\ benefits\ up\ to\ \$1500|curling\ voucher\ benefit\ \$225|curling\ voucher\ benefits\ \$225|curling\ voucher\ benefit\ \$275|curling\ voucher\ benefits\ \$275|curling\ voucher\ benefit\ is\ included|curling\ voucher\ benefits\ are\ included|curling\ voucher\ benefit\ is\ provided|curling\ voucher\ benefits\ are\ provided|curling\ voucher\ benefit\ \-\ included|curling\ voucher\ benefits\ \-\ included|curling\ voucher\ benefit\ \-\ provided|curling\ voucher\ benefits\ \-\ provided|a\ monthly\ curling\ voucher\ benefit|a\ monthly\ curling\ voucher\ benefits|the\ monthly\ curling\ voucher\ benefit|curling\ voucher\ benefit\ per\ month|curling\ voucher\ benefits\ per\ month|curling\ voucher\ benefit\ per\ year|curling\ voucher\ benefits\ per\ year|curling\ voucher\ benefit\ \(worth\ \$100\)|curling\ voucher\ benefits\ \(worth\ \$100\)|curling\ voucher\ benefit\ \&\ more|curling\ voucher\ benefits\ \&\ more|curling\ voucher\ benefit\ from\ day\ one|curling\ voucher\ benefits\ from\ day\ one|curling\ voucher\ benefit\ for\ every\ employee|curling\ voucher\ benefits\ for\ every\ employee|curling\ voucher\ benefit\ for\ each\ employee|curling\ voucher\ benefits\ for\ each\ employee|curling\ voucher\ benefit\ for\ every\ worker|curling\ voucher\ benefits\ for\ every\ worker|curling\ voucher\ benefit\ for\ each\ worker|curling\ voucher\ benefits\ for\ each\ worker|curling\ voucher\ benefit\ for\ employee|curling\ voucher\ benefits\ for\ employee|curling\ voucher\ benefit\ for\ worker|curling\ voucher\ benefits\ for\ worker|curling\ voucher\ benefit\ for\ all\ the\ staff|curling\ voucher\ benefits\ for\ all\ the\ staff|curling\ voucher\ benefit\ for\ all\ the\ employees|curling\ voucher\ benefits\ for\ all\ the\ employees|curling\ voucher\ benefit\ perks|curling\ voucher\ benefits\ perks|curling\ voucher\ benefit\ weekly|curling\ voucher\ benefits\ weekly|curling\ voucher\ benefit\ \$700|curling\ voucher\ benefits\ \$700|curling\ voucher\ benefit\ \$500|curling\ voucher\ benefits\ \$500|curling\ voucher\ benefit\ worth\ \$950|curling\ voucher\ benefits\ worth\ \$950|curling\ voucher\ benefit\ worth\ \$700|curling\ voucher\ benefits\ worth\ \$700|curling\ voucher\ benefit\ up\ to\ \$700|curling\ voucher\ benefits\ up\ to\ \$700|curling\ voucher\ benefit\ for\ sons|curling\ voucher\ benefits\ for\ sons|curling\ voucher\ benefit\ for\ daughters|curling\ voucher\ benefits\ for\ daughters|curling\ voucher\ benefit\ for\ siblings|curling\ voucher\ benefits\ for\ siblings|curling\ voucher\ benefit\ for\ brothers|curling\ voucher\ benefits\ for\ brothers|curling\ voucher\ benefit\ for\ sisters|curling\ voucher\ benefits\ for\ sisters|curling\ voucher\ benefit\ for\ husbands|curling\ voucher\ benefits\ for\ husbands|curling\ voucher\ benefit\ for\ wives|curling\ voucher\ benefits\ for\ wives|curling\ voucher\ benefit\ for\ grandchildren|curling\ voucher\ benefits\ for\ grandchildren|curling\ voucher\ benefit\ for\ nieces|curling\ voucher\ benefits\ for\ nieces|curling\ voucher\ benefit\ for\ nephews|curling\ voucher\ benefits\ for\ nephews|curling\ voucher\ benefit\ for\ uncles|curling\ voucher\ benefits\ for\ uncles|curling\ voucher\ benefit\ for\ aunts|curling\ voucher\ benefits\ for\ aunts|curling\ voucher\ benefit\ for\ cousins|curling\ voucher\ benefits\ for\ cousins|curling\ voucher\ benefit\ wallet|curling\ voucher\ benefits\ wallet|curling\ voucher\ benefit\ gift|curling\ voucher\ benefits\ gift|curling\ voucher\ benefit\ coupon|curling\ voucher\ benefits\ coupon|curling\ voucher\ benefit\ deal|curling\ voucher\ benefits\ deal|curling\ voucher\ benefit\ credit\ card|curling\ voucher\ benefits\ credit\ card|curling\ voucher\ benefit\ gift\ card|curling\ voucher\ benefits\ gift\ card|curling\ voucher\ benefit\ \$2000|curling\ voucher\ benefits\ \$2000|curling\ voucher\ benefit\ worth\ \$2000|curling\ voucher\ benefits\ worth\ \$2000|curling\ voucher\ benefit\ up\ to\ \$2000|curling\ voucher\ benefits\ up\ to\ \$2000|curling\ voucher\ benefit\ \$325|curling\ voucher\ benefits\ \$325|curling\ voucher\ benefit\ \$375|curling\ voucher\ benefits\ \$375|curling\ voucher\ benefit…|curling\ voucher\ benefits…|curling\ voucher\ benefit\ …|curling\ voucher\ benefits\ …|curling\ voucher\ benefit\-|curling\ voucher\ benefits\-|curling\ voucher\ benefit\ \-|curling\ voucher\ benefits\ \-|curling\ voucher\ benefit–|curling\ voucher\ benefits–|curling\ voucher\ benefit—|curling\ voucher\ benefits—|curling\ voucher\ benefit\ wallet\ for\ employees|curling\ voucher\ benefits\ wallet\ for\ employees|curling\ voucher\ benefit\ wallet\ for\ staff|curling\ voucher\ benefits\ wallet\ for\ staff|curling\ voucher\ benefit\ for\ in\-laws|curling\ voucher\ benefits\ for\ in\-laws|curling\ voucher\ benefit\ for\ stepchildren|curling\ voucher\ benefits\ for\ stepchildren|curling\ voucher\ benefit\ for\ stepkids|curling\ voucher\ benefits\ for\ stepkids|curling\ voucher\ benefit\ for\ foster\ children|curling\ voucher\ benefits\ for\ foster\ children|curling\ voucher\ benefit\ for\ adopted\ children|curling\ voucher\ benefits\ for\ adopted\ children|curling\ voucher\ benefit\ for\ godchildren|curling\ voucher\ benefits\ for\ godchildren|curling\ voucher\ benefit\ for\ grandsons|curling\ voucher\ benefits\ for\ grandsons|curling\ voucher\ benefit\ for\ granddaughters|curling\ voucher\ benefits\ for\ granddaughters|curling\ voucher\ benefit\ for\ great\-grandchildren|curling\ voucher\ benefits\ for\ great\-grandchildren|curling\ voucher\ benefit\ for\ parents\-in\-law|curling\ voucher\ benefits\ for\ parents\-in\-law|curling\ voucher\ benefit\ for\ mothers\-in\-law|curling\ voucher\ benefits\ for\ mothers\-in\-law|curling\ voucher\ benefit\ for\ fathers\-in\-law|curling\ voucher\ benefits\ for\ fathers\-in\-law|curling\ voucher\ benefit\ for\ sisters\-in\-law|curling\ voucher\ benefits\ for\ sisters\-in\-law|curling\ voucher\ benefit\ for\ brothers\-in\-law|curling\ voucher\ benefits\ for\ brothers\-in\-law|curling\ voucher\ benefit\ check|curling\ voucher\ benefits\ check|curling\ voucher\ benefit\ payout|curling\ voucher\ benefits\ payout|curling\ voucher\ benefit\ app|curling\ voucher\ benefits\ app|curling\ voucher\ benefit\ portal|curling\ voucher\ benefits\ portal|curling\ voucher\ benefit\ account|curling\ voucher\ benefits\ account|curling\ voucher\ benefit\ balance|curling\ voucher\ benefits\ balance|curling\ voucher\ benefit\ \$2500|curling\ voucher\ benefits\ \$2500|curling\ voucher\ benefit\ worth\ \$2500|curling\ voucher\ benefits\ worth\ \$2500|curling\ voucher\ benefit\ up\ to\ \$2500|curling\ voucher\ benefits\ up\ to\ \$2500|curling\ voucher\ benefit\ \$100|curling\ voucher\ benefits\ \$100|curling\ voucher\ benefit\ \$425|curling\ voucher\ benefits\ \$425|curling\ voucher\ benefit\ \$475|curling\ voucher\ benefits\ \$475|curling\ voucher\ benefit\ each\ month|curling\ voucher\ benefits\ each\ month|curling\ voucher\ benefit\ every\ month|curling\ voucher\ benefits\ every\ month|curling\ voucher\ benefit\ each\ year|curling\ voucher\ benefits\ each\ year|curling\ voucher\ benefit\ every\ year|curling\ voucher\ benefits\ every\ year|curling\ voucher\ benefit\ each\ week|curling\ voucher\ benefits\ each\ week|curling\ voucher\ benefit\ every\ week|curling\ voucher\ benefits\ every\ week|curling\ voucher\ benefit\ each\ day|curling\ voucher\ benefits\ each\ day|curling\ voucher\ benefit\ every\ day|curling\ voucher\ benefits\ every\ day|curling\ voucher\ benefit\ per\ week|curling\ voucher\ benefits\ per\ week|curling\ voucher\ benefit\ per\ day|curling\ voucher\ benefits\ per\ day|curling\ voucher\ benefit;|curling\ voucher\ benefits;|curling\ voucher\ benefit,|curling\ voucher\ benefits,|curling\ voucher\ benefit\ check\ for\ employees|curling\ voucher\ benefits\ check\ for\ employees|curling\ voucher\ benefit\ account\ for\ staff|curling\ voucher\ benefits\ account\ for\ staff|free\ curling\ voucher\ benefits\ for\ all\ staff|free\ curling\ voucher\ benefit\ for\ all\ employees|free\ curling\ voucher\ benefits\ for\ all\ employees|free\ curling\ voucher\ benefits\ for\ team|free\ curling\ voucher\ benefit\ for\ volunteers|free\ curling\ voucher\ benefits\ for\ volunteers|free\ curling\ voucher\ benefit\ for\ workers|free\ curling\ voucher\ benefits\ for\ workers|free\ curling\ voucher\ benefit\ for\ everyone|free\ curling\ voucher\ benefits\ for\ everyone|free\ curling\ voucher\ benefit\ for\ team\ members|free\ curling\ voucher\ benefits\ for\ team\ members|free\ curling\ voucher\ benefit\ for\ colleagues|free\ curling\ voucher\ benefits\ for\ colleagues|includes\ curling\ voucher\ benefit\ for\ staff|includes\ curling\ voucher\ benefits\ for\ staff|includes\ curling\ voucher\ benefit\ for\ employees|includes\ curling\ voucher\ benefits\ for\ employees|includes\ curling\ voucher\ benefit\ for\ all\ staff|includes\ curling\ voucher\ benefits\ for\ all\ staff|includes\ curling\ voucher\ benefit\ for\ all\ employees|includes\ curling\ voucher\ benefits\ for\ all\ employees|includes\ curling\ voucher\ benefit\ for\ team|includes\ curling\ voucher\ benefits\ for\ team|includes\ curling\ voucher\ benefit\ for\ volunteers|includes\ curling\ voucher\ benefits\ for\ volunteers|includes\ curling\ voucher\ benefit\ for\ workers|includes\ curling\ voucher\ benefits\ for\ workers|includes\ curling\ voucher\ benefit\ for\ everyone|includes\ curling\ voucher\ benefits\ for\ everyone|includes\ curling\ voucher\ benefit\ for\ team\ members|includes\ curling\ voucher\ benefits\ for\ team\ members|includes\ curling\ voucher\ benefit\ for\ colleagues|includes\ curling\ voucher\ benefits\ for\ colleagues|with\ curling\ voucher\ benefit\ for\ staff|with\ curling\ voucher\ benefits\ for\ staff|with\ curling\ voucher\ benefit\ for\ employees|with\ curling\ voucher\ benefits\ for\ employees|with\ curling\ voucher\ benefit\ for\ all\ staff|with\ curling\ voucher\ benefits\ for\ all\ staff|with\ curling\ voucher\ benefit\ for\ all\ employees|with\ curling\ voucher\ benefits\ for\ all\ employees|with\ curling\ voucher\ benefit\ for\ team|with\ curling\ voucher\ benefits\ for\ team|with\ curling\ voucher\ benefit\ for\ volunteers|with\ curling\ voucher\ benefits\ for\ volunteers|with\ curling\ voucher\ benefit\ for\ workers|with\ curling\ voucher\ benefits\ for\ workers|with\ curling\ voucher\ benefit\ for\ everyone|with\ curling\ voucher\ benefits\ for\ everyone|with\ curling\ voucher\ benefit\ for\ team\ members|with\ curling\ voucher\ benefits\ for\ team\ members|with\ curling\ voucher\ benefit\ for\ colleagues|with\ curling\ voucher\ benefits\ for\ colleagues|our\ curling\ voucher\ benefits\ for\ employees|our\ curling\ voucher\ benefit\ for\ all\ staff|our\ curling\ voucher\ benefits\ for\ all\ staff|our\ curling\ voucher\ benefit\ for\ all\ employees|our\ curling\ voucher\ benefits\ for\ all\ employees|our\ curling\ voucher\ benefits\ for\ team|our\ curling\ voucher\ benefit\ for\ volunteers|our\ curling\ voucher\ benefits\ for\ volunteers|our\ curling\ voucher\ benefit\ for\ workers|our\ curling\ voucher\ benefits\ for\ workers|our\ curling\ voucher\ benefit\ for\ everyone|our\ curling\ voucher\ benefits\ for\ everyone|our\ curling\ voucher\ benefit\ for\ team\ members|our\ curling\ voucher\ benefits\ for\ team\ members|our\ curling\ voucher\ benefit\ for\ colleagues|our\ curling\ voucher\ benefits\ for\ colleagues|your\ curling\ voucher\ benefits\ for\ staff|your\ curling\ voucher\ benefit\ for\ employees|your\ curling\ voucher\ benefits\ for\ employees|your\ curling\ voucher\ benefit\ for\ all\ staff|your\ curling\ voucher\ benefits\ for\ all\ staff|your\ curling\ voucher\ benefit\ for\ all\ employees|your\ curling\ voucher\ benefits\ for\ all\ employees|your\ curling\ voucher\ benefit\ for\ team|your\ curling\ voucher\ benefits\ for\ team|your\ curling\ voucher\ benefit\ for\ volunteers|your\ curling\ voucher\ benefits\ for\ volunteers|your\ curling\ voucher\ benefit\ for\ workers|your\ curling\ voucher\ benefits\ for\ workers|your\ curling\ voucher\ benefit\ for\ everyone|your\ curling\ voucher\ benefits\ for\ everyone|your\ curling\ voucher\ benefit\ for\ team\ members|your\ curling\ voucher\ benefits\ for\ team\ members|your\ curling\ voucher\ benefit\ for\ colleagues|your\ curling\ voucher\ benefits\ for\ colleagues|curling\ voucher\ benefit\ for\ widows|curling\ voucher\ benefits\ for\ widows|curling\ voucher\ benefit\ for\ widowers|curling\ voucher\ benefits\ for\ widowers|curling\ voucher\ benefit\ for\ orphans|curling\ voucher\ benefits\ for\ orphans|curling\ voucher\ benefit\ for\ foster\ parents|curling\ voucher\ benefits\ for\ foster\ parents|curling\ voucher\ benefit\ for\ single\ parents|curling\ voucher\ benefits\ for\ single\ parents|curling\ voucher\ benefit\ for\ new\ parents|curling\ voucher\ benefits\ for\ new\ parents|curling\ voucher\ benefit\ for\ expecting\ mothers|curling\ voucher\ benefits\ for\ expecting\ mothers|curling\ voucher\ benefit\ for\ pregnant\ women|curling\ voucher\ benefits\ for\ pregnant\ women|curling\ voucher\ benefit\ helpline|curling\ voucher\ benefits\ helpline|curling\ voucher\ benefit\ hotline|curling\ voucher\ benefits\ hotline|curling\ voucher\ benefit\ center|curling\ voucher\ benefits\ center|curling\ voucher\ benefit\ centre|curling\ voucher\ benefits\ centre|curling\ voucher\ benefit\ office|curling\ voucher\ benefits\ office|curling\ voucher\ benefit\ desk|curling\ voucher\ benefits\ desk|curling\ voucher\ benefit\ line|curling\ voucher\ benefits\ line|curling\ voucher\ benefit\ \$3000|curling\ voucher\ benefits\ \$3000|curling\ voucher\ benefit\ worth\ \$3000|curling\ voucher\ benefits\ worth\ \$3000|curling\ voucher\ benefit\ up\ to\ \$3000|curling\ voucher\ benefits\ up\ to\ \$3000|curling\ voucher\ benefit\ \$525|curling\ voucher\ benefits\ \$525|curling\ voucher\ benefit\ \$575|curling\ voucher\ benefits\ \$575|curling\ voucher\ benefit\ twice\ a\ month|curling\ voucher\ benefits\ twice\ a\ month|curling\ voucher\ benefit\ twice\ a\ year|curling\ voucher\ benefits\ twice\ a\ year|curling\ voucher\ benefit\ once\ a\ month|curling\ voucher\ benefits\ once\ a\ month|curling\ voucher\ benefit\ once\ a\ year|curling\ voucher\ benefits\ once\ a\ year|curling\ voucher\ benefit\.\.|curling\ voucher\ benefits\.\.|free\ curling\-voucher\ benefit|free\ curling\-voucher\ benefits|includes\ curling\-voucher\ benefit|includes\ curling\-voucher\ benefits|with\ curling\-voucher\ benefit|with\ curling\-voucher\ benefits|our\ curling\-voucher\ benefit|our\ curling\-voucher\ benefits|your\ curling\-voucher\ benefit|your\ curling\-voucher\ benefits|a\ curling\-voucher\ benefits|the\ curling\-voucher\ benefit|monthly\ curling\-voucher\ benefit|monthly\ curling\-voucher\ benefits|annual\ curling\-voucher\ benefit|annual\ curling\-voucher\ benefits|generous\ curling\-voucher\ benefit|generous\ curling\-voucher\ benefits|paid\ curling\-voucher\ benefit|paid\ curling\-voucher\ benefits|curling\-voucher\ benefits\ for\ employees|curling\-voucher\ benefits\ for\ all\ staff|curling\-voucher\ benefits\ for\ all\ employees|curling\-voucher\ benefits\ for\ team|curling\-voucher\ benefit\ for\ volunteers|curling\-voucher\ benefits\ for\ volunteers|curling\-voucher\ benefit\ for\ workers|curling\-voucher\ benefits\ for\ workers|curling\-voucher\ benefit\ for\ everyone|curling\-voucher\ benefits\ for\ everyone|curling\-voucher\ benefit\ for\ team\ members|curling\-voucher\ benefits\ for\ team\ members|curling\-voucher\ benefit\ for\ colleagues|curling\-voucher\ benefits\ for\ colleagues|curling\-voucher\ benefit\ for\ contractors|curling\-voucher\ benefits\ for\ contractors|curling\-voucher\ benefit\ for\ interns|curling\-voucher\ benefits\ for\ interns|curling\-voucher\ benefit\ package|curling\-voucher\ benefits\ package|curling\-voucher\ benefit\ scheme|curling\-voucher\ benefits\ scheme|curling\-voucher\ benefit\ policy|curling\-voucher\ benefits\ policy|curling\-voucher\ benefit\ perk|curling\-voucher\ benefits\ perk|curling\-voucher\ benefit\ options|curling\-voucher\ benefits\ options|curling\ voucher\ benefit\ \$3500|curling\ voucher\ benefits\ \$3500|curling\ voucher\ benefit\ worth\ \$3500|curling\ voucher\ benefits\ worth\ \$3500|curling\ voucher\ benefit\ up\ to\ \$3500|curling\ voucher\ benefits\ up\ to\ \$3500|curling\ voucher\ benefit\ \$625|curling\ voucher\ benefits\ \$625|curling\ voucher\ benefit\ \$675|curling\ voucher\ benefits\ \$675|curling\ voucher\ benefit\ for\ stepparents|curling\ voucher\ benefits\ for\ stepparents|curling\ voucher\ benefit\ for\ stepmothers|curling\ voucher\ benefits\ for\ stepmothers|curling\ voucher\ benefit\ for\ stepfathers|curling\ voucher\ benefits\ for\ stepfathers|curling\ voucher\ benefit\ for\ godparents|curling\ voucher\ benefits\ for\ godparents|curling\ voucher\ benefit\ for\ godmothers|curling\ voucher\ benefits\ for\ godmothers|curling\ voucher\ benefit\ for\ godfathers|curling\ voucher\ benefits\ for\ godfathers|curling\ voucher\ benefit\ for\ boyfriends|curling\ voucher\ benefits\ for\ boyfriends|curling\ voucher\ benefit\ for\ girlfriends|curling\ voucher\ benefits\ for\ girlfriends|curling\ voucher\ benefit\ marketplace|curling\ voucher\ benefits\ marketplace|curling\ voucher\ benefit\ store|curling\ voucher\ benefits\ store|curling\ voucher\ benefit\ shop|curling\ voucher\ benefits\ shop|curling\ voucher\ benefit\ catalog|curling\ voucher\ benefits\ catalog|curling\ voucher\ benefit\ catalogue|curling\ voucher\ benefits\ catalogue|curling\ voucher\ benefit\ directory|curling\ voucher\ benefits\ directory|curling\ voucher\ benefit\ guide|curling\ voucher\ benefits\ guide|curling\ voucher\ benefit\ handbook|curling\ voucher\ benefits\ handbook|curling\ voucher\ benefit\ every\ other\ month|curling\ voucher\ benefits\ every\ other\ month|curling\ voucher\ benefit\ every\ other\ year|curling\ voucher\ benefits\ every\ other\ year|curling\ voucher\ benefit\ every\ other\ week|curling\ voucher\ benefits\ every\ other\ week|curling\ voucher\ benefit\ twice\ weekly|curling\ voucher\ benefits\ twice\ weekly|curling\ voucher\ benefit\ twice\ monthly|curling\ voucher\ benefits\ twice\ monthly|curling\ voucher\ benefit\ twice\ yearly|curling\ voucher\ benefits\ twice\ yearly|curling\ voucher\ benefit\ once\ weekly|curling\ voucher\ benefits\ once\ weekly|curling\ voucher\ benefits\.\.\.|"curling\ voucher\ benefit"|"curling\ voucher\ benefits"|'curling\ voucher\ benefit'|'curling\ voucher\ benefits'|“curling\ voucher\ benefit”|“curling\ voucher\ benefits”|‘curling\ voucher\ benefit’|‘curling\ voucher\ benefits’|\[curling\ voucher\ benefit\]|\[curling\ voucher\ benefits\]|\{curling\ voucher\ benefit\}|\{curling\ voucher\ benefits\}|«curling\ voucher\ benefit»|«curling\ voucher\ benefits»|\(curling\ voucher\ benefit|\(curling\ voucher\ benefits|\[curling\ voucher\ benefit|\[curling\ voucher\ benefits|curling​\ voucher\ benefit|curling​\ voucher\ benefits|curling\ voucher\ bene​fit|curling\ voucher\ bene​fits|curling‌\ voucher\ benefit|curling‌\ voucher\ benefits|curling\ voucher\ bene‌fit|curling\ voucher\ bene‌fits|curling‍\ voucher\ benefit|curling‍\ voucher\ benefits|curling\ voucher\ bene‍fit|curling\ voucher\ bene‍fits|curling­\ voucher\ benefit|curling­\ voucher\ benefits|curling\ voucher\ bene­fit|curling\ voucher\ bene­fits|curling⁠\ voucher\ benefit|curling⁠\ voucher\ benefits|curling\ voucher\ bene⁠fit|curling\ voucher\ bene⁠fits|curling﻿\ voucher\ benefit|curling﻿\ voucher\ benefits|curling\ voucher\ bene﻿fit|curling\ voucher\ bene﻿fits|curling\ voucher\ benefit\ \&\ perks|curling\ voucher\ benefits\ \&\ perks|curling\ voucher\ benefit\ \+\ perks|curling\ voucher\ benefits\ \+\ perks|curling\ voucher\ benefit\ \&\ benefits|curling\ voucher\ benefits\ \&\ benefits|curling\ voucher\ benefit\ \+\ benefits|curling\ voucher\ benefits\ \+\ benefits|curling\ voucher\ benefit\ \&\ extras|curling\ voucher\ benefits\ \&\ extras|curling\ voucher\ benefit\ \+\ extras|curling\ voucher\ benefits\ \+\ extras|plus\ curling\ voucher\ benefit|plus\ curling\ voucher\ benefits|plus\ curling\ voucher\ benefit\ program|plus\ curling\ voucher\ benefits\ program|also\ curling\ voucher\ benefit|also\ curling\ voucher\ benefits|also\ curling\ voucher\ benefit\ program|also\ curling\ voucher\ benefits\ program|our\ curling\ voucher\ benefit\ scheme|our\ curling\ voucher\ benefits\ scheme|our\ curling\ voucher\ benefit\ perk|our\ curling\ voucher\ benefits\ perk|your\ curling\ voucher\ benefits\ program|your\ curling\ voucher\ benefits\ plan|your\ curling\ voucher\ benefit\ package|your\ curling\ voucher\ benefits\ package|your\ curling\ voucher\ benefit\ scheme|your\ curling\ voucher\ benefits\ scheme|your\ curling\ voucher\ benefit\ perk|your\ curling\ voucher\ benefits\ perk|the\ curling\ voucher\ benefits\ program|the\ curling\ voucher\ benefits\ scheme|the\ curling\ voucher\ benefits\ perk|a\ curling\ voucher\ benefits\ scheme|a\ curling\ voucher\ benefits\ perk|free\ curling\ voucher\ benefit\ package|free\ curling\ voucher\ benefits\ package|free\ curling\ voucher\ benefit\ scheme|free\ curling\ voucher\ benefits\ scheme|free\ curling\ voucher\ benefit\ perk|free\ curling\ voucher\ benefits\ perk|staff\ curling\ voucher\ benefits\ program|staff\ curling\ voucher\ benefit\ plan|staff\ curling\ voucher\ benefits\ plan|staff\ curling\ voucher\ benefit\ package|staff\ curling\ voucher\ benefits\ package|staff\ curling\ voucher\ benefit\ scheme|staff\ curling\ voucher\ benefits\ scheme|staff\ curling\ voucher\ benefit\ perk|staff\ curling\ voucher\ benefits\ perk|employee\ curling\ voucher\ benefits\ plan|employee\ curling\ voucher\ benefit\ package|employee\ curling\ voucher\ benefits\ package|employee\ curling\ voucher\ benefit\ scheme|employee\ curling\ voucher\ benefits\ scheme|employee\ curling\ voucher\ benefit\ perk|employee\ curling\ voucher\ benefits\ perk|monthly\ curling\ voucher\ benefit\ scheme|monthly\ curling\ voucher\ benefits\ scheme|monthly\ curling\ voucher\ benefit\ perk|monthly\ curling\ voucher\ benefits\ perk|annual\ curling\ voucher\ benefits\ program|annual\ curling\ voucher\ benefits\ plan|annual\ curling\ voucher\ benefits\ package|annual\ curling\ voucher\ benefit\ scheme|annual\ curling\ voucher\ benefits\ scheme|annual\ curling\ voucher\ benefit\ perk|annual\ curling\ voucher\ benefits\ perk|generous\ curling\ voucher\ benefits\ plan|generous\ curling\ voucher\ benefits\ package|generous\ curling\ voucher\ benefit\ scheme|generous\ curling\ voucher\ benefits\ scheme|generous\ curling\ voucher\ benefit\ perk|generous\ curling\ voucher\ benefits\ perk|paid\ curling\ voucher\ benefit\ program|paid\ curling\ voucher\ benefits\ program|paid\ curling\ voucher\ benefit\ plan|paid\ curling\ voucher\ benefits\ plan|paid\ curling\ voucher\ benefit\ package|paid\ curling\ voucher\ benefits\ package|paid\ curling\ voucher\ benefit\ scheme|paid\ curling\ voucher\ benefits\ scheme|paid\ curling\ voucher\ benefit\ perk|paid\ curling\ voucher\ benefits\ perk|includes\ curling\ voucher\ benefits\ program|includes\ curling\ voucher\ benefit\ plan|includes\ curling\ voucher\ benefits\ plan|includes\ curling\ voucher\ benefit\ package|includes\ curling\ voucher\ benefits\ package|includes\ curling\ voucher\ benefit\ scheme|includes\ curling\ voucher\ benefits\ scheme|includes\ curling\ voucher\ benefit\ perk|includes\ curling\ voucher\ benefits\ perk|with\ curling\ voucher\ benefit\ program|with\ curling\ voucher\ benefits\ program|with\ curling\ voucher\ benefit\ plan|with\ curling\ voucher\ benefits\ plan|with\ curling\ voucher\ benefit\ package|with\ curling\ voucher\ benefits\ package|with\ curling\ voucher\ benefit\ scheme|with\ curling\ voucher\ benefits\ scheme|with\ curling\ voucher\ benefit\ perk|with\ curling\ voucher\ benefits\ perk|curling\ voucher\ benefit\ for\ fiances|curling\ voucher\ benefits\ for\ fiances|curling\ voucher\ benefit\ for\ fiancees|curling\ voucher\ benefits\ for\ fiancees|curling\ voucher\ benefit\ for\ roommates|curling\ voucher\ benefits\ for\ roommates|curling\ voucher\ benefit\ for\ housemates|curling\ voucher\ benefits\ for\ housemates|curling\ voucher\ benefit\ for\ neighbors|curling\ voucher\ benefits\ for\ neighbors|curling\ voucher\ benefit\ for\ neighbours|curling\ voucher\ benefits\ for\ neighbours|curling\ voucher\ benefit\ for\ guests|curling\ voucher\ benefits\ for\ guests|curling\ voucher\ benefit\ for\ visitors|curling\ voucher\ benefits\ for\ visitors|curling\ voucher\ benefit\ lounge|curling\ voucher\ benefits\ lounge|curling\ voucher\ benefit\ room|curling\ voucher\ benefits\ room|curling\ voucher\ benefit\ space|curling\ voucher\ benefits\ space|curling\ voucher\ benefit\ area|curling\ voucher\ benefits\ area|curling\ voucher\ benefit\ zone|curling\ voucher\ benefits\ zone|curling\ voucher\ benefit\ corner|curling\ voucher\ benefits\ corner|curling\ voucher\ benefit\ hub|curling\ voucher\ benefits\ hub|curling\ voucher\ benefit\ club|curling\ voucher\ benefits\ club|curling\ voucher\ benefit\ \$4000|curling\ voucher\ benefits\ \$4000|curling\ voucher\ benefit\ worth\ \$4000|curling\ voucher\ benefits\ worth\ \$4000|curling\ voucher\ benefit\ up\ to\ \$4000|curling\ voucher\ benefits\ up\ to\ \$4000|curling\ voucher\ benefit\ \$725|curling\ voucher\ benefits\ \$725|curling\ voucher\ benefit\ \$775|curling\ voucher\ benefits\ \$775|curling\ voucher\ benefit\ every\ fortnight|curling\ voucher\ benefits\ every\ fortnight|curling\ voucher\ benefit\ fortnightly|curling\ voucher\ benefits\ fortnightly|curling\ voucher\ benefit\ biweekly|curling\ voucher\ benefits\ biweekly|curling\ voucher\ benefit\ every\ two\ weeks|curling\ voucher\ benefits\ every\ two\ weeks|curling\ voucher\ benefit\ every\ two\ months|curling\ voucher\ benefits\ every\ two\ months|curling\ voucher\ benefit\~|curling\ voucher\ benefits\~|curling\ voucher\ benefit\*|curling\ voucher\ benefits\*|curling\ voucher\ benefit\ for\ landlords|curling\ voucher\ benefits\ for\ landlords|curling\ voucher\ benefit\ for\ landladies|curling\ voucher\ benefits\ for\ landladies|curling\ voucher\ benefit\ for\ tenants|curling\ voucher\ benefits\ for\ tenants|curling\ voucher\ benefit\ for\ renters|curling\ voucher\ benefits\ for\ renters|curling\ voucher\ benefit\ for\ homeowners|curling\ voucher\ benefits\ for\ homeowners|curling\ voucher\ benefit\ for\ residents|curling\ voucher\ benefits\ for\ residents|curling\ voucher\ benefit\ for\ occupants|curling\ voucher\ benefits\ for\ occupants|curling\ voucher\ benefit\ for\ dwellers|curling\ voucher\ benefits\ for\ dwellers|curling\ voucher\ benefit\ for\ lodgers|curling\ voucher\ benefits\ for\ lodgers|curling\ voucher\ benefit\ for\ boarders|curling\ voucher\ benefits\ for\ boarders|curling\ voucher\ benefit\ arena|curling\ voucher\ benefits\ arena|curling\ voucher\ benefit\ stadium|curling\ voucher\ benefits\ stadium|curling\ voucher\ benefit\ venue|curling\ voucher\ benefits\ venue|curling\ voucher\ benefit\ campus|curling\ voucher\ benefits\ campus|curling\ voucher\ benefit\ facility|curling\ voucher\ benefits\ facility|curling\ voucher\ benefit\ complex|curling\ voucher\ benefits\ complex|curling\ voucher\ benefit\ pavilion|curling\ voucher\ benefits\ pavilion|curling\ voucher\ benefit\ terrace|curling\ voucher\ benefits\ terrace|curling\ voucher\ benefit\ balcony|curling\ voucher\ benefits\ balcony|curling\ voucher\ benefit\ deck|curling\ voucher\ benefits\ deck|curling\ voucher\ benefit\ patio|curling\ voucher\ benefits\ patio|curling\ voucher\ benefit\ \$4500|curling\ voucher\ benefits\ \$4500|curling\ voucher\ benefit\ worth\ \$4500|curling\ voucher\ benefits\ worth\ \$4500|curling\ voucher\ benefit\ up\ to\ \$4500|curling\ voucher\ benefits\ up\ to\ \$4500|curling\ voucher\ benefit\ \$825|curling\ voucher\ benefits\ \$825|curling\ voucher\ benefit\ \$875|curling\ voucher\ benefits\ \$875|curling\ voucher\ benefit\ each\ quarter|curling\ voucher\ benefits\ each\ quarter|curling\ voucher\ benefit\ per\ quarter|curling\ voucher\ benefits\ per\ quarter|curling\ voucher\ benefit\ every\ semester|curling\ voucher\ benefits\ every\ semester|curling\ voucher\ benefit\ each\ semester|curling\ voucher\ benefits\ each\ semester|curling\ voucher\ benefit\ per\ semester|curling\ voucher\ benefits\ per\ semester|curling\ voucher\ benefit\ every\ trimester|curling\ voucher\ benefits\ every\ trimester|curling\ voucher\ benefit\^|curling\ voucher\ benefits\^|curling\ voucher\ benefit\#|curling\ voucher\ benefits\#|curling\ voucher\ benefit@|curling\ voucher\ benefits@|•curling\ voucher\ benefit|•curling\ voucher\ benefits|\*\ curling\ voucher\ benefit|\*\ curling\ voucher\ benefits|>\ curling\ voucher\ benefit|>\ curling\ voucher\ benefits|—\ curling\ voucher\ benefit|—\ curling\ voucher\ benefits|–\ curling\ voucher\ benefit|–\ curling\ voucher\ benefits|enjoy\ curling\ voucher\ benefit|enjoy\ curling\ voucher\ benefits|enjoy\ curling\ voucher\ benefit\ program|enjoy\ curling\ voucher\ benefits\ program|get\ curling\ voucher\ benefit|get\ curling\ voucher\ benefits|get\ curling\ voucher\ benefit\ program|get\ curling\ voucher\ benefits\ program|receive\ curling\ voucher\ benefit|receive\ curling\ voucher\ benefits|receive\ curling\ voucher\ benefit\ program|receive\ curling\ voucher\ benefits\ program|offering\ curling\ voucher\ benefit|offering\ curling\ voucher\ benefits|offering\ curling\ voucher\ benefit\ program|offering\ curling\ voucher\ benefits\ program|providing\ curling\ voucher\ benefit|providing\ curling\ voucher\ benefits|providing\ curling\ voucher\ benefit\ program|providing\ curling\ voucher\ benefits\ program|featuring\ curling\ voucher\ benefit|featuring\ curling\ voucher\ benefits|featuring\ curling\ voucher\ benefit\ program|featuring\ curling\ voucher\ benefits\ program|curling\ voucher\ benefit\ \&\ rewards|curling\ voucher\ benefits\ \&\ rewards|curling\ voucher\ benefit\ \+\ rewards|curling\ voucher\ benefits\ \+\ rewards|curling\ voucher\ benefit\ \&\ savings|curling\ voucher\ benefits\ \&\ savings|curling\ voucher\ benefit\ \+\ savings|curling\ voucher\ benefits\ \+\ savings|curling\ voucher\ benefit\ \&\ discounts|curling\ voucher\ benefits\ \&\ discounts|curling\ voucher\ benefit\ \+\ discounts|curling\ voucher\ benefits\ \+\ discounts|‹curling\ voucher\ benefit›|‹curling\ voucher\ benefits›|„curling\ voucher\ benefit“|„curling\ voucher\ benefits“|〈curling\ voucher\ benefit〉|〈curling\ voucher\ benefits〉|​curling\ voucher\ benefit|​curling\ voucher\ benefits|curling\ voucher\ benefit​|curling\ voucher\ benefits​|⁠curling\ voucher\ benefit|⁠curling\ voucher\ benefits|curling\ voucher\ benefit⁠|curling\ voucher\ benefits⁠|﻿curling\ voucher\ benefit|﻿curling\ voucher\ benefits|curling\ voucher\ benefit﻿|curling\ voucher\ benefits﻿|great\ curling\ voucher\ benefit|great\ curling\ voucher\ benefits|great\ curling\ voucher\ benefit\ program|discounted\ curling\ voucher\ benefit|discounted\ curling\ voucher\ benefits|discounted\ curling\ voucher\ benefit\ program|employer\-paid\ curling\ voucher\ benefit|employer\-paid\ curling\ voucher\ benefits|employer\-paid\ curling\ voucher\ benefit\ program|company\-paid\ curling\ voucher\ benefit|company\-paid\ curling\ voucher\ benefits|company\-paid\ curling\ voucher\ benefit\ program|exclusive\ curling\ voucher\ benefit|exclusive\ curling\ voucher\ benefits|exclusive\ curling\ voucher\ benefit\ program|premium\ curling\ voucher\ benefit|premium\ curling\ voucher\ benefits|premium\ curling\ voucher\ benefit\ program|curling\ voucher\ benefit\ after\ probation|curling\ voucher\ benefits\ after\ probation|curling\ voucher\ benefit\ for\ part\-time\ employees|curling\ voucher\ benefits\ for\ part\-time\ employees|curling\ voucher\ benefit\ for\ full\-time\ employees|curling\ voucher\ benefits\ for\ full\-time\ employees|curling\ voucher\ benefit\?\?|curling\ voucher\ benefits\?\?|curling\ voucher\ benefits!\?|curling\ voucher\ benefit\ for\ customers|curling\ voucher\ benefits\ for\ customers|curling\ voucher\ benefit\ for\ clients|curling\ voucher\ benefits\ for\ clients|curling\ voucher\ benefits\ for\ members|curling\ voucher\ benefit\ for\ subscribers|curling\ voucher\ benefits\ for\ subscribers|curling\ voucher\ benefit\ for\ patrons|curling\ voucher\ benefits\ for\ patrons|curling\ voucher\ benefit\ for\ shoppers|curling\ voucher\ benefits\ for\ shoppers|curling\ voucher\ benefit\ for\ buyers|curling\ voucher\ benefits\ for\ buyers|curling\ voucher\ benefit\ for\ users|curling\ voucher\ benefits\ for\ users|curling\ voucher\ benefit\ studio|curling\ voucher\ benefits\ studio|curling\ voucher\ benefit\ gymnasium|curling\ voucher\ benefits\ gymnasium|curling\ voucher\ benefit\ courtyard|curling\ voucher\ benefits\ courtyard|curling\ voucher\ benefit\ garden|curling\ voucher\ benefits\ garden|curling\ voucher\ benefit\ rooftop|curling\ voucher\ benefits\ rooftop|curling\ voucher\ benefit\ clubhouse|curling\ voucher\ benefits\ clubhouse|curling\ voucher\ benefit\ lodge|curling\ voucher\ benefits\ lodge|curling\ voucher\ benefit\ resort|curling\ voucher\ benefits\ resort|curling\ voucher\ benefit\ \$5000|curling\ voucher\ benefits\ \$5000|curling\ voucher\ benefit\ worth\ \$5000|curling\ voucher\ benefits\ worth\ \$5000|curling\ voucher\ benefit\ up\ to\ \$5000|curling\ voucher\ benefits\ up\ to\ \$5000|curling\ voucher\ benefit\ \$925|curling\ voucher\ benefits\ \$925|curling\ voucher\ benefit\ \$975|curling\ voucher\ benefits\ \$975|curling\ voucher\ benefit\ per\ annum|curling\ voucher\ benefits\ per\ annum|curling\ voucher\ benefit\ each\ trimester|curling\ voucher\ benefits\ each\ trimester|curling\ voucher\ benefit\ per\ trimester|curling\ voucher\ benefits\ per\ trimester|curling\ voucher\ benefit\ every\ academic\ year|curling\ voucher\ benefits\ every\ academic\ year|curling\ voucher\ benefit\ each\ academic\ year|curling\ voucher\ benefits\ each\ academic\ year|claim\ curling\ voucher\ benefit|claim\ curling\ voucher\ benefits|redeem\ curling\ voucher\ benefit|redeem\ curling\ voucher\ benefits|unlock\ curling\ voucher\ benefit|unlock\ curling\ voucher\ benefits|access\ curling\ voucher\ benefit|access\ curling\ voucher\ benefits|explore\ curling\ voucher\ benefit|explore\ curling\ voucher\ benefits|discover\ curling\ voucher\ benefit|discover\ curling\ voucher\ benefits|curling\ voucher\ benefit\ \&\ bonuses|curling\ voucher\ benefits\ \&\ bonuses|curling\ voucher\ benefit\ \+\ bonuses|curling\ voucher\ benefits\ \+\ bonuses|curling\ voucher\ benefit\ \&\ offers|curling\ voucher\ benefits\ \&\ offers|curling\ voucher\ benefit\ \+\ offers|curling\ voucher\ benefits\ \+\ offers|curling\ voucher\ benefit\ \&\ deals|curling\ voucher\ benefits\ \&\ deals|curling\ voucher\ benefit\ \+\ deals|curling\ voucher\ benefits\ \+\ deals|《curling\ voucher\ benefit》|《curling\ voucher\ benefits》|「curling\ voucher\ benefit」|「curling\ voucher\ benefits」|【curling\ voucher\ benefit】|【curling\ voucher\ benefits】|curling\ voucher\ benefit%|curling\ voucher\ benefits%|curling\ voucher\ benefit\ worth\ \$5001|curling\ voucher\ benefits\ worth\ \$5001|curling\ voucher\ benefit\ worth\ \$5002|redeem\ curling\ voucher\ benefit\ program|redeem\ curling\ voucher\ benefits\ program|redeem\ curling\ voucher\ benefit\ plan|curling\ voucher\ benefit\ program\ worth\ \$580|curling\ voucher\ benefits\ program\ worth\ \$580|curling\ voucher\ benefit\ plan\ worth\ \$580|festive\ curling\ voucher\ benefit|festive\ curling\ voucher\ benefits|festive\ curling\ voucher\ benefit\ program|curling\ voucher\ benefit\ opt\-in|curling\ voucher\ benefits\ opt\-in|curling\ voucher\ benefit\ opt\ in|curling\ voucher\ benefit\ subject\ to\ policy|curling\ voucher\ benefits\ subject\ to\ policy|curling\ voucher\ benefit\ \$999|curling\ voucher\ benefits\ \$999|curling\ voucher\ benefit\ worth\ \$999|the\ curling\ voucher\ benefit\ provided|the\ curling\ voucher\ benefits\ provided|claim\ curling\ voucher\ benefit\ program|curling\ voucher\ benefit\ program\ \$580|curling\ voucher\ benefit\ worth\ \$5001\.|curling\ voucher\ benefit\ for\ gig\-workers|curling\ voucher\ benefit\ for\ shift\-workers|curling\ voucher\ benefit\ program\ onsite|curling\ voucher\ benefits\ program\ onsite|curling\ voucher\ benefit\ plan\ onsite|curling\ voucher\ benefit\ package\ onsite|curling\ voucher\ benefit\ program\ on\-site|curling\ voucher\ benefits\ program\ on\-site|curling\ voucher\ benefit\ worth\ \$5003|curling\ voucher\ benefits\ worth\ \$5003|curling\ voucher\ benefit\ worth\ \$5004|curling\ voucher\ benefit\ worth\ having|curling\ voucher\ benefits\ worth\ having|curling\ voucher\ benefit—included|curling\ voucher\ benefits—included|curling\ voucher\ benefit\ \-\ program|curling\ voucher\ benefits\ \-\ program|curling\ voucher\ benefit\ —\ program|curling\ voucher\ benefits\ —\ program|curling\ voucher\ benefit\ \-\ plan|curling\ voucher\ benefit\ —\ plan|curling\ voucher\ benefit\ \-\ package|curling\ voucher\ benefit\ —\ included|curling\ ﻿voucher\ benefit|curling\ ﻿\ voucher\ benefit|curling\ voucher\ ﻿benefit|curling\ voucher\ ﻿\ benefits|curling\ voucher\ benefit﻿program|curling\ voucher\ benefits﻿program|curling\ voucher\ benefit​program|curling\ voucher\ benefit\ ​program|curling\ voucher\ benefit\ worth\ \$5003\.|curling\ voucher\ benefit\ program\ worth\ \$581|redeem\ curling\ voucher\ benefit\ package|claim\ curling\ voucher\ benefit\ plan|curling\ voucher\ benefit\ program\ hybrid|curling\ voucher\ benefit\ plan\ hybrid|curling\ voucher\ benefit\ worth\ \$5005|curling\ voucher\ benefits\ worth\ \$5005|curling\ voucher\ benefit\ worth\ \$5006|curling\ voucher\ benefit\ worth\ claiming|curling\ voucher\ benefits\ worth\ claiming|curling\ voucher\ benefit–included|curling\ voucher\ benefits–included|curling\ voucher\ benefit\ \-\ scheme|curling\ voucher\ benefit\ —\ scheme|curling\ voucher\ benefit\ \-\ policy|curling\ voucher\ benefit﻿plan|curling\ voucher\ benefits﻿plan|curling\ voucher\ benefit​plan|curling\ voucher\ benefit\ ​plan|curling\ voucher\ ﻿benefits|curling\ voucher\ benefit\ ﻿program|curling\ voucher\ benefits\ ﻿\ program|redeem\ curling\ voucher\ benefit\ scheme|claim\ curling\ voucher\ benefit\ package|curling\ voucher\ benefit\ program\ worth\ \$582|curling\ voucher\ benefit\ plan\ worth\ \$582|curling\ voucher\ benefit\ package\ hybrid|curling\ voucher\ benefits\ program\ hybrid|curling\ voucher\ benefit\ worth\ \$5005\.|curling\ voucher\ benefit\ worth\ \$5007|curling\ voucher\ benefits\ worth\ \$5007|curling\ voucher\ benefit\ worth\ \$5008|curling\ voucher\ benefit\ worth\ redeeming|curling\ voucher\ benefits\ worth\ redeeming|curling\ voucher\ benefit–scheme|curling\ voucher\ benefits–scheme|curling\ voucher\ benefit\ \-\ offer|curling\ voucher\ benefit\ —\ offer|curling\ voucher\ benefit\ \-\ perk|curling\ voucher\ benefit\ —\ perk|curling\ voucher\ benefit﻿package|curling\ voucher\ benefits﻿package|curling\ voucher\ benefit​package|curling\ voucher\ benefit\ ​package|curling\ voucher\ benefit\ ﻿package|curling\ voucher\ benefits\ ﻿\ package|redeem\ curling\ voucher\ benefits\ scheme|claim\ curling\ voucher\ benefits\ package|curling\ voucher\ benefit\ package\ worth\ \$583|curling\ voucher\ benefit\ scheme\ worth\ \$583|curling\ voucher\ benefit\ for\ temporary\ workers|curling\ voucher\ benefits\ for\ temporary\ workers|curling\ voucher\ benefit\ scheme\ hybrid|curling\ voucher\ benefits\ package\ hybrid|curling\ voucher\ benefit\ worth\ \$5007\.|curling\ voucher\ benefit\ worth\ \$5009|curling\ voucher\ benefits\ worth\ \$5009|curling\ voucher\ benefit\ worth\ \$5010|curling\ voucher\ benefit\ worth\ taking|curling\ voucher\ benefits\ worth\ taking|curling\ voucher\ benefit–offer|curling\ voucher\ benefits–offer|curling\ voucher\ benefit\ \-\ bonus|curling\ voucher\ benefit\ —\ bonus|curling\ voucher\ benefit\ \-\ reward|curling\ voucher\ benefit\ —\ reward|curling\ voucher\ benefit﻿scheme|curling\ voucher\ benefits﻿scheme|curling\ voucher\ benefit​scheme|curling\ voucher\ benefit\ ​scheme|curling\ voucher\ benefit\ ﻿scheme|curling\ voucher\ benefits\ ﻿\ scheme|redeem\ curling\ voucher\ benefits\ plan|claim\ curling\ voucher\ benefits\ scheme|curling\ voucher\ benefit\ plan\ worth\ \$584|curling\ voucher\ benefit\ program\ worth\ \$584|curling\ voucher\ benefit\ for\ casual\ workers|curling\ voucher\ benefits\ for\ casual\ workers|curling\ voucher\ benefit\ policy\ hybrid|curling\ voucher\ benefits\ scheme\ hybrid|curling\ voucher\ benefit\ worth\ \$5009\.|curling\ voucher\ benefit\ worth\ \$5011|curling\ voucher\ benefits\ worth\ \$5011|curling\ voucher\ benefit\ worth\ \$5012|curling\ voucher\ benefit\ worth\ using|curling\ voucher\ benefits\ worth\ using|curling\ voucher\ benefit–perk|curling\ voucher\ benefits–perk|curling\ voucher\ benefit\ \-\ gift|curling\ voucher\ benefit\ —\ gift|curling\ voucher\ benefit\ \-\ grant|curling\ voucher\ benefit\ —\ grant|curling\ voucher\ benefit﻿policy|curling\ voucher\ benefits﻿policy|curling\ voucher\ benefit​policy|curling\ voucher\ benefit\ ​policy|curling\ voucher\ benefit\ ﻿policy|curling\ voucher\ benefits\ ﻿\ policy|redeem\ curling\ voucher\ benefits\ package|claim\ curling\ voucher\ benefits\ plan|curling\ voucher\ benefit\ scheme\ worth\ \$585|curling\ voucher\ benefit\ package\ worth\ \$585|curling\ voucher\ benefit\ for\ agency\ workers|curling\ voucher\ benefits\ for\ agency\ workers|curling\ voucher\ benefit\ offer\ hybrid|curling\ voucher\ benefits\ policy\ hybrid|curling\ voucher\ benefit\ worth\ \$5011\.|curling\ voucher\ benefit\ worth\ \$5013|curling\ voucher\ benefits\ worth\ \$5013|curling\ voucher\ benefit\ worth\ \$5014|curling\ voucher\ benefit\ worth\ keeping|curling\ voucher\ benefits\ worth\ keeping|curling\ voucher\ benefit–reward|curling\ voucher\ benefits–reward|curling\ voucher\ benefit\ \-\ award|curling\ voucher\ benefit\ —\ award|curling\ voucher\ benefit\ \-\ prize|curling\ voucher\ benefit\ —\ prize|curling\ voucher\ benefit﻿offer|curling\ voucher\ benefits﻿offer|curling\ voucher\ benefit​offer|curling\ voucher\ benefit\ ​offer|curling\ voucher\ benefit\ ﻿offer|curling\ voucher\ benefits\ ﻿\ offer|redeem\ curling\ voucher\ benefit\ policy|claim\ curling\ voucher\ benefit\ offer|curling\ voucher\ benefit\ policy\ worth\ \$586|curling\ voucher\ benefit\ offer\ worth\ \$586|curling\ voucher\ benefit\ for\ freelance\ workers|curling\ voucher\ benefits\ for\ freelance\ workers|curling\ voucher\ benefit\ bonus\ hybrid|curling\ voucher\ benefits\ reward\ hybrid|curling\ voucher\ benefit\ worth\ \$5013\.|curling\ voucher\ benefit\ worth\ \$5015|curling\ voucher\ benefits\ worth\ \$5015|curling\ voucher\ benefit\ worth\ \$5016|curling\ voucher\ benefit\ worth\ retaining|curling\ voucher\ benefits\ worth\ retaining|curling\ voucher\ benefit–award|curling\ voucher\ benefits–award|curling\ voucher\ benefit\ \-\ stipend|curling\ voucher\ benefit\ —\ stipend|curling\ voucher\ benefit\ \-\ allowance|curling\ voucher\ benefit\ —\ allowance|curling\ voucher\ benefit﻿bonus|curling\ voucher\ benefits﻿bonus|curling\ voucher\ benefit​bonus|curling\ voucher\ benefit\ ​bonus|curling\ voucher\ benefit\ ﻿bonus|curling\ voucher\ benefits\ ﻿\ bonus|redeem\ curling\ voucher\ benefit\ bonus|claim\ curling\ voucher\ benefit\ voucher|curling\ voucher\ benefit\ bonus\ worth\ \$587|curling\ voucher\ benefit\ voucher\ worth\ \$587|curling\ voucher\ benefit\ for\ salaried\ workers|curling\ voucher\ benefits\ for\ salaried\ workers|curling\ voucher\ benefit\ voucher\ hybrid|curling\ voucher\ benefits\ bonus\ hybrid|curling\ voucher\ benefit\ worth\ \$5015\.|curling\ voucher\ benefit\ worth\ \$5017|curling\ voucher\ benefits\ worth\ \$5017|curling\ voucher\ benefit\ worth\ \$5018|curling\ voucher\ benefit\ worth\ collecting|curling\ voucher\ benefits\ worth\ collecting|curling\ voucher\ benefit–prize|curling\ voucher\ benefits–prize|curling\ voucher\ benefit\ \-\ voucher|curling\ voucher\ benefit\ —\ voucher|curling\ voucher\ benefit\ \-\ ticket|curling\ voucher\ benefit\ —\ ticket|curling\ voucher\ benefit﻿voucher|curling\ voucher\ benefits﻿voucher|curling\ voucher\ benefit​voucher|curling\ voucher\ benefit\ ​voucher|curling\ voucher\ benefit\ ﻿voucher|curling\ voucher\ benefits\ ﻿\ voucher|redeem\ curling\ voucher\ benefit\ voucher|claim\ curling\ voucher\ benefit\ ticket|curling\ voucher\ benefit\ voucher\ worth\ \$588|curling\ voucher\ benefit\ ticket\ worth\ \$588|curling\ voucher\ benefit\ ticket\ hybrid|curling\ voucher\ benefits\ voucher\ hybrid|curling\ voucher\ benefit\ worth\ \$5017\.|curling\ voucher\ benefit\ worth\ \$5019|curling\ voucher\ benefits\ worth\ \$5019|curling\ voucher\ benefit\ worth\ \$5020|curling\ voucher\ benefit\ worth\ gathering|curling\ voucher\ benefits\ worth\ gathering|curling\ voucher\ benefit–ticket|curling\ voucher\ benefits–ticket|curling\ voucher\ benefit\ \-\ pass|curling\ voucher\ benefit\ —\ pass|curling\ voucher\ benefit\ \-\ credit|curling\ voucher\ benefit\ —\ credit|curling\ voucher\ benefit﻿ticket|curling\ voucher\ benefits﻿ticket|curling\ voucher\ benefit​ticket|curling\ voucher\ benefit\ ​ticket|curling\ voucher\ benefit\ ﻿ticket|curling\ voucher\ benefits\ ﻿\ ticket|redeem\ curling\ voucher\ benefit\ ticket|claim\ curling\ voucher\ benefit\ pass|curling\ voucher\ benefit\ pass\ worth\ \$589|curling\ voucher\ benefit\ credit\ worth\ \$589|curling\ voucher\ benefit\ pass\ hybrid|curling\ voucher\ benefits\ ticket\ hybrid|curling\ voucher\ benefit\ worth\ \$5019\.|curling\ voucher\ benefit\ worth\ \$5021|curling\ voucher\ benefits\ worth\ \$5021|curling\ voucher\ benefit\ worth\ \$5022|curling\ voucher\ benefit\ worth\ harvesting|curling\ voucher\ benefits\ worth\ harvesting|curling\ voucher\ benefit–pass|curling\ voucher\ benefits–pass|curling\ voucher\ benefit\ \-\ rental|curling\ voucher\ benefit\ —\ rental|curling\ voucher\ benefit﻿pass|curling\ voucher\ benefits﻿pass|curling\ voucher\ benefit​pass|curling\ voucher\ benefit\ ​pass|curling\ voucher\ benefit\ ﻿pass|curling\ voucher\ benefits\ ﻿\ pass|redeem\ curling\ voucher\ benefit\ pass|claim\ curling\ voucher\ benefit\ allowance|curling\ voucher\ benefit\ allowance\ worth\ \$590|curling\ voucher\ benefit\ rental\ worth\ \$590|curling\ voucher\ benefit\ for\ permanent\ workers|curling\ voucher\ benefits\ for\ permanent\ workers|curling\ voucher\ benefit\ allowance\ hybrid|curling\ voucher\ benefits\ pass\ hybrid|curling\ voucher\ benefit\ worth\ \$5021\.|curling\ voucher\ benefit\ worth\ \$5023|curling\ voucher\ benefits\ worth\ \$5023|curling\ voucher\ benefit\ worth\ \$5024|curling\ voucher\ benefit\ worth\ storing|curling\ voucher\ benefits\ worth\ storing|curling\ voucher\ benefit–rental|curling\ voucher\ benefits–rental|curling\ voucher\ benefit\ \-\ lease|curling\ voucher\ benefit\ —\ lease|curling\ voucher\ benefit\ \-\ hire|curling\ voucher\ benefit\ —\ hire|curling\ voucher\ benefit﻿rental|curling\ voucher\ benefits﻿rental|curling\ voucher\ benefit​rental|curling\ voucher\ benefit\ ​rental|curling\ voucher\ benefit\ ﻿rental|curling\ voucher\ benefits\ ﻿\ rental|redeem\ curling\ voucher\ benefit\ rental|claim\ curling\ voucher\ benefit\ lease|curling\ voucher\ benefit\ lease\ worth\ \$591|curling\ voucher\ benefit\ hire\ worth\ \$591|curling\ voucher\ benefit\ for\ union\ workers|curling\ voucher\ benefits\ for\ union\ workers|curling\ voucher\ benefit\ lease\ hybrid|curling\ voucher\ benefits\ rental\ hybrid|curling\ voucher\ benefit\ worth\ \$5023\.|curling\ voucher\ benefit\ worth\ \$5025|curling\ voucher\ benefits\ worth\ \$5025|curling\ voucher\ benefit\ worth\ \$5026|curling\ voucher\ benefit\ worth\ banking|curling\ voucher\ benefits\ worth\ banking|curling\ voucher\ benefit–lease|curling\ voucher\ benefits–lease|curling\ voucher\ benefit\ \-\ deposit|curling\ voucher\ benefit\ —\ deposit|curling\ voucher\ benefit\ \-\ subsidy|curling\ voucher\ benefit\ —\ subsidy|curling\ voucher\ benefit﻿lease|curling\ voucher\ benefits﻿lease|curling\ voucher\ benefit​lease|curling\ voucher\ benefit\ ​lease|curling\ voucher\ benefit\ ﻿lease|curling\ voucher\ benefits\ ﻿\ lease|redeem\ curling\ voucher\ benefit\ lease|claim\ curling\ voucher\ benefit\ deposit|curling\ voucher\ benefit\ deposit\ worth\ \$592|curling\ voucher\ benefit\ subsidy\ worth\ \$592|curling\ voucher\ benefit\ for\ night\ workers|curling\ voucher\ benefits\ for\ night\ workers|curling\ voucher\ benefit\ deposit\ hybrid|curling\ voucher\ benefits\ lease\ hybrid|curling\ voucher\ benefit\ worth\ \$5025\.|curling\ voucher\ benefit\ worth\ \$5027|curling\ voucher\ benefits\ worth\ \$5027|curling\ voucher\ benefit\ worth\ \$5028|curling\ voucher\ benefit\ worth\ saving|curling\ voucher\ benefits\ worth\ saving|curling\ voucher\ benefit–deposit|curling\ voucher\ benefits–deposit|curling\ voucher\ benefit﻿deposit|curling\ voucher\ benefits﻿deposit|curling\ voucher\ benefit​deposit|curling\ voucher\ benefit\ ​deposit|curling\ voucher\ benefit\ ﻿deposit|curling\ voucher\ benefits\ ﻿\ deposit|redeem\ curling\ voucher\ benefit\ deposit|curling\ voucher\ benefit\ lease\ worth\ \$593|curling\ voucher\ benefit\ credit\ worth\ \$593|curling\ voucher\ benefit\ for\ day\ workers|curling\ voucher\ benefits\ for\ day\ workers|curling\ voucher\ benefits\ deposit\ hybrid|curling\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
