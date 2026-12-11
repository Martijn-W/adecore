import type { DrawingElement } from './protocol.ts';

export type DrawingRebase = { ok: true; elements: DrawingElement[] } | { ok: false; conflicts: string[] };

/* Saving drops undefined fields and may change key order. Compare in place so a stroke
   with thousands of points never needs a second, serialized copy. */
function sameValue(left: unknown, right: unknown): boolean {
    if (left === right) {
        return true;
    }

    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, i) => sameValue(value, right[i]));
    }

    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
        return false;
    }

    const before = left as Record<string, unknown>;
    const after = right as Record<string, unknown>;

    return (
        Object.keys(before).every((key) => sameValue(before[key], after[key])) &&
        Object.keys(after).every((key) => after[key] === undefined || Object.hasOwn(before, key))
    );
}

function byId(elements: readonly DrawingElement[]): Map<string, DrawingElement> {
    return new Map(elements.map((element) => [element.id, element]));
}

function restacked(base: readonly DrawingElement[], side: readonly DrawingElement[]): boolean {
    const shared = new Set(base.map((element) => element.id));
    const order = side.map((element) => element.id).filter((id) => shared.has(id));
    const inSide = new Set(order);
    const before = base.map((element) => element.id).filter((id) => inSide.has(id));

    return order.some((id, i) => id !== before[i]);
}

/*
 * Puts the elements `mine` changed since `base` onto `theirs`, by id. Only an element both sides
 * changed, each in its own way, is a conflict; an element added, changed or removed on one side only
 * merges. The stacking order is the one a side changed, `theirs` when neither or both did, and an
 * element only the other side added goes in just above the element it stood on there.
 */
export function rebaseDrawingElements(base: readonly DrawingElement[], mine: readonly DrawingElement[], theirs: readonly DrawingElement[]): DrawingRebase {
    const baseById = byId(base);
    const mineById = byId(mine);
    const theirsById = byId(theirs);
    const ids = new Set([...baseById.keys(), ...mineById.keys(), ...theirsById.keys()]);
    const resolved = new Map<string, DrawingElement>();
    const conflicts: string[] = [];

    for (const id of ids) {
        const original = baseById.get(id);
        const ours = mineById.get(id);
        const their = theirsById.get(id);
        const oursChanged = !sameValue(ours, original);

        if (oursChanged && !sameValue(their, original) && !sameValue(ours, their)) {
            conflicts.push(id);

            continue;
        }

        const kept = oursChanged ? ours : their;

        if (kept !== undefined) {
            resolved.set(id, kept);
        }
    }

    if (conflicts.length > 0) {
        return { ok: false, conflicts };
    }

    const mineLeads = restacked(base, mine) && !restacked(base, theirs);
    const [leading, following] = mineLeads ? [mine, theirs] : [theirs, mine];
    const anchors = mineLeads ? mineById : theirsById;
    const above = new Map<string | undefined, DrawingElement[]>();
    let below: string | undefined;

    // Group an entire paste by its last surviving neighbor before walking the new stack.
    for (const { id } of following) {
        const element = resolved.get(id);

        if (!element) {
            continue;
        }

        if (anchors.has(id)) {
            below = id;
        } else {
            const additions = above.get(below) ?? [];
            additions.push(element);
            above.set(below, additions);
        }
    }

    const elements = above.get(undefined) ?? [];

    for (const { id } of leading) {
        const element = resolved.get(id);

        if (element) {
            elements.push(element);

            for (const addition of above.get(id) ?? []) {
                elements.push(addition);
            }
        }
    }

    return { ok: true, elements };
}
