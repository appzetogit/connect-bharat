import mongoose from 'mongoose';
import { ApiError } from '../../../../utils/ApiError.js';
import { nextSequence } from '../../logistics/models/LogisticsCounter.js';
import { sendPushNotificationToEntities } from '../../services/pushNotificationService.js';
import { User } from '../../user/models/User.js';
import { UserWallet } from '../../user/models/UserWallet.js';
import {
  BOOKING_STATUS,
  CarpoolBooking,
  CarpoolConfig,
  CarpoolHost,
  CarpoolMessage,
  CarpoolRoute,
} from '../models/CarpoolModels.js';
import {
  bookingMoney,
  co2SavedKg,
  commissionPerSeat,
  matchPercent,
  normalizeHostInput,
  normalizeRouteInput,
  refundOnRiderCancel,
  roundMoney,
  sanitizeMessage,
} from './carpoolRules.js';

const ROUTE_NUMBER_BASE = 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
const STUCK_AFTER_MS = 2 * 60 * 1000;
/// An open route this long past departure with no completion is closed:
/// confirmed seats are refunded (the host never marked the trip done).
const AUTO_CLOSE_AFTER_MS = 24 * 60 * 60 * 1000;

const { PENDING, CONFIRMED, FAILED, REFUNDING, REFUNDED, PAYING, COMPLETED } = BOOKING_STATUS;
const LIVE = [PENDING, CONFIRMED];

const fail = (status, message) => { throw new ApiError(status, message); };
const assertId = (value, label) => {
  if (!mongoose.isValidObjectId(value)) fail(400, `${label} is not valid`);
};
const activeKeyFor = (routeId, riderUserId) => `${routeId}:${riderUserId}`;

// --- config --------------------------------------------------------------------

