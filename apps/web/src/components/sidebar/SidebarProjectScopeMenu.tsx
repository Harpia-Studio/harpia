import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { groupIconFallbacks } from "@harpia/client-runtime/state/project-grouping";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ResolvedKeybindingsConfig,
} from "@harpia/contracts";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  FolderIcon,
  FolderPlusIcon,
  GripVerticalIcon,
  SettingsIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useReducer,
  useRef,
  useState,
} from "react";

import { keepOrder, useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { shortcutLabelForCommand } from "~/keybindings";
import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { textDirection } from "~/textDirection";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { ADD_PROJECT_SCOPE_ITEM_VALUE, reduceSidebarProjectScopeMenuState } from "../Sidebar.logic";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const ALL_PROJECTS_SCOPE_VALUE = "all";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
// Constant options avoid rebuilding DndContext sensors and sortable rows on render.
const POINTER_SENSOR_OPTIONS = { activationConstraint: { distance: 6 } } as const;
const DND_MODIFIERS = [restrictToVerticalAxis, restrictToFirstScrollableAncestor];

function identityKey(value: string) {
  return value;
}

type DragHandleProps = {
  readonly onPointerDownCapture?: ((event: ReactPointerEvent<HTMLElement>) => void) | undefined;
};

function isButtonTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("button") !== null;
}

function SortablePinnedProjectRow(props: {
  readonly id: string;
  readonly disabled: boolean;
  readonly children: (dragHandleProps: DragHandleProps) => ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.id,
    disabled: props.disabled,
  });
  const onPointerDown = listeners?.onPointerDown;
  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      className={cn(
        isDragging && "relative z-10 rounded-sm bg-popover shadow-md ring-1 ring-border/60",
      )}
      // Capture runs before Base UI ComboboxItem calls preventDefault() on pointerdown, which
      // would otherwise cause dnd-kit's PointerSensor to ignore the drag.
      onPointerDownCapture={
        props.disabled || !onPointerDown
          ? undefined
          : (event) => {
              if (event.pointerType === "touch" || isButtonTarget(event.target)) return;
              onPointerDown(event);
            }
      }
    >
      {props.children({
        onPointerDownCapture:
          props.disabled || !onPointerDown
            ? undefined
            : (event) => {
                if (event.pointerType !== "touch") return;
                event.stopPropagation();
                onPointerDown(event);
              },
      })}
    </div>
  );
}

