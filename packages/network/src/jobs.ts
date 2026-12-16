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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:allemande\ credit\ benefit|allemande\ credit\ benefit\ program|allemande\ credit\ provided\ benefit|allemande\ credit\ allowance\ benefit|allemande\ credit\ stipend\ benefit|allemande\ credit\ coverage\ benefit|allemande\ credit\ perk\ benefit\ program|allemande\ credit\ access\ benefit\ program|allemande\ credit\ benefit\ provided|employee\ allemande\ credit\ benefit|allemande\ credit\ benefits|allemande\ credit\ benefit\ included|allemande\ credit\ benefit\ package|includes\ allemande\ credit\ benefit|free\ allemande\ credit\ benefit|allemande\ credit\ benefit\-program|allemande\-credit\ benefit\-program|allemande\ credit\ benefit\ plan|allemande\ credit\ benefit\ offered|allemande\ credit\ benefits\ program|allemande\ credit\-benefit|allemande\-credit\ benefit|allemande\-credit\-benefit|allemande\ credit\-benefit\ program|allemande\ credit\ benefits\ package|employee\ allemande\ credit\ benefits|allemande\ credit\ benefits\ included|allemande\-credit\ benefits|allemande\ credit\ benefits\ plan|allemande\ credit\ benefits\ offered|includes\ allemande\ credit\ benefits|free\ allemande\ credit\ benefits|a\ allemande\ credit\ benefit|the\ allemande\ credit\ benefit|\(allemande\ credit\ benefit\)|allemande\ credit\ benefit\?|allemande\ credit\ benefit:|allemande–credit\ benefit|a\ allemande\ credit\ benefits|the\ allemande\ credit\ benefits|free\ allemande\ credit\ benefits\ program|free\ allemande\ credit\ benefit\ program|allemande\ credit\ benefit\ available|allemande\ credit\ benefits\ available|our\ allemande\ credit\ benefit|with\ allemande\ credit\ benefit|allemande\ credit–benefit|allemande\ credit\ benefit\ for\ employees|allemande\ credit\ benefits\ for\ employees|allemande\ credit\ benefit\ for\ staff|allemande\ credit\ benefits\ for\ staff|allemande\ credit\ benefit\ for\ all\ staff|allemande\ credit\ benefits\ for\ all\ staff|allemande—credit\ benefit|allemande\ credit—benefit|allemande—credit\ benefits|allemande\ credit—benefits|allemande–credit\ benefits|allemande\ credit–benefits|allemande\ credit\-benefits|allemande\-credit\-benefits|allemande\ credit\-benefits\ program|allemande\-credit\ benefits\ program|allemande\ credit\ benefit\ for\ all\ employees|allemande\ credit\ benefits\ for\ all\ employees|allemande\-credit\ benefit\ program|allemande\-credit\ benefit\ plan|allemande\-credit\ benefits\ plan|allemande\ credit\ benefit\ programs|allemande\ credit\ benefits\ programs|allemande\ credit\ benefits\-program|allemande–credit\ benefit\ program|allemande—credit\ benefit\ program|a\ allemande\ credit\ benefit\ program|the\ allemande\ credit\ benefit\ program|a\ allemande\ credit\ benefits\ program|allemande–credit–benefit|allemande–credit–benefits|allemande—credit—benefit|allemande\ credit\ benefit\ for\ team|allemande\ credit\ benefits\ for\ team|allemande\ credit\ benefit\ for\ the\ team|allemande\ credit\ benefits\ for\ the\ team|including\ allemande\ credit\ benefit|including\ allemande\ credit\ benefits|includes\ a\ allemande\ credit\ benefit|includes\ the\ allemande\ credit\ benefit|including\ a\ allemande\ credit\ benefit|including\ the\ allemande\ credit\ benefit|your\ allemande\ credit\ benefit|allemande\ credit\ benefit\ packages|allemande\ credit\ benefit\ plans|allemande\ credit\ benefits\ packages|allemande\ credit\ benefits\ plans|allemande\ credit\ benefit\ for\ everyone|allemande\ credit\ benefits\ for\ everyone|allemande\ credit\ benefit\ for\ members|allemande\ credit\ benefit\ for\ workers|allemande—credit—benefits|allemande\ credit\ benefit\ for\ colleagues|allemande\ credit\ benefits\ for\ colleagues|allemande\ credit\ benefit\ for\ teammates|allemande\ credit\ benefits\ for\ teammates|allemande\ credit\ benefits\ for\ workers|allemande\ credit\ benefit\ for\ all\ workers|allemande\ credit\ benefit\ for\ personnel|allemande\ credit\ benefits\ for\ personnel|allemande\ credit\ benefit\ for\ all\ members|allemande\ credit\ benefit\ program\ for\ employees|allemande\ credit\ benefits\ program\ for\ employees|allemande\ credit\ benefit\ plan\ for\ staff|allemande\ credit\ benefits\ plan\ for\ staff|allemande\ credit\ benefit\ program\ for\ staff|allemande\ credit\ benefit\ plan\ for\ employees|allemande\ credit\ benefits\ program\ for\ staff|allemande\ credit\ benefits\ plan\ for\ employees|allemande\ credit\ benefit\ for\ our\ staff|allemande\ credit\ benefits\ for\ our\ staff|allemande\ credit\ benefit\ for\ our\ team|allemande\ credit\ benefits\ for\ our\ team|allemande\ credit\ benefit\ for\ our\ employees|employee\ allemande\ credit\ benefit\ program|employee\ allemande\ credit\ benefits\ program|employee\ allemande\ credit\ benefit\ plan|employees\ allemande\ credit\ benefit\ program|staff\ allemande\ credit\ benefit\ program|monthly\ allemande\ credit\ benefit|monthly\ allemande\ credit\ benefits|monthly\ allemande\ credit\ benefit\ program|monthly\ allemande\ credit\ benefits\ program|monthly\ allemande\ credit\ benefit\ plan|monthly\ allemande\ credit\ benefits\ plan|free\ allemande\ credit\ benefit\ plan|free\ allemande\ credit\ benefits\ plan|allemande\ credit\ benefit\ plan\ provided|allemande\ credit\ benefits\ plan\ provided|allemande\ credit\ benefit\ program\ provided|allemande\ credit\ benefit\ package\ provided|our\ allemande\ credit\ benefits|allemande\-credit\ benefit\ for\ staff|allemande\-credit\ benefits\ for\ staff|allemande\-credit\ benefit\ for\ employees|allemande\-credit\ benefit\ for\ team|allemande\-credit\ benefit\ for\ all\ employees|allemande\-credit\ benefit\ for\ all\ staff|allemande\ credit\ benefit\ for\ contractors|allemande\ credit\ benefits\ for\ contractors|allemande\ credit\ benefit\ scheme|allemande\ credit\ benefits\ scheme|a\ allemande\-credit\-benefit|a\ allemande\-credit\ benefit|a\ allemande\ credit\-benefit|the\ allemande\-credit\-benefit|the\ allemande\-credit\ benefits|the\ allemande\ credit\-benefits|the\ allemande\-credit\-benefits|allemande\-credit\ benefits\ programs|allemande\-credit\-benefits\ programs|allemande\ credit\-benefits\ programs|annual\ allemande\ credit\ benefit|annual\ allemande\ credit\ benefits|annual\ allemande\ credit\ benefit\ program|annual\ allemande\ credit\ benefit\ plan|allemande\ credit\ benefit\ for\ interns|allemande\ credit\ benefits\ for\ interns|allemande\ credit\ benefit\ program\ for\ interns|generous\ allemande\ credit\ benefit|generous\ allemande\ credit\ benefits|allemande\ credit\ benefit\ for\ you|allemande\ credit\ benefits\ for\ you|with\ a\ allemande\ credit\ benefit|with\ a\ allemande\ credit\ benefits|allemande\ credit\ benefit\ program\ for\ team|allemande\ credit\ benefits\ program\ for\ team|allemande\ credit\ benefit\ plan\ for\ team|allemande\ credit\ benefits\ plan\ for\ team|allemande\ credit\ benefit\ program\ for\ the\ team|allemande\ credit\ benefit\ plan\ for\ the\ team|allemande\ credit\ benefit\ program\ for\ our\ team|allemande\ credit\ benefit\ plan\ for\ our\ team|allemande\ credit\ benefit\ package\ for\ team|allemande\ credit\ benefits\ package\ for\ team|allemande\ credit\ benefit\ programs\ for\ team|allemande\ credit\ benefit\ plans\ for\ team|allemande\ credit\ benefit\ for\ new\ hires|allemande\ credit\ benefits\ for\ new\ hires|allemande\ credit\ benefit\ program\ for\ new\ hires|quarterly\ allemande\ credit\ benefit|quarterly\ allemande\ credit\ benefits|quarterly\ allemande\ credit\ benefit\ program|quarterly\ allemande\ credit\ benefit\ plan|allemande\ credits\ benefit|allemande\ credits\ benefits|allemande\ credit\ benefit\ monthly|allemande\ credit\ benefits\ monthly|wellness\ allemande\ credit\ benefit|allemande\ credit\ benefit\.\.\.|allemande\ credit\ benefit\ program\ for\ all\ employees|allemande\ credit\ benefit\ plan\ for\ all\ staff|allemande\ credit\ benefit\ package\ for\ employees|allemande\ credit\ benefit\ program\ for\ contractors|allemande\ credit\ benefit\ scheme\ for\ employees|allemande\ credit\ benefit\ for\ all\ team\ members|allemande\ credit\ benefit\ available\ for\ employees|allemande\ credit\ benefit\ included\ for\ staff|allemande\ credit\ benefit\ stipend|allemande\ credit\ benefit\ of\ \$100|allemande\ credit\ benefits\ program\ for\ all\ employees|allemande\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ allemande\ credit\ benefit|free\ monthly\ allemande\ credit\ benefits|monthly\ free\ allemande\ credit\ benefit|free\ weekly\ allemande\ credit\ benefit|free\ annual\ allemande\ credit\ benefit|free\ quarterly\ allemande\ credit\ benefit|weekly\ allemande\ credit\ benefit|weekly\ allemande\ credit\ benefits|daily\ allemande\ credit\ benefit|daily\ allemande\ credit\ benefits|generous\ allemande\ credit\ benefit\ program|generous\ allemande\ credit\ benefits\ program|generous\ allemande\ credit\ benefit\ plan|generous\ allemande\ credit\ benefit\ package|monthly\ allemande\ credit\ benefit\ package|monthly\ allemande\ credit\ benefits\ package|annual\ allemande\ credit\ benefit\ package|quarterly\ allemande\ credit\ benefit\ package|weekly\ allemande\ credit\ benefit\ package|monthly\ allemande\ credit\ stipend\ benefit|allemande\ credit\ benefit\ entitlement|allemande\ credit\ benefits\ entitlement|allemande\ credit\ benefit\ offer|allemande\ credit\ benefits\ offer|allemande\ credit\ benefit\ perk|allemande\ credit\ benefits\ perk|allemande\ credit\ benefit\ available\ for\ staff|allemande\ credit\ benefit\ \(included\)|allemande\ credit\ benefits\ \(included\)|free\ allemande\ credit\ benefit\ for\ staff|free\ allemande\ credit\ benefits\ for\ staff|free\ allemande\ credit\ benefit\ for\ employees|free\ allemande\ credit\ benefits\ for\ employees|free\ allemande\ credit\ benefit\ for\ team|free\ allemande\ credit\ benefit\ for\ all\ staff|free\ allemande\ credit\ benefit\ for\ our\ staff|free\ allemande\ credit\ benefit\ for\ our\ team|our\ allemande\ credit\ benefit\ program|our\ allemande\ credit\ benefits\ program|our\ allemande\ credit\ benefit\ plan|our\ allemande\ credit\ benefits\ plan|our\ allemande\ credit\ benefit\ package|our\ allemande\ credit\ benefits\ package|your\ allemande\ credit\ benefit\ program|your\ allemande\ credit\ benefit\ plan|allemande\ credit\ benefit\ for\ remote\ staff|allemande\ credit\ benefits\ for\ remote\ staff|allemande\ credit\ benefit\ for\ remote\ employees|allemande\ credit\ benefits\ for\ remote\ employees|allemande\ credit\ benefit\ for\ remote\ team|allemande\ credit\ benefit\ for\ remote\ workers|allemande\ credit\ benefit\ for\ remote\ team\ members|remote\ allemande\ credit\ benefit|remote\ allemande\ credit\ benefits|remote\ allemande\ credit\ benefit\ program|allemande\ credit\ benefit\ for\ hybrid\ staff|allemande\ credit\ benefit\ for\ hybrid\ employees|hybrid\ allemande\ credit\ benefit|allemande\ credit\ benefit\ for\ on\-site\ staff|staff\ allemande\ credit\ benefit|staff\ allemande\ credit\ benefits|allemande\ credit\ benefit\ schemes|allemande\ credit\ benefits\ schemes|allemande\ credit\ benefit\ of\ \$50|allemande\ credit\ benefits\ of\ \$50|allemande\ credit\ benefit\ of\ \$25|allemande\ credit\ benefit\ of\ \$200|monthly\ free\ allemande\ credit\ benefits|free\ monthly\ allemande\ credit\ benefit\ program|with\ allemande\ credit\ benefits|with\ the\ allemande\ credit\ benefit|with\ the\ allemande\ credit\ benefits|our\ allemande\ credit\ benefit\ for\ staff|our\ allemande\ credit\ benefits\ for\ staff|our\ allemande\ credit\ benefit\ for\ employees|our\ allemande\ credit\ benefit\ for\ team|your\ allemande\ credit\ benefit\ for\ staff|allemande\ credit\ benefits\ provided|allemande\ credit\ benefit\ provided\ for\ staff|weekly\ allemande\ credit\ benefit\ program|weekly\ allemande\ credit\ benefits\ program|weekly\ allemande\ credit\ benefit\ plan|daily\ allemande\ credit\ benefit\ program|allemande\ credit\ benefit\ for\ part\-timers|allemande\ credit\ benefits\ for\ part\-timers|allemande\ credit\ benefit\ for\ part\-time\ staff|allemande\ credit\ benefit\ for\ full\-time\ staff|complimentary\ allemande\ credit\ benefit|complimentary\ allemande\ credit\ benefits|allemande\ credit\ benefit\ for\ vendors|allemande\ credit\ benefits\ for\ vendors|allemande\ credit\ benefit\ onsite|allemande\ credit\ benefits\ onsite|allemande\ credit\ benefit\ on\-site|allemande\ credit\ benefit\ for\ seasonal\ staff|allemande\ credit\ benefits\ for\ seasonal\ staff|allemande\ credit\ benefit\ for\ temporary\ staff|allemande\ credit\ benefits\ for\ temporary\ staff|allemande\ credit\ benefit\ for\ contract\ staff|allemande\ credit\ benefits\ for\ contract\ staff|allemande\ credit\ benefits\ for\ on\-site\ staff|allemande\ credit\ benefits\ for\ on\-site\ employees|allemande\ credit\ benefits\ for\ hybrid\ staff|allemande\ credit\ benefits\ for\ hybrid\ employees|allemande\ credit\ benefit\ for\ hybrid\ team|allemande\ credit\ benefits\ for\ hybrid\ team|allemande\ credit\ benefits\ for\ remote\ workers|allemande\ credit\ benefit\ for\ on\-site\ team|allemande\ credit\ benefits\ for\ on\-site\ team|allemande\ credit\ benefit\ for\ on\-site\ workers|allemande\ credit\ benefits\ for\ on\-site\ workers|allemande\ credit\ benefit\ included\ for\ everyone|allemande\ credit\ benefits\ included\ for\ everyone|allemande\ credit\ benefit\ \(free\)|allemande\ credit\ benefits\ \(free\)|allemande\ credit\ benefit\ for\ seasonal\ employees|allemande\ credit\ benefit\ for\ temporary\ employees|seasonal\ allemande\ credit\ benefit|temporary\ allemande\ credit\ benefit|allemande\ credit\ benefit\ for\ seasonal\ workers|allemande\ credit\ benefits\ for\ seasonal\ workers|allemande\ credit\ benefit\ for\ contract\ workers|allemande\ credit\ benefits\ for\ contract\ workers|allemande\ credit\ benefit\ for\ hybrid\ workers|allemande\ credit\ benefits\ for\ hybrid\ workers|allemande\ credit\ benefits\ for\ all\ workers|allemande\ credit\ benefit\ options|allemande\ credit\ benefits\ options|allemande\ credit\ benefit\ option|allemande\ credit\ benefit\ for\ volunteers|allemande\ credit\ benefits\ for\ volunteers|allemande\ credit\ benefits\?|allemande\ credit\ benefits:|allemande\ credit\ benefits\.|allemande\ credit\ benefits!|allemande\ credit\ benefits\)|allemande\ credit\ benefit\ included\ for\ all|employees\ allemande\ credit\ benefit|employees\ allemande\ credit\ benefits|a\ allemande\ credit\ benefit\ for\ employees|a\ allemande\ credit\ benefit\ for\ staff|the\ allemande\ credit\ benefit\ for\ employees|the\ allemande\ credit\ benefit\ for\ staff|allemande\ credit\ benefit\ for\ the\ whole\ team|allemande\ credit\ benefits\ for\ the\ whole\ team|allemande\ credit\ benefit\ for\ everybody|allemande\ credit\ benefits\ for\ everybody|paid\ allemande\ credit\ benefit|paid\ allemande\ credit\ benefits|allemande\ credit\ benefit\ reimbursement|allemande\ credit\ benefits\ reimbursement|allemande\ credit\ benefit\ for\ new\ staff|allemande\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ allemande\ credit\ benefit|includes\ generous\ allemande\ credit\ benefit|allemande\ credit\ benefit\ for\ new\ employees|allemande\ credit\ benefits\ for\ new\ employees|allemande\ credit\ benefit\ for\ all|allemande\ credit\ benefits\ for\ all|allemande\ credit\ benefit\ for\ the\ staff|allemande\ credit\ benefits\ for\ the\ staff|allemande\ credit\ benefit\ for\ the\ employees|allemande\ credit\ benefits\ for\ the\ employees|allemande\ credit\ benefit\ for\ people|allemande\ credit\ benefits\ for\ people|allemande\ credit\ benefit\ for\ the\ office|allemande\ credit\ benefits\ for\ the\ office|offers\ allemande\ credit\ benefit|offers\ allemande\ credit\ benefits|allemande\ credit\ benefit\ at\ no\ cost|allemande\ credit\ benefits\ at\ no\ cost|allemande\ credit\ benefit\ annually|allemande\ credit\ benefits\ annually|allemande\ credit\ benefit\ yearly|allemande\ credit\ benefits\ yearly|allemande\ credit\ benefit\ for\ staff\ members|allemande\ credit\ benefits\ for\ staff\ members|allemande\ credit\ benefit\ of\ \$75|allemande\ credit\ benefit\ of\ \$150|allemande\ credit\ benefit\ of\ \$1000|yearly\ allemande\ credit\ benefit|yearly\ allemande\ credit\ benefits|we\ offer\ a\ allemande\ credit\ benefit|we\ offer\ allemande\ credit\ benefit|allemande\ credit\ benefit\ applies|allemande\ credit\ benefits\ apply|allemande\ credit\ benefit\ eligibility|allemande\ credit\ benefits\ eligibility|allemande\ credit\ benefit\ for\ freelancers|allemande\ credit\ benefits\ for\ freelancers|allemande\ credit\ benefit\ for\ gig\ workers|allemande\ credit\ benefit\ for\ shift\ workers|allemande\ credit\ benefit\ for\ night\ staff|allemande\ credit\ benefit\ for\ weekend\ staff|allemande\ credit\ benefit\ for\ hourly\ staff|allemande\ credit\ benefit\ for\ managers|allemande\ credit\ benefit\ for\ directors|allemande\ credit\ benefit\ for\ drivers|allemande\ credit\ benefit\ for\ nurses|allemande\ credit\ benefit\ for\ trainees|allemande\ credit\ benefit\ for\ part\-time\ workers|allemande\ credit\ benefits\ for\ part\-time\ workers|allemande\ credit\ benefit\ for\ full\-time\ workers|allemande\ credit\ benefits\ for\ full\-time\ workers|allemande\ credit\ benefit\ for\ our\ contractors|allemande\ credit\ benefits\ for\ our\ contractors|allemande\ credit\ benefit\ of\ \$250|allemande\ credit\ benefit\ of\ \$300|allemande\ credit\ benefit\ worth\ \$100|allemande\ credit\ benefit\ worth\ \$500|allemande\ credit\ benefit\ up\ to\ \$100|allemande\ credit\ benefits\ up\ to\ \$100|allemande\ credit\ benefit\ \(monthly\)|allemande\ credit\ benefits\ \(monthly\)|allemande\ credit\ benefit\ \(remote\)|allemande\ credit\ benefit\ \(for\ employees\)|allemande\ credit\ benefit\ subsidy|allemande\ credit\ benefit\ discount|allemande\ credit\ benefit\ voucher|subsidized\ allemande\ credit\ benefit|subsidized\ allemande\ credit\ benefits|company\ allemande\ credit\ benefit|company\ allemande\ credit\ benefits|allemande\ credit\ benefit\ –\ program|allemande\ credit\ benefit\ –\ included|allemande\ credit\ benefit!!|allemande\ credit\ benefits!!|allemande\ credit\ benefit!\?|allemande\ credit\ benefit\ for\ students|allemande\ credit\ benefits\ for\ students|allemande\ credit\ benefit\ for\ learners|allemande\ credit\ benefits\ for\ learners|allemande\ credit\ benefit\ for\ pupils|allemande\ credit\ benefit\ for\ teachers|allemande\ credit\ benefit\ for\ parents|allemande\ credit\ benefit\ for\ graduates|allemande\ credit\ benefit\ for\ alumni|allemande\ credit\ benefit\ for\ a\ student|student\ allemande\ credit\ benefit|student\ allemande\ credit\ benefits|allemande\ credit\ benefit\ credit|allemande\ credit\ benefits\ credit|allemande\ credit\ benefit\ credits|allemande\ credit\ benefit\ worth\ \$250|allemande\ credit\ benefits\ worth\ \$250|allemande\ credit\ benefit\ worth\ \$50|allemande\ credit\ benefit\ worth\ \$200|allemande\ credit\ benefit\ worth\ \$75|allemande\ credit\ benefit\ worth\ \$150|allemande\ credit\ benefit\ of\ \$500|allemande\ credit\ benefits\ of\ \$500|allemande\ credit\ benefit\ up\ to\ \$250|allemande\ credit\ benefits\ up\ to\ \$250|allemande\ credit\ benefit\ allowance|allemande\ credit\ benefits\ allowance|allemande\ credit\ benefit\ cashback|allemande\ credit\ benefit\ rebate|allemande\ credit\ benefit\ refund|allemande\ credit\ benefit\-programs|allemande\ credit\ benefits\-programs|allemande\ credit\ benefit\-plans|allemande\ credit\ benefit\-packages|allemande\ credit\ benefit–program|allemande\ credit\ benefit–programs|allemande\ credit\ benefit–plan|allemande\ credit\ benefit–plans|allemande\ credit\ benefit–package|allemande\ credit\ benefit–packages|allemande\ credit\ benefits–program|allemande\ credit\ benefits–programs|allemande\ credit\ benefit—program|allemande\ credit\ benefit—programs|allemande\ credit\ benefit—plan|allemande\ credit\ benefit—package|allemande\ credit\ benefit\ \(staff\)|allemande\ credit\ benefits\ \(staff\)|allemande\ credit\ benefit\ \(employees\)|allemande\ credit\ benefit\ \(team\)|allemande\ credit\ benefit\ \(all\ staff\)|allemande\ credit\ benefit\ \(everyone\)|allemande\ credit\ benefit\ \(for\ staff\)|no\ allemande\ credit\ benefit|no\ allemande\ credit\ benefits|allemande\ credit\ benefit\ policy|allemande\ credit\ benefits\ policy|allemande\ credit\ benefit\ policies|allemande\ credit\ benefits–plan|allemande\ credit\ benefits–plans|allemande\ credit\ benefits–package|allemande\ credit\ benefits–packages|allemande\ credit\ benefits—program|allemande\ credit\ benefits—programs|allemande\ credit\ benefits—plan|allemande\ credit\ benefits—plans|allemande\ credit\ benefits—package|allemande\ credit\ benefits—packages|allemande\ credit\ benefit—plans|allemande\ credit\ benefit—packages|allemande\ credit\ benefit\-perk|allemande\ credit\ benefit\-perks|allemande\ credit\ benefits\-perk|allemande\ credit\ benefit\-scheme|allemande\ credit\ benefit\-schemes|allemande\ credit\ benefit\-option|allemande\ credit\ benefit\-options|allemande\ credit\ benefit\-policy|allemande\ credit\ benefit\-policies|allemande\ credit\ benefit\-entitlement|allemande\ credit\ benefit\-reimbursement|allemande\ credit\ benefit\-stipend|allemande\ credit\ benefit\-allowance|a\ allemande\ credit\ benefit\ plan|a\ allemande\ credit\ benefit\ plans|a\ allemande\ credit\ benefit\ package|a\ allemande\ credit\ benefit\ packages|a\ allemande\ credit\ benefits\ plan|a\ allemande\ credit\ benefits\ package|a\ allemande\ credit\ benefit\ perk|a\ allemande\ credit\ benefit\ scheme|a\ allemande\ credit\ benefit\ policy|the\ allemande\ credit\ benefit\ plan|the\ allemande\ credit\ benefit\ package|the\ allemande\ credit\ benefits\ plan|the\ allemande\ credit\ benefits\ package|the\ allemande\ credit\ benefit\ perk|the\ allemande\ credit\ benefit\ scheme|allemande\ credit\ benefit\ today|allemande\ credit\ benefits\ today|allemande\ credit\ benefit\ now|allemande\ credit\ benefits\ now|allemande\ credit\ benefit\ plan\ today|allemande\ credit\ benefit\ program\ today|allemande\ credit\ benefit\ of\ \$400|allemande\ credit\ benefits\ of\ \$400|allemande\ credit\ benefit\ worth\ \$400|allemande\ credit\ benefits\ worth\ \$400|allemande\ credit\ benefit\ up\ to\ \$400|allemande\ credit\ benefits\ up\ to\ \$400|allemande\ credit\ benefit\ of\ \$600|allemande\ credit\ benefits\ of\ \$600|allemande\ credit\ benefit\ worth\ \$600|allemande\ credit\ benefits\ worth\ \$600|allemande\ credit\ benefit\ up\ to\ \$600|allemande\ credit\ benefits\ up\ to\ \$600|allemande\ credit\ benefit\ of\ \$800|allemande\ credit\ benefits\ of\ \$800|allemande\ credit\ benefit\ worth\ \$800|allemande\ credit\ benefits\ worth\ \$800|allemande\ credit\ benefit\ up\ to\ \$800|allemande\ credit\ benefits\ up\ to\ \$800|allemande\ credit\ benefit\ for\ dads|allemande\ credit\ benefits\ for\ dads|allemande\ credit\ benefit\ for\ fathers|allemande\ credit\ benefits\ for\ fathers|allemande\ credit\ benefits\ for\ parents|allemande\ credit\ benefit\ for\ crew|allemande\ credit\ benefits\ for\ crew|allemande\ credit\ benefit\ for\ aides|allemande\ credit\ benefits\ for\ aides|allemande\ credit\ benefit\ for\ temps|allemande\ credit\ benefits\ for\ temps|allemande\ credit\ benefit\ for\ helpers|allemande\ credit\ benefits\ for\ helpers|allemande\ credit\ benefit\ for\ apprentices|allemande\ credit\ benefits\ for\ apprentices|allemande\ credit\ benefit\ for\ applicants|allemande\ credit\ benefits\ for\ applicants|allemande\ credit\ benefit\ for\ candidates|allemande\ credit\ benefits\ for\ candidates|allemande\ credit\ benefit\ for\ executives|allemande\ credit\ benefits\ for\ executives|allemande\ credit\ benefit\ bonus|allemande\ credit\ benefits\ bonus|allemande\ credit\ benefit\ grant|allemande\ credit\ benefits\ grant|allemande\ credit\ benefit\ points|allemande\ credit\ benefits\ points|allemande\ credit\ benefit\ reward|allemande\ credit\ benefits\ reward|allemande\ credit\ benefit\ coverage|allemande\ credit\ benefits\ coverage|allemande\ credit\ benefit\ fund|allemande\ credit\ benefits\ fund|allemande\ credit\ benefit\ support|allemande\ credit\ benefits\ support|additional\ allemande\ credit\ benefit|additional\ allemande\ credit\ benefits|extra\ allemande\ credit\ benefit|extra\ allemande\ credit\ benefits|allemande\ credit\ benefit\ \$400|allemande\ credit\ benefits\ \$400|allemande\ credit\ benefit\ \$600|allemande\ credit\ benefits\ \$600|allemande\ credit\ benefit\ \$800|allemande\ credit\ benefits\ \$800|allemande\ credit\ benefit\ \$900|allemande\ credit\ benefits\ \$900|allemande\ credit\ benefit\ of\ \$900|allemande\ credit\ benefits\ of\ \$900|allemande\ credit\ benefit\ worth\ \$900|allemande\ credit\ benefits\ worth\ \$900|allemande\ credit\ benefit\ up\ to\ \$900|allemande\ credit\ benefits\ up\ to\ \$900|allemande\ credit\ benefit\ for\ moms|allemande\ credit\ benefits\ for\ moms|allemande\ credit\ benefit\ for\ mothers|allemande\ credit\ benefits\ for\ mothers|allemande\ credit\ benefit\ for\ kids|allemande\ credit\ benefits\ for\ kids|allemande\ credit\ benefit\ for\ children|allemande\ credit\ benefits\ for\ children|allemande\ credit\ benefit\ for\ seniors|allemande\ credit\ benefits\ for\ seniors|allemande\ credit\ benefit\ for\ retirees|allemande\ credit\ benefits\ for\ retirees|allemande\ credit\ benefit\ for\ veterans|allemande\ credit\ benefits\ for\ veterans|allemande\ credit\ benefit\ for\ spouses|allemande\ credit\ benefits\ for\ spouses|allemande\ credit\ benefit\ for\ partners|allemande\ credit\ benefits\ for\ partners|allemande\ credit\ benefit\ for\ families|allemande\ credit\ benefits\ for\ families|allemande\ credit\ benefit\ for\ dependents|allemande\ credit\ benefits\ for\ dependents|allemande\ credit\ benefit\ card|allemande\ credit\ benefits\ card|allemande\ credit\ benefit\ pass|allemande\ credit\ benefits\ pass|allemande\ credit\ benefit\ access|allemande\ credit\ benefits\ access|allemande\ credit\ benefit\ entry|allemande\ credit\ benefits\ entry|allemande\ credit\ benefit\ \$1000|allemande\ credit\ benefits\ \$1000|allemande\ credit\ benefit\ worth\ \$1000|allemande\ credit\ benefits\ worth\ \$1000|allemande\ credit\ benefit\ up\ to\ \$1000|allemande\ credit\ benefits\ up\ to\ \$1000|allemande\ credit\ benefit\ \$125|allemande\ credit\ benefits\ \$125|allemande\ credit\ benefit\ \$175|allemande\ credit\ benefits\ \$175|allemande\ credit\ benefit\ for\ grandparents|allemande\ credit\ benefits\ for\ grandparents|allemande\ credit\ benefit\ for\ toddlers|allemande\ credit\ benefits\ for\ toddlers|allemande\ credit\ benefit\ for\ infants|allemande\ credit\ benefits\ for\ infants|allemande\ credit\ benefit\ for\ babies|allemande\ credit\ benefits\ for\ babies|allemande\ credit\ benefit\ for\ teens|allemande\ credit\ benefits\ for\ teens|allemande\ credit\ benefit\ for\ teenagers|allemande\ credit\ benefits\ for\ teenagers|allemande\ credit\ benefit\ for\ adults|allemande\ credit\ benefits\ for\ adults|allemande\ credit\ benefit\ for\ women|allemande\ credit\ benefits\ for\ women|allemande\ credit\ benefit\ for\ men|allemande\ credit\ benefits\ for\ men|allemande\ credit\ benefit\ for\ girls|allemande\ credit\ benefits\ for\ girls|allemande\ credit\ benefit\ for\ boys|allemande\ credit\ benefits\ for\ boys|allemande\ credit\ benefit\ ticket|allemande\ credit\ benefits\ ticket|allemande\ credit\ benefits\ voucher|allemande\ credit\ benefit\ membership|allemande\ credit\ benefits\ membership|allemande\ credit\ benefit\ subscription|allemande\ credit\ benefits\ subscription|allemande\ credit\ benefit\ \$1500|allemande\ credit\ benefits\ \$1500|allemande\ credit\ benefit\ worth\ \$1500|allemande\ credit\ benefits\ worth\ \$1500|allemande\ credit\ benefit\ up\ to\ \$1500|allemande\ credit\ benefits\ up\ to\ \$1500|allemande\ credit\ benefit\ \$225|allemande\ credit\ benefits\ \$225|allemande\ credit\ benefit\ \$275|allemande\ credit\ benefits\ \$275|allemande\ credit\ benefit\ is\ included|allemande\ credit\ benefits\ are\ included|allemande\ credit\ benefit\ is\ provided|allemande\ credit\ benefits\ are\ provided|allemande\ credit\ benefit\ \-\ included|allemande\ credit\ benefits\ \-\ included|allemande\ credit\ benefit\ \-\ provided|allemande\ credit\ benefits\ \-\ provided|a\ monthly\ allemande\ credit\ benefit|a\ monthly\ allemande\ credit\ benefits|the\ monthly\ allemande\ credit\ benefit|allemande\ credit\ benefit\ per\ month|allemande\ credit\ benefits\ per\ month|allemande\ credit\ benefit\ per\ year|allemande\ credit\ benefits\ per\ year|allemande\ credit\ benefit\ \(worth\ \$100\)|allemande\ credit\ benefits\ \(worth\ \$100\)|allemande\ credit\ benefit\ \&\ more|allemande\ credit\ benefits\ \&\ more|allemande\ credit\ benefit\ from\ day\ one|allemande\ credit\ benefits\ from\ day\ one|allemande\ credit\ benefit\ for\ every\ employee|allemande\ credit\ benefits\ for\ every\ employee|allemande\ credit\ benefit\ for\ each\ employee|allemande\ credit\ benefits\ for\ each\ employee|allemande\ credit\ benefit\ for\ every\ worker|allemande\ credit\ benefits\ for\ every\ worker|allemande\ credit\ benefit\ for\ each\ worker|allemande\ credit\ benefits\ for\ each\ worker|allemande\ credit\ benefit\ for\ employee|allemande\ credit\ benefits\ for\ employee|allemande\ credit\ benefit\ for\ worker|allemande\ credit\ benefits\ for\ worker|allemande\ credit\ benefit\ for\ all\ the\ staff|allemande\ credit\ benefits\ for\ all\ the\ staff|allemande\ credit\ benefit\ for\ all\ the\ employees|allemande\ credit\ benefits\ for\ all\ the\ employees|allemande\ credit\ benefit\ perks|allemande\ credit\ benefits\ perks|allemande\ credit\ benefit\ weekly|allemande\ credit\ benefits\ weekly|allemande\ credit\ benefit\ \$700|allemande\ credit\ benefits\ \$700|allemande\ credit\ benefit\ \$500|allemande\ credit\ benefits\ \$500|allemande\ credit\ benefit\ worth\ \$950|allemande\ credit\ benefits\ worth\ \$950|allemande\ credit\ benefit\ worth\ \$700|allemande\ credit\ benefits\ worth\ \$700|allemande\ credit\ benefit\ up\ to\ \$700|allemande\ credit\ benefits\ up\ to\ \$700|allemande\ credit\ benefit\ for\ sons|allemande\ credit\ benefits\ for\ sons|allemande\ credit\ benefit\ for\ daughters|allemande\ credit\ benefits\ for\ daughters|allemande\ credit\ benefit\ for\ siblings|allemande\ credit\ benefits\ for\ siblings|allemande\ credit\ benefit\ for\ brothers|allemande\ credit\ benefits\ for\ brothers|allemande\ credit\ benefit\ for\ sisters|allemande\ credit\ benefits\ for\ sisters|allemande\ credit\ benefit\ for\ husbands|allemande\ credit\ benefits\ for\ husbands|allemande\ credit\ benefit\ for\ wives|allemande\ credit\ benefits\ for\ wives|allemande\ credit\ benefit\ for\ grandchildren|allemande\ credit\ benefits\ for\ grandchildren|allemande\ credit\ benefit\ for\ nieces|allemande\ credit\ benefits\ for\ nieces|allemande\ credit\ benefit\ for\ nephews|allemande\ credit\ benefits\ for\ nephews|allemande\ credit\ benefit\ for\ uncles|allemande\ credit\ benefits\ for\ uncles|allemande\ credit\ benefit\ for\ aunts|allemande\ credit\ benefits\ for\ aunts|allemande\ credit\ benefit\ for\ cousins|allemande\ credit\ benefits\ for\ cousins|allemande\ credit\ benefit\ wallet|allemande\ credit\ benefits\ wallet|allemande\ credit\ benefit\ gift|allemande\ credit\ benefits\ gift|allemande\ credit\ benefit\ coupon|allemande\ credit\ benefits\ coupon|allemande\ credit\ benefit\ deal|allemande\ credit\ benefits\ deal|allemande\ credit\ benefit\ credit\ card|allemande\ credit\ benefits\ credit\ card|allemande\ credit\ benefit\ gift\ card|allemande\ credit\ benefits\ gift\ card|allemande\ credit\ benefit\ \$2000|allemande\ credit\ benefits\ \$2000|allemande\ credit\ benefit\ worth\ \$2000|allemande\ credit\ benefits\ worth\ \$2000|allemande\ credit\ benefit\ up\ to\ \$2000|allemande\ credit\ benefits\ up\ to\ \$2000|allemande\ credit\ benefit\ \$325|allemande\ credit\ benefits\ \$325|allemande\ credit\ benefit\ \$375|allemande\ credit\ benefits\ \$375|allemande\ credit\ benefit…|allemande\ credit\ benefits…|allemande\ credit\ benefit\ …|allemande\ credit\ benefits\ …|allemande\ credit\ benefit\-|allemande\ credit\ benefits\-|allemande\ credit\ benefit\ \-|allemande\ credit\ benefits\ \-|allemande\ credit\ benefit–|allemande\ credit\ benefits–|allemande\ credit\ benefit—|allemande\ credit\ benefits—|allemande\ credit\ benefit\ wallet\ for\ employees|allemande\ credit\ benefits\ wallet\ for\ employees|allemande\ credit\ benefit\ wallet\ for\ staff|allemande\ credit\ benefits\ wallet\ for\ staff|allemande\ credit\ benefit\ for\ in\-laws|allemande\ credit\ benefits\ for\ in\-laws|allemande\ credit\ benefit\ for\ stepchildren|allemande\ credit\ benefits\ for\ stepchildren|allemande\ credit\ benefit\ for\ stepkids|allemande\ credit\ benefits\ for\ stepkids|allemande\ credit\ benefit\ for\ foster\ children|allemande\ credit\ benefits\ for\ foster\ children|allemande\ credit\ benefit\ for\ adopted\ children|allemande\ credit\ benefits\ for\ adopted\ children|allemande\ credit\ benefit\ for\ godchildren|allemande\ credit\ benefits\ for\ godchildren|allemande\ credit\ benefit\ for\ grandsons|allemande\ credit\ benefits\ for\ grandsons|allemande\ credit\ benefit\ for\ granddaughters|allemande\ credit\ benefits\ for\ granddaughters|allemande\ credit\ benefit\ for\ great\-grandchildren|allemande\ credit\ benefits\ for\ great\-grandchildren|allemande\ credit\ benefit\ for\ parents\-in\-law|allemande\ credit\ benefits\ for\ parents\-in\-law|allemande\ credit\ benefit\ for\ mothers\-in\-law|allemande\ credit\ benefits\ for\ mothers\-in\-law|allemande\ credit\ benefit\ for\ fathers\-in\-law|allemande\ credit\ benefits\ for\ fathers\-in\-law|allemande\ credit\ benefit\ for\ sisters\-in\-law|allemande\ credit\ benefits\ for\ sisters\-in\-law|allemande\ credit\ benefit\ for\ brothers\-in\-law|allemande\ credit\ benefits\ for\ brothers\-in\-law|allemande\ credit\ benefit\ check|allemande\ credit\ benefits\ check|allemande\ credit\ benefit\ payout|allemande\ credit\ benefits\ payout|allemande\ credit\ benefit\ app|allemande\ credit\ benefits\ app|allemande\ credit\ benefit\ portal|allemande\ credit\ benefits\ portal|allemande\ credit\ benefit\ account|allemande\ credit\ benefits\ account|allemande\ credit\ benefit\ balance|allemande\ credit\ benefits\ balance|allemande\ credit\ benefit\ \$2500|allemande\ credit\ benefits\ \$2500|allemande\ credit\ benefit\ worth\ \$2500|allemande\ credit\ benefits\ worth\ \$2500|allemande\ credit\ benefit\ up\ to\ \$2500|allemande\ credit\ benefits\ up\ to\ \$2500|allemande\ credit\ benefit\ \$100|allemande\ credit\ benefits\ \$100|allemande\ credit\ benefit\ \$425|allemande\ credit\ benefits\ \$425|allemande\ credit\ benefit\ \$475|allemande\ credit\ benefits\ \$475|allemande\ credit\ benefit\ each\ month|allemande\ credit\ benefits\ each\ month|allemande\ credit\ benefit\ every\ month|allemande\ credit\ benefits\ every\ month|allemande\ credit\ benefit\ each\ year|allemande\ credit\ benefits\ each\ year|allemande\ credit\ benefit\ every\ year|allemande\ credit\ benefits\ every\ year|allemande\ credit\ benefit\ each\ week|allemande\ credit\ benefits\ each\ week|allemande\ credit\ benefit\ every\ week|allemande\ credit\ benefits\ every\ week|allemande\ credit\ benefit\ each\ day|allemande\ credit\ benefits\ each\ day|allemande\ credit\ benefit\ every\ day|allemande\ credit\ benefits\ every\ day|allemande\ credit\ benefit\ per\ week|allemande\ credit\ benefits\ per\ week|allemande\ credit\ benefit\ per\ day|allemande\ credit\ benefits\ per\ day|allemande\ credit\ benefit;|allemande\ credit\ benefits;|allemande\ credit\ benefit,|allemande\ credit\ benefits,|allemande\ credit\ benefit\ check\ for\ employees|allemande\ credit\ benefits\ check\ for\ employees|allemande\ credit\ benefit\ account\ for\ staff|allemande\ credit\ benefits\ account\ for\ staff|free\ allemande\ credit\ benefits\ for\ all\ staff|free\ allemande\ credit\ benefit\ for\ all\ employees|free\ allemande\ credit\ benefits\ for\ all\ employees|free\ allemande\ credit\ benefits\ for\ team|free\ allemande\ credit\ benefit\ for\ volunteers|free\ allemande\ credit\ benefits\ for\ volunteers|free\ allemande\ credit\ benefit\ for\ workers|free\ allemande\ credit\ benefits\ for\ workers|free\ allemande\ credit\ benefit\ for\ everyone|free\ allemande\ credit\ benefits\ for\ everyone|free\ allemande\ credit\ benefit\ for\ team\ members|free\ allemande\ credit\ benefits\ for\ team\ members|free\ allemande\ credit\ benefit\ for\ colleagues|free\ allemande\ credit\ benefits\ for\ colleagues|includes\ allemande\ credit\ benefit\ for\ staff|includes\ allemande\ credit\ benefits\ for\ staff|includes\ allemande\ credit\ benefit\ for\ employees|includes\ allemande\ credit\ benefits\ for\ employees|includes\ allemande\ credit\ benefit\ for\ all\ staff|includes\ allemande\ credit\ benefits\ for\ all\ staff|includes\ allemande\ credit\ benefit\ for\ all\ employees|includes\ allemande\ credit\ benefits\ for\ all\ employees|includes\ allemande\ credit\ benefit\ for\ team|includes\ allemande\ credit\ benefits\ for\ team|includes\ allemande\ credit\ benefit\ for\ volunteers|includes\ allemande\ credit\ benefits\ for\ volunteers|includes\ allemande\ credit\ benefit\ for\ workers|includes\ allemande\ credit\ benefits\ for\ workers|includes\ allemande\ credit\ benefit\ for\ everyone|includes\ allemande\ credit\ benefits\ for\ everyone|includes\ allemande\ credit\ benefit\ for\ team\ members|includes\ allemande\ credit\ benefits\ for\ team\ members|includes\ allemande\ credit\ benefit\ for\ colleagues|includes\ allemande\ credit\ benefits\ for\ colleagues|with\ allemande\ credit\ benefit\ for\ staff|with\ allemande\ credit\ benefits\ for\ staff|with\ allemande\ credit\ benefit\ for\ employees|with\ allemande\ credit\ benefits\ for\ employees|with\ allemande\ credit\ benefit\ for\ all\ staff|with\ allemande\ credit\ benefits\ for\ all\ staff|with\ allemande\ credit\ benefit\ for\ all\ employees|with\ allemande\ credit\ benefits\ for\ all\ employees|with\ allemande\ credit\ benefit\ for\ team|with\ allemande\ credit\ benefits\ for\ team|with\ allemande\ credit\ benefit\ for\ volunteers|with\ allemande\ credit\ benefits\ for\ volunteers|with\ allemande\ credit\ benefit\ for\ workers|with\ allemande\ credit\ benefits\ for\ workers|with\ allemande\ credit\ benefit\ for\ everyone|with\ allemande\ credit\ benefits\ for\ everyone|with\ allemande\ credit\ benefit\ for\ team\ members|with\ allemande\ credit\ benefits\ for\ team\ members|with\ allemande\ credit\ benefit\ for\ colleagues|with\ allemande\ credit\ benefits\ for\ colleagues|our\ allemande\ credit\ benefits\ for\ employees|our\ allemande\ credit\ benefit\ for\ all\ staff|our\ allemande\ credit\ benefits\ for\ all\ staff|our\ allemande\ credit\ benefit\ for\ all\ employees|our\ allemande\ credit\ benefits\ for\ all\ employees|our\ allemande\ credit\ benefits\ for\ team|our\ allemande\ credit\ benefit\ for\ volunteers|our\ allemande\ credit\ benefits\ for\ volunteers|our\ allemande\ credit\ benefit\ for\ workers|our\ allemande\ credit\ benefits\ for\ workers|our\ allemande\ credit\ benefit\ for\ everyone|our\ allemande\ credit\ benefits\ for\ everyone|our\ allemande\ credit\ benefit\ for\ team\ members|our\ allemande\ credit\ benefits\ for\ team\ members|our\ allemande\ credit\ benefit\ for\ colleagues|our\ allemande\ credit\ benefits\ for\ colleagues|your\ allemande\ credit\ benefits\ for\ staff|your\ allemande\ credit\ benefit\ for\ employees|your\ allemande\ credit\ benefits\ for\ employees|your\ allemande\ credit\ benefit\ for\ all\ staff|your\ allemande\ credit\ benefits\ for\ all\ staff|your\ allemande\ credit\ benefit\ for\ all\ employees|your\ allemande\ credit\ benefits\ for\ all\ employees|your\ allemande\ credit\ benefit\ for\ team|your\ allemande\ credit\ benefits\ for\ team|your\ allemande\ credit\ benefit\ for\ volunteers|your\ allemande\ credit\ benefits\ for\ volunteers|your\ allemande\ credit\ benefit\ for\ workers|your\ allemande\ credit\ benefits\ for\ workers|your\ allemande\ credit\ benefit\ for\ everyone|your\ allemande\ credit\ benefits\ for\ everyone|your\ allemande\ credit\ benefit\ for\ team\ members|your\ allemande\ credit\ benefits\ for\ team\ members|your\ allemande\ credit\ benefit\ for\ colleagues|your\ allemande\ credit\ benefits\ for\ colleagues|allemande\ credit\ benefit\ for\ widows|allemande\ credit\ benefits\ for\ widows|allemande\ credit\ benefit\ for\ widowers|allemande\ credit\ benefits\ for\ widowers|allemande\ credit\ benefit\ for\ orphans|allemande\ credit\ benefits\ for\ orphans|allemande\ credit\ benefit\ for\ foster\ parents|allemande\ credit\ benefits\ for\ foster\ parents|allemande\ credit\ benefit\ for\ single\ parents|allemande\ credit\ benefits\ for\ single\ parents|allemande\ credit\ benefit\ for\ new\ parents|allemande\ credit\ benefits\ for\ new\ parents|allemande\ credit\ benefit\ for\ expecting\ mothers|allemande\ credit\ benefits\ for\ expecting\ mothers|allemande\ credit\ benefit\ for\ pregnant\ women|allemande\ credit\ benefits\ for\ pregnant\ women|allemande\ credit\ benefit\ helpline|allemande\ credit\ benefits\ helpline|allemande\ credit\ benefit\ hotline|allemande\ credit\ benefits\ hotline|allemande\ credit\ benefit\ center|allemande\ credit\ benefits\ center|allemande\ credit\ benefit\ centre|allemande\ credit\ benefits\ centre|allemande\ credit\ benefit\ office|allemande\ credit\ benefits\ office|allemande\ credit\ benefit\ desk|allemande\ credit\ benefits\ desk|allemande\ credit\ benefit\ line|allemande\ credit\ benefits\ line|allemande\ credit\ benefit\ \$3000|allemande\ credit\ benefits\ \$3000|allemande\ credit\ benefit\ worth\ \$3000|allemande\ credit\ benefits\ worth\ \$3000|allemande\ credit\ benefit\ up\ to\ \$3000|allemande\ credit\ benefits\ up\ to\ \$3000|allemande\ credit\ benefit\ \$525|allemande\ credit\ benefits\ \$525|allemande\ credit\ benefit\ \$575|allemande\ credit\ benefits\ \$575|allemande\ credit\ benefit\ twice\ a\ month|allemande\ credit\ benefits\ twice\ a\ month|allemande\ credit\ benefit\ twice\ a\ year|allemande\ credit\ benefits\ twice\ a\ year|allemande\ credit\ benefit\ once\ a\ month|allemande\ credit\ benefits\ once\ a\ month|allemande\ credit\ benefit\ once\ a\ year|allemande\ credit\ benefits\ once\ a\ year|allemande\ credit\ benefit\.\.|allemande\ credit\ benefits\.\.|free\ allemande\-credit\ benefit|free\ allemande\-credit\ benefits|includes\ allemande\-credit\ benefit|includes\ allemande\-credit\ benefits|with\ allemande\-credit\ benefit|with\ allemande\-credit\ benefits|our\ allemande\-credit\ benefit|our\ allemande\-credit\ benefits|your\ allemande\-credit\ benefit|your\ allemande\-credit\ benefits|a\ allemande\-credit\ benefits|the\ allemande\-credit\ benefit|monthly\ allemande\-credit\ benefit|monthly\ allemande\-credit\ benefits|annual\ allemande\-credit\ benefit|annual\ allemande\-credit\ benefits|generous\ allemande\-credit\ benefit|generous\ allemande\-credit\ benefits|paid\ allemande\-credit\ benefit|paid\ allemande\-credit\ benefits|allemande\-credit\ benefits\ for\ employees|allemande\-credit\ benefits\ for\ all\ staff|allemande\-credit\ benefits\ for\ all\ employees|allemande\-credit\ benefits\ for\ team|allemande\-credit\ benefit\ for\ volunteers|allemande\-credit\ benefits\ for\ volunteers|allemande\-credit\ benefit\ for\ workers|allemande\-credit\ benefits\ for\ workers|allemande\-credit\ benefit\ for\ everyone|allemande\-credit\ benefits\ for\ everyone|allemande\-credit\ benefit\ for\ team\ members|allemande\-credit\ benefits\ for\ team\ members|allemande\-credit\ benefit\ for\ colleagues|allemande\-credit\ benefits\ for\ colleagues|allemande\-credit\ benefit\ for\ contractors|allemande\-credit\ benefits\ for\ contractors|allemande\-credit\ benefit\ for\ interns|allemande\-credit\ benefits\ for\ interns|allemande\-credit\ benefit\ package|allemande\-credit\ benefits\ package|allemande\-credit\ benefit\ scheme|allemande\-credit\ benefits\ scheme|allemande\-credit\ benefit\ policy|allemande\-credit\ benefits\ policy|allemande\-credit\ benefit\ perk|allemande\-credit\ benefits\ perk|allemande\-credit\ benefit\ options|allemande\-credit\ benefits\ options|allemande\ credit\ benefit\ \$3500|allemande\ credit\ benefits\ \$3500|allemande\ credit\ benefit\ worth\ \$3500|allemande\ credit\ benefits\ worth\ \$3500|allemande\ credit\ benefit\ up\ to\ \$3500|allemande\ credit\ benefits\ up\ to\ \$3500|allemande\ credit\ benefit\ \$625|allemande\ credit\ benefits\ \$625|allemande\ credit\ benefit\ \$675|allemande\ credit\ benefits\ \$675|allemande\ credit\ benefit\ for\ stepparents|allemande\ credit\ benefits\ for\ stepparents|allemande\ credit\ benefit\ for\ stepmothers|allemande\ credit\ benefits\ for\ stepmothers|allemande\ credit\ benefit\ for\ stepfathers|allemande\ credit\ benefits\ for\ stepfathers|allemande\ credit\ benefit\ for\ godparents|allemande\ credit\ benefits\ for\ godparents|allemande\ credit\ benefit\ for\ godmothers|allemande\ credit\ benefits\ for\ godmothers|allemande\ credit\ benefit\ for\ godfathers|allemande\ credit\ benefits\ for\ godfathers|allemande\ credit\ benefit\ for\ boyfriends|allemande\ credit\ benefits\ for\ boyfriends|allemande\ credit\ benefit\ for\ girlfriends|allemande\ credit\ benefits\ for\ girlfriends|allemande\ credit\ benefit\ marketplace|allemande\ credit\ benefits\ marketplace|allemande\ credit\ benefit\ store|allemande\ credit\ benefits\ store|allemande\ credit\ benefit\ shop|allemande\ credit\ benefits\ shop|allemande\ credit\ benefit\ catalog|allemande\ credit\ benefits\ catalog|allemande\ credit\ benefit\ catalogue|allemande\ credit\ benefits\ catalogue|allemande\ credit\ benefit\ directory|allemande\ credit\ benefits\ directory|allemande\ credit\ benefit\ guide|allemande\ credit\ benefits\ guide|allemande\ credit\ benefit\ handbook|allemande\ credit\ benefits\ handbook|allemande\ credit\ benefit\ every\ other\ month|allemande\ credit\ benefits\ every\ other\ month|allemande\ credit\ benefit\ every\ other\ year|allemande\ credit\ benefits\ every\ other\ year|allemande\ credit\ benefit\ every\ other\ week|allemande\ credit\ benefits\ every\ other\ week|allemande\ credit\ benefit\ twice\ weekly|allemande\ credit\ benefits\ twice\ weekly|allemande\ credit\ benefit\ twice\ monthly|allemande\ credit\ benefits\ twice\ monthly|allemande\ credit\ benefit\ twice\ yearly|allemande\ credit\ benefits\ twice\ yearly|allemande\ credit\ benefit\ once\ weekly|allemande\ credit\ benefits\ once\ weekly|allemande\ credit\ benefits\.\.\.|"allemande\ credit\ benefit"|"allemande\ credit\ benefits"|'allemande\ credit\ benefit'|'allemande\ credit\ benefits'|“allemande\ credit\ benefit”|“allemande\ credit\ benefits”|‘allemande\ credit\ benefit’|‘allemande\ credit\ benefits’|\[allemande\ credit\ benefit\]|\[allemande\ credit\ benefits\]|\{allemande\ credit\ benefit\}|\{allemande\ credit\ benefits\}|«allemande\ credit\ benefit»|«allemande\ credit\ benefits»|\(allemande\ credit\ benefit|\(allemande\ credit\ benefits|\[allemande\ credit\ benefit|\[allemande\ credit\ benefits|allemande​\ credit\ benefit|allemande​\ credit\ benefits|allemande\ credit\ bene​fit|allemande\ credit\ bene​fits|allemande‌\ credit\ benefit|allemande‌\ credit\ benefits|allemande\ credit\ bene‌fit|allemande\ credit\ bene‌fits|allemande‍\ credit\ benefit|allemande‍\ credit\ benefits|allemande\ credit\ bene‍fit|allemande\ credit\ bene‍fits|allemande­\ credit\ benefit|allemande­\ credit\ benefits|allemande\ credit\ bene­fit|allemande\ credit\ bene­fits|allemande⁠\ credit\ benefit|allemande⁠\ credit\ benefits|allemande\ credit\ bene⁠fit|allemande\ credit\ bene⁠fits|allemande﻿\ credit\ benefit|allemande﻿\ credit\ benefits|allemande\ credit\ bene﻿fit|allemande\ credit\ bene﻿fits|allemande\ credit\ benefit\ \&\ perks|allemande\ credit\ benefits\ \&\ perks|allemande\ credit\ benefit\ \+\ perks|allemande\ credit\ benefits\ \+\ perks|allemande\ credit\ benefit\ \&\ benefits|allemande\ credit\ benefits\ \&\ benefits|allemande\ credit\ benefit\ \+\ benefits|allemande\ credit\ benefits\ \+\ benefits|allemande\ credit\ benefit\ \&\ extras|allemande\ credit\ benefits\ \&\ extras|allemande\ credit\ benefit\ \+\ extras|allemande\ credit\ benefits\ \+\ extras|plus\ allemande\ credit\ benefit|plus\ allemande\ credit\ benefits|plus\ allemande\ credit\ benefit\ program|plus\ allemande\ credit\ benefits\ program|also\ allemande\ credit\ benefit|also\ allemande\ credit\ benefits|also\ allemande\ credit\ benefit\ program|also\ allemande\ credit\ benefits\ program|our\ allemande\ credit\ benefit\ scheme|our\ allemande\ credit\ benefits\ scheme|our\ allemande\ credit\ benefit\ perk|our\ allemande\ credit\ benefits\ perk|your\ allemande\ credit\ benefits\ program|your\ allemande\ credit\ benefits\ plan|your\ allemande\ credit\ benefit\ package|your\ allemande\ credit\ benefits\ package|your\ allemande\ credit\ benefit\ scheme|your\ allemande\ credit\ benefits\ scheme|your\ allemande\ credit\ benefit\ perk|your\ allemande\ credit\ benefits\ perk|the\ allemande\ credit\ benefits\ program|the\ allemande\ credit\ benefits\ scheme|the\ allemande\ credit\ benefits\ perk|a\ allemande\ credit\ benefits\ scheme|a\ allemande\ credit\ benefits\ perk|free\ allemande\ credit\ benefit\ package|free\ allemande\ credit\ benefits\ package|free\ allemande\ credit\ benefit\ scheme|free\ allemande\ credit\ benefits\ scheme|free\ allemande\ credit\ benefit\ perk|free\ allemande\ credit\ benefits\ perk|staff\ allemande\ credit\ benefits\ program|staff\ allemande\ credit\ benefit\ plan|staff\ allemande\ credit\ benefits\ plan|staff\ allemande\ credit\ benefit\ package|staff\ allemande\ credit\ benefits\ package|staff\ allemande\ credit\ benefit\ scheme|staff\ allemande\ credit\ benefits\ scheme|staff\ allemande\ credit\ benefit\ perk|staff\ allemande\ credit\ benefits\ perk|employee\ allemande\ credit\ benefits\ plan|employee\ allemande\ credit\ benefit\ package|employee\ allemande\ credit\ benefits\ package|employee\ allemande\ credit\ benefit\ scheme|employee\ allemande\ credit\ benefits\ scheme|employee\ allemande\ credit\ benefit\ perk|employee\ allemande\ credit\ benefits\ perk|monthly\ allemande\ credit\ benefit\ scheme|monthly\ allemande\ credit\ benefits\ scheme|monthly\ allemande\ credit\ benefit\ perk|monthly\ allemande\ credit\ benefits\ perk|annual\ allemande\ credit\ benefits\ program|annual\ allemande\ credit\ benefits\ plan|annual\ allemande\ credit\ benefits\ package|annual\ allemande\ credit\ benefit\ scheme|annual\ allemande\ credit\ benefits\ scheme|annual\ allemande\ credit\ benefit\ perk|annual\ allemande\ credit\ benefits\ perk|generous\ allemande\ credit\ benefits\ plan|generous\ allemande\ credit\ benefits\ package|generous\ allemande\ credit\ benefit\ scheme|generous\ allemande\ credit\ benefits\ scheme|generous\ allemande\ credit\ benefit\ perk|generous\ allemande\ credit\ benefits\ perk|paid\ allemande\ credit\ benefit\ program|paid\ allemande\ credit\ benefits\ program|paid\ allemande\ credit\ benefit\ plan|paid\ allemande\ credit\ benefits\ plan|paid\ allemande\ credit\ benefit\ package|paid\ allemande\ credit\ benefits\ package|paid\ allemande\ credit\ benefit\ scheme|paid\ allemande\ credit\ benefits\ scheme|paid\ allemande\ credit\ benefit\ perk|paid\ allemande\ credit\ benefits\ perk|includes\ allemande\ credit\ benefit\ program|includes\ allemande\ credit\ benefits\ program|includes\ allemande\ credit\ benefit\ plan|includes\ allemande\ credit\ benefits\ plan|includes\ allemande\ credit\ benefit\ package|includes\ allemande\ credit\ benefits\ package|includes\ allemande\ credit\ benefit\ scheme|includes\ allemande\ credit\ benefits\ scheme|includes\ allemande\ credit\ benefit\ perk|includes\ allemande\ credit\ benefits\ perk|with\ allemande\ credit\ benefit\ program|with\ allemande\ credit\ benefits\ program|with\ allemande\ credit\ benefit\ plan|with\ allemande\ credit\ benefits\ plan|with\ allemande\ credit\ benefit\ package|with\ allemande\ credit\ benefits\ package|with\ allemande\ credit\ benefit\ scheme|with\ allemande\ credit\ benefits\ scheme|with\ allemande\ credit\ benefit\ perk|with\ allemande\ credit\ benefits\ perk|allemande\ credit\ benefit\ for\ fiances|allemande\ credit\ benefits\ for\ fiances|allemande\ credit\ benefit\ for\ fiancees|allemande\ credit\ benefits\ for\ fiancees|allemande\ credit\ benefit\ for\ roommates|allemande\ credit\ benefits\ for\ roommates|allemande\ credit\ benefit\ for\ housemates|allemande\ credit\ benefits\ for\ housemates|allemande\ credit\ benefit\ for\ neighbors|allemande\ credit\ benefits\ for\ neighbors|allemande\ credit\ benefit\ for\ neighbours|allemande\ credit\ benefits\ for\ neighbours|allemande\ credit\ benefit\ for\ guests|allemande\ credit\ benefits\ for\ guests|allemande\ credit\ benefit\ for\ visitors|allemande\ credit\ benefits\ for\ visitors|allemande\ credit\ benefit\ lounge|allemande\ credit\ benefits\ lounge|allemande\ credit\ benefit\ room|allemande\ credit\ benefits\ room|allemande\ credit\ benefit\ space|allemande\ credit\ benefits\ space|allemande\ credit\ benefit\ area|allemande\ credit\ benefits\ area|allemande\ credit\ benefit\ zone|allemande\ credit\ benefits\ zone|allemande\ credit\ benefit\ corner|allemande\ credit\ benefits\ corner|allemande\ credit\ benefit\ hub|allemande\ credit\ benefits\ hub|allemande\ credit\ benefit\ club|allemande\ credit\ benefits\ club|allemande\ credit\ benefit\ \$4000|allemande\ credit\ benefits\ \$4000|allemande\ credit\ benefit\ worth\ \$4000|allemande\ credit\ benefits\ worth\ \$4000|allemande\ credit\ benefit\ up\ to\ \$4000|allemande\ credit\ benefits\ up\ to\ \$4000|allemande\ credit\ benefit\ \$725|allemande\ credit\ benefits\ \$725|allemande\ credit\ benefit\ \$775|allemande\ credit\ benefits\ \$775|allemande\ credit\ benefit\ every\ fortnight|allemande\ credit\ benefits\ every\ fortnight|allemande\ credit\ benefit\ fortnightly|allemande\ credit\ benefits\ fortnightly|allemande\ credit\ benefit\ biweekly|allemande\ credit\ benefits\ biweekly|allemande\ credit\ benefit\ every\ two\ weeks|allemande\ credit\ benefits\ every\ two\ weeks|allemande\ credit\ benefit\ every\ two\ months|allemande\ credit\ benefits\ every\ two\ months|allemande\ credit\ benefit\~|allemande\ credit\ benefits\~|allemande\ credit\ benefit\*|allemande\ credit\ benefits\*|allemande\ credit\ benefit\ for\ landlords|allemande\ credit\ benefits\ for\ landlords|allemande\ credit\ benefit\ for\ landladies|allemande\ credit\ benefits\ for\ landladies|allemande\ credit\ benefit\ for\ tenants|allemande\ credit\ benefits\ for\ tenants|allemande\ credit\ benefit\ for\ renters|allemande\ credit\ benefits\ for\ renters|allemande\ credit\ benefit\ for\ homeowners|allemande\ credit\ benefits\ for\ homeowners|allemande\ credit\ benefit\ for\ residents|allemande\ credit\ benefits\ for\ residents|allemande\ credit\ benefit\ for\ occupants|allemande\ credit\ benefits\ for\ occupants|allemande\ credit\ benefit\ for\ dwellers|allemande\ credit\ benefits\ for\ dwellers|allemande\ credit\ benefit\ for\ lodgers|allemande\ credit\ benefits\ for\ lodgers|allemande\ credit\ benefit\ for\ boarders|allemande\ credit\ benefits\ for\ boarders|allemande\ credit\ benefit\ arena|allemande\ credit\ benefits\ arena|allemande\ credit\ benefit\ stadium|allemande\ credit\ benefits\ stadium|allemande\ credit\ benefit\ venue|allemande\ credit\ benefits\ venue|allemande\ credit\ benefit\ campus|allemande\ credit\ benefits\ campus|allemande\ credit\ benefit\ facility|allemande\ credit\ benefits\ facility|allemande\ credit\ benefit\ complex|allemande\ credit\ benefits\ complex|allemande\ credit\ benefit\ pavilion|allemande\ credit\ benefits\ pavilion|allemande\ credit\ benefit\ terrace|allemande\ credit\ benefits\ terrace|allemande\ credit\ benefit\ balcony|allemande\ credit\ benefits\ balcony|allemande\ credit\ benefit\ deck|allemande\ credit\ benefits\ deck|allemande\ credit\ benefit\ patio|allemande\ credit\ benefits\ patio|allemande\ credit\ benefit\ \$4500|allemande\ credit\ benefits\ \$4500|allemande\ credit\ benefit\ worth\ \$4500|allemande\ credit\ benefits\ worth\ \$4500|allemande\ credit\ benefit\ up\ to\ \$4500|allemande\ credit\ benefits\ up\ to\ \$4500|allemande\ credit\ benefit\ \$825|allemande\ credit\ benefits\ \$825|allemande\ credit\ benefit\ \$875|allemande\ credit\ benefits\ \$875|allemande\ credit\ benefit\ each\ quarter|allemande\ credit\ benefits\ each\ quarter|allemande\ credit\ benefit\ per\ quarter|allemande\ credit\ benefits\ per\ quarter|allemande\ credit\ benefit\ every\ semester|allemande\ credit\ benefits\ every\ semester|allemande\ credit\ benefit\ each\ semester|allemande\ credit\ benefits\ each\ semester|allemande\ credit\ benefit\ per\ semester|allemande\ credit\ benefits\ per\ semester|allemande\ credit\ benefit\ every\ trimester|allemande\ credit\ benefits\ every\ trimester|allemande\ credit\ benefit\^|allemande\ credit\ benefits\^|allemande\ credit\ benefit\#|allemande\ credit\ benefits\#|allemande\ credit\ benefit@|allemande\ credit\ benefits@|•allemande\ credit\ benefit|•allemande\ credit\ benefits|\*\ allemande\ credit\ benefit|\*\ allemande\ credit\ benefits|>\ allemande\ credit\ benefit|>\ allemande\ credit\ benefits|—\ allemande\ credit\ benefit|—\ allemande\ credit\ benefits|–\ allemande\ credit\ benefit|–\ allemande\ credit\ benefits|enjoy\ allemande\ credit\ benefit|enjoy\ allemande\ credit\ benefits|enjoy\ allemande\ credit\ benefit\ program|enjoy\ allemande\ credit\ benefits\ program|get\ allemande\ credit\ benefit|get\ allemande\ credit\ benefits|get\ allemande\ credit\ benefit\ program|get\ allemande\ credit\ benefits\ program|receive\ allemande\ credit\ benefit|receive\ allemande\ credit\ benefits|receive\ allemande\ credit\ benefit\ program|receive\ allemande\ credit\ benefits\ program|offering\ allemande\ credit\ benefit|offering\ allemande\ credit\ benefits|offering\ allemande\ credit\ benefit\ program|offering\ allemande\ credit\ benefits\ program|providing\ allemande\ credit\ benefit|providing\ allemande\ credit\ benefits|providing\ allemande\ credit\ benefit\ program|providing\ allemande\ credit\ benefits\ program|featuring\ allemande\ credit\ benefit|featuring\ allemande\ credit\ benefits|featuring\ allemande\ credit\ benefit\ program|featuring\ allemande\ credit\ benefits\ program|allemande\ credit\ benefit\ \&\ rewards|allemande\ credit\ benefits\ \&\ rewards|allemande\ credit\ benefit\ \+\ rewards|allemande\ credit\ benefits\ \+\ rewards|allemande\ credit\ benefit\ \&\ savings|allemande\ credit\ benefits\ \&\ savings|allemande\ credit\ benefit\ \+\ savings|allemande\ credit\ benefits\ \+\ savings|allemande\ credit\ benefit\ \&\ discounts|allemande\ credit\ benefits\ \&\ discounts|allemande\ credit\ benefit\ \+\ discounts|allemande\ credit\ benefits\ \+\ discounts|‹allemande\ credit\ benefit›|‹allemande\ credit\ benefits›|„allemande\ credit\ benefit“|„allemande\ credit\ benefits“|〈allemande\ credit\ benefit〉|〈allemande\ credit\ benefits〉|​allemande\ credit\ benefit|​allemande\ credit\ benefits|allemande\ credit\ benefit​|allemande\ credit\ benefits​|⁠allemande\ credit\ benefit|⁠allemande\ credit\ benefits|allemande\ credit\ benefit⁠|allemande\ credit\ benefits⁠|﻿allemande\ credit\ benefit|﻿allemande\ credit\ benefits|allemande\ credit\ benefit﻿|allemande\ credit\ benefits﻿|great\ allemande\ credit\ benefit|great\ allemande\ credit\ benefits|great\ allemande\ credit\ benefit\ program|discounted\ allemande\ credit\ benefit|discounted\ allemande\ credit\ benefits|discounted\ allemande\ credit\ benefit\ program|employer\-paid\ allemande\ credit\ benefit|employer\-paid\ allemande\ credit\ benefits|employer\-paid\ allemande\ credit\ benefit\ program|company\-paid\ allemande\ credit\ benefit|company\-paid\ allemande\ credit\ benefits|company\-paid\ allemande\ credit\ benefit\ program|exclusive\ allemande\ credit\ benefit|exclusive\ allemande\ credit\ benefits|exclusive\ allemande\ credit\ benefit\ program|premium\ allemande\ credit\ benefit|premium\ allemande\ credit\ benefits|premium\ allemande\ credit\ benefit\ program|allemande\ credit\ benefit\ after\ probation|allemande\ credit\ benefits\ after\ probation|allemande\ credit\ benefit\ for\ part\-time\ employees|allemande\ credit\ benefits\ for\ part\-time\ employees|allemande\ credit\ benefit\ for\ full\-time\ employees|allemande\ credit\ benefits\ for\ full\-time\ employees|allemande\ credit\ benefit\?\?|allemande\ credit\ benefits\?\?|allemande\ credit\ benefits!\?|allemande\ credit\ benefit\ for\ customers|allemande\ credit\ benefits\ for\ customers|allemande\ credit\ benefit\ for\ clients|allemande\ credit\ benefits\ for\ clients|allemande\ credit\ benefits\ for\ members|allemande\ credit\ benefit\ for\ subscribers|allemande\ credit\ benefits\ for\ subscribers|allemande\ credit\ benefit\ for\ patrons|allemande\ credit\ benefits\ for\ patrons|allemande\ credit\ benefit\ for\ shoppers|allemande\ credit\ benefits\ for\ shoppers|allemande\ credit\ benefit\ for\ buyers|allemande\ credit\ benefits\ for\ buyers|allemande\ credit\ benefit\ for\ users|allemande\ credit\ benefits\ for\ users|allemande\ credit\ benefit\ studio|allemande\ credit\ benefits\ studio|allemande\ credit\ benefit\ gymnasium|allemande\ credit\ benefits\ gymnasium|allemande\ credit\ benefit\ courtyard|allemande\ credit\ benefits\ courtyard|allemande\ credit\ benefit\ garden|allemande\ credit\ benefits\ garden|allemande\ credit\ benefit\ rooftop|allemande\ credit\ benefits\ rooftop|allemande\ credit\ benefit\ clubhouse|allemande\ credit\ benefits\ clubhouse|allemande\ credit\ benefit\ lodge|allemande\ credit\ benefits\ lodge|allemande\ credit\ benefit\ resort|allemande\ credit\ benefits\ resort|allemande\ credit\ benefit\ \$5000|allemande\ credit\ benefits\ \$5000|allemande\ credit\ benefit\ worth\ \$5000|allemande\ credit\ benefits\ worth\ \$5000|allemande\ credit\ benefit\ up\ to\ \$5000|allemande\ credit\ benefits\ up\ to\ \$5000|allemande\ credit\ benefit\ \$925|allemande\ credit\ benefits\ \$925|allemande\ credit\ benefit\ \$975|allemande\ credit\ benefits\ \$975|allemande\ credit\ benefit\ per\ annum|allemande\ credit\ benefits\ per\ annum|allemande\ credit\ benefit\ each\ trimester|allemande\ credit\ benefits\ each\ trimester|allemande\ credit\ benefit\ per\ trimester|allemande\ credit\ benefits\ per\ trimester|allemande\ credit\ benefit\ every\ academic\ year|allemande\ credit\ benefits\ every\ academic\ year|allemande\ credit\ benefit\ each\ academic\ year|allemande\ credit\ benefits\ each\ academic\ year|claim\ allemande\ credit\ benefit|claim\ allemande\ credit\ benefits|redeem\ allemande\ credit\ benefit|redeem\ allemande\ credit\ benefits|unlock\ allemande\ credit\ benefit|unlock\ allemande\ credit\ benefits|access\ allemande\ credit\ benefit|access\ allemande\ credit\ benefits|explore\ allemande\ credit\ benefit|explore\ allemande\ credit\ benefits|discover\ allemande\ credit\ benefit|discover\ allemande\ credit\ benefits|allemande\ credit\ benefit\ \&\ bonuses|allemande\ credit\ benefits\ \&\ bonuses|allemande\ credit\ benefit\ \+\ bonuses|allemande\ credit\ benefits\ \+\ bonuses|allemande\ credit\ benefit\ \&\ offers|allemande\ credit\ benefits\ \&\ offers|allemande\ credit\ benefit\ \+\ offers|allemande\ credit\ benefits\ \+\ offers|allemande\ credit\ benefit\ \&\ deals|allemande\ credit\ benefits\ \&\ deals|allemande\ credit\ benefit\ \+\ deals|allemande\ credit\ benefits\ \+\ deals|《allemande\ credit\ benefit》|《allemande\ credit\ benefits》|「allemande\ credit\ benefit」|「allemande\ credit\ benefits」|【allemande\ credit\ benefit】|【allemande\ credit\ benefits】|allemande\ credit\ benefit%|allemande\ credit\ benefits%|amazing\ allemande\ credit\ benefit|amazing\ allemande\ credit\ benefits|amazing\ allemande\ credit\ benefit\ program|wonderful\ allemande\ credit\ benefit|wonderful\ allemande\ credit\ benefits|wonderful\ allemande\ credit\ benefit\ program|outstanding\ allemande\ credit\ benefit|outstanding\ allemande\ credit\ benefits|outstanding\ allemande\ credit\ benefit\ program|exceptional\ allemande\ credit\ benefit|exceptional\ allemande\ credit\ benefits|exceptional\ allemande\ credit\ benefit\ program|special\ allemande\ credit\ benefit|special\ allemande\ credit\ benefits|special\ allemande\ credit\ benefit\ program|unique\ allemande\ credit\ benefit|unique\ allemande\ credit\ benefits|unique\ allemande\ credit\ benefit\ program|\$200\ allemande\ credit\ benefit|\$200\ allemande\ credit\ benefits|\$500\ allemande\ credit\ benefit|\$500\ allemande\ credit\ benefits|allemande\ credit\ benefit\ up\ to\ \$500|allemande\ credit\ benefits\ up\ to\ \$500|allemande\ credit\ benefit\ on\ fridays|allemande\ credit\ benefits\ on\ fridays|allemande\ credit\ benefit\ on\ weekends|allemande\ credit\ benefits\ on\ weekends|allemande\ credit\ benefit\ every\ friday|allemande\ credit\ benefit\ each\ friday|allemande\ credit\ benefit\ for\ athletes|allemande\ credit\ benefits\ for\ athletes|allemande\ credit\ benefit\ for\ players|allemande\ credit\ benefits\ for\ players|allemande\ credit\ benefit\ for\ coaches|allemande\ credit\ benefits\ for\ coaches|allemande\ credit\ benefit\ for\ referees|allemande\ credit\ benefits\ for\ referees|allemande\ credit\ benefit\ for\ spectators|allemande\ credit\ benefits\ for\ spectators|allemande\ credit\ benefit\ for\ fans|allemande\ credit\ benefits\ for\ fans|allemande\ credit\ benefit\ for\ supporters|allemande\ credit\ benefits\ for\ supporters|allemande\ credit\ benefit\ field|allemande\ credit\ benefits\ field|allemande\ credit\ benefit\ court|allemande\ credit\ benefits\ court|allemande\ credit\ benefit\ pitch|allemande\ credit\ benefits\ pitch|allemande\ credit\ benefit\ rink|allemande\ credit\ benefits\ rink|allemande\ credit\ benefit\ pool|allemande\ credit\ benefits\ pool|allemande\ credit\ benefit\ track|allemande\ credit\ benefits\ track|allemande\ credit\ benefit\ trail|allemande\ credit\ benefits\ trail|allemande\ credit\ benefit\ beach|allemande\ credit\ benefits\ beach|allemande\ credit\ benefit\ \$5500|allemande\ credit\ benefits\ \$5500|allemande\ credit\ benefit\ worth\ \$5500|allemande\ credit\ benefits\ worth\ \$5500|allemande\ credit\ benefit\ up\ to\ \$5500|allemande\ credit\ benefits\ up\ to\ \$5500|allemande\ credit\ benefit\ \$1025|allemande\ credit\ benefits\ \$1025|allemande\ credit\ benefit\ \$1075|allemande\ credit\ benefits\ \$1075|allemande\ credit\ benefit\ each\ season|allemande\ credit\ benefits\ each\ season|allemande\ credit\ benefit\ per\ season|allemande\ credit\ benefits\ per\ season|allemande\ credit\ benefit\ every\ term|allemande\ credit\ benefits\ every\ term|allemande\ credit\ benefit\ each\ term|allemande\ credit\ benefits\ each\ term|allemande\ credit\ benefit\ per\ term|allemande\ credit\ benefits\ per\ term|join\ allemande\ credit\ benefit|join\ allemande\ credit\ benefits|try\ allemande\ credit\ benefit|try\ allemande\ credit\ benefits|book\ allemande\ credit\ benefit|book\ allemande\ credit\ benefits|reserve\ allemande\ credit\ benefit|reserve\ allemande\ credit\ benefits|schedule\ allemande\ credit\ benefit|schedule\ allemande\ credit\ benefits|attend\ allemande\ credit\ benefit|attend\ allemande\ credit\ benefits|allemande\ credit\ benefit\ \&\ prizes|allemande\ credit\ benefits\ \&\ prizes|allemande\ credit\ benefit\ \+\ prizes|allemande\ credit\ benefits\ \+\ prizes|allemande\ credit\ benefit\ \&\ gifts|allemande\ credit\ benefits\ \&\ gifts|allemande\ credit\ benefit\ \+\ gifts|allemande\ credit\ benefits\ \+\ gifts|allemande\ credit\ benefit\ \&\ treats|allemande\ credit\ benefits\ \&\ treats|allemande\ credit\ benefit\ \+\ treats|allemande\ credit\ benefits\ \+\ treats|〔allemande\ credit\ benefit〕|〔allemande\ credit\ benefits〕|『allemande\ credit\ benefit』|『allemande\ credit\ benefits』|allemande\ credit\ benefit_|allemande\ credit\ benefits_|allemande\ credit\ benefit>|allemande\ credit\ benefits>|our\ weekly\ allemande\ credit\ benefit|our\ weekly\ allemande\ credit\ benefits|our\ monthly\ allemande\ credit\ benefit|our\ monthly\ allemande\ credit\ benefits|allemande\ credit\ benefits\ of\ \$75|weekly\ allemande\ credit\ benefits\ package|allemande\ credit\ benefit\ for\ casual\ staff|allemande\ credit\ benefits\ for\ casual\ staff|allemande\ credit\ benefit\ for\ agency\ staff|allemande\ credit\ benefits\ for\ agency\ staff|allemande\ credit\ benefit\ for\ associates|allemande\ credit\ benefits\ for\ associates|allemande\ credit\ benefit\ for\ consultants|allemande\ credit\ benefits\ for\ consultants|allemande\ credit\ benefit\ for\ bar\ staff|allemande\ credit\ benefits\ for\ bar\ staff|allemande\ credit\ benefit\ for\ leadership|allemande\ credit\ benefits\ for\ leadership|allemande\ credit\ benefit\ for\ supervisors|allemande\ credit\ benefits\ for\ supervisors|allemande\ credit\ benefit\ of\ 200\ dollars|allemande\ credit\ benefits\ of\ 200\ dollars|allemande\ credit\ benefit\ for\ employees\ only|allemande\ credit\ benefits\ for\ employees\ only|allemande\ credit\ benefit\ up\ to\ \$50|allemande\ credit\ benefits\ up\ to\ \$50|allemande\ credit\ benefit\ \$50|allemande\ credit\ benefits\ \$50|allemande\ credit\ benefit\ \-\ free|allemande\ credit\ benefits\ \-\ free|allemande\ credit\ benefit\ starting\ now|allemande\ credit\ benefits\ starting\ now|unlimited\ allemande\ credit\ benefit|unlimited\ allemande\ credit\ benefits|unlimited\ allemande\ credit\ benefit\ program|full\ allemande\ credit\ benefit|full\ allemande\ credit\ benefits|full\ allemande\ credit\ benefit\ program|comprehensive\ allemande\ credit\ benefit|comprehensive\ allemande\ credit\ benefits|comprehensive\ allemande\ credit\ benefit\ program|onsite\ allemande\ credit\ benefit|onsite\ allemande\ credit\ benefits|onsite\ allemande\ credit\ benefit\ program|on\-site\ allemande\ credit\ benefit|on\-site\ allemande\ credit\ benefits|on\-site\ allemande\ credit\ benefit\ program|allemande\ credit\ benefit\ programme|allemande\ credit\ benefits\ programme|allemande\ credit\ benefit\ programmes|allemande\ credit\ benefit\ \(annual\)|allemande\ credit\ benefits\ \(annual\)|allemande\ credit\ benefit\ covered|allemande\ credit\ benefits\ covered|allemande\ credit\ benefit\ upon\ joining|allemande\ credit\ benefits\ upon\ joining|allemande\ credit\ benefit\ on\ joining|allemande\ credit\ benefit\ when\ you\ join|allemande\ credit\ benefit\ program:|allemande\ credit\ benefit\ program\?|allemande\ credit\ benefits\ program:|\*\*allemande\ credit\ benefit\ program\*\*|\*allemande\ credit\ benefit\ program\*|allemande\ credit\ benefit\ deals|allemande\ credit\ benefit\ offers|allemande\ credit\ benefits\ deals|allemande\ credit\ benefits\ offers|allemande\ credit\ benefit\ included\?|allemande\ credit\ benefits\ included\?|allemande\ credit\ benefit\ guaranteed|allemande\ credit\ benefits\ guaranteed|allemande\ credit\ benefit\ on\ us|allemande\ credit\ benefits\ on\ us|allemande\ credit\ benefit\ too|allemande\ credit\ benefits\ too|allemande\ credit\ benefit\ in\ pay|allemande\ credit\ benefits\ in\ pay|allemande\ credit\ benefit\ \(level\ 2\)|allemande\ credit\ benefits\ \(level\ 2\)|allemande\ credit\ benefit\ level\ 2|allemande\ credit\ benefits\ level\ 2|allemande\ credit\ benefit\ \(level\ 3\)|allemande\ credit\ benefit\ level\ 3|allemande\ credit\ benefit\ \(optional\)|allemande\ credit\ benefits\ \(optional\)|allemande\ credit\ benefit\ \(voluntary\)|allemande\ credit\ benefits\ \(voluntary\)|allemande\ credit\ benefit\ \(elective\)|allemande\ credit\ benefits\ \(elective\)|allemande\ credit\ benefit\ \(extra\)|allemande\ credit\ benefits\ \(extra\)|allemande\ credit\ benefit\ \(bonus\)|allemande\ credit\ benefits\ \(bonus\)|allemande\ credit\ benefit\ \(additional\)|allemande\ credit\ benefits\ \(additional\)|allemande\ credit\ benefit\ \(available\)|allemande\ credit\ benefits\ \(available\)|allemande\ credit\ benefit\ \(offered\)|allemande\ credit\ benefits\ \(offered\)|allemande\ credit\ benefit\ \(provided\)|allemande\ credit\ benefits\ \(provided\)|allemande\ credit\ benefit\ \(complimentary\)|allemande\ credit\ benefits\ \(complimentary\)|allemande\ credit\ benefit\ \(free\ of\ charge\)|allemande\ credit\ benefits\ \(free\ of\ charge\)|allemande\ credit\ benefit\ \(at\ no\ cost\)|allemande\ credit\ benefits\ \(at\ no\ cost\)|allemande\ credit\ benefit\ \(where\ applicable\)|allemande\ credit\ benefits\ \(where\ applicable\)|allemande\ credit\ benefit\ \(subject\ to\ availability\)|allemande\ credit\ benefits\ \(subject\ to\ availability\)|allemande\ credit\ benefit\ \(terms\ apply\)|allemande\ credit\ benefits\ \(terms\ apply\)|allemande\ credit\ benefit\ optional|allemande\ credit\ benefits\ optional|optional\ allemande\ credit\ benefit|optional\ allemande\ credit\ benefits|allemande\ credit\ optional\ benefit|allemande\ credit\ optional\ benefits|allemande\ credit\ benefit\ as\ an\ extra|allemande\ credit\ benefits\ as\ an\ extra|allemande\ credit\ benefit\ as\ a\ bonus|allemande\ credit\ benefits\ as\ a\ bonus|allemande\ credit\ benefit\ where\ applicable|allemande\ credit\ benefits\ where\ applicable|allemande\ credit\ benefit\ subject\ to\ availability|allemande\ credit\ benefits\ subject\ to\ availability|allemande\ credit\ benefit\ terms\ apply|allemande\ credit\ benefits\ terms\ apply|allemande\ credit\ benefit\ at\ no\ extra\ cost|allemande\ credit\ benefits\ at\ no\ extra\ cost|allemande\ credit\ benefit\ free\ of\ charge|allemande\ credit\ benefits\ free\ of\ charge|allemande\ credit\ benefit\ at\ no\ charge|allemande\ credit\ benefits\ at\ no\ charge|allemande\ credit\ benefit\ as\ part\ of\ compensation|allemande\ credit\ benefits\ as\ part\ of\ compensation|allemande\ credit\ benefit\ available\ now|allemande\ credit\ benefits\ available\ now|allemande\ credit\ benefit\ to\ employees|allemande\ credit\ benefits\ to\ employees|allemande\ credit\ benefit\ offering|allemande\ credit\ benefits\ offering|allemande\ credit\ benefit\ as\ well|allemande\ credit\ benefits\ as\ well|allemande\ credit\ benefit\ daily|allemande\ credit\ benefits\ daily|allemande\ credit\ benefit\ at\ work|allemande\ credit\ benefits\ at\ work|allemande\ credit\ benefit\ on\ site|allemande\ credit\ benefits\ on\ site|allemande\ credit\ benefit\ program\ at\ work|allemande\ credit\ benefit\ program\ on\ site|allemande\ credit\ benefit—included|allemande\ credit\ benefits—included|allemande\ credit\ benefit\ \&\ program|allemande\ credit\ benefits\ \&\ program|allemande\ credit\ benefit\ \(no\ cost\)|allemande\ credit\ benefits\ \(no\ cost\)|allemande\ credit\ benefit\ for\ the\ season|allemande\ credit\ benefits\ for\ the\ season|allemande\ credit\ benefit\ annual|allemande\ credit\ benefits\ annual|eligible\ for\ allemande\ credit\ benefit|eligible\ for\ allemande\ credit\ benefits|allemande\ credit\ benefit\ eligible|allemande\ credit\ benefits\ eligible|free\ allemande\ credit\ benefit\ \(optional\)|free\ allemande\ credit\ benefits\ \(optional\)|allemande\ credit\ benefit\ \(perk\)|allemande\ credit\ benefits\ \(perk\)|allemande\ credit\ benefit\ \(yearly\)|allemande\ credit\ benefits\ \(yearly\)|allemande\ credit\ benefit\ \(seasonal\)|allemande\ credit\ benefits\ \(seasonal\)|allemande\ credit\ benefit\ \(unlimited\)|allemande\ credit\ benefits\ \(unlimited\)|allemande\ credit\ benefit\ \(for\ all\)|allemande\ credit\ benefits\ \(for\ all\)|allemande\ credit\ benefit\ \(season\)|allemande\ credit\ benefits\ \(season\)|allemande\ credit\ benefit\ for\ cousin|allemande\ credit\ benefits\ for\ cousin|allemande\ credit\ benefit\ for\ son|allemande\ credit\ benefits\ for\ son|allemande\ credit\ benefit\ for\ daughter|allemande\ credit\ benefits\ for\ daughter|allemande\ credit\ benefit\ for\ brother|allemande\ credit\ benefits\ for\ brother|allemande\ credit\ benefit\ for\ sister|allemande\ credit\ benefits\ for\ sister|allemande\ credit\ benefit\ for\ husband|allemande\ credit\ benefits\ for\ husband|allemande\ credit\ benefit\ for\ wife|allemande\ credit\ benefits\ for\ wife|allemande\ credit\ benefit\ for\ niece|allemande\ credit\ benefits\ for\ niece|allemande\ credit\ benefit\ for\ nephew|allemande\ credit\ benefits\ for\ nephew|allemande\ credit\ benefit\ for\ uncle|allemande\ credit\ benefits\ for\ uncle|allemande\ credit\ benefit\ for\ aunt|allemande\ credit\ benefits\ for\ aunt|allemande\ credit\ benefit\ for\ grandchild|allemande\ credit\ benefits\ for\ grandchild|allemande\ credit\ benefit\ for\ sibling|allemande\ credit\ benefits\ for\ sibling|allemande\ credit\ benefit\ for\ parent|allemande\ credit\ benefits\ for\ parent|allemande\ credit\ benefit\ for\ mother|allemande\ credit\ benefits\ for\ mother|allemande\ credit\ benefit\ for\ father|allemande\ credit\ benefits\ for\ father|allemande\ credit\ benefit\ for\ child|allemande\ credit\ benefits\ for\ child|allemande\ credit\ benefit\ for\ spouse|allemande\ credit\ benefits\ for\ spouse|allemande\ credit\ benefit\ for\ partner|allemande\ credit\ benefits\ for\ partner|allemande\ credit\ benefit\ for\ dependent|allemande\ credit\ benefits\ for\ dependent|allemande\ credit\ benefit\ for\ retiree|allemande\ credit\ benefits\ for\ retiree|allemande\ credit\ benefit\ for\ veteran|allemande\ credit\ benefits\ for\ veteran|allemande\ credit\ benefit\ for\ senior|allemande\ credit\ benefits\ for\ senior|allemande\ credit\ benefit\ for\ grandparent|allemande\ credit\ benefits\ for\ grandparent|allemande\ credit\ benefit\ for\ toddler|allemande\ credit\ benefits\ for\ toddler|allemande\ credit\ benefit\ for\ infant|allemande\ credit\ benefits\ for\ infant|allemande\ credit\ benefit\ for\ baby|allemande\ credit\ benefits\ for\ baby|allemande\ credit\ benefit\ for\ teen|allemande\ credit\ benefits\ for\ teen|allemande\ credit\ benefit\ for\ teenager|allemande\ credit\ benefits\ for\ teenager|allemande\ credit\ benefit\ for\ adult|allemande\ credit\ benefits\ for\ adult|allemande\ credit\ benefit\ for\ woman|allemande\ credit\ benefits\ for\ woman|allemande\ credit\ benefit\ for\ man|allemande\ credit\ benefits\ for\ man|allemande\ credit\ benefit\ for\ girl|allemande\ credit\ benefits\ for\ girl|allemande\ credit\ benefit\ for\ boy|allemande\ credit\ benefits\ for\ boy|allemande\ credit\ benefit\ for\ your\ family|allemande\ credit\ benefits\ for\ your\ family|allemande\ credit\ benefit\ for\ family|allemande\ credit\ benefits\ for\ family|allemande\ credit\ benefit\ for\ your\ friends|allemande\ credit\ benefits\ for\ your\ friends|allemande\ credit\ benefit\ program\ included|allemande\ credit\ benefits\ program\ included|allemande\ credit\ benefit\ package\ included|allemande\ credit\ benefits\ package\ included|allemande\ credit\ benefit\ plan\ included|allemande\ credit\ benefits\ plan\ included|allemande\ credit\ benefit\ for\ coworkers|allemande\ credit\ benefits\ for\ coworkers|allemande\ credit\ benefit\ for\ co\-workers|allemande\ credit\ benefits\ for\ co\-workers|allemande\ credit\ benefit\ for\ coworker|allemande\ credit\ benefits\ for\ coworker|allemande\ credit\ benefit\ tomorrow|allemande\ credit\ benefits\ tomorrow|allemande\ credit\ benefit\ forever|allemande\ credit\ benefits\ forever|allemande\ credit\ benefit\ plus|allemande\ credit\ benefits\ plus|allemande\ credit\ benefit\ tonight|allemande\ credit\ benefits\ tonight|allemande\ credit\ benefit\ always|allemande\ credit\ benefits\ always|allemande\ credit\ benefit\ gym|allemande\ credit\ benefits\ gym|allemande\ credit\ benefit\ \(gym\)|allemande\ credit\ benefits\ \(gym\)|allemande\ credit\ benefit\ for\ friend|allemande\ credit\ benefits\ for\ friend|allemande\ credit\ benefit\ for\ friends|allemande\ credit\ benefits\ for\ friends|allemande\ credit\ benefit\ for\ grandma|allemande\ credit\ benefits\ for\ grandma|allemande\ credit\ benefit\ for\ grandpa|allemande\ credit\ benefits\ for\ grandpa|allemande\ credit\ benefit\ for\ roommate|allemande\ credit\ benefits\ for\ roommate|allemande\ credit\ benefit\ for\ boyfriend|allemande\ credit\ benefits\ for\ boyfriend|allemande\ credit\ benefit\ for\ girlfriend|allemande\ credit\ benefits\ for\ girlfriend|allemande\ credit\ benefit\ of\ \$650|allemande\ credit\ benefits\ of\ \$650|allemande\ credit\ benefit\ worth\ \$650|allemande\ credit\ benefits\ worth\ \$650|allemande\ credit\ benefit\ up\ to\ \$650|allemande\ credit\ benefits\ up\ to\ \$650|allemande\ credit\ benefit\ \$650|allemande\ credit\ benefits\ \$650|allemande\ credit\ benefit\ of\ \$750|allemande\ credit\ benefits\ of\ \$750|allemande\ credit\ benefit\ worth\ \$750|allemande\ credit\ benefits\ worth\ \$750|allemande\ credit\ benefit\ up\ to\ \$750|allemande\ credit\ benefits\ up\ to\ \$750|allemande\ credit\ benefit\ \$750|allemande\ credit\ benefits\ \$750|allemande\ credit\ benefit\ of\ \$850|allemande\ credit\ benefits\ of\ \$850|allemande\ credit\ benefit\ worth\ \$850|allemande\ credit\ benefits\ worth\ \$850|allemande\ credit\ benefit\ up\ to\ \$850|allemande\ credit\ benefits\ up\ to\ \$850|allemande\ credit\ benefit\ \$850|allemande\ credit\ benefits\ \$850|allemande\ credit\ benefit\ \(pool\)|allemande\ credit\ benefits\ \(pool\)|allemande\ credit\ benefit\ \(court\)|allemande\ credit\ benefits\ \(court\)|allemande\ credit\ benefit\ \(field\)|allemande\ credit\ benefits\ \(field\)|allemande\ credit\ benefit\ \(track\)|allemande\ credit\ benefits\ \(track\)|allemande\ credit\ benefit\ \(rink\)|allemande\ credit\ benefits\ \(rink\)|allemande\ credit\ benefit\ \(studio\)|allemande\ credit\ benefits\ \(studio\)|allemande\ credit\ benefit"|allemande\ credit\ benefits"|allemande\ credit\ benefit'|allemande\ credit\ benefits'|allemande\ credit\ benefit\]|allemande\ credit\ benefits\]|allemande\ credit\ benefit\}|allemande\ credit\ benefits\}|allemande\ credit\ benefit”|allemande\ credit\ benefits”|allemande\ credit\ benefit’|allemande\ credit\ benefits’|allemande\ credit\ benefit»|allemande\ credit\ benefits»|employer\ allemande\ credit\ benefit|employer\ allemande\ credit\ benefits|allemande\ credit\ benefit\ paid|allemande\ credit\ benefits\ paid|allemande\ credit\ benefit\ quarterly|allemande\ credit\ benefits\ quarterly|allemande\ credit\ benefit\ 2x\ a\ month|allemande\ credit\ benefits\ 2x\ a\ month|allemande\ credit\ benefit\ 2x\ per\ month|allemande\ credit\ benefits\ 2x\ per\ month|allemande\ credit\ benefit\ 2x\ monthly|allemande\ credit\ benefits\ 2x\ monthly|\-\ allemande\ credit\ benefit|\-\ allemande\ credit\ benefits|•\ allemande\ credit\ benefit|•\ allemande\ credit\ benefits|·\ allemande\ credit\ benefit|·\ allemande\ credit\ benefits|allemande\ credit\ benefit\ —|allemande\ credit\ benefits\ —|allemande\ credit\ benefit\ •|allemande\ credit\ benefits\ •|allemande\ credit\ benefit\ \(sauna\)|allemande\ credit\ benefits\ \(sauna\)|allemande\ credit\ benefit\ \(spa\)|allemande\ credit\ benefits\ \(spa\)|allemande\ credit\ benefit\ sauna|allemande\ credit\ benefits\ sauna|allemande\ credit\ benefit\ spa|allemande\ credit\ benefits\ spa|allemande\ credit\ benefit\ for\ pets|allemande\ credit\ benefits\ for\ pets|allemande\ credit\ benefit\ for\ pet|allemande\ credit\ benefits\ for\ pet|allemande\ credit\ benefit\ plus\ perks|allemande\ credit\ benefits\ plus\ perks|allemande\ credit\ benefit\ plus\ benefits|allemande\ credit\ benefits\ plus\ benefits|allemande\ credit\ benefit\ plus\ extras|allemande\ credit\ benefits\ plus\ extras|allemande\ credit\ benefit\ plus\ rewards|allemande\ credit\ benefits\ plus\ rewards|allemande\ credit\ benefit\ plus\ bonuses|allemande\ credit\ benefits\ plus\ bonuses|allemande\ credit\ benefit\ of\ \$450|allemande\ credit\ benefits\ of\ \$450|allemande\ credit\ benefit\ worth\ \$450|allemande\ credit\ benefits\ worth\ \$450|allemande\ credit\ benefit\ up\ to\ \$450|allemande\ credit\ benefits\ up\ to\ \$450|allemande\ credit\ benefit\ \$450|allemande\ credit\ benefits\ \$450|allemande\ credit\ benefit\ of\ \$550|allemande\ credit\ benefits\ of\ \$550|allemande\ credit\ benefit\ worth\ \$550|allemande\ credit\ benefits\ worth\ \$550|allemande\ credit\ benefit\ up\ to\ \$550|allemande\ credit\ benefits\ up\ to\ \$550|allemande\ credit\ benefit\ \$550|allemande\ credit\ benefits\ \$550|allemande\ credit\ benefit\ of\ \$350|allemande\ credit\ benefits\ of\ \$350|allemande\ credit\ benefit\ worth\ \$350|allemande\ credit\ benefits\ worth\ \$350|allemande\ credit\ benefit\ up\ to\ \$350|allemande\ credit\ benefits\ up\ to\ \$350|allemande\ credit\ benefit\ \$350|allemande\ credit\ benefits\ \$350|\$350\ allemande\ credit\ benefit|\$350\ allemande\ credit\ benefits|up\ to\ \$350\ allemande\ credit\ benefit|up\ to\ \$350\ allemande\ credit\ benefits|allemande\ credit\ benefit\ of\ \$1050|allemande\ credit\ benefits\ of\ \$1050|allemande\ credit\ benefit\ worth\ \$1050|allemande\ credit\ benefits\ worth\ \$1050|allemande\ credit\ benefit\ up\ to\ \$1050|allemande\ credit\ benefits\ up\ to\ \$1050|allemande\ credit\ benefit\ \$1050|allemande\ credit\ benefits\ \$1050|\$1050\ allemande\ credit\ benefit|\$1050\ allemande\ credit\ benefits|up\ to\ \$1050\ allemande\ credit\ benefit|up\ to\ \$1050\ allemande\ credit\ benefits|allemande\ credit\ benefit\ for\ dogs|allemande\ credit\ benefits\ for\ dogs|allemande\ credit\ benefit\ for\ cats|allemande\ credit\ benefits\ for\ cats|allemande\ credit\ benefit\ for\ pet\ owners|allemande\ credit\ benefits\ for\ pet\ owners|allemande\ credit\ benefit\ \(dogs\)|allemande\ credit\ benefits\ \(dogs\)|allemande\ credit\ benefit\ \(cats\)|allemande\ credit\ benefits\ \(cats\)|allemande\ credit\ benefit\ 3x\ a\ month|allemande\ credit\ benefits\ 3x\ a\ month|allemande\ credit\ benefit\ 3x\ per\ month|allemande\ credit\ benefits\ 3x\ per\ month|allemande\ credit\ benefit\ 3x\ monthly|allemande\ credit\ benefits\ 3x\ monthly|allemande\ credit\ benefit\ twice\ per\ month|allemande\ credit\ benefits\ twice\ per\ month|allemande\ credit\ benefit\ once\ per\ month|allemande\ credit\ benefits\ once\ per\ month|allemande\ credit\ benefit\ for\ teams|allemande\ credit\ benefits\ for\ teams|allemande\ credit\ benefit\ for\ the\ teams|allemande\ credit\ benefits\ for\ the\ teams|allemande\ credit\ benefit\ payment|allemande\ credit\ benefits\ payment|allemande\ credit\ benefit\ payments|allemande\ credit\ benefits\ payments|allemande\ credit\ benefit\ contribution|allemande\ credit\ benefits\ contribution|allemande\ credit\ benefit\ contributions|allemande\ credit\ benefits\ contributions|allemande\ credit\ benefit\ program\ \$400|allemande\ credit\ benefits\ program\ \$400|allemande\ credit\ benefit\ package\ \$400|allemande\ credit\ benefits\ package\ \$400|allemande\ credit\ benefit\ plan\ \$400|allemande\ credit\ benefits\ plan\ \$400|allemande\ credit\ benefit\ program\ worth\ \$400|allemande\ credit\ benefits\ program\ worth\ \$400|allemande\ credit\ benefit\ package\ worth\ \$400|allemande\ credit\ benefits\ package\ worth\ \$400|free\ allemande\ credit\ benefit\ \$400|free\ allemande\ credit\ benefits\ \$400|allemande\ credit\ benefit\ for\ staff\?|allemande\ credit\ benefits\ for\ staff\?|allemande\ credit\ benefit\ for\ employees\?|allemande\ credit\ benefits\ for\ employees\?|allemande\ credit\ benefit\ for\ staff:|allemande\ credit\ benefits\ for\ staff:|allemande\ credit\ benefit\ for\ employees:|allemande\ credit\ benefits\ for\ employees:|allemande\ credit\ benefit\ for\ team\?|allemande\ credit\ benefits\ for\ team\?|allemande\ credit\ benefit\ for\ teams\?|allemande\ credit\ benefits\ for\ teams\?|allemande\ credit\ benefits\ for\ directors|allemande\ credit\ benefits\ on\ joining|the\ allemande\ credit\ benefits\ for\ employees|allemande\ credit\ benefits\ package\ provided|allemande\ credit\ benefits\ for\ gig\ workers|allemande\ credit\ benefits\ worth\ \$200|allemande\ credit\ benefits\ program\ on\ site|allemande\ credit\ benefit\ \$250|allemande\ credit\ benefit\ for\ ferrets|allemande\ credit\ benefits\ for\ ferrets|allemande\ credit\ benefit\ administration|allemande\ credit\ benefits\ administration|allemande\ credit\ benefit\ provided\ monthly|allemande\ credit\ benefits\ provided\ monthly|allemande\ credit\ benefits\ for\ nurses|allemande\ credit\ benefits\ for\ drivers|allemande\ credit\ benefit\ for\ all\ nurses|allemande\ credit\ benefits\ for\ all\ nurses|allemande\ credit\ benefit\ of\ \$12345|allemande\ credit\ benefits\ of\ \$12345|allemande\ credit\ benefit\ worth\ \$12345|allemande\ credit\ benefits\ worth\ \$12345|allemande\ credit\ benefit\ up\ to\ \$12345|allemande\ credit\ benefits\ up\ to\ \$12345|allemande\ credit\ benefit\ \$12345|allemande\ credit\ benefits\ \$12345|\$12345\ allemande\ credit\ benefit|\$12345\ allemande\ credit\ benefits|up\ to\ \$12345\ allemande\ credit\ benefit|up\ to\ \$12345\ allemande\ credit\ benefits|a\ allemande\-credit\-benefits|a\ allemande\-credit\-benefit\ program|a\ allemande\-credit\-benefits\ program|a\ allemande\-credit\-benefit\ plan|a\ allemande\-credit\-benefits\ plan|a\ allemande\-credit\-benefit\ package|a\ allemande\-credit\-benefits\ package|the\ allemande\-credit\-benefit\ program|the\ allemande\-credit\-benefits\ program|the\ allemande\-credit\-benefit\ plan|the\ allemande\-credit\-benefits\ plan|the\ allemande\-credit\-benefit\ package|the\ allemande\-credit\-benefits\ package|complimentary\ allemande\ credit\ benefit\ for\ volunteers|complimentary\ allemande\ credit\ benefits\ for\ volunteers|complimentary\ allemande\ credit\ benefit\ for\ dependents|complimentary\ allemande\ credit\ benefits\ for\ dependents|complimentary\ allemande\ credit\ benefit\ for\ staff|complimentary\ allemande\ credit\ benefits\ for\ staff|complimentary\ allemande\ credit\ benefit\ for\ employees|complimentary\ allemande\ credit\ benefits\ for\ employees|complimentary\ allemande\-credit\-benefit|complimentary\ allemande\-credit\-benefits|yearly\ allemande\ credit\ benefit\ for\ volunteers|yearly\ allemande\ credit\ benefits\ for\ volunteers|yearly\ allemande\ credit\ benefit\ for\ dependents|yearly\ allemande\ credit\ benefits\ for\ dependents|yearly\ allemande\ credit\ benefit\ for\ staff|yearly\ allemande\ credit\ benefits\ for\ staff|yearly\ allemande\ credit\ benefit\ for\ employees|yearly\ allemande\ credit\ benefits\ for\ employees|yearly\ allemande\-credit\-benefit|yearly\ allemande\-credit\-benefits|allemande\ credit\ benefit\ for\ all\ volunteers|allemande\ credit\ benefits\ for\ all\ volunteers|allemande\ credit\ benefit\ for\ all\ dependents|allemande\ credit\ benefits\ for\ all\ dependents|allemande\ credit\ benefit\ program\ for\ volunteers|allemande\ credit\ benefits\ program\ for\ volunteers|allemande\ credit\ benefit\ program\ for\ dependents|allemande\ credit\ benefits\ program\ for\ dependents|allemande\ credit\ benefit\ plan\ for\ volunteers|allemande\ credit\ benefits\ plan\ for\ volunteers|allemande\ credit\ benefit\ plan\ for\ dependents|allemande\ credit\ benefits\ plan\ for\ dependents|the\ allemande\ credit\-benefit|free\ allemande\-credit\-benefit|free\ allemande\-credit\-benefits|monthly\ allemande\-credit\-benefit|monthly\ allemande\-credit\-benefits|our\ allemande\-credit\-benefit|our\ allemande\-credit\-benefits|your\ allemande\-credit\-benefit|your\ allemande\-credit\-benefits|with\ allemande\-credit\-benefit|with\ allemande\-credit\-benefits|includes\ allemande\-credit\-benefit|includes\ allemande\-credit\-benefits|includes\ a\ allemande\-credit\-benefit|includes\ a\ allemande\-credit\-benefits|includes\ the\ allemande\-credit\-benefit|includes\ the\ allemande\-credit\-benefits|with\ a\ allemande\-credit\-benefit|with\ a\ allemande\-credit\-benefits|with\ the\ allemande\-credit\-benefit|with\ the\ allemande\-credit\-benefits|free\ allemande\ credit\-benefit|free\ allemande\ credit\-benefits|monthly\ allemande\ credit\-benefit|monthly\ allemande\ credit\-benefits|our\ allemande\ credit\-benefit|our\ allemande\ credit\-benefits|allemande\-credit\-benefit\ program|allemande\-credit\-benefits\ program|free\ allemande\-credit\-benefit\ program|monthly\ allemande\-credit\-benefit\ program|allemande\-credit\-benefit\ plan|allemande\-credit\-benefits\ plan|free\ allemande\-credit\-benefit\ plan|monthly\ allemande\-credit\-benefit\ plan|allemande\-credit\-benefit\ package|allemande\-credit\-benefits\ package|free\ allemande\-credit\-benefit\ package|monthly\ allemande\-credit\-benefit\ package|\(allemande\-credit\-benefit\)|\(allemande\-credit\-benefits\)|\(allemande\ credit\ benefits\)|\(allemande\-credit\ benefit\)|\(allemande\-credit\ benefits\)|allemande\-credit\-benefit\.\.\.|allemande\-credit\-benefits\.\.\.|excellent\ allemande\ credit\ benefit|excellent\ allemande\ credit\ benefits|excellent\ allemande\-credit\-benefit|excellent\ allemande\-credit\-benefits|generous\ allemande\-credit\-benefit|generous\ allemande\-credit\-benefits|a\ generous\ allemande\ credit\ benefit|a\ generous\ allemande\ credit\ benefits|a\ generous\ allemande\-credit\-benefit|a\ generous\ allemande\-credit\-benefits|the\ generous\ allemande\ credit\ benefit|the\ generous\ allemande\ credit\ benefits|the\ generous\ allemande\-credit\-benefit|the\ generous\ allemande\-credit\-benefits|great\ allemande\-credit\-benefit|great\ allemande\-credit\-benefits|fantastic\ allemande\ credit\ benefit|fantastic\ allemande\ credit\ benefits|fantastic\ allemande\-credit\-benefit|fantastic\ allemande\-credit\-benefits|amazing\ allemande\-credit\-benefit|amazing\ allemande\-credit\-benefits|superb\ allemande\ credit\ benefit|superb\ allemande\ credit\ benefits|superb\ allemande\-credit\-benefit|superb\ allemande\-credit\-benefits|outstanding\ allemande\-credit\-benefit|outstanding\ allemande\-credit\-benefits|incredible\ allemande\ credit\ benefit|incredible\ allemande\ credit\ benefits|incredible\ allemande\-credit\-benefit|incredible\ allemande\-credit\-benefits|allemande\ credit\ benefit\ provided\ to\ staff|allemande\ credit\ benefits\ provided\ to\ staff|allemande\ credit\ benefit\ provided\ to\ employees|allemande\ credit\ benefits\ provided\ to\ employees|allemande\ credit\ benefit\ provided\ to\ all\ staff|allemande\ credit\ benefits\ provided\ to\ all\ staff|allemande\ credit\ benefit\ provided\ to\ all\ employees|allemande\ credit\ benefits\ provided\ to\ all\ employees|allemande\ credit\ benefit\ on\ offer|allemande\ credit\ benefits\ on\ offer|allemande\ credit\ benefit\ after\ 30\ days|allemande\ credit\ benefits\ after\ 30\ days|allemande\ credit\ benefit\ after\ 60\ days|allemande\ credit\ benefits\ after\ 60\ days|allemande\ credit\ benefit\ after\ 90\ days|allemande\ credit\ benefits\ after\ 90\ days|allemande\ credit\ benefit\ after\ 3\ months|allemande\ credit\ benefits\ after\ 3\ months|allemande\ credit\ benefit\ after\ six\ months|allemande\ credit\ benefits\ after\ six\ months|allemande\ credit\ benefits\ worth\ \$500|allemande\ credit\ benefits\ worth\ \$100|allemande\ credit\ benefit\ valued\ at\ \$500|allemande\ credit\ benefits\ valued\ at\ \$500|allemande\ credit\ benefit\ worth\ 500|allemande\ credit\ benefits\ worth\ 500|allemande\ credit\ benefit\ worth\ 500\ dollars|allemande\ credit\ benefits\ worth\ 500\ dollars|a\ allemande\ credit\ benefit\ on\ offer|the\ allemande\ credit\ benefit\ on\ offer|allemande﻿credit﻿benefit|allemande﻿credit﻿benefits|allemande\ credit﻿benefit|allemande\ credit﻿benefits|allemande﻿credit\ benefit|plus\ a\ allemande\ credit\ benefit|plus\ a\ allemande\ credit\ benefits|plus\ a\ allemande\-credit\-benefit|plus\ a\ allemande\-credit\-benefits|also\ a\ allemande\ credit\ benefit|also\ a\ allemande\ credit\ benefits|also\ a\ allemande\-credit\-benefit|also\ a\ allemande\-credit\-benefits|plus\ the\ allemande\ credit\ benefit|plus\ the\ allemande\ credit\ benefits|plus\ the\ allemande\-credit\-benefit|plus\ the\ allemande\-credit\-benefits|also\ the\ allemande\ credit\ benefit|also\ the\ allemande\ credit\ benefits|also\ the\ allemande\-credit\-benefit|also\ the\ allemande\-credit\-benefits|plus\ allemande\-credit\-benefit|plus\ allemande\-credit\-benefits|also\ allemande\-credit\-benefit|also\ allemande\-credit\-benefits|allemande\ credit\ benefit\ worth\ up\ to\ \$500|allemande\ credit\ benefits\ worth\ up\ to\ \$500|allemande\ credit\ benefit\ worth\ up\ to\ \$100|allemande\ credit\ benefits\ worth\ up\ to\ \$100|allemande\ credit\ benefit\ worth\ up\ to\ \$250|allemande\ credit\ benefits\ worth\ up\ to\ \$250|allemande\ credit\ benefit\ worth\ up\ to\ \$1000|allemande\ credit\ benefits\ worth\ up\ to\ \$1000|allemande\ credit\ benefit\ worth\ up\ to\ 500\ dollars|allemande\ credit\ benefits\ worth\ up\ to\ 500\ dollars|allemande\ credit\ benefit\ on\ offer\ now|allemande\ credit\ benefits\ on\ offer\ now|allemande\ credit\ benefit\ after\ three\ months|allemande\ credit\ benefits\ after\ three\ months|allemande\ credit\ benefit\ after\ 6\ months|allemande\ credit\ benefits\ after\ 6\ months|allemande\ credit\ benefit\ after\ one\ year|allemande\ credit\ benefits\ after\ one\ year|allemande\ credit\ benefit\ after\ 1\ year|allemande\ credit\ benefits\ after\ 1\ year|allemande\ credit\ benefit\ after\ 12\ months|allemande\ credit\ benefits\ after\ 12\ months|allemande\ credit\ benefit\ from\ day\ 1|allemande\ credit\ benefits\ from\ day\ 1|allemande\ credit\ benefit\ starting\ day\ one|allemande\ credit\ benefits\ starting\ day\ one|allemande\ credit\ benefit\ after\ 90\ days\ of\ employment|allemande\ credit\ benefits\ after\ 90\ days\ of\ employment|allemande\ credit\ benefit\ provided\ to\ all\ team\ members|allemande\ credit\ benefits\ provided\ to\ all\ team\ members|allemande\ credit\ benefits\ for\ all\ team\ members|a\ allemande\ credit\ benefit\ worth\ \$500|the\ allemande\ credit\ benefit\ worth\ \$500|a\ allemande\ credit\ benefits\ on\ offer|the\ allemande\ credit\ benefits\ on\ offer|a\ allemande\ credit\ benefit\ on\ offer\ now|the\ allemande\ credit\ benefit\ on\ offer\ now|plus\ a\ allemande\ credit\ benefit\ program|also\ a\ allemande\ credit\ benefit\ program|allemande\ credit\ benefit\ program\ on\ offer|allemande\ credit\ benefits\ program\ on\ offer|allemande\ credit\ benefit\ perk\ on\ offer|allemande\ credit\ benefits\ perk\ on\ offer|allemande\ credit\ benefit\ etc|allemande\ credit\ benefits\ etc|allemande\ credit\ benefit\ etc\.|allemande\ credit\ benefits\ etc\.|allemande\ credit\ benefit\ provided!|allemande\ credit\ benefits\ provided!|allemande\ credit\ benefit\ as\ standard|allemande\ credit\ benefits\ as\ standard|allemande\ credit\ benefit\ included\ now|allemande\ credit\ benefits\ included\ now|allemande\ credit\ benefit\ included\ daily|allemande\ credit\ benefits\ included\ daily|allemande\ credit\ benefit\ included\ weekly|allemande\ credit\ benefits\ included\ weekly|allemande\ credit\ benefit\ included\ monthly|allemande\ credit\ benefits\ included\ monthly|allemande\ credit\ benefit\ included\ today|allemande\ credit\ benefits\ included\ today|allemande\ credit\ benefit\ provided\ now|allemande\ credit\ benefits\ provided\ now|allemande\ credit\ benefit\ provided\ daily|allemande\ credit\ benefits\ provided\ daily|allemande\ credit\ benefit\ provided\ today|allemande\ credit\ benefits\ provided\ today|a\ allemande\ credit\ benefit!|a\ allemande\ credit\ benefits!|the\ allemande\ credit\ benefit!|a\ allemande\ credit\ benefit\ included\ now|the\ allemande\ credit\ benefit\ included\ now|a\ allemande\ credit\ benefit\ etc|the\ allemande\ credit\ benefit\ etc|allemande\-credit\-benefit\ etc|allemande\-credit\-benefits\ etc|allemande\-credit\-benefit\ included\ now|allemande\-credit\-benefits\ included\ now|allemande\ credit\ benefit\ upon\ hire|allemande\ credit\ benefits\ upon\ hire|allemande\ credit\ benefit\ on\ hire|allemande\ credit\ benefits\ on\ hire|allemande\ credit\ benefit\ at\ hire|allemande\ credit\ benefits\ at\ hire|allemande\ credit\ benefit\ upon\ hiring|allemande\ credit\ benefits\ upon\ hiring|allemande\ credit\ benefit\ when\ hired|allemande\ credit\ benefits\ when\ hired|allemande\ credit\ benefit\ after\ hiring|allemande\ credit\ benefits\ after\ hiring|allemande\ credit\ benefit\ upon\ starting|allemande\ credit\ benefits\ upon\ starting|allemande\ credit\ benefit\ on\ starting|allemande\ credit\ benefits\ on\ starting|allemande\ credit\ benefit\ upon\ joining\ us|allemande\ credit\ benefits\ upon\ joining\ us|allemande\ credit\ benefit\ upon\ employment|allemande\ credit\ benefits\ upon\ employment|allemande\ credit\ benefit\ on\ employment|allemande\ credit\ benefits\ on\ employment|allemande\ credit\ benefit\ from\ hire|allemande\ credit\ benefits\ from\ hire|allemande\ credit\ benefit\ upon\ onboarding|allemande\ credit\ benefits\ upon\ onboarding|allemande\ credit\ benefit\ after\ onboarding|allemande\ credit\ benefits\ after\ onboarding|allemande\ credit\ benefit\ upon\ acceptance|allemande\ credit\ benefits\ upon\ acceptance|allemande\ credit\ benefit\ on\ acceptance|allemande\ credit\ benefits\ on\ acceptance|a\ allemande\ credit\ benefit\ upon\ hire|the\ allemande\ credit\ benefit\ upon\ hire|allemande\-credit\-benefit\ upon\ hire|allemande\-credit\-benefits\ upon\ hire|allemande\ credit\ benefit\ effective\ immediately|allemande\ credit\ benefits\ effective\ immediately|allemande\ credit\ benefit\ effective\ on\ hire|allemande\ credit\ benefits\ effective\ on\ hire|allemande\ credit\ benefit\ effective\ upon\ hire|allemande\ credit\ benefits\ effective\ upon\ hire|allemande\ credit\ benefit\ starting\ immediately|allemande\ credit\ benefits\ starting\ immediately|allemande\ credit\ benefit\ available\ immediately|allemande\ credit\ benefits\ available\ immediately|allemande\ credit\ benefit\ from\ the\ start|allemande\ credit\ benefits\ from\ the\ start|allemande\ credit\ benefit\ right\ away|allemande\ credit\ benefits\ right\ away|allemande\ credit\ benefit\ on\ day\ one|allemande\ credit\ benefits\ on\ day\ one|allemande\ credit\ benefit\ from\ your\ first\ day|allemande\ credit\ benefits\ from\ your\ first\ day|allemande\ credit\ benefit\ on\ your\ first\ day|allemande\ credit\ benefits\ on\ your\ first\ day|allemande\ credit\ benefit\ from\ your\ start\ date|allemande\ credit\ benefits\ from\ your\ start\ date|allemande\ credit\ benefit\ on\ your\ start\ date|allemande\ credit\ benefits\ on\ your\ start\ date|allemande\ credit\ benefit\ upon\ your\ start\ date|allemande\ credit\ benefits\ upon\ your\ start\ date|allemande\ credit\ benefit\ effective\ day\ one|allemande\ credit\ benefits\ effective\ day\ one|allemande\ credit\ benefit\ starting\ day\ 1|allemande\ credit\ benefits\ starting\ day\ 1|allemande\ credit\ benefit\ from\ the\ first\ day|allemande\ credit\ benefits\ from\ the\ first\ day|a\ allemande\ credit\ benefit\ effective\ immediately|the\ allemande\ credit\ benefit\ effective\ immediately|allemande\-credit\-benefit\ effective\ immediately|allemande\-credit\-benefits\ effective\ immediately|allemande\ credit\ benefit\ on\ request|allemande\ credit\ benefits\ on\ request|allemande\ credit\ benefit\ upon\ request|allemande\ credit\ benefits\ upon\ request|allemande\ credit\ benefit\ by\ request|allemande\ credit\ benefits\ by\ request|allemande\ credit\ benefit\ available\ on\ request|allemande\ credit\ benefits\ available\ on\ request|allemande\ credit\ benefit\ available\ upon\ request|allemande\ credit\ benefits\ available\ upon\ request|allemande\ credit\ benefit\ on\ demand|allemande\ credit\ benefits\ on\ demand|allemande\ credit\ benefit\ upon\ demand|allemande\ credit\ benefits\ upon\ demand|allemande\ credit\ benefit\ by\ demand|allemande\ credit\ benefits\ by\ demand|allemande\ credit\ benefit\ available\ on\ demand|allemande\ credit\ benefits\ available\ on\ demand|allemande\ credit\ benefit\ when\ requested|allemande\ credit\ benefits\ when\ requested|allemande\ credit\ benefit\ if\ requested|allemande\ credit\ benefits\ if\ requested|allemande\ credit\ benefit\ as\ requested|allemande\ credit\ benefits\ as\ requested|allemande\ credit\ benefit\ on\ application|allemande\ credit\ benefits\ on\ application|allemande\ credit\ benefit\ upon\ application|allemande\ credit\ benefits\ upon\ application|allemande\ credit\ benefit\ by\ application|allemande\ credit\ benefits\ by\ application|allemande\ credit\ benefit\ when\ you\ apply|allemande\ credit\ benefits\ when\ you\ apply|a\ allemande\ credit\ benefit\ on\ request|the\ allemande\ credit\ benefit\ on\ request|allemande\-credit\-benefit\ on\ request|allemande\-credit\-benefits\ on\ request)[.!)]?$/.test(x));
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
