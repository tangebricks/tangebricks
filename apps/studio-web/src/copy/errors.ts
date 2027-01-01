// AD-10: errors keep their wire shape (`{ error: { code, message } }`); what a person reads is mapped here, in one place.
// Each code studio-web can receive gets a plain sentence (what happened), and where there is one, the fix (what to do)
// and the action (the button that does it). An unknown code gets the generic sentence, with the code kept for the
// collapsed "Details". Voice (EXPERIENCE.md Voice and Tone): plain words, no blame, no apology, always say what to do.
//
// test/copy-coverage.node.test.ts reads the codes from studio-api, the deploy package and studio-web's client, and fails
// when one has no entry here.

export interface ErrorCopy {
  /** What happened, in plain words. */
  sentence: string;
  /** What to do about it. */
  fix?: string;
  /** The label of the button that does the fix, when the screen offers one. */
  action?: string;
  /** The server's message names what a person has to know (what was made and where): it is shown instead of `sentence`. */
  tellsMore?: true;
}

const SIGN_IN_AGAIN: ErrorCopy = { sentence: "Your session has ended.", fix: "Sign in again to continue.", action: "Sign in" };
const NO_ACCESS: ErrorCopy = { sentence: "Your account doesn't have access to this.", fix: "Ask an owner or admin of the organization for access." };
const NO_ROLE: ErrorCopy = { sentence: "Your role can't make this change.", fix: "Ask an owner, admin or builder to make it, or to change your role." };
const BAD_REQUEST: ErrorCopy = { sentence: "Studio sent a request the server couldn't read.", fix: "Reload the page and try again." };
const GONE: ErrorCopy = { sentence: "That item no longer exists.", fix: "Reload the page to see the latest state." };
const RETRY: ErrorCopy = { sentence: "The server couldn't finish that just now.", fix: "Try again in a moment." };
const BAD_TOKEN: ErrorCopy = {
  sentence: "That Cloudflare token doesn't work.",
  fix: "Create a new API token in Cloudflare with the listed permissions and paste it.",
};
const AGENT_TOKEN: ErrorCopy = { sentence: "That agent token doesn't work any more.", fix: "Create a new token for the agent and connect it again." };
const STATUS_PAGE: ErrorCopy = { sentence: "The app's status page couldn't be read.", fix: "Check that the app is deployed and try again." };
const SANDBOX_LIMIT: ErrorCopy = { sentence: "The sandbox hit one of its free limits.", fix: "Move the app to your Cloudflare account to lift the limits." };

