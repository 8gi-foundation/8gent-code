/**
 * Roam lifecycle and the /roam commands (#143, slice 1). Off by default (C2): nothing here
 * listens until EIGHT_ROAM=1 at daemon start or `/roam on`, and then only on the WireGuard
 * address in EIGHT_ROAM_BIND, validated by validateRoamBind (C3). The Mac user controls
 * everything from the Mac: pair, yes/no, revoke, off. No control frame exists on the roam port.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dataDirPath } from "./data-dir";
import {
	DeviceStore,
	Pairing,
	ROAM_DEFAULT_PORT,
	type RoamAudit,
	type RoamHost,
	type RoamService,
	createRoamServer,
	validateRoamBind,
} from "./roam";

export interface RoamRuntimeDeps {
	host: RoamHost;
	audit: RoamAudit;
	/** The daemon has a token configured (roam refuses to start without one). */
	hasToken: boolean;
	/** Say something to the session that ran /roam pair. */
	notify(sessionId: string, text: string): void;
	env?: Record<string, string | undefined>;
	/** The machine's own IPv4 addresses; injectable for tests. */
	addresses?: () => string[];
}

let svc: RoamService | null = null;
let bindAddr = "";
let watch: ReturnType<typeof setInterval> | null = null;
let pairing = new Pairing();
let pairSession: string | null = null;
let deps: RoamRuntimeDeps | null = null;

export function setRoamRuntime(d: RoamRuntimeDeps): void {
	deps = d;
}

export function roamRunning(): boolean {
	return svc !== null;
}

function ownAddresses(): string[] {
	return Object.values(os.networkInterfaces())
		.flat()
		.filter((i) => i && i.family === "IPv4")
		.map((i) => (i as { address: string }).address);
}

function stopRoam(): void {
	if (watch) clearInterval(watch);
	watch = null;
	svc?.stop();
	svc = null;
	pairing.close();
	pairSession = null;
}

export function startRoam():
	| { ok: true; bind: string; port: number }
	| { ok: false; reason: string; detail?: string } {
	if (!deps) return { ok: false, reason: "roam is not wired into this daemon" };
	if (svc) return { ok: true, bind: bindAddr, port: svc.port };
	const env = deps.env ?? process.env;
	const bind = env.EIGHT_ROAM_BIND?.trim() ?? "";
	if (!bind)
		return {
			ok: false,
			reason:
				"this Mac is not set up for your phone network yet. Join it to your WireGuard network, then type /roam on again (setup steps: Roam in docs/specs/DAEMON-PROTOCOL.md)",
			detail: "EIGHT_ROAM_BIND is not set",
		};
	const subnet = env.EIGHT_ROAM_SUBNET?.trim() ?? "";
	if (!subnet)
		return {
			ok: false,
			reason:
				"8gent does not know the range of your phone network yet. Set it, then type /roam on again (setup steps: Roam in docs/specs/DAEMON-PROTOCOL.md)",
			detail: "EIGHT_ROAM_SUBNET is not set",
		};
	try {
		validateRoamBind(bind, subnet);
	} catch (e) {
		return {
			ok: false,
			reason:
				"the address set up for roam is not on your phone network, so it will not listen there",
			detail: (e as Error).message,
		};
	}
	if (!(deps.addresses ?? ownAddresses)().includes(bind)) {
		return {
			ok: false,
			reason:
				"this Mac is not on your phone network right now. Check WireGuard is up, then type /roam on again",
			detail: `${bind} is not an address of this machine`,
		};
	}
	if (!deps.hasToken)
		return {
			ok: false,
			reason: "this daemon has no token set, and roam will not start without one",
		};
	const port = Number(env.EIGHT_ROAM_PORT) || ROAM_DEFAULT_PORT;
	const here = import.meta.dir;
	const devices = new DeviceStore(path.join(dataDirPath(), "roam", "devices.json"));
	pairing = new Pairing();
	try {
		svc = createRoamServer({
			hostname: bind,
			port,
			devices,
			pairing,
			host: deps.host,
			audit: deps.audit,
			assets: {
				html: fs.readFileSync(path.join(here, "roam-page.html"), "utf8"),
				js: fs.readFileSync(path.join(here, "roam-page.js"), "utf8"),
				css: fs.readFileSync(path.join(here, "roam-page.css"), "utf8"),
			},
			onPairRequest: ({ label, source, replaces }) => {
				if (pairSession) {
					deps?.notify(
						pairSession,
						`Roam: "${label}" from ${source} entered the pairing code.${replaces ? ` This would replace the phone already paired as "${label}".` : ""} Type /roam yes to pair it, or /roam no. No answer in 60 seconds means No.`,
					);
				}
			},
		});
	} catch (e) {
		svc = null;
		return {
			ok: false,
			reason: "roam could not start listening. Try /roam on again",
			detail: `could not listen on ${bind}:${port}: ${(e as Error).message}`,
		};
	}
	bindAddr = bind;
	// If the WireGuard address goes away the listener closes; it never falls back to anything.
	const addrs = deps.addresses ?? ownAddresses;
	watch = setInterval(() => {
		if (!addrs().includes(bind)) {
			console.warn(`[gateway] roam: ${bind} is gone, listener closed`);
			stopRoam();
		}
	}, 30_000);
	console.log(`[gateway] roam bind=${bind} port=${svc.port} devices=${devices.list().length}`);
	return { ok: true, bind, port: svc.port };
}

