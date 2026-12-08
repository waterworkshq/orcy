import type { ReviewRequirementRow } from "../reviewSafety.js";
import {
  createEventWithClient,
  type CreateEventWithClientInput,
  type EventDbClient,
} from "./event-crud.js";

/** The requirement's generation and round identify a submission within a Task.
 * Write the audit row under the reservation that commits its transition.
 */
export function createReviewAttemptEvent(
  db: EventDbClient,
  input: CreateEventWithClientInput,
  requirement: Pick<ReviewRequirementRow, "reviewGeneration" | "reviewRound"> | null,
  habitatId: string | null,
  submittedAt?: string | null,
) {
  return createEventWithClient(db, {
    ...input,
    metadata: {
      ...input.metadata,
      reviewAttempt: {
        generation: requirement?.reviewGeneration,
        round: requirement?.reviewRound,
        habitatId,
        submittedAt,
      },
    },
  });
}