export const ERROR_COPY: Readonly<Record<string, ErrorCopy>> = {
  // A Studio that is run for others (story 16.7)
  STUDIO_CLOSED: { sentence: "This Studio is closed for a short time while its operators work on it.", fix: "Your work is kept. Try again later." },
  STUDIO_NOT_CLOSED: { sentence: "Studio has to be closed for this, and it is open.", fix: "Set PX_STUDIO_CLOSED first, as docs/bad-days.md says." },
  INVALID_RESTORE_REQUEST: { sentence: "Studio couldn't read that request.", fix: "Send it as docs/bad-days.md shows it." },
  END_ACCESS_NOT_CONFIRMED: {
    sentence: "Nobody was signed out, because the request did not confirm it.",
    fix: "Send the confirmation that docs/bad-days.md shows.",
  },
  ACCESS_LIST_NOT_FITTING: {
    sentence: "That access list does not belong to this restore, so nothing was done.",
    fix: "Undo the restore, take a new list, and go back again, as docs/bad-days.md says.",
  },
  ACCESS_LIST_DOUBTFUL: {
    sentence: "That access list would take access away from most people, so nothing was done.",
    fix: "Check whether the list was taken from a damaged database, as docs/bad-days.md says.",
  },
  SIGN_UPS_STOPPED: { sentence: "New accounts are stopped in this Studio for now.", fix: "If you have an account, sign in. If not, try again later." },
  ADDRESS_NOT_ACCEPTED: {
    sentence: "This Studio takes no new account with this address.",
    fix: "Ask the people who run this Studio.",
  },
  ACCOUNT_SUSPENDED: {
    sentence: "Your account is suspended by the people who run this Studio.",
    fix: "Nothing was deleted. Reload the page to see how to ask about it.",
  },
  ORGANIZATION_SUSPENDED: {
    sentence: "This organization is suspended by the people who run this Studio.",
    fix: "Nothing was deleted. Your other organizations still work.",
  },
  OPERATOR_NOT_SUSPENDED: { sentence: "An operator cannot be suspended.", fix: "Take the person out of PX_PLATFORM_OPERATORS first." },
  INVALID_SUSPENSION: { sentence: "That suspension could not be read.", fix: "Name one person or one organization, and give a reason." },
  DEPLOY_SUSPENDED: {
    sentence: "The person or the organization was suspended while this deployed.",
    fix: "Nothing was uploaded. Try again when the suspension is over.",
  },
  SANDBOX_STOPPED: { sentence: "This preview is stopped by the people who run this Studio.", fix: "Try again later." },
  DEPLOYS_STOPPED: {
    sentence: "New sandboxes and deploys are stopped in this Studio for now.",
    fix: "Apps that are already running keep running. Try again later.",
  },
  // The server's message says which limit, how many, and what the person can do.
  USAGE_LIMIT_REACHED: { sentence: "You reached one of this Studio's limits.", tellsMore: true },
  BOT_CHECK_FAILED: { sentence: "The bot check did not pass.", fix: "Do it again and try once more." },
  SIGN_UP_PASSWORD_LENGTH: { sentence: "The password is too short or too long.", fix: "Choose one of 8 to 128 characters. Your code still works." },
  SIGN_UP_CODE_WRONG: { sentence: "That code is wrong or no longer works.", fix: "Check it, or ask for a new one." },
  ON_THE_WAITING_LIST: {
    sentence: "This Studio is open to invited people, and you are on the waiting list.",
    fix: "Sign in again when you have an invitation.",
  },
  EMAIL_NOT_VERIFIED: { sentence: "Your email address is not confirmed yet.", fix: "Reload the page and confirm it with the code we send you." },
  TERMS_NOT_ACCEPTED: { sentence: "You haven't accepted the terms of this Studio yet.", fix: "Reload the page to read and accept them." },
  TERMS_CHANGED: { sentence: "The terms have changed meanwhile.", fix: "Reload the page and read the new ones." },
  TERMS_NOT_SET_UP: {
    sentence: "This Studio takes no new accounts now: its terms or its privacy policy are not set up right.",
    fix: "Ask the people who run it to correct that.",
  },
  INVALID_TERMS_REQUEST: BAD_REQUEST,
  SIGN_UP_EMAIL_NOT_SET: { sentence: "This Studio can't send email yet, so it can't confirm addresses.", fix: "Ask the people who run it to set that up." },
  INVALID_SIGN_UP_REQUEST: BAD_REQUEST,
  INVALID_PASSWORD_REQUEST: BAD_REQUEST,
  REQUEST_TOO_LARGE: { sentence: "That is more than Studio takes at once.", fix: "Send less, or send it in parts." },
  PASSWORD_EMAIL_NOT_SET: { sentence: "This Studio can't send email, so it can't set a new password.", fix: "Ask the people who run it." },
  PASSWORD_CHANGED: { sentence: "The way you signed in was changed at the same moment.", fix: "Sign in again." },
  // Sign-in and sessions
  UNAUTHORIZED: SIGN_IN_AGAIN,
  MISSING_TOKEN: SIGN_IN_AGAIN,
  INVALID_LOGIN: { sentence: "That email and password don't match an account.", fix: "Check them and try again." },
  INVALID_CREDENTIALS: { sentence: "That email and password don't match an account.", fix: "Check them and try again." },
  INVALID_SIGNUP: { sentence: "The sign-up details aren't complete.", fix: "Fill in an email and a password of at least 8 characters." },
  USER_ALREADY_EXISTS: { sentence: "An account with that email already exists.", fix: "Sign in instead.", action: "Sign in" },
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: { sentence: "An account with that email already exists.", fix: "Sign in, or use another email." },
  INVALID_CALLBACK_URL: { sentence: "The page to return to after signing in isn't valid.", fix: "Sign in again from Studio's own page." },
  BAD_REQUEST: { sentence: "Studio could not use that request.", fix: "Check what you entered and try again." },
  USER_NOT_FOUND: { sentence: "No account has that email.", fix: "Check the email, or create an account." },
  OAUTH_STATE_EXPIRED: { sentence: "The GitHub sign-in took too long.", fix: "Start the sign-in again." },
  OAUTH_STATE_MISMATCH: { sentence: "The GitHub sign-in didn't match this browser.", fix: "Start the sign-in again from this tab." },
  OAUTH_TOKEN_EXCHANGE_FAILED: { sentence: "GitHub didn't confirm the sign-in.", fix: "Start the sign-in again." },
  OAUTH_TOKEN_MISSING: { sentence: "GitHub didn't confirm the sign-in.", fix: "Start the sign-in again." },
  OAUTH_OTHER_PERSON: { sentence: "Someone else started this sign-in.", fix: "Start your own from the Connections page." },
  OAUTH_APP_NOT_CONFIGURED: { sentence: "Studio can't sign in to this app yet.", fix: "Pick another app, or save its key as a secret." },
  OAUTH_CLIENT_MISSING: {
    sentence: "Signing in to this app needs a client id and secret from the app.",
    fix: "An owner or admin can add them under Connect an app, or save a key instead.",
  },
  OAUTH_CLIENT_CHANGED: { sentence: "The app's client was changed after this sign-in began.", fix: "Start the sign-in again from the Connections page." },
  OAUTH_CLIENT_REFUSED: {
    sentence: "The app refused the client id or secret.",
    fix: "An owner or admin can correct them under Connect an app, Change client.",
  },
  OAUTH_CLIENT_UNREADABLE: { sentence: "Studio can't read the app's saved client.", fix: "An owner or admin has to save its client id and secret again." },
  OAUTH_CLIENT_NOT_FOUND: { sentence: "This app has no saved client.", fix: "Load the page again." },
  OAUTH_REDIRECT_URI_INVALID: { sentence: "The sign-in must come back to Studio itself.", fix: "Start the sign-in again from the Connections page." },
  OAUTH_LOCAL_CODE_REFUSED: { sentence: "That sign-in code works only in a test Studio.", fix: "Start the sign-in again and finish it at the app." },

  // Organizations, roles and access
  FORBIDDEN_ORG: NO_ACCESS,
  FORBIDDEN_PROJECT: { sentence: "Your account doesn't have access to this project.", fix: "Pick another project, or ask an owner or admin for access." },
  FORBIDDEN_ROLE: NO_ROLE,
  FORBIDDEN_PLATFORM_OPERATOR: { sentence: "Only the platform operator can do this.", fix: "Ask the person who runs this Studio." },
  FORBIDDEN_TOKEN_CALLER: { sentence: "Agents can't do this.", fix: "Do it yourself here in Studio." },
  FORBIDDEN_AGENT_SECRET_ACCESS: { sentence: "Agents can't read or change secrets.", fix: "Manage secrets yourself in Connections." },
  HUMAN_CONSENT_REQUIRED: { sentence: "This needs a person to confirm it.", fix: "Review and confirm it here in Studio." },
  INSUFFICIENT_SCOPE: { sentence: "The agent's token doesn't allow this.", fix: "Give the agent the scope it needs, or do it yourself in Studio." },
  ORG_NOT_FOUND: { sentence: "That organization doesn't exist or you're no longer in it.", fix: "Pick another organization from the account menu." },
  ORG_SELECTION_REQUIRED: { sentence: "Studio doesn't know which organization to use.", fix: "Pick an organization from the account menu." },
  ORG_SLUG_EXISTS: { sentence: "An organization with that name already exists.", fix: "Choose another name." },
  INVALID_ORG: { sentence: "The organization details aren't valid.", fix: "Use a name of letters, numbers and dashes." },
  INVALID_MEMBER: { sentence: "The member details aren't valid.", fix: "Check the email and the role." },
  MEMBER_NOT_FOUND: { sentence: "That person isn't a member of this organization.", fix: "Reload the members list." },
  INVALID_ROLE: { sentence: "That role doesn't exist.", fix: "Choose owner, admin, builder or viewer." },
  ORG_LAST_OWNER: { sentence: "An organization needs at least one owner.", fix: "Make another member an owner first." },
  MEMBER_CHANGED: { sentence: "Someone changed this member at the same time.", fix: "Reload the members list and try again." },
  INVITE_NOT_FOUND: { sentence: "That invite isn't open any more.", fix: "Ask the person who invited you for a new invite." },
  INVITE_CLOSED: { sentence: "That invite was already answered.", fix: "Reload, and check your organizations in the account menu." },
  INVITE_EXPIRED: { sentence: "That invite expired.", fix: "Ask the person who invited you for a new invite." },
  INVITE_WITHDRAWN: { sentence: "The person who invited you can't add members with that role any more.", fix: "Ask an owner or admin for a new invite." },
  INVITE_CHANGED: { sentence: "This invite changed to another role while you were looking.", fix: "Open it again, check the role, then answer." },
  INVITE_NEEDS_VERIFIED_EMAIL: {
    sentence: "An owner or admin invite needs a verified email, or an account that existed before the invite.",
    fix: "Ask for an invite with a lesser role, or for a new invite once your email is verified.",
  },
  INVALID_INVITE_ANSWER: { sentence: "The answer to the invite was incomplete.", fix: "Reload the page and answer again." },

  // Agent (MCP) tokens
  INVALID_MCP_TOKEN: AGENT_TOKEN,
  REVOKED_MCP_TOKEN: AGENT_TOKEN,
  LEGACY_MCP_TOKEN: { sentence: "That agent token is from an older version.", fix: "Create a new token for the agent and connect it again." },
  INVALID_MCP_TOKEN_REQUEST: { sentence: "The agent token request isn't complete.", fix: "Choose a project and at least one scope." },
  INVALID_MCP_TOKEN_SCOPE: { sentence: "One of the scopes isn't valid.", fix: "Choose from read, edit, deploy and connect." },
  MCP_TOKEN_NOT_FOUND: { sentence: "That agent isn't connected to this organization any more.", fix: "Reload the agents list." },
  MCP_TOKEN_REVOKED: { sentence: "That agent's token is revoked, so its scopes can't change.", fix: "Connect the agent again with the scopes it needs." },
  MCP_TOKEN_CHANGED: {
    sentence: "Someone else changed this agent's scopes just now.",
    fix: "The list shows them as they are now. Check them, then try again.",
  },

  // Projects
  PROJECT_NOT_FOUND: { sentence: "That project doesn't exist or was deleted.", fix: "Pick another project from the project switcher." },
  PROJECT_ALREADY_EXISTS: { sentence: "A project with that name already exists.", fix: "Choose another name." },
  PROJECT_NOT_CREATED: { sentence: "That project hasn't been created yet.", fix: "Create the project first, then try again." },
  PROJECT_PURGE_FAILED: { sentence: "Data from an earlier project with this name couldn't be cleared yet.", fix: "Try again in a moment." },
  PROJECT_STILL_EXISTS: { sentence: "That project still exists, so its data was kept.", fix: "Reload the page." },
  PURGE_FAILED: { sentence: "The project's data couldn't be cleared.", fix: "Try again in a moment." },
  INVALID_PROJECT_SLUG: { sentence: "That project name isn't valid.", fix: "Use lowercase letters, numbers and dashes." },
  PROJECT_SLUG_RESERVED: { sentence: "That project name is reserved.", fix: "Choose another name." },
  WORKFLOW_CHANGED_SINCE_LISTED: {
    sentence: "The workflow changed, so nothing was run.",
    fix: "Look at the steps again, then start the run again.",
  },
  BUILD_TOO_LARGE: { sentence: "The build is too large to save.", fix: "Turn off bricks the app does not use, then build again." },
  PROJECT_NOT_READY: { sentence: "The project still has issues to fix.", fix: "Open Needs attention on Overview and fix each one." },
  UNKNOWN_TEMPLATE: { sentence: "That template doesn't exist any more.", fix: "Pick another template." },
  NOT_CONFIGURED: { sentence: "This part of Studio isn't set up on this server.", fix: "Ask the person who runs this Studio to set it up." },

  // Editing the blueprint
  CONFLICT: { sentence: "Someone else changed the project at the same time.", fix: "Review the latest version, then make your change again." },
  ID_COLLISION: { sentence: "Something with that id already exists.", fix: "Choose another name." },
  EMPTY_OPS: { sentence: "There was nothing to change.", fix: "Make a change, then save." },
  INVALID_OP: { sentence: "That change isn't valid for this project.", fix: "Undo it and try a different change." },
  VALIDATION_FAILED: { sentence: "The change would leave the project broken.", fix: "Fix the issues it lists, then try again." },
  INVALID_REQUEST: BAD_REQUEST,
  INVALID_JSON: BAD_REQUEST,
  BAD_MESSAGE: BAD_REQUEST,
  INVALID_INBOX_EVENT: { sentence: "Studio couldn't send an Inbox update.", fix: "Reload the Inbox to see the latest items." },
  INVALID_AGENT_EVENT: { sentence: "Studio couldn't send an agent update.", fix: "Reload the Agents page to see your agents." },
  REQUEST_FAILED: RETRY,
  GUARD_REFUSED: { sentence: "A safety check stopped this change.", fix: "Read the details, then change the request." },
  NODE_NOT_FOUND: { sentence: "That step no longer exists.", fix: "Reload the workflow." },
  WORKFLOW_NOT_FOUND: { sentence: "That workflow no longer exists.", fix: "Pick another workflow." },
  REVISION_NOT_FOUND: { sentence: "That revision doesn't exist.", fix: "Pick a revision from History." },
  INVALID_REVISION: { sentence: "That revision number isn't valid.", fix: "Pick a revision from History." },
  INVALID_TARGET_REVISION: { sentence: "That revision can't be used here.", fix: "Pick a revision from History." },
  INVALID_BEFORE_REVISION: { sentence: "That revision can't be used here.", fix: "Pick a revision from History." },
  INVALID_DIFF_PARAMS: { sentence: "Those two revisions can't be compared.", fix: "Pick two revisions from History." },
  NOT_FOUND: GONE,

  // Suggested changes and approval requests
  PROPOSAL_NOT_FOUND: { sentence: "That suggested change no longer exists.", fix: "Open the Inbox to see what's waiting." },
  PROPOSAL_ALREADY_REVIEWED: { sentence: "Someone already accepted or rejected this suggested change.", fix: "Open the Inbox to see what's waiting." },
  PROPOSAL_REQUIRED: { sentence: "This change has to go through a suggested change.", fix: "Ask the agent to suggest it, then accept it in the Inbox." },
  APPROVAL_NOT_FOUND: { sentence: "That approval request no longer exists.", fix: "Open the Inbox to see what's waiting." },
  APPROVAL_ALREADY_DECIDED: { sentence: "Someone already approved or rejected this request.", fix: "Open the Inbox to see what's waiting." },
  APPROVAL_EXPIRED: { sentence: "This approval request expired.", fix: "Ask the agent to request it again." },
  APPROVAL_STALE: { sentence: "The project changed since this request was made.", fix: "Ask the agent to request it again." },
  APPROVAL_SESSION_REQUIRED: { sentence: "Only a person signed in to Studio can approve this.", fix: "Approve it yourself in the Inbox." },
  APPROVAL_DECISION_FAILED: RETRY,
  RISKY_NEEDS_DESKTOP: { sentence: "This item is risky, so on the phone you can only reject it.", fix: "Open it on a computer to review it in full." },

  // Deploys, environments and rollback
  DEPLOY_FAILED: { sentence: "The deploy didn't finish.", fix: "Open the deploy details to see which step failed, then deploy again." },
  PROMOTE_FAILED: { sentence: "The promotion didn't finish.", fix: "Try again; nothing changed in the target environment." },
  ROLLBACK_FAILED: { sentence: "The rollback didn't finish.", fix: "Run the dry run again to see what's in the way." },
  DEPLOY_TARGET_NOT_CONNECTED: {
    sentence: "No Cloudflare account is connected for this environment.",
    fix: "Connect your Cloudflare account first.",
    action: "Connect Cloudflare",
  },
  DEPLOY_CLIENT_MISCONFIGURED: {
    sentence: "This server can't reach Cloudflare to deploy.",
    fix: "Ask the person who runs this Studio to check its deploy settings.",
  },
  CLOUDFLARE_UNREACHABLE: { sentence: "Cloudflare didn't answer.", fix: "Try again in a moment." },
  ACCOUNT_ID_REQUIRED: { sentence: "The Cloudflare account id is missing.", fix: "Paste the account id from your Cloudflare dashboard." },
  READINESS_NOT_READY: { sentence: "The project has issues that stop a deploy.", fix: "Fix each one in Needs attention, then deploy." },
  MISSING_REQUIRED_SECRETS: { sentence: "Some secrets the app needs aren't set.", fix: "Add them in Connections, then deploy.", action: "Add secrets" },
  UNBOUND_BRICK_SECRET: { sentence: "A brick needs a secret that isn't set.", fix: "Add the secret in Connections.", action: "Add secret" },
  UNBOUND_CONNECTION: { sentence: "A step uses a connection that isn't set up.", fix: "Set up the connection in Connections." },
  GENERATED_SECRET_BIND_FAILED: { sentence: "Studio couldn't save a generated secret.", fix: "Deploy again; Studio generates it again." },
  PRODUCTION_IDENTITY_STUB_FORBIDDEN: {
    sentence: "Production can't use the test sign-in.",
    fix: "Turn on a real sign-in brick, such as Core auth, before deploying to production.",
  },
  DEPLOY_UNSIGNED_WEBHOOKS_IN_PRODUCTION: {
    sentence: "A webhook in production has no signing secret.",
    fix: "Add its signing secret before deploying to production.",
  },
  DEPLOY_UNSIGNED_WEBHOOKS_ON_PUBLIC_DEPLOY: {
    sentence: "This deploy is public and would accept unsigned webhooks.",
    fix: "Remove PX_WEBHOOK_ALLOW_UNSIGNED from this app's secrets, then deploy again.",
  },
  DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED: { sentence: "This deploy deletes data.", fix: "Read what will be lost and confirm it in the deploy plan." },
  TIMED_JOBS_CONFIRMATION_REQUIRED: {
    sentence: "This would start timed jobs of the app that have not run in this environment so far.",
    fix: "Read what each one does and confirm the list, then deploy again.",
  },
  MIGRATION_DESTRUCTIVE_BLOCKED: {
    sentence: "This deploy would delete data.",
    fix: "Confirm the data loss in the deploy plan, or undo the change that causes it.",
  },
  MIGRATION_EDITED: { sentence: "A database migration that already ran was changed.", fix: "Undo the edit and add a new change instead." },
  UPGRADE_MAJOR_REQUIRES_ACK: { sentence: "A brick upgrade changes how it works.", fix: "Read the upgrade notes and acknowledge them before deploying." },
  BRICK_MAJOR_UNACKNOWLEDGED: { sentence: "A brick upgrade changes how it works.", fix: "Read the upgrade notes and acknowledge them before deploying." },
  BRICK_DOWNGRADE_REFUSED: { sentence: "A brick would go back to an older version.", fix: "Keep the newer version, or roll back the whole deploy instead." },
  UPGRADE_REFUSED: { sentence: "This upgrade can't be applied.", fix: "Read the upgrade notes for what's in the way." },
  UPGRADE_REQUIRED: { sentence: "This needs a newer version of the brick.", fix: "Open Upgrades in the environment menu and upgrade it." },
  SETTINGS_UPGRADE_ERROR: { sentence: "A brick's settings couldn't move to the new version.", fix: "Check the brick's settings, then deploy again." },
  ASSEMBLE_ERROR: { sentence: "Studio couldn't build the app.", fix: "Fix the issues in Needs attention, then try again." },
  ASSEMBLE_FAILED: { sentence: "Studio couldn't build the app.", fix: "Fix the issues in Needs attention, then try again." },
  BUILD_NOT_FOUND: { sentence: "That build no longer exists.", fix: "Deploy again to make a new one." },
  DEPLOYMENT_NOT_FOUND: { sentence: "That deploy no longer exists.", fix: "Pick another one from the deploy history." },
  DEPLOYED_LOCK_UNREADABLE: { sentence: "Studio couldn't read what's live in this environment.", fix: "Deploy again to refresh it." },
  PROMOTED_REVISION_UNREADABLE: {
    sentence: "Studio couldn't read the revision this build was made from, so nothing was deployed.",
    fix: "Deploy Preview (or the sandbox) again, then promote it.",
  },
  PLAN_OUTDATED: {
    sentence: "Something else would go live now than what you were shown, so nothing went live.",
    fix: "Look at what would go live now, then confirm again.",
  },
  NOTHING_ON_PREVIEW: { sentence: "Nothing is on Preview yet, so there's nothing to promote.", fix: "Deploy Preview first, then promote it." },
  PRODUCTION_SHIPS_PREVIEW: {
    sentence: "Production gets what Preview runs, and your draft is not what Preview runs, so nothing was deployed.",
    fix: "Deploy Preview, then promote it.",
  },
  REVISION_NOT_DRAFT: {
    sentence: "A deploy ships your draft, and that revision isn't the draft, so nothing was deployed.",
    fix: "Deploy the draft, restore that revision in History first, or roll back to its deploy.",
  },
  DATABASE_NOT_AS_RECORDED: {
    sentence: "The database is not as Studio had it on record. Nothing was deployed.",
    fix: "Plan again, look at what will change, then deploy.",
  },
  FIELD_TYPE_CHANGE_UNSUPPORTED: {
    sentence: "The type of a field changed in a way the database can't follow. Nothing was deployed.",
    fix: "Set the field back to its old type, and add a field with another name for the new values.",
    tellsMore: true,
  },
  ENTITY_TABLE_UNREADABLE: {
    sentence: "Studio can't tell which columns a table has. Nothing was deployed.",
    fix: "Make the table again in the database with a CREATE TABLE that lists its columns, then plan again.",
    tellsMore: true,
  },
  MOVE_DELETES_DATA: {
    sentence: "This move would delete or overwrite data in the app's database, so it was stopped.",
    fix: "Deploy from the Deploys page instead: its plan shows each database change with its SQL.",
  },
  CUSTOM_MIGRATION_NAME_USED: {
    sentence: "The name of a custom migration was used before. Nothing was deployed.",
    fix: "Give the migration a new name, then plan again.",
    tellsMore: true,
  },
  ENVIRONMENT_STATE_UNKNOWN: { sentence: "Studio doesn't know what's live in this environment yet.", fix: "Deploy to it once, then try again." },
  INVALID_ENVIRONMENT_NAME: { sentence: "That environment doesn't exist.", fix: "Choose production, preview or sandbox." },
  INVALID_ROLLBACK_BODY: BAD_REQUEST,
  INVALID_DEPLOY_BODY: BAD_REQUEST,
  ROLLBACK_TARGET_OTHER_ENVIRONMENT: { sentence: "That deploy belongs to another environment.", fix: "Pick a deploy from this environment's history." },
  ROLLBACK_TARGET_NOT_SUCCEEDED: { sentence: "That deploy didn't succeed, so there's nothing to go back to.", fix: "Pick a deploy that succeeded." },
  ROLLBACK_NEEDS_DATA_RESTORE: {
    sentence: "The code can't go back on its own: a database change since that deploy isn't one the older code can run on.",
    fix: "Restore the data too, or deploy a fix forward.",
  },
  ROLLBACK_TARGET_NEEDS_MIGRATIONS: {
    sentence: "That deploy needs database changes this environment doesn't have.",
    fix: "Deploy that revision forward instead.",
  },
  DATA_RESTORE_CONFIRMATION_REQUIRED: { sentence: "Restoring the data needs the environment's name typed to confirm.", fix: "Type it, then roll back again." },
  NO_RESTORE_POINT: { sentence: "There's no saved copy of the data from that deploy.", fix: "Roll back the code only." },
  RESTORE_POINT_EXPIRED: { sentence: "The saved copy of the data from that deploy has expired.", fix: "Roll back the code only." },
  DATA_RESTORE_FAILED: { sentence: "The data couldn't be restored.", fix: "The code rollback stands; try restoring the data again." },
  DATA_RESTORE_STATE_UNKNOWN: {
    sentence: "The code was rolled back, but Studio can't tell whether the data was restored.",
    fix: "Run the rollback's dry run again: it reads the database back. Check the data in Data before trying again.",
  },
  ROLLBACK_LIVE_CHANGED: {
    sentence: "Another deploy went live since this rollback's dry run.",
    fix: "Run the dry run again to see what the rollback undoes now.",
  },
  NO_TARGET: { sentence: "There's nothing to roll back to.", fix: "Deploy at least twice before rolling back." },
  COPY_SAMPLE_DATA_REMOVED: { sentence: "Copying sample data is no longer offered.", fix: "Move the app without it." },

  // Sandbox
  SANDBOX_NOT_FOUND: { sentence: "The sandbox has ended.", fix: "Deploy again to start a new free sandbox." },
  SANDBOX_EXPIRED: { sentence: "The sandbox's 7 days are over.", fix: "Deploy again for a new sandbox, or move to your Cloudflare account." },
  SANDBOX_ALREADY_MOVED: {
    sentence: "This sandbox was already moved to your Cloudflare account.",
    fix: "Deploy from the Deploys page, or start a new sandbox first.",
  },
  TOOL_FAILED: {
    sentence: "An agent's call failed inside Studio.",
    fix: "If it was a change, look at the project before it is sent again.",
  },
  SANDBOX_OLDER_THAN_MOVED: {
    sentence: "This sandbox is older than the one that moved last.",
    fix: "Load the page again and look at what it runs, then move it.",
  },
  SANDBOX_ID_IN_USE: { sentence: "That sandbox is already in use.", fix: "Try again; Studio picks a new one." },
  SANDBOX_ID_REQUIRED: BAD_REQUEST,
  SANDBOX_ID_RESERVED: { sentence: "That sandbox name is kept for the project's test data.", fix: "Leave the name empty and Studio picks one." },
  // Story 11.25: a preview run, the data browser or a seed in a project that has no preview yet (the user's next step,
  // not a gap in the server's setup, which stays NOT_CONFIGURED).
  PREVIEW_NOT_DEPLOYED: { sentence: "This project has no preview yet.", fix: "Deploy a preview from Deploys, then try again." },
  DATA_SCHEMA_APPLY_FAILED: {
    sentence: "The app's data tables couldn't be created.",
    fix: "Check the data tables and bricks the details name, then try again.",
  },
  TEST_STORE_READ_ONLY_KIND: { sentence: "Test data can't be used for that.", fix: "Run a test instead." },
  TEST_STORE_ID_TAKEN: { sentence: "An older sandbox of this project uses the name kept for test data.", fix: "End that sandbox, then run the test again." },
  SEED_ROWS_INVALID: { sentence: "Some of these rows can't be added, so none were.", fix: "Correct the row the message names, then send them again." },
  PROJECT_STATE_UNAVAILABLE: { sentence: "Studio couldn't read the project just now.", fix: "Try again in a moment." },
  SANDBOX_LIVE_PAYMENTS_BLOCKED: { sentence: "The sandbox can't take real payments.", fix: "Use test keys, or save the live key for production only." },
  SANDBOX_QUOTA_EXCEEDED: SANDBOX_LIMIT,
  SANDBOX_STORAGE_CAP_EXCEEDED: SANDBOX_LIMIT,
  SANDBOX_OUTBOUND_RATE_LIMITED: SANDBOX_LIMIT,
  SANDBOX_OUT_OF_DATE: { sentence: "The running sandbox doesn't have this table yet.", fix: "Deploy again to try the new table." },
  SANDBOX_APP_UNREADABLE: { sentence: "The sandbox app's answer couldn't be read.", fix: "Try again, or deploy again if it keeps happening." },
  ENVIRONMENT_DEPLOY_RUNNING: {
    sentence: "Another deploy or rollback of this environment is running, so this one didn't start.",
    fix: "Wait for it to finish, then try again. One that was cut off stops counting after five minutes.",
  },
  ENVIRONMENT_PLAN_OUTDATED: {
    sentence: "This environment changed after the plan was made, so nothing was deployed.",
    fix: "Look at the new plan, then deploy.",
  },
  DEPLOY_TAKEN_OVER: {
    sentence: "This deploy took too long and another one started meanwhile, so it wasn't recorded.",
    fix: "Look at the environment, then deploy again if its app is not the one you want.",
  },
  DEPLOY_STATE_NOT_SAVED: { sentence: "Studio couldn't save that it was changing the app, so it stopped.", fix: "Deploy again." },
  SECRET_NAME_RESERVED: {
    sentence: "A secret has a name Studio sets in every app itself.",
    fix: "Delete it in Connections, then save its value under another name.",
  },
  SANDBOX_DEPLOY_RUNNING: { sentence: "A sandbox deploy of this project is already running.", fix: "Wait for it to finish, then try again." },
  SANDBOX_SSRF_BLOCKED: { sentence: "The sandbox can only call public https addresses.", fix: "Use a public https URL." },
  EGRESS_TIMEOUT: { sentence: "An outside service took too long to answer.", fix: "Try again, or check that the service is up." },

  // Cloudflare tokens and the token vault
  GLOBAL_API_KEY_REJECTED: { sentence: "That's a Global API Key, which Studio doesn't accept.", fix: "Create a scoped API token in Cloudflare instead." },
  INVALID_OR_EXPIRED_TOKEN: BAD_TOKEN,
  MISSING_REQUIRED_PERMISSIONS: {
    sentence: "That Cloudflare token is missing permissions.",
    fix: "Add the listed permissions to the token in Cloudflare, then check it again.",
  },
  VERIFICATION_FAILED: BAD_TOKEN,
  INVALID_CLOUDFLARE_TOKEN: { sentence: "This is not a Cloudflare API token.", fix: "Create an API token at Cloudflare and paste it." },
  INVALID_CLOUDFLARE_TOKEN_BODY: { sentence: "The token or account id is empty.", fix: "Paste both." },
  INVALID_VERIFY_BODY: { sentence: "The token or account id is empty.", fix: "Paste both." },
  INVALID_TOKEN_INPUT: { sentence: "The token or account id is empty.", fix: "Paste both." },
  TOKEN_NOT_FOUND: { sentence: "No Cloudflare token is saved for this project.", fix: "Connect your Cloudflare account.", action: "Connect Cloudflare" },
  CLOUDFLARE_ACCESS_ENDED: {
    sentence: "Studio no longer has access to this Cloudflare account.",
    fix: "Connect Cloudflare again, then repeat what you did.",
    action: "Connect Cloudflare",
  },
  CLOUDFLARE_SIGN_IN_OFF: {
    sentence: "Studio's Cloudflare sign-in was turned off or changed, so its access can't be renewed.",
    fix: "Connect Cloudflare again.",
    action: "Connect Cloudflare",
  },
  CLOUDFLARE_SIGN_IN_UNAVAILABLE: { sentence: "Cloudflare did not renew Studio's access just now.", fix: "Try again in a few minutes." },
  CLOUDFLARE_NOT_TOLD: {
    sentence: "The old sign-in was removed from Studio, but Cloudflare did not confirm that its access ended.",
    fix: "Remove Studio in your Cloudflare profile, under Access Management, Authorizations.",
  },
  CLOUDFLARE_OTHER_ACCOUNT: {
    sentence: "This Cloudflare sign-in was connected for another account.",
    fix: "Connect Cloudflare again and choose this account.",
    action: "Connect Cloudflare",
  },
  CLOUDFLARE_SIGN_IN_NOT_SET_UP: { sentence: "This Studio has no Cloudflare sign-in.", fix: "Connect with an API token instead." },
  CLOUDFLARE_SIGN_IN_NOT_FOUND: { sentence: "This Cloudflare sign-in was finished, removed or left too long.", fix: "Sign in at Cloudflare again." },
  CLOUDFLARE_SIGN_IN_USED: { sentence: "This Cloudflare sign-in was already used or took too long.", fix: "Sign in at Cloudflare again." },
  CLOUDFLARE_SIGN_IN_OTHER_SESSION: {
    sentence: "This Cloudflare sign-in was started by someone else or in another browser. Nothing was connected.",
    fix: "Start the sign-in again from this browser.",
  },
  CLOUDFLARE_SIGN_IN_CANCELLED: {
    sentence: "You did not give Studio access at Cloudflare. Nothing was connected.",
    fix: "Sign in again if you want to connect.",
  },
  CLOUDFLARE_SIGN_IN_FAILED: { sentence: "Cloudflare did not finish the sign-in. Nothing was connected.", fix: "Sign in at Cloudflare again." },
  CLOUDFLARE_SIGN_IN_CLIENT_REFUSED: {
    sentence: "Studio's Cloudflare sign-in is not set up correctly. Nothing was connected.",
    fix: "Tell the person who runs this Studio, or connect with an API token.",
  },
  CLOUDFLARE_SIGN_IN_NO_ACCOUNT: { sentence: "You gave Studio access to no Cloudflare account.", fix: "Sign in again and choose at least one account." },
  CLOUDFLARE_ACCOUNT_NOT_OFFERED: {
    sentence: "You did not let Studio into that Cloudflare account.",
    fix: "Choose one from the list, or sign in again and add it.",
  },
  CLOUDFLARE_ACCOUNT_BEING_CHECKED: { sentence: "Studio is already checking an account for this sign-in.", fix: "Wait a moment, then look again." },
  INVALID_CLOUDFLARE_SIGN_IN_BODY: { sentence: "Studio could not start the Cloudflare sign-in.", fix: "Reload the page and try again." },
  TOKEN_REVOKED: { sentence: "The saved Cloudflare token was removed.", fix: "Connect your Cloudflare account again.", action: "Connect Cloudflare" },
  TOKEN_ACCOUNT_MISMATCH: {
    sentence: "The token and the account you named don't belong together.",
    fix: "Use a token of the account the app should go to, or leave the account ID empty.",
  },
  TOKEN_NOT_ACTIVE: {
    sentence: "That Cloudflare token can't be used: it's revoked, expired, or hasn't passed its permission check yet.",
    fix: "Pick a connected token, or connect your Cloudflare account again.",
    action: "Connect Cloudflare",
  },
  PENDING_TOKEN_EXPIRED: { sentence: "This token waited too long for its Re-check and was removed.", fix: "Paste the token again." },
  PENDING_TOKEN_DISCARDED: { sentence: "This token was removed before its Re-check finished.", fix: "Paste the token again." },
  PENDING_RECHECK_TAKES_NO_TOKEN: { sentence: "A Re-check checks the token you already pasted.", fix: "Run Re-check again without a new token." },
  RECHECK_TAKES_NO_TOKEN: { sentence: "A Re-check checks the saved token.", fix: "To use another token, choose Replace token." },
  INVALID_RECHECK_BODY: { sentence: "Studio couldn't read that Re-check.", fix: "Reload the page, then run Re-check again." },
  REVOKE_FAILED: { sentence: "Studio couldn't remove the replaced Cloudflare token, so it still works.", fix: "Delete it in Cloudflare." },
  DEPLOYMENT_NOT_RECORDED: {
    sentence: "The app was changed on Cloudflare, but Studio couldn't record it: this environment was removed meanwhile.",
    fix: "Connect Cloudflare again and deploy, or delete the app in Cloudflare.",
    tellsMore: true,
  },
  DEPLOYMENT_ACCOUNT_CHANGED: {
    sentence: "The app was changed on Cloudflare, but this environment was connected to another account meanwhile, so Studio didn't record it there.",
    fix: "Deploy again to put this version in the account connected now. Delete what you don't need in the other one.",
    tellsMore: true,
  },
  DEPLOYMENT_SAVE_FAILED: {
    sentence: "The app was changed on Cloudflare, but Studio couldn't save that.",
    fix: "Deploy again, so Studio shows what is live.",
    tellsMore: true,
  },
  MOVE_STOPPED_AT_PRODUCTION: {
    sentence: "Preview was deployed to your Cloudflare account. Production did not finish, and the sandbox was kept.",
    fix: "Fix what stopped Production, then move again.",
    tellsMore: true,
  },
  ENVIRONMENT_CHANGED: {
    sentence: "This environment was deployed, rolled back, removed or connected to another Cloudflare account meanwhile. Nothing was deployed or rolled back.",
    fix: "Look at the environment again, then retry.",
  },
  REPAIR_CHANGED: { sentence: "The environments that need this repair changed, so nothing was removed.", fix: "Look again, then confirm." },
  INVALID_REPAIR_BODY: { sentence: "Studio couldn't read that repair request.", fix: "Read what is lost first, then send the confirmation it names." },
  ENVIRONMENT_ORG_CONFLICT: {
    sentence: "This project's saved deploy settings are recorded under a different organization, so Studio does not use them.",
    fix: "An owner can remove them on the Connections page, then connect Cloudflare again.",
  },
  SIMULATION_HOOK_REFUSED: {
    sentence: "That request asked for a test-only made-up answer, which this Studio refuses.",
    fix: "Send the request without its test fields.",
  },
  TOKEN_TAMPERED: {
    sentence: "The saved Cloudflare token can't be trusted any more.",
    fix: "Connect your Cloudflare account again.",
    action: "Connect Cloudflare",
  },
  KEK_VERSION_NOT_FOUND: {
    sentence: "The saved Cloudflare token can't be read any more.",
    fix: "Connect your Cloudflare account again.",
    action: "Connect Cloudflare",
  },

  // Secrets and connections
  SECRET_NOT_FOUND: { sentence: "That secret doesn't exist.", fix: "Add it in Connections." },
  INVALID_SECRET_REF: { sentence: "That secret name isn't valid.", fix: "Use capital letters, numbers and underscores." },
  CONNECTION_NOT_FOUND: { sentence: "That connection doesn't exist.", fix: "Set it up in Connections." },
  SECRET_HANDLE_IN_USE: { sentence: "A secret with that name already exists, so Studio didn't overwrite it.", fix: "Save again to use a new name." },
  SECRET_SAVED_NOT_BOUND: { sentence: "The value is saved, but nothing uses it yet.", fix: "Bind it from the brick or the step that needs it." },
  SECRET_NOT_UNBOUND: { sentence: "The secret is still in use, so Studio didn't delete it.", fix: "Try again in a moment." },
  SECRET_CHANGED_MEANWHILE: { sentence: "Someone else changed this secret at the same moment, so nothing was saved.", fix: "Try again." },
  SECRET_NEEDS_ONE_VALUE: { sentence: "Deploys use this secret as one value, so it can't hold several.", fix: "Save these credentials under another name." },
  CONNECTION_ADDRESS_CHANGED: {
    sentence: "This app's address changed after its key was saved, so the key wasn't used and nothing was sent.",
    fix: "If you trust the new address, save the key again in Connections.",
  },
  CONNECTION_USES_SIGN_IN: { sentence: "This app is connected by signing in, so a key can't replace it.", fix: "Sign in again from Connections." },
  CONNECTION_HAS_SEVERAL_VALUES: {
    sentence: "This connection holds more than one value, so one key can't replace it.",
    fix: "Connect the app again with all of its values.",
  },
  CREDENTIAL_REQUIRED: { sentence: "There's no new value to save.", fix: "Enter the value and save again." },
  // Client-side: the saved secrets couldn't be listed, so a new secret's name can't be checked as free.
  SECRETS_LIST_FAILED: { sentence: "Studio couldn't load the saved secrets.", fix: "Try again in a moment." },

  // Data, records and ledgers
  PRODUCTION_DATA_WRITE_FORBIDDEN: { sentence: "Records in production can't be edited here.", fix: "Switch to preview to edit records." },
  LEDGER_IMMUTABLE_READ_ONLY: { sentence: "Ledgers keep a permanent record and can't be edited.", fix: "Add a new entry instead of changing one." },
  TABLE_READ_ONLY: { sentence: "This data table is read-only.", fix: "Edit the records through your app instead." },
  TABLE_FORBIDDEN: { sentence: "This data table can't be opened here.", fix: "Pick one of your own data tables." },
  TABLE_NOT_FOUND: { sentence: "That data table doesn't exist in this environment.", fix: "Deploy the latest changes, then try again." },
  SECRET_COLUMN_FORBIDDEN: { sentence: "Secret fields can't be shown or edited here.", fix: "Change them through your app." },
  ROW_NOT_FOUND: { sentence: "That record no longer exists.", fix: "Reload the records." },
  ROW_ID_REQUIRED: BAD_REQUEST,
  EMPTY_PATCH: { sentence: "There was nothing to save.", fix: "Change a field, then save." },
  CONFIRM_WRITE_REQUIRED: { sentence: "This edit needs your confirmation.", fix: "Confirm it, then save." },
  DATA_BROWSER_WRITE_FAILED: { sentence: "The record wasn't saved.", fix: "Check the values and try again." },
  DATA_BROWSER_ROUTE_NOT_FOUND: { sentence: "This environment's app is older than the data browser.", fix: "Deploy the latest changes, then try again." },
  SEED_DDL_REFUSED: { sentence: "Sample data can't change the table layout.", fix: "Change the fields in Data instead." },
  SEED_TABLE_FORBIDDEN: { sentence: "Sample data can't go into that table.", fix: "Pick one of your own data tables." },
  BAD_WORKSPACE: { sentence: "That workspace isn't valid.", fix: "Pick a workspace from the list." },
  NO_WORKSPACE: { sentence: "No workspace is selected.", fix: "Pick a workspace from the list." },
  NO_VERIFIED_WORKSPACE: { sentence: "The workspace couldn't be confirmed.", fix: "Pick a workspace from the list." },
  WORKSPACE_ID_REQUIRED: { sentence: "No workspace is selected.", fix: "Pick a workspace from the list." },
  WORKSPACE_MISMATCH: { sentence: "That record belongs to another workspace.", fix: "Switch to its workspace." },
  WORKSPACE_NOT_IN_PROJECT: { sentence: "That workspace isn't part of this project.", fix: "Pick a workspace from the list." },
  ORG_DEPLOY_RUNNING: {
    sentence: "A deploy or rollback in this organization is running. Nothing was deleted.",
    fix: "Wait for it to finish, then delete the organization. One that was cut off stops counting after five minutes.",
  },
  EXPORT_SIGN_IN_AGAIN: {
    sentence: "Studio asks you to sign in again before it gives out this file.",
    fix: "Sign out and in again, then download it within ten minutes.",
  },
  EXPORT_PART_UNKNOWN: { sentence: "There is no such part of the file.", fix: "Download the whole file." },
  ACCOUNT_PASSWORD_NEEDED: { sentence: "Your password is needed to delete your account.", fix: "Type your password and try again." },
  ACCOUNT_PASSWORD_WRONG: { sentence: "That password is wrong. Nothing was deleted.", fix: "Check your password and try again." },
  ACCOUNT_SIGN_IN_AGAIN: {
    sentence: "Your sign-in is too old to delete your account. Nothing was deleted.",
    fix: "Sign out and in again, then delete your account within ten minutes.",
  },
  ACCOUNT_ONLY_OWNER: {
    sentence: "You are the only owner of an organization that other people are in. Nothing was deleted.",
    fix: "Make somebody else an owner, or delete the organization. Then try again.",
  },
  ACCOUNT_ORGANIZATION_SUSPENDED: {
    sentence: "An organization that would be deleted with your account is suspended. Nothing was deleted.",
    fix: "Ask the people who run this Studio about it.",
  },
  ACCOUNT_DEPLOY_RUNNING: {
    sentence: "A deploy or rollback is running in an organization that would be deleted with your account. Nothing was deleted.",
    fix: "Wait for it to finish, then try again. One that was cut off stops counting after five minutes.",
  },
  ACCOUNT_OTHER: { sentence: "This browser is signed in to another account now. Nothing was deleted.", fix: "Reload the page to see which one." },
  ACCOUNT_ORGANIZATIONS_CHANGED: {
    sentence: "More organizations would be deleted with your account than you were told. Nothing was deleted.",
    fix: "Look at the list again, then try again.",
  },
  ACCOUNT_CHANGED: { sentence: "Your account changed at the same moment. Nothing was deleted.", fix: "Try again." },
  INVALID_ACCOUNT_DELETION: { sentence: "That request to delete an account isn't valid. Nothing was deleted.", fix: "Reload the page and try again." },
  OWNER_DELETED: { sentence: "This was deleted while Studio worked on it, so your change was not saved.", fix: "Reload to see what is still there." },
  DEPLOY_RUNNING: { sentence: "A deploy of this project is running. Nothing was deleted.", fix: "Wait for the deploy to finish, then delete the project." },
  PROJECT_DELETE_CONFIRMATION_REQUIRED: { sentence: "The slug you typed doesn't match. Nothing was deleted.", fix: "Type the project's slug exactly." },
  // Story 12.2: push notifications for this device.
  PUSH_NOT_CONFIGURED: { sentence: "Push notifications aren't set up on this Studio.", fix: "Ask the person who runs this Studio to set up push." },
  PUSH_DEVICE_IN_USE: {
    sentence: "This browser already gets push for another person in this organization.",
    fix: "Ask them to turn push off on this device, or use your own browser profile.",
  },
  INVALID_PUSH_SUBSCRIPTION: {
    sentence: "This browser's push subscription can't be used.",
    fix: "Turn push off and on again in this browser, or try another browser.",
  },
  RATE_LIMITED: { sentence: "Too many changes in a short time.", fix: "Wait a few minutes, then try again." },
  PUSH_UNSUPPORTED: { sentence: "This browser can't get push notifications.", fix: "On an iPhone or iPad, add Studio to your Home Screen first." },
  PUSH_PERMISSION_BLOCKED: {
    sentence: "Notifications are blocked for Studio in this browser.",
    fix: "Allow them in the browser's site settings, then try again.",
  },
  PUSH_DEVICE_NOT_FOUND: { sentence: "That device isn't getting push any more.", fix: "Reload your devices list." },
  INVALID_PROJECT_NAME: {
    sentence: "That project name can't be used.",
    fix: "Use 64 characters or fewer, without line breaks or hidden characters.",
  },
  INVALID_RETENTION_SETTINGS: { sentence: "Those retention settings aren't valid.", fix: "Use a number of days between the limits shown." },

  // Runs, tests, logs and metrics
  RUN_NOT_FOUND: {
    sentence: "That run no longer exists.",
    fix: "Studio keeps runs for the number of days in the project's data retention settings. Pick another run.",
  },
  MISSING_FROM_NODE_ID: { sentence: "No step was chosen to re-run from.", fix: "Pick a step, then re-run." },
  WORKFLOW_RUN_DISPATCH_FAILED: { sentence: "The test run didn't start.", fix: "Check that the environment is deployed, then try again." },
  WORKFLOW_RERUN_DISPATCH_FAILED: { sentence: "The re-run didn't start.", fix: "Check that the environment is deployed, then try again." },
  REHEARSAL_DISPATCH_FAILED: { sentence: "The test step didn't start.", fix: "Check that preview is deployed, then try again." },
  REHEARSAL_FORBIDDEN_IN_PRODUCTION: { sentence: "Test steps can't run in production.", fix: "Run the test in preview." },
  TEST_RUN_NOT_RERUNNABLE: {
    sentence: "A test run can't be rerun.",
    fix: "Start a new test from Test.",
  },
  RUN_REVISION_NOT_KEPT: {
    sentence: "Studio doesn't have the version this run used, so nothing was run.",
    fix: "Run it again with the workflow as it is now.",
  },
  TRIGGER_DATA_UNAVAILABLE: {
    sentence: "Studio didn't keep all the data this run started with, so nothing was run.",
    fix: "Run the whole workflow again with that data.",
  },
  UPSTREAM_OUTPUT_UNAVAILABLE: {
    sentence: "The output of an earlier step isn't kept in full, so nothing was run.",
    fix: "Run the whole workflow again. For a step test, type the input instead.",
  },
  DEPLOYED_WORKFLOW_NOT_FOUND: { sentence: "This workflow isn't deployed there, so nothing was run.", fix: "Deploy the app, then run it again." },
  WORKFLOW_INVALID: { sentence: "The workflow has a problem, so nothing was run.", fix: "Fix the steps the details name, then run it again." },
  PROJECT_GONE: { sentence: "This project was deleted meanwhile, so nothing more was run.", fix: "Go back to your projects and open another one." },
  RUN_ID_USED: { sentence: "This run was already started, so it wasn't run again.", fix: "Look at it in Runs, or start a new run." },
  SECRET_NOT_PINNABLE: { sentence: "This output has a secret value as the name of a field, so it can't be pinned.", fix: "Pin an output without it." },
  SHORTENED_OUTPUT_NOT_PINNABLE: { sentence: "This output is too large to be kept in full, so it can't be pinned.", fix: "Pin a smaller output." },
  DRY_OUTPUT_NOT_PINNABLE: {
    sentence: "This output comes from a test that didn't send anything, so it can't be pinned.",
    fix: "Pin the output of a real run instead.",
  },
  RESTORE_NOT_ALLOWED: {
    sentence: "That undo no longer matches a saved change, so it wasn't applied.",
    fix: "Reload to see the latest version, then make the change again.",
  },
  RESERVED_TRIGGER_TYPE: { sentence: "Only a test run can be recorded as a test.", fix: "Start it as a test run, or pick another trigger." },
  LOGS_ROUTE_NOT_FOUND: { sentence: "This environment's app is older than the logs view.", fix: "Deploy the latest changes, then try again." },
  METRICS_ROUTE_NOT_FOUND: { sentence: "This environment's app is older than the health view.", fix: "Deploy the latest changes, then try again." },
  WORKER_EVENTS_PULL_FAILED: { sentence: "Studio couldn't read the app's latest events.", fix: "Try again in a moment." },
  INVALID_WINDOW: { sentence: "That time range isn't valid.", fix: "Choose 24 hours or 7 days." },
  INVALID_LIMIT: { sentence: "That page size isn't valid.", fix: "Reload the page." },
  UNAUTHORIZED_TELEMETRY_SIGNATURE: { sentence: "The app's events weren't signed by this project.", fix: "Deploy the app again so it signs them." },
  INVALID_FUNNEL_EVENT: BAD_REQUEST,
  INVALID_ONBOARDING_EVENT: BAD_REQUEST,
  INVALID_COHORT_COMPOSITION: BAD_REQUEST,
  INVALID_COHORT_PROVISION_REQUEST: BAD_REQUEST,
  BAD_GRAPH_ID: BAD_REQUEST,
  BAD_REQUEST_ID: BAD_REQUEST,
  DUPLICATE_REQUEST: { sentence: "That request was already sent.", fix: "Wait for the first one to finish." },
  METHOD_NOT_ALLOWED: BAD_REQUEST,

  // Connected apps
  CONNECTED_PROJECT_NOT_FOUND: { sentence: "That connected app no longer exists.", fix: "Reload the connected apps." },
  INVALID_URL: { sentence: "That isn't a valid URL.", fix: "Paste the full address, starting with https://." },
  URL_NOT_HTTPS: { sentence: "The address must start with https://.", fix: "Use the https address of the app." },
  URL_NOT_PUBLIC: { sentence: "That address isn't public.", fix: "Use the app's public https address." },
  WORKER_URL_NOT_ACCEPTED: { sentence: "That address isn't a deployed tangebricks app.", fix: "Paste the address of a deployed app." },
  STATUS_INVALID: STATUS_PAGE,
  STATUS_KEY_UNREADABLE: STATUS_PAGE,
  STATUS_REFUSED: STATUS_PAGE,
  STATUS_TOO_LARGE: STATUS_PAGE,
  STATUS_UNAVAILABLE: STATUS_PAGE,
  NO_SIGNING_SECRET: { sentence: "The app has no signing secret for its events.", fix: "Deploy it again so Studio sets one." },

  // Importing an API
  IMPORT_URL_INVALID: { sentence: "That isn't a valid URL.", fix: "Paste the full address of the spec." },
  IMPORT_URL_NOT_HTTPS: { sentence: "The spec URL must start with https://.", fix: "Use the https address of the spec." },
  IMPORT_URL_CREDENTIALS: { sentence: "The spec URL carries a username, password, key or token.", fix: "Remove them from the URL." },
  IMPORT_URL_FORBIDDEN: {
    sentence: "That address isn't a public https address; private, loopback and metadata hosts are refused.",
    fix: "Use a public URL, or upload the file.",
  },
  IMPORT_SPEC_UNAVAILABLE: { sentence: "The spec URL couldn't be fetched.", fix: "Check the address, or upload the file." },
  IMPORT_SPEC_TIMEOUT: { sentence: "The spec URL didn't answer in time.", fix: "Try again, or upload the file." },
  IMPORT_SPEC_TOO_LARGE: { sentence: "The spec is larger than 2 MiB.", fix: "Trim it to the operations you need and upload that." },
  IMPORT_REQUEST_TOO_LARGE: { sentence: "The import request is larger than Studio accepts.", fix: "Upload the spec as a file rather than sending it inline." },
  IMPORT_SPEC_INVALID: { sentence: "The file isn't an OpenAPI 3.x, Swagger 2.0 or Google Discovery document.", fix: "Check you picked the API's spec file." },
  IMPORT_APP_INVALID: { sentence: "The app id isn't valid.", fix: "Use a lowercase name of 2 to 40 letters, numbers and dashes." },
  INTEGRATION_APP_EXISTS: {
    sentence: "That app id is already used by a catalog integration, a brick or an import in this project.",
    fix: "Choose another app id.",
  },
  IMPORT_NO_HTTPS_SERVER: { sentence: "The spec names no https server.", fix: "Give a base URL." },
  IMPORT_BASEURL_INVALID: { sentence: "The base URL isn't valid.", fix: "Use an https:// URL without a username, password or query." },
  IMPORT_NO_OPERATIONS: { sentence: "No operation is selected.", fix: "Select at least one operation." },
  IMPORT_TOO_MANY_OPERATIONS: { sentence: "Too many operations are selected.", fix: "Select at most 30 operations." },
  IMPORT_UNKNOWN_OPERATION: { sentence: "A selected operation isn't in the spec any more.", fix: "Preview the spec again." },
  IMPORT_AMBIGUOUS_OPERATION: { sentence: "Two operations in the spec share a name.", fix: "Select operations by path instead, or fix the spec." },
  IMPORT_BLOCKING_OPERATION: { sentence: "A selected operation can't run faithfully.", fix: "Deselect it." },
  IMPORT_SPEC_CHANGED: { sentence: "The spec changed since the preview.", fix: "Preview it again." },
  IMPORT_FAILED: { sentence: "The import didn't finish.", fix: "Try again." },
  INTEGRATION_UNSUPPORTED_FEATURE: { sentence: "The API uses a feature imports don't support yet.", fix: "Deselect the operations that use it." },

  // Deploy refusals and errors thrown by studio-api and the packages (`new XError("CODE", …)`)
  NO_ROOT_SECRET: { sentence: "This Studio server is missing the secret it derives app secrets from.", fix: "Ask the person who runs this Studio to set it." },
  BINDINGS_REFUSED: {
    sentence: "Cloudflare refused one of the app's resources.",
    fix: "Read the details, change the brick or setting it names, then deploy again.",
  },
  ASSETS_REFUSED: { sentence: "The app's static files couldn't be uploaded.", fix: "Read the details for the file it names, then deploy again." },
  NO_WORKERS_DEV_SUBDOMAIN: {
    sentence: "Your Cloudflare account has no workers.dev subdomain yet.",
    fix: "Open Workers in the Cloudflare dashboard once to create it, then deploy again.",
  },
  CLOUDFLARE_ERROR: { sentence: "Cloudflare refused the deploy.", fix: "Read the details for Cloudflare's reason, then try again." },
  EGRESS_FORBIDDEN: { sentence: "The app tried to call an address it isn't allowed to reach.", fix: "Use a public https URL." },
  EGRESS_TOO_MANY_REDIRECTS: { sentence: "An outside service redirected too many times.", fix: "Use the service's final address." },
  INTEGRATION_HOST_FORBIDDEN: { sentence: "That API's address isn't allowed.", fix: "Use the public https address of the API." },
  INTEGRATION_PRIVATE_ADDRESS: { sentence: "That API's address is private.", fix: "Use the public https address of the API." },
  INTEGRATION_TIMEOUT: { sentence: "The API took too long to answer.", fix: "Try again, or check that the API is up." },
  INTEGRATION_TOO_MANY_REDIRECTS: { sentence: "The API redirected too many times.", fix: "Use the API's final address." },
  MISSING_KEY: { sentence: "A secret the app needs to read its stored data isn't set.", fix: "Deploy again so Studio sets it." },
  MALFORMED: { sentence: "Some stored data couldn't be read.", fix: "Save it again." },
  INTEGRITY: { sentence: "Some stored data failed its integrity check.", fix: "Save it again; if it keeps happening, share the details with support." },
  DEPLOY_BUNDLER_NOT_CONFIGURED: {
    sentence: "This Studio server can't build apps for deploying.",
    fix: "Ask the person who runs this Studio to set up its bundler.",
  },
  BUILD_NOT_ASSEMBLED: { sentence: "The project didn't build, so there's nothing to deploy.", fix: "Fix the issues in Needs attention, then deploy." },
  BUILD_SOURCE_MISMATCH: {
    sentence: "The build was made from brick versions this Studio no longer has a deploy kit for.",
    fix: "Deploy a new revision to build it with the current bricks.",
  },
  KITS_NOT_CONFIGURED: {
    sentence: "This Studio server has no deploy kit installed, so it can't build apps for deploying.",
    fix: "Ask the person who runs this Studio to build its kits (pnpm kit:build).",
  },
  KIT_NOT_FOUND: {
    sentence: "This Studio doesn't have the deploy kit this build needs.",
    fix: "Deploy a new revision; it builds with the kit this Studio has.",
  },
  KIT_HASH_MISMATCH: {
    sentence: "The deploy kit failed its integrity check, so nothing was uploaded.",
    fix: "Ask the person who runs this Studio to rebuild its kits.",
  },
  KIT_FIXTURES_REFUSED: { sentence: "This deploy kit is for tests and can't deploy apps.", fix: "Ask the person who runs this Studio to rebuild its kits." },
  COMPOSE_UNKNOWN_SPECIFIER: { sentence: "The app imports a package this Studio can't deploy.", fix: "Remove the import, or use a brick that provides it." },
  COMPOSE_DYNAMIC_IMPORT: { sentence: "The app loads code with a dynamic import, which hosted deploys don't support.", fix: "Use a regular import instead." },
  COMPOSE_UNREADABLE_MODULE: { sentence: "One of the app's files couldn't be read for deploying.", fix: "Read the details, fix that file, then deploy." },
  COMPOSE_ISOLATED_BRICK_UNSUPPORTED: { sentence: "Hosted deploys don't support isolated bricks yet.", fix: "Deploy this app from the command line." },
  COMPOSE_TAIL_WORKER_UNSUPPORTED: { sentence: "Hosted deploys don't support alert Workers yet.", fix: "Deploy this app from the command line." },
  COMPOSE_NO_ENTRY: { sentence: "The build has no entry file, so there's nothing to deploy.", fix: "Deploy a new revision." },
  COMPOSE_INVALID_PROJECT: { sentence: "The build's project file couldn't be read.", fix: "Deploy a new revision." },
  ASSETS_NEED_REAL_IDENTITY: { sentence: "Apps with static files need a real sign-in brick.", fix: "Turn on Core auth or another sign-in brick, then deploy." },
  SECRET_UNREADABLE: {
    sentence: "Studio can't open a secret the app uses.",
    fix: "Its value was not changed. Ask the people who run this Studio, or save the value again in Connections.",
  },
  SECRET_NOT_IN_VAULT: { sentence: "A secret the app uses has no saved value.", fix: "Add its value again in Connections, then deploy." },
  SMOKE_CHECK_FAILED: { sentence: "The deployed app didn't answer its health check in time.", fix: "Read the details, then deploy again." },
  INTEGRATION_REDIRECT_FORBIDDEN: { sentence: "The API redirected to an address that isn't allowed.", fix: "Use the API's final public https address." },
  INTEGRATION_RESPONSE_TOO_LARGE: { sentence: "The API answered with more data than a step can take.", fix: "Ask the API for less, such as a smaller page." },
  MISSING_ASSOCIATED_DATA: { sentence: "Some stored data couldn't be read.", fix: "Save it again." },
};

