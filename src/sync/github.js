import {
  flattenBackupRecords,
  getSyncMeta,
  setSyncMeta,
  assertIsoDate,
  assertMonthKey,
  toStorageKg,
} from '../db/queries.js';
import { MUSCLE_GROUPS } from '../db/database.js';
import { round2 } from '../js/units.js';
import {
  assertNoPhotoLeak,
  buildGitHubSummaryMarkdown,
  buildGitHubWorkoutsJson,
} from './payload.js';

export const GITHUB_CONFIG_KEY = 'ironlog_github_config_v1';

/* ---------- Config in localStorage (Never Hardcoded!) ---------- */

export function loadGitHubConfig() {
  try {
    const raw = localStorage.getItem(GITHUB_CONFIG_KEY);
    if (!raw) {
      return { owner: '', repo: '', branch: 'main', token: '', autoSync: true };
    }
    const parsed = JSON.parse(raw);
    return {
      owner: String(parsed?.owner || '').trim(),
      repo: String(parsed?.repo || '').trim(),
      branch: String(parsed?.branch || 'main').trim() || 'main',
      token: String(parsed?.token || '').trim(),
      autoSync: parsed?.autoSync !== false,
    };
  } catch {
    return { owner: '', repo: '', branch: 'main', token: '', autoSync: true };
  }
}

export function saveGitHubConfig(cfg) {
  const clean = {
    owner: String(cfg?.owner || '').trim(),
    repo: String(cfg?.repo || '').trim(),
    branch: String(cfg?.branch || 'main').trim() || 'main',
    token: String(cfg?.token || '').trim(),
    autoSync: cfg?.autoSync !== false,
  };
  localStorage.setItem(GITHUB_CONFIG_KEY, JSON.stringify(clean));
  return clean;
}

export function isGitHubConfigured(cfg) {
  return Boolean(cfg?.owner && cfg?.repo && cfg?.branch && cfg?.token);
}

/* ---------- UTF-8 Safe Base64 ---------- */

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/* ---------- GitHub Contents API Helpers ---------- */

function contentsUrl(cfg, filePath, includeRef = true) {
  const safePath = filePath.split('/').map(encodeURIComponent).join('/');
  const base = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${safePath}`;
  return includeRef ? `${base}?ref=${encodeURIComponent(cfg.branch)}` : base;
}

function authHeaders(cfg) {
  return {
    Authorization: `Bearer ${cfg.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

function friendlyGitHubError(status, message) {
  if (status === 401) return 'GitHub authentication failed (check your Fine-Grained PAT).';
  if (status === 403) return 'GitHub access denied — ensure PAT has "Contents: Read and write" on this repo.';
  if (status === 404) return 'Repository, branch, or file not found (check owner, repo, branch, and PAT scope).';
  if (status === 409) return 'GitHub conflict (409) while updating file.';
  return message || `GitHub API error (${status})`;
}

async function getRemoteFile(cfg, filePath, fetchImpl) {
  const res = await fetchImpl(contentsUrl(cfg, filePath, true), {
    method: 'GET',
    headers: authHeaders(cfg),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json())?.message || '';
    } catch { /* ignore */ }
    throw new Error(friendlyGitHubError(res.status, detail));
  }
  return res.json();
}

/**
 * Serial GET (latest sha) -> PUT writer with single retry on 409 Conflict.
 */
export async function putFileSerial(cfg, filePath, textContent, commitMessage, fetchImpl = fetch) {
  assertNoPhotoLeak(textContent, filePath);
  const encoded = utf8ToBase64(textContent);

  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await getRemoteFile(cfg, filePath, fetchImpl);
    const body = {
      message: commitMessage,
      content: encoded,
      branch: cfg.branch,
      ...(existing?.sha ? { sha: existing.sha } : {}),
    };

    const res = await fetchImpl(contentsUrl(cfg, filePath, false), {
      method: 'PUT',
      headers: authHeaders(cfg),
      body: JSON.stringify(body),
    });

    if (res.status === 409 && attempt === 0) {
      // Re-fetch latest sha and retry once cleanly
      continue;
    }

    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.json())?.message || '';
      } catch { /* ignore */ }
      throw new Error(friendlyGitHubError(res.status, detail));
    }

    return res.json();
  }
  throw new Error(`Could not write ${filePath} after conflict retry.`);
}

