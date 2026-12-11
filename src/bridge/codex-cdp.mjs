import { execFile } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";
import { localThreadKey } from "./thread-key.mjs";
import { selectRateLimitQuery } from "./rate-limit-query.mjs";
import {
  collectRendererScriptUrls,
  readSignalValue,
  rendererResourceUrls,
  resolveRspackRuntime,
  rspackSlotResolvers,
  resolveMicroBus
} from "./renderer-resources.mjs";
import { composerControl, composerControlExpression } from "./composer-control.mjs";
import { permissionControl, permissionControlExpression } from "./permission-control.mjs";
import { contextMenuControlExpression } from "./context-menu-control.mjs";

export { resolveMicroBus } from "./renderer-resources.mjs";

const execFileAsync = promisify(execFile);
const USAGE_REFRESH_MS = Math.max(
  15000,
  Number(process.env.CODEX_KEYBOARD_USAGE_REFRESH_SECONDS || 600) * 1000
);

const DEVICE_STATE = {
  type: "codex-micro-device-state-changed",
  state: { status: "connected", error: null, battery: { percentage: 100, isCharging: true } }
};
const MICRO_ACTION_KEYS = Object.freeze({
  fast: "ACT06",
  approve: "ACT07",
  reject: "ACT08",
  fork: "ACT09",
  mic: "ACT10",
  submit: "ACT12"
});
const RENDERER_ACTIONS = new Set(["pin", "new"]);
const PIN_ACTION_LABELS = Object.freeze([
  "Pin chat",
  "Unpin chat",
  "Chat anpinnen",
  "Chat nicht mehr anpinnen",
  "置顶聊天",
  "取消置顶聊天",
  "釘選聊天",
  "取消釘選聊天"
]);
const NEW_ACTION_LABELS = Object.freeze([
  "New task",
  "New chat",
  "New conversation",
  "Neuer Chat",
  "Neue Aufgabe",
  "新对话",
  "新對話",
  "新建任务",
  "新建聊天",
  "新增任務",
  "新增聊天"
]);
const STEER_ACTION_LABELS = Object.freeze([
  "Steer",
  "调整方向",
  "調整方向",
  "引導"
]);

export function rendererActionExpression(action) {
  return `(() => {
    const action = ${JSON.stringify(action)};
    const visible = (element) => element && element.offsetParent !== null;
    let target = null;
    if (action === "pin") {
      const active = document.querySelector(
        "[data-app-action-sidebar-thread-active=true]"
      ) ?? document.querySelector(
        "[data-app-action-sidebar-thread-id][aria-current=page]"
      );
      const labels = new Set(${JSON.stringify(PIN_ACTION_LABELS)});
      target = active && [...active.querySelectorAll("button")].find(
        (button) => visible(button) && labels.has(button.getAttribute("aria-label"))
      );
    } else if (action === "new") {
      const sidebarAnchor = document.querySelector(
        "[data-app-action-sidebar-project-create]"
      ) ?? document.querySelector("[data-app-action-sidebar-thread-id]");
      const sidebar = sidebarAnchor?.closest("nav");
      const structuralCandidates = [...(
        sidebar?.querySelectorAll(
          ".sidebar-item.relative > button.sidebar-item"
        ) ?? []
      )].filter(visible);
      if (structuralCandidates.length === 1) {
        target = structuralCandidates[0];
      } else {
        const labels = new Set(${JSON.stringify(NEW_ACTION_LABELS)});
        const buttons = [...document.querySelectorAll("button")].filter(visible);
        target = buttons.find((button) => [
          button.getAttribute("aria-label"),
          button.getAttribute("title"),
          (button.innerText || "").trim()
        ].some((label) => labels.has(label)));
      }
    }
    if (!target) return false;
    target.click();
    return true;
  })()`;
}

export function composerSteerExpression() {
  return `(() => {
    const editor = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')]
      .find((element) => element.offsetParent !== null);
    if (!editor) throw new Error("Codex composer is not available");
    editor.focus();
    const labels = new Set(${JSON.stringify(STEER_ACTION_LABELS)});
    const steer = [...document.querySelectorAll('button')]
      .find((element) =>
        element.offsetParent !== null && [
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          (element.innerText || "").trim()
        ].some((label) => labels.has(label))
      );
    if (!steer) return false;
    steer.click();
    return true;
  })()`;
}

