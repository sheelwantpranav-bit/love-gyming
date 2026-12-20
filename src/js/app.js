import '../css/styles.css';
import { createIronLogDb, ensureSeeded, MUSCLE_GROUPS } from '../db/database.js';
import {
  addSet,
  buildLocalJsonBackup,
  buildProfileCsv,
  buildWorkoutCsv,
  createExercise,
  createRoutine,
  deleteExercise,
  deleteProfileCheckin,
  deleteRoutine,
  deleteSession,
  deleteSet,
  getDatabaseStats,
  getExerciseHistory,
  getProfile,
  getSessionByDate,
  getSettings,
  getSyncMeta,
  getWeeklySchedule,
  importLocalJsonBackup,
  listExercises,
  listRoutines,
  listSessions,
  replaceRoutineExercises,
  setOnDirtyListener,
  setSessionRoutine,
  updateExercise,
  updateProfileName,
  updateRoutine,
  updateSession,
  updateSet,
  updateSettings,
  updateWeeklySchedule,
  upsertProfileCheckin,
} from '../db/queries.js';
import {
  createAutoSyncController,
  isGitHubConfigured,
  loadGitHubConfig,
  restoreFromGitHub,
  saveGitHubConfig,
  syncToGitHub,
  testGitHubConnection,
} from '../sync/github.js';
import { renderLineChart } from './chart.js';
import {
  escapeHtml,
  formatBytes,
  formatDisplayDate,
  formatNumber,
  formatVolume,
  formatWeight,
  shiftIsoDate,
  toLocalIsoDate,
  weightFromKg,
} from './units.js';

const db = createIronLogDb();

function loadFinishedKeys() {
  try {
    const raw = localStorage.getItem('ironlog_finished_v1');
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveFinishedKeys() {
  try {
    localStorage.setItem('ironlog_finished_v1', JSON.stringify([...state.finishedKeys]));
  } catch {
    // ignore storage quota errors
  }
}

const SWIPE_TABS = ['log', 'plan', 'history', 'progress', 'data'];
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const state = {
  tab: 'log',
  lastMainTab: 'log',
  unit: 'kg',
  muscleGroups: MUSCLE_GROUPS,
  exercises: [],
  routines: [],
  schedule: [],
  selectedDate: toLocalIsoDate(),
  session: null,
  draftExerciseIdsByDate: new Map(),
  skippedExerciseIdsByDate: new Map(),
  extraSetExpanded: new Set(),
  finishedKeys: loadFinishedKeys(),
  pickerMode: 'log',
  pickerMuscle: 'All',
  pickerSearch: '',
  routineDraft: { id: null, name: '', notes: '', exercises: [] },
  lastLoggedSetId: null,
  historyFilters: { from: '', to: '', exercise_id: '', preset: 'all' },
  historySessions: [],
  progressExerciseId: null,
  progressMetric: 'max_weight',
  progressData: null,
  exportFilters: { from: '', to: '', exercise_id: '' },
  stats: null,
  syncMeta: { pending_changes: false, last_sync_at: null, last_sync_status: 'idle', last_sync_error: null },
  profile: null,
  checkinMonth: toLocalIsoDate().slice(0, 7),
  checkinDraftPhoto: undefined,
  patVisible: false,
};

const autoSync = createAutoSyncController(db, {
  onStatusChange: (meta) => {
    state.syncMeta = meta;
    updateHeaderStatus();
    const pill = document.getElementById('ghStatusPill');
    const errEl = document.getElementById('ghStatusDetail');
    if (pill) {
      const info = formatSyncBadge(meta);
      pill.textContent = info.label;
      pill.className = `gh-status-pill ${info.cls}`;
    }
    if (errEl) {
      errEl.textContent = formatSyncDetail(meta);
    }
  },
});

/* ---------- Toast & File Download ---------- */
let toastTimer = null;
function showToast(message, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3000);
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function todayFileStamp() {
  return toLocalIsoDate();
}

/* ---------- Sync Status Formatting ---------- */
function formatSyncBadge(meta) {
  const cfg = loadGitHubConfig();
  if (!isGitHubConfigured(cfg)) {
    return { label: navigator.onLine ? 'Local only' : 'Offline · Local', cls: '' };
  }
  if (!navigator.onLine) {
    return {
      label: meta.pending_changes ? 'Offline · Queued' : 'Offline',
      cls: 'offline',
    };
  }
  if (meta.last_sync_status === 'syncing') return { label: 'Syncing...', cls: 'pending' };
  if (meta.last_sync_status === 'error') return { label: 'Sync error', cls: 'error' };
  if (meta.pending_changes) return { label: 'Pending sync', cls: 'pending' };
  if (meta.last_sync_at) return { label: 'Synced', cls: 'synced' };
  return { label: 'Ready to sync', cls: '' };
}

function formatSyncDetail(meta) {
  if (meta.last_sync_status === 'error' && meta.last_sync_error) {
    return meta.last_sync_error;
  }
  if (meta.last_sync_at) {
    const dt = new Date(meta.last_sync_at);
    return `Last synced: ${dt.toLocaleString()}${meta.pending_changes ? ' (new changes queued)' : ''}`;
  }
  if (meta.pending_changes) return 'Changes saved locally — waiting to sync.';
  return 'Not synced yet.';
}

function updateHeaderStatus() {
  const el = document.getElementById('connectionStatus');
  if (!el) return;
  const info = formatSyncBadge(state.syncMeta);
  const offline = !navigator.onLine || info.cls === 'error' || info.cls === 'offline';
  el.innerHTML = `<span class="status-dot" aria-hidden="true"></span>${escapeHtml(info.label)}`;
  el.classList.toggle('offline', offline);
}

/* ---------- Dialogs & Helpers ---------- */
function setupDialogs() {
  document.querySelectorAll('dialog.sheet-dialog').forEach((dialog) => {
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const isContent =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!isContent) dialog.close();
      });
    }
  });

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDialog)?.close();
    });
  });
}

function populateMuscleSelect(selectEl, selected = 'Other') {
  selectEl.innerHTML = state.muscleGroups
    .map((g) => `<option value="${escapeHtml(g)}"${g === selected ? ' selected' : ''}>${escapeHtml(g)}</option>`)
    .join('');
}

function muscleBadgeClass(muscleGroup) {
  const slug = String(muscleGroup || 'other').toLowerCase().trim();
  const valid = ['chest', 'back', 'legs', 'shoulders', 'arms', 'core', 'cardio'];
  return valid.includes(slug) ? `mg-${slug}` : 'mg-other';
}

