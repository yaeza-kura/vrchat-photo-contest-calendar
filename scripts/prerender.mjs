// Googleスプレッドシートのフォトコン情報を index.html に静的HTMLと構造化データとして書き込む。
// 検索エンジンがJavaScriptを実行しなくてもイベント情報を読めるようにするためのもの。
// 使い方: node scripts/prerender.mjs [CSVファイル]   (省略時はスプレッドシートから取得)
import { readFile, writeFile } from 'node:fs/promises';

const SHEET_ID = '18J_41MGukwHeCE1npeAvZYXMw0Le_xjO7eP6oT7S3U0';
const SHEET_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv`;
const SITE_URL = 'https://yaeza-kura.github.io/vrchat-photo-contest-calendar/';
const INDEX = new URL('../index.html', import.meta.url);
const SITEMAP = new URL('../sitemap.xml', import.meta.url);

// RFC 4180 準拠のCSVパーサ（"" エスケープ、セル内改行に対応）
function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(cell.trim()); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); cell = '';
      if (row.some(v => v)) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell.trim());
  if (row.some(v => v)) rows.push(row);
  return rows;
}

function parseDate(s) {
  const m = (s || '').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

function parseTime(s) {
  const m = (s || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
}

function toEvents(rows) {
  const [headers, ...body] = rows;
  const col = name => headers.findIndex(h => h === name);
  const idx = {
    name: col('タイトル'), startDate: col('開始日'), startTime: col('開始時刻'),
    endDate: col('終了日'), endTime: col('終了時刻'), url: col('概要URL'),
  };
  const get = (r, k) => (idx[k] >= 0 ? r[idx[k]] || '' : '');
  return body
    .map(r => ({
      name: get(r, 'name'),
      startDate: parseDate(get(r, 'startDate')),
      startTime: parseTime(get(r, 'startTime')),
      endDate: parseDate(get(r, 'endDate')),
      endTime: parseTime(get(r, 'endTime')),
      url: /^https?:\/\//.test(get(r, 'url')) ? get(r, 'url') : '',
    }))
    .filter(e => e.name && e.startDate && e.endDate);
}

function todayJST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function formatDate(date, time) {
  const [y, m, d] = date.split('-').map(Number);
  const day = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${y}年${m}月${d}日 ${day}曜日${time ? ' ' + time : ''}`;
}

const isoDateTime = (date, time) => (time ? `${date}T${time}:00+09:00` : date);

function renderList(events, today) {
  if (events.length === 0) {
    return '<div class="no-event">現在開催中・開催予定のイベントはありません</div>';
  }
  return events.map(e => {
    const ongoing = e.startDate <= today;
    return `<article class="event-list-item" data-event="${esc(e.name)}">` +
      `<h3 class="name">${esc(e.name)}</h3>` +
      `<div class="date"><time datetime="${isoDateTime(e.startDate, e.startTime)}">${formatDate(e.startDate, e.startTime)}</time> 〜 ` +
      `<time datetime="${isoDateTime(e.endDate, e.endTime)}">${formatDate(e.endDate, e.endTime)}</time></div>` +
      `<div class="remaining${ongoing ? '' : ' upcoming'}">${ongoing ? '開催中' : '開催予定'}</div>` +
      `</article>`;
  }).join('\n');
}

function renderJsonLd(events) {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: '開催中・開催予定のVRChatフォトコンテスト',
    numberOfItems: events.length,
    itemListElement: events.map((e, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      item: {
        '@type': 'Event',
        name: e.name,
        description: `VRChatのフォトコンテスト「${e.name}」。応募期間: ${formatDate(e.startDate, e.startTime)} 〜 ${formatDate(e.endDate, e.endTime)}`,
        startDate: isoDateTime(e.startDate, e.startTime),
        endDate: isoDateTime(e.endDate, e.endTime),
        eventStatus: 'https://schema.org/EventScheduled',
        eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
        location: { '@type': 'VirtualLocation', url: e.url || SITE_URL },
        isAccessibleForFree: true,
        inLanguage: 'ja',
        ...(e.url ? { url: e.url } : {}),
      },
    })),
  };
  // </script> の混入を防ぐ
  return JSON.stringify(data, null, 2).replace(/</g, '\\u003c');
}

function replaceBetween(html, key, content) {
  const re = new RegExp(`(<!-- ${key}:START -->)[\\s\\S]*?(<!-- ${key}:END -->)`);
  if (!re.test(html)) throw new Error(`marker ${key} not found in index.html`);
  return html.replace(re, `$1\n${content}\n$2`);
}

const csv = process.argv[2]
  ? await readFile(process.argv[2], 'utf8')
  : await fetch(SHEET_URL).then(r => {
      if (!r.ok) throw new Error(`sheet fetch failed: HTTP ${r.status}`);
      return r.text();
    });

const today = todayJST();
const all = toEvents(parseCSV(csv));
const ongoing = all.filter(e => e.startDate <= today && e.endDate >= today)
  .sort((a, b) => a.endDate.localeCompare(b.endDate));
const upcoming = all.filter(e => e.startDate > today)
  .sort((a, b) => a.startDate.localeCompare(b.startDate));
const events = [...ongoing, ...upcoming];

const before = await readFile(INDEX, 'utf8');
let html = replaceBetween(before, 'EVENTS', renderList(events, today));
html = replaceBetween(html, 'EVENTS-JSONLD',
  `<script type="application/ld+json">\n${renderJsonLd(events)}\n</script>`);

if (html !== before) {
  await writeFile(INDEX, html);
  const sitemap = await readFile(SITEMAP, 'utf8');
  await writeFile(SITEMAP, sitemap.replace(/<lastmod>[^<]*<\/lastmod>/, `<lastmod>${today}</lastmod>`));
  console.log(`index.html updated: ${ongoing.length} ongoing, ${upcoming.length} upcoming`);
} else {
  console.log('no changes');
}
