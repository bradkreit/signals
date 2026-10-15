// ═══════════════════════════════════════════════════════════════
// HEADLINES — gives every signal in Signals_clean a real article headline.
//
// Add this as a new file in your Apps Script project (+ → Script, name it
// "Headlines"), paste this in, save, then:
//   1. Run repairHeadlines() once. It works through the archive in ~4.5-minute
//      batches and saves its place; re-run until the log says COMPLETE.
//   2. Run installHeadlineTrigger() once. After that it runs by itself every
//      morning, so new signals get headlines without you doing anything.
//
// What it does, for each row whose "Article title" (col L) is blank or is only a
// site name / domain (e.g. "nytimes.com", "The Atlantic"):
//   a. Reads the article page and takes its og:title / twitter:title / <title>,
//      trimming " | Site name" suffixes.
//   b. If the page is blocked (paywall, bot check), asks Claude Haiku to turn the
//      article's URL words into a properly cased headline — only when the URL
//      actually contains the headline words; otherwise it leaves the row alone.
// It writes the result to col L and notes how it got it in col Q
// ("Headline check": page / url / none / ok), so no row is fetched twice.
// Col C (your original post text) is never changed.
// ═══════════════════════════════════════════════════════════════

const HL_SHEET_ID = '1hMRxFT9kAaGQ7rGU9G8R5cpfrMM8I8nyrxLiJ1KFoBg';
const HL_TAB = 'Signals_clean';
const HL_COL = { url: 1, content: 3, title: 12, artUrl: 13, source: 14, check: 17 };
const HL_MAX_MS = 270000;
const HL_MODEL = 'claude-haiku-5-5';

const HL_SITE_NAMES = ('justamoment accessdenied attentionrequired subscribetoread pagenotfound 404notfound notfound ' +
  'signin login home homepage bluesky blueskysocial substack medium youtube x twitter linkedin facebook instagram threads reddit ' +
  'error untitled redirecting securitycheck pleasewait forbidden captcha areyouarobot newsletter archive archiveph ' +
  'thenewyorktimes newyorktimes nytimes washingtonpost thewashingtonpost theguardian guardian theatlantic atlantic wired bloomberg ' +
  'reuters wsj thewallstreetjournal wallstreetjournal theverge verge techcrunch arstechnica axios politico apnews apnewsbreakingnews ' +
  'bbc bbcnews cnn nbcnews npr financialtimes ft fortune forbes businessinsider insider vox 404media theinformation latimes ' +
  'losangelestimes sfchronicle sanfranciscochronicle semafor platformer thenewyorker newyorker theeconomist economist ' +
  'technologyreview mittechnologyreview nature science sciencemag scientificamerican newscientist quartz qz fastcompany ' +
  'gizmodo engadget theregister restofworld propublica slate salon thedailybeast motherjones thehill vice wapo bsky')
  .split(' ').reduce(function (o, k) { o[k] = 1; return o; }, {});

function HL_squash_(s) { return String(s || '').toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9]/g, ''); }
function HL_host_(u) { var m = String(u || '').match(/^https?:\/\/([^\/?#]+)/i); return m ? m[1].replace(/^www\./, '').toLowerCase() : ''; }

function HL_weak_(t, host) {
  t = String(t || '').trim();
  if (t.length < 4) return true;
  if (/^https?:\/\//i.test(t) || /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(t)) return true;
  var sq = HL_squash_(t);
  if (HL_SITE_NAMES[sq]) return true;
  if (host) {
    var hs = HL_squash_(host), base = HL_squash_(host.split('.').slice(-2, -1)[0] || '');
    if (sq === hs || (base && (sq === base || sq === 'the' + base))) return true;
  }
  return false;
}

function HL_decode_(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(+n); })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); })
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&rsquo;|&lsquo;/g, '’')
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}

function HL_clean_(t, host) {
  t = HL_decode_(t);
  var m = t.match(/^(.{12,}?)\s+[|–—\-·:]\s+([^|–—·]{2,40})$/);
  if (m && HL_weak_(m[2], host)) t = m[1].trim();
  return t;
}

// Article URL for a row: col M, else the first non-Bluesky link in the post text.
function HL_articleUrl_(row) {
  var a = String(row[HL_COL.artUrl - 1] || '').trim();
  if (/^https?:\/\//.test(a)) return a;
  var links = String(row[HL_COL.content - 1] || '').match(/https?:\/\/\S+/g) || [];
  for (var i = 0; i < links.length; i++) if (links[i].indexOf('bsky.app') < 0) return links[i];
  return '';
}

function HL_fromPage_(url, host) {
  try {
    var res = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true, followRedirects: true, validateHttpsCertificates: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
                 'Accept-Language': 'en-US,en;q=0.9' }
    });
    if (res.getResponseCode() >= 400) return '';
    var html = res.getContentText().slice(0, 300000);
    var pats = [
      /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:title["']/i,
      /<meta[^>]+name=["']twitter:title["'][^>]*content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]*name=["']twitter:title["']/i,
      /<title[^>]*>([\s\S]{4,400}?)<\/title>/i,
      /<h1[^>]*>([\s\S]{4,400}?)<\/h1>/i
    ];
    for (var i = 0; i < pats.length; i++) {
      var m = html.match(pats[i]);
      if (m) {
        var t = HL_clean_(m[1].replace(/<[^>]+>/g, ' '), host);
        if (!HL_weak_(t, host)) return t;
      }
    }
  } catch (e) { /* unreachable page — fall through */ }
  return '';
}

