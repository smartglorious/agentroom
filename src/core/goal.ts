import { createHash, randomUUID } from "node:crypto";
import type { CheckResult } from "./checks";
import { tr } from "./i18n";
import type { TaskView } from "./types";

/**
 * A goal the owner gives the whole room. The room keeps calling the coordinator until the goal's own checks pass (or the owner
 * says it is reached), and stops to ask when it hits a cap or gets nowhere. Only the owner sets, changes, resumes or ends one:
 * there is no tool for it, and a worker can only say "I think it is reached" or "I am blocked" (see `readSignal`).
 */
export interface GoalState {
  id: string;
  text: string;
  /** Checks (declared by the owner on this machine) that decide whether the goal is reached. Empty: the owner decides. */
  checks: string[];
  status: "active" | "held" | "done" | "cancelled";
  startedAt: number;
  capUsd: number;
  capTurns: number;
  /** What "go on" adds when a cap was reached. */
  stepUsd: number;
  stepTurns: number;
  spent: number;
  turns: number;
  /** Turns without a cost figure: the money cap does not see them. */
  unpriced: number;
  /** Times the room called the coordinator on its own. */
  rounds: number;
  /** Tasks created while the goal was running. */
  tasks: string[];
  claimed?: boolean;
  blocked?: string;
  /** Why it is held, for the owner. */
  reason?: string;
  question?: { id: string; kind: "held" | "confirm" };
  /** Questions that no longer count: their buttons must not reach a worker as an ordinary answer. */
  closed?: string[];
  /** To notice that nothing moves: what the tasks looked like at the last call, and how many calls changed nothing. */
  seen?: string;
  stall?: number;
  lastFail?: string;
  /** What the lead has to hear when the goal goes on. */
  note?: string;
  fails?: number;
}

export type GoalView = Pick<GoalState, "id" | "text" | "checks" | "status" | "capUsd" | "capTurns" | "spent" | "turns" | "unpriced" | "reason"> & { tasksDone: number; tasksTotal: number };

export const GOAL_USD = 5;
export const GOAL_TURNS = 60;
/** Calls without any change on the task board, or final checks failing in the same way, before the owner is asked. */
export const GOAL_STALL = 3;
const MAX_TEXT = 2000;
const POKE_MS = 1500;

export type GoalCommand =
  | { kind: "status" | "stop" }
  | { kind: "set" | "edit" | "continue"; text: string; checks?: string[]; usd?: number; turns?: number };

/** The text after `/goal`, or undefined when the message is not that command. */
export function goalArgs(text: string): string | undefined {
  const m = /^\s*\/goal(?:\s+([\s\S]*))?$/i.exec(text);
  return m ? (m[1] ?? "").trim() : undefined;
}

/** Options come first (`--check a,b --max 5 --turns 60`), then the text as written. A misspelt option is an error, not part of the goal. */
export function parseGoalCommand(args: string): GoalCommand {
  let rest = args.trim();
  if (!rest || /^status$/i.test(rest)) return { kind: "status" };
  if (/^stop$/i.test(rest)) return { kind: "stop" };
  const verb = /^(edit|continue)(?=\s|$)/i.exec(rest);
  if (verb) rest = rest.slice(verb[0].length).trim();
  const out: Exclude<GoalCommand, { kind: "status" | "stop" }> = { kind: (verb?.[1].toLowerCase() as "edit" | "continue") ?? "set", text: "" };
  for (let m; (m = /^--(\S+?)(?:=|\s+|$)(\S*)\s*/.exec(rest)); rest = rest.slice(m[0].length)) {
    const [, name, value] = m;
    const n = Number(value.replace(/\$/g, ""));
    if (/^checks?$/.test(name) && value && out.kind !== "continue") out.checks = [...new Set([...(out.checks ?? []), ...value.split(",").filter(Boolean)])];
    else if (name === "max" && value && n > 0 && n <= 1000) out.usd = n;
    else if (name === "turns" && value && Number.isInteger(n) && n > 0 && n <= 1000) out.turns = n;
    else throw new Error(tr("Không hiểu --{name} {value}. Dùng: --check <tên,tên> --max <USD> --turns <số lượt>, đặt trước nội dung.", { name, value }));
  }
  out.text = rest.trim();
  if (out.text.length > MAX_TEXT) throw new Error(tr("Mục tiêu dài quá {n} ký tự. Hãy viết chi tiết vào một file trong repo rồi nhắc tới file đó.", { n: MAX_TEXT }));
  return out;
}

