!include "FileFunc.nsh"
!include "getProcessInfo.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"

!ifndef MEMMY_WM_SETTINGCHANGE
  !define MEMMY_WM_SETTINGCHANGE 0x001A
!endif

!ifndef MEMMY_LANG_SIMPCHINESE
  !define MEMMY_LANG_SIMPCHINESE 2052
!endif

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    ; Keep unsigned QA uninstallers usable if Windows or transfer tools touch the NSIS stub.
    CRCCheck off
  !endif
!macroend

; Force per-user installation by skipping the all-users versus current-user choice and using
; %LOCALAPPDATA%\Programs\Memmy, which remains writable by the current user.
; 1) Program Files requires elevation, and a locked uninstaller can make overwrite installation fail.
; 2) Silent background upgrades use NSIS /currentuser and must match the original installation scope.
; 3) A writable per-user directory enables zero-click silent upgrades without elevation.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifdef BUILD_UNINSTALLER
  ; Only the standalone uninstaller uses electron-builder's process macro.
  Var pid
  Var IsPowerShellAvailable
!endif

Var MemmyInstallerPid
Var MemmyUpgradeRoute
Var MemmyStageTick
Var MemmyStageResult
Var MemmyTimingErrors
!ifdef BUILD_UNINSTALLER
  !define MEMMY_TIMING_FUNCTION un.MemmyWriteTiming
!else
  !define MEMMY_TIMING_FUNCTION MemmyWriteTiming
!endif

!macro MemmyStartTiming
  System::Call 'kernel32::GetTickCount() i.s'
  Pop $MemmyStageTick
!macroend

; End one interval and start the next after logging. Never leak register changes
; or log I/O errors into electron-builder's uninstall result / retry handling.
!macro MemmyTiming STAGE RESULT
  StrCpy $MemmyStageResult "stage=${STAGE} result=${RESULT}"
  Call ${MEMMY_TIMING_FUNCTION}
!macroend

Function ${MEMMY_TIMING_FUNCTION}
  StrCpy $MemmyTimingErrors "0"
  IfErrors 0 +2
  StrCpy $MemmyTimingErrors "1"
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  System::Call 'kernel32::GetTickCount() i.r0'
  IntOp $0 $0 - $MemmyStageTick
  CreateDirectory "$LOCALAPPDATA\Memmy\upgrade-logs"
  ClearErrors
  FileOpen $1 "$LOCALAPPDATA\Memmy\upgrade-logs\installer-timing.log" a
  IfErrors memmy_timing_done
  FileSeek $1 0 END
  ${GetTime} "" "LS" $2 $3 $4 $5 $6 $7 $8
  FileWrite $1 "$4-$3-$2T$6:$7:$8Z version=${VERSION} pid=$MemmyInstallerPid route=$MemmyUpgradeRoute $MemmyStageResult elapsedMs=$0$\r$\n"
  FileClose $1

  memmy_timing_done:
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
    !insertmacro MemmyStartTiming
    ClearErrors
    StrCmp $MemmyTimingErrors "1" 0 +2
    SetErrors
FunctionEnd

