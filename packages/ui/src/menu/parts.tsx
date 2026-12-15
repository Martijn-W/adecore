import { ContextMenu as BaseContextMenu } from '@base-ui/react/context-menu';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Separator as BaseSeparator } from '@base-ui/react/separator';
import { useRender } from '@base-ui/react/use-render';
import clsx from 'clsx';
import { Check, ChevronRight, type LucideIcon } from 'lucide-react';
import { createContext, useContext, useState, type ComponentProps, type ReactNode, type Ref } from 'react';
import { withClass } from '../class-name.ts';
import { Icon } from '../Icon.tsx';
import { mergeRefs } from '../merge-refs.ts';
import { splitPlacement, type PlacementKey } from '../placement.ts';
import { renderPositioner } from '../popup-layer.ts';
import { Tooltip } from '../Tooltip.tsx';
import { useOverlayScrollbars } from '../useOverlayScrollbars.tsx';

/* Where a popup opens from decides where it goes when a call site says nothing. */
type MenuKind = 'menu' | 'context' | 'submenu';

const MenuKindContext = createContext<MenuKind>('menu');

type PositionerProps = ComponentProps<typeof BaseMenu.Positioner>;

type Placement = Pick<PositionerProps, PlacementKey>;

/* A context menu opens at the pointer, which its positioner already knows. A submenu is pulled up by the popup's padding so its first row lines up with the row that opened it. */
const PLACEMENT: Record<MenuKind, Placement> = {
    menu: { side: 'bottom', align: 'start', sideOffset: 6 },
    context: {},
    submenu: { sideOffset: 4, alignOffset: -4 }
};

/* It takes the line height of the row it sits in. */
export const MENU_LABEL = 'px-2.5 pt-1.5 pb-0.5 text-xs/[inherit] text-text-faint';

/* A trailing hint in a row: what the item does to something else, never a shortcut. A shortcut stays a `Kbd`, which `.menu-item` already pushes to the right. */
const MENU_HINT = 'ml-auto pl-3 text-xs/[inherit] text-text-faint';

/* The negative margin buys back the popup's 4px of padding, so the line runs its whole width. */
const MENU_SEPARATOR = '-mx-1 my-1 h-px bg-border-soft';

export function MenuRoot(props: ComponentProps<typeof BaseMenu.Root>) {
    return (
        <MenuKindContext value="menu">
            <BaseMenu.Root {...props} />
        </MenuKindContext>
    );
}

export function ContextMenuRoot(props: ComponentProps<typeof BaseContextMenu.Root>) {
    return (
        <MenuKindContext value="context">
            <BaseContextMenu.Root {...props} />
        </MenuKindContext>
    );
}

export function MenuSubmenuRoot(props: ComponentProps<typeof BaseMenu.SubmenuRoot>) {
    return (
        <MenuKindContext value="submenu">
            <BaseMenu.SubmenuRoot {...props} />
        </MenuKindContext>
    );
}

export const MenuTrigger = BaseMenu.Trigger;

const TEXT_FIELD = 'textarea, input, [contenteditable]:not([contenteditable="false"])';

/* An input that takes no text has no editing menu to keep. */
const NO_TEXT_INPUTS: ReadonlySet<string> = new Set(['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit']);

// Read by shape, not instanceof, so a page without the DOM's globals (a test document) answers too.
function isTextField(target: EventTarget | null): boolean {
    const field = target !== null && 'closest' in target ? (target as Element).closest(TEXT_FIELD) : null;

    return field !== null && !(field.tagName === 'INPUT' && NO_TEXT_INPUTS.has((field as HTMLInputElement).type));
}

export type ContextMenuTriggerProps = ComponentProps<typeof BaseContextMenu.Trigger> & {
    /* The menu also answers a right-click on a text field inside the trigger, for a menu that brings the editing rows itself. */
    fields?: boolean;
};

/*
 * A text field inside the trigger keeps the menu of the platform (cut, copy, paste, spelling), which
 * says more about the field than the menu of whatever surrounds it.
 */
export function ContextMenuTrigger({ fields = false, onContextMenu, ...props }: ContextMenuTriggerProps) {
    return (
        <BaseContextMenu.Trigger
            {...props}
            onContextMenu={(event) => {
                if (!fields && isTextField(event.target)) {
                    event.preventBaseUIHandler();
                    // The trigger also cancels every right-click inside it from the document, which the event must not reach.
                    event.nativeEvent.stopPropagation();
                }

                onContextMenu?.(event);
            }}
        />
    );
}

export type MenuPopupProps = ComponentProps<typeof BaseMenu.Popup> & Placement;

