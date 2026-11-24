{
  lib,
  port,
  sources,
}:
# Insert before trusted interfaces and established connections, including after a reload.
''
  iptables -I nixos-fw 1 -p tcp --dport ${toString port} -j nixos-fw-refuse
''
+ lib.concatMapStrings (source: ''
  iptables -I nixos-fw 1 -p tcp -s ${lib.escapeShellArg source} --dport ${toString port} -j nixos-fw-accept
'') sources
+ ''
  iptables -I nixos-fw 1 -i lo -p tcp --dport ${toString port} -j nixos-fw-accept
''