!macro MemmyCloseInstalledProcesses
  InitPluginsDir
  memmy_guard_check:
    ClearErrors
    File /oname=$PLUGINSDIR\MemmyWindowsInstallGuard.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsInstallGuard.ps1"
    IfErrors memmy_guard_failed
    StrCpy $R0 "$MemmyPreviousInstallDir"
    StrCmp $MemmyIsRelayedUpgrade "1" 0 +2
    StrCpy $R0 "$MemmyUpgradeSourceInstallDir"
    StrCmp $R0 "" 0 +2
    StrCpy $R0 "$INSTDIR"

    StrCpy $R1 ""
    ${IfNot} ${isUpdated}
    ${AndIfNot} ${Silent}
      StrCpy $R1 "-CheckOnly"
    ${EndIf}

  memmy_guard_run:
    !insertmacro MemmyStartTiming
    nsExec::ExecToStack /TIMEOUT=45000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\MemmyWindowsInstallGuard.ps1" -SourceDir "$R0" -TargetDir "$INSTDIR" $R1'
    Pop $0
    Pop $1
    !insertmacro MemmyTiming install-guard "$0"
    DetailPrint "Memmy exit check ($0) $1"
    StrCmp $0 "0" memmy_guard_done
    StrCmp $0 "10" 0 memmy_guard_failed
    StrCmp $R1 "-CheckOnly" 0 memmy_guard_failed
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDCANCEL IDCANCEL memmy_guard_cancel
    DetailPrint "$(appClosing)"
    StrCpy $R1 ""
    Goto memmy_guard_run

  memmy_guard_failed:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY memmy_guard_check
  memmy_guard_cancel:
    SetErrorLevel 5
    Quit
  memmy_guard_done:
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    ; A standalone uninstaller can have a stale $INSTDIR. Preserve its current-user fallback.
    System::Call 'kernel32::GetCurrentProcessId() i.s'
    Pop $MemmyInstallerPid
    StrCpy $MemmyUpgradeRoute "uninstaller"
    !insertmacro MemmyStartTiming
    ; _CHECK_APP_RUNNING uses 1 for tasklist/taskkill. Probing CIM and the
    ; execution policy first would start PowerShell up to twice for no effect.
    StrCpy $IsPowerShellAvailable "1"
    !insertmacro _CHECK_APP_RUNNING
    !insertmacro MemmyTiming uninstall-guard ok
  !endif

  !ifndef BUILD_UNINSTALLER
    ; Both the fast path and a relay child must verify exit before skipping migration.
    !insertmacro MemmyCloseInstalledProcesses
    StrCmp $MemmyIsRelayedUpgrade "1" memmy_check_app_running_done
    StrCmp $MemmyStandardUpgradeSafe "1" memmy_check_app_running_done
    Call MemmyPrepareDirectDataMigration
    Pop $0
    StrCmp $0 "1" memmy_check_app_running_done
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "$R8"
    ${EndIf}
    SetErrorLevel 5
    Quit

    memmy_check_app_running_done:
      ; electron-builder checks $appExe before deciding whether the old uninstaller may keep
      ; shortcuts. A relayed directory move has no executable in the new target yet, so bridge
      ; only that probe to the verified source installation. customUnInstallCheck restores the
      ; packaged target before any new files or registry entries are written.
      StrCmp $MemmyIsRelayedUpgrade "1" 0 memmy_check_app_running_complete
      StrCpy $appExe "$MemmyUpgradeSourceInstallDir\${PRODUCT_FILENAME}.exe"

    memmy_check_app_running_complete:
      ; Includes the shortcut probe, old uninstaller discovery, copy and all retries.
      !insertmacro MemmyStartTiming
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
  !define MUI_CUSTOMFUNCTION_ABORT MemmyOnUserAbort
  Var MemmyIsRelayedUpgrade
  Var MemmyStandardUpgradeSafe
  Var MemmyInstalledExePath
  Var MemmyInstalledInstallDir
  Var MemmySelectedInstallDir
  Var MemmyFinalDirectoryReady
  Var MemmyRelayInstallerMode
  Var MemmyUpgradeSourceInstallDir
  Var MemmyUpgradeTargetInstallDir
  Var MemmyStandardUpgradeCheckScriptPath
  Var MemmyUpgradeWorkDir
  Var MemmyUpgradeBackupRoot
  Var MemmyUpgradeReopenAfterInstall
  Var MemmyPreviousInstallDir
  Var MemmyPreviousInstalledVersion
  Var MemmyDirectMigrationPrepared
  Var MemmyPreparedInstallDir
  Var MemmyDirectSourceDataPath
  Var MemmyDirectSourceInstallDir
  Var MemmyDirectSourceAuthority
  Var MemmyTargetUserDataPath
  Var MemmyTargetRuntimeHomePath
  Var MemmyDataPointerPath
  Var MemmyMigrationStatePath
  Var MemmyInstallationRecordPath
  Var MemmyMigrationScriptPath
  Var MemmyMigrationLockPath
  Var MemmyMigrationLogPath
  Var MemmyInstallNextButton
  Var MemmyInstallNextText
  Var MemmyLaunchMethod
  Var MemmyLaunchResult
  Var MemmyLaunchStartTick
  Var MemmyLaunchElapsedMs

  ; Completed external-v1 installations can use electron-builder's standard NSIS upgrade.
  ; Legacy or uncertain layouts still relay through a copy outside $INSTDIR so old install-local
  ; data survives the uninstall. The relayed child carries an explicit marker to prevent recursion.
  !macro customInit
    StrCpy $MemmyDirectMigrationPrepared "0"
    StrCpy $MemmyStandardUpgradeSafe "0"
    StrCpy $MemmyPreparedInstallDir ""
    StrCpy $MemmyUpgradeRoute "preflight"
    StrCpy $MemmyFinalDirectoryReady "0"
    System::Call 'kernel32::GetCurrentProcessId() i.r0'
    StrCpy $MemmyInstallerPid $0
    !insertmacro MemmyStartTiming
    ReadRegStr $MemmyPreviousInstallDir HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ; electron-builder stores DisplayVersion under the uninstall key, while
    ; InstallLocation lives under the product key.
    ReadRegStr $MemmyPreviousInstalledVersion HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
    Call MemmyRelayLegacyUpgrade
    StrCmp $MemmyIsRelayedUpgrade "1" memmy_custom_init_done
    Call MemmyShowPreviousInstallDirectoryNotice
    ${If} ${Silent}
      Call MemmyValidateSelectedDirectories
      Pop $0
      StrCmp $0 "1" memmy_custom_init_route memmy_custom_init_failed

      memmy_custom_init_route:
        StrCpy $MemmyFinalDirectoryReady "1"
        Call MemmyRelayLegacyUpgrade
        StrCmp $MemmyUpgradeRoute "blocked" memmy_custom_init_failed memmy_custom_init_done

      memmy_custom_init_failed:
        SetErrorLevel 5
        Quit
    ${EndIf}

    memmy_custom_init_done:
  !macroend

  !macro customPageAfterChangeDir
    Page custom MemmyValidateInstallPage
  !macroend

  ; A relay child is still visible for manual upgrades, but the relay owns the final reopen after
  ; migration completion and version verification. Skipping the child's finish page avoids a
  ; second launch through a shortcut while its proxy is being preserved or refreshed.
  !macro customFinishPage
    Function MemmySkipRelayedFinishPage
      StrCmp $MemmyIsRelayedUpgrade "1" memmy_skip_relayed_finish_page memmy_show_finish_page

      memmy_skip_relayed_finish_page:
        Abort

      memmy_show_finish_page:
    FunctionEnd

    Function MemmyStartAppAfterInstall
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}

      ; The finish-page leave callback runs before the wizard closes. A visible disabled
      ; Finish button acknowledges the first click while Windows resolves the shortcut.
      GetDlgItem $2 $HWNDPARENT 1
      StrCpy $3 "Starting Memmy..."
      StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 +2
      StrCpy $3 "启动中"
      SendMessage $2 ${WM_SETTEXT} 0 "STR:$3"
      EnableWindow $2 0
      StrCpy $0 $HWNDPARENT
      System::Call 'user32::RedrawWindow(i r0, i 0, i 0, i 0x181)'

      System::Call 'kernel32::GetTickCount() i.r2'
      StrCpy $MemmyLaunchStartTick $2
      ; A normal per-user install already has the user's token. Preserve the
      ; de-elevating plug-in only when Setup was explicitly started as admin.
      ${If} ${UAC_IsAdmin}
        StrCpy $MemmyLaunchMethod "StdUtils.ExecShellAsUser"
        ${StdUtils.ExecShellAsUser} $MemmyLaunchResult "$launchLink" "open" "$1"
      ${Else}
        StrCpy $MemmyLaunchMethod "ExecShell"
        StrCpy $MemmyLaunchResult "error"
        ClearErrors
        ExecShell "open" "$launchLink" "$1"
        IfErrors +2
        StrCpy $MemmyLaunchResult "ok"
      ${EndIf}
      System::Call 'kernel32::GetTickCount() i.r2'
      IntOp $MemmyLaunchElapsedMs $2 - $MemmyLaunchStartTick
      Call MemmyLogLaunchResult

      StrCmp $MemmyLaunchResult "ok" memmy_finish_launch_done
      StrCmp $MemmyLaunchResult "fallback" memmy_finish_launch_done
      StrCpy $3 "Memmy was installed, but Setup encountered a launch problem ($MemmyLaunchResult). Try opening Memmy from the Start menu."
      StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 +2
      StrCpy $3 "Memmy 已安装，但安装程序启动时遇到问题（$MemmyLaunchResult）。请尝试从开始菜单打开 Memmy。"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$3"

      memmy_finish_launch_done:
    FunctionEnd

    !define MUI_PAGE_CUSTOMFUNCTION_PRE MemmySkipRelayedFinishPage
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION MemmyStartAppAfterInstall
    !insertmacro MUI_PAGE_FINISH
  !macroend

  ; electron-builder quits directly when the old uninstaller returns a failure code,
  ; so recover the prepared migration before preserving its existing error behavior.
  !macro customUnInstallCheck
    IfErrors memmy_uninstall_check_exec_failed memmy_uninstall_check_restore_target_app_exe

    memmy_uninstall_check_exec_failed:
      !insertmacro MemmyTiming old-uninstall launch-failed
      StrCmp $MemmyIsRelayedUpgrade "1" 0 memmy_uninstall_check_exec_failed_report
      StrCpy $appExe "$MemmyUpgradeTargetInstallDir\${PRODUCT_FILENAME}.exe"

    memmy_uninstall_check_exec_failed_report:
      DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
      Return

    memmy_uninstall_check_restore_target_app_exe:
      !insertmacro MemmyTiming old-uninstall "$R0"
      StrCmp $MemmyIsRelayedUpgrade "1" 0 memmy_uninstall_check_result
      StrCpy $appExe "$MemmyUpgradeTargetInstallDir\${PRODUCT_FILENAME}.exe"

    memmy_uninstall_check_result:
      ${If} $R0 != 0
        Call MemmyRecoverDirectDataMigration
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
        DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
        SetErrorLevel 2
        Quit
      ${EndIf}
  !macroend

  ; Memmy's updater keeps its own downloaded package and relay staging copy.
  ; The electron-updater cache is discarded by pruneWindowsLegacyUpdateCaches.
  !macro MemmyCacheInstaller
    !define MEMMY_TIMED_EXTRACTION
    !insertmacro MemmyTiming extract-and-copy ok
    ${If} ${isUpdated}
      !insertmacro MemmyTiming installer-cache skipped
      ClearErrors
    ${Else}
      !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
      ${If} ${Errors}
        SetErrors
        !insertmacro MemmyTiming installer-cache failed
      ${Else}
        !insertmacro MemmyTiming installer-cache copied
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customInstall
    !ifdef MEMMY_TIMED_EXTRACTION
      !insertmacro MemmyTiming uninstaller-and-registration ok
    !else
      ; Direct electron-builder invocations may use an unpatched template.
      !insertmacro MemmyTiming install-files-and-registration ok
    !endif
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
    Call MemmyAddCliToUserPath
    !insertmacro MemmyTiming cli-path done
    Call MemmyInstallLaunchProxy
    Call MemmyMigrateLoginLaunchProxy
    !insertmacro MemmyPointShortcutsToLaunchProxy
    Call MemmyClearRelayedUpgradeMarkers
    !insertmacro MemmyTiming launcher-and-shortcuts done
    ; Release the direct-install barrier only after every install-time mutation is complete.
    Call MemmyCompleteDirectDataMigration
  !macroend
!endif

!ifdef BUILD_UNINSTALLER
  !macro customUnInstall
    !insertmacro MemmyStartTiming
    Call un.MemmyRemoveCliFromUserPath
    Call un.MemmyRemoveLaunchProxy
    !insertmacro MemmyTiming uninstall-integration done
  !macroend
!endif

!ifndef BUILD_UNINSTALLER
; PowerShell cold starts can exceed 10 s, especially on Windows ARM.
!define MEMMY_RELAY_READY_TIMEOUT_MS 60000

Function MemmyLogLaunchResult
  ; The Finish page closes immediately after this callback, so keep its result
  ; in a small per-user log instead of relying on the hidden NSIS details view.
  DetailPrint "Memmy launch: method=$MemmyLaunchMethod result=$MemmyLaunchResult elapsedMs=$MemmyLaunchElapsedMs"
  CreateDirectory "$LOCALAPPDATA\Memmy\upgrade-logs"
  ClearErrors
  FileOpen $4 "$LOCALAPPDATA\Memmy\upgrade-logs\installer-launch.log" a
  IfErrors memmy_launch_log_done
  ${GetTime} "" "L" $5 $6 $7 $8 $9 $R0 $R1
  FileWrite $4 "$5-$6-$7 $8:$9:$R0 version=${VERSION} method=$MemmyLaunchMethod result=$MemmyLaunchResult elapsedMs=$MemmyLaunchElapsedMs$\r$\n"
  FileClose $4

  memmy_launch_log_done:
