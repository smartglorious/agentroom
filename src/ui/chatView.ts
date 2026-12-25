import * as vscode from "vscode";
import type { LockInfo } from "../core/lock";
import { chatPage } from "./page";
import { type ViewCommand, type ViewContext, type ViewHandlers, ViewModel } from "./viewModel";

export type { ViewContext, ViewHandlers } from "./viewModel";

/** Sidebar webview that renders the room. The extension host stays the source of truth. */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private handlers: Partial<ViewHandlers> = {};
  private model = new ViewModel({
    post: (msg) => { void this.view?.webview.postMessage(msg); },
    warn: (text) => { void vscode.window.showWarningMessage(text); },
    info: (text) => { void vscode.window.showInformationMessage(text); },
    run: (c: ViewCommand) => { void vscode.commands.executeCommand(c === "reloadWindow" ? "workbench.action.reloadWindow" : `agentroom.${c}`); },
  }, this.handlers);

  constructor(private extensionUri: vscode.Uri) {}

  setHandlers(h: ViewHandlers) { Object.assign(this.handlers, h); }

  refreshWorkers() { this.model.refreshWorkers(); }
  attachLocked(holder?: LockInfo) { this.model.attachLocked(holder); }
  attach(ctx: ViewContext | undefined) { this.model.attach(ctx); }

  dispose() { this.model.dispose(); }

  /** After the display language changed: rebuild the page (it asks for its state again with "ready"). */
  reloadHtml() {
    if (this.view) this.view.webview.html = this.html(this.view.webview);
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: unknown) => this.model.onMessage(m));
  }

  private html(webview: vscode.Webview) {
    const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", f)).toString();
    return chatPage({ css: media("main.css"), view: media("view.js"), js: media("main.js"), styleSrc: webview.cspSource });
  }
}
