export const HARPIA_RELAY_PROTOCOL_VERSION = 2;

export type RelayRole = "director" | "cell" | "edge";

export interface RelayHostProofTranscript {
  hostId: string;
  hostPubKeyB64: string;
  nonceB64: string;
  issuedAtMs: number;
  transcriptHashB64: string;
}

export interface RelaySpliceRequest {
  sessionId: string;
  hostId: string;
  clientDeviceId: string;
  e2eeVersion: 1 | 2;
  region: string;
}

export interface PushNotificationEnvelope {
  hostId: string;
  deviceId: string;
  title: string;
  body: string;
  route?: string;
  threadId?: string;
}

export interface ConnectorWakeEvent {
  hostId: string;
  provider: "slack" | "github" | "linear" | "webhook";
  deliveryId: string;
  receivedAtMs: number;
}
