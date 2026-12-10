import { createContext, useContext, type ReactNode } from 'react'
import type { HarpiaTransport } from '@harpia/protocol'

const HarpiaTransportContext = createContext<HarpiaTransport | null>(null)

export function HarpiaTransportProvider({
  transport,
  children
}: {
  transport: HarpiaTransport
  children: ReactNode
}): React.JSX.Element {
  return (
    <HarpiaTransportContext.Provider value={transport}>{children}</HarpiaTransportContext.Provider>
  )
}

export function useHarpiaTransport(): HarpiaTransport | null {
  return useContext(HarpiaTransportContext)
}
