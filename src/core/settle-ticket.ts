/**
 * Decides where a ticket ends up after a reusable-workflow delivery, from the
 * GitHub Actions results of the earlier jobs, and renders the comment a blocked
 * ticket gets.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import { explainEngineerFailure, parseEngineerFailureKind, type EngineerFailureKind } from "./engineer-failure.ts";
import { renderBlockedNotice } from "./implement-handover.ts";
import type { LabelVocabulary } from "./issue-tracker.ts";
import { isRecord } from "./primitives.ts";

const JOB_RESULTS = ["success", "failure", "cancelled", "skipped"] as const;
type JobResult = (typeof JOB_RESULTS)[number];

interface SettleJob {
  readonly result: JobResult;
  readonly outputs: Readonly<Record<string, unknown>>;
}

/** Job ID to result and outputs, as GitHub's `toJSON(needs)` gives them. */
export interface SettleJobs {
  readonly planClaim: SettleJob;
  readonly engineers: ReadonlyMap<string, SettleJob>;
  readonly publish: SettleJob;
  readonly report: SettleJob;
  /** Saves the fix budget of a stack drain. Absent before that job ran, and skipped in every other delivery. */
  readonly record?: SettleJob;
}

export type SettleJobsParseResult =
  | { readonly ok: true; readonly jobs: SettleJobs }
  | { readonly ok: false; readonly reason: string };

/** Parses the `needs` context of the Settle Ticket job. Anything it does not recognise is refused. */
export const parseSettleJobs = (text: string): SettleJobsParseResult => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the job results are not valid JSON" };
  }
  if (!isRecord(raw)) return { ok: false, reason: "the job results must be a JSON object" };
  const jobs = new Map<string, SettleJob>();
  for (const [id, job] of Object.entries(raw)) {
    const result = isRecord(job) ? JOB_RESULTS.find((known) => known === job.result) : undefined;
    if (!isRecord(job) || result === undefined) return { ok: false, reason: `job "${id}" has no recognised result` };
    jobs.set(id, { result, outputs: isRecord(job.outputs) ? job.outputs : {} });
  }
  const planClaim = jobs.get("plan-claim");
  const publish = jobs.get("publish");
  const report = jobs.get("report");
  if (planClaim === undefined || publish === undefined || report === undefined) {
    return { ok: false, reason: "the job results must include plan-claim, publish, and report" };
  }
  const engineers = new Map([...jobs].filter(([id]) => id.startsWith("engineer-")));
  const record = jobs.get("stack-record");
  return { ok: true, jobs: { planClaim, engineers, publish, report, ...(record === undefined ? {} : { record }) } };
};

export interface BlockedSettlement {
  readonly stage: "blocked";
  readonly stoppedAt: "Plan & Claim" | "Engineer" | "Publish" | "Report" | "Save Fix Budget";
  readonly reason: "failed" | "cancelled" | "not-approved";
  /** Jobs that failed. Empty after a cancel, because GitHub marks every waiting job as cancelled too. */
  readonly jobs: readonly string[];
  readonly prUrl?: string;
  /** Why the Engineer job failed, when it reported a cause from the closed list. */
  readonly failureKind?: EngineerFailureKind;
  /** Set when a stack drain could not save this run's fix budget. */
  readonly budgetUnsaved?: true;
}

export type TicketSettlement = { readonly stage: "awaiting-human"; readonly prUrl?: string } | BlockedSettlement;

const PULL_REQUEST_URL = /^https:\/\/[A-Za-z0-9./_-]+\/pull\/\d+$/;

/**
 * A ticket waits for a human only once its pull request is published and the
 * independent review check is reported. Every other ending blocks it, including
 * an Engineer run that finished without an approval and so failed no job.
 */
export const decideSettlement = (jobs: SettleJobs): TicketSettlement => {
  const settlement = settleDelivery(jobs);
  const { record } = jobs;
  if (record === undefined || record.result === "success" || record.result === "skipped") return settlement;
  // Releasing the ticket now would let the next run answer the same work again with a fresh budget.
  return settlement.stage === "blocked"
    ? { ...settlement, budgetUnsaved: true }
    : {
        stage: "blocked",
        stoppedAt: "Save Fix Budget",
        reason: record.result === "cancelled" ? "cancelled" : "failed",
        jobs: record.result === "cancelled" ? [] : ["stack-record"],
        ...(settlement.prUrl === undefined ? {} : { prUrl: settlement.prUrl }),
        budgetUnsaved: true,
      };
};

const settleDelivery = (jobs: SettleJobs): TicketSettlement => {
  const { planClaim, engineers, publish, report } = jobs;
  const url = publish.outputs.pr_url;
  const pr = typeof url === "string" && PULL_REQUEST_URL.test(url) ? { prUrl: url } : {};
  const published = publish.result === "success" && publish.outputs.published === "true";
  if (published && report.result === "success") return { stage: "awaiting-human", ...pr };

  const stoppedBy = (stoppedAt: BlockedSettlement["stoppedAt"], job: string, result: JobResult): BlockedSettlement => ({
    stage: "blocked",
    stoppedAt,
    reason: result === "cancelled" ? "cancelled" : "failed",
    jobs: result === "cancelled" ? [] : [job],
    ...pr,
  });
  if (published) return stoppedBy("Report", "report", report.result);
  if (planClaim.result !== "success") return stoppedBy("Plan & Claim", "plan-claim", planClaim.result);

  const failed = [...engineers].filter(([, job]) => job.result === "failure");
  if (failed.length > 0) {
    // One explanation covers every job named, so it is given only when they all report the same cause.
    const kinds = new Set(failed.map(([, job]) => parseEngineerFailureKind(job.outputs.failure_kind)));
    const [failureKind] = kinds;
    return {
      stage: "blocked",
      stoppedAt: "Engineer",
      reason: "failed",
      jobs: failed.map(([id]) => id),
      ...(kinds.size > 1 || failureKind === undefined ? {} : { failureKind }),
    };
  }
  if ([...engineers.values()].some((job) => job.result === "cancelled")) {
    return { stage: "blocked", stoppedAt: "Engineer", reason: "cancelled", jobs: [] };
  }
  // Publish runs whenever Engineer approved the change, so a skipped Publish means it did not.
  if (publish.result === "skipped") return { stage: "blocked", stoppedAt: "Engineer", reason: "not-approved", jobs: [] };
  return stoppedBy("Publish", "publish", publish.result);
};