FunctionEnd

Function MemmyNormalizeInstallDirectory
  ${GetFileName} "$INSTDIR" $R4
  StrCmp $R4 "${APP_FILENAME}" memmy_normalize_install_done
  StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"

  memmy_normalize_install_done:
FunctionEnd

Function MemmyResolveMigrationPaths
  ${GetRoot} "$INSTDIR" $0
  StrCmp $0 "" memmy_resolve_use_profile
  StrCpy $1 $0 1
  StrCmp $1 "C" memmy_resolve_use_profile
  StrCmp $1 "c" memmy_resolve_use_profile
  StrCpy $MemmyTargetRuntimeHomePath "$0\MemmyData\.memmy"
  Goto memmy_resolve_runtime_done

  memmy_resolve_use_profile:
    StrCpy $MemmyTargetRuntimeHomePath "$PROFILE\.memmy"

  memmy_resolve_runtime_done:
    StrCpy $MemmyTargetUserDataPath "$APPDATA\Memmy"
    StrCpy $MemmyDataPointerPath "$MemmyTargetUserDataPath\data-root.txt"
    StrCpy $MemmyMigrationStatePath "$LOCALAPPDATA\Memmy\data-migration\state.json"
    StrCpy $MemmyInstallationRecordPath "$LOCALAPPDATA\Memmy\data-layout\last-install.json"
    StrCpy $MemmyMigrationLockPath "$LOCALAPPDATA\Memmy\upgrade-staging\active.lock"
    StrCpy $MemmyMigrationLogPath "$LOCALAPPDATA\Memmy\upgrade-logs\data-migration.log"
    StrCmp $MemmyPreviousInstallDir "" 0 memmy_resolve_previous_source
    StrCpy $MemmyDirectSourceDataPath "$INSTDIR\data"
    StrCpy $MemmyDirectSourceInstallDir "$INSTDIR"
    ; A user-selected directory is only a candidate. Without registry evidence, the
    ; migration helper may elevate only an exact persisted install-local record; an
    ; arbitrary residual must never replace already verified external data.
    StrCpy $MemmyDirectSourceAuthority "untrusted-residual"
    Return

  memmy_resolve_previous_source:
    StrCpy $MemmyDirectSourceDataPath "$MemmyPreviousInstallDir\data"
    StrCpy $MemmyDirectSourceInstallDir "$MemmyPreviousInstallDir"
    StrCpy $MemmyDirectSourceAuthority "current-install-authority"
FunctionEnd

Function MemmyShowPreviousInstallDirectoryNotice
  StrCmp $MemmyPreviousInstallDir "" memmy_previous_notice_done
  ${If} ${Silent}
    Goto memmy_previous_notice_done
  ${EndIf}

  StrCpy $R8 "Memmy is already installed at $\"$MemmyPreviousInstallDir$\".$\r$\nUse this directory to install the update. If you want to move Memmy, manually migrate your files before installing in another directory."
  StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_previous_notice_show
  StrCpy $R8 "Memmy 之前安装在“$MemmyPreviousInstallDir”。$\r$\n请使用此目录安装更新；如果要更换目录，请先手动迁移 Memmy 文件。"

  memmy_previous_notice_show:
    MessageBox MB_OK|MB_ICONINFORMATION "$R8"

  memmy_previous_notice_done:
FunctionEnd

; Input: $R0 is the exact directory to validate. Output: pushes "1" when
; that directory supports create/write/delete operations, else "0".
Function MemmyProbeWritableDirectory
  StrCpy $R1 ""
  StrCpy $R2 ""
  StrCpy $R3 ""
  StrCpy $R5 "0"

  IfFileExists "$R0\*.*" memmy_writable_probe_target_ready
  ClearErrors
  CreateDirectory "$R0"
  IfErrors memmy_writable_probe_failed
  StrCpy $R5 "1"

  memmy_writable_probe_target_ready:
    ClearErrors
    GetTempFileName $R1 "$R0"
    IfErrors memmy_writable_probe_failed
    Delete "$R1"
    IfErrors memmy_writable_probe_cleanup_failed
    CreateDirectory "$R1"
    IfErrors memmy_writable_probe_cleanup_failed
    StrCpy $R2 "$R1\write-test.tmp"
    FileOpen $R3 "$R2" w
    IfErrors memmy_writable_probe_cleanup_failed
    FileWrite $R3 "Memmy"
    IfErrors memmy_writable_probe_close_failed
    FileClose $R3
    StrCpy $R3 ""
    ClearErrors
    Delete "$R2"
    IfErrors memmy_writable_probe_cleanup_failed
    StrCpy $R2 ""
    ClearErrors
    RMDir "$R1"
    IfErrors memmy_writable_probe_cleanup_failed
    StrCpy $R1 ""
    ${If} $R5 == "1"
      ClearErrors
      RMDir "$R0"
      IfErrors memmy_writable_probe_failed
      StrCpy $R5 "0"
    ${EndIf}
    Push "1"
    Return

  memmy_writable_probe_close_failed:
    FileClose $R3
    StrCpy $R3 ""

  memmy_writable_probe_cleanup_failed:
    ClearErrors
    ${If} $R2 != ""
      Delete "$R2"
    ${EndIf}
    ${If} $R1 != ""
      Delete "$R1"
      RMDir "$R1"
    ${EndIf}
    ClearErrors

  memmy_writable_probe_failed:
    ${If} $R5 == "1"
      ClearErrors
      RMDir "$R0"
    ${EndIf}
    Push "0"
FunctionEnd

