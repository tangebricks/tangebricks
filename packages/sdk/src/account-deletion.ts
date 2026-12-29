import type { D1Like } from "./d1.ts";

/**
 * The `account-deletion-guard` capability (story 14.7): what a brick that ties data to users has to say when a user
 * deletes their account. The identity brick takes it as an option and never imports the provider.
 */
export interface AccountDeletionGuard {
  /** Why this user's account may not be deleted now, or null. The code and message go to the user. */
  refusal(db: D1Like, userId: string): Promise<{ code: string; message: string } | null>;
  /**
   * Statements the identity brick runs before it deletes the user, in the same batch. They remove the user's rows, and
   * fail (which undoes the batch) when `refusal` has become true since it was asked.
   */
  statements(db: D1Like, userId: string): ReturnType<D1Like["prepare"]>[];
}
