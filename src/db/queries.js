import { DAY_NAMES, MUSCLE_GROUPS } from './database.js';
import { kgToLbs, lbsToKg, round2 } from '../js/units.js';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PHOTO_DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_PHOTO_DATA_LEN = 3_000_000;

export function assertIsoDate(value, label = 'date') {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    throw new Error(`Invalid ${label}: expected YYYY-MM-DD`);
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Invalid calendar ${label}: ${value}`);
  }
  return value;
}

export function assertMonthKey(value) {
  if (typeof value !== 'string' || !MONTH_KEY_RE.test(value)) {
    throw new Error('Invalid month: expected YYYY-MM');
  }
  return value;
}

export function toStorageKg(value, unit = 'kg') {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error('Weight must be a non-negative number');
  }
  if (unit === 'lbs') return lbsToKg(num);
  if (unit !== 'kg') throw new Error('Unit must be "kg" or "lbs"');
  return round2(num);
}

export function validatePhotoDataUrl(raw) {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new Error('Invalid photo payload');
  if (raw.length > MAX_PHOTO_DATA_LEN) {
    throw new Error('Photo is too large after compression (max ~2.2 MB)');
  }
  if (!PHOTO_DATA_URL_RE.test(raw)) {
    throw new Error('Photo must be a JPEG, PNG, or WebP image');
  }
  return raw;
}

export function dayOfWeekFromIso(dateStr) {
  const [y, m, d] = assertIsoDate(dateStr, 'date').split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function getMondaySundayRange(dateStr) {
  const [y, m, d] = assertIsoDate(dateStr, 'date').split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  const diffToMonday = dow === 0 ? -6 : 1 - dow;
  const mon = new Date(Date.UTC(y, m - 1, d + diffToMonday));
  const sun = new Date(Date.UTC(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate() + 6));
  const fmt = (obj) =>
    `${obj.getUTCFullYear()}-${String(obj.getUTCMonth() + 1).padStart(2, '0')}-${String(obj.getUTCDate()).padStart(2, '0')}`;
  return { week_start: fmt(mon), week_end: fmt(sun) };
}

/**
 * Pure helper determining whether a logged working set beat its matching PREV set.
 * Beat rule: higher weight OR (same weight & more reps) OR higher set volume (weight * reps).
 */
export function didBeatPrev(loggedSet, prevSet) {
  if (!loggedSet || !prevSet || loggedSet.is_warmup) return false;
  const lw = Number(loggedSet.weight_kg);
  const lr = Number(loggedSet.reps);
  const pw = Number(prevSet.weight_kg);
  const pr = Number(prevSet.reps);
  if (!Number.isFinite(lw) || !Number.isFinite(lr) || !Number.isFinite(pw) || !Number.isFinite(pr)) {
    return false;
  }
  if (lw > pw) return true;
  if (lw === pw && lr > pr) return true;
  if (lw * lr > pw * pr) return true;
  return false;
}

/* ---------- Sync Metadata Helpers ---------- */

export async function getSyncMeta(db) {
  const rows = await db.sync_meta.toArray();
  const map = {
    pending_changes: false,
    last_sync_at: null,
    last_sync_status: 'idle',
    last_sync_error: null,
  };
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return map;
}

export async function setSyncMeta(db, patch = {}) {
  const entries = Object.entries(patch).map(([key, value]) => ({ key, value }));
  if (entries.length) {
    await db.sync_meta.bulkPut(entries);
  }
  return getSyncMeta(db);
}

let onDirtyCallback = null;
export function setOnDirtyListener(fn) {
  onDirtyCallback = typeof fn === 'function' ? fn : null;
}

export async function markSyncDirty(db) {
  await db.sync_meta.bulkPut([
    { key: 'pending_changes', value: true },
    { key: 'last_sync_status', value: 'pending' },
  ]);
  if (onDirtyCallback) {
    try { onDirtyCallback(); } catch { /* ignore UI hook errors */ }
  }
}

/* ---------- Settings ---------- */

export async function getSettings(db) {
  const unitRow = await db.settings.get('weight_unit');
  return {
    weight_unit: unitRow?.value === 'lbs' ? 'lbs' : 'kg',
  };
}

export async function updateSettings(db, patch = {}) {
  if (patch.weight_unit !== undefined) {
    if (patch.weight_unit !== 'kg' && patch.weight_unit !== 'lbs') {
      throw new Error('weight_unit must be "kg" or "lbs"');
    }
    await db.settings.put({ key: 'weight_unit', value: patch.weight_unit });
    await markSyncDirty(db);
  }
  return getSettings(db);
}

/* ---------- Exercises ---------- */

export async function listExercises(db, { q = '', muscle_group = '' } = {}) {
  const [exercises, sets, sessions] = await Promise.all([
    db.exercises.toArray(),
    db.workout_sets.toArray(),
    db.workout_sessions.toArray(),
  ]);
  const sessionDateById = new Map(sessions.map((s) => [s.id, s.workout_date]));

  const statsMap = new Map();
  for (const s of sets) {
    const dt = sessionDateById.get(s.session_id) || '';
    let st = statsMap.get(s.exercise_id);
    if (!st) {
      st = { total_sets: 0, last_date: null, pr_weight_kg: null };
      statsMap.set(s.exercise_id, st);
    }
    st.total_sets += 1;
    if (dt && (!st.last_date || dt > st.last_date)) st.last_date = dt;
    if (!s.is_warmup && (st.pr_weight_kg === null || s.weight_kg > st.pr_weight_kg)) {
      st.pr_weight_kg = s.weight_kg;
    }
  }

  const needle = q.trim().toLowerCase();
  return exercises
    .filter((e) => {
      if (needle && !e.name.toLowerCase().includes(needle)) return false;
      if (muscle_group && muscle_group !== 'All' && e.muscle_group !== muscle_group) return false;
      return true;
    })
    .map((e) => {
      const st = statsMap.get(e.id) || { total_sets: 0, last_date: null, pr_weight_kg: null };
      return {
        id: e.id,
        name: e.name,
        muscle_group: e.muscle_group,
        equipment: e.equipment,
        notes: e.notes || '',
        created_at: e.created_at,
        total_sets: st.total_sets,
        last_date: st.last_date,
        pr_weight_kg: st.pr_weight_kg,
      };
    })
    .sort((a, b) => a.muscle_group.localeCompare(b.muscle_group) || a.name.localeCompare(b.name));
}

export async function createExercise(db, { name, muscle_group, equipment = 'Other', notes = '' }) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName) throw new Error('Exercise name is required');
  if (cleanName.length > 80) throw new Error('Exercise name is too long');

  const nameLower = cleanName.toLowerCase();
  const exists = await db.exercises.where('nameLower').equals(nameLower).first();
  if (exists) throw new Error(`Exercise "${cleanName}" already exists`);

  const record = {
    name: cleanName,
    nameLower,
    muscle_group: MUSCLE_GROUPS.includes(String(muscle_group || '').trim())
      ? String(muscle_group).trim()
      : 'Other',
    equipment: String(equipment || 'Other').trim().slice(0, 40) || 'Other',
    notes: String(notes || '').trim().slice(0, 500),
    created_at: new Date().toISOString(),
  };

  const id = await db.exercises.add(record);
  await markSyncDirty(db);
  return { ...record, id };
}

export async function updateExercise(db, id, patch = {}) {
  const existing = await db.exercises.get(id);
  if (!existing) throw new Error('Exercise not found');

  const name = patch.name !== undefined ? String(patch.name).trim() : existing.name;
  if (!name) throw new Error('Exercise name is required');
  const nameLower = name.toLowerCase();
  if (nameLower !== existing.nameLower) {
    const dup = await db.exercises.where('nameLower').equals(nameLower).first();
    if (dup) throw new Error(`Exercise "${name}" already exists`);
  }

  const updated = {
    ...existing,
    name,
    nameLower,
    muscle_group: patch.muscle_group !== undefined && MUSCLE_GROUPS.includes(String(patch.muscle_group).trim())
      ? String(patch.muscle_group).trim()
      : existing.muscle_group,
    equipment: patch.equipment !== undefined
      ? String(patch.equipment).trim().slice(0, 40) || 'Other'
      : existing.equipment,
    notes: patch.notes !== undefined
      ? String(patch.notes).trim().slice(0, 500)
      : existing.notes,
  };

  await db.exercises.put(updated);
  await markSyncDirty(db);
  return updated;
}

export async function deleteExercise(db, id) {
  const existing = await db.exercises.get(id);
  if (!existing) throw new Error('Exercise not found');

  const setCount = await db.workout_sets.where('exercise_id').equals(id).count();
  if (setCount > 0) {
    throw new Error(`Cannot delete "${existing.name}" because it has ${setCount} logged set(s).`);
  }
  const routineCount = await db.routine_exercises.where('exercise_id').equals(id).count();
  if (routineCount > 0) {
    throw new Error(`Cannot delete "${existing.name}" because it is used in ${routineCount} routine(s). Remove it from your routines first.`);
  }

  await db.exercises.delete(id);
  await markSyncDirty(db);
  return { deleted: true, id };
}

/* ---------- Routines & Weekly Schedule ---------- */

async function hydrateRoutine(db, routine, exMap, scheduleRows) {
  const rels = (await db.routine_exercises.where('routine_id').equals(routine.id).toArray())
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

  const exercises = rels
    .map((re) => {
      const ex = exMap.get(re.exercise_id);
      if (!ex) return null;
      return {
        id: re.id,
        exercise_id: re.exercise_id,
        sort_order: re.sort_order,
        target_sets: re.target_sets,
        exercise_name: ex.name,
        muscle_group: ex.muscle_group,
        equipment: ex.equipment,
      };
    })
    .filter(Boolean);

  const assigned_days = scheduleRows
    .filter((s) => s.routine_id === routine.id)
    .map((s) => s.day_of_week)
    .sort((a, b) => a - b);

  return {
    id: routine.id,
    name: routine.name,
    notes: routine.notes || '',
    created_at: routine.created_at,
    updated_at: routine.updated_at,
    exercise_count: exercises.length,
    total_target_sets: exercises.reduce((sum, ex) => sum + ex.target_sets, 0),
    assigned_days,
    exercises,
  };
}

export async function listRoutines(db) {
  const [routines, exercises, scheduleRows] = await Promise.all([
    db.routines.toArray(),
    db.exercises.toArray(),
    db.weekly_schedule.toArray(),
  ]);
  const exMap = new Map(exercises.map((e) => [e.id, e]));
  const hydrated = await Promise.all(routines.map((r) => hydrateRoutine(db, r, exMap, scheduleRows)));
  return hydrated.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getRoutine(db, id) {
  const routine = await db.routines.get(id);
  if (!routine) throw new Error('Routine not found');
  const [exercises, scheduleRows] = await Promise.all([
    db.exercises.toArray(),
    db.weekly_schedule.toArray(),
  ]);
  const exMap = new Map(exercises.map((e) => [e.id, e]));
  return hydrateRoutine(db, routine, exMap, scheduleRows);
}

async function replaceRoutineExercisesInternal(db, routineId, items) {
  if (!Array.isArray(items)) throw new Error('exercises must be an array');
  const seen = new Set();
  const rows = [];

  for (const item of items) {
    const exId = Number.parseInt(item?.exercise_id, 10);
    if (!Number.isFinite(exId) || exId <= 0 || seen.has(exId)) continue;
    if (!(await db.exercises.get(exId))) {
      throw new Error(`Exercise #${exId} not found`);
    }
    seen.add(exId);
    const rawSets = item.target_sets !== undefined ? Number.parseInt(item.target_sets, 10) : 3;
    const target_sets = Number.isFinite(rawSets) ? Math.min(20, Math.max(1, rawSets)) : 3;
    rows.push({
      routine_id: routineId,
      exercise_id: exId,
      sort_order: rows.length,
      target_sets,
    });
  }

  await db.routine_exercises.where('routine_id').equals(routineId).delete();
  if (rows.length) {
    await db.routine_exercises.bulkAdd(rows);
  }
  await db.routines.update(routineId, { updated_at: new Date().toISOString() });
}