function getInitials(name) {
  const clean = String(name || '').trim();
  if (!clean) return 'Me';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function updateHeaderAvatar() {
  const btn = document.getElementById('profileOpenBtn');
  const slot = document.getElementById('headerAvatarContent');
  if (!btn || !slot) return;
  btn.classList.toggle('active', state.tab === 'profile');
  if (state.profile?.latest_photo) {
    slot.innerHTML = `<img src="${escapeHtml(state.profile.latest_photo)}" alt="Profile">`;
  } else {
    slot.textContent = getInitials(state.profile?.name);
  }
}

function formatMonthLabel(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || '';
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function formatMonthShort(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || '';
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short', year: '2-digit' });
}

/* ---------- Client-side Photo Compression (max 1200px, JPEG, strictly local) ---------- */
function compressImageToDataUrl(file, maxWidth = 1200, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Unsupported or corrupted image file'));
      img.onload = () => {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* ---------- Data Loading (100% Local IndexedDB via Dexie) ---------- */
async function refreshExercises() {
  state.exercises = await listExercises(db);
  if (!state.progressExerciseId && state.exercises.length) {
    const withData = state.exercises.find((e) => e.total_sets > 0);
    state.progressExerciseId = (withData || state.exercises[0]).id;
  }
}

async function refreshRoutinesAndSchedule() {
  const [routines, schedule] = await Promise.all([
    listRoutines(db),
    getWeeklySchedule(db),
  ]);
  state.routines = routines;
  state.schedule = schedule;
}

async function refreshProfile() {
  state.profile = await getProfile(db);
  updateHeaderAvatar();
}

async function loadLogDate(date = state.selectedDate) {
  state.selectedDate = date;
  state.session = await getSessionByDate(db, date);
  renderLogView();
}

async function loadPlanView() {
  await refreshRoutinesAndSchedule();
  renderPlanView();
}

async function loadHistory() {
  state.historySessions = await listSessions(db, {
    from: state.historyFilters.from,
    to: state.historyFilters.to,
    exercise_id: state.historyFilters.exercise_id,
    limit: 200,
  });
  renderHistoryView();
}

async function loadProgress() {
  if (!state.progressExerciseId && state.exercises.length) {
    state.progressExerciseId = state.exercises[0].id;
  }
  if (!state.progressExerciseId) {
    state.progressData = null;
    renderProgressView();
    return;
  }
  state.progressData = await getExerciseHistory(db, state.progressExerciseId);
  renderProgressView();
}

async function loadDataView() {
  const [stats, syncMeta] = await Promise.all([getDatabaseStats(db), getSyncMeta(db)]);
  state.stats = stats;
  state.syncMeta = syncMeta;
  renderDataView();
}

async function loadProfileView() {
  await refreshProfile();
  renderProfileView();
}

/* ---------- Interactive Swipe Pager Controller ---------- */
function setPagerProgress(progress, animate = true) {
  const track = document.getElementById('pagerTrack');
  const pill = document.getElementById('navPillIndicator');
  if (track) {
    track.classList.toggle('animating', animate);
    track.style.transform = `translate3d(${-progress * 100}%, 0, 0)`;
  }
  if (pill) {
    pill.classList.toggle('animating', animate);
    pill.style.transform = `translate3d(${progress * 100}%, 0, 0)`;
  }
}

function updateNavActiveState(tab) {
  const isProfile = tab === 'profile';
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    const active = !isProfile && btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.getElementById('profileOpenBtn')?.classList.toggle('active', isProfile);
  document.getElementById('navPillIndicator')?.classList.toggle('profile-open', isProfile);
  const profileEl = document.getElementById('view-profile');
  if (profileEl) profileEl.hidden = !isProfile;
}

async function refreshTabData(tab) {
  try {
    if (tab === 'log') await loadLogDate(state.selectedDate);
    if (tab === 'plan') await loadPlanView();
    if (tab === 'history') await loadHistory();
    if (tab === 'progress') await loadProgress();
    if (tab === 'data') await loadDataView();
    if (tab === 'profile') await loadProfileView();
    updateHeaderStatus();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function switchTab(tab, { animate = true } = {}) {
  state.tab = tab;
  if (SWIPE_TABS.includes(tab)) {
    state.lastMainTab = tab;
    setPagerProgress(SWIPE_TABS.indexOf(tab), animate);
  }
  updateNavActiveState(tab);
  await refreshTabData(tab);
}

function setupSwipePager() {
  const viewport = document.getElementById('mainContent');
  const track = document.getElementById('pagerTrack');
  if (!viewport || !track) return;

  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let lastDx = 0;
  let lastDy = 0;
  let axis = null;
  let active = false;
  let width = 1;

  viewport.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || document.querySelector('dialog[open]')) {
      active = false;
      return;
    }
    if (state.tab === 'profile') {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startTime = performance.now();
      lastDx = 0;
      lastDy = 0;
      axis = 'profile';
      active = true;
      return;
    }
    if (e.target.closest('input, textarea, select, .filter-chips, .picker-list')) {
      active = false;
      return;
    }
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    startTime = performance.now();
    lastDx = 0;
    lastDy = 0;
    axis = null;
    width = Math.max(1, viewport.clientWidth);
    active = true;
  }, { passive: true });

  viewport.addEventListener('touchmove', (e) => {
    if (!active || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;

    if (axis === 'profile') {
      lastDx = dx;
      lastDy = dy;
      return;
    }
    if (!axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      axis = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'x' : 'y';
      if (axis === 'y') {
        active = false;
        return;
      }
    }
    if (axis === 'x') {
      e.preventDefault();
      const idx = SWIPE_TABS.indexOf(state.tab);
      let effectiveDx = dx;
      if ((idx === 0 && dx > 0) || (idx === SWIPE_TABS.length - 1 && dx < 0)) {
        effectiveDx = dx * 0.3;
      }
      lastDx = dx;
      const progress = Math.max(-0.35, Math.min(SWIPE_TABS.length - 0.65, idx - effectiveDx / width));
      setPagerProgress(progress, false);
    }
  }, { passive: false });

  const finishDrag = () => {
    if (!active) return;
    active = false;
    if (axis === 'profile') {
      if (lastDx > 80 && Math.abs(lastDx) > Math.abs(lastDy) * 1.6) {
        switchTab(state.lastMainTab || 'log');
      }
      return;
    }
    if (axis !== 'x') return;

    const idx = SWIPE_TABS.indexOf(state.tab);
    const dt = Math.max(16, performance.now() - startTime);
    const velocity = lastDx / dt;
    const threshold = width * 0.22;

    let targetIdx = idx;
    if ((lastDx < -threshold || velocity < -0.32) && idx < SWIPE_TABS.length - 1) targetIdx = idx + 1;
    else if ((lastDx > threshold || velocity > 0.32) && idx > 0) targetIdx = idx - 1;

    const targetTab = SWIPE_TABS[targetIdx];
    const changed = targetTab !== state.tab;
    state.tab = targetTab;
    state.lastMainTab = targetTab;
    setPagerProgress(targetIdx, true);
    updateNavActiveState(targetTab);
    if (changed) refreshTabData(targetTab);
  };

  viewport.addEventListener('touchend', finishDrag, { passive: true });
  viewport.addEventListener('touchcancel', finishDrag, { passive: true });
}

/* ---------- 7-Dot Weekly Streak Strip ---------- */
function buildWeekStripHtml(wp) {
  if (!wp?.week_start) return '';
  const labels = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  const dowOrder = [1, 2, 3, 4, 5, 6, 0];
  const completedSet = new Set(wp.completed_dates || []);
  const scheduledSet = new Set(wp.scheduled_days_of_week || []);
  const todayIso = toLocalIsoDate();

  const cells = labels.map((lbl, idx) => {
    const iso = shiftIsoDate(wp.week_start, idx);
    const dow = dowOrder[idx];
    const isDone = completedSet.has(iso);
    const isScheduled = scheduledSet.has(dow);
    const isToday = iso === todayIso;
    const dotClasses = ['week-dot'];
    if (isDone) dotClasses.push('done');
    else if (isScheduled) dotClasses.push('scheduled');
    if (isToday) dotClasses.push('today-ring');

    return `
      <div class="week-dot-cell" title="${escapeHtml(iso)}${isDone ? ' · Logged' : isScheduled ? ' · Scheduled' : ' · Rest'}">
        <span class="week-dot-lbl${isToday ? ' today' : ''}">${lbl}</span>
        <span class="${dotClasses.join(' ')}">${isDone ? '✓' : ''}</span>
      </div>
    `;
  });

  return `<div class="week-strip" aria-label="Weekly workout streak progress">${cells.join('')}</div>`;
}

/* ---------- Render: Log (Today) View ---------- */
function getSkippedSet(date) {
  let set = state.skippedExerciseIdsByDate.get(date);
  if (!set) {
    set = new Set();
    state.skippedExerciseIdsByDate.set(date, set);
  }
  return set;
}

function getCombinedExerciseCards() {
  const skipped = getSkippedSet(state.selectedDate);
  const baseExercises = (state.session?.exercises || []).filter(
    (g) => !(g.sets.length === 0 && skipped.has(g.exercise_id))
  );
  const presentIds = new Set(baseExercises.map((g) => g.exercise_id));
  const draftIds = state.draftExerciseIdsByDate.get(state.selectedDate) || [];
  const cards = [...baseExercises];

  for (const exId of draftIds) {
    if (presentIds.has(exId)) continue;
    const ex = state.exercises.find((e) => e.id === exId);
    if (!ex) continue;
    cards.push({
      exercise_id: ex.id,
      exercise_name: ex.name,
      muscle_group: ex.muscle_group,
      equipment: ex.equipment,
      sets: [],
      last_sets: [],
      last_performance: ex.pr_weight_kg
        ? { workout_date: ex.last_date, weight_kg: ex.pr_weight_kg, reps: null }
        : null,
      target_sets: null,
      from_routine: false,
      is_draft: true,
    });
  }
  return cards;
}

function formatPrevPair(prevSet) {
  if (!prevSet) return '—';
  return `${formatNumber(weightFromKg(prevSet.weight_kg, state.unit))}×${prevSet.reps}`;
}

function buildPendingSetRowsHtml(group) {
  const workingLogged = group.sets.filter((s) => !s.is_warmup).length;
  const targetSets = group.target_sets || 0;
  const remaining = Math.max(0, targetSets - workingLogged);
  if (remaining === 0) return '';

  const lastSets = Array.isArray(group.last_sets) ? group.last_sets : [];
  const rows = [];

  for (let i = 0; i < remaining; i++) {
    const displaySetNum = workingLogged + i + 1;
    // Strict PREV match from prior session only (never today)
    const matchingPrev = lastSets[displaySetNum - 1] || null;
    const prevPillHtml = matchingPrev
      ? `<button type="button" class="pending-prev-btn" data-fill-weight="${escapeHtml(weightFromKg(matchingPrev.weight_kg, state.unit))}" data-fill-reps="${matchingPrev.reps}">PREV ${escapeHtml(formatPrevPair(matchingPrev))}</button>`
      : '';

    rows.push(`
      <div class="pending-set-wrap">
        <form class="pending-set-row" data-quick-add-exercise="${group.exercise_id}">
          <span class="pending-set-num">${displaySetNum}</span>
          <input type="number" name="weight" class="text-input" step="any" min="0" inputmode="decimal" placeholder="${state.unit}" aria-label="Set ${displaySetNum} weight in ${state.unit}" required>
          <input type="number" name="reps" class="text-input" step="1" min="0" inputmode="numeric" placeholder="reps" aria-label="Set ${displaySetNum} reps" required>
          <button type="submit" class="btn btn-primary pending-log-btn">Log</button>
        </form>
        ${prevPillHtml}
      </div>
    `);
  }

  return `
    <div class="pending-headers">
      <span>Set</span>
      <span>${state.unit}</span>
      <span>Reps</span>
      <span></span>
    </div>
    <div class="pending-sets-list">
      ${rows.join('')}
    </div>
  `;
}

function renderLogView() {
  const container = document.getElementById('view-log');
  const session = state.session || {
    workout_date: state.selectedDate,
    title: '',
    notes: '',
    exercise_count: 0,
    total_sets: 0,
    working_sets: 0,
    total_volume_kg: 0,
    exercises: [],
    effective_routine: null,
    scheduled_routine: null,
    has_routine_diff: false,
  };
  const cards = getCombinedExerciseCards();
  const effectiveRoutine = session.effective_routine;
  const skipped = getSkippedSet(state.selectedDate);
  const draftIds = state.draftExerciseIdsByDate.get(state.selectedDate) || [];
  const hasDayRoutineDiff = Boolean(
    effectiveRoutine &&
    (session.has_routine_diff ||
      skipped.size > 0 ||
      draftIds.some((id) => !session.exercises.some((e) => e.from_routine && e.exercise_id === id)))
  );

  const bannerHtml = effectiveRoutine
    ? `
      <div class="routine-banner">
        <div>
          <div class="routine-banner-title">${escapeHtml(effectiveRoutine.name)}</div>
          <div class="routine-banner-sub">${effectiveRoutine.source === 'session' ? 'Custom for this date' : `Scheduled for ${escapeHtml(session.day_name || 'today')}`}</div>
        </div>
        <div class="routine-banner-actions">
          ${hasDayRoutineDiff ? `<button type="button" class="btn btn-secondary btn-sm" id="updateRoutineFromDayBtn">Update routine</button>` : ''}
          <button type="button" class="btn btn-secondary btn-sm" id="switchRoutineBtn">Switch</button>
        </div>
      </div>
    `
    : `
      <div class="routine-banner rest">
        <div>
          <div class="routine-banner-title">${escapeHtml(session.day_name || 'No routine assigned')} — Rest / Open Day</div>
          <div class="routine-banner-sub">Assign weekly days in Plan, or load a routine now.</div>
        </div>
        <div class="routine-banner-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="switchRoutineBtn">Load Routine</button>
        </div>
      </div>
    `;

  const cardsHtml = cards.length
    ? cards
        .map((group) => {
          const workingLogged = group.sets.filter((s) => !s.is_warmup).length;
          const targetSets = group.target_sets || 0;
          const pendingHtml = buildPendingSetRowsHtml(group);
          const hasPending = pendingHtml.length > 0;
          const expandKey = `${state.selectedDate}:${group.exercise_id}`;
          const showQuickAdd = !hasPending || state.extraSetExpanded.has(expandKey);
          const canSkip = group.sets.length === 0;
          const isFinished = state.finishedKeys.has(expandKey) && group.sets.length > 0;
          const isComplete = targetSets > 0 && workingLogged >= targetSets;

          if (isFinished) {
            const workingSetsList = group.sets.filter((s) => !s.is_warmup);
            const bestSet = (workingSetsList.length ? workingSetsList : group.sets).reduce(
              (best, s) =>
                !best || s.weight_kg > best.weight_kg || (s.weight_kg === best.weight_kg && s.reps > best.reps)
                  ? s
                  : best,
              null
            );
            const bestText = bestSet
              ? ` · best ${formatNumber(weightFromKg(bestSet.weight_kg, state.unit))}${state.unit} × ${bestSet.reps}`
              : '';
            const setCountLabel = targetSets > 0
              ? `${workingLogged}/${targetSets} sets`
              : `${group.sets.length} set${group.sets.length === 1 ? '' : 's'}`;

            return `
              <article class="card card-finished-mini" data-toggle-finish="${escapeHtml(expandKey)}" role="button" tabindex="0" aria-label="Expand ${escapeHtml(group.exercise_name)}">
                <div class="finished-mini-left">
                  <span class="finished-check-dot" aria-hidden="true">✓</span>
                  <div style="min-width:0;">
                    <h3 class="finished-mini-title">${escapeHtml(group.exercise_name)}</h3>
                    <div class="finished-mini-sub">${escapeHtml(setCountLabel + bestText)}</div>
                  </div>
                </div>
                <button type="button" class="set-edit-btn" data-toggle-finish="${escapeHtml(expandKey)}">Open</button>
              </article>
            `;
          }

          const rowsHtml = group.sets.length
            ? `
              <table class="sets-table">
                <thead>
                  <tr>
                    <th>Set</th>
                    <th>PREV</th>
                    <th>Weight</th>
                    <th>Reps</th>
                    <th style="text-align:right">Edit</th>
                  </tr>
                </thead>
                <tbody>
                  ${group.sets
                    .map((s) => {
                      const prevLabel = s.is_warmup
                        ? '—'
                        : s.prev
                          ? s.beat_prev
                            ? `<span class="prev-beat-pill">▲ ${escapeHtml(formatPrevPair(s.prev))}</span>`
                            : `<span class="prev-cell">${escapeHtml(formatPrevPair(s.prev))}</span>`
                          : `<span class="prev-cell">—</span>`;

                      return `
                        <tr class="${s.is_warmup ? 'warmup-row' : ''}${s.beat_prev ? ' beat-prev-row' : ''}${s.id === state.lastLoggedSetId ? ' set-just-logged' : ''}">
                          <td><span class="set-num${s.is_warmup ? ' warmup' : ''}">${s.is_warmup ? 'W' : s.set_number}</span></td>
                          <td>${prevLabel}</td>
                          <td><strong>${formatNumber(weightFromKg(s.weight_kg, state.unit))}</strong> ${state.unit}</td>
                          <td><strong>${s.reps}</strong></td>
                          <td style="text-align:right">
                            <button type="button" class="set-edit-btn" data-edit-set="${s.id}">Edit</button>
                          </td>
                        </tr>
                      `;
                    })
                    .join('')}
                </tbody>
              </table>
            `
            : hasPending
              ? ''
              : `<p class="muted">No sets logged yet — enter weight and reps below.</p>`;

          const nextPrevSet = !hasPending && Array.isArray(group.last_sets)
            ? group.last_sets[workingLogged] || null
            : null;
          const quickPrevPill = nextPrevSet
            ? `<button type="button" class="pending-prev-btn" style="margin-top:8px;" data-fill-weight="${escapeHtml(weightFromKg(nextPrevSet.weight_kg, state.unit))}" data-fill-reps="${nextPrevSet.reps}">PREV ${escapeHtml(formatPrevPair(nextPrevSet))}</button>`
            : '';

          const quickAddHtml = showQuickAdd
            ? `
              <div class="pending-set-wrap">
                ${quickPrevPill}
                <form class="quick-add-form" data-quick-add-exercise="${group.exercise_id}">
                  <label class="field">
                    <span>Weight (${state.unit})</span>
                    <input type="number" name="weight" class="text-input" step="any" min="0" inputmode="decimal" placeholder="0" required>
                  </label>
                  <label class="field">
                    <span>Reps</span>
                    <input type="number" name="reps" class="text-input" step="1" min="0" inputmode="numeric" placeholder="10" required>
                  </label>
                  <button type="submit" class="btn btn-primary quick-add-btn">+ Set</button>
                </form>
              </div>
            `
            : `
              <div class="extra-set-bar">
                <span class="muted">${workingLogged}/${targetSets} target sets logged</span>
                <button type="button" class="skip-btn" data-expand-extra="${escapeHtml(expandKey)}">+ Extra Set</button>
              </div>
            `;

          const pct = targetSets > 0 ? Math.min(100, Math.round((workingLogged / targetSets) * 100)) : 0;
          const progressBarHtml = targetSets > 0
            ? `<div class="ex-progress-track" role="progressbar" aria-valuenow="${workingLogged}" aria-valuemin="0" aria-valuemax="${targetSets}"><div class="ex-progress-fill" style="width:${pct}%"></div></div>`
            : '';

          const finishBtnHtml = group.sets.length > 0
            ? `
              <div class="finish-ex-bar">
                <button type="button" class="btn ${isComplete ? 'btn-primary' : 'btn-secondary'} btn-sm finish-ex-btn" data-toggle-finish="${escapeHtml(expandKey)}">✓ Finished</button>
              </div>
            `
            : '';

          return `
            <article class="card${isComplete ? ' card-complete' : ''}">
              <div class="card-header">
                <div>
                  <h3 class="card-title">${escapeHtml(group.exercise_name)}</h3>
                  <div style="margin-top:4px;"><span class="badge ${muscleBadgeClass(group.muscle_group)}">${escapeHtml(group.muscle_group)}</span></div>
                </div>
                <div class="card-header-right">
                  ${targetSets ? `<span class="badge badge-accent">${isComplete ? '✓ ' : ''}${workingLogged}/${targetSets}</span>` : `<span class="badge">${escapeHtml(group.equipment || 'Free')}</span>`}
                  ${canSkip ? `<button type="button" class="skip-btn" data-skip-ex="${group.exercise_id}">Skip</button>` : ''}
                </div>
              </div>
              ${progressBarHtml}
              ${rowsHtml}
              ${pendingHtml}
              ${quickAddHtml}
              ${finishBtnHtml}
            </article>
          `;
        })
        .join('')
    : `
      <div class="empty-state">
        <h3>${effectiveRoutine ? 'All routine exercises skipped for today' : 'No exercises for this day yet'}</h3>
        <p>${effectiveRoutine ? 'Tap <strong>+ Add Exercise</strong> or switch routines.' : 'Set up weekly routines in the <strong>Plan</strong> tab so exercises load automatically, or tap <strong>+ Add Exercise</strong> below.'}</p>
      </div>
    `;

  const wp = session.weekly_progress || { completed_days: 0, scheduled_days: 0 };
  const streakValue = wp.scheduled_days > 0 ? `${wp.completed_days}/${wp.scheduled_days}` : `${wp.completed_days}d`;
  const streakLabel = wp.scheduled_days > 0 ? 'Week Streak' : 'This Week';

  const lastSession = session.last_routine_session;
  const lastSessionCardHtml = effectiveRoutine
    ? lastSession
      ? `
        <details class="card last-session-card">
          <summary class="last-session-summary">
            <div>
              <div class="last-session-title">Last session: ${escapeHtml(lastSession.title)}</div>
              <div class="card-sub">${escapeHtml(formatDisplayDate(lastSession.workout_date))} · ${lastSession.working_sets} set(s) — tap to see targets</div>
            </div>
            <span class="last-session-chevron" aria-hidden="true">▼</span>
          </summary>
          <div class="last-session-body">
            ${lastSession.exercises
              .map(
                (ex) => `
                  <div class="history-ex-block">
                    <div class="history-ex-title">${escapeHtml(ex.exercise_name)}</div>
                    <div class="history-set-pills">
                      ${ex.sets
                        .map(
                          (s) =>
                            `<span class="set-pill${s.is_warmup ? ' warmup' : ''}">${s.is_warmup ? 'W' : s.set_number}: ${formatNumber(weightFromKg(s.weight_kg, state.unit))}${state.unit} × ${s.reps}</span>`
                        )
                        .join('')}
                    </div>
                  </div>
                `
              )
              .join('')}
          </div>
        </details>
      `
      : `
        <div class="card last-session-card" style="padding:10px 14px;">
          <div class="card-sub">No previous session recorded for <strong>${escapeHtml(effectiveRoutine.name)}</strong> yet. After today, your numbers will appear here next time.</div>
        </div>
      `
    : '';

  container.innerHTML = `
    <div class="date-bar">
      <button type="button" class="icon-btn" id="prevDayBtn" aria-label="Previous day">‹</button>
      <div class="date-center">
        <span class="date-label">${escapeHtml(formatDisplayDate(state.selectedDate))}</span>
        <span class="date-sub">${escapeHtml(state.selectedDate)} · tap to pick date</span>
        <input type="date" class="date-native-input" id="logDatePicker" value="${escapeHtml(state.selectedDate)}" aria-label="Pick workout date">
      </div>
      <button type="button" class="icon-btn" id="nextDayBtn" aria-label="Next day">›</button>
    </div>

    ${bannerHtml}

    <div class="kpi-grid">
      <div class="kpi-box">
        <span class="kpi-val">${session.exercise_count}</span>
        <span class="kpi-lbl">Exercises</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-val">${session.working_sets}</span>
        <span class="kpi-lbl">Work Sets</span>
      </div>
      <div class="kpi-box kpi-box-streak${wp.completed_days > 0 ? ' lit' : ''}">
        <span class="kpi-val accent streak-val-row">
          <svg class="streak-flame${wp.completed_days > 0 ? ' lit' : ''}" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 2.2c.6 2.8 3.2 4.6 4.7 6.8 1.5 2.2 1.8 4.4 1.1 6.7-.9 3.1-3.6 5.3-6.8 5.3-3.5 0-6.5-2.6-6.9-6.2-.3-2.5.8-4.7 2.4-6.3.2 1.6 1 2.7 2.2 3.1-.5-2.4.3-6.3 3.3-9.4z"/>
          </svg>
          <span>${escapeHtml(streakValue)}</span>
        </span>
        <span class="kpi-lbl">${escapeHtml(streakLabel)}</span>
      </div>
    </div>

    ${buildWeekStripHtml(wp)}

    ${lastSessionCardHtml}

    ${
      session.id
        ? `
          <div class="session-meta-bar" id="sessionMetaTrigger" role="button" tabindex="0">
            <div>
              <strong>${escapeHtml(session.title || 'Add workout title or notes')}</strong>
              ${session.notes ? `<div class="card-sub">${escapeHtml(session.notes)}</div>` : ''}
            </div>
            <span class="badge">Edit</span>
          </div>
        `
        : ''
    }

    ${cardsHtml}

    <button type="button" class="btn btn-primary btn-full" id="openPickerBtn">+ Add Exercise</button>
  `;

  document.getElementById('prevDayBtn').addEventListener('click', () => {
    loadLogDate(shiftIsoDate(state.selectedDate, -1));
  });
  document.getElementById('nextDayBtn').addEventListener('click', () => {
    loadLogDate(shiftIsoDate(state.selectedDate, 1));
  });
  document.getElementById('logDatePicker').addEventListener('change', (e) => {
    if (e.target.value) loadLogDate(e.target.value);
  });
  document.getElementById('openPickerBtn').addEventListener('click', () => openExercisePicker('log'));
  document.getElementById('switchRoutineBtn')?.addEventListener('click', openSwitchRoutineDialog);

  document.getElementById('updateRoutineFromDayBtn')?.addEventListener('click', async () => {
    if (!effectiveRoutine) return;
    if (!confirm(`Update "${effectiveRoutine.name}" to match today's exercise list for future weeks?`)) return;
    try {
      const updatedItems = cards.map((c) => ({
        exercise_id: c.exercise_id,
        target_sets: c.target_sets || Math.max(1, c.sets.filter((s) => !s.is_warmup).length || 3),
      }));
      await replaceRoutineExercises(db, effectiveRoutine.id, updatedItems);
      state.skippedExerciseIdsByDate.delete(state.selectedDate);
      state.draftExerciseIdsByDate.delete(state.selectedDate);
      await Promise.all([refreshRoutinesAndSchedule(), loadLogDate(state.selectedDate)]);
      showToast(`Updated "${effectiveRoutine.name}"`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  const metaBtn = document.getElementById('sessionMetaTrigger');
  if (metaBtn) {
    const openMeta = () => {
      document.getElementById('smTitle').value = session.title || '';
      document.getElementById('smNotes').value = session.notes || '';
      document.getElementById('sessionMetaDialog').showModal();
    };
    metaBtn.addEventListener('click', openMeta);
    metaBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openMeta();
      }
    });
  }

  // Tap-to-fill PREV target pill
  container.querySelectorAll('[data-fill-weight]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const wrap = btn.closest('.pending-set-wrap');
      const form = wrap?.querySelector('form');
      if (!form) return;
      const wInput = form.querySelector('input[name="weight"]');
      const rInput = form.querySelector('input[name="reps"]');
      if (wInput) wInput.value = btn.dataset.fillWeight;
      if (rInput) rInput.value = btn.dataset.fillReps;
      wInput?.focus();
    });
  });

  container.querySelectorAll('[data-skip-ex]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const exId = Number(btn.dataset.skipEx);
      getSkippedSet(state.selectedDate).add(exId);
      const drafts = state.draftExerciseIdsByDate.get(state.selectedDate) || [];
      state.draftExerciseIdsByDate.set(state.selectedDate, drafts.filter((id) => id !== exId));
      renderLogView();
      showToast('Skipped for today only');
    });
  });

  container.querySelectorAll('[data-expand-extra]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.extraSetExpanded.add(btn.dataset.expandExtra);
      renderLogView();
    });
  });

  container.querySelectorAll('[data-toggle-finish]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = el.dataset.toggleFinish;
      if (state.finishedKeys.has(key)) {
        state.finishedKeys.delete(key);
      } else {
        state.finishedKeys.add(key);
        showToast('Exercise finished — minimized');
      }
      saveFinishedKeys();
      renderLogView();
    });
    if (el.tagName === 'ARTICLE') {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          el.click();
        }
      });
    }
  });

  container.querySelectorAll('[data-quick-add-exercise]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const exId = Number(form.dataset.quickAddExercise);
      const fd = new FormData(form);
      const weight = Number(fd.get('weight'));
      const reps = Number.parseInt(fd.get('reps'), 10);
      try {
        const createdSet = await addSet(db, {
          workout_date: state.selectedDate,
          exercise_id: exId,
          weight,
          unit: state.unit,
          reps,
        });
        state.lastLoggedSetId = createdSet?.id ?? null;
        await Promise.all([refreshExercises(), loadLogDate(state.selectedDate)]);
        state.lastLoggedSetId = null;
        showToast(`Logged ${formatNumber(weight)} ${state.unit} × ${reps}`);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll('[data-edit-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const setId = Number(btn.dataset.editSet);
      let found = null;
      for (const group of state.session?.exercises || []) {
        found = group.sets.find((s) => s.id === setId);
        if (found) break;
      }
      if (!found) return;
      document.getElementById('esId').value = found.id;
      document.getElementById('esUnitLabel').textContent = state.unit;
      document.getElementById('esWeight').value = weightFromKg(found.weight_kg, state.unit);
      document.getElementById('esReps').value = found.reps;
      document.getElementById('esWarmup').checked = Boolean(found.is_warmup);
      document.getElementById('esNotes').value = found.notes || '';
      document.getElementById('editSetDialog').showModal();
    });
  });
}

