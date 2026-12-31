import { ConnectChannelInputSchema } from "@memmy/local-api-contracts";
import type { ChannelAdminApi } from "./channels-api.js";
import { httpError, httpJsonResponse, requestBodyText, type HttpLikeResponse } from "./http.js";

type ChannelRequest = { method?: string; body?: Buffer | string };
export type ChannelRoute = (
  admin: ChannelAdminApi,
  request: ChannelRequest,
) => Promise<HttpLikeResponse>;

function post(
  run: (admin: ChannelAdminApi, body: Record<string, any>) => Promise<Record<string, any>>,
  requirePollToken = false,
): ChannelRoute {
  return async (admin, request) => {
    if (String(request.method ?? "GET").toUpperCase() !== "POST")
      return httpError(405, "Method Not Allowed");
    try {
      const body = JSON.parse(requestBodyText(request) || "{}");
      if (!body || typeof body !== "object" || Array.isArray(body))
        return httpError(400, "Invalid channel request");
      if (requirePollToken && (typeof body.pollToken !== "string" || !body.pollToken.trim())) {
        return httpError(400, "pollToken is required");
      }
      return httpJsonResponse(await run(admin, body));
    } catch (error: any) {
      return httpError(500, error?.message ?? String(error));
    }
  };
}

export function channelAdminAction(action: string, value = ""): ChannelRoute {
  return async (admin) => {
    try {
      switch (action) {
        case "definitions":
          return httpJsonResponse(admin.definitions());
        case "status":
          return httpJsonResponse(await admin.status());
        case "configure":
          return httpJsonResponse(await admin.configure(value));
        case "stop":
          return httpJsonResponse(await admin.stop(value));
        case "weixin-login-start":
          return httpJsonResponse(await admin.startWeixinLogin());
        case "weixin-login-poll":
          return httpJsonResponse(await admin.pollWeixinLogin(value));
        case "feishu-login-start":
          return httpJsonResponse(await admin.startFeishuLogin());
        case "feishu-login-poll":
          return httpJsonResponse(await admin.pollFeishuLogin(value));
        default:
          return httpError(404, "Not Found");
      }
    } catch (error: any) {
      return httpError(error?.status ?? 500, error?.message ?? String(error));
    }
  };
}

/** Match only published admin endpoints so other paths continue through the gateway. */
export function matchChannelRoute(path: string): ChannelRoute | undefined {
  const office = path.match(
    /^\/api\/channels\/(feishu|wecom|dingtalk)\/office\/(state|start|cancel|disable)$/,
  );
  if (office) {
    const method = office[1] === "feishu" ? "feishuOffice" : office[1] === "wecom" ? "wecomOffice" : "dingtalkOffice";
    const action = office[2] as Parameters<ChannelAdminApi[typeof method]>[0];
    return post((admin, body) => admin[method](action, body));
  }
  const login = path.match(
    /^\/api\/channels\/(wecom|dingtalk)\/login\/(start|poll|cancel|disconnect)$/,
  );
  if (login) {
    const action = login[2] as Parameters<ChannelAdminApi["wecomLogin"]>[0];
    if (login[1] === "wecom") {
      return post(
        (admin, body) =>
          admin.wecomLogin(
            action,
            body.pollToken,
            ConnectChannelInputSchema.parse(body.input ?? {}),
          ),
        action === "poll",
      );
    }
    if (action !== "disconnect")
      return post((admin, body) => admin.dingtalkLogin(action, body.pollToken), action === "poll");
    return;
  }
  if (path === "/api/channels/definitions") return channelAdminAction("definitions");
  if (path === "/api/channels/status") return channelAdminAction("status");
  const manage = path.match(/^\/api\/channels\/([^/]+)\/(configure|stop)$/);
  if (manage) return channelAdminAction(manage[2], decodeURIComponent(manage[1]));
  const legacyLogin = path.match(/^\/api\/channels\/(weixin|feishu)\/login\/([^/]+)$/);
  if (legacyLogin) {
    const [, provider, value] = legacyLogin;
    if (value === "cancel") return post(admin => admin.cancelPendingLogin(provider === "feishu" ? "feishu" : "weixin"));
    if (value === "start") return channelAdminAction(`${provider}-login-start`);
    return channelAdminAction(`${provider}-login-poll`, decodeURIComponent(value));
  }
}
