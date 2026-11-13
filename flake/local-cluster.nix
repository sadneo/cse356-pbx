{ inputs, ... }: {
  perSystem =
    { pkgs, lib, ... }:
    let
      node = inputs.nixpkgs.lib.nixosSystem {
        modules = [
          ./nixos/local-cluster.nix
          { nixpkgs.pkgs = pkgs; }
        ];
      };
      launcher = pkgs.writeShellApplication {
        name = "pbx-local-cluster";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.openssh
          pkgs.util-linux
          pkgs.nodejs_24
          pkgs.pnpm
          pkgs.jq
          pkgs.nix
        ];
        text = ''
          export PBX_LOCAL_STATE="''${PBX_LOCAL_STATE:-''${XDG_STATE_HOME:-$HOME/.local/state}/pbx-local}"
          umask 077
          mkdir -p "$PBX_LOCAL_STATE"
          PBX_LOCAL_STATE=$(realpath "$PBX_LOCAL_STATE")
          export PBX_LOCAL_STATE
          chmod 700 "$PBX_LOCAL_STATE"
          case "''${1:-start}" in
            init|start)
              exec 9>"$PBX_LOCAL_STATE/vm.lock"
              flock -n 9 || { echo "This local cluster is already running or initializing." >&2; exit 1; }
              ;;
          esac
          case "''${1:-start}" in
            init)
              if [[ -e "$PBX_LOCAL_STATE/runtime" ]]; then
                echo "Runtime credentials already exist; preserving them." >&2
                exit 1
              fi
              : "''${STRIPE_PUBLIC_KEY:?Set STRIPE_PUBLIC_KEY before initializing the local cluster}"
              staging=$(mktemp -d "$PBX_LOCAL_STATE/init.XXXXXXXX")
              trap 'rm -rf -- "$staging"' EXIT
              pnpm --silent secrets:generate > "$staging/secrets.yaml"
              pnpm --silent secrets:generate --kamailio > "$staging/kamailio-secret.yaml"
              jq -n '{STRIPE_PUBLIC_KEY: env.STRIPE_PUBLIC_KEY,
                STRIPE_API_URL: env.STRIPE_API_URL, STRIPE_JS_URL: env.STRIPE_JS_URL}
                | with_entries(select(.value != null and .value != ""))' > "$staging/config.json"
              ssh-keygen -q -t ed25519 -N "" -f "$staging/ssh"
              ssh-keygen -q -t ed25519 -N "" -f "$staging/ssh_host_ed25519_key"
              { printf '[127.0.0.1]:2222 '; cat "$staging/ssh_host_ed25519_key.pub"; } > "$staging/known_hosts"
              mv -T "$staging" "$PBX_LOCAL_STATE/runtime"
              ;;
            ssh|ca)
              command=$1
              shift
              if [[ "$command" == ca ]]; then
                set -- "k3s kubectl get secret pbx-local-ca -n pbx -o 'jsonpath={.data.tls\.crt}'"
              fi
              ssh_args=(-i "$PBX_LOCAL_STATE/runtime/ssh" -p 2222
                -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
                -o "UserKnownHostsFile=$PBX_LOCAL_STATE/runtime/known_hosts")
              if [[ "$command" == ca ]]; then
                # The fixed kubectl command runs in the guest shell.
                # shellcheck disable=SC2029
                ssh "''${ssh_args[@]}" root@127.0.0.1 "$@" | base64 --decode
              else
                exec ssh "''${ssh_args[@]}" root@127.0.0.1 "$@"
              fi
              ;;
            start)
              for file in secrets.yaml kamailio-secret.yaml ssh.pub ssh_host_ed25519_key config.json; do
                if [[ ! -s "$PBX_LOCAL_STATE/runtime/$file" ]]; then
                  echo "Missing runtime/$file. Run 'nix run .#local-cluster -- init' from the workspace first." >&2
                  exit 1
                fi
              done
              export NIX_DISK_IMAGE="$PBX_LOCAL_STATE/disk.qcow2"
              echo "Website: https://pbx.localhost:4433; WSS: wss://pbx.localhost:8443"
              echo "Trust the local CA before using a browser: nix run .#local-cluster -- ca"
              nix build ${inputs.self}#local-cluster --out-link "$PBX_LOCAL_STATE/launcher" --max-jobs 1 --cores 2
              vm=$(nix build ${inputs.self}#local-cluster-vm --out-link "$PBX_LOCAL_STATE/system" --print-out-paths --max-jobs 1 --cores 2)
              exec "$vm/bin/run-pbx-local-vm"
              ;;
            *)
              echo "Usage: pbx-local-cluster [init|start|ssh [command...]|ca]" >&2
              exit 1
              ;;
          esac
        '';
      };
    in
    {
      packages.local-cluster = launcher;
      packages.local-cluster-vm = node.config.system.build.vm;
      apps.local-cluster = {
        type = "app";
        program = lib.getExe launcher;
      };
      checks.local-cluster = pkgs.runCommand "pbx-local-cluster-check" { } ''
        export HOME="$TMPDIR"
        export PBX_LOCAL_STATE="$TMPDIR/state"
        if ${lib.getExe launcher} start > output 2>&1; then
          echo "Cluster started without runtime credentials" >&2
          exit 1
        fi
        grep -q 'Missing runtime/secrets.yaml' output
        test "$(stat -c %a "$PBX_LOCAL_STATE")" = 700
        touch "$PBX_LOCAL_STATE/runtime"
        if ${lib.getExe launcher} init > output 2>&1; then
          echo "Existing runtime credentials were replaced" >&2
          exit 1
        fi
        grep -q 'preserving them' output
        exec 9>"$PBX_LOCAL_STATE/vm.lock"
        ${pkgs.util-linux}/bin/flock 9
        if ${lib.getExe launcher} init > output 2>&1; then
          echo "Concurrent initialization bypassed the state lock" >&2
          exit 1
        fi
        grep -q 'already running or initializing' output
        touch "$out"
      '';
    };
}
