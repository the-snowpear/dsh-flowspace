// QuickJS supplies ECMAScript built-ins. Keep the wire encoding independent of Node and browser APIs.
function base64(text) {
  const bytes = encodeURIComponent(text).replace(/%([\dA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let encoded = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const block = (bytes.charCodeAt(i) << 16) | (bytes.charCodeAt(i + 1) << 8) | bytes.charCodeAt(i + 2);
    encoded += alphabet[(block >>> 18) & 63] + alphabet[(block >>> 12) & 63] +
      (i + 1 < bytes.length ? alphabet[(block >>> 6) & 63] : "=") + (i + 2 < bytes.length ? alphabet[block & 63] : "=");
  }
  return encoded;
}

function header(value = "") {
  const unfolded = value.replace(/\r\n[ \t]+/g, " ").trim();
  if (/[\x00-\x1f\x7f]/.test(unfolded)) throw new Error("Invalid mail header");
  return unfolded;
}

function address(value) {
  const text = header(value);
  const mailbox = /^(?:[^<>,]*|"[^"<>]*")\s*<([^<>]+)>$/.exec(text)?.[1] ?? text;
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(mailbox)) throw new Error("Expected a single email address");
  return mailbox;
}

function subject(value) {
  const text = header(value);
  if (/^[\x20-\x7e]+$/.test(text)) {
    // Keep existing encoded words intact when Gmail supplies an already encoded Subject.
    if (text.length <= 980) return text;
    const words = text.split(" ");
    if (words.every(word => word.length <= 980)) return words.join("\r\n ");
  }
  // Eleven Unicode scalars fit in one RFC 2047 encoded word even at four UTF-8 bytes each.
  const chunks = text.match(/.{1,11}/gu) ?? [];
  return chunks.map(chunk => `=?UTF-8?B?${base64(chunk)}?=`).join("\r\n ");
}

export function replyMessage(sender, headers, body) {
  const parentId = header(headers["message-id"]);
  const messageId = /^<[^<>\s@]+@[^<>\s@]+>$/;
  if (!messageId.test(parentId)) throw new Error("The original message has no valid Message-ID");
  const references = header(headers.references).split(/\s+/).filter(id => messageId.test(id));
  const body64 = base64(body.replace(/\r\n|\r|\n/g, "\r\n")).match(/.{1,76}/g) ?? [];
  const mime = [
    "From: " + address(sender), "To: " + address(headers["reply-to"] || headers.from),
    "Date: " + new Date().toUTCString().replace("GMT", "+0000"), "Subject: " + subject(headers.subject),
    "In-Reply-To: " + parentId, "References: " + [...new Set([...references, parentId])].join("\r\n "),
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", ...body64, "",
  ].join("\r\n");
  return base64(mime).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
