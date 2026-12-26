/**
 * The credential-file ACL check must recognise a loose ACL.
 *
 * The whole point is the trap: a read-only attribute blocks *writing*, and a
 * credential file that every local account can read is a credential file that
 * every local process can take. The check reads the ACL, so these are about
 * what the check has to be able to tell apart.
 */
import { describe, expect, it } from "bun:test";
import { userInfo } from "node:os";

import { currentOwner, isOwnerOnly, parseAcl, readableBy } from "./check-credential-acls.mjs";

const OWNER_ONLY = `
C:\\Users\\user\\.git-credentials.8gi DESKTOP-EXAMPLE\\user:(F)

Successfully processed 1 files; Failed processing 0 files
`;

const EVERYONE_READS = `
C:\\Users\\user\\.git-credentials.8gi BUILTIN\\BUILTIN:(R)

Successfully processed 1 files; Failed processing 0 files
`;

const INHERITED_FROM_USERS = `
C:\\Users\\user\\.git-credentials.8gi DESKTOP-EXAMPLE\\user:(F)
                                       S-1-5-21-1865608650-3719592658-313187528-2813673908:(I)(RX,W)
                                       NT AUTHORITY\\SYSTEM:(I)(F)
                                       BUILTIN\\Administrators:(I)(F)

Successfully processed 1 files; Failed processing 0 files
`;

const OWNER = "DESKTOP-EXAMPLE\\user";

describe("the owner", () => {
	it("is this machine's user when the environment does not name one", () => {
		expect(currentOwner({})).toBe(userInfo().username);
	});
});

describe("reading an icacls listing", () => {
	it("reads the identities and their rights", () => {
		const entries = parseAcl(OWNER_ONLY);
		expect(entries).toHaveLength(1);
		expect(entries[0].identity).toBe(OWNER);
		expect(entries[0].rights).toBe("F");
	});

	it("ignores the trailer line", () => {
		expect(parseAcl(OWNER_ONLY).every((e) => !/Successfully/.test(e.identity))).toBe(true);
	});

	it("reads the rights out of the LAST group, not the flags", () => {
		// An inherited entry reads (I)(RX,W): the flags come first. Reading
		// the first group as the rights would say an inherited entry grants
		// nothing, and the check would pass on a file the Users group can
		// write.
		const entries = parseAcl(INHERITED_FROM_USERS);
		const users = entries.find((e) => e.identity.startsWith("S-1-5-21"));
		expect(users.rights).toBe("RX,W");
		expect(users.inherited).toBe(true);
	});

	it("sees an inherited entry as inherited", () => {
		const entries = parseAcl(INHERITED_FROM_USERS);
		expect(entries).toHaveLength(4);
		expect(entries.filter((e) => e.inherited)).toHaveLength(3);
	});
});

describe("is the ACL owner-only?", () => {
	it("accepts a single owner entry", () => {
		expect(isOwnerOnly(parseAcl(OWNER_ONLY), OWNER)).toBe(true);
	});

	it("rejects an entry for everyone", () => {
		expect(isOwnerOnly(parseAcl(EVERYONE_READS), OWNER)).toBe(false);
	});

	it("rejects a file that inherits read access for other users", () => {
		// This is the shape a Windows home folder hands down: the owner has
		// full control and the local Users group gets read and write.
		expect(isOwnerOnly(parseAcl(INHERITED_FROM_USERS), OWNER)).toBe(false);
	});

	it("allows SYSTEM and Administrators", () => {
		// They administer the machine, and a credential file they cannot
		// read is a file the owner cannot rotate.
		const entries = parseAcl(INHERITED_FROM_USERS).filter((e) => !e.identity.startsWith("S-1-5-21"));
		expect(isOwnerOnly(entries, OWNER)).toBe(true);
	});

	it("rejects an owner entry that cannot write", () => {
		// Read-only for the owner would stop the file being rotated.
		const entries = parseAcl("C:\\x DESKTOP-EXAMPLE\\user:(R)\n");
		expect(isOwnerOnly(entries, OWNER)).toBe(false);
	});

	it("rejects an empty ACL", () => {
		expect(isOwnerOnly([], OWNER)).toBe(false);
	});
});

describe("who can read it?", () => {
	it("names the identities that can read", () => {
		const entries = parseAcl(INHERITED_FROM_USERS);
		expect(readableBy(entries)).toContain(OWNER);
		expect(readableBy(entries).length).toBe(4);
	});
});
