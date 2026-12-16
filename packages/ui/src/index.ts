/*
 * The components, hooks and helpers of the library. Every name here is public API; the snapshot in
 * `exports.test.ts` turns any change to this list into a diff someone has to accept.
 */

export * as Card from './card/index.parts.ts';
export * as Combobox from './combobox/index.parts.ts';

export * as CommandPalette from './command-palette/index.parts.ts';
export * as ContextMenu from './context-menu/index.parts.ts';
export * as FileTree from './file-tree/index.parts.ts';
export * as Tree from './tree/index.parts.ts';
export * as Dialog from './dialog/index.parts.ts';
export * as KeyValueList from './key-value-list/index.parts.ts';
export * as Menu from './menu/index.parts.ts';
export * as Popover from './popover/index.parts.ts';
export * as PreviewCard from './preview-card/index.parts.ts';
export * as StatStrip from './stat-strip/index.parts.ts';
export * as Table from './table/index.parts.ts';
export * as Tabs from './tabs/index.parts.ts';

export type { CardBodyProps, CardFooterProps, CardGround, CardHeaderProps, CardRootProps } from './card/parts.tsx';
export { CardGrid, type CardGridColumns, type CardGridFlow, type CardGridProps } from './card/CardGrid.tsx';
export type { CardSpan } from './card/context.ts';
export type { ComboboxInputProps, ComboboxItemProps, ComboboxPopupProps } from './combobox/parts.tsx';
export type { CommandPaletteFooterProps, CommandPaletteInputProps, CommandPalettePopupProps, CommandPaletteRootProps } from './command-palette/parts.tsx';
export type { DialogDescriptionProps, DialogFooterProps, DialogPopupProps, DialogTextProps, DialogTitleProps } from './dialog/parts.tsx';

export type {
    MenuCheckProps,
    MenuHintProps,
    MenuLabelProps,
    MenuPopupProps,
    MenuRowActionProps,
    MenuRowProps,
    MenuRowSubmenuTriggerProps
} from './menu/parts.tsx';

export type { KeyValueListItemProps, KeyValueListNameProps, KeyValueListRootProps, KeyValueListValueProps } from './key-value-list/parts.tsx';
export type { PopoverPopupProps, PopupVariant, PreviewCardPopupProps } from './popover/parts.tsx';
export type { StatStripItemProps, StatStripRootProps } from './stat-strip/parts.tsx';
export type {
    TableBreakpoint,
    TableCellProps,
    TableColumnLayout,
    TableColumnProps,
    TableDensity,
    TableEmptyProps,
    TableFootProps,
    TableGroupProps,
    TableHeadProps,
    TableLoadingProps,
    TableRootProps,
    TableRowProps,
    TableSort
} from './table/parts.tsx';
export type { TabsCountProps, TabsListProps, TabsRootProps, TabsTabProps, TabsValue, TabsVariant } from './tabs/parts.tsx';
export { tabDropIndex, useTabDrag, type TabDrag, type TabDragOptions } from './tabs/use-tab-drag.ts';