; Resolves and probes the selected install folder, roaming user-data folder, and
; installation-drive runtime folder. Output: pushes "1" on success, else "0".
Function MemmyValidateSelectedDirectories
  !insertmacro MemmyStartTiming
  Call MemmyNormalizeInstallDirectory

  StrCmp $MemmyPreviousInstallDir "" memmy_validate_resolve_paths
  GetFullPathName $R6 "$INSTDIR"
  GetFullPathName $R7 "$MemmyPreviousInstallDir"
  StrCmp $R6 $R7 memmy_validate_resolve_paths
  StrCpy $R8 "Memmy is already installed at $\"$MemmyPreviousInstallDir$\". Choose that directory to continue. If you want to move Memmy, manually migrate your files before installing in another directory."
  StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_validate_previous_directory_failed
  StrCpy $R8 "Memmy 之前安装在“$MemmyPreviousInstallDir”。请返回并选择此目录继续安装；如果要更换目录，请先手动迁移 Memmy 文件。"
  Goto memmy_validate_previous_directory_failed

  memmy_validate_previous_directory_failed:
    Goto memmy_validate_failed

  memmy_validate_resolve_paths:
  Call MemmyResolveMigrationPaths
  ; The ownership helper itself returns immediately for C:, where runtime data
  ; lives under this user's profile. Avoid starting a second PowerShell process
  ; for that exact case; other drives still get the full ownership check.
  ${GetRoot} "$MemmyTargetRuntimeHomePath" $R0
  StrCpy $R1 $R0 1
  StrCmp $R1 "C" memmy_validate_ownership_succeeded
  StrCmp $R1 "c" memmy_validate_ownership_succeeded
  Call MemmyExtractDataMigrationScript
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\MemmyDataMigration\MemmyWindowsRuntimeOwnership.ps1" -RuntimeHomePath "$MemmyTargetRuntimeHomePath"'
  Pop $0
  Pop $1
  StrCmp $0 "0" memmy_validate_ownership_succeeded
  ${If} ${Silent}
    Goto memmy_validate_ownership_denied
  ${EndIf}
  StrCpy $R8 "Cannot verify that this drive's Memmy data belongs to your Windows account. Choose C: for a per-user installation, or a separate drive. Another folder on this same drive cannot isolate the data.$\r$\n$\r$\nI understand the risk and still want to install on this drive."
  StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_validate_ownership_confirm
  StrCpy $R8 "无法确认此盘的 Memmy 数据属于当前 Windows 账户。请选择 C 盘按用户安装，或使用独立盘；选择同一盘上的其他文件夹无法隔离数据。$\r$\n$\r$\n我确认风险，仍要继续安装到该盘。"

  memmy_validate_ownership_confirm:
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$R8" IDYES memmy_accept_drive_risk
    Goto memmy_validate_failed

  memmy_accept_drive_risk:
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\MemmyDataMigration\MemmyWindowsRuntimeOwnership.ps1" -RuntimeHomePath "$MemmyTargetRuntimeHomePath" -AcceptDriveRisk'
    Pop $0
    Pop $1
    StrCmp $0 "0" memmy_validate_ownership_succeeded

  memmy_validate_ownership_denied:
    StrCpy $R8 "Cannot verify that this drive's Memmy data belongs to your Windows account. Choose C: for a per-user installation, or a separate drive. Another folder on this same drive cannot isolate the data."
    StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_validate_failed
    StrCpy $R8 "无法确认此盘的 Memmy 数据属于当前 Windows 账户。请选择 C 盘按用户安装，或使用独立盘；选择同一盘上的其他文件夹无法隔离数据。"
    Goto memmy_validate_failed

  memmy_validate_ownership_succeeded:
  StrCpy $R0 "$INSTDIR"
  Call MemmyProbeWritableDirectory
  Pop $0
  StrCmp $0 "1" memmy_validate_user_data
  StrCpy $R8 "The selected installation folder $\"$INSTDIR$\" does not have permission. Choose another folder."
  StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_validate_failed
  StrCpy $R8 "当前选择的安装文件夹“$INSTDIR”没有权限，请选择其它目录。"
  Goto memmy_validate_failed

  memmy_validate_user_data:
    StrCpy $R0 "$MemmyTargetUserDataPath"
    Call MemmyProbeWritableDirectory
    Pop $0
    StrCmp $0 "1" memmy_validate_runtime
    StrCpy $R8 "The Memmy account data folder $\"$MemmyTargetUserDataPath$\" is not writable."
    StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_validate_failed
    StrCpy $R8 "Memmy 登录数据目录“$MemmyTargetUserDataPath”没有写入权限，无法继续安装。"
    Goto memmy_validate_failed

  memmy_validate_runtime:
    StrCpy $R0 "$MemmyTargetRuntimeHomePath"
    Call MemmyProbeWritableDirectory
    Pop $0
    StrCmp $0 "1" memmy_validate_succeeded
    StrCpy $R8 "The Memmy data folder $\"$MemmyTargetRuntimeHomePath$\" does not have permission. Choose another installation folder."
    StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_validate_failed
    StrCpy $R8 "当前安装位置对应的数据文件夹“$MemmyTargetRuntimeHomePath”没有权限，请选择其它安装目录。"
    Goto memmy_validate_failed

  memmy_validate_succeeded:
    !insertmacro MemmyTiming directory-validation ok
    Push "1"
    Return

  memmy_validate_failed:
    !insertmacro MemmyTiming directory-validation failed
    Push "0"
FunctionEnd

Function MemmyExtractDataMigrationScript
  InitPluginsDir
  CreateDirectory "$PLUGINSDIR\MemmyDataMigration"
  SetOutPath "$PLUGINSDIR\MemmyDataMigration"
  File /oname=MemmyWindowsDataMigration.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsDataMigration.ps1"
  File /oname=MemmyWindowsRuntimeOwnership.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsRuntimeOwnership.ps1"
  StrCpy $MemmyMigrationScriptPath "$PLUGINSDIR\MemmyDataMigration\MemmyWindowsDataMigration.ps1"
FunctionEnd

Function MemmyExtractStandardUpgradeCheckScript
  InitPluginsDir
  CreateDirectory "$PLUGINSDIR\MemmyStandardUpgradeCheck"
  SetOutPath "$PLUGINSDIR\MemmyStandardUpgradeCheck"
  File /oname=MemmyWindowsStandardUpgradeCheck.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsStandardUpgradeCheck.ps1"
  File /oname=MemmyWindowsRuntimeOwnership.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsRuntimeOwnership.ps1"
  StrCpy $MemmyStandardUpgradeCheckScriptPath "$PLUGINSDIR\MemmyStandardUpgradeCheck\MemmyWindowsStandardUpgradeCheck.ps1"
FunctionEnd

; An installed application may bypass relay only when its completed external-v1 record, executable
; version, external data paths, migration state, legacy data directory, and installer location all
; pass the fail-closed PowerShell check. A missing installed executable is a normal fresh install.
Function MemmyEvaluateStandardUpgradeSafety
  StrCpy $MemmyStandardUpgradeSafe "0"
  StrCpy $MemmyUpgradeRoute "relay"
  StrCpy $MemmySelectedInstallDir "$INSTDIR"
  StrCpy $MemmyInstalledInstallDir "$INSTDIR"
  StrCpy $MemmyInstalledExePath "$INSTDIR\${PRODUCT_FILENAME}.exe"
  StrCmp $MemmyPreviousInstallDir "" memmy_standard_check_installed_exe
  StrCpy $MemmyInstalledInstallDir "$MemmyPreviousInstallDir"
  StrCpy $MemmyInstalledExePath "$MemmyPreviousInstallDir\${PRODUCT_FILENAME}.exe"

  memmy_standard_check_installed_exe:
    Call MemmyResolveMigrationPaths
    Call MemmyExtractStandardUpgradeCheckScript
    IfFileExists "$MemmyStandardUpgradeCheckScriptPath" 0 memmy_standard_check_failed
    StrCpy $R5 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    IfFileExists "$R5" 0 memmy_standard_check_failed
    StrCpy $R4 ""
    IfFileExists "$MemmyInstalledExePath" memmy_standard_check_run
    StrCpy $R4 "-AllowMissingExecutable"

  memmy_standard_check_run:
    nsExec::ExecToStack '$\"$R5$\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $\"$MemmyStandardUpgradeCheckScriptPath$\" -InstallDir $\"$MemmyInstalledInstallDir$\" -TargetInstallDir $\"$MemmySelectedInstallDir$\" -TargetUserDataPath $\"$MemmyTargetUserDataPath$\" -TargetRuntimeHomePath $\"$MemmyTargetRuntimeHomePath$\" -InstalledExePath $\"$MemmyInstalledExePath$\" -InstallerPath $\"$EXEPATH$\" -InstallationRecordPath $\"$MemmyInstallationRecordPath$\" -MigrationStatePath $\"$MemmyMigrationStatePath$\" $R4'
    Pop $0
    Pop $1
    DetailPrint "$1"
    StrCmp $0 "0" memmy_standard_check_safe
    StrCmp $0 "2" memmy_standard_check_blocked

  memmy_standard_check_failed:
    DetailPrint "Installed data layout requires the compatibility upgrade relay."
    Return

  memmy_standard_check_safe:
    StrCpy $MemmyStandardUpgradeSafe "1"
    StrCpy $MemmyUpgradeRoute "standard"
    StrCmp $R4 "-AllowMissingExecutable" memmy_standard_check_fresh
    DetailPrint "Completed external-v1 data layout verified; using the standard NSIS upgrade."
    Return

  memmy_standard_check_fresh:
    DetailPrint "No installed Memmy.exe or trusted install-local source was found; using the standard NSIS install path."
    Return

  memmy_standard_check_blocked:
    StrCpy $MemmyUpgradeRoute "blocked"
    StrCpy $R8 "$1"
    DetailPrint "Installation target validation blocked the upgrade."
FunctionEnd