export async function createRoutine(db, payload = {}) {
  const cleanName = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!cleanName) throw new Error('Routine name is required');
  if (cleanName.length > 80) throw new Error('Routine name is too long');

  const nameLower = cleanName.toLowerCase();
  if (await db.routines.where('nameLower').equals(nameLower).first()) {
    throw new Error(`Routine "${cleanName}" already exists`);
  }

  const now = new Date().toISOString();
  const routineId = await db.transaction('rw', db.routines, db.routine_exercises, db.exercises, async () => {
    const id = await db.routines.add({
      name: cleanName,
      nameLower,
      notes: String(payload.notes || '').trim().slice(0, 500),
      created_at: now,
      updated_at: now,
    });
    if (Array.isArray(payload.exercises) && payload.exercises.length) {
      await replaceRoutineExercisesInternal(db, id, payload.exercises);
    }
    return id;
  });

  await markSyncDirty(db);
  return getRoutine(db, routineId);
}

export async function updateRoutine(db, id, patch = {}) {
  const existing = await db.routines.get(id);
  if (!existing) throw new Error('Routine not found');

  const name = patch.name !== undefined ? String(patch.name).trim() : existing.name;
  if (!name) throw new Error('Routine name is required');
  const nameLower = name.toLowerCase();
  if (nameLower !== existing.nameLower) {
    const dup = await db.routines.where('nameLower').equals(nameLower).first();
    if (dup) throw new Error(`Routine "${name}" already exists`);
  }

  await db.routines.put({
    ...existing,
    name,
    nameLower,
    notes: patch.notes !== undefined ? String(patch.notes).trim().slice(0, 500) : existing.notes,
    updated_at: new Date().toISOString(),
  });
  await markSyncDirty(db);
  return getRoutine(db, id);
}

export async function replaceRoutineExercises(db, routineId, items) {
  const existing = await db.routines.get(routineId);
  if (!existing) throw new Error('Routine not found');
  await db.transaction('rw', db.routines, db.routine_exercises, db.exercises, async () => {
    await replaceRoutineExercisesInternal(db, routineId, items);
  });
  await markSyncDirty(db);
  return getRoutine(db, routineId);
}

export async function deleteRoutine(db, id) {
  const existing = await db.routines.get(id);
  if (!existing) throw new Error('Routine not found');

  await db.transaction('rw', db.routines, db.routine_exercises, db.weekly_schedule, db.workout_sessions, async () => {
    await db.routine_exercises.where('routine_id').equals(id).delete();
    const schedRows = await db.weekly_schedule.where('routine_id').equals(id).toArray();
    for (const s of schedRows) {
      await db.weekly_schedule.put({ ...s, routine_id: null });
    }
    const sessions = await db.workout_sessions.where('routine_id').equals(id).toArray();
    for (const sess of sessions) {
      await db.workout_sessions.update(sess.id, { routine_id: null });
    }
    await db.routines.delete(id);
  });

  await markSyncDirty(db);
  return { deleted: true, id };
}

