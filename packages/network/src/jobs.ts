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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:darts\ ticket\ benefit|darts\ ticket\ benefit\ program|darts\ ticket\ provided\ benefit|darts\ ticket\ allowance\ benefit|darts\ ticket\ stipend\ benefit|darts\ ticket\ coverage\ benefit|darts\ ticket\ perk\ benefit\ program|darts\ ticket\ access\ benefit\ program|darts\ ticket\ benefit\ provided|employee\ darts\ ticket\ benefit|darts\ ticket\ benefit\ program\ provided|darts\ ticket\ benefits|darts\ ticket\ benefit\ included|darts\ ticket\ benefit\ package|includes\ darts\ ticket\ benefit|free\ darts\ ticket\ benefit|darts\ ticket\ benefit\-program|darts\-ticket\ benefit\-program|darts\ ticket\ benefit\ plan|darts\ ticket\ benefit\ offered|darts\ ticket\ benefits\ program|darts\ ticket\-benefit|darts\-ticket\ benefit|darts\-ticket\-benefit|darts\ ticket\-benefit\ program|darts\ ticket\ benefits\ package|employee\ darts\ ticket\ benefits|darts\ ticket\ benefits\ included|darts\-ticket\ benefits|darts\ ticket\ benefits\ plan|darts\ ticket\ benefits\ offered|includes\ darts\ ticket\ benefits|free\ darts\ ticket\ benefits|a\ darts\ ticket\ benefit|the\ darts\ ticket\ benefit|\(darts\ ticket\ benefit\)|darts\ ticket\ benefit\?|darts\ ticket\ benefit:|darts\ ticket\ benefits\ program\ provided|darts–ticket\ benefit|a\ darts\ ticket\ benefits|the\ darts\ ticket\ benefits|free\ darts\ ticket\ benefits\ program|includes\ darts\ ticket\ benefit\ program|free\ darts\ ticket\ benefit\ program|darts\ ticket\ benefit\ available|darts\ ticket\ benefits\ available|employee\ darts\ ticket\ benefits\ program|our\ darts\ ticket\ benefit|with\ darts\ ticket\ benefit|darts\ ticket–benefit|darts\ ticket\ benefit\ for\ employees|darts\ ticket\ benefits\ for\ employees|darts\ ticket\ benefit\ for\ all\ employees|darts\ ticket\ benefits\ for\ all\ employees|darts\ ticket\ benefit\ for\ staff|darts\ ticket\ benefits\ for\ staff|darts\ ticket\ benefit\ for\ all\ staff|darts\ ticket\ benefits\ for\ all\ staff|darts—ticket\ benefit|darts\ ticket—benefit|darts—ticket\ benefits|darts\ ticket—benefits|darts–ticket\ benefits|darts\ ticket–benefits|darts\ ticket\-benefits|darts\-ticket\-benefits|darts\ ticket\-benefits\ program|darts\-ticket\ benefits\ program|darts\-ticket\ benefit\ program|darts\-ticket\ benefit\ plan|darts\-ticket\ benefits\ plan|darts\ ticket\ benefit\ programs|darts\ ticket\ benefits\ programs|darts\ ticket\ benefits\-program|darts–ticket\ benefit\ program|darts—ticket\ benefit\ program|a\ darts\ ticket\ benefit\ program|the\ darts\ ticket\ benefit\ program|a\ darts\ ticket\ benefits\ program|darts–ticket–benefit|darts–ticket–benefits|darts—ticket—benefit|darts\ ticket\ benefit\ for\ team|darts\ ticket\ benefits\ for\ team|darts\ ticket\ benefit\ for\ the\ team|darts\ ticket\ benefits\ for\ the\ team|including\ darts\ ticket\ benefit|including\ darts\ ticket\ benefits|includes\ a\ darts\ ticket\ benefit|includes\ the\ darts\ ticket\ benefit|including\ a\ darts\ ticket\ benefit|including\ the\ darts\ ticket\ benefit|your\ darts\ ticket\ benefit|darts\ ticket\ benefit\ packages|darts\ ticket\ benefit\ plans|darts\ ticket\ benefits\ packages|darts\ ticket\ benefits\ plans|darts\ ticket\ benefit\ for\ everyone|darts\ ticket\ benefits\ for\ everyone|darts\ ticket\ benefit\ for\ members|darts\ ticket\ benefit\ for\ workers|darts—ticket—benefits|darts\ ticket\ benefit\ for\ team\ members|darts\ ticket\ benefits\ for\ team\ members|darts\ ticket\ benefit\ for\ colleagues|darts\ ticket\ benefits\ for\ colleagues|darts\ ticket\ benefit\ for\ teammates|darts\ ticket\ benefits\ for\ teammates|darts\ ticket\ benefits\ for\ workers|darts\ ticket\ benefit\ for\ all\ workers|darts\ ticket\ benefit\ for\ personnel|darts\ ticket\ benefits\ for\ personnel|darts\ ticket\ benefits\ for\ all\ workers|darts\ ticket\ benefit\ for\ all\ colleagues|darts\ ticket\ benefits\ for\ all\ colleagues|darts\ ticket\ benefit\ for\ all\ teammates|darts\ ticket\ benefits\ for\ all\ teammates|darts\ ticket\ benefit\ for\ all\ personnel|darts\ ticket\ benefits\ for\ all\ personnel|darts\ ticket\ benefits\ for\ all\ members|darts\ ticket\ benefit\ for\ all\ members|darts\ ticket\ benefit\ program\ for\ employees|darts\ ticket\ benefits\ program\ for\ employees|darts\ ticket\ benefit\ plan\ for\ staff|darts\ ticket\ benefits\ plan\ for\ staff|darts\ ticket\ benefit\ program\ for\ staff|darts\ ticket\ benefit\ plan\ for\ employees|darts\ ticket\ benefits\ program\ for\ staff|darts\ ticket\ benefits\ plan\ for\ employees|darts\ ticket\ benefit\ for\ our\ staff|darts\ ticket\ benefits\ for\ our\ staff|darts\ ticket\ benefit\ for\ our\ team|darts\ ticket\ benefits\ for\ our\ team|darts\ ticket\ benefit\ for\ our\ employees|employee\ darts\ ticket\ benefit\ program|employee\ darts\ ticket\ benefit\ plan|employees\ darts\ ticket\ benefit\ program|staff\ darts\ ticket\ benefit\ program|monthly\ darts\ ticket\ benefit|monthly\ darts\ ticket\ benefits|monthly\ darts\ ticket\ benefit\ program|monthly\ darts\ ticket\ benefits\ program|monthly\ darts\ ticket\ benefit\ plan|monthly\ darts\ ticket\ benefits\ plan|free\ darts\ ticket\ benefit\ plan|free\ darts\ ticket\ benefits\ plan|darts\ ticket\ benefit\ plan\ provided|darts\ ticket\ benefits\ plan\ provided|darts\ ticket\ benefit\ package\ provided|our\ darts\ ticket\ benefits|darts\-ticket\ benefit\ for\ staff|darts\-ticket\ benefits\ for\ staff|darts\-ticket\ benefit\ for\ employees|darts\-ticket\ benefit\ for\ team|darts\-ticket\ benefit\ for\ all\ employees|darts\-ticket\ benefit\ for\ all\ staff|darts\ ticket\ benefit\ for\ contractors|darts\ ticket\ benefits\ for\ contractors|darts\ ticket\ benefit\ scheme|darts\ ticket\ benefits\ scheme|a\ darts\-ticket\-benefit|a\ darts\-ticket\ benefit|a\ darts\ ticket\-benefit|the\ darts\-ticket\-benefit|the\ darts\-ticket\ benefits|the\ darts\ ticket\-benefits|the\ darts\-ticket\-benefits|darts\-ticket\ benefits\ programs|darts\-ticket\-benefits\ programs|darts\ ticket\-benefits\ programs|annual\ darts\ ticket\ benefit|annual\ darts\ ticket\ benefits|annual\ darts\ ticket\ benefit\ program|annual\ darts\ ticket\ benefit\ plan|darts\ ticket\ benefit\ for\ interns|darts\ ticket\ benefits\ for\ interns|darts\ ticket\ benefit\ program\ for\ interns|generous\ darts\ ticket\ benefit|generous\ darts\ ticket\ benefits|darts\ ticket\ benefit\ for\ you|darts\ ticket\ benefits\ for\ you|with\ a\ darts\ ticket\ benefit|with\ a\ darts\ ticket\ benefits|darts\ ticket\ benefit\ program\ for\ team|darts\ ticket\ benefits\ program\ for\ team|darts\ ticket\ benefit\ plan\ for\ team|darts\ ticket\ benefits\ plan\ for\ team|darts\ ticket\ benefit\ program\ for\ the\ team|darts\ ticket\ benefit\ plan\ for\ the\ team|darts\ ticket\ benefit\ program\ for\ our\ team|darts\ ticket\ benefit\ plan\ for\ our\ team|darts\ ticket\ benefit\ package\ for\ team|darts\ ticket\ benefits\ package\ for\ team|darts\ ticket\ benefit\ programs\ for\ team|darts\ ticket\ benefit\ plans\ for\ team|darts\ ticket\ benefit\ for\ new\ hires|darts\ ticket\ benefits\ for\ new\ hires|darts\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ darts\ ticket\ benefit|quarterly\ darts\ ticket\ benefits|quarterly\ darts\ ticket\ benefit\ program|quarterly\ darts\ ticket\ benefit\ plan|darts\ tickets\ benefit|darts\ tickets\ benefits|darts\ ticket\ benefit\ monthly|darts\ ticket\ benefits\ monthly|wellness\ darts\ ticket\ benefit|darts\ ticket\ benefit\.\.\.|darts\ ticket\ benefit\ program\ for\ all\ employees|darts\ ticket\ benefit\ plan\ for\ all\ staff|darts\ ticket\ benefit\ package\ for\ employees|darts\ ticket\ benefit\ program\ for\ contractors|darts\ ticket\ benefit\ scheme\ for\ employees|darts\ ticket\ benefit\ for\ all\ team\ members|darts\ ticket\ benefit\ available\ for\ employees|darts\ ticket\ benefit\ included\ for\ staff|darts\ ticket\ benefit\ stipend|darts\ ticket\ benefit\ of\ \$100|darts\ ticket\ benefits\ program\ for\ all\ employees|darts\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ darts\ ticket\ benefit|free\ monthly\ darts\ ticket\ benefits|monthly\ free\ darts\ ticket\ benefit|free\ weekly\ darts\ ticket\ benefit|free\ annual\ darts\ ticket\ benefit|free\ quarterly\ darts\ ticket\ benefit|weekly\ darts\ ticket\ benefit|weekly\ darts\ ticket\ benefits|daily\ darts\ ticket\ benefit|daily\ darts\ ticket\ benefits|generous\ darts\ ticket\ benefit\ program|generous\ darts\ ticket\ benefits\ program|generous\ darts\ ticket\ benefit\ plan|generous\ darts\ ticket\ benefit\ package|monthly\ darts\ ticket\ benefit\ package|monthly\ darts\ ticket\ benefits\ package|annual\ darts\ ticket\ benefit\ package|quarterly\ darts\ ticket\ benefit\ package|weekly\ darts\ ticket\ benefit\ package|monthly\ darts\ ticket\ stipend\ benefit|darts\ ticket\ benefit\ entitlement|darts\ ticket\ benefits\ entitlement|darts\ ticket\ benefit\ offer|darts\ ticket\ benefits\ offer|darts\ ticket\ benefit\ perk|darts\ ticket\ benefits\ perk|darts\ ticket\ benefit\ available\ for\ staff|darts\ ticket\ benefit\ \(included\)|darts\ ticket\ benefits\ \(included\)|free\ darts\ ticket\ benefit\ for\ staff|free\ darts\ ticket\ benefits\ for\ staff|free\ darts\ ticket\ benefit\ for\ employees|free\ darts\ ticket\ benefits\ for\ employees|free\ darts\ ticket\ benefit\ for\ team|free\ darts\ ticket\ benefit\ for\ all\ staff|free\ darts\ ticket\ benefit\ for\ our\ staff|free\ darts\ ticket\ benefit\ for\ our\ team|our\ darts\ ticket\ benefit\ program|our\ darts\ ticket\ benefits\ program|our\ darts\ ticket\ benefit\ plan|our\ darts\ ticket\ benefits\ plan|our\ darts\ ticket\ benefit\ package|our\ darts\ ticket\ benefits\ package|your\ darts\ ticket\ benefit\ program|your\ darts\ ticket\ benefit\ plan|darts\ ticket\ benefit\ for\ remote\ staff|darts\ ticket\ benefits\ for\ remote\ staff|darts\ ticket\ benefit\ for\ remote\ employees|darts\ ticket\ benefits\ for\ remote\ employees|darts\ ticket\ benefit\ for\ remote\ team|darts\ ticket\ benefit\ for\ remote\ workers|darts\ ticket\ benefit\ for\ remote\ team\ members|remote\ darts\ ticket\ benefit|remote\ darts\ ticket\ benefits|remote\ darts\ ticket\ benefit\ program|darts\ ticket\ benefit\ for\ hybrid\ staff|darts\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ darts\ ticket\ benefit|darts\ ticket\ benefit\ for\ on\-site\ staff|staff\ darts\ ticket\ benefit|staff\ darts\ ticket\ benefits|darts\ ticket\ benefit\ schemes|darts\ ticket\ benefits\ schemes|darts\ ticket\ benefit\ of\ \$50|darts\ ticket\ benefits\ of\ \$50|darts\ ticket\ benefit\ of\ \$25|darts\ ticket\ benefit\ of\ \$200|monthly\ free\ darts\ ticket\ benefits|free\ monthly\ darts\ ticket\ benefit\ program|with\ darts\ ticket\ benefits|with\ the\ darts\ ticket\ benefit|with\ the\ darts\ ticket\ benefits|our\ darts\ ticket\ benefit\ for\ staff|our\ darts\ ticket\ benefits\ for\ staff|our\ darts\ ticket\ benefit\ for\ employees|our\ darts\ ticket\ benefit\ for\ team|your\ darts\ ticket\ benefit\ for\ staff|darts\ ticket\ benefits\ provided|darts\ ticket\ benefit\ provided\ for\ staff|weekly\ darts\ ticket\ benefit\ program|weekly\ darts\ ticket\ benefits\ program|weekly\ darts\ ticket\ benefit\ plan|daily\ darts\ ticket\ benefit\ program|darts\ ticket\ benefit\ for\ part\-timers|darts\ ticket\ benefits\ for\ part\-timers|darts\ ticket\ benefit\ for\ part\-time\ staff|darts\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ darts\ ticket\ benefit|complimentary\ darts\ ticket\ benefits|darts\ ticket\ benefit\ for\ vendors|darts\ ticket\ benefits\ for\ vendors|darts\ ticket\ benefit\ onsite|darts\ ticket\ benefits\ onsite|darts\ ticket\ benefit\ on\-site|darts\ ticket\ benefit\ for\ seasonal\ staff|darts\ ticket\ benefits\ for\ seasonal\ staff|darts\ ticket\ benefit\ for\ temporary\ staff|darts\ ticket\ benefits\ for\ temporary\ staff|darts\ ticket\ benefit\ for\ contract\ staff|darts\ ticket\ benefits\ for\ contract\ staff|darts\ ticket\ benefits\ for\ on\-site\ staff|darts\ ticket\ benefits\ for\ on\-site\ employees|darts\ ticket\ benefits\ for\ hybrid\ staff|darts\ ticket\ benefits\ for\ hybrid\ employees|darts\ ticket\ benefit\ for\ hybrid\ team|darts\ ticket\ benefits\ for\ hybrid\ team|darts\ ticket\ benefits\ for\ remote\ workers|darts\ ticket\ benefit\ for\ on\-site\ team|darts\ ticket\ benefits\ for\ on\-site\ team|darts\ ticket\ benefit\ for\ on\-site\ workers|darts\ ticket\ benefits\ for\ on\-site\ workers|darts\ ticket\ benefit\ included\ for\ everyone|darts\ ticket\ benefits\ included\ for\ everyone|darts\ ticket\ benefit\ \(free\)|darts\ ticket\ benefits\ \(free\)|darts\ ticket\ benefit\ for\ seasonal\ employees|darts\ ticket\ benefit\ for\ temporary\ employees|seasonal\ darts\ ticket\ benefit|temporary\ darts\ ticket\ benefit|darts\ ticket\ benefit\ for\ seasonal\ workers|darts\ ticket\ benefits\ for\ seasonal\ workers|darts\ ticket\ benefit\ for\ contract\ workers|darts\ ticket\ benefits\ for\ contract\ workers|darts\ ticket\ benefit\ for\ hybrid\ workers|darts\ ticket\ benefits\ for\ hybrid\ workers|darts\ ticket\ benefit\ options|darts\ ticket\ benefits\ options|darts\ ticket\ benefit\ option|darts\ ticket\ benefit\ for\ volunteers|darts\ ticket\ benefits\ for\ volunteers|darts\ ticket\ benefits\?|darts\ ticket\ benefits:|darts\ ticket\ benefits\.|darts\ ticket\ benefits!|darts\ ticket\ benefits\)|darts\ ticket\ benefit\ included\ for\ all|employees\ darts\ ticket\ benefit|employees\ darts\ ticket\ benefits|a\ darts\ ticket\ benefit\ for\ employees|a\ darts\ ticket\ benefit\ for\ staff|the\ darts\ ticket\ benefit\ for\ employees|the\ darts\ ticket\ benefit\ for\ staff|darts\ ticket\ benefit\ for\ the\ whole\ team|darts\ ticket\ benefits\ for\ the\ whole\ team|darts\ ticket\ benefit\ for\ everybody|darts\ ticket\ benefits\ for\ everybody|paid\ darts\ ticket\ benefit|paid\ darts\ ticket\ benefits|darts\ ticket\ benefit\ reimbursement|darts\ ticket\ benefits\ reimbursement|darts\ ticket\ benefit\ for\ new\ staff|darts\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ darts\ ticket\ benefit|includes\ generous\ darts\ ticket\ benefit|darts\ ticket\ benefit\ for\ new\ employees|darts\ ticket\ benefits\ for\ new\ employees|darts\ ticket\ benefit\ for\ all|darts\ ticket\ benefits\ for\ all|darts\ ticket\ benefit\ for\ the\ staff|darts\ ticket\ benefits\ for\ the\ staff|darts\ ticket\ benefit\ for\ the\ employees|darts\ ticket\ benefits\ for\ the\ employees|darts\ ticket\ benefit\ for\ people|darts\ ticket\ benefits\ for\ people|darts\ ticket\ benefit\ for\ the\ office|darts\ ticket\ benefits\ for\ the\ office|offers\ darts\ ticket\ benefit|offers\ darts\ ticket\ benefits|darts\ ticket\ benefit\ at\ no\ cost|darts\ ticket\ benefits\ at\ no\ cost|darts\ ticket\ benefit\ annually|darts\ ticket\ benefits\ annually|darts\ ticket\ benefit\ yearly|darts\ ticket\ benefits\ yearly|darts\ ticket\ benefit\ for\ staff\ members|darts\ ticket\ benefits\ for\ staff\ members|darts\ ticket\ benefit\ of\ \$75|darts\ ticket\ benefit\ of\ \$150|darts\ ticket\ benefit\ of\ \$1000|yearly\ darts\ ticket\ benefit|yearly\ darts\ ticket\ benefits|we\ offer\ a\ darts\ ticket\ benefit|we\ offer\ darts\ ticket\ benefit|darts\ ticket\ benefit\ applies|darts\ ticket\ benefits\ apply|darts\ ticket\ benefit\ eligibility|darts\ ticket\ benefits\ eligibility|darts\ ticket\ benefit\ for\ freelancers|darts\ ticket\ benefits\ for\ freelancers|darts\ ticket\ benefit\ for\ gig\ workers|darts\ ticket\ benefit\ for\ shift\ workers|darts\ ticket\ benefit\ for\ night\ staff|darts\ ticket\ benefit\ for\ weekend\ staff|darts\ ticket\ benefit\ for\ hourly\ staff|darts\ ticket\ benefit\ for\ managers|darts\ ticket\ benefit\ for\ directors|darts\ ticket\ benefit\ for\ drivers|darts\ ticket\ benefit\ for\ nurses|darts\ ticket\ benefit\ for\ trainees|darts\ ticket\ benefit\ for\ part\-time\ workers|darts\ ticket\ benefits\ for\ part\-time\ workers|darts\ ticket\ benefit\ for\ full\-time\ workers|darts\ ticket\ benefits\ for\ full\-time\ workers|darts\ ticket\ benefit\ for\ our\ contractors|darts\ ticket\ benefits\ for\ our\ contractors|darts\ ticket\ benefit\ of\ \$250|darts\ ticket\ benefit\ of\ \$300|darts\ ticket\ benefit\ worth\ \$100|darts\ ticket\ benefit\ worth\ \$500|darts\ ticket\ benefit\ up\ to\ \$100|darts\ ticket\ benefits\ up\ to\ \$100|darts\ ticket\ benefit\ \(monthly\)|darts\ ticket\ benefits\ \(monthly\)|darts\ ticket\ benefit\ \(remote\)|darts\ ticket\ benefit\ \(for\ employees\)|darts\ ticket\ benefit\ subsidy|darts\ ticket\ benefit\ discount|darts\ ticket\ benefit\ voucher|subsidized\ darts\ ticket\ benefit|subsidized\ darts\ ticket\ benefits|company\ darts\ ticket\ benefit|company\ darts\ ticket\ benefits|darts\ ticket\ benefit\ –\ program|darts\ ticket\ benefit\ –\ included|darts\ ticket\ benefit!!|darts\ ticket\ benefits!!|darts\ ticket\ benefit!\?|darts\ ticket\ benefit\ for\ students|darts\ ticket\ benefits\ for\ students|darts\ ticket\ benefit\ for\ learners|darts\ ticket\ benefits\ for\ learners|darts\ ticket\ benefit\ for\ pupils|darts\ ticket\ benefit\ for\ teachers|darts\ ticket\ benefit\ for\ parents|darts\ ticket\ benefit\ for\ graduates|darts\ ticket\ benefit\ for\ alumni|darts\ ticket\ benefit\ for\ a\ student|student\ darts\ ticket\ benefit|student\ darts\ ticket\ benefits|darts\ ticket\ benefit\ credit|darts\ ticket\ benefits\ credit|darts\ ticket\ benefit\ credits|darts\ ticket\ benefit\ worth\ \$250|darts\ ticket\ benefits\ worth\ \$250|darts\ ticket\ benefit\ worth\ \$50|darts\ ticket\ benefit\ worth\ \$200|darts\ ticket\ benefit\ worth\ \$75|darts\ ticket\ benefit\ worth\ \$150|darts\ ticket\ benefit\ of\ \$500|darts\ ticket\ benefits\ of\ \$500|darts\ ticket\ benefit\ up\ to\ \$250|darts\ ticket\ benefits\ up\ to\ \$250|darts\ ticket\ benefit\ allowance|darts\ ticket\ benefits\ allowance|darts\ ticket\ benefit\ cashback|darts\ ticket\ benefit\ rebate|darts\ ticket\ benefit\ refund|darts\ ticket\ benefit\-programs|darts\ ticket\ benefits\-programs|darts\ ticket\ benefit\-plans|darts\ ticket\ benefit\-packages|darts\ ticket\ benefit–program|darts\ ticket\ benefit–programs|darts\ ticket\ benefit–plan|darts\ ticket\ benefit–plans|darts\ ticket\ benefit–package|darts\ ticket\ benefit–packages|darts\ ticket\ benefits–program|darts\ ticket\ benefits–programs|darts\ ticket\ benefit—program|darts\ ticket\ benefit—programs|darts\ ticket\ benefit—plan|darts\ ticket\ benefit—package|darts\ ticket\ benefit\ \(staff\)|darts\ ticket\ benefits\ \(staff\)|darts\ ticket\ benefit\ \(employees\)|darts\ ticket\ benefit\ \(team\)|darts\ ticket\ benefit\ \(all\ staff\)|darts\ ticket\ benefit\ \(everyone\)|darts\ ticket\ benefit\ \(for\ staff\)|no\ darts\ ticket\ benefit|no\ darts\ ticket\ benefits|darts\ ticket\ benefit\ policy|darts\ ticket\ benefits\ policy|darts\ ticket\ benefit\ policies|darts\ ticket\ benefits–plan|darts\ ticket\ benefits–plans|darts\ ticket\ benefits–package|darts\ ticket\ benefits–packages|darts\ ticket\ benefits—program|darts\ ticket\ benefits—programs|darts\ ticket\ benefits—plan|darts\ ticket\ benefits—plans|darts\ ticket\ benefits—package|darts\ ticket\ benefits—packages|darts\ ticket\ benefit—plans|darts\ ticket\ benefit—packages|darts\ ticket\ benefit\-perk|darts\ ticket\ benefit\-perks|darts\ ticket\ benefits\-perk|darts\ ticket\ benefit\-scheme|darts\ ticket\ benefit\-schemes|darts\ ticket\ benefit\-option|darts\ ticket\ benefit\-options|darts\ ticket\ benefit\-policy|darts\ ticket\ benefit\-policies|darts\ ticket\ benefit\-entitlement|darts\ ticket\ benefit\-reimbursement|darts\ ticket\ benefit\-stipend|darts\ ticket\ benefit\-allowance|a\ darts\ ticket\ benefit\ plan|a\ darts\ ticket\ benefit\ plans|a\ darts\ ticket\ benefit\ package|a\ darts\ ticket\ benefit\ packages|a\ darts\ ticket\ benefits\ plan|a\ darts\ ticket\ benefits\ package|a\ darts\ ticket\ benefit\ perk|a\ darts\ ticket\ benefit\ scheme|a\ darts\ ticket\ benefit\ policy|the\ darts\ ticket\ benefit\ plan|the\ darts\ ticket\ benefit\ package|the\ darts\ ticket\ benefits\ plan|the\ darts\ ticket\ benefits\ package|the\ darts\ ticket\ benefit\ perk|the\ darts\ ticket\ benefit\ scheme|darts\ ticket\ benefit\ today|darts\ ticket\ benefits\ today|darts\ ticket\ benefit\ now|darts\ ticket\ benefits\ now|darts\ ticket\ benefit\ plan\ today|darts\ ticket\ benefit\ program\ today|darts\ ticket\ benefit\ of\ \$400|darts\ ticket\ benefits\ of\ \$400|darts\ ticket\ benefit\ worth\ \$400|darts\ ticket\ benefits\ worth\ \$400|darts\ ticket\ benefit\ up\ to\ \$400|darts\ ticket\ benefits\ up\ to\ \$400|darts\ ticket\ benefit\ of\ \$600|darts\ ticket\ benefits\ of\ \$600|darts\ ticket\ benefit\ worth\ \$600|darts\ ticket\ benefits\ worth\ \$600|darts\ ticket\ benefit\ up\ to\ \$600|darts\ ticket\ benefits\ up\ to\ \$600|darts\ ticket\ benefit\ of\ \$800|darts\ ticket\ benefits\ of\ \$800|darts\ ticket\ benefit\ worth\ \$800|darts\ ticket\ benefits\ worth\ \$800|darts\ ticket\ benefit\ up\ to\ \$800|darts\ ticket\ benefits\ up\ to\ \$800|darts\ ticket\ benefit\ for\ dads|darts\ ticket\ benefits\ for\ dads|darts\ ticket\ benefit\ for\ fathers|darts\ ticket\ benefits\ for\ fathers|darts\ ticket\ benefits\ for\ parents|darts\ ticket\ benefit\ for\ crew|darts\ ticket\ benefits\ for\ crew|darts\ ticket\ benefit\ for\ aides|darts\ ticket\ benefits\ for\ aides|darts\ ticket\ benefit\ for\ temps|darts\ ticket\ benefits\ for\ temps|darts\ ticket\ benefit\ for\ helpers|darts\ ticket\ benefits\ for\ helpers|darts\ ticket\ benefit\ for\ apprentices|darts\ ticket\ benefits\ for\ apprentices|darts\ ticket\ benefit\ for\ applicants|darts\ ticket\ benefits\ for\ applicants|darts\ ticket\ benefit\ for\ candidates|darts\ ticket\ benefits\ for\ candidates|darts\ ticket\ benefit\ for\ executives|darts\ ticket\ benefits\ for\ executives|darts\ ticket\ benefit\ bonus|darts\ ticket\ benefits\ bonus|darts\ ticket\ benefit\ grant|darts\ ticket\ benefits\ grant|darts\ ticket\ benefit\ points|darts\ ticket\ benefits\ points|darts\ ticket\ benefit\ reward|darts\ ticket\ benefits\ reward|darts\ ticket\ benefit\ coverage|darts\ ticket\ benefits\ coverage|darts\ ticket\ benefit\ fund|darts\ ticket\ benefits\ fund|darts\ ticket\ benefit\ support|darts\ ticket\ benefits\ support|additional\ darts\ ticket\ benefit|additional\ darts\ ticket\ benefits|extra\ darts\ ticket\ benefit|extra\ darts\ ticket\ benefits|darts\ ticket\ benefit\ \$400|darts\ ticket\ benefits\ \$400|darts\ ticket\ benefit\ \$600|darts\ ticket\ benefits\ \$600|darts\ ticket\ benefit\ \$800|darts\ ticket\ benefits\ \$800|darts\ ticket\ benefit\ \$900|darts\ ticket\ benefits\ \$900|darts\ ticket\ benefit\ of\ \$900|darts\ ticket\ benefits\ of\ \$900|darts\ ticket\ benefit\ worth\ \$900|darts\ ticket\ benefits\ worth\ \$900|darts\ ticket\ benefit\ up\ to\ \$900|darts\ ticket\ benefits\ up\ to\ \$900|darts\ ticket\ benefit\ for\ moms|darts\ ticket\ benefits\ for\ moms|darts\ ticket\ benefit\ for\ mothers|darts\ ticket\ benefits\ for\ mothers|darts\ ticket\ benefit\ for\ kids|darts\ ticket\ benefits\ for\ kids|darts\ ticket\ benefit\ for\ children|darts\ ticket\ benefits\ for\ children|darts\ ticket\ benefit\ for\ seniors|darts\ ticket\ benefits\ for\ seniors|darts\ ticket\ benefit\ for\ retirees|darts\ ticket\ benefits\ for\ retirees|darts\ ticket\ benefit\ for\ veterans|darts\ ticket\ benefits\ for\ veterans|darts\ ticket\ benefit\ for\ spouses|darts\ ticket\ benefits\ for\ spouses|darts\ ticket\ benefit\ for\ partners|darts\ ticket\ benefits\ for\ partners|darts\ ticket\ benefit\ for\ families|darts\ ticket\ benefits\ for\ families|darts\ ticket\ benefit\ for\ dependents|darts\ ticket\ benefits\ for\ dependents|darts\ ticket\ benefit\ card|darts\ ticket\ benefits\ card|darts\ ticket\ benefit\ pass|darts\ ticket\ benefits\ pass|darts\ ticket\ benefit\ access|darts\ ticket\ benefits\ access|darts\ ticket\ benefit\ entry|darts\ ticket\ benefits\ entry|darts\ ticket\ benefit\ \$1000|darts\ ticket\ benefits\ \$1000|darts\ ticket\ benefit\ worth\ \$1000|darts\ ticket\ benefits\ worth\ \$1000|darts\ ticket\ benefit\ up\ to\ \$1000|darts\ ticket\ benefits\ up\ to\ \$1000|darts\ ticket\ benefit\ \$125|darts\ ticket\ benefits\ \$125|darts\ ticket\ benefit\ \$175|darts\ ticket\ benefits\ \$175|darts\ ticket\ benefit\ for\ grandparents|darts\ ticket\ benefits\ for\ grandparents|darts\ ticket\ benefit\ for\ toddlers|darts\ ticket\ benefits\ for\ toddlers|darts\ ticket\ benefit\ for\ infants|darts\ ticket\ benefits\ for\ infants|darts\ ticket\ benefit\ for\ babies|darts\ ticket\ benefits\ for\ babies|darts\ ticket\ benefit\ for\ teens|darts\ ticket\ benefits\ for\ teens|darts\ ticket\ benefit\ for\ teenagers|darts\ ticket\ benefits\ for\ teenagers|darts\ ticket\ benefit\ for\ adults|darts\ ticket\ benefits\ for\ adults|darts\ ticket\ benefit\ for\ women|darts\ ticket\ benefits\ for\ women|darts\ ticket\ benefit\ for\ men|darts\ ticket\ benefits\ for\ men|darts\ ticket\ benefit\ for\ girls|darts\ ticket\ benefits\ for\ girls|darts\ ticket\ benefit\ for\ boys|darts\ ticket\ benefits\ for\ boys|darts\ ticket\ benefit\ ticket|darts\ ticket\ benefits\ ticket|darts\ ticket\ benefits\ voucher|darts\ ticket\ benefit\ membership|darts\ ticket\ benefits\ membership|darts\ ticket\ benefit\ subscription|darts\ ticket\ benefits\ subscription|darts\ ticket\ benefit\ \$1500|darts\ ticket\ benefits\ \$1500|darts\ ticket\ benefit\ worth\ \$1500|darts\ ticket\ benefits\ worth\ \$1500|darts\ ticket\ benefit\ up\ to\ \$1500|darts\ ticket\ benefits\ up\ to\ \$1500|darts\ ticket\ benefit\ \$225|darts\ ticket\ benefits\ \$225|darts\ ticket\ benefit\ \$275|darts\ ticket\ benefits\ \$275|darts\ ticket\ benefit\ is\ included|darts\ ticket\ benefits\ are\ included|darts\ ticket\ benefit\ is\ provided|darts\ ticket\ benefits\ are\ provided|darts\ ticket\ benefit\ \-\ included|darts\ ticket\ benefits\ \-\ included|darts\ ticket\ benefit\ \-\ provided|darts\ ticket\ benefits\ \-\ provided|a\ monthly\ darts\ ticket\ benefit|a\ monthly\ darts\ ticket\ benefits|the\ monthly\ darts\ ticket\ benefit|darts\ ticket\ benefit\ per\ month|darts\ ticket\ benefits\ per\ month|darts\ ticket\ benefit\ per\ year|darts\ ticket\ benefits\ per\ year|darts\ ticket\ benefit\ \(worth\ \$100\)|darts\ ticket\ benefits\ \(worth\ \$100\)|darts\ ticket\ benefit\ \&\ more|darts\ ticket\ benefits\ \&\ more|darts\ ticket\ benefit\ from\ day\ one|darts\ ticket\ benefits\ from\ day\ one|darts\ ticket\ benefit\ for\ every\ employee|darts\ ticket\ benefits\ for\ every\ employee|darts\ ticket\ benefit\ for\ each\ employee|darts\ ticket\ benefits\ for\ each\ employee|darts\ ticket\ benefit\ for\ every\ worker|darts\ ticket\ benefits\ for\ every\ worker|darts\ ticket\ benefit\ for\ each\ worker|darts\ ticket\ benefits\ for\ each\ worker|darts\ ticket\ benefit\ for\ employee|darts\ ticket\ benefits\ for\ employee|darts\ ticket\ benefit\ for\ worker|darts\ ticket\ benefits\ for\ worker|darts\ ticket\ benefit\ for\ all\ the\ staff|darts\ ticket\ benefits\ for\ all\ the\ staff|darts\ ticket\ benefit\ for\ all\ the\ employees|darts\ ticket\ benefits\ for\ all\ the\ employees|darts\ ticket\ benefit\ perks|darts\ ticket\ benefits\ perks|darts\ ticket\ benefit\ weekly|darts\ ticket\ benefits\ weekly|darts\ ticket\ benefit\ \$700|darts\ ticket\ benefits\ \$700|darts\ ticket\ benefit\ \$500|darts\ ticket\ benefits\ \$500|darts\ ticket\ benefit\ worth\ \$950|darts\ ticket\ benefits\ worth\ \$950|darts\ ticket\ benefit\ worth\ \$700|darts\ ticket\ benefits\ worth\ \$700|darts\ ticket\ benefit\ up\ to\ \$700|darts\ ticket\ benefits\ up\ to\ \$700|darts\ ticket\ benefit\ for\ sons|darts\ ticket\ benefits\ for\ sons|darts\ ticket\ benefit\ for\ daughters|darts\ ticket\ benefits\ for\ daughters|darts\ ticket\ benefit\ for\ siblings|darts\ ticket\ benefits\ for\ siblings|darts\ ticket\ benefit\ for\ brothers|darts\ ticket\ benefits\ for\ brothers|darts\ ticket\ benefit\ for\ sisters|darts\ ticket\ benefits\ for\ sisters|darts\ ticket\ benefit\ for\ husbands|darts\ ticket\ benefits\ for\ husbands|darts\ ticket\ benefit\ for\ wives|darts\ ticket\ benefits\ for\ wives|darts\ ticket\ benefit\ for\ grandchildren|darts\ ticket\ benefits\ for\ grandchildren|darts\ ticket\ benefit\ for\ nieces|darts\ ticket\ benefits\ for\ nieces|darts\ ticket\ benefit\ for\ nephews|darts\ ticket\ benefits\ for\ nephews|darts\ ticket\ benefit\ for\ uncles|darts\ ticket\ benefits\ for\ uncles|darts\ ticket\ benefit\ for\ aunts|darts\ ticket\ benefits\ for\ aunts|darts\ ticket\ benefit\ for\ cousins|darts\ ticket\ benefits\ for\ cousins|darts\ ticket\ benefit\ wallet|darts\ ticket\ benefits\ wallet|darts\ ticket\ benefit\ gift|darts\ ticket\ benefits\ gift|darts\ ticket\ benefit\ coupon|darts\ ticket\ benefits\ coupon|darts\ ticket\ benefit\ deal|darts\ ticket\ benefits\ deal|darts\ ticket\ benefit\ credit\ card|darts\ ticket\ benefits\ credit\ card|darts\ ticket\ benefit\ gift\ card|darts\ ticket\ benefits\ gift\ card|darts\ ticket\ benefit\ \$2000|darts\ ticket\ benefits\ \$2000|darts\ ticket\ benefit\ worth\ \$2000|darts\ ticket\ benefits\ worth\ \$2000|darts\ ticket\ benefit\ up\ to\ \$2000|darts\ ticket\ benefits\ up\ to\ \$2000|darts\ ticket\ benefit\ \$325|darts\ ticket\ benefits\ \$325|darts\ ticket\ benefit\ \$375|darts\ ticket\ benefits\ \$375|darts\ ticket\ benefit…|darts\ ticket\ benefits…|darts\ ticket\ benefit\ …|darts\ ticket\ benefits\ …|darts\ ticket\ benefit\-|darts\ ticket\ benefits\-|darts\ ticket\ benefit\ \-|darts\ ticket\ benefits\ \-|darts\ ticket\ benefit–|darts\ ticket\ benefits–|darts\ ticket\ benefit—|darts\ ticket\ benefits—|darts\ ticket\ benefit\ wallet\ for\ employees|darts\ ticket\ benefits\ wallet\ for\ employees|darts\ ticket\ benefit\ wallet\ for\ staff|darts\ ticket\ benefits\ wallet\ for\ staff|darts\ ticket\ benefit\ for\ in\-laws|darts\ ticket\ benefits\ for\ in\-laws|darts\ ticket\ benefit\ for\ stepchildren|darts\ ticket\ benefits\ for\ stepchildren|darts\ ticket\ benefit\ for\ stepkids|darts\ ticket\ benefits\ for\ stepkids|darts\ ticket\ benefit\ for\ foster\ children|darts\ ticket\ benefits\ for\ foster\ children|darts\ ticket\ benefit\ for\ adopted\ children|darts\ ticket\ benefits\ for\ adopted\ children|darts\ ticket\ benefit\ for\ godchildren|darts\ ticket\ benefits\ for\ godchildren|darts\ ticket\ benefit\ for\ grandsons|darts\ ticket\ benefits\ for\ grandsons|darts\ ticket\ benefit\ for\ granddaughters|darts\ ticket\ benefits\ for\ granddaughters|darts\ ticket\ benefit\ for\ great\-grandchildren|darts\ ticket\ benefits\ for\ great\-grandchildren|darts\ ticket\ benefit\ for\ parents\-in\-law|darts\ ticket\ benefits\ for\ parents\-in\-law|darts\ ticket\ benefit\ for\ mothers\-in\-law|darts\ ticket\ benefits\ for\ mothers\-in\-law|darts\ ticket\ benefit\ for\ fathers\-in\-law|darts\ ticket\ benefits\ for\ fathers\-in\-law|darts\ ticket\ benefit\ for\ sisters\-in\-law|darts\ ticket\ benefits\ for\ sisters\-in\-law|darts\ ticket\ benefit\ for\ brothers\-in\-law|darts\ ticket\ benefits\ for\ brothers\-in\-law|darts\ ticket\ benefit\ check|darts\ ticket\ benefits\ check|darts\ ticket\ benefit\ payout|darts\ ticket\ benefits\ payout|darts\ ticket\ benefit\ app|darts\ ticket\ benefits\ app|darts\ ticket\ benefit\ portal|darts\ ticket\ benefits\ portal|darts\ ticket\ benefit\ account|darts\ ticket\ benefits\ account|darts\ ticket\ benefit\ balance|darts\ ticket\ benefits\ balance|darts\ ticket\ benefit\ \$2500|darts\ ticket\ benefits\ \$2500|darts\ ticket\ benefit\ worth\ \$2500|darts\ ticket\ benefits\ worth\ \$2500|darts\ ticket\ benefit\ up\ to\ \$2500|darts\ ticket\ benefits\ up\ to\ \$2500|darts\ ticket\ benefit\ \$100|darts\ ticket\ benefits\ \$100|darts\ ticket\ benefit\ \$425|darts\ ticket\ benefits\ \$425|darts\ ticket\ benefit\ \$475|darts\ ticket\ benefits\ \$475|darts\ ticket\ benefit\ each\ month|darts\ ticket\ benefits\ each\ month|darts\ ticket\ benefit\ every\ month|darts\ ticket\ benefits\ every\ month|darts\ ticket\ benefit\ each\ year|darts\ ticket\ benefits\ each\ year|darts\ ticket\ benefit\ every\ year|darts\ ticket\ benefits\ every\ year|darts\ ticket\ benefit\ each\ week|darts\ ticket\ benefits\ each\ week|darts\ ticket\ benefit\ every\ week|darts\ ticket\ benefits\ every\ week|darts\ ticket\ benefit\ each\ day|darts\ ticket\ benefits\ each\ day|darts\ ticket\ benefit\ every\ day|darts\ ticket\ benefits\ every\ day|darts\ ticket\ benefit\ per\ week|darts\ ticket\ benefits\ per\ week|darts\ ticket\ benefit\ per\ day|darts\ ticket\ benefits\ per\ day|darts\ ticket\ benefit;|darts\ ticket\ benefits;|darts\ ticket\ benefit,|darts\ ticket\ benefits,|darts\ ticket\ benefit\ check\ for\ employees|darts\ ticket\ benefits\ check\ for\ employees|darts\ ticket\ benefit\ account\ for\ staff|darts\ ticket\ benefits\ account\ for\ staff|free\ darts\ ticket\ benefits\ for\ all\ staff|free\ darts\ ticket\ benefit\ for\ all\ employees|free\ darts\ ticket\ benefits\ for\ all\ employees|free\ darts\ ticket\ benefits\ for\ team|free\ darts\ ticket\ benefit\ for\ volunteers|free\ darts\ ticket\ benefits\ for\ volunteers|free\ darts\ ticket\ benefit\ for\ workers|free\ darts\ ticket\ benefits\ for\ workers|free\ darts\ ticket\ benefit\ for\ everyone|free\ darts\ ticket\ benefits\ for\ everyone|free\ darts\ ticket\ benefit\ for\ team\ members|free\ darts\ ticket\ benefits\ for\ team\ members|free\ darts\ ticket\ benefit\ for\ colleagues|free\ darts\ ticket\ benefits\ for\ colleagues|includes\ darts\ ticket\ benefit\ for\ staff|includes\ darts\ ticket\ benefits\ for\ staff|includes\ darts\ ticket\ benefit\ for\ employees|includes\ darts\ ticket\ benefits\ for\ employees|includes\ darts\ ticket\ benefit\ for\ all\ staff|includes\ darts\ ticket\ benefits\ for\ all\ staff|includes\ darts\ ticket\ benefit\ for\ all\ employees|includes\ darts\ ticket\ benefits\ for\ all\ employees|includes\ darts\ ticket\ benefit\ for\ team|includes\ darts\ ticket\ benefits\ for\ team|includes\ darts\ ticket\ benefit\ for\ volunteers|includes\ darts\ ticket\ benefits\ for\ volunteers|includes\ darts\ ticket\ benefit\ for\ workers|includes\ darts\ ticket\ benefits\ for\ workers|includes\ darts\ ticket\ benefit\ for\ everyone|includes\ darts\ ticket\ benefits\ for\ everyone|includes\ darts\ ticket\ benefit\ for\ team\ members|includes\ darts\ ticket\ benefits\ for\ team\ members|includes\ darts\ ticket\ benefit\ for\ colleagues|includes\ darts\ ticket\ benefits\ for\ colleagues|with\ darts\ ticket\ benefit\ for\ staff|with\ darts\ ticket\ benefits\ for\ staff|with\ darts\ ticket\ benefit\ for\ employees|with\ darts\ ticket\ benefits\ for\ employees|with\ darts\ ticket\ benefit\ for\ all\ staff|with\ darts\ ticket\ benefits\ for\ all\ staff|with\ darts\ ticket\ benefit\ for\ all\ employees|with\ darts\ ticket\ benefits\ for\ all\ employees|with\ darts\ ticket\ benefit\ for\ team|with\ darts\ ticket\ benefits\ for\ team|with\ darts\ ticket\ benefit\ for\ volunteers|with\ darts\ ticket\ benefits\ for\ volunteers|with\ darts\ ticket\ benefit\ for\ workers|with\ darts\ ticket\ benefits\ for\ workers|with\ darts\ ticket\ benefit\ for\ everyone|with\ darts\ ticket\ benefits\ for\ everyone|with\ darts\ ticket\ benefit\ for\ team\ members|with\ darts\ ticket\ benefits\ for\ team\ members|with\ darts\ ticket\ benefit\ for\ colleagues|with\ darts\ ticket\ benefits\ for\ colleagues|our\ darts\ ticket\ benefits\ for\ employees|our\ darts\ ticket\ benefit\ for\ all\ staff|our\ darts\ ticket\ benefits\ for\ all\ staff|our\ darts\ ticket\ benefit\ for\ all\ employees|our\ darts\ ticket\ benefits\ for\ all\ employees|our\ darts\ ticket\ benefits\ for\ team|our\ darts\ ticket\ benefit\ for\ volunteers|our\ darts\ ticket\ benefits\ for\ volunteers|our\ darts\ ticket\ benefit\ for\ workers|our\ darts\ ticket\ benefits\ for\ workers|our\ darts\ ticket\ benefit\ for\ everyone|our\ darts\ ticket\ benefits\ for\ everyone|our\ darts\ ticket\ benefit\ for\ team\ members|our\ darts\ ticket\ benefits\ for\ team\ members|our\ darts\ ticket\ benefit\ for\ colleagues|our\ darts\ ticket\ benefits\ for\ colleagues|your\ darts\ ticket\ benefits\ for\ staff|your\ darts\ ticket\ benefit\ for\ employees|your\ darts\ ticket\ benefits\ for\ employees|your\ darts\ ticket\ benefit\ for\ all\ staff|your\ darts\ ticket\ benefits\ for\ all\ staff|your\ darts\ ticket\ benefit\ for\ all\ employees|your\ darts\ ticket\ benefits\ for\ all\ employees|your\ darts\ ticket\ benefit\ for\ team|your\ darts\ ticket\ benefits\ for\ team|your\ darts\ ticket\ benefit\ for\ volunteers|your\ darts\ ticket\ benefits\ for\ volunteers|your\ darts\ ticket\ benefit\ for\ workers|your\ darts\ ticket\ benefits\ for\ workers|your\ darts\ ticket\ benefit\ for\ everyone|your\ darts\ ticket\ benefits\ for\ everyone|your\ darts\ ticket\ benefit\ for\ team\ members|your\ darts\ ticket\ benefits\ for\ team\ members|your\ darts\ ticket\ benefit\ for\ colleagues|your\ darts\ ticket\ benefits\ for\ colleagues|darts\ ticket\ benefit\ for\ widows|darts\ ticket\ benefits\ for\ widows|darts\ ticket\ benefit\ for\ widowers|darts\ ticket\ benefits\ for\ widowers|darts\ ticket\ benefit\ for\ orphans|darts\ ticket\ benefits\ for\ orphans|darts\ ticket\ benefit\ for\ foster\ parents|darts\ ticket\ benefits\ for\ foster\ parents|darts\ ticket\ benefit\ for\ single\ parents|darts\ ticket\ benefits\ for\ single\ parents|darts\ ticket\ benefit\ for\ new\ parents|darts\ ticket\ benefits\ for\ new\ parents|darts\ ticket\ benefit\ for\ expecting\ mothers|darts\ ticket\ benefits\ for\ expecting\ mothers|darts\ ticket\ benefit\ for\ pregnant\ women|darts\ ticket\ benefits\ for\ pregnant\ women|darts\ ticket\ benefit\ helpline|darts\ ticket\ benefits\ helpline|darts\ ticket\ benefit\ hotline|darts\ ticket\ benefits\ hotline|darts\ ticket\ benefit\ center|darts\ ticket\ benefits\ center|darts\ ticket\ benefit\ centre|darts\ ticket\ benefits\ centre|darts\ ticket\ benefit\ office|darts\ ticket\ benefits\ office|darts\ ticket\ benefit\ desk|darts\ ticket\ benefits\ desk|darts\ ticket\ benefit\ line|darts\ ticket\ benefits\ line|darts\ ticket\ benefit\ \$3000|darts\ ticket\ benefits\ \$3000|darts\ ticket\ benefit\ worth\ \$3000|darts\ ticket\ benefits\ worth\ \$3000|darts\ ticket\ benefit\ up\ to\ \$3000|darts\ ticket\ benefits\ up\ to\ \$3000|darts\ ticket\ benefit\ \$525|darts\ ticket\ benefits\ \$525|darts\ ticket\ benefit\ \$575|darts\ ticket\ benefits\ \$575|darts\ ticket\ benefit\ twice\ a\ month|darts\ ticket\ benefits\ twice\ a\ month|darts\ ticket\ benefit\ twice\ a\ year|darts\ ticket\ benefits\ twice\ a\ year|darts\ ticket\ benefit\ once\ a\ month|darts\ ticket\ benefits\ once\ a\ month|darts\ ticket\ benefit\ once\ a\ year|darts\ ticket\ benefits\ once\ a\ year|darts\ ticket\ benefit\.\.|darts\ ticket\ benefits\.\.|free\ darts\-ticket\ benefit|free\ darts\-ticket\ benefits|includes\ darts\-ticket\ benefit|includes\ darts\-ticket\ benefits|with\ darts\-ticket\ benefit|with\ darts\-ticket\ benefits|our\ darts\-ticket\ benefit|our\ darts\-ticket\ benefits|your\ darts\-ticket\ benefit|your\ darts\-ticket\ benefits|a\ darts\-ticket\ benefits|the\ darts\-ticket\ benefit|monthly\ darts\-ticket\ benefit|monthly\ darts\-ticket\ benefits|annual\ darts\-ticket\ benefit|annual\ darts\-ticket\ benefits|generous\ darts\-ticket\ benefit|generous\ darts\-ticket\ benefits|paid\ darts\-ticket\ benefit|paid\ darts\-ticket\ benefits|darts\-ticket\ benefits\ for\ employees|darts\-ticket\ benefits\ for\ all\ staff|darts\-ticket\ benefits\ for\ all\ employees|darts\-ticket\ benefits\ for\ team|darts\-ticket\ benefit\ for\ volunteers|darts\-ticket\ benefits\ for\ volunteers|darts\-ticket\ benefit\ for\ workers|darts\-ticket\ benefits\ for\ workers|darts\-ticket\ benefit\ for\ everyone|darts\-ticket\ benefits\ for\ everyone|darts\-ticket\ benefit\ for\ team\ members|darts\-ticket\ benefits\ for\ team\ members|darts\-ticket\ benefit\ for\ colleagues|darts\-ticket\ benefits\ for\ colleagues|darts\-ticket\ benefit\ for\ contractors|darts\-ticket\ benefits\ for\ contractors|darts\-ticket\ benefit\ for\ interns|darts\-ticket\ benefits\ for\ interns|darts\-ticket\ benefit\ package|darts\-ticket\ benefits\ package|darts\-ticket\ benefit\ scheme|darts\-ticket\ benefits\ scheme|darts\-ticket\ benefit\ policy|darts\-ticket\ benefits\ policy|darts\-ticket\ benefit\ perk|darts\-ticket\ benefits\ perk|darts\-ticket\ benefit\ options|darts\-ticket\ benefits\ options|darts\ ticket\ benefit\ \$3500|darts\ ticket\ benefits\ \$3500|darts\ ticket\ benefit\ worth\ \$3500|darts\ ticket\ benefits\ worth\ \$3500|darts\ ticket\ benefit\ up\ to\ \$3500|darts\ ticket\ benefits\ up\ to\ \$3500|darts\ ticket\ benefit\ \$625|darts\ ticket\ benefits\ \$625|darts\ ticket\ benefit\ \$675|darts\ ticket\ benefits\ \$675|darts\ ticket\ benefit\ for\ stepparents|darts\ ticket\ benefits\ for\ stepparents|darts\ ticket\ benefit\ for\ stepmothers|darts\ ticket\ benefits\ for\ stepmothers|darts\ ticket\ benefit\ for\ stepfathers|darts\ ticket\ benefits\ for\ stepfathers|darts\ ticket\ benefit\ for\ godparents|darts\ ticket\ benefits\ for\ godparents|darts\ ticket\ benefit\ for\ godmothers|darts\ ticket\ benefits\ for\ godmothers|darts\ ticket\ benefit\ for\ godfathers|darts\ ticket\ benefits\ for\ godfathers|darts\ ticket\ benefit\ for\ boyfriends|darts\ ticket\ benefits\ for\ boyfriends|darts\ ticket\ benefit\ for\ girlfriends|darts\ ticket\ benefits\ for\ girlfriends|darts\ ticket\ benefit\ marketplace|darts\ ticket\ benefits\ marketplace|darts\ ticket\ benefit\ store|darts\ ticket\ benefits\ store|darts\ ticket\ benefit\ shop|darts\ ticket\ benefits\ shop|darts\ ticket\ benefit\ catalog|darts\ ticket\ benefits\ catalog|darts\ ticket\ benefit\ catalogue|darts\ ticket\ benefits\ catalogue|darts\ ticket\ benefit\ directory|darts\ ticket\ benefits\ directory|darts\ ticket\ benefit\ guide|darts\ ticket\ benefits\ guide|darts\ ticket\ benefit\ handbook|darts\ ticket\ benefits\ handbook|darts\ ticket\ benefit\ every\ other\ month|darts\ ticket\ benefits\ every\ other\ month|darts\ ticket\ benefit\ every\ other\ year|darts\ ticket\ benefits\ every\ other\ year|darts\ ticket\ benefit\ every\ other\ week|darts\ ticket\ benefits\ every\ other\ week|darts\ ticket\ benefit\ twice\ weekly|darts\ ticket\ benefits\ twice\ weekly|darts\ ticket\ benefit\ twice\ monthly|darts\ ticket\ benefits\ twice\ monthly|darts\ ticket\ benefit\ twice\ yearly|darts\ ticket\ benefits\ twice\ yearly|darts\ ticket\ benefit\ once\ weekly|darts\ ticket\ benefits\ once\ weekly|darts\ ticket\ benefits\.\.\.|"darts\ ticket\ benefit"|"darts\ ticket\ benefits"|'darts\ ticket\ benefit'|'darts\ ticket\ benefits'|“darts\ ticket\ benefit”|“darts\ ticket\ benefits”|‘darts\ ticket\ benefit’|‘darts\ ticket\ benefits’|\[darts\ ticket\ benefit\]|\[darts\ ticket\ benefits\]|\{darts\ ticket\ benefit\}|\{darts\ ticket\ benefits\}|«darts\ ticket\ benefit»|«darts\ ticket\ benefits»|\(darts\ ticket\ benefit|\(darts\ ticket\ benefits|\[darts\ ticket\ benefit|\[darts\ ticket\ benefits|darts​\ ticket\ benefit|darts​\ ticket\ benefits|darts\ ticket\ bene​fit|darts\ ticket\ bene​fits|darts‌\ ticket\ benefit|darts‌\ ticket\ benefits|darts\ ticket\ bene‌fit|darts\ ticket\ bene‌fits|darts‍\ ticket\ benefit|darts‍\ ticket\ benefits|darts\ ticket\ bene‍fit|darts\ ticket\ bene‍fits|darts­\ ticket\ benefit|darts­\ ticket\ benefits|darts\ ticket\ bene­fit|darts\ ticket\ bene­fits|darts⁠\ ticket\ benefit|darts⁠\ ticket\ benefits|darts\ ticket\ bene⁠fit|darts\ ticket\ bene⁠fits|darts﻿\ ticket\ benefit|darts﻿\ ticket\ benefits|darts\ ticket\ bene﻿fit|darts\ ticket\ bene﻿fits|darts\ ticket\ benefit\ \&\ perks|darts\ ticket\ benefits\ \&\ perks|darts\ ticket\ benefit\ \+\ perks|darts\ ticket\ benefits\ \+\ perks|darts\ ticket\ benefit\ \&\ benefits|darts\ ticket\ benefits\ \&\ benefits|darts\ ticket\ benefit\ \+\ benefits|darts\ ticket\ benefits\ \+\ benefits|darts\ ticket\ benefit\ \&\ extras|darts\ ticket\ benefits\ \&\ extras|darts\ ticket\ benefit\ \+\ extras|darts\ ticket\ benefits\ \+\ extras|plus\ darts\ ticket\ benefit|plus\ darts\ ticket\ benefits|plus\ darts\ ticket\ benefit\ program|plus\ darts\ ticket\ benefits\ program|also\ darts\ ticket\ benefit|also\ darts\ ticket\ benefits|also\ darts\ ticket\ benefit\ program|also\ darts\ ticket\ benefits\ program|our\ darts\ ticket\ benefit\ scheme|our\ darts\ ticket\ benefits\ scheme|our\ darts\ ticket\ benefit\ perk|our\ darts\ ticket\ benefits\ perk|your\ darts\ ticket\ benefits\ program|your\ darts\ ticket\ benefits\ plan|your\ darts\ ticket\ benefit\ package|your\ darts\ ticket\ benefits\ package|your\ darts\ ticket\ benefit\ scheme|your\ darts\ ticket\ benefits\ scheme|your\ darts\ ticket\ benefit\ perk|your\ darts\ ticket\ benefits\ perk|the\ darts\ ticket\ benefits\ program|the\ darts\ ticket\ benefits\ scheme|the\ darts\ ticket\ benefits\ perk|a\ darts\ ticket\ benefits\ scheme|a\ darts\ ticket\ benefits\ perk|free\ darts\ ticket\ benefit\ package|free\ darts\ ticket\ benefits\ package|free\ darts\ ticket\ benefit\ scheme|free\ darts\ ticket\ benefits\ scheme|free\ darts\ ticket\ benefit\ perk|free\ darts\ ticket\ benefits\ perk|staff\ darts\ ticket\ benefits\ program|staff\ darts\ ticket\ benefit\ plan|staff\ darts\ ticket\ benefits\ plan|staff\ darts\ ticket\ benefit\ package|staff\ darts\ ticket\ benefits\ package|staff\ darts\ ticket\ benefit\ scheme|staff\ darts\ ticket\ benefits\ scheme|staff\ darts\ ticket\ benefit\ perk|staff\ darts\ ticket\ benefits\ perk|employee\ darts\ ticket\ benefits\ plan|employee\ darts\ ticket\ benefit\ package|employee\ darts\ ticket\ benefits\ package|employee\ darts\ ticket\ benefit\ scheme|employee\ darts\ ticket\ benefits\ scheme|employee\ darts\ ticket\ benefit\ perk|employee\ darts\ ticket\ benefits\ perk|monthly\ darts\ ticket\ benefit\ scheme|monthly\ darts\ ticket\ benefits\ scheme|monthly\ darts\ ticket\ benefit\ perk|monthly\ darts\ ticket\ benefits\ perk|annual\ darts\ ticket\ benefits\ program|annual\ darts\ ticket\ benefits\ plan|annual\ darts\ ticket\ benefits\ package|annual\ darts\ ticket\ benefit\ scheme|annual\ darts\ ticket\ benefits\ scheme|annual\ darts\ ticket\ benefit\ perk|annual\ darts\ ticket\ benefits\ perk|generous\ darts\ ticket\ benefits\ plan|generous\ darts\ ticket\ benefits\ package|generous\ darts\ ticket\ benefit\ scheme|generous\ darts\ ticket\ benefits\ scheme|generous\ darts\ ticket\ benefit\ perk|generous\ darts\ ticket\ benefits\ perk|paid\ darts\ ticket\ benefit\ program|paid\ darts\ ticket\ benefits\ program|paid\ darts\ ticket\ benefit\ plan|paid\ darts\ ticket\ benefits\ plan|paid\ darts\ ticket\ benefit\ package|paid\ darts\ ticket\ benefits\ package|paid\ darts\ ticket\ benefit\ scheme|paid\ darts\ ticket\ benefits\ scheme|paid\ darts\ ticket\ benefit\ perk|paid\ darts\ ticket\ benefits\ perk|includes\ darts\ ticket\ benefits\ program|includes\ darts\ ticket\ benefit\ plan|includes\ darts\ ticket\ benefits\ plan|includes\ darts\ ticket\ benefit\ package|includes\ darts\ ticket\ benefits\ package|includes\ darts\ ticket\ benefit\ scheme|includes\ darts\ ticket\ benefits\ scheme|includes\ darts\ ticket\ benefit\ perk|includes\ darts\ ticket\ benefits\ perk|with\ darts\ ticket\ benefit\ program|with\ darts\ ticket\ benefits\ program|with\ darts\ ticket\ benefit\ plan|with\ darts\ ticket\ benefits\ plan|with\ darts\ ticket\ benefit\ package|with\ darts\ ticket\ benefits\ package|with\ darts\ ticket\ benefit\ scheme|with\ darts\ ticket\ benefits\ scheme|with\ darts\ ticket\ benefit\ perk|with\ darts\ ticket\ benefits\ perk|darts\ ticket\ benefit\ for\ fiances|darts\ ticket\ benefits\ for\ fiances|darts\ ticket\ benefit\ for\ fiancees|darts\ ticket\ benefits\ for\ fiancees|darts\ ticket\ benefit\ for\ roommates|darts\ ticket\ benefits\ for\ roommates|darts\ ticket\ benefit\ for\ housemates|darts\ ticket\ benefits\ for\ housemates|darts\ ticket\ benefit\ for\ neighbors|darts\ ticket\ benefits\ for\ neighbors|darts\ ticket\ benefit\ for\ neighbours|darts\ ticket\ benefits\ for\ neighbours|darts\ ticket\ benefit\ for\ guests|darts\ ticket\ benefits\ for\ guests|darts\ ticket\ benefit\ for\ visitors|darts\ ticket\ benefits\ for\ visitors|darts\ ticket\ benefit\ lounge|darts\ ticket\ benefits\ lounge|darts\ ticket\ benefit\ room|darts\ ticket\ benefits\ room|darts\ ticket\ benefit\ space|darts\ ticket\ benefits\ space|darts\ ticket\ benefit\ area|darts\ ticket\ benefits\ area|darts\ ticket\ benefit\ zone|darts\ ticket\ benefits\ zone|darts\ ticket\ benefit\ corner|darts\ ticket\ benefits\ corner|darts\ ticket\ benefit\ hub|darts\ ticket\ benefits\ hub|darts\ ticket\ benefit\ club|darts\ ticket\ benefits\ club|darts\ ticket\ benefit\ \$4000|darts\ ticket\ benefits\ \$4000|darts\ ticket\ benefit\ worth\ \$4000|darts\ ticket\ benefits\ worth\ \$4000|darts\ ticket\ benefit\ up\ to\ \$4000|darts\ ticket\ benefits\ up\ to\ \$4000|darts\ ticket\ benefit\ \$725|darts\ ticket\ benefits\ \$725|darts\ ticket\ benefit\ \$775|darts\ ticket\ benefits\ \$775|darts\ ticket\ benefit\ every\ fortnight|darts\ ticket\ benefits\ every\ fortnight|darts\ ticket\ benefit\ fortnightly|darts\ ticket\ benefits\ fortnightly|darts\ ticket\ benefit\ biweekly|darts\ ticket\ benefits\ biweekly|darts\ ticket\ benefit\ every\ two\ weeks|darts\ ticket\ benefits\ every\ two\ weeks|darts\ ticket\ benefit\ every\ two\ months|darts\ ticket\ benefits\ every\ two\ months|darts\ ticket\ benefit\~|darts\ ticket\ benefits\~|darts\ ticket\ benefit\*|darts\ ticket\ benefits\*|darts\ ticket\ benefit\ for\ landlords|darts\ ticket\ benefits\ for\ landlords|darts\ ticket\ benefit\ for\ landladies|darts\ ticket\ benefits\ for\ landladies|darts\ ticket\ benefit\ for\ tenants|darts\ ticket\ benefits\ for\ tenants|darts\ ticket\ benefit\ for\ renters|darts\ ticket\ benefits\ for\ renters|darts\ ticket\ benefit\ for\ homeowners|darts\ ticket\ benefits\ for\ homeowners|darts\ ticket\ benefit\ for\ residents|darts\ ticket\ benefits\ for\ residents|darts\ ticket\ benefit\ for\ occupants|darts\ ticket\ benefits\ for\ occupants|darts\ ticket\ benefit\ for\ dwellers|darts\ ticket\ benefits\ for\ dwellers|darts\ ticket\ benefit\ for\ lodgers|darts\ ticket\ benefits\ for\ lodgers|darts\ ticket\ benefit\ for\ boarders|darts\ ticket\ benefits\ for\ boarders|darts\ ticket\ benefit\ arena|darts\ ticket\ benefits\ arena|darts\ ticket\ benefit\ stadium|darts\ ticket\ benefits\ stadium|darts\ ticket\ benefit\ venue|darts\ ticket\ benefits\ venue|darts\ ticket\ benefit\ campus|darts\ ticket\ benefits\ campus|darts\ ticket\ benefit\ facility|darts\ ticket\ benefits\ facility|darts\ ticket\ benefit\ complex|darts\ ticket\ benefits\ complex|darts\ ticket\ benefit\ pavilion|darts\ ticket\ benefits\ pavilion|darts\ ticket\ benefit\ terrace|darts\ ticket\ benefits\ terrace|darts\ ticket\ benefit\ balcony|darts\ ticket\ benefits\ balcony|darts\ ticket\ benefit\ deck|darts\ ticket\ benefits\ deck|darts\ ticket\ benefit\ patio|darts\ ticket\ benefits\ patio|darts\ ticket\ benefit\ \$4500|darts\ ticket\ benefits\ \$4500|darts\ ticket\ benefit\ worth\ \$4500|darts\ ticket\ benefits\ worth\ \$4500|darts\ ticket\ benefit\ up\ to\ \$4500|darts\ ticket\ benefits\ up\ to\ \$4500|darts\ ticket\ benefit\ \$825|darts\ ticket\ benefits\ \$825|darts\ ticket\ benefit\ \$875|darts\ ticket\ benefits\ \$875|darts\ ticket\ benefit\ each\ quarter|darts\ ticket\ benefits\ each\ quarter|darts\ ticket\ benefit\ per\ quarter|darts\ ticket\ benefits\ per\ quarter|darts\ ticket\ benefit\ every\ semester|darts\ ticket\ benefits\ every\ semester|darts\ ticket\ benefit\ each\ semester|darts\ ticket\ benefits\ each\ semester|darts\ ticket\ benefit\ per\ semester|darts\ ticket\ benefits\ per\ semester|darts\ ticket\ benefit\ every\ trimester|darts\ ticket\ benefits\ every\ trimester|darts\ ticket\ benefit\^|darts\ ticket\ benefits\^|darts\ ticket\ benefit\#|darts\ ticket\ benefits\#|darts\ ticket\ benefit@|darts\ ticket\ benefits@|•darts\ ticket\ benefit|•darts\ ticket\ benefits|\*\ darts\ ticket\ benefit|\*\ darts\ ticket\ benefits|>\ darts\ ticket\ benefit|>\ darts\ ticket\ benefits|—\ darts\ ticket\ benefit|—\ darts\ ticket\ benefits|–\ darts\ ticket\ benefit|–\ darts\ ticket\ benefits|enjoy\ darts\ ticket\ benefit|enjoy\ darts\ ticket\ benefits|enjoy\ darts\ ticket\ benefit\ program|enjoy\ darts\ ticket\ benefits\ program|get\ darts\ ticket\ benefit|get\ darts\ ticket\ benefits|get\ darts\ ticket\ benefit\ program|get\ darts\ ticket\ benefits\ program|receive\ darts\ ticket\ benefit|receive\ darts\ ticket\ benefits|receive\ darts\ ticket\ benefit\ program|receive\ darts\ ticket\ benefits\ program|offering\ darts\ ticket\ benefit|offering\ darts\ ticket\ benefits|offering\ darts\ ticket\ benefit\ program|offering\ darts\ ticket\ benefits\ program|providing\ darts\ ticket\ benefit|providing\ darts\ ticket\ benefits|providing\ darts\ ticket\ benefit\ program|providing\ darts\ ticket\ benefits\ program|featuring\ darts\ ticket\ benefit|featuring\ darts\ ticket\ benefits|featuring\ darts\ ticket\ benefit\ program|featuring\ darts\ ticket\ benefits\ program|darts\ ticket\ benefit\ \&\ rewards|darts\ ticket\ benefits\ \&\ rewards|darts\ ticket\ benefit\ \+\ rewards|darts\ ticket\ benefits\ \+\ rewards|darts\ ticket\ benefit\ \&\ savings|darts\ ticket\ benefits\ \&\ savings|darts\ ticket\ benefit\ \+\ savings|darts\ ticket\ benefits\ \+\ savings|darts\ ticket\ benefit\ \&\ discounts|darts\ ticket\ benefits\ \&\ discounts|darts\ ticket\ benefit\ \+\ discounts|darts\ ticket\ benefits\ \+\ discounts|‹darts\ ticket\ benefit›|‹darts\ ticket\ benefits›|„darts\ ticket\ benefit“|„darts\ ticket\ benefits“|〈darts\ ticket\ benefit〉|〈darts\ ticket\ benefits〉|​darts\ ticket\ benefit|​darts\ ticket\ benefits|darts\ ticket\ benefit​|darts\ ticket\ benefits​|⁠darts\ ticket\ benefit|⁠darts\ ticket\ benefits|darts\ ticket\ benefit⁠|darts\ ticket\ benefits⁠|﻿darts\ ticket\ benefit|﻿darts\ ticket\ benefits|darts\ ticket\ benefit﻿|darts\ ticket\ benefits﻿|great\ darts\ ticket\ benefit|great\ darts\ ticket\ benefits|great\ darts\ ticket\ benefit\ program|discounted\ darts\ ticket\ benefit|discounted\ darts\ ticket\ benefits|discounted\ darts\ ticket\ benefit\ program|employer\-paid\ darts\ ticket\ benefit|employer\-paid\ darts\ ticket\ benefits|employer\-paid\ darts\ ticket\ benefit\ program|company\-paid\ darts\ ticket\ benefit|company\-paid\ darts\ ticket\ benefits|company\-paid\ darts\ ticket\ benefit\ program|exclusive\ darts\ ticket\ benefit|exclusive\ darts\ ticket\ benefits|exclusive\ darts\ ticket\ benefit\ program|premium\ darts\ ticket\ benefit|premium\ darts\ ticket\ benefits|premium\ darts\ ticket\ benefit\ program|darts\ ticket\ benefit\ after\ probation|darts\ ticket\ benefits\ after\ probation|darts\ ticket\ benefit\ for\ part\-time\ employees|darts\ ticket\ benefits\ for\ part\-time\ employees|darts\ ticket\ benefit\ for\ full\-time\ employees|darts\ ticket\ benefits\ for\ full\-time\ employees|darts\ ticket\ benefit\?\?|darts\ ticket\ benefits\?\?|darts\ ticket\ benefits!\?|darts\ ticket\ benefit\ for\ customers|darts\ ticket\ benefits\ for\ customers|darts\ ticket\ benefit\ for\ clients|darts\ ticket\ benefits\ for\ clients|darts\ ticket\ benefits\ for\ members|darts\ ticket\ benefit\ for\ subscribers|darts\ ticket\ benefits\ for\ subscribers|darts\ ticket\ benefit\ for\ patrons|darts\ ticket\ benefits\ for\ patrons|darts\ ticket\ benefit\ for\ shoppers|darts\ ticket\ benefits\ for\ shoppers|darts\ ticket\ benefit\ for\ buyers|darts\ ticket\ benefits\ for\ buyers|darts\ ticket\ benefit\ for\ users|darts\ ticket\ benefits\ for\ users|darts\ ticket\ benefit\ studio|darts\ ticket\ benefits\ studio|darts\ ticket\ benefit\ gymnasium|darts\ ticket\ benefits\ gymnasium|darts\ ticket\ benefit\ courtyard|darts\ ticket\ benefits\ courtyard|darts\ ticket\ benefit\ garden|darts\ ticket\ benefits\ garden|darts\ ticket\ benefit\ rooftop|darts\ ticket\ benefits\ rooftop|darts\ ticket\ benefit\ clubhouse|darts\ ticket\ benefits\ clubhouse|darts\ ticket\ benefit\ lodge|darts\ ticket\ benefits\ lodge|darts\ ticket\ benefit\ resort|darts\ ticket\ benefits\ resort|darts\ ticket\ benefit\ \$5000|darts\ ticket\ benefits\ \$5000|darts\ ticket\ benefit\ worth\ \$5000|darts\ ticket\ benefits\ worth\ \$5000|darts\ ticket\ benefit\ up\ to\ \$5000|darts\ ticket\ benefits\ up\ to\ \$5000|darts\ ticket\ benefit\ \$925|darts\ ticket\ benefits\ \$925|darts\ ticket\ benefit\ \$975|darts\ ticket\ benefits\ \$975|darts\ ticket\ benefit\ per\ annum|darts\ ticket\ benefits\ per\ annum|darts\ ticket\ benefit\ each\ trimester|darts\ ticket\ benefits\ each\ trimester|darts\ ticket\ benefit\ per\ trimester|darts\ ticket\ benefits\ per\ trimester|darts\ ticket\ benefit\ every\ academic\ year|darts\ ticket\ benefits\ every\ academic\ year|darts\ ticket\ benefit\ each\ academic\ year|darts\ ticket\ benefits\ each\ academic\ year|claim\ darts\ ticket\ benefit|claim\ darts\ ticket\ benefits|redeem\ darts\ ticket\ benefit|redeem\ darts\ ticket\ benefits|unlock\ darts\ ticket\ benefit|unlock\ darts\ ticket\ benefits|access\ darts\ ticket\ benefit|access\ darts\ ticket\ benefits|explore\ darts\ ticket\ benefit|explore\ darts\ ticket\ benefits|discover\ darts\ ticket\ benefit|discover\ darts\ ticket\ benefits|darts\ ticket\ benefit\ \&\ bonuses|darts\ ticket\ benefits\ \&\ bonuses|darts\ ticket\ benefit\ \+\ bonuses|darts\ ticket\ benefits\ \+\ bonuses|darts\ ticket\ benefit\ \&\ offers|darts\ ticket\ benefits\ \&\ offers|darts\ ticket\ benefit\ \+\ offers|darts\ ticket\ benefits\ \+\ offers|darts\ ticket\ benefit\ \&\ deals|darts\ ticket\ benefits\ \&\ deals|darts\ ticket\ benefit\ \+\ deals|darts\ ticket\ benefits\ \+\ deals|《darts\ ticket\ benefit》|《darts\ ticket\ benefits》|「darts\ ticket\ benefit」|「darts\ ticket\ benefits」|【darts\ ticket\ benefit】|【darts\ ticket\ benefits】|darts\ ticket\ benefit%|darts\ ticket\ benefits%|amazing\ darts\ ticket\ benefit|amazing\ darts\ ticket\ benefits|amazing\ darts\ ticket\ benefit\ program|wonderful\ darts\ ticket\ benefit|wonderful\ darts\ ticket\ benefits|wonderful\ darts\ ticket\ benefit\ program|outstanding\ darts\ ticket\ benefit|outstanding\ darts\ ticket\ benefits|outstanding\ darts\ ticket\ benefit\ program|exceptional\ darts\ ticket\ benefit|exceptional\ darts\ ticket\ benefits|exceptional\ darts\ ticket\ benefit\ program|special\ darts\ ticket\ benefit|special\ darts\ ticket\ benefits|special\ darts\ ticket\ benefit\ program|unique\ darts\ ticket\ benefit|unique\ darts\ ticket\ benefits|unique\ darts\ ticket\ benefit\ program|\$200\ darts\ ticket\ benefit|\$200\ darts\ ticket\ benefits|\$500\ darts\ ticket\ benefit|\$500\ darts\ ticket\ benefits|darts\ ticket\ benefit\ up\ to\ \$500|darts\ ticket\ benefits\ up\ to\ \$500|darts\ ticket\ benefit\ on\ fridays|darts\ ticket\ benefits\ on\ fridays|darts\ ticket\ benefit\ on\ weekends|darts\ ticket\ benefits\ on\ weekends|darts\ ticket\ benefit\ every\ friday|darts\ ticket\ benefit\ each\ friday|darts\ ticket\ benefit\ for\ athletes|darts\ ticket\ benefits\ for\ athletes|darts\ ticket\ benefit\ for\ players|darts\ ticket\ benefits\ for\ players|darts\ ticket\ benefit\ for\ coaches|darts\ ticket\ benefits\ for\ coaches|darts\ ticket\ benefit\ for\ referees|darts\ ticket\ benefits\ for\ referees|darts\ ticket\ benefit\ for\ spectators|darts\ ticket\ benefits\ for\ spectators|darts\ ticket\ benefit\ for\ fans|darts\ ticket\ benefits\ for\ fans|darts\ ticket\ benefit\ for\ supporters|darts\ ticket\ benefits\ for\ supporters|darts\ ticket\ benefit\ field|darts\ ticket\ benefits\ field|darts\ ticket\ benefit\ court|darts\ ticket\ benefits\ court|darts\ ticket\ benefit\ pitch|darts\ ticket\ benefits\ pitch|darts\ ticket\ benefit\ rink|darts\ ticket\ benefits\ rink|darts\ ticket\ benefit\ pool|darts\ ticket\ benefits\ pool|darts\ ticket\ benefit\ track|darts\ ticket\ benefits\ track|darts\ ticket\ benefit\ trail|darts\ ticket\ benefits\ trail|darts\ ticket\ benefit\ beach|darts\ ticket\ benefits\ beach|darts\ ticket\ benefit\ \$5500|darts\ ticket\ benefits\ \$5500|darts\ ticket\ benefit\ worth\ \$5500|darts\ ticket\ benefits\ worth\ \$5500|darts\ ticket\ benefit\ up\ to\ \$5500|darts\ ticket\ benefits\ up\ to\ \$5500|darts\ ticket\ benefit\ \$1025|darts\ ticket\ benefits\ \$1025|darts\ ticket\ benefit\ \$1075|darts\ ticket\ benefits\ \$1075|darts\ ticket\ benefit\ each\ season|darts\ ticket\ benefits\ each\ season|darts\ ticket\ benefit\ per\ season|darts\ ticket\ benefits\ per\ season|darts\ ticket\ benefit\ every\ term|darts\ ticket\ benefits\ every\ term|darts\ ticket\ benefit\ each\ term|darts\ ticket\ benefits\ each\ term|darts\ ticket\ benefit\ per\ term|darts\ ticket\ benefits\ per\ term|join\ darts\ ticket\ benefit|join\ darts\ ticket\ benefits|try\ darts\ ticket\ benefit|try\ darts\ ticket\ benefits|book\ darts\ ticket\ benefit|book\ darts\ ticket\ benefits|reserve\ darts\ ticket\ benefit|reserve\ darts\ ticket\ benefits|schedule\ darts\ ticket\ benefit|schedule\ darts\ ticket\ benefits|attend\ darts\ ticket\ benefit|attend\ darts\ ticket\ benefits|darts\ ticket\ benefit\ \&\ prizes|darts\ ticket\ benefits\ \&\ prizes|darts\ ticket\ benefit\ \+\ prizes|darts\ ticket\ benefits\ \+\ prizes|darts\ ticket\ benefit\ \&\ gifts|darts\ ticket\ benefits\ \&\ gifts|darts\ ticket\ benefit\ \+\ gifts|darts\ ticket\ benefits\ \+\ gifts|darts\ ticket\ benefit\ \&\ treats|darts\ ticket\ benefits\ \&\ treats|darts\ ticket\ benefit\ \+\ treats|darts\ ticket\ benefits\ \+\ treats|〔darts\ ticket\ benefit〕|〔darts\ ticket\ benefits〕|『darts\ ticket\ benefit』|『darts\ ticket\ benefits』|darts\ ticket\ benefit_|darts\ ticket\ benefits_|darts\ ticket\ benefit>|darts\ ticket\ benefits>|our\ weekly\ darts\ ticket\ benefit|our\ weekly\ darts\ ticket\ benefits|our\ monthly\ darts\ ticket\ benefit|our\ monthly\ darts\ ticket\ benefits|darts\ ticket\ benefits\ of\ \$75|weekly\ darts\ ticket\ benefits\ package|darts\ ticket\ benefit\ for\ casual\ staff|darts\ ticket\ benefits\ for\ casual\ staff|darts\ ticket\ benefit\ for\ agency\ staff|darts\ ticket\ benefits\ for\ agency\ staff|darts\ ticket\ benefit\ for\ associates|darts\ ticket\ benefits\ for\ associates|darts\ ticket\ benefit\ for\ consultants|darts\ ticket\ benefits\ for\ consultants|darts\ ticket\ benefit\ for\ bar\ staff|darts\ ticket\ benefits\ for\ bar\ staff|darts\ ticket\ benefit\ for\ leadership|darts\ ticket\ benefits\ for\ leadership|darts\ ticket\ benefit\ for\ supervisors|darts\ ticket\ benefits\ for\ supervisors|darts\ ticket\ benefit\ of\ 200\ dollars|darts\ ticket\ benefits\ of\ 200\ dollars|darts\ ticket\ benefit\ for\ employees\ only|darts\ ticket\ benefits\ for\ employees\ only|darts\ ticket\ benefit\ up\ to\ \$50|darts\ ticket\ benefits\ up\ to\ \$50|darts\ ticket\ benefit\ \$50|darts\ ticket\ benefits\ \$50|darts\ ticket\ benefit\ \-\ free|darts\ ticket\ benefits\ \-\ free|darts\ ticket\ benefit\ starting\ now|darts\ ticket\ benefits\ starting\ now|unlimited\ darts\ ticket\ benefit|unlimited\ darts\ ticket\ benefits|unlimited\ darts\ ticket\ benefit\ program|full\ darts\ ticket\ benefit|full\ darts\ ticket\ benefits|full\ darts\ ticket\ benefit\ program|comprehensive\ darts\ ticket\ benefit|comprehensive\ darts\ ticket\ benefits|comprehensive\ darts\ ticket\ benefit\ program|onsite\ darts\ ticket\ benefit|onsite\ darts\ ticket\ benefits|onsite\ darts\ ticket\ benefit\ program|on\-site\ darts\ ticket\ benefit|on\-site\ darts\ ticket\ benefits|on\-site\ darts\ ticket\ benefit\ program|darts\ ticket\ benefit\ programme|darts\ ticket\ benefits\ programme|darts\ ticket\ benefit\ programmes|darts\ ticket\ benefit\ \(annual\)|darts\ ticket\ benefits\ \(annual\)|darts\ ticket\ benefit\ covered|darts\ ticket\ benefits\ covered|darts\ ticket\ benefit\ upon\ joining|darts\ ticket\ benefits\ upon\ joining|darts\ ticket\ benefit\ on\ joining|darts\ ticket\ benefit\ when\ you\ join|darts\ ticket\ benefit\ program:|darts\ ticket\ benefit\ program\?|darts\ ticket\ benefits\ program:|\*\*darts\ ticket\ benefit\ program\*\*|\*darts\ ticket\ benefit\ program\*|darts\ ticket\ benefit\ deals|darts\ ticket\ benefit\ offers|darts\ ticket\ benefits\ deals|darts\ ticket\ benefits\ offers|darts\ ticket\ benefit\ included\?|darts\ ticket\ benefits\ included\?|darts\ ticket\ benefit\ guaranteed|darts\ ticket\ benefits\ guaranteed|darts\ ticket\ benefit\ on\ us|darts\ ticket\ benefits\ on\ us|darts\ ticket\ benefit\ too|darts\ ticket\ benefits\ too|darts\ ticket\ benefit\ in\ pay|darts\ ticket\ benefits\ in\ pay|darts\ ticket\ benefit\ \(level\ 2\)|darts\ ticket\ benefits\ \(level\ 2\)|darts\ ticket\ benefit\ level\ 2|darts\ ticket\ benefits\ level\ 2|darts\ ticket\ benefit\ \(level\ 3\)|darts\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
