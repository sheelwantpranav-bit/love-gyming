import {
  getProfile,
  getSettings,
  getWeeklySchedule,
  listRoutines,
} from '../db/queries.js';
import { kgToLbs, round2, toLocalIsoDate, shiftIsoDate } from '../js/units.js';

const FORBIDDEN_PATTERNS = [
  /data:image\//i,
  /"photo_data"\s*:/i,
  /"photo_blob"\s*:/i,
  /photo_data/i,
  /photo_blob/i,
];

/**
 * Defensive guard ensuring ZERO photo/base64 binary strings ever leave the phone to GitHub.
 * @param {string} content
 * @param {string} label
 */
export function assertNoPhotoLeak(content, label = 'payload') {
  const str = String(content ?? '');
  for (const re of FORBIDDEN_PATTERNS) {
    if (re.test(str)) {
      throw new Error(`Security guard blocked sync: detected forbidden photo reference in ${label}`);
    }
  }
}

/**
 * Build the text-only `data/workouts.json` object for GitHub Sync.
 * Explicitly excludes all photos/base64 data and includes `set_volume` on every set.
 */
export async function buildGitHubWorkoutsPayload(db) {
  const [settings, exercises, routines, schedule, sessions, sets, profile] = await Promise.all([
    getSettings(db),
    db.exercises.toArray(),
    listRoutines(db),
    getWeeklySchedule(db),
    db.workout_sessions.toArray(),
    db.workout_sets.toArray(),
    getProfile(db),
  ]);

  const exMap = new Map(exercises.map((e) => [e.id, e]));
  const setsBySession = new Map();
  for (const ws of sets) {
    let arr = setsBySession.get(ws.session_id);
    if (!arr) {
      arr = [];
      setsBySession.set(ws.session_id, arr);
    }
    arr.push(ws);
  }

  const sortedSessions = [...sessions].sort((a, b) => a.workout_date.localeCompare(b.workout_date));
  const workouts = [];

  for (const s of sortedSessions) {
    const sessSets = (setsBySession.get(s.id) || [])
      .map((ws) => {
        const ex = exMap.get(ws.exercise_id);
        if (!ex) return null;
        const setVolKg = round2(ws.reps * ws.weight_kg);
        return {
          exercise: ex.name,
          muscle_group: ex.muscle_group,
          equipment: ex.equipment,
          set_number: ws.set_number,
          reps: ws.reps,
          weight_kg: ws.weight_kg,
          weight_lbs: kgToLbs(ws.weight_kg),
          set_volume_kg: setVolKg,
          set_volume_lbs: kgToLbs(setVolKg),
          is_warmup: Boolean(ws.is_warmup),
          notes: ws.notes || '',
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.exercise.localeCompare(b.exercise) || a.set_number - b.set_number);

    if (!sessSets.length) continue;

    const totalVolumeKg = round2(
      sessSets.reduce((sum, item) => sum + (item.is_warmup ? 0 : item.set_volume_kg), 0)
    );

    workouts.push({
      workout_date: s.workout_date,
      title: s.title || '',
      notes: s.notes || '',
      total_volume_kg: totalVolumeKg,
      total_volume_lbs: kgToLbs(totalVolumeKg),
      sets: sessSets,
    });
  }

  // Strictly text/numbers only for profile check-ins — NEVER include photo_data!
  const textOnlyCheckins = profile.checkins.map((c) => ({
    month_key: c.month_key,
    weight_kg: c.weight_kg,
    weight_lbs: c.weight_lbs,
    notes: c.notes || '',
  }));

  const payload = {
    schema_version: 4,
    exported_at: new Date().toISOString(),
    settings: {
      weight_unit: settings.weight_unit,
    },
    profile: {
      name: profile.name || '',
      checkins: textOnlyCheckins,
    },
    exercises: exercises
      .map((e) => ({
        name: e.name,
        muscle_group: e.muscle_group,
        equipment: e.equipment,
        notes: e.notes || '',
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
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
    workouts,
  };

  return payload;
}

/**
 * Build a compact, AI-agent-friendly `data/summary.md` containing:
 * - Athlete name & bodyweight trend (numbers only, zero photos)
 * - All-time Personal Records (PRs)
 * - Last 30 days workout log
 */
export async function buildGitHubSummaryMarkdown(db, todayIso = toLocalIsoDate()) {
  const payload = await buildGitHubWorkoutsPayload(db);
  const unit = payload.settings.weight_unit === 'lbs' ? 'lbs' : 'kg';
  const fmtW = (kg) => (unit === 'lbs' ? `${kgToLbs(kg)} lbs` : `${round2(kg)} kg`);

  const lines = [];
  lines.push('# Love Gyming Training Summary');
  lines.push('');
  lines.push(`- **Athlete:** ${payload.profile.name || 'Unnamed'}`);
  lines.push(`- **Updated:** ${payload.exported_at}`);
  lines.push(`- **Display Unit:** ${unit}`);
  lines.push(`- **Total Logged Days:** ${payload.workouts.length}`);
  lines.push(`- **Photos:** Excluded (kept strictly local on phone)`);
  lines.push('');

  // Bodyweight trend (numbers only)
  const weightCheckins = payload.profile.checkins.filter((c) => c.weight_kg !== null);
  if (weightCheckins.length) {
    lines.push('## Monthly Bodyweight Trend');
    lines.push('');
    lines.push('| Month | Weight | Notes |');
    lines.push('| :--- | :--- | :--- |');
    for (const c of weightCheckins.slice(0, 12)) {
      const safeNotes = (c.notes || '—').replace(/\|/g, '/').replace(/\r?\n/g, ' ');
      lines.push(`| ${c.month_key} | ${fmtW(c.weight_kg)} | ${safeNotes} |`);
    }
    lines.push('');
  }

  // Compute all-time PRs across working sets
  const prMap = new Map();
  for (const w of payload.workouts) {
    for (const s of w.sets) {
      if (s.is_warmup) continue;
      const e1rm = s.reps > 0 ? round2(s.weight_kg * (1 + s.reps / 30)) : s.weight_kg;
      const prev = prMap.get(s.exercise);
      if (
        !prev ||
        s.weight_kg > prev.weight_kg ||
        (s.weight_kg === prev.weight_kg && s.reps > prev.reps)
      ) {
        prMap.set(s.exercise, {
          exercise: s.exercise,
          weight_kg: s.weight_kg,
          reps: s.reps,
          e1rm_kg: Math.max(e1rm, prev?.e1rm_kg ?? 0),
          date: w.workout_date,
        });
      } else if (e1rm > prev.e1rm_kg) {
        prev.e1rm_kg = e1rm;
      }
    }
  }

  lines.push('## Personal Records (Working Sets)');
  lines.push('');
  if (prMap.size === 0) {
    lines.push('_No working sets logged yet._');
  } else {
    lines.push('| Exercise | Best Set | Est. 1RM | Date |');
    lines.push('| :--- | :--- | :--- | :--- |');
    const sortedPrs = [...prMap.values()].sort((a, b) => a.exercise.localeCompare(b.exercise));
    for (const pr of sortedPrs) {
      lines.push(`| ${pr.exercise} | ${fmtW(pr.weight_kg)} × ${pr.reps} | ${fmtW(pr.e1rm_kg)} | ${pr.date} |`);
    }
  }
  lines.push('');

  // Last 30 days workouts
  const cutoff = shiftIsoDate(todayIso, -29);
  const recent = payload.workouts
    .filter((w) => w.workout_date >= cutoff && w.workout_date <= todayIso)
    .sort((a, b) => b.workout_date.localeCompare(a.workout_date));

  lines.push(`## Last 30 Days (${cutoff} to ${todayIso})`);
  lines.push('');
  if (!recent.length) {
    lines.push('_No workouts logged in the last 30 days._');
  } else {
    for (const w of recent) {
      const titleSuffix = w.title ? ` — ${w.title}` : '';
      lines.push(`### ${w.workout_date}${titleSuffix}`);
      const byEx = new Map();
      for (const s of w.sets) {
        let arr = byEx.get(s.exercise);
        if (!arr) {
          arr = [];
          byEx.set(s.exercise, arr);
        }
        arr.push(s);
      }
      for (const [exName, exSets] of byEx.entries()) {
        const formatted = exSets
          .map((s) => `${s.is_warmup ? 'W ' : ''}${fmtW(s.weight_kg)}×${s.reps}`)
          .join(', ');
        lines.push(`- **${exName}:** ${formatted}`);
      }
      lines.push('');
    }
  }

  const md = `${lines.join('\n').trim()}\n`;
  assertNoPhotoLeak(md, 'data/summary.md');
  return md;
}

/**
 * Serialize `data/workouts.json` and guarantee zero photo/base64 leaks.
 */
export async function buildGitHubWorkoutsJson(db) {
  const payload = await buildGitHubWorkoutsPayload(db);
  const json = JSON.stringify(payload, null, 2);
  assertNoPhotoLeak(json, 'data/workouts.json');
  return `${json}\n`;
}
