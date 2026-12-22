import type { ApplicationSettings, AssignedUserStory, BugReportDraft } from "@ai-qa-assistant/shared";
import { CredentialVault } from "../../security/credential-vault.js";
import { QaStore } from "../../storage/sqlite-store.js";
import { AzureDevOpsNotConnectedError, MockAzureDevOpsService } from "./mock-service.js";

type AzurePermissions = NonNullable<ApplicationSettings["azureDevOps"]["permissions"]>;

export class AzureDevOpsError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "AzureDevOpsError";
  }
}

function organizationBase(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AzureDevOpsError("Enter a valid Azure DevOps organization URL.", 400);
  }
  const validHost = url.hostname === "dev.azure.com" || /^[a-z0-9-]+\.visualstudio\.com$/i.test(url.hostname);
  if (url.protocol !== "https:" || !validHost || url.username || url.password || url.search || url.hash) {
    throw new AzureDevOpsError("Use an HTTPS Azure DevOps organization URL.", 400);
  }
  return new URL(url.toString().replace(/\/+$/, ""));
}

function projectApi(base: URL, project: string, suffix: string): string {
  return `${base.toString()}/${encodeURIComponent(project)}/_apis/${suffix}`;
}

function plainText(value: unknown): string {
  return typeof value === "string" ? value.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").trim() : "";
}

export class AzureDevOpsService {
  private readonly mock: MockAzureDevOpsService;

  constructor(private readonly store: QaStore, private readonly vault = new CredentialVault()) {
    this.mock = new MockAzureDevOpsService(store);
    this.mock.initialize();
  }

  initialize(): void {
    this.mock.initialize();
  }

  getSettings() {
    return this.store.getAzureDevOpsConfig();
  }

  getLastSyncAt(): string | null {
    return this.mock.getLastSyncAt();
  }

  async syncAssignedStories() {
    const config = this.store.getAzureDevOpsConfig();
    if (
      config.connectionState !== "connected" ||
      !config.permissions?.readStories ||
      !this.store.getSecret("azure-devops:pat")
    ) return this.mock.syncAssignedStories();
    const items = await this.listAssignedStories();
    const lastSyncedAt = new Date().toISOString();
    return { items, source: "azure-devops" as const, connectionState: "connected" as const, lastSyncedAt, message: "Assigned User Stories refreshed from Azure DevOps." };
  }

  findPossibleDuplicateBugs(report: Pick<BugReportDraft, "title" | "description">) {
    return this.mock.findPossibleDuplicateBugs(report);
  }

  async createBugInAzureDevOps(report?: BugReportDraft): Promise<unknown> {
    if (!report) throw new AzureDevOpsNotConnectedError();
    return this.createBug(report);
  }

  getStatus() {
    const settings = this.store.getAzureDevOpsConfig();
    return {
      ...settings,
      connectionState: settings.connectionState === "connected" && this.store.getSecret("azure-devops:pat")
        ? "Connected" as const
        : "Not Connected" as const,
      source: settings.dataSource === "azure-devops" ? "AZURE_DEVOPS" as const : "MOCK" as const,
      writeOperationsEnabled: settings.permissions?.createBugs === true,
    };
  }

  async validateSavedConnection() {
    const status = this.getStatus();
    if (status.connectionState !== "Connected") return status;
    const settings = this.store.getAzureDevOpsConfig();
    try {
      const encrypted = this.store.getSecret("azure-devops:pat");
      if (!encrypted) return this.getStatus();
      return await this.testAndSave(settings, this.vault.decrypt(encrypted));
    } catch (error) {
      this.store.saveAzureDevOpsConfig({
        ...settings,
        connectionState: "not-connected",
        dataSource: "mock",
        permissions: undefined,
      });
      return this.getStatus();
    }
  }