const ENABLE_EXPRESSION = `(async () => {
  const gateName = "3207467860";
  const statsig = globalThis.__STATSIG__;
  const clients = [...new Set([statsig?.firstInstance, ...Object.values(statsig?.instances ?? {})].filter(Boolean))];
  for (const client of clients) {
    if (client.overrideAdapter?.__codexKeyboardGate !== gateName) {
      const original = client.overrideAdapter ?? {};
      client.overrideAdapter = new Proxy(original, {
        get(target, property) {
          if (property === "__codexKeyboardGate") return gateName;
          if (property === "getGateOverride") return (gate, user, options) => {
            if (gate?.name === gateName) return { ...gate, value: true };
            const fallback = Reflect.get(target, property, target);
            return typeof fallback === "function" ? fallback.call(target, gate, user, options) : gate;
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    }
    client._memoCache = {};
    client.$emt?.({ name: "values_updated", status: client.loadingStatus });
  }
  const urls = (${rendererResourceUrls.toString()})();
  const resolveRspackRuntime = ${resolveRspackRuntime.toString()};
  const rspackRuntime = await resolveRspackRuntime({ urls, importNamespace: (url) => import(url) });
  const resolveMicroBus = ${resolveMicroBus.toString()};
  const bus = await resolveMicroBus({
    cachedBus: globalThis[Symbol.for("codex-keyboard-micro-bus")],
    urls,
    importNamespace: (url) => import(url),
    rspackRuntime
  });
  if (bus) {
    globalThis[Symbol.for("codex-keyboard-micro-bus")] = bus;
    const dispatch = bus.dispatchHostMessage ?? bus.dispatchMessage;
    dispatch.call(bus, ${JSON.stringify(DEVICE_STATE)});
    return { ready: true, clients: clients.length };
  }
  return { ready: clients.length > 0, clients: clients.length };
})()`;

export function sidebarSlots(document, activeThreadKey) {
  const normalize = (value) => String(value ?? "").replace(/^local:/, "");
  const rows = [...document.querySelectorAll("[data-app-action-sidebar-thread-row][data-app-action-sidebar-thread-id]")];
  if (!rows.length && !document.querySelector("[data-app-action-sidebar-project-create]")) {
    throw new Error("Codex thread sidebar is unavailable");
  }
  const threads = new Map();
  const statuses = new Map([
    ["working", "working"], ["unread", "unread"], ["error", "error"],
    ["awaiting-approval", "awaiting-approval"], ["awaiting-response", "awaiting-response"],
    ["needs-input", "attention"], ["attention", "attention"]
  ]);
  for (const row of rows) {
    if (row.getAttribute("data-app-action-sidebar-thread-kind") !== "local") continue;
    const threadKey = row.getAttribute("data-app-action-sidebar-thread-id");
    const id = normalize(threadKey);
    const title = row.getAttribute("data-app-action-sidebar-thread-title")?.trim();
    if (!id || !title || threads.has(id)) continue;
    const indicator = row.getAttribute("data-sidebar-indicator");
    const status = statuses.get(indicator) ?? (row.querySelector("[data-loading-indicator]") ? "working" : "idle");
    const selected = id === normalize(activeThreadKey);
    const needsAttention = status === "attention" || status.startsWith("awaiting-");
    const priority = selected ? 0 : (status === "working" || needsAttention ? 1 : 2);
    threads.set(id, { threadKey, title, status, selected, priority });
  }
  const ordered = [...threads.values()].sort((a, b) => a.priority - b.priority).slice(0, 6);
  return Array.from({ length: 6 }, (_, id) => {
    const slot = ordered[id];
    return slot ? { id, threadKey: slot.threadKey, title: slot.title, status: slot.status, selected: slot.selected }
      : { id, threadKey: null, title: null, status: "off", selected: false };
  });
}

