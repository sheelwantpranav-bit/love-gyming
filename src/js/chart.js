import { escapeHtml, formatNumber, formatShortDate } from './units.js';

/**
 * Render an offline-capable responsive SVG line chart for exercise progression.
 * @param {Array<{workout_date: string, value: number, is_pr?: boolean}>} points
 * @param {object} options
 * @returns {string} SVG markup
 */
export function renderLineChart(points, { unit = 'kg', label = 'Max Weight' } = {}) {
  const valid = points.filter((p) => Number.isFinite(p.value));
  if (valid.length === 0) {
    return `<div class="empty-chart">Log at least one working set to see your progress curve.</div>`;
  }

  const width = 340;
  const height = 200;
  const padL = 46;
  const padR = 18;
  const padT = 20;
  const padB = 32;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const vals = valid.map((p) => p.value);
  let minVal = Math.min(...vals);
  let maxVal = Math.max(...vals);
  if (minVal === maxVal) {
    minVal = Math.max(0, minVal - 5);
    maxVal = maxVal + 5;
  } else {
    const pad = (maxVal - minVal) * 0.16;
    minVal = Math.max(0, minVal - pad);
    maxVal = maxVal + pad;
  }

  const xAt = (idx) => {
    if (valid.length === 1) return padL + plotW / 2;
    return padL + (idx / (valid.length - 1)) * plotW;
  };
  const yAt = (v) => padT + plotH - ((v - minVal) / (maxVal - minVal)) * plotH;

  const coords = valid.map((p, i) => ({
    x: xAt(i),
    y: yAt(p.value),
    ...p,
  }));

  const linePath = coords
    .map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(' ');

  const areaPath = coords.length > 1
    ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
    : '';

  const yTicks = [minVal, (minVal + maxVal) / 2, maxVal];
  const gridLines = yTicks
    .map((tick) => {
      const y = yAt(tick).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="rgba(148,163,184,0.14)" stroke-dasharray="3 4"/>
        <text x="${padL - 9}" y="${Number(y) + 3.5}" text-anchor="end" fill="#8b9ab0" font-size="10" font-weight="600">${escapeHtml(formatNumber(tick))}</text>
      `;
    })
    .join('');

  const xLabels = [];
  if (coords.length === 1) {
    xLabels.push(`<text x="${coords[0].x.toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="#8b9ab0" font-size="10" font-weight="600">${escapeHtml(formatShortDate(coords[0].workout_date))}</text>`);
  } else {
    const first = coords[0];
    const last = coords[coords.length - 1];
    xLabels.push(`<text x="${first.x.toFixed(1)}" y="${height - 8}" text-anchor="start" fill="#8b9ab0" font-size="10" font-weight="600">${escapeHtml(formatShortDate(first.workout_date))}</text>`);
    if (coords.length > 2) {
      const mid = coords[Math.floor(coords.length / 2)];
      xLabels.push(`<text x="${mid.x.toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="#8b9ab0" font-size="10" font-weight="600">${escapeHtml(formatShortDate(mid.workout_date))}</text>`);
    }
    xLabels.push(`<text x="${last.x.toFixed(1)}" y="${height - 8}" text-anchor="end" fill="#8b9ab0" font-size="10" font-weight="600">${escapeHtml(formatShortDate(last.workout_date))}</text>`);
  }

  const dots = coords
    .map((c) => {
      const halo = c.is_pr
        ? `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="9" fill="rgba(245, 158, 11, 0.22)"/>`
        : `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="6.5" fill="rgba(56, 189, 248, 0.18)"/>`;
      const fill = c.is_pr ? '#fbbf24' : '#38bdf8';
      const r = c.is_pr ? 4.8 : 3.6;
      return `
        <g>
          <title>${escapeHtml(c.workout_date)}: ${escapeHtml(formatNumber(c.value))} ${escapeHtml(unit)}${c.is_pr ? ' (PR)' : ''}</title>
          ${halo}
          <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${r}" fill="${fill}" stroke="#0b1018" stroke-width="2"/>
        </g>
      `;
    })
    .join('');

  return `
    <svg class="progress-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)} progression chart in ${escapeHtml(unit)}">
      <defs>
        <linearGradient id="chartFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.34"/>
          <stop offset="70%" stop-color="#38bdf8" stop-opacity="0.06"/>
          <stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/>
        </linearGradient>
        <linearGradient id="chartStroke" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#2563eb"/>
          <stop offset="100%" stop-color="#38bdf8"/>
        </linearGradient>
      </defs>
      ${gridLines}
      ${areaPath ? `<path d="${areaPath}" fill="url(#chartFill)"/>` : ''}
      ${coords.length > 1 ? `<path d="${linePath}" fill="none" stroke="url(#chartStroke)" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round"/>` : ''}
      ${dots}
      ${xLabels.join('')}
    </svg>
  `;
}
