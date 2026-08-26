import type {
  HeadersFunction,
  LoaderFunctionArgs,
  ActionFunctionArgs,
} from "react-router";
import { data, useFetcher, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  activateReverseChannelForShop,
  getOutboundConnectionForShop,
  getReverseChannelForShop,
} from "../services/connection/connection.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const [outbound, reverse] = await Promise.all([
    getOutboundConnectionForShop(session.shop),
    getReverseChannelForShop(session.shop),
  ]);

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
  };
};

/**
 * Merchant-initiated activation fallback. Normally app.tsx flips the
 * PENDING project via the mm_connect cookie; browsers with strict
 * third-party-cookie policies can drop it mid-OAuth, so this explicit
 * in-admin consent is the deterministic safety net (see
 * activateReverseChannelForShop docs for the exactly-one guard).
 */
export async function action({ request }: ActionFunctionArgs) {
  const { session } = await authenticate.admin(request);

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
  } = useLoaderData<typeof loader>();

  // Activation fallback (cookie may have been dropped by the browser).
  const fetcher = useFetcher();
  const fallbackState = (fetcher.data as { activated?: boolean } | undefined)
    ?.activated;

  const outboundConnected = outboundStatus === "CONNECTED";
  const reverseActive =
    reverseStatus === "CONNECTED" && reverseSecretConfigured;
  const dashboardUrl = `https://migrationmaster.online/dashboard/${encodeURIComponent(shop)}`;

  return (
    <s-page heading="Migration Master">
      <s-section heading="Connection overview">
        <s-paragraph>
          This store is linked to Migration Master through two secure channels.
          Manage both from your Migration Master dashboard.
        </s-paragraph>

        <s-box paddingBlockStart="base">
          <s-stack gap="base">
            {/* Outbound: data access */}
            {outboundConnected ? (
              <StatusBanner tone="success">
                Data access active — Migration Master can securely read this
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
                Import channel active — WordPress content can be imported into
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
              <s-text tone="neutral">
                Connection hand-off not completed?
              </s-text>
              <s-text>
                Some browsers block third-party cookies during installation.
                Activating here confirms you want this store linked to
                Migration Master imports.
              </s-text>
              {fallbackState === false ? (
                <s-banner tone="warning">
                  Could not activate automatically — multiple pending projects
                  are targeting this store. Finish each one via its Connect
                  Shopify link on the Migration Master dashboard.
                </s-banner>
              ) : null}
              <s-button
                variant="primary"
                disabled={fetcher.state !== "idle"}
                onClick={() => {
                  if (fetcher.state === "idle") {
                    fetcher.submit(null, { method: "post" });
                  }
                }}
              >
                {fetcher.state !== "idle"
                  ? "Activating…"
                  : "Activate import channel"}
              </s-button>
            </s-stack>
          </s-box>
        )}

        <s-box paddingBlockStart="base">
          <s-stack gap="small">
            <s-text tone="neutral">Store</s-text>
            <s-text>{shop}</s-text>
            {reverseConnectionId && (
              <>
                <s-text tone="neutral">Import project ID</s-text>
                <s-text>{reverseConnectionId}</s-text>
              </>
            )}
          </s-stack>
        </s-box>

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
          Every request between Migration Master and your store is
          cryptographically signed and verified. Secrets are never displayed or
          stored in your browser.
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
        </s-unordered-list>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
