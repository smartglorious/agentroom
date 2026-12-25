// Pure helpers of the webview: no DOM, no VS Code API, so they are unit-tested (test/view.test.ts).
// They return plain data; main.js turns it into elements with textContent only (never HTML).
(function () {
  const INLINE = /(`{1,3})([^`\n]+)\1|\*\*([^*\n]+)\*\*|\*([^\s*][^*\n]*)\*|\[([^[\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`)]*[^\s<>"'`).,;:!?])|(@[\w-]+)/g;

  /** Inline Markdown as a list of { t: "text"|"code"|"b"|"i"|"link"|"mention", ... }. Underscores are left alone: they are mostly file names here. */
  function inline(text, depth = 0) {
    const out = [];
    let last = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > last) out.push({ t: "text", v: text.slice(last, m.index) });
      last = m.index + m[0].length;
      if (m[2] != null) out.push({ t: "code", v: m[2] });
      else if (m[3] != null) out.push({ t: "b", c: depth < 2 ? inline(m[3], depth + 1) : [{ t: "text", v: m[3] }] });
      else if (m[4] != null) out.push({ t: "i", c: depth < 2 ? inline(m[4], depth + 1) : [{ t: "text", v: m[4] }] });
      else if (m[5] != null) out.push({ t: "link", v: m[5], href: m[6] });
      else if (m[7] != null) out.push({ t: "link", v: m[7], href: m[7] });
      else out.push({ t: "mention", v: m[8] });
    }
    if (last < text.length) out.push({ t: "text", v: text.slice(last) });
    return out;
  }

  /** Text that is shown as it is, with only its web addresses and mentions marked. An address shows in full, so what is read is where it goes. */
  const marks = (text) => text.split(/(https?:\/\/[^\s<>"'`)]*[^\s<>"'`).,;:!?]|@[\w-]+)/g).filter(Boolean)
    .map((v) => (/^https?:\/\//.test(v) ? { t: "link", v, href: v } : /^@[\w-]+$/.test(v) ? { t: "mention", v } : { t: "text", v }));

  const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/;
  const ITEM = /^(\s*)(?:([-*+])|(\d{1,4})[.)])\s+(.*)$/;
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  const isRule = (l) => l.includes("-") && l.includes("|") && /^[\s|:-]+$/.test(l);

  /** The Markdown agents really write: headings, paragraphs (line breaks kept), lists, fenced code, tables, quotes, rules. */
  function parse(text) {
    const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let para = [];
    const flush = () => { if (para.length) out.push({ t: "p", v: para.join("\n") }); para = []; };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const f = FENCE.exec(line);
      if (f) {
        flush();
        const body = [], indent = line.length - line.trimStart().length;
        for (i++; i < lines.length && !(lines[i].trim().startsWith(f[1]) && !lines[i].trim().slice(f[1].length).replace(/[`~]/g, "").trim()); i++) {
          const l = lines[i];
          body.push(l.slice(Math.min(indent, l.length - l.trimStart().length)));
        }
        out.push({ t: "code", lang: f[2], v: body.join("\n") });
        continue;
      }
      if (!line.trim()) { flush(); continue; }
      const h = /^(#{1,6})\s+(.+)$/.exec(line);
      if (h) { flush(); out.push({ t: "h", n: h[1].length, v: h[2] }); continue; }
      if (/^\s*([-*_])\s*(?:\1\s*){2,}$/.test(line)) { flush(); out.push({ t: "hr" }); continue; }
      if (line.includes("|") && i + 1 < lines.length && isRule(lines[i + 1])) {
        flush();
        const head = cells(line), rows = [];
        for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
        i--;
        out.push({ t: "table", head, rows });
        continue;
      }
      if (/^\s*>/.test(line)) {
        flush();
        const body = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ""));
        i--;
        out.push({ t: "quote", v: body.join("\n") });
        continue;
      }
      const it = ITEM.exec(line);
      if (it) {
        flush();
        const box = /^\[([ xX])\]\s+(.*)$/.exec(it[4]);
        const item = { depth: Math.min(3, Math.floor(it[1].replace(/\t/g, "  ").length / 2)), mark: box ? (box[1] === " " ? "☐" : "☑") : it[3] ? it[3] + "." : "•", v: box ? box[2] : it[4] };
        const prev = out[out.length - 1];
        if (prev && prev.t === "list") prev.items.push(item); else out.push({ t: "list", items: [item] });
        continue;
      }
      // An indented line right under a list item belongs to it.
      const prev = out[out.length - 1];
      if (!para.length && prev && prev.t === "list" && /^\s{2,}/.test(line) && lines[i - 1].trim()) { prev.items[prev.items.length - 1].v += "\n" + line.trim(); continue; }
      para.push(line);
    }
    flush();
    return out;
  }

  /** Characters that would hide or reorder what the owner is asked to approve are written out. Line breaks and tabs stay. */
  const visible = (s) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

  const KIND = { command: "code", file_path: "path", path: "path", notebook_path: "path", old_string: "del", new_string: "add", content: "code", new_source: "add" };
  const ORDER = ["command", "file_path", "path", "notebook_path", "old_string", "new_string", "new_source", "content"];

  /** What a tool call asks for, in reading order. Every field of the input is present: nothing is dropped, and a cut is marked. */
  function approvalParts(input, limit = 8000) {
    const cut = (s) => { const v = visible(s); return v.length > limit ? { v: v.slice(0, limit), cut: v.length - limit } : { v }; };
    if (!input || typeof input !== "object" || Array.isArray(input)) return [{ kind: "code", ...cut(typeof input === "string" ? input : JSON.stringify(input, null, 2) ?? "") }];
    const keys = [...ORDER.filter((k) => k in input), ...Object.keys(input).filter((k) => !ORDER.includes(k))];
    return keys.map((k) => {
      const raw = input[k], s = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2) ?? "";
      return typeof raw === "string" && Object.hasOwn(KIND, k) ? { kind: KIND[k], ...cut(s) } : { kind: "field", key: visible(k), ...cut(s) };
    });
  }

  const fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase();

  /** The @word being typed at the caret, or null. */
  function mentionAt(text, caret) {
    const m = /(?:^|[\s(,;:])@([\p{L}\p{M}\w-]{0,40})$/u.exec(text.slice(0, caret));
    return m ? { start: caret - m[1].length - 1, query: m[1] } : null;
  }

  /** Workers whose id or name starts with the query (accents ignored), then those that contain it. */
  function matchWorkers(workers, query) {
    const q = fold(query);
    const rank = (w) => { const a = [fold(w.id), ...fold(w.name).split(/\s+/)]; return a.some((x) => x.startsWith(q)) ? 0 : a.some((x) => x.includes(q)) ? 1 : 2; };
    return workers.map((w) => ({ w, r: rank(w) })).filter((x) => x.r < 2).sort((a, b) => a.r - b.r).map((x) => x.w);
  }

  globalThis.ARView = { inline, marks, parse, approvalParts, mentionAt, matchWorkers };
})();
