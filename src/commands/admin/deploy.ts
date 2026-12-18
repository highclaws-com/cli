import fs from "node:fs"
import path from "node:path"
import readline from "node:readline/promises"
import { Command } from "commander"
import { AdminContext } from "../../config"
import { escapeShell, run, SSH_OPTS } from "../../exec"
import { swarmExec } from "../../swarm-exec"

interface DeployOptions {
  portainer?: boolean
  removeStack?: boolean
  checkout?: boolean
  stack?: boolean
  services?: string[]
  secrets?: boolean
  modelListing?: boolean
  updateFirewall?: boolean
  pveImage?: boolean
  bindMountServices?: boolean
  recoverSandboxProxies?: boolean
}

export function registerDeploy(admin: Command, getCtx: () => AdminContext): void {
  const deploy = admin
    .command("deploy")
    .description("deployment helpers")
    .option("--secrets", "upload local secrets to every swarm node and the db node")
    .option("--model-listing", "upload secrets/models to every swarm node and restart the services that load models at startup")
    .option("--remove-stack", "remove the swarm-1 stack and wait for its services")
    .option("--checkout", "update the checkout on every swarm node without deploying services")
    .option("--stack", "update the checkout on every swarm node, then deploy the swarm-1 stack on the manager")
    .option("--services <names...>", "update services to their latest images, e.g. admission ui_landing")
    .option("--portainer", "deploy portainer on the manager swarm node and open the local tunnel")
    .option("--update-firewall", "apply the firewall to all swarm nodes")
    .option("--pve-image", "print and, after confirmation, run the pve_template_roll.sh commands for the saved base image")
    .option("--bind-mount-services", "force update swarm services that depend on host bind mounts")
    .option("--recover-sandbox-proxies", "recreate sandbox gateway routes from the database, via an rq_api task")
    .action(async (opts: DeployOptions) => {
      if (!opts.portainer && !opts.removeStack && !opts.checkout &&
          !opts.stack && !opts.secrets && !opts.modelListing && !opts.updateFirewall && !opts.pveImage &&
          !opts.bindMountServices && !opts.recoverSandboxProxies && !opts.services) {
        deploy.outputHelp()
        return
      }
      const { root, adminConfig } = getCtx()
      const manager = (adminConfig.swarm ?? []).find((n) => n.manager)
      if (!manager) {
        throw new Error("no swarm node with manager=true in secrets/cli.json")
      }
      const key = path.join(root, manager.ssh_key)
      const at = `${manager.ssh_usr}@${manager.ip}`
      const docker = manager.ssh_usr === "root" ? "docker" : "sudo docker"

      if (opts.secrets) {
        if (!adminConfig.db) {
          throw new Error("no 'db' entry in secrets/cli.json")
        }
        if (!fs.existsSync(path.join(root, "secrets", "config.env"))) {
          throw new Error(`missing ${path.join(root, "secrets", "config.env")}; refusing to upload an incomplete secrets bundle`)
        }
        for (const [i, n] of (adminConfig.pve ?? []).entries()) {
          console.log(`[secrets] pve ${i + 1}: saving secrets from ${n.ip} as ${n.ssh_usr}`)
          const rc = await run(
            "./scripts/pve_save_secrets.sh",
            [n.ssh_usr, n.ip],
            { cwd: root, env: { PVE_KEY: path.join(root, n.ssh_key) } }
          )
          if (rc !== 0) {
            throw new Error(`pve save secrets failed for ${n.ip} (exit ${rc})`)
          }
        }
        // Every swarm node, not just the manager: services such as rq_worker
        // run on any node and bind-mount secrets from that node's disk.
        const targets = [
          ...(adminConfig.swarm ?? []).map((n) => ({ name: `swarm node ${n.ip}`, node: n })),
          { name: `db ${adminConfig.db.ip}`, node: adminConfig.db }
        ]
        for (const { name, node } of targets) {
          console.log(`[secrets] uploading to ${name}`)
          const rc = await run(
            "./scripts/scp_secrets.sh",
            [node.ip, path.join(root, node.ssh_key), node.ssh_usr, node.ssh_usr === "root" ? "" : "sudo"],
            { cwd: root }
          )
          if (rc !== 0) {
            throw new Error(`secrets upload failed for ${name} (exit ${rc})`)
          }
        }
      }

      if (opts.modelListing) {
        // Every swarm node, since the services may run on any of them.
        for (const n of adminConfig.swarm ?? []) {
          const nodeKey = path.join(root, n.ssh_key)
          const dest = `${n.ssh_usr}@${n.ip}:${manager.src_path}/secrets/`
          console.log(`[model-listing] uploading secrets/models to ${n.ip}`)
          const rc = await run("scp", [...SSH_OPTS, "-i", nodeKey, "-r", "secrets/models", dest], { cwd: root })
          if (rc !== 0) {
            throw new Error(`models upload failed for ${n.ip} (exit ${rc})`)
          }
        }
        // They read the files, or for model_list the "Models" table, once at
        // startup, so restart them.
        for (const service of ["billing", "billing_worker", "connectors", "model_list"]) {
          console.log(`[model-listing] restarting swarm-1_${service}`)
          const rc = await run("ssh", [...SSH_OPTS, "-i", key, at, `${docker} service update --force swarm-1_${service}`])
          if (rc !== 0) {
            throw new Error(`restart failed for ${service} (exit ${rc})`)
          }
        }
      }

      if (opts.removeStack) {
        const remoteCmd = `
          wait_for_stack_down() {
            local namespace=$1
            while
              [ -n "$(${docker} service ls -q --filter label=com.docker.stack.namespace=$namespace)" ] ||
              [ -n "$(${docker} network ls -q --filter label=com.docker.stack.namespace=$namespace)" ]
            do
              echo "waiting for stack $namespace to be removed..."
              sleep 1
            done
          }
          ${docker} stack rm swarm-1 && wait_for_stack_down swarm-1
        `
        console.log(`removing swarm-1 stack on manager ${manager.ip}`)
        const rc = await run("ssh", [
          ...SSH_OPTS,
          "-i",
          key,
          at,
          remoteCmd
        ])
        if (rc !== 0) {
          throw new Error(`stack removal failed (exit ${rc})`)
        }
      }

      if (opts.checkout || opts.stack) {
        if (!manager.src_path) {
          throw new Error("no src_path on the manager swarm node in secrets/cli.json")
        }
        const gitCmd = [
          "git fetch --depth=1 --no-recurse-submodules origin deploy",
          "git checkout --no-recurse-submodules -B deploy origin/deploy",
          "git submodule update --init --depth=1"
        ].join(" && ")
        // Update the checkout on every swarm node, not just the manager: bind
        // mounts read from the disk of the node running the task. All nodes are
        // provisioned alike, so they share the manager's src_path.
        for (const n of adminConfig.swarm ?? []) {
          const shell = n.ssh_usr === "root" ? "bash" : "sudo bash"
          const remoteCmd = `${shell} -c 'cd ${manager.src_path} && ${gitCmd}'`
          const nodeKey = path.join(root, n.ssh_key)
          const nodeAt = `${n.ssh_usr}@${n.ip}`
          console.log(`updating checkout on swarm node ${n.ip}`)
          console.log(`$ ssh -i ${nodeKey} ${nodeAt} -- ${remoteCmd}`)
          const rc = await run("ssh", [
            ...SSH_OPTS,
            "-i",
            nodeKey,
            nodeAt,
            "--",
            remoteCmd
          ])
          if (rc !== 0) {
            throw new Error(`checkout update failed on ${n.ip} (exit ${rc})`)
          }
        }
      }

      if (opts.stack) {
        const stackCmd = [
          "source config.env",
          "docker stack deploy --prune --compose-file swarm_service.yml swarm-1 --detach=false --with-registry-auth"
        ].join(" && ")
        const shell = manager.ssh_usr === "root" ? "bash" : "sudo bash"
        const remoteCmd = `${shell} -c 'cd ${manager.src_path} && ${stackCmd}'`
        console.log(`deploying swarm-1 stack on manager ${manager.ip}`)
        console.log(`$ ssh -i ${key} ${at} -- ${remoteCmd}`)
        const rc = await run("ssh", [
          ...SSH_OPTS,
          "-i",
          key,
          at,
          "--",
          remoteCmd
        ])
        if (rc !== 0) {
          throw new Error(`stack deploy failed (exit ${rc})`)
        }
      }

      for (const service of opts.services ?? []) {
        console.log(`[service] force updating swarm-1_${service} on manager ${manager.ip}`)
        const cmd = `
          image=$(${docker} service inspect ${escapeShell(`swarm-1_${service}`)} \\
            --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}') || exit $?
          ${docker} service update --force --with-registry-auth \\
            --image "\${image%@*}" ${escapeShell(`swarm-1_${service}`)}
        `
        const rc = await run("ssh", [...SSH_OPTS, "-i", key, at, cmd])
        if (rc !== 0) {
          throw new Error(`service update failed for ${service} (exit ${rc})`)
        }
      }

      if (opts.recoverSandboxProxies) {
        console.log("[recover-sandbox-proxies] restoring sandbox gateway routes")
        const { code, stdout } = await swarmExec(
          getCtx(), "rq_api", "python sandbox_proxy_restore.py"
        )
        console.log(stdout.trim())
        if (code !== 0) {
          throw new Error(`recover-sandbox-proxies failed (exit ${code})`)
        }
      }

      if (opts.portainer) {
        if (!manager.src_path) {
          throw new Error("no src_path on the manager swarm node in secrets/cli.json")
        }
        const remoteCmd = `cd ${manager.src_path} && ${docker} compose -f portainer.yml up --detach --remove-orphans`
        console.log(`[1/2] deploying portainer on manager ${manager.ip}`)
        console.log(`$ ssh -i ${key} ${at} -- ${remoteCmd}`)
        const rc = await run("ssh", [
          ...SSH_OPTS,
          "-i",
          key,
          at,
          "--",
          remoteCmd
        ])
        if (rc !== 0) {
          throw new Error(`deploy failed (exit ${rc})`)
        }

        console.log(`\n\x1b[1;32m 🚀 visit: https://127.0.0.1:9443/ \x1b[0m`)
        console.log(`[2/2] tunneling 127.0.0.1:9443 to manager ${manager.ip}; keep this session running, ctrl+c to stop`)
        const tunnelArgs = [
          ...SSH_OPTS,
          "-i",
          key,
          "-N",
          "-L",
          "9443:127.0.0.1:9443",
          at
        ]
        console.log(`$ ssh -i ${key} -N -L 9443:127.0.0.1:9443 ${at}`)
        const tc = await run("ssh", tunnelArgs)
        if (tc !== 0) {
          throw new Error(`tunnel ended (exit ${tc})`)
        }
      }

      if (opts.pveImage) {
        const img = adminConfig.pve_base_image
        const targets = adminConfig.pve ?? []
        if (targets.length === 0) {
          throw new Error("no 'pve' entries in secrets/cli.json")
        }
        if (!img?.url_prefix || !img.url_path || !img.url_img) {
          throw new Error("no pve_base_image saved")
        }
        const url = `${img.url_prefix}/${img.url_path}/${img.url_img}`
        targets.forEach((n, i) => {
          console.log(`\x1b[1;32m [${i + 1}] ./scripts/pve_template_roll.sh ${n.ip} ${url} \x1b[0m`)
        })
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
        let answer
        try {
          const plural = targets.length > 1 ? "s" : ""
          answer = (await rl.question(`run ${targets.length} command${plural}? (y/N) `)).trim().toLowerCase()
        } catch {
          throw new Error("input closed, nothing ran")
        } finally {
          rl.close()
        }
        if (answer !== "y" && answer !== "yes") {
          console.log("skipped, nothing ran")
          return
        }
        for (const [i, n] of targets.entries()) {
          console.log(`[pve-image ${i + 1}] rolling template on ${n.ip}`)
          const rc = await run(
            "./scripts/pve_template_roll.sh",
            [n.ip, url],
            { cwd: root, env: { PVE_KEY: path.join(root, n.ssh_key) } }
          )
          if (rc !== 0) {
            throw new Error(`pve template roll failed for ${n.ip} (exit ${rc})`)
          }
        }
      }

      if (opts.updateFirewall) {
        const swarm = adminConfig.swarm ?? []
        if (swarm.length === 0) {
          throw new Error("no 'swarm' entries in secrets/cli.json")
        }
        for (const n of swarm) {
          console.log(`[firewall] applying on ${n.ip} as ${n.ssh_usr}`)
          const rc = await run(
            "./scripts/pve_firewall.sh",
            [n.ssh_usr, n.ip],
            { cwd: root, env: { PVE_KEY: path.join(root, n.ssh_key) } }
          )
          if (rc !== 0) {
            throw new Error(`firewall failed for ${n.ip} (exit ${rc})`)
          }
        }
      }

      if (opts.bindMountServices) {
        console.log(`[bind-mount-services] restarting services on manager ${manager.ip}`)
        const cmd = `
          services=$(${docker} service ls -q --filter label=com.docker.stack.namespace=swarm-1) || exit $?
          for service in $services; do
            mounts=$(${docker} service inspect "$service" --format \
              '{{range .Spec.TaskTemplate.ContainerSpec.Mounts}}{{if eq .Type "bind"}}bind{{end}}{{end}}') || exit $?
            if [ -n "$mounts" ]; then
              ${docker} service inspect "$service" --format '{{.Spec.Name}}' || exit $?
              ${docker} service update --force "$service" || exit $?
            fi
          done
        `
        const rc = await run("ssh", [...SSH_OPTS, "-i", key, at, cmd])
        if (rc !== 0) {
          throw new Error(`bind-mount-services update failed (exit ${rc})`)
        }
      }
    })
}
