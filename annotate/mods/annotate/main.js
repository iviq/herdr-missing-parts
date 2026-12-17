// Annotate: a reply of the focused tab's Claude agent, or a file, as Markdown. Select a passage, comment on it,
// then send every comment to the agent as one message, in plannotator's format.
// { button: true } is the tab-bar button (it owns the toggle key); the panel block "annotate" sits in panel-body.
import { View, div, svg, uniform_list } from "gpui-kit";
import { product } from "./product.js";
import { v_flex, h_flex, TextView, Textarea, TextareaState, Input, InputState, Scrollbar, VirtualListScrollHandle } from "gpui-base";
import { nextCommand, exec, hc, home, appHome, focused, terminals, run, theme, shared, setShared, props, layout, checking, readTextFile, pickFiles, settings, keys } from "herdr";

const PANEL = "annotate";
const POLL_MS = 5000;          // a newer reply shows up within this
const UNKNOWN_HOLD_MS = 70000; // hc send waits for a draft up to 60 s after the person's last key
const MAX_DOCS = 20;           // drafts kept in localStorage
const MAX_FILE = 300 * 1024;   // bigger files make the Markdown view crawl
const PER_FOLDER = 500;        // tree rows listed per folder
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html", htm: "html" };
// Fixed tints: theme accents run from gold to near-white, and a highlight must read on all of them.
const MARK = "#E8B33F4D", PENDING = "#5B9BF066";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function coreOf(dir) {
  const base = (dir ?? "").replace(/\/+$/, "").split("/").pop();
  if (base === "herdr-app") return "default";
  return base.startsWith("herdr-app-") ? base.slice("herdr-app-".length) : null;
}

const panelShows = () => {
  const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
  return Boolean(panel && !panel.hidden && body?.active === PANEL);
};
const PANEL_COMMANDS = ["menu", "files", "open-clipboard"]; // keys.json: annotate.<command>

// Shows the panel and leaves it a command: a hidden copy gets no commands of its own.
function openWith(command) {
  setShared("annotate.pending", { command, at: Date.now() });
  if (!panelShows()) togglePanel();
}

// The button and annotate.toggle: open on the agent's newest reply, or close.
function toggleReply() {
  if (panelShows()) togglePanel();
  else openWith("reply");
}

function togglePanel() {
  if (panelShows()) run("layout.hide", { id: "panel" });
  else { run("layout.select", { stack: "panel-body", child: PANEL }); run("layout.show", { id: "panel" }); }
}

const live = () => terminals().filter(t => t.state === "live" || t.state === undefined);
const isClaude = (t) => t.program?.key === "claude" || t.app === "claude-code" || t.report?.app === "claude-code" || t.status?.app === "claude-code";
function sessionOf(t) {
  const l = t?.labels ?? {};
  if (l.session) return l.session;
  const w = l.where ?? "", at = w.lastIndexOf(" / ");
  return at >= 0 ? w.slice(at + 3) || null : null;
}

// Same as mod asks: the input box text, "" when empty, null when no box is on screen.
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

// Shared with mod asks: one delivery per agent terminal at a time in this window.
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

const clean = (s) => String(s ?? "")
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b[\]P^_X][\s\S]*?(?:\x07|\x1b\\)/g, "").replace(/\x1b./g, "")
  .replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

function lineLabel(text, start, end) {
  const a = text.slice(0, start).split("\n").length;
  const b = text.slice(0, Math.max(start, end - 1)).split("\n").length;
  return a === b ? `line ${a}` : `lines ${a}–${b}`;
}

function when(ts) {
  const d = new Date(ts ?? "");
  if (!Number.isFinite(d.getTime())) return "?";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// "~/x", "x" (against the agent's folder) or "/x" → a normalized absolute path; null without a base.
function resolvePath(raw, cwd, homeDir) {
  let p = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
  if (!p) return null;
  if (p === "~" || p.startsWith("~/")) p = homeDir + p.slice(1);
  else if (!p.startsWith("/")) { if (!cwd) return null; p = `${cwd.replace(/\/+$/, "")}/${p}`; }
  const out = [];
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return "/" + out.join("/");
}

// A path as the agent would name it: relative inside its folder, absolute elsewhere.
const shownPath = (path, cwd) => cwd && path.startsWith(cwd.replace(/\/+$/, "") + "/") ? path.slice(cwd.replace(/\/+$/, "").length + 1) : path;
const isMarkdown = (path) => /\.(md|markdown|mdx)$/i.test(path ?? "");

// Files other than Markdown open as numbered code lines with a "+" in the gutter, GitHub-style.
const isCode = (d) => d?.kind === "file" && !isMarkdown(d.path);
const languageOf = (path) => { const ext = (path.match(/\.([A-Za-z0-9]+)$/)?.[1] ?? "txt").toLowerCase(); return LANG[ext] ?? ext; };

const HASH_COMMENT = new Set(["py", "sh", "bash", "zsh", "yaml", "rb", "r", "pl", "conf", "ini", "dockerfile", "makefile", "mk", "env", "cfg", "nix", "tf", "hcl", "ex", "exs", "jl", "cmake", "fish"]);
const SLASH_COMMENT = new Set(["js", "go", "rs", "c", "h", "cc", "cpp", "hpp", "java", "kt", "kts", "swift", "cs", "scala", "php", "dart", "zig", "proto", "json", "groovy", "sol", "m", "mm"]);
const DASH_COMMENT = new Set(["sql", "lua", "hs", "elm", "ada"]);
const BLOCK_COMMENT = new Set([...SLASH_COMMENT, "css", "scss", "less", "sql", "tf", "hcl"]);
const KEYWORDS = new Set(("if else elif for while return def class import from as with try except finally raise yield lambda pass break continue " +
  "in is not and or del global nonlocal assert async await function const let var new this typeof instanceof export default switch case " +
  "throw catch extends super of void delete package func go defer struct interface type map chan range select fallthrough fn mut impl pub " +
  "use mod match enum trait where crate static public private protected final abstract override virtual namespace using template typename " +
  "do done then fi esac local readonly declare unset source until begin end elsif unless module require include when val object companion " +
  "goto sizeof extern union auto register volatile inline constexpr noexcept loop move ref dyn unsafe macro_rules SELECT FROM WHERE JOIN ON GROUP BY ORDER INSERT UPDATE DELETE INTO VALUES CREATE TABLE AND OR NOT AS").split(" "));
const CONSTANTS = new Set(["True", "False", "None", "true", "false", "null", "undefined", "nil", "NaN", "Infinity", "self", "Self", "this", "NULL"]);

// Lines of `text` as [[piece, kind]] runs; kind is one of keyword, string, comment, function, type, number, constant, plain.
// A small lexer, not a parser: comments, strings (multi-line where the language has them), numbers, words.
function tokenize(text, lang) {
  const lc = HASH_COMMENT.has(lang) ? "#" : SLASH_COMMENT.has(lang) ? "//" : DASH_COMMENT.has(lang) ? "--" : null;
  const block = BLOCK_COMMENT.has(lang), py = lang === "py", backtick = lang === "js" || lang === "go", plain = lang === "txt";
  const st = { end: null, kind: null };
  return text.split("\n").map((line) => {
    const out = [];
    const push = (piece, kind) => { if (!piece) return; const last = out.at(-1); if (last && last[1] === kind) last[0] += piece; else out.push([piece, kind]); };
    if (plain) { push(line, "plain"); return out; }
    let i = 0;
    while (i < line.length) {
      if (st.end) {
        const j = line.indexOf(st.end, i);
        if (j < 0) { push(line.slice(i), st.kind); break; }
        push(line.slice(i, j + st.end.length), st.kind); i = j + st.end.length; st.end = null; continue;
      }
      const rest = line.slice(i), ch = line[i];
      if (lc && rest.startsWith(lc) && !(lc === "#" && lang === "sh" && /[\w$]/.test(line[i - 1] ?? ""))) { push(rest, "comment"); break; }
      if (block && rest.startsWith("/*")) { push("/*", "comment"); i += 2; st.end = "*/"; st.kind = "comment"; continue; }
      if (py && (rest.startsWith('"""') || rest.startsWith("'''"))) { push(rest.slice(0, 3), "string"); st.end = rest.slice(0, 3); st.kind = "string"; i += 3; continue; }
      if (backtick && ch === "`") { push("`", "string"); i += 1; st.end = "`"; st.kind = "string"; continue; }
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < line.length && line[j] !== ch) j += line[j] === "\\" ? 2 : 1;
        push(line.slice(i, j + 1), "string"); i = j + 1; continue;
      }
      const w = /^[A-Za-z_$@][\w$]*/.exec(rest);
      if (w) {
        const word = w[0], next = rest.slice(word.length).trimStart()[0];
        push(word, CONSTANTS.has(word) ? "constant" : KEYWORDS.has(word) ? "keyword" : word[0] === "@" || next === "(" ? "function"
          : /^[A-Z][a-z]/.test(word) ? "type" : "plain");
        i += word.length; continue;
      }
      const n = /^\d[\w.]*/.exec(rest);
      if (n) { push(n[0], "number"); i += n[0].length; continue; }
      push(ch, "plain"); i += 1;
    }
    return out;
  });
}

