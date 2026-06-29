// Background service worker
// Handles X Article fetching, Get Note saving, and optional local archives.
//
// Archive saving strategy:
//   1. Primary: Native messaging host (writes to any user-chosen folder)
//   2. Fallback: chrome.downloads.download() to the Downloads folder

const MAX_HISTORY = 200;
const NATIVE_HOST_NAME = 'com.btl.file_writer';

// Allowed hostnames for background tab fetching (security whitelist)
const ALLOWED_FETCH_HOSTS = ['x.com', 'twitter.com', 'mobile.twitter.com'];
const GETNOTE_API_BASE = 'https://openapi.biji.com/open/api/v1';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'SAVE_TO_GETNOTE') {
    handleBookmarkRequest(message.tweetData, message.articleUrl, message.quotedTweetUrl)
      .then(async (result) => {
        if (result.tldr) {
          // Save to history (non-blocking)
          saveToHistory(message.tweetData, result.tldr, result.isArticle);
        }

        // Download local archive files only if user has enabled it
        var prefs = await chrome.storage.sync.get({ autoDownloadMd: true });
        var archive = null;
        if (prefs.autoDownloadMd) {
          var senderTabId = sender && sender.tab ? sender.tab.id : null;
          archive = await saveArchiveFiles(message.tweetData, result.tldr, result.articleContent, result.quotedFullContent, result.isArticle, result.mode, senderTabId);
        }

        sendResponse({
          success: true,
          tldr: result.tldr,
          mode: result.mode,
          aiError: !!result.aiError,
          getnote: result.getnote || null,
          archive: archive,
        });
      })
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // Native folder picker — opens a macOS folder dialog via the native host.
  // The popup fires this and does NOT wait for the response (fire-and-forget),
  // so the popup stays interactive while the Finder dialog is open.
  // Background saves the result to sync storage; popup listens via onChanged.
  if (message.type === 'PICK_NATIVE_FOLDER') {
    chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'pick_folder' })
      .then(async function (result) {
        if (result && result.success) {
          await chrome.storage.sync.set({
            mdFolderPath: result.path,
            mdFolderName: result.name,
          });
        }
        sendResponse(result);
      })
      .catch(function (err) {
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  // Ping native host to check if it's installed
  if (message.type === 'PING_NATIVE_HOST') {
    chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'ping' })
      .then(function (result) { sendResponse(result); })
      .catch(function () { sendResponse({ success: false }); });
    return true;
  }
});

// ── History persistence ──────────────────────────────────────────────────────

async function saveToHistory(tweetData, tldr, isArticle) {
  try {
    var result = await chrome.storage.local.get({ history: [] });
    var history = result.history;

    // Build a short preview from the original tweet text (first 120 chars)
    var previewSource = tweetData.text || tweetData.cardText
      || tweetData.quotedText || tweetData.fallbackText || '';
    var tweetPreview = previewSource.slice(0, 120);
    if (previewSource.length > 120) tweetPreview += '...';

    var entry = {
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      timestamp: Date.now(),
      author: tweetData.author || '',
      tweetUrl: tweetData.tweetUrl || tweetData.url || '',
      tweetPreview: tweetPreview,
      tldr: tldr,
      isArticle: isArticle,
    };

    history.unshift(entry);
    if (history.length > MAX_HISTORY) {
      history = history.slice(0, MAX_HISTORY);
    }

    await chrome.storage.local.set({ history: history });
  } catch (_) {
    // History save failure is non-critical — silently ignore
  }
}

// ── Local archive saving (native host + chrome.downloads fallback) ──────────

async function saveArchiveFiles(tweetData, tldr, articleContent, quotedFullContent, isArticle, mode, senderTabId) {
  var archive = { markdown: null };
  archive.markdown = await saveMarkdownFile(tweetData, tldr, articleContent, quotedFullContent, isArticle, mode, senderTabId);
  return archive;
}

async function saveMarkdownFile(tweetData, tldr, articleContent, quotedFullContent, isArticle, mode, senderTabId) {
  try {
    var markdown = buildMarkdownContent(tweetData, tldr, articleContent, quotedFullContent, isArticle, mode);
    var fileName = buildFileName(tweetData, articleContent, isArticle);

    // 1. Primary: native messaging host (writes to any user-chosen folder)
    var written = await writeViaNativeHost(markdown, fileName);
    if (written) {
      return {
        status: 'saved',
        fileName: fileName,
        method: 'native',
      };
    }

    // 2. Fallback: content-script download via <a download> tag.
    //    More reliable than chrome.downloads for filename handling on Windows,
    //    where chrome.downloads ignores the filename parameter for data/blob URLs.
    if (senderTabId) {
      var csWritten = await writeViaContentScript(senderTabId, markdown, fileName);
      if (csWritten) return { status: 'saved', fileName: fileName, method: 'content-script' };
    }

    // 3. Last resort: chrome.downloads API (filename may be incorrect on Windows)
    await writeViaDownloads(markdown, fileName);
    return {
      status: 'saved',
      fileName: fileName,
      method: 'downloads',
    };
  } catch (err) {
    console.log('[background] saveMarkdownFile error:', err.message);
    // Log save failure for debug info display in popup
    chrome.storage.local.set({
      lastSave: { timestamp: Date.now(), success: false, error: err.message },
    });
    return { status: 'failed', error: err.message };
  }
}

