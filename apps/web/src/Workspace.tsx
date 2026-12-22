import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  ApplicationSettings,
  AiProviderKind,
  AiProviderProfile,
  AiProviderSettings,
  AzureDevOpsSettings,
  AssignedUserStory,
  BugReportDraft,
  QaDashboardMetrics,
  QaReview,
  ReleaseQaReport,
  RequirementAnalysis,
  RequirementGap,
  TestCase,
  TestCaseReviewFinding,
  TestScenario,
} from "@ai-qa-assistant/shared";
import { apiRequest, ApiRequestError, type DashboardResponse, type StoredReview, type StoryListResponse } from "./api";
import { exportQaReviewToExcel, exportQaReviewsToExcel } from "./excel-export";
import { createQaSignOffDocx, type QaSignOffDocument } from "./qa-signoff-docx";

type PageId =
  | "dashboard"
  | "stories"
  | "analysis"
  | "scenarios"
  | "test-cases"
  | "test-review"
  | "execution"
  | "bug-assistant"
  | "bug-history"
  | "reports"
  | "sign-off"
  | "azure-settings"
  | "model-settings"
  | "user-settings";

type NotificationKind = "success" | "error" | "warning" | "info";

interface WorkspaceNotification {
  kind: NotificationKind;
  message: string;
  persistent: boolean;
}

const pageIds = new Set<PageId>([
  "dashboard",
  "stories",
  "analysis",
  "scenarios",
  "test-cases",
  "test-review",
  "execution",
  "bug-assistant",
  "bug-history",
  "reports",
  "sign-off",
  "azure-settings",
  "model-settings",
  "user-settings",
]);

function readWorkspaceLocation(): { page: PageId; storyIds: string[] } {
  const params = new URLSearchParams(window.location.search);
  const requestedPage = params.get("page");
  return {
    page: [...pageIds].find((candidate) => candidate === requestedPage) ?? "dashboard",
    storyIds: [...new Set(params.getAll("story").filter(Boolean))],
  };
}

