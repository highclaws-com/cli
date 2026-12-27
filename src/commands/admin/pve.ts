import fs from "node:fs"
import path from "node:path"
import readline from "node:readline/promises"
import { Command } from "commander"
import { AdminContext } from "../../config"
import { escapeShell, run, runCapture, SSH_OPTS } from "../../exec"
import { printRows } from "../../output"
import { ssh, swarmExec } from "../../swarm-exec"

interface PveOptions {
  proxmox?: boolean
  updateFirewall?: boolean
  baseImages?: boolean
  removeNodeVm?: string
  fetchSecrets?: boolean
  toggleDraining?: string
  status?: boolean
}

const DEFAULT_URL_PREFIX = "https://cloud.debian.org/images/cloud"

const isLocal = (h: string): boolean => !h.startsWith("/") && !h.includes("//")

function pickHrefs(html: string, ok: (h: string) => boolean): string[] {
  return [...new Set([...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter(ok))].sort()
}

async function listNames(url: string, ok: (h: string) => boolean): Promise<string[]> {
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(`listing ${url} failed (HTTP ${res.status})`)
  }
  return pickHrefs(await res.text(), (h) => isLocal(h) && ok(h))
}

async function select(
  rl: readline.Interface,
  step: number,
  total: number,
  label: string,
  options: string[]
): Promise<string> {
  if (options.length === 0) {
    throw new Error(`no options listed for ${label}`)
  }
  console.log(`\n[${step}/${total}] select ${label}:`)
  options.forEach((o, i) => console.log(`  [${i + 1}] ${o}`))
  for (;;) {
    let answer
    try {
      answer = (await rl.question("> ")).trim()
    } catch {
      throw new Error("aborted, nothing saved")
    }
    if (answer === "") {
      throw new Error("aborted, nothing saved")
    }
    const n = Number(answer)
    if (Number.isInteger(n) && n >= 1 && n <= options.length) {
      return options[n - 1]
    }
    console.log("invalid choice, try again")
  }
}

async function baseImages(ctx: () => AdminContext): Promise<void> {
  const { root, adminConfig } = ctx()
  const prev = adminConfig.pve_base_image ?? {}
  console.log("current values in secrets/cli.json:")
  console.log(`  url_prefix : ${prev.url_prefix ?? "empty"}`)
  console.log(`  url_path   : ${prev.url_path ?? "empty"}`)
  console.log(`  url_img    : ${prev.url_img ?? "empty"}`)
  const prefix = (prev.url_prefix ?? DEFAULT_URL_PREFIX).replace(/\/+$/, "")
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const distro = await select(
      rl, 1, 3, "distribution",
      (await listNames(`${prefix}/`, (h) => h.endsWith("/"))).map((h) => h.slice(0, -1))
    )
    const build = await select(
      rl, 2, 3, `build of ${distro}`,
      (await listNames(`${prefix}/${distro}/`, (h) => h.endsWith("/"))).map((h) => h.slice(0, -1))
    )
    const img = await select(
      rl, 3, 3, `image of ${distro}/${build}`,
      await listNames(`${prefix}/${distro}/${build}/`, (h) => h.endsWith(".qcow2"))
    )
    adminConfig.pve_base_image = { url_prefix: prefix, url_path: `${distro}/${build}`, url_img: img }
    fs.writeFileSync(
      path.join(root, "secrets", "cli.json"),
      JSON.stringify(adminConfig, null, 2) + "\n"
    )
    console.log("saved to secrets/cli.json")
  } finally {
    rl.close()
  }
}

