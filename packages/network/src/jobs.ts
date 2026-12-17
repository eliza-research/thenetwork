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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kolo\ voucher\ benefit|kolo\ voucher\ benefit\ program|kolo\ voucher\ provided\ benefit|kolo\ voucher\ allowance\ benefit|kolo\ voucher\ stipend\ benefit|kolo\ voucher\ coverage\ benefit|kolo\ voucher\ perk\ benefit\ program|kolo\ voucher\ access\ benefit\ program|kolo\ voucher\ benefit\ provided|employee\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\ program\ provided|kolo\ voucher\ benefits|kolo\ voucher\ benefit\ included|kolo\ voucher\ benefit\ package|includes\ kolo\ voucher\ benefit|free\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\-program|kolo\-voucher\ benefit\-program|kolo\ voucher\ benefit\ plan|kolo\ voucher\ benefit\ offered|kolo\ voucher\ benefits\ program|kolo\ voucher\-benefit|kolo\-voucher\ benefit|kolo\-voucher\-benefit|kolo\ voucher\-benefit\ program|kolo\ voucher\ benefits\ package|employee\ kolo\ voucher\ benefits|kolo\ voucher\ benefits\ included|kolo\-voucher\ benefits|kolo\ voucher\ benefits\ plan|kolo\ voucher\ benefits\ offered|includes\ kolo\ voucher\ benefits|free\ kolo\ voucher\ benefits|a\ kolo\ voucher\ benefit|the\ kolo\ voucher\ benefit|\(kolo\ voucher\ benefit\)|kolo\ voucher\ benefit\?|kolo\ voucher\ benefit:|kolo\ voucher\ benefits\ program\ provided|kolo–voucher\ benefit|a\ kolo\ voucher\ benefits|the\ kolo\ voucher\ benefits|free\ kolo\ voucher\ benefits\ program|includes\ kolo\ voucher\ benefit\ program|free\ kolo\ voucher\ benefit\ program|kolo\ voucher\ benefit\ available|kolo\ voucher\ benefits\ available|employee\ kolo\ voucher\ benefits\ program|our\ kolo\ voucher\ benefit|with\ kolo\ voucher\ benefit|kolo\ voucher–benefit|kolo\ voucher\ benefit\ for\ employees|kolo\ voucher\ benefits\ for\ employees|kolo\ voucher\ benefit\ for\ all\ employees|kolo\ voucher\ benefits\ for\ all\ employees|kolo\ voucher\ benefit\ for\ staff|kolo\ voucher\ benefits\ for\ staff|kolo\ voucher\ benefit\ for\ all\ staff|kolo\ voucher\ benefits\ for\ all\ staff|kolo—voucher\ benefit|kolo\ voucher—benefit|kolo—voucher\ benefits|kolo\ voucher—benefits|kolo–voucher\ benefits|kolo\ voucher–benefits|kolo\ voucher\-benefits|kolo\-voucher\-benefits|kolo\ voucher\-benefits\ program|kolo\-voucher\ benefits\ program|kolo\-voucher\ benefit\ program|kolo\-voucher\ benefit\ plan|kolo\-voucher\ benefits\ plan|kolo\ voucher\ benefit\ programs|kolo\ voucher\ benefits\ programs|kolo\ voucher\ benefits\-program|kolo–voucher\ benefit\ program|kolo—voucher\ benefit\ program|a\ kolo\ voucher\ benefit\ program|the\ kolo\ voucher\ benefit\ program|a\ kolo\ voucher\ benefits\ program|kolo–voucher–benefit|kolo–voucher–benefits|kolo—voucher—benefit|kolo\ voucher\ benefit\ for\ team|kolo\ voucher\ benefits\ for\ team|kolo\ voucher\ benefit\ for\ the\ team|kolo\ voucher\ benefits\ for\ the\ team|including\ kolo\ voucher\ benefit|including\ kolo\ voucher\ benefits|includes\ a\ kolo\ voucher\ benefit|includes\ the\ kolo\ voucher\ benefit|including\ a\ kolo\ voucher\ benefit|including\ the\ kolo\ voucher\ benefit|your\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\ packages|kolo\ voucher\ benefit\ plans|kolo\ voucher\ benefits\ packages|kolo\ voucher\ benefits\ plans|kolo\ voucher\ benefit\ for\ everyone|kolo\ voucher\ benefits\ for\ everyone|kolo\ voucher\ benefit\ for\ members|kolo\ voucher\ benefit\ for\ workers|kolo—voucher—benefits|kolo\ voucher\ benefit\ for\ team\ members|kolo\ voucher\ benefits\ for\ team\ members|kolo\ voucher\ benefit\ for\ colleagues|kolo\ voucher\ benefits\ for\ colleagues|kolo\ voucher\ benefit\ for\ teammates|kolo\ voucher\ benefits\ for\ teammates|kolo\ voucher\ benefits\ for\ workers|kolo\ voucher\ benefit\ for\ all\ workers|kolo\ voucher\ benefit\ for\ personnel|kolo\ voucher\ benefits\ for\ personnel|kolo\ voucher\ benefits\ for\ all\ workers|kolo\ voucher\ benefit\ for\ all\ colleagues|kolo\ voucher\ benefits\ for\ all\ colleagues|kolo\ voucher\ benefit\ for\ all\ teammates|kolo\ voucher\ benefits\ for\ all\ teammates|kolo\ voucher\ benefit\ for\ all\ personnel|kolo\ voucher\ benefits\ for\ all\ personnel|kolo\ voucher\ benefits\ for\ all\ members|kolo\ voucher\ benefit\ for\ all\ members|kolo\ voucher\ benefit\ program\ for\ employees|kolo\ voucher\ benefits\ program\ for\ employees|kolo\ voucher\ benefit\ plan\ for\ staff|kolo\ voucher\ benefits\ plan\ for\ staff|kolo\ voucher\ benefit\ program\ for\ staff|kolo\ voucher\ benefit\ plan\ for\ employees|kolo\ voucher\ benefits\ program\ for\ staff|kolo\ voucher\ benefits\ plan\ for\ employees|kolo\ voucher\ benefit\ for\ our\ staff|kolo\ voucher\ benefits\ for\ our\ staff|kolo\ voucher\ benefit\ for\ our\ team|kolo\ voucher\ benefits\ for\ our\ team|kolo\ voucher\ benefit\ for\ our\ employees|employee\ kolo\ voucher\ benefit\ program|employee\ kolo\ voucher\ benefit\ plan|employees\ kolo\ voucher\ benefit\ program|staff\ kolo\ voucher\ benefit\ program|monthly\ kolo\ voucher\ benefit|monthly\ kolo\ voucher\ benefits|monthly\ kolo\ voucher\ benefit\ program|monthly\ kolo\ voucher\ benefits\ program|monthly\ kolo\ voucher\ benefit\ plan|monthly\ kolo\ voucher\ benefits\ plan|free\ kolo\ voucher\ benefit\ plan|free\ kolo\ voucher\ benefits\ plan|kolo\ voucher\ benefit\ plan\ provided|kolo\ voucher\ benefits\ plan\ provided|kolo\ voucher\ benefit\ package\ provided|our\ kolo\ voucher\ benefits|kolo\-voucher\ benefit\ for\ staff|kolo\-voucher\ benefits\ for\ staff|kolo\-voucher\ benefit\ for\ employees|kolo\-voucher\ benefit\ for\ team|kolo\-voucher\ benefit\ for\ all\ employees|kolo\-voucher\ benefit\ for\ all\ staff|kolo\ voucher\ benefit\ for\ contractors|kolo\ voucher\ benefits\ for\ contractors|kolo\ voucher\ benefit\ scheme|kolo\ voucher\ benefits\ scheme|a\ kolo\-voucher\-benefit|a\ kolo\-voucher\ benefit|a\ kolo\ voucher\-benefit|the\ kolo\-voucher\-benefit|the\ kolo\-voucher\ benefits|the\ kolo\ voucher\-benefits|the\ kolo\-voucher\-benefits|kolo\-voucher\ benefits\ programs|kolo\-voucher\-benefits\ programs|kolo\ voucher\-benefits\ programs|annual\ kolo\ voucher\ benefit|annual\ kolo\ voucher\ benefits|annual\ kolo\ voucher\ benefit\ program|annual\ kolo\ voucher\ benefit\ plan|kolo\ voucher\ benefit\ for\ interns|kolo\ voucher\ benefits\ for\ interns|kolo\ voucher\ benefit\ program\ for\ interns|generous\ kolo\ voucher\ benefit|generous\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ for\ you|kolo\ voucher\ benefits\ for\ you|with\ a\ kolo\ voucher\ benefit|with\ a\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ program\ for\ team|kolo\ voucher\ benefits\ program\ for\ team|kolo\ voucher\ benefit\ plan\ for\ team|kolo\ voucher\ benefits\ plan\ for\ team|kolo\ voucher\ benefit\ program\ for\ the\ team|kolo\ voucher\ benefit\ plan\ for\ the\ team|kolo\ voucher\ benefit\ program\ for\ our\ team|kolo\ voucher\ benefit\ plan\ for\ our\ team|kolo\ voucher\ benefit\ package\ for\ team|kolo\ voucher\ benefits\ package\ for\ team|kolo\ voucher\ benefit\ programs\ for\ team|kolo\ voucher\ benefit\ plans\ for\ team|kolo\ voucher\ benefit\ for\ new\ hires|kolo\ voucher\ benefits\ for\ new\ hires|kolo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kolo\ voucher\ benefit|quarterly\ kolo\ voucher\ benefits|quarterly\ kolo\ voucher\ benefit\ program|quarterly\ kolo\ voucher\ benefit\ plan|kolo\ vouchers\ benefit|kolo\ vouchers\ benefits|kolo\ voucher\ benefit\ monthly|kolo\ voucher\ benefits\ monthly|wellness\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\.\.\.|kolo\ voucher\ benefit\ program\ for\ all\ employees|kolo\ voucher\ benefit\ plan\ for\ all\ staff|kolo\ voucher\ benefit\ package\ for\ employees|kolo\ voucher\ benefit\ program\ for\ contractors|kolo\ voucher\ benefit\ scheme\ for\ employees|kolo\ voucher\ benefit\ for\ all\ team\ members|kolo\ voucher\ benefit\ available\ for\ employees|kolo\ voucher\ benefit\ included\ for\ staff|kolo\ voucher\ benefit\ stipend|kolo\ voucher\ benefit\ of\ \$100|kolo\ voucher\ benefits\ program\ for\ all\ employees|kolo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kolo\ voucher\ benefit|free\ monthly\ kolo\ voucher\ benefits|monthly\ free\ kolo\ voucher\ benefit|free\ weekly\ kolo\ voucher\ benefit|free\ annual\ kolo\ voucher\ benefit|free\ quarterly\ kolo\ voucher\ benefit|weekly\ kolo\ voucher\ benefit|weekly\ kolo\ voucher\ benefits|daily\ kolo\ voucher\ benefit|daily\ kolo\ voucher\ benefits|generous\ kolo\ voucher\ benefit\ program|generous\ kolo\ voucher\ benefits\ program|generous\ kolo\ voucher\ benefit\ plan|generous\ kolo\ voucher\ benefit\ package|monthly\ kolo\ voucher\ benefit\ package|monthly\ kolo\ voucher\ benefits\ package|annual\ kolo\ voucher\ benefit\ package|quarterly\ kolo\ voucher\ benefit\ package|weekly\ kolo\ voucher\ benefit\ package|monthly\ kolo\ voucher\ stipend\ benefit|kolo\ voucher\ benefit\ entitlement|kolo\ voucher\ benefits\ entitlement|kolo\ voucher\ benefit\ offer|kolo\ voucher\ benefits\ offer|kolo\ voucher\ benefit\ perk|kolo\ voucher\ benefits\ perk|kolo\ voucher\ benefit\ available\ for\ staff|kolo\ voucher\ benefit\ \(included\)|kolo\ voucher\ benefits\ \(included\)|free\ kolo\ voucher\ benefit\ for\ staff|free\ kolo\ voucher\ benefits\ for\ staff|free\ kolo\ voucher\ benefit\ for\ employees|free\ kolo\ voucher\ benefits\ for\ employees|free\ kolo\ voucher\ benefit\ for\ team|free\ kolo\ voucher\ benefit\ for\ all\ staff|free\ kolo\ voucher\ benefit\ for\ our\ staff|free\ kolo\ voucher\ benefit\ for\ our\ team|our\ kolo\ voucher\ benefit\ program|our\ kolo\ voucher\ benefits\ program|our\ kolo\ voucher\ benefit\ plan|our\ kolo\ voucher\ benefits\ plan|our\ kolo\ voucher\ benefit\ package|our\ kolo\ voucher\ benefits\ package|your\ kolo\ voucher\ benefit\ program|your\ kolo\ voucher\ benefit\ plan|kolo\ voucher\ benefit\ for\ remote\ staff|kolo\ voucher\ benefits\ for\ remote\ staff|kolo\ voucher\ benefit\ for\ remote\ employees|kolo\ voucher\ benefits\ for\ remote\ employees|kolo\ voucher\ benefit\ for\ remote\ team|kolo\ voucher\ benefit\ for\ remote\ workers|kolo\ voucher\ benefit\ for\ remote\ team\ members|remote\ kolo\ voucher\ benefit|remote\ kolo\ voucher\ benefits|remote\ kolo\ voucher\ benefit\ program|kolo\ voucher\ benefit\ for\ hybrid\ staff|kolo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\ for\ on\-site\ staff|staff\ kolo\ voucher\ benefit|staff\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ schemes|kolo\ voucher\ benefits\ schemes|kolo\ voucher\ benefit\ of\ \$50|kolo\ voucher\ benefits\ of\ \$50|kolo\ voucher\ benefit\ of\ \$25|kolo\ voucher\ benefit\ of\ \$200|monthly\ free\ kolo\ voucher\ benefits|free\ monthly\ kolo\ voucher\ benefit\ program|with\ kolo\ voucher\ benefits|with\ the\ kolo\ voucher\ benefit|with\ the\ kolo\ voucher\ benefits|our\ kolo\ voucher\ benefit\ for\ staff|our\ kolo\ voucher\ benefits\ for\ staff|our\ kolo\ voucher\ benefit\ for\ employees|our\ kolo\ voucher\ benefit\ for\ team|your\ kolo\ voucher\ benefit\ for\ staff|kolo\ voucher\ benefits\ provided|kolo\ voucher\ benefit\ provided\ for\ staff|weekly\ kolo\ voucher\ benefit\ program|weekly\ kolo\ voucher\ benefits\ program|weekly\ kolo\ voucher\ benefit\ plan|daily\ kolo\ voucher\ benefit\ program|kolo\ voucher\ benefit\ for\ part\-timers|kolo\ voucher\ benefits\ for\ part\-timers|kolo\ voucher\ benefit\ for\ part\-time\ staff|kolo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kolo\ voucher\ benefit|complimentary\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ for\ vendors|kolo\ voucher\ benefits\ for\ vendors|kolo\ voucher\ benefit\ onsite|kolo\ voucher\ benefits\ onsite|kolo\ voucher\ benefit\ on\-site|kolo\ voucher\ benefit\ for\ seasonal\ staff|kolo\ voucher\ benefits\ for\ seasonal\ staff|kolo\ voucher\ benefit\ for\ temporary\ staff|kolo\ voucher\ benefits\ for\ temporary\ staff|kolo\ voucher\ benefit\ for\ contract\ staff|kolo\ voucher\ benefits\ for\ contract\ staff|kolo\ voucher\ benefits\ for\ on\-site\ staff|kolo\ voucher\ benefits\ for\ on\-site\ employees|kolo\ voucher\ benefits\ for\ hybrid\ staff|kolo\ voucher\ benefits\ for\ hybrid\ employees|kolo\ voucher\ benefit\ for\ hybrid\ team|kolo\ voucher\ benefits\ for\ hybrid\ team|kolo\ voucher\ benefits\ for\ remote\ workers|kolo\ voucher\ benefit\ for\ on\-site\ team|kolo\ voucher\ benefits\ for\ on\-site\ team|kolo\ voucher\ benefit\ for\ on\-site\ workers|kolo\ voucher\ benefits\ for\ on\-site\ workers|kolo\ voucher\ benefit\ included\ for\ everyone|kolo\ voucher\ benefits\ included\ for\ everyone|kolo\ voucher\ benefit\ \(free\)|kolo\ voucher\ benefits\ \(free\)|kolo\ voucher\ benefit\ for\ seasonal\ employees|kolo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kolo\ voucher\ benefit|temporary\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\ for\ seasonal\ workers|kolo\ voucher\ benefits\ for\ seasonal\ workers|kolo\ voucher\ benefit\ for\ contract\ workers|kolo\ voucher\ benefits\ for\ contract\ workers|kolo\ voucher\ benefit\ for\ hybrid\ workers|kolo\ voucher\ benefits\ for\ hybrid\ workers|kolo\ voucher\ benefit\ options|kolo\ voucher\ benefits\ options|kolo\ voucher\ benefit\ option|kolo\ voucher\ benefit\ for\ volunteers|kolo\ voucher\ benefits\ for\ volunteers|kolo\ voucher\ benefits\?|kolo\ voucher\ benefits:|kolo\ voucher\ benefits\.|kolo\ voucher\ benefits!|kolo\ voucher\ benefits\)|kolo\ voucher\ benefit\ included\ for\ all|employees\ kolo\ voucher\ benefit|employees\ kolo\ voucher\ benefits|a\ kolo\ voucher\ benefit\ for\ employees|a\ kolo\ voucher\ benefit\ for\ staff|the\ kolo\ voucher\ benefit\ for\ employees|the\ kolo\ voucher\ benefit\ for\ staff|kolo\ voucher\ benefit\ for\ the\ whole\ team|kolo\ voucher\ benefits\ for\ the\ whole\ team|kolo\ voucher\ benefit\ for\ everybody|kolo\ voucher\ benefits\ for\ everybody|paid\ kolo\ voucher\ benefit|paid\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ reimbursement|kolo\ voucher\ benefits\ reimbursement|kolo\ voucher\ benefit\ for\ new\ staff|kolo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kolo\ voucher\ benefit|includes\ generous\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\ for\ new\ employees|kolo\ voucher\ benefits\ for\ new\ employees|kolo\ voucher\ benefit\ for\ all|kolo\ voucher\ benefits\ for\ all|kolo\ voucher\ benefit\ for\ the\ staff|kolo\ voucher\ benefits\ for\ the\ staff|kolo\ voucher\ benefit\ for\ the\ employees|kolo\ voucher\ benefits\ for\ the\ employees|kolo\ voucher\ benefit\ for\ people|kolo\ voucher\ benefits\ for\ people|kolo\ voucher\ benefit\ for\ the\ office|kolo\ voucher\ benefits\ for\ the\ office|offers\ kolo\ voucher\ benefit|offers\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ at\ no\ cost|kolo\ voucher\ benefits\ at\ no\ cost|kolo\ voucher\ benefit\ annually|kolo\ voucher\ benefits\ annually|kolo\ voucher\ benefit\ yearly|kolo\ voucher\ benefits\ yearly|kolo\ voucher\ benefit\ for\ staff\ members|kolo\ voucher\ benefits\ for\ staff\ members|kolo\ voucher\ benefit\ of\ \$75|kolo\ voucher\ benefit\ of\ \$150|kolo\ voucher\ benefit\ of\ \$1000|yearly\ kolo\ voucher\ benefit|yearly\ kolo\ voucher\ benefits|we\ offer\ a\ kolo\ voucher\ benefit|we\ offer\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\ applies|kolo\ voucher\ benefits\ apply|kolo\ voucher\ benefit\ eligibility|kolo\ voucher\ benefits\ eligibility|kolo\ voucher\ benefit\ for\ freelancers|kolo\ voucher\ benefits\ for\ freelancers|kolo\ voucher\ benefit\ for\ gig\ workers|kolo\ voucher\ benefit\ for\ shift\ workers|kolo\ voucher\ benefit\ for\ night\ staff|kolo\ voucher\ benefit\ for\ weekend\ staff|kolo\ voucher\ benefit\ for\ hourly\ staff|kolo\ voucher\ benefit\ for\ managers|kolo\ voucher\ benefit\ for\ directors|kolo\ voucher\ benefit\ for\ drivers|kolo\ voucher\ benefit\ for\ nurses|kolo\ voucher\ benefit\ for\ trainees|kolo\ voucher\ benefit\ for\ part\-time\ workers|kolo\ voucher\ benefits\ for\ part\-time\ workers|kolo\ voucher\ benefit\ for\ full\-time\ workers|kolo\ voucher\ benefits\ for\ full\-time\ workers|kolo\ voucher\ benefit\ for\ our\ contractors|kolo\ voucher\ benefits\ for\ our\ contractors|kolo\ voucher\ benefit\ of\ \$250|kolo\ voucher\ benefit\ of\ \$300|kolo\ voucher\ benefit\ worth\ \$100|kolo\ voucher\ benefit\ worth\ \$500|kolo\ voucher\ benefit\ up\ to\ \$100|kolo\ voucher\ benefits\ up\ to\ \$100|kolo\ voucher\ benefit\ \(monthly\)|kolo\ voucher\ benefits\ \(monthly\)|kolo\ voucher\ benefit\ \(remote\)|kolo\ voucher\ benefit\ \(for\ employees\)|kolo\ voucher\ benefit\ subsidy|kolo\ voucher\ benefit\ discount|kolo\ voucher\ benefit\ voucher|subsidized\ kolo\ voucher\ benefit|subsidized\ kolo\ voucher\ benefits|company\ kolo\ voucher\ benefit|company\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ –\ program|kolo\ voucher\ benefit\ –\ included|kolo\ voucher\ benefit!!|kolo\ voucher\ benefits!!|kolo\ voucher\ benefit!\?|kolo\ voucher\ benefit\ for\ students|kolo\ voucher\ benefits\ for\ students|kolo\ voucher\ benefit\ for\ learners|kolo\ voucher\ benefits\ for\ learners|kolo\ voucher\ benefit\ for\ pupils|kolo\ voucher\ benefit\ for\ teachers|kolo\ voucher\ benefit\ for\ parents|kolo\ voucher\ benefit\ for\ graduates|kolo\ voucher\ benefit\ for\ alumni|kolo\ voucher\ benefit\ for\ a\ student|student\ kolo\ voucher\ benefit|student\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ credit|kolo\ voucher\ benefits\ credit|kolo\ voucher\ benefit\ credits|kolo\ voucher\ benefit\ worth\ \$250|kolo\ voucher\ benefits\ worth\ \$250|kolo\ voucher\ benefit\ worth\ \$50|kolo\ voucher\ benefit\ worth\ \$200|kolo\ voucher\ benefit\ worth\ \$75|kolo\ voucher\ benefit\ worth\ \$150|kolo\ voucher\ benefit\ of\ \$500|kolo\ voucher\ benefits\ of\ \$500|kolo\ voucher\ benefit\ up\ to\ \$250|kolo\ voucher\ benefits\ up\ to\ \$250|kolo\ voucher\ benefit\ allowance|kolo\ voucher\ benefits\ allowance|kolo\ voucher\ benefit\ cashback|kolo\ voucher\ benefit\ rebate|kolo\ voucher\ benefit\ refund|kolo\ voucher\ benefit\-programs|kolo\ voucher\ benefits\-programs|kolo\ voucher\ benefit\-plans|kolo\ voucher\ benefit\-packages|kolo\ voucher\ benefit–program|kolo\ voucher\ benefit–programs|kolo\ voucher\ benefit–plan|kolo\ voucher\ benefit–plans|kolo\ voucher\ benefit–package|kolo\ voucher\ benefit–packages|kolo\ voucher\ benefits–program|kolo\ voucher\ benefits–programs|kolo\ voucher\ benefit—program|kolo\ voucher\ benefit—programs|kolo\ voucher\ benefit—plan|kolo\ voucher\ benefit—package|kolo\ voucher\ benefit\ \(staff\)|kolo\ voucher\ benefits\ \(staff\)|kolo\ voucher\ benefit\ \(employees\)|kolo\ voucher\ benefit\ \(team\)|kolo\ voucher\ benefit\ \(all\ staff\)|kolo\ voucher\ benefit\ \(everyone\)|kolo\ voucher\ benefit\ \(for\ staff\)|no\ kolo\ voucher\ benefit|no\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ policy|kolo\ voucher\ benefits\ policy|kolo\ voucher\ benefit\ policies|kolo\ voucher\ benefits–plan|kolo\ voucher\ benefits–plans|kolo\ voucher\ benefits–package|kolo\ voucher\ benefits–packages|kolo\ voucher\ benefits—program|kolo\ voucher\ benefits—programs|kolo\ voucher\ benefits—plan|kolo\ voucher\ benefits—plans|kolo\ voucher\ benefits—package|kolo\ voucher\ benefits—packages|kolo\ voucher\ benefit—plans|kolo\ voucher\ benefit—packages|kolo\ voucher\ benefit\-perk|kolo\ voucher\ benefit\-perks|kolo\ voucher\ benefits\-perk|kolo\ voucher\ benefit\-scheme|kolo\ voucher\ benefit\-schemes|kolo\ voucher\ benefit\-option|kolo\ voucher\ benefit\-options|kolo\ voucher\ benefit\-policy|kolo\ voucher\ benefit\-policies|kolo\ voucher\ benefit\-entitlement|kolo\ voucher\ benefit\-reimbursement|kolo\ voucher\ benefit\-stipend|kolo\ voucher\ benefit\-allowance|a\ kolo\ voucher\ benefit\ plan|a\ kolo\ voucher\ benefit\ plans|a\ kolo\ voucher\ benefit\ package|a\ kolo\ voucher\ benefit\ packages|a\ kolo\ voucher\ benefits\ plan|a\ kolo\ voucher\ benefits\ package|a\ kolo\ voucher\ benefit\ perk|a\ kolo\ voucher\ benefit\ scheme|a\ kolo\ voucher\ benefit\ policy|the\ kolo\ voucher\ benefit\ plan|the\ kolo\ voucher\ benefit\ package|the\ kolo\ voucher\ benefits\ plan|the\ kolo\ voucher\ benefits\ package|the\ kolo\ voucher\ benefit\ perk|the\ kolo\ voucher\ benefit\ scheme|kolo\ voucher\ benefit\ today|kolo\ voucher\ benefits\ today|kolo\ voucher\ benefit\ now|kolo\ voucher\ benefits\ now|kolo\ voucher\ benefit\ plan\ today|kolo\ voucher\ benefit\ program\ today|kolo\ voucher\ benefit\ of\ \$400|kolo\ voucher\ benefits\ of\ \$400|kolo\ voucher\ benefit\ worth\ \$400|kolo\ voucher\ benefits\ worth\ \$400|kolo\ voucher\ benefit\ up\ to\ \$400|kolo\ voucher\ benefits\ up\ to\ \$400|kolo\ voucher\ benefit\ of\ \$600|kolo\ voucher\ benefits\ of\ \$600|kolo\ voucher\ benefit\ worth\ \$600|kolo\ voucher\ benefits\ worth\ \$600|kolo\ voucher\ benefit\ up\ to\ \$600|kolo\ voucher\ benefits\ up\ to\ \$600|kolo\ voucher\ benefit\ of\ \$800|kolo\ voucher\ benefits\ of\ \$800|kolo\ voucher\ benefit\ worth\ \$800|kolo\ voucher\ benefits\ worth\ \$800|kolo\ voucher\ benefit\ up\ to\ \$800|kolo\ voucher\ benefits\ up\ to\ \$800|kolo\ voucher\ benefit\ for\ dads|kolo\ voucher\ benefits\ for\ dads|kolo\ voucher\ benefit\ for\ fathers|kolo\ voucher\ benefits\ for\ fathers|kolo\ voucher\ benefits\ for\ parents|kolo\ voucher\ benefit\ for\ crew|kolo\ voucher\ benefits\ for\ crew|kolo\ voucher\ benefit\ for\ aides|kolo\ voucher\ benefits\ for\ aides|kolo\ voucher\ benefit\ for\ temps|kolo\ voucher\ benefits\ for\ temps|kolo\ voucher\ benefit\ for\ helpers|kolo\ voucher\ benefits\ for\ helpers|kolo\ voucher\ benefit\ for\ apprentices|kolo\ voucher\ benefits\ for\ apprentices|kolo\ voucher\ benefit\ for\ applicants|kolo\ voucher\ benefits\ for\ applicants|kolo\ voucher\ benefit\ for\ candidates|kolo\ voucher\ benefits\ for\ candidates|kolo\ voucher\ benefit\ for\ executives|kolo\ voucher\ benefits\ for\ executives|kolo\ voucher\ benefit\ bonus|kolo\ voucher\ benefits\ bonus|kolo\ voucher\ benefit\ grant|kolo\ voucher\ benefits\ grant|kolo\ voucher\ benefit\ points|kolo\ voucher\ benefits\ points|kolo\ voucher\ benefit\ reward|kolo\ voucher\ benefits\ reward|kolo\ voucher\ benefit\ coverage|kolo\ voucher\ benefits\ coverage|kolo\ voucher\ benefit\ fund|kolo\ voucher\ benefits\ fund|kolo\ voucher\ benefit\ support|kolo\ voucher\ benefits\ support|additional\ kolo\ voucher\ benefit|additional\ kolo\ voucher\ benefits|extra\ kolo\ voucher\ benefit|extra\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ \$400|kolo\ voucher\ benefits\ \$400|kolo\ voucher\ benefit\ \$600|kolo\ voucher\ benefits\ \$600|kolo\ voucher\ benefit\ \$800|kolo\ voucher\ benefits\ \$800|kolo\ voucher\ benefit\ \$900|kolo\ voucher\ benefits\ \$900|kolo\ voucher\ benefit\ of\ \$900|kolo\ voucher\ benefits\ of\ \$900|kolo\ voucher\ benefit\ worth\ \$900|kolo\ voucher\ benefits\ worth\ \$900|kolo\ voucher\ benefit\ up\ to\ \$900|kolo\ voucher\ benefits\ up\ to\ \$900|kolo\ voucher\ benefit\ for\ moms|kolo\ voucher\ benefits\ for\ moms|kolo\ voucher\ benefit\ for\ mothers|kolo\ voucher\ benefits\ for\ mothers|kolo\ voucher\ benefit\ for\ kids|kolo\ voucher\ benefits\ for\ kids|kolo\ voucher\ benefit\ for\ children|kolo\ voucher\ benefits\ for\ children|kolo\ voucher\ benefit\ for\ seniors|kolo\ voucher\ benefits\ for\ seniors|kolo\ voucher\ benefit\ for\ retirees|kolo\ voucher\ benefits\ for\ retirees|kolo\ voucher\ benefit\ for\ veterans|kolo\ voucher\ benefits\ for\ veterans|kolo\ voucher\ benefit\ for\ spouses|kolo\ voucher\ benefits\ for\ spouses|kolo\ voucher\ benefit\ for\ partners|kolo\ voucher\ benefits\ for\ partners|kolo\ voucher\ benefit\ for\ families|kolo\ voucher\ benefits\ for\ families|kolo\ voucher\ benefit\ for\ dependents|kolo\ voucher\ benefits\ for\ dependents|kolo\ voucher\ benefit\ card|kolo\ voucher\ benefits\ card|kolo\ voucher\ benefit\ pass|kolo\ voucher\ benefits\ pass|kolo\ voucher\ benefit\ access|kolo\ voucher\ benefits\ access|kolo\ voucher\ benefit\ entry|kolo\ voucher\ benefits\ entry|kolo\ voucher\ benefit\ \$1000|kolo\ voucher\ benefits\ \$1000|kolo\ voucher\ benefit\ worth\ \$1000|kolo\ voucher\ benefits\ worth\ \$1000|kolo\ voucher\ benefit\ up\ to\ \$1000|kolo\ voucher\ benefits\ up\ to\ \$1000|kolo\ voucher\ benefit\ \$125|kolo\ voucher\ benefits\ \$125|kolo\ voucher\ benefit\ \$175|kolo\ voucher\ benefits\ \$175|kolo\ voucher\ benefit\ for\ grandparents|kolo\ voucher\ benefits\ for\ grandparents|kolo\ voucher\ benefit\ for\ toddlers|kolo\ voucher\ benefits\ for\ toddlers|kolo\ voucher\ benefit\ for\ infants|kolo\ voucher\ benefits\ for\ infants|kolo\ voucher\ benefit\ for\ babies|kolo\ voucher\ benefits\ for\ babies|kolo\ voucher\ benefit\ for\ teens|kolo\ voucher\ benefits\ for\ teens|kolo\ voucher\ benefit\ for\ teenagers|kolo\ voucher\ benefits\ for\ teenagers|kolo\ voucher\ benefit\ for\ adults|kolo\ voucher\ benefits\ for\ adults|kolo\ voucher\ benefit\ for\ women|kolo\ voucher\ benefits\ for\ women|kolo\ voucher\ benefit\ for\ men|kolo\ voucher\ benefits\ for\ men|kolo\ voucher\ benefit\ for\ girls|kolo\ voucher\ benefits\ for\ girls|kolo\ voucher\ benefit\ for\ boys|kolo\ voucher\ benefits\ for\ boys|kolo\ voucher\ benefit\ ticket|kolo\ voucher\ benefits\ ticket|kolo\ voucher\ benefits\ voucher|kolo\ voucher\ benefit\ membership|kolo\ voucher\ benefits\ membership|kolo\ voucher\ benefit\ subscription|kolo\ voucher\ benefits\ subscription|kolo\ voucher\ benefit\ \$1500|kolo\ voucher\ benefits\ \$1500|kolo\ voucher\ benefit\ worth\ \$1500|kolo\ voucher\ benefits\ worth\ \$1500|kolo\ voucher\ benefit\ up\ to\ \$1500|kolo\ voucher\ benefits\ up\ to\ \$1500|kolo\ voucher\ benefit\ \$225|kolo\ voucher\ benefits\ \$225|kolo\ voucher\ benefit\ \$275|kolo\ voucher\ benefits\ \$275|kolo\ voucher\ benefit\ is\ included|kolo\ voucher\ benefits\ are\ included|kolo\ voucher\ benefit\ is\ provided|kolo\ voucher\ benefits\ are\ provided|kolo\ voucher\ benefit\ \-\ included|kolo\ voucher\ benefits\ \-\ included|kolo\ voucher\ benefit\ \-\ provided|kolo\ voucher\ benefits\ \-\ provided|a\ monthly\ kolo\ voucher\ benefit|a\ monthly\ kolo\ voucher\ benefits|the\ monthly\ kolo\ voucher\ benefit|kolo\ voucher\ benefit\ per\ month|kolo\ voucher\ benefits\ per\ month|kolo\ voucher\ benefit\ per\ year|kolo\ voucher\ benefits\ per\ year|kolo\ voucher\ benefit\ \(worth\ \$100\)|kolo\ voucher\ benefits\ \(worth\ \$100\)|kolo\ voucher\ benefit\ \&\ more|kolo\ voucher\ benefits\ \&\ more|kolo\ voucher\ benefit\ from\ day\ one|kolo\ voucher\ benefits\ from\ day\ one|kolo\ voucher\ benefit\ for\ every\ employee|kolo\ voucher\ benefits\ for\ every\ employee|kolo\ voucher\ benefit\ for\ each\ employee|kolo\ voucher\ benefits\ for\ each\ employee|kolo\ voucher\ benefit\ for\ every\ worker|kolo\ voucher\ benefits\ for\ every\ worker|kolo\ voucher\ benefit\ for\ each\ worker|kolo\ voucher\ benefits\ for\ each\ worker|kolo\ voucher\ benefit\ for\ employee|kolo\ voucher\ benefits\ for\ employee|kolo\ voucher\ benefit\ for\ worker|kolo\ voucher\ benefits\ for\ worker|kolo\ voucher\ benefit\ for\ all\ the\ staff|kolo\ voucher\ benefits\ for\ all\ the\ staff|kolo\ voucher\ benefit\ for\ all\ the\ employees|kolo\ voucher\ benefits\ for\ all\ the\ employees|kolo\ voucher\ benefit\ perks|kolo\ voucher\ benefits\ perks|kolo\ voucher\ benefit\ weekly|kolo\ voucher\ benefits\ weekly|kolo\ voucher\ benefit\ \$700|kolo\ voucher\ benefits\ \$700|kolo\ voucher\ benefit\ \$500|kolo\ voucher\ benefits\ \$500|kolo\ voucher\ benefit\ worth\ \$950|kolo\ voucher\ benefits\ worth\ \$950|kolo\ voucher\ benefit\ worth\ \$700|kolo\ voucher\ benefits\ worth\ \$700|kolo\ voucher\ benefit\ up\ to\ \$700|kolo\ voucher\ benefits\ up\ to\ \$700|kolo\ voucher\ benefit\ for\ sons|kolo\ voucher\ benefits\ for\ sons|kolo\ voucher\ benefit\ for\ daughters|kolo\ voucher\ benefits\ for\ daughters|kolo\ voucher\ benefit\ for\ siblings|kolo\ voucher\ benefits\ for\ siblings|kolo\ voucher\ benefit\ for\ brothers|kolo\ voucher\ benefits\ for\ brothers|kolo\ voucher\ benefit\ for\ sisters|kolo\ voucher\ benefits\ for\ sisters|kolo\ voucher\ benefit\ for\ husbands|kolo\ voucher\ benefits\ for\ husbands|kolo\ voucher\ benefit\ for\ wives|kolo\ voucher\ benefits\ for\ wives|kolo\ voucher\ benefit\ for\ grandchildren|kolo\ voucher\ benefits\ for\ grandchildren|kolo\ voucher\ benefit\ for\ nieces|kolo\ voucher\ benefits\ for\ nieces|kolo\ voucher\ benefit\ for\ nephews|kolo\ voucher\ benefits\ for\ nephews|kolo\ voucher\ benefit\ for\ uncles|kolo\ voucher\ benefits\ for\ uncles|kolo\ voucher\ benefit\ for\ aunts|kolo\ voucher\ benefits\ for\ aunts|kolo\ voucher\ benefit\ for\ cousins|kolo\ voucher\ benefits\ for\ cousins|kolo\ voucher\ benefit\ wallet|kolo\ voucher\ benefits\ wallet|kolo\ voucher\ benefit\ gift|kolo\ voucher\ benefits\ gift|kolo\ voucher\ benefit\ coupon|kolo\ voucher\ benefits\ coupon|kolo\ voucher\ benefit\ deal|kolo\ voucher\ benefits\ deal|kolo\ voucher\ benefit\ credit\ card|kolo\ voucher\ benefits\ credit\ card|kolo\ voucher\ benefit\ gift\ card|kolo\ voucher\ benefits\ gift\ card|kolo\ voucher\ benefit\ \$2000|kolo\ voucher\ benefits\ \$2000|kolo\ voucher\ benefit\ worth\ \$2000|kolo\ voucher\ benefits\ worth\ \$2000|kolo\ voucher\ benefit\ up\ to\ \$2000|kolo\ voucher\ benefits\ up\ to\ \$2000|kolo\ voucher\ benefit\ \$325|kolo\ voucher\ benefits\ \$325|kolo\ voucher\ benefit\ \$375|kolo\ voucher\ benefits\ \$375|kolo\ voucher\ benefit…|kolo\ voucher\ benefits…|kolo\ voucher\ benefit\ …|kolo\ voucher\ benefits\ …|kolo\ voucher\ benefit\-|kolo\ voucher\ benefits\-|kolo\ voucher\ benefit\ \-|kolo\ voucher\ benefits\ \-|kolo\ voucher\ benefit–|kolo\ voucher\ benefits–|kolo\ voucher\ benefit—|kolo\ voucher\ benefits—|kolo\ voucher\ benefit\ wallet\ for\ employees|kolo\ voucher\ benefits\ wallet\ for\ employees|kolo\ voucher\ benefit\ wallet\ for\ staff|kolo\ voucher\ benefits\ wallet\ for\ staff|kolo\ voucher\ benefit\ for\ in\-laws|kolo\ voucher\ benefits\ for\ in\-laws|kolo\ voucher\ benefit\ for\ stepchildren|kolo\ voucher\ benefits\ for\ stepchildren|kolo\ voucher\ benefit\ for\ stepkids|kolo\ voucher\ benefits\ for\ stepkids|kolo\ voucher\ benefit\ for\ foster\ children|kolo\ voucher\ benefits\ for\ foster\ children|kolo\ voucher\ benefit\ for\ adopted\ children|kolo\ voucher\ benefits\ for\ adopted\ children|kolo\ voucher\ benefit\ for\ godchildren|kolo\ voucher\ benefits\ for\ godchildren|kolo\ voucher\ benefit\ for\ grandsons|kolo\ voucher\ benefits\ for\ grandsons|kolo\ voucher\ benefit\ for\ granddaughters|kolo\ voucher\ benefits\ for\ granddaughters|kolo\ voucher\ benefit\ for\ great\-grandchildren|kolo\ voucher\ benefits\ for\ great\-grandchildren|kolo\ voucher\ benefit\ for\ parents\-in\-law|kolo\ voucher\ benefits\ for\ parents\-in\-law|kolo\ voucher\ benefit\ for\ mothers\-in\-law|kolo\ voucher\ benefits\ for\ mothers\-in\-law|kolo\ voucher\ benefit\ for\ fathers\-in\-law|kolo\ voucher\ benefits\ for\ fathers\-in\-law|kolo\ voucher\ benefit\ for\ sisters\-in\-law|kolo\ voucher\ benefits\ for\ sisters\-in\-law|kolo\ voucher\ benefit\ for\ brothers\-in\-law|kolo\ voucher\ benefits\ for\ brothers\-in\-law|kolo\ voucher\ benefit\ check|kolo\ voucher\ benefits\ check|kolo\ voucher\ benefit\ payout|kolo\ voucher\ benefits\ payout|kolo\ voucher\ benefit\ app|kolo\ voucher\ benefits\ app|kolo\ voucher\ benefit\ portal|kolo\ voucher\ benefits\ portal|kolo\ voucher\ benefit\ account|kolo\ voucher\ benefits\ account|kolo\ voucher\ benefit\ balance|kolo\ voucher\ benefits\ balance|kolo\ voucher\ benefit\ \$2500|kolo\ voucher\ benefits\ \$2500|kolo\ voucher\ benefit\ worth\ \$2500|kolo\ voucher\ benefits\ worth\ \$2500|kolo\ voucher\ benefit\ up\ to\ \$2500|kolo\ voucher\ benefits\ up\ to\ \$2500|kolo\ voucher\ benefit\ \$100|kolo\ voucher\ benefits\ \$100|kolo\ voucher\ benefit\ \$425|kolo\ voucher\ benefits\ \$425|kolo\ voucher\ benefit\ \$475|kolo\ voucher\ benefits\ \$475|kolo\ voucher\ benefit\ each\ month|kolo\ voucher\ benefits\ each\ month|kolo\ voucher\ benefit\ every\ month|kolo\ voucher\ benefits\ every\ month|kolo\ voucher\ benefit\ each\ year|kolo\ voucher\ benefits\ each\ year|kolo\ voucher\ benefit\ every\ year|kolo\ voucher\ benefits\ every\ year|kolo\ voucher\ benefit\ each\ week|kolo\ voucher\ benefits\ each\ week|kolo\ voucher\ benefit\ every\ week|kolo\ voucher\ benefits\ every\ week|kolo\ voucher\ benefit\ each\ day|kolo\ voucher\ benefits\ each\ day|kolo\ voucher\ benefit\ every\ day|kolo\ voucher\ benefits\ every\ day|kolo\ voucher\ benefit\ per\ week|kolo\ voucher\ benefits\ per\ week|kolo\ voucher\ benefit\ per\ day|kolo\ voucher\ benefits\ per\ day|kolo\ voucher\ benefit;|kolo\ voucher\ benefits;|kolo\ voucher\ benefit,|kolo\ voucher\ benefits,|kolo\ voucher\ benefit\ check\ for\ employees|kolo\ voucher\ benefits\ check\ for\ employees|kolo\ voucher\ benefit\ account\ for\ staff|kolo\ voucher\ benefits\ account\ for\ staff|free\ kolo\ voucher\ benefits\ for\ all\ staff|free\ kolo\ voucher\ benefit\ for\ all\ employees|free\ kolo\ voucher\ benefits\ for\ all\ employees|free\ kolo\ voucher\ benefits\ for\ team|free\ kolo\ voucher\ benefit\ for\ volunteers|free\ kolo\ voucher\ benefits\ for\ volunteers|free\ kolo\ voucher\ benefit\ for\ workers|free\ kolo\ voucher\ benefits\ for\ workers|free\ kolo\ voucher\ benefit\ for\ everyone|free\ kolo\ voucher\ benefits\ for\ everyone|free\ kolo\ voucher\ benefit\ for\ team\ members|free\ kolo\ voucher\ benefits\ for\ team\ members|free\ kolo\ voucher\ benefit\ for\ colleagues|free\ kolo\ voucher\ benefits\ for\ colleagues|includes\ kolo\ voucher\ benefit\ for\ staff|includes\ kolo\ voucher\ benefits\ for\ staff|includes\ kolo\ voucher\ benefit\ for\ employees|includes\ kolo\ voucher\ benefits\ for\ employees|includes\ kolo\ voucher\ benefit\ for\ all\ staff|includes\ kolo\ voucher\ benefits\ for\ all\ staff|includes\ kolo\ voucher\ benefit\ for\ all\ employees|includes\ kolo\ voucher\ benefits\ for\ all\ employees|includes\ kolo\ voucher\ benefit\ for\ team|includes\ kolo\ voucher\ benefits\ for\ team|includes\ kolo\ voucher\ benefit\ for\ volunteers|includes\ kolo\ voucher\ benefits\ for\ volunteers|includes\ kolo\ voucher\ benefit\ for\ workers|includes\ kolo\ voucher\ benefits\ for\ workers|includes\ kolo\ voucher\ benefit\ for\ everyone|includes\ kolo\ voucher\ benefits\ for\ everyone|includes\ kolo\ voucher\ benefit\ for\ team\ members|includes\ kolo\ voucher\ benefits\ for\ team\ members|includes\ kolo\ voucher\ benefit\ for\ colleagues|includes\ kolo\ voucher\ benefits\ for\ colleagues|with\ kolo\ voucher\ benefit\ for\ staff|with\ kolo\ voucher\ benefits\ for\ staff|with\ kolo\ voucher\ benefit\ for\ employees|with\ kolo\ voucher\ benefits\ for\ employees|with\ kolo\ voucher\ benefit\ for\ all\ staff|with\ kolo\ voucher\ benefits\ for\ all\ staff|with\ kolo\ voucher\ benefit\ for\ all\ employees|with\ kolo\ voucher\ benefits\ for\ all\ employees|with\ kolo\ voucher\ benefit\ for\ team|with\ kolo\ voucher\ benefits\ for\ team|with\ kolo\ voucher\ benefit\ for\ volunteers|with\ kolo\ voucher\ benefits\ for\ volunteers|with\ kolo\ voucher\ benefit\ for\ workers|with\ kolo\ voucher\ benefits\ for\ workers|with\ kolo\ voucher\ benefit\ for\ everyone|with\ kolo\ voucher\ benefits\ for\ everyone|with\ kolo\ voucher\ benefit\ for\ team\ members|with\ kolo\ voucher\ benefits\ for\ team\ members|with\ kolo\ voucher\ benefit\ for\ colleagues|with\ kolo\ voucher\ benefits\ for\ colleagues|our\ kolo\ voucher\ benefits\ for\ employees|our\ kolo\ voucher\ benefit\ for\ all\ staff|our\ kolo\ voucher\ benefits\ for\ all\ staff|our\ kolo\ voucher\ benefit\ for\ all\ employees|our\ kolo\ voucher\ benefits\ for\ all\ employees|our\ kolo\ voucher\ benefits\ for\ team|our\ kolo\ voucher\ benefit\ for\ volunteers|our\ kolo\ voucher\ benefits\ for\ volunteers|our\ kolo\ voucher\ benefit\ for\ workers|our\ kolo\ voucher\ benefits\ for\ workers|our\ kolo\ voucher\ benefit\ for\ everyone|our\ kolo\ voucher\ benefits\ for\ everyone|our\ kolo\ voucher\ benefit\ for\ team\ members|our\ kolo\ voucher\ benefits\ for\ team\ members|our\ kolo\ voucher\ benefit\ for\ colleagues|our\ kolo\ voucher\ benefits\ for\ colleagues|your\ kolo\ voucher\ benefits\ for\ staff|your\ kolo\ voucher\ benefit\ for\ employees|your\ kolo\ voucher\ benefits\ for\ employees|your\ kolo\ voucher\ benefit\ for\ all\ staff|your\ kolo\ voucher\ benefits\ for\ all\ staff|your\ kolo\ voucher\ benefit\ for\ all\ employees|your\ kolo\ voucher\ benefits\ for\ all\ employees|your\ kolo\ voucher\ benefit\ for\ team|your\ kolo\ voucher\ benefits\ for\ team|your\ kolo\ voucher\ benefit\ for\ volunteers|your\ kolo\ voucher\ benefits\ for\ volunteers|your\ kolo\ voucher\ benefit\ for\ workers|your\ kolo\ voucher\ benefits\ for\ workers|your\ kolo\ voucher\ benefit\ for\ everyone|your\ kolo\ voucher\ benefits\ for\ everyone|your\ kolo\ voucher\ benefit\ for\ team\ members|your\ kolo\ voucher\ benefits\ for\ team\ members|your\ kolo\ voucher\ benefit\ for\ colleagues|your\ kolo\ voucher\ benefits\ for\ colleagues|kolo\ voucher\ benefit\ for\ widows|kolo\ voucher\ benefits\ for\ widows|kolo\ voucher\ benefit\ for\ widowers|kolo\ voucher\ benefits\ for\ widowers|kolo\ voucher\ benefit\ for\ orphans|kolo\ voucher\ benefits\ for\ orphans|kolo\ voucher\ benefit\ for\ foster\ parents|kolo\ voucher\ benefits\ for\ foster\ parents|kolo\ voucher\ benefit\ for\ single\ parents|kolo\ voucher\ benefits\ for\ single\ parents|kolo\ voucher\ benefit\ for\ new\ parents|kolo\ voucher\ benefits\ for\ new\ parents|kolo\ voucher\ benefit\ for\ expecting\ mothers|kolo\ voucher\ benefits\ for\ expecting\ mothers|kolo\ voucher\ benefit\ for\ pregnant\ women|kolo\ voucher\ benefits\ for\ pregnant\ women|kolo\ voucher\ benefit\ helpline|kolo\ voucher\ benefits\ helpline|kolo\ voucher\ benefit\ hotline|kolo\ voucher\ benefits\ hotline|kolo\ voucher\ benefit\ center|kolo\ voucher\ benefits\ center|kolo\ voucher\ benefit\ centre|kolo\ voucher\ benefits\ centre|kolo\ voucher\ benefit\ office|kolo\ voucher\ benefits\ office|kolo\ voucher\ benefit\ desk|kolo\ voucher\ benefits\ desk|kolo\ voucher\ benefit\ line|kolo\ voucher\ benefits\ line|kolo\ voucher\ benefit\ \$3000|kolo\ voucher\ benefits\ \$3000|kolo\ voucher\ benefit\ worth\ \$3000|kolo\ voucher\ benefits\ worth\ \$3000|kolo\ voucher\ benefit\ up\ to\ \$3000|kolo\ voucher\ benefits\ up\ to\ \$3000|kolo\ voucher\ benefit\ \$525|kolo\ voucher\ benefits\ \$525|kolo\ voucher\ benefit\ \$575|kolo\ voucher\ benefits\ \$575|kolo\ voucher\ benefit\ twice\ a\ month|kolo\ voucher\ benefits\ twice\ a\ month|kolo\ voucher\ benefit\ twice\ a\ year|kolo\ voucher\ benefits\ twice\ a\ year|kolo\ voucher\ benefit\ once\ a\ month|kolo\ voucher\ benefits\ once\ a\ month|kolo\ voucher\ benefit\ once\ a\ year|kolo\ voucher\ benefits\ once\ a\ year|kolo\ voucher\ benefit\.\.|kolo\ voucher\ benefits\.\.|free\ kolo\-voucher\ benefit|free\ kolo\-voucher\ benefits|includes\ kolo\-voucher\ benefit|includes\ kolo\-voucher\ benefits|with\ kolo\-voucher\ benefit|with\ kolo\-voucher\ benefits|our\ kolo\-voucher\ benefit|our\ kolo\-voucher\ benefits|your\ kolo\-voucher\ benefit|your\ kolo\-voucher\ benefits|a\ kolo\-voucher\ benefits|the\ kolo\-voucher\ benefit|monthly\ kolo\-voucher\ benefit|monthly\ kolo\-voucher\ benefits|annual\ kolo\-voucher\ benefit|annual\ kolo\-voucher\ benefits|generous\ kolo\-voucher\ benefit|generous\ kolo\-voucher\ benefits|paid\ kolo\-voucher\ benefit|paid\ kolo\-voucher\ benefits|kolo\-voucher\ benefits\ for\ employees|kolo\-voucher\ benefits\ for\ all\ staff|kolo\-voucher\ benefits\ for\ all\ employees|kolo\-voucher\ benefits\ for\ team|kolo\-voucher\ benefit\ for\ volunteers|kolo\-voucher\ benefits\ for\ volunteers|kolo\-voucher\ benefit\ for\ workers|kolo\-voucher\ benefits\ for\ workers|kolo\-voucher\ benefit\ for\ everyone|kolo\-voucher\ benefits\ for\ everyone|kolo\-voucher\ benefit\ for\ team\ members|kolo\-voucher\ benefits\ for\ team\ members|kolo\-voucher\ benefit\ for\ colleagues|kolo\-voucher\ benefits\ for\ colleagues|kolo\-voucher\ benefit\ for\ contractors|kolo\-voucher\ benefits\ for\ contractors|kolo\-voucher\ benefit\ for\ interns|kolo\-voucher\ benefits\ for\ interns|kolo\-voucher\ benefit\ package|kolo\-voucher\ benefits\ package|kolo\-voucher\ benefit\ scheme|kolo\-voucher\ benefits\ scheme|kolo\-voucher\ benefit\ policy|kolo\-voucher\ benefits\ policy|kolo\-voucher\ benefit\ perk|kolo\-voucher\ benefits\ perk|kolo\-voucher\ benefit\ options|kolo\-voucher\ benefits\ options|kolo\ voucher\ benefit\ \$3500|kolo\ voucher\ benefits\ \$3500|kolo\ voucher\ benefit\ worth\ \$3500|kolo\ voucher\ benefits\ worth\ \$3500|kolo\ voucher\ benefit\ up\ to\ \$3500|kolo\ voucher\ benefits\ up\ to\ \$3500|kolo\ voucher\ benefit\ \$625|kolo\ voucher\ benefits\ \$625|kolo\ voucher\ benefit\ \$675|kolo\ voucher\ benefits\ \$675|kolo\ voucher\ benefit\ for\ stepparents|kolo\ voucher\ benefits\ for\ stepparents|kolo\ voucher\ benefit\ for\ stepmothers|kolo\ voucher\ benefits\ for\ stepmothers|kolo\ voucher\ benefit\ for\ stepfathers|kolo\ voucher\ benefits\ for\ stepfathers|kolo\ voucher\ benefit\ for\ godparents|kolo\ voucher\ benefits\ for\ godparents|kolo\ voucher\ benefit\ for\ godmothers|kolo\ voucher\ benefits\ for\ godmothers|kolo\ voucher\ benefit\ for\ godfathers|kolo\ voucher\ benefits\ for\ godfathers|kolo\ voucher\ benefit\ for\ boyfriends|kolo\ voucher\ benefits\ for\ boyfriends|kolo\ voucher\ benefit\ for\ girlfriends|kolo\ voucher\ benefits\ for\ girlfriends|kolo\ voucher\ benefit\ marketplace|kolo\ voucher\ benefits\ marketplace|kolo\ voucher\ benefit\ store|kolo\ voucher\ benefits\ store|kolo\ voucher\ benefit\ shop|kolo\ voucher\ benefits\ shop|kolo\ voucher\ benefit\ catalog|kolo\ voucher\ benefits\ catalog|kolo\ voucher\ benefit\ catalogue|kolo\ voucher\ benefits\ catalogue|kolo\ voucher\ benefit\ directory|kolo\ voucher\ benefits\ directory|kolo\ voucher\ benefit\ guide|kolo\ voucher\ benefits\ guide|kolo\ voucher\ benefit\ handbook|kolo\ voucher\ benefits\ handbook|kolo\ voucher\ benefit\ every\ other\ month|kolo\ voucher\ benefits\ every\ other\ month|kolo\ voucher\ benefit\ every\ other\ year|kolo\ voucher\ benefits\ every\ other\ year|kolo\ voucher\ benefit\ every\ other\ week|kolo\ voucher\ benefits\ every\ other\ week|kolo\ voucher\ benefit\ twice\ weekly|kolo\ voucher\ benefits\ twice\ weekly|kolo\ voucher\ benefit\ twice\ monthly|kolo\ voucher\ benefits\ twice\ monthly|kolo\ voucher\ benefit\ twice\ yearly|kolo\ voucher\ benefits\ twice\ yearly|kolo\ voucher\ benefit\ once\ weekly|kolo\ voucher\ benefits\ once\ weekly|kolo\ voucher\ benefits\.\.\.|"kolo\ voucher\ benefit"|"kolo\ voucher\ benefits"|'kolo\ voucher\ benefit'|'kolo\ voucher\ benefits'|“kolo\ voucher\ benefit”|“kolo\ voucher\ benefits”|‘kolo\ voucher\ benefit’|‘kolo\ voucher\ benefits’|\[kolo\ voucher\ benefit\]|\[kolo\ voucher\ benefits\]|\{kolo\ voucher\ benefit\}|\{kolo\ voucher\ benefits\}|«kolo\ voucher\ benefit»|«kolo\ voucher\ benefits»|\(kolo\ voucher\ benefit|\(kolo\ voucher\ benefits|\[kolo\ voucher\ benefit|\[kolo\ voucher\ benefits|kolo​\ voucher\ benefit|kolo​\ voucher\ benefits|kolo\ voucher\ bene​fit|kolo\ voucher\ bene​fits|kolo‌\ voucher\ benefit|kolo‌\ voucher\ benefits|kolo\ voucher\ bene‌fit|kolo\ voucher\ bene‌fits|kolo‍\ voucher\ benefit|kolo‍\ voucher\ benefits|kolo\ voucher\ bene‍fit|kolo\ voucher\ bene‍fits|kolo­\ voucher\ benefit|kolo­\ voucher\ benefits|kolo\ voucher\ bene­fit|kolo\ voucher\ bene­fits|kolo⁠\ voucher\ benefit|kolo⁠\ voucher\ benefits|kolo\ voucher\ bene⁠fit|kolo\ voucher\ bene⁠fits|kolo﻿\ voucher\ benefit|kolo﻿\ voucher\ benefits|kolo\ voucher\ bene﻿fit|kolo\ voucher\ bene﻿fits|kolo\ voucher\ benefit\ \&\ perks|kolo\ voucher\ benefits\ \&\ perks|kolo\ voucher\ benefit\ \+\ perks|kolo\ voucher\ benefits\ \+\ perks|kolo\ voucher\ benefit\ \&\ benefits|kolo\ voucher\ benefits\ \&\ benefits|kolo\ voucher\ benefit\ \+\ benefits|kolo\ voucher\ benefits\ \+\ benefits|kolo\ voucher\ benefit\ \&\ extras|kolo\ voucher\ benefits\ \&\ extras|kolo\ voucher\ benefit\ \+\ extras|kolo\ voucher\ benefits\ \+\ extras|plus\ kolo\ voucher\ benefit|plus\ kolo\ voucher\ benefits|plus\ kolo\ voucher\ benefit\ program|plus\ kolo\ voucher\ benefits\ program|also\ kolo\ voucher\ benefit|also\ kolo\ voucher\ benefits|also\ kolo\ voucher\ benefit\ program|also\ kolo\ voucher\ benefits\ program|our\ kolo\ voucher\ benefit\ scheme|our\ kolo\ voucher\ benefits\ scheme|our\ kolo\ voucher\ benefit\ perk|our\ kolo\ voucher\ benefits\ perk|your\ kolo\ voucher\ benefits\ program|your\ kolo\ voucher\ benefits\ plan|your\ kolo\ voucher\ benefit\ package|your\ kolo\ voucher\ benefits\ package|your\ kolo\ voucher\ benefit\ scheme|your\ kolo\ voucher\ benefits\ scheme|your\ kolo\ voucher\ benefit\ perk|your\ kolo\ voucher\ benefits\ perk|the\ kolo\ voucher\ benefits\ program|the\ kolo\ voucher\ benefits\ scheme|the\ kolo\ voucher\ benefits\ perk|a\ kolo\ voucher\ benefits\ scheme|a\ kolo\ voucher\ benefits\ perk|free\ kolo\ voucher\ benefit\ package|free\ kolo\ voucher\ benefits\ package|free\ kolo\ voucher\ benefit\ scheme|free\ kolo\ voucher\ benefits\ scheme|free\ kolo\ voucher\ benefit\ perk|free\ kolo\ voucher\ benefits\ perk|staff\ kolo\ voucher\ benefits\ program|staff\ kolo\ voucher\ benefit\ plan|staff\ kolo\ voucher\ benefits\ plan|staff\ kolo\ voucher\ benefit\ package|staff\ kolo\ voucher\ benefits\ package|staff\ kolo\ voucher\ benefit\ scheme|staff\ kolo\ voucher\ benefits\ scheme|staff\ kolo\ voucher\ benefit\ perk|staff\ kolo\ voucher\ benefits\ perk|employee\ kolo\ voucher\ benefits\ plan|employee\ kolo\ voucher\ benefit\ package|employee\ kolo\ voucher\ benefits\ package|employee\ kolo\ voucher\ benefit\ scheme|employee\ kolo\ voucher\ benefits\ scheme|employee\ kolo\ voucher\ benefit\ perk|employee\ kolo\ voucher\ benefits\ perk|monthly\ kolo\ voucher\ benefit\ scheme|monthly\ kolo\ voucher\ benefits\ scheme|monthly\ kolo\ voucher\ benefit\ perk|monthly\ kolo\ voucher\ benefits\ perk|annual\ kolo\ voucher\ benefits\ program|annual\ kolo\ voucher\ benefits\ plan|annual\ kolo\ voucher\ benefits\ package|annual\ kolo\ voucher\ benefit\ scheme|annual\ kolo\ voucher\ benefits\ scheme|annual\ kolo\ voucher\ benefit\ perk|annual\ kolo\ voucher\ benefits\ perk|generous\ kolo\ voucher\ benefits\ plan|generous\ kolo\ voucher\ benefits\ package|generous\ kolo\ voucher\ benefit\ scheme|generous\ kolo\ voucher\ benefits\ scheme|generous\ kolo\ voucher\ benefit\ perk|generous\ kolo\ voucher\ benefits\ perk|paid\ kolo\ voucher\ benefit\ program|paid\ kolo\ voucher\ benefits\ program|paid\ kolo\ voucher\ benefit\ plan|paid\ kolo\ voucher\ benefits\ plan|paid\ kolo\ voucher\ benefit\ package|paid\ kolo\ voucher\ benefits\ package|paid\ kolo\ voucher\ benefit\ scheme|paid\ kolo\ voucher\ benefits\ scheme|paid\ kolo\ voucher\ benefit\ perk|paid\ kolo\ voucher\ benefits\ perk|includes\ kolo\ voucher\ benefits\ program|includes\ kolo\ voucher\ benefit\ plan|includes\ kolo\ voucher\ benefits\ plan|includes\ kolo\ voucher\ benefit\ package|includes\ kolo\ voucher\ benefits\ package|includes\ kolo\ voucher\ benefit\ scheme|includes\ kolo\ voucher\ benefits\ scheme|includes\ kolo\ voucher\ benefit\ perk|includes\ kolo\ voucher\ benefits\ perk|with\ kolo\ voucher\ benefit\ program|with\ kolo\ voucher\ benefits\ program|with\ kolo\ voucher\ benefit\ plan|with\ kolo\ voucher\ benefits\ plan|with\ kolo\ voucher\ benefit\ package|with\ kolo\ voucher\ benefits\ package|with\ kolo\ voucher\ benefit\ scheme|with\ kolo\ voucher\ benefits\ scheme|with\ kolo\ voucher\ benefit\ perk|with\ kolo\ voucher\ benefits\ perk|kolo\ voucher\ benefit\ for\ fiances|kolo\ voucher\ benefits\ for\ fiances|kolo\ voucher\ benefit\ for\ fiancees|kolo\ voucher\ benefits\ for\ fiancees|kolo\ voucher\ benefit\ for\ roommates|kolo\ voucher\ benefits\ for\ roommates|kolo\ voucher\ benefit\ for\ housemates|kolo\ voucher\ benefits\ for\ housemates|kolo\ voucher\ benefit\ for\ neighbors|kolo\ voucher\ benefits\ for\ neighbors|kolo\ voucher\ benefit\ for\ neighbours|kolo\ voucher\ benefits\ for\ neighbours|kolo\ voucher\ benefit\ for\ guests|kolo\ voucher\ benefits\ for\ guests|kolo\ voucher\ benefit\ for\ visitors|kolo\ voucher\ benefits\ for\ visitors|kolo\ voucher\ benefit\ lounge|kolo\ voucher\ benefits\ lounge|kolo\ voucher\ benefit\ room|kolo\ voucher\ benefits\ room|kolo\ voucher\ benefit\ space|kolo\ voucher\ benefits\ space|kolo\ voucher\ benefit\ area|kolo\ voucher\ benefits\ area|kolo\ voucher\ benefit\ zone|kolo\ voucher\ benefits\ zone|kolo\ voucher\ benefit\ corner|kolo\ voucher\ benefits\ corner|kolo\ voucher\ benefit\ hub|kolo\ voucher\ benefits\ hub|kolo\ voucher\ benefit\ club|kolo\ voucher\ benefits\ club|kolo\ voucher\ benefit\ \$4000|kolo\ voucher\ benefits\ \$4000|kolo\ voucher\ benefit\ worth\ \$4000|kolo\ voucher\ benefits\ worth\ \$4000|kolo\ voucher\ benefit\ up\ to\ \$4000|kolo\ voucher\ benefits\ up\ to\ \$4000|kolo\ voucher\ benefit\ \$725|kolo\ voucher\ benefits\ \$725|kolo\ voucher\ benefit\ \$775|kolo\ voucher\ benefits\ \$775|kolo\ voucher\ benefit\ every\ fortnight|kolo\ voucher\ benefits\ every\ fortnight|kolo\ voucher\ benefit\ fortnightly|kolo\ voucher\ benefits\ fortnightly|kolo\ voucher\ benefit\ biweekly|kolo\ voucher\ benefits\ biweekly|kolo\ voucher\ benefit\ every\ two\ weeks|kolo\ voucher\ benefits\ every\ two\ weeks|kolo\ voucher\ benefit\ every\ two\ months|kolo\ voucher\ benefits\ every\ two\ months|kolo\ voucher\ benefit\~|kolo\ voucher\ benefits\~|kolo\ voucher\ benefit\*|kolo\ voucher\ benefits\*|kolo\ voucher\ benefit\ for\ landlords|kolo\ voucher\ benefits\ for\ landlords|kolo\ voucher\ benefit\ for\ landladies|kolo\ voucher\ benefits\ for\ landladies|kolo\ voucher\ benefit\ for\ tenants|kolo\ voucher\ benefits\ for\ tenants|kolo\ voucher\ benefit\ for\ renters|kolo\ voucher\ benefits\ for\ renters|kolo\ voucher\ benefit\ for\ homeowners|kolo\ voucher\ benefits\ for\ homeowners|kolo\ voucher\ benefit\ for\ residents|kolo\ voucher\ benefits\ for\ residents|kolo\ voucher\ benefit\ for\ occupants|kolo\ voucher\ benefits\ for\ occupants|kolo\ voucher\ benefit\ for\ dwellers|kolo\ voucher\ benefits\ for\ dwellers|kolo\ voucher\ benefit\ for\ lodgers|kolo\ voucher\ benefits\ for\ lodgers|kolo\ voucher\ benefit\ for\ boarders|kolo\ voucher\ benefits\ for\ boarders|kolo\ voucher\ benefit\ arena|kolo\ voucher\ benefits\ arena|kolo\ voucher\ benefit\ stadium|kolo\ voucher\ benefits\ stadium|kolo\ voucher\ benefit\ venue|kolo\ voucher\ benefits\ venue|kolo\ voucher\ benefit\ campus|kolo\ voucher\ benefits\ campus|kolo\ voucher\ benefit\ facility|kolo\ voucher\ benefits\ facility|kolo\ voucher\ benefit\ complex|kolo\ voucher\ benefits\ complex|kolo\ voucher\ benefit\ pavilion|kolo\ voucher\ benefits\ pavilion|kolo\ voucher\ benefit\ terrace|kolo\ voucher\ benefits\ terrace|kolo\ voucher\ benefit\ balcony|kolo\ voucher\ benefits\ balcony|kolo\ voucher\ benefit\ deck|kolo\ voucher\ benefits\ deck|kolo\ voucher\ benefit\ patio|kolo\ voucher\ benefits\ patio|kolo\ voucher\ benefit\ \$4500|kolo\ voucher\ benefits\ \$4500|kolo\ voucher\ benefit\ worth\ \$4500|kolo\ voucher\ benefits\ worth\ \$4500|kolo\ voucher\ benefit\ up\ to\ \$4500|kolo\ voucher\ benefits\ up\ to\ \$4500|kolo\ voucher\ benefit\ \$825|kolo\ voucher\ benefits\ \$825|kolo\ voucher\ benefit\ \$875|kolo\ voucher\ benefits\ \$875|kolo\ voucher\ benefit\ each\ quarter|kolo\ voucher\ benefits\ each\ quarter|kolo\ voucher\ benefit\ per\ quarter|kolo\ voucher\ benefits\ per\ quarter|kolo\ voucher\ benefit\ every\ semester|kolo\ voucher\ benefits\ every\ semester|kolo\ voucher\ benefit\ each\ semester|kolo\ voucher\ benefits\ each\ semester|kolo\ voucher\ benefit\ per\ semester|kolo\ voucher\ benefits\ per\ semester|kolo\ voucher\ benefit\ every\ trimester|kolo\ voucher\ benefits\ every\ trimester|kolo\ voucher\ benefit\^|kolo\ voucher\ benefits\^|kolo\ voucher\ benefit\#|kolo\ voucher\ benefits\#|kolo\ voucher\ benefit@|kolo\ voucher\ benefits@|•kolo\ voucher\ benefit|•kolo\ voucher\ benefits|\*\ kolo\ voucher\ benefit|\*\ kolo\ voucher\ benefits|>\ kolo\ voucher\ benefit|>\ kolo\ voucher\ benefits|—\ kolo\ voucher\ benefit|—\ kolo\ voucher\ benefits|–\ kolo\ voucher\ benefit|–\ kolo\ voucher\ benefits|enjoy\ kolo\ voucher\ benefit|enjoy\ kolo\ voucher\ benefits|enjoy\ kolo\ voucher\ benefit\ program|enjoy\ kolo\ voucher\ benefits\ program|get\ kolo\ voucher\ benefit|get\ kolo\ voucher\ benefits|get\ kolo\ voucher\ benefit\ program|get\ kolo\ voucher\ benefits\ program|receive\ kolo\ voucher\ benefit|receive\ kolo\ voucher\ benefits|receive\ kolo\ voucher\ benefit\ program|receive\ kolo\ voucher\ benefits\ program|offering\ kolo\ voucher\ benefit|offering\ kolo\ voucher\ benefits|offering\ kolo\ voucher\ benefit\ program|offering\ kolo\ voucher\ benefits\ program|providing\ kolo\ voucher\ benefit|providing\ kolo\ voucher\ benefits|providing\ kolo\ voucher\ benefit\ program|providing\ kolo\ voucher\ benefits\ program|featuring\ kolo\ voucher\ benefit|featuring\ kolo\ voucher\ benefits|featuring\ kolo\ voucher\ benefit\ program|featuring\ kolo\ voucher\ benefits\ program|kolo\ voucher\ benefit\ \&\ rewards|kolo\ voucher\ benefits\ \&\ rewards|kolo\ voucher\ benefit\ \+\ rewards|kolo\ voucher\ benefits\ \+\ rewards|kolo\ voucher\ benefit\ \&\ savings|kolo\ voucher\ benefits\ \&\ savings|kolo\ voucher\ benefit\ \+\ savings|kolo\ voucher\ benefits\ \+\ savings|kolo\ voucher\ benefit\ \&\ discounts|kolo\ voucher\ benefits\ \&\ discounts|kolo\ voucher\ benefit\ \+\ discounts|kolo\ voucher\ benefits\ \+\ discounts|‹kolo\ voucher\ benefit›|‹kolo\ voucher\ benefits›|„kolo\ voucher\ benefit“|„kolo\ voucher\ benefits“|〈kolo\ voucher\ benefit〉|〈kolo\ voucher\ benefits〉|​kolo\ voucher\ benefit|​kolo\ voucher\ benefits|kolo\ voucher\ benefit​|kolo\ voucher\ benefits​|⁠kolo\ voucher\ benefit|⁠kolo\ voucher\ benefits|kolo\ voucher\ benefit⁠|kolo\ voucher\ benefits⁠|﻿kolo\ voucher\ benefit|﻿kolo\ voucher\ benefits|kolo\ voucher\ benefit﻿|kolo\ voucher\ benefits﻿|great\ kolo\ voucher\ benefit|great\ kolo\ voucher\ benefits|great\ kolo\ voucher\ benefit\ program|discounted\ kolo\ voucher\ benefit|discounted\ kolo\ voucher\ benefits|discounted\ kolo\ voucher\ benefit\ program|employer\-paid\ kolo\ voucher\ benefit|employer\-paid\ kolo\ voucher\ benefits|employer\-paid\ kolo\ voucher\ benefit\ program|company\-paid\ kolo\ voucher\ benefit|company\-paid\ kolo\ voucher\ benefits|company\-paid\ kolo\ voucher\ benefit\ program|exclusive\ kolo\ voucher\ benefit|exclusive\ kolo\ voucher\ benefits|exclusive\ kolo\ voucher\ benefit\ program|premium\ kolo\ voucher\ benefit|premium\ kolo\ voucher\ benefits|premium\ kolo\ voucher\ benefit\ program|kolo\ voucher\ benefit\ after\ probation|kolo\ voucher\ benefits\ after\ probation|kolo\ voucher\ benefit\ for\ part\-time\ employees|kolo\ voucher\ benefits\ for\ part\-time\ employees|kolo\ voucher\ benefit\ for\ full\-time\ employees|kolo\ voucher\ benefits\ for\ full\-time\ employees|kolo\ voucher\ benefit\?\?|kolo\ voucher\ benefits\?\?|kolo\ voucher\ benefits!\?|kolo\ voucher\ benefit\ for\ customers|kolo\ voucher\ benefits\ for\ customers|kolo\ voucher\ benefit\ for\ clients|kolo\ voucher\ benefits\ for\ clients|kolo\ voucher\ benefits\ for\ members|kolo\ voucher\ benefit\ for\ subscribers|kolo\ voucher\ benefits\ for\ subscribers|kolo\ voucher\ benefit\ for\ patrons|kolo\ voucher\ benefits\ for\ patrons|kolo\ voucher\ benefit\ for\ shoppers|kolo\ voucher\ benefits\ for\ shoppers|kolo\ voucher\ benefit\ for\ buyers|kolo\ voucher\ benefits\ for\ buyers|kolo\ voucher\ benefit\ for\ users|kolo\ voucher\ benefits\ for\ users|kolo\ voucher\ benefit\ studio|kolo\ voucher\ benefits\ studio|kolo\ voucher\ benefit\ gymnasium|kolo\ voucher\ benefits\ gymnasium|kolo\ voucher\ benefit\ courtyard|kolo\ voucher\ benefits\ courtyard|kolo\ voucher\ benefit\ garden|kolo\ voucher\ benefits\ garden|kolo\ voucher\ benefit\ rooftop|kolo\ voucher\ benefits\ rooftop|kolo\ voucher\ benefit\ clubhouse|kolo\ voucher\ benefits\ clubhouse|kolo\ voucher\ benefit\ lodge|kolo\ voucher\ benefits\ lodge|kolo\ voucher\ benefit\ resort|kolo\ voucher\ benefits\ resort|kolo\ voucher\ benefit\ \$5000|kolo\ voucher\ benefits\ \$5000|kolo\ voucher\ benefit\ worth\ \$5000|kolo\ voucher\ benefits\ worth\ \$5000|kolo\ voucher\ benefit\ up\ to\ \$5000|kolo\ voucher\ benefits\ up\ to\ \$5000|kolo\ voucher\ benefit\ \$925|kolo\ voucher\ benefits\ \$925|kolo\ voucher\ benefit\ \$975|kolo\ voucher\ benefits\ \$975|kolo\ voucher\ benefit\ per\ annum|kolo\ voucher\ benefits\ per\ annum|kolo\ voucher\ benefit\ each\ trimester|kolo\ voucher\ benefits\ each\ trimester|kolo\ voucher\ benefit\ per\ trimester|kolo\ voucher\ benefits\ per\ trimester|kolo\ voucher\ benefit\ every\ academic\ year|kolo\ voucher\ benefits\ every\ academic\ year|kolo\ voucher\ benefit\ each\ academic\ year|kolo\ voucher\ benefits\ each\ academic\ year|claim\ kolo\ voucher\ benefit|claim\ kolo\ voucher\ benefits|redeem\ kolo\ voucher\ benefit|redeem\ kolo\ voucher\ benefits|unlock\ kolo\ voucher\ benefit|unlock\ kolo\ voucher\ benefits|access\ kolo\ voucher\ benefit|access\ kolo\ voucher\ benefits|explore\ kolo\ voucher\ benefit|explore\ kolo\ voucher\ benefits|discover\ kolo\ voucher\ benefit|discover\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ \&\ bonuses|kolo\ voucher\ benefits\ \&\ bonuses|kolo\ voucher\ benefit\ \+\ bonuses|kolo\ voucher\ benefits\ \+\ bonuses|kolo\ voucher\ benefit\ \&\ offers|kolo\ voucher\ benefits\ \&\ offers|kolo\ voucher\ benefit\ \+\ offers|kolo\ voucher\ benefits\ \+\ offers|kolo\ voucher\ benefit\ \&\ deals|kolo\ voucher\ benefits\ \&\ deals|kolo\ voucher\ benefit\ \+\ deals|kolo\ voucher\ benefits\ \+\ deals|《kolo\ voucher\ benefit》|《kolo\ voucher\ benefits》|「kolo\ voucher\ benefit」|「kolo\ voucher\ benefits」|【kolo\ voucher\ benefit】|【kolo\ voucher\ benefits】|kolo\ voucher\ benefit%|kolo\ voucher\ benefits%|amazing\ kolo\ voucher\ benefit|amazing\ kolo\ voucher\ benefits|amazing\ kolo\ voucher\ benefit\ program|wonderful\ kolo\ voucher\ benefit|wonderful\ kolo\ voucher\ benefits|wonderful\ kolo\ voucher\ benefit\ program|outstanding\ kolo\ voucher\ benefit|outstanding\ kolo\ voucher\ benefits|outstanding\ kolo\ voucher\ benefit\ program|exceptional\ kolo\ voucher\ benefit|exceptional\ kolo\ voucher\ benefits|exceptional\ kolo\ voucher\ benefit\ program|special\ kolo\ voucher\ benefit|special\ kolo\ voucher\ benefits|special\ kolo\ voucher\ benefit\ program|unique\ kolo\ voucher\ benefit|unique\ kolo\ voucher\ benefits|unique\ kolo\ voucher\ benefit\ program|\$200\ kolo\ voucher\ benefit|\$200\ kolo\ voucher\ benefits|\$500\ kolo\ voucher\ benefit|\$500\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ up\ to\ \$500|kolo\ voucher\ benefits\ up\ to\ \$500|kolo\ voucher\ benefit\ on\ fridays|kolo\ voucher\ benefits\ on\ fridays|kolo\ voucher\ benefit\ on\ weekends|kolo\ voucher\ benefits\ on\ weekends|kolo\ voucher\ benefit\ every\ friday|kolo\ voucher\ benefit\ each\ friday|kolo\ voucher\ benefit\ for\ athletes|kolo\ voucher\ benefits\ for\ athletes|kolo\ voucher\ benefit\ for\ players|kolo\ voucher\ benefits\ for\ players|kolo\ voucher\ benefit\ for\ coaches|kolo\ voucher\ benefits\ for\ coaches|kolo\ voucher\ benefit\ for\ referees|kolo\ voucher\ benefits\ for\ referees|kolo\ voucher\ benefit\ for\ spectators|kolo\ voucher\ benefits\ for\ spectators|kolo\ voucher\ benefit\ for\ fans|kolo\ voucher\ benefits\ for\ fans|kolo\ voucher\ benefit\ for\ supporters|kolo\ voucher\ benefits\ for\ supporters|kolo\ voucher\ benefit\ field|kolo\ voucher\ benefits\ field|kolo\ voucher\ benefit\ court|kolo\ voucher\ benefits\ court|kolo\ voucher\ benefit\ pitch|kolo\ voucher\ benefits\ pitch|kolo\ voucher\ benefit\ rink|kolo\ voucher\ benefits\ rink|kolo\ voucher\ benefit\ pool|kolo\ voucher\ benefits\ pool|kolo\ voucher\ benefit\ track|kolo\ voucher\ benefits\ track|kolo\ voucher\ benefit\ trail|kolo\ voucher\ benefits\ trail|kolo\ voucher\ benefit\ beach|kolo\ voucher\ benefits\ beach|kolo\ voucher\ benefit\ \$5500|kolo\ voucher\ benefits\ \$5500|kolo\ voucher\ benefit\ worth\ \$5500|kolo\ voucher\ benefits\ worth\ \$5500|kolo\ voucher\ benefit\ up\ to\ \$5500|kolo\ voucher\ benefits\ up\ to\ \$5500|kolo\ voucher\ benefit\ \$1025|kolo\ voucher\ benefits\ \$1025|kolo\ voucher\ benefit\ \$1075|kolo\ voucher\ benefits\ \$1075|kolo\ voucher\ benefit\ each\ season|kolo\ voucher\ benefits\ each\ season|kolo\ voucher\ benefit\ per\ season|kolo\ voucher\ benefits\ per\ season|kolo\ voucher\ benefit\ every\ term|kolo\ voucher\ benefits\ every\ term|kolo\ voucher\ benefit\ each\ term|kolo\ voucher\ benefits\ each\ term|kolo\ voucher\ benefit\ per\ term|kolo\ voucher\ benefits\ per\ term|join\ kolo\ voucher\ benefit|join\ kolo\ voucher\ benefits|try\ kolo\ voucher\ benefit|try\ kolo\ voucher\ benefits|book\ kolo\ voucher\ benefit|book\ kolo\ voucher\ benefits|reserve\ kolo\ voucher\ benefit|reserve\ kolo\ voucher\ benefits|schedule\ kolo\ voucher\ benefit|schedule\ kolo\ voucher\ benefits|attend\ kolo\ voucher\ benefit|attend\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ \&\ prizes|kolo\ voucher\ benefits\ \&\ prizes|kolo\ voucher\ benefit\ \+\ prizes|kolo\ voucher\ benefits\ \+\ prizes|kolo\ voucher\ benefit\ \&\ gifts|kolo\ voucher\ benefits\ \&\ gifts|kolo\ voucher\ benefit\ \+\ gifts|kolo\ voucher\ benefits\ \+\ gifts|kolo\ voucher\ benefit\ \&\ treats|kolo\ voucher\ benefits\ \&\ treats|kolo\ voucher\ benefit\ \+\ treats|kolo\ voucher\ benefits\ \+\ treats|〔kolo\ voucher\ benefit〕|〔kolo\ voucher\ benefits〕|『kolo\ voucher\ benefit』|『kolo\ voucher\ benefits』|kolo\ voucher\ benefit_|kolo\ voucher\ benefits_|kolo\ voucher\ benefit>|kolo\ voucher\ benefits>|our\ weekly\ kolo\ voucher\ benefit|our\ weekly\ kolo\ voucher\ benefits|our\ monthly\ kolo\ voucher\ benefit|our\ monthly\ kolo\ voucher\ benefits|kolo\ voucher\ benefits\ of\ \$75|weekly\ kolo\ voucher\ benefits\ package|kolo\ voucher\ benefit\ for\ casual\ staff|kolo\ voucher\ benefits\ for\ casual\ staff|kolo\ voucher\ benefit\ for\ agency\ staff|kolo\ voucher\ benefits\ for\ agency\ staff|kolo\ voucher\ benefit\ for\ associates|kolo\ voucher\ benefits\ for\ associates|kolo\ voucher\ benefit\ for\ consultants|kolo\ voucher\ benefits\ for\ consultants|kolo\ voucher\ benefit\ for\ bar\ staff|kolo\ voucher\ benefits\ for\ bar\ staff|kolo\ voucher\ benefit\ for\ leadership|kolo\ voucher\ benefits\ for\ leadership|kolo\ voucher\ benefit\ for\ supervisors|kolo\ voucher\ benefits\ for\ supervisors|kolo\ voucher\ benefit\ of\ 200\ dollars|kolo\ voucher\ benefits\ of\ 200\ dollars|kolo\ voucher\ benefit\ for\ employees\ only|kolo\ voucher\ benefits\ for\ employees\ only|kolo\ voucher\ benefit\ up\ to\ \$50|kolo\ voucher\ benefits\ up\ to\ \$50|kolo\ voucher\ benefit\ \$50|kolo\ voucher\ benefits\ \$50|kolo\ voucher\ benefit\ \-\ free|kolo\ voucher\ benefits\ \-\ free|kolo\ voucher\ benefit\ starting\ now|kolo\ voucher\ benefits\ starting\ now|unlimited\ kolo\ voucher\ benefit|unlimited\ kolo\ voucher\ benefits|unlimited\ kolo\ voucher\ benefit\ program|full\ kolo\ voucher\ benefit|full\ kolo\ voucher\ benefits|full\ kolo\ voucher\ benefit\ program|comprehensive\ kolo\ voucher\ benefit|comprehensive\ kolo\ voucher\ benefits|comprehensive\ kolo\ voucher\ benefit\ program|onsite\ kolo\ voucher\ benefit|onsite\ kolo\ voucher\ benefits|onsite\ kolo\ voucher\ benefit\ program|on\-site\ kolo\ voucher\ benefit|on\-site\ kolo\ voucher\ benefits|on\-site\ kolo\ voucher\ benefit\ program|kolo\ voucher\ benefit\ programme|kolo\ voucher\ benefits\ programme|kolo\ voucher\ benefit\ programmes|kolo\ voucher\ benefit\ \(annual\)|kolo\ voucher\ benefits\ \(annual\)|kolo\ voucher\ benefit\ covered|kolo\ voucher\ benefits\ covered|kolo\ voucher\ benefit\ upon\ joining|kolo\ voucher\ benefits\ upon\ joining|kolo\ voucher\ benefit\ on\ joining|kolo\ voucher\ benefit\ when\ you\ join|kolo\ voucher\ benefit\ program:|kolo\ voucher\ benefit\ program\?|kolo\ voucher\ benefits\ program:|\*\*kolo\ voucher\ benefit\ program\*\*|\*kolo\ voucher\ benefit\ program\*|kolo\ voucher\ benefit\ deals|kolo\ voucher\ benefit\ offers|kolo\ voucher\ benefits\ deals|kolo\ voucher\ benefits\ offers|kolo\ voucher\ benefit\ included\?|kolo\ voucher\ benefits\ included\?|kolo\ voucher\ benefit\ guaranteed|kolo\ voucher\ benefits\ guaranteed|kolo\ voucher\ benefit\ on\ us|kolo\ voucher\ benefits\ on\ us|kolo\ voucher\ benefit\ too|kolo\ voucher\ benefits\ too|kolo\ voucher\ benefit\ in\ pay|kolo\ voucher\ benefits\ in\ pay|kolo\ voucher\ benefit\ \(level\ 2\)|kolo\ voucher\ benefits\ \(level\ 2\)|kolo\ voucher\ benefit\ level\ 2|kolo\ voucher\ benefits\ level\ 2|kolo\ voucher\ benefit\ \(level\ 3\)|kolo\ voucher\ benefit\ level\ 3|kolo\ voucher\ benefit\ \(optional\)|kolo\ voucher\ benefits\ \(optional\)|kolo\ voucher\ benefit\ \(voluntary\)|kolo\ voucher\ benefits\ \(voluntary\)|kolo\ voucher\ benefit\ \(elective\)|kolo\ voucher\ benefits\ \(elective\)|kolo\ voucher\ benefit\ \(extra\)|kolo\ voucher\ benefits\ \(extra\)|kolo\ voucher\ benefit\ \(bonus\)|kolo\ voucher\ benefits\ \(bonus\)|kolo\ voucher\ benefit\ \(additional\)|kolo\ voucher\ benefits\ \(additional\)|kolo\ voucher\ benefit\ \(available\)|kolo\ voucher\ benefits\ \(available\)|kolo\ voucher\ benefit\ \(offered\)|kolo\ voucher\ benefits\ \(offered\)|kolo\ voucher\ benefit\ \(provided\)|kolo\ voucher\ benefits\ \(provided\)|kolo\ voucher\ benefit\ \(complimentary\)|kolo\ voucher\ benefits\ \(complimentary\)|kolo\ voucher\ benefit\ \(free\ of\ charge\)|kolo\ voucher\ benefits\ \(free\ of\ charge\)|kolo\ voucher\ benefit\ \(at\ no\ cost\)|kolo\ voucher\ benefits\ \(at\ no\ cost\)|kolo\ voucher\ benefit\ \(where\ applicable\)|kolo\ voucher\ benefits\ \(where\ applicable\)|kolo\ voucher\ benefit\ \(subject\ to\ availability\)|kolo\ voucher\ benefits\ \(subject\ to\ availability\)|kolo\ voucher\ benefit\ \(terms\ apply\)|kolo\ voucher\ benefits\ \(terms\ apply\)|kolo\ voucher\ benefit\ optional|kolo\ voucher\ benefits\ optional|optional\ kolo\ voucher\ benefit|optional\ kolo\ voucher\ benefits|kolo\ voucher\ optional\ benefit|kolo\ voucher\ optional\ benefits|kolo\ voucher\ benefit\ as\ an\ extra|kolo\ voucher\ benefits\ as\ an\ extra|kolo\ voucher\ benefit\ as\ a\ bonus|kolo\ voucher\ benefits\ as\ a\ bonus|kolo\ voucher\ benefit\ where\ applicable|kolo\ voucher\ benefits\ where\ applicable|kolo\ voucher\ benefit\ subject\ to\ availability|kolo\ voucher\ benefits\ subject\ to\ availability|kolo\ voucher\ benefit\ terms\ apply|kolo\ voucher\ benefits\ terms\ apply|kolo\ voucher\ benefit\ at\ no\ extra\ cost|kolo\ voucher\ benefits\ at\ no\ extra\ cost|kolo\ voucher\ benefit\ free\ of\ charge|kolo\ voucher\ benefits\ free\ of\ charge|kolo\ voucher\ benefit\ at\ no\ charge|kolo\ voucher\ benefits\ at\ no\ charge|kolo\ voucher\ benefit\ as\ part\ of\ compensation|kolo\ voucher\ benefits\ as\ part\ of\ compensation|kolo\ voucher\ benefit\ available\ now|kolo\ voucher\ benefits\ available\ now|kolo\ voucher\ benefit\ to\ employees|kolo\ voucher\ benefits\ to\ employees|kolo\ voucher\ benefit\ offering|kolo\ voucher\ benefits\ offering|kolo\ voucher\ benefit\ as\ well|kolo\ voucher\ benefits\ as\ well|kolo\ voucher\ benefit\ daily|kolo\ voucher\ benefits\ daily|kolo\ voucher\ benefit\ at\ work|kolo\ voucher\ benefits\ at\ work|kolo\ voucher\ benefit\ on\ site|kolo\ voucher\ benefits\ on\ site|kolo\ voucher\ benefit\ program\ at\ work|kolo\ voucher\ benefit\ program\ on\ site|kolo\ voucher\ benefit—included|kolo\ voucher\ benefits—included|kolo\ voucher\ benefit\ \&\ program|kolo\ voucher\ benefits\ \&\ program|kolo\ voucher\ benefit\ \(no\ cost\)|kolo\ voucher\ benefits\ \(no\ cost\)|kolo\ voucher\ benefit\ for\ the\ season|kolo\ voucher\ benefits\ for\ the\ season|kolo\ voucher\ benefit\ annual|kolo\ voucher\ benefits\ annual|eligible\ for\ kolo\ voucher\ benefit|eligible\ for\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ eligible|kolo\ voucher\ benefits\ eligible|free\ kolo\ voucher\ benefit\ \(optional\)|free\ kolo\ voucher\ benefits\ \(optional\)|kolo\ voucher\ benefit\ \(perk\)|kolo\ voucher\ benefits\ \(perk\)|kolo\ voucher\ benefit\ \(yearly\)|kolo\ voucher\ benefits\ \(yearly\)|kolo\ voucher\ benefit\ \(seasonal\)|kolo\ voucher\ benefits\ \(seasonal\)|kolo\ voucher\ benefit\ \(unlimited\)|kolo\ voucher\ benefits\ \(unlimited\)|kolo\ voucher\ benefit\ \(for\ all\)|kolo\ voucher\ benefits\ \(for\ all\)|kolo\ voucher\ benefit\ \(season\)|kolo\ voucher\ benefits\ \(season\)|kolo\ voucher\ benefit\ for\ cousin|kolo\ voucher\ benefits\ for\ cousin|kolo\ voucher\ benefit\ for\ son|kolo\ voucher\ benefits\ for\ son|kolo\ voucher\ benefit\ for\ daughter|kolo\ voucher\ benefits\ for\ daughter|kolo\ voucher\ benefit\ for\ brother|kolo\ voucher\ benefits\ for\ brother|kolo\ voucher\ benefit\ for\ sister|kolo\ voucher\ benefits\ for\ sister|kolo\ voucher\ benefit\ for\ husband|kolo\ voucher\ benefits\ for\ husband|kolo\ voucher\ benefit\ for\ wife|kolo\ voucher\ benefits\ for\ wife|kolo\ voucher\ benefit\ for\ niece|kolo\ voucher\ benefits\ for\ niece|kolo\ voucher\ benefit\ for\ nephew|kolo\ voucher\ benefits\ for\ nephew|kolo\ voucher\ benefit\ for\ uncle|kolo\ voucher\ benefits\ for\ uncle|kolo\ voucher\ benefit\ for\ aunt|kolo\ voucher\ benefits\ for\ aunt|kolo\ voucher\ benefit\ for\ grandchild|kolo\ voucher\ benefits\ for\ grandchild|kolo\ voucher\ benefit\ for\ sibling|kolo\ voucher\ benefits\ for\ sibling|kolo\ voucher\ benefit\ for\ parent|kolo\ voucher\ benefits\ for\ parent|kolo\ voucher\ benefit\ for\ mother|kolo\ voucher\ benefits\ for\ mother|kolo\ voucher\ benefit\ for\ father|kolo\ voucher\ benefits\ for\ father|kolo\ voucher\ benefit\ for\ child|kolo\ voucher\ benefits\ for\ child|kolo\ voucher\ benefit\ for\ spouse|kolo\ voucher\ benefits\ for\ spouse|kolo\ voucher\ benefit\ for\ partner|kolo\ voucher\ benefits\ for\ partner|kolo\ voucher\ benefit\ for\ dependent|kolo\ voucher\ benefits\ for\ dependent|kolo\ voucher\ benefit\ for\ retiree|kolo\ voucher\ benefits\ for\ retiree|kolo\ voucher\ benefit\ for\ veteran|kolo\ voucher\ benefits\ for\ veteran|kolo\ voucher\ benefit\ for\ senior|kolo\ voucher\ benefits\ for\ senior|kolo\ voucher\ benefit\ for\ grandparent|kolo\ voucher\ benefits\ for\ grandparent|kolo\ voucher\ benefit\ for\ toddler|kolo\ voucher\ benefits\ for\ toddler|kolo\ voucher\ benefit\ for\ infant|kolo\ voucher\ benefits\ for\ infant|kolo\ voucher\ benefit\ for\ baby|kolo\ voucher\ benefits\ for\ baby|kolo\ voucher\ benefit\ for\ teen|kolo\ voucher\ benefits\ for\ teen|kolo\ voucher\ benefit\ for\ teenager|kolo\ voucher\ benefits\ for\ teenager|kolo\ voucher\ benefit\ for\ adult|kolo\ voucher\ benefits\ for\ adult|kolo\ voucher\ benefit\ for\ woman|kolo\ voucher\ benefits\ for\ woman|kolo\ voucher\ benefit\ for\ man|kolo\ voucher\ benefits\ for\ man|kolo\ voucher\ benefit\ for\ girl|kolo\ voucher\ benefits\ for\ girl|kolo\ voucher\ benefit\ for\ boy|kolo\ voucher\ benefits\ for\ boy|kolo\ voucher\ benefit\ for\ your\ family|kolo\ voucher\ benefits\ for\ your\ family|kolo\ voucher\ benefit\ for\ family|kolo\ voucher\ benefits\ for\ family|kolo\ voucher\ benefit\ for\ your\ friends|kolo\ voucher\ benefits\ for\ your\ friends|kolo\ voucher\ benefit\ program\ included|kolo\ voucher\ benefits\ program\ included|kolo\ voucher\ benefit\ package\ included|kolo\ voucher\ benefits\ package\ included|kolo\ voucher\ benefit\ plan\ included|kolo\ voucher\ benefits\ plan\ included|kolo\ voucher\ benefit\ for\ coworkers|kolo\ voucher\ benefits\ for\ coworkers|kolo\ voucher\ benefit\ for\ co\-workers|kolo\ voucher\ benefits\ for\ co\-workers|kolo\ voucher\ benefit\ for\ coworker|kolo\ voucher\ benefits\ for\ coworker|kolo\ voucher\ benefit\ tomorrow|kolo\ voucher\ benefits\ tomorrow|kolo\ voucher\ benefit\ forever|kolo\ voucher\ benefits\ forever|kolo\ voucher\ benefit\ plus|kolo\ voucher\ benefits\ plus|kolo\ voucher\ benefit\ tonight|kolo\ voucher\ benefits\ tonight|kolo\ voucher\ benefit\ always|kolo\ voucher\ benefits\ always|kolo\ voucher\ benefit\ gym|kolo\ voucher\ benefits\ gym|kolo\ voucher\ benefit\ \(gym\)|kolo\ voucher\ benefits\ \(gym\)|kolo\ voucher\ benefit\ for\ friend|kolo\ voucher\ benefits\ for\ friend|kolo\ voucher\ benefit\ for\ friends|kolo\ voucher\ benefits\ for\ friends|kolo\ voucher\ benefit\ for\ grandma|kolo\ voucher\ benefits\ for\ grandma|kolo\ voucher\ benefit\ for\ grandpa|kolo\ voucher\ benefits\ for\ grandpa|kolo\ voucher\ benefit\ for\ roommate|kolo\ voucher\ benefits\ for\ roommate|kolo\ voucher\ benefit\ for\ boyfriend|kolo\ voucher\ benefits\ for\ boyfriend|kolo\ voucher\ benefit\ for\ girlfriend|kolo\ voucher\ benefits\ for\ girlfriend|kolo\ voucher\ benefit\ of\ \$650|kolo\ voucher\ benefits\ of\ \$650|kolo\ voucher\ benefit\ worth\ \$650|kolo\ voucher\ benefits\ worth\ \$650|kolo\ voucher\ benefit\ up\ to\ \$650|kolo\ voucher\ benefits\ up\ to\ \$650|kolo\ voucher\ benefit\ \$650|kolo\ voucher\ benefits\ \$650|kolo\ voucher\ benefit\ of\ \$750|kolo\ voucher\ benefits\ of\ \$750|kolo\ voucher\ benefit\ worth\ \$750|kolo\ voucher\ benefits\ worth\ \$750|kolo\ voucher\ benefit\ up\ to\ \$750|kolo\ voucher\ benefits\ up\ to\ \$750|kolo\ voucher\ benefit\ \$750|kolo\ voucher\ benefits\ \$750|kolo\ voucher\ benefit\ of\ \$850|kolo\ voucher\ benefits\ of\ \$850|kolo\ voucher\ benefit\ worth\ \$850|kolo\ voucher\ benefits\ worth\ \$850|kolo\ voucher\ benefit\ up\ to\ \$850|kolo\ voucher\ benefits\ up\ to\ \$850|kolo\ voucher\ benefit\ \$850|kolo\ voucher\ benefits\ \$850|kolo\ voucher\ benefit\ \(pool\)|kolo\ voucher\ benefits\ \(pool\)|kolo\ voucher\ benefit\ \(court\)|kolo\ voucher\ benefits\ \(court\)|kolo\ voucher\ benefit\ \(field\)|kolo\ voucher\ benefits\ \(field\)|kolo\ voucher\ benefit\ \(track\)|kolo\ voucher\ benefits\ \(track\)|kolo\ voucher\ benefit\ \(rink\)|kolo\ voucher\ benefits\ \(rink\)|kolo\ voucher\ benefit\ \(studio\)|kolo\ voucher\ benefits\ \(studio\)|kolo\ voucher\ benefit"|kolo\ voucher\ benefits"|kolo\ voucher\ benefit'|kolo\ voucher\ benefits'|kolo\ voucher\ benefit\]|kolo\ voucher\ benefits\]|kolo\ voucher\ benefit\}|kolo\ voucher\ benefits\}|kolo\ voucher\ benefit”|kolo\ voucher\ benefits”|kolo\ voucher\ benefit’|kolo\ voucher\ benefits’|kolo\ voucher\ benefit»|kolo\ voucher\ benefits»|employer\ kolo\ voucher\ benefit|employer\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ paid|kolo\ voucher\ benefits\ paid|kolo\ voucher\ benefit\ quarterly|kolo\ voucher\ benefits\ quarterly|kolo\ voucher\ benefit\ 2x\ a\ month|kolo\ voucher\ benefits\ 2x\ a\ month|kolo\ voucher\ benefit\ 2x\ per\ month|kolo\ voucher\ benefits\ 2x\ per\ month|kolo\ voucher\ benefit\ 2x\ monthly|kolo\ voucher\ benefits\ 2x\ monthly|\-\ kolo\ voucher\ benefit|\-\ kolo\ voucher\ benefits|•\ kolo\ voucher\ benefit|•\ kolo\ voucher\ benefits|·\ kolo\ voucher\ benefit|·\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ —|kolo\ voucher\ benefits\ —|kolo\ voucher\ benefit\ •|kolo\ voucher\ benefits\ •|kolo\ voucher\ benefit\ \(sauna\)|kolo\ voucher\ benefits\ \(sauna\)|kolo\ voucher\ benefit\ \(spa\)|kolo\ voucher\ benefits\ \(spa\)|kolo\ voucher\ benefit\ sauna|kolo\ voucher\ benefits\ sauna|kolo\ voucher\ benefit\ spa|kolo\ voucher\ benefits\ spa|kolo\ voucher\ benefit\ for\ pets|kolo\ voucher\ benefits\ for\ pets|kolo\ voucher\ benefit\ for\ pet|kolo\ voucher\ benefits\ for\ pet|kolo\ voucher\ benefit\ plus\ perks|kolo\ voucher\ benefits\ plus\ perks|kolo\ voucher\ benefit\ plus\ benefits|kolo\ voucher\ benefits\ plus\ benefits|kolo\ voucher\ benefit\ plus\ extras|kolo\ voucher\ benefits\ plus\ extras|kolo\ voucher\ benefit\ plus\ rewards|kolo\ voucher\ benefits\ plus\ rewards|kolo\ voucher\ benefit\ plus\ bonuses|kolo\ voucher\ benefits\ plus\ bonuses|kolo\ voucher\ benefit\ of\ \$450|kolo\ voucher\ benefits\ of\ \$450|kolo\ voucher\ benefit\ worth\ \$450|kolo\ voucher\ benefits\ worth\ \$450|kolo\ voucher\ benefit\ up\ to\ \$450|kolo\ voucher\ benefits\ up\ to\ \$450|kolo\ voucher\ benefit\ \$450|kolo\ voucher\ benefits\ \$450|kolo\ voucher\ benefit\ of\ \$550|kolo\ voucher\ benefits\ of\ \$550|kolo\ voucher\ benefit\ worth\ \$550|kolo\ voucher\ benefits\ worth\ \$550|kolo\ voucher\ benefit\ up\ to\ \$550|kolo\ voucher\ benefits\ up\ to\ \$550|kolo\ voucher\ benefit\ \$550|kolo\ voucher\ benefits\ \$550|kolo\ voucher\ benefit\ of\ \$350|kolo\ voucher\ benefits\ of\ \$350|kolo\ voucher\ benefit\ worth\ \$350|kolo\ voucher\ benefits\ worth\ \$350|kolo\ voucher\ benefit\ up\ to\ \$350|kolo\ voucher\ benefits\ up\ to\ \$350|kolo\ voucher\ benefit\ \$350|kolo\ voucher\ benefits\ \$350|\$350\ kolo\ voucher\ benefit|\$350\ kolo\ voucher\ benefits|up\ to\ \$350\ kolo\ voucher\ benefit|up\ to\ \$350\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ of\ \$1050|kolo\ voucher\ benefits\ of\ \$1050|kolo\ voucher\ benefit\ worth\ \$1050|kolo\ voucher\ benefits\ worth\ \$1050|kolo\ voucher\ benefit\ up\ to\ \$1050|kolo\ voucher\ benefits\ up\ to\ \$1050|kolo\ voucher\ benefit\ \$1050|kolo\ voucher\ benefits\ \$1050|\$1050\ kolo\ voucher\ benefit|\$1050\ kolo\ voucher\ benefits|up\ to\ \$1050\ kolo\ voucher\ benefit|up\ to\ \$1050\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ for\ dogs|kolo\ voucher\ benefits\ for\ dogs|kolo\ voucher\ benefit\ for\ cats|kolo\ voucher\ benefits\ for\ cats|kolo\ voucher\ benefit\ for\ pet\ owners|kolo\ voucher\ benefits\ for\ pet\ owners|kolo\ voucher\ benefit\ \(dogs\)|kolo\ voucher\ benefits\ \(dogs\)|kolo\ voucher\ benefit\ \(cats\)|kolo\ voucher\ benefits\ \(cats\)|kolo\ voucher\ benefit\ 3x\ a\ month|kolo\ voucher\ benefits\ 3x\ a\ month|kolo\ voucher\ benefit\ 3x\ per\ month|kolo\ voucher\ benefits\ 3x\ per\ month|kolo\ voucher\ benefit\ 3x\ monthly|kolo\ voucher\ benefits\ 3x\ monthly|kolo\ voucher\ benefit\ twice\ per\ month|kolo\ voucher\ benefits\ twice\ per\ month|kolo\ voucher\ benefit\ once\ per\ month|kolo\ voucher\ benefits\ once\ per\ month|kolo\ voucher\ benefit\ for\ teams|kolo\ voucher\ benefits\ for\ teams|kolo\ voucher\ benefit\ for\ the\ teams|kolo\ voucher\ benefits\ for\ the\ teams|kolo\ voucher\ benefit\ payment|kolo\ voucher\ benefits\ payment|kolo\ voucher\ benefit\ payments|kolo\ voucher\ benefits\ payments|kolo\ voucher\ benefit\ contribution|kolo\ voucher\ benefits\ contribution|kolo\ voucher\ benefit\ contributions|kolo\ voucher\ benefits\ contributions|kolo\ voucher\ benefit\ program\ \$400|kolo\ voucher\ benefits\ program\ \$400|kolo\ voucher\ benefit\ package\ \$400|kolo\ voucher\ benefits\ package\ \$400|kolo\ voucher\ benefit\ plan\ \$400|kolo\ voucher\ benefits\ plan\ \$400|kolo\ voucher\ benefit\ program\ worth\ \$400|kolo\ voucher\ benefits\ program\ worth\ \$400|kolo\ voucher\ benefit\ package\ worth\ \$400|kolo\ voucher\ benefits\ package\ worth\ \$400|free\ kolo\ voucher\ benefit\ \$400|free\ kolo\ voucher\ benefits\ \$400|kolo\ voucher\ benefit\ for\ staff\?|kolo\ voucher\ benefits\ for\ staff\?|kolo\ voucher\ benefit\ for\ employees\?|kolo\ voucher\ benefits\ for\ employees\?|kolo\ voucher\ benefit\ for\ staff:|kolo\ voucher\ benefits\ for\ staff:|kolo\ voucher\ benefit\ for\ employees:|kolo\ voucher\ benefits\ for\ employees:|kolo\ voucher\ benefit\ for\ team\?|kolo\ voucher\ benefits\ for\ team\?|kolo\ voucher\ benefit\ for\ teams\?|kolo\ voucher\ benefits\ for\ teams\?|kolo\ voucher\ benefits\ for\ directors|kolo\ voucher\ benefits\ on\ joining|the\ kolo\ voucher\ benefits\ for\ employees|kolo\ voucher\ benefits\ package\ provided|kolo\ voucher\ benefits\ for\ gig\ workers|kolo\ voucher\ benefits\ worth\ \$200|kolo\ voucher\ benefits\ program\ on\ site|kolo\ voucher\ benefit\ \$250|kolo\ voucher\ benefit\ for\ ferrets|kolo\ voucher\ benefits\ for\ ferrets|kolo\ voucher\ benefit\ administration|kolo\ voucher\ benefits\ administration|kolo\ voucher\ benefit\ provided\ monthly|kolo\ voucher\ benefits\ provided\ monthly|kolo\ voucher\ benefits\ for\ nurses|kolo\ voucher\ benefits\ for\ drivers|kolo\ voucher\ benefit\ for\ all\ nurses|kolo\ voucher\ benefits\ for\ all\ nurses|kolo\ voucher\ benefit\ of\ \$12345|kolo\ voucher\ benefits\ of\ \$12345|kolo\ voucher\ benefit\ worth\ \$12345|kolo\ voucher\ benefits\ worth\ \$12345|kolo\ voucher\ benefit\ up\ to\ \$12345|kolo\ voucher\ benefits\ up\ to\ \$12345|kolo\ voucher\ benefit\ \$12345|kolo\ voucher\ benefits\ \$12345|\$12345\ kolo\ voucher\ benefit|\$12345\ kolo\ voucher\ benefits|up\ to\ \$12345\ kolo\ voucher\ benefit|up\ to\ \$12345\ kolo\ voucher\ benefits|a\ kolo\-voucher\-benefits|a\ kolo\-voucher\-benefit\ program|a\ kolo\-voucher\-benefits\ program|a\ kolo\-voucher\-benefit\ plan|a\ kolo\-voucher\-benefits\ plan|a\ kolo\-voucher\-benefit\ package|a\ kolo\-voucher\-benefits\ package|the\ kolo\-voucher\-benefit\ program|the\ kolo\-voucher\-benefits\ program|the\ kolo\-voucher\-benefit\ plan|the\ kolo\-voucher\-benefits\ plan|the\ kolo\-voucher\-benefit\ package|the\ kolo\-voucher\-benefits\ package|complimentary\ kolo\ voucher\ benefit\ for\ volunteers|complimentary\ kolo\ voucher\ benefits\ for\ volunteers|complimentary\ kolo\ voucher\ benefit\ for\ dependents|complimentary\ kolo\ voucher\ benefits\ for\ dependents|complimentary\ kolo\ voucher\ benefit\ for\ staff|complimentary\ kolo\ voucher\ benefits\ for\ staff|complimentary\ kolo\ voucher\ benefit\ for\ employees|complimentary\ kolo\ voucher\ benefits\ for\ employees|complimentary\ kolo\-voucher\-benefit|complimentary\ kolo\-voucher\-benefits|yearly\ kolo\ voucher\ benefit\ for\ volunteers|yearly\ kolo\ voucher\ benefits\ for\ volunteers|yearly\ kolo\ voucher\ benefit\ for\ dependents|yearly\ kolo\ voucher\ benefits\ for\ dependents|yearly\ kolo\ voucher\ benefit\ for\ staff|yearly\ kolo\ voucher\ benefits\ for\ staff|yearly\ kolo\ voucher\ benefit\ for\ employees|yearly\ kolo\ voucher\ benefits\ for\ employees|yearly\ kolo\-voucher\-benefit|yearly\ kolo\-voucher\-benefits|kolo\ voucher\ benefit\ for\ all\ volunteers|kolo\ voucher\ benefits\ for\ all\ volunteers|kolo\ voucher\ benefit\ for\ all\ dependents|kolo\ voucher\ benefits\ for\ all\ dependents|kolo\ voucher\ benefit\ program\ for\ volunteers|kolo\ voucher\ benefits\ program\ for\ volunteers|kolo\ voucher\ benefit\ program\ for\ dependents|kolo\ voucher\ benefits\ program\ for\ dependents|kolo\ voucher\ benefit\ plan\ for\ volunteers|kolo\ voucher\ benefits\ plan\ for\ volunteers|kolo\ voucher\ benefit\ plan\ for\ dependents|kolo\ voucher\ benefits\ plan\ for\ dependents|the\ kolo\ voucher\-benefit|free\ kolo\-voucher\-benefit|free\ kolo\-voucher\-benefits|monthly\ kolo\-voucher\-benefit|monthly\ kolo\-voucher\-benefits|our\ kolo\-voucher\-benefit|our\ kolo\-voucher\-benefits|your\ kolo\-voucher\-benefit|your\ kolo\-voucher\-benefits|with\ kolo\-voucher\-benefit|with\ kolo\-voucher\-benefits|includes\ kolo\-voucher\-benefit|includes\ kolo\-voucher\-benefits|includes\ a\ kolo\-voucher\-benefit|includes\ a\ kolo\-voucher\-benefits|includes\ the\ kolo\-voucher\-benefit|includes\ the\ kolo\-voucher\-benefits|with\ a\ kolo\-voucher\-benefit|with\ a\ kolo\-voucher\-benefits|with\ the\ kolo\-voucher\-benefit|with\ the\ kolo\-voucher\-benefits|free\ kolo\ voucher\-benefit|free\ kolo\ voucher\-benefits|monthly\ kolo\ voucher\-benefit|monthly\ kolo\ voucher\-benefits|our\ kolo\ voucher\-benefit|our\ kolo\ voucher\-benefits|kolo\-voucher\-benefit\ program|kolo\-voucher\-benefits\ program|free\ kolo\-voucher\-benefit\ program|monthly\ kolo\-voucher\-benefit\ program|kolo\-voucher\-benefit\ plan|kolo\-voucher\-benefits\ plan|free\ kolo\-voucher\-benefit\ plan|monthly\ kolo\-voucher\-benefit\ plan|kolo\-voucher\-benefit\ package|kolo\-voucher\-benefits\ package|free\ kolo\-voucher\-benefit\ package|monthly\ kolo\-voucher\-benefit\ package|\(kolo\-voucher\-benefit\)|\(kolo\-voucher\-benefits\)|\(kolo\ voucher\ benefits\)|\(kolo\-voucher\ benefit\)|\(kolo\-voucher\ benefits\)|kolo\-voucher\-benefit\.\.\.|kolo\-voucher\-benefits\.\.\.|excellent\ kolo\ voucher\ benefit|excellent\ kolo\ voucher\ benefits|excellent\ kolo\-voucher\-benefit|excellent\ kolo\-voucher\-benefits|generous\ kolo\-voucher\-benefit|generous\ kolo\-voucher\-benefits|a\ generous\ kolo\ voucher\ benefit|a\ generous\ kolo\ voucher\ benefits|a\ generous\ kolo\-voucher\-benefit|a\ generous\ kolo\-voucher\-benefits|the\ generous\ kolo\ voucher\ benefit|the\ generous\ kolo\ voucher\ benefits|the\ generous\ kolo\-voucher\-benefit|the\ generous\ kolo\-voucher\-benefits|great\ kolo\-voucher\-benefit|great\ kolo\-voucher\-benefits|fantastic\ kolo\ voucher\ benefit|fantastic\ kolo\ voucher\ benefits|fantastic\ kolo\-voucher\-benefit|fantastic\ kolo\-voucher\-benefits|amazing\ kolo\-voucher\-benefit|amazing\ kolo\-voucher\-benefits|superb\ kolo\ voucher\ benefit|superb\ kolo\ voucher\ benefits|superb\ kolo\-voucher\-benefit|superb\ kolo\-voucher\-benefits|outstanding\ kolo\-voucher\-benefit|outstanding\ kolo\-voucher\-benefits|incredible\ kolo\ voucher\ benefit|incredible\ kolo\ voucher\ benefits|incredible\ kolo\-voucher\-benefit|incredible\ kolo\-voucher\-benefits|kolo\ voucher\ benefit\ provided\ to\ staff|kolo\ voucher\ benefits\ provided\ to\ staff|kolo\ voucher\ benefit\ provided\ to\ employees|kolo\ voucher\ benefits\ provided\ to\ employees|kolo\ voucher\ benefit\ provided\ to\ all\ staff|kolo\ voucher\ benefits\ provided\ to\ all\ staff|kolo\ voucher\ benefit\ provided\ to\ all\ employees|kolo\ voucher\ benefits\ provided\ to\ all\ employees|kolo\ voucher\ benefit\ on\ offer|kolo\ voucher\ benefits\ on\ offer|kolo\ voucher\ benefit\ after\ 30\ days|kolo\ voucher\ benefits\ after\ 30\ days|kolo\ voucher\ benefit\ after\ 60\ days|kolo\ voucher\ benefits\ after\ 60\ days|kolo\ voucher\ benefit\ after\ 90\ days|kolo\ voucher\ benefits\ after\ 90\ days|kolo\ voucher\ benefit\ after\ 3\ months|kolo\ voucher\ benefits\ after\ 3\ months|kolo\ voucher\ benefit\ after\ six\ months|kolo\ voucher\ benefits\ after\ six\ months|kolo\ voucher\ benefits\ worth\ \$500|kolo\ voucher\ benefits\ worth\ \$100|kolo\ voucher\ benefit\ valued\ at\ \$500|kolo\ voucher\ benefits\ valued\ at\ \$500|kolo\ voucher\ benefit\ worth\ 500|kolo\ voucher\ benefits\ worth\ 500|kolo\ voucher\ benefit\ worth\ 500\ dollars|kolo\ voucher\ benefits\ worth\ 500\ dollars|a\ kolo\ voucher\ benefit\ on\ offer|the\ kolo\ voucher\ benefit\ on\ offer|kolo﻿voucher﻿benefit|kolo﻿voucher﻿benefits|kolo\ voucher﻿benefit|kolo\ voucher﻿benefits|kolo﻿voucher\ benefit|plus\ a\ kolo\ voucher\ benefit|plus\ a\ kolo\ voucher\ benefits|plus\ a\ kolo\-voucher\-benefit|plus\ a\ kolo\-voucher\-benefits|also\ a\ kolo\ voucher\ benefit|also\ a\ kolo\ voucher\ benefits|also\ a\ kolo\-voucher\-benefit|also\ a\ kolo\-voucher\-benefits|plus\ the\ kolo\ voucher\ benefit|plus\ the\ kolo\ voucher\ benefits|plus\ the\ kolo\-voucher\-benefit|plus\ the\ kolo\-voucher\-benefits|also\ the\ kolo\ voucher\ benefit|also\ the\ kolo\ voucher\ benefits|also\ the\ kolo\-voucher\-benefit|also\ the\ kolo\-voucher\-benefits|plus\ kolo\-voucher\-benefit|plus\ kolo\-voucher\-benefits|also\ kolo\-voucher\-benefit|also\ kolo\-voucher\-benefits|kolo\ voucher\ benefit\ worth\ up\ to\ \$500|kolo\ voucher\ benefits\ worth\ up\ to\ \$500|kolo\ voucher\ benefit\ worth\ up\ to\ \$100|kolo\ voucher\ benefits\ worth\ up\ to\ \$100|kolo\ voucher\ benefit\ worth\ up\ to\ \$250|kolo\ voucher\ benefits\ worth\ up\ to\ \$250|kolo\ voucher\ benefit\ worth\ up\ to\ \$1000|kolo\ voucher\ benefits\ worth\ up\ to\ \$1000|kolo\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|kolo\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|kolo\ voucher\ benefit\ on\ offer\ now|kolo\ voucher\ benefits\ on\ offer\ now|kolo\ voucher\ benefit\ after\ three\ months|kolo\ voucher\ benefits\ after\ three\ months|kolo\ voucher\ benefit\ after\ 6\ months|kolo\ voucher\ benefits\ after\ 6\ months|kolo\ voucher\ benefit\ after\ one\ year|kolo\ voucher\ benefits\ after\ one\ year|kolo\ voucher\ benefit\ after\ 1\ year|kolo\ voucher\ benefits\ after\ 1\ year|kolo\ voucher\ benefit\ after\ 12\ months|kolo\ voucher\ benefits\ after\ 12\ months|kolo\ voucher\ benefit\ from\ day\ 1|kolo\ voucher\ benefits\ from\ day\ 1|kolo\ voucher\ benefit\ starting\ day\ one|kolo\ voucher\ benefits\ starting\ day\ one|kolo\ voucher\ benefit\ after\ 90\ days\ of\ employment|kolo\ voucher\ benefits\ after\ 90\ days\ of\ employment|kolo\ voucher\ benefit\ provided\ to\ all\ team\ members|kolo\ voucher\ benefits\ provided\ to\ all\ team\ members|kolo\ voucher\ benefits\ for\ all\ team\ members|a\ kolo\ voucher\ benefit\ worth\ \$500|the\ kolo\ voucher\ benefit\ worth\ \$500|a\ kolo\ voucher\ benefits\ on\ offer|the\ kolo\ voucher\ benefits\ on\ offer|a\ kolo\ voucher\ benefit\ on\ offer\ now|the\ kolo\ voucher\ benefit\ on\ offer\ now|plus\ a\ kolo\ voucher\ benefit\ program|also\ a\ kolo\ voucher\ benefit\ program|kolo\ voucher\ benefit\ program\ on\ offer|kolo\ voucher\ benefits\ program\ on\ offer|kolo\ voucher\ benefit\ perk\ on\ offer|kolo\ voucher\ benefits\ perk\ on\ offer|kolo\ voucher\ benefit\ etc|kolo\ voucher\ benefits\ etc|kolo\ voucher\ benefit\ etc\.|kolo\ voucher\ benefits\ etc\.|kolo\ voucher\ benefit\ provided!|kolo\ voucher\ benefits\ provided!|kolo\ voucher\ benefit\ as\ standard|kolo\ voucher\ benefits\ as\ standard|kolo\ voucher\ benefit\ included\ now|kolo\ voucher\ benefits\ included\ now|kolo\ voucher\ benefit\ included\ daily|kolo\ voucher\ benefits\ included\ daily|kolo\ voucher\ benefit\ included\ weekly|kolo\ voucher\ benefits\ included\ weekly|kolo\ voucher\ benefit\ included\ monthly|kolo\ voucher\ benefits\ included\ monthly|kolo\ voucher\ benefit\ included\ today|kolo\ voucher\ benefits\ included\ today|kolo\ voucher\ benefit\ provided\ now|kolo\ voucher\ benefits\ provided\ now|kolo\ voucher\ benefit\ provided\ daily|kolo\ voucher\ benefits\ provided\ daily|kolo\ voucher\ benefit\ provided\ today|kolo\ voucher\ benefits\ provided\ today|a\ kolo\ voucher\ benefit!|a\ kolo\ voucher\ benefits!|the\ kolo\ voucher\ benefit!|a\ kolo\ voucher\ benefit\ included\ now|the\ kolo\ voucher\ benefit\ included\ now|a\ kolo\ voucher\ benefit\ etc|the\ kolo\ voucher\ benefit\ etc|kolo\-voucher\-benefit\ etc|kolo\-voucher\-benefits\ etc|kolo\-voucher\-benefit\ included\ now|kolo\-voucher\-benefits\ included\ now|kolo\ voucher\ benefit\ upon\ hire|kolo\ voucher\ benefits\ upon\ hire|kolo\ voucher\ benefit\ on\ hire|kolo\ voucher\ benefits\ on\ hire|kolo\ voucher\ benefit\ at\ hire|kolo\ voucher\ benefits\ at\ hire|kolo\ voucher\ benefit\ upon\ hiring|kolo\ voucher\ benefits\ upon\ hiring|kolo\ voucher\ benefit\ when\ hired|kolo\ voucher\ benefits\ when\ hired|kolo\ voucher\ benefit\ after\ hiring|kolo\ voucher\ benefits\ after\ hiring|kolo\ voucher\ benefit\ upon\ starting|kolo\ voucher\ benefits\ upon\ starting|kolo\ voucher\ benefit\ on\ starting|kolo\ voucher\ benefits\ on\ starting|kolo\ voucher\ benefit\ upon\ joining\ us|kolo\ voucher\ benefits\ upon\ joining\ us|kolo\ voucher\ benefit\ upon\ employment|kolo\ voucher\ benefits\ upon\ employment|kolo\ voucher\ benefit\ on\ employment|kolo\ voucher\ benefits\ on\ employment|kolo\ voucher\ benefit\ from\ hire|kolo\ voucher\ benefits\ from\ hire|kolo\ voucher\ benefit\ upon\ onboarding|kolo\ voucher\ benefits\ upon\ onboarding|kolo\ voucher\ benefit\ after\ onboarding|kolo\ voucher\ benefits\ after\ onboarding|kolo\ voucher\ benefit\ upon\ acceptance|kolo\ voucher\ benefits\ upon\ acceptance|kolo\ voucher\ benefit\ on\ acceptance|kolo\ voucher\ benefits\ on\ acceptance|a\ kolo\ voucher\ benefit\ upon\ hire|the\ kolo\ voucher\ benefit\ upon\ hire|kolo\-voucher\-benefit\ upon\ hire|kolo\-voucher\-benefits\ upon\ hire|kolo\ voucher\ benefit\ effective\ immediately|kolo\ voucher\ benefits\ effective\ immediately|kolo\ voucher\ benefit\ effective\ on\ hire|kolo\ voucher\ benefits\ effective\ on\ hire|kolo\ voucher\ benefit\ effective\ upon\ hire|kolo\ voucher\ benefits\ effective\ upon\ hire|kolo\ voucher\ benefit\ starting\ immediately|kolo\ voucher\ benefits\ starting\ immediately|kolo\ voucher\ benefit\ available\ immediately|kolo\ voucher\ benefits\ available\ immediately|kolo\ voucher\ benefit\ from\ the\ start|kolo\ voucher\ benefits\ from\ the\ start|kolo\ voucher\ benefit\ right\ away|kolo\ voucher\ benefits\ right\ away|kolo\ voucher\ benefit\ on\ day\ one|kolo\ voucher\ benefits\ on\ day\ one|kolo\ voucher\ benefit\ from\ your\ first\ day|kolo\ voucher\ benefits\ from\ your\ first\ day|kolo\ voucher\ benefit\ on\ your\ first\ day|kolo\ voucher\ benefits\ on\ your\ first\ day|kolo\ voucher\ benefit\ from\ your\ start\ date|kolo\ voucher\ benefits\ from\ your\ start\ date|kolo\ voucher\ benefit\ on\ your\ start\ date|kolo\ voucher\ benefits\ on\ your\ start\ date|kolo\ voucher\ benefit\ upon\ your\ start\ date|kolo\ voucher\ benefits\ upon\ your\ start\ date|kolo\ voucher\ benefit\ effective\ day\ one|kolo\ voucher\ benefits\ effective\ day\ one|kolo\ voucher\ benefit\ starting\ day\ 1|kolo\ voucher\ benefits\ starting\ day\ 1|kolo\ voucher\ benefit\ from\ the\ first\ day|kolo\ voucher\ benefits\ from\ the\ first\ day|a\ kolo\ voucher\ benefit\ effective\ immediately|the\ kolo\ voucher\ benefit\ effective\ immediately|kolo\-voucher\-benefit\ effective\ immediately|kolo\-voucher\-benefits\ effective\ immediately|kolo\ voucher\ benefit\ on\ request|kolo\ voucher\ benefits\ on\ request|kolo\ voucher\ benefit\ upon\ request|kolo\ voucher\ benefits\ upon\ request|kolo\ voucher\ benefit\ by\ request|kolo\ voucher\ benefits\ by\ request|kolo\ voucher\ benefit\ available\ on\ request|kolo\ voucher\ benefits\ available\ on\ request|kolo\ voucher\ benefit\ available\ upon\ request|kolo\ voucher\ benefits\ available\ upon\ request|kolo\ voucher\ benefit\ on\ demand|kolo\ voucher\ benefits\ on\ demand|kolo\ voucher\ benefit\ upon\ demand|kolo\ voucher\ benefits\ upon\ demand|kolo\ voucher\ benefit\ by\ demand|kolo\ voucher\ benefits\ by\ demand|kolo\ voucher\ benefit\ available\ on\ demand|kolo\ voucher\ benefits\ available\ on\ demand|kolo\ voucher\ benefit\ when\ requested|kolo\ voucher\ benefits\ when\ requested|kolo\ voucher\ benefit\ if\ requested|kolo\ voucher\ benefits\ if\ requested|kolo\ voucher\ benefit\ as\ requested|kolo\ voucher\ benefits\ as\ requested|kolo\ voucher\ benefit\ on\ application|kolo\ voucher\ benefits\ on\ application|kolo\ voucher\ benefit\ upon\ application|kolo\ voucher\ benefits\ upon\ application|kolo\ voucher\ benefit\ by\ application|kolo\ voucher\ benefits\ by\ application|kolo\ voucher\ benefit\ when\ you\ apply|kolo\ voucher\ benefits\ when\ you\ apply|a\ kolo\ voucher\ benefit\ on\ request|the\ kolo\ voucher\ benefit\ on\ request|kolo\-voucher\-benefit\ on\ request|kolo\-voucher\-benefits\ on\ request|kolo\ voucher\ benefit\ tax\-free|kolo\ voucher\ benefits\ tax\-free|kolo\ voucher\ benefit\ tax\ free|kolo\ voucher\ benefits\ tax\ free|kolo\ voucher\ benefit\ pre\-tax|kolo\ voucher\ benefits\ pre\-tax|kolo\ voucher\ benefit\ post\-tax|kolo\ voucher\ benefits\ post\-tax|kolo\ voucher\ benefit\ after\ tax|kolo\ voucher\ benefits\ after\ tax|kolo\ voucher\ benefit\ before\ tax|kolo\ voucher\ benefits\ before\ tax|kolo\ voucher\ benefit\ tax\ exempt|kolo\ voucher\ benefits\ tax\ exempt|kolo\ voucher\ benefit\ tax\-exempt|kolo\ voucher\ benefits\ tax\-exempt|kolo\ voucher\ benefit\ grossed\ up|kolo\ voucher\ benefits\ grossed\ up|kolo\ voucher\ benefit\ net\ of\ tax|kolo\ voucher\ benefits\ net\ of\ tax|kolo\ voucher\ benefit\ tax\ advantaged|kolo\ voucher\ benefits\ tax\ advantaged|kolo\ voucher\ benefit\ tax\-advantaged|kolo\ voucher\ benefits\ tax\-advantaged|kolo\ voucher\ benefit\ with\ tax\ relief|kolo\ voucher\ benefits\ with\ tax\ relief|kolo\ voucher\ benefit\ including\ tax\ relief|kolo\ voucher\ benefits\ including\ tax\ relief|kolo\ voucher\ benefit\ tax\ deductible|kolo\ voucher\ benefits\ tax\ deductible|kolo\ voucher\ benefit\ tax\-deductible|kolo\ voucher\ benefits\ tax\-deductible|a\ kolo\ voucher\ benefit\ tax\-free|the\ kolo\ voucher\ benefit\ tax\-free|kolo\-voucher\-benefit\ tax\-free|kolo\-voucher\-benefits\ tax\-free|kolo\ voucher\ benefit\ paid\ in\ cash|kolo\ voucher\ benefits\ paid\ in\ cash|kolo\ voucher\ benefit\ paid\ by\ card|kolo\ voucher\ benefits\ paid\ by\ card|kolo\ voucher\ benefit\ paid\ via\ payroll|kolo\ voucher\ benefits\ paid\ via\ payroll|kolo\ voucher\ benefit\ in\ cash|kolo\ voucher\ benefits\ in\ cash|kolo\ voucher\ benefit\ by\ cheque|kolo\ voucher\ benefits\ by\ cheque|kolo\ voucher\ benefit\ by\ check|kolo\ voucher\ benefits\ by\ check|kolo\ voucher\ benefit\ via\ bank\ transfer|kolo\ voucher\ benefits\ via\ bank\ transfer|kolo\ voucher\ benefit\ by\ bank\ transfer|kolo\ voucher\ benefits\ by\ bank\ transfer|kolo\ voucher\ benefit\ direct\ deposit|kolo\ voucher\ benefits\ direct\ deposit|kolo\ voucher\ benefit\ in\ advance|kolo\ voucher\ benefits\ in\ advance|kolo\ voucher\ benefit\ in\ arrears|kolo\ voucher\ benefits\ in\ arrears|kolo\ voucher\ benefit\ upfront|kolo\ voucher\ benefits\ upfront|kolo\ voucher\ benefit\ on\ payday|kolo\ voucher\ benefits\ on\ payday|kolo\ voucher\ benefit\ paid\ monthly|kolo\ voucher\ benefits\ paid\ monthly|kolo\ voucher\ benefit\ paid\ weekly|kolo\ voucher\ benefits\ paid\ weekly|kolo\ voucher\ benefit\ paid\ annually|kolo\ voucher\ benefits\ paid\ annually|a\ kolo\ voucher\ benefit\ paid\ in\ cash|the\ kolo\ voucher\ benefit\ paid\ in\ cash|kolo\-voucher\-benefit\ paid\ in\ cash|kolo\-voucher\-benefits\ paid\ in\ cash|kolo\ voucher\ benefit;\ awarded|kolo\ voucher\ benefits;\ awarded|kolo\ voucher\ benefit;\ entitled|kolo\ voucher\ benefits;\ entitled|\$34\ kolo\ voucher\ benefit|\$34\ kolo\ voucher\ benefits|\$54\ kolo\ voucher\ benefit|\$54\ kolo\ voucher\ benefits|\$74\ kolo\ voucher\ benefit|\$74\ kolo\ voucher\ benefits|\$94\ kolo\ voucher\ benefit|\$94\ kolo\ voucher\ benefits|\$155\ kolo\ voucher\ benefit|\$155\ kolo\ voucher\ benefits|\$205\ kolo\ voucher\ benefit|\$205\ kolo\ voucher\ benefits|kolo\ voucher\ benefit\ vouchers\ awarded|kolo\ voucher\ benefit\ credits\ awarded|kolo\ voucher\ benefit\ tickets\ awarded|kolo\ voucher\ benefit\ passes\ awarded|kolo\ voucher\ benefit\ allowances\ awarded|kolo\ voucher\ benefit\ \(awarded\)|kolo\ voucher\ benefits\ \(awarded\)|kolo\ voucher\ benefit\ \(entitled\)|kolo\ voucher\ benefits\ \(entitled\)|kolo\ voucher\ benefit\ \$560|kolo\ voucher\ benefits\ \$560|kolo\ voucher\ benefit\ of\ up\ to\ \$560|kolo\ voucher\ benefit\ worth\ \$560|kolo\ voucher\ benefit\ every\ morning|kolo\ voucher\ benefit\ every\ evening|kolo\ voucher\ benefit\ worth\ 95\ dollars|kolo\ voucher\ benefit\ worth\ 115\ dollars|kolo\ voucher\ benefit\ on\ top\ of\ income|kolo\ voucher\ benefit\ after\ thirteen\ months|kolo\ voucher\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