  async testAndSave(
    settings: ApplicationSettings["azureDevOps"],
    pat?: string,
  ): Promise<ReturnType<AzureDevOpsService["getStatus"]>> {
    const savedPat = this.store.getSecret("azure-devops:pat");
    const token = pat?.trim() || (savedPat ? this.vault.decrypt(savedPat) : "");
    if (!settings.project.trim() || !settings.qaUserIdentity.trim() || !token) {
      throw new AzureDevOpsError("Organization URL, project, QA identity, and PAT are required.", 400);
    }
    const base = organizationBase(settings.organizationUrl);
    const authorization = `Basic ${Buffer.from(`:${token}`).toString("base64")}`;
    const projectPayload = await this.request(
      `${base.toString()}/_apis/projects/${encodeURIComponent(settings.project)}?api-version=7.1`,
      authorization,
    );
    if (typeof projectPayload !== "object" || projectPayload === null || !("id" in projectPayload)) {
      throw new AzureDevOpsError("Azure DevOps did not return the configured project.", 502);
    }

    let readStories = false;
    let assignedStoryId: number | undefined;
    try {
      const queryResult = await this.request(projectApi(base, settings.project, "wit/wiql?api-version=7.1"), authorization, {
        method: "POST",
        body: JSON.stringify({ query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.AssignedTo] = '${settings.qaUserIdentity.replace(/'/g, "''")}' AND [System.WorkItemType] = 'User Story'` }),
        headers: { "Content-Type": "application/json" },
      });
      readStories = true;
      if (typeof queryResult === "object" && queryResult !== null && "workItems" in queryResult && Array.isArray(queryResult.workItems)) {
        const firstItem = queryResult.workItems.find((item) => typeof item === "object" && item !== null && "id" in item && typeof item.id === "number");
        if (typeof firstItem === "object" && firstItem !== null && "id" in firstItem && typeof firstItem.id === "number") {
          assignedStoryId = firstItem.id;
        }
      }
    } catch (error) {
      if (!(error instanceof AzureDevOpsError) || ![400, 401, 403].includes(error.status)) throw error;
    }

    const permissions: AzurePermissions = {
      readStories,
      fetchLinkedBugs: readStories,
      createBugs: false,
      linkBugs: false,
      testPlans: false,
    };
    try {
      await this.request(projectApi(base, settings.project, "wit/workitems/$Bug?validateOnly=true&api-version=7.1"), authorization, {
        method: "POST",
        headers: { "Content-Type": "application/json-patch+json" },
        body: JSON.stringify([{ op: "add", path: "/fields/System.Title", value: "QA Assistant permission validation" }]),
      });
      permissions.createBugs = true;
    } catch (error) {
      if (!(error instanceof AzureDevOpsError) || ![400, 401, 403].includes(error.status)) throw error;
    }
    if (permissions.createBugs && assignedStoryId !== undefined) {
      try {
        await this.request(projectApi(base, settings.project, "wit/workitems/$Bug?validateOnly=true&api-version=7.1"), authorization, {
          method: "POST",
          headers: { "Content-Type": "application/json-patch+json" },
          body: JSON.stringify([
            { op: "add", path: "/fields/System.Title", value: "QA Assistant link permission validation" },
            { op: "add", path: "/relations/-", value: { rel: "System.LinkTypes.Related", url: projectApi(base, settings.project, `wit/workItems/${assignedStoryId}?api-version=7.1`) } },
          ]),
        });
        permissions.linkBugs = true;
      } catch (error) {
        if (!(error instanceof AzureDevOpsError) || ![400, 401, 403].includes(error.status)) throw error;
      }
    }
    try {
      await this.request(projectApi(base, settings.project, "test/plans?api-version=7.1"), authorization);
      permissions.testPlans = true;
    } catch (error) {
      if (!(error instanceof AzureDevOpsError) || (error.status !== 401 && error.status !== 403)) throw error;
    }