export function stopRoamListener(): void {
	stopRoam();
}

/** /roam <sub>. Only the gateway calls this, and only for a loopback client on the tui channel. */
export function roamSlash(args: string[], ctx: { sessionId: string }): string {
	const sub = (args[0] ?? "status").toLowerCase();
	switch (sub) {
		case "on": {
			const r = startRoam();
			return r.ok
				? `Roam is on: http://${r.bind}:${r.port}/roam (watch only). To add your phone, type /roam pair.`
				: `Roam stays off: ${r.reason}.`;
		}
		case "off":
			stopRoam();
			return "Roam is off. The listener and every phone socket are closed.";
		case "pair": {
			if (!svc) return "Roam is off. Run /roam on first.";
			const w = pairing.open(Date.now());
			pairSession = ctx.sessionId;
			return `Pairing code ${w.code} (5 minutes, 3 tries, one use). On the phone, open http://${bindAddr}:${svc.port}/roam, enter it, then answer here with /roam yes or /roam no.`;
		}
		case "yes":
		case "no": {
			if (!svc) return "Roam is off.";
			const label = svc.approve(sub === "yes");
			pairSession = null;
			if (sub === "no") return "Pairing refused.";
			return label
				? `Paired "${label}" as a viewer.`
				: "Nothing to pair, or the 60 seconds ran out.";
		}
		case "revoke": {
			const label = args.slice(1).join(" ").trim();
			if (!label) return "Usage: /roam revoke <label>";
			if (!svc) {
				const store = new DeviceStore(path.join(dataDirPath(), "roam", "devices.json"));
				return store.revoke(label) ? `Revoked "${label}".` : `No device "${label}".`;
			}
			return svc.revoke(label)
				? `Revoked "${label}". Its sockets are closed.`
				: `No device "${label}".`;
		}
		default: {
			const store = new DeviceStore(path.join(dataDirPath(), "roam", "devices.json"));
			const list = store.list().map((d) => `${d.label} (${d.address})`);
			const phones = list.length ? `Phones paired: ${list.join(", ")}.` : "No phone is paired yet.";
			if (!svc) {
				return `Roam is off. ${phones} To watch a session from your phone, type /roam on.`;
			}
			return `Roam is on at ${bindAddr}:${svc.port}. ${phones} ${list.length ? "To add another phone, type /roam pair. To remove one, type /roam revoke and its name." : "To add your phone, type /roam pair."}`;
		}
	}
}