// Offsets where each line of `text` starts, and the line holding `offset`.
const lineStarts = (text) => { const s = [0]; for (let i = 0; i < text.length; i++) if (text[i] === "\n") s.push(i + 1); return s; };
function lineAt(starts, offset) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return lo;
}

// A folder's entries (no .git), folders first, at most PER_FOLDER + 1 so a cut can be told.
async function directory(path) {
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt ' + PER_FOLDER + ' ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "annotate", path]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `Cannot list ${path}`);
  const f = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < f.length; i += 2) out.push({ name: f[i + 1], dir: f[i] === "d" });
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

// plannotator-tui's message, so agents read it the same way. Comments are quoted line by line,
// so no line of the message can start a command.
function formatAnnotations(doc, latest) {
  const quoted = (s) => clean(s).trim().split("\n").map(l => l.trim() ? `> ${l}` : ">");
  const title = doc.kind === "file" ? clean(doc.shown ?? doc.path) : `claude · ${latest ? "last message" : `message of ${when(doc.ts)}`}`;
  const out = [`# Annotations on ${title}`];
  [...doc.anns].sort((x, y) => x.start - y.start).forEach((a, i) => {
    out.push("", `## Annotation ${i + 1} (${a.line})`);
    const q = clean(a.quote).trim();
    if (a.kind === "looks_good") out.push(`Looks good: "${q}"`);
    else if (a.kind === "delete") out.push(`Remove this: "${q}"`, ...(clean(a.comment).trim() ? quoted(a.comment) : []));
    else out.push(`Comment on: "${q}"`, ...quoted(a.comment));
  });
  if (clean(doc.general).trim()) out.push("", "## General comment", ...quoted(doc.general));
  return out.join("\n");
}

// Annotations moved onto a changed text: each quote found again nearest its old place; the rest dropped.
function relocate(anns, text) {
  const kept = [], lost = [];
  for (const a of anns) {
    if (text.slice(a.start, a.end) === a.quote) { kept.push({ ...a, line: lineLabel(text, a.start, a.end) }); continue; }
    const hits = [];
    for (let i = text.indexOf(a.quote); i >= 0 && a.quote; i = text.indexOf(a.quote, i + 1)) hits.push(i);
    if (!hits.length) { lost.push(a); continue; }
    const start = hits.reduce((b, i) => Math.abs(i - a.start) < Math.abs(b - a.start) ? i : b);
    kept.push({ ...a, start, end: start + a.quote.length, line: lineLabel(text, start, start + a.quote.length) });
  }
  return { kept, lost };
}

// The key keys.json binds to action, as macOS menus write it (⇧⌘K); "" when unbound.
function shortcut(action) {
  const bound = keys().find(b => b.section === "global" && b.action === action)?.keys;
  if (!bound || /\s/.test(bound)) return "";
  const parts = bound.split("-"), key = parts.pop();
  const sym = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" };
  return ["ctrl", "alt", "shift", "cmd"].filter(m => parts.includes(m)).map(m => sym[m]).join("") + key.toUpperCase();
}

export default class Annotate extends View {
  init(_props, cx) {
    this.button = props()?.button === true;
    this.core = coreOf(appHome());
    this.helper = `${appHome()}/mods/annotate/replies.py`;
    this.binDir = product().then((p) => p.bin); // a promise; null makes onlySuggestion answer "draft", the safe side
    this.store = `annotate:${this.core}`;
    // key → { key, kind: "reply"|"file", session, name, ts?, path?, shown?, pinned?, text, anns, general }
    this.docs = new Map();
    try {
      for (const d of JSON.parse(localStorage.getItem(this.store) ?? "[]")) this.docs.set(d.key, { kind: "reply", ...d });
    } catch {}
    this.current = null;   // key of the doc on screen
    this.latestTs = null;  // the target's newest reply, when a draft keeps an older one on screen
    this.target = null;    // { address, session, id }
    this.cwd = null;       // the target's folder, for relative paths
    this.replies = undefined;
    this.menu = false;
    this.menuTab = "replies";
    this.codeCache = null; // { key, text, lines, starts, tokens, longest } of the code doc on screen
    this.hoverLine = null; // the code line under the pointer
    this.lineSel = null;   // { a, b }: code lines picked with "+", in click order
    this.drag = false;
    this.xOff = 0;         // horizontal scroll of the code, in px
    this.tree = { root: null, entries: new Map(), open: new Set(), pending: new Set(), error: null, cut: false };
    this.loading = false;
    this.error = null;
    this.pending = null;   // { start, end, quote, line, editing?, original? }
    this.note = null;      // { level, text, actions? }
    this.busy = null;
    this.holdUntil = 0;
    this.nextId = Date.now();
    if (checking() || !this.core) return;
    if (this.button) {
      const panels = shared("workspace.panels");
      if (Array.isArray(panels) && !panels.includes(PANEL)) setShared("workspace.panels", [...panels, PANEL]);
      cx.spawn(async () => {
        for (;;) {
          const c = await nextCommand();
          if (c === "toggle") toggleReply();
          else if (PANEL_COMMANDS.includes(c) && !panelShows()) openWith(c);
        }
      });
      return;
    }
    this.composer = TextareaState.new({ placeholder: "Comment on the selection (⌘↩ saves)", rows: 3 });
    this.composer.on("submit", (e, cx) => { if (e.secondary) this.save("comment", cx); });
    this.general = TextareaState.new({ placeholder: "General comment (optional)", rows: 2 });
    this.general.on("change", () => {
      const d = this.doc();
      if (d) { d.general = this.general.value(); this.persist(); }
    });
    this.codeScroll = VirtualListScrollHandle.new();
    this.codeFocus = cx.focus_handle();
    this.pathInput = InputState.new({ placeholder: "Path: relative to the agent's folder, ~/… or /…" });
    this.pathInput.on("submit", (_e, cx) => this.openPath(this.pathInput.value(), cx));
    cx.timer.every(POLL_MS, (cx) => { if (panelShows()) this.load(cx, false); });
    // "annotate.menu" / "annotate.files" in keys.json open the menu on replies / files, showing the panel if needed.
    cx.spawn(async (cx) => {
      for (;;) this.command(await nextCommand(), cx, false);
    });
  }

