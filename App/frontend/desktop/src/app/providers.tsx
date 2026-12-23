/** Providers module. */
import { createContext, useContext, useEffect, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { AppClients } from "../api/client-types.js";
import { I18nProvider } from "../i18n/i18n-provider.js";
import { TaskBusProvider } from "../lib/task-bus.js";
import { AppStateProvider, useAppState } from "../state/app-state.js";
import { ThemeProvider } from "../theme/theme-provider.js";
import { useWindowFullScreenSync } from "../utils/window-fullscreen.js";
import { resolveDesktopDisplayLanguage } from "../i18n/display-language.js";
import { PluginUiProvider } from "./plugin-ui-context.js";
import { TeachModeRecordingController } from "./teach-mode-recording-controller.js";
import { isCreditsPreviewMode } from "./credits-preview-mode.js";
import { CreditAccountContext, useCreditAccountState } from "./use-credit-account.js";

/** Contract for api clients context value. */
export interface ApiClientsContextValue {
  clients: AppClients | null;
  setClients: Dispatch<SetStateAction<AppClients | null>>;
}

/** 导出给预览页：没有走 AppProviders 时也能渲染需要本机客户端的弹窗（客户端为空即可）。 */
export const ApiClientsContext = createContext<ApiClientsContextValue | null>(null);

/** Handles app providers. */
export function AppProviders(props: { children: ReactNode }) {
  return (
    <AppStateProvider>
      <ApiClientsProvider>
        <CreditAccountProvider>
          <PluginUiProvider>
            <TaskBusProvider>
              <VisualProviders>{props.children}</VisualProviders>
            </TaskBusProvider>
          </PluginUiProvider>
        </CreditAccountProvider>
      </ApiClientsProvider>
    </AppStateProvider>
  );
}

function CreditAccountProvider(props: { children: ReactNode }) {
  const account = useCreditAccountState();
  return <CreditAccountContext.Provider value={account}>{props.children}</CreditAccountContext.Provider>;
}

/** Handles api clients provider. */
function ApiClientsProvider(props: { children: ReactNode }) {
  const [clients, setClients] = useState<AppClients | null>(null);
  const value = useMemo(() => ({ clients, setClients }), [clients]);

  return <ApiClientsContext.Provider value={value}>{props.children}</ApiClientsContext.Provider>;
}

/** Handles visual providers. */
function VisualProviders(props: { children: ReactNode }) {
  const { state } = useAppState();
  const language = typeof window !== "undefined" && isCreditsPreviewMode() && new URLSearchParams(window.location.search).get("preview-language") === "en-US"
    ? "en-US"
    : resolveDesktopDisplayLanguage(state.bootstrap?.app.language);
  const theme = state.bootstrap?.app.theme ?? "system";
  useWindowFullScreenSync();
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  return (
    <I18nProvider language={language}>
      <ThemeProvider theme={theme}>{props.children}<TeachModeRecordingController /></ThemeProvider>
    </I18nProvider>
  );
}

/** Handles use api clients. */
export function useApiClients(): ApiClientsContextValue {
  const value = useContext(ApiClientsContext);

  if (!value) {
    throw new Error("useApiClients must be used within AppProviders");
  }

  return value;
}

/** Handles use optional api clients. */
export function useOptionalApiClients(): ApiClientsContextValue {
  return useContext(ApiClientsContext) ?? { clients: null, setClients: () => undefined };
}
