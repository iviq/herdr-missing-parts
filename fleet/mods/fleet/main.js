// Agents grouped by space in a fixed order (order.json): the front tab's space first, lead tabs first in each.
// radar: herdr-radar (hhdebb/herdr-radar 1.4.8) states ported in.
// Per window, never overwritten: mods/fleet/order.json, identity.json in the window folder.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, readTextFile, appHome, setBadge, setWindowTitle, exec, hc, checking } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

// Codex reports no status to Herdr, so agents() misses it: its panes join the list with a
// status read off its title (a spinner while working, a blinking "[ ! ]" / "[ . ]" when it needs you).
const isCodex = (p) => /codex/i.test(p.program?.key ?? "") || /codex/i.test(p.program?.name ?? "");
function codexStatus(title) {
  if (/^\[ [!.] \]/.test(title ?? "")) return "blocked";
  if (/^[⠀-⣿✦⏳]/u.test(title ?? "")) return "working";
  return "idle";
}
function codexRows(list, all) {
  const known = new Set(list.map((a) => a.address));
  const where = new Map();
  for (const s of spaces()) s.tabs.forEach((tab, i) => where.set(tab.id, { s, tab, i }));
  const byAddr = new Map(all.map((t) => [t.address, t]));
  return panes()
    .filter((p) => p.terminal && !p.status && !known.has(p.terminal) && where.has(p.tab) && isCodex(p))
    .map((p) => {
      const { s, tab, i } = where.get(p.tab);
      return {
        address: p.terminal, pane: p.pane, space: s.id, space_name: s.name, tab: tab.id, tab_index: i,
        tab_name: tab.name, status: codexStatus(p.title), app: "codex", program: p.program, title: p.title,
        pane_name: p.name, seq: 0, pinned: Boolean(byAddr.get(p.terminal)?.labels?.["herdr.pinned"]), focused: p.focused,
      };
    });
}

// radar: herdr-radar's sidebar states, ported from its lib/frame.js. Thresholds are the author's
// (~/.config/herdr/plugins/config/hhdebb.herdr-radar/config.toml): plain idle for 50 min,
// amber 50-60 min, then the whole row fades.
const FRESH_MS = 50 * 60000, STALE_MS = 60 * 60000;
// An idle report must last this long to end a turn: detection can flap to idle mid-turn.
const GRACE_MS = 2500;
// Vendor hues from herdr-radar's lib/palette.js; green and red stay reserved for done and blocked.
const VENDOR = { claude: "#d97757", gemini: "#4285f4", kimi: "#1783ff", deepseek: "#4d6bfe", qwen: "#615ced", kiro: "#9046ff", cline: "#586876", kilo: "#9a9808", kimchi: "#ff521d", muse: "#0082fb", crush: "#ff388b" };
const vendorOf = (a) => VENDOR[a?.program?.key] ?? null;
// The radar display state folded back onto Herdr's four, for ranks and section headers.
// A background job means the turn isn't really over: it ranks as working.
const base = (d) => (d.startsWith("idle") ? "idle" : d === "background" ? "working" : d);