export function registerPve(admin: Command, getCtx: () => AdminContext): void {
  const pve = admin
    .command("pve")
    .description("pve helpers")
    .option("--proxmox", "show the proxmox web endpoints")
    .option("--update-firewall", "apply the pve firewall whitelisting all swarm nodes")
    .option("--base-images", "interactively pick the debian base image and save it to cli.json")
    .option("--remove-node-vm <node_id>", "destroy the VM matching a sandbox node_id")
    .option("--fetch-secrets", "save generated secrets from every PVE host locally")
    .option("--toggle-draining <n>", "switch host <n> of --proxmox between online and draining (no new sandboxes)")
    .option("--status", "show whether each host is online or draining, its running sandboxes, and usage")
    .action(async (opts: PveOptions) => {
      if (!opts.proxmox && !opts.updateFirewall && !opts.baseImages &&
          !opts.removeNodeVm && !opts.fetchSecrets && !opts.toggleDraining && !opts.status) {
        pve.outputHelp()
        return
      }
      const { root, adminConfig } = getCtx()
      if (!adminConfig.pve || adminConfig.pve.length === 0) {
        throw new Error("no 'pve' entries in secrets/cli.json")
      }

      if (opts.baseImages) {
        await baseImages(getCtx)
        return
      }

      if (opts.fetchSecrets) {
        for (const [i, n] of adminConfig.pve.entries()) {
          console.log(`[fetch-secrets] pve ${i + 1}: saving secrets from ${n.ip} as ${n.ssh_usr}`)
          const rc = await run(
            "./scripts/pve_save_secrets.sh",
            [n.ssh_usr, n.ip],
            { cwd: root, env: { PVE_KEY: path.join(root, n.ssh_key) } }
          )
          if (rc !== 0) {
            throw new Error(`pve save secrets failed for ${n.ip} (exit ${rc})`)
          }
        }
      }

      if (opts.removeNodeVm) {
        const name = `selfhost-${opts.removeNodeVm}`
        for (const target of adminConfig.pve) {
          const key = path.join(root, target.ssh_key)
          const at = `${target.ssh_usr}@${target.ip}`
          const lookupCommand = `qm list | awk -v name=${escapeShell(name)}` +
            ` '$2 == name {print $1}'`
          const lookup = await runCapture("ssh", [
            ...SSH_OPTS,
            "-i", key, at, lookupCommand
          ])
          if (lookup.code !== 0) throw new Error(`VM lookup failed on ${target.ip}`)
          const vmid = lookup.stdout.trim()
          if (!vmid) continue
          console.log(`${vmid} (${name}) on ${target.ip}`)
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
          const answer = (await rl.question("destroy this VM? (y/N) ")).trim().toLowerCase()
          rl.close()
          if (answer !== "y" && answer !== "yes") {
            console.log("skipped, nothing removed")
            return
          }
          const command = `set -e; if qm status ${vmid} | grep -q 'status: running';` +
            ` then qm stop ${vmid}; qm wait ${vmid}; fi;` +
            ` qm destroy ${vmid} --destroy-unreferenced-disks 1 --purge 1`
          const rc = await run("ssh", [
            ...SSH_OPTS,
            "-i", key, at, command
          ])
          if (rc !== 0) throw new Error(`VM removal failed on ${target.ip} (exit ${rc})`)
          return
        }
        throw new Error(`no PVE VM found with name ${name}`)
      }

      if (opts.toggleDraining) {
        const target = adminConfig.pve[Number(opts.toggleDraining) - 1]
        if (!target) {
          throw new Error("no matching 'pve' entry in secrets/cli.json")
        }
        const { code, stdout } = await swarmExec(
          getCtx(), "admission",
          `curl -fsS -X POST http://localhost:8000/internal/host/toggle-status/${target.ip} -H 'X-User-Uid: 1'`
        )
        if (code !== 0) {
          throw new Error(`toggle draining failed for ${target.ip} (exit ${code})`)
        }
        console.log(stdout)
      }

      if (opts.status) {
        const { code, stdout } = await swarmExec(
          getCtx(), "admission",
          "curl -fsS http://localhost:8000/internal/host/state -H 'X-User-Uid: 1'"
        )
        if (code !== 0) {
          throw new Error(`host status lookup failed (exit ${code})`)
        }
        const state = JSON.parse(stdout)
        const rows = []
        for (const [i, n] of adminConfig.pve.entries()) {
          const vms = await ssh(root, n, "qm list")
          if (vms.code !== 0) {
            throw new Error(`VM listing failed on ${n.ip} (exit ${vms.code})`)
          }
          const sandboxes = vms.stdout.split("\n").filter((line) => line.includes(" selfhost-"))
          const running = sandboxes.filter((line) => line.includes(" running "))
          const usage = state.usage[n.ip]
          let load = ["-", "-", "-"]
          if (usage?.ram !== undefined) {
            const { ram, disk } = state.capacity[n.ip].capacity
            load = [
              `${usage.ram.toFixed()}/${ram.toFixed()}`,
              `${usage.disk.toFixed()}/${disk.toFixed()}`,
              `${(usage.cpu * 100).toFixed()}%`
            ]
          }
          rows.push([i + 1, n.ip, state.status[n.ip], sandboxes.length, running.length, ...load])
        }
        printRows(["N", "HOST", "STATUS", "SANDBOXES", "RUNNING", "RAM GiB", "DISK GiB", "CPU"], rows)
        console.log(`${state.total_free_units} of ${state.total_units} units free`)
      }

      if (opts.proxmox) {
        adminConfig.pve.forEach((n, i) => {
          console.log(`[${i + 1}] https://${n.ip}:${n.web_port}/ (user: ${n.ssh_usr}, pass: ${n.web_pass})`)
          console.log(`    ssh -i ${n.ssh_key} ${n.ssh_usr}@${n.ip}`)
        })
      }

      if (opts.updateFirewall) {
        const swarmIps = (adminConfig.swarm ?? []).map((n) => n.ip)
        if (swarmIps.length === 0) {
          throw new Error("no 'swarm' entries in secrets/cli.json")
        }
        for (const [i, n] of adminConfig.pve.entries()) {
          console.log(`[pve ${i + 1}] applying firewall on ${n.ip}; whitelist: ${swarmIps.join(", ")}`)
          const rc = await run(
            "./scripts/pve_firewall.sh",
            [n.ssh_usr, n.ip, ...swarmIps],
            { cwd: root, env: { PVE_KEY: path.join(root, n.ssh_key) } }
          )
          if (rc !== 0) {
            throw new Error(`firewall failed for ${n.ip} (exit ${rc})`)
          }
        }
      }
    })
}