// Write markdown via the native messaging host.
// Reads the user's chosen folder path from sync storage and sends the
// file content to the Python host for writing.
// Returns true on success, false if the host is not installed or write fails.
async function writeViaNativeHost(markdown, fileName) {
  try {
    var syncData = await chrome.storage.sync.get({ mdFolderPath: '' });
    if (!syncData.mdFolderPath) return false;

    var fullPath = syncData.mdFolderPath + '/' + fileName;
    var response = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
      action: 'write_file',
      path: fullPath,
      content: markdown,
    });
    if (response && response.success) {
      chrome.storage.local.set({
        lastSave: { timestamp: Date.now(), success: true, path: response.path, method: 'native' },
      });
      return true;
    }
    console.log('[background] Native host write returned error:', response && response.error);
    return false;
  } catch (err) {
    console.log('[background] Native host write failed:', err.message);
    return false;
  }
}

// Download via content script: send markdown to the active tab where it creates
// a Blob and triggers download using an <a download="filename.md"> tag.
// The HTML download attribute reliably sets filenames across all platforms,
// unlike chrome.downloads which ignores the filename param on Windows.
async function writeViaContentScript(tabId, markdown, fileName) {
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'SAVE_MARKDOWN',
      markdown: markdown,
      fileName: fileName,
    });
    chrome.storage.local.set({
      lastSave: { timestamp: Date.now(), success: true, path: 'Downloads/' + fileName, method: 'content-script' },
    });
    return true;
  } catch (err) {
    console.log('[background] Content script download failed:', err.message);
    return false;
  }
}

// Last resort: save via chrome.downloads to the Downloads/x_bookmark_to_get_biji/ subfolder.
// Tracks actual download completion before logging success.
//
// Uses Blob URL instead of data URL because Windows Chrome ignores the
// `filename` parameter for data: URL downloads, producing generic names
// like "下载.txt" instead of the specified filename with .md extension.
async function writeViaDownloads(markdown, fileName) {
  var fullPath = 'x_bookmark_to_get_biji/' + fileName;

  // Prefer Blob URL — works in service workers since Chrome 116+ and
  // ensures the filename parameter is respected on all platforms.
  // Fall back to data URL for older Chrome versions.
  var downloadUrl;
  var blobUrl = null;
  try {
    var blob = new Blob([markdown], { type: 'text/plain' });
    blobUrl = URL.createObjectURL(blob);
    downloadUrl = blobUrl;
  } catch (_) {
    downloadUrl = 'data:text/plain;charset=utf-8,' + encodeURIComponent(markdown);
  }

  var downloadId = await chrome.downloads.download({
    url: downloadUrl,
    filename: fullPath,
    saveAs: false,
    conflictAction: 'uniquify',
  });

  // Wait for actual download completion before logging result
  return new Promise(function (resolve) {
    function cleanupBlob() {
      if (blobUrl) {
        // Small delay so Chrome finishes reading the blob before we revoke it
        setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 5000);
      }
    }
    function onChanged(delta) {
      if (delta.id !== downloadId) return;
      if (delta.state && delta.state.current === 'complete') {
        chrome.downloads.onChanged.removeListener(onChanged);
        cleanupBlob();
        chrome.storage.local.set({
          lastSave: { timestamp: Date.now(), success: true, path: 'Downloads/' + fullPath, method: 'downloads' },
        });
        resolve();
      } else if (delta.state && delta.state.current === 'interrupted') {
        chrome.downloads.onChanged.removeListener(onChanged);
        cleanupBlob();
        chrome.storage.local.set({
          lastSave: { timestamp: Date.now(), success: false, error: 'download interrupted', method: 'downloads' },
        });
        resolve();
      }
    }
    chrome.downloads.onChanged.addListener(onChanged);
    // Safety timeout: resolve after 30s even if no state change fires
    setTimeout(function () { chrome.downloads.onChanged.removeListener(onChanged); cleanupBlob(); resolve(); }, 30000);
  });
}

