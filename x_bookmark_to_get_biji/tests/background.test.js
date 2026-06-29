/**
 * Unit tests for pure functions extracted from background.js.
 *
 * Since background.js is a Chrome extension service worker that relies on
 * browser APIs (chrome.*, fetch, crypto), we re-define the pure functions
 * here for isolated testing. This covers URL escaping, filename building,
 * URL whitelisting, and markdown content generation.
 */

import { describe, it, expect } from 'vitest';

// ── Re-defined pure functions from background.js ────────────────────────────

const ALLOWED_FETCH_HOSTS = ['x.com', 'twitter.com', 'mobile.twitter.com'];

function escapeMarkdownLinkUrl(url) {
  return url.replace(/[()]/g, function (c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase();
  });
}

function escapeMarkdownLinkText(text) {
  return text.replace(/[[\]]/g, '\\$&');
}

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

function buildFileName(tweetData, articleContent, isArticle) {
  var handle = 'unknown';
  var tweetUrl = tweetData.tweetUrl || tweetData.url || '';
  try {
    var pathname = new URL(tweetUrl).pathname;
    var firstSegment = pathname.split('/')[1];
    if (firstSegment) handle = firstSegment;
  } catch (_) { /* use default */ }

  var title = '';
  if (isArticle && articleContent && articleContent.title) {
    title = articleContent.title;
  } else {
    title = tweetData.text || tweetData.cardText || tweetData.fallbackText || '';
  }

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

function stripArticleMetadataPrefix(body, title, author) {
  var lines = body.split('\n');
  var cleanAuthor = (author || '').split('\n')[0].trim();
  var cleanTitle = (title || '').trim();
  var i = 0;
  var maxScan = Math.min(lines.length, 25);

  while (i < maxScan) {
    var line = lines[i].trim();
    if (!line) { i++; continue; }
    if (cleanTitle && line === cleanTitle) { i++; continue; }
    if (cleanAuthor && line === cleanAuthor) { i++; continue; }
    if (/^@\w+$/.test(line)) { i++; continue; }
    if (line === '·') { i++; continue; }
    if (/^\d{1,2}月\d{1,2}日$/.test(line)) { i++; continue; }
    if (/^\d{1,2}\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(line)) { i++; continue; }
    if (/^(Follow|回关|关注|Edited)$/i.test(line)) { i++; continue; }
    if (/^[\d,.]+[万亿KkMm]?$/.test(line)) { i++; continue; }
    break;
  }

  return lines.slice(i).join('\n').trim();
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
  var cleanBody = buildGetnoteBody(tweetData, articleContent);
  var lines = [];

  lines.push('# ' + title);
  lines.push('');
  lines.push('> 来源: ' + sourceUrl);
  lines.push('> 作者: ' + author);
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

// ── Tests ───────────────────────────────────────────────────────────────────

describe('escapeMarkdownLinkUrl', () => {
  it('returns normal URLs unchanged', () => {
    expect(escapeMarkdownLinkUrl('https://example.com/page')).toBe('https://example.com/page');
  });

  it('escapes parentheses that would break markdown link syntax', () => {
    expect(escapeMarkdownLinkUrl('https://en.wikipedia.org/wiki/Foo_(bar)')).toBe(
      'https://en.wikipedia.org/wiki/Foo_%28bar%29'
    );
  });

  it('escapes multiple parentheses', () => {
    expect(escapeMarkdownLinkUrl('https://example.com/(a)/(b)')).toBe(
      'https://example.com/%28a%29/%28b%29'
    );
  });

  it('handles URL with no special characters', () => {
    expect(escapeMarkdownLinkUrl('https://x.com/user/status/123')).toBe(
      'https://x.com/user/status/123'
    );
  });
});

describe('escapeMarkdownLinkText', () => {
  it('returns normal text unchanged', () => {
    expect(escapeMarkdownLinkText('https://example.com')).toBe('https://example.com');
  });

  it('escapes square brackets that would break markdown link label', () => {
    expect(escapeMarkdownLinkText('https://example.com/[test]')).toBe(
      'https://example.com/\\[test\\]'
    );
  });

  it('escapes nested brackets', () => {
    expect(escapeMarkdownLinkText('[link](url)')).toBe('\\[link\\](url)');
  });
});

describe('isAllowedFetchUrl', () => {
  it('allows x.com URLs', () => {
    expect(isAllowedFetchUrl('https://x.com/user/status/123')).toBe(true);
  });

  it('allows twitter.com URLs', () => {
    expect(isAllowedFetchUrl('https://twitter.com/user/status/123')).toBe(true);
  });

  it('allows mobile.twitter.com URLs', () => {
    expect(isAllowedFetchUrl('https://mobile.twitter.com/user/status/123')).toBe(true);
  });

  it('rejects other domains', () => {
    expect(isAllowedFetchUrl('https://evil.com/page')).toBe(false);
  });

  it('rejects subdomains of x.com', () => {
    expect(isAllowedFetchUrl('https://sub.x.com/page')).toBe(false);
  });

  it('rejects invalid URLs', () => {
    expect(isAllowedFetchUrl('not-a-url')).toBe(false);
  });

  it('rejects empty string', () => {
    expect(isAllowedFetchUrl('')).toBe(false);
  });
});

describe('chooseArticleFetchUrl', () => {
  it('keeps a matching article URL', () => {
    expect(chooseArticleFetchUrl(
      'https://x.com/i/article/2071431813533491586',
      { tweetUrl: 'https://x.com/ianneo_ai/status/2071431813533491586' }
    )).toBe('https://x.com/i/article/2071431813533491586');
  });

  it('falls back to the current tweet URL when X returns stale article DOM', () => {
    expect(chooseArticleFetchUrl(
      'https://x.com/i/article/2071253665093194144',
      { tweetUrl: 'https://x.com/ianneo_ai/status/2071431813533491586' }
    )).toBe('https://x.com/ianneo_ai/status/2071431813533491586');
  });
});

describe('buildFileName', () => {
  it('extracts handle from tweet URL', () => {
    var result = buildFileName(
      { tweetUrl: 'https://x.com/elonmusk/status/123', text: 'Hello world' },
      null, false
    );
    expect(result).toMatch(/^elonmusk-Hello world-/);
    expect(result).toMatch(/\.md$/);
  });

  it('sanitizes unsafe filename characters', () => {
    var result = buildFileName(
      { tweetUrl: 'https://x.com/user/status/123', text: 'file/name:with*bad|chars' },
      null, false
    );
    expect(result).not.toMatch(/[\\/:*?"<>|]/);
  });

  it('strips control characters and null bytes', () => {
    var result = buildFileName(
      { tweetUrl: 'https://x.com/user/status/123', text: 'hello\x00world\x1ftest' },
      null, false
    );
    expect(result).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it('uses article title when isArticle is true', () => {
    var result = buildFileName(
      { tweetUrl: 'https://x.com/user/status/123', text: 'tweet text' },
      { title: 'My Great Article' },
      true
    );
    expect(result).toMatch(/^user-My Great Article-/);
  });

  it('uses "untitled" when no text content', () => {
    var result = buildFileName(
      { tweetUrl: 'https://x.com/user/status/123' },
      null, false
    );
    expect(result).toMatch(/^user-untitled-/);
  });

  it('strips leading dots to prevent hidden files', () => {
    var result = buildFileName(
      { tweetUrl: 'https://x.com/user/status/123', text: '...hidden' },
      null, false
    );
    expect(result).toMatch(/^user-hidden-/);
  });

  it('truncates long titles at word boundary', () => {
    var longTitle = 'This is a very long title that should be truncated because it exceeds the fifty character limit we set';
    var result = buildFileName(
      { tweetUrl: 'https://x.com/user/status/123', text: longTitle },
      null, false
    );
    // Title portion should be <= 50 chars (before timestamp)
    var titlePart = result.split('-').slice(1, -1).join('-');
    expect(titlePart.length).toBeLessThanOrEqual(50);
  });

  it('uses "unknown" when URL has no handle', () => {
    var result = buildFileName(
      { tweetUrl: '', text: 'hello' },
      null, false
    );
    expect(result).toMatch(/^unknown-hello-/);
  });

  it('caps handle at 30 characters', () => {
    var longHandle = 'a'.repeat(50);
    var result = buildFileName(
      { tweetUrl: 'https://x.com/' + longHandle + '/status/123', text: 'test' },
      null, false
    );
    var handlePart = result.split('-')[0];
    expect(handlePart.length).toBeLessThanOrEqual(30);
  });
});

describe('stripArticleMetadataPrefix', () => {
  it('strips title and author from beginning', () => {
    var body = 'My Article\nJohn Doe\n@johndoe\n·\nFollow\n\nThe actual content starts here.';
    var result = stripArticleMetadataPrefix(body, 'My Article', 'John Doe');
    expect(result).toBe('The actual content starts here.');
  });

  it('strips Chinese date format', () => {
    var body = '3月15日\nActual content';
    var result = stripArticleMetadataPrefix(body, '', '');
    expect(result).toBe('Actual content');
  });

  it('strips English date format', () => {
    var body = '15 Jan 2025\nActual content';
    var result = stripArticleMetadataPrefix(body, '', '');
    expect(result).toBe('Actual content');
  });

  it('strips engagement numbers', () => {
    var body = '27\n270\n31万\n302K\nActual content';
    var result = stripArticleMetadataPrefix(body, '', '');
    expect(result).toBe('Actual content');
  });

  it('preserves content that is not metadata', () => {
    var body = 'This is not metadata, it is real content.';
    var result = stripArticleMetadataPrefix(body, '', '');
    expect(result).toBe('This is not metadata, it is real content.');
  });

  it('handles empty body', () => {
    expect(stripArticleMetadataPrefix('', '', '')).toBe('');
  });

  it('stops stripping at first non-metadata line', () => {
    var body = '@handle\n·\nReal content starts here\n27\nMore content';
    var result = stripArticleMetadataPrefix(body, '', '');
    expect(result).toBe('Real content starts here\n27\nMore content');
  });
});

describe('Get Note helpers', () => {
  it('requires both GETNOTE_CLIENT_ID and GETNOTE_API_KEY before saving', () => {
    expect(getMissingGetnoteCredentialNames({})).toEqual([
      'GETNOTE_CLIENT_ID',
      'GETNOTE_API_KEY',
    ]);
    expect(getMissingGetnoteCredentialNames({
      getnoteClientId: 'cli_test',
    })).toEqual(['GETNOTE_API_KEY']);
    expect(getMissingGetnoteCredentialNames({
      encryptedGetnoteApiKey: { iv: [1], data: [2] },
    })).toEqual(['GETNOTE_CLIENT_ID']);
    expect(getMissingGetnoteCredentialNames({
      getnoteClientId: 'cli_test',
      encryptedGetnoteApiKey: { iv: [1], data: [2] },
    })).toEqual([]);
  });

  it('builds title from article title and normalizes whitespace', () => {
    var title = buildGetnoteTitle(
      { text: 'tweet fallback' },
      { title: '  My\nGreat   Article  ' }
    );
    expect(title).toBe('My Great Article');
  });

  it('cleans X wrapper text from article titles', () => {
    expect(buildGetnoteTitle({}, { title: 'Jane on X: "Actual Article Title"' })).toBe(
      'Actual Article Title'
    );
    expect(buildGetnoteTitle({}, { title: 'Actual Article Title / X' })).toBe(
      'Actual Article Title'
    );
  });

  it('falls back when the fetched article title is generic X chrome', () => {
    var title = buildGetnoteTitle(
      { cardText: 'Card Preview Article Title' },
      { title: 'Articles' }
    );
    expect(title).toBe('Card Preview Article Title');
  });

  it('uses the article title extracted from the original page when fetched title is generic', () => {
    var title = buildGetnoteTitle(
      {
        articleTitle: 'AI 时代最危险的错觉，就是你觉得自己什么都能做',
        cardText: 'Card Preview Article Title',
      },
      { title: 'X Article' }
    );
    expect(title).toBe('AI 时代最危险的错觉，就是你觉得自己什么都能做');
  });

  it('treats misspelled generic X Artical as unusable', () => {
    var title = buildGetnoteTitle(
      {
        articleTitle: 'AI 时代最危险的错觉，就是你觉得自己什么都能做',
      },
      { title: 'X Artical' }
    );
    expect(title).toBe('AI 时代最危险的错觉，就是你觉得自己什么都能做');
  });

  it('derives the article title from fetched body when DOM title fallback was discarded', () => {
    var title = buildGetnoteTitle(
      { author: 'Ianneo' },
      {
        title: 'X Artical',
        body: 'AI 时代最危险的错觉，就是你觉得自己什么都能做\nIanneo\n@ianneo_ai\n·\n正文第一段',
      }
    );
    expect(title).toBe('AI 时代最危险的错觉，就是你觉得自己什么都能做');
  });

  it('falls back to X Article when no title source exists', () => {
    expect(buildGetnoteTitle({}, null)).toBe('X Article');
  });

  it('builds markdown with cleaned article body and omits article images', () => {
    var markdown = buildGetnoteMarkdown(
      {
        author: 'Jane',
        tweetUrl: 'https://x.com/jane/status/123',
      },
      {
        title: 'Launch Notes',
        body: 'Launch Notes\nJane\n@jane\n·\nActual article body',
        imageUrls: ['https://pbs.twimg.com/media/foo?format=jpg&name=large'],
      }
    );
    expect(markdown).toContain('# Launch Notes');
    expect(markdown).toContain('Actual article body');
    expect(markdown).not.toContain('@jane');
    expect(markdown).not.toContain('## 图片');
    expect(markdown).not.toContain('pbs.twimg.com/media/foo');
  });

  it('builds markdown from a regular X post without article content', () => {
    var markdown = buildGetnoteMarkdown(
      {
        author: 'Jane',
        tweetUrl: 'https://x.com/jane/status/456',
        text: '普通消息也应该保存到 Get 笔记',
      },
      null
    );
    expect(markdown).toContain('# 普通消息也应该保存到 Get 笔记');
    expect(markdown).toContain('普通消息也应该保存到 Get 笔记');
    expect(markdown).not.toContain('（未提取到正文）');
  });

  it('extracts note id from supported Get Note response shapes', () => {
    expect(extractGetnoteNoteId({ data: { note_id: '190' } })).toBe('190');
    expect(extractGetnoteNoteId({ note_id: '191' })).toBe('191');
    expect(extractGetnoteNoteId({ data: { id: 192 } })).toBe('192');
  });

  it('formats Get Note API errors with the server message when available', () => {
    expect(formatGetnoteApiError(401, { error: { message: '鉴权失败' } })).toBe(
      'Get 笔记保存失败: 鉴权失败'
    );
    expect(formatGetnoteApiError(500, null)).toBe('Get 笔记保存失败，HTTP 500');
  });
});
