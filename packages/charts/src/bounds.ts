/* A series can be larger than the engine's argument limit for Math.min and Math.max. */
export function finiteBounds(values: readonly (number | null)[], positive = false): [number, number] | null {
    let low = Infinity;
    let high = -Infinity;

    for (const value of values) {
        if (value === null || !Number.isFinite(value) || (positive && value <= 0)) {
            continue;
        }

        low = Math.min(low, value);
        high = Math.max(high, value);
    }

    return low === Infinity ? null : [low, high];
}
