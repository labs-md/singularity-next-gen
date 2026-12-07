// SplitMix64 with a separate initial state for each named stream.
export function random(seed: number, domain: string, name = "") {
  if (!Number.isSafeInteger(seed)) throw new RangeError("Expected an integer seed");
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify([seed, domain, name])).digest();
  let state = digest.readBigUInt64LE();
  function next() {
    state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n);
    let z = BigInt.asUintN(64, (state ^ (state >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  }
  return { next, draw: () => Number(next() >> 11n) / 2 ** 53 };
}
