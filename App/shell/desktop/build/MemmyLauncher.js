// Windows Script Host JScript (ES3). Both shortcuts and login use wscript.exe,
// a GUI host that does not require the optional VBScript engine.
(function () {
  var files = new ActiveXObject("Scripting.FileSystemObject");
  var shell = new ActiveXObject("WScript.Shell");
  var launcherDir = files.GetParentFolderName(WScript.ScriptFullName);
  var pathFile = files.BuildPath(launcherDir, "MemmyLauncher.path");
  if (!files.FileExists(pathFile)) return;

  var reader = files.OpenTextFile(pathFile, 1, false, -1); // NSIS writes UTF-16LE.
  var appExe = reader.ReadAll().replace(/^\uFEFF/, "");
  reader.Close();
  var appDir = files.GetParentFolderName(appExe);
  var env = shell.Environment("Process");
  var preparedLock = "Memmy\\prepared-required-update.json.lock";
  if (files.FolderExists(files.BuildPath(env("APPDATA"), preparedLock)) ||
      files.FolderExists(files.BuildPath(appDir, "data\\" + preparedLock)) ||
      files.FolderExists(files.BuildPath(env("LOCALAPPDATA"), "Memmy\\upgrade-staging\\active.lock"))) {
    // Recovery also needs to run when the installer has moved Memmy.exe. Apply
    // SW_HIDE at process creation and keep user paths out of Run's % expansion.
    shell.CurrentDirectory = launcherDir;
    shell.Run('"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File ".\\MemmyLauncher.ps1"', 0, false);
    return;
  }

  if (files.FileExists(appExe)) {
    new ActiveXObject("Shell.Application").ShellExecute(appExe, "", appDir, "open", 1);
  }
}());
