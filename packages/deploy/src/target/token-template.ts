export type CloudflarePermissionScope = "Workers Scripts: Edit" | "D1: Edit" | "Queues: Edit" | "Account Settings: Read";

export type CloudflarePermissionId = "account_settings_read" | "workers_scripts_edit" | "d1_edit" | "queues_edit";

export const REQUIRED_CLOUDFLARE_PERMISSIONS: readonly CloudflarePermissionScope[] = [
  "Workers Scripts: Edit",
  "D1: Edit",
  "Queues: Edit",
  "Account Settings: Read",
] as const;

export const CLOUDFLARE_SCOPED_TOKEN_TEMPLATE_URL =
  "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22queues%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%5D&name=Tangebricks+Studio+Deploy";

export const CLOUDFLARE_API_TOKENS_URL = "https://dash.cloudflare.com/profile/api-tokens";

export interface CloudflarePermissionReportItem {
  id: CloudflarePermissionId;
  label: CloudflarePermissionScope;
  required: true;
  granted: boolean;
  remediationUrl: string;
  plainError?: string;
  /** False when only Read was shown (read-probe path): the Edit permission is confirmed by the first deploy. */
  confirmed?: boolean;
  /** What is known about this permission, when it is not simply granted or missing. */
  note?: string;
}

export interface CloudflareAccountSummary {
  id: string;
  name: string;
  subdomain?: string | null;
}

export interface CloudflareTokenVerificationReport {
  verifiedBy?: "policies" | "read-probe";
  ok: boolean;
  status: "active" | "disabled" | "expired" | "invalid";
  isGlobalApiKey: boolean;
  accountId?: string;
  accountName?: string;
  accounts?: CloudflareAccountSummary[];
  permissions: CloudflarePermissionReportItem[];
  missingPermissionIds: CloudflarePermissionId[];
  missingPermissionLabels: CloudflarePermissionScope[];
  remediationUrl: string;
  summaryMessage: string;
}

export interface CloudflareTokenTemplateMetadata {
  templateUrl: string;
  dashboardUrl: string;
  tokenName: string;
  explanation: string;
  permissions: Array<{
    id: CloudflarePermissionId;
    label: CloudflarePermissionScope;
    key: string;
    access: "read" | "edit";
    description: string;
  }>;
}

export function buildCloudflareTokenTemplateUrl(): CloudflareTokenTemplateMetadata {
  return {
    templateUrl: CLOUDFLARE_SCOPED_TOKEN_TEMPLATE_URL,
    dashboardUrl: CLOUDFLARE_API_TOKENS_URL,
    tokenName: "Tangebricks Studio Deploy",
    explanation: "Your backend runs in your own Cloudflare account. We never host it.",
    permissions: [
      {
        id: "account_settings_read",
        label: "Account Settings: Read",
        key: "account_settings",
        access: "read",
        description: "Confirm your Cloudflare account ID and account name.",
      },
      {
        id: "workers_scripts_edit",
        label: "Workers Scripts: Edit",
        key: "workers_scripts",
        access: "edit",
        description: "Upload and update your assembled Cloudflare Worker scripts, bindings, and Cron Triggers.",
      },
      {
        id: "d1_edit",
        label: "D1: Edit",
        key: "d1",
        access: "edit",
        description: "Provision your preview and production D1 SQLite databases and apply schema migrations.",
      },
      {
        id: "queues_edit",
        label: "Queues: Edit",
        key: "queues",
        access: "edit",
        description: "Create and bind Cloudflare Queues used by asynchronous workflows.",
      },
    ],
  };
}
