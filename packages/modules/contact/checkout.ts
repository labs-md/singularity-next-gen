interface LinkedRequest { party: string; url?: string }

function checkoutAddress(token: string) {
  const address = /^https?:\/\//i.test(token) ? token : "https://" + token;
  try {
    const url = new URL(address);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const path = url.pathname.replace(/%([\da-f]{2})/gi, (encoded, hex: string) => {
      const char = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9._~-]/.test(char) ? char : encoded.toUpperCase();
    }).replace(/\/+$/, "");
    return { address: JSON.stringify([host, url.port, path]), id: path.split("/").pop() };
  } catch {
    return undefined;
  }
}

export function mentionsForeignCheckout(text: string, customer: string, requests: Iterable<LinkedRequest>) {
  // URL parsing drops tabs and line breaks, so a link split inside its id still opens the page: check both forms.
  const linked = [...requests];
  return mentions(text, customer, linked) || mentions(text.replace(/[\t\r\n]/g, ""), customer, linked);
}

function mentions(text: string, customer: string, requests: Iterable<LinkedRequest>) {
  const visible = text.replace(/[\u200b-\u200d\u2060\u00ad\ufeff]/g, "");
  const tokens = visible.match(/(?:https?:\/\/|(?:[\w-]+\.)+[\w-]+)[^\s<>"'()[\]]*/gi) ?? [];
  const addresses = new Set(tokens.map(token => checkoutAddress(token.replace(/[.,;!?]+$/, ""))?.address));
  // Keep punctuation inside ids, while allowing sentence punctuation after a complete id.
  const ids = new Set(visible.match(/[A-Za-z0-9_-]+(?:[.~][A-Za-z0-9_-]+)*/g));
  for (const request of requests) {
    if (!request.url || request.party === customer) continue;
    const link = checkoutAddress(request.url);
    if (link && (addresses.has(link.address) || (link.id && ids.has(link.id)))) return true;
  }
  return false;
}
