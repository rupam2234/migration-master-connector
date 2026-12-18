import type { ActionFunctionArgs } from "react-router";
import {
  mmErrorResponse,
  verifyMmRequest,
} from "../services/auth/verify-mm-request.server";
import {
  acquireImportCapacity,
  importCapacityExceededResponse,
} from "../services/import/import-capacity.server";
import { processImportJob } from "../services/import/import-jobs.server";

/**
 * Processes one bounded slice of the job and returns the job with its per-item
 * progress, so the caller (the Migration Master SaaS) can drive the next slice
 * and render real, step-by-step status. A whole batch is never processed inside
 * a single request: that would outlive the serverless timeout and would only
 * ever be reported as a final result.
 */
export async function action({ request, params }: ActionFunctionArgs) {
  const verification = await verifyMmRequest(request);
  if (!verification.ok) return mmErrorResponse(verification);
  const jobId = params.jobId;
  if (!jobId)
    return new Response(
      JSON.stringify({
        error: { code: "JOB_ID_REQUIRED", message: "jobId is required" },
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  try {
    const capacity = await acquireImportCapacity({
      connectionId: verification.connection.connectionId,
      shopDomain: verification.connection.shopDomain,
      jobId,
    });
    if (!capacity.acquired) {
      return importCapacityExceededResponse();
    }

    try {
      const job = await processImportJob({
        jobId,
        connection: verification.connection,
      });
      return new Response(JSON.stringify({ job }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } finally {
      await capacity.release();
    }
  } catch (error) {
    return new Response(
      JSON.stringify({
        error: {
          code: "IMPORT_PROCESS_FAILED",
          message:
            error instanceof Error
              ? error.message
              : "Unable to process import job",
        },
      }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
}
