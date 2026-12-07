// Proof is a reference to a file kept elsewhere, never the file itself: short, printable, and not inline data.
export function isPointer(value: string) {
  return value.length <= 2048 && /^[A-Za-z0-9][\x21-\x7e]*$/.test(value) && !/^data:/i.test(value);
}
