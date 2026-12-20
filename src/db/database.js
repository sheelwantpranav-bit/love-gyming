import Dexie from 'dexie';

export const MUSCLE_GROUPS = [
  'Chest',
  'Back',
  'Legs',
  'Shoulders',
  'Arms',
  'Core',
  'Cardio',
  'Other',
];

export const SEED_EXERCISES = [
  // Chest
  { name: 'Bench Press', muscle_group: 'Chest', equipment: 'Barbell' },
  { name: 'Incline Dumbbell Press', muscle_group: 'Chest', equipment: 'Dumbbell' },
  { name: 'Cable Chest Fly', muscle_group: 'Chest', equipment: 'Cable' },
  { name: 'Push-Up', muscle_group: 'Chest', equipment: 'Bodyweight' },
  { name: 'Chest Dip', muscle_group: 'Chest', equipment: 'Bodyweight' },
  // Back
  { name: 'Deadlift', muscle_group: 'Back', equipment: 'Barbell' },
  { name: 'Barbell Row', muscle_group: 'Back', equipment: 'Barbell' },
  { name: 'Lat Pulldown', muscle_group: 'Back', equipment: 'Cable' },
  { name: 'Pull-Up', muscle_group: 'Back', equipment: 'Bodyweight' },
  { name: 'Seated Cable Row', muscle_group: 'Back', equipment: 'Cable' },
  { name: 'Single-Arm Dumbbell Row', muscle_group: 'Back', equipment: 'Dumbbell' },
  // Legs
  { name: 'Back Squat', muscle_group: 'Legs', equipment: 'Barbell' },
  { name: 'Leg Press', muscle_group: 'Legs', equipment: 'Machine' },
  { name: 'Romanian Deadlift', muscle_group: 'Legs', equipment: 'Barbell' },
  { name: 'Bulgarian Split Squat', muscle_group: 'Legs', equipment: 'Dumbbell' },
  { name: 'Leg Extension', muscle_group: 'Legs', equipment: 'Machine' },
  { name: 'Leg Curl', muscle_group: 'Legs', equipment: 'Machine' },
  { name: 'Standing Calf Raise', muscle_group: 'Legs', equipment: 'Machine' },
  // Shoulders
  { name: 'Overhead Press', muscle_group: 'Shoulders', equipment: 'Barbell' },
  { name: 'Dumbbell Shoulder Press', muscle_group: 'Shoulders', equipment: 'Dumbbell' },
  { name: 'Lateral Raise', muscle_group: 'Shoulders', equipment: 'Dumbbell' },
  { name: 'Face Pull', muscle_group: 'Shoulders', equipment: 'Cable' },
  // Arms
  { name: 'Barbell Bicep Curl', muscle_group: 'Arms', equipment: 'Barbell' },
  { name: 'Hammer Curl', muscle_group: 'Arms', equipment: 'Dumbbell' },
  { name: 'Tricep Rope Pushdown', muscle_group: 'Arms', equipment: 'Cable' },
  { name: 'Overhead Tricep Extension', muscle_group: 'Arms', equipment: 'Dumbbell' },
  // Core
  { name: 'Plank', muscle_group: 'Core', equipment: 'Bodyweight' },
  { name: 'Hanging Leg Raise', muscle_group: 'Core', equipment: 'Bodyweight' },
  { name: 'Cable Crunch', muscle_group: 'Core', equipment: 'Cable' },
];

export const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/**
 * Create a Dexie database instance (accepts custom name/options for isolated testing).
 * @param {string} [name]
 * @param {import('dexie').DexieOptions} [options]
 */
export function createIronLogDb(name = 'IronLogDB', options = undefined) {
  const db = new Dexie(name, options);
  db.version(1).stores({
    exercises: '++id, &nameLower, muscle_group, equipment',
    routines: '++id, &nameLower',
    routine_exercises: '++id, [routine_id+exercise_id], routine_id, exercise_id, sort_order',
    weekly_schedule: 'day_of_week, routine_id',
    workout_sessions: '++id, &workout_date, routine_id',
    workout_sets: '++id, session_id, exercise_id, [exercise_id+session_id], set_number',
    profile_checkins: 'month_key',
    settings: 'key',
    sync_meta: 'key',
  });
  return db;
}

/**
 * Idempotently seed starter exercises and default settings (zero routines/schedule).
 */
export async function ensureSeeded(db) {
  await db.open();
  await db.transaction('rw', db.exercises, db.settings, db.sync_meta, async () => {
    const existingEx = await db.exercises.count();
    if (existingEx === 0) {
      const now = new Date().toISOString();
      await db.exercises.bulkAdd(
        SEED_EXERCISES.map((ex) => ({
          name: ex.name,
          nameLower: ex.name.toLowerCase(),
          muscle_group: ex.muscle_group,
          equipment: ex.equipment,
          notes: '',
          created_at: now,
        }))
      );
    }

    const defaults = [
      { key: 'weight_unit', value: 'kg' },
      { key: 'profile_name', value: '' },
    ];
    for (const row of defaults) {
      if (!(await db.settings.get(row.key))) {
        await db.settings.put(row);
      }
    }

    const syncDefaults = [
      { key: 'pending_changes', value: false },
      { key: 'last_sync_at', value: null },
      { key: 'last_sync_status', value: 'idle' },
      { key: 'last_sync_error', value: null },
    ];
    for (const row of syncDefaults) {
      if (!(await db.sync_meta.get(row.key))) {
        await db.sync_meta.put(row);
      }
    }
  });
  return db;
}
