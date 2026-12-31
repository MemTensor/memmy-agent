/** Server lifecycle for HTTP tests that do not start a real Memory database. */
export const projectMemoryStub = {
  projectMemoryEvaluationConfig: () => undefined,
  createCodexStopQueue: () => ({ start() {}, async dispose() {} })
};
