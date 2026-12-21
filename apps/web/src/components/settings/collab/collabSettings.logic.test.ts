import type { CollabHostStatus, CollabStatusSnapshot } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatServerHostLabel,
  isConnectedToLocalHost,
  normalizeCollabUrl,
  parseCollabInviteUri,
  resolveCollabViewMode,
} from "./collabSettings.logic";

const makeStatus = (overrides: Partial<CollabStatusSnapshot> = {}): CollabStatusSnapshot => ({
  connected: true,
  serverUrl: "https://collab.bidchex.com",
  userId: "user-1",
  displayName: "Joao Pster",
  role: "admin",
  keyId: "hkey_2f3f48fc361a67f4",
  pqcAlgorithm: "ML-KEM-768",
  ...overrides,
});

const makeHostStatus = (overrides: Partial<CollabHostStatus> = {}): CollabHostStatus => ({
  running: false,
  host: "0.0.0.0",
  port: 4773,
  localUrl: "http://127.0.0.1:4773",
  lanUrl: null,
  tailscaleAvailable: true,
  tailscaleIp: "100.64.0.1",
  tailscaleDnsName: "jpster.ts.net",
  tailscaleUrl: "http://100.64.0.1:4773",
  ngrokAvailable: false,
  ngrokUrl: null,
  publicUrl: "http://100.64.0.1:4773",
  exposure: "tailscale",
  autoStart: true,
  dbPath: "/tmp/collab.sqlite",
  bootstrapToken: null,
  startedAt: null,
  error: null,
  logs: [],
  ...overrides,
});

describe("collabSettings.logic", () => {
  it("resolves connected-remote when connected to a remote server while local host is offline", () => {
    expect(resolveCollabViewMode(makeStatus(), makeHostStatus({ running: false }))).toBe(
      "connected-remote",
    );
  });

  it("resolves connected-remote when connected to a remote server even if local host is running", () => {
    expect(resolveCollabViewMode(makeStatus(), makeHostStatus({ running: true }))).toBe(
      "connected-remote",
    );
  });

  it("resolves connected-local when connected URL matches the running local host", () => {
    const runningHost = makeHostStatus({ running: true });
    expect(
      resolveCollabViewMode(makeStatus({ serverUrl: "http://localhost:4773/" }), runningHost),
    ).toBe("connected-local");
    expect(
      resolveCollabViewMode(makeStatus({ serverUrl: "http://100.64.0.1:4773" }), runningHost),
    ).toBe("connected-local");
  });

  it("resolves disconnected when not connected", () => {
    expect(
      resolveCollabViewMode(
        makeStatus({ connected: false, serverUrl: null }),
        makeHostStatus({ running: true }),
      ),
    ).toBe("disconnected");
    expect(resolveCollabViewMode(null, null)).toBe("disconnected");
  });

  it("normalizes localhost and trailing slashes consistently", () => {
    expect(normalizeCollabUrl("HTTP://LocalHost:4773/")).toBe("http://127.0.0.1:4773");
    expect(normalizeCollabUrl("https://collab.bidchex.com/")).toBe("https://collab.bidchex.com");
  });

  it("detects local host match only when host is actually running", () => {
    expect(
      isConnectedToLocalHost(
        makeStatus({ serverUrl: "http://127.0.0.1:4773" }),
        makeHostStatus({ running: false }),
      ),
    ).toBe(false);
  });

  it("extracts host label and parses invite URIs", () => {
    expect(formatServerHostLabel("https://collab.bidchex.com")).toBe("collab.bidchex.com");
    expect(
      parseCollabInviteUri(
        "harpia-collab://invite?server=https%3A%2F%2Fcollab.bidchex.com&token=abc",
      ),
    ).toEqual({
      serverUrl: "https://collab.bidchex.com",
      token: "abc",
    });
    expect(parseCollabInviteUri("plain-token")).toBeNull();
  });
});
