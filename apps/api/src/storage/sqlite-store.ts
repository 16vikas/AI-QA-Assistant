import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync as DatabaseSyncType, SQLOutputValue } from "node:sqlite";
import type {
  ApplicationSettings,
  AiProviderProfile,
  AiProviderSettings,
  AssignedUserStory,
  BugReportDraft,
  QaDashboardMetrics,
  QaReview,
  QaReviewVersion,
  ReleaseQaReport,
  ReviewStatus,
  UserStory,
} from "@ai-qa-assistant/shared";

type SqlRow = Record<string, SQLOutputValue>;
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export type StoredQaReview = QaReviewVersion;

const defaultSettings: ApplicationSettings = {
  azureDevOps: {
    organizationUrl: "",
    project: "",
    qaUserIdentity: "",
    connectionState: "not-connected",
    dataSource: "mock",
  },
  user: { displayName: "", email: "" },
};

function readString(row: SqlRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`Unexpected database value for ${key}.`);
  }
  return value;
}

function readNullableString(row: SqlRow, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

function readNumber(row: SqlRow, key: string): number {
  const value = row[key];
  if (typeof value !== "number") {
    throw new Error(`Unexpected database value for ${key}.`);
  }
  return value;
}

function readJson<T>(row: SqlRow, key: string): T {
  return JSON.parse(readString(row, key)) as T;
}

function storyFromRow(row: SqlRow): AssignedUserStory {
  return {
    id: readString(row, "id"),
    title: readString(row, "title"),
    description: readString(row, "description"),
    acceptanceCriteria: readJson<string[]>(row, "acceptance_criteria_json"),
    assignedTo: readNullableString(row, "assigned_to"),
    state: readString(row, "state"),
    priority:
      typeof row.priority === "number" ? row.priority : null,
    iterationPath: readNullableString(row, "iteration_path"),
    workItemUrl: readNullableString(row, "work_item_url"),
    source: "mock",
    lastSyncedAt: readNullableString(row, "last_synced_at"),
    metadata: readJson<Record<string, string | number | boolean | null>>(
      row,
      "metadata_json",
    ),
  };
}

function reviewFromRow(row: SqlRow): StoredQaReview {
  const review = readJson<QaReview>(row, "review_json");
  return {
    id: readString(row, "id"),
    storyId: readString(row, "story_id"),
    version: readNumber(row, "version"),
    status: readString(row, "status") as ReviewStatus,
    review,
    createdAt: readString(row, "created_at"),
    updatedAt: readString(row, "updated_at"),
  };
}

function defaultDatabasePath(): string {
  const configuredPath = process.env.QA_DATABASE_PATH;
  if (configuredPath) {
    return resolve(configuredPath);
  }

  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "data", "qa-assistant.sqlite");
}

export class QaStore {
  private readonly database: DatabaseSyncType;

