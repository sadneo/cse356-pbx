import type { ExtensionSnapshot } from "@pbx/contracts";

export const escapeXml = (value: string): string =>
  value.replace(
    /[<>&"']/g,
    (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]!,
  );
export const notFound =
  '<?xml version="1.0"?><document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>';
export function deniedDialplanXml(context: string) {
  return `<?xml version="1.0"?><document type="freeswitch/xml"><section name="dialplan"><context name="${escapeXml(context)}"><extension name="billing-denied"><condition><action application="set" data="pbx_outcome=blocked"/><action application="hangup" data="CALL_REJECTED"/></condition></extension></context></section></document>`;
}

export function directoryXml(extension: ExtensionSnapshot, realm: string): string {
  if (!extension.enabled) return notFound;
  return `<?xml version="1.0"?>
<document type="freeswitch/xml"><section name="directory"><domain name="${escapeXml(realm)}"><groups><group name="default"><users>
<user id="${escapeXml(extension.sipUsername)}"><params><param name="a1-hash" value="${extension.sipHa1}"/></params><variables>
<variable name="user_context" value="business_${extension.businessId}"/>
<variable name="pbx_business_id" value="${extension.businessId}"/>
<variable name="pbx_extension_id" value="${extension.id}"/>
<variable name="effective_caller_id_name" value="${escapeXml(extension.displayName)}"/>
<variable name="effective_caller_id_number" value="${escapeXml(extension.number)}"/>
</variables></user></users></group></groups></domain></section></document>`;
}
