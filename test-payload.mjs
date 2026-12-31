import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";

import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const payloadSrc = fs.readFileSync(path.join(here, "payload.js"), "utf8");

function makeHarness(tmpDir) {
  const factory = new Function(`${payloadSrc}\nreturn __installQoderSessionEffort;`)();
  const sentByWc = new Map();
  class WCClass {
    constructor(id) {
      this.id = id;
      this.destroyed = false;
      sentByWc.set(id, []);
    }
    send(channel, data) {
      sentByWc.get(this.id).push({ channel, data: structuredClone(data) });
    }
    isDestroyed() { return this.destroyed; }
  }

  const globalPrefs = [
    { modelKey: "m1", visible: true, contextWindow: 640000, reasoningEffort: "high" },
    { modelKey: "m2", visible: true, contextWindow: 1000000, reasoningEffort: "medium" },
  ];
  let globalStore = structuredClone(globalPrefs);
  const nativeSaveLog = [];

  const agentService = {
    modelPolicyService: { snapshot: { accountId: "acc-123", preferences: globalStore } },
    async getModelPreferences() {
      await new Promise(r => setTimeout(r, 1));
      return structuredClone(globalStore);
    },
    async saveModelPreferences(arg) {
      nativeSaveLog.push(structuredClone(arg));
      if (arg.changes) {
        for (const c of arg.changes) {
          const p = globalStore.find(x => x.modelKey === c.modelKey);
          if (p) Object.assign(p, c.patch);
        }
      }
      return structuredClone(globalStore);
    },
  };

  class FakeChatSession {
    constructor(sessionId) {
      this.options = { sessionId };
      this.activeModelPolicy = { model: "m1", reasoningEffortOverride: "high" };
    }
    resolveModelPolicy(policy, request) {
      const params = {};
      if (policy.contextWindowOverride != null) params.contextWindow = policy.contextWindowOverride;
      if (policy.reasoningEffortOverride != null) params.reasoningEffort = policy.reasoningEffortOverride;
      return { model: policy.model, parameters: params };
    }
  }

  let currentD8n = origD8n;
  function origD8n(ipcMainObj, runtimeSvc, svc) {
    ipcMainObj.handle("chat-model-preference:get", () => svc.getModelPreferences());
    ipcMainObj.handle("chat-model-preference:save", (ev, payload) => {
      if (!payload || !Array.isArray(payload.changes)) throw new Error("invalid payload");
      return svc.saveModelPreferences(payload);
    });
    ipcMainObj.handle("chatSessions.get", (ev, arg) => ({ sessionId: arg.session.sessionId }));
    ipcMainObj.handle("chatSessions.setModel", (ev, arg) => ({ model: arg.model }));
  }

  const map = new Map();
  const ipcMain = {
    _invokeHandlers: map,
    handle(channel, fn) {
      if (map.has(channel)) throw new Error("duplicate handler " + channel);
      map.set(channel, fn);
    },
    async invoke(channel, sender, ...args) {
      const fn = map.get(channel);
      if (!fn) throw new Error("no handler " + channel);
      return fn({ sender, senderFrame: {} }, ...args);
    },
  };

  // Pre-existing handler registered BEFORE patch runs (tests _invokeHandlers wrapping)
  ipcMain.handle("chatSessions.earlyGet", (ev, arg) => ({ sessionId: arg.session.sessionId }));

  const ok = factory({
    fs,
    path,
    AlsClass: AsyncLocalStorage,
    ipcMain,
    webContentsClass: WCClass,
    app: { getPath: () => tmpDir },
    chatSessionClass: FakeChatSession,
    d8nRef: {
      get: () => currentD8n,
      set: (fn) => { currentD8n = fn; },
    },
  });
  assert.equal(ok, true, "install returned true");

  // Simulate startup invoking wrapped d8n (as Qoder does in async bootstrap)
  currentD8n(ipcMain, {}, agentService);

  return { ipcMain, agentService, WCClass, FakeChatSession, sentByWc, globalStore: () => globalStore, nativeSaveLog, tmpDir };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------- Scenario run ----------
const h = makeHarness(fs.mkdtempSync(path.join(os.tmpdir(), "qoder-se-test1-")));
const wc1 = new h.WCClass(101);
const wc2 = new h.WCClass(102);

// 1. Open session A in window 1 (triggers chatSessions.get with session.sessionId), including pre-existing wrapped handler
await h.ipcMain.invoke("chatSessions.earlyGet", wc1, { session: { sessionId: "A" } });
await h.ipcMain.invoke("chatSessions.get", wc1, { session: { sessionId: "A" } });

// 2. Initial get for session A -> global default high
const prefsA0 = await h.ipcMain.invoke("chat-model-preference:get", wc1);
assert.equal(prefsA0.find(p => p.modelKey === "m1").reasoningEffort, "high");

// 3. Set m1 = max in session A via native menu payload
const saveResA = await h.ipcMain.invoke("chat-model-preference:save", wc1, { changes: [{ modelKey: "m1", patch: { reasoningEffort: "max" } }] });
assert.equal(saveResA.find(p => p.modelKey === "m1").reasoningEffort, "max");
assert.equal(h.globalStore().find(p => p.modelKey === "m1").reasoningEffort, "high", "global store must NOT be polluted by session A");

// 4. Open session B in window 2 and set m1 = low
await h.ipcMain.invoke("chatSessions.get", wc2, { session: { sessionId: "B" } });
const prefsB0 = await h.ipcMain.invoke("chat-model-preference:get", wc2);
assert.equal(prefsB0.find(p => p.modelKey === "m1").reasoningEffort, "high", "session B keeps global default");
await h.ipcMain.invoke("chat-model-preference:save", wc2, { changes: [{ modelKey: "m1", patch: { reasoningEffort: "low" } }] });

// 5. Switch window 1 from session A to session B -> should see B's low, and receives broadcast event with merged prefs
await h.ipcMain.invoke("chatSessions.setModel", wc1, { session: { sessionId: "B" }, model: "m2" });
const prefsW1AfterSwitch = await h.ipcMain.invoke("chat-model-preference:get", wc1);
assert.equal(prefsW1AfterSwitch.find(p => p.modelKey === "m1").reasoningEffort, "low", "window 1 now viewing session B shows B effort");

await sleep(800);
const pushesW1 = h.sentByWc.get(101).filter(m => m.channel === "chat-model-preference:changed");
assert.ok(pushesW1.length > 0, "window 1 received chat-model-preference:changed push on switch");
const lastPushW1 = pushesW1[pushesW1.length - 1].data;
assert.equal(lastPushW1.accountId, "acc-123");
assert.equal(lastPushW1.preferences.find(p => p.modelKey === "m1").reasoningEffort, "low");

// 6. Native global broadcast from elsewhere (e.g. settings changed m2 visibility) -> per-window merge preserved
wc1.send("chat-model-preference:changed", { scope: "local", accountId: "acc-123", preferences: h.globalStore() });
// Send via prototype wrapper explicitly to test broadcast interception
const protoBroadcast = Object.getPrototypeOf(wc1).send;
// Simulate native broadcast loop over windows:
for (const w of [wc1, wc2]) {
  Object.getPrototypeOf(w).send.call(w, "chat-model-preference:changed", { scope: "local", accountId: "acc-123", preferences: h.globalStore() });
}
const nativeW1Msgs = h.sentByWc.get(101).slice(-1)[0].data.preferences;
const nativeW2Msgs = h.sentByWc.get(102).slice(-1)[0].data.preferences;
assert.equal(nativeW1Msgs.find(p => p.modelKey === "m1").reasoningEffort, "low");
assert.equal(nativeW2Msgs.find(p => p.modelKey === "m1").reasoningEffort, "low", "window 2 (session B) gets session B effort even on global broadcast");

// 7. Switch window 1 back to session A -> gets max, and m2 (unset per session) uses global default medium
await h.ipcMain.invoke("chatSessions.get", wc1, { session: { sessionId: "A" } });
const backA = await h.ipcMain.invoke("chat-model-preference:get", wc1);
assert.equal(backA.find(p => p.modelKey === "m1").reasoningEffort, "max");
assert.equal(backA.find(p => p.modelKey === "m2").reasoningEffort, "medium");

// 8. Non-effort patch (visible) still goes to native global store while session effort preserved in response
const mixedRes = await h.ipcMain.invoke("chat-model-preference:save", wc1, { changes: [{ modelKey: "m2", patch: { visible: false } }] });
assert.equal(h.globalStore().find(p => p.modelKey === "m2").visible, false, "visible change written globally");
assert.equal(h.globalStore().find(p => p.modelKey === "m1").reasoningEffort, "high", "global m1 effort untouched");
assert.equal(mixedRes.find(p => p.modelKey === "m1").reasoningEffort, "max", "response still reflects session effort");

// 9. Execution path: resolveModelPolicy per session & title protection
const sessA = new h.FakeChatSession("A");
const resA = await sessA.resolveModelPolicy({ model: "m1", reasoningEffortOverride: "high" }, { purpose: "main" });
assert.equal(resA.parameters.reasoningEffort, "max");
assert.equal(sessA.activeModelPolicy.reasoningEffortOverride, "max", "frozen policy override synced for log consistency");

const sessB = new h.FakeChatSession("B");
const resB = await sessB.resolveModelPolicy({ model: "m1", reasoningEffortOverride: "high" }, { purpose: "main" });
assert.equal(resB.parameters.reasoningEffort, "low");

const resTitle = await sessA.resolveModelPolicy({ model: "m1", reasoningEffortOverride: "high" }, { purpose: "title" });
assert.equal(resTitle.parameters.reasoningEffort, "high", "title purpose not overridden here (native forces none downstream)");

const sessC = new h.FakeChatSession("C");
const resC = await sessC.resolveModelPolicy({ model: "m1", reasoningEffortOverride: "high" }, { purpose: "main" });
assert.equal(resC.parameters.reasoningEffort, "high", "session without custom effort keeps global frozen policy");

// 10. Subagent with different model does NOT get single-key fallback from session A
const resSub = await sessA.resolveModelPolicy({ model: "m2", reasoningEffortOverride: "medium" }, { purpose: "subagent" }, "bundled-only", "subagent");
assert.equal(resSub.parameters.reasoningEffort, "medium", "subagent different model untouched");

// 11. Clear session A override via null patch -> falls back to global
await h.ipcMain.invoke("chat-model-preference:save", wc1, { changes: [{ modelKey: "m1", patch: { reasoningEffort: null } }] });
const afterClear = await h.ipcMain.invoke("chat-model-preference:get", wc1);
assert.equal(afterClear.find(p => p.modelKey === "m1").reasoningEffort, "high", "null effort clears session override");

// 12. Persistence across restart (new harness reading same store file)
await h.ipcMain.invoke("chat-model-preference:save", wc1, { changes: [{ modelKey: "m1", patch: { reasoningEffort: "max" } }] });
const h2 = makeHarness(h.tmpDir);
const wc3 = new h2.WCClass(201);
await h2.ipcMain.invoke("chatSessions.get", wc3, { session: { sessionId: "A" } });
const reloaded = await h2.ipcMain.invoke("chat-model-preference:get", wc3);
assert.equal(reloaded.find(p => p.modelKey === "m1").reasoningEffort, "max", "session effort persists across restart");
const sessA2 = new h2.FakeChatSession("A");
const resA2 = await sessA2.resolveModelPolicy({ model: "m1", reasoningEffortOverride: "high" }, { purpose: "main" });
assert.equal(resA2.parameters.reasoningEffort, "max", "execution override persists across restart");

console.log("ALL 12 SCENARIO GROUPS PASSED ✔");
// 13. Mixed changes (visible + contextWindow + reasoningEffort) in one save like settings dialog
const mixedBatch = await h2.ipcMain.invoke("chat-model-preference:save", wc3, {
  changes: [
    { modelKey: "m1", patch: { reasoningEffort: "medium" } },
    { modelKey: "m2", patch: { visible: true, contextWindow: 128000 } },
  ],
});
assert.equal(h2.globalStore().find(p => p.modelKey === "m1").reasoningEffort, "high", "batch effort did not touch global m1");
assert.equal(h2.globalStore().find(p => p.modelKey === "m2").contextWindow, 128000, "batch contextWindow updated globally");
assert.equal(mixedBatch.find(p => p.modelKey === "m1").reasoningEffort, "medium", "session m1 updated to medium in response");
assert.equal(mixedBatch.find(p => p.modelKey === "m2").contextWindow, 128000, "response shows global contextWindow update");
const execAfterBatch = await new h2.FakeChatSession("A").resolveModelPolicy({ model: "m1", reasoningEffortOverride: "high" }, { purpose: "main" });
assert.equal(execAfterBatch.parameters.reasoningEffort, "medium", "execution matches batch-updated session effort");

console.log("BATCH MIXED SCENARIO ALSO PASSED ✔");

fs.rmSync(h.tmpDir, { recursive: true, force: true });


// 14. BYOK result without parameters field + sessionId from request when options lacks it
const bareRes = await sessA.resolveModelPolicy({ model: "m1", reasoningEffortOverride: null }, { purpose: "main" });
assert.equal(bareRes.parameters.reasoningEffort, "max", "bare BYOK result gets parameters.reasoningEffort added");
const sessNoOpt = new h.FakeChatSession(undefined);
sessNoOpt.options = {};
const reqSidRes = await sessNoOpt.resolveModelPolicy({ model: "m1", reasoningEffortOverride: "high" }, { purpose: "main", sessionId: "A" });
assert.equal(reqSidRes.parameters.reasoningEffort, "max", "request.sessionId fallback works");
console.log("EXTRA BYOK BARE RESULT & request.sessionId CASES PASSED ✔");

// Prompt slim scenarios: preset replaced with slim body + append preserved; plugin MCP/plugins filtered; custom strings & non-qodercli presets untouched
{
  const promptSlimSrc = fs.readFileSync(path.join(here, "prompt-slim.js"), "utf8");
  const api = new Function(`${promptSlimSrc}\nreturn { __installQoderPromptSlim, __qpsTransformSessionOptions };`)();
  class FakeAgentService {
    constructor() { this.seen = null; }
    async createSessionInternal(t, extra) { this.seen = { t, extra }; return { ok: true, t }; }
  }
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "qps-log-")), "prompt-slim-test.log");
  class FakeRuntime {
    async create(opts) { return { request: opts, isBasicChat: () => false, extraFlag: 7 }; }
  }
  const mkDeps = () => ({
    qoderAgentServiceClassRef: { get: () => FakeAgentService },
    createRequestRuntimeClassRef: { get: () => FakeRuntime },
    fs, logPath,
  });
  assert.equal(api.__installQoderPromptSlim(mkDeps()), true);
  assert.equal(api.__installQoderPromptSlim(mkDeps()), true, "idempotent install");
  const svc = new FakeAgentService();
  const presetInput = Object.freeze({
    systemPrompt: Object.freeze({ type: "preset", preset: "qodercli", append: "DESKTOP APPEND BLOCK" }),
    mcpServers: {
      "plugin:office-pdf:office-pdf": {}, "plugin:sites:qoder_sites": {}, "plugin:qoder-qmind:qoder-qmind": {},
      "plugin:Canvas:artifacts": {}, "plugin:knowledge-wiki:repowiki": {}, "agent-vscreen": { url: "http://x" }, builtin: {},
    },
    allowedMcpServerNames: ["plugin:office-pdf:office-pdf", "agent-vscreen", "builtin"],
    plugins: [
      { type: "local", path: "C:\\Users\\x\\resources\\extensions\\qoder.office\\dist\\office-pdf" },
      { type: "local", path: "C:/Users/x/resources/extensions/qoder.sites/dist/plugin" },
      { type: "local", path: "C:/Users/x/resources/extensions/qoder.qmind/cli/qoder-qmind" },
      { type: "local", path: "C:/Users/x/resources/extensions/qoder.canvas/cli/canvas" },
      { type: "local", path: "C:/Users/x/resources/extensions/qoder.knowledge.wiki/cli/qoder-repowiki" },
      { type: "local", path: "C:/Users/x/.qoder-cn/plugins/keep-me" },
    ],
    tools: ["Read", "Bash"],
  });
  const r = await svc.createSessionInternal(presetInput);
  assert.equal(r.ok, true);
  assert.equal(presetInput.systemPrompt.type, "preset", "frozen input not mutated");
  assert.equal(typeof r.t.systemPrompt, "string");
  for (const keep of ["# System", "# Doing tasks", "# Using your tools", "# Context management", "IMPORTANT:", "DESKTOP APPEND BLOCK"]) assert.ok(r.t.systemPrompt.includes(keep), "keeps " + keep);
  for (const drop of ["subagent_type=Explore", "Before your first tool call", "start the dev server", "When you use a pronoun"]) assert.ok(!r.t.systemPrompt.includes(drop), "drops " + drop);
  assert.deepEqual(Object.keys(r.t.mcpServers).sort(), ["agent-vscreen", "builtin"]);
  assert.deepEqual(r.t.allowedMcpServerNames, ["agent-vscreen", "builtin"]);
  assert.deepEqual(r.t.plugins.map(p => p.path), ["C:/Users/x/.qoder-cn/plugins/keep-me"]);
  assert.deepEqual(r.t.tools, ["Read", "Bash"]);

  const bareSlim = api.__qpsTransformSessionOptions({ systemPrompt: { type: "preset", preset: "qodercli" } }).systemPrompt;
  assert.ok(bareSlim.length > 6000 && bareSlim.length < 7500, "slim prompt size in 6k..7.5k chars: " + bareSlim.length);

  const customStr = { systemPrompt: "CUSTOM AGENT INSTRUCTIONS", mcpServers: { "plugin:office-pdf:office-pdf": {} } };
  const r2 = await svc.createSessionInternal(customStr, "second-arg");
  assert.equal(r2.t.systemPrompt, "CUSTOM AGENT INSTRUCTIONS", "custom agent string prompt untouched");
  assert.equal(svc.seen.extra, "second-arg", "extra positional args preserved");
  assert.ok(!("plugin:office-pdf:office-pdf" in r2.t.mcpServers), "plugin MCP still filtered on custom sessions");
  const otherPreset = { systemPrompt: { type: "preset", preset: "other" } };
  const r3 = await svc.createSessionInternal(otherPreset);
  assert.equal(r3.t.systemPrompt.preset, "other", "non-qodercli preset untouched");
  const rt = new FakeRuntime();
  const rtOut = await rt.create(presetInput);
  assert.equal(typeof rtOut.request.systemPrompt, "string", "iVr.create wrapper rewrites result.request.systemPrompt");
  assert.ok(!("plugin:office-pdf:office-pdf" in rtOut.request.mcpServers), "iVr.create wrapper filters plugin mcpServers");
  assert.equal(rtOut.extraFlag, 7, "sibling fields on create result preserved");
  assert.equal(typeof rtOut.isBasicChat, "function", "function fields on create result preserved");
  assert.ok(fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("install wrappedCount=2"), "install log written with both wrappers");

  console.log("PROMPT SLIM SCENARIOS PASSED ✔ (base chars=" + bareSlim.length + ")");
}
