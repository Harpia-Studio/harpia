import type { SettingsSearchEntry } from '../search/settings-search'

export function getDesignStudioPaneSearchEntries(): SettingsSearchEntry[] {
  return [
    {
      id: 'design-studio-engines',
      title: 'Native UI Studio (Show, Explore, Design, Motion, Review, QA)',
      description:
        'Built-in zero-emulator UI previews, 3-5 divergent explorations, anti-slop craft linter, motion invariants, and Break-UI QA.',
      keywords: [
        'ui studio',
        'ui-show',
        'ui-explore',
        'ui-design',
        'ui-motion',
        'ui-review',
        'ui-qa',
        'design',
        'slop',
        'linter',
        'prototype'
      ]
    },
    {
      id: 'design-studio-db-diagrams',
      title: 'Native Database Diagrams & Before/After Schema Diff',
      description:
        'Introspect SQL, TypeORM, Prisma, or Drizzle schemas, diff Before vs After changes with migration risk analysis, and discuss ERDs in Harpia Collab.',
      keywords: [
        'database',
        'db diagram',
        'erd',
        'schema',
        'diff',
        'before and after',
        'typeorm',
        'prisma',
        'drizzle',
        'sql',
        'migration'
      ]
    }
  ]
}
