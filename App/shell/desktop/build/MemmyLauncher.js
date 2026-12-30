// Windows Script Host JScript (ES3). Only shortcuts pass "shortcut"; the
// existing login registration deliberately stays argument-free.
(function () {
  var files = new ActiveXObject("Scripting.FileSystemObject");
  var shell = new ActiveXObject("WScript.Shell");
  var shortcut = WScript.Arguments.length > 0 && WScript.Arguments.Item(0) === "shortcut";
  var launcherDir = files.GetParentFolderName(WScript.ScriptFullName);
  var pathFile = files.BuildPath(launcherDir, "MemmyLauncher.path");

  function launchGuard() {
    // Only fixed switches go through Run's % expansion. The guard rereads
    // the installed path after an upgrade and handles missing files too.
    shell.CurrentDirectory = launcherDir;
    var command = '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -File ".\\MemmyLauncher.ps1"';
    if (shortcut) command += " -Shortcut";
    if (shell.Run(command, 0, shortcut) !== 0 && shortcut) throw new Error("Launch guard failed");
  }

  try {
    if (!files.FileExists(pathFile)) {
      if (shortcut) launchGuard();
      return;
    }
    var reader = files.OpenTextFile(pathFile, 1, false, -1); // NSIS writes UTF-16LE.
    var appExe = reader.ReadAll().replace(/^\uFEFF/, "");
    reader.Close();
    var appDir = files.GetParentFolderName(appExe);
    var env = shell.Environment("Process");
    var preparedLock = "Memmy\\prepared-required-update.json.lock";
    if (files.FolderExists(files.BuildPath(env("APPDATA"), preparedLock)) ||
        files.FolderExists(files.BuildPath(appDir, "data\\" + preparedLock)) ||
        files.FolderExists(files.BuildPath(env("LOCALAPPDATA"), "Memmy\\upgrade-staging\\active.lock")) ||
        !files.FileExists(appExe)) {
      launchGuard();
      return;
    }
    var source = shortcut ? "--memmy-shortcut" : "--memmy-login";
    new ActiveXObject("Shell.Application").ShellExecute(appExe, source, appDir, "open", 1);
  } catch (error) {
    if (shortcut) shell.Popup("Memmy could not start. Please check the installation.", 0, "Memmy", 48);
  }
}());
