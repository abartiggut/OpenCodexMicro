import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWindowsBridgeInstaller } from "../integration/com.ulanzi.codexmicro.ulanziPlugin/plugin/windows-bridge-installer.js";

const pluginRoot = fileURLToPath(new URL(
  "../integration/com.ulanzi.codexmicro.ulanziPlugin/", import.meta.url
));

test("Windows Bridge replaces its running service on reinstall and relaunches Codex separately", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-micro-win-"));
  const commands = [];
  let runningPid = null;
  let lastPid = 12344;
  const health = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.statusCode = runningPid ? 200 : 503;
    response.end(JSON.stringify({ ok: Boolean(runningPid), service: "OpenCodexMicro", pid: runningPid, codexConnected: false }));
  });
  await new Promise(resolve => health.listen(0, "127.0.0.1", resolve));
  const installer = createWindowsBridgeInstaller({
    pluginRoot,
    bridgeUrl: `http://127.0.0.1:${health.address().port}`,
    version: "9.8.7",
    home,
    localAppData: join(home, "AppData", "Local"),
    nodeExecutable: process.execPath,
    environmentPath: "",
    execute: async (command, args) => {
      commands.push([command, args]);
      if (command === "taskkill.exe") {
        assert.deepEqual(args, ["/PID", String(runningPid), "/F"]);
        runningPid = null;
      }
      return { stdout: args[0] === "--version" ? "v22.18.0\n" : "", stderr: "" };
    },
    spawnProcess: () => {
      assert.equal(runningPid, null);
      runningPid = ++lastPid;
      return { unref() {} };
    }
  });
  try {
    assert.equal((await installer.status()).installed, false);
    const installed = await installer.install();
    assert.equal(installed.installed, true);
    assert.equal(installed.serviceOnline, true);
    assert.equal(installed.installedVersion, "9.8.7");
    assert.equal(installed.pid, 12345);
    await access(join(home, "AppData", "Local", "OpenCodexMicro", "bridge.mjs"));
    const launcher = await readFile(installed.appPath, "utf8");
    assert.match(launcher, /Get-AppxPackage -Name OpenAI\.Codex/);
    assert.match(launcher, /\$window\.CloseMainWindow\(\)/);
    assert.doesNotMatch(launcher, /SendKeys\('/);
    assert.match(launcher, /IsWindowVisible/);
    assert.match(launcher, /Codex did not close its window/);
    assert.match(launcher, /MainWindowHandle -ne \[IntPtr\]::Zero/);
    assert.match(launcher, /Stop-Process -Id \$codexProcess\.ProcessId -Force/);
    assert.match(launcher, /Codex remained in the tray/);
    assert.match(launcher, /--remote-debugging-address=127\.0\.0\.1/);
    assert.match(launcher, /foreach \(\$address in @\('127\.0\.0\.1', '::1'\)\)/);
    assert.match(launcher, /Where-Object \{ \$_\.LocalAddress -eq \$address \}/);
    assert.match(launcher, /\$startInfo\.UseShellExecute = \$false/);
    assert.ok(launcher.indexOf("if (Test-CodexDebugEndpoint) { exit 0 }") >
      launcher.indexOf("[System.Diagnostics.Process]::Start($startInfo)"));

    const repaired = await installer.install();
    assert.equal(repaired.pid, 12346);
    assert.ok(commands.some(([command, args]) =>
      command === "taskkill.exe" && args.join(" ") === "/PID 12345 /F"));
    assert.ok(!commands.some(([command]) => command === "powershell.exe"));

    await installer.launch();
    assert.ok(commands.some(([command]) => command === "powershell.exe"));
    assert.equal((await installer.uninstall()).installed, false);
    assert.ok(commands.some(([command, args]) =>
      command === "taskkill.exe" && args.join(" ") === "/PID 12346 /F"));
  } finally {
    health.close();
    await rm(home, { recursive: true, force: true });
  }
});
