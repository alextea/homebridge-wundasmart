/**
 * Decides which preset temperatures from the plugin config need writing to
 * the hub. Pure logic with no Homebridge imports, so it can be unit tested.
 */
import { MAX_TEMP, MIN_TEMP, type RoomPresetTemperatures } from './settings.js';
import { toFloat } from './wundaApi.js';

export type PresetField = 't_lo' | 't_norm' | 't_hi';

/** Config values already dealt with, by preset. Persisted between restarts. */
export type AppliedPresets = Partial<Record<PresetField, number>>;

export interface PresetPlan {
  /** Presets to write to the hub. */
  writes: Array<{ field: PresetField; label: string; from: number | undefined; to: number }>;
  /** What to remember before any writes; add each write once it succeeds. */
  applied: AppliedPresets;
  /** Why the room's settings can't be used. When set, there are no writes. */
  problem?: string;
}

const PRESETS: Array<{ field: PresetField; key: 'reduced' | 'eco' | 'comfort'; label: string }> = [
  { field: 't_lo', key: 'reduced', label: 'Reduced' },
  { field: 't_norm', key: 'eco', label: 'Eco' },
  { field: 't_hi', key: 'comfort', label: 'Comfort' },
];

const same = (a: number | undefined, b: number | undefined): boolean =>
  a !== undefined && b !== undefined && Math.abs(a - b) < 0.05;

/**
 * A preset is written only when its config value differs from the one last
 * applied. A preset later changed in the WundaSmart app is therefore left
 * alone until the config value itself changes.
 */
export function planPresetWrites(
  config: RoomPresetTemperatures,
  state: Record<string, string>,
  applied: AppliedPresets,
): PresetPlan {
  const plan: PresetPlan = { writes: [], applied: {} };
  const result: AppliedPresets = {};

  for (const { field, key, label } of PRESETS) {
    const current = toFloat(state[field]);
    result[field] = current;

    // The Homebridge UI can leave cleared number fields as null.
    const wanted: unknown = config[key];
    if (wanted === undefined || wanted === null) {
      continue;
    }
    if (typeof wanted !== 'number' || !(wanted >= MIN_TEMP && wanted <= MAX_TEMP)) {
      return { writes: [], applied, problem: `${label} must be a number from ${MIN_TEMP} to ${MAX_TEMP}` };
    }
    if (same(applied[field], wanted) || same(current, wanted)) {
      plan.applied[field] = wanted;
      continue;
    }
    result[field] = wanted;
    plan.writes.push({ field, label, from: current, to: wanted });
  }

  const ordered = [result.t_lo, result.t_norm, result.t_hi].filter((t): t is number => t !== undefined);
  if (plan.writes.length > 0 && ordered.some((t, i) => i > 0 && t < ordered[i - 1])) {
    return {
      writes: [],
      applied,
      problem: `presets must run Reduced <= Eco <= Comfort, but would be ${ordered.join(' / ')}`,
    };
  }
  return plan;
}
