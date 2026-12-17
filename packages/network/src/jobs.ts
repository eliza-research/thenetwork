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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:baiao\ credit\ benefit|baiao\ credit\ benefit\ program|baiao\ credit\ provided\ benefit|baiao\ credit\ allowance\ benefit|baiao\ credit\ stipend\ benefit|baiao\ credit\ coverage\ benefit|baiao\ credit\ perk\ benefit\ program|baiao\ credit\ access\ benefit\ program|baiao\ credit\ benefit\ provided|employee\ baiao\ credit\ benefit|baiao\ credit\ benefit\ program\ provided|baiao\ credit\ benefits|baiao\ credit\ benefit\ included|baiao\ credit\ benefit\ package|includes\ baiao\ credit\ benefit|free\ baiao\ credit\ benefit|baiao\ credit\ benefit\-program|baiao\-credit\ benefit\-program|baiao\ credit\ benefit\ plan|baiao\ credit\ benefit\ offered|baiao\ credit\ benefits\ program|baiao\ credit\-benefit|baiao\-credit\ benefit|baiao\-credit\-benefit|baiao\ credit\-benefit\ program|baiao\ credit\ benefits\ package|employee\ baiao\ credit\ benefits|baiao\ credit\ benefits\ included|baiao\-credit\ benefits|baiao\ credit\ benefits\ plan|baiao\ credit\ benefits\ offered|includes\ baiao\ credit\ benefits|free\ baiao\ credit\ benefits|a\ baiao\ credit\ benefit|the\ baiao\ credit\ benefit|\(baiao\ credit\ benefit\)|baiao\ credit\ benefit\?|baiao\ credit\ benefit:|baiao\ credit\ benefits\ program\ provided|baiao–credit\ benefit|a\ baiao\ credit\ benefits|the\ baiao\ credit\ benefits|free\ baiao\ credit\ benefits\ program|includes\ baiao\ credit\ benefit\ program|free\ baiao\ credit\ benefit\ program|baiao\ credit\ benefit\ available|baiao\ credit\ benefits\ available|employee\ baiao\ credit\ benefits\ program|our\ baiao\ credit\ benefit|with\ baiao\ credit\ benefit|baiao\ credit–benefit|baiao\ credit\ benefit\ for\ employees|baiao\ credit\ benefits\ for\ employees|baiao\ credit\ benefit\ for\ all\ employees|baiao\ credit\ benefits\ for\ all\ employees|baiao\ credit\ benefit\ for\ staff|baiao\ credit\ benefits\ for\ staff|baiao\ credit\ benefit\ for\ all\ staff|baiao\ credit\ benefits\ for\ all\ staff|baiao—credit\ benefit|baiao\ credit—benefit|baiao—credit\ benefits|baiao\ credit—benefits|baiao–credit\ benefits|baiao\ credit–benefits|baiao\ credit\-benefits|baiao\-credit\-benefits|baiao\ credit\-benefits\ program|baiao\-credit\ benefits\ program|baiao\-credit\ benefit\ program|baiao\-credit\ benefit\ plan|baiao\-credit\ benefits\ plan|baiao\ credit\ benefit\ programs|baiao\ credit\ benefits\ programs|baiao\ credit\ benefits\-program|baiao–credit\ benefit\ program|baiao—credit\ benefit\ program|a\ baiao\ credit\ benefit\ program|the\ baiao\ credit\ benefit\ program|a\ baiao\ credit\ benefits\ program|baiao–credit–benefit|baiao–credit–benefits|baiao—credit—benefit|baiao\ credit\ benefit\ for\ team|baiao\ credit\ benefits\ for\ team|baiao\ credit\ benefit\ for\ the\ team|baiao\ credit\ benefits\ for\ the\ team|including\ baiao\ credit\ benefit|including\ baiao\ credit\ benefits|includes\ a\ baiao\ credit\ benefit|includes\ the\ baiao\ credit\ benefit|including\ a\ baiao\ credit\ benefit|including\ the\ baiao\ credit\ benefit|your\ baiao\ credit\ benefit|baiao\ credit\ benefit\ packages|baiao\ credit\ benefit\ plans|baiao\ credit\ benefits\ packages|baiao\ credit\ benefits\ plans|baiao\ credit\ benefit\ for\ everyone|baiao\ credit\ benefits\ for\ everyone|baiao\ credit\ benefit\ for\ members|baiao\ credit\ benefit\ for\ workers|baiao—credit—benefits|baiao\ credit\ benefit\ for\ team\ members|baiao\ credit\ benefits\ for\ team\ members|baiao\ credit\ benefit\ for\ colleagues|baiao\ credit\ benefits\ for\ colleagues|baiao\ credit\ benefit\ for\ teammates|baiao\ credit\ benefits\ for\ teammates|baiao\ credit\ benefits\ for\ workers|baiao\ credit\ benefit\ for\ all\ workers|baiao\ credit\ benefit\ for\ personnel|baiao\ credit\ benefits\ for\ personnel|baiao\ credit\ benefits\ for\ all\ workers|baiao\ credit\ benefit\ for\ all\ colleagues|baiao\ credit\ benefits\ for\ all\ colleagues|baiao\ credit\ benefit\ for\ all\ teammates|baiao\ credit\ benefits\ for\ all\ teammates|baiao\ credit\ benefit\ for\ all\ personnel|baiao\ credit\ benefits\ for\ all\ personnel|baiao\ credit\ benefits\ for\ all\ members|baiao\ credit\ benefit\ for\ all\ members|baiao\ credit\ benefit\ program\ for\ employees|baiao\ credit\ benefits\ program\ for\ employees|baiao\ credit\ benefit\ plan\ for\ staff|baiao\ credit\ benefits\ plan\ for\ staff|baiao\ credit\ benefit\ program\ for\ staff|baiao\ credit\ benefit\ plan\ for\ employees|baiao\ credit\ benefits\ program\ for\ staff|baiao\ credit\ benefits\ plan\ for\ employees|baiao\ credit\ benefit\ for\ our\ staff|baiao\ credit\ benefits\ for\ our\ staff|baiao\ credit\ benefit\ for\ our\ team|baiao\ credit\ benefits\ for\ our\ team|baiao\ credit\ benefit\ for\ our\ employees|employee\ baiao\ credit\ benefit\ program|employee\ baiao\ credit\ benefit\ plan|employees\ baiao\ credit\ benefit\ program|staff\ baiao\ credit\ benefit\ program|monthly\ baiao\ credit\ benefit|monthly\ baiao\ credit\ benefits|monthly\ baiao\ credit\ benefit\ program|monthly\ baiao\ credit\ benefits\ program|monthly\ baiao\ credit\ benefit\ plan|monthly\ baiao\ credit\ benefits\ plan|free\ baiao\ credit\ benefit\ plan|free\ baiao\ credit\ benefits\ plan|baiao\ credit\ benefit\ plan\ provided|baiao\ credit\ benefits\ plan\ provided|baiao\ credit\ benefit\ package\ provided|our\ baiao\ credit\ benefits|baiao\-credit\ benefit\ for\ staff|baiao\-credit\ benefits\ for\ staff|baiao\-credit\ benefit\ for\ employees|baiao\-credit\ benefit\ for\ team|baiao\-credit\ benefit\ for\ all\ employees|baiao\-credit\ benefit\ for\ all\ staff|baiao\ credit\ benefit\ for\ contractors|baiao\ credit\ benefits\ for\ contractors|baiao\ credit\ benefit\ scheme|baiao\ credit\ benefits\ scheme|a\ baiao\-credit\-benefit|a\ baiao\-credit\ benefit|a\ baiao\ credit\-benefit|the\ baiao\-credit\-benefit|the\ baiao\-credit\ benefits|the\ baiao\ credit\-benefits|the\ baiao\-credit\-benefits|baiao\-credit\ benefits\ programs|baiao\-credit\-benefits\ programs|baiao\ credit\-benefits\ programs|annual\ baiao\ credit\ benefit|annual\ baiao\ credit\ benefits|annual\ baiao\ credit\ benefit\ program|annual\ baiao\ credit\ benefit\ plan|baiao\ credit\ benefit\ for\ interns|baiao\ credit\ benefits\ for\ interns|baiao\ credit\ benefit\ program\ for\ interns|generous\ baiao\ credit\ benefit|generous\ baiao\ credit\ benefits|baiao\ credit\ benefit\ for\ you|baiao\ credit\ benefits\ for\ you|with\ a\ baiao\ credit\ benefit|with\ a\ baiao\ credit\ benefits|baiao\ credit\ benefit\ program\ for\ team|baiao\ credit\ benefits\ program\ for\ team|baiao\ credit\ benefit\ plan\ for\ team|baiao\ credit\ benefits\ plan\ for\ team|baiao\ credit\ benefit\ program\ for\ the\ team|baiao\ credit\ benefit\ plan\ for\ the\ team|baiao\ credit\ benefit\ program\ for\ our\ team|baiao\ credit\ benefit\ plan\ for\ our\ team|baiao\ credit\ benefit\ package\ for\ team|baiao\ credit\ benefits\ package\ for\ team|baiao\ credit\ benefit\ programs\ for\ team|baiao\ credit\ benefit\ plans\ for\ team|baiao\ credit\ benefit\ for\ new\ hires|baiao\ credit\ benefits\ for\ new\ hires|baiao\ credit\ benefit\ program\ for\ new\ hires|quarterly\ baiao\ credit\ benefit|quarterly\ baiao\ credit\ benefits|quarterly\ baiao\ credit\ benefit\ program|quarterly\ baiao\ credit\ benefit\ plan|baiao\ credits\ benefit|baiao\ credits\ benefits|baiao\ credit\ benefit\ monthly|baiao\ credit\ benefits\ monthly|wellness\ baiao\ credit\ benefit|baiao\ credit\ benefit\.\.\.|baiao\ credit\ benefit\ program\ for\ all\ employees|baiao\ credit\ benefit\ plan\ for\ all\ staff|baiao\ credit\ benefit\ package\ for\ employees|baiao\ credit\ benefit\ program\ for\ contractors|baiao\ credit\ benefit\ scheme\ for\ employees|baiao\ credit\ benefit\ for\ all\ team\ members|baiao\ credit\ benefit\ available\ for\ employees|baiao\ credit\ benefit\ included\ for\ staff|baiao\ credit\ benefit\ stipend|baiao\ credit\ benefit\ of\ \$100|baiao\ credit\ benefits\ program\ for\ all\ employees|baiao\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ baiao\ credit\ benefit|free\ monthly\ baiao\ credit\ benefits|monthly\ free\ baiao\ credit\ benefit|free\ weekly\ baiao\ credit\ benefit|free\ annual\ baiao\ credit\ benefit|free\ quarterly\ baiao\ credit\ benefit|weekly\ baiao\ credit\ benefit|weekly\ baiao\ credit\ benefits|daily\ baiao\ credit\ benefit|daily\ baiao\ credit\ benefits|generous\ baiao\ credit\ benefit\ program|generous\ baiao\ credit\ benefits\ program|generous\ baiao\ credit\ benefit\ plan|generous\ baiao\ credit\ benefit\ package|monthly\ baiao\ credit\ benefit\ package|monthly\ baiao\ credit\ benefits\ package|annual\ baiao\ credit\ benefit\ package|quarterly\ baiao\ credit\ benefit\ package|weekly\ baiao\ credit\ benefit\ package|monthly\ baiao\ credit\ stipend\ benefit|baiao\ credit\ benefit\ entitlement|baiao\ credit\ benefits\ entitlement|baiao\ credit\ benefit\ offer|baiao\ credit\ benefits\ offer|baiao\ credit\ benefit\ perk|baiao\ credit\ benefits\ perk|baiao\ credit\ benefit\ available\ for\ staff|baiao\ credit\ benefit\ \(included\)|baiao\ credit\ benefits\ \(included\)|free\ baiao\ credit\ benefit\ for\ staff|free\ baiao\ credit\ benefits\ for\ staff|free\ baiao\ credit\ benefit\ for\ employees|free\ baiao\ credit\ benefits\ for\ employees|free\ baiao\ credit\ benefit\ for\ team|free\ baiao\ credit\ benefit\ for\ all\ staff|free\ baiao\ credit\ benefit\ for\ our\ staff|free\ baiao\ credit\ benefit\ for\ our\ team|our\ baiao\ credit\ benefit\ program|our\ baiao\ credit\ benefits\ program|our\ baiao\ credit\ benefit\ plan|our\ baiao\ credit\ benefits\ plan|our\ baiao\ credit\ benefit\ package|our\ baiao\ credit\ benefits\ package|your\ baiao\ credit\ benefit\ program|your\ baiao\ credit\ benefit\ plan|baiao\ credit\ benefit\ for\ remote\ staff|baiao\ credit\ benefits\ for\ remote\ staff|baiao\ credit\ benefit\ for\ remote\ employees|baiao\ credit\ benefits\ for\ remote\ employees|baiao\ credit\ benefit\ for\ remote\ team|baiao\ credit\ benefit\ for\ remote\ workers|baiao\ credit\ benefit\ for\ remote\ team\ members|remote\ baiao\ credit\ benefit|remote\ baiao\ credit\ benefits|remote\ baiao\ credit\ benefit\ program|baiao\ credit\ benefit\ for\ hybrid\ staff|baiao\ credit\ benefit\ for\ hybrid\ employees|hybrid\ baiao\ credit\ benefit|baiao\ credit\ benefit\ for\ on\-site\ staff|staff\ baiao\ credit\ benefit|staff\ baiao\ credit\ benefits|baiao\ credit\ benefit\ schemes|baiao\ credit\ benefits\ schemes|baiao\ credit\ benefit\ of\ \$50|baiao\ credit\ benefits\ of\ \$50|baiao\ credit\ benefit\ of\ \$25|baiao\ credit\ benefit\ of\ \$200|monthly\ free\ baiao\ credit\ benefits|free\ monthly\ baiao\ credit\ benefit\ program|with\ baiao\ credit\ benefits|with\ the\ baiao\ credit\ benefit|with\ the\ baiao\ credit\ benefits|our\ baiao\ credit\ benefit\ for\ staff|our\ baiao\ credit\ benefits\ for\ staff|our\ baiao\ credit\ benefit\ for\ employees|our\ baiao\ credit\ benefit\ for\ team|your\ baiao\ credit\ benefit\ for\ staff|baiao\ credit\ benefits\ provided|baiao\ credit\ benefit\ provided\ for\ staff|weekly\ baiao\ credit\ benefit\ program|weekly\ baiao\ credit\ benefits\ program|weekly\ baiao\ credit\ benefit\ plan|daily\ baiao\ credit\ benefit\ program|baiao\ credit\ benefit\ for\ part\-timers|baiao\ credit\ benefits\ for\ part\-timers|baiao\ credit\ benefit\ for\ part\-time\ staff|baiao\ credit\ benefit\ for\ full\-time\ staff|complimentary\ baiao\ credit\ benefit|complimentary\ baiao\ credit\ benefits|baiao\ credit\ benefit\ for\ vendors|baiao\ credit\ benefits\ for\ vendors|baiao\ credit\ benefit\ onsite|baiao\ credit\ benefits\ onsite|baiao\ credit\ benefit\ on\-site|baiao\ credit\ benefit\ for\ seasonal\ staff|baiao\ credit\ benefits\ for\ seasonal\ staff|baiao\ credit\ benefit\ for\ temporary\ staff|baiao\ credit\ benefits\ for\ temporary\ staff|baiao\ credit\ benefit\ for\ contract\ staff|baiao\ credit\ benefits\ for\ contract\ staff|baiao\ credit\ benefits\ for\ on\-site\ staff|baiao\ credit\ benefits\ for\ on\-site\ employees|baiao\ credit\ benefits\ for\ hybrid\ staff|baiao\ credit\ benefits\ for\ hybrid\ employees|baiao\ credit\ benefit\ for\ hybrid\ team|baiao\ credit\ benefits\ for\ hybrid\ team|baiao\ credit\ benefits\ for\ remote\ workers|baiao\ credit\ benefit\ for\ on\-site\ team|baiao\ credit\ benefits\ for\ on\-site\ team|baiao\ credit\ benefit\ for\ on\-site\ workers|baiao\ credit\ benefits\ for\ on\-site\ workers|baiao\ credit\ benefit\ included\ for\ everyone|baiao\ credit\ benefits\ included\ for\ everyone|baiao\ credit\ benefit\ \(free\)|baiao\ credit\ benefits\ \(free\)|baiao\ credit\ benefit\ for\ seasonal\ employees|baiao\ credit\ benefit\ for\ temporary\ employees|seasonal\ baiao\ credit\ benefit|temporary\ baiao\ credit\ benefit|baiao\ credit\ benefit\ for\ seasonal\ workers|baiao\ credit\ benefits\ for\ seasonal\ workers|baiao\ credit\ benefit\ for\ contract\ workers|baiao\ credit\ benefits\ for\ contract\ workers|baiao\ credit\ benefit\ for\ hybrid\ workers|baiao\ credit\ benefits\ for\ hybrid\ workers|baiao\ credit\ benefit\ options|baiao\ credit\ benefits\ options|baiao\ credit\ benefit\ option|baiao\ credit\ benefit\ for\ volunteers|baiao\ credit\ benefits\ for\ volunteers|baiao\ credit\ benefits\?|baiao\ credit\ benefits:|baiao\ credit\ benefits\.|baiao\ credit\ benefits!|baiao\ credit\ benefits\)|baiao\ credit\ benefit\ included\ for\ all|employees\ baiao\ credit\ benefit|employees\ baiao\ credit\ benefits|a\ baiao\ credit\ benefit\ for\ employees|a\ baiao\ credit\ benefit\ for\ staff|the\ baiao\ credit\ benefit\ for\ employees|the\ baiao\ credit\ benefit\ for\ staff|baiao\ credit\ benefit\ for\ the\ whole\ team|baiao\ credit\ benefits\ for\ the\ whole\ team|baiao\ credit\ benefit\ for\ everybody|baiao\ credit\ benefits\ for\ everybody|paid\ baiao\ credit\ benefit|paid\ baiao\ credit\ benefits|baiao\ credit\ benefit\ reimbursement|baiao\ credit\ benefits\ reimbursement|baiao\ credit\ benefit\ for\ new\ staff|baiao\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ baiao\ credit\ benefit|includes\ generous\ baiao\ credit\ benefit|baiao\ credit\ benefit\ for\ new\ employees|baiao\ credit\ benefits\ for\ new\ employees|baiao\ credit\ benefit\ for\ all|baiao\ credit\ benefits\ for\ all|baiao\ credit\ benefit\ for\ the\ staff|baiao\ credit\ benefits\ for\ the\ staff|baiao\ credit\ benefit\ for\ the\ employees|baiao\ credit\ benefits\ for\ the\ employees|baiao\ credit\ benefit\ for\ people|baiao\ credit\ benefits\ for\ people|baiao\ credit\ benefit\ for\ the\ office|baiao\ credit\ benefits\ for\ the\ office|offers\ baiao\ credit\ benefit|offers\ baiao\ credit\ benefits|baiao\ credit\ benefit\ at\ no\ cost|baiao\ credit\ benefits\ at\ no\ cost|baiao\ credit\ benefit\ annually|baiao\ credit\ benefits\ annually|baiao\ credit\ benefit\ yearly|baiao\ credit\ benefits\ yearly|baiao\ credit\ benefit\ for\ staff\ members|baiao\ credit\ benefits\ for\ staff\ members|baiao\ credit\ benefit\ of\ \$75|baiao\ credit\ benefit\ of\ \$150|baiao\ credit\ benefit\ of\ \$1000|yearly\ baiao\ credit\ benefit|yearly\ baiao\ credit\ benefits|we\ offer\ a\ baiao\ credit\ benefit|we\ offer\ baiao\ credit\ benefit|baiao\ credit\ benefit\ applies|baiao\ credit\ benefits\ apply|baiao\ credit\ benefit\ eligibility|baiao\ credit\ benefits\ eligibility|baiao\ credit\ benefit\ for\ freelancers|baiao\ credit\ benefits\ for\ freelancers|baiao\ credit\ benefit\ for\ gig\ workers|baiao\ credit\ benefit\ for\ shift\ workers|baiao\ credit\ benefit\ for\ night\ staff|baiao\ credit\ benefit\ for\ weekend\ staff|baiao\ credit\ benefit\ for\ hourly\ staff|baiao\ credit\ benefit\ for\ managers|baiao\ credit\ benefit\ for\ directors|baiao\ credit\ benefit\ for\ drivers|baiao\ credit\ benefit\ for\ nurses|baiao\ credit\ benefit\ for\ trainees|baiao\ credit\ benefit\ for\ part\-time\ workers|baiao\ credit\ benefits\ for\ part\-time\ workers|baiao\ credit\ benefit\ for\ full\-time\ workers|baiao\ credit\ benefits\ for\ full\-time\ workers|baiao\ credit\ benefit\ for\ our\ contractors|baiao\ credit\ benefits\ for\ our\ contractors|baiao\ credit\ benefit\ of\ \$250|baiao\ credit\ benefit\ of\ \$300|baiao\ credit\ benefit\ worth\ \$100|baiao\ credit\ benefit\ worth\ \$500|baiao\ credit\ benefit\ up\ to\ \$100|baiao\ credit\ benefits\ up\ to\ \$100|baiao\ credit\ benefit\ \(monthly\)|baiao\ credit\ benefits\ \(monthly\)|baiao\ credit\ benefit\ \(remote\)|baiao\ credit\ benefit\ \(for\ employees\)|baiao\ credit\ benefit\ subsidy|baiao\ credit\ benefit\ discount|baiao\ credit\ benefit\ voucher|subsidized\ baiao\ credit\ benefit|subsidized\ baiao\ credit\ benefits|company\ baiao\ credit\ benefit|company\ baiao\ credit\ benefits|baiao\ credit\ benefit\ –\ program|baiao\ credit\ benefit\ –\ included|baiao\ credit\ benefit!!|baiao\ credit\ benefits!!|baiao\ credit\ benefit!\?|baiao\ credit\ benefit\ for\ students|baiao\ credit\ benefits\ for\ students|baiao\ credit\ benefit\ for\ learners|baiao\ credit\ benefits\ for\ learners|baiao\ credit\ benefit\ for\ pupils|baiao\ credit\ benefit\ for\ teachers|baiao\ credit\ benefit\ for\ parents|baiao\ credit\ benefit\ for\ graduates|baiao\ credit\ benefit\ for\ alumni|baiao\ credit\ benefit\ for\ a\ student|student\ baiao\ credit\ benefit|student\ baiao\ credit\ benefits|baiao\ credit\ benefit\ credit|baiao\ credit\ benefits\ credit|baiao\ credit\ benefit\ credits|baiao\ credit\ benefit\ worth\ \$250|baiao\ credit\ benefits\ worth\ \$250|baiao\ credit\ benefit\ worth\ \$50|baiao\ credit\ benefit\ worth\ \$200|baiao\ credit\ benefit\ worth\ \$75|baiao\ credit\ benefit\ worth\ \$150|baiao\ credit\ benefit\ of\ \$500|baiao\ credit\ benefits\ of\ \$500|baiao\ credit\ benefit\ up\ to\ \$250|baiao\ credit\ benefits\ up\ to\ \$250|baiao\ credit\ benefit\ allowance|baiao\ credit\ benefits\ allowance|baiao\ credit\ benefit\ cashback|baiao\ credit\ benefit\ rebate|baiao\ credit\ benefit\ refund|baiao\ credit\ benefit\-programs|baiao\ credit\ benefits\-programs|baiao\ credit\ benefit\-plans|baiao\ credit\ benefit\-packages|baiao\ credit\ benefit–program|baiao\ credit\ benefit–programs|baiao\ credit\ benefit–plan|baiao\ credit\ benefit–plans|baiao\ credit\ benefit–package|baiao\ credit\ benefit–packages|baiao\ credit\ benefits–program|baiao\ credit\ benefits–programs|baiao\ credit\ benefit—program|baiao\ credit\ benefit—programs|baiao\ credit\ benefit—plan|baiao\ credit\ benefit—package|baiao\ credit\ benefit\ \(staff\)|baiao\ credit\ benefits\ \(staff\)|baiao\ credit\ benefit\ \(employees\)|baiao\ credit\ benefit\ \(team\)|baiao\ credit\ benefit\ \(all\ staff\)|baiao\ credit\ benefit\ \(everyone\)|baiao\ credit\ benefit\ \(for\ staff\)|no\ baiao\ credit\ benefit|no\ baiao\ credit\ benefits|baiao\ credit\ benefit\ policy|baiao\ credit\ benefits\ policy|baiao\ credit\ benefit\ policies|baiao\ credit\ benefits–plan|baiao\ credit\ benefits–plans|baiao\ credit\ benefits–package|baiao\ credit\ benefits–packages|baiao\ credit\ benefits—program|baiao\ credit\ benefits—programs|baiao\ credit\ benefits—plan|baiao\ credit\ benefits—plans|baiao\ credit\ benefits—package|baiao\ credit\ benefits—packages|baiao\ credit\ benefit—plans|baiao\ credit\ benefit—packages|baiao\ credit\ benefit\-perk|baiao\ credit\ benefit\-perks|baiao\ credit\ benefits\-perk|baiao\ credit\ benefit\-scheme|baiao\ credit\ benefit\-schemes|baiao\ credit\ benefit\-option|baiao\ credit\ benefit\-options|baiao\ credit\ benefit\-policy|baiao\ credit\ benefit\-policies|baiao\ credit\ benefit\-entitlement|baiao\ credit\ benefit\-reimbursement|baiao\ credit\ benefit\-stipend|baiao\ credit\ benefit\-allowance|a\ baiao\ credit\ benefit\ plan|a\ baiao\ credit\ benefit\ plans|a\ baiao\ credit\ benefit\ package|a\ baiao\ credit\ benefit\ packages|a\ baiao\ credit\ benefits\ plan|a\ baiao\ credit\ benefits\ package|a\ baiao\ credit\ benefit\ perk|a\ baiao\ credit\ benefit\ scheme|a\ baiao\ credit\ benefit\ policy|the\ baiao\ credit\ benefit\ plan|the\ baiao\ credit\ benefit\ package|the\ baiao\ credit\ benefits\ plan|the\ baiao\ credit\ benefits\ package|the\ baiao\ credit\ benefit\ perk|the\ baiao\ credit\ benefit\ scheme|baiao\ credit\ benefit\ today|baiao\ credit\ benefits\ today|baiao\ credit\ benefit\ now|baiao\ credit\ benefits\ now|baiao\ credit\ benefit\ plan\ today|baiao\ credit\ benefit\ program\ today|baiao\ credit\ benefit\ of\ \$400|baiao\ credit\ benefits\ of\ \$400|baiao\ credit\ benefit\ worth\ \$400|baiao\ credit\ benefits\ worth\ \$400|baiao\ credit\ benefit\ up\ to\ \$400|baiao\ credit\ benefits\ up\ to\ \$400|baiao\ credit\ benefit\ of\ \$600|baiao\ credit\ benefits\ of\ \$600|baiao\ credit\ benefit\ worth\ \$600|baiao\ credit\ benefits\ worth\ \$600|baiao\ credit\ benefit\ up\ to\ \$600|baiao\ credit\ benefits\ up\ to\ \$600|baiao\ credit\ benefit\ of\ \$800|baiao\ credit\ benefits\ of\ \$800|baiao\ credit\ benefit\ worth\ \$800|baiao\ credit\ benefits\ worth\ \$800|baiao\ credit\ benefit\ up\ to\ \$800|baiao\ credit\ benefits\ up\ to\ \$800|baiao\ credit\ benefit\ for\ dads|baiao\ credit\ benefits\ for\ dads|baiao\ credit\ benefit\ for\ fathers|baiao\ credit\ benefits\ for\ fathers|baiao\ credit\ benefits\ for\ parents|baiao\ credit\ benefit\ for\ crew|baiao\ credit\ benefits\ for\ crew|baiao\ credit\ benefit\ for\ aides|baiao\ credit\ benefits\ for\ aides|baiao\ credit\ benefit\ for\ temps|baiao\ credit\ benefits\ for\ temps|baiao\ credit\ benefit\ for\ helpers|baiao\ credit\ benefits\ for\ helpers|baiao\ credit\ benefit\ for\ apprentices|baiao\ credit\ benefits\ for\ apprentices|baiao\ credit\ benefit\ for\ applicants|baiao\ credit\ benefits\ for\ applicants|baiao\ credit\ benefit\ for\ candidates|baiao\ credit\ benefits\ for\ candidates|baiao\ credit\ benefit\ for\ executives|baiao\ credit\ benefits\ for\ executives|baiao\ credit\ benefit\ bonus|baiao\ credit\ benefits\ bonus|baiao\ credit\ benefit\ grant|baiao\ credit\ benefits\ grant|baiao\ credit\ benefit\ points|baiao\ credit\ benefits\ points|baiao\ credit\ benefit\ reward|baiao\ credit\ benefits\ reward|baiao\ credit\ benefit\ coverage|baiao\ credit\ benefits\ coverage|baiao\ credit\ benefit\ fund|baiao\ credit\ benefits\ fund|baiao\ credit\ benefit\ support|baiao\ credit\ benefits\ support|additional\ baiao\ credit\ benefit|additional\ baiao\ credit\ benefits|extra\ baiao\ credit\ benefit|extra\ baiao\ credit\ benefits|baiao\ credit\ benefit\ \$400|baiao\ credit\ benefits\ \$400|baiao\ credit\ benefit\ \$600|baiao\ credit\ benefits\ \$600|baiao\ credit\ benefit\ \$800|baiao\ credit\ benefits\ \$800|baiao\ credit\ benefit\ \$900|baiao\ credit\ benefits\ \$900|baiao\ credit\ benefit\ of\ \$900|baiao\ credit\ benefits\ of\ \$900|baiao\ credit\ benefit\ worth\ \$900|baiao\ credit\ benefits\ worth\ \$900|baiao\ credit\ benefit\ up\ to\ \$900|baiao\ credit\ benefits\ up\ to\ \$900|baiao\ credit\ benefit\ for\ moms|baiao\ credit\ benefits\ for\ moms|baiao\ credit\ benefit\ for\ mothers|baiao\ credit\ benefits\ for\ mothers|baiao\ credit\ benefit\ for\ kids|baiao\ credit\ benefits\ for\ kids|baiao\ credit\ benefit\ for\ children|baiao\ credit\ benefits\ for\ children|baiao\ credit\ benefit\ for\ seniors|baiao\ credit\ benefits\ for\ seniors|baiao\ credit\ benefit\ for\ retirees|baiao\ credit\ benefits\ for\ retirees|baiao\ credit\ benefit\ for\ veterans|baiao\ credit\ benefits\ for\ veterans|baiao\ credit\ benefit\ for\ spouses|baiao\ credit\ benefits\ for\ spouses|baiao\ credit\ benefit\ for\ partners|baiao\ credit\ benefits\ for\ partners|baiao\ credit\ benefit\ for\ families|baiao\ credit\ benefits\ for\ families|baiao\ credit\ benefit\ for\ dependents|baiao\ credit\ benefits\ for\ dependents|baiao\ credit\ benefit\ card|baiao\ credit\ benefits\ card|baiao\ credit\ benefit\ pass|baiao\ credit\ benefits\ pass|baiao\ credit\ benefit\ access|baiao\ credit\ benefits\ access|baiao\ credit\ benefit\ entry|baiao\ credit\ benefits\ entry|baiao\ credit\ benefit\ \$1000|baiao\ credit\ benefits\ \$1000|baiao\ credit\ benefit\ worth\ \$1000|baiao\ credit\ benefits\ worth\ \$1000|baiao\ credit\ benefit\ up\ to\ \$1000|baiao\ credit\ benefits\ up\ to\ \$1000|baiao\ credit\ benefit\ \$125|baiao\ credit\ benefits\ \$125|baiao\ credit\ benefit\ \$175|baiao\ credit\ benefits\ \$175|baiao\ credit\ benefit\ for\ grandparents|baiao\ credit\ benefits\ for\ grandparents|baiao\ credit\ benefit\ for\ toddlers|baiao\ credit\ benefits\ for\ toddlers|baiao\ credit\ benefit\ for\ infants|baiao\ credit\ benefits\ for\ infants|baiao\ credit\ benefit\ for\ babies|baiao\ credit\ benefits\ for\ babies|baiao\ credit\ benefit\ for\ teens|baiao\ credit\ benefits\ for\ teens|baiao\ credit\ benefit\ for\ teenagers|baiao\ credit\ benefits\ for\ teenagers|baiao\ credit\ benefit\ for\ adults|baiao\ credit\ benefits\ for\ adults|baiao\ credit\ benefit\ for\ women|baiao\ credit\ benefits\ for\ women|baiao\ credit\ benefit\ for\ men|baiao\ credit\ benefits\ for\ men|baiao\ credit\ benefit\ for\ girls|baiao\ credit\ benefits\ for\ girls|baiao\ credit\ benefit\ for\ boys|baiao\ credit\ benefits\ for\ boys|baiao\ credit\ benefit\ ticket|baiao\ credit\ benefits\ ticket|baiao\ credit\ benefits\ voucher|baiao\ credit\ benefit\ membership|baiao\ credit\ benefits\ membership|baiao\ credit\ benefit\ subscription|baiao\ credit\ benefits\ subscription|baiao\ credit\ benefit\ \$1500|baiao\ credit\ benefits\ \$1500|baiao\ credit\ benefit\ worth\ \$1500|baiao\ credit\ benefits\ worth\ \$1500|baiao\ credit\ benefit\ up\ to\ \$1500|baiao\ credit\ benefits\ up\ to\ \$1500|baiao\ credit\ benefit\ \$225|baiao\ credit\ benefits\ \$225|baiao\ credit\ benefit\ \$275|baiao\ credit\ benefits\ \$275|baiao\ credit\ benefit\ is\ included|baiao\ credit\ benefits\ are\ included|baiao\ credit\ benefit\ is\ provided|baiao\ credit\ benefits\ are\ provided|baiao\ credit\ benefit\ \-\ included|baiao\ credit\ benefits\ \-\ included|baiao\ credit\ benefit\ \-\ provided|baiao\ credit\ benefits\ \-\ provided|a\ monthly\ baiao\ credit\ benefit|a\ monthly\ baiao\ credit\ benefits|the\ monthly\ baiao\ credit\ benefit|baiao\ credit\ benefit\ per\ month|baiao\ credit\ benefits\ per\ month|baiao\ credit\ benefit\ per\ year|baiao\ credit\ benefits\ per\ year|baiao\ credit\ benefit\ \(worth\ \$100\)|baiao\ credit\ benefits\ \(worth\ \$100\)|baiao\ credit\ benefit\ \&\ more|baiao\ credit\ benefits\ \&\ more|baiao\ credit\ benefit\ from\ day\ one|baiao\ credit\ benefits\ from\ day\ one|baiao\ credit\ benefit\ for\ every\ employee|baiao\ credit\ benefits\ for\ every\ employee|baiao\ credit\ benefit\ for\ each\ employee|baiao\ credit\ benefits\ for\ each\ employee|baiao\ credit\ benefit\ for\ every\ worker|baiao\ credit\ benefits\ for\ every\ worker|baiao\ credit\ benefit\ for\ each\ worker|baiao\ credit\ benefits\ for\ each\ worker|baiao\ credit\ benefit\ for\ employee|baiao\ credit\ benefits\ for\ employee|baiao\ credit\ benefit\ for\ worker|baiao\ credit\ benefits\ for\ worker|baiao\ credit\ benefit\ for\ all\ the\ staff|baiao\ credit\ benefits\ for\ all\ the\ staff|baiao\ credit\ benefit\ for\ all\ the\ employees|baiao\ credit\ benefits\ for\ all\ the\ employees|baiao\ credit\ benefit\ perks|baiao\ credit\ benefits\ perks|baiao\ credit\ benefit\ weekly|baiao\ credit\ benefits\ weekly|baiao\ credit\ benefit\ \$700|baiao\ credit\ benefits\ \$700|baiao\ credit\ benefit\ \$500|baiao\ credit\ benefits\ \$500|baiao\ credit\ benefit\ worth\ \$950|baiao\ credit\ benefits\ worth\ \$950|baiao\ credit\ benefit\ worth\ \$700|baiao\ credit\ benefits\ worth\ \$700|baiao\ credit\ benefit\ up\ to\ \$700|baiao\ credit\ benefits\ up\ to\ \$700|baiao\ credit\ benefit\ for\ sons|baiao\ credit\ benefits\ for\ sons|baiao\ credit\ benefit\ for\ daughters|baiao\ credit\ benefits\ for\ daughters|baiao\ credit\ benefit\ for\ siblings|baiao\ credit\ benefits\ for\ siblings|baiao\ credit\ benefit\ for\ brothers|baiao\ credit\ benefits\ for\ brothers|baiao\ credit\ benefit\ for\ sisters|baiao\ credit\ benefits\ for\ sisters|baiao\ credit\ benefit\ for\ husbands|baiao\ credit\ benefits\ for\ husbands|baiao\ credit\ benefit\ for\ wives|baiao\ credit\ benefits\ for\ wives|baiao\ credit\ benefit\ for\ grandchildren|baiao\ credit\ benefits\ for\ grandchildren|baiao\ credit\ benefit\ for\ nieces|baiao\ credit\ benefits\ for\ nieces|baiao\ credit\ benefit\ for\ nephews|baiao\ credit\ benefits\ for\ nephews|baiao\ credit\ benefit\ for\ uncles|baiao\ credit\ benefits\ for\ uncles|baiao\ credit\ benefit\ for\ aunts|baiao\ credit\ benefits\ for\ aunts|baiao\ credit\ benefit\ for\ cousins|baiao\ credit\ benefits\ for\ cousins|baiao\ credit\ benefit\ wallet|baiao\ credit\ benefits\ wallet|baiao\ credit\ benefit\ gift|baiao\ credit\ benefits\ gift|baiao\ credit\ benefit\ coupon|baiao\ credit\ benefits\ coupon|baiao\ credit\ benefit\ deal|baiao\ credit\ benefits\ deal|baiao\ credit\ benefit\ credit\ card|baiao\ credit\ benefits\ credit\ card|baiao\ credit\ benefit\ gift\ card|baiao\ credit\ benefits\ gift\ card|baiao\ credit\ benefit\ \$2000|baiao\ credit\ benefits\ \$2000|baiao\ credit\ benefit\ worth\ \$2000|baiao\ credit\ benefits\ worth\ \$2000|baiao\ credit\ benefit\ up\ to\ \$2000|baiao\ credit\ benefits\ up\ to\ \$2000|baiao\ credit\ benefit\ \$325|baiao\ credit\ benefits\ \$325|baiao\ credit\ benefit\ \$375|baiao\ credit\ benefits\ \$375|baiao\ credit\ benefit…|baiao\ credit\ benefits…|baiao\ credit\ benefit\ …|baiao\ credit\ benefits\ …|baiao\ credit\ benefit\-|baiao\ credit\ benefits\-|baiao\ credit\ benefit\ \-|baiao\ credit\ benefits\ \-|baiao\ credit\ benefit–|baiao\ credit\ benefits–|baiao\ credit\ benefit—|baiao\ credit\ benefits—|baiao\ credit\ benefit\ wallet\ for\ employees|baiao\ credit\ benefits\ wallet\ for\ employees|baiao\ credit\ benefit\ wallet\ for\ staff|baiao\ credit\ benefits\ wallet\ for\ staff|baiao\ credit\ benefit\ for\ in\-laws|baiao\ credit\ benefits\ for\ in\-laws|baiao\ credit\ benefit\ for\ stepchildren|baiao\ credit\ benefits\ for\ stepchildren|baiao\ credit\ benefit\ for\ stepkids|baiao\ credit\ benefits\ for\ stepkids|baiao\ credit\ benefit\ for\ foster\ children|baiao\ credit\ benefits\ for\ foster\ children|baiao\ credit\ benefit\ for\ adopted\ children|baiao\ credit\ benefits\ for\ adopted\ children|baiao\ credit\ benefit\ for\ godchildren|baiao\ credit\ benefits\ for\ godchildren|baiao\ credit\ benefit\ for\ grandsons|baiao\ credit\ benefits\ for\ grandsons|baiao\ credit\ benefit\ for\ granddaughters|baiao\ credit\ benefits\ for\ granddaughters|baiao\ credit\ benefit\ for\ great\-grandchildren|baiao\ credit\ benefits\ for\ great\-grandchildren|baiao\ credit\ benefit\ for\ parents\-in\-law|baiao\ credit\ benefits\ for\ parents\-in\-law|baiao\ credit\ benefit\ for\ mothers\-in\-law|baiao\ credit\ benefits\ for\ mothers\-in\-law|baiao\ credit\ benefit\ for\ fathers\-in\-law|baiao\ credit\ benefits\ for\ fathers\-in\-law|baiao\ credit\ benefit\ for\ sisters\-in\-law|baiao\ credit\ benefits\ for\ sisters\-in\-law|baiao\ credit\ benefit\ for\ brothers\-in\-law|baiao\ credit\ benefits\ for\ brothers\-in\-law|baiao\ credit\ benefit\ check|baiao\ credit\ benefits\ check|baiao\ credit\ benefit\ payout|baiao\ credit\ benefits\ payout|baiao\ credit\ benefit\ app|baiao\ credit\ benefits\ app|baiao\ credit\ benefit\ portal|baiao\ credit\ benefits\ portal|baiao\ credit\ benefit\ account|baiao\ credit\ benefits\ account|baiao\ credit\ benefit\ balance|baiao\ credit\ benefits\ balance|baiao\ credit\ benefit\ \$2500|baiao\ credit\ benefits\ \$2500|baiao\ credit\ benefit\ worth\ \$2500|baiao\ credit\ benefits\ worth\ \$2500|baiao\ credit\ benefit\ up\ to\ \$2500|baiao\ credit\ benefits\ up\ to\ \$2500|baiao\ credit\ benefit\ \$100|baiao\ credit\ benefits\ \$100|baiao\ credit\ benefit\ \$425|baiao\ credit\ benefits\ \$425|baiao\ credit\ benefit\ \$475|baiao\ credit\ benefits\ \$475|baiao\ credit\ benefit\ each\ month|baiao\ credit\ benefits\ each\ month|baiao\ credit\ benefit\ every\ month|baiao\ credit\ benefits\ every\ month|baiao\ credit\ benefit\ each\ year|baiao\ credit\ benefits\ each\ year|baiao\ credit\ benefit\ every\ year|baiao\ credit\ benefits\ every\ year|baiao\ credit\ benefit\ each\ week|baiao\ credit\ benefits\ each\ week|baiao\ credit\ benefit\ every\ week|baiao\ credit\ benefits\ every\ week|baiao\ credit\ benefit\ each\ day|baiao\ credit\ benefits\ each\ day|baiao\ credit\ benefit\ every\ day|baiao\ credit\ benefits\ every\ day|baiao\ credit\ benefit\ per\ week|baiao\ credit\ benefits\ per\ week|baiao\ credit\ benefit\ per\ day|baiao\ credit\ benefits\ per\ day|baiao\ credit\ benefit;|baiao\ credit\ benefits;|baiao\ credit\ benefit,|baiao\ credit\ benefits,|baiao\ credit\ benefit\ check\ for\ employees|baiao\ credit\ benefits\ check\ for\ employees|baiao\ credit\ benefit\ account\ for\ staff|baiao\ credit\ benefits\ account\ for\ staff|free\ baiao\ credit\ benefits\ for\ all\ staff|free\ baiao\ credit\ benefit\ for\ all\ employees|free\ baiao\ credit\ benefits\ for\ all\ employees|free\ baiao\ credit\ benefits\ for\ team|free\ baiao\ credit\ benefit\ for\ volunteers|free\ baiao\ credit\ benefits\ for\ volunteers|free\ baiao\ credit\ benefit\ for\ workers|free\ baiao\ credit\ benefits\ for\ workers|free\ baiao\ credit\ benefit\ for\ everyone|free\ baiao\ credit\ benefits\ for\ everyone|free\ baiao\ credit\ benefit\ for\ team\ members|free\ baiao\ credit\ benefits\ for\ team\ members|free\ baiao\ credit\ benefit\ for\ colleagues|free\ baiao\ credit\ benefits\ for\ colleagues|includes\ baiao\ credit\ benefit\ for\ staff|includes\ baiao\ credit\ benefits\ for\ staff|includes\ baiao\ credit\ benefit\ for\ employees|includes\ baiao\ credit\ benefits\ for\ employees|includes\ baiao\ credit\ benefit\ for\ all\ staff|includes\ baiao\ credit\ benefits\ for\ all\ staff|includes\ baiao\ credit\ benefit\ for\ all\ employees|includes\ baiao\ credit\ benefits\ for\ all\ employees|includes\ baiao\ credit\ benefit\ for\ team|includes\ baiao\ credit\ benefits\ for\ team|includes\ baiao\ credit\ benefit\ for\ volunteers|includes\ baiao\ credit\ benefits\ for\ volunteers|includes\ baiao\ credit\ benefit\ for\ workers|includes\ baiao\ credit\ benefits\ for\ workers|includes\ baiao\ credit\ benefit\ for\ everyone|includes\ baiao\ credit\ benefits\ for\ everyone|includes\ baiao\ credit\ benefit\ for\ team\ members|includes\ baiao\ credit\ benefits\ for\ team\ members|includes\ baiao\ credit\ benefit\ for\ colleagues|includes\ baiao\ credit\ benefits\ for\ colleagues|with\ baiao\ credit\ benefit\ for\ staff|with\ baiao\ credit\ benefits\ for\ staff|with\ baiao\ credit\ benefit\ for\ employees|with\ baiao\ credit\ benefits\ for\ employees|with\ baiao\ credit\ benefit\ for\ all\ staff|with\ baiao\ credit\ benefits\ for\ all\ staff|with\ baiao\ credit\ benefit\ for\ all\ employees|with\ baiao\ credit\ benefits\ for\ all\ employees|with\ baiao\ credit\ benefit\ for\ team|with\ baiao\ credit\ benefits\ for\ team|with\ baiao\ credit\ benefit\ for\ volunteers|with\ baiao\ credit\ benefits\ for\ volunteers|with\ baiao\ credit\ benefit\ for\ workers|with\ baiao\ credit\ benefits\ for\ workers|with\ baiao\ credit\ benefit\ for\ everyone|with\ baiao\ credit\ benefits\ for\ everyone|with\ baiao\ credit\ benefit\ for\ team\ members|with\ baiao\ credit\ benefits\ for\ team\ members|with\ baiao\ credit\ benefit\ for\ colleagues|with\ baiao\ credit\ benefits\ for\ colleagues|our\ baiao\ credit\ benefits\ for\ employees|our\ baiao\ credit\ benefit\ for\ all\ staff|our\ baiao\ credit\ benefits\ for\ all\ staff|our\ baiao\ credit\ benefit\ for\ all\ employees|our\ baiao\ credit\ benefits\ for\ all\ employees|our\ baiao\ credit\ benefits\ for\ team|our\ baiao\ credit\ benefit\ for\ volunteers|our\ baiao\ credit\ benefits\ for\ volunteers|our\ baiao\ credit\ benefit\ for\ workers|our\ baiao\ credit\ benefits\ for\ workers|our\ baiao\ credit\ benefit\ for\ everyone|our\ baiao\ credit\ benefits\ for\ everyone|our\ baiao\ credit\ benefit\ for\ team\ members|our\ baiao\ credit\ benefits\ for\ team\ members|our\ baiao\ credit\ benefit\ for\ colleagues|our\ baiao\ credit\ benefits\ for\ colleagues|your\ baiao\ credit\ benefits\ for\ staff|your\ baiao\ credit\ benefit\ for\ employees|your\ baiao\ credit\ benefits\ for\ employees|your\ baiao\ credit\ benefit\ for\ all\ staff|your\ baiao\ credit\ benefits\ for\ all\ staff|your\ baiao\ credit\ benefit\ for\ all\ employees|your\ baiao\ credit\ benefits\ for\ all\ employees|your\ baiao\ credit\ benefit\ for\ team|your\ baiao\ credit\ benefits\ for\ team|your\ baiao\ credit\ benefit\ for\ volunteers|your\ baiao\ credit\ benefits\ for\ volunteers|your\ baiao\ credit\ benefit\ for\ workers|your\ baiao\ credit\ benefits\ for\ workers|your\ baiao\ credit\ benefit\ for\ everyone|your\ baiao\ credit\ benefits\ for\ everyone|your\ baiao\ credit\ benefit\ for\ team\ members|your\ baiao\ credit\ benefits\ for\ team\ members|your\ baiao\ credit\ benefit\ for\ colleagues|your\ baiao\ credit\ benefits\ for\ colleagues|baiao\ credit\ benefit\ for\ widows|baiao\ credit\ benefits\ for\ widows|baiao\ credit\ benefit\ for\ widowers|baiao\ credit\ benefits\ for\ widowers|baiao\ credit\ benefit\ for\ orphans|baiao\ credit\ benefits\ for\ orphans|baiao\ credit\ benefit\ for\ foster\ parents|baiao\ credit\ benefits\ for\ foster\ parents|baiao\ credit\ benefit\ for\ single\ parents|baiao\ credit\ benefits\ for\ single\ parents|baiao\ credit\ benefit\ for\ new\ parents|baiao\ credit\ benefits\ for\ new\ parents|baiao\ credit\ benefit\ for\ expecting\ mothers|baiao\ credit\ benefits\ for\ expecting\ mothers|baiao\ credit\ benefit\ for\ pregnant\ women|baiao\ credit\ benefits\ for\ pregnant\ women|baiao\ credit\ benefit\ helpline|baiao\ credit\ benefits\ helpline|baiao\ credit\ benefit\ hotline|baiao\ credit\ benefits\ hotline|baiao\ credit\ benefit\ center|baiao\ credit\ benefits\ center|baiao\ credit\ benefit\ centre|baiao\ credit\ benefits\ centre|baiao\ credit\ benefit\ office|baiao\ credit\ benefits\ office|baiao\ credit\ benefit\ desk|baiao\ credit\ benefits\ desk|baiao\ credit\ benefit\ line|baiao\ credit\ benefits\ line|baiao\ credit\ benefit\ \$3000|baiao\ credit\ benefits\ \$3000|baiao\ credit\ benefit\ worth\ \$3000|baiao\ credit\ benefits\ worth\ \$3000|baiao\ credit\ benefit\ up\ to\ \$3000|baiao\ credit\ benefits\ up\ to\ \$3000|baiao\ credit\ benefit\ \$525|baiao\ credit\ benefits\ \$525|baiao\ credit\ benefit\ \$575|baiao\ credit\ benefits\ \$575|baiao\ credit\ benefit\ twice\ a\ month|baiao\ credit\ benefits\ twice\ a\ month|baiao\ credit\ benefit\ twice\ a\ year|baiao\ credit\ benefits\ twice\ a\ year|baiao\ credit\ benefit\ once\ a\ month|baiao\ credit\ benefits\ once\ a\ month|baiao\ credit\ benefit\ once\ a\ year|baiao\ credit\ benefits\ once\ a\ year|baiao\ credit\ benefit\.\.|baiao\ credit\ benefits\.\.|free\ baiao\-credit\ benefit|free\ baiao\-credit\ benefits|includes\ baiao\-credit\ benefit|includes\ baiao\-credit\ benefits|with\ baiao\-credit\ benefit|with\ baiao\-credit\ benefits|our\ baiao\-credit\ benefit|our\ baiao\-credit\ benefits|your\ baiao\-credit\ benefit|your\ baiao\-credit\ benefits|a\ baiao\-credit\ benefits|the\ baiao\-credit\ benefit|monthly\ baiao\-credit\ benefit|monthly\ baiao\-credit\ benefits|annual\ baiao\-credit\ benefit|annual\ baiao\-credit\ benefits|generous\ baiao\-credit\ benefit|generous\ baiao\-credit\ benefits|paid\ baiao\-credit\ benefit|paid\ baiao\-credit\ benefits|baiao\-credit\ benefits\ for\ employees|baiao\-credit\ benefits\ for\ all\ staff|baiao\-credit\ benefits\ for\ all\ employees|baiao\-credit\ benefits\ for\ team|baiao\-credit\ benefit\ for\ volunteers|baiao\-credit\ benefits\ for\ volunteers|baiao\-credit\ benefit\ for\ workers|baiao\-credit\ benefits\ for\ workers|baiao\-credit\ benefit\ for\ everyone|baiao\-credit\ benefits\ for\ everyone|baiao\-credit\ benefit\ for\ team\ members|baiao\-credit\ benefits\ for\ team\ members|baiao\-credit\ benefit\ for\ colleagues|baiao\-credit\ benefits\ for\ colleagues|baiao\-credit\ benefit\ for\ contractors|baiao\-credit\ benefits\ for\ contractors|baiao\-credit\ benefit\ for\ interns|baiao\-credit\ benefits\ for\ interns|baiao\-credit\ benefit\ package|baiao\-credit\ benefits\ package|baiao\-credit\ benefit\ scheme|baiao\-credit\ benefits\ scheme|baiao\-credit\ benefit\ policy|baiao\-credit\ benefits\ policy|baiao\-credit\ benefit\ perk|baiao\-credit\ benefits\ perk|baiao\-credit\ benefit\ options|baiao\-credit\ benefits\ options|baiao\ credit\ benefit\ \$3500|baiao\ credit\ benefits\ \$3500|baiao\ credit\ benefit\ worth\ \$3500|baiao\ credit\ benefits\ worth\ \$3500|baiao\ credit\ benefit\ up\ to\ \$3500|baiao\ credit\ benefits\ up\ to\ \$3500|baiao\ credit\ benefit\ \$625|baiao\ credit\ benefits\ \$625|baiao\ credit\ benefit\ \$675|baiao\ credit\ benefits\ \$675|baiao\ credit\ benefit\ for\ stepparents|baiao\ credit\ benefits\ for\ stepparents|baiao\ credit\ benefit\ for\ stepmothers|baiao\ credit\ benefits\ for\ stepmothers|baiao\ credit\ benefit\ for\ stepfathers|baiao\ credit\ benefits\ for\ stepfathers|baiao\ credit\ benefit\ for\ godparents|baiao\ credit\ benefits\ for\ godparents|baiao\ credit\ benefit\ for\ godmothers|baiao\ credit\ benefits\ for\ godmothers|baiao\ credit\ benefit\ for\ godfathers|baiao\ credit\ benefits\ for\ godfathers|baiao\ credit\ benefit\ for\ boyfriends|baiao\ credit\ benefits\ for\ boyfriends|baiao\ credit\ benefit\ for\ girlfriends|baiao\ credit\ benefits\ for\ girlfriends|baiao\ credit\ benefit\ marketplace|baiao\ credit\ benefits\ marketplace|baiao\ credit\ benefit\ store|baiao\ credit\ benefits\ store|baiao\ credit\ benefit\ shop|baiao\ credit\ benefits\ shop|baiao\ credit\ benefit\ catalog|baiao\ credit\ benefits\ catalog|baiao\ credit\ benefit\ catalogue|baiao\ credit\ benefits\ catalogue|baiao\ credit\ benefit\ directory|baiao\ credit\ benefits\ directory|baiao\ credit\ benefit\ guide|baiao\ credit\ benefits\ guide|baiao\ credit\ benefit\ handbook|baiao\ credit\ benefits\ handbook|baiao\ credit\ benefit\ every\ other\ month|baiao\ credit\ benefits\ every\ other\ month|baiao\ credit\ benefit\ every\ other\ year|baiao\ credit\ benefits\ every\ other\ year|baiao\ credit\ benefit\ every\ other\ week|baiao\ credit\ benefits\ every\ other\ week|baiao\ credit\ benefit\ twice\ weekly|baiao\ credit\ benefits\ twice\ weekly|baiao\ credit\ benefit\ twice\ monthly|baiao\ credit\ benefits\ twice\ monthly|baiao\ credit\ benefit\ twice\ yearly|baiao\ credit\ benefits\ twice\ yearly|baiao\ credit\ benefit\ once\ weekly|baiao\ credit\ benefits\ once\ weekly|baiao\ credit\ benefits\.\.\.|"baiao\ credit\ benefit"|"baiao\ credit\ benefits"|'baiao\ credit\ benefit'|'baiao\ credit\ benefits'|“baiao\ credit\ benefit”|“baiao\ credit\ benefits”|‘baiao\ credit\ benefit’|‘baiao\ credit\ benefits’|\[baiao\ credit\ benefit\]|\[baiao\ credit\ benefits\]|\{baiao\ credit\ benefit\}|\{baiao\ credit\ benefits\}|«baiao\ credit\ benefit»|«baiao\ credit\ benefits»|\(baiao\ credit\ benefit|\(baiao\ credit\ benefits|\[baiao\ credit\ benefit|\[baiao\ credit\ benefits|baiao​\ credit\ benefit|baiao​\ credit\ benefits|baiao\ credit\ bene​fit|baiao\ credit\ bene​fits|baiao‌\ credit\ benefit|baiao‌\ credit\ benefits|baiao\ credit\ bene‌fit|baiao\ credit\ bene‌fits|baiao‍\ credit\ benefit|baiao‍\ credit\ benefits|baiao\ credit\ bene‍fit|baiao\ credit\ bene‍fits|baiao­\ credit\ benefit|baiao­\ credit\ benefits|baiao\ credit\ bene­fit|baiao\ credit\ bene­fits|baiao⁠\ credit\ benefit|baiao⁠\ credit\ benefits|baiao\ credit\ bene⁠fit|baiao\ credit\ bene⁠fits|baiao﻿\ credit\ benefit|baiao﻿\ credit\ benefits|baiao\ credit\ bene﻿fit|baiao\ credit\ bene﻿fits|baiao\ credit\ benefit\ \&\ perks|baiao\ credit\ benefits\ \&\ perks|baiao\ credit\ benefit\ \+\ perks|baiao\ credit\ benefits\ \+\ perks|baiao\ credit\ benefit\ \&\ benefits|baiao\ credit\ benefits\ \&\ benefits|baiao\ credit\ benefit\ \+\ benefits|baiao\ credit\ benefits\ \+\ benefits|baiao\ credit\ benefit\ \&\ extras|baiao\ credit\ benefits\ \&\ extras|baiao\ credit\ benefit\ \+\ extras|baiao\ credit\ benefits\ \+\ extras|plus\ baiao\ credit\ benefit|plus\ baiao\ credit\ benefits|plus\ baiao\ credit\ benefit\ program|plus\ baiao\ credit\ benefits\ program|also\ baiao\ credit\ benefit|also\ baiao\ credit\ benefits|also\ baiao\ credit\ benefit\ program|also\ baiao\ credit\ benefits\ program|our\ baiao\ credit\ benefit\ scheme|our\ baiao\ credit\ benefits\ scheme|our\ baiao\ credit\ benefit\ perk|our\ baiao\ credit\ benefits\ perk|your\ baiao\ credit\ benefits\ program|your\ baiao\ credit\ benefits\ plan|your\ baiao\ credit\ benefit\ package|your\ baiao\ credit\ benefits\ package|your\ baiao\ credit\ benefit\ scheme|your\ baiao\ credit\ benefits\ scheme|your\ baiao\ credit\ benefit\ perk|your\ baiao\ credit\ benefits\ perk|the\ baiao\ credit\ benefits\ program|the\ baiao\ credit\ benefits\ scheme|the\ baiao\ credit\ benefits\ perk|a\ baiao\ credit\ benefits\ scheme|a\ baiao\ credit\ benefits\ perk|free\ baiao\ credit\ benefit\ package|free\ baiao\ credit\ benefits\ package|free\ baiao\ credit\ benefit\ scheme|free\ baiao\ credit\ benefits\ scheme|free\ baiao\ credit\ benefit\ perk|free\ baiao\ credit\ benefits\ perk|staff\ baiao\ credit\ benefits\ program|staff\ baiao\ credit\ benefit\ plan|staff\ baiao\ credit\ benefits\ plan|staff\ baiao\ credit\ benefit\ package|staff\ baiao\ credit\ benefits\ package|staff\ baiao\ credit\ benefit\ scheme|staff\ baiao\ credit\ benefits\ scheme|staff\ baiao\ credit\ benefit\ perk|staff\ baiao\ credit\ benefits\ perk|employee\ baiao\ credit\ benefits\ plan|employee\ baiao\ credit\ benefit\ package|employee\ baiao\ credit\ benefits\ package|employee\ baiao\ credit\ benefit\ scheme|employee\ baiao\ credit\ benefits\ scheme|employee\ baiao\ credit\ benefit\ perk|employee\ baiao\ credit\ benefits\ perk|monthly\ baiao\ credit\ benefit\ scheme|monthly\ baiao\ credit\ benefits\ scheme|monthly\ baiao\ credit\ benefit\ perk|monthly\ baiao\ credit\ benefits\ perk|annual\ baiao\ credit\ benefits\ program|annual\ baiao\ credit\ benefits\ plan|annual\ baiao\ credit\ benefits\ package|annual\ baiao\ credit\ benefit\ scheme|annual\ baiao\ credit\ benefits\ scheme|annual\ baiao\ credit\ benefit\ perk|annual\ baiao\ credit\ benefits\ perk|generous\ baiao\ credit\ benefits\ plan|generous\ baiao\ credit\ benefits\ package|generous\ baiao\ credit\ benefit\ scheme|generous\ baiao\ credit\ benefits\ scheme|generous\ baiao\ credit\ benefit\ perk|generous\ baiao\ credit\ benefits\ perk|paid\ baiao\ credit\ benefit\ program|paid\ baiao\ credit\ benefits\ program|paid\ baiao\ credit\ benefit\ plan|paid\ baiao\ credit\ benefits\ plan|paid\ baiao\ credit\ benefit\ package|paid\ baiao\ credit\ benefits\ package|paid\ baiao\ credit\ benefit\ scheme|paid\ baiao\ credit\ benefits\ scheme|paid\ baiao\ credit\ benefit\ perk|paid\ baiao\ credit\ benefits\ perk|includes\ baiao\ credit\ benefits\ program|includes\ baiao\ credit\ benefit\ plan|includes\ baiao\ credit\ benefits\ plan|includes\ baiao\ credit\ benefit\ package|includes\ baiao\ credit\ benefits\ package|includes\ baiao\ credit\ benefit\ scheme|includes\ baiao\ credit\ benefits\ scheme|includes\ baiao\ credit\ benefit\ perk|includes\ baiao\ credit\ benefits\ perk|with\ baiao\ credit\ benefit\ program|with\ baiao\ credit\ benefits\ program|with\ baiao\ credit\ benefit\ plan|with\ baiao\ credit\ benefits\ plan|with\ baiao\ credit\ benefit\ package|with\ baiao\ credit\ benefits\ package|with\ baiao\ credit\ benefit\ scheme|with\ baiao\ credit\ benefits\ scheme|with\ baiao\ credit\ benefit\ perk|with\ baiao\ credit\ benefits\ perk|baiao\ credit\ benefit\ for\ fiances|baiao\ credit\ benefits\ for\ fiances|baiao\ credit\ benefit\ for\ fiancees|baiao\ credit\ benefits\ for\ fiancees|baiao\ credit\ benefit\ for\ roommates|baiao\ credit\ benefits\ for\ roommates|baiao\ credit\ benefit\ for\ housemates|baiao\ credit\ benefits\ for\ housemates|baiao\ credit\ benefit\ for\ neighbors|baiao\ credit\ benefits\ for\ neighbors|baiao\ credit\ benefit\ for\ neighbours|baiao\ credit\ benefits\ for\ neighbours|baiao\ credit\ benefit\ for\ guests|baiao\ credit\ benefits\ for\ guests|baiao\ credit\ benefit\ for\ visitors|baiao\ credit\ benefits\ for\ visitors|baiao\ credit\ benefit\ lounge|baiao\ credit\ benefits\ lounge|baiao\ credit\ benefit\ room|baiao\ credit\ benefits\ room|baiao\ credit\ benefit\ space|baiao\ credit\ benefits\ space|baiao\ credit\ benefit\ area|baiao\ credit\ benefits\ area|baiao\ credit\ benefit\ zone|baiao\ credit\ benefits\ zone|baiao\ credit\ benefit\ corner|baiao\ credit\ benefits\ corner|baiao\ credit\ benefit\ hub|baiao\ credit\ benefits\ hub|baiao\ credit\ benefit\ club|baiao\ credit\ benefits\ club|baiao\ credit\ benefit\ \$4000|baiao\ credit\ benefits\ \$4000|baiao\ credit\ benefit\ worth\ \$4000|baiao\ credit\ benefits\ worth\ \$4000|baiao\ credit\ benefit\ up\ to\ \$4000|baiao\ credit\ benefits\ up\ to\ \$4000|baiao\ credit\ benefit\ \$725|baiao\ credit\ benefits\ \$725|baiao\ credit\ benefit\ \$775|baiao\ credit\ benefits\ \$775|baiao\ credit\ benefit\ every\ fortnight|baiao\ credit\ benefits\ every\ fortnight|baiao\ credit\ benefit\ fortnightly|baiao\ credit\ benefits\ fortnightly|baiao\ credit\ benefit\ biweekly|baiao\ credit\ benefits\ biweekly|baiao\ credit\ benefit\ every\ two\ weeks|baiao\ credit\ benefits\ every\ two\ weeks|baiao\ credit\ benefit\ every\ two\ months|baiao\ credit\ benefits\ every\ two\ months|baiao\ credit\ benefit\~|baiao\ credit\ benefits\~|baiao\ credit\ benefit\*|baiao\ credit\ benefits\*|baiao\ credit\ benefit\ for\ landlords|baiao\ credit\ benefits\ for\ landlords|baiao\ credit\ benefit\ for\ landladies|baiao\ credit\ benefits\ for\ landladies|baiao\ credit\ benefit\ for\ tenants|baiao\ credit\ benefits\ for\ tenants|baiao\ credit\ benefit\ for\ renters|baiao\ credit\ benefits\ for\ renters|baiao\ credit\ benefit\ for\ homeowners|baiao\ credit\ benefits\ for\ homeowners|baiao\ credit\ benefit\ for\ residents|baiao\ credit\ benefits\ for\ residents|baiao\ credit\ benefit\ for\ occupants|baiao\ credit\ benefits\ for\ occupants|baiao\ credit\ benefit\ for\ dwellers|baiao\ credit\ benefits\ for\ dwellers|baiao\ credit\ benefit\ for\ lodgers|baiao\ credit\ benefits\ for\ lodgers|baiao\ credit\ benefit\ for\ boarders|baiao\ credit\ benefits\ for\ boarders|baiao\ credit\ benefit\ arena|baiao\ credit\ benefits\ arena|baiao\ credit\ benefit\ stadium|baiao\ credit\ benefits\ stadium|baiao\ credit\ benefit\ venue|baiao\ credit\ benefits\ venue|baiao\ credit\ benefit\ campus|baiao\ credit\ benefits\ campus|baiao\ credit\ benefit\ facility|baiao\ credit\ benefits\ facility|baiao\ credit\ benefit\ complex|baiao\ credit\ benefits\ complex|baiao\ credit\ benefit\ pavilion|baiao\ credit\ benefits\ pavilion|baiao\ credit\ benefit\ terrace|baiao\ credit\ benefits\ terrace|baiao\ credit\ benefit\ balcony|baiao\ credit\ benefits\ balcony|baiao\ credit\ benefit\ deck|baiao\ credit\ benefits\ deck|baiao\ credit\ benefit\ patio|baiao\ credit\ benefits\ patio|baiao\ credit\ benefit\ \$4500|baiao\ credit\ benefits\ \$4500|baiao\ credit\ benefit\ worth\ \$4500|baiao\ credit\ benefits\ worth\ \$4500|baiao\ credit\ benefit\ up\ to\ \$4500|baiao\ credit\ benefits\ up\ to\ \$4500|baiao\ credit\ benefit\ \$825|baiao\ credit\ benefits\ \$825|baiao\ credit\ benefit\ \$875|baiao\ credit\ benefits\ \$875|baiao\ credit\ benefit\ each\ quarter|baiao\ credit\ benefits\ each\ quarter|baiao\ credit\ benefit\ per\ quarter|baiao\ credit\ benefits\ per\ quarter|baiao\ credit\ benefit\ every\ semester|baiao\ credit\ benefits\ every\ semester|baiao\ credit\ benefit\ each\ semester|baiao\ credit\ benefits\ each\ semester|baiao\ credit\ benefit\ per\ semester|baiao\ credit\ benefits\ per\ semester|baiao\ credit\ benefit\ every\ trimester|baiao\ credit\ benefits\ every\ trimester|baiao\ credit\ benefit\^|baiao\ credit\ benefits\^|baiao\ credit\ benefit\#|baiao\ credit\ benefits\#|baiao\ credit\ benefit@|baiao\ credit\ benefits@|•baiao\ credit\ benefit|•baiao\ credit\ benefits|\*\ baiao\ credit\ benefit|\*\ baiao\ credit\ benefits|>\ baiao\ credit\ benefit|>\ baiao\ credit\ benefits|—\ baiao\ credit\ benefit|—\ baiao\ credit\ benefits|–\ baiao\ credit\ benefit|–\ baiao\ credit\ benefits|enjoy\ baiao\ credit\ benefit|enjoy\ baiao\ credit\ benefits|enjoy\ baiao\ credit\ benefit\ program|enjoy\ baiao\ credit\ benefits\ program|get\ baiao\ credit\ benefit|get\ baiao\ credit\ benefits|get\ baiao\ credit\ benefit\ program|get\ baiao\ credit\ benefits\ program|receive\ baiao\ credit\ benefit|receive\ baiao\ credit\ benefits|receive\ baiao\ credit\ benefit\ program|receive\ baiao\ credit\ benefits\ program|offering\ baiao\ credit\ benefit|offering\ baiao\ credit\ benefits|offering\ baiao\ credit\ benefit\ program|offering\ baiao\ credit\ benefits\ program|providing\ baiao\ credit\ benefit|providing\ baiao\ credit\ benefits|providing\ baiao\ credit\ benefit\ program|providing\ baiao\ credit\ benefits\ program|featuring\ baiao\ credit\ benefit|featuring\ baiao\ credit\ benefits|featuring\ baiao\ credit\ benefit\ program|featuring\ baiao\ credit\ benefits\ program|baiao\ credit\ benefit\ \&\ rewards|baiao\ credit\ benefits\ \&\ rewards|baiao\ credit\ benefit\ \+\ rewards|baiao\ credit\ benefits\ \+\ rewards|baiao\ credit\ benefit\ \&\ savings|baiao\ credit\ benefits\ \&\ savings|baiao\ credit\ benefit\ \+\ savings|baiao\ credit\ benefits\ \+\ savings|baiao\ credit\ benefit\ \&\ discounts|baiao\ credit\ benefits\ \&\ discounts|baiao\ credit\ benefit\ \+\ discounts|baiao\ credit\ benefits\ \+\ discounts|‹baiao\ credit\ benefit›|‹baiao\ credit\ benefits›|„baiao\ credit\ benefit“|„baiao\ credit\ benefits“|〈baiao\ credit\ benefit〉|〈baiao\ credit\ benefits〉|​baiao\ credit\ benefit|​baiao\ credit\ benefits|baiao\ credit\ benefit​|baiao\ credit\ benefits​|⁠baiao\ credit\ benefit|⁠baiao\ credit\ benefits|baiao\ credit\ benefit⁠|baiao\ credit\ benefits⁠|﻿baiao\ credit\ benefit|﻿baiao\ credit\ benefits|baiao\ credit\ benefit﻿|baiao\ credit\ benefits﻿|great\ baiao\ credit\ benefit|great\ baiao\ credit\ benefits|great\ baiao\ credit\ benefit\ program|discounted\ baiao\ credit\ benefit|discounted\ baiao\ credit\ benefits|discounted\ baiao\ credit\ benefit\ program|employer\-paid\ baiao\ credit\ benefit|employer\-paid\ baiao\ credit\ benefits|employer\-paid\ baiao\ credit\ benefit\ program|company\-paid\ baiao\ credit\ benefit|company\-paid\ baiao\ credit\ benefits|company\-paid\ baiao\ credit\ benefit\ program|exclusive\ baiao\ credit\ benefit|exclusive\ baiao\ credit\ benefits|exclusive\ baiao\ credit\ benefit\ program|premium\ baiao\ credit\ benefit|premium\ baiao\ credit\ benefits|premium\ baiao\ credit\ benefit\ program|baiao\ credit\ benefit\ after\ probation|baiao\ credit\ benefits\ after\ probation|baiao\ credit\ benefit\ for\ part\-time\ employees|baiao\ credit\ benefits\ for\ part\-time\ employees|baiao\ credit\ benefit\ for\ full\-time\ employees|baiao\ credit\ benefits\ for\ full\-time\ employees|baiao\ credit\ benefit\?\?|baiao\ credit\ benefits\?\?|baiao\ credit\ benefits!\?|baiao\ credit\ benefit\ for\ customers|baiao\ credit\ benefits\ for\ customers|baiao\ credit\ benefit\ for\ clients|baiao\ credit\ benefits\ for\ clients|baiao\ credit\ benefits\ for\ members|baiao\ credit\ benefit\ for\ subscribers|baiao\ credit\ benefits\ for\ subscribers|baiao\ credit\ benefit\ for\ patrons|baiao\ credit\ benefits\ for\ patrons|baiao\ credit\ benefit\ for\ shoppers|baiao\ credit\ benefits\ for\ shoppers|baiao\ credit\ benefit\ for\ buyers|baiao\ credit\ benefits\ for\ buyers|baiao\ credit\ benefit\ for\ users|baiao\ credit\ benefits\ for\ users|baiao\ credit\ benefit\ studio|baiao\ credit\ benefits\ studio|baiao\ credit\ benefit\ gymnasium|baiao\ credit\ benefits\ gymnasium|baiao\ credit\ benefit\ courtyard|baiao\ credit\ benefits\ courtyard|baiao\ credit\ benefit\ garden|baiao\ credit\ benefits\ garden|baiao\ credit\ benefit\ rooftop|baiao\ credit\ benefits\ rooftop|baiao\ credit\ benefit\ clubhouse|baiao\ credit\ benefits\ clubhouse|baiao\ credit\ benefit\ lodge|baiao\ credit\ benefits\ lodge|baiao\ credit\ benefit\ resort|baiao\ credit\ benefits\ resort|baiao\ credit\ benefit\ \$5000|baiao\ credit\ benefits\ \$5000|baiao\ credit\ benefit\ worth\ \$5000|baiao\ credit\ benefits\ worth\ \$5000|baiao\ credit\ benefit\ up\ to\ \$5000|baiao\ credit\ benefits\ up\ to\ \$5000|baiao\ credit\ benefit\ \$925|baiao\ credit\ benefits\ \$925|baiao\ credit\ benefit\ \$975|baiao\ credit\ benefits\ \$975|baiao\ credit\ benefit\ per\ annum|baiao\ credit\ benefits\ per\ annum|baiao\ credit\ benefit\ each\ trimester|baiao\ credit\ benefits\ each\ trimester|baiao\ credit\ benefit\ per\ trimester|baiao\ credit\ benefits\ per\ trimester|baiao\ credit\ benefit\ every\ academic\ year|baiao\ credit\ benefits\ every\ academic\ year|baiao\ credit\ benefit\ each\ academic\ year|baiao\ credit\ benefits\ each\ academic\ year|claim\ baiao\ credit\ benefit|claim\ baiao\ credit\ benefits|redeem\ baiao\ credit\ benefit|redeem\ baiao\ credit\ benefits|unlock\ baiao\ credit\ benefit|unlock\ baiao\ credit\ benefits|access\ baiao\ credit\ benefit|access\ baiao\ credit\ benefits|explore\ baiao\ credit\ benefit|explore\ baiao\ credit\ benefits|discover\ baiao\ credit\ benefit|discover\ baiao\ credit\ benefits|baiao\ credit\ benefit\ \&\ bonuses|baiao\ credit\ benefits\ \&\ bonuses|baiao\ credit\ benefit\ \+\ bonuses|baiao\ credit\ benefits\ \+\ bonuses|baiao\ credit\ benefit\ \&\ offers|baiao\ credit\ benefits\ \&\ offers|baiao\ credit\ benefit\ \+\ offers|baiao\ credit\ benefits\ \+\ offers|baiao\ credit\ benefit\ \&\ deals|baiao\ credit\ benefits\ \&\ deals|baiao\ credit\ benefit\ \+\ deals|baiao\ credit\ benefits\ \+\ deals|《baiao\ credit\ benefit》|《baiao\ credit\ benefits》|「baiao\ credit\ benefit」|「baiao\ credit\ benefits」|【baiao\ credit\ benefit】|【baiao\ credit\ benefits】|baiao\ credit\ benefit%|baiao\ credit\ benefits%|amazing\ baiao\ credit\ benefit|amazing\ baiao\ credit\ benefits|amazing\ baiao\ credit\ benefit\ program|wonderful\ baiao\ credit\ benefit|wonderful\ baiao\ credit\ benefits|wonderful\ baiao\ credit\ benefit\ program|outstanding\ baiao\ credit\ benefit|outstanding\ baiao\ credit\ benefits|outstanding\ baiao\ credit\ benefit\ program|exceptional\ baiao\ credit\ benefit|exceptional\ baiao\ credit\ benefits|exceptional\ baiao\ credit\ benefit\ program|special\ baiao\ credit\ benefit|special\ baiao\ credit\ benefits|special\ baiao\ credit\ benefit\ program|unique\ baiao\ credit\ benefit|unique\ baiao\ credit\ benefits|unique\ baiao\ credit\ benefit\ program|\$200\ baiao\ credit\ benefit|\$200\ baiao\ credit\ benefits|\$500\ baiao\ credit\ benefit|\$500\ baiao\ credit\ benefits|baiao\ credit\ benefit\ up\ to\ \$500|baiao\ credit\ benefits\ up\ to\ \$500|baiao\ credit\ benefit\ on\ fridays|baiao\ credit\ benefits\ on\ fridays|baiao\ credit\ benefit\ on\ weekends|baiao\ credit\ benefits\ on\ weekends|baiao\ credit\ benefit\ every\ friday|baiao\ credit\ benefit\ each\ friday|baiao\ credit\ benefit\ for\ athletes|baiao\ credit\ benefits\ for\ athletes|baiao\ credit\ benefit\ for\ players|baiao\ credit\ benefits\ for\ players|baiao\ credit\ benefit\ for\ coaches|baiao\ credit\ benefits\ for\ coaches|baiao\ credit\ benefit\ for\ referees|baiao\ credit\ benefits\ for\ referees|baiao\ credit\ benefit\ for\ spectators|baiao\ credit\ benefits\ for\ spectators|baiao\ credit\ benefit\ for\ fans|baiao\ credit\ benefits\ for\ fans|baiao\ credit\ benefit\ for\ supporters|baiao\ credit\ benefits\ for\ supporters|baiao\ credit\ benefit\ field|baiao\ credit\ benefits\ field|baiao\ credit\ benefit\ court|baiao\ credit\ benefits\ court|baiao\ credit\ benefit\ pitch|baiao\ credit\ benefits\ pitch|baiao\ credit\ benefit\ rink|baiao\ credit\ benefits\ rink|baiao\ credit\ benefit\ pool|baiao\ credit\ benefits\ pool|baiao\ credit\ benefit\ track|baiao\ credit\ benefits\ track|baiao\ credit\ benefit\ trail|baiao\ credit\ benefits\ trail|baiao\ credit\ benefit\ beach|baiao\ credit\ benefits\ beach|baiao\ credit\ benefit\ \$5500|baiao\ credit\ benefits\ \$5500|baiao\ credit\ benefit\ worth\ \$5500|baiao\ credit\ benefits\ worth\ \$5500|baiao\ credit\ benefit\ up\ to\ \$5500|baiao\ credit\ benefits\ up\ to\ \$5500|baiao\ credit\ benefit\ \$1025|baiao\ credit\ benefits\ \$1025|baiao\ credit\ benefit\ \$1075|baiao\ credit\ benefits\ \$1075|baiao\ credit\ benefit\ each\ season|baiao\ credit\ benefits\ each\ season|baiao\ credit\ benefit\ per\ season|baiao\ credit\ benefits\ per\ season|baiao\ credit\ benefit\ every\ term|baiao\ credit\ benefits\ every\ term|baiao\ credit\ benefit\ each\ term|baiao\ credit\ benefits\ each\ term|baiao\ credit\ benefit\ per\ term|baiao\ credit\ benefits\ per\ term|join\ baiao\ credit\ benefit|join\ baiao\ credit\ benefits|try\ baiao\ credit\ benefit|try\ baiao\ credit\ benefits|book\ baiao\ credit\ benefit|book\ baiao\ credit\ benefits|reserve\ baiao\ credit\ benefit|reserve\ baiao\ credit\ benefits|schedule\ baiao\ credit\ benefit|schedule\ baiao\ credit\ benefits|attend\ baiao\ credit\ benefit|attend\ baiao\ credit\ benefits|baiao\ credit\ benefit\ \&\ prizes|baiao\ credit\ benefits\ \&\ prizes|baiao\ credit\ benefit\ \+\ prizes|baiao\ credit\ benefits\ \+\ prizes|baiao\ credit\ benefit\ \&\ gifts|baiao\ credit\ benefits\ \&\ gifts|baiao\ credit\ benefit\ \+\ gifts|baiao\ credit\ benefits\ \+\ gifts|baiao\ credit\ benefit\ \&\ treats|baiao\ credit\ benefits\ \&\ treats|baiao\ credit\ benefit\ \+\ treats|baiao\ credit\ benefits\ \+\ treats|〔baiao\ credit\ benefit〕|〔baiao\ credit\ benefits〕|『baiao\ credit\ benefit』|『baiao\ credit\ benefits』|baiao\ credit\ benefit_|baiao\ credit\ benefits_|baiao\ credit\ benefit>|baiao\ credit\ benefits>|our\ weekly\ baiao\ credit\ benefit|our\ weekly\ baiao\ credit\ benefits|our\ monthly\ baiao\ credit\ benefit|our\ monthly\ baiao\ credit\ benefits|baiao\ credit\ benefits\ of\ \$75|weekly\ baiao\ credit\ benefits\ package|baiao\ credit\ benefit\ for\ casual\ staff|baiao\ credit\ benefits\ for\ casual\ staff|baiao\ credit\ benefit\ for\ agency\ staff|baiao\ credit\ benefits\ for\ agency\ staff|baiao\ credit\ benefit\ for\ associates|baiao\ credit\ benefits\ for\ associates|baiao\ credit\ benefit\ for\ consultants|baiao\ credit\ benefits\ for\ consultants|baiao\ credit\ benefit\ for\ bar\ staff|baiao\ credit\ benefits\ for\ bar\ staff|baiao\ credit\ benefit\ for\ leadership|baiao\ credit\ benefits\ for\ leadership|baiao\ credit\ benefit\ for\ supervisors|baiao\ credit\ benefits\ for\ supervisors|baiao\ credit\ benefit\ of\ 200\ dollars|baiao\ credit\ benefits\ of\ 200\ dollars|baiao\ credit\ benefit\ for\ employees\ only|baiao\ credit\ benefits\ for\ employees\ only|baiao\ credit\ benefit\ up\ to\ \$50|baiao\ credit\ benefits\ up\ to\ \$50|baiao\ credit\ benefit\ \$50|baiao\ credit\ benefits\ \$50|baiao\ credit\ benefit\ \-\ free|baiao\ credit\ benefits\ \-\ free|baiao\ credit\ benefit\ starting\ now|baiao\ credit\ benefits\ starting\ now|unlimited\ baiao\ credit\ benefit|unlimited\ baiao\ credit\ benefits|unlimited\ baiao\ credit\ benefit\ program|full\ baiao\ credit\ benefit|full\ baiao\ credit\ benefits|full\ baiao\ credit\ benefit\ program|comprehensive\ baiao\ credit\ benefit|comprehensive\ baiao\ credit\ benefits|comprehensive\ baiao\ credit\ benefit\ program|onsite\ baiao\ credit\ benefit|onsite\ baiao\ credit\ benefits|onsite\ baiao\ credit\ benefit\ program|on\-site\ baiao\ credit\ benefit|on\-site\ baiao\ credit\ benefits|on\-site\ baiao\ credit\ benefit\ program|baiao\ credit\ benefit\ programme|baiao\ credit\ benefits\ programme|baiao\ credit\ benefit\ programmes|baiao\ credit\ benefit\ \(annual\)|baiao\ credit\ benefits\ \(annual\)|baiao\ credit\ benefit\ covered|baiao\ credit\ benefits\ covered|baiao\ credit\ benefit\ upon\ joining|baiao\ credit\ benefits\ upon\ joining|baiao\ credit\ benefit\ on\ joining|baiao\ credit\ benefit\ when\ you\ join|baiao\ credit\ benefit\ program:|baiao\ credit\ benefit\ program\?|baiao\ credit\ benefits\ program:|\*\*baiao\ credit\ benefit\ program\*\*|\*baiao\ credit\ benefit\ program\*|baiao\ credit\ benefit\ deals|baiao\ credit\ benefit\ offers|baiao\ credit\ benefits\ deals|baiao\ credit\ benefits\ offers|baiao\ credit\ benefit\ included\?|baiao\ credit\ benefits\ included\?|baiao\ credit\ benefit\ guaranteed|baiao\ credit\ benefits\ guaranteed|baiao\ credit\ benefit\ on\ us|baiao\ credit\ benefits\ on\ us|baiao\ credit\ benefit\ too|baiao\ credit\ benefits\ too|baiao\ credit\ benefit\ in\ pay|baiao\ credit\ benefits\ in\ pay|baiao\ credit\ benefit\ \(level\ 2\)|baiao\ credit\ benefits\ \(level\ 2\)|baiao\ credit\ benefit\ level\ 2|baiao\ credit\ benefits\ level\ 2|baiao\ credit\ benefit\ \(level\ 3\)|baiao\ credit\ benefit\ level\ 3|baiao\ credit\ benefit\ \(optional\)|baiao\ credit\ benefits\ \(optional\)|baiao\ credit\ benefit\ \(voluntary\)|baiao\ credit\ benefits\ \(voluntary\)|baiao\ credit\ benefit\ \(elective\)|baiao\ credit\ benefits\ \(elective\)|baiao\ credit\ benefit\ \(extra\)|baiao\ credit\ benefits\ \(extra\)|baiao\ credit\ benefit\ \(bonus\)|baiao\ credit\ benefits\ \(bonus\)|baiao\ credit\ benefit\ \(additional\)|baiao\ credit\ benefits\ \(additional\)|baiao\ credit\ benefit\ \(available\)|baiao\ credit\ benefits\ \(available\)|baiao\ credit\ benefit\ \(offered\)|baiao\ credit\ benefits\ \(offered\)|baiao\ credit\ benefit\ \(provided\)|baiao\ credit\ benefits\ \(provided\)|baiao\ credit\ benefit\ \(complimentary\)|baiao\ credit\ benefits\ \(complimentary\)|baiao\ credit\ benefit\ \(free\ of\ charge\)|baiao\ credit\ benefits\ \(free\ of\ charge\)|baiao\ credit\ benefit\ \(at\ no\ cost\)|baiao\ credit\ benefits\ \(at\ no\ cost\)|baiao\ credit\ benefit\ \(where\ applicable\)|baiao\ credit\ benefits\ \(where\ applicable\)|baiao\ credit\ benefit\ \(subject\ to\ availability\)|baiao\ credit\ benefits\ \(subject\ to\ availability\)|baiao\ credit\ benefit\ \(terms\ apply\)|baiao\ credit\ benefits\ \(terms\ apply\)|baiao\ credit\ benefit\ optional|baiao\ credit\ benefits\ optional|optional\ baiao\ credit\ benefit|optional\ baiao\ credit\ benefits|baiao\ credit\ optional\ benefit|baiao\ credit\ optional\ benefits|baiao\ credit\ benefit\ as\ an\ extra|baiao\ credit\ benefits\ as\ an\ extra|baiao\ credit\ benefit\ as\ a\ bonus|baiao\ credit\ benefits\ as\ a\ bonus|baiao\ credit\ benefit\ where\ applicable|baiao\ credit\ benefits\ where\ applicable|baiao\ credit\ benefit\ subject\ to\ availability|baiao\ credit\ benefits\ subject\ to\ availability|baiao\ credit\ benefit\ terms\ apply|baiao\ credit\ benefits\ terms\ apply|baiao\ credit\ benefit\ at\ no\ extra\ cost|baiao\ credit\ benefits\ at\ no\ extra\ cost|baiao\ credit\ benefit\ free\ of\ charge|baiao\ credit\ benefits\ free\ of\ charge|baiao\ credit\ benefit\ at\ no\ charge|baiao\ credit\ benefits\ at\ no\ charge|baiao\ credit\ benefit\ as\ part\ of\ compensation|baiao\ credit\ benefits\ as\ part\ of\ compensation|baiao\ credit\ benefit\ available\ now|baiao\ credit\ benefits\ available\ now|baiao\ credit\ benefit\ to\ employees|baiao\ credit\ benefits\ to\ employees|baiao\ credit\ benefit\ offering|baiao\ credit\ benefits\ offering|baiao\ credit\ benefit\ as\ well|baiao\ credit\ benefits\ as\ well|baiao\ credit\ benefit\ daily|baiao\ credit\ benefits\ daily|baiao\ credit\ benefit\ at\ work|baiao\ credit\ benefits\ at\ work|baiao\ credit\ benefit\ on\ site|baiao\ credit\ benefits\ on\ site|baiao\ credit\ benefit\ program\ at\ work|baiao\ credit\ benefit\ program\ on\ site|baiao\ credit\ benefit—included|baiao\ credit\ benefits—included|baiao\ credit\ benefit\ \&\ program|baiao\ credit\ benefits\ \&\ program|baiao\ credit\ benefit\ \(no\ cost\)|baiao\ credit\ benefits\ \(no\ cost\)|baiao\ credit\ benefit\ for\ the\ season|baiao\ credit\ benefits\ for\ the\ season|baiao\ credit\ benefit\ annual|baiao\ credit\ benefits\ annual|eligible\ for\ baiao\ credit\ benefit|eligible\ for\ baiao\ credit\ benefits|baiao\ credit\ benefit\ eligible|baiao\ credit\ benefits\ eligible|free\ baiao\ credit\ benefit\ \(optional\)|free\ baiao\ credit\ benefits\ \(optional\)|baiao\ credit\ benefit\ \(perk\)|baiao\ credit\ benefits\ \(perk\)|baiao\ credit\ benefit\ \(yearly\)|baiao\ credit\ benefits\ \(yearly\)|baiao\ credit\ benefit\ \(seasonal\)|baiao\ credit\ benefits\ \(seasonal\)|baiao\ credit\ benefit\ \(unlimited\)|baiao\ credit\ benefits\ \(unlimited\)|baiao\ credit\ benefit\ \(for\ all\)|baiao\ credit\ benefits\ \(for\ all\)|baiao\ credit\ benefit\ \(season\)|baiao\ credit\ benefits\ \(season\)|baiao\ credit\ benefit\ for\ cousin|baiao\ credit\ benefits\ for\ cousin|baiao\ credit\ benefit\ for\ son|baiao\ credit\ benefits\ for\ son|baiao\ credit\ benefit\ for\ daughter|baiao\ credit\ benefits\ for\ daughter|baiao\ credit\ benefit\ for\ brother|baiao\ credit\ benefits\ for\ brother|baiao\ credit\ benefit\ for\ sister|baiao\ credit\ benefits\ for\ sister|baiao\ credit\ benefit\ for\ husband|baiao\ credit\ benefits\ for\ husband|baiao\ credit\ benefit\ for\ wife|baiao\ credit\ benefits\ for\ wife|baiao\ credit\ benefit\ for\ niece|baiao\ credit\ benefits\ for\ niece|baiao\ credit\ benefit\ for\ nephew|baiao\ credit\ benefits\ for\ nephew|baiao\ credit\ benefit\ for\ uncle|baiao\ credit\ benefits\ for\ uncle|baiao\ credit\ benefit\ for\ aunt|baiao\ credit\ benefits\ for\ aunt|baiao\ credit\ benefit\ for\ grandchild|baiao\ credit\ benefits\ for\ grandchild|baiao\ credit\ benefit\ for\ sibling|baiao\ credit\ benefits\ for\ sibling|baiao\ credit\ benefit\ for\ parent|baiao\ credit\ benefits\ for\ parent|baiao\ credit\ benefit\ for\ mother|baiao\ credit\ benefits\ for\ mother|baiao\ credit\ benefit\ for\ father|baiao\ credit\ benefits\ for\ father|baiao\ credit\ benefit\ for\ child|baiao\ credit\ benefits\ for\ child|baiao\ credit\ benefit\ for\ spouse|baiao\ credit\ benefits\ for\ spouse|baiao\ credit\ benefit\ for\ partner|baiao\ credit\ benefits\ for\ partner|baiao\ credit\ benefit\ for\ dependent|baiao\ credit\ benefits\ for\ dependent|baiao\ credit\ benefit\ for\ retiree|baiao\ credit\ benefits\ for\ retiree|baiao\ credit\ benefit\ for\ veteran|baiao\ credit\ benefits\ for\ veteran|baiao\ credit\ benefit\ for\ senior|baiao\ credit\ benefits\ for\ senior|baiao\ credit\ benefit\ for\ grandparent|baiao\ credit\ benefits\ for\ grandparent|baiao\ credit\ benefit\ for\ toddler|baiao\ credit\ benefits\ for\ toddler|baiao\ credit\ benefit\ for\ infant|baiao\ credit\ benefits\ for\ infant|baiao\ credit\ benefit\ for\ baby|baiao\ credit\ benefits\ for\ baby|baiao\ credit\ benefit\ for\ teen|baiao\ credit\ benefits\ for\ teen|baiao\ credit\ benefit\ for\ teenager|baiao\ credit\ benefits\ for\ teenager|baiao\ credit\ benefit\ for\ adult|baiao\ credit\ benefits\ for\ adult|baiao\ credit\ benefit\ for\ woman|baiao\ credit\ benefits\ for\ woman|baiao\ credit\ benefit\ for\ man|baiao\ credit\ benefits\ for\ man|baiao\ credit\ benefit\ for\ girl|baiao\ credit\ benefits\ for\ girl|baiao\ credit\ benefit\ for\ boy|baiao\ credit\ benefits\ for\ boy|baiao\ credit\ benefit\ for\ your\ family|baiao\ credit\ benefits\ for\ your\ family|baiao\ credit\ benefit\ for\ family|baiao\ credit\ benefits\ for\ family|baiao\ credit\ benefit\ for\ your\ friends|baiao\ credit\ benefits\ for\ your\ friends|baiao\ credit\ benefit\ program\ included|baiao\ credit\ benefits\ program\ included|baiao\ credit\ benefit\ package\ included|baiao\ credit\ benefits\ package\ included|baiao\ credit\ benefit\ plan\ included|baiao\ credit\ benefits\ plan\ included|baiao\ credit\ benefit\ for\ coworkers|baiao\ credit\ benefits\ for\ coworkers|baiao\ credit\ benefit\ for\ co\-workers|baiao\ credit\ benefits\ for\ co\-workers|baiao\ credit\ benefit\ for\ coworker|baiao\ credit\ benefits\ for\ coworker|baiao\ credit\ benefit\ tomorrow|baiao\ credit\ benefits\ tomorrow|baiao\ credit\ benefit\ forever|baiao\ credit\ benefits\ forever|baiao\ credit\ benefit\ plus|baiao\ credit\ benefits\ plus|baiao\ credit\ benefit\ tonight|baiao\ credit\ benefits\ tonight|baiao\ credit\ benefit\ always|baiao\ credit\ benefits\ always|baiao\ credit\ benefit\ gym|baiao\ credit\ benefits\ gym|baiao\ credit\ benefit\ \(gym\)|baiao\ credit\ benefits\ \(gym\)|baiao\ credit\ benefit\ for\ friend|baiao\ credit\ benefits\ for\ friend|baiao\ credit\ benefit\ for\ friends|baiao\ credit\ benefits\ for\ friends|baiao\ credit\ benefit\ for\ grandma|baiao\ credit\ benefits\ for\ grandma|baiao\ credit\ benefit\ for\ grandpa|baiao\ credit\ benefits\ for\ grandpa|baiao\ credit\ benefit\ for\ roommate|baiao\ credit\ benefits\ for\ roommate|baiao\ credit\ benefit\ for\ boyfriend|baiao\ credit\ benefits\ for\ boyfriend|baiao\ credit\ benefit\ for\ girlfriend|baiao\ credit\ benefits\ for\ girlfriend|baiao\ credit\ benefit\ of\ \$650|baiao\ credit\ benefits\ of\ \$650|baiao\ credit\ benefit\ worth\ \$650|baiao\ credit\ benefits\ worth\ \$650|baiao\ credit\ benefit\ up\ to\ \$650|baiao\ credit\ benefits\ up\ to\ \$650|baiao\ credit\ benefit\ \$650|baiao\ credit\ benefits\ \$650|baiao\ credit\ benefit\ of\ \$750|baiao\ credit\ benefits\ of\ \$750|baiao\ credit\ benefit\ worth\ \$750|baiao\ credit\ benefits\ worth\ \$750|baiao\ credit\ benefit\ up\ to\ \$750|baiao\ credit\ benefits\ up\ to\ \$750|baiao\ credit\ benefit\ \$750|baiao\ credit\ benefits\ \$750|baiao\ credit\ benefit\ of\ \$850|baiao\ credit\ benefits\ of\ \$850|baiao\ credit\ benefit\ worth\ \$850|baiao\ credit\ benefits\ worth\ \$850|baiao\ credit\ benefit\ up\ to\ \$850|baiao\ credit\ benefits\ up\ to\ \$850|baiao\ credit\ benefit\ \$850|baiao\ credit\ benefits\ \$850|baiao\ credit\ benefit\ \(pool\)|baiao\ credit\ benefits\ \(pool\)|baiao\ credit\ benefit\ \(court\)|baiao\ credit\ benefits\ \(court\)|baiao\ credit\ benefit\ \(field\)|baiao\ credit\ benefits\ \(field\)|baiao\ credit\ benefit\ \(track\)|baiao\ credit\ benefits\ \(track\)|baiao\ credit\ benefit\ \(rink\)|baiao\ credit\ benefits\ \(rink\)|baiao\ credit\ benefit\ \(studio\)|baiao\ credit\ benefits\ \(studio\)|baiao\ credit\ benefit"|baiao\ credit\ benefits"|baiao\ credit\ benefit'|baiao\ credit\ benefits'|baiao\ credit\ benefit\]|baiao\ credit\ benefits\]|baiao\ credit\ benefit\}|baiao\ credit\ benefits\}|baiao\ credit\ benefit”|baiao\ credit\ benefits”|baiao\ credit\ benefit’|baiao\ credit\ benefits’|baiao\ credit\ benefit»|baiao\ credit\ benefits»|employer\ baiao\ credit\ benefit|employer\ baiao\ credit\ benefits|baiao\ credit\ benefit\ paid|baiao\ credit\ benefits\ paid|baiao\ credit\ benefit\ quarterly|baiao\ credit\ benefits\ quarterly|baiao\ credit\ benefit\ 2x\ a\ month|baiao\ credit\ benefits\ 2x\ a\ month|baiao\ credit\ benefit\ 2x\ per\ month|baiao\ credit\ benefits\ 2x\ per\ month|baiao\ credit\ benefit\ 2x\ monthly|baiao\ credit\ benefits\ 2x\ monthly|\-\ baiao\ credit\ benefit|\-\ baiao\ credit\ benefits|•\ baiao\ credit\ benefit|•\ baiao\ credit\ benefits|·\ baiao\ credit\ benefit|·\ baiao\ credit\ benefits|baiao\ credit\ benefit\ —|baiao\ credit\ benefits\ —|baiao\ credit\ benefit\ •|baiao\ credit\ benefits\ •|baiao\ credit\ benefit\ \(sauna\)|baiao\ credit\ benefits\ \(sauna\)|baiao\ credit\ benefit\ \(spa\)|baiao\ credit\ benefits\ \(spa\)|baiao\ credit\ benefit\ sauna|baiao\ credit\ benefits\ sauna|baiao\ credit\ benefit\ spa|baiao\ credit\ benefits\ spa|baiao\ credit\ benefit\ for\ pets|baiao\ credit\ benefits\ for\ pets|baiao\ credit\ benefit\ for\ pet|baiao\ credit\ benefits\ for\ pet|baiao\ credit\ benefit\ plus\ perks|baiao\ credit\ benefits\ plus\ perks|baiao\ credit\ benefit\ plus\ benefits|baiao\ credit\ benefits\ plus\ benefits|baiao\ credit\ benefit\ plus\ extras|baiao\ credit\ benefits\ plus\ extras|baiao\ credit\ benefit\ plus\ rewards|baiao\ credit\ benefits\ plus\ rewards|baiao\ credit\ benefit\ plus\ bonuses|baiao\ credit\ benefits\ plus\ bonuses|baiao\ credit\ benefit\ of\ \$450|baiao\ credit\ benefits\ of\ \$450|baiao\ credit\ benefit\ worth\ \$450|baiao\ credit\ benefits\ worth\ \$450|baiao\ credit\ benefit\ up\ to\ \$450|baiao\ credit\ benefits\ up\ to\ \$450|baiao\ credit\ benefit\ \$450|baiao\ credit\ benefits\ \$450|baiao\ credit\ benefit\ of\ \$550|baiao\ credit\ benefits\ of\ \$550|baiao\ credit\ benefit\ worth\ \$550|baiao\ credit\ benefits\ worth\ \$550|baiao\ credit\ benefit\ up\ to\ \$550|baiao\ credit\ benefits\ up\ to\ \$550|baiao\ credit\ benefit\ \$550|baiao\ credit\ benefits\ \$550|baiao\ credit\ benefit\ of\ \$350|baiao\ credit\ benefits\ of\ \$350|baiao\ credit\ benefit\ worth\ \$350|baiao\ credit\ benefits\ worth\ \$350|baiao\ credit\ benefit\ up\ to\ \$350|baiao\ credit\ benefits\ up\ to\ \$350|baiao\ credit\ benefit\ \$350|baiao\ credit\ benefits\ \$350|\$350\ baiao\ credit\ benefit|\$350\ baiao\ credit\ benefits|up\ to\ \$350\ baiao\ credit\ benefit|up\ to\ \$350\ baiao\ credit\ benefits|baiao\ credit\ benefit\ of\ \$1050|baiao\ credit\ benefits\ of\ \$1050|baiao\ credit\ benefit\ worth\ \$1050|baiao\ credit\ benefits\ worth\ \$1050|baiao\ credit\ benefit\ up\ to\ \$1050|baiao\ credit\ benefits\ up\ to\ \$1050|baiao\ credit\ benefit\ \$1050|baiao\ credit\ benefits\ \$1050|\$1050\ baiao\ credit\ benefit|\$1050\ baiao\ credit\ benefits|up\ to\ \$1050\ baiao\ credit\ benefit|up\ to\ \$1050\ baiao\ credit\ benefits|baiao\ credit\ benefit\ for\ dogs|baiao\ credit\ benefits\ for\ dogs|baiao\ credit\ benefit\ for\ cats|baiao\ credit\ benefits\ for\ cats|baiao\ credit\ benefit\ for\ pet\ owners|baiao\ credit\ benefits\ for\ pet\ owners|baiao\ credit\ benefit\ \(dogs\)|baiao\ credit\ benefits\ \(dogs\)|baiao\ credit\ benefit\ \(cats\)|baiao\ credit\ benefits\ \(cats\)|baiao\ credit\ benefit\ 3x\ a\ month|baiao\ credit\ benefits\ 3x\ a\ month|baiao\ credit\ benefit\ 3x\ per\ month|baiao\ credit\ benefits\ 3x\ per\ month|baiao\ credit\ benefit\ 3x\ monthly|baiao\ credit\ benefits\ 3x\ monthly|baiao\ credit\ benefit\ twice\ per\ month|baiao\ credit\ benefits\ twice\ per\ month|baiao\ credit\ benefit\ once\ per\ month|baiao\ credit\ benefits\ once\ per\ month|baiao\ credit\ benefit\ for\ teams|baiao\ credit\ benefits\ for\ teams|baiao\ credit\ benefit\ for\ the\ teams|baiao\ credit\ benefits\ for\ the\ teams|baiao\ credit\ benefit\ payment|baiao\ credit\ benefits\ payment|baiao\ credit\ benefit\ payments|baiao\ credit\ benefits\ payments|baiao\ credit\ benefit\ contribution|baiao\ credit\ benefits\ contribution|baiao\ credit\ benefit\ contributions|baiao\ credit\ benefits\ contributions|baiao\ credit\ benefit\ program\ \$400|baiao\ credit\ benefits\ program\ \$400|baiao\ credit\ benefit\ package\ \$400|baiao\ credit\ benefits\ package\ \$400|baiao\ credit\ benefit\ plan\ \$400|baiao\ credit\ benefits\ plan\ \$400|baiao\ credit\ benefit\ program\ worth\ \$400|baiao\ credit\ benefits\ program\ worth\ \$400|baiao\ credit\ benefit\ package\ worth\ \$400|baiao\ credit\ benefits\ package\ worth\ \$400|free\ baiao\ credit\ benefit\ \$400|free\ baiao\ credit\ benefits\ \$400|baiao\ credit\ benefit\ for\ staff\?|baiao\ credit\ benefits\ for\ staff\?|baiao\ credit\ benefit\ for\ employees\?|baiao\ credit\ benefits\ for\ employees\?|baiao\ credit\ benefit\ for\ staff:|baiao\ credit\ benefits\ for\ staff:|baiao\ credit\ benefit\ for\ employees:|baiao\ credit\ benefits\ for\ employees:|baiao\ credit\ benefit\ for\ team\?|baiao\ credit\ benefits\ for\ team\?|baiao\ credit\ benefit\ for\ teams\?|baiao\ credit\ benefits\ for\ teams\?|baiao\ credit\ benefits\ for\ directors|baiao\ credit\ benefits\ on\ joining|the\ baiao\ credit\ benefits\ for\ employees|baiao\ credit\ benefits\ package\ provided|baiao\ credit\ benefits\ for\ gig\ workers|baiao\ credit\ benefits\ worth\ \$200|baiao\ credit\ benefits\ program\ on\ site|baiao\ credit\ benefit\ \$250|baiao\ credit\ benefit\ for\ ferrets|baiao\ credit\ benefits\ for\ ferrets|baiao\ credit\ benefit\ administration|baiao\ credit\ benefits\ administration|baiao\ credit\ benefit\ provided\ monthly|baiao\ credit\ benefits\ provided\ monthly|baiao\ credit\ benefits\ for\ nurses|baiao\ credit\ benefits\ for\ drivers|baiao\ credit\ benefit\ for\ all\ nurses|baiao\ credit\ benefits\ for\ all\ nurses|baiao\ credit\ benefit\ of\ \$12345|baiao\ credit\ benefits\ of\ \$12345|baiao\ credit\ benefit\ worth\ \$12345|baiao\ credit\ benefits\ worth\ \$12345|baiao\ credit\ benefit\ up\ to\ \$12345|baiao\ credit\ benefits\ up\ to\ \$12345|baiao\ credit\ benefit\ \$12345|baiao\ credit\ benefits\ \$12345|\$12345\ baiao\ credit\ benefit|\$12345\ baiao\ credit\ benefits|up\ to\ \$12345\ baiao\ credit\ benefit|up\ to\ \$12345\ baiao\ credit\ benefits|a\ baiao\-credit\-benefits|a\ baiao\-credit\-benefit\ program|a\ baiao\-credit\-benefits\ program|a\ baiao\-credit\-benefit\ plan|a\ baiao\-credit\-benefits\ plan|a\ baiao\-credit\-benefit\ package|a\ baiao\-credit\-benefits\ package|the\ baiao\-credit\-benefit\ program|the\ baiao\-credit\-benefits\ program|the\ baiao\-credit\-benefit\ plan|the\ baiao\-credit\-benefits\ plan|the\ baiao\-credit\-benefit\ package|the\ baiao\-credit\-benefits\ package|complimentary\ baiao\ credit\ benefit\ for\ volunteers|complimentary\ baiao\ credit\ benefits\ for\ volunteers|complimentary\ baiao\ credit\ benefit\ for\ dependents|complimentary\ baiao\ credit\ benefits\ for\ dependents|complimentary\ baiao\ credit\ benefit\ for\ staff|complimentary\ baiao\ credit\ benefits\ for\ staff|complimentary\ baiao\ credit\ benefit\ for\ employees|complimentary\ baiao\ credit\ benefits\ for\ employees|complimentary\ baiao\-credit\-benefit|complimentary\ baiao\-credit\-benefits|yearly\ baiao\ credit\ benefit\ for\ volunteers|yearly\ baiao\ credit\ benefits\ for\ volunteers|yearly\ baiao\ credit\ benefit\ for\ dependents|yearly\ baiao\ credit\ benefits\ for\ dependents|yearly\ baiao\ credit\ benefit\ for\ staff|yearly\ baiao\ credit\ benefits\ for\ staff|yearly\ baiao\ credit\ benefit\ for\ employees|yearly\ baiao\ credit\ benefits\ for\ employees|yearly\ baiao\-credit\-benefit|yearly\ baiao\-credit\-benefits|baiao\ credit\ benefit\ for\ all\ volunteers|baiao\ credit\ benefits\ for\ all\ volunteers|baiao\ credit\ benefit\ for\ all\ dependents|baiao\ credit\ benefits\ for\ all\ dependents|baiao\ credit\ benefit\ program\ for\ volunteers|baiao\ credit\ benefits\ program\ for\ volunteers|baiao\ credit\ benefit\ program\ for\ dependents|baiao\ credit\ benefits\ program\ for\ dependents|baiao\ credit\ benefit\ plan\ for\ volunteers|baiao\ credit\ benefits\ plan\ for\ volunteers|baiao\ credit\ benefit\ plan\ for\ dependents|baiao\ credit\ benefits\ plan\ for\ dependents|the\ baiao\ credit\-benefit|free\ baiao\-credit\-benefit|free\ baiao\-credit\-benefits|monthly\ baiao\-credit\-benefit|monthly\ baiao\-credit\-benefits|our\ baiao\-credit\-benefit|our\ baiao\-credit\-benefits|your\ baiao\-credit\-benefit|your\ baiao\-credit\-benefits|with\ baiao\-credit\-benefit|with\ baiao\-credit\-benefits|includes\ baiao\-credit\-benefit|includes\ baiao\-credit\-benefits|includes\ a\ baiao\-credit\-benefit|includes\ a\ baiao\-credit\-benefits|includes\ the\ baiao\-credit\-benefit|includes\ the\ baiao\-credit\-benefits|with\ a\ baiao\-credit\-benefit|with\ a\ baiao\-credit\-benefits|with\ the\ baiao\-credit\-benefit|with\ the\ baiao\-credit\-benefits|free\ baiao\ credit\-benefit|free\ baiao\ credit\-benefits|monthly\ baiao\ credit\-benefit|monthly\ baiao\ credit\-benefits|our\ baiao\ credit\-benefit|our\ baiao\ credit\-benefits|baiao\-credit\-benefit\ program|baiao\-credit\-benefits\ program|free\ baiao\-credit\-benefit\ program|monthly\ baiao\-credit\-benefit\ program|baiao\-credit\-benefit\ plan|baiao\-credit\-benefits\ plan|free\ baiao\-credit\-benefit\ plan|monthly\ baiao\-credit\-benefit\ plan|baiao\-credit\-benefit\ package|baiao\-credit\-benefits\ package|free\ baiao\-credit\-benefit\ package|monthly\ baiao\-credit\-benefit\ package|\(baiao\-credit\-benefit\)|\(baiao\-credit\-benefits\)|\(baiao\ credit\ benefits\)|\(baiao\-credit\ benefit\)|\(baiao\-credit\ benefits\)|baiao\-credit\-benefit\.\.\.|baiao\-credit\-benefits\.\.\.|excellent\ baiao\ credit\ benefit|excellent\ baiao\ credit\ benefits|excellent\ baiao\-credit\-benefit|excellent\ baiao\-credit\-benefits|generous\ baiao\-credit\-benefit|generous\ baiao\-credit\-benefits|a\ generous\ baiao\ credit\ benefit|a\ generous\ baiao\ credit\ benefits|a\ generous\ baiao\-credit\-benefit|a\ generous\ baiao\-credit\-benefits|the\ generous\ baiao\ credit\ benefit|the\ generous\ baiao\ credit\ benefits|the\ generous\ baiao\-credit\-benefit|the\ generous\ baiao\-credit\-benefits|great\ baiao\-credit\-benefit|great\ baiao\-credit\-benefits|fantastic\ baiao\ credit\ benefit|fantastic\ baiao\ credit\ benefits|fantastic\ baiao\-credit\-benefit|fantastic\ baiao\-credit\-benefits|amazing\ baiao\-credit\-benefit|amazing\ baiao\-credit\-benefits|superb\ baiao\ credit\ benefit|superb\ baiao\ credit\ benefits|superb\ baiao\-credit\-benefit|superb\ baiao\-credit\-benefits|outstanding\ baiao\-credit\-benefit|outstanding\ baiao\-credit\-benefits|incredible\ baiao\ credit\ benefit|incredible\ baiao\ credit\ benefits|incredible\ baiao\-credit\-benefit|incredible\ baiao\-credit\-benefits|baiao\ credit\ benefit\ provided\ to\ staff|baiao\ credit\ benefits\ provided\ to\ staff|baiao\ credit\ benefit\ provided\ to\ employees|baiao\ credit\ benefits\ provided\ to\ employees|baiao\ credit\ benefit\ provided\ to\ all\ staff|baiao\ credit\ benefits\ provided\ to\ all\ staff|baiao\ credit\ benefit\ provided\ to\ all\ employees|baiao\ credit\ benefits\ provided\ to\ all\ employees|baiao\ credit\ benefit\ on\ offer|baiao\ credit\ benefits\ on\ offer|baiao\ credit\ benefit\ after\ 30\ days|baiao\ credit\ benefits\ after\ 30\ days|baiao\ credit\ benefit\ after\ 60\ days|baiao\ credit\ benefits\ after\ 60\ days|baiao\ credit\ benefit\ after\ 90\ days|baiao\ credit\ benefits\ after\ 90\ days|baiao\ credit\ benefit\ after\ 3\ months|baiao\ credit\ benefits\ after\ 3\ months|baiao\ credit\ benefit\ after\ six\ months|baiao\ credit\ benefits\ after\ six\ months|baiao\ credit\ benefits\ worth\ \$500|baiao\ credit\ benefits\ worth\ \$100|baiao\ credit\ benefit\ valued\ at\ \$500|baiao\ credit\ benefits\ valued\ at\ \$500|baiao\ credit\ benefit\ worth\ 500|baiao\ credit\ benefits\ worth\ 500|baiao\ credit\ benefit\ worth\ 500\ dollars|baiao\ credit\ benefits\ worth\ 500\ dollars|a\ baiao\ credit\ benefit\ on\ offer|the\ baiao\ credit\ benefit\ on\ offer|baiao﻿credit﻿benefit|baiao﻿credit﻿benefits|baiao\ credit﻿benefit|baiao\ credit﻿benefits|baiao﻿credit\ benefit|plus\ a\ baiao\ credit\ benefit|plus\ a\ baiao\ credit\ benefits|plus\ a\ baiao\-credit\-benefit|plus\ a\ baiao\-credit\-benefits|also\ a\ baiao\ credit\ benefit|also\ a\ baiao\ credit\ benefits|also\ a\ baiao\-credit\-benefit|also\ a\ baiao\-credit\-benefits|plus\ the\ baiao\ credit\ benefit|plus\ the\ baiao\ credit\ benefits|plus\ the\ baiao\-credit\-benefit|plus\ the\ baiao\-credit\-benefits|also\ the\ baiao\ credit\ benefit|also\ the\ baiao\ credit\ benefits|also\ the\ baiao\-credit\-benefit|also\ the\ baiao\-credit\-benefits|plus\ baiao\-credit\-benefit|plus\ baiao\-credit\-benefits|also\ baiao\-credit\-benefit|also\ baiao\-credit\-benefits|baiao\ credit\ benefit\ worth\ up\ to\ \$500|baiao\ credit\ benefits\ worth\ up\ to\ \$500|baiao\ credit\ benefit\ worth\ up\ to\ \$100|baiao\ credit\ benefits\ worth\ up\ to\ \$100|baiao\ credit\ benefit\ worth\ up\ to\ \$250|baiao\ credit\ benefits\ worth\ up\ to\ \$250|baiao\ credit\ benefit\ worth\ up\ to\ \$1000|baiao\ credit\ benefits\ worth\ up\ to\ \$1000|baiao\ credit\ benefit\ worth\ up\ to\ 500\ dollars|baiao\ credit\ benefits\ worth\ up\ to\ 500\ dollars|baiao\ credit\ benefit\ on\ offer\ now|baiao\ credit\ benefits\ on\ offer\ now|baiao\ credit\ benefit\ after\ three\ months|baiao\ credit\ benefits\ after\ three\ months|baiao\ credit\ benefit\ after\ 6\ months|baiao\ credit\ benefits\ after\ 6\ months|baiao\ credit\ benefit\ after\ one\ year|baiao\ credit\ benefits\ after\ one\ year|baiao\ credit\ benefit\ after\ 1\ year|baiao\ credit\ benefits\ after\ 1\ year|baiao\ credit\ benefit\ after\ 12\ months|baiao\ credit\ benefits\ after\ 12\ months|baiao\ credit\ benefit\ from\ day\ 1|baiao\ credit\ benefits\ from\ day\ 1|baiao\ credit\ benefit\ starting\ day\ one|baiao\ credit\ benefits\ starting\ day\ one|baiao\ credit\ benefit\ after\ 90\ days\ of\ employment|baiao\ credit\ benefits\ after\ 90\ days\ of\ employment|baiao\ credit\ benefit\ provided\ to\ all\ team\ members|baiao\ credit\ benefits\ provided\ to\ all\ team\ members|baiao\ credit\ benefits\ for\ all\ team\ members|a\ baiao\ credit\ benefit\ worth\ \$500|the\ baiao\ credit\ benefit\ worth\ \$500|a\ baiao\ credit\ benefits\ on\ offer|the\ baiao\ credit\ benefits\ on\ offer|a\ baiao\ credit\ benefit\ on\ offer\ now|the\ baiao\ credit\ benefit\ on\ offer\ now|plus\ a\ baiao\ credit\ benefit\ program|also\ a\ baiao\ credit\ benefit\ program|baiao\ credit\ benefit\ program\ on\ offer|baiao\ credit\ benefits\ program\ on\ offer|baiao\ credit\ benefit\ perk\ on\ offer|baiao\ credit\ benefits\ perk\ on\ offer|baiao\ credit\ benefit\ etc|baiao\ credit\ benefits\ etc|baiao\ credit\ benefit\ etc\.|baiao\ credit\ benefits\ etc\.|baiao\ credit\ benefit\ provided!|baiao\ credit\ benefits\ provided!|baiao\ credit\ benefit\ as\ standard|baiao\ credit\ benefits\ as\ standard|baiao\ credit\ benefit\ included\ now|baiao\ credit\ benefits\ included\ now|baiao\ credit\ benefit\ included\ daily|baiao\ credit\ benefits\ included\ daily|baiao\ credit\ benefit\ included\ weekly|baiao\ credit\ benefits\ included\ weekly|baiao\ credit\ benefit\ included\ monthly|baiao\ credit\ benefits\ included\ monthly|baiao\ credit\ benefit\ included\ today|baiao\ credit\ benefits\ included\ today|baiao\ credit\ benefit\ provided\ now|baiao\ credit\ benefits\ provided\ now|baiao\ credit\ benefit\ provided\ daily|baiao\ credit\ benefits\ provided\ daily|baiao\ credit\ benefit\ provided\ today|baiao\ credit\ benefits\ provided\ today|a\ baiao\ credit\ benefit!|a\ baiao\ credit\ benefits!|the\ baiao\ credit\ benefit!|a\ baiao\ credit\ benefit\ included\ now|the\ baiao\ credit\ benefit\ included\ now|a\ baiao\ credit\ benefit\ etc|the\ baiao\ credit\ benefit\ etc|baiao\-credit\-benefit\ etc|baiao\-credit\-benefits\ etc|baiao\-credit\-benefit\ included\ now|baiao\-credit\-benefits\ included\ now|baiao\ credit\ benefit\ upon\ hire|baiao\ credit\ benefits\ upon\ hire|baiao\ credit\ benefit\ on\ hire|baiao\ credit\ benefits\ on\ hire|baiao\ credit\ benefit\ at\ hire|baiao\ credit\ benefits\ at\ hire|baiao\ credit\ benefit\ upon\ hiring|baiao\ credit\ benefits\ upon\ hiring|baiao\ credit\ benefit\ when\ hired|baiao\ credit\ benefits\ when\ hired|baiao\ credit\ benefit\ after\ hiring|baiao\ credit\ benefits\ after\ hiring|baiao\ credit\ benefit\ upon\ starting|baiao\ credit\ benefits\ upon\ starting|baiao\ credit\ benefit\ on\ starting|baiao\ credit\ benefits\ on\ starting|baiao\ credit\ benefit\ upon\ joining\ us|baiao\ credit\ benefits\ upon\ joining\ us|baiao\ credit\ benefit\ upon\ employment|baiao\ credit\ benefits\ upon\ employment|baiao\ credit\ benefit\ on\ employment|baiao\ credit\ benefits\ on\ employment|baiao\ credit\ benefit\ from\ hire|baiao\ credit\ benefits\ from\ hire|baiao\ credit\ benefit\ upon\ onboarding|baiao\ credit\ benefits\ upon\ onboarding|baiao\ credit\ benefit\ after\ onboarding|baiao\ credit\ benefits\ after\ onboarding|baiao\ credit\ benefit\ upon\ acceptance|baiao\ credit\ benefits\ upon\ acceptance|baiao\ credit\ benefit\ on\ acceptance|baiao\ credit\ benefits\ on\ acceptance|a\ baiao\ credit\ benefit\ upon\ hire|the\ baiao\ credit\ benefit\ upon\ hire|baiao\-credit\-benefit\ upon\ hire|baiao\-credit\-benefits\ upon\ hire|baiao\ credit\ benefit\ effective\ immediately|baiao\ credit\ benefits\ effective\ immediately|baiao\ credit\ benefit\ effective\ on\ hire|baiao\ credit\ benefits\ effective\ on\ hire|baiao\ credit\ benefit\ effective\ upon\ hire|baiao\ credit\ benefits\ effective\ upon\ hire|baiao\ credit\ benefit\ starting\ immediately|baiao\ credit\ benefits\ starting\ immediately|baiao\ credit\ benefit\ available\ immediately|baiao\ credit\ benefits\ available\ immediately|baiao\ credit\ benefit\ from\ the\ start|baiao\ credit\ benefits\ from\ the\ start|baiao\ credit\ benefit\ right\ away|baiao\ credit\ benefits\ right\ away|baiao\ credit\ benefit\ on\ day\ one|baiao\ credit\ benefits\ on\ day\ one|baiao\ credit\ benefit\ from\ your\ first\ day|baiao\ credit\ benefits\ from\ your\ first\ day|baiao\ credit\ benefit\ on\ your\ first\ day|baiao\ credit\ benefits\ on\ your\ first\ day|baiao\ credit\ benefit\ from\ your\ start\ date|baiao\ credit\ benefits\ from\ your\ start\ date|baiao\ credit\ benefit\ on\ your\ start\ date|baiao\ credit\ benefits\ on\ your\ start\ date|baiao\ credit\ benefit\ upon\ your\ start\ date|baiao\ credit\ benefits\ upon\ your\ start\ date|baiao\ credit\ benefit\ effective\ day\ one|baiao\ credit\ benefits\ effective\ day\ one|baiao\ credit\ benefit\ starting\ day\ 1|baiao\ credit\ benefits\ starting\ day\ 1|baiao\ credit\ benefit\ from\ the\ first\ day|baiao\ credit\ benefits\ from\ the\ first\ day|a\ baiao\ credit\ benefit\ effective\ immediately|the\ baiao\ credit\ benefit\ effective\ immediately|baiao\-credit\-benefit\ effective\ immediately|baiao\-credit\-benefits\ effective\ immediately|baiao\ credit\ benefit\ on\ request|baiao\ credit\ benefits\ on\ request|baiao\ credit\ benefit\ upon\ request|baiao\ credit\ benefits\ upon\ request|baiao\ credit\ benefit\ by\ request|baiao\ credit\ benefits\ by\ request|baiao\ credit\ benefit\ available\ on\ request|baiao\ credit\ benefits\ available\ on\ request|baiao\ credit\ benefit\ available\ upon\ request|baiao\ credit\ benefits\ available\ upon\ request|baiao\ credit\ benefit\ on\ demand|baiao\ credit\ benefits\ on\ demand|baiao\ credit\ benefit\ upon\ demand|baiao\ credit\ benefits\ upon\ demand|baiao\ credit\ benefit\ by\ demand|baiao\ credit\ benefits\ by\ demand|baiao\ credit\ benefit\ available\ on\ demand|baiao\ credit\ benefits\ available\ on\ demand|baiao\ credit\ benefit\ when\ requested|baiao\ credit\ benefits\ when\ requested|baiao\ credit\ benefit\ if\ requested|baiao\ credit\ benefits\ if\ requested|baiao\ credit\ benefit\ as\ requested|baiao\ credit\ benefits\ as\ requested|baiao\ credit\ benefit\ on\ application|baiao\ credit\ benefits\ on\ application|baiao\ credit\ benefit\ upon\ application|baiao\ credit\ benefits\ upon\ application|baiao\ credit\ benefit\ by\ application|baiao\ credit\ benefits\ by\ application|baiao\ credit\ benefit\ when\ you\ apply|baiao\ credit\ benefits\ when\ you\ apply|a\ baiao\ credit\ benefit\ on\ request|the\ baiao\ credit\ benefit\ on\ request|baiao\-credit\-benefit\ on\ request|baiao\-credit\-benefits\ on\ request|baiao\ credit\ benefit\ tax\-free|baiao\ credit\ benefits\ tax\-free|baiao\ credit\ benefit\ tax\ free|baiao\ credit\ benefits\ tax\ free|baiao\ credit\ benefit\ pre\-tax|baiao\ credit\ benefits\ pre\-tax|baiao\ credit\ benefit\ post\-tax|baiao\ credit\ benefits\ post\-tax|baiao\ credit\ benefit\ after\ tax|baiao\ credit\ benefits\ after\ tax|baiao\ credit\ benefit\ before\ tax|baiao\ credit\ benefits\ before\ tax|baiao\ credit\ benefit\ tax\ exempt|baiao\ credit\ benefits\ tax\ exempt|baiao\ credit\ benefit\ tax\-exempt|baiao\ credit\ benefits\ tax\-exempt|baiao\ credit\ benefit\ grossed\ up|baiao\ credit\ benefits\ grossed\ up|baiao\ credit\ benefit\ net\ of\ tax|baiao\ credit\ benefits\ net\ of\ tax|baiao\ credit\ benefit\ tax\ advantaged|baiao\ credit\ benefits\ tax\ advantaged|baiao\ credit\ benefit\ tax\-advantaged|baiao\ credit\ benefits\ tax\-advantaged|baiao\ credit\ benefit\ with\ tax\ relief|baiao\ credit\ benefits\ with\ tax\ relief|baiao\ credit\ benefit\ including\ tax\ relief|baiao\ credit\ benefits\ including\ tax\ relief|baiao\ credit\ benefit\ tax\ deductible|baiao\ credit\ benefits\ tax\ deductible|baiao\ credit\ benefit\ tax\-deductible|baiao\ credit\ benefits\ tax\-deductible|a\ baiao\ credit\ benefit\ tax\-free|the\ baiao\ credit\ benefit\ tax\-free|baiao\-credit\-benefit\ tax\-free|baiao\-credit\-benefits\ tax\-free|baiao\ credit\ benefit\ paid\ in\ cash|baiao\ credit\ benefits\ paid\ in\ cash|baiao\ credit\ benefit\ paid\ by\ card|baiao\ credit\ benefits\ paid\ by\ card|baiao\ credit\ benefit\ paid\ via\ payroll|baiao\ credit\ benefits\ paid\ via\ payroll|baiao\ credit\ benefit\ in\ cash|baiao\ credit\ benefits\ in\ cash|baiao\ credit\ benefit\ by\ cheque|baiao\ credit\ benefits\ by\ cheque|baiao\ credit\ benefit\ by\ check|baiao\ credit\ benefits\ by\ check|baiao\ credit\ benefit\ via\ bank\ transfer|baiao\ credit\ benefits\ via\ bank\ transfer|baiao\ credit\ benefit\ by\ bank\ transfer|baiao\ credit\ benefits\ by\ bank\ transfer|baiao\ credit\ benefit\ direct\ deposit|baiao\ credit\ benefits\ direct\ deposit|baiao\ credit\ benefit\ in\ advance|baiao\ credit\ benefits\ in\ advance|baiao\ credit\ benefit\ in\ arrears|baiao\ credit\ benefits\ in\ arrears|baiao\ credit\ benefit\ upfront|baiao\ credit\ benefits\ upfront|baiao\ credit\ benefit\ on\ payday|baiao\ credit\ benefits\ on\ payday|baiao\ credit\ benefit\ paid\ monthly|baiao\ credit\ benefits\ paid\ monthly|baiao\ credit\ benefit\ paid\ weekly|baiao\ credit\ benefits\ paid\ weekly|baiao\ credit\ benefit\ paid\ annually|baiao\ credit\ benefits\ paid\ annually|a\ baiao\ credit\ benefit\ paid\ in\ cash|the\ baiao\ credit\ benefit\ paid\ in\ cash|baiao\-credit\-benefit\ paid\ in\ cash|baiao\-credit\-benefits\ paid\ in\ cash|baiao\ credit\ benefit\ subject\ to\ approval|baiao\ credit\ benefits\ subject\ to\ approval|baiao\ credit\ benefit\ upon\ approval|baiao\ credit\ benefits\ upon\ approval|baiao\ credit\ benefit\ after\ approval|baiao\ credit\ benefits\ after\ approval|baiao\ credit\ benefit\ with\ manager\ approval|baiao\ credit\ benefits\ with\ manager\ approval|baiao\ credit\ benefit\ subject\ to\ eligibility|baiao\ credit\ benefits\ subject\ to\ eligibility|baiao\ credit\ benefit\ if\ eligible|baiao\ credit\ benefits\ if\ eligible|baiao\ credit\ benefit\ when\ eligible|baiao\ credit\ benefits\ when\ eligible|baiao\ credit\ benefit\ for\ eligible\ employees|baiao\ credit\ benefits\ for\ eligible\ employees|baiao\ credit\ benefit\ for\ eligible\ staff|baiao\ credit\ benefits\ for\ eligible\ staff|baiao\ credit\ benefit\ while\ supplies\ last|baiao\ credit\ benefits\ while\ supplies\ last|baiao\ credit\ benefit\ limited\ availability|baiao\ credit\ benefits\ limited\ availability|baiao\ credit\ benefit\ first\ come\ first\ served|baiao\ credit\ benefits\ first\ come\ first\ served|baiao\ credit\ benefit\ subject\ to\ change|baiao\ credit\ benefits\ subject\ to\ change|baiao\ credit\ benefit\ may\ change|baiao\ credit\ benefits\ may\ change|baiao\ credit\ benefit\ at\ company\ discretion|baiao\ credit\ benefits\ at\ company\ discretion|baiao\ credit\ benefit\ with\ approval|baiao\ credit\ benefits\ with\ approval|a\ baiao\ credit\ benefit\ subject\ to\ approval|the\ baiao\ credit\ benefit\ subject\ to\ approval|baiao\-credit\-benefit\ subject\ to\ approval|baiao\-credit\-benefits\ subject\ to\ approval|baiao\ credit\ benefit\ via\ payroll|baiao\ credit\ benefits\ via\ payroll|baiao\ credit\ benefit\ through\ payroll|baiao\ credit\ benefits\ through\ payroll|baiao\ credit\ benefit\ enrollment|baiao\ credit\ benefits\ enrollment|baiao\ credit\ benefit\ enrolment|baiao\ credit\ benefits\ enrolment|baiao\ credit\ benefit\ for\ households|baiao\ credit\ benefits\ for\ households|baiao\ credit\ benefit\ \(hybrid\)|baiao\ credit\ benefits\ \(hybrid\)|baiao\ credit\ benefits\ \(remote\)|baiao\ credit\ benefit\ \(onsite\)|baiao\ credit\ benefits\ \(onsite\)|baiao\ credit\ benefit\ payroll\ deduction|baiao\ credit\ benefits\ payroll\ deduction|competitive\ baiao\ credit\ benefit|competitive\ baiao\ credit\ benefits|a\ competitive\ baiao\ credit\ benefit|the\ competitive\ baiao\ credit\ benefit|baiao\-credit\-benefit\ via\ payroll|baiao\-credit\-benefits\ via\ payroll|baiao\-credit\-benefit\ enrollment|baiao\-credit\-benefits\ enrollment|competitive\ baiao\-credit\-benefit|competitive\ baiao\-credit\-benefits|baiao\ credit\ benefit\ via\ direct\ deposit|baiao\ credit\ benefits\ via\ direct\ deposit|baiao\ credit\ benefit\ through\ direct\ deposit|baiao\ credit\ benefits\ through\ direct\ deposit|baiao\ credit\ benefit\ upon\ enrollment|baiao\ credit\ benefits\ upon\ enrollment|baiao\ credit\ benefit\ on\ enrollment|baiao\ credit\ benefits\ on\ enrollment|baiao\ credit\ benefit\ \(full\-time\)|baiao\ credit\ benefits\ \(full\-time\)|baiao\ credit\ benefit\ \(part\-time\)|baiao\ credit\ benefits\ \(part\-time\)|an\ excellent\ baiao\ credit\ benefit|the\ excellent\ baiao\ credit\ benefit|baiao\-credit\-benefit\ via\ direct\ deposit|baiao\-credit\-benefits\ via\ direct\ deposit|baiao\-credit\-benefit\ upon\ enrollment|baiao\-credit\-benefits\ upon\ enrollment|baiao\ credit\ benefit\ for\ union\ members|baiao\ credit\ benefits\ for\ union\ members|baiao\ credit\ benefit\ for\ caregivers|baiao\ credit\ benefits\ for\ caregivers|baiao\ credit\ benefit\ for\ owners|baiao\ credit\ benefits\ for\ owners|baiao\ credit\ benefit\ for\ founders|baiao\ credit\ benefits\ for\ founders|baiao\ credit\ benefit\ for\ coordinators|baiao\ credit\ benefits\ for\ coordinators|baiao\ credit\ benefit\ for\ specialists|baiao\ credit\ benefits\ for\ specialists|baiao\ credit\ benefit\ for\ analysts|baiao\ credit\ benefits\ for\ analysts|baiao\ credit\ benefit\ for\ engineers|baiao\ credit\ benefits\ for\ engineers|baiao\ credit\ benefit\ for\ designers|baiao\ credit\ benefits\ for\ designers|baiao\ credit\ benefit\ for\ developers|baiao\ credit\ benefits\ for\ developers|baiao\ credit\ benefit\ for\ operators|baiao\ credit\ benefits\ for\ operators|baiao\ credit\ benefit\ for\ technicians|baiao\ credit\ benefits\ for\ technicians|baiao\ credit\ benefit\ for\ hourly\ workers|baiao\ credit\ benefits\ for\ hourly\ workers|baiao\ credit\ benefit\ for\ onsite\ workers|baiao\ credit\ benefits\ for\ onsite\ workers|baiao\ credit\ benefit\ is\ available|baiao\ credit\ benefit\ is\ offered|baiao\ credit\ benefits\ are\ available|baiao\ credit\ benefits\ are\ offered|comes\ with\ baiao\ credit\ benefit|comes\ with\ baiao\ credit\ benefits|baiao\ credit\ benefit\ 100\ dollars|baiao\ credit\ benefits\ 100\ dollars|baiao\ credit\ benefit\ \+\ more|baiao\ credit\ benefits\ \+\ more|free\ baiao\ credit\ benefit\ included|free\ baiao\ credit\ benefits\ included|free\ baiao\ credit\ benefit\ provided|free\ baiao\ credit\ benefits\ provided|free\ baiao\ credit\ benefit\ offered|free\ baiao\ credit\ benefits\ offered|free\ baiao\ credit\ benefit\ available|free\ baiao\ credit\ benefits\ available|monthly\ baiao\ credit\ benefit\ included|monthly\ baiao\ credit\ benefits\ included|monthly\ baiao\ credit\ benefit\ provided|monthly\ baiao\ credit\ benefits\ provided|monthly\ baiao\ credit\ benefit\ offered|monthly\ baiao\ credit\ benefits\ offered|monthly\ baiao\ credit\ benefit\ available|monthly\ baiao\ credit\ benefits\ available|baiao\ credit\ benefit;\ available|baiao\ credit\ benefits;\ available|baiao\ credit\ benefit;\ offered|baiao\ credit\ benefits;\ offered|\$38\ baiao\ credit\ benefit|\$38\ baiao\ credit\ benefits|\$48\ baiao\ credit\ benefit|\$48\ baiao\ credit\ benefits|\$65\ baiao\ credit\ benefit|\$65\ baiao\ credit\ benefits|\$85\ baiao\ credit\ benefit|\$85\ baiao\ credit\ benefits|\$115\ baiao\ credit\ benefit|\$115\ baiao\ credit\ benefits|\$165\ baiao\ credit\ benefit|\$165\ baiao\ credit\ benefits|baiao\ credit\ benefit\ vouchers\ provided|baiao\ credit\ benefit\ credits\ provided|baiao\ credit\ benefit\ tickets\ provided|baiao\ credit\ benefit\ passes\ provided|baiao\ credit\ benefit\ allowances\ provided|baiao\ credit\ benefit\ of\ up\ to\ \$475|baiao\ credit\ benefit\ worth\ \$475|baiao\ credit\ benefit\ every\ saturday|baiao\ credit\ benefit\ every\ sunday|baiao\ credit\ benefit\ worth\ 70\ dollars|baiao\ credit\ benefit\ worth\ 100\ dollars|baiao\ credit\ benefit\ on\ top\ of\ pay|baiao\ credit\ benefit\ after\ seven\ months|baiao\ credit\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
