import type { OfficeIntegrationState, OfficeProvider, OfficeIntegrationStartOptions } from "@memmy/local-api-contracts";

export interface ImOfficeClient {
  getState(provider: OfficeProvider): Promise<OfficeIntegrationState>;
  start(provider: OfficeProvider, options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  cancel(provider: OfficeProvider): Promise<OfficeIntegrationState>;
  disable(provider: OfficeProvider): Promise<OfficeIntegrationState>;
}
