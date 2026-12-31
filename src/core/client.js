import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PendingApprovals } from './pending-approvals.js';
import { VERSION, failureKind, measure, tracePoint } from './metrics.js';

const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  (process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b));
/** A narrow JSON-RPC stdio client. No shell, approval override, or private Desktop API. */
export class AppServerClient {
  constructor({ executable = process.env.LOCALCREATOR_CODEX_EXECUTABLE || 'codex', resolveExecutable, args = ['app-server', '--listen', 'stdio://', '--config', 'thread_unload_delay_secs=0'], timeoutMs, spawnProcess = spawn, codexHome, experimentalApi = false, standaloneExecution = true, desktopNativeBootstrap = false, maxPending = 128, maxQueuedBytes = 2097152 } = {}) {
    this.executable = executable; this.args = args; this.timeoutMs = timeoutMs ?? 15000;
    // Cold Desktop startup and history scans can stall on disk after Windows sign-in.
    // Keep writes and explicit caller deadlines unchanged.
    this.coldReadTimeoutMs = timeoutMs ?? 45000; this.spawnProcess = spawnProcess;
    this.configuredExecutable = executable; this.resolveExecutable = resolveExecutable;
    this.codexHome = codexHome;
    this.experimentalApi = experimentalApi;
    this.standaloneExecution = standaloneExecution;
    this.desktopNativeBootstrap = desktopNativeBootstrap === true;
    this.listReads = new Map(); this.pending = new Map(); this.nextId = 0; this.child = null; this.starting = null; this.closed = false;
    this.turnEvents = new Map();
    this.terminalTurnEvents = new Map();
    this.turnCompletedListeners = new Set();
    this.closedThreads = new Set(); this.threadClosedListeners = new Set(); this.closureWaiters = new Set();
    this.generation = 0; this.maxPending = maxPending; this.maxQueuedBytes = maxQueuedBytes; this.writeQueue = []; this.queuedBytes = 0;
    this.authRevision = 0;
    this.health = { phase: 'not_started', generation: 0 };
  }
  async start() {
    return this._ensureStarted();
  }
  async _ensureStarted(resolvedExecutable) {
    if (this.closed) throw Object.assign(new Error('App Server client is closed'), { code: 'APP_SERVER_CLOSED' });
    if (this.starting) return this.starting;
    const starting = this._start(resolvedExecutable); this.starting = starting;
    try { await starting; } catch (error) { if (this.starting === starting) this.starting = null; throw error; }
  }
  async refreshActiveExecutable(force, canRotate) {
    if (!this.resolveExecutable) return false;
    await this.start();
    if (!force && performance.now() - this.lastExecutableCheck < 300000) return false;
    const child = this.child;
    const check = this.checkingExecutable ??= Promise.resolve().then(() => this.resolveExecutable());
    let executable;
    try { executable = await check; }
    finally { if (this.checkingExecutable === check) this.checkingExecutable = null; }
    if (this.child !== child) { await this.start(); return true; }
    if (samePath(executable, this.executable)) {
      this.lastExecutableCheck = performance.now();
      return false;
    }
    if (!canRotate() || this.pending.size || this.activeWrite || this.writeQueue.length ||
        this.closureWaiters.size || this.approvals?.requests.size) {
      throw Object.assign(Error('Desktop engine changed while the current engine is busy'), { code: 'MODEL_REFRESH_BUSY' });
    }
    if (child.kill() === false) throw Object.assign(Error('Could not stop the idle engine'), { code: 'MODEL_REFRESH_BUSY' });
    this._failed(Error('Idle query engine replaced'), child);
    await this._ensureStarted(executable);
    return true;
  }
  async _start(resolvedExecutable) {
    this.generation++; this.health = { phase: 'starting', generation: this.generation };
    let child;
    try {
      if (this.resolveExecutable) {
        this.executable = resolvedExecutable ?? await this.resolveExecutable();
        this.lastExecutableCheck = performance.now();
      }
      if (this.closed) throw Object.assign(Error('App Server client is closed'), { code: 'APP_SERVER_CLOSED' });
      child = this._spawnProcess();
    } catch (error) {
      this.health = { phase: 'disconnected', generation: this.generation, error_kind: failureKind(error), reason_code: error.code ?? 'SPAWN_FAILED' };
      throw error;
    }
    this.child = child;
    this.approvals = new PendingApprovals();
    child.stderr.on('data', () => {}); // Do not log prompts, credentials, or server diagnostics.
    createInterface({ input: child.stdout }).on('line', line => { if (this.child === child) this._receive(line); });
    child.stdout.on('end', () => this._failed(Object.assign(Error('App Server stdout closed'), { code: 'APP_SERVER_EOF' }), child));
    child.stdin.on('error', error => this._failed(error, child));
    child.on('error', error => this._failed(error, child));
    child.on('exit', (code, signal) => this._failed(new Error(`App Server exited (code ${code}, signal ${signal})`), child));
    try {
      this.health.phase = 'initializing';
      const initialized = await this.request('initialize', { clientInfo: { name: 'localcreator_mcp', title: 'LocalCreator MCP', version: VERSION }, capabilities: this.experimentalApi ? { experimentalApi: true } : null });
      await this.notify('initialized');
      if (this.child !== child) throw Object.assign(Error('App Server closed during initialization'), { code: 'APP_SERVER_EOF' });
      this.health = { phase: 'ready', generation: this.generation, user_agent: initialized?.userAgent ?? null };
    } catch (error) { this._failed(error, child); child.kill(); throw error; }
  }
  _spawnProcess() {
    return this.spawnProcess(this.executable, this.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, env: { ...process.env, ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}) } });
  }
  _failed(error, child) {
    if (this.child !== child) return;
    if (this.activeWrite?.child === child) this.activeWrite.abort(error);
    this.child = null; this.starting = null;
    this.health = { ...this.health, phase: 'disconnected', error_kind: failureKind(error) };
    for (const entry of this.writeQueue.splice(0)) entry.reject(error);
    this.queuedBytes = 0;
    this.turnEvents.clear();
    this.terminalTurnEvents.clear();
    this.closedThreads.clear();
    for (const finish of [...this.closureWaiters]) finish(false);
    this.approvals?.close();
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.listReads.clear(); this.pending.clear();
  }
  _receive(line) {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    const pendingApproval = this.approvals?.observe(msg);
    if (msg.method && msg.id !== undefined) {
      // Supported requests stay pending until a real client form supplies the user's choice.
      if (pendingApproval) return;
      void Promise.resolve(this._write({ id: msg.id, error: { code: -32601, message: 'Interactive server requests are not supported by LocalCreator' } })).catch(() => {});
      return;
    }
    if (msg.id === undefined) {
      // Observers bound to this connection must pause on an authentication change.
      // Do not retain or expose any account, login or token data.
      if (msg.method === 'account/updated' || msg.method === 'account/login/completed') this.authRevision++;
      if (msg.method === 'thread/closed' && typeof msg.params?.threadId === 'string') {
        const id = msg.params.threadId;
        this.closedThreads.add(id);
        if (this.closedThreads.size > 1000) this.closedThreads.delete(this.closedThreads.values().next().value);
        for (const listener of this.threadClosedListeners) listener(id);
      }
      if (msg.method === 'thread/started') this.closedThreads.delete(msg.params?.thread?.id);
      if (['turn/started', 'turn/completed'].includes(msg.method)) {
        const { threadId, turn } = msg.params ?? {};
        if (typeof threadId === 'string' && typeof turn?.id === 'string') {
          const key = JSON.stringify([threadId, turn.id]);
          // A terminal notification is immutable for this owning connection.
          // Late starts/completions must not replace a newer turn's live state.
          if (this.terminalTurnEvent(threadId, turn.id)) return;
          if (msg.method === 'turn/started') this.closedThreads.delete(threadId);
          const previous = this.turnEvents.get(threadId);
          if (!(previous?.turn.id === turn.id && previous.terminal && msg.method === 'turn/started')) {
            const event = { turn: { id: turn.id, status: turn.status, completedAt: turn.completedAt ?? null }, terminal: msg.method === 'turn/completed', observedAt: new Date().toISOString() };
            if (event.terminal && ['completed', 'failed', 'interrupted'].includes(turn.status)) {
              this.terminalTurnEvents.set(key, { ...event, writer: this.child, generation: this.generation });
              if (this.terminalTurnEvents.size > 10000) this.terminalTurnEvents.delete(this.terminalTurnEvents.keys().next().value);
            }
            // A delayed completion for A cannot replace an already active B.
            if (!previous || previous.turn.id === turn.id || previous.terminal || !event.terminal) {
              this.turnEvents.delete(threadId);
              this.turnEvents.set(threadId, event);
            }
            if (this.turnEvents.size > 1000) this.turnEvents.delete(this.turnEvents.keys().next().value);
            if (msg.method === 'turn/completed') {
              for (const listener of this.turnCompletedListeners) listener(threadId, event);
            }
          }
        }
      }
      return;
    }
    if (this.listReads.size && !msg.method) this.listReads.delete(msg.id);
    const entry = this.pending.get(msg.id); if (!entry) return;
    this.pending.delete(msg.id); clearTimeout(entry.timer);
    if (msg.error) { const error = new Error(msg.error.message || 'App Server error'); error.code = msg.error.code; entry.reject(error); }
    else entry.resolve(msg.result);
  }
  terminalTurnEvent(threadId, turnId) {
    const event = this.terminalTurnEvents.get(JSON.stringify([threadId, turnId]));
    if (!this.child || event?.writer !== this.child || event.generation !== this.generation) return null;
    return event;
  }
  _write(message) {
    const child = this.child, line = `${JSON.stringify(message)}\n`, bytes = Buffer.byteLength(line);
    if (!child || !child.stdin.writable) return Promise.reject(Object.assign(Error('App Server is not running'), { code: 'APP_SERVER_EOF' }));
    if (this.queuedBytes + bytes > this.maxQueuedBytes) return Promise.reject(Object.assign(Error('App Server output queue is full'), { code: 'LOCAL_BACKPRESSURE', noTurnAttempted: true, noCreationAttempted: true }));
    return new Promise((resolve, reject) => {
      this.writeQueue.push({ child, message, line, bytes, resolve, reject }); this.queuedBytes += bytes;
      void this._pumpWrites();
    });
  }
  async _pumpWrites() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.writeQueue.length) {
        const entry = this.writeQueue.shift(); this.queuedBytes -= entry.bytes;
        // A timed-out queued request must never reach the writer later.
        if (entry.child !== this.child || entry.message.method && entry.message.id !== undefined && !this.pending.has(entry.message.id)) { entry.reject(Object.assign(Error('Queued request expired'), { code: 'APP_SERVER_TIMEOUT' })); continue; }
        try {
          await new Promise((resolve, reject) => {
            const stream = entry.child.stdin;
            let finished = false;
            const cleanup = () => { stream.off('drain', drained); stream.off('error', failed); stream.off('close', closed); clearTimeout(timer); if (this.activeWrite?.child === entry.child) this.activeWrite = null; };
            const done = error => { if (finished) return; finished = true; cleanup(); error ? reject(error) : resolve(); };
            const failed = error => done(error), closed = () => done(Object.assign(Error('App Server input closed'), { code: 'APP_SERVER_EOF' }));
            const drained = () => done();
            const timer = setTimeout(() => done(Object.assign(Error('App Server write timed out'), { code: 'APP_SERVER_TIMEOUT' })), this.timeoutMs);
            this.activeWrite = { child: entry.child, abort: done };
            stream.once('error', failed); stream.once('close', closed);
            try { if (stream.write(entry.line)) done(); else if (!finished) stream.once('drain', drained); }
            catch (error) { done(error); }
          });
          entry.resolve();
        } catch (error) { entry.reject(error); this._failed(error, entry.child); }
      }
    } finally { this.pumping = false; }
  }
  request(method, params = {}, { timeoutMs = (method === 'initialize' || method === 'thread/list') ? this.coldReadTimeoutMs : this.timeoutMs } = {}) {
    if (method !== 'initialize' && this.starting && this.health.phase === 'initializing') {
      return this.starting.then(() => this.request(method, params, { timeoutMs }));
    }
    const readOnlyMethods = ['initialize', 'model/list', 'config/read', 'project/list', 'thread/read', 'thread/list', 'thread/turns/list', 'thread/items/list', 'thread/loaded/list'];
    const nativeBootstrapMethods = ['thread/start', 'thread/name/set', 'thread/unsubscribe'];
    const bootstrapAllowed = this.desktopNativeBootstrap && nativeBootstrapMethods.includes(method);
    if (!this.standaloneExecution && !readOnlyMethods.includes(method) && !bootstrapAllowed) {
      return Promise.reject(Object.assign(new Error('Independent App Server execution is disabled; only the bounded Desktop Native bootstrap is available'), { code: 'STANDALONE_EXECUTION_DISABLED', noTurnAttempted: true, noCreationAttempted: true }));
    }
    return this.#request(method, params, timeoutMs);
  }


  #request(method, params, timeoutMs) {
    if (this.pending.size >= this.maxPending) return Promise.reject(Object.assign(Error('App Server pending request limit reached'), { code: 'LOCAL_BACKPRESSURE', noTurnAttempted: true, noCreationAttempted: true }));
    // Only coalesce raw list pages on this connection. Each caller still
    // authorizes its own page. Timeout does not cancel work in Codex.
    const key = method === 'thread/list' ? JSON.stringify([params, timeoutMs]) : null;
    if (key) {
      for (const page of this.listReads.values()) if (page.key === key) { tracePoint('list_joined'); return page.promise; }
      if (this.listReads.size >= 2) return Promise.reject(Object.assign(Error('List reads busy'), { code: 'LIST_BUSY' }));
    }
    if (key) tracePoint('list_rpc_started');
    const id = ++this.nextId;
    const promise = measure('app_server_' + method, () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); const e = new Error(`App Server ${method} timed out; outcome may be unknown`); e.code = 'APP_SERVER_TIMEOUT'; reject(e); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this._write({ id, method, params }).catch(error => { clearTimeout(timer); this.pending.delete(id); this.listReads.delete(id); reject(error); });
    }));
    // Keep the rejected promise until a late response or disconnect releases
    // its slot. Never cache a completed page or enqueue duplicate slow reads.
    if (key && this.pending.has(id)) this.listReads.set(id, { key, promise });
    return promise;
  }
  notify(method, params) { return this._write(params === undefined ? { method } : { method, params }); }
  diagnostics() { return { ...this.health, executable_mode: this.resolveExecutable ? 'desktop_active' : 'pinned', configured_executable: this.configuredExecutable, executable: this.executable, pending_requests: this.pending.size, queued_bytes: this.queuedBytes, stderr_policy: 'discard_raw_content' }; }
  onTurnCompleted(listener) { this.turnCompletedListeners.add(listener); return () => this.turnCompletedListeners.delete(listener); }
  onThreadClosed(listener) { this.threadClosedListeners.add(listener); return () => this.threadClosedListeners.delete(listener); }
  waitForThreadClosed(threadId, timeoutMs = 5000) {
    if (this.closedThreads.has(threadId)) return Promise.resolve(true);
    if (!this.child) return Promise.resolve(false);
    return new Promise(resolve => {
      const listener = id => { if (id === threadId) finish(true); };
      const finish = closed => { clearTimeout(timer); this.threadClosedListeners.delete(listener); this.closureWaiters.delete(finish); resolve(closed); };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.threadClosedListeners.add(listener); this.closureWaiters.add(finish);
    });
  }
  close() {
    this.closed = true;
    const child = this.child;
    if (child) { this._failed(Object.assign(new Error('App Server client closed; pending outcomes may be unknown'), { code: 'APP_SERVER_CLOSED' }), child); child.kill(); }
  }
}
