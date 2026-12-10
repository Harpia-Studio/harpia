import type {
  AgentPolicyBrokerInfo,
  GlobalAgentPolicy,
  PendingPolicyApproval,
  PolicyAuditEntry,
  PolicyEvalDecision,
  PolicyEvalRequest,
  PolicyGrantRecord,
  PolicyHookInstallResult,
  PolicyHookSnippet,
  PolicyViolationAlert,
  ProjectAgentPolicy,
  RepoTrustStatus,
  ResolvePolicyApprovalParams
} from '@harpia/protocol'

export interface AgentPolicyBridgeApi {
  getGlobal: () => Promise<GlobalAgentPolicy>
  setGlobal: (policy: GlobalAgentPolicy) => Promise<GlobalAgentPolicy>
  getProject: (projectId: string) => Promise<ProjectAgentPolicy>
  setProject: (policy: ProjectAgentPolicy) => Promise<ProjectAgentPolicy>
  evaluate: (req: PolicyEvalRequest) => Promise<PolicyEvalDecision>
  request: (req: PolicyEvalRequest) => Promise<PolicyEvalDecision>
  listPendingApprovals: () => Promise<PendingPolicyApproval[]>
  resolveApproval: (params: ResolvePolicyApprovalParams) => Promise<{ resolved: boolean }>
  listGrants: (sessionId?: string) => Promise<PolicyGrantRecord[]>
  revokeGrant: (grantId: string) => Promise<{ revoked: boolean }>
  listAudit: (projectId?: string, limit?: number) => Promise<PolicyAuditEntry[]>
  inspectRepoTrust: (projectId: string) => Promise<RepoTrustStatus>
  importRepoPolicy: (projectId: string) => Promise<ProjectAgentPolicy>
  getBrokerInfo: () => Promise<AgentPolicyBrokerInfo>
  getHookSnippet: (agentId: string) => Promise<PolicyHookSnippet>
  installHook: (agentId: string) => Promise<PolicyHookInstallResult>
  scanWorkspace: (workspaceId: string) => Promise<PolicyViolationAlert[]>
  onApprovalRequested: (cb: (req: PendingPolicyApproval) => void) => () => void
  onApprovalResolved: (
    cb: (evt: { approvalId: string; resolution: string; projectId?: string | null }) => void
  ) => () => void
  onViolationDetected: (cb: (alert: PolicyViolationAlert) => void) => () => void
}

export function getAgentPolicyApi(): AgentPolicyBridgeApi | null {
  if (typeof window === 'undefined') {
    return null
  }
  const api = (window.api as unknown as { agentPolicy?: AgentPolicyBridgeApi } | undefined)
    ?.agentPolicy
  return api ?? null
}