// radar: background.js. Claude runs each Bash command in its own shell, a direct child of
// `claude` with no tty, sourcing a shell snapshot (MCP servers sit on the pane's tty; Claude's
// git watchdog `sh -c exec 3<&0 …`, hooks and the status line source none). Such a shell
// under an idle/done Claude is a run_in_background job. One `ps` covers every pane; it is
// fast (2 s) only around a turn end and while a job lives, else every 30 s.
const BG_POLL_MS = 2000, BG_IDLE_POLL_MS = 30000, BG_SETTLE_MS = 10000;
// Hooks and the status line run in the same kind of shell for a moment.
const BG_MIN_AGE_S = 3;
// A blue from ps counts only while the last good poll is this fresh; a poll stuck this long is dropped.
const BG_STALE_MS = 15000, BG_STUCK_MS = 20000;
const SHELLS = new Set(["zsh", "bash", "sh", "dash", "fish", "ksh"]);
// Palette's background blue, per appearance (lib/palette.js).
const BG_BLUE = { light: "#1f86c4", dark: "#5fb8ec" };
// Dark chrome reads its relative luminance under 0.5.
function bgBlue(t) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(t.chrome ?? "");
  const dark = m ? (0.2126 * parseInt(m[1], 16) + 0.7152 * parseInt(m[2], 16) + 0.0722 * parseInt(m[3], 16)) / 255 < 0.5 : false;
  return BG_BLUE[dark ? "dark" : "light"];
}
// Done is green, as in herdr-radar: stock themes (graphite) make `done` blue, next to the background blue.
const doneInk = (t) => t.ansi2 ?? t.done;
const isClaude = (a) => a.app === "claude-code" || a.program?.key === "claude";
// Claude Code itself reports a finished turn with a background job as working, "1 shell still running";
// while it really works, the message is the current tool's description.
const SHELLS_RUNNING = /^\d+ shells? still running$/;
function etimeSeconds(etime) {
  const [clock, days] = etime.split("-").reverse();
  const parts = clock.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return (Number(days ?? 0) * 24 + parts[0]) * 3600 + parts[1] * 60 + parts[2];
}
function parsePs(text) {
  const procs = new Map();
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const args = m[5].trim(), comm = args.split(/\s/, 1)[0];
    procs.set(Number(m[1]), { ppid: Number(m[2]), tty: m[3], age: etimeSeconds(m[4]), path: comm, args, comm: comm.slice(comm.lastIndexOf("/") + 1).replace(/^-/, "") });
  }
  return procs;
}
// After an update Claude runs as …/claude/versions/<semver>, so comm is the version, not "claude".
const isClaudeProc = (p) => !!p && (p.comm === "claude" || (/^\d+\.\d+\.\d+$/.test(p.comm) && p.path.includes("/claude/versions/")));
// The root pids that have a background shell job somewhere below them.
function busyRoots(procs, roots) {
  const busy = new Set();
  for (const p of procs.values()) {
    if (!p.tty.startsWith("?") || !SHELLS.has(p.comm) || p.age < BG_MIN_AGE_S || !p.args.includes("/shell-snapshots/snapshot-")) continue;
    if (!isClaudeProc(procs.get(p.ppid))) continue;
    let pid = p.ppid;
    for (let depth = 0; pid > 1 && depth < 16; depth += 1) {
      if (roots.has(pid)) { busy.add(pid); break; }
      pid = procs.get(pid)?.ppid ?? 0;
    }
  }
  return busy;
}
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("fleet.sort")) ?? SORTS[1];

// leads: tab names first in their space ("pm " with a trailing space is a prefix);
// front: the tab whose space comes first, by default the first exact name in leads.
const ORDER_DEFAULT = { spaces: [], leads: [] };
const frontOf = (order) => order.front ?? order.leads.find((l) => !l.endsWith(" ")) ?? null;
const isLead = (name, leads) => leads.some((l) => (l.endsWith(" ") ? name.startsWith(l) : name === l));

// Space rank: the space holding the front tab, then order.json's list, then Herdr's order.
// Within a space: leads, then tab position, then terminal number. Nothing here may read
// time or status: an agent keeps the place it got when it was created.
const termNo = (a) => Number(/(\d+)$/.exec(a.address)?.[1] ?? Infinity);
function fleetSort(list, order) {
  const spaceIdx = new Map(spaces().map((s, i) => [s.id, i]));
  const front = frontOf(order);
  const frontSpaces = new Set(front ? list.filter((a) => a.tab_name === front).map((a) => a.space) : []);
  const spaceRank = (a) => {
    if (frontSpaces.has(a.space)) return -1;
    const i = order.spaces.indexOf(a.space_name);
    return i >= 0 ? i : 1000 + (spaceIdx.get(a.space) ?? 999);
  };
  return [...list].sort((x, y) =>
    spaceRank(x) - spaceRank(y)
    || Number(isLead(y.tab_name, order.leads)) - Number(isLead(x.tab_name, order.leads))
    || x.tab_index - y.tab_index
    || termNo(x) - termNo(y)
    || (x.address < y.address ? -1 : x.address > y.address ? 1 : 0));
}
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// asks:begin helpers
// A row agent's own open asks to the person (mod asks publishes shared "asks.counts") in blue, then its
// current decisions ("decisions.counts") in grey; a click shows that agent with the matching panel.
// Same rule as bin/ask: the `session` label, else the tab part of `where`; "" counts as missing.
function askSessionOf(x) {
  const l = x?.labels ?? {};
  if (l.session) return l.session;
  const w = l.where ?? "", at = w.lastIndexOf(" / ");
  return at >= 0 ? w.slice(at + 3) || null : null;
}

