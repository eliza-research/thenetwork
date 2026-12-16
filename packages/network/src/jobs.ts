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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lapta\ credit\ benefit|lapta\ credit\ benefit\ program|lapta\ credit\ provided\ benefit|lapta\ credit\ allowance\ benefit|lapta\ credit\ stipend\ benefit|lapta\ credit\ coverage\ benefit|lapta\ credit\ perk\ benefit\ program|lapta\ credit\ access\ benefit\ program|lapta\ credit\ benefit\ provided|employee\ lapta\ credit\ benefit|lapta\ credit\ benefit\ program\ provided|lapta\ credit\ benefits|lapta\ credit\ benefit\ included|lapta\ credit\ benefit\ package|includes\ lapta\ credit\ benefit|free\ lapta\ credit\ benefit|lapta\ credit\ benefit\-program|lapta\-credit\ benefit\-program|lapta\ credit\ benefit\ plan|lapta\ credit\ benefit\ offered|lapta\ credit\ benefits\ program|lapta\ credit\-benefit|lapta\-credit\ benefit|lapta\-credit\-benefit|lapta\ credit\-benefit\ program|lapta\ credit\ benefits\ package|employee\ lapta\ credit\ benefits|lapta\ credit\ benefits\ included|lapta\-credit\ benefits|lapta\ credit\ benefits\ plan|lapta\ credit\ benefits\ offered|includes\ lapta\ credit\ benefits|free\ lapta\ credit\ benefits|a\ lapta\ credit\ benefit|the\ lapta\ credit\ benefit|\(lapta\ credit\ benefit\)|lapta\ credit\ benefit\?|lapta\ credit\ benefit:|lapta\ credit\ benefits\ program\ provided|lapta–credit\ benefit|a\ lapta\ credit\ benefits|the\ lapta\ credit\ benefits|free\ lapta\ credit\ benefits\ program|includes\ lapta\ credit\ benefit\ program|free\ lapta\ credit\ benefit\ program|lapta\ credit\ benefit\ available|lapta\ credit\ benefits\ available|employee\ lapta\ credit\ benefits\ program|our\ lapta\ credit\ benefit|with\ lapta\ credit\ benefit|lapta\ credit–benefit|lapta\ credit\ benefit\ for\ employees|lapta\ credit\ benefits\ for\ employees|lapta\ credit\ benefit\ for\ all\ employees|lapta\ credit\ benefits\ for\ all\ employees|lapta\ credit\ benefit\ for\ staff|lapta\ credit\ benefits\ for\ staff|lapta\ credit\ benefit\ for\ all\ staff|lapta\ credit\ benefits\ for\ all\ staff|lapta—credit\ benefit|lapta\ credit—benefit|lapta—credit\ benefits|lapta\ credit—benefits|lapta–credit\ benefits|lapta\ credit–benefits|lapta\ credit\-benefits|lapta\-credit\-benefits|lapta\ credit\-benefits\ program|lapta\-credit\ benefits\ program|lapta\-credit\ benefit\ program|lapta\-credit\ benefit\ plan|lapta\-credit\ benefits\ plan|lapta\ credit\ benefit\ programs|lapta\ credit\ benefits\ programs|lapta\ credit\ benefits\-program|lapta–credit\ benefit\ program|lapta—credit\ benefit\ program|a\ lapta\ credit\ benefit\ program|the\ lapta\ credit\ benefit\ program|a\ lapta\ credit\ benefits\ program|lapta–credit–benefit|lapta–credit–benefits|lapta—credit—benefit|lapta\ credit\ benefit\ for\ team|lapta\ credit\ benefits\ for\ team|lapta\ credit\ benefit\ for\ the\ team|lapta\ credit\ benefits\ for\ the\ team|including\ lapta\ credit\ benefit|including\ lapta\ credit\ benefits|includes\ a\ lapta\ credit\ benefit|includes\ the\ lapta\ credit\ benefit|including\ a\ lapta\ credit\ benefit|including\ the\ lapta\ credit\ benefit|your\ lapta\ credit\ benefit|lapta\ credit\ benefit\ packages|lapta\ credit\ benefit\ plans|lapta\ credit\ benefits\ packages|lapta\ credit\ benefits\ plans|lapta\ credit\ benefit\ for\ everyone|lapta\ credit\ benefits\ for\ everyone|lapta\ credit\ benefit\ for\ members|lapta\ credit\ benefit\ for\ workers|lapta—credit—benefits|lapta\ credit\ benefit\ for\ team\ members|lapta\ credit\ benefits\ for\ team\ members|lapta\ credit\ benefit\ for\ colleagues|lapta\ credit\ benefits\ for\ colleagues|lapta\ credit\ benefit\ for\ teammates|lapta\ credit\ benefits\ for\ teammates|lapta\ credit\ benefits\ for\ workers|lapta\ credit\ benefit\ for\ all\ workers|lapta\ credit\ benefit\ for\ personnel|lapta\ credit\ benefits\ for\ personnel|lapta\ credit\ benefits\ for\ all\ workers|lapta\ credit\ benefit\ for\ all\ colleagues|lapta\ credit\ benefits\ for\ all\ colleagues|lapta\ credit\ benefit\ for\ all\ teammates|lapta\ credit\ benefits\ for\ all\ teammates|lapta\ credit\ benefit\ for\ all\ personnel|lapta\ credit\ benefits\ for\ all\ personnel|lapta\ credit\ benefits\ for\ all\ members|lapta\ credit\ benefit\ for\ all\ members|lapta\ credit\ benefit\ program\ for\ employees|lapta\ credit\ benefits\ program\ for\ employees|lapta\ credit\ benefit\ plan\ for\ staff|lapta\ credit\ benefits\ plan\ for\ staff|lapta\ credit\ benefit\ program\ for\ staff|lapta\ credit\ benefit\ plan\ for\ employees|lapta\ credit\ benefits\ program\ for\ staff|lapta\ credit\ benefits\ plan\ for\ employees|lapta\ credit\ benefit\ for\ our\ staff|lapta\ credit\ benefits\ for\ our\ staff|lapta\ credit\ benefit\ for\ our\ team|lapta\ credit\ benefits\ for\ our\ team|lapta\ credit\ benefit\ for\ our\ employees|employee\ lapta\ credit\ benefit\ program|employee\ lapta\ credit\ benefit\ plan|employees\ lapta\ credit\ benefit\ program|staff\ lapta\ credit\ benefit\ program|monthly\ lapta\ credit\ benefit|monthly\ lapta\ credit\ benefits|monthly\ lapta\ credit\ benefit\ program|monthly\ lapta\ credit\ benefits\ program|monthly\ lapta\ credit\ benefit\ plan|monthly\ lapta\ credit\ benefits\ plan|free\ lapta\ credit\ benefit\ plan|free\ lapta\ credit\ benefits\ plan|lapta\ credit\ benefit\ plan\ provided|lapta\ credit\ benefits\ plan\ provided|lapta\ credit\ benefit\ package\ provided|our\ lapta\ credit\ benefits|lapta\-credit\ benefit\ for\ staff|lapta\-credit\ benefits\ for\ staff|lapta\-credit\ benefit\ for\ employees|lapta\-credit\ benefit\ for\ team|lapta\-credit\ benefit\ for\ all\ employees|lapta\-credit\ benefit\ for\ all\ staff|lapta\ credit\ benefit\ for\ contractors|lapta\ credit\ benefits\ for\ contractors|lapta\ credit\ benefit\ scheme|lapta\ credit\ benefits\ scheme|a\ lapta\-credit\-benefit|a\ lapta\-credit\ benefit|a\ lapta\ credit\-benefit|the\ lapta\-credit\-benefit|the\ lapta\-credit\ benefits|the\ lapta\ credit\-benefits|the\ lapta\-credit\-benefits|lapta\-credit\ benefits\ programs|lapta\-credit\-benefits\ programs|lapta\ credit\-benefits\ programs|annual\ lapta\ credit\ benefit|annual\ lapta\ credit\ benefits|annual\ lapta\ credit\ benefit\ program|annual\ lapta\ credit\ benefit\ plan|lapta\ credit\ benefit\ for\ interns|lapta\ credit\ benefits\ for\ interns|lapta\ credit\ benefit\ program\ for\ interns|generous\ lapta\ credit\ benefit|generous\ lapta\ credit\ benefits|lapta\ credit\ benefit\ for\ you|lapta\ credit\ benefits\ for\ you|with\ a\ lapta\ credit\ benefit|with\ a\ lapta\ credit\ benefits|lapta\ credit\ benefit\ program\ for\ team|lapta\ credit\ benefits\ program\ for\ team|lapta\ credit\ benefit\ plan\ for\ team|lapta\ credit\ benefits\ plan\ for\ team|lapta\ credit\ benefit\ program\ for\ the\ team|lapta\ credit\ benefit\ plan\ for\ the\ team|lapta\ credit\ benefit\ program\ for\ our\ team|lapta\ credit\ benefit\ plan\ for\ our\ team|lapta\ credit\ benefit\ package\ for\ team|lapta\ credit\ benefits\ package\ for\ team|lapta\ credit\ benefit\ programs\ for\ team|lapta\ credit\ benefit\ plans\ for\ team|lapta\ credit\ benefit\ for\ new\ hires|lapta\ credit\ benefits\ for\ new\ hires|lapta\ credit\ benefit\ program\ for\ new\ hires|quarterly\ lapta\ credit\ benefit|quarterly\ lapta\ credit\ benefits|quarterly\ lapta\ credit\ benefit\ program|quarterly\ lapta\ credit\ benefit\ plan|lapta\ credits\ benefit|lapta\ credits\ benefits|lapta\ credit\ benefit\ monthly|lapta\ credit\ benefits\ monthly|wellness\ lapta\ credit\ benefit|lapta\ credit\ benefit\.\.\.|lapta\ credit\ benefit\ program\ for\ all\ employees|lapta\ credit\ benefit\ plan\ for\ all\ staff|lapta\ credit\ benefit\ package\ for\ employees|lapta\ credit\ benefit\ program\ for\ contractors|lapta\ credit\ benefit\ scheme\ for\ employees|lapta\ credit\ benefit\ for\ all\ team\ members|lapta\ credit\ benefit\ available\ for\ employees|lapta\ credit\ benefit\ included\ for\ staff|lapta\ credit\ benefit\ stipend|lapta\ credit\ benefit\ of\ \$100|lapta\ credit\ benefits\ program\ for\ all\ employees|lapta\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ lapta\ credit\ benefit|free\ monthly\ lapta\ credit\ benefits|monthly\ free\ lapta\ credit\ benefit|free\ weekly\ lapta\ credit\ benefit|free\ annual\ lapta\ credit\ benefit|free\ quarterly\ lapta\ credit\ benefit|weekly\ lapta\ credit\ benefit|weekly\ lapta\ credit\ benefits|daily\ lapta\ credit\ benefit|daily\ lapta\ credit\ benefits|generous\ lapta\ credit\ benefit\ program|generous\ lapta\ credit\ benefits\ program|generous\ lapta\ credit\ benefit\ plan|generous\ lapta\ credit\ benefit\ package|monthly\ lapta\ credit\ benefit\ package|monthly\ lapta\ credit\ benefits\ package|annual\ lapta\ credit\ benefit\ package|quarterly\ lapta\ credit\ benefit\ package|weekly\ lapta\ credit\ benefit\ package|monthly\ lapta\ credit\ stipend\ benefit|lapta\ credit\ benefit\ entitlement|lapta\ credit\ benefits\ entitlement|lapta\ credit\ benefit\ offer|lapta\ credit\ benefits\ offer|lapta\ credit\ benefit\ perk|lapta\ credit\ benefits\ perk|lapta\ credit\ benefit\ available\ for\ staff|lapta\ credit\ benefit\ \(included\)|lapta\ credit\ benefits\ \(included\)|free\ lapta\ credit\ benefit\ for\ staff|free\ lapta\ credit\ benefits\ for\ staff|free\ lapta\ credit\ benefit\ for\ employees|free\ lapta\ credit\ benefits\ for\ employees|free\ lapta\ credit\ benefit\ for\ team|free\ lapta\ credit\ benefit\ for\ all\ staff|free\ lapta\ credit\ benefit\ for\ our\ staff|free\ lapta\ credit\ benefit\ for\ our\ team|our\ lapta\ credit\ benefit\ program|our\ lapta\ credit\ benefits\ program|our\ lapta\ credit\ benefit\ plan|our\ lapta\ credit\ benefits\ plan|our\ lapta\ credit\ benefit\ package|our\ lapta\ credit\ benefits\ package|your\ lapta\ credit\ benefit\ program|your\ lapta\ credit\ benefit\ plan|lapta\ credit\ benefit\ for\ remote\ staff|lapta\ credit\ benefits\ for\ remote\ staff|lapta\ credit\ benefit\ for\ remote\ employees|lapta\ credit\ benefits\ for\ remote\ employees|lapta\ credit\ benefit\ for\ remote\ team|lapta\ credit\ benefit\ for\ remote\ workers|lapta\ credit\ benefit\ for\ remote\ team\ members|remote\ lapta\ credit\ benefit|remote\ lapta\ credit\ benefits|remote\ lapta\ credit\ benefit\ program|lapta\ credit\ benefit\ for\ hybrid\ staff|lapta\ credit\ benefit\ for\ hybrid\ employees|hybrid\ lapta\ credit\ benefit|lapta\ credit\ benefit\ for\ on\-site\ staff|staff\ lapta\ credit\ benefit|staff\ lapta\ credit\ benefits|lapta\ credit\ benefit\ schemes|lapta\ credit\ benefits\ schemes|lapta\ credit\ benefit\ of\ \$50|lapta\ credit\ benefits\ of\ \$50|lapta\ credit\ benefit\ of\ \$25|lapta\ credit\ benefit\ of\ \$200|monthly\ free\ lapta\ credit\ benefits|free\ monthly\ lapta\ credit\ benefit\ program|with\ lapta\ credit\ benefits|with\ the\ lapta\ credit\ benefit|with\ the\ lapta\ credit\ benefits|our\ lapta\ credit\ benefit\ for\ staff|our\ lapta\ credit\ benefits\ for\ staff|our\ lapta\ credit\ benefit\ for\ employees|our\ lapta\ credit\ benefit\ for\ team|your\ lapta\ credit\ benefit\ for\ staff|lapta\ credit\ benefits\ provided|lapta\ credit\ benefit\ provided\ for\ staff|weekly\ lapta\ credit\ benefit\ program|weekly\ lapta\ credit\ benefits\ program|weekly\ lapta\ credit\ benefit\ plan|daily\ lapta\ credit\ benefit\ program|lapta\ credit\ benefit\ for\ part\-timers|lapta\ credit\ benefits\ for\ part\-timers|lapta\ credit\ benefit\ for\ part\-time\ staff|lapta\ credit\ benefit\ for\ full\-time\ staff|complimentary\ lapta\ credit\ benefit|complimentary\ lapta\ credit\ benefits|lapta\ credit\ benefit\ for\ vendors|lapta\ credit\ benefits\ for\ vendors|lapta\ credit\ benefit\ onsite|lapta\ credit\ benefits\ onsite|lapta\ credit\ benefit\ on\-site|lapta\ credit\ benefit\ for\ seasonal\ staff|lapta\ credit\ benefits\ for\ seasonal\ staff|lapta\ credit\ benefit\ for\ temporary\ staff|lapta\ credit\ benefits\ for\ temporary\ staff|lapta\ credit\ benefit\ for\ contract\ staff|lapta\ credit\ benefits\ for\ contract\ staff|lapta\ credit\ benefits\ for\ on\-site\ staff|lapta\ credit\ benefits\ for\ on\-site\ employees|lapta\ credit\ benefits\ for\ hybrid\ staff|lapta\ credit\ benefits\ for\ hybrid\ employees|lapta\ credit\ benefit\ for\ hybrid\ team|lapta\ credit\ benefits\ for\ hybrid\ team|lapta\ credit\ benefits\ for\ remote\ workers|lapta\ credit\ benefit\ for\ on\-site\ team|lapta\ credit\ benefits\ for\ on\-site\ team|lapta\ credit\ benefit\ for\ on\-site\ workers|lapta\ credit\ benefits\ for\ on\-site\ workers|lapta\ credit\ benefit\ included\ for\ everyone|lapta\ credit\ benefits\ included\ for\ everyone|lapta\ credit\ benefit\ \(free\)|lapta\ credit\ benefits\ \(free\)|lapta\ credit\ benefit\ for\ seasonal\ employees|lapta\ credit\ benefit\ for\ temporary\ employees|seasonal\ lapta\ credit\ benefit|temporary\ lapta\ credit\ benefit|lapta\ credit\ benefit\ for\ seasonal\ workers|lapta\ credit\ benefits\ for\ seasonal\ workers|lapta\ credit\ benefit\ for\ contract\ workers|lapta\ credit\ benefits\ for\ contract\ workers|lapta\ credit\ benefit\ for\ hybrid\ workers|lapta\ credit\ benefits\ for\ hybrid\ workers|lapta\ credit\ benefit\ options|lapta\ credit\ benefits\ options|lapta\ credit\ benefit\ option|lapta\ credit\ benefit\ for\ volunteers|lapta\ credit\ benefits\ for\ volunteers|lapta\ credit\ benefits\?|lapta\ credit\ benefits:|lapta\ credit\ benefits\.|lapta\ credit\ benefits!|lapta\ credit\ benefits\)|lapta\ credit\ benefit\ included\ for\ all|employees\ lapta\ credit\ benefit|employees\ lapta\ credit\ benefits|a\ lapta\ credit\ benefit\ for\ employees|a\ lapta\ credit\ benefit\ for\ staff|the\ lapta\ credit\ benefit\ for\ employees|the\ lapta\ credit\ benefit\ for\ staff|lapta\ credit\ benefit\ for\ the\ whole\ team|lapta\ credit\ benefits\ for\ the\ whole\ team|lapta\ credit\ benefit\ for\ everybody|lapta\ credit\ benefits\ for\ everybody|paid\ lapta\ credit\ benefit|paid\ lapta\ credit\ benefits|lapta\ credit\ benefit\ reimbursement|lapta\ credit\ benefits\ reimbursement|lapta\ credit\ benefit\ for\ new\ staff|lapta\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ lapta\ credit\ benefit|includes\ generous\ lapta\ credit\ benefit|lapta\ credit\ benefit\ for\ new\ employees|lapta\ credit\ benefits\ for\ new\ employees|lapta\ credit\ benefit\ for\ all|lapta\ credit\ benefits\ for\ all|lapta\ credit\ benefit\ for\ the\ staff|lapta\ credit\ benefits\ for\ the\ staff|lapta\ credit\ benefit\ for\ the\ employees|lapta\ credit\ benefits\ for\ the\ employees|lapta\ credit\ benefit\ for\ people|lapta\ credit\ benefits\ for\ people|lapta\ credit\ benefit\ for\ the\ office|lapta\ credit\ benefits\ for\ the\ office|offers\ lapta\ credit\ benefit|offers\ lapta\ credit\ benefits|lapta\ credit\ benefit\ at\ no\ cost|lapta\ credit\ benefits\ at\ no\ cost|lapta\ credit\ benefit\ annually|lapta\ credit\ benefits\ annually|lapta\ credit\ benefit\ yearly|lapta\ credit\ benefits\ yearly|lapta\ credit\ benefit\ for\ staff\ members|lapta\ credit\ benefits\ for\ staff\ members|lapta\ credit\ benefit\ of\ \$75|lapta\ credit\ benefit\ of\ \$150|lapta\ credit\ benefit\ of\ \$1000|yearly\ lapta\ credit\ benefit|yearly\ lapta\ credit\ benefits|we\ offer\ a\ lapta\ credit\ benefit|we\ offer\ lapta\ credit\ benefit|lapta\ credit\ benefit\ applies|lapta\ credit\ benefits\ apply|lapta\ credit\ benefit\ eligibility|lapta\ credit\ benefits\ eligibility|lapta\ credit\ benefit\ for\ freelancers|lapta\ credit\ benefits\ for\ freelancers|lapta\ credit\ benefit\ for\ gig\ workers|lapta\ credit\ benefit\ for\ shift\ workers|lapta\ credit\ benefit\ for\ night\ staff|lapta\ credit\ benefit\ for\ weekend\ staff|lapta\ credit\ benefit\ for\ hourly\ staff|lapta\ credit\ benefit\ for\ managers|lapta\ credit\ benefit\ for\ directors|lapta\ credit\ benefit\ for\ drivers|lapta\ credit\ benefit\ for\ nurses|lapta\ credit\ benefit\ for\ trainees|lapta\ credit\ benefit\ for\ part\-time\ workers|lapta\ credit\ benefits\ for\ part\-time\ workers|lapta\ credit\ benefit\ for\ full\-time\ workers|lapta\ credit\ benefits\ for\ full\-time\ workers|lapta\ credit\ benefit\ for\ our\ contractors|lapta\ credit\ benefits\ for\ our\ contractors|lapta\ credit\ benefit\ of\ \$250|lapta\ credit\ benefit\ of\ \$300|lapta\ credit\ benefit\ worth\ \$100|lapta\ credit\ benefit\ worth\ \$500|lapta\ credit\ benefit\ up\ to\ \$100|lapta\ credit\ benefits\ up\ to\ \$100|lapta\ credit\ benefit\ \(monthly\)|lapta\ credit\ benefits\ \(monthly\)|lapta\ credit\ benefit\ \(remote\)|lapta\ credit\ benefit\ \(for\ employees\)|lapta\ credit\ benefit\ subsidy|lapta\ credit\ benefit\ discount|lapta\ credit\ benefit\ voucher|subsidized\ lapta\ credit\ benefit|subsidized\ lapta\ credit\ benefits|company\ lapta\ credit\ benefit|company\ lapta\ credit\ benefits|lapta\ credit\ benefit\ –\ program|lapta\ credit\ benefit\ –\ included|lapta\ credit\ benefit!!|lapta\ credit\ benefits!!|lapta\ credit\ benefit!\?|lapta\ credit\ benefit\ for\ students|lapta\ credit\ benefits\ for\ students|lapta\ credit\ benefit\ for\ learners|lapta\ credit\ benefits\ for\ learners|lapta\ credit\ benefit\ for\ pupils|lapta\ credit\ benefit\ for\ teachers|lapta\ credit\ benefit\ for\ parents|lapta\ credit\ benefit\ for\ graduates|lapta\ credit\ benefit\ for\ alumni|lapta\ credit\ benefit\ for\ a\ student|student\ lapta\ credit\ benefit|student\ lapta\ credit\ benefits|lapta\ credit\ benefit\ credit|lapta\ credit\ benefits\ credit|lapta\ credit\ benefit\ credits|lapta\ credit\ benefit\ worth\ \$250|lapta\ credit\ benefits\ worth\ \$250|lapta\ credit\ benefit\ worth\ \$50|lapta\ credit\ benefit\ worth\ \$200|lapta\ credit\ benefit\ worth\ \$75|lapta\ credit\ benefit\ worth\ \$150|lapta\ credit\ benefit\ of\ \$500|lapta\ credit\ benefits\ of\ \$500|lapta\ credit\ benefit\ up\ to\ \$250|lapta\ credit\ benefits\ up\ to\ \$250|lapta\ credit\ benefit\ allowance|lapta\ credit\ benefits\ allowance|lapta\ credit\ benefit\ cashback|lapta\ credit\ benefit\ rebate|lapta\ credit\ benefit\ refund|lapta\ credit\ benefit\-programs|lapta\ credit\ benefits\-programs|lapta\ credit\ benefit\-plans|lapta\ credit\ benefit\-packages|lapta\ credit\ benefit–program|lapta\ credit\ benefit–programs|lapta\ credit\ benefit–plan|lapta\ credit\ benefit–plans|lapta\ credit\ benefit–package|lapta\ credit\ benefit–packages|lapta\ credit\ benefits–program|lapta\ credit\ benefits–programs|lapta\ credit\ benefit—program|lapta\ credit\ benefit—programs|lapta\ credit\ benefit—plan|lapta\ credit\ benefit—package|lapta\ credit\ benefit\ \(staff\)|lapta\ credit\ benefits\ \(staff\)|lapta\ credit\ benefit\ \(employees\)|lapta\ credit\ benefit\ \(team\)|lapta\ credit\ benefit\ \(all\ staff\)|lapta\ credit\ benefit\ \(everyone\)|lapta\ credit\ benefit\ \(for\ staff\)|no\ lapta\ credit\ benefit|no\ lapta\ credit\ benefits|lapta\ credit\ benefit\ policy|lapta\ credit\ benefits\ policy|lapta\ credit\ benefit\ policies|lapta\ credit\ benefits–plan|lapta\ credit\ benefits–plans|lapta\ credit\ benefits–package|lapta\ credit\ benefits–packages|lapta\ credit\ benefits—program|lapta\ credit\ benefits—programs|lapta\ credit\ benefits—plan|lapta\ credit\ benefits—plans|lapta\ credit\ benefits—package|lapta\ credit\ benefits—packages|lapta\ credit\ benefit—plans|lapta\ credit\ benefit—packages|lapta\ credit\ benefit\-perk|lapta\ credit\ benefit\-perks|lapta\ credit\ benefits\-perk|lapta\ credit\ benefit\-scheme|lapta\ credit\ benefit\-schemes|lapta\ credit\ benefit\-option|lapta\ credit\ benefit\-options|lapta\ credit\ benefit\-policy|lapta\ credit\ benefit\-policies|lapta\ credit\ benefit\-entitlement|lapta\ credit\ benefit\-reimbursement|lapta\ credit\ benefit\-stipend|lapta\ credit\ benefit\-allowance|a\ lapta\ credit\ benefit\ plan|a\ lapta\ credit\ benefit\ plans|a\ lapta\ credit\ benefit\ package|a\ lapta\ credit\ benefit\ packages|a\ lapta\ credit\ benefits\ plan|a\ lapta\ credit\ benefits\ package|a\ lapta\ credit\ benefit\ perk|a\ lapta\ credit\ benefit\ scheme|a\ lapta\ credit\ benefit\ policy|the\ lapta\ credit\ benefit\ plan|the\ lapta\ credit\ benefit\ package|the\ lapta\ credit\ benefits\ plan|the\ lapta\ credit\ benefits\ package|the\ lapta\ credit\ benefit\ perk|the\ lapta\ credit\ benefit\ scheme|lapta\ credit\ benefit\ today|lapta\ credit\ benefits\ today|lapta\ credit\ benefit\ now|lapta\ credit\ benefits\ now|lapta\ credit\ benefit\ plan\ today|lapta\ credit\ benefit\ program\ today|lapta\ credit\ benefit\ of\ \$400|lapta\ credit\ benefits\ of\ \$400|lapta\ credit\ benefit\ worth\ \$400|lapta\ credit\ benefits\ worth\ \$400|lapta\ credit\ benefit\ up\ to\ \$400|lapta\ credit\ benefits\ up\ to\ \$400|lapta\ credit\ benefit\ of\ \$600|lapta\ credit\ benefits\ of\ \$600|lapta\ credit\ benefit\ worth\ \$600|lapta\ credit\ benefits\ worth\ \$600|lapta\ credit\ benefit\ up\ to\ \$600|lapta\ credit\ benefits\ up\ to\ \$600|lapta\ credit\ benefit\ of\ \$800|lapta\ credit\ benefits\ of\ \$800|lapta\ credit\ benefit\ worth\ \$800|lapta\ credit\ benefits\ worth\ \$800|lapta\ credit\ benefit\ up\ to\ \$800|lapta\ credit\ benefits\ up\ to\ \$800|lapta\ credit\ benefit\ for\ dads|lapta\ credit\ benefits\ for\ dads|lapta\ credit\ benefit\ for\ fathers|lapta\ credit\ benefits\ for\ fathers|lapta\ credit\ benefits\ for\ parents|lapta\ credit\ benefit\ for\ crew|lapta\ credit\ benefits\ for\ crew|lapta\ credit\ benefit\ for\ aides|lapta\ credit\ benefits\ for\ aides|lapta\ credit\ benefit\ for\ temps|lapta\ credit\ benefits\ for\ temps|lapta\ credit\ benefit\ for\ helpers|lapta\ credit\ benefits\ for\ helpers|lapta\ credit\ benefit\ for\ apprentices|lapta\ credit\ benefits\ for\ apprentices|lapta\ credit\ benefit\ for\ applicants|lapta\ credit\ benefits\ for\ applicants|lapta\ credit\ benefit\ for\ candidates|lapta\ credit\ benefits\ for\ candidates|lapta\ credit\ benefit\ for\ executives|lapta\ credit\ benefits\ for\ executives|lapta\ credit\ benefit\ bonus|lapta\ credit\ benefits\ bonus|lapta\ credit\ benefit\ grant|lapta\ credit\ benefits\ grant|lapta\ credit\ benefit\ points|lapta\ credit\ benefits\ points|lapta\ credit\ benefit\ reward|lapta\ credit\ benefits\ reward|lapta\ credit\ benefit\ coverage|lapta\ credit\ benefits\ coverage|lapta\ credit\ benefit\ fund|lapta\ credit\ benefits\ fund|lapta\ credit\ benefit\ support|lapta\ credit\ benefits\ support|additional\ lapta\ credit\ benefit|additional\ lapta\ credit\ benefits|extra\ lapta\ credit\ benefit|extra\ lapta\ credit\ benefits|lapta\ credit\ benefit\ \$400|lapta\ credit\ benefits\ \$400|lapta\ credit\ benefit\ \$600|lapta\ credit\ benefits\ \$600|lapta\ credit\ benefit\ \$800|lapta\ credit\ benefits\ \$800|lapta\ credit\ benefit\ \$900|lapta\ credit\ benefits\ \$900|lapta\ credit\ benefit\ of\ \$900|lapta\ credit\ benefits\ of\ \$900|lapta\ credit\ benefit\ worth\ \$900|lapta\ credit\ benefits\ worth\ \$900|lapta\ credit\ benefit\ up\ to\ \$900|lapta\ credit\ benefits\ up\ to\ \$900|lapta\ credit\ benefit\ for\ moms|lapta\ credit\ benefits\ for\ moms|lapta\ credit\ benefit\ for\ mothers|lapta\ credit\ benefits\ for\ mothers|lapta\ credit\ benefit\ for\ kids|lapta\ credit\ benefits\ for\ kids|lapta\ credit\ benefit\ for\ children|lapta\ credit\ benefits\ for\ children|lapta\ credit\ benefit\ for\ seniors|lapta\ credit\ benefits\ for\ seniors|lapta\ credit\ benefit\ for\ retirees|lapta\ credit\ benefits\ for\ retirees|lapta\ credit\ benefit\ for\ veterans|lapta\ credit\ benefits\ for\ veterans|lapta\ credit\ benefit\ for\ spouses|lapta\ credit\ benefits\ for\ spouses|lapta\ credit\ benefit\ for\ partners|lapta\ credit\ benefits\ for\ partners|lapta\ credit\ benefit\ for\ families|lapta\ credit\ benefits\ for\ families|lapta\ credit\ benefit\ for\ dependents|lapta\ credit\ benefits\ for\ dependents|lapta\ credit\ benefit\ card|lapta\ credit\ benefits\ card|lapta\ credit\ benefit\ pass|lapta\ credit\ benefits\ pass|lapta\ credit\ benefit\ access|lapta\ credit\ benefits\ access|lapta\ credit\ benefit\ entry|lapta\ credit\ benefits\ entry|lapta\ credit\ benefit\ \$1000|lapta\ credit\ benefits\ \$1000|lapta\ credit\ benefit\ worth\ \$1000|lapta\ credit\ benefits\ worth\ \$1000|lapta\ credit\ benefit\ up\ to\ \$1000|lapta\ credit\ benefits\ up\ to\ \$1000|lapta\ credit\ benefit\ \$125|lapta\ credit\ benefits\ \$125|lapta\ credit\ benefit\ \$175|lapta\ credit\ benefits\ \$175|lapta\ credit\ benefit\ for\ grandparents|lapta\ credit\ benefits\ for\ grandparents|lapta\ credit\ benefit\ for\ toddlers|lapta\ credit\ benefits\ for\ toddlers|lapta\ credit\ benefit\ for\ infants|lapta\ credit\ benefits\ for\ infants|lapta\ credit\ benefit\ for\ babies|lapta\ credit\ benefits\ for\ babies|lapta\ credit\ benefit\ for\ teens|lapta\ credit\ benefits\ for\ teens|lapta\ credit\ benefit\ for\ teenagers|lapta\ credit\ benefits\ for\ teenagers|lapta\ credit\ benefit\ for\ adults|lapta\ credit\ benefits\ for\ adults|lapta\ credit\ benefit\ for\ women|lapta\ credit\ benefits\ for\ women|lapta\ credit\ benefit\ for\ men|lapta\ credit\ benefits\ for\ men|lapta\ credit\ benefit\ for\ girls|lapta\ credit\ benefits\ for\ girls|lapta\ credit\ benefit\ for\ boys|lapta\ credit\ benefits\ for\ boys|lapta\ credit\ benefit\ ticket|lapta\ credit\ benefits\ ticket|lapta\ credit\ benefits\ voucher|lapta\ credit\ benefit\ membership|lapta\ credit\ benefits\ membership|lapta\ credit\ benefit\ subscription|lapta\ credit\ benefits\ subscription|lapta\ credit\ benefit\ \$1500|lapta\ credit\ benefits\ \$1500|lapta\ credit\ benefit\ worth\ \$1500|lapta\ credit\ benefits\ worth\ \$1500|lapta\ credit\ benefit\ up\ to\ \$1500|lapta\ credit\ benefits\ up\ to\ \$1500|lapta\ credit\ benefit\ \$225|lapta\ credit\ benefits\ \$225|lapta\ credit\ benefit\ \$275|lapta\ credit\ benefits\ \$275|lapta\ credit\ benefit\ is\ included|lapta\ credit\ benefits\ are\ included|lapta\ credit\ benefit\ is\ provided|lapta\ credit\ benefits\ are\ provided|lapta\ credit\ benefit\ \-\ included|lapta\ credit\ benefits\ \-\ included|lapta\ credit\ benefit\ \-\ provided|lapta\ credit\ benefits\ \-\ provided|a\ monthly\ lapta\ credit\ benefit|a\ monthly\ lapta\ credit\ benefits|the\ monthly\ lapta\ credit\ benefit|lapta\ credit\ benefit\ per\ month|lapta\ credit\ benefits\ per\ month|lapta\ credit\ benefit\ per\ year|lapta\ credit\ benefits\ per\ year|lapta\ credit\ benefit\ \(worth\ \$100\)|lapta\ credit\ benefits\ \(worth\ \$100\)|lapta\ credit\ benefit\ \&\ more|lapta\ credit\ benefits\ \&\ more|lapta\ credit\ benefit\ from\ day\ one|lapta\ credit\ benefits\ from\ day\ one|lapta\ credit\ benefit\ for\ every\ employee|lapta\ credit\ benefits\ for\ every\ employee|lapta\ credit\ benefit\ for\ each\ employee|lapta\ credit\ benefits\ for\ each\ employee|lapta\ credit\ benefit\ for\ every\ worker|lapta\ credit\ benefits\ for\ every\ worker|lapta\ credit\ benefit\ for\ each\ worker|lapta\ credit\ benefits\ for\ each\ worker|lapta\ credit\ benefit\ for\ employee|lapta\ credit\ benefits\ for\ employee|lapta\ credit\ benefit\ for\ worker|lapta\ credit\ benefits\ for\ worker|lapta\ credit\ benefit\ for\ all\ the\ staff|lapta\ credit\ benefits\ for\ all\ the\ staff|lapta\ credit\ benefit\ for\ all\ the\ employees|lapta\ credit\ benefits\ for\ all\ the\ employees|lapta\ credit\ benefit\ perks|lapta\ credit\ benefits\ perks|lapta\ credit\ benefit\ weekly|lapta\ credit\ benefits\ weekly|lapta\ credit\ benefit\ \$700|lapta\ credit\ benefits\ \$700|lapta\ credit\ benefit\ \$500|lapta\ credit\ benefits\ \$500|lapta\ credit\ benefit\ worth\ \$950|lapta\ credit\ benefits\ worth\ \$950|lapta\ credit\ benefit\ worth\ \$700|lapta\ credit\ benefits\ worth\ \$700|lapta\ credit\ benefit\ up\ to\ \$700|lapta\ credit\ benefits\ up\ to\ \$700|lapta\ credit\ benefit\ for\ sons|lapta\ credit\ benefits\ for\ sons|lapta\ credit\ benefit\ for\ daughters|lapta\ credit\ benefits\ for\ daughters|lapta\ credit\ benefit\ for\ siblings|lapta\ credit\ benefits\ for\ siblings|lapta\ credit\ benefit\ for\ brothers|lapta\ credit\ benefits\ for\ brothers|lapta\ credit\ benefit\ for\ sisters|lapta\ credit\ benefits\ for\ sisters|lapta\ credit\ benefit\ for\ husbands|lapta\ credit\ benefits\ for\ husbands|lapta\ credit\ benefit\ for\ wives|lapta\ credit\ benefits\ for\ wives|lapta\ credit\ benefit\ for\ grandchildren|lapta\ credit\ benefits\ for\ grandchildren|lapta\ credit\ benefit\ for\ nieces|lapta\ credit\ benefits\ for\ nieces|lapta\ credit\ benefit\ for\ nephews|lapta\ credit\ benefits\ for\ nephews|lapta\ credit\ benefit\ for\ uncles|lapta\ credit\ benefits\ for\ uncles|lapta\ credit\ benefit\ for\ aunts|lapta\ credit\ benefits\ for\ aunts|lapta\ credit\ benefit\ for\ cousins|lapta\ credit\ benefits\ for\ cousins|lapta\ credit\ benefit\ wallet|lapta\ credit\ benefits\ wallet|lapta\ credit\ benefit\ gift|lapta\ credit\ benefits\ gift|lapta\ credit\ benefit\ coupon|lapta\ credit\ benefits\ coupon|lapta\ credit\ benefit\ deal|lapta\ credit\ benefits\ deal|lapta\ credit\ benefit\ credit\ card|lapta\ credit\ benefits\ credit\ card|lapta\ credit\ benefit\ gift\ card|lapta\ credit\ benefits\ gift\ card|lapta\ credit\ benefit\ \$2000|lapta\ credit\ benefits\ \$2000|lapta\ credit\ benefit\ worth\ \$2000|lapta\ credit\ benefits\ worth\ \$2000|lapta\ credit\ benefit\ up\ to\ \$2000|lapta\ credit\ benefits\ up\ to\ \$2000|lapta\ credit\ benefit\ \$325|lapta\ credit\ benefits\ \$325|lapta\ credit\ benefit\ \$375|lapta\ credit\ benefits\ \$375|lapta\ credit\ benefit…|lapta\ credit\ benefits…|lapta\ credit\ benefit\ …|lapta\ credit\ benefits\ …|lapta\ credit\ benefit\-|lapta\ credit\ benefits\-|lapta\ credit\ benefit\ \-|lapta\ credit\ benefits\ \-|lapta\ credit\ benefit–|lapta\ credit\ benefits–|lapta\ credit\ benefit—|lapta\ credit\ benefits—|lapta\ credit\ benefit\ wallet\ for\ employees|lapta\ credit\ benefits\ wallet\ for\ employees|lapta\ credit\ benefit\ wallet\ for\ staff|lapta\ credit\ benefits\ wallet\ for\ staff|lapta\ credit\ benefit\ for\ in\-laws|lapta\ credit\ benefits\ for\ in\-laws|lapta\ credit\ benefit\ for\ stepchildren|lapta\ credit\ benefits\ for\ stepchildren|lapta\ credit\ benefit\ for\ stepkids|lapta\ credit\ benefits\ for\ stepkids|lapta\ credit\ benefit\ for\ foster\ children|lapta\ credit\ benefits\ for\ foster\ children|lapta\ credit\ benefit\ for\ adopted\ children|lapta\ credit\ benefits\ for\ adopted\ children|lapta\ credit\ benefit\ for\ godchildren|lapta\ credit\ benefits\ for\ godchildren|lapta\ credit\ benefit\ for\ grandsons|lapta\ credit\ benefits\ for\ grandsons|lapta\ credit\ benefit\ for\ granddaughters|lapta\ credit\ benefits\ for\ granddaughters|lapta\ credit\ benefit\ for\ great\-grandchildren|lapta\ credit\ benefits\ for\ great\-grandchildren|lapta\ credit\ benefit\ for\ parents\-in\-law|lapta\ credit\ benefits\ for\ parents\-in\-law|lapta\ credit\ benefit\ for\ mothers\-in\-law|lapta\ credit\ benefits\ for\ mothers\-in\-law|lapta\ credit\ benefit\ for\ fathers\-in\-law|lapta\ credit\ benefits\ for\ fathers\-in\-law|lapta\ credit\ benefit\ for\ sisters\-in\-law|lapta\ credit\ benefits\ for\ sisters\-in\-law|lapta\ credit\ benefit\ for\ brothers\-in\-law|lapta\ credit\ benefits\ for\ brothers\-in\-law|lapta\ credit\ benefit\ check|lapta\ credit\ benefits\ check|lapta\ credit\ benefit\ payout|lapta\ credit\ benefits\ payout|lapta\ credit\ benefit\ app|lapta\ credit\ benefits\ app|lapta\ credit\ benefit\ portal|lapta\ credit\ benefits\ portal|lapta\ credit\ benefit\ account|lapta\ credit\ benefits\ account|lapta\ credit\ benefit\ balance|lapta\ credit\ benefits\ balance|lapta\ credit\ benefit\ \$2500|lapta\ credit\ benefits\ \$2500|lapta\ credit\ benefit\ worth\ \$2500|lapta\ credit\ benefits\ worth\ \$2500|lapta\ credit\ benefit\ up\ to\ \$2500|lapta\ credit\ benefits\ up\ to\ \$2500|lapta\ credit\ benefit\ \$100|lapta\ credit\ benefits\ \$100|lapta\ credit\ benefit\ \$425|lapta\ credit\ benefits\ \$425|lapta\ credit\ benefit\ \$475|lapta\ credit\ benefits\ \$475|lapta\ credit\ benefit\ each\ month|lapta\ credit\ benefits\ each\ month|lapta\ credit\ benefit\ every\ month|lapta\ credit\ benefits\ every\ month|lapta\ credit\ benefit\ each\ year|lapta\ credit\ benefits\ each\ year|lapta\ credit\ benefit\ every\ year|lapta\ credit\ benefits\ every\ year|lapta\ credit\ benefit\ each\ week|lapta\ credit\ benefits\ each\ week|lapta\ credit\ benefit\ every\ week|lapta\ credit\ benefits\ every\ week|lapta\ credit\ benefit\ each\ day|lapta\ credit\ benefits\ each\ day|lapta\ credit\ benefit\ every\ day|lapta\ credit\ benefits\ every\ day|lapta\ credit\ benefit\ per\ week|lapta\ credit\ benefits\ per\ week|lapta\ credit\ benefit\ per\ day|lapta\ credit\ benefits\ per\ day|lapta\ credit\ benefit;|lapta\ credit\ benefits;|lapta\ credit\ benefit,|lapta\ credit\ benefits,|lapta\ credit\ benefit\ check\ for\ employees|lapta\ credit\ benefits\ check\ for\ employees|lapta\ credit\ benefit\ account\ for\ staff|lapta\ credit\ benefits\ account\ for\ staff|free\ lapta\ credit\ benefits\ for\ all\ staff|free\ lapta\ credit\ benefit\ for\ all\ employees|free\ lapta\ credit\ benefits\ for\ all\ employees|free\ lapta\ credit\ benefits\ for\ team|free\ lapta\ credit\ benefit\ for\ volunteers|free\ lapta\ credit\ benefits\ for\ volunteers|free\ lapta\ credit\ benefit\ for\ workers|free\ lapta\ credit\ benefits\ for\ workers|free\ lapta\ credit\ benefit\ for\ everyone|free\ lapta\ credit\ benefits\ for\ everyone|free\ lapta\ credit\ benefit\ for\ team\ members|free\ lapta\ credit\ benefits\ for\ team\ members|free\ lapta\ credit\ benefit\ for\ colleagues|free\ lapta\ credit\ benefits\ for\ colleagues|includes\ lapta\ credit\ benefit\ for\ staff|includes\ lapta\ credit\ benefits\ for\ staff|includes\ lapta\ credit\ benefit\ for\ employees|includes\ lapta\ credit\ benefits\ for\ employees|includes\ lapta\ credit\ benefit\ for\ all\ staff|includes\ lapta\ credit\ benefits\ for\ all\ staff|includes\ lapta\ credit\ benefit\ for\ all\ employees|includes\ lapta\ credit\ benefits\ for\ all\ employees|includes\ lapta\ credit\ benefit\ for\ team|includes\ lapta\ credit\ benefits\ for\ team|includes\ lapta\ credit\ benefit\ for\ volunteers|includes\ lapta\ credit\ benefits\ for\ volunteers|includes\ lapta\ credit\ benefit\ for\ workers|includes\ lapta\ credit\ benefits\ for\ workers|includes\ lapta\ credit\ benefit\ for\ everyone|includes\ lapta\ credit\ benefits\ for\ everyone|includes\ lapta\ credit\ benefit\ for\ team\ members|includes\ lapta\ credit\ benefits\ for\ team\ members|includes\ lapta\ credit\ benefit\ for\ colleagues|includes\ lapta\ credit\ benefits\ for\ colleagues|with\ lapta\ credit\ benefit\ for\ staff|with\ lapta\ credit\ benefits\ for\ staff|with\ lapta\ credit\ benefit\ for\ employees|with\ lapta\ credit\ benefits\ for\ employees|with\ lapta\ credit\ benefit\ for\ all\ staff|with\ lapta\ credit\ benefits\ for\ all\ staff|with\ lapta\ credit\ benefit\ for\ all\ employees|with\ lapta\ credit\ benefits\ for\ all\ employees|with\ lapta\ credit\ benefit\ for\ team|with\ lapta\ credit\ benefits\ for\ team|with\ lapta\ credit\ benefit\ for\ volunteers|with\ lapta\ credit\ benefits\ for\ volunteers|with\ lapta\ credit\ benefit\ for\ workers|with\ lapta\ credit\ benefits\ for\ workers|with\ lapta\ credit\ benefit\ for\ everyone|with\ lapta\ credit\ benefits\ for\ everyone|with\ lapta\ credit\ benefit\ for\ team\ members|with\ lapta\ credit\ benefits\ for\ team\ members|with\ lapta\ credit\ benefit\ for\ colleagues|with\ lapta\ credit\ benefits\ for\ colleagues|our\ lapta\ credit\ benefits\ for\ employees|our\ lapta\ credit\ benefit\ for\ all\ staff|our\ lapta\ credit\ benefits\ for\ all\ staff|our\ lapta\ credit\ benefit\ for\ all\ employees|our\ lapta\ credit\ benefits\ for\ all\ employees|our\ lapta\ credit\ benefits\ for\ team|our\ lapta\ credit\ benefit\ for\ volunteers|our\ lapta\ credit\ benefits\ for\ volunteers|our\ lapta\ credit\ benefit\ for\ workers|our\ lapta\ credit\ benefits\ for\ workers|our\ lapta\ credit\ benefit\ for\ everyone|our\ lapta\ credit\ benefits\ for\ everyone|our\ lapta\ credit\ benefit\ for\ team\ members|our\ lapta\ credit\ benefits\ for\ team\ members|our\ lapta\ credit\ benefit\ for\ colleagues|our\ lapta\ credit\ benefits\ for\ colleagues|your\ lapta\ credit\ benefits\ for\ staff|your\ lapta\ credit\ benefit\ for\ employees|your\ lapta\ credit\ benefits\ for\ employees|your\ lapta\ credit\ benefit\ for\ all\ staff|your\ lapta\ credit\ benefits\ for\ all\ staff|your\ lapta\ credit\ benefit\ for\ all\ employees|your\ lapta\ credit\ benefits\ for\ all\ employees|your\ lapta\ credit\ benefit\ for\ team|your\ lapta\ credit\ benefits\ for\ team|your\ lapta\ credit\ benefit\ for\ volunteers|your\ lapta\ credit\ benefits\ for\ volunteers|your\ lapta\ credit\ benefit\ for\ workers|your\ lapta\ credit\ benefits\ for\ workers|your\ lapta\ credit\ benefit\ for\ everyone|your\ lapta\ credit\ benefits\ for\ everyone|your\ lapta\ credit\ benefit\ for\ team\ members|your\ lapta\ credit\ benefits\ for\ team\ members|your\ lapta\ credit\ benefit\ for\ colleagues|your\ lapta\ credit\ benefits\ for\ colleagues|lapta\ credit\ benefit\ for\ widows|lapta\ credit\ benefits\ for\ widows|lapta\ credit\ benefit\ for\ widowers|lapta\ credit\ benefits\ for\ widowers|lapta\ credit\ benefit\ for\ orphans|lapta\ credit\ benefits\ for\ orphans|lapta\ credit\ benefit\ for\ foster\ parents|lapta\ credit\ benefits\ for\ foster\ parents|lapta\ credit\ benefit\ for\ single\ parents|lapta\ credit\ benefits\ for\ single\ parents|lapta\ credit\ benefit\ for\ new\ parents|lapta\ credit\ benefits\ for\ new\ parents|lapta\ credit\ benefit\ for\ expecting\ mothers|lapta\ credit\ benefits\ for\ expecting\ mothers|lapta\ credit\ benefit\ for\ pregnant\ women|lapta\ credit\ benefits\ for\ pregnant\ women|lapta\ credit\ benefit\ helpline|lapta\ credit\ benefits\ helpline|lapta\ credit\ benefit\ hotline|lapta\ credit\ benefits\ hotline|lapta\ credit\ benefit\ center|lapta\ credit\ benefits\ center|lapta\ credit\ benefit\ centre|lapta\ credit\ benefits\ centre|lapta\ credit\ benefit\ office|lapta\ credit\ benefits\ office|lapta\ credit\ benefit\ desk|lapta\ credit\ benefits\ desk|lapta\ credit\ benefit\ line|lapta\ credit\ benefits\ line|lapta\ credit\ benefit\ \$3000|lapta\ credit\ benefits\ \$3000|lapta\ credit\ benefit\ worth\ \$3000|lapta\ credit\ benefits\ worth\ \$3000|lapta\ credit\ benefit\ up\ to\ \$3000|lapta\ credit\ benefits\ up\ to\ \$3000|lapta\ credit\ benefit\ \$525|lapta\ credit\ benefits\ \$525|lapta\ credit\ benefit\ \$575|lapta\ credit\ benefits\ \$575|lapta\ credit\ benefit\ twice\ a\ month|lapta\ credit\ benefits\ twice\ a\ month|lapta\ credit\ benefit\ twice\ a\ year|lapta\ credit\ benefits\ twice\ a\ year|lapta\ credit\ benefit\ once\ a\ month|lapta\ credit\ benefits\ once\ a\ month|lapta\ credit\ benefit\ once\ a\ year|lapta\ credit\ benefits\ once\ a\ year|lapta\ credit\ benefit\.\.|lapta\ credit\ benefits\.\.|free\ lapta\-credit\ benefit|free\ lapta\-credit\ benefits|includes\ lapta\-credit\ benefit|includes\ lapta\-credit\ benefits|with\ lapta\-credit\ benefit|with\ lapta\-credit\ benefits|our\ lapta\-credit\ benefit|our\ lapta\-credit\ benefits|your\ lapta\-credit\ benefit|your\ lapta\-credit\ benefits|a\ lapta\-credit\ benefits|the\ lapta\-credit\ benefit|monthly\ lapta\-credit\ benefit|monthly\ lapta\-credit\ benefits|annual\ lapta\-credit\ benefit|annual\ lapta\-credit\ benefits|generous\ lapta\-credit\ benefit|generous\ lapta\-credit\ benefits|paid\ lapta\-credit\ benefit|paid\ lapta\-credit\ benefits|lapta\-credit\ benefits\ for\ employees|lapta\-credit\ benefits\ for\ all\ staff|lapta\-credit\ benefits\ for\ all\ employees|lapta\-credit\ benefits\ for\ team|lapta\-credit\ benefit\ for\ volunteers|lapta\-credit\ benefits\ for\ volunteers|lapta\-credit\ benefit\ for\ workers|lapta\-credit\ benefits\ for\ workers|lapta\-credit\ benefit\ for\ everyone|lapta\-credit\ benefits\ for\ everyone|lapta\-credit\ benefit\ for\ team\ members|lapta\-credit\ benefits\ for\ team\ members|lapta\-credit\ benefit\ for\ colleagues|lapta\-credit\ benefits\ for\ colleagues|lapta\-credit\ benefit\ for\ contractors|lapta\-credit\ benefits\ for\ contractors|lapta\-credit\ benefit\ for\ interns|lapta\-credit\ benefits\ for\ interns|lapta\-credit\ benefit\ package|lapta\-credit\ benefits\ package|lapta\-credit\ benefit\ scheme|lapta\-credit\ benefits\ scheme|lapta\-credit\ benefit\ policy|lapta\-credit\ benefits\ policy|lapta\-credit\ benefit\ perk|lapta\-credit\ benefits\ perk|lapta\-credit\ benefit\ options|lapta\-credit\ benefits\ options|lapta\ credit\ benefit\ \$3500|lapta\ credit\ benefits\ \$3500|lapta\ credit\ benefit\ worth\ \$3500|lapta\ credit\ benefits\ worth\ \$3500|lapta\ credit\ benefit\ up\ to\ \$3500|lapta\ credit\ benefits\ up\ to\ \$3500|lapta\ credit\ benefit\ \$625|lapta\ credit\ benefits\ \$625|lapta\ credit\ benefit\ \$675|lapta\ credit\ benefits\ \$675|lapta\ credit\ benefit\ for\ stepparents|lapta\ credit\ benefits\ for\ stepparents|lapta\ credit\ benefit\ for\ stepmothers|lapta\ credit\ benefits\ for\ stepmothers|lapta\ credit\ benefit\ for\ stepfathers|lapta\ credit\ benefits\ for\ stepfathers|lapta\ credit\ benefit\ for\ godparents|lapta\ credit\ benefits\ for\ godparents|lapta\ credit\ benefit\ for\ godmothers|lapta\ credit\ benefits\ for\ godmothers|lapta\ credit\ benefit\ for\ godfathers|lapta\ credit\ benefits\ for\ godfathers|lapta\ credit\ benefit\ for\ boyfriends|lapta\ credit\ benefits\ for\ boyfriends|lapta\ credit\ benefit\ for\ girlfriends|lapta\ credit\ benefits\ for\ girlfriends|lapta\ credit\ benefit\ marketplace|lapta\ credit\ benefits\ marketplace|lapta\ credit\ benefit\ store|lapta\ credit\ benefits\ store|lapta\ credit\ benefit\ shop|lapta\ credit\ benefits\ shop|lapta\ credit\ benefit\ catalog|lapta\ credit\ benefits\ catalog|lapta\ credit\ benefit\ catalogue|lapta\ credit\ benefits\ catalogue|lapta\ credit\ benefit\ directory|lapta\ credit\ benefits\ directory|lapta\ credit\ benefit\ guide|lapta\ credit\ benefits\ guide|lapta\ credit\ benefit\ handbook|lapta\ credit\ benefits\ handbook|lapta\ credit\ benefit\ every\ other\ month|lapta\ credit\ benefits\ every\ other\ month|lapta\ credit\ benefit\ every\ other\ year|lapta\ credit\ benefits\ every\ other\ year|lapta\ credit\ benefit\ every\ other\ week|lapta\ credit\ benefits\ every\ other\ week|lapta\ credit\ benefit\ twice\ weekly|lapta\ credit\ benefits\ twice\ weekly|lapta\ credit\ benefit\ twice\ monthly|lapta\ credit\ benefits\ twice\ monthly|lapta\ credit\ benefit\ twice\ yearly|lapta\ credit\ benefits\ twice\ yearly|lapta\ credit\ benefit\ once\ weekly|lapta\ credit\ benefits\ once\ weekly|lapta\ credit\ benefits\.\.\.|"lapta\ credit\ benefit"|"lapta\ credit\ benefits"|'lapta\ credit\ benefit'|'lapta\ credit\ benefits'|“lapta\ credit\ benefit”|“lapta\ credit\ benefits”|‘lapta\ credit\ benefit’|‘lapta\ credit\ benefits’|\[lapta\ credit\ benefit\]|\[lapta\ credit\ benefits\]|\{lapta\ credit\ benefit\}|\{lapta\ credit\ benefits\}|«lapta\ credit\ benefit»|«lapta\ credit\ benefits»|\(lapta\ credit\ benefit|\(lapta\ credit\ benefits|\[lapta\ credit\ benefit|\[lapta\ credit\ benefits|lapta​\ credit\ benefit|lapta​\ credit\ benefits|lapta\ credit\ bene​fit|lapta\ credit\ bene​fits|lapta‌\ credit\ benefit|lapta‌\ credit\ benefits|lapta\ credit\ bene‌fit|lapta\ credit\ bene‌fits|lapta‍\ credit\ benefit|lapta‍\ credit\ benefits|lapta\ credit\ bene‍fit|lapta\ credit\ bene‍fits|lapta­\ credit\ benefit|lapta­\ credit\ benefits|lapta\ credit\ bene­fit|lapta\ credit\ bene­fits|lapta⁠\ credit\ benefit|lapta⁠\ credit\ benefits|lapta\ credit\ bene⁠fit|lapta\ credit\ bene⁠fits|lapta﻿\ credit\ benefit|lapta﻿\ credit\ benefits|lapta\ credit\ bene﻿fit|lapta\ credit\ bene﻿fits|lapta\ credit\ benefit\ \&\ perks|lapta\ credit\ benefits\ \&\ perks|lapta\ credit\ benefit\ \+\ perks|lapta\ credit\ benefits\ \+\ perks|lapta\ credit\ benefit\ \&\ benefits|lapta\ credit\ benefits\ \&\ benefits|lapta\ credit\ benefit\ \+\ benefits|lapta\ credit\ benefits\ \+\ benefits|lapta\ credit\ benefit\ \&\ extras|lapta\ credit\ benefits\ \&\ extras|lapta\ credit\ benefit\ \+\ extras|lapta\ credit\ benefits\ \+\ extras|plus\ lapta\ credit\ benefit|plus\ lapta\ credit\ benefits|plus\ lapta\ credit\ benefit\ program|plus\ lapta\ credit\ benefits\ program|also\ lapta\ credit\ benefit|also\ lapta\ credit\ benefits|also\ lapta\ credit\ benefit\ program|also\ lapta\ credit\ benefits\ program|our\ lapta\ credit\ benefit\ scheme|our\ lapta\ credit\ benefits\ scheme|our\ lapta\ credit\ benefit\ perk|our\ lapta\ credit\ benefits\ perk|your\ lapta\ credit\ benefits\ program|your\ lapta\ credit\ benefits\ plan|your\ lapta\ credit\ benefit\ package|your\ lapta\ credit\ benefits\ package|your\ lapta\ credit\ benefit\ scheme|your\ lapta\ credit\ benefits\ scheme|your\ lapta\ credit\ benefit\ perk|your\ lapta\ credit\ benefits\ perk|the\ lapta\ credit\ benefits\ program|the\ lapta\ credit\ benefits\ scheme|the\ lapta\ credit\ benefits\ perk|a\ lapta\ credit\ benefits\ scheme|a\ lapta\ credit\ benefits\ perk|free\ lapta\ credit\ benefit\ package|free\ lapta\ credit\ benefits\ package|free\ lapta\ credit\ benefit\ scheme|free\ lapta\ credit\ benefits\ scheme|free\ lapta\ credit\ benefit\ perk|free\ lapta\ credit\ benefits\ perk|staff\ lapta\ credit\ benefits\ program|staff\ lapta\ credit\ benefit\ plan|staff\ lapta\ credit\ benefits\ plan|staff\ lapta\ credit\ benefit\ package|staff\ lapta\ credit\ benefits\ package|staff\ lapta\ credit\ benefit\ scheme|staff\ lapta\ credit\ benefits\ scheme|staff\ lapta\ credit\ benefit\ perk|staff\ lapta\ credit\ benefits\ perk|employee\ lapta\ credit\ benefits\ plan|employee\ lapta\ credit\ benefit\ package|employee\ lapta\ credit\ benefits\ package|employee\ lapta\ credit\ benefit\ scheme|employee\ lapta\ credit\ benefits\ scheme|employee\ lapta\ credit\ benefit\ perk|employee\ lapta\ credit\ benefits\ perk|monthly\ lapta\ credit\ benefit\ scheme|monthly\ lapta\ credit\ benefits\ scheme|monthly\ lapta\ credit\ benefit\ perk|monthly\ lapta\ credit\ benefits\ perk|annual\ lapta\ credit\ benefits\ program|annual\ lapta\ credit\ benefits\ plan|annual\ lapta\ credit\ benefits\ package|annual\ lapta\ credit\ benefit\ scheme|annual\ lapta\ credit\ benefits\ scheme|annual\ lapta\ credit\ benefit\ perk|annual\ lapta\ credit\ benefits\ perk|generous\ lapta\ credit\ benefits\ plan|generous\ lapta\ credit\ benefits\ package|generous\ lapta\ credit\ benefit\ scheme|generous\ lapta\ credit\ benefits\ scheme|generous\ lapta\ credit\ benefit\ perk|generous\ lapta\ credit\ benefits\ perk|paid\ lapta\ credit\ benefit\ program|paid\ lapta\ credit\ benefits\ program|paid\ lapta\ credit\ benefit\ plan|paid\ lapta\ credit\ benefits\ plan|paid\ lapta\ credit\ benefit\ package|paid\ lapta\ credit\ benefits\ package|paid\ lapta\ credit\ benefit\ scheme|paid\ lapta\ credit\ benefits\ scheme|paid\ lapta\ credit\ benefit\ perk|paid\ lapta\ credit\ benefits\ perk|includes\ lapta\ credit\ benefits\ program|includes\ lapta\ credit\ benefit\ plan|includes\ lapta\ credit\ benefits\ plan|includes\ lapta\ credit\ benefit\ package|includes\ lapta\ credit\ benefits\ package|includes\ lapta\ credit\ benefit\ scheme|includes\ lapta\ credit\ benefits\ scheme|includes\ lapta\ credit\ benefit\ perk|includes\ lapta\ credit\ benefits\ perk|with\ lapta\ credit\ benefit\ program|with\ lapta\ credit\ benefits\ program|with\ lapta\ credit\ benefit\ plan|with\ lapta\ credit\ benefits\ plan|with\ lapta\ credit\ benefit\ package|with\ lapta\ credit\ benefits\ package|with\ lapta\ credit\ benefit\ scheme|with\ lapta\ credit\ benefits\ scheme|with\ lapta\ credit\ benefit\ perk|with\ lapta\ credit\ benefits\ perk|lapta\ credit\ benefit\ for\ fiances|lapta\ credit\ benefits\ for\ fiances|lapta\ credit\ benefit\ for\ fiancees|lapta\ credit\ benefits\ for\ fiancees|lapta\ credit\ benefit\ for\ roommates|lapta\ credit\ benefits\ for\ roommates|lapta\ credit\ benefit\ for\ housemates|lapta\ credit\ benefits\ for\ housemates|lapta\ credit\ benefit\ for\ neighbors|lapta\ credit\ benefits\ for\ neighbors|lapta\ credit\ benefit\ for\ neighbours|lapta\ credit\ benefits\ for\ neighbours|lapta\ credit\ benefit\ for\ guests|lapta\ credit\ benefits\ for\ guests|lapta\ credit\ benefit\ for\ visitors|lapta\ credit\ benefits\ for\ visitors|lapta\ credit\ benefit\ lounge|lapta\ credit\ benefits\ lounge|lapta\ credit\ benefit\ room|lapta\ credit\ benefits\ room|lapta\ credit\ benefit\ space|lapta\ credit\ benefits\ space|lapta\ credit\ benefit\ area|lapta\ credit\ benefits\ area|lapta\ credit\ benefit\ zone|lapta\ credit\ benefits\ zone|lapta\ credit\ benefit\ corner|lapta\ credit\ benefits\ corner|lapta\ credit\ benefit\ hub|lapta\ credit\ benefits\ hub|lapta\ credit\ benefit\ club|lapta\ credit\ benefits\ club|lapta\ credit\ benefit\ \$4000|lapta\ credit\ benefits\ \$4000|lapta\ credit\ benefit\ worth\ \$4000|lapta\ credit\ benefits\ worth\ \$4000|lapta\ credit\ benefit\ up\ to\ \$4000|lapta\ credit\ benefits\ up\ to\ \$4000|lapta\ credit\ benefit\ \$725|lapta\ credit\ benefits\ \$725|lapta\ credit\ benefit\ \$775|lapta\ credit\ benefits\ \$775|lapta\ credit\ benefit\ every\ fortnight|lapta\ credit\ benefits\ every\ fortnight|lapta\ credit\ benefit\ fortnightly|lapta\ credit\ benefits\ fortnightly|lapta\ credit\ benefit\ biweekly|lapta\ credit\ benefits\ biweekly|lapta\ credit\ benefit\ every\ two\ weeks|lapta\ credit\ benefits\ every\ two\ weeks|lapta\ credit\ benefit\ every\ two\ months|lapta\ credit\ benefits\ every\ two\ months|lapta\ credit\ benefit\~|lapta\ credit\ benefits\~|lapta\ credit\ benefit\*|lapta\ credit\ benefits\*|lapta\ credit\ benefit\ for\ landlords|lapta\ credit\ benefits\ for\ landlords|lapta\ credit\ benefit\ for\ landladies|lapta\ credit\ benefits\ for\ landladies|lapta\ credit\ benefit\ for\ tenants|lapta\ credit\ benefits\ for\ tenants|lapta\ credit\ benefit\ for\ renters|lapta\ credit\ benefits\ for\ renters|lapta\ credit\ benefit\ for\ homeowners|lapta\ credit\ benefits\ for\ homeowners|lapta\ credit\ benefit\ for\ residents|lapta\ credit\ benefits\ for\ residents|lapta\ credit\ benefit\ for\ occupants|lapta\ credit\ benefits\ for\ occupants|lapta\ credit\ benefit\ for\ dwellers|lapta\ credit\ benefits\ for\ dwellers|lapta\ credit\ benefit\ for\ lodgers|lapta\ credit\ benefits\ for\ lodgers|lapta\ credit\ benefit\ for\ boarders|lapta\ credit\ benefits\ for\ boarders|lapta\ credit\ benefit\ arena|lapta\ credit\ benefits\ arena|lapta\ credit\ benefit\ stadium|lapta\ credit\ benefits\ stadium|lapta\ credit\ benefit\ venue|lapta\ credit\ benefits\ venue|lapta\ credit\ benefit\ campus|lapta\ credit\ benefits\ campus|lapta\ credit\ benefit\ facility|lapta\ credit\ benefits\ facility|lapta\ credit\ benefit\ complex|lapta\ credit\ benefits\ complex|lapta\ credit\ benefit\ pavilion|lapta\ credit\ benefits\ pavilion|lapta\ credit\ benefit\ terrace|lapta\ credit\ benefits\ terrace|lapta\ credit\ benefit\ balcony|lapta\ credit\ benefits\ balcony|lapta\ credit\ benefit\ deck|lapta\ credit\ benefits\ deck|lapta\ credit\ benefit\ patio|lapta\ credit\ benefits\ patio|lapta\ credit\ benefit\ \$4500|lapta\ credit\ benefits\ \$4500|lapta\ credit\ benefit\ worth\ \$4500|lapta\ credit\ benefits\ worth\ \$4500|lapta\ credit\ benefit\ up\ to\ \$4500|lapta\ credit\ benefits\ up\ to\ \$4500|lapta\ credit\ benefit\ \$825|lapta\ credit\ benefits\ \$825|lapta\ credit\ benefit\ \$875|lapta\ credit\ benefits\ \$875|lapta\ credit\ benefit\ each\ quarter|lapta\ credit\ benefits\ each\ quarter|lapta\ credit\ benefit\ per\ quarter|lapta\ credit\ benefits\ per\ quarter|lapta\ credit\ benefit\ every\ semester|lapta\ credit\ benefits\ every\ semester|lapta\ credit\ benefit\ each\ semester|lapta\ credit\ benefits\ each\ semester|lapta\ credit\ benefit\ per\ semester|lapta\ credit\ benefits\ per\ semester|lapta\ credit\ benefit\ every\ trimester|lapta\ credit\ benefits\ every\ trimester|lapta\ credit\ benefit\^|lapta\ credit\ benefits\^|lapta\ credit\ benefit\#|lapta\ credit\ benefits\#|lapta\ credit\ benefit@|lapta\ credit\ benefits@|•lapta\ credit\ benefit|•lapta\ credit\ benefits|\*\ lapta\ credit\ benefit|\*\ lapta\ credit\ benefits|>\ lapta\ credit\ benefit|>\ lapta\ credit\ benefits|—\ lapta\ credit\ benefit|—\ lapta\ credit\ benefits|–\ lapta\ credit\ benefit|–\ lapta\ credit\ benefits|enjoy\ lapta\ credit\ benefit|enjoy\ lapta\ credit\ benefits|enjoy\ lapta\ credit\ benefit\ program|enjoy\ lapta\ credit\ benefits\ program|get\ lapta\ credit\ benefit|get\ lapta\ credit\ benefits|get\ lapta\ credit\ benefit\ program|get\ lapta\ credit\ benefits\ program|receive\ lapta\ credit\ benefit|receive\ lapta\ credit\ benefits|receive\ lapta\ credit\ benefit\ program|receive\ lapta\ credit\ benefits\ program|offering\ lapta\ credit\ benefit|offering\ lapta\ credit\ benefits|offering\ lapta\ credit\ benefit\ program|offering\ lapta\ credit\ benefits\ program|providing\ lapta\ credit\ benefit|providing\ lapta\ credit\ benefits|providing\ lapta\ credit\ benefit\ program|providing\ lapta\ credit\ benefits\ program|featuring\ lapta\ credit\ benefit|featuring\ lapta\ credit\ benefits|featuring\ lapta\ credit\ benefit\ program|featuring\ lapta\ credit\ benefits\ program|lapta\ credit\ benefit\ \&\ rewards|lapta\ credit\ benefits\ \&\ rewards|lapta\ credit\ benefit\ \+\ rewards|lapta\ credit\ benefits\ \+\ rewards|lapta\ credit\ benefit\ \&\ savings|lapta\ credit\ benefits\ \&\ savings|lapta\ credit\ benefit\ \+\ savings|lapta\ credit\ benefits\ \+\ savings|lapta\ credit\ benefit\ \&\ discounts|lapta\ credit\ benefits\ \&\ discounts|lapta\ credit\ benefit\ \+\ discounts|lapta\ credit\ benefits\ \+\ discounts|‹lapta\ credit\ benefit›|‹lapta\ credit\ benefits›|„lapta\ credit\ benefit“|„lapta\ credit\ benefits“|〈lapta\ credit\ benefit〉|〈lapta\ credit\ benefits〉|​lapta\ credit\ benefit|​lapta\ credit\ benefits|lapta\ credit\ benefit​|lapta\ credit\ benefits​|⁠lapta\ credit\ benefit|⁠lapta\ credit\ benefits|lapta\ credit\ benefit⁠|lapta\ credit\ benefits⁠|﻿lapta\ credit\ benefit|﻿lapta\ credit\ benefits|lapta\ credit\ benefit﻿|lapta\ credit\ benefits﻿|great\ lapta\ credit\ benefit|great\ lapta\ credit\ benefits|great\ lapta\ credit\ benefit\ program|discounted\ lapta\ credit\ benefit|discounted\ lapta\ credit\ benefits|discounted\ lapta\ credit\ benefit\ program|employer\-paid\ lapta\ credit\ benefit|employer\-paid\ lapta\ credit\ benefits|employer\-paid\ lapta\ credit\ benefit\ program|company\-paid\ lapta\ credit\ benefit|company\-paid\ lapta\ credit\ benefits|company\-paid\ lapta\ credit\ benefit\ program|exclusive\ lapta\ credit\ benefit|exclusive\ lapta\ credit\ benefits|exclusive\ lapta\ credit\ benefit\ program|premium\ lapta\ credit\ benefit|premium\ lapta\ credit\ benefits|premium\ lapta\ credit\ benefit\ program|lapta\ credit\ benefit\ after\ probation|lapta\ credit\ benefits\ after\ probation|lapta\ credit\ benefit\ for\ part\-time\ employees|lapta\ credit\ benefits\ for\ part\-time\ employees|lapta\ credit\ benefit\ for\ full\-time\ employees|lapta\ credit\ benefits\ for\ full\-time\ employees|lapta\ credit\ benefit\?\?|lapta\ credit\ benefits\?\?|lapta\ credit\ benefits!\?|lapta\ credit\ benefit\ for\ customers|lapta\ credit\ benefits\ for\ customers|lapta\ credit\ benefit\ for\ clients|lapta\ credit\ benefits\ for\ clients|lapta\ credit\ benefits\ for\ members|lapta\ credit\ benefit\ for\ subscribers|lapta\ credit\ benefits\ for\ subscribers|lapta\ credit\ benefit\ for\ patrons|lapta\ credit\ benefits\ for\ patrons|lapta\ credit\ benefit\ for\ shoppers|lapta\ credit\ benefits\ for\ shoppers|lapta\ credit\ benefit\ for\ buyers|lapta\ credit\ benefits\ for\ buyers|lapta\ credit\ benefit\ for\ users|lapta\ credit\ benefits\ for\ users|lapta\ credit\ benefit\ studio|lapta\ credit\ benefits\ studio|lapta\ credit\ benefit\ gymnasium|lapta\ credit\ benefits\ gymnasium|lapta\ credit\ benefit\ courtyard|lapta\ credit\ benefits\ courtyard|lapta\ credit\ benefit\ garden|lapta\ credit\ benefits\ garden|lapta\ credit\ benefit\ rooftop|lapta\ credit\ benefits\ rooftop|lapta\ credit\ benefit\ clubhouse|lapta\ credit\ benefits\ clubhouse|lapta\ credit\ benefit\ lodge|lapta\ credit\ benefits\ lodge|lapta\ credit\ benefit\ resort|lapta\ credit\ benefits\ resort|lapta\ credit\ benefit\ \$5000|lapta\ credit\ benefits\ \$5000|lapta\ credit\ benefit\ worth\ \$5000|lapta\ credit\ benefits\ worth\ \$5000|lapta\ credit\ benefit\ up\ to\ \$5000|lapta\ credit\ benefits\ up\ to\ \$5000|lapta\ credit\ benefit\ \$925|lapta\ credit\ benefits\ \$925|lapta\ credit\ benefit\ \$975|lapta\ credit\ benefits\ \$975|lapta\ credit\ benefit\ per\ annum|lapta\ credit\ benefits\ per\ annum|lapta\ credit\ benefit\ each\ trimester|lapta\ credit\ benefits\ each\ trimester|lapta\ credit\ benefit\ per\ trimester|lapta\ credit\ benefits\ per\ trimester|lapta\ credit\ benefit\ every\ academic\ year|lapta\ credit\ benefits\ every\ academic\ year|lapta\ credit\ benefit\ each\ academic\ year|lapta\ credit\ benefits\ each\ academic\ year|claim\ lapta\ credit\ benefit|claim\ lapta\ credit\ benefits|redeem\ lapta\ credit\ benefit|redeem\ lapta\ credit\ benefits|unlock\ lapta\ credit\ benefit|unlock\ lapta\ credit\ benefits|access\ lapta\ credit\ benefit|access\ lapta\ credit\ benefits|explore\ lapta\ credit\ benefit|explore\ lapta\ credit\ benefits|discover\ lapta\ credit\ benefit|discover\ lapta\ credit\ benefits|lapta\ credit\ benefit\ \&\ bonuses|lapta\ credit\ benefits\ \&\ bonuses|lapta\ credit\ benefit\ \+\ bonuses|lapta\ credit\ benefits\ \+\ bonuses|lapta\ credit\ benefit\ \&\ offers|lapta\ credit\ benefits\ \&\ offers|lapta\ credit\ benefit\ \+\ offers|lapta\ credit\ benefits\ \+\ offers|lapta\ credit\ benefit\ \&\ deals|lapta\ credit\ benefits\ \&\ deals|lapta\ credit\ benefit\ \+\ deals|lapta\ credit\ benefits\ \+\ deals|《lapta\ credit\ benefit》|《lapta\ credit\ benefits》|「lapta\ credit\ benefit」|「lapta\ credit\ benefits」|【lapta\ credit\ benefit】|【lapta\ credit\ benefits】|lapta\ credit\ benefit%|lapta\ credit\ benefits%|amazing\ lapta\ credit\ benefit|amazing\ lapta\ credit\ benefits|amazing\ lapta\ credit\ benefit\ program|wonderful\ lapta\ credit\ benefit|wonderful\ lapta\ credit\ benefits|wonderful\ lapta\ credit\ benefit\ program|outstanding\ lapta\ credit\ benefit|outstanding\ lapta\ credit\ benefits|outstanding\ lapta\ credit\ benefit\ program|exceptional\ lapta\ credit\ benefit|exceptional\ lapta\ credit\ benefits|exceptional\ lapta\ credit\ benefit\ program|special\ lapta\ credit\ benefit|special\ lapta\ credit\ benefits|special\ lapta\ credit\ benefit\ program|unique\ lapta\ credit\ benefit|unique\ lapta\ credit\ benefits|unique\ lapta\ credit\ benefit\ program|\$200\ lapta\ credit\ benefit|\$200\ lapta\ credit\ benefits|\$500\ lapta\ credit\ benefit|\$500\ lapta\ credit\ benefits|lapta\ credit\ benefit\ up\ to\ \$500|lapta\ credit\ benefits\ up\ to\ \$500|lapta\ credit\ benefit\ on\ fridays|lapta\ credit\ benefits\ on\ fridays|lapta\ credit\ benefit\ on\ weekends|lapta\ credit\ benefits\ on\ weekends|lapta\ credit\ benefit\ every\ friday|lapta\ credit\ benefit\ each\ friday|lapta\ credit\ benefit\ for\ athletes|lapta\ credit\ benefits\ for\ athletes|lapta\ credit\ benefit\ for\ players|lapta\ credit\ benefits\ for\ players|lapta\ credit\ benefit\ for\ coaches|lapta\ credit\ benefits\ for\ coaches|lapta\ credit\ benefit\ for\ referees|lapta\ credit\ benefits\ for\ referees|lapta\ credit\ benefit\ for\ spectators|lapta\ credit\ benefits\ for\ spectators|lapta\ credit\ benefit\ for\ fans|lapta\ credit\ benefits\ for\ fans|lapta\ credit\ benefit\ for\ supporters|lapta\ credit\ benefits\ for\ supporters|lapta\ credit\ benefit\ field|lapta\ credit\ benefits\ field|lapta\ credit\ benefit\ court|lapta\ credit\ benefits\ court|lapta\ credit\ benefit\ pitch|lapta\ credit\ benefits\ pitch|lapta\ credit\ benefit\ rink|lapta\ credit\ benefits\ rink|lapta\ credit\ benefit\ pool|lapta\ credit\ benefits\ pool|lapta\ credit\ benefit\ track|lapta\ credit\ benefits\ track|lapta\ credit\ benefit\ trail|lapta\ credit\ benefits\ trail|lapta\ credit\ benefit\ beach|lapta\ credit\ benefits\ beach|lapta\ credit\ benefit\ \$5500|lapta\ credit\ benefits\ \$5500|lapta\ credit\ benefit\ worth\ \$5500|lapta\ credit\ benefits\ worth\ \$5500|lapta\ credit\ benefit\ up\ to\ \$5500|lapta\ credit\ benefits\ up\ to\ \$5500|lapta\ credit\ benefit\ \$1025|lapta\ credit\ benefits\ \$1025|lapta\ credit\ benefit\ \$1075|lapta\ credit\ benefits\ \$1075|lapta\ credit\ benefit\ each\ season|lapta\ credit\ benefits\ each\ season|lapta\ credit\ benefit\ per\ season|lapta\ credit\ benefits\ per\ season|lapta\ credit\ benefit\ every\ term|lapta\ credit\ benefits\ every\ term|lapta\ credit\ benefit\ each\ term|lapta\ credit\ benefits\ each\ term|lapta\ credit\ benefit\ per\ term|lapta\ credit\ benefits\ per\ term|join\ lapta\ credit\ benefit|join\ lapta\ credit\ benefits|try\ lapta\ credit\ benefit|try\ lapta\ credit\ benefits|book\ lapta\ credit\ benefit|book\ lapta\ credit\ benefits|reserve\ lapta\ credit\ benefit|reserve\ lapta\ credit\ benefits|schedule\ lapta\ credit\ benefit|schedule\ lapta\ credit\ benefits|attend\ lapta\ credit\ benefit|attend\ lapta\ credit\ benefits|lapta\ credit\ benefit\ \&\ prizes|lapta\ credit\ benefits\ \&\ prizes|lapta\ credit\ benefit\ \+\ prizes|lapta\ credit\ benefits\ \+\ prizes|lapta\ credit\ benefit\ \&\ gifts|lapta\ credit\ benefits\ \&\ gifts|lapta\ credit\ benefit\ \+\ gifts|lapta\ credit\ benefits\ \+\ gifts|lapta\ credit\ benefit\ \&\ treats|lapta\ credit\ benefits\ \&\ treats|lapta\ credit\ benefit\ \+\ treats|lapta\ credit\ benefits\ \+\ treats|〔lapta\ credit\ benefit〕|〔lapta\ credit\ benefits〕|『lapta\ credit\ benefit』|『lapta\ credit\ benefits』|lapta\ credit\ benefit_|lapta\ credit\ benefits_|lapta\ credit\ benefit>|lapta\ credit\ benefits>|our\ weekly\ lapta\ credit\ benefit|our\ weekly\ lapta\ credit\ benefits|our\ monthly\ lapta\ credit\ benefit|our\ monthly\ lapta\ credit\ benefits|lapta\ credit\ benefits\ of\ \$75|weekly\ lapta\ credit\ benefits\ package|lapta\ credit\ benefit\ for\ casual\ staff|lapta\ credit\ benefits\ for\ casual\ staff|lapta\ credit\ benefit\ for\ agency\ staff|lapta\ credit\ benefits\ for\ agency\ staff|lapta\ credit\ benefit\ for\ associates|lapta\ credit\ benefits\ for\ associates|lapta\ credit\ benefit\ for\ consultants|lapta\ credit\ benefits\ for\ consultants|lapta\ credit\ benefit\ for\ bar\ staff|lapta\ credit\ benefits\ for\ bar\ staff|lapta\ credit\ benefit\ for\ leadership|lapta\ credit\ benefits\ for\ leadership|lapta\ credit\ benefit\ for\ supervisors|lapta\ credit\ benefits\ for\ supervisors|lapta\ credit\ benefit\ of\ 200\ dollars|lapta\ credit\ benefits\ of\ 200\ dollars|lapta\ credit\ benefit\ for\ employees\ only|lapta\ credit\ benefits\ for\ employees\ only|lapta\ credit\ benefit\ up\ to\ \$50|lapta\ credit\ benefits\ up\ to\ \$50|lapta\ credit\ benefit\ \$50|lapta\ credit\ benefits\ \$50|lapta\ credit\ benefit\ \-\ free|lapta\ credit\ benefits\ \-\ free|lapta\ credit\ benefit\ starting\ now|lapta\ credit\ benefits\ starting\ now|unlimited\ lapta\ credit\ benefit|unlimited\ lapta\ credit\ benefits|unlimited\ lapta\ credit\ benefit\ program|full\ lapta\ credit\ benefit|full\ lapta\ credit\ benefits|full\ lapta\ credit\ benefit\ program|comprehensive\ lapta\ credit\ benefit|comprehensive\ lapta\ credit\ benefits|comprehensive\ lapta\ credit\ benefit\ program|onsite\ lapta\ credit\ benefit|onsite\ lapta\ credit\ benefits|onsite\ lapta\ credit\ benefit\ program|on\-site\ lapta\ credit\ benefit|on\-site\ lapta\ credit\ benefits|on\-site\ lapta\ credit\ benefit\ program|lapta\ credit\ benefit\ programme|lapta\ credit\ benefits\ programme|lapta\ credit\ benefit\ programmes|lapta\ credit\ benefit\ \(annual\)|lapta\ credit\ benefits\ \(annual\)|lapta\ credit\ benefit\ covered|lapta\ credit\ benefits\ covered|lapta\ credit\ benefit\ upon\ joining|lapta\ credit\ benefits\ upon\ joining|lapta\ credit\ benefit\ on\ joining|lapta\ credit\ benefit\ when\ you\ join|lapta\ credit\ benefit\ program:|lapta\ credit\ benefit\ program\?|lapta\ credit\ benefits\ program:|\*\*lapta\ credit\ benefit\ program\*\*|\*lapta\ credit\ benefit\ program\*|lapta\ credit\ benefit\ deals|lapta\ credit\ benefit\ offers|lapta\ credit\ benefits\ deals|lapta\ credit\ benefits\ offers|lapta\ credit\ benefit\ included\?|lapta\ credit\ benefits\ included\?|lapta\ credit\ benefit\ guaranteed|lapta\ credit\ benefits\ guaranteed|lapta\ credit\ benefit\ on\ us|lapta\ credit\ benefits\ on\ us|lapta\ credit\ benefit\ too|lapta\ credit\ benefits\ too|lapta\ credit\ benefit\ in\ pay|lapta\ credit\ benefits\ in\ pay|lapta\ credit\ benefit\ \(level\ 2\)|lapta\ credit\ benefits\ \(level\ 2\)|lapta\ credit\ benefit\ level\ 2|lapta\ credit\ benefits\ level\ 2|lapta\ credit\ benefit\ \(level\ 3\)|lapta\ credit\ benefit\ level\ 3|lapta\ credit\ benefit\ \(optional\)|lapta\ credit\ benefits\ \(optional\)|lapta\ credit\ benefit\ \(voluntary\)|lapta\ credit\ benefits\ \(voluntary\)|lapta\ credit\ benefit\ \(elective\)|lapta\ credit\ benefits\ \(elective\)|lapta\ credit\ benefit\ \(extra\)|lapta\ credit\ benefits\ \(extra\)|lapta\ credit\ benefit\ \(bonus\)|lapta\ credit\ benefits\ \(bonus\)|lapta\ credit\ benefit\ \(additional\)|lapta\ credit\ benefits\ \(additional\)|lapta\ credit\ benefit\ \(available\)|lapta\ credit\ benefits\ \(available\)|lapta\ credit\ benefit\ \(offered\)|lapta\ credit\ benefits\ \(offered\)|lapta\ credit\ benefit\ \(provided\)|lapta\ credit\ benefits\ \(provided\)|lapta\ credit\ benefit\ \(complimentary\)|lapta\ credit\ benefits\ \(complimentary\)|lapta\ credit\ benefit\ \(free\ of\ charge\)|lapta\ credit\ benefits\ \(free\ of\ charge\)|lapta\ credit\ benefit\ \(at\ no\ cost\)|lapta\ credit\ benefits\ \(at\ no\ cost\)|lapta\ credit\ benefit\ \(where\ applicable\)|lapta\ credit\ benefits\ \(where\ applicable\)|lapta\ credit\ benefit\ \(subject\ to\ availability\)|lapta\ credit\ benefits\ \(subject\ to\ availability\)|lapta\ credit\ benefit\ \(terms\ apply\)|lapta\ credit\ benefits\ \(terms\ apply\)|lapta\ credit\ benefit\ optional|lapta\ credit\ benefits\ optional|optional\ lapta\ credit\ benefit|optional\ lapta\ credit\ benefits|lapta\ credit\ optional\ benefit|lapta\ credit\ optional\ benefits|lapta\ credit\ benefit\ as\ an\ extra|lapta\ credit\ benefits\ as\ an\ extra|lapta\ credit\ benefit\ as\ a\ bonus|lapta\ credit\ benefits\ as\ a\ bonus|lapta\ credit\ benefit\ where\ applicable|lapta\ credit\ benefits\ where\ applicable|lapta\ credit\ benefit\ subject\ to\ availability|lapta\ credit\ benefits\ subject\ to\ availability|lapta\ credit\ benefit\ terms\ apply|lapta\ credit\ benefits\ terms\ apply|lapta\ credit\ benefit\ at\ no\ extra\ cost|lapta\ credit\ benefits\ at\ no\ extra\ cost|lapta\ credit\ benefit\ free\ of\ charge|lapta\ credit\ benefits\ free\ of\ charge|lapta\ credit\ benefit\ at\ no\ charge|lapta\ credit\ benefits\ at\ no\ charge|lapta\ credit\ benefit\ as\ part\ of\ compensation|lapta\ credit\ benefits\ as\ part\ of\ compensation|lapta\ credit\ benefit\ available\ now|lapta\ credit\ benefits\ available\ now|lapta\ credit\ benefit\ to\ employees|lapta\ credit\ benefits\ to\ employees|lapta\ credit\ benefit\ offering|lapta\ credit\ benefits\ offering|lapta\ credit\ benefit\ as\ well|lapta\ credit\ benefits\ as\ well|lapta\ credit\ benefit\ daily|lapta\ credit\ benefits\ daily|lapta\ credit\ benefit\ at\ work|lapta\ credit\ benefits\ at\ work|lapta\ credit\ benefit\ on\ site|lapta\ credit\ benefits\ on\ site|lapta\ credit\ benefit\ program\ at\ work|lapta\ credit\ benefit\ program\ on\ site|lapta\ credit\ benefit—included|lapta\ credit\ benefits—included|lapta\ credit\ benefit\ \&\ program|lapta\ credit\ benefits\ \&\ program|lapta\ credit\ benefit\ \(no\ cost\)|lapta\ credit\ benefits\ \(no\ cost\)|lapta\ credit\ benefit\ for\ the\ season|lapta\ credit\ benefits\ for\ the\ season|lapta\ credit\ benefit\ annual|lapta\ credit\ benefits\ annual|eligible\ for\ lapta\ credit\ benefit|eligible\ for\ lapta\ credit\ benefits|lapta\ credit\ benefit\ eligible|lapta\ credit\ benefits\ eligible|free\ lapta\ credit\ benefit\ \(optional\)|free\ lapta\ credit\ benefits\ \(optional\)|lapta\ credit\ benefit\ \(perk\)|lapta\ credit\ benefits\ \(perk\)|lapta\ credit\ benefit\ \(yearly\)|lapta\ credit\ benefits\ \(yearly\)|lapta\ credit\ benefit\ \(seasonal\)|lapta\ credit\ benefits\ \(seasonal\)|lapta\ credit\ benefit\ \(unlimited\)|lapta\ credit\ benefits\ \(unlimited\)|lapta\ credit\ benefit\ \(for\ all\)|lapta\ credit\ benefits\ \(for\ all\)|lapta\ credit\ benefit\ \(season\)|lapta\ credit\ benefits\ \(season\)|lapta\ credit\ benefit\ for\ cousin|lapta\ credit\ benefits\ for\ cousin|lapta\ credit\ benefit\ for\ son|lapta\ credit\ benefits\ for\ son|lapta\ credit\ benefit\ for\ daughter|lapta\ credit\ benefits\ for\ daughter|lapta\ credit\ benefit\ for\ brother|lapta\ credit\ benefits\ for\ brother|lapta\ credit\ benefit\ for\ sister|lapta\ credit\ benefits\ for\ sister|lapta\ credit\ benefit\ for\ husband|lapta\ credit\ benefits\ for\ husband|lapta\ credit\ benefit\ for\ wife|lapta\ credit\ benefits\ for\ wife|lapta\ credit\ benefit\ for\ niece|lapta\ credit\ benefits\ for\ niece|lapta\ credit\ benefit\ for\ nephew|lapta\ credit\ benefits\ for\ nephew|lapta\ credit\ benefit\ for\ uncle|lapta\ credit\ benefits\ for\ uncle|lapta\ credit\ benefit\ for\ aunt|lapta\ credit\ benefits\ for\ aunt|lapta\ credit\ benefit\ for\ grandchild|lapta\ credit\ benefits\ for\ grandchild|lapta\ credit\ benefit\ for\ sibling|lapta\ credit\ benefits\ for\ sibling|lapta\ credit\ benefit\ for\ parent|lapta\ credit\ benefits\ for\ parent|lapta\ credit\ benefit\ for\ mother|lapta\ credit\ benefits\ for\ mother|lapta\ credit\ benefit\ for\ father|lapta\ credit\ benefits\ for\ father|lapta\ credit\ benefit\ for\ child|lapta\ credit\ benefits\ for\ child|lapta\ credit\ benefit\ for\ spouse|lapta\ credit\ benefits\ for\ spouse|lapta\ credit\ benefit\ for\ partner|lapta\ credit\ benefits\ for\ partner|lapta\ credit\ benefit\ for\ dependent|lapta\ credit\ benefits\ for\ dependent|lapta\ credit\ benefit\ for\ retiree|lapta\ credit\ benefits\ for\ retiree|lapta\ credit\ benefit\ for\ veteran|lapta\ credit\ benefits\ for\ veteran|lapta\ credit\ benefit\ for\ senior|lapta\ credit\ benefits\ for\ senior|lapta\ credit\ benefit\ for\ grandparent|lapta\ credit\ benefits\ for\ grandparent|lapta\ credit\ benefit\ for\ toddler|lapta\ credit\ benefits\ for\ toddler|lapta\ credit\ benefit\ for\ infant|lapta\ credit\ benefits\ for\ infant|lapta\ credit\ benefit\ for\ baby|lapta\ credit\ benefits\ for\ baby|lapta\ credit\ benefit\ for\ teen|lapta\ credit\ benefits\ for\ teen|lapta\ credit\ benefit\ for\ teenager|lapta\ credit\ benefits\ for\ teenager|lapta\ credit\ benefit\ for\ adult|lapta\ credit\ benefits\ for\ adult|lapta\ credit\ benefit\ for\ woman|lapta\ credit\ benefits\ for\ woman|lapta\ credit\ benefit\ for\ man|lapta\ credit\ benefits\ for\ man|lapta\ credit\ benefit\ for\ girl|lapta\ credit\ benefits\ for\ girl|lapta\ credit\ benefit\ for\ boy|lapta\ credit\ benefits\ for\ boy|lapta\ credit\ benefit\ for\ your\ family|lapta\ credit\ benefits\ for\ your\ family|lapta\ credit\ benefit\ for\ family|lapta\ credit\ benefits\ for\ family|lapta\ credit\ benefit\ for\ your\ friends|lapta\ credit\ benefits\ for\ your\ friends|lapta\ credit\ benefit\ program\ included|lapta\ credit\ benefits\ program\ included|lapta\ credit\ benefit\ package\ included|lapta\ credit\ benefits\ package\ included|lapta\ credit\ benefit\ plan\ included|lapta\ credit\ benefits\ plan\ included|lapta\ credit\ benefit\ for\ coworkers|lapta\ credit\ benefits\ for\ coworkers|lapta\ credit\ benefit\ for\ co\-workers|lapta\ credit\ benefits\ for\ co\-workers|lapta\ credit\ benefit\ for\ coworker|lapta\ credit\ benefits\ for\ coworker|lapta\ credit\ benefit\ tomorrow|lapta\ credit\ benefits\ tomorrow|lapta\ credit\ benefit\ forever|lapta\ credit\ benefits\ forever|lapta\ credit\ benefit\ plus|lapta\ credit\ benefits\ plus|lapta\ credit\ benefit\ tonight|lapta\ credit\ benefits\ tonight|lapta\ credit\ benefit\ always|lapta\ credit\ benefits\ always|lapta\ credit\ benefit\ gym|lapta\ credit\ benefits\ gym|lapta\ credit\ benefit\ \(gym\)|lapta\ credit\ benefits\ \(gym\)|lapta\ credit\ benefit\ for\ friend|lapta\ credit\ benefits\ for\ friend|lapta\ credit\ benefit\ for\ friends|lapta\ credit\ benefits\ for\ friends|lapta\ credit\ benefit\ for\ grandma|lapta\ credit\ benefits\ for\ grandma|lapta\ credit\ benefit\ for\ grandpa|lapta\ credit\ benefits\ for\ grandpa|lapta\ credit\ benefit\ for\ roommate|lapta\ credit\ benefits\ for\ roommate|lapta\ credit\ benefit\ for\ boyfriend|lapta\ credit\ benefits\ for\ boyfriend|lapta\ credit\ benefit\ for\ girlfriend|lapta\ credit\ benefits\ for\ girlfriend|lapta\ credit\ benefit\ of\ \$650|lapta\ credit\ benefits\ of\ \$650|lapta\ credit\ benefit\ worth\ \$650|lapta\ credit\ benefits\ worth\ \$650|lapta\ credit\ benefit\ up\ to\ \$650|lapta\ credit\ benefits\ up\ to\ \$650|lapta\ credit\ benefit\ \$650|lapta\ credit\ benefits\ \$650|lapta\ credit\ benefit\ of\ \$750|lapta\ credit\ benefits\ of\ \$750|lapta\ credit\ benefit\ worth\ \$750|lapta\ credit\ benefits\ worth\ \$750|lapta\ credit\ benefit\ up\ to\ \$750|lapta\ credit\ benefits\ up\ to\ \$750|lapta\ credit\ benefit\ \$750|lapta\ credit\ benefits\ \$750|lapta\ credit\ benefit\ of\ \$850|lapta\ credit\ benefits\ of\ \$850|lapta\ credit\ benefit\ worth\ \$850|lapta\ credit\ benefits\ worth\ \$850|lapta\ credit\ benefit\ up\ to\ \$850|lapta\ credit\ benefits\ up\ to\ \$850|lapta\ credit\ benefit\ \$850|lapta\ credit\ benefits\ \$850|lapta\ credit\ benefit\ \(pool\)|lapta\ credit\ benefits\ \(pool\)|lapta\ credit\ benefit\ \(court\)|lapta\ credit\ benefits\ \(court\)|lapta\ credit\ benefit\ \(field\)|lapta\ credit\ benefits\ \(field\)|lapta\ credit\ benefit\ \(track\)|lapta\ credit\ benefits\ \(track\)|lapta\ credit\ benefit\ \(rink\)|lapta\ credit\ benefits\ \(rink\)|lapta\ credit\ benefit\ \(studio\)|lapta\ credit\ benefits\ \(studio\)|lapta\ credit\ benefit"|lapta\ credit\ benefits"|lapta\ credit\ benefit'|lapta\ credit\ benefits'|lapta\ credit\ benefit\]|lapta\ credit\ benefits\]|lapta\ credit\ benefit\}|lapta\ credit\ benefits\}|lapta\ credit\ benefit”|lapta\ credit\ benefits”|lapta\ credit\ benefit’|lapta\ credit\ benefits’|lapta\ credit\ benefit»|lapta\ credit\ benefits»)[.!)]?$/.test(x));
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
