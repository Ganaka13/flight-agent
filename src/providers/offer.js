// 供应商统一接口：
//   name
//   findCheapestDates(profile)            -> [{ departDate, returnDate, price, currency }] | null(不支持)
//   searchRoundTrips(profile, {departDate, returnDate}) -> [Offer]
//   searchConnections(profile, {date})    -> [Offer]   (PEK -> YNT 单程)
//
// Offer = {
//   id, carrier, carrierName,
//   price: { amount, currency },
//   outbound: Itinerary, inbound?: Itinerary,
//   bookingUrl?
// }
// Itinerary = { segments: Segment[], departAt, arriveAt, durationMinutes, stops }
// Segment   = { carrier, carrierName, flightNumber, from, to, fromTerminal?, toTerminal?, depart, arrive, durationMinutes }

const itin = (segments, { durationMinutes: total } = {}) => {
  const first = segments[0];
  const last = segments[segments.length - 1];
  const durationMinutes =
    total ??
    (first && last
      ? Math.round((new Date(`${last.arrive}:00Z`) - new Date(`${first.depart}:00Z`)) / 60000)
      : null);
  return {
    segments,
    departAt: first?.depart ?? null,
    arriveAt: last?.arrive ?? null,
    durationMinutes,
    stops: Math.max(0, segments.length - 1),
  };
};

export { itin as buildItinerary };
