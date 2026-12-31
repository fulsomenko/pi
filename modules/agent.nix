# Purpose: configure pi (the coding agent) for a user by installing files into
#          the pi agent directory (~/.pi/agent on the given user):
#           - models.json: point pi at a custom model endpoint (Ollama, LM
#             Studio, vLLM, ...). See pi docs/models.md, "Configure a
#             compatible endpoint".
#           - mcp.json: user-level MCP servers. See pi docs/mcp.md, "Configure
#             servers".
#           - AGENTS.md (pi.agent.agentsMd): user-level instruction file loaded
#             by pi in EVERY working directory (pi docs/configuration.md, "Agent
#             directory"); also symlinked into the tailnet variant dir.
#           - extensions (pi.agent.extensions): extension directories symlinked
#             into <agent-dir>/extensions/ for pi's global auto-discovery (pi
#             docs/extensions.md, "Extension Locations") -- no settings.json
#             edits, no double-loading.
#           - tailnet variant (pi.agent.tailnetVariant): a SECOND agent dir
#             (~/.pi/agent-tailscale) carrying tailnet endpoint URLs, with
#             auth/settings/sessions/prompts symlinked from the primary dir so
#             login and history stay shared. Selected at runtime with
#             PI_CODING_AGENT_DIR=~/.pi/agent-tailscale (the pi-tailscale
#             wrapper in the consuming dotfiles).
#          (plus docs/configuration.md, "Agent directory")
# Platform: NixOS
# Options:  pi.agent.enable
#           pi.agent.user
#           pi.agent.provider
#           pi.agent.baseUrl
#           pi.agent.api
#           pi.agent.apiKey
#           pi.agent.models
#           pi.agent.extraProviders
#           pi.agent.prompts
#           pi.agent.agentsMd
#           pi.agent.extensions
#           pi.agent.sendSessionAffinityHeaders
#           pi.agent.sessionAffinityFormat
#           pi.agent.mcpServers
#           pi.agent.tailnetVariant.{enable,baseUrl,extraProviders,mcpServers}
#
# Only standard NixOS specialArgs (config/lib/pkgs) are used: a NixOS module
# is applied exactly once (lib/modules.nix loadModule/applyModuleArgs) and
# must return a top-level { options, config } attrset. The user's home dir
# is looked up through the users option, not a specialArg.
{ config, lib, pkgs, ... }:

