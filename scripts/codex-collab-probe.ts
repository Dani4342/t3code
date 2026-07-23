// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off - Standalone Node protocol probe.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const TIMEOUT_MS = 5 * 60 * 1_000;
const MODEL = "gpt-5.6-sol";
const PROMPT =
  "Use spawn_agent to create a subagent named status_probe with task: reply with the single word DONE. Then use wait to collect its answer, then close it. Do not do anything else.";

type RpcMessage = Record<string, any>;
type PendingRequest = {
  readonly resolve: (value: any) => void;
  readonly reject: (reason?: unknown) => void;
};

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = join(repositoryRoot, ".agent-runs", "codex-spawn-probe-001");
const notificationsPath = join(outputDirectory, "notifications.jsonl");
const probeDirectory = mkdtempSync(join(tmpdir(), "codex-collab-probe-"));
const probeCodexHome = join(probeDirectory, "codex-home");

mkdirSync(outputDirectory, { recursive: true });
writeFileSync(notificationsPath, "");
mkdirSync(probeCodexHome);

const authenticatedCodexHome = process.env.CODEX_HOME
  ? process.env.CODEX_HOME
  : process.env.USERPROFILE
    ? join(process.env.USERPROFILE, ".codex")
    : undefined;
const authenticatedAuthPath = authenticatedCodexHome
  ? join(authenticatedCodexHome, "auth.json")
  : undefined;
if (!authenticatedAuthPath || !existsSync(authenticatedAuthPath)) {
  throw new Error("Authenticated Codex auth.json was not found.");
}
copyFileSync(authenticatedAuthPath, join(probeCodexHome, "auth.json"));

const installedCodexBinary = process.env.APPDATA
  ? join(
      process.env.APPDATA,
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
      "codex.exe",
    )
  : undefined;
const useInstalledCodexBinary =
  process.platform === "win32" &&
  process.arch === "x64" &&
  installedCodexBinary !== undefined &&
  existsSync(installedCodexBinary);
const child = spawn(
  useInstalledCodexBinary ? installedCodexBinary : "codex",
  ["app-server", "--enable", "multi_agent"],
  {
    cwd: probeDirectory,
    env: {
      ...process.env,
      CODEX_HOME: probeCodexHome,
    },
    stdio: ["pipe", "pipe", "pipe"],
  },
);

let nextRequestId = 1;
let parentThreadId: string | undefined;
let parentTurnId: string | undefined;
let completedNotification: RpcMessage | undefined;
let settled = false;
const pendingRequests = new Map<number, PendingRequest>();

function send(message: RpcMessage) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request<T>(method: string, params: unknown): Promise<T> {
  const id = nextRequestId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolveRequest, rejectRequest) => {
    pendingRequests.set(id, { resolve: resolveRequest, reject: rejectRequest });
  });
}

function notify(method: string, params?: unknown) {
  const message: RpcMessage = { jsonrpc: "2.0", method };
  if (params !== undefined) {
    message.params = params;
  }
  send(message);
}

function approvalResult(method: string, params: RpcMessage) {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "accept" };
    case "item/permissions/requestApproval":
      return {
        permissions: params.permissions ?? {},
        scope: "session",
      };
    case "item/tool/requestUserInput":
      return { answers: {} };
    default:
      return undefined;
  }
}

function handleServerRequest(message: RpcMessage) {
  const result = approvalResult(message.method, message.params ?? {});
  if (result === undefined) {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: {
        code: -32601,
        message: `Unsupported server request: ${message.method}`,
      },
    });
    return;
  }
  send({ jsonrpc: "2.0", id: message.id, result });
}

function isParentTurnCompletion(message: RpcMessage) {
  return (
    message.method === "turn/completed" &&
    message.params?.threadId === parentThreadId &&
    message.params?.turn?.id === parentTurnId
  );
}

const completion = new Promise<RpcMessage>((resolveCompletion, rejectCompletion) => {
  const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutLines.on("line", (line) => {
    appendFileSync(notificationsPath, `${line}\n`);

    let message: RpcMessage;
    try {
      message = JSON.parse(line);
    } catch (error) {
      rejectCompletion(new Error(`Invalid JSON-RPC line: ${line}`, { cause: error }));
      return;
    }

    if (message.id !== undefined && message.method) {
      handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = pendingRequests.get(message.id);
      if (!pending) {
        return;
      }
      pendingRequests.delete(message.id);
      if (message.error) {
        pending.reject(
          new Error(`JSON-RPC ${message.id} failed: ${JSON.stringify(message.error)}`),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (isParentTurnCompletion(message)) {
      resolveCompletion(message);
    } else if (message.method === "turn/completed") {
      completedNotification = message;
    }
  });
  stdoutLines.on("error", rejectCompletion);
  child.on("error", rejectCompletion);
  child.on("exit", (code, signal) => {
    if (!settled) {
      rejectCompletion(
        new Error(`codex app-server exited before completion (code=${code}, signal=${signal})`),
      );
    }
  });
});
void completion.catch(() => {});

let stderr = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk: string) => {
  stderr += chunk;
  process.stderr.write(chunk);
});

async function stopChild() {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const waitForExit = (milliseconds: number) =>
    Promise.race([
      new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
      new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)),
    ]);

  child.stdin.end();
  child.kill();
  await waitForExit(3_000);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await waitForExit(3_000);
  }
}

async function main(): Promise<RpcMessage> {
  const timeout = setTimeout(() => {
    if (!settled) {
      child.kill();
    }
  }, TIMEOUT_MS);
  let completionTimeout: NodeJS.Timeout | undefined;

  try {
    await request("initialize", {
      clientInfo: {
        name: "codex_collab_probe",
        title: "Codex Collaboration Probe",
        version: "1.0.0",
      },
      capabilities: { experimentalApi: true },
    });
    notify("initialized");

    const threadResponse = await request<{ thread: { id: string } }>("thread/start", {
      cwd: probeDirectory,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      model: MODEL,
    });
    parentThreadId = threadResponse.thread.id;

    const turnResponse = await request<{ turn: { id: string } }>("turn/start", {
      threadId: parentThreadId,
      input: [{ type: "text", text: PROMPT }],
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
      model: MODEL,
      effort: "medium",
      collaborationMode: {
        mode: "default",
        settings: {
          model: MODEL,
          reasoning_effort: "medium",
        },
      },
    });
    parentTurnId = turnResponse.turn.id;

    if (completedNotification && isParentTurnCompletion(completedNotification)) {
      return completedNotification;
    }
    return await Promise.race([
      completion,
      new Promise<never>((_, rejectTimeout) => {
        completionTimeout = setTimeout(
          () => rejectTimeout(new Error(`Hard timeout after ${TIMEOUT_MS}ms`)),
          TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    clearTimeout(completionTimeout);
  }
}

try {
  const result = await main();
  if (result.params?.turn?.status !== "completed") {
    throw new Error(
      `Parent turn did not complete successfully: ${JSON.stringify(result.params?.turn)}`,
    );
  }
  settled = true;
  console.log(
    JSON.stringify({
      status: result.params?.turn?.status,
      parentThreadId,
      parentTurnId,
      notificationsPath,
    }),
  );
} catch (error) {
  settled = true;
  console.error(error instanceof Error ? error.stack : String(error));
  if (stderr) {
    console.error("codex app-server stderr was captured above.");
  }
  process.exitCode = 1;
} finally {
  await stopChild();
  rmSync(probeDirectory, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}
