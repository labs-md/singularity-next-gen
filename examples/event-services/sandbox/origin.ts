export function publicOrigin(value = Bun.env.SNG_SANDBOX_ORIGIN) {
  if (!value) return;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value)
    throw new Error("Use an HTTPS origin without a path for SNG_SANDBOX_ORIGIN.");
  return url.origin;
}