const snapshotExpression = (allowSidebar = false) => `(async () => {
  const startedAt = performance.now();
  const root = document.getElementById("root");
  const reactKey = root && Object.getOwnPropertyNames(root).find((key) => key.startsWith("__reactContainer$"));
  if (!root || !reactKey) throw new Error("Codex React root was not found");
  const sourceKey = Symbol.for("codex-keyboard-micro-snapshot-source");
  const validSlots = (slots) =>
    Array.isArray(slots) && slots.length === 6 &&
    slots.every((slot, index) => slot?.id === index);
  const readSignalValue = ${readSignalValue.toString()};
  const readSource = (source) => {
    // A valid resolver may still refer to an old mount; periodically rediscover it.
    if (!source || source.root !== root ||
        !Number.isFinite(source.discoveredAt) || Date.now() - source.discoveredAt >= 2000) {
      throw new Error("Cached Codex Micro source is stale");
    }
    if (source.sidebar && ${allowSidebar}) return readSidebar();
    const slots = readSignalValue(source.node, source.resolver, source.contextMap);
    if (!validSlots(slots)) throw new Error("Cached Codex Micro slots are stale");
    return slots;
  };

  const active = document.querySelector("[data-app-action-sidebar-thread-id][data-app-action-sidebar-thread-active=true]")
    ?? document.querySelector("[data-app-action-sidebar-thread-id][aria-current=page]");
  const sidebarActiveThreadKey = active?.getAttribute("data-app-action-sidebar-thread-id");
  const activeThreadKey = document.querySelector("[data-above-composer-conversation-id]")
    ?.getAttribute("data-above-composer-conversation-id")
    ?? sidebarActiveThreadKey
    ?? null;
  const readSidebar = () => (${sidebarSlots.toString()})(document, sidebarActiveThreadKey ?? activeThreadKey);

  let source = globalThis[sourceKey];
  let found = null;
  let queryClients = new Set();
  let cacheHit = false;
  if (source) {
    try {
      found = readSource(source);
      queryClients = new Set(source.queryClients ?? []);
      cacheHit = true;
    } catch {
      delete globalThis[sourceKey];
      source = null;
    }
  }

  if (!found) {
    const urls = (${rendererResourceUrls.toString()})();
    const slotSignalsUrl = urls.find((url) => url.includes("/assets/codex-micro-slot-signals-"));
    const resolveRspackRuntime = ${resolveRspackRuntime.toString()};
    const rspackRuntime = slotSignalsUrl ? null : await resolveRspackRuntime({
      urls, importNamespace: (url) => import(url)
    });
    const resolveMicroBus = ${resolveMicroBus.toString()};
    const bus = await resolveMicroBus({
      cachedBus: globalThis[Symbol.for("codex-keyboard-micro-bus")],
      urls,
      importNamespace: (url) => import(url),
      rspackRuntime
    });
    if (bus) {
      globalThis[Symbol.for("codex-keyboard-micro-bus")] = bus;
      if ((bus.handlers.get("codex-micro-hid-event")?.size ?? 0) === 0) {
        (bus.dispatchHostMessage ?? bus.dispatchMessage).call(bus, ${JSON.stringify(DEVICE_STATE)});
      }
    }

    const resolvers = slotSignalsUrl
      ? Object.values(await import(slotSignalsUrl)).filter((candidate) =>
        candidate && typeof candidate === "object" &&
        typeof candidate.resolve === "function" && typeof candidate.createSubscriberAtom === "function"
      )
      : (${rspackSlotResolvers.toString()})(rspackRuntime);
    if (!resolvers.length && !${allowSidebar}) throw new Error("Codex Micro slot signals are not loaded");
    let rootFiber = root[reactKey];
    while (rootFiber?.return) rootFiber = rootFiber.return;
    const queue = [rootFiber?.stateNode?.current ?? rootFiber];
    const seen = new Set();
    queryClients = new Set();
    while (queue.length && seen.size < 30000 && !found) {
      const fiber = queue.pop();
      if (!fiber || seen.has(fiber)) continue;
      seen.add(fiber);
      const values = [fiber.memoizedProps?.value];
      let dependency = fiber.dependencies?.firstContext;
      while (dependency) { values.push(dependency.memoizedValue); dependency = dependency.next; }
      for (const value of values) {
        if (
          value && typeof value.getQueryCache === "function" &&
          typeof value.getQueryData === "function"
        ) queryClients.add(value);
        if (!resolvers.length || !(value instanceof Map)) continue;
        for (const node of value.values()) {
          if (!node?.store || typeof node.store.get !== "function") continue;
          for (const resolver of resolvers) {
            try {
              const slots = readSignalValue(node, resolver, value);
              if (validSlots(slots)) {
                found = slots;
                source = {
                  root,
                  node,
                  resolver,
                  contextMap: value,
                  discoveredAt: Date.now(),
                  queryClients: [...queryClients]
                };
                globalThis[sourceKey] = source;
                break;
              }
            } catch {}
          }
          if (found) break;
        }
        if (found) break;
      }
      queue.push(fiber.child, fiber.sibling);
    }
    if (!found) {
      if (!${allowSidebar}) throw new Error("Codex Micro slot store was not found");
      found = readSidebar();
      source = { root, sidebar: true, discoveredAt: Date.now(), queryClients: [...queryClients] };
      globalThis[sourceKey] = source;
    }
  }
  let usage = null;
  const selectRateLimitQuery = ${selectRateLimitQuery.toString()};
  try {
    const queries = [...queryClients].flatMap((queryClient) => {
      try { return queryClient.getQueryCache().getAll(); } catch { return []; }
    });
    const query = selectRateLimitQuery(queries);
    const now = Date.now();
    const updatedAt = Number(query?.state?.dataUpdatedAt) || 0;
    const refreshKey = Symbol.for("codex-keyboard-rate-limit-refresh-at");
    const lastAttempt = Number(globalThis[refreshKey]) || 0;
    if (
      query && typeof query.fetch === "function" &&
      now - updatedAt >= ${USAGE_REFRESH_MS} && now - lastAttempt >= ${USAGE_REFRESH_MS}
    ) {
      globalThis[refreshKey] = now;
      try { Promise.resolve(query.fetch()).catch(() => {}); } catch {}
    }
    const data = query?.state?.data;
    const rateLimit = data?.rate_limit;
    if (rateLimit && typeof rateLimit === "object") {
      const normalizeWindow = (window, role) => {
        if (!window || typeof window !== "object") return null;
        const usedPercent = Number(window.used_percent);
        if (!Number.isFinite(usedPercent)) return null;
        const seconds = Number(window.limit_window_seconds);
        const minutes = Number.isFinite(seconds) && seconds > 0 ? seconds / 60 : null;
        const kind = minutes != null && Math.abs(minutes - 300) <= 1 ? "five-hour"
          : minutes != null && Math.abs(minutes - 10080) <= 1 ? "weekly"
            : "other";
        const used = Math.min(100, Math.max(0, usedPercent));
        return {
          id: kind === "other" ? role : kind,
          kind,
          usedPercent: used,
          remainingPercent: 100 - used,
          resetsAt: Number(window.reset_at) || null
        };
      };
      usage = {
        windows: [
          normalizeWindow(rateLimit.primary_window, "primary"),
          normalizeWindow(rateLimit.secondary_window, "secondary")
        ].filter(Boolean),
        observedAt: updatedAt || now
      };
    }
  } catch {}
  const normalizeThreadKey = (value) => String(value ?? "").replace(/^local:/, "");
  return {
    composer: await (${composerControl.toString()})().catch(() => null),
    permissions: await (${permissionControl.toString()})().catch(() => null),
    activeThreadKey: source?.sidebar ? sidebarActiveThreadKey ?? activeThreadKey : activeThreadKey,
    slots: found.map((slot) => ({
      id: slot.id,
      threadKey: slot.threadKey ?? null,
      title: slot.title ?? slot.thread?.title ?? slot.task?.title ?? null,
      status: slot.status ?? "idle",
      selected: Boolean(slot.selected) || Boolean(
        activeThreadKey && normalizeThreadKey(slot.threadKey) === normalizeThreadKey(activeThreadKey)
      )
    })),
    usage,
    bridgeSnapshot: {
      source: source?.sidebar ? "sidebar" : cacheHit ? "cache" : "discovery",
      durationMs: performance.now() - startedAt
    }
  };
})()`;

