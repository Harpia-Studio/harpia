import {
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
  type PendingUserInputQuestion,
} from "@harpia/client-runtime/state/pending-user-input";

export interface PendingUserInputStepState<Q extends PendingUserInputQuestion> {
  readonly activeIndex: number;
  readonly activeQuestion: Q | null;
  readonly answeredFlags: ReadonlyArray<boolean>;
  readonly isActiveAnswered: boolean;
  /** True when the active question will not block submit (answered, or optional without blocked attachments). */
  readonly isActiveSatisfied: boolean;
  readonly isLastQuestion: boolean;
  readonly firstUnansweredIndex: number | null;
}

/**
 * Single-choice options advance immediately only when more questions remain.
 * Multi-select questions, single-question prompts, and the final question always
 * wait for an explicit Next or Submit tap.
 */
export function shouldAutoAdvancePendingUserInputOption(input: {
  readonly questionCount: number;
  readonly activeIndex: number;
  readonly multiSelect: boolean;
}): boolean {
  if (input.questionCount <= 1) return false;
  if (input.multiSelect) return false;
  return input.activeIndex >= 0 && input.activeIndex < input.questionCount - 1;
}

function questionBlocksSubmit(
  question: PendingUserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  answered: boolean,
): boolean {
  if (answered) return false;
  return question.required !== false || draft?.attachmentsBlocked === true;
}

export function derivePendingUserInputStepState<Q extends PendingUserInputQuestion>(
  questions: ReadonlyArray<Q>,
  drafts: Record<string, PendingUserInputDraftAnswer>,
  requestedIndex: number,
): PendingUserInputStepState<Q> {
  if (questions.length === 0) {
    return {
      activeIndex: 0,
      activeQuestion: null,
      answeredFlags: [],
      isActiveAnswered: false,
      isActiveSatisfied: true,
      isLastQuestion: true,
      firstUnansweredIndex: null,
    };
  }

  const activeIndex = Math.max(0, Math.min(requestedIndex, questions.length - 1));
  const answeredFlags = questions.map(
    (question) => resolvePendingUserInputAnswer(question, drafts[question.id]) !== null,
  );
  const blockingFlags = questions.map((question, index) =>
    questionBlocksSubmit(question, drafts[question.id], answeredFlags[index] === true),
  );
  const firstUnansweredIndex = blockingFlags.findIndex((blocks) => blocks);

  return {
    activeIndex,
    activeQuestion: questions[activeIndex] ?? null,
    answeredFlags,
    isActiveAnswered: answeredFlags[activeIndex] === true,
    isActiveSatisfied: blockingFlags[activeIndex] !== true,
    isLastQuestion: activeIndex >= questions.length - 1,
    firstUnansweredIndex: firstUnansweredIndex < 0 ? null : firstUnansweredIndex,
  };
}
