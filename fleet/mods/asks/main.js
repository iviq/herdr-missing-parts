// Asks (bin/ask: agents' requests to the person) and Decisions (bin/decide: choices agents made without them),
// scoped by the role of the focused tab's agent. props.kind picks the view: "asks" (default) or "decisions".
// Per kind and window: { button: true } in the tab bar (also polls the whole core for the fleet
// counter, shared "<kind>.counts") and the panel block "<kind>" in the panel-body stack.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { product } from "./product.js";
import { nextCommand, exec, hc, home, appHome, focused, terminals, spaces, run, theme, settings, shared, setShared, props, layout, watchFolder, checking, readTextFile, keys } from "herdr";

const FALLBACK_MS = 20000; // live flags and labels change without touching the asks dir
const QUIET_MS = 1000;     // at most one refresh per second from folder events

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// herdr-app ↔ default, herdr-app-<x> ↔ <x>: the window's core, by its config folder.
function coreOf(dir) {
  const base = (dir ?? "").replace(/\/+$/, "").split("/").pop();
  if (base === "herdr-app") return "default";
  return base.startsWith("herdr-app-") ? base.slice("herdr-app-".length) : null;
}

// Who answers asks and the optional hierarchy (herdr-missing-parts config); BIN is the CLI folder.
let PERSON = "User";
let BIN = null;
let ROOT = null;
let LEAD = null;

// Appended to every message: the agent may not remember the id (another session filed it, or /clear).
const lookup = (a) => ` (the ${/^D/.test(a.id) ? "decision" : "ask"} and its answer: ${BIN ? `${BIN}/` : ""}${/^D/.test(a.id) ? "decide" : "ask"} show ${a.id})`;

// The key keys.json binds to action, as macOS menus write it (⇧⌘K); "" when unbound.
function shortcut(action) {
  const bound = keys().find(b => b.section === "global" && b.action === action)?.keys;
  if (!bound || /\s/.test(bound)) return "";
  const parts = bound.split("-"), key = parts.pop();
  const sym = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
  return ["ctrl", "alt", "shift", "cmd"].filter(m => parts.includes(m)).map(m => sym[m]).join("") + key.toUpperCase();
}

function age(iso, now) {
  const ms = now - Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return "";
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

// A terminal's session: its `session` label, else the tab part of `where` ("space / tab"), as bin/ask does.
function sessionOf(t) {
  const l = t?.labels ?? {};
  if (l.session) return l.session;
  const w = l.where ?? "", at = w.lastIndexOf(" / ");
  return at >= 0 ? w.slice(at + 3) || null : null;
}

// The text in Claude Code's input box ("" when empty), or null when no box is on screen
// (a dialog, another program). The fresh-session placeholder counts as empty. In this plain
// text a grey prompt suggestion reads as typed text: bin/agent-input tells them apart.
function promptDraft(screen) {
  const lines = (screen ?? "").replace(/\s+$/, "").split("\n");
  for (let i = lines.length - 1; i > 0; i--) {
    if (!lines[i].startsWith("❯") || !/^\s*─/.test(lines[i - 1])) continue;
    const out = [lines[i].replace(/^❯\s?/, "")];
    for (let j = i + 1; j < lines.length && !/^\s*─{3}/.test(lines[j]); j++) out.push(lines[j]);
    const text = out.join("\n").trim();
    return /^Try "[^"\n]*"$/.test(text) ? "" : text;
  }
  return null;
}

const panelShows = (id) => {
  const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
  return Boolean(panel && !panel.hidden && body?.active === id);
};
// Shown with this view in front → hide; hidden, or showing another child → bring this view up.
function togglePanel(id) {
  if (panelShows(id)) run("layout.hide", { id: "panel" });
  else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
}

const live = () => terminals().filter(t => t.state === "live" || t.state === undefined);
const isClaude = (t) => t.program?.key === "claude" || t.app === "claude-code" || t.report?.app === "claude-code" || t.status?.app === "claude-code";
// The one live Claude terminal of an ask's owner, else null (none, or two Claudes of that session).
// Only Claude terminals count: after a reboot the core brings old tabs back as shells with their old labels.
function pickTarget(all, o = {}) {
  const same = all.filter(t => isClaude(t) && (o.claude_session
    ? t.labels?.claude_session === o.claude_session
    : Boolean(o.session) && sessionOf(t) === o.session));
  return same.length === 1 ? same[0].address : null;
}
// One delivery per agent terminal at a time across the Asks and Decisions views of this window (one core):
// both run in this engine, so read-then-set on shared state is atomic. A lock left by a reload expires.
const LOCKS = "asks.inflight", LOCK_MS = 90000;
const lockHeld = (key) => { const l = (shared(LOCKS) ?? {})[key]; return Boolean(l && Date.now() - l.at < LOCK_MS); };
function lockTake(key, who) {
  if (lockHeld(key)) return false;
  setShared(LOCKS, { ...(shared(LOCKS) ?? {}), [key]: { who, at: Date.now() } });
  return true;
}
function lockDrop(key, who) {
  const all = { ...(shared(LOCKS) ?? {}) };
  if (all[key]?.who !== who) return;
  delete all[key];
  setShared(LOCKS, all);
}
// Terminal escape sequences and control bytes never reach the clipboard or an agent.
const clean = (s) => String(s ?? "")
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b[\]P^_X][\s\S]*?(?:\x07|\x1b\\)/g, "").replace(/\x1b./g, "")
  .replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
