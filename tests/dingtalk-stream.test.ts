/**
 * DingTalk Stream client: handshake, ack-before-dispatch, dedupe, reconnects.
 */

import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DingTalkStream } from "../src/dingtalk/stream.js";

class FakeSocket extends EventEmitter {
  static instances: FakeSocket[] = [];
  url: string;
  readyState = 0;
  sent: string[] = [];
  pings = 0;

  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.instances.push(this);
    setTimeout(() => this.open(), 0);
  }

  send(value: string): void {
    this.sent.push(value);
  }

  ping(): void {
    this.pings += 1;
    this.emit("pong");
  }

  close(): void {
    this.readyState = 3;
    this.emit("close");
  }

  terminate(): void {
    this.readyState = 3;
    this.emit("close");
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  push(frame: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(frame)));
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map((value) => JSON.parse(value) as Record<string, unknown>);
  }
}

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
const credentials = { clientId: "app", clientSecret: "secret" };

function makeStream(onMessage = vi.fn(), onStateChange = vi.fn()) {
  const gatewayBodies: unknown[] = [];
  const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
    gatewayBodies.push(JSON.parse(String(init.body ?? "{}")));
    return new Response(JSON.stringify({ endpoint: "wss://stream.example.com/connect", ticket: "t-1" }), { status: 200 });
  }) as unknown as typeof fetch;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  const stream = new DingTalkStream({
    credentials,
    onMessage,
    onStateChange,
    logger: silentLogger,
    webSocketImpl: FakeSocket as never,
  });
  return { stream, gatewayBodies, restore: () => { globalThis.fetch = originalFetch; } };
}

afterEach(() => {
  FakeSocket.instances.length = 0;
  vi.restoreAllMocks();
});

describe("DingTalkStream", () => {
  it("opens the gateway with both callback subscriptions and connects", async () => {
    const { stream, gatewayBodies, restore } = makeStream();
    try {
      await stream.start();
      expect(gatewayBodies).toHaveLength(1);
      const body = gatewayBodies[0] as { subscriptions: Array<{ topic: string }> };
      expect(body.subscriptions.map((sub) => sub.topic)).toEqual([
        "/v1.0/im/bot/messages/get",
        "/v1.0/card/instances/callback",
      ]);
      const socket = FakeSocket.instances[0]!;
      expect(socket.url).toContain("ticket=t-1");
      expect(stream.connected).toBe(true);
      expect(stream.status().state).toBe("connected");
    } finally {
      await stream.stop();
      restore();
    }
  });

  it("acknowledges a ping with the server's own headers", async () => {
    const { stream, restore } = makeStream();
    try {
      await stream.start();
      const socket = FakeSocket.instances[0]!;
      socket.push({ type: "SYSTEM", headers: { topic: "ping", messageId: "p-1" }, data: "x" });
      const ack = socket.frames().find((frame) => (frame.headers as { messageId?: string })?.messageId === "p-1");
      expect(ack).toMatchObject({ code: 200, message: "OK" });
    } finally {
      await stream.stop();
      restore();
    }
  });

  it("acks a callback before dispatching it, and dedupes redelivery", async () => {
    const onMessage = vi.fn();
    const { stream, restore } = makeStream(onMessage);
    try {
      await stream.start();
      const socket = FakeSocket.instances[0]!;
      const payload = { msgId: "m-1", senderStaffId: "s", msgtype: "text", text: { content: "hi" } };
      socket.push({ type: "CALLBACK", headers: { topic: "/v1.0/im/bot/messages/get", messageId: "cb-1" }, data: JSON.stringify(payload) });
      const ack = socket.frames().find((frame) => (frame.headers as { messageId?: string })?.messageId === "cb-1");
      expect(JSON.parse(String((ack as { data: string }).data))).toEqual({ response: { success: true } });
      await Promise.resolve();
      await Promise.resolve();
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage.mock.calls[0]?.[0]).toMatchObject({ msgId: "m-1" });

      // Same message id again: DingTalk's retry must not reach the bridge.
      socket.push({ type: "CALLBACK", headers: { topic: "/v1.0/im/bot/messages/get", messageId: "cb-1" }, data: JSON.stringify(payload) });
      await Promise.resolve();
      await Promise.resolve();
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(stream.status().duplicatesDropped).toBe(1);
    } finally {
      await stream.stop();
      restore();
    }
  });

  it("reports a drop to the state sink and stops reconnecting after stop()", async () => {
    const onStateChange = vi.fn();
    const { stream, restore } = makeStream(vi.fn(), onStateChange);
    try {
      await stream.start();
      const socket = FakeSocket.instances[0]!;
      socket.close();
      expect(stream.status().state).toBe("reconnecting");
      const states = onStateChange.mock.calls.map((call) => (call[0] as { state: string }).state);
      expect(states).toContain("connected");
      expect(states).toContain("reconnecting");
    } finally {
      await stream.stop();
      restore();
    }
    expect(stream.status().state).toBe("stopped");
  });

  it("fails the first connection when the gateway rejects the credentials", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const stream = new DingTalkStream({ credentials, onMessage: vi.fn(), logger: silentLogger, webSocketImpl: FakeSocket as never });
    try {
      await expect(stream.start()).rejects.toThrow(/握手失败/);
      expect(stream.status().state).toBe("failed");
    } finally {
      await stream.stop();
      globalThis.fetch = originalFetch;
    }
  });
});
