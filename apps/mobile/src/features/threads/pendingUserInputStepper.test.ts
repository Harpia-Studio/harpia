import { describe, expect, it } from "vite-plus/test";
import type { PendingUserInputQuestion } from "@harpia/client-runtime/state/pending-user-input";

import {
  derivePendingUserInputStepState,
  shouldAutoAdvancePendingUserInputOption,
} from "./pendingUserInputStepper";

const singleChoiceQuestion = (id: string, required = true): PendingUserInputQuestion => ({
  id,
  required,
  multiSelect: false,
  options: [
    { label: "Option A", value: "a" },
    { label: "Option B", value: "b" },
  ],
});

const multiChoiceQuestion = (id: string): PendingUserInputQuestion => ({
  id,
  required: true,
  multiSelect: true,
  options: [
    { label: "Choice 1", value: "1" },
    { label: "Choice 2", value: "2" },
  ],
});

describe("shouldAutoAdvancePendingUserInputOption", () => {
  it("never auto-advances a single-question prompt", () => {
    expect(
      shouldAutoAdvancePendingUserInputOption({
        questionCount: 1,
        activeIndex: 0,
        multiSelect: false,
      }),
    ).toBe(false);
  });

  it("auto-advances single-choice questions before the final step", () => {
    expect(
      shouldAutoAdvancePendingUserInputOption({
        questionCount: 3,
        activeIndex: 0,
        multiSelect: false,
      }),
    ).toBe(true);
    expect(
      shouldAutoAdvancePendingUserInputOption({
        questionCount: 3,
        activeIndex: 1,
        multiSelect: false,
      }),
    ).toBe(true);
  });

  it("never auto-advances on the final question so submit stays explicit", () => {
    expect(
      shouldAutoAdvancePendingUserInputOption({
        questionCount: 3,
        activeIndex: 2,
        multiSelect: false,
      }),
    ).toBe(false);
  });

  it("never auto-advances multi-select questions", () => {
    expect(
      shouldAutoAdvancePendingUserInputOption({
        questionCount: 3,
        activeIndex: 0,
        multiSelect: true,
      }),
    ).toBe(false);
  });
});

describe("derivePendingUserInputStepState", () => {
  it("tracks answered flags, clamps bounds, and locates the first unanswered required question", () => {
    const questions = [
      singleChoiceQuestion("q1"),
      multiChoiceQuestion("q2"),
      singleChoiceQuestion("q3", false),
      singleChoiceQuestion("q4"),
    ];

    const state = derivePendingUserInputStepState(
      questions,
      {
        q1: { selectedOptionValues: ["a"] },
        q4: { selectedOptionValues: ["b"] },
      },
      99,
    );

    expect(state.activeIndex).toBe(3);
    expect(state.activeQuestion?.id).toBe("q4");
    expect(state.answeredFlags).toEqual([true, false, false, true]);
    expect(state.isActiveAnswered).toBe(true);
    expect(state.isActiveSatisfied).toBe(true);
    expect(state.isLastQuestion).toBe(true);
    expect(state.firstUnansweredIndex).toBe(1);
  });

  it("treats an unselected optional final question as satisfied so jump CTA reaches earlier required steps", () => {
    const questions = [singleChoiceQuestion("q1", true), singleChoiceQuestion("q2", false)];
    const state = derivePendingUserInputStepState(questions, {}, 1);
    expect(state.isActiveAnswered).toBe(false);
    expect(state.isActiveSatisfied).toBe(true);
    expect(state.firstUnansweredIndex).toBe(0);
  });

  it("flags an optional question whose attachments are blocked as blocking submit", () => {
    const questions = [singleChoiceQuestion("q1", false), singleChoiceQuestion("q2", true)];
    const state = derivePendingUserInputStepState(
      questions,
      {
        q1: { attachmentsBlocked: true },
        q2: { selectedOptionValues: ["a"] },
      },
      1,
    );
    expect(state.firstUnansweredIndex).toBe(0);
  });

  it("ignores unblocked optional questions when locating unanswered steps", () => {
    const questions = [singleChoiceQuestion("q1", false), singleChoiceQuestion("q2", true)];
    const state = derivePendingUserInputStepState(
      questions,
      { q2: { selectedOptionValues: ["a"] } },
      1,
    );
    expect(state.firstUnansweredIndex).toBeNull();
  });
});
