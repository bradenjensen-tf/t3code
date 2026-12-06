import { describe, expect, it } from "vite-plus/test";

import { EMPTY_FILTER_FORM, EMPTY_HOLD_FORM, holdSpec, searchFilters } from "./teamRelay.logic";

describe("searchFilters", () => {
  it("sends only what was filled in, with whole UTC days", () => {
    expect(searchFilters(EMPTY_FILTER_FORM)).toEqual({});
    expect(
      searchFilters({
        custodians: ["p1"],
        channels: "c1, c2\nc1",
        from: "2026-12-01",
        to: "2026-12-02",
        kinds: "9 1",
        text: "  invoice ",
      }),
    ).toEqual({
      custodians: ["p1"],
      channels: ["c1", "c2"],
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-02T23:59:59.999Z",
      kinds: [9, 1],
      text: "invoice",
    });
  });

  it("refuses kinds that aren't event kinds", () => {
    expect(searchFilters({ ...EMPTY_FILTER_FORM, kinds: "9, x" })).toBeNull();
    expect(searchFilters({ ...EMPTY_FILTER_FORM, kinds: "70000" })).toBeNull();
  });
});

describe("holdSpec", () => {
  it("needs a case id and leaves blank fields out", () => {
    expect(holdSpec({ ...EMPTY_HOLD_FORM, name: "x" })).toBeNull();
    expect(
      holdSpec({ ...EMPTY_HOLD_FORM, caseId: " C-1 ", custodians: ["p1"], to: "2027-01-31" }),
    ).toEqual({
      caseId: "C-1",
      custodians: ["p1"],
      to: "2027-01-31T23:59:59.999Z",
    });
  });
});