let
  cfg = config.pi.agent;

  # A model record, as accepted by pi's models.json schema. Shared by the
  # primary provider (pi.agent.models) and pi.agent.extraProviders.
  modelRecordType = lib.types.submodule {
    options = {
      id = lib.mkOption {
        type = lib.types.str;
        description = "Model id served by the endpoint, e.g. qwen3-coder:30b.";
      };
      name = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional display name.";
      };
      contextWindow = lib.mkOption {
        type = lib.types.nullOr lib.types.int;
        default = null;
        description = "Optional context window size (pi defaults to 128000).";
      };
      maxTokens = lib.mkOption {
        type = lib.types.nullOr lib.types.int;
        default = null;
        description = "Optional max output tokens (pi defaults to 16384).";
      };
      reasoning = lib.mkOption {
        type = lib.types.nullOr lib.types.bool;
        default = null;
        description = "Optional reasoning flag (pi defaults to false); enables pi's /thinking levels for the model.";
      };
      thinkingLevelMap = lib.mkOption {
        type = lib.types.attrsOf (lib.types.nullOr lib.types.str);
        default = { };
        description = "Optional mapping from pi thinking levels (off/minimal/low/medium/high) to the value sent to the endpoint per level (pi: thinkingLevelMap); null marks a level unsupported. On openai-completions pi sends `reasoning_effort = thinkingLevelMap[level]` (or the raw pi level when unmapped) -- but note some backends accept the parameter without honoring it (Ollama's OpenAI-compat layer silently drops reasoning_effort, so /thinking is a no-op there regardless of this map).";
      };
      samplingParams = lib.mkOption {
        type = lib.types.attrsOf samplingValue;
        default = { };
        description = "Optional sampling params merged into every request body (pi: samplingParams, OpenAI-compatible APIs). E.g. { reasoning_effort = \"low\"; }.";
      };
      samplingParamsByThinkingLevel = lib.mkOption {
        type = lib.types.attrsOf (lib.types.attrsOf samplingValue);
        default = { };
        description = ''
          Optional per-thinking-level sampling param overrides (pi:
          samplingParamsByThinkingLevel, OpenAI-compatible APIs only). Keys are
          PI thinking levels (off/minimal/low/medium/high/xhigh/max), NOT
          provider values. pi always sends `reasoning_effort` derived from
          thinkingLevelMap (or the raw pi level) on openai-completions, then
          merges samplingParamsByThinkingLevel[level] ON TOP of the request
          (resolveSamplingParams) -- use this map to clamp or reshape pi's
          levels into what the endpoint's chat template accepts (e.g. a
          llama-server whose --jinja template 400s on unknown effort names):
          { low = { reasoning_effort = \"low\"; }; high = { reasoning_effort = \"high\"; }; }.
        '';
      };
      thinkingTokenBudgetField = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = ''
          Optional pi compat.thinkingTokenBudgetField: the request-body field
          name pi uses to send a per-thinking-level TOKEN BUDGET (pi:
          resolveClampedThinkingBudget; OpenAI-compatible APIs). When set, pi
          sends { <field> = N } with N from pi's settings `thinkingBudgets`
          (defaults: minimal=1024, low=2048, medium=8192, high=16384 tokens).
          Use for endpoints that enforce a HARD thinking budget -- unlike
          reasoning_effort, which is only a prompt hint the model may ignore.
          For llama-server use "thinking_budget_tokens" AND pair it with
          samplingParams carrying the template's think markers
          (reasoning_budget_start_tag / reasoning_budget_end_tags): the server
          only arms its budget sampler when start AND end tags are present;
          without them the field is accepted but NOT enforced. NOTE: pi's
          models.json schema restricts this to the constants
          thinking_token_budget / thinking_budget / thinking_budget_tokens --
          any other value makes pi reject the entire models.json (all models
          disappear), so keep it to those three.
        '';
      };
    };
  };

  # Provider schema shared by pi.agent.extraProviders and
  # pi.agent.tailnetVariant.extraProviders (extracted so the variant re-declares
  # the same shape instead of duplicating it).
  extraProviderSubmodule = lib.types.submodule {
    options = {
      baseUrl = lib.mkOption {
        type = lib.types.str;
        description = "API base URL for this provider (e.g. http://192.168.1.100:18080/v1).";
      };
      api = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "API implementation (null = pi's default for the endpoint).";
      };
      apiKey = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "API key (null = none; local OpenAI-compatible servers accept a dummy value).";
      };
      models = lib.mkOption {
        type = lib.types.listOf modelRecordType;
        default = [ ];
        description = "Models this provider exposes.";
      };
    };
  };

  # MCP server schema shared by pi.agent.mcpServers and
  # pi.agent.tailnetVariant.mcpServers (same extraction rationale).
  mcpServerSubmodule = lib.types.submodule {
    options = {
      command = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Executable of a stdio server (one program, not a shell string). Mutually exclusive with url.";
      };
      args = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Arguments of a stdio server.";
      };
      env = lib.mkOption {
        type = lib.types.attrsOf lib.types.str;
        default = { };
        description = "Env vars for a stdio server. Values may use \${NAME} interpolation or !command.";
      };
      cwd = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Working directory of a stdio server; ~/... and relative paths resolve as pi documents.";
      };
      url = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Streamable-HTTP endpoint of a remote server. Mutually exclusive with command.";
      };
      headers = lib.mkOption {
        type = lib.types.attrsOf lib.types.str;
        default = { };
        description = "HTTP headers, e.g. { Authorization = \"Bearer \${TOKEN}\"; }. \${NAME} and !command allowed.";
      };
      description = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "One-sentence summary of what the server offers (shown in the system prompt).";
      };
      enabled = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Keep the entry but do not connect (pi's enabled: false).";
      };
      timeout = lib.mkOption {
        type = lib.types.nullOr lib.types.int;
        default = null;
        description = "Per-request timeout in seconds (pi defaults to 60).";
      };
      type = lib.mkOption {
        type = lib.types.nullOr (lib.types.enum [ "stdio" "http" "streamable-http" ]);
        default = null;
        description = "Optional transport; pi infers stdio from command, http from url.";
      };
      exposure = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "How the server's tools reach the model (pi docs/mcp.md, tool exposure).";
      };
      toolExposure = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Per-tool exposure. Omitted; see pi docs/mcp.md for the expected shape.";
      };
    };
  };

  # Lazy by design: only forced when the activation script is produced
  # (pi.agent.enable = true with a valid pi.agent.user).
  home = config.users.users.${cfg.user}.home;

  # Free-form value a sampling param may take. pi's models.json `samplingParams`
  # is a free-form object merged into every request body, so any JSON value must
  # be typable: scalars, one level of attrs, or a list of scalars.
  scalar = lib.types.oneOf [ lib.types.str lib.types.int lib.types.float lib.types.bool ];
  samplingValue = lib.types.oneOf [ scalar (lib.types.attrsOf scalar) (lib.types.listOf scalar) ];

  # Optionally tag every request with pi's own session ID. pi models.json
  # (docs/models-configuration.md) exposes this as a per-model `compat` object:
  #   sendSessionAffinityHeaders : whether to emit a session-affinity header
  #   sessionAffinityFormat      : "openrouter" sends `x-session-id` (the header
  #                                the scribe proxy reads to classify pi's
  #                                transcripts); "openai" sends `session_id`,
  #                                `x-client-request-id`, `x-session-affinity`.
  # We apply the same value to every model so dotfiles can flip one provider-
  # level toggle instead of repeating the block per model. Per-model knobs
  # (e.g. thinkingTokenBudgetField) join the same compat object; empty -> omit.
  modelCompat = m:
    (lib.optionalAttrs cfg.sendSessionAffinityHeaders {
      sendSessionAffinityHeaders = true;
      sessionAffinityFormat = cfg.sessionAffinityFormat;
    })
    // lib.optionalAttrs (m.thinkingTokenBudgetField != null) {
      inherit (m) thinkingTokenBudgetField;
    };

  modelToJson = m:
    { id = m.id; }
    // lib.optionalAttrs (m.name != null) { name = m.name; }
    // lib.optionalAttrs (m.contextWindow != null) { contextWindow = m.contextWindow; }
    // lib.optionalAttrs (m.maxTokens != null) { maxTokens = m.maxTokens; }
    // lib.optionalAttrs (m.reasoning != null) { reasoning = m.reasoning; }
    // lib.optionalAttrs (m.thinkingLevelMap != { }) { thinkingLevelMap = m.thinkingLevelMap; }
    // lib.optionalAttrs (m.samplingParams != { }) { samplingParams = m.samplingParams; }
    // lib.optionalAttrs (m.samplingParamsByThinkingLevel != { }) { inherit (m) samplingParamsByThinkingLevel; }
    // lib.optionalAttrs (modelCompat m != { }) { compat = modelCompat m; };

  hasModels = cfg.models != [ ];
  # Plain store path (no lib.mkIf): it is interpolated into the activation
  # script, which must contain a forced string, and the optionalString
  # guards below decide whether the line appears. Building the store file
  # unconditionally is harmless (a few bytes of JSON).
  modelsJson = pkgs.writeText "pi-models.json" (builtins.toJSON {
    "$schema" = "https://pi.dev/schemas/models.schema.json";
    providers = { ${cfg.provider} = {
      inherit (cfg) baseUrl api apiKey;
      models = map modelToJson cfg.models;
    }; } // lib.mapAttrs (_name: p: {
      baseUrl = p.baseUrl;
      api = p.api;
      apiKey = p.apiKey;
      models = map modelToJson p.models;
    }) cfg.extraProviders;
  });

  # mcp.json, one entry per server. Optional fields follow pi's mcp.json
  # schema (docs/mcp.md): stdio servers use command/args/env/cwd, HTTP
  # servers use url/headers. Unset fields are omitted so pi applies its
  # own defaults (e.g. enabled, timeout = 60).
  serverToJson = s: { }
    // lib.optionalAttrs (s.command != null) (
      { command = s.command; args = s.args; }
      // lib.optionalAttrs (s.env != { }) { env = s.env; }
      // lib.optionalAttrs (s.cwd != null) { cwd = s.cwd; }
    )
    // lib.optionalAttrs (s.url != null) (
      { url = s.url; }
      // lib.optionalAttrs (s.headers != { }) { headers = s.headers; }
    )
    // lib.optionalAttrs (s.description != null) { description = s.description; }
    // lib.optionalAttrs (!s.enabled) { enabled = s.enabled; }
    // lib.optionalAttrs (s.timeout != null) { timeout = s.timeout; }
    // lib.optionalAttrs (s.type != null) { type = s.type; }
    // lib.optionalAttrs (s.exposure != null) { exposure = s.exposure; }
    // lib.optionalAttrs (s.toolExposure != null) { toolExposure = s.toolExposure; };

  # User-level AGENTS.md: pi loads <agent-dir>/AGENTS.md as instructions that
  # apply across all working directories (docs/configuration.md). Null = no
  # file managed (an existing hand-written one is left untouched).
  hasAgentsMd = cfg.agentsMd != null;
  agentsMdFile = pkgs.writeText "pi-agents.md" cfg.agentsMd;

  hasMcp = cfg.mcpServers != { };
  mcpJson = pkgs.writeText "pi-mcp.json" (builtins.toJSON {
    mcpServers = lib.mapAttrs (name: server: serverToJson server) cfg.mcpServers;
  });

  # Tailnet variant artifacts. Same models/prompts as the primary config --
  # only the provider/MCP URLs differ. The let bindings are lazy, so a null
  # variant never forces variant.baseUrl; hasVariant short-circuits on null.
  hasVariant = cfg.tailnetVariant != null && cfg.tailnetVariant.enable;
  variantDirName = "agent-tailscale";
  modelsJsonVariant = pkgs.writeText "pi-models-tailscale.json" (builtins.toJSON {
    "$schema" = "https://pi.dev/schemas/models.schema.json";
    providers = { ${cfg.provider} = {
      inherit (cfg) api apiKey;
      baseUrl = cfg.tailnetVariant.baseUrl;
      models = map modelToJson cfg.models;
    }; } // lib.mapAttrs (_name: p: {
      baseUrl = p.baseUrl;
      api = p.api;
      apiKey = p.apiKey;
      models = map modelToJson p.models;
    }) cfg.tailnetVariant.extraProviders;
  });
  mcpJsonVariant = pkgs.writeText "pi-mcp-tailscale.json" (builtins.toJSON {
    mcpServers = lib.mapAttrs (name: server: serverToJson server) cfg.tailnetVariant.mcpServers;
  });

  # Prompt templates: turn each `pi.agent.prompts.<name>` entry into a
  # `<agent-dir>/prompts/<name>.md` file, which pi auto-discovers and exposes
  # as a `/name` slash command (docs/prompt-templates.md). The file is classic
  # frontmatter + body:
  #   ---
  #   description: ...
  #   argument-hint: ...
  #   ---
  #   <body with $1 / $@ / $ARGUMENTS substitutions>
  # `argument-hint` is always double-quoted: a hint like `[focus]` would
  # otherwise be parsed by YAML as a list rather than the literal string.
  yamlStr = s: builtins.replaceStrings [ "\"" ] [ "\\\"" ] (lib.removeSuffix "\n" s);
  promptToMarkdown = p: "---\n"
    + (lib.optionalString (p.description != "") "description: \"${yamlStr p.description}\"\n")
    + (lib.optionalString (p.argumentHint != null) "argument-hint: \"${yamlStr p.argumentHint}\"\n")
    + "---\n"
    + p.body;

  # Extension directories to activate. Each is symlinked into the user's
  # agent extensions dir under its basename (pi auto-discovers
  # <agent-dir>/extensions/<dir> with index.ts or a package.json manifest,
  # docs/extensions.md). Store paths (e.g. "${inputs.pi}/extensions/hello")
  # are fine: extensions are read-only at runtime and write their state under
  # the agent dir, never next to themselves.
  hasExtensions = cfg.extensions != [ ];
  extensionLinkLines = lib.concatStringsSep "\n" (map (e: ''
    ln -sfn ${e} "${home}/.pi/agent/extensions/${baseNameOf e}"
    chown -h ${cfg.user} "${home}/.pi/agent/extensions/${baseNameOf e}"
  '') cfg.extensions);

  hasPrompts = cfg.prompts != { };
  # A store *directory* whose direct children are the template files. Pi loads
  # direct `.md` children of the prompts dir (docs/prompt-templates.md), so the
  # files must sit at the top level, not nested. Strategy: render each template
  # to its own store file (writeText), then copy them into one directory.
  # (writeTextDir / symlinkJoin are not reliable for a flat set of bare files:
  # symlinkJoin wants directory inputs, and plain writeTextDir isn't present in
  # all nixpkgs.) stdenv guarantees `mkdir`/`cp` in the builder.
  promptFiles = lib.mapAttrs (name: p: pkgs.writeText "${name}.md" (promptToMarkdown p)) cfg.prompts;
  promptsDir = pkgs.stdenv.mkDerivation {
    pname = "pi-prompts";
    version = "1";
    dontUnpack = true;
    dontBuild = true;
    installPhase = ''
      mkdir -p $out
      ${builtins.concatStringsSep "\n" (lib.map (n: "cp -L ${promptFiles.${n}} $out/${n}.md") (builtins.attrNames cfg.prompts))}
    '';
  };
