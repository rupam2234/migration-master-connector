import type { ActionFunctionArgs } from "react-router";
import { mmErrorResponse, verifyMmRequest } from "../services/auth/verify-mm-request.server";
import { processImportJob } from "../services/import/import-jobs.server";

export async function action({ request, params }: ActionFunctionArgs) {
  const verification = await verifyMmRequest(request);
  if (!verification.ok) return mmErrorResponse(verification);
  const jobId = params.jobId;
  if (!jobId) return new Response(JSON.stringify({ error: { code: "JOB_ID_REQUIRED", message: "jobId is required" } }), { status: 400, headers: { "Content-Type": "application/json" } });
  try {
    const job = await processImportJob({ jobId, connection: verification.connection });
    return new Response(JSON.stringify({ job }), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (error) {
    return new Response(JSON.stringify({ error: { code: "IMPORT_PROCESS_FAILED", message: error instanceof Error ? error.message : "Unable to process import job" } }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
}