; Performs the migration while the old installation and its registered location still exist.
; Output: pushes "1" on success, else "0" and leaves a user-facing message in $R8.
Function MemmyPrepareDirectDataMigration
  StrCmp $MemmyDirectMigrationPrepared "1" memmy_direct_prepare_already
  Call MemmyResolveMigrationPaths
  Call MemmyExtractDataMigrationScript
  IfFileExists "$MemmyMigrationScriptPath" 0 memmy_direct_prepare_failed

  ; Refresh the previous installation's shortcut proxy before copying. If the
  ; installer later fails, it still points to the old app and becomes usable as
  ; soon as this function releases the lock.
  StrCmp $MemmyPreviousInstallDir "" memmy_direct_prepare_run
  StrCpy $R7 "$INSTDIR"
  StrCpy $INSTDIR "$MemmyPreviousInstallDir"
  Call MemmyInstallLaunchProxy
  StrCpy $INSTDIR "$R7"

  memmy_direct_prepare_run:
    StrCpy $R5 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    !insertmacro MemmyStartTiming
    nsExec::ExecToStack '$\"$R5$\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $\"$MemmyMigrationScriptPath$\" -Mode Prepare -SourceDataPath $\"$MemmyDirectSourceDataPath$\" -SourceAuthority $MemmyDirectSourceAuthority -SourceInstallDir $\"$MemmyDirectSourceInstallDir$\" -TargetInstallDir $\"$INSTDIR$\" -SourceInstalledVersion $\"$MemmyPreviousInstalledVersion$\" -InstallationRecordPath $\"$MemmyInstallationRecordPath$\" -LegacyRuntimeHomePath $\"$PROFILE\.memmy$\" -TargetUserDataPath $\"$MemmyTargetUserDataPath$\" -TargetRuntimeHomePath $\"$MemmyTargetRuntimeHomePath$\" -PointerPath $\"$MemmyDataPointerPath$\" -StatePath $\"$MemmyMigrationStatePath$\" -LockPath $\"$MemmyMigrationLockPath$\" -LogPath $\"$MemmyMigrationLogPath$\" -Owner installer -InstallerPid $MemmyInstallerPid -InstallerPath $\"$EXEPATH$\" -InstallerInstallDir $\"$INSTDIR$\" -AcquireLock'
    Pop $0
    Pop $1
    !insertmacro MemmyTiming migration-prepare "$0"
    StrCmp $0 "0" memmy_direct_prepare_succeeded
    StrCpy $R8 "Memmy data migration could not be prepared. The existing data was left in place; close Memmy and retry the upgrade. Installation will not continue."
    DetailPrint "$R8"
    Goto memmy_direct_prepare_failed

  memmy_direct_prepare_failed:
    StrCpy $R8 "Memmy data migration helper is unavailable. The existing data was left in place; retry the upgrade after repairing the installation. Installation will not continue."
    DetailPrint "$R8"

    StrCpy $MemmyDirectMigrationPrepared "0"
    Push "0"
    Return

  memmy_direct_prepare_succeeded:
    StrCpy $MemmyDirectMigrationPrepared "1"
    StrCpy $MemmyPreparedInstallDir "$INSTDIR"
    Push "1"
    Return

  memmy_direct_prepare_already:
    StrCmp $MemmyPreparedInstallDir $INSTDIR memmy_direct_prepare_already_valid
    DetailPrint "The installation folder changed after data migration started; rolling back and preparing the final folder."
    Call MemmyRecoverDirectDataMigration
    StrCpy $MemmyDirectMigrationPrepared "0"
    Call MemmyResolveMigrationPaths
    Goto memmy_direct_prepare_run

  memmy_direct_prepare_already_valid:
    Push "1"
FunctionEnd

Function MemmyCompleteDirectDataMigration
  StrCmp $MemmyDirectMigrationPrepared "1" 0 memmy_direct_complete_done
  StrCpy $R5 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  !insertmacro MemmyStartTiming
  nsExec::ExecToStack '$\"$R5$\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $\"$MemmyMigrationScriptPath$\" -Mode Complete -SourceDataPath $\"$MemmyDirectSourceDataPath$\" -SourceAuthority $MemmyDirectSourceAuthority -SourceInstallDir $\"$MemmyDirectSourceInstallDir$\" -SourceInstalledVersion $\"$MemmyPreviousInstalledVersion$\" -InstallationRecordPath $\"$MemmyInstallationRecordPath$\" -LegacyRuntimeHomePath $\"$PROFILE\.memmy$\" -TargetUserDataPath $\"$MemmyTargetUserDataPath$\" -TargetRuntimeHomePath $\"$MemmyTargetRuntimeHomePath$\" -PointerPath $\"$MemmyDataPointerPath$\" -StatePath $\"$MemmyMigrationStatePath$\" -LockPath $\"$MemmyMigrationLockPath$\" -LogPath $\"$MemmyMigrationLogPath$\" -Owner installer'
  Pop $0
  Pop $1
  !insertmacro MemmyTiming migration-complete "$0"
  StrCmp $0 "0" memmy_direct_complete_succeeded
  DetailPrint "Memmy data migration completion failed; the migration will be rolled back and installation will continue."
  Call MemmyRecoverDirectDataMigration
  Goto memmy_direct_complete_done

  memmy_direct_complete_succeeded:
    RMDir /r "$MemmyMigrationLockPath"
    StrCpy $MemmyDirectMigrationPrepared "0"

  memmy_direct_complete_done:
FunctionEnd

Function MemmyRecoverDirectDataMigration
  StrCmp $MemmyDirectMigrationPrepared "1" 0 memmy_direct_recover_done
  StrCpy $R5 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  !insertmacro MemmyStartTiming
  nsExec::ExecToStack '$\"$R5$\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $\"$MemmyMigrationScriptPath$\" -Mode Recover -SourceDataPath $\"$MemmyDirectSourceDataPath$\" -SourceAuthority $MemmyDirectSourceAuthority -SourceInstallDir $\"$MemmyDirectSourceInstallDir$\" -SourceInstalledVersion $\"$MemmyPreviousInstalledVersion$\" -InstallationRecordPath $\"$MemmyInstallationRecordPath$\" -LegacyRuntimeHomePath $\"$PROFILE\.memmy$\" -TargetUserDataPath $\"$MemmyTargetUserDataPath$\" -TargetRuntimeHomePath $\"$MemmyTargetRuntimeHomePath$\" -PointerPath $\"$MemmyDataPointerPath$\" -StatePath $\"$MemmyMigrationStatePath$\" -LockPath $\"$MemmyMigrationLockPath$\" -LogPath $\"$MemmyMigrationLogPath$\" -Owner installer'
  Pop $0
  Pop $1
  !insertmacro MemmyTiming migration-recover "$0"
  StrCmp $0 "0" 0 memmy_direct_recover_failed
  RMDir /r "$MemmyMigrationLockPath"
  StrCpy $MemmyDirectMigrationPrepared "0"
  Goto memmy_direct_recover_done

  memmy_direct_recover_failed:
    DetailPrint "Memmy data migration recovery failed with exit code $0; handing the prepared transaction to startup recovery."
    !insertmacro MemmyStartTiming
    nsExec::ExecToStack '$\"$R5$\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $\"$MemmyMigrationScriptPath$\" -Mode RequireRecovery -SourceDataPath $\"$MemmyDirectSourceDataPath$\" -SourceAuthority $MemmyDirectSourceAuthority -SourceInstallDir $\"$MemmyDirectSourceInstallDir$\" -SourceInstalledVersion $\"$MemmyPreviousInstalledVersion$\" -InstallationRecordPath $\"$MemmyInstallationRecordPath$\" -LegacyRuntimeHomePath $\"$PROFILE\.memmy$\" -TargetUserDataPath $\"$MemmyTargetUserDataPath$\" -TargetRuntimeHomePath $\"$MemmyTargetRuntimeHomePath$\" -PointerPath $\"$MemmyDataPointerPath$\" -StatePath $\"$MemmyMigrationStatePath$\" -LockPath $\"$MemmyMigrationLockPath$\" -LogPath $\"$MemmyMigrationLogPath$\" -Owner installer'
    Pop $2
    Pop $3
    !insertmacro MemmyTiming migration-require-recovery "$2"
    StrCmp $2 "0" memmy_direct_recover_handoff_done
    DetailPrint "Memmy startup recovery marker could not be updated; startup will conservatively recover the remaining prepared state."

  memmy_direct_recover_handoff_done:
    ; Never leave an installer-owned lock permanently after installation. Both `prepared`
    ; and `recovery-required` are mandatory rollback phases in the new app startup path.
    RMDir /r "$MemmyMigrationLockPath"
    StrCpy $MemmyDirectMigrationPrepared "0"

  memmy_direct_recover_done:
FunctionEnd

Function .onInstFailed
  !insertmacro MemmyTiming install failed
  Call MemmyRecoverDirectDataMigration
FunctionEnd

Function MemmyOnUserAbort
  Call MemmyRecoverDirectDataMigration
FunctionEnd

Function MemmyShowInstallCheckingFeedback
  GetDlgItem $MemmyInstallNextButton $HWNDPARENT 1
  StrCmp $MemmyInstallNextButton 0 memmy_install_feedback_done
  ${NSD_GetText} $MemmyInstallNextButton $MemmyInstallNextText
  StrCpy $0 "Checking..."
  StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 +2
  StrCpy $0 "检查中"
  SendMessage $MemmyInstallNextButton ${WM_SETTEXT} 0 "STR:$0"
  EnableWindow $MemmyInstallNextButton 0
  ; Paint the wizard and its child controls before synchronous preflight work.
  StrCpy $0 $HWNDPARENT
  System::Call 'user32::RedrawWindow(i r0, i 0, i 0, i 0x181)'

  memmy_install_feedback_done:
