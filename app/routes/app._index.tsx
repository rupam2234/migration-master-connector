import type { Route } from "./+types/app._index";
import { data, useFetcher, useLoaderData } from "react-router";
import { useEffect, useState } from "react";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  activateReverseChannelForShop,
  getCredentialByConnectionId,
  getImportJobsForConnection,
  getOutboundConnectionForShop,
  getReverseChannelForShop,
  regenerateChannelSecret,
} from "../services/connection/connection.server";
import {
  formatRelativeTime,
  IMPORT_JOB_LOG_LIMIT,
  jobFailure,
  jobResultCounts,
  jobStatusTone,
  resourceLabel,
  summarizeResult,
  truncate,
} from "../services/import/job-log";

// The channel secret section is intentionally hidden while the Migration Master
// dashboard remains the supported way to view and rotate the secret. The
// reveal/regenerate actions, fetchers and handlers stay wired up — the section
// is simply not rendered — so the function keeps working if this is turned off.
const HIDE_CHANNEL_SECRET_SECTION = true;

export const loader = async ({ request }: Route.LoaderArgs) => {
  const { session } = await authenticate.admin(request);

  const [outbound, reverse] = await Promise.all([
    getOutboundConnectionForShop(session.shop),
    getReverseChannelForShop(session.shop),
  ]);

  // Fetch import jobs only when we have a connection ID — avoids a wasted
  // query when no import project exists yet.
  let jobs: Array<{
    id: string;
    resource: string;
    status: string;
    totalItems: number;
    processed: number;
    succeeded: number;
    failed: number;
    skipped: number;
    updated: number;
    verifying: number;
    error: string | null;
    createdAt: Date;
    items: Array<{
      externalId: string;
      status: string;
      stage: string | null;
      error: string | null;
      shopifyId: string | null;
    }>;
  }> = [];
  if (reverse?.connectionId) {
    jobs = await getImportJobsForConnection(reverse.connectionId, {
      limit: IMPORT_JOB_LOG_LIMIT,
    });
  }

  return {
    shop: session.shop,
    // Outbound flow (existing): Shopify data access for the SaaS.
    outboundStatus: outbound?.status ?? "NOT_CONNECTED",
    // Reverse flow (new): WordPress -> Shopify import channel. The channel is
    // only truly active when the project is CONNECTED *and* the SaaS has
    // written destination_credentials.channelSecret — without it, signed
    // imports cannot authenticate.
    reverseStatus: reverse?.destinationStatus ?? "NOT_CONNECTED",
    reverseSecretConfigured: Boolean(reverse?.secret),
    reverseConnectionId: reverse?.connectionId ?? null,
    reverseJobs: jobs,
  };
};

/**
 * Merchant-initiated activation fallback. Normally app.tsx flips the
 * PENDING project via the mm_connect cookie; browsers with strict
 * third-party-cookie policies can drop it mid-OAuth, so this explicit
 * in-admin consent is the deterministic safety net (see
 * activateReverseChannelForShop docs for the exactly-one guard).
 */
export async function action({ request }: Route.ActionArgs) {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  const action = formData.get("action");

  // ── Secret management ────────────────────────────────────────────────
  if (action === "reveal-secret") {
    const connectionId = formData.get("connectionId") as string;
    const secret = await getCredentialByConnectionId(connectionId);
    return data(
      { revealedSecret: secret?.secret ?? null },
      { status: secret ? 200 : 404 },
    );
  }

  if (action === "regenerate-secret") {
    const connectionId = formData.get("connectionId") as string;
    const newSecret = await regenerateChannelSecret(connectionId);
    return data({ newSecret }, { status: newSecret ? 200 : 404 });
  }

  // ── Channel activation (existing) ────────────────────────────────────
  const activated = await activateReverseChannelForShop(session.shop);
  return data({ activated }, { status: activated ? 200 : 409 });
}

function StatusBanner({
  tone,
  children,
}: {
  tone: "success" | "warning" | "info";
  children: string;
}) {
  return <s-banner tone={tone}>{children}</s-banner>;
}

