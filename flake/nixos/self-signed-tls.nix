{ dnsNames, secretName }: [
  {
    apiVersion = "cert-manager.io/v1";
    kind = "Issuer";
    metadata = {
      name = "local-selfsigned";
      namespace = "pbx";
    };
    spec.selfSigned = { };
  }
  {
    apiVersion = "cert-manager.io/v1";
    kind = "Certificate";
    metadata = {
      name = "pbx-local-ca";
      namespace = "pbx";
    };
    spec = {
      isCA = true;
      commonName = "PBX local development CA";
      secretName = "pbx-local-ca";
      issuerRef.name = "local-selfsigned";
    };
  }
  {
    apiVersion = "cert-manager.io/v1";
    kind = "Issuer";
    metadata = {
      name = "local-ca";
      namespace = "pbx";
    };
    spec.ca.secretName = "pbx-local-ca";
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
      issuerRef.name = "local-ca";
    };
  }
]