in
{
  options.pi.agent = {
    enable = lib.mkEnableOption "pi agent config (models.json and/or mcp.json) installed into the user's pi agent directory";

    user = lib.mkOption {
      type = lib.types.str;
      default = "";
      description = "User whose ~/.pi/agent gets models.json. Must exist in users.users.";
    };

    provider = lib.mkOption {
      type = lib.types.str;
      default = "ollama";
      description = "Provider key under models.json's providers table.";
    };

    # Tell pi to tag every request with its own session ID as a header (pi
    # models-configuration.md: per-model compat.sendSessionAffinityHeaders +
    # compat.sessionAffinityFormat). This is what the scribe proxy classifies
    # pi's transcripts by: the proxy reads the `x-session-id` request header.
    sendSessionAffinityHeaders = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Send pi's own session ID on every model request, so the scribe proxy can classify transcripts per session (compat.sendSessionAffinityHeaders = true).";
    };

    sessionAffinityFormat = lib.mkOption {
      type = lib.types.enum [ "openai" "openai-nosession" "openrouter" ];
      default = "openrouter";
      description = "Session-affinity header format (compat.sessionAffinityFormat). \"openrouter\" emits x-session-id -- the header the scribe proxy reads; the other formats emit different headers.";
    };

    baseUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://127.0.0.1:11434/v1";
      description = "API base URL of the model endpoint.";
    };

    api = lib.mkOption {
      type = lib.types.str;
      default = "openai-completions";
      description = "API implementation for the endpoint, e.g. openai-completions.";
    };

    apiKey = lib.mkOption {
      type = lib.types.str;
      default = "ollama";
      description = "Literal key, $NAME env interpolation, or !command. Ollama accepts a dummy value.";
    };

    # A list of model records. `attrsOf` does not work here -- it types the
    # _values of a map_, not a fixed field set -- so each entry is a
    # submodule with the fields the pi models.json schema accepts.
    models = lib.mkOption {
      type = lib.types.listOf modelRecordType;
      default = [ ];
      example = [
        { id = "qwen3-coder:30b"; contextWindow = 65536; maxTokens = 32000; }
        { id = "qwen3.8:27b-128k"; contextWindow = 131072; samplingParams.reasoning_effort = "low"; }
      ];
      description = "Models the endpoint exposes. Entries not set are omitted (pi applies schema defaults).";
    };

    # Additional providers, merged into models.json's providers table next to
    # the primary one (pi.agent.provider). Each key becomes a provider pi can
    # reach, so e.g. the same model served by Ollama and by a standalone
    # llama.cpp server can be selected side by side in pi's /model picker --
    # that is the engine switch. baseUrl is required per provider; api/apiKey
    # default to the primary provider's values when left null... they do not
    # inherit automatically, so set them explicitly where they differ.
    extraProviders = lib.mkOption {
      type = lib.types.attrsOf extraProviderSubmodule;
      default = { };
      example = { llamacpp = { baseUrl = "http://host:18080/v1"; models = [ { id = "qwen4:35b-a3b"; } ]; }; };
      description = "Extra providers merged into models.json, selectable alongside the primary one in pi's /model picker.";
    };

    # Prompt templates -> ~/.pi/agent/prompts/<name>.md (pi docs/prompt-templates.md).
    # Each entry becomes a `/name` slash command: pi auto-discovers the .md file,
    # expands the body against the arguments the user typed, and submits the
    # result to the model. This is the mechanism for /card, /planning,
    # /investigate, /worktree -- "prompt shorthand" commands in the style of
    # qwen/codex command .md files, with no executable behaviour.
    #
    # Substitutions available in `body` (docs/prompt-templates.md): $1, $2, ...
    # (positional args), $@ / $ARGUMENTS (all args). NOTE: author bodies with
    # only the braceless forms -- ${1:-default} / ${@:N} are written by pi, not
    # here, and a Nix `''...''` string would try to interpolate them.
    prompts = lib.mkOption {
      type = lib.types.attrsOf (lib.types.submodule {
        options = {
          description = lib.mkOption {
            type = lib.types.str;
            default = "";
            description = "Shown in command completion. If empty, pi uses the first non-empty line of the body.";
          };
          argumentHint = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = "Optional usage hint, e.g. \"<ticket | pr>\". Angle brackets = required, square brackets = optional. Omitted when null.";
          };
          body = lib.mkOption {
            type = lib.types.str;
            description = "The prompt text. $1/$2/$@/$ARGUMENTS are substituted with the user's arguments before the text is submitted.";
          };
        };
      });
      default = { };
      example = {
        card = {
          description = "Plan a pickupable task card";
          argumentHint = "<outcome-oriented title>";
          body = "Produce a pickupable task card for: $ARGUMENTS";
        };
      };
      description = "Prompt templates installed into the user's pi agent directory; each key becomes a / slash command.";
    };

    # Extension directories -> <agent-dir>/extensions/<basename> symlinks,
    # which pi auto-discovers globally (pi docs/extensions.md). Declare them
    # in the flake (e.g. map (n: "${inputs.pi}/extensions/${n}") [ ... ]) and
    # list the ones to activate in the host config. CAVEAT: removing an entry
    # does NOT prune a previously installed symlink -- delete it by hand (or
    # re-switch) if you retire an extension.
    extensions = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [ "''\${inputs.pi}/extensions/engine-switch" ];
      description = "Extension directories symlinked into the user's pi agent extensions dir for auto-discovery.";
    };

    # User-level instruction file -> ~/.pi/agent/AGENTS.md. Pi discovers it in
    # the agent directory and applies it in every working directory (pi
    # docs/configuration.md, context files) -- the home/root-level place to
    # declare cross-project coding policy for every pi agent on this machine.
    # Also symlinked into the tailnet variant dir so both clients share it.
    agentsMd = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Contents of ~/.pi/agent/AGENTS.md (user instructions applied across all working directories). Null = do not manage the file.";
    };

    # User-level MCP servers -> ~/.pi/agent/mcp.json (pi docs/mcp.md).
    # Map: server name -> server config. Names may contain only letters,
    # digits, _ and -; each server needs a command (stdio) or a url (http).
    mcpServers = lib.mkOption {
      type = lib.types.attrsOf mcpServerSubmodule;
      default = { };
      example = {
        filesystem = {
          command = "npx";
          args = [ "-y" "@modelcontextprotocol/server-filesystem" "." ];
          description = "Read and write files on this machine";
        };
        docs = {
          url = "https://example.com/mcp";
          headers = { Authorization = "Bearer \${DOCS_TOKEN}"; };
        };
      };
      description = "User-level MCP servers (pi docs/mcp.md), written to the user's ~/.pi/agent/mcp.json.";
    };

    # Tailnet variant of the agent config: a SECOND agent directory
    # (~/.pi/agent-tailscale) with the same models/prompts and shared
    # auth/sessions/settings (symlinks into the primary dir), but every
    # endpoint URL swapped to the tailnet address. Selected at runtime with
    # PI_CODING_AGENT_DIR=~/.pi/agent-tailscale (the pi-tailscale wrapper in
    # the consuming dotfiles). Only the URLs below are variant-specific --
    # models, provider key, api/apiKey and prompts are shared with the
    # primary config, so the two clients cannot drift in model behaviour.
    tailnetVariant = lib.mkOption {
      type = lib.types.nullOr (lib.types.submodule {
        options = {
          enable = lib.mkEnableOption "the tailnet variant agent directory";

          baseUrl = lib.mkOption {
            type = lib.types.str;
            description = "Tailnet API base URL of the primary model endpoint (e.g. http://100.64.0.5:11434/v1).";
          };

          extraProviders = lib.mkOption {
            type = lib.types.attrsOf extraProviderSubmodule;
            default = { };
            description = "Tailnet URLs for the extra providers (same names and models as pi.agent.extraProviders).";
          };

          mcpServers = lib.mkOption {
            type = lib.types.attrsOf mcpServerSubmodule;
            default = { };
            description = "MCP servers with tailnet endpoints (same names as pi.agent.mcpServers).";
          };
        };
      });
      default = null;
      example = {
        enable = true;
        baseUrl = "http://100.64.0.5:11434/v1";
        extraProviders.llamacpp.baseUrl = "http://100.64.0.5:18081/v1";
        mcpServers.kanban-tracker.command = "kanban-mcp";
        mcpServers.kanban-tracker.args = [ "http://100.64.0.5:5177" ];
      };
      description = "Install a tailnet-endpoint variant of the agent config into ~/.pi/agent-tailscale (null or enable = false to disable).";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.user != "" && config.users.users ? ${cfg.user};
        message = "pi.agent.user must name an existing users.users entry (got '${cfg.user}')";
      }
      {
        assertion = lib.all (name: builtins.match "[a-zA-Z0-9_-]+" name != null)
          (builtins.attrNames cfg.mcpServers);
        message = "pi.agent.mcpServers: server names may contain only letters, digits, _ and -";
      }
      {
        assertion = lib.all (s: s.command != null || s.url != null)
          (lib.mapAttrsToList (_: s: s) cfg.mcpServers);
        message = "pi.agent.mcpServers: each server needs a command (stdio) or a url (http)";
      }
      { # Variant servers reuse the same shape rules as the primary ones.
        assertion = !hasVariant ||
          (lib.all (name: builtins.match "[a-zA-Z0-9_-]+" name != null)
            (builtins.attrNames cfg.tailnetVariant.mcpServers));
        message = "pi.agent.tailnetVariant.mcpServers: server names may contain only letters, digits, _ and -";
      }
      {
        assertion = !hasVariant ||
          (lib.all (s: s.command != null || s.url != null)
            (lib.mapAttrsToList (_: s: s) cfg.tailnetVariant.mcpServers));
        message = "pi.agent.tailnetVariant.mcpServers: each server needs a command (stdio) or a url (http)";
      }
    ];

    # Both files must live in the user's agent directory; symlink + chown
    # during activation (the same pattern used for other per-home agent
    # config). Each file is only touched if its data is actually configured.
    system.activationScripts.piAgent = ''
      ${lib.optionalString (hasModels || hasMcp || hasPrompts || hasAgentsMd) ''
        mkdir -p "${home}/.pi/agent"
        chown ${cfg.user} "${home}/.pi/agent"
      ''}
      ${lib.optionalString hasAgentsMd ''
        ln -sf ${agentsMdFile} "${home}/.pi/agent/AGENTS.md"
        chown -h ${cfg.user} "${home}/.pi/agent/AGENTS.md"
      ''}
      ${lib.optionalString hasModels ''
        ln -sf ${modelsJson} "${home}/.pi/agent/models.json"
        chown -h ${cfg.user} "${home}/.pi/agent/models.json"
      ''}
      ${lib.optionalString hasMcp ''
        ln -sf ${mcpJson} "${home}/.pi/agent/mcp.json"
        chown -h ${cfg.user} "${home}/.pi/agent/mcp.json"
      ''}
      ${lib.optionalString hasPrompts ''
        # -n: prompts is a *directory* symlink; treat any existing symlink-to-dir
        # as a file so relinking replaces rather than nests inside it.
        ln -sfn ${promptsDir} "${home}/.pi/agent/prompts"
        chown -h ${cfg.user} "${home}/.pi/agent/prompts"
      ''}
      ${lib.optionalString hasExtensions ''
        # Auto-discovered extensions: link each declared directory under
        # <agent-dir>/extensions/ (docs/extensions.md). -n: replace an existing
        # symlink-to-dir instead of nesting inside it.
        mkdir -p "${home}/.pi/agent/extensions"
        chown ${cfg.user} "${home}/.pi/agent/extensions"
        ${extensionLinkLines}
      ''}
      ${lib.optionalString hasVariant ''
        # Tailnet variant dir: endpoint-swapped models.json/mcp.json, plus
        # symlinks for the state that must stay shared (auth, settings,
        # sessions, prompts). CAVEAT: if pi rewrites settings.json/auth.json
        # via rename(2), the symlink here is replaced by a private copy and
        # the two clients diverge; re-running switch restores the sharing.
        # sessions is pre-created so the symlink is never left dangling.
        mkdir -p "${home}/.pi/${variantDirName}" "${home}/.pi/agent/sessions"
        chown ${cfg.user} "${home}/.pi/${variantDirName}"
        ln -sf ${modelsJsonVariant} "${home}/.pi/${variantDirName}/models.json"
        chown -h ${cfg.user} "${home}/.pi/${variantDirName}/models.json"
        ${lib.optionalString (cfg.tailnetVariant.mcpServers != { }) ''
          ln -sf ${mcpJsonVariant} "${home}/.pi/${variantDirName}/mcp.json"
          chown -h ${cfg.user} "${home}/.pi/${variantDirName}/mcp.json"
        ''}
        ${lib.optionalString hasPrompts ''
          ln -sfn ${promptsDir} "${home}/.pi/${variantDirName}/prompts"
          chown -h ${cfg.user} "${home}/.pi/${variantDirName}/prompts"
        ''}
        ${lib.optionalString hasAgentsMd ''
          ln -sf ${agentsMdFile} "${home}/.pi/${variantDirName}/AGENTS.md"
          chown -h ${cfg.user} "${home}/.pi/${variantDirName}/AGENTS.md"
        ''}
        ${lib.optionalString hasExtensions ''
          # Same extensions as the primary dir -- share the whole directory.
          mkdir -p "${home}/.pi/agent/extensions"
          ln -sfn "${home}/.pi/agent/extensions" "${home}/.pi/${variantDirName}/extensions"
          chown -h ${cfg.user} "${home}/.pi/${variantDirName}/extensions"
        ''}
        ln -sfn "${home}/.pi/agent/auth.json" "${home}/.pi/${variantDirName}/auth.json"
        chown -h ${cfg.user} "${home}/.pi/${variantDirName}/auth.json"
        ln -sfn "${home}/.pi/agent/settings.json" "${home}/.pi/${variantDirName}/settings.json"
        chown -h ${cfg.user} "${home}/.pi/${variantDirName}/settings.json"
        ln -sfn "${home}/.pi/agent/sessions" "${home}/.pi/${variantDirName}/sessions"
        chown -h ${cfg.user} "${home}/.pi/${variantDirName}/sessions"
      ''}
    '';
  };
}
