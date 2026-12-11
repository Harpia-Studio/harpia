export const HARPIA_MVP_FEATURES = {
  orcaAccount: false,
  mobileCompanion: false,
  relay: false,
  ephemeralVms: false,
  wakatime: true,
  pairedServers: false,
  bots: false,
  wslMove: false
} as const

export const HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS: ReadonlySet<string> = new Set([
  ...(!HARPIA_MVP_FEATURES.orcaAccount ? ['orca-account'] : []),
  ...(!HARPIA_MVP_FEATURES.mobileCompanion ? ['mobile'] : []),
  ...(!HARPIA_MVP_FEATURES.relay ? ['relay'] : []),
  ...(!HARPIA_MVP_FEATURES.ephemeralVms ? ['vm'] : []),
  ...(!HARPIA_MVP_FEATURES.wakatime ? ['wakatime', 'hour-tracking'] : []),
  ...(!HARPIA_MVP_FEATURES.pairedServers ? ['paired-servers', 'servers'] : []),
  ...(!HARPIA_MVP_FEATURES.bots ? ['bots', 'shared-links'] : []),
  ...(!HARPIA_MVP_FEATURES.wslMove ? ['wsl-move'] : [])
])

export function isSettingsSectionVisibleInMvp(sectionId: string): boolean {
  if (HARPIA_MVP_HIDDEN_SETTINGS_SECTIONS.has(sectionId)) {
    return false
  }
  if (!HARPIA_MVP_FEATURES.bots && sectionId.startsWith('bot-')) {
    return false
  }
  return true
}
