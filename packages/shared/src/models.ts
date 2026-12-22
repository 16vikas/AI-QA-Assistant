export type ReviewStatus = "draft" | "in-review" | "approved" | "rejected";
export type Priority = "low" | "medium" | "high" | "critical";
export type WorkItemSource = "mock" | "azure-devops";

export interface UserStory {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
}

export interface AssignedUserStory extends UserStory {
  assignedTo: string | null;
  state: string;
  priority: number | null;
  iterationPath: string | null;
  workItemUrl: string | null;
  source: WorkItemSource;
  lastSyncedAt: string | null;
  metadata: Record<string, string | number | boolean | null>;
}

export interface RequirementGap {
  id: string;
  title: string;
  description: string;
  severity: "low" | "medium" | "high";
  clarificationQuestion: string;
}

export type TestCategory =
  | "positive"
  | "negative"
  | "boundary"
  | "edge"
  | "validation"
  | "integration"
  | "business-rule"
  | "regression";

export interface RequirementAnalysis {
  summary: string;
  gaps: RequirementGap[];
  businessRules: string[];
  dependencies: string[];
  validations: string[];
  missingRequirements: string[];
  ambiguities: string[];
  questions: string[];
  risks: string[];
  recommendations: string[];
}

export interface TestScenario {
  id: string;
  title: string;
  description: string;
  category: TestCategory;
  requiresClarification: boolean;
  requirementReference?: string | null;
  priority?: Priority | null;
  expectedOutcome?: string;
  clarificationNote?: string;
  approvalStatus?: "draft" | "pending-review" | "approved" | "rejected";
}

export interface TestCase {
  id: string;
  scenarioId: string;
  title: string;
  steps: string[];
  expectedResult: string;
  category: TestCategory;
  status: ReviewStatus;
  preconditions?: string[];
  testData?: string[];
  priority?: Priority | null;
  requirementReference?: string | null;
}

export interface TestCaseReviewFinding {
  id: string;
  testCaseId: string | null;
  category:
    | "missing-steps"
    | "unclear-expected-result"
    | "duplicate"
    | "missing-negative"
    | "missing-boundary"
    | "requirement-reference"
    | "test-data"
    | "ambiguity"
    | "other";
  severity: "low" | "medium" | "high";
  description: string;
  suggestion: string;
}

export interface BugReportDraft {
  id: string;
  storyId: string | null;
  title: string;
  description: string;
  preconditions: string | null;
  steps: string[];
  expectedResult: string | null;
  actualResult: string | null;
  environment: string | null;
  severity: "low" | "medium" | "high" | "critical" | null;
  priority: Priority | null;
  missingInformation: string[];
  followUpQuestions: string[];
  duplicateCandidates: Array<{
    id: string;
    title: string;
    source: WorkItemSource;
  }>;
  status: "draft" | "approved" | "submitted";
  azureWorkItemId?: string;
  source: "ai-draft";
  createdAt: string;
  updatedAt: string;
}

export interface AzureDevOpsSettings {
  organizationUrl: string;
  project: string;
  qaUserIdentity: string;
  connectionState: "not-connected" | "connected";
  dataSource: "mock" | "azure-devops";
  hasPat?: boolean;
  permissions?: {
    readStories: boolean;
    fetchLinkedBugs: boolean;
    createBugs: boolean;
    linkBugs: boolean;
    testPlans: boolean;
  };
}

export type AiProviderKind = "ollama" | "openai" | "anthropic" | "openai-compatible";
export type AiProviderConnectionState = "not-tested" | "connected" | "error";

export interface AiProviderProfile {
  id: string;
  provider: AiProviderKind;
  model: string;
  baseUrl: string;
  isDefault: boolean;
  connectionState: AiProviderConnectionState;
  hasApiKey: boolean;
  cloudDataAuthorized: boolean;
  lastTestedAt: string | null;
}

export interface AiProviderSettings {
  providers: AiProviderProfile[];
  defaultProviderId: string;
}

export interface ApplicationSettings {
  azureDevOps: AzureDevOpsSettings;
  user: {
    displayName: string;
    email: string;
  };
}

export interface QaDashboardMetrics {
  assignedStories: number;
  storiesAnalyzed: number;
  storiesWithGeneratedTests: number;
  storiesPendingReview: number;
  storiesReadyForTesting: number;
  savedBugDrafts: number;
  testCaseCoveragePercent: number | null;
}

export interface ReleaseQaReport {
  id: string;
  title: string;
  releaseName: string;
  overview: string;
  scope: string;
  storySummary: string;
  testingSummary: string;
  defectsSummary: string;
  validationSummary: string;
  knownIssues: string[];
  qaSignOff: string;
  status: "draft" | "approved";
  source: "local-records";
  createdAt: string;
  updatedAt: string;
}

export interface QaReview {
  userStory: UserStory;
  gaps: RequirementGap[];
  scenarios: TestScenario[];
  testCases: TestCase[];
  status: ReviewStatus;
  analysis?: RequirementAnalysis;
  findings?: TestCaseReviewFinding[];
  analysisChangedSinceScenarios?: boolean;
  testCasesStale?: boolean;
  version?: number;
  workflowTimestamps?: {
    analysisGeneratedAt?: string;
    scenariosGeneratedAt?: string;
    testCasesGeneratedAt?: string;
    testCaseReviewedAt?: string;
  };
}

export interface QaReviewVersion {
  id: string;
  storyId: string;
  version: number;
  status: ReviewStatus;
  review: QaReview;
  createdAt: string;
  updatedAt: string;
}
