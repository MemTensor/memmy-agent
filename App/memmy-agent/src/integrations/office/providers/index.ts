import type { OfficeProvider } from "@memmy/local-api-contracts";
import type { OfficeAdapter } from "../provider.js";
import { dingtalk } from "./dingtalk.js";
import { feishu } from "./feishu.js";
import { wecom } from "./wecom.js";

export const officeProviders: Record<OfficeProvider, OfficeAdapter> = { feishu, dingtalk, wecom };
export const officeProviderIds = Object.keys(officeProviders) as OfficeProvider[];