export async function getWeeklySchedule(db) {
  const [rows, routines] = await Promise.all([
    db.weekly_schedule.toArray(),
    db.routines.toArray(),
  ]);
  const byDay = new Map(rows.map((r) => [r.day_of_week, r]));
  const rMap = new Map(routines.map((r) => [r.id, r]));
  const displayOrder = [1, 2, 3, 4, 5, 6, 0];

  return displayOrder.map((day) => {
    const row = byDay.get(day);
    const routine = row?.routine_id ? rMap.get(row.routine_id) : null;
    return {
      day_of_week: day,
      day_name: DAY_NAMES[day],
      routine_id: routine ? routine.id : null,
      routine_name: routine ? routine.name : null,
    };
  });
}

export async function getScheduledRoutineForDate(db, dateStr) {
  const dow = dayOfWeekFromIso(dateStr);
  const row = await db.weekly_schedule.get(dow);
  if (!row?.routine_id) return null;
  const r = await db.routines.get(row.routine_id);
  return r ? { id: r.id, name: r.name } : null;
}

export async function updateWeeklySchedule(db, assignments = []) {
  if (!Array.isArray(assignments)) {
    throw new Error('schedule must be an array of { day_of_week, routine_id }');
  }
  await db.transaction('rw', db.weekly_schedule, db.routines, async () => {
    for (const item of assignments) {
      const dow = Number.parseInt(item?.day_of_week, 10);
      if (!Number.isFinite(dow) || dow < 0 || dow > 6) {
        throw new Error('day_of_week must be between 0 (Sunday) and 6 (Saturday)');
      }
      let routineId = null;
      if (item.routine_id !== null && item.routine_id !== undefined && item.routine_id !== '') {
        routineId = Number.parseInt(item.routine_id, 10);
        if (!Number.isFinite(routineId) || !(await db.routines.get(routineId))) {
          throw new Error(`Invalid routine for ${DAY_NAMES[dow]}`);
        }
      }
      await db.weekly_schedule.put({ day_of_week: dow, routine_id: routineId });
    }
  });
  await markSyncDirty(db);
  return getWeeklySchedule(db);
}

/* ---------- Strict PREV Targets (Strictly Excluding Today!) ---------- */

/**
 * Returns the working sets from the most recent session STRICTLY BEFORE `beforeDate`
 * (`workout_date < beforeDate`). Never includes sets from `beforeDate` itself.
 */
export async function getLastSetsByExerciseMap(db, exerciseIds, beforeDate) {
  const map = new Map();
  if (!exerciseIds.length) return map;
  const targetDate = assertIsoDate(beforeDate, 'beforeDate');

  const priorSessions = (await db.workout_sessions.where('workout_date').below(targetDate).toArray())
    .sort((a, b) => b.workout_date.localeCompare(a.workout_date) || b.id - a.id);

  if (!priorSessions.length) return map;

  const sessionMap = new Map(priorSessions.map((s) => [s.id, s]));
  const wantedIds = new Set(exerciseIds);

  const allSets = await db.workout_sets.toArray();
  const setsByExAndDate = new Map();

  for (const s of allSets) {
    if (s.is_warmup || !wantedIds.has(s.exercise_id)) continue;
    const sess = sessionMap.get(s.session_id);
    if (!sess) continue; // strictly excluded because session is >= targetDate
    const exId = s.exercise_id;
    let dateBucket = setsByExAndDate.get(exId);
    if (!dateBucket) {
      dateBucket = { latestDate: sess.workout_date, sets: [s] };
      setsByExAndDate.set(exId, dateBucket);
    } else if (sess.workout_date > dateBucket.latestDate) {
      dateBucket.latestDate = sess.workout_date;
      dateBucket.sets = [s];
    } else if (sess.workout_date === dateBucket.latestDate) {
      dateBucket.sets.push(s);
    }
  }

  for (const [exId, info] of setsByExAndDate.entries()) {
    info.sets.sort((a, b) => a.set_number - b.set_number || a.id - b.id);
    let best = info.sets[0];
    for (const r of info.sets) {
      if (r.weight_kg > best.weight_kg || (r.weight_kg === best.weight_kg && r.reps > best.reps)) {
        best = r;
      }
    }
    map.set(exId, {
      workout_date: info.latestDate,
      best: {
        workout_date: info.latestDate,
        reps: best.reps,
        weight_kg: best.weight_kg,
        weight_lbs: kgToLbs(best.weight_kg),
      },
      sets: info.sets.map((r, idx) => ({
        set_number: idx + 1,
        reps: r.reps,
        weight_kg: r.weight_kg,
        weight_lbs: kgToLbs(r.weight_kg),
        volume_kg: round2(r.reps * r.weight_kg),
      })),
    });
  }

  return map;
}

/* ---------- Sessions & Sets ---------- */

async function hydrateSession(db, session, exMap = null) {
  if (!session) return null;
  const [sets, exercises] = await Promise.all([
    db.workout_sets.where('session_id').equals(session.id).toArray(),
    exMap ? Promise.resolve(null) : db.exercises.toArray(),
  ]);
  const mapEx = exMap || new Map(exercises.map((e) => [e.id, e]));

  sets.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || '') || a.id - b.id);

  const groupMap = new Map();
  for (const set of sets) {
    const ex = mapEx.get(set.exercise_id);
    if (!ex) continue;
    let group = groupMap.get(set.exercise_id);
    if (!group) {
      group = {
        exercise_id: set.exercise_id,
        exercise_name: ex.name,
        muscle_group: ex.muscle_group,
        equipment: ex.equipment,
        sets: [],
        last_performance: null,
        last_sets: [],
        last_sets_date: null,
        target_sets: null,
        from_routine: false,
      };
      groupMap.set(set.exercise_id, group);
    }
    group.sets.push({
      id: set.id,
      session_id: set.session_id,
      exercise_id: set.exercise_id,
      set_number: set.set_number,
      reps: set.reps,
      weight_kg: set.weight_kg,
      weight_lbs: kgToLbs(set.weight_kg),
      volume_kg: round2(set.reps * set.weight_kg),
      is_warmup: Boolean(set.is_warmup),
      notes: set.notes || '',
      prev: null,
      beat_prev: false,
    });
  }

  for (const group of groupMap.values()) {
    group.sets.sort((a, b) => a.set_number - b.set_number || a.id - b.id);
  }

  // Strictly pull PREV sets from sessions BEFORE session.workout_date
  const prevMap = await getLastSetsByExerciseMap(db, [...groupMap.keys()], session.workout_date);
  for (const [exId, info] of prevMap.entries()) {
    const group = groupMap.get(exId);
    group.last_performance = info.best;
    group.last_sets = info.sets;
    group.last_sets_date = info.workout_date;

    let workIdx = 0;
    for (const s of group.sets) {
      if (s.is_warmup) continue;
      const matchingPrev = info.sets[workIdx] || null;
      workIdx += 1;
      s.prev = matchingPrev;
      s.beat_prev = didBeatPrev(s, matchingPrev);
    }
  }

  const totalSets = sets.length;
  const workingSets = sets.filter((s) => !s.is_warmup).length;
  const totalVolumeKg = round2(
    sets.reduce((acc, s) => acc + (s.is_warmup ? 0 : s.reps * s.weight_kg), 0)
  );

  return {
    id: session.id,
    workout_date: session.workout_date,
    title: session.title || '',
    notes: session.notes || '',
    routine_id: session.routine_id ?? null,
    created_at: session.created_at,
    updated_at: session.updated_at,
    exercise_count: groupMap.size,
    total_sets: totalSets,
    working_sets: workingSets,
    total_volume_kg: totalVolumeKg,
    total_volume_lbs: kgToLbs(totalVolumeKg),
    exercises: [...groupMap.values()],
  };
}