// Agent-written text goes out as one line: a line starting with "!" or "/" would run in the agent.
const oneLine = (s) => clean(s).replace(/\s+/g, " ").trim().replace(/^[!/]+\s*/, "");
const UNKNOWN_HOLD_MS = 70000; // hc send waits for a draft up to 60 s after the person's last key
const COPIED_MS = 1500;
const html = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");

// Clipboard and paste form of an ask or a decision: a service line, then the record as a Markdown quote.
// Every line of every field is quoted, so none can start a command.
function quote(a) {
  const lines = (s) => clean(s).split("\n");
  const field = (name, v) => v ? ["", ...lines(`${name}: ${v}`)] : [];
  const list = (v) => Array.isArray(v) ? v.join("; ") : v;
  const decision = /^D\d+$/.test(a.id ?? "");
  const body = decision
    ? [...lines(a.title), ...field("decided", a.decided), ...field("why", a.why), ...field("rejected", list(a.rejected)),
       ...field("touches", list(a.touches)), ...field("rollback", a.rollback)]
    : [...lines(a.title), ...(a.details ? ["", ...lines(a.details)] : []), ...(a.command ? ["", ...lines(`command: ! ${a.command}`)] : [])];
  const head = decision ? `decision ${a.id} · ${oneLine(a.owner?.session) || "?"}`
    : `ask ${a.id} · ${oneLine(a.owner?.session) || "?"} · ${oneLine(a.kind) || "ask"}`;
  return [head, ...body.map(l => l.trim() ? `> ${l}` : ">")].join("\n");
}

const askOpen = (r) => !r.muted_at && r.status === "open";
// What the panel sends to an agent; `record` is logged once it lands (null: nothing to record);
// `applies` is checked against the record as stored right before the send.
// An ask's record is its answer; a decision's is the bin/decide subcommand to run.
const MESSAGES = {
  reply: (a, p) => ({ text: `${PERSON}: ${a.id} — go with: ${oneLine(p)}` + lookup(a), record: { via: "panel-approve", answer: oneLine(p) }, applies: askOpen }),
  explain: (a) => ({ text: `${PERSON}: explain ${a.id} in chat — context, your recommendation, what happens if I say no.` + lookup(a), record: null, applies: askOpen }),
  done: (a) => ({ text: `${PERSON}: ${a.id} is already done — close it.` + lookup(a), record: { via: "panel-done", answer: "already done" }, applies: askOpen }),
  drop: (a) => ({ text: `${PERSON}: we don't need ${a.id} — drop it and close it.` + lookup(a), record: { via: "panel-reject", answer: "we don't need this" }, applies: askOpen }),
  dExplain: (a) => ({ text: `${PERSON}: explain decision ${a.id} in chat — what you decided, why, what you rejected. Don't change anything yet.` + lookup(a),
    record: { args: ["explain", a.id, "--via", "panel-explain"] }, applies: (r) => !r.muted_at && (r.status === "logged" || r.status === "rejected") }),
  dDrop: (a) => ({
    text: (a.irreversible
      ? `${PERSON}: we don't need ${a.id}, but it is marked irreversible — don't try to undo it blindly. File an ask: what can still be done (mitigate, compensate, leave as is).`
      : `${PERSON}: we don't need ${a.id} — roll it back (rollback: ${oneLine(a.rollback)}), then run: decide reverted ${a.id} --text "<what you undid>". If you can't roll it back, file an ask instead.`) + lookup(a),
    record: { args: ["reject", a.id, "--via", "panel-reject"] }, applies: (r) => !r.muted_at && r.status === "logged" }),
};

// Everything that differs between the two views.
const KINDS = {
  asks: {
    id: "asks", title: "Asks", icon: "mods/asks/asks.svg", cli: "ask", noun: "ask", idRe: /^A\d+$/, command: "toggle",
    active: (a) => a.status === "open", closed: (a) => a.status === "closed",
    actions: ["explain", "done", "drop"], labels: { explain: "explain in chat", done: "already done", drop: "we don't need this" },
    sendable: (a) => a.status === "open",
    mute: (ids, on) => [on ? "mute" : "unmute", ...ids, "--by", "panel"],
    empty: ["Nothing waiting on you", "Agents' questions and requests will show up here.", "No asks here yet."], elsewhere: "open",
    filterTip: ["Show only open asks", "Also show answered, closed and dismissed asks"],
    countTip: "Open asks to you", hoverTip: "Agents' questions and requests to you", accentCount: true,
  },
  decisions: {
    id: "decisions", title: "Decisions", icon: "mods/asks/decisions.svg", cli: "decide", noun: "decision", idRe: /^D\d+$/, command: "toggle-decisions",
    active: (a) => a.status === "logged" || a.status === "rejected", closed: (a) => a.status !== "logged" && a.status !== "rejected",
    actions: ["dExplain", "dDrop"], labels: { dExplain: "explain in chat", dDrop: "reject" },
    sendable: (a, k) => k === "dExplain" ? a.status === "logged" || a.status === "rejected" : a.status === "logged",
    mute: (ids, on) => [on ? "mute" : "unmute", ...ids, "--via", "panel"],
    empty: ["No decisions to look at", "Choices agents make without you will show up here.", "No decisions here yet."], elsewhere: "current",
    filterTip: ["Show only current decisions", "Also show reverted, superseded and dismissed decisions"],
    countTip: "Decisions agents made without you", hoverTip: "Choices agents made without you", accentCount: false,
  },
};

