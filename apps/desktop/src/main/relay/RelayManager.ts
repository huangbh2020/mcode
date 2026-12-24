/**
 * RelayManager — SSH-based remote access relay for the mobile companion.
 *
 * Connects to a user-provided VPS via SSH (`ssh2` package), sets up a reverse
 * port-forwarding tunnel (`forwardIn`), and deploys a tiny TCP forwarder on
 * the VPS (socat or python3 script) so the phone can reach the desktop's
 * MobileHttpServer from anywhere — no third-party tunnel service needed.
 *
 * Data path:
 *   phone → VPS:publicPort → forwarder → VPS:localhost:tunnelPort
 *          → SSH forwardIn → desktop ssh2 'tcp connection' → localhost:7331
 *
 * The forwarder stays running on the VPS across SSH disconnects (nohup + disown),
 * so reconnecting is fast. The SSH connection has keepalive + auto-reconnect.
 *
 * Lifecycle mirrors LspManager / TunnelManager: module-load singleton, lazy
 * connect on demand, `disposeAll()` on app shutdown. State changes are pushed
 * to the renderer via `relay:event`.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as nodeNet from "node:net";
import { join } from "node:path";
import {
  Client,
  type ClientChannel,
  type SFTPWrapper,
} from "ssh2";
import { IPC, type RelayStatus, type RelayVpsConfig } from "@contracts/ipc";
import {
  RELAY_CONFIG_SETTING_KEY,
  RELAY_DEFAULT_PUBLIC_PORT,
} from "@contracts/relay";
import { log } from "@main/lib/logger.js";
import { sendToRenderer } from "@main/window.js";
import { SettingRepo } from "@main/store/repositories.js";
import { awaitDb } from "@main/store/db.js";
import { isMobileServerRunning, getMobileServer } from "@main/mobile/MobileHttpServer.js";
import { pairingManager } from "@main/mobile/PairingManager.js";
// The gateway.py script content, inlined at build time via Vite's `?raw`
// suffix so it survives bundling. electron-vite emits a single main chunk and
// does not copy sibling non-JS assets into out/main, so a runtime readFileSync
// of a co-located file fails with ENOENT in dev/prod.
import GATEWAY_PY from "./gateway.py?raw";

/** Expected version reported by `~/.mcode/gateway.py` at `/__gateway/version`. */
const GATEWAY_MIN_VERSION = 1;

/** The local port the mobile HTTP server listens on. */
const MOBILE_LOCAL_PORT = 7331;

/** SSH keepalive interval (seconds). */
const KEEPALIVE_INTERVAL = 15;

/** Reconnect delay base & ceiling (persistent exponential backoff until the
 *  user explicitly disconnects, so sleep/router-flap recovery never gives up). */
const RECONNECT_BASE_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 60_000;

/** Interval between VPS port-state polls during forwarder cleanup/start. */
const PORT_POLL_INTERVAL_MS = 250;