export function MenuPopup({ className, ref, ...props }: MenuPopupProps) {
    const defaults = PLACEMENT[useContext(MenuKindContext)];
    const [placement, popupProps] = splitPlacement(props);
    const [popup, setPopup] = useState<HTMLDivElement | null>(null);
    const scrollbars = useOverlayScrollbars(popup);

    return (
        <BaseMenu.Portal>
            <BaseMenu.Positioner
                className="popup-positioner"
                render={renderPositioner}
                {...placement}
                side={placement.side ?? defaults.side}
                align={placement.align ?? defaults.align}
                sideOffset={placement.sideOffset ?? defaults.sideOffset}
                alignOffset={placement.alignOffset ?? defaults.alignOffset}
            >
                <BaseMenu.Popup ref={mergeRefs(setPopup, ref)} className={withClass('menu-popup', className)} {...popupProps} />
                {scrollbars}
            </BaseMenu.Positioner>
        </BaseMenu.Portal>
    );
}

type ItemLook = {
    /* Keeps only the item's behavior, for a swatch, a link or a segment that draws itself and its own highlight. */
    unstyled?: boolean;
};

/*
 * Typing in an open menu moves to the first row whose text starts with the letters, read from the
 * row's `label` or else its rendered text. The space JSX keeps between an icon and the name
 * (`<Icon /> {name}`) draws nothing in a row laid out with a gap, but it would start that text and
 * keep the row from ever matching. A row whose text starts with something other than its name,
 * such as initials before it, sets `label`.
 */
function withoutLeadingSpace(children: ReactNode): ReactNode {
    if (typeof children === 'string') {
        return children.trimStart();
    }

    if (!Array.isArray(children)) {
        return children;
    }

    let reached = false;

    return children.map((child: ReactNode) => {
        if (reached || typeof child !== 'string') {
            return child;
        }

        const trimmed = child.trimStart();
        reached = trimmed !== '';

        return trimmed;
    });
}

type MenuItemProps = ComponentProps<typeof BaseMenu.Item> & ItemLook;

export function MenuItem({ unstyled = false, className, children, ...props }: MenuItemProps) {
    return (
        <BaseMenu.Item className={unstyled ? className : withClass('menu-item', className)} {...props}>
            {unstyled ? children : withoutLeadingSpace(children)}
        </BaseMenu.Item>
    );
}

export interface MenuCheckProps {
    /* One of several is a bare tick; on or off is a tick in an outlined box, which says the row can be off. */
    kind: 'radio' | 'checkbox';

    /* Only for a row that is not a radio or checkbox item, and so has no indicator of its own. */
    checked?: boolean;

    className?: string;
    ref?: Ref<HTMLSpanElement>;
}

/* One line of the row tall, so a row with a second line keeps the tick beside its first. */
export function MenuCheck({ kind, checked, className, ref }: MenuCheckProps) {
    const tick = <Icon icon={Check} size={kind === 'radio' ? 14 : 12} />;

    const indicator =
        checked !== undefined ? (
            checked && tick
        ) : kind === 'radio' ? (
            <BaseMenu.RadioItemIndicator className="flex">{tick}</BaseMenu.RadioItemIndicator>
        ) : (
            <BaseMenu.CheckboxItemIndicator className="flex">{tick}</BaseMenu.CheckboxItemIndicator>
        );

    return (
        <span ref={ref} className={clsx('grid h-lh w-4 shrink-0 place-items-center', className)}>
            {kind === 'checkbox' ? <span className="grid h-4 w-4 place-items-center rounded border border-border-strong">{indicator}</span> : indicator}
        </span>
    );
}

type Indicator = {
    /* Where the tick or the box sits: before the label, or at the end of the row, for an option that reads as a label with its control after it. */
    indicator?: 'start' | 'end';
};

type MenuCheckboxItemProps = ComponentProps<typeof BaseMenu.CheckboxItem> & ItemLook & Indicator & { children?: ReactNode };

const checkRow = (kind: MenuCheckProps['kind'], unstyled: boolean, indicator: Indicator['indicator'], children: ReactNode) =>
    unstyled ? (
        children
    ) : (
        <>
            {indicator === 'start' && <MenuCheck kind={kind} />}
            {withoutLeadingSpace(children)}
            {indicator === 'end' && <MenuCheck kind={kind} className="ml-auto" />}
        </>
    );

export function MenuCheckboxItem({ unstyled = false, indicator = 'start', className, children, ...props }: MenuCheckboxItemProps) {
    return (
        <BaseMenu.CheckboxItem className={unstyled ? className : withClass('menu-item', className)} {...props}>
            {checkRow('checkbox', unstyled, indicator, children)}
        </BaseMenu.CheckboxItem>
    );
}

