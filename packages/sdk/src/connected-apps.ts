import type { D1Like } from "./d1.ts";
import type { AccountDeletionGuard } from "./account-deletion.ts";

type Statements = ReturnType<AccountDeletionGuard["statements"]>;

/**
 * Story 14.10: what core-auth asks the brick that connects apps to a user's account (capability `connected-apps`), so that
 * ending sessions also ends the access those sessions gave away. The statements run in core-auth's own batch.
 */
export interface ConnectedAppsEnder {
  /** Ends every connection the user approved, but for those approved in the session `exceptSessionId`. */
  allButStatements(db: D1Like, userId: string, exceptSessionId: string): Statements;
  /** Ends the connections the user approved in one session. */
  sessionStatements(db: D1Like, userId: string, sessionId: string): Statements;
}