/** The generic copy where the screen shows the code under a collapsed "Details". */
export const GENERIC_ERROR: ErrorCopy = {
  sentence: "Studio couldn't finish that.",
  fix: "Try again. If it keeps happening, open Details and share the code with support.",
};

/** The generic copy where there is no "Details" to open (a banner, a toast, an announcement). */
export const GENERIC_ERROR_PLAIN: ErrorCopy = { sentence: "Studio couldn't finish that.", fix: "Try again in a moment." };

export interface ResolvedErrorCopy extends ErrorCopy {
  /** Whether the code had its own entry; an unknown code gets the generic copy. */
  known: boolean;
  /** The raw code, for a collapsed "Details" only. Never shown on its own. */
  code: string | null;
}

interface CopyOptions {
  /** Whether the screen shows a "Details" holding the code; the generic fix only points there when it does. */
  withDetails?: boolean;
}

/** The copy for an API error code. An unknown or missing code gets the generic sentence, keeping the code for Details. */
export function errorCopy(code: string | null | undefined, { withDetails = true }: CopyOptions = {}): ResolvedErrorCopy {
  const entry = code ? ERROR_COPY[code] : undefined;
  if (entry) return { ...entry, known: true, code: code ?? null };
  return { ...(withDetails ? GENERIC_ERROR : GENERIC_ERROR_PLAIN), known: false, code: code ?? null };
}