/** What the coordinator says about the goal, on a line of its own. It is only a claim: the room checks it. */
export function readSignal(text: string): { done?: true; blocked?: string } {
  if (/^[\s*_`]*\[GOAL_DONE\][\s*_`.]*$/im.test(text)) return { done: true };
  const b = /^[\s*_`]*\[GOAL_BLOCKED\][*_`:]*[^\S\n]*(.*)$/im.exec(text);
  return b ? { blocked: b[1].trim().slice(0, 500) || "—" } : {};
}

export interface GoalHost {
  now(): number;
  /** The coordinator that leads the goal. */
  lead(): string | undefined;
  /** A message of the room; `to` wakes that worker. Every "@" is taken out. */
  say(text: string, opts: { to?: string; alert?: boolean }): void;
  /** Asks the owner on behalf of the lead; returns the message id. */
  ask(lead: string, question: string, options: { label: string; description?: string }[]): string;
  tasks(): TaskView[];
  /** The owner has an open question to answer, so calling the lead would be pointless. */
  waiting(goal: GoalState): boolean;
  /** Something is running or queued. The end of it pokes again. */
  busy(): boolean;
  check(lead: string, goal: GoalState, abort: AbortController): Promise<CheckResult | undefined>;
  checkNames(): string[];
  save(goal: GoalState): void;
  audit(entry: object): void;
  pokeMs?: number;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export class GoalDriver {
  private timer?: NodeJS.Timeout;
  private checking?: AbortController;

  constructor(private h: GoalHost, private g?: GoalState) {}

  /** After a restart nothing of the old run is alive, and spending again is the owner's decision. */
  resumeAfterRestart() {
    if (this.g?.status === "active") this.hold(tr("phòng khởi động lại"));
  }

  get state(): Readonly<GoalState> | undefined { return this.g; }
  get activeId(): string | undefined { return this.g?.status === "active" ? this.g.id : undefined; }
  /** Held, ended by the owner or over a cap: work already going on for it must not wake anybody else. */
  get halted(): boolean { return this.g?.status === "held" || this.g?.status === "cancelled" || (this.g?.status === "active" && this.over()); }

  view(): GoalView | undefined {
    const g = this.g;
    if (!g) return undefined;
    const mine = this.mine();
    return { id: g.id, text: g.text, checks: g.checks, status: g.status, capUsd: g.capUsd, capTurns: g.capTurns, spent: g.spent, turns: g.turns, unpriced: g.unpriced,
      ...(g.reason ? { reason: g.reason } : {}), tasksDone: mine.filter((t) => t.status === "done").length, tasksTotal: mine.length };
  }

  /** Runs the owner's `/goal …`; returns the reply. Throws with a message for the owner. */
  command(c: GoalCommand): string {
    const g = this.g;
    const open = g && (g.status === "active" || g.status === "held");
    switch (c.kind) {
      case "status": return g ? this.describe() : tr("Chưa có mục tiêu. Ví dụ: /goal --check test --max 5 Người dùng đăng nhập được bằng Google");
      case "stop":
        if (!open) throw new Error(tr("Không có mục tiêu nào đang chạy."));
        this.end("cancelled", "owner");
        return tr("⏹ Đã dừng mục tiêu. Lượt đang chạy sẽ làm nốt rồi thôi; bấm ■ ở worker để dừng ngay.") + "\n" + this.describe();
      case "set": {
        if (open) throw new Error(tr("Đang có mục tiêu: \"{text}\". Dùng /goal edit để sửa, hoặc /goal stop trước khi đặt mục tiêu mới.", { text: g.text.slice(0, 200) }));
        if (!c.text) throw new Error(tr("Thiếu nội dung mục tiêu."));
        const lead = this.h.lead();
        if (!lead) throw new Error(tr("Cần một worker có coordinator: true để dẫn mục tiêu."));
        const checks = this.known(c.checks ?? []);
        const capUsd = c.usd ?? GOAL_USD, capTurns = c.turns ?? GOAL_TURNS;
        this.g = { id: randomUUID().slice(0, 8), text: c.text, checks, status: "active", startedAt: this.h.now(), capUsd, capTurns, stepUsd: capUsd, stepTurns: capTurns,
          spent: 0, turns: 0, unpriced: 0, rounds: 0, tasks: [], ...(g?.closed ? { closed: g.closed } : {}) };
        this.log("start");
        this.h.save(this.g);
        this.h.say(this.brief(), { to: lead });
        return this.describe() + (checks.length ? "" : "\n" + tr("Không có kiểm tra cuối nên bạn sẽ là người xác nhận đã đạt hay chưa. Muốn phòng tự kiểm tra: /goal edit --check <tên> (đang có: {known}).", { known: this.h.checkNames().join(", ") || "—" }));
      }
      case "edit": {
        if (!open) throw new Error(tr("Không có mục tiêu nào đang chạy."));
        if (!c.text && !c.checks && c.usd === undefined && c.turns === undefined) throw new Error(tr("Không có gì để sửa."));
        if (c.checks) g.checks = this.known(c.checks);
        if (c.text) g.text = c.text;
        if (c.usd !== undefined) g.capUsd = g.stepUsd = c.usd;
        if (c.turns !== undefined) g.capTurns = g.stepTurns = c.turns;
        // Whatever was claimed or being checked was about the old goal.
        delete g.claimed;
        this.checking?.abort();
        this.log("edit");
        this.h.save(g);
        const lead = this.h.lead();
        if (g.status === "active" && lead && (c.text || c.checks)) this.h.say(tr("✏️ Người dùng vừa sửa mục tiêu.") + "\n" + this.brief(), { to: lead });
        else this.poke();
        return this.describe();
      }
      case "continue": {
        if (g?.status !== "held") throw new Error(g?.status === "active" ? tr("Mục tiêu đang chạy rồi.") : tr("Không có mục tiêu nào đang tạm dừng."));
        if (!this.h.lead()) throw new Error(tr("Cần một worker có coordinator: true để dẫn mục tiêu."));
        if (c.usd !== undefined) { g.stepUsd = c.usd; g.capUsd = Math.max(g.capUsd, g.spent + c.usd); }
        if (c.turns !== undefined) { g.stepTurns = c.turns; g.capTurns = Math.max(g.capTurns, g.turns + c.turns); }
        this.resume(c.text ? tr("Người dùng nhắn thêm: {note}", { note: c.text }) : "");
        return this.describe();
      }
    }
  }

  /** Is this one of the goal's questions? Throws when it no longer counts. */
  owns(messageId: string): boolean {
    if (this.g?.closed?.includes(messageId)) throw new Error(tr("Câu hỏi này không còn hiệu lực. Xem /goal"));
    return this.g?.question?.id === messageId;
  }

  /** The owner pressed a button of `owns`. */
  answer(messageId: string, option: string) {
    if (!this.owns(messageId)) return;
    const { kind } = this.g!.question!;
    if (option === "3") this.end("cancelled", "owner");
    else if ((option === "1") === (kind === "confirm")) this.end("done", "owner");
    else this.resume(kind === "confirm" ? tr("Người dùng xem và nói mục tiêu CHƯA đạt. Đọc các tin gần đây của họ; không rõ còn thiếu gì thì dùng ask_user để hỏi.") : "");
  }

  /** The lead's words, from its answer or a message it posted. */
  heard(from: string, text: string) {
    const g = this.g;
    if (g?.status !== "active" || from !== this.h.lead()) return;
    const s = readSignal(text);
    if (!s.done && s.blocked === undefined) return;
    if (s.done) { g.claimed = true; delete g.blocked; } else { g.blocked = s.blocked; delete g.claimed; }
    this.h.save(g);
    this.poke();
  }

  addTask(id: string) {
    if (this.g?.status !== "active") return;
    this.g.tasks.push(id);
    this.h.save(this.g);
  }

  /** A turn that began under goal `id` ended. */
  spent(id: string | undefined, costUsd: number | undefined) {
    const g = this.g;
    if (!g || !id || g.id !== id) return;
    g.turns++;
    if (costUsd === undefined) g.unpriced++;
    else g.spent += costUsd;
    this.h.save(g);
  }

  /** The owner stopped a worker (or the room is closing): carrying on would undo that. */
  interrupt(reason: string) {
    if (this.g?.status === "active") this.hold(reason);
  }

  /** Something changed: look, once things are quiet, at what the goal needs next. */
  poke() {
    if (this.g?.status !== "active") return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.step().catch((e) => this.interrupt(e instanceof Error ? e.message : String(e))); }, this.h.pokeMs ?? POKE_MS);
    this.timer.unref?.();
  }

  private async step() {
    const g = this.g;
    if (g?.status !== "active" || this.checking || this.h.busy() || this.h.waiting(g)) return;
    const lead = this.h.lead();
    if (!lead) return this.hold(tr("không còn worker điều phối"));
    if (g.blocked !== undefined) { const why = g.blocked; delete g.blocked; return this.hold(tr("lead báo không đi tiếp được: {why}", { why }), lead); }
    const open = this.mine().filter((t) => t.status !== "done");
    const claimed = !!g.claimed;
    delete g.claimed;
    // The final check costs nothing, so it still runs when the last turn both hit a cap and reported the goal as reached.
    if (claimed && !open.length) return this.finalCheck(g, lead);
    if (this.capped(lead)) return;

    const seen = this.mine().map((t) => `${t.id}:${t.status}:${t.level ?? ""}`).join();
    g.stall = seen === (g.seen ?? "") ? (g.stall ?? 0) + 1 : 0;
    g.seen = seen;
    if (g.stall >= GOAL_STALL) return this.hold(tr("lead được gọi {n} lần liền mà bảng task không thay đổi", { n: GOAL_STALL }), lead);
    const list = open.slice(0, 15).map((t) => `- [${t.id}] ${t.title.slice(0, 120)} (${t.status}${t.assignee ? `, ${t.assignee}` : ""})`).join("\n");
    this.call(lead, open.length
      ? (claimed ? tr("Bạn báo đã đạt nhưng còn task mở:") : tr("Phòng đã yên mà còn task mở:")) + `\n${list}\n` + tr("Giao lại, nhắc người phụ trách hoặc tự làm nốt. Task không còn cần thì hoàn tất nó với lý do.")
      : tr("Phòng đã yên và không còn task mở, nhưng bạn chưa báo mục tiêu đã đạt. Xem lại kết quả thật trong repo rồi làm tiếp phần còn thiếu."));
  }

  private async finalCheck(g: GoalState, lead: string) {
    if (!g.checks.length) {
      this.question(tr("Mục tiêu \"{text}\" có vẻ đã đạt. Bạn xác nhận chứ?", { text: g.text.slice(0, 250) }), "confirm", lead, [
        { label: tr("Đã đạt") },
        { label: tr("Chưa đạt, làm tiếp"), description: tr("nên nhắn còn thiếu gì trước khi bấm") },
        { label: tr("Dừng mục tiêu") },
      ]);
      g.status = "held";
      g.reason = tr("chờ bạn xác nhận đã đạt");
      return this.h.save(g);
    }
    const abort = this.checking = new AbortController();
    const failed = await this.h.check(lead, g, abort).finally(() => { this.checking = undefined; });
    if (this.g !== g || g.status !== "active") return;
    // Stopped by an edit: the lead has the new goal.
    if (abort.signal.aborted) return this.poke();
    if (!failed) return this.end("done", "checks");
    if (failed.status === "unavailable") return this.hold(tr("không chạy được kiểm tra cuối {name}: {out}", { name: failed.name, out: failed.output.slice(-300) }), lead);
    // Numbers (durations, line numbers) change from run to run without anything having moved.
    const key = createHash("sha1").update(`${failed.name}\0${failed.output.replace(/\d+/g, "#")}`).digest("hex");
    g.fails = key === g.lastFail ? (g.fails ?? 0) + 1 : 1;
    g.lastFail = key;
    g.stall = 0;
    if (g.fails >= GOAL_STALL) return this.hold(tr("kiểm tra cuối {name} trượt {n} lần liền với cùng một lỗi", { name: failed.name, n: GOAL_STALL }), lead);
    const note = tr("Bạn báo đã đạt nhưng kiểm tra cuối {name} trượt, nên mục tiêu CHƯA đạt. Phần cuối của kết quả:", { name: failed.name }) + `\n${failed.output.slice(-1500) || "—"}`;
    if (this.over()) g.note = note;
    if (!this.capped(lead)) this.call(lead, note);
  }

  /** The room calls the lead for another round. */
  private call(lead: string, text: string) {
    const g = this.g!;
    g.rounds++;
    this.h.save(g);
    this.h.say(tr("▶️ Mục tiêu: {text}", { text: g.text.slice(0, 300) }) + `\n${text}\n` + this.rules(), { to: lead });
  }

  private brief(): string {
    const g = this.g!;
    return [
      tr("🎯 Người dùng đặt mục tiêu cho cả đội, bạn dẫn: {text}", { text: g.text }),
      g.checks.length ? tr("Đạt khi các kiểm tra này qua: {names}. Phòng tự chạy chúng trong thư mục làm việc của bạn sau khi bạn báo đạt; đừng cố tự chạy hay chờ kết quả của chúng. Phần làm ở worktree khác phải được gộp về thư mục đó.", { names: g.checks.join(", ") }) : tr("Người dùng là người xác nhận đã đạt."),
      tr("Việc nhỏ và liền mạch thì để một người làm (có thể là bạn); chỉ chia task khi các phần độc lập. Giao xong thì kết thúc lượt: bạn được gọi lại khi task xong."),
      this.rules(),
    ].join("\n");
  }

  private rules() {
    return tr("Cần người dùng quyết định thì dùng ask_user. Khi đã tự kiểm lại và thấy mục tiêu đạt, kết thúc câu trả lời bằng một dòng riêng: [GOAL_DONE]. Không thể đi tiếp thì ghi một dòng: [GOAL_BLOCKED] lý do.");
  }

  private over(): boolean { const g = this.g!; return g.spent >= g.capUsd || g.turns >= g.capTurns; }

  private capped(lead: string): boolean {
    const g = this.g!;
    if (!this.over()) return false;
    const money = g.spent >= g.capUsd;
    this.hold(money ? tr("chạm trần chi phí {cap}", { cap: usd(g.capUsd) }) : tr("chạm trần {n} lượt", { n: g.capTurns }), lead);
    return true;
  }

  /** Stops driving. With `ask` the owner gets buttons; without (they stopped it themselves) a line saying how to go on. */
  private hold(reason: string, ask?: string) {
    const g = this.g!;
    g.status = "held";
    g.reason = reason;
    this.checking?.abort();
    this.log("hold", { reason });
    if (ask) {
      const more = [g.spent >= g.capUsd ? usd(g.stepUsd) : "", g.turns >= g.capTurns ? tr("{n} lượt", { n: g.stepTurns }) : ""].filter(Boolean).join(", ");
      this.question(tr("Mục tiêu tạm dừng: {reason}. Đã dùng {spent}, {turns} lượt. Làm gì tiếp?", { reason: reason.slice(0, 300), spent: usd(g.spent), turns: g.turns }), "held", ask, [
        { label: tr("Làm tiếp"), ...(more ? { description: tr("tăng trần thêm {more}", { more }) } : {}) },
        { label: tr("Coi như đã đạt") },
        { label: tr("Dừng mục tiêu") },
      ]);
    } else this.h.say(tr("⏸ Mục tiêu tạm dừng: {reason}. Nhắn /goal continue để làm tiếp, /goal stop để bỏ.", { reason }), { alert: true });
    this.h.save(g);
  }

  private question(text: string, kind: "held" | "confirm", lead: string, options: { label: string; description?: string }[]) {
    this.g!.question = { id: this.h.ask(lead, text, options), kind };
  }

  private closeQuestion() {
    const g = this.g!;
    if (g.question) g.closed = [...(g.closed ?? []), g.question.id].slice(-20);
    delete g.question;
  }

  private resume(note: string) {
    const g = this.g!;
    this.closeQuestion();
    const failed = g.note ?? "";
    if (g.spent >= g.capUsd) g.capUsd = g.spent + g.stepUsd;
    if (g.turns >= g.capTurns) g.capTurns = g.turns + g.stepTurns;
    g.status = "active";
    for (const k of ["reason", "claimed", "blocked", "seen", "stall", "lastFail", "fails", "note"] as const) delete g[k];
    this.log("continue");
    const open = this.mine().filter((t) => t.status !== "done").map((t) => `[${t.id}] ${t.title.slice(0, 80)}`).slice(0, 15).join("; ");
    this.call(this.h.lead()!, [tr("Người dùng cho làm tiếp sau khi tạm dừng."), note, failed, open ? tr("Task còn mở: {list}", { list: open }) : ""].filter(Boolean).join("\n"));
  }

  private end(status: "done" | "cancelled", by: "owner" | "checks") {
    const g = this.g!;
    clearTimeout(this.timer);
    this.checking?.abort();
    this.closeQuestion();
    g.status = status;
    delete g.reason;
    this.log(status, { by });
    this.h.save(g);
    if (status === "done") this.h.say((by === "checks" ? tr("🏁 Mục tiêu đã đạt, kiểm tra cuối qua: {names}", { names: g.checks.join(", ") }) : tr("🏁 Mục tiêu kết thúc: người dùng xác nhận đã đạt.")) + "\n" + this.describe(), { alert: true });
  }

  private describe(): string {
    const g = this.g!, v = this.view()!;
    const state = { active: tr("đang chạy"), held: tr("tạm dừng"), done: tr("đã đạt"), cancelled: tr("đã dừng") }[g.status];
    return [
      `🎯 ${g.text}`,
      `${state}${g.reason ? `: ${g.reason}` : ""} · ${tr("kiểm tra cuối: {names}", { names: g.checks.join(", ") || tr("bạn xác nhận") })}${g.status === "active" && this.h.waiting(g) ? ` · ${tr("đang chờ bạn trả lời")}` : ""}`,
      tr("chi phí {spent} / {cap} · {turns} / {max} lượt · task {done}/{total}", { spent: usd(g.spent), cap: usd(g.capUsd), turns: g.turns, max: g.capTurns, done: v.tasksDone, total: v.tasksTotal })
        + (g.unpriced ? " · " + tr("{n} lượt không có số tiền nên trần chi phí không tính được chúng", { n: g.unpriced }) : ""),
    ].join("\n");
  }

  private known(names: string[]): string[] {
    const all = this.h.checkNames();
    const bad = names.filter((n) => !all.includes(n));
    if (bad.length) throw new Error(tr("Không có kiểm tra {names}. Đang có: {known}. Chỉ chủ máy khai báo được kiểm tra.", { names: bad.join(", "), known: all.join(", ") || "—" }));
    return names;
  }

  private mine(): TaskView[] {
    const ids = new Set(this.g!.tasks);
    return this.h.tasks().filter((t) => ids.has(t.id));
  }

  private log(event: string, extra: object = {}) {
    const g = this.g!;
    this.h.audit({ ts: this.h.now(), event: "goal", action: event, goal: g.id, spent: g.spent, turns: g.turns, ...extra });
  }
}
