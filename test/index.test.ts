import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import plugin, {
  buildSignedMemoUrl,
  computeFlomoSign,
  extractAccessToken,
  extractHtmlFilesFromZipBuffer,
  extractTagsFromMarkdown,
  flomoHtmlToMarkdown,
  matchesTagFilter,
  normalizeApiMemo,
  normalizeExportMemo,
  parseFlomoDateToISO,
  parseFlomoExportHtml,
} from "../src/index";

/** Helper to construct a real minimal ZIP buffer (Store or Deflate) for testing. */
function makeZip(
  entries: Array<{ name: string; content: string; deflate?: boolean }>
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const method = entry.deflate ? 8 : 0;
    const compBuf = entry.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe("extractAccessToken", () => {
  test("accepts raw token, Bearer prefix, quoted token, and localStorage JSON", () => {
    expect(extractAccessToken("12345|abcXYZ")).toBe("12345|abcXYZ");
    expect(extractAccessToken("Bearer 12345|abcXYZ")).toBe("12345|abcXYZ");
    expect(extractAccessToken('  "12345|abcXYZ"  ')).toBe("12345|abcXYZ");
    expect(
      extractAccessToken('{"id":1,"access_token":"999|fromMeJson"}')
    ).toBe("999|fromMeJson");
    expect(
      extractAccessToken('{"data":{"access_token":"888|nestedToken"}}')
    ).toBe("888|nestedToken");
    expect(extractAccessToken("")).toBeNull();
    expect(extractAccessToken("{invalid json")).toBeNull();
  });
});

describe("flomo Web API signing", () => {
  test("computes deterministic MD5 signature matching flomo web client", () => {
    const url = buildSignedMemoUrl({
      limit: 200,
      latestUpdatedAt: 1700000000,
      latestSlug: "MTIzNDU",
      nowSeconds: 1715300000,
    });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://flomoapp.com/api/v1/memo/updated/"
    );
    expect(parsed.searchParams.get("api_key")).toBe("flomo_web");
    expect(parsed.searchParams.get("app_version")).toBe("4.0");
    expect(parsed.searchParams.get("latest_slug")).toBe("MTIzNDU");
    expect(parsed.searchParams.get("tz")).toBe("8:0");

    const expectedSign = computeFlomoSign({
      api_key: "flomo_web",
      app_version: "4.0",
      latest_slug: "MTIzNDU",
      latest_updated_at: "1700000000",
      limit: "200",
      platform: "web",
      timestamp: "1715300000",
      tz: "8:0",
      webp: "1",
    });
    expect(parsed.searchParams.get("sign")).toBe(expectedSign);
    expect(expectedSign).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("HTML to Markdown & tag extraction", () => {
  test("converts flomo HTML paragraphs, lists, bold, links, and inline tags", () => {
    const html = `
      <p>#AI/Agent 思考记录</p>
      <p>今天测试了 <strong>Local Memory</strong> 与 <a href="https://sottle.app">Sottle</a>。</p>
      <ul>
        <li><p>支持增量同步</p></li>
        <li><p>支持 <em>离线导出</em></p></li>
      </ul>
      <p>参考链接 https://example.com/page#anchor 和颜色 #ff00aa 不应误识别为标签。</p>
    `;
    const md = flomoHtmlToMarkdown(html);
    expect(md).toContain("#AI/Agent 思考记录");
    expect(md).toContain("**Local Memory**");
    expect(md).toContain("[Sottle](https://sottle.app)");
    expect(md).toContain("- 支持增量同步");
    expect(md).toContain("- 支持 *离线导出*");

    const tags = extractTagsFromMarkdown(md);
    expect(tags).toEqual(["AI/Agent"]);
    expect(matchesTagFilter(tags, ["ai"])).toBe(true);
    expect(matchesTagFilter(tags, ["reading"])).toBe(false);
  });

  test("normalizes API memo with images and metadata", () => {
    const item = normalizeApiMemo({
      slug: "AbC123",
      content: "<p>#reading 深度阅读笔记</p><p>核心观点：把收藏变成记忆。</p>",
      tags: ["reading", "product/sottle"],
      files: [
        {
          name: "diagram.png",
          url: "https://flomo-resource.oss.example/diagram.png",
          thumbnail_url: "https://flomo-resource.oss.example/diagram-thumb.png",
        },
      ],
      created_at: "2026-12-17 10:30:00",
      updated_at: "2026-12-17 11:00:00",
      source: "ios",
      pin: 1,
      linked_count: 2,
    });

    expect(item).not.toBeNull();
    expect(item!.sourceId).toBe("AbC123");
    expect(item!.title).toBe("深度阅读笔记");
    expect(item!.url).toBe("https://v.flomoapp.com/mine/?memo_id=AbC123");
    expect(item!.savedAt).toBe(parseFlomoDateToISO("2026-12-17 10:30:00"));
    expect(item!.tags).toEqual(["reading", "product/sottle"]);
    expect(item!.coverImageUrl).toBe(
      "https://flomo-resource.oss.example/diagram-thumb.png"
    );
    expect(item!.rawContent).toContain(
      "![diagram.png](https://flomo-resource.oss.example/diagram.png)"
    );
  });
});

describe("Offline Export HTML & ZIP parsing", () => {
  const sampleHtml = `<!DOCTYPE html>
  <html><body>
    <div class="memos">
      <div class="memo">
        <div class="time">2026-12-15 09:12:34</div>
        <div class="content">
          <p>#灵感/产品 Sottle 接入 flomo</p>
          <p>第一批用户的真实反馈非常宝贵。</p>
        </div>
        <div class="files"><img src="file/2026-12-15/shot.png" /></div>
      </div>
      <div class="memo">
        <div class="time">2026-12-16 21:05:00</div>
        <div class="content"><p>第二条测试记录 #dev</p></div>
        <div class="files"></div>
      </div>
    </div>
  </body></html>`;

  test("parses nested divs inside exported HTML cleanly", () => {
    const parsed = parseFlomoExportHtml(sampleHtml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].time).toBe("2026-12-15 09:12:34");
    expect(parsed[0].files).toEqual(["file/2026-12-15/shot.png"]);

    const item = normalizeExportMemo(parsed[0], null, "/tmp/flomo.zip");
    expect(item.title).toBe("Sottle 接入 flomo");
    expect(item.tags).toEqual(["灵感/产品"]);
    expect(item.rawContent).toContain("file/2026-12-15/shot.png");
  });

  test("extracts deflated HTML from ZIP and syncs end-to-end via plugin", async () => {
    const zipBuf = makeZip([
      { name: "flomo@tthallos-20261217/index.html", content: sampleHtml, deflate: true },
      { name: "__MACOSX/._index.html", content: "ignored", deflate: false },
    ]);

    const docs = extractHtmlFilesFromZipBuffer(zipBuf);
    expect(docs).toHaveLength(1);
    expect(docs[0].name).toBe("flomo@tthallos-20261217/index.html");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sottle-flomo-test-"));
    const zipPath = path.join(tmpDir, "flomo-export.zip");
    fs.writeFileSync(zipPath, zipBuf);

    try {
      const validated = await plugin.validate({
        config: { syncMode: "export", exportPath: zipPath },
        secrets: {},
        signal: new AbortController().signal,
        log: () => {},
        fail: (_code, msg) => {
          throw new Error(msg);
        },
      });
      expect(validated.summary).toContain("2 memos");

      const emitted: unknown[] = [];
      const res = await plugin.sync({
        config: { syncMode: "export", exportPath: zipPath },
        secrets: {},
        cursor: null,
        mode: "full",
        signal: new AbortController().signal,
        emit: (items) => emitted.push(...items),
        remove: () => {},
        progress: () => {},
        log: () => {},
        fail: (_code, msg) => {
          throw new Error(msg);
        },
      });
      expect(emitted).toHaveLength(2);
      expect(res.cursor).toBeTruthy();

      // Incremental re-run with unchanged file emits 0 items
      const emittedAgain: unknown[] = [];
      await plugin.sync({
        config: { syncMode: "export", exportPath: zipPath },
        secrets: {},
        cursor: res.cursor ?? null,
        mode: "incremental",
        signal: new AbortController().signal,
        emit: (items) => emittedAgain.push(...items),
        remove: () => {},
        progress: () => {},
        log: () => {},
        fail: (_code, msg) => {
          throw new Error(msg);
        },
      });
      expect(emittedAgain).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Web API sync pagination & soft-delete propagation", () => {
  test("validates token, emits memos, propagates deleted_at via remove(), and advances cursor", async () => {
    const origFetch = globalThis.fetch;
    const seenUrls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      return new Response(
        JSON.stringify({
          code: 0,
          message: "",
          data: [
            {
              slug: "memo-1",
              content: "<p>#work Sottle beta feedback</p>",
              tags: ["work"],
              created_at: "2026-12-17 14:00:00",
              updated_at: "2026-12-17 14:10:00",
              deleted_at: null,
              source: "web",
            },
            {
              slug: "memo-deleted",
              content: "<p>removed note</p>",
              tags: [],
              created_at: "2026-12-17 14:05:00",
              updated_at: "2026-12-17 14:15:00",
              deleted_at: "2026-12-17 14:15:00",
              source: "web",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const v = await plugin.validate({
        config: { syncMode: "api" },
        secrets: { accessToken: '{"access_token":"123|liveToken"}' },
        signal: new AbortController().signal,
        log: () => {},
        fail: (_code, msg) => {
          throw new Error(msg);
        },
      });
      expect(v.summary).toContain("token verified");

      const emitted: Array<{ sourceId: string }> = [];
      const removed: string[] = [];
      const res = await plugin.sync({
        config: { syncMode: "api" },
        secrets: { accessToken: "Bearer 123|liveToken" },
        cursor: null,
        mode: "incremental",
        signal: new AbortController().signal,
        emit: (items) => emitted.push(...items),
        remove: (ids) => removed.push(...ids),
        progress: () => {},
        log: () => {},
        fail: (_code, msg) => {
          throw new Error(msg);
        },
      });

      expect(emitted.map((i) => i.sourceId)).toEqual(["memo-1"]);
      expect(removed).toEqual(["memo-deleted"]);
      expect(res.cursor).toBeTruthy();
      const parsedCursor = JSON.parse(res.cursor!);
      expect(parsedCursor.mode).toBe("api");
      expect(parsedCursor.latestSlug).toBe("memo-deleted");
      expect(parsedCursor.latestUpdatedAt).toBeGreaterThan(1700000000);
      expect(seenUrls.length).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
