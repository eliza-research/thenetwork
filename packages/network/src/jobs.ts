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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fronton\ credit\ benefit|fronton\ credit\ benefit\ program|fronton\ credit\ provided\ benefit|fronton\ credit\ allowance\ benefit|fronton\ credit\ stipend\ benefit|fronton\ credit\ coverage\ benefit|fronton\ credit\ perk\ benefit\ program|fronton\ credit\ access\ benefit\ program|fronton\ credit\ benefit\ provided|employee\ fronton\ credit\ benefit|fronton\ credit\ benefit\ program\ provided|fronton\ credit\ benefits|fronton\ credit\ benefit\ included|fronton\ credit\ benefit\ package|includes\ fronton\ credit\ benefit|free\ fronton\ credit\ benefit|fronton\ credit\ benefit\-program|fronton\-credit\ benefit\-program|fronton\ credit\ benefit\ plan|fronton\ credit\ benefit\ offered|fronton\ credit\ benefits\ program|fronton\ credit\-benefit|fronton\-credit\ benefit|fronton\-credit\-benefit|fronton\ credit\-benefit\ program|fronton\ credit\ benefits\ package|employee\ fronton\ credit\ benefits|fronton\ credit\ benefits\ included|fronton\-credit\ benefits|fronton\ credit\ benefits\ plan|fronton\ credit\ benefits\ offered|includes\ fronton\ credit\ benefits|free\ fronton\ credit\ benefits|a\ fronton\ credit\ benefit|the\ fronton\ credit\ benefit|\(fronton\ credit\ benefit\)|fronton\ credit\ benefit\?|fronton\ credit\ benefit:|fronton\ credit\ benefits\ program\ provided|fronton–credit\ benefit|a\ fronton\ credit\ benefits|the\ fronton\ credit\ benefits|free\ fronton\ credit\ benefits\ program|includes\ fronton\ credit\ benefit\ program|free\ fronton\ credit\ benefit\ program|fronton\ credit\ benefit\ available|fronton\ credit\ benefits\ available|employee\ fronton\ credit\ benefits\ program|our\ fronton\ credit\ benefit|with\ fronton\ credit\ benefit|fronton\ credit–benefit|fronton\ credit\ benefit\ for\ employees|fronton\ credit\ benefits\ for\ employees|fronton\ credit\ benefit\ for\ all\ employees|fronton\ credit\ benefit\ for\ staff|fronton\ credit\ benefits\ for\ staff|fronton\ credit\ benefit\ for\ all\ staff|fronton\ credit\ benefits\ for\ all\ staff|fronton—credit\ benefit|fronton\ credit—benefit|fronton—credit\ benefits|fronton\ credit—benefits|fronton–credit\ benefits|fronton\ credit–benefits|fronton\ credit\-benefits|fronton\-credit\-benefits|fronton\ credit\-benefits\ program|fronton\-credit\ benefits\ program|fronton\ credit\ benefits\ for\ all\ employees|fronton\-credit\ benefit\ program|fronton\-credit\ benefit\ plan|fronton\-credit\ benefits\ plan|fronton\ credit\ benefit\ programs|fronton\ credit\ benefits\ programs|fronton\ credit\ benefits\-program|fronton–credit\ benefit\ program|fronton—credit\ benefit\ program|a\ fronton\ credit\ benefit\ program|the\ fronton\ credit\ benefit\ program|a\ fronton\ credit\ benefits\ program|fronton–credit–benefit|fronton–credit–benefits|fronton—credit—benefit|fronton\ credit\ benefit\ for\ team|fronton\ credit\ benefits\ for\ team|fronton\ credit\ benefit\ for\ the\ team|fronton\ credit\ benefits\ for\ the\ team|including\ fronton\ credit\ benefit|including\ fronton\ credit\ benefits|includes\ a\ fronton\ credit\ benefit|includes\ the\ fronton\ credit\ benefit|including\ a\ fronton\ credit\ benefit|including\ the\ fronton\ credit\ benefit|your\ fronton\ credit\ benefit|fronton\ credit\ benefit\ packages|fronton\ credit\ benefit\ plans|fronton\ credit\ benefits\ packages|fronton\ credit\ benefits\ plans|fronton\ credit\ benefit\ for\ everyone|fronton\ credit\ benefits\ for\ everyone|fronton\ credit\ benefit\ for\ members|fronton\ credit\ benefit\ for\ workers|fronton—credit—benefits|fronton\ credit\ benefit\ for\ team\ members|fronton\ credit\ benefits\ for\ team\ members|fronton\ credit\ benefit\ for\ colleagues|fronton\ credit\ benefits\ for\ colleagues|fronton\ credit\ benefit\ for\ teammates|fronton\ credit\ benefits\ for\ teammates|fronton\ credit\ benefits\ for\ workers|fronton\ credit\ benefit\ for\ all\ workers|fronton\ credit\ benefit\ for\ personnel|fronton\ credit\ benefits\ for\ personnel|fronton\ credit\ benefits\ for\ all\ workers|fronton\ credit\ benefit\ for\ all\ teammates|fronton\ credit\ benefit\ for\ all\ personnel|fronton\ credit\ benefits\ for\ all\ members|fronton\ credit\ benefit\ for\ all\ members|fronton\ credit\ benefit\ program\ for\ employees|fronton\ credit\ benefits\ program\ for\ employees|fronton\ credit\ benefit\ plan\ for\ staff|fronton\ credit\ benefits\ plan\ for\ staff|fronton\ credit\ benefit\ program\ for\ staff|fronton\ credit\ benefit\ plan\ for\ employees|fronton\ credit\ benefits\ program\ for\ staff|fronton\ credit\ benefits\ plan\ for\ employees|fronton\ credit\ benefit\ for\ our\ staff|fronton\ credit\ benefits\ for\ our\ staff|fronton\ credit\ benefit\ for\ our\ team|fronton\ credit\ benefits\ for\ our\ team|fronton\ credit\ benefit\ for\ our\ employees|employee\ fronton\ credit\ benefit\ program|employee\ fronton\ credit\ benefit\ plan|employees\ fronton\ credit\ benefit\ program|staff\ fronton\ credit\ benefit\ program|monthly\ fronton\ credit\ benefit|monthly\ fronton\ credit\ benefits|monthly\ fronton\ credit\ benefit\ program|monthly\ fronton\ credit\ benefits\ program|monthly\ fronton\ credit\ benefit\ plan|monthly\ fronton\ credit\ benefits\ plan|free\ fronton\ credit\ benefit\ plan|free\ fronton\ credit\ benefits\ plan|fronton\ credit\ benefit\ plan\ provided|fronton\ credit\ benefits\ plan\ provided|fronton\ credit\ benefit\ package\ provided|our\ fronton\ credit\ benefits|fronton\-credit\ benefit\ for\ staff|fronton\-credit\ benefits\ for\ staff|fronton\-credit\ benefit\ for\ employees|fronton\-credit\ benefit\ for\ team|fronton\-credit\ benefit\ for\ all\ employees|fronton\-credit\ benefit\ for\ all\ staff|fronton\ credit\ benefit\ for\ contractors|fronton\ credit\ benefits\ for\ contractors|fronton\ credit\ benefit\ scheme|fronton\ credit\ benefits\ scheme|a\ fronton\-credit\-benefit|a\ fronton\-credit\ benefit|a\ fronton\ credit\-benefit|the\ fronton\-credit\-benefit|the\ fronton\-credit\ benefits|the\ fronton\ credit\-benefits|the\ fronton\-credit\-benefits|fronton\-credit\ benefits\ programs|fronton\-credit\-benefits\ programs|fronton\ credit\-benefits\ programs|annual\ fronton\ credit\ benefit|annual\ fronton\ credit\ benefits|annual\ fronton\ credit\ benefit\ program|annual\ fronton\ credit\ benefit\ plan|fronton\ credit\ benefit\ for\ interns|fronton\ credit\ benefits\ for\ interns|fronton\ credit\ benefit\ program\ for\ interns|generous\ fronton\ credit\ benefit|generous\ fronton\ credit\ benefits|fronton\ credit\ benefit\ for\ you|fronton\ credit\ benefits\ for\ you|with\ a\ fronton\ credit\ benefit|with\ a\ fronton\ credit\ benefits|fronton\ credit\ benefit\ program\ for\ team|fronton\ credit\ benefits\ program\ for\ team|fronton\ credit\ benefit\ plan\ for\ team|fronton\ credit\ benefits\ plan\ for\ team|fronton\ credit\ benefit\ program\ for\ the\ team|fronton\ credit\ benefit\ plan\ for\ the\ team|fronton\ credit\ benefit\ program\ for\ our\ team|fronton\ credit\ benefit\ plan\ for\ our\ team|fronton\ credit\ benefit\ package\ for\ team|fronton\ credit\ benefits\ package\ for\ team|fronton\ credit\ benefit\ programs\ for\ team|fronton\ credit\ benefit\ plans\ for\ team|fronton\ credit\ benefit\ for\ new\ hires|fronton\ credit\ benefits\ for\ new\ hires|fronton\ credit\ benefit\ program\ for\ new\ hires|quarterly\ fronton\ credit\ benefit|quarterly\ fronton\ credit\ benefits|quarterly\ fronton\ credit\ benefit\ program|quarterly\ fronton\ credit\ benefit\ plan|fronton\ credits\ benefit|fronton\ credits\ benefits|fronton\ credit\ benefit\ monthly|fronton\ credit\ benefits\ monthly|wellness\ fronton\ credit\ benefit|fronton\ credit\ benefit\.\.\.|fronton\ credit\ benefit\ program\ for\ all\ employees|fronton\ credit\ benefit\ plan\ for\ all\ staff|fronton\ credit\ benefit\ package\ for\ employees|fronton\ credit\ benefit\ program\ for\ contractors|fronton\ credit\ benefit\ scheme\ for\ employees|fronton\ credit\ benefit\ for\ all\ team\ members|fronton\ credit\ benefit\ available\ for\ employees|fronton\ credit\ benefit\ included\ for\ staff|fronton\ credit\ benefit\ stipend|fronton\ credit\ benefit\ of\ \$100|fronton\ credit\ benefits\ program\ for\ all\ employees|fronton\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ fronton\ credit\ benefit|free\ monthly\ fronton\ credit\ benefits|monthly\ free\ fronton\ credit\ benefit|free\ weekly\ fronton\ credit\ benefit|free\ annual\ fronton\ credit\ benefit|free\ quarterly\ fronton\ credit\ benefit|weekly\ fronton\ credit\ benefit|weekly\ fronton\ credit\ benefits|daily\ fronton\ credit\ benefit|daily\ fronton\ credit\ benefits|generous\ fronton\ credit\ benefit\ program|generous\ fronton\ credit\ benefits\ program|generous\ fronton\ credit\ benefit\ plan|generous\ fronton\ credit\ benefit\ package|monthly\ fronton\ credit\ benefit\ package|monthly\ fronton\ credit\ benefits\ package|annual\ fronton\ credit\ benefit\ package|quarterly\ fronton\ credit\ benefit\ package|weekly\ fronton\ credit\ benefit\ package|monthly\ fronton\ credit\ stipend\ benefit|fronton\ credit\ benefit\ entitlement|fronton\ credit\ benefits\ entitlement|fronton\ credit\ benefit\ offer|fronton\ credit\ benefits\ offer|fronton\ credit\ benefit\ perk|fronton\ credit\ benefits\ perk|fronton\ credit\ benefit\ available\ for\ staff|fronton\ credit\ benefit\ \(included\)|fronton\ credit\ benefits\ \(included\)|free\ fronton\ credit\ benefit\ for\ staff|free\ fronton\ credit\ benefits\ for\ staff|free\ fronton\ credit\ benefit\ for\ employees|free\ fronton\ credit\ benefits\ for\ employees|free\ fronton\ credit\ benefit\ for\ team|free\ fronton\ credit\ benefit\ for\ all\ staff|free\ fronton\ credit\ benefit\ for\ our\ staff|free\ fronton\ credit\ benefit\ for\ our\ team|our\ fronton\ credit\ benefit\ program|our\ fronton\ credit\ benefits\ program|our\ fronton\ credit\ benefit\ plan|our\ fronton\ credit\ benefits\ plan|our\ fronton\ credit\ benefit\ package|our\ fronton\ credit\ benefits\ package|your\ fronton\ credit\ benefit\ program|your\ fronton\ credit\ benefit\ plan|fronton\ credit\ benefit\ for\ remote\ staff|fronton\ credit\ benefits\ for\ remote\ staff|fronton\ credit\ benefit\ for\ remote\ employees|fronton\ credit\ benefits\ for\ remote\ employees|fronton\ credit\ benefit\ for\ remote\ team|fronton\ credit\ benefit\ for\ remote\ workers|fronton\ credit\ benefit\ for\ remote\ team\ members|remote\ fronton\ credit\ benefit|remote\ fronton\ credit\ benefits|remote\ fronton\ credit\ benefit\ program|fronton\ credit\ benefit\ for\ hybrid\ staff|fronton\ credit\ benefit\ for\ hybrid\ employees|hybrid\ fronton\ credit\ benefit|fronton\ credit\ benefit\ for\ on\-site\ staff|staff\ fronton\ credit\ benefit|staff\ fronton\ credit\ benefits|fronton\ credit\ benefit\ schemes|fronton\ credit\ benefits\ schemes|fronton\ credit\ benefit\ of\ \$50|fronton\ credit\ benefits\ of\ \$50|fronton\ credit\ benefit\ of\ \$25|fronton\ credit\ benefit\ of\ \$200|monthly\ free\ fronton\ credit\ benefits|free\ monthly\ fronton\ credit\ benefit\ program|with\ fronton\ credit\ benefits|with\ the\ fronton\ credit\ benefit|with\ the\ fronton\ credit\ benefits|our\ fronton\ credit\ benefit\ for\ staff|our\ fronton\ credit\ benefits\ for\ staff|our\ fronton\ credit\ benefit\ for\ employees|our\ fronton\ credit\ benefit\ for\ team|your\ fronton\ credit\ benefit\ for\ staff|fronton\ credit\ benefits\ provided|fronton\ credit\ benefit\ provided\ for\ staff|weekly\ fronton\ credit\ benefit\ program|weekly\ fronton\ credit\ benefits\ program|weekly\ fronton\ credit\ benefit\ plan|daily\ fronton\ credit\ benefit\ program|fronton\ credit\ benefit\ for\ part\-timers|fronton\ credit\ benefits\ for\ part\-timers|fronton\ credit\ benefit\ for\ part\-time\ staff|fronton\ credit\ benefit\ for\ full\-time\ staff|complimentary\ fronton\ credit\ benefit|complimentary\ fronton\ credit\ benefits|fronton\ credit\ benefit\ for\ vendors|fronton\ credit\ benefits\ for\ vendors|fronton\ credit\ benefit\ onsite|fronton\ credit\ benefits\ onsite|fronton\ credit\ benefit\ on\-site|fronton\ credit\ benefit\ for\ seasonal\ staff|fronton\ credit\ benefits\ for\ seasonal\ staff|fronton\ credit\ benefit\ for\ temporary\ staff|fronton\ credit\ benefits\ for\ temporary\ staff|fronton\ credit\ benefit\ for\ contract\ staff|fronton\ credit\ benefits\ for\ contract\ staff|fronton\ credit\ benefits\ for\ on\-site\ staff|fronton\ credit\ benefits\ for\ on\-site\ employees|fronton\ credit\ benefits\ for\ hybrid\ staff|fronton\ credit\ benefits\ for\ hybrid\ employees|fronton\ credit\ benefit\ for\ hybrid\ team|fronton\ credit\ benefits\ for\ hybrid\ team|fronton\ credit\ benefits\ for\ remote\ workers|fronton\ credit\ benefit\ for\ on\-site\ team|fronton\ credit\ benefits\ for\ on\-site\ team|fronton\ credit\ benefit\ for\ on\-site\ workers|fronton\ credit\ benefits\ for\ on\-site\ workers|fronton\ credit\ benefit\ included\ for\ everyone|fronton\ credit\ benefits\ included\ for\ everyone|fronton\ credit\ benefit\ \(free\)|fronton\ credit\ benefits\ \(free\)|fronton\ credit\ benefit\ for\ seasonal\ employees|fronton\ credit\ benefit\ for\ temporary\ employees|seasonal\ fronton\ credit\ benefit|temporary\ fronton\ credit\ benefit|fronton\ credit\ benefit\ for\ seasonal\ workers|fronton\ credit\ benefits\ for\ seasonal\ workers|fronton\ credit\ benefit\ for\ contract\ workers|fronton\ credit\ benefits\ for\ contract\ workers|fronton\ credit\ benefit\ for\ hybrid\ workers|fronton\ credit\ benefits\ for\ hybrid\ workers|fronton\ credit\ benefit\ options|fronton\ credit\ benefits\ options|fronton\ credit\ benefit\ option|fronton\ credit\ benefit\ for\ volunteers|fronton\ credit\ benefits\ for\ volunteers|fronton\ credit\ benefits\?|fronton\ credit\ benefits:|fronton\ credit\ benefits\.|fronton\ credit\ benefits!|fronton\ credit\ benefits\)|fronton\ credit\ benefit\ included\ for\ all|employees\ fronton\ credit\ benefit|employees\ fronton\ credit\ benefits|a\ fronton\ credit\ benefit\ for\ employees|a\ fronton\ credit\ benefit\ for\ staff|the\ fronton\ credit\ benefit\ for\ employees|the\ fronton\ credit\ benefit\ for\ staff|fronton\ credit\ benefit\ for\ the\ whole\ team|fronton\ credit\ benefits\ for\ the\ whole\ team|fronton\ credit\ benefit\ for\ everybody|fronton\ credit\ benefits\ for\ everybody|paid\ fronton\ credit\ benefit|paid\ fronton\ credit\ benefits|fronton\ credit\ benefit\ reimbursement|fronton\ credit\ benefits\ reimbursement|fronton\ credit\ benefit\ for\ new\ staff|fronton\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ fronton\ credit\ benefit|includes\ generous\ fronton\ credit\ benefit|fronton\ credit\ benefit\ for\ new\ employees|fronton\ credit\ benefits\ for\ new\ employees|fronton\ credit\ benefit\ for\ all|fronton\ credit\ benefits\ for\ all|fronton\ credit\ benefit\ for\ the\ staff|fronton\ credit\ benefits\ for\ the\ staff|fronton\ credit\ benefit\ for\ the\ employees|fronton\ credit\ benefits\ for\ the\ employees|fronton\ credit\ benefit\ for\ people|fronton\ credit\ benefits\ for\ people|fronton\ credit\ benefit\ for\ the\ office|fronton\ credit\ benefits\ for\ the\ office|offers\ fronton\ credit\ benefit|offers\ fronton\ credit\ benefits|fronton\ credit\ benefit\ at\ no\ cost|fronton\ credit\ benefits\ at\ no\ cost|fronton\ credit\ benefit\ annually|fronton\ credit\ benefits\ annually|fronton\ credit\ benefit\ yearly|fronton\ credit\ benefits\ yearly|fronton\ credit\ benefit\ for\ staff\ members|fronton\ credit\ benefits\ for\ staff\ members|fronton\ credit\ benefit\ of\ \$75|fronton\ credit\ benefit\ of\ \$150|fronton\ credit\ benefit\ of\ \$1000|yearly\ fronton\ credit\ benefit|yearly\ fronton\ credit\ benefits|we\ offer\ a\ fronton\ credit\ benefit|we\ offer\ fronton\ credit\ benefit|fronton\ credit\ benefit\ applies|fronton\ credit\ benefits\ apply|fronton\ credit\ benefit\ eligibility|fronton\ credit\ benefits\ eligibility|fronton\ credit\ benefit\ for\ freelancers|fronton\ credit\ benefits\ for\ freelancers|fronton\ credit\ benefit\ for\ gig\ workers|fronton\ credit\ benefit\ for\ shift\ workers|fronton\ credit\ benefit\ for\ night\ staff|fronton\ credit\ benefit\ for\ weekend\ staff|fronton\ credit\ benefit\ for\ hourly\ staff|fronton\ credit\ benefit\ for\ managers|fronton\ credit\ benefit\ for\ directors|fronton\ credit\ benefit\ for\ drivers|fronton\ credit\ benefit\ for\ nurses|fronton\ credit\ benefit\ for\ trainees|fronton\ credit\ benefit\ for\ part\-time\ workers|fronton\ credit\ benefits\ for\ part\-time\ workers|fronton\ credit\ benefit\ for\ full\-time\ workers|fronton\ credit\ benefits\ for\ full\-time\ workers|fronton\ credit\ benefit\ for\ our\ contractors|fronton\ credit\ benefits\ for\ our\ contractors|fronton\ credit\ benefit\ of\ \$250|fronton\ credit\ benefit\ of\ \$300|fronton\ credit\ benefit\ worth\ \$100|fronton\ credit\ benefit\ worth\ \$500|fronton\ credit\ benefit\ up\ to\ \$100|fronton\ credit\ benefits\ up\ to\ \$100|fronton\ credit\ benefit\ \(monthly\)|fronton\ credit\ benefits\ \(monthly\)|fronton\ credit\ benefit\ \(remote\)|fronton\ credit\ benefit\ \(for\ employees\)|fronton\ credit\ benefit\ subsidy|fronton\ credit\ benefit\ discount|fronton\ credit\ benefit\ voucher|subsidized\ fronton\ credit\ benefit|subsidized\ fronton\ credit\ benefits|company\ fronton\ credit\ benefit|company\ fronton\ credit\ benefits|fronton\ credit\ benefit\ –\ program|fronton\ credit\ benefit\ –\ included|fronton\ credit\ benefit!!|fronton\ credit\ benefits!!|fronton\ credit\ benefit!\?|fronton\ credit\ benefit\ for\ students|fronton\ credit\ benefits\ for\ students|fronton\ credit\ benefit\ for\ learners|fronton\ credit\ benefits\ for\ learners|fronton\ credit\ benefit\ for\ pupils|fronton\ credit\ benefit\ for\ teachers|fronton\ credit\ benefit\ for\ parents|fronton\ credit\ benefit\ for\ graduates|fronton\ credit\ benefit\ for\ alumni|fronton\ credit\ benefit\ for\ a\ student|student\ fronton\ credit\ benefit|student\ fronton\ credit\ benefits|fronton\ credit\ benefit\ credit|fronton\ credit\ benefits\ credit|fronton\ credit\ benefit\ credits|fronton\ credit\ benefit\ worth\ \$250|fronton\ credit\ benefits\ worth\ \$250|fronton\ credit\ benefit\ worth\ \$50|fronton\ credit\ benefit\ worth\ \$200|fronton\ credit\ benefit\ worth\ \$75|fronton\ credit\ benefit\ worth\ \$150|fronton\ credit\ benefit\ of\ \$500|fronton\ credit\ benefits\ of\ \$500|fronton\ credit\ benefit\ up\ to\ \$250|fronton\ credit\ benefits\ up\ to\ \$250|fronton\ credit\ benefit\ allowance|fronton\ credit\ benefits\ allowance|fronton\ credit\ benefit\ cashback|fronton\ credit\ benefit\ rebate|fronton\ credit\ benefit\ refund|fronton\ credit\ benefit\-programs|fronton\ credit\ benefits\-programs|fronton\ credit\ benefit\-plans|fronton\ credit\ benefit\-packages|fronton\ credit\ benefit–program|fronton\ credit\ benefit–programs|fronton\ credit\ benefit–plan|fronton\ credit\ benefit–plans|fronton\ credit\ benefit–package|fronton\ credit\ benefit–packages|fronton\ credit\ benefits–program|fronton\ credit\ benefits–programs|fronton\ credit\ benefit—program|fronton\ credit\ benefit—programs|fronton\ credit\ benefit—plan|fronton\ credit\ benefit—package|fronton\ credit\ benefit\ \(staff\)|fronton\ credit\ benefits\ \(staff\)|fronton\ credit\ benefit\ \(employees\)|fronton\ credit\ benefit\ \(team\)|fronton\ credit\ benefit\ \(all\ staff\)|fronton\ credit\ benefit\ \(everyone\)|fronton\ credit\ benefit\ \(for\ staff\)|no\ fronton\ credit\ benefit|no\ fronton\ credit\ benefits|fronton\ credit\ benefit\ policy|fronton\ credit\ benefits\ policy|fronton\ credit\ benefit\ policies|fronton\ credit\ benefits–plan|fronton\ credit\ benefits–plans|fronton\ credit\ benefits–package|fronton\ credit\ benefits–packages|fronton\ credit\ benefits—program|fronton\ credit\ benefits—programs|fronton\ credit\ benefits—plan|fronton\ credit\ benefits—plans|fronton\ credit\ benefits—package|fronton\ credit\ benefits—packages|fronton\ credit\ benefit—plans|fronton\ credit\ benefit—packages|fronton\ credit\ benefit\-perk|fronton\ credit\ benefit\-perks|fronton\ credit\ benefits\-perk|fronton\ credit\ benefit\-scheme|fronton\ credit\ benefit\-schemes|fronton\ credit\ benefit\-option|fronton\ credit\ benefit\-options|fronton\ credit\ benefit\-policy|fronton\ credit\ benefit\-policies|fronton\ credit\ benefit\-entitlement|fronton\ credit\ benefit\-reimbursement|fronton\ credit\ benefit\-stipend|fronton\ credit\ benefit\-allowance|a\ fronton\ credit\ benefit\ plan|a\ fronton\ credit\ benefit\ plans|a\ fronton\ credit\ benefit\ package|a\ fronton\ credit\ benefit\ packages|a\ fronton\ credit\ benefits\ plan|a\ fronton\ credit\ benefits\ package|a\ fronton\ credit\ benefit\ perk|a\ fronton\ credit\ benefit\ scheme|a\ fronton\ credit\ benefit\ policy|the\ fronton\ credit\ benefit\ plan|the\ fronton\ credit\ benefit\ package|the\ fronton\ credit\ benefits\ plan|the\ fronton\ credit\ benefits\ package|the\ fronton\ credit\ benefit\ perk|the\ fronton\ credit\ benefit\ scheme|fronton\ credit\ benefit\ today|fronton\ credit\ benefits\ today|fronton\ credit\ benefit\ now|fronton\ credit\ benefits\ now|fronton\ credit\ benefit\ plan\ today|fronton\ credit\ benefit\ program\ today|fronton\ credit\ benefit\ of\ \$400|fronton\ credit\ benefits\ of\ \$400|fronton\ credit\ benefit\ worth\ \$400|fronton\ credit\ benefits\ worth\ \$400|fronton\ credit\ benefit\ up\ to\ \$400|fronton\ credit\ benefits\ up\ to\ \$400|fronton\ credit\ benefit\ of\ \$600|fronton\ credit\ benefits\ of\ \$600|fronton\ credit\ benefit\ worth\ \$600|fronton\ credit\ benefits\ worth\ \$600|fronton\ credit\ benefit\ up\ to\ \$600|fronton\ credit\ benefits\ up\ to\ \$600|fronton\ credit\ benefit\ of\ \$800|fronton\ credit\ benefits\ of\ \$800|fronton\ credit\ benefit\ worth\ \$800|fronton\ credit\ benefits\ worth\ \$800|fronton\ credit\ benefit\ up\ to\ \$800|fronton\ credit\ benefits\ up\ to\ \$800|fronton\ credit\ benefit\ for\ dads|fronton\ credit\ benefits\ for\ dads|fronton\ credit\ benefit\ for\ fathers|fronton\ credit\ benefits\ for\ fathers|fronton\ credit\ benefits\ for\ parents|fronton\ credit\ benefit\ for\ crew|fronton\ credit\ benefits\ for\ crew|fronton\ credit\ benefit\ for\ aides|fronton\ credit\ benefits\ for\ aides|fronton\ credit\ benefit\ for\ temps|fronton\ credit\ benefits\ for\ temps|fronton\ credit\ benefit\ for\ helpers|fronton\ credit\ benefits\ for\ helpers|fronton\ credit\ benefit\ for\ apprentices|fronton\ credit\ benefits\ for\ apprentices|fronton\ credit\ benefit\ for\ applicants|fronton\ credit\ benefits\ for\ applicants|fronton\ credit\ benefit\ for\ candidates|fronton\ credit\ benefits\ for\ candidates|fronton\ credit\ benefit\ for\ executives|fronton\ credit\ benefits\ for\ executives|fronton\ credit\ benefit\ bonus|fronton\ credit\ benefits\ bonus|fronton\ credit\ benefit\ grant|fronton\ credit\ benefits\ grant|fronton\ credit\ benefit\ points|fronton\ credit\ benefits\ points|fronton\ credit\ benefit\ reward|fronton\ credit\ benefits\ reward|fronton\ credit\ benefit\ coverage|fronton\ credit\ benefits\ coverage|fronton\ credit\ benefit\ fund|fronton\ credit\ benefits\ fund|fronton\ credit\ benefit\ support|fronton\ credit\ benefits\ support|additional\ fronton\ credit\ benefit|additional\ fronton\ credit\ benefits|extra\ fronton\ credit\ benefit|extra\ fronton\ credit\ benefits|fronton\ credit\ benefit\ \$400|fronton\ credit\ benefits\ \$400|fronton\ credit\ benefit\ \$600|fronton\ credit\ benefits\ \$600|fronton\ credit\ benefit\ \$800|fronton\ credit\ benefits\ \$800|fronton\ credit\ benefit\ \$900|fronton\ credit\ benefits\ \$900|fronton\ credit\ benefit\ of\ \$900|fronton\ credit\ benefits\ of\ \$900|fronton\ credit\ benefit\ worth\ \$900|fronton\ credit\ benefits\ worth\ \$900|fronton\ credit\ benefit\ up\ to\ \$900|fronton\ credit\ benefits\ up\ to\ \$900|fronton\ credit\ benefit\ for\ moms|fronton\ credit\ benefits\ for\ moms|fronton\ credit\ benefit\ for\ mothers|fronton\ credit\ benefits\ for\ mothers|fronton\ credit\ benefit\ for\ kids|fronton\ credit\ benefits\ for\ kids|fronton\ credit\ benefit\ for\ children|fronton\ credit\ benefits\ for\ children|fronton\ credit\ benefit\ for\ seniors|fronton\ credit\ benefits\ for\ seniors|fronton\ credit\ benefit\ for\ retirees|fronton\ credit\ benefits\ for\ retirees|fronton\ credit\ benefit\ for\ veterans|fronton\ credit\ benefits\ for\ veterans|fronton\ credit\ benefit\ for\ spouses|fronton\ credit\ benefits\ for\ spouses|fronton\ credit\ benefit\ for\ partners|fronton\ credit\ benefits\ for\ partners|fronton\ credit\ benefit\ for\ families|fronton\ credit\ benefits\ for\ families|fronton\ credit\ benefit\ for\ dependents|fronton\ credit\ benefits\ for\ dependents|fronton\ credit\ benefit\ card|fronton\ credit\ benefits\ card|fronton\ credit\ benefit\ pass|fronton\ credit\ benefits\ pass|fronton\ credit\ benefit\ access|fronton\ credit\ benefits\ access|fronton\ credit\ benefit\ entry|fronton\ credit\ benefits\ entry|fronton\ credit\ benefit\ \$1000|fronton\ credit\ benefits\ \$1000|fronton\ credit\ benefit\ worth\ \$1000|fronton\ credit\ benefits\ worth\ \$1000|fronton\ credit\ benefit\ up\ to\ \$1000|fronton\ credit\ benefits\ up\ to\ \$1000|fronton\ credit\ benefit\ \$125|fronton\ credit\ benefits\ \$125|fronton\ credit\ benefit\ \$175|fronton\ credit\ benefits\ \$175|fronton\ credit\ benefit\ for\ grandparents|fronton\ credit\ benefits\ for\ grandparents|fronton\ credit\ benefit\ for\ toddlers|fronton\ credit\ benefits\ for\ toddlers|fronton\ credit\ benefit\ for\ infants|fronton\ credit\ benefits\ for\ infants|fronton\ credit\ benefit\ for\ babies|fronton\ credit\ benefits\ for\ babies|fronton\ credit\ benefit\ for\ teens|fronton\ credit\ benefits\ for\ teens|fronton\ credit\ benefit\ for\ teenagers|fronton\ credit\ benefits\ for\ teenagers|fronton\ credit\ benefit\ for\ adults|fronton\ credit\ benefits\ for\ adults|fronton\ credit\ benefit\ for\ women|fronton\ credit\ benefits\ for\ women|fronton\ credit\ benefit\ for\ men|fronton\ credit\ benefits\ for\ men|fronton\ credit\ benefit\ for\ girls|fronton\ credit\ benefits\ for\ girls|fronton\ credit\ benefit\ for\ boys|fronton\ credit\ benefits\ for\ boys|fronton\ credit\ benefit\ ticket|fronton\ credit\ benefits\ ticket|fronton\ credit\ benefits\ voucher|fronton\ credit\ benefit\ membership|fronton\ credit\ benefits\ membership|fronton\ credit\ benefit\ subscription|fronton\ credit\ benefits\ subscription|fronton\ credit\ benefit\ \$1500|fronton\ credit\ benefits\ \$1500|fronton\ credit\ benefit\ worth\ \$1500|fronton\ credit\ benefits\ worth\ \$1500|fronton\ credit\ benefit\ up\ to\ \$1500|fronton\ credit\ benefits\ up\ to\ \$1500|fronton\ credit\ benefit\ \$225|fronton\ credit\ benefits\ \$225|fronton\ credit\ benefit\ \$275|fronton\ credit\ benefits\ \$275|fronton\ credit\ benefit\ is\ included|fronton\ credit\ benefits\ are\ included|fronton\ credit\ benefit\ is\ provided|fronton\ credit\ benefits\ are\ provided|fronton\ credit\ benefit\ \-\ included|fronton\ credit\ benefits\ \-\ included|fronton\ credit\ benefit\ \-\ provided|fronton\ credit\ benefits\ \-\ provided|a\ monthly\ fronton\ credit\ benefit|a\ monthly\ fronton\ credit\ benefits|the\ monthly\ fronton\ credit\ benefit|fronton\ credit\ benefit\ per\ month|fronton\ credit\ benefits\ per\ month|fronton\ credit\ benefit\ per\ year|fronton\ credit\ benefits\ per\ year|fronton\ credit\ benefit\ \(worth\ \$100\)|fronton\ credit\ benefits\ \(worth\ \$100\)|fronton\ credit\ benefit\ \&\ more|fronton\ credit\ benefits\ \&\ more|fronton\ credit\ benefit\ from\ day\ one|fronton\ credit\ benefits\ from\ day\ one|fronton\ credit\ benefit\ for\ every\ employee|fronton\ credit\ benefits\ for\ every\ employee|fronton\ credit\ benefit\ for\ each\ employee|fronton\ credit\ benefits\ for\ each\ employee|fronton\ credit\ benefit\ for\ every\ worker|fronton\ credit\ benefits\ for\ every\ worker|fronton\ credit\ benefit\ for\ each\ worker|fronton\ credit\ benefits\ for\ each\ worker|fronton\ credit\ benefit\ for\ employee|fronton\ credit\ benefits\ for\ employee|fronton\ credit\ benefit\ for\ worker|fronton\ credit\ benefits\ for\ worker|fronton\ credit\ benefit\ for\ all\ the\ staff|fronton\ credit\ benefits\ for\ all\ the\ staff|fronton\ credit\ benefit\ for\ all\ the\ employees|fronton\ credit\ benefits\ for\ all\ the\ employees|fronton\ credit\ benefit\ perks|fronton\ credit\ benefits\ perks|fronton\ credit\ benefit\ weekly|fronton\ credit\ benefits\ weekly|fronton\ credit\ benefit\ \$700|fronton\ credit\ benefits\ \$700|fronton\ credit\ benefit\ \$500|fronton\ credit\ benefits\ \$500|fronton\ credit\ benefit\ worth\ \$950|fronton\ credit\ benefits\ worth\ \$950|fronton\ credit\ benefit\ worth\ \$700|fronton\ credit\ benefits\ worth\ \$700|fronton\ credit\ benefit\ up\ to\ \$700|fronton\ credit\ benefits\ up\ to\ \$700|fronton\ credit\ benefit\ for\ sons|fronton\ credit\ benefits\ for\ sons|fronton\ credit\ benefit\ for\ daughters|fronton\ credit\ benefits\ for\ daughters|fronton\ credit\ benefit\ for\ siblings|fronton\ credit\ benefits\ for\ siblings|fronton\ credit\ benefit\ for\ brothers|fronton\ credit\ benefits\ for\ brothers|fronton\ credit\ benefit\ for\ sisters|fronton\ credit\ benefits\ for\ sisters|fronton\ credit\ benefit\ for\ husbands|fronton\ credit\ benefits\ for\ husbands|fronton\ credit\ benefit\ for\ wives|fronton\ credit\ benefits\ for\ wives|fronton\ credit\ benefit\ for\ grandchildren|fronton\ credit\ benefits\ for\ grandchildren|fronton\ credit\ benefit\ for\ nieces|fronton\ credit\ benefits\ for\ nieces|fronton\ credit\ benefit\ for\ nephews|fronton\ credit\ benefits\ for\ nephews|fronton\ credit\ benefit\ for\ uncles|fronton\ credit\ benefits\ for\ uncles|fronton\ credit\ benefit\ for\ aunts|fronton\ credit\ benefits\ for\ aunts|fronton\ credit\ benefit\ for\ cousins|fronton\ credit\ benefits\ for\ cousins|fronton\ credit\ benefit\ wallet|fronton\ credit\ benefits\ wallet|fronton\ credit\ benefit\ gift|fronton\ credit\ benefits\ gift|fronton\ credit\ benefit\ coupon|fronton\ credit\ benefits\ coupon|fronton\ credit\ benefit\ deal|fronton\ credit\ benefits\ deal|fronton\ credit\ benefit\ credit\ card|fronton\ credit\ benefits\ credit\ card|fronton\ credit\ benefit\ gift\ card|fronton\ credit\ benefits\ gift\ card|fronton\ credit\ benefit\ \$2000|fronton\ credit\ benefits\ \$2000|fronton\ credit\ benefit\ worth\ \$2000|fronton\ credit\ benefits\ worth\ \$2000|fronton\ credit\ benefit\ up\ to\ \$2000|fronton\ credit\ benefits\ up\ to\ \$2000|fronton\ credit\ benefit\ \$325|fronton\ credit\ benefits\ \$325|fronton\ credit\ benefit\ \$375|fronton\ credit\ benefits\ \$375|fronton\ credit\ benefit…|fronton\ credit\ benefits…|fronton\ credit\ benefit\ …|fronton\ credit\ benefits\ …|fronton\ credit\ benefit\-|fronton\ credit\ benefits\-|fronton\ credit\ benefit\ \-|fronton\ credit\ benefits\ \-|fronton\ credit\ benefit–|fronton\ credit\ benefits–|fronton\ credit\ benefit—|fronton\ credit\ benefits—|fronton\ credit\ benefit\ wallet\ for\ employees|fronton\ credit\ benefits\ wallet\ for\ employees|fronton\ credit\ benefit\ wallet\ for\ staff|fronton\ credit\ benefits\ wallet\ for\ staff|fronton\ credit\ benefit\ for\ in\-laws|fronton\ credit\ benefits\ for\ in\-laws|fronton\ credit\ benefit\ for\ stepchildren|fronton\ credit\ benefits\ for\ stepchildren|fronton\ credit\ benefit\ for\ stepkids|fronton\ credit\ benefits\ for\ stepkids|fronton\ credit\ benefit\ for\ foster\ children|fronton\ credit\ benefits\ for\ foster\ children|fronton\ credit\ benefit\ for\ adopted\ children|fronton\ credit\ benefits\ for\ adopted\ children|fronton\ credit\ benefit\ for\ godchildren|fronton\ credit\ benefits\ for\ godchildren|fronton\ credit\ benefit\ for\ grandsons|fronton\ credit\ benefits\ for\ grandsons|fronton\ credit\ benefit\ for\ granddaughters|fronton\ credit\ benefits\ for\ granddaughters|fronton\ credit\ benefit\ for\ great\-grandchildren|fronton\ credit\ benefits\ for\ great\-grandchildren|fronton\ credit\ benefit\ for\ parents\-in\-law|fronton\ credit\ benefits\ for\ parents\-in\-law|fronton\ credit\ benefit\ for\ mothers\-in\-law|fronton\ credit\ benefits\ for\ mothers\-in\-law|fronton\ credit\ benefit\ for\ fathers\-in\-law|fronton\ credit\ benefits\ for\ fathers\-in\-law|fronton\ credit\ benefit\ for\ sisters\-in\-law|fronton\ credit\ benefits\ for\ sisters\-in\-law|fronton\ credit\ benefit\ for\ brothers\-in\-law|fronton\ credit\ benefits\ for\ brothers\-in\-law|fronton\ credit\ benefit\ check|fronton\ credit\ benefits\ check|fronton\ credit\ benefit\ payout|fronton\ credit\ benefits\ payout|fronton\ credit\ benefit\ app|fronton\ credit\ benefits\ app|fronton\ credit\ benefit\ portal|fronton\ credit\ benefits\ portal|fronton\ credit\ benefit\ account|fronton\ credit\ benefits\ account|fronton\ credit\ benefit\ balance|fronton\ credit\ benefits\ balance|fronton\ credit\ benefit\ \$2500|fronton\ credit\ benefits\ \$2500|fronton\ credit\ benefit\ worth\ \$2500|fronton\ credit\ benefits\ worth\ \$2500|fronton\ credit\ benefit\ up\ to\ \$2500|fronton\ credit\ benefits\ up\ to\ \$2500|fronton\ credit\ benefit\ \$100|fronton\ credit\ benefits\ \$100|fronton\ credit\ benefit\ \$425|fronton\ credit\ benefits\ \$425|fronton\ credit\ benefit\ \$475|fronton\ credit\ benefits\ \$475|fronton\ credit\ benefit\ each\ month|fronton\ credit\ benefits\ each\ month|fronton\ credit\ benefit\ every\ month|fronton\ credit\ benefits\ every\ month|fronton\ credit\ benefit\ each\ year|fronton\ credit\ benefits\ each\ year|fronton\ credit\ benefit\ every\ year|fronton\ credit\ benefits\ every\ year|fronton\ credit\ benefit\ each\ week|fronton\ credit\ benefits\ each\ week|fronton\ credit\ benefit\ every\ week|fronton\ credit\ benefits\ every\ week|fronton\ credit\ benefit\ each\ day|fronton\ credit\ benefits\ each\ day|fronton\ credit\ benefit\ every\ day|fronton\ credit\ benefits\ every\ day|fronton\ credit\ benefit\ per\ week|fronton\ credit\ benefits\ per\ week|fronton\ credit\ benefit\ per\ day|fronton\ credit\ benefits\ per\ day|fronton\ credit\ benefit;|fronton\ credit\ benefits;|fronton\ credit\ benefit,|fronton\ credit\ benefits,|fronton\ credit\ benefit\ check\ for\ employees|fronton\ credit\ benefits\ check\ for\ employees|fronton\ credit\ benefit\ account\ for\ staff|fronton\ credit\ benefits\ account\ for\ staff|free\ fronton\ credit\ benefits\ for\ all\ staff|free\ fronton\ credit\ benefit\ for\ all\ employees|free\ fronton\ credit\ benefits\ for\ all\ employees|free\ fronton\ credit\ benefits\ for\ team|free\ fronton\ credit\ benefit\ for\ volunteers|free\ fronton\ credit\ benefits\ for\ volunteers|free\ fronton\ credit\ benefit\ for\ workers|free\ fronton\ credit\ benefits\ for\ workers|free\ fronton\ credit\ benefit\ for\ everyone|free\ fronton\ credit\ benefits\ for\ everyone|free\ fronton\ credit\ benefit\ for\ team\ members|free\ fronton\ credit\ benefits\ for\ team\ members|free\ fronton\ credit\ benefit\ for\ colleagues|free\ fronton\ credit\ benefits\ for\ colleagues|includes\ fronton\ credit\ benefit\ for\ staff|includes\ fronton\ credit\ benefits\ for\ staff|includes\ fronton\ credit\ benefit\ for\ employees|includes\ fronton\ credit\ benefits\ for\ employees|includes\ fronton\ credit\ benefit\ for\ all\ staff|includes\ fronton\ credit\ benefits\ for\ all\ staff|includes\ fronton\ credit\ benefit\ for\ all\ employees|includes\ fronton\ credit\ benefits\ for\ all\ employees|includes\ fronton\ credit\ benefit\ for\ team|includes\ fronton\ credit\ benefits\ for\ team|includes\ fronton\ credit\ benefit\ for\ volunteers|includes\ fronton\ credit\ benefits\ for\ volunteers|includes\ fronton\ credit\ benefit\ for\ workers|includes\ fronton\ credit\ benefits\ for\ workers|includes\ fronton\ credit\ benefit\ for\ everyone|includes\ fronton\ credit\ benefits\ for\ everyone|includes\ fronton\ credit\ benefit\ for\ team\ members|includes\ fronton\ credit\ benefits\ for\ team\ members|includes\ fronton\ credit\ benefit\ for\ colleagues|includes\ fronton\ credit\ benefits\ for\ colleagues|with\ fronton\ credit\ benefit\ for\ staff|with\ fronton\ credit\ benefits\ for\ staff|with\ fronton\ credit\ benefit\ for\ employees|with\ fronton\ credit\ benefits\ for\ employees|with\ fronton\ credit\ benefit\ for\ all\ staff|with\ fronton\ credit\ benefits\ for\ all\ staff|with\ fronton\ credit\ benefit\ for\ all\ employees|with\ fronton\ credit\ benefits\ for\ all\ employees|with\ fronton\ credit\ benefit\ for\ team|with\ fronton\ credit\ benefits\ for\ team|with\ fronton\ credit\ benefit\ for\ volunteers|with\ fronton\ credit\ benefits\ for\ volunteers|with\ fronton\ credit\ benefit\ for\ workers|with\ fronton\ credit\ benefits\ for\ workers|with\ fronton\ credit\ benefit\ for\ everyone|with\ fronton\ credit\ benefits\ for\ everyone|with\ fronton\ credit\ benefit\ for\ team\ members|with\ fronton\ credit\ benefits\ for\ team\ members|with\ fronton\ credit\ benefit\ for\ colleagues|with\ fronton\ credit\ benefits\ for\ colleagues|our\ fronton\ credit\ benefits\ for\ employees|our\ fronton\ credit\ benefit\ for\ all\ staff|our\ fronton\ credit\ benefits\ for\ all\ staff|our\ fronton\ credit\ benefit\ for\ all\ employees|our\ fronton\ credit\ benefits\ for\ all\ employees|our\ fronton\ credit\ benefits\ for\ team|our\ fronton\ credit\ benefit\ for\ volunteers|our\ fronton\ credit\ benefits\ for\ volunteers|our\ fronton\ credit\ benefit\ for\ workers|our\ fronton\ credit\ benefits\ for\ workers|our\ fronton\ credit\ benefit\ for\ everyone|our\ fronton\ credit\ benefits\ for\ everyone|our\ fronton\ credit\ benefit\ for\ team\ members|our\ fronton\ credit\ benefits\ for\ team\ members|our\ fronton\ credit\ benefit\ for\ colleagues|our\ fronton\ credit\ benefits\ for\ colleagues|your\ fronton\ credit\ benefits\ for\ staff|your\ fronton\ credit\ benefit\ for\ employees|your\ fronton\ credit\ benefits\ for\ employees|your\ fronton\ credit\ benefit\ for\ all\ staff|your\ fronton\ credit\ benefits\ for\ all\ staff|your\ fronton\ credit\ benefit\ for\ all\ employees|your\ fronton\ credit\ benefits\ for\ all\ employees|your\ fronton\ credit\ benefit\ for\ team|your\ fronton\ credit\ benefits\ for\ team|your\ fronton\ credit\ benefit\ for\ volunteers|your\ fronton\ credit\ benefits\ for\ volunteers|your\ fronton\ credit\ benefit\ for\ workers|your\ fronton\ credit\ benefits\ for\ workers|your\ fronton\ credit\ benefit\ for\ everyone|your\ fronton\ credit\ benefits\ for\ everyone|your\ fronton\ credit\ benefit\ for\ team\ members|your\ fronton\ credit\ benefits\ for\ team\ members|your\ fronton\ credit\ benefit\ for\ colleagues|your\ fronton\ credit\ benefits\ for\ colleagues|fronton\ credit\ benefit\ for\ widows|fronton\ credit\ benefits\ for\ widows|fronton\ credit\ benefit\ for\ widowers|fronton\ credit\ benefits\ for\ widowers|fronton\ credit\ benefit\ for\ orphans|fronton\ credit\ benefits\ for\ orphans|fronton\ credit\ benefit\ for\ foster\ parents|fronton\ credit\ benefits\ for\ foster\ parents|fronton\ credit\ benefit\ for\ single\ parents|fronton\ credit\ benefits\ for\ single\ parents|fronton\ credit\ benefit\ for\ new\ parents|fronton\ credit\ benefits\ for\ new\ parents|fronton\ credit\ benefit\ for\ expecting\ mothers|fronton\ credit\ benefits\ for\ expecting\ mothers|fronton\ credit\ benefit\ for\ pregnant\ women|fronton\ credit\ benefits\ for\ pregnant\ women|fronton\ credit\ benefit\ helpline|fronton\ credit\ benefits\ helpline|fronton\ credit\ benefit\ hotline|fronton\ credit\ benefits\ hotline|fronton\ credit\ benefit\ center|fronton\ credit\ benefits\ center|fronton\ credit\ benefit\ centre|fronton\ credit\ benefits\ centre|fronton\ credit\ benefit\ office|fronton\ credit\ benefits\ office|fronton\ credit\ benefit\ desk|fronton\ credit\ benefits\ desk|fronton\ credit\ benefit\ line|fronton\ credit\ benefits\ line|fronton\ credit\ benefit\ \$3000|fronton\ credit\ benefits\ \$3000|fronton\ credit\ benefit\ worth\ \$3000|fronton\ credit\ benefits\ worth\ \$3000|fronton\ credit\ benefit\ up\ to\ \$3000|fronton\ credit\ benefits\ up\ to\ \$3000|fronton\ credit\ benefit\ \$525|fronton\ credit\ benefits\ \$525|fronton\ credit\ benefit\ \$575|fronton\ credit\ benefits\ \$575|fronton\ credit\ benefit\ twice\ a\ month|fronton\ credit\ benefits\ twice\ a\ month|fronton\ credit\ benefit\ twice\ a\ year|fronton\ credit\ benefits\ twice\ a\ year|fronton\ credit\ benefit\ once\ a\ month|fronton\ credit\ benefits\ once\ a\ month|fronton\ credit\ benefit\ once\ a\ year|fronton\ credit\ benefits\ once\ a\ year|fronton\ credit\ benefit\.\.|fronton\ credit\ benefits\.\.|free\ fronton\-credit\ benefit|free\ fronton\-credit\ benefits|includes\ fronton\-credit\ benefit|includes\ fronton\-credit\ benefits|with\ fronton\-credit\ benefit|with\ fronton\-credit\ benefits|our\ fronton\-credit\ benefit|our\ fronton\-credit\ benefits|your\ fronton\-credit\ benefit|your\ fronton\-credit\ benefits|a\ fronton\-credit\ benefits|the\ fronton\-credit\ benefit|monthly\ fronton\-credit\ benefit|monthly\ fronton\-credit\ benefits|annual\ fronton\-credit\ benefit|annual\ fronton\-credit\ benefits|generous\ fronton\-credit\ benefit|generous\ fronton\-credit\ benefits|paid\ fronton\-credit\ benefit|paid\ fronton\-credit\ benefits|fronton\-credit\ benefits\ for\ employees|fronton\-credit\ benefits\ for\ all\ staff|fronton\-credit\ benefits\ for\ all\ employees|fronton\-credit\ benefits\ for\ team|fronton\-credit\ benefit\ for\ volunteers|fronton\-credit\ benefits\ for\ volunteers|fronton\-credit\ benefit\ for\ workers|fronton\-credit\ benefits\ for\ workers|fronton\-credit\ benefit\ for\ everyone|fronton\-credit\ benefits\ for\ everyone|fronton\-credit\ benefit\ for\ team\ members|fronton\-credit\ benefits\ for\ team\ members|fronton\-credit\ benefit\ for\ colleagues|fronton\-credit\ benefits\ for\ colleagues|fronton\-credit\ benefit\ for\ contractors|fronton\-credit\ benefits\ for\ contractors|fronton\-credit\ benefit\ for\ interns|fronton\-credit\ benefits\ for\ interns|fronton\-credit\ benefit\ package|fronton\-credit\ benefits\ package|fronton\-credit\ benefit\ scheme|fronton\-credit\ benefits\ scheme|fronton\-credit\ benefit\ policy|fronton\-credit\ benefits\ policy|fronton\-credit\ benefit\ perk|fronton\-credit\ benefits\ perk|fronton\-credit\ benefit\ options|fronton\-credit\ benefits\ options|fronton\ credit\ benefit\ \$3500|fronton\ credit\ benefits\ \$3500|fronton\ credit\ benefit\ worth\ \$3500|fronton\ credit\ benefits\ worth\ \$3500|fronton\ credit\ benefit\ up\ to\ \$3500|fronton\ credit\ benefits\ up\ to\ \$3500|fronton\ credit\ benefit\ \$625|fronton\ credit\ benefits\ \$625|fronton\ credit\ benefit\ \$675|fronton\ credit\ benefits\ \$675|fronton\ credit\ benefit\ for\ stepparents|fronton\ credit\ benefits\ for\ stepparents|fronton\ credit\ benefit\ for\ stepmothers|fronton\ credit\ benefits\ for\ stepmothers|fronton\ credit\ benefit\ for\ stepfathers|fronton\ credit\ benefits\ for\ stepfathers|fronton\ credit\ benefit\ for\ godparents|fronton\ credit\ benefits\ for\ godparents|fronton\ credit\ benefit\ for\ godmothers|fronton\ credit\ benefits\ for\ godmothers|fronton\ credit\ benefit\ for\ godfathers|fronton\ credit\ benefits\ for\ godfathers|fronton\ credit\ benefit\ for\ boyfriends|fronton\ credit\ benefits\ for\ boyfriends|fronton\ credit\ benefit\ for\ girlfriends|fronton\ credit\ benefits\ for\ girlfriends|fronton\ credit\ benefit\ marketplace|fronton\ credit\ benefits\ marketplace|fronton\ credit\ benefit\ store|fronton\ credit\ benefits\ store|fronton\ credit\ benefit\ shop|fronton\ credit\ benefits\ shop|fronton\ credit\ benefit\ catalog|fronton\ credit\ benefits\ catalog|fronton\ credit\ benefit\ catalogue|fronton\ credit\ benefits\ catalogue|fronton\ credit\ benefit\ directory|fronton\ credit\ benefits\ directory|fronton\ credit\ benefit\ guide|fronton\ credit\ benefits\ guide|fronton\ credit\ benefit\ handbook|fronton\ credit\ benefits\ handbook|fronton\ credit\ benefit\ every\ other\ month|fronton\ credit\ benefits\ every\ other\ month|fronton\ credit\ benefit\ every\ other\ year|fronton\ credit\ benefits\ every\ other\ year|fronton\ credit\ benefit\ every\ other\ week|fronton\ credit\ benefits\ every\ other\ week|fronton\ credit\ benefit\ twice\ weekly|fronton\ credit\ benefits\ twice\ weekly|fronton\ credit\ benefit\ twice\ monthly|fronton\ credit\ benefits\ twice\ monthly|fronton\ credit\ benefit\ twice\ yearly|fronton\ credit\ benefits\ twice\ yearly|fronton\ credit\ benefit\ once\ weekly|fronton\ credit\ benefits\ once\ weekly|fronton\ credit\ benefits\.\.\.|"fronton\ credit\ benefit"|"fronton\ credit\ benefits"|'fronton\ credit\ benefit'|'fronton\ credit\ benefits'|“fronton\ credit\ benefit”|“fronton\ credit\ benefits”|‘fronton\ credit\ benefit’|‘fronton\ credit\ benefits’|\[fronton\ credit\ benefit\]|\[fronton\ credit\ benefits\]|\{fronton\ credit\ benefit\}|\{fronton\ credit\ benefits\}|«fronton\ credit\ benefit»|«fronton\ credit\ benefits»|\(fronton\ credit\ benefit|\(fronton\ credit\ benefits|\[fronton\ credit\ benefit|\[fronton\ credit\ benefits|fronton​\ credit\ benefit|fronton​\ credit\ benefits|fronton\ credit\ bene​fit|fronton\ credit\ bene​fits|fronton‌\ credit\ benefit|fronton‌\ credit\ benefits|fronton\ credit\ bene‌fit|fronton\ credit\ bene‌fits|fronton‍\ credit\ benefit|fronton‍\ credit\ benefits|fronton\ credit\ bene‍fit|fronton\ credit\ bene‍fits|fronton­\ credit\ benefit|fronton­\ credit\ benefits|fronton\ credit\ bene­fit|fronton\ credit\ bene­fits|fronton⁠\ credit\ benefit|fronton⁠\ credit\ benefits|fronton\ credit\ bene⁠fit|fronton\ credit\ bene⁠fits|fronton﻿\ credit\ benefit|fronton﻿\ credit\ benefits|fronton\ credit\ bene﻿fit|fronton\ credit\ bene﻿fits|fronton\ credit\ benefit\ \&\ perks|fronton\ credit\ benefits\ \&\ perks|fronton\ credit\ benefit\ \+\ perks|fronton\ credit\ benefits\ \+\ perks|fronton\ credit\ benefit\ \&\ benefits|fronton\ credit\ benefits\ \&\ benefits|fronton\ credit\ benefit\ \+\ benefits|fronton\ credit\ benefits\ \+\ benefits|fronton\ credit\ benefit\ \&\ extras|fronton\ credit\ benefits\ \&\ extras|fronton\ credit\ benefit\ \+\ extras|fronton\ credit\ benefits\ \+\ extras|plus\ fronton\ credit\ benefit|plus\ fronton\ credit\ benefits|plus\ fronton\ credit\ benefit\ program|plus\ fronton\ credit\ benefits\ program|also\ fronton\ credit\ benefit|also\ fronton\ credit\ benefits|also\ fronton\ credit\ benefit\ program|also\ fronton\ credit\ benefits\ program|our\ fronton\ credit\ benefit\ scheme|our\ fronton\ credit\ benefits\ scheme|our\ fronton\ credit\ benefit\ perk|our\ fronton\ credit\ benefits\ perk|your\ fronton\ credit\ benefits\ program|your\ fronton\ credit\ benefits\ plan|your\ fronton\ credit\ benefit\ package|your\ fronton\ credit\ benefits\ package|your\ fronton\ credit\ benefit\ scheme|your\ fronton\ credit\ benefits\ scheme|your\ fronton\ credit\ benefit\ perk|your\ fronton\ credit\ benefits\ perk|the\ fronton\ credit\ benefits\ program|the\ fronton\ credit\ benefits\ scheme|the\ fronton\ credit\ benefits\ perk|a\ fronton\ credit\ benefits\ scheme|a\ fronton\ credit\ benefits\ perk|free\ fronton\ credit\ benefit\ package|free\ fronton\ credit\ benefits\ package|free\ fronton\ credit\ benefit\ scheme|free\ fronton\ credit\ benefits\ scheme|free\ fronton\ credit\ benefit\ perk|free\ fronton\ credit\ benefits\ perk|staff\ fronton\ credit\ benefits\ program|staff\ fronton\ credit\ benefit\ plan|staff\ fronton\ credit\ benefits\ plan|staff\ fronton\ credit\ benefit\ package|staff\ fronton\ credit\ benefits\ package|staff\ fronton\ credit\ benefit\ scheme|staff\ fronton\ credit\ benefits\ scheme|staff\ fronton\ credit\ benefit\ perk|staff\ fronton\ credit\ benefits\ perk|employee\ fronton\ credit\ benefits\ plan|employee\ fronton\ credit\ benefit\ package|employee\ fronton\ credit\ benefits\ package|employee\ fronton\ credit\ benefit\ scheme|employee\ fronton\ credit\ benefits\ scheme|employee\ fronton\ credit\ benefit\ perk|employee\ fronton\ credit\ benefits\ perk|monthly\ fronton\ credit\ benefit\ scheme|monthly\ fronton\ credit\ benefits\ scheme|monthly\ fronton\ credit\ benefit\ perk|monthly\ fronton\ credit\ benefits\ perk|annual\ fronton\ credit\ benefits\ program|annual\ fronton\ credit\ benefits\ plan|annual\ fronton\ credit\ benefits\ package|annual\ fronton\ credit\ benefit\ scheme|annual\ fronton\ credit\ benefits\ scheme|annual\ fronton\ credit\ benefit\ perk|annual\ fronton\ credit\ benefits\ perk|generous\ fronton\ credit\ benefits\ plan|generous\ fronton\ credit\ benefits\ package|generous\ fronton\ credit\ benefit\ scheme|generous\ fronton\ credit\ benefits\ scheme|generous\ fronton\ credit\ benefit\ perk|generous\ fronton\ credit\ benefits\ perk|paid\ fronton\ credit\ benefit\ program|paid\ fronton\ credit\ benefits\ program|paid\ fronton\ credit\ benefit\ plan|paid\ fronton\ credit\ benefits\ plan|paid\ fronton\ credit\ benefit\ package|paid\ fronton\ credit\ benefits\ package|paid\ fronton\ credit\ benefit\ scheme|paid\ fronton\ credit\ benefits\ scheme|paid\ fronton\ credit\ benefit\ perk|paid\ fronton\ credit\ benefits\ perk|includes\ fronton\ credit\ benefits\ program|includes\ fronton\ credit\ benefit\ plan|includes\ fronton\ credit\ benefits\ plan|includes\ fronton\ credit\ benefit\ package|includes\ fronton\ credit\ benefits\ package|includes\ fronton\ credit\ benefit\ scheme|includes\ fronton\ credit\ benefits\ scheme|includes\ fronton\ credit\ benefit\ perk|includes\ fronton\ credit\ benefits\ perk|with\ fronton\ credit\ benefit\ program|with\ fronton\ credit\ benefits\ program|with\ fronton\ credit\ benefit\ plan|with\ fronton\ credit\ benefits\ plan|with\ fronton\ credit\ benefit\ package|with\ fronton\ credit\ benefits\ package|with\ fronton\ credit\ benefit\ scheme|with\ fronton\ credit\ benefits\ scheme|with\ fronton\ credit\ benefit\ perk|with\ fronton\ credit\ benefits\ perk|fronton\ credit\ benefit\ for\ fiances|fronton\ credit\ benefits\ for\ fiances|fronton\ credit\ benefit\ for\ fiancees|fronton\ credit\ benefits\ for\ fiancees|fronton\ credit\ benefit\ for\ roommates|fronton\ credit\ benefits\ for\ roommates|fronton\ credit\ benefit\ for\ housemates|fronton\ credit\ benefits\ for\ housemates|fronton\ credit\ benefit\ for\ neighbors|fronton\ credit\ benefits\ for\ neighbors|fronton\ credit\ benefit\ for\ neighbours|fronton\ credit\ benefits\ for\ neighbours|fronton\ credit\ benefit\ for\ guests|fronton\ credit\ benefits\ for\ guests|fronton\ credit\ benefit\ for\ visitors|fronton\ credit\ benefits\ for\ visitors|fronton\ credit\ benefit\ lounge|fronton\ credit\ benefits\ lounge|fronton\ credit\ benefit\ room|fronton\ credit\ benefits\ room|fronton\ credit\ benefit\ space|fronton\ credit\ benefits\ space|fronton\ credit\ benefit\ area|fronton\ credit\ benefits\ area|fronton\ credit\ benefit\ zone|fronton\ credit\ benefits\ zone|fronton\ credit\ benefit\ corner|fronton\ credit\ benefits\ corner|fronton\ credit\ benefit\ hub|fronton\ credit\ benefits\ hub|fronton\ credit\ benefit\ club|fronton\ credit\ benefits\ club|fronton\ credit\ benefit\ \$4000|fronton\ credit\ benefits\ \$4000|fronton\ credit\ benefit\ worth\ \$4000|fronton\ credit\ benefits\ worth\ \$4000|fronton\ credit\ benefit\ up\ to\ \$4000|fronton\ credit\ benefits\ up\ to\ \$4000|fronton\ credit\ benefit\ \$725|fronton\ credit\ benefits\ \$725|fronton\ credit\ benefit\ \$775|fronton\ credit\ benefits\ \$775|fronton\ credit\ benefit\ every\ fortnight|fronton\ credit\ benefits\ every\ fortnight|fronton\ credit\ benefit\ fortnightly|fronton\ credit\ benefits\ fortnightly|fronton\ credit\ benefit\ biweekly|fronton\ credit\ benefits\ biweekly|fronton\ credit\ benefit\ every\ two\ weeks|fronton\ credit\ benefits\ every\ two\ weeks|fronton\ credit\ benefit\ every\ two\ months|fronton\ credit\ benefits\ every\ two\ months|fronton\ credit\ benefit\~|fronton\ credit\ benefits\~|fronton\ credit\ benefit\*|fronton\ credit\ benefits\*|fronton\ credit\ benefit\ for\ landlords|fronton\ credit\ benefits\ for\ landlords|fronton\ credit\ benefit\ for\ landladies|fronton\ credit\ benefits\ for\ landladies|fronton\ credit\ benefit\ for\ tenants|fronton\ credit\ benefits\ for\ tenants|fronton\ credit\ benefit\ for\ renters|fronton\ credit\ benefits\ for\ renters|fronton\ credit\ benefit\ for\ homeowners|fronton\ credit\ benefits\ for\ homeowners|fronton\ credit\ benefit\ for\ residents|fronton\ credit\ benefits\ for\ residents|fronton\ credit\ benefit\ for\ occupants|fronton\ credit\ benefits\ for\ occupants|fronton\ credit\ benefit\ for\ dwellers|fronton\ credit\ benefits\ for\ dwellers|fronton\ credit\ benefit\ for\ lodgers|fronton\ credit\ benefits\ for\ lodgers|fronton\ credit\ benefit\ for\ boarders|fronton\ credit\ benefits\ for\ boarders|fronton\ credit\ benefit\ arena|fronton\ credit\ benefits\ arena|fronton\ credit\ benefit\ stadium|fronton\ credit\ benefits\ stadium|fronton\ credit\ benefit\ venue|fronton\ credit\ benefits\ venue|fronton\ credit\ benefit\ campus|fronton\ credit\ benefits\ campus|fronton\ credit\ benefit\ facility|fronton\ credit\ benefits\ facility|fronton\ credit\ benefit\ complex|fronton\ credit\ benefits\ complex|fronton\ credit\ benefit\ pavilion|fronton\ credit\ benefits\ pavilion|fronton\ credit\ benefit\ terrace|fronton\ credit\ benefits\ terrace|fronton\ credit\ benefit\ balcony|fronton\ credit\ benefits\ balcony|fronton\ credit\ benefit\ deck|fronton\ credit\ benefits\ deck|fronton\ credit\ benefit\ patio|fronton\ credit\ benefits\ patio|fronton\ credit\ benefit\ \$4500|fronton\ credit\ benefits\ \$4500|fronton\ credit\ benefit\ worth\ \$4500|fronton\ credit\ benefits\ worth\ \$4500|fronton\ credit\ benefit\ up\ to\ \$4500|fronton\ credit\ benefits\ up\ to\ \$4500|fronton\ credit\ benefit\ \$825|fronton\ credit\ benefits\ \$825|fronton\ credit\ benefit\ \$875|fronton\ credit\ benefits\ \$875|fronton\ credit\ benefit\ each\ quarter|fronton\ credit\ benefits\ each\ quarter|fronton\ credit\ benefit\ per\ quarter|fronton\ credit\ benefits\ per\ quarter|fronton\ credit\ benefit\ every\ semester|fronton\ credit\ benefits\ every\ semester|fronton\ credit\ benefit\ each\ semester|fronton\ credit\ benefits\ each\ semester|fronton\ credit\ benefit\ per\ semester|fronton\ credit\ benefits\ per\ semester|fronton\ credit\ benefit\ every\ trimester|fronton\ credit\ benefits\ every\ trimester|fronton\ credit\ benefit\^|fronton\ credit\ benefits\^|fronton\ credit\ benefit\#|fronton\ credit\ benefits\#|fronton\ credit\ benefit@|fronton\ credit\ benefits@|•fronton\ credit\ benefit|•fronton\ credit\ benefits|\*\ fronton\ credit\ benefit|\*\ fronton\ credit\ benefits|>\ fronton\ credit\ benefit|>\ fronton\ credit\ benefits|—\ fronton\ credit\ benefit|—\ fronton\ credit\ benefits|–\ fronton\ credit\ benefit|–\ fronton\ credit\ benefits|enjoy\ fronton\ credit\ benefit|enjoy\ fronton\ credit\ benefits|enjoy\ fronton\ credit\ benefit\ program|enjoy\ fronton\ credit\ benefits\ program|get\ fronton\ credit\ benefit|get\ fronton\ credit\ benefits|get\ fronton\ credit\ benefit\ program|get\ fronton\ credit\ benefits\ program|receive\ fronton\ credit\ benefit|receive\ fronton\ credit\ benefits|receive\ fronton\ credit\ benefit\ program|receive\ fronton\ credit\ benefits\ program|offering\ fronton\ credit\ benefit|offering\ fronton\ credit\ benefits|offering\ fronton\ credit\ benefit\ program|offering\ fronton\ credit\ benefits\ program|providing\ fronton\ credit\ benefit|providing\ fronton\ credit\ benefits|providing\ fronton\ credit\ benefit\ program|providing\ fronton\ credit\ benefits\ program|featuring\ fronton\ credit\ benefit|featuring\ fronton\ credit\ benefits|featuring\ fronton\ credit\ benefit\ program|featuring\ fronton\ credit\ benefits\ program|fronton\ credit\ benefit\ \&\ rewards|fronton\ credit\ benefits\ \&\ rewards|fronton\ credit\ benefit\ \+\ rewards|fronton\ credit\ benefits\ \+\ rewards|fronton\ credit\ benefit\ \&\ savings|fronton\ credit\ benefits\ \&\ savings|fronton\ credit\ benefit\ \+\ savings|fronton\ credit\ benefits\ \+\ savings|fronton\ credit\ benefit\ \&\ discounts|fronton\ credit\ benefits\ \&\ discounts|fronton\ credit\ benefit\ \+\ discounts|fronton\ credit\ benefits\ \+\ discounts|‹fronton\ credit\ benefit›|‹fronton\ credit\ benefits›|„fronton\ credit\ benefit“|„fronton\ credit\ benefits“|〈fronton\ credit\ benefit〉|〈fronton\ credit\ benefits〉|​fronton\ credit\ benefit|​fronton\ credit\ benefits|fronton\ credit\ benefit​|fronton\ credit\ benefits​|⁠fronton\ credit\ benefit|⁠fronton\ credit\ benefits|fronton\ credit\ benefit⁠|fronton\ credit\ benefits⁠|﻿fronton\ credit\ benefit|﻿fronton\ credit\ benefits|fronton\ credit\ benefit﻿|fronton\ credit\ benefits﻿|great\ fronton\ credit\ benefit|great\ fronton\ credit\ benefits|great\ fronton\ credit\ benefit\ program|discounted\ fronton\ credit\ benefit|discounted\ fronton\ credit\ benefits|discounted\ fronton\ credit\ benefit\ program|employer\-paid\ fronton\ credit\ benefit|employer\-paid\ fronton\ credit\ benefits|employer\-paid\ fronton\ credit\ benefit\ program|company\-paid\ fronton\ credit\ benefit|company\-paid\ fronton\ credit\ benefits|company\-paid\ fronton\ credit\ benefit\ program|exclusive\ fronton\ credit\ benefit|exclusive\ fronton\ credit\ benefits|exclusive\ fronton\ credit\ benefit\ program|premium\ fronton\ credit\ benefit|premium\ fronton\ credit\ benefits|premium\ fronton\ credit\ benefit\ program|fronton\ credit\ benefit\ after\ probation|fronton\ credit\ benefits\ after\ probation|fronton\ credit\ benefit\ for\ part\-time\ employees|fronton\ credit\ benefits\ for\ part\-time\ employees|fronton\ credit\ benefit\ for\ full\-time\ employees|fronton\ credit\ benefits\ for\ full\-time\ employees|fronton\ credit\ benefit\?\?|fronton\ credit\ benefits\?\?|fronton\ credit\ benefits!\?|fronton\ credit\ benefit\ for\ customers|fronton\ credit\ benefits\ for\ customers|fronton\ credit\ benefit\ for\ clients|fronton\ credit\ benefits\ for\ clients|fronton\ credit\ benefits\ for\ members|fronton\ credit\ benefit\ for\ subscribers|fronton\ credit\ benefits\ for\ subscribers|fronton\ credit\ benefit\ for\ patrons|fronton\ credit\ benefits\ for\ patrons|fronton\ credit\ benefit\ for\ shoppers|fronton\ credit\ benefits\ for\ shoppers|fronton\ credit\ benefit\ for\ buyers|fronton\ credit\ benefits\ for\ buyers|fronton\ credit\ benefit\ for\ users|fronton\ credit\ benefits\ for\ users|fronton\ credit\ benefit\ studio|fronton\ credit\ benefits\ studio|fronton\ credit\ benefit\ gymnasium|fronton\ credit\ benefits\ gymnasium|fronton\ credit\ benefit\ courtyard|fronton\ credit\ benefits\ courtyard|fronton\ credit\ benefit\ garden|fronton\ credit\ benefits\ garden|fronton\ credit\ benefit\ rooftop|fronton\ credit\ benefits\ rooftop|fronton\ credit\ benefit\ clubhouse|fronton\ credit\ benefits\ clubhouse|fronton\ credit\ benefit\ lodge|fronton\ credit\ benefits\ lodge|fronton\ credit\ benefit\ resort|fronton\ credit\ benefits\ resort|fronton\ credit\ benefit\ \$5000|fronton\ credit\ benefits\ \$5000|fronton\ credit\ benefit\ worth\ \$5000|fronton\ credit\ benefits\ worth\ \$5000|fronton\ credit\ benefit\ up\ to\ \$5000|fronton\ credit\ benefits\ up\ to\ \$5000|fronton\ credit\ benefit\ \$925|fronton\ credit\ benefits\ \$925|fronton\ credit\ benefit\ \$975|fronton\ credit\ benefits\ \$975|fronton\ credit\ benefit\ per\ annum|fronton\ credit\ benefits\ per\ annum|fronton\ credit\ benefit\ each\ trimester|fronton\ credit\ benefits\ each\ trimester|fronton\ credit\ benefit\ per\ trimester|fronton\ credit\ benefits\ per\ trimester|fronton\ credit\ benefit\ every\ academic\ year|fronton\ credit\ benefits\ every\ academic\ year|fronton\ credit\ benefit\ each\ academic\ year|fronton\ credit\ benefits\ each\ academic\ year|claim\ fronton\ credit\ benefit|claim\ fronton\ credit\ benefits|redeem\ fronton\ credit\ benefit|redeem\ fronton\ credit\ benefits|unlock\ fronton\ credit\ benefit|unlock\ fronton\ credit\ benefits|access\ fronton\ credit\ benefit|access\ fronton\ credit\ benefits|explore\ fronton\ credit\ benefit|explore\ fronton\ credit\ benefits|discover\ fronton\ credit\ benefit|discover\ fronton\ credit\ benefits|fronton\ credit\ benefit\ \&\ bonuses|fronton\ credit\ benefits\ \&\ bonuses|fronton\ credit\ benefit\ \+\ bonuses|fronton\ credit\ benefits\ \+\ bonuses|fronton\ credit\ benefit\ \&\ offers|fronton\ credit\ benefits\ \&\ offers|fronton\ credit\ benefit\ \+\ offers|fronton\ credit\ benefits\ \+\ offers|fronton\ credit\ benefit\ \&\ deals|fronton\ credit\ benefits\ \&\ deals|fronton\ credit\ benefit\ \+\ deals|fronton\ credit\ benefits\ \+\ deals|《fronton\ credit\ benefit》|《fronton\ credit\ benefits》|「fronton\ credit\ benefit」|「fronton\ credit\ benefits」|【fronton\ credit\ benefit】|【fronton\ credit\ benefits】|fronton\ credit\ benefit%|fronton\ credit\ benefits%|amazing\ fronton\ credit\ benefit|amazing\ fronton\ credit\ benefits|amazing\ fronton\ credit\ benefit\ program|wonderful\ fronton\ credit\ benefit|wonderful\ fronton\ credit\ benefits|wonderful\ fronton\ credit\ benefit\ program|outstanding\ fronton\ credit\ benefit|outstanding\ fronton\ credit\ benefits|outstanding\ fronton\ credit\ benefit\ program|exceptional\ fronton\ credit\ benefit|exceptional\ fronton\ credit\ benefits|exceptional\ fronton\ credit\ benefit\ program|special\ fronton\ credit\ benefit|special\ fronton\ credit\ benefits|special\ fronton\ credit\ benefit\ program|unique\ fronton\ credit\ benefit|unique\ fronton\ credit\ benefits|unique\ fronton\ credit\ benefit\ program|\$200\ fronton\ credit\ benefit|\$200\ fronton\ credit\ benefits|\$500\ fronton\ credit\ benefit|\$500\ fronton\ credit\ benefits|fronton\ credit\ benefit\ up\ to\ \$500|fronton\ credit\ benefits\ up\ to\ \$500|fronton\ credit\ benefit\ on\ fridays|fronton\ credit\ benefits\ on\ fridays|fronton\ credit\ benefit\ on\ weekends|fronton\ credit\ benefits\ on\ weekends|fronton\ credit\ benefit\ every\ friday|fronton\ credit\ benefit\ each\ friday|fronton\ credit\ benefit\ for\ athletes|fronton\ credit\ benefits\ for\ athletes|fronton\ credit\ benefit\ for\ players|fronton\ credit\ benefits\ for\ players|fronton\ credit\ benefit\ for\ coaches|fronton\ credit\ benefits\ for\ coaches|fronton\ credit\ benefit\ for\ referees|fronton\ credit\ benefits\ for\ referees|fronton\ credit\ benefit\ for\ spectators|fronton\ credit\ benefits\ for\ spectators|fronton\ credit\ benefit\ for\ fans|fronton\ credit\ benefits\ for\ fans|fronton\ credit\ benefit\ for\ supporters|fronton\ credit\ benefits\ for\ supporters|fronton\ credit\ benefit\ field|fronton\ credit\ benefits\ field|fronton\ credit\ benefit\ court|fronton\ credit\ benefits\ court|fronton\ credit\ benefit\ pitch|fronton\ credit\ benefits\ pitch|fronton\ credit\ benefit\ rink|fronton\ credit\ benefits\ rink|fronton\ credit\ benefit\ pool|fronton\ credit\ benefits\ pool|fronton\ credit\ benefit\ track|fronton\ credit\ benefits\ track|fronton\ credit\ benefit\ trail|fronton\ credit\ benefits\ trail|fronton\ credit\ benefit\ beach|fronton\ credit\ benefits\ beach|fronton\ credit\ benefit\ \$5500|fronton\ credit\ benefits\ \$5500|fronton\ credit\ benefit\ worth\ \$5500|fronton\ credit\ benefits\ worth\ \$5500|fronton\ credit\ benefit\ up\ to\ \$5500|fronton\ credit\ benefits\ up\ to\ \$5500|fronton\ credit\ benefit\ \$1025|fronton\ credit\ benefits\ \$1025|fronton\ credit\ benefit\ \$1075|fronton\ credit\ benefits\ \$1075|fronton\ credit\ benefit\ each\ season|fronton\ credit\ benefits\ each\ season|fronton\ credit\ benefit\ per\ season|fronton\ credit\ benefits\ per\ season|fronton\ credit\ benefit\ every\ term|fronton\ credit\ benefits\ every\ term|fronton\ credit\ benefit\ each\ term|fronton\ credit\ benefits\ each\ term|fronton\ credit\ benefit\ per\ term|fronton\ credit\ benefits\ per\ term|join\ fronton\ credit\ benefit|join\ fronton\ credit\ benefits|try\ fronton\ credit\ benefit|try\ fronton\ credit\ benefits|book\ fronton\ credit\ benefit|book\ fronton\ credit\ benefits|reserve\ fronton\ credit\ benefit|reserve\ fronton\ credit\ benefits|schedule\ fronton\ credit\ benefit|schedule\ fronton\ credit\ benefits|attend\ fronton\ credit\ benefit|attend\ fronton\ credit\ benefits|fronton\ credit\ benefit\ \&\ prizes|fronton\ credit\ benefits\ \&\ prizes|fronton\ credit\ benefit\ \+\ prizes|fronton\ credit\ benefits\ \+\ prizes|fronton\ credit\ benefit\ \&\ gifts|fronton\ credit\ benefits\ \&\ gifts|fronton\ credit\ benefit\ \+\ gifts|fronton\ credit\ benefits\ \+\ gifts|fronton\ credit\ benefit\ \&\ treats|fronton\ credit\ benefits\ \&\ treats|fronton\ credit\ benefit\ \+\ treats|fronton\ credit\ benefits\ \+\ treats|〔fronton\ credit\ benefit〕|〔fronton\ credit\ benefits〕|『fronton\ credit\ benefit』|『fronton\ credit\ benefits』|fronton\ credit\ benefit_|fronton\ credit\ benefits_|fronton\ credit\ benefit>|fronton\ credit\ benefits>|our\ weekly\ fronton\ credit\ benefit|our\ weekly\ fronton\ credit\ benefits|our\ monthly\ fronton\ credit\ benefit|our\ monthly\ fronton\ credit\ benefits|fronton\ credit\ benefits\ of\ \$75|weekly\ fronton\ credit\ benefits\ package|fronton\ credit\ benefit\ for\ casual\ staff|fronton\ credit\ benefits\ for\ casual\ staff|fronton\ credit\ benefit\ for\ agency\ staff|fronton\ credit\ benefits\ for\ agency\ staff|fronton\ credit\ benefit\ for\ associates|fronton\ credit\ benefits\ for\ associates|fronton\ credit\ benefit\ for\ consultants|fronton\ credit\ benefits\ for\ consultants|fronton\ credit\ benefit\ for\ bar\ staff|fronton\ credit\ benefits\ for\ bar\ staff|fronton\ credit\ benefit\ for\ leadership|fronton\ credit\ benefits\ for\ leadership|fronton\ credit\ benefit\ for\ supervisors|fronton\ credit\ benefits\ for\ supervisors|fronton\ credit\ benefit\ of\ 200\ dollars|fronton\ credit\ benefits\ of\ 200\ dollars|fronton\ credit\ benefit\ for\ employees\ only|fronton\ credit\ benefits\ for\ employees\ only|fronton\ credit\ benefit\ up\ to\ \$50|fronton\ credit\ benefits\ up\ to\ \$50|fronton\ credit\ benefit\ \$50|fronton\ credit\ benefits\ \$50|fronton\ credit\ benefit\ \-\ free|fronton\ credit\ benefits\ \-\ free|fronton\ credit\ benefit\ starting\ now|fronton\ credit\ benefits\ starting\ now|unlimited\ fronton\ credit\ benefit|unlimited\ fronton\ credit\ benefits|unlimited\ fronton\ credit\ benefit\ program|full\ fronton\ credit\ benefit|full\ fronton\ credit\ benefits|full\ fronton\ credit\ benefit\ program|comprehensive\ fronton\ credit\ benefit|comprehensive\ fronton\ credit\ benefits|comprehensive\ fronton\ credit\ benefit\ program|onsite\ fronton\ credit\ benefit|onsite\ fronton\ credit\ benefits|onsite\ fronton\ credit\ benefit\ program|on\-site\ fronton\ credit\ benefit|on\-site\ fronton\ credit\ benefits|on\-site\ fronton\ credit\ benefit\ program|fronton\ credit\ benefit\ programme|fronton\ credit\ benefits\ programme|fronton\ credit\ benefit\ programmes|fronton\ credit\ benefit\ \(annual\)|fronton\ credit\ benefits\ \(annual\)|fronton\ credit\ benefit\ covered|fronton\ credit\ benefits\ covered|fronton\ credit\ benefit\ upon\ joining|fronton\ credit\ benefits\ upon\ joining|fronton\ credit\ benefit\ on\ joining|fronton\ credit\ benefit\ when\ you\ join|fronton\ credit\ benefit\ program:|fronton\ credit\ benefit\ program\?|fronton\ credit\ benefits\ program:|\*\*fronton\ credit\ benefit\ program\*\*|\*fronton\ credit\ benefit\ program\*|fronton\ credit\ benefit\ deals|fronton\ credit\ benefit\ offers|fronton\ credit\ benefits\ deals|fronton\ credit\ benefits\ offers|fronton\ credit\ benefit\ included\?|fronton\ credit\ benefits\ included\?|fronton\ credit\ benefit\ guaranteed|fronton\ credit\ benefits\ guaranteed|fronton\ credit\ benefit\ on\ us|fronton\ credit\ benefits\ on\ us|fronton\ credit\ benefit\ too|fronton\ credit\ benefits\ too|fronton\ credit\ benefit\ in\ pay|fronton\ credit\ benefits\ in\ pay|fronton\ credit\ benefit\ \(level\ 2\)|fronton\ credit\ benefits\ \(level\ 2\)|fronton\ credit\ benefit\ level\ 2|fronton\ credit\ benefits\ level\ 2|fronton\ credit\ benefit\ \(level\ 3\)|fronton\ credit\ benefit\ level\ 3|fronton\ credit\ benefit\ \(optional\)|fronton\ credit\ benefits\ \(optional\)|fronton\ credit\ benefit\ \(voluntary\)|fronton\ credit\ benefits\ \(voluntary\)|fronton\ credit\ benefit\ \(elective\)|fronton\ credit\ benefits\ \(elective\)|fronton\ credit\ benefit\ \(extra\)|fronton\ credit\ benefits\ \(extra\)|fronton\ credit\ benefit\ \(bonus\)|fronton\ credit\ benefits\ \(bonus\)|fronton\ credit\ benefit\ \(additional\)|fronton\ credit\ benefits\ \(additional\)|fronton\ credit\ benefit\ \(available\)|fronton\ credit\ benefits\ \(available\)|fronton\ credit\ benefit\ \(offered\)|fronton\ credit\ benefits\ \(offered\)|fronton\ credit\ benefit\ \(provided\)|fronton\ credit\ benefits\ \(provided\)|fronton\ credit\ benefit\ \(complimentary\)|fronton\ credit\ benefits\ \(complimentary\)|fronton\ credit\ benefit\ \(free\ of\ charge\)|fronton\ credit\ benefits\ \(free\ of\ charge\)|fronton\ credit\ benefit\ \(at\ no\ cost\)|fronton\ credit\ benefits\ \(at\ no\ cost\)|fronton\ credit\ benefit\ \(where\ applicable\)|fronton\ credit\ benefits\ \(where\ applicable\)|fronton\ credit\ benefit\ \(subject\ to\ availability\)|fronton\ credit\ benefits\ \(subject\ to\ availability\)|fronton\ credit\ benefit\ \(terms\ apply\)|fronton\ credit\ benefits\ \(terms\ apply\)|fronton\ credit\ benefit\ optional|fronton\ credit\ benefits\ optional|optional\ fronton\ credit\ benefit|optional\ fronton\ credit\ benefits|fronton\ credit\ optional\ benefit|fronton\ credit\ optional\ benefits|fronton\ credit\ benefit\ as\ an\ extra|fronton\ credit\ benefits\ as\ an\ extra|fronton\ credit\ benefit\ as\ a\ bonus|fronton\ credit\ benefits\ as\ a\ bonus|fronton\ credit\ benefit\ where\ applicable|fronton\ credit\ benefits\ where\ applicable|fronton\ credit\ benefit\ subject\ to\ availability|fronton\ credit\ benefits\ subject\ to\ availability|fronton\ credit\ benefit\ terms\ apply|fronton\ credit\ benefits\ terms\ apply|fronton\ credit\ benefit\ at\ no\ extra\ cost|fronton\ credit\ benefits\ at\ no\ extra\ cost|fronton\ credit\ benefit\ free\ of\ charge|fronton\ credit\ benefits\ free\ of\ charge|fronton\ credit\ benefit\ at\ no\ charge|fronton\ credit\ benefits\ at\ no\ charge|fronton\ credit\ benefit\ as\ part\ of\ compensation|fronton\ credit\ benefits\ as\ part\ of\ compensation|fronton\ credit\ benefit\ available\ now|fronton\ credit\ benefits\ available\ now|fronton\ credit\ benefit\ to\ employees|fronton\ credit\ benefits\ to\ employees|fronton\ credit\ benefit\ offering|fronton\ credit\ benefits\ offering|fronton\ credit\ benefit\ as\ well|fronton\ credit\ benefits\ as\ well|fronton\ credit\ benefit\ daily|fronton\ credit\ benefits\ daily|fronton\ credit\ benefit\ at\ work|fronton\ credit\ benefits\ at\ work|fronton\ credit\ benefit\ on\ site|fronton\ credit\ benefits\ on\ site|fronton\ credit\ benefit\ program\ at\ work|fronton\ credit\ benefit\ program\ on\ site|fronton\ credit\ benefit—included|fronton\ credit\ benefits—included|fronton\ credit\ benefit\ \&\ program|fronton\ credit\ benefits\ \&\ program|fronton\ credit\ benefit\ \(no\ cost\)|fronton\ credit\ benefits\ \(no\ cost\)|fronton\ credit\ benefit\ for\ the\ season|fronton\ credit\ benefits\ for\ the\ season|fronton\ credit\ benefit\ annual|fronton\ credit\ benefits\ annual|eligible\ for\ fronton\ credit\ benefit|eligible\ for\ fronton\ credit\ benefits|fronton\ credit\ benefit\ eligible|fronton\ credit\ benefits\ eligible|free\ fronton\ credit\ benefit\ \(optional\)|free\ fronton\ credit\ benefits\ \(optional\)|fronton\ credit\ benefit\ \(perk\)|fronton\ credit\ benefits\ \(perk\)|fronton\ credit\ benefit\ \(yearly\)|fronton\ credit\ benefits\ \(yearly\)|fronton\ credit\ benefit\ \(seasonal\)|fronton\ credit\ benefits\ \(seasonal\)|fronton\ credit\ benefit\ \(unlimited\)|fronton\ credit\ benefits\ \(unlimited\)|fronton\ credit\ benefit\ \(for\ all\)|fronton\ credit\ benefits\ \(for\ all\)|fronton\ credit\ benefit\ \(season\)|fronton\ credit\ benefits\ \(season\)|fronton\ credit\ benefit\ for\ cousin|fronton\ credit\ benefits\ for\ cousin|fronton\ credit\ benefit\ for\ son|fronton\ credit\ benefits\ for\ son|fronton\ credit\ benefit\ for\ daughter|fronton\ credit\ benefits\ for\ daughter|fronton\ credit\ benefit\ for\ brother|fronton\ credit\ benefits\ for\ brother|fronton\ credit\ benefit\ for\ sister|fronton\ credit\ benefits\ for\ sister|fronton\ credit\ benefit\ for\ husband|fronton\ credit\ benefits\ for\ husband|fronton\ credit\ benefit\ for\ wife|fronton\ credit\ benefits\ for\ wife|fronton\ credit\ benefit\ for\ niece|fronton\ credit\ benefits\ for\ niece|fronton\ credit\ benefit\ for\ nephew|fronton\ credit\ benefits\ for\ nephew|fronton\ credit\ benefit\ for\ uncle|fronton\ credit\ benefits\ for\ uncle|fronton\ credit\ benefit\ for\ aunt|fronton\ credit\ benefits\ for\ aunt|fronton\ credit\ benefit\ for\ grandchild|fronton\ credit\ benefits\ for\ grandchild|fronton\ credit\ benefit\ for\ sibling|fronton\ credit\ benefits\ for\ sibling|fronton\ credit\ benefit\ for\ parent|fronton\ credit\ benefits\ for\ parent|fronton\ credit\ benefit\ for\ mother|fronton\ credit\ benefits\ for\ mother|fronton\ credit\ benefit\ for\ father|fronton\ credit\ benefits\ for\ father|fronton\ credit\ benefit\ for\ child|fronton\ credit\ benefits\ for\ child|fronton\ credit\ benefit\ for\ spouse|fronton\ credit\ benefits\ for\ spouse|fronton\ credit\ benefit\ for\ partner|fronton\ credit\ benefits\ for\ partner|fronton\ credit\ benefit\ for\ dependent|fronton\ credit\ benefits\ for\ dependent|fronton\ credit\ benefit\ for\ retiree|fronton\ credit\ benefits\ for\ retiree|fronton\ credit\ benefit\ for\ veteran|fronton\ credit\ benefits\ for\ veteran|fronton\ credit\ benefit\ for\ senior|fronton\ credit\ benefits\ for\ senior|fronton\ credit\ benefit\ for\ grandparent|fronton\ credit\ benefits\ for\ grandparent|fronton\ credit\ benefit\ for\ toddler|fronton\ credit\ benefits\ for\ toddler|fronton\ credit\ benefit\ for\ infant|fronton\ credit\ benefits\ for\ infant|fronton\ credit\ benefit\ for\ baby|fronton\ credit\ benefits\ for\ baby|fronton\ credit\ benefit\ for\ teen|fronton\ credit\ benefits\ for\ teen|fronton\ credit\ benefit\ for\ teenager|fronton\ credit\ benefits\ for\ teenager|fronton\ credit\ benefit\ for\ adult|fronton\ credit\ benefits\ for\ adult|fronton\ credit\ benefit\ for\ woman|fronton\ credit\ benefits\ for\ woman|fronton\ credit\ benefit\ for\ man|fronton\ credit\ benefits\ for\ man|fronton\ credit\ benefit\ for\ girl|fronton\ credit\ benefits\ for\ girl|fronton\ credit\ benefit\ for\ boy|fronton\ credit\ benefits\ for\ boy|fronton\ credit\ benefit\ for\ your\ family|fronton\ credit\ benefits\ for\ your\ family|fronton\ credit\ benefit\ for\ family|fronton\ credit\ benefits\ for\ family|fronton\ credit\ benefit\ for\ your\ friends|fronton\ credit\ benefits\ for\ your\ friends|fronton\ credit\ benefit\ program\ included|fronton\ credit\ benefits\ program\ included|fronton\ credit\ benefit\ package\ included|fronton\ credit\ benefits\ package\ included|fronton\ credit\ benefit\ plan\ included|fronton\ credit\ benefits\ plan\ included|fronton\ credit\ benefit\ for\ coworkers|fronton\ credit\ benefits\ for\ coworkers|fronton\ credit\ benefit\ for\ co\-workers|fronton\ credit\ benefits\ for\ co\-workers|fronton\ credit\ benefit\ for\ coworker|fronton\ credit\ benefits\ for\ coworker|fronton\ credit\ benefit\ tomorrow|fronton\ credit\ benefits\ tomorrow|fronton\ credit\ benefit\ forever|fronton\ credit\ benefits\ forever|fronton\ credit\ benefit\ plus|fronton\ credit\ benefits\ plus|fronton\ credit\ benefit\ tonight|fronton\ credit\ benefits\ tonight|fronton\ credit\ benefit\ always|fronton\ credit\ benefits\ always|fronton\ credit\ benefit\ gym|fronton\ credit\ benefits\ gym|fronton\ credit\ benefit\ \(gym\)|fronton\ credit\ benefits\ \(gym\)|fronton\ credit\ benefit\ for\ friend|fronton\ credit\ benefits\ for\ friend|fronton\ credit\ benefit\ for\ friends|fronton\ credit\ benefits\ for\ friends|fronton\ credit\ benefit\ for\ grandma|fronton\ credit\ benefits\ for\ grandma|fronton\ credit\ benefit\ for\ grandpa|fronton\ credit\ benefits\ for\ grandpa|fronton\ credit\ benefit\ for\ roommate|fronton\ credit\ benefits\ for\ roommate|fronton\ credit\ benefit\ for\ boyfriend|fronton\ credit\ benefits\ for\ boyfriend|fronton\ credit\ benefit\ for\ girlfriend|fronton\ credit\ benefits\ for\ girlfriend|fronton\ credit\ benefit\ of\ \$650|fronton\ credit\ benefits\ of\ \$650|fronton\ credit\ benefit\ worth\ \$650|fronton\ credit\ benefits\ worth\ \$650|fronton\ credit\ benefit\ up\ to\ \$650|fronton\ credit\ benefits\ up\ to\ \$650|fronton\ credit\ benefit\ \$650|fronton\ credit\ benefits\ \$650|fronton\ credit\ benefit\ of\ \$750|fronton\ credit\ benefits\ of\ \$750|fronton\ credit\ benefit\ worth\ \$750|fronton\ credit\ benefits\ worth\ \$750|fronton\ credit\ benefit\ up\ to\ \$750|fronton\ credit\ benefits\ up\ to\ \$750|fronton\ credit\ benefit\ \$750|fronton\ credit\ benefits\ \$750|fronton\ credit\ benefit\ of\ \$850|fronton\ credit\ benefits\ of\ \$850|fronton\ credit\ benefit\ worth\ \$850|fronton\ credit\ benefits\ worth\ \$850|fronton\ credit\ benefit\ up\ to\ \$850|fronton\ credit\ benefits\ up\ to\ \$850|fronton\ credit\ benefit\ \$850|fronton\ credit\ benefits\ \$850|fronton\ credit\ benefit\ \(pool\)|fronton\ credit\ benefits\ \(pool\)|fronton\ credit\ benefit\ \(court\)|fronton\ credit\ benefits\ \(court\)|fronton\ credit\ benefit\ \(field\)|fronton\ credit\ benefits\ \(field\)|fronton\ credit\ benefit\ \(track\)|fronton\ credit\ benefits\ \(track\)|fronton\ credit\ benefit\ \(rink\)|fronton\ credit\ benefits\ \(rink\)|fronton\ credit\ benefit\ \(studio\)|fronton\ credit\ benefits\ \(studio\)|fronton\ credit\ benefit"|fronton\ credit\ benefits"|fronton\ credit\ benefit'|fronton\ credit\ benefits'|fronton\ credit\ benefit\]|fronton\ credit\ benefits\]|fronton\ credit\ benefit\}|fronton\ credit\ benefits\}|fronton\ credit\ benefit”|fronton\ credit\ benefits”|fronton\ credit\ benefit’|fronton\ credit\ benefits’|fronton\ credit\ benefit»|fronton\ credit\ benefits»|employer\ fronton\ credit\ benefit|employer\ fronton\ credit\ benefits|fronton\ credit\ benefit\ paid|fronton\ credit\ benefits\ paid|fronton\ credit\ benefit\ quarterly|fronton\ credit\ benefits\ quarterly|fronton\ credit\ benefit\ 2x\ a\ month|fronton\ credit\ benefits\ 2x\ a\ month|fronton\ credit\ benefit\ 2x\ per\ month|fronton\ credit\ benefits\ 2x\ per\ month|fronton\ credit\ benefit\ 2x\ monthly|fronton\ credit\ benefits\ 2x\ monthly|\-\ fronton\ credit\ benefit|\-\ fronton\ credit\ benefits|•\ fronton\ credit\ benefit|•\ fronton\ credit\ benefits|·\ fronton\ credit\ benefit|·\ fronton\ credit\ benefits|fronton\ credit\ benefit\ —|fronton\ credit\ benefits\ —|fronton\ credit\ benefit\ •|fronton\ credit\ benefits\ •|fronton\ credit\ benefit\ \(sauna\)|fronton\ credit\ benefits\ \(sauna\)|fronton\ credit\ benefit\ \(spa\)|fronton\ credit\ benefits\ \(spa\)|fronton\ credit\ benefit\ sauna|fronton\ credit\ benefits\ sauna|fronton\ credit\ benefit\ spa|fronton\ credit\ benefits\ spa|fronton\ credit\ benefit\ for\ pets|fronton\ credit\ benefits\ for\ pets|fronton\ credit\ benefit\ for\ pet|fronton\ credit\ benefits\ for\ pet|fronton\ credit\ benefit\ plus\ perks|fronton\ credit\ benefits\ plus\ perks|fronton\ credit\ benefit\ plus\ benefits|fronton\ credit\ benefits\ plus\ benefits|fronton\ credit\ benefit\ plus\ extras|fronton\ credit\ benefits\ plus\ extras|fronton\ credit\ benefit\ plus\ rewards|fronton\ credit\ benefits\ plus\ rewards|fronton\ credit\ benefit\ plus\ bonuses|fronton\ credit\ benefits\ plus\ bonuses|fronton\ credit\ benefit\ of\ \$450|fronton\ credit\ benefits\ of\ \$450|fronton\ credit\ benefit\ worth\ \$450|fronton\ credit\ benefits\ worth\ \$450|fronton\ credit\ benefit\ up\ to\ \$450|fronton\ credit\ benefits\ up\ to\ \$450|fronton\ credit\ benefit\ \$450|fronton\ credit\ benefits\ \$450|fronton\ credit\ benefit\ of\ \$550|fronton\ credit\ benefits\ of\ \$550|fronton\ credit\ benefit\ worth\ \$550|fronton\ credit\ benefits\ worth\ \$550|fronton\ credit\ benefit\ up\ to\ \$550|fronton\ credit\ benefits\ up\ to\ \$550|fronton\ credit\ benefit\ \$550|fronton\ credit\ benefits\ \$550)[.!)]?$/.test(x));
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
