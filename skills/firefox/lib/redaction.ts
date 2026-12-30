const SECRET_NAME =
	"passw|passcode|pwd|secret|token|credential|signature|session|authorization|(?:api|access|private)[-_]?key";
const SECRET_PROPERTY = new RegExp(SECRET_NAME, "i");
// The length limits keep the search fast on text that a page builds to slow it down.
const SECRET_PARAMETERS = new RegExp(
	`([?&#;](?:[\\w.-]{0,40}(?:${SECRET_NAME})[\\w.-]{0,40}|auth|code|jwt|key|otp|sig)=)[^&#\\s"'<>]+`,
	"gi",
);
const MEDIA_TYPE = "(?:[\\w.+-]{1,60}/[\\w.+-]{1,60})?";
const DATA_URL = new RegExp(`^\\s*data:(${MEDIA_TYPE})`, "i");
const DATA_URLS_IN_TEXT = new RegExp(`\\bdata:(${MEDIA_TYPE})(?:;[^\\s,"'<>]{0,200})?,[^\\s"'<>]*`, "gi");
const URL_CREDENTIALS = /:\/\/[^\s/?#"'<>]*@/g;

const MAX_TEXT_LENGTH = 2_000;

export const REDACTED = "(redacted)";

export function isSecretProperty(name: string) {
	return SECRET_PROPERTY.test(name) || /^(?:auth|cookie|set-cookie|jwt|otp|csrf|bearer)$/i.test(name);
}

/** Removes user names, passwords, secret parameters and the content of data: URLs from all URLs in a text. */
export function redactUrls(text: string) {
	return text
		.replace(DATA_URLS_IN_TEXT, `data:$1,${REDACTED}`)
		.replace(URL_CREDENTIALS, `://${REDACTED}@`)
		.replace(SECRET_PARAMETERS, `$1${REDACTED}`);
}

/** Use this if the whole value is a URL, because the content of a data: URL can include spaces and quotes. */
export function redactUrl(url: string) {
	const dataUrl = DATA_URL.exec(url);
	return dataUrl ? `data:${dataUrl[1]},${REDACTED}` : redactUrls(url);
}

export function truncate(text: string, maxLength = MAX_TEXT_LENGTH) {
	return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

export function cleanText(text: string, maxLength?: number) {
	return truncate(redactUrls(text), maxLength);
}

export function cleanUrl(url: string) {
	return truncate(redactUrl(url));
}