function askBadge(t, a, n, view = "asks") {
  const tone = view === "asks" ? t.accent : t.muted; // t.muted carries alpha: grey gets t.hover behind it
  return h_flex().id(`${view}-${a.address}`).flex_none().px(5).h(16).gap(3).rounded(5).items_center()
    .bg(view === "asks" ? tone + "26" : t.hover).text_size(10.5).font_semibold().text_color(tone)
    .tooltip(view === "asks" ? `Open asks to you: ${n}` : `Decisions made without you: ${n}`)
    .on_click((_e, cx) => {
      cx.stop_propagation();
      run("pane.focus", { pane: a.pane });
      run("layout.select", { stack: "panel-body", child: view });
      run("layout.show", { id: "panel" });
    })
    .child(svg(`mods/asks/${view}.svg`).size(11)).child(String(n));
}

// The order the Agents pane shows, top to bottom (the pinned group first, then space groups;
// each row followed by its sub-agents), for the Asks panel as shared "asks.order".
function askOrder(pinned, rest, all, kids) {
  const byAddr = new Map(all.map((x) => [x.address, x]));
  const rows = [...pinned, ...rest].flatMap((a) => [a, ...kids(a)]);
  const next = {
    spaces: [...new Set(rows.map((a) => a.space_name).filter((s) => s !== undefined).map((s) => s || ""))],
    sessions: [...new Set(rows.map((a) => askSessionOf(byAddr.get(a.address) ?? a)).filter(Boolean))],
  };
  if (JSON.stringify(shared("asks.order")) !== JSON.stringify(next)) setShared("asks.order", next);
}

