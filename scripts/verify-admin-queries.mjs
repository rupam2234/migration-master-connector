// Validates the connector's GraphQL documents against Shopify's published
// Admin API schema for the pinned version. Run with:
//   node scripts/verify-admin-queries.mjs
// Add --inspect to print what the schema actually exposes for the payload and
// media types this service depends on.
import { readFileSync } from "node:fs";
import { buildClientSchema, parse, validate } from "graphql";

const ENDPOINT =
  process.env.SHOPIFY_SCHEMA_ENDPOINT ??
  "https://shopify.dev/admin-graphql-direct-proxy/2026-07";

const source = readFileSync(
  new URL("../app/services/import/import-jobs.server.ts", import.meta.url),
  "utf8",
);

// Pull every `#graphql` template literal out of the connector source.
const documents = [];
for (const match of source.matchAll(/`#graphql\s*\n([\s\S]*?)`/g)) {
  const body = match[1];
  const name = body.match(/(?:query|mutation)\s+(\w+)/)?.[1] ?? "anonymous";
  documents.push({ name, body });
}
if (documents.length === 0) {
  console.error("No #graphql documents found in import-jobs.server.ts");
  process.exit(1);
}

const INTROSPECTION_QUERY = `{
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types { ...FullType }
    directives { name locations args { ...InputValue } }
  }
}
fragment FullType on __Type {
  kind
  name
  fields(includeDeprecated: true) { name args { ...InputValue } type { ...TypeRef } }
  inputFields { ...InputValue }
  interfaces { ...TypeRef }
  enumValues(includeDeprecated: true) { name }
  possibleTypes { ...TypeRef }
}
fragment InputValue on __InputValue { name type { ...TypeRef } defaultValue }
fragment TypeRef on __Type {
  kind
  name
  ofType { kind name ofType { kind name ofType { kind name ofType { kind name
    ofType { kind name ofType { kind name ofType { kind name } } } } } } }
}`;

// The docs endpoint is a shared public proxy that intermittently 502s, so the
// introspection is retried before this check is allowed to fail.
const fetchIntrospection = async () => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: INTROSPECTION_QUERY }),
      });
      if (response.ok) return response.json();
      if (attempt >= 4) {
        console.error(`${ENDPOINT} responded ${response.status}`);
        process.exit(1);
      }
    } catch (error) {
      if (attempt >= 4) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
  }
};

const introspection = await fetchIntrospection();
if (introspection.errors?.length) {
  console.error("Introspection failed:", introspection.errors);
  process.exit(1);
}
const schema = buildClientSchema(introspection.data);

if (process.argv.includes("--inspect")) {
  for (const typeName of [
    "ProductUpdatePayload",
    "ProductCreateMediaPayload",
    "MediaImage",
    "Media",
    "MediaUserError",
  ]) {
    const type = schema.getType(typeName);
    console.log(`\n== ${typeName} ==`);
    if (!type || !("getFields" in type)) {
      console.log("  (not found)");
      continue;
    }
    console.log(
      Object.values(type.getFields())
        .map((field) => field.name)
        .join(", "),
    );
  }
  for (const mutationName of ["productSet", "productCreate", "productUpdate"]) {
    const type = schema.getMutationType();
    const field = type?.getFields()?.[mutationName];
    console.log(`\n== ${mutationName} ==`);
    if (!field) {
      console.log("  (not found)");
      continue;
    }
    for (const arg of field.args) {
      console.log(`  arg ${arg.name}: ${arg.type}`);
    }
  }

  // The connector builds its productSet input by hand, so the exact field names
  // it emits are checked against the schema rather than trusted.
  for (const inputName of [
    "ProductSetInput",
    "ProductSetVariantInput",
    "ProductSetOptionInput",
    "ProductSetOptionValueInput",
  ]) {
    const type = schema.getType(inputName);
    console.log(`\n== ${inputName} ==`);
    if (!type || !("getFields" in type)) {
      console.log("  (not found)");
      continue;
    }
    console.log(
      Object.values(type.getFields())
        .map((field) => field.name)
        .join(", "),
    );
  }
  process.exit(0);
}

let failed = 0;
for (const { name, body } of documents) {
  const errors = validate(schema, parse(body));
  if (errors.length === 0) {
    console.log(`  ok    ${name}`);
    continue;
  }
  failed += 1;
  console.log(`  FAIL  ${name}`);
  for (const error of errors) console.log(`        ${error.message}`);
}
console.log(
  failed === 0
    ? `\nAll ${documents.length} documents are valid against the schema.`
    : `\n${failed} of ${documents.length} documents are invalid.`,
);
process.exit(failed === 0 ? 0 : 1);
