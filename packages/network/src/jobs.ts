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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ program|ultimate\ ticket\ provided\ benefit|ultimate\ ticket\ allowance\ benefit|ultimate\ ticket\ stipend\ benefit|ultimate\ ticket\ coverage\ benefit|ultimate\ ticket\ perk\ benefit\ program|ultimate\ ticket\ access\ benefit\ program|ultimate\ ticket\ benefit\ provided|employee\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ program\ provided|ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ included|ultimate\ ticket\ benefit\ package|includes\ ultimate\ ticket\ benefit|free\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\-program|ultimate\-ticket\ benefit\-program|ultimate\ ticket\ benefit\ plan|ultimate\ ticket\ benefit\ offered|ultimate\ ticket\ benefits\ program|ultimate\ ticket\-benefit|ultimate\-ticket\ benefit|ultimate\-ticket\-benefit|ultimate\ ticket\-benefit\ program|ultimate\ ticket\ benefits\ package|employee\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefits\ included|ultimate\-ticket\ benefits|ultimate\ ticket\ benefits\ plan|ultimate\ ticket\ benefits\ offered|includes\ ultimate\ ticket\ benefits|free\ ultimate\ ticket\ benefits|a\ ultimate\ ticket\ benefit|the\ ultimate\ ticket\ benefit|\(ultimate\ ticket\ benefit\)|ultimate\ ticket\ benefit\?|ultimate\ ticket\ benefit:|ultimate–ticket\ benefit|a\ ultimate\ ticket\ benefits|the\ ultimate\ ticket\ benefits|free\ ultimate\ ticket\ benefits\ program|includes\ ultimate\ ticket\ benefit\ program|free\ ultimate\ ticket\ benefit\ program|ultimate\ ticket\ benefit\ available|ultimate\ ticket\ benefits\ available|our\ ultimate\ ticket\ benefit|with\ ultimate\ ticket\ benefit|ultimate\ ticket–benefit|ultimate\ ticket\ benefit\ for\ employees|ultimate\ ticket\ benefits\ for\ employees|ultimate\ ticket\ benefit\ for\ staff|ultimate\ ticket\ benefits\ for\ staff|ultimate\ ticket\ benefit\ for\ all\ staff|ultimate\ ticket\ benefits\ for\ all\ staff|ultimate—ticket\ benefit|ultimate\ ticket—benefit|ultimate—ticket\ benefits|ultimate\ ticket—benefits|ultimate–ticket\ benefits|ultimate\ ticket–benefits|ultimate\ ticket\-benefits|ultimate\-ticket\-benefits|ultimate\ ticket\-benefits\ program|ultimate\-ticket\ benefits\ program|ultimate\ ticket\ benefit\ for\ all\ employees|ultimate\ ticket\ benefits\ for\ all\ employees|ultimate\-ticket\ benefit\ program|ultimate\-ticket\ benefit\ plan|ultimate\-ticket\ benefits\ plan|ultimate\ ticket\ benefit\ programs|ultimate\ ticket\ benefits\ programs|ultimate\ ticket\ benefits\-program|ultimate–ticket\ benefit\ program|ultimate—ticket\ benefit\ program|a\ ultimate\ ticket\ benefit\ program|the\ ultimate\ ticket\ benefit\ program|a\ ultimate\ ticket\ benefits\ program|ultimate–ticket–benefit|ultimate–ticket–benefits|ultimate—ticket—benefit|ultimate\ ticket\ benefit\ for\ team|ultimate\ ticket\ benefits\ for\ team|ultimate\ ticket\ benefit\ for\ the\ team|ultimate\ ticket\ benefits\ for\ the\ team|including\ ultimate\ ticket\ benefit|including\ ultimate\ ticket\ benefits|includes\ a\ ultimate\ ticket\ benefit|includes\ the\ ultimate\ ticket\ benefit|including\ a\ ultimate\ ticket\ benefit|including\ the\ ultimate\ ticket\ benefit|your\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ packages|ultimate\ ticket\ benefit\ plans|ultimate\ ticket\ benefits\ packages|ultimate\ ticket\ benefits\ plans|ultimate\ ticket\ benefit\ for\ everyone|ultimate\ ticket\ benefits\ for\ everyone|ultimate\ ticket\ benefit\ for\ members|ultimate\ ticket\ benefit\ for\ workers|ultimate—ticket—benefits|ultimate\ ticket\ benefit\ for\ team\ members|ultimate\ ticket\ benefit\ for\ colleagues|ultimate\ ticket\ benefits\ for\ colleagues|ultimate\ ticket\ benefit\ for\ teammates|ultimate\ ticket\ benefits\ for\ teammates|ultimate\ ticket\ benefits\ for\ workers|ultimate\ ticket\ benefit\ for\ all\ workers|ultimate\ ticket\ benefit\ for\ personnel|ultimate\ ticket\ benefits\ for\ personnel|ultimate\ ticket\ benefits\ for\ all\ workers|ultimate\ ticket\ benefits\ for\ all\ members|ultimate\ ticket\ benefit\ for\ all\ members|ultimate\ ticket\ benefit\ program\ for\ employees|ultimate\ ticket\ benefits\ program\ for\ employees|ultimate\ ticket\ benefit\ plan\ for\ staff|ultimate\ ticket\ benefits\ plan\ for\ staff|ultimate\ ticket\ benefit\ program\ for\ staff|ultimate\ ticket\ benefit\ plan\ for\ employees|ultimate\ ticket\ benefits\ program\ for\ staff|ultimate\ ticket\ benefits\ plan\ for\ employees|ultimate\ ticket\ benefit\ for\ our\ staff|ultimate\ ticket\ benefits\ for\ our\ staff|ultimate\ ticket\ benefit\ for\ our\ team|ultimate\ ticket\ benefits\ for\ our\ team|ultimate\ ticket\ benefit\ for\ our\ employees|employee\ ultimate\ ticket\ benefit\ program|employee\ ultimate\ ticket\ benefits\ program|employee\ ultimate\ ticket\ benefit\ plan|employees\ ultimate\ ticket\ benefit\ program|staff\ ultimate\ ticket\ benefit\ program|monthly\ ultimate\ ticket\ benefit|monthly\ ultimate\ ticket\ benefits|monthly\ ultimate\ ticket\ benefit\ program|monthly\ ultimate\ ticket\ benefits\ program|monthly\ ultimate\ ticket\ benefit\ plan|monthly\ ultimate\ ticket\ benefits\ plan|free\ ultimate\ ticket\ benefit\ plan|free\ ultimate\ ticket\ benefits\ plan|ultimate\ ticket\ benefit\ plan\ provided|ultimate\ ticket\ benefits\ plan\ provided|ultimate\ ticket\ benefit\ package\ provided|our\ ultimate\ ticket\ benefits|ultimate\-ticket\ benefit\ for\ staff|ultimate\-ticket\ benefits\ for\ staff|ultimate\-ticket\ benefit\ for\ employees|ultimate\-ticket\ benefit\ for\ team|ultimate\-ticket\ benefit\ for\ all\ employees|ultimate\-ticket\ benefit\ for\ all\ staff|ultimate\ ticket\ benefit\ for\ contractors|ultimate\ ticket\ benefits\ for\ contractors|ultimate\ ticket\ benefit\ scheme|ultimate\ ticket\ benefits\ scheme|a\ ultimate\-ticket\-benefit|a\ ultimate\-ticket\ benefit|a\ ultimate\ ticket\-benefit|the\ ultimate\-ticket\-benefit|the\ ultimate\-ticket\ benefits|the\ ultimate\ ticket\-benefits|the\ ultimate\-ticket\-benefits|ultimate\-ticket\ benefits\ programs|ultimate\-ticket\-benefits\ programs|ultimate\ ticket\-benefits\ programs|annual\ ultimate\ ticket\ benefit|annual\ ultimate\ ticket\ benefits|annual\ ultimate\ ticket\ benefit\ program|annual\ ultimate\ ticket\ benefit\ plan|ultimate\ ticket\ benefit\ for\ interns|ultimate\ ticket\ benefits\ for\ interns|ultimate\ ticket\ benefit\ program\ for\ interns|generous\ ultimate\ ticket\ benefit|generous\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ for\ you|ultimate\ ticket\ benefits\ for\ you|with\ a\ ultimate\ ticket\ benefit|with\ a\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ program\ for\ team|ultimate\ ticket\ benefits\ program\ for\ team|ultimate\ ticket\ benefit\ plan\ for\ team|ultimate\ ticket\ benefits\ plan\ for\ team|ultimate\ ticket\ benefit\ program\ for\ the\ team|ultimate\ ticket\ benefit\ plan\ for\ the\ team|ultimate\ ticket\ benefit\ program\ for\ our\ team|ultimate\ ticket\ benefit\ plan\ for\ our\ team|ultimate\ ticket\ benefit\ package\ for\ team|ultimate\ ticket\ benefits\ package\ for\ team|ultimate\ ticket\ benefit\ programs\ for\ team|ultimate\ ticket\ benefit\ plans\ for\ team|ultimate\ ticket\ benefit\ for\ new\ hires|ultimate\ ticket\ benefits\ for\ new\ hires|ultimate\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ ultimate\ ticket\ benefit|quarterly\ ultimate\ ticket\ benefits|quarterly\ ultimate\ ticket\ benefit\ program|quarterly\ ultimate\ ticket\ benefit\ plan|ultimate\ tickets\ benefit|ultimate\ tickets\ benefits|ultimate\ ticket\ benefit\ monthly|ultimate\ ticket\ benefits\ monthly|wellness\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\.\.\.|ultimate\ ticket\ benefit\ program\ for\ all\ employees|ultimate\ ticket\ benefit\ plan\ for\ all\ staff|ultimate\ ticket\ benefit\ package\ for\ employees|ultimate\ ticket\ benefit\ program\ for\ contractors|ultimate\ ticket\ benefit\ scheme\ for\ employees|ultimate\ ticket\ benefit\ for\ all\ team\ members|ultimate\ ticket\ benefit\ available\ for\ employees|ultimate\ ticket\ benefit\ included\ for\ staff|ultimate\ ticket\ benefit\ stipend|ultimate\ ticket\ benefit\ of\ \$100|ultimate\ ticket\ benefits\ program\ for\ all\ employees|ultimate\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ ultimate\ ticket\ benefit|free\ monthly\ ultimate\ ticket\ benefits|monthly\ free\ ultimate\ ticket\ benefit|free\ weekly\ ultimate\ ticket\ benefit|free\ annual\ ultimate\ ticket\ benefit|free\ quarterly\ ultimate\ ticket\ benefit|weekly\ ultimate\ ticket\ benefit|weekly\ ultimate\ ticket\ benefits|daily\ ultimate\ ticket\ benefit|daily\ ultimate\ ticket\ benefits|generous\ ultimate\ ticket\ benefit\ program|generous\ ultimate\ ticket\ benefits\ program|generous\ ultimate\ ticket\ benefit\ plan|generous\ ultimate\ ticket\ benefit\ package|monthly\ ultimate\ ticket\ benefit\ package|monthly\ ultimate\ ticket\ benefits\ package|annual\ ultimate\ ticket\ benefit\ package|quarterly\ ultimate\ ticket\ benefit\ package|weekly\ ultimate\ ticket\ benefit\ package|monthly\ ultimate\ ticket\ stipend\ benefit|ultimate\ ticket\ benefit\ entitlement|ultimate\ ticket\ benefits\ entitlement|ultimate\ ticket\ benefit\ offer|ultimate\ ticket\ benefits\ offer|ultimate\ ticket\ benefit\ perk|ultimate\ ticket\ benefits\ perk|ultimate\ ticket\ benefit\ available\ for\ staff|ultimate\ ticket\ benefit\ \(included\)|ultimate\ ticket\ benefits\ \(included\)|free\ ultimate\ ticket\ benefit\ for\ staff|free\ ultimate\ ticket\ benefits\ for\ staff|free\ ultimate\ ticket\ benefit\ for\ employees|free\ ultimate\ ticket\ benefits\ for\ employees|free\ ultimate\ ticket\ benefit\ for\ team|free\ ultimate\ ticket\ benefit\ for\ all\ staff|free\ ultimate\ ticket\ benefit\ for\ our\ staff|free\ ultimate\ ticket\ benefit\ for\ our\ team|our\ ultimate\ ticket\ benefit\ program|our\ ultimate\ ticket\ benefits\ program|our\ ultimate\ ticket\ benefit\ plan|our\ ultimate\ ticket\ benefits\ plan|our\ ultimate\ ticket\ benefit\ package|our\ ultimate\ ticket\ benefits\ package|your\ ultimate\ ticket\ benefit\ program|your\ ultimate\ ticket\ benefit\ plan|ultimate\ ticket\ benefit\ for\ remote\ staff|ultimate\ ticket\ benefits\ for\ remote\ staff|ultimate\ ticket\ benefit\ for\ remote\ employees|ultimate\ ticket\ benefits\ for\ remote\ employees|ultimate\ ticket\ benefit\ for\ remote\ team|ultimate\ ticket\ benefit\ for\ remote\ workers|ultimate\ ticket\ benefit\ for\ remote\ team\ members|remote\ ultimate\ ticket\ benefit|remote\ ultimate\ ticket\ benefits|remote\ ultimate\ ticket\ benefit\ program|ultimate\ ticket\ benefit\ for\ hybrid\ staff|ultimate\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ for\ on\-site\ staff|staff\ ultimate\ ticket\ benefit|staff\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ schemes|ultimate\ ticket\ benefits\ schemes|ultimate\ ticket\ benefit\ of\ \$50|ultimate\ ticket\ benefits\ of\ \$50|ultimate\ ticket\ benefit\ of\ \$25|ultimate\ ticket\ benefit\ of\ \$200|monthly\ free\ ultimate\ ticket\ benefits|free\ monthly\ ultimate\ ticket\ benefit\ program|with\ ultimate\ ticket\ benefits|with\ the\ ultimate\ ticket\ benefit|with\ the\ ultimate\ ticket\ benefits|our\ ultimate\ ticket\ benefit\ for\ staff|our\ ultimate\ ticket\ benefits\ for\ staff|our\ ultimate\ ticket\ benefit\ for\ employees|our\ ultimate\ ticket\ benefit\ for\ team|your\ ultimate\ ticket\ benefit\ for\ staff|ultimate\ ticket\ benefits\ provided|ultimate\ ticket\ benefit\ provided\ for\ staff|weekly\ ultimate\ ticket\ benefit\ program|weekly\ ultimate\ ticket\ benefits\ program|weekly\ ultimate\ ticket\ benefit\ plan|daily\ ultimate\ ticket\ benefit\ program|ultimate\ ticket\ benefit\ for\ part\-timers|ultimate\ ticket\ benefits\ for\ part\-timers|ultimate\ ticket\ benefit\ for\ part\-time\ staff|ultimate\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ ultimate\ ticket\ benefit|complimentary\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ for\ vendors|ultimate\ ticket\ benefits\ for\ vendors|ultimate\ ticket\ benefit\ onsite|ultimate\ ticket\ benefits\ onsite|ultimate\ ticket\ benefit\ on\-site|ultimate\ ticket\ benefit\ for\ seasonal\ staff|ultimate\ ticket\ benefits\ for\ seasonal\ staff|ultimate\ ticket\ benefit\ for\ temporary\ staff|ultimate\ ticket\ benefits\ for\ temporary\ staff|ultimate\ ticket\ benefit\ for\ contract\ staff|ultimate\ ticket\ benefits\ for\ contract\ staff|ultimate\ ticket\ benefits\ for\ on\-site\ staff|ultimate\ ticket\ benefits\ for\ on\-site\ employees|ultimate\ ticket\ benefits\ for\ hybrid\ staff|ultimate\ ticket\ benefits\ for\ hybrid\ employees|ultimate\ ticket\ benefit\ for\ hybrid\ team|ultimate\ ticket\ benefits\ for\ hybrid\ team|ultimate\ ticket\ benefits\ for\ remote\ workers|ultimate\ ticket\ benefit\ for\ on\-site\ team|ultimate\ ticket\ benefits\ for\ on\-site\ team|ultimate\ ticket\ benefit\ for\ on\-site\ workers|ultimate\ ticket\ benefits\ for\ on\-site\ workers|ultimate\ ticket\ benefit\ included\ for\ everyone|ultimate\ ticket\ benefits\ included\ for\ everyone|ultimate\ ticket\ benefit\ \(free\)|ultimate\ ticket\ benefits\ \(free\)|ultimate\ ticket\ benefit\ for\ seasonal\ employees|ultimate\ ticket\ benefit\ for\ temporary\ employees|seasonal\ ultimate\ ticket\ benefit|temporary\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ for\ seasonal\ workers|ultimate\ ticket\ benefits\ for\ seasonal\ workers|ultimate\ ticket\ benefit\ for\ contract\ workers|ultimate\ ticket\ benefits\ for\ contract\ workers|ultimate\ ticket\ benefit\ for\ hybrid\ workers|ultimate\ ticket\ benefits\ for\ hybrid\ workers|ultimate\ ticket\ benefit\ options|ultimate\ ticket\ benefits\ options|ultimate\ ticket\ benefit\ option|ultimate\ ticket\ benefit\ for\ volunteers|ultimate\ ticket\ benefits\ for\ volunteers|ultimate\ ticket\ benefits\?|ultimate\ ticket\ benefits:|ultimate\ ticket\ benefits\.|ultimate\ ticket\ benefits!|ultimate\ ticket\ benefits\)|ultimate\ ticket\ benefit\ included\ for\ all|employees\ ultimate\ ticket\ benefit|employees\ ultimate\ ticket\ benefits|a\ ultimate\ ticket\ benefit\ for\ employees|a\ ultimate\ ticket\ benefit\ for\ staff|the\ ultimate\ ticket\ benefit\ for\ employees|the\ ultimate\ ticket\ benefit\ for\ staff|ultimate\ ticket\ benefit\ for\ the\ whole\ team|ultimate\ ticket\ benefits\ for\ the\ whole\ team|ultimate\ ticket\ benefit\ for\ everybody|ultimate\ ticket\ benefits\ for\ everybody|paid\ ultimate\ ticket\ benefit|paid\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ reimbursement|ultimate\ ticket\ benefits\ reimbursement|ultimate\ ticket\ benefit\ for\ new\ staff|ultimate\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ ultimate\ ticket\ benefit|includes\ generous\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ for\ new\ employees|ultimate\ ticket\ benefits\ for\ new\ employees|ultimate\ ticket\ benefit\ for\ all|ultimate\ ticket\ benefits\ for\ all|ultimate\ ticket\ benefit\ for\ the\ staff|ultimate\ ticket\ benefits\ for\ the\ staff|ultimate\ ticket\ benefit\ for\ the\ employees|ultimate\ ticket\ benefits\ for\ the\ employees|ultimate\ ticket\ benefit\ for\ people|ultimate\ ticket\ benefits\ for\ people|ultimate\ ticket\ benefit\ for\ the\ office|ultimate\ ticket\ benefits\ for\ the\ office|offers\ ultimate\ ticket\ benefit|offers\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ at\ no\ cost|ultimate\ ticket\ benefits\ at\ no\ cost|ultimate\ ticket\ benefit\ annually|ultimate\ ticket\ benefits\ annually|ultimate\ ticket\ benefit\ yearly|ultimate\ ticket\ benefits\ yearly|ultimate\ ticket\ benefit\ for\ staff\ members|ultimate\ ticket\ benefits\ for\ staff\ members|ultimate\ ticket\ benefit\ of\ \$75|ultimate\ ticket\ benefit\ of\ \$150|ultimate\ ticket\ benefit\ of\ \$1000|yearly\ ultimate\ ticket\ benefit|yearly\ ultimate\ ticket\ benefits|we\ offer\ a\ ultimate\ ticket\ benefit|we\ offer\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ applies|ultimate\ ticket\ benefits\ apply|ultimate\ ticket\ benefit\ eligibility|ultimate\ ticket\ benefits\ eligibility|ultimate\ ticket\ benefit\ for\ freelancers|ultimate\ ticket\ benefits\ for\ freelancers|ultimate\ ticket\ benefit\ for\ gig\ workers|ultimate\ ticket\ benefit\ for\ shift\ workers|ultimate\ ticket\ benefit\ for\ night\ staff|ultimate\ ticket\ benefit\ for\ weekend\ staff|ultimate\ ticket\ benefit\ for\ hourly\ staff|ultimate\ ticket\ benefit\ for\ managers|ultimate\ ticket\ benefit\ for\ directors|ultimate\ ticket\ benefit\ for\ drivers|ultimate\ ticket\ benefit\ for\ nurses|ultimate\ ticket\ benefit\ for\ trainees|ultimate\ ticket\ benefit\ for\ part\-time\ workers|ultimate\ ticket\ benefits\ for\ part\-time\ workers|ultimate\ ticket\ benefit\ for\ full\-time\ workers|ultimate\ ticket\ benefits\ for\ full\-time\ workers|ultimate\ ticket\ benefit\ for\ our\ contractors|ultimate\ ticket\ benefits\ for\ our\ contractors|ultimate\ ticket\ benefit\ of\ \$250|ultimate\ ticket\ benefit\ of\ \$300|ultimate\ ticket\ benefit\ worth\ \$100|ultimate\ ticket\ benefit\ worth\ \$500|ultimate\ ticket\ benefit\ up\ to\ \$100|ultimate\ ticket\ benefits\ up\ to\ \$100|ultimate\ ticket\ benefit\ \(monthly\)|ultimate\ ticket\ benefits\ \(monthly\)|ultimate\ ticket\ benefit\ \(remote\)|ultimate\ ticket\ benefit\ \(for\ employees\)|ultimate\ ticket\ benefit\ subsidy|ultimate\ ticket\ benefit\ discount|ultimate\ ticket\ benefit\ voucher|subsidized\ ultimate\ ticket\ benefit|subsidized\ ultimate\ ticket\ benefits|company\ ultimate\ ticket\ benefit|company\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ –\ program|ultimate\ ticket\ benefit\ –\ included|ultimate\ ticket\ benefit!!|ultimate\ ticket\ benefits!!|ultimate\ ticket\ benefit!\?|ultimate\ ticket\ benefit\ for\ students|ultimate\ ticket\ benefits\ for\ students|ultimate\ ticket\ benefit\ for\ learners|ultimate\ ticket\ benefits\ for\ learners|ultimate\ ticket\ benefit\ for\ pupils|ultimate\ ticket\ benefit\ for\ teachers|ultimate\ ticket\ benefit\ for\ parents|ultimate\ ticket\ benefit\ for\ graduates|ultimate\ ticket\ benefit\ for\ alumni|ultimate\ ticket\ benefit\ for\ a\ student|student\ ultimate\ ticket\ benefit|student\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ credit|ultimate\ ticket\ benefits\ credit|ultimate\ ticket\ benefit\ credits|ultimate\ ticket\ benefit\ worth\ \$250|ultimate\ ticket\ benefits\ worth\ \$250|ultimate\ ticket\ benefit\ worth\ \$50|ultimate\ ticket\ benefit\ worth\ \$200|ultimate\ ticket\ benefit\ worth\ \$75|ultimate\ ticket\ benefit\ worth\ \$150|ultimate\ ticket\ benefit\ of\ \$500|ultimate\ ticket\ benefits\ of\ \$500|ultimate\ ticket\ benefit\ up\ to\ \$250|ultimate\ ticket\ benefits\ up\ to\ \$250|ultimate\ ticket\ benefit\ allowance|ultimate\ ticket\ benefits\ allowance|ultimate\ ticket\ benefit\ cashback|ultimate\ ticket\ benefit\ rebate|ultimate\ ticket\ benefit\ refund|ultimate\ ticket\ benefit\-programs|ultimate\ ticket\ benefits\-programs|ultimate\ ticket\ benefit\-plans|ultimate\ ticket\ benefit\-packages|ultimate\ ticket\ benefit–program|ultimate\ ticket\ benefit–programs|ultimate\ ticket\ benefit–plan|ultimate\ ticket\ benefit–plans|ultimate\ ticket\ benefit–package|ultimate\ ticket\ benefit–packages|ultimate\ ticket\ benefits–program|ultimate\ ticket\ benefits–programs|ultimate\ ticket\ benefit—program|ultimate\ ticket\ benefit—programs|ultimate\ ticket\ benefit—plan|ultimate\ ticket\ benefit—package|ultimate\ ticket\ benefit\ \(staff\)|ultimate\ ticket\ benefits\ \(staff\)|ultimate\ ticket\ benefit\ \(employees\)|ultimate\ ticket\ benefit\ \(team\)|ultimate\ ticket\ benefit\ \(all\ staff\)|ultimate\ ticket\ benefit\ \(everyone\)|ultimate\ ticket\ benefit\ \(for\ staff\)|no\ ultimate\ ticket\ benefit|no\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ policy|ultimate\ ticket\ benefits\ policy|ultimate\ ticket\ benefit\ policies|ultimate\ ticket\ benefits–plan|ultimate\ ticket\ benefits–plans|ultimate\ ticket\ benefits–package|ultimate\ ticket\ benefits–packages|ultimate\ ticket\ benefits—program|ultimate\ ticket\ benefits—programs|ultimate\ ticket\ benefits—plan|ultimate\ ticket\ benefits—plans|ultimate\ ticket\ benefits—package|ultimate\ ticket\ benefits—packages|ultimate\ ticket\ benefit—plans|ultimate\ ticket\ benefit—packages|ultimate\ ticket\ benefit\-perk|ultimate\ ticket\ benefit\-perks|ultimate\ ticket\ benefits\-perk|ultimate\ ticket\ benefit\-scheme|ultimate\ ticket\ benefit\-schemes|ultimate\ ticket\ benefit\-option|ultimate\ ticket\ benefit\-options|ultimate\ ticket\ benefit\-policy|ultimate\ ticket\ benefit\-policies|ultimate\ ticket\ benefit\-entitlement|ultimate\ ticket\ benefit\-reimbursement|ultimate\ ticket\ benefit\-stipend|ultimate\ ticket\ benefit\-allowance|a\ ultimate\ ticket\ benefit\ plan|a\ ultimate\ ticket\ benefit\ plans|a\ ultimate\ ticket\ benefit\ package|a\ ultimate\ ticket\ benefit\ packages|a\ ultimate\ ticket\ benefits\ plan|a\ ultimate\ ticket\ benefits\ package|a\ ultimate\ ticket\ benefit\ perk|a\ ultimate\ ticket\ benefit\ scheme|a\ ultimate\ ticket\ benefit\ policy|the\ ultimate\ ticket\ benefit\ plan|the\ ultimate\ ticket\ benefit\ package|the\ ultimate\ ticket\ benefits\ plan|the\ ultimate\ ticket\ benefits\ package|the\ ultimate\ ticket\ benefit\ perk|the\ ultimate\ ticket\ benefit\ scheme|ultimate\ ticket\ benefit\ today|ultimate\ ticket\ benefits\ today|ultimate\ ticket\ benefit\ now|ultimate\ ticket\ benefits\ now|ultimate\ ticket\ benefit\ plan\ today|ultimate\ ticket\ benefit\ program\ today|ultimate\ ticket\ benefit\ of\ \$400|ultimate\ ticket\ benefits\ of\ \$400|ultimate\ ticket\ benefit\ worth\ \$400|ultimate\ ticket\ benefits\ worth\ \$400|ultimate\ ticket\ benefit\ up\ to\ \$400|ultimate\ ticket\ benefits\ up\ to\ \$400|ultimate\ ticket\ benefit\ of\ \$600|ultimate\ ticket\ benefits\ of\ \$600|ultimate\ ticket\ benefit\ worth\ \$600|ultimate\ ticket\ benefits\ worth\ \$600|ultimate\ ticket\ benefit\ up\ to\ \$600|ultimate\ ticket\ benefits\ up\ to\ \$600|ultimate\ ticket\ benefit\ of\ \$800|ultimate\ ticket\ benefits\ of\ \$800|ultimate\ ticket\ benefit\ worth\ \$800|ultimate\ ticket\ benefits\ worth\ \$800|ultimate\ ticket\ benefit\ up\ to\ \$800|ultimate\ ticket\ benefits\ up\ to\ \$800|ultimate\ ticket\ benefit\ for\ dads|ultimate\ ticket\ benefits\ for\ dads|ultimate\ ticket\ benefit\ for\ fathers|ultimate\ ticket\ benefits\ for\ fathers|ultimate\ ticket\ benefits\ for\ parents|ultimate\ ticket\ benefit\ for\ crew|ultimate\ ticket\ benefits\ for\ crew|ultimate\ ticket\ benefit\ for\ aides|ultimate\ ticket\ benefits\ for\ aides|ultimate\ ticket\ benefit\ for\ temps|ultimate\ ticket\ benefits\ for\ temps|ultimate\ ticket\ benefit\ for\ helpers|ultimate\ ticket\ benefits\ for\ helpers|ultimate\ ticket\ benefit\ for\ apprentices|ultimate\ ticket\ benefits\ for\ apprentices|ultimate\ ticket\ benefit\ for\ applicants|ultimate\ ticket\ benefits\ for\ applicants|ultimate\ ticket\ benefit\ for\ candidates|ultimate\ ticket\ benefits\ for\ candidates|ultimate\ ticket\ benefit\ for\ executives|ultimate\ ticket\ benefits\ for\ executives|ultimate\ ticket\ benefit\ bonus|ultimate\ ticket\ benefits\ bonus|ultimate\ ticket\ benefit\ grant|ultimate\ ticket\ benefits\ grant|ultimate\ ticket\ benefit\ points|ultimate\ ticket\ benefits\ points|ultimate\ ticket\ benefit\ reward|ultimate\ ticket\ benefits\ reward|ultimate\ ticket\ benefit\ coverage|ultimate\ ticket\ benefits\ coverage|ultimate\ ticket\ benefit\ fund|ultimate\ ticket\ benefits\ fund|ultimate\ ticket\ benefit\ support|ultimate\ ticket\ benefits\ support|additional\ ultimate\ ticket\ benefit|additional\ ultimate\ ticket\ benefits|extra\ ultimate\ ticket\ benefit|extra\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ \$400|ultimate\ ticket\ benefits\ \$400|ultimate\ ticket\ benefit\ \$600|ultimate\ ticket\ benefits\ \$600|ultimate\ ticket\ benefit\ \$800|ultimate\ ticket\ benefits\ \$800|ultimate\ ticket\ benefit\ \$900|ultimate\ ticket\ benefits\ \$900|ultimate\ ticket\ benefit\ of\ \$900|ultimate\ ticket\ benefits\ of\ \$900|ultimate\ ticket\ benefit\ worth\ \$900|ultimate\ ticket\ benefits\ worth\ \$900|ultimate\ ticket\ benefit\ up\ to\ \$900|ultimate\ ticket\ benefits\ up\ to\ \$900|ultimate\ ticket\ benefit\ for\ moms|ultimate\ ticket\ benefits\ for\ moms|ultimate\ ticket\ benefit\ for\ mothers|ultimate\ ticket\ benefits\ for\ mothers|ultimate\ ticket\ benefit\ for\ kids|ultimate\ ticket\ benefits\ for\ kids|ultimate\ ticket\ benefit\ for\ children|ultimate\ ticket\ benefits\ for\ children|ultimate\ ticket\ benefit\ for\ seniors|ultimate\ ticket\ benefits\ for\ seniors|ultimate\ ticket\ benefit\ for\ retirees|ultimate\ ticket\ benefits\ for\ retirees|ultimate\ ticket\ benefit\ for\ veterans|ultimate\ ticket\ benefits\ for\ veterans|ultimate\ ticket\ benefit\ for\ spouses|ultimate\ ticket\ benefits\ for\ spouses|ultimate\ ticket\ benefit\ for\ partners|ultimate\ ticket\ benefits\ for\ partners|ultimate\ ticket\ benefit\ for\ families|ultimate\ ticket\ benefits\ for\ families|ultimate\ ticket\ benefit\ for\ dependents|ultimate\ ticket\ benefits\ for\ dependents|ultimate\ ticket\ benefit\ card|ultimate\ ticket\ benefits\ card|ultimate\ ticket\ benefit\ pass|ultimate\ ticket\ benefits\ pass|ultimate\ ticket\ benefit\ access|ultimate\ ticket\ benefits\ access|ultimate\ ticket\ benefit\ entry|ultimate\ ticket\ benefits\ entry|ultimate\ ticket\ benefit\ \$1000|ultimate\ ticket\ benefits\ \$1000|ultimate\ ticket\ benefit\ worth\ \$1000|ultimate\ ticket\ benefits\ worth\ \$1000|ultimate\ ticket\ benefit\ up\ to\ \$1000|ultimate\ ticket\ benefits\ up\ to\ \$1000|ultimate\ ticket\ benefit\ \$125|ultimate\ ticket\ benefits\ \$125|ultimate\ ticket\ benefit\ \$175|ultimate\ ticket\ benefits\ \$175|ultimate\ ticket\ benefit\ for\ grandparents|ultimate\ ticket\ benefits\ for\ grandparents|ultimate\ ticket\ benefit\ for\ toddlers|ultimate\ ticket\ benefits\ for\ toddlers|ultimate\ ticket\ benefit\ for\ infants|ultimate\ ticket\ benefits\ for\ infants|ultimate\ ticket\ benefit\ for\ babies|ultimate\ ticket\ benefits\ for\ babies|ultimate\ ticket\ benefit\ for\ teens|ultimate\ ticket\ benefits\ for\ teens|ultimate\ ticket\ benefit\ for\ teenagers|ultimate\ ticket\ benefits\ for\ teenagers|ultimate\ ticket\ benefit\ for\ adults|ultimate\ ticket\ benefits\ for\ adults|ultimate\ ticket\ benefit\ for\ women|ultimate\ ticket\ benefits\ for\ women|ultimate\ ticket\ benefit\ for\ men|ultimate\ ticket\ benefits\ for\ men|ultimate\ ticket\ benefit\ for\ girls|ultimate\ ticket\ benefits\ for\ girls|ultimate\ ticket\ benefit\ for\ boys|ultimate\ ticket\ benefits\ for\ boys|ultimate\ ticket\ benefit\ ticket|ultimate\ ticket\ benefits\ ticket|ultimate\ ticket\ benefits\ voucher|ultimate\ ticket\ benefit\ membership|ultimate\ ticket\ benefits\ membership|ultimate\ ticket\ benefit\ subscription|ultimate\ ticket\ benefits\ subscription|ultimate\ ticket\ benefit\ \$1500|ultimate\ ticket\ benefits\ \$1500|ultimate\ ticket\ benefit\ worth\ \$1500|ultimate\ ticket\ benefits\ worth\ \$1500|ultimate\ ticket\ benefit\ up\ to\ \$1500|ultimate\ ticket\ benefits\ up\ to\ \$1500|ultimate\ ticket\ benefit\ \$225|ultimate\ ticket\ benefits\ \$225|ultimate\ ticket\ benefit\ \$275|ultimate\ ticket\ benefits\ \$275|ultimate\ ticket\ benefit\ is\ included|ultimate\ ticket\ benefits\ are\ included|ultimate\ ticket\ benefit\ is\ provided|ultimate\ ticket\ benefits\ are\ provided|ultimate\ ticket\ benefit\ \-\ included|ultimate\ ticket\ benefits\ \-\ included|ultimate\ ticket\ benefit\ \-\ provided|ultimate\ ticket\ benefits\ \-\ provided|a\ monthly\ ultimate\ ticket\ benefit|a\ monthly\ ultimate\ ticket\ benefits|the\ monthly\ ultimate\ ticket\ benefit|ultimate\ ticket\ benefit\ per\ month|ultimate\ ticket\ benefits\ per\ month|ultimate\ ticket\ benefit\ per\ year|ultimate\ ticket\ benefits\ per\ year|ultimate\ ticket\ benefit\ \(worth\ \$100\)|ultimate\ ticket\ benefits\ \(worth\ \$100\)|ultimate\ ticket\ benefit\ \&\ more|ultimate\ ticket\ benefits\ \&\ more|ultimate\ ticket\ benefit\ from\ day\ one|ultimate\ ticket\ benefits\ from\ day\ one|ultimate\ ticket\ benefit\ for\ every\ employee|ultimate\ ticket\ benefits\ for\ every\ employee|ultimate\ ticket\ benefit\ for\ each\ employee|ultimate\ ticket\ benefits\ for\ each\ employee|ultimate\ ticket\ benefit\ for\ every\ worker|ultimate\ ticket\ benefits\ for\ every\ worker|ultimate\ ticket\ benefit\ for\ each\ worker|ultimate\ ticket\ benefits\ for\ each\ worker|ultimate\ ticket\ benefit\ for\ employee|ultimate\ ticket\ benefits\ for\ employee|ultimate\ ticket\ benefit\ for\ worker|ultimate\ ticket\ benefits\ for\ worker|ultimate\ ticket\ benefit\ for\ all\ the\ staff|ultimate\ ticket\ benefits\ for\ all\ the\ staff|ultimate\ ticket\ benefit\ for\ all\ the\ employees|ultimate\ ticket\ benefits\ for\ all\ the\ employees|ultimate\ ticket\ benefit\ perks|ultimate\ ticket\ benefits\ perks|ultimate\ ticket\ benefit\ weekly|ultimate\ ticket\ benefits\ weekly|ultimate\ ticket\ benefit\ \$700|ultimate\ ticket\ benefits\ \$700|ultimate\ ticket\ benefit\ \$500|ultimate\ ticket\ benefits\ \$500|ultimate\ ticket\ benefit\ worth\ \$950|ultimate\ ticket\ benefits\ worth\ \$950|ultimate\ ticket\ benefit\ worth\ \$700|ultimate\ ticket\ benefits\ worth\ \$700|ultimate\ ticket\ benefit\ up\ to\ \$700|ultimate\ ticket\ benefits\ up\ to\ \$700|ultimate\ ticket\ benefit\ for\ sons|ultimate\ ticket\ benefits\ for\ sons|ultimate\ ticket\ benefit\ for\ daughters|ultimate\ ticket\ benefits\ for\ daughters|ultimate\ ticket\ benefit\ for\ siblings|ultimate\ ticket\ benefits\ for\ siblings|ultimate\ ticket\ benefit\ for\ brothers|ultimate\ ticket\ benefits\ for\ brothers|ultimate\ ticket\ benefit\ for\ sisters|ultimate\ ticket\ benefits\ for\ sisters|ultimate\ ticket\ benefit\ for\ husbands|ultimate\ ticket\ benefits\ for\ husbands|ultimate\ ticket\ benefit\ for\ wives|ultimate\ ticket\ benefits\ for\ wives|ultimate\ ticket\ benefit\ for\ grandchildren|ultimate\ ticket\ benefits\ for\ grandchildren|ultimate\ ticket\ benefit\ for\ nieces|ultimate\ ticket\ benefits\ for\ nieces|ultimate\ ticket\ benefit\ for\ nephews|ultimate\ ticket\ benefits\ for\ nephews|ultimate\ ticket\ benefit\ for\ uncles|ultimate\ ticket\ benefits\ for\ uncles|ultimate\ ticket\ benefit\ for\ aunts|ultimate\ ticket\ benefits\ for\ aunts|ultimate\ ticket\ benefit\ for\ cousins|ultimate\ ticket\ benefits\ for\ cousins|ultimate\ ticket\ benefit\ wallet|ultimate\ ticket\ benefits\ wallet|ultimate\ ticket\ benefit\ gift|ultimate\ ticket\ benefits\ gift|ultimate\ ticket\ benefit\ coupon|ultimate\ ticket\ benefits\ coupon|ultimate\ ticket\ benefit\ deal|ultimate\ ticket\ benefits\ deal|ultimate\ ticket\ benefit\ credit\ card|ultimate\ ticket\ benefits\ credit\ card|ultimate\ ticket\ benefit\ gift\ card|ultimate\ ticket\ benefits\ gift\ card|ultimate\ ticket\ benefit\ \$2000|ultimate\ ticket\ benefits\ \$2000|ultimate\ ticket\ benefit\ worth\ \$2000|ultimate\ ticket\ benefits\ worth\ \$2000|ultimate\ ticket\ benefit\ up\ to\ \$2000|ultimate\ ticket\ benefits\ up\ to\ \$2000|ultimate\ ticket\ benefit\ \$325|ultimate\ ticket\ benefits\ \$325|ultimate\ ticket\ benefit\ \$375|ultimate\ ticket\ benefits\ \$375|ultimate\ ticket\ benefit…|ultimate\ ticket\ benefits…|ultimate\ ticket\ benefit\ …|ultimate\ ticket\ benefits\ …|ultimate\ ticket\ benefit\-|ultimate\ ticket\ benefits\-|ultimate\ ticket\ benefit\ \-|ultimate\ ticket\ benefits\ \-|ultimate\ ticket\ benefit–|ultimate\ ticket\ benefits–|ultimate\ ticket\ benefit—|ultimate\ ticket\ benefits—|ultimate\ ticket\ benefit\ wallet\ for\ employees|ultimate\ ticket\ benefits\ wallet\ for\ employees|ultimate\ ticket\ benefit\ wallet\ for\ staff|ultimate\ ticket\ benefits\ wallet\ for\ staff|ultimate\ ticket\ benefit\ for\ in\-laws|ultimate\ ticket\ benefits\ for\ in\-laws|ultimate\ ticket\ benefit\ for\ stepchildren|ultimate\ ticket\ benefits\ for\ stepchildren|ultimate\ ticket\ benefit\ for\ stepkids|ultimate\ ticket\ benefits\ for\ stepkids|ultimate\ ticket\ benefit\ for\ foster\ children|ultimate\ ticket\ benefits\ for\ foster\ children|ultimate\ ticket\ benefit\ for\ adopted\ children|ultimate\ ticket\ benefits\ for\ adopted\ children|ultimate\ ticket\ benefit\ for\ godchildren|ultimate\ ticket\ benefits\ for\ godchildren|ultimate\ ticket\ benefit\ for\ grandsons|ultimate\ ticket\ benefits\ for\ grandsons|ultimate\ ticket\ benefit\ for\ granddaughters|ultimate\ ticket\ benefits\ for\ granddaughters|ultimate\ ticket\ benefit\ for\ great\-grandchildren|ultimate\ ticket\ benefits\ for\ great\-grandchildren|ultimate\ ticket\ benefit\ for\ parents\-in\-law|ultimate\ ticket\ benefits\ for\ parents\-in\-law|ultimate\ ticket\ benefit\ for\ mothers\-in\-law|ultimate\ ticket\ benefits\ for\ mothers\-in\-law|ultimate\ ticket\ benefit\ for\ fathers\-in\-law|ultimate\ ticket\ benefits\ for\ fathers\-in\-law|ultimate\ ticket\ benefit\ for\ sisters\-in\-law|ultimate\ ticket\ benefits\ for\ sisters\-in\-law|ultimate\ ticket\ benefit\ for\ brothers\-in\-law|ultimate\ ticket\ benefits\ for\ brothers\-in\-law|ultimate\ ticket\ benefit\ check|ultimate\ ticket\ benefits\ check|ultimate\ ticket\ benefit\ payout|ultimate\ ticket\ benefits\ payout|ultimate\ ticket\ benefit\ app|ultimate\ ticket\ benefits\ app|ultimate\ ticket\ benefit\ portal|ultimate\ ticket\ benefits\ portal|ultimate\ ticket\ benefit\ account|ultimate\ ticket\ benefits\ account|ultimate\ ticket\ benefit\ balance|ultimate\ ticket\ benefits\ balance|ultimate\ ticket\ benefit\ \$2500|ultimate\ ticket\ benefits\ \$2500|ultimate\ ticket\ benefit\ worth\ \$2500|ultimate\ ticket\ benefits\ worth\ \$2500|ultimate\ ticket\ benefit\ up\ to\ \$2500|ultimate\ ticket\ benefits\ up\ to\ \$2500|ultimate\ ticket\ benefit\ \$100|ultimate\ ticket\ benefits\ \$100|ultimate\ ticket\ benefit\ \$425|ultimate\ ticket\ benefits\ \$425|ultimate\ ticket\ benefit\ \$475|ultimate\ ticket\ benefits\ \$475|ultimate\ ticket\ benefit\ each\ month|ultimate\ ticket\ benefits\ each\ month|ultimate\ ticket\ benefit\ every\ month|ultimate\ ticket\ benefits\ every\ month|ultimate\ ticket\ benefit\ each\ year|ultimate\ ticket\ benefits\ each\ year|ultimate\ ticket\ benefit\ every\ year|ultimate\ ticket\ benefits\ every\ year|ultimate\ ticket\ benefit\ each\ week|ultimate\ ticket\ benefits\ each\ week|ultimate\ ticket\ benefit\ every\ week|ultimate\ ticket\ benefits\ every\ week|ultimate\ ticket\ benefit\ each\ day|ultimate\ ticket\ benefits\ each\ day|ultimate\ ticket\ benefit\ every\ day|ultimate\ ticket\ benefits\ every\ day|ultimate\ ticket\ benefit\ per\ week|ultimate\ ticket\ benefits\ per\ week|ultimate\ ticket\ benefit\ per\ day|ultimate\ ticket\ benefits\ per\ day|ultimate\ ticket\ benefit;|ultimate\ ticket\ benefits;|ultimate\ ticket\ benefit,|ultimate\ ticket\ benefits,|ultimate\ ticket\ benefit\ check\ for\ employees|ultimate\ ticket\ benefits\ check\ for\ employees|ultimate\ ticket\ benefit\ account\ for\ staff|ultimate\ ticket\ benefits\ account\ for\ staff|free\ ultimate\ ticket\ benefits\ for\ all\ staff|free\ ultimate\ ticket\ benefit\ for\ all\ employees|free\ ultimate\ ticket\ benefits\ for\ all\ employees|free\ ultimate\ ticket\ benefits\ for\ team|free\ ultimate\ ticket\ benefit\ for\ volunteers|free\ ultimate\ ticket\ benefits\ for\ volunteers|free\ ultimate\ ticket\ benefit\ for\ workers|free\ ultimate\ ticket\ benefits\ for\ workers|free\ ultimate\ ticket\ benefit\ for\ everyone|free\ ultimate\ ticket\ benefits\ for\ everyone|free\ ultimate\ ticket\ benefit\ for\ team\ members|free\ ultimate\ ticket\ benefits\ for\ team\ members|free\ ultimate\ ticket\ benefit\ for\ colleagues|free\ ultimate\ ticket\ benefits\ for\ colleagues|includes\ ultimate\ ticket\ benefit\ for\ staff|includes\ ultimate\ ticket\ benefits\ for\ staff|includes\ ultimate\ ticket\ benefit\ for\ employees|includes\ ultimate\ ticket\ benefits\ for\ employees|includes\ ultimate\ ticket\ benefit\ for\ all\ staff|includes\ ultimate\ ticket\ benefits\ for\ all\ staff|includes\ ultimate\ ticket\ benefit\ for\ all\ employees|includes\ ultimate\ ticket\ benefits\ for\ all\ employees|includes\ ultimate\ ticket\ benefit\ for\ team|includes\ ultimate\ ticket\ benefits\ for\ team|includes\ ultimate\ ticket\ benefit\ for\ volunteers|includes\ ultimate\ ticket\ benefits\ for\ volunteers|includes\ ultimate\ ticket\ benefit\ for\ workers|includes\ ultimate\ ticket\ benefits\ for\ workers|includes\ ultimate\ ticket\ benefit\ for\ everyone|includes\ ultimate\ ticket\ benefits\ for\ everyone|includes\ ultimate\ ticket\ benefit\ for\ team\ members|includes\ ultimate\ ticket\ benefits\ for\ team\ members|includes\ ultimate\ ticket\ benefit\ for\ colleagues|includes\ ultimate\ ticket\ benefits\ for\ colleagues|with\ ultimate\ ticket\ benefit\ for\ staff|with\ ultimate\ ticket\ benefits\ for\ staff|with\ ultimate\ ticket\ benefit\ for\ employees|with\ ultimate\ ticket\ benefits\ for\ employees|with\ ultimate\ ticket\ benefit\ for\ all\ staff|with\ ultimate\ ticket\ benefits\ for\ all\ staff|with\ ultimate\ ticket\ benefit\ for\ all\ employees|with\ ultimate\ ticket\ benefits\ for\ all\ employees|with\ ultimate\ ticket\ benefit\ for\ team|with\ ultimate\ ticket\ benefits\ for\ team|with\ ultimate\ ticket\ benefit\ for\ volunteers|with\ ultimate\ ticket\ benefits\ for\ volunteers|with\ ultimate\ ticket\ benefit\ for\ workers|with\ ultimate\ ticket\ benefits\ for\ workers|with\ ultimate\ ticket\ benefit\ for\ everyone|with\ ultimate\ ticket\ benefits\ for\ everyone|with\ ultimate\ ticket\ benefit\ for\ team\ members|with\ ultimate\ ticket\ benefits\ for\ team\ members|with\ ultimate\ ticket\ benefit\ for\ colleagues|with\ ultimate\ ticket\ benefits\ for\ colleagues|our\ ultimate\ ticket\ benefits\ for\ employees|our\ ultimate\ ticket\ benefit\ for\ all\ staff|our\ ultimate\ ticket\ benefits\ for\ all\ staff|our\ ultimate\ ticket\ benefit\ for\ all\ employees|our\ ultimate\ ticket\ benefits\ for\ all\ employees|our\ ultimate\ ticket\ benefits\ for\ team|our\ ultimate\ ticket\ benefit\ for\ volunteers|our\ ultimate\ ticket\ benefits\ for\ volunteers|our\ ultimate\ ticket\ benefit\ for\ workers|our\ ultimate\ ticket\ benefits\ for\ workers|our\ ultimate\ ticket\ benefit\ for\ everyone|our\ ultimate\ ticket\ benefits\ for\ everyone|our\ ultimate\ ticket\ benefit\ for\ team\ members|our\ ultimate\ ticket\ benefits\ for\ team\ members|our\ ultimate\ ticket\ benefit\ for\ colleagues|our\ ultimate\ ticket\ benefits\ for\ colleagues|your\ ultimate\ ticket\ benefits\ for\ staff|your\ ultimate\ ticket\ benefit\ for\ employees|your\ ultimate\ ticket\ benefits\ for\ employees|your\ ultimate\ ticket\ benefit\ for\ all\ staff|your\ ultimate\ ticket\ benefits\ for\ all\ staff|your\ ultimate\ ticket\ benefit\ for\ all\ employees|your\ ultimate\ ticket\ benefits\ for\ all\ employees|your\ ultimate\ ticket\ benefit\ for\ team|your\ ultimate\ ticket\ benefits\ for\ team|your\ ultimate\ ticket\ benefit\ for\ volunteers|your\ ultimate\ ticket\ benefits\ for\ volunteers|your\ ultimate\ ticket\ benefit\ for\ workers|your\ ultimate\ ticket\ benefits\ for\ workers|your\ ultimate\ ticket\ benefit\ for\ everyone|your\ ultimate\ ticket\ benefits\ for\ everyone|your\ ultimate\ ticket\ benefit\ for\ team\ members|your\ ultimate\ ticket\ benefits\ for\ team\ members|your\ ultimate\ ticket\ benefit\ for\ colleagues|your\ ultimate\ ticket\ benefits\ for\ colleagues|ultimate\ ticket\ benefit\ for\ widows|ultimate\ ticket\ benefits\ for\ widows|ultimate\ ticket\ benefit\ for\ widowers|ultimate\ ticket\ benefits\ for\ widowers|ultimate\ ticket\ benefit\ for\ orphans|ultimate\ ticket\ benefits\ for\ orphans|ultimate\ ticket\ benefit\ for\ foster\ parents|ultimate\ ticket\ benefits\ for\ foster\ parents|ultimate\ ticket\ benefit\ for\ single\ parents|ultimate\ ticket\ benefits\ for\ single\ parents|ultimate\ ticket\ benefit\ for\ new\ parents|ultimate\ ticket\ benefits\ for\ new\ parents|ultimate\ ticket\ benefit\ for\ expecting\ mothers|ultimate\ ticket\ benefits\ for\ expecting\ mothers|ultimate\ ticket\ benefit\ for\ pregnant\ women|ultimate\ ticket\ benefits\ for\ pregnant\ women|ultimate\ ticket\ benefit\ helpline|ultimate\ ticket\ benefits\ helpline|ultimate\ ticket\ benefit\ hotline|ultimate\ ticket\ benefits\ hotline|ultimate\ ticket\ benefit\ center|ultimate\ ticket\ benefits\ center|ultimate\ ticket\ benefit\ centre|ultimate\ ticket\ benefits\ centre|ultimate\ ticket\ benefit\ office|ultimate\ ticket\ benefits\ office|ultimate\ ticket\ benefit\ desk|ultimate\ ticket\ benefits\ desk|ultimate\ ticket\ benefit\ line|ultimate\ ticket\ benefits\ line|ultimate\ ticket\ benefit\ \$3000|ultimate\ ticket\ benefits\ \$3000|ultimate\ ticket\ benefit\ worth\ \$3000|ultimate\ ticket\ benefits\ worth\ \$3000|ultimate\ ticket\ benefit\ up\ to\ \$3000|ultimate\ ticket\ benefits\ up\ to\ \$3000|ultimate\ ticket\ benefit\ \$525|ultimate\ ticket\ benefits\ \$525|ultimate\ ticket\ benefit\ \$575|ultimate\ ticket\ benefits\ \$575|ultimate\ ticket\ benefit\ twice\ a\ month|ultimate\ ticket\ benefits\ twice\ a\ month|ultimate\ ticket\ benefit\ twice\ a\ year|ultimate\ ticket\ benefits\ twice\ a\ year|ultimate\ ticket\ benefit\ once\ a\ month|ultimate\ ticket\ benefits\ once\ a\ month|ultimate\ ticket\ benefit\ once\ a\ year|ultimate\ ticket\ benefits\ once\ a\ year|ultimate\ ticket\ benefit\.\.|ultimate\ ticket\ benefits\.\.|free\ ultimate\-ticket\ benefit|free\ ultimate\-ticket\ benefits|includes\ ultimate\-ticket\ benefit|includes\ ultimate\-ticket\ benefits|with\ ultimate\-ticket\ benefit|with\ ultimate\-ticket\ benefits|our\ ultimate\-ticket\ benefit|our\ ultimate\-ticket\ benefits|your\ ultimate\-ticket\ benefit|your\ ultimate\-ticket\ benefits|a\ ultimate\-ticket\ benefits|the\ ultimate\-ticket\ benefit|monthly\ ultimate\-ticket\ benefit|monthly\ ultimate\-ticket\ benefits|annual\ ultimate\-ticket\ benefit|annual\ ultimate\-ticket\ benefits|generous\ ultimate\-ticket\ benefit|generous\ ultimate\-ticket\ benefits|paid\ ultimate\-ticket\ benefit|paid\ ultimate\-ticket\ benefits|ultimate\-ticket\ benefits\ for\ employees|ultimate\-ticket\ benefits\ for\ all\ staff|ultimate\-ticket\ benefits\ for\ all\ employees|ultimate\-ticket\ benefits\ for\ team|ultimate\-ticket\ benefit\ for\ volunteers|ultimate\-ticket\ benefits\ for\ volunteers|ultimate\-ticket\ benefit\ for\ workers|ultimate\-ticket\ benefits\ for\ workers|ultimate\-ticket\ benefit\ for\ everyone|ultimate\-ticket\ benefits\ for\ everyone|ultimate\-ticket\ benefit\ for\ team\ members|ultimate\-ticket\ benefits\ for\ team\ members|ultimate\-ticket\ benefit\ for\ colleagues|ultimate\-ticket\ benefits\ for\ colleagues|ultimate\-ticket\ benefit\ for\ contractors|ultimate\-ticket\ benefits\ for\ contractors|ultimate\-ticket\ benefit\ for\ interns|ultimate\-ticket\ benefits\ for\ interns|ultimate\-ticket\ benefit\ package|ultimate\-ticket\ benefits\ package|ultimate\-ticket\ benefit\ scheme|ultimate\-ticket\ benefits\ scheme|ultimate\-ticket\ benefit\ policy|ultimate\-ticket\ benefits\ policy|ultimate\-ticket\ benefit\ perk|ultimate\-ticket\ benefits\ perk|ultimate\-ticket\ benefit\ options|ultimate\-ticket\ benefits\ options|ultimate\ ticket\ benefit\ \$3500|ultimate\ ticket\ benefits\ \$3500|ultimate\ ticket\ benefit\ worth\ \$3500|ultimate\ ticket\ benefits\ worth\ \$3500|ultimate\ ticket\ benefit\ up\ to\ \$3500|ultimate\ ticket\ benefits\ up\ to\ \$3500|ultimate\ ticket\ benefit\ \$625|ultimate\ ticket\ benefits\ \$625|ultimate\ ticket\ benefit\ \$675|ultimate\ ticket\ benefits\ \$675|ultimate\ ticket\ benefit\ for\ stepparents|ultimate\ ticket\ benefits\ for\ stepparents|ultimate\ ticket\ benefit\ for\ stepmothers|ultimate\ ticket\ benefits\ for\ stepmothers|ultimate\ ticket\ benefit\ for\ stepfathers|ultimate\ ticket\ benefits\ for\ stepfathers|ultimate\ ticket\ benefit\ for\ godparents|ultimate\ ticket\ benefits\ for\ godparents|ultimate\ ticket\ benefit\ for\ godmothers|ultimate\ ticket\ benefits\ for\ godmothers|ultimate\ ticket\ benefit\ for\ godfathers|ultimate\ ticket\ benefits\ for\ godfathers|ultimate\ ticket\ benefit\ for\ boyfriends|ultimate\ ticket\ benefits\ for\ boyfriends|ultimate\ ticket\ benefit\ for\ girlfriends|ultimate\ ticket\ benefits\ for\ girlfriends|ultimate\ ticket\ benefit\ marketplace|ultimate\ ticket\ benefits\ marketplace|ultimate\ ticket\ benefit\ store|ultimate\ ticket\ benefits\ store|ultimate\ ticket\ benefit\ shop|ultimate\ ticket\ benefits\ shop|ultimate\ ticket\ benefit\ catalog|ultimate\ ticket\ benefits\ catalog|ultimate\ ticket\ benefit\ catalogue|ultimate\ ticket\ benefits\ catalogue|ultimate\ ticket\ benefit\ directory|ultimate\ ticket\ benefits\ directory|ultimate\ ticket\ benefit\ guide|ultimate\ ticket\ benefits\ guide|ultimate\ ticket\ benefit\ handbook|ultimate\ ticket\ benefits\ handbook|ultimate\ ticket\ benefit\ every\ other\ month|ultimate\ ticket\ benefits\ every\ other\ month|ultimate\ ticket\ benefit\ every\ other\ year|ultimate\ ticket\ benefits\ every\ other\ year|ultimate\ ticket\ benefit\ every\ other\ week|ultimate\ ticket\ benefits\ every\ other\ week|ultimate\ ticket\ benefit\ twice\ weekly|ultimate\ ticket\ benefits\ twice\ weekly|ultimate\ ticket\ benefit\ twice\ monthly|ultimate\ ticket\ benefits\ twice\ monthly|ultimate\ ticket\ benefit\ twice\ yearly|ultimate\ ticket\ benefits\ twice\ yearly|ultimate\ ticket\ benefit\ once\ weekly|ultimate\ ticket\ benefits\ once\ weekly|ultimate\ ticket\ benefits\.\.\.|"ultimate\ ticket\ benefit"|"ultimate\ ticket\ benefits"|'ultimate\ ticket\ benefit'|'ultimate\ ticket\ benefits'|“ultimate\ ticket\ benefit”|“ultimate\ ticket\ benefits”|‘ultimate\ ticket\ benefit’|‘ultimate\ ticket\ benefits’|\[ultimate\ ticket\ benefit\]|\[ultimate\ ticket\ benefits\]|\{ultimate\ ticket\ benefit\}|\{ultimate\ ticket\ benefits\}|«ultimate\ ticket\ benefit»|«ultimate\ ticket\ benefits»|\(ultimate\ ticket\ benefit|\(ultimate\ ticket\ benefits|\[ultimate\ ticket\ benefit|\[ultimate\ ticket\ benefits|ultimate​\ ticket\ benefit|ultimate​\ ticket\ benefits|ultimate\ ticket\ bene​fit|ultimate\ ticket\ bene​fits|ultimate‌\ ticket\ benefit|ultimate‌\ ticket\ benefits|ultimate\ ticket\ bene‌fit|ultimate\ ticket\ bene‌fits|ultimate‍\ ticket\ benefit|ultimate‍\ ticket\ benefits|ultimate\ ticket\ bene‍fit|ultimate\ ticket\ bene‍fits|ultimate­\ ticket\ benefit|ultimate­\ ticket\ benefits|ultimate\ ticket\ bene­fit|ultimate\ ticket\ bene­fits|ultimate⁠\ ticket\ benefit|ultimate⁠\ ticket\ benefits|ultimate\ ticket\ bene⁠fit|ultimate\ ticket\ bene⁠fits|ultimate﻿\ ticket\ benefit|ultimate﻿\ ticket\ benefits|ultimate\ ticket\ bene﻿fit|ultimate\ ticket\ bene﻿fits|ultimate\ ticket\ benefit\ \&\ perks|ultimate\ ticket\ benefits\ \&\ perks|ultimate\ ticket\ benefit\ \+\ perks|ultimate\ ticket\ benefits\ \+\ perks|ultimate\ ticket\ benefit\ \&\ benefits|ultimate\ ticket\ benefits\ \&\ benefits|ultimate\ ticket\ benefit\ \+\ benefits|ultimate\ ticket\ benefits\ \+\ benefits|ultimate\ ticket\ benefit\ \&\ extras|ultimate\ ticket\ benefits\ \&\ extras|ultimate\ ticket\ benefit\ \+\ extras|ultimate\ ticket\ benefits\ \+\ extras|plus\ ultimate\ ticket\ benefit|plus\ ultimate\ ticket\ benefits|plus\ ultimate\ ticket\ benefit\ program|plus\ ultimate\ ticket\ benefits\ program|also\ ultimate\ ticket\ benefit|also\ ultimate\ ticket\ benefits|also\ ultimate\ ticket\ benefit\ program|also\ ultimate\ ticket\ benefits\ program|our\ ultimate\ ticket\ benefit\ scheme|our\ ultimate\ ticket\ benefits\ scheme|our\ ultimate\ ticket\ benefit\ perk|our\ ultimate\ ticket\ benefits\ perk|your\ ultimate\ ticket\ benefits\ program|your\ ultimate\ ticket\ benefits\ plan|your\ ultimate\ ticket\ benefit\ package|your\ ultimate\ ticket\ benefits\ package|your\ ultimate\ ticket\ benefit\ scheme|your\ ultimate\ ticket\ benefits\ scheme|your\ ultimate\ ticket\ benefit\ perk|your\ ultimate\ ticket\ benefits\ perk|the\ ultimate\ ticket\ benefits\ program|the\ ultimate\ ticket\ benefits\ scheme|the\ ultimate\ ticket\ benefits\ perk|a\ ultimate\ ticket\ benefits\ scheme|a\ ultimate\ ticket\ benefits\ perk|free\ ultimate\ ticket\ benefit\ package|free\ ultimate\ ticket\ benefits\ package|free\ ultimate\ ticket\ benefit\ scheme|free\ ultimate\ ticket\ benefits\ scheme|free\ ultimate\ ticket\ benefit\ perk|free\ ultimate\ ticket\ benefits\ perk|staff\ ultimate\ ticket\ benefits\ program|staff\ ultimate\ ticket\ benefit\ plan|staff\ ultimate\ ticket\ benefits\ plan|staff\ ultimate\ ticket\ benefit\ package|staff\ ultimate\ ticket\ benefits\ package|staff\ ultimate\ ticket\ benefit\ scheme|staff\ ultimate\ ticket\ benefits\ scheme|staff\ ultimate\ ticket\ benefit\ perk|staff\ ultimate\ ticket\ benefits\ perk|employee\ ultimate\ ticket\ benefits\ plan|employee\ ultimate\ ticket\ benefit\ package|employee\ ultimate\ ticket\ benefits\ package|employee\ ultimate\ ticket\ benefit\ scheme|employee\ ultimate\ ticket\ benefits\ scheme|employee\ ultimate\ ticket\ benefit\ perk|employee\ ultimate\ ticket\ benefits\ perk|monthly\ ultimate\ ticket\ benefit\ scheme|monthly\ ultimate\ ticket\ benefits\ scheme|monthly\ ultimate\ ticket\ benefit\ perk|monthly\ ultimate\ ticket\ benefits\ perk|annual\ ultimate\ ticket\ benefits\ program|annual\ ultimate\ ticket\ benefits\ plan|annual\ ultimate\ ticket\ benefits\ package|annual\ ultimate\ ticket\ benefit\ scheme|annual\ ultimate\ ticket\ benefits\ scheme|annual\ ultimate\ ticket\ benefit\ perk|annual\ ultimate\ ticket\ benefits\ perk|generous\ ultimate\ ticket\ benefits\ plan|generous\ ultimate\ ticket\ benefits\ package|generous\ ultimate\ ticket\ benefit\ scheme|generous\ ultimate\ ticket\ benefits\ scheme|generous\ ultimate\ ticket\ benefit\ perk|generous\ ultimate\ ticket\ benefits\ perk|paid\ ultimate\ ticket\ benefit\ program|paid\ ultimate\ ticket\ benefits\ program|paid\ ultimate\ ticket\ benefit\ plan|paid\ ultimate\ ticket\ benefits\ plan|paid\ ultimate\ ticket\ benefit\ package|paid\ ultimate\ ticket\ benefits\ package|paid\ ultimate\ ticket\ benefit\ scheme|paid\ ultimate\ ticket\ benefits\ scheme|paid\ ultimate\ ticket\ benefit\ perk|paid\ ultimate\ ticket\ benefits\ perk|includes\ ultimate\ ticket\ benefits\ program|includes\ ultimate\ ticket\ benefit\ plan|includes\ ultimate\ ticket\ benefits\ plan|includes\ ultimate\ ticket\ benefit\ package|includes\ ultimate\ ticket\ benefits\ package|includes\ ultimate\ ticket\ benefit\ scheme|includes\ ultimate\ ticket\ benefits\ scheme|includes\ ultimate\ ticket\ benefit\ perk|includes\ ultimate\ ticket\ benefits\ perk|with\ ultimate\ ticket\ benefit\ program|with\ ultimate\ ticket\ benefits\ program|with\ ultimate\ ticket\ benefit\ plan|with\ ultimate\ ticket\ benefits\ plan|with\ ultimate\ ticket\ benefit\ package|with\ ultimate\ ticket\ benefits\ package|with\ ultimate\ ticket\ benefit\ scheme|with\ ultimate\ ticket\ benefits\ scheme|with\ ultimate\ ticket\ benefit\ perk|with\ ultimate\ ticket\ benefits\ perk|ultimate\ ticket\ benefit\ for\ fiances|ultimate\ ticket\ benefits\ for\ fiances|ultimate\ ticket\ benefit\ for\ fiancees|ultimate\ ticket\ benefits\ for\ fiancees|ultimate\ ticket\ benefit\ for\ roommates|ultimate\ ticket\ benefits\ for\ roommates|ultimate\ ticket\ benefit\ for\ housemates|ultimate\ ticket\ benefits\ for\ housemates|ultimate\ ticket\ benefit\ for\ neighbors|ultimate\ ticket\ benefits\ for\ neighbors|ultimate\ ticket\ benefit\ for\ neighbours|ultimate\ ticket\ benefits\ for\ neighbours|ultimate\ ticket\ benefit\ for\ guests|ultimate\ ticket\ benefits\ for\ guests|ultimate\ ticket\ benefit\ for\ visitors|ultimate\ ticket\ benefits\ for\ visitors|ultimate\ ticket\ benefit\ lounge|ultimate\ ticket\ benefits\ lounge|ultimate\ ticket\ benefit\ room|ultimate\ ticket\ benefits\ room|ultimate\ ticket\ benefit\ space|ultimate\ ticket\ benefits\ space|ultimate\ ticket\ benefit\ area|ultimate\ ticket\ benefits\ area|ultimate\ ticket\ benefit\ zone|ultimate\ ticket\ benefits\ zone|ultimate\ ticket\ benefit\ corner|ultimate\ ticket\ benefits\ corner|ultimate\ ticket\ benefit\ hub|ultimate\ ticket\ benefits\ hub|ultimate\ ticket\ benefit\ club|ultimate\ ticket\ benefits\ club|ultimate\ ticket\ benefit\ \$4000|ultimate\ ticket\ benefits\ \$4000|ultimate\ ticket\ benefit\ worth\ \$4000|ultimate\ ticket\ benefits\ worth\ \$4000|ultimate\ ticket\ benefit\ up\ to\ \$4000|ultimate\ ticket\ benefits\ up\ to\ \$4000|ultimate\ ticket\ benefit\ \$725|ultimate\ ticket\ benefits\ \$725|ultimate\ ticket\ benefit\ \$775|ultimate\ ticket\ benefits\ \$775|ultimate\ ticket\ benefit\ every\ fortnight|ultimate\ ticket\ benefits\ every\ fortnight|ultimate\ ticket\ benefit\ fortnightly|ultimate\ ticket\ benefits\ fortnightly|ultimate\ ticket\ benefit\ biweekly|ultimate\ ticket\ benefits\ biweekly|ultimate\ ticket\ benefit\ every\ two\ weeks|ultimate\ ticket\ benefits\ every\ two\ weeks|ultimate\ ticket\ benefit\ every\ two\ months|ultimate\ ticket\ benefits\ every\ two\ months|ultimate\ ticket\ benefit\~|ultimate\ ticket\ benefits\~|ultimate\ ticket\ benefit\*|ultimate\ ticket\ benefits\*|ultimate\ ticket\ benefit\ for\ landlords|ultimate\ ticket\ benefits\ for\ landlords|ultimate\ ticket\ benefit\ for\ landladies|ultimate\ ticket\ benefits\ for\ landladies|ultimate\ ticket\ benefit\ for\ tenants|ultimate\ ticket\ benefits\ for\ tenants|ultimate\ ticket\ benefit\ for\ renters|ultimate\ ticket\ benefits\ for\ renters|ultimate\ ticket\ benefit\ for\ homeowners|ultimate\ ticket\ benefits\ for\ homeowners|ultimate\ ticket\ benefit\ for\ residents|ultimate\ ticket\ benefits\ for\ residents|ultimate\ ticket\ benefit\ for\ occupants|ultimate\ ticket\ benefits\ for\ occupants|ultimate\ ticket\ benefit\ for\ dwellers|ultimate\ ticket\ benefits\ for\ dwellers|ultimate\ ticket\ benefit\ for\ lodgers|ultimate\ ticket\ benefits\ for\ lodgers|ultimate\ ticket\ benefit\ for\ boarders|ultimate\ ticket\ benefits\ for\ boarders|ultimate\ ticket\ benefit\ arena|ultimate\ ticket\ benefits\ arena|ultimate\ ticket\ benefit\ stadium|ultimate\ ticket\ benefits\ stadium|ultimate\ ticket\ benefit\ venue|ultimate\ ticket\ benefits\ venue|ultimate\ ticket\ benefit\ campus|ultimate\ ticket\ benefits\ campus|ultimate\ ticket\ benefit\ facility|ultimate\ ticket\ benefits\ facility|ultimate\ ticket\ benefit\ complex|ultimate\ ticket\ benefits\ complex|ultimate\ ticket\ benefit\ pavilion|ultimate\ ticket\ benefits\ pavilion|ultimate\ ticket\ benefit\ terrace|ultimate\ ticket\ benefits\ terrace|ultimate\ ticket\ benefit\ balcony|ultimate\ ticket\ benefits\ balcony|ultimate\ ticket\ benefit\ deck|ultimate\ ticket\ benefits\ deck|ultimate\ ticket\ benefit\ patio|ultimate\ ticket\ benefits\ patio|ultimate\ ticket\ benefit\ \$4500|ultimate\ ticket\ benefits\ \$4500|ultimate\ ticket\ benefit\ worth\ \$4500|ultimate\ ticket\ benefits\ worth\ \$4500|ultimate\ ticket\ benefit\ up\ to\ \$4500|ultimate\ ticket\ benefits\ up\ to\ \$4500|ultimate\ ticket\ benefit\ \$825|ultimate\ ticket\ benefits\ \$825|ultimate\ ticket\ benefit\ \$875|ultimate\ ticket\ benefits\ \$875|ultimate\ ticket\ benefit\ each\ quarter|ultimate\ ticket\ benefits\ each\ quarter|ultimate\ ticket\ benefit\ per\ quarter|ultimate\ ticket\ benefits\ per\ quarter|ultimate\ ticket\ benefit\ every\ semester|ultimate\ ticket\ benefits\ every\ semester|ultimate\ ticket\ benefit\ each\ semester|ultimate\ ticket\ benefits\ each\ semester|ultimate\ ticket\ benefit\ per\ semester|ultimate\ ticket\ benefits\ per\ semester|ultimate\ ticket\ benefit\ every\ trimester|ultimate\ ticket\ benefits\ every\ trimester|ultimate\ ticket\ benefit\^|ultimate\ ticket\ benefits\^|ultimate\ ticket\ benefit\#|ultimate\ ticket\ benefits\#|ultimate\ ticket\ benefit@|ultimate\ ticket\ benefits@|•ultimate\ ticket\ benefit|•ultimate\ ticket\ benefits|\*\ ultimate\ ticket\ benefit|\*\ ultimate\ ticket\ benefits|>\ ultimate\ ticket\ benefit|>\ ultimate\ ticket\ benefits|—\ ultimate\ ticket\ benefit|—\ ultimate\ ticket\ benefits|–\ ultimate\ ticket\ benefit|–\ ultimate\ ticket\ benefits|enjoy\ ultimate\ ticket\ benefit|enjoy\ ultimate\ ticket\ benefits|enjoy\ ultimate\ ticket\ benefit\ program|enjoy\ ultimate\ ticket\ benefits\ program|get\ ultimate\ ticket\ benefit|get\ ultimate\ ticket\ benefits|get\ ultimate\ ticket\ benefit\ program|get\ ultimate\ ticket\ benefits\ program|receive\ ultimate\ ticket\ benefit|receive\ ultimate\ ticket\ benefits|receive\ ultimate\ ticket\ benefit\ program|receive\ ultimate\ ticket\ benefits\ program|offering\ ultimate\ ticket\ benefit|offering\ ultimate\ ticket\ benefits|offering\ ultimate\ ticket\ benefit\ program|offering\ ultimate\ ticket\ benefits\ program|providing\ ultimate\ ticket\ benefit|providing\ ultimate\ ticket\ benefits|providing\ ultimate\ ticket\ benefit\ program|providing\ ultimate\ ticket\ benefits\ program|featuring\ ultimate\ ticket\ benefit|featuring\ ultimate\ ticket\ benefits|featuring\ ultimate\ ticket\ benefit\ program|featuring\ ultimate\ ticket\ benefits\ program|ultimate\ ticket\ benefit\ \&\ rewards|ultimate\ ticket\ benefits\ \&\ rewards|ultimate\ ticket\ benefit\ \+\ rewards|ultimate\ ticket\ benefits\ \+\ rewards|ultimate\ ticket\ benefit\ \&\ savings|ultimate\ ticket\ benefits\ \&\ savings|ultimate\ ticket\ benefit\ \+\ savings|ultimate\ ticket\ benefits\ \+\ savings|ultimate\ ticket\ benefit\ \&\ discounts|ultimate\ ticket\ benefits\ \&\ discounts|ultimate\ ticket\ benefit\ \+\ discounts|ultimate\ ticket\ benefits\ \+\ discounts|‹ultimate\ ticket\ benefit›|‹ultimate\ ticket\ benefits›|„ultimate\ ticket\ benefit“|„ultimate\ ticket\ benefits“|〈ultimate\ ticket\ benefit〉|〈ultimate\ ticket\ benefits〉|​ultimate\ ticket\ benefit|​ultimate\ ticket\ benefits|ultimate\ ticket\ benefit​|ultimate\ ticket\ benefits​|⁠ultimate\ ticket\ benefit|⁠ultimate\ ticket\ benefits|ultimate\ ticket\ benefit⁠|ultimate\ ticket\ benefits⁠|﻿ultimate\ ticket\ benefit|﻿ultimate\ ticket\ benefits|ultimate\ ticket\ benefit﻿|ultimate\ ticket\ benefits﻿|great\ ultimate\ ticket\ benefit|great\ ultimate\ ticket\ benefits|great\ ultimate\ ticket\ benefit\ program|discounted\ ultimate\ ticket\ benefit|discounted\ ultimate\ ticket\ benefits|discounted\ ultimate\ ticket\ benefit\ program|employer\-paid\ ultimate\ ticket\ benefit|employer\-paid\ ultimate\ ticket\ benefits|employer\-paid\ ultimate\ ticket\ benefit\ program|company\-paid\ ultimate\ ticket\ benefit|company\-paid\ ultimate\ ticket\ benefits|company\-paid\ ultimate\ ticket\ benefit\ program|exclusive\ ultimate\ ticket\ benefit|exclusive\ ultimate\ ticket\ benefits|exclusive\ ultimate\ ticket\ benefit\ program|premium\ ultimate\ ticket\ benefit|premium\ ultimate\ ticket\ benefits|premium\ ultimate\ ticket\ benefit\ program|ultimate\ ticket\ benefit\ after\ probation|ultimate\ ticket\ benefits\ after\ probation|ultimate\ ticket\ benefit\ for\ part\-time\ employees|ultimate\ ticket\ benefits\ for\ part\-time\ employees|ultimate\ ticket\ benefit\ for\ full\-time\ employees|ultimate\ ticket\ benefits\ for\ full\-time\ employees|ultimate\ ticket\ benefit\?\?|ultimate\ ticket\ benefits\?\?|ultimate\ ticket\ benefits!\?|ultimate\ ticket\ benefit\ for\ customers|ultimate\ ticket\ benefits\ for\ customers|ultimate\ ticket\ benefit\ for\ clients|ultimate\ ticket\ benefits\ for\ clients|ultimate\ ticket\ benefits\ for\ members|ultimate\ ticket\ benefit\ for\ subscribers|ultimate\ ticket\ benefits\ for\ subscribers|ultimate\ ticket\ benefit\ for\ patrons|ultimate\ ticket\ benefits\ for\ patrons|ultimate\ ticket\ benefit\ for\ shoppers|ultimate\ ticket\ benefits\ for\ shoppers|ultimate\ ticket\ benefit\ for\ buyers|ultimate\ ticket\ benefits\ for\ buyers|ultimate\ ticket\ benefit\ for\ users|ultimate\ ticket\ benefits\ for\ users|ultimate\ ticket\ benefit\ studio|ultimate\ ticket\ benefits\ studio|ultimate\ ticket\ benefit\ gymnasium|ultimate\ ticket\ benefits\ gymnasium|ultimate\ ticket\ benefit\ courtyard|ultimate\ ticket\ benefits\ courtyard|ultimate\ ticket\ benefit\ garden|ultimate\ ticket\ benefits\ garden|ultimate\ ticket\ benefit\ rooftop|ultimate\ ticket\ benefits\ rooftop|ultimate\ ticket\ benefit\ clubhouse|ultimate\ ticket\ benefits\ clubhouse|ultimate\ ticket\ benefit\ lodge|ultimate\ ticket\ benefits\ lodge|ultimate\ ticket\ benefit\ resort|ultimate\ ticket\ benefits\ resort|ultimate\ ticket\ benefit\ \$5000|ultimate\ ticket\ benefits\ \$5000|ultimate\ ticket\ benefit\ worth\ \$5000|ultimate\ ticket\ benefits\ worth\ \$5000|ultimate\ ticket\ benefit\ up\ to\ \$5000|ultimate\ ticket\ benefits\ up\ to\ \$5000|ultimate\ ticket\ benefit\ \$925|ultimate\ ticket\ benefits\ \$925|ultimate\ ticket\ benefit\ \$975|ultimate\ ticket\ benefits\ \$975|ultimate\ ticket\ benefit\ per\ annum|ultimate\ ticket\ benefits\ per\ annum|ultimate\ ticket\ benefit\ each\ trimester|ultimate\ ticket\ benefits\ each\ trimester|ultimate\ ticket\ benefit\ per\ trimester|ultimate\ ticket\ benefits\ per\ trimester|ultimate\ ticket\ benefit\ every\ academic\ year|ultimate\ ticket\ benefits\ every\ academic\ year|ultimate\ ticket\ benefit\ each\ academic\ year|ultimate\ ticket\ benefits\ each\ academic\ year|claim\ ultimate\ ticket\ benefit|claim\ ultimate\ ticket\ benefits|redeem\ ultimate\ ticket\ benefit|redeem\ ultimate\ ticket\ benefits|unlock\ ultimate\ ticket\ benefit|unlock\ ultimate\ ticket\ benefits|access\ ultimate\ ticket\ benefit|access\ ultimate\ ticket\ benefits|explore\ ultimate\ ticket\ benefit|explore\ ultimate\ ticket\ benefits|discover\ ultimate\ ticket\ benefit|discover\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ \&\ bonuses|ultimate\ ticket\ benefits\ \&\ bonuses|ultimate\ ticket\ benefit\ \+\ bonuses|ultimate\ ticket\ benefits\ \+\ bonuses|ultimate\ ticket\ benefit\ \&\ offers|ultimate\ ticket\ benefits\ \&\ offers|ultimate\ ticket\ benefit\ \+\ offers|ultimate\ ticket\ benefits\ \+\ offers|ultimate\ ticket\ benefit\ \&\ deals|ultimate\ ticket\ benefits\ \&\ deals|ultimate\ ticket\ benefit\ \+\ deals|ultimate\ ticket\ benefits\ \+\ deals|《ultimate\ ticket\ benefit》|《ultimate\ ticket\ benefits》|「ultimate\ ticket\ benefit」|「ultimate\ ticket\ benefits」|【ultimate\ ticket\ benefit】|【ultimate\ ticket\ benefits】|ultimate\ ticket\ benefit%|ultimate\ ticket\ benefits%|amazing\ ultimate\ ticket\ benefit|amazing\ ultimate\ ticket\ benefits|amazing\ ultimate\ ticket\ benefit\ program|wonderful\ ultimate\ ticket\ benefit|wonderful\ ultimate\ ticket\ benefits|wonderful\ ultimate\ ticket\ benefit\ program|outstanding\ ultimate\ ticket\ benefit|outstanding\ ultimate\ ticket\ benefits|outstanding\ ultimate\ ticket\ benefit\ program|exceptional\ ultimate\ ticket\ benefit|exceptional\ ultimate\ ticket\ benefits|exceptional\ ultimate\ ticket\ benefit\ program|special\ ultimate\ ticket\ benefit|special\ ultimate\ ticket\ benefits|special\ ultimate\ ticket\ benefit\ program|unique\ ultimate\ ticket\ benefit|unique\ ultimate\ ticket\ benefits|unique\ ultimate\ ticket\ benefit\ program|\$200\ ultimate\ ticket\ benefit|\$200\ ultimate\ ticket\ benefits|\$500\ ultimate\ ticket\ benefit|\$500\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ up\ to\ \$500|ultimate\ ticket\ benefits\ up\ to\ \$500|ultimate\ ticket\ benefit\ on\ fridays|ultimate\ ticket\ benefits\ on\ fridays|ultimate\ ticket\ benefit\ on\ weekends|ultimate\ ticket\ benefits\ on\ weekends|ultimate\ ticket\ benefit\ every\ friday|ultimate\ ticket\ benefit\ each\ friday|ultimate\ ticket\ benefit\ for\ athletes|ultimate\ ticket\ benefits\ for\ athletes|ultimate\ ticket\ benefit\ for\ players|ultimate\ ticket\ benefits\ for\ players|ultimate\ ticket\ benefit\ for\ coaches|ultimate\ ticket\ benefits\ for\ coaches|ultimate\ ticket\ benefit\ for\ referees|ultimate\ ticket\ benefits\ for\ referees|ultimate\ ticket\ benefit\ for\ spectators|ultimate\ ticket\ benefits\ for\ spectators|ultimate\ ticket\ benefit\ for\ fans|ultimate\ ticket\ benefits\ for\ fans|ultimate\ ticket\ benefit\ for\ supporters|ultimate\ ticket\ benefits\ for\ supporters|ultimate\ ticket\ benefit\ field|ultimate\ ticket\ benefits\ field|ultimate\ ticket\ benefit\ court|ultimate\ ticket\ benefits\ court|ultimate\ ticket\ benefit\ pitch|ultimate\ ticket\ benefits\ pitch|ultimate\ ticket\ benefit\ rink|ultimate\ ticket\ benefits\ rink|ultimate\ ticket\ benefit\ pool|ultimate\ ticket\ benefits\ pool|ultimate\ ticket\ benefit\ track|ultimate\ ticket\ benefits\ track|ultimate\ ticket\ benefit\ trail|ultimate\ ticket\ benefits\ trail|ultimate\ ticket\ benefit\ beach|ultimate\ ticket\ benefits\ beach|ultimate\ ticket\ benefit\ \$5500|ultimate\ ticket\ benefits\ \$5500|ultimate\ ticket\ benefit\ worth\ \$5500|ultimate\ ticket\ benefits\ worth\ \$5500|ultimate\ ticket\ benefit\ up\ to\ \$5500|ultimate\ ticket\ benefits\ up\ to\ \$5500|ultimate\ ticket\ benefit\ \$1025|ultimate\ ticket\ benefits\ \$1025|ultimate\ ticket\ benefit\ \$1075|ultimate\ ticket\ benefits\ \$1075|ultimate\ ticket\ benefit\ each\ season|ultimate\ ticket\ benefits\ each\ season|ultimate\ ticket\ benefit\ per\ season|ultimate\ ticket\ benefits\ per\ season|ultimate\ ticket\ benefit\ every\ term|ultimate\ ticket\ benefits\ every\ term|ultimate\ ticket\ benefit\ each\ term|ultimate\ ticket\ benefits\ each\ term|ultimate\ ticket\ benefit\ per\ term|ultimate\ ticket\ benefits\ per\ term|join\ ultimate\ ticket\ benefit|join\ ultimate\ ticket\ benefits|try\ ultimate\ ticket\ benefit|try\ ultimate\ ticket\ benefits|book\ ultimate\ ticket\ benefit|book\ ultimate\ ticket\ benefits|reserve\ ultimate\ ticket\ benefit|reserve\ ultimate\ ticket\ benefits|schedule\ ultimate\ ticket\ benefit|schedule\ ultimate\ ticket\ benefits|attend\ ultimate\ ticket\ benefit|attend\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ \&\ prizes|ultimate\ ticket\ benefits\ \&\ prizes|ultimate\ ticket\ benefit\ \+\ prizes|ultimate\ ticket\ benefits\ \+\ prizes|ultimate\ ticket\ benefit\ \&\ gifts|ultimate\ ticket\ benefits\ \&\ gifts|ultimate\ ticket\ benefit\ \+\ gifts|ultimate\ ticket\ benefits\ \+\ gifts|ultimate\ ticket\ benefit\ \&\ treats|ultimate\ ticket\ benefits\ \&\ treats|ultimate\ ticket\ benefit\ \+\ treats|ultimate\ ticket\ benefits\ \+\ treats|〔ultimate\ ticket\ benefit〕|〔ultimate\ ticket\ benefits〕|『ultimate\ ticket\ benefit』|『ultimate\ ticket\ benefits』|ultimate\ ticket\ benefit_|ultimate\ ticket\ benefits_|ultimate\ ticket\ benefit>|ultimate\ ticket\ benefits>|our\ weekly\ ultimate\ ticket\ benefit|our\ weekly\ ultimate\ ticket\ benefits|our\ monthly\ ultimate\ ticket\ benefit|our\ monthly\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefits\ of\ \$75|weekly\ ultimate\ ticket\ benefits\ package|ultimate\ ticket\ benefit\ for\ casual\ staff|ultimate\ ticket\ benefits\ for\ casual\ staff|ultimate\ ticket\ benefit\ for\ agency\ staff|ultimate\ ticket\ benefits\ for\ agency\ staff|ultimate\ ticket\ benefit\ for\ associates|ultimate\ ticket\ benefits\ for\ associates|ultimate\ ticket\ benefit\ for\ consultants|ultimate\ ticket\ benefits\ for\ consultants|ultimate\ ticket\ benefit\ for\ bar\ staff|ultimate\ ticket\ benefits\ for\ bar\ staff|ultimate\ ticket\ benefit\ for\ leadership|ultimate\ ticket\ benefits\ for\ leadership|ultimate\ ticket\ benefit\ for\ supervisors|ultimate\ ticket\ benefits\ for\ supervisors|ultimate\ ticket\ benefit\ of\ 200\ dollars|ultimate\ ticket\ benefits\ of\ 200\ dollars|ultimate\ ticket\ benefit\ for\ employees\ only|ultimate\ ticket\ benefits\ for\ employees\ only|ultimate\ ticket\ benefit\ up\ to\ \$50|ultimate\ ticket\ benefits\ up\ to\ \$50|ultimate\ ticket\ benefit\ \$50|ultimate\ ticket\ benefits\ \$50|ultimate\ ticket\ benefit\ \-\ free|ultimate\ ticket\ benefits\ \-\ free|ultimate\ ticket\ benefit\ starting\ now|ultimate\ ticket\ benefits\ starting\ now|unlimited\ ultimate\ ticket\ benefit|unlimited\ ultimate\ ticket\ benefits|unlimited\ ultimate\ ticket\ benefit\ program|full\ ultimate\ ticket\ benefit|full\ ultimate\ ticket\ benefits|full\ ultimate\ ticket\ benefit\ program|comprehensive\ ultimate\ ticket\ benefit|comprehensive\ ultimate\ ticket\ benefits|comprehensive\ ultimate\ ticket\ benefit\ program|onsite\ ultimate\ ticket\ benefit|onsite\ ultimate\ ticket\ benefits|onsite\ ultimate\ ticket\ benefit\ program|on\-site\ ultimate\ ticket\ benefit|on\-site\ ultimate\ ticket\ benefits|on\-site\ ultimate\ ticket\ benefit\ program|ultimate\ ticket\ benefit\ programme|ultimate\ ticket\ benefits\ programme|ultimate\ ticket\ benefit\ programmes|ultimate\ ticket\ benefit\ \(annual\)|ultimate\ ticket\ benefits\ \(annual\)|ultimate\ ticket\ benefit\ covered|ultimate\ ticket\ benefits\ covered|ultimate\ ticket\ benefit\ upon\ joining|ultimate\ ticket\ benefits\ upon\ joining|ultimate\ ticket\ benefit\ on\ joining|ultimate\ ticket\ benefit\ when\ you\ join|ultimate\ ticket\ benefit\ program:|ultimate\ ticket\ benefit\ program\?|ultimate\ ticket\ benefits\ program:|\*\*ultimate\ ticket\ benefit\ program\*\*|\*ultimate\ ticket\ benefit\ program\*|ultimate\ ticket\ benefit\ deals|ultimate\ ticket\ benefit\ offers|ultimate\ ticket\ benefits\ deals|ultimate\ ticket\ benefits\ offers|ultimate\ ticket\ benefit\ included\?|ultimate\ ticket\ benefits\ included\?|ultimate\ ticket\ benefit\ guaranteed|ultimate\ ticket\ benefits\ guaranteed|ultimate\ ticket\ benefit\ on\ us|ultimate\ ticket\ benefits\ on\ us|ultimate\ ticket\ benefit\ too|ultimate\ ticket\ benefits\ too|ultimate\ ticket\ benefit\ in\ pay|ultimate\ ticket\ benefits\ in\ pay|ultimate\ ticket\ benefit\ \(level\ 2\)|ultimate\ ticket\ benefits\ \(level\ 2\)|ultimate\ ticket\ benefit\ level\ 2|ultimate\ ticket\ benefits\ level\ 2|ultimate\ ticket\ benefit\ \(level\ 3\)|ultimate\ ticket\ benefit\ level\ 3|ultimate\ ticket\ benefit\ \(optional\)|ultimate\ ticket\ benefits\ \(optional\)|ultimate\ ticket\ benefit\ \(voluntary\)|ultimate\ ticket\ benefits\ \(voluntary\)|ultimate\ ticket\ benefit\ \(elective\)|ultimate\ ticket\ benefits\ \(elective\)|ultimate\ ticket\ benefit\ \(extra\)|ultimate\ ticket\ benefits\ \(extra\)|ultimate\ ticket\ benefit\ \(bonus\)|ultimate\ ticket\ benefits\ \(bonus\)|ultimate\ ticket\ benefit\ \(additional\)|ultimate\ ticket\ benefits\ \(additional\)|ultimate\ ticket\ benefit\ \(available\)|ultimate\ ticket\ benefits\ \(available\)|ultimate\ ticket\ benefit\ \(offered\)|ultimate\ ticket\ benefits\ \(offered\)|ultimate\ ticket\ benefit\ \(provided\)|ultimate\ ticket\ benefits\ \(provided\)|ultimate\ ticket\ benefit\ \(complimentary\)|ultimate\ ticket\ benefits\ \(complimentary\)|ultimate\ ticket\ benefit\ \(free\ of\ charge\)|ultimate\ ticket\ benefits\ \(free\ of\ charge\)|ultimate\ ticket\ benefit\ \(at\ no\ cost\)|ultimate\ ticket\ benefits\ \(at\ no\ cost\)|ultimate\ ticket\ benefit\ \(where\ applicable\)|ultimate\ ticket\ benefits\ \(where\ applicable\)|ultimate\ ticket\ benefit\ \(subject\ to\ availability\)|ultimate\ ticket\ benefits\ \(subject\ to\ availability\)|ultimate\ ticket\ benefit\ \(terms\ apply\)|ultimate\ ticket\ benefits\ \(terms\ apply\)|ultimate\ ticket\ benefit\ optional|ultimate\ ticket\ benefits\ optional|optional\ ultimate\ ticket\ benefit|optional\ ultimate\ ticket\ benefits|ultimate\ ticket\ optional\ benefit|ultimate\ ticket\ optional\ benefits|ultimate\ ticket\ benefit\ as\ an\ extra|ultimate\ ticket\ benefits\ as\ an\ extra|ultimate\ ticket\ benefit\ as\ a\ bonus|ultimate\ ticket\ benefits\ as\ a\ bonus|ultimate\ ticket\ benefit\ where\ applicable|ultimate\ ticket\ benefits\ where\ applicable|ultimate\ ticket\ benefit\ subject\ to\ availability|ultimate\ ticket\ benefits\ subject\ to\ availability|ultimate\ ticket\ benefit\ terms\ apply|ultimate\ ticket\ benefits\ terms\ apply|ultimate\ ticket\ benefit\ at\ no\ extra\ cost|ultimate\ ticket\ benefits\ at\ no\ extra\ cost|ultimate\ ticket\ benefit\ free\ of\ charge|ultimate\ ticket\ benefits\ free\ of\ charge|ultimate\ ticket\ benefit\ at\ no\ charge|ultimate\ ticket\ benefits\ at\ no\ charge|ultimate\ ticket\ benefit\ as\ part\ of\ compensation|ultimate\ ticket\ benefits\ as\ part\ of\ compensation|ultimate\ ticket\ benefit\ available\ now|ultimate\ ticket\ benefits\ available\ now|ultimate\ ticket\ benefit\ to\ employees|ultimate\ ticket\ benefits\ to\ employees|ultimate\ ticket\ benefit\ offering|ultimate\ ticket\ benefits\ offering|ultimate\ ticket\ benefit\ as\ well|ultimate\ ticket\ benefits\ as\ well|ultimate\ ticket\ benefit\ daily|ultimate\ ticket\ benefits\ daily|ultimate\ ticket\ benefit\ at\ work|ultimate\ ticket\ benefits\ at\ work|ultimate\ ticket\ benefit\ on\ site|ultimate\ ticket\ benefits\ on\ site|ultimate\ ticket\ benefit\ program\ at\ work|ultimate\ ticket\ benefit\ program\ on\ site|ultimate\ ticket\ benefit—included|ultimate\ ticket\ benefits—included|ultimate\ ticket\ benefit\ \&\ program|ultimate\ ticket\ benefits\ \&\ program|ultimate\ ticket\ benefit\ \(no\ cost\)|ultimate\ ticket\ benefits\ \(no\ cost\)|ultimate\ ticket\ benefit\ for\ the\ season|ultimate\ ticket\ benefits\ for\ the\ season|ultimate\ ticket\ benefit\ annual|ultimate\ ticket\ benefits\ annual|eligible\ for\ ultimate\ ticket\ benefit|eligible\ for\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ eligible|ultimate\ ticket\ benefits\ eligible|free\ ultimate\ ticket\ benefit\ \(optional\)|free\ ultimate\ ticket\ benefits\ \(optional\)|ultimate\ ticket\ benefit\ \(perk\)|ultimate\ ticket\ benefits\ \(perk\)|ultimate\ ticket\ benefit\ \(yearly\)|ultimate\ ticket\ benefits\ \(yearly\)|ultimate\ ticket\ benefit\ \(seasonal\)|ultimate\ ticket\ benefits\ \(seasonal\)|ultimate\ ticket\ benefit\ \(unlimited\)|ultimate\ ticket\ benefits\ \(unlimited\)|ultimate\ ticket\ benefit\ \(for\ all\)|ultimate\ ticket\ benefits\ \(for\ all\)|ultimate\ ticket\ benefit\ \(season\)|ultimate\ ticket\ benefits\ \(season\)|ultimate\ ticket\ benefit\ for\ cousin|ultimate\ ticket\ benefits\ for\ cousin|ultimate\ ticket\ benefit\ for\ son|ultimate\ ticket\ benefits\ for\ son|ultimate\ ticket\ benefit\ for\ daughter|ultimate\ ticket\ benefits\ for\ daughter|ultimate\ ticket\ benefit\ for\ brother|ultimate\ ticket\ benefits\ for\ brother|ultimate\ ticket\ benefit\ for\ sister|ultimate\ ticket\ benefits\ for\ sister|ultimate\ ticket\ benefit\ for\ husband|ultimate\ ticket\ benefits\ for\ husband|ultimate\ ticket\ benefit\ for\ wife|ultimate\ ticket\ benefits\ for\ wife|ultimate\ ticket\ benefit\ for\ niece|ultimate\ ticket\ benefits\ for\ niece|ultimate\ ticket\ benefit\ for\ nephew|ultimate\ ticket\ benefits\ for\ nephew|ultimate\ ticket\ benefit\ for\ uncle|ultimate\ ticket\ benefits\ for\ uncle|ultimate\ ticket\ benefit\ for\ aunt|ultimate\ ticket\ benefits\ for\ aunt|ultimate\ ticket\ benefit\ for\ grandchild|ultimate\ ticket\ benefits\ for\ grandchild|ultimate\ ticket\ benefit\ for\ sibling|ultimate\ ticket\ benefits\ for\ sibling|ultimate\ ticket\ benefit\ for\ parent|ultimate\ ticket\ benefits\ for\ parent|ultimate\ ticket\ benefit\ for\ mother|ultimate\ ticket\ benefits\ for\ mother|ultimate\ ticket\ benefit\ for\ father|ultimate\ ticket\ benefits\ for\ father|ultimate\ ticket\ benefit\ for\ child|ultimate\ ticket\ benefits\ for\ child|ultimate\ ticket\ benefit\ for\ spouse|ultimate\ ticket\ benefits\ for\ spouse|ultimate\ ticket\ benefit\ for\ partner|ultimate\ ticket\ benefits\ for\ partner|ultimate\ ticket\ benefit\ for\ dependent|ultimate\ ticket\ benefits\ for\ dependent|ultimate\ ticket\ benefit\ for\ retiree|ultimate\ ticket\ benefits\ for\ retiree|ultimate\ ticket\ benefit\ for\ veteran|ultimate\ ticket\ benefits\ for\ veteran|ultimate\ ticket\ benefit\ for\ senior|ultimate\ ticket\ benefits\ for\ senior|ultimate\ ticket\ benefit\ for\ grandparent|ultimate\ ticket\ benefits\ for\ grandparent|ultimate\ ticket\ benefit\ for\ toddler|ultimate\ ticket\ benefits\ for\ toddler|ultimate\ ticket\ benefit\ for\ infant|ultimate\ ticket\ benefits\ for\ infant|ultimate\ ticket\ benefit\ for\ baby|ultimate\ ticket\ benefits\ for\ baby|ultimate\ ticket\ benefit\ for\ teen|ultimate\ ticket\ benefits\ for\ teen|ultimate\ ticket\ benefit\ for\ teenager|ultimate\ ticket\ benefits\ for\ teenager|ultimate\ ticket\ benefit\ for\ adult|ultimate\ ticket\ benefits\ for\ adult|ultimate\ ticket\ benefit\ for\ woman|ultimate\ ticket\ benefits\ for\ woman|ultimate\ ticket\ benefit\ for\ man|ultimate\ ticket\ benefits\ for\ man|ultimate\ ticket\ benefit\ for\ girl|ultimate\ ticket\ benefits\ for\ girl|ultimate\ ticket\ benefit\ for\ boy|ultimate\ ticket\ benefits\ for\ boy|ultimate\ ticket\ benefit\ for\ your\ family|ultimate\ ticket\ benefits\ for\ your\ family|ultimate\ ticket\ benefit\ for\ family|ultimate\ ticket\ benefits\ for\ family|ultimate\ ticket\ benefit\ for\ your\ friends|ultimate\ ticket\ benefits\ for\ your\ friends|ultimate\ ticket\ benefit\ program\ included|ultimate\ ticket\ benefits\ program\ included|ultimate\ ticket\ benefit\ package\ included|ultimate\ ticket\ benefits\ package\ included|ultimate\ ticket\ benefit\ plan\ included|ultimate\ ticket\ benefits\ plan\ included|ultimate\ ticket\ benefit\ for\ coworkers|ultimate\ ticket\ benefits\ for\ coworkers|ultimate\ ticket\ benefit\ for\ co\-workers|ultimate\ ticket\ benefits\ for\ co\-workers|ultimate\ ticket\ benefit\ for\ coworker|ultimate\ ticket\ benefits\ for\ coworker|ultimate\ ticket\ benefit\ tomorrow|ultimate\ ticket\ benefits\ tomorrow|ultimate\ ticket\ benefit\ forever|ultimate\ ticket\ benefits\ forever|ultimate\ ticket\ benefit\ plus|ultimate\ ticket\ benefits\ plus|ultimate\ ticket\ benefit\ tonight|ultimate\ ticket\ benefits\ tonight|ultimate\ ticket\ benefit\ always|ultimate\ ticket\ benefits\ always|ultimate\ ticket\ benefit\ gym|ultimate\ ticket\ benefits\ gym|ultimate\ ticket\ benefit\ \(gym\)|ultimate\ ticket\ benefits\ \(gym\)|ultimate\ ticket\ benefit\ for\ friend|ultimate\ ticket\ benefits\ for\ friend|ultimate\ ticket\ benefit\ for\ friends|ultimate\ ticket\ benefits\ for\ friends|ultimate\ ticket\ benefit\ for\ grandma|ultimate\ ticket\ benefits\ for\ grandma|ultimate\ ticket\ benefit\ for\ grandpa|ultimate\ ticket\ benefits\ for\ grandpa|ultimate\ ticket\ benefit\ for\ roommate|ultimate\ ticket\ benefits\ for\ roommate|ultimate\ ticket\ benefit\ for\ boyfriend|ultimate\ ticket\ benefits\ for\ boyfriend|ultimate\ ticket\ benefit\ for\ girlfriend|ultimate\ ticket\ benefits\ for\ girlfriend|ultimate\ ticket\ benefit\ of\ \$650|ultimate\ ticket\ benefits\ of\ \$650|ultimate\ ticket\ benefit\ worth\ \$650|ultimate\ ticket\ benefits\ worth\ \$650|ultimate\ ticket\ benefit\ up\ to\ \$650|ultimate\ ticket\ benefits\ up\ to\ \$650|ultimate\ ticket\ benefit\ \$650|ultimate\ ticket\ benefits\ \$650|ultimate\ ticket\ benefit\ of\ \$750|ultimate\ ticket\ benefits\ of\ \$750|ultimate\ ticket\ benefit\ worth\ \$750|ultimate\ ticket\ benefits\ worth\ \$750|ultimate\ ticket\ benefit\ up\ to\ \$750|ultimate\ ticket\ benefits\ up\ to\ \$750|ultimate\ ticket\ benefit\ \$750|ultimate\ ticket\ benefits\ \$750|ultimate\ ticket\ benefit\ of\ \$850|ultimate\ ticket\ benefits\ of\ \$850|ultimate\ ticket\ benefit\ worth\ \$850|ultimate\ ticket\ benefits\ worth\ \$850|ultimate\ ticket\ benefit\ up\ to\ \$850|ultimate\ ticket\ benefits\ up\ to\ \$850|ultimate\ ticket\ benefit\ \$850|ultimate\ ticket\ benefits\ \$850|ultimate\ ticket\ benefit\ \(pool\)|ultimate\ ticket\ benefits\ \(pool\)|ultimate\ ticket\ benefit\ \(court\)|ultimate\ ticket\ benefits\ \(court\)|ultimate\ ticket\ benefit\ \(field\)|ultimate\ ticket\ benefits\ \(field\)|ultimate\ ticket\ benefit\ \(track\)|ultimate\ ticket\ benefits\ \(track\)|ultimate\ ticket\ benefit\ \(rink\)|ultimate\ ticket\ benefits\ \(rink\)|ultimate\ ticket\ benefit\ \(studio\)|ultimate\ ticket\ benefits\ \(studio\)|ultimate\ ticket\ benefit"|ultimate\ ticket\ benefits"|ultimate\ ticket\ benefit'|ultimate\ ticket\ benefits'|ultimate\ ticket\ benefit\]|ultimate\ ticket\ benefits\]|ultimate\ ticket\ benefit\}|ultimate\ ticket\ benefits\}|ultimate\ ticket\ benefit”|ultimate\ ticket\ benefits”|ultimate\ ticket\ benefit’|ultimate\ ticket\ benefits’|ultimate\ ticket\ benefit»|ultimate\ ticket\ benefits»|employer\ ultimate\ ticket\ benefit|employer\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ paid|ultimate\ ticket\ benefits\ paid|ultimate\ ticket\ benefit\ quarterly|ultimate\ ticket\ benefits\ quarterly|ultimate\ ticket\ benefit\ 2x\ a\ month|ultimate\ ticket\ benefits\ 2x\ a\ month|ultimate\ ticket\ benefit\ 2x\ per\ month|ultimate\ ticket\ benefits\ 2x\ per\ month|ultimate\ ticket\ benefit\ 2x\ monthly|ultimate\ ticket\ benefits\ 2x\ monthly|\-\ ultimate\ ticket\ benefit|\-\ ultimate\ ticket\ benefits|•\ ultimate\ ticket\ benefit|•\ ultimate\ ticket\ benefits|·\ ultimate\ ticket\ benefit|·\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ —|ultimate\ ticket\ benefits\ —|ultimate\ ticket\ benefit\ •|ultimate\ ticket\ benefits\ •|ultimate\ ticket\ benefit\ \(sauna\)|ultimate\ ticket\ benefits\ \(sauna\)|ultimate\ ticket\ benefit\ \(spa\)|ultimate\ ticket\ benefits\ \(spa\)|ultimate\ ticket\ benefit\ sauna|ultimate\ ticket\ benefits\ sauna|ultimate\ ticket\ benefit\ spa|ultimate\ ticket\ benefits\ spa|ultimate\ ticket\ benefit\ for\ pets|ultimate\ ticket\ benefits\ for\ pets|ultimate\ ticket\ benefit\ for\ pet|ultimate\ ticket\ benefits\ for\ pet|ultimate\ ticket\ benefit\ plus\ perks|ultimate\ ticket\ benefits\ plus\ perks|ultimate\ ticket\ benefit\ plus\ benefits|ultimate\ ticket\ benefits\ plus\ benefits|ultimate\ ticket\ benefit\ plus\ extras|ultimate\ ticket\ benefits\ plus\ extras|ultimate\ ticket\ benefit\ plus\ rewards|ultimate\ ticket\ benefits\ plus\ rewards|ultimate\ ticket\ benefit\ plus\ bonuses|ultimate\ ticket\ benefits\ plus\ bonuses|ultimate\ ticket\ benefit\ of\ \$450|ultimate\ ticket\ benefits\ of\ \$450|ultimate\ ticket\ benefit\ worth\ \$450|ultimate\ ticket\ benefits\ worth\ \$450|ultimate\ ticket\ benefit\ up\ to\ \$450|ultimate\ ticket\ benefits\ up\ to\ \$450|ultimate\ ticket\ benefit\ \$450|ultimate\ ticket\ benefits\ \$450|ultimate\ ticket\ benefit\ of\ \$550|ultimate\ ticket\ benefits\ of\ \$550|ultimate\ ticket\ benefit\ worth\ \$550|ultimate\ ticket\ benefits\ worth\ \$550|ultimate\ ticket\ benefit\ up\ to\ \$550|ultimate\ ticket\ benefits\ up\ to\ \$550|ultimate\ ticket\ benefit\ \$550|ultimate\ ticket\ benefits\ \$550|ultimate\ ticket\ benefit\ of\ \$350|ultimate\ ticket\ benefits\ of\ \$350|ultimate\ ticket\ benefit\ worth\ \$350|ultimate\ ticket\ benefits\ worth\ \$350|ultimate\ ticket\ benefit\ up\ to\ \$350|ultimate\ ticket\ benefits\ up\ to\ \$350|ultimate\ ticket\ benefit\ \$350|ultimate\ ticket\ benefits\ \$350|\$350\ ultimate\ ticket\ benefit|\$350\ ultimate\ ticket\ benefits|up\ to\ \$350\ ultimate\ ticket\ benefit|up\ to\ \$350\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ of\ \$1050|ultimate\ ticket\ benefits\ of\ \$1050|ultimate\ ticket\ benefit\ worth\ \$1050|ultimate\ ticket\ benefits\ worth\ \$1050|ultimate\ ticket\ benefit\ up\ to\ \$1050|ultimate\ ticket\ benefits\ up\ to\ \$1050|ultimate\ ticket\ benefit\ \$1050|ultimate\ ticket\ benefits\ \$1050|\$1050\ ultimate\ ticket\ benefit|\$1050\ ultimate\ ticket\ benefits|up\ to\ \$1050\ ultimate\ ticket\ benefit|up\ to\ \$1050\ ultimate\ ticket\ benefits|ultimate\ ticket\ benefit\ for\ dogs|ultimate\ ticket\ benefits\ for\ dogs|ultimate\ ticket\ benefit\ for\ cats|ultimate\ ticket\ benefits\ for\ cats|ultimate\ ticket\ benefit\ for\ pet\ owners|ultimate\ ticket\ benefits\ for\ pet\ owners|ultimate\ ticket\ benefit\ \(dogs\)|ultimate\ ticket\ benefits\ \(dogs\)|ultimate\ ticket\ benefit\ \(cats\)|ultimate\ ticket\ benefits\ \(cats\)|ultimate\ ticket\ benefit\ 3x\ a\ month|ultimate\ ticket\ benefits\ 3x\ a\ month|ultimate\ ticket\ benefit\ 3x\ per\ month|ultimate\ ticket\ benefits\ 3x\ per\ month|ultimate\ ticket\ benefit\ 3x\ monthly|ultimate\ ticket\ benefits\ 3x\ monthly|ultimate\ ticket\ benefit\ twice\ per\ month|ultimate\ ticket\ benefits\ twice\ per\ month|ultimate\ ticket\ benefit\ once\ per\ month|ultimate\ ticket\ benefits\ once\ per\ month|ultimate\ ticket\ benefit\ for\ teams|ultimate\ ticket\ benefits\ for\ teams|ultimate\ ticket\ benefit\ for\ the\ teams|ultimate\ ticket\ benefits\ for\ the\ teams|ultimate\ ticket\ benefit\ payment|ultimate\ ticket\ benefits\ payment|ultimate\ ticket\ benefit\ payments|ultimate\ ticket\ benefits\ payments|ultimate\ ticket\ benefit\ contribution|ultimate\ ticket\ benefits\ contribution|ultimate\ ticket\ benefit\ contributions|ultimate\ ticket\ benefits\ contributions|ultimate\ ticket\ benefit\ program\ \$400|ultimate\ ticket\ benefits\ program\ \$400|ultimate\ ticket\ benefit\ package\ \$400|ultimate\ ticket\ benefits\ package\ \$400|ultimate\ ticket\ benefit\ plan\ \$400|ultimate\ ticket\ benefits\ plan\ \$400|ultimate\ ticket\ benefit\ program\ worth\ \$400|ultimate\ ticket\ benefits\ program\ worth\ \$400|ultimate\ ticket\ benefit\ package\ worth\ \$400|ultimate\ ticket\ benefits\ package\ worth\ \$400|free\ ultimate\ ticket\ benefit\ \$400|free\ ultimate\ ticket\ benefits\ \$400|ultimate\ ticket\ benefit\ for\ staff\?|ultimate\ ticket\ benefits\ for\ staff\?|ultimate\ ticket\ benefit\ for\ employees\?|ultimate\ ticket\ benefits\ for\ employees\?|ultimate\ ticket\ benefit\ for\ staff:|ultimate\ ticket\ benefits\ for\ staff:|ultimate\ ticket\ benefit\ for\ employees:|ultimate\ ticket\ benefits\ for\ employees:|ultimate\ ticket\ benefit\ for\ team\?|ultimate\ ticket\ benefits\ for\ team\?|ultimate\ ticket\ benefit\ for\ teams\?|ultimate\ ticket\ benefits\ for\ teams\?|ultimate\ ticket\ benefits\ for\ directors|ultimate\ ticket\ benefits\ on\ joining|the\ ultimate\ ticket\ benefits\ for\ employees|ultimate\ ticket\ benefits\ package\ provided|ultimate\ ticket\ benefits\ for\ gig\ workers|ultimate\ ticket\ benefits\ worth\ \$200|ultimate\ ticket\ benefits\ program\ on\ site|ultimate\ ticket\ benefit\ \$250|ultimate\ ticket\ benefit\ for\ ferrets|ultimate\ ticket\ benefits\ for\ ferrets|ultimate\ ticket\ benefit\ administration|ultimate\ ticket\ benefits\ administration|ultimate\ ticket\ benefit\ provided\ monthly|ultimate\ ticket\ benefits\ provided\ monthly|ultimate\ ticket\ benefits\ for\ nurses|ultimate\ ticket\ benefits\ for\ drivers|ultimate\ ticket\ benefit\ for\ all\ nurses|ultimate\ ticket\ benefits\ for\ all\ nurses|ultimate\ ticket\ benefit\ of\ \$12345|ultimate\ ticket\ benefits\ of\ \$12345|ultimate\ ticket\ benefit\ worth\ \$12345|ultimate\ ticket\ benefits\ worth\ \$12345|ultimate\ ticket\ benefit\ up\ to\ \$12345|ultimate\ ticket\ benefits\ up\ to\ \$12345|ultimate\ ticket\ benefit\ \$12345|ultimate\ ticket\ benefits\ \$12345|\$12345\ ultimate\ ticket\ benefit|\$12345\ ultimate\ ticket\ benefits|up\ to\ \$12345\ ultimate\ ticket\ benefit|up\ to\ \$12345\ ultimate\ ticket\ benefits|a\ ultimate\-ticket\-benefits|a\ ultimate\-ticket\-benefit\ program|a\ ultimate\-ticket\-benefits\ program|a\ ultimate\-ticket\-benefit\ plan|a\ ultimate\-ticket\-benefits\ plan|a\ ultimate\-ticket\-benefit\ package|a\ ultimate\-ticket\-benefits\ package|the\ ultimate\-ticket\-benefit\ program|the\ ultimate\-ticket\-benefits\ program|the\ ultimate\-ticket\-benefit\ plan|the\ ultimate\-ticket\-benefits\ plan|the\ ultimate\-ticket\-benefit\ package|the\ ultimate\-ticket\-benefits\ package|complimentary\ ultimate\ ticket\ benefit\ for\ volunteers|complimentary\ ultimate\ ticket\ benefits\ for\ volunteers|complimentary\ ultimate\ ticket\ benefit\ for\ dependents|complimentary\ ultimate\ ticket\ benefits\ for\ dependents|complimentary\ ultimate\ ticket\ benefit\ for\ staff|complimentary\ ultimate\ ticket\ benefits\ for\ staff|complimentary\ ultimate\ ticket\ benefit\ for\ employees|complimentary\ ultimate\ ticket\ benefits\ for\ employees|complimentary\ ultimate\-ticket\-benefit|complimentary\ ultimate\-ticket\-benefits|yearly\ ultimate\ ticket\ benefit\ for\ volunteers|yearly\ ultimate\ ticket\ benefits\ for\ volunteers|yearly\ ultimate\ ticket\ benefit\ for\ dependents|yearly\ ultimate\ ticket\ benefits\ for\ dependents|yearly\ ultimate\ ticket\ benefit\ for\ staff|yearly\ ultimate\ ticket\ benefits\ for\ staff|yearly\ ultimate\ ticket\ benefit\ for\ employees|yearly\ ultimate\ ticket\ benefits\ for\ employees|yearly\ ultimate\-ticket\-benefit|yearly\ ultimate\-ticket\-benefits|ultimate\ ticket\ benefit\ for\ all\ volunteers|ultimate\ ticket\ benefits\ for\ all\ volunteers|ultimate\ ticket\ benefit\ for\ all\ dependents|ultimate\ ticket\ benefits\ for\ all\ dependents|ultimate\ ticket\ benefit\ program\ for\ volunteers|ultimate\ ticket\ benefits\ program\ for\ volunteers|ultimate\ ticket\ benefit\ program\ for\ dependents|ultimate\ ticket\ benefits\ program\ for\ dependents|ultimate\ ticket\ benefit\ plan\ for\ volunteers|ultimate\ ticket\ benefits\ plan\ for\ volunteers|ultimate\ ticket\ benefit\ plan\ for\ dependents|ultimate\ ticket\ benefits\ plan\ for\ dependents|the\ ultimate\ ticket\-benefit|free\ ultimate\-ticket\-benefit|free\ ultimate\-ticket\-benefits|monthly\ ultimate\-ticket\-benefit|monthly\ ultimate\-ticket\-benefits|our\ ultimate\-ticket\-benefit|our\ ultimate\-ticket\-benefits|your\ ultimate\-ticket\-benefit|your\ ultimate\-ticket\-benefits|with\ ultimate\-ticket\-benefit|with\ ultimate\-ticket\-benefits|includes\ ultimate\-ticket\-benefit|includes\ ultimate\-ticket\-benefits|includes\ a\ ultimate\-ticket\-benefit|includes\ a\ ultimate\-ticket\-benefits|includes\ the\ ultimate\-ticket\-benefit|includes\ the\ ultimate\-ticket\-benefits|with\ a\ ultimate\-ticket\-benefit|with\ a\ ultimate\-ticket\-benefits|with\ the\ ultimate\-ticket\-benefit|with\ the\ ultimate\-ticket\-benefits|free\ ultimate\ ticket\-benefit|free\ ultimate\ ticket\-benefits|monthly\ ultimate\ ticket\-benefit|monthly\ ultimate\ ticket\-benefits|our\ ultimate\ ticket\-benefit|our\ ultimate\ ticket\-benefits|ultimate\-ticket\-benefit\ program|ultimate\-ticket\-benefits\ program|free\ ultimate\-ticket\-benefit\ program|monthly\ ultimate\-ticket\-benefit\ program|ultimate\-ticket\-benefit\ plan|ultimate\-ticket\-benefits\ plan|free\ ultimate\-ticket\-benefit\ plan|monthly\ ultimate\-ticket\-benefit\ plan|ultimate\-ticket\-benefit\ package|ultimate\-ticket\-benefits\ package|free\ ultimate\-ticket\-benefit\ package|monthly\ ultimate\-ticket\-benefit\ package|\(ultimate\-ticket\-benefit\)|\(ultimate\-ticket\-benefits\)|\(ultimate\ ticket\ benefits\)|\(ultimate\-ticket\ benefit\)|\(ultimate\-ticket\ benefits\)|ultimate\-ticket\-benefit\.\.\.|ultimate\-ticket\-benefits\.\.\.|excellent\ ultimate\ ticket\ benefit|excellent\ ultimate\ ticket\ benefits|excellent\ ultimate\-ticket\-benefit|excellent\ ultimate\-ticket\-benefits|generous\ ultimate\-ticket\-benefit|generous\ ultimate\-ticket\-benefits|a\ generous\ ultimate\ ticket\ benefit|a\ generous\ ultimate\ ticket\ benefits|a\ generous\ ultimate\-ticket\-benefit|a\ generous\ ultimate\-ticket\-benefits|the\ generous\ ultimate\ ticket\ benefit|the\ generous\ ultimate\ ticket\ benefits|the\ generous\ ultimate\-ticket\-benefit|the\ generous\ ultimate\-ticket\-benefits|great\ ultimate\-ticket\-benefit|great\ ultimate\-ticket\-benefits|fantastic\ ultimate\ ticket\ benefit|fantastic\ ultimate\ ticket\ benefits|fantastic\ ultimate\-ticket\-benefit|fantastic\ ultimate\-ticket\-benefits|amazing\ ultimate\-ticket\-benefit|amazing\ ultimate\-ticket\-benefits|superb\ ultimate\ ticket\ benefit|superb\ ultimate\ ticket\ benefits|superb\ ultimate\-ticket\-benefit|superb\ ultimate\-ticket\-benefits|outstanding\ ultimate\-ticket\-benefit|outstanding\ ultimate\-ticket\-benefits|incredible\ ultimate\ ticket\ benefit|incredible\ ultimate\ ticket\ benefits|incredible\ ultimate\-ticket\-benefit|incredible\ ultimate\-ticket\-benefits|ultimate\ ticket\ benefit\ provided\ to\ staff|ultimate\ ticket\ benefits\ provided\ to\ staff|ultimate\ ticket\ benefit\ provided\ to\ employees|ultimate\ ticket\ benefits\ provided\ to\ employees|ultimate\ ticket\ benefit\ provided\ to\ all\ staff|ultimate\ ticket\ benefits\ provided\ to\ all\ staff|ultimate\ ticket\ benefit\ provided\ to\ all\ employees|ultimate\ ticket\ benefits\ provided\ to\ all\ employees|ultimate\ ticket\ benefit\ on\ offer|ultimate\ ticket\ benefits\ on\ offer|ultimate\ ticket\ benefit\ after\ 30\ days|ultimate\ ticket\ benefits\ after\ 30\ days|ultimate\ ticket\ benefit\ after\ 60\ days|ultimate\ ticket\ benefits\ after\ 60\ days|ultimate\ ticket\ benefit\ after\ 90\ days|ultimate\ ticket\ benefits\ after\ 90\ days|ultimate\ ticket\ benefit\ after\ 3\ months|ultimate\ ticket\ benefits\ after\ 3\ months|ultimate\ ticket\ benefit\ after\ six\ months|ultimate\ ticket\ benefits\ after\ six\ months|ultimate\ ticket\ benefits\ worth\ \$500|ultimate\ ticket\ benefits\ worth\ \$100|ultimate\ ticket\ benefit\ valued\ at\ \$500|ultimate\ ticket\ benefits\ valued\ at\ \$500|ultimate\ ticket\ benefit\ worth\ 500|ultimate\ ticket\ benefits\ worth\ 500|ultimate\ ticket\ benefit\ worth\ 500\ dollars|ultimate\ ticket\ benefits\ worth\ 500\ dollars|a\ ultimate\ ticket\ benefit\ on\ offer|the\ ultimate\ ticket\ benefit\ on\ offer|ultimate﻿ticket﻿benefit|ultimate﻿ticket﻿benefits|ultimate\ ticket﻿benefit|ultimate\ ticket﻿benefits|ultimate﻿ticket\ benefit)[.!)]?$/.test(x));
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