/**
 * The sentence and the fix as one line of text ("The spec is larger than 2 MiB. Trim it to …"), for places without a
 * "Details" unless `withDetails` says the screen has one.
 */
export function errorText(code: string | null | undefined, options: CopyOptions = { withDetails: false }): string {
  const copy = errorCopy(code, options);
  return copy.fix ? `${copy.sentence} ${copy.fix}` : copy.sentence;
}

/** The code an error carries: a client error class's `code`, or a body's `{ error: { code } }`. */
export function errorCodeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const nested = (error as { error?: { code?: unknown } }).error?.code;
  return typeof nested === "string" && nested.length > 0 ? nested : null;
}

function messageOf(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return null;
  // A refusal the client kept as `{ code, message }`, or a body's `{ error: { message } }`.
  const { message, error: body } = error as { message?: unknown; error?: { message?: unknown } };
  const said = body?.message ?? message;
  return typeof said === "string" ? said : null;
}

export interface DescribedError {
  /** The copy's sentence and fix. */
  text: string;
  /** The server's own message, when it says more than the copy (a parse reason, a field name); a second line. */
  serverMessage: string | null;
  /** The code and the server's message, for a collapsed "Details". */
  details: string | null;
}

/**
 * What to show for a caught error on a screen that has a "Details": the copy for its code, the server's message as a
 * second line, and the code (with the message) for Details. An error without a code is a sentence the client wrote.
 */