/** Jobs that never fix anything: the other roles of a provider-separated delivery. */
const NEVER_FIXES = /^engineer-(?:implement|review|rereview|pr-writer)-/;

/**
 * Fix cycles this delivery started, or null when a job that succeeded did not
 * say. Every job that can fix reports its count just before each fix, so one
 * that failed or was cancelled without a report never started any.
 */
export const fixCyclesStarted = ({ engineers }: SettleJobs): number | null => {
  let started = 0;
  for (const [id, { result, outputs }] of engineers) {
    if (result === "skipped" || NEVER_FIXES.test(id)) continue;
    const count = outputs.fix_cycles_run;
    if (typeof count === "string" && /^\d{1,3}$/.test(count)) started += Number(count);
    else if (result === "success") return null;
  }
  return started;
};

export interface SettleHandoverOptions {
  readonly displayId: string;
  readonly labels: LabelVocabulary;
  readonly secrets: readonly string[];
  /** The ticket's working branch, when Plan & Claim reported it. */
  readonly branch?: string;
  readonly runUrl?: string;
  /** Set when applying the blocked label failed, asking a human to update it manually. */
  readonly labelError?: string;
}

const whyItStopped = ({ stoppedAt, reason, jobs, prUrl }: BlockedSettlement): string => {
  if (reason === "not-approved") {
    return "The **Engineer** stage finished, but the independent review did not approve the change. Nothing was published.";
  }
  const how = reason === "cancelled" ? "was cancelled" : "failed";
  const names = jobs.length === 0 ? "" : ` (${jobs.map((job) => `\`${job}\``).join(", ")})`;
  const stopped = `The **${stoppedAt}** stage ${how}${names}.`;
  if (stoppedAt === "Save Fix Budget") {
    return `${stopped} The pull request${prUrl === undefined ? "" : ` ${prUrl}`} is published and reviewed, but the runner could not save how many fixes this ticket has used.`;
  }
  if (stoppedAt === "Report") {
    return `${stopped} The pull request${prUrl === undefined ? "" : ` ${prUrl}`} is published, but it has no independent review check yet.`;
  }
  if (prUrl !== undefined) return `${stopped} The pull request ${prUrl} was already open by then.`;
  if (stoppedAt === "Publish") return `${stopped} The change was approved, but its pull request may not exist yet.`;
  return `${stopped} Nothing was published.`;
};

const whatToDoNext = ({ stoppedAt, reason }: BlockedSettlement, labels: LabelVocabulary, branch?: string): string[] => {
  const handBack = `remove \`${labels.blocked}\` from this ticket. The next delivery then starts it again`;
  // Plan & Claim's own re-run would skip the ticket, because it is blocked now.
  if (reason === "not-approved" || stoppedAt === "Plan & Claim") {
    const look = reason === "not-approved" ? "Read the review in the run below and clarify the ticket if it needs it." : "Open the run below and correct the cause.";
    return [`${look} To hand the ticket back, ${handBack}.`];
  }
  const rerun =
    "Open the run below, correct the cause, and choose **Re-run failed jobs**. Do it within a day, because the run's files are deleted after that.";
  const onSuccess = `If the re-run succeeds, this ticket moves to \`${labels.awaitingHuman}\` by itself.`;
  if (stoppedAt === "Report" || stoppedAt === "Save Fix Budget") return [`${rerun} ${onSuccess}`];
  if (stoppedAt === "Publish") {
    const pushed = branch === undefined ? "the ticket's branch" : `\`${branch}\``;
    return [`${rerun} ${onSuccess}`, "", `To start over instead, delete ${pushed} and its pull request if they exist, then ${handBack}.`];
  }
  return [`${rerun} ${onSuccess}`, "", `To start over instead, ${handBack}.`];
};

/** Renders the Markdown comment for a ticket that a workflow delivery left blocked. */
export const renderSettleHandover = (settlement: BlockedSettlement, options: SettleHandoverOptions): string => {
  const { displayId, labels, secrets, branch, runUrl, labelError } = options;
  const lines = [
    `## Delivery handover: ${displayId} is blocked`,
    "",
    ...renderBlockedNotice(labels, secrets, labelError),
    "",
    "### Why it stopped",
    "",
    whyItStopped(settlement),
    ...(settlement.failureKind === undefined ? [] : ["", explainEngineerFailure(settlement.failureKind)]),
    "",
    "### What to do next",
    "",
    ...whatToDoNext(settlement, labels, branch),
    ...(settlement.budgetUnsaved === true && settlement.stoppedAt !== "Save Fix Budget"
      ? ["", "This run's fix budget was not saved either. Choose **Re-run failed jobs** in the run before you hand the ticket back, or the ticket gets its fixes again."]
      : []),
    ...(runUrl === undefined ? [] : ["", `Run: ${runUrl}`]),
  ];
  return `${lines.join("\n")}\n`;
};
