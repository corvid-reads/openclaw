import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { AgentToolResult } from "../../agents/runtime/index.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { sendDurableMessageBatch } from "../../plugin-sdk/channel-outbound.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { runMessageAction } from "./message-action-runner.js";
import { executeSendAction } from "./outbound-send-service.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
    }
    cleanup();
  }),
);

const route = {
  sessionKey: "agent:main:telegram:direct:123",
  baseSessionKey: "agent:main:telegram:direct:123",
  recipientSessionExact: true,
  peer: { kind: "direct" as const, id: "123" },
  chatType: "direct" as const,
  from: "telegram:123",
  to: "123",
};

async function sendThroughPluginAction(
  handleAction: (cfg: OpenClawConfig) => Promise<AgentToolResult<unknown>>,
  sourceReplySessionKey?: string,
): Promise<{ coreSends: number; history: unknown[] }> {
  return await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-plugin-visible-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath } };
    let coreSends = 0;
    const plugin = {
      ...createOutboundTestPlugin({
        id: "telegram",
        outbound: {
          deliveryMode: "direct",
          sendText: async () => {
            coreSends++;
            return { channel: "telegram", messageId: "platform-message" };
          },
        },
        messaging: { resolveOutboundSessionRoute: () => route },
      }),
      actions: {
        describeMessageTool: () => ({ actions: ["send" as const] }),
        handleAction: async () => await handleAction(cfg),
      },
    };
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const params = { to: "123", message: "Visible plugin message" };
      await expect(
        executeSendAction({
          ...params,
          ctx: {
            cfg,
            channel: "telegram",
            channelPlugin: plugin,
            params,
            dryRun: false,
            transcriptRoute: route,
            idempotencyKey: "outer-action-identity",
            input: {
              cfg,
              action: "send",
              params,
              sessionKey: "agent:main:isolated-automation",
              sourceReplySessionKey,
            },
          },
        }),
      ).resolves.toMatchObject({ handledBy: "plugin" });
      const entry = loadSessionEntryReadOnly({ sessionKey: route.sessionKey, storePath });
      const events = entry
        ? await loadTranscriptEvents({
            sessionKey: route.sessionKey,
            sessionId: entry.sessionId,
            storePath,
          })
        : [];
      return {
        coreSends,
        history: events.map(readTranscriptEventMessage).flatMap((m) => (m ? [m.content] : [])),
      };
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
}

const visibleRow = [{ type: "text", text: "Visible plugin message" }];

const sendDurablyUnderPolicyKey = async (cfg: OpenClawConfig) => {
  const sent = await sendDurableMessageBatch({
    cfg,
    channel: "telegram",
    to: "123",
    payloads: [{ text: "Visible plugin message" }],
    durability: "required",
    session: { key: "agent:main:isolated-automation" },
  });
  expect(sent.status).toBe("sent");
  return { content: [], details: { ok: true, messageId: "platform-message" } };
};

it("records a plugin action's durable send in destination history once", async () => {
  const result = await sendThroughPluginAction(sendDurablyUnderPolicyKey);
  expect(result).toEqual({ coreSends: 1, history: [visibleRow] });
});

it("does not record a plugin action's durable send into the run's own session", async () => {
  const result = await sendThroughPluginAction(sendDurablyUnderPolicyKey, route.sessionKey);
  expect(result).toEqual({ coreSends: 1, history: [] });
});

it("records a receipt-only plugin action in destination history once", async () => {
  const result = await sendThroughPluginAction(async () => ({
    content: [],
    details: { ok: true, messageId: "native-message" },
  }));
  expect(result).toEqual({ coreSends: 0, history: [visibleRow] });
});