export default class Asks extends View {
  init(_props, cx) {
    this.button = props()?.button === true;
    this.kind = KINDS[props()?.kind] ?? KINDS.asks;
    this.core = coreOf(appHome());
    // A promise: every exec awaits it.
    this.binDir = product().then((p) => { PERSON = p.person; BIN = p.bin; ROOT = p.rootSession; LEAD = p.leadPrefix; return p.bin; });
    this.dir = `${home()}/.local/share/herdr-asks/${this.core}/${this.kind.id}`;
    this.items = [];
    this.error = null;
    this.loading = false;
    this.again = false;
    this.loadedKey = null;
    this.showAll = false;
    this.wholeCore = false;
    this.open = new Set();
    this.notes = new Map(); // id → { level, text, actions? }
    this.busy = new Map();  // id → what is running
    // id → record: sent to the agent (or maybe sent), not yet recorded.
    // Kept in localStorage so a reload never offers to send it again.
    this.store = this.kind.id === "asks" ? `delivered:${this.core}` : `delivered:${this.kind.id}:${this.core}`;
    try { this.delivered = new Map(Object.entries(JSON.parse(localStorage.getItem(this.store) ?? "{}"))); }
    catch { this.delivered = new Map(); }
    if (checking() || !this.core) return;
    if (this.button) {
      // herdr-glass-tabs remembers the panel per space only for ids listed here.
      const panels = shared("workspace.panels");
      if (Array.isArray(panels) && !panels.includes(this.kind.id)) setShared("workspace.panels", [...panels, this.kind.id]);
      // keys.json binds keys to "asks.<command>"; every instance gets them, only this kind's always-present button acts.
      cx.spawn(async () => { for (;;) if (await nextCommand() === this.kind.command) togglePanel(this.kind.id); });
    }
    this.watch(cx);
    cx.timer.every(FALLBACK_MS, (cx) => this.refresh(cx));
  }

  async close() { this.watching?.cancel(); }

