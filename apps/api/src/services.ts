import { AzureDevOpsService } from "./modules/azure-devops/azure-devops-service.js";
import { DynamicAiProviderService } from "./modules/ai-providers/provider-service.js";
import { QaStore } from "./storage/sqlite-store.js";

export interface AppServices {
  store: QaStore;
  azureDevOps: AzureDevOpsService;
  aiProviders: DynamicAiProviderService;
}

let defaultServices: AppServices | undefined;

export function createAppServices(store = new QaStore()): AppServices {
  const azureDevOps = new AzureDevOpsService(store);
  const aiProviders = new DynamicAiProviderService(store);
  return { store, azureDevOps, aiProviders };
}

export function getDefaultAppServices(): AppServices {
  if (!defaultServices) {
    defaultServices = createAppServices();
  }
  return defaultServices;
}
