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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\ program|wiffleball\ credit\ provided\ benefit|wiffleball\ credit\ allowance\ benefit|wiffleball\ credit\ stipend\ benefit|wiffleball\ credit\ coverage\ benefit|wiffleball\ credit\ perk\ benefit\ program|wiffleball\ credit\ access\ benefit\ program|wiffleball\ credit\ benefit\ provided|employee\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ included|wiffleball\ credit\ benefit\ package|includes\ wiffleball\ credit\ benefit|free\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\-program|wiffleball\-credit\ benefit\-program|wiffleball\ credit\ benefit\ plan|wiffleball\ credit\ benefit\ offered|wiffleball\ credit\ benefits\ program|wiffleball\ credit\-benefit|wiffleball\-credit\ benefit|wiffleball\-credit\-benefit|wiffleball\ credit\-benefit\ program|wiffleball\ credit\ benefits\ package|employee\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefits\ included|wiffleball\-credit\ benefits|wiffleball\ credit\ benefits\ plan|wiffleball\ credit\ benefits\ offered|includes\ wiffleball\ credit\ benefits|free\ wiffleball\ credit\ benefits|a\ wiffleball\ credit\ benefit|the\ wiffleball\ credit\ benefit|\(wiffleball\ credit\ benefit\)|wiffleball\ credit\ benefit\?|wiffleball\ credit\ benefit:|wiffleball–credit\ benefit|a\ wiffleball\ credit\ benefits|the\ wiffleball\ credit\ benefits|free\ wiffleball\ credit\ benefits\ program|free\ wiffleball\ credit\ benefit\ program|wiffleball\ credit\ benefit\ available|wiffleball\ credit\ benefits\ available|our\ wiffleball\ credit\ benefit|with\ wiffleball\ credit\ benefit|wiffleball\ credit–benefit|wiffleball\ credit\ benefit\ for\ employees|wiffleball\ credit\ benefits\ for\ employees|wiffleball\ credit\ benefit\ for\ staff|wiffleball\ credit\ benefits\ for\ staff|wiffleball\ credit\ benefit\ for\ all\ staff|wiffleball\ credit\ benefits\ for\ all\ staff|wiffleball—credit\ benefit|wiffleball\ credit—benefit|wiffleball—credit\ benefits|wiffleball\ credit—benefits|wiffleball–credit\ benefits|wiffleball\ credit–benefits|wiffleball\ credit\-benefits|wiffleball\-credit\-benefits|wiffleball\ credit\-benefits\ program|wiffleball\-credit\ benefits\ program|wiffleball\ credit\ benefit\ for\ all\ employees|wiffleball\ credit\ benefits\ for\ all\ employees|wiffleball\-credit\ benefit\ program|wiffleball\-credit\ benefit\ plan|wiffleball\-credit\ benefits\ plan|wiffleball\ credit\ benefit\ programs|wiffleball\ credit\ benefits\ programs|wiffleball\ credit\ benefits\-program|wiffleball–credit\ benefit\ program|wiffleball—credit\ benefit\ program|a\ wiffleball\ credit\ benefit\ program|the\ wiffleball\ credit\ benefit\ program|a\ wiffleball\ credit\ benefits\ program|wiffleball–credit–benefit|wiffleball–credit–benefits|wiffleball—credit—benefit|wiffleball\ credit\ benefit\ for\ team|wiffleball\ credit\ benefits\ for\ team|wiffleball\ credit\ benefit\ for\ the\ team|wiffleball\ credit\ benefits\ for\ the\ team|including\ wiffleball\ credit\ benefit|including\ wiffleball\ credit\ benefits|includes\ a\ wiffleball\ credit\ benefit|includes\ the\ wiffleball\ credit\ benefit|including\ a\ wiffleball\ credit\ benefit|including\ the\ wiffleball\ credit\ benefit|your\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\ packages|wiffleball\ credit\ benefit\ plans|wiffleball\ credit\ benefits\ packages|wiffleball\ credit\ benefits\ plans|wiffleball\ credit\ benefit\ for\ everyone|wiffleball\ credit\ benefits\ for\ everyone|wiffleball\ credit\ benefit\ for\ members|wiffleball\ credit\ benefit\ for\ workers|wiffleball—credit—benefits|wiffleball\ credit\ benefit\ for\ colleagues|wiffleball\ credit\ benefit\ for\ teammates|wiffleball\ credit\ benefits\ for\ teammates|wiffleball\ credit\ benefits\ for\ workers|wiffleball\ credit\ benefit\ for\ personnel|wiffleball\ credit\ benefits\ for\ personnel|wiffleball\ credit\ benefit\ program\ for\ employees|wiffleball\ credit\ benefits\ program\ for\ employees|wiffleball\ credit\ benefit\ plan\ for\ staff|wiffleball\ credit\ benefits\ plan\ for\ staff|wiffleball\ credit\ benefit\ program\ for\ staff|wiffleball\ credit\ benefit\ plan\ for\ employees|wiffleball\ credit\ benefits\ program\ for\ staff|wiffleball\ credit\ benefits\ plan\ for\ employees|wiffleball\ credit\ benefit\ for\ our\ staff|wiffleball\ credit\ benefits\ for\ our\ staff|wiffleball\ credit\ benefit\ for\ our\ team|wiffleball\ credit\ benefits\ for\ our\ team|wiffleball\ credit\ benefit\ for\ our\ employees|employee\ wiffleball\ credit\ benefit\ program|employee\ wiffleball\ credit\ benefits\ program|employee\ wiffleball\ credit\ benefit\ plan|employees\ wiffleball\ credit\ benefit\ program|staff\ wiffleball\ credit\ benefit\ program|monthly\ wiffleball\ credit\ benefit|monthly\ wiffleball\ credit\ benefits|monthly\ wiffleball\ credit\ benefit\ program|monthly\ wiffleball\ credit\ benefits\ program|monthly\ wiffleball\ credit\ benefit\ plan|monthly\ wiffleball\ credit\ benefits\ plan|free\ wiffleball\ credit\ benefit\ plan|free\ wiffleball\ credit\ benefits\ plan|wiffleball\ credit\ benefit\ plan\ provided|wiffleball\ credit\ benefits\ plan\ provided|wiffleball\ credit\ benefit\ program\ provided|wiffleball\ credit\ benefit\ package\ provided|our\ wiffleball\ credit\ benefits|wiffleball\-credit\ benefit\ for\ staff|wiffleball\-credit\ benefits\ for\ staff|wiffleball\-credit\ benefit\ for\ employees|wiffleball\-credit\ benefit\ for\ team|wiffleball\-credit\ benefit\ for\ all\ employees|wiffleball\-credit\ benefit\ for\ all\ staff|wiffleball\ credit\ benefit\ for\ contractors|wiffleball\ credit\ benefits\ for\ contractors|wiffleball\ credit\ benefit\ scheme|wiffleball\ credit\ benefits\ scheme|a\ wiffleball\-credit\-benefit|a\ wiffleball\-credit\ benefit|a\ wiffleball\ credit\-benefit|the\ wiffleball\-credit\-benefit|the\ wiffleball\-credit\ benefits|the\ wiffleball\ credit\-benefits|the\ wiffleball\-credit\-benefits|wiffleball\-credit\ benefits\ programs|wiffleball\-credit\-benefits\ programs|wiffleball\ credit\-benefits\ programs|annual\ wiffleball\ credit\ benefit|annual\ wiffleball\ credit\ benefits|annual\ wiffleball\ credit\ benefit\ program|annual\ wiffleball\ credit\ benefit\ plan|wiffleball\ credit\ benefit\ for\ interns|wiffleball\ credit\ benefits\ for\ interns|wiffleball\ credit\ benefit\ program\ for\ interns|generous\ wiffleball\ credit\ benefit|generous\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ for\ you|wiffleball\ credit\ benefits\ for\ you|with\ a\ wiffleball\ credit\ benefit|with\ a\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ program\ for\ team|wiffleball\ credit\ benefits\ program\ for\ team|wiffleball\ credit\ benefit\ plan\ for\ team|wiffleball\ credit\ benefits\ plan\ for\ team|wiffleball\ credit\ benefit\ program\ for\ the\ team|wiffleball\ credit\ benefit\ plan\ for\ the\ team|wiffleball\ credit\ benefit\ program\ for\ our\ team|wiffleball\ credit\ benefit\ plan\ for\ our\ team|wiffleball\ credit\ benefit\ package\ for\ team|wiffleball\ credit\ benefits\ package\ for\ team|wiffleball\ credit\ benefit\ programs\ for\ team|wiffleball\ credit\ benefit\ plans\ for\ team|wiffleball\ credit\ benefit\ for\ new\ hires|wiffleball\ credit\ benefits\ for\ new\ hires|wiffleball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ wiffleball\ credit\ benefit|quarterly\ wiffleball\ credit\ benefits|quarterly\ wiffleball\ credit\ benefit\ program|quarterly\ wiffleball\ credit\ benefit\ plan|wiffleball\ credits\ benefit|wiffleball\ credits\ benefits|wiffleball\ credit\ benefit\ monthly|wiffleball\ credit\ benefits\ monthly|wellness\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\.\.\.|wiffleball\ credit\ benefit\ program\ for\ all\ employees|wiffleball\ credit\ benefit\ plan\ for\ all\ staff|wiffleball\ credit\ benefit\ package\ for\ employees|wiffleball\ credit\ benefit\ program\ for\ contractors|wiffleball\ credit\ benefit\ scheme\ for\ employees|wiffleball\ credit\ benefit\ for\ all\ team\ members|wiffleball\ credit\ benefit\ available\ for\ employees|wiffleball\ credit\ benefit\ included\ for\ staff|wiffleball\ credit\ benefit\ stipend|wiffleball\ credit\ benefit\ of\ \$100|wiffleball\ credit\ benefits\ program\ for\ all\ employees|wiffleball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ wiffleball\ credit\ benefit|free\ monthly\ wiffleball\ credit\ benefits|monthly\ free\ wiffleball\ credit\ benefit|free\ weekly\ wiffleball\ credit\ benefit|free\ annual\ wiffleball\ credit\ benefit|free\ quarterly\ wiffleball\ credit\ benefit|weekly\ wiffleball\ credit\ benefit|weekly\ wiffleball\ credit\ benefits|daily\ wiffleball\ credit\ benefit|daily\ wiffleball\ credit\ benefits|generous\ wiffleball\ credit\ benefit\ program|generous\ wiffleball\ credit\ benefits\ program|generous\ wiffleball\ credit\ benefit\ plan|generous\ wiffleball\ credit\ benefit\ package|monthly\ wiffleball\ credit\ benefit\ package|monthly\ wiffleball\ credit\ benefits\ package|annual\ wiffleball\ credit\ benefit\ package|quarterly\ wiffleball\ credit\ benefit\ package|weekly\ wiffleball\ credit\ benefit\ package|monthly\ wiffleball\ credit\ stipend\ benefit|wiffleball\ credit\ benefit\ entitlement|wiffleball\ credit\ benefits\ entitlement|wiffleball\ credit\ benefit\ offer|wiffleball\ credit\ benefits\ offer|wiffleball\ credit\ benefit\ perk|wiffleball\ credit\ benefits\ perk|wiffleball\ credit\ benefit\ available\ for\ staff|wiffleball\ credit\ benefit\ \(included\)|wiffleball\ credit\ benefits\ \(included\)|free\ wiffleball\ credit\ benefit\ for\ staff|free\ wiffleball\ credit\ benefits\ for\ staff|free\ wiffleball\ credit\ benefit\ for\ employees|free\ wiffleball\ credit\ benefits\ for\ employees|free\ wiffleball\ credit\ benefit\ for\ team|free\ wiffleball\ credit\ benefit\ for\ all\ staff|free\ wiffleball\ credit\ benefit\ for\ our\ staff|free\ wiffleball\ credit\ benefit\ for\ our\ team|our\ wiffleball\ credit\ benefit\ program|our\ wiffleball\ credit\ benefits\ program|our\ wiffleball\ credit\ benefit\ plan|our\ wiffleball\ credit\ benefits\ plan|our\ wiffleball\ credit\ benefit\ package|our\ wiffleball\ credit\ benefits\ package|your\ wiffleball\ credit\ benefit\ program|your\ wiffleball\ credit\ benefit\ plan|wiffleball\ credit\ benefit\ for\ remote\ staff|wiffleball\ credit\ benefits\ for\ remote\ staff|wiffleball\ credit\ benefit\ for\ remote\ employees|wiffleball\ credit\ benefits\ for\ remote\ employees|wiffleball\ credit\ benefit\ for\ remote\ team|wiffleball\ credit\ benefit\ for\ remote\ workers|wiffleball\ credit\ benefit\ for\ remote\ team\ members|remote\ wiffleball\ credit\ benefit|remote\ wiffleball\ credit\ benefits|remote\ wiffleball\ credit\ benefit\ program|wiffleball\ credit\ benefit\ for\ hybrid\ staff|wiffleball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\ for\ on\-site\ staff|staff\ wiffleball\ credit\ benefit|staff\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ schemes|wiffleball\ credit\ benefits\ schemes|wiffleball\ credit\ benefit\ of\ \$50|wiffleball\ credit\ benefits\ of\ \$50|wiffleball\ credit\ benefit\ of\ \$25|wiffleball\ credit\ benefit\ of\ \$200|monthly\ free\ wiffleball\ credit\ benefits|free\ monthly\ wiffleball\ credit\ benefit\ program|with\ wiffleball\ credit\ benefits|with\ the\ wiffleball\ credit\ benefit|with\ the\ wiffleball\ credit\ benefits|our\ wiffleball\ credit\ benefit\ for\ staff|our\ wiffleball\ credit\ benefits\ for\ staff|our\ wiffleball\ credit\ benefit\ for\ employees|our\ wiffleball\ credit\ benefit\ for\ team|your\ wiffleball\ credit\ benefit\ for\ staff|wiffleball\ credit\ benefits\ provided|wiffleball\ credit\ benefit\ provided\ for\ staff|weekly\ wiffleball\ credit\ benefit\ program|weekly\ wiffleball\ credit\ benefits\ program|weekly\ wiffleball\ credit\ benefit\ plan|daily\ wiffleball\ credit\ benefit\ program|wiffleball\ credit\ benefit\ for\ part\-timers|wiffleball\ credit\ benefits\ for\ part\-timers|wiffleball\ credit\ benefit\ for\ part\-time\ staff|wiffleball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ wiffleball\ credit\ benefit|complimentary\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ for\ vendors|wiffleball\ credit\ benefits\ for\ vendors|wiffleball\ credit\ benefit\ onsite|wiffleball\ credit\ benefits\ onsite|wiffleball\ credit\ benefit\ on\-site|wiffleball\ credit\ benefit\ for\ seasonal\ staff|wiffleball\ credit\ benefits\ for\ seasonal\ staff|wiffleball\ credit\ benefit\ for\ temporary\ staff|wiffleball\ credit\ benefits\ for\ temporary\ staff|wiffleball\ credit\ benefit\ for\ contract\ staff|wiffleball\ credit\ benefits\ for\ contract\ staff|wiffleball\ credit\ benefits\ for\ on\-site\ staff|wiffleball\ credit\ benefits\ for\ on\-site\ employees|wiffleball\ credit\ benefits\ for\ hybrid\ staff|wiffleball\ credit\ benefits\ for\ hybrid\ employees|wiffleball\ credit\ benefit\ for\ hybrid\ team|wiffleball\ credit\ benefits\ for\ hybrid\ team|wiffleball\ credit\ benefits\ for\ remote\ workers|wiffleball\ credit\ benefit\ for\ on\-site\ team|wiffleball\ credit\ benefits\ for\ on\-site\ team|wiffleball\ credit\ benefit\ for\ on\-site\ workers|wiffleball\ credit\ benefits\ for\ on\-site\ workers|wiffleball\ credit\ benefit\ included\ for\ everyone|wiffleball\ credit\ benefits\ included\ for\ everyone|wiffleball\ credit\ benefit\ \(free\)|wiffleball\ credit\ benefits\ \(free\)|wiffleball\ credit\ benefit\ for\ seasonal\ employees|wiffleball\ credit\ benefit\ for\ temporary\ employees|seasonal\ wiffleball\ credit\ benefit|temporary\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\ for\ seasonal\ workers|wiffleball\ credit\ benefits\ for\ seasonal\ workers|wiffleball\ credit\ benefit\ for\ contract\ workers|wiffleball\ credit\ benefits\ for\ contract\ workers|wiffleball\ credit\ benefit\ for\ hybrid\ workers|wiffleball\ credit\ benefits\ for\ hybrid\ workers|wiffleball\ credit\ benefit\ for\ all\ workers|wiffleball\ credit\ benefits\ for\ all\ workers|wiffleball\ credit\ benefit\ options|wiffleball\ credit\ benefits\ options|wiffleball\ credit\ benefit\ option|wiffleball\ credit\ benefit\ for\ volunteers|wiffleball\ credit\ benefits\ for\ volunteers|wiffleball\ credit\ benefits\?|wiffleball\ credit\ benefits:|wiffleball\ credit\ benefits\.|wiffleball\ credit\ benefits!|wiffleball\ credit\ benefits\)|wiffleball\ credit\ benefit\ included\ for\ all|employees\ wiffleball\ credit\ benefit|employees\ wiffleball\ credit\ benefits|a\ wiffleball\ credit\ benefit\ for\ employees|a\ wiffleball\ credit\ benefit\ for\ staff|the\ wiffleball\ credit\ benefit\ for\ employees|the\ wiffleball\ credit\ benefit\ for\ staff|wiffleball\ credit\ benefit\ for\ the\ whole\ team|wiffleball\ credit\ benefits\ for\ the\ whole\ team|wiffleball\ credit\ benefit\ for\ everybody|wiffleball\ credit\ benefits\ for\ everybody|paid\ wiffleball\ credit\ benefit|paid\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ reimbursement|wiffleball\ credit\ benefits\ reimbursement|wiffleball\ credit\ benefit\ for\ new\ staff|wiffleball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ wiffleball\ credit\ benefit|includes\ generous\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\ for\ new\ employees|wiffleball\ credit\ benefits\ for\ new\ employees|wiffleball\ credit\ benefit\ for\ all|wiffleball\ credit\ benefits\ for\ all|wiffleball\ credit\ benefit\ for\ the\ staff|wiffleball\ credit\ benefits\ for\ the\ staff|wiffleball\ credit\ benefit\ for\ the\ employees|wiffleball\ credit\ benefits\ for\ the\ employees|wiffleball\ credit\ benefit\ for\ people|wiffleball\ credit\ benefits\ for\ people|wiffleball\ credit\ benefit\ for\ the\ office|wiffleball\ credit\ benefits\ for\ the\ office|offers\ wiffleball\ credit\ benefit|offers\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ at\ no\ cost|wiffleball\ credit\ benefits\ at\ no\ cost|wiffleball\ credit\ benefit\ annually|wiffleball\ credit\ benefits\ annually|wiffleball\ credit\ benefit\ yearly|wiffleball\ credit\ benefits\ yearly|wiffleball\ credit\ benefit\ for\ staff\ members|wiffleball\ credit\ benefits\ for\ staff\ members|wiffleball\ credit\ benefit\ of\ \$75|wiffleball\ credit\ benefit\ of\ \$150|wiffleball\ credit\ benefit\ of\ \$1000|yearly\ wiffleball\ credit\ benefit|yearly\ wiffleball\ credit\ benefits|we\ offer\ a\ wiffleball\ credit\ benefit|we\ offer\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\ applies|wiffleball\ credit\ benefits\ apply|wiffleball\ credit\ benefit\ eligibility|wiffleball\ credit\ benefits\ eligibility|wiffleball\ credit\ benefit\ for\ freelancers|wiffleball\ credit\ benefits\ for\ freelancers|wiffleball\ credit\ benefit\ for\ gig\ workers|wiffleball\ credit\ benefit\ for\ shift\ workers|wiffleball\ credit\ benefit\ for\ night\ staff|wiffleball\ credit\ benefit\ for\ weekend\ staff|wiffleball\ credit\ benefit\ for\ hourly\ staff|wiffleball\ credit\ benefit\ for\ managers|wiffleball\ credit\ benefit\ for\ directors|wiffleball\ credit\ benefit\ for\ drivers|wiffleball\ credit\ benefit\ for\ nurses|wiffleball\ credit\ benefit\ for\ trainees|wiffleball\ credit\ benefit\ for\ part\-time\ workers|wiffleball\ credit\ benefits\ for\ part\-time\ workers|wiffleball\ credit\ benefit\ for\ full\-time\ workers|wiffleball\ credit\ benefits\ for\ full\-time\ workers|wiffleball\ credit\ benefit\ for\ our\ contractors|wiffleball\ credit\ benefits\ for\ our\ contractors|wiffleball\ credit\ benefit\ of\ \$250|wiffleball\ credit\ benefit\ of\ \$300|wiffleball\ credit\ benefit\ worth\ \$100|wiffleball\ credit\ benefit\ worth\ \$500|wiffleball\ credit\ benefit\ up\ to\ \$100|wiffleball\ credit\ benefits\ up\ to\ \$100|wiffleball\ credit\ benefit\ \(monthly\)|wiffleball\ credit\ benefits\ \(monthly\)|wiffleball\ credit\ benefit\ \(remote\)|wiffleball\ credit\ benefit\ \(for\ employees\)|wiffleball\ credit\ benefit\ subsidy|wiffleball\ credit\ benefit\ discount|wiffleball\ credit\ benefit\ voucher|subsidized\ wiffleball\ credit\ benefit|subsidized\ wiffleball\ credit\ benefits|company\ wiffleball\ credit\ benefit|company\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ –\ program|wiffleball\ credit\ benefit\ –\ included|wiffleball\ credit\ benefit!!|wiffleball\ credit\ benefits!!|wiffleball\ credit\ benefit!\?|wiffleball\ credit\ benefit\ for\ students|wiffleball\ credit\ benefits\ for\ students|wiffleball\ credit\ benefit\ for\ learners|wiffleball\ credit\ benefits\ for\ learners|wiffleball\ credit\ benefit\ for\ pupils|wiffleball\ credit\ benefit\ for\ teachers|wiffleball\ credit\ benefit\ for\ parents|wiffleball\ credit\ benefit\ for\ graduates|wiffleball\ credit\ benefit\ for\ alumni|wiffleball\ credit\ benefit\ for\ a\ student|student\ wiffleball\ credit\ benefit|student\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ credit|wiffleball\ credit\ benefits\ credit|wiffleball\ credit\ benefit\ credits|wiffleball\ credit\ benefit\ worth\ \$250|wiffleball\ credit\ benefits\ worth\ \$250|wiffleball\ credit\ benefit\ worth\ \$50|wiffleball\ credit\ benefit\ worth\ \$200|wiffleball\ credit\ benefit\ worth\ \$75|wiffleball\ credit\ benefit\ worth\ \$150|wiffleball\ credit\ benefit\ of\ \$500|wiffleball\ credit\ benefits\ of\ \$500|wiffleball\ credit\ benefit\ up\ to\ \$250|wiffleball\ credit\ benefits\ up\ to\ \$250|wiffleball\ credit\ benefit\ allowance|wiffleball\ credit\ benefits\ allowance|wiffleball\ credit\ benefit\ cashback|wiffleball\ credit\ benefit\ rebate|wiffleball\ credit\ benefit\ refund|wiffleball\ credit\ benefit\-programs|wiffleball\ credit\ benefits\-programs|wiffleball\ credit\ benefit\-plans|wiffleball\ credit\ benefit\-packages|wiffleball\ credit\ benefit–program|wiffleball\ credit\ benefit–programs|wiffleball\ credit\ benefit–plan|wiffleball\ credit\ benefit–plans|wiffleball\ credit\ benefit–package|wiffleball\ credit\ benefit–packages|wiffleball\ credit\ benefits–program|wiffleball\ credit\ benefits–programs|wiffleball\ credit\ benefit—program|wiffleball\ credit\ benefit—programs|wiffleball\ credit\ benefit—plan|wiffleball\ credit\ benefit—package|wiffleball\ credit\ benefit\ \(staff\)|wiffleball\ credit\ benefits\ \(staff\)|wiffleball\ credit\ benefit\ \(employees\)|wiffleball\ credit\ benefit\ \(team\)|wiffleball\ credit\ benefit\ \(all\ staff\)|wiffleball\ credit\ benefit\ \(everyone\)|wiffleball\ credit\ benefit\ \(for\ staff\)|no\ wiffleball\ credit\ benefit|no\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ policy|wiffleball\ credit\ benefits\ policy|wiffleball\ credit\ benefit\ policies|wiffleball\ credit\ benefits\ for\ colleagues|wiffleball\ credit\ benefits–plan|wiffleball\ credit\ benefits–plans|wiffleball\ credit\ benefits–package|wiffleball\ credit\ benefits–packages|wiffleball\ credit\ benefits—program|wiffleball\ credit\ benefits—programs|wiffleball\ credit\ benefits—plan|wiffleball\ credit\ benefits—plans|wiffleball\ credit\ benefits—package|wiffleball\ credit\ benefits—packages|wiffleball\ credit\ benefit—plans|wiffleball\ credit\ benefit—packages|wiffleball\ credit\ benefit\-perk|wiffleball\ credit\ benefit\-perks|wiffleball\ credit\ benefits\-perk|wiffleball\ credit\ benefit\-scheme|wiffleball\ credit\ benefit\-schemes|wiffleball\ credit\ benefit\-option|wiffleball\ credit\ benefit\-options|wiffleball\ credit\ benefit\-policy|wiffleball\ credit\ benefit\-policies|wiffleball\ credit\ benefit\-entitlement|wiffleball\ credit\ benefit\-reimbursement|wiffleball\ credit\ benefit\-stipend|wiffleball\ credit\ benefit\-allowance|a\ wiffleball\ credit\ benefit\ plan|a\ wiffleball\ credit\ benefit\ plans|a\ wiffleball\ credit\ benefit\ package|a\ wiffleball\ credit\ benefit\ packages|a\ wiffleball\ credit\ benefits\ plan|a\ wiffleball\ credit\ benefits\ package|a\ wiffleball\ credit\ benefit\ perk|a\ wiffleball\ credit\ benefit\ scheme|a\ wiffleball\ credit\ benefit\ policy|the\ wiffleball\ credit\ benefit\ plan|the\ wiffleball\ credit\ benefit\ package|the\ wiffleball\ credit\ benefits\ plan|the\ wiffleball\ credit\ benefits\ package|the\ wiffleball\ credit\ benefit\ perk|the\ wiffleball\ credit\ benefit\ scheme|wiffleball\ credit\ benefit\ today|wiffleball\ credit\ benefits\ today|wiffleball\ credit\ benefit\ now|wiffleball\ credit\ benefits\ now|wiffleball\ credit\ benefit\ plan\ today|wiffleball\ credit\ benefit\ program\ today|wiffleball\ credit\ benefit\ of\ \$400|wiffleball\ credit\ benefits\ of\ \$400|wiffleball\ credit\ benefit\ worth\ \$400|wiffleball\ credit\ benefits\ worth\ \$400|wiffleball\ credit\ benefit\ up\ to\ \$400|wiffleball\ credit\ benefits\ up\ to\ \$400|wiffleball\ credit\ benefit\ of\ \$600|wiffleball\ credit\ benefits\ of\ \$600|wiffleball\ credit\ benefit\ worth\ \$600|wiffleball\ credit\ benefits\ worth\ \$600|wiffleball\ credit\ benefit\ up\ to\ \$600|wiffleball\ credit\ benefits\ up\ to\ \$600|wiffleball\ credit\ benefit\ of\ \$800|wiffleball\ credit\ benefits\ of\ \$800|wiffleball\ credit\ benefit\ worth\ \$800|wiffleball\ credit\ benefits\ worth\ \$800|wiffleball\ credit\ benefit\ up\ to\ \$800|wiffleball\ credit\ benefits\ up\ to\ \$800|wiffleball\ credit\ benefit\ for\ dads|wiffleball\ credit\ benefits\ for\ dads|wiffleball\ credit\ benefit\ for\ fathers|wiffleball\ credit\ benefits\ for\ fathers|wiffleball\ credit\ benefits\ for\ parents|wiffleball\ credit\ benefit\ for\ crew|wiffleball\ credit\ benefits\ for\ crew|wiffleball\ credit\ benefit\ for\ aides|wiffleball\ credit\ benefits\ for\ aides|wiffleball\ credit\ benefit\ for\ temps|wiffleball\ credit\ benefits\ for\ temps|wiffleball\ credit\ benefit\ for\ helpers|wiffleball\ credit\ benefits\ for\ helpers|wiffleball\ credit\ benefit\ for\ apprentices|wiffleball\ credit\ benefits\ for\ apprentices|wiffleball\ credit\ benefit\ for\ applicants|wiffleball\ credit\ benefits\ for\ applicants|wiffleball\ credit\ benefit\ for\ candidates|wiffleball\ credit\ benefits\ for\ candidates|wiffleball\ credit\ benefit\ for\ executives|wiffleball\ credit\ benefits\ for\ executives|wiffleball\ credit\ benefit\ bonus|wiffleball\ credit\ benefits\ bonus|wiffleball\ credit\ benefit\ grant|wiffleball\ credit\ benefits\ grant|wiffleball\ credit\ benefit\ points|wiffleball\ credit\ benefits\ points|wiffleball\ credit\ benefit\ reward|wiffleball\ credit\ benefits\ reward|wiffleball\ credit\ benefit\ coverage|wiffleball\ credit\ benefits\ coverage|wiffleball\ credit\ benefit\ fund|wiffleball\ credit\ benefits\ fund|wiffleball\ credit\ benefit\ support|wiffleball\ credit\ benefits\ support|additional\ wiffleball\ credit\ benefit|additional\ wiffleball\ credit\ benefits|extra\ wiffleball\ credit\ benefit|extra\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ \$400|wiffleball\ credit\ benefits\ \$400|wiffleball\ credit\ benefit\ \$600|wiffleball\ credit\ benefits\ \$600|wiffleball\ credit\ benefit\ \$800|wiffleball\ credit\ benefits\ \$800|wiffleball\ credit\ benefit\ \$900|wiffleball\ credit\ benefits\ \$900|wiffleball\ credit\ benefit\ of\ \$900|wiffleball\ credit\ benefits\ of\ \$900|wiffleball\ credit\ benefit\ worth\ \$900|wiffleball\ credit\ benefits\ worth\ \$900|wiffleball\ credit\ benefit\ up\ to\ \$900|wiffleball\ credit\ benefits\ up\ to\ \$900|wiffleball\ credit\ benefit\ for\ moms|wiffleball\ credit\ benefits\ for\ moms|wiffleball\ credit\ benefit\ for\ mothers|wiffleball\ credit\ benefits\ for\ mothers|wiffleball\ credit\ benefit\ for\ kids|wiffleball\ credit\ benefits\ for\ kids|wiffleball\ credit\ benefit\ for\ children|wiffleball\ credit\ benefits\ for\ children|wiffleball\ credit\ benefit\ for\ seniors|wiffleball\ credit\ benefits\ for\ seniors|wiffleball\ credit\ benefit\ for\ retirees|wiffleball\ credit\ benefits\ for\ retirees|wiffleball\ credit\ benefit\ for\ veterans|wiffleball\ credit\ benefits\ for\ veterans|wiffleball\ credit\ benefit\ for\ spouses|wiffleball\ credit\ benefits\ for\ spouses|wiffleball\ credit\ benefit\ for\ partners|wiffleball\ credit\ benefits\ for\ partners|wiffleball\ credit\ benefit\ for\ families|wiffleball\ credit\ benefits\ for\ families|wiffleball\ credit\ benefit\ for\ dependents|wiffleball\ credit\ benefits\ for\ dependents|wiffleball\ credit\ benefit\ card|wiffleball\ credit\ benefits\ card|wiffleball\ credit\ benefit\ pass|wiffleball\ credit\ benefits\ pass|wiffleball\ credit\ benefit\ access|wiffleball\ credit\ benefits\ access|wiffleball\ credit\ benefit\ entry|wiffleball\ credit\ benefits\ entry|wiffleball\ credit\ benefit\ \$1000|wiffleball\ credit\ benefits\ \$1000|wiffleball\ credit\ benefit\ worth\ \$1000|wiffleball\ credit\ benefits\ worth\ \$1000|wiffleball\ credit\ benefit\ up\ to\ \$1000|wiffleball\ credit\ benefits\ up\ to\ \$1000|wiffleball\ credit\ benefit\ \$125|wiffleball\ credit\ benefits\ \$125|wiffleball\ credit\ benefit\ \$175|wiffleball\ credit\ benefits\ \$175|wiffleball\ credit\ benefit\ for\ grandparents|wiffleball\ credit\ benefits\ for\ grandparents|wiffleball\ credit\ benefit\ for\ toddlers|wiffleball\ credit\ benefits\ for\ toddlers|wiffleball\ credit\ benefit\ for\ infants|wiffleball\ credit\ benefits\ for\ infants|wiffleball\ credit\ benefit\ for\ babies|wiffleball\ credit\ benefits\ for\ babies|wiffleball\ credit\ benefit\ for\ teens|wiffleball\ credit\ benefits\ for\ teens|wiffleball\ credit\ benefit\ for\ teenagers|wiffleball\ credit\ benefits\ for\ teenagers|wiffleball\ credit\ benefit\ for\ adults|wiffleball\ credit\ benefits\ for\ adults|wiffleball\ credit\ benefit\ for\ women|wiffleball\ credit\ benefits\ for\ women|wiffleball\ credit\ benefit\ for\ men|wiffleball\ credit\ benefits\ for\ men|wiffleball\ credit\ benefit\ for\ girls|wiffleball\ credit\ benefits\ for\ girls|wiffleball\ credit\ benefit\ for\ boys|wiffleball\ credit\ benefits\ for\ boys|wiffleball\ credit\ benefit\ ticket|wiffleball\ credit\ benefits\ ticket|wiffleball\ credit\ benefits\ voucher|wiffleball\ credit\ benefit\ membership|wiffleball\ credit\ benefits\ membership|wiffleball\ credit\ benefit\ subscription|wiffleball\ credit\ benefits\ subscription|wiffleball\ credit\ benefit\ \$1500|wiffleball\ credit\ benefits\ \$1500|wiffleball\ credit\ benefit\ worth\ \$1500|wiffleball\ credit\ benefits\ worth\ \$1500|wiffleball\ credit\ benefit\ up\ to\ \$1500|wiffleball\ credit\ benefits\ up\ to\ \$1500|wiffleball\ credit\ benefit\ \$225|wiffleball\ credit\ benefits\ \$225|wiffleball\ credit\ benefit\ \$275|wiffleball\ credit\ benefits\ \$275|wiffleball\ credit\ benefit\ is\ included|wiffleball\ credit\ benefits\ are\ included|wiffleball\ credit\ benefit\ is\ provided|wiffleball\ credit\ benefits\ are\ provided|wiffleball\ credit\ benefit\ \-\ included|wiffleball\ credit\ benefits\ \-\ included|wiffleball\ credit\ benefit\ \-\ provided|wiffleball\ credit\ benefits\ \-\ provided|a\ monthly\ wiffleball\ credit\ benefit|a\ monthly\ wiffleball\ credit\ benefits|the\ monthly\ wiffleball\ credit\ benefit|wiffleball\ credit\ benefit\ per\ month|wiffleball\ credit\ benefits\ per\ month|wiffleball\ credit\ benefit\ per\ year|wiffleball\ credit\ benefits\ per\ year|wiffleball\ credit\ benefit\ \(worth\ \$100\)|wiffleball\ credit\ benefits\ \(worth\ \$100\)|wiffleball\ credit\ benefit\ \&\ more|wiffleball\ credit\ benefits\ \&\ more|wiffleball\ credit\ benefit\ from\ day\ one|wiffleball\ credit\ benefits\ from\ day\ one|wiffleball\ credit\ benefit\ for\ every\ employee|wiffleball\ credit\ benefits\ for\ every\ employee|wiffleball\ credit\ benefit\ for\ each\ employee|wiffleball\ credit\ benefits\ for\ each\ employee|wiffleball\ credit\ benefit\ for\ every\ worker|wiffleball\ credit\ benefits\ for\ every\ worker|wiffleball\ credit\ benefit\ for\ each\ worker|wiffleball\ credit\ benefits\ for\ each\ worker|wiffleball\ credit\ benefit\ for\ employee|wiffleball\ credit\ benefits\ for\ employee|wiffleball\ credit\ benefit\ for\ worker|wiffleball\ credit\ benefits\ for\ worker|wiffleball\ credit\ benefit\ for\ all\ the\ staff|wiffleball\ credit\ benefits\ for\ all\ the\ staff|wiffleball\ credit\ benefit\ for\ all\ the\ employees|wiffleball\ credit\ benefits\ for\ all\ the\ employees|wiffleball\ credit\ benefit\ perks|wiffleball\ credit\ benefits\ perks|wiffleball\ credit\ benefit\ weekly|wiffleball\ credit\ benefits\ weekly|wiffleball\ credit\ benefit\ \$700|wiffleball\ credit\ benefits\ \$700|wiffleball\ credit\ benefit\ \$500|wiffleball\ credit\ benefits\ \$500|wiffleball\ credit\ benefit\ worth\ \$950|wiffleball\ credit\ benefits\ worth\ \$950|wiffleball\ credit\ benefit\ worth\ \$700|wiffleball\ credit\ benefits\ worth\ \$700|wiffleball\ credit\ benefit\ up\ to\ \$700|wiffleball\ credit\ benefits\ up\ to\ \$700|wiffleball\ credit\ benefit\ for\ sons|wiffleball\ credit\ benefits\ for\ sons|wiffleball\ credit\ benefit\ for\ daughters|wiffleball\ credit\ benefits\ for\ daughters|wiffleball\ credit\ benefit\ for\ siblings|wiffleball\ credit\ benefits\ for\ siblings|wiffleball\ credit\ benefit\ for\ brothers|wiffleball\ credit\ benefits\ for\ brothers|wiffleball\ credit\ benefit\ for\ sisters|wiffleball\ credit\ benefits\ for\ sisters|wiffleball\ credit\ benefit\ for\ husbands|wiffleball\ credit\ benefits\ for\ husbands|wiffleball\ credit\ benefit\ for\ wives|wiffleball\ credit\ benefits\ for\ wives|wiffleball\ credit\ benefit\ for\ grandchildren|wiffleball\ credit\ benefits\ for\ grandchildren|wiffleball\ credit\ benefit\ for\ nieces|wiffleball\ credit\ benefits\ for\ nieces|wiffleball\ credit\ benefit\ for\ nephews|wiffleball\ credit\ benefits\ for\ nephews|wiffleball\ credit\ benefit\ for\ uncles|wiffleball\ credit\ benefits\ for\ uncles|wiffleball\ credit\ benefit\ for\ aunts|wiffleball\ credit\ benefits\ for\ aunts|wiffleball\ credit\ benefit\ for\ cousins|wiffleball\ credit\ benefits\ for\ cousins|wiffleball\ credit\ benefit\ wallet|wiffleball\ credit\ benefits\ wallet|wiffleball\ credit\ benefit\ gift|wiffleball\ credit\ benefits\ gift|wiffleball\ credit\ benefit\ coupon|wiffleball\ credit\ benefits\ coupon|wiffleball\ credit\ benefit\ deal|wiffleball\ credit\ benefits\ deal|wiffleball\ credit\ benefit\ credit\ card|wiffleball\ credit\ benefits\ credit\ card|wiffleball\ credit\ benefit\ gift\ card|wiffleball\ credit\ benefits\ gift\ card|wiffleball\ credit\ benefit\ \$2000|wiffleball\ credit\ benefits\ \$2000|wiffleball\ credit\ benefit\ worth\ \$2000|wiffleball\ credit\ benefits\ worth\ \$2000|wiffleball\ credit\ benefit\ up\ to\ \$2000|wiffleball\ credit\ benefits\ up\ to\ \$2000|wiffleball\ credit\ benefit\ \$325|wiffleball\ credit\ benefits\ \$325|wiffleball\ credit\ benefit\ \$375|wiffleball\ credit\ benefits\ \$375|wiffleball\ credit\ benefit…|wiffleball\ credit\ benefits…|wiffleball\ credit\ benefit\ …|wiffleball\ credit\ benefits\ …|wiffleball\ credit\ benefit\-|wiffleball\ credit\ benefits\-|wiffleball\ credit\ benefit\ \-|wiffleball\ credit\ benefits\ \-|wiffleball\ credit\ benefit–|wiffleball\ credit\ benefits–|wiffleball\ credit\ benefit—|wiffleball\ credit\ benefits—|wiffleball\ credit\ benefit\ wallet\ for\ employees|wiffleball\ credit\ benefits\ wallet\ for\ employees|wiffleball\ credit\ benefit\ wallet\ for\ staff|wiffleball\ credit\ benefits\ wallet\ for\ staff|wiffleball\ credit\ benefit\ for\ in\-laws|wiffleball\ credit\ benefits\ for\ in\-laws|wiffleball\ credit\ benefit\ for\ stepchildren|wiffleball\ credit\ benefits\ for\ stepchildren|wiffleball\ credit\ benefit\ for\ stepkids|wiffleball\ credit\ benefits\ for\ stepkids|wiffleball\ credit\ benefit\ for\ foster\ children|wiffleball\ credit\ benefits\ for\ foster\ children|wiffleball\ credit\ benefit\ for\ adopted\ children|wiffleball\ credit\ benefits\ for\ adopted\ children|wiffleball\ credit\ benefit\ for\ godchildren|wiffleball\ credit\ benefits\ for\ godchildren|wiffleball\ credit\ benefit\ for\ grandsons|wiffleball\ credit\ benefits\ for\ grandsons|wiffleball\ credit\ benefit\ for\ granddaughters|wiffleball\ credit\ benefits\ for\ granddaughters|wiffleball\ credit\ benefit\ for\ great\-grandchildren|wiffleball\ credit\ benefits\ for\ great\-grandchildren|wiffleball\ credit\ benefit\ for\ parents\-in\-law|wiffleball\ credit\ benefits\ for\ parents\-in\-law|wiffleball\ credit\ benefit\ for\ mothers\-in\-law|wiffleball\ credit\ benefits\ for\ mothers\-in\-law|wiffleball\ credit\ benefit\ for\ fathers\-in\-law|wiffleball\ credit\ benefits\ for\ fathers\-in\-law|wiffleball\ credit\ benefit\ for\ sisters\-in\-law|wiffleball\ credit\ benefits\ for\ sisters\-in\-law|wiffleball\ credit\ benefit\ for\ brothers\-in\-law|wiffleball\ credit\ benefits\ for\ brothers\-in\-law|wiffleball\ credit\ benefit\ check|wiffleball\ credit\ benefits\ check|wiffleball\ credit\ benefit\ payout|wiffleball\ credit\ benefits\ payout|wiffleball\ credit\ benefit\ app|wiffleball\ credit\ benefits\ app|wiffleball\ credit\ benefit\ portal|wiffleball\ credit\ benefits\ portal|wiffleball\ credit\ benefit\ account|wiffleball\ credit\ benefits\ account|wiffleball\ credit\ benefit\ balance|wiffleball\ credit\ benefits\ balance|wiffleball\ credit\ benefit\ \$2500|wiffleball\ credit\ benefits\ \$2500|wiffleball\ credit\ benefit\ worth\ \$2500|wiffleball\ credit\ benefits\ worth\ \$2500|wiffleball\ credit\ benefit\ up\ to\ \$2500|wiffleball\ credit\ benefits\ up\ to\ \$2500|wiffleball\ credit\ benefit\ \$100|wiffleball\ credit\ benefits\ \$100|wiffleball\ credit\ benefit\ \$425|wiffleball\ credit\ benefits\ \$425|wiffleball\ credit\ benefit\ \$475|wiffleball\ credit\ benefits\ \$475|wiffleball\ credit\ benefit\ each\ month|wiffleball\ credit\ benefits\ each\ month|wiffleball\ credit\ benefit\ every\ month|wiffleball\ credit\ benefits\ every\ month|wiffleball\ credit\ benefit\ each\ year|wiffleball\ credit\ benefits\ each\ year|wiffleball\ credit\ benefit\ every\ year|wiffleball\ credit\ benefits\ every\ year|wiffleball\ credit\ benefit\ each\ week|wiffleball\ credit\ benefits\ each\ week|wiffleball\ credit\ benefit\ every\ week|wiffleball\ credit\ benefits\ every\ week|wiffleball\ credit\ benefit\ each\ day|wiffleball\ credit\ benefits\ each\ day|wiffleball\ credit\ benefit\ every\ day|wiffleball\ credit\ benefits\ every\ day|wiffleball\ credit\ benefit\ per\ week|wiffleball\ credit\ benefits\ per\ week|wiffleball\ credit\ benefit\ per\ day|wiffleball\ credit\ benefits\ per\ day|wiffleball\ credit\ benefit;|wiffleball\ credit\ benefits;|wiffleball\ credit\ benefit,|wiffleball\ credit\ benefits,|wiffleball\ credit\ benefit\ check\ for\ employees|wiffleball\ credit\ benefits\ check\ for\ employees|wiffleball\ credit\ benefit\ account\ for\ staff|wiffleball\ credit\ benefits\ account\ for\ staff|free\ wiffleball\ credit\ benefits\ for\ all\ staff|free\ wiffleball\ credit\ benefit\ for\ all\ employees|free\ wiffleball\ credit\ benefits\ for\ all\ employees|free\ wiffleball\ credit\ benefits\ for\ team|free\ wiffleball\ credit\ benefit\ for\ volunteers|free\ wiffleball\ credit\ benefits\ for\ volunteers|free\ wiffleball\ credit\ benefit\ for\ workers|free\ wiffleball\ credit\ benefits\ for\ workers|free\ wiffleball\ credit\ benefit\ for\ everyone|free\ wiffleball\ credit\ benefits\ for\ everyone|free\ wiffleball\ credit\ benefit\ for\ team\ members|free\ wiffleball\ credit\ benefits\ for\ team\ members|free\ wiffleball\ credit\ benefit\ for\ colleagues|free\ wiffleball\ credit\ benefits\ for\ colleagues|includes\ wiffleball\ credit\ benefit\ for\ staff|includes\ wiffleball\ credit\ benefits\ for\ staff|includes\ wiffleball\ credit\ benefit\ for\ employees|includes\ wiffleball\ credit\ benefits\ for\ employees|includes\ wiffleball\ credit\ benefit\ for\ all\ staff|includes\ wiffleball\ credit\ benefits\ for\ all\ staff|includes\ wiffleball\ credit\ benefit\ for\ all\ employees|includes\ wiffleball\ credit\ benefits\ for\ all\ employees|includes\ wiffleball\ credit\ benefit\ for\ team|includes\ wiffleball\ credit\ benefits\ for\ team|includes\ wiffleball\ credit\ benefit\ for\ volunteers|includes\ wiffleball\ credit\ benefits\ for\ volunteers|includes\ wiffleball\ credit\ benefit\ for\ workers|includes\ wiffleball\ credit\ benefits\ for\ workers|includes\ wiffleball\ credit\ benefit\ for\ everyone|includes\ wiffleball\ credit\ benefits\ for\ everyone|includes\ wiffleball\ credit\ benefit\ for\ team\ members|includes\ wiffleball\ credit\ benefits\ for\ team\ members|includes\ wiffleball\ credit\ benefit\ for\ colleagues|includes\ wiffleball\ credit\ benefits\ for\ colleagues|with\ wiffleball\ credit\ benefit\ for\ staff|with\ wiffleball\ credit\ benefits\ for\ staff|with\ wiffleball\ credit\ benefit\ for\ employees|with\ wiffleball\ credit\ benefits\ for\ employees|with\ wiffleball\ credit\ benefit\ for\ all\ staff|with\ wiffleball\ credit\ benefits\ for\ all\ staff|with\ wiffleball\ credit\ benefit\ for\ all\ employees|with\ wiffleball\ credit\ benefits\ for\ all\ employees|with\ wiffleball\ credit\ benefit\ for\ team|with\ wiffleball\ credit\ benefits\ for\ team|with\ wiffleball\ credit\ benefit\ for\ volunteers|with\ wiffleball\ credit\ benefits\ for\ volunteers|with\ wiffleball\ credit\ benefit\ for\ workers|with\ wiffleball\ credit\ benefits\ for\ workers|with\ wiffleball\ credit\ benefit\ for\ everyone|with\ wiffleball\ credit\ benefits\ for\ everyone|with\ wiffleball\ credit\ benefit\ for\ team\ members|with\ wiffleball\ credit\ benefits\ for\ team\ members|with\ wiffleball\ credit\ benefit\ for\ colleagues|with\ wiffleball\ credit\ benefits\ for\ colleagues|our\ wiffleball\ credit\ benefits\ for\ employees|our\ wiffleball\ credit\ benefit\ for\ all\ staff|our\ wiffleball\ credit\ benefits\ for\ all\ staff|our\ wiffleball\ credit\ benefit\ for\ all\ employees|our\ wiffleball\ credit\ benefits\ for\ all\ employees|our\ wiffleball\ credit\ benefits\ for\ team|our\ wiffleball\ credit\ benefit\ for\ volunteers|our\ wiffleball\ credit\ benefits\ for\ volunteers|our\ wiffleball\ credit\ benefit\ for\ workers|our\ wiffleball\ credit\ benefits\ for\ workers|our\ wiffleball\ credit\ benefit\ for\ everyone|our\ wiffleball\ credit\ benefits\ for\ everyone|our\ wiffleball\ credit\ benefit\ for\ team\ members|our\ wiffleball\ credit\ benefits\ for\ team\ members|our\ wiffleball\ credit\ benefit\ for\ colleagues|our\ wiffleball\ credit\ benefits\ for\ colleagues|your\ wiffleball\ credit\ benefits\ for\ staff|your\ wiffleball\ credit\ benefit\ for\ employees|your\ wiffleball\ credit\ benefits\ for\ employees|your\ wiffleball\ credit\ benefit\ for\ all\ staff|your\ wiffleball\ credit\ benefits\ for\ all\ staff|your\ wiffleball\ credit\ benefit\ for\ all\ employees|your\ wiffleball\ credit\ benefits\ for\ all\ employees|your\ wiffleball\ credit\ benefit\ for\ team|your\ wiffleball\ credit\ benefits\ for\ team|your\ wiffleball\ credit\ benefit\ for\ volunteers|your\ wiffleball\ credit\ benefits\ for\ volunteers|your\ wiffleball\ credit\ benefit\ for\ workers|your\ wiffleball\ credit\ benefits\ for\ workers|your\ wiffleball\ credit\ benefit\ for\ everyone|your\ wiffleball\ credit\ benefits\ for\ everyone|your\ wiffleball\ credit\ benefit\ for\ team\ members|your\ wiffleball\ credit\ benefits\ for\ team\ members|your\ wiffleball\ credit\ benefit\ for\ colleagues|your\ wiffleball\ credit\ benefits\ for\ colleagues|wiffleball\ credit\ benefit\ for\ widows|wiffleball\ credit\ benefits\ for\ widows|wiffleball\ credit\ benefit\ for\ widowers|wiffleball\ credit\ benefits\ for\ widowers|wiffleball\ credit\ benefit\ for\ orphans|wiffleball\ credit\ benefits\ for\ orphans|wiffleball\ credit\ benefit\ for\ foster\ parents|wiffleball\ credit\ benefits\ for\ foster\ parents|wiffleball\ credit\ benefit\ for\ single\ parents|wiffleball\ credit\ benefits\ for\ single\ parents|wiffleball\ credit\ benefit\ for\ new\ parents|wiffleball\ credit\ benefits\ for\ new\ parents|wiffleball\ credit\ benefit\ for\ expecting\ mothers|wiffleball\ credit\ benefits\ for\ expecting\ mothers|wiffleball\ credit\ benefit\ for\ pregnant\ women|wiffleball\ credit\ benefits\ for\ pregnant\ women|wiffleball\ credit\ benefit\ helpline|wiffleball\ credit\ benefits\ helpline|wiffleball\ credit\ benefit\ hotline|wiffleball\ credit\ benefits\ hotline|wiffleball\ credit\ benefit\ center|wiffleball\ credit\ benefits\ center|wiffleball\ credit\ benefit\ centre|wiffleball\ credit\ benefits\ centre|wiffleball\ credit\ benefit\ office|wiffleball\ credit\ benefits\ office|wiffleball\ credit\ benefit\ desk|wiffleball\ credit\ benefits\ desk|wiffleball\ credit\ benefit\ line|wiffleball\ credit\ benefits\ line|wiffleball\ credit\ benefit\ \$3000|wiffleball\ credit\ benefits\ \$3000|wiffleball\ credit\ benefit\ worth\ \$3000|wiffleball\ credit\ benefits\ worth\ \$3000|wiffleball\ credit\ benefit\ up\ to\ \$3000|wiffleball\ credit\ benefits\ up\ to\ \$3000|wiffleball\ credit\ benefit\ \$525|wiffleball\ credit\ benefits\ \$525|wiffleball\ credit\ benefit\ \$575|wiffleball\ credit\ benefits\ \$575|wiffleball\ credit\ benefit\ twice\ a\ month|wiffleball\ credit\ benefits\ twice\ a\ month|wiffleball\ credit\ benefit\ twice\ a\ year|wiffleball\ credit\ benefits\ twice\ a\ year|wiffleball\ credit\ benefit\ once\ a\ month|wiffleball\ credit\ benefits\ once\ a\ month|wiffleball\ credit\ benefit\ once\ a\ year|wiffleball\ credit\ benefits\ once\ a\ year|wiffleball\ credit\ benefit\.\.|wiffleball\ credit\ benefits\.\.|free\ wiffleball\-credit\ benefit|free\ wiffleball\-credit\ benefits|includes\ wiffleball\-credit\ benefit|includes\ wiffleball\-credit\ benefits|with\ wiffleball\-credit\ benefit|with\ wiffleball\-credit\ benefits|our\ wiffleball\-credit\ benefit|our\ wiffleball\-credit\ benefits|your\ wiffleball\-credit\ benefit|your\ wiffleball\-credit\ benefits|a\ wiffleball\-credit\ benefits|the\ wiffleball\-credit\ benefit|monthly\ wiffleball\-credit\ benefit|monthly\ wiffleball\-credit\ benefits|annual\ wiffleball\-credit\ benefit|annual\ wiffleball\-credit\ benefits|generous\ wiffleball\-credit\ benefit|generous\ wiffleball\-credit\ benefits|paid\ wiffleball\-credit\ benefit|paid\ wiffleball\-credit\ benefits|wiffleball\-credit\ benefits\ for\ employees|wiffleball\-credit\ benefits\ for\ all\ staff|wiffleball\-credit\ benefits\ for\ all\ employees|wiffleball\-credit\ benefits\ for\ team|wiffleball\-credit\ benefit\ for\ volunteers|wiffleball\-credit\ benefits\ for\ volunteers|wiffleball\-credit\ benefit\ for\ workers|wiffleball\-credit\ benefits\ for\ workers|wiffleball\-credit\ benefit\ for\ everyone|wiffleball\-credit\ benefits\ for\ everyone|wiffleball\-credit\ benefit\ for\ team\ members|wiffleball\-credit\ benefits\ for\ team\ members|wiffleball\-credit\ benefit\ for\ colleagues|wiffleball\-credit\ benefits\ for\ colleagues|wiffleball\-credit\ benefit\ for\ contractors|wiffleball\-credit\ benefits\ for\ contractors|wiffleball\-credit\ benefit\ for\ interns|wiffleball\-credit\ benefits\ for\ interns|wiffleball\-credit\ benefit\ package|wiffleball\-credit\ benefits\ package|wiffleball\-credit\ benefit\ scheme|wiffleball\-credit\ benefits\ scheme|wiffleball\-credit\ benefit\ policy|wiffleball\-credit\ benefits\ policy|wiffleball\-credit\ benefit\ perk|wiffleball\-credit\ benefits\ perk|wiffleball\-credit\ benefit\ options|wiffleball\-credit\ benefits\ options|wiffleball\ credit\ benefit\ \$3500|wiffleball\ credit\ benefits\ \$3500|wiffleball\ credit\ benefit\ worth\ \$3500|wiffleball\ credit\ benefits\ worth\ \$3500|wiffleball\ credit\ benefit\ up\ to\ \$3500|wiffleball\ credit\ benefits\ up\ to\ \$3500|wiffleball\ credit\ benefit\ \$625|wiffleball\ credit\ benefits\ \$625|wiffleball\ credit\ benefit\ \$675|wiffleball\ credit\ benefits\ \$675|wiffleball\ credit\ benefit\ for\ stepparents|wiffleball\ credit\ benefits\ for\ stepparents|wiffleball\ credit\ benefit\ for\ stepmothers|wiffleball\ credit\ benefits\ for\ stepmothers|wiffleball\ credit\ benefit\ for\ stepfathers|wiffleball\ credit\ benefits\ for\ stepfathers|wiffleball\ credit\ benefit\ for\ godparents|wiffleball\ credit\ benefits\ for\ godparents|wiffleball\ credit\ benefit\ for\ godmothers|wiffleball\ credit\ benefits\ for\ godmothers|wiffleball\ credit\ benefit\ for\ godfathers|wiffleball\ credit\ benefits\ for\ godfathers|wiffleball\ credit\ benefit\ for\ boyfriends|wiffleball\ credit\ benefits\ for\ boyfriends|wiffleball\ credit\ benefit\ for\ girlfriends|wiffleball\ credit\ benefits\ for\ girlfriends|wiffleball\ credit\ benefit\ marketplace|wiffleball\ credit\ benefits\ marketplace|wiffleball\ credit\ benefit\ store|wiffleball\ credit\ benefits\ store|wiffleball\ credit\ benefit\ shop|wiffleball\ credit\ benefits\ shop|wiffleball\ credit\ benefit\ catalog|wiffleball\ credit\ benefits\ catalog|wiffleball\ credit\ benefit\ catalogue|wiffleball\ credit\ benefits\ catalogue|wiffleball\ credit\ benefit\ directory|wiffleball\ credit\ benefits\ directory|wiffleball\ credit\ benefit\ guide|wiffleball\ credit\ benefits\ guide|wiffleball\ credit\ benefit\ handbook|wiffleball\ credit\ benefits\ handbook|wiffleball\ credit\ benefit\ every\ other\ month|wiffleball\ credit\ benefits\ every\ other\ month|wiffleball\ credit\ benefit\ every\ other\ year|wiffleball\ credit\ benefits\ every\ other\ year|wiffleball\ credit\ benefit\ every\ other\ week|wiffleball\ credit\ benefits\ every\ other\ week|wiffleball\ credit\ benefit\ twice\ weekly|wiffleball\ credit\ benefits\ twice\ weekly|wiffleball\ credit\ benefit\ twice\ monthly|wiffleball\ credit\ benefits\ twice\ monthly|wiffleball\ credit\ benefit\ twice\ yearly|wiffleball\ credit\ benefits\ twice\ yearly|wiffleball\ credit\ benefit\ once\ weekly|wiffleball\ credit\ benefits\ once\ weekly|wiffleball\ credit\ benefits\.\.\.|"wiffleball\ credit\ benefit"|"wiffleball\ credit\ benefits"|'wiffleball\ credit\ benefit'|'wiffleball\ credit\ benefits'|“wiffleball\ credit\ benefit”|“wiffleball\ credit\ benefits”|‘wiffleball\ credit\ benefit’|‘wiffleball\ credit\ benefits’|\[wiffleball\ credit\ benefit\]|\[wiffleball\ credit\ benefits\]|\{wiffleball\ credit\ benefit\}|\{wiffleball\ credit\ benefits\}|«wiffleball\ credit\ benefit»|«wiffleball\ credit\ benefits»|\(wiffleball\ credit\ benefit|\(wiffleball\ credit\ benefits|\[wiffleball\ credit\ benefit|\[wiffleball\ credit\ benefits|wiffleball​\ credit\ benefit|wiffleball​\ credit\ benefits|wiffleball\ credit\ bene​fit|wiffleball\ credit\ bene​fits|wiffleball‌\ credit\ benefit|wiffleball‌\ credit\ benefits|wiffleball\ credit\ bene‌fit|wiffleball\ credit\ bene‌fits|wiffleball‍\ credit\ benefit|wiffleball‍\ credit\ benefits|wiffleball\ credit\ bene‍fit|wiffleball\ credit\ bene‍fits|wiffleball­\ credit\ benefit|wiffleball­\ credit\ benefits|wiffleball\ credit\ bene­fit|wiffleball\ credit\ bene­fits|wiffleball⁠\ credit\ benefit|wiffleball⁠\ credit\ benefits|wiffleball\ credit\ bene⁠fit|wiffleball\ credit\ bene⁠fits|wiffleball﻿\ credit\ benefit|wiffleball﻿\ credit\ benefits|wiffleball\ credit\ bene﻿fit|wiffleball\ credit\ bene﻿fits|wiffleball\ credit\ benefit\ \&\ perks|wiffleball\ credit\ benefits\ \&\ perks|wiffleball\ credit\ benefit\ \+\ perks|wiffleball\ credit\ benefits\ \+\ perks|wiffleball\ credit\ benefit\ \&\ benefits|wiffleball\ credit\ benefits\ \&\ benefits|wiffleball\ credit\ benefit\ \+\ benefits|wiffleball\ credit\ benefits\ \+\ benefits|wiffleball\ credit\ benefit\ \&\ extras|wiffleball\ credit\ benefits\ \&\ extras|wiffleball\ credit\ benefit\ \+\ extras|wiffleball\ credit\ benefits\ \+\ extras|plus\ wiffleball\ credit\ benefit|plus\ wiffleball\ credit\ benefits|plus\ wiffleball\ credit\ benefit\ program|plus\ wiffleball\ credit\ benefits\ program|also\ wiffleball\ credit\ benefit|also\ wiffleball\ credit\ benefits|also\ wiffleball\ credit\ benefit\ program|also\ wiffleball\ credit\ benefits\ program|our\ wiffleball\ credit\ benefit\ scheme|our\ wiffleball\ credit\ benefits\ scheme|our\ wiffleball\ credit\ benefit\ perk|our\ wiffleball\ credit\ benefits\ perk|your\ wiffleball\ credit\ benefits\ program|your\ wiffleball\ credit\ benefits\ plan|your\ wiffleball\ credit\ benefit\ package|your\ wiffleball\ credit\ benefits\ package|your\ wiffleball\ credit\ benefit\ scheme|your\ wiffleball\ credit\ benefits\ scheme|your\ wiffleball\ credit\ benefit\ perk|your\ wiffleball\ credit\ benefits\ perk|the\ wiffleball\ credit\ benefits\ program|the\ wiffleball\ credit\ benefits\ scheme|the\ wiffleball\ credit\ benefits\ perk|a\ wiffleball\ credit\ benefits\ scheme|a\ wiffleball\ credit\ benefits\ perk|free\ wiffleball\ credit\ benefit\ package|free\ wiffleball\ credit\ benefits\ package|free\ wiffleball\ credit\ benefit\ scheme|free\ wiffleball\ credit\ benefits\ scheme|free\ wiffleball\ credit\ benefit\ perk|free\ wiffleball\ credit\ benefits\ perk|staff\ wiffleball\ credit\ benefits\ program|staff\ wiffleball\ credit\ benefit\ plan|staff\ wiffleball\ credit\ benefits\ plan|staff\ wiffleball\ credit\ benefit\ package|staff\ wiffleball\ credit\ benefits\ package|staff\ wiffleball\ credit\ benefit\ scheme|staff\ wiffleball\ credit\ benefits\ scheme|staff\ wiffleball\ credit\ benefit\ perk|staff\ wiffleball\ credit\ benefits\ perk|employee\ wiffleball\ credit\ benefits\ plan|employee\ wiffleball\ credit\ benefit\ package|employee\ wiffleball\ credit\ benefits\ package|employee\ wiffleball\ credit\ benefit\ scheme|employee\ wiffleball\ credit\ benefits\ scheme|employee\ wiffleball\ credit\ benefit\ perk|employee\ wiffleball\ credit\ benefits\ perk|monthly\ wiffleball\ credit\ benefit\ scheme|monthly\ wiffleball\ credit\ benefits\ scheme|monthly\ wiffleball\ credit\ benefit\ perk|monthly\ wiffleball\ credit\ benefits\ perk|annual\ wiffleball\ credit\ benefits\ program|annual\ wiffleball\ credit\ benefits\ plan|annual\ wiffleball\ credit\ benefits\ package|annual\ wiffleball\ credit\ benefit\ scheme|annual\ wiffleball\ credit\ benefits\ scheme|annual\ wiffleball\ credit\ benefit\ perk|annual\ wiffleball\ credit\ benefits\ perk|generous\ wiffleball\ credit\ benefits\ plan|generous\ wiffleball\ credit\ benefits\ package|generous\ wiffleball\ credit\ benefit\ scheme|generous\ wiffleball\ credit\ benefits\ scheme|generous\ wiffleball\ credit\ benefit\ perk|generous\ wiffleball\ credit\ benefits\ perk|paid\ wiffleball\ credit\ benefit\ program|paid\ wiffleball\ credit\ benefits\ program|paid\ wiffleball\ credit\ benefit\ plan|paid\ wiffleball\ credit\ benefits\ plan|paid\ wiffleball\ credit\ benefit\ package|paid\ wiffleball\ credit\ benefits\ package|paid\ wiffleball\ credit\ benefit\ scheme|paid\ wiffleball\ credit\ benefits\ scheme|paid\ wiffleball\ credit\ benefit\ perk|paid\ wiffleball\ credit\ benefits\ perk|includes\ wiffleball\ credit\ benefit\ program|includes\ wiffleball\ credit\ benefits\ program|includes\ wiffleball\ credit\ benefit\ plan|includes\ wiffleball\ credit\ benefits\ plan|includes\ wiffleball\ credit\ benefit\ package|includes\ wiffleball\ credit\ benefits\ package|includes\ wiffleball\ credit\ benefit\ scheme|includes\ wiffleball\ credit\ benefits\ scheme|includes\ wiffleball\ credit\ benefit\ perk|includes\ wiffleball\ credit\ benefits\ perk|with\ wiffleball\ credit\ benefit\ program|with\ wiffleball\ credit\ benefits\ program|with\ wiffleball\ credit\ benefit\ plan|with\ wiffleball\ credit\ benefits\ plan|with\ wiffleball\ credit\ benefit\ package|with\ wiffleball\ credit\ benefits\ package|with\ wiffleball\ credit\ benefit\ scheme|with\ wiffleball\ credit\ benefits\ scheme|with\ wiffleball\ credit\ benefit\ perk|with\ wiffleball\ credit\ benefits\ perk|wiffleball\ credit\ benefit\ for\ fiances|wiffleball\ credit\ benefits\ for\ fiances|wiffleball\ credit\ benefit\ for\ fiancees|wiffleball\ credit\ benefits\ for\ fiancees|wiffleball\ credit\ benefit\ for\ roommates|wiffleball\ credit\ benefits\ for\ roommates|wiffleball\ credit\ benefit\ for\ housemates|wiffleball\ credit\ benefits\ for\ housemates|wiffleball\ credit\ benefit\ for\ neighbors|wiffleball\ credit\ benefits\ for\ neighbors|wiffleball\ credit\ benefit\ for\ neighbours|wiffleball\ credit\ benefits\ for\ neighbours|wiffleball\ credit\ benefit\ for\ guests|wiffleball\ credit\ benefits\ for\ guests|wiffleball\ credit\ benefit\ for\ visitors|wiffleball\ credit\ benefits\ for\ visitors|wiffleball\ credit\ benefit\ lounge|wiffleball\ credit\ benefits\ lounge|wiffleball\ credit\ benefit\ room|wiffleball\ credit\ benefits\ room|wiffleball\ credit\ benefit\ space|wiffleball\ credit\ benefits\ space|wiffleball\ credit\ benefit\ area|wiffleball\ credit\ benefits\ area|wiffleball\ credit\ benefit\ zone|wiffleball\ credit\ benefits\ zone|wiffleball\ credit\ benefit\ corner|wiffleball\ credit\ benefits\ corner|wiffleball\ credit\ benefit\ hub|wiffleball\ credit\ benefits\ hub|wiffleball\ credit\ benefit\ club|wiffleball\ credit\ benefits\ club|wiffleball\ credit\ benefit\ \$4000|wiffleball\ credit\ benefits\ \$4000|wiffleball\ credit\ benefit\ worth\ \$4000|wiffleball\ credit\ benefits\ worth\ \$4000|wiffleball\ credit\ benefit\ up\ to\ \$4000|wiffleball\ credit\ benefits\ up\ to\ \$4000|wiffleball\ credit\ benefit\ \$725|wiffleball\ credit\ benefits\ \$725|wiffleball\ credit\ benefit\ \$775|wiffleball\ credit\ benefits\ \$775|wiffleball\ credit\ benefit\ every\ fortnight|wiffleball\ credit\ benefits\ every\ fortnight|wiffleball\ credit\ benefit\ fortnightly|wiffleball\ credit\ benefits\ fortnightly|wiffleball\ credit\ benefit\ biweekly|wiffleball\ credit\ benefits\ biweekly|wiffleball\ credit\ benefit\ every\ two\ weeks|wiffleball\ credit\ benefits\ every\ two\ weeks|wiffleball\ credit\ benefit\ every\ two\ months|wiffleball\ credit\ benefits\ every\ two\ months|wiffleball\ credit\ benefit\~|wiffleball\ credit\ benefits\~|wiffleball\ credit\ benefit\*|wiffleball\ credit\ benefits\*|wiffleball\ credit\ benefit\ for\ landlords|wiffleball\ credit\ benefits\ for\ landlords|wiffleball\ credit\ benefit\ for\ landladies|wiffleball\ credit\ benefits\ for\ landladies|wiffleball\ credit\ benefit\ for\ tenants|wiffleball\ credit\ benefits\ for\ tenants|wiffleball\ credit\ benefit\ for\ renters|wiffleball\ credit\ benefits\ for\ renters|wiffleball\ credit\ benefit\ for\ homeowners|wiffleball\ credit\ benefits\ for\ homeowners|wiffleball\ credit\ benefit\ for\ residents|wiffleball\ credit\ benefits\ for\ residents|wiffleball\ credit\ benefit\ for\ occupants|wiffleball\ credit\ benefits\ for\ occupants|wiffleball\ credit\ benefit\ for\ dwellers|wiffleball\ credit\ benefits\ for\ dwellers|wiffleball\ credit\ benefit\ for\ lodgers|wiffleball\ credit\ benefits\ for\ lodgers|wiffleball\ credit\ benefit\ for\ boarders|wiffleball\ credit\ benefits\ for\ boarders|wiffleball\ credit\ benefit\ arena|wiffleball\ credit\ benefits\ arena|wiffleball\ credit\ benefit\ stadium|wiffleball\ credit\ benefits\ stadium|wiffleball\ credit\ benefit\ venue|wiffleball\ credit\ benefits\ venue|wiffleball\ credit\ benefit\ campus|wiffleball\ credit\ benefits\ campus|wiffleball\ credit\ benefit\ facility|wiffleball\ credit\ benefits\ facility|wiffleball\ credit\ benefit\ complex|wiffleball\ credit\ benefits\ complex|wiffleball\ credit\ benefit\ pavilion|wiffleball\ credit\ benefits\ pavilion|wiffleball\ credit\ benefit\ terrace|wiffleball\ credit\ benefits\ terrace|wiffleball\ credit\ benefit\ balcony|wiffleball\ credit\ benefits\ balcony|wiffleball\ credit\ benefit\ deck|wiffleball\ credit\ benefits\ deck|wiffleball\ credit\ benefit\ patio|wiffleball\ credit\ benefits\ patio|wiffleball\ credit\ benefit\ \$4500|wiffleball\ credit\ benefits\ \$4500|wiffleball\ credit\ benefit\ worth\ \$4500|wiffleball\ credit\ benefits\ worth\ \$4500|wiffleball\ credit\ benefit\ up\ to\ \$4500|wiffleball\ credit\ benefits\ up\ to\ \$4500|wiffleball\ credit\ benefit\ \$825|wiffleball\ credit\ benefits\ \$825|wiffleball\ credit\ benefit\ \$875|wiffleball\ credit\ benefits\ \$875|wiffleball\ credit\ benefit\ each\ quarter|wiffleball\ credit\ benefits\ each\ quarter|wiffleball\ credit\ benefit\ per\ quarter|wiffleball\ credit\ benefits\ per\ quarter|wiffleball\ credit\ benefit\ every\ semester|wiffleball\ credit\ benefits\ every\ semester|wiffleball\ credit\ benefit\ each\ semester|wiffleball\ credit\ benefits\ each\ semester|wiffleball\ credit\ benefit\ per\ semester|wiffleball\ credit\ benefits\ per\ semester|wiffleball\ credit\ benefit\ every\ trimester|wiffleball\ credit\ benefits\ every\ trimester|wiffleball\ credit\ benefit\^|wiffleball\ credit\ benefits\^|wiffleball\ credit\ benefit\#|wiffleball\ credit\ benefits\#|wiffleball\ credit\ benefit@|wiffleball\ credit\ benefits@|•wiffleball\ credit\ benefit|•wiffleball\ credit\ benefits|\*\ wiffleball\ credit\ benefit|\*\ wiffleball\ credit\ benefits|>\ wiffleball\ credit\ benefit|>\ wiffleball\ credit\ benefits|—\ wiffleball\ credit\ benefit|—\ wiffleball\ credit\ benefits|–\ wiffleball\ credit\ benefit|–\ wiffleball\ credit\ benefits|enjoy\ wiffleball\ credit\ benefit|enjoy\ wiffleball\ credit\ benefits|enjoy\ wiffleball\ credit\ benefit\ program|enjoy\ wiffleball\ credit\ benefits\ program|get\ wiffleball\ credit\ benefit|get\ wiffleball\ credit\ benefits|get\ wiffleball\ credit\ benefit\ program|get\ wiffleball\ credit\ benefits\ program|receive\ wiffleball\ credit\ benefit|receive\ wiffleball\ credit\ benefits|receive\ wiffleball\ credit\ benefit\ program|receive\ wiffleball\ credit\ benefits\ program|offering\ wiffleball\ credit\ benefit|offering\ wiffleball\ credit\ benefits|offering\ wiffleball\ credit\ benefit\ program|offering\ wiffleball\ credit\ benefits\ program|providing\ wiffleball\ credit\ benefit|providing\ wiffleball\ credit\ benefits|providing\ wiffleball\ credit\ benefit\ program|providing\ wiffleball\ credit\ benefits\ program|featuring\ wiffleball\ credit\ benefit|featuring\ wiffleball\ credit\ benefits|featuring\ wiffleball\ credit\ benefit\ program|featuring\ wiffleball\ credit\ benefits\ program|wiffleball\ credit\ benefit\ \&\ rewards|wiffleball\ credit\ benefits\ \&\ rewards|wiffleball\ credit\ benefit\ \+\ rewards|wiffleball\ credit\ benefits\ \+\ rewards|wiffleball\ credit\ benefit\ \&\ savings|wiffleball\ credit\ benefits\ \&\ savings|wiffleball\ credit\ benefit\ \+\ savings|wiffleball\ credit\ benefits\ \+\ savings|wiffleball\ credit\ benefit\ \&\ discounts|wiffleball\ credit\ benefits\ \&\ discounts|wiffleball\ credit\ benefit\ \+\ discounts|wiffleball\ credit\ benefits\ \+\ discounts|‹wiffleball\ credit\ benefit›|‹wiffleball\ credit\ benefits›|„wiffleball\ credit\ benefit“|„wiffleball\ credit\ benefits“|〈wiffleball\ credit\ benefit〉|〈wiffleball\ credit\ benefits〉|​wiffleball\ credit\ benefit|​wiffleball\ credit\ benefits|wiffleball\ credit\ benefit​|wiffleball\ credit\ benefits​|⁠wiffleball\ credit\ benefit|⁠wiffleball\ credit\ benefits|wiffleball\ credit\ benefit⁠|wiffleball\ credit\ benefits⁠|﻿wiffleball\ credit\ benefit|﻿wiffleball\ credit\ benefits|wiffleball\ credit\ benefit﻿|wiffleball\ credit\ benefits﻿|amazing\ wiffleball\ credit\ benefit|amazing\ wiffleball\ credit\ benefits|amazing\ wiffleball\ credit\ benefit\ program|wonderful\ wiffleball\ credit\ benefit|wonderful\ wiffleball\ credit\ benefits|wonderful\ wiffleball\ credit\ benefit\ program|outstanding\ wiffleball\ credit\ benefit|outstanding\ wiffleball\ credit\ benefits|outstanding\ wiffleball\ credit\ benefit\ program|exceptional\ wiffleball\ credit\ benefit|exceptional\ wiffleball\ credit\ benefits|exceptional\ wiffleball\ credit\ benefit\ program|special\ wiffleball\ credit\ benefit|special\ wiffleball\ credit\ benefits|special\ wiffleball\ credit\ benefit\ program|unique\ wiffleball\ credit\ benefit|unique\ wiffleball\ credit\ benefits|unique\ wiffleball\ credit\ benefit\ program|\$200\ wiffleball\ credit\ benefit|\$200\ wiffleball\ credit\ benefits|\$500\ wiffleball\ credit\ benefit|\$500\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ up\ to\ \$500|wiffleball\ credit\ benefits\ up\ to\ \$500|wiffleball\ credit\ benefit\ on\ fridays|wiffleball\ credit\ benefits\ on\ fridays|wiffleball\ credit\ benefit\ on\ weekends|wiffleball\ credit\ benefits\ on\ weekends|wiffleball\ credit\ benefit\ every\ friday|wiffleball\ credit\ benefit\ each\ friday|wiffleball\ credit\ benefit\ for\ athletes|wiffleball\ credit\ benefits\ for\ athletes|wiffleball\ credit\ benefit\ for\ players|wiffleball\ credit\ benefits\ for\ players|wiffleball\ credit\ benefit\ for\ coaches|wiffleball\ credit\ benefits\ for\ coaches|wiffleball\ credit\ benefit\ for\ referees|wiffleball\ credit\ benefits\ for\ referees|wiffleball\ credit\ benefit\ for\ spectators|wiffleball\ credit\ benefits\ for\ spectators|wiffleball\ credit\ benefit\ for\ fans|wiffleball\ credit\ benefits\ for\ fans|wiffleball\ credit\ benefit\ for\ supporters|wiffleball\ credit\ benefits\ for\ supporters|wiffleball\ credit\ benefit\ field|wiffleball\ credit\ benefits\ field|wiffleball\ credit\ benefit\ court|wiffleball\ credit\ benefits\ court|wiffleball\ credit\ benefit\ pitch|wiffleball\ credit\ benefits\ pitch|wiffleball\ credit\ benefit\ rink|wiffleball\ credit\ benefits\ rink|wiffleball\ credit\ benefit\ pool|wiffleball\ credit\ benefits\ pool|wiffleball\ credit\ benefit\ track|wiffleball\ credit\ benefits\ track|wiffleball\ credit\ benefit\ trail|wiffleball\ credit\ benefits\ trail|wiffleball\ credit\ benefit\ beach|wiffleball\ credit\ benefits\ beach|wiffleball\ credit\ benefit\ \$5500|wiffleball\ credit\ benefits\ \$5500|wiffleball\ credit\ benefit\ worth\ \$5500|wiffleball\ credit\ benefits\ worth\ \$5500|wiffleball\ credit\ benefit\ up\ to\ \$5500|wiffleball\ credit\ benefits\ up\ to\ \$5500|wiffleball\ credit\ benefit\ \$1025|wiffleball\ credit\ benefits\ \$1025|wiffleball\ credit\ benefit\ \$1075|wiffleball\ credit\ benefits\ \$1075|wiffleball\ credit\ benefit\ each\ season|wiffleball\ credit\ benefits\ each\ season|wiffleball\ credit\ benefit\ per\ season|wiffleball\ credit\ benefits\ per\ season|wiffleball\ credit\ benefit\ every\ term|wiffleball\ credit\ benefits\ every\ term|wiffleball\ credit\ benefit\ each\ term|wiffleball\ credit\ benefits\ each\ term|wiffleball\ credit\ benefit\ per\ term|wiffleball\ credit\ benefits\ per\ term|join\ wiffleball\ credit\ benefit|join\ wiffleball\ credit\ benefits|try\ wiffleball\ credit\ benefit|try\ wiffleball\ credit\ benefits|book\ wiffleball\ credit\ benefit|book\ wiffleball\ credit\ benefits|reserve\ wiffleball\ credit\ benefit|reserve\ wiffleball\ credit\ benefits|schedule\ wiffleball\ credit\ benefit|schedule\ wiffleball\ credit\ benefits|attend\ wiffleball\ credit\ benefit|attend\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefit\ \&\ prizes|wiffleball\ credit\ benefits\ \&\ prizes|wiffleball\ credit\ benefit\ \+\ prizes|wiffleball\ credit\ benefits\ \+\ prizes|wiffleball\ credit\ benefit\ \&\ gifts|wiffleball\ credit\ benefits\ \&\ gifts|wiffleball\ credit\ benefit\ \+\ gifts|wiffleball\ credit\ benefits\ \+\ gifts|wiffleball\ credit\ benefit\ \&\ treats|wiffleball\ credit\ benefits\ \&\ treats|wiffleball\ credit\ benefit\ \+\ treats|wiffleball\ credit\ benefits\ \+\ treats|〔wiffleball\ credit\ benefit〕|〔wiffleball\ credit\ benefits〕|『wiffleball\ credit\ benefit』|『wiffleball\ credit\ benefits』|wiffleball\ credit\ benefit_|wiffleball\ credit\ benefits_|wiffleball\ credit\ benefit>|wiffleball\ credit\ benefits>|our\ weekly\ wiffleball\ credit\ benefit|our\ weekly\ wiffleball\ credit\ benefits|our\ monthly\ wiffleball\ credit\ benefit|our\ monthly\ wiffleball\ credit\ benefits|wiffleball\ credit\ benefits\ of\ \$75|weekly\ wiffleball\ credit\ benefits\ package|wiffleball\ credit\ benefit\ for\ casual\ staff|wiffleball\ credit\ benefits\ for\ casual\ staff|wiffleball\ credit\ benefit\ for\ agency\ staff|wiffleball\ credit\ benefits\ for\ agency\ staff|wiffleball\ credit\ benefit\ for\ associates|wiffleball\ credit\ benefits\ for\ associates|wiffleball\ credit\ benefit\ for\ consultants|wiffleball\ credit\ benefits\ for\ consultants|wiffleball\ credit\ benefit\ for\ bar\ staff|wiffleball\ credit\ benefits\ for\ bar\ staff|wiffleball\ credit\ benefit\ for\ leadership|wiffleball\ credit\ benefits\ for\ leadership|wiffleball\ credit\ benefit\ for\ supervisors|wiffleball\ credit\ benefits\ for\ supervisors|wiffleball\ credit\ benefit\ of\ 200\ dollars|wiffleball\ credit\ benefits\ of\ 200\ dollars|wiffleball\ credit\ benefit\ for\ employees\ only|wiffleball\ credit\ benefits\ for\ employees\ only|wiffleball\ credit\ benefit\ up\ to\ \$50|wiffleball\ credit\ benefits\ up\ to\ \$50|wiffleball\ credit\ benefit\ \-\ free|wiffleball\ credit\ benefits\ \-\ free|wiffleball\ credit\ benefit\ starting\ now|wiffleball\ credit\ benefits\ starting\ now|unlimited\ wiffleball\ credit\ benefit|unlimited\ wiffleball\ credit\ benefits|unlimited\ wiffleball\ credit\ benefit\ program|full\ wiffleball\ credit\ benefit|full\ wiffleball\ credit\ benefits|full\ wiffleball\ credit\ benefit\ program|comprehensive\ wiffleball\ credit\ benefit|comprehensive\ wiffleball\ credit\ benefits|comprehensive\ wiffleball\ credit\ benefit\ program|onsite\ wiffleball\ credit\ benefit|onsite\ wiffleball\ credit\ benefits|onsite\ wiffleball\ credit\ benefit\ program|on\-site\ wiffleball\ credit\ benefit|on\-site\ wiffleball\ credit\ benefits|on\-site\ wiffleball\ credit\ benefit\ program|wiffleball\ credit\ benefit\ programme|wiffleball\ credit\ benefits\ programme|wiffleball\ credit\ benefit\ programmes|wiffleball\ credit\ benefit\ \(annual\)|wiffleball\ credit\ benefits\ \(annual\)|wiffleball\ credit\ benefit\ covered|wiffleball\ credit\ benefits\ covered|wiffleball\ credit\ benefit\ upon\ joining|wiffleball\ credit\ benefits\ upon\ joining|wiffleball\ credit\ benefit\ on\ joining|wiffleball\ credit\ benefit\ when\ you\ join|wiffleball\ credit\ benefit\ program:|wiffleball\ credit\ benefit\ program\?|wiffleball\ credit\ benefits\ program:|\*\*wiffleball\ credit\ benefit\ program\*\*|\*wiffleball\ credit\ benefit\ program\*|wiffleball\ credit\ benefit\ deals|wiffleball\ credit\ benefit\ offers|wiffleball\ credit\ benefits\ deals|wiffleball\ credit\ benefits\ offers|wiffleball\ credit\ benefit\ included\?|wiffleball\ credit\ benefits\ included\?|wiffleball\ credit\ benefit\ guaranteed|wiffleball\ credit\ benefits\ guaranteed|wiffleball\ credit\ benefit\ on\ us|wiffleball\ credit\ benefits\ on\ us|wiffleball\ credit\ benefit\ too|wiffleball\ credit\ benefits\ too|wiffleball\ credit\ benefit\ in\ pay|wiffleball\ credit\ benefits\ in\ pay|wiffleball\ credit\ benefit\ \(level\ 2\)|wiffleball\ credit\ benefits\ \(level\ 2\)|wiffleball\ credit\ benefit\ level\ 2|wiffleball\ credit\ benefits\ level\ 2|wiffleball\ credit\ benefit\ \(level\ 3\)|wiffleball\ credit\ benefit\ level\ 3)[.!)]?$/.test(x));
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
