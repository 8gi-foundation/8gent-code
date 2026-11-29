/**
 * Egress-off benchmark mode.
 *
 * A benchmark runner scrubs and disqualifies attempts that fetch answers online - that
 * cost oh-my-pi 62 passes. Here the attempt never happens: with the mode on, the fetch
 * implementation is never called at all.
 *
 * The control is the point: with the mode ON the request must be refused BEFORE any
 * network call, and with it OFF the same request must go through.
 */

import { describe, expect, test } from "bun:test";
import {
	BlockedDestinationError,
	EGRESS_MODE_ENV,
	egressMode,
	guardedFetch,
	searchEndpointFetch,
} from "../net-guard";

describe("egress mode", () => {
	test("the default is allow", () => {
		expect(egressMode({ NODE_ENV: "test" })).toBe("allow");
		expect(egressMode({ NODE_ENV: "test", [EGRESS_MODE_ENV]: "allow" })).toBe("allow");
		expect(egressMode({ NODE_ENV: "test", [EGRESS_MODE_ENV]: "nonsense" })).toBe("allow");
	});

	test("deny is recognised, whatever the case or spacing", () => {
		expect(egressMode({ NODE_ENV: "test", [EGRESS_MODE_ENV]: "deny" })).toBe("deny");
		expect(egressMode({ NODE_ENV: "test", [EGRESS_MODE_ENV]: " DENY " })).toBe("deny");
	});

	test("with egress denied, the fetch is never attempted", async () => {
		let called = 0;
		const fetchImpl = async () => {
			called++;
			return new Response("ok");
		};
		await expect(
			guardedFetch("https://example.com/x", {}, { egressMode: "deny", fetchImpl }),
		).rejects.toBeInstanceOf(BlockedDestinationError);
		expect(called).toBe(0);
	});

	test("with egress allowed, the same request goes through", async () => {
		let called = 0;
		const fetchImpl = async () => {
			called++;
			return new Response("ok");
		};
		await guardedFetch(
			"https://example.com/x",
			{},
			{
				egressMode: "allow",
				fetchImpl,
				resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			},
		);
		expect(called).toBe(1);
	});

	test("the search endpoint is refused too", async () => {
		let called = 0;
		const fetchImpl = async () => {
			called++;
			return new Response("{}");
		};
		await expect(
			searchEndpointFetch("https://example.com/search", "https://example.com", {
				egressMode: "deny",
				fetchImpl,
			}),
		).rejects.toBeInstanceOf(BlockedDestinationError);
		expect(called).toBe(0);
	});
});