export const getConfig = async () => {
  const doc = await CarpoolConfig.findOneAndUpdate(
    { key: 'default' },
    { $setOnInsert: { key: 'default' } },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return doc;
};

const configView = (c) => ({
  enabled: c.enabled,
  commissionType: c.commissionType,
  commissionValue: c.commissionValue,
  maxSeats: c.maxSeats,
  minPricePerSeat: c.minPricePerSeat,
  maxPricePerSeat: c.maxPricePerSeat,
  freeCancelMinutes: c.freeCancelMinutes,
  co2KgPerKm: c.co2KgPerKm,
});

// --- wallet ----------------------------------------------------------------------

const ensureWallet = (userId) => UserWallet.updateOne(
  { userId },
  { $setOnInsert: { userId, balance: 0, refundWallet: 0, transactions: [] } },
  { upsert: true },
);

/// Debits the rider once per reference key. Returns false when the balance
/// is short (nothing is written).
const debitWallet = async ({ userId, amount, title, referenceKey }) => {
  await ensureWallet(userId);
  const result = await UserWallet.updateOne(
    { userId, balance: { $gte: amount }, 'transactions.referenceKey': { $ne: referenceKey } },
    {
      $inc: { balance: -amount },
      $push: { transactions: { $each: [{ kind: 'debit', amount, title, provider: 'wallet', referenceKey }], $slice: -50 } },
    },
  );
  if (result.modifiedCount) return true;
  // Already debited under this key (a retry) counts as paid.
  return Boolean(await UserWallet.exists({ userId, 'transactions.referenceKey': referenceKey }));
};

/// Credits once per reference key.
const creditWallet = async ({ userId, amount, title, referenceKey }) => {
  if (!(amount > 0)) return;
  await ensureWallet(userId);
  await UserWallet.updateOne(
    { userId, 'transactions.referenceKey': { $ne: referenceKey } },
    {
      $inc: { balance: amount },
      $push: { transactions: { $each: [{ kind: 'credit', amount, title, provider: 'wallet', referenceKey }], $slice: -50 } },
    },
  );
};

const walletBalance = async (userId) => Number((await UserWallet.findOne({ userId }).select('balance').lean())?.balance || 0);

// --- people ------------------------------------------------------------------------

const firstNameAndInitial = (name) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Member';
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

const loadUsers = async (ids) => {
  const unique = [...new Set(ids.map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!unique.length) return new Map();
  const rows = await User.find({ _id: { $in: unique } }).select('name phone profileImage rating ratingCount').lean();
  return new Map(rows.map((u) => [String(u._id), u]));
};

const loadHosts = async (ids) => {
  const unique = [...new Set(ids.map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!unique.length) return new Map();
  const rows = await CarpoolHost.find({ userId: { $in: unique } }).select('userId badge status').lean();
  return new Map(rows.map((h) => [String(h.userId), h]));
};

const push = (userIds, title, body, data = {}) => {
  const ids = userIds.map(String).filter(Boolean);
  if (!ids.length) return;
  sendPushNotificationToEntities({ userIds: ids, title, body, data: { type: 'carpool', ...data } })
    .catch((error) => console.error('[carpool] push failed', error?.message || error));
};

// --- host --------------------------------------------------------------------------

const hostView = (host) => (host ? {
  status: host.status,
  reason: host.reason,
  badge: host.badge,
  vehicle: host.vehicle,
  licenseNumber: host.licenseNumber,
  reviewedAt: host.reviewedAt,
} : null);

export const getMyCarpool = async ({ userId }) => {
  const [config, host, completed] = await Promise.all([
    getConfig(),
    CarpoolHost.findOne({ userId }).lean(),
    CarpoolBooking.find({ riderUserId: userId, status: COMPLETED }).select('routeId').lean(),
  ]);
  const routes = completed.length
    ? await CarpoolRoute.find({ _id: { $in: completed.map((b) => b.routeId) } }).select('distanceKm').lean()
    : [];
  const km = routes.reduce((sum, r) => sum + (Number(r.distanceKm) || 0), 0);
  return {
    config: configView(config),
    host: hostView(host),
    co2SavedKg: co2SavedKg(km, config.co2KgPerKm),
    walletBalance: await walletBalance(userId),
  };
};

/// Applies to host, or changes the vehicle. Any change goes back to the admin.
export const applyAsHost = async ({ userId, body }) => {
  const fields = normalizeHostInput(body);
  const current = await CarpoolHost.findOne({ userId }).lean();
  if (current?.status === 'suspended') fail(403, 'Hosting is suspended on this account. Contact support.');
  await CarpoolHost.updateOne(
    { userId },
    { $set: { ...fields, status: 'pending', reason: '', reviewedAt: null, reviewedBy: null }, $setOnInsert: { userId } },
    { upsert: true, runValidators: true },
  );
  return getMyCarpool({ userId });
};

// --- routes ------------------------------------------------------------------------

const routeView = (route, { users, hosts, viewerId = null, match = null, myBooking = null }) => {
  const host = users.get(String(route.hostUserId)) || {};
  const hostProfile = hosts.get(String(route.hostUserId)) || {};
  const isHost = viewerId && String(route.hostUserId) === String(viewerId);
  return {
    id: String(route._id),
    routeNumber: route.routeNumber,
    host: {
      name: isHost ? 'You' : firstNameAndInitial(host.name),
      image: host.profileImage || '',
      rating: Number(host.rating || 0),
      ratingCount: Number(host.ratingCount || 0),
      badge: hostProfile.badge || (hostProfile.status === 'approved' ? 'Verified Commuter' : ''),
      // Contact opens once the viewer holds a seat.
      ...(myBooking && myBooking.status === CONFIRMED ? { phone: host.phone || '' } : {}),
    },
    vehicle: route.vehicle,
    origin: route.origin,
    destination: route.destination,
    distanceKm: route.distanceKm,
    departureAt: route.departureAt,
    seatsTotal: route.seatsTotal,
    seatsLeft: route.seatsLeft,
    pricePerSeat: route.pricePerSeat,
    hostFeePerSeat: route.commission?.perSeat || 0,
    hostPayoutPerSeat: roundMoney(route.pricePerSeat - (route.commission?.perSeat || 0)),
    notes: route.notes,
    status: route.status,
    match,
    isMine: Boolean(isHost),
    myBooking: myBooking ? { id: String(myBooking._id), status: myBooking.status, amount: myBooking.amount } : null,
  };
};

const point = (lat, lng) => {
  const la = Number(lat);
  const ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) && (la !== 0 || ln !== 0) ? { lat: la, lng: ln } : null;
};

/// Open routes for a rider: soonest first, or best match first when the
/// rider gave their start and end points.
export const searchRoutes = async ({ userId, query = {} }) => {
  const now = new Date();
  const filter = { status: 'open', departureAt: { $gt: now }, seatsLeft: { $gte: 1 }, hostUserId: { $ne: new mongoose.Types.ObjectId(String(userId)) } };
  if (String(query.carOnly) === 'true') filter['vehicle.kind'] = 'car';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(query.date || '')) ? String(query.date) : '';
  if (day) {
    // IST calendar day.
    const start = new Date(`${day}T00:00:00+05:30`);
    filter.departureAt = { $gt: start < now ? now : start, $lt: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
  }
  const text = String(query.q || '').trim().slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (text) filter.$or = [{ 'origin.name': { $regex: text, $options: 'i' } }, { 'destination.name': { $regex: text, $options: 'i' } }];

  const routes = await CarpoolRoute.find(filter).sort({ departureAt: 1 }).limit(100).lean();
  const from = point(query.fromLat, query.fromLng);
  const to = point(query.toLat, query.toLng);
  const withMatch = routes.map((route) => ({ route, match: from || to ? matchPercent({ from, to }, route) : null }));
  if (from || to) withMatch.sort((a, b) => (b.match ?? 0) - (a.match ?? 0) || new Date(a.route.departureAt) - new Date(b.route.departureAt));

  const page = withMatch.slice(0, 50);
  const [users, hosts, mine] = await Promise.all([
    loadUsers(page.map((r) => r.route.hostUserId)),
    loadHosts(page.map((r) => r.route.hostUserId)),
    CarpoolBooking.find({ riderUserId: userId, routeId: { $in: page.map((r) => r.route._id) }, status: { $in: LIVE } }).lean(),
  ]);
  const mineByRoute = new Map(mine.map((b) => [String(b.routeId), b]));
  return {
    results: page.map(({ route, match }) => routeView(route, { users, hosts, viewerId: userId, match, myBooking: mineByRoute.get(String(route._id)) || null })),
  };
};

const approvedHost = async (userId) => {
  const host = await CarpoolHost.findOne({ userId }).lean();
  if (!host) fail(403, 'Add your vehicle and licence to start offering seats');
  if (host.status === 'pending') fail(403, 'Your host profile is waiting for approval');
  if (host.status !== 'approved') fail(403, host.reason ? `Hosting not approved: ${host.reason}` : 'Your host profile is not approved');
  return host;
};

export const publishRoute = async ({ userId, body }) => {
  const config = await getConfig();
  if (!config.enabled) fail(403, 'Carpool is not available right now');
  const host = await approvedHost(userId);
  const fields = normalizeRouteInput(body, config);

  // One open route per host at a time around the same departure.
  const clash = await CarpoolRoute.exists({
    hostUserId: userId,
    status: 'open',
    departureAt: { $gt: new Date(fields.departureAt.getTime() - 60 * 60 * 1000), $lt: new Date(fields.departureAt.getTime() + 60 * 60 * 1000) },
  });
  if (clash) fail(409, 'You already offered seats within an hour of this time');

  const perSeat = commissionPerSeat(fields.pricePerSeat, { type: config.commissionType, value: config.commissionValue });
  const route = await CarpoolRoute.create({
    hostUserId: userId,
    routeNumber: ROUTE_NUMBER_BASE + await nextSequence('carpool_route'),
    origin: fields.origin,
    destination: fields.destination,
    distanceKm: fields.distanceKm,
    departureAt: fields.departureAt,
    seatsTotal: fields.seats,
    seatsLeft: fields.seats,
    pricePerSeat: fields.pricePerSeat,
    commission: { type: config.commissionType, value: config.commissionValue, perSeat },
    vehicle: host.vehicle,
    notes: fields.notes,
  });
  const [users, hosts] = await Promise.all([loadUsers([userId]), loadHosts([userId])]);
  return routeView(route.toObject(), { users, hosts, viewerId: userId });
};

/// The host's own routes with who booked them.
export const listMyRoutes = async ({ userId }) => {
  const routes = await CarpoolRoute.find({ hostUserId: userId }).sort({ departureAt: -1 }).limit(50).lean();
  const bookings = await CarpoolBooking.find({ routeId: { $in: routes.map((r) => r._id) }, status: { $in: [CONFIRMED, PAYING, COMPLETED] } }).lean();
  const [users, hosts] = await Promise.all([loadUsers([userId, ...bookings.map((b) => b.riderUserId)]), loadHosts([userId])]);
  return {
    results: routes.map((route) => ({
      ...routeView(route, { users, hosts, viewerId: userId }),
      riders: bookings.filter((b) => String(b.routeId) === String(route._id)).map((b) => {
        const rider = users.get(String(b.riderUserId)) || {};
        return { bookingId: String(b._id), name: rider.name || 'Rider', phone: route.status === 'open' ? rider.phone || '' : '', status: b.status, payout: b.hostPayout };
      }),
      earned: roundMoney(bookings.filter((b) => String(b.routeId) === String(route._id) && b.status === COMPLETED).reduce((s, b) => s + b.hostPayout, 0)),
    })),
  };
};

// --- booking ---------------------------------------------------------------------

/// "Lock 1 Seat": takes a seat and pays for it from the wallet.
export const bookSeat = async ({ userId, routeId }) => {
  assertId(routeId, 'routeId');
  const now = new Date();
  const route = await CarpoolRoute.findById(routeId).lean();
  if (!route || route.status !== 'open') fail(404, 'This ride is no longer available');
  if (String(route.hostUserId) === String(userId)) fail(400, 'You cannot book your own ride');
  if (new Date(route.departureAt) <= now) fail(409, 'This ride has already left');

  const money = bookingMoney({ pricePerSeat: route.pricePerSeat, seats: 1, commissionPerSeat: route.commission?.perSeat || 0 });
  if ((await walletBalance(userId)) < money.amount) {
    throw new ApiError(402, `Add ₹${roundMoney(money.amount - (await walletBalance(userId)))} to your wallet to lock this seat`, { needed: money.amount });
  }

  // 1. Take the seat.
  const taken = await CarpoolRoute.findOneAndUpdate(
    { _id: route._id, status: 'open', seatsLeft: { $gte: 1 }, departureAt: { $gt: now } },
    { $inc: { seatsLeft: -1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!taken) fail(409, 'This ride just filled up');

  // 2. Record the booking (the unique activeKey stops a double booking).
  let booking;
  try {
    booking = await CarpoolBooking.create({
      routeId: route._id,
      hostUserId: route.hostUserId,
      riderUserId: userId,
      seats: 1,
      ...money,
      status: PENDING,
      activeKey: activeKeyFor(route._id, userId),
    });
  } catch (error) {
    await CarpoolRoute.updateOne({ _id: route._id }, { $inc: { seatsLeft: 1 } });
    if (error?.code === 11000) fail(409, 'You already have a seat on this ride');
    throw error;
  }

  // 3. Pay.
  const paid = await debitWallet({ userId, amount: money.amount, title: `Carpool seat · ride ${route.routeNumber}`, referenceKey: `carpool_seat_${booking._id}` })
    .catch(() => false);
  if (!paid) {
    await CarpoolBooking.updateOne({ _id: booking._id, status: PENDING }, { $set: { status: FAILED }, $unset: { activeKey: 1 } });
    await CarpoolRoute.updateOne({ _id: route._id }, { $inc: { seatsLeft: 1 } });
    throw new ApiError(402, 'Not enough wallet balance to lock this seat', { needed: money.amount });
  }

  // 4. Confirm.
  await CarpoolBooking.updateOne({ _id: booking._id, status: PENDING }, { $set: { status: CONFIRMED } });
  push([route.hostUserId], 'New co-rider', `A seat was booked on your ride ${route.origin.name} → ${route.destination.name}.`, { routeId: String(route._id) });

  const [users, hosts] = await Promise.all([loadUsers([route.hostUserId]), loadHosts([route.hostUserId])]);
  const fresh = await CarpoolBooking.findById(booking._id).lean();
  return {
    booking: { id: String(fresh._id), status: fresh.status, amount: fresh.amount },
    route: routeView(taken, { users, hosts, viewerId: userId, myBooking: fresh }),
    walletBalance: await walletBalance(userId),
  };
};

export const listMyBookings = async ({ userId }) => {
  const bookings = await CarpoolBooking.find({ riderUserId: userId, status: { $in: [CONFIRMED, REFUNDING, REFUNDED, PAYING, COMPLETED] } })
    .sort({ createdAt: -1 }).limit(50).lean();
  const routes = await CarpoolRoute.find({ _id: { $in: bookings.map((b) => b.routeId) } }).lean();
  const routeById = new Map(routes.map((r) => [String(r._id), r]));
  const [users, hosts] = await Promise.all([loadUsers(routes.map((r) => r.hostUserId)), loadHosts(routes.map((r) => r.hostUserId))]);
  const config = await getConfig();
  return {
    results: bookings.filter((b) => routeById.has(String(b.routeId))).map((b) => {
      const route = routeById.get(String(b.routeId));
      return {
        id: String(b._id),
        status: b.status,
        amount: b.amount,
        refundedAmount: b.refundedAmount,
        cancelledBy: b.cancelledBy,
        createdAt: b.createdAt,
        canCancel: b.status === CONFIRMED && route.status === 'open' && new Date(route.departureAt) > new Date(),
        refundIfCancelled: refundOnRiderCancel({ departureAt: route.departureAt, freeCancelMinutes: config.freeCancelMinutes }),
        route: routeView(route, { users, hosts, viewerId: userId, myBooking: b }),
      };
    }),
  };
};

/// Moves one booking confirmed -> refunding -> refunded, crediting `amount`.
const refundBooking = async (booking, { amount, cancelledBy }) => {
  const claimed = await CarpoolBooking.findOneAndUpdate(
    { _id: booking._id, status: CONFIRMED },
    { $set: { status: REFUNDING, cancelledBy, refundedAmount: roundMoney(amount) }, $unset: { activeKey: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!claimed) return false;
  await finishRefund(claimed);
  return true;
};

const finishRefund = async (booking) => {
  await creditWallet({
    userId: booking.riderUserId,
    amount: roundMoney(booking.refundedAmount),
    title: 'Carpool seat refund',
    referenceKey: `carpool_refund_${booking._id}`,
  });
  await CarpoolBooking.updateOne({ _id: booking._id, status: REFUNDING }, { $set: { status: REFUNDED, settledAt: new Date() } });
};

/// The rider gives up their seat. Refunded in full until `freeCancelMinutes`
/// before departure; after that the seat is released without a refund.
export const cancelBooking = async ({ userId, bookingId }) => {
  assertId(bookingId, 'bookingId');
  const booking = await CarpoolBooking.findOne({ _id: bookingId, riderUserId: userId }).lean();
  if (!booking) fail(404, 'Booking not found');
  if (booking.status !== CONFIRMED) fail(409, 'This booking can no longer be cancelled');
  const route = await CarpoolRoute.findById(booking.routeId).lean();
  if (!route || route.status !== 'open' || new Date(route.departureAt) <= new Date()) fail(409, 'This ride has already left');
  const config = await getConfig();
  const refund = refundOnRiderCancel({ departureAt: route.departureAt, freeCancelMinutes: config.freeCancelMinutes });

  // In time: full refund. Too late: the host held the seat, so the host is
  // paid for it as if the rider had come (the platform keeps its commission).
  const done = refund
    ? await refundBooking(booking, { amount: booking.amount, cancelledBy: 'rider' })
    : await payOutBooking(booking, { cancelledBy: 'rider' });
  if (!done) fail(409, 'This booking changed. Refresh and try again.');
  await CarpoolRoute.updateOne({ _id: route._id, status: 'open' }, { $inc: { seatsLeft: booking.seats } });
  push([route.hostUserId], 'Seat cancelled', `A co-rider cancelled on ${route.origin.name} → ${route.destination.name}.`, { routeId: String(route._id) });
  return { cancelled: true, refunded: refund ? booking.amount : 0, walletBalance: await walletBalance(userId) };
};

/// Cancels a route and refunds every seat in full.
const closeRouteWithRefunds = async (route, { by, reason }) => {
  const updated = await CarpoolRoute.findOneAndUpdate(
    { _id: route._id, status: 'open' },
    { $set: { status: 'cancelled', cancelledReason: reason } },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) return null;
  const bookings = await CarpoolBooking.find({ routeId: route._id, status: CONFIRMED }).lean();
  for (const booking of bookings) {
    await refundBooking(booking, { amount: booking.amount, cancelledBy: by });
  }
  push(bookings.map((b) => b.riderUserId), 'Carpool ride cancelled', `Your ride ${route.origin.name} → ${route.destination.name} was cancelled. The fare is back in your wallet.`, { routeId: String(route._id) });
  return updated;
};

export const cancelMyRoute = async ({ userId, routeId }) => {
  assertId(routeId, 'routeId');
  const route = await CarpoolRoute.findOne({ _id: routeId, hostUserId: userId }).lean();
  if (!route) fail(404, 'Ride not found');
  if (route.status !== 'open') fail(409, 'This ride is already closed');
  const closed = await closeRouteWithRefunds(route, { by: 'host', reason: 'cancelled_by_host' });
  if (!closed) fail(409, 'This ride changed. Refresh and try again.');
  return { cancelled: true };
};

/// Pays one booking out to the host: confirmed -> paying -> completed.
const payOutBooking = async (booking, { cancelledBy = '' } = {}) => {
  const claimed = await CarpoolBooking.findOneAndUpdate(
    { _id: booking._id, status: CONFIRMED },
    { $set: { status: PAYING, ...(cancelledBy ? { cancelledBy } : {}) }, $unset: { activeKey: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!claimed) return false;
  await finishPayout(claimed);
  return true;
};

const finishPayout = async (booking) => {
  await creditWallet({
    userId: booking.hostUserId,
    amount: roundMoney(booking.hostPayout),
    title: 'Carpool seat earning',
    referenceKey: `carpool_payout_${booking._id}`,
  });
  await CarpoolBooking.updateOne({ _id: booking._id, status: PAYING }, { $set: { status: COMPLETED, settledAt: new Date() } });
};

/// The host marks the trip done after departure: each seat's price minus
/// the platform's commission goes to the host's wallet.
const completeRoute = async (route) => {
  const updated = await CarpoolRoute.findOneAndUpdate(
    { _id: route._id, status: 'open' },
    { $set: { status: 'completed', completedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) return null;
  const bookings = await CarpoolBooking.find({ routeId: route._id, status: CONFIRMED }).lean();
  for (const booking of bookings) await payOutBooking(booking);
  return { route: updated, paid: bookings.length, payout: roundMoney(bookings.reduce((s, b) => s + b.hostPayout, 0)) };
};

export const completeMyRoute = async ({ userId, routeId }) => {
  assertId(routeId, 'routeId');
  const route = await CarpoolRoute.findOne({ _id: routeId, hostUserId: userId }).lean();
  if (!route) fail(404, 'Ride not found');
  if (route.status !== 'open') fail(409, 'This ride is already closed');
  if (new Date(route.departureAt) > new Date()) fail(409, 'You can mark the ride done after it departs');
  const result = await completeRoute(route);
  if (!result) fail(409, 'This ride changed. Refresh and try again.');
  return { completed: true, paidSeats: result.paid, payout: result.payout, walletBalance: await walletBalance(userId) };
};

// --- group chat --------------------------------------------------------------------

const chatRole = async (route, userId) => {
  if (String(route.hostUserId) === String(userId)) return 'host';
  const seat = await CarpoolBooking.exists({ routeId: route._id, riderUserId: userId, status: { $in: [CONFIRMED, PAYING, COMPLETED] } });
  return seat ? 'rider' : null;
};

export const listMessages = async ({ userId, routeId }) => {
  assertId(routeId, 'routeId');
  const route = await CarpoolRoute.findById(routeId).lean();
  if (!route) fail(404, 'Ride not found');
  if (!(await chatRole(route, userId))) fail(403, 'Only the host and riders with a seat can see this chat');
  const messages = await CarpoolMessage.find({ routeId }).sort({ createdAt: 1 }).limit(200).lean();
  const users = await loadUsers(messages.map((m) => m.senderUserId));
  return {
    routeId,
    canSend: route.status === 'open',
    results: messages.map((m) => ({
      id: String(m._id),
      text: m.text,
      senderRole: m.senderRole,
      senderName: String(m.senderUserId) === String(userId) ? 'You' : firstNameAndInitial(users.get(String(m.senderUserId))?.name),
      isMine: String(m.senderUserId) === String(userId),
      sentAt: m.createdAt,
    })),
  };
};

export const sendMessage = async ({ userId, routeId, body = {} }) => {
  assertId(routeId, 'routeId');
  const text = sanitizeMessage(body.text ?? body.message);
  if (!text) fail(400, 'Type a message');
  const route = await CarpoolRoute.findById(routeId).lean();
  if (!route) fail(404, 'Ride not found');
  if (route.status !== 'open') fail(409, 'This chat is closed');
  const role = await chatRole(route, userId);
  if (!role) fail(403, 'Only the host and riders with a seat can post here');
  await CarpoolMessage.create({ routeId, senderUserId: userId, senderRole: role, text });
  const riders = await CarpoolBooking.find({ routeId, status: CONFIRMED }).select('riderUserId').lean();
  const others = [route.hostUserId, ...riders.map((r) => r.riderUserId)].filter((id) => String(id) !== String(userId));
  push(others, 'Carpool group chat', text.slice(0, 120), { routeId: String(routeId), kind: 'chat' });
  return listMessages({ userId, routeId });
};

// --- admin -------------------------------------------------------------------------

export const adminGetConfig = async () => configView(await getConfig());

export const adminUpdateConfig = async ({ body = {} }) => {
  const set = {};
  if (body.enabled !== undefined) set.enabled = body.enabled === true || body.enabled === 'true';
  if (body.commissionType !== undefined) {
    if (!['percent', 'flat'].includes(body.commissionType)) fail(400, 'commissionType must be percent or flat');
    set.commissionType = body.commissionType;
  }
  const numberField = (key, min, max) => {
    if (body[key] === undefined) return;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < min || n > max) fail(400, `${key} must be between ${min} and ${max}`);
    set[key] = n;
  };
  numberField('commissionValue', 0, 100000);
  numberField('maxSeats', 1, 6);
  numberField('minPricePerSeat', 1, 100000);
  numberField('maxPricePerSeat', 1, 100000);
  numberField('freeCancelMinutes', 0, 10080);
  numberField('co2KgPerKm', 0, 5);
  const merged = { ...(await getConfig()), ...set };
  if (merged.commissionType === 'percent' && merged.commissionValue > 100) fail(400, 'A percentage commission cannot be over 100');
  if (merged.minPricePerSeat > merged.maxPricePerSeat) fail(400, 'Minimum price cannot be above the maximum');
  await CarpoolConfig.updateOne({ key: 'default' }, { $set: set });
  return adminGetConfig();
};

export const adminListHosts = async ({ query = {} }) => {
  const status = ['pending', 'approved', 'rejected', 'suspended'].includes(query.status) ? query.status : 'pending';
  const hosts = await CarpoolHost.find({ status }).sort({ updatedAt: -1 }).limit(200).lean();
  const users = await loadUsers(hosts.map((h) => h.userId));
  const counts = Object.fromEntries(await Promise.all(['pending', 'approved', 'rejected', 'suspended']
    .map(async (s) => [s, await CarpoolHost.countDocuments({ status: s })])));
  return {
    counts,
    results: hosts.map((h) => {
      const u = users.get(String(h.userId)) || {};
      return { userId: String(h.userId), name: u.name || '', phone: u.phone || '', ...hostView(h), appliedAt: h.updatedAt };
    }),
  };
};

export const adminReviewHost = async ({ adminId, userId, body = {} }) => {
  assertId(userId, 'userId');
  const status = String(body.status || '');
  if (!['approved', 'rejected', 'suspended'].includes(status)) fail(400, 'status must be approved, rejected or suspended');
  const set = { status, reason: String(body.reason || '').trim().slice(0, 200), reviewedAt: new Date(), reviewedBy: adminId };
  if (body.badge !== undefined) set.badge = String(body.badge || '').trim().slice(0, 40);
  const host = await CarpoolHost.findOneAndUpdate({ userId }, { $set: set }, { returnDocument: 'after' }).lean();
  if (!host) fail(404, 'Host not found');
  if (status !== 'approved') {
    // A host who can no longer drive takes their open rides down, refunding riders.
    const open = await CarpoolRoute.find({ hostUserId: userId, status: 'open' }).lean();
    for (const route of open) await closeRouteWithRefunds(route, { by: 'admin', reason: `host_${status}` });
  }
  push([userId], status === 'approved' ? 'You can now offer seats' : 'Carpool hosting update',
    status === 'approved' ? 'Your carpool host profile is approved.' : `Your carpool host profile was ${status}.${set.reason ? ` ${set.reason}` : ''}`);
  return hostView(host);
};

export const adminListRoutes = async ({ query = {} }) => {
  const status = ['open', 'cancelled', 'completed', 'expired'].includes(query.status) ? query.status : null;
  const filter = status ? { status } : {};
  const routes = await CarpoolRoute.find(filter).sort({ departureAt: -1 }).limit(200).lean();
  const bookings = await CarpoolBooking.find({ routeId: { $in: routes.map((r) => r._id) }, status: { $in: [CONFIRMED, PAYING, COMPLETED] } }).lean();
  const users = await loadUsers([...routes.map((r) => r.hostUserId), ...bookings.map((b) => b.riderUserId)]);
  const hosts = await loadHosts(routes.map((r) => r.hostUserId));
  return {
    results: routes.map((route) => {
      const host = users.get(String(route.hostUserId)) || {};
      const seats = bookings.filter((b) => String(b.routeId) === String(route._id));
      return {
        ...routeView(route, { users, hosts }),
        host: { name: host.name || '', phone: host.phone || '', badge: hosts.get(String(route.hostUserId))?.badge || '' },
        booked: route.seatsTotal - route.seatsLeft,
        riders: seats.map((b) => ({ name: users.get(String(b.riderUserId))?.name || '', status: b.status, amount: b.amount })),
      };
    }),
  };
};

export const adminCancelRoute = async ({ routeId }) => {
  assertId(routeId, 'routeId');
  const route = await CarpoolRoute.findById(routeId).lean();
  if (!route) fail(404, 'Ride not found');
  if (route.status !== 'open') fail(409, 'This ride is already closed');
  const closed = await closeRouteWithRefunds(route, { by: 'admin', reason: 'cancelled_by_admin' });
  if (!closed) fail(409, 'This ride changed. Refresh and try again.');
  return { cancelled: true };
};

export const adminCompleteRoute = async ({ routeId }) => {
  assertId(routeId, 'routeId');
  const route = await CarpoolRoute.findById(routeId).lean();
  if (!route) fail(404, 'Ride not found');
  if (route.status !== 'open') fail(409, 'This ride is already closed');
  const result = await completeRoute(route);
  if (!result) fail(409, 'This ride changed. Refresh and try again.');
  return { completed: true, paidSeats: result.paid, payout: result.payout };
};

/// Commission ledger: every seat paid out, newest first, with totals.
export const adminLedger = async ({ query = {} }) => {
  const page = Math.max(1, Math.floor(Number(query.page) || 1));
  const limit = 50;
  const filter = { status: COMPLETED };
  const [rows, total, sums] = await Promise.all([
    CarpoolBooking.find(filter).sort({ settledAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CarpoolBooking.countDocuments(filter),
    CarpoolBooking.aggregate([{ $match: filter }, { $group: { _id: null, commission: { $sum: '$commission' }, payout: { $sum: '$hostPayout' }, amount: { $sum: '$amount' }, n: { $sum: 1 } } }]),
  ]);
  const routes = await CarpoolRoute.find({ _id: { $in: rows.map((r) => r.routeId) } }).select('routeNumber origin destination').lean();
  const routeById = new Map(routes.map((r) => [String(r._id), r]));
  const users = await loadUsers([...rows.map((r) => r.hostUserId), ...rows.map((r) => r.riderUserId)]);
  const s = sums[0] || {};
  return {
    totals: { seats: s.n || 0, collected: roundMoney(s.amount || 0), commission: roundMoney(s.commission || 0), hostPayout: roundMoney(s.payout || 0) },
    page,
    hasMore: page * limit < total,
    results: rows.map((b) => {
      const route = routeById.get(String(b.routeId)) || {};
      return {
        id: String(b._id),
        routeNumber: route.routeNumber,
        route: route.origin ? `${route.origin.name} → ${route.destination.name}` : '',
        host: users.get(String(b.hostUserId))?.name || '',
        rider: users.get(String(b.riderUserId))?.name || '',
        amount: b.amount,
        commission: b.commission,
        hostPayout: b.hostPayout,
        settledAt: b.settledAt,
      };
    }),
  };
};

// --- sweep -------------------------------------------------------------------------

/// Finishes money steps a crash interrupted, and closes stale routes.
export const sweepCarpool = async (now = new Date()) => {
  const stuckBefore = new Date(now.getTime() - STUCK_AFTER_MS);

  // A seat taken but never confirmed: paid -> confirm, unpaid -> release.
  const pending = await CarpoolBooking.find({ status: PENDING, updatedAt: { $lt: stuckBefore } }).limit(100).lean();
  for (const booking of pending) {
    const paid = await UserWallet.exists({ userId: booking.riderUserId, 'transactions.referenceKey': `carpool_seat_${booking._id}` });
    if (paid) {
      await CarpoolBooking.updateOne({ _id: booking._id, status: PENDING }, { $set: { status: CONFIRMED } });
    } else {
      const released = await CarpoolBooking.updateOne({ _id: booking._id, status: PENDING }, { $set: { status: FAILED }, $unset: { activeKey: 1 } });
      if (released.modifiedCount) await CarpoolRoute.updateOne({ _id: booking.routeId }, { $inc: { seatsLeft: booking.seats } });
    }
  }
  for (const booking of await CarpoolBooking.find({ status: REFUNDING, updatedAt: { $lt: stuckBefore } }).limit(100).lean()) {
    await finishRefund(booking);
  }
  for (const booking of await CarpoolBooking.find({ status: PAYING, updatedAt: { $lt: stuckBefore } }).limit(100).lean()) {
    await finishPayout(booking);
  }

  // A seat confirmed in the moment its ride closed (or left behind by a crash
  // while the ride was closing) was missed by that ride's own loop. Settle it
  // the way the ride ended, so no rider stays charged for a cancelled ride.
  const orphans = await CarpoolBooking.aggregate([
    { $match: { status: CONFIRMED, updatedAt: { $lt: stuckBefore } } },
    { $lookup: { from: CarpoolRoute.collection.name, localField: 'routeId', foreignField: '_id', as: 'route' } },
    { $match: { 'route.status': { $in: ['cancelled', 'expired', 'completed'] } } },
    { $limit: 100 },
  ]);
  for (const booking of orphans) {
    if (booking.route[0].status === 'completed') await payOutBooking(booking);
    else await refundBooking(booking, { amount: booking.amount, cancelledBy: 'system' });
  }

  // Past departure with nobody booked: expire. Long past with seats booked
  // but never marked done: refund the riders (the host may not have gone).
  await CarpoolRoute.updateMany(
    { status: 'open', departureAt: { $lt: now }, $expr: { $eq: ['$seatsLeft', '$seatsTotal'] } },
    { $set: { status: 'expired' } },
  );
  const stale = await CarpoolRoute.find({ status: 'open', departureAt: { $lt: new Date(now.getTime() - AUTO_CLOSE_AFTER_MS) } }).limit(50).lean();
  for (const route of stale) await closeRouteWithRefunds(route, { by: 'system', reason: 'not_marked_completed' });
};

let sweepTimer = null;
export const startCarpoolSweep = () => {
  if (sweepTimer) return;
  // Production runs with autoIndex off: build the unique indexes (one live
  // seat per rider per route, route numbers) explicitly.
  Promise.all([CarpoolBooking.createIndexes(), CarpoolRoute.createIndexes(), CarpoolHost.createIndexes(), CarpoolConfig.createIndexes(), CarpoolMessage.createIndexes()])
    .catch((error) => console.error('[carpool] index build failed', error?.message || error));
  const run = () => sweepCarpool().catch((error) => console.error('[carpool] sweep failed', error?.message || error));
  sweepTimer = setInterval(run, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  run();
};
