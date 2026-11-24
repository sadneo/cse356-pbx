{ dnsNames, secretName }:
[
  {
    apiVersion = "cert-manager.io/v1";
    kind = "Issuer";
    metadata = {
      name = "${secretName}-selfsigned";
      namespace = "pbx";
    };
    spec.selfSigned = { };
  }
  {
    apiVersion = "cert-manager.io/v1";
    kind = "Certificate";
    metadata = {
      name = "${secretName}-ca";
      namespace = "pbx";
    };
    spec = {
      isCA = true;
      commonName = "${secretName} CA";
      secretName = "${secretName}-ca";
      issuerRef.name = "${secretName}-selfsigned";
    };
  }
  {
    apiVersion = "cert-manager.io/v1";
    kind = "Issuer";
    metadata = {
      name = "${secretName}-ca";
      namespace = "pbx";
    };
    spec.ca.secretName = "${secretName}-ca";
  }
  {
    apiVersion = "cert-manager.io/v1";
    kind = "Certificate";
    metadata = {
      name = secretName;
      namespace = "pbx";
    };
    spec = {
      inherit secretName dnsNames;
      issuerRef.name = "${secretName}-ca";
    };
  }
]
