import 'fake-indexeddb/auto';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createIronLogDb, ensureSeeded, SEED_EXERCISES } from '../src/db/database.js';
import {
  addSet,
  buildLocalJsonBackup,
  createRoutine,
  didBeatPrev,
  getLastSetsByExerciseMap,
  getProfile,
  getSessionByDate,
  getSyncMeta,
  importLocalJsonBackup,
  listExercises,
  listRoutines,
  updateProfileName,
  updateWeeklySchedule,
  upsertProfileCheckin,
} from '../src/db/queries.js';
import {
  assertNoPhotoLeak,
  buildGitHubSummaryMarkdown,
  buildGitHubWorkoutsJson,
  buildGitHubWorkoutsPayload,
} from '../src/sync/payload.js';
import {
  base64ToUtf8,
  putFileSerial,
  restoreFromGitHub,
  syncToGitHub,
  utf8ToBase64,
} from '../src/sync/github.js';

let dbSeq = 0;
async function makeTestDb(label = 'test') {
  dbSeq += 1;
  const db = createIronLogDb(`IronLog_${label}_${dbSeq}_${Date.now()}`);
  await ensureSeeded(db);
  return db;
}

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('IronLog Static IndexedDB & Private GitHub Sync', () => {
  test('seeds starter exercises idempotently with empty routines and schedule', async () => {
    const db = await makeTestDb('seed');
    try {
      const ex1 = await listExercises(db);
      assert.equal(ex1.length, SEED_EXERCISES.length);
      await ensureSeeded(db);
      const ex2 = await listExercises(db);
      assert.equal(ex2.length, SEED_EXERCISES.length);
      const routines = await listRoutines(db);
      assert.equal(routines.length, 0);
    } finally {
      await db.delete();
    }
  });

  test('PREV strictly excludes today workout and highlights beaten sets accurately', async () => {
    const db = await makeTestDb('prev');
    try {
      const exercises = await listExercises(db);
      const bench = exercises.find((e) => e.name === 'Bench Press');
      assert.ok(bench);

      // Pure didBeatPrev helper checks
      assert.equal(didBeatPrev({ weight_kg: 65, reps: 8, is_warmup: false }, { weight_kg: 60, reps: 10 }), true);
      assert.equal(didBeatPrev({ weight_kg: 60, reps: 11, is_warmup: false }, { weight_kg: 60, reps: 10 }), true);
      assert.equal(didBeatPrev({ weight_kg: 55, reps: 12, is_warmup: false }, { weight_kg: 60, reps: 10 }), true); // 660 > 600 volume
      assert.equal(didBeatPrev({ weight_kg: 60, reps: 10, is_warmup: false }, { weight_kg: 60, reps: 10 }), false);
      assert.equal(didBeatPrev({ weight_kg: 50, reps: 8, is_warmup: false }, { weight_kg: 60, reps: 10 }), false);
      assert.equal(didBeatPrev({ weight_kg: 100, reps: 20, is_warmup: true }, { weight_kg: 60, reps: 10 }), false);

      // Day 1 (today only) — must NEVER show today's sets as PREV!
      await addSet(db, { workout_date: '2026-12-20', exercise_id: bench.id, weight: 60, unit: 'kg', reps: 10 });
      await addSet(db, { workout_date: '2026-12-20', exercise_id: bench.id, weight: 65, unit: 'kg', reps: 8 });
      const dayOnlyToday = await getSessionByDate(db, '2026-12-20');
      assert.equal(dayOnlyToday.exercises[0].last_sets.length, 0);
      assert.equal(dayOnlyToday.exercises[0].sets[0].prev, null);
      assert.equal(dayOnlyToday.exercises[0].sets[1].prev, null);

      // Add an actual PRIOR workout (2026-12-13)
      await addSet(db, { workout_date: '2026-12-13', exercise_id: bench.id, weight: 60, unit: 'kg', reps: 8 });
      await addSet(db, { workout_date: '2026-12-13', exercise_id: bench.id, weight: 70, unit: 'kg', reps: 6 });

      // Now 2026-12-20 sees ONLY 2026-12-13 as PREV (never 2026-12-20 itself!)
      const prevMap = await getLastSetsByExerciseMap(db, [bench.id], '2026-12-20');
      assert.equal(prevMap.get(bench.id).workout_date, '2026-12-13');
      assert.equal(prevMap.get(bench.id).sets.length, 2);

      const hydratedToday = await getSessionByDate(db, '2026-12-20');
      const benchSets = hydratedToday.exercises[0].sets;
      assert.equal(benchSets[0].prev.weight_kg, 60);
      assert.equal(benchSets[0].prev.reps, 8);
      assert.equal(benchSets[0].beat_prev, true); // 60x10 beat 60x8
      assert.equal(benchSets[1].prev.weight_kg, 70);
      assert.equal(benchSets[1].prev.reps, 6);
      assert.equal(benchSets[1].beat_prev, true); // 65x8 (520) beat 70x6 (420)
    } finally {
      await db.delete();
    }
  });

  test('UTF-8 safe Base64 round-trip supports emojis and accented text', () => {
    const sample = 'IronLog 🏋️‍♂️ Café Press — Résumé (60kg×10) 日本語';
    const encoded = utf8ToBase64(sample);
    assert.equal(base64ToUtf8(encoded), sample);
  });

  test('GitHub sync payloads include set_volume & PRs and strictly leak ZERO photo/base64 data', async () => {
    const db = await makeTestDb('leak');
    try {
      const exercises = await listExercises(db);
      const squat = exercises.find((e) => e.name === 'Back Squat');
      await updateProfileName(db, 'Pranav');
      await upsertProfileCheckin(db, '2026-12', {
        weight: 73.5,
        unit: 'kg',
        photo_data: TINY_PNG,
        notes: 'Feeling strong',
      });
      await addSet(db, {
        workout_date: '2026-12-18',
        exercise_id: squat.id,
        weight: 100,
        unit: 'kg',
        reps: 5,
      });

      const obj = await buildGitHubWorkoutsPayload(db);
      assert.equal(obj.workouts[0].sets[0].set_volume_kg, 500);
      assert.equal(obj.profile.name, 'Pranav');
      assert.equal(obj.profile.checkins[0].weight_kg, 73.5);
      assert.equal('photo_data' in obj.profile.checkins[0], false);

      const jsonStr = await buildGitHubWorkoutsJson(db);
      const mdStr = await buildGitHubSummaryMarkdown(db, '2026-12-20');

      for (const content of [jsonStr, mdStr]) {
        assert.doesNotMatch(content, /photo_data/i);
        assert.doesNotMatch(content, /photo_blob/i);
        assert.doesNotMatch(content, /data:image\//i);
        assert.doesNotMatch(content, /iVBORw0KGgo/);
      }

      assert.match(mdStr, /## Personal Records/);
      assert.match(mdStr, /Back Squat/);
      assert.match(mdStr, /100 kg × 5/);
      assert.match(mdStr, /## Last 30 Days/);
      assert.match(mdStr, /73\.5 kg/);

      // Security guard throws if someone ever tries to pass photo/base64 text
      assert.throws(() => assertNoPhotoLeak(`{"photo":"${TINY_PNG}"}`, 'test'), /Security guard blocked sync/);
    } finally {
      await db.delete();
    }
  });

  test('offline queue marks dirty, syncs serially GET->PUT with 409 retry, and restore keeps local photos', async () => {
    const db = await makeTestDb('sync');
    try {
      const exercises = await listExercises(db);
      const pull = exercises.find((e) => e.name === 'Lat Pulldown');
      const routine = await createRoutine(db, {
        name: 'Back & Biceps',
        exercises: [{ exercise_id: pull.id, target_sets: 3 }],
      });
      await updateWeeklySchedule(db, [{ day_of_week: 1, routine_id: routine.id }]);
      await updateProfileName(db, 'Pranav');
      await upsertProfileCheckin(db, '2026-12', {
        weight: 74,
        unit: 'kg',
        photo_data: TINY_PNG,
        notes: 'Dec check-in',
      });
      // Photo-only month (not present in remote GitHub JSON!)
      await upsertProfileCheckin(db, '2026-10', {
        photo_data: TINY_PNG,
      });
      await addSet(db, { workout_date: '2026-12-14', exercise_id: pull.id, weight: 50, unit: 'kg', reps: 12 });

      const metaBefore = await getSyncMeta(db);
      assert.equal(metaBefore.pending_changes, true);

      const cfg = { owner: 'user', repo: 'gym-private', branch: 'main', token: 'ghp_test', autoSync: true };

      // 1. Offline sync stays queued
      const offlineRes = await syncToGitHub(db, cfg, { isOnline: false });
      assert.equal(offlineRes.synced, false);
      assert.equal(offlineRes.queued, true);
      assert.equal((await getSyncMeta(db)).pending_changes, true);

      // 2. Online sync executes STRICTLY SERIALLY: GET->PUT workouts.json THEN GET->PUT summary.md
      const callLog = [];
      let inFlight = 0;
      let maxInFlight = 0;
      const remoteFiles = new Map();
      let forceFirstConflict = true;

      const mockFetch = async (url, opts = {}) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        const method = opts.method || 'GET';
        const match = url.match(/\/contents\/([^?]+)/);
        const filePath = match ? decodeURIComponent(match[1]) : url;
        callLog.push(`${method} ${filePath}`);
        inFlight -= 1;

        if (method === 'GET') {
          const existing = remoteFiles.get(filePath);
          if (!existing) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
          return new Response(JSON.stringify(existing), { status: 200 });
        }

        if (method === 'PUT') {
          const body = JSON.parse(opts.body);
          if (filePath === 'data/summary.md' && forceFirstConflict) {
            forceFirstConflict = false;
            remoteFiles.set(filePath, { sha: 'sha-fresh', content: body.content });
            return new Response(JSON.stringify({ message: 'sha mismatch' }), { status: 409 });
          }
          const newSha = `sha-${callLog.length}`;
          remoteFiles.set(filePath, { sha: newSha, content: body.content });
          return new Response(JSON.stringify({ content: { sha: newSha } }), { status: 200 });
        }

        return new Response('{}', { status: 500 });
      };

      const syncRes = await syncToGitHub(db, cfg, { fetchImpl: mockFetch, isOnline: true });
      assert.equal(syncRes.synced, true);
      assert.equal(maxInFlight, 1, 'GitHub API calls must be strictly serial (never concurrent)');
      assert.deepEqual(callLog, [
        'GET data/workouts.json',
        'PUT data/workouts.json',
        'GET data/summary.md',
        'PUT data/summary.md',
        'GET data/summary.md', // 409 retry fetches latest sha
        'PUT data/summary.md',
      ]);
      assert.equal((await getSyncMeta(db)).pending_changes, false);

      // 3. Test putFileSerial blocks photo leak directly
      await assert.rejects(
        () => putFileSerial(cfg, 'data/bad.json', TINY_PNG, 'bad', mockFetch),
        /Security guard blocked sync/
      );

      // 4. Modify local workouts, then Restore from GitHub -> workouts revert, LOCAL PHOTOS STAY!
      await addSet(db, { workout_date: '2026-12-19', exercise_id: pull.id, weight: 99, unit: 'kg', reps: 1 });
      const restoreRes = await restoreFromGitHub(db, cfg, { fetchImpl: mockFetch });
      assert.equal(restoreRes.restored_sets, 1);
      assert.equal(restoreRes.preserved_photos, 2);

      const profileAfter = await getProfile(db);
      assert.equal(profileAfter.name, 'Pranav');
      assert.equal(profileAfter.checkins.find((c) => c.month_key === '2026-12').photo_data, TINY_PNG);
      assert.equal(profileAfter.checkins.find((c) => c.month_key === '2026-10').photo_data, TINY_PNG);
      const day19 = await getSessionByDate(db, '2026-12-19');
      assert.equal(day19.total_sets, 0);

      // 5. Full local JSON backup & restore preserves photos into a brand-new IndexedDB
      const localBackup = await buildLocalJsonBackup(db);
      assert.equal(localBackup.includes_local_photos, true);
      const db2 = await makeTestDb('local-restore');
      try {
        const imp = await importLocalJsonBackup(db2, localBackup);
        assert.equal(imp.imported_sets, 1);
        assert.equal(imp.imported_routines, 1);
        assert.equal(imp.imported_checkins, 2);
        const p2 = await getProfile(db2);
        assert.equal(p2.latest_photo, TINY_PNG);
      } finally {
        await db2.delete();
      }
    } finally {
      await db.delete();
    }
  });
});
