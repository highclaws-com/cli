import fs from "node:fs"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import os from "node:os"
import path from "node:path"
import { Command } from "commander"
import { USER_CACHE_DIR, USER_CONFIG_PATH, getUserConfig, updateUserConfig } from "../config"
import { run, siblingBin } from "../exec"
import { askSecrets } from "../output"
import { listClients, sandboxIdByName, tunnelEndpoint } from "./sandbox"

// Sandbox TCP port of the SSH server that accepts the reverse forward.
const REVERSE_SSH_PORT = 2022

// Base64url JSON of the endpoint's transport fields, addressed to sandbox
// TCP `port`: no SSH keys, e.g. destination "10.20.0.5" -> "10.20.0.5:2022".
export function tunnelValue(decoded: any, port: number): string {
  return Buffer.from(JSON.stringify({
    server: decoded.server,
    destination: `${decoded.destination}:${port}`,
    uuid: decoded.uuid,
    pbk: decoded.pbk,
    sid: decoded.sid,
    sni: decoded.sni
  })).toString("base64url")
}

// Longest wait between reconnects.
const RETRY_MAX_MS = 10 * 60 * 1000

// Reverse-forwards the sandbox's 127.0.0.1:<port> to this computer's sshd on
// port 22. With a sandbox name, it reconnects forever with the saved endpoint,
// waiting 1s, 2s, 4s... up to 10 min; a login resets the wait.
async function safeExpose(
  sandbox: string | undefined,
  tunnel: string | undefined,
  options: { reset?: boolean; printDefaultName?: boolean; id?: boolean }
): Promise<void> {
  const hostname = os.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "").slice(0, 32) || "localhost"
  if (options.printDefaultName) {
    console.log(hostname)
    return
  }
  const helper = siblingBin("hc-proxy")
  fs.accessSync(helper, fs.constants.X_OK)
  if (!sandbox) {
    const saved = options.reset ? undefined : getUserConfig("reverse_ssh")?.[""]
    const endpoint = saved ?? (await askSecrets(["Endpoint"]))[0]
    return runTunnel(helper, endpoint, () => {
      updateUserConfig("reverse_ssh", { ...getUserConfig("reverse_ssh"), "": endpoint })
      console.error(`Saved endpoint to ${USER_CONFIG_PATH}`)
    })
  }
  const name = tunnel ?? hostname
  let sandboxId = options.id ? sandbox : undefined
  let endpoint: string | undefined
  // True once this run has logged in to the sandbox, even if the tunnel dropped since.
  let connected = false
  // True if the sandbox refused our key on the last attempt.
  let denied = false
  let wait = 1000
  while (true) {
    try {
      // `hc safe-expose HC-HQ laptop` asks the server for HC-HQ's sandbox ID, for example 812.
      // `hc safe-expose --id 812 laptop` uses 812 directly.
      if (sandboxId === undefined) {
        sandboxId = await sandboxIdByName(sandbox)
      }
      const key = `${sandboxId}:${name}`
      // --reset skips the saved endpoint. Reconnects reuse the endpoint already in memory.
      if (!endpoint && !options.reset) endpoint = getUserConfig("reverse_ssh")?.[key]
      if (!endpoint) {
        // No key yet (first connection, or --reset): add this computer and get its key.
        endpoint = await fetchEndpoint(sandboxId, name, key)
      } else if (denied) {
        // Reset now, so if a request below fails (e.g. login expired), the next
        // retry tries the saved key again.
        denied = false
        if (connected) {
          // The key worked earlier in this run, so the user just changed something.
          const { clients } = await listClients(sandboxId)
          if (clients.some((c: any) => c.name === name)) {
            // The user rotated the key: get the new one.
            endpoint = await fetchEndpoint(sandboxId, name, key)
          } else {
            // The user removed this computer: exit, so it stays removed.
            console.error(`${name} was removed from the sandbox`)
            return
          }
        } else {
          // The key saved by an earlier run no longer works, and the user wants to
          // connect: get the current key. This adds the computer again if it was removed.
          endpoint = await fetchEndpoint(sandboxId, name, key)
        }
      } else {
        // The key was not refused, e.g. the network dropped: keep using the saved key.
      }
      // SSH login resets the retry delay. If the tunnel drops, the loop starts it again.
      await runTunnel(
        helper,
        endpoint,
        () => {
          wait = 1000
          connected = true
        },
        () => { denied = true },
        createHash("sha256").update(key).digest("hex")
      )
    } catch (e) {
      console.error(`error: ${(e as Error).message}`)
    }
    console.error(`retrying in ${wait / 1000}s`)
    await new Promise((resolve) => setTimeout(resolve, wait))
    wait = Math.min(wait * 2, RETRY_MAX_MS)
  }
}

async function fetchEndpoint(sandboxId: string, name: string, key: string): Promise<string> {
  const endpoint = await tunnelEndpoint(sandboxId, name)
  updateUserConfig("reverse_ssh", { ...getUserConfig("reverse_ssh"), [key]: endpoint })
  return endpoint
}