export { AccentSwatches, type AccentSwatchesProps } from './AccentSwatches.tsx';
export { Avatar, type AvatarProps } from './Avatar.tsx';
export { Banner, type BannerProps, type BannerTone } from './Banner.tsx';
export { Button, type ButtonProps, type ButtonShape, type ButtonSize, type ButtonVariant } from './Button.tsx';
export { ButtonGroup, type ButtonGroupProps } from './ButtonGroup.tsx';
export { Checkbox, type CheckboxProps } from './Checkbox.tsx';
export { ChoiceCards, type Choice, type ChoiceCardsProps } from './ChoiceCards.tsx';
export { CloseButton, type CloseButtonProps } from './CloseButton.tsx';
export { ColorSwatch, type ColorSwatchProps } from './ColorSwatch.tsx';
export { CopyButton, type CopyButtonProps } from './CopyButton.tsx';
export { ColorWheelPicker, type ColorWheelPickerProps } from './ColorWheelPicker.tsx';
export { ColumnResizeHandle, type ColumnResizeHandleProps } from './ColumnResizeHandle.tsx';
export { DisabledReason, type DisabledReasonProps } from './DisabledReason.tsx';
export { DockShell, type DockShellProps } from './DockShell.tsx';
export { EmptyScene, type EmptySceneProps } from './EmptyScene.tsx';
export { EmptyState, type EmptyStateProps } from './EmptyState.tsx';
export { ErrorBoundary, type ErrorBoundaryProps } from './ErrorBoundary.tsx';
export { Field, FieldHint, FormError, type FieldHintProps, type FieldProps, type FormErrorProps } from './Field.tsx';
export { FileIcon, type FileIconProps } from './FileIcon.tsx';
export { Icon, type IconProps } from './Icon.tsx';
export { IconButton, type IconButtonProps, type IconButtonSize } from './IconButton.tsx';
export { IconPicker, type IconPickerGroup, type IconPickerProps } from './IconPicker.tsx';
export { Input, TextArea, type InputProps, type TextAreaProps } from './Input.tsx';
export { Kbd, KeyCap, Keys, type KbdProps, type KeyCapProps, type KeysProps } from './Kbd.tsx';
export { ListRow, type ListRowProps } from './ListRow.tsx';
export { Meter, type MeterProps } from './Meter.tsx';
export { MiddleTruncate, type MiddleTruncateProps } from './MiddleTruncate.tsx';
export { PanelEmpty, type PanelEmptyProps } from './PanelEmpty.tsx';
export { PanelHeader, type PanelHeaderProps } from './PanelHeader.tsx';
export { Pill, type PillProps } from './Pill.tsx';
export { PromptDialog, type PromptDialogProps } from './PromptDialog.tsx';
export { RelativeTime, type RelativeTimeProps } from './RelativeTime.tsx';
export { ProjectSwitcher, ProjectSwitcherGroups, type ProjectSwitcherProps } from './ProjectSwitcher.tsx';
export type { ProjectSwitcherItem } from './project-switcher-row.tsx';
export { ScrollArea, type ScrollAreaProps } from './ScrollArea.tsx';
export { SectionLabel, type SectionLabelProps } from './SectionLabel.tsx';
export { SegmentBar, type SegmentBarPart, type SegmentBarProps } from './SegmentBar.tsx';
export { Segmented, type SegmentedProps } from './Segmented.tsx';
export type { SegmentedOption } from './segmented-keys.ts';
export { Select, type SelectGroup, type SelectItem, type SelectItemAction } from './Select.tsx';
export type { SelectProps } from './select-shared.ts';
export { Separator, type SeparatorProps } from './Separator.tsx';
export { ShortcutHints } from './ShortcutHints.tsx';
export { ShortcutInput, type ShortcutInputLabels, type ShortcutInputProps } from './ShortcutInput.tsx';
export { Skeleton, type SkeletonProps } from './Skeleton.tsx';
export { Slider, type SliderProps } from './Slider.tsx';
export { SlidingColumn, type SlidingColumnProps } from './SlidingColumn.tsx';
export { Spinner, type SpinnerProps } from './Spinner.tsx';
export { SplitButton, type SplitButtonProps } from './SplitButton.tsx';
export { syncAnimations } from './synced-animations.ts';
export { Stepper, type StepperProps } from './Stepper.tsx';
export { Surface, type SurfaceProps } from './Surface.tsx';
export { Switch, type SwitchProps } from './Switch.tsx';
export { TextMenu, type TextMenuProps } from './TextMenu.tsx';
export { ThemeScope, type ThemeScopeProps } from './ThemeScope.tsx';
export { useThemeScope, type ThemeSide } from './theme-scope.ts';
export { Tile, type TileProps } from './Tile.tsx';
export { Toasts, type ToastsProps } from './Toasts.tsx';
export { TokenInput, type TokenInputProps, type TokenInputToken } from './TokenInput.tsx';
export { Tooltip, type TooltipProps, type TooltipSide } from './Tooltip.tsx';
export { UIProvider, type UIProviderProps } from './UIProvider.tsx';
export { Waveform, type WaveformProps } from './Waveform.tsx';
export { WindowControlsSpacer, type WindowControlsSpacerProps } from './WindowControlsSpacer.tsx';
export { Wipe, type WipeProps } from './Wipe.tsx';
export { ZoomControls, type ZoomControlsProps, type ZoomLabels, type ZoomSelection } from './ZoomControls.tsx';

