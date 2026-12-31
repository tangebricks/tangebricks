// What the History audit log's actions mean, in plain words (AD-10: UI copy lives in src/copy). Matched by prefix, first
// match wins, so a specific action comes before the prefix that would also match it. Used by auditActionWords
// (src/pages/history/items.ts); an action with no entry is read out from its name.
export const AUDIT_ACTION_WORDS: ReadonlyArray<[prefix: string, words: string]> = [
  ["project.ops", "Changed the project"],
  ["project.revert", "Went back to an earlier revision"],
  ["project.retention_settings", "Changed the data retention settings"],
  // Story 8.14: studio-api writes suggested changes and approval requests as project.proposal.* and project.approval.*.
  ["project.proposal.create", "Suggested a change"],
  ["project.proposal.accept", "Accepted a suggested change"],
  ["project.proposal.partially_accept", "Accepted part of a suggested change"],
  ["project.proposal.reject", "Rejected a suggested change"],
  ["project.approval.request", "Asked for approval"],
  ["project.approval.approve", "Approved a request"],
  ["project.approval.reject", "Rejected a request"],
  ["project.approval.consume", "Used an approval"],
  ["project.approval.release", "Released an approval"],
  ["mcp.apply_ops", "Sent changes from a coding agent"],
  ["mcp.deploy_apply", "Asked to deploy from a coding agent"],
  // Studio logs every changing MCP tool call as mcp.<tool>; the ones without words of their own read as this.
  ["mcp.", "Used a coding agent tool"],
  ["project.build", "Built the project"],
  ["proposal.", "Reviewed a suggested change"],
  ["approval.", "Decided an approval request"],
  ["environment.plan", "Planned a deploy"],
  ["environment.deploy", "Deployed"],
  ["environment.promote", "Promoted to production"],
  ["environment.rollback", "Rolled back a deploy"],
  ["deploy.", "Deployed"],
  ["cloudflare_token.use", "Used the Cloudflare connection"],
  ["cloudflare_token.", "Changed the Cloudflare connection"],
  ["connection.", "Changed a connection"],
  ["oauth_client.", "Changed an app's sign-in client"],
  ["secret.", "Changed a secret"],
  ["org.mcp_token.", "Changed an agent's access"],
  ["data_browser.", "Changed records"],
  ["workflow.run", "Ran a workflow"],
  ["org.export", "Downloaded the organization's data"],
  ["org.delete.contents", "Removed the contents of the deleted organization"],
  ["org.delete", "Deleted the organization"],
  ["org.member.invite_cancel", "Cancelled an invite"],
  ["org.member.invite_accept", "Joined the organization"],
  ["org.member.invite_decline", "Declined an invite"],
  ["org.member.invite", "Invited somebody"],
  ["org.member.remove", "Took a member out of the organization"],
];

/** Story 16.8: why it happened, for an entry that a deleted account left behind (`reason` in its details). */
export const AUDIT_ACCOUNT_DELETED: Readonly<Record<string, string>> = {
  "org.member.remove": "Left: the person deleted their account",
  "org.delete": "Deleted with the account of its only member",
};