export async function getOrCreateSession(db, workoutDate, title = '', routineId = null) {
  const date = assertIsoDate(workoutDate, 'workout_date');
  let session = await db.workout_sessions.where('workout_date').equals(date).first();
  if (!session) {
    const scheduled = routineId ? null : await getScheduledRoutineForDate(db, date);
    const now = new Date().toISOString();
    const record = {
      workout_date: date,
      title: String(title || '').trim().slice(0, 80) || scheduled?.name || '',
      notes: '',
      routine_id: routineId ?? scheduled?.id ?? null,
      created_at: now,
      updated_at: now,
    };
    const id = await db.workout_sessions.add(record);
    session = { ...record, id };
  }
  return session;
}

export async function setSessionRoutine(db, dateStr, routineId) {
  const date = assertIsoDate(dateStr, 'date');
  let targetRoutine = null;
  if (routineId !== null && routineId !== undefined && routineId !== '') {
    const parsed = Number.parseInt(routineId, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('Invalid routine_id');
    const row = await db.routines.get(parsed);
    if (!row) throw new Error('Routine not found');
    targetRoutine = row;
  }

  const existing = await db.workout_sessions.where('workout_date').equals(date).first();
  const now = new Date().toISOString();
  if (!existing) {
    if (targetRoutine) {
      await db.workout_sessions.add({
        workout_date: date,
        title: targetRoutine.name,
        notes: '',
        routine_id: targetRoutine.id,
        created_at: now,
        updated_at: now,
      });
    }
  } else {
    let nextTitle = existing.title || '';
    if (existing.routine_id) {
      const oldRoutine = await db.routines.get(existing.routine_id);
      if (oldRoutine && existing.title === oldRoutine.name) {
        nextTitle = targetRoutine ? targetRoutine.name : '';
      }
    } else if (!nextTitle && targetRoutine) {
      nextTitle = targetRoutine.name;
    }
    await db.workout_sessions.update(existing.id, {
      routine_id: targetRoutine ? targetRoutine.id : null,
      title: nextTitle,
      updated_at: now,
    });
  }

  await markSyncDirty(db);
  return getSessionByDate(db, date);
}

async function getWeeklyProgress(db, dateStr) {
  const { week_start, week_end } = getMondaySundayRange(dateStr);
  const [sessions, allSets, schedRows] = await Promise.all([
    db.workout_sessions.where('workout_date').between(week_start, week_end, true, true).toArray(),
    db.workout_sets.toArray(),
    db.weekly_schedule.toArray(),
  ]);
  const nonEmptySessionIds = new Set(allSets.map((s) => s.session_id));
  const completedDates = [...new Set(
    sessions.filter((s) => nonEmptySessionIds.has(s.id)).map((s) => s.workout_date)
  )].sort();

  const scheduledDays = schedRows
    .filter((r) => r.routine_id !== null && r.routine_id !== undefined)
    .map((r) => r.day_of_week)
    .sort((a, b) => a - b);

  return {
    week_start,
    week_end,
    completed_days: completedDates.length,
    scheduled_days: scheduledDays.length,
    completed_dates: completedDates,
    scheduled_days_of_week: scheduledDays,
  };
}

async function getLastRoutineSession(db, effectiveRoutine, beforeDate, exMap) {
  if (!effectiveRoutine) return null;
  const [priorSessions, allSets] = await Promise.all([
    db.workout_sessions.where('workout_date').below(beforeDate).toArray(),
    db.workout_sets.toArray(),
  ]);
  const nonEmptyIds = new Set(allSets.map((s) => s.session_id));
  const matches = priorSessions
    .filter(
      (s) =>
        nonEmptyIds.has(s.id) &&
        (s.routine_id === effectiveRoutine.id ||
          (s.title || '').trim().toLowerCase() === effectiveRoutine.name.toLowerCase())
    )
    .sort((a, b) => b.workout_date.localeCompare(a.workout_date) || b.id - a.id);

  if (!matches.length) return null;
  const hydrated = await hydrateSession(db, matches[0], exMap);
  return {
    id: hydrated.id,
    workout_date: hydrated.workout_date,
    title: hydrated.title || effectiveRoutine.name,
    working_sets: hydrated.working_sets,
    total_sets: hydrated.total_sets,
    exercises: hydrated.exercises.map((g) => ({
      exercise_id: g.exercise_id,
      exercise_name: g.exercise_name,
      muscle_group: g.muscle_group,
      sets: g.sets.map((s) => ({
        set_number: s.set_number,
        reps: s.reps,
        weight_kg: s.weight_kg,
        weight_lbs: s.weight_lbs,
        is_warmup: s.is_warmup,
      })),
    })),
  };
}

export async function getSessionByDate(db, dateStr) {
  const date = assertIsoDate(dateStr, 'date');
  const dow = dayOfWeekFromIso(date);
  const [scheduled, session, exercises] = await Promise.all([
    getScheduledRoutineForDate(db, date),
    db.workout_sessions.where('workout_date').equals(date).first(),
    db.exercises.toArray(),
  ]);
  const exMap = new Map(exercises.map((e) => [e.id, e]));

  const base = session
    ? await hydrateSession(db, session, exMap)
    : {
        id: null,
        workout_date: date,
        title: '',
        notes: '',
        routine_id: null,
        exercise_count: 0,
        total_sets: 0,
        working_sets: 0,
        total_volume_kg: 0,
        total_volume_lbs: 0,
        exercises: [],
      };

  let effectiveRoutine = null;
  if (session?.routine_id) {
    const r = await db.routines.get(session.routine_id);
    if (r) effectiveRoutine = { id: r.id, name: r.name, source: 'session' };
  }
  if (!effectiveRoutine && scheduled) {
    effectiveRoutine = { id: scheduled.id, name: scheduled.name, source: 'schedule' };
  }

  let routineExercises = [];
  if (effectiveRoutine) {
    const rels = (await db.routine_exercises.where('routine_id').equals(effectiveRoutine.id).toArray())
      .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    routineExercises = rels
      .map((re) => {
        const ex = exMap.get(re.exercise_id);
        if (!ex) return null;
        return {
          exercise_id: re.exercise_id,
          sort_order: re.sort_order,
          target_sets: re.target_sets,
          exercise_name: ex.name,
          muscle_group: ex.muscle_group,
          equipment: ex.equipment,
        };
      })
      .filter(Boolean);
  }

  const loggedMap = new Map(base.exercises.map((g) => [g.exercise_id, g]));
  const missingIds = routineExercises
    .map((re) => re.exercise_id)
    .filter((id) => !loggedMap.has(id));
  const missingPrevMap = await getLastSetsByExerciseMap(db, missingIds, date);

  const merged = [];
  const addedIds = new Set();

  for (const re of routineExercises) {
    addedIds.add(re.exercise_id);
    const existingGroup = loggedMap.get(re.exercise_id);
    if (existingGroup) {
      merged.push({
        ...existingGroup,
        target_sets: re.target_sets,
        from_routine: true,
      });
    } else {
      const info = missingPrevMap.get(re.exercise_id);
      merged.push({
        exercise_id: re.exercise_id,
        exercise_name: re.exercise_name,
        muscle_group: re.muscle_group,
        equipment: re.equipment,
        sets: [],
        last_performance: info?.best ?? null,
        last_sets: info?.sets ?? [],
        last_sets_date: info?.workout_date ?? null,
        target_sets: re.target_sets,
        from_routine: true,
      });
    }
  }

  for (const g of base.exercises) {
    if (!addedIds.has(g.exercise_id)) {
      merged.push({
        ...g,
        target_sets: null,
        from_routine: false,
      });
    }
  }

  const hasExtraLogged = base.exercises.some(
    (g) => !routineExercises.some((re) => re.exercise_id === g.exercise_id)
  );
  const [weeklyProgress, lastRoutineSession] = await Promise.all([
    getWeeklyProgress(db, date),
    getLastRoutineSession(db, effectiveRoutine, date, exMap),
  ]);

  return {
    ...base,
    day_of_week: dow,
    day_name: DAY_NAMES[dow],
    scheduled_routine: scheduled,
    effective_routine: effectiveRoutine,
    exercises: merged,
    has_routine_diff: Boolean(effectiveRoutine && hasExtraLogged),
    weekly_progress: weeklyProgress,
    last_routine_session: lastRoutineSession,
  };
}

export async function listSessions(db, { date, from, to, exercise_id, limit = 200 } = {}) {
  let sessions = await db.workout_sessions.toArray();
  if (date) {
    const target = assertIsoDate(date, 'date');
    sessions = sessions.filter((s) => s.workout_date === target);
  }
  if (from) {
    const min = assertIsoDate(from, 'from');
    sessions = sessions.filter((s) => s.workout_date >= min);
  }
  if (to) {
    const max = assertIsoDate(to, 'to');
    sessions = sessions.filter((s) => s.workout_date <= max);
  }
  sessions.sort((a, b) => b.workout_date.localeCompare(a.workout_date) || b.id - a.id);

  const exercises = await db.exercises.toArray();
  const exMap = new Map(exercises.map((e) => [e.id, e]));
  const filterExId = exercise_id !== undefined && exercise_id !== '' && exercise_id !== null
    ? Number.parseInt(exercise_id, 10)
    : null;

  const result = [];
  for (const s of sessions) {
    if (result.length >= Math.min(500, Math.max(1, limit))) break;
    const hydrated = await hydrateSession(db, s, exMap);
    if (filterExId) {
      hydrated.exercises = hydrated.exercises.filter((g) => g.exercise_id === filterExId);
      if (hydrated.exercises.length === 0) continue;
    } else if (hydrated.total_sets === 0) {
      continue;
    }
    result.push(hydrated);
  }
  return result;
}

export async function updateSession(db, id, patch = {}) {
  const session = await db.workout_sessions.get(id);
  if (!session) throw new Error('Workout session not found');

  const updated = {
    ...session,
    title: patch.title !== undefined ? String(patch.title).trim().slice(0, 80) : session.title,
    notes: patch.notes !== undefined ? String(patch.notes).trim().slice(0, 1000) : session.notes,
    updated_at: new Date().toISOString(),
  };
  await db.workout_sessions.put(updated);
  await markSyncDirty(db);
  return hydrateSession(db, updated);
}

export async function deleteSession(db, id) {
  const session = await db.workout_sessions.get(id);
  if (!session) throw new Error('Workout session not found');
  await db.transaction('rw', db.workout_sessions, db.workout_sets, async () => {
    await db.workout_sets.where('session_id').equals(id).delete();
    await db.workout_sessions.delete(id);
  });
  await markSyncDirty(db);
  return { deleted: true, id };
}

async function renumberExerciseSets(db, sessionId, exerciseId) {
  const rows = (await db.workout_sets.where('[exercise_id+session_id]').equals([exerciseId, sessionId]).toArray())
    .sort((a, b) => a.set_number - b.set_number || a.id - b.id);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].set_number !== i + 1) {
      await db.workout_sets.update(rows[i].id, { set_number: i + 1 });
    }
  }
}

