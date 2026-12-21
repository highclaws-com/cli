import path from "node:path"
import { Command } from "commander"
import { AdminContext } from "../../config"
import { escapeShell, run, SSH_OPTS } from "../../exec"

export function registerCa(admin: Command, getCtx: () => AdminContext): void {
  const ca = admin
    .command("ca")
    .description("internal CA helpers")
    .option("--list", "list the trusted roots and show which one is active")
    .option("--create [duration]", "create a new root and trust it, without activating it (default: 87600h)")
    .option("--activate <sha256>", "sign new certificates with this root")
    .option("--remove <sha256>", "stop trusting an inactive root and delete its keys")
    .option("--force", "with --remove, remove a root that has not expired")
    .option("--verify <values...>", "test mTLS between a root and a sandbox: <sha256> <domain> <ip> <port>")
    .option("--force-update-trust-or-renew-certs", "restart the swarm gateways to update their roots and certificates now")
    .action(async (opts: object) => {
      if (Object.keys(opts).length === 0) {
        ca.outputHelp()
        return
      }
      const { root, adminConfig } = getCtx()
      const manager = (adminConfig.swarm ?? []).find((n) => n.manager)
      if (!manager) {
        throw new Error("no swarm node with manager=true in secrets/cli.json")
      }
      if (!manager.src_path) {
        throw new Error("no src_path on the manager swarm node in secrets/cli.json")
      }
      const args = process.argv.slice(process.argv.indexOf("ca") + 1)
      const sudo = manager.ssh_usr === "root" ? "" : "sudo "
      const remoteCmd =
        `cd ${escapeShell(manager.src_path)} && ` +
        `${sudo}./scripts/ca_root_rotate.py swarm ${args.map(escapeShell).join(" ")}`
      const rc = await run("ssh", [
        ...SSH_OPTS,
        "-i",
        path.join(root, manager.ssh_key),
        `${manager.ssh_usr}@${manager.ip}`,
        remoteCmd
      ])
      if (rc !== 0) {
        throw new Error(`ca failed (exit ${rc})`)
      }
    })
}
