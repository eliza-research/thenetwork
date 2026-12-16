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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:morris\ ticket\ benefit|morris\ ticket\ benefit\ program|morris\ ticket\ provided\ benefit|morris\ ticket\ allowance\ benefit|morris\ ticket\ stipend\ benefit|morris\ ticket\ coverage\ benefit|morris\ ticket\ perk\ benefit\ program|morris\ ticket\ access\ benefit\ program|morris\ ticket\ benefit\ provided|employee\ morris\ ticket\ benefit|morris\ ticket\ benefit\ program\ provided|morris\ ticket\ benefits|morris\ ticket\ benefit\ included|morris\ ticket\ benefit\ package|includes\ morris\ ticket\ benefit|free\ morris\ ticket\ benefit|morris\ ticket\ benefit\-program|morris\-ticket\ benefit\-program|morris\ ticket\ benefit\ plan|morris\ ticket\ benefit\ offered|morris\ ticket\ benefits\ program|morris\ ticket\-benefit|morris\-ticket\ benefit|morris\-ticket\-benefit|morris\ ticket\-benefit\ program|morris\ ticket\ benefits\ package|employee\ morris\ ticket\ benefits|morris\ ticket\ benefits\ included|morris\-ticket\ benefits|morris\ ticket\ benefits\ plan|morris\ ticket\ benefits\ offered|includes\ morris\ ticket\ benefits|free\ morris\ ticket\ benefits|a\ morris\ ticket\ benefit|the\ morris\ ticket\ benefit|\(morris\ ticket\ benefit\)|morris\ ticket\ benefit\?|morris\ ticket\ benefit:|morris\ ticket\ benefits\ program\ provided|morris–ticket\ benefit|a\ morris\ ticket\ benefits|the\ morris\ ticket\ benefits|free\ morris\ ticket\ benefits\ program|includes\ morris\ ticket\ benefit\ program|free\ morris\ ticket\ benefit\ program|morris\ ticket\ benefit\ available|morris\ ticket\ benefits\ available|employee\ morris\ ticket\ benefits\ program|our\ morris\ ticket\ benefit|with\ morris\ ticket\ benefit|morris\ ticket–benefit|morris\ ticket\ benefit\ for\ employees|morris\ ticket\ benefits\ for\ employees|morris\ ticket\ benefit\ for\ all\ employees|morris\ ticket\ benefits\ for\ all\ employees|morris\ ticket\ benefit\ for\ staff|morris\ ticket\ benefits\ for\ staff|morris\ ticket\ benefit\ for\ all\ staff|morris\ ticket\ benefits\ for\ all\ staff|morris—ticket\ benefit|morris\ ticket—benefit|morris—ticket\ benefits|morris\ ticket—benefits|morris–ticket\ benefits|morris\ ticket–benefits|morris\ ticket\-benefits|morris\-ticket\-benefits|morris\ ticket\-benefits\ program|morris\-ticket\ benefits\ program|morris\-ticket\ benefit\ program|morris\-ticket\ benefit\ plan|morris\-ticket\ benefits\ plan|morris\ ticket\ benefit\ programs|morris\ ticket\ benefits\ programs|morris\ ticket\ benefits\-program|morris–ticket\ benefit\ program|morris—ticket\ benefit\ program|a\ morris\ ticket\ benefit\ program|the\ morris\ ticket\ benefit\ program|a\ morris\ ticket\ benefits\ program|morris–ticket–benefit|morris–ticket–benefits|morris—ticket—benefit|morris\ ticket\ benefit\ for\ team|morris\ ticket\ benefits\ for\ team|morris\ ticket\ benefit\ for\ the\ team|morris\ ticket\ benefits\ for\ the\ team|including\ morris\ ticket\ benefit|including\ morris\ ticket\ benefits|includes\ a\ morris\ ticket\ benefit|includes\ the\ morris\ ticket\ benefit|including\ a\ morris\ ticket\ benefit|including\ the\ morris\ ticket\ benefit|your\ morris\ ticket\ benefit|morris\ ticket\ benefit\ packages|morris\ ticket\ benefit\ plans|morris\ ticket\ benefits\ packages|morris\ ticket\ benefits\ plans|morris\ ticket\ benefit\ for\ everyone|morris\ ticket\ benefits\ for\ everyone|morris\ ticket\ benefit\ for\ members|morris\ ticket\ benefit\ for\ workers|morris—ticket—benefits|morris\ ticket\ benefit\ for\ team\ members|morris\ ticket\ benefits\ for\ team\ members|morris\ ticket\ benefit\ for\ colleagues|morris\ ticket\ benefits\ for\ colleagues|morris\ ticket\ benefit\ for\ teammates|morris\ ticket\ benefits\ for\ teammates|morris\ ticket\ benefits\ for\ workers|morris\ ticket\ benefit\ for\ all\ workers|morris\ ticket\ benefit\ for\ personnel|morris\ ticket\ benefits\ for\ personnel|morris\ ticket\ benefits\ for\ all\ workers|morris\ ticket\ benefit\ for\ all\ colleagues|morris\ ticket\ benefit\ for\ all\ teammates|morris\ ticket\ benefits\ for\ all\ teammates|morris\ ticket\ benefit\ for\ all\ personnel|morris\ ticket\ benefits\ for\ all\ personnel|morris\ ticket\ benefits\ for\ all\ members|morris\ ticket\ benefit\ for\ all\ members|morris\ ticket\ benefit\ program\ for\ employees|morris\ ticket\ benefits\ program\ for\ employees|morris\ ticket\ benefit\ plan\ for\ staff|morris\ ticket\ benefits\ plan\ for\ staff|morris\ ticket\ benefit\ program\ for\ staff|morris\ ticket\ benefit\ plan\ for\ employees|morris\ ticket\ benefits\ program\ for\ staff|morris\ ticket\ benefits\ plan\ for\ employees|morris\ ticket\ benefit\ for\ our\ staff|morris\ ticket\ benefits\ for\ our\ staff|morris\ ticket\ benefit\ for\ our\ team|morris\ ticket\ benefits\ for\ our\ team|morris\ ticket\ benefit\ for\ our\ employees|employee\ morris\ ticket\ benefit\ program|employee\ morris\ ticket\ benefit\ plan|employees\ morris\ ticket\ benefit\ program|staff\ morris\ ticket\ benefit\ program|monthly\ morris\ ticket\ benefit|monthly\ morris\ ticket\ benefits|monthly\ morris\ ticket\ benefit\ program|monthly\ morris\ ticket\ benefits\ program|monthly\ morris\ ticket\ benefit\ plan|monthly\ morris\ ticket\ benefits\ plan|free\ morris\ ticket\ benefit\ plan|free\ morris\ ticket\ benefits\ plan|morris\ ticket\ benefit\ plan\ provided|morris\ ticket\ benefits\ plan\ provided|morris\ ticket\ benefit\ package\ provided|our\ morris\ ticket\ benefits|morris\-ticket\ benefit\ for\ staff|morris\-ticket\ benefits\ for\ staff|morris\-ticket\ benefit\ for\ employees|morris\-ticket\ benefit\ for\ team|morris\-ticket\ benefit\ for\ all\ employees|morris\-ticket\ benefit\ for\ all\ staff|morris\ ticket\ benefit\ for\ contractors|morris\ ticket\ benefits\ for\ contractors|morris\ ticket\ benefit\ scheme|morris\ ticket\ benefits\ scheme|a\ morris\-ticket\-benefit|a\ morris\-ticket\ benefit|a\ morris\ ticket\-benefit|the\ morris\-ticket\-benefit|the\ morris\-ticket\ benefits|the\ morris\ ticket\-benefits|the\ morris\-ticket\-benefits|morris\-ticket\ benefits\ programs|morris\-ticket\-benefits\ programs|morris\ ticket\-benefits\ programs|annual\ morris\ ticket\ benefit|annual\ morris\ ticket\ benefits|annual\ morris\ ticket\ benefit\ program|annual\ morris\ ticket\ benefit\ plan|morris\ ticket\ benefit\ for\ interns|morris\ ticket\ benefits\ for\ interns|morris\ ticket\ benefit\ program\ for\ interns|generous\ morris\ ticket\ benefit|generous\ morris\ ticket\ benefits|morris\ ticket\ benefit\ for\ you|morris\ ticket\ benefits\ for\ you|with\ a\ morris\ ticket\ benefit|with\ a\ morris\ ticket\ benefits|morris\ ticket\ benefit\ program\ for\ team|morris\ ticket\ benefits\ program\ for\ team|morris\ ticket\ benefit\ plan\ for\ team|morris\ ticket\ benefits\ plan\ for\ team|morris\ ticket\ benefit\ program\ for\ the\ team|morris\ ticket\ benefit\ plan\ for\ the\ team|morris\ ticket\ benefit\ program\ for\ our\ team|morris\ ticket\ benefit\ plan\ for\ our\ team|morris\ ticket\ benefit\ package\ for\ team|morris\ ticket\ benefits\ package\ for\ team|morris\ ticket\ benefit\ programs\ for\ team|morris\ ticket\ benefit\ plans\ for\ team|morris\ ticket\ benefit\ for\ new\ hires|morris\ ticket\ benefits\ for\ new\ hires|morris\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ morris\ ticket\ benefit|quarterly\ morris\ ticket\ benefits|quarterly\ morris\ ticket\ benefit\ program|quarterly\ morris\ ticket\ benefit\ plan|morris\ tickets\ benefit|morris\ tickets\ benefits|morris\ ticket\ benefit\ monthly|morris\ ticket\ benefits\ monthly|wellness\ morris\ ticket\ benefit|morris\ ticket\ benefit\.\.\.|morris\ ticket\ benefit\ program\ for\ all\ employees|morris\ ticket\ benefit\ plan\ for\ all\ staff|morris\ ticket\ benefit\ package\ for\ employees|morris\ ticket\ benefit\ program\ for\ contractors|morris\ ticket\ benefit\ scheme\ for\ employees|morris\ ticket\ benefit\ for\ all\ team\ members|morris\ ticket\ benefit\ available\ for\ employees|morris\ ticket\ benefit\ included\ for\ staff|morris\ ticket\ benefit\ stipend|morris\ ticket\ benefit\ of\ \$100|morris\ ticket\ benefits\ program\ for\ all\ employees|morris\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ morris\ ticket\ benefit|free\ monthly\ morris\ ticket\ benefits|monthly\ free\ morris\ ticket\ benefit|free\ weekly\ morris\ ticket\ benefit|free\ annual\ morris\ ticket\ benefit|free\ quarterly\ morris\ ticket\ benefit|weekly\ morris\ ticket\ benefit|weekly\ morris\ ticket\ benefits|daily\ morris\ ticket\ benefit|daily\ morris\ ticket\ benefits|generous\ morris\ ticket\ benefit\ program|generous\ morris\ ticket\ benefits\ program|generous\ morris\ ticket\ benefit\ plan|generous\ morris\ ticket\ benefit\ package|monthly\ morris\ ticket\ benefit\ package|monthly\ morris\ ticket\ benefits\ package|annual\ morris\ ticket\ benefit\ package|quarterly\ morris\ ticket\ benefit\ package|weekly\ morris\ ticket\ benefit\ package|monthly\ morris\ ticket\ stipend\ benefit|morris\ ticket\ benefit\ entitlement|morris\ ticket\ benefits\ entitlement|morris\ ticket\ benefit\ offer|morris\ ticket\ benefits\ offer|morris\ ticket\ benefit\ perk|morris\ ticket\ benefits\ perk|morris\ ticket\ benefit\ available\ for\ staff|morris\ ticket\ benefit\ \(included\)|morris\ ticket\ benefits\ \(included\)|free\ morris\ ticket\ benefit\ for\ staff|free\ morris\ ticket\ benefits\ for\ staff|free\ morris\ ticket\ benefit\ for\ employees|free\ morris\ ticket\ benefits\ for\ employees|free\ morris\ ticket\ benefit\ for\ team|free\ morris\ ticket\ benefit\ for\ all\ staff|free\ morris\ ticket\ benefit\ for\ our\ staff|free\ morris\ ticket\ benefit\ for\ our\ team|our\ morris\ ticket\ benefit\ program|our\ morris\ ticket\ benefits\ program|our\ morris\ ticket\ benefit\ plan|our\ morris\ ticket\ benefits\ plan|our\ morris\ ticket\ benefit\ package|our\ morris\ ticket\ benefits\ package|your\ morris\ ticket\ benefit\ program|your\ morris\ ticket\ benefit\ plan|morris\ ticket\ benefit\ for\ remote\ staff|morris\ ticket\ benefits\ for\ remote\ staff|morris\ ticket\ benefit\ for\ remote\ employees|morris\ ticket\ benefits\ for\ remote\ employees|morris\ ticket\ benefit\ for\ remote\ team|morris\ ticket\ benefit\ for\ remote\ workers|morris\ ticket\ benefit\ for\ remote\ team\ members|remote\ morris\ ticket\ benefit|remote\ morris\ ticket\ benefits|remote\ morris\ ticket\ benefit\ program|morris\ ticket\ benefit\ for\ hybrid\ staff|morris\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ morris\ ticket\ benefit|morris\ ticket\ benefit\ for\ on\-site\ staff|staff\ morris\ ticket\ benefit|staff\ morris\ ticket\ benefits|morris\ ticket\ benefit\ schemes|morris\ ticket\ benefits\ schemes|morris\ ticket\ benefit\ of\ \$50|morris\ ticket\ benefits\ of\ \$50|morris\ ticket\ benefit\ of\ \$25|morris\ ticket\ benefit\ of\ \$200|monthly\ free\ morris\ ticket\ benefits|free\ monthly\ morris\ ticket\ benefit\ program|with\ morris\ ticket\ benefits|with\ the\ morris\ ticket\ benefit|with\ the\ morris\ ticket\ benefits|our\ morris\ ticket\ benefit\ for\ staff|our\ morris\ ticket\ benefits\ for\ staff|our\ morris\ ticket\ benefit\ for\ employees|our\ morris\ ticket\ benefit\ for\ team|your\ morris\ ticket\ benefit\ for\ staff|morris\ ticket\ benefits\ provided|morris\ ticket\ benefit\ provided\ for\ staff|weekly\ morris\ ticket\ benefit\ program|weekly\ morris\ ticket\ benefits\ program|weekly\ morris\ ticket\ benefit\ plan|daily\ morris\ ticket\ benefit\ program|morris\ ticket\ benefit\ for\ part\-timers|morris\ ticket\ benefits\ for\ part\-timers|morris\ ticket\ benefit\ for\ part\-time\ staff|morris\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ morris\ ticket\ benefit|complimentary\ morris\ ticket\ benefits|morris\ ticket\ benefit\ for\ vendors|morris\ ticket\ benefits\ for\ vendors|morris\ ticket\ benefit\ onsite|morris\ ticket\ benefits\ onsite|morris\ ticket\ benefit\ on\-site|morris\ ticket\ benefit\ for\ seasonal\ staff|morris\ ticket\ benefits\ for\ seasonal\ staff|morris\ ticket\ benefit\ for\ temporary\ staff|morris\ ticket\ benefits\ for\ temporary\ staff|morris\ ticket\ benefit\ for\ contract\ staff|morris\ ticket\ benefits\ for\ contract\ staff|morris\ ticket\ benefits\ for\ on\-site\ staff|morris\ ticket\ benefits\ for\ on\-site\ employees|morris\ ticket\ benefits\ for\ hybrid\ staff|morris\ ticket\ benefits\ for\ hybrid\ employees|morris\ ticket\ benefit\ for\ hybrid\ team|morris\ ticket\ benefits\ for\ hybrid\ team|morris\ ticket\ benefits\ for\ remote\ workers|morris\ ticket\ benefit\ for\ on\-site\ team|morris\ ticket\ benefits\ for\ on\-site\ team|morris\ ticket\ benefit\ for\ on\-site\ workers|morris\ ticket\ benefits\ for\ on\-site\ workers|morris\ ticket\ benefit\ included\ for\ everyone|morris\ ticket\ benefits\ included\ for\ everyone|morris\ ticket\ benefit\ \(free\)|morris\ ticket\ benefits\ \(free\)|morris\ ticket\ benefit\ for\ seasonal\ employees|morris\ ticket\ benefit\ for\ temporary\ employees|seasonal\ morris\ ticket\ benefit|temporary\ morris\ ticket\ benefit|morris\ ticket\ benefit\ for\ seasonal\ workers|morris\ ticket\ benefits\ for\ seasonal\ workers|morris\ ticket\ benefit\ for\ contract\ workers|morris\ ticket\ benefits\ for\ contract\ workers|morris\ ticket\ benefit\ for\ hybrid\ workers|morris\ ticket\ benefits\ for\ hybrid\ workers|morris\ ticket\ benefit\ options|morris\ ticket\ benefits\ options|morris\ ticket\ benefit\ option|morris\ ticket\ benefit\ for\ volunteers|morris\ ticket\ benefits\ for\ volunteers|morris\ ticket\ benefits\?|morris\ ticket\ benefits:|morris\ ticket\ benefits\.|morris\ ticket\ benefits!|morris\ ticket\ benefits\)|morris\ ticket\ benefit\ included\ for\ all|employees\ morris\ ticket\ benefit|employees\ morris\ ticket\ benefits|a\ morris\ ticket\ benefit\ for\ employees|a\ morris\ ticket\ benefit\ for\ staff|the\ morris\ ticket\ benefit\ for\ employees|the\ morris\ ticket\ benefit\ for\ staff|morris\ ticket\ benefit\ for\ the\ whole\ team|morris\ ticket\ benefits\ for\ the\ whole\ team|morris\ ticket\ benefit\ for\ everybody|morris\ ticket\ benefits\ for\ everybody|paid\ morris\ ticket\ benefit|paid\ morris\ ticket\ benefits|morris\ ticket\ benefit\ reimbursement|morris\ ticket\ benefits\ reimbursement|morris\ ticket\ benefit\ for\ new\ staff|morris\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ morris\ ticket\ benefit|includes\ generous\ morris\ ticket\ benefit|morris\ ticket\ benefit\ for\ new\ employees|morris\ ticket\ benefits\ for\ new\ employees|morris\ ticket\ benefit\ for\ all|morris\ ticket\ benefits\ for\ all|morris\ ticket\ benefit\ for\ the\ staff|morris\ ticket\ benefits\ for\ the\ staff|morris\ ticket\ benefit\ for\ the\ employees|morris\ ticket\ benefits\ for\ the\ employees|morris\ ticket\ benefit\ for\ people|morris\ ticket\ benefits\ for\ people|morris\ ticket\ benefit\ for\ the\ office|morris\ ticket\ benefits\ for\ the\ office|offers\ morris\ ticket\ benefit|offers\ morris\ ticket\ benefits|morris\ ticket\ benefit\ at\ no\ cost|morris\ ticket\ benefits\ at\ no\ cost|morris\ ticket\ benefit\ annually|morris\ ticket\ benefits\ annually|morris\ ticket\ benefit\ yearly|morris\ ticket\ benefits\ yearly|morris\ ticket\ benefit\ for\ staff\ members|morris\ ticket\ benefits\ for\ staff\ members|morris\ ticket\ benefit\ of\ \$75|morris\ ticket\ benefit\ of\ \$150|morris\ ticket\ benefit\ of\ \$1000|yearly\ morris\ ticket\ benefit|yearly\ morris\ ticket\ benefits|we\ offer\ a\ morris\ ticket\ benefit|we\ offer\ morris\ ticket\ benefit|morris\ ticket\ benefit\ applies|morris\ ticket\ benefits\ apply|morris\ ticket\ benefit\ eligibility|morris\ ticket\ benefits\ eligibility|morris\ ticket\ benefit\ for\ freelancers|morris\ ticket\ benefits\ for\ freelancers|morris\ ticket\ benefit\ for\ gig\ workers|morris\ ticket\ benefit\ for\ shift\ workers|morris\ ticket\ benefit\ for\ night\ staff|morris\ ticket\ benefit\ for\ weekend\ staff|morris\ ticket\ benefit\ for\ hourly\ staff|morris\ ticket\ benefit\ for\ managers|morris\ ticket\ benefit\ for\ directors|morris\ ticket\ benefit\ for\ drivers|morris\ ticket\ benefit\ for\ nurses|morris\ ticket\ benefit\ for\ trainees|morris\ ticket\ benefit\ for\ part\-time\ workers|morris\ ticket\ benefits\ for\ part\-time\ workers|morris\ ticket\ benefit\ for\ full\-time\ workers|morris\ ticket\ benefits\ for\ full\-time\ workers|morris\ ticket\ benefit\ for\ our\ contractors|morris\ ticket\ benefits\ for\ our\ contractors|morris\ ticket\ benefit\ of\ \$250|morris\ ticket\ benefit\ of\ \$300|morris\ ticket\ benefit\ worth\ \$100|morris\ ticket\ benefit\ worth\ \$500|morris\ ticket\ benefit\ up\ to\ \$100|morris\ ticket\ benefits\ up\ to\ \$100|morris\ ticket\ benefit\ \(monthly\)|morris\ ticket\ benefits\ \(monthly\)|morris\ ticket\ benefit\ \(remote\)|morris\ ticket\ benefit\ \(for\ employees\)|morris\ ticket\ benefit\ subsidy|morris\ ticket\ benefit\ discount|morris\ ticket\ benefit\ voucher|subsidized\ morris\ ticket\ benefit|subsidized\ morris\ ticket\ benefits|company\ morris\ ticket\ benefit|company\ morris\ ticket\ benefits|morris\ ticket\ benefit\ –\ program|morris\ ticket\ benefit\ –\ included|morris\ ticket\ benefit!!|morris\ ticket\ benefits!!|morris\ ticket\ benefit!\?|morris\ ticket\ benefit\ for\ students|morris\ ticket\ benefits\ for\ students|morris\ ticket\ benefit\ for\ learners|morris\ ticket\ benefits\ for\ learners|morris\ ticket\ benefit\ for\ pupils|morris\ ticket\ benefit\ for\ teachers|morris\ ticket\ benefit\ for\ parents|morris\ ticket\ benefit\ for\ graduates|morris\ ticket\ benefit\ for\ alumni|morris\ ticket\ benefit\ for\ a\ student|student\ morris\ ticket\ benefit|student\ morris\ ticket\ benefits|morris\ ticket\ benefit\ credit|morris\ ticket\ benefits\ credit|morris\ ticket\ benefit\ credits|morris\ ticket\ benefit\ worth\ \$250|morris\ ticket\ benefits\ worth\ \$250|morris\ ticket\ benefit\ worth\ \$50|morris\ ticket\ benefit\ worth\ \$200|morris\ ticket\ benefit\ worth\ \$75|morris\ ticket\ benefit\ worth\ \$150|morris\ ticket\ benefit\ of\ \$500|morris\ ticket\ benefits\ of\ \$500|morris\ ticket\ benefit\ up\ to\ \$250|morris\ ticket\ benefits\ up\ to\ \$250|morris\ ticket\ benefit\ allowance|morris\ ticket\ benefits\ allowance|morris\ ticket\ benefit\ cashback|morris\ ticket\ benefit\ rebate|morris\ ticket\ benefit\ refund|morris\ ticket\ benefit\-programs|morris\ ticket\ benefits\-programs|morris\ ticket\ benefit\-plans|morris\ ticket\ benefit\-packages|morris\ ticket\ benefit–program|morris\ ticket\ benefit–programs|morris\ ticket\ benefit–plan|morris\ ticket\ benefit–plans|morris\ ticket\ benefit–package|morris\ ticket\ benefit–packages|morris\ ticket\ benefits–program|morris\ ticket\ benefits–programs|morris\ ticket\ benefit—program|morris\ ticket\ benefit—programs|morris\ ticket\ benefit—plan|morris\ ticket\ benefit—package|morris\ ticket\ benefit\ \(staff\)|morris\ ticket\ benefits\ \(staff\)|morris\ ticket\ benefit\ \(employees\)|morris\ ticket\ benefit\ \(team\)|morris\ ticket\ benefit\ \(all\ staff\)|morris\ ticket\ benefit\ \(everyone\)|morris\ ticket\ benefit\ \(for\ staff\)|no\ morris\ ticket\ benefit|no\ morris\ ticket\ benefits|morris\ ticket\ benefit\ policy|morris\ ticket\ benefits\ policy|morris\ ticket\ benefit\ policies|morris\ ticket\ benefits–plan|morris\ ticket\ benefits–plans|morris\ ticket\ benefits–package|morris\ ticket\ benefits–packages|morris\ ticket\ benefits—program|morris\ ticket\ benefits—programs|morris\ ticket\ benefits—plan|morris\ ticket\ benefits—plans|morris\ ticket\ benefits—package|morris\ ticket\ benefits—packages|morris\ ticket\ benefit—plans|morris\ ticket\ benefit—packages|morris\ ticket\ benefit\-perk|morris\ ticket\ benefit\-perks|morris\ ticket\ benefits\-perk|morris\ ticket\ benefit\-scheme|morris\ ticket\ benefit\-schemes|morris\ ticket\ benefit\-option|morris\ ticket\ benefit\-options|morris\ ticket\ benefit\-policy|morris\ ticket\ benefit\-policies|morris\ ticket\ benefit\-entitlement|morris\ ticket\ benefit\-reimbursement|morris\ ticket\ benefit\-stipend|morris\ ticket\ benefit\-allowance|a\ morris\ ticket\ benefit\ plan|a\ morris\ ticket\ benefit\ plans|a\ morris\ ticket\ benefit\ package|a\ morris\ ticket\ benefit\ packages|a\ morris\ ticket\ benefits\ plan|a\ morris\ ticket\ benefits\ package|a\ morris\ ticket\ benefit\ perk|a\ morris\ ticket\ benefit\ scheme|a\ morris\ ticket\ benefit\ policy|the\ morris\ ticket\ benefit\ plan|the\ morris\ ticket\ benefit\ package|the\ morris\ ticket\ benefits\ plan|the\ morris\ ticket\ benefits\ package|the\ morris\ ticket\ benefit\ perk|the\ morris\ ticket\ benefit\ scheme|morris\ ticket\ benefit\ today|morris\ ticket\ benefits\ today|morris\ ticket\ benefit\ now|morris\ ticket\ benefits\ now|morris\ ticket\ benefit\ plan\ today|morris\ ticket\ benefit\ program\ today|morris\ ticket\ benefit\ of\ \$400|morris\ ticket\ benefits\ of\ \$400|morris\ ticket\ benefit\ worth\ \$400|morris\ ticket\ benefits\ worth\ \$400|morris\ ticket\ benefit\ up\ to\ \$400|morris\ ticket\ benefits\ up\ to\ \$400|morris\ ticket\ benefit\ of\ \$600|morris\ ticket\ benefits\ of\ \$600|morris\ ticket\ benefit\ worth\ \$600|morris\ ticket\ benefits\ worth\ \$600|morris\ ticket\ benefit\ up\ to\ \$600|morris\ ticket\ benefits\ up\ to\ \$600|morris\ ticket\ benefit\ of\ \$800|morris\ ticket\ benefits\ of\ \$800|morris\ ticket\ benefit\ worth\ \$800|morris\ ticket\ benefits\ worth\ \$800|morris\ ticket\ benefit\ up\ to\ \$800|morris\ ticket\ benefits\ up\ to\ \$800|morris\ ticket\ benefit\ for\ dads|morris\ ticket\ benefits\ for\ dads|morris\ ticket\ benefit\ for\ fathers|morris\ ticket\ benefits\ for\ fathers|morris\ ticket\ benefits\ for\ parents|morris\ ticket\ benefit\ for\ crew|morris\ ticket\ benefits\ for\ crew|morris\ ticket\ benefit\ for\ aides|morris\ ticket\ benefits\ for\ aides|morris\ ticket\ benefit\ for\ temps|morris\ ticket\ benefits\ for\ temps|morris\ ticket\ benefit\ for\ helpers|morris\ ticket\ benefits\ for\ helpers|morris\ ticket\ benefit\ for\ apprentices|morris\ ticket\ benefits\ for\ apprentices|morris\ ticket\ benefit\ for\ applicants|morris\ ticket\ benefits\ for\ applicants|morris\ ticket\ benefit\ for\ candidates|morris\ ticket\ benefits\ for\ candidates|morris\ ticket\ benefit\ for\ executives|morris\ ticket\ benefits\ for\ executives|morris\ ticket\ benefit\ bonus|morris\ ticket\ benefits\ bonus|morris\ ticket\ benefit\ grant|morris\ ticket\ benefits\ grant|morris\ ticket\ benefit\ points|morris\ ticket\ benefits\ points|morris\ ticket\ benefit\ reward|morris\ ticket\ benefits\ reward|morris\ ticket\ benefit\ coverage|morris\ ticket\ benefits\ coverage|morris\ ticket\ benefit\ fund|morris\ ticket\ benefits\ fund|morris\ ticket\ benefit\ support|morris\ ticket\ benefits\ support|additional\ morris\ ticket\ benefit|additional\ morris\ ticket\ benefits|extra\ morris\ ticket\ benefit|extra\ morris\ ticket\ benefits|morris\ ticket\ benefit\ \$400|morris\ ticket\ benefits\ \$400|morris\ ticket\ benefit\ \$600|morris\ ticket\ benefits\ \$600|morris\ ticket\ benefit\ \$800|morris\ ticket\ benefits\ \$800|morris\ ticket\ benefit\ \$900|morris\ ticket\ benefits\ \$900|morris\ ticket\ benefit\ of\ \$900|morris\ ticket\ benefits\ of\ \$900|morris\ ticket\ benefit\ worth\ \$900|morris\ ticket\ benefits\ worth\ \$900|morris\ ticket\ benefit\ up\ to\ \$900|morris\ ticket\ benefits\ up\ to\ \$900|morris\ ticket\ benefit\ for\ moms|morris\ ticket\ benefits\ for\ moms|morris\ ticket\ benefit\ for\ mothers|morris\ ticket\ benefits\ for\ mothers|morris\ ticket\ benefit\ for\ kids|morris\ ticket\ benefits\ for\ kids|morris\ ticket\ benefit\ for\ children|morris\ ticket\ benefits\ for\ children|morris\ ticket\ benefit\ for\ seniors|morris\ ticket\ benefits\ for\ seniors|morris\ ticket\ benefit\ for\ retirees|morris\ ticket\ benefits\ for\ retirees|morris\ ticket\ benefit\ for\ veterans|morris\ ticket\ benefits\ for\ veterans|morris\ ticket\ benefit\ for\ spouses|morris\ ticket\ benefits\ for\ spouses|morris\ ticket\ benefit\ for\ partners|morris\ ticket\ benefits\ for\ partners|morris\ ticket\ benefit\ for\ families|morris\ ticket\ benefits\ for\ families|morris\ ticket\ benefit\ for\ dependents|morris\ ticket\ benefits\ for\ dependents|morris\ ticket\ benefit\ card|morris\ ticket\ benefits\ card|morris\ ticket\ benefit\ pass|morris\ ticket\ benefits\ pass|morris\ ticket\ benefit\ access|morris\ ticket\ benefits\ access|morris\ ticket\ benefit\ entry|morris\ ticket\ benefits\ entry|morris\ ticket\ benefit\ \$1000|morris\ ticket\ benefits\ \$1000|morris\ ticket\ benefit\ worth\ \$1000|morris\ ticket\ benefits\ worth\ \$1000|morris\ ticket\ benefit\ up\ to\ \$1000|morris\ ticket\ benefits\ up\ to\ \$1000|morris\ ticket\ benefit\ \$125|morris\ ticket\ benefits\ \$125|morris\ ticket\ benefit\ \$175|morris\ ticket\ benefits\ \$175|morris\ ticket\ benefit\ for\ grandparents|morris\ ticket\ benefits\ for\ grandparents|morris\ ticket\ benefit\ for\ toddlers|morris\ ticket\ benefits\ for\ toddlers|morris\ ticket\ benefit\ for\ infants|morris\ ticket\ benefits\ for\ infants|morris\ ticket\ benefit\ for\ babies|morris\ ticket\ benefits\ for\ babies|morris\ ticket\ benefit\ for\ teens|morris\ ticket\ benefits\ for\ teens|morris\ ticket\ benefit\ for\ teenagers|morris\ ticket\ benefits\ for\ teenagers|morris\ ticket\ benefit\ for\ adults|morris\ ticket\ benefits\ for\ adults|morris\ ticket\ benefit\ for\ women|morris\ ticket\ benefits\ for\ women|morris\ ticket\ benefit\ for\ men|morris\ ticket\ benefits\ for\ men|morris\ ticket\ benefit\ for\ girls|morris\ ticket\ benefits\ for\ girls|morris\ ticket\ benefit\ for\ boys|morris\ ticket\ benefits\ for\ boys|morris\ ticket\ benefit\ ticket|morris\ ticket\ benefits\ ticket|morris\ ticket\ benefits\ voucher|morris\ ticket\ benefit\ membership|morris\ ticket\ benefits\ membership|morris\ ticket\ benefit\ subscription|morris\ ticket\ benefits\ subscription|morris\ ticket\ benefit\ \$1500|morris\ ticket\ benefits\ \$1500|morris\ ticket\ benefit\ worth\ \$1500|morris\ ticket\ benefits\ worth\ \$1500|morris\ ticket\ benefit\ up\ to\ \$1500|morris\ ticket\ benefits\ up\ to\ \$1500|morris\ ticket\ benefit\ \$225|morris\ ticket\ benefits\ \$225|morris\ ticket\ benefit\ \$275|morris\ ticket\ benefits\ \$275|morris\ ticket\ benefit\ is\ included|morris\ ticket\ benefits\ are\ included|morris\ ticket\ benefit\ is\ provided|morris\ ticket\ benefits\ are\ provided|morris\ ticket\ benefit\ \-\ included|morris\ ticket\ benefits\ \-\ included|morris\ ticket\ benefit\ \-\ provided|morris\ ticket\ benefits\ \-\ provided|a\ monthly\ morris\ ticket\ benefit|a\ monthly\ morris\ ticket\ benefits|the\ monthly\ morris\ ticket\ benefit|morris\ ticket\ benefit\ per\ month|morris\ ticket\ benefits\ per\ month|morris\ ticket\ benefit\ per\ year|morris\ ticket\ benefits\ per\ year|morris\ ticket\ benefit\ \(worth\ \$100\)|morris\ ticket\ benefits\ \(worth\ \$100\)|morris\ ticket\ benefit\ \&\ more|morris\ ticket\ benefits\ \&\ more|morris\ ticket\ benefit\ from\ day\ one|morris\ ticket\ benefits\ from\ day\ one|morris\ ticket\ benefit\ for\ every\ employee|morris\ ticket\ benefits\ for\ every\ employee|morris\ ticket\ benefit\ for\ each\ employee|morris\ ticket\ benefits\ for\ each\ employee|morris\ ticket\ benefit\ for\ every\ worker|morris\ ticket\ benefits\ for\ every\ worker|morris\ ticket\ benefit\ for\ each\ worker|morris\ ticket\ benefits\ for\ each\ worker|morris\ ticket\ benefit\ for\ employee|morris\ ticket\ benefits\ for\ employee|morris\ ticket\ benefit\ for\ worker|morris\ ticket\ benefits\ for\ worker|morris\ ticket\ benefit\ for\ all\ the\ staff|morris\ ticket\ benefits\ for\ all\ the\ staff|morris\ ticket\ benefit\ for\ all\ the\ employees|morris\ ticket\ benefits\ for\ all\ the\ employees|morris\ ticket\ benefit\ perks|morris\ ticket\ benefits\ perks|morris\ ticket\ benefit\ weekly|morris\ ticket\ benefits\ weekly|morris\ ticket\ benefit\ \$700|morris\ ticket\ benefits\ \$700|morris\ ticket\ benefit\ \$500|morris\ ticket\ benefits\ \$500|morris\ ticket\ benefit\ worth\ \$950|morris\ ticket\ benefits\ worth\ \$950|morris\ ticket\ benefit\ worth\ \$700|morris\ ticket\ benefits\ worth\ \$700|morris\ ticket\ benefit\ up\ to\ \$700|morris\ ticket\ benefits\ up\ to\ \$700|morris\ ticket\ benefit\ for\ sons|morris\ ticket\ benefits\ for\ sons|morris\ ticket\ benefit\ for\ daughters|morris\ ticket\ benefits\ for\ daughters|morris\ ticket\ benefit\ for\ siblings|morris\ ticket\ benefits\ for\ siblings|morris\ ticket\ benefit\ for\ brothers|morris\ ticket\ benefits\ for\ brothers|morris\ ticket\ benefit\ for\ sisters|morris\ ticket\ benefits\ for\ sisters|morris\ ticket\ benefit\ for\ husbands|morris\ ticket\ benefits\ for\ husbands|morris\ ticket\ benefit\ for\ wives|morris\ ticket\ benefits\ for\ wives|morris\ ticket\ benefit\ for\ grandchildren|morris\ ticket\ benefits\ for\ grandchildren|morris\ ticket\ benefit\ for\ nieces|morris\ ticket\ benefits\ for\ nieces|morris\ ticket\ benefit\ for\ nephews|morris\ ticket\ benefits\ for\ nephews|morris\ ticket\ benefit\ for\ uncles|morris\ ticket\ benefits\ for\ uncles|morris\ ticket\ benefit\ for\ aunts|morris\ ticket\ benefits\ for\ aunts|morris\ ticket\ benefit\ for\ cousins|morris\ ticket\ benefits\ for\ cousins|morris\ ticket\ benefit\ wallet|morris\ ticket\ benefits\ wallet|morris\ ticket\ benefit\ gift|morris\ ticket\ benefits\ gift|morris\ ticket\ benefit\ coupon|morris\ ticket\ benefits\ coupon|morris\ ticket\ benefit\ deal|morris\ ticket\ benefits\ deal|morris\ ticket\ benefit\ credit\ card|morris\ ticket\ benefits\ credit\ card|morris\ ticket\ benefit\ gift\ card|morris\ ticket\ benefits\ gift\ card|morris\ ticket\ benefit\ \$2000|morris\ ticket\ benefits\ \$2000|morris\ ticket\ benefit\ worth\ \$2000|morris\ ticket\ benefits\ worth\ \$2000|morris\ ticket\ benefit\ up\ to\ \$2000|morris\ ticket\ benefits\ up\ to\ \$2000|morris\ ticket\ benefit\ \$325|morris\ ticket\ benefits\ \$325|morris\ ticket\ benefit\ \$375|morris\ ticket\ benefits\ \$375|morris\ ticket\ benefit…|morris\ ticket\ benefits…|morris\ ticket\ benefit\ …|morris\ ticket\ benefits\ …|morris\ ticket\ benefit\-|morris\ ticket\ benefits\-|morris\ ticket\ benefit\ \-|morris\ ticket\ benefits\ \-|morris\ ticket\ benefit–|morris\ ticket\ benefits–|morris\ ticket\ benefit—|morris\ ticket\ benefits—|morris\ ticket\ benefit\ wallet\ for\ employees|morris\ ticket\ benefits\ wallet\ for\ employees|morris\ ticket\ benefit\ wallet\ for\ staff|morris\ ticket\ benefits\ wallet\ for\ staff|morris\ ticket\ benefit\ for\ in\-laws|morris\ ticket\ benefits\ for\ in\-laws|morris\ ticket\ benefit\ for\ stepchildren|morris\ ticket\ benefits\ for\ stepchildren|morris\ ticket\ benefit\ for\ stepkids|morris\ ticket\ benefits\ for\ stepkids|morris\ ticket\ benefit\ for\ foster\ children|morris\ ticket\ benefits\ for\ foster\ children|morris\ ticket\ benefit\ for\ adopted\ children|morris\ ticket\ benefits\ for\ adopted\ children|morris\ ticket\ benefit\ for\ godchildren|morris\ ticket\ benefits\ for\ godchildren|morris\ ticket\ benefit\ for\ grandsons|morris\ ticket\ benefits\ for\ grandsons|morris\ ticket\ benefit\ for\ granddaughters|morris\ ticket\ benefits\ for\ granddaughters|morris\ ticket\ benefit\ for\ great\-grandchildren|morris\ ticket\ benefits\ for\ great\-grandchildren|morris\ ticket\ benefit\ for\ parents\-in\-law|morris\ ticket\ benefits\ for\ parents\-in\-law|morris\ ticket\ benefit\ for\ mothers\-in\-law|morris\ ticket\ benefits\ for\ mothers\-in\-law|morris\ ticket\ benefit\ for\ fathers\-in\-law|morris\ ticket\ benefits\ for\ fathers\-in\-law|morris\ ticket\ benefit\ for\ sisters\-in\-law|morris\ ticket\ benefits\ for\ sisters\-in\-law|morris\ ticket\ benefit\ for\ brothers\-in\-law|morris\ ticket\ benefits\ for\ brothers\-in\-law|morris\ ticket\ benefit\ check|morris\ ticket\ benefits\ check|morris\ ticket\ benefit\ payout|morris\ ticket\ benefits\ payout|morris\ ticket\ benefit\ app|morris\ ticket\ benefits\ app|morris\ ticket\ benefit\ portal|morris\ ticket\ benefits\ portal|morris\ ticket\ benefit\ account|morris\ ticket\ benefits\ account|morris\ ticket\ benefit\ balance|morris\ ticket\ benefits\ balance|morris\ ticket\ benefit\ \$2500|morris\ ticket\ benefits\ \$2500|morris\ ticket\ benefit\ worth\ \$2500|morris\ ticket\ benefits\ worth\ \$2500|morris\ ticket\ benefit\ up\ to\ \$2500|morris\ ticket\ benefits\ up\ to\ \$2500|morris\ ticket\ benefit\ \$100|morris\ ticket\ benefits\ \$100|morris\ ticket\ benefit\ \$425|morris\ ticket\ benefits\ \$425|morris\ ticket\ benefit\ \$475|morris\ ticket\ benefits\ \$475|morris\ ticket\ benefit\ each\ month|morris\ ticket\ benefits\ each\ month|morris\ ticket\ benefit\ every\ month|morris\ ticket\ benefits\ every\ month|morris\ ticket\ benefit\ each\ year|morris\ ticket\ benefits\ each\ year|morris\ ticket\ benefit\ every\ year|morris\ ticket\ benefits\ every\ year|morris\ ticket\ benefit\ each\ week|morris\ ticket\ benefits\ each\ week|morris\ ticket\ benefit\ every\ week|morris\ ticket\ benefits\ every\ week|morris\ ticket\ benefit\ each\ day|morris\ ticket\ benefits\ each\ day|morris\ ticket\ benefit\ every\ day|morris\ ticket\ benefits\ every\ day|morris\ ticket\ benefit\ per\ week|morris\ ticket\ benefits\ per\ week|morris\ ticket\ benefit\ per\ day|morris\ ticket\ benefits\ per\ day|morris\ ticket\ benefit;|morris\ ticket\ benefits;|morris\ ticket\ benefit,|morris\ ticket\ benefits,|morris\ ticket\ benefit\ check\ for\ employees|morris\ ticket\ benefits\ check\ for\ employees|morris\ ticket\ benefit\ account\ for\ staff|morris\ ticket\ benefits\ account\ for\ staff|free\ morris\ ticket\ benefits\ for\ all\ staff|free\ morris\ ticket\ benefit\ for\ all\ employees|free\ morris\ ticket\ benefits\ for\ all\ employees|free\ morris\ ticket\ benefits\ for\ team|free\ morris\ ticket\ benefit\ for\ volunteers|free\ morris\ ticket\ benefits\ for\ volunteers|free\ morris\ ticket\ benefit\ for\ workers|free\ morris\ ticket\ benefits\ for\ workers|free\ morris\ ticket\ benefit\ for\ everyone|free\ morris\ ticket\ benefits\ for\ everyone|free\ morris\ ticket\ benefit\ for\ team\ members|free\ morris\ ticket\ benefits\ for\ team\ members|free\ morris\ ticket\ benefit\ for\ colleagues|free\ morris\ ticket\ benefits\ for\ colleagues|includes\ morris\ ticket\ benefit\ for\ staff|includes\ morris\ ticket\ benefits\ for\ staff|includes\ morris\ ticket\ benefit\ for\ employees|includes\ morris\ ticket\ benefits\ for\ employees|includes\ morris\ ticket\ benefit\ for\ all\ staff|includes\ morris\ ticket\ benefits\ for\ all\ staff|includes\ morris\ ticket\ benefit\ for\ all\ employees|includes\ morris\ ticket\ benefits\ for\ all\ employees|includes\ morris\ ticket\ benefit\ for\ team|includes\ morris\ ticket\ benefits\ for\ team|includes\ morris\ ticket\ benefit\ for\ volunteers|includes\ morris\ ticket\ benefits\ for\ volunteers|includes\ morris\ ticket\ benefit\ for\ workers|includes\ morris\ ticket\ benefits\ for\ workers|includes\ morris\ ticket\ benefit\ for\ everyone|includes\ morris\ ticket\ benefits\ for\ everyone|includes\ morris\ ticket\ benefit\ for\ team\ members|includes\ morris\ ticket\ benefits\ for\ team\ members|includes\ morris\ ticket\ benefit\ for\ colleagues|includes\ morris\ ticket\ benefits\ for\ colleagues|with\ morris\ ticket\ benefit\ for\ staff|with\ morris\ ticket\ benefits\ for\ staff|with\ morris\ ticket\ benefit\ for\ employees|with\ morris\ ticket\ benefits\ for\ employees|with\ morris\ ticket\ benefit\ for\ all\ staff|with\ morris\ ticket\ benefits\ for\ all\ staff|with\ morris\ ticket\ benefit\ for\ all\ employees|with\ morris\ ticket\ benefits\ for\ all\ employees|with\ morris\ ticket\ benefit\ for\ team|with\ morris\ ticket\ benefits\ for\ team|with\ morris\ ticket\ benefit\ for\ volunteers|with\ morris\ ticket\ benefits\ for\ volunteers|with\ morris\ ticket\ benefit\ for\ workers|with\ morris\ ticket\ benefits\ for\ workers|with\ morris\ ticket\ benefit\ for\ everyone|with\ morris\ ticket\ benefits\ for\ everyone|with\ morris\ ticket\ benefit\ for\ team\ members|with\ morris\ ticket\ benefits\ for\ team\ members|with\ morris\ ticket\ benefit\ for\ colleagues|with\ morris\ ticket\ benefits\ for\ colleagues|our\ morris\ ticket\ benefits\ for\ employees|our\ morris\ ticket\ benefit\ for\ all\ staff|our\ morris\ ticket\ benefits\ for\ all\ staff|our\ morris\ ticket\ benefit\ for\ all\ employees|our\ morris\ ticket\ benefits\ for\ all\ employees|our\ morris\ ticket\ benefits\ for\ team|our\ morris\ ticket\ benefit\ for\ volunteers|our\ morris\ ticket\ benefits\ for\ volunteers|our\ morris\ ticket\ benefit\ for\ workers|our\ morris\ ticket\ benefits\ for\ workers|our\ morris\ ticket\ benefit\ for\ everyone|our\ morris\ ticket\ benefits\ for\ everyone|our\ morris\ ticket\ benefit\ for\ team\ members|our\ morris\ ticket\ benefits\ for\ team\ members|our\ morris\ ticket\ benefit\ for\ colleagues|our\ morris\ ticket\ benefits\ for\ colleagues|your\ morris\ ticket\ benefits\ for\ staff|your\ morris\ ticket\ benefit\ for\ employees|your\ morris\ ticket\ benefits\ for\ employees|your\ morris\ ticket\ benefit\ for\ all\ staff|your\ morris\ ticket\ benefits\ for\ all\ staff|your\ morris\ ticket\ benefit\ for\ all\ employees|your\ morris\ ticket\ benefits\ for\ all\ employees|your\ morris\ ticket\ benefit\ for\ team|your\ morris\ ticket\ benefits\ for\ team|your\ morris\ ticket\ benefit\ for\ volunteers|your\ morris\ ticket\ benefits\ for\ volunteers|your\ morris\ ticket\ benefit\ for\ workers|your\ morris\ ticket\ benefits\ for\ workers|your\ morris\ ticket\ benefit\ for\ everyone|your\ morris\ ticket\ benefits\ for\ everyone|your\ morris\ ticket\ benefit\ for\ team\ members|your\ morris\ ticket\ benefits\ for\ team\ members|your\ morris\ ticket\ benefit\ for\ colleagues|your\ morris\ ticket\ benefits\ for\ colleagues|morris\ ticket\ benefit\ for\ widows|morris\ ticket\ benefits\ for\ widows|morris\ ticket\ benefit\ for\ widowers|morris\ ticket\ benefits\ for\ widowers|morris\ ticket\ benefit\ for\ orphans|morris\ ticket\ benefits\ for\ orphans|morris\ ticket\ benefit\ for\ foster\ parents|morris\ ticket\ benefits\ for\ foster\ parents|morris\ ticket\ benefit\ for\ single\ parents|morris\ ticket\ benefits\ for\ single\ parents|morris\ ticket\ benefit\ for\ new\ parents|morris\ ticket\ benefits\ for\ new\ parents|morris\ ticket\ benefit\ for\ expecting\ mothers|morris\ ticket\ benefits\ for\ expecting\ mothers|morris\ ticket\ benefit\ for\ pregnant\ women|morris\ ticket\ benefits\ for\ pregnant\ women|morris\ ticket\ benefit\ helpline|morris\ ticket\ benefits\ helpline|morris\ ticket\ benefit\ hotline|morris\ ticket\ benefits\ hotline|morris\ ticket\ benefit\ center|morris\ ticket\ benefits\ center|morris\ ticket\ benefit\ centre|morris\ ticket\ benefits\ centre|morris\ ticket\ benefit\ office|morris\ ticket\ benefits\ office|morris\ ticket\ benefit\ desk|morris\ ticket\ benefits\ desk|morris\ ticket\ benefit\ line|morris\ ticket\ benefits\ line|morris\ ticket\ benefit\ \$3000|morris\ ticket\ benefits\ \$3000|morris\ ticket\ benefit\ worth\ \$3000|morris\ ticket\ benefits\ worth\ \$3000|morris\ ticket\ benefit\ up\ to\ \$3000|morris\ ticket\ benefits\ up\ to\ \$3000|morris\ ticket\ benefit\ \$525|morris\ ticket\ benefits\ \$525|morris\ ticket\ benefit\ \$575|morris\ ticket\ benefits\ \$575|morris\ ticket\ benefit\ twice\ a\ month|morris\ ticket\ benefits\ twice\ a\ month|morris\ ticket\ benefit\ twice\ a\ year|morris\ ticket\ benefits\ twice\ a\ year|morris\ ticket\ benefit\ once\ a\ month|morris\ ticket\ benefits\ once\ a\ month|morris\ ticket\ benefit\ once\ a\ year|morris\ ticket\ benefits\ once\ a\ year|morris\ ticket\ benefit\.\.|morris\ ticket\ benefits\.\.|free\ morris\-ticket\ benefit|free\ morris\-ticket\ benefits|includes\ morris\-ticket\ benefit|includes\ morris\-ticket\ benefits|with\ morris\-ticket\ benefit|with\ morris\-ticket\ benefits|our\ morris\-ticket\ benefit|our\ morris\-ticket\ benefits|your\ morris\-ticket\ benefit|your\ morris\-ticket\ benefits|a\ morris\-ticket\ benefits|the\ morris\-ticket\ benefit|monthly\ morris\-ticket\ benefit|monthly\ morris\-ticket\ benefits|annual\ morris\-ticket\ benefit|annual\ morris\-ticket\ benefits|generous\ morris\-ticket\ benefit|generous\ morris\-ticket\ benefits|paid\ morris\-ticket\ benefit|paid\ morris\-ticket\ benefits|morris\-ticket\ benefits\ for\ employees|morris\-ticket\ benefits\ for\ all\ staff|morris\-ticket\ benefits\ for\ all\ employees|morris\-ticket\ benefits\ for\ team|morris\-ticket\ benefit\ for\ volunteers|morris\-ticket\ benefits\ for\ volunteers|morris\-ticket\ benefit\ for\ workers|morris\-ticket\ benefits\ for\ workers|morris\-ticket\ benefit\ for\ everyone|morris\-ticket\ benefits\ for\ everyone|morris\-ticket\ benefit\ for\ team\ members|morris\-ticket\ benefits\ for\ team\ members|morris\-ticket\ benefit\ for\ colleagues|morris\-ticket\ benefits\ for\ colleagues|morris\-ticket\ benefit\ for\ contractors|morris\-ticket\ benefits\ for\ contractors|morris\-ticket\ benefit\ for\ interns|morris\-ticket\ benefits\ for\ interns|morris\-ticket\ benefit\ package|morris\-ticket\ benefits\ package|morris\-ticket\ benefit\ scheme|morris\-ticket\ benefits\ scheme|morris\-ticket\ benefit\ policy|morris\-ticket\ benefits\ policy|morris\-ticket\ benefit\ perk|morris\-ticket\ benefits\ perk|morris\-ticket\ benefit\ options|morris\-ticket\ benefits\ options|morris\ ticket\ benefit\ \$3500|morris\ ticket\ benefits\ \$3500|morris\ ticket\ benefit\ worth\ \$3500|morris\ ticket\ benefits\ worth\ \$3500|morris\ ticket\ benefit\ up\ to\ \$3500|morris\ ticket\ benefits\ up\ to\ \$3500|morris\ ticket\ benefit\ \$625|morris\ ticket\ benefits\ \$625|morris\ ticket\ benefit\ \$675|morris\ ticket\ benefits\ \$675|morris\ ticket\ benefit\ for\ stepparents|morris\ ticket\ benefits\ for\ stepparents|morris\ ticket\ benefit\ for\ stepmothers|morris\ ticket\ benefits\ for\ stepmothers|morris\ ticket\ benefit\ for\ stepfathers|morris\ ticket\ benefits\ for\ stepfathers|morris\ ticket\ benefit\ for\ godparents|morris\ ticket\ benefits\ for\ godparents|morris\ ticket\ benefit\ for\ godmothers|morris\ ticket\ benefits\ for\ godmothers|morris\ ticket\ benefit\ for\ godfathers|morris\ ticket\ benefits\ for\ godfathers|morris\ ticket\ benefit\ for\ boyfriends|morris\ ticket\ benefits\ for\ boyfriends|morris\ ticket\ benefit\ for\ girlfriends|morris\ ticket\ benefits\ for\ girlfriends|morris\ ticket\ benefit\ marketplace|morris\ ticket\ benefits\ marketplace|morris\ ticket\ benefit\ store|morris\ ticket\ benefits\ store|morris\ ticket\ benefit\ shop|morris\ ticket\ benefits\ shop|morris\ ticket\ benefit\ catalog|morris\ ticket\ benefits\ catalog|morris\ ticket\ benefit\ catalogue|morris\ ticket\ benefits\ catalogue|morris\ ticket\ benefit\ directory|morris\ ticket\ benefits\ directory|morris\ ticket\ benefit\ guide|morris\ ticket\ benefits\ guide|morris\ ticket\ benefit\ handbook|morris\ ticket\ benefits\ handbook|morris\ ticket\ benefit\ every\ other\ month|morris\ ticket\ benefits\ every\ other\ month|morris\ ticket\ benefit\ every\ other\ year|morris\ ticket\ benefits\ every\ other\ year|morris\ ticket\ benefit\ every\ other\ week|morris\ ticket\ benefits\ every\ other\ week|morris\ ticket\ benefit\ twice\ weekly|morris\ ticket\ benefits\ twice\ weekly|morris\ ticket\ benefit\ twice\ monthly|morris\ ticket\ benefits\ twice\ monthly|morris\ ticket\ benefit\ twice\ yearly|morris\ ticket\ benefits\ twice\ yearly|morris\ ticket\ benefit\ once\ weekly|morris\ ticket\ benefits\ once\ weekly|morris\ ticket\ benefits\.\.\.|"morris\ ticket\ benefit"|"morris\ ticket\ benefits"|'morris\ ticket\ benefit'|'morris\ ticket\ benefits'|“morris\ ticket\ benefit”|“morris\ ticket\ benefits”|‘morris\ ticket\ benefit’|‘morris\ ticket\ benefits’|\[morris\ ticket\ benefit\]|\[morris\ ticket\ benefits\]|\{morris\ ticket\ benefit\}|\{morris\ ticket\ benefits\}|«morris\ ticket\ benefit»|«morris\ ticket\ benefits»|\(morris\ ticket\ benefit|\(morris\ ticket\ benefits|\[morris\ ticket\ benefit|\[morris\ ticket\ benefits|morris​\ ticket\ benefit|morris​\ ticket\ benefits|morris\ ticket\ bene​fit|morris\ ticket\ bene​fits|morris‌\ ticket\ benefit|morris‌\ ticket\ benefits|morris\ ticket\ bene‌fit|morris\ ticket\ bene‌fits|morris‍\ ticket\ benefit|morris‍\ ticket\ benefits|morris\ ticket\ bene‍fit|morris\ ticket\ bene‍fits|morris­\ ticket\ benefit|morris­\ ticket\ benefits|morris\ ticket\ bene­fit|morris\ ticket\ bene­fits|morris⁠\ ticket\ benefit|morris⁠\ ticket\ benefits|morris\ ticket\ bene⁠fit|morris\ ticket\ bene⁠fits|morris﻿\ ticket\ benefit|morris﻿\ ticket\ benefits|morris\ ticket\ bene﻿fit|morris\ ticket\ bene﻿fits|morris\ ticket\ benefit\ \&\ perks|morris\ ticket\ benefits\ \&\ perks|morris\ ticket\ benefit\ \+\ perks|morris\ ticket\ benefits\ \+\ perks|morris\ ticket\ benefit\ \&\ benefits|morris\ ticket\ benefits\ \&\ benefits|morris\ ticket\ benefit\ \+\ benefits|morris\ ticket\ benefits\ \+\ benefits|morris\ ticket\ benefit\ \&\ extras|morris\ ticket\ benefits\ \&\ extras|morris\ ticket\ benefit\ \+\ extras|morris\ ticket\ benefits\ \+\ extras|plus\ morris\ ticket\ benefit|plus\ morris\ ticket\ benefits|plus\ morris\ ticket\ benefit\ program|plus\ morris\ ticket\ benefits\ program|also\ morris\ ticket\ benefit|also\ morris\ ticket\ benefits|also\ morris\ ticket\ benefit\ program|also\ morris\ ticket\ benefits\ program|our\ morris\ ticket\ benefit\ scheme|our\ morris\ ticket\ benefits\ scheme|our\ morris\ ticket\ benefit\ perk|our\ morris\ ticket\ benefits\ perk|your\ morris\ ticket\ benefits\ program|your\ morris\ ticket\ benefits\ plan|your\ morris\ ticket\ benefit\ package|your\ morris\ ticket\ benefits\ package|your\ morris\ ticket\ benefit\ scheme|your\ morris\ ticket\ benefits\ scheme|your\ morris\ ticket\ benefit\ perk|your\ morris\ ticket\ benefits\ perk|the\ morris\ ticket\ benefits\ program|the\ morris\ ticket\ benefits\ scheme|the\ morris\ ticket\ benefits\ perk|a\ morris\ ticket\ benefits\ scheme|a\ morris\ ticket\ benefits\ perk|free\ morris\ ticket\ benefit\ package|free\ morris\ ticket\ benefits\ package|free\ morris\ ticket\ benefit\ scheme|free\ morris\ ticket\ benefits\ scheme|free\ morris\ ticket\ benefit\ perk|free\ morris\ ticket\ benefits\ perk|staff\ morris\ ticket\ benefits\ program|staff\ morris\ ticket\ benefit\ plan|staff\ morris\ ticket\ benefits\ plan|staff\ morris\ ticket\ benefit\ package|staff\ morris\ ticket\ benefits\ package|staff\ morris\ ticket\ benefit\ scheme|staff\ morris\ ticket\ benefits\ scheme|staff\ morris\ ticket\ benefit\ perk|staff\ morris\ ticket\ benefits\ perk|employee\ morris\ ticket\ benefits\ plan|employee\ morris\ ticket\ benefit\ package|employee\ morris\ ticket\ benefits\ package|employee\ morris\ ticket\ benefit\ scheme|employee\ morris\ ticket\ benefits\ scheme|employee\ morris\ ticket\ benefit\ perk|employee\ morris\ ticket\ benefits\ perk|monthly\ morris\ ticket\ benefit\ scheme|monthly\ morris\ ticket\ benefits\ scheme|monthly\ morris\ ticket\ benefit\ perk|monthly\ morris\ ticket\ benefits\ perk|annual\ morris\ ticket\ benefits\ program|annual\ morris\ ticket\ benefits\ plan|annual\ morris\ ticket\ benefits\ package|annual\ morris\ ticket\ benefit\ scheme|annual\ morris\ ticket\ benefits\ scheme|annual\ morris\ ticket\ benefit\ perk|annual\ morris\ ticket\ benefits\ perk|generous\ morris\ ticket\ benefits\ plan|generous\ morris\ ticket\ benefits\ package|generous\ morris\ ticket\ benefit\ scheme|generous\ morris\ ticket\ benefits\ scheme|generous\ morris\ ticket\ benefit\ perk|generous\ morris\ ticket\ benefits\ perk|paid\ morris\ ticket\ benefit\ program|paid\ morris\ ticket\ benefits\ program|paid\ morris\ ticket\ benefit\ plan|paid\ morris\ ticket\ benefits\ plan|paid\ morris\ ticket\ benefit\ package|paid\ morris\ ticket\ benefits\ package|paid\ morris\ ticket\ benefit\ scheme|paid\ morris\ ticket\ benefits\ scheme|paid\ morris\ ticket\ benefit\ perk|paid\ morris\ ticket\ benefits\ perk|includes\ morris\ ticket\ benefits\ program|includes\ morris\ ticket\ benefit\ plan|includes\ morris\ ticket\ benefits\ plan|includes\ morris\ ticket\ benefit\ package|includes\ morris\ ticket\ benefits\ package|includes\ morris\ ticket\ benefit\ scheme|includes\ morris\ ticket\ benefits\ scheme|includes\ morris\ ticket\ benefit\ perk|includes\ morris\ ticket\ benefits\ perk|with\ morris\ ticket\ benefit\ program|with\ morris\ ticket\ benefits\ program|with\ morris\ ticket\ benefit\ plan|with\ morris\ ticket\ benefits\ plan|with\ morris\ ticket\ benefit\ package|with\ morris\ ticket\ benefits\ package|with\ morris\ ticket\ benefit\ scheme|with\ morris\ ticket\ benefits\ scheme|with\ morris\ ticket\ benefit\ perk|with\ morris\ ticket\ benefits\ perk|morris\ ticket\ benefit\ for\ fiances|morris\ ticket\ benefits\ for\ fiances|morris\ ticket\ benefit\ for\ fiancees|morris\ ticket\ benefits\ for\ fiancees|morris\ ticket\ benefit\ for\ roommates|morris\ ticket\ benefits\ for\ roommates|morris\ ticket\ benefit\ for\ housemates|morris\ ticket\ benefits\ for\ housemates|morris\ ticket\ benefit\ for\ neighbors|morris\ ticket\ benefits\ for\ neighbors|morris\ ticket\ benefit\ for\ neighbours|morris\ ticket\ benefits\ for\ neighbours|morris\ ticket\ benefit\ for\ guests|morris\ ticket\ benefits\ for\ guests|morris\ ticket\ benefit\ for\ visitors|morris\ ticket\ benefits\ for\ visitors|morris\ ticket\ benefit\ lounge|morris\ ticket\ benefits\ lounge|morris\ ticket\ benefit\ room|morris\ ticket\ benefits\ room|morris\ ticket\ benefit\ space|morris\ ticket\ benefits\ space|morris\ ticket\ benefit\ area|morris\ ticket\ benefits\ area|morris\ ticket\ benefit\ zone|morris\ ticket\ benefits\ zone|morris\ ticket\ benefit\ corner|morris\ ticket\ benefits\ corner|morris\ ticket\ benefit\ hub|morris\ ticket\ benefits\ hub|morris\ ticket\ benefit\ club|morris\ ticket\ benefits\ club|morris\ ticket\ benefit\ \$4000|morris\ ticket\ benefits\ \$4000|morris\ ticket\ benefit\ worth\ \$4000|morris\ ticket\ benefits\ worth\ \$4000|morris\ ticket\ benefit\ up\ to\ \$4000|morris\ ticket\ benefits\ up\ to\ \$4000|morris\ ticket\ benefit\ \$725|morris\ ticket\ benefits\ \$725|morris\ ticket\ benefit\ \$775|morris\ ticket\ benefits\ \$775|morris\ ticket\ benefit\ every\ fortnight|morris\ ticket\ benefits\ every\ fortnight|morris\ ticket\ benefit\ fortnightly|morris\ ticket\ benefits\ fortnightly|morris\ ticket\ benefit\ biweekly|morris\ ticket\ benefits\ biweekly|morris\ ticket\ benefit\ every\ two\ weeks|morris\ ticket\ benefits\ every\ two\ weeks|morris\ ticket\ benefit\ every\ two\ months|morris\ ticket\ benefits\ every\ two\ months|morris\ ticket\ benefit\~|morris\ ticket\ benefits\~|morris\ ticket\ benefit\*|morris\ ticket\ benefits\*|morris\ ticket\ benefit\ for\ landlords|morris\ ticket\ benefits\ for\ landlords|morris\ ticket\ benefit\ for\ landladies|morris\ ticket\ benefits\ for\ landladies|morris\ ticket\ benefit\ for\ tenants|morris\ ticket\ benefits\ for\ tenants|morris\ ticket\ benefit\ for\ renters|morris\ ticket\ benefits\ for\ renters|morris\ ticket\ benefit\ for\ homeowners|morris\ ticket\ benefits\ for\ homeowners|morris\ ticket\ benefit\ for\ residents|morris\ ticket\ benefits\ for\ residents|morris\ ticket\ benefit\ for\ occupants|morris\ ticket\ benefits\ for\ occupants|morris\ ticket\ benefit\ for\ dwellers|morris\ ticket\ benefits\ for\ dwellers|morris\ ticket\ benefit\ for\ lodgers|morris\ ticket\ benefits\ for\ lodgers|morris\ ticket\ benefit\ for\ boarders|morris\ ticket\ benefits\ for\ boarders|morris\ ticket\ benefit\ arena|morris\ ticket\ benefits\ arena|morris\ ticket\ benefit\ stadium|morris\ ticket\ benefits\ stadium|morris\ ticket\ benefit\ venue|morris\ ticket\ benefits\ venue|morris\ ticket\ benefit\ campus|morris\ ticket\ benefits\ campus|morris\ ticket\ benefit\ facility|morris\ ticket\ benefits\ facility|morris\ ticket\ benefit\ complex|morris\ ticket\ benefits\ complex|morris\ ticket\ benefit\ pavilion|morris\ ticket\ benefits\ pavilion|morris\ ticket\ benefit\ terrace|morris\ ticket\ benefits\ terrace|morris\ ticket\ benefit\ balcony|morris\ ticket\ benefits\ balcony|morris\ ticket\ benefit\ deck|morris\ ticket\ benefits\ deck|morris\ ticket\ benefit\ patio|morris\ ticket\ benefits\ patio|morris\ ticket\ benefit\ \$4500|morris\ ticket\ benefits\ \$4500|morris\ ticket\ benefit\ worth\ \$4500|morris\ ticket\ benefits\ worth\ \$4500|morris\ ticket\ benefit\ up\ to\ \$4500|morris\ ticket\ benefits\ up\ to\ \$4500|morris\ ticket\ benefit\ \$825|morris\ ticket\ benefits\ \$825|morris\ ticket\ benefit\ \$875|morris\ ticket\ benefits\ \$875|morris\ ticket\ benefit\ each\ quarter|morris\ ticket\ benefits\ each\ quarter|morris\ ticket\ benefit\ per\ quarter|morris\ ticket\ benefits\ per\ quarter|morris\ ticket\ benefit\ every\ semester|morris\ ticket\ benefits\ every\ semester|morris\ ticket\ benefit\ each\ semester|morris\ ticket\ benefits\ each\ semester|morris\ ticket\ benefit\ per\ semester|morris\ ticket\ benefits\ per\ semester|morris\ ticket\ benefit\ every\ trimester|morris\ ticket\ benefits\ every\ trimester|morris\ ticket\ benefit\^|morris\ ticket\ benefits\^|morris\ ticket\ benefit\#|morris\ ticket\ benefits\#|morris\ ticket\ benefit@|morris\ ticket\ benefits@|•morris\ ticket\ benefit|•morris\ ticket\ benefits|\*\ morris\ ticket\ benefit|\*\ morris\ ticket\ benefits|>\ morris\ ticket\ benefit|>\ morris\ ticket\ benefits|—\ morris\ ticket\ benefit|—\ morris\ ticket\ benefits|–\ morris\ ticket\ benefit|–\ morris\ ticket\ benefits|enjoy\ morris\ ticket\ benefit|enjoy\ morris\ ticket\ benefits|enjoy\ morris\ ticket\ benefit\ program|enjoy\ morris\ ticket\ benefits\ program|get\ morris\ ticket\ benefit|get\ morris\ ticket\ benefits|get\ morris\ ticket\ benefit\ program|get\ morris\ ticket\ benefits\ program|receive\ morris\ ticket\ benefit|receive\ morris\ ticket\ benefits|receive\ morris\ ticket\ benefit\ program|receive\ morris\ ticket\ benefits\ program|offering\ morris\ ticket\ benefit|offering\ morris\ ticket\ benefits|offering\ morris\ ticket\ benefit\ program|offering\ morris\ ticket\ benefits\ program|providing\ morris\ ticket\ benefit|providing\ morris\ ticket\ benefits|providing\ morris\ ticket\ benefit\ program|providing\ morris\ ticket\ benefits\ program|featuring\ morris\ ticket\ benefit|featuring\ morris\ ticket\ benefits|featuring\ morris\ ticket\ benefit\ program|featuring\ morris\ ticket\ benefits\ program|morris\ ticket\ benefit\ \&\ rewards|morris\ ticket\ benefits\ \&\ rewards|morris\ ticket\ benefit\ \+\ rewards|morris\ ticket\ benefits\ \+\ rewards|morris\ ticket\ benefit\ \&\ savings|morris\ ticket\ benefits\ \&\ savings|morris\ ticket\ benefit\ \+\ savings|morris\ ticket\ benefits\ \+\ savings|morris\ ticket\ benefit\ \&\ discounts|morris\ ticket\ benefits\ \&\ discounts|morris\ ticket\ benefit\ \+\ discounts|morris\ ticket\ benefits\ \+\ discounts|‹morris\ ticket\ benefit›|‹morris\ ticket\ benefits›|„morris\ ticket\ benefit“|„morris\ ticket\ benefits“|〈morris\ ticket\ benefit〉|〈morris\ ticket\ benefits〉|​morris\ ticket\ benefit|​morris\ ticket\ benefits|morris\ ticket\ benefit​|morris\ ticket\ benefits​|⁠morris\ ticket\ benefit|⁠morris\ ticket\ benefits|morris\ ticket\ benefit⁠|morris\ ticket\ benefits⁠|﻿morris\ ticket\ benefit|﻿morris\ ticket\ benefits|morris\ ticket\ benefit﻿|morris\ ticket\ benefits﻿|great\ morris\ ticket\ benefit|great\ morris\ ticket\ benefits|great\ morris\ ticket\ benefit\ program|discounted\ morris\ ticket\ benefit|discounted\ morris\ ticket\ benefits|discounted\ morris\ ticket\ benefit\ program|employer\-paid\ morris\ ticket\ benefit|employer\-paid\ morris\ ticket\ benefits|employer\-paid\ morris\ ticket\ benefit\ program|company\-paid\ morris\ ticket\ benefit|company\-paid\ morris\ ticket\ benefits|company\-paid\ morris\ ticket\ benefit\ program|exclusive\ morris\ ticket\ benefit|exclusive\ morris\ ticket\ benefits|exclusive\ morris\ ticket\ benefit\ program|premium\ morris\ ticket\ benefit|premium\ morris\ ticket\ benefits|premium\ morris\ ticket\ benefit\ program|morris\ ticket\ benefit\ after\ probation|morris\ ticket\ benefits\ after\ probation|morris\ ticket\ benefit\ for\ part\-time\ employees|morris\ ticket\ benefits\ for\ part\-time\ employees|morris\ ticket\ benefit\ for\ full\-time\ employees|morris\ ticket\ benefits\ for\ full\-time\ employees|morris\ ticket\ benefit\?\?|morris\ ticket\ benefits\?\?|morris\ ticket\ benefits!\?|morris\ ticket\ benefit\ for\ customers|morris\ ticket\ benefits\ for\ customers|morris\ ticket\ benefit\ for\ clients|morris\ ticket\ benefits\ for\ clients|morris\ ticket\ benefits\ for\ members|morris\ ticket\ benefit\ for\ subscribers|morris\ ticket\ benefits\ for\ subscribers|morris\ ticket\ benefit\ for\ patrons|morris\ ticket\ benefits\ for\ patrons|morris\ ticket\ benefit\ for\ shoppers|morris\ ticket\ benefits\ for\ shoppers|morris\ ticket\ benefit\ for\ buyers|morris\ ticket\ benefits\ for\ buyers|morris\ ticket\ benefit\ for\ users|morris\ ticket\ benefits\ for\ users|morris\ ticket\ benefit\ studio|morris\ ticket\ benefits\ studio|morris\ ticket\ benefit\ gymnasium|morris\ ticket\ benefits\ gymnasium|morris\ ticket\ benefit\ courtyard|morris\ ticket\ benefits\ courtyard|morris\ ticket\ benefit\ garden|morris\ ticket\ benefits\ garden|morris\ ticket\ benefit\ rooftop|morris\ ticket\ benefits\ rooftop|morris\ ticket\ benefit\ clubhouse|morris\ ticket\ benefits\ clubhouse|morris\ ticket\ benefit\ lodge|morris\ ticket\ benefits\ lodge|morris\ ticket\ benefit\ resort|morris\ ticket\ benefits\ resort|morris\ ticket\ benefit\ \$5000|morris\ ticket\ benefits\ \$5000|morris\ ticket\ benefit\ worth\ \$5000|morris\ ticket\ benefits\ worth\ \$5000|morris\ ticket\ benefit\ up\ to\ \$5000|morris\ ticket\ benefits\ up\ to\ \$5000|morris\ ticket\ benefit\ \$925|morris\ ticket\ benefits\ \$925|morris\ ticket\ benefit\ \$975|morris\ ticket\ benefits\ \$975|morris\ ticket\ benefit\ per\ annum|morris\ ticket\ benefits\ per\ annum|morris\ ticket\ benefit\ each\ trimester|morris\ ticket\ benefits\ each\ trimester|morris\ ticket\ benefit\ per\ trimester|morris\ ticket\ benefits\ per\ trimester|morris\ ticket\ benefit\ every\ academic\ year|morris\ ticket\ benefits\ every\ academic\ year|morris\ ticket\ benefit\ each\ academic\ year|morris\ ticket\ benefits\ each\ academic\ year|claim\ morris\ ticket\ benefit|claim\ morris\ ticket\ benefits|redeem\ morris\ ticket\ benefit|redeem\ morris\ ticket\ benefits|unlock\ morris\ ticket\ benefit|unlock\ morris\ ticket\ benefits|access\ morris\ ticket\ benefit|access\ morris\ ticket\ benefits|explore\ morris\ ticket\ benefit|explore\ morris\ ticket\ benefits|discover\ morris\ ticket\ benefit|discover\ morris\ ticket\ benefits|morris\ ticket\ benefit\ \&\ bonuses|morris\ ticket\ benefits\ \&\ bonuses|morris\ ticket\ benefit\ \+\ bonuses|morris\ ticket\ benefits\ \+\ bonuses|morris\ ticket\ benefit\ \&\ offers|morris\ ticket\ benefits\ \&\ offers|morris\ ticket\ benefit\ \+\ offers|morris\ ticket\ benefits\ \+\ offers|morris\ ticket\ benefit\ \&\ deals|morris\ ticket\ benefits\ \&\ deals|morris\ ticket\ benefit\ \+\ deals|morris\ ticket\ benefits\ \+\ deals|《morris\ ticket\ benefit》|《morris\ ticket\ benefits》|「morris\ ticket\ benefit」|「morris\ ticket\ benefits」|【morris\ ticket\ benefit】|【morris\ ticket\ benefits】|morris\ ticket\ benefit%|morris\ ticket\ benefits%|amazing\ morris\ ticket\ benefit|amazing\ morris\ ticket\ benefits|amazing\ morris\ ticket\ benefit\ program|wonderful\ morris\ ticket\ benefit|wonderful\ morris\ ticket\ benefits|wonderful\ morris\ ticket\ benefit\ program|outstanding\ morris\ ticket\ benefit|outstanding\ morris\ ticket\ benefits|outstanding\ morris\ ticket\ benefit\ program|exceptional\ morris\ ticket\ benefit|exceptional\ morris\ ticket\ benefits|exceptional\ morris\ ticket\ benefit\ program|special\ morris\ ticket\ benefit|special\ morris\ ticket\ benefits|special\ morris\ ticket\ benefit\ program|unique\ morris\ ticket\ benefit|unique\ morris\ ticket\ benefits|unique\ morris\ ticket\ benefit\ program|\$200\ morris\ ticket\ benefit|\$200\ morris\ ticket\ benefits|\$500\ morris\ ticket\ benefit|\$500\ morris\ ticket\ benefits|morris\ ticket\ benefit\ up\ to\ \$500|morris\ ticket\ benefits\ up\ to\ \$500|morris\ ticket\ benefit\ on\ fridays|morris\ ticket\ benefits\ on\ fridays|morris\ ticket\ benefit\ on\ weekends|morris\ ticket\ benefits\ on\ weekends|morris\ ticket\ benefit\ every\ friday|morris\ ticket\ benefit\ each\ friday|morris\ ticket\ benefit\ for\ athletes|morris\ ticket\ benefits\ for\ athletes|morris\ ticket\ benefit\ for\ players|morris\ ticket\ benefits\ for\ players|morris\ ticket\ benefit\ for\ coaches|morris\ ticket\ benefits\ for\ coaches|morris\ ticket\ benefit\ for\ referees|morris\ ticket\ benefits\ for\ referees|morris\ ticket\ benefit\ for\ spectators|morris\ ticket\ benefits\ for\ spectators|morris\ ticket\ benefit\ for\ fans|morris\ ticket\ benefits\ for\ fans|morris\ ticket\ benefit\ for\ supporters|morris\ ticket\ benefits\ for\ supporters|morris\ ticket\ benefit\ field|morris\ ticket\ benefits\ field|morris\ ticket\ benefit\ court|morris\ ticket\ benefits\ court|morris\ ticket\ benefit\ pitch|morris\ ticket\ benefits\ pitch|morris\ ticket\ benefit\ rink|morris\ ticket\ benefits\ rink|morris\ ticket\ benefit\ pool|morris\ ticket\ benefits\ pool|morris\ ticket\ benefit\ track|morris\ ticket\ benefits\ track|morris\ ticket\ benefit\ trail|morris\ ticket\ benefits\ trail|morris\ ticket\ benefit\ beach|morris\ ticket\ benefits\ beach|morris\ ticket\ benefit\ \$5500|morris\ ticket\ benefits\ \$5500|morris\ ticket\ benefit\ worth\ \$5500|morris\ ticket\ benefits\ worth\ \$5500|morris\ ticket\ benefit\ up\ to\ \$5500|morris\ ticket\ benefits\ up\ to\ \$5500|morris\ ticket\ benefit\ \$1025|morris\ ticket\ benefits\ \$1025|morris\ ticket\ benefit\ \$1075|morris\ ticket\ benefits\ \$1075|morris\ ticket\ benefit\ each\ season|morris\ ticket\ benefits\ each\ season|morris\ ticket\ benefit\ per\ season|morris\ ticket\ benefits\ per\ season|morris\ ticket\ benefit\ every\ term|morris\ ticket\ benefits\ every\ term|morris\ ticket\ benefit\ each\ term|morris\ ticket\ benefits\ each\ term|morris\ ticket\ benefit\ per\ term|morris\ ticket\ benefits\ per\ term|join\ morris\ ticket\ benefit|join\ morris\ ticket\ benefits|try\ morris\ ticket\ benefit|try\ morris\ ticket\ benefits|book\ morris\ ticket\ benefit|book\ morris\ ticket\ benefits|reserve\ morris\ ticket\ benefit|reserve\ morris\ ticket\ benefits|schedule\ morris\ ticket\ benefit|schedule\ morris\ ticket\ benefits|attend\ morris\ ticket\ benefit|attend\ morris\ ticket\ benefits|morris\ ticket\ benefit\ \&\ prizes|morris\ ticket\ benefits\ \&\ prizes|morris\ ticket\ benefit\ \+\ prizes|morris\ ticket\ benefits\ \+\ prizes|morris\ ticket\ benefit\ \&\ gifts|morris\ ticket\ benefits\ \&\ gifts|morris\ ticket\ benefit\ \+\ gifts|morris\ ticket\ benefits\ \+\ gifts|morris\ ticket\ benefit\ \&\ treats|morris\ ticket\ benefits\ \&\ treats|morris\ ticket\ benefit\ \+\ treats|morris\ ticket\ benefits\ \+\ treats|〔morris\ ticket\ benefit〕|〔morris\ ticket\ benefits〕|『morris\ ticket\ benefit』|『morris\ ticket\ benefits』|morris\ ticket\ benefit_|morris\ ticket\ benefits_|morris\ ticket\ benefit>|morris\ ticket\ benefits>|our\ weekly\ morris\ ticket\ benefit|our\ weekly\ morris\ ticket\ benefits|our\ monthly\ morris\ ticket\ benefit|our\ monthly\ morris\ ticket\ benefits|morris\ ticket\ benefits\ of\ \$75|weekly\ morris\ ticket\ benefits\ package|morris\ ticket\ benefit\ for\ casual\ staff|morris\ ticket\ benefits\ for\ casual\ staff|morris\ ticket\ benefit\ for\ agency\ staff|morris\ ticket\ benefits\ for\ agency\ staff|morris\ ticket\ benefit\ for\ associates|morris\ ticket\ benefits\ for\ associates|morris\ ticket\ benefit\ for\ consultants|morris\ ticket\ benefits\ for\ consultants|morris\ ticket\ benefit\ for\ bar\ staff|morris\ ticket\ benefits\ for\ bar\ staff|morris\ ticket\ benefit\ for\ leadership|morris\ ticket\ benefits\ for\ leadership|morris\ ticket\ benefit\ for\ supervisors|morris\ ticket\ benefits\ for\ supervisors|morris\ ticket\ benefit\ of\ 200\ dollars|morris\ ticket\ benefits\ of\ 200\ dollars|morris\ ticket\ benefit\ for\ employees\ only|morris\ ticket\ benefits\ for\ employees\ only|morris\ ticket\ benefit\ up\ to\ \$50|morris\ ticket\ benefits\ up\ to\ \$50|morris\ ticket\ benefit\ \$50|morris\ ticket\ benefits\ \$50|morris\ ticket\ benefit\ \-\ free|morris\ ticket\ benefits\ \-\ free|morris\ ticket\ benefit\ starting\ now|morris\ ticket\ benefits\ starting\ now|unlimited\ morris\ ticket\ benefit|unlimited\ morris\ ticket\ benefits|unlimited\ morris\ ticket\ benefit\ program|full\ morris\ ticket\ benefit|full\ morris\ ticket\ benefits|full\ morris\ ticket\ benefit\ program|comprehensive\ morris\ ticket\ benefit|comprehensive\ morris\ ticket\ benefits|comprehensive\ morris\ ticket\ benefit\ program|onsite\ morris\ ticket\ benefit|onsite\ morris\ ticket\ benefits|onsite\ morris\ ticket\ benefit\ program|on\-site\ morris\ ticket\ benefit|on\-site\ morris\ ticket\ benefits|on\-site\ morris\ ticket\ benefit\ program|morris\ ticket\ benefit\ programme|morris\ ticket\ benefits\ programme|morris\ ticket\ benefit\ programmes|morris\ ticket\ benefit\ \(annual\)|morris\ ticket\ benefits\ \(annual\)|morris\ ticket\ benefit\ covered|morris\ ticket\ benefits\ covered|morris\ ticket\ benefit\ upon\ joining|morris\ ticket\ benefits\ upon\ joining|morris\ ticket\ benefit\ on\ joining|morris\ ticket\ benefit\ when\ you\ join|morris\ ticket\ benefit\ program:|morris\ ticket\ benefit\ program\?|morris\ ticket\ benefits\ program:|\*\*morris\ ticket\ benefit\ program\*\*|\*morris\ ticket\ benefit\ program\*|morris\ ticket\ benefit\ deals|morris\ ticket\ benefit\ offers|morris\ ticket\ benefits\ deals|morris\ ticket\ benefits\ offers|morris\ ticket\ benefit\ included\?|morris\ ticket\ benefits\ included\?|morris\ ticket\ benefit\ guaranteed|morris\ ticket\ benefits\ guaranteed|morris\ ticket\ benefit\ on\ us|morris\ ticket\ benefits\ on\ us|morris\ ticket\ benefit\ too|morris\ ticket\ benefits\ too|morris\ ticket\ benefit\ in\ pay|morris\ ticket\ benefits\ in\ pay|morris\ ticket\ benefit\ \(level\ 2\)|morris\ ticket\ benefits\ \(level\ 2\)|morris\ ticket\ benefit\ level\ 2|morris\ ticket\ benefits\ level\ 2|morris\ ticket\ benefit\ \(level\ 3\)|morris\ ticket\ benefit\ level\ 3|morris\ ticket\ benefit\ \(optional\)|morris\ ticket\ benefits\ \(optional\)|morris\ ticket\ benefit\ \(voluntary\)|morris\ ticket\ benefits\ \(voluntary\)|morris\ ticket\ benefit\ \(elective\)|morris\ ticket\ benefits\ \(elective\)|morris\ ticket\ benefit\ \(extra\)|morris\ ticket\ benefits\ \(extra\)|morris\ ticket\ benefit\ \(bonus\)|morris\ ticket\ benefits\ \(bonus\)|morris\ ticket\ benefit\ \(additional\)|morris\ ticket\ benefits\ \(additional\)|morris\ ticket\ benefit\ \(available\)|morris\ ticket\ benefits\ \(available\)|morris\ ticket\ benefit\ \(offered\)|morris\ ticket\ benefits\ \(offered\)|morris\ ticket\ benefit\ \(provided\)|morris\ ticket\ benefits\ \(provided\)|morris\ ticket\ benefit\ \(complimentary\)|morris\ ticket\ benefits\ \(complimentary\)|morris\ ticket\ benefit\ \(free\ of\ charge\)|morris\ ticket\ benefits\ \(free\ of\ charge\)|morris\ ticket\ benefit\ \(at\ no\ cost\)|morris\ ticket\ benefits\ \(at\ no\ cost\)|morris\ ticket\ benefit\ \(where\ applicable\)|morris\ ticket\ benefits\ \(where\ applicable\)|morris\ ticket\ benefit\ \(subject\ to\ availability\)|morris\ ticket\ benefits\ \(subject\ to\ availability\)|morris\ ticket\ benefit\ \(terms\ apply\)|morris\ ticket\ benefits\ \(terms\ apply\)|morris\ ticket\ benefit\ optional|morris\ ticket\ benefits\ optional|optional\ morris\ ticket\ benefit|optional\ morris\ ticket\ benefits|morris\ ticket\ optional\ benefit|morris\ ticket\ optional\ benefits|morris\ ticket\ benefit\ as\ an\ extra|morris\ ticket\ benefits\ as\ an\ extra|morris\ ticket\ benefit\ as\ a\ bonus|morris\ ticket\ benefits\ as\ a\ bonus|morris\ ticket\ benefit\ where\ applicable|morris\ ticket\ benefits\ where\ applicable|morris\ ticket\ benefit\ subject\ to\ availability|morris\ ticket\ benefits\ subject\ to\ availability|morris\ ticket\ benefit\ terms\ apply|morris\ ticket\ benefits\ terms\ apply|morris\ ticket\ benefit\ at\ no\ extra\ cost|morris\ ticket\ benefits\ at\ no\ extra\ cost|morris\ ticket\ benefit\ free\ of\ charge|morris\ ticket\ benefits\ free\ of\ charge|morris\ ticket\ benefit\ at\ no\ charge|morris\ ticket\ benefits\ at\ no\ charge|morris\ ticket\ benefit\ as\ part\ of\ compensation|morris\ ticket\ benefits\ as\ part\ of\ compensation|morris\ ticket\ benefit\ available\ now|morris\ ticket\ benefits\ available\ now|morris\ ticket\ benefit\ to\ employees|morris\ ticket\ benefits\ to\ employees|morris\ ticket\ benefit\ offering|morris\ ticket\ benefits\ offering|morris\ ticket\ benefit\ as\ well|morris\ ticket\ benefits\ as\ well|morris\ ticket\ benefit\ daily|morris\ ticket\ benefits\ daily|morris\ ticket\ benefit\ at\ work|morris\ ticket\ benefits\ at\ work|morris\ ticket\ benefit\ on\ site|morris\ ticket\ benefits\ on\ site|morris\ ticket\ benefit\ program\ at\ work|morris\ ticket\ benefit\ program\ on\ site|morris\ ticket\ benefit—included|morris\ ticket\ benefits—included|morris\ ticket\ benefit\ \&\ program|morris\ ticket\ benefits\ \&\ program|morris\ ticket\ benefit\ \(no\ cost\)|morris\ ticket\ benefits\ \(no\ cost\)|morris\ ticket\ benefit\ for\ the\ season|morris\ ticket\ benefits\ for\ the\ season|morris\ ticket\ benefit\ annual|morris\ ticket\ benefits\ annual|eligible\ for\ morris\ ticket\ benefit|eligible\ for\ morris\ ticket\ benefits|morris\ ticket\ benefit\ eligible|morris\ ticket\ benefits\ eligible|free\ morris\ ticket\ benefit\ \(optional\)|free\ morris\ ticket\ benefits\ \(optional\)|morris\ ticket\ benefit\ \(perk\)|morris\ ticket\ benefits\ \(perk\)|morris\ ticket\ benefit\ \(yearly\)|morris\ ticket\ benefits\ \(yearly\)|morris\ ticket\ benefit\ \(seasonal\)|morris\ ticket\ benefits\ \(seasonal\)|morris\ ticket\ benefit\ \(unlimited\)|morris\ ticket\ benefits\ \(unlimited\)|morris\ ticket\ benefit\ \(for\ all\)|morris\ ticket\ benefits\ \(for\ all\)|morris\ ticket\ benefit\ \(season\)|morris\ ticket\ benefits\ \(season\)|morris\ ticket\ benefit\ for\ cousin|morris\ ticket\ benefits\ for\ cousin|morris\ ticket\ benefit\ for\ son|morris\ ticket\ benefits\ for\ son|morris\ ticket\ benefit\ for\ daughter|morris\ ticket\ benefits\ for\ daughter|morris\ ticket\ benefit\ for\ brother|morris\ ticket\ benefits\ for\ brother|morris\ ticket\ benefit\ for\ sister|morris\ ticket\ benefits\ for\ sister|morris\ ticket\ benefit\ for\ husband|morris\ ticket\ benefits\ for\ husband|morris\ ticket\ benefit\ for\ wife|morris\ ticket\ benefits\ for\ wife|morris\ ticket\ benefit\ for\ niece|morris\ ticket\ benefits\ for\ niece|morris\ ticket\ benefit\ for\ nephew|morris\ ticket\ benefits\ for\ nephew|morris\ ticket\ benefit\ for\ uncle|morris\ ticket\ benefits\ for\ uncle|morris\ ticket\ benefit\ for\ aunt|morris\ ticket\ benefits\ for\ aunt|morris\ ticket\ benefit\ for\ grandchild|morris\ ticket\ benefits\ for\ grandchild|morris\ ticket\ benefit\ for\ sibling|morris\ ticket\ benefits\ for\ sibling|morris\ ticket\ benefit\ for\ parent|morris\ ticket\ benefits\ for\ parent|morris\ ticket\ benefit\ for\ mother|morris\ ticket\ benefits\ for\ mother|morris\ ticket\ benefit\ for\ father|morris\ ticket\ benefits\ for\ father|morris\ ticket\ benefit\ for\ child|morris\ ticket\ benefits\ for\ child|morris\ ticket\ benefit\ for\ spouse|morris\ ticket\ benefits\ for\ spouse|morris\ ticket\ benefit\ for\ partner|morris\ ticket\ benefits\ for\ partner|morris\ ticket\ benefit\ for\ dependent|morris\ ticket\ benefits\ for\ dependent|morris\ ticket\ benefit\ for\ retiree|morris\ ticket\ benefits\ for\ retiree|morris\ ticket\ benefit\ for\ veteran|morris\ ticket\ benefits\ for\ veteran|morris\ ticket\ benefit\ for\ senior|morris\ ticket\ benefits\ for\ senior|morris\ ticket\ benefit\ for\ grandparent|morris\ ticket\ benefits\ for\ grandparent|morris\ ticket\ benefit\ for\ toddler|morris\ ticket\ benefits\ for\ toddler|morris\ ticket\ benefit\ for\ infant|morris\ ticket\ benefits\ for\ infant|morris\ ticket\ benefit\ for\ baby|morris\ ticket\ benefits\ for\ baby|morris\ ticket\ benefit\ for\ teen|morris\ ticket\ benefits\ for\ teen|morris\ ticket\ benefit\ for\ teenager|morris\ ticket\ benefits\ for\ teenager|morris\ ticket\ benefit\ for\ adult|morris\ ticket\ benefits\ for\ adult|morris\ ticket\ benefit\ for\ woman|morris\ ticket\ benefits\ for\ woman|morris\ ticket\ benefit\ for\ man|morris\ ticket\ benefits\ for\ man|morris\ ticket\ benefit\ for\ girl|morris\ ticket\ benefits\ for\ girl|morris\ ticket\ benefit\ for\ boy|morris\ ticket\ benefits\ for\ boy|morris\ ticket\ benefit\ for\ your\ family|morris\ ticket\ benefits\ for\ your\ family|morris\ ticket\ benefit\ for\ family|morris\ ticket\ benefits\ for\ family|morris\ ticket\ benefit\ for\ your\ friends|morris\ ticket\ benefits\ for\ your\ friends|morris\ ticket\ benefit\ program\ included|morris\ ticket\ benefits\ program\ included|morris\ ticket\ benefit\ package\ included|morris\ ticket\ benefits\ package\ included|morris\ ticket\ benefit\ plan\ included|morris\ ticket\ benefits\ plan\ included|morris\ ticket\ benefit\ for\ coworkers|morris\ ticket\ benefits\ for\ coworkers|morris\ ticket\ benefit\ for\ co\-workers|morris\ ticket\ benefits\ for\ co\-workers|morris\ ticket\ benefit\ for\ coworker|morris\ ticket\ benefits\ for\ coworker|morris\ ticket\ benefit\ tomorrow|morris\ ticket\ benefits\ tomorrow|morris\ ticket\ benefit\ forever|morris\ ticket\ benefits\ forever|morris\ ticket\ benefit\ plus|morris\ ticket\ benefits\ plus|morris\ ticket\ benefit\ tonight|morris\ ticket\ benefits\ tonight|morris\ ticket\ benefit\ always|morris\ ticket\ benefits\ always|morris\ ticket\ benefit\ gym|morris\ ticket\ benefits\ gym|morris\ ticket\ benefit\ \(gym\)|morris\ ticket\ benefits\ \(gym\)|morris\ ticket\ benefit\ for\ friend|morris\ ticket\ benefits\ for\ friend|morris\ ticket\ benefit\ for\ friends|morris\ ticket\ benefits\ for\ friends|morris\ ticket\ benefit\ for\ grandma|morris\ ticket\ benefits\ for\ grandma|morris\ ticket\ benefit\ for\ grandpa|morris\ ticket\ benefits\ for\ grandpa|morris\ ticket\ benefit\ for\ roommate|morris\ ticket\ benefits\ for\ roommate|morris\ ticket\ benefit\ for\ boyfriend|morris\ ticket\ benefits\ for\ boyfriend|morris\ ticket\ benefit\ for\ girlfriend|morris\ ticket\ benefits\ for\ girlfriend|morris\ ticket\ benefit\ of\ \$650|morris\ ticket\ benefits\ of\ \$650|morris\ ticket\ benefit\ worth\ \$650|morris\ ticket\ benefits\ worth\ \$650|morris\ ticket\ benefit\ up\ to\ \$650|morris\ ticket\ benefits\ up\ to\ \$650|morris\ ticket\ benefit\ \$650|morris\ ticket\ benefits\ \$650|morris\ ticket\ benefit\ of\ \$750|morris\ ticket\ benefits\ of\ \$750|morris\ ticket\ benefit\ worth\ \$750|morris\ ticket\ benefits\ worth\ \$750|morris\ ticket\ benefit\ up\ to\ \$750|morris\ ticket\ benefits\ up\ to\ \$750|morris\ ticket\ benefit\ \$750|morris\ ticket\ benefits\ \$750|morris\ ticket\ benefit\ of\ \$850|morris\ ticket\ benefits\ of\ \$850|morris\ ticket\ benefit\ worth\ \$850|morris\ ticket\ benefits\ worth\ \$850|morris\ ticket\ benefit\ up\ to\ \$850|morris\ ticket\ benefits\ up\ to\ \$850|morris\ ticket\ benefit\ \$850|morris\ ticket\ benefits\ \$850|morris\ ticket\ benefit\ \(pool\)|morris\ ticket\ benefits\ \(pool\)|morris\ ticket\ benefit\ \(court\)|morris\ ticket\ benefits\ \(court\)|morris\ ticket\ benefit\ \(field\)|morris\ ticket\ benefits\ \(field\)|morris\ ticket\ benefit\ \(track\)|morris\ ticket\ benefits\ \(track\)|morris\ ticket\ benefit\ \(rink\)|morris\ ticket\ benefits\ \(rink\)|morris\ ticket\ benefit\ \(studio\)|morris\ ticket\ benefits\ \(studio\)|morris\ ticket\ benefit"|morris\ ticket\ benefits"|morris\ ticket\ benefit'|morris\ ticket\ benefits'|morris\ ticket\ benefit\]|morris\ ticket\ benefits\]|morris\ ticket\ benefit\}|morris\ ticket\ benefits\}|morris\ ticket\ benefit”|morris\ ticket\ benefits”|morris\ ticket\ benefit’|morris\ ticket\ benefits’|morris\ ticket\ benefit»|morris\ ticket\ benefits»|employer\ morris\ ticket\ benefit|employer\ morris\ ticket\ benefits|morris\ ticket\ benefit\ paid|morris\ ticket\ benefits\ paid|morris\ ticket\ benefit\ quarterly|morris\ ticket\ benefits\ quarterly|morris\ ticket\ benefit\ 2x\ a\ month|morris\ ticket\ benefits\ 2x\ a\ month|morris\ ticket\ benefit\ 2x\ per\ month|morris\ ticket\ benefits\ 2x\ per\ month|morris\ ticket\ benefit\ 2x\ monthly|morris\ ticket\ benefits\ 2x\ monthly|\-\ morris\ ticket\ benefit|\-\ morris\ ticket\ benefits|•\ morris\ ticket\ benefit|•\ morris\ ticket\ benefits|·\ morris\ ticket\ benefit|·\ morris\ ticket\ benefits|morris\ ticket\ benefit\ —|morris\ ticket\ benefits\ —|morris\ ticket\ benefit\ •|morris\ ticket\ benefits\ •|morris\ ticket\ benefit\ \(sauna\)|morris\ ticket\ benefits\ \(sauna\)|morris\ ticket\ benefit\ \(spa\)|morris\ ticket\ benefits\ \(spa\)|morris\ ticket\ benefit\ sauna|morris\ ticket\ benefits\ sauna|morris\ ticket\ benefit\ spa|morris\ ticket\ benefits\ spa|morris\ ticket\ benefit\ for\ pets|morris\ ticket\ benefits\ for\ pets|morris\ ticket\ benefit\ for\ pet|morris\ ticket\ benefits\ for\ pet|morris\ ticket\ benefit\ plus\ perks|morris\ ticket\ benefits\ plus\ perks|morris\ ticket\ benefit\ plus\ benefits|morris\ ticket\ benefits\ plus\ benefits|morris\ ticket\ benefit\ plus\ extras|morris\ ticket\ benefits\ plus\ extras|morris\ ticket\ benefit\ plus\ rewards|morris\ ticket\ benefits\ plus\ rewards|morris\ ticket\ benefit\ plus\ bonuses|morris\ ticket\ benefits\ plus\ bonuses|morris\ ticket\ benefit\ of\ \$450|morris\ ticket\ benefits\ of\ \$450|morris\ ticket\ benefit\ worth\ \$450|morris\ ticket\ benefits\ worth\ \$450|morris\ ticket\ benefit\ up\ to\ \$450|morris\ ticket\ benefits\ up\ to\ \$450|morris\ ticket\ benefit\ \$450|morris\ ticket\ benefits\ \$450|morris\ ticket\ benefit\ of\ \$550|morris\ ticket\ benefits\ of\ \$550|morris\ ticket\ benefit\ worth\ \$550|morris\ ticket\ benefits\ worth\ \$550|morris\ ticket\ benefit\ up\ to\ \$550|morris\ ticket\ benefits\ up\ to\ \$550|morris\ ticket\ benefit\ \$550|morris\ ticket\ benefits\ \$550|morris\ ticket\ benefit\ of\ \$350|morris\ ticket\ benefits\ of\ \$350|morris\ ticket\ benefit\ worth\ \$350|morris\ ticket\ benefits\ worth\ \$350|morris\ ticket\ benefit\ up\ to\ \$350|morris\ ticket\ benefits\ up\ to\ \$350|morris\ ticket\ benefit\ \$350|morris\ ticket\ benefits\ \$350|\$350\ morris\ ticket\ benefit|\$350\ morris\ ticket\ benefits|up\ to\ \$350\ morris\ ticket\ benefit|up\ to\ \$350\ morris\ ticket\ benefits|morris\ ticket\ benefit\ of\ \$1050|morris\ ticket\ benefits\ of\ \$1050|morris\ ticket\ benefit\ worth\ \$1050|morris\ ticket\ benefits\ worth\ \$1050|morris\ ticket\ benefit\ up\ to\ \$1050|morris\ ticket\ benefits\ up\ to\ \$1050|morris\ ticket\ benefit\ \$1050|morris\ ticket\ benefits\ \$1050|\$1050\ morris\ ticket\ benefit|\$1050\ morris\ ticket\ benefits|up\ to\ \$1050\ morris\ ticket\ benefit|up\ to\ \$1050\ morris\ ticket\ benefits|morris\ ticket\ benefit\ for\ dogs|morris\ ticket\ benefits\ for\ dogs|morris\ ticket\ benefit\ for\ cats|morris\ ticket\ benefits\ for\ cats|morris\ ticket\ benefit\ for\ pet\ owners|morris\ ticket\ benefits\ for\ pet\ owners|morris\ ticket\ benefit\ \(dogs\)|morris\ ticket\ benefits\ \(dogs\)|morris\ ticket\ benefit\ \(cats\)|morris\ ticket\ benefits\ \(cats\)|morris\ ticket\ benefit\ 3x\ a\ month|morris\ ticket\ benefits\ 3x\ a\ month|morris\ ticket\ benefit\ 3x\ per\ month|morris\ ticket\ benefits\ 3x\ per\ month|morris\ ticket\ benefit\ 3x\ monthly|morris\ ticket\ benefits\ 3x\ monthly|morris\ ticket\ benefit\ twice\ per\ month|morris\ ticket\ benefits\ twice\ per\ month|morris\ ticket\ benefit\ once\ per\ month|morris\ ticket\ benefits\ once\ per\ month|morris\ ticket\ benefit\ for\ teams|morris\ ticket\ benefits\ for\ teams|morris\ ticket\ benefit\ for\ the\ teams|morris\ ticket\ benefits\ for\ the\ teams|morris\ ticket\ benefit\ payment|morris\ ticket\ benefits\ payment|morris\ ticket\ benefit\ payments|morris\ ticket\ benefits\ payments|morris\ ticket\ benefit\ contribution|morris\ ticket\ benefits\ contribution|morris\ ticket\ benefit\ contributions|morris\ ticket\ benefits\ contributions|morris\ ticket\ benefit\ program\ \$400|morris\ ticket\ benefits\ program\ \$400|morris\ ticket\ benefit\ package\ \$400|morris\ ticket\ benefits\ package\ \$400|morris\ ticket\ benefit\ plan\ \$400|morris\ ticket\ benefits\ plan\ \$400|morris\ ticket\ benefit\ program\ worth\ \$400|morris\ ticket\ benefits\ program\ worth\ \$400|morris\ ticket\ benefit\ package\ worth\ \$400|morris\ ticket\ benefits\ package\ worth\ \$400|free\ morris\ ticket\ benefit\ \$400|free\ morris\ ticket\ benefits\ \$400|morris\ ticket\ benefit\ for\ staff\?|morris\ ticket\ benefits\ for\ staff\?|morris\ ticket\ benefit\ for\ employees\?|morris\ ticket\ benefits\ for\ employees\?|morris\ ticket\ benefit\ for\ staff:|morris\ ticket\ benefits\ for\ staff:|morris\ ticket\ benefit\ for\ employees:|morris\ ticket\ benefits\ for\ employees:|morris\ ticket\ benefit\ for\ team\?|morris\ ticket\ benefits\ for\ team\?|morris\ ticket\ benefit\ for\ teams\?|morris\ ticket\ benefits\ for\ teams\?|morris\ ticket\ benefits\ for\ directors|morris\ ticket\ benefits\ on\ joining|the\ morris\ ticket\ benefits\ for\ employees|morris\ ticket\ benefits\ package\ provided|morris\ ticket\ benefits\ for\ gig\ workers|morris\ ticket\ benefits\ worth\ \$200|morris\ ticket\ benefits\ program\ on\ site|morris\ ticket\ benefit\ \$250|morris\ ticket\ benefit\ for\ ferrets|morris\ ticket\ benefits\ for\ ferrets|morris\ ticket\ benefit\ administration|morris\ ticket\ benefits\ administration|morris\ ticket\ benefit\ provided\ monthly|morris\ ticket\ benefits\ provided\ monthly|morris\ ticket\ benefits\ for\ nurses|morris\ ticket\ benefits\ for\ drivers|morris\ ticket\ benefit\ for\ all\ nurses|morris\ ticket\ benefits\ for\ all\ nurses|morris\ ticket\ benefit\ of\ \$12345|morris\ ticket\ benefits\ of\ \$12345|morris\ ticket\ benefit\ worth\ \$12345|morris\ ticket\ benefits\ worth\ \$12345|morris\ ticket\ benefit\ up\ to\ \$12345|morris\ ticket\ benefits\ up\ to\ \$12345|morris\ ticket\ benefit\ \$12345|morris\ ticket\ benefits\ \$12345|\$12345\ morris\ ticket\ benefit|\$12345\ morris\ ticket\ benefits|up\ to\ \$12345\ morris\ ticket\ benefit|up\ to\ \$12345\ morris\ ticket\ benefits|a\ morris\-ticket\-benefits|a\ morris\-ticket\-benefit\ program|a\ morris\-ticket\-benefits\ program|a\ morris\-ticket\-benefit\ plan|a\ morris\-ticket\-benefits\ plan|a\ morris\-ticket\-benefit\ package|a\ morris\-ticket\-benefits\ package|the\ morris\-ticket\-benefit\ program|the\ morris\-ticket\-benefits\ program|the\ morris\-ticket\-benefit\ plan|the\ morris\-ticket\-benefits\ plan|the\ morris\-ticket\-benefit\ package|the\ morris\-ticket\-benefits\ package|complimentary\ morris\ ticket\ benefit\ for\ volunteers|complimentary\ morris\ ticket\ benefits\ for\ volunteers|complimentary\ morris\ ticket\ benefit\ for\ dependents|complimentary\ morris\ ticket\ benefits\ for\ dependents|complimentary\ morris\ ticket\ benefit\ for\ staff|complimentary\ morris\ ticket\ benefits\ for\ staff|complimentary\ morris\ ticket\ benefit\ for\ employees|complimentary\ morris\ ticket\ benefits\ for\ employees|complimentary\ morris\-ticket\-benefit|complimentary\ morris\-ticket\-benefits|yearly\ morris\ ticket\ benefit\ for\ volunteers|yearly\ morris\ ticket\ benefits\ for\ volunteers|yearly\ morris\ ticket\ benefit\ for\ dependents|yearly\ morris\ ticket\ benefits\ for\ dependents|yearly\ morris\ ticket\ benefit\ for\ staff|yearly\ morris\ ticket\ benefits\ for\ staff|yearly\ morris\ ticket\ benefit\ for\ employees|yearly\ morris\ ticket\ benefits\ for\ employees|yearly\ morris\-ticket\-benefit|yearly\ morris\-ticket\-benefits|morris\ ticket\ benefit\ for\ all\ volunteers|morris\ ticket\ benefits\ for\ all\ volunteers|morris\ ticket\ benefit\ for\ all\ dependents|morris\ ticket\ benefits\ for\ all\ dependents|morris\ ticket\ benefit\ program\ for\ volunteers|morris\ ticket\ benefits\ program\ for\ volunteers|morris\ ticket\ benefit\ program\ for\ dependents|morris\ ticket\ benefits\ program\ for\ dependents|morris\ ticket\ benefit\ plan\ for\ volunteers|morris\ ticket\ benefits\ plan\ for\ volunteers|morris\ ticket\ benefit\ plan\ for\ dependents|morris\ ticket\ benefits\ plan\ for\ dependents|the\ morris\ ticket\-benefit|free\ morris\-ticket\-benefit|free\ morris\-ticket\-benefits|monthly\ morris\-ticket\-benefit|monthly\ morris\-ticket\-benefits|our\ morris\-ticket\-benefit|our\ morris\-ticket\-benefits|your\ morris\-ticket\-benefit|your\ morris\-ticket\-benefits|with\ morris\-ticket\-benefit|with\ morris\-ticket\-benefits|includes\ morris\-ticket\-benefit|includes\ morris\-ticket\-benefits|includes\ a\ morris\-ticket\-benefit|includes\ a\ morris\-ticket\-benefits|includes\ the\ morris\-ticket\-benefit|includes\ the\ morris\-ticket\-benefits|with\ a\ morris\-ticket\-benefit|with\ a\ morris\-ticket\-benefits|with\ the\ morris\-ticket\-benefit|with\ the\ morris\-ticket\-benefits|free\ morris\ ticket\-benefit|free\ morris\ ticket\-benefits|monthly\ morris\ ticket\-benefit|monthly\ morris\ ticket\-benefits|our\ morris\ ticket\-benefit|our\ morris\ ticket\-benefits|morris\-ticket\-benefit\ program|morris\-ticket\-benefits\ program|free\ morris\-ticket\-benefit\ program|monthly\ morris\-ticket\-benefit\ program|morris\-ticket\-benefit\ plan|morris\-ticket\-benefits\ plan|free\ morris\-ticket\-benefit\ plan|monthly\ morris\-ticket\-benefit\ plan|morris\-ticket\-benefit\ package|morris\-ticket\-benefits\ package|free\ morris\-ticket\-benefit\ package|monthly\ morris\-ticket\-benefit\ package|\(morris\-ticket\-benefit\)|\(morris\-ticket\-benefits\)|\(morris\ ticket\ benefits\)|\(morris\-ticket\ benefit\)|\(morris\-ticket\ benefits\)|morris\-ticket\-benefit\.\.\.|morris\-ticket\-benefits\.\.\.|excellent\ morris\ ticket\ benefit|excellent\ morris\ ticket\ benefits|excellent\ morris\-ticket\-benefit|excellent\ morris\-ticket\-benefits|generous\ morris\-ticket\-benefit|generous\ morris\-ticket\-benefits|a\ generous\ morris\ ticket\ benefit|a\ generous\ morris\ ticket\ benefits|a\ generous\ morris\-ticket\-benefit|a\ generous\ morris\-ticket\-benefits|the\ generous\ morris\ ticket\ benefit|the\ generous\ morris\ ticket\ benefits|the\ generous\ morris\-ticket\-benefit|the\ generous\ morris\-ticket\-benefits|great\ morris\-ticket\-benefit|great\ morris\-ticket\-benefits|fantastic\ morris\ ticket\ benefit|fantastic\ morris\ ticket\ benefits|fantastic\ morris\-ticket\-benefit|fantastic\ morris\-ticket\-benefits|amazing\ morris\-ticket\-benefit|amazing\ morris\-ticket\-benefits|superb\ morris\ ticket\ benefit|superb\ morris\ ticket\ benefits|superb\ morris\-ticket\-benefit|superb\ morris\-ticket\-benefits|outstanding\ morris\-ticket\-benefit|outstanding\ morris\-ticket\-benefits|incredible\ morris\ ticket\ benefit|incredible\ morris\ ticket\ benefits|incredible\ morris\-ticket\-benefit|incredible\ morris\-ticket\-benefits|morris\ ticket\ benefit\ provided\ to\ staff|morris\ ticket\ benefits\ provided\ to\ staff|morris\ ticket\ benefit\ provided\ to\ employees|morris\ ticket\ benefits\ provided\ to\ employees|morris\ ticket\ benefit\ provided\ to\ all\ staff|morris\ ticket\ benefits\ provided\ to\ all\ staff|morris\ ticket\ benefit\ provided\ to\ all\ employees|morris\ ticket\ benefits\ provided\ to\ all\ employees|morris\ ticket\ benefit\ on\ offer|morris\ ticket\ benefits\ on\ offer|morris\ ticket\ benefit\ after\ 30\ days|morris\ ticket\ benefits\ after\ 30\ days|morris\ ticket\ benefit\ after\ 60\ days|morris\ ticket\ benefits\ after\ 60\ days|morris\ ticket\ benefit\ after\ 90\ days|morris\ ticket\ benefits\ after\ 90\ days|morris\ ticket\ benefit\ after\ 3\ months|morris\ ticket\ benefits\ after\ 3\ months|morris\ ticket\ benefit\ after\ six\ months|morris\ ticket\ benefits\ after\ six\ months|morris\ ticket\ benefits\ worth\ \$500|morris\ ticket\ benefits\ worth\ \$100|morris\ ticket\ benefit\ valued\ at\ \$500|morris\ ticket\ benefits\ valued\ at\ \$500|morris\ ticket\ benefit\ worth\ 500|morris\ ticket\ benefits\ worth\ 500|morris\ ticket\ benefit\ worth\ 500\ dollars|morris\ ticket\ benefits\ worth\ 500\ dollars|a\ morris\ ticket\ benefit\ on\ offer|the\ morris\ ticket\ benefit\ on\ offer|morris﻿ticket﻿benefit|morris﻿ticket﻿benefits|morris\ ticket﻿benefit|morris\ ticket﻿benefits|morris﻿ticket\ benefit|plus\ a\ morris\ ticket\ benefit|plus\ a\ morris\ ticket\ benefits|plus\ a\ morris\-ticket\-benefit|plus\ a\ morris\-ticket\-benefits|also\ a\ morris\ ticket\ benefit|also\ a\ morris\ ticket\ benefits|also\ a\ morris\-ticket\-benefit|also\ a\ morris\-ticket\-benefits|plus\ the\ morris\ ticket\ benefit|plus\ the\ morris\ ticket\ benefits|plus\ the\ morris\-ticket\-benefit|plus\ the\ morris\-ticket\-benefits|also\ the\ morris\ ticket\ benefit|also\ the\ morris\ ticket\ benefits|also\ the\ morris\-ticket\-benefit|also\ the\ morris\-ticket\-benefits|plus\ morris\-ticket\-benefit|plus\ morris\-ticket\-benefits|also\ morris\-ticket\-benefit|also\ morris\-ticket\-benefits|morris\ ticket\ benefit\ worth\ up\ to\ \$500|morris\ ticket\ benefits\ worth\ up\ to\ \$500|morris\ ticket\ benefit\ worth\ up\ to\ \$100|morris\ ticket\ benefits\ worth\ up\ to\ \$100|morris\ ticket\ benefit\ worth\ up\ to\ \$250|morris\ ticket\ benefits\ worth\ up\ to\ \$250|morris\ ticket\ benefit\ worth\ up\ to\ \$1000|morris\ ticket\ benefits\ worth\ up\ to\ \$1000|morris\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|morris\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|morris\ ticket\ benefit\ on\ offer\ now|morris\ ticket\ benefits\ on\ offer\ now|morris\ ticket\ benefit\ after\ three\ months|morris\ ticket\ benefits\ after\ three\ months|morris\ ticket\ benefit\ after\ 6\ months|morris\ ticket\ benefits\ after\ 6\ months|morris\ ticket\ benefit\ after\ one\ year|morris\ ticket\ benefits\ after\ one\ year|morris\ ticket\ benefit\ after\ 1\ year|morris\ ticket\ benefits\ after\ 1\ year|morris\ ticket\ benefit\ after\ 12\ months|morris\ ticket\ benefits\ after\ 12\ months|morris\ ticket\ benefit\ from\ day\ 1|morris\ ticket\ benefits\ from\ day\ 1|morris\ ticket\ benefit\ starting\ day\ one|morris\ ticket\ benefits\ starting\ day\ one|morris\ ticket\ benefit\ after\ 90\ days\ of\ employment|morris\ ticket\ benefits\ after\ 90\ days\ of\ employment|morris\ ticket\ benefit\ provided\ to\ all\ team\ members|morris\ ticket\ benefits\ provided\ to\ all\ team\ members|morris\ ticket\ benefits\ for\ all\ team\ members|a\ morris\ ticket\ benefit\ worth\ \$500|the\ morris\ ticket\ benefit\ worth\ \$500|a\ morris\ ticket\ benefits\ on\ offer|the\ morris\ ticket\ benefits\ on\ offer|a\ morris\ ticket\ benefit\ on\ offer\ now|the\ morris\ ticket\ benefit\ on\ offer\ now|plus\ a\ morris\ ticket\ benefit\ program|also\ a\ morris\ ticket\ benefit\ program|morris\ ticket\ benefit\ program\ on\ offer|morris\ ticket\ benefits\ program\ on\ offer|morris\ ticket\ benefit\ perk\ on\ offer|morris\ ticket\ benefits\ perk\ on\ offer|morris\ ticket\ benefit\ etc|morris\ ticket\ benefits\ etc|morris\ ticket\ benefit\ etc\.|morris\ ticket\ benefits\ etc\.|morris\ ticket\ benefit\ provided!|morris\ ticket\ benefits\ provided!|morris\ ticket\ benefit\ as\ standard|morris\ ticket\ benefits\ as\ standard|morris\ ticket\ benefit\ included\ now|morris\ ticket\ benefits\ included\ now|morris\ ticket\ benefit\ included\ daily|morris\ ticket\ benefits\ included\ daily|morris\ ticket\ benefit\ included\ weekly|morris\ ticket\ benefits\ included\ weekly|morris\ ticket\ benefit\ included\ monthly|morris\ ticket\ benefits\ included\ monthly|morris\ ticket\ benefit\ included\ today|morris\ ticket\ benefits\ included\ today|morris\ ticket\ benefit\ provided\ now|morris\ ticket\ benefits\ provided\ now|morris\ ticket\ benefit\ provided\ daily|morris\ ticket\ benefits\ provided\ daily|morris\ ticket\ benefit\ provided\ today|morris\ ticket\ benefits\ provided\ today|a\ morris\ ticket\ benefit!|a\ morris\ ticket\ benefits!|the\ morris\ ticket\ benefit!|a\ morris\ ticket\ benefit\ included\ now|the\ morris\ ticket\ benefit\ included\ now|a\ morris\ ticket\ benefit\ etc|the\ morris\ ticket\ benefit\ etc|morris\-ticket\-benefit\ etc|morris\-ticket\-benefits\ etc|morris\-ticket\-benefit\ included\ now|morris\-ticket\-benefits\ included\ now|morris\ ticket\ benefit\ upon\ hire|morris\ ticket\ benefits\ upon\ hire|morris\ ticket\ benefit\ on\ hire|morris\ ticket\ benefits\ on\ hire|morris\ ticket\ benefit\ at\ hire|morris\ ticket\ benefits\ at\ hire|morris\ ticket\ benefit\ upon\ hiring|morris\ ticket\ benefits\ upon\ hiring|morris\ ticket\ benefit\ when\ hired|morris\ ticket\ benefits\ when\ hired|morris\ ticket\ benefit\ after\ hiring|morris\ ticket\ benefits\ after\ hiring|morris\ ticket\ benefit\ upon\ starting|morris\ ticket\ benefits\ upon\ starting|morris\ ticket\ benefit\ on\ starting|morris\ ticket\ benefits\ on\ starting|morris\ ticket\ benefit\ upon\ joining\ us|morris\ ticket\ benefits\ upon\ joining\ us|morris\ ticket\ benefit\ upon\ employment|morris\ ticket\ benefits\ upon\ employment|morris\ ticket\ benefit\ on\ employment|morris\ ticket\ benefits\ on\ employment|morris\ ticket\ benefit\ from\ hire|morris\ ticket\ benefits\ from\ hire|morris\ ticket\ benefit\ upon\ onboarding|morris\ ticket\ benefits\ upon\ onboarding|morris\ ticket\ benefit\ after\ onboarding|morris\ ticket\ benefits\ after\ onboarding|morris\ ticket\ benefit\ upon\ acceptance|morris\ ticket\ benefits\ upon\ acceptance|morris\ ticket\ benefit\ on\ acceptance|morris\ ticket\ benefits\ on\ acceptance|a\ morris\ ticket\ benefit\ upon\ hire|the\ morris\ ticket\ benefit\ upon\ hire|morris\-ticket\-benefit\ upon\ hire|morris\-ticket\-benefits\ upon\ hire|morris\ ticket\ benefit\ effective\ immediately|morris\ ticket\ benefits\ effective\ immediately|morris\ ticket\ benefit\ effective\ on\ hire|morris\ ticket\ benefits\ effective\ on\ hire|morris\ ticket\ benefit\ effective\ upon\ hire|morris\ ticket\ benefits\ effective\ upon\ hire|morris\ ticket\ benefit\ starting\ immediately|morris\ ticket\ benefits\ starting\ immediately|morris\ ticket\ benefit\ available\ immediately|morris\ ticket\ benefits\ available\ immediately|morris\ ticket\ benefit\ from\ the\ start|morris\ ticket\ benefits\ from\ the\ start|morris\ ticket\ benefit\ right\ away|morris\ ticket\ benefits\ right\ away|morris\ ticket\ benefit\ on\ day\ one|morris\ ticket\ benefits\ on\ day\ one|morris\ ticket\ benefit\ from\ your\ first\ day|morris\ ticket\ benefits\ from\ your\ first\ day|morris\ ticket\ benefit\ on\ your\ first\ day|morris\ ticket\ benefits\ on\ your\ first\ day|morris\ ticket\ benefit\ from\ your\ start\ date|morris\ ticket\ benefits\ from\ your\ start\ date|morris\ ticket\ benefit\ on\ your\ start\ date|morris\ ticket\ benefits\ on\ your\ start\ date|morris\ ticket\ benefit\ upon\ your\ start\ date|morris\ ticket\ benefits\ upon\ your\ start\ date|morris\ ticket\ benefit\ effective\ day\ one|morris\ ticket\ benefits\ effective\ day\ one|morris\ ticket\ benefit\ starting\ day\ 1|morris\ ticket\ benefits\ starting\ day\ 1|morris\ ticket\ benefit\ from\ the\ first\ day|morris\ ticket\ benefits\ from\ the\ first\ day|a\ morris\ ticket\ benefit\ effective\ immediately|the\ morris\ ticket\ benefit\ effective\ immediately|morris\-ticket\-benefit\ effective\ immediately|morris\-ticket\-benefits\ effective\ immediately|morris\ ticket\ benefit\ on\ request|morris\ ticket\ benefits\ on\ request|morris\ ticket\ benefit\ upon\ request|morris\ ticket\ benefits\ upon\ request|morris\ ticket\ benefit\ by\ request|morris\ ticket\ benefits\ by\ request|morris\ ticket\ benefit\ available\ on\ request|morris\ ticket\ benefits\ available\ on\ request|morris\ ticket\ benefit\ available\ upon\ request|morris\ ticket\ benefits\ available\ upon\ request|morris\ ticket\ benefit\ on\ demand|morris\ ticket\ benefits\ on\ demand|morris\ ticket\ benefit\ upon\ demand|morris\ ticket\ benefits\ upon\ demand|morris\ ticket\ benefit\ by\ demand|morris\ ticket\ benefits\ by\ demand|morris\ ticket\ benefit\ available\ on\ demand|morris\ ticket\ benefits\ available\ on\ demand|morris\ ticket\ benefit\ when\ requested|morris\ ticket\ benefits\ when\ requested|morris\ ticket\ benefit\ if\ requested|morris\ ticket\ benefits\ if\ requested|morris\ ticket\ benefit\ as\ requested|morris\ ticket\ benefits\ as\ requested|morris\ ticket\ benefit\ on\ application|morris\ ticket\ benefits\ on\ application|morris\ ticket\ benefit\ upon\ application|morris\ ticket\ benefits\ upon\ application|morris\ ticket\ benefit\ by\ application|morris\ ticket\ benefits\ by\ application|morris\ ticket\ benefit\ when\ you\ apply|morris\ ticket\ benefits\ when\ you\ apply|a\ morris\ ticket\ benefit\ on\ request|the\ morris\ ticket\ benefit\ on\ request|morris\-ticket\-benefit\ on\ request|morris\-ticket\-benefits\ on\ request|morris\ ticket\ benefit\ tax\-free|morris\ ticket\ benefits\ tax\-free|morris\ ticket\ benefit\ tax\ free|morris\ ticket\ benefits\ tax\ free|morris\ ticket\ benefit\ pre\-tax|morris\ ticket\ benefits\ pre\-tax|morris\ ticket\ benefit\ post\-tax|morris\ ticket\ benefits\ post\-tax|morris\ ticket\ benefit\ after\ tax|morris\ ticket\ benefits\ after\ tax|morris\ ticket\ benefit\ before\ tax|morris\ ticket\ benefits\ before\ tax|morris\ ticket\ benefit\ tax\ exempt|morris\ ticket\ benefits\ tax\ exempt|morris\ ticket\ benefit\ tax\-exempt|morris\ ticket\ benefits\ tax\-exempt|morris\ ticket\ benefit\ grossed\ up|morris\ ticket\ benefits\ grossed\ up|morris\ ticket\ benefit\ net\ of\ tax|morris\ ticket\ benefits\ net\ of\ tax|morris\ ticket\ benefit\ tax\ advantaged|morris\ ticket\ benefits\ tax\ advantaged|morris\ ticket\ benefit\ tax\-advantaged|morris\ ticket\ benefits\ tax\-advantaged|morris\ ticket\ benefit\ with\ tax\ relief|morris\ ticket\ benefits\ with\ tax\ relief|morris\ ticket\ benefit\ including\ tax\ relief|morris\ ticket\ benefits\ including\ tax\ relief|morris\ ticket\ benefit\ tax\ deductible|morris\ ticket\ benefits\ tax\ deductible|morris\ ticket\ benefit\ tax\-deductible|morris\ ticket\ benefits\ tax\-deductible|a\ morris\ ticket\ benefit\ tax\-free|the\ morris\ ticket\ benefit\ tax\-free|morris\-ticket\-benefit\ tax\-free|morris\-ticket\-benefits\ tax\-free|morris\ ticket\ benefit\ paid\ in\ cash|morris\ ticket\ benefits\ paid\ in\ cash|morris\ ticket\ benefit\ paid\ by\ card|morris\ ticket\ benefits\ paid\ by\ card|morris\ ticket\ benefit\ paid\ via\ payroll|morris\ ticket\ benefits\ paid\ via\ payroll|morris\ ticket\ benefit\ in\ cash|morris\ ticket\ benefits\ in\ cash|morris\ ticket\ benefit\ by\ cheque|morris\ ticket\ benefits\ by\ cheque|morris\ ticket\ benefit\ by\ check|morris\ ticket\ benefits\ by\ check|morris\ ticket\ benefit\ via\ bank\ transfer|morris\ ticket\ benefits\ via\ bank\ transfer|morris\ ticket\ benefit\ by\ bank\ transfer|morris\ ticket\ benefits\ by\ bank\ transfer|morris\ ticket\ benefit\ direct\ deposit|morris\ ticket\ benefits\ direct\ deposit|morris\ ticket\ benefit\ in\ advance|morris\ ticket\ benefits\ in\ advance|morris\ ticket\ benefit\ in\ arrears|morris\ ticket\ benefits\ in\ arrears|morris\ ticket\ benefit\ upfront|morris\ ticket\ benefits\ upfront|morris\ ticket\ benefit\ on\ payday|morris\ ticket\ benefits\ on\ payday|morris\ ticket\ benefit\ paid\ monthly|morris\ ticket\ benefits\ paid\ monthly|morris\ ticket\ benefit\ paid\ weekly|morris\ ticket\ benefits\ paid\ weekly|morris\ ticket\ benefit\ paid\ annually|morris\ ticket\ benefits\ paid\ annually|a\ morris\ ticket\ benefit\ paid\ in\ cash|the\ morris\ ticket\ benefit\ paid\ in\ cash|morris\-ticket\-benefit\ paid\ in\ cash|morris\-ticket\-benefits\ paid\ in\ cash|morris\ ticket\ benefit\ subject\ to\ approval|morris\ ticket\ benefits\ subject\ to\ approval|morris\ ticket\ benefit\ upon\ approval|morris\ ticket\ benefits\ upon\ approval|morris\ ticket\ benefit\ after\ approval|morris\ ticket\ benefits\ after\ approval|morris\ ticket\ benefit\ with\ manager\ approval|morris\ ticket\ benefits\ with\ manager\ approval|morris\ ticket\ benefit\ subject\ to\ eligibility|morris\ ticket\ benefits\ subject\ to\ eligibility|morris\ ticket\ benefit\ if\ eligible|morris\ ticket\ benefits\ if\ eligible|morris\ ticket\ benefit\ when\ eligible|morris\ ticket\ benefits\ when\ eligible|morris\ ticket\ benefit\ for\ eligible\ employees|morris\ ticket\ benefits\ for\ eligible\ employees|morris\ ticket\ benefit\ for\ eligible\ staff|morris\ ticket\ benefits\ for\ eligible\ staff|morris\ ticket\ benefit\ while\ supplies\ last|morris\ ticket\ benefits\ while\ supplies\ last|morris\ ticket\ benefit\ limited\ availability|morris\ ticket\ benefits\ limited\ availability|morris\ ticket\ benefit\ first\ come\ first\ served|morris\ ticket\ benefits\ first\ come\ first\ served|morris\ ticket\ benefit\ subject\ to\ change|morris\ ticket\ benefits\ subject\ to\ change|morris\ ticket\ benefit\ may\ change|morris\ ticket\ benefits\ may\ change|morris\ ticket\ benefit\ at\ company\ discretion|morris\ ticket\ benefits\ at\ company\ discretion|morris\ ticket\ benefit\ with\ approval|morris\ ticket\ benefits\ with\ approval|a\ morris\ ticket\ benefit\ subject\ to\ approval|the\ morris\ ticket\ benefit\ subject\ to\ approval|morris\-ticket\-benefit\ subject\ to\ approval|morris\-ticket\-benefits\ subject\ to\ approval|morris\ ticket\ benefit\ via\ payroll|morris\ ticket\ benefits\ via\ payroll|morris\ ticket\ benefit\ through\ payroll|morris\ ticket\ benefits\ through\ payroll|morris\ ticket\ benefit\ enrollment|morris\ ticket\ benefits\ enrollment|morris\ ticket\ benefit\ enrolment|morris\ ticket\ benefits\ enrolment|morris\ ticket\ benefit\ for\ households|morris\ ticket\ benefits\ for\ households|morris\ ticket\ benefit\ \(hybrid\)|morris\ ticket\ benefits\ \(hybrid\)|morris\ ticket\ benefits\ \(remote\)|morris\ ticket\ benefit\ \(onsite\)|morris\ ticket\ benefits\ \(onsite\)|morris\ ticket\ benefit\ payroll\ deduction|morris\ ticket\ benefits\ payroll\ deduction|competitive\ morris\ ticket\ benefit|competitive\ morris\ ticket\ benefits|a\ competitive\ morris\ ticket\ benefit|the\ competitive\ morris\ ticket\ benefit|morris\-ticket\-benefit\ via\ payroll|morris\-ticket\-benefits\ via\ payroll|morris\-ticket\-benefit\ enrollment|morris\-ticket\-benefits\ enrollment|competitive\ morris\-ticket\-benefit|competitive\ morris\-ticket\-benefits)[.!)]?$/.test(x));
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