// Strip metadata prefix from article body that duplicates the markdown header.
// X Article pages render title, author info, date, and engagement counts
// before the actual content — these are already shown in the markdown header.
function stripArticleMetadataPrefix(body, title, author) {
  var lines = body.split('\n');
  var cleanAuthor = (author || '').split('\n')[0].trim();
  var cleanTitle = (title || '').trim();
  var i = 0;
  var maxScan = Math.min(lines.length, 25);

  while (i < maxScan) {
    var line = lines[i].trim();
    if (!line) { i++; continue; }
    // Skip article title (already shown as ### heading)
    if (cleanTitle && line === cleanTitle) { i++; continue; }
    // Skip author name (already in metadata block)
    if (cleanAuthor && line === cleanAuthor) { i++; continue; }
    // Skip @handle
    if (/^@\w+$/.test(line)) { i++; continue; }
    // Skip dot separators
    if (line === '·') { i++; continue; }
    // Skip date patterns (Chinese: X月X日, English: D Mon YYYY)
    if (/^\d{1,2}月\d{1,2}日$/.test(line)) { i++; continue; }
    if (/^\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(line)) { i++; continue; }
    // Skip follow/edit button text
    if (/^(Follow|回关|关注|Edited)$/i.test(line)) { i++; continue; }
    // Skip engagement numbers (e.g. 27, 270, 31万, 302K)
    if (/^[\d,.]+[万亿KkMm]?$/.test(line)) { i++; continue; }
    // Non-metadata line — stop stripping
    break;
  }

  return lines.slice(i).join('\n').trim();
}

// Escape special characters in URLs to prevent markdown link injection.
// Parentheses inside a URL would break the [text](url) syntax, and
// square brackets in the display text would break the link label.
function escapeMarkdownLinkUrl(url) {
  return url.replace(/[()]/g, function (c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase();
  });
}

function escapeMarkdownLinkText(text) {
  return text.replace(/[[\]]/g, '\\$&');
}

