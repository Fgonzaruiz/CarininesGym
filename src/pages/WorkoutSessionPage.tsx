import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import { useNavigate, useParams, Link, Navigate } from "react-router-dom";
import {
  Check,
  Repeat,
  CheckCircle2,
  X,
  Plus,
  TrendingUp,
  Play,
  AlertTriangle,
  Bot,
  RotateCcw,
} from "lucide-react";
import { useProfileStore } from "../store/profileStore";
import { usePlansStore } from "../store/plansStore";
import { useExercises } from "../hooks/useExercises";
import {
  exerciseUsesWeight,
  parseTargetReps,
  bodyPartLabel,
} from "../lib/exercises";
import {
  findSafeAlternatives,
  unsafeReasonsFor,
  unsafeEquipmentHint,
} from "../lib/injuries";
import { SESSION_TYPE_INFO, sessionTypeFromDayName } from "../lib/sessionTypes";
import { classDayKindFromName, CLASS_DAY_META } from "../lib/classDays";
import { previewCountsForDay } from "../lib/dayMuscles";
import { muscleKeyForTarget, MUSCLE_KEYS, type MuscleKey } from "../lib/muscleMap";
import MuscleMap, { type MuscleDetailItem } from "../components/MuscleMap";
import PainAssistantModal from "../components/PainAssistantModal";
import type { Exercise } from "../types/exercise";
import * as sessionsApi from "../lib/sessionsApi";
import * as plansApi from "../lib/plansApi";
import type { PlanExercise, SessionType } from "../types/plan";
import { SESSION_TYPES } from "../types/plan";
import { CARININE_VOICE, pickRandom, isCarinineId } from "../types/profile";
import LoadingScreen from "../components/LoadingScreen";
import ExercisePickerModal from "../components/ExercisePickerModal";
import ExerciseDetailModal from "../components/ExerciseDetailModal";
import RestTimer from "../components/RestTimer";
import type { LastExerciseLog, RecentPoint } from "../lib/sessionsApi";
import { describeError } from "../lib/errors";
import { suggestNext, isStalled, type PR } from "../lib/progression";
import { findTodayPlanDay } from "../lib/planDays";
import {
  workoutDraftKey,
  readWorkoutDraft,
  writeWorkoutDraft,
  clearWorkoutDraft,
  type WorkoutDraft,
  type WorkoutDraftSet,
} from "../lib/workoutDraft";

interface SetState {
  completed: boolean;
  reps: string;
  weight: string;
  logId?: string;
}

type SaveStatus = "idle" | "saving" | "saved" | "local";

/** Mezcla las series de la nube con las que el movil guardo mientras escribias. */
function mergeSetStates(
  base: SetState[],
  draft: WorkoutDraftSet[] | undefined,
  minLength: number
): SetState[] {
  const length = Math.max(minLength, base.length, draft?.length ?? 0);
  return Array.from({ length }, (_, index) => {
    const saved = base[index];
    const local = draft?.[index];
    if (!local) {
      return saved ?? { completed: false, reps: "", weight: "" };
    }
    return {
      completed: local.completed,
      reps: local.reps,
      weight: local.weight,
      logId: saved?.logId,
    };
  });
}