function ProjectScopeRowIcon(props: {
  readonly isSelected: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

export interface SidebarProjectScopeMenuProps {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onOpenAddProject: () => void;
}

/**
 * Isolated sidebar project scope dropdown. Keeps transient open/search state and virtualized
 * list work out of `Sidebar` so opening or filtering never re-renders thread rows.
 */
export function SidebarProjectScopeMenu({
  scopeGroups,
  scopedProjectGroups,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenProjectSettings,
  onOpenAddProject,
}: SidebarProjectScopeMenuProps) {
  const gt = useGT();
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = menuState.open || popupMounted;
  const baseFilter = ComboboxPrimitive.useFilter();
  const { canPinProjectGroup, toggleProjectGroupPin, reorderPinnedProjectGroups } = useProjectPin();
  const combobox = useVirtualizedCombobox();
  const sensors = useSensors(useSensor(PointerSensor, POINTER_SENSOR_OPTIONS));
  // Safari may click after Ctrl+click opens settings; also suppresses selection after a drag-drop.
  const suppressNextScopeChangeRef = useRef(false);
  const isDraggingRef = useRef(false);
  const isReorderingPinnedRef = useRef(false);
  const reorderSequenceRef = useRef(0);
  const popupSessionRef = useRef(0);
  const [isReorderingPinned, setIsReorderingPinned] = useState(false);
  const [draggedOrder, setDraggedOrder] = useState<readonly string[] | null>(null);
  if (!hasPopupContent && draggedOrder !== null) {
    setDraggedOrder(null);
  }

  // Keeping string keys available while closed lets Base UI track selectedIndex before open
  // without allocating row maps or search sets.
  const baseKeys: readonly string[] = [
    ADD_PROJECT_SCOPE_ITEM_VALUE,
    ALL_PROJECTS_SCOPE_VALUE,
    ...scopeGroups.map((project) => project.projectKey),
  ];
  const projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot> = hasPopupContent
    ? new Map(scopeGroups.map((project) => [project.projectKey, project] as const))
    : EMPTY_PROJECT_GROUP_MAP;

  // Pinning from a row keeps rows in place while the menu is open; drag-reordering updates immediately.
  const openOrderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);
  const orderedKeys =
    draggedOrder !== null ? keepOrder(openOrderedKeys, draggedOrder, identityKey) : openOrderedKeys;

  const projectScopeKeySet: ReadonlySet<string> = hasPopupContent
    ? new Set(projectScopeKeys)
    : EMPTY_STRING_SET;

  const selectedKey =
    projectScopeKeys.length > 1
      ? null
      : (orderedKeys.find((key) => key === (projectScopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
        ALL_PROJECTS_SCOPE_VALUE);

  const initialSelectedIndex =
    hasPopupContent && projectScopeKeys.length > 0 ? orderedKeys.indexOf(projectScopeKeys[0]!) : -1;

  const normalizedQuery = hasPopupContent ? menuState.query.trim().normalize("NFC") : "";
  const filteredKeys: readonly string[] =
    !hasPopupContent || normalizedQuery.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ALL_PROJECTS_SCOPE_VALUE || key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
            return false;
          }
          const project = projectGroupByScopeKey.get(key);
          return (
            project !== undefined &&
            baseFilter.contains(project.displayName.normalize("NFC"), normalizedQuery)
          );
        });

  const labelForKey = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) return gt`Add project`;
    if (key === ALL_PROJECTS_SCOPE_VALUE) return gt`All projects`;
    return projectGroupByScopeKey.get(key)?.displayName ?? key;
  };

  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;

  const handleProjectSettings = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "project-settings-opened" });
    onOpenProjectSettings(projectGroup);
  };

  const commitKeySelection = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
      dispatchMenu({ type: "open-changed", open: false });
      onOpenAddProject();
      return;
    }
    if (key === ALL_PROJECTS_SCOPE_VALUE) {
      onSetProjectScopeKeys([]);
    } else {
      onSetProjectScopeKeys([key]);
    }
  };

  const pinnedSortableKeys: string[] = [];
  if (hasPopupContent && normalizedQuery.length === 0) {
    for (const key of orderedKeys) {
      if (key === ADD_PROJECT_SCOPE_ITEM_VALUE || key === ALL_PROJECTS_SCOPE_VALUE) {
        continue;
      }
      const project = projectGroupByScopeKey.get(key);
      if (project === undefined || !project.pinned || !canPinProjectGroup(project)) {
        break;
      }
      pinnedSortableKeys.push(key);
    }
  }
  const canReorderPinned = pinnedSortableKeys.length > 1;
  const pinnedSortableKeySet: ReadonlySet<string> = canReorderPinned
    ? new Set(pinnedSortableKeys)
    : EMPTY_STRING_SET;

  const clearDragSuppression = () => {
    isDraggingRef.current = false;
    setTimeout(() => {
      suppressNextScopeChangeRef.current = false;
    }, 0);
  };

  const handlePinnedDragStart = () => {
    isDraggingRef.current = true;
    suppressNextScopeChangeRef.current = true;
  };

  const handlePinnedDragCancel = () => {
    clearDragSuppression();
  };

  const handlePinnedDragEnd = (event: DragEndEvent) => {
    clearDragSuppression();
    if (isReorderingPinnedRef.current) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeKey = String(active.id);
    const overKey = String(over.id);
    const fromPinned = pinnedSortableKeys.indexOf(activeKey);
    const toPinned = pinnedSortableKeys.indexOf(overKey);
    if (fromPinned < 0 || toPinned < 0) return;

    const nextPinnedKeys = arrayMove([...pinnedSortableKeys], fromPinned, toPinned);
    const nextPinnedGroups = nextPinnedKeys
      .map((key) => projectGroupByScopeKey.get(key))
      .filter((project): project is SidebarProjectSnapshot => project !== undefined);
    if (nextPinnedGroups.length !== nextPinnedKeys.length) return;
    const trailingPinnedGroups = orderedKeys.flatMap((key) => {
      if (pinnedSortableKeySet.has(key)) return [];
      const project = projectGroupByScopeKey.get(key);
      return project !== undefined && project.pinned && canPinProjectGroup(project)
        ? [project]
        : [];
    });

    const fromAll = orderedKeys.indexOf(activeKey);
    const toAll = orderedKeys.indexOf(overKey);
    if (fromAll < 0 || toAll < 0) return;
    const previousDraggedOrder = draggedOrder;
    setDraggedOrder(arrayMove([...orderedKeys], fromAll, toAll));

    isReorderingPinnedRef.current = true;
    setIsReorderingPinned(true);
    const session = popupSessionRef.current;
    const sequence = ++reorderSequenceRef.current;
    void reorderPinnedProjectGroups([...nextPinnedGroups, ...trailingPinnedGroups], activeKey)
      .then((result) => {
        if (
          result._tag === "Failure" &&
          popupSessionRef.current === session &&
          reorderSequenceRef.current === sequence
        ) {
          setDraggedOrder(previousDraggedOrder);
        }
      })
      .finally(() => {
        if (reorderSequenceRef.current === sequence) {
          isReorderingPinnedRef.current = false;
          setIsReorderingPinned(false);
        }
      });
  };

  const listExtraData = {
    projectScopeKeys,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    scopeGroups,
    canReorderPinned,
    pinnedSortableKeys,
    isReorderingPinned,
  };

  return (
    <Combobox
      items={orderedKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) {
          suppressNextScopeChangeRef.current = false;
          setPopupMounted(true);
        }
        if (!open) combobox.clearHighlight();
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) {
          popupSessionRef.current += 1;
          setPopupMounted(false);
        }
      }}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(menuState.open, key, eventDetails);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (isDraggingRef.current || suppressNextScopeChangeRef.current) {
          eventDetails.cancel();
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!key) return;
        if (
          key !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
          key !== ALL_PROJECTS_SCOPE_VALUE &&
          eventDetails.event instanceof MouseEvent &&
          eventDetails.event.shiftKey
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          onToggleProjectScopeKey(key);
          return;
        }
        commitKeySelection(key);
      }}
    >
      <ComboboxTrigger
        render={
          <SidebarHeaderIconButton
            label={
              scopedProjectGroups.length > 0
                ? gt`Projects: ${{
                    projects: scopedProjectGroups.map((project) => project.displayName).join(", "),
                  }}`
                : gt`Projects`
            }
          />
        }
      >
        {scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-3.5"
                />
              </span>
            ))}
          </span>
        ) : scopedProjectGroups[0] ? (
          <span className="flex shrink-0">
            <ProjectFavicon
              project={scopedProjectGroups[0]}
              fallbackProjects={groupIconFallbacks(
                scopedProjectGroups[0].memberProjects,
                scopedProjectGroups[0],
              )}
              className="size-4"
            />
          </span>
        ) : (
          <FolderIcon className="size-4" />
        )}
      </ComboboxTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={menuState.query}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const scopeKey = combobox.getHighlightedKey();
            const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
            // The thread pin shortcut pins the highlighted project here.
            if (
              project &&
              canPinProjectGroup(project) &&
              isProjectPinShortcut(event, keybindings)
            ) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(project);
              return;
            }
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.shiftKey && event.key === "Enter") {
              if (!project) return;
              event.preventDefault();
              onToggleProjectScopeKey(project.projectKey);
              return;
            }
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
              return;
            }
            if (project) handleProjectSettings(event, project);
          }}
          onChange={(event) => {
            dispatchMenu({
              type: "query-changed",
              query: event.target.value,
            });
          }}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={DND_MODIFIERS}
          onDragStart={handlePinnedDragStart}
          onDragCancel={handlePinnedDragCancel}
          onDragEnd={handlePinnedDragEnd}
        >
          <SortableContext items={[...pinnedSortableKeys]} strategy={verticalListSortingStrategy}>
            <VirtualizedComboboxList
              items={filteredKeys}
              controller={combobox}
              extraData={listExtraData}
              initialSelectedIndex={initialSelectedIndex}
              searchQuery={menuState.query}
              aria-multiselectable
              renderItem={(key, index) => {
                const label = labelForKey(key);
                if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
                  return (
                    <ComboboxItem
                      key={key}
                      index={index}
                      aria-posinset={index + 1}
                      aria-setsize={filteredKeys.length}
                      hideIndicator
                      value={key}
                    >
                      <FolderPlusIcon className="size-4 shrink-0" />
                      <span className="min-w-0 truncate text-sm">{label}</span>
                      {/* Keeps "Add project" as tall as the project rows. */}
                      <span className="ml-auto size-7 shrink-0 sm:size-6" />
                    </ComboboxItem>
                  );
                }
                const project = projectGroupByScopeKey.get(key) ?? null;
                const isSelected = project
                  ? projectScopeKeySet.has(key)
                  : projectScopeKeys.length === 0;
                const isDraggablePinned = project !== null && pinnedSortableKeySet.has(key);
                const renderItemContent = (dragHandleProps?: DragHandleProps) => (
                  <ComboboxItem
                    key={key}
                    index={index}
                    aria-posinset={index + 1}
                    aria-setsize={filteredKeys.length}
                    hideIndicator
                    value={key}
                    aria-selected={isSelected}
                    // The icon badge marks selection; Base UI's single value would shade one row.
                    data-selected={undefined}
                    onContextMenu={(event) => {
                      if (project) handleProjectSettings(event, project);
                    }}
                  >
                    <ProjectScopeRowIcon isSelected={isSelected}>
                      {project ? (
                        <ProjectFavicon
                          project={project}
                          fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                          className="size-4 shrink-0"
                          defer
                        />
                      ) : (
                        <FolderIcon className="size-4 shrink-0" />
                      )}
                    </ProjectScopeRowIcon>
                    <span
                      className="min-w-0 truncate text-sm"
                      dir={project ? textDirection(label) : undefined}
                    >
                      {label}
                    </span>
                    {project && showProjectEnvironments ? (
                      <ProjectEnvironmentBadge
                        group={project}
                        primaryEnvironmentId={primaryEnvironmentId}
                        machineByEnvironmentId={environmentMachineById}
                      />
                    ) : null}
                    {project ? (
                      <ProjectRowActions
                        dragHandle={
                          isDraggablePinned ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                "flex size-6 shrink-0 items-center justify-center text-muted-foreground/60",
                                !isReorderingPinned &&
                                  "touch-none cursor-grab active:cursor-grabbing",
                              )}
                              onPointerDownCapture={dragHandleProps?.onPointerDownCapture}
                            >
                              <GripVerticalIcon className="size-3.5" />
                            </span>
                          ) : null
                        }
                        pin={
                          canPinProjectGroup(project) ? (
                            <ProjectPinButton
                              name={project.displayName}
                              pinned={project.pinned}
                              shortcutLabel={pinShortcutLabel}
                              onToggle={() => toggleProjectGroupPin(project)}
                            />
                          ) : null
                        }
                        settings={
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            tabIndex={-1}
                            aria-hidden="true"
                            title={gt`Project settings for ${{ project: project.displayName }}`}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              handleProjectSettings(event, project);
                            }}
                          >
                            <SettingsIcon className="size-3.5" />
                          </Button>
                        }
                      />
                    ) : (
                      // Keeps "All projects" as tall as the project rows.
                      <span className="ml-auto size-7 shrink-0 sm:size-6" />
                    )}
                  </ComboboxItem>
                );
                if (!isDraggablePinned) return renderItemContent();
                return (
                  <SortablePinnedProjectRow key={key} id={key} disabled={isReorderingPinned}>
                    {renderItemContent}
                  </SortablePinnedProjectRow>
                );
              }}
            />
          </SortableContext>
        </DndContext>
      </ComboboxPopup>
    </Combobox>
  );
}
