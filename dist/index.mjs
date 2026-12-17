// src/index.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
var FLOMO_API_ENDPOINT = "https://flomoapp.com/api/v1/memo/updated/";
var FLOMO_WEB_ORIGIN = "https://v.flomoapp.com";
var FLOMO_SIGN_SALT = "dbbc3dd73364b4084c3a69346e0ce2b2";
var PAGE_LIMIT = 200;
var MAX_PAGES_PER_SYNC = 200;
var MAX_ZIP_BYTES = 120 * 1024 * 1024;
var MAX_HTML_ENTRY_BYTES = 50 * 1024 * 1024;
var MAX_MARKDOWN_CHARS = 24000;
var EMIT_BATCH_SIZE = 50;
var FLOMO_HEADERS_BASE = {
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Origin: FLOMO_WEB_ORIGIN,
  Referer: `${FLOMO_WEB_ORIGIN}/`,
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
};
function resolveSyncMode(raw) {
  const s = String(raw ?? "api").trim().toLowerCase();
  return s === "export" ? "export" : "api";
}
function clampMaxMemos(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0)
    return 2000;
  return Math.max(50, Math.min(20000, Math.floor(n)));
}
function parseTagFilter(raw) {
  const text = String(raw ?? "").trim();
  if (!text)
    return [];
  const out = [];
  const seen = new Set;
  for (const part of text.split(/[,;\n]+/)) {
    const cleaned = part.trim().replace(/^#+/, "").replace(/\/+$/, "");
    const key = cleaned.toLowerCase();
    if (cleaned && !seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}
function extractAccessToken(raw) {
  if (!raw)
    return null;
  let trimmed = raw.trim();
  if (!trimmed)
    return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const candidate = parsed.access_token ?? parsed.data?.access_token ?? parsed.token ?? parsed.data?.token;
      if (typeof candidate === "string" && candidate.trim()) {
        trimmed = candidate.trim();
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }
  trimmed = trimmed.replace(/^bearer\s+/i, "").trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || /[\r\n\0]/.test(trimmed))
    return null;
  return trimmed;
}
function computeFlomoSign(params) {
  const keys = Object.keys(params).filter((k) => k !== "sign" && params[k] !== undefined && params[k] !== "").sort();
  const base = keys.map((k) => `${k}=${params[k]}`).join("&");
  return crypto.createHash("md5").update(base + FLOMO_SIGN_SALT, "utf8").digest("hex");
}
function buildSignedMemoUrl(options) {
  const limit = Math.max(1, Math.min(PAGE_LIMIT, Math.floor(options.limit)));
  const latestUpdatedAt = Math.max(0, Math.floor(options.latestUpdatedAt));
  const nowSeconds = options.nowSeconds !== undefined ? Math.floor(options.nowSeconds) : Math.floor(Date.now() / 1000);
  const params = {
    limit: String(limit),
    latest_updated_at: String(latestUpdatedAt),
    tz: "8:0",
    timestamp: String(nowSeconds),
    api_key: "flomo_web",
    app_version: "4.0",
    platform: "web",
    webp: "1"
  };
  const slug = (options.latestSlug ?? "").trim();
  if (slug) {
    params.latest_slug = slug;
  }
  params.sign = computeFlomoSign(params);
  return `${FLOMO_API_ENDPOINT}?${new URLSearchParams(params).toString()}`;
}
function parseFlomoDateToISO(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return new Date().toISOString();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1000000000000 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  const s = String(raw).trim();
  if (/^\d{10,13}$/.test(s)) {
    const num = Number(s);
    const ms = num > 1000000000000 ? num : num * 1000;
    return new Date(ms).toISOString();
  }
  const localMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (localMatch) {
    const iso = `${localMatch[1]}-${localMatch[2]}-${localMatch[3]}T${localMatch[4]}:${localMatch[5]}:${localMatch[6]}+08:00`;
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime()))
      return d.toISOString();
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime()))
    return parsed.toISOString();
  return new Date().toISOString();
}
function parseFlomoDateToUnixSeconds(raw) {
  const iso = parseFlomoDateToISO(raw);
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
function decodeHtmlEntities(input) {
  return input.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
    const cp = parseInt(hex, 16);
    return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
  }).replace(/&#(\d+);/g, (_, dec) => {
    const cp = parseInt(dec, 10);
    return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
  }).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, " ");
}
function convertInlineHtml(html) {
  let s = html;
  s = s.replace(/<br\s*\/?>/gi, `
`);
  s = s.replace(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_, d1, d2, d3, inner) => {
    const href = decodeHtmlEntities((d1 ?? d2 ?? d3 ?? "").trim());
    const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    if (!href)
      return label;
    if (!label || label === href)
      return href;
    return `[${label}](${href})`;
  });
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""));
    return code ? `\`${code}\`` : "";
  });
  s = s.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_, inner) => {
    const text = convertInlineHtml(inner).trim();
    return text ? `**${text}**` : "";
  });
  s = s.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_, inner) => {
    const text = convertInlineHtml(inner).trim();
    return text ? `*${text}*` : "";
  });
  s = s.replace(/<mark\b[^>]*>([\s\S]*?)<\/mark>/gi, (_, inner) => {
    const text = convertInlineHtml(inner).trim();
    return text ? `==${text}==` : "";
  });
  s = s.replace(/<(?:del|s)\b[^>]*>([\s\S]*?)<\/(?:del|s)>/gi, (_, inner) => {
    const text = convertInlineHtml(inner).trim();
    return text ? `~~${text}~~` : "";
  });
  s = s.replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(s);
}
function flomoHtmlToMarkdown(rawHtml) {
  if (!rawHtml || !rawHtml.trim())
    return "";
  let s = rawHtml.replace(/\r\n?/g, `
`);
  s = s.replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "");
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    return code ? `

\`\`\`
${code}
\`\`\`

` : "";
  });
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => {
    const text = flomoHtmlToMarkdown(inner);
    if (!text)
      return "";
    return `

` + text.split(`
`).map((line) => line.trim() ? `> ${line}` : ">").join(`
`) + `

`;
  });
  s = s.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_, inner) => {
    let idx = 0;
    const items = inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, liInner) => {
      idx += 1;
      const body = convertInlineHtml(liInner.replace(/<\/?p\b[^>]*>/gi, " ")).replace(/\s*\n\s*/g, " ").trim();
      return body ? `${idx}. ${body}
` : "";
    });
    return `

${items.replace(/<[^>]+>/g, "").trim()}

`;
  });
  s = s.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_, inner) => {
    const items = inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, liInner) => {
      const body = convertInlineHtml(liInner.replace(/<\/?p\b[^>]*>/gi, " ")).replace(/\s*\n\s*/g, " ").trim();
      return body ? `- ${body}
` : "";
    });
    return `

${items.replace(/<[^>]+>/g, "").trim()}

`;
  });
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => {
    const text = convertInlineHtml(inner).trim();
    return text ? `

${"#".repeat(Number(lvl))} ${text}

` : "";
  });
  s = s.replace(/<(?:p|div)\b[^>]*>([\s\S]*?)<\/(?:p|div)>/gi, (_, inner) => {
    const text = convertInlineHtml(inner).trim();
    return text ? `${text}

` : `
`;
  });
  s = convertInlineHtml(s);
  return s.split(`
`).map((line) => line.replace(/[ \t]+$/g, "")).join(`
`).replace(/\n{3,}/g, `

`).trim();
}
function extractTagsFromMarkdown(markdown) {
  const tags = [];
  const seen = new Set;
  const re = /(?:^|[\s\u3000，。；！？、（）()[\]【】])#([^\s#<>"'`.,;:!?()[\]{}，。；！？、]+)/gu;
  let match;
  while ((match = re.exec(markdown)) !== null) {
    const candidate = (match[1] ?? "").replace(/\/+$/, "").trim();
    if (!candidate)
      continue;
    if (candidate.startsWith("#"))
      continue;
    if (/^[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(candidate))
      continue;
    const key = candidate.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(candidate);
    }
  }
  return tags;
}
function mergeTags(apiTags, markdown) {
  const out = [];
  const seen = new Set;
  const pushTag = (raw) => {
    const cleaned = raw.trim().replace(/^#+/, "").replace(/\/+$/, "");
    if (!cleaned)
      return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  };
  if (Array.isArray(apiTags)) {
    for (const t of apiTags) {
      if (typeof t === "string")
        pushTag(t);
      else if (t && typeof t === "object") {
        pushTag(String(t.name ?? t.tag ?? t.content ?? ""));
      }
    }
  }
  for (const t of extractTagsFromMarkdown(markdown)) {
    pushTag(t);
  }
  return out;
}
function matchesTagFilter(tags, filter) {
  if (filter.length === 0)
    return true;
  if (tags.length === 0)
    return false;
  const lowerTags = tags.map((t) => t.toLowerCase());
  return filter.some((f) => {
    const lf = f.toLowerCase();
    return lowerTags.some((t) => t === lf || t.startsWith(`${lf}/`));
  });
}
function stripInlineFormatting(line) {
  return line.replace(/^#{1,6}\s+/, "").replace(/^>\s*/, "").replace(/^(?:[-*+]|\d+\.)\s+/, "").replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/(\*\*|__|~~|==|`)/g, "").replace(/(^|\s)\*([^*]+)\*(?=\s|$)/g, "$1$2").replace(/\s+/g, " ").trim();
}
function deriveMemoTitle(markdown, savedAtIso) {
  const lines = markdown.split(`
`).map((l) => stripInlineFormatting(l)).filter(Boolean);
  for (const line of lines) {
    const withoutLeadingTags = line.replace(/^(?:#[^\s#]+\s*)+/u, "").trim();
    if (withoutLeadingTags.length > 0) {
      return truncate(withoutLeadingTags, 84);
    }
  }
  if (lines.length > 0) {
    return truncate(lines[0], 84);
  }
  const stamp = savedAtIso.replace("T", " ").slice(0, 16);
  return `flomo · ${stamp}`;
}
function deriveMemoDescription(markdown) {
  const plain = markdown.split(`
`).map((l) => stripInlineFormatting(l)).filter(Boolean).join(" · ").trim();
  if (!plain)
    return;
  return truncate(plain, 240);
}
function truncate(text, maxLen) {
  if (text.length <= maxLen)
    return text;
  return `${text.slice(0, maxLen - 1).trimEnd()}…`;
}
function formatSourceLabel(rawSource) {
  const s = (rawSource ?? "").trim().toLowerCase();
  if (!s)
    return "flomo";
  const map = {
    web: "Web",
    ios: "iOS",
    android: "Android",
    wechat: "WeChat",
    api: "API",
    desktop: "Desktop",
    mac: "macOS",
    chrome: "Chrome Extension",
    export: "Official Export"
  };
  return map[s] ?? rawSource.trim();
}
function isAuthFailure(code, message) {
  if (code === -10 || code === 401 || code === 403)
    return true;
  return /auth|unauth|login|token|permission|forbidden|unauthorized|expired|登录|登陆|鉴权|权限|失效/i.test(message);
}
function normalizeApiMemo(memo) {
  const slug = String(memo.slug ?? memo.id ?? "").trim();
  if (!slug)
    return null;
  const baseMarkdown = flomoHtmlToMarkdown(String(memo.content ?? ""));
  const tags = mergeTags(memo.tags, baseMarkdown);
  const createdIso = parseFlomoDateToISO(memo.created_at ?? memo.updated_at);
  const updatedIso = parseFlomoDateToISO(memo.updated_at ?? memo.created_at);
  const imageLines = [];
  let coverImageUrl;
  if (Array.isArray(memo.files)) {
    for (const file of memo.files) {
      const url = String(file?.url ?? file?.thumbnail_url ?? "").trim();
      if (!url || !/^https?:\/\//i.test(url))
        continue;
      if (!coverImageUrl) {
        coverImageUrl = String(file?.thumbnail_url ?? file?.url ?? "").trim();
      }
      const alt = String(file?.name ?? "Attachment").replace(/[\[\]]/g, "");
      imageLines.push(`![${alt}](${url})`);
    }
  }
  let rawContent = baseMarkdown;
  if (imageLines.length > 0) {
    rawContent = rawContent ? `${rawContent}

${imageLines.join(`

`)}` : imageLines.join(`

`);
  }
  if (rawContent.length > MAX_MARKDOWN_CHARS) {
    rawContent = `${rawContent.slice(0, MAX_MARKDOWN_CHARS)}

…`;
  }
  const memoUrl = `${FLOMO_WEB_ORIGIN}/mine/?memo_id=${encodeURIComponent(slug)}`;
  const title = deriveMemoTitle(baseMarkdown, createdIso);
  const description = deriveMemoDescription(baseMarkdown);
  const fields = [
    { label: "Source", value: formatSourceLabel(memo.source) }
  ];
  if (tags.length > 0) {
    fields.push({ label: "Tags", value: tags.map((t) => `#${t}`).join(" ") });
  }
  if (memo.updated_at && memo.updated_at !== memo.created_at) {
    fields.push({ label: "Updated", value: updatedIso.slice(0, 10) });
  }
  if (memo.pin === 1 || memo.pin === true) {
    fields.push({ label: "Pinned", value: "Yes" });
  }
  if (typeof memo.linked_count === "number" && memo.linked_count > 0) {
    fields.push({ label: "Linked Memos", value: String(memo.linked_count) });
  }
  const actions = [
    { label: "Open in flomo", kind: "openURL", target: memoUrl }
  ];
  return {
    sourceId: slug,
    identifier: `flomo/${slug}`,
    url: memoUrl,
    title,
    description,
    savedAt: createdIso,
    rawContent: rawContent || title,
    contentFormat: "markdown",
    coverImageUrl,
    tags,
    fields,
    actions
  };
}
function extractHtmlFilesFromZipBuffer(buf) {
  if (buf.length < 22) {
    throw new Error("ZIP archive is too small or corrupted.");
  }
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22;i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 101010256) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP file: End of Central Directory not found.");
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error("Invalid ZIP file: Central Directory out of bounds.");
  }
  const results = [];
  let cursor = cdOffset;
  for (let idx = 0;idx < totalEntries; idx += 1) {
    if (cursor + 46 > buf.length)
      break;
    if (buf.readUInt32LE(cursor) !== 33639248)
      break;
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const fileName = buf.subarray(cursor + 46, cursor + 46 + fileNameLen).toString("utf8");
    cursor += 46 + fileNameLen + extraLen + commentLen;
    const normalizedName = fileName.replace(/\\/g, "/");
    if (!normalizedName || normalizedName.endsWith("/") || normalizedName.startsWith("__MACOSX/") || normalizedName.includes("/__MACOSX/") || normalizedName.includes("..")) {
      continue;
    }
    if (!/\.html?$/i.test(normalizedName)) {
      continue;
    }
    if (uncompressedSize > MAX_HTML_ENTRY_BYTES) {
      throw new Error(`HTML entry "${normalizedName}" exceeds ${Math.round(MAX_HTML_ENTRY_BYTES / (1024 * 1024))} MB limit.`);
    }
    if (localHeaderOffset + 30 > buf.length)
      continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 67324752)
      continue;
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length)
      continue;
    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressed, {
        maxOutputLength: MAX_HTML_ENTRY_BYTES
      });
    } else {
      continue;
    }
    results.push({ name: normalizedName, content: data.toString("utf8") });
  }
  return results;
}
function findMatchingDivClose(html, openEnd) {
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = openEnd;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0)
        return match.index;
    } else if (!match[0].endsWith("/>")) {
      depth += 1;
    }
  }
  return -1;
}
function extractDivByClass(html, className) {
  const openRe = new RegExp(`<div\\b[^>]*class\\s*=\\s*(?:"[^"]*\\b${className}\\b[^"]*"|'[^']*\\b${className}\\b[^']*')[^>]*>`, "i");
  const m = openRe.exec(html);
  if (!m)
    return "";
  const start = m.index + m[0].length;
  const end = findMatchingDivClose(html, start);
  return end >= start ? html.slice(start, end) : "";
}
function parseFlomoExportHtml(html) {
  const memos = [];
  const memoOpenRe = /<div\b[^>]*class\s*=\s*(?:"[^"]*\bmemo\b[^"]*"|'[^']*\bmemo\b[^']*')[^>]*>/gi;
  let match;
  while ((match = memoOpenRe.exec(html)) !== null) {
    const start = match.index + match[0].length;
    const end = findMatchingDivClose(html, start);
    if (end < start)
      break;
    const block = html.slice(start, end);
    const timeRaw = extractDivByClass(block, "time").replace(/<[^>]+>/g, "").trim();
    const contentHtml = extractDivByClass(block, "content");
    const filesHtml = extractDivByClass(block, "files");
    const files = [];
    if (filesHtml) {
      const srcRe = /(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
      let fm;
      while ((fm = srcRe.exec(filesHtml)) !== null) {
        const ref = decodeHtmlEntities((fm[1] ?? fm[2] ?? "").trim());
        if (ref)
          files.push(ref);
      }
    }
    if (timeRaw || contentHtml.trim() || files.length > 0) {
      memos.push({ time: timeRaw, contentHtml, files });
    }
    memoOpenRe.lastIndex = end + "</div>".length;
  }
  return memos;
}
function expandHome(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed === "~")
    return process.env.HOME || trimmed;
  if (trimmed.startsWith("~/") && process.env.HOME) {
    return path.join(process.env.HOME, trimmed.slice(2));
  }
  return trimmed;
}
function loadExportBundle(rawPath) {
  const resolved = path.resolve(expandHome(rawPath));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Export file or folder not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(resolved).filter((f) => /\.html?$/i.test(f) && !f.startsWith(".")).sort();
    if (entries.length === 0) {
      throw new Error(`No .html files found inside directory: ${resolved}. Pick flomo's index.html or .zip export.`);
    }
    const docs = entries.map((name) => {
      const full = path.join(resolved, name);
      const st = fs.statSync(full);
      if (st.size > MAX_HTML_ENTRY_BYTES) {
        throw new Error(`Export HTML "${name}" is larger than 50 MB.`);
      }
      return { name, content: fs.readFileSync(full, "utf8") };
    });
    const sig = `dir:${entries.length}:${Math.floor(stat.mtimeMs)}`;
    return { resolvedPath: resolved, baseDir: resolved, signature: sig, htmlDocs: docs };
  }
  if (/\.zip$/i.test(resolved)) {
    if (stat.size > MAX_ZIP_BYTES) {
      throw new Error("Export ZIP archive exceeds 120 MB safety limit.");
    }
    const buf = fs.readFileSync(resolved);
    const docs = extractHtmlFilesFromZipBuffer(buf);
    if (docs.length === 0) {
      throw new Error("No flomo HTML files found inside this ZIP archive. Export HTML from v.flomoapp.com → Settings → Account → Export.");
    }
    const sig = `zip:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    return { resolvedPath: resolved, baseDir: null, signature: sig, htmlDocs: docs };
  }
  if (/\.html?$/i.test(resolved)) {
    if (stat.size > MAX_HTML_ENTRY_BYTES) {
      throw new Error("Export HTML file exceeds 50 MB safety limit.");
    }
    const content = fs.readFileSync(resolved, "utf8");
    const sig = `html:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    return {
      resolvedPath: resolved,
      baseDir: path.dirname(resolved),
      signature: sig,
      htmlDocs: [{ name: path.basename(resolved), content }]
    };
  }
  throw new Error("Unsupported export file type. Choose a flomo .zip archive, index.html file, or extracted export folder.");
}
function normalizeExportMemo(memo, baseDir, exportFilePath) {
  const baseMarkdown = flomoHtmlToMarkdown(memo.contentHtml);
  const tags = mergeTags([], baseMarkdown);
  const savedAt = parseFlomoDateToISO(memo.time);
  const hash = crypto.createHash("sha256").update(`${memo.time}
${baseMarkdown}`, "utf8").digest("hex").slice(0, 16);
  const sourceId = `export-${hash}`;
  const attachmentNotes = [];
  for (const ref of memo.files) {
    if (/^https?:\/\//i.test(ref)) {
      attachmentNotes.push(`![Attachment](${ref})`);
    } else if (baseDir) {
      const localPath = path.resolve(baseDir, ref);
      if (localPath.startsWith(baseDir + path.sep) && fs.existsSync(localPath)) {
        attachmentNotes.push(`- Attachment: \`${ref}\``);
      } else {
        attachmentNotes.push(`- Attachment: \`${ref}\``);
      }
    } else {
      attachmentNotes.push(`- Attachment: \`${ref}\``);
    }
  }
  let rawContent = baseMarkdown;
  if (attachmentNotes.length > 0) {
    rawContent = rawContent ? `${rawContent}

${attachmentNotes.join(`
`)}` : attachmentNotes.join(`
`);
  }
  if (rawContent.length > MAX_MARKDOWN_CHARS) {
    rawContent = `${rawContent.slice(0, MAX_MARKDOWN_CHARS)}

…`;
  }
  const title = deriveMemoTitle(baseMarkdown, savedAt);
  const description = deriveMemoDescription(baseMarkdown);
  const fields = [
    { label: "Source", value: "Official Export" }
  ];
  if (tags.length > 0) {
    fields.push({ label: "Tags", value: tags.map((t) => `#${t}`).join(" ") });
  }
  if (memo.files.length > 0) {
    fields.push({ label: "Attachments", value: String(memo.files.length) });
  }
  const actions = [
    { label: "Open flomo Web", kind: "openURL", target: `${FLOMO_WEB_ORIGIN}/mine/` },
    { label: "Reveal Export File", kind: "revealPath", target: exportFilePath }
  ];
  return {
    sourceId,
    identifier: `flomo/${sourceId}`,
    url: `${FLOMO_WEB_ORIGIN}/mine/`,
    title,
    description,
    savedAt,
    rawContent: rawContent || title,
    contentFormat: "markdown",
    tags,
    fields,
    actions
  };
}
function parseCursor(raw) {
  if (!raw)
    return null;
  try {
    const obj = JSON.parse(raw);
    if (obj && obj.v === 1 && (obj.mode === "api" || obj.mode === "export")) {
      return obj;
    }
    return null;
  } catch {
    return null;
  }
}
async function fetchMemoPage(token, options, signal) {
  const url = buildSignedMemoUrl(options);
  let resp;
  try {
    resp = await fetch(url, {
      method: "GET",
      headers: {
        ...FLOMO_HEADERS_BASE,
        Authorization: `Bearer ${token}`
      },
      signal
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "network",
      message: `Failed to reach flomo API: ${msg}`,
      retryable: true
    };
  }
  if (resp.status === 401 || resp.status === 403) {
    return {
      ok: false,
      code: "auth_invalid",
      message: "flomo rejected your Access Token (HTTP 401/403). Sign in to v.flomoapp.com and copy a fresh access_token from localStorage → me."
    };
  }
  if (resp.status === 429) {
    return {
      ok: false,
      code: "rate_limit",
      message: "flomo API rate limit hit (HTTP 429). Retry shortly.",
      retryable: true
    };
  }
  if (!resp.ok) {
    return {
      ok: false,
      code: "network",
      message: `flomo API returned HTTP ${resp.status}.`,
      retryable: resp.status >= 500
    };
  }
  let body;
  try {
    body = await resp.json();
  } catch {
    return {
      ok: false,
      code: "network",
      message: "flomo API returned non-JSON response (session or endpoint changed)."
    };
  }
  if (!body || typeof body !== "object") {
    return {
      ok: false,
      code: "network",
      message: "flomo API returned an empty response."
    };
  }
  if (body.code !== 0) {
    const msg = String(body.message || `flomo API error (code ${body.code})`);
    if (isAuthFailure(body.code, msg)) {
      return {
        ok: false,
        code: "auth_invalid",
        message: `flomo authentication failed: ${msg}. Copy a fresh access_token from v.flomoapp.com.`
      };
    }
    return {
      ok: false,
      code: "network",
      message: `flomo API error: ${msg}`
    };
  }
  if (!Array.isArray(body.data)) {
    return {
      ok: false,
      code: "network",
      message: "flomo API returned malformed memo list."
    };
  }
  return { ok: true, data: body.data };
}
var plugin = {
  async validate(ctx) {
    const mode = resolveSyncMode(ctx.config.syncMode);
    if (mode === "export") {
      const exportPath = String(ctx.config.exportPath ?? "").trim();
      if (!exportPath) {
        return ctx.fail("config_invalid", "Export File Path is required in Offline Export mode. Choose flomo's exported .zip or index.html file.");
      }
      let bundle;
      try {
        bundle = loadExportBundle(exportPath);
      } catch (err) {
        return ctx.fail("config_invalid", err instanceof Error ? err.message : String(err));
      }
      let memoCount = 0;
      for (const doc of bundle.htmlDocs) {
        memoCount += parseFlomoExportHtml(doc.content).length;
      }
      if (memoCount === 0) {
        return ctx.fail("config_invalid", 'No flomo memos (<div class="memo">) were found in the selected export file.');
      }
      return {
        summary: `Export verified (${memoCount} memos in ${bundle.htmlDocs.length} HTML file${bundle.htmlDocs.length === 1 ? "" : "s"})`
      };
    }
    const token = extractAccessToken(ctx.secrets.accessToken);
    if (!token) {
      return ctx.fail("config_invalid", "flomo Access Token is required in Web API mode. Open v.flomoapp.com → DevTools → Application → Local Storage → me → copy access_token.");
    }
    const res = await fetchMemoPage(token, { limit: 1, latestUpdatedAt: 0 }, ctx.signal);
    if (!res.ok) {
      return ctx.fail(res.code, res.message, { retryable: res.retryable });
    }
    return {
      summary: res.data.length > 0 ? "Connected to flomo Web API (token verified)" : "Connected to flomo Web API (account has 0 memos yet)"
    };
  },
  async sync(ctx) {
    const mode = resolveSyncMode(ctx.config.syncMode);
    const tagFilter = parseTagFilter(ctx.config.tagFilter);
    const maxMemos = clampMaxMemos(ctx.config.maxMemos);
    const prevCursor = ctx.mode === "full" ? null : parseCursor(ctx.cursor);
    if (mode === "export") {
      const exportPath = String(ctx.config.exportPath ?? "").trim();
      if (!exportPath) {
        return ctx.fail("config_invalid", "Export File Path is required in Offline Export mode.");
      }
      let bundle;
      try {
        bundle = loadExportBundle(exportPath);
      } catch (err) {
        return ctx.fail("config_invalid", err instanceof Error ? err.message : String(err));
      }
      if (prevCursor && prevCursor.mode === "export" && prevCursor.exportSignature === bundle.signature) {
        ctx.progress({
          completed: 0,
          message: "Export file unchanged since last sync"
        });
        return { cursor: ctx.cursor };
      }
      const parsedAll = [];
      for (const doc of bundle.htmlDocs) {
        if (ctx.signal.aborted)
          break;
        parsedAll.push(...parseFlomoExportHtml(doc.content));
      }
      ctx.progress({
        completed: 0,
        total: Math.min(parsedAll.length, maxMemos),
        message: `Parsing ${parsedAll.length} exported flomo memos…`
      });
      const batch = [];
      const seenIds = new Set;
      let imported = 0;
      for (const rawMemo of parsedAll) {
        if (ctx.signal.aborted || imported >= maxMemos)
          break;
        const item = normalizeExportMemo(rawMemo, bundle.baseDir, bundle.resolvedPath);
        if (seenIds.has(item.sourceId))
          continue;
        seenIds.add(item.sourceId);
        if (!matchesTagFilter(item.tags ?? [], tagFilter))
          continue;
        batch.push(item);
        imported += 1;
        if (batch.length >= EMIT_BATCH_SIZE) {
          ctx.emit(batch.splice(0, batch.length));
          ctx.progress({
            completed: imported,
            total: Math.min(parsedAll.length, maxMemos),
            message: `Imported ${imported} flomo memos from export`
          });
        }
      }
      if (batch.length > 0) {
        ctx.emit(batch.splice(0, batch.length));
      }
      ctx.progress({
        completed: imported,
        total: imported,
        message: `Imported ${imported} flomo memos from export`
      });
      const nextCursor2 = {
        v: 1,
        mode: "export",
        exportSignature: bundle.signature
      };
      return { cursor: JSON.stringify(nextCursor2) };
    }
    const token = extractAccessToken(ctx.secrets.accessToken);
    if (!token) {
      return ctx.fail("config_invalid", "flomo Access Token is required in Web API mode.");
    }
    let latestUpdatedAt = prevCursor && prevCursor.mode === "api" && prevCursor.latestUpdatedAt ? prevCursor.latestUpdatedAt : 0;
    let latestSlug = prevCursor && prevCursor.mode === "api" && prevCursor.latestSlug ? prevCursor.latestSlug : "";
    let totalImported = 0;
    let totalRemoved = 0;
    let pagesFetched = 0;
    const seenSlugs = new Set;
    ctx.progress({
      completed: 0,
      message: latestUpdatedAt > 0 ? "Fetching incremental flomo updates…" : "Fetching flomo memos…"
    });
    while (!ctx.signal.aborted && pagesFetched < MAX_PAGES_PER_SYNC && totalImported < maxMemos) {
      const remaining = maxMemos - totalImported;
      const limit = Math.min(PAGE_LIMIT, Math.max(1, remaining));
      const res = await fetchMemoPage(token, { limit, latestUpdatedAt, latestSlug }, ctx.signal);
      if (!res.ok) {
        return ctx.fail(res.code, res.message, { retryable: res.retryable });
      }
      pagesFetched += 1;
      const memos = res.data;
      if (memos.length === 0)
        break;
      const itemsToEmit = [];
      const idsToRemove = [];
      let lastUpdatedSec = latestUpdatedAt;
      let lastSlug = latestSlug;
      for (const memo of memos) {
        const slug = String(memo.slug ?? memo.id ?? "").trim();
        const updatedSec = parseFlomoDateToUnixSeconds(memo.updated_at ?? memo.created_at);
        if (updatedSec > 0) {
          lastUpdatedSec = updatedSec;
        }
        if (slug) {
          lastSlug = slug;
        }
        if (!slug || seenSlugs.has(slug))
          continue;
        seenSlugs.add(slug);
        if (memo.deleted_at && String(memo.deleted_at).trim() !== "") {
          idsToRemove.push(slug);
          totalRemoved += 1;
          continue;
        }
        const item = normalizeApiMemo(memo);
        if (!item)
          continue;
        if (!matchesTagFilter(item.tags ?? [], tagFilter))
          continue;
        itemsToEmit.push(item);
        totalImported += 1;
        if (itemsToEmit.length >= EMIT_BATCH_SIZE) {
          ctx.emit(itemsToEmit.splice(0, itemsToEmit.length));
        }
        if (totalImported >= maxMemos)
          break;
      }
      if (itemsToEmit.length > 0) {
        ctx.emit(itemsToEmit);
      }
      if (idsToRemove.length > 0) {
        ctx.remove(idsToRemove);
      }
      ctx.progress({
        completed: totalImported,
        message: `Synced ${totalImported} flomo memos${totalRemoved > 0 ? ` (${totalRemoved} deleted)` : ""}…`
      });
      const cursorAdvanced = lastUpdatedSec > latestUpdatedAt || lastUpdatedSec === latestUpdatedAt && lastSlug !== latestSlug;
      latestUpdatedAt = lastUpdatedSec;
      latestSlug = lastSlug;
      if (memos.length < limit || !cursorAdvanced) {
        break;
      }
    }
    const nextCursor = {
      v: 1,
      mode: "api",
      latestUpdatedAt,
      latestSlug
    };
    ctx.log(`flomo sync finished: ${totalImported} imported, ${totalRemoved} removed across ${pagesFetched} page(s).`);
    return { cursor: JSON.stringify(nextCursor) };
  }
};
var src_default = plugin;
export {
  resolveSyncMode,
  parseTagFilter,
  parseFlomoExportHtml,
  parseFlomoDateToUnixSeconds,
  parseFlomoDateToISO,
  normalizeExportMemo,
  normalizeApiMemo,
  mergeTags,
  matchesTagFilter,
  isAuthFailure,
  flomoHtmlToMarkdown,
  extractTagsFromMarkdown,
  extractHtmlFilesFromZipBuffer,
  extractAccessToken,
  deriveMemoTitle,
  deriveMemoDescription,
  src_default as default,
  decodeHtmlEntities,
  computeFlomoSign,
  clampMaxMemos,
  buildSignedMemoUrl
};
