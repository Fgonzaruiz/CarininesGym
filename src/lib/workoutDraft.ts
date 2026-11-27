import type { SessionType } from "../types/plan";
import { weekdayKeyFromDayName } from "./planDays";

export interface WorkoutDraftSet {
  completed: boolean;
  reps: string;
  weight: string;
}

export interface WorkoutDraft {
  updatedAt: number;
  sessionType: SessionType;
  sets: Record<string, WorkoutDraftSet[]>;
}

const PREFIX = "carininesgym_workout_draft";
/** Un borrador de hace mas de un dia ya no corresponde al entreno de hoy. */
const MAX_AGE_MS = 24 * 3600 * 1000;

/**
 * Clave estable por dia de la semana. Aunque el plan se reconstruya y cambien
 * los ids de plan_days, el borrador del viernes sigue siendo el del viernes.
 */
export function workoutDraftKey(
  owner: string,
  planId: string,
  dayId: string,
  dayName: string
): string {
  const weekday = weekdayKeyFromDayName(dayName);
  return `${PREFIX}_${owner}_${planId}_${weekday ?? dayId}`;
}

export function readWorkoutDraft(key: string): WorkoutDraft | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkoutDraft> | null;
    if (!parsed || typeof parsed !== "object" || !parsed.sets) return null;
    if (parsed.updatedAt && Date.now() - parsed.updatedAt > MAX_AGE_MS) {
      localStorage.removeItem(key);
      return null;
    }
    const sets: Record<string, WorkoutDraftSet[]> = {};
    for (const [id, value] of Object.entries(parsed.sets)) {
      if (!Array.isArray(value)) continue;
      sets[id] = value.map((s) => ({
        completed: Boolean(s?.completed),
        reps: s?.reps != null ? String(s.reps) : "",
        weight: s?.weight != null ? String(s.weight) : "",
      }));
    }
    return {
      updatedAt: parsed.updatedAt ?? 0,
      sessionType: parsed.sessionType ?? "fuerza",
      sets,
    };
  } catch {
    return null;
  }
}

export function writeWorkoutDraft(
  key: string,
  sets: Record<string, Array<{ completed: boolean; reps: string; weight: string }>>,
  sessionType: SessionType
): void {
  try {
    const payload: WorkoutDraft = {
      updatedAt: Date.now(),
      sessionType,
      sets: Object.fromEntries(
        Object.entries(sets).map(([id, arr]) => [
          id,
          arr.map(({ completed, reps, weight }) => ({ completed, reps, weight })),
        ])
      ),
    };
    localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // localStorage lleno o bloqueado: el guardado en Supabase sigue funcionando.
  }
}

export function clearWorkoutDraft(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}
