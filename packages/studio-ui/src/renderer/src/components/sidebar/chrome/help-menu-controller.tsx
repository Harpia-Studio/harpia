import React, { useState } from 'react'
import { toast } from 'sonner'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { useMountedRef } from '@/hooks/useMountedRef'
import { useTranslate } from '@/i18n/use-translate'
import type * as SidebarFeedbackDialogModule from '../sidebar-feedback/SidebarFeedbackDialog'
import type * as HarpiaChangelogDialogModule from './HarpiaChangelogDialog'

// Keep feedback and changelog off the boot graph; menu warming and selection share the same lazy module entries.
const loadSidebarFeedbackDialog = (): Promise<typeof SidebarFeedbackDialogModule> =>
  import('../sidebar-feedback/SidebarFeedbackDialog')

const loadHarpiaChangelogDialog = (): Promise<typeof HarpiaChangelogDialogModule> =>
  import('./HarpiaChangelogDialog')

const SidebarFeedbackDialog = lazyWithRetry(
  () => loadSidebarFeedbackDialog().then((module) => ({ default: module.SidebarFeedbackDialog })),
  { reloadKey: 'sidebar-feedback-dialog' }
)

const HarpiaChangelogDialog = lazyWithRetry(
  () => loadHarpiaChangelogDialog().then((module) => ({ default: module.HarpiaChangelogDialog })),
  { reloadKey: 'harpia-changelog-dialog' }
)

const LazyHelpMenuItems = lazyWithRetry(
  () => import('./HelpMenuItems').then((module) => ({ default: module.HelpMenuItems })),
  { reloadKey: 'help-menu-items' }
)

const LazyMilestonesMenuItem = lazyWithRetry(
  () => import('./HelpMenuItems').then((module) => ({ default: module.MilestonesMenuItemContent })),
  { reloadKey: 'milestones-menu-item' }
)

export type SetupMilestones = { done: number; total: number }

/** Help's Milestones row (opens the setup guide). `badge` shows done/total as text (the rail's account menu). */
export function MilestonesMenuItem({
  milestones,
  progress = 'ring'
}: {
  milestones: SetupMilestones
  progress?: 'ring' | 'badge'
}): React.JSX.Element {
  return (
    <React.Suspense fallback={null}>
      <LazyMilestonesMenuItem milestones={milestones} progress={progress} />
    </React.Suspense>
  )
}

/** Help's menu rows and feedback dialog, so the same Help can open from its own button or as a More submenu. */
export type HelpMenuController = {
  items: React.ReactNode
  dialog: React.ReactNode
  handleMenuOpenChange: (open: boolean) => void
}

/** `grouped`: links in one group, then updates + restart (the rail's account menu, which has its own groups above). */
export type HelpMenuDividers = 'default' | 'grouped'

export function useHelpMenuController(
  milestones: SetupMilestones | null,
  dividers: HelpMenuDividers = 'default'
): HelpMenuController {
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // Retain the mounted dialogs through their closing animations.
  const [feedbackDialogMounted, setFeedbackDialogMounted] = useState(false)
  const [changelogOpen, setChangelogOpen] = useState(false)
  const [changelogDialogMounted, setChangelogDialogMounted] = useState(false)
  const t = useTranslate()
  const [isRestartingOrca, setIsRestartingOrca] = useState(false)
  const mountedRef = useMountedRef()

  // Owned here, not by the menu items: selecting Restart closes the menu and unmounts the items,
  // so a failure handled there would never clear isRestartingOrca or show the error.
  const handleRestartOrca = (): void => {
    if (isRestartingOrca) {
      return
    }
    setIsRestartingOrca(true)
    toast.info(t('auto.components.sidebar.SidebarSettingsHelpMenu.5161eef55d', 'Restarting Harpia…'))
    void window.api.app.restart().catch((error) => {
      if (mountedRef.current) {
        setIsRestartingOrca(false)
        toast.error(
          t('auto.components.sidebar.SidebarSettingsHelpMenu.4e8f5710d3', "Couldn't restart Harpia."),
          { description: error instanceof Error ? error.message : undefined }
        )
      }
    })
  }

  const handleMenuOpenChange = (open: boolean): void => {
    if (open) {
      // Warm while users read the menu so dialogs are loaded before selection.
      void loadSidebarFeedbackDialog().catch(() => {})
      void loadHarpiaChangelogDialog().catch(() => {})
    }
  }

  const handleOpenFeedback = (): void => {
    setFeedbackDialogMounted(true)
    setFeedbackOpen(true)
  }

  const handleOpenChangelog = (): void => {
    setChangelogDialogMounted(true)
    setChangelogOpen(true)
  }

  return {
    items: (
      <React.Suspense fallback={null}>
        <LazyHelpMenuItems
          milestones={milestones}
          dividers={dividers}
          isRestartingOrca={isRestartingOrca}
          onRestartOrca={handleRestartOrca}
          onOpenFeedback={handleOpenFeedback}
          onOpenChangelog={handleOpenChangelog}
        />
      </React.Suspense>
    ),
    dialog: (
      <>
        {feedbackDialogMounted ? (
          <React.Suspense fallback={null}>
            <SidebarFeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} />
          </React.Suspense>
        ) : null}
        {changelogDialogMounted ? (
          <React.Suspense fallback={null}>
            <HarpiaChangelogDialog open={changelogOpen} onOpenChange={setChangelogOpen} />
          </React.Suspense>
        ) : null}
      </>
    ),
    handleMenuOpenChange
  }
}
