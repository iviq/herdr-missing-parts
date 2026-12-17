#!/usr/bin/env python3
"""Render each gallery entry's preview.png with headless Chrome from the screenshots in ../docs."""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(HERE)
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
W, H = 1200, 750  # css px; rendered at 2x

CSS = """
* { box-sizing: border-box; margin: 0; }
html, body { width: %dpx; height: %dpx; overflow: hidden; }
body { font-family: -apple-system, "SF Pro Display", "Helvetica Neue", sans-serif; color: var(--ink);
  background: var(--bg) center / cover no-repeat; position: relative; }
.text { position: absolute; left: 64px; top: 0; bottom: 0; width: 420px; display: flex; flex-direction: column;
  justify-content: center; z-index: 2; }
.eyebrow { font-size: 13px; font-weight: 600; letter-spacing: .12em; color: var(--accent); border-left: 3px solid var(--accent);
  padding-left: 10px; position: absolute; top: 48px; }
h1 { font-size: 72px; line-height: .98; font-weight: 750; letter-spacing: -.035em; }
.tag { font-size: 23px; line-height: 1.3; opacity: .86; margin-top: 22px; max-width: 390px; }
ul { list-style: none; padding: 0; margin-top: 26px; }
li { font-size: 16.5px; line-height: 1.75; opacity: .8; padding-left: 18px; position: relative; }
li::before { content: ""; position: absolute; left: 0; top: .78em; width: 6px; height: 6px; border-radius: 3px; background: var(--accent); }
kbd { font: 600 14px -apple-system, sans-serif; background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.32);
  border-radius: 5px; padding: 1px 6px; color: var(--ink); }
.shot { position: absolute; z-index: 3; border-radius: 14px; overflow: hidden;
  box-shadow: 0 30px 60px -12px rgba(15,23,42,.45), 0 0 0 1px rgba(15,23,42,.35); background: #17181b; }
.shot img { display: block; width: 100%%; }
""" % (W, H)

# The look: a background image (or CSS) with the text and accent colours that read on it.
LOOK = dict(bg=f"url('file://{HERE}/background.jpg')", ink="#F7F3FF", accent="#FF86DC")

CARDS = {
    "fleet": dict(
        title="Fleet", tag="Agents grouped by the feature they work on, not by repo or status.",
        bullets=["One space per feature, its lead on top", "A feature's agents stay together across repos",
                 "Working, needs you, done, idle at a glance", "Spaces and leads in the order you set",
                 "Works with Asks &amp; Decisions: open counts on every agent"],
        shots=[("docs/fleet-sidebar.png", "left:700px; top:50px; width:380px")]),
    "asks": dict(
        title="Asks &amp;<br>Decisions", tag="Agents ask with the answers ready, and log what they decided without you.",
        bullets=["The agent proposes answers: you click one", "Your answer is typed into its terminal",
                 "Decisions: calls made without you, with why and rollback", "Your hand on the pulse without reading terminals",
                 "With Fleet: counts on every agent, your main agent sees all", "<kbd>⌘⇧K</kbd> asks · <kbd>⌘⇧J</kbd> decisions"],
        shots=[("docs/decisions-panel.png", "left:860px; top:120px; width:320px; height:700px"),
               ("docs/asks-panel.png", "left:520px; top:60px; width:360px; height:760px")]),
    "annotate": dict(
        title="Annotate", tag="Review an agent's replies and the documents it writes, like a pull request.",
        bullets=["Select text: comment, looks good or delete", "Its replies, or any file in its folder",
                 "All comments go to the agent as one message", "No more copy-paste to answer an agent",
                 "<kbd>⌘⇧O</kbd> last reply · <kbd>⌘⌃O</kbd> pick a file"],
        shots=[("docs/annotate-files.png", "left:500px; top:110px; width:320px"),
               ("previews/annotate-document-short.png", "left:840px; top:28px; width:340px")]),
    "restore": dict(
        title="Restore", tag="Your agents come back after a reboot, each in its own folder and conversation.",
        bullets=["Saves every agent every 5 minutes", "After a reboot: one click brings them all back",
                 "Each in its worktree, with its conversation", "Keeps its permission mode and model",
                 "Nothing to schedule: the window does it"],
        shots=[("docs/restore-prompt.png", "left:600px; top:200px; width:540px"),
               ("docs/restore-button.png", "left:560px; top:430px; width:580px")]),
}


OUT_SIZE = (1600, 1000)  # rendered at 2400x1500, then scaled down: a gallery card is never shown wider


def compress(path, size=None):
    """Rewrites a PNG as 256 colours (libimagequant), optionally scaled first: about a fifth of the bytes."""
    from PIL import Image
    im = Image.open(path).convert("RGB")
    if size and im.size != size:
        im = im.resize(size, Image.LANCZOS)
    im.quantize(256, method=Image.Quantize.LIBIMAGEQUANT).save(path, optimize=True)


def page(c, look):
    shots = "".join(f'<div class="shot" style="{style}"><img src="file://{SRC}/{img}"></div>' for img, style in c["shots"])
    bullets = "".join(f"<li>{b}</li>" for b in c["bullets"])
    root = f":root {{ --bg: {look['bg']}; --ink: {look['ink']}; --accent: {look['accent']}; }}"
    return (f'<!DOCTYPE html><meta charset="utf-8"><style>{root}{CSS}</style>'
            f'<div class="eyebrow" style="left:64px">HERDR MISSING PARTS</div>'
            f'<div class="text"><h1>{c["title"]}</h1><div class="tag">{c["tag"]}</div><ul>{bullets}</ul></div>{shots}')


def main():
    """Args: [entry ...] [--bg IMAGE --ink HEX --accent HEX] [--out DIR]; images resolve against previews/."""
    args, look, out_dir = sys.argv[1:], dict(LOOK), None
    for flag in ("--bg", "--ink", "--accent", "--out"):
        if flag in args:
            i = args.index(flag); val = args[i + 1]; del args[i:i + 2]
            if flag == "--bg": look["bg"] = f"url('file://{os.path.join(HERE, val) if not val.startswith('/') else val}')"
            elif flag == "--out": out_dir = val
            else: look[flag[2:]] = val
    only = args
    for name, card in CARDS.items():
        if only and name not in only:
            continue
        with tempfile.NamedTemporaryFile("w", suffix=".html", delete=False) as fh:
            fh.write(page(card, look))
        out = os.path.join(out_dir, f"{name}.png") if out_dir else os.path.join(SRC, name, "preview.png")
        subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2",
                        f"--window-size={W},{H}", "--allow-file-access-from-files", f"--screenshot={out}", f"file://{fh.name}"],
                       check=True, capture_output=True)
        os.unlink(fh.name)
        compress(out, OUT_SIZE)
        print(out, f"{os.path.getsize(out) // 1024} KB")


if __name__ == "__main__":
    main()