export function describeError(error: unknown): DescribedError {
  const code = errorCodeOf(error);
  const message = messageOf(error);
  const extra = message && message !== code && message.trim().length > 0 ? message : null;
  const copy = errorCopy(code);
  if (code && extra && copy.tellsMore) return { text: copy.fix ? `${extra} ${copy.fix}` : extra, serverMessage: extra, details: code };
  if (code) return { text: errorText(code, { withDetails: true }), serverMessage: extra, details: extra ? `${code}: ${extra}` : code };
  return { text: extra ?? errorText(null), serverMessage: null, details: null };
}

/** The app was changed on Cloudflare and Studio has no record of it: what the pages show may be old. */
export function changedWithoutRecord(code: string | null | undefined): boolean {
  return code === "DEPLOYMENT_ACCOUNT_CHANGED" || code === "DEPLOYMENT_NOT_RECORDED" || code === "DEPLOYMENT_SAVE_FAILED";
}

/** A failed step of a deploy, promotion or rollback: what happened, why or what to do, and the "Details". */
export function describeFailedStep(error: unknown): { sentence: string; why: string; details?: string } {
  const described = describeError(error);
  const copy = errorCopy(errorCodeOf(error));
  const sentence = copy.tellsMore && described.serverMessage ? described.serverMessage : copy.known ? copy.sentence : described.text;
  return { sentence, why: copy.fix ?? described.text, ...(described.details ? { details: described.details } : {}) };
}

/**
 * A code read as words ("PAGINATION_UNMODELLED" becomes "Pagination unmodelled"), for lists whose codes are labels of a
 * report rather than errors (an import report's entries). The code itself may follow as a secondary label.
 */
export function codeAsWords(code: string): string {
  const words = code.toLowerCase().split("_").filter(Boolean).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
