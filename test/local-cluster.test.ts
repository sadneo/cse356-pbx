import { afterAll, describe, expect, test, vi } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { request as httpsRequest } from "node:https";
import { chromium, type Browser, type Page } from "playwright";
import type { PublicApiOutputs } from "../packages/contracts/src/api.ts";

const run = promisify(execFile);
const origin = "https://pbx.localhost:4433";

describe.skipIf(process.env.PBX_CLUSTER_E2E !== "1")("persistent local cluster", () => {
  let state: string;
  let launcher: string;
  let env: NodeJS.ProcessEnv;
  let vm: ChildProcess | undefined;
  let browser: Browser | undefined;
  let ca: string;
  let failed = false;
  const messages: string[] = [];
  const remote = async (command: string, timeout = 660_000) =>
    (await run(launcher, ["ssh", command], { env, timeout })).stdout;
  const ready = async () => {
    await vi.waitFor(
      async () => {
        expect(vm?.exitCode).toBeNull();
        await remote("k3s kubectl get node pbx-local");
      },
      { timeout: 300_000, interval: 2000 },
    );
    await remote("k3s kubectl wait --for=condition=Ready nodes --all --timeout=120s");
    await vi.waitFor(() => remote("k3s kubectl get certificate pbx-local-tls -n pbx"), {
      timeout: 300_000,
      interval: 2000,
    });
    await remote(
      "k3s kubectl wait --for=condition=Ready certificate/pbx-local-tls -n pbx --timeout=300s",
    );
    await remote(
      "k3s kubectl wait --for=condition=Available deployments --all -n pbx --timeout=600s",
    );
  };
  const start = () => {
    const output = createWriteStream(`${state}/vm.log`, { flags: "a" });
    vm = spawn(launcher, ["start"], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    vm.stdout?.pipe(output, { end: false });
    vm.stderr?.pipe(output, { end: false });
    vm.on("close", () => output.end());
  };
  const stop = async () => {
    if (!vm || vm.exitCode !== null || vm.signalCode !== null) return;
    await remote("systemctl poweroff").catch((error: unknown) => console.error(error));
    await vi.waitFor(() => expect(vm?.exitCode !== null || vm?.signalCode !== null).toBe(true), {
      timeout: 180_000,
      interval: 500,
    });
  };
  const request = async (path: string, data?: unknown, token?: string, method?: string) => {
    const body = data === undefined ? undefined : JSON.stringify(data);
    return await new Promise<unknown>((resolveResponse, reject) => {
      const req = httpsRequest(
        `${origin}/api/v1${path}`,
        {
          ca,
          method: method ?? (body ? "POST" : "GET"),
          headers: {
            origin,
            ...(body ? { "content-type": "application/json" } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
          });
          response.on("end", () => {
            if (!response.statusCode || response.statusCode >= 300) {
              reject(new Error(`${path}: HTTP ${response.statusCode}: ${text}`));
            } else {
              try {
                resolveResponse(JSON.parse(text));
              } catch (error) {
                reject(error);
              }
            }
          });
        },
      );
      req.on("error", reject);
      req.setTimeout(15_000, () => req.destroy(new Error("HTTPS request timed out")));
      req.end(body);
    });
  };
  const status = (page: Page) =>
    page.getByRole("region", { name: "Softphone" }).getByRole("status");
  const registered = async (page: Page) => {
    await expect.poll(() => status(page).textContent(), { timeout: 30_000 }).toBe("Registered");
  };
  const receivedAudio = (page: Page) =>
    page.evaluate<{ packets: number; energy: number }>(`
    Promise.all(window.__sipPeers.filter(p => p.connectionState === 'connected')
      .map(p => p.getStats())).then(reports => reports.flatMap(report => [...report.values()])
        .filter(s => s.type === 'inbound-rtp' && s.kind === 'audio')
        .reduce((total, s) => ({packets: total.packets + (s.packetsReceived ?? 0),
          energy: total.energy + (s.totalAudioEnergy ?? 0)}), {packets: 0, energy: 0}))
  `);

  afterAll(async () => {
    await browser?.close();
    try {
      await stop();
    } catch (error) {
      failed = true;
      console.error((await readFile(`${state}/vm.log`, "utf8")).slice(-8000));
      if (vm?.pid) process.kill(-vm.pid, "SIGTERM");
      throw error;
    } finally {
      if (state && !failed) await rm(state, { recursive: true, force: true });
      if (state && failed) console.info(`Failed fixture VM state retained at ${state}`);
    }
  }, 210_000);

  test("verified WSS carries two-way audio and state survives a VM restart", async () => {
    await mkdir("test/.state", { recursive: true });
    state = await mkdtemp(resolve("test/.state/cluster-"));
    env = {
      ...process.env,
      PBX_LOCAL_STATE: state,
      STRIPE_SECRET_KEY: "sk_local_cluster_fixture_only",
      STRIPE_PUBLIC_KEY: "pk_local_cluster_fixture_only",
      STRIPE_API_URL: "http://127.0.0.1:9",
      STRIPE_JS_URL: "http://127.0.0.1:9/v3/",
      DIDWW_API_KEY: "local-cluster-fixture-only",
    };
    console.info(new Date().toISOString(), "Building the local-cluster launcher and VM");
    await run(
      "nix",
      [
        "build",
        ".#local-cluster",
        "--out-link",
        `${state}/launcher`,
        "--print-out-paths",
        "--max-jobs",
        "1",
        "--cores",
        "2",
      ],
      { timeout: 600_000 },
    );
    launcher = `${state}/launcher/bin/pbx-local-cluster`;
    await run(
      "nix",
      [
        "build",
        ".#local-cluster-vm",
        "--out-link",
        `${state}/system`,
        "--max-jobs",
        "1",
        "--cores",
        "2",
      ],
      {
        timeout: 600_000,
      },
    );
    await run(launcher, ["init"], { env });
    try {
      console.info(
        new Date().toISOString(),
        "Booting the cluster and waiting for certificates and application readiness",
      );
      start();
      await ready();
      console.info(
        new Date().toISOString(),
        "Cluster ready; creating the fixture business and phones",
      );
      ca = (await run(launcher, ["ca"], { env })).stdout;
      await writeFile(`${state}/ca.crt`, ca);
      const admin = (await request("/auth/signup", {
        businessName: "Local cluster test",
        name: "Alice",
        timezone: "America/New_York",
        email: "alice@example.test",
        password: "local-cluster-test-password",
      })) as PublicApiOutputs["auth"]["signup"];
      expect(admin.actor.businessId).toMatch(/^[0-9a-f-]{36}$/);
      // Only the disposable cluster is activated; gateway verification has separate coverage.
      // A paid base plan includes the extensions the phones need.
      const businessId = admin.actor.businessId;
      await remote(
        "k3s kubectl exec -n pbx postgres-1 -- psql -U postgres -d pbx -v ON_ERROR_STOP=1 -c " +
          `"INSERT INTO billing.accounts (business_id, status, timezone, paid_through) VALUES ` +
          `('${businessId}', 'active', 'America/New_York', now() + interval '7 days'); ` +
          `WITH invoice AS (INSERT INTO billing.invoices (business_id, kind, period_start, period_end, ` +
          `created_at, total_cents, status, gateway_customer_id, setup_intent_id, payment_method_id, paid_at) ` +
          `VALUES ('${businessId}', 'signup', now() - interval '1 day', now() + interval '6 days', now(), 0, ` +
          `'paid', 'fixture', 'fixture', 'fixture', now()) RETURNING id) ` +
          `INSERT INTO billing.subscription_items (id, business_id, product, resource_ref, quantity, ` +
          `unit_price, initial_invoice_id, effective_at, period_start, period_end, included_extensions, ` +
          `included_us_minutes) SELECT gen_random_uuid(), '${businessId}', 'plan', 'plan', 1, 0, id, ` +
          `now() - interval '1 day', now() - interval '1 day', now() + interval '6 days', 5, 250 FROM invoice"`,
      );
      const bob = (await request(
        "/users",
        { name: "Bob", email: "bob@example.test", password: "local-cluster-test-password" },
        admin.token,
      )) as PublicApiOutputs["users"]["create"];
      const carolUser = (await request(
        "/users",
        { name: "Carol", email: "carol@example.test", password: "local-cluster-test-password" },
        admin.token,
      )) as PublicApiOutputs["users"]["create"];
      for (const [number, assignedUserId] of [
        ["101", admin.actor.userId],
        ["102", bob.id],
        ["103", carolUser.id],
      ]) {
        await request(
          "/extensions",
          { number, assignedUserId, displayName: `Phone ${number}` },
          admin.token,
        );
      }

      const home = `${state}/browser-home`;
      const db = `${home}/.pki/nssdb`;
      await mkdir(db, { recursive: true });
      await mkdir(`${home}/.local/share`, { recursive: true });
      await symlink(`${home}/.pki`, `${home}/.local/share/pki`);
      const certutil = ["shell", "--inputs-from", ".", "nixpkgs#nssTools", "--command", "certutil"];
      await run("nix", [...certutil, "-N", "--empty-password", "-d", `sql:${db}`]);
      await run("nix", [
        ...certutil,
        "-A",
        "-n",
        "PBX local test CA",
        "-t",
        "C,,",
        "-i",
        `${state}/ca.crt`,
        "-d",
        `sql:${db}`,
      ]);
      browser = await chromium.launch({
        headless: true,
        env: { ...process.env, HOME: home },
        args: [
          "--use-fake-device-for-media-stream",
          "--use-fake-ui-for-media-stream",
          "--autoplay-policy=no-user-gesture-required",
        ],
      });
      const pages: Page[] = [];
      for (const name of ["alice", "bob", "carol"]) {
        const context = await browser.newContext({ permissions: ["microphone"] });
        await context.addInitScript(`
          window.__sipPeers = [];
          const NativePeer = window.RTCPeerConnection;
          window.RTCPeerConnection = class extends NativePeer {
            constructor(...args) { super(...args); window.__sipPeers.push(this); }
          };
        `);
        const page = await context.newPage();
        page.on("websocket", (socket) => {
          const record = (event: string, { payload }: { payload: string | Buffer }) => {
            const text = payload.toString();
            if (
              text.startsWith("BYE ") ||
              (text.startsWith("SIP/2.0 ") && /\r\nCSeq: \d+ BYE\r\n/i.test(text))
            ) {
              messages.push(
                `${name} ${event}: ${text.replace(/^(?:Proxy-)?Authorization:.*$/gim, "Authorization: [redacted]")}`,
              );
            }
          };
          socket.on("framesent", (frame) => record("sent", frame));
          socket.on("framereceived", (frame) => record("received", frame));
        });
        await page.goto(`${origin}/login`);
        await page.getByTestId("login-email").fill(`${name}@example.test`);
        await page.getByTestId("login-password").fill("local-cluster-test-password");
        await page.getByTestId("login-submit").click();
        await registered(page);
        pages.push(page);
      }
      const [alice, callee, carol] = pages;
      if (!alice || !callee || !carol) throw new Error("Missing browser phone");
      const talking = async (page: Page) => {
        await expect.poll(() => status(page).textContent(), { timeout: 30_000 }).toBe("In call");
        const before = await receivedAudio(page);
        await expect
          .poll(
            async () => {
              const after = await receivedAudio(page);
              return after.packets > before.packets + 20 && after.energy > before.energy;
            },
            { timeout: 30_000 },
          )
          .toBe(true);
      };
      const dial = async (from: Page, number: string, to: Page) => {
        await from.getByTestId("softphone-number").fill(number);
        await from.getByTestId("softphone-call").click();
        await to.getByTestId("softphone-incoming").waitFor({ state: "visible" });
        await to.getByTestId("softphone-answer").click();
      };
      console.info(
        new Date().toISOString(),
        "Phones registered; checking decoded audio, hold/resume, and callee hangup",
      );
      await alice.getByTestId("softphone-number").fill("102");
      await alice.getByTestId("softphone-call").click();
      await callee.getByTestId("softphone-incoming").waitFor({ state: "visible" });
      await callee.getByTestId("softphone-answer").click();
      for (const page of [alice, callee]) {
        await expect.poll(() => status(page).textContent(), { timeout: 30_000 }).toBe("In call");
        await expect
          .poll(
            async () => {
              const audio = await receivedAudio(page);
              return audio.packets > 20 && audio.energy > 0;
            },
            { timeout: 30_000 },
          )
          .toBe(true);
      }
      for (const direction of ["recvonly", "sendrecv"]) {
        await alice.getByTestId("softphone-hold").click();
        await expect
          .poll(
            () =>
              callee.evaluate(`
          window.__sipPeers.filter(p => p.connectionState === 'connected')
            .flatMap(p => p.getTransceivers().map(t => t.currentDirection))
        `),
            { timeout: 15_000 },
          )
          .toEqual([direction]);
      }
      for (const page of [alice, callee]) {
        const before = await receivedAudio(page);
        await expect
          .poll(
            async () => {
              const after = await receivedAudio(page);
              return after.packets > before.packets + 20 && after.energy > before.energy;
            },
            { timeout: 30_000 },
          )
          .toBe(true);
      }
      await callee.getByTestId("softphone-hangup").click();
      for (const page of pages) await registered(page);

      console.info(new Date().toISOString(), "Checking blind and attended transfers");
      // Bob blind-transfers Alice to Carol; Alice's phone places the new call.
      await dial(alice, "102", callee);
      await talking(callee);
      await callee.getByTestId("softphone-number").fill("103");
      await callee.getByTestId("softphone-transfer-blind").click();
      await carol.getByTestId("softphone-incoming").waitFor({ state: "visible" });
      await carol.getByTestId("softphone-answer").click();
      await registered(callee);
      for (const page of [alice, carol]) await talking(page);
      await carol.getByTestId("softphone-hangup").click();
      for (const page of pages) await registered(page);
      // Bob consults Carol, then hands Alice over; Alice's phone replaces Bob's call with Carol.
      const attended = async () => {
        await talking(callee);
        await callee.getByTestId("softphone-number").fill("103");
        await callee.getByTestId("softphone-transfer-attended").click();
        await carol.getByTestId("softphone-incoming").waitFor({ state: "visible" });
        await carol.getByTestId("softphone-answer").click();
        await talking(carol);
        await callee.getByTestId("softphone-transfer-complete").click();
        await registered(callee);
        for (const page of [alice, carol]) await talking(page);
        await carol.getByTestId("softphone-hangup").click();
        for (const page of pages) await registered(page);
      };
      await dial(alice, "102", callee);
      await attended();
      // Extension 104 forwards to Bob, so FreeSWITCH bridges Alice's call; Bob's consultation
      // with Carol is direct, so FreeSWITCH invites Carol with Replaces through Kamailio.
      const forwarding = (await request(
        "/extensions",
        { number: "104", displayName: "Forward to Bob" },
        admin.token,
      )) as PublicApiOutputs["extensions"]["create"];
      await request(`/extensions/${forwarding.id}`, { forwardAlways: "102" }, admin.token, "PATCH");
      await vi.waitFor(
        () =>
          remote(
            "k3s kubectl exec -n pbx postgres-1 -- psql -U postgres -d pbx -Atc " +
              `"SELECT 1 FROM telephony.sip_directory WHERE id = '${forwarding.id}' AND forward_always = '102'" | grep -qx 1`,
            10_000,
          ),
        { timeout: 60_000, interval: 1000 },
      );
      await dial(alice, "104", callee);
      await attended();
      console.info(new Date().toISOString(), "Transfers passed; checking relay cleanup");
      expect(
        await remote(
          "echo 'list numsessions' | k3s kubectl exec -i -n pbx deployment/kamailio-1 " +
            "-c rtpengine -- nc -N 127.0.0.1 9900",
          5000,
        ),
      ).toContain("Current sessions total: 0");
      await browser.close();
      browser = undefined;
      console.info(
        new Date().toISOString(),
        "Call checks passed; powering off the VM before the persistence check",
      );
      await stop();
      console.info(
        new Date().toISOString(),
        "Restarting the same disk and checking certificate and database persistence",
      );
      start();
      await ready();
      expect((await run(launcher, ["ca"], { env })).stdout).toBe(ca);
      await vi.waitFor(
        async () => {
          expect(await request("/extensions", undefined, admin.token)).toHaveLength(4);
        },
        { timeout: 120_000, interval: 1000 },
      );
    } catch (error) {
      failed = true;
      console.error(messages.join("\n"));
      console.error(await readFile(`${state}/vm.log`, "utf8"));
      console.error(await remote("k3s kubectl get pods -A -o wide").catch(String));
      console.error(
        await remote("k3s kubectl describe pods -n pbx -l app=pbx", 10_000).catch(String),
      );
      console.error(
        await remote("k3s kubectl logs -n pbx deployment/pbx --tail=100", 10_000).catch(String),
      );
      console.error(
        await remote("k3s kubectl logs -n pbx deployment/kamailio-1 -c kamailio --tail=80").catch(
          String,
        ),
      );
      throw error;
    }
  }, 1_800_000);
});
