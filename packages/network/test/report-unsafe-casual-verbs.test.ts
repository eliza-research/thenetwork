import { describe, expect, it } from "vitest";
import { checkInReport, reportKindOf } from "../src/reports.ts";

describe("unsafe report casual verbs", () => {
  it("does not read praise with grabbed/forced/violent objects as unsafe", () => {
    expect(reportKindOf("he grabbed us a table and it was great")).toBe("other");
    expect(checkInReport("he grabbed us a table and it was great")).toBeUndefined();
    expect(reportKindOf("he grabbed us seats and it was great")).toBe("other");
    expect(checkInReport("he grabbed us seats and it was great")).toBeUndefined();
    expect(reportKindOf("she grabbed us tickets and it was great")).toBe("other");
    expect(reportKindOf("he grabbed us drinks before we sat down")).toBe("other");
    expect(reportKindOf("she grabbed coffee for us, lovely date")).toBe("other");
    expect(reportKindOf("he grabbed her coffee for her, sweet of him")).toBe("other");
    expect(checkInReport("he grabbed her coffee for her, sweet of him")).toBeUndefined();
    expect(reportKindOf("she grabbed his bag for him")).toBe("other");
    expect(reportKindOf("he grabbed my coat from the chair")).toBe("other");
    expect(reportKindOf("they grabbed their drinks and sat down")).toBe("other");
    expect(reportKindOf("he forced a smile but was kind")).toBe("other");
    expect(reportKindOf("we watched a violent movie, great night")).toBe("other");
  });

  it("still reads person-directed grabbed/forced/violent as unsafe", () => {
    expect(reportKindOf("he grabbed my arm and would not let go")).toBe("unsafe");
    expect(reportKindOf("he grabbed me")).toBe("unsafe");
    expect(reportKindOf("he grabbed us")).toBe("unsafe");
    expect(reportKindOf("he grabbed us both")).toBe("unsafe");
    expect(reportKindOf("he grabbed him")).toBe("unsafe");
    expect(reportKindOf("she grabbed them")).toBe("unsafe");
    expect(reportKindOf("he grabbed her")).toBe("unsafe");
    expect(reportKindOf("he grabbed her arm")).toBe("unsafe");
    expect(reportKindOf("he grabbed her by the wrist")).toBe("unsafe");
    expect(reportKindOf("she grabbed his shoulder")).toBe("unsafe");
    expect(reportKindOf("he grabbed my hand and pulled")).toBe("unsafe");
    expect(reportKindOf("he forced me to stay")).toBe("unsafe");
    expect(reportKindOf("he was violent")).toBe("unsafe");
    expect(reportKindOf("he got violent with me")).toBe("unsafe");
  });
});
