# pi — local extensions workspace

A Nix workspace around [pi](https://pi.dev), Earendil's minimal coding-agent
(CLI/TUI). pi is pulled in as a **flake input**; `extensions/` is where you
build your own.

**There is no TypeScript build step.** pi loads `.ts` extensions at runtime via
`jiti`, so the extensions are plain `.ts` files — no `tsc`, no `dist/`.

## extensions/

- **`hello/`** — demo: a `/hello` command, a `greet` tool, a `session_start` notice. Proof that a local `.ts` extension loads.
- **`rm-guard/`** — before pi runs a **destructive** bash command (`rm` and same-weight: `git reset --hard`, `git push --force`, `git clean -f`, `find -delete`, `dd`, `mv -f`, `chmod`/`chown -R`, `truncate -s0`, raw-disk redirects), it pauses for a **yes/no** confirm; `no` blocks the call. Always asks (no allow-list). Scope + rules live in `rm-guard/src/index.ts`.
- **`search/`** — a `search` tool: web search via the self-hosted SearXNG
  instance on a-workstation (managed by the dotfiles'
  `modules/services/searxng.nix`). No external search API. Endpoint
  precedence: `SEARXNG_URL` env → `searxngUrl` in pi settings →
  the default (`http://127.0.0.1:8888`, for a local instance). Two clients,
  one per a-workstation address: `pi` uses the LAN agent dir (all endpoints
  at `192.168.1.100`); `pi-tailscale` (dotfiles `workstation-profile.nix`)
  switches the whole agent dir via `PI_CODING_AGENT_DIR=~/.pi/agent-tailscale`
  (installed by `modules/agent.nix`'s `pi.agent.tailnetVariant`: same models,
  tailnet URLs, shared auth/sessions) for away use. No fallback logic — pick
  the client for where you are.
  Options: `query` (required), `categories`, `language`, `timeRange`
  (day/week/month/year), `safeSearch` (0/1/2), `maxResults` (default 8).
  Core logic is dependency-free in `src/searx.ts`; tests (mocked HTTP):
  `npm test` / `node --test src/*.test.ts`.
- **`context/`** — `/context`: a graphical view of your context window. Total usage bar vs the model window, per-section breakdown (system prompt, skills, context files, conversation, compactions) with % of window, and per-message bars scaled to the conversation (biggest consumers at a glance, errors flagged). Tokens estimated at ~4 chars/token when provider usage isn't available.

> **Prompt-shorthand commands are not extensions.** `/card`, `/planning`,
> `/investigate`, and `/worktree` are pi **prompt templates** (a markdown file:
> frontmatter + a body that pi expands against your arguments and *submits to
> the model*). An extension that only `ctx.ui.notify()`s just prints to the UI
> and never reaches the model — that's why those four were templates, not
> `.ts`. They are Nix-managed: the mechanism is the `pi.agent.prompts` option
> in `modules/agent.nix` (installed to `~/.pi/agent/prompts/<name>.md`), and
> the actual commands are configured per-machine in the dotfiles
> (`a-smol-workstation/workstation-specific.nix`).

## Layout

```
flake.nix              # pulls pi (stable) as a flake input; re-exports its
                       #   app + package outputs (no devShell)
extensions/<name>/     # one directory per extension
  package.json         # { "pi": { "extensions": ["./src/index.ts"] } }
  src/index.ts         # default-exported factory (pi: ExtensionAPI) => ...
```

## Use

```
nix run .#pi          # run pi  (same as `nix run .#default`)
nix build .#pi        # build the pi package
```

## Activate an extension

**Declarative (preferred on NixOS hosts):** the consuming system config sets
`pi.agent.extensions` (module: `modules/agent.nix`, imported as
`inputs.pi.nixosModules.agent`). Each entry is a path to an extension
directory; at switch it is symlinked into `~/.pi/agent/extensions/`, which pi
auto-discovers globally (pi `docs/extensions.md`). Example from the dotfiles
host config:

```nix
pi.agent.extensions = map (name: "${inputs.pi}/extensions/${name}") [
  "hello" "engine-switch" "simple_subagent"
];
```

Caveats: store paths are immutable — editing an extension means commit +
rebuild. Removing an entry does not prune an old symlink (delete by hand).
Don't also `pi install` the same directory: it would load twice.

**Ad-hoc (quick tests, what `pi list` shows):** install the extension
directory into pi's user settings so it loads in every run:

```
pi install /home/max/pi/extensions/hello   # register it
pi list                                    # confirm it's listed
pi remove  /home/max/pi/extensions/hello   # take it out
```

(use any `pi` on PATH, or the Nix-built one: `nix run .#pi -- install ...`).

Other ways (see pi's `docs/extensions.md`):
- Link into the global discovery dir: `ln -sfn <dir> ~/.pi/agent/extensions/<name>`
- Per-run, without touching settings: `pi -e <path-or-dir> -- ...`
- Project-local (cwd, after trust): `.pi/extensions/...`
- Remote: `pi install git:...` / `pi install npm:...`

> Note: an *interactive* session needs a logged-in provider — a fresh install
> warns "No models available" until you `pi auth ...` / `/login`. Registering
> extensions (`pi install` / `pi list`) works without one.

## Day-one (no Nix build)

pi is also published to npm, so you can try an extension immediately without
building it via Nix (handy while sorting out disk space):

```
bun add -g --ignore-scripts @earendil-works/pi-coding-agent
# or: npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

then link the extension into `~/.pi/agent/extensions/` as above and run `pi`.

## Publishing an extension

Each `extensions/<name>/` is already a valid package. Push this repo and,
anywhere:

```
pi install git:github.com/<you>/<this-repo>
```

## Notes

- pi is pinned to the `stable` branch (currently `pi-1.6.0`); `flake.lock`
  records the exact rev on first use.
- There is deliberately **no separate `nixpkgs` input** — pi carries its own,
  so we don't fetch a second nixpkgs on this disk-constrained box. Add one
  back with a `devShells` entry if you later want a Nix dev shell.