  constructor(databasePath = defaultDatabasePath()) {
    if (databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }

    this.database = new DatabaseSync(databasePath);
    this.database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS user_stories (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        assigned_to TEXT,
        state TEXT NOT NULL,
        priority INTEGER,
        iteration_path TEXT,
        work_item_url TEXT,
        source TEXT NOT NULL CHECK (source = 'mock'),
        last_synced_at TEXT,
        metadata_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS qa_reviews (
        id TEXT PRIMARY KEY,
        story_id TEXT NOT NULL REFERENCES user_stories(id),
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        review_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (story_id, version)
      );
      CREATE TABLE IF NOT EXISTS bug_drafts (
        id TEXT PRIMARY KEY,
        story_id TEXT,
        status TEXT NOT NULL,
        report_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS release_reports (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        report_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_provider_configs (
        id TEXT PRIMARY KEY,
        profile_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS secure_credentials (
        key TEXT PRIMARY KEY,
        ciphertext TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS azure_user_stories (
        id TEXT PRIMARY KEY,
        story_json TEXT NOT NULL,
        is_assigned INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
    `);
    const azureStoryColumns = this.database.prepare("PRAGMA table_info(azure_user_stories)").all() as SqlRow[];
    if (!azureStoryColumns.some((column) => readString(column, "name") === "is_assigned")) {
      this.database.exec("ALTER TABLE azure_user_stories ADD COLUMN is_assigned INTEGER NOT NULL DEFAULT 1");
    }

    this.setSettingIfMissing("application", defaultSettings);
    this.setSettingIfMissing("azureDevOpsConfig", defaultSettings.azureDevOps);
    this.database.prepare(
      `INSERT OR IGNORE INTO ai_provider_configs (id, profile_json, updated_at) VALUES (?, ?, ?)`,
    ).run("ollama", JSON.stringify({
      id: "ollama",
      provider: "ollama",
      model: "qwen3:4b",
      baseUrl: process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434",
      isDefault: true,
      connectionState: "not-tested",
      cloudDataAuthorized: false,
      lastTestedAt: null,
    }), new Date().toISOString());
  }

  close(): void {
    this.database.close();
  }

  seedMockStories(stories: AssignedUserStory[]): void {
    const now = new Date().toISOString();
    const statement = this.database.prepare(`
      INSERT OR IGNORE INTO user_stories (
        id, title, description, acceptance_criteria_json, assigned_to, state, priority,
        iteration_path, work_item_url, source, last_synced_at, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'mock', ?, ?, ?, ?)
    `);

    for (const story of stories) {
      statement.run(
        story.id,
        story.title,
        story.description,
        JSON.stringify(story.acceptanceCriteria),
        story.assignedTo,
        story.state,
        story.priority,
        story.iterationPath,
        story.workItemUrl,
        story.lastSyncedAt,
        JSON.stringify(story.metadata),
        now,
        now,
      );
    }
  }

  listStories(search = ""): AssignedUserStory[] {
    const normalizedSearch = search.trim();
    const azureConfig = this.getAzureDevOpsConfig();
    const azureConnected = azureConfig.connectionState === "connected" && azureConfig.permissions?.readStories === true;
    const allAzureRows = this.database.prepare("SELECT id FROM azure_user_stories").all();
    const azureIds = new Set(allAzureRows.map((row) => readString(row as SqlRow, "id")));
    const azureRows = azureConnected
      ? this.database.prepare("SELECT story_json FROM azure_user_stories WHERE is_assigned = 1").all()
      : [];
    const azureStories = azureRows.map((row) => readJson<AssignedUserStory>(row as SqlRow, "story_json"));
    const rows = azureConnected
      ? []
      : normalizedSearch
      ? this.database
          .prepare(
            `SELECT * FROM user_stories
             WHERE lower(title) LIKE lower(?) OR lower(id) LIKE lower(?) OR lower(description) LIKE lower(?)
             ORDER BY id`,
          )
          .all(`%${normalizedSearch}%`, `%${normalizedSearch}%`, `%${normalizedSearch}%`)
      : this.database.prepare("SELECT * FROM user_stories ORDER BY id").all();

    const stories = rows
      .map((row) => storyFromRow(row as SqlRow))
      .filter((story) => !azureIds.has(story.id));
    const normalizedFilter = search.trim().toLowerCase();
    return [...stories, ...(azureConnected ? azureStories : []).filter((story) =>
      !normalizedFilter || `${story.id} ${story.title} ${story.description}`.toLowerCase().includes(normalizedFilter),
    )].sort((first, second) => first.id.localeCompare(second.id));
  }

  getStory(id: string): AssignedUserStory | undefined {
    const azureRow = this.database.prepare("SELECT story_json FROM azure_user_stories WHERE id = ?").get(id);
    if (azureRow) return readJson<AssignedUserStory>(azureRow as SqlRow, "story_json");
    const row = this.database.prepare("SELECT * FROM user_stories WHERE id = ?").get(id);
    return row ? storyFromRow(row as SqlRow) : undefined;
  }

  saveAzureStories(stories: AssignedUserStory[]): void {
    this.database.exec("BEGIN");
    try {
      this.database.prepare("UPDATE azure_user_stories SET is_assigned = 0").run();
      const statement = this.database.prepare(
        `INSERT INTO azure_user_stories (id, story_json, is_assigned, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET story_json = excluded.story_json, is_assigned = 1, updated_at = excluded.updated_at`,
      );
      const now = new Date().toISOString();
      for (const story of stories) statement.run(story.id, JSON.stringify(story), now);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  getSettings(): ApplicationSettings {
    const row = this.database
      .prepare("SELECT value_json FROM app_settings WHERE key = 'application'")
      .get();
    return row ? readJson<ApplicationSettings>(row as SqlRow, "value_json") : defaultSettings;
  }

  saveSettings(settings: ApplicationSettings): ApplicationSettings {
    this.setSetting("application", settings);
    return settings;
  }

  getAiProviderSettings(): AiProviderSettings {
    const rows = this.database.prepare("SELECT id, profile_json FROM ai_provider_configs ORDER BY id").all();
    const providers = rows.map((row) => {
      const value = row as SqlRow;
      const profile = readJson<Omit<AiProviderProfile, "hasApiKey">>(value, "profile_json");
      return {
        ...profile,
        hasApiKey: this.getSecret(`ai:${profile.id}`) !== null,
      };
    });
    const active = providers.find((provider) => provider.isDefault) ?? providers.find((provider) => provider.id === "ollama");
    return { providers, defaultProviderId: active?.id ?? "ollama" };
  }

  getAiProviderProfile(id: string): AiProviderProfile | undefined {
    const row = this.database.prepare("SELECT profile_json FROM ai_provider_configs WHERE id = ?").get(id);
    if (!row) return undefined;
    const profile = readJson<Omit<AiProviderProfile, "hasApiKey">>(row as SqlRow, "profile_json");
    return { ...profile, hasApiKey: this.getSecret(`ai:${id}`) !== null };
  }

  saveAiProviderProfile(profile: Omit<AiProviderProfile, "hasApiKey">, encryptedApiKey?: string): AiProviderProfile {
    if (profile.isDefault) {
      const rows = this.database.prepare("SELECT id, profile_json FROM ai_provider_configs").all();
      for (const row of rows) {
        const existing = readJson<Omit<AiProviderProfile, "hasApiKey">>(row as SqlRow, "profile_json");
        this.database.prepare("UPDATE ai_provider_configs SET profile_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify({ ...existing, isDefault: false }), new Date().toISOString(), existing.id);
      }
    }
    this.database.prepare(
      `INSERT INTO ai_provider_configs (id, profile_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET profile_json = excluded.profile_json, updated_at = excluded.updated_at`,
    ).run(profile.id, JSON.stringify(profile), new Date().toISOString());
    if (encryptedApiKey !== undefined) this.saveSecret(`ai:${profile.id}`, encryptedApiKey);
    return { ...profile, hasApiKey: this.getSecret(`ai:${profile.id}`) !== null };
  }

  setDefaultAiProvider(id: string): AiProviderProfile | undefined {
    const selected = this.getAiProviderProfile(id);
    if (!selected) return undefined;
    const rows = this.database.prepare("SELECT id, profile_json FROM ai_provider_configs").all();
    for (const row of rows) {
      const existing = readJson<Omit<AiProviderProfile, "hasApiKey">>(row as SqlRow, "profile_json");
      this.database.prepare("UPDATE ai_provider_configs SET profile_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify({ ...existing, isDefault: existing.id === id }), new Date().toISOString(), existing.id);
    }
    return this.getAiProviderProfile(id);
  }

  deleteAiProviderProfile(id: string): void {
    this.database.prepare("DELETE FROM ai_provider_configs WHERE id = ?").run(id);
    this.deleteSecret(`ai:${id}`);
    if (id === "ollama") {
      this.database.prepare(
        `INSERT OR IGNORE INTO ai_provider_configs (id, profile_json, updated_at) VALUES (?, ?, ?)`,
      ).run("ollama", JSON.stringify({
        id: "ollama", provider: "ollama", model: "qwen3:4b",
        baseUrl: process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434",
        isDefault: true, connectionState: "not-tested", cloudDataAuthorized: false, lastTestedAt: null,
      }), new Date().toISOString());
    }
    const active = this.getAiProviderSettings();
    if (!active.providers.some((provider) => provider.isDefault)) this.setDefaultAiProvider("ollama");
  }

  getAzureDevOpsConfig(): ApplicationSettings["azureDevOps"] {
    const row = this.database.prepare("SELECT value_json FROM app_settings WHERE key = 'azureDevOpsConfig'").get();
    const config = row
      ? readJson<ApplicationSettings["azureDevOps"]>(row as SqlRow, "value_json")
      : defaultSettings.azureDevOps;
    return { ...config, hasPat: this.getSecret("azure-devops:pat") !== null };
  }

  saveAzureDevOpsConfig(config: ApplicationSettings["azureDevOps"], encryptedPat?: string): ApplicationSettings["azureDevOps"] {
    this.setSetting("azureDevOpsConfig", config);
    if (encryptedPat !== undefined) this.saveSecret("azure-devops:pat", encryptedPat);
    return { ...config, hasPat: this.getSecret("azure-devops:pat") !== null };
  }

  getSecret(key: string): string | null {
    const row = this.database.prepare("SELECT ciphertext FROM secure_credentials WHERE key = ?").get(key);
    return row ? readString(row as SqlRow, "ciphertext") : null;
  }

  saveSecret(key: string, ciphertext: string): void {
    this.database.prepare(
      `INSERT INTO secure_credentials (key, ciphertext, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
    ).run(key, ciphertext, new Date().toISOString());
  }

  deleteSecret(key: string): void {
    this.database.prepare("DELETE FROM secure_credentials WHERE key = ?").run(key);
  }

  setLastSyncAt(timestamp: string): void {
    this.setSetting("lastSyncAt", timestamp);
  }

  getLastSyncAt(): string | null {
    const row = this.database
      .prepare("SELECT value_json FROM app_settings WHERE key = 'lastSyncAt'")
      .get();
    return row ? readJson<string>(row as SqlRow, "value_json") : null;
  }

  saveReview(review: QaReview): StoredQaReview {
    this.ensureStory(review.userStory);
    const versionRow = this.database
      .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM qa_reviews WHERE story_id = ?")
      .get(review.userStory.id) as SqlRow;
    const version = readNumber(versionRow, "version") + 1;
    const id = randomUUID();
    const now = new Date().toISOString();
    const reviewWithVersion = { ...review, version };

    this.database
      .prepare(
        `INSERT INTO qa_reviews (id, story_id, version, status, review_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, review.userStory.id, version, review.status, JSON.stringify(reviewWithVersion), now, now);

    return {
      id,
      storyId: review.userStory.id,
      version,
      status: review.status,
      review: reviewWithVersion,
      createdAt: now,
      updatedAt: now,
    };
  }

  getReview(id: string): StoredQaReview | undefined {
    const row = this.database.prepare("SELECT * FROM qa_reviews WHERE id = ?").get(id);
    return row ? reviewFromRow(row as SqlRow) : undefined;
  }

  getLatestReview(storyId: string): StoredQaReview | undefined {
    const row = this.database
      .prepare(
        "SELECT * FROM qa_reviews WHERE story_id = ? ORDER BY version DESC LIMIT 1",
      )
      .get(storyId);
    return row ? reviewFromRow(row as SqlRow) : undefined;
  }

  listReviews(storyId: string): StoredQaReview[] {
    return this.database
      .prepare("SELECT * FROM qa_reviews WHERE story_id = ? ORDER BY version DESC")
      .all(storyId)
      .map((row) => reviewFromRow(row as SqlRow));
  }

  setReviewStatus(id: string, status: ReviewStatus): StoredQaReview | undefined {
    const existing = this.getReview(id);
    if (!existing) {
      return undefined;
    }

    const updatedReview: QaReview = {
      ...existing.review,
      status,
      testCases: existing.review.testCases.map((testCase) => ({
        ...testCase,
        status: status === "approved" || status === "rejected" ? status : testCase.status,
      })),
    };
    const updatedAt = new Date().toISOString();
    this.database
      .prepare("UPDATE qa_reviews SET status = ?, review_json = ?, updated_at = ? WHERE id = ?")
      .run(status, JSON.stringify(updatedReview), updatedAt, id);

    return { ...existing, status, review: updatedReview, updatedAt };
  }

  saveBugDraft(report: BugReportDraft): BugReportDraft {
    const now = new Date().toISOString();
    const saved = { ...report, updatedAt: now };
    this.database
      .prepare(
        `INSERT INTO bug_drafts (id, story_id, status, report_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(saved.id, saved.storyId, saved.status, JSON.stringify(saved), saved.createdAt, now);
    return saved;
  }

  getBugDraft(id: string): BugReportDraft | undefined {
    const row = this.database
      .prepare("SELECT report_json FROM bug_drafts WHERE id = ?")
      .get(id);
    return row ? readJson<BugReportDraft>(row as SqlRow, "report_json") : undefined;
  }

  listBugDrafts(): BugReportDraft[] {
    return this.database
      .prepare("SELECT report_json FROM bug_drafts ORDER BY updated_at DESC")
      .all()
      .map((row) => readJson<BugReportDraft>(row as SqlRow, "report_json"));
  }

  updateBugDraft(report: BugReportDraft): BugReportDraft | undefined {
    if (!this.getBugDraft(report.id)) {
      return undefined;
    }
    const updated = { ...report, updatedAt: new Date().toISOString() };
    this.database
      .prepare("UPDATE bug_drafts SET status = ?, report_json = ?, updated_at = ? WHERE id = ?")
      .run(updated.status, JSON.stringify(updated), updated.updatedAt, updated.id);
    return updated;
  }

  saveReleaseReport(report: ReleaseQaReport): ReleaseQaReport {
    const now = new Date().toISOString();
    const saved = { ...report, updatedAt: now };
    this.database
      .prepare(
        `INSERT INTO release_reports (id, status, report_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           report_json = excluded.report_json,
           updated_at = excluded.updated_at`,
      )
      .run(saved.id, saved.status, JSON.stringify(saved), saved.createdAt, now);
    return saved;
  }

  listReleaseReports(): ReleaseQaReport[] {
    return this.database
      .prepare("SELECT report_json FROM release_reports ORDER BY updated_at DESC")
      .all()
      .map((row) => readJson<ReleaseQaReport>(row as SqlRow, "report_json"));
  }

  getDashboardMetrics(): QaDashboardMetrics {
    const stories = this.listStories();
    const latestReviews = stories
      .map((story) => this.getLatestReview(story.id))
      .filter((review): review is StoredQaReview => review !== undefined);
    const storiesWithGeneratedTests = latestReviews.filter(
      (record) => record.review.testCases.length > 0,
    ).length;

    return {
      assignedStories: stories.length,
      storiesAnalyzed: latestReviews.filter((record) => record.review.analysis !== undefined).length,
      storiesWithGeneratedTests,
      storiesPendingReview: latestReviews.filter(
        (record) => record.status === "draft" || record.status === "in-review",
      ).length,
      storiesReadyForTesting: latestReviews.filter((record) => record.status === "approved").length,
      savedBugDrafts: this.listBugDrafts().length,
      testCaseCoveragePercent:
        stories.length === 0 ? null : Math.round((storiesWithGeneratedTests / stories.length) * 100),
    };
  }

  private ensureStory(story: UserStory): void {
    this.database
      .prepare(
        `INSERT OR IGNORE INTO user_stories (
          id, title, description, acceptance_criteria_json, assigned_to, state, priority,
          iteration_path, work_item_url, source, last_synced_at, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, 'Local', NULL, NULL, NULL, 'mock', NULL, '{}', ?, ?)`,
      )
      .run(story.id, story.title, story.description, JSON.stringify(story.acceptanceCriteria), new Date().toISOString(), new Date().toISOString());
  }

  private setSettingIfMissing(key: string, value: unknown): void {
    this.database
      .prepare(
        "INSERT OR IGNORE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  private setSetting(key: string, value: unknown): void {
    this.database
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }
}
