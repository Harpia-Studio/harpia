import { useMemo } from 'react'
import type { PluginLanguagePackRegistration } from '../../../../../shared/plugins/artifacts/plugin-language-pack-artifact'
import { isUsablePluginLanguagePack } from '../../../../../shared/plugins/languages/plugin-language-pack-usability'
import { createPluginContentListStore } from '../catalog/plugin-content-list-store'

const languagePacks = createPluginContentListStore<PluginLanguagePackRegistration>({
  kind: 'language packs',
  list: (api) => api.listLanguagePacks,
  // Lazy-load the 100 KB protected-copy-keys validator only when a plugin language pack is actually installed.
  filterEntries: async (values) => {
    const { isPluginLanguagePackRegistration } = await import(
      '../../../../../shared/plugins/artifacts/plugin-language-pack-artifact'
    )
    return values.filter(isPluginLanguagePackRegistration)
  }
})

export const usePluginLanguagePackStore = languagePacks.useStore
export const ensurePluginLanguagePacksLoaded = languagePacks.ensureLoaded
/** Packs complete enough to switch the UI to. */
export function usePluginLanguagePacks(): PluginLanguagePackRegistration[] {
  const entries = languagePacks.useEntries()
  return useMemo(() => {
    const usable = entries.filter(isUsablePluginLanguagePack)
    return usable.length === entries.length ? entries : usable
  }, [entries])
}
