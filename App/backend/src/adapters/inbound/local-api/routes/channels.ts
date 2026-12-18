/** Channels module. */
import {
  OfficeIntegrationStateSchema, OfficeIntegrationStartOptionsSchema,
  ChannelConnectionsResponseSchema,
  ChannelDefinitionsResponseSchema,
  ChannelProviderSchema,
  ConnectChannelInputSchema,
  ConnectChannelResponseSchema,
  OkResponseSchema,
  ReportIntegrationConnectionEventInputSchema
} from "@memmy/local-api-contracts";
import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ChannelService } from "../../../../services/channel-service.js";
import { withErrorEnvelope } from "../../../../services/error-envelope.js";

export interface RegisterChannelRoutesOptions {
  /** Channels. */
  channels: ChannelService;
  /** Runtime-token Fastify preHandler. */
  authenticateRuntimeToken: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

const ChannelProviderParamsSchema = z.object({
  provider: ChannelProviderSchema
});

const ChannelPollParamsSchema = ChannelProviderParamsSchema.extend({
  pollToken: z.string().min(1)
});

/** Registers register channel routes. */
export function registerChannelRoutes(app: FastifyInstance, options: RegisterChannelRoutesOptions): void {
  app.post("/api/v1/channels/:provider/office/:action", { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (request, reply) => {
      const { provider, action } = z.object({ provider: z.enum(["feishu", "dingtalk", "wecom"]), action: z.enum(["state", "start", "cancel", "disable"]) }).parse(request.params);
      const input = OfficeIntegrationStartOptionsSchema.parse(request.body ?? {});
      const office = provider === "feishu" ? options.channels.feishuOffice : provider === "wecom" ? options.channels.wecomOffice : options.channels.dingtalkOffice;
      if (!office) throw new Error(`${provider} office integration is unavailable`);
      return reply.send(OfficeIntegrationStateSchema.parse(await office(action, input)));
    }));
  app.get(
    "/api/v1/channels/definitions",
    { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (_request, reply) => {
      const response = ChannelDefinitionsResponseSchema.parse(await options.channels.listDefinitions());
      return reply.send(response);
    })
  );

  app.get(
    "/api/v1/channels/connections",
    { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (_request, reply) => {
      const response = ChannelConnectionsResponseSchema.parse(await options.channels.listConnections());
      return reply.send(response);
    })
  );

  app.post(
    "/api/v1/channels/:provider/connect",
    { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (request, reply) => {
      const { provider } = ChannelProviderParamsSchema.parse(request.params);
      const input = ConnectChannelInputSchema.parse(request.body ?? {});
      const response = ConnectChannelResponseSchema.parse(await options.channels.connect(provider, input));
      return reply.send(response);
    })
  );

  app.get(
    "/api/v1/channels/:provider/connect/:pollToken",
    { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (request, reply) => {
      const { provider, pollToken } = ChannelPollParamsSchema.parse(request.params);
      const response = ConnectChannelResponseSchema.parse(await options.channels.pollConnect(provider, pollToken));
      return reply.send(response);
    })
  );

  app.post("/api/v1/channels/:provider/cancel", { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (request, reply) => {
      const { provider } = ChannelProviderParamsSchema.parse(request.params);
      if (!options.channels.cancelPendingConnect) throw Error("QR cancellation unavailable");
      return reply.send(OkResponseSchema.parse(await options.channels.cancelPendingConnect(provider)));
    }));

  app.post(
    "/api/v1/channels/:provider/disconnect",
    { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (request, reply) => {
      const { provider } = ChannelProviderParamsSchema.parse(request.params);
      const response = OkResponseSchema.parse(await options.channels.disconnect(provider));
      return reply.send(response);
    })
  );

  app.post(
    "/api/v1/channels/connection-events",
    { preHandler: options.authenticateRuntimeToken },
    withErrorEnvelope(async (request, reply) => {
      const input = ReportIntegrationConnectionEventInputSchema.parse(request.body);
      const response = OkResponseSchema.parse(await options.channels.reportConnectionEvent(input));
      return reply.send(response);
    })
  );
}
