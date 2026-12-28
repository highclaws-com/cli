# hc

> If you are an AI agent, see [AGENTS.md](AGENTS.md).
>
> If you are looking for smart phone APP, consider using a 3rd party Android client: https://github.com/yison09/highclaws-phone

A thin desktop tray and CLI tool for exposing your local machine to HighClaws sandboxes, syncing files, and proxying cloud browser egress, etc.

<table>
  <tr>
    <td width="31%" align="center" valign="top">
      <img
        src="assets/readme-gui-login.png"
        alt="HighClaws GUI login screen with Open Browser and login code fields"
      />
      <br />
      <b>Sign in with the login code</b>
    </td>
    <td width="60%" align="center" valign="top">
      <img
        src="assets/readme-gui-connections.png"
        alt="HighClaws GUI showing hc-hq connected to testbench and front-desk ready to connect"
      />
      <br />
      <b>Connect and disconnect your computers with cloud sandboxes</b>
    </td>
  </tr>
</table>

## Quick Start

Get the file for your computer from the
[download page](https://github.com/highclaws-com/cli/releases/latest).
It is a rolling release, updated together with the HighClaws website, so what
you download should always work with the service you use today.

| Computer | File |
| --- | --- |
| Windows | `hc-win.zip` |
| Mac with Apple chip (M1 or later) | `hc-mac-arm64.zip` |
| Mac with Intel chip | `hc-mac-x64.zip` |
| Linux x64 | `hc-linux-x64.tar.gz` |
| Linux arm64 | `hc-linux-arm64.tar.gz` |

Unzip it and double-click `hc-gui` to open the GUI. On first open, Windows
needs **More info → Run anyway**, and macOS needs **System Settings → Privacy &
Security → Open Anyway**.

> [!NOTE]
> We rely on transparency rather than a paid signing certificate for trust:
> every file is built by GitHub from the open source code in this repo, with
> [public build logs](https://github.com/highclaws-com/cli/actions).

The GUI does one thing: connect this computer to your sandbox. Through that
connection, your cloud agent can do everything `hc` does for you; just ask it.

For manual operation and the full feature set, use `hc`, the command-line
tool described below.

## Usage

```sh
# log in and save the platform JWT
hc auth login
# remove the saved credentials
hc auth logout
# show the account, its plan, what it has used and may use, and usage per model
hc account plan
hc account quota
hc account model-usage
# redeem an invite code
hc account redeem <code>
# list the sizes a sandbox can be created with
hc sandbox ls-tiers
# list sandboxes; add --json to any sandbox or connector command for JSON
hc sandbox ls
# print the ID of the newest sandbox with this name, and a sandbox's host
hc sandbox get-id <name>
hc sandbox get-host <id>
# print a sandbox's provision row and manager overview
hc sandbox inspect <id>
# list saved connectors: models, free-models, ims, or vaults
hc connector ls models
# list the providers of a kind and the fields each one takes
hc connector schema ims
# save or delete a connector
hc connector new ims --provider Discord --name my-bot --key bot_token
hc connector rm ims <connector-id>
# create a sandbox whose default agent uses a model connector
hc sandbox create <tier> <name> --model <connector-id>
# recover the files of a deleted sandbox into a new one, or delete them for good
hc sandbox ls-recoverable
hc sandbox rm-recoverable <id>
hc sandbox create <tier> <name> --recover <id> --restore agents
# or return at once and check a job later
hc sandbox create <tier> <name> --detach
hc sandbox job <job-id>
# set an agent's display name and model; creates the agent if it is new
hc sandbox bind <id> agents "agent-3f9c1a2b7d4e5f60:Research Lead=<connector-id>"
# remove an agent
hc sandbox unbind <id> agents agent-3f9c1a2b7d4e5f60
# set an agent's messaging apps or vaults
hc sandbox bind <id> ims agent-3f9c1a2b7d4e5f60:=<connector-id>,<connector-id>
hc sandbox bind <id> vaults agent-3f9c1a2b7d4e5f60:=<connector-id>
# set an agent's persona, or the sandbox timezone
hc sandbox persona <id> ./persona.txt
hc sandbox timezone <id> Asia/Shanghai
# rename, show usage, list agents, or delete
hc sandbox rename <id> <new-name>
hc sandbox usage <id>
hc sandbox ls-agents <id>
hc sandbox rm <id> [--preserve-bkt <true|false>]
# send a message to the sandbox agent and print its reply
hc sandbox msg <host> "pause my daily report job"
# show the last file backup, or start one now
hc sandbox file-backup <host>
hc sandbox file-backup <host> --trigger
# list a folder of the backup
hc sandbox file-backup <host> --list /
# restart the sandbox agent when it stops answering
hc sandbox restart <host>
# let the sandbox reach this computer's SSH server
hc safe-expose
# reach the sandbox's private TCP service from this computer
hc safe-forward 1080
# route sandbox browser egress through this computer
hc proxy
# expose a local TCP service through Cloudflare
hc expose tcp:43817
# expose a local HTTP service through Cloudflare
hc expose http:8000
# expose a local HTTPS service through Cloudflare
hc expose https:8443
# mount a sandbox worktree over WebDAV
hc sync mount <host> <worktree> ./dir
# sync files with rsync
hc sync rsync -ar rsync://rsync@<upstream_ip>:<port>/data/<worktree> ./dir
# replace the saved sync token
hc sync --token
```

Secrets (the endpoint, the sync token, the preshared key, connector keys) are
asked for, not passed as arguments; see Secret values in [AGENTS.md](AGENTS.md).
`<host>` is the HOST column of `hc sandbox ls`. The CLI adds the domain.

The user config file (`~/.config/highclaws/config.json` on Linux) can set
`"domain"` (default `highclaws.com`).

## Windows setup

### Mount (WinFsp)

`hc sync mount` uses rclone, which mounts through WinFsp on Windows. Install it
once (admin); mounting then runs as a normal user.

```powershell
winget install WinFsp.WinFsp
```

Or download the MSI from <https://winfsp.dev/rel/>.

## macOS setup

### Mount (macFUSE)

`hc sync mount` uses rclone, which mounts through macFUSE on macOS. Install it
once from <https://macfuse.io/>.

## Examples

### Connect a computer

Let the sandbox reach this computer's SSH server (port 22). Enable an SSH
server on the target first; see the Linux, macOS, and Windows sections below.

```sh
hc safe-expose
```

It asks for `ENDPOINT`, the value shown in the sandbox console, also
printed by `hc sandbox get-endpoint <id> <name>`, where `<name>` names this
computer, e.g. `laptop`. Each computer needs its own name. It is saved after a
successful connection; `--reset` asks again. Press Ctrl+C to stop.

Ask the sandbox agent to SSH to this computer.

### Linux SSH server

Install and start OpenSSH server (Debian/Ubuntu):

```sh
sudo apt install openssh-server
```

### macOS SSH server

Enable Remote Login: **Apple Menu > System Settings > General > Sharing**, then
toggle on **Remote Login**.

Test locally:

```sh
ssh "$(whoami)"@localhost
```

### Windows SSH server

Admin PowerShell:

```powershell
# 1. install OpenSSH Server
# reset sources to avoid the msstore source stalling the install
winget source reset --force
winget source update
winget install "OpenSSH Preview" --source winget

# 2. start sshd and enable it at boot
Start-Service sshd
Set-Service sshd -StartupType Automatic

# 3. create a dedicated user with a password
net user sshagent * /add

# optional: grant admin rights
net localgroup Administrators sshagent /add

# 4. test SSH locally
ssh sshagent@localhost
```

If step 4 fails, check:

```powershell
Get-Service sshd
Test-NetConnection localhost -Port 22
```

### Exposing a local model

Token:

```sh
TOKEN=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
printf 'API token: %s\n' "$TOKEN"
```

Serve:

```sh
docker run --rm -it \
  --name sglang-qwen38 \
  --gpus all \
  --ipc host \
  -p 127.0.0.1:30000:30000 \
  -v "$HOME/.cache/huggingface:/root/.cache/huggingface" \
  lmsysorg/sglang:qwen38-27b \
  python3 -m sglang.launch_server \
  --host 0.0.0.0 \
  --port 30000 \
  --api-key "$TOKEN" \
  --tp 4 \
  --mem-fraction-static 0.95 \
  --attention-backend flashinfer \
  --cuda-graph-max-bs-decode 2 \
  --max-running-requests 2 \
  --max-total-tokens 262144 \
  --prefill-max-requests 2 \
  --chunked-prefill-size 2048 \
  --model-path Qwen/Qwen3.8-27B-FP8 \
  --reasoning-parser qwen3 \
  --tool-call-parser qwen3_coder \
  --quantization fp8 \
  --kv-cache-dtype fp8_e5m2 \
  --context-length 262144 \
  --max-mamba-cache-size 20 \
  --speculative-algo NEXTN \
  --speculative-num-steps 3 \
  --speculative-eagle-topk 1 \
  --speculative-num-draft-tokens 4 \
  --allow-auto-truncate \
  --disable-fast-image-processor \
  --limit-mm-data-per-request '{"image":1}' \
  --mm-process-config '{"image":{"max_pixels":40000}}'
```

Expose:

```sh
hc expose http:30000
```

Test locally:

```sh
curl http://127.0.0.1:30000/v1/models \
  -H "Authorization: Bearer $TOKEN"
```

Test remotely:

```sh
URL=https://random-words.trycloudflare.com
curl "$URL/v1/models" \
  -H "Authorization: Bearer $TOKEN"
```

## Design choices

### Ask the agent first

Anything the sandbox can do for itself is done by asking its agent:

```sh
hc sandbox msg <host> "start the remote desktop"
```

Do not add a subcommand that wraps a sandbox-side API (worktrees, browser,
remote desktop, scheduled jobs, databases, backups, rotating the sync token or
the Safe Connect access code). The agent already knows those APIs, so one `msg`
command covers them all, including ones added later, with no CLI code to
maintain. Tokens are cheap; code is not.

A subcommand is added only when the agent cannot do the job:

- it runs on this computer: `safe-expose`, `safe-forward`, `proxy`, `expose`,
  `sync`, and the values they need from the sandbox;
- it acts on the platform, outside any sandbox: the account, connectors, and
  creating, deleting, and configuring sandboxes;
- it must work when the agent does not answer: `hc sandbox restart`;
- the agent cannot reach the service: `hc sandbox file-backup`.

### A thin wrapper

- A command passes on what its API takes. Platform routes are keyed by sandbox
  ID and sandbox routes live on the sandbox's host, so some commands take
  `<id>` and others `<host>`. Do not add a lookup to hide that.
- The CLI keeps no copy of what the server knows. Providers and their fields
  come from `hc connector schema`, sizes from `hc sandbox ls-tiers`; `connector
  new` sends fields as given and the server names what is wrong.
- `hc sandbox msg` saves nothing. It prints the conversation key, and the
  caller passes it back to continue.

### Output

- Rows by default, `--json` for the API response. Progress, tool calls, and
  the page line go to stderr, so stdout can be piped.
- Rows use words a user sees in the console ("Free Trial", "compute units"),
  not the server's identifiers. What a row shows follows the console page that
  shows the same thing.
- `--page` counts from 1, the default page size is the console's, and a page
  that does not exist is an error.

### Changing things

- `hc sandbox bind` sets the agents it names and leaves every other agent as
  it is; running it twice changes nothing. Leaving an agent out never removes
  it: removal is `hc sandbox unbind`.
- A command that destroys something asks first; `--force` skips the question.
- Spending money and account security stay in the console: changing plan,
  buying model quota, changing email or password, deleting the account.

### Left out on purpose

- Invoices.
- Reading a backed-up file. `file-backup --list` exists so an agent can check
  whether a file has been backed up.

## Development

Requires:

- [Node.js](https://nodejs.org) >= 18
- [Go](https://go.dev), for the GUI
- [Bun](https://bun.sh), for standalone binaries

```sh
npm install
npm run build
npm link
hc <command>
```

Build everything locally on Linux and launch the GUI with

```sh
npm run build:local
./dist/hc-gui
```

Build standalone binaries:

```sh
npm run bin:all
```

On Linux, the GUI needs the packages installed in
`.github/workflows/build-deploy-binaries.yml`. The local build also supports
`libappindicator3`.

## Administration

`admin` is tied to a specific repo checkout. It discovers its configuration by
walking up from the current directory to the repo root that contains
`secrets/cli.json`, and reads environment values from `config.env` with
`secrets/config.env` overriding it. Run `admin` from anywhere inside that
checkout (or pass `--root <dir>` to point at one explicitly).

Use `--services` with one or more space-separated service names to update each
Swarm service to the latest image for its configured tag.

```sh
hc admin deploy --services ui_landing ui_console
```

## License

The source code is MIT-licensed. The built `hc-proxy` program links sing-box,
so it is licensed under GPL-3.0-or-later. Each download includes the
third-party licenses in `licenses.tar.gz`.