function expandHomePath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function buildPublicEndpoint(cfg: RelayVpsConfig): string {
  const custom = cfg.publicUrl?.trim().replace(/\/+$/, "");
  if (custom && /^https?:\/\//i.test(custom)) return custom;
  return `http://${cfg.host}:${cfg.publicPort}`;
}

class RelayManagerImpl {
  private conn: Client | null = null;
  private config: RelayVpsConfig | null = null;
  private tunnelPort = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalDisconnect = false;
  private setupFailed = false;

  private status: RelayStatus = {
    state: "idle",
    endpoint: null,
    vpsHost: null,
    publicPort: RELAY_DEFAULT_PUBLIC_PORT,
    error: null,
    forwarderType: null,
  };

  /** Current status snapshot. */
  getStatus(): RelayStatus {
    return { ...this.status };
  }

  /** Read the saved VPS config from settings. */
  getConfig(): RelayVpsConfig | null {
    try {
      const raw = SettingRepo.get(RELAY_CONFIG_SETTING_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as RelayVpsConfig;
    } catch {
      return null;
    }
  }

  /** Save VPS config to settings. */
  saveConfig(config: RelayVpsConfig): void {
    SettingRepo.set(RELAY_CONFIG_SETTING_KEY, JSON.stringify(config));
    this.config = config;
    log.info(`relay: config saved for ${config.host}:${config.sshPort}`);
  }

  /** Connect to the VPS: SSH + deploy forwarder + reverse tunnel. */
  async connect(): Promise<{ ok: boolean; error?: string }> {
    await awaitDb();

    if (this.conn && this.status.state === "connected") {
      return { ok: true };
    }

    // Load config if not already loaded.
    if (!this.config) {
      this.config = this.getConfig();
    }
    if (!this.config) {
      const msg = "未配置 VPS，请先填写服务器信息";
      this.setState({ state: "error", error: msg });
      return { ok: false, error: msg };
    }

    // Guard: the relay forwards to the local mobile HTTP server. If it's
    // not running, the phone will see connection errors.
    if (!isMobileServerRunning()) {
      const msg = "移动端服务未运行，请先确保局域网配对功能正常工作";
      this.setState({ state: "error", error: msg });
      return { ok: false, error: msg };
    }

    this.intentionalDisconnect = false;
    this.reconnectAttempts = 0;

    return this.doConnect();
  }

  /** Disconnect from the VPS. Unregisters this host from the shared gateway
   *  so other connected computers keep working uninterrupted. */
  async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const conn = this.conn;
    this.conn = null;
    if (conn) {
      const hostId = pairingManager.getHostId().replace(/[^a-zA-Z0-9_-]/g, "");
      if (hostId) {
        try {
          await execAsync(conn, `rm -f ~/.mcode/hosts/${hostId}.json`);
        } catch {
          // best-effort
        }
      }
      conn.end();
    }
    this.tunnelPort = 0;
    this.setState({
      state: "idle",
      endpoint: null,
      error: null,
      forwarderType: null,
    });
    log.info("relay: disconnected");
  }

  /** Kill the connection on app shutdown. Best-effort, synchronous. */
  disposeAll(): void {
    this.intentionalDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.conn) {
      try {
        this.conn.end();
      } catch {
        // best-effort
      }
      this.conn = null;
    }
  }

  // ─────────────────────────── internal ───────────────────────────

  /** Actual SSH connection + forwarder deployment + forwardIn setup. */
  private async doConnect(): Promise<{ ok: boolean; error?: string }> {
    const cfg = this.config!;
    this.setupFailed = false;
    this.setState({
      state: "connecting",
      error: null,
      vpsHost: cfg.host,
      publicPort: cfg.publicPort,
    });

    return new Promise((resolve) => {
      const conn = new Client();
      this.conn = conn;

      const connectOpts: Record<string, unknown> = {
        host: cfg.host,
        port: cfg.sshPort,
        username: cfg.username,
        keepaliveInterval: KEEPALIVE_INTERVAL * 1000,
        readyTimeout: 20_000,
        algorithms: {
          // Allow a broad set of algorithms for compatibility with older
          // SSH servers common on VPS images.
          serverHostKey: [
            "ssh-ed25519",
            "ecdsa-sha2-nistp256",
            "ecdsa-sha2-nistp384",
            "rsa-sha2-512",
            "rsa-sha2-256",
            "ssh-rsa",
            "ssh-dss",
          ],
        },
      };

      let settled = false;
      const finish = (res: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      if (cfg.privateKeyPath?.trim()) {
        try {
          connectOpts.privateKey = readFileSync(expandHomePath(cfg.privateKeyPath), "utf8");
          if (cfg.password) connectOpts.passphrase = cfg.password;
        } catch (err) {
          log.warn(`relay: failed to read private key (${cfg.privateKeyPath}): ${(err as Error).message}`);
          if (cfg.password) {
            connectOpts.password = cfg.password;
          } else {
            const msg = `无法读取 SSH 私钥文件: ${cfg.privateKeyPath}`;
            this.setState({ state: "error", error: msg });
            finish({ ok: false, error: msg });
            return;
          }
        }
      } else {
        connectOpts.password = cfg.password;
      }

      conn.on("ready", async () => {
        log.info("relay: SSH connected");
        try {
          // Establish forwardIn with port 0 FIRST so the remote sshd allocates
          // a genuinely free loopback port on the VPS (avoiding collisions
          // with local random port guesses), then register + ensure gateway.
          await this.setupForwardIn(conn);
          const { endpointSuffix } = await this.deployForwarder(conn, cfg);
          const baseEndpoint = buildPublicEndpoint(cfg);
          const endpoint = endpointSuffix ? `${baseEndpoint}${endpointSuffix}` : baseEndpoint;
          this.reconnectAttempts = 0;
          this.setState({ state: "connected", endpoint, error: null });
          finish({ ok: true });
        } catch (err) {
          const msg = (err as Error).message;
          log.error(`relay: setup failed: ${msg}`);
          // Stop auto-reconnecting on deterministic post-SSH setup failures
          // (e.g. gateway crash, missing runtime, port in use) so the real
          // error stays visible instead of being overwritten by a retry loop.
          this.setupFailed = true;
          this.setState({ state: "error", error: msg, endpoint: null });
          try {
            conn.end();
          } catch {
            // ignore
          }
          if (this.conn === conn) this.conn = null;
          finish({ ok: false, error: msg });
        }
      });

      conn.on("error", (err: Error) => {
        log.error(`relay: SSH error: ${err.message}`);
        const friendly = friendlySshError(err);
        if (!settled) {
          this.setState({ state: "error", error: friendly, endpoint: null });
          finish({ ok: false, error: friendly });
        }
        if (!this.intentionalDisconnect && !this.setupFailed) {
          this.scheduleReconnect();
        }
      });

      conn.on("close", () => {
        log.info("relay: SSH closed");
        if (this.conn === conn) this.conn = null;
        this.tunnelPort = 0;
        if (!settled) {
          finish({ ok: false, error: "SSH 连接意外关闭" });
        }
        if (!this.intentionalDisconnect && !this.setupFailed) {
          this.scheduleReconnect();
        }
      });

      conn.on("tcp connection", (info: { destIP: string; destPort: number }, accept: () => ClientChannel) => {
        // A phone connection arrived through the reverse tunnel. Forward
        // it to the local mobile HTTP server.
        const stream = accept();
        this.pipeToLocal(stream);
      });

      conn.connect(connectOpts);
    });
  }

  /** Deploy the shared multi-host gateway (or legacy socat when forced).
   *
   *  When `choice` is `"auto"` or `"python3"` and python3 is present on the VPS:
   *   1. Atomically register `~/.mcode/hosts/<hostId>.json` with our tunnel port.
   *   2. Probe `127.0.0.1:<publicPort>/__gateway/version`. If a compatible
   *      shared gateway is already running, REUSE it without restarting —
   *      other connected computers stay online uninterrupted!
   *   3. Otherwise replace any stale single-host forwarder / outdated gateway
   *      and start `gateway.py`. */
  private async deployForwarder(conn: Client, cfg: RelayVpsConfig): Promise<{ endpointSuffix: string }> {
    this.setState({ state: "deploying" });

    const choice = cfg.forwarder ?? "auto";
    const identity = pairingManager.getHostIdentity();

    if (choice !== "socat") {
      const pythonPath = await execAsync(conn, "which python3 2>/dev/null");
      if (pythonPath.trim()) {
        await this.registerHostRecord(conn, identity.hostId, identity.hostName, this.tunnelPort);

        // Reuse an already-running compatible shared gateway (never kick other PCs!).
        const runningVer = await this.probeRunningGateway(conn, cfg.publicPort);
        if (runningVer !== null && runningVer >= GATEWAY_MIN_VERSION) {
          this.setState({ forwarderType: "gateway" });
          log.info(
            `relay: reusing shared gateway v${runningVer} on port ${cfg.publicPort} for host ${identity.hostId}`,
          );
          return { endpointSuffix: `/h/${identity.hostId}` };
        }

        await this.cleanupForwarder(conn, cfg.publicPort);
        log.info("relay: deploying shared python3 gateway");
        await this.uploadScriptAtomic(conn, ".mcode/gateway.py", GATEWAY_PY);
        const cmd =
          `nohup python3 ~/.mcode/gateway.py ${cfg.publicPort} ~/.mcode/hosts ` +
          `>~/.mcode/gateway.log 2>&1 &`;
        await execAsync(conn, cmd);
        if (!(await this.waitForGatewayReady(conn, cfg.publicPort, 3000))) {
          const detail = await this.forwarderErrorDetail(conn, "~/.mcode/gateway.log");
          throw new Error(
            `共享网关启动失败${detail ? `：${detail}` : "，请登录 VPS 查看 ~/.mcode/gateway.log"}`,
          );
        }
        this.setState({ forwarderType: "gateway" });
        log.info(`relay: shared gateway started on port ${cfg.publicPort} for host ${identity.hostId}`);
        return { endpointSuffix: `/h/${identity.hostId}` };
      }
      if (choice === "python3") {
        throw new Error("VPS 上未安装 python3（转发服务已指定为 python3），请先安装：apt install python3");
      }
      log.warn("relay: python3 not found on VPS, falling back to legacy single-host socat");
    }

    // Legacy single-host socat path (when user explicitly forced socat or python3 is unavailable).
    await this.cleanupForwarder(conn, cfg.publicPort);
    const socatPath = await execAsync(conn, "which socat 2>/dev/null");
    if (socatPath.trim()) {
      log.info("relay: using legacy single-host socat forwarder");
      await execAsync(conn, "mkdir -p ~/.mcode");
      const cmd =
        `nohup socat TCP-LISTEN:${cfg.publicPort},fork,reuseaddr ` +
        `TCP:127.0.0.1:${this.tunnelPort} >~/.mcode/forwarder.log 2>&1 &`;
      await execAsync(conn, cmd);
      if (await this.waitForPortState(conn, cfg.publicPort, 2000, true)) {
        this.setState({ forwarderType: "socat" });
        log.info(`relay: socat forwarder started on port ${cfg.publicPort}`);
        return { endpointSuffix: "" };
      }
      const detail = await this.forwarderErrorDetail(conn);
      throw new Error(
        `socat 转发器启动失败${detail ?? "，请登录 VPS 查看 ~/.mcode/forwarder.log"}`,
      );
    }

    throw new Error(
      choice === "socat"
        ? "VPS 上未安装 socat（转发服务已指定为 socat），请先安装：apt install socat"
        : "VPS 上没有 python3 或 socat，请安装其一：apt install python3 或 apt install socat",
    );
  }

  /** Atomically write `~/.mcode/hosts/<hostId>.json` so the shared gateway
   *  discovers this computer without ever restarting or touching other hosts. */
  private async registerHostRecord(
    conn: Client,
    hostId: string,
    hostName: string,
    tunnelPort: number,
  ): Promise<void> {
    const safeId = hostId.replace(/[^a-zA-Z0-9_-]/g, "");
    const payload = JSON.stringify({
      hostId: safeId,
      hostName,
      tunnelPort,
      updatedAt: Date.now(),
    });
    await new Promise<void>((resolveP, rejectP) => {
      conn.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) return rejectP(err);
        sftp.mkdir(".mcode", () => {
          sftp.mkdir(".mcode/hosts", () => {
            const tmpPath = `.mcode/hosts/.${safeId}.${Date.now()}.tmp`;
            const finalPath = `.mcode/hosts/${safeId}.json`;
            const stream = sftp.createWriteStream(tmpPath, { mode: 0o600 });
            stream.on("error", rejectP);
            stream.on("close", () => {
              sftp.rename(tmpPath, finalPath, (renErr) => {
                if (renErr) {
                  // Some SFTP servers refuse rename-over-existing; unlink + retry once.
                  sftp.unlink(finalPath, () => {
                    sftp.rename(tmpPath, finalPath, (renErr2) => {
                      if (renErr2) rejectP(renErr2);
                      else resolveP();
                    });
                  });
                } else {
                  resolveP();
                }
              });
            });
            stream.end(payload, "utf8");
          });
        });
      });
    });
  }

  /** Probe `http://127.0.0.1:<publicPort>/__gateway/version` via python3 on the VPS.
   *  Returns the numeric gateway version if a shared gateway is responding, or null. */
  private async probeRunningGateway(conn: Client, publicPort: number): Promise<number | null> {
    const probeCmd =
      `python3 -c 'import urllib.request,json;` +
      `d=json.loads(urllib.request.urlopen("http://127.0.0.1:${publicPort}/__gateway/version",timeout=1.5).read().decode());` +
      `print(d.get("version","") if d.get("mode")=="shared" else "")' 2>/dev/null`;
    const out = (await execAsync(conn, probeCmd)).trim();
    const ver = parseInt(out, 10);
    return Number.isFinite(ver) && ver > 0 ? ver : null;
  }

  private async waitForGatewayReady(
    conn: Client,
    publicPort: number,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ver = await this.probeRunningGateway(conn, publicPort);
      if (ver !== null && ver >= GATEWAY_MIN_VERSION) return true;
      if (Date.now() >= deadline) return false;
      await sleep(PORT_POLL_INTERVAL_MS);
    }
  }

  /** Kill legacy forwarders / outdated gateways holding `publicPort` and wait
   *  until the port is free. Uses the `[X]` bracket trick so pgrep/pkill
   *  never match their own `bash -c` wrapper. */
  private async cleanupForwarder(conn: Client, publicPort: number): Promise<void> {
    const socatPat = `[T]CP-LISTEN:${publicPort}`;
    const pyPat = `[f]orwarder\\.py.*${publicPort}`;
    const gwPat = `[g]ateway\\.py.*${publicPort}`;

    const found = await execAsync(
      conn,
      `pgrep -f "${socatPat}"; pgrep -f "${pyPat}"; pgrep -f "${gwPat}"`,
    );
    if (found.trim()) {
      log.info("relay: killing stale forwarder/gateway");
      await execAsync(
        conn,
        `pkill -f "${socatPat}"; pkill -f "${pyPat}"; pkill -f "${gwPat}"`,
      );
    }

    if (await this.waitForPortState(conn, publicPort, 3000, false)) return;

    log.warn("relay: forwarder did not exit after SIGTERM, sending SIGKILL");
    await execAsync(
      conn,
      `pkill -9 -f "${socatPat}"; pkill -9 -f "${pyPat}"; pkill -9 -f "${gwPat}"`,
    );
    if (await this.waitForPortState(conn, publicPort, 2500, false)) return;

    const holder = (
      await execAsync(conn, `ss -ltnp 2>/dev/null | grep ":${publicPort}"`)
    ).trim();
    throw new Error(
      `VPS 端口 ${publicPort} 释放失败${holder ? `（当前占用：${holder}）` : ""}，请登录 VPS 手动排查：ss -ltnp | grep ${publicPort}`,
    );
  }

  /** Poll the VPS until `publicPort` reaches the wanted state (listening /
   *  free) or the timeout elapses. */
  private async waitForPortState(
    conn: Client,
    publicPort: number,
    timeoutMs: number,
    wantListening: boolean,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const count = await countPortListeners(conn, publicPort);
      if (wantListening ? count > 0 : count === 0) return true;
      if (Date.now() >= deadline) return false;
      await sleep(PORT_POLL_INTERVAL_MS);
    }
  }

  /** Best-effort tail of the forwarder/gateway stderr log. */
  private async forwarderErrorDetail(
    conn: Client,
    logPath = "~/.mcode/forwarder.log",
  ): Promise<string | null> {
    const tail = await execAsync(conn, `tail -c 600 ${logPath} 2>/dev/null`);
    const flat = tail.trim().replace(/\s+/g, " ");
    if (!flat) return null;
    // Keep the tail end so a Python traceback's final exception line survives.
    return flat.length > 240 ? `…${flat.slice(-240)}` : flat;
  }

  /** Atomically upload a script via SFTP (write temp then rename so concurrent
   *  PCs connecting to the same VPS never see a half-written file). */
  private async uploadScriptAtomic(
    conn: Client,
    remotePath: string,
    contents: string,
  ): Promise<void> {
    await new Promise<void>((resolveP, rejectP) => {
      conn.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) return rejectP(err);
        sftp.mkdir(".mcode", () => {
          const tmpPath = `${remotePath}.${Date.now()}.tmp`;
          const stream = sftp.createWriteStream(tmpPath, { mode: 0o755 });
          stream.on("error", rejectP);
          stream.on("close", () => {
            sftp.rename(tmpPath, remotePath, (renErr) => {
              if (renErr) {
                sftp.unlink(remotePath, () => {
                  sftp.rename(tmpPath, remotePath, (renErr2) => {
                    if (renErr2) rejectP(renErr2);
                    else resolveP();
                  });
                });
              } else {
                resolveP();
              }
            });
          });
          stream.end(contents);
        });
      });
    });
  }

  /** Set up the SSH reverse tunnel via forwardIn, letting sshd allocate a
   *  guaranteed-free remote loopback port (port 0). */
  private async setupForwardIn(conn: Client): Promise<void> {
    await new Promise<void>((resolveP, rejectP) => {
      conn.forwardIn("127.0.0.1", 0, (err: Error | undefined, allocatedPort?: number) => {
        if (err) {
          return rejectP(new Error(`SSH 反向隧道建立失败: ${err.message}`));
        }
        if (!allocatedPort || allocatedPort <= 0) {
          return rejectP(new Error("SSH 服务器未返回有效的反向隧道端口"));
        }
        this.tunnelPort = allocatedPort;
        log.info(`relay: forwardIn established on 127.0.0.1:${this.tunnelPort}`);
        resolveP();
      });
    });
  }

  /** Pipe an SSH-forwarded stream to the local mobile HTTP server. */
  private pipeToLocal(stream: ClientChannel): void {
    const server = getMobileServer();
    const localPort = server.port || MOBILE_LOCAL_PORT;
    const socket = nodeNet.connect({ host: "127.0.0.1", port: localPort }, () => {
      stream.pipe(socket);
      socket.pipe(stream);
    });
    const cleanup = () => {
      try { stream.destroy(); } catch { /* */ }
      try { socket.destroy(); } catch { /* */ }
    };
    stream.on("error", cleanup);
    stream.on("close", cleanup);
    socket.on("error", cleanup);
    socket.on("close", cleanup);
  }

  /** Schedule persistent reconnection with capped exponential backoff (2s → 60s). */
  private scheduleReconnect(): void {
    if (this.intentionalDisconnect) return;
    if (this.reconnectTimer) return;
    this.reconnectAttempts++;
    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.min(this.reconnectAttempts - 1, 6)),
      RECONNECT_MAX_DELAY_MS,
    );
    log.info(`relay: reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.setState({
      state: "connecting",
      endpoint: null,
      error: `连接已断开，${Math.round(delay / 1000)}s 后重连（第 ${this.reconnectAttempts} 次）…`,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalDisconnect) return;
      void this.doConnect().then((result) => {
        if (!result.ok && !this.intentionalDisconnect && !this.setupFailed) {
          this.scheduleReconnect();
        }
      });
    }, delay);
  }

  /** Update internal status + push a relay:event to the renderer. */
  private setState(patch: Partial<RelayStatus>): void {
    this.status = { ...this.status, ...patch };
    sendToRenderer(IPC.RELAY_EVENT, {
      channel: IPC.RELAY_EVENT,
      status: this.getStatus(),
    } as const);
  }
}

/** Process-wide singleton. */
export const relayManager = new RelayManagerImpl();

// ─────────────────────────── helpers ───────────────────────────

/** Execute a command via SSH and return stdout. */
function execAsync(conn: Client, cmd: string): Promise<string> {
  return new Promise((resolveP, rejectP) => {
    conn.exec(cmd, (err: Error | undefined, stream: ClientChannel) => {
      if (err) return rejectP(err);
      let stdout = "";
      stream.on("data", (data: Buffer) => {
        stdout += data.toString("utf8");
      });
      stream.on("close", () => resolveP(stdout));
      stream.stderr.on("data", () => {
        // ignore stderr — some commands write to it (which, pgrep)
      });
    });
  });
}

/** Count sockets listening on `port` on the VPS. ss and netstat both put the
 *  local address in column 4, so one awk works for both; when neither tool
 *  exists the pipeline yields 0 ("free"), degrading to the old blind
 *  behavior rather than blocking deployment. */
function countPortListeners(conn: Client, port: number): Promise<number> {
  return execAsync(
    conn,
    `(ss -ltn 2>/dev/null || netstat -tln 2>/dev/null) | awk '{print $4}' | grep -c ":${port}$"`,
  ).then((out) => parseInt(out.trim(), 10) || 0);
}

/** Translate raw SSH errors into user-friendly Chinese messages. */
function friendlySshError(err: Error): string {
  const msg = err.message;
  if (/authentication failed|All configured authentication methods failed/i.test(msg)) {
    return "SSH 认证失败：请检查用户名和密码/密钥是否正确";
  }
  if (/connect ECONNREFUSED|Connection refused/i.test(msg)) {
    return `无法连接到 SSH 服务：请确认 ${msg.includes("port") ? "端口" : "地址"}正确且 SSH 服务正在运行`;
  }
  if (/ENOTFOUND|getaddrinfo/i.test(msg)) {
    return "无法解析服务器地址：请检查 IP/域名是否正确";
  }
  if (/ETIMEDOUT|Timed out|timeout/i.test(msg)) {
    return "SSH 连接超时：请检查服务器地址/端口和网络";
  }
  return `SSH 连接失败: ${msg}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