export async function addSet(db, payload = {}) {
  const workoutDate = assertIsoDate(payload.workout_date, 'workout_date');
  const exerciseId = Number.parseInt(payload.exercise_id, 10);
  if (!Number.isFinite(exerciseId) || !(await db.exercises.get(exerciseId))) {
    throw new Error('Valid exercise is required');
  }
  const reps = Number.parseInt(payload.reps, 10);
  if (!Number.isFinite(reps) || reps < 0 || reps > 10000) {
    throw new Error('Reps must be a whole number between 0 and 10000');
  }
  const weightKg = toStorageKg(
    payload.weight !== undefined ? payload.weight : payload.weight_kg,
    payload.unit || 'kg'
  );
  const isWarmup = payload.is_warmup ? 1 : 0;
  const notes = String(payload.notes || '').trim().slice(0, 300);

  const created = await db.transaction(
    'rw',
    db.workout_sessions,
    db.workout_sets,
    db.weekly_schedule,
    db.routines,
    async () => {
      const session = await getOrCreateSession(db, workoutDate, payload.session_title || '');
      const existingSets = await db.workout_sets
        .where('[exercise_id+session_id]')
        .equals([exerciseId, session.id])
        .toArray();
      const maxNum = existingSets.reduce((m, s) => Math.max(m, s.set_number), 0);
      const now = new Date().toISOString();
      const record = {
        session_id: session.id,
        exercise_id: exerciseId,
        set_number: maxNum + 1,
        reps,
        weight_kg: weightKg,
        is_warmup: isWarmup,
        notes,
        created_at: now,
      };
      const id = await db.workout_sets.add(record);
      await db.workout_sessions.update(session.id, { updated_at: now });
      return {
        ...record,
        id,
        weight_lbs: kgToLbs(weightKg),
        volume_kg: round2(reps * weightKg),
        is_warmup: Boolean(isWarmup),
        workout_date: session.workout_date,
      };
    }
  );

  await markSyncDirty(db);
  return created;
}

export async function updateSet(db, id, patch = {}) {
  const existing = await db.workout_sets.get(id);
  if (!existing) throw new Error('Set not found');

  let reps = existing.reps;
  if (patch.reps !== undefined) {
    reps = Number.parseInt(patch.reps, 10);
    if (!Number.isFinite(reps) || reps < 0 || reps > 10000) {
      throw new Error('Reps must be a whole number between 0 and 10000');
    }
  }

  let weightKg = existing.weight_kg;
  if (patch.weight !== undefined || patch.weight_kg !== undefined) {
    const unit = patch.weight_kg !== undefined && patch.weight === undefined ? 'kg' : (patch.unit || 'kg');
    const raw = patch.weight !== undefined ? patch.weight : patch.weight_kg;
    weightKg = toStorageKg(raw, unit);
  }

  const isWarmup = patch.is_warmup !== undefined ? (patch.is_warmup ? 1 : 0) : existing.is_warmup;
  const notes = patch.notes !== undefined ? String(patch.notes).trim().slice(0, 300) : existing.notes;

  await db.workout_sets.update(id, {
    reps,
    weight_kg: weightKg,
    is_warmup: isWarmup,
    notes,
  });
  await db.workout_sessions.update(existing.session_id, { updated_at: new Date().toISOString() });
  await markSyncDirty(db);

  return {
    ...existing,
    reps,
    weight_kg: weightKg,
    weight_lbs: kgToLbs(weightKg),
    volume_kg: round2(reps * weightKg),
    is_warmup: Boolean(isWarmup),
    notes,
  };
}