// Build the markdown content string from tweet/article data.
function buildMarkdownContent(tweetData, tldr, articleContent, quotedFullContent, isArticle, mode) {
  var author = tweetData.author || 'unknown';
  var tweetUrl = tweetData.tweetUrl || tweetData.url || '';
  var now = new Date();
  var dateStr = now.getFullYear() + '-'
    + String(now.getMonth() + 1).padStart(2, '0') + '-'
    + String(now.getDate()).padStart(2, '0') + ' '
    + String(now.getHours()).padStart(2, '0') + ':'
    + String(now.getMinutes()).padStart(2, '0');

  var lines = [];

  // Title
  var title = isArticle && articleContent && articleContent.title
    ? articleContent.title
    : author;
  lines.push('# ' + title);
  lines.push('');

  // Metadata block
  lines.push('> **Author**: ' + author);
  lines.push('> **Source**: ' + tweetUrl);
  lines.push('> **Date**: ' + dateStr);

  // Engagement metrics (if available)
  var metrics = tweetData.metrics;
  if (metrics) {
    lines.push('> **Replies**: ' + (metrics.replies || '0')
      + ' · **Retweets**: ' + (metrics.retweets || '0')
      + ' · **Likes**: ' + (metrics.likes || '0')
      + ' · **Views**: ' + (metrics.views || '0'));
  }

  lines.push('');
  lines.push('---');
  lines.push('');

  // Original content section (included in original and raw modes)
  if (mode === 'original' || mode === 'raw') {
    lines.push('## Original Content');
    lines.push('');

    if (isArticle && articleContent) {
      var cleanBody = stripArticleMetadataPrefix(articleContent.body, articleContent.title, author);
      if (articleContent.title) {
        lines.push('### ' + articleContent.title);
        lines.push('');
      }
      lines.push(cleanBody);
    } else if (tweetData.text) {
      lines.push(tweetData.text);
    } else if (tweetData.cardText) {
      lines.push(tweetData.cardText);
    } else if (tweetData.fallbackText) {
      // fallbackText from X Articles may also contain metadata prefix
      lines.push(stripArticleMetadataPrefix(tweetData.fallbackText, '', author));
    }
    lines.push('');

    // Quoted content (if present)
    var quotedBody = quotedFullContent && quotedFullContent.body
      ? quotedFullContent.body
      : (tweetData.quotedText || '');
    if (quotedBody) {
      var quotedBy = tweetData.quotedAuthor || 'unknown';
      lines.push('### Quoted Content (by ' + quotedBy + ')');
      lines.push('');
      lines.push(quotedBody);
      lines.push('');
    }

    // Card text (if separate from main text)
    if (!isArticle && tweetData.text && tweetData.cardText) {
      lines.push('### Attached Card');
      lines.push('');
      lines.push(tweetData.cardText);
      lines.push('');
    }

    if (tweetData.referencedUrls && tweetData.referencedUrls.length > 0) {
      lines.push('### Referenced Links');
      lines.push('');
      for (var i = 0; i < tweetData.referencedUrls.length; i++) {
        var linkUrl = tweetData.referencedUrls[i];
        lines.push('- [' + escapeMarkdownLinkText(linkUrl) + '](' + escapeMarkdownLinkUrl(linkUrl) + ')');
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

// Build a sanitized filename like "handle-title-20260211-143022.md"
// Format: x-account handle, title (article title or tweet excerpt), timestamp
function buildFileName(tweetData, articleContent, isArticle) {
  // Extract X handle from tweet URL (e.g., "https://x.com/elonmusk/status/123")
  var handle = 'unknown';
  var tweetUrl = tweetData.tweetUrl || tweetData.url || '';
  try {
    var pathname = new URL(tweetUrl).pathname;
    var firstSegment = pathname.split('/')[1];
    if (firstSegment) handle = firstSegment;
  } catch (_) { /* use default */ }

  // Derive a short title from article title or tweet text
  var title = '';
  if (isArticle && articleContent && articleContent.title) {
    title = articleContent.title;
  } else {
    title = tweetData.text || tweetData.cardText || tweetData.fallbackText || '';
  }

  // Sanitize handle and title for use in filenames:
  // - Remove control characters (U+0000–U+001F, U+007F) and null bytes
  // - Replace filesystem-unsafe characters
  // - Strip leading dots to prevent hidden files
  var safeHandle = handle
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim().slice(0, 30);
  var safeTitle = title
    .replace(/[\n\r]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 50);
  // Remove trailing incomplete words if title was truncated
  if (title.length > 50) {
    var lastSpace = safeTitle.lastIndexOf(' ');
    if (lastSpace > 20) safeTitle = safeTitle.slice(0, lastSpace);
  }
  if (!safeTitle) safeTitle = 'untitled';

  var now = new Date();
  var timeStamp = now.getFullYear()
    + String(now.getMonth() + 1).padStart(2, '0')
    + String(now.getDate()).padStart(2, '0')
    + '-' + String(now.getHours()).padStart(2, '0')
    + String(now.getMinutes()).padStart(2, '0')
    + String(now.getSeconds()).padStart(2, '0');
  return safeHandle + '-' + safeTitle + '-' + timeStamp + '.md';
}

// ── API Key encryption (AES-GCM via Web Crypto API) ─────────────────────────

async function getOrCreateEncryptionKey() {
  var stored = await chrome.storage.local.get('encKey');
  if (stored.encKey) {
    return await crypto.subtle.importKey(
      'raw', new Uint8Array(stored.encKey), 'AES-GCM', false, ['encrypt', 'decrypt']
    );
  }
  // First run — generate a new 256-bit key, store raw bytes locally (never synced)
  var key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  var exported = await crypto.subtle.exportKey('raw', key);
  await chrome.storage.local.set({ encKey: Array.from(new Uint8Array(exported)) });
  return key;
}

async function decryptApiKey(encrypted) {
  var key = await getOrCreateEncryptionKey();
  var decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(encrypted.iv) },
    key,
    new Uint8Array(encrypted.data)
  );
  return new TextDecoder().decode(decrypted);
}

// ── Get Note persistence ───────────────────────────────────────────────────

async function getGetnoteCredentials() {
  var localData = await chrome.storage.local.get([
    'getnoteClientId',
    'encryptedGetnoteApiKey',
  ]);
  var clientId = (localData.getnoteClientId || '').trim();
  var missing = getMissingGetnoteCredentialNames(localData);
  if (missing.length > 0) {
    return { missing: missing };
  }

  try {
    return {
      clientId: clientId,
      apiKey: await decryptApiKey(localData.encryptedGetnoteApiKey),
      missing: [],
    };
  } catch (_) {
    throw new Error('GETNOTE_API_KEY 解密失败，请在插件设置中重新保存');
  }
}

function getMissingGetnoteCredentialNames(localData) {
  var missing = [];
  if (!((localData && localData.getnoteClientId) || '').trim()) {
    missing.push('GETNOTE_CLIENT_ID');
  }
  if (!(localData && localData.encryptedGetnoteApiKey)) {
    missing.push('GETNOTE_API_KEY');
  }
  return missing;
}

async function markGetnoteSetupRequired(message) {
  await chrome.storage.local.set({
    getnoteSetupRequired: true,
    lastGetnoteSave: {
      timestamp: Date.now(),
      success: false,
      error: message,
    },
  });
  try {
    await chrome.action.setBadgeText({ text: 'GET' });
    await chrome.action.setBadgeBackgroundColor({ color: '#f4212e' });
  } catch (_) {
    // Badge updates are best-effort only.
  }
}

async function clearGetnoteSetupRequired() {
  await chrome.storage.local.set({ getnoteSetupRequired: false });
  try {
    await chrome.action.setBadgeText({ text: '' });
  } catch (_) {
    // Badge updates are best-effort only.
  }
}

function normalizeGetnoteTitle(title) {
  var value = (title || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\n\r]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return '';

  value = value
    .replace(/\s+\|\s+(?:X|Twitter)$/i, '')
    .replace(/\s+\/\s+(?:X|Twitter)$/i, '')
    .replace(/\s+-\s+(?:X|Twitter)$/i, '')
    .trim();

  var quotedTitle = value.match(/^.+?\s+on\s+X[:：]\s*["“「]?(.+?)["”」]?\s*$/i)
    || value.match(/^X\s+上的.+?[:：]\s*["“「]?(.+?)["”」]?\s*$/i)
    || value.match(/^.+?在\s*X\s*上[:：]\s*["“「]?(.+?)["”」]?\s*$/i);
  if (quotedTitle && quotedTitle[1]) {
    value = quotedTitle[1].trim();
  }

  return value
    .replace(/^["“「'‘]+/, '')
    .replace(/["”」'’]+$/, '')
    .trim();
}

function isUsefulGetnoteTitle(title) {
  var value = normalizeGetnoteTitle(title);
  if (!value || value.length < 2) return false;
  if (/^(X|Twitter|Home|(?:X\s+)?Artic(?:le|al)s?|Notifications|Messages|Bookmarks)$/i.test(value)) return false;
  return true;
}

function deriveGetnoteTitleFromArticleBody(body, author) {
  var cleanAuthor = normalizeGetnoteTitle((author || '').split('\n')[0]);
  var lines = (body || '').split('\n');
  var maxScan = Math.min(lines.length, 20);

  for (var i = 0; i < maxScan; i++) {
    var title = normalizeGetnoteTitle(lines[i]);
    if (!isUsefulGetnoteTitle(title)) continue;
    if (cleanAuthor && title === cleanAuthor) continue;
    if (/^@\w+$/.test(title)) continue;
    if (title === '·') continue;
    if (/^(Follow|Following|关注|已关注|回关|Edited)$/i.test(title)) continue;
    if (/^\d{1,2}月\d{1,2}日$/.test(title)) continue;
    if (/^\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(title)) continue;
    if (/^[\d,.]+[万亿KkMm]?$/.test(title)) continue;
    return title;
  }

  return '';
}

function buildGetnoteTitle(tweetData, articleContent) {
  var candidates = [
    articleContent && articleContent.title,
    articleContent && deriveGetnoteTitleFromArticleBody(articleContent.body, tweetData.author),
    tweetData.articleTitle,
    tweetData.text,
    tweetData.cardText,
    tweetData.fallbackText,
    tweetData.quotedText,
  ];

  for (var i = 0; i < candidates.length; i++) {
    var title = normalizeGetnoteTitle(candidates[i]);
    if (isUsefulGetnoteTitle(title)) return title.slice(0, 120);
  }

  return 'X Article';
}

function buildGetnoteBody(tweetData, articleContent) {
  if (articleContent && articleContent.body) {
    return stripArticleMetadataPrefix(
      articleContent.body,
      articleContent.title || '',
      tweetData.author || 'unknown'
    );
  }

  var parts = [];
  var text = (tweetData.text || '').trim();
  var cardText = (tweetData.cardText || '').trim();
  var fallbackText = (tweetData.fallbackText || '').trim();
  var quotedText = (tweetData.quotedText || '').trim();

  if (text) {
    parts.push(text);
  }
  if (cardText && cardText !== text) {
    parts.push('### 卡片内容\n\n' + cardText);
  }
  if (!text && !cardText && fallbackText) {
    parts.push(stripArticleMetadataPrefix(fallbackText, '', tweetData.author || 'unknown'));
  }
  if (quotedText) {
    var quotedTitle = tweetData.quotedAuthor
      ? '### 引用内容（' + tweetData.quotedAuthor + '）'
      : '### 引用内容';
    parts.push(quotedTitle + '\n\n' + quotedText);
  }

  return parts.join('\n\n').trim();
}

function buildGetnoteMarkdown(tweetData, articleContent) {
  var title = buildGetnoteTitle(tweetData, articleContent);
  var author = tweetData.author || 'unknown';
  var sourceUrl = tweetData.tweetUrl || tweetData.url || '';
  var now = new Date();
  var dateStr = now.getFullYear() + '-'
    + String(now.getMonth() + 1).padStart(2, '0') + '-'
    + String(now.getDate()).padStart(2, '0') + ' '
    + String(now.getHours()).padStart(2, '0') + ':'
    + String(now.getMinutes()).padStart(2, '0');

  var cleanBody = buildGetnoteBody(tweetData, articleContent);

  var lines = [];
  lines.push('# ' + title);
  lines.push('');
  lines.push('> 来源: ' + sourceUrl);
  lines.push('> 作者: ' + author);
  lines.push('> 保存时间: ' + dateStr);

  var metrics = tweetData.metrics;
  if (metrics) {
    lines.push('> 互动: 回复 ' + (metrics.replies || '0')
      + ' · 转发 ' + (metrics.retweets || '0')
      + ' · 喜欢 ' + (metrics.likes || '0')
      + ' · 浏览 ' + (metrics.views || '0'));
  }

  lines.push('');
  lines.push('## 原文');
  lines.push('');
  lines.push(cleanBody || '（未提取到正文）');

  if (tweetData.referencedUrls && tweetData.referencedUrls.length > 0) {
    lines.push('');
    lines.push('## 相关链接');
    lines.push('');
    tweetData.referencedUrls.forEach(function (url) {
      lines.push('- [' + escapeMarkdownLinkText(url) + '](' + escapeMarkdownLinkUrl(url) + ')');
    });
  }

  return lines.join('\n').trim();
}

function hasGetnoteContent(tweetData, articleContent) {
  if (buildGetnoteBody(tweetData || {}, articleContent).trim()) return true;
  return !!(tweetData && tweetData.referencedUrls && tweetData.referencedUrls.length > 0);
}

async function saveBookmarkToGetNote(tweetData, articleContent, isArticle) {
  if (!hasGetnoteContent(tweetData, articleContent)) {
    return { status: 'skipped' };
  }

  var credentials;
  try {
    credentials = await getGetnoteCredentials();
  } catch (err) {
    await markGetnoteSetupRequired(err.message);
    return { status: 'missing_credentials', message: err.message };
  }

  if (credentials.missing && credentials.missing.length > 0) {
    var missingMessage = '请先在插件设置中填写 ' + credentials.missing.join(' 和 ');
    await markGetnoteSetupRequired(missingMessage);
    return { status: 'missing_credentials', message: missingMessage };
  }

  var payload = {
    title: buildGetnoteTitle(tweetData, articleContent),
    content: buildGetnoteMarkdown(tweetData, articleContent),
    note_type: 'plain_text',
    tags: [isArticle ? 'X文章' : 'X推文', 'Get笔记'],
    parent_id: 0,
  };
  try {
    var data = await callGetnoteSave(credentials.apiKey, credentials.clientId, payload);
    var noteId = extractGetnoteNoteId(data);
    await clearGetnoteSetupRequired();
    await chrome.storage.local.set({
      lastGetnoteSave: {
        timestamp: Date.now(),
        success: true,
        noteId: noteId,
        title: payload.title,
      },
    });
    return {
      status: 'saved',
      noteId: noteId,
      noteUrl: noteId ? ('https://biji.com/note/' + noteId) : '',
    };
  } catch (err) {
    await chrome.storage.local.set({
      lastGetnoteSave: {
        timestamp: Date.now(),
        success: false,
        error: err.message,
      },
    });
    return { status: 'failed', message: err.message };
  }
}

async function callGetnoteSave(apiKey, clientId, payload) {
  var res = await fetch(GETNOTE_API_BASE + '/resource/note/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-ID': clientId,
      Authorization: apiKey,
    },
    body: JSON.stringify(payload),
  });

  var data = await res.json().catch(function () { return null; });
  if (!res.ok || (data && data.success === false)) {
    throw new Error(formatGetnoteApiError(res.status, data));
  }
  if (!data) {
    throw new Error('Get 笔记 API 返回了空响应');
  }
  return data;
}

function extractGetnoteNoteId(data) {
  if (!data) return '';
  if (data.data && data.data.note_id) return String(data.data.note_id);
  if (data.note_id) return String(data.note_id);
  if (data.data && data.data.id) return String(data.data.id);
  return '';
}

function formatGetnoteApiError(status, data) {
  var err = data && data.error;
  if (err && err.message) {
    return 'Get 笔记保存失败: ' + err.message;
  }
  if (data && data.msg) {
    return 'Get 笔记保存失败: ' + data.msg;
  }
  return 'Get 笔记保存失败，HTTP ' + status;
}

// ── URL whitelist for background tab fetching ────────────────────────────────

function isAllowedFetchUrl(url) {
  try {
    var parsed = new URL(url);
    return ALLOWED_FETCH_HOSTS.includes(parsed.hostname);
  } catch (_) {
    return false;
  }
}

function getXContentId(url) {
  try {
    var parsed = new URL(url);
    var match = parsed.pathname.match(/\/status\/(\d+)/)
      || parsed.pathname.match(/\/i\/article\/(\d+)/)
      || parsed.pathname.match(/\/articles?\/(\d+)/);
    return match ? match[1] : '';
  } catch (_) {
    return '';
  }
}

function chooseArticleFetchUrl(articleUrl, tweetData) {
  var tweetUrl = (tweetData && (tweetData.tweetUrl || tweetData.url)) || '';
  var tweetId = getXContentId(tweetUrl);
  var articleId = getXContentId(articleUrl);
  if (tweetId && articleId && tweetId !== articleId) {
    return tweetUrl;
  }
  return articleUrl;
}

// ── Main handler ────────────────────────────────────────────────────────────────

async function handleBookmarkRequest(tweetData, articleUrl, quotedTweetUrl) {
  // Fetch full article content if an article URL was detected
  let articleContent = null;
  var articleFetchUrl = chooseArticleFetchUrl(articleUrl, tweetData);
  if (articleFetchUrl) {
    articleContent = await fetchPageContent(articleFetchUrl);
  }

  // Fetch full quoted tweet / thread content if:
  //   - a quoted-tweet URL was detected, AND
  //   - the inline preview text is short (< 500 chars) — meaning likely truncated
  let quotedFullContent = null;
  if (quotedTweetUrl) {
    const inlineLen = (tweetData.quotedText || '').length;
    if (inlineLen < 500) {
      quotedFullContent = await fetchPageContent(quotedTweetUrl);
    }
  }

  const isArticle = !!(articleContent && articleContent.body);
  const getnote = await saveBookmarkToGetNote(tweetData, articleContent, isArticle);
  return { tldr: '', articleContent, quotedFullContent, isArticle, mode: 'raw', getnote };
}

// ── Page content fetching (articles & quoted tweets) ────────────────────────────

async function fetchPageContent(pageUrl) {
  if (!isAllowedFetchUrl(pageUrl)) return null;

  // Extract the numeric ID from the URL (article ID or status ID) for
  // verification inside the background tab.  X is a SPA with aggressive
  // caching — the tab may briefly render stale content from a previous
  // page before navigating to the requested URL.  We use the ID to confirm
  // that the tab actually loaded the right page.
  var idMatch = pageUrl.match(/\/(\d{10,})(?:\/|$)/);
  var expectedId = idMatch ? idMatch[1] : '';
  var isArticleUrl = /\/(articles?)\//i.test(pageUrl);

  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: pageUrl, active: false });
    tabId = tab.id;

    await waitForTabLoad(tabId, 15000);
    await sleep(4000);

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractPageContent,
      args: [expectedId, isArticleUrl],
    });

    await chrome.tabs.remove(tabId);
    tabId = null;

    return (results && results[0] && results[0].result) || null;
  } catch (_) {
    if (tabId) { try { await chrome.tabs.remove(tabId); } catch (__) { /* ignore */ } }
    return null;
  }
}

