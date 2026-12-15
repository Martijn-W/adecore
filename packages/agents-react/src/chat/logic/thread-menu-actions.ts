import type { LucideIcon } from 'lucide-react';

/* Where an action stands in the thread's menu: what opens leads, what removes or stops comes last. */
export type ThreadMenuGroup = 'open' | 'copy' | 'view' | 'danger';

/* Something a part of a row offers in the thread's menu while the right-click lands in it. */
export interface ThreadMenuAction {
    /* Of two with the same id, the one closest to the click stays. */
    id: string;
    group: ThreadMenuGroup;
    label: string;
    icon: LucideIcon;
    disabled?: boolean;
    run(): void;
}

export type ThreadMenuOffer = readonly (ThreadMenuAction | false | null | undefined)[];

// Keyed by element, since an action is a callback of the component that drew it and cannot ride on an attribute.
const offers = new WeakMap<Element, ThreadMenuOffer>();

/* A ref for the element a right-click has to land in for `actions` to join the thread's menu. */
export function threadMenuActions(actions: ThreadMenuOffer): (element: Element | null) => (() => void) | undefined {
    return (element) => {
        if (element === null) {
            return undefined;
        }

        offers.set(element, actions);

        return () => {
            offers.delete(element);
        };
    };
}

/* What the elements around `element` offer, closest first. */
export function threadMenuActionsAt(element: Element): ThreadMenuAction[] {
    const found = new Map<string, ThreadMenuAction>();

    for (let holder: Element | null = element; holder !== null; holder = holder.parentElement) {
        for (const action of offers.get(holder) ?? []) {
            if (action && !found.has(action.id)) {
                found.set(action.id, action);
            }
        }
    }

    return [...found.values()];
}
