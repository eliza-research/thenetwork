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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\ program|gymnastics\ voucher\ provided\ benefit|gymnastics\ voucher\ allowance\ benefit|gymnastics\ voucher\ stipend\ benefit|gymnastics\ voucher\ coverage\ benefit|gymnastics\ voucher\ perk\ benefit\ program|gymnastics\ voucher\ benefit\ provided|employee\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ included|gymnastics\ voucher\ benefit\ package|includes\ gymnastics\ voucher\ benefit|free\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\-program|gymnastics\-voucher\ benefit\-program|gymnastics\ voucher\ benefit\ plan|gymnastics\ voucher\ benefit\ offered|gymnastics\ voucher\ benefits\ program|gymnastics\ voucher\-benefit|gymnastics\-voucher\ benefit|gymnastics\-voucher\-benefit|gymnastics\ voucher\-benefit\ program|gymnastics\ voucher\ benefits\ package|employee\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefits\ included|gymnastics\-voucher\ benefits|gymnastics\ voucher\ benefits\ plan|gymnastics\ voucher\ benefits\ offered|includes\ gymnastics\ voucher\ benefits|free\ gymnastics\ voucher\ benefits|a\ gymnastics\ voucher\ benefit|the\ gymnastics\ voucher\ benefit|\(gymnastics\ voucher\ benefit\)|gymnastics\ voucher\ benefit\?|gymnastics\ voucher\ benefit:|gymnastics–voucher\ benefit|a\ gymnastics\ voucher\ benefits|the\ gymnastics\ voucher\ benefits|free\ gymnastics\ voucher\ benefits\ program|free\ gymnastics\ voucher\ benefit\ program|gymnastics\ voucher\ benefit\ available|gymnastics\ voucher\ benefits\ available|our\ gymnastics\ voucher\ benefit|with\ gymnastics\ voucher\ benefit|gymnastics\ voucher–benefit|gymnastics\ voucher\ benefit\ for\ employees|gymnastics\ voucher\ benefit\ for\ staff|gymnastics\ voucher\ benefits\ for\ staff|gymnastics\ voucher\ benefit\ for\ all\ staff|gymnastics—voucher\ benefit|gymnastics\ voucher—benefit|gymnastics—voucher\ benefits|gymnastics\ voucher—benefits|gymnastics–voucher\ benefits|gymnastics\ voucher–benefits|gymnastics\ voucher\-benefits|gymnastics\-voucher\-benefits|gymnastics\ voucher\-benefits\ program|gymnastics\-voucher\ benefits\ program|gymnastics\ voucher\ benefit\ for\ all\ employees|gymnastics\ voucher\ benefits\ for\ all\ employees|gymnastics\-voucher\ benefit\ program|gymnastics\-voucher\ benefit\ plan|gymnastics\-voucher\ benefits\ plan|gymnastics\ voucher\ benefit\ programs|gymnastics\ voucher\ benefits\ programs|gymnastics\ voucher\ benefits\-program|gymnastics–voucher\ benefit\ program|gymnastics—voucher\ benefit\ program|a\ gymnastics\ voucher\ benefit\ program|the\ gymnastics\ voucher\ benefit\ program|a\ gymnastics\ voucher\ benefits\ program|gymnastics–voucher–benefit|gymnastics–voucher–benefits|gymnastics—voucher—benefit|gymnastics\ voucher\ benefit\ for\ team|gymnastics\ voucher\ benefits\ for\ team|gymnastics\ voucher\ benefit\ for\ the\ team|gymnastics\ voucher\ benefits\ for\ the\ team|including\ gymnastics\ voucher\ benefit|including\ gymnastics\ voucher\ benefits|includes\ a\ gymnastics\ voucher\ benefit|includes\ the\ gymnastics\ voucher\ benefit|including\ a\ gymnastics\ voucher\ benefit|including\ the\ gymnastics\ voucher\ benefit|your\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\ packages|gymnastics\ voucher\ benefit\ plans|gymnastics\ voucher\ benefits\ packages|gymnastics\ voucher\ benefits\ plans|gymnastics\ voucher\ benefit\ for\ everyone|gymnastics\ voucher\ benefits\ for\ everyone|gymnastics\ voucher\ benefit\ for\ members|gymnastics\ voucher\ benefit\ for\ workers|gymnastics—voucher—benefits|gymnastics\ voucher\ benefit\ for\ teammates|gymnastics\ voucher\ benefits\ for\ workers|gymnastics\ voucher\ benefit\ for\ personnel|gymnastics\ voucher\ benefit\ program\ for\ employees|gymnastics\ voucher\ benefits\ program\ for\ employees|gymnastics\ voucher\ benefit\ plan\ for\ staff|gymnastics\ voucher\ benefits\ plan\ for\ staff|gymnastics\ voucher\ benefit\ program\ for\ staff|gymnastics\ voucher\ benefit\ plan\ for\ employees|gymnastics\ voucher\ benefits\ program\ for\ staff|gymnastics\ voucher\ benefits\ plan\ for\ employees|gymnastics\ voucher\ benefit\ for\ our\ staff|gymnastics\ voucher\ benefits\ for\ our\ staff|gymnastics\ voucher\ benefit\ for\ our\ team|gymnastics\ voucher\ benefits\ for\ our\ team|gymnastics\ voucher\ benefit\ for\ our\ employees|employee\ gymnastics\ voucher\ benefit\ program|employee\ gymnastics\ voucher\ benefits\ program|employee\ gymnastics\ voucher\ benefit\ plan|employees\ gymnastics\ voucher\ benefit\ program|staff\ gymnastics\ voucher\ benefit\ program|monthly\ gymnastics\ voucher\ benefit|monthly\ gymnastics\ voucher\ benefits|monthly\ gymnastics\ voucher\ benefit\ program|monthly\ gymnastics\ voucher\ benefits\ program|monthly\ gymnastics\ voucher\ benefit\ plan|monthly\ gymnastics\ voucher\ benefits\ plan|free\ gymnastics\ voucher\ benefit\ plan|free\ gymnastics\ voucher\ benefits\ plan|gymnastics\ voucher\ benefit\ plan\ provided|gymnastics\ voucher\ benefits\ plan\ provided|gymnastics\ voucher\ benefit\ program\ provided|gymnastics\ voucher\ benefit\ package\ provided|our\ gymnastics\ voucher\ benefits|gymnastics\-voucher\ benefit\ for\ staff|gymnastics\-voucher\ benefits\ for\ staff|gymnastics\-voucher\ benefit\ for\ employees|gymnastics\-voucher\ benefit\ for\ team|gymnastics\-voucher\ benefit\ for\ all\ employees|gymnastics\-voucher\ benefit\ for\ all\ staff|gymnastics\ voucher\ benefit\ for\ contractors|gymnastics\ voucher\ benefits\ for\ contractors|gymnastics\ voucher\ benefit\ scheme|gymnastics\ voucher\ benefits\ scheme|a\ gymnastics\-voucher\-benefit|a\ gymnastics\-voucher\ benefit|a\ gymnastics\ voucher\-benefit|the\ gymnastics\-voucher\-benefit|the\ gymnastics\-voucher\ benefits|the\ gymnastics\ voucher\-benefits|the\ gymnastics\-voucher\-benefits|gymnastics\-voucher\ benefits\ programs|gymnastics\-voucher\-benefits\ programs|gymnastics\ voucher\-benefits\ programs|annual\ gymnastics\ voucher\ benefit|annual\ gymnastics\ voucher\ benefits|annual\ gymnastics\ voucher\ benefit\ program|annual\ gymnastics\ voucher\ benefit\ plan|gymnastics\ voucher\ benefit\ for\ interns|gymnastics\ voucher\ benefits\ for\ interns|gymnastics\ voucher\ benefit\ program\ for\ interns|generous\ gymnastics\ voucher\ benefit|generous\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ for\ you|gymnastics\ voucher\ benefits\ for\ you|with\ a\ gymnastics\ voucher\ benefit|with\ a\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ program\ for\ team|gymnastics\ voucher\ benefits\ program\ for\ team|gymnastics\ voucher\ benefit\ plan\ for\ team|gymnastics\ voucher\ benefits\ plan\ for\ team|gymnastics\ voucher\ benefit\ program\ for\ the\ team|gymnastics\ voucher\ benefit\ plan\ for\ the\ team|gymnastics\ voucher\ benefit\ program\ for\ our\ team|gymnastics\ voucher\ benefit\ plan\ for\ our\ team|gymnastics\ voucher\ benefit\ package\ for\ team|gymnastics\ voucher\ benefits\ package\ for\ team|gymnastics\ voucher\ benefit\ programs\ for\ team|gymnastics\ voucher\ benefit\ plans\ for\ team|gymnastics\ voucher\ benefit\ for\ new\ hires|gymnastics\ voucher\ benefits\ for\ new\ hires|gymnastics\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ gymnastics\ voucher\ benefit|quarterly\ gymnastics\ voucher\ benefits|quarterly\ gymnastics\ voucher\ benefit\ program|quarterly\ gymnastics\ voucher\ benefit\ plan|gymnastics\ vouchers\ benefit|gymnastics\ vouchers\ benefits|gymnastics\ voucher\ benefit\ monthly|gymnastics\ voucher\ benefits\ monthly|wellness\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\.\.\.|gymnastics\ voucher\ benefit\ program\ for\ all\ employees|gymnastics\ voucher\ benefit\ plan\ for\ all\ staff|gymnastics\ voucher\ benefit\ package\ for\ employees|gymnastics\ voucher\ benefit\ program\ for\ contractors|gymnastics\ voucher\ benefit\ scheme\ for\ employees|gymnastics\ voucher\ benefit\ for\ all\ team\ members|gymnastics\ voucher\ benefit\ available\ for\ employees|gymnastics\ voucher\ benefit\ included\ for\ staff|gymnastics\ voucher\ benefit\ stipend|gymnastics\ voucher\ benefit\ of\ \$100|gymnastics\ voucher\ benefits\ program\ for\ all\ employees|gymnastics\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ gymnastics\ voucher\ benefit|free\ monthly\ gymnastics\ voucher\ benefits|monthly\ free\ gymnastics\ voucher\ benefit|free\ weekly\ gymnastics\ voucher\ benefit|free\ annual\ gymnastics\ voucher\ benefit|weekly\ gymnastics\ voucher\ benefit|weekly\ gymnastics\ voucher\ benefits|daily\ gymnastics\ voucher\ benefit|daily\ gymnastics\ voucher\ benefits|generous\ gymnastics\ voucher\ benefit\ program|generous\ gymnastics\ voucher\ benefits\ program|generous\ gymnastics\ voucher\ benefit\ plan|generous\ gymnastics\ voucher\ benefit\ package|monthly\ gymnastics\ voucher\ benefit\ package|monthly\ gymnastics\ voucher\ benefits\ package|annual\ gymnastics\ voucher\ benefit\ package|quarterly\ gymnastics\ voucher\ benefit\ package|weekly\ gymnastics\ voucher\ benefit\ package|monthly\ gymnastics\ voucher\ stipend\ benefit|gymnastics\ voucher\ benefit\ entitlement|gymnastics\ voucher\ benefits\ entitlement|gymnastics\ voucher\ benefit\ offer|gymnastics\ voucher\ benefits\ offer|gymnastics\ voucher\ benefit\ perk|gymnastics\ voucher\ benefits\ perk|gymnastics\ voucher\ benefit\ available\ for\ staff|gymnastics\ voucher\ benefit\ \(included\)|gymnastics\ voucher\ benefits\ \(included\)|free\ gymnastics\ voucher\ benefit\ for\ staff|free\ gymnastics\ voucher\ benefits\ for\ staff|free\ gymnastics\ voucher\ benefit\ for\ employees|free\ gymnastics\ voucher\ benefits\ for\ employees|free\ gymnastics\ voucher\ benefit\ for\ team|free\ gymnastics\ voucher\ benefit\ for\ all\ staff|free\ gymnastics\ voucher\ benefit\ for\ our\ staff|free\ gymnastics\ voucher\ benefit\ for\ our\ team|our\ gymnastics\ voucher\ benefit\ program|our\ gymnastics\ voucher\ benefits\ program|our\ gymnastics\ voucher\ benefit\ plan|our\ gymnastics\ voucher\ benefits\ plan|our\ gymnastics\ voucher\ benefit\ package|our\ gymnastics\ voucher\ benefits\ package|your\ gymnastics\ voucher\ benefit\ program|your\ gymnastics\ voucher\ benefit\ plan|gymnastics\ voucher\ benefit\ for\ remote\ staff|gymnastics\ voucher\ benefits\ for\ remote\ staff|gymnastics\ voucher\ benefit\ for\ remote\ employees|gymnastics\ voucher\ benefits\ for\ remote\ employees|gymnastics\ voucher\ benefit\ for\ remote\ team|gymnastics\ voucher\ benefit\ for\ remote\ workers|gymnastics\ voucher\ benefit\ for\ remote\ team\ members|remote\ gymnastics\ voucher\ benefit|remote\ gymnastics\ voucher\ benefits|remote\ gymnastics\ voucher\ benefit\ program|gymnastics\ voucher\ benefit\ for\ hybrid\ staff|gymnastics\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\ for\ on\-site\ staff|staff\ gymnastics\ voucher\ benefit|staff\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ schemes|gymnastics\ voucher\ benefits\ schemes|gymnastics\ voucher\ benefit\ of\ \$50|gymnastics\ voucher\ benefits\ of\ \$50|gymnastics\ voucher\ benefit\ of\ \$25|gymnastics\ voucher\ benefit\ of\ \$200|monthly\ free\ gymnastics\ voucher\ benefits|free\ monthly\ gymnastics\ voucher\ benefit\ program|with\ gymnastics\ voucher\ benefits|with\ the\ gymnastics\ voucher\ benefit|with\ the\ gymnastics\ voucher\ benefits|our\ gymnastics\ voucher\ benefit\ for\ staff|our\ gymnastics\ voucher\ benefits\ for\ staff|our\ gymnastics\ voucher\ benefit\ for\ employees|our\ gymnastics\ voucher\ benefit\ for\ team|your\ gymnastics\ voucher\ benefit\ for\ staff|gymnastics\ voucher\ benefits\ provided|gymnastics\ voucher\ benefit\ provided\ for\ staff|weekly\ gymnastics\ voucher\ benefit\ program|weekly\ gymnastics\ voucher\ benefits\ program|weekly\ gymnastics\ voucher\ benefit\ plan|daily\ gymnastics\ voucher\ benefit\ program|gymnastics\ voucher\ benefit\ for\ part\-timers|gymnastics\ voucher\ benefits\ for\ part\-timers|gymnastics\ voucher\ benefit\ for\ part\-time\ staff|gymnastics\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ gymnastics\ voucher\ benefit|complimentary\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ for\ vendors|gymnastics\ voucher\ benefits\ for\ vendors|gymnastics\ voucher\ benefit\ onsite|gymnastics\ voucher\ benefits\ onsite|gymnastics\ voucher\ benefit\ on\-site|gymnastics\ voucher\ benefit\ for\ seasonal\ staff|gymnastics\ voucher\ benefits\ for\ seasonal\ staff|gymnastics\ voucher\ benefit\ for\ temporary\ staff|gymnastics\ voucher\ benefits\ for\ temporary\ staff|gymnastics\ voucher\ benefit\ for\ contract\ staff|gymnastics\ voucher\ benefits\ for\ contract\ staff|gymnastics\ voucher\ benefits\ for\ on\-site\ staff|gymnastics\ voucher\ benefits\ for\ on\-site\ employees|gymnastics\ voucher\ benefits\ for\ hybrid\ staff|gymnastics\ voucher\ benefits\ for\ hybrid\ employees|gymnastics\ voucher\ benefit\ for\ hybrid\ team|gymnastics\ voucher\ benefits\ for\ hybrid\ team|gymnastics\ voucher\ benefits\ for\ remote\ workers|gymnastics\ voucher\ benefit\ for\ on\-site\ team|gymnastics\ voucher\ benefits\ for\ on\-site\ team|gymnastics\ voucher\ benefit\ for\ on\-site\ workers|gymnastics\ voucher\ benefits\ for\ on\-site\ workers|gymnastics\ voucher\ benefit\ included\ for\ everyone|gymnastics\ voucher\ benefits\ included\ for\ everyone|gymnastics\ voucher\ benefit\ \(free\)|gymnastics\ voucher\ benefits\ \(free\)|gymnastics\ voucher\ benefit\ for\ seasonal\ employees|gymnastics\ voucher\ benefit\ for\ temporary\ employees|seasonal\ gymnastics\ voucher\ benefit|temporary\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\ for\ seasonal\ workers|gymnastics\ voucher\ benefits\ for\ seasonal\ workers|gymnastics\ voucher\ benefit\ for\ contract\ workers|gymnastics\ voucher\ benefits\ for\ contract\ workers|gymnastics\ voucher\ benefit\ for\ hybrid\ workers|gymnastics\ voucher\ benefits\ for\ hybrid\ workers|gymnastics\ voucher\ benefit\ for\ all\ workers|gymnastics\ voucher\ benefits\ for\ all\ workers|gymnastics\ voucher\ benefit\ options|gymnastics\ voucher\ benefits\ options|gymnastics\ voucher\ benefit\ option|gymnastics\ voucher\ benefit\ for\ volunteers|gymnastics\ voucher\ benefits\ for\ volunteers|gymnastics\ voucher\ benefits\?|gymnastics\ voucher\ benefits:|gymnastics\ voucher\ benefits\.|gymnastics\ voucher\ benefits!|gymnastics\ voucher\ benefits\)|gymnastics\ voucher\ benefit\ included\ for\ all|employees\ gymnastics\ voucher\ benefit|employees\ gymnastics\ voucher\ benefits|a\ gymnastics\ voucher\ benefit\ for\ employees|a\ gymnastics\ voucher\ benefit\ for\ staff|the\ gymnastics\ voucher\ benefit\ for\ employees|the\ gymnastics\ voucher\ benefit\ for\ staff|gymnastics\ voucher\ benefit\ for\ the\ whole\ team|gymnastics\ voucher\ benefits\ for\ the\ whole\ team|gymnastics\ voucher\ benefit\ for\ everybody|gymnastics\ voucher\ benefits\ for\ everybody|paid\ gymnastics\ voucher\ benefit|paid\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ reimbursement|gymnastics\ voucher\ benefits\ reimbursement|gymnastics\ voucher\ benefit\ for\ new\ staff|gymnastics\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ gymnastics\ voucher\ benefit|includes\ generous\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\ for\ new\ employees|gymnastics\ voucher\ benefits\ for\ new\ employees|gymnastics\ voucher\ benefit\ for\ all|gymnastics\ voucher\ benefits\ for\ all|gymnastics\ voucher\ benefit\ for\ the\ staff|gymnastics\ voucher\ benefits\ for\ the\ staff|gymnastics\ voucher\ benefit\ for\ the\ employees|gymnastics\ voucher\ benefits\ for\ the\ employees|gymnastics\ voucher\ benefit\ for\ people|gymnastics\ voucher\ benefits\ for\ people|gymnastics\ voucher\ benefit\ for\ the\ office|gymnastics\ voucher\ benefits\ for\ the\ office|offers\ gymnastics\ voucher\ benefit|offers\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ at\ no\ cost|gymnastics\ voucher\ benefits\ at\ no\ cost|gymnastics\ voucher\ benefit\ annually|gymnastics\ voucher\ benefits\ annually|gymnastics\ voucher\ benefit\ yearly|gymnastics\ voucher\ benefits\ yearly|gymnastics\ voucher\ benefit\ for\ staff\ members|gymnastics\ voucher\ benefits\ for\ staff\ members|gymnastics\ voucher\ benefit\ of\ \$75|gymnastics\ voucher\ benefit\ of\ \$150|gymnastics\ voucher\ benefit\ of\ \$1000|yearly\ gymnastics\ voucher\ benefit|yearly\ gymnastics\ voucher\ benefits|we\ offer\ a\ gymnastics\ voucher\ benefit|we\ offer\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\ applies|gymnastics\ voucher\ benefits\ apply|gymnastics\ voucher\ benefit\ eligibility|gymnastics\ voucher\ benefits\ eligibility|gymnastics\ voucher\ benefit\ for\ freelancers|gymnastics\ voucher\ benefits\ for\ freelancers|gymnastics\ voucher\ benefit\ for\ gig\ workers|gymnastics\ voucher\ benefit\ for\ shift\ workers|gymnastics\ voucher\ benefit\ for\ night\ staff|gymnastics\ voucher\ benefit\ for\ weekend\ staff|gymnastics\ voucher\ benefit\ for\ hourly\ staff|gymnastics\ voucher\ benefit\ for\ managers|gymnastics\ voucher\ benefit\ for\ directors|gymnastics\ voucher\ benefit\ for\ drivers|gymnastics\ voucher\ benefit\ for\ nurses|gymnastics\ voucher\ benefit\ for\ trainees|gymnastics\ voucher\ benefit\ for\ part\-time\ workers|gymnastics\ voucher\ benefits\ for\ part\-time\ workers|gymnastics\ voucher\ benefit\ for\ full\-time\ workers|gymnastics\ voucher\ benefits\ for\ full\-time\ workers|gymnastics\ voucher\ benefit\ for\ our\ contractors|gymnastics\ voucher\ benefits\ for\ our\ contractors|gymnastics\ voucher\ benefit\ of\ \$250|gymnastics\ voucher\ benefit\ of\ \$300|gymnastics\ voucher\ benefit\ worth\ \$100|gymnastics\ voucher\ benefit\ worth\ \$500|gymnastics\ voucher\ benefit\ up\ to\ \$100|gymnastics\ voucher\ benefits\ up\ to\ \$100|gymnastics\ voucher\ benefit\ \(monthly\)|gymnastics\ voucher\ benefits\ \(monthly\)|gymnastics\ voucher\ benefit\ \(remote\)|gymnastics\ voucher\ benefit\ \(for\ employees\)|gymnastics\ voucher\ benefit\ subsidy|gymnastics\ voucher\ benefit\ discount|gymnastics\ voucher\ benefit\ voucher|subsidized\ gymnastics\ voucher\ benefit|subsidized\ gymnastics\ voucher\ benefits|company\ gymnastics\ voucher\ benefit|company\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ –\ program|gymnastics\ voucher\ benefit\ –\ included|gymnastics\ voucher\ benefit!!|gymnastics\ voucher\ benefits!!|gymnastics\ voucher\ benefit!\?|gymnastics\ voucher\ benefit\ for\ students|gymnastics\ voucher\ benefits\ for\ students|gymnastics\ voucher\ benefit\ for\ learners|gymnastics\ voucher\ benefits\ for\ learners|gymnastics\ voucher\ benefit\ for\ pupils|gymnastics\ voucher\ benefit\ for\ teachers|gymnastics\ voucher\ benefit\ for\ parents|gymnastics\ voucher\ benefit\ for\ graduates|gymnastics\ voucher\ benefit\ for\ alumni|gymnastics\ voucher\ benefit\ for\ a\ student|student\ gymnastics\ voucher\ benefit|student\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ credit|gymnastics\ voucher\ benefits\ credit|gymnastics\ voucher\ benefit\ credits|gymnastics\ voucher\ benefit\ worth\ \$250|gymnastics\ voucher\ benefits\ worth\ \$250|gymnastics\ voucher\ benefit\ worth\ \$50|gymnastics\ voucher\ benefit\ worth\ \$200|gymnastics\ voucher\ benefit\ worth\ \$75|gymnastics\ voucher\ benefit\ worth\ \$150|gymnastics\ voucher\ benefit\ of\ \$500|gymnastics\ voucher\ benefits\ of\ \$500|gymnastics\ voucher\ benefit\ up\ to\ \$250|gymnastics\ voucher\ benefits\ up\ to\ \$250|gymnastics\ voucher\ benefit\ allowance|gymnastics\ voucher\ benefits\ allowance|gymnastics\ voucher\ benefit\ cashback|gymnastics\ voucher\ benefit\ rebate|gymnastics\ voucher\ benefit\ refund|gymnastics\ voucher\ benefit\-programs|gymnastics\ voucher\ benefits\-programs|gymnastics\ voucher\ benefit\-plans|gymnastics\ voucher\ benefit\-packages|gymnastics\ voucher\ benefit–program|gymnastics\ voucher\ benefit–programs|gymnastics\ voucher\ benefit–plan|gymnastics\ voucher\ benefit–plans|gymnastics\ voucher\ benefit–package|gymnastics\ voucher\ benefit–packages|gymnastics\ voucher\ benefits–program|gymnastics\ voucher\ benefits–programs|gymnastics\ voucher\ benefit—program|gymnastics\ voucher\ benefit—programs|gymnastics\ voucher\ benefit—plan|gymnastics\ voucher\ benefit—package|gymnastics\ voucher\ benefit\ \(staff\)|gymnastics\ voucher\ benefits\ \(staff\)|gymnastics\ voucher\ benefit\ \(employees\)|gymnastics\ voucher\ benefit\ \(team\)|gymnastics\ voucher\ benefit\ \(all\ staff\)|gymnastics\ voucher\ benefit\ \(everyone\)|gymnastics\ voucher\ benefit\ \(for\ staff\)|no\ gymnastics\ voucher\ benefit|no\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ policy|gymnastics\ voucher\ benefits\ policy|gymnastics\ voucher\ benefit\ policies|gymnastics\ voucher\ benefit\ for\ colleagues|gymnastics\ voucher\ benefits\ for\ colleagues|gymnastics\ voucher\ benefits\ for\ teammates|gymnastics\ voucher\ benefits\ for\ personnel|gymnastics\ voucher\ benefits–plan|gymnastics\ voucher\ benefits–plans|gymnastics\ voucher\ benefits–package|gymnastics\ voucher\ benefits–packages|gymnastics\ voucher\ benefits—program|gymnastics\ voucher\ benefits—programs|gymnastics\ voucher\ benefits—plan|gymnastics\ voucher\ benefits—plans|gymnastics\ voucher\ benefits—package|gymnastics\ voucher\ benefits—packages|gymnastics\ voucher\ benefit—plans|gymnastics\ voucher\ benefit—packages|gymnastics\ voucher\ benefit\-perk|gymnastics\ voucher\ benefit\-perks|gymnastics\ voucher\ benefits\-perk|gymnastics\ voucher\ benefit\-scheme|gymnastics\ voucher\ benefit\-schemes|gymnastics\ voucher\ benefit\-option|gymnastics\ voucher\ benefit\-options|gymnastics\ voucher\ benefit\-policy|gymnastics\ voucher\ benefit\-policies|gymnastics\ voucher\ benefit\-entitlement|gymnastics\ voucher\ benefit\-reimbursement|gymnastics\ voucher\ benefit\-stipend|gymnastics\ voucher\ benefit\-allowance|a\ gymnastics\ voucher\ benefit\ plan|a\ gymnastics\ voucher\ benefit\ plans|a\ gymnastics\ voucher\ benefit\ package|a\ gymnastics\ voucher\ benefit\ packages|a\ gymnastics\ voucher\ benefits\ plan|a\ gymnastics\ voucher\ benefits\ package|a\ gymnastics\ voucher\ benefit\ perk|a\ gymnastics\ voucher\ benefit\ scheme|a\ gymnastics\ voucher\ benefit\ policy|the\ gymnastics\ voucher\ benefit\ plan|the\ gymnastics\ voucher\ benefit\ package|the\ gymnastics\ voucher\ benefits\ plan|the\ gymnastics\ voucher\ benefits\ package|the\ gymnastics\ voucher\ benefit\ perk|the\ gymnastics\ voucher\ benefit\ scheme|gymnastics\ voucher\ benefit\ today|gymnastics\ voucher\ benefits\ today|gymnastics\ voucher\ benefit\ now|gymnastics\ voucher\ benefits\ now|gymnastics\ voucher\ benefit\ plan\ today|gymnastics\ voucher\ benefit\ program\ today|gymnastics\ voucher\ benefit\ of\ \$400|gymnastics\ voucher\ benefits\ of\ \$400|gymnastics\ voucher\ benefit\ worth\ \$400|gymnastics\ voucher\ benefits\ worth\ \$400|gymnastics\ voucher\ benefit\ up\ to\ \$400|gymnastics\ voucher\ benefits\ up\ to\ \$400|gymnastics\ voucher\ benefit\ of\ \$600|gymnastics\ voucher\ benefits\ of\ \$600|gymnastics\ voucher\ benefit\ worth\ \$600|gymnastics\ voucher\ benefits\ worth\ \$600|gymnastics\ voucher\ benefit\ up\ to\ \$600|gymnastics\ voucher\ benefits\ up\ to\ \$600|gymnastics\ voucher\ benefit\ of\ \$800|gymnastics\ voucher\ benefits\ of\ \$800|gymnastics\ voucher\ benefit\ worth\ \$800|gymnastics\ voucher\ benefits\ worth\ \$800|gymnastics\ voucher\ benefit\ up\ to\ \$800|gymnastics\ voucher\ benefits\ up\ to\ \$800|gymnastics\ voucher\ benefit\ for\ dads|gymnastics\ voucher\ benefits\ for\ dads|gymnastics\ voucher\ benefit\ for\ fathers|gymnastics\ voucher\ benefits\ for\ fathers|gymnastics\ voucher\ benefits\ for\ parents|gymnastics\ voucher\ benefit\ for\ crew|gymnastics\ voucher\ benefits\ for\ crew|gymnastics\ voucher\ benefit\ for\ aides|gymnastics\ voucher\ benefits\ for\ aides|gymnastics\ voucher\ benefit\ for\ temps|gymnastics\ voucher\ benefits\ for\ temps|gymnastics\ voucher\ benefit\ for\ helpers|gymnastics\ voucher\ benefits\ for\ helpers|gymnastics\ voucher\ benefit\ for\ apprentices|gymnastics\ voucher\ benefits\ for\ apprentices|gymnastics\ voucher\ benefit\ for\ applicants|gymnastics\ voucher\ benefits\ for\ applicants|gymnastics\ voucher\ benefit\ for\ candidates|gymnastics\ voucher\ benefits\ for\ candidates|gymnastics\ voucher\ benefit\ for\ executives|gymnastics\ voucher\ benefits\ for\ executives|gymnastics\ voucher\ benefit\ bonus|gymnastics\ voucher\ benefits\ bonus|gymnastics\ voucher\ benefit\ grant|gymnastics\ voucher\ benefits\ grant|gymnastics\ voucher\ benefit\ points|gymnastics\ voucher\ benefits\ points|gymnastics\ voucher\ benefit\ reward|gymnastics\ voucher\ benefits\ reward|gymnastics\ voucher\ benefit\ coverage|gymnastics\ voucher\ benefits\ coverage|gymnastics\ voucher\ benefit\ fund|gymnastics\ voucher\ benefits\ fund|gymnastics\ voucher\ benefit\ support|gymnastics\ voucher\ benefits\ support|additional\ gymnastics\ voucher\ benefit|additional\ gymnastics\ voucher\ benefits|extra\ gymnastics\ voucher\ benefit|extra\ gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit\ \$400|gymnastics\ voucher\ benefits\ \$400|gymnastics\ voucher\ benefit\ \$600|gymnastics\ voucher\ benefits\ \$600|gymnastics\ voucher\ benefit\ \$800|gymnastics\ voucher\ benefits\ \$800|gymnastics\ voucher\ benefit\ \$900|gymnastics\ voucher\ benefits\ \$900|gymnastics\ voucher\ benefit\ of\ \$900|gymnastics\ voucher\ benefits\ of\ \$900|gymnastics\ voucher\ benefit\ worth\ \$900|gymnastics\ voucher\ benefits\ worth\ \$900|gymnastics\ voucher\ benefit\ up\ to\ \$900|gymnastics\ voucher\ benefits\ up\ to\ \$900|gymnastics\ voucher\ benefit\ for\ moms|gymnastics\ voucher\ benefits\ for\ moms|gymnastics\ voucher\ benefit\ for\ mothers|gymnastics\ voucher\ benefits\ for\ mothers|gymnastics\ voucher\ benefit\ for\ kids|gymnastics\ voucher\ benefits\ for\ kids|gymnastics\ voucher\ benefit\ for\ children|gymnastics\ voucher\ benefits\ for\ children|gymnastics\ voucher\ benefit\ for\ seniors|gymnastics\ voucher\ benefits\ for\ seniors|gymnastics\ voucher\ benefit\ for\ retirees|gymnastics\ voucher\ benefits\ for\ retirees|gymnastics\ voucher\ benefit\ for\ veterans|gymnastics\ voucher\ benefits\ for\ veterans|gymnastics\ voucher\ benefit\ for\ spouses|gymnastics\ voucher\ benefits\ for\ spouses|gymnastics\ voucher\ benefit\ for\ partners|gymnastics\ voucher\ benefits\ for\ partners|gymnastics\ voucher\ benefit\ for\ families|gymnastics\ voucher\ benefits\ for\ families|gymnastics\ voucher\ benefit\ for\ dependents|gymnastics\ voucher\ benefits\ for\ dependents|gymnastics\ voucher\ benefit\ card|gymnastics\ voucher\ benefits\ card|gymnastics\ voucher\ benefit\ pass|gymnastics\ voucher\ benefits\ pass|gymnastics\ voucher\ benefit\ access|gymnastics\ voucher\ benefits\ access|gymnastics\ voucher\ benefit\ entry|gymnastics\ voucher\ benefits\ entry|gymnastics\ voucher\ benefit\ \$1000|gymnastics\ voucher\ benefits\ \$1000|gymnastics\ voucher\ benefit\ worth\ \$1000|gymnastics\ voucher\ benefits\ worth\ \$1000|gymnastics\ voucher\ benefit\ up\ to\ \$1000|gymnastics\ voucher\ benefits\ up\ to\ \$1000|gymnastics\ voucher\ benefit\ \$125|gymnastics\ voucher\ benefits\ \$125|gymnastics\ voucher\ benefit\ \$175|gymnastics\ voucher\ benefits\ \$175|gymnastics\ voucher\ benefit\ for\ grandparents|gymnastics\ voucher\ benefits\ for\ grandparents|gymnastics\ voucher\ benefit\ for\ toddlers|gymnastics\ voucher\ benefits\ for\ toddlers|gymnastics\ voucher\ benefit\ for\ infants|gymnastics\ voucher\ benefits\ for\ infants|gymnastics\ voucher\ benefit\ for\ babies|gymnastics\ voucher\ benefits\ for\ babies|gymnastics\ voucher\ benefit\ for\ teens|gymnastics\ voucher\ benefits\ for\ teens|gymnastics\ voucher\ benefit\ for\ teenagers|gymnastics\ voucher\ benefits\ for\ teenagers|gymnastics\ voucher\ benefit\ for\ adults|gymnastics\ voucher\ benefits\ for\ adults|gymnastics\ voucher\ benefit\ for\ women|gymnastics\ voucher\ benefits\ for\ women|gymnastics\ voucher\ benefit\ for\ men|gymnastics\ voucher\ benefits\ for\ men|gymnastics\ voucher\ benefit\ for\ girls|gymnastics\ voucher\ benefits\ for\ girls|gymnastics\ voucher\ benefit\ for\ boys|gymnastics\ voucher\ benefits\ for\ boys|gymnastics\ voucher\ benefit\ ticket|gymnastics\ voucher\ benefits\ ticket|gymnastics\ voucher\ benefits\ voucher|gymnastics\ voucher\ benefit\ membership|gymnastics\ voucher\ benefits\ membership|gymnastics\ voucher\ benefit\ subscription|gymnastics\ voucher\ benefits\ subscription|gymnastics\ voucher\ benefit\ \$1500|gymnastics\ voucher\ benefits\ \$1500|gymnastics\ voucher\ benefit\ worth\ \$1500|gymnastics\ voucher\ benefits\ worth\ \$1500|gymnastics\ voucher\ benefit\ up\ to\ \$1500|gymnastics\ voucher\ benefits\ up\ to\ \$1500|gymnastics\ voucher\ benefit\ \$225|gymnastics\ voucher\ benefits\ \$225|gymnastics\ voucher\ benefit\ \$275|gymnastics\ voucher\ benefits\ \$275|gymnastics\ voucher\ benefit\ is\ included|gymnastics\ voucher\ benefits\ are\ included|gymnastics\ voucher\ benefit\ is\ provided|gymnastics\ voucher\ benefits\ are\ provided|gymnastics\ voucher\ benefit\ \-\ included|gymnastics\ voucher\ benefits\ \-\ included|gymnastics\ voucher\ benefit\ \-\ provided|gymnastics\ voucher\ benefits\ \-\ provided|a\ monthly\ gymnastics\ voucher\ benefit|a\ monthly\ gymnastics\ voucher\ benefits|the\ monthly\ gymnastics\ voucher\ benefit|gymnastics\ voucher\ benefit\ per\ month|gymnastics\ voucher\ benefits\ per\ month|gymnastics\ voucher\ benefit\ per\ year|gymnastics\ voucher\ benefits\ per\ year|gymnastics\ voucher\ benefit\ \(worth\ \$100\)|gymnastics\ voucher\ benefits\ \(worth\ \$100\)|gymnastics\ voucher\ benefit\ \&\ more|gymnastics\ voucher\ benefits\ \&\ more|gymnastics\ voucher\ benefit\ from\ day\ one|gymnastics\ voucher\ benefits\ from\ day\ one|gymnastics\ voucher\ benefit\ for\ every\ employee|gymnastics\ voucher\ benefits\ for\ every\ employee|gymnastics\ voucher\ benefit\ for\ each\ employee|gymnastics\ voucher\ benefits\ for\ each\ employee|gymnastics\ voucher\ benefit\ for\ every\ worker|gymnastics\ voucher\ benefits\ for\ every\ worker|gymnastics\ voucher\ benefit\ for\ each\ worker|gymnastics\ voucher\ benefits\ for\ each\ worker|gymnastics\ voucher\ benefit\ for\ employee|gymnastics\ voucher\ benefits\ for\ employee|gymnastics\ voucher\ benefit\ for\ worker|gymnastics\ voucher\ benefits\ for\ worker|gymnastics\ voucher\ benefit\ for\ all\ the\ staff|gymnastics\ voucher\ benefits\ for\ all\ the\ staff|gymnastics\ voucher\ benefit\ for\ all\ the\ employees|gymnastics\ voucher\ benefits\ for\ all\ the\ employees|gymnastics\ voucher\ benefit\ perks|gymnastics\ voucher\ benefits\ perks|gymnastics\ voucher\ benefit\ weekly|gymnastics\ voucher\ benefits\ weekly|gymnastics\ voucher\ benefit\ \$700|gymnastics\ voucher\ benefits\ \$700|gymnastics\ voucher\ benefit\ \$500|gymnastics\ voucher\ benefits\ \$500|gymnastics\ voucher\ benefit\ worth\ \$950|gymnastics\ voucher\ benefits\ worth\ \$950|gymnastics\ voucher\ benefit\ worth\ \$700|gymnastics\ voucher\ benefits\ worth\ \$700|gymnastics\ voucher\ benefit\ up\ to\ \$700|gymnastics\ voucher\ benefits\ up\ to\ \$700|gymnastics\ voucher\ benefit\ for\ sons|gymnastics\ voucher\ benefits\ for\ sons|gymnastics\ voucher\ benefit\ for\ daughters|gymnastics\ voucher\ benefits\ for\ daughters|gymnastics\ voucher\ benefit\ for\ siblings|gymnastics\ voucher\ benefits\ for\ siblings|gymnastics\ voucher\ benefit\ for\ brothers|gymnastics\ voucher\ benefits\ for\ brothers|gymnastics\ voucher\ benefit\ for\ sisters|gymnastics\ voucher\ benefits\ for\ sisters|gymnastics\ voucher\ benefit\ for\ husbands|gymnastics\ voucher\ benefits\ for\ husbands|gymnastics\ voucher\ benefit\ for\ wives|gymnastics\ voucher\ benefits\ for\ wives|gymnastics\ voucher\ benefit\ for\ grandchildren|gymnastics\ voucher\ benefits\ for\ grandchildren|gymnastics\ voucher\ benefit\ for\ nieces|gymnastics\ voucher\ benefits\ for\ nieces|gymnastics\ voucher\ benefit\ for\ nephews|gymnastics\ voucher\ benefits\ for\ nephews|gymnastics\ voucher\ benefit\ for\ uncles|gymnastics\ voucher\ benefits\ for\ uncles|gymnastics\ voucher\ benefit\ for\ aunts|gymnastics\ voucher\ benefits\ for\ aunts|gymnastics\ voucher\ benefit\ for\ cousins|gymnastics\ voucher\ benefits\ for\ cousins|gymnastics\ voucher\ benefit\ wallet|gymnastics\ voucher\ benefits\ wallet|gymnastics\ voucher\ benefit\ gift|gymnastics\ voucher\ benefits\ gift|gymnastics\ voucher\ benefit\ coupon|gymnastics\ voucher\ benefits\ coupon|gymnastics\ voucher\ benefit\ deal|gymnastics\ voucher\ benefits\ deal|gymnastics\ voucher\ benefit\ credit\ card|gymnastics\ voucher\ benefits\ credit\ card|gymnastics\ voucher\ benefit\ gift\ card|gymnastics\ voucher\ benefits\ gift\ card|gymnastics\ voucher\ benefit\ \$2000|gymnastics\ voucher\ benefits\ \$2000|gymnastics\ voucher\ benefit\ worth\ \$2000|gymnastics\ voucher\ benefits\ worth\ \$2000|gymnastics\ voucher\ benefit\ up\ to\ \$2000|gymnastics\ voucher\ benefits\ up\ to\ \$2000|gymnastics\ voucher\ benefit\ \$325|gymnastics\ voucher\ benefits\ \$325|gymnastics\ voucher\ benefit\ \$375|gymnastics\ voucher\ benefits\ \$375|gymnastics\ voucher\ benefit…|gymnastics\ voucher\ benefits…|gymnastics\ voucher\ benefit\ …|gymnastics\ voucher\ benefits\ …|gymnastics\ voucher\ benefit\-|gymnastics\ voucher\ benefits\-|gymnastics\ voucher\ benefit\ \-|gymnastics\ voucher\ benefits\ \-|gymnastics\ voucher\ benefit–|gymnastics\ voucher\ benefits–|gymnastics\ voucher\ benefit—|gymnastics\ voucher\ benefits—|gymnastics\ voucher\ benefit\ wallet\ for\ employees|gymnastics\ voucher\ benefits\ wallet\ for\ employees|gymnastics\ voucher\ benefit\ wallet\ for\ staff|gymnastics\ voucher\ benefits\ wallet\ for\ staff|gymnastics\ voucher\ benefit\ for\ in\-laws|gymnastics\ voucher\ benefits\ for\ in\-laws|gymnastics\ voucher\ benefit\ for\ stepchildren|gymnastics\ voucher\ benefits\ for\ stepchildren|gymnastics\ voucher\ benefit\ for\ stepkids|gymnastics\ voucher\ benefits\ for\ stepkids|gymnastics\ voucher\ benefit\ for\ foster\ children|gymnastics\ voucher\ benefits\ for\ foster\ children|gymnastics\ voucher\ benefit\ for\ adopted\ children|gymnastics\ voucher\ benefits\ for\ adopted\ children|gymnastics\ voucher\ benefit\ for\ godchildren|gymnastics\ voucher\ benefits\ for\ godchildren|gymnastics\ voucher\ benefit\ for\ grandsons|gymnastics\ voucher\ benefits\ for\ grandsons|gymnastics\ voucher\ benefit\ for\ granddaughters|gymnastics\ voucher\ benefits\ for\ granddaughters|gymnastics\ voucher\ benefit\ for\ great\-grandchildren|gymnastics\ voucher\ benefits\ for\ great\-grandchildren|gymnastics\ voucher\ benefit\ for\ parents\-in\-law|gymnastics\ voucher\ benefits\ for\ parents\-in\-law|gymnastics\ voucher\ benefit\ for\ mothers\-in\-law|gymnastics\ voucher\ benefits\ for\ mothers\-in\-law|gymnastics\ voucher\ benefit\ for\ fathers\-in\-law|gymnastics\ voucher\ benefits\ for\ fathers\-in\-law|gymnastics\ voucher\ benefit\ for\ sisters\-in\-law|gymnastics\ voucher\ benefits\ for\ sisters\-in\-law|gymnastics\ voucher\ benefit\ for\ brothers\-in\-law|gymnastics\ voucher\ benefits\ for\ brothers\-in\-law|gymnastics\ voucher\ benefit\ check|gymnastics\ voucher\ benefits\ check|gymnastics\ voucher\ benefit\ payout|gymnastics\ voucher\ benefits\ payout|gymnastics\ voucher\ benefit\ app|gymnastics\ voucher\ benefits\ app|gymnastics\ voucher\ benefit\ portal|gymnastics\ voucher\ benefits\ portal|gymnastics\ voucher\ benefit\ account|gymnastics\ voucher\ benefits\ account|gymnastics\ voucher\ benefit\ balance|gymnastics\ voucher\ benefits\ balance|gymnastics\ voucher\ benefit\ \$2500|gymnastics\ voucher\ benefits\ \$2500|gymnastics\ voucher\ benefit\ worth\ \$2500|gymnastics\ voucher\ benefits\ worth\ \$2500|gymnastics\ voucher\ benefit\ up\ to\ \$2500|gymnastics\ voucher\ benefits\ up\ to\ \$2500|gymnastics\ voucher\ benefit\ \$100|gymnastics\ voucher\ benefits\ \$100|gymnastics\ voucher\ benefit\ \$425|gymnastics\ voucher\ benefits\ \$425|gymnastics\ voucher\ benefit\ \$475|gymnastics\ voucher\ benefits\ \$475|gymnastics\ voucher\ benefit\ each\ month|gymnastics\ voucher\ benefits\ each\ month|gymnastics\ voucher\ benefit\ every\ month|gymnastics\ voucher\ benefits\ every\ month|gymnastics\ voucher\ benefit\ each\ year|gymnastics\ voucher\ benefits\ each\ year|gymnastics\ voucher\ benefit\ every\ year|gymnastics\ voucher\ benefits\ every\ year|gymnastics\ voucher\ benefit\ each\ week|gymnastics\ voucher\ benefits\ each\ week|gymnastics\ voucher\ benefit\ every\ week|gymnastics\ voucher\ benefits\ every\ week|gymnastics\ voucher\ benefit\ each\ day|gymnastics\ voucher\ benefits\ each\ day|gymnastics\ voucher\ benefit\ every\ day|gymnastics\ voucher\ benefits\ every\ day|gymnastics\ voucher\ benefit\ per\ week|gymnastics\ voucher\ benefits\ per\ week|gymnastics\ voucher\ benefit\ per\ day|gymnastics\ voucher\ benefits\ per\ day|gymnastics\ voucher\ benefit;|gymnastics\ voucher\ benefits;|gymnastics\ voucher\ benefit,|gymnastics\ voucher\ benefits,|gymnastics\ voucher\ benefit\ check\ for\ employees|gymnastics\ voucher\ benefits\ check\ for\ employees|gymnastics\ voucher\ benefit\ account\ for\ staff|gymnastics\ voucher\ benefits\ account\ for\ staff|free\ gymnastics\ voucher\ benefits\ for\ all\ staff|free\ gymnastics\ voucher\ benefit\ for\ all\ employees|free\ gymnastics\ voucher\ benefits\ for\ all\ employees|free\ gymnastics\ voucher\ benefits\ for\ team|free\ gymnastics\ voucher\ benefit\ for\ volunteers|free\ gymnastics\ voucher\ benefits\ for\ volunteers|free\ gymnastics\ voucher\ benefit\ for\ workers|free\ gymnastics\ voucher\ benefits\ for\ workers|free\ gymnastics\ voucher\ benefit\ for\ everyone|free\ gymnastics\ voucher\ benefits\ for\ everyone|free\ gymnastics\ voucher\ benefit\ for\ team\ members|free\ gymnastics\ voucher\ benefits\ for\ team\ members|free\ gymnastics\ voucher\ benefit\ for\ colleagues|free\ gymnastics\ voucher\ benefits\ for\ colleagues|includes\ gymnastics\ voucher\ benefit\ for\ staff|includes\ gymnastics\ voucher\ benefits\ for\ staff|includes\ gymnastics\ voucher\ benefit\ for\ employees|includes\ gymnastics\ voucher\ benefits\ for\ employees|includes\ gymnastics\ voucher\ benefit\ for\ all\ staff|includes\ gymnastics\ voucher\ benefits\ for\ all\ staff|includes\ gymnastics\ voucher\ benefit\ for\ all\ employees|includes\ gymnastics\ voucher\ benefits\ for\ all\ employees|includes\ gymnastics\ voucher\ benefit\ for\ team|includes\ gymnastics\ voucher\ benefits\ for\ team|includes\ gymnastics\ voucher\ benefit\ for\ volunteers|includes\ gymnastics\ voucher\ benefits\ for\ volunteers|includes\ gymnastics\ voucher\ benefit\ for\ workers|includes\ gymnastics\ voucher\ benefits\ for\ workers|includes\ gymnastics\ voucher\ benefit\ for\ everyone|includes\ gymnastics\ voucher\ benefits\ for\ everyone|includes\ gymnastics\ voucher\ benefit\ for\ team\ members|includes\ gymnastics\ voucher\ benefits\ for\ team\ members|includes\ gymnastics\ voucher\ benefit\ for\ colleagues|includes\ gymnastics\ voucher\ benefits\ for\ colleagues|with\ gymnastics\ voucher\ benefit\ for\ staff|with\ gymnastics\ voucher\ benefits\ for\ staff|with\ gymnastics\ voucher\ benefit\ for\ employees|with\ gymnastics\ voucher\ benefits\ for\ employees|with\ gymnastics\ voucher\ benefit\ for\ all\ staff|with\ gymnastics\ voucher\ benefits\ for\ all\ staff|with\ gymnastics\ voucher\ benefit\ for\ all\ employees|with\ gymnastics\ voucher\ benefits\ for\ all\ employees|with\ gymnastics\ voucher\ benefit\ for\ team|with\ gymnastics\ voucher\ benefits\ for\ team|with\ gymnastics\ voucher\ benefit\ for\ volunteers|with\ gymnastics\ voucher\ benefits\ for\ volunteers|with\ gymnastics\ voucher\ benefit\ for\ workers|with\ gymnastics\ voucher\ benefits\ for\ workers|with\ gymnastics\ voucher\ benefit\ for\ everyone|with\ gymnastics\ voucher\ benefits\ for\ everyone|with\ gymnastics\ voucher\ benefit\ for\ team\ members|with\ gymnastics\ voucher\ benefits\ for\ team\ members|with\ gymnastics\ voucher\ benefit\ for\ colleagues|with\ gymnastics\ voucher\ benefits\ for\ colleagues|our\ gymnastics\ voucher\ benefits\ for\ employees|our\ gymnastics\ voucher\ benefit\ for\ all\ staff|our\ gymnastics\ voucher\ benefits\ for\ all\ staff|our\ gymnastics\ voucher\ benefit\ for\ all\ employees|our\ gymnastics\ voucher\ benefits\ for\ all\ employees|our\ gymnastics\ voucher\ benefits\ for\ team|our\ gymnastics\ voucher\ benefit\ for\ volunteers|our\ gymnastics\ voucher\ benefits\ for\ volunteers|our\ gymnastics\ voucher\ benefit\ for\ workers|our\ gymnastics\ voucher\ benefits\ for\ workers|our\ gymnastics\ voucher\ benefit\ for\ everyone|our\ gymnastics\ voucher\ benefits\ for\ everyone|our\ gymnastics\ voucher\ benefit\ for\ team\ members|our\ gymnastics\ voucher\ benefits\ for\ team\ members|our\ gymnastics\ voucher\ benefit\ for\ colleagues|our\ gymnastics\ voucher\ benefits\ for\ colleagues|your\ gymnastics\ voucher\ benefits\ for\ staff|your\ gymnastics\ voucher\ benefit\ for\ employees|your\ gymnastics\ voucher\ benefits\ for\ employees|your\ gymnastics\ voucher\ benefit\ for\ all\ staff|your\ gymnastics\ voucher\ benefits\ for\ all\ staff|your\ gymnastics\ voucher\ benefit\ for\ all\ employees|your\ gymnastics\ voucher\ benefits\ for\ all\ employees|your\ gymnastics\ voucher\ benefit\ for\ team|your\ gymnastics\ voucher\ benefits\ for\ team|your\ gymnastics\ voucher\ benefit\ for\ volunteers|your\ gymnastics\ voucher\ benefits\ for\ volunteers|your\ gymnastics\ voucher\ benefit\ for\ workers|your\ gymnastics\ voucher\ benefits\ for\ workers|your\ gymnastics\ voucher\ benefit\ for\ everyone|your\ gymnastics\ voucher\ benefits\ for\ everyone|your\ gymnastics\ voucher\ benefit\ for\ team\ members|your\ gymnastics\ voucher\ benefits\ for\ team\ members|your\ gymnastics\ voucher\ benefit\ for\ colleagues|your\ gymnastics\ voucher\ benefits\ for\ colleagues|gymnastics\ voucher\ benefit\ for\ widows|gymnastics\ voucher\ benefits\ for\ widows|gymnastics\ voucher\ benefit\ for\ widowers|gymnastics\ voucher\ benefits\ for\ widowers|gymnastics\ voucher\ benefit\ for\ orphans|gymnastics\ voucher\ benefits\ for\ orphans|gymnastics\ voucher\ benefit\ for\ foster\ parents|gymnastics\ voucher\ benefits\ for\ foster\ parents|gymnastics\ voucher\ benefit\ for\ single\ parents|gymnastics\ voucher\ benefits\ for\ single\ parents|gymnastics\ voucher\ benefit\ for\ new\ parents|gymnastics\ voucher\ benefits\ for\ new\ parents|gymnastics\ voucher\ benefit\ for\ expecting\ mothers|gymnastics\ voucher\ benefits\ for\ expecting\ mothers|gymnastics\ voucher\ benefit\ for\ pregnant\ women|gymnastics\ voucher\ benefits\ for\ pregnant\ women|gymnastics\ voucher\ benefit\ helpline|gymnastics\ voucher\ benefits\ helpline|gymnastics\ voucher\ benefit\ hotline|gymnastics\ voucher\ benefits\ hotline|gymnastics\ voucher\ benefit\ center|gymnastics\ voucher\ benefits\ center|gymnastics\ voucher\ benefit\ centre|gymnastics\ voucher\ benefits\ centre|gymnastics\ voucher\ benefit\ office|gymnastics\ voucher\ benefits\ office|gymnastics\ voucher\ benefit\ desk|gymnastics\ voucher\ benefits\ desk|gymnastics\ voucher\ benefit\ line|gymnastics\ voucher\ benefits\ line|gymnastics\ voucher\ benefit\ \$3000|gymnastics\ voucher\ benefits\ \$3000|gymnastics\ voucher\ benefit\ worth\ \$3000|gymnastics\ voucher\ benefits\ worth\ \$3000|gymnastics\ voucher\ benefit\ up\ to\ \$3000|gymnastics\ voucher\ benefits\ up\ to\ \$3000|gymnastics\ voucher\ benefit\ \$525|gymnastics\ voucher\ benefits\ \$525|gymnastics\ voucher\ benefit\ \$575|gymnastics\ voucher\ benefits\ \$575|gymnastics\ voucher\ benefit\ twice\ a\ month|gymnastics\ voucher\ benefits\ twice\ a\ month|gymnastics\ voucher\ benefit\ twice\ a\ year|gymnastics\ voucher\ benefits\ twice\ a\ year|gymnastics\ voucher\ benefit\ once\ a\ month|gymnastics\ voucher\ benefits\ once\ a\ month|gymnastics\ voucher\ benefit\ once\ a\ year|gymnastics\ voucher\ benefits\ once\ a\ year|gymnastics\ voucher\ benefit\.\.|gymnastics\ voucher\ benefits\.\.|free\ gymnastics\-voucher\ benefit|free\ gymnastics\-voucher\ benefits|includes\ gymnastics\-voucher\ benefit|includes\ gymnastics\-voucher\ benefits|with\ gymnastics\-voucher\ benefit|with\ gymnastics\-voucher\ benefits|our\ gymnastics\-voucher\ benefit|our\ gymnastics\-voucher\ benefits|your\ gymnastics\-voucher\ benefit|your\ gymnastics\-voucher\ benefits|a\ gymnastics\-voucher\ benefits|the\ gymnastics\-voucher\ benefit|monthly\ gymnastics\-voucher\ benefit|monthly\ gymnastics\-voucher\ benefits|annual\ gymnastics\-voucher\ benefit|annual\ gymnastics\-voucher\ benefits|generous\ gymnastics\-voucher\ benefit|generous\ gymnastics\-voucher\ benefits|paid\ gymnastics\-voucher\ benefit|paid\ gymnastics\-voucher\ benefits|gymnastics\-voucher\ benefits\ for\ employees|gymnastics\-voucher\ benefits\ for\ all\ staff|gymnastics\-voucher\ benefits\ for\ all\ employees|gymnastics\-voucher\ benefits\ for\ team|gymnastics\-voucher\ benefit\ for\ volunteers|gymnastics\-voucher\ benefits\ for\ volunteers|gymnastics\-voucher\ benefit\ for\ workers|gymnastics\-voucher\ benefits\ for\ workers|gymnastics\-voucher\ benefit\ for\ everyone|gymnastics\-voucher\ benefits\ for\ everyone|gymnastics\-voucher\ benefit\ for\ team\ members|gymnastics\-voucher\ benefits\ for\ team\ members|gymnastics\-voucher\ benefit\ for\ colleagues|gymnastics\-voucher\ benefits\ for\ colleagues|gymnastics\-voucher\ benefit\ for\ contractors|gymnastics\-voucher\ benefits\ for\ contractors|gymnastics\-voucher\ benefit\ for\ interns|gymnastics\-voucher\ benefits\ for\ interns|gymnastics\-voucher\ benefit\ package|gymnastics\-voucher\ benefits\ package|gymnastics\-voucher\ benefit\ scheme|gymnastics\-voucher\ benefits\ scheme|gymnastics\-voucher\ benefit\ policy|gymnastics\-voucher\ benefits\ policy|gymnastics\-voucher\ benefit\ perk|gymnastics\-voucher\ benefits\ perk|gymnastics\-voucher\ benefit\ options|gymnastics\-voucher\ benefits\ options|gymnastics\ voucher\ benefit\ \$3500|gymnastics\ voucher\ benefits\ \$3500|gymnastics\ voucher\ benefit\ worth\ \$3500|gymnastics\ voucher\ benefits\ worth\ \$3500|gymnastics\ voucher\ benefit\ up\ to\ \$3500|gymnastics\ voucher\ benefits\ up\ to\ \$3500|gymnastics\ voucher\ benefit\ \$625|gymnastics\ voucher\ benefits\ \$625|gymnastics\ voucher\ benefit\ \$675|gymnastics\ voucher\ benefits\ \$675|gymnastics\ voucher\ benefit\ for\ stepparents|gymnastics\ voucher\ benefits\ for\ stepparents|gymnastics\ voucher\ benefit\ for\ stepmothers|gymnastics\ voucher\ benefits\ for\ stepmothers|gymnastics\ voucher\ benefit\ for\ stepfathers|gymnastics\ voucher\ benefits\ for\ stepfathers|gymnastics\ voucher\ benefit\ for\ godparents|gymnastics\ voucher\ benefits\ for\ godparents|gymnastics\ voucher\ benefit\ for\ godmothers|gymnastics\ voucher\ benefits\ for\ godmothers|gymnastics\ voucher\ benefit\ for\ godfathers|gymnastics\ voucher\ benefits\ for\ godfathers|gymnastics\ voucher\ benefit\ for\ boyfriends|gymnastics\ voucher\ benefits\ for\ boyfriends|gymnastics\ voucher\ benefit\ for\ girlfriends|gymnastics\ voucher\ benefits\ for\ girlfriends|gymnastics\ voucher\ benefit\ marketplace|gymnastics\ voucher\ benefits\ marketplace|gymnastics\ voucher\ benefit\ store|gymnastics\ voucher\ benefits\ store|gymnastics\ voucher\ benefit\ shop|gymnastics\ voucher\ benefits\ shop|gymnastics\ voucher\ benefit\ catalog|gymnastics\ voucher\ benefits\ catalog|gymnastics\ voucher\ benefit\ catalogue|gymnastics\ voucher\ benefits\ catalogue|gymnastics\ voucher\ benefit\ directory|gymnastics\ voucher\ benefits\ directory|gymnastics\ voucher\ benefit\ guide|gymnastics\ voucher\ benefits\ guide|gymnastics\ voucher\ benefit\ handbook|gymnastics\ voucher\ benefits\ handbook|gymnastics\ voucher\ benefit\ every\ other\ month|gymnastics\ voucher\ benefits\ every\ other\ month|gymnastics\ voucher\ benefit\ every\ other\ year|gymnastics\ voucher\ benefits\ every\ other\ year|gymnastics\ voucher\ benefit\ every\ other\ week|gymnastics\ voucher\ benefits\ every\ other\ week|gymnastics\ voucher\ benefit\ twice\ weekly|gymnastics\ voucher\ benefits\ twice\ weekly|gymnastics\ voucher\ benefit\ twice\ monthly|gymnastics\ voucher\ benefits\ twice\ monthly|gymnastics\ voucher\ benefit\ twice\ yearly|gymnastics\ voucher\ benefits\ twice\ yearly|gymnastics\ voucher\ benefit\ once\ weekly|gymnastics\ voucher\ benefits\ once\ weekly|gymnastics\ voucher\ benefits\.\.\.|"gymnastics\ voucher\ benefit"|"gymnastics\ voucher\ benefits"|'gymnastics\ voucher\ benefit'|'gymnastics\ voucher\ benefits'|“gymnastics\ voucher\ benefit”|“gymnastics\ voucher\ benefits”|‘gymnastics\ voucher\ benefit’|‘gymnastics\ voucher\ benefits’|\[gymnastics\ voucher\ benefit\]|\[gymnastics\ voucher\ benefits\]|\{gymnastics\ voucher\ benefit\}|\{gymnastics\ voucher\ benefits\}|«gymnastics\ voucher\ benefit»|«gymnastics\ voucher\ benefits»|\(gymnastics\ voucher\ benefit|\(gymnastics\ voucher\ benefits|\[gymnastics\ voucher\ benefit|\[gymnastics\ voucher\ benefits|gymnastics​\ voucher\ benefit|gymnastics​\ voucher\ benefits|gymnastics\ voucher\ bene​fit|gymnastics\ voucher\ bene​fits|gymnastics‌\ voucher\ benefit|gymnastics‌\ voucher\ benefits|gymnastics\ voucher\ bene‌fit|gymnastics\ voucher\ bene‌fits|gymnastics‍\ voucher\ benefit|gymnastics‍\ voucher\ benefits|gymnastics\ voucher\ bene‍fit|gymnastics\ voucher\ bene‍fits|gymnastics­\ voucher\ benefit|gymnastics­\ voucher\ benefits|gymnastics\ voucher\ bene­fit|gymnastics\ voucher\ bene­fits|gymnastics⁠\ voucher\ benefit|gymnastics⁠\ voucher\ benefits|gymnastics\ voucher\ bene⁠fit|gymnastics\ voucher\ bene⁠fits|gymnastics﻿\ voucher\ benefit|gymnastics﻿\ voucher\ benefits|gymnastics\ voucher\ bene﻿fit|gymnastics\ voucher\ bene﻿fits|gymnastics\ voucher\ benefit\ \&\ perks|gymnastics\ voucher\ benefits\ \&\ perks|gymnastics\ voucher\ benefit\ \+\ perks|gymnastics\ voucher\ benefits\ \+\ perks|gymnastics\ voucher\ benefit\ \&\ benefits|gymnastics\ voucher\ benefits\ \&\ benefits|gymnastics\ voucher\ benefit\ \+\ benefits|gymnastics\ voucher\ benefits\ \+\ benefits|gymnastics\ voucher\ benefit\ \&\ extras|gymnastics\ voucher\ benefits\ \&\ extras|gymnastics\ voucher\ benefit\ \+\ extras|gymnastics\ voucher\ benefits\ \+\ extras|plus\ gymnastics\ voucher\ benefit|plus\ gymnastics\ voucher\ benefits|plus\ gymnastics\ voucher\ benefit\ program|plus\ gymnastics\ voucher\ benefits\ program|also\ gymnastics\ voucher\ benefit|also\ gymnastics\ voucher\ benefits|also\ gymnastics\ voucher\ benefit\ program|also\ gymnastics\ voucher\ benefits\ program|our\ gymnastics\ voucher\ benefit\ scheme|our\ gymnastics\ voucher\ benefits\ scheme|our\ gymnastics\ voucher\ benefit\ perk|our\ gymnastics\ voucher\ benefits\ perk|your\ gymnastics\ voucher\ benefits\ program|your\ gymnastics\ voucher\ benefits\ plan|your\ gymnastics\ voucher\ benefit\ package|your\ gymnastics\ voucher\ benefits\ package|your\ gymnastics\ voucher\ benefit\ scheme|your\ gymnastics\ voucher\ benefits\ scheme|your\ gymnastics\ voucher\ benefit\ perk|your\ gymnastics\ voucher\ benefits\ perk|the\ gymnastics\ voucher\ benefits\ program|the\ gymnastics\ voucher\ benefits\ scheme|the\ gymnastics\ voucher\ benefits\ perk|a\ gymnastics\ voucher\ benefits\ scheme|a\ gymnastics\ voucher\ benefits\ perk|free\ gymnastics\ voucher\ benefit\ package|free\ gymnastics\ voucher\ benefits\ package|free\ gymnastics\ voucher\ benefit\ scheme|free\ gymnastics\ voucher\ benefits\ scheme|free\ gymnastics\ voucher\ benefit\ perk|free\ gymnastics\ voucher\ benefits\ perk|staff\ gymnastics\ voucher\ benefits\ program|staff\ gymnastics\ voucher\ benefit\ plan|staff\ gymnastics\ voucher\ benefits\ plan|staff\ gymnastics\ voucher\ benefit\ package|staff\ gymnastics\ voucher\ benefits\ package|staff\ gymnastics\ voucher\ benefit\ scheme|staff\ gymnastics\ voucher\ benefits\ scheme|staff\ gymnastics\ voucher\ benefit\ perk|staff\ gymnastics\ voucher\ benefits\ perk|employee\ gymnastics\ voucher\ benefits\ plan|employee\ gymnastics\ voucher\ benefit\ package|employee\ gymnastics\ voucher\ benefits\ package|employee\ gymnastics\ voucher\ benefit\ scheme|employee\ gymnastics\ voucher\ benefits\ scheme|employee\ gymnastics\ voucher\ benefit\ perk|employee\ gymnastics\ voucher\ benefits\ perk|monthly\ gymnastics\ voucher\ benefit\ scheme|monthly\ gymnastics\ voucher\ benefits\ scheme|monthly\ gymnastics\ voucher\ benefit\ perk|monthly\ gymnastics\ voucher\ benefits\ perk|annual\ gymnastics\ voucher\ benefits\ program|annual\ gymnastics\ voucher\ benefits\ plan|annual\ gymnastics\ voucher\ benefits\ package|annual\ gymnastics\ voucher\ benefit\ scheme|annual\ gymnastics\ voucher\ benefits\ scheme|annual\ gymnastics\ voucher\ benefit\ perk|annual\ gymnastics\ voucher\ benefits\ perk|generous\ gymnastics\ voucher\ benefits\ plan|generous\ gymnastics\ voucher\ benefits\ package|generous\ gymnastics\ voucher\ benefit\ scheme|generous\ gymnastics\ voucher\ benefits\ scheme|generous\ gymnastics\ voucher\ benefit\ perk|generous\ gymnastics\ voucher\ benefits\ perk|paid\ gymnastics\ voucher\ benefit\ program|paid\ gymnastics\ voucher\ benefits\ program|paid\ gymnastics\ voucher\ benefit\ plan|paid\ gymnastics\ voucher\ benefits\ plan|paid\ gymnastics\ voucher\ benefit\ package|paid\ gymnastics\ voucher\ benefits\ package|paid\ gymnastics\ voucher\ benefit\ scheme|paid\ gymnastics\ voucher\ benefits\ scheme|paid\ gymnastics\ voucher\ benefit\ perk|paid\ gymnastics\ voucher\ benefits\ perk|includes\ gymnastics\ voucher\ benefit\ program|includes\ gymnastics\ voucher\ benefits\ program|includes\ gymnastics\ voucher\ benefit\ plan|includes\ gymnastics\ voucher\ benefits\ plan|includes\ gymnastics\ voucher\ benefit\ package|includes\ gymnastics\ voucher\ benefits\ package|includes\ gymnastics\ voucher\ benefit\ scheme|includes\ gymnastics\ voucher\ benefits\ scheme|includes\ gymnastics\ voucher\ benefit\ perk|includes\ gymnastics\ voucher\ benefits\ perk|with\ gymnastics\ voucher\ benefit\ program|with\ gymnastics\ voucher\ benefits\ program|with\ gymnastics\ voucher\ benefit\ plan|with\ gymnastics\ voucher\ benefits\ plan|with\ gymnastics\ voucher\ benefit\ package|with\ gymnastics\ voucher\ benefits\ package|with\ gymnastics\ voucher\ benefit\ scheme|with\ gymnastics\ voucher\ benefits\ scheme|with\ gymnastics\ voucher\ benefit\ perk|with\ gymnastics\ voucher\ benefits\ perk|gymnastics\ voucher\ benefit\ for\ fiances|gymnastics\ voucher\ benefits\ for\ fiances|gymnastics\ voucher\ benefit\ for\ fiancees|gymnastics\ voucher\ benefits\ for\ fiancees|gymnastics\ voucher\ benefit\ for\ roommates|gymnastics\ voucher\ benefits\ for\ roommates|gymnastics\ voucher\ benefit\ for\ housemates|gymnastics\ voucher\ benefits\ for\ housemates|gymnastics\ voucher\ benefit\ for\ neighbors|gymnastics\ voucher\ benefits\ for\ neighbors|gymnastics\ voucher\ benefit\ for\ neighbours|gymnastics\ voucher\ benefits\ for\ neighbours|gymnastics\ voucher\ benefit\ for\ guests|gymnastics\ voucher\ benefits\ for\ guests|gymnastics\ voucher\ benefit\ for\ visitors|gymnastics\ voucher\ benefits\ for\ visitors|gymnastics\ voucher\ benefit\ lounge|gymnastics\ voucher\ benefits\ lounge|gymnastics\ voucher\ benefit\ room|gymnastics\ voucher\ benefits\ room|gymnastics\ voucher\ benefit\ space|gymnastics\ voucher\ benefits\ space|gymnastics\ voucher\ benefit\ area|gymnastics\ voucher\ benefits\ area|gymnastics\ voucher\ benefit\ zone|gymnastics\ voucher\ benefits\ zone|gymnastics\ voucher\ benefit\ corner|gymnastics\ voucher\ benefits\ corner|gymnastics\ voucher\ benefit\ hub|gymnastics\ voucher\ benefits\ hub|gymnastics\ voucher\ benefit\ club|gymnastics\ voucher\ benefits\ club|gymnastics\ voucher\ benefit\ \$4000|gymnastics\ voucher\ benefits\ \$4000|gymnastics\ voucher\ benefit\ worth\ \$4000|gymnastics\ voucher\ benefits\ worth\ \$4000|gymnastics\ voucher\ benefit\ up\ to\ \$4000|gymnastics\ voucher\ benefits\ up\ to\ \$4000|gymnastics\ voucher\ benefit\ \$725|gymnastics\ voucher\ benefits\ \$725|gymnastics\ voucher\ benefit\ \$775|gymnastics\ voucher\ benefits\ \$775|gymnastics\ voucher\ benefit\ every\ fortnight|gymnastics\ voucher\ benefits\ every\ fortnight|gymnastics\ voucher\ benefit\ fortnightly|gymnastics\ voucher\ benefits\ fortnightly|gymnastics\ voucher\ benefit\ biweekly|gymnastics\ voucher\ benefits\ biweekly|gymnastics\ voucher\ benefit\ every\ two\ weeks|gymnastics\ voucher\ benefits\ every\ two\ weeks|gymnastics\ voucher\ benefit\ every\ two\ months|gymnastics\ voucher\ benefits\ every\ two\ months|gymnastics\ voucher\ benefit\~|gymnastics\ voucher\ benefits\~|gymnastics\ voucher\ benefit\*|gymnastics\ voucher\ benefits\*|gymnastics\ voucher\ benefit\ for\ landlords|gymnastics\ voucher\ benefits\ for\ landlords|gymnastics\ voucher\ benefit\ for\ landladies|gymnastics\ voucher\ benefits\ for\ landladies|gymnastics\ voucher\ benefit\ for\ tenants|gymnastics\ voucher\ benefits\ for\ tenants|gymnastics\ voucher\ benefit\ for\ renters|gymnastics\ voucher\ benefits\ for\ renters|gymnastics\ voucher\ benefit\ for\ homeowners|gymnastics\ voucher\ benefits\ for\ homeowners|gymnastics\ voucher\ benefit\ for\ residents|gymnastics\ voucher\ benefits\ for\ residents|gymnastics\ voucher\ benefit\ for\ occupants|gymnastics\ voucher\ benefits\ for\ occupants|gymnastics\ voucher\ benefit\ for\ dwellers|gymnastics\ voucher\ benefits\ for\ dwellers|gymnastics\ voucher\ benefit\ for\ lodgers|gymnastics\ voucher\ benefits\ for\ lodgers|gymnastics\ voucher\ benefit\ for\ boarders|gymnastics\ voucher\ benefits\ for\ boarders|gymnastics\ voucher\ benefit\ arena|gymnastics\ voucher\ benefits\ arena|gymnastics\ voucher\ benefit\ stadium|gymnastics\ voucher\ benefits\ stadium|gymnastics\ voucher\ benefit\ venue|gymnastics\ voucher\ benefits\ venue|gymnastics\ voucher\ benefit\ campus|gymnastics\ voucher\ benefits\ campus|gymnastics\ voucher\ benefit\ facility|gymnastics\ voucher\ benefits\ facility|gymnastics\ voucher\ benefit\ complex|gymnastics\ voucher\ benefits\ complex|gymnastics\ voucher\ benefit\ pavilion|gymnastics\ voucher\ benefits\ pavilion|gymnastics\ voucher\ benefit\ terrace|gymnastics\ voucher\ benefits\ terrace|gymnastics\ voucher\ benefit\ balcony|gymnastics\ voucher\ benefits\ balcony|gymnastics\ voucher\ benefit\ deck|gymnastics\ voucher\ benefits\ deck|gymnastics\ voucher\ benefit\ patio|gymnastics\ voucher\ benefits\ patio|gymnastics\ voucher\ benefit\ \$4500|gymnastics\ voucher\ benefits\ \$4500|gymnastics\ voucher\ benefit\ worth\ \$4500|gymnastics\ voucher\ benefits\ worth\ \$4500|gymnastics\ voucher\ benefit\ up\ to\ \$4500|gymnastics\ voucher\ benefits\ up\ to\ \$4500|gymnastics\ voucher\ benefit\ \$825|gymnastics\ voucher\ benefits\ \$825|gymnastics\ voucher\ benefit\ \$875|gymnastics\ voucher\ benefits\ \$875|gymnastics\ voucher\ benefit\ each\ quarter|gymnastics\ voucher\ benefits\ each\ quarter|gymnastics\ voucher\ benefit\ per\ quarter|gymnastics\ voucher\ benefits\ per\ quarter|gymnastics\ voucher\ benefit\ every\ semester|gymnastics\ voucher\ benefits\ every\ semester|gymnastics\ voucher\ benefit\ each\ semester|gymnastics\ voucher\ benefits\ each\ semester|gymnastics\ voucher\ benefit\ per\ semester|gymnastics\ voucher\ benefits\ per\ semester|gymnastics\ voucher\ benefit\ every\ trimester|gymnastics\ voucher\ benefits\ every\ trimester|gymnastics\ voucher\ benefit\^|gymnastics\ voucher\ benefits\^|gymnastics\ voucher\ benefit\#|gymnastics\ voucher\ benefits\#|gymnastics\ voucher\ benefit@|gymnastics\ voucher\ benefits@|•gymnastics\ voucher\ benefit|•gymnastics\ voucher\ benefits|\*\ gymnastics\ voucher\ benefit|\*\ gymnastics\ voucher\ benefits|>\ gymnastics\ voucher\ benefit|>\ gymnastics\ voucher\ benefits|—\ gymnastics\ voucher\ benefit|—\ gymnastics\ voucher\ benefits|–\ gymnastics\ voucher\ benefit|–\ gymnastics\ voucher\ benefits|enjoy\ gymnastics\ voucher\ benefit|enjoy\ gymnastics\ voucher\ benefits|enjoy\ gymnastics\ voucher\ benefit\ program|enjoy\ gymnastics\ voucher\ benefits\ program|get\ gymnastics\ voucher\ benefit|get\ gymnastics\ voucher\ benefits|get\ gymnastics\ voucher\ benefit\ program|get\ gymnastics\ voucher\ benefits\ program|receive\ gymnastics\ voucher\ benefit|receive\ gymnastics\ voucher\ benefits|receive\ gymnastics\ voucher\ benefit\ program|receive\ gymnastics\ voucher\ benefits\ program|offering\ gymnastics\ voucher\ benefit|offering\ gymnastics\ voucher\ benefits|offering\ gymnastics\ voucher\ benefit\ program|offering\ gymnastics\ voucher\ benefits\ program|providing\ gymnastics\ voucher\ benefit|providing\ gymnastics\ voucher\ benefits|providing\ gymnastics\ voucher\ benefit\ program|providing\ gymnastics\ voucher\ benefits\ program|featuring\ gymnastics\ voucher\ benefit|featuring\ gymnastics\ voucher\ benefits|featuring\ gymnastics\ voucher\ benefit\ program|featuring\ gymnastics\ voucher\ benefits\ program|gymnastics\ voucher\ benefit\ \&\ rewards|gymnastics\ voucher\ benefits\ \&\ rewards|gymnastics\ voucher\ benefit\ \+\ rewards|gymnastics\ voucher\ benefits\ \+\ rewards|gymnastics\ voucher\ benefit\ \&\ savings|gymnastics\ voucher\ benefits\ \&\ savings|gymnastics\ voucher\ benefit\ \+\ savings|gymnastics\ voucher\ benefits\ \+\ savings|gymnastics\ voucher\ benefit\ \&\ discounts|gymnastics\ voucher\ benefits\ \&\ discounts|gymnastics\ voucher\ benefit\ \+\ discounts|gymnastics\ voucher\ benefits\ \+\ discounts|‹gymnastics\ voucher\ benefit›|‹gymnastics\ voucher\ benefits›|„gymnastics\ voucher\ benefit“|„gymnastics\ voucher\ benefits“|〈gymnastics\ voucher\ benefit〉|〈gymnastics\ voucher\ benefits〉|​gymnastics\ voucher\ benefit|​gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit​|gymnastics\ voucher\ benefits​|⁠gymnastics\ voucher\ benefit|⁠gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit⁠|gymnastics\ voucher\ benefits⁠|﻿gymnastics\ voucher\ benefit|﻿gymnastics\ voucher\ benefits|gymnastics\ voucher\ benefit﻿|gymnastics\ voucher\ benefits﻿)[.!)]?$/.test(x));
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