function selectMainTarget(targets) {
  const pages = targets.filter((target) =>
    target.type === "page" && target.webSocketDebuggerUrl && target.url?.startsWith("app://")
  );
  return pages.find((target) => {
    try { return new URL(target.url).pathname === "/index.html" && !new URL(target.url).search; }
    catch { return false; }
  }) ?? pages.find((target) => !/avatar-overlay|composition-surface/i.test(target.url || ""));
}

async function fetchJson(url, timeout = 1200) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

async function discoverDebugTarget() {
  if (process.platform === "win32") {
    const port = Number(process.env.CODEX_CDP_PORT || 9222);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid CODEX_CDP_PORT");
    }
    for (const host of ["127.0.0.1", "[::1]"]) {
      try {
        await fetchJson(`http://${host}:${port}/json/version`, 500);
        const target = selectMainTarget(await fetchJson(`http://${host}:${port}/json/list`, 1200));
        if (target?.webSocketDebuggerUrl) return target;
      } catch {}
    }
    throw new Error("Codex is not running with the local debug bridge");
  }
  const { stdout } = await execFileAsync("/bin/ps", ["-axo", "command="], { timeout: 4000 });
  for (const line of stdout.split("\n")) {
    if (!line.includes("--remote-debugging-address=127.0.0.1")) continue;
    const port = Number(line.match(/--remote-debugging-port(?:=|\s+)(\d+)/)?.[1]);
    if (!Number.isInteger(port)) continue;
    try {
      const target = selectMainTarget(await fetchJson(`http://127.0.0.1:${port}/json/list`, 1200));
      if (target?.webSocketDebuggerUrl) return target;
    } catch {}
  }
  throw new Error("Codex is not running with the local debug bridge");
}

