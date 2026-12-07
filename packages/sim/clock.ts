export function clock(start: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) && !/(Z|[+-]\d\d:\d\d)$/.test(start)) {
    throw new Error("Calendar start needs a date or an explicit UTC offset");
  }
  let time = Date.parse(start);
  if (!Number.isFinite(time)) throw new Error("Invalid calendar start");
  return {
    now: () => new Date(time),
    advance(to: number) {
      if (!Number.isSafeInteger(to) || !Number.isFinite(new Date(to).getTime()) || to < time) {
        throw new RangeError("Invalid virtual time");
      }
      time = to;
    },
  };
}
