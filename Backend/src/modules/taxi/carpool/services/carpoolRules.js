import { ApiError } from '../../../../utils/ApiError.js';

/// Pure carpool rules: money, matching, CO2 and input checks. No models, so
/// test/carpool.test.js runs without a database.

const fail = (message) => { throw new ApiError(400, message); };

export const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

/// The platform's cut of one seat. A flat cut never exceeds the seat price.
export const commissionPerSeat = (price, { type = 'percent', value = 0 } = {}) => {
  const seat = Math.max(0, Number(price) || 0);
  const v = Math.max(0, Number(value) || 0);
  const cut = type === 'flat' ? v : (seat * v) / 100;
  return roundMoney(Math.min(seat, cut));
};

/// What a booking moves: the rider pays `amount`, the platform keeps
/// `commission`, the host is paid `hostPayout`.
export const bookingMoney = ({ pricePerSeat, seats = 1, commissionPerSeat: cut = 0 }) => {
  const amount = roundMoney((Number(pricePerSeat) || 0) * seats);
  const commission = roundMoney(Math.min(amount, (Number(cut) || 0) * seats));
  return { amount, commission, hostPayout: roundMoney(amount - commission) };
};

export const haversineKm = (a, b) => {
  if (!a || !b || a.lat == null || b.lat == null || a.lng == null || b.lng == null) return null;
  const rad = (d) => (Number(d) * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
};

/// How well a route fits where the rider starts and ends, 50-99%. Each km
/// the rider would have to travel to the pickup or from the drop costs 3%.
/// Null when the rider gave no points to compare.
export const matchPercent = ({ from, to }, route) => {
  const toPickup = haversineKm(from, route?.origin);
  const fromDrop = haversineKm(to, route?.destination);
  if (toPickup === null && fromDrop === null) return null;
  const detourKm = (toPickup ?? 0) + (fromDrop ?? 0);
  return Math.max(50, Math.min(99, Math.round(99 - detourKm * 3)));
};

/// Straight-line km x 1.3 (roads are not straight), as the outstation quote
/// falls back to when no route service answers.
export const estimateDistanceKm = (origin, destination) => {
  const km = haversineKm(origin, destination);
  return km === null ? 0 : Math.round(km * 1.3 * 10) / 10;
};

export const co2SavedKg = (distanceKm, kgPerKm) => roundMoney((Number(distanceKm) || 0) * (Number(kgPerKm) || 0));

const text = (value, max) => String(value ?? '')
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001F\u007F<>]/g, '')
  .trim()
  .slice(0, max);

const place = (raw, label) => {
  if (!raw || typeof raw !== 'object') fail(`${label} is required`);
  const name = text(raw.name ?? raw.address, 200);
  if (!name) fail(`${label} is required`);
  const lat = raw.lat === undefined || raw.lat === null || raw.lat === '' ? null : Number(raw.lat);
  const lng = raw.lng === undefined || raw.lng === null || raw.lng === '' ? null : Number(raw.lng);
  if ((lat !== null && (!Number.isFinite(lat) || Math.abs(lat) > 90)) || (lng !== null && (!Number.isFinite(lng) || Math.abs(lng) > 180))) {
    fail(`${label} location is not valid`);
  }
  return { name, city: text(raw.city, 80), lat, lng };
};

/// Validates a host's new route.
export const normalizeRouteInput = (body = {}, config = {}, now = new Date()) => {
  const origin = place(body.origin, 'Origin');
  const destination = place(body.destination, 'Destination');
  if (origin.name.toLowerCase() === destination.name.toLowerCase()) fail('Origin and destination cannot be the same');

  const departureAt = new Date(body.departureAt);
  if (Number.isNaN(departureAt.getTime())) fail('Choose the departure date and time');
  if (departureAt.getTime() < now.getTime() + 10 * 60 * 1000) fail('Departure must be at least 10 minutes from now');
  if (departureAt.getTime() > now.getTime() + 30 * 24 * 60 * 60 * 1000) fail('Departure must be within 30 days');

  const maxSeats = Number(config.maxSeats) || 4;
  const seats = Number(body.seats);
  if (!Number.isInteger(seats) || seats < 1 || seats > maxSeats) fail(`Seats must be between 1 and ${maxSeats}`);

  const min = Number(config.minPricePerSeat) || 1;
  const max = Number(config.maxPricePerSeat) || 2000;
  const price = Math.round(Number(body.pricePerSeat));
  if (!Number.isFinite(price) || price < min || price > max) fail(`Fuel share per seat must be between ₹${min} and ₹${max}`);

  return {
    origin,
    destination,
    departureAt,
    seats,
    pricePerSeat: price,
    notes: text(body.notes, 300),
    distanceKm: estimateDistanceKm(origin, destination),
  };
};

const VEHICLE_NUMBER = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{1,4}$/;

/// Validates a rider's request to host.
export const normalizeHostInput = (body = {}) => {
  const v = body.vehicle || {};
  const kind = String(v.kind || 'car').toLowerCase();
  if (!['car', 'bike'].includes(kind)) fail('Vehicle must be a car or a bike');
  const number = String(v.number || '').replace(/[\s-]+/g, '').toUpperCase();
  if (!VEHICLE_NUMBER.test(number)) fail('Enter a valid vehicle number, e.g. HR26DQ4412');
  const model = text(v.model, 60);
  if (!model) fail('Enter the vehicle model');
  const license = String(body.licenseNumber || '').replace(/[\s-]+/g, '').toUpperCase();
  if (license.length < 8 || license.length > 20) fail('Enter your driving licence number');
  return {
    vehicle: { kind, model, color: text(v.color, 30), number },
    licenseNumber: license,
  };
};

/// Whether a rider cancelling now gets their money back.
export const refundOnRiderCancel = ({ departureAt, freeCancelMinutes = 60, now = new Date() }) =>
  new Date(departureAt).getTime() - now.getTime() >= (Number(freeCancelMinutes) || 0) * 60 * 1000;

export const sanitizeMessage = (value) => text(value, 500);
