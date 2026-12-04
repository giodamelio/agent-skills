{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    anthropic-skills = {
      url = "github:anthropics/skills";
      flake = false;
    };
    code-review-skill = {
      url = "github:awesome-skills/code-review-skill";
      flake = false;
    };
    rust-skills = {
      url = "github:leonardomso/rust-skills";
      flake = false;
    };
    awesome-llm-apps = {
      url = "github:Shubhamsaboo/awesome-llm-apps";
      flake = false;
    };
    claude-code-toolkit = {
      url = "github:robertguss/claude-code-toolkit";
      flake = false;
    };
    camoufox-cli = {
      url = "github:Bin-Huang/camoufox-cli";
      flake = false;
    };
    claude-code-daodan = {
      url = "github:acaprino/claude-code-daodan";
      flake = false;
    };
    superpowers = {
      url = "github:obra/superpowers";
      flake = false;
    };
    planning-with-files = {
      url = "github:OthmanAdi/planning-with-files";
      flake = false;
    };
    smfh = {
      url = "github:feel-co/smfh";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = {
    self,
    nixpkgs,
    anthropic-skills,
    code-review-skill,
    rust-skills,
    awesome-llm-apps,
    claude-code-toolkit,
    camoufox-cli,
    claude-code-daodan,
    superpowers,
    planning-with-files,
    smfh,
  }: let
    forAllSystems = nixpkgs.lib.genAttrs [
      "x86_64-linux"
      "aarch64-linux"
      "x86_64-darwin"
      "aarch64-darwin"
    ];

    # Generate shell hook ln commands for a list of skill derivations into target dirs
    # skills: list of skill derivations (each has a single subdir named after the skill)
    # targets: list of relative dir paths like ".claude/skills"
    mkSkillsShellHook = skills: targets: let
      skillName = skill: builtins.head (builtins.attrNames (builtins.readDir skill));
      mkLinksForSkill = skill: let
        name = skillName skill;
      in
        builtins.concatStringsSep "\n" (map (target: ''
            mkdir -p "${target}"
            ln -sfn "${skill}/${name}" "${target}/${name}"
          '')
          targets);
    in
      builtins.concatStringsSep "\n" (map mkLinksForSkill skills);

    # Generate an smfh manifest from a list of install groups.
    # groups: list of { items = [derivations]; targets = [relative dirs from $HOME]; }
    # Each derivation has a single subdir named after it; per-group targets let
    # different kinds of output (skills vs Claude-only hook plugins) go to different dirs.
    mkManifest = pkgs: groups: let
      itemName = item: builtins.head (builtins.attrNames (builtins.readDir item));
      mkEntries = targets: item:
        map (target: {
          type = "symlink";
          source = "${item}/${itemName item}";
          target = "\$HOME/${target}/${itemName item}";
        })
        targets;
      files = builtins.concatMap (g: builtins.concatMap (mkEntries g.targets) g.items) groups;
    in
      pkgs.writeText "skills-manifest.json" (builtins.toJSON {
        inherit files;
        clobber_by_default = true;
        version = 3;
      });
  in {
    packages = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};

      mkLocalSkill = name:
        pkgs.stdenv.mkDerivation {
          inherit name;
          src = ./skills/${name};
          refs = ./references;
          nativeBuildInputs = with pkgs; [gomplate fd];
          dontUnpack = true;
          installPhase = ''
            mkdir -p "$out/${name}"
            cp -r "$src"/* "$out/${name}/"
            chmod -R u+w "$out/${name}/"
            fd -e md . "$out/${name}" -x gomplate -d "refs=file://$refs/" -f {} -o {}
          '';
        };

      mkExternalSkill = name: src: subdir:
        pkgs.stdenv.mkDerivation {
          inherit name src;
          dontUnpack = true;
          installPhase = ''
            mkdir -p $out/${name}
            cp -r $src/${subdir}/* $out/${name}/
          '';
        };

      # --- Hooks & Claude Code plugins ---
      # Plugin/hook inputs are validated through the module system (lib.evalModules),
      # so typos, bad event names, and wrong-typed scripts fail at eval with a clear
      # message instead of producing a broken plugin.
      lib = pkgs.lib;
      inherit (lib) types mkOption;

      # Generic hook event name -> Claude Code event name. Also the source of truth
      # for the `event` option's allowed values.
      ccEventMap = {
        "pre-tool-use" = "PreToolUse";
        "post-tool-use" = "PostToolUse";
        "session-start" = "SessionStart";
        "user-prompt-submit" = "UserPromptSubmit";
      };

      # Hook script option type. Like the nixpkgs idiom for inline-or-path scripts,
      # this coerces to a single executable file: an inline multiline string is
      # wrapped with writeShellScript, an executable package (writeShellApplication /
      # writeShellScriptBin) is resolved via lib.getExe, and a plain path passes
      # through. (Pass inline text rather than a bare writeShellScript derivation.)
      exeScriptType =
        types.coercedTo
        (types.either types.str types.package)
        (v:
          if builtins.isString v
          then pkgs.writeShellScript "hook" v
          else lib.getExe v)
        types.path;

      # A single hook: one script fired on one event, optionally tool-scoped.
      hookType = types.submodule {
        options = {
          name = mkOption {
            type = types.str;
            description = "Hook name; its script installs as hooks/<name>.sh.";
          };
          script = mkOption {
            type = exeScriptType;
            description = "Inline script string, a repo path, or an executable package.";
          };
          event = mkOption {
            type = types.enum (builtins.attrNames ccEventMap);
            description = "Generic event that triggers the hook.";
          };
          tool = mkOption {
            type = types.nullOr types.str;
            default = null;
            description = ''Optional tool matcher (e.g. "Bash"); omitted means no matcher.'';
          };
        };
      };

      # Options schema for mkClaudePlugin.
      pluginModule = {
        options = {
          name = mkOption {
            type = types.str;
            description = "Plugin name and output subdir; loads as <name>@skills-dir.";
          };
          description = mkOption {
            type = types.str;
            description = "Plugin description, written to plugin.json.";
          };
          version = mkOption {
            type = types.str;
            default = "0.1.0";
            description = "Plugin version, written to plugin.json.";
          };
          src = mkOption {
            type = types.nullOr types.path;
            default = null;
            description = "Authored plugin content (SKILL.md, agents/, ...), gomplate-processed.";
          };
          hooks = mkOption {
            type = types.listOf hookType;
            default = [];
            description = "Hooks rendered into hooks/hooks.json plus their scripts.";
          };
        };
      };

      # Build a Claude Code hooks.json from validated hooks, grouping by event.
      mkHooksJson = hooks: let
        entries =
          map (h: {
            event = ccEventMap.${h.event};
            inherit (h) tool;
            command = ''bash "''${CLAUDE_PLUGIN_ROOT}/hooks/${h.name}.sh"'';
          })
          hooks;
        events = lib.unique (map (e: e.event) entries);
        entryFor = e:
          {
            hooks = [
              {
                type = "command";
                command = e.command;
              }
            ];
          }
          // (lib.optionalAttrs (e.tool != null) {matcher = e.tool;});
        byEvent = ev: map entryFor (lib.filter (e: e.event == ev) entries);
      in {hooks = lib.genAttrs events byEvent;};

      # Render a Claude Code skills-directory plugin: a single-subdir output
      # ($out/<name>/) with a generated .claude-plugin/plugin.json manifest.
      #   src   — authored plugin content copied in and gomplate-processed.
      #   hooks — validated hook specs rendered to hooks/hooks.json + scripts.
      # `args` is validated against pluginModule. Symlinked into .claude/skills/,
      # the result auto-loads as <name>@skills-dir, bundling its skills/agents/hooks.
      mkClaudePlugin = args: let
        cfg = (lib.evalModules {modules = [pluginModule args];}).config;
        inherit (cfg) name;
      in
        pkgs.runCommand name {nativeBuildInputs = [pkgs.gomplate pkgs.fd];} ''
          mkdir -p "$out/${name}/.claude-plugin"
          cp ${pkgs.writeText "plugin.json" (builtins.toJSON {
            inherit (cfg) name description version;
          })} "$out/${name}/.claude-plugin/plugin.json"
          ${lib.optionalString (cfg.src != null) ''
            cp -r ${cfg.src}/. "$out/${name}/"
            chmod -R u+w "$out/${name}"
            fd -e md . "$out/${name}" -x gomplate -d "refs=file://${./references}/" -f {} -o {}
          ''}
          ${lib.optionalString (cfg.hooks != []) ''
            mkdir -p "$out/${name}/hooks"
            cp ${pkgs.writeText "hooks.json" (builtins.toJSON (mkHooksJson cfg.hooks))} "$out/${name}/hooks/hooks.json"
            ${lib.concatMapStringsSep "\n" (h: ''
                cp ${h.script} "$out/${name}/hooks/${h.name}.sh"
                chmod +x "$out/${name}/hooks/${h.name}.sh"
              '')
              cfg.hooks}
          ''}
        '';

      # --- Skills ---
      github-skill-installer = mkLocalSkill "github-skill-installer";
      jujutsu = mkLocalSkill "jujutsu";
      jj-hunk = mkLocalSkill "jj-hunk";
      obsidian-projects = mkLocalSkill "obsidian-projects";
      update-fork = mkLocalSkill "update-fork";
      tuicr = mkLocalSkill "tuicr";
      unison-development = mkLocalSkill "unison-development";
      remind-me-to = mkLocalSkill "remind-me-to";
      agent-dms = mkLocalSkill "agent-dms";
      skill-creator =
        mkExternalSkill "skill-creator"
        anthropic-skills "skills/skill-creator";
      code-review =
        mkExternalSkill "code-review"
        code-review-skill ".";
      rust-skills-pkg =
        mkExternalSkill "rust-skills"
        rust-skills ".";
      python-expert =
        mkExternalSkill "python-expert"
        awesome-llm-apps "awesome_agent_skills/python-expert";
      handoff =
        mkExternalSkill "handoff"
        claude-code-toolkit "skills/handoff";
      # Upstream is "camoufox-cli", but we vendor it under the name "camofox-cli"
      # and rewrite every "camoufox" reference to match (case-preserving).
      camofox-cli-pkg = pkgs.stdenv.mkDerivation {
        name = "camofox-cli";
        src = camoufox-cli;
        nativeBuildInputs = [pkgs.fd];
        dontUnpack = true;
        installPhase = ''
          mkdir -p "$out/camofox-cli"
          cp -r "$src"/skills/camoufox-cli/* "$out/camofox-cli/"
          chmod -R u+w "$out/camofox-cli"
          fd -t f . "$out/camofox-cli" -x sed -i 's/amoufox/amofox/g; s/AMOUFOX/AMOFOX/g' {}
        '';
      };

      firefox-extension-dev =
        mkExternalSkill "firefox-extension-dev"
        claude-code-daodan "plugins/browser-extensions/skills/firefox-extension-dev";

      allSkills = [github-skill-installer jujutsu jj-hunk obsidian-projects update-fork tuicr skill-creator code-review rust-skills-pkg python-expert handoff camofox-cli-pkg firefox-extension-dev unison-development remind-me-to agent-dms];

      # Explicit grouping keeps Claude-only plugins out of the Codex catalog.
      codexGroups = {
        jj = [jujutsu jj-hunk];
        github-skill-installer = [github-skill-installer];
        obsidian-projects = [obsidian-projects];
        update-fork = [update-fork];
        tuicr = [tuicr];
        unison-development = [unison-development];
        skill-creator = [skill-creator];
        code-review = [code-review];
        rust-skills = [rust-skills-pkg];
        python-expert = [python-expert];
        handoff = [handoff];
        camofox-cli = [camofox-cli-pkg];
        firefox-extension-dev = [firefox-extension-dev];
      };
      codex-marketplace = import ./nix/codex-marketplace.nix {
        inherit pkgs;
        groups = codexGroups;
      };
      validate-skills = import ./nix/validate-skills.nix {inherit pkgs;};

      # --- Claude Code plugins ---
      # Skills-directory plugins installed into .claude/skills only. Each bundles
      # some mix of skills/agents/hooks via mkClaudePlugin.

      # jj guardrail hooks, bundling two hooks to exercise the multiple-hooks path.
      jj-hooks = mkClaudePlugin {
        name = "jj-hooks";
        description = "Guardrails steering git/interactive-jj usage toward jj-hunk";
        hooks = [
          {
            name = "block-git";
            script = ./hooks/jj/block-git.sh;
            event = "pre-tool-use";
            tool = "Bash";
          }
          {
            name = "block-jj-interactive";
            script = ./hooks/jj/block-jj-interactive.sh;
            event = "pre-tool-use";
            tool = "Bash";
          }
        ];
      };

      # Unread agent-dms reminders as a Claude Code mod: a TypeScript hooks
      # module drawing a row above the prompt, subjects for the user and only
      # counts for the agent. Copied as authored, since mkClaudePlugin would
      # replace the plugin.json whose "types" names the mod's state contract.
      agent-dms-notify = pkgs.runCommand "agent-dms-notify" {} ''
        mkdir -p "$out/agent-dms-notify"
        cp -r ${./plugins/agent-dms-notify}/. "$out/agent-dms-notify/"
      '';

      # Session and task activity posted to cthulhu, as a Claude Code mod.
      # Copied as authored, since mkClaudePlugin would replace the plugin.json
      # whose userConfig holds the API key and ingest URL.
      cthulhu-agent-activity = pkgs.runCommand "cthulhu-agent-activity" {} ''
        mkdir -p "$out/cthulhu-agent-activity"
        cp -r ${./plugins/cthulhu-agent-activity}/. "$out/cthulhu-agent-activity/"
      '';

      # Commit-splitting skill bundled with a change-exploration subagent. The
      # single root SKILL.md is the plugin's default skill, so it stays invocable
      # as /jj-split-into-commits (unchanged), and ships agents/explore-changes.md.
      jj-split-into-commits = mkClaudePlugin {
        name = "jj-split-into-commits";
        description = "Split the current commit's changes into clean, logical commits, with a bundled change-exploration agent";
        src = ./plugins/jj-split-into-commits;
      };

      # Obsidian research tooling. Two deep-research skills (research-company,
      # research-person), each bundled with five parallel researcher subagents
      # (agents/ namespaced obsidian:researcher-company-* / -person-*), plus a
      # research-document-people orchestrator that invokes research-person for
      # every person named in a file and links them. research-company and
      # research-document-people set disable-model-invocation (user-invoked only);
      # research-person stays model-invocable so the orchestrator can call it.
      obsidian = mkClaudePlugin {
        name = "obsidian";
        description = "Obsidian vault research tooling: company, person, and document-people research skills with parallel researcher agents";
        src = ./plugins/obsidian;
      };

      # Unison language server, proxied over TCP to a running UCM instance.
      # Ships only .lsp.json — the plugin exists solely to register the LSP
      # server, since Claude Code loads LSP config from plugins, not projects.
      unison = mkClaudePlugin {
        name = "unison";
        description = "Unison language server, proxied to a running UCM instance";
        src = ./plugins/unison;
      };

      # Vendored upstream plugin, kept out of allPlugins so it stays opt-in:
      # load it per session with `claude --plugin-dir ./result/superpowers`.
      # Not built with mkClaudePlugin, which would replace upstream's plugin.json
      # and run gomplate over upstream markdown.
      superpowers-pkg = pkgs.runCommand "superpowers" {} ''
        mkdir -p "$out/superpowers"
        cp -r ${superpowers}/.claude-plugin ${superpowers}/skills ${superpowers}/hooks "$out/superpowers/"
      '';

      # Vendored upstream plugin. Its hooks and commands resolve scripts/ and
      # templates/ through ${CLAUDE_PLUGIN_ROOT}, so those ship alongside.
      # Copied as authored for the same reasons as superpowers above.
      planning-with-files-pkg = pkgs.runCommand "planning-with-files" {} ''
        mkdir -p "$out/planning-with-files"
        cp -r ${planning-with-files}/{.claude-plugin,commands,hooks,scripts,skills,templates} "$out/planning-with-files/"
      '';

      allPlugins = [jj-hooks jj-split-into-commits obsidian unison agent-dms-notify cthulhu-agent-activity planning-with-files-pkg];
    in {
      inherit codex-marketplace validate-skills jj-hunk github-skill-installer jujutsu obsidian-projects update-fork tuicr skill-creator code-review python-expert handoff firefox-extension-dev unison-development remind-me-to agent-dms jj-hooks jj-split-into-commits obsidian unison agent-dms-notify cthulhu-agent-activity;
      planning-with-files = planning-with-files-pkg;
      rust-skills = rust-skills-pkg;
      camofox-cli = camofox-cli-pkg;
      superpowers = superpowers-pkg;

      default = pkgs.symlinkJoin {
        name = "all-skills";
        paths = allSkills ++ allPlugins;
      };

      install-codex = pkgs.writeShellApplication {
        name = "activate-codex-skills";
        runtimeInputs = [pkgs.nushell];
        text = ''
          exec nu --no-config-file ${./scripts}/activate-codex-skills.nu "$@"
        '';
      };

      # Script to quickly symlink the skills and Claude Code plugins into place
      install = let
        manifest = mkManifest pkgs [
          {
            items = allSkills;
            targets = [".claude/skills" ".omp/agent/skills" ".pi/agent/skills"];
          }
          {
            items = allPlugins;
            targets = [".claude/skills"];
          }
        ];
      in
        pkgs.writeShellApplication {
          name = "activate-skills";
          runtimeInputs = [smfh.packages.${system}.default];
          # Symlinks in $HOME are not GC roots; a profile generation keeps the
          # manifest's closure alive through `nh clean` / `nix store gc`.
          text = ''
            profile="''${XDG_STATE_HOME:-$HOME/.local/state}/nix/profiles/agent-skills"
            mkdir -p "$(dirname "$profile")"
            nix-env --profile "$profile" --set ${manifest}
            smfh -v --impure activate ${manifest}
          '';
        };
    });

    devShells = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      packages = self.packages.${system};
    in {
      default = pkgs.mkShell {
        shellHook =
          (mkSkillsShellHook
            [packages.skill-creator]
            [".claude/skills" ".omp/skills" ".pi/skills"])
          + "\n"
          + (mkSkillsShellHook
            [packages.jj-hooks packages.jj-split-into-commits packages.obsidian packages.unison packages.agent-dms-notify]
            [".claude/skills"]);

        packages = [
          smfh.packages.${system}.default
          pkgs.gomplate
          pkgs.prek
          pkgs.alejandra
          packages.validate-skills
        ];
      };
    });
  };
}