export default function Index() {
  const {
    shop,
    outboundStatus,
    reverseStatus,
    reverseSecretConfigured,
    reverseConnectionId,
    reverseJobs,
  } = useLoaderData<typeof loader>();

  // Activation fallback (cookie may have been dropped by the browser).
  const activationFetcher = useFetcher();
  const fallbackState = (
    activationFetcher.data as { activated?: boolean } | undefined
  )?.activated;

  // Secret management (reveal / regenerate).
  const secretFetcher = useFetcher();
  const secretResult = secretFetcher.data as
    { revealedSecret?: string | null; newSecret?: string | null } | undefined;
  const [revealedSecret, setRevealedSecret] = useState<string | null>(
    secretResult?.revealedSecret ?? null,
  );
  const [showSecret, setShowSecret] = useState(false);

  // When a reveal/regenerate completes, update the revealed secret.
  if (secretResult?.newSecret) {
    setRevealedSecret(secretResult.newSecret);
    setShowSecret(true);
  }

  // Jobs dashboard — auto-refresh while any job is running.
  const jobsFetcher = useFetcher();
  const [jobsPollTimer, setJobsPollTimer] = useState<ReturnType<
    typeof setTimeout
  > | null>(null);

  const hasRunningJobs = reverseJobs.some(
    (job) => job.status === "QUEUED" || job.status === "RUNNING",
  );

  // Start polling when jobs are running; stop when all are terminal.
  useEffect(() => {
    if (jobsPollTimer) {
      clearTimeout(jobsPollTimer);
      setJobsPollTimer(null);
    }
    if (!hasRunningJobs) return;
    const timer = setTimeout(() => {
      jobsFetcher.submit(null, { method: "get" });
    }, 3000);
    setJobsPollTimer(timer);
    return () => clearTimeout(timer);
  }, [hasRunningJobs, reverseJobs, jobsFetcher]);

  // When a refetch returns, restart polling if jobs are still running.
  useEffect(() => {
    if (jobsFetcher.state === "idle" && hasRunningJobs) {
      const timer = setTimeout(() => {
        jobsFetcher.submit(null, { method: "get" });
      }, 3000);
      setJobsPollTimer(timer);
      return () => clearTimeout(timer);
    }
    return () => {};
  }, [jobsFetcher.state, hasRunningJobs]);

  // The "started" column reads "3m ago", which is relative to the browser's
  // clock and so can only be produced on the client. Until it is, the column
  // shows a placeholder: a server-rendered value would be baked into the HTML
  // with the server's clock and then disagree with the browser on hydration.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    const timer = setInterval(update, 60_000);
    return () => clearInterval(timer);
  }, []);

  const outboundConnected = outboundStatus === "CONNECTED";
  const reverseActive =
    reverseStatus === "CONNECTED" && reverseSecretConfigured;
  // A store that is already linked is not an un-linked store waiting on OAuth —
  // the failure path should reflect that instead of sounding like a dead end.
  const storeLinked = outboundConnected;
  const dashboardUrl = `https://migrationmaster.online/dashboard/${encodeURIComponent(shop)}`;

  return (
    <s-page heading="Migration Master">
      <s-section heading="Connection overview">
        <s-paragraph>
          This store is linked to Migration Master for secured import and export
          channel.
        </s-paragraph>

        <s-box paddingBlockStart="base">
          <s-stack gap="base">
            {/* Outbound: data access */}
            {outboundConnected ? (
              <StatusBanner tone="success">
                Data access active. Migration Master can securely read this
                store's products, pages, blogs, and files.
              </StatusBanner>
            ) : (
              <StatusBanner tone="warning">
                Data access not connected. Start the connection from your
                Migration Master dashboard.
              </StatusBanner>
            )}

            {/* Reverse: content imports */}
            {reverseActive ? (
              <StatusBanner tone="success">
                Import channel active. WordPress content can be imported into
                this store. All imports are verified and logged.
              </StatusBanner>
            ) : reverseStatus === "CONNECTED" ? (
              <StatusBanner tone="warning">
                Import project linked, but its signing credential is not
                configured yet. Finish setup in Migration Master to activate
                imports.
              </StatusBanner>
            ) : reverseStatus === "PENDING" ? (
              <StatusBanner tone="info">
                {reverseSecretConfigured
                  ? "An import project is awaiting connection. Approving access below connects it automatically."
                  : "An import project is awaiting connection, but its signing credential is not provisioned yet. Finish setup in Migration Master first."}
              </StatusBanner>
            ) : (
              <StatusBanner tone="info">
                No import project yet. Create a WordPress-to-Shopify project in
                Migration Master to enable content imports.
              </StatusBanner>
            )}
          </s-stack>
        </s-box>

        {/* Deterministic activation path: shown only while a pending,
            fully-provisioned project exists. If the cookie survived OAuth,
            the flip already happened server-side and this section never
            renders because reverseStatus became CONNECTED. */}
        {reverseStatus === "PENDING" && reverseSecretConfigured && (
          <s-box paddingBlockStart="base">
            <s-stack gap="small">
              <s-text tone="neutral">Connection hand-off not completed?</s-text>
              <s-text>
                Some browsers block third-party cookies during installation.
                Activating here confirms you want this store linked to Migration
                Master imports.
              </s-text>
              {fallbackState === false ? (
                storeLinked ? (
                  // The store is linked already — show the connected state
                  // instead of a warning about ambiguous projects.
                  <s-banner tone="success">
                    Connected. This store is already linked to Migration Master.
                  </s-banner>
                ) : (
                  <s-banner tone="warning">
                    Could not activate automatically, multiple pending projects
                    are targeting this store. Finish each one via its Connect
                    Shopify link on the Migration Master dashboard.
                  </s-banner>
                )
              ) : null}
              <s-button
                variant="primary"
                disabled={activationFetcher.state !== "idle"}
                onClick={() => {
                  if (activationFetcher.state === "idle") {
                    activationFetcher.submit(null, { method: "post" });
                  }
                }}
              >
                {activationFetcher.state !== "idle"
                  ? "Activating…"
                  : "Activate import channel"}
              </s-button>
            </s-stack>
          </s-box>
        )}

        {/* The store domain and the import project ID are deliberately not
            shown: the merchant is already looking at their own store, and the
            project ID is an internal handle that only the dashboard needs. */}

        {/* Channel secret management — only when a connection exists. */}
        {!HIDE_CHANNEL_SECRET_SECTION &&
          reverseConnectionId &&
          reverseSecretConfigured && (
            <s-box paddingBlockStart="base">
              <s-stack gap="small">
                <s-text tone="neutral">Channel secret</s-text>
                <s-text>
                  HMAC signing key used to authenticate Migration Master import
                  requests. Shown once. Copy it now.
                </s-text>
                <s-stack gap="small" direction="inline">
                  {showSecret && revealedSecret ? (
                    <>
                      <s-text tone="critical">{revealedSecret}</s-text>
                      <s-button
                        variant="secondary"
                        onClick={() => setShowSecret(false)}
                      >
                        Hide secret
                      </s-button>
                    </>
                  ) : (
                    <s-button
                      variant="secondary"
                      disabled={secretFetcher.state !== "idle"}
                      onClick={() => {
                        if (secretFetcher.state === "idle") {
                          secretFetcher.submit(
                            {
                              action: "reveal-secret",
                              connectionId: reverseConnectionId,
                            },
                            { method: "post" },
                          );
                        }
                      }}
                    >
                      {secretFetcher.state !== "idle"
                        ? "Loading…"
                        : "Show secret"}
                    </s-button>
                  )}
                  <s-button
                    variant="secondary"
                    disabled={secretFetcher.state !== "idle"}
                    onClick={() => {
                      if (secretFetcher.state === "idle") {
                        secretFetcher.submit(
                          {
                            action: "regenerate-secret",
                            connectionId: reverseConnectionId,
                          },
                          { method: "post" },
                        );
                      }
                    }}
                  >
                    {secretFetcher.state !== "idle"
                      ? "Regenerating…"
                      : "Regenerate secret"}
                  </s-button>
                  {showSecret && revealedSecret && (
                    <s-button
                      variant="secondary"
                      onClick={() => {
                        navigator.clipboard.writeText(revealedSecret);
                      }}
                    >
                      Copy
                    </s-button>
                  )}
                </s-stack>
              </s-stack>
            </s-box>
          )}

        {/* Jobs dashboard — import history and live progress. */}
        {reverseConnectionId && (
          <s-box paddingBlockStart="base">
            <s-stack gap="small">
              <s-text tone="neutral">Import jobs</s-text>
              {reverseJobs.length === 0 ? (
                <s-text tone="neutral">
                  No import jobs yet. Start an import from your Migration Master
                  dashboard.
                </s-text>
              ) : (
                <s-box paddingBlockStart="small">
                  {/*
                    "auto" is the responsive layout: a real table once the
                    panel is wide enough, and a stacked list on a narrow
                    screen (the embedded app can be opened in a side panel).
                  */}
                  <s-table variant="auto">
                    <s-table-header>
                      <s-table-header-row>
                        <s-table-cell>Resource</s-table-cell>
                        <s-table-cell>Status</s-table-cell>
                        <s-table-cell>Progress</s-table-cell>
                        <s-table-cell>Result</s-table-cell>
                        <s-table-cell>Started</s-table-cell>
                      </s-table-header-row>
                    </s-table-header>
                    <s-table-body>
                      {reverseJobs.map((job) => {
                        const failure = jobFailure(job);
                        const tone = jobStatusTone(job.status);
                        return (
                          <s-table-row key={job.id}>
                            <s-table-cell>
                              <s-text>{resourceLabel(job.resource)}</s-text>
                            </s-table-cell>
                            <s-table-cell>
                              <s-badge tone={tone}>{job.status}</s-badge>
                            </s-table-cell>
                            <s-table-cell>
                              <s-stack gap="small">
                                <s-text>
                                  {job.processed} / {job.totalItems}
                                </s-text>
                                <s-progress
                                  value={job.processed}
                                  max={Math.max(job.totalItems, 1)}
                                  tone={tone}
                                  accessibilityLabel={`${job.processed} of ${job.totalItems} items processed`}
                                />
                              </s-stack>
                            </s-table-cell>
                            <s-table-cell>
                              <s-text>
                                {summarizeResult(jobResultCounts(job))}
                              </s-text>
                              {failure ? (
                                // The full message is kept in the title so the
                                // row can stay short without losing the reason.
                                <span title={failure.message}>
                                  <s-text tone="critical">
                                    {truncate(failure.message)}
                                    {failure.remaining > 0
                                      ? ` (+${failure.remaining} more)`
                                      : ""}
                                  </s-text>
                                </span>
                              ) : null}
                            </s-table-cell>
                            <s-table-cell>
                              <s-text>
                                {now === null
                                  ? "—"
                                  : formatRelativeTime(job.createdAt, now)}
                              </s-text>
                            </s-table-cell>
                          </s-table-row>
                        );
                      })}
                    </s-table-body>
                  </s-table>
                </s-box>
              )}
            </s-stack>
          </s-box>
        )}
        {outboundConnected && (
          <s-box paddingBlockStart="large">
            <s-button variant="primary" href={dashboardUrl} target="_top">
              Open Migration Master Dashboard
            </s-button>
          </s-box>
        )}
      </s-section>

      <s-section slot="aside" heading="Security">
        <s-paragraph>
          Your store connection is secure. Your credentials remain private and
          are never exposed in your browser.
        </s-paragraph>
      </s-section>

      <s-section slot="aside" heading="Resources">
        <s-unordered-list>
          <s-list-item>
            <s-link href="https://migrationmaster.online/blog" target="_top">
              Guides & migration playbooks
            </s-link>
          </s-list-item>
          <s-list-item>
            <s-link href="https://migrationmaster.online" target="_top">
              Migration Master home
            </s-link>
          </s-list-item>
          <s-list-item>
            <s-link href="https://migrationmaster.online/privacy-policy" target="_top">
              Privacy Policy
            </s-link>
          </s-list-item>
        </s-unordered-list>
      </s-section>
    </s-page>
  );
}

export const headers: Route.HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
