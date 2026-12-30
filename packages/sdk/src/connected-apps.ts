import type { D1Like } from "./d1.ts";
import type { AccountDeletionGuard } from "./account-deletion.ts";

type Statements = ReturnType<AccountDeletionGuard["statements"]>;

/**
 * Story 14.10: what core-auth asks the brick that connects apps to a user's account (capability `connected-apps`), so that
 * ending sessions also ends the access those sessions gave away. The statements run in core-auth's own batch.
 */
export interface ConnectedAppsEnder {
  /**
   * Ends every connection the user approved, but for those approved in the session `exceptSessionId`. With `onlyIf` (an SQL
   * condition and its values), only when that holds: in a batch whose first write may be refused, the rest must do nothing.
   */
  allButStatements(db: D1Like, userId: string, exceptSessionId: string, onlyIf?: { sql: string; values: unknown[] }): Statements;
  /** Ends the connections the user approved in one session. */
  sessionStatements(db: D1Like, userId: string, sessionId: string): Statements;
}
