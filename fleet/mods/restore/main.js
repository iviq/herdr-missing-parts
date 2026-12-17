// Bottom-bar block: saves this window's agents every 5 minutes (restore.py snapshot) and, when the core comes
// back empty after a reboot, offers to bring them back, each in its own folder and Claude session.
// props.bar: draw the stock bar (chrome fill, top border) like workspace-status; without it the row behind shows.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, appHome, checking, props, exec, agents, nextCommand, notify } from "herdr";
import { product } from "./product.js";

const EVERY_MS = 5 * 60000;
const FIRST_MS = 5000;
// no offer before this: a launcher may be restoring right after the window starts
const OFFER_AFTER_MS = 30000;
const STALE_S = 20 * 60; // four missed runs: the script hangs or python3 is gone

function coreOf(dir) {
  const base = (dir ?? "").replace(/\/+$/, "").split("/").pop();
  if (base === "herdr-app") return "default";
  return base.startsWith("herdr-app-") ? base.slice("herdr-app-".length) : null;
}

function ago(s) {
  if (!Number.isFinite(s)) return "never";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return s < 172800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
}

// Fresh is green, as in fleet: stock themes (graphite) make `done` blue.
const okInk = (t) => t.ansi2 ?? t.done;
const plural = (n) => `${n} ${n === 1 ? "agent" : "agents"}`;

export default class Restore extends View {
  init(_props, cx) {
    this.status = null; // the last `restore.py snapshot` line: {at, result, agents, saved_at, saved_agents, error}
    this.busy = null; // "restore" while one runs
    this.offered = false;
    this.started = Date.now();
    this.core = coreOf(appHome());
    this.script = `${appHome()}/mods/restore/restore.py`;
    if (checking()) return;
    cx.spawn(async (cx) => {
      const p = await product();
      if (p.core) this.core = p.core;
      this.ask = p.bin ? `${p.bin}/ask` : null;
      if (!this.core) return;
      cx.timer.after(FIRST_MS, (cx) => cx.spawn((cx) => this.snapshot(cx)));
      cx.timer.after(OFFER_AFTER_MS + 1000, (cx) => cx.spawn((cx) => this.snapshot(cx)));
      cx.timer.every(EVERY_MS, (cx) => cx.spawn((cx) => this.snapshot(cx)));
      for (;;) {
        const c = await nextCommand();
        if (c === "restore") cx.spawn((cx) => this.restore(cx));
        else if (c === "snapshot") cx.spawn((cx) => this.snapshot(cx));
      }
    });
  }

  async py(args, timeout) {
    // a terminal's variables would point hc at another core
    const r = await exec("/usr/bin/env", ["-u", "HC_TERMINAL_ID", "-u", "HC_TERMINAL_SOCKET", "-u", "HC_SCOPE", "-u", "HERDR_APP_HOME",
      "python3", this.script, ...args, "--core", this.core, "--window", appHome()], { timeout });
    const last = r.stdout.trim().split("\n").at(-1) ?? "";
    try { return JSON.parse(last); }
    catch { throw new Error((r.stderr || r.stdout).trim().split("\n").at(-1) || `restore.py exited ${r.code}`); }
  }

  restorable() {
    const s = this.status;
    return !this.busy && Date.now() - this.started > OFFER_AFTER_MS && s?.result === "empty" && s.saved_agents > 0 && agents().length === 0;
  }

  async snapshot(cx) {
    if (this.busy) return;
    try { this.status = await this.py(["snapshot"], 60000); }
    catch (e) { this.status = { ...(this.status ?? {}), at: Date.now() / 1000, result: "down", error: String(e.message ?? e) }; }
    if (this.restorable() && !this.offered) {
      this.offered = true;
      notify({ title: `Restore ${plural(this.status.saved_agents)}?`, level: "info", timeout: 30000,
        body: `Saved ${ago(Date.now() / 1000 - this.status.saved_at)}, not running now: a reboot or a crash. Click to bring each back in its own folder and session.`,
        action: { name: "restore.restore" } });
    }
    cx.notify();
  }

  async restore(cx) {
    if (this.busy) return;
    this.busy = "restore";
    cx.notify();
    let r;
    try {
      r = await this.py(["apply", ...(this.ask ? ["--ask", this.ask] : [])], 300000);
    } catch (e) { r = { error: String(e.message ?? e) }; }
    this.busy = null;
    if (r.error) notify({ title: "Restore failed", body: r.error, level: "error" });
    else notify({ title: `Restored ${plural(r.restored)}`, level: r.failed ? "warning" : "success",
      body: [r.failed && `${r.failed} could not be restored (folder gone or Herdr refused)`, r.skipped && `${r.skipped} already running`]
        .filter(Boolean).join("; ") || undefined });
    // a restored agent reports itself to the core only once Claude is up
    cx.timer.after(20000, (cx) => cx.spawn((cx) => this.snapshot(cx)));
  }

  render() {
    const t = theme();
    const bar = h_flex().id("restore").size_full().px(14).gap(6).items_center().justify_end().text_size(11.8).text_color(t.muted)
      .when(props()?.bar === true, (el) => el.bg(t.chrome).border_t(1).border_color(t.border));
    const s = this.status;
    if (!s) return bar;
    const now = Date.now() / 1000;
    const savedAgo = s.saved_at ? now - s.saved_at : Infinity;
    if (this.busy) return bar.child(`restoring ${plural(s.saved_agents)}…`);
    if (this.restorable()) {
      return bar.tooltip(`Saved ${new Date(s.saved_at * 1000).toLocaleString()}: each comes back in its own folder with claude --resume`)
        .child(div().id("restore-button").px(8).py(1).rounded(5).cursor_pointer().text_color(t.accent_foreground).bg(t.accent)
          .on_click((_e, cx) => cx.spawn((cx) => this.restore(cx)))
          .child(`↻ restore ${plural(s.saved_agents)}`))
        .child(div().child(`saved ${ago(savedAgo)}`));
    }
    const failed = s.result === "down" || now - s.at > STALE_S;
    const tip = [
      s.saved_at ? `Last saved ${new Date(s.saved_at * 1000).toLocaleString()}, ${plural(s.saved_agents)}` : "Nothing saved yet",
      `Checked every 5 minutes; last check ${new Date(s.at * 1000).toLocaleTimeString()}: ${s.result}`,
      s.error ?? "",
    ].filter(Boolean).join("\n");
    const text = failed ? `snapshot ${ago(savedAgo)} · failing` : s.saved_at ? `snapshot ${ago(savedAgo)} · ${plural(s.saved_agents)}` : "no snapshot yet";
    return bar.tooltip(tip)
      .child(div().size(6).rounded(3).flex_none().bg(failed ? t.blocked : okInk(t)))
      .child(div().truncate().when(failed, (el) => el.text_color(t.blocked)).child(text));
  }
}