export default function WorkoutSessionPage() {
  const { planId, dayId } = useParams<{ planId: string; dayId: string }>();
  const navigate = useNavigate();
  const name = useProfileStore((s) => s.name);
  const injuries = useProfileStore((s) => s.injuries);
  const { plans, fetch, refresh, loaded: plansLoaded, error: plansError } = usePlansStore();
  const { exercises, loading: exLoading } = useExercises();

  const plan = plans.find((p) => p.id === planId);
  const day = plan?.days.find((d) => d.id === dayId);
  /**
   * Enlaces antiguos: cuando el plan se reconstruye cambian los ids de los
   * dias. Si el id del enlace ya no existe, recuperamos el dia de hoy por su
   * nombre (Lunes..Viernes) en vez de dejar al usuario en "No encontre ese dia".
   */
  const recoveredDay = plan && !day ? findTodayPlanDay(plan.days) : null;
  const draftKey =
    name && plan && day
      ? workoutDraftKey(name, plan.id, day.id, day.name)
      : null;

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionType, setSessionType] = useState<SessionType>("fuerza");
  const [sets, setSetsState] = useState<Record<string, SetState[]>>({});
  const setsRef = useRef<Record<string, SetState[]>>({});
  const [hydrated, setHydrated] = useState(false);
  const [draftRestored, setDraftRestored] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const saveTimersRef = useRef<Map<string, number>>(new Map());
  const saveChainsRef = useRef<Map<string, Promise<void>>>(new Map());
  const dirtyKeysRef = useRef<Set<string>>(new Set());
  const [substituting, setSubstituting] = useState<PlanExercise | null>(null);
  const [detailExercise, setDetailExercise] = useState<Exercise | null>(null);
  const [lastLogs, setLastLogs] = useState<Map<string, LastExerciseLog>>(new Map());
  const [finished, setFinished] = useState(false);
  const [finishedCounts, setFinishedCounts] = useState<Record<string, number> | null>(null);
  const [finishedUntrained, setFinishedUntrained] = useState<MuscleKey[]>([]);
  const [finishedDetail, setFinishedDetail] = useState<
    Partial<Record<MuscleKey, MuscleDetailItem[]>>
  >({});
  const [activeRest, setActiveRest] = useState<{ peId: string; seconds: number } | null>(null);
  const [hypeMessage] = useState(() =>
    name && isCarinineId(name) ? pickRandom(CARININE_VOICE[name].hypeMessages) : "Entreno completado"
  );
  const [finishNote] = useState(() =>
    name && isCarinineId(name) ? CARININE_VOICE[name].finishNote : "Registrado en tu progreso."
  );
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [progression, setProgression] = useState<Map<string, RecentPoint[]>>(new Map());
  const [prs, setPrs] = useState<PR[]>([]);
  const [missingWarning, setMissingWarning] = useState<null | {
    missingWeight: number;
    missingReps: number;
    emptyExercises: string[];
  }>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [resumedSession, setResumedSession] = useState(false);
  const creatingRef = useRef(false);

  const updateSets = useCallback(
    (updater: (prev: Record<string, SetState[]>) => Record<string, SetState[]>) => {
      const next = updater(setsRef.current);
      setsRef.current = next;
      setSetsState(next);
    },
    []
  );

  const writeDraftNow = useCallback(
    (nextSets = setsRef.current) => {
      if (!draftKey) return;
      writeWorkoutDraft(draftKey, nextSets, sessionType);
    },
    [draftKey, sessionType]
  );

  const clearDraft = useCallback(() => {
    if (draftKey) clearWorkoutDraft(draftKey);
  }, [draftKey]);

  useEffect(() => {
    if (name) fetch(name);
  }, [name, fetch]);

  useEffect(() => {
    if (!name) return;
    sessionsApi.fetchLastLogsByExercise(name).then(setLastLogs).catch(() => {});
  }, [name]);

  useEffect(() => {
    if (!name || !day) return;
    const ids = day.exercises.map((pe) => pe.exercise_id);
    sessionsApi
      .fetchRecentProgression(name, ids, 4)
      .then(setProgression)
      .catch(() => {});
  }, [name, day]);

  /**
   * Vuelca en el estado local las series que ya estaban guardadas de una
   * sesion retomada (mismo dia, sin terminar). Ademas mezcla el borrador local
   * mas reciente, para no perder lo ultimo que se escribio antes de un refresco.
   */
  const applyResumedLogs = useCallback(
    (logs: sessionsApi.SetLogRow[], draftSets?: WorkoutDraft["sets"] | null) => {
      if (!day) return;
      const byPlanExercise = new Map<string, sessionsApi.SetLogRow[]>();
      const byExercise = new Map<string, sessionsApi.SetLogRow[]>();
      for (const log of logs) {
        if (log.plan_exercise_id) {
          const list = byPlanExercise.get(log.plan_exercise_id) ?? [];
          list.push(log);
          byPlanExercise.set(log.plan_exercise_id, list);
        }
        const list = byExercise.get(log.exercise_id) ?? [];
        list.push(log);
        byExercise.set(log.exercise_id, list);
      }

      updateSets((prev) => {
        const next = { ...prev };
        for (const pe of day.exercises) {
          const own = byPlanExercise.get(pe.id) ?? [];
          // Si el plan se reconstruyo, los logs antiguos pierden el
          // plan_exercise_id: se rescatan por ejercicio.
          const candidates =
            own.length > 0
              ? own
              : (byExercise.get(pe.exercise_id) ?? []).filter((l) => !l.plan_exercise_id);

          let base: SetState[] = prev[pe.id] ?? [];
          if (candidates.length > 0) {
            const maxIndex = Math.max(...candidates.map((l) => l.set_index));
            const length = Math.max(pe.sets, maxIndex + 1);
            base = Array.from({ length }, (_, i) => {
              const log = candidates.find((l) => l.set_index === i);
              return {
                completed: log?.completed ?? false,
                reps: log?.reps_done != null ? String(log.reps_done) : "",
                weight: log?.weight_kg != null ? String(log.weight_kg) : "",
                logId: log?.id,
              };
            });
          }

          next[pe.id] = mergeSetStates(base, draftSets?.[pe.id], pe.sets);
        }
        return next;
      });
    },
    [day, updateSets]
  );

  const applyLocalDraft = useCallback(
    (draft: WorkoutDraft) => {
      if (!day) return;
      updateSets((prev) => {
        const next = { ...prev };
        for (const pe of day.exercises) {
          const base =
            prev[pe.id] ??
            Array.from({ length: pe.sets }, () => ({
              completed: false,
              reps: "",
              weight: "",
            }));
          next[pe.id] = mergeSetStates(base, draft.sets[pe.id], pe.sets);
        }
        return next;
      });
      setDraftRestored(Object.keys(draft.sets).length > 0);
    },
    [day, updateSets]
  );

  const createSession = useCallback(async () => {
    if (!name || !plan || !day || sessionId || creatingRef.current) return;
    creatingRef.current = true;
    setSessionError(null);

    // Lo primero de todo: recuperar lo que el movil guardo mientras escribias,
    // aunque ahora mismo no haya conexion con Supabase.
    const draft = draftKey ? readWorkoutDraft(draftKey) : null;
    if (draft) {
      if (draft.sessionType) setSessionType(draft.sessionType);
      applyLocalDraft(draft);
    }

    try {
      // Si hay un entreno de este dia a medias (refresco, volver al movil...),
      // se retoma con sus series en vez de empezar de cero.
      const resumable = await sessionsApi.findResumableSession(name, day.id, day.name);
      if (resumable) {
        const logs = await sessionsApi.fetchSetLogsForSession(resumable.id);
        setSessionType(resumable.session_type ?? "fuerza");
        applyResumedLogs(logs, draft?.sets);
        setSessionId(resumable.id);
        setResumedSession(logs.length > 0);
        return;
      }

      const s = await sessionsApi.startSession(name, plan.id, day.id, day.name);
      setSessionId(s.id);
      // Limpieza silenciosa de fantasmas antiguos (no toca la sesión en curso).
      sessionsApi.cleanupGhostSessions(name, s.id).catch(() => {});
    } catch (err) {
      setSessionError(describeError(err));
    } finally {
      creatingRef.current = false;
      setHydrated(true);
    }
  }, [
    name,
    plan,
    day,
    sessionId,
    draftKey,
    applyLocalDraft,
    applyResumedLogs,
    setSessionType,
  ]);

  useEffect(() => {
    if (name && plan && day && !sessionId) void createSession();
  }, [name, plan, day, sessionId, createSession]);

  useEffect(() => {
    if (!day || sessionId) return;
    const t = sessionTypeFromDayName(day.name);
    if (t && t !== "fuerza") setSessionType(t);
  }, [day, sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    sessionsApi.updateSession(sessionId, { session_type: sessionType }).catch(() => {});
  }, [sessionId, sessionType]);

  useEffect(() => {
    if (!day) return;
    updateSets((prev) => {
      const next = { ...prev };
      let changed = false;

      for (const pe of day.exercises) {
        const ex = exercises.find((e) => e.id === pe.exercise_id);
        const last = lastLogs.get(pe.exercise_id);
        const defaultReps = parseTargetReps(pe.reps) ?? last?.reps_done?.toString() ?? "";
        const usesWeight = ex ? exerciseUsesWeight(pe.reps, ex.equipment) : true;
        const defaultWeight = usesWeight && last?.weight_kg ? String(last.weight_kg) : "";

        if (!next[pe.id]) {
          next[pe.id] = Array.from({ length: pe.sets }, () => ({
            completed: false,
            reps: defaultReps,
            weight: defaultWeight,
          }));
          changed = true;
          continue;
        }

        if (lastLogs.size === 0 && !defaultReps) continue;

        next[pe.id] = next[pe.id].map((s) => {
          if (s.completed) return s;
          const reps = s.reps || defaultReps;
          const weight = s.weight || defaultWeight;
          if (reps === s.reps && weight === s.weight) return s;
          changed = true;
          return { ...s, reps, weight };
        });
      }

      return changed ? next : prev;
    });
  }, [day, exercises, lastLogs, updateSets]);

  const exerciseMap = useMemo(() => new Map(exercises.map((e) => [e.id, e])), [exercises]);

  const findSetMeta = useCallback(
    (peId: string) => {
      const pe = day?.exercises.find((e) => e.id === peId);
      const ex = pe ? exerciseMap.get(pe.exercise_id) : undefined;
      return pe && ex ? { exercise_id: pe.exercise_id, exercise_name: ex.name } : null;
    },
    [day, exerciseMap]
  );

  /**
   * Guarda una serie en Supabase. Las escrituras de la misma serie se encolan
   * para que dos guardados rapidos no creen filas duplicadas.
   */
  const persistSet = useCallback(
    (
      peId: string,
      idx: number,
      exercise_id: string,
      exercise_name: string
    ): Promise<void> => {
      const state = setsRef.current[peId]?.[idx];
      if (!state) return Promise.resolve();
      const key = `${peId}:${idx}`;
      dirtyKeysRef.current.add(key);

      if (!sessionId) return Promise.resolve();

      const previous = saveChainsRef.current.get(key) ?? Promise.resolve();
      const task = previous
        .catch(() => {})
        .then(async () => {
          const latest = setsRef.current[peId]?.[idx];
          if (!latest) return;
          setSaveStatus("saving");
          try {
            const log = await sessionsApi.upsertSetLog({
              session_id: sessionId,
              plan_exercise_id: peId,
              exercise_id,
              exercise_name,
              set_index: idx,
              reps_done: latest.reps ? Number(latest.reps) : null,
              weight_kg: latest.weight ? Number(latest.weight) : null,
              completed: latest.completed,
              existingId: latest.logId,
            });
            updateSets((prev) => {
              const arr = prev[peId];
              if (!arr) return prev;
              return {
                ...prev,
                [peId]: arr.map((s, i) => (i === idx ? { ...s, logId: log.id } : s)),
              };
            });
            dirtyKeysRef.current.delete(key);
            setSaveStatus("saved");
          } catch {
            // Sin conexion: el borrador local ya tiene el dato y se reintenta.
            setSaveStatus("local");
          }
        });
      saveChainsRef.current.set(key, task);
      return task;
    },
    [sessionId, updateSets]
  );

  /** Autoguardado con una pausa corta mientras se escribe. */
  const scheduleSave = useCallback(
    (peId: string, idx: number, exercise_id: string, exercise_name: string, delay = 500) => {
      const key = `${peId}:${idx}`;
      dirtyKeysRef.current.add(key);
      const existing = saveTimersRef.current.get(key);
      if (existing) window.clearTimeout(existing);
      const timer = window.setTimeout(() => {
        saveTimersRef.current.delete(key);
        void persistSet(peId, idx, exercise_id, exercise_name);
      }, delay);
      saveTimersRef.current.set(key, timer);
    },
    [persistSet]
  );

  /** Al salir del campo se guarda al momento, sin esperar la pausa. */
  const flushSave = useCallback(
    (peId: string, idx: number, exercise_id: string, exercise_name: string) => {
      const key = `${peId}:${idx}`;
      const timer = saveTimersRef.current.get(key);
      if (timer) {
        window.clearTimeout(timer);
        saveTimersRef.current.delete(key);
      }
      void persistSet(peId, idx, exercise_id, exercise_name);
    },
    [persistSet]
  );

  const flushAllSaves = useCallback(() => {
    for (const timer of saveTimersRef.current.values()) window.clearTimeout(timer);
    saveTimersRef.current.clear();
    if (!day) return;
    for (const key of dirtyKeysRef.current) {
      const [peId, idxText] = key.split(":");
      const meta = findSetMeta(peId);
      if (meta) void persistSet(peId, Number(idxText), meta.exercise_id, meta.exercise_name);
    }
  }, [day, findSetMeta, persistSet]);

  /**
   * Si el usuario empezo a escribir antes de que existiera la sesion en la
   * nube, en cuanto llega el id se envian todas las series pendientes.
   */
  useEffect(() => {
    if (!sessionId || !day) return;
    for (const key of dirtyKeysRef.current) {
      const [peId, idxText] = key.split(":");
      const meta = findSetMeta(peId);
      if (meta) void persistSet(peId, Number(idxText), meta.exercise_id, meta.exercise_name);
    }
  }, [sessionId, day, findSetMeta, persistSet]);

  /** Borrador local: se escribe en cada tecla, antes incluso que en Supabase. */
  useEffect(() => {
    if (!hydrated || finished) return;
    writeDraftNow();
  }, [hydrated, finished, sets, sessionType, writeDraftNow]);

  /** Al cambiar de app o cerrar la pestaña, manda lo que quede pendiente. */
  useEffect(() => {
    const timers = saveTimersRef.current;
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") flushAllSaves();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", flushAllSaves);
    window.addEventListener("online", flushAllSaves);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", flushAllSaves);
      window.removeEventListener("online", flushAllSaves);
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, [flushAllSaves]);

  function toggleSet(
    peId: string,
    idx: number,
    exercise_id: string,
    exercise_name: string,
    restSeconds: number
  ) {
    const current = setsRef.current[peId]?.[idx];
    if (!current) return;
    const completed = !current.completed;
    const next = { ...current, completed };
    updateSets((prev) => ({
      ...prev,
      [peId]: (prev[peId] ?? []).map((s, i) => (i === idx ? next : s)),
    }));
    writeDraftNow();
    flushSave(peId, idx, exercise_id, exercise_name);
    if (completed && restSeconds > 0) {
      setActiveRest({ peId, seconds: restSeconds });
    }
  }

  function updateField(peId: string, idx: number, field: "reps" | "weight", value: string) {
    updateSets((prev) => ({
      ...prev,
      [peId]: (prev[peId] ?? []).map((s, i) => (i === idx ? { ...s, [field]: value } : s)),
    }));
    writeDraftNow();
    const meta = findSetMeta(peId);
    if (meta) scheduleSave(peId, idx, meta.exercise_id, meta.exercise_name);
  }

  function saveFieldOnBlur(
    peId: string,
    idx: number,
    exercise_id: string,
    exercise_name: string
  ) {
    flushSave(peId, idx, exercise_id, exercise_name);
  }

  function addSet(peId: string) {
    updateSets((prev) => ({
      ...prev,
      [peId]: [...(prev[peId] ?? []), { completed: false, reps: "", weight: "" }],
    }));
    writeDraftNow();
  }

  function fillWithSuggestion(peId: string, weight: number | null, reps: string) {
    const repsNum = reps.match(/^(\d+)/)?.[1] ?? "";
    updateSets((prev) => ({
      ...prev,
      [peId]: (prev[peId] ?? []).map((s) =>
        s.completed
          ? s
          : { ...s, weight: weight != null ? String(weight) : s.weight, reps: s.reps || repsNum }
      ),
    }));
    writeDraftNow();
    const meta = findSetMeta(peId);
    if (meta) {
      (setsRef.current[peId] ?? []).forEach((s, i) => {
        if (!s.completed) {
          scheduleSave(peId, i, meta.exercise_id, meta.exercise_name);
        }
      });
    }
    setMissingWarning(null);
  }

  async function handleFinish() {
    if (finishing) return;

    // Anti-olvidos: si hay series completadas sin peso/reps en ejercicios con peso, avisa una vez.
    if (!confirmFinish && day) {
      let missingWeight = 0;
      let missingReps = 0;
      const emptyExercises = new Set<string>();
      for (const pe of day.exercises) {
        const ex = exerciseMap.get(pe.exercise_id);
        if (!ex) continue;
        const needsWeight = exerciseUsesWeight(pe.reps, ex.equipment);
        for (const s of sets[pe.id] ?? []) {
          if (!s.completed) continue;
          if (needsWeight && !s.weight) {
            missingWeight += 1;
            emptyExercises.add(ex.name);
          }
          if (!s.reps) {
            missingReps += 1;
            emptyExercises.add(ex.name);
          }
        }
      }
      if (missingWeight > 0 || missingReps > 0) {
        setMissingWarning({
          missingWeight,
          missingReps,
          emptyExercises: [...emptyExercises].slice(0, 4),
        });
        setConfirmFinish(true);
        return;
      }
    }
    setMissingWarning(null);
    setFinishing(true);
    setFinishError(null);

    // Nada de guardados pendientes compitiendo con el cierre de la sesion.
    for (const timer of saveTimersRef.current.values()) window.clearTimeout(timer);
    saveTimersRef.current.clear();
    await Promise.allSettled([...saveChainsRef.current.values()]);

    const finalSets = setsRef.current;
    let sid = sessionId;
    try {
      // Si la sesión no se pudo crear antes (p. ej. sin conexión), se vuelve a
      // intentar al terminar. Además se re-sincronizan todas las series para
      // que ningún dato quede sin guardar.
      if (!sid) {
        if (!name || !plan || !day) {
          throw new Error("Faltan datos del plan para guardar el entreno.");
        }
        const created = await sessionsApi.startSession(name, plan.id, day.id, day.name);
        setSessionId(created.id);
        sid = created.id;
      }

      for (const [peId, arr] of Object.entries(finalSets)) {
        const pe = day?.exercises.find((e) => e.id === peId);
        if (!pe) continue;
        const ex = exerciseMap.get(pe.exercise_id);
        if (!ex) continue;
        for (let i = 0; i < arr.length; i++) {
          const s = arr[i];
          if (!s.reps && !s.weight && !s.completed) continue;
          await sessionsApi.upsertSetLog({
            session_id: sid,
            plan_exercise_id: peId,
            exercise_id: pe.exercise_id,
            exercise_name: ex.name,
            set_index: i,
            reps_done: s.reps ? Number(s.reps) : null,
            weight_kg: s.weight ? Number(s.weight) : null,
            completed: s.completed,
            existingId: s.logId,
          });
        }
      }

      await sessionsApi.completeSession(sid);
      dirtyKeysRef.current.clear();
      clearDraft();
      setSaveStatus("saved");
    } catch (err) {
      setFinishError(describeError(err));
      setFinishing(false);
      return;
    }

    // PRs: compara lo de hoy con el historial previo (lastLogs + progression).
    try {
      const found: PR[] = [];
      for (const pe of day?.exercises ?? []) {
        const ex = exerciseMap.get(pe.exercise_id);
        if (!ex) continue;
        const done = (finalSets[pe.id] ?? []).filter((s) => s.completed);
        if (done.length === 0) continue;
        const todayW = Math.max(...done.map((s) => Number(s.weight) || 0));
        const todayR = Math.max(...done.map((s) => Number(s.reps) || 0));
        const todayVol = done.reduce(
          (acc, s) => acc + (Number(s.weight) || 0) * (Number(s.reps) || 0),
          0
        );
        const prev = lastLogs.get(pe.exercise_id);
        const prevW = prev?.weight_kg ?? 0;
        const prevR = prev?.reps_done ?? 0;
        const hist = progression.get(pe.exercise_id) ?? [];
        const bestW = Math.max(prevW, ...hist.map((h) => h.maxWeight));
        const bestR = Math.max(prevR, ...hist.map((h) => h.maxReps));
        if (todayW > bestW && todayW > 0) {
          found.push({
            exercise_id: pe.exercise_id,
            exercise_name: ex.name,
            kind: "peso",
            detail: `${todayW} kg (antes ${bestW} kg)`,
          });
        } else if (todayR > bestR && todayW >= bestW && todayW > 0) {
          found.push({
            exercise_id: pe.exercise_id,
            exercise_name: ex.name,
            kind: "reps",
            detail: `${todayR} reps con ${todayW} kg`,
          });
        } else if (todayVol > 0 && bestW > 0 && todayW >= bestW && done.length >= 3) {
          // Volumen como mención suave solo si iguala peso con buen trabajo.
        }
      }
      setPrs(found.slice(0, 6));
    } catch {
      setPrs([]);
    }

    // Músculos trabajados hoy (de las series completadas) y los que llevas sin tocar esta semana
    const todayCounts: Record<string, number> = {};
    const detailMap = new Map<MuscleKey, Map<string, MuscleDetailItem>>();
    for (const pe of day?.exercises ?? []) {
      const anyCompleted = (finalSets[pe.id] ?? []).some((s) => s.completed);
      if (!anyCompleted) continue;
      const ex = exerciseMap.get(pe.exercise_id);
      if (!ex) continue;
      const ms = new Set<MuscleKey>();
      const t = muscleKeyForTarget(ex.target);
      if (t) ms.add(t);
      for (const sec of ex.secondary_muscles) {
        const k = muscleKeyForTarget(sec);
        if (k) ms.add(k);
      }
      for (const m of ms) {
        todayCounts[m] = 1;
        let map = detailMap.get(m);
        if (!map) {
          map = new Map();
          detailMap.set(m, map);
        }
        const cur = map.get(ex.id);
        if (cur) cur.sessions += 1;
        else map.set(ex.id, { id: ex.id, name: ex.name, sessions: 1 });
      }
    }
    const detail: Partial<Record<MuscleKey, MuscleDetailItem[]>> = {};
    for (const [m, map] of detailMap) {
      detail[m] = Array.from(map.values());
    }
    setFinishedCounts(todayCounts);
    setFinishedDetail(detail);

    if (name) {
      try {
        const weekMap = await sessionsApi.fetchExerciseIdsBySessionInRange(name, "week");
        const exById = new Map(exercises.map((e) => [e.id, e]));
        const weekCounts: Record<string, number> = {};
        for (const exIds of weekMap.values()) {
          const muscles = new Set<MuscleKey>();
          for (const eid of exIds) {
            const ex = exById.get(eid);
            if (!ex) continue;
            const t = muscleKeyForTarget(ex.target);
            if (t) muscles.add(t);
            for (const sec of ex.secondary_muscles) {
              const k = muscleKeyForTarget(sec);
              if (k) muscles.add(k);
            }
          }
          for (const m of muscles) weekCounts[m] = (weekCounts[m] ?? 0) + 1;
        }
        setFinishedUntrained(MUSCLE_KEYS.filter((k) => !((weekCounts[k] ?? 0) > 0)));
      } catch {
        setFinishedUntrained([]);
      }
    }

    setFinishing(false);
    setConfirmFinish(false);
    setFinished(true);
  }

  async function handleSubstitute(newExerciseId: string) {
    if (!substituting || !name) return;
    await plansApi.substituteExercise(
      substituting.id,
      substituting.exercise_id,
      newExerciseId,
      substituting.original_exercise_id
    );
    await refresh(name);
    setSubstituting(null);
  }

  const classKind = day ? classDayKindFromName(day.name) : null;
  const classMeta = classKind ? CLASS_DAY_META[classKind] : null;

  /**
   * Día de clase (YOGA/HYBRID): un solo toque registra la clase completa
   * con todo lo entrenado, sin subdivisiones.
   */
  async function handleFinishClass() {
    if (finishing || !name || !plan || !day || !classMeta) return;
    setFinishing(true);
    setFinishError(null);
    try {
      let sid = sessionId;
      if (!sid) {
        const created = await sessionsApi.startSession(
          name,
          plan.id,
          day.id,
          day.name,
          classMeta.sessionType
        );
        setSessionId(created.id);
        sid = created.id;
        sessionsApi.cleanupGhostSessions(name, created.id).catch(() => {});
      } else {
        await sessionsApi.updateSession(sid, {
          session_type: classMeta.sessionType,
          duration_minutes: classMeta.minutes,
        });
      }

      const pe = day.exercises[0];
      const exById = new Map(exercises.map((e) => [e.id, e]));
      let idx = 0;
      for (const repId of classMeta.repExerciseIds) {
        const ex = exById.get(repId);
        if (!ex) continue;
        await sessionsApi.upsertSetLog({
          session_id: sid,
          plan_exercise_id: pe ? pe.id : day.id,
          exercise_id: repId,
          exercise_name: ex.name,
          set_index: idx++,
          reps_done: null,
          weight_kg: null,
          completed: true,
        });
      }

      await sessionsApi.completeSession(sid);
      dirtyKeysRef.current.clear();
      clearDraft();
      setSaveStatus("saved");
    } catch (err) {
      setFinishError(describeError(err));
      setFinishing(false);
      return;
    }

    // Pantalla final: todo lo que ha trabajado la clase, de golpe.
    const todayCounts: Record<string, number> = {};
    const detailMap = new Map<MuscleKey, Map<string, MuscleDetailItem>>();
    const exById = new Map(exercises.map((e) => [e.id, e]));
    for (const repId of classMeta.repExerciseIds) {
      const ex = exById.get(repId);
      if (!ex) continue;
      const ms = new Set<MuscleKey>();
      const t = muscleKeyForTarget(ex.target);
      if (t) ms.add(t);
      for (const sec of ex.secondary_muscles) {
        const k = muscleKeyForTarget(sec);
        if (k) ms.add(k);
      }
      for (const m of ms) {
        todayCounts[m] = 1;
        let map = detailMap.get(m);
        if (!map) {
          map = new Map();
          detailMap.set(m, map);
        }
        if (!map.has(ex.id)) map.set(ex.id, { id: ex.id, name: ex.name, sessions: 1 });
      }
    }
    const detail: Partial<Record<MuscleKey, MuscleDetailItem[]>> = {};
    for (const [m, map] of detailMap) {
      detail[m] = Array.from(map.values());
    }
    setFinishedCounts(todayCounts);
    setFinishedDetail(detail);

    if (name) {
      try {
        const weekMap = await sessionsApi.fetchExerciseIdsBySessionInRange(name, "week");
        const weekCounts: Record<string, number> = {};
        for (const exIds of weekMap.values()) {
          const muscles = new Set<MuscleKey>();
          for (const eid of exIds) {
            const ex = exById.get(eid);
            if (!ex) continue;
            const t = muscleKeyForTarget(ex.target);
            if (t) muscles.add(t);
            for (const sec of ex.secondary_muscles) {
              const k = muscleKeyForTarget(sec);
              if (k) muscles.add(k);
            }
          }
          for (const m of muscles) weekCounts[m] = (weekCounts[m] ?? 0) + 1;
        }
        setFinishedUntrained(MUSCLE_KEYS.filter((k) => !((weekCounts[k] ?? 0) > 0)));
      } catch {
        setFinishedUntrained([]);
      }
    }

    setFinishing(false);
    setFinished(true);
  }

  if (!name || exLoading) return <LoadingScreen label="Preparando entreno..." />;
  if (!plan) {
    if (!plansLoaded && !plansError) return <LoadingScreen label="Preparando entreno..." />;
    return (
      <div className="game-bg min-h-screen flex items-center justify-center px-5 py-10">
        <div className="cozy-card p-6 max-w-md text-center">
          <p className="font-heading text-lg text-gray-800">Este enlace es de un plan antiguo</p>
          <p className="text-sm text-gray-500 mt-2">
            El plan ya no existe o cambió. Vuelve al inicio para seguir entrenando sin perder
            nada.
          </p>
          <div className="flex flex-col gap-2 mt-4">
            <Link to="/" className="game-btn py-3 font-semibold">
              Ir al inicio
            </Link>
            <button
              onClick={() => {
                if (name) void fetch(name);
              }}
              className="py-3 rounded-full border-2 border-wood-200 text-wood-700 font-heading"
            >
              Reintentar
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!day && recoveredDay) {
    // Enlace guardado con un id de dia viejo: llevamos al dia de hoy.
    return <Navigate to={`/entrenar/${plan.id}/${recoveredDay.id}`} replace />;
  }
  if (!day) {
    return (
      <div className="game-bg min-h-screen flex items-center justify-center px-5 py-10">
        <div className="cozy-card p-6 max-w-md text-center">
          <p className="font-heading text-lg text-gray-800">No encontré ese día</p>
          <p className="text-sm text-gray-500 mt-2">
            Puede que el plan haya cambiado. Elige el día de hoy en tu plan y seguimos.
          </p>
          <div className="flex flex-col gap-2 mt-4">
            <Link to={`/planes/${plan.id}`} className="game-btn py-3 font-semibold">
              Ver mi plan
            </Link>
            <Link
              to="/"
              className="py-3 rounded-full border-2 border-wood-200 text-wood-700 font-heading"
            >
              Ir al inicio
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const substituteSuggestions = substituting
    ? (() => {
        const current = exerciseMap.get(substituting.exercise_id);
        return current
          ? findSafeAlternatives(exercises, current, injuries, 10)
          : [];
      })()
    : [];

  const totalSets = Object.values(sets).reduce((acc, arr) => acc + arr.length, 0);
  const doneSets = Object.values(sets).reduce(
    (acc, arr) => acc + arr.filter((s) => s.completed).length,
    0
  );

  if (finished) {
    return (
      <div className="min-h-screen star-pattern flex flex-col items-center justify-center text-center gap-4 px-6 py-10 overflow-y-auto">
        <CheckCircle2 size={64} className="text-meadow-500" />
        <h1 className="font-heading text-2xl text-gray-800">{hypeMessage}</h1>
        <p className="text-gray-500">
          "{day.name}" · {SESSION_TYPE_INFO[sessionType].label} guardado. {finishNote}
        </p>

        {prs.length > 0 && (
          <div className="cozy-card p-4 w-full max-w-md border-2 border-amber-200">
            <h2 className="font-heading text-sm text-amber-700 mb-2">
              Nuevos récords
            </h2>
            <div className="flex flex-col gap-1.5 text-left">
              {prs.map((pr) => (
                <p key={pr.exercise_id} className="text-xs text-gray-700 capitalize">
                  <span className="font-heading text-amber-600">PR {pr.kind} · </span>
                  {pr.exercise_name}: {pr.detail}
                </p>
              ))}
            </div>
          </div>
        )}

        {finishedCounts && (
          <div className="cozy-card p-4 w-full max-w-md">
            <h2 className="font-heading text-sm text-gray-700 mb-2">
              Qué has trabajado hoy 💪
            </h2>
            <MuscleMap
              counts={finishedCounts}
              periodLabel="Sesiones"
              summaryLabel="hoy"
              untrainedLabel="sin tocar esta semana"
              untrained={finishedUntrained}
              muscleDetail={finishedDetail}
              catalog={exercises}
              injuries={injuries}
              onViewExercise={(id) => {
                const ex = exercises.find((e) => e.id === id);
                if (ex) setDetailExercise(ex);
              }}
            />
          </div>
        )}

        <div className="flex flex-col gap-2 w-full max-w-xs mt-1">
          <Link to="/progreso" className="game-btn py-3 font-semibold flex items-center justify-center gap-2">
            <TrendingUp size={18} /> Ver progreso
          </Link>
          <button
            onClick={() => navigate(`/planes/${plan.id}`)}
            className="py-3 rounded-full border-2 border-wood-200 text-wood-700 font-heading"
          >
            Volver al plan
          </button>
        </div>

        <ExerciseDetailModal
          exercise={detailExercise}
          open={!!detailExercise}
          onClose={() => setDetailExercise(null)}
          exercises={exercises}
          injuries={injuries}
        />
      </div>
    );
  }

  // Día de clase: solo se ve YOGA/HYBRID y un botón para completarla entera.
  if (classKind && classMeta && day) {
    const preview = previewCountsForDay(day.name, [], exerciseMap);
    return (
      <div className="game-bg min-h-screen max-w-3xl mx-auto px-4 pt-4 pb-10 flex flex-col gap-4">
        <button
          onClick={() => navigate(`/planes/${plan?.id}`)}
          className="flex items-center gap-1 text-sm text-gray-500 font-heading self-start"
        >
          <X size={16} /> Volver al plan
        </button>

        <div className="cozy-card p-6 text-center">
          <p className="text-xs font-heading uppercase tracking-widest text-gray-400">
            {day.name}
          </p>
          <h1 className="font-heading text-4xl text-gray-800 mt-2 tracking-wide">
            {classMeta.classLabel}
          </h1>
          <p className="text-sm text-gray-500 mt-2">{classMeta.description}</p>
          <span
            className={`inline-block mt-3 chip border-transparent ${SESSION_TYPE_INFO[classMeta.sessionType].chipClass}`}
          >
            Clase {classMeta.durationLabel}
          </span>
        </div>

        {Object.keys(preview).length > 0 && (
          <div className="cozy-card p-4">
            <h2 className="font-heading text-sm text-gray-700 mb-2">
              Al completarla se registra todo esto 💪
            </h2>
            <MuscleMap
              counts={preview}
              periodLabel="Ejercicios"
              summaryLabel="en esta clase"
              untrained={[]}
            />
          </div>
        )}

        {sessionError && !sessionId && (
          <div className="cozy-card p-4 border-2 border-pinky-200">
            <p className="text-sm font-heading text-pinky-600">
              Sin conexión: la clase se guardará al pulsar completar si hay red.
            </p>
          </div>
        )}
        {finishError && (
          <div className="cozy-card p-4 border-2 border-pinky-200">
            <p className="text-sm font-heading text-pinky-600">No se ha guardado la clase.</p>
            <p className="text-xs text-gray-500 mt-1 break-words">{finishError}</p>
          </div>
        )}

        <button
          onClick={handleFinishClass}
          disabled={finishing}
          className="game-btn py-4 font-semibold text-lg mb-4 disabled:opacity-60"
        >
          {finishing ? "Guardando..." : `Completar clase ${classMeta.durationLabel}`}
        </button>
      </div>
    );
  }

  return (
    <div className="game-bg min-h-screen max-w-3xl mx-auto px-4 pt-4 pb-10 flex flex-col gap-4">
      <button
        onClick={() => {
          flushAllSaves();
          navigate(`/planes/${plan.id}`);
        }}
        className="flex items-center gap-1 text-sm text-gray-500 font-heading self-start"
      >
        <X size={16} /> Salir
      </button>

      <div className="cozy-card p-4 sticky top-4 z-20">
        <div className="flex items-center justify-between gap-3">
          <p className="font-heading text-lg text-gray-800">{day.name}</p>
          <button
            onClick={() => setAssistantOpen(true)}
            className="flex items-center gap-1.5 shrink-0 px-3 py-1.5 rounded-full bg-psychic-50 border border-psychic-200 text-psychic-600 text-xs font-heading hover:bg-psychic-100 active:scale-95 transition"
            title="Cuéntale al asistente qué te duele y adapta el entreno"
          >
            <Bot size={14} /> ¿Te duele algo?
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5 mt-2">
          {SESSION_TYPES.map((t) => (
            <button
              key={t}
              onClick={() => setSessionType(t)}
              className={`chip border shrink-0 ${
                sessionType === t
                  ? `${SESSION_TYPE_INFO[t].chipClass} border-transparent`
                  : "bg-white text-gray-400 border-wood-200"
              }`}
            >
              {SESSION_TYPE_INFO[t].label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 mt-2">
          <div className="progress-bar-game flex-1">
            <div style={{ width: `${totalSets ? (doneSets / totalSets) * 100 : 0}%` }} />
          </div>
          <span className="text-xs font-heading text-meadow-600 shrink-0">
            {doneSets}/{totalSets} series
          </span>
        </div>
        {saveStatus !== "idle" && (
          <p
            className={`text-[11px] mt-1.5 font-heading ${
              saveStatus === "local" ? "text-amber-600" : "text-meadow-600"
            }`}
          >
            {saveStatus === "saving"
              ? "Guardando..."
              : saveStatus === "local"
                ? "Guardado en el móvil · se sincroniza al recuperar conexión"
                : "Guardado ✓"}
          </p>
        )}
      </div>

      {resumedSession && (
        <div className="cozy-card p-3 border-2 border-psychic-200 flex items-center gap-2.5">
          <RotateCcw size={16} className="text-psychic-600 shrink-0" />
          <p className="text-xs text-psychic-700">
            He recuperado tu entreno a medias: tus series y pesos siguen aquí. Sigue donde lo
            dejaste.
          </p>
        </div>
      )}

      {draftRestored && !resumedSession && (
        <div className="cozy-card p-3 border-2 border-meadow-200 flex items-center gap-2.5">
          <Check size={16} className="text-meadow-600 shrink-0" />
          <p className="text-xs text-meadow-700">
            He recuperado lo que estabas escribiendo. Puedes seguir exactamente donde lo dejaste.
          </p>
        </div>
      )}

      {sessionError && !sessionId && (
        <div className="cozy-card p-4 border-2 border-pinky-200">
          <p className="text-sm font-heading text-pinky-600">
            No se ha podido registrar este entreno en la nube todavía.
          </p>
          <p className="text-xs text-gray-500 mt-1 break-words">{sessionError}</p>
          <p className="text-xs text-gray-400 mt-1">
            Comprueba tu conexión. Podrás reintentarlo al terminar; las series que vayas
            marcando se guardarán igualmente.
          </p>
          <button
            onClick={() => void createSession()}
            className="btn-kawaii px-4 py-2 text-sm font-semibold mt-3"
          >
            Reintentar conexión
          </button>
        </div>
      )}

      {day.exercises.map((pe) => {
        const ex = exerciseMap.get(pe.exercise_id);
        if (!ex) return null;
        const exSets = sets[pe.id] ?? [];
        const showRest = activeRest?.peId === pe.id;
        const usesWeight = exerciseUsesWeight(pe.reps, ex.equipment);
        const last = lastLogs.get(pe.exercise_id);
        const recent = progression.get(pe.exercise_id) ?? [];
        const stalled = isStalled(recent);
        const suggestion = usesWeight
          ? suggestNext(
              last?.weight_kg ?? null,
              last?.reps_done ?? null,
              pe.reps,
              ex.body_part
            )
          : null;
        const recommendedWeight = usesWeight
          ? last?.weight_kg
            ? `${last.weight_kg} kg`
            : "Sin historial"
          : ex.equipment === "body weight"
            ? "Peso corporal"
            : "—";
        const instructionPreview =
          ex.steps_es[0] ?? ex.instructions_es.slice(0, 140) + (ex.instructions_es.length > 140 ? "…" : "");

        return (
          <div key={pe.id} className="cozy-card p-4">
            <div className="flex items-start gap-3 mb-3">
              <button
                type="button"
                onClick={() => setDetailExercise(ex)}
                className="relative shrink-0 rounded-xl overflow-hidden border-2 border-wood-100 active:scale-[0.97] transition"
                aria-label="Ver ejercicio en movimiento"
              >
                <img
                  src={`${import.meta.env.BASE_URL}${ex.image ?? ""}`}
                  alt={ex.name}
                  loading="lazy"
                  className="w-20 h-20 object-cover bg-meadow-50"
                />
                {ex.gif && (
                  <span className="absolute inset-0 flex flex-col items-center justify-center bg-black/35 text-white gap-0.5">
                    <Play size={18} fill="white" />
                    <span className="text-[9px] font-heading">Ver GIF</span>
                  </span>
                )}
              </button>
              <div className="flex-1 min-w-0">
        <p className="font-heading text-gray-800 capitalize">{ex.name}</p>
        {injuries.length > 0 && unsafeReasonsFor(ex, injuries).length > 0 && (
          <p className="flex items-center gap-1 text-[10px] font-heading text-pinky-600 mt-1">
            <AlertTriangle size={11} /> Carga tu {unsafeEquipmentHint(injuries)} · mejor sustitúyelo
          </p>
        )}
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 mt-2 text-[11px]">
                  <p className="text-gray-500">
                    <span className="text-gray-400">Series:</span> {pe.sets} x {pe.reps}
                  </p>
                  <p className="text-gray-500">
                    <span className="text-gray-400">Descanso:</span> {pe.rest_seconds}s
                  </p>
                  <p className="text-gray-500">
                    <span className="text-gray-400">Peso rec.:</span>{" "}
                    <span className="font-heading text-meadow-700">{recommendedWeight}</span>
                  </p>
                  <p className="text-gray-500 capitalize truncate">
                    <span className="text-gray-400">Zona:</span> {bodyPartLabel(ex.body_part)}
                  </p>
                </div>
                {ex.secondary_muscles.length > 0 && (
                  <p className="text-[10px] text-gray-400 capitalize truncate mt-1">
                    También: {ex.secondary_muscles.slice(0, 4).join(", ")}
                    {ex.secondary_muscles.length > 4 ? "…" : ""}
                  </p>
                )}
                {pe.notes && <p className="text-[11px] text-psychic-600 mt-1.5">{pe.notes}</p>}
                {suggestion && last?.weight_kg != null && (
                  <div className="mt-2 flex items-center gap-2 flex-wrap">
                    <p className="text-[11px] text-gray-600">
                      <span className="text-gray-400">Hoy:</span>{" "}
                      <span className="font-heading text-gray-800">{suggestion.label}</span>
                    </p>
                    {stalled && (
                      <span className="chip bg-amber-100 text-amber-700 border border-amber-200">
                        Estancado 3 sesiones
                      </span>
                    )}
                    {suggestion.weight != null && (
                      <button
                        onClick={() => fillWithSuggestion(pe.id, suggestion.weight, pe.reps)}
                        className="text-[11px] font-heading px-2.5 py-1 rounded-full bg-meadow-100 border border-meadow-200 text-meadow-700 active:scale-95 transition"
                      >
                        Rellenar {suggestion.weight} kg
                      </button>
                    )}
                  </div>
                )}
                {stalled && (!suggestion || last?.weight_kg == null) && (
                  <p className="mt-2 text-[11px] font-heading text-amber-600">
                    Llevas 3 sesiones clavado: prueba +1 rep o cambia variante
                  </p>
                )}
              </div>
              <button
                onClick={() => setSubstituting(pe)}
                className="p-2 rounded-xl bg-sky-50 border border-sky-200 text-sky-600 shrink-0"
                title="Sustituir ejercicio"
              >
                <Repeat size={16} />
              </button>
            </div>

            {instructionPreview && (
              <button
                type="button"
                onClick={() => setDetailExercise(ex)}
                className="w-full text-left mb-3 p-3 rounded-xl bg-wood-50/80 border border-wood-100 active:scale-[0.99] transition"
              >
                <p className="text-[10px] font-heading uppercase tracking-wide text-gray-400 mb-1">
                  Como se hace · pulsa para ver completo
                </p>
                <p className="text-xs text-gray-600 leading-relaxed line-clamp-2">{instructionPreview}</p>
              </button>
            )}

            <div className="flex flex-col gap-2">
              {exSets.map((s, idx) => (
                <div
                  key={idx}
                  className={`flex items-center gap-2 rounded-xl p-2 border-2 ${
                    s.completed ? "bg-meadow-50 border-meadow-200" : "bg-white border-wood-100"
                  }`}
                >
                  <button
                    onClick={() => toggleSet(pe.id, idx, pe.exercise_id, ex.name, pe.rest_seconds)}
                    className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition border-2 ${
                      s.completed
                        ? "bg-meadow-500 border-meadow-600 text-white"
                        : "bg-wood-50 border-wood-200 text-transparent"
                    }`}
                  >
                    <Check size={16} />
                  </button>
                  <span className="text-xs font-heading text-gray-500 w-12 shrink-0">S{idx + 1}</span>
                  <div className={`flex-1 flex gap-1.5 ${usesWeight ? "" : "justify-center"}`}>
                    <div className={usesWeight ? "flex-1" : "flex-[2]"}>
                      <label className="text-[10px] text-gray-400 block">Reps</label>
                      <input
                        value={s.reps}
                        onChange={(e) => updateField(pe.id, idx, "reps", e.target.value)}
                        onBlur={() => saveFieldOnBlur(pe.id, idx, pe.exercise_id, ex.name)}
                        placeholder={pe.reps}
                        inputMode="numeric"
                        className="w-full rounded-lg border border-wood-200 px-2 py-1.5 text-sm text-center outline-none focus:border-meadow-400 bg-white"
                      />
                    </div>
                    {usesWeight && (
                      <div className="flex-1">
                        <label className="text-[10px] text-gray-400 block">Kg</label>
                        <input
                          value={s.weight}
                          onChange={(e) => updateField(pe.id, idx, "weight", e.target.value)}
                          onBlur={() => saveFieldOnBlur(pe.id, idx, pe.exercise_id, ex.name)}
                          placeholder={last?.weight_kg ? String(last.weight_kg) : "0"}
                          inputMode="decimal"
                          className="w-full rounded-lg border border-wood-200 px-2 py-1.5 text-sm text-center outline-none focus:border-meadow-400 bg-white"
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <button
              onClick={() => addSet(pe.id)}
              className="mt-2 flex items-center justify-center gap-1 w-full py-2 rounded-xl border-2 border-dashed border-wood-200 text-wood-600 text-xs font-heading"
            >
              <Plus size={14} /> Anadir serie extra
            </button>

            {showRest && activeRest && (
              <RestTimer
                seconds={activeRest.seconds}
                autoStart
                onComplete={() => setActiveRest(null)}
              />
            )}
          </div>
        );
      })}

      {missingWarning && (
        <div className="cozy-card p-4 border-2 border-amber-200">
          <p className="text-sm font-heading text-amber-700">
            Tienes {missingWarning.missingWeight > 0 ? `${missingWarning.missingWeight} series sin peso` : ""}
            {missingWarning.missingWeight > 0 && missingWarning.missingReps > 0 ? " y " : ""}
            {missingWarning.missingReps > 0 ? `${missingWarning.missingReps} sin reps` : ""}.
          </p>
          {missingWarning.emptyExercises.length > 0 && (
            <p className="text-xs text-gray-500 mt-1 capitalize">
              Revisa: {missingWarning.emptyExercises.join(", ")}
            </p>
          )}
          <div className="flex gap-2 mt-3">
            <button
              onClick={() => {
                setMissingWarning(null);
                setConfirmFinish(false);
              }}
              className="flex-1 py-2 rounded-full border-2 border-wood-200 text-wood-700 text-sm font-heading"
            >
              Revisar
            </button>
            <button
              onClick={handleFinish}
              className="flex-1 py-2 rounded-full bg-amber-500 text-white text-sm font-heading"
            >
              Terminar igual
            </button>
          </div>
        </div>
      )}
      {finishError && (
        <div className="cozy-card p-4 border-2 border-pinky-200">
          <p className="text-sm font-heading text-pinky-600">No se ha guardado el entreno.</p>
          <p className="text-xs text-gray-500 mt-1 break-words">{finishError}</p>
          <p className="text-xs text-gray-400 mt-1">
            Revisa tu conexión y pulsa de nuevo en "Terminar entreno": se reintentará
            guardar la sesión y todas las series.
          </p>
        </div>
      )}
      <button
        onClick={handleFinish}
        disabled={finishing}
        className="game-btn py-4 font-semibold text-lg mb-4 disabled:opacity-60"
      >
        {finishing ? "Guardando..." : confirmFinish ? "Confirmar y terminar" : "Terminar entreno"}
      </button>

      <ExercisePickerModal
        open={!!substituting}
        onClose={() => setSubstituting(null)}
        exercises={exercises}
        onPick={(ex) => handleSubstitute(ex.id)}
        title="Sustituir por..."
        suggested={substituteSuggestions}
        injuries={injuries}
      />

      <ExerciseDetailModal
        exercise={detailExercise}
        open={!!detailExercise}
        onClose={() => setDetailExercise(null)}
        exercises={exercises}
        injuries={injuries}
      />

      <PainAssistantModal
        open={assistantOpen}
        onClose={() => setAssistantOpen(false)}
        dayName={day.name}
        exercises={exercises}
        dayExercises={day.exercises}
        injuries={injuries}
      />
    </div>
  );
}
