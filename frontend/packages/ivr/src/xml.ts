/** One FreeSWITCH dialplan action: `<action application="..." data="..."/>`. */
export interface DialplanAction {
  application: string;
  data?: string;
}

/** Escapes text for use inside XML attribute values and text nodes. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Escapes text so it matches literally inside a regular expression. */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface DialplanDocumentOptions {
  /** Dialplan context FreeSWITCH asked about (`public` or `nodes`). */
  context: string;
  /** Human readable extension name, visible in FreeSWITCH logs. */
  extensionName: string;
  /** Exact destination number this extension answers. */
  destination: string;
  actions: DialplanAction[];
  /**
   * Extra AND-ed condition (for example originate_disposition after a failed bridge).
   * FreeSWITCH requires the destination_number condition to be empty (self-closing) when
   * another condition follows it in the same extension.
   */
  extraCondition?: { field: string; expression: string };
}

function actionLines(actions: DialplanAction[]): string {
  return actions
    .map((action) => {
      const data = action.data === undefined ? '' : ` data="${escapeXml(action.data)}"`;
      return `          <action application="${escapeXml(action.application)}"${data}/>`;
    })
    .join('\n');
}

/** Wraps actions into the XML document mod_xml_curl expects for a dialplan lookup. */
export function dialplanDocument(options: DialplanDocumentOptions): string {
  const destExpr = `^${escapeXml(escapeRegex(options.destination))}$`;
  const body = options.extraCondition
    ? [
        `        <condition field="destination_number" expression="${destExpr}"/>`,
        `        <condition field="${escapeXml(options.extraCondition.field)}" expression="${escapeXml(options.extraCondition.expression)}">`,
        actionLines(options.actions),
        '        </condition>',
      ]
    : [
        `        <condition field="destination_number" expression="${destExpr}">`,
        actionLines(options.actions),
        '        </condition>',
      ];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<document type="freeswitch/xml">',
    '  <section name="dialplan" description="pbx-demo dynamic dialplan">',
    `    <context name="${escapeXml(options.context)}">`,
    `      <extension name="${escapeXml(options.extensionName)}">`,
    ...body,
    '      </extension>',
    '    </context>',
    '  </section>',
    '</document>',
    '',
  ].join('\n');
}

/** Several extensions in one document, tried in order (busy vs no-answer forwarding). */
export function dialplanDocumentSet(
  context: string,
  extensions: DialplanDocumentOptions[],
): string {
  const inner = extensions
    .map((options) => {
      const destExpr = `^${escapeXml(escapeRegex(options.destination))}$`;
      const body = options.extraCondition
        ? [
            `        <condition field="destination_number" expression="${destExpr}"/>`,
            `        <condition field="${escapeXml(options.extraCondition.field)}" expression="${escapeXml(options.extraCondition.expression)}">`,
            actionLines(options.actions),
            '        </condition>',
          ]
        : [
            `        <condition field="destination_number" expression="${destExpr}">`,
            actionLines(options.actions),
            '        </condition>',
          ];
      return [
        `      <extension name="${escapeXml(options.extensionName)}">`,
        ...body,
        '      </extension>',
      ].join('\n');
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<document type="freeswitch/xml">',
    '  <section name="dialplan" description="pbx-demo dynamic dialplan">',
    `    <context name="${escapeXml(context)}">`,
    inner,
    '    </context>',
    '  </section>',
    '</document>',
    '',
  ].join('\n');
}

/**
 * Tells FreeSWITCH there is nothing dynamic for this lookup so it falls back to the static
 * dialplan files. Used for unknown contexts or malformed requests.
 */
export function notFoundDocument(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<document type="freeswitch/xml">',
    '  <section name="result">',
    '    <result status="not found"/>',
    '  </section>',
    '</document>',
    '',
  ].join('\n');
}
