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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bmx\ credit\ benefit|bmx\ credit\ benefit\ program|bmx\ credit\ provided\ benefit|bmx\ credit\ allowance\ benefit|bmx\ credit\ stipend\ benefit|bmx\ credit\ coverage\ benefit|bmx\ credit\ perk\ benefit\ program|bmx\ credit\ access\ benefit\ program|bmx\ credit\ benefit\ provided|employee\ bmx\ credit\ benefit|bmx\ credit\ benefit\ program\ provided|bmx\ credit\ benefits|bmx\ credit\ benefit\ included|bmx\ credit\ benefit\ package|includes\ bmx\ credit\ benefit|free\ bmx\ credit\ benefit|bmx\ credit\ benefit\-program|bmx\-credit\ benefit\-program|bmx\ credit\ benefit\ plan|bmx\ credit\ benefit\ offered|bmx\ credit\ benefits\ program|bmx\ credit\-benefit|bmx\-credit\ benefit|bmx\-credit\-benefit|bmx\ credit\-benefit\ program|bmx\ credit\ benefits\ package|employee\ bmx\ credit\ benefits|bmx\ credit\ benefits\ included|bmx\-credit\ benefits|bmx\ credit\ benefits\ plan|bmx\ credit\ benefits\ offered|includes\ bmx\ credit\ benefits|free\ bmx\ credit\ benefits|a\ bmx\ credit\ benefit|the\ bmx\ credit\ benefit|\(bmx\ credit\ benefit\)|bmx\ credit\ benefit\?|bmx\ credit\ benefit:|bmx\ credit\ benefits\ program\ provided|bmx–credit\ benefit|a\ bmx\ credit\ benefits|the\ bmx\ credit\ benefits|free\ bmx\ credit\ benefits\ program|includes\ bmx\ credit\ benefit\ program|free\ bmx\ credit\ benefit\ program|bmx\ credit\ benefit\ available|bmx\ credit\ benefits\ available|employee\ bmx\ credit\ benefits\ program|our\ bmx\ credit\ benefit|with\ bmx\ credit\ benefit|bmx\ credit–benefit|bmx\ credit\ benefit\ for\ employees|bmx\ credit\ benefits\ for\ employees|bmx\ credit\ benefit\ for\ all\ employees|bmx\ credit\ benefits\ for\ all\ employees|bmx\ credit\ benefit\ for\ staff|bmx\ credit\ benefits\ for\ staff|bmx\ credit\ benefit\ for\ all\ staff|bmx\ credit\ benefits\ for\ all\ staff|bmx—credit\ benefit|bmx\ credit—benefit|bmx—credit\ benefits|bmx\ credit—benefits|bmx–credit\ benefits|bmx\ credit–benefits|bmx\ credit\-benefits|bmx\-credit\-benefits|bmx\ credit\-benefits\ program|bmx\-credit\ benefits\ program|bmx\-credit\ benefit\ program|bmx\-credit\ benefit\ plan|bmx\-credit\ benefits\ plan|bmx\ credit\ benefit\ programs|bmx\ credit\ benefits\ programs|bmx\ credit\ benefits\-program|bmx–credit\ benefit\ program|bmx—credit\ benefit\ program|a\ bmx\ credit\ benefit\ program|the\ bmx\ credit\ benefit\ program|a\ bmx\ credit\ benefits\ program|bmx–credit–benefit|bmx–credit–benefits|bmx—credit—benefit|bmx\ credit\ benefit\ for\ team|bmx\ credit\ benefits\ for\ team|bmx\ credit\ benefit\ for\ the\ team|bmx\ credit\ benefits\ for\ the\ team|including\ bmx\ credit\ benefit|including\ bmx\ credit\ benefits|includes\ a\ bmx\ credit\ benefit|includes\ the\ bmx\ credit\ benefit|including\ a\ bmx\ credit\ benefit|including\ the\ bmx\ credit\ benefit|your\ bmx\ credit\ benefit|bmx\ credit\ benefit\ packages|bmx\ credit\ benefit\ plans|bmx\ credit\ benefits\ packages|bmx\ credit\ benefits\ plans|bmx\ credit\ benefit\ for\ everyone|bmx\ credit\ benefits\ for\ everyone|bmx\ credit\ benefit\ for\ members|bmx\ credit\ benefit\ for\ workers|bmx—credit—benefits|bmx\ credit\ benefit\ for\ team\ members|bmx\ credit\ benefits\ for\ team\ members|bmx\ credit\ benefit\ for\ the\ team\ members|bmx\ credit\ benefits\ for\ the\ team\ members|bmx\ credit\ benefit\ for\ all\ team\ members|bmx\ credit\ benefit\ for\ colleagues|bmx\ credit\ benefits\ for\ colleagues|bmx\ credit\ benefit\ for\ teammates|bmx\ credit\ benefits\ for\ teammates|bmx\ credit\ benefits\ for\ workers|bmx\ credit\ benefit\ for\ all\ workers|bmx\ credit\ benefit\ for\ personnel|bmx\ credit\ benefits\ for\ personnel|bmx\ credit\ benefits\ for\ all\ workers|bmx\ credit\ benefits\ for\ all\ team\ members|bmx\ credit\ benefit\ for\ all\ colleagues|bmx\ credit\ benefits\ for\ all\ colleagues|bmx\ credit\ benefit\ for\ all\ teammates|bmx\ credit\ benefits\ for\ all\ teammates|bmx\ credit\ benefit\ for\ all\ personnel|bmx\ credit\ benefits\ for\ all\ personnel|bmx\ credit\ benefits\ for\ all\ members|bmx\ credit\ benefit\ for\ all\ members|bmx\ credit\ benefit\ program\ for\ employees|bmx\ credit\ benefits\ program\ for\ employees|bmx\ credit\ benefit\ plan\ for\ staff|bmx\ credit\ benefits\ plan\ for\ staff|bmx\ credit\ benefit\ program\ for\ staff|bmx\ credit\ benefit\ plan\ for\ employees|bmx\ credit\ benefits\ program\ for\ staff|bmx\ credit\ benefits\ plan\ for\ employees|bmx\ credit\ benefit\ for\ our\ staff|bmx\ credit\ benefits\ for\ our\ staff|bmx\ credit\ benefit\ for\ our\ team|bmx\ credit\ benefits\ for\ our\ team|bmx\ credit\ benefit\ for\ our\ employees|employee\ bmx\ credit\ benefit\ program|employee\ bmx\ credit\ benefit\ plan|employees\ bmx\ credit\ benefit\ program|staff\ bmx\ credit\ benefit\ program|monthly\ bmx\ credit\ benefit|monthly\ bmx\ credit\ benefits|monthly\ bmx\ credit\ benefit\ program|monthly\ bmx\ credit\ benefits\ program|monthly\ bmx\ credit\ benefit\ plan|monthly\ bmx\ credit\ benefits\ plan|free\ bmx\ credit\ benefit\ plan|free\ bmx\ credit\ benefits\ plan|bmx\ credit\ benefit\ plan\ provided|bmx\ credit\ benefits\ plan\ provided|bmx\ credit\ benefit\ package\ provided|our\ bmx\ credit\ benefits|bmx\-credit\ benefit\ for\ staff|bmx\-credit\ benefits\ for\ staff|bmx\-credit\ benefit\ for\ employees|bmx\-credit\ benefit\ for\ team|bmx\-credit\ benefit\ for\ all\ employees|bmx\-credit\ benefit\ for\ all\ staff|bmx\ credit\ benefit\ for\ contractors|bmx\ credit\ benefits\ for\ contractors|bmx\ credit\ benefit\ scheme|bmx\ credit\ benefits\ scheme|a\ bmx\-credit\-benefit|a\ bmx\-credit\ benefit|a\ bmx\ credit\-benefit|the\ bmx\-credit\-benefit|the\ bmx\-credit\ benefits|the\ bmx\ credit\-benefits|the\ bmx\-credit\-benefits|bmx\-credit\ benefits\ programs|bmx\-credit\-benefits\ programs|bmx\ credit\-benefits\ programs|annual\ bmx\ credit\ benefit|annual\ bmx\ credit\ benefits|annual\ bmx\ credit\ benefit\ program|annual\ bmx\ credit\ benefit\ plan|bmx\ credit\ benefit\ for\ interns|bmx\ credit\ benefits\ for\ interns|bmx\ credit\ benefit\ program\ for\ interns|generous\ bmx\ credit\ benefit|generous\ bmx\ credit\ benefits|bmx\ credit\ benefit\ for\ you|bmx\ credit\ benefits\ for\ you|with\ a\ bmx\ credit\ benefit|with\ a\ bmx\ credit\ benefits|bmx\ credit\ benefit\ program\ for\ team|bmx\ credit\ benefits\ program\ for\ team|bmx\ credit\ benefit\ plan\ for\ team|bmx\ credit\ benefits\ plan\ for\ team|bmx\ credit\ benefit\ program\ for\ the\ team|bmx\ credit\ benefit\ plan\ for\ the\ team|bmx\ credit\ benefit\ program\ for\ our\ team|bmx\ credit\ benefit\ plan\ for\ our\ team|bmx\ credit\ benefit\ package\ for\ team|bmx\ credit\ benefits\ package\ for\ team|bmx\ credit\ benefit\ programs\ for\ team|bmx\ credit\ benefit\ plans\ for\ team|bmx\ credit\ benefit\ for\ new\ hires|bmx\ credit\ benefits\ for\ new\ hires|bmx\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bmx\ credit\ benefit|quarterly\ bmx\ credit\ benefits|quarterly\ bmx\ credit\ benefit\ program|quarterly\ bmx\ credit\ benefit\ plan|bmx\ credits\ benefit|bmx\ credits\ benefits|bmx\ credit\ benefit\ monthly|bmx\ credit\ benefits\ monthly|wellness\ bmx\ credit\ benefit|bmx\ credit\ benefit\.\.\.|bmx\ credit\ benefit\ program\ for\ all\ employees|bmx\ credit\ benefit\ plan\ for\ all\ staff|bmx\ credit\ benefit\ package\ for\ employees|bmx\ credit\ benefit\ program\ for\ contractors|bmx\ credit\ benefit\ scheme\ for\ employees|bmx\ credit\ benefit\ available\ for\ employees|bmx\ credit\ benefit\ included\ for\ staff|bmx\ credit\ benefit\ stipend|bmx\ credit\ benefit\ of\ \$100|bmx\ credit\ benefits\ program\ for\ all\ employees|bmx\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bmx\ credit\ benefit|free\ monthly\ bmx\ credit\ benefits|monthly\ free\ bmx\ credit\ benefit|free\ weekly\ bmx\ credit\ benefit|free\ annual\ bmx\ credit\ benefit|free\ quarterly\ bmx\ credit\ benefit|weekly\ bmx\ credit\ benefit|weekly\ bmx\ credit\ benefits|daily\ bmx\ credit\ benefit|daily\ bmx\ credit\ benefits|generous\ bmx\ credit\ benefit\ program|generous\ bmx\ credit\ benefits\ program|generous\ bmx\ credit\ benefit\ plan|generous\ bmx\ credit\ benefit\ package|monthly\ bmx\ credit\ benefit\ package|monthly\ bmx\ credit\ benefits\ package|annual\ bmx\ credit\ benefit\ package|quarterly\ bmx\ credit\ benefit\ package|weekly\ bmx\ credit\ benefit\ package|monthly\ bmx\ credit\ stipend\ benefit|bmx\ credit\ benefit\ entitlement|bmx\ credit\ benefits\ entitlement|bmx\ credit\ benefit\ offer|bmx\ credit\ benefits\ offer|bmx\ credit\ benefit\ perk|bmx\ credit\ benefits\ perk|bmx\ credit\ benefit\ available\ for\ staff|bmx\ credit\ benefit\ \(included\)|bmx\ credit\ benefits\ \(included\)|free\ bmx\ credit\ benefit\ for\ staff|free\ bmx\ credit\ benefits\ for\ staff|free\ bmx\ credit\ benefit\ for\ employees|free\ bmx\ credit\ benefits\ for\ employees|free\ bmx\ credit\ benefit\ for\ team|free\ bmx\ credit\ benefit\ for\ all\ staff|free\ bmx\ credit\ benefit\ for\ our\ staff|free\ bmx\ credit\ benefit\ for\ our\ team|our\ bmx\ credit\ benefit\ program|our\ bmx\ credit\ benefits\ program|our\ bmx\ credit\ benefit\ plan|our\ bmx\ credit\ benefits\ plan|our\ bmx\ credit\ benefit\ package|our\ bmx\ credit\ benefits\ package|your\ bmx\ credit\ benefit\ program|your\ bmx\ credit\ benefit\ plan|bmx\ credit\ benefit\ for\ remote\ staff|bmx\ credit\ benefits\ for\ remote\ staff|bmx\ credit\ benefit\ for\ remote\ employees|bmx\ credit\ benefits\ for\ remote\ employees|bmx\ credit\ benefit\ for\ remote\ team|bmx\ credit\ benefit\ for\ remote\ workers|bmx\ credit\ benefit\ for\ remote\ team\ members|remote\ bmx\ credit\ benefit|remote\ bmx\ credit\ benefits|remote\ bmx\ credit\ benefit\ program|bmx\ credit\ benefit\ for\ hybrid\ staff|bmx\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bmx\ credit\ benefit|bmx\ credit\ benefit\ for\ on\-site\ staff|staff\ bmx\ credit\ benefit|staff\ bmx\ credit\ benefits|bmx\ credit\ benefit\ schemes|bmx\ credit\ benefits\ schemes|bmx\ credit\ benefit\ of\ \$50|bmx\ credit\ benefits\ of\ \$50|bmx\ credit\ benefit\ of\ \$25|bmx\ credit\ benefit\ of\ \$200|monthly\ free\ bmx\ credit\ benefits|free\ monthly\ bmx\ credit\ benefit\ program|with\ bmx\ credit\ benefits|with\ the\ bmx\ credit\ benefit|with\ the\ bmx\ credit\ benefits|our\ bmx\ credit\ benefit\ for\ staff|our\ bmx\ credit\ benefits\ for\ staff|our\ bmx\ credit\ benefit\ for\ employees|our\ bmx\ credit\ benefit\ for\ team|your\ bmx\ credit\ benefit\ for\ staff|bmx\ credit\ benefits\ provided|bmx\ credit\ benefit\ provided\ for\ staff|weekly\ bmx\ credit\ benefit\ program|weekly\ bmx\ credit\ benefits\ program|weekly\ bmx\ credit\ benefit\ plan|daily\ bmx\ credit\ benefit\ program|bmx\ credit\ benefit\ for\ part\-timers|bmx\ credit\ benefits\ for\ part\-timers|bmx\ credit\ benefit\ for\ part\-time\ staff|bmx\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bmx\ credit\ benefit|complimentary\ bmx\ credit\ benefits|bmx\ credit\ benefit\ for\ vendors|bmx\ credit\ benefits\ for\ vendors|bmx\ credit\ benefit\ onsite|bmx\ credit\ benefits\ onsite|bmx\ credit\ benefit\ on\-site|bmx\ credit\ benefit\ for\ seasonal\ staff|bmx\ credit\ benefits\ for\ seasonal\ staff|bmx\ credit\ benefit\ for\ temporary\ staff|bmx\ credit\ benefits\ for\ temporary\ staff|bmx\ credit\ benefit\ for\ contract\ staff|bmx\ credit\ benefits\ for\ contract\ staff|bmx\ credit\ benefits\ for\ on\-site\ staff|bmx\ credit\ benefits\ for\ on\-site\ employees|bmx\ credit\ benefits\ for\ hybrid\ staff|bmx\ credit\ benefits\ for\ hybrid\ employees|bmx\ credit\ benefit\ for\ hybrid\ team|bmx\ credit\ benefits\ for\ hybrid\ team|bmx\ credit\ benefits\ for\ remote\ workers|bmx\ credit\ benefit\ for\ on\-site\ team|bmx\ credit\ benefits\ for\ on\-site\ team|bmx\ credit\ benefit\ for\ on\-site\ workers|bmx\ credit\ benefits\ for\ on\-site\ workers|bmx\ credit\ benefit\ included\ for\ everyone|bmx\ credit\ benefits\ included\ for\ everyone|bmx\ credit\ benefit\ \(free\)|bmx\ credit\ benefits\ \(free\)|bmx\ credit\ benefit\ for\ seasonal\ employees|bmx\ credit\ benefit\ for\ temporary\ employees|seasonal\ bmx\ credit\ benefit|temporary\ bmx\ credit\ benefit|bmx\ credit\ benefit\ for\ seasonal\ workers|bmx\ credit\ benefits\ for\ seasonal\ workers|bmx\ credit\ benefit\ for\ contract\ workers|bmx\ credit\ benefits\ for\ contract\ workers|bmx\ credit\ benefit\ for\ hybrid\ workers|bmx\ credit\ benefits\ for\ hybrid\ workers|bmx\ credit\ benefit\ options|bmx\ credit\ benefits\ options|bmx\ credit\ benefit\ option|bmx\ credit\ benefit\ for\ volunteers|bmx\ credit\ benefits\ for\ volunteers|bmx\ credit\ benefits\?|bmx\ credit\ benefits:|bmx\ credit\ benefits\.|bmx\ credit\ benefits!|bmx\ credit\ benefits\)|bmx\ credit\ benefit\ included\ for\ all|employees\ bmx\ credit\ benefit|employees\ bmx\ credit\ benefits|a\ bmx\ credit\ benefit\ for\ employees|a\ bmx\ credit\ benefit\ for\ staff|the\ bmx\ credit\ benefit\ for\ employees|the\ bmx\ credit\ benefit\ for\ staff|bmx\ credit\ benefit\ for\ the\ whole\ team|bmx\ credit\ benefits\ for\ the\ whole\ team|bmx\ credit\ benefit\ for\ everybody|bmx\ credit\ benefits\ for\ everybody|paid\ bmx\ credit\ benefit|paid\ bmx\ credit\ benefits|bmx\ credit\ benefit\ reimbursement|bmx\ credit\ benefits\ reimbursement|bmx\ credit\ benefit\ for\ new\ staff|bmx\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bmx\ credit\ benefit|includes\ generous\ bmx\ credit\ benefit|bmx\ credit\ benefit\ for\ new\ employees|bmx\ credit\ benefits\ for\ new\ employees|bmx\ credit\ benefit\ for\ all|bmx\ credit\ benefits\ for\ all|bmx\ credit\ benefit\ for\ the\ staff|bmx\ credit\ benefits\ for\ the\ staff|bmx\ credit\ benefit\ for\ the\ employees|bmx\ credit\ benefits\ for\ the\ employees|bmx\ credit\ benefit\ for\ people|bmx\ credit\ benefits\ for\ people|bmx\ credit\ benefit\ for\ the\ office|bmx\ credit\ benefits\ for\ the\ office|offers\ bmx\ credit\ benefit|offers\ bmx\ credit\ benefits|bmx\ credit\ benefit\ at\ no\ cost|bmx\ credit\ benefits\ at\ no\ cost|bmx\ credit\ benefit\ annually|bmx\ credit\ benefits\ annually|bmx\ credit\ benefit\ yearly|bmx\ credit\ benefits\ yearly|bmx\ credit\ benefit\ for\ staff\ members|bmx\ credit\ benefits\ for\ staff\ members|bmx\ credit\ benefit\ of\ \$75|bmx\ credit\ benefit\ of\ \$150|bmx\ credit\ benefit\ of\ \$1000|yearly\ bmx\ credit\ benefit|yearly\ bmx\ credit\ benefits|we\ offer\ a\ bmx\ credit\ benefit|we\ offer\ bmx\ credit\ benefit|bmx\ credit\ benefit\ applies|bmx\ credit\ benefits\ apply|bmx\ credit\ benefit\ eligibility|bmx\ credit\ benefits\ eligibility|bmx\ credit\ benefit\ for\ freelancers|bmx\ credit\ benefits\ for\ freelancers|bmx\ credit\ benefit\ for\ gig\ workers|bmx\ credit\ benefit\ for\ shift\ workers|bmx\ credit\ benefit\ for\ night\ staff|bmx\ credit\ benefit\ for\ weekend\ staff|bmx\ credit\ benefit\ for\ hourly\ staff|bmx\ credit\ benefit\ for\ managers|bmx\ credit\ benefit\ for\ directors|bmx\ credit\ benefit\ for\ drivers|bmx\ credit\ benefit\ for\ nurses|bmx\ credit\ benefit\ for\ trainees|bmx\ credit\ benefit\ for\ part\-time\ workers|bmx\ credit\ benefits\ for\ part\-time\ workers|bmx\ credit\ benefit\ for\ full\-time\ workers|bmx\ credit\ benefits\ for\ full\-time\ workers|bmx\ credit\ benefit\ for\ our\ contractors|bmx\ credit\ benefits\ for\ our\ contractors|bmx\ credit\ benefit\ of\ \$250|bmx\ credit\ benefit\ of\ \$300|bmx\ credit\ benefit\ worth\ \$100|bmx\ credit\ benefit\ worth\ \$500|bmx\ credit\ benefit\ up\ to\ \$100|bmx\ credit\ benefits\ up\ to\ \$100|bmx\ credit\ benefit\ \(monthly\)|bmx\ credit\ benefits\ \(monthly\)|bmx\ credit\ benefit\ \(remote\)|bmx\ credit\ benefit\ \(for\ employees\)|bmx\ credit\ benefit\ subsidy|bmx\ credit\ benefit\ discount|bmx\ credit\ benefit\ voucher|subsidized\ bmx\ credit\ benefit|subsidized\ bmx\ credit\ benefits|company\ bmx\ credit\ benefit|company\ bmx\ credit\ benefits|bmx\ credit\ benefit\ –\ program|bmx\ credit\ benefit\ –\ included|bmx\ credit\ benefit!!|bmx\ credit\ benefits!!|bmx\ credit\ benefit!\?|bmx\ credit\ benefit\ for\ students|bmx\ credit\ benefits\ for\ students|bmx\ credit\ benefit\ for\ learners|bmx\ credit\ benefits\ for\ learners|bmx\ credit\ benefit\ for\ pupils|bmx\ credit\ benefit\ for\ teachers|bmx\ credit\ benefit\ for\ parents|bmx\ credit\ benefit\ for\ graduates|bmx\ credit\ benefit\ for\ alumni|bmx\ credit\ benefit\ for\ a\ student|student\ bmx\ credit\ benefit|student\ bmx\ credit\ benefits|bmx\ credit\ benefit\ credit|bmx\ credit\ benefits\ credit|bmx\ credit\ benefit\ credits|bmx\ credit\ benefit\ worth\ \$250|bmx\ credit\ benefits\ worth\ \$250|bmx\ credit\ benefit\ worth\ \$50|bmx\ credit\ benefit\ worth\ \$200|bmx\ credit\ benefit\ worth\ \$75|bmx\ credit\ benefit\ worth\ \$150|bmx\ credit\ benefit\ of\ \$500|bmx\ credit\ benefits\ of\ \$500|bmx\ credit\ benefit\ up\ to\ \$250|bmx\ credit\ benefits\ up\ to\ \$250|bmx\ credit\ benefit\ allowance|bmx\ credit\ benefits\ allowance|bmx\ credit\ benefit\ cashback|bmx\ credit\ benefit\ rebate|bmx\ credit\ benefit\ refund|bmx\ credit\ benefit\-programs|bmx\ credit\ benefits\-programs|bmx\ credit\ benefit\-plans|bmx\ credit\ benefit\-packages|bmx\ credit\ benefit–program|bmx\ credit\ benefit–programs|bmx\ credit\ benefit–plan|bmx\ credit\ benefit–plans|bmx\ credit\ benefit–package|bmx\ credit\ benefit–packages|bmx\ credit\ benefits–program|bmx\ credit\ benefits–programs|bmx\ credit\ benefit—program|bmx\ credit\ benefit—programs|bmx\ credit\ benefit—plan|bmx\ credit\ benefit—package|bmx\ credit\ benefit\ \(staff\)|bmx\ credit\ benefits\ \(staff\)|bmx\ credit\ benefit\ \(employees\)|bmx\ credit\ benefit\ \(team\)|bmx\ credit\ benefit\ \(all\ staff\)|bmx\ credit\ benefit\ \(everyone\)|bmx\ credit\ benefit\ \(for\ staff\)|no\ bmx\ credit\ benefit|no\ bmx\ credit\ benefits|bmx\ credit\ benefit\ policy|bmx\ credit\ benefits\ policy|bmx\ credit\ benefit\ policies|bmx\ credit\ benefits–plan|bmx\ credit\ benefits–plans|bmx\ credit\ benefits–package|bmx\ credit\ benefits–packages|bmx\ credit\ benefits—program|bmx\ credit\ benefits—programs|bmx\ credit\ benefits—plan|bmx\ credit\ benefits—plans|bmx\ credit\ benefits—package|bmx\ credit\ benefits—packages|bmx\ credit\ benefit—plans|bmx\ credit\ benefit—packages|bmx\ credit\ benefit\-perk|bmx\ credit\ benefit\-perks|bmx\ credit\ benefits\-perk|bmx\ credit\ benefit\-scheme|bmx\ credit\ benefit\-schemes|bmx\ credit\ benefit\-option|bmx\ credit\ benefit\-options|bmx\ credit\ benefit\-policy|bmx\ credit\ benefit\-policies|bmx\ credit\ benefit\-entitlement|bmx\ credit\ benefit\-reimbursement|bmx\ credit\ benefit\-stipend|bmx\ credit\ benefit\-allowance|a\ bmx\ credit\ benefit\ plan|a\ bmx\ credit\ benefit\ plans|a\ bmx\ credit\ benefit\ package|a\ bmx\ credit\ benefit\ packages|a\ bmx\ credit\ benefits\ plan|a\ bmx\ credit\ benefits\ package|a\ bmx\ credit\ benefit\ perk|a\ bmx\ credit\ benefit\ scheme|a\ bmx\ credit\ benefit\ policy|the\ bmx\ credit\ benefit\ plan|the\ bmx\ credit\ benefit\ package|the\ bmx\ credit\ benefits\ plan|the\ bmx\ credit\ benefits\ package|the\ bmx\ credit\ benefit\ perk|the\ bmx\ credit\ benefit\ scheme|bmx\ credit\ benefit\ today|bmx\ credit\ benefits\ today|bmx\ credit\ benefit\ now|bmx\ credit\ benefits\ now|bmx\ credit\ benefit\ plan\ today|bmx\ credit\ benefit\ program\ today|bmx\ credit\ benefit\ of\ \$400|bmx\ credit\ benefits\ of\ \$400|bmx\ credit\ benefit\ worth\ \$400|bmx\ credit\ benefits\ worth\ \$400|bmx\ credit\ benefit\ up\ to\ \$400|bmx\ credit\ benefits\ up\ to\ \$400|bmx\ credit\ benefit\ of\ \$600|bmx\ credit\ benefits\ of\ \$600|bmx\ credit\ benefit\ worth\ \$600|bmx\ credit\ benefits\ worth\ \$600|bmx\ credit\ benefit\ up\ to\ \$600|bmx\ credit\ benefits\ up\ to\ \$600|bmx\ credit\ benefit\ of\ \$800|bmx\ credit\ benefits\ of\ \$800|bmx\ credit\ benefit\ worth\ \$800|bmx\ credit\ benefits\ worth\ \$800|bmx\ credit\ benefit\ up\ to\ \$800|bmx\ credit\ benefits\ up\ to\ \$800|bmx\ credit\ benefit\ for\ dads|bmx\ credit\ benefits\ for\ dads|bmx\ credit\ benefit\ for\ fathers|bmx\ credit\ benefits\ for\ fathers|bmx\ credit\ benefits\ for\ parents|bmx\ credit\ benefit\ for\ crew|bmx\ credit\ benefits\ for\ crew|bmx\ credit\ benefit\ for\ aides|bmx\ credit\ benefits\ for\ aides|bmx\ credit\ benefit\ for\ temps|bmx\ credit\ benefits\ for\ temps|bmx\ credit\ benefit\ for\ helpers|bmx\ credit\ benefits\ for\ helpers|bmx\ credit\ benefit\ for\ apprentices|bmx\ credit\ benefits\ for\ apprentices|bmx\ credit\ benefit\ for\ applicants|bmx\ credit\ benefits\ for\ applicants|bmx\ credit\ benefit\ for\ candidates|bmx\ credit\ benefits\ for\ candidates|bmx\ credit\ benefit\ for\ executives|bmx\ credit\ benefits\ for\ executives|bmx\ credit\ benefit\ bonus|bmx\ credit\ benefits\ bonus|bmx\ credit\ benefit\ grant|bmx\ credit\ benefits\ grant|bmx\ credit\ benefit\ points|bmx\ credit\ benefits\ points|bmx\ credit\ benefit\ reward|bmx\ credit\ benefits\ reward|bmx\ credit\ benefit\ coverage|bmx\ credit\ benefits\ coverage|bmx\ credit\ benefit\ fund|bmx\ credit\ benefits\ fund|bmx\ credit\ benefit\ support|bmx\ credit\ benefits\ support|additional\ bmx\ credit\ benefit|additional\ bmx\ credit\ benefits|extra\ bmx\ credit\ benefit|extra\ bmx\ credit\ benefits|bmx\ credit\ benefit\ \$400|bmx\ credit\ benefits\ \$400|bmx\ credit\ benefit\ \$600|bmx\ credit\ benefits\ \$600|bmx\ credit\ benefit\ \$800|bmx\ credit\ benefits\ \$800|bmx\ credit\ benefit\ \$900|bmx\ credit\ benefits\ \$900|bmx\ credit\ benefit\ of\ \$900|bmx\ credit\ benefits\ of\ \$900|bmx\ credit\ benefit\ worth\ \$900|bmx\ credit\ benefits\ worth\ \$900|bmx\ credit\ benefit\ up\ to\ \$900|bmx\ credit\ benefits\ up\ to\ \$900|bmx\ credit\ benefit\ for\ moms|bmx\ credit\ benefits\ for\ moms|bmx\ credit\ benefit\ for\ mothers|bmx\ credit\ benefits\ for\ mothers|bmx\ credit\ benefit\ for\ kids|bmx\ credit\ benefits\ for\ kids|bmx\ credit\ benefit\ for\ children|bmx\ credit\ benefits\ for\ children|bmx\ credit\ benefit\ for\ seniors|bmx\ credit\ benefits\ for\ seniors|bmx\ credit\ benefit\ for\ retirees|bmx\ credit\ benefits\ for\ retirees|bmx\ credit\ benefit\ for\ veterans|bmx\ credit\ benefits\ for\ veterans|bmx\ credit\ benefit\ for\ spouses|bmx\ credit\ benefits\ for\ spouses|bmx\ credit\ benefit\ for\ partners|bmx\ credit\ benefits\ for\ partners|bmx\ credit\ benefit\ for\ families|bmx\ credit\ benefits\ for\ families|bmx\ credit\ benefit\ for\ dependents|bmx\ credit\ benefits\ for\ dependents|bmx\ credit\ benefit\ card|bmx\ credit\ benefits\ card|bmx\ credit\ benefit\ pass|bmx\ credit\ benefits\ pass|bmx\ credit\ benefit\ access|bmx\ credit\ benefits\ access|bmx\ credit\ benefit\ entry|bmx\ credit\ benefits\ entry|bmx\ credit\ benefit\ \$1000|bmx\ credit\ benefits\ \$1000|bmx\ credit\ benefit\ worth\ \$1000|bmx\ credit\ benefits\ worth\ \$1000|bmx\ credit\ benefit\ up\ to\ \$1000|bmx\ credit\ benefits\ up\ to\ \$1000|bmx\ credit\ benefit\ \$125|bmx\ credit\ benefits\ \$125|bmx\ credit\ benefit\ \$175|bmx\ credit\ benefits\ \$175|bmx\ credit\ benefit\ for\ grandparents|bmx\ credit\ benefits\ for\ grandparents|bmx\ credit\ benefit\ for\ toddlers|bmx\ credit\ benefits\ for\ toddlers|bmx\ credit\ benefit\ for\ infants|bmx\ credit\ benefits\ for\ infants|bmx\ credit\ benefit\ for\ babies|bmx\ credit\ benefits\ for\ babies|bmx\ credit\ benefit\ for\ teens|bmx\ credit\ benefits\ for\ teens|bmx\ credit\ benefit\ for\ teenagers|bmx\ credit\ benefits\ for\ teenagers|bmx\ credit\ benefit\ for\ adults|bmx\ credit\ benefits\ for\ adults|bmx\ credit\ benefit\ for\ women|bmx\ credit\ benefits\ for\ women|bmx\ credit\ benefit\ for\ men|bmx\ credit\ benefits\ for\ men|bmx\ credit\ benefit\ for\ girls|bmx\ credit\ benefits\ for\ girls|bmx\ credit\ benefit\ for\ boys|bmx\ credit\ benefits\ for\ boys|bmx\ credit\ benefit\ ticket|bmx\ credit\ benefits\ ticket|bmx\ credit\ benefits\ voucher|bmx\ credit\ benefit\ membership|bmx\ credit\ benefits\ membership|bmx\ credit\ benefit\ subscription|bmx\ credit\ benefits\ subscription|bmx\ credit\ benefit\ \$1500|bmx\ credit\ benefits\ \$1500|bmx\ credit\ benefit\ worth\ \$1500|bmx\ credit\ benefits\ worth\ \$1500|bmx\ credit\ benefit\ up\ to\ \$1500|bmx\ credit\ benefits\ up\ to\ \$1500|bmx\ credit\ benefit\ \$225|bmx\ credit\ benefits\ \$225|bmx\ credit\ benefit\ \$275|bmx\ credit\ benefits\ \$275|bmx\ credit\ benefit\ is\ included|bmx\ credit\ benefits\ are\ included|bmx\ credit\ benefit\ is\ provided|bmx\ credit\ benefits\ are\ provided|bmx\ credit\ benefit\ \-\ included|bmx\ credit\ benefits\ \-\ included|bmx\ credit\ benefit\ \-\ provided|bmx\ credit\ benefits\ \-\ provided|a\ monthly\ bmx\ credit\ benefit|a\ monthly\ bmx\ credit\ benefits|the\ monthly\ bmx\ credit\ benefit|bmx\ credit\ benefit\ per\ month|bmx\ credit\ benefits\ per\ month|bmx\ credit\ benefit\ per\ year|bmx\ credit\ benefits\ per\ year|bmx\ credit\ benefit\ \(worth\ \$100\)|bmx\ credit\ benefits\ \(worth\ \$100\)|bmx\ credit\ benefit\ \&\ more|bmx\ credit\ benefits\ \&\ more|bmx\ credit\ benefit\ from\ day\ one|bmx\ credit\ benefits\ from\ day\ one|bmx\ credit\ benefit\ for\ every\ employee|bmx\ credit\ benefits\ for\ every\ employee|bmx\ credit\ benefit\ for\ each\ employee|bmx\ credit\ benefits\ for\ each\ employee|bmx\ credit\ benefit\ for\ every\ worker|bmx\ credit\ benefits\ for\ every\ worker|bmx\ credit\ benefit\ for\ each\ worker|bmx\ credit\ benefits\ for\ each\ worker|bmx\ credit\ benefit\ for\ employee|bmx\ credit\ benefits\ for\ employee|bmx\ credit\ benefit\ for\ worker|bmx\ credit\ benefits\ for\ worker|bmx\ credit\ benefit\ for\ all\ the\ staff|bmx\ credit\ benefits\ for\ all\ the\ staff|bmx\ credit\ benefit\ for\ all\ the\ employees|bmx\ credit\ benefits\ for\ all\ the\ employees|bmx\ credit\ benefit\ perks|bmx\ credit\ benefits\ perks|bmx\ credit\ benefit\ weekly|bmx\ credit\ benefits\ weekly|bmx\ credit\ benefit\ \$700|bmx\ credit\ benefits\ \$700|bmx\ credit\ benefit\ \$500|bmx\ credit\ benefits\ \$500|bmx\ credit\ benefit\ worth\ \$950|bmx\ credit\ benefits\ worth\ \$950|bmx\ credit\ benefit\ worth\ \$700|bmx\ credit\ benefits\ worth\ \$700|bmx\ credit\ benefit\ up\ to\ \$700|bmx\ credit\ benefits\ up\ to\ \$700|bmx\ credit\ benefit\ for\ sons|bmx\ credit\ benefits\ for\ sons|bmx\ credit\ benefit\ for\ daughters|bmx\ credit\ benefits\ for\ daughters|bmx\ credit\ benefit\ for\ siblings|bmx\ credit\ benefits\ for\ siblings|bmx\ credit\ benefit\ for\ brothers|bmx\ credit\ benefits\ for\ brothers|bmx\ credit\ benefit\ for\ sisters|bmx\ credit\ benefits\ for\ sisters|bmx\ credit\ benefit\ for\ husbands|bmx\ credit\ benefits\ for\ husbands|bmx\ credit\ benefit\ for\ wives|bmx\ credit\ benefits\ for\ wives|bmx\ credit\ benefit\ for\ grandchildren|bmx\ credit\ benefits\ for\ grandchildren|bmx\ credit\ benefit\ for\ nieces|bmx\ credit\ benefits\ for\ nieces|bmx\ credit\ benefit\ for\ nephews|bmx\ credit\ benefits\ for\ nephews|bmx\ credit\ benefit\ for\ uncles|bmx\ credit\ benefits\ for\ uncles|bmx\ credit\ benefit\ for\ aunts|bmx\ credit\ benefits\ for\ aunts|bmx\ credit\ benefit\ for\ cousins|bmx\ credit\ benefits\ for\ cousins|bmx\ credit\ benefit\ wallet|bmx\ credit\ benefits\ wallet|bmx\ credit\ benefit\ gift|bmx\ credit\ benefits\ gift|bmx\ credit\ benefit\ coupon|bmx\ credit\ benefits\ coupon|bmx\ credit\ benefit\ deal|bmx\ credit\ benefits\ deal|bmx\ credit\ benefit\ credit\ card|bmx\ credit\ benefits\ credit\ card|bmx\ credit\ benefit\ gift\ card|bmx\ credit\ benefits\ gift\ card|bmx\ credit\ benefit\ \$2000|bmx\ credit\ benefits\ \$2000|bmx\ credit\ benefit\ worth\ \$2000|bmx\ credit\ benefits\ worth\ \$2000|bmx\ credit\ benefit\ up\ to\ \$2000|bmx\ credit\ benefits\ up\ to\ \$2000|bmx\ credit\ benefit\ \$325|bmx\ credit\ benefits\ \$325|bmx\ credit\ benefit\ \$375|bmx\ credit\ benefits\ \$375|bmx\ credit\ benefit…|bmx\ credit\ benefits…|bmx\ credit\ benefit\ …|bmx\ credit\ benefits\ …|bmx\ credit\ benefit\-|bmx\ credit\ benefits\-|bmx\ credit\ benefit\ \-|bmx\ credit\ benefits\ \-|bmx\ credit\ benefit–|bmx\ credit\ benefits–|bmx\ credit\ benefit—|bmx\ credit\ benefits—|bmx\ credit\ benefit\ wallet\ for\ employees|bmx\ credit\ benefits\ wallet\ for\ employees|bmx\ credit\ benefit\ wallet\ for\ staff|bmx\ credit\ benefits\ wallet\ for\ staff|bmx\ credit\ benefit\ for\ in\-laws|bmx\ credit\ benefits\ for\ in\-laws|bmx\ credit\ benefit\ for\ stepchildren|bmx\ credit\ benefits\ for\ stepchildren|bmx\ credit\ benefit\ for\ stepkids|bmx\ credit\ benefits\ for\ stepkids|bmx\ credit\ benefit\ for\ foster\ children|bmx\ credit\ benefits\ for\ foster\ children|bmx\ credit\ benefit\ for\ adopted\ children|bmx\ credit\ benefits\ for\ adopted\ children|bmx\ credit\ benefit\ for\ godchildren|bmx\ credit\ benefits\ for\ godchildren|bmx\ credit\ benefit\ for\ grandsons|bmx\ credit\ benefits\ for\ grandsons|bmx\ credit\ benefit\ for\ granddaughters|bmx\ credit\ benefits\ for\ granddaughters|bmx\ credit\ benefit\ for\ great\-grandchildren|bmx\ credit\ benefits\ for\ great\-grandchildren|bmx\ credit\ benefit\ for\ parents\-in\-law|bmx\ credit\ benefits\ for\ parents\-in\-law|bmx\ credit\ benefit\ for\ mothers\-in\-law|bmx\ credit\ benefits\ for\ mothers\-in\-law|bmx\ credit\ benefit\ for\ fathers\-in\-law|bmx\ credit\ benefits\ for\ fathers\-in\-law|bmx\ credit\ benefit\ for\ sisters\-in\-law|bmx\ credit\ benefits\ for\ sisters\-in\-law|bmx\ credit\ benefit\ for\ brothers\-in\-law|bmx\ credit\ benefits\ for\ brothers\-in\-law|bmx\ credit\ benefit\ check|bmx\ credit\ benefits\ check|bmx\ credit\ benefit\ payout|bmx\ credit\ benefits\ payout|bmx\ credit\ benefit\ app|bmx\ credit\ benefits\ app|bmx\ credit\ benefit\ portal|bmx\ credit\ benefits\ portal|bmx\ credit\ benefit\ account|bmx\ credit\ benefits\ account|bmx\ credit\ benefit\ balance|bmx\ credit\ benefits\ balance|bmx\ credit\ benefit\ \$2500|bmx\ credit\ benefits\ \$2500|bmx\ credit\ benefit\ worth\ \$2500|bmx\ credit\ benefits\ worth\ \$2500|bmx\ credit\ benefit\ up\ to\ \$2500|bmx\ credit\ benefits\ up\ to\ \$2500|bmx\ credit\ benefit\ \$100|bmx\ credit\ benefits\ \$100|bmx\ credit\ benefit\ \$425|bmx\ credit\ benefits\ \$425|bmx\ credit\ benefit\ \$475|bmx\ credit\ benefits\ \$475|bmx\ credit\ benefit\ each\ month|bmx\ credit\ benefits\ each\ month|bmx\ credit\ benefit\ every\ month|bmx\ credit\ benefits\ every\ month|bmx\ credit\ benefit\ each\ year|bmx\ credit\ benefits\ each\ year|bmx\ credit\ benefit\ every\ year|bmx\ credit\ benefits\ every\ year|bmx\ credit\ benefit\ each\ week|bmx\ credit\ benefits\ each\ week|bmx\ credit\ benefit\ every\ week|bmx\ credit\ benefits\ every\ week|bmx\ credit\ benefit\ each\ day|bmx\ credit\ benefits\ each\ day|bmx\ credit\ benefit\ every\ day|bmx\ credit\ benefits\ every\ day|bmx\ credit\ benefit\ per\ week|bmx\ credit\ benefits\ per\ week|bmx\ credit\ benefit\ per\ day|bmx\ credit\ benefits\ per\ day|bmx\ credit\ benefit;|bmx\ credit\ benefits;|bmx\ credit\ benefit,|bmx\ credit\ benefits,|bmx\ credit\ benefit\ check\ for\ employees|bmx\ credit\ benefits\ check\ for\ employees|bmx\ credit\ benefit\ account\ for\ staff|bmx\ credit\ benefits\ account\ for\ staff|free\ bmx\ credit\ benefits\ for\ all\ staff|free\ bmx\ credit\ benefit\ for\ all\ employees|free\ bmx\ credit\ benefits\ for\ all\ employees|free\ bmx\ credit\ benefits\ for\ team|free\ bmx\ credit\ benefit\ for\ volunteers|free\ bmx\ credit\ benefits\ for\ volunteers|free\ bmx\ credit\ benefit\ for\ workers|free\ bmx\ credit\ benefits\ for\ workers|free\ bmx\ credit\ benefit\ for\ everyone|free\ bmx\ credit\ benefits\ for\ everyone|free\ bmx\ credit\ benefit\ for\ team\ members|free\ bmx\ credit\ benefits\ for\ team\ members|free\ bmx\ credit\ benefit\ for\ colleagues|free\ bmx\ credit\ benefits\ for\ colleagues|includes\ bmx\ credit\ benefit\ for\ staff|includes\ bmx\ credit\ benefits\ for\ staff|includes\ bmx\ credit\ benefit\ for\ employees|includes\ bmx\ credit\ benefits\ for\ employees|includes\ bmx\ credit\ benefit\ for\ all\ staff|includes\ bmx\ credit\ benefits\ for\ all\ staff|includes\ bmx\ credit\ benefit\ for\ all\ employees|includes\ bmx\ credit\ benefits\ for\ all\ employees|includes\ bmx\ credit\ benefit\ for\ team|includes\ bmx\ credit\ benefits\ for\ team|includes\ bmx\ credit\ benefit\ for\ volunteers|includes\ bmx\ credit\ benefits\ for\ volunteers|includes\ bmx\ credit\ benefit\ for\ workers|includes\ bmx\ credit\ benefits\ for\ workers|includes\ bmx\ credit\ benefit\ for\ everyone|includes\ bmx\ credit\ benefits\ for\ everyone|includes\ bmx\ credit\ benefit\ for\ team\ members|includes\ bmx\ credit\ benefits\ for\ team\ members|includes\ bmx\ credit\ benefit\ for\ colleagues|includes\ bmx\ credit\ benefits\ for\ colleagues|with\ bmx\ credit\ benefit\ for\ staff|with\ bmx\ credit\ benefits\ for\ staff|with\ bmx\ credit\ benefit\ for\ employees|with\ bmx\ credit\ benefits\ for\ employees|with\ bmx\ credit\ benefit\ for\ all\ staff|with\ bmx\ credit\ benefits\ for\ all\ staff|with\ bmx\ credit\ benefit\ for\ all\ employees|with\ bmx\ credit\ benefits\ for\ all\ employees|with\ bmx\ credit\ benefit\ for\ team|with\ bmx\ credit\ benefits\ for\ team|with\ bmx\ credit\ benefit\ for\ volunteers|with\ bmx\ credit\ benefits\ for\ volunteers|with\ bmx\ credit\ benefit\ for\ workers|with\ bmx\ credit\ benefits\ for\ workers|with\ bmx\ credit\ benefit\ for\ everyone|with\ bmx\ credit\ benefits\ for\ everyone|with\ bmx\ credit\ benefit\ for\ team\ members|with\ bmx\ credit\ benefits\ for\ team\ members|with\ bmx\ credit\ benefit\ for\ colleagues|with\ bmx\ credit\ benefits\ for\ colleagues|our\ bmx\ credit\ benefits\ for\ employees|our\ bmx\ credit\ benefit\ for\ all\ staff|our\ bmx\ credit\ benefits\ for\ all\ staff|our\ bmx\ credit\ benefit\ for\ all\ employees|our\ bmx\ credit\ benefits\ for\ all\ employees|our\ bmx\ credit\ benefits\ for\ team|our\ bmx\ credit\ benefit\ for\ volunteers|our\ bmx\ credit\ benefits\ for\ volunteers|our\ bmx\ credit\ benefit\ for\ workers|our\ bmx\ credit\ benefits\ for\ workers|our\ bmx\ credit\ benefit\ for\ everyone|our\ bmx\ credit\ benefits\ for\ everyone|our\ bmx\ credit\ benefit\ for\ team\ members|our\ bmx\ credit\ benefits\ for\ team\ members|our\ bmx\ credit\ benefit\ for\ colleagues|our\ bmx\ credit\ benefits\ for\ colleagues|your\ bmx\ credit\ benefits\ for\ staff|your\ bmx\ credit\ benefit\ for\ employees|your\ bmx\ credit\ benefits\ for\ employees|your\ bmx\ credit\ benefit\ for\ all\ staff|your\ bmx\ credit\ benefits\ for\ all\ staff|your\ bmx\ credit\ benefit\ for\ all\ employees|your\ bmx\ credit\ benefits\ for\ all\ employees|your\ bmx\ credit\ benefit\ for\ team|your\ bmx\ credit\ benefits\ for\ team|your\ bmx\ credit\ benefit\ for\ volunteers|your\ bmx\ credit\ benefits\ for\ volunteers|your\ bmx\ credit\ benefit\ for\ workers|your\ bmx\ credit\ benefits\ for\ workers|your\ bmx\ credit\ benefit\ for\ everyone|your\ bmx\ credit\ benefits\ for\ everyone|your\ bmx\ credit\ benefit\ for\ team\ members|your\ bmx\ credit\ benefits\ for\ team\ members|your\ bmx\ credit\ benefit\ for\ colleagues|your\ bmx\ credit\ benefits\ for\ colleagues|bmx\ credit\ benefit\ for\ widows|bmx\ credit\ benefits\ for\ widows|bmx\ credit\ benefit\ for\ widowers|bmx\ credit\ benefits\ for\ widowers|bmx\ credit\ benefit\ for\ orphans|bmx\ credit\ benefits\ for\ orphans|bmx\ credit\ benefit\ for\ foster\ parents|bmx\ credit\ benefits\ for\ foster\ parents|bmx\ credit\ benefit\ for\ single\ parents|bmx\ credit\ benefits\ for\ single\ parents|bmx\ credit\ benefit\ for\ new\ parents|bmx\ credit\ benefits\ for\ new\ parents|bmx\ credit\ benefit\ for\ expecting\ mothers|bmx\ credit\ benefits\ for\ expecting\ mothers|bmx\ credit\ benefit\ for\ pregnant\ women|bmx\ credit\ benefits\ for\ pregnant\ women|bmx\ credit\ benefit\ helpline|bmx\ credit\ benefits\ helpline|bmx\ credit\ benefit\ hotline|bmx\ credit\ benefits\ hotline|bmx\ credit\ benefit\ center|bmx\ credit\ benefits\ center|bmx\ credit\ benefit\ centre|bmx\ credit\ benefits\ centre|bmx\ credit\ benefit\ office|bmx\ credit\ benefits\ office|bmx\ credit\ benefit\ desk|bmx\ credit\ benefits\ desk|bmx\ credit\ benefit\ line|bmx\ credit\ benefits\ line|bmx\ credit\ benefit\ \$3000|bmx\ credit\ benefits\ \$3000|bmx\ credit\ benefit\ worth\ \$3000|bmx\ credit\ benefits\ worth\ \$3000|bmx\ credit\ benefit\ up\ to\ \$3000|bmx\ credit\ benefits\ up\ to\ \$3000|bmx\ credit\ benefit\ \$525|bmx\ credit\ benefits\ \$525|bmx\ credit\ benefit\ \$575|bmx\ credit\ benefits\ \$575|bmx\ credit\ benefit\ twice\ a\ month|bmx\ credit\ benefits\ twice\ a\ month|bmx\ credit\ benefit\ twice\ a\ year|bmx\ credit\ benefits\ twice\ a\ year|bmx\ credit\ benefit\ once\ a\ month|bmx\ credit\ benefits\ once\ a\ month|bmx\ credit\ benefit\ once\ a\ year|bmx\ credit\ benefits\ once\ a\ year|bmx\ credit\ benefit\.\.|bmx\ credit\ benefits\.\.|free\ bmx\-credit\ benefit|free\ bmx\-credit\ benefits|includes\ bmx\-credit\ benefit|includes\ bmx\-credit\ benefits|with\ bmx\-credit\ benefit|with\ bmx\-credit\ benefits|our\ bmx\-credit\ benefit|our\ bmx\-credit\ benefits|your\ bmx\-credit\ benefit|your\ bmx\-credit\ benefits|a\ bmx\-credit\ benefits|the\ bmx\-credit\ benefit|monthly\ bmx\-credit\ benefit|monthly\ bmx\-credit\ benefits|annual\ bmx\-credit\ benefit|annual\ bmx\-credit\ benefits|generous\ bmx\-credit\ benefit|generous\ bmx\-credit\ benefits|paid\ bmx\-credit\ benefit|paid\ bmx\-credit\ benefits|bmx\-credit\ benefits\ for\ employees|bmx\-credit\ benefits\ for\ all\ staff|bmx\-credit\ benefits\ for\ all\ employees|bmx\-credit\ benefits\ for\ team|bmx\-credit\ benefit\ for\ volunteers|bmx\-credit\ benefits\ for\ volunteers|bmx\-credit\ benefit\ for\ workers|bmx\-credit\ benefits\ for\ workers|bmx\-credit\ benefit\ for\ everyone|bmx\-credit\ benefits\ for\ everyone|bmx\-credit\ benefit\ for\ team\ members|bmx\-credit\ benefits\ for\ team\ members|bmx\-credit\ benefit\ for\ colleagues|bmx\-credit\ benefits\ for\ colleagues|bmx\-credit\ benefit\ for\ contractors|bmx\-credit\ benefits\ for\ contractors|bmx\-credit\ benefit\ for\ interns|bmx\-credit\ benefits\ for\ interns|bmx\-credit\ benefit\ package|bmx\-credit\ benefits\ package|bmx\-credit\ benefit\ scheme|bmx\-credit\ benefits\ scheme|bmx\-credit\ benefit\ policy|bmx\-credit\ benefits\ policy|bmx\-credit\ benefit\ perk|bmx\-credit\ benefits\ perk|bmx\-credit\ benefit\ options|bmx\-credit\ benefits\ options|bmx\ credit\ benefit\ \$3500|bmx\ credit\ benefits\ \$3500|bmx\ credit\ benefit\ worth\ \$3500|bmx\ credit\ benefits\ worth\ \$3500|bmx\ credit\ benefit\ up\ to\ \$3500|bmx\ credit\ benefits\ up\ to\ \$3500|bmx\ credit\ benefit\ \$625|bmx\ credit\ benefits\ \$625|bmx\ credit\ benefit\ \$675|bmx\ credit\ benefits\ \$675|bmx\ credit\ benefit\ for\ stepparents|bmx\ credit\ benefits\ for\ stepparents|bmx\ credit\ benefit\ for\ stepmothers|bmx\ credit\ benefits\ for\ stepmothers|bmx\ credit\ benefit\ for\ stepfathers|bmx\ credit\ benefits\ for\ stepfathers|bmx\ credit\ benefit\ for\ godparents|bmx\ credit\ benefits\ for\ godparents|bmx\ credit\ benefit\ for\ godmothers|bmx\ credit\ benefits\ for\ godmothers|bmx\ credit\ benefit\ for\ godfathers|bmx\ credit\ benefits\ for\ godfathers|bmx\ credit\ benefit\ for\ boyfriends|bmx\ credit\ benefits\ for\ boyfriends|bmx\ credit\ benefit\ for\ girlfriends|bmx\ credit\ benefits\ for\ girlfriends|bmx\ credit\ benefit\ marketplace|bmx\ credit\ benefits\ marketplace|bmx\ credit\ benefit\ store|bmx\ credit\ benefits\ store|bmx\ credit\ benefit\ shop|bmx\ credit\ benefits\ shop|bmx\ credit\ benefit\ catalog|bmx\ credit\ benefits\ catalog|bmx\ credit\ benefit\ catalogue|bmx\ credit\ benefits\ catalogue|bmx\ credit\ benefit\ directory|bmx\ credit\ benefits\ directory|bmx\ credit\ benefit\ guide|bmx\ credit\ benefits\ guide|bmx\ credit\ benefit\ handbook|bmx\ credit\ benefits\ handbook|bmx\ credit\ benefit\ every\ other\ month|bmx\ credit\ benefits\ every\ other\ month|bmx\ credit\ benefit\ every\ other\ year|bmx\ credit\ benefits\ every\ other\ year|bmx\ credit\ benefit\ every\ other\ week|bmx\ credit\ benefits\ every\ other\ week|bmx\ credit\ benefit\ twice\ weekly|bmx\ credit\ benefits\ twice\ weekly|bmx\ credit\ benefit\ twice\ monthly|bmx\ credit\ benefits\ twice\ monthly|bmx\ credit\ benefit\ twice\ yearly|bmx\ credit\ benefits\ twice\ yearly|bmx\ credit\ benefit\ once\ weekly|bmx\ credit\ benefits\ once\ weekly|bmx\ credit\ benefits\.\.\.|"bmx\ credit\ benefit"|"bmx\ credit\ benefits"|'bmx\ credit\ benefit'|'bmx\ credit\ benefits'|“bmx\ credit\ benefit”|“bmx\ credit\ benefits”|‘bmx\ credit\ benefit’|‘bmx\ credit\ benefits’|\[bmx\ credit\ benefit\]|\[bmx\ credit\ benefits\]|\{bmx\ credit\ benefit\}|\{bmx\ credit\ benefits\}|«bmx\ credit\ benefit»|«bmx\ credit\ benefits»|\(bmx\ credit\ benefit|\(bmx\ credit\ benefits|\[bmx\ credit\ benefit|\[bmx\ credit\ benefits|bmx​\ credit\ benefit|bmx​\ credit\ benefits|bmx\ credit\ bene​fit|bmx\ credit\ bene​fits|bmx‌\ credit\ benefit|bmx‌\ credit\ benefits|bmx\ credit\ bene‌fit|bmx\ credit\ bene‌fits|bmx‍\ credit\ benefit|bmx‍\ credit\ benefits|bmx\ credit\ bene‍fit|bmx\ credit\ bene‍fits|bmx­\ credit\ benefit|bmx­\ credit\ benefits|bmx\ credit\ bene­fit|bmx\ credit\ bene­fits|bmx⁠\ credit\ benefit|bmx⁠\ credit\ benefits|bmx\ credit\ bene⁠fit|bmx\ credit\ bene⁠fits|bmx﻿\ credit\ benefit|bmx﻿\ credit\ benefits|bmx\ credit\ bene﻿fit|bmx\ credit\ bene﻿fits|bmx\ credit\ benefit\ \&\ perks|bmx\ credit\ benefits\ \&\ perks|bmx\ credit\ benefit\ \+\ perks|bmx\ credit\ benefits\ \+\ perks|bmx\ credit\ benefit\ \&\ benefits|bmx\ credit\ benefits\ \&\ benefits|bmx\ credit\ benefit\ \+\ benefits|bmx\ credit\ benefits\ \+\ benefits|bmx\ credit\ benefit\ \&\ extras|bmx\ credit\ benefits\ \&\ extras|bmx\ credit\ benefit\ \+\ extras|bmx\ credit\ benefits\ \+\ extras|plus\ bmx\ credit\ benefit|plus\ bmx\ credit\ benefits|plus\ bmx\ credit\ benefit\ program|plus\ bmx\ credit\ benefits\ program|also\ bmx\ credit\ benefit|also\ bmx\ credit\ benefits|also\ bmx\ credit\ benefit\ program|also\ bmx\ credit\ benefits\ program|our\ bmx\ credit\ benefit\ scheme|our\ bmx\ credit\ benefits\ scheme|our\ bmx\ credit\ benefit\ perk|our\ bmx\ credit\ benefits\ perk|your\ bmx\ credit\ benefits\ program|your\ bmx\ credit\ benefits\ plan|your\ bmx\ credit\ benefit\ package|your\ bmx\ credit\ benefits\ package|your\ bmx\ credit\ benefit\ scheme|your\ bmx\ credit\ benefits\ scheme|your\ bmx\ credit\ benefit\ perk|your\ bmx\ credit\ benefits\ perk|the\ bmx\ credit\ benefits\ program|the\ bmx\ credit\ benefits\ scheme|the\ bmx\ credit\ benefits\ perk|a\ bmx\ credit\ benefits\ scheme|a\ bmx\ credit\ benefits\ perk|free\ bmx\ credit\ benefit\ package|free\ bmx\ credit\ benefits\ package|free\ bmx\ credit\ benefit\ scheme|free\ bmx\ credit\ benefits\ scheme|free\ bmx\ credit\ benefit\ perk|free\ bmx\ credit\ benefits\ perk|staff\ bmx\ credit\ benefits\ program|staff\ bmx\ credit\ benefit\ plan|staff\ bmx\ credit\ benefits\ plan|staff\ bmx\ credit\ benefit\ package|staff\ bmx\ credit\ benefits\ package|staff\ bmx\ credit\ benefit\ scheme|staff\ bmx\ credit\ benefits\ scheme|staff\ bmx\ credit\ benefit\ perk|staff\ bmx\ credit\ benefits\ perk|employee\ bmx\ credit\ benefits\ plan|employee\ bmx\ credit\ benefit\ package|employee\ bmx\ credit\ benefits\ package|employee\ bmx\ credit\ benefit\ scheme|employee\ bmx\ credit\ benefits\ scheme|employee\ bmx\ credit\ benefit\ perk|employee\ bmx\ credit\ benefits\ perk|monthly\ bmx\ credit\ benefit\ scheme|monthly\ bmx\ credit\ benefits\ scheme|monthly\ bmx\ credit\ benefit\ perk|monthly\ bmx\ credit\ benefits\ perk|annual\ bmx\ credit\ benefits\ program|annual\ bmx\ credit\ benefits\ plan|annual\ bmx\ credit\ benefits\ package|annual\ bmx\ credit\ benefit\ scheme|annual\ bmx\ credit\ benefits\ scheme|annual\ bmx\ credit\ benefit\ perk|annual\ bmx\ credit\ benefits\ perk|generous\ bmx\ credit\ benefits\ plan|generous\ bmx\ credit\ benefits\ package|generous\ bmx\ credit\ benefit\ scheme|generous\ bmx\ credit\ benefits\ scheme|generous\ bmx\ credit\ benefit\ perk|generous\ bmx\ credit\ benefits\ perk|paid\ bmx\ credit\ benefit\ program|paid\ bmx\ credit\ benefits\ program|paid\ bmx\ credit\ benefit\ plan|paid\ bmx\ credit\ benefits\ plan|paid\ bmx\ credit\ benefit\ package|paid\ bmx\ credit\ benefits\ package|paid\ bmx\ credit\ benefit\ scheme|paid\ bmx\ credit\ benefits\ scheme|paid\ bmx\ credit\ benefit\ perk|paid\ bmx\ credit\ benefits\ perk|includes\ bmx\ credit\ benefits\ program|includes\ bmx\ credit\ benefit\ plan|includes\ bmx\ credit\ benefits\ plan|includes\ bmx\ credit\ benefit\ package|includes\ bmx\ credit\ benefits\ package|includes\ bmx\ credit\ benefit\ scheme|includes\ bmx\ credit\ benefits\ scheme|includes\ bmx\ credit\ benefit\ perk|includes\ bmx\ credit\ benefits\ perk|with\ bmx\ credit\ benefit\ program|with\ bmx\ credit\ benefits\ program|with\ bmx\ credit\ benefit\ plan|with\ bmx\ credit\ benefits\ plan|with\ bmx\ credit\ benefit\ package|with\ bmx\ credit\ benefits\ package|with\ bmx\ credit\ benefit\ scheme|with\ bmx\ credit\ benefits\ scheme|with\ bmx\ credit\ benefit\ perk|with\ bmx\ credit\ benefits\ perk|bmx\ credit\ benefit\ for\ fiances|bmx\ credit\ benefits\ for\ fiances|bmx\ credit\ benefit\ for\ fiancees|bmx\ credit\ benefits\ for\ fiancees|bmx\ credit\ benefit\ for\ roommates|bmx\ credit\ benefits\ for\ roommates|bmx\ credit\ benefit\ for\ housemates|bmx\ credit\ benefits\ for\ housemates|bmx\ credit\ benefit\ for\ neighbors|bmx\ credit\ benefits\ for\ neighbors|bmx\ credit\ benefit\ for\ neighbours|bmx\ credit\ benefits\ for\ neighbours|bmx\ credit\ benefit\ for\ guests|bmx\ credit\ benefits\ for\ guests|bmx\ credit\ benefit\ for\ visitors|bmx\ credit\ benefits\ for\ visitors|bmx\ credit\ benefit\ lounge|bmx\ credit\ benefits\ lounge|bmx\ credit\ benefit\ room|bmx\ credit\ benefits\ room|bmx\ credit\ benefit\ space|bmx\ credit\ benefits\ space|bmx\ credit\ benefit\ area|bmx\ credit\ benefits\ area|bmx\ credit\ benefit\ zone|bmx\ credit\ benefits\ zone|bmx\ credit\ benefit\ corner|bmx\ credit\ benefits\ corner|bmx\ credit\ benefit\ hub|bmx\ credit\ benefits\ hub|bmx\ credit\ benefit\ club|bmx\ credit\ benefits\ club|bmx\ credit\ benefit\ \$4000|bmx\ credit\ benefits\ \$4000|bmx\ credit\ benefit\ worth\ \$4000|bmx\ credit\ benefits\ worth\ \$4000|bmx\ credit\ benefit\ up\ to\ \$4000|bmx\ credit\ benefits\ up\ to\ \$4000|bmx\ credit\ benefit\ \$725|bmx\ credit\ benefits\ \$725|bmx\ credit\ benefit\ \$775|bmx\ credit\ benefits\ \$775|bmx\ credit\ benefit\ every\ fortnight|bmx\ credit\ benefits\ every\ fortnight|bmx\ credit\ benefit\ fortnightly|bmx\ credit\ benefits\ fortnightly|bmx\ credit\ benefit\ biweekly|bmx\ credit\ benefits\ biweekly|bmx\ credit\ benefit\ every\ two\ weeks|bmx\ credit\ benefits\ every\ two\ weeks|bmx\ credit\ benefit\ every\ two\ months|bmx\ credit\ benefits\ every\ two\ months|bmx\ credit\ benefit\~|bmx\ credit\ benefits\~|bmx\ credit\ benefit\*|bmx\ credit\ benefits\*|bmx\ credit\ benefit\ for\ landlords|bmx\ credit\ benefits\ for\ landlords|bmx\ credit\ benefit\ for\ landladies|bmx\ credit\ benefits\ for\ landladies|bmx\ credit\ benefit\ for\ tenants|bmx\ credit\ benefits\ for\ tenants|bmx\ credit\ benefit\ for\ renters|bmx\ credit\ benefits\ for\ renters|bmx\ credit\ benefit\ for\ homeowners|bmx\ credit\ benefits\ for\ homeowners|bmx\ credit\ benefit\ for\ residents|bmx\ credit\ benefits\ for\ residents|bmx\ credit\ benefit\ for\ occupants|bmx\ credit\ benefits\ for\ occupants|bmx\ credit\ benefit\ for\ dwellers|bmx\ credit\ benefits\ for\ dwellers|bmx\ credit\ benefit\ for\ lodgers|bmx\ credit\ benefits\ for\ lodgers|bmx\ credit\ benefit\ for\ boarders|bmx\ credit\ benefits\ for\ boarders|bmx\ credit\ benefit\ arena|bmx\ credit\ benefits\ arena|bmx\ credit\ benefit\ stadium|bmx\ credit\ benefits\ stadium|bmx\ credit\ benefit\ venue|bmx\ credit\ benefits\ venue|bmx\ credit\ benefit\ campus|bmx\ credit\ benefits\ campus|bmx\ credit\ benefit\ facility|bmx\ credit\ benefits\ facility|bmx\ credit\ benefit\ complex|bmx\ credit\ benefits\ complex|bmx\ credit\ benefit\ pavilion|bmx\ credit\ benefits\ pavilion|bmx\ credit\ benefit\ terrace|bmx\ credit\ benefits\ terrace|bmx\ credit\ benefit\ balcony|bmx\ credit\ benefits\ balcony|bmx\ credit\ benefit\ deck|bmx\ credit\ benefits\ deck|bmx\ credit\ benefit\ patio|bmx\ credit\ benefits\ patio|bmx\ credit\ benefit\ \$4500|bmx\ credit\ benefits\ \$4500|bmx\ credit\ benefit\ worth\ \$4500|bmx\ credit\ benefits\ worth\ \$4500|bmx\ credit\ benefit\ up\ to\ \$4500|bmx\ credit\ benefits\ up\ to\ \$4500|bmx\ credit\ benefit\ \$825|bmx\ credit\ benefits\ \$825|bmx\ credit\ benefit\ \$875|bmx\ credit\ benefits\ \$875|bmx\ credit\ benefit\ each\ quarter|bmx\ credit\ benefits\ each\ quarter|bmx\ credit\ benefit\ per\ quarter|bmx\ credit\ benefits\ per\ quarter|bmx\ credit\ benefit\ every\ semester|bmx\ credit\ benefits\ every\ semester|bmx\ credit\ benefit\ each\ semester|bmx\ credit\ benefits\ each\ semester|bmx\ credit\ benefit\ per\ semester|bmx\ credit\ benefits\ per\ semester|bmx\ credit\ benefit\ every\ trimester|bmx\ credit\ benefits\ every\ trimester|bmx\ credit\ benefit\^|bmx\ credit\ benefits\^|bmx\ credit\ benefit\#|bmx\ credit\ benefits\#|bmx\ credit\ benefit@|bmx\ credit\ benefits@|•bmx\ credit\ benefit|•bmx\ credit\ benefits|\*\ bmx\ credit\ benefit|\*\ bmx\ credit\ benefits|>\ bmx\ credit\ benefit|>\ bmx\ credit\ benefits|—\ bmx\ credit\ benefit|—\ bmx\ credit\ benefits|–\ bmx\ credit\ benefit|–\ bmx\ credit\ benefits|enjoy\ bmx\ credit\ benefit|enjoy\ bmx\ credit\ benefits|enjoy\ bmx\ credit\ benefit\ program|enjoy\ bmx\ credit\ benefits\ program|get\ bmx\ credit\ benefit|get\ bmx\ credit\ benefits|get\ bmx\ credit\ benefit\ program|get\ bmx\ credit\ benefits\ program|receive\ bmx\ credit\ benefit|receive\ bmx\ credit\ benefits|receive\ bmx\ credit\ benefit\ program|receive\ bmx\ credit\ benefits\ program|offering\ bmx\ credit\ benefit|offering\ bmx\ credit\ benefits|offering\ bmx\ credit\ benefit\ program|offering\ bmx\ credit\ benefits\ program|providing\ bmx\ credit\ benefit|providing\ bmx\ credit\ benefits|providing\ bmx\ credit\ benefit\ program|providing\ bmx\ credit\ benefits\ program|featuring\ bmx\ credit\ benefit|featuring\ bmx\ credit\ benefits|featuring\ bmx\ credit\ benefit\ program|featuring\ bmx\ credit\ benefits\ program|bmx\ credit\ benefit\ \&\ rewards|bmx\ credit\ benefits\ \&\ rewards|bmx\ credit\ benefit\ \+\ rewards|bmx\ credit\ benefits\ \+\ rewards|bmx\ credit\ benefit\ \&\ savings|bmx\ credit\ benefits\ \&\ savings|bmx\ credit\ benefit\ \+\ savings|bmx\ credit\ benefits\ \+\ savings|bmx\ credit\ benefit\ \&\ discounts|bmx\ credit\ benefits\ \&\ discounts|bmx\ credit\ benefit\ \+\ discounts|bmx\ credit\ benefits\ \+\ discounts|‹bmx\ credit\ benefit›|‹bmx\ credit\ benefits›|„bmx\ credit\ benefit“|„bmx\ credit\ benefits“|〈bmx\ credit\ benefit〉|〈bmx\ credit\ benefits〉|​bmx\ credit\ benefit|​bmx\ credit\ benefits|bmx\ credit\ benefit​|bmx\ credit\ benefits​|⁠bmx\ credit\ benefit|⁠bmx\ credit\ benefits|bmx\ credit\ benefit⁠|bmx\ credit\ benefits⁠|﻿bmx\ credit\ benefit|﻿bmx\ credit\ benefits|bmx\ credit\ benefit﻿|bmx\ credit\ benefits﻿|great\ bmx\ credit\ benefit|great\ bmx\ credit\ benefits|great\ bmx\ credit\ benefit\ program|discounted\ bmx\ credit\ benefit|discounted\ bmx\ credit\ benefits|discounted\ bmx\ credit\ benefit\ program|employer\-paid\ bmx\ credit\ benefit|employer\-paid\ bmx\ credit\ benefits|employer\-paid\ bmx\ credit\ benefit\ program|company\-paid\ bmx\ credit\ benefit|company\-paid\ bmx\ credit\ benefits|company\-paid\ bmx\ credit\ benefit\ program|exclusive\ bmx\ credit\ benefit|exclusive\ bmx\ credit\ benefits|exclusive\ bmx\ credit\ benefit\ program|premium\ bmx\ credit\ benefit|premium\ bmx\ credit\ benefits|premium\ bmx\ credit\ benefit\ program|bmx\ credit\ benefit\ after\ probation|bmx\ credit\ benefits\ after\ probation|bmx\ credit\ benefit\ for\ part\-time\ employees|bmx\ credit\ benefits\ for\ part\-time\ employees|bmx\ credit\ benefit\ for\ full\-time\ employees|bmx\ credit\ benefits\ for\ full\-time\ employees|bmx\ credit\ benefit\?\?|bmx\ credit\ benefits\?\?|bmx\ credit\ benefits!\?|bmx\ credit\ benefit\ for\ customers|bmx\ credit\ benefits\ for\ customers|bmx\ credit\ benefit\ for\ clients|bmx\ credit\ benefits\ for\ clients|bmx\ credit\ benefits\ for\ members|bmx\ credit\ benefit\ for\ subscribers|bmx\ credit\ benefits\ for\ subscribers|bmx\ credit\ benefit\ for\ patrons|bmx\ credit\ benefits\ for\ patrons|bmx\ credit\ benefit\ for\ shoppers|bmx\ credit\ benefits\ for\ shoppers|bmx\ credit\ benefit\ for\ buyers|bmx\ credit\ benefits\ for\ buyers|bmx\ credit\ benefit\ for\ users|bmx\ credit\ benefits\ for\ users|bmx\ credit\ benefit\ studio|bmx\ credit\ benefits\ studio|bmx\ credit\ benefit\ gymnasium|bmx\ credit\ benefits\ gymnasium|bmx\ credit\ benefit\ courtyard|bmx\ credit\ benefits\ courtyard|bmx\ credit\ benefit\ garden|bmx\ credit\ benefits\ garden|bmx\ credit\ benefit\ rooftop|bmx\ credit\ benefits\ rooftop|bmx\ credit\ benefit\ clubhouse|bmx\ credit\ benefits\ clubhouse|bmx\ credit\ benefit\ lodge|bmx\ credit\ benefits\ lodge|bmx\ credit\ benefit\ resort|bmx\ credit\ benefits\ resort|bmx\ credit\ benefit\ \$5000|bmx\ credit\ benefits\ \$5000|bmx\ credit\ benefit\ worth\ \$5000|bmx\ credit\ benefits\ worth\ \$5000|bmx\ credit\ benefit\ up\ to\ \$5000|bmx\ credit\ benefits\ up\ to\ \$5000|bmx\ credit\ benefit\ \$925|bmx\ credit\ benefits\ \$925|bmx\ credit\ benefit\ \$975|bmx\ credit\ benefits\ \$975|bmx\ credit\ benefit\ per\ annum|bmx\ credit\ benefits\ per\ annum|bmx\ credit\ benefit\ each\ trimester|bmx\ credit\ benefits\ each\ trimester|bmx\ credit\ benefit\ per\ trimester|bmx\ credit\ benefits\ per\ trimester|bmx\ credit\ benefit\ every\ academic\ year|bmx\ credit\ benefits\ every\ academic\ year|bmx\ credit\ benefit\ each\ academic\ year|bmx\ credit\ benefits\ each\ academic\ year|claim\ bmx\ credit\ benefit|claim\ bmx\ credit\ benefits|redeem\ bmx\ credit\ benefit|redeem\ bmx\ credit\ benefits|unlock\ bmx\ credit\ benefit|unlock\ bmx\ credit\ benefits|access\ bmx\ credit\ benefit|access\ bmx\ credit\ benefits|explore\ bmx\ credit\ benefit|explore\ bmx\ credit\ benefits|discover\ bmx\ credit\ benefit|discover\ bmx\ credit\ benefits|bmx\ credit\ benefit\ \&\ bonuses|bmx\ credit\ benefits\ \&\ bonuses|bmx\ credit\ benefit\ \+\ bonuses|bmx\ credit\ benefits\ \+\ bonuses|bmx\ credit\ benefit\ \&\ offers|bmx\ credit\ benefits\ \&\ offers|bmx\ credit\ benefit\ \+\ offers|bmx\ credit\ benefits\ \+\ offers|bmx\ credit\ benefit\ \&\ deals|bmx\ credit\ benefits\ \&\ deals|bmx\ credit\ benefit\ \+\ deals|bmx\ credit\ benefits\ \+\ deals|《bmx\ credit\ benefit》|《bmx\ credit\ benefits》|「bmx\ credit\ benefit」|「bmx\ credit\ benefits」|【bmx\ credit\ benefit】|【bmx\ credit\ benefits】|bmx\ credit\ benefit%|bmx\ credit\ benefits%|amazing\ bmx\ credit\ benefit|amazing\ bmx\ credit\ benefits|amazing\ bmx\ credit\ benefit\ program|wonderful\ bmx\ credit\ benefit|wonderful\ bmx\ credit\ benefits|wonderful\ bmx\ credit\ benefit\ program|outstanding\ bmx\ credit\ benefit|outstanding\ bmx\ credit\ benefits|outstanding\ bmx\ credit\ benefit\ program|exceptional\ bmx\ credit\ benefit|exceptional\ bmx\ credit\ benefits|exceptional\ bmx\ credit\ benefit\ program|special\ bmx\ credit\ benefit|special\ bmx\ credit\ benefits|special\ bmx\ credit\ benefit\ program|unique\ bmx\ credit\ benefit|unique\ bmx\ credit\ benefits|unique\ bmx\ credit\ benefit\ program|\$200\ bmx\ credit\ benefit|\$200\ bmx\ credit\ benefits|\$500\ bmx\ credit\ benefit|\$500\ bmx\ credit\ benefits|bmx\ credit\ benefit\ up\ to\ \$500|bmx\ credit\ benefits\ up\ to\ \$500|bmx\ credit\ benefit\ on\ fridays|bmx\ credit\ benefits\ on\ fridays|bmx\ credit\ benefit\ on\ weekends|bmx\ credit\ benefits\ on\ weekends|bmx\ credit\ benefit\ every\ friday|bmx\ credit\ benefit\ each\ friday|bmx\ credit\ benefit\ for\ athletes|bmx\ credit\ benefits\ for\ athletes|bmx\ credit\ benefit\ for\ players|bmx\ credit\ benefits\ for\ players|bmx\ credit\ benefit\ for\ coaches|bmx\ credit\ benefits\ for\ coaches|bmx\ credit\ benefit\ for\ referees|bmx\ credit\ benefits\ for\ referees|bmx\ credit\ benefit\ for\ spectators|bmx\ credit\ benefits\ for\ spectators|bmx\ credit\ benefit\ for\ fans|bmx\ credit\ benefits\ for\ fans|bmx\ credit\ benefit\ for\ supporters|bmx\ credit\ benefits\ for\ supporters|bmx\ credit\ benefit\ field|bmx\ credit\ benefits\ field|bmx\ credit\ benefit\ court|bmx\ credit\ benefits\ court|bmx\ credit\ benefit\ pitch|bmx\ credit\ benefits\ pitch|bmx\ credit\ benefit\ rink|bmx\ credit\ benefits\ rink|bmx\ credit\ benefit\ pool|bmx\ credit\ benefits\ pool|bmx\ credit\ benefit\ track|bmx\ credit\ benefits\ track|bmx\ credit\ benefit\ trail|bmx\ credit\ benefits\ trail|bmx\ credit\ benefit\ beach|bmx\ credit\ benefits\ beach|bmx\ credit\ benefit\ \$5500|bmx\ credit\ benefits\ \$5500|bmx\ credit\ benefit\ worth\ \$5500|bmx\ credit\ benefits\ worth\ \$5500|bmx\ credit\ benefit\ up\ to\ \$5500|bmx\ credit\ benefits\ up\ to\ \$5500|bmx\ credit\ benefit\ \$1025|bmx\ credit\ benefits\ \$1025|bmx\ credit\ benefit\ \$1075|bmx\ credit\ benefits\ \$1075|bmx\ credit\ benefit\ each\ season|bmx\ credit\ benefits\ each\ season|bmx\ credit\ benefit\ per\ season|bmx\ credit\ benefits\ per\ season|bmx\ credit\ benefit\ every\ term|bmx\ credit\ benefits\ every\ term|bmx\ credit\ benefit\ each\ term|bmx\ credit\ benefits\ each\ term|bmx\ credit\ benefit\ per\ term|bmx\ credit\ benefits\ per\ term|join\ bmx\ credit\ benefit|join\ bmx\ credit\ benefits|try\ bmx\ credit\ benefit|try\ bmx\ credit\ benefits|book\ bmx\ credit\ benefit|book\ bmx\ credit\ benefits|reserve\ bmx\ credit\ benefit|reserve\ bmx\ credit\ benefits|schedule\ bmx\ credit\ benefit|schedule\ bmx\ credit\ benefits|attend\ bmx\ credit\ benefit|attend\ bmx\ credit\ benefits|bmx\ credit\ benefit\ \&\ prizes|bmx\ credit\ benefits\ \&\ prizes|bmx\ credit\ benefit\ \+\ prizes|bmx\ credit\ benefits\ \+\ prizes|bmx\ credit\ benefit\ \&\ gifts|bmx\ credit\ benefits\ \&\ gifts|bmx\ credit\ benefit\ \+\ gifts|bmx\ credit\ benefits\ \+\ gifts|bmx\ credit\ benefit\ \&\ treats|bmx\ credit\ benefits\ \&\ treats|bmx\ credit\ benefit\ \+\ treats|bmx\ credit\ benefits\ \+\ treats|〔bmx\ credit\ benefit〕|〔bmx\ credit\ benefits〕|『bmx\ credit\ benefit』|『bmx\ credit\ benefits』|bmx\ credit\ benefit_|bmx\ credit\ benefits_|bmx\ credit\ benefit>|bmx\ credit\ benefits>|our\ weekly\ bmx\ credit\ benefit|our\ weekly\ bmx\ credit\ benefits|our\ monthly\ bmx\ credit\ benefit|our\ monthly\ bmx\ credit\ benefits|bmx\ credit\ benefits\ of\ \$75|weekly\ bmx\ credit\ benefits\ package|bmx\ credit\ benefit\ for\ casual\ staff|bmx\ credit\ benefits\ for\ casual\ staff|bmx\ credit\ benefit\ for\ agency\ staff|bmx\ credit\ benefits\ for\ agency\ staff|bmx\ credit\ benefit\ for\ associates|bmx\ credit\ benefits\ for\ associates|bmx\ credit\ benefit\ for\ consultants|bmx\ credit\ benefits\ for\ consultants|bmx\ credit\ benefit\ for\ bar\ staff|bmx\ credit\ benefits\ for\ bar\ staff|bmx\ credit\ benefit\ for\ leadership|bmx\ credit\ benefits\ for\ leadership|bmx\ credit\ benefit\ for\ supervisors|bmx\ credit\ benefits\ for\ supervisors|bmx\ credit\ benefit\ of\ 200\ dollars|bmx\ credit\ benefits\ of\ 200\ dollars|bmx\ credit\ benefit\ for\ employees\ only|bmx\ credit\ benefits\ for\ employees\ only|bmx\ credit\ benefit\ up\ to\ \$50|bmx\ credit\ benefits\ up\ to\ \$50|bmx\ credit\ benefit\ \$50|bmx\ credit\ benefits\ \$50|bmx\ credit\ benefit\ \-\ free|bmx\ credit\ benefits\ \-\ free|bmx\ credit\ benefit\ starting\ now|bmx\ credit\ benefits\ starting\ now|unlimited\ bmx\ credit\ benefit|unlimited\ bmx\ credit\ benefits|unlimited\ bmx\ credit\ benefit\ program|full\ bmx\ credit\ benefit|full\ bmx\ credit\ benefits|full\ bmx\ credit\ benefit\ program|comprehensive\ bmx\ credit\ benefit|comprehensive\ bmx\ credit\ benefits|comprehensive\ bmx\ credit\ benefit\ program|onsite\ bmx\ credit\ benefit|onsite\ bmx\ credit\ benefits|onsite\ bmx\ credit\ benefit\ program|on\-site\ bmx\ credit\ benefit|on\-site\ bmx\ credit\ benefits|on\-site\ bmx\ credit\ benefit\ program|bmx\ credit\ benefit\ programme|bmx\ credit\ benefits\ programme|bmx\ credit\ benefit\ programmes|bmx\ credit\ benefit\ \(annual\)|bmx\ credit\ benefits\ \(annual\)|bmx\ credit\ benefit\ covered|bmx\ credit\ benefits\ covered|bmx\ credit\ benefit\ upon\ joining|bmx\ credit\ benefits\ upon\ joining|bmx\ credit\ benefit\ on\ joining|bmx\ credit\ benefit\ when\ you\ join|bmx\ credit\ benefit\ program:|bmx\ credit\ benefit\ program\?|bmx\ credit\ benefits\ program:|\*\*bmx\ credit\ benefit\ program\*\*|\*bmx\ credit\ benefit\ program\*|bmx\ credit\ benefit\ deals|bmx\ credit\ benefit\ offers|bmx\ credit\ benefits\ deals|bmx\ credit\ benefits\ offers|bmx\ credit\ benefit\ included\?|bmx\ credit\ benefits\ included\?|bmx\ credit\ benefit\ guaranteed|bmx\ credit\ benefits\ guaranteed|bmx\ credit\ benefit\ on\ us|bmx\ credit\ benefits\ on\ us|bmx\ credit\ benefit\ too|bmx\ credit\ benefits\ too|bmx\ credit\ benefit\ in\ pay|bmx\ credit\ benefits\ in\ pay|bmx\ credit\ benefit\ \(level\ 2\)|bmx\ credit\ benefits\ \(level\ 2\)|bmx\ credit\ benefit\ level\ 2|bmx\ credit\ benefits\ level\ 2|bmx\ credit\ benefit\ \(level\ 3\)|bmx\ credit\ benefit\ level\ 3|bmx\ credit\ benefit\ \(optional\)|bmx\ credit\ benefits\ \(optional\)|bmx\ credit\ benefit\ \(voluntary\)|bmx\ credit\ benefits\ \(voluntary\)|bmx\ credit\ benefit\ \(elective\)|bmx\ credit\ benefits\ \(elective\)|bmx\ credit\ benefit\ \(extra\)|bmx\ credit\ benefits\ \(extra\)|bmx\ credit\ benefit\ \(bonus\)|bmx\ credit\ benefits\ \(bonus\)|bmx\ credit\ benefit\ \(additional\)|bmx\ credit\ benefits\ \(additional\)|bmx\ credit\ benefit\ \(available\)|bmx\ credit\ benefits\ \(available\)|bmx\ credit\ benefit\ \(offered\)|bmx\ credit\ benefits\ \(offered\)|bmx\ credit\ benefit\ \(provided\)|bmx\ credit\ benefits\ \(provided\)|bmx\ credit\ benefit\ \(complimentary\)|bmx\ credit\ benefits\ \(complimentary\)|bmx\ credit\ benefit\ \(free\ of\ charge\)|bmx\ credit\ benefits\ \(free\ of\ charge\)|bmx\ credit\ benefit\ \(at\ no\ cost\)|bmx\ credit\ benefits\ \(at\ no\ cost\)|bmx\ credit\ benefit\ \(where\ applicable\)|bmx\ credit\ benefits\ \(where\ applicable\)|bmx\ credit\ benefit\ \(subject\ to\ availability\)|bmx\ credit\ benefits\ \(subject\ to\ availability\)|bmx\ credit\ benefit\ \(terms\ apply\)|bmx\ credit\ benefits\ \(terms\ apply\)|bmx\ credit\ benefit\ optional|bmx\ credit\ benefits\ optional|optional\ bmx\ credit\ benefit|optional\ bmx\ credit\ benefits|bmx\ credit\ optional\ benefit|bmx\ credit\ optional\ benefits|bmx\ credit\ benefit\ as\ an\ extra|bmx\ credit\ benefits\ as\ an\ extra|bmx\ credit\ benefit\ as\ a\ bonus|bmx\ credit\ benefits\ as\ a\ bonus|bmx\ credit\ benefit\ where\ applicable|bmx\ credit\ benefits\ where\ applicable|bmx\ credit\ benefit\ subject\ to\ availability|bmx\ credit\ benefits\ subject\ to\ availability|bmx\ credit\ benefit\ terms\ apply|bmx\ credit\ benefits\ terms\ apply|bmx\ credit\ benefit\ at\ no\ extra\ cost|bmx\ credit\ benefits\ at\ no\ extra\ cost|bmx\ credit\ benefit\ free\ of\ charge|bmx\ credit\ benefits\ free\ of\ charge|bmx\ credit\ benefit\ at\ no\ charge|bmx\ credit\ benefits\ at\ no\ charge|bmx\ credit\ benefit\ as\ part\ of\ compensation|bmx\ credit\ benefits\ as\ part\ of\ compensation|bmx\ credit\ benefit\ available\ now|bmx\ credit\ benefits\ available\ now|bmx\ credit\ benefit\ to\ employees|bmx\ credit\ benefits\ to\ employees|bmx\ credit\ benefit\ offering|bmx\ credit\ benefits\ offering|bmx\ credit\ benefit\ as\ well|bmx\ credit\ benefits\ as\ well|bmx\ credit\ benefit\ daily|bmx\ credit\ benefits\ daily|bmx\ credit\ benefit\ at\ work|bmx\ credit\ benefits\ at\ work|bmx\ credit\ benefit\ on\ site|bmx\ credit\ benefits\ on\ site|bmx\ credit\ benefit\ program\ at\ work|bmx\ credit\ benefit\ program\ on\ site|bmx\ credit\ benefit—included|bmx\ credit\ benefits—included|bmx\ credit\ benefit\ \&\ program|bmx\ credit\ benefits\ \&\ program|bmx\ credit\ benefit\ \(no\ cost\)|bmx\ credit\ benefits\ \(no\ cost\)|bmx\ credit\ benefit\ for\ the\ season|bmx\ credit\ benefits\ for\ the\ season|bmx\ credit\ benefit\ annual|bmx\ credit\ benefits\ annual|eligible\ for\ bmx\ credit\ benefit|eligible\ for\ bmx\ credit\ benefits|bmx\ credit\ benefit\ eligible|bmx\ credit\ benefits\ eligible|free\ bmx\ credit\ benefit\ \(optional\)|free\ bmx\ credit\ benefits\ \(optional\)|bmx\ credit\ benefit\ \(perk\)|bmx\ credit\ benefits\ \(perk\)|bmx\ credit\ benefit\ \(yearly\)|bmx\ credit\ benefits\ \(yearly\)|bmx\ credit\ benefit\ \(seasonal\)|bmx\ credit\ benefits\ \(seasonal\)|bmx\ credit\ benefit\ \(unlimited\)|bmx\ credit\ benefits\ \(unlimited\)|bmx\ credit\ benefit\ \(for\ all\)|bmx\ credit\ benefits\ \(for\ all\)|bmx\ credit\ benefit\ \(season\)|bmx\ credit\ benefits\ \(season\)|bmx\ credit\ benefit\ for\ cousin|bmx\ credit\ benefits\ for\ cousin|bmx\ credit\ benefit\ for\ son|bmx\ credit\ benefits\ for\ son|bmx\ credit\ benefit\ for\ daughter|bmx\ credit\ benefits\ for\ daughter|bmx\ credit\ benefit\ for\ brother|bmx\ credit\ benefits\ for\ brother|bmx\ credit\ benefit\ for\ sister|bmx\ credit\ benefits\ for\ sister|bmx\ credit\ benefit\ for\ husband|bmx\ credit\ benefits\ for\ husband|bmx\ credit\ benefit\ for\ wife|bmx\ credit\ benefits\ for\ wife|bmx\ credit\ benefit\ for\ niece|bmx\ credit\ benefits\ for\ niece|bmx\ credit\ benefit\ for\ nephew|bmx\ credit\ benefits\ for\ nephew|bmx\ credit\ benefit\ for\ uncle|bmx\ credit\ benefits\ for\ uncle|bmx\ credit\ benefit\ for\ aunt|bmx\ credit\ benefits\ for\ aunt|bmx\ credit\ benefit\ for\ grandchild|bmx\ credit\ benefits\ for\ grandchild|bmx\ credit\ benefit\ for\ sibling|bmx\ credit\ benefits\ for\ sibling|bmx\ credit\ benefit\ for\ parent|bmx\ credit\ benefits\ for\ parent|bmx\ credit\ benefit\ for\ mother|bmx\ credit\ benefits\ for\ mother|bmx\ credit\ benefit\ for\ father|bmx\ credit\ benefits\ for\ father|bmx\ credit\ benefit\ for\ child|bmx\ credit\ benefits\ for\ child|bmx\ credit\ benefit\ for\ spouse|bmx\ credit\ benefits\ for\ spouse|bmx\ credit\ benefit\ for\ partner|bmx\ credit\ benefits\ for\ partner|bmx\ credit\ benefit\ for\ dependent|bmx\ credit\ benefits\ for\ dependent|bmx\ credit\ benefit\ for\ retiree|bmx\ credit\ benefits\ for\ retiree|bmx\ credit\ benefit\ for\ veteran|bmx\ credit\ benefits\ for\ veteran|bmx\ credit\ benefit\ for\ senior|bmx\ credit\ benefits\ for\ senior|bmx\ credit\ benefit\ for\ grandparent|bmx\ credit\ benefits\ for\ grandparent|bmx\ credit\ benefit\ for\ toddler|bmx\ credit\ benefits\ for\ toddler|bmx\ credit\ benefit\ for\ infant|bmx\ credit\ benefits\ for\ infant|bmx\ credit\ benefit\ for\ baby|bmx\ credit\ benefits\ for\ baby|bmx\ credit\ benefit\ for\ teen|bmx\ credit\ benefits\ for\ teen|bmx\ credit\ benefit\ for\ teenager|bmx\ credit\ benefits\ for\ teenager|bmx\ credit\ benefit\ for\ adult|bmx\ credit\ benefits\ for\ adult|bmx\ credit\ benefit\ for\ woman|bmx\ credit\ benefits\ for\ woman|bmx\ credit\ benefit\ for\ man|bmx\ credit\ benefits\ for\ man|bmx\ credit\ benefit\ for\ girl|bmx\ credit\ benefits\ for\ girl|bmx\ credit\ benefit\ for\ boy|bmx\ credit\ benefits\ for\ boy|bmx\ credit\ benefit\ for\ your\ family|bmx\ credit\ benefits\ for\ your\ family|bmx\ credit\ benefit\ for\ family|bmx\ credit\ benefits\ for\ family|bmx\ credit\ benefit\ for\ your\ friends|bmx\ credit\ benefits\ for\ your\ friends|bmx\ credit\ benefit\ program\ included|bmx\ credit\ benefits\ program\ included|bmx\ credit\ benefit\ package\ included|bmx\ credit\ benefits\ package\ included|bmx\ credit\ benefit\ plan\ included|bmx\ credit\ benefits\ plan\ included|bmx\ credit\ benefit\ for\ coworkers|bmx\ credit\ benefits\ for\ coworkers|bmx\ credit\ benefit\ for\ co\-workers|bmx\ credit\ benefits\ for\ co\-workers|bmx\ credit\ benefit\ for\ coworker|bmx\ credit\ benefits\ for\ coworker|bmx\ credit\ benefit\ tomorrow|bmx\ credit\ benefits\ tomorrow|bmx\ credit\ benefit\ forever|bmx\ credit\ benefits\ forever|bmx\ credit\ benefit\ plus|bmx\ credit\ benefits\ plus|bmx\ credit\ benefit\ tonight|bmx\ credit\ benefits\ tonight|bmx\ credit\ benefit\ always|bmx\ credit\ benefits\ always|bmx\ credit\ benefit\ gym|bmx\ credit\ benefits\ gym|bmx\ credit\ benefit\ \(gym\)|bmx\ credit\ benefits\ \(gym\)|bmx\ credit\ benefit\ for\ friend|bmx\ credit\ benefits\ for\ friend|bmx\ credit\ benefit\ for\ friends|bmx\ credit\ benefits\ for\ friends|bmx\ credit\ benefit\ for\ grandma|bmx\ credit\ benefits\ for\ grandma|bmx\ credit\ benefit\ for\ grandpa|bmx\ credit\ benefits\ for\ grandpa|bmx\ credit\ benefit\ for\ roommate|bmx\ credit\ benefits\ for\ roommate|bmx\ credit\ benefit\ for\ boyfriend|bmx\ credit\ benefits\ for\ boyfriend|bmx\ credit\ benefit\ for\ girlfriend|bmx\ credit\ benefits\ for\ girlfriend|bmx\ credit\ benefit\ of\ \$650|bmx\ credit\ benefits\ of\ \$650|bmx\ credit\ benefit\ worth\ \$650|bmx\ credit\ benefits\ worth\ \$650|bmx\ credit\ benefit\ up\ to\ \$650|bmx\ credit\ benefits\ up\ to\ \$650|bmx\ credit\ benefit\ \$650|bmx\ credit\ benefits\ \$650|bmx\ credit\ benefit\ of\ \$750|bmx\ credit\ benefits\ of\ \$750|bmx\ credit\ benefit\ worth\ \$750|bmx\ credit\ benefits\ worth\ \$750|bmx\ credit\ benefit\ up\ to\ \$750|bmx\ credit\ benefits\ up\ to\ \$750|bmx\ credit\ benefit\ \$750|bmx\ credit\ benefits\ \$750|bmx\ credit\ benefit\ of\ \$850|bmx\ credit\ benefits\ of\ \$850|bmx\ credit\ benefit\ worth\ \$850|bmx\ credit\ benefits\ worth\ \$850|bmx\ credit\ benefit\ up\ to\ \$850|bmx\ credit\ benefits\ up\ to\ \$850|bmx\ credit\ benefit\ \$850|bmx\ credit\ benefits\ \$850|bmx\ credit\ benefit\ \(pool\)|bmx\ credit\ benefits\ \(pool\)|bmx\ credit\ benefit\ \(court\)|bmx\ credit\ benefits\ \(court\)|bmx\ credit\ benefit\ \(field\)|bmx\ credit\ benefits\ \(field\)|bmx\ credit\ benefit\ \(track\)|bmx\ credit\ benefits\ \(track\)|bmx\ credit\ benefit\ \(rink\)|bmx\ credit\ benefits\ \(rink\)|bmx\ credit\ benefit\ \(studio\)|bmx\ credit\ benefits\ \(studio\)|bmx\ credit\ benefit"|bmx\ credit\ benefits"|bmx\ credit\ benefit'|bmx\ credit\ benefits'|bmx\ credit\ benefit\]|bmx\ credit\ benefits\]|bmx\ credit\ benefit\}|bmx\ credit\ benefits\}|bmx\ credit\ benefit”|bmx\ credit\ benefits”|bmx\ credit\ benefit’|bmx\ credit\ benefits’|bmx\ credit\ benefit»|bmx\ credit\ benefits»|employer\ bmx\ credit\ benefit|employer\ bmx\ credit\ benefits|bmx\ credit\ benefit\ paid|bmx\ credit\ benefits\ paid|bmx\ credit\ benefit\ quarterly|bmx\ credit\ benefits\ quarterly|bmx\ credit\ benefit\ 2x\ a\ month|bmx\ credit\ benefits\ 2x\ a\ month|bmx\ credit\ benefit\ 2x\ per\ month|bmx\ credit\ benefits\ 2x\ per\ month|bmx\ credit\ benefit\ 2x\ monthly|bmx\ credit\ benefits\ 2x\ monthly|\-\ bmx\ credit\ benefit|\-\ bmx\ credit\ benefits|•\ bmx\ credit\ benefit|•\ bmx\ credit\ benefits|·\ bmx\ credit\ benefit|·\ bmx\ credit\ benefits|bmx\ credit\ benefit\ —|bmx\ credit\ benefits\ —|bmx\ credit\ benefit\ •|bmx\ credit\ benefits\ •|bmx\ credit\ benefit\ \(sauna\)|bmx\ credit\ benefits\ \(sauna\)|bmx\ credit\ benefit\ \(spa\)|bmx\ credit\ benefits\ \(spa\)|bmx\ credit\ benefit\ sauna|bmx\ credit\ benefits\ sauna|bmx\ credit\ benefit\ spa|bmx\ credit\ benefits\ spa|bmx\ credit\ benefit\ for\ pets|bmx\ credit\ benefits\ for\ pets|bmx\ credit\ benefit\ for\ pet|bmx\ credit\ benefits\ for\ pet|bmx\ credit\ benefit\ plus\ perks|bmx\ credit\ benefits\ plus\ perks|bmx\ credit\ benefit\ plus\ benefits|bmx\ credit\ benefits\ plus\ benefits|bmx\ credit\ benefit\ plus\ extras|bmx\ credit\ benefits\ plus\ extras|bmx\ credit\ benefit\ plus\ rewards|bmx\ credit\ benefits\ plus\ rewards|bmx\ credit\ benefit\ plus\ bonuses|bmx\ credit\ benefits\ plus\ bonuses|bmx\ credit\ benefit\ of\ \$450|bmx\ credit\ benefits\ of\ \$450|bmx\ credit\ benefit\ worth\ \$450|bmx\ credit\ benefits\ worth\ \$450|bmx\ credit\ benefit\ up\ to\ \$450|bmx\ credit\ benefits\ up\ to\ \$450|bmx\ credit\ benefit\ \$450|bmx\ credit\ benefits\ \$450|bmx\ credit\ benefit\ of\ \$550|bmx\ credit\ benefits\ of\ \$550|bmx\ credit\ benefit\ worth\ \$550|bmx\ credit\ benefits\ worth\ \$550|bmx\ credit\ benefit\ up\ to\ \$550|bmx\ credit\ benefits\ up\ to\ \$550|bmx\ credit\ benefit\ \$550|bmx\ credit\ benefits\ \$550|bmx\ credit\ benefit\ of\ \$350|bmx\ credit\ benefits\ of\ \$350|bmx\ credit\ benefit\ worth\ \$350|bmx\ credit\ benefits\ worth\ \$350|bmx\ credit\ benefit\ up\ to\ \$350|bmx\ credit\ benefits\ up\ to\ \$350|bmx\ credit\ benefit\ \$350|bmx\ credit\ benefits\ \$350|\$350\ bmx\ credit\ benefit|\$350\ bmx\ credit\ benefits|up\ to\ \$350\ bmx\ credit\ benefit|up\ to\ \$350\ bmx\ credit\ benefits|bmx\ credit\ benefit\ of\ \$1050|bmx\ credit\ benefits\ of\ \$1050|bmx\ credit\ benefit\ worth\ \$1050|bmx\ credit\ benefits\ worth\ \$1050|bmx\ credit\ benefit\ up\ to\ \$1050|bmx\ credit\ benefits\ up\ to\ \$1050|bmx\ credit\ benefit\ \$1050|bmx\ credit\ benefits\ \$1050|\$1050\ bmx\ credit\ benefit|\$1050\ bmx\ credit\ benefits|up\ to\ \$1050\ bmx\ credit\ benefit|up\ to\ \$1050\ bmx\ credit\ benefits|bmx\ credit\ benefit\ for\ dogs|bmx\ credit\ benefits\ for\ dogs|bmx\ credit\ benefit\ for\ cats|bmx\ credit\ benefits\ for\ cats|bmx\ credit\ benefit\ for\ pet\ owners|bmx\ credit\ benefits\ for\ pet\ owners|bmx\ credit\ benefit\ \(dogs\)|bmx\ credit\ benefits\ \(dogs\)|bmx\ credit\ benefit\ \(cats\)|bmx\ credit\ benefits\ \(cats\)|bmx\ credit\ benefit\ 3x\ a\ month|bmx\ credit\ benefits\ 3x\ a\ month|bmx\ credit\ benefit\ 3x\ per\ month|bmx\ credit\ benefits\ 3x\ per\ month|bmx\ credit\ benefit\ 3x\ monthly|bmx\ credit\ benefits\ 3x\ monthly|bmx\ credit\ benefit\ twice\ per\ month|bmx\ credit\ benefits\ twice\ per\ month|bmx\ credit\ benefit\ once\ per\ month|bmx\ credit\ benefits\ once\ per\ month|bmx\ credit\ benefit\ for\ teams|bmx\ credit\ benefits\ for\ teams|bmx\ credit\ benefit\ for\ the\ teams|bmx\ credit\ benefits\ for\ the\ teams|bmx\ credit\ benefit\ payment|bmx\ credit\ benefits\ payment|bmx\ credit\ benefit\ payments|bmx\ credit\ benefits\ payments|bmx\ credit\ benefit\ contribution|bmx\ credit\ benefits\ contribution|bmx\ credit\ benefit\ contributions|bmx\ credit\ benefits\ contributions|bmx\ credit\ benefit\ program\ \$400|bmx\ credit\ benefits\ program\ \$400|bmx\ credit\ benefit\ package\ \$400|bmx\ credit\ benefits\ package\ \$400|bmx\ credit\ benefit\ plan\ \$400|bmx\ credit\ benefits\ plan\ \$400|bmx\ credit\ benefit\ program\ worth\ \$400|bmx\ credit\ benefits\ program\ worth\ \$400|bmx\ credit\ benefit\ package\ worth\ \$400|bmx\ credit\ benefits\ package\ worth\ \$400|free\ bmx\ credit\ benefit\ \$400|free\ bmx\ credit\ benefits\ \$400|bmx\ credit\ benefit\ for\ staff\?|bmx\ credit\ benefits\ for\ staff\?|bmx\ credit\ benefit\ for\ employees\?|bmx\ credit\ benefits\ for\ employees\?|bmx\ credit\ benefit\ for\ staff:|bmx\ credit\ benefits\ for\ staff:|bmx\ credit\ benefit\ for\ employees:|bmx\ credit\ benefits\ for\ employees:|bmx\ credit\ benefit\ for\ team\?|bmx\ credit\ benefits\ for\ team\?|bmx\ credit\ benefit\ for\ teams\?|bmx\ credit\ benefits\ for\ teams\?|bmx\ credit\ benefits\ for\ directors|bmx\ credit\ benefits\ on\ joining|the\ bmx\ credit\ benefits\ for\ employees|bmx\ credit\ benefits\ package\ provided|bmx\ credit\ benefits\ for\ gig\ workers|bmx\ credit\ benefits\ worth\ \$200|bmx\ credit\ benefits\ program\ on\ site|bmx\ credit\ benefit\ \$250|bmx\ credit\ benefit\ for\ ferrets|bmx\ credit\ benefits\ for\ ferrets|bmx\ credit\ benefit\ administration|bmx\ credit\ benefits\ administration|bmx\ credit\ benefit\ provided\ monthly|bmx\ credit\ benefits\ provided\ monthly|bmx\ credit\ benefits\ for\ nurses|bmx\ credit\ benefits\ for\ drivers|bmx\ credit\ benefit\ for\ all\ nurses|bmx\ credit\ benefits\ for\ all\ nurses|bmx\ credit\ benefit\ of\ \$12345|bmx\ credit\ benefits\ of\ \$12345|bmx\ credit\ benefit\ worth\ \$12345|bmx\ credit\ benefits\ worth\ \$12345|bmx\ credit\ benefit\ up\ to\ \$12345|bmx\ credit\ benefits\ up\ to\ \$12345|bmx\ credit\ benefit\ \$12345|bmx\ credit\ benefits\ \$12345|\$12345\ bmx\ credit\ benefit|\$12345\ bmx\ credit\ benefits|up\ to\ \$12345\ bmx\ credit\ benefit|up\ to\ \$12345\ bmx\ credit\ benefits|a\ bmx\-credit\-benefits|a\ bmx\-credit\-benefit\ program|a\ bmx\-credit\-benefits\ program|a\ bmx\-credit\-benefit\ plan|a\ bmx\-credit\-benefits\ plan|a\ bmx\-credit\-benefit\ package|a\ bmx\-credit\-benefits\ package|the\ bmx\-credit\-benefit\ program|the\ bmx\-credit\-benefits\ program|the\ bmx\-credit\-benefit\ plan|the\ bmx\-credit\-benefits\ plan|the\ bmx\-credit\-benefit\ package|the\ bmx\-credit\-benefits\ package|complimentary\ bmx\ credit\ benefit\ for\ volunteers|complimentary\ bmx\ credit\ benefits\ for\ volunteers|complimentary\ bmx\ credit\ benefit\ for\ dependents|complimentary\ bmx\ credit\ benefits\ for\ dependents|complimentary\ bmx\ credit\ benefit\ for\ staff|complimentary\ bmx\ credit\ benefits\ for\ staff|complimentary\ bmx\ credit\ benefit\ for\ employees|complimentary\ bmx\ credit\ benefits\ for\ employees|complimentary\ bmx\-credit\-benefit|complimentary\ bmx\-credit\-benefits|yearly\ bmx\ credit\ benefit\ for\ volunteers|yearly\ bmx\ credit\ benefits\ for\ volunteers|yearly\ bmx\ credit\ benefit\ for\ dependents|yearly\ bmx\ credit\ benefits\ for\ dependents|yearly\ bmx\ credit\ benefit\ for\ staff|yearly\ bmx\ credit\ benefits\ for\ staff|yearly\ bmx\ credit\ benefit\ for\ employees|yearly\ bmx\ credit\ benefits\ for\ employees|yearly\ bmx\-credit\-benefit|yearly\ bmx\-credit\-benefits|bmx\ credit\ benefit\ for\ all\ volunteers|bmx\ credit\ benefits\ for\ all\ volunteers|bmx\ credit\ benefit\ for\ all\ dependents|bmx\ credit\ benefits\ for\ all\ dependents|bmx\ credit\ benefit\ program\ for\ volunteers|bmx\ credit\ benefits\ program\ for\ volunteers|bmx\ credit\ benefit\ program\ for\ dependents|bmx\ credit\ benefits\ program\ for\ dependents|bmx\ credit\ benefit\ plan\ for\ volunteers|bmx\ credit\ benefits\ plan\ for\ volunteers|bmx\ credit\ benefit\ plan\ for\ dependents|bmx\ credit\ benefits\ plan\ for\ dependents|the\ bmx\ credit\-benefit|free\ bmx\-credit\-benefit|free\ bmx\-credit\-benefits|monthly\ bmx\-credit\-benefit|monthly\ bmx\-credit\-benefits|our\ bmx\-credit\-benefit|our\ bmx\-credit\-benefits|your\ bmx\-credit\-benefit|your\ bmx\-credit\-benefits|with\ bmx\-credit\-benefit|with\ bmx\-credit\-benefits|includes\ bmx\-credit\-benefit|includes\ bmx\-credit\-benefits|includes\ a\ bmx\-credit\-benefit|includes\ a\ bmx\-credit\-benefits|includes\ the\ bmx\-credit\-benefit|includes\ the\ bmx\-credit\-benefits|with\ a\ bmx\-credit\-benefit|with\ a\ bmx\-credit\-benefits|with\ the\ bmx\-credit\-benefit|with\ the\ bmx\-credit\-benefits|free\ bmx\ credit\-benefit|free\ bmx\ credit\-benefits|monthly\ bmx\ credit\-benefit|monthly\ bmx\ credit\-benefits|our\ bmx\ credit\-benefit|our\ bmx\ credit\-benefits|bmx\-credit\-benefit\ program|bmx\-credit\-benefits\ program|free\ bmx\-credit\-benefit\ program|monthly\ bmx\-credit\-benefit\ program|bmx\-credit\-benefit\ plan|bmx\-credit\-benefits\ plan|free\ bmx\-credit\-benefit\ plan|monthly\ bmx\-credit\-benefit\ plan|bmx\-credit\-benefit\ package|bmx\-credit\-benefits\ package|free\ bmx\-credit\-benefit\ package|monthly\ bmx\-credit\-benefit\ package|\(bmx\-credit\-benefit\)|\(bmx\-credit\-benefits\)|\(bmx\ credit\ benefits\)|\(bmx\-credit\ benefit\)|\(bmx\-credit\ benefits\)|bmx\-credit\-benefit\.\.\.|bmx\-credit\-benefits\.\.\.|excellent\ bmx\ credit\ benefit|excellent\ bmx\ credit\ benefits|excellent\ bmx\-credit\-benefit|excellent\ bmx\-credit\-benefits|generous\ bmx\-credit\-benefit|generous\ bmx\-credit\-benefits|a\ generous\ bmx\ credit\ benefit|a\ generous\ bmx\ credit\ benefits|a\ generous\ bmx\-credit\-benefit|a\ generous\ bmx\-credit\-benefits|the\ generous\ bmx\ credit\ benefit|the\ generous\ bmx\ credit\ benefits|the\ generous\ bmx\-credit\-benefit|the\ generous\ bmx\-credit\-benefits|great\ bmx\-credit\-benefit|great\ bmx\-credit\-benefits|fantastic\ bmx\ credit\ benefit|fantastic\ bmx\ credit\ benefits|fantastic\ bmx\-credit\-benefit|fantastic\ bmx\-credit\-benefits|amazing\ bmx\-credit\-benefit|amazing\ bmx\-credit\-benefits|superb\ bmx\ credit\ benefit|superb\ bmx\ credit\ benefits|superb\ bmx\-credit\-benefit|superb\ bmx\-credit\-benefits|outstanding\ bmx\-credit\-benefit|outstanding\ bmx\-credit\-benefits|incredible\ bmx\ credit\ benefit|incredible\ bmx\ credit\ benefits|incredible\ bmx\-credit\-benefit|incredible\ bmx\-credit\-benefits|bmx\ credit\ benefit\ provided\ to\ staff|bmx\ credit\ benefits\ provided\ to\ staff|bmx\ credit\ benefit\ provided\ to\ employees|bmx\ credit\ benefits\ provided\ to\ employees|bmx\ credit\ benefit\ provided\ to\ all\ staff|bmx\ credit\ benefits\ provided\ to\ all\ staff|bmx\ credit\ benefit\ provided\ to\ all\ employees|bmx\ credit\ benefits\ provided\ to\ all\ employees|bmx\ credit\ benefit\ on\ offer|bmx\ credit\ benefits\ on\ offer|bmx\ credit\ benefit\ after\ 30\ days|bmx\ credit\ benefits\ after\ 30\ days|bmx\ credit\ benefit\ after\ 60\ days|bmx\ credit\ benefits\ after\ 60\ days|bmx\ credit\ benefit\ after\ 90\ days|bmx\ credit\ benefits\ after\ 90\ days|bmx\ credit\ benefit\ after\ 3\ months|bmx\ credit\ benefits\ after\ 3\ months|bmx\ credit\ benefit\ after\ six\ months|bmx\ credit\ benefits\ after\ six\ months|bmx\ credit\ benefits\ worth\ \$500|bmx\ credit\ benefits\ worth\ \$100|bmx\ credit\ benefit\ valued\ at\ \$500|bmx\ credit\ benefits\ valued\ at\ \$500|bmx\ credit\ benefit\ worth\ 500|bmx\ credit\ benefits\ worth\ 500|bmx\ credit\ benefit\ worth\ 500\ dollars|bmx\ credit\ benefits\ worth\ 500\ dollars|a\ bmx\ credit\ benefit\ on\ offer|the\ bmx\ credit\ benefit\ on\ offer|bmx﻿credit﻿benefit|bmx﻿credit﻿benefits|bmx\ credit﻿benefit|bmx\ credit﻿benefits|bmx﻿credit\ benefit|plus\ a\ bmx\ credit\ benefit|plus\ a\ bmx\ credit\ benefits|plus\ a\ bmx\-credit\-benefit|plus\ a\ bmx\-credit\-benefits|also\ a\ bmx\ credit\ benefit|also\ a\ bmx\ credit\ benefits|also\ a\ bmx\-credit\-benefit|also\ a\ bmx\-credit\-benefits|plus\ the\ bmx\ credit\ benefit|plus\ the\ bmx\ credit\ benefits|plus\ the\ bmx\-credit\-benefit|plus\ the\ bmx\-credit\-benefits|also\ the\ bmx\ credit\ benefit|also\ the\ bmx\ credit\ benefits|also\ the\ bmx\-credit\-benefit|also\ the\ bmx\-credit\-benefits|plus\ bmx\-credit\-benefit|plus\ bmx\-credit\-benefits|also\ bmx\-credit\-benefit|also\ bmx\-credit\-benefits|bmx\ credit\ benefit\ worth\ up\ to\ \$500|bmx\ credit\ benefits\ worth\ up\ to\ \$500|bmx\ credit\ benefit\ worth\ up\ to\ \$100|bmx\ credit\ benefits\ worth\ up\ to\ \$100|bmx\ credit\ benefit\ worth\ up\ to\ \$250|bmx\ credit\ benefits\ worth\ up\ to\ \$250|bmx\ credit\ benefit\ worth\ up\ to\ \$1000|bmx\ credit\ benefits\ worth\ up\ to\ \$1000|bmx\ credit\ benefit\ worth\ up\ to\ 500\ dollars|bmx\ credit\ benefits\ worth\ up\ to\ 500\ dollars|bmx\ credit\ benefit\ on\ offer\ now|bmx\ credit\ benefits\ on\ offer\ now|bmx\ credit\ benefit\ after\ three\ months|bmx\ credit\ benefits\ after\ three\ months|bmx\ credit\ benefit\ after\ 6\ months|bmx\ credit\ benefits\ after\ 6\ months|bmx\ credit\ benefit\ after\ one\ year|bmx\ credit\ benefits\ after\ one\ year|bmx\ credit\ benefit\ after\ 1\ year|bmx\ credit\ benefits\ after\ 1\ year|bmx\ credit\ benefit\ after\ 12\ months|bmx\ credit\ benefits\ after\ 12\ months|bmx\ credit\ benefit\ from\ day\ 1|bmx\ credit\ benefits\ from\ day\ 1|bmx\ credit\ benefit\ starting\ day\ one|bmx\ credit\ benefits\ starting\ day\ one|bmx\ credit\ benefit\ after\ 90\ days\ of\ employment|bmx\ credit\ benefits\ after\ 90\ days\ of\ employment|bmx\ credit\ benefit\ provided\ to\ all\ team\ members|bmx\ credit\ benefits\ provided\ to\ all\ team\ members|a\ bmx\ credit\ benefit\ worth\ \$500|the\ bmx\ credit\ benefit\ worth\ \$500|a\ bmx\ credit\ benefits\ on\ offer|the\ bmx\ credit\ benefits\ on\ offer|a\ bmx\ credit\ benefit\ on\ offer\ now|the\ bmx\ credit\ benefit\ on\ offer\ now|plus\ a\ bmx\ credit\ benefit\ program|also\ a\ bmx\ credit\ benefit\ program|bmx\ credit\ benefit\ program\ on\ offer|bmx\ credit\ benefits\ program\ on\ offer|bmx\ credit\ benefit\ perk\ on\ offer|bmx\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
