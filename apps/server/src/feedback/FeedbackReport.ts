import { AgentFeedbackKind, AgentFeedbackTrace } from "@harpia/contracts";
import { resolveHarpiaMcpToolId } from "@harpia/shared/harpiaMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({
    description: "Harpia tool name, `harpia` command, or `general`.",
  }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

/** What `harpia_feedback` answers: the report, with only the size of what its trace attached. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `harpia_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in Harpia under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `harpia feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `harpia feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "harpia feedback cli";

/** Listed `harpia` command paths a report may name. */
const HARPIA_CLI_COMMANDS: ReadonlyArray<string> = [
  "harpia",
  "harpia help",
  "harpia serve",
  "harpia app",
  "harpia pair",
  "harpia auth",
  "harpia auth connect-device",
  "harpia auth connect-device approve",
  "harpia auth connect-device list",
  "harpia auth connect-device revoke",
  "harpia auth pairing",
  "harpia auth pairing create",
  "harpia auth pairing list",
  "harpia auth pairing revoke",
  "harpia auth session",
  "harpia auth session issue",
  "harpia auth session list",
  "harpia auth session revoke",
  "harpia environment",
  "harpia environment name",
  "harpia environment link",
  "harpia environment list",
  "harpia environment unlink",
  "harpia browser",
  "harpia browser setup",
  "harpia project",
  "harpia project add",
  "harpia project remove",
  "harpia project rename",
  "harpia thread",
  "harpia thread list",
  "harpia thread start",
  "harpia thread send",
  "harpia thread show",
  "harpia thread configure",
  "harpia feedback",
  "harpia feedback list",
  "harpia workflow",
  "harpia workflow start",
  "harpia workflow list",
  "harpia workflow show",
  "harpia workflow resume",
  "harpia workflow cancel",
  "harpia workflow signal",
  "harpia workflow withdraw",
  "harpia workflow questions",
  "harpia workflow hooks",
  "harpia workflow store",
  "harpia workflow store list",
  "harpia workflow store set",
  "harpia workflow store delete",
  "harpia up",
  "harpia status",
  "harpia service",
  "harpia service install",
  "harpia service restart",
  "harpia service uninstall",
  "harpia service status",
  "harpia service protect",
  "harpia update",
  "harpia install",
  "harpia uninstall",
  "harpia theme",
  "harpia theme set",
  "harpia theme clear",
  "harpia theme show",
  "harpia trace",
  "harpia trace summary",
  "harpia doctor",
  "harpia policy",
  "harpia policy show",
  "harpia policy check",
  "harpia policy templates",
  "harpia policy settings",
  "harpia triage",
  "harpia connect",
  "harpia connect link",
  "harpia connect login",
  "harpia connect logout",
  "harpia connect publish",
  "harpia connect request",
  "harpia connect request status",
  "harpia connect request cancel",
  "harpia connect status",
  "harpia connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `harpia-direct` for Harpia tools it keeps out of Code Mode.
const HARPIA_PREFIX = /^(?:mcp[-_]{1,2})?harpia[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered Harpia tool however a provider prefixed it, else undefined. */
export const resolveHarpiaToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveHarpiaMcpToolId(name) ?? name.replace(HARPIA_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `harpia-<thread>_`, underscores and all: the longest name wins.
  if (!/^harpia-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a Harpia tool, a `harpia` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (HARPIA_CLI_COMMANDS.includes(subject)) return subject;
  return resolveHarpiaToolName(subject, toolNames) ?? "general";
};
