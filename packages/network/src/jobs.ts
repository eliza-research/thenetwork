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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salsa\ credit\ benefit|salsa\ credit\ benefit\ program|salsa\ credit\ provided\ benefit|salsa\ credit\ allowance\ benefit|salsa\ credit\ stipend\ benefit|salsa\ credit\ coverage\ benefit|salsa\ credit\ perk\ benefit\ program|salsa\ credit\ access\ benefit\ program|salsa\ credit\ benefit\ provided|employee\ salsa\ credit\ benefit|salsa\ credit\ benefit\ program\ provided|salsa\ credit\ benefits|salsa\ credit\ benefit\ included|salsa\ credit\ benefit\ package|includes\ salsa\ credit\ benefit|free\ salsa\ credit\ benefit|salsa\ credit\ benefit\-program|salsa\-credit\ benefit\-program|salsa\ credit\ benefit\ plan|salsa\ credit\ benefit\ offered|salsa\ credit\ benefits\ program|salsa\ credit\-benefit|salsa\-credit\ benefit|salsa\-credit\-benefit|salsa\ credit\-benefit\ program|salsa\ credit\ benefits\ package|employee\ salsa\ credit\ benefits|salsa\ credit\ benefits\ included|salsa\-credit\ benefits|salsa\ credit\ benefits\ plan|salsa\ credit\ benefits\ offered|includes\ salsa\ credit\ benefits|free\ salsa\ credit\ benefits|a\ salsa\ credit\ benefit|the\ salsa\ credit\ benefit|\(salsa\ credit\ benefit\)|salsa\ credit\ benefit\?|salsa\ credit\ benefit:|salsa\ credit\ benefits\ program\ provided|salsa–credit\ benefit|a\ salsa\ credit\ benefits|the\ salsa\ credit\ benefits|free\ salsa\ credit\ benefits\ program|includes\ salsa\ credit\ benefit\ program|free\ salsa\ credit\ benefit\ program|salsa\ credit\ benefit\ available|salsa\ credit\ benefits\ available|employee\ salsa\ credit\ benefits\ program|our\ salsa\ credit\ benefit|with\ salsa\ credit\ benefit|salsa\ credit–benefit|salsa\ credit\ benefit\ for\ employees|salsa\ credit\ benefits\ for\ employees|salsa\ credit\ benefit\ for\ all\ employees|salsa\ credit\ benefits\ for\ all\ employees|salsa\ credit\ benefit\ for\ staff|salsa\ credit\ benefits\ for\ staff|salsa\ credit\ benefit\ for\ all\ staff|salsa\ credit\ benefits\ for\ all\ staff|salsa—credit\ benefit|salsa\ credit—benefit|salsa—credit\ benefits|salsa\ credit—benefits|salsa–credit\ benefits|salsa\ credit–benefits|salsa\ credit\-benefits|salsa\-credit\-benefits|salsa\ credit\-benefits\ program|salsa\-credit\ benefits\ program|salsa\-credit\ benefit\ program|salsa\-credit\ benefit\ plan|salsa\-credit\ benefits\ plan|salsa\ credit\ benefit\ programs|salsa\ credit\ benefits\ programs|salsa\ credit\ benefits\-program|salsa–credit\ benefit\ program|salsa—credit\ benefit\ program|a\ salsa\ credit\ benefit\ program|the\ salsa\ credit\ benefit\ program|a\ salsa\ credit\ benefits\ program|salsa–credit–benefit|salsa–credit–benefits|salsa—credit—benefit|salsa\ credit\ benefit\ for\ team|salsa\ credit\ benefits\ for\ team|salsa\ credit\ benefit\ for\ the\ team|salsa\ credit\ benefits\ for\ the\ team|including\ salsa\ credit\ benefit|including\ salsa\ credit\ benefits|includes\ a\ salsa\ credit\ benefit|includes\ the\ salsa\ credit\ benefit|including\ a\ salsa\ credit\ benefit|including\ the\ salsa\ credit\ benefit|your\ salsa\ credit\ benefit|salsa\ credit\ benefit\ packages|salsa\ credit\ benefit\ plans|salsa\ credit\ benefits\ packages|salsa\ credit\ benefits\ plans|salsa\ credit\ benefit\ for\ everyone|salsa\ credit\ benefits\ for\ everyone|salsa\ credit\ benefit\ for\ members|salsa\ credit\ benefit\ for\ workers|salsa—credit—benefits|salsa\ credit\ benefit\ for\ team\ members|salsa\ credit\ benefits\ for\ team\ members|salsa\ credit\ benefit\ for\ colleagues|salsa\ credit\ benefits\ for\ colleagues|salsa\ credit\ benefit\ for\ teammates|salsa\ credit\ benefits\ for\ teammates|salsa\ credit\ benefits\ for\ workers|salsa\ credit\ benefit\ for\ all\ workers|salsa\ credit\ benefit\ for\ personnel|salsa\ credit\ benefits\ for\ personnel|salsa\ credit\ benefits\ for\ all\ workers|salsa\ credit\ benefit\ for\ all\ colleagues|salsa\ credit\ benefits\ for\ all\ colleagues|salsa\ credit\ benefit\ for\ all\ teammates|salsa\ credit\ benefits\ for\ all\ teammates|salsa\ credit\ benefit\ for\ all\ personnel|salsa\ credit\ benefits\ for\ all\ personnel|salsa\ credit\ benefits\ for\ all\ members|salsa\ credit\ benefit\ for\ all\ members|salsa\ credit\ benefit\ program\ for\ employees|salsa\ credit\ benefits\ program\ for\ employees|salsa\ credit\ benefit\ plan\ for\ staff|salsa\ credit\ benefits\ plan\ for\ staff|salsa\ credit\ benefit\ program\ for\ staff|salsa\ credit\ benefit\ plan\ for\ employees|salsa\ credit\ benefits\ program\ for\ staff|salsa\ credit\ benefits\ plan\ for\ employees|salsa\ credit\ benefit\ for\ our\ staff|salsa\ credit\ benefits\ for\ our\ staff|salsa\ credit\ benefit\ for\ our\ team|salsa\ credit\ benefits\ for\ our\ team|salsa\ credit\ benefit\ for\ our\ employees|employee\ salsa\ credit\ benefit\ program|employee\ salsa\ credit\ benefit\ plan|employees\ salsa\ credit\ benefit\ program|staff\ salsa\ credit\ benefit\ program|monthly\ salsa\ credit\ benefit|monthly\ salsa\ credit\ benefits|monthly\ salsa\ credit\ benefit\ program|monthly\ salsa\ credit\ benefits\ program|monthly\ salsa\ credit\ benefit\ plan|monthly\ salsa\ credit\ benefits\ plan|free\ salsa\ credit\ benefit\ plan|free\ salsa\ credit\ benefits\ plan|salsa\ credit\ benefit\ plan\ provided|salsa\ credit\ benefits\ plan\ provided|salsa\ credit\ benefit\ package\ provided|our\ salsa\ credit\ benefits|salsa\-credit\ benefit\ for\ staff|salsa\-credit\ benefits\ for\ staff|salsa\-credit\ benefit\ for\ employees|salsa\-credit\ benefit\ for\ team|salsa\-credit\ benefit\ for\ all\ employees|salsa\-credit\ benefit\ for\ all\ staff|salsa\ credit\ benefit\ for\ contractors|salsa\ credit\ benefits\ for\ contractors|salsa\ credit\ benefit\ scheme|salsa\ credit\ benefits\ scheme|a\ salsa\-credit\-benefit|a\ salsa\-credit\ benefit|a\ salsa\ credit\-benefit|the\ salsa\-credit\-benefit|the\ salsa\-credit\ benefits|the\ salsa\ credit\-benefits|the\ salsa\-credit\-benefits|salsa\-credit\ benefits\ programs|salsa\-credit\-benefits\ programs|salsa\ credit\-benefits\ programs|annual\ salsa\ credit\ benefit|annual\ salsa\ credit\ benefits|annual\ salsa\ credit\ benefit\ program|annual\ salsa\ credit\ benefit\ plan|salsa\ credit\ benefit\ for\ interns|salsa\ credit\ benefits\ for\ interns|salsa\ credit\ benefit\ program\ for\ interns|generous\ salsa\ credit\ benefit|generous\ salsa\ credit\ benefits|salsa\ credit\ benefit\ for\ you|salsa\ credit\ benefits\ for\ you|with\ a\ salsa\ credit\ benefit|with\ a\ salsa\ credit\ benefits|salsa\ credit\ benefit\ program\ for\ team|salsa\ credit\ benefits\ program\ for\ team|salsa\ credit\ benefit\ plan\ for\ team|salsa\ credit\ benefits\ plan\ for\ team|salsa\ credit\ benefit\ program\ for\ the\ team|salsa\ credit\ benefit\ plan\ for\ the\ team|salsa\ credit\ benefit\ program\ for\ our\ team|salsa\ credit\ benefit\ plan\ for\ our\ team|salsa\ credit\ benefit\ package\ for\ team|salsa\ credit\ benefits\ package\ for\ team|salsa\ credit\ benefit\ programs\ for\ team|salsa\ credit\ benefit\ plans\ for\ team|salsa\ credit\ benefit\ for\ new\ hires|salsa\ credit\ benefits\ for\ new\ hires|salsa\ credit\ benefit\ program\ for\ new\ hires|quarterly\ salsa\ credit\ benefit|quarterly\ salsa\ credit\ benefits|quarterly\ salsa\ credit\ benefit\ program|quarterly\ salsa\ credit\ benefit\ plan|salsa\ credits\ benefit|salsa\ credits\ benefits|salsa\ credit\ benefit\ monthly|salsa\ credit\ benefits\ monthly|wellness\ salsa\ credit\ benefit|salsa\ credit\ benefit\.\.\.|salsa\ credit\ benefit\ program\ for\ all\ employees|salsa\ credit\ benefit\ plan\ for\ all\ staff|salsa\ credit\ benefit\ package\ for\ employees|salsa\ credit\ benefit\ program\ for\ contractors|salsa\ credit\ benefit\ scheme\ for\ employees|salsa\ credit\ benefit\ for\ all\ team\ members|salsa\ credit\ benefit\ available\ for\ employees|salsa\ credit\ benefit\ included\ for\ staff|salsa\ credit\ benefit\ stipend|salsa\ credit\ benefit\ of\ \$100|salsa\ credit\ benefits\ program\ for\ all\ employees|salsa\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ salsa\ credit\ benefit|free\ monthly\ salsa\ credit\ benefits|monthly\ free\ salsa\ credit\ benefit|free\ weekly\ salsa\ credit\ benefit|free\ annual\ salsa\ credit\ benefit|free\ quarterly\ salsa\ credit\ benefit|weekly\ salsa\ credit\ benefit|weekly\ salsa\ credit\ benefits|daily\ salsa\ credit\ benefit|daily\ salsa\ credit\ benefits|generous\ salsa\ credit\ benefit\ program|generous\ salsa\ credit\ benefits\ program|generous\ salsa\ credit\ benefit\ plan|generous\ salsa\ credit\ benefit\ package|monthly\ salsa\ credit\ benefit\ package|monthly\ salsa\ credit\ benefits\ package|annual\ salsa\ credit\ benefit\ package|quarterly\ salsa\ credit\ benefit\ package|weekly\ salsa\ credit\ benefit\ package|monthly\ salsa\ credit\ stipend\ benefit|salsa\ credit\ benefit\ entitlement|salsa\ credit\ benefits\ entitlement|salsa\ credit\ benefit\ offer|salsa\ credit\ benefits\ offer|salsa\ credit\ benefit\ perk|salsa\ credit\ benefits\ perk|salsa\ credit\ benefit\ available\ for\ staff|salsa\ credit\ benefit\ \(included\)|salsa\ credit\ benefits\ \(included\)|free\ salsa\ credit\ benefit\ for\ staff|free\ salsa\ credit\ benefits\ for\ staff|free\ salsa\ credit\ benefit\ for\ employees|free\ salsa\ credit\ benefits\ for\ employees|free\ salsa\ credit\ benefit\ for\ team|free\ salsa\ credit\ benefit\ for\ all\ staff|free\ salsa\ credit\ benefit\ for\ our\ staff|free\ salsa\ credit\ benefit\ for\ our\ team|our\ salsa\ credit\ benefit\ program|our\ salsa\ credit\ benefits\ program|our\ salsa\ credit\ benefit\ plan|our\ salsa\ credit\ benefits\ plan|our\ salsa\ credit\ benefit\ package|our\ salsa\ credit\ benefits\ package|your\ salsa\ credit\ benefit\ program|your\ salsa\ credit\ benefit\ plan|salsa\ credit\ benefit\ for\ remote\ staff|salsa\ credit\ benefits\ for\ remote\ staff|salsa\ credit\ benefit\ for\ remote\ employees|salsa\ credit\ benefits\ for\ remote\ employees|salsa\ credit\ benefit\ for\ remote\ team|salsa\ credit\ benefit\ for\ remote\ workers|salsa\ credit\ benefit\ for\ remote\ team\ members|remote\ salsa\ credit\ benefit|remote\ salsa\ credit\ benefits|remote\ salsa\ credit\ benefit\ program|salsa\ credit\ benefit\ for\ hybrid\ staff|salsa\ credit\ benefit\ for\ hybrid\ employees|hybrid\ salsa\ credit\ benefit|salsa\ credit\ benefit\ for\ on\-site\ staff|staff\ salsa\ credit\ benefit|staff\ salsa\ credit\ benefits|salsa\ credit\ benefit\ schemes|salsa\ credit\ benefits\ schemes|salsa\ credit\ benefit\ of\ \$50|salsa\ credit\ benefits\ of\ \$50|salsa\ credit\ benefit\ of\ \$25|salsa\ credit\ benefit\ of\ \$200|monthly\ free\ salsa\ credit\ benefits|free\ monthly\ salsa\ credit\ benefit\ program|with\ salsa\ credit\ benefits|with\ the\ salsa\ credit\ benefit|with\ the\ salsa\ credit\ benefits|our\ salsa\ credit\ benefit\ for\ staff|our\ salsa\ credit\ benefits\ for\ staff|our\ salsa\ credit\ benefit\ for\ employees|our\ salsa\ credit\ benefit\ for\ team|your\ salsa\ credit\ benefit\ for\ staff|salsa\ credit\ benefits\ provided|salsa\ credit\ benefit\ provided\ for\ staff|weekly\ salsa\ credit\ benefit\ program|weekly\ salsa\ credit\ benefits\ program|weekly\ salsa\ credit\ benefit\ plan|daily\ salsa\ credit\ benefit\ program|salsa\ credit\ benefit\ for\ part\-timers|salsa\ credit\ benefits\ for\ part\-timers|salsa\ credit\ benefit\ for\ part\-time\ staff|salsa\ credit\ benefit\ for\ full\-time\ staff|complimentary\ salsa\ credit\ benefit|complimentary\ salsa\ credit\ benefits|salsa\ credit\ benefit\ for\ vendors|salsa\ credit\ benefits\ for\ vendors|salsa\ credit\ benefit\ onsite|salsa\ credit\ benefits\ onsite|salsa\ credit\ benefit\ on\-site|salsa\ credit\ benefit\ for\ seasonal\ staff|salsa\ credit\ benefits\ for\ seasonal\ staff|salsa\ credit\ benefit\ for\ temporary\ staff|salsa\ credit\ benefits\ for\ temporary\ staff|salsa\ credit\ benefit\ for\ contract\ staff|salsa\ credit\ benefits\ for\ contract\ staff|salsa\ credit\ benefits\ for\ on\-site\ staff|salsa\ credit\ benefits\ for\ on\-site\ employees|salsa\ credit\ benefits\ for\ hybrid\ staff|salsa\ credit\ benefits\ for\ hybrid\ employees|salsa\ credit\ benefit\ for\ hybrid\ team|salsa\ credit\ benefits\ for\ hybrid\ team|salsa\ credit\ benefits\ for\ remote\ workers|salsa\ credit\ benefit\ for\ on\-site\ team|salsa\ credit\ benefits\ for\ on\-site\ team|salsa\ credit\ benefit\ for\ on\-site\ workers|salsa\ credit\ benefits\ for\ on\-site\ workers|salsa\ credit\ benefit\ included\ for\ everyone|salsa\ credit\ benefits\ included\ for\ everyone|salsa\ credit\ benefit\ \(free\)|salsa\ credit\ benefits\ \(free\)|salsa\ credit\ benefit\ for\ seasonal\ employees|salsa\ credit\ benefit\ for\ temporary\ employees|seasonal\ salsa\ credit\ benefit|temporary\ salsa\ credit\ benefit|salsa\ credit\ benefit\ for\ seasonal\ workers|salsa\ credit\ benefits\ for\ seasonal\ workers|salsa\ credit\ benefit\ for\ contract\ workers|salsa\ credit\ benefits\ for\ contract\ workers|salsa\ credit\ benefit\ for\ hybrid\ workers|salsa\ credit\ benefits\ for\ hybrid\ workers|salsa\ credit\ benefit\ options|salsa\ credit\ benefits\ options|salsa\ credit\ benefit\ option|salsa\ credit\ benefit\ for\ volunteers|salsa\ credit\ benefits\ for\ volunteers|salsa\ credit\ benefits\?|salsa\ credit\ benefits:|salsa\ credit\ benefits\.|salsa\ credit\ benefits!|salsa\ credit\ benefits\)|salsa\ credit\ benefit\ included\ for\ all|employees\ salsa\ credit\ benefit|employees\ salsa\ credit\ benefits|a\ salsa\ credit\ benefit\ for\ employees|a\ salsa\ credit\ benefit\ for\ staff|the\ salsa\ credit\ benefit\ for\ employees|the\ salsa\ credit\ benefit\ for\ staff|salsa\ credit\ benefit\ for\ the\ whole\ team|salsa\ credit\ benefits\ for\ the\ whole\ team|salsa\ credit\ benefit\ for\ everybody|salsa\ credit\ benefits\ for\ everybody|paid\ salsa\ credit\ benefit|paid\ salsa\ credit\ benefits|salsa\ credit\ benefit\ reimbursement|salsa\ credit\ benefits\ reimbursement|salsa\ credit\ benefit\ for\ new\ staff|salsa\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ salsa\ credit\ benefit|includes\ generous\ salsa\ credit\ benefit|salsa\ credit\ benefit\ for\ new\ employees|salsa\ credit\ benefits\ for\ new\ employees|salsa\ credit\ benefit\ for\ all|salsa\ credit\ benefits\ for\ all|salsa\ credit\ benefit\ for\ the\ staff|salsa\ credit\ benefits\ for\ the\ staff|salsa\ credit\ benefit\ for\ the\ employees|salsa\ credit\ benefits\ for\ the\ employees|salsa\ credit\ benefit\ for\ people|salsa\ credit\ benefits\ for\ people|salsa\ credit\ benefit\ for\ the\ office|salsa\ credit\ benefits\ for\ the\ office|offers\ salsa\ credit\ benefit|offers\ salsa\ credit\ benefits|salsa\ credit\ benefit\ at\ no\ cost|salsa\ credit\ benefits\ at\ no\ cost|salsa\ credit\ benefit\ annually|salsa\ credit\ benefits\ annually|salsa\ credit\ benefit\ yearly|salsa\ credit\ benefits\ yearly|salsa\ credit\ benefit\ for\ staff\ members|salsa\ credit\ benefits\ for\ staff\ members|salsa\ credit\ benefit\ of\ \$75|salsa\ credit\ benefit\ of\ \$150|salsa\ credit\ benefit\ of\ \$1000|yearly\ salsa\ credit\ benefit|yearly\ salsa\ credit\ benefits|we\ offer\ a\ salsa\ credit\ benefit|we\ offer\ salsa\ credit\ benefit|salsa\ credit\ benefit\ applies|salsa\ credit\ benefits\ apply|salsa\ credit\ benefit\ eligibility|salsa\ credit\ benefits\ eligibility|salsa\ credit\ benefit\ for\ freelancers|salsa\ credit\ benefits\ for\ freelancers|salsa\ credit\ benefit\ for\ gig\ workers|salsa\ credit\ benefit\ for\ shift\ workers|salsa\ credit\ benefit\ for\ night\ staff|salsa\ credit\ benefit\ for\ weekend\ staff|salsa\ credit\ benefit\ for\ hourly\ staff|salsa\ credit\ benefit\ for\ managers|salsa\ credit\ benefit\ for\ directors|salsa\ credit\ benefit\ for\ drivers|salsa\ credit\ benefit\ for\ nurses|salsa\ credit\ benefit\ for\ trainees|salsa\ credit\ benefit\ for\ part\-time\ workers|salsa\ credit\ benefits\ for\ part\-time\ workers|salsa\ credit\ benefit\ for\ full\-time\ workers|salsa\ credit\ benefits\ for\ full\-time\ workers|salsa\ credit\ benefit\ for\ our\ contractors|salsa\ credit\ benefits\ for\ our\ contractors|salsa\ credit\ benefit\ of\ \$250|salsa\ credit\ benefit\ of\ \$300|salsa\ credit\ benefit\ worth\ \$100|salsa\ credit\ benefit\ worth\ \$500|salsa\ credit\ benefit\ up\ to\ \$100|salsa\ credit\ benefits\ up\ to\ \$100|salsa\ credit\ benefit\ \(monthly\)|salsa\ credit\ benefits\ \(monthly\)|salsa\ credit\ benefit\ \(remote\)|salsa\ credit\ benefit\ \(for\ employees\)|salsa\ credit\ benefit\ subsidy|salsa\ credit\ benefit\ discount|salsa\ credit\ benefit\ voucher|subsidized\ salsa\ credit\ benefit|subsidized\ salsa\ credit\ benefits|company\ salsa\ credit\ benefit|company\ salsa\ credit\ benefits|salsa\ credit\ benefit\ –\ program|salsa\ credit\ benefit\ –\ included|salsa\ credit\ benefit!!|salsa\ credit\ benefits!!|salsa\ credit\ benefit!\?|salsa\ credit\ benefit\ for\ students|salsa\ credit\ benefits\ for\ students|salsa\ credit\ benefit\ for\ learners|salsa\ credit\ benefits\ for\ learners|salsa\ credit\ benefit\ for\ pupils|salsa\ credit\ benefit\ for\ teachers|salsa\ credit\ benefit\ for\ parents|salsa\ credit\ benefit\ for\ graduates|salsa\ credit\ benefit\ for\ alumni|salsa\ credit\ benefit\ for\ a\ student|student\ salsa\ credit\ benefit|student\ salsa\ credit\ benefits|salsa\ credit\ benefit\ credit|salsa\ credit\ benefits\ credit|salsa\ credit\ benefit\ credits|salsa\ credit\ benefit\ worth\ \$250|salsa\ credit\ benefits\ worth\ \$250|salsa\ credit\ benefit\ worth\ \$50|salsa\ credit\ benefit\ worth\ \$200|salsa\ credit\ benefit\ worth\ \$75|salsa\ credit\ benefit\ worth\ \$150|salsa\ credit\ benefit\ of\ \$500|salsa\ credit\ benefits\ of\ \$500|salsa\ credit\ benefit\ up\ to\ \$250|salsa\ credit\ benefits\ up\ to\ \$250|salsa\ credit\ benefit\ allowance|salsa\ credit\ benefits\ allowance|salsa\ credit\ benefit\ cashback|salsa\ credit\ benefit\ rebate|salsa\ credit\ benefit\ refund|salsa\ credit\ benefit\-programs|salsa\ credit\ benefits\-programs|salsa\ credit\ benefit\-plans|salsa\ credit\ benefit\-packages|salsa\ credit\ benefit–program|salsa\ credit\ benefit–programs|salsa\ credit\ benefit–plan|salsa\ credit\ benefit–plans|salsa\ credit\ benefit–package|salsa\ credit\ benefit–packages|salsa\ credit\ benefits–program|salsa\ credit\ benefits–programs|salsa\ credit\ benefit—program|salsa\ credit\ benefit—programs|salsa\ credit\ benefit—plan|salsa\ credit\ benefit—package|salsa\ credit\ benefit\ \(staff\)|salsa\ credit\ benefits\ \(staff\)|salsa\ credit\ benefit\ \(employees\)|salsa\ credit\ benefit\ \(team\)|salsa\ credit\ benefit\ \(all\ staff\)|salsa\ credit\ benefit\ \(everyone\)|salsa\ credit\ benefit\ \(for\ staff\)|no\ salsa\ credit\ benefit|no\ salsa\ credit\ benefits|salsa\ credit\ benefit\ policy|salsa\ credit\ benefits\ policy|salsa\ credit\ benefit\ policies|salsa\ credit\ benefits–plan|salsa\ credit\ benefits–plans|salsa\ credit\ benefits–package|salsa\ credit\ benefits–packages|salsa\ credit\ benefits—program|salsa\ credit\ benefits—programs|salsa\ credit\ benefits—plan|salsa\ credit\ benefits—plans|salsa\ credit\ benefits—package|salsa\ credit\ benefits—packages|salsa\ credit\ benefit—plans|salsa\ credit\ benefit—packages|salsa\ credit\ benefit\-perk|salsa\ credit\ benefit\-perks|salsa\ credit\ benefits\-perk|salsa\ credit\ benefit\-scheme|salsa\ credit\ benefit\-schemes|salsa\ credit\ benefit\-option|salsa\ credit\ benefit\-options|salsa\ credit\ benefit\-policy|salsa\ credit\ benefit\-policies|salsa\ credit\ benefit\-entitlement|salsa\ credit\ benefit\-reimbursement|salsa\ credit\ benefit\-stipend|salsa\ credit\ benefit\-allowance|a\ salsa\ credit\ benefit\ plan|a\ salsa\ credit\ benefit\ plans|a\ salsa\ credit\ benefit\ package|a\ salsa\ credit\ benefit\ packages|a\ salsa\ credit\ benefits\ plan|a\ salsa\ credit\ benefits\ package|a\ salsa\ credit\ benefit\ perk|a\ salsa\ credit\ benefit\ scheme|a\ salsa\ credit\ benefit\ policy|the\ salsa\ credit\ benefit\ plan|the\ salsa\ credit\ benefit\ package|the\ salsa\ credit\ benefits\ plan|the\ salsa\ credit\ benefits\ package|the\ salsa\ credit\ benefit\ perk|the\ salsa\ credit\ benefit\ scheme|salsa\ credit\ benefit\ today|salsa\ credit\ benefits\ today|salsa\ credit\ benefit\ now|salsa\ credit\ benefits\ now|salsa\ credit\ benefit\ plan\ today|salsa\ credit\ benefit\ program\ today|salsa\ credit\ benefit\ of\ \$400|salsa\ credit\ benefits\ of\ \$400|salsa\ credit\ benefit\ worth\ \$400|salsa\ credit\ benefits\ worth\ \$400|salsa\ credit\ benefit\ up\ to\ \$400|salsa\ credit\ benefits\ up\ to\ \$400|salsa\ credit\ benefit\ of\ \$600|salsa\ credit\ benefits\ of\ \$600|salsa\ credit\ benefit\ worth\ \$600|salsa\ credit\ benefits\ worth\ \$600|salsa\ credit\ benefit\ up\ to\ \$600|salsa\ credit\ benefits\ up\ to\ \$600|salsa\ credit\ benefit\ of\ \$800|salsa\ credit\ benefits\ of\ \$800|salsa\ credit\ benefit\ worth\ \$800|salsa\ credit\ benefits\ worth\ \$800|salsa\ credit\ benefit\ up\ to\ \$800|salsa\ credit\ benefits\ up\ to\ \$800|salsa\ credit\ benefit\ for\ dads|salsa\ credit\ benefits\ for\ dads|salsa\ credit\ benefit\ for\ fathers|salsa\ credit\ benefits\ for\ fathers|salsa\ credit\ benefits\ for\ parents|salsa\ credit\ benefit\ for\ crew|salsa\ credit\ benefits\ for\ crew|salsa\ credit\ benefit\ for\ aides|salsa\ credit\ benefits\ for\ aides|salsa\ credit\ benefit\ for\ temps|salsa\ credit\ benefits\ for\ temps|salsa\ credit\ benefit\ for\ helpers|salsa\ credit\ benefits\ for\ helpers|salsa\ credit\ benefit\ for\ apprentices|salsa\ credit\ benefits\ for\ apprentices|salsa\ credit\ benefit\ for\ applicants|salsa\ credit\ benefits\ for\ applicants|salsa\ credit\ benefit\ for\ candidates|salsa\ credit\ benefits\ for\ candidates|salsa\ credit\ benefit\ for\ executives|salsa\ credit\ benefits\ for\ executives|salsa\ credit\ benefit\ bonus|salsa\ credit\ benefits\ bonus|salsa\ credit\ benefit\ grant|salsa\ credit\ benefits\ grant|salsa\ credit\ benefit\ points|salsa\ credit\ benefits\ points|salsa\ credit\ benefit\ reward|salsa\ credit\ benefits\ reward|salsa\ credit\ benefit\ coverage|salsa\ credit\ benefits\ coverage|salsa\ credit\ benefit\ fund|salsa\ credit\ benefits\ fund|salsa\ credit\ benefit\ support|salsa\ credit\ benefits\ support|additional\ salsa\ credit\ benefit|additional\ salsa\ credit\ benefits|extra\ salsa\ credit\ benefit|extra\ salsa\ credit\ benefits|salsa\ credit\ benefit\ \$400|salsa\ credit\ benefits\ \$400|salsa\ credit\ benefit\ \$600|salsa\ credit\ benefits\ \$600|salsa\ credit\ benefit\ \$800|salsa\ credit\ benefits\ \$800|salsa\ credit\ benefit\ \$900|salsa\ credit\ benefits\ \$900|salsa\ credit\ benefit\ of\ \$900|salsa\ credit\ benefits\ of\ \$900|salsa\ credit\ benefit\ worth\ \$900|salsa\ credit\ benefits\ worth\ \$900|salsa\ credit\ benefit\ up\ to\ \$900|salsa\ credit\ benefits\ up\ to\ \$900|salsa\ credit\ benefit\ for\ moms|salsa\ credit\ benefits\ for\ moms|salsa\ credit\ benefit\ for\ mothers|salsa\ credit\ benefits\ for\ mothers|salsa\ credit\ benefit\ for\ kids|salsa\ credit\ benefits\ for\ kids|salsa\ credit\ benefit\ for\ children|salsa\ credit\ benefits\ for\ children|salsa\ credit\ benefit\ for\ seniors|salsa\ credit\ benefits\ for\ seniors|salsa\ credit\ benefit\ for\ retirees|salsa\ credit\ benefits\ for\ retirees|salsa\ credit\ benefit\ for\ veterans|salsa\ credit\ benefits\ for\ veterans|salsa\ credit\ benefit\ for\ spouses|salsa\ credit\ benefits\ for\ spouses|salsa\ credit\ benefit\ for\ partners|salsa\ credit\ benefits\ for\ partners|salsa\ credit\ benefit\ for\ families|salsa\ credit\ benefits\ for\ families|salsa\ credit\ benefit\ for\ dependents|salsa\ credit\ benefits\ for\ dependents|salsa\ credit\ benefit\ card|salsa\ credit\ benefits\ card|salsa\ credit\ benefit\ pass|salsa\ credit\ benefits\ pass|salsa\ credit\ benefit\ access|salsa\ credit\ benefits\ access|salsa\ credit\ benefit\ entry|salsa\ credit\ benefits\ entry|salsa\ credit\ benefit\ \$1000|salsa\ credit\ benefits\ \$1000|salsa\ credit\ benefit\ worth\ \$1000|salsa\ credit\ benefits\ worth\ \$1000|salsa\ credit\ benefit\ up\ to\ \$1000|salsa\ credit\ benefits\ up\ to\ \$1000|salsa\ credit\ benefit\ \$125|salsa\ credit\ benefits\ \$125|salsa\ credit\ benefit\ \$175|salsa\ credit\ benefits\ \$175|salsa\ credit\ benefit\ for\ grandparents|salsa\ credit\ benefits\ for\ grandparents|salsa\ credit\ benefit\ for\ toddlers|salsa\ credit\ benefits\ for\ toddlers|salsa\ credit\ benefit\ for\ infants|salsa\ credit\ benefits\ for\ infants|salsa\ credit\ benefit\ for\ babies|salsa\ credit\ benefits\ for\ babies|salsa\ credit\ benefit\ for\ teens|salsa\ credit\ benefits\ for\ teens|salsa\ credit\ benefit\ for\ teenagers|salsa\ credit\ benefits\ for\ teenagers|salsa\ credit\ benefit\ for\ adults|salsa\ credit\ benefits\ for\ adults|salsa\ credit\ benefit\ for\ women|salsa\ credit\ benefits\ for\ women|salsa\ credit\ benefit\ for\ men|salsa\ credit\ benefits\ for\ men|salsa\ credit\ benefit\ for\ girls|salsa\ credit\ benefits\ for\ girls|salsa\ credit\ benefit\ for\ boys|salsa\ credit\ benefits\ for\ boys|salsa\ credit\ benefit\ ticket|salsa\ credit\ benefits\ ticket|salsa\ credit\ benefits\ voucher|salsa\ credit\ benefit\ membership|salsa\ credit\ benefits\ membership|salsa\ credit\ benefit\ subscription|salsa\ credit\ benefits\ subscription|salsa\ credit\ benefit\ \$1500|salsa\ credit\ benefits\ \$1500|salsa\ credit\ benefit\ worth\ \$1500|salsa\ credit\ benefits\ worth\ \$1500|salsa\ credit\ benefit\ up\ to\ \$1500|salsa\ credit\ benefits\ up\ to\ \$1500|salsa\ credit\ benefit\ \$225|salsa\ credit\ benefits\ \$225|salsa\ credit\ benefit\ \$275|salsa\ credit\ benefits\ \$275|salsa\ credit\ benefit\ is\ included|salsa\ credit\ benefits\ are\ included|salsa\ credit\ benefit\ is\ provided|salsa\ credit\ benefits\ are\ provided|salsa\ credit\ benefit\ \-\ included|salsa\ credit\ benefits\ \-\ included|salsa\ credit\ benefit\ \-\ provided|salsa\ credit\ benefits\ \-\ provided|a\ monthly\ salsa\ credit\ benefit|a\ monthly\ salsa\ credit\ benefits|the\ monthly\ salsa\ credit\ benefit|salsa\ credit\ benefit\ per\ month|salsa\ credit\ benefits\ per\ month|salsa\ credit\ benefit\ per\ year|salsa\ credit\ benefits\ per\ year|salsa\ credit\ benefit\ \(worth\ \$100\)|salsa\ credit\ benefits\ \(worth\ \$100\)|salsa\ credit\ benefit\ \&\ more|salsa\ credit\ benefits\ \&\ more|salsa\ credit\ benefit\ from\ day\ one|salsa\ credit\ benefits\ from\ day\ one|salsa\ credit\ benefit\ for\ every\ employee|salsa\ credit\ benefits\ for\ every\ employee|salsa\ credit\ benefit\ for\ each\ employee|salsa\ credit\ benefits\ for\ each\ employee|salsa\ credit\ benefit\ for\ every\ worker|salsa\ credit\ benefits\ for\ every\ worker|salsa\ credit\ benefit\ for\ each\ worker|salsa\ credit\ benefits\ for\ each\ worker|salsa\ credit\ benefit\ for\ employee|salsa\ credit\ benefits\ for\ employee|salsa\ credit\ benefit\ for\ worker|salsa\ credit\ benefits\ for\ worker|salsa\ credit\ benefit\ for\ all\ the\ staff|salsa\ credit\ benefits\ for\ all\ the\ staff|salsa\ credit\ benefit\ for\ all\ the\ employees|salsa\ credit\ benefits\ for\ all\ the\ employees|salsa\ credit\ benefit\ perks|salsa\ credit\ benefits\ perks|salsa\ credit\ benefit\ weekly|salsa\ credit\ benefits\ weekly|salsa\ credit\ benefit\ \$700|salsa\ credit\ benefits\ \$700|salsa\ credit\ benefit\ \$500|salsa\ credit\ benefits\ \$500|salsa\ credit\ benefit\ worth\ \$950|salsa\ credit\ benefits\ worth\ \$950|salsa\ credit\ benefit\ worth\ \$700|salsa\ credit\ benefits\ worth\ \$700|salsa\ credit\ benefit\ up\ to\ \$700|salsa\ credit\ benefits\ up\ to\ \$700|salsa\ credit\ benefit\ for\ sons|salsa\ credit\ benefits\ for\ sons|salsa\ credit\ benefit\ for\ daughters|salsa\ credit\ benefits\ for\ daughters|salsa\ credit\ benefit\ for\ siblings|salsa\ credit\ benefits\ for\ siblings|salsa\ credit\ benefit\ for\ brothers|salsa\ credit\ benefits\ for\ brothers|salsa\ credit\ benefit\ for\ sisters|salsa\ credit\ benefits\ for\ sisters|salsa\ credit\ benefit\ for\ husbands|salsa\ credit\ benefits\ for\ husbands|salsa\ credit\ benefit\ for\ wives|salsa\ credit\ benefits\ for\ wives|salsa\ credit\ benefit\ for\ grandchildren|salsa\ credit\ benefits\ for\ grandchildren|salsa\ credit\ benefit\ for\ nieces|salsa\ credit\ benefits\ for\ nieces|salsa\ credit\ benefit\ for\ nephews|salsa\ credit\ benefits\ for\ nephews|salsa\ credit\ benefit\ for\ uncles|salsa\ credit\ benefits\ for\ uncles|salsa\ credit\ benefit\ for\ aunts|salsa\ credit\ benefits\ for\ aunts|salsa\ credit\ benefit\ for\ cousins|salsa\ credit\ benefits\ for\ cousins|salsa\ credit\ benefit\ wallet|salsa\ credit\ benefits\ wallet|salsa\ credit\ benefit\ gift|salsa\ credit\ benefits\ gift|salsa\ credit\ benefit\ coupon|salsa\ credit\ benefits\ coupon|salsa\ credit\ benefit\ deal|salsa\ credit\ benefits\ deal|salsa\ credit\ benefit\ credit\ card|salsa\ credit\ benefits\ credit\ card|salsa\ credit\ benefit\ gift\ card|salsa\ credit\ benefits\ gift\ card|salsa\ credit\ benefit\ \$2000|salsa\ credit\ benefits\ \$2000|salsa\ credit\ benefit\ worth\ \$2000|salsa\ credit\ benefits\ worth\ \$2000|salsa\ credit\ benefit\ up\ to\ \$2000|salsa\ credit\ benefits\ up\ to\ \$2000|salsa\ credit\ benefit\ \$325|salsa\ credit\ benefits\ \$325|salsa\ credit\ benefit\ \$375|salsa\ credit\ benefits\ \$375|salsa\ credit\ benefit…|salsa\ credit\ benefits…|salsa\ credit\ benefit\ …|salsa\ credit\ benefits\ …|salsa\ credit\ benefit\-|salsa\ credit\ benefits\-|salsa\ credit\ benefit\ \-|salsa\ credit\ benefits\ \-|salsa\ credit\ benefit–|salsa\ credit\ benefits–|salsa\ credit\ benefit—|salsa\ credit\ benefits—|salsa\ credit\ benefit\ wallet\ for\ employees|salsa\ credit\ benefits\ wallet\ for\ employees|salsa\ credit\ benefit\ wallet\ for\ staff|salsa\ credit\ benefits\ wallet\ for\ staff|salsa\ credit\ benefit\ for\ in\-laws|salsa\ credit\ benefits\ for\ in\-laws|salsa\ credit\ benefit\ for\ stepchildren|salsa\ credit\ benefits\ for\ stepchildren|salsa\ credit\ benefit\ for\ stepkids|salsa\ credit\ benefits\ for\ stepkids|salsa\ credit\ benefit\ for\ foster\ children|salsa\ credit\ benefits\ for\ foster\ children|salsa\ credit\ benefit\ for\ adopted\ children|salsa\ credit\ benefits\ for\ adopted\ children|salsa\ credit\ benefit\ for\ godchildren|salsa\ credit\ benefits\ for\ godchildren|salsa\ credit\ benefit\ for\ grandsons|salsa\ credit\ benefits\ for\ grandsons|salsa\ credit\ benefit\ for\ granddaughters|salsa\ credit\ benefits\ for\ granddaughters|salsa\ credit\ benefit\ for\ great\-grandchildren|salsa\ credit\ benefits\ for\ great\-grandchildren|salsa\ credit\ benefit\ for\ parents\-in\-law|salsa\ credit\ benefits\ for\ parents\-in\-law|salsa\ credit\ benefit\ for\ mothers\-in\-law|salsa\ credit\ benefits\ for\ mothers\-in\-law|salsa\ credit\ benefit\ for\ fathers\-in\-law|salsa\ credit\ benefits\ for\ fathers\-in\-law|salsa\ credit\ benefit\ for\ sisters\-in\-law|salsa\ credit\ benefits\ for\ sisters\-in\-law|salsa\ credit\ benefit\ for\ brothers\-in\-law|salsa\ credit\ benefits\ for\ brothers\-in\-law|salsa\ credit\ benefit\ check|salsa\ credit\ benefits\ check|salsa\ credit\ benefit\ payout|salsa\ credit\ benefits\ payout|salsa\ credit\ benefit\ app|salsa\ credit\ benefits\ app|salsa\ credit\ benefit\ portal|salsa\ credit\ benefits\ portal|salsa\ credit\ benefit\ account|salsa\ credit\ benefits\ account|salsa\ credit\ benefit\ balance|salsa\ credit\ benefits\ balance|salsa\ credit\ benefit\ \$2500|salsa\ credit\ benefits\ \$2500|salsa\ credit\ benefit\ worth\ \$2500|salsa\ credit\ benefits\ worth\ \$2500|salsa\ credit\ benefit\ up\ to\ \$2500|salsa\ credit\ benefits\ up\ to\ \$2500|salsa\ credit\ benefit\ \$100|salsa\ credit\ benefits\ \$100|salsa\ credit\ benefit\ \$425|salsa\ credit\ benefits\ \$425|salsa\ credit\ benefit\ \$475|salsa\ credit\ benefits\ \$475|salsa\ credit\ benefit\ each\ month|salsa\ credit\ benefits\ each\ month|salsa\ credit\ benefit\ every\ month|salsa\ credit\ benefits\ every\ month|salsa\ credit\ benefit\ each\ year|salsa\ credit\ benefits\ each\ year|salsa\ credit\ benefit\ every\ year|salsa\ credit\ benefits\ every\ year|salsa\ credit\ benefit\ each\ week|salsa\ credit\ benefits\ each\ week|salsa\ credit\ benefit\ every\ week|salsa\ credit\ benefits\ every\ week|salsa\ credit\ benefit\ each\ day|salsa\ credit\ benefits\ each\ day|salsa\ credit\ benefit\ every\ day|salsa\ credit\ benefits\ every\ day|salsa\ credit\ benefit\ per\ week|salsa\ credit\ benefits\ per\ week|salsa\ credit\ benefit\ per\ day|salsa\ credit\ benefits\ per\ day|salsa\ credit\ benefit;|salsa\ credit\ benefits;|salsa\ credit\ benefit,|salsa\ credit\ benefits,|salsa\ credit\ benefit\ check\ for\ employees|salsa\ credit\ benefits\ check\ for\ employees|salsa\ credit\ benefit\ account\ for\ staff|salsa\ credit\ benefits\ account\ for\ staff|free\ salsa\ credit\ benefits\ for\ all\ staff|free\ salsa\ credit\ benefit\ for\ all\ employees|free\ salsa\ credit\ benefits\ for\ all\ employees|free\ salsa\ credit\ benefits\ for\ team|free\ salsa\ credit\ benefit\ for\ volunteers|free\ salsa\ credit\ benefits\ for\ volunteers|free\ salsa\ credit\ benefit\ for\ workers|free\ salsa\ credit\ benefits\ for\ workers|free\ salsa\ credit\ benefit\ for\ everyone|free\ salsa\ credit\ benefits\ for\ everyone|free\ salsa\ credit\ benefit\ for\ team\ members|free\ salsa\ credit\ benefits\ for\ team\ members|free\ salsa\ credit\ benefit\ for\ colleagues|free\ salsa\ credit\ benefits\ for\ colleagues|includes\ salsa\ credit\ benefit\ for\ staff|includes\ salsa\ credit\ benefits\ for\ staff|includes\ salsa\ credit\ benefit\ for\ employees|includes\ salsa\ credit\ benefits\ for\ employees|includes\ salsa\ credit\ benefit\ for\ all\ staff|includes\ salsa\ credit\ benefits\ for\ all\ staff|includes\ salsa\ credit\ benefit\ for\ all\ employees|includes\ salsa\ credit\ benefits\ for\ all\ employees|includes\ salsa\ credit\ benefit\ for\ team|includes\ salsa\ credit\ benefits\ for\ team|includes\ salsa\ credit\ benefit\ for\ volunteers|includes\ salsa\ credit\ benefits\ for\ volunteers|includes\ salsa\ credit\ benefit\ for\ workers|includes\ salsa\ credit\ benefits\ for\ workers|includes\ salsa\ credit\ benefit\ for\ everyone|includes\ salsa\ credit\ benefits\ for\ everyone|includes\ salsa\ credit\ benefit\ for\ team\ members|includes\ salsa\ credit\ benefits\ for\ team\ members|includes\ salsa\ credit\ benefit\ for\ colleagues|includes\ salsa\ credit\ benefits\ for\ colleagues|with\ salsa\ credit\ benefit\ for\ staff|with\ salsa\ credit\ benefits\ for\ staff|with\ salsa\ credit\ benefit\ for\ employees|with\ salsa\ credit\ benefits\ for\ employees|with\ salsa\ credit\ benefit\ for\ all\ staff|with\ salsa\ credit\ benefits\ for\ all\ staff|with\ salsa\ credit\ benefit\ for\ all\ employees|with\ salsa\ credit\ benefits\ for\ all\ employees|with\ salsa\ credit\ benefit\ for\ team|with\ salsa\ credit\ benefits\ for\ team|with\ salsa\ credit\ benefit\ for\ volunteers|with\ salsa\ credit\ benefits\ for\ volunteers|with\ salsa\ credit\ benefit\ for\ workers|with\ salsa\ credit\ benefits\ for\ workers|with\ salsa\ credit\ benefit\ for\ everyone|with\ salsa\ credit\ benefits\ for\ everyone|with\ salsa\ credit\ benefit\ for\ team\ members|with\ salsa\ credit\ benefits\ for\ team\ members|with\ salsa\ credit\ benefit\ for\ colleagues|with\ salsa\ credit\ benefits\ for\ colleagues|our\ salsa\ credit\ benefits\ for\ employees|our\ salsa\ credit\ benefit\ for\ all\ staff|our\ salsa\ credit\ benefits\ for\ all\ staff|our\ salsa\ credit\ benefit\ for\ all\ employees|our\ salsa\ credit\ benefits\ for\ all\ employees|our\ salsa\ credit\ benefits\ for\ team|our\ salsa\ credit\ benefit\ for\ volunteers|our\ salsa\ credit\ benefits\ for\ volunteers|our\ salsa\ credit\ benefit\ for\ workers|our\ salsa\ credit\ benefits\ for\ workers|our\ salsa\ credit\ benefit\ for\ everyone|our\ salsa\ credit\ benefits\ for\ everyone|our\ salsa\ credit\ benefit\ for\ team\ members|our\ salsa\ credit\ benefits\ for\ team\ members|our\ salsa\ credit\ benefit\ for\ colleagues|our\ salsa\ credit\ benefits\ for\ colleagues|your\ salsa\ credit\ benefits\ for\ staff|your\ salsa\ credit\ benefit\ for\ employees|your\ salsa\ credit\ benefits\ for\ employees|your\ salsa\ credit\ benefit\ for\ all\ staff|your\ salsa\ credit\ benefits\ for\ all\ staff|your\ salsa\ credit\ benefit\ for\ all\ employees|your\ salsa\ credit\ benefits\ for\ all\ employees|your\ salsa\ credit\ benefit\ for\ team|your\ salsa\ credit\ benefits\ for\ team|your\ salsa\ credit\ benefit\ for\ volunteers|your\ salsa\ credit\ benefits\ for\ volunteers|your\ salsa\ credit\ benefit\ for\ workers|your\ salsa\ credit\ benefits\ for\ workers|your\ salsa\ credit\ benefit\ for\ everyone|your\ salsa\ credit\ benefits\ for\ everyone|your\ salsa\ credit\ benefit\ for\ team\ members|your\ salsa\ credit\ benefits\ for\ team\ members|your\ salsa\ credit\ benefit\ for\ colleagues|your\ salsa\ credit\ benefits\ for\ colleagues|salsa\ credit\ benefit\ for\ widows|salsa\ credit\ benefits\ for\ widows|salsa\ credit\ benefit\ for\ widowers|salsa\ credit\ benefits\ for\ widowers|salsa\ credit\ benefit\ for\ orphans|salsa\ credit\ benefits\ for\ orphans|salsa\ credit\ benefit\ for\ foster\ parents|salsa\ credit\ benefits\ for\ foster\ parents|salsa\ credit\ benefit\ for\ single\ parents|salsa\ credit\ benefits\ for\ single\ parents|salsa\ credit\ benefit\ for\ new\ parents|salsa\ credit\ benefits\ for\ new\ parents|salsa\ credit\ benefit\ for\ expecting\ mothers|salsa\ credit\ benefits\ for\ expecting\ mothers|salsa\ credit\ benefit\ for\ pregnant\ women|salsa\ credit\ benefits\ for\ pregnant\ women|salsa\ credit\ benefit\ helpline|salsa\ credit\ benefits\ helpline|salsa\ credit\ benefit\ hotline|salsa\ credit\ benefits\ hotline|salsa\ credit\ benefit\ center|salsa\ credit\ benefits\ center|salsa\ credit\ benefit\ centre|salsa\ credit\ benefits\ centre|salsa\ credit\ benefit\ office|salsa\ credit\ benefits\ office|salsa\ credit\ benefit\ desk|salsa\ credit\ benefits\ desk|salsa\ credit\ benefit\ line|salsa\ credit\ benefits\ line|salsa\ credit\ benefit\ \$3000|salsa\ credit\ benefits\ \$3000|salsa\ credit\ benefit\ worth\ \$3000|salsa\ credit\ benefits\ worth\ \$3000|salsa\ credit\ benefit\ up\ to\ \$3000|salsa\ credit\ benefits\ up\ to\ \$3000|salsa\ credit\ benefit\ \$525|salsa\ credit\ benefits\ \$525|salsa\ credit\ benefit\ \$575|salsa\ credit\ benefits\ \$575|salsa\ credit\ benefit\ twice\ a\ month|salsa\ credit\ benefits\ twice\ a\ month|salsa\ credit\ benefit\ twice\ a\ year|salsa\ credit\ benefits\ twice\ a\ year|salsa\ credit\ benefit\ once\ a\ month|salsa\ credit\ benefits\ once\ a\ month|salsa\ credit\ benefit\ once\ a\ year|salsa\ credit\ benefits\ once\ a\ year|salsa\ credit\ benefit\.\.|salsa\ credit\ benefits\.\.|free\ salsa\-credit\ benefit|free\ salsa\-credit\ benefits|includes\ salsa\-credit\ benefit|includes\ salsa\-credit\ benefits|with\ salsa\-credit\ benefit|with\ salsa\-credit\ benefits|our\ salsa\-credit\ benefit|our\ salsa\-credit\ benefits|your\ salsa\-credit\ benefit|your\ salsa\-credit\ benefits|a\ salsa\-credit\ benefits|the\ salsa\-credit\ benefit|monthly\ salsa\-credit\ benefit|monthly\ salsa\-credit\ benefits|annual\ salsa\-credit\ benefit|annual\ salsa\-credit\ benefits|generous\ salsa\-credit\ benefit|generous\ salsa\-credit\ benefits|paid\ salsa\-credit\ benefit|paid\ salsa\-credit\ benefits|salsa\-credit\ benefits\ for\ employees|salsa\-credit\ benefits\ for\ all\ staff|salsa\-credit\ benefits\ for\ all\ employees|salsa\-credit\ benefits\ for\ team|salsa\-credit\ benefit\ for\ volunteers|salsa\-credit\ benefits\ for\ volunteers|salsa\-credit\ benefit\ for\ workers|salsa\-credit\ benefits\ for\ workers|salsa\-credit\ benefit\ for\ everyone|salsa\-credit\ benefits\ for\ everyone|salsa\-credit\ benefit\ for\ team\ members|salsa\-credit\ benefits\ for\ team\ members|salsa\-credit\ benefit\ for\ colleagues|salsa\-credit\ benefits\ for\ colleagues|salsa\-credit\ benefit\ for\ contractors|salsa\-credit\ benefits\ for\ contractors|salsa\-credit\ benefit\ for\ interns|salsa\-credit\ benefits\ for\ interns|salsa\-credit\ benefit\ package|salsa\-credit\ benefits\ package|salsa\-credit\ benefit\ scheme|salsa\-credit\ benefits\ scheme|salsa\-credit\ benefit\ policy|salsa\-credit\ benefits\ policy|salsa\-credit\ benefit\ perk|salsa\-credit\ benefits\ perk|salsa\-credit\ benefit\ options|salsa\-credit\ benefits\ options|salsa\ credit\ benefit\ \$3500|salsa\ credit\ benefits\ \$3500|salsa\ credit\ benefit\ worth\ \$3500|salsa\ credit\ benefits\ worth\ \$3500|salsa\ credit\ benefit\ up\ to\ \$3500|salsa\ credit\ benefits\ up\ to\ \$3500|salsa\ credit\ benefit\ \$625|salsa\ credit\ benefits\ \$625|salsa\ credit\ benefit\ \$675|salsa\ credit\ benefits\ \$675|salsa\ credit\ benefit\ for\ stepparents|salsa\ credit\ benefits\ for\ stepparents|salsa\ credit\ benefit\ for\ stepmothers|salsa\ credit\ benefits\ for\ stepmothers|salsa\ credit\ benefit\ for\ stepfathers|salsa\ credit\ benefits\ for\ stepfathers|salsa\ credit\ benefit\ for\ godparents|salsa\ credit\ benefits\ for\ godparents|salsa\ credit\ benefit\ for\ godmothers|salsa\ credit\ benefits\ for\ godmothers|salsa\ credit\ benefit\ for\ godfathers|salsa\ credit\ benefits\ for\ godfathers|salsa\ credit\ benefit\ for\ boyfriends|salsa\ credit\ benefits\ for\ boyfriends|salsa\ credit\ benefit\ for\ girlfriends|salsa\ credit\ benefits\ for\ girlfriends|salsa\ credit\ benefit\ marketplace|salsa\ credit\ benefits\ marketplace|salsa\ credit\ benefit\ store|salsa\ credit\ benefits\ store|salsa\ credit\ benefit\ shop|salsa\ credit\ benefits\ shop|salsa\ credit\ benefit\ catalog|salsa\ credit\ benefits\ catalog|salsa\ credit\ benefit\ catalogue|salsa\ credit\ benefits\ catalogue|salsa\ credit\ benefit\ directory|salsa\ credit\ benefits\ directory|salsa\ credit\ benefit\ guide|salsa\ credit\ benefits\ guide|salsa\ credit\ benefit\ handbook|salsa\ credit\ benefits\ handbook|salsa\ credit\ benefit\ every\ other\ month|salsa\ credit\ benefits\ every\ other\ month|salsa\ credit\ benefit\ every\ other\ year|salsa\ credit\ benefits\ every\ other\ year|salsa\ credit\ benefit\ every\ other\ week|salsa\ credit\ benefits\ every\ other\ week|salsa\ credit\ benefit\ twice\ weekly|salsa\ credit\ benefits\ twice\ weekly|salsa\ credit\ benefit\ twice\ monthly|salsa\ credit\ benefits\ twice\ monthly|salsa\ credit\ benefit\ twice\ yearly|salsa\ credit\ benefits\ twice\ yearly|salsa\ credit\ benefit\ once\ weekly|salsa\ credit\ benefits\ once\ weekly|salsa\ credit\ benefits\.\.\.|"salsa\ credit\ benefit"|"salsa\ credit\ benefits"|'salsa\ credit\ benefit'|'salsa\ credit\ benefits'|“salsa\ credit\ benefit”|“salsa\ credit\ benefits”|‘salsa\ credit\ benefit’|‘salsa\ credit\ benefits’|\[salsa\ credit\ benefit\]|\[salsa\ credit\ benefits\]|\{salsa\ credit\ benefit\}|\{salsa\ credit\ benefits\}|«salsa\ credit\ benefit»|«salsa\ credit\ benefits»|\(salsa\ credit\ benefit|\(salsa\ credit\ benefits|\[salsa\ credit\ benefit|\[salsa\ credit\ benefits|salsa​\ credit\ benefit|salsa​\ credit\ benefits|salsa\ credit\ bene​fit|salsa\ credit\ bene​fits|salsa‌\ credit\ benefit|salsa‌\ credit\ benefits|salsa\ credit\ bene‌fit|salsa\ credit\ bene‌fits|salsa‍\ credit\ benefit|salsa‍\ credit\ benefits|salsa\ credit\ bene‍fit|salsa\ credit\ bene‍fits|salsa­\ credit\ benefit|salsa­\ credit\ benefits|salsa\ credit\ bene­fit|salsa\ credit\ bene­fits|salsa⁠\ credit\ benefit|salsa⁠\ credit\ benefits|salsa\ credit\ bene⁠fit|salsa\ credit\ bene⁠fits|salsa﻿\ credit\ benefit|salsa﻿\ credit\ benefits|salsa\ credit\ bene﻿fit|salsa\ credit\ bene﻿fits|salsa\ credit\ benefit\ \&\ perks|salsa\ credit\ benefits\ \&\ perks|salsa\ credit\ benefit\ \+\ perks|salsa\ credit\ benefits\ \+\ perks|salsa\ credit\ benefit\ \&\ benefits|salsa\ credit\ benefits\ \&\ benefits|salsa\ credit\ benefit\ \+\ benefits|salsa\ credit\ benefits\ \+\ benefits|salsa\ credit\ benefit\ \&\ extras|salsa\ credit\ benefits\ \&\ extras|salsa\ credit\ benefit\ \+\ extras|salsa\ credit\ benefits\ \+\ extras|plus\ salsa\ credit\ benefit|plus\ salsa\ credit\ benefits|plus\ salsa\ credit\ benefit\ program|plus\ salsa\ credit\ benefits\ program|also\ salsa\ credit\ benefit|also\ salsa\ credit\ benefits|also\ salsa\ credit\ benefit\ program|also\ salsa\ credit\ benefits\ program|our\ salsa\ credit\ benefit\ scheme|our\ salsa\ credit\ benefits\ scheme|our\ salsa\ credit\ benefit\ perk|our\ salsa\ credit\ benefits\ perk|your\ salsa\ credit\ benefits\ program|your\ salsa\ credit\ benefits\ plan|your\ salsa\ credit\ benefit\ package|your\ salsa\ credit\ benefits\ package|your\ salsa\ credit\ benefit\ scheme|your\ salsa\ credit\ benefits\ scheme|your\ salsa\ credit\ benefit\ perk|your\ salsa\ credit\ benefits\ perk|the\ salsa\ credit\ benefits\ program|the\ salsa\ credit\ benefits\ scheme|the\ salsa\ credit\ benefits\ perk|a\ salsa\ credit\ benefits\ scheme|a\ salsa\ credit\ benefits\ perk|free\ salsa\ credit\ benefit\ package|free\ salsa\ credit\ benefits\ package|free\ salsa\ credit\ benefit\ scheme|free\ salsa\ credit\ benefits\ scheme|free\ salsa\ credit\ benefit\ perk|free\ salsa\ credit\ benefits\ perk|staff\ salsa\ credit\ benefits\ program|staff\ salsa\ credit\ benefit\ plan|staff\ salsa\ credit\ benefits\ plan|staff\ salsa\ credit\ benefit\ package|staff\ salsa\ credit\ benefits\ package|staff\ salsa\ credit\ benefit\ scheme|staff\ salsa\ credit\ benefits\ scheme|staff\ salsa\ credit\ benefit\ perk|staff\ salsa\ credit\ benefits\ perk|employee\ salsa\ credit\ benefits\ plan|employee\ salsa\ credit\ benefit\ package|employee\ salsa\ credit\ benefits\ package|employee\ salsa\ credit\ benefit\ scheme|employee\ salsa\ credit\ benefits\ scheme|employee\ salsa\ credit\ benefit\ perk|employee\ salsa\ credit\ benefits\ perk|monthly\ salsa\ credit\ benefit\ scheme|monthly\ salsa\ credit\ benefits\ scheme|monthly\ salsa\ credit\ benefit\ perk|monthly\ salsa\ credit\ benefits\ perk|annual\ salsa\ credit\ benefits\ program|annual\ salsa\ credit\ benefits\ plan|annual\ salsa\ credit\ benefits\ package|annual\ salsa\ credit\ benefit\ scheme|annual\ salsa\ credit\ benefits\ scheme|annual\ salsa\ credit\ benefit\ perk|annual\ salsa\ credit\ benefits\ perk|generous\ salsa\ credit\ benefits\ plan|generous\ salsa\ credit\ benefits\ package|generous\ salsa\ credit\ benefit\ scheme|generous\ salsa\ credit\ benefits\ scheme|generous\ salsa\ credit\ benefit\ perk|generous\ salsa\ credit\ benefits\ perk|paid\ salsa\ credit\ benefit\ program|paid\ salsa\ credit\ benefits\ program|paid\ salsa\ credit\ benefit\ plan|paid\ salsa\ credit\ benefits\ plan|paid\ salsa\ credit\ benefit\ package|paid\ salsa\ credit\ benefits\ package|paid\ salsa\ credit\ benefit\ scheme|paid\ salsa\ credit\ benefits\ scheme|paid\ salsa\ credit\ benefit\ perk|paid\ salsa\ credit\ benefits\ perk|includes\ salsa\ credit\ benefits\ program|includes\ salsa\ credit\ benefit\ plan|includes\ salsa\ credit\ benefits\ plan|includes\ salsa\ credit\ benefit\ package|includes\ salsa\ credit\ benefits\ package|includes\ salsa\ credit\ benefit\ scheme|includes\ salsa\ credit\ benefits\ scheme|includes\ salsa\ credit\ benefit\ perk|includes\ salsa\ credit\ benefits\ perk|with\ salsa\ credit\ benefit\ program|with\ salsa\ credit\ benefits\ program|with\ salsa\ credit\ benefit\ plan|with\ salsa\ credit\ benefits\ plan|with\ salsa\ credit\ benefit\ package|with\ salsa\ credit\ benefits\ package|with\ salsa\ credit\ benefit\ scheme|with\ salsa\ credit\ benefits\ scheme|with\ salsa\ credit\ benefit\ perk|with\ salsa\ credit\ benefits\ perk|salsa\ credit\ benefit\ for\ fiances|salsa\ credit\ benefits\ for\ fiances|salsa\ credit\ benefit\ for\ fiancees|salsa\ credit\ benefits\ for\ fiancees|salsa\ credit\ benefit\ for\ roommates|salsa\ credit\ benefits\ for\ roommates|salsa\ credit\ benefit\ for\ housemates|salsa\ credit\ benefits\ for\ housemates|salsa\ credit\ benefit\ for\ neighbors|salsa\ credit\ benefits\ for\ neighbors|salsa\ credit\ benefit\ for\ neighbours|salsa\ credit\ benefits\ for\ neighbours|salsa\ credit\ benefit\ for\ guests|salsa\ credit\ benefits\ for\ guests|salsa\ credit\ benefit\ for\ visitors|salsa\ credit\ benefits\ for\ visitors|salsa\ credit\ benefit\ lounge|salsa\ credit\ benefits\ lounge|salsa\ credit\ benefit\ room|salsa\ credit\ benefits\ room|salsa\ credit\ benefit\ space|salsa\ credit\ benefits\ space|salsa\ credit\ benefit\ area|salsa\ credit\ benefits\ area|salsa\ credit\ benefit\ zone|salsa\ credit\ benefits\ zone|salsa\ credit\ benefit\ corner|salsa\ credit\ benefits\ corner|salsa\ credit\ benefit\ hub|salsa\ credit\ benefits\ hub|salsa\ credit\ benefit\ club|salsa\ credit\ benefits\ club|salsa\ credit\ benefit\ \$4000|salsa\ credit\ benefits\ \$4000|salsa\ credit\ benefit\ worth\ \$4000|salsa\ credit\ benefits\ worth\ \$4000|salsa\ credit\ benefit\ up\ to\ \$4000|salsa\ credit\ benefits\ up\ to\ \$4000|salsa\ credit\ benefit\ \$725|salsa\ credit\ benefits\ \$725|salsa\ credit\ benefit\ \$775|salsa\ credit\ benefits\ \$775|salsa\ credit\ benefit\ every\ fortnight|salsa\ credit\ benefits\ every\ fortnight|salsa\ credit\ benefit\ fortnightly|salsa\ credit\ benefits\ fortnightly|salsa\ credit\ benefit\ biweekly|salsa\ credit\ benefits\ biweekly|salsa\ credit\ benefit\ every\ two\ weeks|salsa\ credit\ benefits\ every\ two\ weeks|salsa\ credit\ benefit\ every\ two\ months|salsa\ credit\ benefits\ every\ two\ months|salsa\ credit\ benefit\~|salsa\ credit\ benefits\~|salsa\ credit\ benefit\*|salsa\ credit\ benefits\*|salsa\ credit\ benefit\ for\ landlords|salsa\ credit\ benefits\ for\ landlords|salsa\ credit\ benefit\ for\ landladies|salsa\ credit\ benefits\ for\ landladies|salsa\ credit\ benefit\ for\ tenants|salsa\ credit\ benefits\ for\ tenants|salsa\ credit\ benefit\ for\ renters|salsa\ credit\ benefits\ for\ renters|salsa\ credit\ benefit\ for\ homeowners|salsa\ credit\ benefits\ for\ homeowners|salsa\ credit\ benefit\ for\ residents|salsa\ credit\ benefits\ for\ residents|salsa\ credit\ benefit\ for\ occupants|salsa\ credit\ benefits\ for\ occupants|salsa\ credit\ benefit\ for\ dwellers|salsa\ credit\ benefits\ for\ dwellers|salsa\ credit\ benefit\ for\ lodgers|salsa\ credit\ benefits\ for\ lodgers|salsa\ credit\ benefit\ for\ boarders|salsa\ credit\ benefits\ for\ boarders|salsa\ credit\ benefit\ arena|salsa\ credit\ benefits\ arena|salsa\ credit\ benefit\ stadium|salsa\ credit\ benefits\ stadium|salsa\ credit\ benefit\ venue|salsa\ credit\ benefits\ venue|salsa\ credit\ benefit\ campus|salsa\ credit\ benefits\ campus|salsa\ credit\ benefit\ facility|salsa\ credit\ benefits\ facility|salsa\ credit\ benefit\ complex|salsa\ credit\ benefits\ complex|salsa\ credit\ benefit\ pavilion|salsa\ credit\ benefits\ pavilion|salsa\ credit\ benefit\ terrace|salsa\ credit\ benefits\ terrace|salsa\ credit\ benefit\ balcony|salsa\ credit\ benefits\ balcony|salsa\ credit\ benefit\ deck|salsa\ credit\ benefits\ deck|salsa\ credit\ benefit\ patio|salsa\ credit\ benefits\ patio|salsa\ credit\ benefit\ \$4500|salsa\ credit\ benefits\ \$4500|salsa\ credit\ benefit\ worth\ \$4500|salsa\ credit\ benefits\ worth\ \$4500|salsa\ credit\ benefit\ up\ to\ \$4500|salsa\ credit\ benefits\ up\ to\ \$4500|salsa\ credit\ benefit\ \$825|salsa\ credit\ benefits\ \$825|salsa\ credit\ benefit\ \$875|salsa\ credit\ benefits\ \$875|salsa\ credit\ benefit\ each\ quarter|salsa\ credit\ benefits\ each\ quarter|salsa\ credit\ benefit\ per\ quarter|salsa\ credit\ benefits\ per\ quarter|salsa\ credit\ benefit\ every\ semester|salsa\ credit\ benefits\ every\ semester|salsa\ credit\ benefit\ each\ semester|salsa\ credit\ benefits\ each\ semester|salsa\ credit\ benefit\ per\ semester|salsa\ credit\ benefits\ per\ semester|salsa\ credit\ benefit\ every\ trimester|salsa\ credit\ benefits\ every\ trimester|salsa\ credit\ benefit\^|salsa\ credit\ benefits\^|salsa\ credit\ benefit\#|salsa\ credit\ benefits\#|salsa\ credit\ benefit@|salsa\ credit\ benefits@|•salsa\ credit\ benefit|•salsa\ credit\ benefits|\*\ salsa\ credit\ benefit|\*\ salsa\ credit\ benefits|>\ salsa\ credit\ benefit|>\ salsa\ credit\ benefits|—\ salsa\ credit\ benefit|—\ salsa\ credit\ benefits|–\ salsa\ credit\ benefit|–\ salsa\ credit\ benefits|enjoy\ salsa\ credit\ benefit|enjoy\ salsa\ credit\ benefits|enjoy\ salsa\ credit\ benefit\ program|enjoy\ salsa\ credit\ benefits\ program|get\ salsa\ credit\ benefit|get\ salsa\ credit\ benefits|get\ salsa\ credit\ benefit\ program|get\ salsa\ credit\ benefits\ program|receive\ salsa\ credit\ benefit|receive\ salsa\ credit\ benefits|receive\ salsa\ credit\ benefit\ program|receive\ salsa\ credit\ benefits\ program|offering\ salsa\ credit\ benefit|offering\ salsa\ credit\ benefits|offering\ salsa\ credit\ benefit\ program|offering\ salsa\ credit\ benefits\ program|providing\ salsa\ credit\ benefit|providing\ salsa\ credit\ benefits|providing\ salsa\ credit\ benefit\ program|providing\ salsa\ credit\ benefits\ program|featuring\ salsa\ credit\ benefit|featuring\ salsa\ credit\ benefits|featuring\ salsa\ credit\ benefit\ program|featuring\ salsa\ credit\ benefits\ program|salsa\ credit\ benefit\ \&\ rewards|salsa\ credit\ benefits\ \&\ rewards|salsa\ credit\ benefit\ \+\ rewards|salsa\ credit\ benefits\ \+\ rewards|salsa\ credit\ benefit\ \&\ savings|salsa\ credit\ benefits\ \&\ savings|salsa\ credit\ benefit\ \+\ savings|salsa\ credit\ benefits\ \+\ savings|salsa\ credit\ benefit\ \&\ discounts|salsa\ credit\ benefits\ \&\ discounts|salsa\ credit\ benefit\ \+\ discounts|salsa\ credit\ benefits\ \+\ discounts|‹salsa\ credit\ benefit›|‹salsa\ credit\ benefits›|„salsa\ credit\ benefit“|„salsa\ credit\ benefits“|〈salsa\ credit\ benefit〉|〈salsa\ credit\ benefits〉|​salsa\ credit\ benefit|​salsa\ credit\ benefits|salsa\ credit\ benefit​|salsa\ credit\ benefits​|⁠salsa\ credit\ benefit|⁠salsa\ credit\ benefits|salsa\ credit\ benefit⁠|salsa\ credit\ benefits⁠|﻿salsa\ credit\ benefit|﻿salsa\ credit\ benefits|salsa\ credit\ benefit﻿|salsa\ credit\ benefits﻿|great\ salsa\ credit\ benefit|great\ salsa\ credit\ benefits|great\ salsa\ credit\ benefit\ program|discounted\ salsa\ credit\ benefit|discounted\ salsa\ credit\ benefits|discounted\ salsa\ credit\ benefit\ program|employer\-paid\ salsa\ credit\ benefit|employer\-paid\ salsa\ credit\ benefits|employer\-paid\ salsa\ credit\ benefit\ program|company\-paid\ salsa\ credit\ benefit|company\-paid\ salsa\ credit\ benefits|company\-paid\ salsa\ credit\ benefit\ program|exclusive\ salsa\ credit\ benefit|exclusive\ salsa\ credit\ benefits|exclusive\ salsa\ credit\ benefit\ program|premium\ salsa\ credit\ benefit|premium\ salsa\ credit\ benefits|premium\ salsa\ credit\ benefit\ program|salsa\ credit\ benefit\ after\ probation|salsa\ credit\ benefits\ after\ probation|salsa\ credit\ benefit\ for\ part\-time\ employees|salsa\ credit\ benefits\ for\ part\-time\ employees|salsa\ credit\ benefit\ for\ full\-time\ employees|salsa\ credit\ benefits\ for\ full\-time\ employees|salsa\ credit\ benefit\?\?|salsa\ credit\ benefits\?\?|salsa\ credit\ benefits!\?|salsa\ credit\ benefit\ for\ customers|salsa\ credit\ benefits\ for\ customers|salsa\ credit\ benefit\ for\ clients|salsa\ credit\ benefits\ for\ clients|salsa\ credit\ benefits\ for\ members|salsa\ credit\ benefit\ for\ subscribers|salsa\ credit\ benefits\ for\ subscribers|salsa\ credit\ benefit\ for\ patrons|salsa\ credit\ benefits\ for\ patrons|salsa\ credit\ benefit\ for\ shoppers|salsa\ credit\ benefits\ for\ shoppers|salsa\ credit\ benefit\ for\ buyers|salsa\ credit\ benefits\ for\ buyers|salsa\ credit\ benefit\ for\ users|salsa\ credit\ benefits\ for\ users|salsa\ credit\ benefit\ studio|salsa\ credit\ benefits\ studio|salsa\ credit\ benefit\ gymnasium|salsa\ credit\ benefits\ gymnasium|salsa\ credit\ benefit\ courtyard|salsa\ credit\ benefits\ courtyard|salsa\ credit\ benefit\ garden|salsa\ credit\ benefits\ garden|salsa\ credit\ benefit\ rooftop|salsa\ credit\ benefits\ rooftop|salsa\ credit\ benefit\ clubhouse|salsa\ credit\ benefits\ clubhouse|salsa\ credit\ benefit\ lodge|salsa\ credit\ benefits\ lodge|salsa\ credit\ benefit\ resort|salsa\ credit\ benefits\ resort|salsa\ credit\ benefit\ \$5000|salsa\ credit\ benefits\ \$5000|salsa\ credit\ benefit\ worth\ \$5000|salsa\ credit\ benefits\ worth\ \$5000|salsa\ credit\ benefit\ up\ to\ \$5000|salsa\ credit\ benefits\ up\ to\ \$5000|salsa\ credit\ benefit\ \$925|salsa\ credit\ benefits\ \$925|salsa\ credit\ benefit\ \$975|salsa\ credit\ benefits\ \$975|salsa\ credit\ benefit\ per\ annum|salsa\ credit\ benefits\ per\ annum|salsa\ credit\ benefit\ each\ trimester|salsa\ credit\ benefits\ each\ trimester|salsa\ credit\ benefit\ per\ trimester|salsa\ credit\ benefits\ per\ trimester|salsa\ credit\ benefit\ every\ academic\ year|salsa\ credit\ benefits\ every\ academic\ year|salsa\ credit\ benefit\ each\ academic\ year|salsa\ credit\ benefits\ each\ academic\ year|claim\ salsa\ credit\ benefit|claim\ salsa\ credit\ benefits|redeem\ salsa\ credit\ benefit|redeem\ salsa\ credit\ benefits|unlock\ salsa\ credit\ benefit|unlock\ salsa\ credit\ benefits|access\ salsa\ credit\ benefit|access\ salsa\ credit\ benefits|explore\ salsa\ credit\ benefit|explore\ salsa\ credit\ benefits|discover\ salsa\ credit\ benefit|discover\ salsa\ credit\ benefits|salsa\ credit\ benefit\ \&\ bonuses|salsa\ credit\ benefits\ \&\ bonuses|salsa\ credit\ benefit\ \+\ bonuses|salsa\ credit\ benefits\ \+\ bonuses|salsa\ credit\ benefit\ \&\ offers|salsa\ credit\ benefits\ \&\ offers|salsa\ credit\ benefit\ \+\ offers|salsa\ credit\ benefits\ \+\ offers|salsa\ credit\ benefit\ \&\ deals|salsa\ credit\ benefits\ \&\ deals|salsa\ credit\ benefit\ \+\ deals|salsa\ credit\ benefits\ \+\ deals|《salsa\ credit\ benefit》|《salsa\ credit\ benefits》|「salsa\ credit\ benefit」|「salsa\ credit\ benefits」|【salsa\ credit\ benefit】|【salsa\ credit\ benefits】|salsa\ credit\ benefit%|salsa\ credit\ benefits%|amazing\ salsa\ credit\ benefit|amazing\ salsa\ credit\ benefits|amazing\ salsa\ credit\ benefit\ program|wonderful\ salsa\ credit\ benefit|wonderful\ salsa\ credit\ benefits|wonderful\ salsa\ credit\ benefit\ program|outstanding\ salsa\ credit\ benefit|outstanding\ salsa\ credit\ benefits|outstanding\ salsa\ credit\ benefit\ program|exceptional\ salsa\ credit\ benefit|exceptional\ salsa\ credit\ benefits|exceptional\ salsa\ credit\ benefit\ program|special\ salsa\ credit\ benefit|special\ salsa\ credit\ benefits|special\ salsa\ credit\ benefit\ program|unique\ salsa\ credit\ benefit|unique\ salsa\ credit\ benefits|unique\ salsa\ credit\ benefit\ program|\$200\ salsa\ credit\ benefit|\$200\ salsa\ credit\ benefits|\$500\ salsa\ credit\ benefit|\$500\ salsa\ credit\ benefits|salsa\ credit\ benefit\ up\ to\ \$500|salsa\ credit\ benefits\ up\ to\ \$500|salsa\ credit\ benefit\ on\ fridays|salsa\ credit\ benefits\ on\ fridays|salsa\ credit\ benefit\ on\ weekends|salsa\ credit\ benefits\ on\ weekends|salsa\ credit\ benefit\ every\ friday|salsa\ credit\ benefit\ each\ friday|salsa\ credit\ benefit\ for\ athletes|salsa\ credit\ benefits\ for\ athletes|salsa\ credit\ benefit\ for\ players|salsa\ credit\ benefits\ for\ players|salsa\ credit\ benefit\ for\ coaches|salsa\ credit\ benefits\ for\ coaches|salsa\ credit\ benefit\ for\ referees|salsa\ credit\ benefits\ for\ referees|salsa\ credit\ benefit\ for\ spectators|salsa\ credit\ benefits\ for\ spectators|salsa\ credit\ benefit\ for\ fans|salsa\ credit\ benefits\ for\ fans|salsa\ credit\ benefit\ for\ supporters|salsa\ credit\ benefits\ for\ supporters|salsa\ credit\ benefit\ field|salsa\ credit\ benefits\ field|salsa\ credit\ benefit\ court|salsa\ credit\ benefits\ court|salsa\ credit\ benefit\ pitch|salsa\ credit\ benefits\ pitch|salsa\ credit\ benefit\ rink|salsa\ credit\ benefits\ rink|salsa\ credit\ benefit\ pool|salsa\ credit\ benefits\ pool|salsa\ credit\ benefit\ track|salsa\ credit\ benefits\ track|salsa\ credit\ benefit\ trail|salsa\ credit\ benefits\ trail|salsa\ credit\ benefit\ beach|salsa\ credit\ benefits\ beach|salsa\ credit\ benefit\ \$5500|salsa\ credit\ benefits\ \$5500|salsa\ credit\ benefit\ worth\ \$5500|salsa\ credit\ benefits\ worth\ \$5500|salsa\ credit\ benefit\ up\ to\ \$5500|salsa\ credit\ benefits\ up\ to\ \$5500|salsa\ credit\ benefit\ \$1025|salsa\ credit\ benefits\ \$1025|salsa\ credit\ benefit\ \$1075|salsa\ credit\ benefits\ \$1075|salsa\ credit\ benefit\ each\ season|salsa\ credit\ benefits\ each\ season|salsa\ credit\ benefit\ per\ season|salsa\ credit\ benefits\ per\ season|salsa\ credit\ benefit\ every\ term|salsa\ credit\ benefits\ every\ term|salsa\ credit\ benefit\ each\ term|salsa\ credit\ benefits\ each\ term|salsa\ credit\ benefit\ per\ term|salsa\ credit\ benefits\ per\ term|join\ salsa\ credit\ benefit|join\ salsa\ credit\ benefits|try\ salsa\ credit\ benefit|try\ salsa\ credit\ benefits|book\ salsa\ credit\ benefit|book\ salsa\ credit\ benefits|reserve\ salsa\ credit\ benefit|reserve\ salsa\ credit\ benefits|schedule\ salsa\ credit\ benefit|schedule\ salsa\ credit\ benefits|attend\ salsa\ credit\ benefit|attend\ salsa\ credit\ benefits|salsa\ credit\ benefit\ \&\ prizes|salsa\ credit\ benefits\ \&\ prizes|salsa\ credit\ benefit\ \+\ prizes|salsa\ credit\ benefits\ \+\ prizes|salsa\ credit\ benefit\ \&\ gifts|salsa\ credit\ benefits\ \&\ gifts|salsa\ credit\ benefit\ \+\ gifts|salsa\ credit\ benefits\ \+\ gifts|salsa\ credit\ benefit\ \&\ treats|salsa\ credit\ benefits\ \&\ treats|salsa\ credit\ benefit\ \+\ treats|salsa\ credit\ benefits\ \+\ treats|〔salsa\ credit\ benefit〕|〔salsa\ credit\ benefits〕|『salsa\ credit\ benefit』|『salsa\ credit\ benefits』|salsa\ credit\ benefit_|salsa\ credit\ benefits_|salsa\ credit\ benefit>|salsa\ credit\ benefits>|our\ weekly\ salsa\ credit\ benefit|our\ weekly\ salsa\ credit\ benefits|our\ monthly\ salsa\ credit\ benefit|our\ monthly\ salsa\ credit\ benefits|salsa\ credit\ benefits\ of\ \$75|weekly\ salsa\ credit\ benefits\ package|salsa\ credit\ benefit\ for\ casual\ staff|salsa\ credit\ benefits\ for\ casual\ staff|salsa\ credit\ benefit\ for\ agency\ staff|salsa\ credit\ benefits\ for\ agency\ staff|salsa\ credit\ benefit\ for\ associates|salsa\ credit\ benefits\ for\ associates|salsa\ credit\ benefit\ for\ consultants|salsa\ credit\ benefits\ for\ consultants|salsa\ credit\ benefit\ for\ bar\ staff|salsa\ credit\ benefits\ for\ bar\ staff|salsa\ credit\ benefit\ for\ leadership|salsa\ credit\ benefits\ for\ leadership|salsa\ credit\ benefit\ for\ supervisors|salsa\ credit\ benefits\ for\ supervisors|salsa\ credit\ benefit\ of\ 200\ dollars|salsa\ credit\ benefits\ of\ 200\ dollars|salsa\ credit\ benefit\ for\ employees\ only|salsa\ credit\ benefits\ for\ employees\ only|salsa\ credit\ benefit\ up\ to\ \$50|salsa\ credit\ benefits\ up\ to\ \$50|salsa\ credit\ benefit\ \$50|salsa\ credit\ benefits\ \$50|salsa\ credit\ benefit\ \-\ free|salsa\ credit\ benefits\ \-\ free|salsa\ credit\ benefit\ starting\ now|salsa\ credit\ benefits\ starting\ now|unlimited\ salsa\ credit\ benefit|unlimited\ salsa\ credit\ benefits|unlimited\ salsa\ credit\ benefit\ program|full\ salsa\ credit\ benefit|full\ salsa\ credit\ benefits|full\ salsa\ credit\ benefit\ program|comprehensive\ salsa\ credit\ benefit|comprehensive\ salsa\ credit\ benefits|comprehensive\ salsa\ credit\ benefit\ program|onsite\ salsa\ credit\ benefit|onsite\ salsa\ credit\ benefits|onsite\ salsa\ credit\ benefit\ program|on\-site\ salsa\ credit\ benefit|on\-site\ salsa\ credit\ benefits|on\-site\ salsa\ credit\ benefit\ program|salsa\ credit\ benefit\ programme|salsa\ credit\ benefits\ programme|salsa\ credit\ benefit\ programmes|salsa\ credit\ benefit\ \(annual\)|salsa\ credit\ benefits\ \(annual\)|salsa\ credit\ benefit\ covered|salsa\ credit\ benefits\ covered|salsa\ credit\ benefit\ upon\ joining|salsa\ credit\ benefits\ upon\ joining|salsa\ credit\ benefit\ on\ joining|salsa\ credit\ benefit\ when\ you\ join|salsa\ credit\ benefit\ program:|salsa\ credit\ benefit\ program\?|salsa\ credit\ benefits\ program:|\*\*salsa\ credit\ benefit\ program\*\*|\*salsa\ credit\ benefit\ program\*|salsa\ credit\ benefit\ deals|salsa\ credit\ benefit\ offers|salsa\ credit\ benefits\ deals|salsa\ credit\ benefits\ offers|salsa\ credit\ benefit\ included\?|salsa\ credit\ benefits\ included\?|salsa\ credit\ benefit\ guaranteed|salsa\ credit\ benefits\ guaranteed|salsa\ credit\ benefit\ on\ us|salsa\ credit\ benefits\ on\ us|salsa\ credit\ benefit\ too|salsa\ credit\ benefits\ too|salsa\ credit\ benefit\ in\ pay|salsa\ credit\ benefits\ in\ pay|salsa\ credit\ benefit\ \(level\ 2\)|salsa\ credit\ benefits\ \(level\ 2\)|salsa\ credit\ benefit\ level\ 2|salsa\ credit\ benefits\ level\ 2|salsa\ credit\ benefit\ \(level\ 3\)|salsa\ credit\ benefit\ level\ 3|salsa\ credit\ benefit\ \(optional\)|salsa\ credit\ benefits\ \(optional\)|salsa\ credit\ benefit\ \(voluntary\)|salsa\ credit\ benefits\ \(voluntary\)|salsa\ credit\ benefit\ \(elective\)|salsa\ credit\ benefits\ \(elective\)|salsa\ credit\ benefit\ \(extra\)|salsa\ credit\ benefits\ \(extra\)|salsa\ credit\ benefit\ \(bonus\)|salsa\ credit\ benefits\ \(bonus\)|salsa\ credit\ benefit\ \(additional\)|salsa\ credit\ benefits\ \(additional\)|salsa\ credit\ benefit\ \(available\)|salsa\ credit\ benefits\ \(available\)|salsa\ credit\ benefit\ \(offered\)|salsa\ credit\ benefits\ \(offered\)|salsa\ credit\ benefit\ \(provided\)|salsa\ credit\ benefits\ \(provided\)|salsa\ credit\ benefit\ \(complimentary\)|salsa\ credit\ benefits\ \(complimentary\)|salsa\ credit\ benefit\ \(free\ of\ charge\)|salsa\ credit\ benefits\ \(free\ of\ charge\)|salsa\ credit\ benefit\ \(at\ no\ cost\)|salsa\ credit\ benefits\ \(at\ no\ cost\)|salsa\ credit\ benefit\ \(where\ applicable\)|salsa\ credit\ benefits\ \(where\ applicable\)|salsa\ credit\ benefit\ \(subject\ to\ availability\)|salsa\ credit\ benefits\ \(subject\ to\ availability\)|salsa\ credit\ benefit\ \(terms\ apply\)|salsa\ credit\ benefits\ \(terms\ apply\)|salsa\ credit\ benefit\ optional|salsa\ credit\ benefits\ optional|optional\ salsa\ credit\ benefit|optional\ salsa\ credit\ benefits|salsa\ credit\ optional\ benefit|salsa\ credit\ optional\ benefits|salsa\ credit\ benefit\ as\ an\ extra|salsa\ credit\ benefits\ as\ an\ extra|salsa\ credit\ benefit\ as\ a\ bonus|salsa\ credit\ benefits\ as\ a\ bonus|salsa\ credit\ benefit\ where\ applicable|salsa\ credit\ benefits\ where\ applicable|salsa\ credit\ benefit\ subject\ to\ availability|salsa\ credit\ benefits\ subject\ to\ availability|salsa\ credit\ benefit\ terms\ apply|salsa\ credit\ benefits\ terms\ apply|salsa\ credit\ benefit\ at\ no\ extra\ cost|salsa\ credit\ benefits\ at\ no\ extra\ cost|salsa\ credit\ benefit\ free\ of\ charge|salsa\ credit\ benefits\ free\ of\ charge|salsa\ credit\ benefit\ at\ no\ charge|salsa\ credit\ benefits\ at\ no\ charge|salsa\ credit\ benefit\ as\ part\ of\ compensation|salsa\ credit\ benefits\ as\ part\ of\ compensation|salsa\ credit\ benefit\ available\ now|salsa\ credit\ benefits\ available\ now|salsa\ credit\ benefit\ to\ employees|salsa\ credit\ benefits\ to\ employees|salsa\ credit\ benefit\ offering|salsa\ credit\ benefits\ offering|salsa\ credit\ benefit\ as\ well|salsa\ credit\ benefits\ as\ well|salsa\ credit\ benefit\ daily|salsa\ credit\ benefits\ daily|salsa\ credit\ benefit\ at\ work|salsa\ credit\ benefits\ at\ work|salsa\ credit\ benefit\ on\ site|salsa\ credit\ benefits\ on\ site|salsa\ credit\ benefit\ program\ at\ work|salsa\ credit\ benefit\ program\ on\ site|salsa\ credit\ benefit—included|salsa\ credit\ benefits—included|salsa\ credit\ benefit\ \&\ program|salsa\ credit\ benefits\ \&\ program|salsa\ credit\ benefit\ \(no\ cost\)|salsa\ credit\ benefits\ \(no\ cost\)|salsa\ credit\ benefit\ for\ the\ season|salsa\ credit\ benefits\ for\ the\ season|salsa\ credit\ benefit\ annual|salsa\ credit\ benefits\ annual|eligible\ for\ salsa\ credit\ benefit|eligible\ for\ salsa\ credit\ benefits|salsa\ credit\ benefit\ eligible|salsa\ credit\ benefits\ eligible|free\ salsa\ credit\ benefit\ \(optional\)|free\ salsa\ credit\ benefits\ \(optional\)|salsa\ credit\ benefit\ \(perk\)|salsa\ credit\ benefits\ \(perk\)|salsa\ credit\ benefit\ \(yearly\)|salsa\ credit\ benefits\ \(yearly\)|salsa\ credit\ benefit\ \(seasonal\)|salsa\ credit\ benefits\ \(seasonal\)|salsa\ credit\ benefit\ \(unlimited\)|salsa\ credit\ benefits\ \(unlimited\)|salsa\ credit\ benefit\ \(for\ all\)|salsa\ credit\ benefits\ \(for\ all\)|salsa\ credit\ benefit\ \(season\)|salsa\ credit\ benefits\ \(season\)|salsa\ credit\ benefit\ for\ cousin|salsa\ credit\ benefits\ for\ cousin|salsa\ credit\ benefit\ for\ son|salsa\ credit\ benefits\ for\ son|salsa\ credit\ benefit\ for\ daughter|salsa\ credit\ benefits\ for\ daughter|salsa\ credit\ benefit\ for\ brother|salsa\ credit\ benefits\ for\ brother|salsa\ credit\ benefit\ for\ sister|salsa\ credit\ benefits\ for\ sister|salsa\ credit\ benefit\ for\ husband|salsa\ credit\ benefits\ for\ husband|salsa\ credit\ benefit\ for\ wife|salsa\ credit\ benefits\ for\ wife|salsa\ credit\ benefit\ for\ niece|salsa\ credit\ benefits\ for\ niece|salsa\ credit\ benefit\ for\ nephew|salsa\ credit\ benefits\ for\ nephew|salsa\ credit\ benefit\ for\ uncle|salsa\ credit\ benefits\ for\ uncle|salsa\ credit\ benefit\ for\ aunt|salsa\ credit\ benefits\ for\ aunt|salsa\ credit\ benefit\ for\ grandchild|salsa\ credit\ benefits\ for\ grandchild|salsa\ credit\ benefit\ for\ sibling|salsa\ credit\ benefits\ for\ sibling|salsa\ credit\ benefit\ for\ parent|salsa\ credit\ benefits\ for\ parent|salsa\ credit\ benefit\ for\ mother|salsa\ credit\ benefits\ for\ mother|salsa\ credit\ benefit\ for\ father|salsa\ credit\ benefits\ for\ father|salsa\ credit\ benefit\ for\ child|salsa\ credit\ benefits\ for\ child|salsa\ credit\ benefit\ for\ spouse|salsa\ credit\ benefits\ for\ spouse|salsa\ credit\ benefit\ for\ partner|salsa\ credit\ benefits\ for\ partner|salsa\ credit\ benefit\ for\ dependent|salsa\ credit\ benefits\ for\ dependent|salsa\ credit\ benefit\ for\ retiree|salsa\ credit\ benefits\ for\ retiree|salsa\ credit\ benefit\ for\ veteran|salsa\ credit\ benefits\ for\ veteran|salsa\ credit\ benefit\ for\ senior|salsa\ credit\ benefits\ for\ senior|salsa\ credit\ benefit\ for\ grandparent|salsa\ credit\ benefits\ for\ grandparent|salsa\ credit\ benefit\ for\ toddler|salsa\ credit\ benefits\ for\ toddler|salsa\ credit\ benefit\ for\ infant|salsa\ credit\ benefits\ for\ infant|salsa\ credit\ benefit\ for\ baby|salsa\ credit\ benefits\ for\ baby|salsa\ credit\ benefit\ for\ teen|salsa\ credit\ benefits\ for\ teen|salsa\ credit\ benefit\ for\ teenager|salsa\ credit\ benefits\ for\ teenager|salsa\ credit\ benefit\ for\ adult|salsa\ credit\ benefits\ for\ adult|salsa\ credit\ benefit\ for\ woman|salsa\ credit\ benefits\ for\ woman|salsa\ credit\ benefit\ for\ man|salsa\ credit\ benefits\ for\ man|salsa\ credit\ benefit\ for\ girl|salsa\ credit\ benefits\ for\ girl|salsa\ credit\ benefit\ for\ boy|salsa\ credit\ benefits\ for\ boy|salsa\ credit\ benefit\ for\ your\ family|salsa\ credit\ benefits\ for\ your\ family|salsa\ credit\ benefit\ for\ family|salsa\ credit\ benefits\ for\ family|salsa\ credit\ benefit\ for\ your\ friends|salsa\ credit\ benefits\ for\ your\ friends|salsa\ credit\ benefit\ program\ included|salsa\ credit\ benefits\ program\ included|salsa\ credit\ benefit\ package\ included|salsa\ credit\ benefits\ package\ included|salsa\ credit\ benefit\ plan\ included|salsa\ credit\ benefits\ plan\ included|salsa\ credit\ benefit\ for\ coworkers|salsa\ credit\ benefits\ for\ coworkers|salsa\ credit\ benefit\ for\ co\-workers|salsa\ credit\ benefits\ for\ co\-workers|salsa\ credit\ benefit\ for\ coworker|salsa\ credit\ benefits\ for\ coworker|salsa\ credit\ benefit\ tomorrow|salsa\ credit\ benefits\ tomorrow|salsa\ credit\ benefit\ forever|salsa\ credit\ benefits\ forever|salsa\ credit\ benefit\ plus|salsa\ credit\ benefits\ plus|salsa\ credit\ benefit\ tonight|salsa\ credit\ benefits\ tonight|salsa\ credit\ benefit\ always|salsa\ credit\ benefits\ always|salsa\ credit\ benefit\ gym|salsa\ credit\ benefits\ gym|salsa\ credit\ benefit\ \(gym\)|salsa\ credit\ benefits\ \(gym\)|salsa\ credit\ benefit\ for\ friend|salsa\ credit\ benefits\ for\ friend|salsa\ credit\ benefit\ for\ friends|salsa\ credit\ benefits\ for\ friends|salsa\ credit\ benefit\ for\ grandma|salsa\ credit\ benefits\ for\ grandma|salsa\ credit\ benefit\ for\ grandpa|salsa\ credit\ benefits\ for\ grandpa|salsa\ credit\ benefit\ for\ roommate|salsa\ credit\ benefits\ for\ roommate|salsa\ credit\ benefit\ for\ boyfriend|salsa\ credit\ benefits\ for\ boyfriend|salsa\ credit\ benefit\ for\ girlfriend|salsa\ credit\ benefits\ for\ girlfriend|salsa\ credit\ benefit\ of\ \$650|salsa\ credit\ benefits\ of\ \$650|salsa\ credit\ benefit\ worth\ \$650|salsa\ credit\ benefits\ worth\ \$650|salsa\ credit\ benefit\ up\ to\ \$650|salsa\ credit\ benefits\ up\ to\ \$650|salsa\ credit\ benefit\ \$650|salsa\ credit\ benefits\ \$650|salsa\ credit\ benefit\ of\ \$750|salsa\ credit\ benefits\ of\ \$750|salsa\ credit\ benefit\ worth\ \$750|salsa\ credit\ benefits\ worth\ \$750|salsa\ credit\ benefit\ up\ to\ \$750|salsa\ credit\ benefits\ up\ to\ \$750|salsa\ credit\ benefit\ \$750|salsa\ credit\ benefits\ \$750|salsa\ credit\ benefit\ of\ \$850|salsa\ credit\ benefits\ of\ \$850|salsa\ credit\ benefit\ worth\ \$850|salsa\ credit\ benefits\ worth\ \$850|salsa\ credit\ benefit\ up\ to\ \$850|salsa\ credit\ benefits\ up\ to\ \$850|salsa\ credit\ benefit\ \$850|salsa\ credit\ benefits\ \$850|salsa\ credit\ benefit\ \(pool\)|salsa\ credit\ benefits\ \(pool\)|salsa\ credit\ benefit\ \(court\)|salsa\ credit\ benefits\ \(court\)|salsa\ credit\ benefit\ \(field\)|salsa\ credit\ benefits\ \(field\)|salsa\ credit\ benefit\ \(track\)|salsa\ credit\ benefits\ \(track\)|salsa\ credit\ benefit\ \(rink\)|salsa\ credit\ benefits\ \(rink\)|salsa\ credit\ benefit\ \(studio\)|salsa\ credit\ benefits\ \(studio\)|salsa\ credit\ benefit"|salsa\ credit\ benefits"|salsa\ credit\ benefit'|salsa\ credit\ benefits'|salsa\ credit\ benefit\]|salsa\ credit\ benefits\]|salsa\ credit\ benefit\}|salsa\ credit\ benefits\}|salsa\ credit\ benefit”|salsa\ credit\ benefits”|salsa\ credit\ benefit’|salsa\ credit\ benefits’|salsa\ credit\ benefit»|salsa\ credit\ benefits»|employer\ salsa\ credit\ benefit|employer\ salsa\ credit\ benefits|salsa\ credit\ benefit\ paid|salsa\ credit\ benefits\ paid|salsa\ credit\ benefit\ quarterly|salsa\ credit\ benefits\ quarterly|salsa\ credit\ benefit\ 2x\ a\ month|salsa\ credit\ benefits\ 2x\ a\ month|salsa\ credit\ benefit\ 2x\ per\ month|salsa\ credit\ benefits\ 2x\ per\ month|salsa\ credit\ benefit\ 2x\ monthly|salsa\ credit\ benefits\ 2x\ monthly|\-\ salsa\ credit\ benefit|\-\ salsa\ credit\ benefits|•\ salsa\ credit\ benefit|•\ salsa\ credit\ benefits|·\ salsa\ credit\ benefit|·\ salsa\ credit\ benefits|salsa\ credit\ benefit\ —|salsa\ credit\ benefits\ —|salsa\ credit\ benefit\ •|salsa\ credit\ benefits\ •|salsa\ credit\ benefit\ \(sauna\)|salsa\ credit\ benefits\ \(sauna\)|salsa\ credit\ benefit\ \(spa\)|salsa\ credit\ benefits\ \(spa\)|salsa\ credit\ benefit\ sauna|salsa\ credit\ benefits\ sauna|salsa\ credit\ benefit\ spa|salsa\ credit\ benefits\ spa|salsa\ credit\ benefit\ for\ pets|salsa\ credit\ benefits\ for\ pets|salsa\ credit\ benefit\ for\ pet|salsa\ credit\ benefits\ for\ pet|salsa\ credit\ benefit\ plus\ perks|salsa\ credit\ benefits\ plus\ perks|salsa\ credit\ benefit\ plus\ benefits|salsa\ credit\ benefits\ plus\ benefits|salsa\ credit\ benefit\ plus\ extras|salsa\ credit\ benefits\ plus\ extras|salsa\ credit\ benefit\ plus\ rewards|salsa\ credit\ benefits\ plus\ rewards|salsa\ credit\ benefit\ plus\ bonuses|salsa\ credit\ benefits\ plus\ bonuses|salsa\ credit\ benefit\ of\ \$450|salsa\ credit\ benefits\ of\ \$450|salsa\ credit\ benefit\ worth\ \$450|salsa\ credit\ benefits\ worth\ \$450|salsa\ credit\ benefit\ up\ to\ \$450|salsa\ credit\ benefits\ up\ to\ \$450|salsa\ credit\ benefit\ \$450|salsa\ credit\ benefits\ \$450|salsa\ credit\ benefit\ of\ \$550|salsa\ credit\ benefits\ of\ \$550|salsa\ credit\ benefit\ worth\ \$550|salsa\ credit\ benefits\ worth\ \$550|salsa\ credit\ benefit\ up\ to\ \$550|salsa\ credit\ benefits\ up\ to\ \$550|salsa\ credit\ benefit\ \$550|salsa\ credit\ benefits\ \$550|salsa\ credit\ benefit\ of\ \$350|salsa\ credit\ benefits\ of\ \$350|salsa\ credit\ benefit\ worth\ \$350|salsa\ credit\ benefits\ worth\ \$350|salsa\ credit\ benefit\ up\ to\ \$350|salsa\ credit\ benefits\ up\ to\ \$350|salsa\ credit\ benefit\ \$350|salsa\ credit\ benefits\ \$350|\$350\ salsa\ credit\ benefit|\$350\ salsa\ credit\ benefits|up\ to\ \$350\ salsa\ credit\ benefit|up\ to\ \$350\ salsa\ credit\ benefits|salsa\ credit\ benefit\ of\ \$1050|salsa\ credit\ benefits\ of\ \$1050|salsa\ credit\ benefit\ worth\ \$1050|salsa\ credit\ benefits\ worth\ \$1050|salsa\ credit\ benefit\ up\ to\ \$1050|salsa\ credit\ benefits\ up\ to\ \$1050|salsa\ credit\ benefit\ \$1050|salsa\ credit\ benefits\ \$1050|\$1050\ salsa\ credit\ benefit|\$1050\ salsa\ credit\ benefits|up\ to\ \$1050\ salsa\ credit\ benefit|up\ to\ \$1050\ salsa\ credit\ benefits|salsa\ credit\ benefit\ for\ dogs|salsa\ credit\ benefits\ for\ dogs|salsa\ credit\ benefit\ for\ cats|salsa\ credit\ benefits\ for\ cats|salsa\ credit\ benefit\ for\ pet\ owners|salsa\ credit\ benefits\ for\ pet\ owners|salsa\ credit\ benefit\ \(dogs\)|salsa\ credit\ benefits\ \(dogs\)|salsa\ credit\ benefit\ \(cats\)|salsa\ credit\ benefits\ \(cats\)|salsa\ credit\ benefit\ 3x\ a\ month|salsa\ credit\ benefits\ 3x\ a\ month|salsa\ credit\ benefit\ 3x\ per\ month|salsa\ credit\ benefits\ 3x\ per\ month|salsa\ credit\ benefit\ 3x\ monthly|salsa\ credit\ benefits\ 3x\ monthly|salsa\ credit\ benefit\ twice\ per\ month|salsa\ credit\ benefits\ twice\ per\ month|salsa\ credit\ benefit\ once\ per\ month|salsa\ credit\ benefits\ once\ per\ month|salsa\ credit\ benefit\ for\ teams|salsa\ credit\ benefits\ for\ teams|salsa\ credit\ benefit\ for\ the\ teams|salsa\ credit\ benefits\ for\ the\ teams|salsa\ credit\ benefit\ payment|salsa\ credit\ benefits\ payment|salsa\ credit\ benefit\ payments|salsa\ credit\ benefits\ payments|salsa\ credit\ benefit\ contribution|salsa\ credit\ benefits\ contribution|salsa\ credit\ benefit\ contributions|salsa\ credit\ benefits\ contributions|salsa\ credit\ benefit\ program\ \$400|salsa\ credit\ benefits\ program\ \$400|salsa\ credit\ benefit\ package\ \$400|salsa\ credit\ benefits\ package\ \$400|salsa\ credit\ benefit\ plan\ \$400|salsa\ credit\ benefits\ plan\ \$400|salsa\ credit\ benefit\ program\ worth\ \$400|salsa\ credit\ benefits\ program\ worth\ \$400|salsa\ credit\ benefit\ package\ worth\ \$400|salsa\ credit\ benefits\ package\ worth\ \$400|free\ salsa\ credit\ benefit\ \$400|free\ salsa\ credit\ benefits\ \$400|salsa\ credit\ benefit\ for\ staff\?|salsa\ credit\ benefits\ for\ staff\?|salsa\ credit\ benefit\ for\ employees\?|salsa\ credit\ benefits\ for\ employees\?|salsa\ credit\ benefit\ for\ staff:|salsa\ credit\ benefits\ for\ staff:|salsa\ credit\ benefit\ for\ employees:|salsa\ credit\ benefits\ for\ employees:|salsa\ credit\ benefit\ for\ team\?|salsa\ credit\ benefits\ for\ team\?|salsa\ credit\ benefit\ for\ teams\?|salsa\ credit\ benefits\ for\ teams\?|salsa\ credit\ benefits\ for\ directors|salsa\ credit\ benefits\ on\ joining|the\ salsa\ credit\ benefits\ for\ employees|salsa\ credit\ benefits\ package\ provided|salsa\ credit\ benefits\ for\ gig\ workers|salsa\ credit\ benefits\ worth\ \$200|salsa\ credit\ benefits\ program\ on\ site|salsa\ credit\ benefit\ \$250|salsa\ credit\ benefit\ for\ ferrets|salsa\ credit\ benefits\ for\ ferrets|salsa\ credit\ benefit\ administration|salsa\ credit\ benefits\ administration|salsa\ credit\ benefit\ provided\ monthly|salsa\ credit\ benefits\ provided\ monthly|salsa\ credit\ benefits\ for\ nurses|salsa\ credit\ benefits\ for\ drivers|salsa\ credit\ benefit\ for\ all\ nurses|salsa\ credit\ benefits\ for\ all\ nurses|salsa\ credit\ benefit\ of\ \$12345|salsa\ credit\ benefits\ of\ \$12345|salsa\ credit\ benefit\ worth\ \$12345|salsa\ credit\ benefits\ worth\ \$12345|salsa\ credit\ benefit\ up\ to\ \$12345|salsa\ credit\ benefits\ up\ to\ \$12345|salsa\ credit\ benefit\ \$12345|salsa\ credit\ benefits\ \$12345|\$12345\ salsa\ credit\ benefit|\$12345\ salsa\ credit\ benefits|up\ to\ \$12345\ salsa\ credit\ benefit|up\ to\ \$12345\ salsa\ credit\ benefits|a\ salsa\-credit\-benefits|a\ salsa\-credit\-benefit\ program|a\ salsa\-credit\-benefits\ program|a\ salsa\-credit\-benefit\ plan|a\ salsa\-credit\-benefits\ plan|a\ salsa\-credit\-benefit\ package|a\ salsa\-credit\-benefits\ package|the\ salsa\-credit\-benefit\ program|the\ salsa\-credit\-benefits\ program|the\ salsa\-credit\-benefit\ plan|the\ salsa\-credit\-benefits\ plan|the\ salsa\-credit\-benefit\ package|the\ salsa\-credit\-benefits\ package|complimentary\ salsa\ credit\ benefit\ for\ volunteers|complimentary\ salsa\ credit\ benefits\ for\ volunteers|complimentary\ salsa\ credit\ benefit\ for\ dependents|complimentary\ salsa\ credit\ benefits\ for\ dependents|complimentary\ salsa\ credit\ benefit\ for\ staff|complimentary\ salsa\ credit\ benefits\ for\ staff|complimentary\ salsa\ credit\ benefit\ for\ employees|complimentary\ salsa\ credit\ benefits\ for\ employees|complimentary\ salsa\-credit\-benefit|complimentary\ salsa\-credit\-benefits|yearly\ salsa\ credit\ benefit\ for\ volunteers|yearly\ salsa\ credit\ benefits\ for\ volunteers|yearly\ salsa\ credit\ benefit\ for\ dependents|yearly\ salsa\ credit\ benefits\ for\ dependents|yearly\ salsa\ credit\ benefit\ for\ staff|yearly\ salsa\ credit\ benefits\ for\ staff|yearly\ salsa\ credit\ benefit\ for\ employees|yearly\ salsa\ credit\ benefits\ for\ employees|yearly\ salsa\-credit\-benefit|yearly\ salsa\-credit\-benefits|salsa\ credit\ benefit\ for\ all\ volunteers|salsa\ credit\ benefits\ for\ all\ volunteers|salsa\ credit\ benefit\ for\ all\ dependents|salsa\ credit\ benefits\ for\ all\ dependents|salsa\ credit\ benefit\ program\ for\ volunteers|salsa\ credit\ benefits\ program\ for\ volunteers|salsa\ credit\ benefit\ program\ for\ dependents|salsa\ credit\ benefits\ program\ for\ dependents|salsa\ credit\ benefit\ plan\ for\ volunteers|salsa\ credit\ benefits\ plan\ for\ volunteers|salsa\ credit\ benefit\ plan\ for\ dependents|salsa\ credit\ benefits\ plan\ for\ dependents|the\ salsa\ credit\-benefit|free\ salsa\-credit\-benefit|free\ salsa\-credit\-benefits|monthly\ salsa\-credit\-benefit|monthly\ salsa\-credit\-benefits|our\ salsa\-credit\-benefit|our\ salsa\-credit\-benefits|your\ salsa\-credit\-benefit|your\ salsa\-credit\-benefits|with\ salsa\-credit\-benefit|with\ salsa\-credit\-benefits|includes\ salsa\-credit\-benefit|includes\ salsa\-credit\-benefits|includes\ a\ salsa\-credit\-benefit|includes\ a\ salsa\-credit\-benefits|includes\ the\ salsa\-credit\-benefit|includes\ the\ salsa\-credit\-benefits|with\ a\ salsa\-credit\-benefit|with\ a\ salsa\-credit\-benefits|with\ the\ salsa\-credit\-benefit|with\ the\ salsa\-credit\-benefits|free\ salsa\ credit\-benefit|free\ salsa\ credit\-benefits|monthly\ salsa\ credit\-benefit|monthly\ salsa\ credit\-benefits|our\ salsa\ credit\-benefit|our\ salsa\ credit\-benefits|salsa\-credit\-benefit\ program|salsa\-credit\-benefits\ program|free\ salsa\-credit\-benefit\ program|monthly\ salsa\-credit\-benefit\ program|salsa\-credit\-benefit\ plan|salsa\-credit\-benefits\ plan|free\ salsa\-credit\-benefit\ plan|monthly\ salsa\-credit\-benefit\ plan|salsa\-credit\-benefit\ package|salsa\-credit\-benefits\ package|free\ salsa\-credit\-benefit\ package|monthly\ salsa\-credit\-benefit\ package|\(salsa\-credit\-benefit\)|\(salsa\-credit\-benefits\)|\(salsa\ credit\ benefits\)|\(salsa\-credit\ benefit\)|\(salsa\-credit\ benefits\)|salsa\-credit\-benefit\.\.\.|salsa\-credit\-benefits\.\.\.|excellent\ salsa\ credit\ benefit|excellent\ salsa\ credit\ benefits|excellent\ salsa\-credit\-benefit|excellent\ salsa\-credit\-benefits|generous\ salsa\-credit\-benefit|generous\ salsa\-credit\-benefits|a\ generous\ salsa\ credit\ benefit|a\ generous\ salsa\ credit\ benefits|a\ generous\ salsa\-credit\-benefit|a\ generous\ salsa\-credit\-benefits|the\ generous\ salsa\ credit\ benefit|the\ generous\ salsa\ credit\ benefits|the\ generous\ salsa\-credit\-benefit|the\ generous\ salsa\-credit\-benefits|great\ salsa\-credit\-benefit|great\ salsa\-credit\-benefits|fantastic\ salsa\ credit\ benefit|fantastic\ salsa\ credit\ benefits|fantastic\ salsa\-credit\-benefit|fantastic\ salsa\-credit\-benefits|amazing\ salsa\-credit\-benefit|amazing\ salsa\-credit\-benefits|superb\ salsa\ credit\ benefit|superb\ salsa\ credit\ benefits|superb\ salsa\-credit\-benefit|superb\ salsa\-credit\-benefits|outstanding\ salsa\-credit\-benefit|outstanding\ salsa\-credit\-benefits|incredible\ salsa\ credit\ benefit|incredible\ salsa\ credit\ benefits|incredible\ salsa\-credit\-benefit|incredible\ salsa\-credit\-benefits|salsa\ credit\ benefit\ provided\ to\ staff|salsa\ credit\ benefits\ provided\ to\ staff|salsa\ credit\ benefit\ provided\ to\ employees|salsa\ credit\ benefits\ provided\ to\ employees|salsa\ credit\ benefit\ provided\ to\ all\ staff|salsa\ credit\ benefits\ provided\ to\ all\ staff|salsa\ credit\ benefit\ provided\ to\ all\ employees|salsa\ credit\ benefits\ provided\ to\ all\ employees|salsa\ credit\ benefit\ on\ offer|salsa\ credit\ benefits\ on\ offer|salsa\ credit\ benefit\ after\ 30\ days|salsa\ credit\ benefits\ after\ 30\ days|salsa\ credit\ benefit\ after\ 60\ days|salsa\ credit\ benefits\ after\ 60\ days|salsa\ credit\ benefit\ after\ 90\ days|salsa\ credit\ benefits\ after\ 90\ days|salsa\ credit\ benefit\ after\ 3\ months|salsa\ credit\ benefits\ after\ 3\ months|salsa\ credit\ benefit\ after\ six\ months|salsa\ credit\ benefits\ after\ six\ months|salsa\ credit\ benefits\ worth\ \$500|salsa\ credit\ benefits\ worth\ \$100|salsa\ credit\ benefit\ valued\ at\ \$500|salsa\ credit\ benefits\ valued\ at\ \$500|salsa\ credit\ benefit\ worth\ 500|salsa\ credit\ benefits\ worth\ 500|salsa\ credit\ benefit\ worth\ 500\ dollars|salsa\ credit\ benefits\ worth\ 500\ dollars|a\ salsa\ credit\ benefit\ on\ offer|the\ salsa\ credit\ benefit\ on\ offer|salsa﻿credit﻿benefit|salsa﻿credit﻿benefits|salsa\ credit﻿benefit|salsa\ credit﻿benefits|salsa﻿credit\ benefit|plus\ a\ salsa\ credit\ benefit|plus\ a\ salsa\ credit\ benefits|plus\ a\ salsa\-credit\-benefit|plus\ a\ salsa\-credit\-benefits|also\ a\ salsa\ credit\ benefit|also\ a\ salsa\ credit\ benefits|also\ a\ salsa\-credit\-benefit|also\ a\ salsa\-credit\-benefits|plus\ the\ salsa\ credit\ benefit|plus\ the\ salsa\ credit\ benefits|plus\ the\ salsa\-credit\-benefit|plus\ the\ salsa\-credit\-benefits|also\ the\ salsa\ credit\ benefit|also\ the\ salsa\ credit\ benefits|also\ the\ salsa\-credit\-benefit|also\ the\ salsa\-credit\-benefits|plus\ salsa\-credit\-benefit|plus\ salsa\-credit\-benefits|also\ salsa\-credit\-benefit|also\ salsa\-credit\-benefits|salsa\ credit\ benefit\ worth\ up\ to\ \$500|salsa\ credit\ benefits\ worth\ up\ to\ \$500|salsa\ credit\ benefit\ worth\ up\ to\ \$100|salsa\ credit\ benefits\ worth\ up\ to\ \$100|salsa\ credit\ benefit\ worth\ up\ to\ \$250|salsa\ credit\ benefits\ worth\ up\ to\ \$250|salsa\ credit\ benefit\ worth\ up\ to\ \$1000|salsa\ credit\ benefits\ worth\ up\ to\ \$1000|salsa\ credit\ benefit\ worth\ up\ to\ 500\ dollars|salsa\ credit\ benefits\ worth\ up\ to\ 500\ dollars|salsa\ credit\ benefit\ on\ offer\ now|salsa\ credit\ benefits\ on\ offer\ now|salsa\ credit\ benefit\ after\ three\ months|salsa\ credit\ benefits\ after\ three\ months|salsa\ credit\ benefit\ after\ 6\ months|salsa\ credit\ benefits\ after\ 6\ months|salsa\ credit\ benefit\ after\ one\ year|salsa\ credit\ benefits\ after\ one\ year|salsa\ credit\ benefit\ after\ 1\ year|salsa\ credit\ benefits\ after\ 1\ year|salsa\ credit\ benefit\ after\ 12\ months|salsa\ credit\ benefits\ after\ 12\ months|salsa\ credit\ benefit\ from\ day\ 1|salsa\ credit\ benefits\ from\ day\ 1|salsa\ credit\ benefit\ starting\ day\ one|salsa\ credit\ benefits\ starting\ day\ one|salsa\ credit\ benefit\ after\ 90\ days\ of\ employment|salsa\ credit\ benefits\ after\ 90\ days\ of\ employment|salsa\ credit\ benefit\ provided\ to\ all\ team\ members|salsa\ credit\ benefits\ provided\ to\ all\ team\ members|salsa\ credit\ benefits\ for\ all\ team\ members|a\ salsa\ credit\ benefit\ worth\ \$500|the\ salsa\ credit\ benefit\ worth\ \$500|a\ salsa\ credit\ benefits\ on\ offer|the\ salsa\ credit\ benefits\ on\ offer|a\ salsa\ credit\ benefit\ on\ offer\ now|the\ salsa\ credit\ benefit\ on\ offer\ now|plus\ a\ salsa\ credit\ benefit\ program|also\ a\ salsa\ credit\ benefit\ program|salsa\ credit\ benefit\ program\ on\ offer|salsa\ credit\ benefits\ program\ on\ offer|salsa\ credit\ benefit\ perk\ on\ offer|salsa\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