it.each([
  { destination: "agent:main:main", history: [] },
  { destination: "agent:main:telegram:direct:456", history: [[{ type: "text", text: "Hi" }]] },
])("records a message-tool send into $destination only when it is another session", async (c) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-run-session-send-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath } };
    const destinationRoute = { ...route, sessionKey: c.destination, baseSessionKey: c.destination };
    const plugin = createOutboundTestPlugin({
      id: "telegram",
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "telegram", messageId: "platform-message" }),
      },
      messaging: {
        targetResolver: { looksLikeId: () => true },
        resolveOutboundSessionRoute: () => destinationRoute,
      },
    });
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const result = await runMessageAction({
        cfg,
        action: "send",
        params: { channel: "telegram", target: "123", message: "Hi" },
        sessionKey: "agent:main:telegram:direct:123",
        sourceReplySessionKey: "agent:main:main",
        agentId: "main",
      });
      expect(result).toMatchObject({ kind: "send", handledBy: "core" });
      const entry = loadSessionEntryReadOnly({ sessionKey: c.destination, storePath });
      const events = entry
        ? await loadTranscriptEvents({
            sessionKey: c.destination,
            sessionId: entry.sessionId,
            storePath,
          })
        : [];
      expect(events.map(readTranscriptEventMessage).flatMap((m) => (m ? [m.content] : []))).toEqual(
        c.history,
      );
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
  pluginId: "discord",
  artifactBasename: "channel-plugin-api.ts",
});

const user = "111111111111111111";
const dmChannel = "999999999999999999";
const dmKeys = {
  main: "agent:main:main",
  "per-channel-peer": `agent:main:discord:direct:${user}`,
};
const channelKey = `agent:main:discord:channel:${dmChannel}`;

it.each([
  { dmScope: "main", from: "own reply", to: `channel:${dmChannel}`, dm: [] },
  { dmScope: "main", from: "own reply", to: `user:${user}`, dm: [] },
  { dmScope: "main", from: "automation", to: `channel:${dmChannel}`, dm: ["Hi"] },
  { dmScope: "main", from: "automation", to: `user:${user}`, dm: ["Hi"] },
  { dmScope: "per-channel-peer", from: "own reply", to: `channel:${dmChannel}`, dm: [] },
  { dmScope: "per-channel-peer", from: "own reply", to: `user:${user}`, dm: [] },
  { dmScope: "per-channel-peer", from: "automation", to: `channel:${dmChannel}`, dm: ["Hi"] },
  { dmScope: "per-channel-peer", from: "automation", to: `user:${user}`, dm: ["Hi"] },
] as const)("keeps one Discord DM with dmScope $dmScope: $from to $to", async (scenario) => {
  const { dmScope, from, to, dm } = scenario;
  const dmKey = dmKeys[dmScope];
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-discord-dm-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg: OpenClawConfig = { session: { store: storePath, dmScope } };
    await replaceSessionEntry(
      { sessionKey: dmKey, storePath },
      {
        sessionId: "dm",
        updatedAt: 1,
        chatType: "direct",
        delivery: normalizeSessionDeliveryState({
          context: { channel: "discord", to: `user:${user}`, accountId: "default" },
          origin: {
            provider: "discord",
            chatType: "direct",
            from: `discord:${user}`,
            to: `user:${user}`,
            accountId: "default",
            nativeChannelId: dmChannel,
            nativeDirectUserId: user,
          },
        }),
      },
    );
    const plugin = createOutboundTestPlugin({
      id: "discord",
      capabilities: discordPlugin.capabilities,
      messaging: discordPlugin.messaging,
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "discord", messageId: "platform-message" }),
      },
    });
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "discord", source: "test", plugin }]));
    try {
      if (from === "own reply") {
        // What deliverDiscordReply does.
        const sent = await sendDurableMessageBatch({
          cfg,
          channel: "discord",
          to,
          payloads: [{ text: "Hi" }],
          session: { key: dmKey, agentId: "main" },
        });
        expect(sent.status).toBe("sent");
      } else {
        await runMessageAction({
          cfg,
          action: "send",
          params: { channel: "discord", target: to, message: "Hi" },
          sessionKey: "agent:main:cron:nightly",
          agentId: "main",
        });
      }
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
    const history = async (sessionKey: string) => {
      const entry = loadSessionEntryReadOnly({ sessionKey, storePath });
      return entry
        ? (await loadTranscriptEvents({ sessionKey, sessionId: entry.sessionId, storePath }))
            .map(readTranscriptEventMessage)
            .flatMap((m) => (m ? [(m.content as { text: string }[])[0]?.text] : []))
        : undefined;
    };
    expect({ dm: await history(dmKey), channel: await history(channelKey) }).toEqual({
      dm,
      channel: undefined,
    });
  });
});
