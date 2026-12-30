function __installQoderSessionEffort(deps) {
  const { fs, path, AlsClass, ipcMain, webContentsClass, app, chatSessionClass, d8nRef } = deps;
  const logError = (msg, err) => {
    try { console.error("[sess-effort] " + msg, err || ""); } catch {}
    try {
      const dir = app.getPath("userData");
      fs.appendFileSync(path.join(dir, "session-reasoning-effort.log"), new Date().toISOString() + " " + msg + " " + String(err && err.stack || err || "") + "\n");
    } catch {}
  };
  try {
    const als = new AlsClass();
    const storeFile = path.join(app.getPath("userData"), "session-reasoning-effort.json");
    let sessions = {};
    try {
      if (fs.existsSync(storeFile)) {
        const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
          sessions = parsed.sessions;
        }
      }
    } catch (e) {
      try { fs.renameSync(storeFile, storeFile + ".corrupt-" + Date.now()); } catch {}
      sessions = {};
      logError("store load failed, reset", e);
    }

    const saveStore = () => {
      try {
        const tmp = storeFile + "." + process.pid + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessions }), "utf8");
        fs.renameSync(tmp, storeFile);
      } catch (e) { logError("store save failed", e); }
    };

    const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

    function mergePrefs(prefs, sid) {
      try {
        if (!sid || !Array.isArray(prefs)) return prefs;
        const entry = sessions[sid];
        if (!entry || typeof entry !== "object") return prefs;
        return prefs.map(p => (p && typeof p.modelKey === "string" && hasOwn(entry, p.modelKey) && entry[p.modelKey])
          ? Object.assign({}, p, { reasoningEffort: entry[p.modelKey] })
          : p);
      } catch { return prefs; }
    }

    function lookupEffort(sid, modelKey, mode) {
      if (!sid) return null;
      const entry = sessions[sid];
      if (!entry) return null;
      const exact = entry[modelKey];
      if (typeof exact === "string" && exact) return exact;
      if (mode === "turn") {
        const keys = Object.keys(entry).filter(k => typeof entry[k] === "string" && entry[k]);
        if (keys.length === 1) return entry[keys[0]];
      }
      return null;
    }

    function extractSidFromArgs(args) {
      try {
        const n = Math.min(args.length, 4);
        for (let i = 0; i < n; i++) {
          const a = args[i];
          if (!a || typeof a !== "object" || Array.isArray(a)) continue;
          if (typeof a.sessionId === "string" && a.sessionId) return a.sessionId;
          if (a.session && typeof a.session === "object" && typeof a.session.sessionId === "string" && a.session.sessionId) return a.session.sessionId;
        }
      } catch {}
      return null;
    }

    const wcSession = new Map();
    let cachedOrigGet = null;
    let cachedSvc = null;
    let snapshotHolderKey = null;
    let lastAccountId = null;

    function findAccountId() {
      if (lastAccountId) return lastAccountId;
      try {
        if (cachedSvc) {
          if (snapshotHolderKey && cachedSvc[snapshotHolderKey]?.snapshot?.accountId) {
            return cachedSvc[snapshotHolderKey].snapshot.accountId;
          }
          for (const k of Object.getOwnPropertyNames(cachedSvc)) {
            const v = cachedSvc[k];
            if (v && typeof v === "object" && v.snapshot && typeof v.snapshot.accountId === "string" && v.snapshot.accountId) {
              snapshotHolderKey = k;
              return v.snapshot.accountId;
            }
          }
        }
      } catch {}
      return null;
    }

    function schedulePushPrefs(sender, sid) {
      const push = async () => {
        try {
          if (!cachedOrigGet || !sender || sender.isDestroyed()) return;
          const accountId = findAccountId();
          if (!accountId) return;
          if (wcSession.get(sender.id) !== sid) return;
          const base = await cachedOrigGet();
          if (!sender.isDestroyed() && wcSession.get(sender.id) === sid) {
            sender.send("chat-model-preference:changed", { scope: "local", accountId, preferences: mergePrefs(base, sid) });
          }
        } catch (e) { logError("push prefs failed", e); }
      };
      setTimeout(push, 120);
      setTimeout(push, 700);
    }

    function updateWcSession(sender, sid) {
      if (!sender || typeof sender.id !== "number" || !sid) return;
      const prev = wcSession.get(sender.id);
      wcSession.set(sender.id, sid);
      if (prev !== sid) schedulePushPrefs(sender, sid);
    }

    function wrapIpcListener(fn) {
      if (typeof fn !== "function" || fn.__seSessionEffortWrapped) return fn;
      const wrapped = function (event, ...rest) {
        try {
          const sender = event && event.sender;
          const sidArg = extractSidFromArgs(Array.prototype.slice.call(arguments, 1));
          if (sender && typeof sender.id === "number") {
            if (sidArg) updateWcSession(sender, sidArg);
            const effSid = sidArg || wcSession.get(sender.id) || null;
            return als.run({ sessionId: effSid }, () => fn.apply(this, arguments));
          }
        } catch (e) { logError("ipc wrap error", e); }
        return fn.apply(this, arguments);
      };
      Object.defineProperty(wrapped, "__seSessionEffortWrapped", { value: true, enumerable: false });
      return wrapped;
    }

    // 1. IPC layer: attach ALS context (sessionId) and track current session per webContents
    try {
      if (ipcMain && typeof ipcMain.handle === "function") {
        const origHandle = ipcMain.handle.bind(ipcMain);
        ipcMain.handle = function (channel, listener) {
          return origHandle(channel, wrapIpcListener(listener));
        };
        const map = ipcMain._invokeHandlers;
        if (map && typeof map.forEach === "function" && typeof map.set === "function") {
          const entries = [];
          map.forEach((fn, ch) => entries.push([ch, fn]));
          for (const [ch, fn] of entries) {
            if (typeof fn === "function" && !fn.__seSessionEffortWrapped) map.set(ch, wrapIpcListener(fn));
          }
        }
      }
    } catch (e) { logError("patch ipcMain failed", e); }

    // 2. Outgoing model-preference broadcasts: merge per receiving window's session and learn accountId
    try {
      const wcProto = webContentsClass && webContentsClass.prototype;
      if (wcProto && typeof wcProto.send === "function" && !wcProto.send.__seSessionEffortWrapped) {
        const origSend = wcProto.send;
        const wrappedSend = function () {
          const args = Array.prototype.slice.call(arguments);
          try {
            if (args[0] === "chat-model-preference:changed" && args[1] && args[1].scope === "local") {
              if (typeof args[1].accountId === "string" && args[1].accountId) lastAccountId = args[1].accountId;
              const sid = wcSession.get(this.id);
              if (sid && Array.isArray(args[1].preferences)) {
                args[1] = Object.assign({}, args[1], { preferences: mergePrefs(args[1].preferences, sid) });
              }
            }
          } catch (e) { logError("send wrap error", e); }
          return origSend.apply(this, args);
        };
        Object.defineProperty(wrappedSend, "__seSessionEffortWrapped", { value: true, enumerable: false });
        wcProto.send = wrappedSend;
      }
    } catch (e) { logError("patch webContents.send failed", e); }

    // 3. Agent service preference read/write: route reasoningEffort to per-session store
    function patchService(svc) {
      if (!svc || svc.__seSessionEffortPatched) return;
      if (typeof svc.getModelPreferences !== "function" || typeof svc.saveModelPreferences !== "function") {
        logError("service methods missing on agentService", typeof svc.getModelPreferences + "/" + typeof svc.saveModelPreferences);
        return;
      }
      const origGet = svc.getModelPreferences.bind(svc);
      const origSave = svc.saveModelPreferences.bind(svc);
      cachedOrigGet = origGet;
      cachedSvc = svc;

      svc.getModelPreferences = async function (...args) {
        const res = await origGet(...args);
        const sid = als.getStore() && als.getStore().sessionId;
        return sid ? mergePrefs(res, sid) : res;
      };

      svc.saveModelPreferences = async function (arg, ...rest) {
        const sid = als.getStore() && als.getStore().sessionId;
        if (!sid || !arg || !Array.isArray(arg.changes)) {
          return origSave(arg, ...rest);
        }
        const effortChanges = [];
        const otherChanges = [];
        for (const c of arg.changes) {
          if (c && c.patch && typeof c.patch === "object" && hasOwn(c.patch, "reasoningEffort")) {
            effortChanges.push(c);
          } else {
            otherChanges.push(c);
          }
        }
        const nextSessions = Object.assign({}, sessions);
        if (effortChanges.length > 0) {
          const sessMap = Object.assign({}, nextSessions[sid] || {});
          for (const c of effortChanges) {
            if (!c || typeof c.modelKey !== "string" || !c.modelKey) continue;
            const v = c.patch.reasoningEffort;
            if (v === null) {
              delete sessMap[c.modelKey];
            } else if (typeof v === "string" && v.trim().length > 0 && v.length <= 128) {
              sessMap[c.modelKey] = v;
            }
          }
          if (Object.keys(sessMap).length > 0) nextSessions[sid] = sessMap;
          else delete nextSessions[sid];
        }

        if (otherChanges.length > 0) {
          await origSave(Object.assign({}, arg, { changes: otherChanges }), ...rest);
        }
        sessions = nextSessions;
        if (effortChanges.length > 0) saveStore();
        return mergePrefs(await origGet(), sid);
      };

      Object.defineProperty(svc, "__seSessionEffortPatched", { value: true, enumerable: false });
    }

    // 4. Wrap d8n before startup invokes it so we receive the real agentService instance
    try {
      if (d8nRef && typeof d8nRef.get === "function" && typeof d8nRef.set === "function") {
        const origD8n = d8nRef.get();
        if (typeof origD8n === "function" && !origD8n.__seSessionEffortWrapped) {
          const wrappedD8n = function (ipcObj, runtimeSvc, agentSvc) {
            try { patchService(agentSvc); } catch (e) { logError("patchService failed", e); }
            return origD8n.apply(this, arguments);
          };
          Object.defineProperty(wrappedD8n, "__seSessionEffortWrapped", { value: true, enumerable: false });
          d8nRef.set(wrappedD8n);
        }
      }
    } catch (e) { logError("patch d8n failed", e); }

    // 5. Execution path: override parameters.reasoningEffort per sessionId
    try {
      const P = chatSessionClass && chatSessionClass.prototype;
      if (!P || typeof P.resolveModelPolicy !== "function") throw new Error("resolveModelPolicy missing on ChatSession prototype");
      const origResolve = P.resolveModelPolicy;
      if (!origResolve.__seSessionEffortWrapped) {
        const wrappedResolve = function (policy, request, cliPolicy, mode) {
          const out = origResolve.apply(this, arguments);
          const applyEff = (res) => {
            try {
              const purpose = (request && request.purpose) || (policy && policy.purpose);
              if (!res || typeof res !== "object" || purpose === "title") return res;
              const sid = (this.options && this.options.sessionId) || (request && request.sessionId);
              const m = mode === undefined ? "turn" : mode;
              const eff = lookupEffort(sid, policy && policy.model, m);
              if (!eff) return res;
              if (this.activeModelPolicy && typeof this.activeModelPolicy === "object" && this.activeModelPolicy.reasoningEffortOverride !== eff) {
                try {
                  if (!Object.isFrozen(this.activeModelPolicy)) this.activeModelPolicy.reasoningEffortOverride = eff;
                  else this.activeModelPolicy = Object.assign({}, this.activeModelPolicy, { reasoningEffortOverride: eff });
                } catch { try { this.activeModelPolicy = Object.assign({}, this.activeModelPolicy, { reasoningEffortOverride: eff }); } catch {} }
              }
              const params = Object.assign({}, res.parameters || {}, { reasoningEffort: eff });
              return Object.assign({}, res, { parameters: params });
            } catch (e) { logError("resolveModelPolicy merge error", e); return res; }
          };
          return out && typeof out.then === "function" ? out.then(applyEff) : applyEff(out);
        };
        Object.defineProperty(wrappedResolve, "__seSessionEffortWrapped", { value: true, enumerable: false });
        P.resolveModelPolicy = wrappedResolve;
      }
    } catch (e) { logError("patch ChatSession failed", e); }

    return true;
  } catch (e) {
    logError("install failed", e);
    return false;
  }
}