function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    function cleanup() {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    }
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        cleanup();
        resolve();
      }
    };
    // Clean up if the tab is closed/crashed before load completes
    const onRemoved = (id) => {
      if (id === tabId) {
        cleanup();
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    setTimeout(() => { cleanup(); resolve(); }, timeoutMs);
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function extractPageContent(expectedId, isArticleUrl) {
  function cleanArticleTitleCandidate(text) {
    var value = (text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!value) return '';

    value = value
      .replace(/\s+\|\s+(?:X|Twitter)$/i, '')
      .replace(/\s+\/\s+(?:X|Twitter)$/i, '')
      .replace(/\s+-\s+(?:X|Twitter)$/i, '')
      .trim();

    var quotedTitle = value.match(/^.+?\s+on\s+X[:：]\s*["“「]?(.+?)["”」]?\s*$/i)
      || value.match(/^X\s+上的.+?[:：]\s*["“「]?(.+?)["”」]?\s*$/i)
      || value.match(/^.+?在\s*X\s*上[:：]\s*["“「]?(.+?)["”」]?\s*$/i);
    if (quotedTitle && quotedTitle[1]) {
      value = quotedTitle[1].trim();
    }

    value = value
      .replace(/^["“「'‘]+/, '')
      .replace(/["”」'’]+$/, '')
      .trim();

    return value;
  }

  function isLikelyArticleTitle(text) {
    var value = cleanArticleTitleCandidate(text);
    if (!value || value.length < 3 || value.length > 220) return false;
    if (/^@\w+$/.test(value)) return false;
    if (/^(X|Twitter|Home|(?:X\s+)?Artic(?:le|al)s?|Notifications|Messages|Bookmarks)$/i.test(value)) return false;
    if (/^(Follow|Following|关注|已关注|回关|Edited)$/i.test(value)) return false;
    if (/^\d{1,2}月\d{1,2}日$/.test(value)) return false;
    if (/^\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(value)) return false;
    if (/^[\d,.]+[万亿KkMm]?$/.test(value)) return false;
    return true;
  }

  function pickTitleFromTextBlock(text) {
    var lines = (text || '').split('\n');
    for (var i = 0; i < lines.length; i++) {
      var candidate = cleanArticleTitleCandidate(lines[i]);
      if (isLikelyArticleTitle(candidate)) return candidate;
    }
    return '';
  }

  function readMetaArticleTitle() {
    var selectors = [
      'meta[property="og:title"]',
      'meta[name="twitter:title"]',
      'meta[name="title"]',
    ];
    for (var i = 0; i < selectors.length; i++) {
      var meta = document.querySelector(selectors[i]);
      var content = meta ? meta.getAttribute('content') : '';
      var candidate = cleanArticleTitleCandidate(content);
      if (isLikelyArticleTitle(candidate)) return candidate;
    }
    var docTitle = cleanArticleTitleCandidate(document.title);
    return isLikelyArticleTitle(docTitle) ? docTitle : '';
  }

  function findHeadingTitleOutsideBody(bodyContainer) {
    var headings = document.querySelectorAll('main h1, main [role="heading"][aria-level="1"]');
    for (var i = 0; i < headings.length; i++) {
      if (bodyContainer && bodyContainer.contains(headings[i])) continue;
      var candidate = cleanArticleTitleCandidate(headings[i].innerText || headings[i].textContent || '');
      if (isLikelyArticleTitle(candidate)) return candidate;
    }
    return '';
  }

  function findNearbyArticleTitle(bodyContainer, includeTextFallback) {
    if (!bodyContainer || !bodyContainer.parentElement) return '';

    var parent = bodyContainer.parentElement;
    var siblings = [];
    var child = parent.firstElementChild;
    while (child && child !== bodyContainer) {
      siblings.push(child);
      child = child.nextElementSibling;
    }

    for (var i = 0; i < siblings.length; i++) {
      var heading = siblings[i].matches && siblings[i].matches('h1, [role="heading"][aria-level="1"]')
        ? siblings[i]
        : siblings[i].querySelector && siblings[i].querySelector('h1, [role="heading"][aria-level="1"]');
      if (!heading) continue;
      var headingTitle = cleanArticleTitleCandidate(heading.innerText || heading.textContent || '');
      if (isLikelyArticleTitle(headingTitle)) return headingTitle;
    }

    if (includeTextFallback) {
      for (var j = 0; j < siblings.length; j++) {
        var textTitle = pickTitleFromTextBlock(siblings[j].innerText || siblings[j].textContent || '');
        if (textTitle) return textTitle;
      }
    }

    return '';
  }

  function extractArticleTitle(bodyContainer) {
    var title = findNearbyArticleTitle(bodyContainer, false)
      || readMetaArticleTitle()
      || findHeadingTitleOutsideBody(bodyContainer)
      || findNearbyArticleTitle(bodyContainer, true);
    if (title) return title;

    var fallbackTitle = cleanArticleTitleCandidate(document.title);
    return isLikelyArticleTitle(fallbackTitle) ? fallbackTitle : 'X Article';
  }

  return new Promise((resolve) => {
    var attempts = 0;
    var maxAttempts = 16;
    var resolving = false;

    function finishResult(result) {
      if (resolving) return;
      resolving = true;
      clearInterval(timer);
      resolve(result);
    }

    var timer = setInterval(function () {
      attempts++;

      // Guard: verify the tab actually loaded the expected page.
      // X is a SPA with aggressive caching — the tab may briefly show
      // stale content from a previous page before the router navigates
      // to the requested URL.  If the URL doesn't contain the expected
      // numeric ID, skip this poll cycle and wait for navigation.
      if (expectedId && window.location.href.indexOf(expectedId) === -1) {
        if (attempts < maxAttempts) return; // keep waiting
        // Gave up — return null instead of grabbing wrong content
        clearInterval(timer);
        resolve(null);
        return;
      }

      // 1. Article-specific selectors (highest confidence — exact testid match)
      var articleSelectors = [
        '[data-testid="noteBody"]',
        '[data-testid="richTextContainer"]',
        '[data-testid="articleBody"]',
        '[data-testid="article-content"]',
      ];
      for (var i = 0; i < articleSelectors.length; i++) {
        var el = document.querySelector(articleSelectors[i]);
        if (el && el.innerText.trim().length > 100) {
          finishResult({
            title: extractArticleTitle(el),
            body: el.innerText.trim().slice(0, 15000),
          });
          return;
        }
      }

      // 2. Thread detection — only for tweet/status URLs, NOT article URLs.
      //    On article URLs, X may render cached/recommended tweets before the
      //    article content loads.  Grabbing those tweets would return wrong content.
      if (!isArticleUrl) {
        var articles = document.querySelectorAll('article[data-testid="tweet"]');
        if (articles.length >= 1) {
          var textParts = [];
          var firstAuthor = null;
          for (var j = 0; j < articles.length && textParts.length < 10; j++) {
            var authorEl = articles[j].querySelector('[data-testid="User-Name"]');
            var authorName = authorEl ? authorEl.innerText.split('\n')[0] : '';
            if (j === 0) {
              firstAuthor = authorName;
            } else if (authorName !== firstAuthor) {
              break;
            }
            var tweetEl = articles[j].querySelector('[data-testid="tweetText"]');
            if (tweetEl && tweetEl.innerText.trim()) {
              textParts.push(tweetEl.innerText);
            }
          }
          var combined = textParts.join('\n\n');
          if (combined.length > 50) {
            clearInterval(timer);
            resolve({ title: '', body: combined.slice(0, 15000) });
            return;
          }
        }
      }

      // 3. X Article focus mode: article body rendered as plain elements with
      //    h1/h2 section headings, no special data-testid markers.
      var mainEl = document.querySelector('main');
      if (mainEl) {
        var h1List = mainEl.querySelectorAll('h1');
        if (h1List.length >= 2) {
          var bodyContainer = h1List[0].parentElement;
          if (bodyContainer && bodyContainer.innerText.trim().length > 200) {
            var statusEls = bodyContainer.querySelectorAll('[role="status"]');
            for (var s = 0; s < statusEls.length; s++) statusEls[s].remove();
            finishResult({
              title: extractArticleTitle(bodyContainer),
              body: bodyContainer.innerText.trim().slice(0, 15000),
            });
            return;
          }
        }
      }

      // 4. Final fallback after all polls exhausted
      if (attempts >= maxAttempts) {
        clearInterval(timer);
        var contentArea = document.querySelector('[data-testid="primaryColumn"]') || mainEl;
        if (contentArea && contentArea.innerText.length > 200) {
          finishResult({
            title: extractArticleTitle(contentArea),
            body: contentArea.innerText.slice(0, 15000),
          });
        } else {
          resolve(null);
        }
      }
    }, 500);
  });
}
