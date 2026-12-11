import type { Project, ProjectConfig } from '../../../../../shared/project/project-types'
import {
  normalizeSecretPathScope,
  scopedSecretBindingKey
} from '../../../../../shared/project/secrets/secret-scope-matching'
import type { SecretsBulkAction, SecretScopeRow } from './SecretsScopeGroupCard'
import { runSerializedScope } from './global-secrets-mutations'
import { parseScopedBindingName } from './ProjectSecretsAccordionCard'

export {
  applyGlobalBulkAction,
  deleteAllGlobalSecrets,
  deleteGlobalSecretRow,
  toggleGlobalSecretRow
} from './global-secrets-mutations'

async function saveProjectConfig(
  project: Project,
  updater: (cfg: ProjectConfig) => Promise<ProjectConfig>
): Promise<void> {
  await runSerializedScope(`project:${project.id}`, async () => {
    const listed = await window.api.projects.list()
    const freshProject = Array.isArray(listed) ? listed.find((p) => p.id === project.id) : undefined
    const nextConfig = await updater(freshProject?.config ?? project.config ?? {})
    await window.api.projects.update({ projectId: project.id, updates: { config: nextConfig } })
  })
}

export async function toggleProjectSecretRow(
  project: Project,
  pathScope: string | undefined,
  row: SecretScopeRow
): Promise<void> {
  await saveProjectConfig(project, async (cfg) => {
    const decls = [...(cfg.secretDeclarations ?? [])]
    const targetScope = normalizeSecretPathScope(pathScope) ?? ''
    if (row.kind === 'secret') {
      const existingIdx = decls.findIndex(
        (d) => d.name === row.name && (normalizeSecretPathScope(d.pathScope) ?? '') === targetScope
      )
      const nextExposure: 'direct' | 'sealed' = row.sealed ? 'direct' : 'sealed'
      if (existingIdx >= 0) {
        decls[existingIdx] = { ...decls[existingIdx]!, agentExposure: nextExposure }
      } else {
        decls.push({
          name: row.name,
          required: false,
          agentExposure: nextExposure,
          ...(targetScope ? { pathScope: targetScope } : {})
        })
      }
      return {
        ...cfg,
        secretDeclarations: decls
      }
    }
    await window.api.projects.setSecretBinding({
      projectId: project.id,
      name: scopedSecretBindingKey(row.name, pathScope),
      kind: 'host-vault',
      literalValue: row.value
    })
    const nextDecls = [
      ...decls.filter((d) => !(d.name === row.name && (d.pathScope ?? '') === (pathScope ?? ''))),
      {
        name: row.name,
        required: false,
        agentExposure: 'sealed' as const,
        ...(pathScope ? { pathScope } : {})
      }
    ]
    if (pathScope) {
      const nextFolderVars = { ...cfg.scopedEnvVars?.[pathScope] }
      delete nextFolderVars[row.name]
      const nextScoped = { ...cfg.scopedEnvVars }
      if (Object.keys(nextFolderVars).length === 0) {
        delete nextScoped[pathScope]
      } else {
        nextScoped[pathScope] = nextFolderVars
      }
      return { ...cfg, secretDeclarations: nextDecls, scopedEnvVars: nextScoped }
    }
    const nextEnv = { ...cfg.envVars }
    delete nextEnv[row.name]
    return { ...cfg, secretDeclarations: nextDecls, envVars: nextEnv }
  })
}

export async function deleteProjectSecretRow(
  project: Project,
  pathScope: string | undefined,
  row: SecretScopeRow
): Promise<void> {
  await saveProjectConfig(project, async (cfg) => {
    if (row.kind === 'secret') {
      await window.api.projects.deleteSecretBinding({
        projectId: project.id,
        name: scopedSecretBindingKey(row.name, pathScope)
      })
      return {
        ...cfg,
        secretDeclarations: (cfg.secretDeclarations ?? []).filter(
          (d) => !(d.name === row.name && (d.pathScope ?? '') === (pathScope ?? ''))
        )
      }
    }
    if (pathScope) {
      const nextFolderVars = { ...cfg.scopedEnvVars?.[pathScope] }
      delete nextFolderVars[row.name]
      const nextScoped = { ...cfg.scopedEnvVars }
      if (Object.keys(nextFolderVars).length === 0) {
        delete nextScoped[pathScope]
      } else {
        nextScoped[pathScope] = nextFolderVars
      }
      return { ...cfg, scopedEnvVars: nextScoped }
    }
    const nextEnv = { ...cfg.envVars }
    delete nextEnv[row.name]
    return { ...cfg, envVars: nextEnv }
  })
}

