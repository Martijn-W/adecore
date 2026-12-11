import type { Plan, PlanActor, PlanChecks, PlanItem, PlanOp, PlanStep, PlanStepState } from './protocol.ts';
import {
    allSteps,
    deriveState,
    effectiveChecks,
    holdsPersonState,
    isParentStep,
    locateItem,
    missingItem,
    refuse,
    stepState,
    type PlanRefusal
} from './tree.ts';

export type PlanVerdict = { ok: true } | PlanRefusal;

const ALLOWED: PlanVerdict = { ok: true };

const PERSON_OPS: ReadonlySet<PlanOp['op']> = new Set(['set', 'note', 'unlock']);
const AGENT_OPS: ReadonlySet<PlanOp['op']> = new Set(['set', 'note', 'add', 'edit', 'move', 'remove', 'meta']);

function someStep(items: readonly PlanItem[], predicate: (step: PlanStep) => boolean): boolean {
    for (const item of items) {
        if (item.type === 'step') {
            if (predicate(item) || (item.steps !== undefined && someStep(item.steps, predicate))) {
                return true;
            }
        } else if (item.type === 'section' && someStep(item.items, predicate)) {
            return true;
        }
    }

    return false;
}

function stepFor(plan: Plan, id: string, leaf: boolean): PlanStep | PlanRefusal {
    const location = locateItem(plan, id);

    if (!location) {
        return missingItem(id);
    }

    if (location.item.type !== 'step') {
        return refuse('plan-not-a-step', `"${id}" is a ${location.item.type}, not a step`);
    }

    if (leaf && isParentStep(location.item)) {
        return refuse('plan-parent-state', `The step "${id}" has sub-steps, so its state follows from them`);
    }

    return location.item;
}

function mayState(plan: Plan, step: PlanStep, state: PlanStepState, actor: PlanActor): PlanVerdict {
    const checks = effectiveChecks(plan, step);

    if (actor === 'person') {
        return checks === 'agent' ? refuse('step-locked', `Only the agent checks "${step.id}" until a person unlocks it`) : ALLOWED;
    }

    if (checks === 'person') {
        return refuse('person-only', `Only a person checks "${step.id}"`);
    }

    if (step.by === 'person' && step.state !== undefined && step.state !== state) {
        return refuse('set-by-person', `A person set "${step.id}" to ${step.state}; add a note or ask in the chat instead`);
    }

    return ALLOWED;
}

function personOnlyChildren(name: string): PlanRefusal {
    return refuse('person-only', `Only a person checks "${name}", so a sub-step under it is one a person checks too`);
}

function hasUnverifiedState(step: PlanStep): boolean {
    // Reopening a step clears its author. A recorded result still needs a person's mark.
    return step.state !== undefined && step.by !== 'person' && (step.state !== 'open' || step.by === 'agent');
}

export function mayRequirePerson(plan: Plan, step: PlanStep, name = step.id): PlanVerdict {
    if (someStep([step], hasUnverifiedState)) {
        return refuse('person-only', `Only a person checks "${name}", so every mark on it and its sub-steps must come from a person`);
    }

    return someStep(step.steps ?? [], (child) => effectiveChecks(plan, child) !== 'person') ? personOnlyChildren(name) : ALLOWED;
}

interface ProgressChange {
    states?: ReadonlyMap<string, PlanStepState>;
    removed?: PlanStep;
    destination?: PlanItem | null;
}

/*
 * A move can finish a review by taking its last open step away, or by putting a checked
 * step under an empty heading. Consider both ends together, so moving within the same
 * review is fine when it stays open. Older plans may also have mixed checks under it.
 */
function mayChangeProgress(plan: Plan, change: ProgressChange): PlanVerdict {
    const projected = (step: PlanStep): PlanStepState => {
        const states = (step.steps ?? []).filter((child) => child !== change.removed).map(projected);

        if (step === change.destination && change.removed) {
            states.push(stepState(change.removed));
        }

        return states.length > 0 ? deriveState(states) : (change.states?.get(step.id) ?? step.state ?? 'open');
    };

    for (const step of allSteps(plan.items)) {
        if (effectiveChecks(plan, step) !== 'person' || (!isParentStep(step) && step !== change.destination)) {
            continue;
        }

        const next = projected(step);

        if ((next === 'done' || next === 'warning') && next !== stepState(step)) {
            return refuse('person-only', `Only a person can finish "${step.id}" through its sub-steps`);
        }
    }

    return ALLOWED;
}

function parentOfPlacement(plan: Plan, op: Extract<PlanOp, { op: 'add' | 'move' }>): PlanItem | null {
    if (op.under !== undefined) {
        return locateItem(plan, op.under)?.item ?? null;
    }

    return op.after === undefined ? null : (locateItem(plan, op.after)?.parent ?? null);
}

/*
 * Adding under a leaf takes its state away, which may not happen to a state a person set. Its state
 * then follows from the sub-steps, so a step only a person checks takes only sub-steps a person checks.
 */
function mayHoldChildren(plan: Plan, parent: PlanItem | null, added: readonly PlanChecks[]): PlanVerdict {
    if (parent?.type !== 'step') {
        return ALLOWED;
    }

    if (!isParentStep(parent) && holdsPersonState(parent)) {
        return refuse('set-by-person', `A person set "${parent.id}" to ${parent.state}; a sub-step would take that state away`);
    }

    if (effectiveChecks(plan, parent) === 'person' && added.some((checks) => checks !== 'person')) {
        return personOnlyChildren(parent.id);
    }

    return ALLOWED;
}