function SecretField({
  label,
  value,
  onChange,
  configured = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  configured?: boolean;
}) {
  return (
    <label className="workspace-field">
      <span>{label}</span>
      <input
        type="password"
        autoComplete="new-password"
        value={value}
        placeholder={configured ? "Saved securely; enter a new value to rotate" : ""}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function workspaceUrl(page: PageId, storyIds: string[]): string {
  const url = new URL(window.location.href);
  url.search = "";
  url.searchParams.set("page", page);
  storyIds.forEach((storyId) => url.searchParams.append("story", storyId));
  return `${url.pathname}${url.search}${url.hash}`;
}

function formatDate(value?: string): string {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not recorded" : date.toLocaleString();
}

function validDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function statusLabel(status?: string): string {
  if (status === "approved") return "Approved";
  if (status === "rejected") return "Rejected";
  if (status === "in-review") return "Pending Review";
  if (status === "draft") return "Pending Review";
  return "Not Generated";
}

function scenarioStatus(scenarios: TestScenario[]): string {
  if (scenarios.length === 0) return "Not Generated";
  const clarificationCount = scenarios.filter((scenario) => scenario.requiresClarification).length;
  const approvedCount = scenarios.filter((scenario) => scenario.approvalStatus === "approved" && !scenario.requiresClarification).length;
  if (clarificationCount > 0) {
    return `Needs Clarification${approvedCount > 0 ? ` · ${approvedCount} of ${scenarios.length} Approved` : ""}`;
  }
  if (scenarios.some((scenario) => scenario.approvalStatus === "rejected")) return "Needs Changes";
  if (scenarios.every((scenario) => scenario.approvalStatus === "approved")) return "Approved";
  return approvedCount > 0 ? `${approvedCount} of ${scenarios.length} Approved` : "Pending Approval";
}

type ScenarioDraftFields = Omit<TestScenario, "id" | "approvalStatus">;

function emptyScenarioDraft(): ScenarioDraftFields {
  return {
    title: "",
    description: "",
    category: "positive",
    requiresClarification: false,
    requirementReference: "",
    priority: null,
    expectedOutcome: "",
    clarificationNote: "",
  };
}

function scenarioApprovalLabel(scenario: TestScenario): string {
  if (scenario.requiresClarification) return "Needs Clarification";
  if (scenario.approvalStatus === "approved") return "Approved";
  if (scenario.approvalStatus === "rejected") return "Needs Changes";
  return "Pending Review";
}

function analysisNeedsClarification(analysis: RequirementAnalysis): boolean {
  return analysis.gaps.length > 0 ||
    analysis.ambiguities.length > 0 ||
    analysis.missingRequirements.length > 0 ||
    analysis.questions.length > 0;
}

function testCasesAreCurrent(review: QaReview): boolean {
  if (!review.testCases.length || !review.workflowTimestamps?.testCasesGeneratedAt || review.testCasesStale) {
    return false;
  }
  const approvedIds = new Set(review.scenarios
    .filter((scenario) => scenario.approvalStatus === "approved" && !scenario.requiresClarification)
    .map((scenario) => scenario.id));
  return review.testCases.every((testCase) => approvedIds.has(testCase.scenarioId));
}

function latestRecord(records: Record<string, StoredReview[]>, storyId: string): StoredReview | null {
  return records[storyId]?.[0] ?? null;
}

function formatRequestError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (!(error instanceof ApiRequestError)) return error.message;
  const category: Record<string, string> = {
    insufficient_quota: "Insufficient AI usage quota",
    billing: "AI provider billing issue",
    rate_limit: "AI provider rate limit",
    invalid_credentials: "Invalid AI provider credentials",
    invalid_model: "Unsupported AI model",
    temporary_server_error: "Temporary AI provider error",
    connection_refused: "AI provider connection was refused",
    dns_error: "AI provider DNS lookup failed",
    tls_error: "AI provider TLS connection failed",
    timeout: "AI provider request timed out",
    network_error: "AI provider network failure",
    unavailable: "AI provider unavailable",
  };
  if (!category[error.code] && !error.provider && error.upstreamStatus === undefined) return error.message;
  const label = category[error.code] ?? `${error.provider ?? "AI provider"} request failed`;
  const status = error.upstreamStatus ?? error.status;
  const diagnostic = error.diagnosticCode ? ` · ${error.diagnosticCode}` : "";
  return `${label} (HTTP ${status}${diagnostic}): ${error.message}`;
}

const navigation: Array<{ group: string; items: Array<{ id: PageId; label: string }> }> = [
  { group: "WORKSPACE", items: [{ id: "dashboard", label: "Dashboard" }, { id: "stories", label: "Assigned User Stories" }] },
  { group: "AI QA WORKFLOWS", items: [
    { id: "analysis", label: "Requirement Analysis" },
    { id: "scenarios", label: "Scenario Generation" },
    { id: "test-cases", label: "Test Case Generation" },
    { id: "test-review", label: "Test Case Review" },
    { id: "bug-assistant", label: "AI Bug Assistant" },
  ] },
  { group: "MANAGEMENT", items: [
    { id: "bug-history", label: "Bug Draft History" },
    { id: "execution", label: "Test Execution / Azure Test Plans" },
    { id: "reports", label: "Progress & Release Reports" },
    { id: "sign-off", label: "QA Sign-off" },
  ] },
  { group: "SETTINGS", items: [
    { id: "azure-settings", label: "Azure DevOps Configuration" },
    { id: "model-settings", label: "AI Model Settings" },
    { id: "user-settings", label: "User Configuration" },
  ] },
];

const pageTitles: Record<PageId, string> = Object.fromEntries(
  navigation.flatMap((group) => group.items.map((item) => [item.id, item.label])),
) as Record<PageId, string>;

const emptyMetrics: QaDashboardMetrics = {
  assignedStories: 0,
  storiesAnalyzed: 0,
  storiesWithGeneratedTests: 0,
  storiesPendingReview: 0,
  storiesReadyForTesting: 0,
  savedBugDrafts: 0,
  testCaseCoveragePercent: null,
};

const emptyAnalysis = (): RequirementAnalysis => ({
  summary: "",
  gaps: [],
  businessRules: [],
  dependencies: [],
  validations: [],
  missingRequirements: [],
  ambiguities: [],
  questions: [],
  risks: [],
  recommendations: [],
});
const bugLevels = ["low", "medium", "high", "critical"] as const;
const aiProviders: Array<{ value: AiProviderKind; label: string; defaultUrl: string }> = [
  { value: "ollama", label: "Ollama", defaultUrl: "http://127.0.0.1:11434" },
  { value: "openai", label: "OpenAI API", defaultUrl: "https://api.openai.com/v1" },
  { value: "anthropic", label: "Anthropic Claude", defaultUrl: "https://api.anthropic.com/v1" },
  { value: "openai-compatible", label: "Custom OpenAI-compatible", defaultUrl: "" },
];

interface AzureConfigResponse extends Omit<AzureDevOpsSettings, "connectionState"> {
  connectionState: "Connected" | "Not Connected";
  writeOperationsEnabled: boolean;
  source: string;
}

function selectOption<T extends string>(value: string, options: readonly T[]): T | null {
  return options.find((option) => option === value) ?? null;
}

function idPath(id: string): string {
  return encodeURIComponent(id);
}

function Panel({ title, children, actions }: { title?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="workspace-panel">
      {(title || actions) && (
        <div className="workspace-panel-heading">
          {title && <h2>{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

function Stat({ label, value, note }: { label: string; value: ReactNode; note?: string }) {
  return <article className="workspace-stat"><span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}</article>;
}

function ProgressBlock({ stage, label, tone }: { stage: string; label: string; tone: string }) {
  return <div className={`story-progress-block ${tone}`}>
    <span>{stage}</span>
    <strong>{label}</strong>
  </div>;
}

function Field({
  label,
  value,
  onChange,
  multiline = false,
  rows = 3,
  required = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  multiline?: boolean;
  rows?: number;
  required?: boolean;
}) {
  return (
    <label className="workspace-field">
      <span>{label}</span>
      {multiline ? (
        <textarea rows={rows} value={value} onChange={(event) => onChange(event.target.value)} required={required} />
      ) : (
        <input value={value} onChange={(event) => onChange(event.target.value)} required={required} />
      )}
    </label>
  );
}

function ActionButton({
  children,
  onClick,
  disabled = false,
  secondary = false,
  type = "button",
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  secondary?: boolean;
  type?: "button" | "submit";
}) {
  return <button type={type} className={secondary ? "workspace-button secondary" : "workspace-button"} onClick={onClick} disabled={disabled}>{children}</button>;
}

function ListBlock({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return <div className="list-block"><h3>{title}</h3><ul>{items.map((item, index) => <li key={`${title}-${index}`}>{item}</li>)}</ul></div>;
}

type AnalysisListKey = keyof Pick<
  RequirementAnalysis,
  "businessRules" | "dependencies" | "validations" | "missingRequirements" |
  "ambiguities" | "questions" | "risks" | "recommendations"
>;

function AnalysisSections({
  analysis,
  editable,
  onSummaryChange,
  onGapChange,
  onListChange,
}: {
  analysis: RequirementAnalysis;
  editable: boolean;
  onSummaryChange?: (value: string) => void;
  onGapChange?: (index: number, patch: Partial<RequirementGap>) => void;
  onListChange?: (key: AnalysisListKey, value: string[]) => void;
}) {
  const sections: Array<{ key: AnalysisListKey; title: string; description: string }> = [
    { key: "questions", title: "Open Questions", description: "Questions that need an answer before the story can be verified." },
    { key: "ambiguities", title: "Ambiguities", description: "Requirement statements with more than one plausible interpretation." },
    { key: "missingRequirements", title: "Missing Requirements", description: "Information needed to define expected behavior." },
    { key: "businessRules", title: "Explicit Business Rules", description: "Rules stated in the supplied User Story; no unstated rules are inferred." },
    { key: "dependencies", title: "Dependencies", description: "Dependencies explicitly identified during analysis." },
    { key: "validations", title: "Validations", description: "Input and state validations called out by the requirements." },
    { key: "risks", title: "Risks", description: "Potential QA risks grounded in the supplied requirements." },
    { key: "recommendations", title: "Recommendations", description: "Suggested next steps for reviewing the requirements." },
  ];
  return <div className="analysis-sections">
    <details className="analysis-section" open>
      <summary><span>Analysis Summary</span><span className={`approval-tag ${analysisNeedsClarification(analysis) ? "in-review" : "approved"}`}>{analysisNeedsClarification(analysis) ? "Needs Clarification" : "Clear"}</span></summary>
      <p className="analysis-section-description">A concise assessment of the supplied User Story and acceptance criteria.</p>
      {editable
        ? <Field label="Analysis summary" multiline rows={3} value={analysis.summary} onChange={(value) => onSummaryChange?.(value)} />
        : <p>{analysis.summary || <span className="empty-state">No summary was provided.</span>}</p>}
    </details>
    <details className="analysis-section">
      <summary><span>Requirement Gaps</span><span className="section-count">{analysis.gaps.length}</span></summary>
      <p className="analysis-section-description">Unspecified details that may need a product-owner answer before test design.</p>
      {analysis.gaps.length === 0
        ? <p className="empty-state">No requirement gaps identified.</p>
        : analysis.gaps.map((gap, index) => <article className="result-card" key={gap.id}>
          <div className="edit-card-title"><strong>{gap.title || `Requirement gap ${index + 1}`}</strong><span className={`severity-tag ${gap.severity}`}>{gap.severity}</span></div>
          {editable
            ? <>
              <Field label="Gap title" value={gap.title} onChange={(value) => onGapChange?.(index, { title: value })} />
              <Field label="Description" multiline value={gap.description} onChange={(value) => onGapChange?.(index, { description: value })} />
              <Field label="Clarification question" multiline value={gap.clarificationQuestion} onChange={(value) => onGapChange?.(index, { clarificationQuestion: value })} />
            </>
            : <>
              <p>{gap.description}</p>
              <p><b>Clarify:</b> {gap.clarificationQuestion}</p>
            </>}
        </article>)}
    </details>
    {sections.map(({ key, title, description }) => {
      const items = analysis[key];
      return <details className="analysis-section" key={key}>
        <summary><span>{title}</span><span className="section-count">{items.length}</span></summary>
        <p className="analysis-section-description">{description}</p>
        {editable
          ? <Field
            label={title}
            multiline
            rows={Math.min(6, Math.max(3, items.length))}
            value={items.join("\n")}
            onChange={(value) => onListChange?.(key, value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean))}
          />
          : items.length > 0
            ? <ul>{items.map((item, index) => <li key={`${key}-${index}`}>{item}</li>)}</ul>
            : <p className="empty-state">No {title.toLowerCase()} identified.</p>}
      </details>;
    })}
  </div>;
}

function App() {
  const [page, setPage] = useState<PageId>(() => readWorkspaceLocation().page);
  const [collapsed, setCollapsed] = useState(false);
  const [stories, setStories] = useState<AssignedUserStory[]>([]);
  const [reviewData, setReviewData] = useState<Record<string, StoredReview[]>>({});
  const [reviewLoadErrors, setReviewLoadErrors] = useState<Record<string, string>>({});
  const [metrics, setMetrics] = useState<QaDashboardMetrics>(emptyMetrics);
  const [settings, setSettings] = useState<ApplicationSettings | null>(null);
  const [aiProviderSettings, setAiProviderSettings] = useState<AiProviderSettings | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<AiProviderKind>("ollama");
  const [providerModel, setProviderModel] = useState("qwen3:4b");
  const [providerBaseUrl, setProviderBaseUrl] = useState("http://127.0.0.1:11434");
  const [providerApiKey, setProviderApiKey] = useState("");
  const [cloudDataAuthorized, setCloudDataAuthorized] = useState(false);
  const [providerTestStatus, setProviderTestStatus] = useState("not-tested");
  const [providerAction, setProviderAction] = useState<"idle" | "saving" | "testing">("idle");
  const [azureConfiguration, setAzureConfiguration] = useState<AzureConfigResponse | null>(null);
  const [azurePat, setAzurePat] = useState("");
  const [azureLinkedStoryId, setAzureLinkedStoryId] = useState("");
  const [azureLinkedBugs, setAzureLinkedBugs] = useState<unknown[]>([]);
  const [azureTestPlans, setAzureTestPlans] = useState<unknown | null>(null);
  const [bugs, setBugs] = useState<BugReportDraft[]>([]);
  const [reports, setReports] = useState<ReleaseQaReport[]>([]);
  const [selectedStoryIds, setSelectedStoryIds] = useState<string[]>(() => readWorkspaceLocation().storyIds);
  const [selectedReviewVersionIds, setSelectedReviewVersionIds] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [stateFilter, setStateFilter] = useState("All");
  const [bulkState, setBulkState] = useState<Record<string, string>>({});
  const [analysisDraft, setAnalysisDraft] = useState<RequirementAnalysis>(emptyAnalysis());
  const [analysisEditing, setAnalysisEditing] = useState(false);
  const [scenarioEditingId, setScenarioEditingId] = useState<string | null>(null);
  const [scenarioForm, setScenarioForm] = useState<ScenarioDraftFields>(emptyScenarioDraft);
  const [addingScenario, setAddingScenario] = useState(false);
  const [selectedScenarioIds, setSelectedScenarioIds] = useState<string[]>([]);
  const [testCaseDraft, setTestCaseDraft] = useState<TestCase[]>([]);
  const [bugDraft, setBugDraft] = useState<BugReportDraft | null>(null);
  const [reportDraft, setReportDraft] = useState<ReleaseQaReport | null>(null);
  const [qaSignOffDraft, setQaSignOffDraft] = useState<QaSignOffDocument | null>(null);
  const [bugDescription, setBugDescription] = useState("");
  const [bugEnvironment, setBugEnvironment] = useState("");
  const [bugStoryId, setBugStoryId] = useState("");
  const [releaseName, setReleaseName] = useState("");
  const [loading, setLoading] = useState(false);
  const [bulkExporting, setBulkExporting] = useState(false);
  const [notification, setNotification] = useState<WorkspaceNotification | null>(null);
  const [loadingData, setLoadingData] = useState(true);

  const selectedStoryId = selectedStoryIds.length === 1 ? selectedStoryIds[0] : "";
  const viewContext = `${page}:${selectedStoryIds.join(",")}`;
  const viewContextRef = useRef(viewContext);
  viewContextRef.current = viewContext;
  function showNotification(
    kind: NotificationKind,
    message: string,
    persistent = kind === "error",
    context = viewContext,
  ) {
    if (context !== viewContextRef.current) return;
    setNotification({ kind, message, persistent });
  }
  const activeProviderProfile = aiProviderSettings?.providers.find((profile) => profile.id === aiProviderSettings.defaultProviderId);
  const activeProviderLabel = activeProviderProfile
    ? `${activeProviderProfile.provider} · ${activeProviderProfile.model}`
    : "Ollama · qwen3:4b";
  const selectedStory = stories.find((story) => story.id === selectedStoryId) ?? null;
  const selectedStories = selectedStoryIds
    .map((id) => stories.find((story) => story.id === id))
    .filter((story): story is AssignedUserStory => story !== undefined);
  const reviewHistory = selectedStoryId ? reviewData[selectedStoryId] ?? [] : [];
  const activeRecord = selectedStoryId
    ? reviewHistory.find((record) => record.id === selectedReviewVersionIds[selectedStoryId]) ?? reviewHistory[0] ?? null
    : null;
  const review = activeRecord?.review ?? null;
  const analyzedStories = useMemo(
    () => stories.filter((story) => latestRecord(reviewData, story.id)?.review.analysis),
    [reviewData, stories],
  );
  const scenarioStories = useMemo(
    () => stories.filter((story) => latestRecord(reviewData, story.id)?.review.analysis),
    [reviewData, stories],
  );
  const testCaseStories = useMemo(
    () => stories.filter((story) => (latestRecord(reviewData, story.id)?.review.scenarios.length ?? 0) > 0),
    [reviewData, stories],
  );
  const reviewableStories = useMemo(
    () => stories.filter((story) => (latestRecord(reviewData, story.id)?.review.testCases.length ?? 0) > 0),
    [reviewData, stories],
  );
  const visibleStories = useMemo(() => stories.filter((story) => {
    const matchesText = `${story.id} ${story.title} ${story.description}`.toLowerCase().includes(search.toLowerCase());
    return matchesText && (stateFilter === "All" || story.state === stateFilter);
  }), [search, stateFilter, stories]);
  const states = useMemo(() => ["All", ...new Set(stories.map((story) => story.state))], [stories]);

  async function loadWorkspace() {
    setLoadingData(true);
    try {
      const azureData = await apiRequest<AzureConfigResponse>("/azure-devops/config");
      const [storyData, savedSettings, bugData, savedReports, providerData] = await Promise.all([
        apiRequest<StoryListResponse>("/stories"),
        apiRequest<ApplicationSettings>("/settings"),
        apiRequest<{ items: BugReportDraft[] }>("/bugs"),
        apiRequest<ReleaseQaReport[]>("/reports"),
        apiRequest<AiProviderSettings>("/ai/providers"),
      ]);
      const reviewEntries = await Promise.all(storyData.items.map(async (story) => {
        try {
          const records = await apiRequest<StoredReview[]>(`/stories/${idPath(story.id)}/reviews`);
          return {
            storyId: story.id,
            records: [...records].sort((first, second) => second.version - first.version),
            error: "",
          };
        } catch (requestError) {
          return {
            storyId: story.id,
            records: [],
            error: requestError instanceof Error ? requestError.message : "Review history could not be loaded.",
          };
        }
      }));
      const nextReviewData = Object.fromEntries(reviewEntries.map(({ storyId, records }) => [storyId, records]));
      setStories(storyData.items);
      setReviewData(nextReviewData);
      setReviewLoadErrors(Object.fromEntries(
        reviewEntries.filter((entry) => entry.error).map(({ storyId, error: detail }) => [storyId, detail]),
      ));
      setSettings(savedSettings);
      setAiProviderSettings(providerData);
      setAzureConfiguration(azureData);
      const activeProfile = providerData.providers.find((profile) => profile.id === providerData.defaultProviderId);
      if (activeProfile) {
        setSelectedProvider(activeProfile.provider);
        setProviderModel(activeProfile.model);
        setProviderBaseUrl(activeProfile.baseUrl);
        setCloudDataAuthorized(activeProfile.cloudDataAuthorized);
        setProviderTestStatus(activeProfile.connectionState);
      }
      setAzureLinkedStoryId((current) => current || storyData.items[0]?.id || "");
      setBugs(bugData.items);
      setReports(savedReports);
      const validStoryIds = new Set(storyData.items.map((story) => story.id));
      setSelectedStoryIds((current) => current.filter((storyId) => validStoryIds.has(storyId)));
      setSelectedReviewVersionIds((current) => {
        const next = { ...current };
        for (const { storyId, records } of reviewEntries) {
          if (!records.some((record) => record.id === next[storyId])) {
            if (records[0]) next[storyId] = records[0].id;
            else delete next[storyId];
          }
        }
        return next;
      });
    } catch (requestError) {
      showNotification("error", formatRequestError(requestError, "The workspace could not be loaded."), true);
    } finally {
      setLoadingData(false);
    }
  }

  async function loadDashboardMetrics() {
    try {
      const dashboard = await apiRequest<DashboardResponse>("/dashboard");
      setMetrics(dashboard.metrics);
    } catch (requestError) {
      showNotification("error", formatRequestError(requestError, "Dashboard metrics could not be refreshed."), true);
    }
  }

  useEffect(() => {
    if (!notification || notification.persistent) return;
    const dismissTimer = setTimeout(() => {
      setNotification((current) => current === notification ? null : current);
    }, 6_500);
    return () => clearTimeout(dismissTimer);
  }, [notification]);

  useEffect(() => {
    setNotification(null);
  }, [page, selectedStoryIds]);

  useEffect(() => {
    void loadWorkspace();
  }, []);

  useEffect(() => {
    if (page === "dashboard") {
      void loadDashboardMetrics();
    }
  }, [page]);

  useEffect(() => {
    window.history.replaceState(null, "", workspaceUrl(page, selectedStoryIds));
  }, [page, selectedStoryIds]);

  useEffect(() => {
    if (stories.length === 0) return;
    const availableIds = new Set(stories.map((story) => story.id));
    const validSelection = selectedStoryIds.filter((storyId) => availableIds.has(storyId));
    if (validSelection.length !== selectedStoryIds.length) {
      setSelectedStoryIds(validSelection);
    }
  }, [selectedStoryIds, stories]);

  useEffect(() => {
    function restoreLocation() {
      const location = readWorkspaceLocation();
      setPage(location.page);
      setSelectedStoryIds(location.storyIds);
      setNotification(null);
    }
    window.addEventListener("popstate", restoreLocation);
    return () => window.removeEventListener("popstate", restoreLocation);
  }, []);

  useEffect(() => {
    setAnalysisDraft(review?.analysis ? structuredClone(review.analysis) : emptyAnalysis());
    setAnalysisEditing(false);
    setScenarioEditingId(null);
    setScenarioForm(emptyScenarioDraft());
    setAddingScenario(false);
    setTestCaseDraft(review ? structuredClone(review.testCases) : []);
  }, [activeRecord?.id, activeRecord?.version]);

  useEffect(() => {
    setSelectedScenarioIds([]);
  }, [selectedStoryId]);

  function navigateToPage(nextPage: PageId) {
    window.history.pushState(null, "", workspaceUrl(nextPage, selectedStoryIds));
    setNotification(null);
    setPage(nextPage);
  }

  function changeStorySelection(nextIds: string[]) {
    const availableIds = new Set(stories.map((story) => story.id));
    setSelectedStoryIds([...new Set(nextIds)].filter((id) => availableIds.has(id)));
    setNotification(null);
  }

  function selectStory(storyId: string) {
    changeStorySelection([storyId]);
  }

  function setReviewRecord(record: StoredReview) {
    setReviewData((current) => ({
      ...current,
      [record.storyId]: [record, ...(current[record.storyId] ?? []).filter((item) => item.id !== record.id)]
        .sort((first, second) => second.version - first.version),
    }));
    setSelectedReviewVersionIds((current) => ({ ...current, [record.storyId]: record.id }));
  }

  async function perform<T>(operation: () => Promise<T>, successMessage?: string): Promise<T | undefined> {
    const actionContext = viewContextRef.current;
    setLoading(true);
    setNotification(null);
    try {
      const result = await operation();
      if (successMessage) showNotification("success", successMessage, false, actionContext);
      return result;
    } catch (requestError) {
      showNotification(
        "error",
        formatRequestError(requestError, "The operation could not be completed."),
        true,
        actionContext,
      );
      return undefined;
    } finally {
      setLoading(false);
    }
  }

  async function saveReviewPart(path: string, body: unknown, message: string): Promise<StoredReview | undefined> {
    if (!activeRecord) return undefined;
    const result = await perform(
      () => apiRequest<StoredReview>(`/reviews/${idPath(activeRecord.id)}/${path}`, { method: "PUT", body }),
      message,
    );
    if (result) setReviewRecord(result);
    return result;
  }

  async function saveAnalysisChanges() {
    const saved = await saveReviewPart(
      "analysis",
      { analysis: analysisDraft },
      "Requirement Analysis saved. Existing scenarios and test cases were retained; affected scenarios are pending review.",
    );
    if (saved) setAnalysisEditing(false);
  }

  async function regenerateAnalysis() {
    if (!selectedStory) return;
    if (
      (review?.scenarios.length || review?.testCases.length) &&
      !window.confirm("Regenerating analysis may require existing scenarios to be reviewed again. Existing scenarios and test cases will be preserved in the latest review and previous versions remain in history. Continue?")
    ) {
      return;
    }
    const saved = await perform(
      () => apiRequest<StoredReview>(`/stories/${idPath(selectedStory.id)}/analysis`, { method: "POST" }),
      "Requirement Analysis regenerated. Any affected scenarios are pending review.",
    );
    if (saved) setReviewRecord(saved);
  }

  function beginScenarioEdit(scenario: TestScenario) {
    setAddingScenario(false);
    setScenarioEditingId(scenario.id);
    setScenarioForm({
      title: scenario.title,
      description: scenario.description,
      category: scenario.category,
      requiresClarification: scenario.requiresClarification,
      requirementReference: scenario.requirementReference ?? "",
      priority: scenario.priority ?? null,
      expectedOutcome: scenario.expectedOutcome ?? "",
      clarificationNote: scenario.clarificationNote ?? "",
    });
  }

  function cancelScenarioEdit() {
    setScenarioEditingId(null);
    setAddingScenario(false);
    setScenarioForm(emptyScenarioDraft());
  }

  async function saveScenario() {
    if (!activeRecord) return;
    const creating = addingScenario;
    const targetId = scenarioEditingId;
    const path = creating
      ? `/reviews/${idPath(activeRecord.id)}/scenarios`
      : targetId
        ? `/reviews/${idPath(activeRecord.id)}/scenarios/${idPath(targetId)}`
        : null;
    if (!path) return;
    const scenarioPayload = {
      ...scenarioForm,
      requirementReference: scenarioForm.requirementReference?.trim() || null,
      clarificationNote: scenarioForm.clarificationNote?.trim() || "",
      expectedOutcome: scenarioForm.expectedOutcome?.trim() || "",
    };
    const saved = await perform(
      () => apiRequest<StoredReview>(path, { method: creating ? "POST" : "PUT", body: scenarioPayload }),
      creating ? "Scenario added and saved as Pending Review." : "Scenario changes saved. It must be reviewed again.",
    );
    if (saved) {
      setReviewRecord(saved);
      cancelScenarioEdit();
    }
  }

  async function deleteScenarios(scenarioIds: string[]) {
    if (!activeRecord || scenarioIds.length === 0) return;
    const selectedIds = new Set(scenarioIds);
    const linkedCases = review?.testCases.filter((testCase) => selectedIds.has(testCase.scenarioId)) ?? [];
    const scenarioNames = review?.scenarios
      .filter((scenario) => selectedIds.has(scenario.id))
      .map((scenario) => scenario.title) ?? [];
    const dependencyNote = linkedCases.length > 0
      ? ` ${linkedCases.length} linked test case(s) will also be removed from the current review; older versions remain in review history.`
      : " Previous review versions remain in history.";
    if (!window.confirm(`Delete ${scenarioIds.length === 1 ? `scenario "${scenarioNames[0] ?? scenarioIds[0]}"` : `${scenarioIds.length} selected scenarios`}?${dependencyNote}`)) {
      return;
    }
    const saved = await perform(
      () => apiRequest<StoredReview>(`/reviews/${idPath(activeRecord.id)}/scenarios`, {
        method: "DELETE",
        body: { scenarioIds, removeLinkedTestCases: linkedCases.length > 0 },
      }),
      `${scenarioIds.length === 1 ? "Scenario" : `${scenarioIds.length} scenarios`} deleted.`,
    );
    if (saved) {
      setReviewRecord(saved);
      setSelectedScenarioIds([]);
      cancelScenarioEdit();
    }
  }

  async function decideReview(decision: "approved" | "rejected", targetRecord = activeRecord) {
    if (!targetRecord) return;
    const result = await perform(
      () => apiRequest<StoredReview>(`/reviews/${idPath(targetRecord.id)}/decision`, { method: "POST", body: { decision } }),
      `Review ${decision}.`,
    );
    if (result) setReviewRecord(result);
  }

  async function decideScenarios(
    decision: "approved" | "rejected",
    scenarioId?: string,
    targetRecord = activeRecord,
  ) {
    if (!targetRecord) return;
    const result = await perform(
      () => apiRequest<StoredReview>(`/reviews/${idPath(targetRecord.id)}/scenarios/decision`, {
        method: "POST",
        body: { decision, ...(scenarioId ? { scenarioId } : {}) },
      }),
      scenarioId ? `Scenario ${decision}.` : `All scenarios ${decision}.`,
    );
    if (result) setReviewRecord(result);
  }

  async function syncStories() {
    const result = await perform(
      () => apiRequest<{ items: AssignedUserStory[]; source: string }>("/stories/sync", { method: "POST" }),
      "Mock user stories refreshed.",
    );
    if (result) {
      setStories(result.items);
      await loadWorkspace();
    }
  }

  async function runBulk(operation: "analysis" | "scenarios" | "test-cases" | "test-case-review") {
    const storyIds = [...selectedStoryIds];
    if (storyIds.length === 0) {
      showNotification("warning", "Select one or more User Stories on the Assigned User Stories page first.", false);
      return;
    }
    if (
      operation === "scenarios" &&
      storyIds.some((storyId) => {
        const saved = latestRecord(reviewData, storyId)?.review;
        return Boolean(saved?.scenarios.length || saved?.testCases.length);
      }) &&
      !window.confirm("Regenerating scenarios replaces the current scenario set and its current test cases. Previous review versions remain available in history. Continue?")
    ) {
      return;
    }
    if (
      operation === "analysis" &&
      storyIds.some((storyId) => {
        const saved = latestRecord(reviewData, storyId)?.review;
        return Boolean(saved?.scenarios.length || saved?.testCases.length);
      }) &&
      !window.confirm("Re-analyzing these stories keeps existing scenarios and test cases but may reset scenario approvals and mark cases for review. Previous review versions remain available in history. Continue?")
    ) {
      return;
    }
    const actionContext = viewContextRef.current;
    setLoading(true);
    setNotification(null);
    const nextState: Record<string, string> = {};
    let completed = 0;
    let failed = 0;
    let blocked = 0;
    const operationLabel = operation === "analysis"
      ? "Requirement Analysis"
      : operation === "scenarios"
        ? "Scenario Generation"
        : operation === "test-cases"
          ? "Test Case Generation"
          : "Test Case Review";
    for (const storyId of storyIds) {
      setBulkState((current) => ({ ...current, [storyId]: `Processing ${operationLabel}` }));
      const currentReview = latestRecord(reviewData, storyId)?.review;
      if (reviewLoadErrors[storyId]) {
        nextState[storyId] = `Failed · cannot verify saved review data: ${reviewLoadErrors[storyId]}`;
        failed += 1;
        setBulkState((current) => ({ ...current, [storyId]: nextState[storyId] }));
        continue;
      }
      if (operation === "scenarios" && !currentReview?.analysis) {
        nextState[storyId] = "Blocked · Please complete Requirement Analysis first.";
        blocked += 1;
        setBulkState((current) => ({ ...current, [storyId]: nextState[storyId] }));
        continue;
      }
      const approvedScenarioCount = currentReview?.scenarios.filter((scenario) =>
        scenario.approvalStatus === "approved" && !scenario.requiresClarification,
      ).length ?? 0;
      const scenarioCount = currentReview?.scenarios.length ?? 0;
      if (operation === "test-cases" && !currentReview?.analysis) {
        nextState[storyId] = "Blocked · Requirement Analysis is pending. Please complete it before generating Test Cases.";
        blocked += 1;
        setBulkState((current) => ({ ...current, [storyId]: nextState[storyId] }));
        continue;
      }
      if (operation === "test-cases" && approvedScenarioCount === 0) {
        nextState[storyId] = "Blocked · Please review and approve at least one scenario before generating Test Cases.";
        blocked += 1;
        setBulkState((current) => ({ ...current, [storyId]: nextState[storyId] }));
        continue;
      }
      if (operation === "test-case-review" && !currentReview?.testCases.length) {
        nextState[storyId] = "Blocked · generate test cases first";
        blocked += 1;
        setBulkState((current) => ({ ...current, [storyId]: nextState[storyId] }));
        continue;
      }
      try {
        const record = await apiRequest<StoredReview>(
          `/stories/${idPath(storyId)}/${operation}`,
          {
            method: "POST",
            ...(operation === "scenarios" ? { body: { confirmReplace: true } } : {}),
          },
        );
        setReviewRecord(record);
        const resultStatus = operation === "analysis"
          ? "Generated"
          : operation === "scenarios"
            ? scenarioStatus(record.review.scenarios)
            : statusLabel(record.status);
        const generationNote = operation === "test-cases"
          ? ` · ${approvedScenarioCount} approved scenario(s) included, ${scenarioCount - approvedScenarioCount} excluded`
          : "";
        nextState[storyId] = `${resultStatus}${generationNote} · v${record.version}`;
        completed += 1;
      } catch (requestError) {
        nextState[storyId] = `Failed · ${formatRequestError(requestError, "Request failed")}`;
        failed += 1;
      }
      setBulkState((current) => ({ ...current, [storyId]: nextState[storyId] }));
    }
    setLoading(false);
    const summary = `${pageTitles[operation === "test-case-review" ? "test-review" : operation]}: ${completed} completed, ${blocked} blocked, ${failed} failed.`;
    showNotification(failed > 0 ? "error" : blocked > 0 ? "warning" : "success", summary, failed > 0, actionContext);
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings) return;
    const saved = await perform(
      () => apiRequest<ApplicationSettings>("/settings", { method: "PUT", body: settings }),
      "Settings saved locally. Azure DevOps remains Not Connected.",
    );
    if (saved) setSettings(saved);
  }

  function selectProvider(provider: AiProviderKind) {
    const saved = aiProviderSettings?.providers.find((profile) => profile.provider === provider);
    setSelectedProvider(provider);
    setProviderModel(saved?.model ?? (provider === "ollama" ? "qwen3:4b" : ""));
    setProviderBaseUrl(saved?.baseUrl ?? aiProviders.find((item) => item.value === provider)?.defaultUrl ?? "");
    setCloudDataAuthorized(saved?.cloudDataAuthorized ?? false);
    setProviderTestStatus(saved?.connectionState ?? "not-tested");
    setProviderApiKey("");
  }

  async function saveAiProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProviderAction("saving");
    const saved = await perform(
      () => apiRequest<AiProviderProfile>(`/ai/providers/${selectedProvider}`, {
        method: "PUT",
        body: {
          provider: selectedProvider,
          model: providerModel,
          baseUrl: providerBaseUrl,
          ...(providerApiKey.trim() ? { apiKey: providerApiKey } : {}),
          cloudDataAuthorized,
        },
      }),
      "AI provider configuration saved. Credentials are stored encrypted on the server.",
    );
    setProviderAction("idle");
    if (saved) {
      setProviderApiKey("");
      setProviderTestStatus(saved.connectionState);
      setAiProviderSettings((current) => {
        const providers = [...(current?.providers ?? []).filter((profile) => profile.id !== saved.id), saved];
        return { providers, defaultProviderId: current?.defaultProviderId ?? "ollama" };
      });
    }
  }

  async function testAiProvider() {
    setProviderAction("testing");
    setProviderTestStatus("testing");
    const result = await perform(
      () => apiRequest<{ connectionState: string; availableModelCount: number }>("/ai/providers/test", {
        method: "POST",
        body: {
          provider: selectedProvider,
          model: providerModel,
          baseUrl: providerBaseUrl,
          ...(providerApiKey.trim() ? { apiKey: providerApiKey } : {}),
          cloudDataAuthorized,
        },
      }),
      "AI provider connection and selected model verified.",
    );
    setProviderAction("idle");
    if (result) {
      const keyWasProvided = Boolean(providerApiKey);
      setProviderTestStatus(result.connectionState);
      setProviderApiKey("");
      setAiProviderSettings((current) => current ? {
        ...current,
        providers: current.providers.map((profile) => profile.id === selectedProvider
          ? { ...profile, connectionState: "connected", lastTestedAt: new Date().toISOString(), hasApiKey: profile.hasApiKey || keyWasProvided }
          : profile),
      } : current);
    } else {
      setProviderTestStatus("error");
    }
  }

  async function setDefaultAiProvider(profile: AiProviderProfile) {
    const saved = await perform(
      () => apiRequest<AiProviderProfile>(`/ai/providers/${profile.id}/default`, { method: "POST" }),
      `${profile.provider} is now the default AI provider.`,
    );
    if (saved) {
      const current = await apiRequest<AiProviderSettings>("/ai/providers");
      setAiProviderSettings(current);
    }
  }

  async function disconnectAiProvider(profile: AiProviderProfile) {
    const saved = await perform(
      () => apiRequest<AiProviderSettings>(`/ai/providers/${profile.id}`, { method: "DELETE" }),
      `${profile.provider} configuration disconnected.`,
    );
    if (saved) {
      setAiProviderSettings(saved);
      if (selectedProvider === profile.provider) selectProvider("ollama");
    }
  }

  async function saveAzureConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!azureConfiguration) return;
    const saved = await perform(
      () => apiRequest<AzureConfigResponse>("/azure-devops/config", {
        method: "PUT",
        body: {
          organizationUrl: azureConfiguration.organizationUrl,
          project: azureConfiguration.project,
          qaUserIdentity: azureConfiguration.qaUserIdentity,
          ...(azurePat.trim() ? { pat: azurePat } : {}),
        },
      }),
      "Azure DevOps configuration saved securely. It remains Not Connected until Test Connection succeeds.",
    );
    if (saved) {
      setAzurePat("");
      setAzureConfiguration(await apiRequest<AzureConfigResponse>("/azure-devops/config"));
    }
  }

  async function testAzureConnection() {
    if (!azureConfiguration) return;
    const result = await perform(
      () => apiRequest<AzureConfigResponse>("/azure-devops/test", {
        method: "POST",
        body: {
          organizationUrl: azureConfiguration.organizationUrl,
          project: azureConfiguration.project,
          qaUserIdentity: azureConfiguration.qaUserIdentity,
          pat: azurePat,
        },
      }),
      "Azure DevOps access was validated. Only detected permissions are enabled.",
    );
    if (result) {
      setAzureConfiguration(result);
      setAzurePat("");
      await loadWorkspace();
    }
  }

  async function disconnectAzure() {
    const result = await perform(
      () => apiRequest<AzureConfigResponse>("/azure-devops/disconnect", { method: "POST" }),
      "Azure DevOps disconnected and the saved PAT removed.",
    );
    if (result) {
      setAzureConfiguration(result);
      setAzureLinkedBugs([]);
      setAzureTestPlans(null);
      await loadWorkspace();
    }
  }

  async function loadAzureLinkedBugs() {
    if (!azureLinkedStoryId) return;
    const result = await perform(
      () => apiRequest<{ items: unknown[] }>(`/azure-devops/stories/${idPath(azureLinkedStoryId)}/bugs`),
      "Linked Azure DevOps Bugs loaded.",
    );
    if (result) setAzureLinkedBugs(result.items);
  }

  async function loadAzureTestPlans() {
    const result = await perform(
      () => apiRequest<unknown>("/azure-devops/test-plans"),
      "Azure Test Plans loaded.",
    );
    if (result) setAzureTestPlans(result);
  }

  async function submitBugDraft() {
    if (!bugDraft) return;
    const result = await perform(
      () => apiRequest<{ draft: BugReportDraft; workItem: unknown }>(`/bugs/${idPath(bugDraft.id)}/submit`, { method: "POST" }),
      "Bug created in Azure DevOps and linked to its User Story.",
    );
    if (result?.draft) {
      setBugDraft(result.draft);
      setBugs((current) => current.map((bug) => bug.id === result.draft.id ? result.draft : bug));
      showNotification("success", `Azure DevOps Bug created${result.draft.azureWorkItemId ? `: ${result.draft.azureWorkItemId}` : "."}`);
    }
  }

  async function generateBugDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const created = await perform(
      () => apiRequest<BugReportDraft>("/bugs/assist", {
        method: "POST",
        body: { description: bugDescription, environment: bugEnvironment, storyId: bugStoryId || null },
      }),
      "AI bug draft created. Review and edit it before approval.",
    );
    if (created) {
      setBugDraft(created);
      setBugs((current) => [created, ...current]);
    }
  }

  async function saveBugDraft() {
    if (!bugDraft) return;
    const saved = await perform(
      () => apiRequest<BugReportDraft>(`/bugs/${idPath(bugDraft.id)}`, {
        method: "PUT",
        body: {
          storyId: bugDraft.storyId,
          title: bugDraft.title,
          description: bugDraft.description,
          preconditions: bugDraft.preconditions,
          steps: bugDraft.steps,
          expectedResult: bugDraft.expectedResult,
          actualResult: bugDraft.actualResult,
          environment: bugDraft.environment,
          severity: bugDraft.severity,
          priority: bugDraft.priority,
          missingInformation: bugDraft.missingInformation,
          followUpQuestions: bugDraft.followUpQuestions,
        },
      }),
      "Bug draft saved.",
    );
    if (saved) {
      setBugDraft(saved);
      setBugs((current) => current.map((bug) => bug.id === saved.id ? saved : bug));
    }
  }

  async function approveBugDraft() {
    if (!bugDraft) return;
    const approved = await perform(
      () => apiRequest<BugReportDraft>(`/bugs/${idPath(bugDraft.id)}/approve`, { method: "POST" }),
      "Bug draft approved locally. Azure DevOps submission remains disabled.",
    );
    if (approved) {
      setBugDraft(approved);
      setBugs((current) => current.map((bug) => bug.id === approved.id ? approved : bug));
    }
  }

  async function generateReleaseReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const created = await perform(
      () => apiRequest<ReleaseQaReport>("/reports/generate", { method: "POST", body: { releaseName } }),
      "Release report prepared from local records and mock stories.",
    );
    if (created) {
      setReportDraft(created);
      setReports((current) => [created, ...current.filter((report) => report.id !== created.id)]);
    }
  }

  async function saveReleaseReport() {
    if (!reportDraft) return;
    const saved = await perform(
      () => apiRequest<ReleaseQaReport>(`/reports/${idPath(reportDraft.id)}`, {
        method: "PUT",
        body: {
          releaseName: reportDraft.releaseName,
          title: reportDraft.title,
          overview: reportDraft.overview,
          scope: reportDraft.scope,
          storySummary: reportDraft.storySummary,
          testingSummary: reportDraft.testingSummary,
          defectsSummary: reportDraft.defectsSummary,
          validationSummary: reportDraft.validationSummary,
          knownIssues: reportDraft.knownIssues,
          qaSignOff: reportDraft.qaSignOff,
        },
      }),
      "Release report saved.",
    );
    if (saved) {
      setReportDraft(saved);
      setReports((current) => current.map((report) => report.id === saved.id ? saved : report));
    }
  }

  async function signOffReport(report: ReleaseQaReport) {
    if (!window.confirm(`Confirm QA sign-off for ${report.releaseName}?`)) return;
    const signedOff = await perform(
      () => apiRequest<ReleaseQaReport>(`/reports/${idPath(report.id)}/sign-off`, { method: "POST", body: { approved: true } }),
      "QA sign-off recorded.",
    );
    if (signedOff) {
      setReports((current) => current.map((item) => item.id === signedOff.id ? signedOff : item));
      setReportDraft(signedOff);
    }
  }

  async function exportCurrentReview() {
    if (!review) return;
    await exportReviewData(review);
  }

  async function exportReviewData(reviewToExport: QaReview) {
    const actionContext = viewContextRef.current;
    setNotification(null);
    try {
      await exportQaReviewToExcel(reviewToExport);
    } catch (exportFailure) {
      showNotification("error", exportFailure instanceof Error ? `Excel export failed: ${exportFailure.message}` : "Excel export failed.", true, actionContext);
    }
  }

  async function exportSelectedStories() {
    if (selectedStories.length === 0) return;
    const actionContext = viewContextRef.current;
    setNotification(null);
    setBulkExporting(true);
    try {
      await exportQaReviewsToExcel(selectedStories.map((story) => ({
        story,
        review: latestRecord(reviewData, story.id)?.review ?? null,
      })));
    } catch (exportFailure) {
      showNotification("error", exportFailure instanceof Error ? `Excel export failed: ${exportFailure.message}` : "Excel export failed.", true, actionContext);
    } finally {
      setBulkExporting(false);
    }
  }

  function toggleStorySelection(id: string) {
    changeStorySelection(selectedStoryIds.includes(id)
      ? selectedStoryIds.filter((value) => value !== id)
      : [...selectedStoryIds, id]);
  }

  function selectAllStories(select: boolean) {
    changeStorySelection(select ? stories.map((story) => story.id) : []);
  }

  function openBug(bug: BugReportDraft) {
    setBugDraft(structuredClone(bug));
    navigateToPage("bug-assistant");
  }

  function updateAnalysisGap(index: number, patch: Partial<RequirementGap>) {
    setAnalysisDraft((current) => ({
      ...current,
      gaps: current.gaps.map((gap, gapIndex) => gapIndex === index ? { ...gap, ...patch } : gap),
    }));
  }

  function updateTestCase(index: number, patch: Partial<TestCase>) {
    setTestCaseDraft((current) => current.map((testCase, testIndex) => testIndex === index ? { ...testCase, ...patch } : testCase));
  }

  function renderWorkflowStoryList(
    title: string,
    candidates: AssignedUserStory[],
    emptyMessage: string,
    describe: (story: AssignedUserStory, record: StoredReview | null) => string,
  ) {
    return <Panel title={title}>
      {candidates.length === 0 ? <p className="empty-state">{emptyMessage}</p> : candidates.map((story) => {
        const record = latestRecord(reviewData, story.id);
        return <button className="history-row" key={story.id} onClick={() => selectStory(story.id)}>
          <span>
            <strong>{story.id} · {story.title}</strong>
            <small>{describe(story, record)}</small>
          </span>
          <span>{selectedStoryIds.includes(story.id) ? "Selected" : "View"}</span>
        </button>;
      })}
      <p className="helper-text">
        {selectedStoryIds.length === 0
          ? "Select a generated User Story to view its own results. Generation starts in Assigned User Stories."
          : selectedStoryIds.length === 1
            ? `Selected: ${selectedStoryIds[0]}`
            : `${selectedStoryIds.length} stories selected; each result below remains separate.`}
      </p>
    </Panel>;
  }

  function renderDashboard() {
    return <>
      <div className="workspace-stats">
        <Stat label="Assigned stories" value={metrics.assignedStories} note="MOCK data only" />
        <Stat label="Stories analyzed" value={metrics.storiesAnalyzed} />
        <Stat label="Generated test cases" value={metrics.storiesWithGeneratedTests} />
        <Stat label="Pending review" value={metrics.storiesPendingReview} />
        <Stat label="Ready for testing" value={metrics.storiesReadyForTesting} />
        <Stat label="Saved bug drafts" value={metrics.savedBugDrafts} />
      </div>
      <Panel title="Azure DevOps connection">
        <div className="status-banner"><strong>Not Connected</strong><span>Development stories are clearly marked MOCK. Live execution and defect metrics are unavailable.</span></div>
      </Panel>
      <Panel title="Assigned stories" actions={<ActionButton secondary onClick={() => navigateToPage("stories")}>Open story workspace</ActionButton>}>
        {stories.slice(0, 5).map((story) => <button className="story-row" key={story.id} onClick={() => { selectStory(story.id); navigateToPage("stories"); }}>
          <span><strong>{story.title}</strong><small>{story.id} · MOCK · {story.state}</small></span><span className="text-arrow">View</span>
        </button>)}
        {stories.length === 0 && <p className="empty-state">No local stories loaded. Refresh the workspace to initialize mock data.</p>}
      </Panel>
    </>;
  }

  function renderStories() {
    return <div className="workspace-columns stories-layout">
      <Panel title="Story workspace" actions={<ActionButton secondary onClick={() => void syncStories()} disabled={loading}>Refresh mock stories</ActionButton>}>
        <div className="filter-row">
          <Field label="Search stories" value={search} onChange={setSearch} />
          <label className="workspace-field"><span>State</span><select value={stateFilter} onChange={(event) => setStateFilter(event.target.value)}>{states.map((state) => <option key={state}>{state}</option>)}</select></label>
        </div>
        <div className="selection-toolbar">
          <label className="check-field">
            <input
              aria-label="Select all assigned stories"
              type="checkbox"
              checked={stories.length > 0 && selectedStoryIds.length === stories.length}
              onChange={(event) => selectAllStories(event.target.checked)}
              disabled={loading || stories.length === 0}
            />
            Select All
          </label>
          <span>{selectedStoryIds.length} selected</span>
          <ActionButton secondary disabled={loading || selectedStoryIds.length === 0} onClick={() => selectAllStories(false)}>Clear Selection</ActionButton>
          <ActionButton secondary disabled={bulkExporting || selectedStories.length === 0} onClick={() => void exportSelectedStories()}>
            {bulkExporting ? "Preparing Excel..." : "Export Selected to Excel"}
          </ActionButton>
        </div>
        <div className="bulk-toolbar">
          <ActionButton secondary disabled={loading || selectedStoryIds.length === 0} onClick={() => void runBulk("analysis")}>Analyze Selected</ActionButton>
          <ActionButton secondary disabled={loading || selectedStoryIds.length === 0} onClick={() => void runBulk("scenarios")}>Generate Scenarios</ActionButton>
          <ActionButton secondary disabled={loading || selectedStoryIds.length === 0} onClick={() => void runBulk("test-cases")}>Generate Test Cases</ActionButton>
          {selectedStoryIds.length === 0 && <span>Select one or more stories to start a workflow.</span>}
        </div>
        <div className="story-list">
          {visibleStories.map((story) => {
            const record = latestRecord(reviewData, story.id);
            const storyReview = record?.review;
            const processingState = bulkState[story.id];
            const analysisProgress = reviewLoadErrors[story.id]
              ? { label: "Unavailable", tone: "error" }
              : processingState === "Processing Requirement Analysis"
                ? { label: "In Progress", tone: "active" }
              : !storyReview?.analysis
                ? { label: "Not Started", tone: "inactive" }
                : analysisNeedsClarification(storyReview.analysis)
                  ? { label: "Needs Clarification", tone: "warning" }
                  : { label: "Completed", tone: "complete" };
            const approvedScenarioCount = storyReview?.scenarios.filter((scenario) =>
              scenario.approvalStatus === "approved" && !scenario.requiresClarification,
            ).length ?? 0;
            const scenarioProgress = reviewLoadErrors[story.id]
              ? { label: "Unavailable", tone: "error" }
              : processingState === "Processing Scenario Generation"
                ? { label: "In Progress", tone: "active" }
              : !storyReview?.scenarios.length
                ? { label: "Not Started", tone: "inactive" }
                : storyReview.scenarios.some((scenario) => scenario.requiresClarification)
                    ? { label: "Needs Clarification", tone: "warning" }
                    : storyReview.scenarios.some((scenario) => scenario.approvalStatus === "rejected")
                      ? { label: "Needs Changes", tone: "error" }
                      : approvedScenarioCount === storyReview.scenarios.length
                        ? { label: "Approved", tone: "complete" }
                        : approvedScenarioCount > 0
                          ? { label: `${approvedScenarioCount} of ${storyReview.scenarios.length} Approved${storyReview.analysisChangedSinceScenarios ? " · Analysis Changed" : ""}`, tone: "warning" }
                          : { label: storyReview.analysisChangedSinceScenarios ? "Needs Review" : "Pending Approval", tone: "warning" };
            const testCaseProgress = reviewLoadErrors[story.id]
              ? { label: "Unavailable", tone: "error" }
              : processingState === "Processing Test Case Generation"
                ? { label: "In Progress", tone: "active" }
              : storyReview && testCasesAreCurrent(storyReview)
                ? { label: "Generated", tone: "complete" }
                : storyReview?.testCases.length
                  ? { label: "Review Required", tone: "warning" }
                  : { label: "Not Started", tone: "inactive" };
            return <article className={`story-list-item ${selectedStoryIds.includes(story.id) ? "selected" : ""}`} key={story.id}>
            <input aria-label={`Select ${story.id}`} type="checkbox" checked={selectedStoryIds.includes(story.id)} onChange={() => toggleStorySelection(story.id)} disabled={loading} />
            <div className="story-progress-content">
              <button onClick={() => selectStory(story.id)} disabled={loading}>
                <strong>{story.title}</strong><small>{story.id} · {story.state} · MOCK</small>
              </button>
              <div className="story-progress-grid" aria-label={`${story.id} QA progress`}>
                <ProgressBlock stage="Requirement Analysis" label={analysisProgress.label} tone={analysisProgress.tone} />
                <ProgressBlock stage="Scenario Generation" label={scenarioProgress.label} tone={scenarioProgress.tone} />
                <ProgressBlock stage="Test Case Generation" label={testCaseProgress.label} tone={testCaseProgress.tone} />
              </div>
              {reviewLoadErrors[story.id] && <span role="alert" className="workflow-result">Review data unavailable: {reviewLoadErrors[story.id]}</span>}
              {processingState && <span className={`workflow-result ${
                processingState.startsWith("Failed") || processingState.startsWith("Blocked")
                  ? "error"
                  : processingState.startsWith("Processing")
                    ? "active"
                    : ""
              }`}>{processingState}</span>}
            </div>
          </article>;
          })}
          {visibleStories.length === 0 && <p className="empty-state">No stories match these filters.</p>}
        </div>
      </Panel>
      <Panel title={selectedStory ? `${selectedStory.id} · Story details` : selectedStories.length > 1 ? `${selectedStories.length} stories selected` : "Story details"}>
        {selectedStories.length > 1 ? <>
          <p className="helper-text">Multi-story view. Each action runs separately with its own User Story ID and independent review history.</p>
          {selectedStories.map((story) => <div className="selected-story-summary" key={story.id}>
            <strong>{story.id} · {story.title}</strong>
            <small>{story.description}</small>
          </div>)}
        </> : selectedStory ? <>
          <div className="story-detail-heading"><h3>{selectedStory.title}</h3><span className="mock-tag">MOCK DATA</span></div>
          <p>{selectedStory.description}</p>
          <p className="detail-meta">State: {selectedStory.state} · Assignee: {selectedStory.assignedTo ?? "Not specified"} · Priority: {selectedStory.priority ?? "Not specified"}</p>
          <p className="detail-meta">Iteration: {selectedStory.iterationPath ?? "Not specified"}</p>
          <h3>Acceptance criteria</h3>
          {selectedStory.acceptanceCriteria.length ? <ol>{selectedStory.acceptanceCriteria.map((criterion, index) => <li key={`${index}-${criterion}`}>{criterion}</li>)}</ol> : <p className="empty-state">No acceptance criteria supplied.</p>}
          <p className="detail-meta">Work item source: {selectedStory.source.toUpperCase()} · Connection: Not Connected</p>
        </> : <p className="empty-state">Select one or more stories to inspect their details and start QA generation.</p>}
      </Panel>
    </div>;
  }

  function renderAnalysis() {
    const list = renderWorkflowStoryList(
      "Analyzed User Stories",
      analyzedStories,
      "No requirement analysis has been generated yet. Go to Assigned User Stories to start.",
      (_story, record) => record?.review.analysis
        ? `${analysisNeedsClarification(record.review.analysis) ? "Needs Clarification" : "Completed"} · ${record.review.analysis.gaps.length} gaps · Last analyzed ${formatDate(record.review.workflowTimestamps?.analysisGeneratedAt ?? record.updatedAt)}`
        : "Not Generated",
    );
    if (selectedStoryIds.length === 0) {
      return <>
        {list}
        <Panel><p className="empty-state">Select an analyzed User Story above to view its analysis. To generate analysis, go to Assigned User Stories.</p></Panel>
      </>;
    }

    if (selectedStoryIds.length > 1) {
      return <>
        {list}
        {selectedStories.map((story) => {
          if (reviewLoadErrors[story.id]) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}><p role="alert">{reviewLoadErrors[story.id]}</p></Panel>;
          }
          const record = latestRecord(reviewData, story.id);
          if (!record?.review.analysis) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
              <p className="empty-state">No requirement analysis has been generated for this User Story yet. Please go to Assigned User Stories to generate it.</p>
            </Panel>;
          }
          return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
            <p className="detail-meta">Last analyzed {formatDate(record.review.workflowTimestamps?.analysisGeneratedAt ?? record.updatedAt)}</p>
            <AnalysisSections analysis={record.review.analysis} editable={false} />
          </Panel>;
        })}
      </>;
    }

    if (selectedStory && reviewLoadErrors[selectedStory.id]) {
      return <>
        {list}
        <Panel title={`${selectedStory.id} · ${selectedStory.title}`}><p role="alert">{reviewLoadErrors[selectedStory.id]}</p></Panel>
      </>;
    }

    const selectedRecord = activeRecord;
    const analysis = selectedRecord?.review.analysis;
    if (!selectedStory || !selectedRecord || !analysis) {
      return <>
        {list}
        <Panel title={selectedStory ? `${selectedStory.id} · ${selectedStory.title}` : "Requirement analysis"}>
          <p className="empty-state">No requirement analysis has been generated for this User Story yet. Please go to Assigned User Stories to generate it.</p>
        </Panel>
      </>;
    }
    const displayedAnalysis = analysisEditing ? analysisDraft : analysis;
    const hasAnalysisEdits = JSON.stringify(analysisDraft) !== JSON.stringify(analysis);
    return <>
      {list}
      <Panel title={`${selectedStory.id} · ${selectedStory.title}`} actions={
        <span className={`approval-tag ${analysisNeedsClarification(analysis) ? "in-review" : "approved"}`}>
          {analysisNeedsClarification(analysis) ? "Needs Clarification" : "Completed"}
        </span>
      }>
        <p className="detail-meta">{analysis.gaps.length} requirement gaps · Last analyzed {formatDate(selectedRecord.review.workflowTimestamps?.analysisGeneratedAt ?? selectedRecord.updatedAt)}</p>
        <StorySummary story={selectedStory} />
        <AnalysisSections
          analysis={displayedAnalysis}
          editable={analysisEditing}
          onSummaryChange={(value) => setAnalysisDraft((current) => ({ ...current, summary: value }))}
          onGapChange={updateAnalysisGap}
          onListChange={(key, value) => setAnalysisDraft((current) => ({ ...current, [key]: value }))}
        />
        <div className="inline-actions">
          {analysisEditing
            ? <>
              <ActionButton disabled={loading || !hasAnalysisEdits} onClick={() => void saveAnalysisChanges()}>Save Changes</ActionButton>
              <ActionButton secondary disabled={loading} onClick={() => {
                setAnalysisDraft(structuredClone(analysis));
                setAnalysisEditing(false);
              }}>Cancel Editing</ActionButton>
            </>
            : <>
              <ActionButton secondary disabled={loading} onClick={() => {
                setAnalysisDraft(structuredClone(analysis));
                setAnalysisEditing(true);
              }}>Edit Analysis</ActionButton>
              <ActionButton secondary disabled={loading} onClick={() => void regenerateAnalysis()}>Regenerate Analysis</ActionButton>
            </>}
        </div>
      </Panel>
    </>;
  }

  function renderScenarios() {
    const list = renderWorkflowStoryList(
      "Stories with requirement analysis",
      scenarioStories,
      "No stories have requirement analysis yet. Generate analysis in Assigned User Stories first.",
      (_story, record) => record?.review.analysis
        ? `Analysis: Generated · Scenarios: ${record.review.scenarios.length} · Approval: ${scenarioStatus(record.review.scenarios)} · Last generated ${record.review.scenarios.length ? formatDate(record.review.workflowTimestamps?.scenariosGeneratedAt ?? record.updatedAt) : "Not Generated"}`
        : "Requirement analysis: Not Generated",
    );
    if (selectedStoryIds.length === 0) {
      return <>
        {list}
        <Panel><p className="empty-state">Select a story with analysis above to view its scenarios. Scenario generation starts in Assigned User Stories.</p></Panel>
      </>;
    }

    if (selectedStoryIds.length > 1) {
      return <>
        {list}
        {selectedStories.map((story) => {
          if (reviewLoadErrors[story.id]) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}><p role="alert">{reviewLoadErrors[story.id]}</p></Panel>;
          }
          const record = latestRecord(reviewData, story.id);
          if (!record?.review.analysis) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
              <p className="empty-state">Please complete Requirement Analysis first.</p>
            </Panel>;
          }
          if (record.review.scenarios.length === 0) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
              <p className="empty-state">No saved scenarios yet. Select this User Story by itself to add or review scenarios.</p>
            </Panel>;
          }
          return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
            <p className="detail-meta">{record.review.scenarios.length} scenarios · {scenarioStatus(record.review.scenarios)} · Last generated {formatDate(record.review.workflowTimestamps?.scenariosGeneratedAt ?? record.updatedAt)}</p>
            {record.review.scenarios.map((scenario) => <div className="result-card" key={scenario.id}>
              <div className="edit-card-title"><strong>{scenario.title}</strong><span>{scenario.category} · {scenarioApprovalLabel(scenario)}</span></div>
              <p>{scenario.description}</p>
              {scenario.requirementReference && <small>Acceptance criterion: {scenario.requirementReference}</small>}
              {scenario.requiresClarification && <small>Needs clarification before approval or test-case generation.</small>}
            </div>)}
          </Panel>;
        })}
      </>;
    }

    if (selectedStory && reviewLoadErrors[selectedStory.id]) {
      return <>
        {list}
        <Panel title={`${selectedStory.id} · ${selectedStory.title}`}><p role="alert">{reviewLoadErrors[selectedStory.id]}</p></Panel>
      </>;
    }

    if (!selectedStory || !review?.analysis || !activeRecord) {
      return <>
        {list}
        <Panel title={selectedStory ? `${selectedStory.id} · ${selectedStory.title}` : "Generated scenarios"}>
          <p className="empty-state">Please complete Requirement Analysis first.</p>
        </Panel>
      </>;
    }

    const scenarios = review.scenarios;
    const approvedCount = scenarios.filter((scenario) =>
      scenario.approvalStatus === "approved" && !scenario.requiresClarification,
    ).length;
    const needsClarificationCount = scenarios.filter((scenario) => scenario.requiresClarification).length;
    const pendingCount = scenarios.length - approvedCount - needsClarificationCount;
    const currentSelectedScenarioIds = selectedScenarioIds.filter((id) => scenarios.some((scenario) => scenario.id === id));
    const renderScenarioEditor = () => <form className="scenario-editor" onSubmit={(event) => {
      event.preventDefault();
      void saveScenario();
    }}>
      <div className="edit-card-title"><strong>{addingScenario ? "Add Scenario" : "Edit Scenario"}</strong><span>Required fields marked *</span></div>
      <Field label="Scenario title *" value={scenarioForm.title} required onChange={(value) => setScenarioForm((current) => ({ ...current, title: value }))} />
      <Field label="Scenario description *" multiline rows={3} value={scenarioForm.description} required onChange={(value) => setScenarioForm((current) => ({ ...current, description: value }))} />
      <label className="workspace-field"><span>Scenario type *</span>
        <select required value={scenarioForm.category} onChange={(event) => setScenarioForm((current) => ({ ...current, category: event.target.value as TestScenario["category"] }))}>
          {["positive", "negative", "boundary", "edge", "validation", "integration", "business-rule", "regression"].map((category) =>
            <option key={category} value={category}>{category.replaceAll("-", " ")}</option>,
          )}
        </select>
      </label>
      <Field label="Related Acceptance Criterion (ID or text)" value={scenarioForm.requirementReference ?? ""} onChange={(value) => setScenarioForm((current) => ({ ...current, requirementReference: value }))} />
      <label className="workspace-field"><span>Priority</span>
        <select value={scenarioForm.priority ?? ""} onChange={(event) => setScenarioForm((current) => ({
          ...current,
          priority: event.target.value
            ? event.target.value as NonNullable<TestScenario["priority"]>
            : null,
        }))}>
          <option value="">Not specified</option>
          {["low", "medium", "high", "critical"].map((priority) => <option key={priority} value={priority}>{priority}</option>)}
        </select>
      </label>
      <Field label="Expected outcome" multiline value={scenarioForm.expectedOutcome ?? ""} onChange={(value) => setScenarioForm((current) => ({ ...current, expectedOutcome: value }))} />
      <label className="check-field">
        <input
          type="checkbox"
          checked={scenarioForm.requiresClarification}
          onChange={(event) => setScenarioForm((current) => ({ ...current, requiresClarification: event.target.checked }))}
        />
        Requires Requirement Clarification
      </label>
      <p className="helper-text">When checked, this scenario is marked Needs Clarification, cannot be approved, and is excluded from Test Case Generation. Link the unclear acceptance criterion or add the question below; resolve it with the product owner, then edit and save the scenario to review it again.</p>
      {scenarioForm.requiresClarification && <>
        <Field
          label="Clarification details / question"
          multiline
          value={scenarioForm.clarificationNote ?? ""}
          required={!scenarioForm.requirementReference?.trim()}
          onChange={(value) => setScenarioForm((current) => ({ ...current, clarificationNote: value }))}
        />
        {!scenarioForm.requirementReference?.trim() && <p className="helper-text">Add the related acceptance criterion above so QA can identify what needs clarification.</p>}
      </>}
      <div className="inline-actions">
        <ActionButton type="submit" disabled={loading}>{addingScenario ? "Save Scenario" : "Save Changes"}</ActionButton>
        <ActionButton secondary disabled={loading} onClick={cancelScenarioEdit}>Cancel</ActionButton>
      </div>
    </form>;
    return <>
      {list}
      <Panel title={`${selectedStory.id} · ${selectedStory.title}`} actions={<div className="inline-actions">
        <span className={`approval-tag ${scenarioStatus(scenarios) === "Approved" ? "approved" : "in-review"}`}>{scenarioStatus(scenarios)}</span>
        <ActionButton disabled={loading || addingScenario || scenarioEditingId !== null} onClick={() => {
          setAddingScenario(true);
          setScenarioEditingId(null);
          setScenarioForm(emptyScenarioDraft());
        }}>Add Scenario</ActionButton>
      </div>}>
        <p className="detail-meta">Total {scenarios.length} · Approved {approvedCount} · Pending Review {pendingCount} · Needs Clarification {needsClarificationCount} · Last generated {formatDate(review.workflowTimestamps?.scenariosGeneratedAt ?? activeRecord.updatedAt)}</p>
        <p>{review.analysis.summary}</p>
        {review.analysisChangedSinceScenarios && <div className="status-banner warning"><strong>Review required</strong><span>Requirement Analysis changed after these scenarios were created. Review and re-approve affected scenarios before relying on them.</span></div>}
        {scenarios.length === 0 && !addingScenario && <p className="empty-state">No scenarios have been saved for this User Story. Add one manually or generate scenarios from Assigned User Stories.</p>}
        {addingScenario && renderScenarioEditor()}
        {scenarios.length > 0 && <div className="scenario-selection-toolbar">
          <label className="check-field"><input
            type="checkbox"
            aria-label="Select all scenarios"
            checked={currentSelectedScenarioIds.length === scenarios.length}
            onChange={(event) => setSelectedScenarioIds(event.target.checked ? scenarios.map((scenario) => scenario.id) : [])}
          />Select All</label>
          <span>{currentSelectedScenarioIds.length} selected</span>
          <ActionButton secondary disabled={loading || currentSelectedScenarioIds.length === 0} onClick={() => setSelectedScenarioIds([])}>Deselect All</ActionButton>
          <ActionButton secondary disabled={loading || currentSelectedScenarioIds.length === 0} onClick={() => void deleteScenarios(currentSelectedScenarioIds)}>Delete Selected</ActionButton>
        </div>}
        <div className="inline-actions">
          <ActionButton secondary disabled={loading || scenarios.length === 0} onClick={() => void decideScenarios("rejected")}>Reject all</ActionButton>
          <ActionButton disabled={loading || approvedCount + needsClarificationCount === scenarios.length} onClick={() => void decideScenarios("approved")}>Approve reviewable scenarios</ActionButton>
        </div>
        {scenarios.map((scenario) => <article className="scenario-card" key={scenario.id}>
          <label className="check-field scenario-select"><input
            type="checkbox"
            aria-label={`Select scenario ${scenario.id}`}
            checked={currentSelectedScenarioIds.includes(scenario.id)}
            onChange={(event) => setSelectedScenarioIds((current) => event.target.checked
              ? [...new Set([...current, scenario.id])]
              : current.filter((id) => id !== scenario.id))}
          />Select</label>
          {scenarioEditingId === scenario.id
            ? renderScenarioEditor()
            : <>
              <div className="edit-card-title">
                <strong>{scenario.title}</strong>
                <span className={`approval-tag ${scenario.requiresClarification ? "in-review" : scenario.approvalStatus === "approved" ? "approved" : scenario.approvalStatus === "rejected" ? "rejected" : "in-review"}`}>
                  {scenarioApprovalLabel(scenario)}
                </span>
              </div>
              <p>{scenario.description}</p>
              <div className="scenario-metadata"><span>{scenario.category.replaceAll("-", " ")}</span><span>Priority: {scenario.priority ?? "Not specified"}</span></div>
              {scenario.requirementReference && <small>Acceptance criterion: {scenario.requirementReference}</small>}
              {scenario.expectedOutcome && <p><b>Expected outcome:</b> {scenario.expectedOutcome}</p>}
              {scenario.requiresClarification && <div className="clarification-callout">
                <strong>Needs Clarification</strong>
                <span>{scenario.clarificationNote || "Clarification details have not been recorded."}</span>
                <small>Next: resolve the linked requirement with the product owner, then edit and save this scenario for review.</small>
              </div>}
              <div className="inline-actions">
                <ActionButton secondary disabled={loading || addingScenario || scenarioEditingId !== null} onClick={() => beginScenarioEdit(scenario)}>Edit</ActionButton>
                <ActionButton secondary disabled={loading} onClick={() => void deleteScenarios([scenario.id])}>Delete</ActionButton>
                <ActionButton secondary disabled={loading || scenario.requiresClarification} onClick={() => void decideScenarios("rejected", scenario.id)}>Request Changes</ActionButton>
                <ActionButton disabled={loading || scenario.requiresClarification || scenario.approvalStatus === "approved"} onClick={() => void decideScenarios("approved", scenario.id)}>Approve</ActionButton>
              </div>
            </>}
        </article>)}
        {approvedCount > 0 && pendingCount + needsClarificationCount > 0 &&
          <p className="helper-text">Test Case Generation will include the {approvedCount} approved scenario(s) only. {pendingCount + needsClarificationCount} unapproved or clarification-required scenario(s) will be excluded.</p>}
      </Panel>
    </>;
  }

  function renderTestCases() {
    const list = renderWorkflowStoryList(
      "Stories with generated scenarios",
      testCaseStories,
      "No scenarios have been generated yet. Generate and approve scenarios from Assigned User Stories first.",
      (_story, record) => record?.review.scenarios.length
        ? `Scenarios: ${record.review.scenarios.length} · Test cases: ${record.review.testCases.length} · Review: ${record.review.testCases.length ? statusLabel(record.status) : "Not Generated"} · Last generated ${record.review.testCases.length ? formatDate(record.review.workflowTimestamps?.testCasesGeneratedAt ?? record.updatedAt) : "Not Generated"}`
        : "Scenarios: Not Generated",
    );
    if (selectedStoryIds.length === 0) {
      return <>
        {list}
        <Panel><p className="empty-state">Select a story with generated scenarios above to view its test cases. Test-case generation starts in Assigned User Stories.</p></Panel>
      </>;
    }

    if (selectedStoryIds.length > 1) {
      return <>
        {list}
        {selectedStories.map((story) => {
          if (reviewLoadErrors[story.id]) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}><p role="alert">{reviewLoadErrors[story.id]}</p></Panel>;
          }
          const record = latestRecord(reviewData, story.id);
          if (!record?.review.analysis) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
              <p className="empty-state">Requirement Analysis is pending. Please complete it before generating Test Cases.</p>
            </Panel>;
          }
          if (!record.review.scenarios.length) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
              <p className="empty-state">No scenarios exist for this User Story. Generate scenarios after completing Requirement Analysis.</p>
            </Panel>;
          }
          if (record.review.testCases.length === 0) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
              <p className="empty-state">No test cases have been generated for this User Story yet. Generate them in Assigned User Stories after approving its scenarios.</p>
            </Panel>;
          }
          const categories = [...new Set(record.review.testCases.map((testCase) => testCase.category))].join(", ");
          return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
            <p className="detail-meta">Test cases: {record.review.testCases.length} · Categories: {categories} · Review status: {statusLabel(record.status)} · Last generated {formatDate(record.review.workflowTimestamps?.testCasesGeneratedAt ?? record.updatedAt)}</p>
            {record.review.testCasesStale && <div className="status-banner warning"><strong>Review required</strong><span>Scenario or requirement changes may have made these saved test cases stale. Regenerate them from currently approved scenarios.</span></div>}
            {record.review.testCases.map((testCase) => <div className="result-card" key={testCase.id}>
              <div className="edit-card-title"><strong>{testCase.id} · {testCase.title}</strong><span>{testCase.category}</span></div>
              <p>Scenario: {record.review.scenarios.find((scenario) => scenario.id === testCase.scenarioId)?.title ?? "Scenario not found in this User Story"}</p>
              <ol>{testCase.steps.map((step, index) => <li key={`${testCase.id}-${index}`}>{step}</li>)}</ol>
              <p><b>Expected:</b> {testCase.expectedResult}</p>
              <small>Scenario ID: {testCase.scenarioId}</small>
            </div>)}
          </Panel>;
        })}
      </>;
    }

    if (selectedStory && reviewLoadErrors[selectedStory.id]) {
      return <>
        {list}
        <Panel title={`${selectedStory.id} · ${selectedStory.title}`}><p role="alert">{reviewLoadErrors[selectedStory.id]}</p></Panel>
      </>;
    }

    if (!selectedStory || !review?.analysis) {
      return <>
        {list}
        <Panel title={selectedStory ? `${selectedStory.id} · ${selectedStory.title}` : "Test cases"}>
          <p className="empty-state">Requirement Analysis is pending. Please complete it before generating Test Cases.</p>
        </Panel>
      </>;
    }

    if (!review.scenarios.length) {
      return <>
        {list}
        <Panel title={`${selectedStory.id} · ${selectedStory.title}`}>
          <p className="empty-state">No scenarios exist for this User Story. Generate scenarios after completing Requirement Analysis.</p>
        </Panel>
      </>;
    }

    if (review.testCases.length === 0 || !activeRecord) {
      return <>
        {list}
        <Panel title={`${selectedStory.id} · ${selectedStory.title}`}>
          <p className="empty-state">No test cases have been generated for this User Story yet. Generate them in Assigned User Stories after approving its scenarios.</p>
        </Panel>
      </>;
    }

    const categories = [...new Set(testCaseDraft.map((testCase) => testCase.category))].join(", ");
    return <>
      {list}
      <Panel title={`${selectedStory.id} · ${selectedStory.title}`} actions={<span className={`approval-tag ${statusLabel(activeRecord.status).toLowerCase().replace(" ", "-")}`}>{statusLabel(activeRecord.status)}</span>}>
        <p className="detail-meta">Test cases: {testCaseDraft.length} · Categories: {categories} · Last generated {formatDate(review.workflowTimestamps?.testCasesGeneratedAt ?? activeRecord.updatedAt)}</p>
        {review.testCasesStale && <div className="status-banner warning"><strong>Review required</strong><span>Scenario or requirement changes may have made these saved test cases stale. Regenerate them from currently approved scenarios.</span></div>}
        <ActionButton secondary disabled={loading} onClick={() => void saveReviewPart("test-cases", { testCases: testCaseDraft }, "Test-case edits saved.")}>Save test-case edits</ActionButton>
        {testCaseDraft.map((testCase, index) => <article className="edit-card" key={testCase.id}>
          <div className="edit-card-title"><strong>{testCase.id} · {testCase.category}</strong><span>{testCase.priority ?? "Priority unspecified"}</span></div>
          <small>Scenario: {review.scenarios.find((scenario) => scenario.id === testCase.scenarioId)?.title ?? "Scenario not found in this User Story"} · {testCase.scenarioId}</small>
          <Field label="Test case title" value={testCase.title} onChange={(value) => updateTestCase(index, { title: value })} />
          <Field label="Test steps (one per line)" multiline rows={4} value={testCase.steps.join("\n")} onChange={(value) => updateTestCase(index, { steps: value.split(/\r?\n/).filter((step) => step.trim()) })} />
          <Field label="Expected result" multiline value={testCase.expectedResult} onChange={(value) => updateTestCase(index, { expectedResult: value })} />
          <Field label="Preconditions (one per line)" multiline value={(testCase.preconditions ?? []).join("\n")} onChange={(value) => updateTestCase(index, { preconditions: value.split(/\r?\n/).filter((item) => item.trim()) })} />
          <Field label="Test data (one item per line)" multiline value={(testCase.testData ?? []).join("\n")} onChange={(value) => updateTestCase(index, { testData: value.split(/\r?\n/).filter((item) => item.trim()) })} />
          <p className="helper-text">Requirement reference: {testCase.requirementReference || "Not specified; no reference invented."}</p>
        </article>)}
      </Panel>
    </>;
  }

  function renderTestReview() {
    const list = renderWorkflowStoryList(
      "Stories with generated test cases",
      reviewableStories,
      "No stories have generated test cases to review yet.",
      (_story, record) => record?.review.testCases.length
        ? `${record.review.testCases.length} test cases · ${statusLabel(record.status)} · Last reviewed ${formatDate(record.review.workflowTimestamps?.testCaseReviewedAt)}`
        : "Test cases: Not Generated",
    );
    if (selectedStoryIds.length === 0) {
      return <>
        {list}
        <Panel><p className="empty-state">Select one or more stories with generated test cases to review.</p></Panel>
      </>;
    }

    if (selectedStoryIds.length > 1) {
      return <>
        {list}
        <Panel title="Review selected stories" actions={<ActionButton disabled={loading} onClick={() => void runBulk("test-case-review")}>Run AI Test Case Review</ActionButton>}>
          <p className="helper-text">Each story is reviewed independently. Stories without test cases are blocked and reported individually.</p>
        </Panel>
        {selectedStories.map((story) => {
          const record = latestRecord(reviewData, story.id);
          if (!record?.review.testCases.length) {
            return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
              <p className="empty-state">Test-case review is unavailable until test cases are generated for this User Story.</p>
              {bulkState[story.id] && <small>{bulkState[story.id]}</small>}
            </Panel>;
          }
          return <Panel key={story.id} title={`${story.id} · ${story.title}`} actions={<div className="inline-actions">
            <span className={`approval-tag ${statusLabel(record.status).toLowerCase().replace(" ", "-")}`}>{statusLabel(record.status)}</span>
            <ActionButton secondary disabled={loading} onClick={() => void decideReview("rejected", record)}>Reject</ActionButton>
            <ActionButton disabled={loading} onClick={() => void decideReview("approved", record)}>Approve</ActionButton>
          </div>}>
            <p className="detail-meta">{record.review.testCases.length} test cases · Last reviewed {formatDate(record.review.workflowTimestamps?.testCaseReviewedAt)}</p>
            {bulkState[story.id] && <p className="workflow-result">{bulkState[story.id]}</p>}
            {record.review.findings?.map((finding) => <FindingCard key={finding.id} finding={finding} />)}
            {record.review.findings?.length === 0 && <p className="empty-state">No findings recorded.</p>}
          </Panel>;
        })}
      </>;
    }

    if (selectedStory && reviewLoadErrors[selectedStory.id]) {
      return <>
        {list}
        <Panel title={`${selectedStory.id} · ${selectedStory.title}`}><p role="alert">{reviewLoadErrors[selectedStory.id]}</p></Panel>
      </>;
    }

    if (!selectedStory || !review?.testCases.length || !activeRecord) {
      return <>
        {list}
        <Panel title={selectedStory ? `${selectedStory.id} · ${selectedStory.title}` : "Test Case Review"}>
          <p className="empty-state">Test-case review is unavailable until test cases are generated for this User Story.</p>
        </Panel>
      </>;
    }

    const findings = review.findings ?? [];
    return <>
      {list}
      <Panel title={`${selectedStory.id} · ${selectedStory.title}`} actions={<div className="inline-actions">
        <span className={`approval-tag ${statusLabel(review.status).toLowerCase().replace(" ", "-")}`}>{statusLabel(review.status)}</span>
        <ActionButton disabled={loading} onClick={() => void runBulk("test-case-review")}>Run AI Test Case Review</ActionButton>
        <ActionButton secondary disabled={loading} onClick={() => void decideReview("rejected")}>Reject review</ActionButton>
        <ActionButton disabled={loading} onClick={() => void decideReview("approved")}>Approve review</ActionButton>
      </div>}>
        <p className="detail-meta">Last reviewed {formatDate(review.workflowTimestamps?.testCaseReviewedAt)}</p>
        <p className="helper-text">Findings are suggestions for QA review; the AI does not approve test cases automatically.</p>
        {findings.length === 0 ? <p className="empty-state">{review.findings ? "No findings returned for this review." : "Run the AI review to inspect test cases."}</p> : findings.map((finding) => <FindingCard key={finding.id} finding={finding} />)}
      </Panel>
    </>;
  }

  function renderExecution() {
    const list = renderWorkflowStoryList(
      "Stories with test cases",
      reviewableStories,
      "No generated test cases are available for execution planning.",
      (_story, record) => record?.review.testCases.length
        ? `${record.review.testCases.length} test cases · ${statusLabel(record.status)}`
        : "Test cases: Not Generated",
    );
    if (selectedStoryIds.length === 0) {
      return <>
        {list}
        <Panel><p className="empty-state">Select stories above to view their separate execution plans.</p></Panel>
      </>;
    }
    return <>
      {list}
      <div className="status-banner"><strong>Azure Test Plans unavailable</strong><span>Azure DevOps is Not Connected. No execution results are being represented as live or persisted execution data.</span></div>
      {selectedStories.map((story) => {
        const record = latestRecord(reviewData, story.id);
        if (!record?.review.testCases.length) {
          return <Panel key={story.id} title={`${story.id} · ${story.title}`}>
            <p className="empty-state">No test cases are available for this User Story.</p>
          </Panel>;
        }
        return <Panel key={story.id} title={`${story.id} · ${story.title}`} actions={<ActionButton secondary disabled={loading} onClick={() => void exportReviewData(record.review)}>Export this User Story to Excel</ActionButton>}>
          <div className="table-scroll"><table><thead><tr><th>Test Case</th><th>Scenario</th><th>Type</th><th>Expected Result</th><th>Execution</th></tr></thead><tbody>
            {record.review.testCases.map((testCase) => <tr key={testCase.id}><td>{testCase.title}<small>{testCase.id}</small></td><td>{record.review.scenarios.find((scenario) => scenario.id === testCase.scenarioId)?.title ?? "Not specified"}</td><td>{testCase.category}</td><td>{testCase.expectedResult}</td><td>Not Run</td></tr>)}
          </tbody></table></div>
        </Panel>;
      })}
    </>;
  }

  function renderBugAssistant() {
    return <>
      <Panel title={bugDraft ? "Review and edit bug draft" : "Prepare an AI-assisted bug report"}>
        {!bugDraft ? <form onSubmit={(event) => void generateBugDraft(event)} className="workspace-form">
          <Field label="Observed issue" multiline rows={5} value={bugDescription} onChange={setBugDescription} />
          <Field label="Environment" value={bugEnvironment} onChange={setBugEnvironment} />
          <label className="workspace-field"><span>Related user story (optional)</span><select value={bugStoryId} onChange={(event) => setBugStoryId(event.target.value)}><option value="">No linked story</option>{stories.map((story) => <option key={story.id} value={story.id}>{story.id} · {story.title}</option>)}</select></label>
          <ActionButton type="submit" disabled={loading || bugDescription.trim().length < 5}>Prepare bug draft</ActionButton>
        </form> : <>
          <p className="helper-text">AI-generated draft. Validate every field. Submission to Azure DevOps is disabled.</p>
          <Field label="Title" value={bugDraft.title} onChange={(value) => setBugDraft((current) => current ? { ...current, title: value } : current)} />
          <Field label="Description" multiline value={bugDraft.description} onChange={(value) => setBugDraft((current) => current ? { ...current, description: value } : current)} />
          <Field label="Preconditions" multiline value={bugDraft.preconditions ?? ""} onChange={(value) => setBugDraft((current) => current ? { ...current, preconditions: value || null } : current)} />
          <Field label="Steps (one per line)" multiline rows={4} value={bugDraft.steps.join("\n")} onChange={(value) => setBugDraft((current) => current ? { ...current, steps: value.split(/\r?\n/) } : current)} />
          <Field label="Expected result" multiline value={bugDraft.expectedResult ?? ""} onChange={(value) => setBugDraft((current) => current ? { ...current, expectedResult: value || null } : current)} />
          <Field label="Actual result" multiline value={bugDraft.actualResult ?? ""} onChange={(value) => setBugDraft((current) => current ? { ...current, actualResult: value || null } : current)} />
          <Field label="Environment" value={bugDraft.environment ?? ""} onChange={(value) => setBugDraft((current) => current ? { ...current, environment: value || null } : current)} />
          <div className="settings-grid">
            <label className="workspace-field"><span>Severity</span><select value={bugDraft.severity ?? ""} onChange={(event) => setBugDraft((current) => current ? { ...current, severity: selectOption(event.target.value, bugLevels) } : current)}><option value="">Unspecified</option>{bugLevels.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
            <label className="workspace-field"><span>Priority</span><select value={bugDraft.priority ?? ""} onChange={(event) => setBugDraft((current) => current ? { ...current, priority: selectOption(event.target.value, bugLevels) } : current)}><option value="">Unspecified</option>{bugLevels.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
          </div>
          <ListBlock title="Missing information" items={bugDraft.missingInformation} />
          <ListBlock title="Follow-up questions" items={bugDraft.followUpQuestions} />
          <ListBlock title="Possible duplicates (MOCK candidates)" items={bugDraft.duplicateCandidates.map((candidate) => `${candidate.id} · ${candidate.title} [${candidate.source.toUpperCase()}]`)} />
          <div className="inline-actions">
            <ActionButton secondary onClick={() => setBugDraft(null)}>New draft</ActionButton>
            <ActionButton secondary disabled={loading || bugDraft.status === "submitted"} onClick={() => void saveBugDraft()}>Save edits</ActionButton>
            <ActionButton disabled={loading || bugDraft.status === "approved" || bugDraft.status === "submitted"} onClick={() => void approveBugDraft()}>Approve draft</ActionButton>
          </div>
          <button
            className="disabled-submit"
            disabled={loading || bugDraft.status !== "approved" || azureConfiguration?.connectionState !== "Connected" || !azureConfiguration.permissions?.createBugs || Boolean(bugDraft.storyId && !azureConfiguration.permissions?.linkBugs)}
            title={azureConfiguration?.connectionState !== "Connected" ? "Connect Azure DevOps and authorize work-item creation first" : !azureConfiguration.permissions?.createBugs ? "The Azure DevOps identity lacks create Bug permission" : bugDraft.storyId && !azureConfiguration.permissions?.linkBugs ? "The Azure DevOps identity lacks permission to link this Bug" : bugDraft.status !== "approved" ? "Approve this draft before submitting" : undefined}
            onClick={() => void submitBugDraft()}
          >{bugDraft.status === "submitted" ? `Submitted to Azure DevOps${bugDraft.azureWorkItemId ? ` · ${bugDraft.azureWorkItemId}` : ""}` : "Submit to Azure DevOps"}</button>
        </>}
      </Panel>
    </>;
  }

  function renderBugHistory() {
    return <Panel title="Saved bug drafts">
      <p className="helper-text">All entries are local AI-assisted drafts. They are not Azure DevOps bugs.</p>
      {bugs.length === 0 && <p className="empty-state">No bug drafts have been prepared.</p>}
      {bugs.map((bug) => <button className="history-row" key={bug.id} onClick={() => openBug(bug)}>
        <span><strong>{bug.title}</strong><small>{bug.id} · {bug.status} · AI DRAFT {bug.storyId ? `· ${bug.storyId}` : ""}</small></span><span>Review</span>
      </button>)}
    </Panel>;
  }

  function renderReports() {
    return <>
      <Panel title="Create release QA report">
        <form className="inline-form" onSubmit={(event) => void generateReleaseReport(event)}>
          <Field label="Release name" value={releaseName} onChange={setReleaseName} />
          <ActionButton type="submit" disabled={loading || !releaseName.trim()}>Prepare report</ActionButton>
        </form>
        <p className="helper-text">Reports summarize local review records and mock stories. Live executions and Azure defects are unavailable.</p>
      </Panel>
      {reportDraft && <Panel title={reportDraft.title} actions={<div className="inline-actions">
        <ActionButton secondary disabled={loading} onClick={() => void saveReleaseReport()}>Save edits</ActionButton>
        <ActionButton disabled={loading || reportDraft.status === "approved"} onClick={() => void signOffReport(reportDraft)}>QA sign-off</ActionButton>
      </div>}>
        <Field label="Overview" multiline value={reportDraft.overview} onChange={(value) => setReportDraft((current) => current ? { ...current, overview: value } : current)} />
        <Field label="Scope" multiline value={reportDraft.scope} onChange={(value) => setReportDraft((current) => current ? { ...current, scope: value } : current)} />
        <Field label="Story summary" multiline value={reportDraft.storySummary} onChange={(value) => setReportDraft((current) => current ? { ...current, storySummary: value } : current)} />
        <Field label="Testing summary" multiline value={reportDraft.testingSummary} onChange={(value) => setReportDraft((current) => current ? { ...current, testingSummary: value } : current)} />
        <Field label="Defects summary" multiline value={reportDraft.defectsSummary} onChange={(value) => setReportDraft((current) => current ? { ...current, defectsSummary: value } : current)} />
        <Field label="Validation summary" multiline value={reportDraft.validationSummary} onChange={(value) => setReportDraft((current) => current ? { ...current, validationSummary: value } : current)} />
        <Field label="Known issues (one per line)" multiline value={reportDraft.knownIssues.join("\n")} onChange={(value) => setReportDraft((current) => current ? { ...current, knownIssues: value.split(/\r?\n/).filter((item) => item.trim()) } : current)} />
        <Field label="QA sign-off notes" multiline value={reportDraft.qaSignOff} onChange={(value) => setReportDraft((current) => current ? { ...current, qaSignOff: value } : current)} />
        <p className="detail-meta">Status: {reportDraft.status} · Source: local records only</p>
      </Panel>}
      <Panel title="Saved release reports">
        {reports.length === 0 ? <p className="empty-state">No release reports have been generated.</p> : reports.map((report) => <button className="history-row" key={report.id} onClick={() => setReportDraft(structuredClone(report))}>
          <span><strong>{report.releaseName}</strong><small>{report.id} · {report.status} · LOCAL RECORDS</small></span><span>Open</span>
        </button>)}
      </Panel>
    </>;
  }

  function prepareQaSignOff() {
    if (selectedStories.length === 0) {
      showNotification("warning", "Select one or more User Stories before preparing a QA sign-off document.", false);
      return;
    }

    const records = selectedStories.map((story) => ({
      story,
      review: latestRecord(reviewData, story.id)?.review ?? null,
    }));
    const scenarios = records.flatMap(({ story, review: savedReview }) =>
      (savedReview?.scenarios ?? []).map((scenario) => `${story.id} · ${scenario.id} · ${scenario.title}`));
    const testCases = records.flatMap(({ story, review: savedReview }) =>
      (savedReview?.testCases ?? []).map((testCase) => `${story.id} · ${testCase.id} · ${testCase.title} [Not Run]`));
    const scenarioCount = records.reduce((total, { review: savedReview }) => total + (savedReview?.scenarios.length ?? 0), 0);
    const testCaseCount = records.reduce((total, { review: savedReview }) => total + (savedReview?.testCases.length ?? 0), 0);
    const gapsAndRisks = records.flatMap(({ story, review: savedReview }) => [
      ...(savedReview?.gaps ?? []).map((gap) => `${story.id} · Requirement gap: ${gap.title} — ${gap.clarificationQuestion}`),
      ...(savedReview?.analysis?.risks ?? []).map((risk) => `${story.id} · Analysis risk: ${risk}`),
    ]);
    const drafts = bugs.filter((bug) => bug.storyId && selectedStoryIds.includes(bug.storyId));
    setQaSignOffDraft({
      projectName: settings?.azureDevOps.project ?? "",
      releaseVersion: "",
      releaseType: "",
      environment: "",
      releaseDate: "",
      releaseOwner: "",
      stories: records.map(({ story, review: savedReview }) => ({
        id: story.id,
        title: story.title,
        details: [
          ...(savedReview?.analysis ? [`Requirement analysis: ${savedReview.analysis.summary}`] : []),
          ...(savedReview?.scenarios ?? []).map((scenario) => `Scenario (${scenario.category}): ${scenario.title}`),
          ...(savedReview?.testCases ?? []).map((testCase) => `Generated test case [Not Run]: ${testCase.title}`),
        ],
      })),
      keyEnhancements: records.map(({ story }) => `${story.id} · ${story.title}`),
      testAssetsSummary: `${scenarioCount} saved scenarios and ${testCaseCount} generated test cases across ${records.length} selected stories. Generated test cases are not evidence of execution.`,
      testTypesPerformed: ["No test execution results are recorded."],
      testEnvironment: "Not recorded.",
      defectsSummary: `Live Azure DevOps bug data is ${azureConfiguration?.connectionState === "Connected" ? "not included in this local report" : "unavailable while disconnected"}. ${drafts.length} saved local AI bug draft(s) are not verified defects.`,
      totalBugsVerified: "Not available from saved execution/bug records.",
      closedBugs: "Not available from saved execution/bug records.",
      openBugs: "Not available from saved execution/bug records.",
      fixedBugs: ["No verified fixed bug records are available in the selected local data."],
      validations: [
        "Saved requirement analysis and generated QA artifacts are listed below; they do not represent executed tests.",
        ...(records.some(({ review: savedReview }) => savedReview?.testCases.length) ? ["Generated test cases are recorded as Not Run."] : []),
      ],
      importantScenarios: scenarios.length ? scenarios : ["No generated scenarios are recorded for the selected stories."],
      sampleCases: testCases.length ? testCases : ["No generated test cases are recorded for the selected stories."],
      uiValidation: "No UI execution result is recorded in the available local data.",
      knownIssues: gapsAndRisks.length
        ? gapsAndRisks
        : ["No known-issue records are available in the selected local data; this does not verify that no release issues exist."],
      qaName: settings?.user.displayName ?? "",
      qaStatus: "Pending",
      qaDate: "",
    });
    showNotification("info", "QA sign-off draft prepared from saved records. Review and complete release details before approval.", false);
  }

  async function approveAndDownloadQaSignOff() {
    if (!qaSignOffDraft) return;
    const requiredFields: Array<[string, string]> = [
      ["Project Name", qaSignOffDraft.projectName],
      ["Release Version", qaSignOffDraft.releaseVersion],
      ["Release Type", qaSignOffDraft.releaseType],
      ["Environment", qaSignOffDraft.environment],
      ["Release Date", qaSignOffDraft.releaseDate],
      ["Release Owner", qaSignOffDraft.releaseOwner],
      ["QA Name", qaSignOffDraft.qaName],
    ];
    const missingFields = requiredFields.filter(([, value]) => !value.trim()).map(([label]) => label);
    if (missingFields.length > 0) {
      showNotification("warning", `Complete these release fields before approval: ${missingFields.join(", ")}.`, false);
      return;
    }
    if (!validDateOnly(qaSignOffDraft.releaseDate)) {
      showNotification("warning", "Enter a valid release date in YYYY-MM-DD format.", false);
      return;
    }
    if (!window.confirm("Record your explicit QA approval and download the final sign-off document? Developer and PM sign-off will remain pending.")) return;

    setLoading(true);
    try {
      const approvalDate = new Date();
      const localApprovalDate = [
        approvalDate.getFullYear(),
        String(approvalDate.getMonth() + 1).padStart(2, "0"),
        String(approvalDate.getDate()).padStart(2, "0"),
      ].join("-");
      const approvedDraft: QaSignOffDocument = {
        ...qaSignOffDraft,
        qaStatus: "Approved",
        qaDate: localApprovalDate,
      };
      const blob = await createQaSignOffDocx(approvedDraft);
      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = downloadUrl;
      link.download = `qa-sign-off-${approvedDraft.releaseVersion.replace(/[^a-zA-Z0-9_-]+/g, "-") || "release"}.docx`;
      link.hidden = true;
      document.body.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
        URL.revokeObjectURL(downloadUrl);
      }
      setQaSignOffDraft(approvedDraft);
      showNotification("success", "QA approval recorded in the downloaded document. Developer and PM sign-offs remain pending.", false);
    } catch (downloadError) {
      showNotification("error", formatRequestError(downloadError, "The QA sign-off document could not be generated."), true);
    } finally {
      setLoading(false);
    }
  }

  function updateQaSignOffDraft(update: (current: QaSignOffDocument) => QaSignOffDocument) {
    setQaSignOffDraft((current) => current ? update(current) : current);
  }

  function renderSignOff() {
    return <>
      <Panel title="Generate QA Sign-Off">
        <p className="helper-text">The document uses only selected stories and saved QA records. Generated test cases are not execution evidence. Live defects and execution results are marked unavailable unless recorded.</p>
        <ActionButton secondary disabled={loading || selectedStories.length === 0} onClick={prepareQaSignOff}>Prepare QA Sign-Off Draft</ActionButton>
        {selectedStories.length === 0 && <p className="empty-state">Select User Stories before preparing the release document.</p>}
      </Panel>
      {qaSignOffDraft && <Panel title="Review and edit QA Sign-Off document">
        <h3>1. Release Overview</h3>
        <div className="settings-grid">
          <Field label="Project Name" value={qaSignOffDraft.projectName} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, projectName: value }))} />
          <Field label="Release Version" value={qaSignOffDraft.releaseVersion} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, releaseVersion: value }))} />
          <Field label="Release Type" value={qaSignOffDraft.releaseType} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, releaseType: value }))} />
          <Field label="Environment" value={qaSignOffDraft.environment} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, environment: value }))} />
          <Field label="Release Date (YYYY-MM-DD)" value={qaSignOffDraft.releaseDate} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, releaseDate: value }))} />
          <Field label="Release Owner" value={qaSignOffDraft.releaseOwner} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, releaseOwner: value }))} />
        </div>
        <h3>2. Scope of Release</h3>
        {qaSignOffDraft.stories.map((story, index) => <div className="selected-story-summary" key={story.id}>
          <strong>{story.id} · {story.title}</strong>
          <Field label={`Story-wise details · ${story.id}`} multiline value={story.details.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({
            ...current,
            stories: current.stories.map((item, itemIndex) => itemIndex === index
              ? { ...item, details: value.split(/\r?\n/).filter((line) => line.trim()) }
              : item),
          }))} />
        </div>)}
        <Field label="Key functional enhancements (one per line)" multiline value={qaSignOffDraft.keyEnhancements.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, keyEnhancements: value.split(/\r?\n/).filter((line) => line.trim()) }))} />
        <h3>3. Testing Summary</h3>
        <Field label="Generated scenarios and test cases" value={qaSignOffDraft.testAssetsSummary} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, testAssetsSummary: value }))} />
        <Field label="Test types performed" multiline value={qaSignOffDraft.testTypesPerformed.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, testTypesPerformed: value.split(/\r?\n/).filter((line) => line.trim()) }))} />
        <Field label="Test environment" value={qaSignOffDraft.testEnvironment} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, testEnvironment: value }))} />
        <Field label="Defects Summary" multiline value={qaSignOffDraft.defectsSummary} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, defectsSummary: value }))} />
        <div className="settings-grid">
          <Field label="Total Bugs Verified" value={qaSignOffDraft.totalBugsVerified} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, totalBugsVerified: value }))} />
          <Field label="Closed Bugs" value={qaSignOffDraft.closedBugs} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, closedBugs: value }))} />
          <Field label="Open Bugs" value={qaSignOffDraft.openBugs} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, openBugs: value }))} />
        </div>
        <Field label="Fixed Bug IDs and titles (one per line)" multiline value={qaSignOffDraft.fixedBugs.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, fixedBugs: value.split(/\r?\n/).filter((line) => line.trim()) }))} />
        <h3>4. Validation Summary</h3>
        <Field label="Validation performed (one per line)" multiline value={qaSignOffDraft.validations.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, validations: value.split(/\r?\n/).filter((line) => line.trim()) }))} />
        <Field label="Important validation scenarios (one per line)" multiline value={qaSignOffDraft.importantScenarios.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, importantScenarios: value.split(/\r?\n/).filter((line) => line.trim()) }))} />
        <Field label="Sample validation queries or test cases (one per line)" multiline value={qaSignOffDraft.sampleCases.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, sampleCases: value.split(/\r?\n/).filter((line) => line.trim()) }))} />
        <Field label="UI validation results" multiline value={qaSignOffDraft.uiValidation} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, uiValidation: value }))} />
        <h3>5. Known Issues</h3>
        <Field label="Known issues and risks (one per line)" multiline value={qaSignOffDraft.knownIssues.join("\n")} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, knownIssues: value.split(/\r?\n/).filter((line) => line.trim()) }))} />
        <h3>6. Sign-Off</h3>
        <div className="table-scroll"><table><thead><tr><th>Role</th><th>Name</th><th>Sign-Off Status</th><th>Date</th></tr></thead><tbody>
          <tr><td>QA</td><td>{qaSignOffDraft.qaName || "Not specified"}</td><td>{qaSignOffDraft.qaStatus}</td><td>{qaSignOffDraft.qaDate || "Not recorded"}</td></tr>
          <tr><td>Dev</td><td>Not recorded</td><td>Pending</td><td>Not recorded</td></tr>
          <tr><td>PM</td><td>Not recorded</td><td>Pending</td><td>Not recorded</td></tr>
        </tbody></table></div>
        <Field label="QA Name" value={qaSignOffDraft.qaName} onChange={(value) => updateQaSignOffDraft((current) => ({ ...current, qaName: value }))} />
        <div className="inline-actions">
          <ActionButton secondary disabled={loading} onClick={() => updateQaSignOffDraft((current) => ({ ...current, qaStatus: "Pending", qaDate: "" }))}>Reset QA approval</ActionButton>
          <ActionButton disabled={loading || qaSignOffDraft.qaStatus === "Approved"} onClick={() => void approveAndDownloadQaSignOff()}>Approve QA Sign-Off and Download DOCX</ActionButton>
        </div>
        <p className="helper-text">Final download requires an explicit QA approval. The approved document is downloaded, not stored server-side. Developer and PM remain pending because no approvals have been recorded.</p>
      </Panel>}
      <Panel title="QA review approvals">
        <p className="helper-text">Approval is a QA decision. A generated review remains a draft until explicitly approved.</p>
        {selectedStoryIds.length === 0 && <p className="empty-state">Select one or more stories with saved reviews to view their sign-off state.</p>}
        {selectedStories.map((story) => {
          const record = selectedStoryIds.length === 1 ? activeRecord : latestRecord(reviewData, story.id);
          if (!record) {
            return <p className="empty-state" key={story.id}>{story.id} has no saved review yet.</p>;
          }
          return <div className="selected-story-summary" key={story.id}>
            <strong>{story.id} · {record.review.userStory.title}</strong>
            <small>{statusLabel(record.status)} · Version {record.version} · {record.review.testCases.length} test cases · {record.review.gaps.length} gaps · {record.review.scenarios.length} scenarios</small>
            <div className="inline-actions">
              <ActionButton secondary disabled={loading} onClick={() => void decideReview("rejected", record)}>Reject review</ActionButton>
              <ActionButton disabled={loading} onClick={() => void decideReview("approved", record)}>Approve review</ActionButton>
            </div>
          </div>;
        })}
      </Panel>
      <Panel title="Review version history">
        {selectedStories.length === 0 && <p className="empty-state">Select stories to view their saved review versions.</p>}
        {selectedStories.map((story) => {
          const records = reviewData[story.id] ?? [];
          return <div key={story.id} className="review-history-group">
            <h3>{story.id} · {story.title}</h3>
            {records.length === 0 ? <p className="empty-state">No saved review versions.</p> : records.map((record) => <button className="history-row" key={record.id} onClick={() => {
              selectStory(story.id);
              setSelectedReviewVersionIds((current) => ({ ...current, [story.id]: record.id }));
            }}>
              <span><strong>Version {record.version} · {statusLabel(record.status)}</strong><small>{record.updatedAt} · {record.review.testCases.length} test cases</small></span>
              <span>{record.id === activeRecord?.id ? "Selected" : "Open"}</span>
            </button>)}
          </div>;
        })}
      </Panel>
      <Panel title="Release report sign-offs">
        {reports.map((report) => <div className="history-row report-row" key={report.id}>
          <span><strong>{report.releaseName}</strong><small>{report.status} · {report.qaSignOff}</small></span>
          {report.status === "draft" && <ActionButton onClick={() => void signOffReport(report)}>Sign off</ActionButton>}
        </div>)}
        {reports.length === 0 && <p className="empty-state">No release reports awaiting sign-off.</p>}
      </Panel>
    </>;
  }

  function renderSettings() {
    if (!settings) return <p className="empty-state">Settings are not available.</p>;
    if (page === "model-settings") {
      const currentProfile = aiProviderSettings?.providers.find((profile) => profile.provider === selectedProvider);
      const providerStatusLabel = providerTestStatus === "connected"
        ? "Connection verified"
        : providerTestStatus === "testing"
          ? "Testing connection"
          : providerTestStatus === "error"
            ? "Connection failed"
            : "Not connected";
      return <>
        <Panel title="AI provider configuration">
          <div className={`status-banner ${providerTestStatus === "connected" ? "" : "warning"}`} role="status" aria-live="polite">
            <strong>{providerStatusLabel}</strong>
            <span>{providerTestStatus === "error"
              ? "The connection could not be verified. See the error message above and check the API key, model, and provider access."
              : "Ollama is the initial default. Cloud providers are not contacted until you explicitly test the connection. Cloud story data is blocked unless company authorization is confirmed."}</span>
          </div>
          <form className="workspace-form" onSubmit={(event) => void saveAiProvider(event)}>
            <label className="workspace-field"><span>Provider</span>
              <select value={selectedProvider} onChange={(event) => selectProvider(event.target.value as AiProviderKind)}>
                {aiProviders.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <Field label="Model" value={providerModel} onChange={(value) => { setProviderModel(value); setProviderTestStatus("not-tested"); }} />
            {selectedProvider !== "ollama" && <Field label="Base URL" value={providerBaseUrl} onChange={(value) => { setProviderBaseUrl(value); setProviderTestStatus("not-tested"); }} />}
            {selectedProvider === "ollama" && <Field label="Ollama Base URL (loopback only)" value={providerBaseUrl} onChange={(value) => { setProviderBaseUrl(value); setProviderTestStatus("not-tested"); }} />}
            {selectedProvider !== "ollama" && <SecretField label="API Key" value={providerApiKey} onChange={(value) => { setProviderApiKey(value); setProviderTestStatus("not-tested"); }} configured={currentProfile?.hasApiKey} />}
            {selectedProvider !== "ollama" && <label className="workspace-field">
              <span>Company authorization</span>
              <span className="inline-checkbox"><input type="checkbox" checked={cloudDataAuthorized} onChange={(event) => setCloudDataAuthorized(event.target.checked)} /> I am authorized to send company requirements to this cloud provider.</span>
            </label>}
            <p className="helper-text">Credentials are encrypted server-side and never returned to the browser. Output is schema-validated for every workflow. Ollama requires no API key; the initial model is qwen3:4b and its thinking mode remains disabled.</p>
            <div className="inline-actions">
              <ActionButton type="submit" disabled={loading || !providerModel.trim()}>{providerAction === "saving" ? "Saving..." : "Save Configuration"}</ActionButton>
              <ActionButton secondary onClick={() => void testAiProvider()} disabled={loading || !providerModel.trim() || (selectedProvider !== "ollama" && !cloudDataAuthorized)}>{providerAction === "testing" ? "Testing..." : "Test Connection"}</ActionButton>
            </div>
            {selectedProvider !== "ollama" && !cloudDataAuthorized && <p className="helper-text" role="note">Confirm company authorization before testing or using a cloud AI provider.</p>}
          </form>
        </Panel>
        <Panel title="Configured providers">
          {(aiProviderSettings?.providers ?? []).map((profile) => <div className="history-row" key={profile.id}>
            <span><strong>{aiProviders.find((item) => item.value === profile.provider)?.label} · {profile.model}</strong><small>{profile.isDefault ? "Default" : "Configured"} · {profile.connectionState} · API key {profile.hasApiKey ? "saved" : "not configured"}</small></span>
            <div className="inline-actions">
              {!profile.isDefault && <ActionButton
                secondary
                onClick={() => void setDefaultAiProvider(profile)}
                disabled={loading || profile.connectionState !== "connected" || (profile.provider !== "ollama" && (!profile.cloudDataAuthorized || !profile.hasApiKey))}
              >Set as Default</ActionButton>}
              {profile.provider !== "ollama" && <ActionButton secondary onClick={() => void disconnectAiProvider(profile)} disabled={loading}>Disconnect</ActionButton>}
            </div>
          </div>)}
        </Panel>
      </>;
    }
    if (page === "azure-settings") {
      const currentAzure = azureConfiguration;
      if (!currentAzure) return <p className="empty-state">Azure DevOps settings are loading.</p>;
      return <>
        <Panel title="Azure DevOps connection">
          <div className={`status-banner ${currentAzure.connectionState === "Connected" ? "" : "warning"}`}>
            <strong>{currentAzure.connectionState}</strong>
            <span>{currentAzure.connectionState === "Connected" ? "Connection was validated. Only permissions shown below are enabled." : "No live Azure DevOps requests are made until you explicitly test a saved configuration."}</span>
          </div>
          <form className="workspace-form" onSubmit={(event) => void saveAzureConfig(event)}>
            <Field label="Organization URL" value={currentAzure.organizationUrl} onChange={(value) => setAzureConfiguration((saved) => saved ? { ...saved, organizationUrl: value } : saved)} />
            <Field label="Project" value={currentAzure.project} onChange={(value) => setAzureConfiguration((saved) => saved ? { ...saved, project: value } : saved)} />
            <Field label="Assigned QA user identity" value={currentAzure.qaUserIdentity} onChange={(value) => setAzureConfiguration((saved) => saved ? { ...saved, qaUserIdentity: value } : saved)} />
            <SecretField label="Personal Access Token" value={azurePat} onChange={setAzurePat} configured={currentAzure.hasPat} />
            <p className="helper-text">The PAT is encrypted on the server and never returned. Save stores configuration without connecting; Test Connection validates project access and available permissions. Set QA work-item and Test Plans scopes only as needed.</p>
            <div className="inline-actions">
              <ActionButton type="submit" disabled={loading}>Save Configuration</ActionButton>
              <ActionButton secondary onClick={() => void testAzureConnection()} disabled={loading || (!azurePat.trim() && !currentAzure.hasPat)}>Test Connection</ActionButton>
              {currentAzure.hasPat && <ActionButton secondary onClick={() => void disconnectAzure()} disabled={loading}>Disconnect</ActionButton>}
            </div>
          </form>
          {currentAzure.permissions && <div className="settings-grid">
            {Object.entries({
              readStories: "Read assigned User Stories",
              fetchLinkedBugs: "Fetch linked Bugs",
              createBugs: "Create Bugs",
              linkBugs: "Link Bugs to User Stories",
              testPlans: "Azure Test Plans",
            }).map(([key, label]) => <div key={key}><small>{label}</small><strong>{currentAzure.permissions?.[key as keyof NonNullable<AzureDevOpsSettings["permissions"]>] ? "Allowed" : "Not authorized"}</strong></div>)}
          </div>}
        </Panel>
        {currentAzure.connectionState === "Connected" && <>
          <Panel title="Azure Test Plans">
            <ActionButton secondary onClick={() => void loadAzureTestPlans()} disabled={loading || !currentAzure.permissions?.testPlans}>Load Test Plans</ActionButton>
            {azureTestPlans !== null && <pre className="settings-json">{JSON.stringify(azureTestPlans, null, 2) ?? ""}</pre>}
          </Panel>
          <Panel title="Linked Azure Bugs">
            <label className="workspace-field"><span>User Story</span><select value={azureLinkedStoryId} onChange={(event) => setAzureLinkedStoryId(event.target.value)}>{stories.map((story) => <option key={story.id} value={story.id}>{story.id} · {story.title}</option>)}</select></label>
            <ActionButton secondary onClick={() => void loadAzureLinkedBugs()} disabled={loading || !currentAzure.permissions?.fetchLinkedBugs || !azureLinkedStoryId}>Load Linked Bugs</ActionButton>
            {azureLinkedBugs.length > 0 && <pre className="settings-json">{JSON.stringify(azureLinkedBugs, null, 2) ?? ""}</pre>}
            {azureLinkedBugs.length === 0 && <p className="empty-state">No linked Azure Bugs loaded.</p>}
          </Panel>
        </>}
      </>;
    }
    return <Panel title="User configuration">
      <form className="workspace-form" onSubmit={(event) => void saveSettings(event)}>
        <Field label="Display name" value={settings.user.displayName} onChange={(value) => setSettings((current) => current ? { ...current, user: { ...current.user, displayName: value } } : current)} />
        <Field label="Email" value={settings.user.email} onChange={(value) => setSettings((current) => current ? { ...current, user: { ...current.user, email: value } } : current)} />
        <ActionButton type="submit" disabled={loading}>Save user settings</ActionButton>
      </form>
    </Panel>;
  }

  function renderPage() {
    switch (page) {
      case "dashboard": return renderDashboard();
      case "stories": return renderStories();
      case "analysis": return renderAnalysis();
      case "scenarios": return renderScenarios();
      case "test-cases": return renderTestCases();
      case "test-review": return renderTestReview();
      case "execution": return renderExecution();
      case "bug-assistant": return renderBugAssistant();
      case "bug-history": return renderBugHistory();
      case "reports": return renderReports();
      case "sign-off": return renderSignOff();
      case "azure-settings":
      case "model-settings":
      case "user-settings": return renderSettings();
    }
  }

  return <div className={`workspace-shell ${collapsed ? "sidebar-collapsed" : ""}`}>
    <aside className="workspace-sidebar">
      <div className="sidebar-brand"><span className="brand-mark">Q</span>{!collapsed && <span>AI QA Assistant</span>}</div>
      <button className="collapse-control" onClick={() => setCollapsed((value) => !value)} aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}>{collapsed ? ">" : "<"}</button>
      <nav aria-label="Main navigation">
        {navigation.map((group) => <div className="nav-group" key={group.group}>
          {!collapsed && <p>{group.group}</p>}
          {group.items.map((item) => <button key={item.id} className={`nav-item ${page === item.id ? "active" : ""}`} onClick={() => navigateToPage(item.id)} title={collapsed ? item.label : undefined} aria-current={page === item.id ? "page" : undefined}>
            <span className="nav-icon" aria-hidden="true">{item.label.slice(0, 1)}</span>{!collapsed && <span>{item.label}</span>}
          </button>)}
        </div>)}
      </nav>
      {!collapsed && <div className="sidebar-footer"><strong>QA WORKSPACE</strong><span>{activeProviderLabel}</span><span>Azure DevOps: {azureConfiguration?.connectionState ?? "Not Connected"}</span></div>}
    </aside>
    <main className="workspace-main">
      <header className="workspace-topbar">
        <div><p className="eyebrow">AI QA MANAGEMENT</p><h1>{pageTitles[page]}</h1></div>
        <div className="topbar-status"><span className="local-indicator" />Configured: {activeProviderLabel} <span className="not-connected">ADO {azureConfiguration?.connectionState ?? "Not Connected"}</span></div>
      </header>
      <div className="workspace-content">
        {notification && <div className={`workspace-alert ${notification.kind}`} role={notification.kind === "error" ? "alert" : "status"}>
          {notification.message}
          <button onClick={() => setNotification(null)} aria-label={`Dismiss ${notification.kind} message`}>x</button>
        </div>}
        {loadingData ? <Panel><p className="empty-state">Loading local QA workspace...</p></Panel> : renderPage()}
        {page !== "execution" && review && <div className="current-review-tools">
          <span>Current review: {review.userStory.id} · v{activeRecord?.version} · {activeRecord?.status}</span>
          <ActionButton secondary disabled={loading} onClick={() => void exportCurrentReview()}>Export current review to Excel</ActionButton>
        </div>}
      </div>
    </main>
  </div>;
}

function StorySummary({ story }: { story: AssignedUserStory }) {
  return <div className="story-summary"><p>{story.description}</p><strong>Acceptance criteria</strong><ol>{story.acceptanceCriteria.map((criterion, index) => <li key={`${index}-${criterion}`}>{criterion}</li>)}</ol><span className="mock-tag">MOCK STORY · NOT LIVE AZURE DATA</span></div>;
}

function FindingCard({ finding }: { finding: TestCaseReviewFinding }) {
  return <article className="result-card"><div className="edit-card-title"><strong>{finding.category.replaceAll("-", " ")}</strong><span>{finding.severity}</span></div><p>{finding.description}</p><p><b>Suggestion:</b> {finding.suggestion}</p>{finding.testCaseId && <small>Test case: {finding.testCaseId}</small>}</article>;
}

export default App;