function HL_slugWords_(url) {
  var path = String(url).replace(/^https?:\/\/[^\/]+/, '').split(/[?#]/)[0];
  var segs = path.split('/').filter(String);
  for (var i = segs.length - 1; i >= 0; i--) {
    var s = decodeURIComponent(segs[i]).replace(/\.(html?|php|aspx?)$/i, '');
    s = s.replace(/[-_](?:[a-z0-9]{0,2}\d[a-z0-9]{4,}|\d{3,})$/i, '');
    var w = s.split(/[-_]+/).filter(function (x) { return x && !/^\d{5,}$/.test(x); });
    if (w.length >= 4 && /[a-z]/i.test(s)) return w.join(' ');
  }
  return '';
}

function HL_fromSlug_(url) {
  var words = HL_slugWords_(url);
  if (!words) return '';
  var key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key && typeof ANTHROPIC_API_KEY !== 'undefined') key = ANTHROPIC_API_KEY;
  if (!key) return '';
  var prompt = 'These words come from a news article URL: "' + words + '" (site: ' + HL_host_(url) + ').\n' +
    'Rewrite them as the article headline with normal headline capitalization, apostrophes and punctuation. ' +
    'Use only these words (you may restore obvious missing small words like "a", "the", "of"). ' +
    'Do not add facts. If the words are not a headline (e.g. an ID or section name), reply NONE. Reply with the headline only.';
  try {
    var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      payload: JSON.stringify({ model: HL_MODEL, max_tokens: 100, messages: [{ role: 'user', content: prompt }] })
    });
    if (res.getResponseCode() !== 200) { Logger.log('Claude error ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200)); return ''; }
    var t = (JSON.parse(res.getContentText()).content || [{}])[0].text || '';
    t = t.trim().replace(/^["“]|["”]$/g, '');
    return (!t || /^none\b/i.test(t) || t.length > 200) ? '' : t;
  } catch (e) { return ''; }
}

function repairHeadlines() {
  var start = Date.now();
  var sh = SpreadsheetApp.openById(HL_SHEET_ID).getSheetByName(HL_TAB);
  if (!sh) throw new Error('Tab "' + HL_TAB + '" not found.');
  if (!sh.getRange(1, HL_COL.check).getValue()) sh.getRange(1, HL_COL.check).setValue('Headline check');
  var n = sh.getLastRow() - 1;
  if (n < 1) return;
  var data = sh.getRange(2, 1, n, HL_COL.check).getValues();
  var fixed = 0, viaUrl = 0, none = 0, left = 0;

  for (var i = 0; i < n; i++) {
    var row = data[i];
    if (String(row[HL_COL.check - 1] || '').trim()) continue;     // already checked
    var aurl = HL_articleUrl_(row);
    var host = HL_host_(aurl);
    var cur = String(row[HL_COL.title - 1] || '').trim();
    var r = i + 2;

    if (!HL_weak_(HL_clean_(cur, host), host)) {                   // already a good headline
      var cleaned = HL_clean_(cur, host);
      if (cleaned !== cur) sh.getRange(r, HL_COL.title).setValue(cleaned);
      sh.getRange(r, HL_COL.check).setValue('ok');
      continue;
    }
    if (Date.now() - start > HL_MAX_MS) { left++; continue; }
    if (!aurl) { sh.getRange(r, HL_COL.check).setValue('none'); none++; continue; }

    var t = HL_fromPage_(aurl, host), how = 'page';
    if (!t) { t = HL_fromSlug_(aurl); how = 'url'; }
    if (t) {
      sh.getRange(r, HL_COL.title).setValue(t);
      if (!String(row[HL_COL.source - 1] || '').trim()) sh.getRange(r, HL_COL.source).setValue(host);
      sh.getRange(r, HL_COL.check).setValue(how);
      how === 'page' ? fixed++ : viaUrl++;
    } else {
      sh.getRange(r, HL_COL.check).setValue('none');
      none++;
    }
  }
  Logger.log('Headlines from article pages: ' + fixed + ' · rebuilt from URL: ' + viaUrl +
             ' · no headline found: ' + none + (left ? ' · still to do: ' + left + ' — run again.' : ' · COMPLETE'));
}

// Run once. Re-running replaces the existing trigger rather than adding another.
function installHeadlineTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'repairHeadlines') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('repairHeadlines').timeBased().everyDays(1).atHour(7).create();
  Logger.log('✓ repairHeadlines will run every morning around 7am.');
}
