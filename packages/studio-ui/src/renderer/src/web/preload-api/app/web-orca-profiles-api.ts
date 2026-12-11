import type { PreloadApi } from '../../../../../preload/api-types'
import {
  DEFAULT_LOCAL_ORCA_PROFILE_ID,
  createDefaultLocalOrcaProfile,
  type OrcaProfileSummary
} from '../../../../../shared/orca-profiles/orca-profiles'
import { callRuntimeResult } from '../../runtime/client/web-runtime-calls'
import { requireActiveEnvironmentOrNull } from '../../runtime/client/web-runtime-session'
import { noopUnsubscribe } from '../web-storage'

type RustProfileEntry = {
  id: string
  name: string
  createdAtMs?: number
}

type RustProfileIndex = {
  activeProfileId?: string
  profiles?: RustProfileEntry[]
}

function toOrcaProfileSummary(entry: RustProfileEntry): OrcaProfileSummary {
  const trimmedName = entry.name?.trim() || entry.id
  const initials =
    trimmedName
      .split(/\s+/)
      .map((part) => part[0] ?? '')
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'P'
  const ts =
    typeof entry.createdAtMs === 'number' && Number.isFinite(entry.createdAtMs)
      ? entry.createdAtMs
      : 0
  return {
    id: entry.id,
    name: trimmedName,
    avatar: { kind: 'initials', initials, color: 'neutral' },
    kind: 'local',
    createdAt: ts,
    updatedAt: ts,
    lastOpenedAt: ts
  }
}

function buildLocalProfileId(name?: string): string {
  const slug = (name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const suffix = Date.now().toString(36)
  return `${slug || 'profile'}-${suffix}`.slice(0, 64)
}

export function createWebOrcaProfilesApi(): Partial<PreloadApi> {
  const webOrcaProfileAuthStatus = () =>
    Promise.resolve({
      activeProfileId: DEFAULT_LOCAL_ORCA_PROFILE_ID,
      configured: false,
      state: 'unconfigured' as const,
      persistence: 'none' as const,
      setupMessage: 'Harpia Cloud sign-in is not available in the browser fallback.'
    })

  const listRuntimeProfiles = async (): Promise<{
    activeProfileId: string
    profiles: OrcaProfileSummary[]
    fromRuntime: boolean
  }> => {
    if (!requireActiveEnvironmentOrNull()) {
      return {
        activeProfileId: DEFAULT_LOCAL_ORCA_PROFILE_ID,
        profiles: [createDefaultLocalOrcaProfile(0)],
        fromRuntime: false
      }
    }
    try {
      const index = await callRuntimeResult<RustProfileIndex>('profile.list', {}, 15_000)
      const mapped = Array.isArray(index?.profiles)
        ? index.profiles
            .filter((p): p is RustProfileEntry => Boolean(p && typeof p.id === 'string'))
            .map(toOrcaProfileSummary)
        : []
      const activeProfileId =
        typeof index?.activeProfileId === 'string' && index.activeProfileId.trim()
          ? index.activeProfileId
          : (mapped[0]?.id ?? DEFAULT_LOCAL_ORCA_PROFILE_ID)
      return {
        activeProfileId,
        profiles: mapped.length > 0 ? mapped : [createDefaultLocalOrcaProfile(0)],
        fromRuntime: true
      }
    } catch {
      return {
        activeProfileId: DEFAULT_LOCAL_ORCA_PROFILE_ID,
        profiles: [createDefaultLocalOrcaProfile(0)],
        fromRuntime: false
      }
    }
  }

  return {
    orcaProfiles: {
      list: async () => {
        const result = await listRuntimeProfiles()
        return {
          activeProfileId: result.activeProfileId,
          profiles: result.profiles,
          multiProfileUi: result.fromRuntime
        }
      },
      authStatus: webOrcaProfileAuthStatus,
      onAuthStatusChanged: () => noopUnsubscribe,
      onSignInProgressChanged: () => noopUnsubscribe,
      createLocal: async (args) => {
        if (!requireActiveEnvironmentOrNull()) {
          const fallback = createDefaultLocalOrcaProfile(0)
          return {
            activeProfileId: DEFAULT_LOCAL_ORCA_PROFILE_ID,
            profiles: [fallback],
            profile: fallback
          }
        }
        const displayName = args?.name?.trim() || 'New Profile'
        const id = buildLocalProfileId(displayName)
        const created = await callRuntimeResult<RustProfileEntry>(
          'profile.create',
          { id, name: displayName },
          15_000
        )
        const profile = toOrcaProfileSummary(created)
        const listed = await listRuntimeProfiles()
        const profiles = listed.profiles.some((p) => p.id === profile.id)
          ? listed.profiles
          : [...listed.profiles, profile]
        return {
          activeProfileId: listed.activeProfileId,
          profiles,
          profile
        }
      },
      createCloudLinked: async () => ({
        status: 'unconfigured',
        auth: await webOrcaProfileAuthStatus()
      }),
      switchProfile: async (args) => {
        if (!requireActiveEnvironmentOrNull()) {
          return { status: 'already-active' }
        }
        const listed = await listRuntimeProfiles()
        if (listed.activeProfileId === args.profileId) {
          return { status: 'already-active' }
        }
        await callRuntimeResult<RustProfileIndex>('profile.switch', { id: args.profileId }, 15_000)
        return { status: 'relaunching' }
      },
      transferProject: (args) =>
        Promise.resolve({
          status: 'duplicate-target',
          sourceProfileId: args.sourceProfileId,
          targetProfileId: args.targetProfileId,
          sourceRepoId: args.repoId,
          duplicateRepoId: args.repoId
        }),
      findProjectProfiles: async () => ({ projects: [] }),
      connectCurrent: async () => ({
        status: 'unconfigured',
        auth: await webOrcaProfileAuthStatus()
      }),
      signInProgress: async () => null,
      cancelSignIn: async () => {},
      refreshAuth: async () => ({
        status: 'unconfigured',
        auth: await webOrcaProfileAuthStatus()
      }),
      signOutCurrent: async () => ({
        status: 'signed-out',
        auth: await webOrcaProfileAuthStatus(),
        activeProfileId: DEFAULT_LOCAL_ORCA_PROFILE_ID,
        profiles: [createDefaultLocalOrcaProfile(0)]
      }),
      selectOrg: async () => ({
        status: 'unconfigured',
        auth: await webOrcaProfileAuthStatus()
      }),
      orgMembersList: async () => ({ status: 'unconfigured' }),
      orgMemberInvite: async () => ({ status: 'unconfigured' }),
      orgInviteRevoke: async () => ({ status: 'unconfigured' }),
      orgMemberChangeRole: async () => ({ status: 'unconfigured' }),
      orgMemberRemove: async () => ({ status: 'unconfigured' }),
      openCloudConsole: async () => ({ status: 'unconfigured' }),
      accountDeletionPreview: async () => ({ status: 'unconfigured' }),
      accountDeletionStart: async () => ({
        status: 'failed',
        error: '',
        errorCode: 'unconfigured'
      })
    }
  }
}
