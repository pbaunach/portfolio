// Record an animated screen mock to a looping MP4.
// The mock must expose window.setT(seconds) and window.LOOP (clip length in seconds),
// and draw a still frame when opened with ?static (see compare.html).
//
// Usage: node _screen-mocks/orchard/record.mjs <mock-name> <out.mp4> [width] [height] [fps] [dissolve]
//   e.g. node _screen-mocks/orchard/record.mjs compare _screen-mocks/orchard/out/orchard-compare.mp4 1449 949 30
// dissolve (seconds, optional): the last D seconds cross-fade into the first D seconds, so the loop
// point is a soft dissolve instead of a cut or a visible rewind. The MP4 is D seconds shorter than LOOP.
// Env options for web loops:
//   REC_START / REC_END  record only that slice of the timeline (seconds; defaults 0 and LOOP)
//   HOLD                 seconds to hold the last frame, so a loop rests on its finished state
//   OUT_W                output width (default 1600)     CRF  x264 quality (default 20)
//   POSTER               also write the last frame as a JPG poster next to the MP4
// Needs Chrome and ffmpeg. Frames render at 2x and are scaled to 1600px wide.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [name, out, w = "1449", h = "949", fpsArg = "30", dissolveArg = "0"] = process.argv.slice(2);
if (!name || !out) { console.error("usage: record.mjs <mock-name> <out.mp4> [w] [h] [fps]"); process.exit(1); }
const W = +w, H = +h, FPS = +fpsArg, D = +dissolveArg, SCALE = 2;
const chrome = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const port = 9300 + Math.floor(Math.random() * 500);
const profile = mkdtempSync(join(tmpdir(), "mock-rec-"));
const frames = mkdtempSync(join(tmpdir(), "mock-frames-"));

const proc = spawn(chrome, [
  "--headless=new", "--disable-gpu", "--hide-scrollbars", `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, `--window-size=${W},${H}`, "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pageWs() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("Chrome did not start");
}

const ws = new WebSocket(await pageWs());
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (e) => {
  const msg = JSON.parse(e.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;

try {
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: SCALE, mobile: false });
  const url = pathToFileURL(join(here, `${name}.html`)).href + "?static";
  await send("Page.enable");
  await send("Page.navigate", { url });
  for (let i = 0; i < 100 && !(await evaluate("typeof window.setT === 'function' && document.readyState === 'complete'")); i++) await sleep(100);
  await evaluate("document.fonts.ready.then(() => true)");
  await sleep(300);
  const full = await evaluate("window.LOOP");
  const t0 = +(process.env.REC_START || 0), t1 = +(process.env.REC_END || full);
  const loop = t1 - t0;
  const n = Math.round(loop * FPS);
  for (let f = 0; f < n; f++) {
    await evaluate(`setT(${(t0 + f / FPS).toFixed(4)})`);
    const shot = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(frames, `f${String(f).padStart(4, "0")}.png`), Buffer.from(shot.result.data, "base64"));
    if (f % 30 === 0) process.stdout.write(`frame ${f}/${n}\n`);
  }
  const outPath = resolve(out);
  mkdirSync(dirname(outPath), { recursive: true });
  const hold = +(process.env.HOLD || 0);
  const scale = `scale=${process.env.OUT_W || 1600}:-2:flags=lanczos` + (hold > 0 ? `,tpad=stop_mode=clone:stop_duration=${hold}` : "");
  const graph = D > 0
    ? `[0:v]split=3[a][b][c];[a]trim=start=${D}:end=${loop - D},setpts=PTS-STARTPTS[mid];` +
      `[b]trim=start=${loop - D}:end=${loop},setpts=PTS-STARTPTS[tail];[c]trim=start=0:end=${D},setpts=PTS-STARTPTS[head];` +
      `[tail][head]xfade=transition=fade:duration=${D}:offset=0[x];[mid][x]concat=n=2:v=1:a=0,${scale}[out]`
    : `[0:v]${scale}[out]`;
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(frames, "f%04d.png"),
    "-filter_complex", graph, "-map", "[out]", "-c:v", "libx264", "-preset", "slow", "-crf", String(process.env.CRF || 20),
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", outPath,
  ], { stdio: "inherit" });
  console.log("wrote", outPath);
  if (process.env.POSTER) {
    const poster = outPath.replace(/\.mp4$/i, ".jpg");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-sseof", "-0.1", "-i", outPath, "-frames:v", "1", "-q:v", "3", poster], { stdio: "inherit" });
    console.log("wrote", poster);
  }
} finally {
  ws.close();
  proc.kill();
  await sleep(500);
  for (const d of [profile, frames]) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}