export const MenuRadioGroup = BaseMenu.RadioGroup;

type MenuRadioItemProps = ComponentProps<typeof BaseMenu.RadioItem> & ItemLook & Indicator & { children?: ReactNode };

export function MenuRadioItem({ unstyled = false, indicator = 'start', className, children, ...props }: MenuRadioItemProps) {
    return (
        <BaseMenu.RadioItem className={unstyled ? className : withClass('menu-item', className)} {...props}>
            {checkRow('radio', unstyled, indicator, children)}
        </BaseMenu.RadioItem>
    );
}

type SubmenuTriggerProps = ComponentProps<typeof BaseMenu.SubmenuTrigger> & {
    children?: ReactNode;

    /* The chevron at the end of the row that says it opens more. Off for a row that carries a hint there instead. */
    chevron?: boolean;
};

export function MenuSubmenuTrigger({ className, children, chevron = true, ...props }: SubmenuTriggerProps) {
    return (
        <BaseMenu.SubmenuTrigger className={withClass('menu-item', className)} {...props}>
            {withoutLeadingSpace(children)}
            {chevron && <Icon icon={ChevronRight} size={14} className="ml-auto text-text-faint" />}
        </BaseMenu.SubmenuTrigger>
    );
}

export type MenuRowProps = useRender.ComponentProps<'div'>;

/* Its first item is the row, every `RowAction` and `RowSubmenuTrigger` after it an item of its own, so the arrow keys reach each. */
export function MenuRow({ render, className, ref, ...props }: MenuRowProps) {
    return useRender({ render, ref, defaultTagName: 'div', props: { role: 'group', ...props, className: clsx('menu-row', className) } });
}

type RowButton = {
    icon: LucideIcon;

    /* The button's accessible name. Unlike the `label` of an item, typing never lands on the button. */
    label: string;

    /* Classes for the icon rather than the button, such as a fill. The size stays the row's. */
    iconClassName?: string;
};

export type MenuRowActionProps = Omit<ComponentProps<typeof BaseMenu.Item>, 'children' | 'label'> & RowButton;

/* A button in a `Menu.Row` that acts at once, named by its tooltip. `closeOnClick={false}` keeps the menu open. */
export function MenuRowAction({ icon, label, iconClassName, className, ...props }: MenuRowActionProps) {
    return (
        <Tooltip label={label} name>
            <BaseMenu.Item className={withClass('menu-item menu-row-action', className)} {...props}>
                <Icon icon={icon} size={14} className={iconClassName} />
            </BaseMenu.Item>
        </Tooltip>
    );
}

export type MenuRowSubmenuTriggerProps = Omit<ComponentProps<typeof BaseMenu.SubmenuTrigger>, 'children' | 'label'> & RowButton;

/* No tooltip: the submenu opens on the same hover and says what the button holds. */
export function MenuRowSubmenuTrigger({ icon, label, iconClassName, className, ...props }: MenuRowSubmenuTriggerProps) {
    return (
        <BaseMenu.SubmenuTrigger className={withClass('menu-item menu-row-action', className)} aria-label={label} {...props}>
            <Icon icon={icon} size={14} className={iconClassName} />
        </BaseMenu.SubmenuTrigger>
    );
}

/* Also right between two groups of rows in a popover that reads as a menu. */
export function MenuSeparator({ className, ...props }: ComponentProps<typeof BaseSeparator>) {
    return <BaseSeparator className={withClass(MENU_SEPARATOR, className)} {...props} />;
}

export const MenuGroup = BaseMenu.Group;

type MenuGroupLabelProps = ComponentProps<typeof BaseMenu.GroupLabel> & {
    /* Leaves the label's type and padding out, for a group that lays out its own heading. */
    unstyled?: boolean;
};

export function MenuGroupLabel({ unstyled = false, className, ...props }: MenuGroupLabelProps) {
    return <BaseMenu.GroupLabel className={unstyled ? className : withClass(MENU_LABEL, className)} {...props} />;
}

export type MenuLabelProps = useRender.ComponentProps<'div'>;

/* A label above rows that are not a `Menu.Group` of their own, such as a row of swatches. */
export function MenuLabel({ render, className, ref, ...props }: MenuLabelProps) {
    return useRender({ render, ref, defaultTagName: 'div', props: { ...props, className: clsx(MENU_LABEL, className) } });
}

export type MenuHintProps = useRender.ComponentProps<'span'>;

export function MenuHint({ render, className, ref, ...props }: MenuHintProps) {
    return useRender({ render, ref, defaultTagName: 'span', props: { ...props, className: clsx(MENU_HINT, className) } });
}
