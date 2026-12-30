import { synthesizeDeterministicTokenEntry } from "../fake-token-classifier.ts";
import type { CloudflareApiClient } from "./control-plane.ts";
import { MockCloudflareControlPlane } from "./mock-control-plane.ts";
import type { RegisteredMockToken } from "./mock-control-plane.ts";
import { CLOUDFLARE_SCOPED_TOKEN_TEMPLATE_URL } from "./token-template.ts";
import type {
  CloudflareAccountSummary,
  CloudflarePermissionId,
  CloudflarePermissionReportItem,
  CloudflarePermissionScope,
  CloudflareTokenVerificationReport,
} from "./token-template.ts";

const PERMISSION_META: ReadonlyArray<{
  id: CloudflarePermissionId;
  label: CloudflarePermissionScope;
  missingDiagnostic: string;
}> = [
  {
    id: "account_settings_read",
    label: "Account Settings: Read",
    missingDiagnostic: "Account Settings: Read missing ✕ — required to confirm your Cloudflare account ID and name.",
  },
  {
    id: "workers_scripts_edit",
    label: "Workers Scripts: Edit",
    missingDiagnostic: "Workers Scripts: Edit missing ✕ — required to upload and update your Worker scripts and bindings.",
  },
  {
    id: "d1_edit",
    label: "D1: Edit",
    missingDiagnostic: "D1: Edit missing ✕ — required to provision your D1 databases and apply SQL migrations.",
  },
  {
    id: "queues_edit",
    label: "Queues: Edit",
    missingDiagnostic: "Queues: Edit missing ✕ — required to create and bind Cloudflare Queues for workflows.",
  },
];

/**
 * The report for a token Studio already knows is not usable (revoked in Studio, or refused by Cloudflare), made without
 * sending anything anywhere.
 */
export function inactiveTokenReport(
  status: "disabled" | "expired" | "invalid",
  summaryMessage = "Token is invalid or expired — Reconnect",
): CloudflareTokenVerificationReport {
  const remediationUrl = CLOUDFLARE_SCOPED_TOKEN_TEMPLATE_URL;
  const permissions: CloudflarePermissionReportItem[] = PERMISSION_META.map((meta) => ({
    id: meta.id,
    label: meta.label,
    required: true,
    granted: false,
    remediationUrl,
    plainError: summaryMessage,
  }));
  return {
    ok: false,
    status,
    isGlobalApiKey: false,
    permissions,
    missingPermissionIds: permissions.map((p) => p.id),
    missingPermissionLabels: permissions.map((p) => p.label),
    remediationUrl,
    summaryMessage,
  };
}

/** Story 16.6: the report for an account connected by signing in at Cloudflare, from the rights it does not have. */
export function signInReport(account: { id: string; name: string }, missing: readonly CloudflarePermissionScope[]): CloudflareTokenVerificationReport {
  const remediationUrl = "https://dash.cloudflare.com/?to=/profile/access-management/authorization";
  const lacks = PERMISSION_META.filter((meta) => missing.includes(meta.label));
  return {
    ok: lacks.length === 0,
    status: "active",
    isGlobalApiKey: false,
    accountId: account.id,
    accountName: account.name,
    accounts: [{ id: account.id, name: account.name }],
    permissions: PERMISSION_META.map((meta) => ({
      id: meta.id,
      label: meta.label,
      required: true,
      granted: !lacks.includes(meta),
      remediationUrl,
      ...(lacks.includes(meta) ? { plainError: meta.missingDiagnostic } : {}),
    })),
    missingPermissionIds: lacks.map((meta) => meta.id),
    missingPermissionLabels: lacks.map((meta) => meta.label),
    remediationUrl,
    summaryMessage:
      lacks.length === 0
        ? `Connected to ${account.name} (${account.id}).`
        : `Missing required permissions: ${lacks.map((meta) => meta.label).join(", ")}. You may not have them in this account yourself.`,
  };
}

/**
 * Verifies a deploy token. With the HTTP client (createHttpCloudflareApiClient) this asks Cloudflare: GET
 * /accounts/{id}/tokens/verify, then the token's permission groups, or a harmless read per capability when the token may not
 * read its own policies. With the fake (MockCloudflareControlPlane) it answers from the fake's registry, or, for a fake with no
 * registered token, from the token's spelling (tests only). A client is required: there is no verification without one.
 */