export async function deleteSet(db, id) {
  const existing = await db.workout_sets.get(id);
  if (!existing) throw new Error('Set not found');

  await db.transaction('rw', db.workout_sets, db.workout_sessions, async () => {
    await db.workout_sets.delete(id);
    await renumberExerciseSets(db, existing.session_id, existing.exercise_id);
    const remaining = await db.workout_sets.where('session_id').equals(existing.session_id).count();
    const parent = await db.workout_sessions.get(existing.session_id);
    if (remaining === 0 && !parent?.routine_id) {
      await db.workout_sessions.delete(existing.session_id);
    } else if (parent) {
      await db.workout_sessions.update(existing.session_id, { updated_at: new Date().toISOString() });
    }
  });

  await markSyncDirty(db);
  return { deleted: true, id, session_id: existing.session_id };
}

/* ---------- Progress & Stats ---------- */

export async function getExerciseHistory(db, exerciseId, { from, to } = {}) {
  const exercise = await db.exercises.get(exerciseId);
  if (!exercise) throw new Error('Exercise not found');

  const [sets, sessions] = await Promise.all([
    db.workout_sets.where('exercise_id').equals(exerciseId).toArray(),
    db.workout_sessions.toArray(),
  ]);
  const sessMap = new Map(sessions.map((s) => [s.id, s]));

  const rows = sets
    .map((s) => {
      const sess = sessMap.get(s.session_id);
      if (!sess) return null;
      return { ...s, workout_date: sess.workout_date };
    })
    .filter((r) => {
      if (!r) return false;
      if (from && r.workout_date < from) return false;
      if (to && r.workout_date > to) return false;
      return true;
    })
    .sort((a, b) => a.workout_date.localeCompare(b.workout_date) || a.set_number - b.set_number || a.id - b.id);

  const byDate = new Map();
  let prWeightKg = 0;
  let bestE1rmKg = 0;
  let bestSetVolumeKg = 0;

  for (const row of rows) {
    let day = byDate.get(row.workout_date);
    if (!day) {
      day = {
        workout_date: row.workout_date,
        max_weight_kg: 0,
        total_volume_kg: 0,
        total_reps: 0,
        working_sets: 0,
        est_1rm_kg: 0,
        is_pr: false,
        sets: [],
      };
      byDate.set(row.workout_date, day);
    }
    const vol = round2(row.reps * row.weight_kg);
    day.sets.push({
      id: row.id,
      set_number: row.set_number,
      reps: row.reps,
      weight_kg: row.weight_kg,
      weight_lbs: kgToLbs(row.weight_kg),
      volume_kg: vol,
      is_warmup: Boolean(row.is_warmup),
      notes: row.notes || '',
    });

    if (!row.is_warmup) {
      const e1rm = row.reps > 0 ? row.weight_kg * (1 + row.reps / 30) : row.weight_kg;
      day.working_sets += 1;
      day.total_reps += row.reps;
      day.total_volume_kg = round2(day.total_volume_kg + vol);
      if (row.weight_kg > day.max_weight_kg) day.max_weight_kg = row.weight_kg;
      if (e1rm > day.est_1rm_kg) day.est_1rm_kg = round2(e1rm);
      if (vol > bestSetVolumeKg) bestSetVolumeKg = vol;
      if (e1rm > bestE1rmKg) bestE1rmKg = round2(e1rm);
    }
  }

  let runningMax = -1;
  const timeline = [...byDate.values()].map((day) => {
    if (day.working_sets > 0 && day.max_weight_kg > runningMax) {
      runningMax = day.max_weight_kg;
      day.is_pr = true;
    }
    if (day.max_weight_kg > prWeightKg) prWeightKg = day.max_weight_kg;
    return {
      ...day,
      max_weight_lbs: kgToLbs(day.max_weight_kg),
      total_volume_lbs: kgToLbs(day.total_volume_kg),
      est_1rm_lbs: kgToLbs(day.est_1rm_kg),
    };
  });

  return {
    exercise,
    summary: {
      total_sessions: timeline.length,
      total_sets: rows.length,
      pr_weight_kg: prWeightKg,
      pr_weight_lbs: kgToLbs(prWeightKg),
      best_est_1rm_kg: bestE1rmKg,
      best_est_1rm_lbs: kgToLbs(bestE1rmKg),
      best_set_volume_kg: bestSetVolumeKg,
      best_set_volume_lbs: kgToLbs(bestSetVolumeKg),
    },
    timeline,
  };
}

export async function getDatabaseStats(db) {
  const [exercises, sessions, sets, checkins] = await Promise.all([
    db.exercises.count(),
    db.workout_sessions.toArray(),
    db.workout_sets.toArray(),
    db.profile_checkins.toArray(),
  ]);
  const nonEmptyIds = new Set(sets.map((s) => s.session_id));
  const dates = sessions.filter((s) => nonEmptyIds.has(s.id)).map((s) => s.workout_date).sort();
  const photoBytes = checkins.reduce((sum, c) => sum + (c.photo_data ? c.photo_data.length : 0), 0);

  return {
    exercises,
    sessions: dates.length,
    sets: sets.length,
    checkins: checkins.length,
    first_date: dates[0] || null,
    last_date: dates[dates.length - 1] || null,
    local_photo_bytes: photoBytes,
  };
}

/* ---------- Profile & Local-Only Monthly Photos ---------- */

export async function getProfile(db) {
  const [nameRow, settings, rows] = await Promise.all([
    db.settings.get('profile_name'),
    getSettings(db),
    db.profile_checkins.toArray(),
  ]);
  rows.sort((a, b) => b.month_key.localeCompare(a.month_key));

  const checkins = rows.map((r) => ({
    month_key: r.month_key,
    weight_kg: r.weight_kg ?? null,
    weight_lbs: r.weight_kg !== null && r.weight_kg !== undefined ? kgToLbs(r.weight_kg) : null,
    photo_data: r.photo_data || null,
    notes: r.notes || '',
    updated_at: r.updated_at,
  }));

  const withWeight = checkins.filter((c) => c.weight_kg !== null);
  const latestWeightEntry = withWeight[0] || null;
  const prevWeightEntry = withWeight[1] || null;
  const latestPhotoEntry = checkins.find((c) => c.photo_data) || null;
  const weightDeltaKg =
    latestWeightEntry && prevWeightEntry
      ? round2(latestWeightEntry.weight_kg - prevWeightEntry.weight_kg)
      : null;

  return {
    name: nameRow?.value || '',
    weight_unit: settings.weight_unit,
    latest_weight_kg: latestWeightEntry ? latestWeightEntry.weight_kg : null,
    latest_weight_lbs: latestWeightEntry ? latestWeightEntry.weight_lbs : null,
    latest_month: checkins[0]?.month_key || null,
    latest_photo: latestPhotoEntry ? latestPhotoEntry.photo_data : null,
    weight_delta_kg: weightDeltaKg,
    weight_delta_lbs: weightDeltaKg !== null ? kgToLbs(weightDeltaKg) : null,
    total_checkins: checkins.length,
    checkins,
  };
}

export async function updateProfileName(db, name) {
  const clean = String(name ?? '').trim().slice(0, 60);
  await db.settings.put({ key: 'profile_name', value: clean });
  await markSyncDirty(db);
  return getProfile(db);
}