export async function testGitHubConnection(cfg, { fetchImpl = fetch } = {}) {
  if (!isGitHubConfigured(cfg)) {
    throw new Error('Fill in owner, repo, branch, and PAT first.');
  }
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/branches/${encodeURIComponent(cfg.branch)}`;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: authHeaders(cfg),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json())?.message || '';
    } catch { /* ignore */ }
    throw new Error(friendlyGitHubError(res.status, detail));
  }
  const branchInfo = await res.json();
  return {
    ok: true,
    repo: `${cfg.owner}/${cfg.repo}`,
    branch: branchInfo?.name || cfg.branch,
  };
}

let activeSyncPromise = null;

/**
 * Sync text-only `data/workouts.json` and `data/summary.md` SERIALLY to GitHub.
 * Never uploads photos or binary/base64 data.
 */
export async function syncToGitHub(db, cfg, { fetchImpl = fetch, isOnline } = {}) {
  if (!isGitHubConfigured(cfg)) {
    throw new Error('Configure GitHub owner, repo, branch, and PAT in Data settings first.');
  }
  const online = isOnline !== undefined
    ? Boolean(isOnline)
    : (typeof navigator === 'undefined' ? true : navigator.onLine);

  if (!online) {
    await setSyncMeta(db, {
      pending_changes: true,
      last_sync_status: 'offline',
      last_sync_error: 'Offline — queued to sync automatically when back online.',
    });
    return { synced: false, queued: true };
  }

  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  activeSyncPromise = (async () => {
    await setSyncMeta(db, { last_sync_status: 'syncing', last_sync_error: null });
    try {
      const workoutsJson = await buildGitHubWorkoutsJson(db);
      const summaryMd = await buildGitHubSummaryMarkdown(db);
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');

      // STRICTLY SERIAL: GET sha -> PUT workouts.json, THEN GET sha -> PUT summary.md
      await putFileSerial(
        cfg,
        'data/workouts.json',
        workoutsJson,
        `ironlog: update workouts.json (${stamp} UTC)`,
        fetchImpl
      );
      await putFileSerial(
        cfg,
        'data/summary.md',
        summaryMd,
        `ironlog: update summary.md (${stamp} UTC)`,
        fetchImpl
      );

      const syncedAt = new Date().toISOString();
      await setSyncMeta(db, {
        pending_changes: false,
        last_sync_at: syncedAt,
        last_sync_status: 'synced',
        last_sync_error: null,
      });
      return { synced: true, queued: false, synced_at: syncedAt };
    } catch (err) {
      await setSyncMeta(db, {
        pending_changes: true,
        last_sync_status: 'error',
        last_sync_error: err.message || 'Sync failed',
      });
      throw err;
    } finally {
      activeSyncPromise = null;
    }
  })();

  return activeSyncPromise;
}

/**
 * Safely restore workouts, routines, weekly schedule, and profile text/weights from GitHub.
 * ALWAYS keeps all local progress photos (`photo_data`) untouched on the phone!
 */
export async function restoreFromGitHub(db, cfg, { fetchImpl = fetch } = {}) {
  if (!isGitHubConfigured(cfg)) {
    throw new Error('Configure GitHub owner, repo, branch, and PAT first.');
  }
  const remote = await getRemoteFile(cfg, 'data/workouts.json', fetchImpl);
  if (!remote || !remote.content) {
    throw new Error('No data/workouts.json found in that repository/branch.');
  }

  const decoded = base64ToUtf8(remote.content);
  const payload = JSON.parse(decoded);
  const flatRecords = flattenBackupRecords(payload);
  if (!Array.isArray(flatRecords)) {
    throw new Error('Remote data/workouts.json is missing "workouts" or "records".');
  }

  const now = new Date().toISOString();
  let restoredSets = 0;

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
    db.sync_meta,
    async () => {
      // Snapshot existing local photos so they are 100% preserved across restore!
      const localCheckins = await db.profile_checkins.toArray();
      const preservedPhotos = new Map();
      for (const c of localCheckins) {
        if (c.photo_data) preservedPhotos.set(c.month_key, c.photo_data);
      }

      // Clear workout/routine/schedule tables for clean safe replace
      await Promise.all([
        db.workout_sets.clear(),
        db.workout_sessions.clear(),
        db.routine_exercises.clear(),
        db.weekly_schedule.clear(),
        db.routines.clear(),
      ]);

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
          const routineId = await db.routines.add({
            name: rName.slice(0, 80),
            nameLower: rLower.slice(0, 80),
            notes: String(rt.notes || '').slice(0, 500),
            created_at: now,
            updated_at: now,
          });
          if (Array.isArray(rt.exercises)) {
            const seen = new Set();
            const relRows = [];
            for (const item of rt.exercises) {
              const ex = await ensureEx(item?.exercise, item?.muscle_group, item?.equipment);
              if (!ex || seen.has(ex.id)) continue;
              seen.add(ex.id);
              const target = Number.parseInt(item.target_sets, 10);
              relRows.push({
                routine_id: routineId,
                exercise_id: ex.id,
                sort_order: relRows.length,
                target_sets: Number.isFinite(target) ? Math.min(20, Math.max(1, target)) : 3,
              });
            }
            if (relRows.length) await db.routine_exercises.bulkAdd(relRows);
          }
        }
      }

      if (Array.isArray(payload.weekly_schedule)) {
        for (const item of payload.weekly_schedule) {
          const dow = Number.parseInt(item?.day_of_week, 10);
          if (!Number.isFinite(dow) || dow < 0 || dow > 6) continue;
          const rName = String(item?.routine_name || '').trim().toLowerCase();
          const r = await db.routines.where('nameLower').equals(rName).first();
          if (r) await db.weekly_schedule.put({ day_of_week: dow, routine_id: r.id });
        }
      }

      const sessByDate = new Map();
      const workoutMetaByDate = new Map(
        Array.isArray(payload.workouts) ? payload.workouts.map((w) => [w.workout_date, w]) : []
      );

      for (const rec of flatRecords) {
        if (!rec || typeof rec !== 'object') continue;
        const date = assertIsoDate(rec.workout_date, 'workout_date');
        const ex = await ensureEx(rec.exercise, rec.muscle_group, rec.equipment);
        if (!ex) continue;

        let sess = sessByDate.get(date);
        if (!sess) {
          const meta = workoutMetaByDate.get(date);
          const title = String(rec.session_title || meta?.title || '').trim().slice(0, 80);
          const matchingRoutine = title
            ? await db.routines.where('nameLower').equals(title.toLowerCase()).first()
            : null;
          const id = await db.workout_sessions.add({
            workout_date: date,
            title,
            notes: String(meta?.notes || '').trim().slice(0, 1000),
            routine_id: matchingRoutine ? matchingRoutine.id : null,
            created_at: now,
            updated_at: now,
          });
          sess = { id, workout_date: date };
          sessByDate.set(date, sess);
        }

        const weightKg = Number.isFinite(Number(rec.weight_kg))
          ? round2(Number(rec.weight_kg))
          : toStorageKg(rec.weight_lbs || 0, 'lbs');
        const reps = Math.max(0, Number.parseInt(rec.reps, 10) || 0);
        const setNum = Math.max(1, Number.parseInt(rec.set_number, 10) || 1);

        await db.workout_sets.add({
          session_id: sess.id,
          exercise_id: ex.id,
          set_number: setNum,
          reps,
          weight_kg: weightKg,
          is_warmup: rec.is_warmup ? 1 : 0,
          notes: String(rec.notes || '').slice(0, 300),
          created_at: now,
        });
        restoredSets += 1;
      }

      const unit = payload.settings?.weight_unit;
      if (unit === 'kg' || unit === 'lbs') {
        await db.settings.put({ key: 'weight_unit', value: unit });
      }

      // Restore profile name & monthly weights/notes while keeping ALL local photos untouched
      const handledMonths = new Set();
      if (payload.profile && typeof payload.profile === 'object') {
        if (typeof payload.profile.name === 'string') {
          await db.settings.put({ key: 'profile_name', value: payload.profile.name.trim().slice(0, 60) });
        }
        if (Array.isArray(payload.profile.checkins)) {
          for (const c of payload.profile.checkins) {
            if (!c || typeof c !== 'object') continue;
            let month;
            try { month = assertMonthKey(c.month_key); } catch { continue; }
            handledMonths.add(month);
            const weightKg = c.weight_kg !== null && c.weight_kg !== undefined && Number.isFinite(Number(c.weight_kg))
              ? round2(Number(c.weight_kg))
              : null;
            const photoData = preservedPhotos.get(month) ?? null;
            await db.profile_checkins.put({
              month_key: month,
              weight_kg: weightKg,
              photo_data: photoData,
              notes: String(c.notes || '').trim().slice(0, 500),
              updated_at: now,
            });
          }
        }
      }
      // Keep any local photo-only months that weren't present in GitHub JSON
      for (const [month, photoData] of preservedPhotos.entries()) {
        if (handledMonths.has(month)) continue;
        const existingLocal = await db.profile_checkins.get(month);
        if (!existingLocal) {
          await db.profile_checkins.put({
            month_key: month,
            weight_kg: null,
            photo_data: photoData,
            notes: '',
            updated_at: now,
          });
        }
      }

      await db.sync_meta.bulkPut([
        { key: 'pending_changes', value: false },
        { key: 'last_sync_at', value: now },
        { key: 'last_sync_status', value: 'synced' },
        { key: 'last_sync_error', value: null },
      ]);
    }
  );

  return {
    restored_sets: restoredSets,
    restored_routines: Array.isArray(payload.routines) ? payload.routines.length : 0,
    preserved_photos: (await db.profile_checkins.toArray()).filter((c) => c.photo_data).length,
  };
}

/**
 * Create a debounced auto-sync controller for browser lifecycle (`online` event + dirty writes).
 */
export function createAutoSyncController(db, { onStatusChange } = {}) {
  let timer = null;

  const notify = async () => {
    if (!onStatusChange) return;
    try {
      onStatusChange(await getSyncMeta(db));
    } catch { /* ignore */ }
  };

  const flushIfDue = async () => {
    const cfg = loadGitHubConfig();
    if (!isGitHubConfigured(cfg) || !cfg.autoSync) return;
    const meta = await getSyncMeta(db);
    if (!meta.pending_changes) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      await setSyncMeta(db, { last_sync_status: 'offline' });
      await notify();
      return;
    }
    try {
      await syncToGitHub(db, cfg);
    } catch {
      // error is saved in sync_meta
    } finally {
      await notify();
    }
  };

  const schedule = (delayMs = 4000) => {
    clearTimeout(timer);
    notify();
    timer = setTimeout(flushIfDue, delayMs);
  };

  return { schedule, flushIfDue, notify };
}
