// Validates the connector's GraphQL documents against Shopify's published
// Admin API schema for the pinned version. Run with:
//   node scripts/verify-admin-queries.mjs
// Add --inspect to print what the schema actually exposes for the payload and
// media types this service depends on.
import { readFileSync, readdirSync } from "node:fs";
import { buildClientSchema, parse, validate } from "graphql";

const ENDPOINT =
  process.env.SHOPIFY_SCHEMA_ENDPOINT ??
  "https://shopify.dev/admin-graphql-direct-proxy/2026-07";

// Every connector source that can contain a GraphQL document. The product
// pipeline lives in one file, but each resource writer has its own, and an
// unvalidated document is a mutation that only fails on a merchant's live store.
const SOURCE_DIR = new URL("../app/services/import/", import.meta.url);
const ROUTES_DIR = new URL("../app/routes/", import.meta.url);
/**
 * Every connector source that can contain a GraphQL document. The product
 * pipeline lives in one file, each resource writer has its own, and the
 * read-only proxy routes (locations, blogs) define their own queries too — an
 * unvalidated document is a mutation or query that only fails on a live store.
 *
 * `recursive: true` is required: without it readdirSync returns the directory
 * itself rather than its contents, so every writer would be silently skipped.
 */
const sourceFiles = [
  new URL("import-jobs.server.ts", SOURCE_DIR),
  new URL("writer-shared.ts", SOURCE_DIR),
  ...readdirSync(SOURCE_DIR, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts") && file.replace(/\\/g, "/").includes("writers/"))
    .map((file) => new URL(file, SOURCE_DIR)),
  ...readdirSync(ROUTES_DIR)
    .map(String)
    .filter((file) => file.startsWith("api.mm.v1.") && file.endsWith(".tsx"))
    .map((file) => new URL(file, ROUTES_DIR)),
];

// Pull every `#graphql` template literal out of the connector sources.
const documents = [];
for (const file of sourceFiles) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(/`#graphql\s*\n([\s\S]*?)`/g)) {
    const body = match[1];
    const name = body.match(/(?:query|mutation)\s+(\w+)/)?.[1] ?? "anonymous";
    documents.push({ name, body, file: file.pathname.split("/").slice(-2).join("/") });
  }
}
if (documents.length === 0) {
  console.error("No #graphql documents found in the connector import sources");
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

/**
 * Prints the real shape of the mutations a new resource writer needs.
 *
 * The Admin API renames and reshapes these regularly — `collectionSet` does not
 * exist in the 2026-07 schema this service pins, so the create/update pair has
 * to be chosen from the published schema rather than from memory.
 *
 *   node scripts/verify-admin-queries.mjs --inspect-resource collection
 */
if (process.argv.includes("--inspect-resource")) {
  const at = process.argv.indexOf("--inspect-resource");
  const needle = (process.argv[at + 1] ?? "").toLowerCase();
  const mutations = schema.getMutationType().getFields();
  const matches = Object.keys(mutations).filter(
    (name) =>
      needle === "" ||
      name.toLowerCase().includes(needle) ||
      (mutations[name].args ?? []).some((arg) =>
        arg.type.toString().toLowerCase().includes(needle),
      ),
  );
  console.log(`\n== mutations matching "${needle}" ==`);
  for (const name of matches) {
    console.log(`\n${name}`);
    for (const arg of mutations[name].args) console.log(`  arg ${arg.name}: ${arg.type}`);
  }
  const types = Object.values(schema.getTypeMap())
    .filter(
      (type) =>
        needle &&
        type.name.toLowerCase().includes(needle) &&
        "getFields" in type &&
        type.getFields(),
    )
    .slice(0, 12);
  if (types.length) console.log(`\n== types matching "${needle}" ==`);
  for (const type of types) {
    console.log(`\n${type.name}`);
    console.log(`  ${Object.values(type.getFields()).map((f) => f.name).join(", ")}`);
  }
  process.exit(0);
}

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
for (const { name, body, file } of documents) {
  const errors = validate(schema, parse(body));
  if (errors.length === 0) {
    console.log(`  ok    ${name}`);
    continue;
  }
  failed += 1;
  // The file is printed so an invalid document can be traced to its writer; two
  // writers may legitimately define a document with the same operation name.
  console.log(`  FAIL  ${name}  (${file})`);
  for (const error of errors) console.log(`        ${error.message}`);
}
console.log(
  failed === 0
    ? `\nAll ${documents.length} documents are valid against the schema.`
    : `\n${failed} of ${documents.length} documents are invalid.`,
);
process.exit(failed === 0 ? 0 : 1);