export async function applyProjectBulkAction(
  project: Project,
  pathScope: string | undefined,
  action: SecretsBulkAction,
  selected: readonly SecretScopeRow[]
): Promise<void> {
  const secretNames = new Set(selected.filter((r) => r.kind === 'secret').map((r) => r.name))
  const envSelected = selected.filter(
    (r): r is Extract<SecretScopeRow, { kind: 'env' }> => r.kind === 'env'
  )
  await saveProjectConfig(project, async (cfg) => {
    let decls = [...(cfg.secretDeclarations ?? [])]
    const envVars = { ...cfg.envVars }
    const scopedEnvVars = { ...cfg.scopedEnvVars }
    const folderVars = pathScope ? { ...scopedEnvVars[pathScope] } : null

    if (action === 'delete') {
      for (const name of secretNames) {
        await window.api.projects.deleteSecretBinding({
          projectId: project.id,
          name: scopedSecretBindingKey(name, pathScope)
        })
      }
      decls = decls.filter(
        (d) => !(secretNames.has(d.name) && (d.pathScope ?? '') === (pathScope ?? ''))
      )
      for (const r of envSelected) {
        if (folderVars) {
          delete folderVars[r.name]
        } else {
          delete envVars[r.name]
        }
      }
    } else if (action === 'shield') {
      const targetScope = normalizeSecretPathScope(pathScope) ?? ''
      for (const name of secretNames) {
        const idx = decls.findIndex(
          (d) => d.name === name && (normalizeSecretPathScope(d.pathScope) ?? '') === targetScope
        )
        if (idx >= 0) {
          decls[idx] = { ...decls[idx]!, agentExposure: 'sealed' as const }
        } else {
          decls.push({
            name,
            required: false,
            agentExposure: 'sealed' as const,
            ...(targetScope ? { pathScope: targetScope } : {})
          })
        }
      }
      for (const r of envSelected) {
        await window.api.projects.setSecretBinding({
          projectId: project.id,
          name: scopedSecretBindingKey(r.name, pathScope),
          kind: 'host-vault',
          literalValue: r.value
        })
        decls = [
          ...decls.filter((d) => !(d.name === r.name && (d.pathScope ?? '') === (pathScope ?? ''))),
          {
            name: r.name,
            required: false,
            agentExposure: 'sealed' as const,
            ...(pathScope ? { pathScope } : {})
          }
        ]
        if (folderVars) {
          delete folderVars[r.name]
        } else {
          delete envVars[r.name]
        }
      }
    } else if (action === 'allow-agent') {
      const targetScope = normalizeSecretPathScope(pathScope) ?? ''
      for (const name of secretNames) {
        const idx = decls.findIndex(
          (d) => d.name === name && (normalizeSecretPathScope(d.pathScope) ?? '') === targetScope
        )
        if (idx >= 0) {
          decls[idx] = { ...decls[idx]!, agentExposure: 'direct' as const }
        } else {
          decls.push({
            name,
            required: false,
            agentExposure: 'direct' as const,
            ...(targetScope ? { pathScope: targetScope } : {})
          })
        }
      }
    }

    if (pathScope && folderVars) {
      if (Object.keys(folderVars).length === 0) {
        delete scopedEnvVars[pathScope]
      } else {
        scopedEnvVars[pathScope] = folderVars
      }
      return { ...cfg, secretDeclarations: decls, scopedEnvVars }
    }
    return { ...cfg, secretDeclarations: decls, envVars }
  })
}

export async function deleteAllProjectScopeSecrets(
  project: Project,
  pathScope: string | undefined
): Promise<void> {
  const targetScope = normalizeSecretPathScope(pathScope) ?? ''
  await saveProjectConfig(project, async (cfg) => {
    const bindingNamesToDelete = new Set<string>()
    const targetDecls = (cfg.secretDeclarations ?? []).filter(
      (d) => (normalizeSecretPathScope(d.pathScope) ?? '') === targetScope
    )
    for (const d of targetDecls) {
      bindingNamesToDelete.add(scopedSecretBindingKey(d.name, pathScope))
    }
    if (window.api?.projects?.listSecretBindings) {
      const liveBindings = await window.api.projects
        .listSecretBindings({ projectId: project.id })
        .catch(() => [])
      for (const binding of Array.isArray(liveBindings) ? liveBindings : []) {
        const parsed = parseScopedBindingName(binding.name)
        if ((parsed.pathScope ?? '') === targetScope) {
          bindingNamesToDelete.add(binding.name)
        }
      }
    }
    for (const bindingName of bindingNamesToDelete) {
      await window.api.projects.deleteSecretBinding({
        projectId: project.id,
        name: bindingName
      })
    }
    const remainingDecls = (cfg.secretDeclarations ?? []).filter(
      (d) => (normalizeSecretPathScope(d.pathScope) ?? '') !== targetScope
    )
    if (pathScope) {
      const nextScoped = { ...cfg.scopedEnvVars }
      delete nextScoped[pathScope]
      return { ...cfg, secretDeclarations: remainingDecls, scopedEnvVars: nextScoped }
    }
    return { ...cfg, secretDeclarations: remainingDecls, envVars: {} }
  })
}
