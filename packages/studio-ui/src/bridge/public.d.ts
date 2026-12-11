import type { JSX } from 'react'
import type { HarpiaTransport } from '@harpia/protocol'

export interface StudioAppRootProps {
  transport: HarpiaTransport
  thirdPartyLicensesText?: string
}

export interface HarpiaRuntimeClientOptions {
  transport: HarpiaTransport
  environmentId: string
  pairingRevision?: number
  publishStatus?: (snapshot: Record<string, unknown>) => void
}

export declare function StudioAppRoot(props: StudioAppRootProps): JSX.Element
export declare function installHarpiaStudioApi(transport: HarpiaTransport): void
export declare class HarpiaRuntimeClient {
  readonly transport: HarpiaTransport
  readonly environmentId: string
  readonly pairingRevision: number
  connectionEpoch: number
  constructor(options: HarpiaRuntimeClientOptions)
  close(): void
  resolveWorktreeId(params: Record<string, unknown>): Promise<string | null>
  call(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; force?: boolean; expectedConnectionEpoch?: number }
  ): Promise<unknown>
  subscribe(
    method: string,
    params: unknown,
    callbacks: { onResponse: (response: unknown) => void }
  ): Promise<{ unsubscribe: () => void }>
}
