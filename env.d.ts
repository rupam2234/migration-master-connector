/// <reference types="vite/client" />
/// <reference types="@react-router/node" />

/**
 * `s-progress` is missing from `@shopify/polaris-types`.
 *
 * The published types are a snapshot that predates the component, but the
 * Polaris web components bundle the embedded app loads from Shopify's CDN
 * ships it, so the element works at runtime and only the type checker needs
 * telling. Delete this block once the types package catches up.
 */
declare namespace JSX {
  interface IntrinsicElements {
    "s-progress": import("react").React.DetailedHTMLProps<
      import("react").React.HTMLAttributes<HTMLElement>,
      HTMLElement
    > & {
      value?: number;
      max?: number;
      tone?:
        | "auto"
        | "neutral"
        | "info"
        | "success"
        | "caution"
        | "warning"
        | "critical";
      accessibilityLabel?: string;
    };
  }
}
