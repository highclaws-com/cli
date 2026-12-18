import { execFileSync, spawn } from "node:child_process"
import { Command } from "commander"
import {
  ProxyConfig,
  getUserConfig,
  updateUserConfig
} from "../config"
import { siblingBin } from "../exec"
import { askSecrets } from "../output"

function generateKeypair(helper: string): Pick<ProxyConfig, "privateKey" | "publicKey"> {
  const output = execFileSync(helper, ["keygen"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"]
  })
  const keys = JSON.parse(output) as Partial<ProxyConfig>
  if (!keys.privateKey || !keys.publicKey) {
    throw new Error("proxy helper returned an invalid keypair")
  }
  return { privateKey: keys.privateKey, publicKey: keys.publicKey }
}

async function proxy(
  options: {
    reset: boolean; quiet?: boolean; endpoint?: string; sandboxKey?: string
    presharedKey?: boolean
  }
): Promise<void> {
  const helper = siblingBin("hc-proxy")
  if (options.reset) updateUserConfig("proxy", undefined)
  const saved = getUserConfig("proxy")
  // --endpoint and --sandbox-key override the saved values. Missing values are
  // asked in one go, so piped lines are not lost between them.
  let endpoint = options.endpoint ?? saved?.endpoint
  let serverPublicKey = options.sandboxKey ?? saved?.serverPublicKey
  let presharedKey = serverPublicKey === saved?.serverPublicKey ? saved?.presharedKey : undefined
  const labels = [
    ...(endpoint ? [] : ["Server WireGuard Endpoint"]),
    ...(serverPublicKey ? [] : ["Sandbox WireGuard Public Key"])
  ]
  if (labels.length || options.presharedKey) {
    const answers = await askSecrets([
      ...labels, "WireGuard Preshared Key (empty if the web UI shows none)"
    ])
    if (!endpoint) endpoint = answers.shift()
    if (!serverPublicKey) serverPublicKey = answers.shift()
    presharedKey = answers.shift()
  }
  if (!endpoint || !serverPublicKey) {
    throw new Error("the endpoint and the sandbox key are both required")
  }
  const config: ProxyConfig = {
    ...(saved ?? generateKeypair(helper)),
    endpoint,
    serverPublicKey,
    presharedKey
  }
  updateUserConfig("proxy", config)

  // With --quiet, stdout is only the client key; the helper's output goes to stderr.
  if (options.quiet) {
    console.log(config.publicKey)
  } else {
    console.log(`\nClient WireGuard Public Key:\n${config.publicKey}`)
    console.log("Paste this into the web UI, then turn on the Egress Proxy switch.")
    console.log("The proxy is running. Press Ctrl+C to stop it.\n")
  }

  const child = spawn(helper, [
    "serve"
  ], { stdio: ["pipe", options.quiet ? process.stderr : "inherit", "inherit"], windowsHide: true })
  child.stdin.end(JSON.stringify(config))
  const stop = (): void => {
    child.kill()
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  const code = await new Promise<number>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (exitCode, signal) => resolve(signal ? 0 : (exitCode ?? 1)))
  })
  process.off("SIGINT", stop)
  process.off("SIGTERM", stop)
  if (code !== 0) throw new Error(`proxy helper exited with code ${code}`)
}

export function registerProxy(program: Command): void {
  program
    .command("proxy")
    .description("proxy sandbox browser egress through this computer")
    .option("--reset", "reset the saved configuration and client key")
    .option("--endpoint <ip:port>", "the Server WireGuard Endpoint, used instead of the saved one")
    .option("--sandbox-key <key>", "the Sandbox WireGuard Public Key, used instead of the saved one")
    .option("--preshared-key", "ask for the WireGuard Preshared Key, replacing the saved one")
    .option("--quiet", "print only the Client WireGuard Public Key on stdout")
    .action(proxy)
}
