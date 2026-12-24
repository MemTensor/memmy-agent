import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type {
  MemmySideDiveBridge,
  SideDiveSelection,
  SideDiveSetup,
  SideDiveSetupError,
} from "@memmy/desktop-interface";
import type { AppRoutePath } from "../app/routes.js";
import {
  clearSideDiveCloud,
  hasVisitedSideDive,
  markSideDiveVisited,
  pendingSideDiveCloud,
  rememberSideDiveRestart,
  sideDiveRestart,
} from "../app/side-dive-entry.js";
import { useAppState } from "../state/app-state.js";
import { appActions } from "../state/app-actions.js";
import { AppFrame } from "./app-frame.js";
import { ChooseModel, ChooseProtocol, ConfigureModel, Connecting } from "./side-dive-models.js";
import { SideDiveMark } from "./side-dive-mark.js";
import { PermissionDialog, type Permission } from "./side-dive-permissions.js";
import { SideDiveSettingsView } from "./side-dive-settings.js";
import "./side-dive.css";

type Step =
  | "loading" | "model" | "protocol" | "connecting" | "permissions" | "settings"
  | { source: "openai" | "omni"; back: "model" | "protocol" };

export function SideDivePage({ bridge }: { bridge: MemmySideDiveBridge }) {
  const { state, dispatch } = useAppState();
  const [setup, setSetup] = useState<SideDiveSetup>({ ready: false, signedIn: false });
  const [selectionId, setSelectionId] = useState(0);
  const [step, go] = useState<Step>("loading");
  const [pending, setPending] = useState<SideDiveSelection["source"]>();
  const [issue, setIssue] = useState<SideDiveSetupError>();
  const [requested, setRequested] = useState<Permission>();
  const [memoryOpen, setMemoryOpen] = useState(false);
  const version = useRef(0);
  const cloud = useRef(pendingSideDiveCloud());
  const settingsReady = useCallback(() => {
    markSideDiveVisited(state.account.userId);
  }, [state.account.userId]);
  const exitRoute: AppRoutePath =
    cloud.current ??
    [...state.navigation.history]
      .reverse()
      .find((path) => !["/side-dive", "/welcome", "/login", "/onboarding", "/pet"].includes(path)) ??
    "/main";
  const exit = () => {
    rememberSideDiveRestart();
    clearSideDiveCloud();
    dispatch(appActions.navigate(exitRoute));
  };
  const back = () => {
    setIssue(undefined);
    rememberSideDiveRestart();
    if (setup.ready) go("settings");
    else exit();
  };
  const choose = useCallback(
    async (input: SideDiveSelection) => {
      if (input.source === "cloud" && !setup.signedIn && !cloud.current) {
        dispatch(appActions.navigate("/login"));
        return;
      }
      const id = ++version.current;
      setIssue(undefined);
      setPending(input.source);
      const isCustom = input.source === "openai" || input.source === "omni";
      if (!isCustom) go("connecting");
      try {
        const result = await bridge.select(input);
        if (version.current !== id) return;
        if (!result.ok) {
          if (result.error === "login") {
            dispatch(appActions.navigate("/login"));
            return;
          }
          setIssue(result.error);
          if (!isCustom) go("model");
          return;
        }
        const next = await bridge.setup();
        if (version.current !== id) return;
        setSetup(next);
        if (next.ready) {
          rememberSideDiveRestart();
          setSelectionId(id);
          go("settings");
        } else go("permissions");
      } catch {
        if (version.current === id) {
          setIssue("connection");
          if (!isCustom) go("model");
        }
      } finally {
        if (version.current === id) setPending(undefined);
      }
    },
    [bridge, dispatch, setup.signedIn],
  );
  const load = useCallback(async () => {
    const id = ++version.current;
    try {
      const next = await bridge.setup();
      if (id !== version.current) return;
      setSetup(next);
      setIssue(next.issue);
      if (next.issue && next.issue !== "permissions") {
        go("model");
        return;
      }
      if (next.ready && !sideDiveRestart()) go("settings");
      else if (next.source) go("permissions");
      else {
        rememberSideDiveRestart();
        go("model");
      }
    } catch {
      if (id === version.current) {
        setIssue("connection");
        go("model");
      }
    }
  }, [bridge]);
  const initialChoice = useRef(choose);
  useEffect(() => {
    const id = ++version.current;
    // React can mount twice in development. Never start two chargeable connections.
    void Promise.resolve().then(() => {
      if (version.current !== id) return;
      if (cloud.current) {
        clearSideDiveCloud();
        void initialChoice.current({ source: "cloud" });
      } else void load();
    });
    return () => {
      version.current++;
      void bridge.cancelSelection().catch(() => {});
    };
  }, [bridge, load]);

  const switchModel = () => {
    setMemoryOpen(false);
    setIssue(undefined);
    setRequested(undefined);
    go("model");
  };
  const showProtocols = () => {
    setIssue(undefined);
    go("protocol");
  };
  const configure = (source: "openai" | "omni") => {
    setIssue(undefined);
    go({ source, back: step === "protocol" ? "protocol" : "model" });
  };
  const cancel = () => {
    version.current++;
    void bridge.cancelSelection();
    setPending(undefined);
    go("model");
  };
  const view = (
    <div className="sd-content">
      {setup.ready && step !== "loading" ? (
        <SideDiveSettingsView
          key={selectionId}
          bridge={bridge}
          setup={setup}
          switchModel={switchModel}
          permissions={(key, memory = false) => {
            setMemoryOpen(memory);
            setRequested(key);
            go("permissions");
          }}
          missing={load}
          active={step === "settings"}
          onReady={settingsReady}
        />
      ) : (
        <div className="sd-empty" aria-hidden="true">
          {step === "loading" ? <LoaderCircle size={24} className="sd-spin" /> : <SideDiveMark />}
        </div>
      )}
    </div>
  );
  return (
    <>
      <AppFrame title="SideDive" topBarInset>
        {view}
      </AppFrame>
      {step === "model" && (
        <ChooseModel
          choose={(value) => void choose(value)}
          custom={showProtocols}
          omni={() => configure("omni")}
          exit={back}
          issue={issue}
          switching={setup.ready}
        />
      )}
      {step === "connecting" && <Connecting codex={pending === "codex"} close={cancel} />}
      {step === "protocol" && <ChooseProtocol choose={configure} back={switchModel} />}
      {typeof step === "object" && (
        <ConfigureModel
          key={step.source}
          setup={setup}
          source={step.source}
          saving={!!pending}
          issue={issue}
          submit={(value) => void choose(value)}
          back={step.back === "model" ? switchModel : showProtocols}
        />
      )}
      {step === "permissions" && (
        <PermissionDialog
          bridge={bridge}
          requested={requested}
          memoryOpen={memoryOpen && setup.source === "codex"}
          firstOpen={!hasVisitedSideDive(state.account.userId)}
          done={() => {
            settingsReady();
            // Activation and panel opening both succeeded for the selected model.
            setSetup(current => ({ ...current, ready: true, issue: undefined }));
            go("settings");
          }}
          cancel={back}
          switchModel={switchModel}
          review={setup.ready}
        />
      )}
    </>
  );
}
