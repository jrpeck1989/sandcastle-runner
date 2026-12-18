import { describe, expect, it } from "vitest";
import { parseTicketConstraints } from "../src/core/ticket-constraints.ts";

describe("parseTicketConstraints", () => {
  it("extracts sorted Requires merge ticket IDs and ignores code fences and HTML comments", () => {
    const body = [
      "## Summary",
      "Some description.",
      "",
      "```markdown",
      "## Factory constraints",
      "- Requires merge: #99",
      "```",
      "",
      "## Factory constraints",
      "<!-- ignore this comment -->",
      "- Requires merge: #20, #4",
      "* Requires merge: PROJ-12",
      "",
      "## Acceptance criteria",
      "- Works cleanly",
    ].join("\n");

    expect(parseTicketConstraints(body)).toEqual({
      requiresMerge: ["4", "20", "PROJ-12"],
      errors: [],
    });
  });

  it("reports unrecognised lines and duplicate sections as errors", () => {
    const body = [
      "## Factory constraints",
      "- Requires merge: #7",
      "- Do something custom",
      "",
      "## Factory constraints",
      "- Requires merge: #8",
    ].join("\n");

    const parsed = parseTicketConstraints(body);
    expect(parsed.requiresMerge).toEqual(["7", "8"]);
    expect(parsed.errors).toEqual([
      'unrecognised constraint "- Do something custom"; use "- Requires merge: #<ticket>"',
      "more than one Factory constraints section",
    ]);
  });

  it("returns empty constraints when no section is present", () => {
    expect(parseTicketConstraints("Plain issue body")).toEqual({
      requiresMerge: [],
      errors: [],
    });
  });
});