  watch(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          this.watching = watchFolder(this.dir);
          this.refresh(cx);
          await this.watching;
        } catch {
          await cx.sleep(5000); // no store yet in this core
        }
        await cx.sleep(QUIET_MS);
      }
    });
  }

  async bin(name) {
    const dir = await this.binDir;
    if (!dir) throw new Error("herdr-missing-parts is not installed (run its install.sh)");
    return `${dir}/${name}`;
  }

  async ask(args, timeout = 20000) {
    // A window started from a herdr terminal inherits its HC_TERMINAL_*: bin/ask would take the panel for that agent.
    const r = await exec("/usr/bin/env", ["-u", "HC_TERMINAL_ID", "-u", "HC_TERMINAL_SOCKET", "-u", "HC_SCOPE",
      await this.bin(this.kind.cli), "--core", this.core, ...args], { timeout });
    // A traceback says what broke in its last line.
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || "").trim().split("\n").at(-1).slice(0, 300) || `${this.kind.cli} exited ${r.code}`);
    return r.stdout;
  }

  // True when the text in t's input box is only Claude's grey prompt suggestion, not a draft.
  // Any failure reads as a draft: the person is asked instead of their text being overwritten.
  async onlySuggestion(t) {
    try {
      const r = await exec("/usr/bin/env", ["-u", "HC_TERMINAL_ID", "-u", "HC_TERMINAL_SOCKET", "-u", "HC_SCOPE",
        await this.bin("agent-input"), t, "--core", this.core], { timeout: 8000 });
      const box = r.code === 0 ? JSON.parse(r.stdout) : null;
      return !!(box?.box && box.draft === "" && box.suggestion);
    } catch { return false; }
  }

  // The agent whose asks the panel shows: the focused tab's terminal with a `session` label.
  scope() {
    const f = focused();
    if (!f) return null;
    const all = live();
    const pick = all.find(t => t.address === (f.agent ?? f.terminal) && sessionOf(t))
      ?? all.find(t => t.labels?.["herdr.tab"] === f.tab && isClaude(t) && sessionOf(t))
      ?? all.find(t => t.labels?.["herdr.tab"] === f.tab && sessionOf(t));
    const session = sessionOf(pick);
    if (!session) return null;
    const role = ROOT && session === ROOT ? "manager" : LEAD && session.startsWith(LEAD) ? "lead" : "worker";
    return { session, role };
  }

  // Whole core when asked, or when the focused tab has no agent to scope by.
  view() {
    const s = this.wholeCore ? null : this.scope();
    return s ?? { session: null, role: "core" };
  }

  queryKey() {
    if (this.button) return "core";
    return `${this.view().session ?? ""}\u0000${this.showAll}`;
  }

  refresh(cx) {
    if (this.loading) { this.again = true; return; }
    const key = this.queryKey();
    if (!this.button && !this.visible()) { this.loadedKey = null; return; }
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const session = key.split("\u0000")[0];
        const args = this.button
          ? ["list", "--all", "--json"]
          : ["list", ...(session ? ["--subtree", session] : ["--all"]), ...(this.showAll ? ["--status", "all", "--muted"] : []), "--json"];
        const items = JSON.parse(await this.ask(args) || "[]");
        const valid = Array.isArray(items) && items.every(a => a && typeof a === "object"
          && typeof a.id === "string" && this.kind.idRe.test(a.id) && typeof a.title === "string" && typeof a.status === "string"
          && a.owner && typeof a.owner === "object");
        if (!valid) throw new Error(`${this.kind.cli} list --json: unexpected shape`);
        let stale = false;
        if (!this.button) for (const a of items) if (!this.kind.active(a) && this.delivered.delete(a.id)) stale = true;
        if (stale) this.saveDelivered();
        if (!this.button) for (const [id, n] of this.notes) {
          const a = items.find(x => x.id === id);
          if (n.actions && (!a || n.was !== `${a.status}/${Boolean(a.muted_at)}`)) this.notes.set(id, { ...n, actions: undefined });
        }
        if (this.queryKey() === key) {
          this.items = items;
          this.error = null;
          this.missing = false;
          this.loadedKey = key;
        }
        if (this.button) this.publish(items);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.missing = /No such file/.test(this.error); // the CLI is not installed yet: say so calmly
        this.loadedKey = key;
      } finally {
        this.loading = false;
      }
      cx.notify();
      if (this.again) { this.again = false; this.refresh(cx); }
    });
  }

  // Current, not ignored records per owner session, for the fleet counter. Written only when it changes.
  publish(items) {
    const counted = items.filter(a => this.kind.active(a) && !a.muted_at), by = {};
    for (const a of counted) if (a.owner?.session) by[a.owner.session] = (by[a.owner.session] ?? 0) + 1;
    const next = { core: this.core, total: counted.length, by };
    const key = `${this.kind.id}.counts`;
    if (JSON.stringify(shared(key)) !== JSON.stringify(next)) setShared(key, next);
  }

  visible() { return panelShows(this.kind.id); }

  // The owner's live Claude terminal. A known Claude session must match exactly once: a restarted
  // or renamed agent is another recipient. Without one, the single Claude terminal of that session name.
  target(a) {
    return pickTarget(live(), a.owner ?? {});
  }

  saveDelivered() {
    localStorage.setItem(this.store, JSON.stringify(Object.fromEntries(this.delivered)));
  }

  // Locked while this ask or its agent has something under way.
  locked(a) {
    const t = this.target(a);
    return this.busy.has(a.id) || (t !== null && lockHeld(`${this.core}/${t}`));
  }

  // A note's actions belong to the record as it was: refresh drops them once its status or mute changes.
  note(a, level, text, actions) { this.notes.set(a.id, { level, text, actions, was: `${a.status}/${Boolean(a.muted_at)}` }); }

  // Clipboard → focus the owner → paste, no Enter; the clipboard comes back if nobody changed it.
  paste(a, text, cx) {
    const t = this.target(a);
    if (!t) { this.note(a, "error", "Agent's terminal not found"); cx.notify(); return false; }
    const saved = cx.read_from_clipboard();
    cx.write_to_clipboard(text);
    run("agent.focus", { terminal: t });
    run("terminal.paste");
    cx.spawn(async (cx) => {
      await cx.sleep(800);
      if (saved !== undefined && cx.read_from_clipboard() === text) cx.write_to_clipboard(saved);
    });
    return true;
  }

  // "chat about this": the quote in the agent's input box, no Enter.
  chat(a, cx) {
    if (this.locked(a)) return;
    if (this.paste(a, `${quote(a)}\n\n`, cx)) this.notes.delete(a.id);
    cx.notify();
  }

  // Records an answer already delivered; never sends again.
  recordDelivered(a, cx) {
    const d = this.delivered.get(a.id);
    if (!d || this.busy.has(a.id)) return;
    if (d.open) { this.delivered.delete(a.id); this.saveDelivered(); this.notes.delete(a.id); cx.notify(); return; }
    this.busy.set(a.id, "recording…");
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        try { await this.ask(d.args ?? ["answer", a.id, "--text", d.answer ?? d.text, "--via", d.via]); }
        catch (e) { if (!/already closed/.test(String(e?.message ?? e))) throw e; } // the agent got there first
        this.delivered.delete(a.id);
        this.saveDelivered();
        this.note(a, "ok", d.unknown ? "Recorded" : "Sent to the agent; recorded");
      } catch (e) {
        this.note(a, "error", `Sent, but not recorded: ${String(e?.message ?? e)}`,
          [{ label: "record it", run: (cx) => this.recordDelivered(a, cx) }]);
      }
      this.busy.delete(a.id);
      this.refresh(cx);
      cx.notify();
    });
  }

  // Sends one line to the owner's agent, only into an empty input box read right before the send.
  // With msg.record the answer is recorded once delivered; without it the ask stays open.
  deliver(a, msg, how, cx) {
    if (this.locked(a) || this.delivered.has(a.id)) return;
    const t = this.target(a);
    if (!t) { this.note(a, "error", "Agent not found: nothing sent"); cx.notify(); return; }
    if (how === "paste") {
      if (this.paste(a, msg.text, cx)) this.note(a, "info", this.kind.id === "asks"
        ? "Pasted into the agent's input without Enter. The ask stays open until the agent closes it"
        : "Pasted into the agent's input without Enter. Nothing recorded");
      cx.notify();
      return;
    }
    // Over a dialog (permission, question menu) typed text picks an option: only a paste is offered.
    const offer = (level, text, force = true) => this.note(a, level, text, [
      ...(force ? [{ label: "send anyway", run: (cx) => this.deliver(a, msg, "force", cx) }] : []),
      { label: "paste without Enter", run: (cx) => this.deliver(a, msg, "paste", cx) },
    ]);
    const lock = `${this.core}/${t}`, who = `${this.kind.id}:${a.id}:${Date.now()}`;
    if (!lockTake(lock, who)) { this.note(a, "warn", "Another message to this agent is on its way: try again in a moment"); cx.notify(); return; }
    this.busy.set(a.id, "checking the agent's input box…");
    this.notes.delete(a.id);
    cx.notify();
    cx.spawn(async (cx) => {
      let sent = null;
      try {
        // Always read: "force" overrides a draft, never a missing input box.
        const r = await hc(["read", t, "--json"]); // hc() talks to this window's core
        if (r.code !== 0) throw new Error(`hc read ${t}: ${(r.stderr || r.stdout).trim()}`);
        let draft = promptDraft(JSON.parse(r.stdout).text);
        if (draft && how !== "force" && await this.onlySuggestion(t)) draft = ""; // pasting replaces a suggestion
        if (draft === null) { offer("warn", "No input box on the agent's screen (a dialog or menu): nothing sent", false); return; }
        if (draft !== "" && how !== "force") {
          offer("warn", `The agent's input box has text: «${draft.length > 80 ? draft.slice(0, 80) + "…" : draft}». Nothing sent`);
          return;
        }
        // The agent may have been replaced while we read.
        if (this.target(a) !== t) { this.note(a, "error", "The agent changed: nothing sent"); return; }
        // A note's "send anyway" can outlive a status change: the stored record decides.
        const now = JSON.parse(await this.ask(["show", a.id, "--json"]));
        if (msg.applies && !msg.applies(now)) {
          this.note(now, "warn", `It is ${now.muted_at ? "dismissed" : now.status} now: nothing sent`);
          return;
        }
        this.busy.set(a.id, "sending…");
        // Marked "maybe sent" before the send: a reload or crash mid-send never re-enables sending.
        this.delivered.set(a.id, { text: msg.text, ...(msg.record ?? { open: true }), unknown: true, at: Date.now() });
        this.saveDelivered();
        try {
          sent = await hc(["send", t, msg.text]);
        } catch (e) {
          // hc() keeps exec's 30 s limit while hc send may wait 60 s for a draft: the text may still land.
          this.note(a, "warn", `Unknown whether it arrived (${String(e?.message ?? e)}). Check the agent; not sending again`);
          cx.spawn(async (cx) => { await cx.sleep(UNKNOWN_HOLD_MS + 500); cx.notify(); });
          return;
        }
        if (sent.code !== 0) {
          this.delivered.delete(a.id);
          this.saveDelivered();
          offer("error", `hc send refused: ${(sent.stderr || sent.stdout).trim()}. Nothing sent`);
          return;
        }
        if (!msg.record) {
          this.delivered.delete(a.id);
          this.saveDelivered();
          this.note(a, "ok", `Sent to the agent; the ${this.kind.noun} stays open`);
          return;
        }
        this.delivered.set(a.id, { text: msg.text, ...msg.record });
        this.saveDelivered();
      } catch (e) {
        this.note(a, "error", String(e?.message ?? e));
        return;
      } finally {
        this.busy.delete(a.id);
        lockDrop(lock, who);
        cx.notify();
      }
      this.recordDelivered(a, cx);
    });
  }

  // "dismiss" mutes: the record leaves the person's lists and counters; the agent is not told. "restore" unmutes.
  mute(a, on, cx) {
    if (this.busy.has(a.id)) return;
    this.busy.set(a.id, on ? "dismissing…" : "restoring…");
    cx.notify();
    cx.spawn(async (cx) => {
      try { await this.ask(this.kind.mute([a.id], on)); this.notes.delete(a.id); if (on) this.open.delete(a.id); }
      catch (e) { this.note(a, "error", String(e?.message ?? e)); }
      this.busy.delete(a.id);
      this.refresh(cx);
      cx.notify();
    });
  }

  // "dismiss all": one CLI call; ids it refuses stay listed and the error shows under the header.
  dismissAll(list, cx) {
    const ids = list.filter(a => this.dismissable(a) && !this.busy.has(a.id)).map(a => a.id);
    if (!ids.length) return;
    for (const id of ids) this.busy.set(id, "dismissing…");
    this.bulkError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try { await this.ask(this.kind.mute(ids, true)); }
      catch (e) {
        const err = this.bulkError = String(e?.message ?? e);
        cx.spawn(async (cx) => { await cx.sleep(15000); if (this.bulkError === err) { this.bulkError = null; cx.notify(); } });
      }
      for (const id of ids) { this.busy.delete(id); this.notes.delete(id); this.open.delete(id); }
      this.refresh(cx);
      cx.notify();
    });
  }

  // The CLI refuses to mute a closed record: show closed must not feed those to "dismiss all".
  dismissable(a) { return this.kind.active(a) && !a.muted_at; }

  // Hover state for "dismiss all": the control is always laid out, drawn only while its row is hovered.
  hoverable(el, key) {
    return el.on_hover((on, cx) => { if (on) this.hovered = key; else if (this.hovered === key) this.hovered = null; cx.notify(); });
  }

  dismissAllButton(id, list, key, t) {
    const n = list.filter(a => this.dismissable(a)).length, shown = n > 0 && this.hovered === key;
    return div().id(id).flex_none().text_size(11).px(6).py(1).rounded(6).text_color(shown ? t.dim : "#00000000")
      .when(shown, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip(`Hide ${n === 1 ? "this" : `these ${n}`} ${this.kind.noun}${n === 1 ? "" : "s"} from the list and counters; agents are not told. Find them again under show closed`)
        .on_click((_e, cx) => { cx.stop_propagation(); this.dismissAll(list, cx); }))
      .child("dismiss all");
  }

  // Row click: toggle the details and copy the quote.
  toggle(a, cx) {
    this.open.has(a.id) ? this.open.delete(a.id) : this.open.add(a.id);
    cx.write_to_clipboard(quote(a));
    const at = Date.now();
    this.copied = { id: a.id, at };
    cx.notify();
    cx.spawn(async (cx) => { await cx.sleep(COPIED_MS); if (this.copied?.at === at) { this.copied = null; cx.notify(); } });
  }

  render(cx) {
    const t = theme();
    if (this.button) return this.renderButton(t);
    if (this.visible() && this.queryKey() !== this.loadedKey && !this.loading) this.refresh(cx);
    return this.renderPanel(t, cx);
  }

  // The tab-bar block is sized in px only: match it to icon + title + count (12px UI text ≈ 6.2px a char).
  fitButton(total, error) {
    const id = `${this.kind.id}-button`, chars = (s) => Math.ceil(s.length * 6.2);
    const px = 4 + 16 + 14 + 5 + chars(this.kind.title) + (total > 0 ? 5 + 10 + chars(String(total)) : 0) + (error ? 12 : 0);
    const node = find(layout(), id);
    if (node && node.size?.px !== px) run("layout.resize", { id, px });
  }

  renderButton(t) {
    const k = this.kind, on = this.visible();
    const total = shared(`${k.id}.counts`)?.total ?? 0;
    // Blue means "waiting on you" and stays with asks; decisions count in grey (t.muted carries alpha: no suffix).
    const tone = k.accentCount ? t.accent : t.muted, toneBg = k.accentCount ? t.accent + "26" : t.hover;
    this.fitButton(total, Boolean(this.error) && !this.missing);
    // style "sheet": the shipped tab bar's geometry (sheet-tabs: 28px buttons in the bottom 35px of the row).
    const sheet = props()?.style === "sheet";
    return h_flex().size_full().items_center().pr(4).bg(t.chrome).when(sheet, el => el.pt(11))
      .child(h_flex().id(`panel-${k.id}`).h(sheet ? 28 : 26).px(8).gap(5).flex_none().items_center().rounded(sheet ? 7 : 8)
        .text_size(sheet ? 12.5 : 12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => togglePanel(k.id))
        .child(svg(k.icon).size(14)).child(k.title)
        .when(Boolean(this.error) && !this.missing, el => el.tooltip(`bin/${k.cli}: ${this.error}`).child(div().text_color(t.blocked).font_semibold().child("!")))
        .when(!this.error, el => el.tooltip([total > 0 ? `${k.countTip}: ${total}` : k.hoverTip, shortcut(`asks.${k.command}`)].filter(Boolean).join(" · ")))
        .when(!this.error && total > 0, el => el.child(div().px(5).h(16).rounded(5).flex().items_center().text_size(10.5).font_semibold()
          .bg(toneBg).text_color(tone).child(String(total)))));
  }

  renderPanel(t, cx) {
    const scope = this.view(), now = Date.now();
    // manager already sees the whole core: no view switch for it.
    const tabAgent = this.wholeCore || (scope.role !== "manager" && scope.role !== "core");
    const scopeText = scope.role === "core" ? `core ${this.core ?? ""}` : scope.role === "manager" ? `${scope.session} · whole core` : scope.role === "lead" ? `${scope.session} · subtree` : scope.session;
    const action = (id, label, tip, flip) => div().id(id).tooltip(tip).text_size(11.5).px(6).py(2).rounded(6).cursor_pointer().text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { flip(); this.refresh(cx); cx.notify(); })
      .child(label);
    const k = this.kind;
    const header = this.hoverable(h_flex().id(`${k.id}-header`).h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border), "panel")
      .child(div().font_semibold().child(k.title))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(scopeText))
      .child(this.dismissAllButton(`${k.id}-dismiss-all`, this.items, "panel", t))
      .when(Boolean(tabAgent), el => el.child(action(`${k.id}-scope`, this.wholeCore ? "view tab" : "view all",
        this.wholeCore ? `Show only the ${k.noun}s of this tab's agent` : `Show the ${k.noun}s of every agent in this core`,
        () => { this.wholeCore = !this.wholeCore; })))
      .child(action(`${k.id}-filter`, this.showAll ? "hide closed" : "show closed",
        this.showAll ? k.filterTip[0] : k.filterTip[1],
        () => { this.showAll = !this.showAll; }));
    const empty = (text) => div().p(14).text_size(12).text_color(t.dim).child(text);
    const calm = (title, sub, extra) => v_flex().size_full().min_h(200).items_center().justify_center().gap(8).p(24)
      .child(svg(k.icon).size(28).text_color(t.dim))
      .child(div().text_size(15).font_medium().text_color(t.muted).child(title))
      .child(div().text_size(12).text_color(t.dim).text_center().child(sub))
      .when(Boolean(extra), el => el.child(extra));
    // An empty agent view can hide records that belong to nobody in its tree (no parent label): point at them.
    const elsewhere = scope.session ? Math.max(0, (shared(`${k.id}.counts`)?.total ?? 0) - this.items.filter(a => k.active(a) && !a.muted_at).length) : 0;
    const otherAgents = elsewhere > 0 && h_flex().pt(4).gap(6).items_center().text_size(12).text_color(t.muted)
      .child(`${elsewhere} ${k.elsewhere} in other agents`)
      .child(action(`${k.id}-elsewhere`, "view all", `Show the ${k.noun}s of every agent in this core`, () => { this.wholeCore = true; }));
    let body;
    if (!this.core) body = empty(`Unknown core for this window (${appHome()})`);
    else if (this.missing) body = calm("Not set up yet", `${k.cli} not found: run install.sh from herdr-missing-parts.`);
    else if (this.error) body = empty(`bin/${k.cli}: ${this.error}`);
    else if (!this.items.length) body = this.loading || this.loadedKey === null ? empty("Loading…")
      : calm(k.empty[0], this.showAll ? k.empty[2] : k.empty[1], otherAgents);
    else {
      const groups = this.groups();
      const showSpace = scope.role === "manager" || scope.role === "core" || groups.length > 1;
      const showAgent = !(scope.role === "worker" && this.items.every(a => a.owner?.session === scope.session));
      body = v_flex().children(groups.flatMap(([space, agents], gi) => [
        ...(showSpace ? [div().px(8).pt(gi ? 16 : 6).pb(2).text_size(10.5).font_semibold().text_color(t.dim).truncate().child(space.toUpperCase())] : []),
        ...agents.flatMap(([owner, items]) => [
          ...(showAgent ? [this.hoverable(h_flex().id(`agent-${space}-${owner}`).px(8).pt(8).pb(1).gap(6).items_center(), `agent:${owner}`)
            .child(this.agentIcon(owner, t))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(owner))
            .child(this.dismissAllButton(`dismiss-all-${space}-${owner}`, items, `agent:${owner}`, t))] : []),
          ...items.map(a => this.row(a, t, now, showAgent)),
        ]),
      ]));
    }
    return v_flex().id(k.id).size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .rounded(10).bg(t.background).border_1().border_color(t.border)
      .child(header)
      .when(Boolean(this.bulkError), el => el.child(div().px(14).py(6).text_size(11.5).text_color(t.blocked).border_b(1).border_color(t.border)
        .child(`dismiss all: ${this.bulkError}`)))
      .child(v_flex().id(`${k.id}-list`).flex_1().min_h(0).overflow_y_scrollbar().p(6).child(body));
  }

  // The owner's program icon, as the Agents pane draws it; a generic agent glyph when it is offline.
  agentIcon(owner, t) {
    const p = live().find(x => sessionOf(x) === owner && isClaude(x))?.program ?? live().find(x => sessionOf(x) === owner && x.program?.agent)?.program;
    if (p?.icon && !p.tint) return image(p.icon).w(13).h(13).flex_none();
    return svg(p?.icon ?? "icons/agent.svg").size(13).flex_none().text_color(p?.icon ? t.muted : t.dim);
  }

  // [space, [[agent, asks]]] in the Agents pane's order (fleet publishes "asks.order"),
  // unknown spaces and offline agents last, in order of first appearance.
  groups() {
    const spaceName = (a) => spaces().find(s => s.id === a.owner?.space)?.name ?? a.owner?.where?.split(" / ")[0] ?? "no space";
    const byKey = (items, keyOf) => {
      const out = new Map();
      for (const a of items) { const k = keyOf(a); if (!out.has(k)) out.set(k, []); out.get(k).push(a); }
      return [...out];
    };
    const order = shared("asks.order") ?? {};
    const rank = (list, k) => { const i = (Array.isArray(list) ? list : []).indexOf(k); return i < 0 ? Infinity : i; };
    const sorted = (pairs, list) => pairs.map((p, i) => [p, i]).sort((x, y) => (rank(list, x[0][0]) - rank(list, y[0][0])) || x[1] - y[1]).map(x => x[0]);
    return sorted(byKey(this.items, spaceName), order.spaces)
      .map(([space, items]) => [space, sorted(byKey(items, a => a.owner?.session ?? "?"), order.sessions)]);
  }

  row(a, t, now, indent) {
    const k = this.kind, isOpen = this.open.has(a.id), live = k.active(a);
    const busy = this.busy.get(a.id), target = this.target(a), locked = this.locked(a);
    const pending = this.delivered.get(a.id);
    // After a reload the in-memory note is gone; a delivered-but-unrecorded answer still shows.
    const holding = pending?.unknown && now - (pending.at ?? 0) < UNKNOWN_HOLD_MS;
    const shown = this.notes.get(a.id);
    const note = pending && live ? {
      level: shown?.level ?? "warn",
      text: shown?.text ?? (pending.unknown ? "Unknown whether the answer arrived: check the agent" : "Sent to the agent; answer not recorded"),
      actions: pending.unknown
        ? [{ label: pending.open ? "it arrived" : "it arrived: record answer", run: (cx) => this.recordDelivered(a, cx) },
           { label: holding ? "it didn't: forget (waiting for hc)" : "it didn't: forget", disabled: holding,
             run: (cx) => { this.delivered.delete(a.id); this.saveDelivered(); cx.notify(); } }]
        : [{ label: "record answer", run: (cx) => this.recordDelivered(a, cx) }],
    } : shown;
    const copied = this.copied?.id === a.id;
    const state = k.id === "asks" ? (a.status !== "open" ? a.status : null)
      : a.status === "rejected" ? "rolling back…" : a.status !== "logged" ? a.status : null;
    const meta = copied ? "copied" : [a.muted_at ? "dismissed" : null, state, a.irreversible ? "irreversible" : null,
      live && !target ? "offline" : null, age(a.created_at, now)].filter(Boolean).join(" · ");
    const btn = (id, label, action, { accent = false, disabled = false, tip = null } = {}) =>
      div().id(id).px(7).h(22).flex().items_center().rounded(6).text_size(11.5).flex_none()
        .border_1().border_color(accent ? t.accent : t.border)
        .text_color(disabled ? t.dim : accent ? t.accent : t.foreground)
        .when(Boolean(tip), el => el.tooltip(tip))
        .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); action(cx); }))
        .child(label);
    const head = h_flex().id(`ask-${a.id}`).px(8).py(5).gap(10).items_start().rounded(8).cursor_pointer()
      .when(indent && !isOpen, el => el.ml(12)).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => this.toggle(a, cx))
      // Titles stay aligned up to A999; a longer id widens its column instead of wrapping.
      .child(div().flex_none().min_w(30).whitespace_nowrap().pt(1).text_size(11).text_color(t.dim).child(a.id))
      // The default UI font ignores weight; naming the system font makes semibold apply.
      .child(div().flex_1().min_w(0).when(!isOpen, el => el.truncate()).when(isOpen, el => el.font_family(".SystemUIFont").font_semibold()).text_color(a.muted_at ? t.dim : live ? t.foreground : t.muted).child(a.title ?? ""))
      .child(div().flex_none().pt(1).text_size(11).text_color(copied ? t.done : a.irreversible && live ? t.working : t.dim).child(meta));
    if (!isOpen) return head;
    const mono = settings().font_family ?? "JetBrains Mono";
    const label = (text) => div().text_size(10.5).font_semibold().text_color(t.dim).child(text);
    const sendBlocked = locked || !target || Boolean(pending);
    const proposals = live ? (a.proposals ?? []) : [];
    // A decision's fields, each under its own label; lists one item per line.
    const fields = k.id === "decisions" ? [["decided", a.decided], ["why", a.why],
      ["rejected", Array.isArray(a.rejected) ? a.rejected.join("\n") : a.rejected],
      ["touches", Array.isArray(a.touches) ? a.touches.join("\n") : a.touches],
      [a.irreversible ? "rollback · irreversible" : "rollback", a.rollback],
      ["reverted", a.revert_note]].filter(([, v]) => v) : [];
    const detail = v_flex().px(8).pt(4).pb(10).gap(10).text_size(12.5)
      .when(Boolean(a.details), el => el.child(div().text_color(t.muted).child(TextView.html(`ask-d-${a.id}`, html(a.details)).selectable(true))))
      .children(fields.map(([name, v]) => v_flex().gap(2)
        .child(div().text_size(10.5).font_semibold().text_color(name.includes("irreversible") ? t.working : t.dim).child(name))
        .child(div().text_color(t.muted).child(TextView.html(`dec-${name.split(" ")[0]}-${a.id}`, html(clean(v))).selectable(true)))))
      .when(Boolean(a.command), el => el.child(h_flex().gap(6).items_start()
        .child(div().flex_1().min_w(0).p(8).rounded(6).bg(t.hover).text_size(12).font_family(mono)
          .child(TextView.html(`ask-c-${a.id}`, html(a.command)).selectable(true)))
        .child(btn(`copy-${a.id}`, "copy", (cx) => cx.write_to_clipboard(clean(a.command))))))
      .when(proposals.length > 0, el => el.child(v_flex().gap(4).child(label("fast reply")).children(proposals.map((p, i) =>
        h_flex().gap(8).pl(10).pr(4).py(4).items_center().rounded(6).border_1().border_color(t.border)
          .child(div().flex_1().min_w(0).child(p))
          .child(div().id(`fr-${a.id}-${i}`).size(24).flex_none().flex().items_center().justify_center().rounded(6)
            .tooltip(sendBlocked ? "Can't send now" : "Send this reply to the agent")
            .text_color(sendBlocked ? t.dim : t.accent)
            .when(!sendBlocked, el => el.cursor_pointer().hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { cx.stop_propagation(); this.deliver(a, MESSAGES.reply(a, p), "send", cx); }))
            .child(svg("mods/asks/send.svg").size(14)))))))
      .when(Boolean(a.answer), el => el.child(div().text_color(t.dim).child(`Answer (${a.answered_via ?? "?"}): ${a.answer}`)))
      .when(Boolean(busy), el => el.child(div().text_color(t.dim).child(busy)))
      .when(Boolean(note), el => el.child(v_flex().gap(6)
        .child(div().text_color({ error: t.blocked, warn: t.working, ok: t.done }[note.level] ?? t.muted).child(note.text))
        .when(Boolean(note.actions), el => el.child(h_flex().gap(6).children(note.actions.map((x, i) =>
          btn(`note-${a.id}-${i}`, x.label, (cx) => { this.notes.delete(a.id); x.run(cx); }, { disabled: locked || Boolean(x.disabled) })))))))
      .when(!k.closed(a) && Boolean(a.muted_at), el => el.child(h_flex().child(
        btn(`restore-${a.id}`, "restore", (cx) => this.mute(a, false, cx),
          { disabled: Boolean(busy), tip: "Back to the list and counters" }))))
      .when(!k.closed(a) && !a.muted_at, el => el.child(h_flex().gap(6).flex_wrap().items_center()
        .child(btn(`chat-${a.id}`, "chat about this", (cx) => this.chat(a, cx),
          { accent: true, disabled: !target || locked, tip: "Opens the agent with the quote in its input box, no Enter" }))
        .children(k.actions.filter((m) => k.sendable(a, m)).map((m) =>
          btn(`${m}-${a.id}`, k.labels[m], (cx) => this.deliver(a, MESSAGES[m](a), "send", cx),
            { disabled: sendBlocked, tip: `Sends: ${MESSAGES[m](a).text}` })))
        .child(btn(`dismiss-${a.id}`, "dismiss", (cx) => this.mute(a, true, cx),
          { disabled: Boolean(busy), tip: "Hide it from the list and counters; the agent is not told. Find it again under show closed" }))));
    // One card for the open record; raised over the near-opaque surface keeps it solid on glass themes.
    return v_flex().id(`card-${a.id}`).mt(2).mb(8).rounded(8).bg(t.surface)
      .when(indent, el => el.ml(12)).child(v_flex().rounded(8).bg(t.raised).child(head).child(detail));
  }
}