  // fresh: the panel was just shown for this command. Shown already on the same menu, the command closes the panel.
  command(c, cx, fresh) {
    if (c === "reply") {
      this.menu = false;
      this.load(cx, !this.drafted(this.doc())); // newest reply, unless a draft is on screen
      cx.notify();
      return;
    }
    if (c === "open-clipboard") {
      if (!panelShows()) togglePanel();
      const p = cx.read_from_clipboard();
      if (p && this.target) this.openPath(p.split("\n")[0], cx);
      return;
    }
    if (c !== "menu" && c !== "files") return;
    const tab = c === "files" ? "files" : "replies";
    if (!fresh && panelShows() && this.menu && this.menuTab === tab) { togglePanel(); return; }
    if (!panelShows()) togglePanel();
    this.menu = true;
    this.menuTab = tab;
    if (this.menu) this.load(cx, false);
    cx.notify();
  }

  doc() { return this.current ? this.docs.get(this.current) ?? null : null; }

  drafted(d) { return Boolean(d && (d.anns.length || clean(d.general).trim())); }

  persist() {
    const kept = [...this.docs.values()].filter(d => this.drafted(d)).slice(-MAX_DOCS);
    try { localStorage.setItem(this.store, JSON.stringify(kept)); } catch {}
    const n = this.doc()?.anns.length ?? 0;
    if (shared("annotate.count") !== n) setShared("annotate.count", n);
  }

  // The focused tab's Claude terminal. With the keyboard in this panel the tab's terminal is unknown:
  // keep the agent already shown while it is still in that tab.
  pickTarget() {
    const f = focused();
    if (!f) return null;
    const all = live().filter(isClaude);
    const inTab = (t) => t.labels?.["herdr.tab"] === f.tab;
    const direct = all.find(t => t.address === (f.agent ?? f.terminal));
    const keep = !f.terminal && all.find(t => t.address === this.target?.address && inTab(t));
    const t = direct ?? keep ?? all.find(inTab);
    if (!t) return null;
    return { address: t.address, session: sessionOf(t) ?? t.address, id: t.labels?.claude_session ?? t.address };
  }

