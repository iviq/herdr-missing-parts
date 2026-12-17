// herdr-missing-parts settings for this window: the window's herdr-missing-parts.json (written by
// bin/herdr-product-install), then the machine config, then defaults. A copy lives in each mod that needs it.
import { appHome, exec, readTextFile } from "herdr";

const str = (v) => (typeof v === "string" && v ? v : null);

async function readJson(path) {
  try {
    const v = JSON.parse((await readTextFile(path)) ?? "null");
    return v && typeof v === "object" ? v : {};
  } catch { return {}; }
}

let cached = null;
export function product() {
  return (cached ??= (async () => {
    const win = await readJson(`${appHome()}/herdr-missing-parts.json`);
    const dirs = await exec("/bin/sh", ["-c", 'printf "%s\\n%s" "${XDG_DATA_HOME:-$HOME/.local/share}" "${XDG_CONFIG_HOME:-$HOME/.config}"'])
      .then((r) => (r.code === 0 ? r.stdout.split("\n") : []), () => []);
    const cfg = dirs[1] ? await readJson(`${dirs[1]}/herdr-missing-parts/config.json`) : {};
    return {
      bin: str(win.bin) ?? (dirs[0] ? `${dirs[0]}/herdr-missing-parts/bin` : null),
      core: str(win.core),
      person: str(cfg.person) ?? "User",
      rootSession: str(cfg.root_session), // optional: the session that sees the whole core
      leadPrefix: str(cfg.lead_prefix), // optional: name prefix of feature coordinators
    };
  })());
}
