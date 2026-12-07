// Googleスプレッドシートのフォトコン情報を index.html に静的HTMLと構造化データとして書き込む。
// 検索エンジンがJavaScriptを実行しなくてもイベント情報を読めるようにするためのもの。
// 使い方: node scripts/prerender.mjs [CSVファイル]   (省略時はスプレッドシートから取得)
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';

const SHEET_ID = '18J_41MGukwHeCE1npeAvZYXMw0Le_xjO7eP6oT7S3U0';
const SHEET_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv`;
const SITE_URL = 'https://yaeza-kura.github.io/vrchat-photo-contest-calendar/';
const INDEX = new URL('../index.html', import.meta.url);
const SITEMAP = new URL('../sitemap.xml', import.meta.url);
const EVENTS_DIR = new URL('../events/', import.meta.url);
const SITE_NAME = 'VRChatフォトコンカレンダー';
const PUBLISHED = '2026-01-27';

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

// イベントの個別ページ名。index.html のクライアント側でも同じ計算をする（FNV-1a 32bit）
function eventId(e) {
  let h = 0x811c9dc5;
  for (const ch of `${e.name}|${e.startDate}`) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}
const eventPath = e => `events/${eventId(e)}.html`;

function status(e, today) {
  if (e.endDate < today) return { key: 'ended', label: '終了' };
  if (e.startDate > today) return { key: 'upcoming', label: '開催予定' };
  return { key: 'ongoing', label: '開催中' };
}

const period = e => `${formatDate(e.startDate, e.startTime)} 〜 ${formatDate(e.endDate, e.endTime)}`;
const periodHtml = e =>
  `<time datetime="${isoDateTime(e.startDate, e.startTime)}">${formatDate(e.startDate, e.startTime)}</time> 〜 ` +
  `<time datetime="${isoDateTime(e.endDate, e.endTime)}">${formatDate(e.endDate, e.endTime)}</time>`;

function eventLd(e) {
  return {
    '@type': 'Event',
    name: e.name,
    description: `VRChatのフォトコンテスト「${e.name}」。応募期間: ${period(e)}`,
    startDate: isoDateTime(e.startDate, e.startTime),
    endDate: isoDateTime(e.endDate, e.endTime),
    eventStatus: 'https://schema.org/EventScheduled',
    eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
    location: { '@type': 'VirtualLocation', url: e.url || SITE_URL + eventPath(e) },
    image: SITE_URL + 'ogp.png',
    isAccessibleForFree: true,
    inLanguage: 'ja',
    url: SITE_URL + eventPath(e),
    ...(e.url ? { sameAs: e.url } : {}),
  };
}

const ld = data => JSON.stringify({ '@context': 'https://schema.org', ...data }, null, 2).replace(/</g, '\\u003c');

function renderList(events, today) {
  if (events.length === 0) {
    return '<div class="no-event">現在開催中・開催予定のイベントはありません</div>';
  }
  return events.map(e => {
    const st = status(e, today);
    return `<article class="event-list-item" data-event="${esc(e.name)}">` +
      `<h3 class="name"><a href="${eventPath(e)}">${esc(e.name)}</a></h3>` +
      `<div class="date">${periodHtml(e)}</div>` +
      `<div class="remaining${st.key === 'ongoing' ? '' : ' upcoming'}">${st.label}</div>` +
      `</article>`;
  }).join('\n');
}

function renderJsonLd(events) {
  return ld({
    '@type': 'ItemList',
    name: '開催中・開催予定のVRChatフォトコンテスト',
    numberOfItems: events.length,
    itemListElement: events.map((e, i) => ({ '@type': 'ListItem', position: i + 1, item: eventLd(e) })),
  });
}

const PAGE_CSS = `
:root{--bg:#0a0a0f;--bg2:#12121a;--card:#1a1a24;--accent:#00d4ff;--text:#fff;--sub:#a0a0b0;--border:#2a2a3a}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Noto Sans JP','Hiragino Kaku Gothic ProN','Yu Gothic',Meiryo,sans-serif;background:var(--bg);color:var(--text);line-height:1.7}
a{color:var(--accent)}
header{background:var(--bg2);border-bottom:1px solid var(--border);padding:1rem;text-align:center}
header .site{font-weight:700;font-size:1.1rem;text-decoration:none;background:linear-gradient(135deg,#00d4ff,#a855f7);-webkit-background-clip:text;background-clip:text;color:transparent}
main{max-width:860px;margin:0 auto;padding:1.5rem 1rem}
nav.crumbs{font-size:.8rem;color:var(--sub);margin-bottom:1rem}
nav.crumbs a{color:var(--sub)}
h1{font-size:1.5rem;line-height:1.4;margin-bottom:1rem}
h2{font-size:1.05rem;color:var(--accent);margin:2rem 0 .75rem}
.box{background:var(--bg2);border:1px solid var(--border);border-radius:12px;padding:1.25rem}
dl{display:grid;grid-template-columns:7em 1fr;gap:.5rem 1rem}
dt{color:var(--sub);font-size:.85rem}
dd{word-break:break-all}
.badge{display:inline-block;font-size:.8rem;padding:.1rem .6rem;border-radius:999px;border:1px solid var(--accent);color:var(--accent)}
.badge.ended{border-color:var(--sub);color:var(--sub)}
.btn{display:inline-block;margin-top:1.25rem;padding:.7rem 1.4rem;border-radius:999px;background:linear-gradient(135deg,#00d4ff,#a855f7);color:#0a0a0f;font-weight:700;text-decoration:none}
p.note{color:var(--sub);font-size:.85rem;margin-top:1rem}
ul.events{list-style:none;display:flex;flex-direction:column;gap:.5rem}
ul.events li{background:var(--card);border-left:3px solid var(--accent);border-radius:8px;padding:.6rem .9rem}
ul.events li.ended{border-left-color:var(--border)}
ul.events a{color:var(--text);text-decoration:none;font-weight:500}
ul.events .d{display:block;font-size:.75rem;color:var(--sub)}
footer{border-top:1px solid var(--border);margin-top:2rem;padding:1.5rem 1rem;text-align:center;font-size:.8rem;color:var(--sub)}
`;

function page({ path, title, description, body, jsonld, index = true }) {
  const url = SITE_URL + path;
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="${index ? 'index, follow' : 'noindex, follow'}">
<link rel="canonical" href="${url}">
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${url}">
<meta property="og:site_name" content="${SITE_NAME}">
<meta property="og:locale" content="ja_JP">
<meta property="og:image" content="${SITE_URL}ogp.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${SITE_URL}ogp.png">
<meta name="theme-color" content="#00d4ff">
<link rel="icon" href="../favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="../apple-touch-icon.png">
<style>${PAGE_CSS}</style>
${jsonld.map(j => `<script type="application/ld+json">\n${j}\n</script>`).join('\n')}
</head>
<body>
<header><a class="site" href="../">${SITE_NAME}</a></header>
<main>
${body}
</main>
<footer>
<p><a href="../">${SITE_NAME}</a>（${PUBLISHED.slice(0, 4)}年${Number(PUBLISHED.slice(5, 7))}月公開）は、VRChatで開催されるフォトコンテストの開催情報・締め切りをまとめているサイトです。</p>
<p><a href="./">フォトコン一覧（過去の開催を含む）</a></p>
</footer>
</body>
</html>
`;
}

const breadcrumb = items => ld({
  '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, url], i) => ({ '@type': 'ListItem', position: i + 1, name, item: url })),
});

const listItems = (list, today) => list.map(e => {
  const st = status(e, today);
  return `<li class="${st.key}"><a href="${eventId(e)}.html">${esc(e.name)}</a><span class="d">${period(e)}・${st.label}</span></li>`;
}).join('\n');

function renderEventPage(e, today, related) {
  const st = status(e, today);
  const path = eventPath(e);
  const deadline = formatDate(e.endDate, e.endTime);
  const title = `${e.name}｜VRChatフォトコン 応募期間・締め切り - ${SITE_NAME}`;
  const description = `VRChatのフォトコンテスト「${e.name}」の開催情報。応募期間は${period(e)}（締め切り: ${deadline}）。${st.key === 'ended' ? 'このフォトコンは終了しました。' : '応募方法は主催者の告知をご確認ください。'}`;
  const body = `<nav class="crumbs"><a href="../">ホーム</a> › <a href="./">フォトコン一覧</a> › ${esc(e.name)}</nav>
<article>
<h1>${esc(e.name)}</h1>
<div class="box">
<dl>
<dt>状態</dt><dd><span class="badge ${st.key}">${st.label}</span></dd>
<dt>応募開始</dt><dd><time datetime="${isoDateTime(e.startDate, e.startTime)}">${formatDate(e.startDate, e.startTime)}</time></dd>
<dt>締め切り</dt><dd><time datetime="${isoDateTime(e.endDate, e.endTime)}">${deadline}</time></dd>
${e.url ? `<dt>告知・詳細</dt><dd><a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.url)}</a></dd>` : ''}
</dl>
${e.url ? `<a class="btn" href="${esc(e.url)}" target="_blank" rel="noopener">主催者の告知を見る</a>` : ''}
<p class="note">「${esc(e.name)}」はVRChatで開催${st.key === 'ended' ? 'された' : 'される'}フォトコンテストです。テーマ・応募方法・規約は主催者の告知で必ずご確認ください。掲載内容に誤りがある場合は<a href="https://forms.gle/RhZ7PaEoFUc2nFLv8" target="_blank" rel="noopener">フォーム</a>からお知らせください。</p>
</div>
</article>
${related.length ? `<h2>ほかの開催中・開催予定のVRChatフォトコン</h2>\n<ul class="events">\n${listItems(related, today)}\n</ul>` : ''}
<p style="margin-top:1.5rem"><a href="../">VRChatフォトコンカレンダーで開催中のフォトコンを見る</a></p>`;
  // 終了したフォトコンのページは情報が少ないため検索結果に出さない（薄いページの量産を避ける）
  return page({
    path, title, description, body, index: st.key !== 'ended',
    jsonld: [
      ld(eventLd(e)),
      breadcrumb([['ホーム', SITE_URL], ['フォトコン一覧', SITE_URL + 'events/'], [e.name, SITE_URL + path]]),
    ],
  });
}

function renderArchive(all, today) {
  const sorted = [...all].sort((a, b) => b.startDate.localeCompare(a.startDate));
  const byMonth = new Map();
  for (const e of sorted) {
    const key = e.startDate.slice(0, 7);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key).push(e);
  }
  const sections = [...byMonth].map(([ym, list]) =>
    `<h2>${ym.slice(0, 4)}年${Number(ym.slice(5))}月開始のフォトコン</h2>\n<ul class="events">\n${listItems(list, today)}\n</ul>`).join('\n');
  const title = `VRChatフォトコン一覧（過去の開催を含む） - ${SITE_NAME}`;
  const description = `VRChatで開催されたフォトコンテスト・写真コンテスト${all.length}件の一覧。開催中・開催予定・過去のフォトコンの応募期間と締め切りを月別にまとめています。`;
  const body = `<nav class="crumbs"><a href="../">ホーム</a> › フォトコン一覧</nav>
<h1>VRChatフォトコン一覧</h1>
<p>${SITE_NAME}に掲載したVRChatのフォトコンテスト${all.length}件を、応募開始月ごとにまとめています。</p>
${sections}`;
  return page({
    path: 'events/', title, description, body,
    jsonld: [
      ld({
        '@type': 'CollectionPage', name: title, description, url: SITE_URL + 'events/', inLanguage: 'ja',
        isPartOf: { '@id': SITE_URL + '#website' },
        mainEntity: {
          '@type': 'ItemList', numberOfItems: sorted.length,
          itemListElement: sorted.map((e, i) => ({ '@type': 'ListItem', position: i + 1, url: SITE_URL + eventPath(e), name: e.name })),
        },
      }),
      breadcrumb([['ホーム', SITE_URL], ['フォトコン一覧', SITE_URL + 'events/']]),
    ],
  });
}

function replaceBetween(html, key, content) {
  const re = new RegExp(`(<!-- ${key}:START -->)[\\s\\S]*?(<!-- ${key}:END -->)`);
  if (!re.test(html)) throw new Error(`marker ${key} not found in index.html`);
  return html.replace(re, `$1\n${content}\n$2`);
}

async function readOr(url, fallback) {
  try { return await readFile(url, 'utf8'); } catch { return fallback; }
}

const csv = process.argv[2]
  ? await readFile(process.argv[2], 'utf8')
  : await fetch(SHEET_URL).then(r => {
      if (!r.ok) throw new Error(`sheet fetch failed: HTTP ${r.status}`);
      return r.text();
    });

const today = todayJST();
// 同じ名前・開始日の重複行は1つにまとめる
const all = [...new Map(toEvents(parseCSV(csv)).map(e => [eventId(e), e])).values()];
const ongoing = all.filter(e => e.startDate <= today && e.endDate >= today)
  .sort((a, b) => a.endDate.localeCompare(b.endDate));
const upcoming = all.filter(e => e.startDate > today)
  .sort((a, b) => a.startDate.localeCompare(b.startDate));
const events = [...ongoing, ...upcoming];

// 既存 sitemap の lastmod を引き継ぎ、内容が変わったページだけ今日の日付にする
const oldSitemap = await readOr(SITEMAP, '');
const lastmod = new Map([...oldSitemap.matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g)].map(m => [m[1], m[2]]));
const pages = []; // [path, changed]