FunctionEnd

Function MemmyRestoreInstallButton
  StrCmp $MemmyInstallNextButton 0 memmy_restore_install_done
  SendMessage $MemmyInstallNextButton ${WM_SETTEXT} 0 "STR:$MemmyInstallNextText"
  EnableWindow $MemmyInstallNextButton 1

  memmy_restore_install_done:
FunctionEnd

Function MemmyValidateInstallPage
  ${If} ${Silent}
    Abort
  ${EndIf}
  Call MemmyShowInstallCheckingFeedback
  StrCmp $MemmyIsRelayedUpgrade "1" 0 memmy_validate_page_direct
  Call MemmyValidateSelectedDirectories
  Pop $0
  StrCmp $0 "1" memmy_validate_page_relayed_target memmy_validate_page_show_error

  memmy_validate_page_relayed_target:
    GetFullPathName $1 "$INSTDIR"
    GetFullPathName $2 "$MemmyUpgradeTargetInstallDir"
    StrCmp $1 $2 0 memmy_validate_page_relayed_target_failed
    Goto memmy_validate_page_continue

  memmy_validate_page_relayed_target_failed:
    StrCpy $R8 "The relayed upgrade target changed after compatibility migration started. Go back and select $\"$MemmyUpgradeTargetInstallDir$\"."
    StrCmp $LANGUAGE ${MEMMY_LANG_SIMPCHINESE} 0 memmy_validate_page_show_error
    StrCpy $R8 "兼容迁移开始后安装目录发生了变化。请返回并选择“$MemmyUpgradeTargetInstallDir”。"
    Goto memmy_validate_page_show_error

  memmy_validate_page_direct:
    Call MemmyValidateSelectedDirectories
    Pop $0
    StrCmp $0 "1" 0 memmy_validate_page_show_error
    StrCpy $MemmyFinalDirectoryReady "1"
    Call MemmyRelayLegacyUpgrade
    StrCmp $MemmyUpgradeRoute "blocked" memmy_validate_page_show_error
    Goto memmy_validate_page_continue

  memmy_validate_page_continue:
    Call MemmyRestoreInstallButton
    Abort

  memmy_validate_page_show_error:
    Call MemmyRestoreInstallButton
    nsDialogs::Create 1018
    Pop $2
    StrCmp $2 error 0 memmy_validate_page_show
    ; A failed error page must not skip the directory check and install anyway.
    SetErrorLevel 5
    Quit

  memmy_validate_page_show:
    ${NSD_CreateLabel} 0 0 100% 75u "$R8"
    Pop $4
    GetDlgItem $0 $HWNDPARENT 1
    EnableWindow $0 0
    nsDialogs::Show
FunctionEnd

Function MemmyRelayLegacyUpgrade
  ${GetParameters} $R0

  ClearErrors
  ${GetOptions} $R0 "--memmy-upgrade-relayed" $R1
  IfErrors memmy_relay_check_legacy
  Call MemmyReadRelayedUpgradeContext
  Return

  memmy_relay_check_legacy:
    StrCmp $MemmyFinalDirectoryReady "1" memmy_relay_evaluate
    Return

  memmy_relay_evaluate:
    !insertmacro MemmyStartTiming
    Call MemmyEvaluateStandardUpgradeSafety
    !insertmacro MemmyTiming layout-check "$MemmyUpgradeRoute"
    StrCmp $MemmyStandardUpgradeSafe "1" memmy_relay_done
    StrCmp $MemmyUpgradeRoute "blocked" memmy_relay_blocked
    StrCpy $MemmyUpgradeSourceInstallDir "$MemmyInstalledInstallDir"
    StrCpy $MemmyUpgradeTargetInstallDir "$MemmySelectedInstallDir"
    StrCpy $MemmyRelayInstallerMode "Interactive"
    ${If} ${Silent}
      StrCpy $MemmyRelayInstallerMode "Silent"
    ${EndIf}

    StrCpy $R9 "staging"
    System::Call 'kernel32::GetCurrentProcessId() i .r2'
    StrCmp $2 "" memmy_relay_failed
    StrCmp $2 "0" memmy_relay_failed
    ${GetProcessInfo} $2 $2 $3 $4 $5 $6
    StrCmp $3 "" memmy_relay_failed
    StrCmp $3 "0" memmy_relay_failed
    StrCpy $R1 "$LOCALAPPDATA\Memmy\upgrade-staging\$2"
    StrCpy $R3 "$R1\MemmyWindowsUpgradeRelay.ps1"
    StrCpy $R4 "$R1\Memmy-${VERSION}-upgrade.exe"
    StrCpy $R5 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    StrCpy $R7 "$LOCALAPPDATA\Memmy\upgrade-logs\windows-upgrade.log"
    StrCpy $R8 "$R1\relay-ready"

    ; Direct/manual updates reopen Memmy. A prepared update without the boot-attempt marker was
    ; launched during normal app shutdown and must remain closed. Boot fallback writes .attempt.
    StrCpy $R6 "1"
    IfFileExists "$APPDATA\Memmy\prepared-required-update.json" memmy_relay_resolve_roaming_reopen memmy_relay_check_legacy_reopen

  memmy_relay_resolve_roaming_reopen:
    IfFileExists "$APPDATA\Memmy\prepared-required-update.json.attempt" memmy_relay_stage
    StrCpy $R6 "0"
    Goto memmy_relay_stage

  memmy_relay_check_legacy_reopen:
    IfFileExists "$MemmyUpgradeSourceInstallDir\data\Memmy\prepared-required-update.json" 0 memmy_relay_stage
    IfFileExists "$MemmyUpgradeSourceInstallDir\data\Memmy\prepared-required-update.json.attempt" memmy_relay_stage
    StrCpy $R6 "0"

  memmy_relay_stage:
    ; Refresh the launch proxy before the relay moves $INSTDIR\data. The 1.0.8 proxy only knows
    ; the install-local marker lock, which disappears with that move; the refreshed proxy also
    ; recognizes the relay lock outside $INSTDIR and keeps desktop launches blocked throughout.
    StrCpy $R2 "$INSTDIR"
    StrCpy $INSTDIR "$MemmyUpgradeSourceInstallDir"
    Call MemmyInstallLaunchProxy
    StrCpy $INSTDIR "$R2"
    ClearErrors
    CreateDirectory "$R1"
    SetOutPath "$R1"
    File /oname=MemmyWindowsInstallGuard.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsInstallGuard.ps1"
    IfErrors memmy_relay_failed
    File /oname=MemmyWindowsUpgradeRelay.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsUpgradeRelay.ps1"
    IfErrors memmy_relay_failed
    IfFileExists "$R3" 0 memmy_relay_failed
    File /oname=MemmyWindowsUpgradeCleanup.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsUpgradeCleanup.ps1"
    IfErrors memmy_relay_failed
    IfFileExists "$R1\MemmyWindowsUpgradeCleanup.ps1" 0 memmy_relay_failed
    File /oname=MemmyWindowsDataMigration.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsDataMigration.ps1"
  File /oname=MemmyWindowsRuntimeOwnership.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsRuntimeOwnership.ps1"
    IfErrors memmy_relay_failed
    IfFileExists "$R1\MemmyWindowsDataMigration.ps1" 0 memmy_relay_failed

    ClearErrors
    FileOpen $0 "$R4" w
    IfErrors memmy_relay_failed
    FileClose $0
    CopyFiles /SILENT "$EXEPATH" "$R4"
    IfErrors memmy_relay_failed
    IfFileExists "$R4" 0 memmy_relay_failed
    IfFileExists "$R5" 0 memmy_relay_failed
    Delete "$R8"
    Delete "$R8.accepted"
    Delete "$R8.failed"
    IfFileExists "$R8" memmy_relay_failed
    IfFileExists "$R8.accepted" memmy_relay_failed
    IfFileExists "$R8.failed" memmy_relay_failed

    !insertmacro MemmyTiming relay-staging ok
    StrCpy $R9 "launch"
    ClearErrors
    ExecShell "open" "$R5" '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File $\"$R3$\" -InstallerPath $\"$R4$\" -SourceInstallDir $\"$MemmyUpgradeSourceInstallDir$\" -TargetInstallDir $\"$MemmyUpgradeTargetInstallDir$\" -RequireParentAck -OriginalInstallerPid $2 -LegacyHelperPid $3 -ExpectedVersion $\"${VERSION}$\" -InstalledVersion $\"$MemmyPreviousInstalledVersion$\" -InstallerMode $MemmyRelayInstallerMode -ReopenAfterInstall $R6 -ReadyPath $\"$R8$\" -WorkDir $\"$R1$\" -LogPath $\"$R7$\"' SW_HIDE
    IfErrors memmy_relay_failed
    System::Call 'kernel32::GetTickCount() i.r4'

  memmy_relay_wait_ready:
    StrCpy $R9 "relay-error"
    IfFileExists "$R8.failed" memmy_relay_failed
    IfFileExists "$R8" memmy_relay_ready
    System::Call 'kernel32::GetTickCount() i.r5'
    IntOp $5 $5 - $4
    StrCpy $R9 "ready-timeout"
    IntCmpU $5 ${MEMMY_RELAY_READY_TIMEOUT_MS} memmy_relay_failed 0 memmy_relay_failed
    Sleep 100
    Goto memmy_relay_wait_ready

  memmy_relay_ready:
    ; Only the parent can grant ownership. A late relay must never install after a timeout.
    StrCpy $R9 "accept"
    ClearErrors
    Rename "$R8" "$R8.accepted"
    IfErrors memmy_relay_failed

    !insertmacro MemmyTiming relay-ready accepted
    ; The old 1.0.8 helper must not reopen the old executable while the relay owns the upgrade.
    StrCmp $MemmyRelayInstallerMode "Interactive" memmy_relay_interactive_parent_done
    SetErrorLevel 1602
    Quit

  memmy_relay_interactive_parent_done:
    SetErrorLevel 0
    Quit

  memmy_relay_blocked:
    ${If} ${Silent}
      SetErrorLevel 5
      Quit
    ${EndIf}
    Return

  memmy_relay_failed:
    !insertmacro MemmyTiming relay-failed "$R9"
    CreateDirectory "$LOCALAPPDATA\Memmy\upgrade-logs"
    ClearErrors
    FileOpen $0 "$LOCALAPPDATA\Memmy\upgrade-logs\installer-relay.log" a
    IfErrors memmy_relay_failed_done
    FileSeek $0 0 END
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    FileWrite $0 "$1-$2-$3 $5:$6:$7 version=${VERSION} pid=$MemmyInstallerPid stage=$R9 exit=2$\r$\n"
    FileClose $0
  memmy_relay_failed_done:
    SetOutPath "$INSTDIR"
    SetErrorLevel 2
    Quit

  memmy_relay_done:
