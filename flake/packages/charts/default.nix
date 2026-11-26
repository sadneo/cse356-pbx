{ callPackage, fetchurl }:

{
  cloudnative-pg = fetchurl {
    url = "https://github.com/cloudnative-pg/charts/releases/download/cloudnative-pg-v0.29.1/cloudnative-pg-0.29.1.tgz";
    hash = "sha256-tT05kf6EvPOHZ+dwLK54ZmJlQnoSeib/8WirQgfSsd8=";
  };
  node-local-dns = callPackage ./node-local-dns.nix { };
  plugin-barman-cloud = fetchurl {
    url = "https://github.com/cloudnative-pg/charts/releases/download/plugin-barman-cloud-v0.9.0/plugin-barman-cloud-0.9.0.tgz";
    hash = "sha256-f7eOifJcGHN+VkmuPF6EAGUFL4l1fVQerzEKFwbr190=";
  };
  openstack-cinder-csi = fetchurl {
    url = "https://github.com/kubernetes/cloud-provider-openstack/releases/download/openstack-cinder-csi-2.37.1/openstack-cinder-csi-2.37.1.tgz";
    hash = "sha256-ShdvtbUCTYz2CSJez1olYkr7AmwBq5wFhG+OmYc23Lo=";
  };
  victoria-metrics-k8s-stack = fetchurl {
    url = "https://github.com/VictoriaMetrics/helm-charts/releases/download/victoria-metrics-k8s-stack-0.98.1/victoria-metrics-k8s-stack-0.98.1.tgz";
    hash = "sha256-WKnsSsxAbVH8XMpzMgK/vZrnjf+XJrDP0WXthScn9JU=";
  };
}
