// Amadeus Self-Service 适配器（官方 API，免费额度足够每日摘要）
// 文档：https://developers.amadeus.com/self-service/category/flights
import { buildItinerary } from './offer.js';
import { skyscannerUrl } from './mock.js';

const sec = (at) => (at ? String(at).slice(0, 16) : null);

function parseDuration(d) {
  const m = String(d || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/);
  if (!m) return null;
  return (+(m[1] || 0)) * 1440 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
}

export function createAmadeusProvider(cfg, { debug = false, onRequest = () => {} } = {}) {
  let cached = { token: null, expiresAt: 0 };

  async function accessToken() {
    if (cached.token && Date.now() < cached.expiresAt) return cached.token;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
    });
    const res = await fetch(`${cfg.host}/v1/security/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) throw new Error(`Amadeus token ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = await res.json();
    cached = { token: json.access_token, expiresAt: Date.now() + Math.max(60, json.expires_in - 60) * 1000 };
    return cached.token;
  }

  async function get(path, params) {
    const token = await accessToken();
    const url = new URL(`${cfg.host}${path}`);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    onRequest(res.status);
    const text = await res.text();
    if (!res.ok) throw new Error(`Amadeus ${res.status} ${path}: ${text.slice(0, 400)}`);
    const json = JSON.parse(text);
    if (debug) console.error('[amadeus]', path, JSON.stringify(json).slice(0, 1200));
    return json;
  }

  function normalizeOffer(raw, profile) {
    const carriers = {};
    const itineraries = (raw.itineraries || []).map((it) =>
      buildItinerary(
        (it.segments || []).map((s) => {
          carriers[s.carrierCode] ||= s.carrierCode;
          return {
            carrier: s.carrierCode,
            carrierName: s.carrierCode,
            flightNumber: `${s.carrierCode}${s.number}`,
            from: s.departure?.iataCode,
            to: s.arrival?.iataCode,
            fromTerminal: s.departure?.terminal,
            toTerminal: s.arrival?.terminal,
            depart: sec(s.departure?.at),
            arrive: sec(s.arrival?.at),
            durationMinutes: parseDuration(s.duration),
          };
        }),
        { durationMinutes: parseDuration(it.duration) },
      ),
    );
    const price = raw.price || {};
    const amount = Number(price.grandTotal ?? price.total ?? 0);
    const currency = price.currency || profile.currency;
    const outbound = itineraries[0];
    const rawId = `${outbound?.departAt}-${outbound?.segments?.map((s) => s.flightNumber).join('+')}`;
    return {
      id: rawId,
      carrier: outbound?.segments?.[0]?.carrier,
      carrierName: outbound?.segments?.[0]?.carrierName,
      price: { amount, currency },
      outbound,
      inbound: itineraries[1],
      bookingUrl: skyscannerUrl(
        profile.origin,
        profile.destination,
        outbound?.departAt?.slice(0, 10),
        itineraries[1]?.departAt?.slice(0, 10),
      ),
    };
  }

  async function offers(params, profile) {
    const json = await get('/v2/shopping/flight-offers', { ...params, max: params.max ?? 20 });
    const dict = json.dictionaries?.carriers || {};
    const list = (json.data || []).map((raw) => normalizeOffer(raw, profile));
    for (const o of list) {
      for (const it of [o.outbound, o.inbound]) {
        for (const s of it?.segments || []) s.carrierName = dict[s.carrier] || s.carrierName;
      }
    }
    return list;
  }

  return {
    name: 'amadeus',

    async findCheapestDates(profile) {
      const json = await get('/v1/shopping/flight-dates', {
        origin: profile.origin,
        destination: profile.destination,
        departureDate: `${profile.windowStart}--${profile.windowEnd}`,
        oneWay: false,
        duration: `${Math.max(1, profile.tripDays - profile.tripTolerance)},${profile.tripDays + profile.tripTolerance}`,
        nonStop: profile.directOnly ? 'true' : 'false',
        adults: profile.adults,
        currencyCode: profile.currency,
        viewBy: 'DATE',
      });
      return (json.data || [])
        .map((d) => ({
          departDate: d.departureDate,
          returnDate: d.returnDate,
          price: Number(d.price?.total ?? 0),
          currency: d.price?.currency || profile.currency,
        }))
        .filter((d) => d.departDate && d.price > 0);
    },

    async searchRoundTrips(profile, { departDate, returnDate }) {
      return offers(
        {
          originLocationCode: profile.origin,
          destinationLocationCode: profile.destination,
          departureDate: departDate,
          returnDate,
          adults: profile.adults,
          currencyCode: profile.currency,
          travelClass: profile.cabin,
          nonStop: profile.directOnly ? 'true' : 'false',
        },
        profile,
      );
    },

    async searchConnections(profile, { date }) {
      return offers(
        {
          originLocationCode: profile.destination,
          destinationLocationCode: profile.final,
          departureDate: date,
          adults: profile.adults,
          currencyCode: profile.currency,
          travelClass: 'ECONOMY',
          max: 20,
        },
        { ...profile, origin: profile.destination, destination: profile.final },
      );
    },
  };
}
