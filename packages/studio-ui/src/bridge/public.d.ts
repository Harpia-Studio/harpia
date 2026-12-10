import type { JSX } from 'react'
import type { HarpiaTransport } from '@harpia/protocol'

export interface StudioAppRootProps {
  transport: HarpiaTransport
  thirdPartyLicensesText?: string
}

export declare function StudioAppRoot(props: StudioAppRootProps): JSX.Element
export declare function installHarpiaStudioApi(transport: HarpiaTransport): void
export declare class HarpiaRuntimeClient {
  constructor(transport: HarpiaTransport)
}