/* ---------- Render: Plan View ---------- */
function renderPlanView() {
  const container = document.getElementById('view-plan');
  const todayDow = new Date().getDay();
  const routineOptions = (selectedId) =>
    `<option value="">Rest Day</option>` +
    state.routines
      .map((r) => `<option value="${r.id}"${Number(selectedId) === r.id ? ' selected' : ''}>${escapeHtml(r.name)}</option>`)
      .join('');

  const scheduleRowsHtml = state.schedule
    .map(
      (day) => `
        <div class="schedule-row">
          <div class="schedule-day${day.day_of_week === todayDow ? ' today' : ''}">
            <span>${escapeHtml(day.day_name)}</span>
            ${day.day_of_week === todayDow ? `<span class="badge badge-today">Today</span>` : ''}
          </div>
          <select class="text-input schedule-select" data-schedule-day="${day.day_of_week}" aria-label="Routine for ${escapeHtml(day.day_name)}">
            ${routineOptions(day.routine_id)}
          </select>
        </div>
      `
    )
    .join('');

  const routinesHtml = state.routines.length
    ? state.routines
        .map((r) => {
          const dayBadges = r.assigned_days.length
            ? r.assigned_days.map((d) => `<span class="badge badge-accent">${DAY_SHORT[d]}</span>`).join('')
            : `<span class="badge">Not scheduled</span>`;
          const exPreview = r.exercises.length
            ? `<ul class="routine-ex-preview">${r.exercises
                .map((ex) => `<li><strong>${escapeHtml(ex.exercise_name)}</strong><span>${ex.target_sets} sets</span></li>`)
                .join('')}</ul>`
            : `<p class="muted" style="margin-top:6px;">No exercises added yet.</p>`;

          return `
            <article class="card">
              <div class="card-header" style="margin-bottom:4px;">
                <div>
                  <h3 class="card-title">${escapeHtml(r.name)}</h3>
                  <p class="card-sub">${r.exercise_count} exercise(s) · ${r.total_target_sets} target sets</p>
                </div>
                <button type="button" class="set-edit-btn" data-edit-routine="${r.id}">Edit</button>
              </div>
              <div class="routine-card-days">${dayBadges}</div>
              ${exPreview}
            </article>
          `;
        })
        .join('')
    : `
      <div class="empty-state">
        <h3>No routines created yet</h3>
        <p>Create routines like <strong>Back &amp; Biceps</strong> or <strong>Shoulders &amp; Legs</strong>, pick their exercises and target sets, then assign them to days of the week above.</p>
      </div>
    `;

  container.innerHTML = `
    <div class="card">
      <div class="card-header" style="margin-bottom:6px;">
        <div>
          <h2 class="card-title">Weekly Schedule</h2>
          <p class="card-sub">Assigned days auto-load their exercises in Log.</p>
        </div>
      </div>
      <div>${scheduleRowsHtml}</div>
    </div>

    <div class="card-header" style="margin:4px 2px 0;align-items:center;">
      <div>
        <h2 class="card-title">My Routines</h2>
        <p class="card-sub">${state.routines.length} routine(s)</p>
      </div>
      <button type="button" class="btn btn-primary btn-sm" id="createRoutineBtn">+ Create Routine</button>
    </div>

    ${routinesHtml}
  `;

  document.getElementById('createRoutineBtn').addEventListener('click', () => openRoutineEditor(null));

  container.querySelectorAll('[data-schedule-day]').forEach((select) => {
    select.addEventListener('change', async (e) => {
      const dow = Number(e.target.dataset.scheduleDay);
      const routineId = e.target.value ? Number(e.target.value) : null;
      try {
        await updateWeeklySchedule(db, [{ day_of_week: dow, routine_id: routineId }]);
        await Promise.all([refreshRoutinesAndSchedule(), loadLogDate(state.selectedDate)]);
        renderPlanView();
        showToast('Weekly schedule updated');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  container.querySelectorAll('[data-edit-routine]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const routine = state.routines.find((r) => r.id === Number(btn.dataset.editRoutine));
      if (routine) openRoutineEditor(routine);
    });
  });
}

/* ---------- Routine Editor Dialog ---------- */
function openRoutineEditor(routine) {
  state.routineDraft = routine
    ? {
        id: routine.id,
        name: routine.name,
        notes: routine.notes || '',
        exercises: routine.exercises.map((ex) => ({
          exercise_id: ex.exercise_id,
          exercise_name: ex.exercise_name,
          muscle_group: ex.muscle_group,
          target_sets: ex.target_sets || 3,
        })),
      }
    : { id: null, name: '', notes: '', exercises: [] };

  document.getElementById('routineEditorTitle').textContent = routine ? 'Edit Routine' : 'Create Routine';
  document.getElementById('reId').value = state.routineDraft.id ?? '';
  document.getElementById('reName').value = state.routineDraft.name;
  document.getElementById('reNotes').value = state.routineDraft.notes;
  document.getElementById('reDeleteBtn').hidden = !routine;
  renderRoutineEditorExercises();
  document.getElementById('routineEditorDialog').showModal();
}

function renderRoutineEditorExercises() {
  const listEl = document.getElementById('reExercisesList');
  const items = state.routineDraft.exercises;
  if (!items.length) {
    listEl.innerHTML = `<p class="muted" style="text-align:center;padding:12px;border:1px dashed var(--border);border-radius:10px;">Tap <strong>+ Add Exercise</strong> to build this workout day.</p>`;
    return;
  }

  listEl.innerHTML = items
    .map(
      (item, idx) => `
        <div class="re-item">
          <div>
            <div class="picker-item-name">${escapeHtml(item.exercise_name)}</div>
            <div class="picker-item-meta">${escapeHtml(item.muscle_group)} · sets</div>
          </div>
          <div class="re-item-controls">
            <input type="number" class="re-sets-input" min="1" max="20" step="1" inputmode="numeric" value="${item.target_sets}" data-re-sets="${idx}" aria-label="Target sets for ${escapeHtml(item.exercise_name)}">
            <button type="button" class="re-mini-btn" data-re-up="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
            <button type="button" class="re-mini-btn" data-re-down="${idx}" ${idx === items.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
            <button type="button" class="re-mini-btn danger" data-re-remove="${idx}" aria-label="Remove">×</button>
          </div>
        </div>
      `
    )
    .join('');

  listEl.querySelectorAll('[data-re-sets]').forEach((input) => {
    input.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.reSets);
      const val = Math.min(20, Math.max(1, Number.parseInt(e.target.value, 10) || 3));
      state.routineDraft.exercises[idx].target_sets = val;
      e.target.value = String(val);
    });
  });
  listEl.querySelectorAll('[data-re-up]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.reUp);
      if (idx <= 0) return;
      const arr = state.routineDraft.exercises;
      [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
      renderRoutineEditorExercises();
    });
  });
  listEl.querySelectorAll('[data-re-down]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.reDown);
      const arr = state.routineDraft.exercises;
      if (idx >= arr.length - 1) return;
      [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
      renderRoutineEditorExercises();
    });
  });
  listEl.querySelectorAll('[data-re-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.routineDraft.exercises.splice(Number(btn.dataset.reRemove), 1);
      renderRoutineEditorExercises();
    });
  });
}