export async function upsertProfileCheckin(db, monthKey, payload = {}) {
  const month = assertMonthKey(monthKey);
  const existing = await db.profile_checkins.get(month);

  let weightKg = existing?.weight_kg ?? null;
  if (payload.weight !== undefined || payload.weight_kg !== undefined) {
    const raw = payload.weight !== undefined ? payload.weight : payload.weight_kg;
    if (raw === null || raw === '') {
      weightKg = null;
    } else {
      const unit = payload.weight_kg !== undefined && payload.weight === undefined
        ? 'kg'
        : (payload.unit || 'kg');
      weightKg = toStorageKg(raw, unit);
    }
  }

  let photoData = existing?.photo_data ?? null;
  let onlyPhotoChanged = false;
  if (payload.clear_photo) {
    photoData = null;
    onlyPhotoChanged = payload.weight === undefined && payload.weight_kg === undefined && payload.notes === undefined;
  } else if (payload.photo_data !== undefined) {
    photoData = validatePhotoDataUrl(payload.photo_data);
    onlyPhotoChanged = payload.weight === undefined && payload.weight_kg === undefined && payload.notes === undefined;
  }

  const notes = payload.notes !== undefined
    ? String(payload.notes || '').trim().slice(0, 500)
    : (existing?.notes ?? '');

  if (weightKg === null && !photoData && !notes) {
    throw new Error('Enter a weight, a photo, or a note for this month');
  }

  await db.profile_checkins.put({
    month_key: month,
    weight_kg: weightKg,
    photo_data: photoData,
    notes,
    updated_at: new Date().toISOString(),
  });

  // Photos are strictly local — only mark GitHub dirty when text/weight data changed
  if (!onlyPhotoChanged) {
    await markSyncDirty(db);
  }
  return getProfile(db);
}

export async function deleteProfileCheckin(db, monthKey) {
  const month = assertMonthKey(monthKey);
  const existing = await db.profile_checkins.get(month);
  if (!existing) throw new Error('Monthly check-in not found');
  await db.profile_checkins.delete(month);
  await markSyncDirty(db);
  return getProfile(db);
}

