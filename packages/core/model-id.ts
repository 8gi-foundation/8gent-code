import { createHash, randomBytes } from "node:crypto";

/**
 * Ids a model is shown and must send back (a helper, a background task, a
 * terminal session, a saved file).
 *
 * The personal-data gate (`permissions/pii-anonymizer.ts`) masks card, phone,
 * IBAN and national-id shapes before a request leaves the machine. A timestamp
 * is 13 digits, which is a card number's shape, and a random hex id can end in
 * enough digits to look like a phone number. A masked id comes back broken.
 *
 * So the body here alternates one letter a-f with one digit: no two digits and
 * no two letters ever touch, which none of those shapes (nor a person's name)
 * matches on its own. Words beside an id can still pull it into a wider match,
 * such as a street address or a bank number, so hand an id to a model on its
 * own line or field, not inside a sentence. The gate itself knows nothing
 * about these ids. The body is still plain hex, so older hex checks accept it,
 * and nothing here reads an id: ids made by earlier versions work as before.
 *
 * Do not add a counter or a timestamp after the body.
 */
function body(bytes: Uint8Array, length: number): string {
	let out = "";
	for (let i = 0; i < length; i++) out += i % 2 === 0 ? "abcdef"[bytes[i] % 6] : bytes[i] % 10;
	return out;
}

/** A fresh random id, `prefix` first. 16 characters are about 47 bits. */
export function newModelId(prefix = "", length = 16): string {
	return prefix + body(randomBytes(length), length);
}

/** The id of `content`: the same content always gives the same id. At most 32 characters. */
export function contentModelId(content: string, length = 12): string {
	return body(createHash("sha256").update(content, "utf8").digest(), length);
}