// asks:end helpers
export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    this.order = ORDER_DEFAULT;
    // Tells parallel Herdr windows apart (shared Dock icon): identity.json → {"badge","title"}.
    cx.spawn(async () => {
      try {
        const id = JSON.parse((await readTextFile(`${appHome()}/identity.json`)) ?? "null");
        if (id?.badge) setBadge(id.badge);
        if (id?.title) setWindowTitle(id.title);
      } catch (e) { console.error("fleet: bad identity.json", e); }
    });
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(`${appHome()}/mods/fleet/order.json`);
        if (raw !== null) this.order = { ...ORDER_DEFAULT, ...JSON.parse(raw) };
      } catch (e) { console.error("fleet: bad order.json", e); }
      cx.notify();
    });
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    // radar: per agent the last time it worked, a held done tick, a held question
    // (true when asked mid-work; false for a startup prompt, which idle clears).
    try { this.radar = JSON.parse(localStorage.getItem("radar") ?? "{}"); } catch { this.radar = {}; }
    for (const k of ["work", "done", "blocked"]) if (!this.radar[k] || typeof this.radar[k] !== "object") this.radar[k] = {};
    this.prev = new Map();
    this.idleFrom = new Map();
    this.savedAt = 0;
    this.display = new Map();
    cx.timer.every(30000, (cx) => cx.notify());
    // radar: background jobs. bgPanes: address -> claude row from the last render.
    this.bgBusy = new Set();
    this.bgPanes = new Map();
    this.bgRoots = new Map();
    this.bgAt = -Infinity;
    this.bgOkAt = 0;
    this.bgPolling = 0;
    if (!checking()) cx.timer.every(BG_POLL_MS, (cx) => {
      const now = Date.now();
      if (this.bgPolling && now - this.bgPolling < BG_STUCK_MS) return;
      const started = this.bgPolling = now;
      cx.spawn(async (cx) => {
        let changed = false;
        try { changed = await this.pollBackground(now); } catch (e) { console.error("fleet: background poll", e); }
        if (this.bgPolling !== started) return;
        this.bgPolling = 0;
        // Without a good poll the ps blues go stale on their own.
        if (changed || (this.bgBusy.size && Date.now() - this.bgOkAt > BG_STALE_MS)) cx.notify();
      });
    });
  }

  // True when the set of agents with a background job changed.
  async pollBackground(now) {
    const rows = [...this.bgPanes.values()];
    const urgent = rows.some((a) => a.status !== "working" && now - (this.radar.work[a.address] ?? 0) < BG_SETTLE_MS);
    const every = urgent || this.bgBusy.size > 0 ? BG_POLL_MS : BG_IDLE_POLL_MS;
    if (now - this.bgAt < every - 100) return false;
    this.bgAt = now;
    const before = [...this.bgBusy].sort().join();
    if (rows.length === 0) {
      this.bgBusy.clear();
      this.bgOkAt = now;
      return before !== "";
    }
    const r = await exec("ps", ["-axwwo", "pid=,ppid=,tty=,etime=,args="], { timeout: 4000 });
    if (r.code !== 0) { this.bgBusy.clear(); return before !== ""; }
    const procs = parsePs(r.stdout);
    for (const [addr, pid] of this.bgRoots) if (!this.bgPanes.has(addr) || !procs.has(pid)) this.bgRoots.delete(addr);
    // The shell pid behind a terminal: once per terminal, kept while that shell lives.
    for (const a of rows) {
      if (this.bgRoots.has(a.address)) continue;
      const got = await hc(["get", a.address, "--json"]).catch(() => null);
      try {
        const pid = JSON.parse(got?.stdout ?? "null")?.pid;
        if (typeof pid === "number") this.bgRoots.set(a.address, pid);
      } catch {}
    }
    const busy = busyRoots(procs, new Set(this.bgRoots.values()));
    this.bgBusy = new Set(rows.filter((a) => busy.has(this.bgRoots.get(a.address))).map((a) => a.address));
    this.bgOkAt = Date.now();
    return [...this.bgBusy].sort().join() !== before;
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[base(this.display.get(a.address) ?? a.status)] ?? 0;
  }

  // When the agent last worked; an agent first seen idle falls back to when it went idle.
  workAt(a) {
    const at = this.radar.work[a.address];
    if (typeof at === "number") return at;
    return this.changed[a.address]?.s === "idle" ? this.changed[a.address].at : null;
  }

  // radar: what the row shows. working, blocked (held until the agent works again), done
  // (held until the pane is focused), idle_fresh / idle_warm / idle_stale by time since
  // the last turn, or Herdr's word for anything else.
  radarState(a, now, cx) {
    const r = this.radar, k = a.address;
    const bgReported = a.status === "working" && this.bgReported?.has(k);
    const s = bgReported ? "idle" : a.status;
    let dirty = false;
    if (s === "working") {
      if (now - (r.work[k] ?? 0) > 30000) dirty = true;
      r.work[k] = now;
    }
    const prev = this.prev.get(k);
    let st = s;
    if ((s === "idle" || s === "done") && prev === "working") {
      if (!this.idleFrom.has(k)) this.idleFrom.set(k, now);
      const left = GRACE_MS - (now - this.idleFrom.get(k));
      if (left > 0) {
        st = "working";
        cx?.timer.after(left + 50, (cx) => cx.notify());
      }
    } else this.idleFrom.delete(k);
    if (prev === "working" && (st === "idle" || st === "done") && !r.done[k]) { r.done[k] = true; dirty = true; }
    if (s === "done" && !r.done[k] && !a.focused) { r.done[k] = true; dirty = true; }
    this.prev.set(k, st);
    if (st === "blocked") {
      if (!(k in r.blocked)) { r.blocked[k] = typeof r.work[k] === "number"; dirty = true; }
    } else if (k in r.blocked && (st === "working" || r.blocked[k] === false)) { delete r.blocked[k]; dirty = true; }
    if (a.focused && r.done[k]) { delete r.done[k]; dirty = true; }
    let d;
    if (st === "working") {
      if (r.done[k] || k in r.blocked) { delete r.done[k]; delete r.blocked[k]; dirty = true; }
      d = "working";
    } else if (k in r.blocked) {
      if (r.done[k]) { delete r.done[k]; dirty = true; }
      d = "blocked";
    } else if ((st === "idle" || st === "done") && (bgReported || (this.bgBusy?.has(k) && now - this.bgOkAt < BG_STALE_MS))) {
      // The done tick stays held underneath: green is for when the job is over too.
      d = "background";
    } else if (r.done[k]) d = "done";
    else if (st !== "idle") d = st;
    else {
      const at = this.workAt(a);
      if (typeof at !== "number") d = "idle";
      else d = now - at <= FRESH_MS ? "idle_fresh" : now - at >= STALE_MS ? "idle_stale" : "idle_warm";
    }
    if (dirty) this.dirtyRadar = true;
    return d;
  }

  saveRadar(list, now) {
    if (!this.dirtyRadar) return;
    this.dirtyRadar = false;
    const live = new Set(list.map((a) => a.address));
    for (const k of Object.keys(this.radar.work)) if (!live.has(k) && now - this.radar.work[k] > 30 * 86400000) delete this.radar.work[k];
    for (const f of ["done", "blocked"]) for (const k of Object.keys(this.radar[f])) if (!live.has(k)) delete this.radar[f][k];
    localStorage.setItem("radar", JSON.stringify(this.radar));
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("fleet.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    // radar: a turn that left a background job: the spinner, blue and slow.
    if (a.status === "background") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(bgBlue(t)).spin(2400);
    // radar: the question pulses until the agent works again.
    const pulse = (el) => (a.held ? el.loop("opacity", { from: 0.45, to: 1, period: 1400 }) : el);
    if (a.status === "blocked" && compact) return pulse(div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("?"));
    if (a.status === "blocked") return pulse(div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you"));
    // radar: done is a tick, held until the pane is focused.
    if (a.status === "done" && a.held) return svg("mods/workspace-chrome/check.svg").size(13).flex_none().text_color(doneInk(t));
    // Idle: a ring, its colour by how long ago the last turn was; done (a sub-agent's): a dot.
    const ring = { idle_warm: t.working, idle_stale: t.dim, unknown: t.unknown }[a.status] ?? t.idle ?? t.dim;
    if ((a.status ?? "").startsWith("idle") || a.status === "unknown") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(ring);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    const all = terminals();
    let list = agents();
    list = [...list, ...codexRows(list, all)];
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    this.bgReported = new Set(all.filter((t) => t.report?.state === "working" && SHELLS_RUNNING.test(t.report?.msg ?? "")).map((t) => t.address));
    this.bgPanes = new Map(list.filter((a) => isClaude(a) && !a.address.includes("/")).map((a) => [a.address, a]));
    this.display = new Map(list.map((a) => [a.address, this.radarState(a, now, cx)]));
    this.saveRadar(list, now);
    const disp = (a) => this.display.get(a.address) ?? a.status;
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (!byPriority) list = fleetSort(list, this.order);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    // asks:begin counts
    const askCounts = shared("asks.counts")?.by ?? {};
    const askDecisions = shared("decisions.counts")?.by ?? {};
    const askSession = new Map(all.map((x) => [x.address, askSessionOf(x)]));
    // asks:end counts
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const d = disp(a);
      const mark = { ...a, status: d, held: true };
      // radar: the logo wears the vendor's hue; the title says the state.
      const pic = icon(a.program, 16, vendorOf(a) ?? t.foreground);
      const ink = { working: vendorOf(a) ?? t.foreground, background: bgBlue(t), blocked: t.blocked, done: doneInk(t), idle_fresh: t.foreground, idle_warm: t.working, idle_stale: t.dim, idle: t.muted, unknown: t.unknown }[d] ?? t.foreground;
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .when(d === "idle_stale", (el) => el.opacity(0.5))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, mark, true)));
      }
      const when = this.since(a);
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(ink).when(d === "idle_warm", (el) => el.font_semibold()).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        // asks:begin badge
        .when((askCounts[askSession.get(a.address)] ?? 0) > 0, (el) => el.child(askBadge(t, a, askCounts[askSession.get(a.address)])))
        .when((askDecisions[askSession.get(a.address)] ?? 0) > 0, (el) => el.child(askBadge(t, a, askDecisions[askSession.get(a.address)], "decisions")))
        // asks:end badge
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .when(d === "idle_stale" && !a.focused, (el) => el.opacity(0.5))
        .child(this.status(t, mark, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // asks:begin order
    if (!byPriority) askOrder(pinned, rest, all, (a) => this.tree(all, a.address).map((s) => s.t));
    // asks:end order
    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[base(disp(a))] ?? 0) > (RANK[m] ?? 0) ? base(disp(a)) : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top, held: true }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "fleet", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
