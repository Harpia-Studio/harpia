export const HARPIA_RELAY_PROTOCOL_VERSION = 3;

export type RelayRole = "director" | "cell" | "edge";

export type RelayPqcSuite = "hybrid-xwing-mldsa65-v3";

export interface RelayHostProofTranscript {
  hostId: string;
  hostPubKeyB64: string;
  pqcFingerprintHex?: string;
  pqcSuite?: RelayPqcSuite;
  nonceB64: string;
  issuedAtMs: number;
  transcriptHashB64: string;
}

export interface RelaySpliceRequest {
  sessionId: string;
  hostId: string;
  clientDeviceId: string;
  e2eeVersion: 2 | 3;
  pqcSuite?: RelayPqcSuite;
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
