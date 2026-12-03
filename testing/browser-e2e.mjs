import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE ?? "playwright");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifacts = path.join(root, "testing", "artifacts");
const baseUrl = "http://localhost:5173";
const apiUrl = "http://localhost:3000";
const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const cdpUrl = "http://127.0.0.1:9223";
const stamp = Date.now();
const email = `browser-e2e-${stamp}@example.test`;
const password = `Browser-E2E-${stamp}-Safe!`;
const results = {
  browser: "headed Chrome via Playwright",
  workflow: {},
  consoleErrors: [],
  failedRequests: [],
  screenshots: [],
};

await fs.mkdir(artifacts, { recursive: true });
const screenshot = async (name, page) => {
  const file = path.join(artifacts, name);
  await page.screenshot({ path: file, fullPage: true });
  results.screenshots.push(file);
};
const inspectWav = (bytes) => {
  const riff = bytes.subarray(0, 4).toString("ascii");
  const wave = bytes.subarray(8, 12).toString("ascii");
  const fmt = bytes.subarray(12, 16).toString("ascii");
  const data = bytes.subarray(36, 40).toString("ascii");
  const dataSize = bytes.length >= 44 ? bytes.readUInt32LE(40) : 0;
  return {
    riff,
    wave,
    fmt,
    data,
    sizeMatches: bytes.length >= 44 && bytes.readUInt32LE(4) + 8 === bytes.length,
    pcm: bytes.length >= 44 && bytes.readUInt16LE(20) === 1,
    channels: bytes.length >= 44 ? bytes.readUInt16LE(22) : 0,
    sampleRate: bytes.length >= 44 ? bytes.readUInt32LE(24) : 0,
    bitsPerSample: bytes.length >= 44 ? bytes.readUInt16LE(34) : 0,
    dataSize,
    valid: riff === "RIFF" && wave === "WAVE" && fmt === "fmt " && data === "data"
      && bytes.length >= 44 && dataSize > 0 && bytes.length >= 44 + dataSize,
  };
};
const mark = (name, status, evidence = {}) => {
  results.workflow[name] = { status, ...evidence };
};
const verificationUrlFromLogs = () => {
  const logs = execFileSync("docker", ["compose", "logs", "api", "--tail=500"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const line = logs.split(/\r?\n/).find((entry) => entry.includes(`Email verification for ${email}:`));
  const match = line?.match(/https?:\/\/localhost:3000\/api\/auth\/verify\?token=\S+/);
  if (!match) throw new Error("Verification URL for the fresh browser account was not found in API logs.");
  return match[0].replace(/[)'",]+$/, "");
};

const tempRoot = process.env.TEMP ?? artifacts;
const chromeProfile = path.join(tempRoot, "soundverse-chrome-e2e");
const lockPath = path.join(tempRoot, "soundverse-browser-e2e.lock");
let lockHandle;
let browser;
let context;
let page;
let chromeProcess;
let launchedByRun = false;
let runSucceeded = false;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const cdpAvailable = async () => {
  try {
    const response = await fetch(`${cdpUrl}/json/version`);
    return response.ok;
  } catch {
    return false;
  }
};
const dedicatedChromeRootCount = () => {
  const command = "$p = Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -match '--remote-debugging-address=127.0.0.1' -and $_.CommandLine -like '*soundverse-chrome-e2e*' }; @($p).Count";
  return Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim() || "0");
};
const processIsAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const acquireRunLock = async () => {
  try {
    const handle = await fs.open(lockPath, "wx");
    await handle.writeFile(JSON.stringify({ pid: process.pid, cdpUrl, chromeProfile, started_at: new Date().toISOString() }));
    return handle;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    let existing;
    try {
      existing = JSON.parse(await fs.readFile(lockPath, "utf8"));
    } catch {
      existing = undefined;
    }
    if (existing?.pid && processIsAlive(existing.pid)) {
      throw new Error(`Another browser E2E run is active (pid ${existing.pid}). Reuse the existing Chrome session or stop that run first.`);
    }
    await fs.unlink(lockPath).catch(() => undefined);
    const handle = await fs.open(lockPath, "wx");
    await handle.writeFile(JSON.stringify({ pid: process.pid, cdpUrl, chromeProfile, started_at: new Date().toISOString() }));
    return handle;
  }
};
const launchDedicatedChrome = async () => {
  chromeProcess = spawn(chromePath, [
    "--remote-debugging-port=9223",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${chromeProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--start-maximized",
    "--new-window",
    baseUrl,
  ], { detached: true, stdio: "ignore" });
  chromeProcess.unref();
  launchedByRun = true;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await cdpAvailable()) return;
    await sleep(250);
  }
  throw new Error("Dedicated Chrome did not expose the CDP endpoint in time.");
};

try {
  lockHandle = await acquireRunLock();
  if (!(await cdpAvailable())) {
    if (dedicatedChromeRootCount() > 0) {
      throw new Error("A test-owned Chrome process is already running but its CDP endpoint is unavailable. Close that dedicated window before rerunning.");
    }
    await launchDedicatedChrome();
  }
  browser = await chromium.connectOverCDP(cdpUrl);
  context = browser.contexts()[0];
  if (!context) throw new Error("Connected Chrome did not expose a browser context.");
  page = context.pages().find((candidate) => candidate.url().startsWith(baseUrl)) ?? await context.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  page.on("console", (message) => {
    if (message.type() === "error") results.consoleErrors.push(message.text().slice(0, 240));
  });
  page.on("requestfailed", (request) => {
    const url = new URL(request.url());
    results.failedRequests.push(`${request.method()} ${url.origin}${url.pathname}`);
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  const existingSignOut = page.getByRole("button", { name: "Sign out", exact: true });
  if (await existingSignOut.isVisible().catch(() => false)) {
    await existingSignOut.click();
    await page.getByRole("heading", { name: "Welcome back", exact: true }).waitFor();
  }
  await page.getByRole("button", { name: "Create an account", exact: true }).click();

  const emailInput = page.getByLabel("Email address");
  const passwordInput = page.getByLabel("Password");
  await emailInput.fill("invalid");
  await passwordInput.fill("short");
  const invalidBeforeSubmit = await emailInput.evaluate((element) => !element.checkValidity());
  mark("registration-validation", invalidBeforeSubmit ? "PASS" : "FAIL");

  await emailInput.fill(email);
  await passwordInput.fill(password);
  await page.locator('input[placeholder="Acme Audio"]').fill("Browser E2E Account");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByRole("status").waitFor();
  const notice = await page.getByRole("status").innerText();
  mark("registration", notice.includes("Account created") ? "PASS" : "FAIL");
  await screenshot("01-registration.png", page);

  const verificationUrl = verificationUrlFromLogs();
  const verifyResponse = await page.goto(verificationUrl, { waitUntil: "networkidle" });
  const verifyBody = await page.locator("body").innerText();
  mark("email-verification", verifyResponse?.ok() && verifyBody.includes("Email verified") ? "PASS" : "FAIL", {
    httpStatus: verifyResponse?.status(),
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("heading", { name: "Your account", exact: true }).waitFor();
  mark("login", "PASS");
  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "Your account", exact: true }).waitFor();
  mark("session-refresh", "PASS");
  await screenshot("02-dashboard-overview.png", page);

  await page.getByRole("button", { name: "keys", exact: true }).click();
  await page.getByRole("heading", { name: "API keys", exact: true }).waitFor();
  await page.getByLabel("Key name").fill("Browser E2E test key");
  await page.getByRole("button", { name: "Create key", exact: true }).click();
  const secretDialog = page.getByRole("dialog");
  await secretDialog.waitFor();
  const secret = await secretDialog.locator("code.secret-value").innerText();
  const secretLooksValid = /^sv_test_/.test(secret);
  mark("api-key-creation", secretLooksValid ? "PASS" : "FAIL");
  try {
    await secretDialog.getByRole("button", { name: "Copy secret", exact: true }).click();
  } catch {
    // Clipboard permission is optional; creation and one-time display remain asserted.
  }
  await secretDialog.getByRole("button", { name: "I stored it", exact: true }).click();
  await screenshot("03-api-keys.png", page);

  const idempotencyKey = `browser-e2e-${stamp}`;
  const createGeneration = await page.evaluate(async ({ apiUrl: origin, secret: key, idempotency }) => {
    const response = await fetch(`${origin}/v1/generations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotency,
      },
      body: JSON.stringify({ prompt: "browser E2E mock generation", duration_sec: 3, license: "royalty_free", instrumental: true }),
    });
    return { status: response.status, body: await response.json() };
  }, { apiUrl, secret, idempotency: idempotencyKey });
  if (createGeneration.status !== 202 || !createGeneration.body.id) {
    throw new Error(`Generation request failed with HTTP ${createGeneration.status}.`);
  }
  const generationId = createGeneration.body.id;
  let completed;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    completed = await page.evaluate(async ({ apiUrl: origin, secret: key, id }) => {
      const response = await fetch(`${origin}/v1/generations/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      return { status: response.status, body: await response.json() };
    }, { apiUrl, secret, id: generationId });
    if (["succeeded", "failed", "canceled"].includes(completed.body.status)) break;
  }
  mark("mock-generation", completed?.body?.status === "succeeded" ? "PASS" : "FAIL", {
    terminalStatus: completed?.body?.status,
  });
  if (completed?.body?.status !== "succeeded") throw new Error("Mock generation did not succeed.");
  const audioUrl = completed.body.output?.audio_url;
  if (!audioUrl) throw new Error("Succeeded generation did not include a signed audio URL.");

  await page.getByRole("button", { name: "generations", exact: true }).click();
  await page.getByRole("heading", { name: "Generations", exact: true }).waitFor();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("succeeded", { exact: true }).first().waitFor();
  mark("dashboard-generation-status", "PASS");
  await screenshot("04-generations.png", page);

  const audioResponse = await context.request.get(audioUrl);
  const audioBytes = await audioResponse.body();
  const wav = inspectWav(audioBytes);
  mark("audio-retrieval", audioResponse.ok() && (audioResponse.headers()["content-type"] ?? "").includes("audio") ? "PASS" : "FAIL", {
    httpStatus: audioResponse.status(),
    contentType: audioResponse.headers()["content-type"] ?? "",
    bytes: audioBytes.length,
    wav,
  });
  if (!audioResponse.ok() || audioResponse.headers()["content-type"] !== "audio/wav" || !wav.valid || wav.channels !== 1 || wav.sampleRate !== 8_000 || wav.bitsPerSample !== 16) {
    throw new Error("Signed audio response was not a valid PCM WAV file.");
  }

  await page.evaluate((url) => {
    const audio = document.createElement("audio");
    audio.id = "soundverse-e2e-audio";
    audio.controls = true;
    audio.preload = "auto";
    audio.src = url;
    const button = document.createElement("button");
    button.id = "soundverse-e2e-play";
    button.type = "button";
    button.textContent = "Play test audio";
    button.addEventListener("click", () => {
      void audio.play().then(() => { audio.dataset.playStarted = "true"; })
        .catch((error) => { audio.dataset.playError = String(error); });
    });
    document.body.append(audio, button);
    audio.load();
  }, audioUrl);
  await page.waitForFunction(() => document.querySelector("#soundverse-e2e-audio")?.readyState >= 3, null, { timeout: 10_000 });
  const playButton = page.locator("#soundverse-e2e-play");
  await playButton.click();
  await page.waitForFunction(() => document.querySelector("#soundverse-e2e-audio")?.dataset.playStarted === "true", null, { timeout: 5_000 });
  await page.waitForFunction(() => {
    const audio = document.querySelector("#soundverse-e2e-audio");
    return audio instanceof HTMLAudioElement && audio.currentTime > 0;
  }, null, { timeout: 5_000 });
  const playback = await page.evaluate(() => {
    const audio = document.querySelector("#soundverse-e2e-audio");
    if (!(audio instanceof HTMLAudioElement)) return { decoded: false, played: false, duration: 0, currentTime: 0 };
    return { decoded: audio.readyState >= 3, played: audio.played.length > 0 && audio.currentTime > 0, duration: audio.duration, currentTime: audio.currentTime };
  });
  mark("browser-audio-playback", playback.decoded && playback.played && playback.duration > 0 ? "PASS" : "FAIL", playback);
  if (!playback.decoded || !playback.played || !Number.isFinite(playback.duration) || playback.duration <= 0) {
    throw new Error("Browser audio did not decode and play successfully.");
  }
  await page.evaluate(() => {
    document.querySelector("#soundverse-e2e-audio")?.remove();
    document.querySelector("#soundverse-e2e-play")?.remove();
  });
  const audioLink = page.getByRole("link", { name: "Open audio" }).first();
  const popupPromise = page.waitForEvent("popup", { timeout: 5000 }).catch(() => null);
  await audioLink.click();
  const popup = await popupPromise;
  if (popup) {
    await popup.waitForLoadState("domcontentloaded").catch(() => undefined);
    await popup.waitForTimeout(500);
    await popup.close().catch(() => undefined);
  }

  await page.getByRole("button", { name: "keys", exact: true }).click();
  const keyRow = page.getByRole("row").filter({ hasText: "Browser E2E test key" });
  page.on("dialog", (dialog) => void dialog.accept());
  await keyRow.getByRole("button", { name: "Revoke", exact: true }).click();
  await keyRow.getByText("Revoked", { exact: true }).waitFor();
  const revokedResponse = await page.evaluate(async ({ apiUrl: origin, secret: key }) => {
    const response = await fetch(`${origin}/v1/usage`, { headers: { Authorization: `Bearer ${key}` } });
    return response.status;
  }, { apiUrl, secret });
  mark("api-key-revocation", revokedResponse === 401 ? "PASS" : "FAIL", { revokedRequestStatus: revokedResponse });

  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.getByRole("heading", { name: "Welcome back", exact: true }).waitFor();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("heading", { name: "Your account", exact: true }).waitFor();
  mark("logout-and-relogin", "PASS");
  await screenshot("05-final-dashboard.png", page);

  results.consoleErrors = results.consoleErrors.slice(0, 20);
  results.failedRequests = results.failedRequests.slice(0, 20);
  await fs.writeFile(path.join(artifacts, "browser-e2e-results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ workflow: results.workflow, consoleErrors: results.consoleErrors.length, failedRequests: results.failedRequests.length, screenshots: results.screenshots }, null, 2));
  runSucceeded = true;
} catch (error) {
  results.error = error instanceof Error ? error.message : String(error);
  await fs.writeFile(path.join(artifacts, "browser-e2e-results.json"), JSON.stringify(results, null, 2));
  console.error(JSON.stringify({ error: results.error, workflow: results.workflow }, null, 2));
  process.exitCode = 1;
} finally {
  if (!runSucceeded && launchedByRun && chromeProcess?.pid) {
    try {
      execFileSync("taskkill", ["/PID", String(chromeProcess.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // The process may already have exited after a failed launch.
    }
  }
  await lockHandle?.close().catch(() => undefined);
  await fs.unlink(lockPath).catch(() => undefined);
}

process.exit(process.exitCode ?? 0);
