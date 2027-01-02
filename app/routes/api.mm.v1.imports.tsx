import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { mmErrorResponse, verifyMmRequest } from "../services/auth/verify-mm-request.server";
import { createImportJob, IdempotencyConflictError, getImportJob } from "../services/import/import-jobs.server";
import { isSupportedImportResource } from "../services/import/resource-registry";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export async function action({ request }: ActionFunctionArgs) {
  const bodyText = await request.clone().text();
  const verification = await verifyMmRequest(request);
  if (!verification.ok) return mmErrorResponse(verification);

  let body: {
    resource?: string;
    items?: Array<{ externalId: string; payload: Record<string, unknown> }>;
    idempotencyKey?: string;
  };
  try {
    body = JSON.parse(bodyText) as typeof body;
  } catch {
    return json({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const resource = String(body.resource ?? "");
  if (!isSupportedImportResource(resource) || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > 25) {
    return json({ error: { code: "INVALID_ITEMS", message: "Provide 1-25 items for a supported resource" } }, 400);
  }

  try {
    const { job, created } = await createImportJob({
      connection: verification.connection,
      resource,
      idempotencyKey: body.idempotencyKey,
      items: body.items,
    });
    const status = created ? 201 : 200;
    return json({ job, created }, status);
  } catch (error) {
    if (error instanceof IdempotencyConflictError) {
      return json({ error: { code: "IDEMPOTENCY_CONFLICT", message: error.message } }, 409);
    }
    console.error("create import job failed", error);
    return json({ error: { code: "IMPORT_JOB_CREATE_FAILED", message: "Unable to create import job" } }, 500);
  }
}

export async function loader({ request }: LoaderFunctionArgs) {
  const verification = await verifyMmRequest(request);
  if (!verification.ok) return mmErrorResponse(verification);
  const url = new URL(request.url);
  const jobId = url.searchParams.get("jobId");
  if (!jobId) return json({ error: { code: "JOB_ID_REQUIRED", message: "jobId is required" } }, 400);

  const job = await getImportJob(jobId, verification.connection.connectionId);
  return job ? json({ job }) : json({ error: { code: "JOB_NOT_FOUND", message: "Import job not found" } }, 404);
}
