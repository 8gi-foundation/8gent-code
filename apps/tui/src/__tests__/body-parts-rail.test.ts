import { describe, expect, test } from "bun:test";
import { type BodyPartsState, bodyPartsShowable } from "../hooks/useBodyParts";

const off: BodyPartsState = { hands: "disabled", eyes: "disabled", handeyes: "disabled" };

describe("BODY rail section visibility", () => {
	test("hidden when no body part is available (no cliclick, no AX bridge)", () => {
		expect(bodyPartsShowable(off)).toBe(false);
	});

	test("shown when hands are available", () => {
		expect(bodyPartsShowable({ ...off, hands: "idle" })).toBe(true);
	});

	test("shown when eyes are available", () => {
		expect(bodyPartsShowable({ ...off, eyes: "idle" })).toBe(true);
	});

	test("shown while a part is in flight", () => {
		expect(bodyPartsShowable({ ...off, hands: "inFlight" })).toBe(true);
	});
});
