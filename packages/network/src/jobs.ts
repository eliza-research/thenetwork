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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\ program|kanjam\ allowance\ provided\ benefit|kanjam\ allowance\ allowance\ benefit|kanjam\ allowance\ stipend\ benefit|kanjam\ allowance\ coverage\ benefit|kanjam\ allowance\ perk\ benefit\ program|kanjam\ allowance\ access\ benefit\ program|kanjam\ allowance\ benefit\ provided|employee\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ included|kanjam\ allowance\ benefit\ package|includes\ kanjam\ allowance\ benefit|free\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\-program|kanjam\-allowance\ benefit\-program|kanjam\ allowance\ benefit\ plan|kanjam\ allowance\ benefit\ offered|kanjam\ allowance\ benefits\ program|kanjam\ allowance\-benefit|kanjam\-allowance\ benefit|kanjam\-allowance\-benefit|kanjam\ allowance\-benefit\ program|kanjam\ allowance\ benefits\ package|employee\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefits\ included|kanjam\-allowance\ benefits|kanjam\ allowance\ benefits\ plan|kanjam\ allowance\ benefits\ offered|includes\ kanjam\ allowance\ benefits|free\ kanjam\ allowance\ benefits|a\ kanjam\ allowance\ benefit|the\ kanjam\ allowance\ benefit|\(kanjam\ allowance\ benefit\)|kanjam\ allowance\ benefit\?|kanjam\ allowance\ benefit:|kanjam–allowance\ benefit|a\ kanjam\ allowance\ benefits|the\ kanjam\ allowance\ benefits|free\ kanjam\ allowance\ benefits\ program|free\ kanjam\ allowance\ benefit\ program|kanjam\ allowance\ benefit\ available|kanjam\ allowance\ benefits\ available|our\ kanjam\ allowance\ benefit|with\ kanjam\ allowance\ benefit|kanjam\ allowance–benefit|kanjam\ allowance\ benefit\ for\ employees|kanjam\ allowance\ benefits\ for\ employees|kanjam\ allowance\ benefit\ for\ staff|kanjam\ allowance\ benefits\ for\ staff|kanjam\ allowance\ benefit\ for\ all\ staff|kanjam\ allowance\ benefits\ for\ all\ staff|kanjam—allowance\ benefit|kanjam\ allowance—benefit|kanjam—allowance\ benefits|kanjam\ allowance—benefits|kanjam–allowance\ benefits|kanjam\ allowance–benefits|kanjam\ allowance\-benefits|kanjam\-allowance\-benefits|kanjam\ allowance\-benefits\ program|kanjam\-allowance\ benefits\ program|kanjam\ allowance\ benefit\ for\ all\ employees|kanjam\ allowance\ benefits\ for\ all\ employees|kanjam\-allowance\ benefit\ program|kanjam\-allowance\ benefit\ plan|kanjam\-allowance\ benefits\ plan|kanjam\ allowance\ benefit\ programs|kanjam\ allowance\ benefits\ programs|kanjam\ allowance\ benefits\-program|kanjam–allowance\ benefit\ program|kanjam—allowance\ benefit\ program|a\ kanjam\ allowance\ benefit\ program|the\ kanjam\ allowance\ benefit\ program|a\ kanjam\ allowance\ benefits\ program|kanjam–allowance–benefit|kanjam–allowance–benefits|kanjam—allowance—benefit|kanjam\ allowance\ benefit\ for\ team|kanjam\ allowance\ benefits\ for\ team|kanjam\ allowance\ benefit\ for\ the\ team|kanjam\ allowance\ benefits\ for\ the\ team|including\ kanjam\ allowance\ benefit|including\ kanjam\ allowance\ benefits|includes\ a\ kanjam\ allowance\ benefit|includes\ the\ kanjam\ allowance\ benefit|including\ a\ kanjam\ allowance\ benefit|including\ the\ kanjam\ allowance\ benefit|your\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\ packages|kanjam\ allowance\ benefit\ plans|kanjam\ allowance\ benefits\ packages|kanjam\ allowance\ benefits\ plans|kanjam\ allowance\ benefit\ for\ everyone|kanjam\ allowance\ benefits\ for\ everyone|kanjam\ allowance\ benefit\ for\ members|kanjam\ allowance\ benefit\ for\ workers|kanjam—allowance—benefits|kanjam\ allowance\ benefit\ for\ colleagues|kanjam\ allowance\ benefits\ for\ colleagues|kanjam\ allowance\ benefit\ for\ teammates|kanjam\ allowance\ benefits\ for\ teammates|kanjam\ allowance\ benefits\ for\ workers|kanjam\ allowance\ benefit\ for\ all\ workers|kanjam\ allowance\ benefit\ for\ personnel|kanjam\ allowance\ benefits\ for\ personnel|kanjam\ allowance\ benefit\ for\ all\ members|kanjam\ allowance\ benefit\ program\ for\ employees|kanjam\ allowance\ benefits\ program\ for\ employees|kanjam\ allowance\ benefit\ plan\ for\ staff|kanjam\ allowance\ benefits\ plan\ for\ staff|kanjam\ allowance\ benefit\ program\ for\ staff|kanjam\ allowance\ benefit\ plan\ for\ employees|kanjam\ allowance\ benefits\ program\ for\ staff|kanjam\ allowance\ benefits\ plan\ for\ employees|kanjam\ allowance\ benefit\ for\ our\ staff|kanjam\ allowance\ benefits\ for\ our\ staff|kanjam\ allowance\ benefit\ for\ our\ team|kanjam\ allowance\ benefits\ for\ our\ team|kanjam\ allowance\ benefit\ for\ our\ employees|employee\ kanjam\ allowance\ benefit\ program|employee\ kanjam\ allowance\ benefits\ program|employee\ kanjam\ allowance\ benefit\ plan|employees\ kanjam\ allowance\ benefit\ program|staff\ kanjam\ allowance\ benefit\ program|monthly\ kanjam\ allowance\ benefit|monthly\ kanjam\ allowance\ benefits|monthly\ kanjam\ allowance\ benefit\ program|monthly\ kanjam\ allowance\ benefits\ program|monthly\ kanjam\ allowance\ benefit\ plan|monthly\ kanjam\ allowance\ benefits\ plan|free\ kanjam\ allowance\ benefit\ plan|free\ kanjam\ allowance\ benefits\ plan|kanjam\ allowance\ benefit\ plan\ provided|kanjam\ allowance\ benefits\ plan\ provided|kanjam\ allowance\ benefit\ program\ provided|kanjam\ allowance\ benefit\ package\ provided|our\ kanjam\ allowance\ benefits|kanjam\-allowance\ benefit\ for\ staff|kanjam\-allowance\ benefits\ for\ staff|kanjam\-allowance\ benefit\ for\ employees|kanjam\-allowance\ benefit\ for\ team|kanjam\-allowance\ benefit\ for\ all\ employees|kanjam\-allowance\ benefit\ for\ all\ staff|kanjam\ allowance\ benefit\ for\ contractors|kanjam\ allowance\ benefits\ for\ contractors|kanjam\ allowance\ benefit\ scheme|kanjam\ allowance\ benefits\ scheme|a\ kanjam\-allowance\-benefit|a\ kanjam\-allowance\ benefit|a\ kanjam\ allowance\-benefit|the\ kanjam\-allowance\-benefit|the\ kanjam\-allowance\ benefits|the\ kanjam\ allowance\-benefits|the\ kanjam\-allowance\-benefits|kanjam\-allowance\ benefits\ programs|kanjam\-allowance\-benefits\ programs|kanjam\ allowance\-benefits\ programs|annual\ kanjam\ allowance\ benefit|annual\ kanjam\ allowance\ benefits|annual\ kanjam\ allowance\ benefit\ program|annual\ kanjam\ allowance\ benefit\ plan|kanjam\ allowance\ benefit\ for\ interns|kanjam\ allowance\ benefits\ for\ interns|kanjam\ allowance\ benefit\ program\ for\ interns|generous\ kanjam\ allowance\ benefit|generous\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ for\ you|kanjam\ allowance\ benefits\ for\ you|with\ a\ kanjam\ allowance\ benefit|with\ a\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ program\ for\ team|kanjam\ allowance\ benefits\ program\ for\ team|kanjam\ allowance\ benefit\ plan\ for\ team|kanjam\ allowance\ benefits\ plan\ for\ team|kanjam\ allowance\ benefit\ program\ for\ the\ team|kanjam\ allowance\ benefit\ plan\ for\ the\ team|kanjam\ allowance\ benefit\ program\ for\ our\ team|kanjam\ allowance\ benefit\ plan\ for\ our\ team|kanjam\ allowance\ benefit\ package\ for\ team|kanjam\ allowance\ benefits\ package\ for\ team|kanjam\ allowance\ benefit\ programs\ for\ team|kanjam\ allowance\ benefit\ plans\ for\ team|kanjam\ allowance\ benefit\ for\ new\ hires|kanjam\ allowance\ benefits\ for\ new\ hires|kanjam\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ kanjam\ allowance\ benefit|quarterly\ kanjam\ allowance\ benefits|quarterly\ kanjam\ allowance\ benefit\ program|quarterly\ kanjam\ allowance\ benefit\ plan|kanjam\ allowances\ benefit|kanjam\ allowances\ benefits|kanjam\ allowance\ benefit\ monthly|kanjam\ allowance\ benefits\ monthly|wellness\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\.\.\.|kanjam\ allowance\ benefit\ program\ for\ all\ employees|kanjam\ allowance\ benefit\ plan\ for\ all\ staff|kanjam\ allowance\ benefit\ package\ for\ employees|kanjam\ allowance\ benefit\ program\ for\ contractors|kanjam\ allowance\ benefit\ scheme\ for\ employees|kanjam\ allowance\ benefit\ for\ all\ team\ members|kanjam\ allowance\ benefit\ available\ for\ employees|kanjam\ allowance\ benefit\ included\ for\ staff|kanjam\ allowance\ benefit\ stipend|kanjam\ allowance\ benefit\ of\ \$100|kanjam\ allowance\ benefits\ program\ for\ all\ employees|kanjam\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ kanjam\ allowance\ benefit|free\ monthly\ kanjam\ allowance\ benefits|monthly\ free\ kanjam\ allowance\ benefit|free\ weekly\ kanjam\ allowance\ benefit|free\ annual\ kanjam\ allowance\ benefit|free\ quarterly\ kanjam\ allowance\ benefit|weekly\ kanjam\ allowance\ benefit|weekly\ kanjam\ allowance\ benefits|daily\ kanjam\ allowance\ benefit|daily\ kanjam\ allowance\ benefits|generous\ kanjam\ allowance\ benefit\ program|generous\ kanjam\ allowance\ benefits\ program|generous\ kanjam\ allowance\ benefit\ plan|generous\ kanjam\ allowance\ benefit\ package|monthly\ kanjam\ allowance\ benefit\ package|monthly\ kanjam\ allowance\ benefits\ package|annual\ kanjam\ allowance\ benefit\ package|quarterly\ kanjam\ allowance\ benefit\ package|weekly\ kanjam\ allowance\ benefit\ package|monthly\ kanjam\ allowance\ stipend\ benefit|kanjam\ allowance\ benefit\ entitlement|kanjam\ allowance\ benefits\ entitlement|kanjam\ allowance\ benefit\ offer|kanjam\ allowance\ benefits\ offer|kanjam\ allowance\ benefit\ perk|kanjam\ allowance\ benefits\ perk|kanjam\ allowance\ benefit\ available\ for\ staff|kanjam\ allowance\ benefit\ \(included\)|kanjam\ allowance\ benefits\ \(included\)|free\ kanjam\ allowance\ benefit\ for\ staff|free\ kanjam\ allowance\ benefits\ for\ staff|free\ kanjam\ allowance\ benefit\ for\ employees|free\ kanjam\ allowance\ benefits\ for\ employees|free\ kanjam\ allowance\ benefit\ for\ team|free\ kanjam\ allowance\ benefit\ for\ all\ staff|free\ kanjam\ allowance\ benefit\ for\ our\ staff|free\ kanjam\ allowance\ benefit\ for\ our\ team|our\ kanjam\ allowance\ benefit\ program|our\ kanjam\ allowance\ benefits\ program|our\ kanjam\ allowance\ benefit\ plan|our\ kanjam\ allowance\ benefits\ plan|our\ kanjam\ allowance\ benefit\ package|our\ kanjam\ allowance\ benefits\ package|your\ kanjam\ allowance\ benefit\ program|your\ kanjam\ allowance\ benefit\ plan|kanjam\ allowance\ benefit\ for\ remote\ staff|kanjam\ allowance\ benefits\ for\ remote\ staff|kanjam\ allowance\ benefit\ for\ remote\ employees|kanjam\ allowance\ benefits\ for\ remote\ employees|kanjam\ allowance\ benefit\ for\ remote\ team|kanjam\ allowance\ benefit\ for\ remote\ workers|kanjam\ allowance\ benefit\ for\ remote\ team\ members|remote\ kanjam\ allowance\ benefit|remote\ kanjam\ allowance\ benefits|remote\ kanjam\ allowance\ benefit\ program|kanjam\ allowance\ benefit\ for\ hybrid\ staff|kanjam\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\ for\ on\-site\ staff|staff\ kanjam\ allowance\ benefit|staff\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ schemes|kanjam\ allowance\ benefits\ schemes|kanjam\ allowance\ benefit\ of\ \$50|kanjam\ allowance\ benefits\ of\ \$50|kanjam\ allowance\ benefit\ of\ \$25|kanjam\ allowance\ benefit\ of\ \$200|monthly\ free\ kanjam\ allowance\ benefits|free\ monthly\ kanjam\ allowance\ benefit\ program|with\ kanjam\ allowance\ benefits|with\ the\ kanjam\ allowance\ benefit|with\ the\ kanjam\ allowance\ benefits|our\ kanjam\ allowance\ benefit\ for\ staff|our\ kanjam\ allowance\ benefits\ for\ staff|our\ kanjam\ allowance\ benefit\ for\ employees|our\ kanjam\ allowance\ benefit\ for\ team|your\ kanjam\ allowance\ benefit\ for\ staff|kanjam\ allowance\ benefits\ provided|kanjam\ allowance\ benefit\ provided\ for\ staff|weekly\ kanjam\ allowance\ benefit\ program|weekly\ kanjam\ allowance\ benefits\ program|weekly\ kanjam\ allowance\ benefit\ plan|daily\ kanjam\ allowance\ benefit\ program|kanjam\ allowance\ benefit\ for\ part\-timers|kanjam\ allowance\ benefits\ for\ part\-timers|kanjam\ allowance\ benefit\ for\ part\-time\ staff|kanjam\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ kanjam\ allowance\ benefit|complimentary\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ for\ vendors|kanjam\ allowance\ benefits\ for\ vendors|kanjam\ allowance\ benefit\ onsite|kanjam\ allowance\ benefits\ onsite|kanjam\ allowance\ benefit\ on\-site|kanjam\ allowance\ benefit\ for\ seasonal\ staff|kanjam\ allowance\ benefits\ for\ seasonal\ staff|kanjam\ allowance\ benefit\ for\ temporary\ staff|kanjam\ allowance\ benefits\ for\ temporary\ staff|kanjam\ allowance\ benefit\ for\ contract\ staff|kanjam\ allowance\ benefits\ for\ contract\ staff|kanjam\ allowance\ benefits\ for\ on\-site\ staff|kanjam\ allowance\ benefits\ for\ on\-site\ employees|kanjam\ allowance\ benefits\ for\ hybrid\ staff|kanjam\ allowance\ benefits\ for\ hybrid\ employees|kanjam\ allowance\ benefit\ for\ hybrid\ team|kanjam\ allowance\ benefits\ for\ hybrid\ team|kanjam\ allowance\ benefits\ for\ remote\ workers|kanjam\ allowance\ benefit\ for\ on\-site\ team|kanjam\ allowance\ benefits\ for\ on\-site\ team|kanjam\ allowance\ benefit\ for\ on\-site\ workers|kanjam\ allowance\ benefits\ for\ on\-site\ workers|kanjam\ allowance\ benefit\ included\ for\ everyone|kanjam\ allowance\ benefits\ included\ for\ everyone|kanjam\ allowance\ benefit\ \(free\)|kanjam\ allowance\ benefits\ \(free\)|kanjam\ allowance\ benefit\ for\ seasonal\ employees|kanjam\ allowance\ benefit\ for\ temporary\ employees|seasonal\ kanjam\ allowance\ benefit|temporary\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\ for\ seasonal\ workers|kanjam\ allowance\ benefits\ for\ seasonal\ workers|kanjam\ allowance\ benefit\ for\ contract\ workers|kanjam\ allowance\ benefits\ for\ contract\ workers|kanjam\ allowance\ benefit\ for\ hybrid\ workers|kanjam\ allowance\ benefits\ for\ hybrid\ workers|kanjam\ allowance\ benefits\ for\ all\ workers|kanjam\ allowance\ benefit\ options|kanjam\ allowance\ benefits\ options|kanjam\ allowance\ benefit\ option|kanjam\ allowance\ benefit\ for\ volunteers|kanjam\ allowance\ benefits\ for\ volunteers|kanjam\ allowance\ benefits\?|kanjam\ allowance\ benefits:|kanjam\ allowance\ benefits\.|kanjam\ allowance\ benefits!|kanjam\ allowance\ benefits\)|kanjam\ allowance\ benefit\ included\ for\ all|employees\ kanjam\ allowance\ benefit|employees\ kanjam\ allowance\ benefits|a\ kanjam\ allowance\ benefit\ for\ employees|a\ kanjam\ allowance\ benefit\ for\ staff|the\ kanjam\ allowance\ benefit\ for\ employees|the\ kanjam\ allowance\ benefit\ for\ staff|kanjam\ allowance\ benefit\ for\ the\ whole\ team|kanjam\ allowance\ benefits\ for\ the\ whole\ team|kanjam\ allowance\ benefit\ for\ everybody|kanjam\ allowance\ benefits\ for\ everybody|paid\ kanjam\ allowance\ benefit|paid\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ reimbursement|kanjam\ allowance\ benefits\ reimbursement|kanjam\ allowance\ benefit\ for\ new\ staff|kanjam\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ kanjam\ allowance\ benefit|includes\ generous\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\ for\ new\ employees|kanjam\ allowance\ benefits\ for\ new\ employees|kanjam\ allowance\ benefit\ for\ all|kanjam\ allowance\ benefits\ for\ all|kanjam\ allowance\ benefit\ for\ the\ staff|kanjam\ allowance\ benefits\ for\ the\ staff|kanjam\ allowance\ benefit\ for\ the\ employees|kanjam\ allowance\ benefits\ for\ the\ employees|kanjam\ allowance\ benefit\ for\ people|kanjam\ allowance\ benefits\ for\ people|kanjam\ allowance\ benefit\ for\ the\ office|kanjam\ allowance\ benefits\ for\ the\ office|offers\ kanjam\ allowance\ benefit|offers\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ at\ no\ cost|kanjam\ allowance\ benefits\ at\ no\ cost|kanjam\ allowance\ benefit\ annually|kanjam\ allowance\ benefits\ annually|kanjam\ allowance\ benefit\ yearly|kanjam\ allowance\ benefits\ yearly|kanjam\ allowance\ benefit\ for\ staff\ members|kanjam\ allowance\ benefits\ for\ staff\ members|kanjam\ allowance\ benefit\ of\ \$75|kanjam\ allowance\ benefit\ of\ \$150|kanjam\ allowance\ benefit\ of\ \$1000|yearly\ kanjam\ allowance\ benefit|yearly\ kanjam\ allowance\ benefits|we\ offer\ a\ kanjam\ allowance\ benefit|we\ offer\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\ applies|kanjam\ allowance\ benefits\ apply|kanjam\ allowance\ benefit\ eligibility|kanjam\ allowance\ benefits\ eligibility|kanjam\ allowance\ benefit\ for\ freelancers|kanjam\ allowance\ benefits\ for\ freelancers|kanjam\ allowance\ benefit\ for\ gig\ workers|kanjam\ allowance\ benefit\ for\ shift\ workers|kanjam\ allowance\ benefit\ for\ night\ staff|kanjam\ allowance\ benefit\ for\ weekend\ staff|kanjam\ allowance\ benefit\ for\ hourly\ staff|kanjam\ allowance\ benefit\ for\ managers|kanjam\ allowance\ benefit\ for\ directors|kanjam\ allowance\ benefit\ for\ drivers|kanjam\ allowance\ benefit\ for\ nurses|kanjam\ allowance\ benefit\ for\ trainees|kanjam\ allowance\ benefit\ for\ part\-time\ workers|kanjam\ allowance\ benefits\ for\ part\-time\ workers|kanjam\ allowance\ benefit\ for\ full\-time\ workers|kanjam\ allowance\ benefits\ for\ full\-time\ workers|kanjam\ allowance\ benefit\ for\ our\ contractors|kanjam\ allowance\ benefits\ for\ our\ contractors|kanjam\ allowance\ benefit\ of\ \$250|kanjam\ allowance\ benefit\ of\ \$300|kanjam\ allowance\ benefit\ worth\ \$100|kanjam\ allowance\ benefit\ worth\ \$500|kanjam\ allowance\ benefit\ up\ to\ \$100|kanjam\ allowance\ benefits\ up\ to\ \$100|kanjam\ allowance\ benefit\ \(monthly\)|kanjam\ allowance\ benefits\ \(monthly\)|kanjam\ allowance\ benefit\ \(remote\)|kanjam\ allowance\ benefit\ \(for\ employees\)|kanjam\ allowance\ benefit\ subsidy|kanjam\ allowance\ benefit\ discount|kanjam\ allowance\ benefit\ voucher|subsidized\ kanjam\ allowance\ benefit|subsidized\ kanjam\ allowance\ benefits|company\ kanjam\ allowance\ benefit|company\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ –\ program|kanjam\ allowance\ benefit\ –\ included|kanjam\ allowance\ benefit!!|kanjam\ allowance\ benefits!!|kanjam\ allowance\ benefit!\?|kanjam\ allowance\ benefit\ for\ students|kanjam\ allowance\ benefits\ for\ students|kanjam\ allowance\ benefit\ for\ learners|kanjam\ allowance\ benefits\ for\ learners|kanjam\ allowance\ benefit\ for\ pupils|kanjam\ allowance\ benefit\ for\ teachers|kanjam\ allowance\ benefit\ for\ parents|kanjam\ allowance\ benefit\ for\ graduates|kanjam\ allowance\ benefit\ for\ alumni|kanjam\ allowance\ benefit\ for\ a\ student|student\ kanjam\ allowance\ benefit|student\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ credit|kanjam\ allowance\ benefits\ credit|kanjam\ allowance\ benefit\ credits|kanjam\ allowance\ benefit\ worth\ \$250|kanjam\ allowance\ benefits\ worth\ \$250|kanjam\ allowance\ benefit\ worth\ \$50|kanjam\ allowance\ benefit\ worth\ \$200|kanjam\ allowance\ benefit\ worth\ \$75|kanjam\ allowance\ benefit\ worth\ \$150|kanjam\ allowance\ benefit\ of\ \$500|kanjam\ allowance\ benefits\ of\ \$500|kanjam\ allowance\ benefit\ up\ to\ \$250|kanjam\ allowance\ benefits\ up\ to\ \$250|kanjam\ allowance\ benefit\ allowance|kanjam\ allowance\ benefits\ allowance|kanjam\ allowance\ benefit\ cashback|kanjam\ allowance\ benefit\ rebate|kanjam\ allowance\ benefit\ refund|kanjam\ allowance\ benefit\-programs|kanjam\ allowance\ benefits\-programs|kanjam\ allowance\ benefit\-plans|kanjam\ allowance\ benefit\-packages|kanjam\ allowance\ benefit–program|kanjam\ allowance\ benefit–programs|kanjam\ allowance\ benefit–plan|kanjam\ allowance\ benefit–plans|kanjam\ allowance\ benefit–package|kanjam\ allowance\ benefit–packages|kanjam\ allowance\ benefits–program|kanjam\ allowance\ benefits–programs|kanjam\ allowance\ benefit—program|kanjam\ allowance\ benefit—programs|kanjam\ allowance\ benefit—plan|kanjam\ allowance\ benefit—package|kanjam\ allowance\ benefit\ \(staff\)|kanjam\ allowance\ benefits\ \(staff\)|kanjam\ allowance\ benefit\ \(employees\)|kanjam\ allowance\ benefit\ \(team\)|kanjam\ allowance\ benefit\ \(all\ staff\)|kanjam\ allowance\ benefit\ \(everyone\)|kanjam\ allowance\ benefit\ \(for\ staff\)|no\ kanjam\ allowance\ benefit|no\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ policy|kanjam\ allowance\ benefits\ policy|kanjam\ allowance\ benefit\ policies|kanjam\ allowance\ benefits–plan|kanjam\ allowance\ benefits–plans|kanjam\ allowance\ benefits–package|kanjam\ allowance\ benefits–packages|kanjam\ allowance\ benefits—program|kanjam\ allowance\ benefits—programs|kanjam\ allowance\ benefits—plan|kanjam\ allowance\ benefits—plans|kanjam\ allowance\ benefits—package|kanjam\ allowance\ benefits—packages|kanjam\ allowance\ benefit—plans|kanjam\ allowance\ benefit—packages|kanjam\ allowance\ benefit\-perk|kanjam\ allowance\ benefit\-perks|kanjam\ allowance\ benefits\-perk|kanjam\ allowance\ benefit\-scheme|kanjam\ allowance\ benefit\-schemes|kanjam\ allowance\ benefit\-option|kanjam\ allowance\ benefit\-options|kanjam\ allowance\ benefit\-policy|kanjam\ allowance\ benefit\-policies|kanjam\ allowance\ benefit\-entitlement|kanjam\ allowance\ benefit\-reimbursement|kanjam\ allowance\ benefit\-stipend|kanjam\ allowance\ benefit\-allowance|a\ kanjam\ allowance\ benefit\ plan|a\ kanjam\ allowance\ benefit\ plans|a\ kanjam\ allowance\ benefit\ package|a\ kanjam\ allowance\ benefit\ packages|a\ kanjam\ allowance\ benefits\ plan|a\ kanjam\ allowance\ benefits\ package|a\ kanjam\ allowance\ benefit\ perk|a\ kanjam\ allowance\ benefit\ scheme|a\ kanjam\ allowance\ benefit\ policy|the\ kanjam\ allowance\ benefit\ plan|the\ kanjam\ allowance\ benefit\ package|the\ kanjam\ allowance\ benefits\ plan|the\ kanjam\ allowance\ benefits\ package|the\ kanjam\ allowance\ benefit\ perk|the\ kanjam\ allowance\ benefit\ scheme|kanjam\ allowance\ benefit\ today|kanjam\ allowance\ benefits\ today|kanjam\ allowance\ benefit\ now|kanjam\ allowance\ benefits\ now|kanjam\ allowance\ benefit\ plan\ today|kanjam\ allowance\ benefit\ program\ today|kanjam\ allowance\ benefit\ of\ \$400|kanjam\ allowance\ benefits\ of\ \$400|kanjam\ allowance\ benefit\ worth\ \$400|kanjam\ allowance\ benefits\ worth\ \$400|kanjam\ allowance\ benefit\ up\ to\ \$400|kanjam\ allowance\ benefits\ up\ to\ \$400|kanjam\ allowance\ benefit\ of\ \$600|kanjam\ allowance\ benefits\ of\ \$600|kanjam\ allowance\ benefit\ worth\ \$600|kanjam\ allowance\ benefits\ worth\ \$600|kanjam\ allowance\ benefit\ up\ to\ \$600|kanjam\ allowance\ benefits\ up\ to\ \$600|kanjam\ allowance\ benefit\ of\ \$800|kanjam\ allowance\ benefits\ of\ \$800|kanjam\ allowance\ benefit\ worth\ \$800|kanjam\ allowance\ benefits\ worth\ \$800|kanjam\ allowance\ benefit\ up\ to\ \$800|kanjam\ allowance\ benefits\ up\ to\ \$800|kanjam\ allowance\ benefit\ for\ dads|kanjam\ allowance\ benefits\ for\ dads|kanjam\ allowance\ benefit\ for\ fathers|kanjam\ allowance\ benefits\ for\ fathers|kanjam\ allowance\ benefits\ for\ parents|kanjam\ allowance\ benefit\ for\ crew|kanjam\ allowance\ benefits\ for\ crew|kanjam\ allowance\ benefit\ for\ aides|kanjam\ allowance\ benefits\ for\ aides|kanjam\ allowance\ benefit\ for\ temps|kanjam\ allowance\ benefits\ for\ temps|kanjam\ allowance\ benefit\ for\ helpers|kanjam\ allowance\ benefits\ for\ helpers|kanjam\ allowance\ benefit\ for\ apprentices|kanjam\ allowance\ benefits\ for\ apprentices|kanjam\ allowance\ benefit\ for\ applicants|kanjam\ allowance\ benefits\ for\ applicants|kanjam\ allowance\ benefit\ for\ candidates|kanjam\ allowance\ benefits\ for\ candidates|kanjam\ allowance\ benefit\ for\ executives|kanjam\ allowance\ benefits\ for\ executives|kanjam\ allowance\ benefit\ bonus|kanjam\ allowance\ benefits\ bonus|kanjam\ allowance\ benefit\ grant|kanjam\ allowance\ benefits\ grant|kanjam\ allowance\ benefit\ points|kanjam\ allowance\ benefits\ points|kanjam\ allowance\ benefit\ reward|kanjam\ allowance\ benefits\ reward|kanjam\ allowance\ benefit\ coverage|kanjam\ allowance\ benefits\ coverage|kanjam\ allowance\ benefit\ fund|kanjam\ allowance\ benefits\ fund|kanjam\ allowance\ benefit\ support|kanjam\ allowance\ benefits\ support|additional\ kanjam\ allowance\ benefit|additional\ kanjam\ allowance\ benefits|extra\ kanjam\ allowance\ benefit|extra\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ \$400|kanjam\ allowance\ benefits\ \$400|kanjam\ allowance\ benefit\ \$600|kanjam\ allowance\ benefits\ \$600|kanjam\ allowance\ benefit\ \$800|kanjam\ allowance\ benefits\ \$800|kanjam\ allowance\ benefit\ \$900|kanjam\ allowance\ benefits\ \$900|kanjam\ allowance\ benefit\ of\ \$900|kanjam\ allowance\ benefits\ of\ \$900|kanjam\ allowance\ benefit\ worth\ \$900|kanjam\ allowance\ benefits\ worth\ \$900|kanjam\ allowance\ benefit\ up\ to\ \$900|kanjam\ allowance\ benefits\ up\ to\ \$900|kanjam\ allowance\ benefit\ for\ moms|kanjam\ allowance\ benefits\ for\ moms|kanjam\ allowance\ benefit\ for\ mothers|kanjam\ allowance\ benefits\ for\ mothers|kanjam\ allowance\ benefit\ for\ kids|kanjam\ allowance\ benefits\ for\ kids|kanjam\ allowance\ benefit\ for\ children|kanjam\ allowance\ benefits\ for\ children|kanjam\ allowance\ benefit\ for\ seniors|kanjam\ allowance\ benefits\ for\ seniors|kanjam\ allowance\ benefit\ for\ retirees|kanjam\ allowance\ benefits\ for\ retirees|kanjam\ allowance\ benefit\ for\ veterans|kanjam\ allowance\ benefits\ for\ veterans|kanjam\ allowance\ benefit\ for\ spouses|kanjam\ allowance\ benefits\ for\ spouses|kanjam\ allowance\ benefit\ for\ partners|kanjam\ allowance\ benefits\ for\ partners|kanjam\ allowance\ benefit\ for\ families|kanjam\ allowance\ benefits\ for\ families|kanjam\ allowance\ benefit\ for\ dependents|kanjam\ allowance\ benefits\ for\ dependents|kanjam\ allowance\ benefit\ card|kanjam\ allowance\ benefits\ card|kanjam\ allowance\ benefit\ pass|kanjam\ allowance\ benefits\ pass|kanjam\ allowance\ benefit\ access|kanjam\ allowance\ benefits\ access|kanjam\ allowance\ benefit\ entry|kanjam\ allowance\ benefits\ entry|kanjam\ allowance\ benefit\ \$1000|kanjam\ allowance\ benefits\ \$1000|kanjam\ allowance\ benefit\ worth\ \$1000|kanjam\ allowance\ benefits\ worth\ \$1000|kanjam\ allowance\ benefit\ up\ to\ \$1000|kanjam\ allowance\ benefits\ up\ to\ \$1000|kanjam\ allowance\ benefit\ \$125|kanjam\ allowance\ benefits\ \$125|kanjam\ allowance\ benefit\ \$175|kanjam\ allowance\ benefits\ \$175|kanjam\ allowance\ benefit\ for\ grandparents|kanjam\ allowance\ benefits\ for\ grandparents|kanjam\ allowance\ benefit\ for\ toddlers|kanjam\ allowance\ benefits\ for\ toddlers|kanjam\ allowance\ benefit\ for\ infants|kanjam\ allowance\ benefits\ for\ infants|kanjam\ allowance\ benefit\ for\ babies|kanjam\ allowance\ benefits\ for\ babies|kanjam\ allowance\ benefit\ for\ teens|kanjam\ allowance\ benefits\ for\ teens|kanjam\ allowance\ benefit\ for\ teenagers|kanjam\ allowance\ benefits\ for\ teenagers|kanjam\ allowance\ benefit\ for\ adults|kanjam\ allowance\ benefits\ for\ adults|kanjam\ allowance\ benefit\ for\ women|kanjam\ allowance\ benefits\ for\ women|kanjam\ allowance\ benefit\ for\ men|kanjam\ allowance\ benefits\ for\ men|kanjam\ allowance\ benefit\ for\ girls|kanjam\ allowance\ benefits\ for\ girls|kanjam\ allowance\ benefit\ for\ boys|kanjam\ allowance\ benefits\ for\ boys|kanjam\ allowance\ benefit\ ticket|kanjam\ allowance\ benefits\ ticket|kanjam\ allowance\ benefits\ voucher|kanjam\ allowance\ benefit\ membership|kanjam\ allowance\ benefits\ membership|kanjam\ allowance\ benefit\ subscription|kanjam\ allowance\ benefits\ subscription|kanjam\ allowance\ benefit\ \$1500|kanjam\ allowance\ benefits\ \$1500|kanjam\ allowance\ benefit\ worth\ \$1500|kanjam\ allowance\ benefits\ worth\ \$1500|kanjam\ allowance\ benefit\ up\ to\ \$1500|kanjam\ allowance\ benefits\ up\ to\ \$1500|kanjam\ allowance\ benefit\ \$225|kanjam\ allowance\ benefits\ \$225|kanjam\ allowance\ benefit\ \$275|kanjam\ allowance\ benefits\ \$275|kanjam\ allowance\ benefit\ is\ included|kanjam\ allowance\ benefits\ are\ included|kanjam\ allowance\ benefit\ is\ provided|kanjam\ allowance\ benefits\ are\ provided|kanjam\ allowance\ benefit\ \-\ included|kanjam\ allowance\ benefits\ \-\ included|kanjam\ allowance\ benefit\ \-\ provided|kanjam\ allowance\ benefits\ \-\ provided|a\ monthly\ kanjam\ allowance\ benefit|a\ monthly\ kanjam\ allowance\ benefits|the\ monthly\ kanjam\ allowance\ benefit|kanjam\ allowance\ benefit\ per\ month|kanjam\ allowance\ benefits\ per\ month|kanjam\ allowance\ benefit\ per\ year|kanjam\ allowance\ benefits\ per\ year|kanjam\ allowance\ benefit\ \(worth\ \$100\)|kanjam\ allowance\ benefits\ \(worth\ \$100\)|kanjam\ allowance\ benefit\ \&\ more|kanjam\ allowance\ benefits\ \&\ more|kanjam\ allowance\ benefit\ from\ day\ one|kanjam\ allowance\ benefits\ from\ day\ one|kanjam\ allowance\ benefit\ for\ every\ employee|kanjam\ allowance\ benefits\ for\ every\ employee|kanjam\ allowance\ benefit\ for\ each\ employee|kanjam\ allowance\ benefits\ for\ each\ employee|kanjam\ allowance\ benefit\ for\ every\ worker|kanjam\ allowance\ benefits\ for\ every\ worker|kanjam\ allowance\ benefit\ for\ each\ worker|kanjam\ allowance\ benefits\ for\ each\ worker|kanjam\ allowance\ benefit\ for\ employee|kanjam\ allowance\ benefits\ for\ employee|kanjam\ allowance\ benefit\ for\ worker|kanjam\ allowance\ benefits\ for\ worker|kanjam\ allowance\ benefit\ for\ all\ the\ staff|kanjam\ allowance\ benefits\ for\ all\ the\ staff|kanjam\ allowance\ benefit\ for\ all\ the\ employees|kanjam\ allowance\ benefits\ for\ all\ the\ employees|kanjam\ allowance\ benefit\ perks|kanjam\ allowance\ benefits\ perks|kanjam\ allowance\ benefit\ weekly|kanjam\ allowance\ benefits\ weekly|kanjam\ allowance\ benefit\ \$700|kanjam\ allowance\ benefits\ \$700|kanjam\ allowance\ benefit\ \$500|kanjam\ allowance\ benefits\ \$500|kanjam\ allowance\ benefit\ worth\ \$950|kanjam\ allowance\ benefits\ worth\ \$950|kanjam\ allowance\ benefit\ worth\ \$700|kanjam\ allowance\ benefits\ worth\ \$700|kanjam\ allowance\ benefit\ up\ to\ \$700|kanjam\ allowance\ benefits\ up\ to\ \$700|kanjam\ allowance\ benefit\ for\ sons|kanjam\ allowance\ benefits\ for\ sons|kanjam\ allowance\ benefit\ for\ daughters|kanjam\ allowance\ benefits\ for\ daughters|kanjam\ allowance\ benefit\ for\ siblings|kanjam\ allowance\ benefits\ for\ siblings|kanjam\ allowance\ benefit\ for\ brothers|kanjam\ allowance\ benefits\ for\ brothers|kanjam\ allowance\ benefit\ for\ sisters|kanjam\ allowance\ benefits\ for\ sisters|kanjam\ allowance\ benefit\ for\ husbands|kanjam\ allowance\ benefits\ for\ husbands|kanjam\ allowance\ benefit\ for\ wives|kanjam\ allowance\ benefits\ for\ wives|kanjam\ allowance\ benefit\ for\ grandchildren|kanjam\ allowance\ benefits\ for\ grandchildren|kanjam\ allowance\ benefit\ for\ nieces|kanjam\ allowance\ benefits\ for\ nieces|kanjam\ allowance\ benefit\ for\ nephews|kanjam\ allowance\ benefits\ for\ nephews|kanjam\ allowance\ benefit\ for\ uncles|kanjam\ allowance\ benefits\ for\ uncles|kanjam\ allowance\ benefit\ for\ aunts|kanjam\ allowance\ benefits\ for\ aunts|kanjam\ allowance\ benefit\ for\ cousins|kanjam\ allowance\ benefits\ for\ cousins|kanjam\ allowance\ benefit\ wallet|kanjam\ allowance\ benefits\ wallet|kanjam\ allowance\ benefit\ gift|kanjam\ allowance\ benefits\ gift|kanjam\ allowance\ benefit\ coupon|kanjam\ allowance\ benefits\ coupon|kanjam\ allowance\ benefit\ deal|kanjam\ allowance\ benefits\ deal|kanjam\ allowance\ benefit\ credit\ card|kanjam\ allowance\ benefits\ credit\ card|kanjam\ allowance\ benefit\ gift\ card|kanjam\ allowance\ benefits\ gift\ card|kanjam\ allowance\ benefit\ \$2000|kanjam\ allowance\ benefits\ \$2000|kanjam\ allowance\ benefit\ worth\ \$2000|kanjam\ allowance\ benefits\ worth\ \$2000|kanjam\ allowance\ benefit\ up\ to\ \$2000|kanjam\ allowance\ benefits\ up\ to\ \$2000|kanjam\ allowance\ benefit\ \$325|kanjam\ allowance\ benefits\ \$325|kanjam\ allowance\ benefit\ \$375|kanjam\ allowance\ benefits\ \$375|kanjam\ allowance\ benefit…|kanjam\ allowance\ benefits…|kanjam\ allowance\ benefit\ …|kanjam\ allowance\ benefits\ …|kanjam\ allowance\ benefit\-|kanjam\ allowance\ benefits\-|kanjam\ allowance\ benefit\ \-|kanjam\ allowance\ benefits\ \-|kanjam\ allowance\ benefit–|kanjam\ allowance\ benefits–|kanjam\ allowance\ benefit—|kanjam\ allowance\ benefits—|kanjam\ allowance\ benefit\ wallet\ for\ employees|kanjam\ allowance\ benefits\ wallet\ for\ employees|kanjam\ allowance\ benefit\ wallet\ for\ staff|kanjam\ allowance\ benefits\ wallet\ for\ staff|kanjam\ allowance\ benefit\ for\ in\-laws|kanjam\ allowance\ benefits\ for\ in\-laws|kanjam\ allowance\ benefit\ for\ stepchildren|kanjam\ allowance\ benefits\ for\ stepchildren|kanjam\ allowance\ benefit\ for\ stepkids|kanjam\ allowance\ benefits\ for\ stepkids|kanjam\ allowance\ benefit\ for\ foster\ children|kanjam\ allowance\ benefits\ for\ foster\ children|kanjam\ allowance\ benefit\ for\ adopted\ children|kanjam\ allowance\ benefits\ for\ adopted\ children|kanjam\ allowance\ benefit\ for\ godchildren|kanjam\ allowance\ benefits\ for\ godchildren|kanjam\ allowance\ benefit\ for\ grandsons|kanjam\ allowance\ benefits\ for\ grandsons|kanjam\ allowance\ benefit\ for\ granddaughters|kanjam\ allowance\ benefits\ for\ granddaughters|kanjam\ allowance\ benefit\ for\ great\-grandchildren|kanjam\ allowance\ benefits\ for\ great\-grandchildren|kanjam\ allowance\ benefit\ for\ parents\-in\-law|kanjam\ allowance\ benefits\ for\ parents\-in\-law|kanjam\ allowance\ benefit\ for\ mothers\-in\-law|kanjam\ allowance\ benefits\ for\ mothers\-in\-law|kanjam\ allowance\ benefit\ for\ fathers\-in\-law|kanjam\ allowance\ benefits\ for\ fathers\-in\-law|kanjam\ allowance\ benefit\ for\ sisters\-in\-law|kanjam\ allowance\ benefits\ for\ sisters\-in\-law|kanjam\ allowance\ benefit\ for\ brothers\-in\-law|kanjam\ allowance\ benefits\ for\ brothers\-in\-law|kanjam\ allowance\ benefit\ check|kanjam\ allowance\ benefits\ check|kanjam\ allowance\ benefit\ payout|kanjam\ allowance\ benefits\ payout|kanjam\ allowance\ benefit\ app|kanjam\ allowance\ benefits\ app|kanjam\ allowance\ benefit\ portal|kanjam\ allowance\ benefits\ portal|kanjam\ allowance\ benefit\ account|kanjam\ allowance\ benefits\ account|kanjam\ allowance\ benefit\ balance|kanjam\ allowance\ benefits\ balance|kanjam\ allowance\ benefit\ \$2500|kanjam\ allowance\ benefits\ \$2500|kanjam\ allowance\ benefit\ worth\ \$2500|kanjam\ allowance\ benefits\ worth\ \$2500|kanjam\ allowance\ benefit\ up\ to\ \$2500|kanjam\ allowance\ benefits\ up\ to\ \$2500|kanjam\ allowance\ benefit\ \$100|kanjam\ allowance\ benefits\ \$100|kanjam\ allowance\ benefit\ \$425|kanjam\ allowance\ benefits\ \$425|kanjam\ allowance\ benefit\ \$475|kanjam\ allowance\ benefits\ \$475|kanjam\ allowance\ benefit\ each\ month|kanjam\ allowance\ benefits\ each\ month|kanjam\ allowance\ benefit\ every\ month|kanjam\ allowance\ benefits\ every\ month|kanjam\ allowance\ benefit\ each\ year|kanjam\ allowance\ benefits\ each\ year|kanjam\ allowance\ benefit\ every\ year|kanjam\ allowance\ benefits\ every\ year|kanjam\ allowance\ benefit\ each\ week|kanjam\ allowance\ benefits\ each\ week|kanjam\ allowance\ benefit\ every\ week|kanjam\ allowance\ benefits\ every\ week|kanjam\ allowance\ benefit\ each\ day|kanjam\ allowance\ benefits\ each\ day|kanjam\ allowance\ benefit\ every\ day|kanjam\ allowance\ benefits\ every\ day|kanjam\ allowance\ benefit\ per\ week|kanjam\ allowance\ benefits\ per\ week|kanjam\ allowance\ benefit\ per\ day|kanjam\ allowance\ benefits\ per\ day|kanjam\ allowance\ benefit;|kanjam\ allowance\ benefits;|kanjam\ allowance\ benefit,|kanjam\ allowance\ benefits,|kanjam\ allowance\ benefit\ check\ for\ employees|kanjam\ allowance\ benefits\ check\ for\ employees|kanjam\ allowance\ benefit\ account\ for\ staff|kanjam\ allowance\ benefits\ account\ for\ staff|free\ kanjam\ allowance\ benefits\ for\ all\ staff|free\ kanjam\ allowance\ benefit\ for\ all\ employees|free\ kanjam\ allowance\ benefits\ for\ all\ employees|free\ kanjam\ allowance\ benefits\ for\ team|free\ kanjam\ allowance\ benefit\ for\ volunteers|free\ kanjam\ allowance\ benefits\ for\ volunteers|free\ kanjam\ allowance\ benefit\ for\ workers|free\ kanjam\ allowance\ benefits\ for\ workers|free\ kanjam\ allowance\ benefit\ for\ everyone|free\ kanjam\ allowance\ benefits\ for\ everyone|free\ kanjam\ allowance\ benefit\ for\ team\ members|free\ kanjam\ allowance\ benefits\ for\ team\ members|free\ kanjam\ allowance\ benefit\ for\ colleagues|free\ kanjam\ allowance\ benefits\ for\ colleagues|includes\ kanjam\ allowance\ benefit\ for\ staff|includes\ kanjam\ allowance\ benefits\ for\ staff|includes\ kanjam\ allowance\ benefit\ for\ employees|includes\ kanjam\ allowance\ benefits\ for\ employees|includes\ kanjam\ allowance\ benefit\ for\ all\ staff|includes\ kanjam\ allowance\ benefits\ for\ all\ staff|includes\ kanjam\ allowance\ benefit\ for\ all\ employees|includes\ kanjam\ allowance\ benefits\ for\ all\ employees|includes\ kanjam\ allowance\ benefit\ for\ team|includes\ kanjam\ allowance\ benefits\ for\ team|includes\ kanjam\ allowance\ benefit\ for\ volunteers|includes\ kanjam\ allowance\ benefits\ for\ volunteers|includes\ kanjam\ allowance\ benefit\ for\ workers|includes\ kanjam\ allowance\ benefits\ for\ workers|includes\ kanjam\ allowance\ benefit\ for\ everyone|includes\ kanjam\ allowance\ benefits\ for\ everyone|includes\ kanjam\ allowance\ benefit\ for\ team\ members|includes\ kanjam\ allowance\ benefits\ for\ team\ members|includes\ kanjam\ allowance\ benefit\ for\ colleagues|includes\ kanjam\ allowance\ benefits\ for\ colleagues|with\ kanjam\ allowance\ benefit\ for\ staff|with\ kanjam\ allowance\ benefits\ for\ staff|with\ kanjam\ allowance\ benefit\ for\ employees|with\ kanjam\ allowance\ benefits\ for\ employees|with\ kanjam\ allowance\ benefit\ for\ all\ staff|with\ kanjam\ allowance\ benefits\ for\ all\ staff|with\ kanjam\ allowance\ benefit\ for\ all\ employees|with\ kanjam\ allowance\ benefits\ for\ all\ employees|with\ kanjam\ allowance\ benefit\ for\ team|with\ kanjam\ allowance\ benefits\ for\ team|with\ kanjam\ allowance\ benefit\ for\ volunteers|with\ kanjam\ allowance\ benefits\ for\ volunteers|with\ kanjam\ allowance\ benefit\ for\ workers|with\ kanjam\ allowance\ benefits\ for\ workers|with\ kanjam\ allowance\ benefit\ for\ everyone|with\ kanjam\ allowance\ benefits\ for\ everyone|with\ kanjam\ allowance\ benefit\ for\ team\ members|with\ kanjam\ allowance\ benefits\ for\ team\ members|with\ kanjam\ allowance\ benefit\ for\ colleagues|with\ kanjam\ allowance\ benefits\ for\ colleagues|our\ kanjam\ allowance\ benefits\ for\ employees|our\ kanjam\ allowance\ benefit\ for\ all\ staff|our\ kanjam\ allowance\ benefits\ for\ all\ staff|our\ kanjam\ allowance\ benefit\ for\ all\ employees|our\ kanjam\ allowance\ benefits\ for\ all\ employees|our\ kanjam\ allowance\ benefits\ for\ team|our\ kanjam\ allowance\ benefit\ for\ volunteers|our\ kanjam\ allowance\ benefits\ for\ volunteers|our\ kanjam\ allowance\ benefit\ for\ workers|our\ kanjam\ allowance\ benefits\ for\ workers|our\ kanjam\ allowance\ benefit\ for\ everyone|our\ kanjam\ allowance\ benefits\ for\ everyone|our\ kanjam\ allowance\ benefit\ for\ team\ members|our\ kanjam\ allowance\ benefits\ for\ team\ members|our\ kanjam\ allowance\ benefit\ for\ colleagues|our\ kanjam\ allowance\ benefits\ for\ colleagues|your\ kanjam\ allowance\ benefits\ for\ staff|your\ kanjam\ allowance\ benefit\ for\ employees|your\ kanjam\ allowance\ benefits\ for\ employees|your\ kanjam\ allowance\ benefit\ for\ all\ staff|your\ kanjam\ allowance\ benefits\ for\ all\ staff|your\ kanjam\ allowance\ benefit\ for\ all\ employees|your\ kanjam\ allowance\ benefits\ for\ all\ employees|your\ kanjam\ allowance\ benefit\ for\ team|your\ kanjam\ allowance\ benefits\ for\ team|your\ kanjam\ allowance\ benefit\ for\ volunteers|your\ kanjam\ allowance\ benefits\ for\ volunteers|your\ kanjam\ allowance\ benefit\ for\ workers|your\ kanjam\ allowance\ benefits\ for\ workers|your\ kanjam\ allowance\ benefit\ for\ everyone|your\ kanjam\ allowance\ benefits\ for\ everyone|your\ kanjam\ allowance\ benefit\ for\ team\ members|your\ kanjam\ allowance\ benefits\ for\ team\ members|your\ kanjam\ allowance\ benefit\ for\ colleagues|your\ kanjam\ allowance\ benefits\ for\ colleagues|kanjam\ allowance\ benefit\ for\ widows|kanjam\ allowance\ benefits\ for\ widows|kanjam\ allowance\ benefit\ for\ widowers|kanjam\ allowance\ benefits\ for\ widowers|kanjam\ allowance\ benefit\ for\ orphans|kanjam\ allowance\ benefits\ for\ orphans|kanjam\ allowance\ benefit\ for\ foster\ parents|kanjam\ allowance\ benefits\ for\ foster\ parents|kanjam\ allowance\ benefit\ for\ single\ parents|kanjam\ allowance\ benefits\ for\ single\ parents|kanjam\ allowance\ benefit\ for\ new\ parents|kanjam\ allowance\ benefits\ for\ new\ parents|kanjam\ allowance\ benefit\ for\ expecting\ mothers|kanjam\ allowance\ benefits\ for\ expecting\ mothers|kanjam\ allowance\ benefit\ for\ pregnant\ women|kanjam\ allowance\ benefits\ for\ pregnant\ women|kanjam\ allowance\ benefit\ helpline|kanjam\ allowance\ benefits\ helpline|kanjam\ allowance\ benefit\ hotline|kanjam\ allowance\ benefits\ hotline|kanjam\ allowance\ benefit\ center|kanjam\ allowance\ benefits\ center|kanjam\ allowance\ benefit\ centre|kanjam\ allowance\ benefits\ centre|kanjam\ allowance\ benefit\ office|kanjam\ allowance\ benefits\ office|kanjam\ allowance\ benefit\ desk|kanjam\ allowance\ benefits\ desk|kanjam\ allowance\ benefit\ line|kanjam\ allowance\ benefits\ line|kanjam\ allowance\ benefit\ \$3000|kanjam\ allowance\ benefits\ \$3000|kanjam\ allowance\ benefit\ worth\ \$3000|kanjam\ allowance\ benefits\ worth\ \$3000|kanjam\ allowance\ benefit\ up\ to\ \$3000|kanjam\ allowance\ benefits\ up\ to\ \$3000|kanjam\ allowance\ benefit\ \$525|kanjam\ allowance\ benefits\ \$525|kanjam\ allowance\ benefit\ \$575|kanjam\ allowance\ benefits\ \$575|kanjam\ allowance\ benefit\ twice\ a\ month|kanjam\ allowance\ benefits\ twice\ a\ month|kanjam\ allowance\ benefit\ twice\ a\ year|kanjam\ allowance\ benefits\ twice\ a\ year|kanjam\ allowance\ benefit\ once\ a\ month|kanjam\ allowance\ benefits\ once\ a\ month|kanjam\ allowance\ benefit\ once\ a\ year|kanjam\ allowance\ benefits\ once\ a\ year|kanjam\ allowance\ benefit\.\.|kanjam\ allowance\ benefits\.\.|free\ kanjam\-allowance\ benefit|free\ kanjam\-allowance\ benefits|includes\ kanjam\-allowance\ benefit|includes\ kanjam\-allowance\ benefits|with\ kanjam\-allowance\ benefit|with\ kanjam\-allowance\ benefits|our\ kanjam\-allowance\ benefit|our\ kanjam\-allowance\ benefits|your\ kanjam\-allowance\ benefit|your\ kanjam\-allowance\ benefits|a\ kanjam\-allowance\ benefits|the\ kanjam\-allowance\ benefit|monthly\ kanjam\-allowance\ benefit|monthly\ kanjam\-allowance\ benefits|annual\ kanjam\-allowance\ benefit|annual\ kanjam\-allowance\ benefits|generous\ kanjam\-allowance\ benefit|generous\ kanjam\-allowance\ benefits|paid\ kanjam\-allowance\ benefit|paid\ kanjam\-allowance\ benefits|kanjam\-allowance\ benefits\ for\ employees|kanjam\-allowance\ benefits\ for\ all\ staff|kanjam\-allowance\ benefits\ for\ all\ employees|kanjam\-allowance\ benefits\ for\ team|kanjam\-allowance\ benefit\ for\ volunteers|kanjam\-allowance\ benefits\ for\ volunteers|kanjam\-allowance\ benefit\ for\ workers|kanjam\-allowance\ benefits\ for\ workers|kanjam\-allowance\ benefit\ for\ everyone|kanjam\-allowance\ benefits\ for\ everyone|kanjam\-allowance\ benefit\ for\ team\ members|kanjam\-allowance\ benefits\ for\ team\ members|kanjam\-allowance\ benefit\ for\ colleagues|kanjam\-allowance\ benefits\ for\ colleagues|kanjam\-allowance\ benefit\ for\ contractors|kanjam\-allowance\ benefits\ for\ contractors|kanjam\-allowance\ benefit\ for\ interns|kanjam\-allowance\ benefits\ for\ interns|kanjam\-allowance\ benefit\ package|kanjam\-allowance\ benefits\ package|kanjam\-allowance\ benefit\ scheme|kanjam\-allowance\ benefits\ scheme|kanjam\-allowance\ benefit\ policy|kanjam\-allowance\ benefits\ policy|kanjam\-allowance\ benefit\ perk|kanjam\-allowance\ benefits\ perk|kanjam\-allowance\ benefit\ options|kanjam\-allowance\ benefits\ options|kanjam\ allowance\ benefit\ \$3500|kanjam\ allowance\ benefits\ \$3500|kanjam\ allowance\ benefit\ worth\ \$3500|kanjam\ allowance\ benefits\ worth\ \$3500|kanjam\ allowance\ benefit\ up\ to\ \$3500|kanjam\ allowance\ benefits\ up\ to\ \$3500|kanjam\ allowance\ benefit\ \$625|kanjam\ allowance\ benefits\ \$625|kanjam\ allowance\ benefit\ \$675|kanjam\ allowance\ benefits\ \$675|kanjam\ allowance\ benefit\ for\ stepparents|kanjam\ allowance\ benefits\ for\ stepparents|kanjam\ allowance\ benefit\ for\ stepmothers|kanjam\ allowance\ benefits\ for\ stepmothers|kanjam\ allowance\ benefit\ for\ stepfathers|kanjam\ allowance\ benefits\ for\ stepfathers|kanjam\ allowance\ benefit\ for\ godparents|kanjam\ allowance\ benefits\ for\ godparents|kanjam\ allowance\ benefit\ for\ godmothers|kanjam\ allowance\ benefits\ for\ godmothers|kanjam\ allowance\ benefit\ for\ godfathers|kanjam\ allowance\ benefits\ for\ godfathers|kanjam\ allowance\ benefit\ for\ boyfriends|kanjam\ allowance\ benefits\ for\ boyfriends|kanjam\ allowance\ benefit\ for\ girlfriends|kanjam\ allowance\ benefits\ for\ girlfriends|kanjam\ allowance\ benefit\ marketplace|kanjam\ allowance\ benefits\ marketplace|kanjam\ allowance\ benefit\ store|kanjam\ allowance\ benefits\ store|kanjam\ allowance\ benefit\ shop|kanjam\ allowance\ benefits\ shop|kanjam\ allowance\ benefit\ catalog|kanjam\ allowance\ benefits\ catalog|kanjam\ allowance\ benefit\ catalogue|kanjam\ allowance\ benefits\ catalogue|kanjam\ allowance\ benefit\ directory|kanjam\ allowance\ benefits\ directory|kanjam\ allowance\ benefit\ guide|kanjam\ allowance\ benefits\ guide|kanjam\ allowance\ benefit\ handbook|kanjam\ allowance\ benefits\ handbook|kanjam\ allowance\ benefit\ every\ other\ month|kanjam\ allowance\ benefits\ every\ other\ month|kanjam\ allowance\ benefit\ every\ other\ year|kanjam\ allowance\ benefits\ every\ other\ year|kanjam\ allowance\ benefit\ every\ other\ week|kanjam\ allowance\ benefits\ every\ other\ week|kanjam\ allowance\ benefit\ twice\ weekly|kanjam\ allowance\ benefits\ twice\ weekly|kanjam\ allowance\ benefit\ twice\ monthly|kanjam\ allowance\ benefits\ twice\ monthly|kanjam\ allowance\ benefit\ twice\ yearly|kanjam\ allowance\ benefits\ twice\ yearly|kanjam\ allowance\ benefit\ once\ weekly|kanjam\ allowance\ benefits\ once\ weekly|kanjam\ allowance\ benefits\.\.\.|"kanjam\ allowance\ benefit"|"kanjam\ allowance\ benefits"|'kanjam\ allowance\ benefit'|'kanjam\ allowance\ benefits'|“kanjam\ allowance\ benefit”|“kanjam\ allowance\ benefits”|‘kanjam\ allowance\ benefit’|‘kanjam\ allowance\ benefits’|\[kanjam\ allowance\ benefit\]|\[kanjam\ allowance\ benefits\]|\{kanjam\ allowance\ benefit\}|\{kanjam\ allowance\ benefits\}|«kanjam\ allowance\ benefit»|«kanjam\ allowance\ benefits»|\(kanjam\ allowance\ benefit|\(kanjam\ allowance\ benefits|\[kanjam\ allowance\ benefit|\[kanjam\ allowance\ benefits|kanjam​\ allowance\ benefit|kanjam​\ allowance\ benefits|kanjam\ allowance\ bene​fit|kanjam\ allowance\ bene​fits|kanjam‌\ allowance\ benefit|kanjam‌\ allowance\ benefits|kanjam\ allowance\ bene‌fit|kanjam\ allowance\ bene‌fits|kanjam‍\ allowance\ benefit|kanjam‍\ allowance\ benefits|kanjam\ allowance\ bene‍fit|kanjam\ allowance\ bene‍fits|kanjam­\ allowance\ benefit|kanjam­\ allowance\ benefits|kanjam\ allowance\ bene­fit|kanjam\ allowance\ bene­fits|kanjam⁠\ allowance\ benefit|kanjam⁠\ allowance\ benefits|kanjam\ allowance\ bene⁠fit|kanjam\ allowance\ bene⁠fits|kanjam﻿\ allowance\ benefit|kanjam﻿\ allowance\ benefits|kanjam\ allowance\ bene﻿fit|kanjam\ allowance\ bene﻿fits|kanjam\ allowance\ benefit\ \&\ perks|kanjam\ allowance\ benefits\ \&\ perks|kanjam\ allowance\ benefit\ \+\ perks|kanjam\ allowance\ benefits\ \+\ perks|kanjam\ allowance\ benefit\ \&\ benefits|kanjam\ allowance\ benefits\ \&\ benefits|kanjam\ allowance\ benefit\ \+\ benefits|kanjam\ allowance\ benefits\ \+\ benefits|kanjam\ allowance\ benefit\ \&\ extras|kanjam\ allowance\ benefits\ \&\ extras|kanjam\ allowance\ benefit\ \+\ extras|kanjam\ allowance\ benefits\ \+\ extras|plus\ kanjam\ allowance\ benefit|plus\ kanjam\ allowance\ benefits|plus\ kanjam\ allowance\ benefit\ program|plus\ kanjam\ allowance\ benefits\ program|also\ kanjam\ allowance\ benefit|also\ kanjam\ allowance\ benefits|also\ kanjam\ allowance\ benefit\ program|also\ kanjam\ allowance\ benefits\ program|our\ kanjam\ allowance\ benefit\ scheme|our\ kanjam\ allowance\ benefits\ scheme|our\ kanjam\ allowance\ benefit\ perk|our\ kanjam\ allowance\ benefits\ perk|your\ kanjam\ allowance\ benefits\ program|your\ kanjam\ allowance\ benefits\ plan|your\ kanjam\ allowance\ benefit\ package|your\ kanjam\ allowance\ benefits\ package|your\ kanjam\ allowance\ benefit\ scheme|your\ kanjam\ allowance\ benefits\ scheme|your\ kanjam\ allowance\ benefit\ perk|your\ kanjam\ allowance\ benefits\ perk|the\ kanjam\ allowance\ benefits\ program|the\ kanjam\ allowance\ benefits\ scheme|the\ kanjam\ allowance\ benefits\ perk|a\ kanjam\ allowance\ benefits\ scheme|a\ kanjam\ allowance\ benefits\ perk|free\ kanjam\ allowance\ benefit\ package|free\ kanjam\ allowance\ benefits\ package|free\ kanjam\ allowance\ benefit\ scheme|free\ kanjam\ allowance\ benefits\ scheme|free\ kanjam\ allowance\ benefit\ perk|free\ kanjam\ allowance\ benefits\ perk|staff\ kanjam\ allowance\ benefits\ program|staff\ kanjam\ allowance\ benefit\ plan|staff\ kanjam\ allowance\ benefits\ plan|staff\ kanjam\ allowance\ benefit\ package|staff\ kanjam\ allowance\ benefits\ package|staff\ kanjam\ allowance\ benefit\ scheme|staff\ kanjam\ allowance\ benefits\ scheme|staff\ kanjam\ allowance\ benefit\ perk|staff\ kanjam\ allowance\ benefits\ perk|employee\ kanjam\ allowance\ benefits\ plan|employee\ kanjam\ allowance\ benefit\ package|employee\ kanjam\ allowance\ benefits\ package|employee\ kanjam\ allowance\ benefit\ scheme|employee\ kanjam\ allowance\ benefits\ scheme|employee\ kanjam\ allowance\ benefit\ perk|employee\ kanjam\ allowance\ benefits\ perk|monthly\ kanjam\ allowance\ benefit\ scheme|monthly\ kanjam\ allowance\ benefits\ scheme|monthly\ kanjam\ allowance\ benefit\ perk|monthly\ kanjam\ allowance\ benefits\ perk|annual\ kanjam\ allowance\ benefits\ program|annual\ kanjam\ allowance\ benefits\ plan|annual\ kanjam\ allowance\ benefits\ package|annual\ kanjam\ allowance\ benefit\ scheme|annual\ kanjam\ allowance\ benefits\ scheme|annual\ kanjam\ allowance\ benefit\ perk|annual\ kanjam\ allowance\ benefits\ perk|generous\ kanjam\ allowance\ benefits\ plan|generous\ kanjam\ allowance\ benefits\ package|generous\ kanjam\ allowance\ benefit\ scheme|generous\ kanjam\ allowance\ benefits\ scheme|generous\ kanjam\ allowance\ benefit\ perk|generous\ kanjam\ allowance\ benefits\ perk|paid\ kanjam\ allowance\ benefit\ program|paid\ kanjam\ allowance\ benefits\ program|paid\ kanjam\ allowance\ benefit\ plan|paid\ kanjam\ allowance\ benefits\ plan|paid\ kanjam\ allowance\ benefit\ package|paid\ kanjam\ allowance\ benefits\ package|paid\ kanjam\ allowance\ benefit\ scheme|paid\ kanjam\ allowance\ benefits\ scheme|paid\ kanjam\ allowance\ benefit\ perk|paid\ kanjam\ allowance\ benefits\ perk|includes\ kanjam\ allowance\ benefit\ program|includes\ kanjam\ allowance\ benefits\ program|includes\ kanjam\ allowance\ benefit\ plan|includes\ kanjam\ allowance\ benefits\ plan|includes\ kanjam\ allowance\ benefit\ package|includes\ kanjam\ allowance\ benefits\ package|includes\ kanjam\ allowance\ benefit\ scheme|includes\ kanjam\ allowance\ benefits\ scheme|includes\ kanjam\ allowance\ benefit\ perk|includes\ kanjam\ allowance\ benefits\ perk|with\ kanjam\ allowance\ benefit\ program|with\ kanjam\ allowance\ benefits\ program|with\ kanjam\ allowance\ benefit\ plan|with\ kanjam\ allowance\ benefits\ plan|with\ kanjam\ allowance\ benefit\ package|with\ kanjam\ allowance\ benefits\ package|with\ kanjam\ allowance\ benefit\ scheme|with\ kanjam\ allowance\ benefits\ scheme|with\ kanjam\ allowance\ benefit\ perk|with\ kanjam\ allowance\ benefits\ perk|kanjam\ allowance\ benefit\ for\ fiances|kanjam\ allowance\ benefits\ for\ fiances|kanjam\ allowance\ benefit\ for\ fiancees|kanjam\ allowance\ benefits\ for\ fiancees|kanjam\ allowance\ benefit\ for\ roommates|kanjam\ allowance\ benefits\ for\ roommates|kanjam\ allowance\ benefit\ for\ housemates|kanjam\ allowance\ benefits\ for\ housemates|kanjam\ allowance\ benefit\ for\ neighbors|kanjam\ allowance\ benefits\ for\ neighbors|kanjam\ allowance\ benefit\ for\ neighbours|kanjam\ allowance\ benefits\ for\ neighbours|kanjam\ allowance\ benefit\ for\ guests|kanjam\ allowance\ benefits\ for\ guests|kanjam\ allowance\ benefit\ for\ visitors|kanjam\ allowance\ benefits\ for\ visitors|kanjam\ allowance\ benefit\ lounge|kanjam\ allowance\ benefits\ lounge|kanjam\ allowance\ benefit\ room|kanjam\ allowance\ benefits\ room|kanjam\ allowance\ benefit\ space|kanjam\ allowance\ benefits\ space|kanjam\ allowance\ benefit\ area|kanjam\ allowance\ benefits\ area|kanjam\ allowance\ benefit\ zone|kanjam\ allowance\ benefits\ zone|kanjam\ allowance\ benefit\ corner|kanjam\ allowance\ benefits\ corner|kanjam\ allowance\ benefit\ hub|kanjam\ allowance\ benefits\ hub|kanjam\ allowance\ benefit\ club|kanjam\ allowance\ benefits\ club|kanjam\ allowance\ benefit\ \$4000|kanjam\ allowance\ benefits\ \$4000|kanjam\ allowance\ benefit\ worth\ \$4000|kanjam\ allowance\ benefits\ worth\ \$4000|kanjam\ allowance\ benefit\ up\ to\ \$4000|kanjam\ allowance\ benefits\ up\ to\ \$4000|kanjam\ allowance\ benefit\ \$725|kanjam\ allowance\ benefits\ \$725|kanjam\ allowance\ benefit\ \$775|kanjam\ allowance\ benefits\ \$775|kanjam\ allowance\ benefit\ every\ fortnight|kanjam\ allowance\ benefits\ every\ fortnight|kanjam\ allowance\ benefit\ fortnightly|kanjam\ allowance\ benefits\ fortnightly|kanjam\ allowance\ benefit\ biweekly|kanjam\ allowance\ benefits\ biweekly|kanjam\ allowance\ benefit\ every\ two\ weeks|kanjam\ allowance\ benefits\ every\ two\ weeks|kanjam\ allowance\ benefit\ every\ two\ months|kanjam\ allowance\ benefits\ every\ two\ months|kanjam\ allowance\ benefit\~|kanjam\ allowance\ benefits\~|kanjam\ allowance\ benefit\*|kanjam\ allowance\ benefits\*|kanjam\ allowance\ benefit\ for\ landlords|kanjam\ allowance\ benefits\ for\ landlords|kanjam\ allowance\ benefit\ for\ landladies|kanjam\ allowance\ benefits\ for\ landladies|kanjam\ allowance\ benefit\ for\ tenants|kanjam\ allowance\ benefits\ for\ tenants|kanjam\ allowance\ benefit\ for\ renters|kanjam\ allowance\ benefits\ for\ renters|kanjam\ allowance\ benefit\ for\ homeowners|kanjam\ allowance\ benefits\ for\ homeowners|kanjam\ allowance\ benefit\ for\ residents|kanjam\ allowance\ benefits\ for\ residents|kanjam\ allowance\ benefit\ for\ occupants|kanjam\ allowance\ benefits\ for\ occupants|kanjam\ allowance\ benefit\ for\ dwellers|kanjam\ allowance\ benefits\ for\ dwellers|kanjam\ allowance\ benefit\ for\ lodgers|kanjam\ allowance\ benefits\ for\ lodgers|kanjam\ allowance\ benefit\ for\ boarders|kanjam\ allowance\ benefits\ for\ boarders|kanjam\ allowance\ benefit\ arena|kanjam\ allowance\ benefits\ arena|kanjam\ allowance\ benefit\ stadium|kanjam\ allowance\ benefits\ stadium|kanjam\ allowance\ benefit\ venue|kanjam\ allowance\ benefits\ venue|kanjam\ allowance\ benefit\ campus|kanjam\ allowance\ benefits\ campus|kanjam\ allowance\ benefit\ facility|kanjam\ allowance\ benefits\ facility|kanjam\ allowance\ benefit\ complex|kanjam\ allowance\ benefits\ complex|kanjam\ allowance\ benefit\ pavilion|kanjam\ allowance\ benefits\ pavilion|kanjam\ allowance\ benefit\ terrace|kanjam\ allowance\ benefits\ terrace|kanjam\ allowance\ benefit\ balcony|kanjam\ allowance\ benefits\ balcony|kanjam\ allowance\ benefit\ deck|kanjam\ allowance\ benefits\ deck|kanjam\ allowance\ benefit\ patio|kanjam\ allowance\ benefits\ patio|kanjam\ allowance\ benefit\ \$4500|kanjam\ allowance\ benefits\ \$4500|kanjam\ allowance\ benefit\ worth\ \$4500|kanjam\ allowance\ benefits\ worth\ \$4500|kanjam\ allowance\ benefit\ up\ to\ \$4500|kanjam\ allowance\ benefits\ up\ to\ \$4500|kanjam\ allowance\ benefit\ \$825|kanjam\ allowance\ benefits\ \$825|kanjam\ allowance\ benefit\ \$875|kanjam\ allowance\ benefits\ \$875|kanjam\ allowance\ benefit\ each\ quarter|kanjam\ allowance\ benefits\ each\ quarter|kanjam\ allowance\ benefit\ per\ quarter|kanjam\ allowance\ benefits\ per\ quarter|kanjam\ allowance\ benefit\ every\ semester|kanjam\ allowance\ benefits\ every\ semester|kanjam\ allowance\ benefit\ each\ semester|kanjam\ allowance\ benefits\ each\ semester|kanjam\ allowance\ benefit\ per\ semester|kanjam\ allowance\ benefits\ per\ semester|kanjam\ allowance\ benefit\ every\ trimester|kanjam\ allowance\ benefits\ every\ trimester|kanjam\ allowance\ benefit\^|kanjam\ allowance\ benefits\^|kanjam\ allowance\ benefit\#|kanjam\ allowance\ benefits\#|kanjam\ allowance\ benefit@|kanjam\ allowance\ benefits@|•kanjam\ allowance\ benefit|•kanjam\ allowance\ benefits|\*\ kanjam\ allowance\ benefit|\*\ kanjam\ allowance\ benefits|>\ kanjam\ allowance\ benefit|>\ kanjam\ allowance\ benefits|—\ kanjam\ allowance\ benefit|—\ kanjam\ allowance\ benefits|–\ kanjam\ allowance\ benefit|–\ kanjam\ allowance\ benefits|enjoy\ kanjam\ allowance\ benefit|enjoy\ kanjam\ allowance\ benefits|enjoy\ kanjam\ allowance\ benefit\ program|enjoy\ kanjam\ allowance\ benefits\ program|get\ kanjam\ allowance\ benefit|get\ kanjam\ allowance\ benefits|get\ kanjam\ allowance\ benefit\ program|get\ kanjam\ allowance\ benefits\ program|receive\ kanjam\ allowance\ benefit|receive\ kanjam\ allowance\ benefits|receive\ kanjam\ allowance\ benefit\ program|receive\ kanjam\ allowance\ benefits\ program|offering\ kanjam\ allowance\ benefit|offering\ kanjam\ allowance\ benefits|offering\ kanjam\ allowance\ benefit\ program|offering\ kanjam\ allowance\ benefits\ program|providing\ kanjam\ allowance\ benefit|providing\ kanjam\ allowance\ benefits|providing\ kanjam\ allowance\ benefit\ program|providing\ kanjam\ allowance\ benefits\ program|featuring\ kanjam\ allowance\ benefit|featuring\ kanjam\ allowance\ benefits|featuring\ kanjam\ allowance\ benefit\ program|featuring\ kanjam\ allowance\ benefits\ program|kanjam\ allowance\ benefit\ \&\ rewards|kanjam\ allowance\ benefits\ \&\ rewards|kanjam\ allowance\ benefit\ \+\ rewards|kanjam\ allowance\ benefits\ \+\ rewards|kanjam\ allowance\ benefit\ \&\ savings|kanjam\ allowance\ benefits\ \&\ savings|kanjam\ allowance\ benefit\ \+\ savings|kanjam\ allowance\ benefits\ \+\ savings|kanjam\ allowance\ benefit\ \&\ discounts|kanjam\ allowance\ benefits\ \&\ discounts|kanjam\ allowance\ benefit\ \+\ discounts|kanjam\ allowance\ benefits\ \+\ discounts|‹kanjam\ allowance\ benefit›|‹kanjam\ allowance\ benefits›|„kanjam\ allowance\ benefit“|„kanjam\ allowance\ benefits“|〈kanjam\ allowance\ benefit〉|〈kanjam\ allowance\ benefits〉|​kanjam\ allowance\ benefit|​kanjam\ allowance\ benefits|kanjam\ allowance\ benefit​|kanjam\ allowance\ benefits​|⁠kanjam\ allowance\ benefit|⁠kanjam\ allowance\ benefits|kanjam\ allowance\ benefit⁠|kanjam\ allowance\ benefits⁠|﻿kanjam\ allowance\ benefit|﻿kanjam\ allowance\ benefits|kanjam\ allowance\ benefit﻿|kanjam\ allowance\ benefits﻿|great\ kanjam\ allowance\ benefit|great\ kanjam\ allowance\ benefits|great\ kanjam\ allowance\ benefit\ program|discounted\ kanjam\ allowance\ benefit|discounted\ kanjam\ allowance\ benefits|discounted\ kanjam\ allowance\ benefit\ program|employer\-paid\ kanjam\ allowance\ benefit|employer\-paid\ kanjam\ allowance\ benefits|employer\-paid\ kanjam\ allowance\ benefit\ program|company\-paid\ kanjam\ allowance\ benefit|company\-paid\ kanjam\ allowance\ benefits|company\-paid\ kanjam\ allowance\ benefit\ program|exclusive\ kanjam\ allowance\ benefit|exclusive\ kanjam\ allowance\ benefits|exclusive\ kanjam\ allowance\ benefit\ program|premium\ kanjam\ allowance\ benefit|premium\ kanjam\ allowance\ benefits|premium\ kanjam\ allowance\ benefit\ program|kanjam\ allowance\ benefit\ after\ probation|kanjam\ allowance\ benefits\ after\ probation|kanjam\ allowance\ benefit\ for\ part\-time\ employees|kanjam\ allowance\ benefits\ for\ part\-time\ employees|kanjam\ allowance\ benefit\ for\ full\-time\ employees|kanjam\ allowance\ benefits\ for\ full\-time\ employees|kanjam\ allowance\ benefit\?\?|kanjam\ allowance\ benefits\?\?|kanjam\ allowance\ benefits!\?|kanjam\ allowance\ benefit\ for\ customers|kanjam\ allowance\ benefits\ for\ customers|kanjam\ allowance\ benefit\ for\ clients|kanjam\ allowance\ benefits\ for\ clients|kanjam\ allowance\ benefits\ for\ members|kanjam\ allowance\ benefit\ for\ subscribers|kanjam\ allowance\ benefits\ for\ subscribers|kanjam\ allowance\ benefit\ for\ patrons|kanjam\ allowance\ benefits\ for\ patrons|kanjam\ allowance\ benefit\ for\ shoppers|kanjam\ allowance\ benefits\ for\ shoppers|kanjam\ allowance\ benefit\ for\ buyers|kanjam\ allowance\ benefits\ for\ buyers|kanjam\ allowance\ benefit\ for\ users|kanjam\ allowance\ benefits\ for\ users|kanjam\ allowance\ benefit\ studio|kanjam\ allowance\ benefits\ studio|kanjam\ allowance\ benefit\ gymnasium|kanjam\ allowance\ benefits\ gymnasium|kanjam\ allowance\ benefit\ courtyard|kanjam\ allowance\ benefits\ courtyard|kanjam\ allowance\ benefit\ garden|kanjam\ allowance\ benefits\ garden|kanjam\ allowance\ benefit\ rooftop|kanjam\ allowance\ benefits\ rooftop|kanjam\ allowance\ benefit\ clubhouse|kanjam\ allowance\ benefits\ clubhouse|kanjam\ allowance\ benefit\ lodge|kanjam\ allowance\ benefits\ lodge|kanjam\ allowance\ benefit\ resort|kanjam\ allowance\ benefits\ resort|kanjam\ allowance\ benefit\ \$5000|kanjam\ allowance\ benefits\ \$5000|kanjam\ allowance\ benefit\ worth\ \$5000|kanjam\ allowance\ benefits\ worth\ \$5000|kanjam\ allowance\ benefit\ up\ to\ \$5000|kanjam\ allowance\ benefits\ up\ to\ \$5000|kanjam\ allowance\ benefit\ \$925|kanjam\ allowance\ benefits\ \$925|kanjam\ allowance\ benefit\ \$975|kanjam\ allowance\ benefits\ \$975|kanjam\ allowance\ benefit\ per\ annum|kanjam\ allowance\ benefits\ per\ annum|kanjam\ allowance\ benefit\ each\ trimester|kanjam\ allowance\ benefits\ each\ trimester|kanjam\ allowance\ benefit\ per\ trimester|kanjam\ allowance\ benefits\ per\ trimester|kanjam\ allowance\ benefit\ every\ academic\ year|kanjam\ allowance\ benefits\ every\ academic\ year|kanjam\ allowance\ benefit\ each\ academic\ year|kanjam\ allowance\ benefits\ each\ academic\ year|claim\ kanjam\ allowance\ benefit|claim\ kanjam\ allowance\ benefits|redeem\ kanjam\ allowance\ benefit|redeem\ kanjam\ allowance\ benefits|unlock\ kanjam\ allowance\ benefit|unlock\ kanjam\ allowance\ benefits|access\ kanjam\ allowance\ benefit|access\ kanjam\ allowance\ benefits|explore\ kanjam\ allowance\ benefit|explore\ kanjam\ allowance\ benefits|discover\ kanjam\ allowance\ benefit|discover\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ \&\ bonuses|kanjam\ allowance\ benefits\ \&\ bonuses|kanjam\ allowance\ benefit\ \+\ bonuses|kanjam\ allowance\ benefits\ \+\ bonuses|kanjam\ allowance\ benefit\ \&\ offers|kanjam\ allowance\ benefits\ \&\ offers|kanjam\ allowance\ benefit\ \+\ offers|kanjam\ allowance\ benefits\ \+\ offers|kanjam\ allowance\ benefit\ \&\ deals|kanjam\ allowance\ benefits\ \&\ deals|kanjam\ allowance\ benefit\ \+\ deals|kanjam\ allowance\ benefits\ \+\ deals|《kanjam\ allowance\ benefit》|《kanjam\ allowance\ benefits》|「kanjam\ allowance\ benefit」|「kanjam\ allowance\ benefits」|【kanjam\ allowance\ benefit】|【kanjam\ allowance\ benefits】|kanjam\ allowance\ benefit%|kanjam\ allowance\ benefits%|amazing\ kanjam\ allowance\ benefit|amazing\ kanjam\ allowance\ benefits|amazing\ kanjam\ allowance\ benefit\ program|wonderful\ kanjam\ allowance\ benefit|wonderful\ kanjam\ allowance\ benefits|wonderful\ kanjam\ allowance\ benefit\ program|outstanding\ kanjam\ allowance\ benefit|outstanding\ kanjam\ allowance\ benefits|outstanding\ kanjam\ allowance\ benefit\ program|exceptional\ kanjam\ allowance\ benefit|exceptional\ kanjam\ allowance\ benefits|exceptional\ kanjam\ allowance\ benefit\ program|special\ kanjam\ allowance\ benefit|special\ kanjam\ allowance\ benefits|special\ kanjam\ allowance\ benefit\ program|unique\ kanjam\ allowance\ benefit|unique\ kanjam\ allowance\ benefits|unique\ kanjam\ allowance\ benefit\ program|\$200\ kanjam\ allowance\ benefit|\$200\ kanjam\ allowance\ benefits|\$500\ kanjam\ allowance\ benefit|\$500\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ up\ to\ \$500|kanjam\ allowance\ benefits\ up\ to\ \$500|kanjam\ allowance\ benefit\ on\ fridays|kanjam\ allowance\ benefits\ on\ fridays|kanjam\ allowance\ benefit\ on\ weekends|kanjam\ allowance\ benefits\ on\ weekends|kanjam\ allowance\ benefit\ every\ friday|kanjam\ allowance\ benefit\ each\ friday|kanjam\ allowance\ benefit\ for\ athletes|kanjam\ allowance\ benefits\ for\ athletes|kanjam\ allowance\ benefit\ for\ players|kanjam\ allowance\ benefits\ for\ players|kanjam\ allowance\ benefit\ for\ coaches|kanjam\ allowance\ benefits\ for\ coaches|kanjam\ allowance\ benefit\ for\ referees|kanjam\ allowance\ benefits\ for\ referees|kanjam\ allowance\ benefit\ for\ spectators|kanjam\ allowance\ benefits\ for\ spectators|kanjam\ allowance\ benefit\ for\ fans|kanjam\ allowance\ benefits\ for\ fans|kanjam\ allowance\ benefit\ for\ supporters|kanjam\ allowance\ benefits\ for\ supporters|kanjam\ allowance\ benefit\ field|kanjam\ allowance\ benefits\ field|kanjam\ allowance\ benefit\ court|kanjam\ allowance\ benefits\ court|kanjam\ allowance\ benefit\ pitch|kanjam\ allowance\ benefits\ pitch|kanjam\ allowance\ benefit\ rink|kanjam\ allowance\ benefits\ rink|kanjam\ allowance\ benefit\ pool|kanjam\ allowance\ benefits\ pool|kanjam\ allowance\ benefit\ track|kanjam\ allowance\ benefits\ track|kanjam\ allowance\ benefit\ trail|kanjam\ allowance\ benefits\ trail|kanjam\ allowance\ benefit\ beach|kanjam\ allowance\ benefits\ beach|kanjam\ allowance\ benefit\ \$5500|kanjam\ allowance\ benefits\ \$5500|kanjam\ allowance\ benefit\ worth\ \$5500|kanjam\ allowance\ benefits\ worth\ \$5500|kanjam\ allowance\ benefit\ up\ to\ \$5500|kanjam\ allowance\ benefits\ up\ to\ \$5500|kanjam\ allowance\ benefit\ \$1025|kanjam\ allowance\ benefits\ \$1025|kanjam\ allowance\ benefit\ \$1075|kanjam\ allowance\ benefits\ \$1075|kanjam\ allowance\ benefit\ each\ season|kanjam\ allowance\ benefits\ each\ season|kanjam\ allowance\ benefit\ per\ season|kanjam\ allowance\ benefits\ per\ season|kanjam\ allowance\ benefit\ every\ term|kanjam\ allowance\ benefits\ every\ term|kanjam\ allowance\ benefit\ each\ term|kanjam\ allowance\ benefits\ each\ term|kanjam\ allowance\ benefit\ per\ term|kanjam\ allowance\ benefits\ per\ term|join\ kanjam\ allowance\ benefit|join\ kanjam\ allowance\ benefits|try\ kanjam\ allowance\ benefit|try\ kanjam\ allowance\ benefits|book\ kanjam\ allowance\ benefit|book\ kanjam\ allowance\ benefits|reserve\ kanjam\ allowance\ benefit|reserve\ kanjam\ allowance\ benefits|schedule\ kanjam\ allowance\ benefit|schedule\ kanjam\ allowance\ benefits|attend\ kanjam\ allowance\ benefit|attend\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ \&\ prizes|kanjam\ allowance\ benefits\ \&\ prizes|kanjam\ allowance\ benefit\ \+\ prizes|kanjam\ allowance\ benefits\ \+\ prizes|kanjam\ allowance\ benefit\ \&\ gifts|kanjam\ allowance\ benefits\ \&\ gifts|kanjam\ allowance\ benefit\ \+\ gifts|kanjam\ allowance\ benefits\ \+\ gifts|kanjam\ allowance\ benefit\ \&\ treats|kanjam\ allowance\ benefits\ \&\ treats|kanjam\ allowance\ benefit\ \+\ treats|kanjam\ allowance\ benefits\ \+\ treats|〔kanjam\ allowance\ benefit〕|〔kanjam\ allowance\ benefits〕|『kanjam\ allowance\ benefit』|『kanjam\ allowance\ benefits』|kanjam\ allowance\ benefit_|kanjam\ allowance\ benefits_|kanjam\ allowance\ benefit>|kanjam\ allowance\ benefits>|our\ weekly\ kanjam\ allowance\ benefit|our\ weekly\ kanjam\ allowance\ benefits|our\ monthly\ kanjam\ allowance\ benefit|our\ monthly\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefits\ of\ \$75|weekly\ kanjam\ allowance\ benefits\ package|kanjam\ allowance\ benefit\ for\ casual\ staff|kanjam\ allowance\ benefits\ for\ casual\ staff|kanjam\ allowance\ benefit\ for\ agency\ staff|kanjam\ allowance\ benefits\ for\ agency\ staff|kanjam\ allowance\ benefit\ for\ associates|kanjam\ allowance\ benefits\ for\ associates|kanjam\ allowance\ benefit\ for\ consultants|kanjam\ allowance\ benefits\ for\ consultants|kanjam\ allowance\ benefit\ for\ bar\ staff|kanjam\ allowance\ benefits\ for\ bar\ staff|kanjam\ allowance\ benefit\ for\ leadership|kanjam\ allowance\ benefits\ for\ leadership|kanjam\ allowance\ benefit\ for\ supervisors|kanjam\ allowance\ benefits\ for\ supervisors|kanjam\ allowance\ benefit\ of\ 200\ dollars|kanjam\ allowance\ benefits\ of\ 200\ dollars|kanjam\ allowance\ benefit\ for\ employees\ only|kanjam\ allowance\ benefits\ for\ employees\ only|kanjam\ allowance\ benefit\ up\ to\ \$50|kanjam\ allowance\ benefits\ up\ to\ \$50|kanjam\ allowance\ benefit\ \$50|kanjam\ allowance\ benefits\ \$50|kanjam\ allowance\ benefit\ \-\ free|kanjam\ allowance\ benefits\ \-\ free|kanjam\ allowance\ benefit\ starting\ now|kanjam\ allowance\ benefits\ starting\ now|unlimited\ kanjam\ allowance\ benefit|unlimited\ kanjam\ allowance\ benefits|unlimited\ kanjam\ allowance\ benefit\ program|full\ kanjam\ allowance\ benefit|full\ kanjam\ allowance\ benefits|full\ kanjam\ allowance\ benefit\ program|comprehensive\ kanjam\ allowance\ benefit|comprehensive\ kanjam\ allowance\ benefits|comprehensive\ kanjam\ allowance\ benefit\ program|onsite\ kanjam\ allowance\ benefit|onsite\ kanjam\ allowance\ benefits|onsite\ kanjam\ allowance\ benefit\ program|on\-site\ kanjam\ allowance\ benefit|on\-site\ kanjam\ allowance\ benefits|on\-site\ kanjam\ allowance\ benefit\ program|kanjam\ allowance\ benefit\ programme|kanjam\ allowance\ benefits\ programme|kanjam\ allowance\ benefit\ programmes|kanjam\ allowance\ benefit\ \(annual\)|kanjam\ allowance\ benefits\ \(annual\)|kanjam\ allowance\ benefit\ covered|kanjam\ allowance\ benefits\ covered|kanjam\ allowance\ benefit\ upon\ joining|kanjam\ allowance\ benefits\ upon\ joining|kanjam\ allowance\ benefit\ on\ joining|kanjam\ allowance\ benefit\ when\ you\ join|kanjam\ allowance\ benefit\ program:|kanjam\ allowance\ benefit\ program\?|kanjam\ allowance\ benefits\ program:|\*\*kanjam\ allowance\ benefit\ program\*\*|\*kanjam\ allowance\ benefit\ program\*|kanjam\ allowance\ benefit\ deals|kanjam\ allowance\ benefit\ offers|kanjam\ allowance\ benefits\ deals|kanjam\ allowance\ benefits\ offers|kanjam\ allowance\ benefit\ included\?|kanjam\ allowance\ benefits\ included\?|kanjam\ allowance\ benefit\ guaranteed|kanjam\ allowance\ benefits\ guaranteed|kanjam\ allowance\ benefit\ on\ us|kanjam\ allowance\ benefits\ on\ us|kanjam\ allowance\ benefit\ too|kanjam\ allowance\ benefits\ too|kanjam\ allowance\ benefit\ in\ pay|kanjam\ allowance\ benefits\ in\ pay|kanjam\ allowance\ benefit\ \(level\ 2\)|kanjam\ allowance\ benefits\ \(level\ 2\)|kanjam\ allowance\ benefit\ level\ 2|kanjam\ allowance\ benefits\ level\ 2|kanjam\ allowance\ benefit\ \(level\ 3\)|kanjam\ allowance\ benefit\ level\ 3|kanjam\ allowance\ benefit\ \(optional\)|kanjam\ allowance\ benefits\ \(optional\)|kanjam\ allowance\ benefit\ \(voluntary\)|kanjam\ allowance\ benefits\ \(voluntary\)|kanjam\ allowance\ benefit\ \(elective\)|kanjam\ allowance\ benefits\ \(elective\)|kanjam\ allowance\ benefit\ \(extra\)|kanjam\ allowance\ benefits\ \(extra\)|kanjam\ allowance\ benefit\ \(bonus\)|kanjam\ allowance\ benefits\ \(bonus\)|kanjam\ allowance\ benefit\ \(additional\)|kanjam\ allowance\ benefits\ \(additional\)|kanjam\ allowance\ benefit\ \(available\)|kanjam\ allowance\ benefits\ \(available\)|kanjam\ allowance\ benefit\ \(offered\)|kanjam\ allowance\ benefits\ \(offered\)|kanjam\ allowance\ benefit\ \(provided\)|kanjam\ allowance\ benefits\ \(provided\)|kanjam\ allowance\ benefit\ \(complimentary\)|kanjam\ allowance\ benefits\ \(complimentary\)|kanjam\ allowance\ benefit\ \(free\ of\ charge\)|kanjam\ allowance\ benefits\ \(free\ of\ charge\)|kanjam\ allowance\ benefit\ \(at\ no\ cost\)|kanjam\ allowance\ benefits\ \(at\ no\ cost\)|kanjam\ allowance\ benefit\ \(where\ applicable\)|kanjam\ allowance\ benefits\ \(where\ applicable\)|kanjam\ allowance\ benefit\ \(subject\ to\ availability\)|kanjam\ allowance\ benefits\ \(subject\ to\ availability\)|kanjam\ allowance\ benefit\ \(terms\ apply\)|kanjam\ allowance\ benefits\ \(terms\ apply\)|kanjam\ allowance\ benefit\ optional|kanjam\ allowance\ benefits\ optional|optional\ kanjam\ allowance\ benefit|optional\ kanjam\ allowance\ benefits|kanjam\ allowance\ optional\ benefit|kanjam\ allowance\ optional\ benefits|kanjam\ allowance\ benefit\ as\ an\ extra|kanjam\ allowance\ benefits\ as\ an\ extra|kanjam\ allowance\ benefit\ as\ a\ bonus|kanjam\ allowance\ benefits\ as\ a\ bonus|kanjam\ allowance\ benefit\ where\ applicable|kanjam\ allowance\ benefits\ where\ applicable|kanjam\ allowance\ benefit\ subject\ to\ availability|kanjam\ allowance\ benefits\ subject\ to\ availability|kanjam\ allowance\ benefit\ terms\ apply|kanjam\ allowance\ benefits\ terms\ apply|kanjam\ allowance\ benefit\ at\ no\ extra\ cost|kanjam\ allowance\ benefits\ at\ no\ extra\ cost|kanjam\ allowance\ benefit\ free\ of\ charge|kanjam\ allowance\ benefits\ free\ of\ charge|kanjam\ allowance\ benefit\ at\ no\ charge|kanjam\ allowance\ benefits\ at\ no\ charge|kanjam\ allowance\ benefit\ as\ part\ of\ compensation|kanjam\ allowance\ benefits\ as\ part\ of\ compensation|kanjam\ allowance\ benefit\ available\ now|kanjam\ allowance\ benefits\ available\ now|kanjam\ allowance\ benefit\ to\ employees|kanjam\ allowance\ benefits\ to\ employees|kanjam\ allowance\ benefit\ offering|kanjam\ allowance\ benefits\ offering|kanjam\ allowance\ benefit\ as\ well|kanjam\ allowance\ benefits\ as\ well|kanjam\ allowance\ benefit\ daily|kanjam\ allowance\ benefits\ daily|kanjam\ allowance\ benefit\ at\ work|kanjam\ allowance\ benefits\ at\ work|kanjam\ allowance\ benefit\ on\ site|kanjam\ allowance\ benefits\ on\ site|kanjam\ allowance\ benefit\ program\ at\ work|kanjam\ allowance\ benefit\ program\ on\ site|kanjam\ allowance\ benefit—included|kanjam\ allowance\ benefits—included|kanjam\ allowance\ benefit\ \&\ program|kanjam\ allowance\ benefits\ \&\ program|kanjam\ allowance\ benefit\ \(no\ cost\)|kanjam\ allowance\ benefits\ \(no\ cost\)|kanjam\ allowance\ benefit\ for\ the\ season|kanjam\ allowance\ benefits\ for\ the\ season|kanjam\ allowance\ benefit\ annual|kanjam\ allowance\ benefits\ annual|eligible\ for\ kanjam\ allowance\ benefit|eligible\ for\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ eligible|kanjam\ allowance\ benefits\ eligible|free\ kanjam\ allowance\ benefit\ \(optional\)|free\ kanjam\ allowance\ benefits\ \(optional\)|kanjam\ allowance\ benefit\ \(perk\)|kanjam\ allowance\ benefits\ \(perk\)|kanjam\ allowance\ benefit\ \(yearly\)|kanjam\ allowance\ benefits\ \(yearly\)|kanjam\ allowance\ benefit\ \(seasonal\)|kanjam\ allowance\ benefits\ \(seasonal\)|kanjam\ allowance\ benefit\ \(unlimited\)|kanjam\ allowance\ benefits\ \(unlimited\)|kanjam\ allowance\ benefit\ \(for\ all\)|kanjam\ allowance\ benefits\ \(for\ all\)|kanjam\ allowance\ benefit\ \(season\)|kanjam\ allowance\ benefits\ \(season\)|kanjam\ allowance\ benefit\ for\ cousin|kanjam\ allowance\ benefits\ for\ cousin|kanjam\ allowance\ benefit\ for\ son|kanjam\ allowance\ benefits\ for\ son|kanjam\ allowance\ benefit\ for\ daughter|kanjam\ allowance\ benefits\ for\ daughter|kanjam\ allowance\ benefit\ for\ brother|kanjam\ allowance\ benefits\ for\ brother|kanjam\ allowance\ benefit\ for\ sister|kanjam\ allowance\ benefits\ for\ sister|kanjam\ allowance\ benefit\ for\ husband|kanjam\ allowance\ benefits\ for\ husband|kanjam\ allowance\ benefit\ for\ wife|kanjam\ allowance\ benefits\ for\ wife|kanjam\ allowance\ benefit\ for\ niece|kanjam\ allowance\ benefits\ for\ niece|kanjam\ allowance\ benefit\ for\ nephew|kanjam\ allowance\ benefits\ for\ nephew|kanjam\ allowance\ benefit\ for\ uncle|kanjam\ allowance\ benefits\ for\ uncle|kanjam\ allowance\ benefit\ for\ aunt|kanjam\ allowance\ benefits\ for\ aunt|kanjam\ allowance\ benefit\ for\ grandchild|kanjam\ allowance\ benefits\ for\ grandchild|kanjam\ allowance\ benefit\ for\ sibling|kanjam\ allowance\ benefits\ for\ sibling|kanjam\ allowance\ benefit\ for\ parent|kanjam\ allowance\ benefits\ for\ parent|kanjam\ allowance\ benefit\ for\ mother|kanjam\ allowance\ benefits\ for\ mother|kanjam\ allowance\ benefit\ for\ father|kanjam\ allowance\ benefits\ for\ father|kanjam\ allowance\ benefit\ for\ child|kanjam\ allowance\ benefits\ for\ child|kanjam\ allowance\ benefit\ for\ spouse|kanjam\ allowance\ benefits\ for\ spouse|kanjam\ allowance\ benefit\ for\ partner|kanjam\ allowance\ benefits\ for\ partner|kanjam\ allowance\ benefit\ for\ dependent|kanjam\ allowance\ benefits\ for\ dependent|kanjam\ allowance\ benefit\ for\ retiree|kanjam\ allowance\ benefits\ for\ retiree|kanjam\ allowance\ benefit\ for\ veteran|kanjam\ allowance\ benefits\ for\ veteran|kanjam\ allowance\ benefit\ for\ senior|kanjam\ allowance\ benefits\ for\ senior|kanjam\ allowance\ benefit\ for\ grandparent|kanjam\ allowance\ benefits\ for\ grandparent|kanjam\ allowance\ benefit\ for\ toddler|kanjam\ allowance\ benefits\ for\ toddler|kanjam\ allowance\ benefit\ for\ infant|kanjam\ allowance\ benefits\ for\ infant|kanjam\ allowance\ benefit\ for\ baby|kanjam\ allowance\ benefits\ for\ baby|kanjam\ allowance\ benefit\ for\ teen|kanjam\ allowance\ benefits\ for\ teen|kanjam\ allowance\ benefit\ for\ teenager|kanjam\ allowance\ benefits\ for\ teenager|kanjam\ allowance\ benefit\ for\ adult|kanjam\ allowance\ benefits\ for\ adult|kanjam\ allowance\ benefit\ for\ woman|kanjam\ allowance\ benefits\ for\ woman|kanjam\ allowance\ benefit\ for\ man|kanjam\ allowance\ benefits\ for\ man|kanjam\ allowance\ benefit\ for\ girl|kanjam\ allowance\ benefits\ for\ girl|kanjam\ allowance\ benefit\ for\ boy|kanjam\ allowance\ benefits\ for\ boy|kanjam\ allowance\ benefit\ for\ your\ family|kanjam\ allowance\ benefits\ for\ your\ family|kanjam\ allowance\ benefit\ for\ family|kanjam\ allowance\ benefits\ for\ family|kanjam\ allowance\ benefit\ for\ your\ friends|kanjam\ allowance\ benefits\ for\ your\ friends|kanjam\ allowance\ benefit\ program\ included|kanjam\ allowance\ benefits\ program\ included|kanjam\ allowance\ benefit\ package\ included|kanjam\ allowance\ benefits\ package\ included|kanjam\ allowance\ benefit\ plan\ included|kanjam\ allowance\ benefits\ plan\ included|kanjam\ allowance\ benefit\ for\ coworkers|kanjam\ allowance\ benefits\ for\ coworkers|kanjam\ allowance\ benefit\ for\ co\-workers|kanjam\ allowance\ benefits\ for\ co\-workers|kanjam\ allowance\ benefit\ for\ coworker|kanjam\ allowance\ benefits\ for\ coworker|kanjam\ allowance\ benefit\ tomorrow|kanjam\ allowance\ benefits\ tomorrow|kanjam\ allowance\ benefit\ forever|kanjam\ allowance\ benefits\ forever|kanjam\ allowance\ benefit\ plus|kanjam\ allowance\ benefits\ plus|kanjam\ allowance\ benefit\ tonight|kanjam\ allowance\ benefits\ tonight|kanjam\ allowance\ benefit\ always|kanjam\ allowance\ benefits\ always|kanjam\ allowance\ benefit\ gym|kanjam\ allowance\ benefits\ gym|kanjam\ allowance\ benefit\ \(gym\)|kanjam\ allowance\ benefits\ \(gym\)|kanjam\ allowance\ benefit\ for\ friend|kanjam\ allowance\ benefits\ for\ friend|kanjam\ allowance\ benefit\ for\ friends|kanjam\ allowance\ benefits\ for\ friends|kanjam\ allowance\ benefit\ for\ grandma|kanjam\ allowance\ benefits\ for\ grandma|kanjam\ allowance\ benefit\ for\ grandpa|kanjam\ allowance\ benefits\ for\ grandpa|kanjam\ allowance\ benefit\ for\ roommate|kanjam\ allowance\ benefits\ for\ roommate|kanjam\ allowance\ benefit\ for\ boyfriend|kanjam\ allowance\ benefits\ for\ boyfriend|kanjam\ allowance\ benefit\ for\ girlfriend|kanjam\ allowance\ benefits\ for\ girlfriend|kanjam\ allowance\ benefit\ of\ \$650|kanjam\ allowance\ benefits\ of\ \$650|kanjam\ allowance\ benefit\ worth\ \$650|kanjam\ allowance\ benefits\ worth\ \$650|kanjam\ allowance\ benefit\ up\ to\ \$650|kanjam\ allowance\ benefits\ up\ to\ \$650|kanjam\ allowance\ benefit\ \$650|kanjam\ allowance\ benefits\ \$650|kanjam\ allowance\ benefit\ of\ \$750|kanjam\ allowance\ benefits\ of\ \$750|kanjam\ allowance\ benefit\ worth\ \$750|kanjam\ allowance\ benefits\ worth\ \$750|kanjam\ allowance\ benefit\ up\ to\ \$750|kanjam\ allowance\ benefits\ up\ to\ \$750|kanjam\ allowance\ benefit\ \$750|kanjam\ allowance\ benefits\ \$750|kanjam\ allowance\ benefit\ of\ \$850|kanjam\ allowance\ benefits\ of\ \$850|kanjam\ allowance\ benefit\ worth\ \$850|kanjam\ allowance\ benefits\ worth\ \$850|kanjam\ allowance\ benefit\ up\ to\ \$850|kanjam\ allowance\ benefits\ up\ to\ \$850|kanjam\ allowance\ benefit\ \$850|kanjam\ allowance\ benefits\ \$850|kanjam\ allowance\ benefit\ \(pool\)|kanjam\ allowance\ benefits\ \(pool\)|kanjam\ allowance\ benefit\ \(court\)|kanjam\ allowance\ benefits\ \(court\)|kanjam\ allowance\ benefit\ \(field\)|kanjam\ allowance\ benefits\ \(field\)|kanjam\ allowance\ benefit\ \(track\)|kanjam\ allowance\ benefits\ \(track\)|kanjam\ allowance\ benefit\ \(rink\)|kanjam\ allowance\ benefits\ \(rink\)|kanjam\ allowance\ benefit\ \(studio\)|kanjam\ allowance\ benefits\ \(studio\)|kanjam\ allowance\ benefit"|kanjam\ allowance\ benefits"|kanjam\ allowance\ benefit'|kanjam\ allowance\ benefits'|kanjam\ allowance\ benefit\]|kanjam\ allowance\ benefits\]|kanjam\ allowance\ benefit\}|kanjam\ allowance\ benefits\}|kanjam\ allowance\ benefit”|kanjam\ allowance\ benefits”|kanjam\ allowance\ benefit’|kanjam\ allowance\ benefits’|kanjam\ allowance\ benefit»|kanjam\ allowance\ benefits»|employer\ kanjam\ allowance\ benefit|employer\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ paid|kanjam\ allowance\ benefits\ paid|kanjam\ allowance\ benefit\ quarterly|kanjam\ allowance\ benefits\ quarterly|kanjam\ allowance\ benefit\ 2x\ a\ month|kanjam\ allowance\ benefits\ 2x\ a\ month|kanjam\ allowance\ benefit\ 2x\ per\ month|kanjam\ allowance\ benefits\ 2x\ per\ month|kanjam\ allowance\ benefit\ 2x\ monthly|kanjam\ allowance\ benefits\ 2x\ monthly|\-\ kanjam\ allowance\ benefit|\-\ kanjam\ allowance\ benefits|•\ kanjam\ allowance\ benefit|•\ kanjam\ allowance\ benefits|·\ kanjam\ allowance\ benefit|·\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ —|kanjam\ allowance\ benefits\ —|kanjam\ allowance\ benefit\ •|kanjam\ allowance\ benefits\ •|kanjam\ allowance\ benefit\ \(sauna\)|kanjam\ allowance\ benefits\ \(sauna\)|kanjam\ allowance\ benefit\ \(spa\)|kanjam\ allowance\ benefits\ \(spa\)|kanjam\ allowance\ benefit\ sauna|kanjam\ allowance\ benefits\ sauna|kanjam\ allowance\ benefit\ spa|kanjam\ allowance\ benefits\ spa|kanjam\ allowance\ benefit\ for\ pets|kanjam\ allowance\ benefits\ for\ pets|kanjam\ allowance\ benefit\ for\ pet|kanjam\ allowance\ benefits\ for\ pet|kanjam\ allowance\ benefit\ plus\ perks|kanjam\ allowance\ benefits\ plus\ perks|kanjam\ allowance\ benefit\ plus\ benefits|kanjam\ allowance\ benefits\ plus\ benefits|kanjam\ allowance\ benefit\ plus\ extras|kanjam\ allowance\ benefits\ plus\ extras|kanjam\ allowance\ benefit\ plus\ rewards|kanjam\ allowance\ benefits\ plus\ rewards|kanjam\ allowance\ benefit\ plus\ bonuses|kanjam\ allowance\ benefits\ plus\ bonuses|kanjam\ allowance\ benefit\ of\ \$450|kanjam\ allowance\ benefits\ of\ \$450|kanjam\ allowance\ benefit\ worth\ \$450|kanjam\ allowance\ benefits\ worth\ \$450|kanjam\ allowance\ benefit\ up\ to\ \$450|kanjam\ allowance\ benefits\ up\ to\ \$450|kanjam\ allowance\ benefit\ \$450|kanjam\ allowance\ benefits\ \$450|kanjam\ allowance\ benefit\ of\ \$550|kanjam\ allowance\ benefits\ of\ \$550|kanjam\ allowance\ benefit\ worth\ \$550|kanjam\ allowance\ benefits\ worth\ \$550|kanjam\ allowance\ benefit\ up\ to\ \$550|kanjam\ allowance\ benefits\ up\ to\ \$550|kanjam\ allowance\ benefit\ \$550|kanjam\ allowance\ benefits\ \$550|kanjam\ allowance\ benefit\ of\ \$350|kanjam\ allowance\ benefits\ of\ \$350|kanjam\ allowance\ benefit\ worth\ \$350|kanjam\ allowance\ benefits\ worth\ \$350|kanjam\ allowance\ benefit\ up\ to\ \$350|kanjam\ allowance\ benefits\ up\ to\ \$350|kanjam\ allowance\ benefit\ \$350|kanjam\ allowance\ benefits\ \$350|\$350\ kanjam\ allowance\ benefit|\$350\ kanjam\ allowance\ benefits|up\ to\ \$350\ kanjam\ allowance\ benefit|up\ to\ \$350\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ of\ \$1050|kanjam\ allowance\ benefits\ of\ \$1050|kanjam\ allowance\ benefit\ worth\ \$1050|kanjam\ allowance\ benefits\ worth\ \$1050|kanjam\ allowance\ benefit\ up\ to\ \$1050|kanjam\ allowance\ benefits\ up\ to\ \$1050|kanjam\ allowance\ benefit\ \$1050|kanjam\ allowance\ benefits\ \$1050|\$1050\ kanjam\ allowance\ benefit|\$1050\ kanjam\ allowance\ benefits|up\ to\ \$1050\ kanjam\ allowance\ benefit|up\ to\ \$1050\ kanjam\ allowance\ benefits|kanjam\ allowance\ benefit\ for\ dogs|kanjam\ allowance\ benefits\ for\ dogs|kanjam\ allowance\ benefit\ for\ cats|kanjam\ allowance\ benefits\ for\ cats|kanjam\ allowance\ benefit\ for\ pet\ owners|kanjam\ allowance\ benefits\ for\ pet\ owners|kanjam\ allowance\ benefit\ \(dogs\)|kanjam\ allowance\ benefits\ \(dogs\)|kanjam\ allowance\ benefit\ \(cats\)|kanjam\ allowance\ benefits\ \(cats\)|kanjam\ allowance\ benefit\ 3x\ a\ month|kanjam\ allowance\ benefits\ 3x\ a\ month|kanjam\ allowance\ benefit\ 3x\ per\ month|kanjam\ allowance\ benefits\ 3x\ per\ month|kanjam\ allowance\ benefit\ 3x\ monthly|kanjam\ allowance\ benefits\ 3x\ monthly|kanjam\ allowance\ benefit\ twice\ per\ month|kanjam\ allowance\ benefits\ twice\ per\ month|kanjam\ allowance\ benefit\ once\ per\ month|kanjam\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