/* ---------- CSV & Full Local Backup / Restore ---------- */

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  if (/[",\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

export async function queryFlatWorkoutLog(db, { from, to, exercise_id } = {}) {
  const [sessions, sets, exercises] = await Promise.all([
    db.workout_sessions.toArray(),
    db.workout_sets.toArray(),
    db.exercises.toArray(),
  ]);
  const sessMap = new Map(sessions.map((s) => [s.id, s]));
  const exMap = new Map(exercises.map((e) => [e.id, e]));
  const filterExId = exercise_id !== undefined && exercise_id !== '' && exercise_id !== null
    ? Number.parseInt(exercise_id, 10)
    : null;

  return sets
    .map((ws) => {
      const s = sessMap.get(ws.session_id);
      const e = exMap.get(ws.exercise_id);
      if (!s || !e) return null;
      return {
        workout_date: s.workout_date,
        session_title: s.title || '',
        exercise: e.name,
        muscle_group: e.muscle_group,
        equipment: e.equipment,
        exercise_id: e.id,
        set_number: ws.set_number,
        reps: ws.reps,
        weight_kg: ws.weight_kg,
        weight_lbs: kgToLbs(ws.weight_kg),
        volume_kg: round2(ws.reps * ws.weight_kg),
        is_warmup: Boolean(ws.is_warmup),
        notes: ws.notes || '',
      };
    })
    .filter((row) => {
      if (!row) return false;
      if (from && row.workout_date < from) return false;
      if (to && row.workout_date > to) return false;
      if (filterExId && row.exercise_id !== filterExId) return false;
      return true;
    })
    .sort((a, b) =>
      a.workout_date.localeCompare(b.workout_date) ||
      a.exercise.localeCompare(b.exercise) ||
      a.set_number - b.set_number
    );
}

export async function buildWorkoutCsv(db, filters = {}) {
  const rows = await queryFlatWorkoutLog(db, filters);
  const headers = [
    'workout_date',
    'session_title',
    'exercise',
    'muscle_group',
    'equipment',
    'set_number',
    'reps',
    'weight_kg',
    'weight_lbs',
    'volume_kg',
    'is_warmup',
    'notes',
  ];
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsvCell(h === 'is_warmup' ? (row.is_warmup ? 1 : 0) : row[h])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export async function buildProfileCsv(db) {
  const profile = await getProfile(db);
  const headers = ['month', 'weight_kg', 'weight_lbs', 'has_photo', 'notes', 'updated_at'];
  const rows = [...profile.checkins].reverse();
  const lines = [headers.join(',')];
  for (const r of rows) {
    const obj = {
      month: r.month_key,
      weight_kg: r.weight_kg ?? '',
      weight_lbs: r.weight_lbs ?? '',
      has_photo: r.photo_data ? 'yes' : 'no',
      notes: r.notes || '',
      updated_at: r.updated_at || '',
    };
    lines.push(headers.map((h) => escapeCsvCell(obj[h])).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Full LOCAL JSON backup (includes progress photos for phone-to-phone backup).
 * NEVER use this for GitHub sync — use src/sync/payload.js instead!
 */
export async function buildLocalJsonBackup(db, filters = {}) {
  const [settings, exercises, routines, schedule, rows, profile] = await Promise.all([
    getSettings(db),
    db.exercises.toArray(),
    listRoutines(db),
    getWeeklySchedule(db),
    queryFlatWorkoutLog(db, filters),
    getProfile(db),
  ]);

  return {
    schema_version: 4,
    includes_local_photos: true,
    exported_at: new Date().toISOString(),
    settings,
    profile: {
      name: profile.name,
      checkins: profile.checkins.map((c) => ({
        month_key: c.month_key,
        weight_kg: c.weight_kg,
        photo_data: c.photo_data,
        notes: c.notes,
      })),
    },
    exercises: exercises.map((e) => ({
      name: e.name,
      muscle_group: e.muscle_group,
      equipment: e.equipment,
      notes: e.notes || '',
    })),
    routines: routines.map((r) => ({
      name: r.name,
      notes: r.notes || '',
      exercises: r.exercises.map((ex) => ({
        exercise: ex.exercise_name,
        muscle_group: ex.muscle_group,
        equipment: ex.equipment,
        target_sets: ex.target_sets,
      })),
    })),
    weekly_schedule: schedule
      .filter((d) => d.routine_name)
      .map((d) => ({
        day_of_week: d.day_of_week,
        day_name: d.day_name,
        routine_name: d.routine_name,
      })),
    records: rows.map(({ exercise_id, ...rest }) => rest),
  };
}

/**
 * Normalizes records from either flat `records` (v1-v4 local backup)
 * or nested `workouts[].sets[]` (v4 GitHub workouts.json).
 */
export function flattenBackupRecords(payload) {
  if (Array.isArray(payload.records)) {
    return payload.records;
  }
  if (Array.isArray(payload.workouts)) {
    const out = [];
    for (const w of payload.workouts) {
      if (!w || !Array.isArray(w.sets)) continue;
      for (const s of w.sets) {
        out.push({
          workout_date: w.workout_date,
          session_title: w.title || '',
          exercise: s.exercise,
          muscle_group: s.muscle_group || 'Other',
          equipment: s.equipment || 'Other',
          set_number: s.set_number,
          reps: s.reps,
          weight_kg: s.weight_kg,
          weight_lbs: s.weight_lbs,
          is_warmup: Boolean(s.is_warmup),
          notes: s.notes || '',
        });
      }
    }
    return out;
  }
  return null;
}

/**
 * Import/merge a local JSON backup (supports v1/v2/v3/v4, including local photos).
 */
export async function importLocalJsonBackup(db, payload = {}) {
  const flatRecords = flattenBackupRecords(payload);
  if (!payload || typeof payload !== 'object' || !Array.isArray(flatRecords)) {
    throw new Error('Invalid backup file: expected JSON with "records" or "workouts"');
  }

  let importedExercises = 0;
  let importedRoutines = 0;
  let importedSets = 0;
  let skippedSets = 0;
  let importedCheckins = 0;

  await db.transaction(
    'rw',
    db.exercises,
    db.routines,
    db.routine_exercises,
    db.weekly_schedule,
    db.workout_sessions,
    db.workout_sets,
    db.profile_checkins,
    db.settings,
    async () => {
      const now = new Date().toISOString();
      const ensureEx = async (name, muscle_group, equipment, notes = '') => {
        const clean = String(name || '').trim();
        if (!clean) return null;
        const lower = clean.toLowerCase();
        const found = await db.exercises.where('nameLower').equals(lower).first();
        if (found) return found;
        const rec = {
          name: clean.slice(0, 80),
          nameLower: lower.slice(0, 80),
          muscle_group: MUSCLE_GROUPS.includes(muscle_group) ? muscle_group : 'Other',
          equipment: String(equipment || 'Other').slice(0, 40),
          notes: String(notes || '').slice(0, 500),
          created_at: now,
        };
        const id = await db.exercises.add(rec);
        importedExercises += 1;
        return { ...rec, id };
      };

      if (Array.isArray(payload.exercises)) {
        for (const ex of payload.exercises) {
          await ensureEx(ex?.name, ex?.muscle_group, ex?.equipment, ex?.notes);
        }
      }

      if (Array.isArray(payload.routines)) {
        for (const rt of payload.routines) {
          const rName = String(rt?.name || '').trim();
          if (!rName) continue;
          const rLower = rName.toLowerCase();
          let existingR = await db.routines.where('nameLower').equals(rLower).first();
          if (!existingR) {
            const id = await db.routines.add({
              name: rName.slice(0, 80),
              nameLower: rLower.slice(0, 80),
              notes: String(rt.notes || '').slice(0, 500),
              created_at: now,
              updated_at: now,
            });
            existingR = { id };
            importedRoutines += 1;
          }
          if (Array.isArray(rt.exercises)) {
            const resolved = [];
            for (const item of rt.exercises) {
              const ex = await ensureEx(item?.exercise, item?.muscle_group, item?.equipment);
              if (ex) resolved.push({ exercise_id: ex.id, target_sets: item.target_sets ?? 3 });
            }
            if (resolved.length) {
              await replaceRoutineExercisesInternal(db, existingR.id, resolved);
            }
          }
        }
      }

      if (Array.isArray(payload.weekly_schedule)) {
        for (const item of payload.weekly_schedule) {
          const dow = Number.parseInt(item?.day_of_week, 10);
          if (!Number.isFinite(dow) || dow < 0 || dow > 6) continue;
          const rName = String(item?.routine_name || '').trim().toLowerCase();
          if (!rName) continue;
          const r = await db.routines.where('nameLower').equals(rName).first();
          if (r) await db.weekly_schedule.put({ day_of_week: dow, routine_id: r.id });
        }
      }

      const existingSessions = await db.workout_sessions.toArray();
      const sessByDate = new Map(existingSessions.map((s) => [s.workout_date, s]));
      const existingSets = await db.workout_sets.toArray();
      const dupKeys = new Set(
        existingSets.map((ws) => {
          const s = existingSessions.find((item) => item.id === ws.session_id);
          return s
            ? `${s.workout_date}|${ws.exercise_id}|${ws.set_number}|${ws.reps}|${round2(ws.weight_kg)}|${ws.is_warmup ? 1 : 0}`
            : '';
        })
      );

      for (const rec of flatRecords) {
        if (!rec || typeof rec !== 'object') continue;
        const date = assertIsoDate(rec.workout_date, 'workout_date');
        const ex = await ensureEx(rec.exercise, rec.muscle_group, rec.equipment);
        if (!ex) throw new Error('Backup record is missing exercise name');

        const reps = Number.parseInt(rec.reps, 10);
        const weightKg = Number.isFinite(Number(rec.weight_kg))
          ? round2(Number(rec.weight_kg))
          : lbsToKg(rec.weight_lbs);
        const setNum = Math.max(1, Number.parseInt(rec.set_number, 10) || 1);
        const isWarmup = rec.is_warmup ? 1 : 0;

        if (!Number.isFinite(reps) || reps < 0 || !Number.isFinite(weightKg) || weightKg < 0) {
          throw new Error(`Invalid numeric values in record for ${ex.name} on ${date}`);
        }

        const key = `${date}|${ex.id}|${setNum}|${reps}|${weightKg}|${isWarmup}`;
        if (dupKeys.has(key)) {
          skippedSets += 1;
          continue;
        }
        dupKeys.add(key);

        let sess = sessByDate.get(date);
        if (!sess) {
          const id = await db.workout_sessions.add({
            workout_date: date,
            title: String(rec.session_title || '').trim().slice(0, 80),
            notes: '',
            routine_id: null,
            created_at: now,
            updated_at: now,
          });
          sess = { id, workout_date: date };
          sessByDate.set(date, sess);
        }

        await db.workout_sets.add({
          session_id: sess.id,
          exercise_id: ex.id,
          set_number: setNum,
          reps,
          weight_kg: weightKg,
          is_warmup: isWarmup,
          notes: String(rec.notes || '').slice(0, 300),
          created_at: now,
        });
        importedSets += 1;
      }

      const unit = payload.settings?.weight_unit || payload.weight_unit;
      if (unit === 'kg' || unit === 'lbs') {
        await db.settings.put({ key: 'weight_unit', value: unit });
      }

      if (payload.profile && typeof payload.profile === 'object') {
        if (typeof payload.profile.name === 'string' && payload.profile.name.trim()) {
          await db.settings.put({ key: 'profile_name', value: payload.profile.name.trim().slice(0, 60) });
        }
        if (Array.isArray(payload.profile.checkins)) {
          for (const c of payload.profile.checkins) {
            if (!c || !MONTH_KEY_RE.test(c.month_key || '')) continue;
            const prev = await db.profile_checkins.get(c.month_key);
            const weightKg = c.weight_kg !== null && c.weight_kg !== undefined && Number.isFinite(Number(c.weight_kg))
              ? round2(Number(c.weight_kg))
              : (prev?.weight_kg ?? null);
            const photoData = c.photo_data ? validatePhotoDataUrl(c.photo_data) : (prev?.photo_data ?? null);
            const notes = c.notes ? String(c.notes).trim().slice(0, 500) : (prev?.notes ?? '');
            if (weightKg === null && !photoData && !notes) continue;
            await db.profile_checkins.put({
              month_key: c.month_key,
              weight_kg: weightKg,
              photo_data: photoData,
              notes,
              updated_at: now,
            });
            importedCheckins += 1;
          }
        }
      }
    }
  );

  await markSyncDirty(db);
  return {
    imported_exercises: importedExercises,
    imported_routines: importedRoutines,
    imported_sets: importedSets,
    imported_checkins: importedCheckins,
    skipped_sets: skippedSets,
  };
}
