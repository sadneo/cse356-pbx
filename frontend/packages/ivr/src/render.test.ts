import { describe, expect, it } from "vitest";
import { buildDemoFlow } from "./demo";
import {
  NODES_CONTEXT,
  encodeDigitDestination,
  encodeNodeDestination,
  parseDestination,
} from "./destinations";
import { type FlowDefinition, parseFlow } from "./flow";
import {
  type RenderContext,
  audioToUri,
  renderEntryDocument,
  renderNodeDocument,
  renderOutboundDocument,
  renderRejectDocument,
  resolveMenuDigit,
} from "./render";
import { dialplanDocument, escapeRegex, escapeXml, notFoundDocument } from "./xml";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const FLOW_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_ID = "33333333-3333-4333-8333-333333333333";
const ASSET_ID = "44444444-4444-4444-8444-444444444444";

function makeContext(
  overrides: Partial<RenderContext> = {},
  now = "2026-01-05T16:00:00Z",
): RenderContext {
  const parsed = parseFlow(
    buildDemoFlow({
      kitchenExtension: "101",
      counterExtension: "102",
      timezone: "America/New_York",
      greetingAssetId: ASSET_ID,
    }),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return {
    tenantId: TENANT_ID,
    sipDomain: "pizza.sip.pbx.local",
    flowId: FLOW_ID,
    flowVersionId: VERSION_ID,
    flow: parsed.flow,
    kamailioSipUri: "sip:172.28.0.20:5070",
    audioUrl: (assetId) => `http://fs:secret@web:3000/audio/${assetId}.wav`,
    now: new Date(now),
    ...overrides,
  };
}

function node(ctx: RenderContext, id: string): string {
  const xml = renderNodeDocument(ctx, id, encodeNodeDestination(ctx.flowVersionId, id));
  if (!xml) throw new Error(`node ${id} did not render`);
  return xml;
}

describe("destinations", () => {
  it("round-trips node and digit destinations", () => {
    const nodeDest = encodeNodeDestination(VERSION_ID, "main-menu");
    expect(parseDestination(nodeDest)).toEqual({
      kind: "node",
      flowVersionId: VERSION_ID,
      nodeId: "main-menu",
    });
    expect(parseDestination(encodeDigitDestination(VERSION_ID, "main-menu", "1"))).toEqual({
      kind: "digit",
      flowVersionId: VERSION_ID,
      menuNodeId: "main-menu",
      digit: "1",
    });
  });

  it("keeps special DTMF keys and empty digits", () => {
    expect(parseDestination(`dig~${VERSION_ID}~m~*`)).toMatchObject({ digit: "*" });
    expect(parseDestination(`dig~${VERSION_ID}~m~#`)).toMatchObject({ digit: "#" });
    expect(parseDestination(`dig~${VERSION_ID}~m~`)).toMatchObject({ digit: "" });
  });

  it("ignores unrelated destinations", () => {
    expect(parseDestination("15551230001")).toBeNull();
    expect(parseDestination("node~not-a-uuid~x")).toBeNull();
  });
});

describe("xml helpers", () => {
  it("escapes XML and regex metacharacters", () => {
    expect(escapeXml(`a&b<c>"d"'e'`)).toBe("a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;");
    expect(escapeRegex("+1.555*#")).toBe("\\+1\\.555\\*#");
  });

  it("produces a not-found document FreeSWITCH understands", () => {
    expect(notFoundDocument()).toContain('<result status="not found"/>');
  });

  it("emits a self-closing destination condition when an extra condition follows", () => {
    const xml = dialplanDocument({
      context: "public",
      extensionName: "fail-busy",
      destination: "fail~101",
      extraCondition: { field: "originate_disposition", expression: "^(USER_BUSY)$" },
      actions: [{ application: "respond", data: "480" }],
    });
    expect(xml).toContain('<condition field="destination_number" expression="^fail~101$"/>');
    expect(xml).toContain('field="originate_disposition" expression="^(USER_BUSY)$"');
  });
});

describe("audioToUri", () => {
  it("maps assets to URLs and built-ins to tone streams", () => {
    const ctx = makeContext();
    expect(audioToUri({ kind: "asset", assetId: ASSET_ID }, ctx)).toBe(
      `http://fs:secret@web:3000/audio/${ASSET_ID}.wav`,
    );
    expect(audioToUri({ kind: "builtin", name: "beep" }, ctx)).toMatch(/^tone_stream:\/\//);
  });
});

describe("renderNodeDocument", () => {
  it("renders a menu with play_and_get_digits and a digit transfer", () => {
    const xml = node(makeContext(), "main-menu");
    expect(xml).toContain(`<context name="${NODES_CONTEXT}">`);
    expect(xml).toContain('application="answer"');
    expect(xml).toContain('application="unset" data="ivr_digit"');
    // min=1 max=1 tries=3 timeout=5000 no terminators, prompt, invalid sound, var, regex.
    expect(xml).toContain(
      `play_and_get_digits" data="1 1 3 5000 none http://fs:secret@web:3000/audio/${ASSET_ID}.wav`,
    );
    expect(xml).toContain("ivr_digit ^[1239]$ 3000");
    expect(xml).toContain(`transfer" data="dig~${VERSION_ID}~main-menu~\${ivr_digit} XML nodes"`);
  });

  it("escapes DTMF symbols that are special in regular expressions", () => {
    const ctx = makeContext();
    ctx.flow.nodes["main-menu"] = {
      type: "menu",
      id: "main-menu",
      prompt: { kind: "builtin", name: "chime" },
      timeoutMs: 5000,
      maxAttempts: 2,
      options: [
        { digit: "1", next: "kitchen" },
        { digit: "*", next: "kitchen" },
        { digit: "#", next: "kitchen" },
      ],
    };
    expect(node(ctx, "main-menu")).toContain("^[1\\*#]$");
  });

  it("rings extra numbers and the REGISTER username with a transfer", () => {
    const xml = node(
      makeContext({
        sipUsernames: { "101": "demo-pizza-101" },
        simRingNumbers: { "101": ["+15559870001"] },
        callerId: "+15551230001",
        vendorFor: () => "us",
      }),
      "kitchen",
    );
    expect(xml).toContain("sofia/internal/demo-pizza-101@pizza.sip.pbx.local");
    expect(xml).toContain("[sip_h_X-Pbx-Vendor=us,origination_caller_id_number=+15551230001]");
    expect(xml).toContain("sofia/internal/+15559870001@pizza.sip.pbx.local");
  });

  it("bridges transfers through Kamailio and falls back on no answer", () => {
    const xml = node(makeContext(), "kitchen");
    expect(xml).toContain("hangup_after_bridge=true");
    expect(xml).toContain("continue_on_fail=true");
    expect(xml).toContain("call_timeout=25");
    expect(xml).toContain("ringback=local_stream://moh");
    expect(xml).toContain(
      'bridge" data="sofia/internal/101@pizza.sip.pbx.local;fs_path=sip:172.28.0.20:5070"',
    );
    expect(xml).toContain(`transfer" data="node~${VERSION_ID}~voicemail XML nodes"`);
  });

  it("tags PSTN transfers so the A-leg CDR can be rated", () => {
    const ctx = makeContext();
    const kitchen = ctx.flow.nodes.kitchen;
    if (kitchen?.type === "transfer") {
      kitchen.target = { kind: "external", number: "+15559870001" };
    }
    const xml = node(ctx, "kitchen");
    expect(xml).toContain("pbx_bill_number=+15559870001");
  });

  it("rejects PSTN transfers when outbound calling is blocked", () => {
    const ctx = makeContext({ allowPstn: false });
    const kitchen = ctx.flow.nodes.kitchen;
    if (kitchen?.type === "transfer") {
      kitchen.target = { kind: "external", number: "+15559870001" };
    }
    expect(node(ctx, "kitchen")).toContain('respond" data="403"');
  });

  it("rings groups at the same time with commas", () => {
    const xml = node(makeContext(), "counter-group");
    expect(xml).toContain(
      "sofia/internal/102@pizza.sip.pbx.local;fs_path=sip:172.28.0.20:5070,sofia/internal/101@pizza.sip.pbx.local;fs_path=sip:172.28.0.20:5070",
    );
  });

  it("rings groups one after another with pipes", () => {
    const ctx = makeContext();
    const group = ctx.flow.nodes["counter-group"];
    if (group?.type === "ringGroup") group.strategy = "sequential";
    expect(node(ctx, "counter-group")).toContain("5070|sofia/internal/101@pizza.sip.pbx.local");
  });

  it("schedules the exit before playing hold music", () => {
    const xml = node(makeContext(), "please-hold");
    const schedule = xml.indexOf("sched_transfer");
    const music = xml.indexOf('playback" data="local_stream://moh"');
    expect(schedule).toBeGreaterThan(-1);
    expect(music).toBeGreaterThan(schedule);
    expect(xml).toContain(`+15 node~${VERSION_ID}~counter-group XML nodes`);
  });

  it("passes only platform-generated values to the voicemail upload script", () => {
    const xml = node(makeContext(), "voicemail");
    expect(xml).toContain(
      `record_post_process_exec_api=system:/usr/local/bin/upload-voicemail.sh \${vm_file} ${TENANT_ID} \${uuid} general`,
    );
    expect(xml).not.toContain("caller_id_number");
    expect(xml).toContain('record" data="${vm_file} 120 200 4"');
  });

  it("chooses the open branch during opening hours", () => {
    // Monday 11:00 in New York.
    const xml = node(makeContext({}, "2026-01-05T16:00:00Z"), "hours");
    expect(xml).toContain(`node~${VERSION_ID}~main-menu XML nodes`);
  });

  it("chooses the closed branch outside opening hours", () => {
    // Monday 03:00 in New York.
    const xml = node(makeContext({}, "2026-01-05T08:00:00Z"), "hours");
    expect(xml).toContain(`node~${VERSION_ID}~closed-message XML nodes`);
  });

  it("returns null for unknown nodes", () => {
    const ctx = makeContext();
    expect(renderNodeDocument(ctx, "ghost", encodeNodeDestination(VERSION_ID, "ghost"))).toBeNull();
  });

  it("hangs up with the configured cause", () => {
    const ctx = makeContext();
    ctx.flow.nodes.bye = { type: "hangup", id: "bye", cause: "USER_BUSY" };
    expect(node(ctx, "bye")).toContain('hangup" data="USER_BUSY"');
  });
});

describe("renderEntryDocument", () => {
  it("prepends recording actions before tenant tags", () => {
    const xml = renderEntryDocument(
      makeContext({
        prefixActions: [
          { application: "set", data: "execute_on_answer=record_session:${record_file}" },
        ],
      }),
      { context: "public", destination: "15551230001" },
    );
    const recording = xml?.indexOf("execute_on_answer") ?? -1;
    const tenant = xml?.indexOf(`tenant_id=${TENANT_ID}`) ?? -1;
    expect(recording).toBeGreaterThan(-1);
    expect(tenant).toBeGreaterThan(recording);
  });

  it("tags the channel with tenant and flow ids before running the entry node", () => {
    const xml = renderEntryDocument(makeContext(), {
      context: "public",
      destination: "15551230001",
    });
    expect(xml).toContain('<context name="public">');
    expect(xml).toContain('expression="^15551230001$"');
    expect(xml).toContain(`set" data="tenant_id=${TENANT_ID}"`);
    expect(xml).toContain('set" data="pbx_direction=incoming"');
    expect(xml).toContain(`set" data="ivr_flow_version_id=${VERSION_ID}"`);
    // Entry node of the demo flow is the hours check.
    expect(xml).toContain(`node~${VERSION_ID}~main-menu XML nodes`);
  });

  it("escapes regex characters in dialed numbers", () => {
    const xml = renderEntryDocument(makeContext(), {
      context: "public",
      destination: "+15551230001",
    });
    expect(xml).toContain('expression="^\\+15551230001$"');
  });
});

describe("renderRejectDocument", () => {
  it("responds with the given SIP code", () => {
    const xml = renderRejectDocument({ context: "public", destination: "999", code: 404 });
    expect(xml).toContain('respond" data="404"');
  });
});

describe("renderOutboundDocument", () => {
  it("bridges through Kamailio and tags the vendor for digest auth", () => {
    const xml = renderOutboundDocument({
      context: "public",
      destination: "2015550101",
      e164: "+12015550101",
      vendor: "us",
      callerId: "+15551230001",
      sipDomain: "pizza.sip.pbx.local",
      kamailioSipUri: "sip:172.28.0.20:5070",
    });
    expect(xml).toContain("sip_h_X-Pbx-Vendor=us");
    expect(xml).toContain("origination_caller_id_number=+15551230001");
    expect(xml).toContain(
      "sofia/internal/+12015550101@pizza.sip.pbx.local;fs_path=sip:172.28.0.20:5070",
    );
  });
});

describe("resolveMenuDigit", () => {
  const ctx = makeContext();
  const menu = ctx.flow.nodes["main-menu"] as Extract<
    FlowDefinition["nodes"][string],
    { type: "menu" }
  >;

  it("follows a configured digit", () => {
    expect(resolveMenuDigit(menu, "1")).toBe("kitchen");
    expect(resolveMenuDigit(menu, "9")).toBe("voicemail");
  });

  it("falls back to the timeout node for missing or unknown digits", () => {
    expect(resolveMenuDigit(menu, "")).toBe("counter-group");
    expect(resolveMenuDigit(menu, "7")).toBe("counter-group");
  });

  it("hangs up when there is no timeout node", () => {
    expect(resolveMenuDigit({ ...menu, onTimeout: undefined }, "")).toBeNull();
  });
});
