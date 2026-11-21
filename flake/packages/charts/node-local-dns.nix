# The chart is published only as an OCI artifact, so package it from its source.
{
  stdenvNoCC,
  fetchFromGitHub,

  kubernetes-helm,
}:

stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "node-local-dns-chart";
  version = "2.9.4";
  src = fetchFromGitHub {
    owner = "deliveryhero";
    repo = "helm-charts";
    rev = "c8a9880becd50ca176ac0d0962b234af6e87a7d4"; # node-local-dns 2.9.4
    sparseCheckout = [ "stable/node-local-dns" ];
    hash = "sha256-TlB5iW7IQdrLcUt1aFpoTXigNpIHcgt3mabpSrui2OY=";
  };

  sourceRoot = "${finalAttrs.src.name}/stable/node-local-dns";
  # serve_stale needs SERVFAIL caching off: otherwise the first failed background refresh during
  # an upstream outage is cached and served (itself stale) ahead of the good entry for the rest of
  # the outage. The chart has no value for it.
  postPatch = ''
    substituteInPlace templates/configmap.yaml --replace-fail \
      '{{ .Values.config.serveStale.mode }}' \
      '{{ .Values.config.serveStale.mode }}
                    servfail 0'
  '';

  nativeBuildInputs = [ kubernetes-helm ];
  dontConfigure = true;

  buildPhase = ''
    runHook preBuild
    helm package . --destination .
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mv node-local-dns-${finalAttrs.version}.tgz $out
    runHook postInstall
  '';
})
