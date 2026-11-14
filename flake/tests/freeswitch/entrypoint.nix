{ pkgs, lib }:

let
  image = pkgs.callPackage ../../images/freeswitch { };
  entrypoint = lib.getExe image.entrypoint;
in
pkgs.runCommand "freeswitch-entrypoint-check" { } ''
  export SIP_REALM=sip.example.test
  export FS_SIP_IP=192.0.2.1
  export FS_XML_CURL_URL='http://backend/xml?one=1&two=2'
  export FS_EVENT_SOCKET_PASSWORD='test<&"password'
  export FS_XML_CURL_PASSWORD='xml<&"password'

  ${entrypoint} env > values
  grep -qx 'SIP_REALM=sip.example.test' values
  for name in FS_RTP_IP FS_EXTERNAL_SIP_IP FS_EXTERNAL_RTP_IP; do
    grep -qx "$name=192.0.2.1" values
  done
  grep -qx 'FS_XML_CURL_URL=http://backend/xml?one=1&amp;two=2' values
  grep -qx 'FS_EVENT_SOCKET_PASSWORD=test&lt;&amp;&quot;password' values
  grep -qx 'FS_XML_CURL_PASSWORD=xml&lt;&amp;&quot;password' values
  grep -qx 'FS_US_VENDOR=us-vendor.cse356.compas.cs.stonybrook.edu:5060' values
  grep -qx 'FS_US_VENDOR_PASSWORD=' values

  printf 'vendor<&password\n' > vendor-password
  FS_INTL_VENDOR_USERNAME=intl-user FS_INTL_VENDOR_PASSWORD_FILE="$PWD/vendor-password" \
    ${entrypoint} env > values
  grep -qx 'FS_INTL_VENDOR_USERNAME=intl-user' values
  grep -qx 'FS_INTL_VENDOR_PASSWORD=vendor&lt;&amp;password' values

  FS_RTP_IP=192.0.2.2 FS_EXTERNAL_SIP_IP=198.51.100.1 ${entrypoint} env > values
  grep -qx 'FS_EXTERNAL_SIP_IP=198.51.100.1' values
  grep -qx 'FS_EXTERNAL_RTP_IP=192.0.2.2' values
  grep -qx 'FS_SIP_PORT=5060' values
  if FS_SIP_PORT='5060;x' ${entrypoint} true > error 2>&1; then
    echo "Invalid FS_SIP_PORT was accepted" >&2
    exit 1
  fi

  printf 'file-password\n' > password
  env -u FS_EVENT_SOCKET_PASSWORD FS_EVENT_SOCKET_PASSWORD_FILE="$PWD/password" ${entrypoint} env > values
  grep -qx 'FS_EVENT_SOCKET_PASSWORD=file-password' values

  env -u FS_XML_CURL_PASSWORD FS_XML_CURL_PASSWORD_FILE="$PWD/password" ${entrypoint} env > values
  grep -qx 'FS_XML_CURL_PASSWORD=file-password' values

  for name in SIP_REALM FS_SIP_IP FS_XML_CURL_URL FS_EVENT_SOCKET_PASSWORD FS_XML_CURL_PASSWORD; do
    if env -u "$name" ${entrypoint} true > error 2>&1; then
      echo "Missing $name was accepted" >&2
      exit 1
    fi
  done
  for name in FS_EVENT_SOCKET_PASSWORD FS_XML_CURL_PASSWORD; do
    if env "''${name}_FILE=$PWD/password" ${entrypoint} true > error 2>&1; then
      echo 'Conflicting password sources were accepted' >&2
      exit 1
    fi
  done
  for value in '$' $'secret\nvalue'; do
    if FS_EVENT_SOCKET_PASSWORD="$value" ${entrypoint} true > error 2>&1; then
      echo 'Unsafe preprocessor value was accepted' >&2
      exit 1
    fi
    grep -q 'must contain printable ASCII' error
  done
  touch "$out"
''
