// ═══════════════════════════════════════════════════════════════
// HOURLY FETCH — pulls new Bluesky posts into Signals_clean every hour,
// now including QUOTE POSTS as well as posts that share a link.
//
// Setup (once):
//   1. In the Apps Script project for your "Blue sky signals" sheet
//      (sheet → Extensions → Apps Script), click + → Script, name it
//      "HourlyFetch", paste this whole file in, and Save.
//   2. Choose installHourlyFetch in the function menu at the top and click Run.
//      It removes the old once-a-day fetch and enrich triggers and replaces them
//      with one hourly trigger that fetches and then enriches.
//   3. Optional: run backfillQuotePosts once to add quote posts from the last
//      ~90 days that the old version skipped.
//
// This file doesn't change or replace your older code: the old
// fetchNewBlueskyPosts() simply stops being scheduled.
// ═══════════════════════════════════════════════════════════════

const HF_SHEET_ID = '1hMRxFT9kAaGQ7rGU9G8R5cpfrMM8I8nyrxLiJ1KFoBg';
const HF_TAB = 'Signals_clean';
const HF_HANDLE = 'bkreit.bsky.social';
const HF_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function HF_sheet_() {
  const sh = SpreadsheetApp.openById(HF_SHEET_ID).getSheetByName(HF_TAB);
  if (!sh) throw new Error('Tab "' + HF_TAB + '" not found.');
  return sh;
}

function HF_postUrl_(handle, uri) {
  return 'https://bsky.app/profile/' + handle + '/post/' + String(uri).split('/').pop();
}

// Link card from an embed (either the "view" form on post.embed or the record form).
function HF_external_(e) {
  if (!e) return null;
  const t = e.$type || '';
  if (t.indexOf('app.bsky.embed.external') === 0 && e.external) {
    const x = e.external;
    return { uri: x.uri || '', title: x.title || '', thumb: typeof x.thumb === 'string' ? x.thumb : '' };
  }
  if (t.indexOf('app.bsky.embed.recordWithMedia') === 0) return HF_external_(e.media);
  return null;
}

// Quoted post from an embed view: { url, handle, text, link } or null.
function HF_quote_(e) {
  if (!e) return null;
  const t = e.$type || '';
  let rec = null;
  if (t.indexOf('app.bsky.embed.record#view') === 0) rec = e.record;
  else if (t.indexOf('app.bsky.embed.recordWithMedia#view') === 0) rec = e.record && e.record.record;
  if (!rec || !rec.uri || !rec.author) return null;          // deleted / blocked / not a post
  if (String(rec.uri).indexOf('app.bsky.feed.post') < 0) return null; // lists, feeds, etc.
  const v = rec.value || {};
  let link = null;
  (rec.embeds || []).some(x => (link = HF_external_(x)));
  return { url: HF_postUrl_(rec.author.handle, rec.uri), handle: rec.author.handle,
           text: String(v.text || '').replace(/\s+/g, ' ').trim(), link: link };
}

function HF_dateStr_(d) {
  return d.getUTCDate() + ' ' + HF_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ' '
    + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' +0000';
}

// Turns one feed item into a 16-column Signals_clean row, or null if it isn't a signal.
function HF_row_(item) {
  const post = item.post;
  if (!post || !post.record) return null;
  if (post.record.reply) return null;                         // skip replies, as before
  const isRepost = !!(item.reason && item.reason.$type === 'app.bsky.feed.defs#reasonRepost');
  const handle = (post.author && post.author.handle) || HF_HANDLE;
  const link = HF_external_(post.embed) || HF_external_(post.record.embed);
  const quote = HF_quote_(post.embed);
  if (!link && !quote) return null;                           // only link posts and quote posts
  if (!link && isRepost) return null;                         // someone else's quote post: skip

  const text = String(post.record.text || '').replace(/\s+/g, ' ').trim();
  let content = (isRepost ? '[Repost from @' + handle + '] ' : '') + text;
  let title = '', artUrl = '', thumb = '';
  if (link) {
    title = link.title; artUrl = link.uri; thumb = link.thumb;
  } else {
    // Quote post. Use the quoted post's link if it had one; otherwise the quoted post itself.
    const q = quote.text.length > 140 ? quote.text.slice(0, 137).replace(/\s+\S*$/, '') + '…' : quote.text;
    content += ' [Quoting @' + quote.handle + ': ' + (q || 'post') + ']';
    if (quote.link) { title = quote.link.title; artUrl = quote.link.uri; thumb = quote.link.thumb; }
    else { title = '@' + quote.handle + ': ' + (q || 'post'); artUrl = quote.url; }
  }
  if (link && title) content += ' [' + title + ']';
  if (!link && quote.link && quote.link.title) content += ' [' + quote.link.title + ']';
  content += ' ' + artUrl;

  const d = new Date(post.record.createdAt || post.indexedAt);
  let source = artUrl.replace(/https?:\/\/(www\.)?/, '').split('/')[0].toLowerCase();
  if (source === 'bsky.app') source = 'Bluesky';
  //      A                                   B             C        D   E   F   G   H   I   J      K   L      M       N       O   P
  return [HF_postUrl_(handle, post.uri), HF_dateStr_(d), content, '', '', '', '', '', '', thumb, '', title, artUrl, source, '', ''];
}