FunctionEnd

Function MemmyReadRelayedUpgradeContext
  StrCpy $MemmyIsRelayedUpgrade "0"
  ReadEnvStr $MemmyUpgradeWorkDir "MEMMY_UPGRADE_WORK_DIR"
  ReadEnvStr $MemmyUpgradeBackupRoot "MEMMY_UPGRADE_BACKUP_ROOT"
  ReadEnvStr $MemmyUpgradeReopenAfterInstall "MEMMY_UPGRADE_REOPEN_AFTER_INSTALL"
  ReadEnvStr $MemmyUpgradeSourceInstallDir "MEMMY_UPGRADE_SOURCE_INSTALL_DIR"
  ReadEnvStr $MemmyUpgradeTargetInstallDir "MEMMY_UPGRADE_TARGET_INSTALL_DIR"
  StrCmp $MemmyUpgradeWorkDir "" memmy_relay_context_failed
  StrCmp $MemmyUpgradeBackupRoot "" memmy_relay_context_failed
  StrCmp $MemmyUpgradeSourceInstallDir "" memmy_relay_context_failed
  StrCmp $MemmyUpgradeTargetInstallDir "" memmy_relay_context_failed
  StrCmp $MemmyUpgradeReopenAfterInstall "0" memmy_relay_context_validate_path
  StrCmp $MemmyUpgradeReopenAfterInstall "1" memmy_relay_context_validate_path memmy_relay_context_failed

  memmy_relay_context_validate_path:
    GetFullPathName $6 "$MemmyUpgradeSourceInstallDir"
    StrCmp $6 $MemmyUpgradeSourceInstallDir 0 memmy_relay_context_failed
    GetFullPathName $7 "$MemmyUpgradeTargetInstallDir"
    StrCmp $7 $MemmyUpgradeTargetInstallDir 0 memmy_relay_context_failed
    GetFullPathName $8 "$INSTDIR"
    StrCmp $8 $MemmyUpgradeTargetInstallDir 0 memmy_relay_context_failed
    GetFullPathName $4 "$MemmyUpgradeWorkDir"
    StrCmp $4 $MemmyUpgradeWorkDir 0 memmy_relay_context_failed
    ; The backup root is optional when the previous installation has no data directory.
    ; Validate its exact deterministic path below without requiring it to exist yet.
    StrCpy $0 "$LOCALAPPDATA\Memmy\upgrade-staging\"
    StrLen $1 $0
    StrLen $2 $MemmyUpgradeWorkDir
    IntCmp $2 $1 memmy_relay_context_failed memmy_relay_context_failed memmy_relay_context_compare_path

  memmy_relay_context_compare_path:
    StrCpy $3 $MemmyUpgradeWorkDir $1
    StrCmp $3 $0 0 memmy_relay_context_failed
    StrCpy $4 $MemmyUpgradeWorkDir "" $1
    StrCmp $4 "" memmy_relay_context_failed
    ${GetFileName} "$MemmyUpgradeWorkDir" $5
    StrCmp $4 $5 0 memmy_relay_context_failed
    StrCpy $0 "$MemmyUpgradeSourceInstallDir.memmy-upgrade-backup\$4"
    StrCmp $MemmyUpgradeBackupRoot $0 0 memmy_relay_context_failed
    StrCpy $MemmyIsRelayedUpgrade "1"
    StrCpy $MemmyUpgradeRoute "relay-child"
    Return

  memmy_relay_context_failed:
    SetErrorLevel 2
    Quit
FunctionEnd

Function MemmyClearRelayedUpgradeMarkers
  StrCmp $MemmyIsRelayedUpgrade "1" 0 memmy_clear_relayed_markers_done
  StrCpy $0 "$INSTDIR\data\Memmy\prepared-required-update.json"
  Delete "$0"
  RMDir /r "$0.lock"
  Delete "$0.prompt"
  Delete "$0.attempt"

  memmy_clear_relayed_markers_done:
FunctionEnd

Function MemmyPathContains
  Exch $R1
  Exch
  Exch $R0
  StrCpy $R5 "0"
  StrLen $R2 $R1
  StrLen $R3 $R0
  StrCpy $R4 0

  memmy_path_contains_loop:
    StrCpy $R5 $R0 $R2 $R4
    StrCmp $R5 $R1 memmy_path_contains_found
    IntOp $R4 $R4 + 1
    IntCmp $R4 $R3 memmy_path_contains_not_found memmy_path_contains_loop memmy_path_contains_not_found

  memmy_path_contains_found:
    StrCpy $R5 "1"
    Goto memmy_path_contains_done

  memmy_path_contains_not_found:
    StrCpy $R5 "0"

  memmy_path_contains_done:
    Pop $R1
    Exch $R5
FunctionEnd

Function MemmyAddCliToUserPath
  StrCpy $0 "$INSTDIR\resources\cli"
  IfFileExists "$0\memmy.cmd" 0 memmy_add_cli_done
  IfFileExists "$0\memmy-memory.cmd" 0 memmy_add_cli_done

  ReadRegStr $1 HKCU "Environment" "Path"
  StrCmp $1 "" memmy_add_cli_empty

  Push ";$1;"
  Push ";$0;"
  Call MemmyPathContains
  Pop $2
  StrCmp $2 "1" memmy_add_cli_done
  WriteRegExpandStr HKCU "Environment" "Path" "$1;$0"
  Goto memmy_add_cli_broadcast

  memmy_add_cli_empty:
    WriteRegExpandStr HKCU "Environment" "Path" "$0"

  memmy_add_cli_broadcast:
    System::Call 'user32::SendMessageTimeout(i 0xffff, i ${MEMMY_WM_SETTINGCHANGE}, i 0, t "Environment", i 0x0002, i 5000, *i .r0)'

  memmy_add_cli_done:
FunctionEnd