// One SSH run of the tunnel. Ctrl+C or SIGTERM stops ssh and exits.
// The endpoint decodes to JSON with the client's SSH key ("key"), the sandbox
// host key ("host_key"), and the client's sandbox port ("port"). `onLogin` is
// called once ssh logs in, and again when it ends without error.
async function runTunnel(
  helper: string, endpoint: string, onLogin?: () => void, onDenied?: () => void, namespace = ""
): Promise<void> {
  const helperPath = helper.split(path.sep).join("/")
  const quotedHelper = process.platform === "win32"
    ? `"${helperPath}"`
    : `'${helperPath.replace(/'/g, "'\\''")}'`
  const decoded = JSON.parse(Buffer.from(endpoint, "base64url").toString("utf8"))
  // Re-encode transport fields so ProxyCommand receives no shell syntax or SSH keys.
  // ssh passes its environment to ProxyCommand, keeping the value out of argv.
  const TUNNEL = tunnelValue(decoded, REVERSE_SSH_PORT)
  const dir = path.join(USER_CACHE_DIR, "safe-expose", namespace)
  const keyFile = path.join(dir, "key")
  const knownHostsFile = path.join(dir, "known_hosts")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(keyFile, decoded.key, { mode: 0o600 })
  if (process.platform === "win32") {
    const code = await run("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      [
        "$ErrorActionPreference = 'Stop'",
        "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
        "$acl = New-Object System.Security.AccessControl.FileSecurity",
        "$acl.SetOwner($user)",
        "$acl.SetAccessRuleProtection($true, $false)",
        "$acl.AddAccessRule(" +
          "[System.Security.AccessControl.FileSystemAccessRule]::new(" +
          "$user, 'FullControl', 'Allow'))",
        "[System.IO.File]::SetAccessControl($env:SSH_KEY_FILE, $acl)"
      ].join("; ")
    ], { env: { SSH_KEY_FILE: keyFile } })
    if (code !== 0) throw new Error("failed to set SSH key file permissions")
  } else {
    fs.chmodSync(keyFile, 0o600)
  }
  fs.writeFileSync(knownHostsFile, `sandbox ${decoded.host_key}\n`)

  const child = spawn("ssh", [
    "-N",
    "-o", "BatchMode=yes",
    "-o", "LogLevel=VERBOSE",
    "-o", "ExitOnForwardFailure=yes",
    // Exit within about 90s when the network silently drops the connection.
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "HostKeyAlias=sandbox",
    "-o", `UserKnownHostsFile="${knownHostsFile.split(path.sep).join("/")}"`,
    "-o", "StrictHostKeyChecking=yes",
    "-o", `ProxyCommand=${quotedHelper.replace(/%/g, "%%")} ssh-tunnel`,
    "-R", `127.0.0.1:${decoded.port}:127.0.0.1:22`,
    "-i", keyFile,
    `tunnel${decoded.port}@sandbox`
  ], { stdio: ["inherit", "inherit", "pipe"], env: { ...process.env, TUNNEL } })
  const save = () => onLogin?.()
  // Save once ssh logs in (OpenSSH prints this at LogLevel=VERBOSE), so a dropped tunnel still remembers.
  // Whether ssh printed "remote port forwarding failed", e.g. for port 2222.
  let remoteForwardFailed = false
  child.stderr!.on("data", (chunk) => {
    process.stderr.write(chunk)
    if (String(chunk).includes("Authenticated to ")) save()
    if (String(chunk).includes("Permission denied (publickey")) onDenied?.()
    if (String(chunk).includes("remote port forwarding failed")) remoteForwardFailed = true
  })
  let interrupted = false
  const onInterrupt = () => {
    interrupted = true
    child.kill("SIGINT")
  }
  process.on("SIGINT", onInterrupt)
  process.on("SIGTERM", onInterrupt)
  try {
    const [code, signal] = await once(child, "close")
    if (code !== 0 && !interrupted && signal !== "SIGINT") {
      if (remoteForwardFailed) {
        throw new Error(
          `sandbox port ${decoded.port} is already in use: another ` +
            "`hc safe-expose` with this endpoint is still connected, on this " +
            "or another computer. Stop it, then run this again"
        )
      } else {
        throw new Error(`ssh exited with code ${code}`)
      }
    }
    // Save on normal exit or Ctrl+C; SSH errors skip saving.
    save()
    if (interrupted) process.exit(0)
  } finally {
    process.off("SIGINT", onInterrupt)
    process.off("SIGTERM", onInterrupt)
  }
}

export function registerSafeExpose(program: Command): void {
  program
    .command("safe-expose [sandbox] [tunnel]")
    .description(
      "let the sandbox reach this computer's SSH server (port 22); with a sandbox " +
        "name, keep reconnecting as tunnel <tunnel> (default: this hostname)"
    )
    .option("--reset", "use a new endpoint instead of the saved one")
    .option("--print-default-name", "print the default tunnel name and exit")
    .option("--id", "<sandbox> is the sandbox's provision_id instead of its name")
    .action(safeExpose)
}
