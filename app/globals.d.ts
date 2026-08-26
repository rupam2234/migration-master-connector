declare module "*.css";

// Shopify Admin UI custom elements not covered by bundled component types.
declare namespace JSX {
    interface IntrinsicElements {
        "s-app-nav": React.DetailedHTMLProps<
            React.HTMLAttributes<HTMLElement>,
            HTMLElement
        >;
        "s-link": React.DetailedHTMLProps<
            React.HTMLAttributes<HTMLAnchorElement> & { href?: string },
            HTMLAnchorElement
        >;
    }
}