/* ---------- Switch Routine Dialog ---------- */
async function openSwitchRoutineDialog() {
  await refreshRoutinesAndSchedule();
  const listEl = document.getElementById('switchRoutineList');
  const currentId = state.session?.effective_routine?.id ?? null;

  if (!state.routines.length) {
    listEl.innerHTML = `
      <div class="empty-state">
        <p>You haven't created any routines yet.</p>
        <button type="button" class="btn btn-primary btn-sm" id="srGoPlanBtn" style="margin-top:10px;">Go to Plan Tab</button>
      </div>
    `;
    document.getElementById('srGoPlanBtn').addEventListener('click', () => {
      document.getElementById('switchRoutineDialog').close();
      switchTab('plan');
    });
  } else {
    listEl.innerHTML =
      state.routines
        .map(
          (r) => `
            <button type="button" class="picker-item" data-pick-session-routine="${r.id}">
              <div>
                <div class="picker-item-name">${escapeHtml(r.name)}</div>
                <div class="picker-item-meta">${r.exercise_count} exercise(s) · ${r.total_target_sets} target sets</div>
              </div>
              ${r.id === currentId ? `<span class="badge badge-accent">Active</span>` : `<span class="badge">Load</span>`}
            </button>
          `
        )
        .join('') +
      `<button type="button" class="picker-item" data-pick-session-routine="">
        <div>
          <div class="picker-item-name">Clear / Rest Day</div>
          <div class="picker-item-meta">Remove routine override for ${escapeHtml(state.selectedDate)}</div>
        </div>
        <span class="badge">Clear</span>
      </button>`;

    listEl.querySelectorAll('[data-pick-session-routine]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const val = btn.dataset.pickSessionRoutine;
        const routineId = val ? Number(val) : null;
        try {
          await setSessionRoutine(db, state.selectedDate, routineId);
          state.skippedExerciseIdsByDate.delete(state.selectedDate);
          document.getElementById('switchRoutineDialog').close();
          await loadLogDate(state.selectedDate);
          showToast(routineId ? 'Routine loaded for this day' : 'Routine cleared');
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  }
  document.getElementById('switchRoutineDialog').showModal();
}

/* ---------- Exercise Picker Dialog ---------- */
function renderPickerList() {
  const chipsEl = document.getElementById('pickerMuscleChips');
  const groups = ['All', ...state.muscleGroups];
  chipsEl.innerHTML = groups
    .map(
      (g) =>
        `<button type="button" class="filter-chip${state.pickerMuscle === g ? ' active' : ''}" data-pick-muscle="${escapeHtml(g)}">${escapeHtml(g)}</button>`
    )
    .join('');

  chipsEl.querySelectorAll('[data-pick-muscle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.pickerMuscle = btn.dataset.pickMuscle;
      renderPickerList();
    });
  });

  const q = state.pickerSearch.trim().toLowerCase();
  const filtered = state.exercises.filter((ex) => {
    const matchGroup = state.pickerMuscle === 'All' || ex.muscle_group === state.pickerMuscle;
    const matchQ = !q || ex.name.toLowerCase().includes(q) || ex.equipment.toLowerCase().includes(q);
    return matchGroup && matchQ;
  });

  const listEl = document.getElementById('pickerList');
  if (!filtered.length) {
    listEl.innerHTML = `<p class="muted" style="text-align:center;padding:12px;">No matches. Create a custom exercise below!</p>`;
    return;
  }

  listEl.innerHTML = filtered
    .map(
      (ex) => `
        <button type="button" class="picker-item" data-select-ex="${ex.id}">
          <div>
            <div class="picker-item-name">${escapeHtml(ex.name)}</div>
            <div class="picker-item-meta" style="display:flex;align-items:center;gap:6px;margin-top:3px;">
              <span class="badge ${muscleBadgeClass(ex.muscle_group)}">${escapeHtml(ex.muscle_group)}</span>
              <span>${escapeHtml(ex.equipment)}</span>
            </div>
          </div>
          ${ex.last_date ? `<span class="badge badge-accent">${escapeHtml(formatWeight(ex.pr_weight_kg || 0, state.unit))} PR</span>` : `<span class="badge">Add</span>`}
        </button>
      `
    )
    .join('');

  listEl.querySelectorAll('[data-select-ex]').forEach((btn) => {
    btn.addEventListener('click', () => selectExerciseForCurrentDate(Number(btn.dataset.selectEx)));
  });
}