export class CodexCdpClient {
  platform = process.platform;
  microphoneActive = false;
  socket = null;
  nextId = 0;
  pending = new Map();
  lastSnapshot = null;
  selectionQueue = Promise.resolve();
  contextMenuQueue = Promise.resolve();
  permissionQueue = Promise.resolve();

  /** @param {import('./permission-control.mjs').PermissionCommand} command */
  controlPermissions(command) {
    const control = async () => {
      await this.connect();
      return this.evaluate(permissionControlExpression(command));
    };
    const operation = this.permissionQueue.then(control, control);
    this.permissionQueue = operation.catch(() => {});
    return operation;
  }

  /** @param {import('./context-menu-control.mjs').ContextMenuAction} action */
  navigateContextMenu(action) {
    const navigate = async () => {
      await this.connect();
      return this.evaluate(contextMenuControlExpression(action));
    };
    const operation = this.contextMenuQueue.then(navigate, navigate);
    this.contextMenuQueue = operation.catch(() => {});
    return operation;
  }

  /** @param {'model'|'reasoning'} kind @param {'left'|'right'} direction */
  adjustComposerSetting(kind, direction) {
    const select = async () => {
      await this.connect();
      return this.evaluate(composerControlExpression(kind, direction));
    };
    const operation = this.selectionQueue.then(select, select);
    this.selectionQueue = operation.catch(() => {});
    return operation;
  }