Function MemmyInstallLaunchProxy
  StrCpy $0 "$LOCALAPPDATA\Memmy\launcher"
  CreateDirectory "$0"
  SetOutPath "$0"
  ; Remove the obsolete proxy for the optional VBScript engine.
  Delete "$0\MemmyLauncher.vbs"
  File /oname=MemmyLauncher.js "${BUILD_RESOURCES_DIR}\MemmyLauncher.js"
  File /oname=Memmy.ico "${BUILD_RESOURCES_DIR}\icon.ico"
  File /oname=update-window-artwork.png "${BUILD_RESOURCES_DIR}\update-window-artwork.png"
  File /oname=MemmyUpdatePrompt.ps1 "${BUILD_RESOURCES_DIR}\MemmyUpdatePrompt.ps1"
  File /oname=MemmyWindowsUpgradeRecovery.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsUpgradeRecovery.ps1"
  File /oname=MemmyWindowsDataMigration.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsDataMigration.ps1"
  File /oname=MemmyWindowsRuntimeOwnership.ps1 "${BUILD_RESOURCES_DIR}\MemmyWindowsRuntimeOwnership.ps1"

  ; Keep the installation path as data. Embedding it in PowerShell source would
  ; interpret legal path characters such as $, backticks, and apostrophes.
  FileOpen $1 "$0\MemmyLauncher.path" w
  FileWriteByte $1 "255"
  FileWriteByte $1 "254"
  FileWriteUTF16LE $1 "$INSTDIR\${PRODUCT_FILENAME}.exe"
  FileClose $1

  File /oname=MemmyLauncher.ps1 "${BUILD_RESOURCES_DIR}\MemmyLauncher.ps1"

  SetOutPath "$INSTDIR"
FunctionEnd

Function MemmyMigrateLoginLaunchProxy
  ; The first sign-in can precede the first app launch after an upgrade. Rewrite
  ; only Electron's existing per-user Run command, preserving its approval state.
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
  StrCmp $0 "" memmy_login_proxy_done
  StrCpy $1 "$LOCALAPPDATA\Memmy\launcher\MemmyLauncher"
  IfFileExists "$1.js" 0 memmy_login_proxy_done
  StrCpy $2 '"$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File'
  StrCpy $3 '"$WINDIR\System32\wscript.exe"'
  ; Electron escaped the literal quotes supplied by older launcher versions.
  StrCmp $0 '$2 "$1.ps1"' memmy_login_proxy_write
  StrCmp $0 '$2 "\"$1.ps1\""' memmy_login_proxy_write
  StrCmp $0 '$3 "$1.vbs"' memmy_login_proxy_write
  StrCmp $0 '$3 "\"$1.vbs\""' memmy_login_proxy_write memmy_login_proxy_done

  memmy_login_proxy_write:
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}" '$3 "$1.js"'
  memmy_login_proxy_done:
    ClearErrors
FunctionEnd

!macro MemmyPointShortcutsToLaunchProxy
  StrCpy $0 "$LOCALAPPDATA\Memmy\launcher"
  StrCpy $1 "$0\MemmyLauncher.js"
  StrCpy $2 "$0\Memmy.ico"
  StrCpy $4 "0"
  IfFileExists "$1" 0 memmy_point_shortcuts_done

  StrCpy $3 "$newStartMenuLink"
  IfFileExists "$3" 0 memmy_point_desktop_shortcut
  CreateShortCut "$3" "$SYSDIR\wscript.exe" "$\"$1$\" shortcut" "$2" 0 "" "" "${APP_DESCRIPTION}"
  ClearErrors
  StrCpy $4 "1"

  memmy_point_desktop_shortcut:
    Push "$CMDLINE"
    Push "no-desktop-shortcut"
    Call MemmyPathContains
    Pop $5
    StrCmp $5 "1" memmy_point_shortcuts_done

    StrCmp $keepShortcuts "false" memmy_point_new_desktop_shortcut
    StrCmp $oldDesktopLink $newDesktopLink memmy_point_existing_new_desktop_shortcut
    IfFileExists "$oldDesktopLink" 0 memmy_point_existing_new_desktop_shortcut
    Rename "$oldDesktopLink" "$newDesktopLink"
    ClearErrors
    Goto memmy_point_new_desktop_shortcut

  memmy_point_existing_new_desktop_shortcut:
    IfFileExists "$newDesktopLink" 0 memmy_point_shortcuts_done

  memmy_point_new_desktop_shortcut:
    StrCpy $3 "$newDesktopLink"
    CreateShortCut "$3" "$SYSDIR\wscript.exe" "$\"$1$\" shortcut" "$2" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    StrCpy $4 "1"

  memmy_point_shortcuts_done:
    StrCmp $4 "1" 0 memmy_point_no_shortcut_refresh
    System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'

  memmy_point_no_shortcut_refresh:
!macroend
!endif

!ifdef BUILD_UNINSTALLER
Function un.onUninstSuccess
  !insertmacro MemmyTiming uninstall-files-and-registration ok
FunctionEnd

Function un.onUninstFailed
  !insertmacro MemmyTiming uninstall-files-and-registration failed
FunctionEnd

Function un.MemmyRemoveCliFromUserPath
  StrCpy $0 "$INSTDIR\resources\cli"
  ReadRegStr $1 HKCU "Environment" "Path"
  StrCmp $1 "" memmy_remove_cli_done
  StrCpy $2 $1

  Push "$1"
  Push "$0;"
  Push ""
  Call un.MemmyRemovePathSegment
  Pop $1
  Push "$1"
  Push ";$0"
  Push ""
  Call un.MemmyRemovePathSegment
  Pop $1
  Push "$1"
  Push "$0"
  Push ""
  Call un.MemmyRemovePathSegment
  Pop $1
  ; No environment change to broadcast when the CLI path was already absent.
  StrCmpS $1 $2 memmy_remove_cli_done
  WriteRegExpandStr HKCU "Environment" "Path" "$1"
  System::Call 'user32::SendMessageTimeout(i 0xffff, i ${MEMMY_WM_SETTINGCHANGE}, i 0, t "Environment", i 0x0002, i 5000, *i .r0)'

  memmy_remove_cli_done:
FunctionEnd

Function un.MemmyRemovePathSegment
  Exch $R2
  Exch
  Exch $R1
  Exch
  Exch 2
  Exch $R0
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  StrCpy $R3 ""
  StrLen $R4 $R0
  StrLen $R5 $R1
  StrCpy $R6 0

  un_memmy_remove_path_loop:
    StrCpy $R7 $R0 $R5 $R6
    StrCmp $R7 $R1 un_memmy_remove_path_match
    StrCpy $R7 $R0 1 $R6
    StrCpy $R3 "$R3$R7"
    IntOp $R6 $R6 + 1
    IntCmp $R6 $R4 un_memmy_remove_path_done un_memmy_remove_path_loop un_memmy_remove_path_done

  un_memmy_remove_path_match:
    StrCpy $R3 "$R3$R2"
    IntOp $R6 $R6 + $R5
    IntCmp $R6 $R4 un_memmy_remove_path_done un_memmy_remove_path_loop un_memmy_remove_path_done

  un_memmy_remove_path_done:
    StrCpy $R0 $R3
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
FunctionEnd

Function un.MemmyRemoveLaunchProxy
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  StrCpy $R0 "$CMDLINE"
  StrCpy $R1 "keep-shortcuts"
  StrLen $R2 $R1
  StrLen $R3 $R0
  StrCpy $R4 0

  un_memmy_keep_shortcuts_loop:
    StrCpy $R5 $R0 $R2 $R4
    StrCmp $R5 $R1 un_memmy_keep_launch_proxy
    IntOp $R4 $R4 + 1
    IntCmp $R4 $R3 un_memmy_remove_launch_proxy un_memmy_keep_shortcuts_loop un_memmy_remove_launch_proxy

  un_memmy_keep_launch_proxy:
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    Return

  un_memmy_remove_launch_proxy:
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    ; Electron registers app.setLoginItemSettings under this per-user Run value.
    ; The keep-shortcuts upgrade branch returns above so the user's preference survives updates.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    ClearErrors
    ReadRegStr $0 SHELL_CONTEXT "Software\${APP_GUID}" "ShortcutName"
    StrCmp $0 "" 0 un_memmy_delete_old_desktop_shortcut
    StrCpy $0 "${PRODUCT_FILENAME}"

  un_memmy_delete_old_desktop_shortcut:
    Delete "$DESKTOP\$0.lnk"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
    ClearErrors
    RMDir /r "$LOCALAPPDATA\Memmy\launcher"
FunctionEnd
!endif