function openExercisePicker(mode = 'log') {
  state.pickerMode = mode;
  state.pickerSearch = '';
  document.getElementById('pickerSearch').value = '';
  document.getElementById('quickCreateDetails').open = false;
  populateMuscleSelect(document.getElementById('qcMuscle'), 'Other');
  renderPickerList();
  document.getElementById('exercisePickerDialog').showModal();
}

function selectExerciseForCurrentDate(exerciseId) {
  if (state.pickerMode === 'routine') {
    const ex = state.exercises.find((e) => e.id === exerciseId);
    if (ex && !state.routineDraft.exercises.some((item) => item.exercise_id === exerciseId)) {
      state.routineDraft.exercises.push({
        exercise_id: ex.id,
        exercise_name: ex.name,
        muscle_group: ex.muscle_group,
        target_sets: 3,
      });
    }
    document.getElementById('exercisePickerDialog').close();
    renderRoutineEditorExercises();
    return;
  }

  getSkippedSet(state.selectedDate).delete(exerciseId);
  const existing = state.draftExerciseIdsByDate.get(state.selectedDate) || [];
  if (!existing.includes(exerciseId)) {
    state.draftExerciseIdsByDate.set(state.selectedDate, [...existing, exerciseId]);
  }
  document.getElementById('exercisePickerDialog').close();
  renderLogView();
  setTimeout(() => {
    const logPanel = document.getElementById('view-log');
    if (logPanel) logPanel.scrollTo({ top: logPanel.scrollHeight, behavior: 'smooth' });
  }, 60);
}

/* ---------- Render: History View ---------- */
function applyHistoryPreset(preset) {
  const today = toLocalIsoDate();
  state.historyFilters.preset = preset;
  if (preset === '7d') {
    state.historyFilters.from = shiftIsoDate(today, -6);
    state.historyFilters.to = today;
  } else if (preset === '30d') {
    state.historyFilters.from = shiftIsoDate(today, -29);
    state.historyFilters.to = today;
  } else {
    state.historyFilters.from = '';
    state.historyFilters.to = '';
  }
}

function renderHistoryView() {
  const container = document.getElementById('view-history');
  const f = state.historyFilters;
  const exOptions = state.exercises
    .map((ex) => `<option value="${ex.id}"${String(ex.id) === String(f.exercise_id) ? ' selected' : ''}>${escapeHtml(ex.name)}</option>`)
    .join('');

  const listHtml = state.historySessions.length
    ? state.historySessions
        .map(
          (s) => `
            <details class="card history-card">
              <summary class="history-summary">
                <div>
                  <div class="card-title">${escapeHtml(formatDisplayDate(s.workout_date))}</div>
                  <div class="card-sub">${escapeHtml(s.title || s.workout_date)} · ${s.exercise_count} ex · ${s.working_sets} work sets</div>
                </div>
                <span class="badge badge-accent">${escapeHtml(formatVolume(s.total_volume_kg, state.unit))}</span>
              </summary>
              <div class="history-body">
                ${s.exercises
                  .map(
                    (g) => `
                      <div class="history-ex-block">
                        <div class="history-ex-title">${escapeHtml(g.exercise_name)} <span class="muted">(${escapeHtml(g.muscle_group)})</span></div>
                        <div class="history-set-pills">
                          ${g.sets
                            .map(
                              (set) =>
                                `<span class="set-pill${set.is_warmup ? ' warmup' : ''}">${set.is_warmup ? 'W' : set.set_number}: ${formatNumber(weightFromKg(set.weight_kg, state.unit))}${state.unit} × ${set.reps}</span>`
                            )
                            .join('')}
                        </div>
                      </div>
                    `
                  )
                  .join('')}
                <div class="row-2" style="padding-top:6px;">
                  <button type="button" class="btn btn-secondary btn-sm" data-open-date="${escapeHtml(s.workout_date)}">Open / Edit Day</button>
                  <button type="button" class="btn btn-danger btn-sm" data-delete-session="${s.id}">Delete Day</button>
                </div>
              </div>
            </details>
          `
        )
        .join('')
    : `
      <div class="empty-state">
        <h3>No workouts match this filter</h3>
        <p>Log a workout or widen your date range.</p>
      </div>
    `;

  container.innerHTML = `
    <div class="card stack-form">
      <div class="card-header" style="margin-bottom:0;">
        <div>
          <h2 class="card-title">Filter by Date &amp; Exercise</h2>
          <p class="card-sub">${state.historySessions.length} session(s) found</p>
        </div>
      </div>
      <div class="filter-chips">
        <button type="button" class="filter-chip${f.preset === '7d' ? ' active' : ''}" data-preset="7d">Last 7 days</button>
        <button type="button" class="filter-chip${f.preset === '30d' ? ' active' : ''}" data-preset="30d">Last 30 days</button>
        <button type="button" class="filter-chip${f.preset === 'all' ? ' active' : ''}" data-preset="all">All time</button>
      </div>
      <div class="row-2">
        <label class="field">
          <span>From</span>
          <input type="date" id="histFrom" class="text-input" value="${escapeHtml(f.from)}">
        </label>
        <label class="field">
          <span>To</span>
          <input type="date" id="histTo" class="text-input" value="${escapeHtml(f.to)}">
        </label>
      </div>
      <label class="field">
        <span>Exercise</span>
        <select id="histExercise" class="text-input">
          <option value="">All exercises</option>
          ${exOptions}
        </select>
      </label>
      <div class="row-2">
        <button type="button" class="btn btn-secondary btn-sm" id="histExportCsvBtn">Extract CSV</button>
        <button type="button" class="btn btn-secondary btn-sm" id="histExportJsonBtn">Extract JSON</button>
      </div>
    </div>
    ${listHtml}
  `;

  container.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyHistoryPreset(btn.dataset.preset);
      loadHistory();
    });
  });
  document.getElementById('histFrom').addEventListener('change', (e) => {
    state.historyFilters.from = e.target.value;
    state.historyFilters.preset = 'custom';
    loadHistory();
  });
  document.getElementById('histTo').addEventListener('change', (e) => {
    state.historyFilters.to = e.target.value;
    state.historyFilters.preset = 'custom';
    loadHistory();
  });
  document.getElementById('histExercise').addEventListener('change', (e) => {
    state.historyFilters.exercise_id = e.target.value;
    loadHistory();
  });
  document.getElementById('histExportCsvBtn').addEventListener('click', async () => {
    const csv = await buildWorkoutCsv(db, f);
    downloadTextFile(`ironlog-workouts-${todayFileStamp()}.csv`, csv, 'text/csv;charset=utf-8');
  });
  document.getElementById('histExportJsonBtn').addEventListener('click', async () => {
    const json = await buildLocalJsonBackup(db, f);
    downloadTextFile(`ironlog-backup-${todayFileStamp()}.json`, JSON.stringify(json, null, 2), 'application/json');
  });
  container.querySelectorAll('[data-open-date]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedDate = btn.dataset.openDate;
      switchTab('log');
    });
  });
  container.querySelectorAll('[data-delete-session]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete all sets logged on this day?')) return;
      try {
        await deleteSession(db, Number(btn.dataset.deleteSession));
        await Promise.all([refreshExercises(), loadHistory(), loadLogDate(state.selectedDate)]);
        showToast('Workout day deleted');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

/* ---------- Render: Progress View ---------- */
function renderProgressView() {
  const container = document.getElementById('view-progress');
  const options = state.exercises
    .map(
      (ex) =>
        `<option value="${ex.id}"${ex.id === state.progressExerciseId ? ' selected' : ''}>${escapeHtml(ex.name)}${ex.total_sets ? ` (${ex.total_sets} sets)` : ''}</option>`
    )
    .join('');

  const data = state.progressData;
  const summary = data?.summary || {
    total_sessions: 0,
    total_sets: 0,
    pr_weight_kg: 0,
    best_est_1rm_kg: 0,
    best_set_volume_kg: 0,
  };
  const timeline = data?.timeline || [];
  const chartPoints = timeline
    .filter((d) => d.working_sets > 0)
    .map((d) => ({
      workout_date: d.workout_date,
      value:
        state.progressMetric === 'volume'
          ? weightFromKg(d.total_volume_kg, state.unit)
          : weightFromKg(d.max_weight_kg, state.unit),
      is_pr: state.progressMetric === 'max_weight' && d.is_pr,
    }));

  const chartSvg = renderLineChart(chartPoints, {
    unit: state.unit,
    label: state.progressMetric === 'volume' ? 'Session Volume' : 'Max Weight',
  });

  const timelineHtml = timeline.length
    ? [...timeline]
        .reverse()
        .map(
          (day) => `
            <div class="timeline-row">
              <div>
                <strong>${escapeHtml(day.workout_date)}</strong>
                ${day.is_pr ? `<span class="badge badge-pr">PR</span>` : ''}
                <div class="card-sub">${day.working_sets} work set(s) · ${day.total_reps} reps</div>
              </div>
              <div style="text-align:right">
                <strong>${escapeHtml(formatWeight(day.max_weight_kg, state.unit))}</strong>
                <div class="card-sub">Vol: ${escapeHtml(formatVolume(day.total_volume_kg, state.unit))}</div>
              </div>
            </div>
          `
        )
        .join('')
    : `<p class="muted" style="text-align:center;padding:12px;">No history for this exercise yet.</p>`;

  container.innerHTML = `
    <div class="card stack-form">
      <label class="field">
        <span>Select Exercise</span>
        <select id="progExerciseSelect" class="text-input">${options}</select>
      </label>
    </div>

    <div class="kpi-grid-4">
      <div class="kpi-box">
        <span class="kpi-val amber">${escapeHtml(formatWeight(summary.pr_weight_kg, state.unit))}</span>
        <span class="kpi-lbl">PR Max Weight</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-val accent">${escapeHtml(formatWeight(summary.best_est_1rm_kg, state.unit))}</span>
        <span class="kpi-lbl">Est. 1RM</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-val">${escapeHtml(formatVolume(summary.best_set_volume_kg, state.unit))}</span>
        <span class="kpi-lbl">Best Set Volume</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-val">${summary.total_sessions}</span>
        <span class="kpi-lbl">Sessions Logged</span>
      </div>
    </div>

    <div class="card stack-form">
      <div class="chart-toggle">
        <button type="button" class="${state.progressMetric === 'max_weight' ? 'active' : ''}" data-metric="max_weight">Max Weight</button>
        <button type="button" class="${state.progressMetric === 'volume' ? 'active' : ''}" data-metric="volume">Session Volume</button>
      </div>
      ${chartSvg}
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">Session Log</h3>
        <span class="badge">${timeline.length} day(s)</span>
      </div>
      ${timelineHtml}
    </div>
  `;

  document.getElementById('progExerciseSelect').addEventListener('change', (e) => {
    state.progressExerciseId = Number(e.target.value);
    loadProgress();
  });
  container.querySelectorAll('[data-metric]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.progressMetric = btn.dataset.metric;
      renderProgressView();
    });
  });
}