export { copyText, readClipboardText } from './clipboard.ts';
export { messageOf } from './error-message.ts';
export type { ResetKeys } from './error-boundary.ts';
export { FILE_TREE_ICONS, setFileIconOverride } from './file-icon.ts';
export { cameThroughPortal, isInFloatingLayer } from './floating.ts';
export { LoadedComponent, lazyDialog, lazyNamed, onLazyOpenError } from './lazy.tsx';
export type { LazyComponent } from './lazy.tsx';
export { LazyBoundary } from './LazyBoundary.tsx';
export type { LazyBoundaryProps } from './LazyBoundary.tsx';
export { UI_NAMESPACE, UI_RESOURCES } from './locales.ts';
export {
    NO_LIST_SELECTION,
    extendInList,
    selectAllInList,
    selectInList,
    selectionGestureOf,
    type ListSelection,
    type SelectionGesture
} from './list-selection.ts';
export { moveItem, useListReorder, type ListReorder, type ListReorderOptions, type ListReorderRowProps } from './list-reorder.ts';
export { matchScore } from './match.ts';
export { useDropTarget, usePointerDrag, type DropTarget, type DropTargetOptions, type PointerDragHandlers, type PointerDragOptions } from './pointer-drag.ts';
export { PointerDragLayer } from './PointerDragLayer.tsx';
export { isApplePlatform, setApplePlatform, type ApplePlatformSource } from './platform.ts';
export { prefetcher, type Loader, type WhenIdle } from './prefetch.ts';
export { tintStyle } from './tint.ts';
export { selectAllWithin, selectionWithin } from './selection.ts';
export { setWindowControlsSource, useWindowControlsInset, type WindowControlsSource } from './window-controls.ts';
export {
    EDIT_SHORTCUTS,
    KEY_SHORTCUTS,
    formatShortcut,
    isModHeld,
    matchesShortcut,
    shortcut,
    shortcutFromEvent,
    shortcutParts,
    shortcutText,
    type KeyLike,
    type Shortcut
} from './shortcut.ts';

export {
    ERROR_MS,
    LONG_MS,
    SUCCESS_MS,
    UNDO_MS,
    createToastStore,
    type Toast,
    type ToastAction,
    type ToastDeadline,
    type ToastInput,
    type ToastKind,
    type ToastPatch,
    type ToastStore,
    type ToastStoreHook,
    type ToastStoreOptions
} from './toast-store.ts';

export { useAsyncAction, type AsyncAction } from './useAsyncAction.ts';
export { clampColumnSize, useColumnResize, type ColumnEdge, type ColumnResize, type ColumnResizeOptions } from './useColumnResize.ts';
export { useContentSize, type ContentSize } from './useContentSize.ts';
export { useMeasuredWidth } from './useMeasuredWidth.ts';
export { useNow, useTickingText } from './useNow.ts';
export { useOverlayScrollbars, type OverlayScrollbarsOptions, type ScrollAreaAxis } from './useOverlayScrollbars.tsx';

export { useFileTree, type FileTreeOptions } from './file-tree/use-file-tree.ts';
export type { FileTreeRootProps } from './file-tree/parts.tsx';
export type { FileTree as FileTreeModel, FileTreeVisibleRow, FileTreeDragAndDropConfig, FileTreeDropContext, FileTreeDropResult } from '@pierre/trees';
export type { FoldKeyOf, SortRow } from './file-tree/helpers.ts';

export type {
    TreeRootProps,
    TreeRowProps,
    TreeChevronProps,
    TreeChevronSlotProps,
    TreeLabelProps,
    TreeDecorationProps,
    TreeControlProps,
    TreeCheckboxProps
} from './tree/parts.tsx';

export { Workspace, type WorkspaceProps, type WorkspaceRails } from './workspace/Workspace.tsx';
export { WorkspaceRail, WorkspaceRailSeparator, WorkspaceRailSpacer, type WorkspaceRailProps } from './workspace/WorkspaceRail.tsx';
export { WorkspaceStatusBar, type WorkspaceStatusBarProps } from './workspace/WorkspaceStatusBar.tsx';
export { WorkspaceTopRow, type WorkspaceTopRowProps } from './workspace/WorkspaceTopRow.tsx';
export { useTopRowSlot } from './workspace/top-row-slot.ts';
export { PaneBar, type PaneBarProps } from './workspace/PaneBar.tsx';
export type { WorkspaceLayout } from './workspace/context.ts';
export { DocumentTab, TabStrip, type DocumentTabProps, type TabStripProps, type TabStripItem } from './workspace/TabStrip.tsx';
export { SplitView, type SplitViewProps, type SplitViewInfo, type SplitViewBounds, type SplitDropTarget, type SplitDrag } from './workspace/SplitView.tsx';
export { DropPreview, type DropPreviewProps } from './workspace/DropPreview.tsx';
export { rectDropPreview, sameDropPreview, tabDropPreview, type DropPreviewShape, type TabDrop } from './workspace/preview.ts';

export {
    createSplitLayout,
    updateSplitLayout,
    splitPanes,
    type SplitAxis,
    type SplitSide,
    type SplitPane,
    type SplitBranch,
    type SplitNode,
    type SplitLayout,
    type SplitCommand
} from './workspace/model.ts';

export { tabGapAt, type SplitRect, type SplitEdges, type SplitMinimum } from './workspace/geometry.ts';

export type { CommandPaletteVirtualListProps, CommandPaletteVirtualItemProps } from './command-palette/virtual.tsx';
