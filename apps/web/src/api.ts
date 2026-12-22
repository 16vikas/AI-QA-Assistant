import type {
  ApplicationSettings,
  AssignedUserStory,
  BugReportDraft,
  QaDashboardMetrics,
  QaReview,
  QaReviewVersion,
  ReleaseQaReport,
} from "@ai-qa-assistant/shared";

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly upstreamStatus?: number,
    readonly retryable = false,
    readonly diagnosticCode?: string,
    readonly provider?: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export type StoredReview = QaReviewVersion;

export interface DashboardResponse {
  metrics: QaDashboardMetrics;
  source: string;
  azureDevOps: {
    connectionState: string;
    liveExecutionDataAvailable: boolean;
    message: string;
  };
}

export interface StoryListResponse {
  items: AssignedUserStory[];
  source: string;
  connectionState: string;
  lastSyncedAt: string | null;
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl}/api${path}`, {
      method: options.method ?? "GET",
      headers: options.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new Error("Could not reach the API. Check that the backend is running and CORS allows this frontend.");
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`The API returned an invalid response (${response.status}).`);
  }
  if (!response.ok) {
    const body = typeof payload === "object" && payload !== null ? payload : {};
    const message = "error" in body && typeof body.error === "string"
      ? body.error
      : `The request failed (${response.status}).`;
    const code = "code" in body && typeof body.code === "string" ? body.code : "request_failed";
    const upstreamStatus = "upstreamStatus" in body && typeof body.upstreamStatus === "number"
      ? body.upstreamStatus
      : undefined;
    const retryable = "retryable" in body && body.retryable === true;
    const diagnosticCode = "diagnosticCode" in body && typeof body.diagnosticCode === "string"
      ? body.diagnosticCode
      : undefined;
    const provider = "provider" in body && typeof body.provider === "string"
      ? body.provider
      : undefined;
    throw new ApiRequestError(message, response.status, code, upstreamStatus, retryable, diagnosticCode, provider);
  }
  return payload as T;
}

export type {
  ApplicationSettings,
  AssignedUserStory,
  BugReportDraft,
  QaDashboardMetrics,
  QaReview,
  QaReviewVersion,
  ReleaseQaReport,
};
