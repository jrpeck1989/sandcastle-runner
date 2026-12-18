/**
 * Formal human change requests (`CHANGES_REQUESTED` reviews) as fix work.
 *
 * Only a review submitted by a trusted human counts. Ordinary PR comments are
 * never read. Pure core module: GitHub reads go through `ChangeRequestReader`.
 */
import { changeRequests, type PullRequestRecord, type PullReview } from "./pull-evidence.ts";
import { budgetOf, type RepairState } from "./repair-state.ts";
import type { ReviewFinding } from "./review-verdict.ts";

export interface ChangeRequestComment {
  readonly path: string;
  readonly line: number | null;
  readonly body: string;
}

/** The text of one formal review: its summary and the inline comments submitted with it. */
export interface ChangeRequestText {
  readonly body: string;
  readonly comments: readonly ChangeRequestComment[];
}

export interface ChangeRequestReader {
  readChangeRequest(pullNumber: number, reviewId: number): Promise<ChangeRequestText>;
}

/** The oldest standing change request the runner has not answered yet, or null. */
export const nextChangeRequest = (pull: PullRequestRecord, state: RepairState): PullReview | null => {
  const standing = changeRequests(pull);
  if (standing === null) return null;
  return (
    [...standing.current, ...standing.earlier]
      .filter((review) => !budgetOf(state, review.id).addressed)
      .sort((a, b) => a.id - b.id)[0] ?? null
  );
};

const MAX_SUMMARY_CHARS = 300;
const MAX_REQUEST_CHARS = 8_000;

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}…`);

/** Turns each part of a review into one blocking finding with an ID derived from the review ID. */
export const findingsOfChangeRequest = (review: PullReview, text: ChangeRequestText): readonly ReviewFinding[] => {
  const parts = [{ path: "(whole change)", line: null, body: text.body }, ...text.comments].filter((part) => part.body.trim() !== "");
  return parts.map((part, index) => {
    const body = part.body.trim();
    return {
      id: `HR-${review.id}-${index + 1}`,
      axis: "spec",
      severity: "blocking",
      file: part.path,
      line: part.line,
      summary: cut(body.replace(/\s+/g, " "), MAX_SUMMARY_CHARS),
      evidence: `Requested by the human reviewer ${review.author ?? "unknown"} in formal review ${review.id}`,
      suggestedFix: cut(body, MAX_REQUEST_CHARS),
    };
  });
};
