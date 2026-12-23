import { useCallback, useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type {
  MemmySkyDiveBridge,
  SkyDiveSelection,
  SkyDiveSetup,
  SkyDiveSetupError,
} from "@memmy/desktop-interface";
import type { AppRoutePath } from "../app/routes.js";
import {
  clearSkyDiveCloud,
  hasVisitedSkyDive,
  markSkyDiveVisited,
  pendingSkyDiveCloud,
  rememberSkyDiveRestart,
  skyDiveRestart,
} from "../app/sky-dive-entry.js";
import { useAppState } from "../state/app-state.js";
import { appActions } from "../state/app-actions.js";
import { AppFrame } from "./app-frame.js";
import { ChooseModel, ChooseProtocol, ConfigureModel, Connecting } from "./sky-dive-models.js";
import { SideDiveMark } from "./side-dive-mark.js";
import { PermissionDialog, type Permission } from "./sky-dive-permissions.js";
import { SkyDiveSettingsView } from "./sky-dive-settings.js";
import "./sky-dive.css";

type Step = "loading" | "model" | "protocol" | "openai" | "omni" | "connecting" | "permissions" | "settings";

export function SkyDivePage({ bridge }: { bridge: MemmySkyDiveBridge }) {
  const { state, dispatch } = useAppState();
  const [setup, setSetup] = useState<SkyDiveSetup>({ ready: false, signedIn: false });
  const [selectionId, setSelectionId] = useState(0);
  const [step, go] = useState<Step>("loading");
  const [pending, setPending] = useState<SkyDiveSelection["source"]>();
  const [issue, setIssue] = useState<SkyDiveSetupError>();
  const [requested, setRequested] = useState<Permission>();
  const version = useRef(0);
  const cloud = useRef(pendingSkyDiveCloud());
  const settingsReady = useCallback(() => {
    markSkyDiveVisited(state.account.userId);
  }, [state.account.userId]);
  const exitRoute: AppRoutePath =
    cloud.current ??
    [...state.navigation.history]
      .reverse()
      .find((path) => !["/sky-dive", "/welcome", "/login", "/onboarding", "/pet"].includes(path)) ??
    "/main";
  const exit = () => {
    rememberSkyDiveRestart();
    clearSkyDiveCloud();
    dispatch(appActions.navigate(exitRoute));
  };
  const back = () => {
    setIssue(undefined);
    rememberSkyDiveRestart();
    if (setup.ready) go("settings");
    else exit();
  };
  const choose = useCallback(
    async (input: SkyDiveSelection) => {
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
          rememberSkyDiveRestart();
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
      if (next.ready && !skyDiveRestart()) go("settings");
      else if (next.source) go("permissions");
      else {
        rememberSkyDiveRestart();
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
        clearSkyDiveCloud();
        void initialChoice.current({ source: "cloud" });
      } else void load();
    });
    return () => {
      version.current++;
      void bridge.cancelSelection().catch(() => {});
    };
  }, [bridge, load]);

  const switchModel = () => {
    setIssue(undefined);
    setRequested(undefined);
    go("model");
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
        <SkyDiveSettingsView
          key={selectionId}
          bridge={bridge}
          setup={setup}
          switchModel={switchModel}
          permissions={(key) => {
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
          custom={() => {
            setIssue(undefined);
            go("protocol");
          }}
          exit={back}
          issue={issue}
          switching={setup.ready}
        />
      )}
      {step === "connecting" && <Connecting codex={pending === "codex"} close={cancel} />}
      {step === "protocol" && <ChooseProtocol choose={go} back={switchModel} />}
      {(step === "openai" || step === "omni") && (
        <ConfigureModel
          key={step}
          setup={setup}
          source={step}
          saving={!!pending}
          issue={issue}
          submit={(value) => void choose(value)}
          back={() => {
            setIssue(undefined);
            go("protocol");
          }}
        />
      )}
      {step === "permissions" && (
        <PermissionDialog
          bridge={bridge}
          requested={requested}
          firstOpen={!hasVisitedSkyDive(state.account.userId)}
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