// stopAtExisting=true: newest-first, stop at the first post already in the sheet (hourly use).
// stopAtExisting=false: scan back to `sinceDate` and add anything missing (backfill).
function HF_collect_(stopAtExisting, sinceDate) {
  const sh = HF_sheet_();
  const last = sh.getLastRow();
  const existing = new Set(last > 1
    ? sh.getRange(2, 1, last - 1, 1).getValues().map(r => String(r[0]).trim()) : []);
  let cursor = null, pages = 0, done = false;
  const added = [];
  while (!done && pages < 10) {
    let api = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=' + HF_HANDLE + '&limit=100';
    if (cursor) api += '&cursor=' + encodeURIComponent(cursor);
    let data;
    try {
      const res = UrlFetchApp.fetch(api, { muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) { Logger.log('Bluesky API ' + res.getResponseCode()); break; }
      data = JSON.parse(res.getContentText());
    } catch (e) { Logger.log('Fetch error: ' + e.message); break; }
    pages++;
    const feed = data.feed || [];
    if (!feed.length) break;
    for (const item of feed) {
      const when = new Date((item.reason && item.reason.indexedAt) || (item.post && item.post.indexedAt) || 0);
      if (sinceDate && when < sinceDate) { done = true; break; }
      const row = HF_row_(item);
      if (!row) continue;
      if (existing.has(row[0])) {
        // Newest-first: once we hit a post that's already in the sheet, everything
        // older has been seen by an earlier run, so stop.
        if (stopAtExisting) { done = true; break; }
        continue;
      }
      added.push(row);
      existing.add(row[0]);
    }
    cursor = data.cursor || null;
    if (!cursor) break;
    Utilities.sleep(200);
  }
  if (added.length) {
    added.reverse();                                          // oldest first
    const rng = sh.getRange(sh.getLastRow() + 1, 1, added.length, 16);
    rng.setNumberFormat('@');
    rng.setValues(added);
  }
  return added.length;
}

// What the hourly trigger runs: fetch new posts, then enrich them.
function hourlySignalUpdate() {
  const n = HF_collect_(true, null);
  Logger.log('Added ' + n + ' new signal(s).');
  if (n) {
    try {
      if (typeof enrichNewSignals === 'function') enrichNewSignals();
      else if (typeof enrichSignalsClean === 'function') enrichSignalsClean();
    } catch (e) { Logger.log('Enrichment error (will retry next hour): ' + e.message); }
  }
}

// Run once: adds quote posts (and any missed link posts) from the last 90 days.
function backfillQuotePosts() {
  const since = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  const n = HF_collect_(false, since);
  Logger.log('Backfill added ' + n + ' signal(s). They will be enriched on the next hourly run.');
}

// Run once: swaps the daily fetch/enrich triggers for one hourly trigger.
function installHourlyFetch() {
  const old = ['fetchNewBlueskyPosts', 'enrichNewSignals', 'hourlySignalUpdate'];
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(t => {
    if (old.indexOf(t.getHandlerFunction()) > -1) { ScriptApp.deleteTrigger(t); removed++; }
  });
  ScriptApp.newTrigger('hourlySignalUpdate').timeBased().everyHours(1).create();
  Logger.log('Removed ' + removed + ' old trigger(s). hourlySignalUpdate now runs every hour.');
  hourlySignalUpdate();
}
