import type { PlanDay } from "../types/plan";

const WEEKDAYS = [
  "domingo",
  "lunes",
  "martes",
  "miercoles",
  "jueves",
  "viernes",
  "sabado",
];

export function normalizePlanDayName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/** "Viernes · Hombros..." -> "viernes". Sirve para reconocer el dia aunque cambien los ids. */
export function weekdayKeyFromDayName(name: string): string | null {
  const normalized = normalizePlanDayName(name);
  return WEEKDAYS.find((weekday) => normalized.startsWith(weekday)) ?? null;
}

/**
 * Si el plan se reconstruyo (por una migracion), los ids de los dias cambian y
 * un enlace antiguo deja de encontrar su dia. El nombre del dia si se conserva:
 * buscamos el dia que toca hoy para que el enlace viejo siga funcionando.
 */
export function findTodayPlanDay(days: PlanDay[]): PlanDay | null {
  const today = WEEKDAYS[new Date().getDay()];
  return days.find((day) => weekdayKeyFromDayName(day.name) === today) ?? null;
}
