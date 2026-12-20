export const KG_TO_LBS = 2.20462262;

export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

export function kgToLbs(kg) {
  return round2(Number(kg) * KG_TO_LBS);
}

export function lbsToKg(lbs) {
  return round2(Number(lbs) / KG_TO_LBS);
}

export function formatNumber(n) {
  const num = round2(n);
  if (Number.isInteger(num)) return String(num);
  return num.toFixed(1).replace(/\.0$/, '');
}

export function weightFromKg(kg, unit) {
  if (kg === null || kg === undefined) return 0;
  return unit === 'lbs' ? round2(Number(kg) * KG_TO_LBS) : round2(Number(kg));
}

export function formatWeight(kg, unit) {
  return `${formatNumber(weightFromKg(kg, unit))} ${unit}`;
}

export function formatVolume(volumeKg, unit) {
  const val = unit === 'lbs' ? Number(volumeKg) * KG_TO_LBS : Number(volumeKg);
  if (val >= 1000) {
    return `${(val / 1000).toFixed(2).replace(/\.?0+$/, '')}k ${unit}`;
  }
  return `${Math.round(val)} ${unit}`;
}

/**
 * Local calendar YYYY-MM-DD helper (avoids UTC shift issues).
 */
export function toLocalIsoDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function shiftIsoDate(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + deltaDays);
  return toLocalIsoDate(dt);
}

export function formatDisplayDate(isoDate) {
  const today = toLocalIsoDate();
  const yesterday = shiftIsoDate(today, -1);
  const tomorrow = shiftIsoDate(today, 1);

  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const shortLabel = dt.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });

  if (isoDate === today) return `Today · ${shortLabel}`;
  if (isoDate === yesterday) return `Yesterday · ${shortLabel}`;
  if (isoDate === tomorrow) return `Tomorrow · ${shortLabel}`;
  if (dt.getFullYear() !== new Date().getFullYear()) {
    return dt.toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }
  return shortLabel;
}

export function formatShortDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