  async connect() {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    const target = await discoverDebugTarget();
    if (!target?.webSocketDebuggerUrl) throw new Error("Codex main renderer was not found");
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to Codex")), 3000);
      socket.once("open", () => { clearTimeout(timer); resolve(); });
      socket.once("error", reject);
    });
    socket.on("message", (raw) => this.handleMessage(String(raw)));
    socket.on("close", () => this.disconnect());
    socket.on("error", () => this.disconnect());
    this.socket = socket;
    await this.refreshRendererResources();
    await this.evaluate(ENABLE_EXPRESSION);
  }

  async refreshRendererResources() {
    // Resource Timing can be cleared while imported modules remain loaded.
    const { frameTree } = await this.sendCommand("Page.getResourceTree", {});
    const urls = collectRendererScriptUrls(frameTree);
    if (!urls.some((url) => url.includes("/assets/codex-micro-slot-signals-"))) {
      const loaded = new Set();
      const collect = (raw) => {
        try {
          const message = JSON.parse(String(raw));
          if (message.method === "Debugger.scriptParsed" &&
              message.params?.url?.startsWith("app://") &&
              message.params.url.includes("/assets/") &&
              message.params.url.endsWith(".js")) {
            loaded.add(message.params.url);
          }
        } catch {}
      };
      this.socket.on("message", collect);
      try {
        await this.sendCommand("Debugger.enable", {});
        urls.push(...loaded);
      } finally {
        await this.sendCommand("Debugger.disable", {}).catch(() => {});
        this.socket?.off("message", collect);
      }
    }
    await this.evaluate(`(() => {
      const key = Symbol.for("codex-keyboard-renderer-resource-urls");
      globalThis[key] = [...new Set([...(globalThis[key] ?? []), ...${JSON.stringify(urls)}])];
      return true;
    })()`);
  }

  async snapshot() {
    await this.connect();
    try {
      try {
        const useSidebar = this.platform === "win32" && this.lastSnapshot?.bridgeSnapshot?.source === "sidebar";
        this.lastSnapshot = await this.evaluate(snapshotExpression(useSidebar));
      } catch (error) {
        if (!/Codex Micro slot (signals are not loaded|store was not found)/.test(error.message)) throw error;
        await this.refreshRendererResources();
        this.lastSnapshot = await this.evaluate(snapshotExpression(this.platform === "win32"));
      }
      return this.lastSnapshot;
    } catch (error) {
      this.disconnect();
      throw error;
    }
  }

  async clickAgent(slot) {
    await this.connect();
    const snapshot = this.lastSnapshot ?? await this.snapshot();
    const agent = snapshot.slots[slot];
    if (!agent?.threadKey) throw new Error(`Agent slot ${slot + 1} is empty`);
    return this.clickThreadKey(agent.threadKey, slot);
  }

  async clickThread(threadId, slot = 0) {
    await this.connect();
    return this.clickThreadKey(localThreadKey(threadId), slot);
  }

  async clickThreadKey(threadKey, slot) {
    if (this.platform === "win32" && this.lastSnapshot?.bridgeSnapshot?.source === "sidebar") {
      return this.activateThread(threadKey);
    }
    // Use the native HID path first. On Windows the renderer may acknowledge
    // that event without navigating, so wait for the sidebar fallback too.
    let dispatched = false;
    try {
      await this.dispatchAgent(slot, threadKey, 1);
      dispatched = true;
    } catch {}
    if (this.platform === "win32") {
      if (dispatched) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        try { await this.dispatchAgent(slot, threadKey, 0); } catch {}
      }
      await this.activateThread(threadKey);
      return;
    }
    if (dispatched) {
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 35));
        await this.dispatchAgent(slot, threadKey, 0);
        await this.activateThread(threadKey);
      })().catch(() => {});
      return;
    }
    await this.activateThread(threadKey);
  }

  async dispatchAgent(slot, threadKey, act) {
    return this.dispatchMicroMessage({
      type: "codex-micro-hid-event",
      event: { key: `AG0${slot}`, act, slot, threadKey }
    }, "codex-micro-hid-event");
  }

  async dispatchAction(key, act) {
    return this.dispatchMicroMessage({
      type: "codex-micro-hid-event",
      event: { key, act, slot: null, threadKey: null }
    }, "codex-micro-hid-event");
  }

  async dispatchNamedAction(action, pressed) {
    if (action === "mic" && this.platform === "win32") {
      if (!pressed) return true;
      const nextActive = !this.microphoneActive;
      await this.dispatchMicroMessage({
        type: nextActive
          ? "codex-micro-push-to-talk-start"
          : "codex-micro-push-to-talk-stop"
      }, nextActive
        ? "codex-micro-push-to-talk-start"
        : "codex-micro-push-to-talk-stop");
      this.microphoneActive = nextActive;
      return true;
    }
    const key = MICRO_ACTION_KEYS[action];
    if (key) return this.dispatchAction(key, pressed ? 1 : 0);
    if (!RENDERER_ACTIONS.has(action)) {
      throw new Error(`Unsupported Codex bridge action: ${action}`);
    }
    if (!pressed) return true;
    return this.dispatchRendererAction(action);
  }

  async dispatchRendererAction(action) {
    await this.connect();
    const invoked = await this.evaluate(rendererActionExpression(action));
    if (!invoked) throw new Error(`Codex ${action} action is not available`);
    return true;
  }

  async dispatchComposerSteer() {
    await this.connect();
    const clicked = await this.evaluate(composerSteerExpression());
    if (!clicked) throw new Error("Codex Steer action is not available");
  }

  async dispatchJoystick(direction, distance) {
    const angle = { up: 0.75, right: 0, down: 0.25, left: 0.5 }[direction];
    if (angle === undefined) throw new Error(`Unknown joystick direction: ${direction}`);
    return this.dispatchMicroMessage({
      type: "codex-micro-joystick-event",
      event: { angle, distance }
    }, "codex-micro-joystick-event");
  }

  async dispatchMicroMessage(message, requiredHandler) {
    return this.evaluate(`(async () => {
      const cacheKey = Symbol.for("codex-keyboard-micro-bus");
      const isMicroBus = (candidate) =>
        candidate && candidate.handlers instanceof Map &&
        (
          candidate.handlers.has(${JSON.stringify(requiredHandler)}) ||
          [...candidate.handlers.keys()].some((key) => String(key).startsWith("codex-micro-"))
        ) &&
        (
          typeof candidate.dispatchHostMessage === "function" ||
          typeof candidate.dispatchMessage === "function"
        );
      let bus = globalThis[cacheKey];
      if (!isMicroBus(bus)) {
        const urls = (${rendererResourceUrls.toString()})();
        const resolveRspackRuntime = ${resolveRspackRuntime.toString()};
        const rspackRuntime = await resolveRspackRuntime({ urls, importNamespace: (url) => import(url) });
        const resolveMicroBus = ${resolveMicroBus.toString()};
        bus = await resolveMicroBus({
          cachedBus: null,
          urls,
          importNamespace: (url) => import(url),
          rspackRuntime
        });
        if (isMicroBus(bus)) {
          globalThis[cacheKey] = bus;
        } else {
          bus = null;
        }
      }
      if (!bus) throw new Error("Codex Micro event bus was not found");
      const dispatch = bus.dispatchHostMessage ?? bus.dispatchMessage;
      if ((bus.handlers.get(${JSON.stringify(requiredHandler)})?.size ?? 0) === 0) {
        dispatch.call(bus, ${JSON.stringify(DEVICE_STATE)});
      }
      // Never put Micro handler discovery on the physical key hot path. The
      // native event is dispatched immediately; clickAgent keeps a DOM
      // activation fallback in the background in case Codex has not installed
      // its handler yet.
      dispatch.call(bus, ${JSON.stringify(message)});
      return true;
    })()`);
  }

  async activateThread(threadKey) {
    return this.evaluate(`(async () => {
      const key = ${JSON.stringify(threadKey)};
      const normalize = (value) => String(value ?? "").replace(/^local:/, "");
      const current = () => document.querySelector("[data-app-action-sidebar-thread-id][data-app-action-sidebar-thread-active=true]")
        ?.getAttribute("data-app-action-sidebar-thread-id")
        ?? document.querySelector("[data-above-composer-conversation-id]")
          ?.getAttribute("data-above-composer-conversation-id");
      if (normalize(current()) === normalize(key)) return true;
      const item = [...document.querySelectorAll("[data-app-action-sidebar-thread-id]")]
        .find((el) => normalize(el.getAttribute("data-app-action-sidebar-thread-id")) === normalize(key));
      if (!item) throw new Error("Task is not loaded in the Codex sidebar");
      const pinLabels = new Set(${JSON.stringify(PIN_ACTION_LABELS)});
      const isPinControl = (element) =>
        element.matches(
          "[data-app-action-sidebar-thread-pin],[data-app-action-sidebar-thread-unpin]"
        ) || [
          element.getAttribute("aria-label"),
          element.getAttribute("title")
        ].some((label) => pinLabels.has(label));
      const isTaskNavigation =
        item.matches("[data-app-action-sidebar-thread-id][role=button]") ||
        item.matches("a[data-app-action-sidebar-thread-id][href]");
      const button = item.matches("[data-app-action-sidebar-thread-row]")
        ? item.querySelector("button[data-interactive-row-button]") : null;
      const target = button ?? (isTaskNavigation ? item : null);
      if (!target || isPinControl(item) || isPinControl(target)) {
        throw new Error("Task navigation control is not available");
      }
      target.click();
      return true;
    })()`);
  }

  evaluate(expression) {
    return this.sendCommand("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
  }

  sendCommand(method, params) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Codex bridge is disconnected"));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Codex runtime response timed out"));
      }, 7000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({
        id,
        method,
        params
      }));
    });
  }

  handleMessage(raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) return pending.reject(new Error(message.error.message));
    if (message.result?.exceptionDetails) {
      return pending.reject(new Error(
        message.result.exceptionDetails.exception?.description
        ?? message.result.exceptionDetails.text
        ?? "Codex evaluation failed"
      ));
    }
    pending.resolve(pending.method === "Runtime.evaluate"
      ? message.result?.result?.value
      : message.result);
  }

  disconnect() {
    const socket = this.socket;
    this.socket = null;
    this.lastSnapshot = null;
    if (socket?.readyState === WebSocket.OPEN) socket.close();
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("Codex bridge disconnected"));
    }
    this.pending.clear();
  }
}