  // Reads the target's replies; `fresh` (a reload) shows the newest one.
  // A reply follows the newest unless it holds a draft or was picked from the menu; a file stays.
  load(cx, fresh) {
    if (this.loading || !this.target) return;
    const target = this.target;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["get", target.address, "--json"]);
        if (r.code !== 0) throw new Error(`hc get ${target.address}: ${(r.stderr || r.stdout).trim()}`);
        const info = JSON.parse(r.stdout), pid = info.foreground?.pid;
        if (!pid) throw new Error("can't find the agent's process");
        const out = await exec("/usr/bin/env", ["python3", this.helper, String(pid), "--last", "30"], { timeout: 15000 });
        if (out.code !== 0) throw new Error((out.stderr || out.stdout).trim().split("\n").at(-1) || "replies.py failed");
        const replies = JSON.parse(out.stdout || "[]");
        if (this.target?.address !== target.address) return;
        this.error = null;
        this.cwd = info.foreground?.cwd ?? info.cwd ?? null;
        this.replies = replies;
        const last = replies.at(-1);
        let cur = this.doc();
        if (!fresh && cur?.session !== target.id) {
          // Back to an agent with an unsent draft: that draft, not its newest reply.
          const draft = [...this.docs.values()].filter(d => d.session === target.id && this.drafted(d)).at(-1);
          cur = draft ?? null;
          this.current = draft?.key ?? null;
          if (draft) this.open(draft);
        }
        if (!last) { if (!cur) this.current = null; this.latestTs = null; return; }
        const stays = cur && cur.session === target.id && (cur.kind === "file" || cur.pinned || this.drafted(cur) || this.pending);
        if (fresh || (!stays && cur?.key !== `${target.id}|${last.ts}`)) this.show(target, last);
        else this.latestTs = cur.kind === "reply" && !cur.pinned && cur.ts !== last.ts ? last.ts : null;
      } catch (e) {
        if (this.target?.address === target.address) this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
      if (this.target && this.target.address !== target.address) this.load(cx, false);
    });
  }

  // Puts a doc on screen; the composer and general comment follow it.
  open(d) {
    if (this.current !== d.key || this.composer.value() === "" && !this.pending) {
      this.pending = null;
      this.composer.set_value("");
      this.general.set_value(d.general ?? "");
    }
    this.current = d.key;
    this.latestTs = null;
    this.lineSel = null;
    this.hoverLine = null;
    this.xOff = 0;
    if (isCode(d)) this.codeScroll.scroll_to_item(0);
    this.persist();
  }

  // The agent's folder, loaded lazily: a folder's entries on first open.
  ensureTree(cx) {
    if (!this.cwd || this.tree.root === this.cwd) return;
    this.tree = { root: this.cwd, entries: new Map(), open: new Set(), pending: new Set(), error: null, cut: false };
    this.loadFolder("", cx);
  }

  loadFolder(rel, cx) {
    const tree = this.tree;
    if (tree.pending.has(rel)) return;
    tree.pending.add(rel);
    cx.spawn(async (cx) => {
      try {
        const list = await directory(rel ? `${tree.root}/${rel}` : tree.root);
        if (list.length > PER_FOLDER) tree.cut = true;
        tree.entries.set(rel, list.slice(0, PER_FOLDER));
      } catch (e) { tree.error = String(e?.message ?? e); }
      finally { tree.pending.delete(rel); cx.notify(); }
    });
  }

  toggleFolder(rel, cx) {
    const tree = this.tree;
    if (tree.open.has(rel)) { for (const f of [...tree.open]) if (f === rel || f.startsWith(rel + "/")) tree.open.delete(f); }
    else { tree.open.add(rel); if (!tree.entries.has(rel)) this.loadFolder(rel, cx); }
    cx.notify();
  }

  show(target, reply, pinned = false) {
    const key = `${target.id}|${reply.ts}`;
    if (!this.docs.has(key)) this.docs.set(key, { key, kind: "reply", session: target.id, ts: reply.ts, text: reply.text, anns: [], general: "" });
    const d = this.docs.get(key);
    d.name = target.session;
    d.pinned = pinned;
    this.open(d);
  }

  showFile(target, path, text) {
    const key = `${target.id}|file:${path}`;
    let d = this.docs.get(key), lost = [];
    if (!d) this.docs.set(key, d = { key, kind: "file", session: target.id, path, text, anns: [], general: "" });
    else if (d.text !== text) ({ kept: d.anns, lost } = relocate(d.anns, text));
    d.text = text;
    d.name = target.session;
    d.shown = shownPath(path, this.cwd);
    this.open(d);
    this.note = lost.length ? { level: "warn", text: `The file changed: ${lost.length} annotation${lost.length === 1 ? "" : "s"} no longer match and were dropped` } : null;
  }

  // Opens a file of the agent's (or any readable text file) as a doc of this agent.
  openPath(raw, cx) {
    const target = this.target;
    if (!target) return;
    const path = resolvePath(raw, this.cwd, home());
    if (!path) { this.note = { level: "error", text: raw.trim() ? "The agent's folder is unknown: give an absolute path" : "Type a path first" }; cx.notify(); return; }
    this.busy = `reading ${path}…`;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(path);
        if (text === null) throw new Error(`No such file: ${path}`);
        if (text.includes("\u0000")) throw new Error(`Not a text file: ${path}`);
        if (text.length > MAX_FILE) throw new Error(`Too big to annotate here (${Math.round(text.length / 1024)} KB, limit ${MAX_FILE / 1024} KB): ${path}`);
        if (this.target?.address !== target.address) return;
        this.showFile(target, path, text.replace(/\r\n?/g, "\n"));
        this.menu = false;
        this.pathInput.set_value("");
      } catch (e) {
        this.note = { level: "error", text: String(e?.message ?? e).replace(/^Error: /, "") };
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  browse(cx) {
    cx.spawn(async (cx) => {
      try {
        const picked = await pickFiles({ prompt: "Annotate" });
        if (picked?.[0]) this.openPath(picked[0], cx);
      } catch (e) { this.note = { level: "error", text: String(e?.message ?? e) }; cx.notify(); }
    });
  }

  // The file again from disk; annotations follow their quotes.
  reloadFile(cx) {
    const d = this.doc();
    if (d?.kind === "file") this.openPath(d.path, cx);
  }

  select(sel, cx) {
    const d = this.doc();
    if (!sel || !d || this.busy || this.menu) return; // a cleared selection keeps the passage being commented on
    let start = sel.range?.start ?? -1, end = sel.range?.end ?? -1;
    start = Math.max(0, start); end = Math.min(d.text.length, end);
    if (!sel.range || !(end > start)) {
      start = d.text.indexOf(sel.text);
      if (start < 0) { this.note = { level: "warn", text: "This selection doesn't map to the text: select within one block" }; cx.notify(); return; }
      end = start + sel.text.length;
    }
    this.pending = { start, end, quote: d.text.slice(start, end), line: lineLabel(d.text, start, end) };
    this.note = null;
    this.composer.focus();
    cx.notify();
  }

  // Tokens and line offsets of the code doc, kept while its text stays the same.
  codeOf(d) {
    const c = this.codeCache;
    if (c && c.key === d.key && c.text === d.text) return c;
    const text = d.text.replace(/\t/g, "    ");
    const lines = text.split("\n");
    return this.codeCache = { key: d.key, text: d.text, lines, starts: lineStarts(d.text), tokens: tokenize(text, languageOf(d.path)),
      longest: lines.reduce((m, l) => Math.max(m, l.length), 0) };
  }

  // Row geometry of the code view; rows are fixed-height so a pointer position maps to a line.
  codeMetrics(d) {
    const fs = Number(settings().font_size) || 13, size = Math.max(11, fs - 1);
    const row = Math.round(size * 1.55), n = this.codeOf(d).lines.length;
    const char = size * 0.62, gutter = Math.ceil(String(n).length * char) + row + 16;
    return { size, row, char, gutter, zoom: Number(settings().zoom) || 1 };
  }

  // The line under a pointer event on the code view, and whether it is over the gutter.
  pointAt(e, d) {
    const m = this.codeMetrics(d), b = e.bounds;
    const lx = e.local_position?.x ?? (b ? e.position.x - b.x : NaN), ly = e.local_position?.y ?? (b ? e.position.y - b.y : NaN);
    if (!Number.isFinite(lx) || !Number.isFinite(ly) || lx < 0 || ly < 0 || (b && (lx > b.width || ly > b.height))) return null;
    const line = Math.floor((ly / m.zoom + this.codeScroll.offset().y) / m.row);
    return line >= 0 && line < this.codeOf(d).lines.length ? { line, gutter: lx / m.zoom < m.gutter } : null;
  }

  codeMove(e, cx) {
    const d = this.doc();
    if (!isCode(d)) return;
    const p = this.pointAt(e, d);
    if (this.drag && e.pressed_button === "left") {
      if (p && this.lineSel && this.lineSel.b !== p.line) { this.lineSel = { ...this.lineSel, b: p.line }; cx.notify(); }
      return;
    }
    const line = p?.line ?? null;
    if (line !== this.hoverLine) { this.hoverLine = line; cx.notify(); }
  }

  // A press on the gutter starts a line pick: shift extends the last one, dragging spreads it.
  codeDown(e, cx) {
    const d = this.doc();
    if (!isCode(d) || this.pending?.editing) return;
    this.codeFocus.focus();
    const p = this.pointAt(e, d);
    if (!p?.gutter) return;
    this.lineSel = e.modifiers?.shift && this.lineSel ? { a: this.lineSel.a, b: p.line } : { a: p.line, b: p.line };
    this.drag = true;
    cx.notify();
  }

  codeUp(cx) {
    if (!this.drag) return;
    this.drag = false;
    this.commentCode(cx);
  }

  codeWheel(e, cx) {
    const d = this.doc();
    if (!isCode(d) || Math.abs(e.delta.x) <= Math.abs(e.delta.y)) return;
    const m = this.codeMetrics(d), width = (e.bounds?.width ?? 0) / m.zoom;
    const max = Math.max(0, this.codeOf(d).longest * m.char + m.gutter + 24 - width);
    const x = Math.max(0, Math.min(max, this.xOff - e.delta.x / m.zoom));
    if (x !== this.xOff) { this.xOff = x; cx.notify(); }
  }

  // Opens the composer on the picked lines (the "+", ⌘↩ and the bottom button all land here).
  commentCode(cx) {
    const d = this.doc();
    if (!isCode(d) || this.pending?.editing) return;
    if (!this.lineSel) { this.note = { level: "warn", text: "Click + next to a line number first (shift-click or drag for a range)" }; cx.notify(); return; }
    const c = this.codeOf(d), a = Math.min(this.lineSel.a, this.lineSel.b), b = Math.max(this.lineSel.a, this.lineSel.b);
    const start = c.starts[a], end = c.starts[b] + c.lines[b].length;
    this.pending = { start, end, quote: d.text.slice(start, end), line: a === b ? `line ${a + 1}` : `lines ${a + 1}–${b + 1}` };
    this.note = null;
    this.composer.focus();
    cx.notify();
  }

  save(kind, cx) {
    const d = this.doc(), p = this.pending;
    if (!d || !p) return;
    const comment = this.composer.value().trim();
    if (kind === "comment" && !comment) return;
    d.anns.push({ id: p.editing ?? `a${this.nextId++}`, start: p.start, end: p.end, quote: p.quote, line: p.line, kind, comment: kind === "looks_good" ? "" : comment });
    this.pending = null;
    this.composer.set_value("");
    this.persist();
    cx.notify();
  }

  cancel(cx) {
    const d = this.doc(), p = this.pending;
    if (p?.editing && d) d.anns.push(p.original); // editing an annotation took it out of the list
    this.pending = null;
    this.composer.set_value("");
    this.persist();
    cx.notify();
  }

  edit(a, cx) {
    const d = this.doc();
    if (!d || this.pending) return;
    d.anns = d.anns.filter(x => x.id !== a.id);
    this.pending = { start: a.start, end: a.end, quote: a.quote, line: a.line, editing: a.id, original: a };
    this.composer.set_value(a.comment ?? "");
    if (isCode(d)) {
      const c = this.codeOf(d), la = lineAt(c.starts, a.start), lb = lineAt(c.starts, Math.max(a.start, a.end - 1));
      this.lineSel = { a: la, b: lb };
      this.codeScroll.scroll_to_item(la, "center");
    }
    this.composer.focus();
    cx.notify();
  }

  remove(a, cx) {
    const d = this.doc();
    if (!d) return;
    d.anns = d.anns.filter(x => x.id !== a.id);
    this.persist();
    cx.notify();
  }

  // Clipboard → focus the agent → paste, no Enter; the clipboard comes back if nobody changed it.
  paste(address, text, cx) {
    const saved = cx.read_from_clipboard();
    cx.write_to_clipboard(text);
    run("agent.focus", { terminal: address });
    run("terminal.paste");
    cx.spawn(async (cx) => {
      await cx.sleep(800);
      if (saved !== undefined && cx.read_from_clipboard() === text) cx.write_to_clipboard(saved);
    });
  }

  async onlySuggestion(t) {
    try {
      const r = await exec("/usr/bin/env", ["-u", "HC_TERMINAL_ID", "-u", "HC_TERMINAL_SOCKET", "-u", "HC_SCOPE",
        `${await this.binDir}/agent-input`, t, "--core", this.core], { timeout: 8000 });
      const box = r.code === 0 ? JSON.parse(r.stdout) : null;
      return !!(box?.box && box.draft === "" && box.suggestion);
    } catch { return false; }
  }

  // The doc's agent, live now: matched by Claude session when known, else by address.
  recipient(d) {
    const all = live().filter(isClaude);
    const same = all.filter(t => (t.labels?.claude_session ?? t.address) === d.session);
    return same.length === 1 ? same[0].address : null;
  }

  isLatest(d) { return d.kind === "reply" && d.ts === this.replies?.at(-1)?.ts; }

  // One message with every annotation, typed only into an empty input box read right before the send.
  send(how, cx) {
    const d = this.doc();
    if (!d || this.busy || Date.now() < this.holdUntil) return;
    if (!this.drafted(d)) return;
    const t = this.recipient(d);
    if (!t) { this.note = { level: "error", text: "The agent's terminal is not found: nothing sent" }; cx.notify(); return; }
    const text = formatAnnotations(d, this.isLatest(d));
    if (how === "paste") {
      this.paste(t, text, cx);
      this.note = { level: "info", text: "Pasted into the agent's input without Enter; annotations kept here" };
      cx.notify();
      return;
    }
    const offer = (level, msg, force = true) => { this.note = { level, text: msg, actions: [
      ...(force ? [{ label: "send anyway", run: (cx) => this.send("force", cx) }] : []),
      { label: "paste without Enter", run: (cx) => this.send("paste", cx) },
    ] }; };
    const lock = `${this.core}/${t}`, who = `annotate:${Date.now()}`;
    if (!lockTake(lock, who)) { this.note = { level: "warn", text: "Another message to this agent is on its way: try again in a moment" }; cx.notify(); return; }
    this.busy = "checking the agent's input box…";
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["read", t, "--json"]);
        if (r.code !== 0) throw new Error(`hc read ${t}: ${(r.stderr || r.stdout).trim()}`);
        let draft = promptDraft(JSON.parse(r.stdout).text);
        if (draft && how !== "force" && await this.onlySuggestion(t)) draft = "";
        if (draft === null) { offer("warn", "No input box on the agent's screen (a dialog or menu): nothing sent", false); return; }
        if (draft !== "" && how !== "force") {
          offer("warn", `The agent's input box has text: «${draft.length > 80 ? draft.slice(0, 80) + "…" : draft}». Nothing sent`);
          return;
        }
        if (this.recipient(d) !== t) { this.note = { level: "error", text: "The agent changed: nothing sent" }; return; }
        this.busy = "sending…";
        cx.notify();
        let sent;
        try {
          sent = await hc(["send", t, text]);
        } catch (e) {
          // hc() keeps exec's 30 s limit while hc send may wait 60 s for a draft: the text may still land.
          this.holdUntil = Date.now() + UNKNOWN_HOLD_MS;
          this.note = { level: "warn", text: `Unknown whether it arrived (${String(e?.message ?? e)}). Check the agent; annotations kept, Send is off for a minute` };
          cx.spawn(async (cx) => { await cx.sleep(UNKNOWN_HOLD_MS + 500); cx.notify(); });
          return;
        }
        if (sent.code !== 0) { offer("error", `hc send refused: ${(sent.stderr || sent.stdout).trim()}. Nothing sent`); return; }
        const n = d.anns.length;
        this.sent = { key: d.key, anns: d.anns, general: d.general };
        d.anns = [];
        d.general = "";
        if (d.key === this.current) this.general.set_value("");
        this.persist();
        this.note = { level: "ok", text: `Sent to ${d.name ?? "the agent"}: ${n} annotation${n === 1 ? "" : "s"}`, actions: [
          { label: "restore them here", run: (cx) => this.restore(cx) }] };
      } catch (e) {
        this.note = { level: "error", text: String(e?.message ?? e) };
      } finally {
        this.busy = null;
        lockDrop(lock, who);
        cx.notify();
      }
    });
  }

  restore(cx) {
    const s = this.sent, d = s && this.docs.get(s.key);
    if (!d) return;
    d.anns = [...s.anns, ...d.anns];
    if (!clean(d.general).trim()) { d.general = s.general; if (d.key === this.current) this.general.set_value(s.general ?? ""); }
    this.sent = null;
    this.persist();
    cx.notify();
  }

  render(cx) {
    const t = theme();
    if (this.button) return this.renderButton(t);
    if (panelShows()) {
      const next = this.pickTarget();
      if (next?.address !== this.target?.address || next?.id !== this.target?.id) {
        this.target = next;
        this.replies = undefined;
        this.cwd = null;
        this.error = null;
        this.note = null;
        if (next) this.load(cx, false); // load() keeps a draft of this agent on screen
        else this.current = null;
      } else if (next && !this.loading && !this.error && this.replies === undefined) this.load(cx, false);
      const pending = shared("annotate.pending");
      if (pending && Date.now() - pending.at < 5000 && pending.at !== this.pendingAt) {
        this.pendingAt = pending.at;
        setShared("annotate.pending", null);
        this.command(pending.command, cx, true);
      }
    }
    return this.renderPanel(t, cx);
  }

  fitButton(n) {
    const chars = (s) => Math.ceil(s.length * 6.2);
    const px = 4 + 16 + 14 + 5 + chars("Annotate") + (n > 0 ? 5 + 10 + chars(String(n)) : 0);
    const node = find(layout(), "annotate-button");
    if (node && node.size?.px !== px) run("layout.resize", { id: "annotate-button", px });
  }

  renderButton(t) {
    const on = panelShows(), n = shared("annotate.count") ?? 0;
    this.fitButton(n);
    // style "sheet": the shipped tab bar's geometry (sheet-tabs: 28px buttons in the bottom 35px of the row).
    const sheet = props()?.style === "sheet";
    return h_flex().size_full().items_center().pr(4).bg(t.chrome).when(sheet, el => el.pt(11))
      .child(h_flex().id("panel-annotate").h(sheet ? 28 : 26).px(8).gap(5).flex_none().items_center().rounded(sheet ? 7 : 8)
        .text_size(sheet ? 12.5 : 12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => toggleReply())
        .tooltip(["Annotate the agent's reply or a file", shortcut("annotate.toggle")].filter(Boolean).join(" · "))
        .child(svg("mods/annotate/annotate.svg").size(14)).child("Annotate")
        .when(n > 0, el => el.child(div().px(5).h(16).rounded(5).flex().items_center().text_size(10.5).font_semibold()
          .bg(t.hover).text_color(t.muted).child(String(n)))));
  }

  // Textarea and Input draw no frame of their own.
  field(t, element) {
    return div().px(8).py(6).rounded(6).border_1().border_color(t.border).bg(t.background).child(element);
  }

  btn(t, id, label, action, { accent = false, disabled = false, tip = null, icon = null } = {}) {
    return div().id(id).px(7).h(22).flex().items_center().gap(4).rounded(6).text_size(11.5).flex_none()
      .border_1().border_color(accent && !disabled ? t.accent : t.border)
      .text_color(disabled ? t.dim : accent ? t.accent : t.foreground)
      .when(Boolean(tip), el => el.tooltip(tip))
      .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); action(cx); }))
      .when(Boolean(icon), el => el.child(svg(`mods/annotate/${icon}.svg`).size(12).flex_none()))
      .child(label);
  }

  docLabel(d) {
    if (!d) return "";
    if (d.kind === "file") return d.shown ?? d.path;
    return this.isLatest(d) ? `last reply · ${when(d.ts)}` : `reply · ${when(d.ts)}`;
  }

  // The source menu: this agent's recent replies, its drafted files, and a path to open.
  renderMenu(t) {
    const tg = this.target, d = this.doc();
    const heading = (s) => div().px(8).pt(10).pb(3).text_size(10.5).font_semibold().text_color(t.dim).child(s);
    const first = (text) => {
      const lines = clean(text).split("\n").map(l => l.replace(/^[#>*\-\s❗]+/, "").trim()).filter(Boolean);
      return lines[0] ?? "";
    };
    const count = (key) => this.docs.get(key)?.anns.length ?? 0;
    const row = (id, left, main, key, active, onClick) => h_flex().id(id).gap(8).px(8).py(5).items_center().rounded(6).cursor_pointer()
      .bg(active ? t.selected : t.background).hover(s => s.bg(t.hover)).on_click((_e, cx) => onClick(cx))
      .child(div().flex_none().w(96).text_size(11).text_color(t.dim).truncate().child(left))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(main))
      .when(count(key) > 0, el => el.child(div().flex_none().px(5).h(16).rounded(5).flex().items_center().text_size(10.5)
        .bg(t.hover).text_color(t.muted).tooltip("Unsent annotations").child(String(count(key)))));
    const replies = [...(this.replies ?? [])].reverse();
    const files = [...this.docs.values()].filter(x => x.kind === "file" && x.session === tg?.id && (this.drafted(x) || x.key === this.current));
    const tab = (id, label) => div().id(`annotate-tab-${id}`).px(10).py(3).rounded(6).cursor_pointer().text_size(12)
      .bg(this.menuTab === id ? t.selected : t.background).text_color(this.menuTab === id ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.menuTab = id; cx.notify(); }).child(label);
    const menu = v_flex().id("annotate-menu").flex_1().min_h(0).overflow_y_scrollbar().p(6)
      .child(h_flex().px(8).pt(4).pb(2).gap(4).child(tab("replies", "Replies")).child(tab("files", "Files")));
    if (this.menuTab === "replies") return menu
      .when(!replies.length, el => el.child(div().px(8).py(8).text_size(12).text_color(t.dim).child(this.replies === undefined ? "Loading…" : "No replies yet")))
      .children(replies.map((r, i) => {
        const key = `${tg.id}|${r.ts}`;
        return row(`annotate-r-${i}`, i === 0 ? `${when(r.ts)} · last` : when(r.ts), first(r.text), key, key === d?.key,
          (cx) => { this.show(tg, r, i !== 0); this.menu = false; cx.notify(); });
      }));
    return menu
      .child(h_flex().px(8).pt(8).gap(6).items_center()
        .child(div().flex_1().min_w(0).child(this.field(t, Input.new(this.pathInput))))
        .child(this.btn(t, "annotate-open", "open", (cx) => this.openPath(this.pathInput.value(), cx), { accent: true, tip: "Open this path (↩)" }))
        .child(this.btn(t, "annotate-browse", "browse…", (cx) => this.browse(cx), { tip: "Pick a file" })))
      .when(files.length > 0, el => el.child(heading("WITH ANNOTATIONS")).children(files.map((x, i) =>
        row(`annotate-f-${i}`, "file", x.shown ?? x.path, x.key, x.key === d?.key, (cx) => { this.open(x); this.menu = false; cx.notify(); }))))
      .child(heading(this.cwd ? `FOLDER ${this.cwd.split("/").pop().toUpperCase()}` : "FOLDER"))
      .children(this.treeRows("", 0, [], t))
      .when(Boolean(this.tree.error) || (this.tree.root && !this.tree.entries.get("")?.length), el => el.child(div().px(8).py(4).text_size(12).text_color(t.dim)
        .child(this.tree.error ?? (this.tree.pending.has("") ? "Loading files…" : "No files"))))
      .when(!this.cwd, el => el.child(div().px(8).py(4).text_size(12).text_color(t.dim).child("The agent's folder is unknown")))
      .when(this.tree.cut, el => el.child(div().px(8).py(4).text_size(11).text_color(t.dim).child(`Folders list their first ${PER_FOLDER} entries`)));
  }

  treeRows(prefix, depth, out, t) {
    if (depth > 30) return out;
    const drafted = new Set([...this.docs.values()].filter(x => x.kind === "file" && x.session === this.target?.id && this.drafted(x)).map(x => x.path));
    for (const e of this.tree.entries.get(prefix) ?? []) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name, open = this.tree.open.has(rel), abs = `${this.tree.root}/${rel}`;
      out.push(h_flex().id(`annotate-t-${rel}`).h(26).flex_none().pl(8 + depth * 16).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
        .hover(s => s.bg(t.hover)).on_click((_e, cx) => e.dir ? this.toggleFolder(rel, cx) : this.openPath(abs, cx))
        .child(e.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files/${e.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(e.name))
        .when(drafted.has(abs), el => el.child(div().flex_none().size(6).rounded(3).bg(t.accent))));
      if (e.dir && open) {
        if (this.tree.pending.has(rel) && !this.tree.entries.has(rel)) out.push(div().pl(8 + (depth + 1) * 16 + 18).h(22).text_size(11.5).text_color(t.dim).child("Loading…"));
        else this.treeRows(rel, depth + 1, out, t);
      }
    }
    return out;
  }

  renderPanel(t, cx) {
    const d = this.doc(), tg = this.target;
    const action = (id, label, tip, fn) => div().id(id).tooltip(tip).text_size(11.5).px(6).py(2).rounded(6).cursor_pointer().text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => fn(cx)).child(label);
    const source = tg && h_flex().id("annotate-source").flex_1().min_w(0).gap(4).px(6).py(2).rounded(6).items_center().cursor_pointer()
      .text_size(12).text_color(this.menu ? t.foreground : t.dim).bg(this.menu ? t.selected : t.background)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(this.menu ? "Back to the text" : "Pick another reply, or open a file")
      .on_click((_e, cx) => { this.menu = !this.menu; if (this.menu) this.load(cx, false); cx.notify(); })
      .child(div().min_w(0).truncate().child(`${tg.session}${d ? ` · ${this.docLabel(d)}` : ""}`))
      .child(div().flex_none().child(this.menu ? "▴" : "▾"));
    const header = h_flex().id("annotate-header").h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().font_semibold().child("Annotate"))
      .child(source || div().flex_1())
      .when(Boolean(tg) && !this.menu, el => el.child(d?.kind === "file"
        ? action("annotate-reload", "reload", "Read the file again; annotations follow their quotes", (cx) => this.reloadFile(cx))
        : action("annotate-reload", "reload", "Read the agent's replies again and show the newest", (cx) => this.load(cx, !this.drafted(d)))));
    const calm = (title, sub) => v_flex().size_full().min_h(200).items_center().justify_center().gap(8).p(24)
      .child(svg("mods/annotate/annotate.svg").size(28).text_color(t.dim))
      .child(div().text_size(15).font_medium().text_color(t.muted).child(title))
      .child(div().text_size(12).text_color(t.dim).text_center().child(sub));
    const noteView = (note) => v_flex().gap(6)
      .child(div().text_size(12).text_color({ error: t.blocked, warn: t.working, ok: t.done }[note.level] ?? t.muted).child(note.text))
      .when(Boolean(note.actions), el => el.child(h_flex().gap(6).children(note.actions.map((x, i) =>
        this.btn(t, `annotate-note-${i}`, x.label, (cx) => { this.note = null; x.run(cx); }, { disabled: Boolean(this.busy) })))));
    const shell = (...kids) => v_flex().id(PANEL).size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .rounded(10).bg(t.background).border_1().border_color(t.border).child(header).children(kids);
    if (!this.core) return shell(calm("Unknown window", appHome()));
    if (!tg) return shell(calm("No Claude agent in this tab", "Focus a tab with a Claude Code agent to annotate its replies or files."));
    if (this.menu && this.menuTab === "files") this.ensureTree(cx);
    if (this.menu) return shell(this.renderMenu(t),
      ...(this.note || this.busy ? [v_flex().flex_none().gap(6).p(10).border_t(1).border_color(t.border)
        .when(Boolean(this.busy), el => el.child(div().text_size(12).text_color(t.dim).child(this.busy)))
        .when(Boolean(this.note), el => el.child(noteView(this.note)))] : []));
    if (this.error) return shell(div().p(14).text_size(12).text_color(t.blocked).child(this.error));
    if (!d) return shell(this.loading || this.replies === undefined ? div().p(14).text_size(12).text_color(t.dim).child("Loading…")
      : calm("No reply yet", "This agent hasn't answered anything in this session. Open a file from the menu above."));

    let view;
    if (isCode(d)) {
      const c = this.codeOf(d), m = this.codeMetrics(d), mono = settings().font_family ?? "JetBrains Mono";
      const colors = { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, plain: t.foreground };
      const marked = new Set();
      for (const a of d.anns) for (let l = lineAt(c.starts, a.start), e = lineAt(c.starts, Math.max(a.start, a.end - 1)); l <= e; l++) marked.add(l);
      const sel = this.pending && !this.pending.editing ? [lineAt(c.starts, this.pending.start), lineAt(c.starts, Math.max(this.pending.start, this.pending.end - 1))]
        : this.lineSel ? [Math.min(this.lineSel.a, this.lineSel.b), Math.max(this.lineSel.a, this.lineSel.b)] : null;
      const plusOn = (i) => !this.pending && !this.drag && this.hoverLine === i;
      // Rows are built without handlers (a virtual list forbids them): the container maps pointer → line.
      const row = (i) => h_flex().id(`annotate-l-${i}`).h(m.row).w_full().flex_none().items_center().overflow_hidden().whitespace_nowrap()
        .bg(sel && i >= sel[0] && i <= sel[1] ? PENDING : marked.has(i) ? MARK : "#00000000")
        .child(h_flex().flex_none().w(m.gutter).h_full().pr(10).gap(6).items_center().justify_end()
          .child(plusOn(i)
            ? div().size(m.row - 4).flex_none().rounded(5).bg("#2F6FEB").text_color("#FFFFFF").font_semibold().flex().items_center().justify_center().child("+")
            : div().size(m.row - 4).flex_none())
          .child(div().text_color(sel && i >= sel[0] && i <= sel[1] ? t.foreground : t.dim).child(String(i + 1))))
        .child(div().flex_1().min_w(0).h_full().overflow_hidden()
          .child(h_flex().h_full().items_center().relative().left(-this.xOff).children((c.tokens[i] ?? []).map(([piece, kind]) =>
            div().flex_none().text_color(colors[kind] ?? t.foreground).child(piece)))));
      const listId = `annotate-code-${d.key.replace(/[^A-Za-z0-9]/g, "-")}`;
      view = div().id("annotate-code").relative().flex_1().min_h(0).font_family(mono).text_size(m.size)
        .track_focus(this.codeFocus)
        .on_mouse_move((e, cx) => this.codeMove(e, cx))
        .on_mouse_down("left", (e, cx) => this.codeDown(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.codeUp(cx))
        .on_hover((on, cx) => { if (!on && this.hoverLine !== null) { this.hoverLine = null; cx.notify(); } })
        .on_scroll_wheel((e, cx) => this.codeWheel(e, cx))
        .on_key_down((e, cx) => { if (e.keystroke === "cmd-enter") { cx.stop_propagation(); this.commentCode(cx); } })
        .child(uniform_list(listId, c.lines.length, (i) => String(i), (range) => {
          const out = [];
          for (let i = range.start; i < range.end; i++) out.push(row(i));
          return out;
        }).track_scroll(this.codeScroll).size_full())
        .child(Scrollbar.vertical(listId).absolute().inset_0());
    } else {
      view = TextView.markdown(`annotate-md-${d.key.replace(/[^A-Za-z0-9]/g, "-")}`, d.text).selectable(true)
        .on_selection_change((sel, cx) => this.select(sel, cx));
      for (const a of d.anns) view = view.highlight_range(a.start, a.end, MARK);
      if (this.pending) view = view.highlight_range(this.pending.start, this.pending.end, PENDING);
      view = v_flex().id("annotate-doc").flex_1().min_h(0).overflow_y_scrollbar().px(14).py(10).child(view);
    }

    const newer = this.latestTs && d.kind === "reply" && h_flex().flex_none().px(14).py(6).gap(8).items_center().border_b(1).border_color(t.border)
      .text_size(12).text_color(t.working)
      .child(div().flex_1().min_w(0).child(`A newer reply came at ${when(this.latestTs)}; your annotations stay with this one until sent`))
      .child(this.btn(t, "annotate-newer", "show it", (cx) => {
        const r = this.replies?.at(-1);
        if (r && tg) { this.show(tg, r); cx.notify(); }
      }, { tip: "Open the newest reply; this reply's annotations stay saved" }));

    const quoteText = (s, n) => { const q = clean(s).trim().replace(/\s+/g, " "); return q.length > n ? q.slice(0, n) + "…" : q; };
    const composer = this.pending && v_flex().gap(6).p(8).rounded(8).bg(t.raised)
      .child(h_flex().gap(6).text_size(11).text_color(t.dim).child(this.pending.line).child(div().flex_1().min_w(0).truncate().child(`“${quoteText(this.pending.quote, 140)}”`)))
      .child(this.field(t, Textarea.new(this.composer)))
      .child(h_flex().gap(6)
        .child(this.btn(t, "annotate-save", "comment", (cx) => this.save("comment", cx), { accent: true, icon: "comment", tip: "Save the comment on this passage (⌘↩)" }))
        .child(this.btn(t, "annotate-good", "looks good", (cx) => this.save("looks_good", cx), { icon: "check", tip: "Mark this passage as fine, no comment" }))
        .child(this.btn(t, "annotate-delete", "delete", (cx) => this.save("delete", cx), { icon: "trash", tip: "Ask the agent to remove this passage; the comment, if any, goes along" }))
        .child(div().flex_1())
        .child(this.btn(t, "annotate-cancel", "cancel", (cx) => this.cancel(cx))));

    const list = [...d.anns].sort((x, y) => x.start - y.start).map((a, i) => h_flex().id(`ann-${a.id}`).gap(8).px(6).py(4).items_start().rounded(6)
      .cursor_pointer().hover(s => s.bg(t.hover)).tooltip("Click to edit")
      .on_click((_e, cx) => this.edit(a, cx))
      .child(div().flex_none().w(18).text_size(11).text_color(t.dim).child(`${i + 1}.`))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(11).text_color(t.dim).child(`${a.line} · “${quoteText(a.quote, 90)}”`))
        .child(div().text_size(12).text_color(a.kind === "looks_good" ? t.done : a.kind === "delete" ? t.blocked : t.foreground)
          .child(a.kind === "looks_good" ? "looks good" : a.kind === "delete" ? `delete${a.comment ? ` · ${quoteText(a.comment, 280)}` : ""}` : quoteText(a.comment, 300))))
      .child(div().id(`ann-x-${a.id}`).flex_none().px(4).text_size(12).text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.blocked))
        .tooltip("Remove this annotation").on_click((_e, cx) => { cx.stop_propagation(); this.remove(a, cx); }).child("×")));

    const n = d.anns.length, hasGeneral = Boolean(clean(this.general.value()).trim());
    const target = this.recipient(d), locked = target && lockHeld(`${this.core}/${target}`);
    const holding = Date.now() < this.holdUntil;
    const canSend = (n > 0 || hasGeneral) && target && !this.busy && !locked && !holding && !this.pending;
    const why = !target ? "The agent's terminal is not found" : this.pending ? "Save or cancel the comment first"
      : !(n > 0 || hasGeneral) ? "Select text to add an annotation" : locked ? "Another message to this agent is on its way" : holding ? "Wait: the last send may still arrive" : null;
    const footer = v_flex().flex_none().gap(8).p(10).border_t(1).border_color(t.border)
      .when(Boolean(composer), el => el.child(composer))
      .when(n > 0, el => el.child(v_flex().id("annotate-list").max_h(200).overflow_y_scrollbar().children(list)))
      .when(!this.pending && n === 0 && !isCode(d), el => el.child(div().text_size(11.5).text_color(t.dim).child("Select a passage to comment on it")))
      .when(!this.pending && isCode(d), el => el.child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child("Click + by a line number; shift-click or drag for a range"))
        .child(this.btn(t, "annotate-code-comment", "comment lines", (cx) => this.commentCode(cx),
          { icon: "comment", tip: "Comment on the picked lines (⌘↩)" }))))
      .child(this.field(t, Textarea.new(this.general)))
      .when(Boolean(this.busy), el => el.child(div().text_size(12).text_color(t.dim).child(this.busy)))
      .when(Boolean(this.note), el => el.child(noteView(this.note)))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(n ? `${n} annotation${n === 1 ? "" : "s"}` : ""))
        .child(this.btn(t, "annotate-send", "Send", (cx) => this.send("send", cx),
          { accent: true, disabled: !canSend, tip: why ?? `Send ${n} annotation${n === 1 ? "" : "s"} to ${tg.session} as one message` })));

    return shell(
      ...(newer ? [newer] : []),
      view,
      footer,
    );
  }
}