    const encryptedPat = this.vault.encrypt(token);
    this.store.saveAzureDevOpsConfig({
      organizationUrl: base.toString(),
      project: settings.project.trim(),
      qaUserIdentity: settings.qaUserIdentity.trim(),
      connectionState: "connected",
      dataSource: "azure-devops",
      permissions,
    }, encryptedPat);
    return this.getStatus();
  }

  saveDisconnected(settings: ApplicationSettings["azureDevOps"], pat?: string) {
    const normalized = {
      organizationUrl: settings.organizationUrl.trim(),
      project: settings.project.trim(),
      qaUserIdentity: settings.qaUserIdentity.trim(),
      connectionState: "not-connected" as const,
      dataSource: "mock" as const,
      permissions: undefined,
    };
    const encryptedPat = pat?.trim() ? this.vault.encrypt(pat.trim()) : undefined;
    return this.store.saveAzureDevOpsConfig(normalized, encryptedPat);
  }

  disconnect() {
    const settings = this.store.getAzureDevOpsConfig();
    this.store.deleteSecret("azure-devops:pat");
    this.store.saveAzureDevOpsConfig({
      ...settings,
      connectionState: "not-connected",
      dataSource: "mock",
      permissions: undefined,
    });
    return this.getStatus();
  }

  async listAssignedStories(search = ""): Promise<AssignedUserStory[]> {
    const config = this.store.getAzureDevOpsConfig();
    if (config.connectionState === "connected" && config.permissions?.readStories && this.store.getSecret("azure-devops:pat")) {
      return this.listLiveAssignedStories(search);
    }
    return this.mock.listAssignedStories(search);
  }

  private async listLiveAssignedStories(search = ""): Promise<AssignedUserStory[]> {
    const settings = this.requirePermission("readStories");
    const base = organizationBase(settings.organizationUrl);
    const authorization = this.getAuthorization();
    const query = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.AssignedTo] = '${settings.qaUserIdentity.replace(/'/g, "''")}' AND [System.WorkItemType] = 'User Story'`;
    const result = await this.request(projectApi(base, settings.project, "wit/wiql?api-version=7.1"), authorization, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    const ids = typeof result === "object" && result !== null && "workItems" in result && Array.isArray(result.workItems)
      ? result.workItems.flatMap((item) => typeof item === "object" && item !== null && "id" in item && typeof item.id === "number" ? [item.id] : [])
      : [];
    if (!ids.length) {
      this.store.saveAzureStories([]);
      return [];
    }
    const items = await this.request(
      projectApi(base, settings.project, `wit/workitems?ids=${ids.join(",")}&$expand=all&api-version=7.1`),
      authorization,
    );
    const values = typeof items === "object" && items !== null && "value" in items && Array.isArray(items.value) ? items.value : [];
    const stories = values.flatMap((item): AssignedUserStory[] => {
      if (typeof item !== "object" || item === null || !("id" in item) || typeof item.id !== "number" || !("fields" in item) || typeof item.fields !== "object" || item.fields === null) return [];
      const fields = item.fields;
      const title = "System.Title" in fields && typeof fields["System.Title"] === "string" ? fields["System.Title"] : "";
      const description = "System.Description" in fields ? plainText(fields["System.Description"]) : "";
      const acceptanceCriteria = "Microsoft.VSTS.Common.AcceptanceCriteria" in fields
        ? plainText(fields["Microsoft.VSTS.Common.AcceptanceCriteria"]).split(/\r?\n/).map((text) => text.trim()).filter(Boolean)
        : [];
      const story: AssignedUserStory = {
        id: String(item.id),
        title,
        description,
        acceptanceCriteria,
        assignedTo: settings.qaUserIdentity,
        state: "System.State" in fields && typeof fields["System.State"] === "string" ? fields["System.State"] : "Unknown",
        priority: "Microsoft.VSTS.Common.Priority" in fields && typeof fields["Microsoft.VSTS.Common.Priority"] === "number" ? fields["Microsoft.VSTS.Common.Priority"] : null,
        iterationPath: "System.IterationPath" in fields && typeof fields["System.IterationPath"] === "string" ? fields["System.IterationPath"] : null,
        workItemUrl: "url" in item && typeof item.url === "string" ? item.url : null,
        source: "azure-devops",
        lastSyncedAt: new Date().toISOString(),
        metadata: { mock: false },
      };
      return !search || `${story.id} ${story.title} ${story.description}`.toLowerCase().includes(search.toLowerCase()) ? [story] : [];
    });
    this.store.saveAzureStories(stories);
    return stories;
  }

  async linkedBugs(storyId: string): Promise<unknown[]> {
    const settings = this.requirePermission("fetchLinkedBugs");
    const base = organizationBase(settings.organizationUrl);
    const story = await this.request(projectApi(base, settings.project, `wit/workitems/${encodeURIComponent(storyId)}?$expand=relations&api-version=7.1`), this.getAuthorization());
    const relations = typeof story === "object" && story !== null && "relations" in story && Array.isArray(story.relations) ? story.relations : [];
    const ids = relations.flatMap((relation) => {
      if (typeof relation !== "object" || relation === null || !("rel" in relation) || relation.rel !== "System.LinkTypes.Related" || !("url" in relation) || typeof relation.url !== "string") return [];
      const match = relation.url.match(/workItems\/(\d+)/i);
      return match ? [match[1]] : [];
    });
    if (!ids.length) return [];
    const response = await this.request(projectApi(base, settings.project, `wit/workitems?ids=${ids.join(",")}&api-version=7.1`), this.getAuthorization());
    return typeof response === "object" && response !== null && "value" in response && Array.isArray(response.value)
      ? response.value.filter((item) => typeof item === "object" && item !== null && "fields" in item && typeof item.fields === "object" && item.fields !== null && "System.WorkItemType" in item.fields && item.fields["System.WorkItemType"] === "Bug")
      : [];
  }

  async createBug(report: BugReportDraft): Promise<unknown> {
    const settings = this.requirePermission("createBugs");
    if (report.storyId && !settings.permissions?.linkBugs) {
      throw new AzureDevOpsError("The configured Azure DevOps identity cannot link Bugs to User Stories.", 403);
    }
    if (report.storyId && this.store.getStory(report.storyId)?.source !== "azure-devops") {
      throw new AzureDevOpsError("Only a connected Azure DevOps User Story can be linked to a submitted Bug.", 400);
    }
    const base = organizationBase(settings.organizationUrl);
    const patch: Array<{ op: string; path: string; value: unknown }> = [
      { op: "add", path: "/fields/System.Title", value: report.title },
      { op: "add", path: "/fields/System.Description", value: report.description },
    ];
    if (report.storyId) {
      patch.push({
        op: "add",
        path: "/relations/-",
        value: { rel: "System.LinkTypes.Related", url: projectApi(base, settings.project, `wit/workItems/${encodeURIComponent(report.storyId)}?api-version=7.1`) },
      });
    }
    return this.request(projectApi(base, settings.project, "wit/workitems/$Bug?api-version=7.1"), this.getAuthorization(), {
      method: "POST",
      headers: { "Content-Type": "application/json-patch+json" },
      body: JSON.stringify(patch),
    });
  }

  async testPlans(): Promise<unknown> {
    const settings = this.requirePermission("testPlans");
    const base = organizationBase(settings.organizationUrl);
    return this.request(projectApi(base, settings.project, "test/plans?api-version=7.1"), this.getAuthorization());
  }

  private requirePermission(permission: keyof AzurePermissions) {
    const settings = this.store.getAzureDevOpsConfig();
    if (settings.connectionState !== "connected" || !this.store.getSecret("azure-devops:pat")) {
      throw new AzureDevOpsError("Azure DevOps is Not Connected. Live operations are disabled.", 409);
    }
    if (!settings.permissions?.[permission]) throw new AzureDevOpsError("The configured Azure DevOps identity does not have permission for this operation.", 403);
    return settings;
  }

  private getAuthorization(): string {
    const encrypted = this.store.getSecret("azure-devops:pat");
    if (!encrypted) throw new AzureDevOpsError("Azure DevOps credentials are not configured.", 409);
    return `Basic ${Buffer.from(`:${this.vault.decrypt(encrypted)}`).toString("base64")}`;
  }

  private async request(url: string, authorization: string, init: RequestInit = {}): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      let response: Response;
      try {
        response = await fetch(url, {
          ...init,
          headers: { Authorization: authorization, Accept: "application/json", ...init.headers },
          signal: controller.signal,
        });
      } catch {
        throw new AzureDevOpsError(controller.signal.aborted ? "Azure DevOps request timed out." : "Could not connect to Azure DevOps.", controller.signal.aborted ? 504 : 502);
      }
      if (!response.ok) {
        const status = [400, 401, 403].includes(response.status) ? response.status : 502;
        throw new AzureDevOpsError(status === 401 ? "Azure DevOps rejected the PAT." : status === 403 ? "Azure DevOps denied the requested permission." : `Azure DevOps returned HTTP ${response.status}.`, status);
      }
      try {
        return await response.json() as unknown;
      } catch {
        throw new AzureDevOpsError("Azure DevOps returned an invalid response.", 502);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}
