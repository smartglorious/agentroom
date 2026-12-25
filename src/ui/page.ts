import { randomBytes } from "node:crypto";
import { EN } from "../core/i18n-en";
import { getLang, tr } from "../core/i18n";

export interface PageOptions {
  /** Addresses of media/main.css, media/view.js and media/main.js. */
  css: string;
  view: string;
  js: string;
  /** CSP source the stylesheet comes from. */
  styleSrc: string;
  /**
   * Outside VS Code: a script that sets `window.__AR_BRIDGE = { postMessage(msg), onMessage(cb) }` before the chat starts, and
   * the CSP source it connects to. Inside a webview VS Code provides the bridge itself.
   */
  bridge?: string;
  connectSrc?: string;
}

/** The chat page. The values above come from the program that serves it, never from a user. */
export function chatPage(o: PageOptions): string {
  const nonce = randomBytes(16).toString("base64");
  return `<!doctype html><html lang="${getLang()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${o.styleSrc}; script-src 'nonce-${nonce}';${o.connectSrc ? ` connect-src ${o.connectSrc};` : ""}">
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="${o.css}"></head>
<body>
  <header id="team" hidden></header>
  <nav>
    <button data-tab="chat" class="on" aria-current="page">Chat<span id="chatBadge" class="badge" hidden></span></button><button data-tab="tasks">Tasks<span id="taskBadge" class="badge" hidden></span></button><button data-tab="cost">${tr("Chi phí")}</button><button id="more" aria-expanded="false" aria-controls="moreMenu">${tr("Thêm")} ▾</button>
    <div id="moreMenu"><button data-tab="sched">${tr("Lịch")}</button><button data-tab="hosts">${tr("Máy")}</button><button data-tab="profile">${tr("Hồ sơ")}<span id="draftBadge" class="badge" hidden></span></button><button data-tab="settings">${tr("Cài đặt")}</button><button id="flag" class="flag" title="${tr("Ghi một vấn đề / lỗi")}">⚑ <span>${tr("Ghi một vấn đề / lỗi")}</span></button></div>
  </nav>
  <div id="goal" hidden></div>
  <main id="chat" class="tab" role="log" aria-label="Chat"></main>
  <section id="tasks" class="tab" hidden></section>
  <section id="cost" class="tab" hidden></section>
  <section id="sched" class="tab" hidden></section>
  <section id="hosts" class="tab" hidden></section>
  <section id="profile" class="tab" hidden></section>
  <section id="settings" class="tab" hidden></section>
  <div id="jumpbox"><button id="jump" hidden></button></div>
  <div id="approvals" hidden></div>
  <div id="activity" hidden></div>
  <div id="replybar" hidden></div>
  <form id="composer"><div id="suggest" role="listbox" hidden></div><textarea id="input" rows="1" role="combobox" aria-autocomplete="list" aria-controls="suggest" aria-expanded="false" aria-label="${tr("Nhắn cả nhóm, gõ @ để gọi ai đó")}" placeholder="${tr("Nhắn cả nhóm, gõ @ để gọi ai đó")}"></textarea><button id="send" title="${tr("Gửi (Enter)")}" aria-label="${tr("Gửi (Enter)")}" disabled>➤</button></form>
  <script nonce="${nonce}">window.__AR_LANG=${JSON.stringify(getLang())};window.__AR_EN=${getLang() === "en" ? JSON.stringify(EN).replace(/</g, "\\u003c") : "null"};</script>
${o.bridge ? `  <script nonce="${nonce}" src="${o.bridge}"></script>\n` : ""}  <script nonce="${nonce}" src="${o.view}"></script>
  <script nonce="${nonce}" src="${o.js}"></script>
</body></html>`;
}
