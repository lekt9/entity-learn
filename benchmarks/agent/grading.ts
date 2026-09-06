// LongMemEval prompt wording from evaluate_qa.py at
// xiaowu0162/LongMemEval@9e0b455f4ef0e2ab8f2e582289761153549043fc.
// Copyright (c) 2024 Di Wu, MIT: see NOTICE.md.
// Attribution and protocol differences: docs/agent-benchmarks.md.
import type { RunConfig } from "./model.ts";

/** Explicit non-reference settings for reasoning judges; never silently relabel a custom score. */
export function gradingProfile(config: RunConfig, dataset: string) {
  if (dataset === "personamem-v2-text-32k") return { method: "deterministic-mcq" as const, model: null };
  if (dataset !== "longmemeval-s") throw new Error("Unsupported grading dataset");
  const judge = config.judge;
  if (!judge || judge.maxCallsPerTurn !== 1 || judge.temperature !== 0 || judge.maxOutputTokens < 10) {
    throw new Error("LongMemEval requires a judge: one call, temperature 0, at least 10 output tokens");
  }
  const profile = config.judgeProfile ?? "reference";
  if (profile === "reference" && (judge.model !== "gpt-4o-2024-08-06" || judge.maxOutputTokens !== 10)) {
    throw new Error("Reference judge settings require gpt-4o-2024-08-06 and 10 output tokens; explicitly choose judgeProfile: custom for another model or reasoning budget");
  }
  return { method: "longmemeval-rubric" as const, profile, model: judge.model, maxOutputTokens: judge.maxOutputTokens,
    referenceSettings: profile === "reference" };
}

export interface GradeInput { category: string; abstention: boolean; judgeQuestion?: string; question: string; reference: string }
const ordinary = "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no.";
export function judgePrompt(input: GradeInput, response: string): string {
  const question = input.judgeQuestion ?? input.question;
  if (input.abstention) return "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: " + question + "\n\nExplanation: " + input.reference + "\n\nModel Response: " + response + "\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.";
  let instruction: string;
  if (["single-session-user", "single-session-assistant", "multi-session"].includes(input.category)) instruction = ordinary + " ";
  else if (input.category === "temporal-reasoning") instruction = ordinary + " In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. ";
  else if (input.category === "knowledge-update") instruction = "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.";
  else if (input.category === "single-session-preference") return "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: " + question + "\n\nRubric: " + input.reference + "\n\nModel Response: " + response + "\n\nIs the model response correct? Answer yes or no only.";
  else throw new Error("Unknown LongMemEval grading category");
  return instruction + "\n\nQuestion: " + question + "\n\nCorrect Answer: " + input.reference + "\n\nModel Response: " + response + "\n\nIs the model response correct? Answer yes or no only.";
}
export const judgeLabel = (text: string): boolean | null => /^yes[.!]?$/i.test(text.trim()) ? true : /^no[.!]?$/i.test(text.trim()) ? false : null;
export const choiceLabel = (text: string): string | null => /^\(?([A-D])\)?[.!]?$/i.exec(text.trim())?.[1]?.toUpperCase() ?? null;
