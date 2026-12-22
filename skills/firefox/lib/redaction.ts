const SECRET_NAME =
	"passw|passcode|pwd|secret|token|credential|signature|session|authorization|(?:api|access|private)[-_]?key";
const SECRET_PROPERTY = new RegExp(SECRET_NAME, "i");
// The length limits keep the search fast on text that a page builds to slow it down.
const SECRET_PARAMETERS = new RegExp(
	`([?&#;](?:[\\w.-]{0,40}(?:${SECRET_NAME})[\\w.-]{0,40}|auth|code|jwt|key|otp|sig)=)[^&#\\s"'<>]+`,
	"gi",
);
const URL_CREDENTIALS = /:\/\/[^\s/?#"'<>]*@/g;

export const REDACTED = "(redacted)";

export function isSecretProperty(name: string) {
	return SECRET_PROPERTY.test(name);
}

/** Removes user names, passwords and secret parameters from a URL, or from all URLs in a text. */
export function redactUrls(text: string) {
	return text.replace(URL_CREDENTIALS, `://${REDACTED}@`).replace(SECRET_PARAMETERS, `$1${REDACTED}`);
}