/*
 * Whether this actor may apply the operation to the plan as it is now: who sets which step, what a
 * person set, what a person unlocked. Applying the operation checks the shape of the result (depth,
 * size, positions).
 */
export function canApply(op: PlanOp, actor: PlanActor, plan: Plan): PlanVerdict {
    if (!(actor === 'person' ? PERSON_OPS : AGENT_OPS).has(op.op)) {
        return refuse('op-not-allowed', actor === 'person' ? `A person cannot ${op.op} in a plan` : `An agent cannot ${op.op} a plan`);
    }

    switch (op.op) {
        case 'set': {
            if (op.next !== undefined && actor === 'person') {
                return refuse('op-not-allowed', 'Only the agent moves on to a next step');
            }

            const targets: [string, PlanStepState][] = op.ids.map((id) => [id, op.state]);

            if (op.next !== undefined) {
                targets.push([op.next, 'active']);
            }

            for (const [id, state] of targets) {
                const step = stepFor(plan, id, true);

                if ('ok' in step) {
                    return step;
                }

                const verdict = mayState(plan, step, state, actor);

                if (!verdict.ok) {
                    return verdict;
                }
            }

            return actor === 'person' ? ALLOWED : mayChangeProgress(plan, { states: new Map(targets) });
        }
        case 'note': {
            const step = stepFor(plan, op.id, false);

            return 'ok' in step ? step : ALLOWED;
        }
        case 'unlock': {
            if (op.ids === 'all') {
                return ALLOWED;
            }

            for (const id of op.ids) {
                const step = stepFor(plan, id, false);

                if ('ok' in step) {
                    return step;
                }
            }

            return ALLOWED;
        }
        case 'add':
            return mayHoldChildren(plan, parentOfPlacement(plan, op), op.type === 'step' ? [op.checks ?? plan.meta.checks] : []);
        case 'edit': {
            const location = locateItem(plan, op.id);

            if (!location) {
                return missingItem(op.id);
            }

            const item = location.item;

            if (item.type !== 'step') {
                return ALLOWED;
            }

            // A new title would make a person's check or stamp stand for something they never saw.
            if (op.title !== undefined && op.title !== item.title) {
                if (holdsPersonState(item)) {
                    return refuse('set-by-person', `A person checked "${op.id}" or a step under it, so its title stays`);
                }

                if (effectiveChecks(plan, item) === 'person') {
                    return refuse('person-only', `Only a person checks "${op.id}", so its title stays`);
                }
            }

            if (op.checks === undefined) {
                return ALLOWED;
            }

            if (item.unlocked && op.checks !== 'anyone') {
                return refuse('unlocked-by-person', `A person unlocked "${op.id}", so anyone checks it`);
            }

            if (effectiveChecks(plan, item) === 'person' && op.checks !== 'person') {
                return refuse('person-only', `Only a person checks "${op.id}", and that stays so`);
            }

            return op.checks === 'person' && effectiveChecks(plan, item) !== 'person' ? mayRequirePerson(plan, item) : ALLOWED;
        }
        case 'move': {
            const location = locateItem(plan, op.id);

            if (!location) {
                return missingItem(op.id);
            }

            const destination = parentOfPlacement(plan, op);
            const verdict = mayHoldChildren(
                plan,
                destination,
                allSteps([location.item]).map((step) => effectiveChecks(plan, step))
            );

            if (!verdict.ok || location.item.type !== 'step' || location.parent === destination) {
                return verdict;
            }

            return mayChangeProgress(plan, { removed: location.item, destination });
        }
        case 'remove': {
            const location = locateItem(plan, op.id);

            if (!location) {
                return missingItem(op.id);
            }

            if (holdsPersonState(location.item)) {
                return refuse('set-by-person', `A person checked "${op.id}" or a step under it, so it stays`);
            }

            if (someStep([location.item], (step) => effectiveChecks(plan, step) === 'person')) {
                return refuse('person-only', `Only a person checks "${op.id}" or a step under it, so it stays`);
            }

            return location.item.type === 'step' ? mayChangeProgress(plan, { removed: location.item }) : ALLOWED;
        }
        case 'meta': {
            if (op.checks === 'person' && plan.meta.checks !== 'person') {
                const next = { ...plan, meta: { ...plan.meta, checks: op.checks } };

                for (const step of allSteps(plan.items)) {
                    if (step.checks === undefined && !step.unlocked) {
                        const verdict = mayRequirePerson(next, step);

                        if (!verdict.ok) {
                            return verdict;
                        }
                    }
                }
            }

            if (
                op.checks !== undefined &&
                op.checks !== 'person' &&
                plan.meta.checks === 'person' &&
                someStep(plan.items, (step) => step.checks === undefined && !step.unlocked)
            ) {
                return refuse('person-only', 'Only a person checks the steps of this plan, and that stays so');
            }

            return ALLOWED;
        }
    }
}

/* Deleting a plan takes every check a person made in it along, so an agent leaves one that holds any. */
export function canDeletePlan(plan: Plan, actor: PlanActor): PlanVerdict {
    return actor === 'agent' && plan.items.some(holdsPersonState)
        ? refuse('set-by-person', `A person checked steps of "${plan.meta.title}", so the plan stays`)
        : ALLOWED;
}
