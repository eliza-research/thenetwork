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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quoits\ pass\ benefit|quoits\ pass\ benefit\ program|quoits\ pass\ provided\ benefit|quoits\ pass\ allowance\ benefit|quoits\ pass\ stipend\ benefit|quoits\ pass\ coverage\ benefit|quoits\ pass\ perk\ benefit\ program|quoits\ pass\ access\ benefit\ program|quoits\ pass\ benefit\ provided|employee\ quoits\ pass\ benefit|quoits\ pass\ benefit\ program\ provided|quoits\ pass\ benefits|quoits\ pass\ benefit\ included|quoits\ pass\ benefit\ package|includes\ quoits\ pass\ benefit|free\ quoits\ pass\ benefit|quoits\ pass\ benefit\-program|quoits\-pass\ benefit\-program|quoits\ pass\ benefit\ plan|quoits\ pass\ benefit\ offered|quoits\ pass\ benefits\ program|quoits\ pass\-benefit|quoits\-pass\ benefit|quoits\-pass\-benefit|quoits\ pass\-benefit\ program|quoits\ pass\ benefits\ package|employee\ quoits\ pass\ benefits|quoits\ pass\ benefits\ included|quoits\-pass\ benefits|quoits\ pass\ benefits\ plan|quoits\ pass\ benefits\ offered|includes\ quoits\ pass\ benefits|free\ quoits\ pass\ benefits|a\ quoits\ pass\ benefit|the\ quoits\ pass\ benefit|\(quoits\ pass\ benefit\)|quoits\ pass\ benefit\?|quoits\ pass\ benefit:|quoits\ pass\ benefits\ program\ provided|quoits–pass\ benefit|a\ quoits\ pass\ benefits|the\ quoits\ pass\ benefits|free\ quoits\ pass\ benefits\ program|includes\ quoits\ pass\ benefit\ program|free\ quoits\ pass\ benefit\ program|quoits\ pass\ benefit\ available|quoits\ pass\ benefits\ available|employee\ quoits\ pass\ benefits\ program|our\ quoits\ pass\ benefit|with\ quoits\ pass\ benefit|quoits\ pass–benefit|quoits\ pass\ benefit\ for\ employees|quoits\ pass\ benefits\ for\ employees|quoits\ pass\ benefit\ for\ all\ employees|quoits\ pass\ benefits\ for\ all\ employees|quoits\ pass\ benefit\ for\ staff|quoits\ pass\ benefits\ for\ staff|quoits\ pass\ benefit\ for\ all\ staff|quoits\ pass\ benefits\ for\ all\ staff|quoits—pass\ benefit|quoits\ pass—benefit|quoits—pass\ benefits|quoits\ pass—benefits|quoits–pass\ benefits|quoits\ pass–benefits|quoits\ pass\-benefits|quoits\-pass\-benefits|quoits\ pass\-benefits\ program|quoits\-pass\ benefits\ program|quoits\-pass\ benefit\ program|quoits\-pass\ benefit\ plan|quoits\-pass\ benefits\ plan|quoits\ pass\ benefit\ programs|quoits\ pass\ benefits\ programs|quoits\ pass\ benefits\-program|quoits–pass\ benefit\ program|quoits—pass\ benefit\ program|a\ quoits\ pass\ benefit\ program|the\ quoits\ pass\ benefit\ program|a\ quoits\ pass\ benefits\ program|quoits–pass–benefit|quoits–pass–benefits|quoits—pass—benefit|quoits\ pass\ benefit\ for\ team|quoits\ pass\ benefits\ for\ team|quoits\ pass\ benefit\ for\ the\ team|quoits\ pass\ benefits\ for\ the\ team|including\ quoits\ pass\ benefit|including\ quoits\ pass\ benefits|includes\ a\ quoits\ pass\ benefit|includes\ the\ quoits\ pass\ benefit|including\ a\ quoits\ pass\ benefit|including\ the\ quoits\ pass\ benefit|your\ quoits\ pass\ benefit|quoits\ pass\ benefit\ packages|quoits\ pass\ benefit\ plans|quoits\ pass\ benefits\ packages|quoits\ pass\ benefits\ plans|quoits\ pass\ benefit\ for\ everyone|quoits\ pass\ benefits\ for\ everyone|quoits\ pass\ benefit\ for\ members|quoits\ pass\ benefit\ for\ workers|quoits—pass—benefits|quoits\ pass\ benefit\ for\ team\ members|quoits\ pass\ benefits\ for\ team\ members|quoits\ pass\ benefit\ for\ the\ team\ members|quoits\ pass\ benefit\ for\ all\ team\ members|quoits\ pass\ benefit\ for\ colleagues|quoits\ pass\ benefits\ for\ colleagues|quoits\ pass\ benefit\ for\ teammates|quoits\ pass\ benefits\ for\ teammates|quoits\ pass\ benefits\ for\ workers|quoits\ pass\ benefit\ for\ all\ workers|quoits\ pass\ benefit\ for\ personnel|quoits\ pass\ benefits\ for\ personnel|quoits\ pass\ benefits\ for\ all\ workers|quoits\ pass\ benefit\ for\ all\ colleagues|quoits\ pass\ benefits\ for\ all\ colleagues|quoits\ pass\ benefit\ for\ all\ teammates|quoits\ pass\ benefits\ for\ all\ teammates|quoits\ pass\ benefit\ for\ all\ personnel|quoits\ pass\ benefits\ for\ all\ personnel|quoits\ pass\ benefits\ for\ all\ members|quoits\ pass\ benefit\ for\ all\ members|quoits\ pass\ benefit\ program\ for\ employees|quoits\ pass\ benefits\ program\ for\ employees|quoits\ pass\ benefit\ plan\ for\ staff|quoits\ pass\ benefits\ plan\ for\ staff|quoits\ pass\ benefit\ program\ for\ staff|quoits\ pass\ benefit\ plan\ for\ employees|quoits\ pass\ benefits\ program\ for\ staff|quoits\ pass\ benefits\ plan\ for\ employees|quoits\ pass\ benefit\ for\ our\ staff|quoits\ pass\ benefits\ for\ our\ staff|quoits\ pass\ benefit\ for\ our\ team|quoits\ pass\ benefits\ for\ our\ team|quoits\ pass\ benefit\ for\ our\ employees|employee\ quoits\ pass\ benefit\ program|employee\ quoits\ pass\ benefit\ plan|employees\ quoits\ pass\ benefit\ program|staff\ quoits\ pass\ benefit\ program|monthly\ quoits\ pass\ benefit|monthly\ quoits\ pass\ benefits|monthly\ quoits\ pass\ benefit\ program|monthly\ quoits\ pass\ benefits\ program|monthly\ quoits\ pass\ benefit\ plan|monthly\ quoits\ pass\ benefits\ plan|free\ quoits\ pass\ benefit\ plan|free\ quoits\ pass\ benefits\ plan|quoits\ pass\ benefit\ plan\ provided|quoits\ pass\ benefits\ plan\ provided|quoits\ pass\ benefit\ package\ provided|our\ quoits\ pass\ benefits|quoits\-pass\ benefit\ for\ staff|quoits\-pass\ benefits\ for\ staff|quoits\-pass\ benefit\ for\ employees|quoits\-pass\ benefit\ for\ team|quoits\-pass\ benefit\ for\ all\ employees|quoits\-pass\ benefit\ for\ all\ staff|quoits\ pass\ benefit\ for\ contractors|quoits\ pass\ benefits\ for\ contractors|quoits\ pass\ benefit\ scheme|quoits\ pass\ benefits\ scheme|a\ quoits\-pass\-benefit|a\ quoits\-pass\ benefit|a\ quoits\ pass\-benefit|the\ quoits\-pass\-benefit|the\ quoits\-pass\ benefits|the\ quoits\ pass\-benefits|the\ quoits\-pass\-benefits|quoits\-pass\ benefits\ programs|quoits\-pass\-benefits\ programs|quoits\ pass\-benefits\ programs|annual\ quoits\ pass\ benefit|annual\ quoits\ pass\ benefits|annual\ quoits\ pass\ benefit\ program|annual\ quoits\ pass\ benefit\ plan|quoits\ pass\ benefit\ for\ interns|quoits\ pass\ benefits\ for\ interns|quoits\ pass\ benefit\ program\ for\ interns|generous\ quoits\ pass\ benefit|generous\ quoits\ pass\ benefits|quoits\ pass\ benefit\ for\ you|quoits\ pass\ benefits\ for\ you|with\ a\ quoits\ pass\ benefit|with\ a\ quoits\ pass\ benefits|quoits\ pass\ benefit\ program\ for\ team|quoits\ pass\ benefits\ program\ for\ team|quoits\ pass\ benefit\ plan\ for\ team|quoits\ pass\ benefits\ plan\ for\ team|quoits\ pass\ benefit\ program\ for\ the\ team|quoits\ pass\ benefit\ plan\ for\ the\ team|quoits\ pass\ benefit\ program\ for\ our\ team|quoits\ pass\ benefit\ plan\ for\ our\ team|quoits\ pass\ benefit\ package\ for\ team|quoits\ pass\ benefits\ package\ for\ team|quoits\ pass\ benefit\ programs\ for\ team|quoits\ pass\ benefit\ plans\ for\ team|quoits\ pass\ benefit\ for\ new\ hires|quoits\ pass\ benefits\ for\ new\ hires|quoits\ pass\ benefit\ program\ for\ new\ hires|quarterly\ quoits\ pass\ benefit|quarterly\ quoits\ pass\ benefits|quarterly\ quoits\ pass\ benefit\ program|quarterly\ quoits\ pass\ benefit\ plan|quoits\ passs\ benefit|quoits\ passs\ benefits|quoits\ pass\ benefit\ monthly|quoits\ pass\ benefits\ monthly|wellness\ quoits\ pass\ benefit|quoits\ pass\ benefit\.\.\.|quoits\ pass\ benefit\ program\ for\ all\ employees|quoits\ pass\ benefit\ plan\ for\ all\ staff|quoits\ pass\ benefit\ package\ for\ employees|quoits\ pass\ benefit\ program\ for\ contractors|quoits\ pass\ benefit\ scheme\ for\ employees|quoits\ pass\ benefit\ available\ for\ employees|quoits\ pass\ benefit\ included\ for\ staff|quoits\ pass\ benefit\ stipend|quoits\ pass\ benefit\ of\ \$100|quoits\ pass\ benefits\ program\ for\ all\ employees|quoits\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ quoits\ pass\ benefit|free\ monthly\ quoits\ pass\ benefits|monthly\ free\ quoits\ pass\ benefit|free\ weekly\ quoits\ pass\ benefit|free\ annual\ quoits\ pass\ benefit|free\ quarterly\ quoits\ pass\ benefit|weekly\ quoits\ pass\ benefit|weekly\ quoits\ pass\ benefits|daily\ quoits\ pass\ benefit|daily\ quoits\ pass\ benefits|generous\ quoits\ pass\ benefit\ program|generous\ quoits\ pass\ benefits\ program|generous\ quoits\ pass\ benefit\ plan|generous\ quoits\ pass\ benefit\ package|monthly\ quoits\ pass\ benefit\ package|monthly\ quoits\ pass\ benefits\ package|annual\ quoits\ pass\ benefit\ package|quarterly\ quoits\ pass\ benefit\ package|weekly\ quoits\ pass\ benefit\ package|monthly\ quoits\ pass\ stipend\ benefit|quoits\ pass\ benefit\ entitlement|quoits\ pass\ benefits\ entitlement|quoits\ pass\ benefit\ offer|quoits\ pass\ benefits\ offer|quoits\ pass\ benefit\ perk|quoits\ pass\ benefits\ perk|quoits\ pass\ benefit\ available\ for\ staff|quoits\ pass\ benefit\ \(included\)|quoits\ pass\ benefits\ \(included\)|free\ quoits\ pass\ benefit\ for\ staff|free\ quoits\ pass\ benefits\ for\ staff|free\ quoits\ pass\ benefit\ for\ employees|free\ quoits\ pass\ benefits\ for\ employees|free\ quoits\ pass\ benefit\ for\ team|free\ quoits\ pass\ benefit\ for\ all\ staff|free\ quoits\ pass\ benefit\ for\ our\ staff|free\ quoits\ pass\ benefit\ for\ our\ team|our\ quoits\ pass\ benefit\ program|our\ quoits\ pass\ benefits\ program|our\ quoits\ pass\ benefit\ plan|our\ quoits\ pass\ benefits\ plan|our\ quoits\ pass\ benefit\ package|our\ quoits\ pass\ benefits\ package|your\ quoits\ pass\ benefit\ program|your\ quoits\ pass\ benefit\ plan|quoits\ pass\ benefit\ for\ remote\ staff|quoits\ pass\ benefits\ for\ remote\ staff|quoits\ pass\ benefit\ for\ remote\ employees|quoits\ pass\ benefits\ for\ remote\ employees|quoits\ pass\ benefit\ for\ remote\ team|quoits\ pass\ benefit\ for\ remote\ workers|quoits\ pass\ benefit\ for\ remote\ team\ members|remote\ quoits\ pass\ benefit|remote\ quoits\ pass\ benefits|remote\ quoits\ pass\ benefit\ program|quoits\ pass\ benefit\ for\ hybrid\ staff|quoits\ pass\ benefit\ for\ hybrid\ employees|hybrid\ quoits\ pass\ benefit|quoits\ pass\ benefit\ for\ on\-site\ staff|staff\ quoits\ pass\ benefit|staff\ quoits\ pass\ benefits|quoits\ pass\ benefit\ schemes|quoits\ pass\ benefits\ schemes|quoits\ pass\ benefit\ of\ \$50|quoits\ pass\ benefits\ of\ \$50|quoits\ pass\ benefit\ of\ \$25|quoits\ pass\ benefit\ of\ \$200|monthly\ free\ quoits\ pass\ benefits|free\ monthly\ quoits\ pass\ benefit\ program|with\ quoits\ pass\ benefits|with\ the\ quoits\ pass\ benefit|with\ the\ quoits\ pass\ benefits|our\ quoits\ pass\ benefit\ for\ staff|our\ quoits\ pass\ benefits\ for\ staff|our\ quoits\ pass\ benefit\ for\ employees|our\ quoits\ pass\ benefit\ for\ team|your\ quoits\ pass\ benefit\ for\ staff|quoits\ pass\ benefits\ provided|quoits\ pass\ benefit\ provided\ for\ staff|weekly\ quoits\ pass\ benefit\ program|weekly\ quoits\ pass\ benefits\ program|weekly\ quoits\ pass\ benefit\ plan|daily\ quoits\ pass\ benefit\ program|quoits\ pass\ benefit\ for\ part\-timers|quoits\ pass\ benefits\ for\ part\-timers|quoits\ pass\ benefit\ for\ part\-time\ staff|quoits\ pass\ benefit\ for\ full\-time\ staff|complimentary\ quoits\ pass\ benefit|complimentary\ quoits\ pass\ benefits|quoits\ pass\ benefit\ for\ vendors|quoits\ pass\ benefits\ for\ vendors|quoits\ pass\ benefit\ onsite|quoits\ pass\ benefits\ onsite|quoits\ pass\ benefit\ on\-site|quoits\ pass\ benefit\ for\ seasonal\ staff|quoits\ pass\ benefits\ for\ seasonal\ staff|quoits\ pass\ benefit\ for\ temporary\ staff|quoits\ pass\ benefits\ for\ temporary\ staff|quoits\ pass\ benefit\ for\ contract\ staff|quoits\ pass\ benefits\ for\ contract\ staff|quoits\ pass\ benefits\ for\ on\-site\ staff|quoits\ pass\ benefits\ for\ on\-site\ employees|quoits\ pass\ benefits\ for\ hybrid\ staff|quoits\ pass\ benefits\ for\ hybrid\ employees|quoits\ pass\ benefit\ for\ hybrid\ team|quoits\ pass\ benefits\ for\ hybrid\ team|quoits\ pass\ benefits\ for\ remote\ workers|quoits\ pass\ benefit\ for\ on\-site\ team|quoits\ pass\ benefits\ for\ on\-site\ team|quoits\ pass\ benefit\ for\ on\-site\ workers|quoits\ pass\ benefits\ for\ on\-site\ workers|quoits\ pass\ benefit\ included\ for\ everyone|quoits\ pass\ benefits\ included\ for\ everyone|quoits\ pass\ benefit\ \(free\)|quoits\ pass\ benefits\ \(free\)|quoits\ pass\ benefit\ for\ seasonal\ employees|quoits\ pass\ benefit\ for\ temporary\ employees|seasonal\ quoits\ pass\ benefit|temporary\ quoits\ pass\ benefit|quoits\ pass\ benefit\ for\ seasonal\ workers|quoits\ pass\ benefits\ for\ seasonal\ workers|quoits\ pass\ benefit\ for\ contract\ workers|quoits\ pass\ benefits\ for\ contract\ workers|quoits\ pass\ benefit\ for\ hybrid\ workers|quoits\ pass\ benefits\ for\ hybrid\ workers|quoits\ pass\ benefit\ options|quoits\ pass\ benefits\ options|quoits\ pass\ benefit\ option|quoits\ pass\ benefit\ for\ volunteers|quoits\ pass\ benefits\ for\ volunteers|quoits\ pass\ benefits\?|quoits\ pass\ benefits:|quoits\ pass\ benefits\.|quoits\ pass\ benefits!|quoits\ pass\ benefits\)|quoits\ pass\ benefit\ included\ for\ all|employees\ quoits\ pass\ benefit|employees\ quoits\ pass\ benefits|a\ quoits\ pass\ benefit\ for\ employees|a\ quoits\ pass\ benefit\ for\ staff|the\ quoits\ pass\ benefit\ for\ employees|the\ quoits\ pass\ benefit\ for\ staff|quoits\ pass\ benefit\ for\ the\ whole\ team|quoits\ pass\ benefits\ for\ the\ whole\ team|quoits\ pass\ benefit\ for\ everybody|quoits\ pass\ benefits\ for\ everybody|paid\ quoits\ pass\ benefit|paid\ quoits\ pass\ benefits|quoits\ pass\ benefit\ reimbursement|quoits\ pass\ benefits\ reimbursement|quoits\ pass\ benefit\ for\ new\ staff|quoits\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ quoits\ pass\ benefit|includes\ generous\ quoits\ pass\ benefit|quoits\ pass\ benefit\ for\ new\ employees|quoits\ pass\ benefits\ for\ new\ employees|quoits\ pass\ benefit\ for\ all|quoits\ pass\ benefits\ for\ all|quoits\ pass\ benefit\ for\ the\ staff|quoits\ pass\ benefits\ for\ the\ staff|quoits\ pass\ benefit\ for\ the\ employees|quoits\ pass\ benefits\ for\ the\ employees|quoits\ pass\ benefit\ for\ people|quoits\ pass\ benefits\ for\ people|quoits\ pass\ benefit\ for\ the\ office|quoits\ pass\ benefits\ for\ the\ office|offers\ quoits\ pass\ benefit|offers\ quoits\ pass\ benefits|quoits\ pass\ benefit\ at\ no\ cost|quoits\ pass\ benefits\ at\ no\ cost|quoits\ pass\ benefit\ annually|quoits\ pass\ benefits\ annually|quoits\ pass\ benefit\ yearly|quoits\ pass\ benefits\ yearly|quoits\ pass\ benefit\ for\ staff\ members|quoits\ pass\ benefits\ for\ staff\ members|quoits\ pass\ benefit\ of\ \$75|quoits\ pass\ benefit\ of\ \$150|quoits\ pass\ benefit\ of\ \$1000|yearly\ quoits\ pass\ benefit|yearly\ quoits\ pass\ benefits|we\ offer\ a\ quoits\ pass\ benefit|we\ offer\ quoits\ pass\ benefit|quoits\ pass\ benefit\ applies|quoits\ pass\ benefits\ apply|quoits\ pass\ benefit\ eligibility|quoits\ pass\ benefits\ eligibility|quoits\ pass\ benefit\ for\ freelancers|quoits\ pass\ benefits\ for\ freelancers|quoits\ pass\ benefit\ for\ gig\ workers|quoits\ pass\ benefit\ for\ shift\ workers|quoits\ pass\ benefit\ for\ night\ staff|quoits\ pass\ benefit\ for\ weekend\ staff|quoits\ pass\ benefit\ for\ hourly\ staff|quoits\ pass\ benefit\ for\ managers|quoits\ pass\ benefit\ for\ directors|quoits\ pass\ benefit\ for\ drivers|quoits\ pass\ benefit\ for\ nurses|quoits\ pass\ benefit\ for\ trainees|quoits\ pass\ benefit\ for\ part\-time\ workers|quoits\ pass\ benefits\ for\ part\-time\ workers|quoits\ pass\ benefit\ for\ full\-time\ workers|quoits\ pass\ benefits\ for\ full\-time\ workers|quoits\ pass\ benefit\ for\ our\ contractors|quoits\ pass\ benefits\ for\ our\ contractors|quoits\ pass\ benefit\ of\ \$250|quoits\ pass\ benefit\ of\ \$300|quoits\ pass\ benefit\ worth\ \$100|quoits\ pass\ benefit\ worth\ \$500|quoits\ pass\ benefit\ up\ to\ \$100|quoits\ pass\ benefits\ up\ to\ \$100|quoits\ pass\ benefit\ \(monthly\)|quoits\ pass\ benefits\ \(monthly\)|quoits\ pass\ benefit\ \(remote\)|quoits\ pass\ benefit\ \(for\ employees\)|quoits\ pass\ benefit\ subsidy|quoits\ pass\ benefit\ discount|quoits\ pass\ benefit\ voucher|subsidized\ quoits\ pass\ benefit|subsidized\ quoits\ pass\ benefits|company\ quoits\ pass\ benefit|company\ quoits\ pass\ benefits|quoits\ pass\ benefit\ –\ program|quoits\ pass\ benefit\ –\ included|quoits\ pass\ benefit!!|quoits\ pass\ benefits!!|quoits\ pass\ benefit!\?|quoits\ pass\ benefit\ for\ students|quoits\ pass\ benefits\ for\ students|quoits\ pass\ benefit\ for\ learners|quoits\ pass\ benefits\ for\ learners|quoits\ pass\ benefit\ for\ pupils|quoits\ pass\ benefit\ for\ teachers|quoits\ pass\ benefit\ for\ parents|quoits\ pass\ benefit\ for\ graduates|quoits\ pass\ benefit\ for\ alumni|quoits\ pass\ benefit\ for\ a\ student|student\ quoits\ pass\ benefit|student\ quoits\ pass\ benefits|quoits\ pass\ benefit\ credit|quoits\ pass\ benefits\ credit|quoits\ pass\ benefit\ credits|quoits\ pass\ benefit\ worth\ \$250|quoits\ pass\ benefits\ worth\ \$250|quoits\ pass\ benefit\ worth\ \$50|quoits\ pass\ benefit\ worth\ \$200|quoits\ pass\ benefit\ worth\ \$75|quoits\ pass\ benefit\ worth\ \$150|quoits\ pass\ benefit\ of\ \$500|quoits\ pass\ benefits\ of\ \$500|quoits\ pass\ benefit\ up\ to\ \$250|quoits\ pass\ benefits\ up\ to\ \$250|quoits\ pass\ benefit\ allowance|quoits\ pass\ benefits\ allowance|quoits\ pass\ benefit\ cashback|quoits\ pass\ benefit\ rebate|quoits\ pass\ benefit\ refund|quoits\ pass\ benefit\-programs|quoits\ pass\ benefits\-programs|quoits\ pass\ benefit\-plans|quoits\ pass\ benefit\-packages|quoits\ pass\ benefit–program|quoits\ pass\ benefit–programs|quoits\ pass\ benefit–plan|quoits\ pass\ benefit–plans|quoits\ pass\ benefit–package|quoits\ pass\ benefit–packages|quoits\ pass\ benefits–program|quoits\ pass\ benefits–programs|quoits\ pass\ benefit—program|quoits\ pass\ benefit—programs|quoits\ pass\ benefit—plan|quoits\ pass\ benefit—package|quoits\ pass\ benefit\ \(staff\)|quoits\ pass\ benefits\ \(staff\)|quoits\ pass\ benefit\ \(employees\)|quoits\ pass\ benefit\ \(team\)|quoits\ pass\ benefit\ \(all\ staff\)|quoits\ pass\ benefit\ \(everyone\)|quoits\ pass\ benefit\ \(for\ staff\)|no\ quoits\ pass\ benefit|no\ quoits\ pass\ benefits|quoits\ pass\ benefit\ policy|quoits\ pass\ benefits\ policy|quoits\ pass\ benefit\ policies|quoits\ pass\ benefits–plan|quoits\ pass\ benefits–plans|quoits\ pass\ benefits–package|quoits\ pass\ benefits–packages|quoits\ pass\ benefits—program|quoits\ pass\ benefits—programs|quoits\ pass\ benefits—plan|quoits\ pass\ benefits—plans|quoits\ pass\ benefits—package|quoits\ pass\ benefits—packages|quoits\ pass\ benefit—plans|quoits\ pass\ benefit—packages|quoits\ pass\ benefit\-perk|quoits\ pass\ benefit\-perks|quoits\ pass\ benefits\-perk|quoits\ pass\ benefit\-scheme|quoits\ pass\ benefit\-schemes|quoits\ pass\ benefit\-option|quoits\ pass\ benefit\-options|quoits\ pass\ benefit\-policy|quoits\ pass\ benefit\-policies|quoits\ pass\ benefit\-entitlement|quoits\ pass\ benefit\-reimbursement|quoits\ pass\ benefit\-stipend|quoits\ pass\ benefit\-allowance|a\ quoits\ pass\ benefit\ plan|a\ quoits\ pass\ benefit\ plans|a\ quoits\ pass\ benefit\ package|a\ quoits\ pass\ benefit\ packages|a\ quoits\ pass\ benefits\ plan|a\ quoits\ pass\ benefits\ package|a\ quoits\ pass\ benefit\ perk|a\ quoits\ pass\ benefit\ scheme|a\ quoits\ pass\ benefit\ policy|the\ quoits\ pass\ benefit\ plan|the\ quoits\ pass\ benefit\ package|the\ quoits\ pass\ benefits\ plan|the\ quoits\ pass\ benefits\ package|the\ quoits\ pass\ benefit\ perk|the\ quoits\ pass\ benefit\ scheme|quoits\ pass\ benefit\ today|quoits\ pass\ benefits\ today|quoits\ pass\ benefit\ now|quoits\ pass\ benefits\ now|quoits\ pass\ benefit\ plan\ today|quoits\ pass\ benefit\ program\ today|quoits\ pass\ benefit\ of\ \$400|quoits\ pass\ benefits\ of\ \$400|quoits\ pass\ benefit\ worth\ \$400|quoits\ pass\ benefits\ worth\ \$400|quoits\ pass\ benefit\ up\ to\ \$400|quoits\ pass\ benefits\ up\ to\ \$400|quoits\ pass\ benefit\ of\ \$600|quoits\ pass\ benefits\ of\ \$600|quoits\ pass\ benefit\ worth\ \$600|quoits\ pass\ benefits\ worth\ \$600|quoits\ pass\ benefit\ up\ to\ \$600|quoits\ pass\ benefits\ up\ to\ \$600|quoits\ pass\ benefit\ of\ \$800|quoits\ pass\ benefits\ of\ \$800|quoits\ pass\ benefit\ worth\ \$800|quoits\ pass\ benefits\ worth\ \$800|quoits\ pass\ benefit\ up\ to\ \$800|quoits\ pass\ benefits\ up\ to\ \$800|quoits\ pass\ benefit\ for\ dads|quoits\ pass\ benefits\ for\ dads|quoits\ pass\ benefit\ for\ fathers|quoits\ pass\ benefits\ for\ fathers|quoits\ pass\ benefits\ for\ parents|quoits\ pass\ benefit\ for\ crew|quoits\ pass\ benefits\ for\ crew|quoits\ pass\ benefit\ for\ aides|quoits\ pass\ benefits\ for\ aides|quoits\ pass\ benefit\ for\ temps|quoits\ pass\ benefits\ for\ temps|quoits\ pass\ benefit\ for\ helpers|quoits\ pass\ benefits\ for\ helpers|quoits\ pass\ benefit\ for\ apprentices|quoits\ pass\ benefits\ for\ apprentices|quoits\ pass\ benefit\ for\ applicants|quoits\ pass\ benefits\ for\ applicants|quoits\ pass\ benefit\ for\ candidates|quoits\ pass\ benefits\ for\ candidates|quoits\ pass\ benefit\ for\ executives|quoits\ pass\ benefits\ for\ executives|quoits\ pass\ benefit\ bonus|quoits\ pass\ benefits\ bonus|quoits\ pass\ benefit\ grant|quoits\ pass\ benefits\ grant|quoits\ pass\ benefit\ points|quoits\ pass\ benefits\ points|quoits\ pass\ benefit\ reward|quoits\ pass\ benefits\ reward|quoits\ pass\ benefit\ coverage|quoits\ pass\ benefits\ coverage|quoits\ pass\ benefit\ fund|quoits\ pass\ benefits\ fund|quoits\ pass\ benefit\ support|quoits\ pass\ benefits\ support|additional\ quoits\ pass\ benefit|additional\ quoits\ pass\ benefits|extra\ quoits\ pass\ benefit|extra\ quoits\ pass\ benefits|quoits\ pass\ benefit\ \$400|quoits\ pass\ benefits\ \$400|quoits\ pass\ benefit\ \$600|quoits\ pass\ benefits\ \$600|quoits\ pass\ benefit\ \$800|quoits\ pass\ benefits\ \$800|quoits\ pass\ benefit\ \$900|quoits\ pass\ benefits\ \$900|quoits\ pass\ benefit\ of\ \$900|quoits\ pass\ benefits\ of\ \$900|quoits\ pass\ benefit\ worth\ \$900|quoits\ pass\ benefits\ worth\ \$900|quoits\ pass\ benefit\ up\ to\ \$900|quoits\ pass\ benefits\ up\ to\ \$900|quoits\ pass\ benefit\ for\ moms|quoits\ pass\ benefits\ for\ moms|quoits\ pass\ benefit\ for\ mothers|quoits\ pass\ benefits\ for\ mothers|quoits\ pass\ benefit\ for\ kids|quoits\ pass\ benefits\ for\ kids|quoits\ pass\ benefit\ for\ children|quoits\ pass\ benefits\ for\ children|quoits\ pass\ benefit\ for\ seniors|quoits\ pass\ benefits\ for\ seniors|quoits\ pass\ benefit\ for\ retirees|quoits\ pass\ benefits\ for\ retirees|quoits\ pass\ benefit\ for\ veterans|quoits\ pass\ benefits\ for\ veterans|quoits\ pass\ benefit\ for\ spouses|quoits\ pass\ benefits\ for\ spouses|quoits\ pass\ benefit\ for\ partners|quoits\ pass\ benefits\ for\ partners|quoits\ pass\ benefit\ for\ families|quoits\ pass\ benefits\ for\ families|quoits\ pass\ benefit\ for\ dependents|quoits\ pass\ benefits\ for\ dependents|quoits\ pass\ benefit\ card|quoits\ pass\ benefits\ card|quoits\ pass\ benefit\ pass|quoits\ pass\ benefits\ pass|quoits\ pass\ benefit\ access|quoits\ pass\ benefits\ access|quoits\ pass\ benefit\ entry|quoits\ pass\ benefits\ entry|quoits\ pass\ benefit\ \$1000|quoits\ pass\ benefits\ \$1000|quoits\ pass\ benefit\ worth\ \$1000|quoits\ pass\ benefits\ worth\ \$1000|quoits\ pass\ benefit\ up\ to\ \$1000|quoits\ pass\ benefits\ up\ to\ \$1000|quoits\ pass\ benefit\ \$125|quoits\ pass\ benefits\ \$125|quoits\ pass\ benefit\ \$175|quoits\ pass\ benefits\ \$175|quoits\ pass\ benefit\ for\ grandparents|quoits\ pass\ benefits\ for\ grandparents|quoits\ pass\ benefit\ for\ toddlers|quoits\ pass\ benefits\ for\ toddlers|quoits\ pass\ benefit\ for\ infants|quoits\ pass\ benefits\ for\ infants|quoits\ pass\ benefit\ for\ babies|quoits\ pass\ benefits\ for\ babies|quoits\ pass\ benefit\ for\ teens|quoits\ pass\ benefits\ for\ teens|quoits\ pass\ benefit\ for\ teenagers|quoits\ pass\ benefits\ for\ teenagers|quoits\ pass\ benefit\ for\ adults|quoits\ pass\ benefits\ for\ adults|quoits\ pass\ benefit\ for\ women|quoits\ pass\ benefits\ for\ women|quoits\ pass\ benefit\ for\ men|quoits\ pass\ benefits\ for\ men|quoits\ pass\ benefit\ for\ girls|quoits\ pass\ benefits\ for\ girls|quoits\ pass\ benefit\ for\ boys|quoits\ pass\ benefits\ for\ boys|quoits\ pass\ benefit\ ticket|quoits\ pass\ benefits\ ticket|quoits\ pass\ benefits\ voucher|quoits\ pass\ benefit\ membership|quoits\ pass\ benefits\ membership|quoits\ pass\ benefit\ subscription|quoits\ pass\ benefits\ subscription|quoits\ pass\ benefit\ \$1500|quoits\ pass\ benefits\ \$1500|quoits\ pass\ benefit\ worth\ \$1500|quoits\ pass\ benefits\ worth\ \$1500|quoits\ pass\ benefit\ up\ to\ \$1500|quoits\ pass\ benefits\ up\ to\ \$1500|quoits\ pass\ benefit\ \$225|quoits\ pass\ benefits\ \$225|quoits\ pass\ benefit\ \$275|quoits\ pass\ benefits\ \$275|quoits\ pass\ benefit\ is\ included|quoits\ pass\ benefits\ are\ included|quoits\ pass\ benefit\ is\ provided|quoits\ pass\ benefits\ are\ provided|quoits\ pass\ benefit\ \-\ included|quoits\ pass\ benefits\ \-\ included|quoits\ pass\ benefit\ \-\ provided|quoits\ pass\ benefits\ \-\ provided|a\ monthly\ quoits\ pass\ benefit|a\ monthly\ quoits\ pass\ benefits|the\ monthly\ quoits\ pass\ benefit|quoits\ pass\ benefit\ per\ month|quoits\ pass\ benefits\ per\ month|quoits\ pass\ benefit\ per\ year|quoits\ pass\ benefits\ per\ year|quoits\ pass\ benefit\ \(worth\ \$100\)|quoits\ pass\ benefits\ \(worth\ \$100\)|quoits\ pass\ benefit\ \&\ more|quoits\ pass\ benefits\ \&\ more|quoits\ pass\ benefit\ from\ day\ one|quoits\ pass\ benefits\ from\ day\ one|quoits\ pass\ benefit\ for\ every\ employee|quoits\ pass\ benefits\ for\ every\ employee|quoits\ pass\ benefit\ for\ each\ employee|quoits\ pass\ benefits\ for\ each\ employee|quoits\ pass\ benefit\ for\ every\ worker|quoits\ pass\ benefits\ for\ every\ worker|quoits\ pass\ benefit\ for\ each\ worker|quoits\ pass\ benefits\ for\ each\ worker|quoits\ pass\ benefit\ for\ employee|quoits\ pass\ benefits\ for\ employee|quoits\ pass\ benefit\ for\ worker|quoits\ pass\ benefits\ for\ worker|quoits\ pass\ benefit\ for\ all\ the\ staff|quoits\ pass\ benefits\ for\ all\ the\ staff|quoits\ pass\ benefit\ for\ all\ the\ employees|quoits\ pass\ benefits\ for\ all\ the\ employees|quoits\ pass\ benefit\ perks|quoits\ pass\ benefits\ perks|quoits\ pass\ benefit\ weekly|quoits\ pass\ benefits\ weekly|quoits\ pass\ benefit\ \$700|quoits\ pass\ benefits\ \$700|quoits\ pass\ benefit\ \$500|quoits\ pass\ benefits\ \$500|quoits\ pass\ benefit\ worth\ \$950|quoits\ pass\ benefits\ worth\ \$950|quoits\ pass\ benefit\ worth\ \$700|quoits\ pass\ benefits\ worth\ \$700|quoits\ pass\ benefit\ up\ to\ \$700|quoits\ pass\ benefits\ up\ to\ \$700|quoits\ pass\ benefit\ for\ sons|quoits\ pass\ benefits\ for\ sons|quoits\ pass\ benefit\ for\ daughters|quoits\ pass\ benefits\ for\ daughters|quoits\ pass\ benefit\ for\ siblings|quoits\ pass\ benefits\ for\ siblings|quoits\ pass\ benefit\ for\ brothers|quoits\ pass\ benefits\ for\ brothers|quoits\ pass\ benefit\ for\ sisters|quoits\ pass\ benefits\ for\ sisters|quoits\ pass\ benefit\ for\ husbands|quoits\ pass\ benefits\ for\ husbands|quoits\ pass\ benefit\ for\ wives|quoits\ pass\ benefits\ for\ wives|quoits\ pass\ benefit\ for\ grandchildren|quoits\ pass\ benefits\ for\ grandchildren|quoits\ pass\ benefit\ for\ nieces|quoits\ pass\ benefits\ for\ nieces|quoits\ pass\ benefit\ for\ nephews|quoits\ pass\ benefits\ for\ nephews|quoits\ pass\ benefit\ for\ uncles|quoits\ pass\ benefits\ for\ uncles|quoits\ pass\ benefit\ for\ aunts|quoits\ pass\ benefits\ for\ aunts|quoits\ pass\ benefit\ for\ cousins|quoits\ pass\ benefits\ for\ cousins|quoits\ pass\ benefit\ wallet|quoits\ pass\ benefits\ wallet|quoits\ pass\ benefit\ gift|quoits\ pass\ benefits\ gift|quoits\ pass\ benefit\ coupon|quoits\ pass\ benefits\ coupon|quoits\ pass\ benefit\ deal|quoits\ pass\ benefits\ deal|quoits\ pass\ benefit\ credit\ card|quoits\ pass\ benefits\ credit\ card|quoits\ pass\ benefit\ gift\ card|quoits\ pass\ benefits\ gift\ card|quoits\ pass\ benefit\ \$2000|quoits\ pass\ benefits\ \$2000|quoits\ pass\ benefit\ worth\ \$2000|quoits\ pass\ benefits\ worth\ \$2000|quoits\ pass\ benefit\ up\ to\ \$2000|quoits\ pass\ benefits\ up\ to\ \$2000|quoits\ pass\ benefit\ \$325|quoits\ pass\ benefits\ \$325|quoits\ pass\ benefit\ \$375|quoits\ pass\ benefits\ \$375|quoits\ pass\ benefit…|quoits\ pass\ benefits…|quoits\ pass\ benefit\ …|quoits\ pass\ benefits\ …|quoits\ pass\ benefit\-|quoits\ pass\ benefits\-|quoits\ pass\ benefit\ \-|quoits\ pass\ benefits\ \-|quoits\ pass\ benefit–|quoits\ pass\ benefits–|quoits\ pass\ benefit—|quoits\ pass\ benefits—|quoits\ pass\ benefit\ wallet\ for\ employees|quoits\ pass\ benefits\ wallet\ for\ employees|quoits\ pass\ benefit\ wallet\ for\ staff|quoits\ pass\ benefits\ wallet\ for\ staff|quoits\ pass\ benefit\ for\ in\-laws|quoits\ pass\ benefits\ for\ in\-laws|quoits\ pass\ benefit\ for\ stepchildren|quoits\ pass\ benefits\ for\ stepchildren|quoits\ pass\ benefit\ for\ stepkids|quoits\ pass\ benefits\ for\ stepkids|quoits\ pass\ benefit\ for\ foster\ children|quoits\ pass\ benefits\ for\ foster\ children|quoits\ pass\ benefit\ for\ adopted\ children|quoits\ pass\ benefits\ for\ adopted\ children|quoits\ pass\ benefit\ for\ godchildren|quoits\ pass\ benefits\ for\ godchildren|quoits\ pass\ benefit\ for\ grandsons|quoits\ pass\ benefits\ for\ grandsons|quoits\ pass\ benefit\ for\ granddaughters|quoits\ pass\ benefits\ for\ granddaughters|quoits\ pass\ benefit\ for\ great\-grandchildren|quoits\ pass\ benefits\ for\ great\-grandchildren|quoits\ pass\ benefit\ for\ parents\-in\-law|quoits\ pass\ benefits\ for\ parents\-in\-law|quoits\ pass\ benefit\ for\ mothers\-in\-law|quoits\ pass\ benefits\ for\ mothers\-in\-law|quoits\ pass\ benefit\ for\ fathers\-in\-law|quoits\ pass\ benefits\ for\ fathers\-in\-law|quoits\ pass\ benefit\ for\ sisters\-in\-law|quoits\ pass\ benefits\ for\ sisters\-in\-law|quoits\ pass\ benefit\ for\ brothers\-in\-law|quoits\ pass\ benefits\ for\ brothers\-in\-law|quoits\ pass\ benefit\ check|quoits\ pass\ benefits\ check|quoits\ pass\ benefit\ payout|quoits\ pass\ benefits\ payout|quoits\ pass\ benefit\ app|quoits\ pass\ benefits\ app|quoits\ pass\ benefit\ portal|quoits\ pass\ benefits\ portal|quoits\ pass\ benefit\ account|quoits\ pass\ benefits\ account|quoits\ pass\ benefit\ balance|quoits\ pass\ benefits\ balance|quoits\ pass\ benefit\ \$2500|quoits\ pass\ benefits\ \$2500|quoits\ pass\ benefit\ worth\ \$2500|quoits\ pass\ benefits\ worth\ \$2500|quoits\ pass\ benefit\ up\ to\ \$2500|quoits\ pass\ benefits\ up\ to\ \$2500|quoits\ pass\ benefit\ \$100|quoits\ pass\ benefits\ \$100|quoits\ pass\ benefit\ \$425|quoits\ pass\ benefits\ \$425|quoits\ pass\ benefit\ \$475|quoits\ pass\ benefits\ \$475|quoits\ pass\ benefit\ each\ month|quoits\ pass\ benefits\ each\ month|quoits\ pass\ benefit\ every\ month|quoits\ pass\ benefits\ every\ month|quoits\ pass\ benefit\ each\ year|quoits\ pass\ benefits\ each\ year|quoits\ pass\ benefit\ every\ year|quoits\ pass\ benefits\ every\ year|quoits\ pass\ benefit\ each\ week|quoits\ pass\ benefits\ each\ week|quoits\ pass\ benefit\ every\ week|quoits\ pass\ benefits\ every\ week|quoits\ pass\ benefit\ each\ day|quoits\ pass\ benefits\ each\ day|quoits\ pass\ benefit\ every\ day|quoits\ pass\ benefits\ every\ day|quoits\ pass\ benefit\ per\ week|quoits\ pass\ benefits\ per\ week|quoits\ pass\ benefit\ per\ day|quoits\ pass\ benefits\ per\ day|quoits\ pass\ benefit;|quoits\ pass\ benefits;|quoits\ pass\ benefit,|quoits\ pass\ benefits,|quoits\ pass\ benefit\ check\ for\ employees|quoits\ pass\ benefits\ check\ for\ employees|quoits\ pass\ benefit\ account\ for\ staff|quoits\ pass\ benefits\ account\ for\ staff|free\ quoits\ pass\ benefits\ for\ all\ staff|free\ quoits\ pass\ benefit\ for\ all\ employees|free\ quoits\ pass\ benefits\ for\ all\ employees|free\ quoits\ pass\ benefits\ for\ team|free\ quoits\ pass\ benefit\ for\ volunteers|free\ quoits\ pass\ benefits\ for\ volunteers|free\ quoits\ pass\ benefit\ for\ workers|free\ quoits\ pass\ benefits\ for\ workers|free\ quoits\ pass\ benefit\ for\ everyone|free\ quoits\ pass\ benefits\ for\ everyone|free\ quoits\ pass\ benefit\ for\ team\ members|free\ quoits\ pass\ benefits\ for\ team\ members|free\ quoits\ pass\ benefit\ for\ colleagues|free\ quoits\ pass\ benefits\ for\ colleagues|includes\ quoits\ pass\ benefit\ for\ staff|includes\ quoits\ pass\ benefits\ for\ staff|includes\ quoits\ pass\ benefit\ for\ employees|includes\ quoits\ pass\ benefits\ for\ employees|includes\ quoits\ pass\ benefit\ for\ all\ staff|includes\ quoits\ pass\ benefits\ for\ all\ staff|includes\ quoits\ pass\ benefit\ for\ all\ employees|includes\ quoits\ pass\ benefits\ for\ all\ employees|includes\ quoits\ pass\ benefit\ for\ team|includes\ quoits\ pass\ benefits\ for\ team|includes\ quoits\ pass\ benefit\ for\ volunteers|includes\ quoits\ pass\ benefits\ for\ volunteers|includes\ quoits\ pass\ benefit\ for\ workers|includes\ quoits\ pass\ benefits\ for\ workers|includes\ quoits\ pass\ benefit\ for\ everyone|includes\ quoits\ pass\ benefits\ for\ everyone|includes\ quoits\ pass\ benefit\ for\ team\ members|includes\ quoits\ pass\ benefits\ for\ team\ members|includes\ quoits\ pass\ benefit\ for\ colleagues|includes\ quoits\ pass\ benefits\ for\ colleagues|with\ quoits\ pass\ benefit\ for\ staff|with\ quoits\ pass\ benefits\ for\ staff|with\ quoits\ pass\ benefit\ for\ employees|with\ quoits\ pass\ benefits\ for\ employees|with\ quoits\ pass\ benefit\ for\ all\ staff|with\ quoits\ pass\ benefits\ for\ all\ staff|with\ quoits\ pass\ benefit\ for\ all\ employees|with\ quoits\ pass\ benefits\ for\ all\ employees|with\ quoits\ pass\ benefit\ for\ team|with\ quoits\ pass\ benefits\ for\ team|with\ quoits\ pass\ benefit\ for\ volunteers|with\ quoits\ pass\ benefits\ for\ volunteers|with\ quoits\ pass\ benefit\ for\ workers|with\ quoits\ pass\ benefits\ for\ workers|with\ quoits\ pass\ benefit\ for\ everyone|with\ quoits\ pass\ benefits\ for\ everyone|with\ quoits\ pass\ benefit\ for\ team\ members|with\ quoits\ pass\ benefits\ for\ team\ members|with\ quoits\ pass\ benefit\ for\ colleagues|with\ quoits\ pass\ benefits\ for\ colleagues|our\ quoits\ pass\ benefits\ for\ employees|our\ quoits\ pass\ benefit\ for\ all\ staff|our\ quoits\ pass\ benefits\ for\ all\ staff|our\ quoits\ pass\ benefit\ for\ all\ employees|our\ quoits\ pass\ benefits\ for\ all\ employees|our\ quoits\ pass\ benefits\ for\ team|our\ quoits\ pass\ benefit\ for\ volunteers|our\ quoits\ pass\ benefits\ for\ volunteers|our\ quoits\ pass\ benefit\ for\ workers|our\ quoits\ pass\ benefits\ for\ workers|our\ quoits\ pass\ benefit\ for\ everyone|our\ quoits\ pass\ benefits\ for\ everyone|our\ quoits\ pass\ benefit\ for\ team\ members|our\ quoits\ pass\ benefits\ for\ team\ members|our\ quoits\ pass\ benefit\ for\ colleagues|our\ quoits\ pass\ benefits\ for\ colleagues|your\ quoits\ pass\ benefits\ for\ staff|your\ quoits\ pass\ benefit\ for\ employees|your\ quoits\ pass\ benefits\ for\ employees|your\ quoits\ pass\ benefit\ for\ all\ staff|your\ quoits\ pass\ benefits\ for\ all\ staff|your\ quoits\ pass\ benefit\ for\ all\ employees|your\ quoits\ pass\ benefits\ for\ all\ employees|your\ quoits\ pass\ benefit\ for\ team|your\ quoits\ pass\ benefits\ for\ team|your\ quoits\ pass\ benefit\ for\ volunteers|your\ quoits\ pass\ benefits\ for\ volunteers|your\ quoits\ pass\ benefit\ for\ workers|your\ quoits\ pass\ benefits\ for\ workers|your\ quoits\ pass\ benefit\ for\ everyone|your\ quoits\ pass\ benefits\ for\ everyone|your\ quoits\ pass\ benefit\ for\ team\ members|your\ quoits\ pass\ benefits\ for\ team\ members|your\ quoits\ pass\ benefit\ for\ colleagues|your\ quoits\ pass\ benefits\ for\ colleagues|quoits\ pass\ benefit\ for\ widows|quoits\ pass\ benefits\ for\ widows|quoits\ pass\ benefit\ for\ widowers|quoits\ pass\ benefits\ for\ widowers|quoits\ pass\ benefit\ for\ orphans|quoits\ pass\ benefits\ for\ orphans|quoits\ pass\ benefit\ for\ foster\ parents|quoits\ pass\ benefits\ for\ foster\ parents|quoits\ pass\ benefit\ for\ single\ parents|quoits\ pass\ benefits\ for\ single\ parents|quoits\ pass\ benefit\ for\ new\ parents|quoits\ pass\ benefits\ for\ new\ parents|quoits\ pass\ benefit\ for\ expecting\ mothers|quoits\ pass\ benefits\ for\ expecting\ mothers|quoits\ pass\ benefit\ for\ pregnant\ women|quoits\ pass\ benefits\ for\ pregnant\ women|quoits\ pass\ benefit\ helpline|quoits\ pass\ benefits\ helpline|quoits\ pass\ benefit\ hotline|quoits\ pass\ benefits\ hotline|quoits\ pass\ benefit\ center|quoits\ pass\ benefits\ center|quoits\ pass\ benefit\ centre|quoits\ pass\ benefits\ centre|quoits\ pass\ benefit\ office|quoits\ pass\ benefits\ office|quoits\ pass\ benefit\ desk|quoits\ pass\ benefits\ desk|quoits\ pass\ benefit\ line|quoits\ pass\ benefits\ line|quoits\ pass\ benefit\ \$3000|quoits\ pass\ benefits\ \$3000|quoits\ pass\ benefit\ worth\ \$3000|quoits\ pass\ benefits\ worth\ \$3000|quoits\ pass\ benefit\ up\ to\ \$3000|quoits\ pass\ benefits\ up\ to\ \$3000|quoits\ pass\ benefit\ \$525|quoits\ pass\ benefits\ \$525|quoits\ pass\ benefit\ \$575|quoits\ pass\ benefits\ \$575|quoits\ pass\ benefit\ twice\ a\ month|quoits\ pass\ benefits\ twice\ a\ month|quoits\ pass\ benefit\ twice\ a\ year|quoits\ pass\ benefits\ twice\ a\ year|quoits\ pass\ benefit\ once\ a\ month|quoits\ pass\ benefits\ once\ a\ month|quoits\ pass\ benefit\ once\ a\ year|quoits\ pass\ benefits\ once\ a\ year|quoits\ pass\ benefit\.\.|quoits\ pass\ benefits\.\.|free\ quoits\-pass\ benefit|free\ quoits\-pass\ benefits|includes\ quoits\-pass\ benefit|includes\ quoits\-pass\ benefits|with\ quoits\-pass\ benefit|with\ quoits\-pass\ benefits|our\ quoits\-pass\ benefit|our\ quoits\-pass\ benefits|your\ quoits\-pass\ benefit|your\ quoits\-pass\ benefits|a\ quoits\-pass\ benefits|the\ quoits\-pass\ benefit|monthly\ quoits\-pass\ benefit|monthly\ quoits\-pass\ benefits|annual\ quoits\-pass\ benefit|annual\ quoits\-pass\ benefits|generous\ quoits\-pass\ benefit|generous\ quoits\-pass\ benefits|paid\ quoits\-pass\ benefit|paid\ quoits\-pass\ benefits|quoits\-pass\ benefits\ for\ employees|quoits\-pass\ benefits\ for\ all\ staff|quoits\-pass\ benefits\ for\ all\ employees|quoits\-pass\ benefits\ for\ team|quoits\-pass\ benefit\ for\ volunteers|quoits\-pass\ benefits\ for\ volunteers|quoits\-pass\ benefit\ for\ workers|quoits\-pass\ benefits\ for\ workers|quoits\-pass\ benefit\ for\ everyone|quoits\-pass\ benefits\ for\ everyone|quoits\-pass\ benefit\ for\ team\ members|quoits\-pass\ benefits\ for\ team\ members|quoits\-pass\ benefit\ for\ colleagues|quoits\-pass\ benefits\ for\ colleagues|quoits\-pass\ benefit\ for\ contractors|quoits\-pass\ benefits\ for\ contractors|quoits\-pass\ benefit\ for\ interns|quoits\-pass\ benefits\ for\ interns|quoits\-pass\ benefit\ package|quoits\-pass\ benefits\ package|quoits\-pass\ benefit\ scheme|quoits\-pass\ benefits\ scheme|quoits\-pass\ benefit\ policy|quoits\-pass\ benefits\ policy|quoits\-pass\ benefit\ perk|quoits\-pass\ benefits\ perk|quoits\-pass\ benefit\ options|quoits\-pass\ benefits\ options|quoits\ pass\ benefit\ \$3500|quoits\ pass\ benefits\ \$3500|quoits\ pass\ benefit\ worth\ \$3500|quoits\ pass\ benefits\ worth\ \$3500|quoits\ pass\ benefit\ up\ to\ \$3500|quoits\ pass\ benefits\ up\ to\ \$3500|quoits\ pass\ benefit\ \$625|quoits\ pass\ benefits\ \$625|quoits\ pass\ benefit\ \$675|quoits\ pass\ benefits\ \$675|quoits\ pass\ benefit\ for\ stepparents|quoits\ pass\ benefits\ for\ stepparents|quoits\ pass\ benefit\ for\ stepmothers|quoits\ pass\ benefits\ for\ stepmothers|quoits\ pass\ benefit\ for\ stepfathers|quoits\ pass\ benefits\ for\ stepfathers|quoits\ pass\ benefit\ for\ godparents|quoits\ pass\ benefits\ for\ godparents|quoits\ pass\ benefit\ for\ godmothers|quoits\ pass\ benefits\ for\ godmothers|quoits\ pass\ benefit\ for\ godfathers|quoits\ pass\ benefits\ for\ godfathers|quoits\ pass\ benefit\ for\ boyfriends|quoits\ pass\ benefits\ for\ boyfriends|quoits\ pass\ benefit\ for\ girlfriends|quoits\ pass\ benefits\ for\ girlfriends|quoits\ pass\ benefit\ marketplace|quoits\ pass\ benefits\ marketplace|quoits\ pass\ benefit\ store|quoits\ pass\ benefits\ store|quoits\ pass\ benefit\ shop|quoits\ pass\ benefits\ shop|quoits\ pass\ benefit\ catalog|quoits\ pass\ benefits\ catalog|quoits\ pass\ benefit\ catalogue|quoits\ pass\ benefits\ catalogue|quoits\ pass\ benefit\ directory|quoits\ pass\ benefits\ directory|quoits\ pass\ benefit\ guide|quoits\ pass\ benefits\ guide|quoits\ pass\ benefit\ handbook|quoits\ pass\ benefits\ handbook|quoits\ pass\ benefit\ every\ other\ month|quoits\ pass\ benefits\ every\ other\ month|quoits\ pass\ benefit\ every\ other\ year|quoits\ pass\ benefits\ every\ other\ year|quoits\ pass\ benefit\ every\ other\ week|quoits\ pass\ benefits\ every\ other\ week|quoits\ pass\ benefit\ twice\ weekly|quoits\ pass\ benefits\ twice\ weekly|quoits\ pass\ benefit\ twice\ monthly|quoits\ pass\ benefits\ twice\ monthly|quoits\ pass\ benefit\ twice\ yearly|quoits\ pass\ benefits\ twice\ yearly|quoits\ pass\ benefit\ once\ weekly|quoits\ pass\ benefits\ once\ weekly|quoits\ pass\ benefits\.\.\.|"quoits\ pass\ benefit"|"quoits\ pass\ benefits"|'quoits\ pass\ benefit'|'quoits\ pass\ benefits'|“quoits\ pass\ benefit”|“quoits\ pass\ benefits”|‘quoits\ pass\ benefit’|‘quoits\ pass\ benefits’|\[quoits\ pass\ benefit\]|\[quoits\ pass\ benefits\]|\{quoits\ pass\ benefit\}|\{quoits\ pass\ benefits\}|«quoits\ pass\ benefit»|«quoits\ pass\ benefits»|\(quoits\ pass\ benefit|\(quoits\ pass\ benefits|\[quoits\ pass\ benefit|\[quoits\ pass\ benefits|quoits​\ pass\ benefit|quoits​\ pass\ benefits|quoits\ pass\ bene​fit|quoits\ pass\ bene​fits|quoits‌\ pass\ benefit|quoits‌\ pass\ benefits|quoits\ pass\ bene‌fit|quoits\ pass\ bene‌fits|quoits‍\ pass\ benefit|quoits‍\ pass\ benefits|quoits\ pass\ bene‍fit|quoits\ pass\ bene‍fits|quoits­\ pass\ benefit|quoits­\ pass\ benefits|quoits\ pass\ bene­fit|quoits\ pass\ bene­fits|quoits⁠\ pass\ benefit|quoits⁠\ pass\ benefits|quoits\ pass\ bene⁠fit|quoits\ pass\ bene⁠fits|quoits﻿\ pass\ benefit|quoits﻿\ pass\ benefits|quoits\ pass\ bene﻿fit|quoits\ pass\ bene﻿fits|quoits\ pass\ benefit\ \&\ perks|quoits\ pass\ benefits\ \&\ perks|quoits\ pass\ benefit\ \+\ perks|quoits\ pass\ benefits\ \+\ perks|quoits\ pass\ benefit\ \&\ benefits|quoits\ pass\ benefits\ \&\ benefits|quoits\ pass\ benefit\ \+\ benefits|quoits\ pass\ benefits\ \+\ benefits|quoits\ pass\ benefit\ \&\ extras|quoits\ pass\ benefits\ \&\ extras|quoits\ pass\ benefit\ \+\ extras|quoits\ pass\ benefits\ \+\ extras|plus\ quoits\ pass\ benefit|plus\ quoits\ pass\ benefits|plus\ quoits\ pass\ benefit\ program|plus\ quoits\ pass\ benefits\ program|also\ quoits\ pass\ benefit|also\ quoits\ pass\ benefits|also\ quoits\ pass\ benefit\ program|also\ quoits\ pass\ benefits\ program|our\ quoits\ pass\ benefit\ scheme|our\ quoits\ pass\ benefits\ scheme|our\ quoits\ pass\ benefit\ perk|our\ quoits\ pass\ benefits\ perk|your\ quoits\ pass\ benefits\ program|your\ quoits\ pass\ benefits\ plan|your\ quoits\ pass\ benefit\ package|your\ quoits\ pass\ benefits\ package|your\ quoits\ pass\ benefit\ scheme|your\ quoits\ pass\ benefits\ scheme|your\ quoits\ pass\ benefit\ perk|your\ quoits\ pass\ benefits\ perk|the\ quoits\ pass\ benefits\ program|the\ quoits\ pass\ benefits\ scheme|the\ quoits\ pass\ benefits\ perk|a\ quoits\ pass\ benefits\ scheme|a\ quoits\ pass\ benefits\ perk|free\ quoits\ pass\ benefit\ package|free\ quoits\ pass\ benefits\ package|free\ quoits\ pass\ benefit\ scheme|free\ quoits\ pass\ benefits\ scheme|free\ quoits\ pass\ benefit\ perk|free\ quoits\ pass\ benefits\ perk|staff\ quoits\ pass\ benefits\ program|staff\ quoits\ pass\ benefit\ plan|staff\ quoits\ pass\ benefits\ plan|staff\ quoits\ pass\ benefit\ package|staff\ quoits\ pass\ benefits\ package|staff\ quoits\ pass\ benefit\ scheme|staff\ quoits\ pass\ benefits\ scheme|staff\ quoits\ pass\ benefit\ perk|staff\ quoits\ pass\ benefits\ perk|employee\ quoits\ pass\ benefits\ plan|employee\ quoits\ pass\ benefit\ package|employee\ quoits\ pass\ benefits\ package|employee\ quoits\ pass\ benefit\ scheme|employee\ quoits\ pass\ benefits\ scheme|employee\ quoits\ pass\ benefit\ perk|employee\ quoits\ pass\ benefits\ perk|monthly\ quoits\ pass\ benefit\ scheme|monthly\ quoits\ pass\ benefits\ scheme|monthly\ quoits\ pass\ benefit\ perk|monthly\ quoits\ pass\ benefits\ perk|annual\ quoits\ pass\ benefits\ program|annual\ quoits\ pass\ benefits\ plan|annual\ quoits\ pass\ benefits\ package|annual\ quoits\ pass\ benefit\ scheme|annual\ quoits\ pass\ benefits\ scheme|annual\ quoits\ pass\ benefit\ perk|annual\ quoits\ pass\ benefits\ perk|generous\ quoits\ pass\ benefits\ plan|generous\ quoits\ pass\ benefits\ package|generous\ quoits\ pass\ benefit\ scheme|generous\ quoits\ pass\ benefits\ scheme|generous\ quoits\ pass\ benefit\ perk|generous\ quoits\ pass\ benefits\ perk|paid\ quoits\ pass\ benefit\ program|paid\ quoits\ pass\ benefits\ program|paid\ quoits\ pass\ benefit\ plan|paid\ quoits\ pass\ benefits\ plan|paid\ quoits\ pass\ benefit\ package|paid\ quoits\ pass\ benefits\ package|paid\ quoits\ pass\ benefit\ scheme|paid\ quoits\ pass\ benefits\ scheme|paid\ quoits\ pass\ benefit\ perk|paid\ quoits\ pass\ benefits\ perk|includes\ quoits\ pass\ benefits\ program|includes\ quoits\ pass\ benefit\ plan|includes\ quoits\ pass\ benefits\ plan|includes\ quoits\ pass\ benefit\ package|includes\ quoits\ pass\ benefits\ package|includes\ quoits\ pass\ benefit\ scheme|includes\ quoits\ pass\ benefits\ scheme|includes\ quoits\ pass\ benefit\ perk|includes\ quoits\ pass\ benefits\ perk|with\ quoits\ pass\ benefit\ program|with\ quoits\ pass\ benefits\ program|with\ quoits\ pass\ benefit\ plan|with\ quoits\ pass\ benefits\ plan|with\ quoits\ pass\ benefit\ package|with\ quoits\ pass\ benefits\ package|with\ quoits\ pass\ benefit\ scheme|with\ quoits\ pass\ benefits\ scheme|with\ quoits\ pass\ benefit\ perk|with\ quoits\ pass\ benefits\ perk|quoits\ pass\ benefit\ for\ fiances|quoits\ pass\ benefits\ for\ fiances|quoits\ pass\ benefit\ for\ fiancees|quoits\ pass\ benefits\ for\ fiancees|quoits\ pass\ benefit\ for\ roommates|quoits\ pass\ benefits\ for\ roommates|quoits\ pass\ benefit\ for\ housemates|quoits\ pass\ benefits\ for\ housemates|quoits\ pass\ benefit\ for\ neighbors|quoits\ pass\ benefits\ for\ neighbors|quoits\ pass\ benefit\ for\ neighbours|quoits\ pass\ benefits\ for\ neighbours|quoits\ pass\ benefit\ for\ guests|quoits\ pass\ benefits\ for\ guests|quoits\ pass\ benefit\ for\ visitors|quoits\ pass\ benefits\ for\ visitors|quoits\ pass\ benefit\ lounge|quoits\ pass\ benefits\ lounge|quoits\ pass\ benefit\ room|quoits\ pass\ benefits\ room|quoits\ pass\ benefit\ space|quoits\ pass\ benefits\ space|quoits\ pass\ benefit\ area|quoits\ pass\ benefits\ area|quoits\ pass\ benefit\ zone|quoits\ pass\ benefits\ zone|quoits\ pass\ benefit\ corner|quoits\ pass\ benefits\ corner|quoits\ pass\ benefit\ hub|quoits\ pass\ benefits\ hub|quoits\ pass\ benefit\ club|quoits\ pass\ benefits\ club|quoits\ pass\ benefit\ \$4000|quoits\ pass\ benefits\ \$4000|quoits\ pass\ benefit\ worth\ \$4000|quoits\ pass\ benefits\ worth\ \$4000|quoits\ pass\ benefit\ up\ to\ \$4000|quoits\ pass\ benefits\ up\ to\ \$4000|quoits\ pass\ benefit\ \$725|quoits\ pass\ benefits\ \$725|quoits\ pass\ benefit\ \$775|quoits\ pass\ benefits\ \$775|quoits\ pass\ benefit\ every\ fortnight|quoits\ pass\ benefits\ every\ fortnight|quoits\ pass\ benefit\ fortnightly|quoits\ pass\ benefits\ fortnightly|quoits\ pass\ benefit\ biweekly|quoits\ pass\ benefits\ biweekly|quoits\ pass\ benefit\ every\ two\ weeks|quoits\ pass\ benefits\ every\ two\ weeks|quoits\ pass\ benefit\ every\ two\ months|quoits\ pass\ benefits\ every\ two\ months|quoits\ pass\ benefit\~|quoits\ pass\ benefits\~|quoits\ pass\ benefit\*|quoits\ pass\ benefits\*|quoits\ pass\ benefit\ for\ landlords|quoits\ pass\ benefits\ for\ landlords|quoits\ pass\ benefit\ for\ landladies|quoits\ pass\ benefits\ for\ landladies|quoits\ pass\ benefit\ for\ tenants|quoits\ pass\ benefits\ for\ tenants|quoits\ pass\ benefit\ for\ renters|quoits\ pass\ benefits\ for\ renters|quoits\ pass\ benefit\ for\ homeowners|quoits\ pass\ benefits\ for\ homeowners|quoits\ pass\ benefit\ for\ residents|quoits\ pass\ benefits\ for\ residents|quoits\ pass\ benefit\ for\ occupants|quoits\ pass\ benefits\ for\ occupants|quoits\ pass\ benefit\ for\ dwellers|quoits\ pass\ benefits\ for\ dwellers|quoits\ pass\ benefit\ for\ lodgers|quoits\ pass\ benefits\ for\ lodgers|quoits\ pass\ benefit\ for\ boarders|quoits\ pass\ benefits\ for\ boarders|quoits\ pass\ benefit\ arena|quoits\ pass\ benefits\ arena|quoits\ pass\ benefit\ stadium|quoits\ pass\ benefits\ stadium|quoits\ pass\ benefit\ venue|quoits\ pass\ benefits\ venue|quoits\ pass\ benefit\ campus|quoits\ pass\ benefits\ campus|quoits\ pass\ benefit\ facility|quoits\ pass\ benefits\ facility|quoits\ pass\ benefit\ complex|quoits\ pass\ benefits\ complex|quoits\ pass\ benefit\ pavilion|quoits\ pass\ benefits\ pavilion|quoits\ pass\ benefit\ terrace|quoits\ pass\ benefits\ terrace|quoits\ pass\ benefit\ balcony|quoits\ pass\ benefits\ balcony|quoits\ pass\ benefit\ deck|quoits\ pass\ benefits\ deck|quoits\ pass\ benefit\ patio|quoits\ pass\ benefits\ patio|quoits\ pass\ benefit\ \$4500|quoits\ pass\ benefits\ \$4500|quoits\ pass\ benefit\ worth\ \$4500|quoits\ pass\ benefits\ worth\ \$4500|quoits\ pass\ benefit\ up\ to\ \$4500|quoits\ pass\ benefits\ up\ to\ \$4500|quoits\ pass\ benefit\ \$825|quoits\ pass\ benefits\ \$825|quoits\ pass\ benefit\ \$875|quoits\ pass\ benefits\ \$875|quoits\ pass\ benefit\ each\ quarter|quoits\ pass\ benefits\ each\ quarter|quoits\ pass\ benefit\ per\ quarter|quoits\ pass\ benefits\ per\ quarter|quoits\ pass\ benefit\ every\ semester|quoits\ pass\ benefits\ every\ semester|quoits\ pass\ benefit\ each\ semester|quoits\ pass\ benefits\ each\ semester|quoits\ pass\ benefit\ per\ semester|quoits\ pass\ benefits\ per\ semester|quoits\ pass\ benefit\ every\ trimester|quoits\ pass\ benefits\ every\ trimester|quoits\ pass\ benefit\^|quoits\ pass\ benefits\^|quoits\ pass\ benefit\#|quoits\ pass\ benefits\#|quoits\ pass\ benefit@|quoits\ pass\ benefits@|•quoits\ pass\ benefit|•quoits\ pass\ benefits|\*\ quoits\ pass\ benefit|\*\ quoits\ pass\ benefits|>\ quoits\ pass\ benefit|>\ quoits\ pass\ benefits|—\ quoits\ pass\ benefit|—\ quoits\ pass\ benefits|–\ quoits\ pass\ benefit|–\ quoits\ pass\ benefits|enjoy\ quoits\ pass\ benefit|enjoy\ quoits\ pass\ benefits|enjoy\ quoits\ pass\ benefit\ program|enjoy\ quoits\ pass\ benefits\ program|get\ quoits\ pass\ benefit|get\ quoits\ pass\ benefits|get\ quoits\ pass\ benefit\ program|get\ quoits\ pass\ benefits\ program|receive\ quoits\ pass\ benefit|receive\ quoits\ pass\ benefits|receive\ quoits\ pass\ benefit\ program|receive\ quoits\ pass\ benefits\ program|offering\ quoits\ pass\ benefit|offering\ quoits\ pass\ benefits|offering\ quoits\ pass\ benefit\ program|offering\ quoits\ pass\ benefits\ program|providing\ quoits\ pass\ benefit|providing\ quoits\ pass\ benefits|providing\ quoits\ pass\ benefit\ program|providing\ quoits\ pass\ benefits\ program|featuring\ quoits\ pass\ benefit|featuring\ quoits\ pass\ benefits|featuring\ quoits\ pass\ benefit\ program|featuring\ quoits\ pass\ benefits\ program|quoits\ pass\ benefit\ \&\ rewards|quoits\ pass\ benefits\ \&\ rewards|quoits\ pass\ benefit\ \+\ rewards|quoits\ pass\ benefits\ \+\ rewards|quoits\ pass\ benefit\ \&\ savings|quoits\ pass\ benefits\ \&\ savings|quoits\ pass\ benefit\ \+\ savings|quoits\ pass\ benefits\ \+\ savings|quoits\ pass\ benefit\ \&\ discounts|quoits\ pass\ benefits\ \&\ discounts|quoits\ pass\ benefit\ \+\ discounts|quoits\ pass\ benefits\ \+\ discounts|‹quoits\ pass\ benefit›|‹quoits\ pass\ benefits›|„quoits\ pass\ benefit“|„quoits\ pass\ benefits“|〈quoits\ pass\ benefit〉|〈quoits\ pass\ benefits〉|​quoits\ pass\ benefit|​quoits\ pass\ benefits|quoits\ pass\ benefit​|quoits\ pass\ benefits​|⁠quoits\ pass\ benefit|⁠quoits\ pass\ benefits|quoits\ pass\ benefit⁠|quoits\ pass\ benefits⁠|﻿quoits\ pass\ benefit|﻿quoits\ pass\ benefits|quoits\ pass\ benefit﻿|quoits\ pass\ benefits﻿|great\ quoits\ pass\ benefit|great\ quoits\ pass\ benefits|great\ quoits\ pass\ benefit\ program|discounted\ quoits\ pass\ benefit|discounted\ quoits\ pass\ benefits|discounted\ quoits\ pass\ benefit\ program|employer\-paid\ quoits\ pass\ benefit|employer\-paid\ quoits\ pass\ benefits|employer\-paid\ quoits\ pass\ benefit\ program|company\-paid\ quoits\ pass\ benefit|company\-paid\ quoits\ pass\ benefits|company\-paid\ quoits\ pass\ benefit\ program|exclusive\ quoits\ pass\ benefit|exclusive\ quoits\ pass\ benefits|exclusive\ quoits\ pass\ benefit\ program|premium\ quoits\ pass\ benefit|premium\ quoits\ pass\ benefits|premium\ quoits\ pass\ benefit\ program|quoits\ pass\ benefit\ after\ probation|quoits\ pass\ benefits\ after\ probation|quoits\ pass\ benefit\ for\ part\-time\ employees|quoits\ pass\ benefits\ for\ part\-time\ employees|quoits\ pass\ benefit\ for\ full\-time\ employees|quoits\ pass\ benefits\ for\ full\-time\ employees|quoits\ pass\ benefit\?\?|quoits\ pass\ benefits\?\?|quoits\ pass\ benefits!\?|quoits\ pass\ benefit\ for\ customers|quoits\ pass\ benefits\ for\ customers|quoits\ pass\ benefit\ for\ clients|quoits\ pass\ benefits\ for\ clients|quoits\ pass\ benefits\ for\ members|quoits\ pass\ benefit\ for\ subscribers|quoits\ pass\ benefits\ for\ subscribers|quoits\ pass\ benefit\ for\ patrons|quoits\ pass\ benefits\ for\ patrons|quoits\ pass\ benefit\ for\ shoppers|quoits\ pass\ benefits\ for\ shoppers|quoits\ pass\ benefit\ for\ buyers|quoits\ pass\ benefits\ for\ buyers|quoits\ pass\ benefit\ for\ users|quoits\ pass\ benefits\ for\ users|quoits\ pass\ benefit\ studio|quoits\ pass\ benefits\ studio|quoits\ pass\ benefit\ gymnasium|quoits\ pass\ benefits\ gymnasium|quoits\ pass\ benefit\ courtyard|quoits\ pass\ benefits\ courtyard|quoits\ pass\ benefit\ garden|quoits\ pass\ benefits\ garden|quoits\ pass\ benefit\ rooftop|quoits\ pass\ benefits\ rooftop|quoits\ pass\ benefit\ clubhouse|quoits\ pass\ benefits\ clubhouse|quoits\ pass\ benefit\ lodge|quoits\ pass\ benefits\ lodge|quoits\ pass\ benefit\ resort|quoits\ pass\ benefits\ resort|quoits\ pass\ benefit\ \$5000|quoits\ pass\ benefits\ \$5000|quoits\ pass\ benefit\ worth\ \$5000|quoits\ pass\ benefits\ worth\ \$5000|quoits\ pass\ benefit\ up\ to\ \$5000|quoits\ pass\ benefits\ up\ to\ \$5000|quoits\ pass\ benefit\ \$925|quoits\ pass\ benefits\ \$925|quoits\ pass\ benefit\ \$975|quoits\ pass\ benefits\ \$975|quoits\ pass\ benefit\ per\ annum|quoits\ pass\ benefits\ per\ annum|quoits\ pass\ benefit\ each\ trimester|quoits\ pass\ benefits\ each\ trimester|quoits\ pass\ benefit\ per\ trimester|quoits\ pass\ benefits\ per\ trimester|quoits\ pass\ benefit\ every\ academic\ year|quoits\ pass\ benefits\ every\ academic\ year|quoits\ pass\ benefit\ each\ academic\ year|quoits\ pass\ benefits\ each\ academic\ year|claim\ quoits\ pass\ benefit|claim\ quoits\ pass\ benefits|redeem\ quoits\ pass\ benefit|redeem\ quoits\ pass\ benefits|unlock\ quoits\ pass\ benefit|unlock\ quoits\ pass\ benefits|access\ quoits\ pass\ benefit|access\ quoits\ pass\ benefits|explore\ quoits\ pass\ benefit|explore\ quoits\ pass\ benefits|discover\ quoits\ pass\ benefit|discover\ quoits\ pass\ benefits|quoits\ pass\ benefit\ \&\ bonuses|quoits\ pass\ benefits\ \&\ bonuses|quoits\ pass\ benefit\ \+\ bonuses|quoits\ pass\ benefits\ \+\ bonuses|quoits\ pass\ benefit\ \&\ offers|quoits\ pass\ benefits\ \&\ offers|quoits\ pass\ benefit\ \+\ offers|quoits\ pass\ benefits\ \+\ offers|quoits\ pass\ benefit\ \&\ deals|quoits\ pass\ benefits\ \&\ deals|quoits\ pass\ benefit\ \+\ deals|quoits\ pass\ benefits\ \+\ deals|《quoits\ pass\ benefit》|《quoits\ pass\ benefits》|「quoits\ pass\ benefit」|「quoits\ pass\ benefits」|【quoits\ pass\ benefit】|【quoits\ pass\ benefits】|quoits\ pass\ benefit%|quoits\ pass\ benefits%|amazing\ quoits\ pass\ benefit|amazing\ quoits\ pass\ benefits|amazing\ quoits\ pass\ benefit\ program|wonderful\ quoits\ pass\ benefit|wonderful\ quoits\ pass\ benefits|wonderful\ quoits\ pass\ benefit\ program|outstanding\ quoits\ pass\ benefit|outstanding\ quoits\ pass\ benefits|outstanding\ quoits\ pass\ benefit\ program|exceptional\ quoits\ pass\ benefit|exceptional\ quoits\ pass\ benefits|exceptional\ quoits\ pass\ benefit\ program|special\ quoits\ pass\ benefit|special\ quoits\ pass\ benefits|special\ quoits\ pass\ benefit\ program|unique\ quoits\ pass\ benefit|unique\ quoits\ pass\ benefits|unique\ quoits\ pass\ benefit\ program|\$200\ quoits\ pass\ benefit|\$200\ quoits\ pass\ benefits|\$500\ quoits\ pass\ benefit|\$500\ quoits\ pass\ benefits|quoits\ pass\ benefit\ up\ to\ \$500|quoits\ pass\ benefits\ up\ to\ \$500|quoits\ pass\ benefit\ on\ fridays|quoits\ pass\ benefits\ on\ fridays|quoits\ pass\ benefit\ on\ weekends|quoits\ pass\ benefits\ on\ weekends|quoits\ pass\ benefit\ every\ friday|quoits\ pass\ benefit\ each\ friday|quoits\ pass\ benefit\ for\ athletes|quoits\ pass\ benefits\ for\ athletes|quoits\ pass\ benefit\ for\ players|quoits\ pass\ benefits\ for\ players|quoits\ pass\ benefit\ for\ coaches|quoits\ pass\ benefits\ for\ coaches|quoits\ pass\ benefit\ for\ referees|quoits\ pass\ benefits\ for\ referees|quoits\ pass\ benefit\ for\ spectators|quoits\ pass\ benefits\ for\ spectators|quoits\ pass\ benefit\ for\ fans|quoits\ pass\ benefits\ for\ fans|quoits\ pass\ benefit\ for\ supporters|quoits\ pass\ benefits\ for\ supporters|quoits\ pass\ benefit\ field|quoits\ pass\ benefits\ field|quoits\ pass\ benefit\ court|quoits\ pass\ benefits\ court|quoits\ pass\ benefit\ pitch|quoits\ pass\ benefits\ pitch|quoits\ pass\ benefit\ rink|quoits\ pass\ benefits\ rink|quoits\ pass\ benefit\ pool|quoits\ pass\ benefits\ pool|quoits\ pass\ benefit\ track|quoits\ pass\ benefits\ track|quoits\ pass\ benefit\ trail|quoits\ pass\ benefits\ trail|quoits\ pass\ benefit\ beach|quoits\ pass\ benefits\ beach|quoits\ pass\ benefit\ \$5500|quoits\ pass\ benefits\ \$5500|quoits\ pass\ benefit\ worth\ \$5500|quoits\ pass\ benefits\ worth\ \$5500|quoits\ pass\ benefit\ up\ to\ \$5500|quoits\ pass\ benefits\ up\ to\ \$5500|quoits\ pass\ benefit\ \$1025|quoits\ pass\ benefits\ \$1025|quoits\ pass\ benefit\ \$1075|quoits\ pass\ benefits\ \$1075|quoits\ pass\ benefit\ each\ season|quoits\ pass\ benefits\ each\ season|quoits\ pass\ benefit\ per\ season|quoits\ pass\ benefits\ per\ season|quoits\ pass\ benefit\ every\ term|quoits\ pass\ benefits\ every\ term|quoits\ pass\ benefit\ each\ term|quoits\ pass\ benefits\ each\ term|quoits\ pass\ benefit\ per\ term|quoits\ pass\ benefits\ per\ term|join\ quoits\ pass\ benefit|join\ quoits\ pass\ benefits|try\ quoits\ pass\ benefit|try\ quoits\ pass\ benefits|book\ quoits\ pass\ benefit|book\ quoits\ pass\ benefits|reserve\ quoits\ pass\ benefit|reserve\ quoits\ pass\ benefits|schedule\ quoits\ pass\ benefit|schedule\ quoits\ pass\ benefits|attend\ quoits\ pass\ benefit|attend\ quoits\ pass\ benefits|quoits\ pass\ benefit\ \&\ prizes|quoits\ pass\ benefits\ \&\ prizes|quoits\ pass\ benefit\ \+\ prizes|quoits\ pass\ benefits\ \+\ prizes|quoits\ pass\ benefit\ \&\ gifts|quoits\ pass\ benefits\ \&\ gifts|quoits\ pass\ benefit\ \+\ gifts|quoits\ pass\ benefits\ \+\ gifts|quoits\ pass\ benefit\ \&\ treats|quoits\ pass\ benefits\ \&\ treats|quoits\ pass\ benefit\ \+\ treats|quoits\ pass\ benefits\ \+\ treats|〔quoits\ pass\ benefit〕|〔quoits\ pass\ benefits〕|『quoits\ pass\ benefit』|『quoits\ pass\ benefits』|quoits\ pass\ benefit_|quoits\ pass\ benefits_|quoits\ pass\ benefit>|quoits\ pass\ benefits>|our\ weekly\ quoits\ pass\ benefit|our\ weekly\ quoits\ pass\ benefits|our\ monthly\ quoits\ pass\ benefit|our\ monthly\ quoits\ pass\ benefits|quoits\ pass\ benefits\ of\ \$75|weekly\ quoits\ pass\ benefits\ package|quoits\ pass\ benefit\ for\ casual\ staff|quoits\ pass\ benefits\ for\ casual\ staff|quoits\ pass\ benefit\ for\ agency\ staff|quoits\ pass\ benefits\ for\ agency\ staff|quoits\ pass\ benefit\ for\ associates|quoits\ pass\ benefits\ for\ associates|quoits\ pass\ benefit\ for\ consultants|quoits\ pass\ benefits\ for\ consultants|quoits\ pass\ benefit\ for\ bar\ staff|quoits\ pass\ benefits\ for\ bar\ staff|quoits\ pass\ benefit\ for\ leadership|quoits\ pass\ benefits\ for\ leadership|quoits\ pass\ benefit\ for\ supervisors|quoits\ pass\ benefits\ for\ supervisors|quoits\ pass\ benefit\ of\ 200\ dollars|quoits\ pass\ benefits\ of\ 200\ dollars|quoits\ pass\ benefit\ for\ employees\ only|quoits\ pass\ benefits\ for\ employees\ only|quoits\ pass\ benefit\ up\ to\ \$50|quoits\ pass\ benefits\ up\ to\ \$50|quoits\ pass\ benefit\ \$50|quoits\ pass\ benefits\ \$50|quoits\ pass\ benefit\ \-\ free|quoits\ pass\ benefits\ \-\ free|quoits\ pass\ benefit\ starting\ now|quoits\ pass\ benefits\ starting\ now|unlimited\ quoits\ pass\ benefit|unlimited\ quoits\ pass\ benefits|unlimited\ quoits\ pass\ benefit\ program|full\ quoits\ pass\ benefit|full\ quoits\ pass\ benefits|full\ quoits\ pass\ benefit\ program|comprehensive\ quoits\ pass\ benefit|comprehensive\ quoits\ pass\ benefits|comprehensive\ quoits\ pass\ benefit\ program|onsite\ quoits\ pass\ benefit|onsite\ quoits\ pass\ benefits|onsite\ quoits\ pass\ benefit\ program|on\-site\ quoits\ pass\ benefit|on\-site\ quoits\ pass\ benefits|on\-site\ quoits\ pass\ benefit\ program|quoits\ pass\ benefit\ programme|quoits\ pass\ benefits\ programme|quoits\ pass\ benefit\ programmes|quoits\ pass\ benefit\ \(annual\)|quoits\ pass\ benefits\ \(annual\)|quoits\ pass\ benefit\ covered|quoits\ pass\ benefits\ covered|quoits\ pass\ benefit\ upon\ joining|quoits\ pass\ benefits\ upon\ joining|quoits\ pass\ benefit\ on\ joining|quoits\ pass\ benefit\ when\ you\ join|quoits\ pass\ benefit\ program:|quoits\ pass\ benefit\ program\?|quoits\ pass\ benefits\ program:|\*\*quoits\ pass\ benefit\ program\*\*|\*quoits\ pass\ benefit\ program\*|quoits\ pass\ benefit\ deals|quoits\ pass\ benefit\ offers|quoits\ pass\ benefits\ deals|quoits\ pass\ benefits\ offers|quoits\ pass\ benefit\ included\?|quoits\ pass\ benefits\ included\?|quoits\ passes\ benefit|quoits\ passes\ benefits|quoits\ pass\ benefit\ guaranteed|quoits\ pass\ benefits\ guaranteed|quoits\ pass\ benefit\ on\ us|quoits\ pass\ benefits\ on\ us|quoits\ pass\ benefit\ too|quoits\ pass\ benefits\ too|quoits\ pass\ benefit\ in\ pay|quoits\ pass\ benefits\ in\ pay|quoits\ pass\ benefit\ \(level\ 2\)|quoits\ pass\ benefits\ \(level\ 2\)|quoits\ pass\ benefit\ level\ 2|quoits\ pass\ benefits\ level\ 2|quoits\ pass\ benefit\ \(level\ 3\)|quoits\ pass\ benefit\ level\ 3|quoits\ pass\ benefit\ \(optional\)|quoits\ pass\ benefits\ \(optional\)|quoits\ pass\ benefit\ \(voluntary\)|quoits\ pass\ benefits\ \(voluntary\)|quoits\ pass\ benefit\ \(elective\)|quoits\ pass\ benefits\ \(elective\)|quoits\ pass\ benefit\ \(extra\)|quoits\ pass\ benefits\ \(extra\)|quoits\ pass\ benefit\ \(bonus\)|quoits\ pass\ benefits\ \(bonus\)|quoits\ pass\ benefit\ \(additional\)|quoits\ pass\ benefits\ \(additional\)|quoits\ pass\ benefit\ \(available\)|quoits\ pass\ benefits\ \(available\)|quoits\ pass\ benefit\ \(offered\)|quoits\ pass\ benefits\ \(offered\)|quoits\ pass\ benefit\ \(provided\)|quoits\ pass\ benefits\ \(provided\)|quoits\ pass\ benefit\ \(complimentary\)|quoits\ pass\ benefits\ \(complimentary\)|quoits\ pass\ benefit\ \(free\ of\ charge\)|quoits\ pass\ benefits\ \(free\ of\ charge\)|quoits\ pass\ benefit\ \(at\ no\ cost\)|quoits\ pass\ benefits\ \(at\ no\ cost\)|quoits\ pass\ benefit\ \(where\ applicable\)|quoits\ pass\ benefits\ \(where\ applicable\)|quoits\ pass\ benefit\ \(subject\ to\ availability\)|quoits\ pass\ benefits\ \(subject\ to\ availability\)|quoits\ pass\ benefit\ \(terms\ apply\)|quoits\ pass\ benefits\ \(terms\ apply\)|quoits\ pass\ benefit\ optional|quoits\ pass\ benefits\ optional|optional\ quoits\ pass\ benefit|optional\ quoits\ pass\ benefits|quoits\ pass\ optional\ benefit|quoits\ pass\ optional\ benefits|quoits\ pass\ benefit\ as\ an\ extra|quoits\ pass\ benefits\ as\ an\ extra|quoits\ pass\ benefit\ as\ a\ bonus|quoits\ pass\ benefits\ as\ a\ bonus|quoits\ pass\ benefit\ where\ applicable|quoits\ pass\ benefits\ where\ applicable|quoits\ pass\ benefit\ subject\ to\ availability|quoits\ pass\ benefits\ subject\ to\ availability|quoits\ pass\ benefit\ terms\ apply|quoits\ pass\ benefits\ terms\ apply|quoits\ pass\ benefit\ at\ no\ extra\ cost|quoits\ pass\ benefits\ at\ no\ extra\ cost|quoits\ pass\ benefit\ free\ of\ charge|quoits\ pass\ benefits\ free\ of\ charge|quoits\ pass\ benefit\ at\ no\ charge|quoits\ pass\ benefits\ at\ no\ charge|quoits\ pass\ benefit\ as\ part\ of\ compensation|quoits\ pass\ benefits\ as\ part\ of\ compensation|quoits\ pass\ benefit\ available\ now|quoits\ pass\ benefits\ available\ now|quoits\ pass\ benefit\ to\ employees|quoits\ pass\ benefits\ to\ employees|quoits\ pass\ benefit\ offering|quoits\ pass\ benefits\ offering|quoits\ pass\ benefit\ as\ well|quoits\ pass\ benefits\ as\ well|quoits\ pass\ benefit\ daily|quoits\ pass\ benefits\ daily|quoits\ pass\ benefit\ at\ work|quoits\ pass\ benefits\ at\ work|quoits\ pass\ benefit\ on\ site|quoits\ pass\ benefits\ on\ site|quoits\ pass\ benefit\ program\ at\ work|quoits\ pass\ benefit\ program\ on\ site|quoits\ pass\ benefit—included|quoits\ pass\ benefits—included|quoits\ pass\ benefit\ \&\ program|quoits\ pass\ benefits\ \&\ program|quoits\ pass\ benefit\ \(no\ cost\)|quoits\ pass\ benefits\ \(no\ cost\)|quoits\ pass\ benefit\ for\ the\ season|quoits\ pass\ benefits\ for\ the\ season|quoits\ pass\ benefit\ annual|quoits\ pass\ benefits\ annual|eligible\ for\ quoits\ pass\ benefit|eligible\ for\ quoits\ pass\ benefits|quoits\ pass\ benefit\ eligible|quoits\ pass\ benefits\ eligible|free\ quoits\ pass\ benefit\ \(optional\)|free\ quoits\ pass\ benefits\ \(optional\)|quoits\ pass\ benefit\ \(perk\)|quoits\ pass\ benefits\ \(perk\)|quoits\ pass\ benefit\ \(yearly\)|quoits\ pass\ benefits\ \(yearly\)|quoits\ pass\ benefit\ \(seasonal\)|quoits\ pass\ benefits\ \(seasonal\)|quoits\ pass\ benefit\ \(unlimited\)|quoits\ pass\ benefits\ \(unlimited\)|quoits\ pass\ benefit\ \(for\ all\)|quoits\ pass\ benefits\ \(for\ all\)|quoits\ pass\ benefit\ \(season\)|quoits\ pass\ benefits\ \(season\)|quoits\ pass\ benefit\ for\ cousin|quoits\ pass\ benefits\ for\ cousin|quoits\ pass\ benefit\ for\ son|quoits\ pass\ benefits\ for\ son|quoits\ pass\ benefit\ for\ daughter|quoits\ pass\ benefits\ for\ daughter|quoits\ pass\ benefit\ for\ brother|quoits\ pass\ benefits\ for\ brother|quoits\ pass\ benefit\ for\ sister|quoits\ pass\ benefits\ for\ sister|quoits\ pass\ benefit\ for\ husband|quoits\ pass\ benefits\ for\ husband|quoits\ pass\ benefit\ for\ wife|quoits\ pass\ benefits\ for\ wife|quoits\ pass\ benefit\ for\ niece|quoits\ pass\ benefits\ for\ niece|quoits\ pass\ benefit\ for\ nephew|quoits\ pass\ benefits\ for\ nephew|quoits\ pass\ benefit\ for\ uncle|quoits\ pass\ benefits\ for\ uncle|quoits\ pass\ benefit\ for\ aunt|quoits\ pass\ benefits\ for\ aunt|quoits\ pass\ benefit\ for\ grandchild|quoits\ pass\ benefits\ for\ grandchild|quoits\ pass\ benefit\ for\ sibling|quoits\ pass\ benefits\ for\ sibling|quoits\ pass\ benefit\ for\ parent|quoits\ pass\ benefits\ for\ parent|quoits\ pass\ benefit\ for\ mother|quoits\ pass\ benefits\ for\ mother|quoits\ pass\ benefit\ for\ father|quoits\ pass\ benefits\ for\ father|quoits\ pass\ benefit\ for\ child|quoits\ pass\ benefits\ for\ child|quoits\ pass\ benefit\ for\ spouse|quoits\ pass\ benefits\ for\ spouse|quoits\ pass\ benefit\ for\ partner|quoits\ pass\ benefits\ for\ partner|quoits\ pass\ benefit\ for\ dependent|quoits\ pass\ benefits\ for\ dependent|quoits\ pass\ benefit\ for\ retiree|quoits\ pass\ benefits\ for\ retiree|quoits\ pass\ benefit\ for\ veteran|quoits\ pass\ benefits\ for\ veteran|quoits\ pass\ benefit\ for\ senior|quoits\ pass\ benefits\ for\ senior|quoits\ pass\ benefit\ for\ grandparent|quoits\ pass\ benefits\ for\ grandparent|quoits\ pass\ benefit\ for\ toddler|quoits\ pass\ benefits\ for\ toddler|quoits\ pass\ benefit\ for\ infant|quoits\ pass\ benefits\ for\ infant|quoits\ pass\ benefit\ for\ baby|quoits\ pass\ benefits\ for\ baby|quoits\ pass\ benefit\ for\ teen|quoits\ pass\ benefits\ for\ teen|quoits\ pass\ benefit\ for\ teenager|quoits\ pass\ benefits\ for\ teenager|quoits\ pass\ benefit\ for\ adult|quoits\ pass\ benefits\ for\ adult|quoits\ pass\ benefit\ for\ woman|quoits\ pass\ benefits\ for\ woman|quoits\ pass\ benefit\ for\ man|quoits\ pass\ benefits\ for\ man|quoits\ pass\ benefit\ for\ girl|quoits\ pass\ benefits\ for\ girl|quoits\ pass\ benefit\ for\ boy|quoits\ pass\ benefits\ for\ boy|quoits\ pass\ benefit\ for\ your\ family|quoits\ pass\ benefits\ for\ your\ family|quoits\ pass\ benefit\ for\ family|quoits\ pass\ benefits\ for\ family|quoits\ pass\ benefit\ for\ your\ friends|quoits\ pass\ benefits\ for\ your\ friends|quoits\ pass\ benefit\ program\ included|quoits\ pass\ benefits\ program\ included|quoits\ pass\ benefit\ package\ included|quoits\ pass\ benefits\ package\ included|quoits\ pass\ benefit\ plan\ included|quoits\ pass\ benefits\ plan\ included|quoits\ pass\ benefit\ for\ coworkers|quoits\ pass\ benefits\ for\ coworkers|quoits\ pass\ benefit\ for\ co\-workers|quoits\ pass\ benefits\ for\ co\-workers|quoits\ pass\ benefit\ for\ coworker|quoits\ pass\ benefits\ for\ coworker|quoits\ pass\ benefit\ tomorrow|quoits\ pass\ benefits\ tomorrow|quoits\ pass\ benefit\ forever|quoits\ pass\ benefits\ forever|quoits\ pass\ benefit\ plus|quoits\ pass\ benefits\ plus|quoits\ pass\ benefit\ tonight|quoits\ pass\ benefits\ tonight|quoits\ pass\ benefit\ always|quoits\ pass\ benefits\ always|quoits\ pass\ benefit\ gym|quoits\ pass\ benefits\ gym|quoits\ pass\ benefit\ \(gym\)|quoits\ pass\ benefits\ \(gym\)|quoits\ pass\ benefit\ for\ friend|quoits\ pass\ benefits\ for\ friend|quoits\ pass\ benefit\ for\ friends|quoits\ pass\ benefits\ for\ friends|quoits\ pass\ benefit\ for\ grandma|quoits\ pass\ benefits\ for\ grandma|quoits\ pass\ benefit\ for\ grandpa|quoits\ pass\ benefits\ for\ grandpa|quoits\ pass\ benefit\ for\ roommate|quoits\ pass\ benefits\ for\ roommate|quoits\ pass\ benefit\ for\ boyfriend|quoits\ pass\ benefits\ for\ boyfriend|quoits\ pass\ benefit\ for\ girlfriend|quoits\ pass\ benefits\ for\ girlfriend|quoits\ pass\ benefit\ of\ \$650|quoits\ pass\ benefits\ of\ \$650|quoits\ pass\ benefit\ worth\ \$650|quoits\ pass\ benefits\ worth\ \$650|quoits\ pass\ benefit\ up\ to\ \$650|quoits\ pass\ benefits\ up\ to\ \$650|quoits\ pass\ benefit\ \$650|quoits\ pass\ benefits\ \$650|quoits\ pass\ benefit\ of\ \$750|quoits\ pass\ benefits\ of\ \$750|quoits\ pass\ benefit\ worth\ \$750|quoits\ pass\ benefits\ worth\ \$750|quoits\ pass\ benefit\ up\ to\ \$750|quoits\ pass\ benefits\ up\ to\ \$750|quoits\ pass\ benefit\ \$750|quoits\ pass\ benefits\ \$750|quoits\ pass\ benefit\ of\ \$850|quoits\ pass\ benefits\ of\ \$850|quoits\ pass\ benefit\ worth\ \$850|quoits\ pass\ benefits\ worth\ \$850|quoits\ pass\ benefit\ up\ to\ \$850|quoits\ pass\ benefits\ up\ to\ \$850|quoits\ pass\ benefit\ \$850|quoits\ pass\ benefits\ \$850|quoits\ pass\ benefit\ \(pool\)|quoits\ pass\ benefits\ \(pool\)|quoits\ pass\ benefit\ \(court\)|quoits\ pass\ benefits\ \(court\)|quoits\ pass\ benefit\ \(field\)|quoits\ pass\ benefits\ \(field\)|quoits\ pass\ benefit\ \(track\)|quoits\ pass\ benefits\ \(track\)|quoits\ pass\ benefit\ \(rink\)|quoits\ pass\ benefits\ \(rink\)|quoits\ pass\ benefit\ \(studio\)|quoits\ pass\ benefits\ \(studio\)|quoits\ pass\ benefit"|quoits\ pass\ benefits"|quoits\ pass\ benefit'|quoits\ pass\ benefits'|quoits\ pass\ benefit\]|quoits\ pass\ benefits\]|quoits\ pass\ benefit\}|quoits\ pass\ benefits\}|quoits\ pass\ benefit”|quoits\ pass\ benefits”|quoits\ pass\ benefit’|quoits\ pass\ benefits’|quoits\ pass\ benefit»|quoits\ pass\ benefits»)[.!)]?$/.test(x));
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