/* ---------- Render: Data & Private GitHub Sync View ---------- */
function renderDataView() {
  const container = document.getElementById('view-data');
  const stats = state.stats || {
    exercises: 0,
    sessions: 0,
    sets: 0,
    first_date: null,
    last_date: null,
    local_photo_bytes: 0,
  };
  const ef = state.exportFilters;
  const exOptions = state.exercises
    .map((ex) => `<option value="${ex.id}"${String(ex.id) === String(ef.exercise_id) ? ' selected' : ''}>${escapeHtml(ex.name)}</option>`)
    .join('');

  const ghCfg = loadGitHubConfig();
  const badgeInfo = formatSyncBadge(state.syncMeta);

  container.innerHTML = `
    <div class="card stack-form">
      <div class="card-header" style="margin-bottom:0;">
        <div>
          <h2 class="card-title">On-Phone Database</h2>
          <p class="card-sub">${stats.first_date ? `${stats.first_date} to ${stats.last_date}` : 'Stored locally in IndexedDB'}</p>
        </div>
        <span class="badge badge-accent">${escapeHtml(formatBytes(stats.local_photo_bytes))} photos</span>
      </div>
      <div class="kpi-grid">
        <div class="kpi-box">
          <span class="kpi-val">${stats.sessions}</span>
          <span class="kpi-lbl">Days</span>
        </div>
        <div class="kpi-box">
          <span class="kpi-val">${stats.sets}</span>
          <span class="kpi-lbl">Total Sets</span>
        </div>
        <div class="kpi-box">
          <span class="kpi-val">${stats.exercises}</span>
          <span class="kpi-lbl">Exercises</span>
        </div>
      </div>
    </div>

    <div class="card stack-form">
      <div class="card-header" style="margin-bottom:0;">
        <div>
          <h2 class="card-title">Private GitHub Sync</h2>
          <p class="card-sub">Text-only for your AI agent · photos never uploaded</p>
        </div>
        <span class="gh-status-pill ${badgeInfo.cls}" id="ghStatusPill">${escapeHtml(badgeInfo.label)}</span>
      </div>
      <p class="muted" id="ghStatusDetail">${escapeHtml(formatSyncDetail(state.syncMeta))}</p>
      <p class="muted" style="font-size:0.76rem;">Syncs <code>data/workouts.json</code> and <code>data/summary.md</code> via Fine-Grained PAT (<strong>Contents: Read &amp; write</strong>). Saved only in this phone's <code>localStorage</code>.</p>
      <form id="ghConfigForm" class="stack-form">
        <div class="row-2">
          <label class="field">
            <span>Owner</span>
            <input type="text" id="ghOwner" class="text-input" placeholder="your-username" value="${escapeHtml(ghCfg.owner)}" autocomplete="off" autocapitalize="none">
          </label>
          <label class="field">
            <span>Repository</span>
            <input type="text" id="ghRepo" class="text-input" placeholder="gym-data" value="${escapeHtml(ghCfg.repo)}" autocomplete="off" autocapitalize="none">
          </label>
        </div>
        <label class="field">
          <span>Branch</span>
          <input type="text" id="ghBranch" class="text-input" placeholder="main" value="${escapeHtml(ghCfg.branch)}" autocomplete="off" autocapitalize="none">
        </label>
        <label class="field">
          <span>Fine-Grained PAT</span>
          <div class="pat-row">
            <input type="${state.patVisible ? 'text' : 'password'}" id="ghToken" class="text-input" placeholder="github_pat_..." value="${escapeHtml(ghCfg.token)}" autocomplete="off" autocapitalize="none">
            <button type="button" class="btn btn-secondary btn-sm" id="ghTogglePatBtn" style="min-height:46px;">${state.patVisible ? 'Hide' : 'Show'}</button>
          </div>
        </label>
        <label class="field checkbox-field" style="padding-top:2px;">
          <input type="checkbox" id="ghAutoSync"${ghCfg.autoSync ? ' checked' : ''}>
          <span>Auto-sync when online</span>
        </label>
        <button type="submit" class="btn btn-secondary btn-full">Save GitHub Settings</button>
      </form>
      <div class="sync-actions-grid">
        <button type="button" class="btn btn-secondary btn-sm" id="ghTestBtn">Test Connection</button>
        <button type="button" class="btn btn-primary btn-sm" id="ghSyncNowBtn">Sync Now</button>
      </div>
      <button type="button" class="btn btn-danger btn-full btn-sm" id="ghRestoreBtn">Restore from GitHub (keeps local photos)</button>
    </div>

    <div class="card stack-form">
      <h2 class="card-title">Local Exports &amp; Backups</h2>
      <p class="muted">Export anytime offline. Full local JSON backup includes progress photos.</p>
      <div class="row-2">
        <label class="field">
          <span>From (optional)</span>
          <input type="date" id="expFrom" class="text-input" value="${escapeHtml(ef.from)}">
        </label>
        <label class="field">
          <span>To (optional)</span>
          <input type="date" id="expTo" class="text-input" value="${escapeHtml(ef.to)}">
        </label>
      </div>
      <label class="field">
        <span>Exercise (optional)</span>
        <select id="expExercise" class="text-input">
          <option value="">All exercises</option>
          ${exOptions}
        </select>
      </label>
      <div class="export-actions">
        <button type="button" class="btn btn-primary btn-full btn-export" id="expCsvBtn">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3v4a1 1 0 001 1h4M17 21H7a2 2 0 01-2-2V5a2 2 0 012-2h7l5 5v11a2 2 0 01-2 2zM9 13h6M9 17h4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>
          <span>Download Workouts CSV</span>
        </button>
        <button type="button" class="btn btn-secondary btn-full btn-export" id="expJsonBtn">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4c-2 0-2 2-2 4v2c0 1-1 2-2 2 1 0 2 1 2 2v2c0 2 0 4 2 4M16 4c2 0 2 2 2 4v2c0 1 1 2 2 2-1 0-2 1-2 2v2c0 2 0 4-2 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>
          <span>Download Full Local JSON (with photos)</span>
        </button>
        <button type="button" class="btn btn-secondary btn-full btn-export" id="expProfileCsvBtn">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 12a4 4 0 100-8 4 4 0 000 8zM4 20c0-3.5 3.6-6 8-6s8 2.5 8 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>
          <span>Download Body Progress CSV</span>
        </button>
      </div>
    </div>

    <div class="card stack-form">
      <h2 class="card-title">Restore / Import Local JSON</h2>
      <p class="muted">Merge a local Love Gyming JSON backup (including photos) without duplicating existing sets.</p>
      <input type="file" id="importFileInput" class="file-input-hidden" accept="application/json,.json">
      <button type="button" class="btn btn-secondary btn-full" id="importTriggerBtn">Choose JSON Backup File</button>
    </div>

    <div class="card stack-form">
      <h2 class="card-title">Preferences</h2>
      <div class="row-2">
        <button type="button" class="btn ${state.unit === 'kg' ? 'btn-primary' : 'btn-secondary'}" data-set-unit="kg">Kilograms (kg)</button>
        <button type="button" class="btn ${state.unit === 'lbs' ? 'btn-primary' : 'btn-secondary'}" data-set-unit="lbs">Pounds (lbs)</button>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">Manage Exercises</h2>
        <button type="button" class="btn btn-secondary btn-sm" id="addExerciseFromDataBtn">+ New</button>
      </div>
      <div>
        ${state.exercises
          .map(
            (ex) => `
              <div class="exercise-mgmt-row">
                <div>
                  <div class="picker-item-name">${escapeHtml(ex.name)}</div>
                  <div class="picker-item-meta">${escapeHtml(ex.muscle_group)} · ${escapeHtml(ex.equipment)} · ${ex.total_sets} set(s)</div>
                </div>
                <button type="button" class="set-edit-btn" data-edit-ex="${ex.id}">Edit</button>
              </div>
            `
          )
          .join('')}
      </div>
    </div>
  `;

  // GitHub Sync handlers
  document.getElementById('ghTogglePatBtn').addEventListener('click', () => {
    state.patVisible = !state.patVisible;
    renderDataView();
  });

  const readGhForm = () => ({
    owner: document.getElementById('ghOwner').value.trim(),
    repo: document.getElementById('ghRepo').value.trim(),
    branch: document.getElementById('ghBranch').value.trim() || 'main',
    token: document.getElementById('ghToken').value.trim(),
    autoSync: document.getElementById('ghAutoSync').checked,
  });

  document.getElementById('ghConfigForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveGitHubConfig(readGhForm());
    updateHeaderStatus();
    renderDataView();
    showToast('GitHub settings saved locally');
  });

  document.getElementById('ghTestBtn').addEventListener('click', async () => {
    const cfg = saveGitHubConfig(readGhForm());
    try {
      const res = await testGitHubConnection(cfg);
      showToast(`Connected to ${res.repo} (${res.branch})`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('ghSyncNowBtn').addEventListener('click', async () => {
    const cfg = saveGitHubConfig(readGhForm());
    try {
      const res = await syncToGitHub(db, cfg);
      state.syncMeta = await getSyncMeta(db);
      updateHeaderStatus();
      renderDataView();
      showToast(res.queued ? 'Offline — queued for sync' : 'Synced text data to GitHub');
    } catch (err) {
      state.syncMeta = await getSyncMeta(db);
      updateHeaderStatus();
      renderDataView();
      showToast(err.message, true);
    }
  });

  document.getElementById('ghRestoreBtn').addEventListener('click', async () => {
    const cfg = saveGitHubConfig(readGhForm());
    if (!confirm('Replace local workouts, routines, and schedule with data/workouts.json from GitHub?\n\nAll local progress photos will remain untouched on your phone.')) {
      return;
    }
    try {
      const res = await restoreFromGitHub(db, cfg);
      await Promise.all([
        refreshExercises(),
        refreshRoutinesAndSchedule(),
        refreshProfile(),
        loadLogDate(state.selectedDate),
        loadHistory(),
        loadProgress(),
        loadDataView(),
      ]);
      showToast(`Restored ${res.restored_sets} set(s), kept ${res.preserved_photos} photo(s)`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Exports
  document.getElementById('expFrom').addEventListener('change', (e) => {
    state.exportFilters.from = e.target.value;
    renderDataView();
  });
  document.getElementById('expTo').addEventListener('change', (e) => {
    state.exportFilters.to = e.target.value;
    renderDataView();
  });
  document.getElementById('expExercise').addEventListener('change', (e) => {
    state.exportFilters.exercise_id = e.target.value;
    renderDataView();
  });
  document.getElementById('expCsvBtn').addEventListener('click', async () => {
    const csv = await buildWorkoutCsv(db, ef);
    downloadTextFile(`ironlog-workouts-${todayFileStamp()}.csv`, csv, 'text/csv;charset=utf-8');
  });
  document.getElementById('expJsonBtn').addEventListener('click', async () => {
    const backup = await buildLocalJsonBackup(db, ef);
    downloadTextFile(`ironlog-full-backup-${todayFileStamp()}.json`, JSON.stringify(backup, null, 2), 'application/json');
  });
  document.getElementById('expProfileCsvBtn').addEventListener('click', async () => {
    const csv = await buildProfileCsv(db);
    downloadTextFile(`ironlog-body-progress-${todayFileStamp()}.csv`, csv, 'text/csv;charset=utf-8');
  });

  const fileInput = document.getElementById('importFileInput');
  document.getElementById('importTriggerBtn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await importLocalJsonBackup(db, parsed);
      await Promise.all([
        refreshExercises(),
        refreshRoutinesAndSchedule(),
        refreshProfile(),
        loadLogDate(state.selectedDate),
        loadHistory(),
        loadProgress(),
        loadDataView(),
      ]);
      const parts = [`${res.imported_sets} set(s)`];
      if (res.imported_routines) parts.push(`${res.imported_routines} routine(s)`);
      if (res.imported_checkins) parts.push(`${res.imported_checkins} check-in(s)`);
      showToast(`Imported ${parts.join(', ')}, skipped ${res.skipped_sets}`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      fileInput.value = '';
    }
  });

  container.querySelectorAll('[data-set-unit]').forEach((btn) => {
    btn.addEventListener('click', () => setWeightUnit(btn.dataset.setUnit));
  });

  document.getElementById('addExerciseFromDataBtn').addEventListener('click', () => {
    openExercisePicker('log');
    document.getElementById('quickCreateDetails').open = true;
  });

  container.querySelectorAll('[data-edit-ex]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ex = state.exercises.find((item) => item.id === Number(btn.dataset.editEx));
      if (!ex) return;
      document.getElementById('eeId').value = ex.id;
      document.getElementById('eeName').value = ex.name;
      populateMuscleSelect(document.getElementById('eeMuscle'), ex.muscle_group);
      document.getElementById('eeEquipment').value = ex.equipment || 'Other';
      document.getElementById('editExerciseDialog').showModal();
    });
  });
}

/* ---------- Render: Profile & Monthly Progress View ---------- */
function renderProfileView() {
  const container = document.getElementById('view-profile');
  const profile = state.profile || {
    name: '',
    latest_weight_kg: null,
    latest_photo: null,
    weight_delta_kg: null,
    total_checkins: 0,
    checkins: [],
  };

  const selectedEntry = profile.checkins.find((c) => c.month_key === state.checkinMonth) || null;
  const previewPhoto =
    state.checkinDraftPhoto === null
      ? null
      : state.checkinDraftPhoto !== undefined
        ? state.checkinDraftPhoto
        : selectedEntry?.photo_data || null;

  const currentWeightDisplay = profile.latest_weight_kg !== null ? formatWeight(profile.latest_weight_kg, state.unit) : '—';
  const deltaDisplay = profile.weight_delta_kg !== null
    ? `${profile.weight_delta_kg > 0 ? '+' : ''}${formatNumber(weightFromKg(profile.weight_delta_kg, state.unit))} ${state.unit}`
    : '—';
  const deltaClass = profile.weight_delta_kg === null ? '' : profile.weight_delta_kg < 0 ? 'accent' : profile.weight_delta_kg > 0 ? 'amber' : '';

  const chartPoints = [...profile.checkins]
    .reverse()
    .filter((c) => c.weight_kg !== null)
    .map((c) => ({ workout_date: `${c.month_key}-01`, value: weightFromKg(c.weight_kg, state.unit), is_pr: false }));

  const chartSvg = chartPoints.length
    ? renderLineChart(chartPoints, { unit: state.unit, label: 'Monthly Body Weight' })
    : `<div class="empty-chart">Log your monthly weight below to track your trend curve.</div>`;

  const galleryHtml = profile.checkins.length
    ? `
      <div class="monthly-gallery">
        ${profile.checkins
          .map((c, idx) => {
            const prev = profile.checkins[idx + 1];
            const monthDelta =
              c.weight_kg !== null && prev?.weight_kg !== null && prev !== undefined
                ? `${c.weight_kg - prev.weight_kg > 0 ? '+' : ''}${formatNumber(weightFromKg(c.weight_kg - prev.weight_kg, state.unit))} ${state.unit}`
                : '';
            const mediaHtml = c.photo_data
              ? `<button type="button" class="checkin-photo-wrap" data-view-photo="${escapeHtml(c.month_key)}" aria-label="View ${escapeHtml(formatMonthLabel(c.month_key))} photo">
                  <img src="${escapeHtml(c.photo_data)}" alt="${escapeHtml(formatMonthLabel(c.month_key))} progress photo">
                </button>`
              : `<div class="checkin-photo-wrap"><span class="checkin-photo-placeholder">No photo</span></div>`;

            return `
              <article class="checkin-card">
                ${mediaHtml}
                <div class="checkin-meta">
                  <span class="checkin-month">${escapeHtml(formatMonthShort(c.month_key))}</span>
                  <span class="checkin-weight">${c.weight_kg !== null ? escapeHtml(formatWeight(c.weight_kg, state.unit)) : '—'}</span>
                  ${monthDelta ? `<span class="card-sub">${escapeHtml(monthDelta)} vs prev</span>` : ''}
                  ${c.notes ? `<span class="card-sub">${escapeHtml(c.notes)}</span>` : ''}
                  <div class="checkin-actions">
                    <button type="button" class="set-edit-btn" style="flex:1;" data-edit-checkin="${escapeHtml(c.month_key)}">Edit</button>
                    <button type="button" class="re-mini-btn danger" data-delete-checkin="${escapeHtml(c.month_key)}" aria-label="Delete ${escapeHtml(c.month_key)}">×</button>
                  </div>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `
    : `
      <div class="empty-state">
        <h3>No monthly check-ins yet</h3>
        <p>Photos stay strictly local on your phone. Save your first monthly weight and photo above.</p>
      </div>
    `;

  const avatarHtml = profile.latest_photo
    ? `<img src="${escapeHtml(profile.latest_photo)}" alt="Profile picture">`
    : escapeHtml(getInitials(profile.name));

  container.innerHTML = `
    <div class="card stack-form">
      <div class="profile-hero">
        <div class="profile-hero-avatar">${avatarHtml}</div>
        <div style="min-width:0;flex:1;">
          <h2 class="card-title" style="font-size:1.22rem;">${escapeHtml(profile.name || 'Your Profile')}</h2>
          <p class="card-sub">Progress photos stay strictly local on this phone</p>
        </div>
      </div>
      <form id="profileNameForm" class="profile-name-row">
        <input type="text" id="profileNameInput" class="text-input" maxlength="60" placeholder="Enter your name" value="${escapeHtml(profile.name)}" aria-label="Your name">
        <button type="submit" class="btn btn-primary btn-sm" style="min-height:46px;">Save</button>
      </form>
    </div>

    <div class="kpi-grid">
      <div class="kpi-box">
        <span class="kpi-val">${escapeHtml(currentWeightDisplay)}</span>
        <span class="kpi-lbl">Weight</span>
      </div>
      <div class="kpi-box">
        <span class="kpi-val ${deltaClass}">${escapeHtml(deltaDisplay)}</span>
        <span class="kpi-lbl">vs Last Mo</span>
      </div>
      <div class="kpi-box kpi-box-streak">
        <span class="kpi-val accent">${profile.total_checkins}</span>
        <span class="kpi-lbl">Months</span>
      </div>
    </div>

    <div class="card stack-form">
      <div class="card-header" style="margin-bottom:0;">
        <div>
          <h2 class="card-title">Monthly Check-In</h2>
          <p class="card-sub">Record weight &amp; photo for ${escapeHtml(formatMonthLabel(state.checkinMonth))}</p>
        </div>
      </div>
      <form id="checkinForm" class="stack-form">
        <div class="row-2">
          <label class="field">
            <span>Month</span>
            <input type="month" id="ciMonth" class="text-input" value="${escapeHtml(state.checkinMonth)}" required>
          </label>
          <label class="field">
            <span>Weight (${state.unit})</span>
            <input type="number" id="ciWeight" class="text-input" step="any" min="0" inputmode="decimal" placeholder="e.g. 72.5" value="${selectedEntry?.weight_kg !== null && selectedEntry?.weight_kg !== undefined ? escapeHtml(weightFromKg(selectedEntry.weight_kg, state.unit)) : ''}">
          </label>
        </div>

        <div class="photo-upload-box">
          ${previewPhoto ? `<img src="${escapeHtml(previewPhoto)}" alt="Preview for ${escapeHtml(state.checkinMonth)}" class="photo-preview-img">` : `<span class="muted">Add a monthly progress photo (kept local, never synced)</span>`}
          <input type="file" id="ciPhotoInput" class="file-input-hidden" accept="image/*">
          <div class="row-2" style="width:100%;">
            <button type="button" class="btn btn-secondary btn-sm" id="ciPickPhotoBtn">${previewPhoto ? 'Change Photo' : 'Add Photo'}</button>
            ${previewPhoto ? `<button type="button" class="btn btn-danger btn-sm" id="ciClearPhotoBtn">Remove Photo</button>` : `<span class="muted" style="align-self:center;font-size:0.74rem;">Max 1200px JPEG</span>`}
          </div>
        </div>

        <label class="field">
          <span>Notes (optional)</span>
          <input type="text" id="ciNotes" class="text-input" maxlength="500" placeholder="Energy, measurements, goal..." value="${escapeHtml(selectedEntry?.notes || '')}">
        </label>

        <button type="submit" class="btn btn-primary btn-full">${selectedEntry ? 'Update' : 'Save'} ${escapeHtml(formatMonthShort(state.checkinMonth))} Check-In</button>
      </form>
    </div>

    <div class="card stack-form">
      <div class="card-header" style="margin-bottom:0;">
        <div>
          <h2 class="card-title">Body Weight Trend</h2>
          <p class="card-sub">Month-by-month progress</p>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" id="profExportCsvBtn">CSV</button>
      </div>
      ${chartSvg}
    </div>

    <div class="card-header" style="margin:2px 2px 0;align-items:center;">
      <h2 class="card-title">Monthly Gallery</h2>
      <span class="badge badge-accent">${profile.total_checkins} saved</span>
    </div>

    ${galleryHtml}
  `;

  document.getElementById('profileNameForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      state.profile = await updateProfileName(db, document.getElementById('profileNameInput').value);
      updateHeaderAvatar();
      renderProfileView();
      showToast('Profile name saved');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('profExportCsvBtn').addEventListener('click', async () => {
    const csv = await buildProfileCsv(db);
    downloadTextFile(`ironlog-body-progress-${todayFileStamp()}.csv`, csv, 'text/csv;charset=utf-8');
  });

  document.getElementById('ciMonth').addEventListener('change', (e) => {
    if (!e.target.value) return;
    state.checkinMonth = e.target.value;
    state.checkinDraftPhoto = undefined;
    renderProfileView();
  });

  const photoInput = document.getElementById('ciPhotoInput');
  document.getElementById('ciPickPhotoBtn').addEventListener('click', () => photoInput.click());
  photoInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      state.checkinDraftPhoto = await compressImageToDataUrl(file, 1200, 0.82);
      renderProfileView();
      showToast('Photo compressed locally — tap Save Check-In');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      photoInput.value = '';
    }
  });

  document.getElementById('ciClearPhotoBtn')?.addEventListener('click', () => {
    state.checkinDraftPhoto = null;
    renderProfileView();
  });

  document.getElementById('checkinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const month = document.getElementById('ciMonth').value;
    const rawWeight = document.getElementById('ciWeight').value.trim();
    const notes = document.getElementById('ciNotes').value.trim();
    const payload = {
      weight: rawWeight === '' ? null : Number(rawWeight),
      unit: state.unit,
      notes,
    };
    if (state.checkinDraftPhoto === null) payload.clear_photo = true;
    else if (typeof state.checkinDraftPhoto === 'string') payload.photo_data = state.checkinDraftPhoto;

    try {
      state.profile = await upsertProfileCheckin(db, month, payload);
      state.checkinDraftPhoto = undefined;
      updateHeaderAvatar();
      renderProfileView();
      showToast(`Saved ${formatMonthShort(month)} check-in`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  container.querySelectorAll('[data-view-photo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const entry = profile.checkins.find((c) => c.month_key === btn.dataset.viewPhoto);
      if (!entry?.photo_data) return;
      document.getElementById('lightboxTitle').textContent = formatMonthLabel(entry.month_key);
      document.getElementById('lightboxImg').src = entry.photo_data;
      document.getElementById('lightboxMeta').textContent = [
        entry.weight_kg !== null ? formatWeight(entry.weight_kg, state.unit) : null,
        entry.notes || null,
      ].filter(Boolean).join(' · ');
      document.getElementById('photoLightboxDialog').showModal();
    });
  });

  container.querySelectorAll('[data-edit-checkin]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.checkinMonth = btn.dataset.editCheckin;
      state.checkinDraftPhoto = undefined;
      renderProfileView();
      document.getElementById('checkinForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  container.querySelectorAll('[data-delete-checkin]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const month = btn.dataset.deleteCheckin;
      if (!confirm(`Delete check-in for ${formatMonthLabel(month)}?`)) return;
      try {
        state.profile = await deleteProfileCheckin(db, month);
        if (state.checkinMonth === month) state.checkinDraftPhoto = undefined;
        updateHeaderAvatar();
        renderProfileView();
        showToast(`Deleted ${formatMonthShort(month)}`);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

/* ---------- Unit Toggle ---------- */
async function setWeightUnit(unit) {
  if (unit === state.unit) return;
  try {
    const updated = await updateSettings(db, { weight_unit: unit });
    state.unit = updated.weight_unit;
    await Promise.all([
      loadLogDate(state.selectedDate),
      loadPlanView(),
      loadHistory(),
      loadProgress(),
      loadDataView(),
    ]);
    if (state.tab === 'profile') renderProfileView();
    showToast(`Display unit set to ${state.unit.toUpperCase()}`);
  } catch (err) {
    showToast(err.message, true);
  }
}

/* ---------- Event Wiring ---------- */
function bindGlobalEvents() {
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('profileOpenBtn').addEventListener('click', () => {
    switchTab(state.tab === 'profile' ? (state.lastMainTab || 'log') : 'profile');
  });

  setupSwipePager();

  document.getElementById('pickerSearch').addEventListener('input', (e) => {
    state.pickerSearch = e.target.value;
    renderPickerList();
  });

  document.getElementById('quickCreateForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('qcName').value.trim();
    const muscle_group = document.getElementById('qcMuscle').value;
    const equipment = document.getElementById('qcEquipment').value;
    try {
      const created = await createExercise(db, { name, muscle_group, equipment });
      document.getElementById('qcName').value = '';
      await refreshExercises();
      showToast(`Added "${created.name}"`);
      if (state.pickerMode === 'routine' || state.tab === 'log') {
        selectExerciseForCurrentDate(created.id);
      } else {
        document.getElementById('exercisePickerDialog').close();
        await refreshTabData(state.tab);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('editSetForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = Number(document.getElementById('esId').value);
    const weight = Number(document.getElementById('esWeight').value);
    const reps = Number.parseInt(document.getElementById('esReps').value, 10);
    const is_warmup = document.getElementById('esWarmup').checked;
    const notes = document.getElementById('esNotes').value;
    try {
      await updateSet(db, id, { weight, unit: state.unit, reps, is_warmup, notes });
      document.getElementById('editSetDialog').close();
      await Promise.all([refreshExercises(), loadLogDate(state.selectedDate)]);
      showToast('Set updated');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('esDeleteBtn').addEventListener('click', async () => {
    const id = Number(document.getElementById('esId').value);
    try {
      await deleteSet(db, id);
      document.getElementById('editSetDialog').close();
      await Promise.all([refreshExercises(), loadLogDate(state.selectedDate)]);
      showToast('Set deleted');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('sessionMetaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.session?.id) return;
    try {
      await updateSession(db, state.session.id, {
        title: document.getElementById('smTitle').value,
        notes: document.getElementById('smNotes').value,
      });
      document.getElementById('sessionMetaDialog').close();
      await loadLogDate(state.selectedDate);
      showToast('Workout details saved');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('editExerciseForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = Number(document.getElementById('eeId').value);
    try {
      await updateExercise(db, id, {
        name: document.getElementById('eeName').value,
        muscle_group: document.getElementById('eeMuscle').value,
        equipment: document.getElementById('eeEquipment').value,
      });
      document.getElementById('editExerciseDialog').close();
      await Promise.all([refreshExercises(), loadDataView()]);
      showToast('Exercise updated');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('eeDeleteBtn').addEventListener('click', async () => {
    const id = Number(document.getElementById('eeId').value);
    try {
      await deleteExercise(db, id);
      document.getElementById('editExerciseDialog').close();
      await Promise.all([refreshExercises(), loadDataView()]);
      showToast('Exercise deleted');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('reAddExerciseBtn').addEventListener('click', () => {
    openExercisePicker('routine');
  });

  document.getElementById('routineEditorForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const idRaw = document.getElementById('reId').value;
    const name = document.getElementById('reName').value.trim();
    const notes = document.getElementById('reNotes').value.trim();
    const exercises = state.routineDraft.exercises.map((item) => ({
      exercise_id: item.exercise_id,
      target_sets: item.target_sets,
    }));
    try {
      if (idRaw) {
        const id = Number(idRaw);
        await updateRoutine(db, id, { name, notes });
        await replaceRoutineExercises(db, id, exercises);
        showToast(`Saved "${name}"`);
      } else {
        await createRoutine(db, { name, notes, exercises });
        showToast(`Created "${name}"`);
      }
      document.getElementById('routineEditorDialog').close();
      await Promise.all([refreshRoutinesAndSchedule(), loadLogDate(state.selectedDate)]);
      renderPlanView();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('reDeleteBtn').addEventListener('click', async () => {
    const idRaw = document.getElementById('reId').value;
    if (!idRaw) return;
    if (!confirm('Delete this routine? Assigned weekdays will become Rest Days (your workout history is kept).')) return;
    try {
      await deleteRoutine(db, Number(idRaw));
      document.getElementById('routineEditorDialog').close();
      await Promise.all([refreshRoutinesAndSchedule(), loadLogDate(state.selectedDate)]);
      renderPlanView();
      showToast('Routine deleted');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  window.addEventListener('online', () => {
    updateHeaderStatus();
    autoSync.flushIfDue();
  });
  window.addEventListener('offline', () => {
    updateHeaderStatus();
    autoSync.notify();
  });
}

/* ---------- Bootstrap ---------- */
async function init() {
  setupDialogs();
  bindGlobalEvents();
  setOnDirtyListener(() => autoSync.schedule(4000));

  try {
    await ensureSeeded(db);
    const [settings, syncMeta] = await Promise.all([getSettings(db), getSyncMeta(db)]);
    state.unit = settings.weight_unit || 'kg';
    state.syncMeta = syncMeta;
    await Promise.all([refreshExercises(), refreshRoutinesAndSchedule(), refreshProfile()]);
    await Promise.all([
      loadLogDate(state.selectedDate),
      loadPlanView(),
      loadHistory(),
      loadProgress(),
      loadDataView(),
    ]);
    setPagerProgress(0, false);
    updateHeaderStatus();
    autoSync.flushIfDue();
  } catch (err) {
    showToast(`Database error: ${err.message}`, true);
  }
}

init();
