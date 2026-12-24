// SideDive's screen reader and input workers operate locally. Keep provider
// credentials, launch overrides and account tokens in the parent process.
export function liveHelperEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "__CF_USER_TEXT_ENCODING"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}
