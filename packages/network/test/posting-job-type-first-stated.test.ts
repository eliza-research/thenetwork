import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("the first stated job type is the posting job type", () => {
  expect(parsePosting("hiring a data analyst, part-time role that could become full-time, $70k-$90k, remote").jobType).toBe("part_time");
  expect(parsePosting("hiring a data analyst, contract role, full-time after conversion, $70k-$90k, remote").jobType).toBe("contract");
  expect(parsePosting("hiring a data analyst intern, internship with full-time conversion, $70k-$90k, remote").jobType).toBe("internship");
});

test("the first advertised type wins after excluding refusals, colleagues and benefits", () => {
  expect(parsePosting("Hiring a freelance editor, full-time after conversion").jobType).toBe("contract");
  for (const detail of ["not freelance", "managing freelancers", "temporary housing"]) {
    expect(parsePosting(`Hiring an editor, ${detail}, part-time now, full-time later`).jobType, detail).toBe("part_time");
  }
});

test("colleagues the new hire will work on are not the posting job type", () => {
  for (const duty of ["to coordinate freelancers", "who will vet freelance writers", "to schedule temporary staff", "to oversee contractors", "who coordinates interns"]) {
    expect(parsePosting(`Hiring a producer ${duty}, full-time, $90k-$110k, remote`).jobType, duty).toBe("full_time");
  }
  expect(parsePosting("Hiring a data analyst. You'll pay our freelancers. Part-time, $40/hr").jobType).toBe("part_time");
  for (const text of ["Hiring a producer to coordinate a freelancer, full-time, $90k-$110k, remote", "Hiring a producer to oversee one contractor, full-time, $90k-$110k, remote",
    "Hiring a producer. The new hire will coordinate freelancers. Full-time, $90k-$110k, remote", "Hiring a producer. This role will oversee contractors. Full-time, $90k-$110k, remote",
    "Hiring a data analyst. You'll coordinate with our freelance researchers. Full-time."]) {
    expect(parsePosting(text).jobType, text).toBe("full_time");
  }
  for (const hire of ["We're looking to hire freelancers, $50/hr", "We need to hire contractors, $90k-$120k", "Hiring a data analyst to work as a freelancer, $60/hr",
    "Hiring a data analyst who will be a contractor, $90k-$120k", "Hiring a data analyst to start on a temporary basis, $90k-$120k", "Hiring contract engineers to build our API, $100/hr",
    "We will hire contractors, $90k-$120k, full-time later", "We decided to hire freelancers, $50/hr, full-time later", "Time to hire contractors, $90k-$120k, full-time later",
    "Hiring up to ten contractors, $80/hr, full-time later", "Hiring a contractor to build our API, full-time later", "We're hiring a freelancer, $50/hr, full-time later",
    "Hiring one contractor, $80/hr, full-time later", "They will hire contractors, $80/hr, full-time later", "The role is a contract role, $80/hr, full-time later",
    "This role will be freelance, $50/hr, full-time later", "Hiring a data analyst who will be a contractor, full-time later", "Hiring a data analyst. The new hire will be a contractor. Full-time later",
    "Hiring a data analyst. You'll be one of our freelance researchers. Full-time after conversion."]) {
    expect(parsePosting(hire).jobType, hire).toBe("contract");
  }
});

test("a single stated job type is unchanged", () => {
  expect(parsePosting("hiring a data analyst, full-time role, part-time possible later, $70k-$90k, remote").jobType).toBe("full_time");
  expect(parsePosting("hiring a data analyst, part-time, $70k-$90k, remote").jobType).toBe("part_time");
  expect(parsePosting("hiring a data analyst intern, $70k-$90k, remote").jobType).toBe("internship");
});
