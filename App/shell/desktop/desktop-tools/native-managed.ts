import { ManagedOcuSession } from '../../../memmy-agent/src/tools/computer-use/managed-ocu-session.js';
import { ManagedOcuSessionPool } from '../../../memmy-agent/src/tools/computer-use/managed-ocu-session-pool.js';
import type { RequestContext } from '../../../memmy-agent/src/core/agent-runtime/tools/context.js';
import { requestDesktopNativeControl } from './native-control.js';
import { convertMcpToolContent } from './mcp.js';
import { LiveFocus } from './native-live-focus.js';

type Request = typeof requestDesktopNativeControl;
/** Reuse v1.2.4's task queues, observation/window bindings, focus-yield and uncertain-dispatch handling.
 * The main process remains the sole native process owner and employee/app consent authority. */
export function createNativeComputerUseRuntime(request: Request = requestDesktopNativeControl,
  options: { platform?: NodeJS.Platform; sessionOptions?: ConstructorParameters<typeof ManagedOcuSession>[4] } = {}) {
  const platform = options.platform ?? process.platform;
  const focus = platform === "darwin" && process.env.MEMMATE_SIDE_DIVE_WORKER === "1" ? new LiveFocus() : undefined;
  const pool = new ManagedOcuSessionPool((connectionId, appLeases) => new ManagedOcuSession(async () => {
    const owned = await request('computer-use-context');
    if (typeof owned?.binary === 'string') process.env.MEMMATE_COMPUTER_USE_BINARY = owned.binary;
    if (typeof owned?.focusGuard === 'string') {
      process.env.MEMMATE_FOCUS_GUARD_BINARY = owned.focusGuard;
      focus?.start(owned.focusGuard);
    }
    return {
      session: {
        listTools: () => request('computer-use-catalog', { connectionId }),
        ping: () => request('computer-use-ping', { connectionId }),
        callTool: (name: string, args: Record<string, unknown>, _timeout: number, signal?: AbortSignal) =>
          request('computer-use-call', { connectionId, name: `mcp_memmate_computer_use_${name}`, args }, signal),
        notifyTurnEnded: () => request('computer-use-close', { connectionId }),
      },
      close: async () => { await request('computer-use-close', { connectionId }); },
    };
  }, async (_session, signal) => request('computer-use-permissions', {}, signal),
  async (_status, signal) => (await request('computer-use-permissions', {}, signal)).state === 'granted', undefined, {
    platform,
    // Main validates executable identity, the current live window and system permissions before every dispatch.
    appApprovals: null, appLeases,
    ...(focus ? {macFocusGuard: focus.guard} : {}),
    ...options.sessionOptions,
  }));
  return {
    async invoke(name: string, args: Record<string, unknown>, context: RequestContext, signal?: AbortSignal) {
      const result = await pool.invoke(name, args, 120, context, signal, { modelVisible: true });
      const output = pool.presentModelResult(name, args, result, convertMcpToolContent(result, "structured"), context);
      if (result?.isError === true && Array.isArray(output)) Object.assign(output, { isError: true });
      return output;
    },
    finishTurn: (context: RequestContext) => pool.finishTurn(context),
    close: () => {focus?.close(); return pool.close();},
  };
}