async function writeIfChanged(url, content) {
  const prev = await readOr(url, null);
  if (prev === content) return false;
  await writeFile(url, content);
  return true;
}

// トップページ
const before = await readFile(INDEX, 'utf8');
let html = replaceBetween(before, 'EVENTS', renderList(events, today));
html = replaceBetween(html, 'EVENTS-JSONLD',
  `<script type="application/ld+json">\n${renderJsonLd(events)}\n</script>`);
html = replaceBetween(html, 'EVENT-PATHS',
  `<script>window.EVENT_PATHS = ${JSON.stringify(Object.fromEntries(all.map(e => [e.name, eventPath(e)]))).replace(/</g, '\\u003c')};</script>`);
pages.push(['', await writeIfChanged(INDEX, html)]);

// 個別ページと一覧ページ
await mkdir(EVENTS_DIR, { recursive: true });
const keep = new Set(['index.html']);
for (const e of all) {
  const file = `${eventId(e)}.html`;
  keep.add(file);
  const related = events.filter(x => x !== e).slice(0, 8);
  const changed = await writeIfChanged(new URL(file, EVENTS_DIR), renderEventPage(e, today, related));
  if (status(e, today).key !== 'ended') pages.push([eventPath(e), changed]);
}
pages.push(['events/', await writeIfChanged(new URL('index.html', EVENTS_DIR), renderArchive(all, today))]);
for (const f of await readdir(EVENTS_DIR)) {
  if (f.endsWith('.html') && !keep.has(f)) await unlink(new URL(f, EVENTS_DIR));
}

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map(([path, changed]) => {
  const loc = SITE_URL + path;
  return `  <url>\n    <loc>${esc(loc)}</loc>\n    <lastmod>${changed || !lastmod.has(esc(loc)) ? today : lastmod.get(esc(loc))}</lastmod>\n  </url>`;
}).join('\n')}
</urlset>
`;
await writeIfChanged(SITEMAP, sitemap);
console.log(`${all.length} events (${ongoing.length} ongoing, ${upcoming.length} upcoming), ${pages.filter(p => p[1]).length} pages changed`);
