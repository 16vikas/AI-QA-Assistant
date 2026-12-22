import type {
  AssignedUserStory,
  AzureDevOpsSettings,
  BugReportDraft,
} from "@ai-qa-assistant/shared";
import { QaStore } from "../../storage/sqlite-store.js";

const mockStories: AssignedUserStory[] = [
  {
    id: "MOCK-101",
    title: "Mark lifeguard unavailable for a week",
    description:
      "As a lifeguard, I want to mark myself unavailable for an entire week so that availability replies reflect my schedule.",
    acceptanceCriteria: [
      "A lifeguard marked unavailable for the week is shown as unavailable.",
      "Availability replies must not change the weekly unavailable status.",
    ],
    assignedTo: "mock.qa@example.test",
    state: "Active",
    priority: 2,
    iterationPath: "Sample Project\\Sprint 1",
    workItemUrl: null,
    source: "mock",
    lastSyncedAt: null,
    metadata: { mock: true, reason: "Development sample; not retrieved from Azure DevOps." },
  },
  {
    id: "MOCK-102",
    title: "Reset a forgotten password",
    description:
      "As a registered user, I want to reset my password so that I can regain access to my account.",
    acceptanceCriteria: [
      "A reset link is sent to the registered email address.",
      "The user can set a new password using a valid reset link.",
    ],
    assignedTo: "mock.qa@example.test",
    state: "New",
    priority: 2,
    iterationPath: "Sample Project\\Sprint 1",
    workItemUrl: null,
    source: "mock",
    lastSyncedAt: null,
    metadata: { mock: true, reason: "Development sample; not retrieved from Azure DevOps." },
  },
  {
    id: "MOCK-103",
    title: "Update profile email",
    description: "As a user, I want to update my profile email address.",
    acceptanceCriteria: [
      "A valid email address can be saved.",
      "An invalid email address is not accepted.",
    ],
    assignedTo: "mock.qa@example.test",
    state: "Resolved",
    priority: 3,
    iterationPath: "Sample Project\\Sprint 2",
    workItemUrl: null,
    source: "mock",
    lastSyncedAt: null,
    metadata: { mock: true, reason: "Development sample; not retrieved from Azure DevOps." },
  },
];

const mockBugs: Array<{ id: string; title: string; source: "mock" }> = [
  {
    id: "MOCK-BUG-201",
    title: "Availability replies change an unavailable lifeguard back to confirming",
    source: "mock",
  },
  {
    id: "MOCK-BUG-202",
    title: "Invalid profile email is accepted",
    source: "mock",
  },
];

export interface MockStorySyncResult {
  items: AssignedUserStory[];
  source: "mock";
  connectionState: "not-connected";
  lastSyncedAt: string;
  message: string;
}

export class AzureDevOpsNotConnectedError extends Error {
  constructor(message = "Azure DevOps is Not Connected. Live work-item actions are disabled.") {
    super(message);
    this.name = "AzureDevOpsNotConnectedError";
  }
}

export class MockAzureDevOpsService {
  constructor(private readonly store: QaStore) {}

  initialize(): void {
    this.store.seedMockStories(mockStories);
  }

  getSettings(): AzureDevOpsSettings {
    return this.store.getSettings().azureDevOps;
  }

  async listAssignedStories(search = ""): Promise<AssignedUserStory[]> {
    this.initialize();
    return this.store.listStories(search);
  }

  async syncAssignedStories(): Promise<MockStorySyncResult> {
    this.initialize();
    const lastSyncedAt = new Date().toISOString();
    this.store.setLastSyncAt(lastSyncedAt);
    return {
      items: this.store.listStories(),
      source: "mock",
      connectionState: "not-connected",
      lastSyncedAt,
      message: "Mock stories refreshed. No Azure DevOps connection was made.",
    };
  }

  getLastSyncAt(): string | null {
    return this.store.getLastSyncAt();
  }

  findPossibleDuplicateBugs(
    report: Pick<BugReportDraft, "title" | "description">,
  ): Array<{ id: string; title: string; source: "mock" }> {
    const inputWords = new Set(`${report.title} ${report.description}`.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
    return mockBugs.filter((bug) => {
      const bugWords = bug.title.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
      const overlap = bugWords.filter((word) => inputWords.has(word)).length;
      return overlap >= 3;
    });
  }

  async createBugInAzureDevOps(): Promise<never> {
    throw new AzureDevOpsNotConnectedError();
  }
}