export async function verifyCloudflareToken(
  token: string,
  requestedAccountId?: string,
  clientOrOptions?: CloudflareApiClient | { client?: CloudflareApiClient },
): Promise<CloudflareTokenVerificationReport> {
  const apiClient: CloudflareApiClient | undefined =
    clientOrOptions && "verifyTokenAndPermissions" in clientOrOptions
      ? clientOrOptions
      : (clientOrOptions as { client?: CloudflareApiClient } | undefined)?.client;
  if (!apiClient) {
    throw new Error(
      "verifyCloudflareToken needs a Cloudflare client: the HTTP client in production, the fake in tests. A token is never judged by its spelling outside the fake.",
    );
  }
  const trimmedToken = token.trim();
  const remediationUrl = CLOUDFLARE_SCOPED_TOKEN_TEMPLATE_URL;

  const normalizedRequestedAccount = requestedAccountId && requestedAccountId.trim().length > 0 ? requestedAccountId.trim().toLowerCase() : undefined;

  let resolvedEntry: RegisteredMockToken | undefined;

  if (apiClient instanceof MockCloudflareControlPlane) {
    resolvedEntry = apiClient.getRegisteredToken(trimmedToken);
    if (!resolvedEntry && !apiClient.hasRegisteredTokens()) {
      const synth = synthesizeDeterministicTokenEntry(trimmedToken, normalizedRequestedAccount);
      if (synth) {
        resolvedEntry = synth;
      }
    }
    const targetAcct = normalizedRequestedAccount ?? resolvedEntry?.accountId ?? "00000000000000000000000000000000";
    await apiClient.verifyTokenAndPermissions(targetAcct, trimmedToken);
  } else {
    if (!normalizedRequestedAccount) {
      return inactiveTokenReport("invalid", "A Cloudflare account id is required: the token is verified against that account.");
    }
    const targetAcct = normalizedRequestedAccount;
    const check = await apiClient.verifyTokenAndPermissions(targetAcct, trimmedToken);
    const permissions: CloudflarePermissionReportItem[] = PERMISSION_META.map((meta) => {
      const permState = check.permissions[meta.label];
      const granted = Boolean(permState?.granted);
      return {
        id: meta.id,
        label: meta.label,
        required: true,
        granted,
        remediationUrl,
        ...(granted
          ? {
              ...(permState?.confirmed !== undefined ? { confirmed: permState.confirmed } : {}),
              ...(permState?.confirmed === false && permState.message ? { note: permState.message } : {}),
            }
          : {
              plainError: permState?.message ?? meta.missingDiagnostic,
            }),
      };
    });
    const unconfirmedLabels = permissions.filter((p) => p.granted && p.confirmed === false).map((p) => p.label);
    const missingPermissionIds = permissions.filter((p) => !p.granted).map((p) => p.id);
    const missingPermissionLabels = permissions.filter((p) => !p.granted).map((p) => p.label);
    return {
      ...(check.verifiedBy ? { verifiedBy: check.verifiedBy } : {}),
      ok: check.valid,
      status: check.status,
      isGlobalApiKey: check.isGlobalApiKey,
      accountId: check.account?.id,
      accountName: check.account?.name,
      accounts: check.account
        ? [
            {
              id: check.account.id,
              name: check.account.name,
              subdomain: check.account.subdomain,
            },
          ]
        : [],
      permissions,
      missingPermissionIds,
      missingPermissionLabels,
      remediationUrl,
      summaryMessage: check.valid
        ? unconfirmedLabels.length > 0
          ? `Connected to ${check.account?.name ?? "Cloudflare"} (${check.account?.id ?? targetAcct}) — read access shown for all 4 permissions; ${unconfirmedLabels.join(", ")} will be confirmed by the first deploy (this token cannot read its own policies).`
          : `Connected to ${check.account?.name ?? "Cloudflare"} (${check.account?.id ?? targetAcct}) — all 4 required permissions verified.`
        : check.isGlobalApiKey
          ? "Legacy Global API Key rejected — create a least-privilege scoped API token instead."
          : check.status !== "active"
            ? "Token is invalid or expired — Reconnect"
            : `Missing required permissions: ${missingPermissionLabels.join(", ")}`,
    };
  }

  if (!resolvedEntry) {
    const permissions: CloudflarePermissionReportItem[] = PERMISSION_META.map((meta) => ({
      id: meta.id,
      label: meta.label,
      required: true,
      granted: false,
      remediationUrl,
      plainError: "Token is invalid or expired — Reconnect",
    }));
    return {
      ok: false,
      status: "invalid",
      isGlobalApiKey: false,
      permissions,
      missingPermissionIds: permissions.map((p) => p.id),
      missingPermissionLabels: permissions.map((p) => p.label),
      remediationUrl,
      summaryMessage: "Token is invalid or expired — Reconnect",
    };
  }

  if (resolvedEntry.isGlobalApiKey) {
    const permissions: CloudflarePermissionReportItem[] = PERMISSION_META.map((meta) => ({
      id: meta.id,
      label: meta.label,
      required: true,
      granted: false,
      remediationUrl,
      plainError: "Over-broad Global API Key rejected; create a scoped API token instead.",
    }));
    return {
      ok: false,
      status: "invalid",
      isGlobalApiKey: true,
      permissions,
      missingPermissionIds: permissions.map((p) => p.id),
      missingPermissionLabels: permissions.map((p) => p.label),
      remediationUrl,
      summaryMessage: "Over-broad Global API Key rejected; create a scoped API token instead.",
    };
  }

  if (resolvedEntry.status !== "active") {
    const permissions: CloudflarePermissionReportItem[] = PERMISSION_META.map((meta) => ({
      id: meta.id,
      label: meta.label,
      required: true,
      granted: false,
      remediationUrl,
      plainError: "Token is invalid or expired — Reconnect",
    }));
    return {
      ok: false,
      status: resolvedEntry.status,
      isGlobalApiKey: false,
      permissions,
      missingPermissionIds: permissions.map((p) => p.id),
      missingPermissionLabels: permissions.map((p) => p.label),
      remediationUrl,
      summaryMessage: "Token is invalid or expired — Reconnect",
    };
  }

  const availableAccounts: CloudflareAccountSummary[] =
    resolvedEntry.accounts && resolvedEntry.accounts.length > 0
      ? resolvedEntry.accounts
      : [
          {
            id: resolvedEntry.accountId,
            name: resolvedEntry.accountName,
            subdomain: resolvedEntry.subdomain,
          },
        ];

  const wrongAccount = Boolean(normalizedRequestedAccount) && !availableAccounts.some((a) => a.id === normalizedRequestedAccount);

  if (wrongAccount) {
    const permissions: CloudflarePermissionReportItem[] = PERMISSION_META.map((meta) => ({
      id: meta.id,
      label: meta.label,
      required: true,
      granted: false,
      remediationUrl,
      plainError: `Token does not grant access to account ${normalizedRequestedAccount}.`,
    }));
    return {
      ok: false,
      status: "invalid",
      isGlobalApiKey: false,
      accounts: availableAccounts,
      permissions,
      missingPermissionIds: permissions.map((p) => p.id),
      missingPermissionLabels: permissions.map((p) => p.label),
      remediationUrl,
      summaryMessage: `Token is not authorized for Cloudflare account ${normalizedRequestedAccount}.`,
    };
  }

  const selectedAccount =
    (normalizedRequestedAccount ? availableAccounts.find((a) => a.id === normalizedRequestedAccount) : undefined) ?? availableAccounts[0]!;

  const permissions: CloudflarePermissionReportItem[] = PERMISSION_META.map((meta) => {
    const granted = resolvedEntry.permissions.includes(meta.label);
    return {
      id: meta.id,
      label: meta.label,
      required: true,
      granted,
      remediationUrl,
      ...(granted ? {} : { plainError: meta.missingDiagnostic }),
    };
  });

  const missingPermissionIds = permissions.filter((p) => !p.granted).map((p) => p.id);
  const missingPermissionLabels = permissions.filter((p) => !p.granted).map((p) => p.label);
  const ok = missingPermissionIds.length === 0;

  return {
    ok,
    status: "active",
    isGlobalApiKey: false,
    accountId: selectedAccount.id,
    accountName: selectedAccount.name,
    accounts: availableAccounts,
    permissions,
    missingPermissionIds,
    missingPermissionLabels,
    remediationUrl,
    summaryMessage: ok
      ? `Account found (${selectedAccount.name}) — all 4 required permissions verified.`
      : `Missing required permissions: ${missingPermissionLabels.map((l) => `${l} missing ✕`).join(", ")}`,
  };
}
