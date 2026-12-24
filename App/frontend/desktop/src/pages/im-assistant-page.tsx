import { useTranslation } from "../i18n/use-translation.js";
import { AppFrame } from "./app-frame.js";
import { ImConnectionsPage } from "./im-connections-page.js";

/** Main-sidebar destination for the existing local IM connections. */
export function ImAssistantPage() {
  const { t } = useTranslation();
  return (
    <AppFrame title={t("nav.imAssistant")} reserveTopBar={false}>
      <div className="app-frame-page-content utility-page-content h-full overflow-y-auto" data-content-page data-window-drag-viewport>
        <div className="content-page-inner mx-auto w-full max-w-3xl">
          <ImConnectionsPage />
        </div>
      </div>
    </AppFrame>
  );
}
