import mongoose from 'mongoose';

/// Person-to-person carpool ("Office & City Ride Share"): riders who drive
/// offer spare seats on a commute, other riders lock a seat and pay from their
/// wallet, the platform keeps a commission and the host is paid the rest
/// after the trip. See docs/api/carpool.md.

const { ObjectId } = mongoose.Schema.Types;

const placeSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, maxlength: 200, default: '' },
    city: { type: String, trim: true, maxlength: 80, default: '' },
    lat: { type: Number, min: -90, max: 90, default: null },
    lng: { type: Number, min: -180, max: 180, default: null },
  },
  { _id: false },
);

const vehicleSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['car', 'bike'], default: 'car' },
    model: { type: String, trim: true, maxlength: 60, default: '' },
    color: { type: String, trim: true, maxlength: 30, default: '' },
    number: { type: String, trim: true, uppercase: true, maxlength: 15, default: '' },
  },
  { _id: false },
);

/// A rider who has applied to offer seats. Routes go live only once approved.
const hostSchema = new mongoose.Schema(
  {
    userId: { type: ObjectId, required: true, unique: true },
    vehicle: { type: vehicleSchema, default: () => ({}) },
    licenseNumber: { type: String, trim: true, uppercase: true, maxlength: 30, default: '' },
    licensePhoto: { type: String, trim: true, default: '' },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'suspended'], default: 'pending' },
    reason: { type: String, trim: true, maxlength: 200, default: '' },
    /// Shown next to the host's name ("TCS Corporate"); set by the admin.
    badge: { type: String, trim: true, maxlength: 40, default: '' },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: ObjectId, default: null },
  },
  { timestamps: true },
);

/// One trip a host offers seats on.
const routeSchema = new mongoose.Schema(
  {
    hostUserId: { type: ObjectId, required: true, index: true },
    routeNumber: { type: Number, required: true, unique: true },
    origin: { type: placeSchema, required: true },
    destination: { type: placeSchema, required: true },
    distanceKm: { type: Number, min: 0, default: 0 },
    departureAt: { type: Date, required: true },
    seatsTotal: { type: Number, min: 1, max: 6, required: true },
    seatsLeft: { type: Number, min: 0, max: 6, required: true },
    pricePerSeat: { type: Number, min: 1, required: true },
    /// Commission policy when published, so a later change doesn't move the
    /// price a host already advertised.
    commission: {
      type: { type: String, enum: ['percent', 'flat'], default: 'percent' },
      value: { type: Number, min: 0, default: 0 },
      perSeat: { type: Number, min: 0, default: 0 },
    },
    vehicle: { type: vehicleSchema, default: () => ({}) },
    notes: { type: String, trim: true, maxlength: 300, default: '' },
    status: { type: String, enum: ['open', 'cancelled', 'completed', 'expired'], default: 'open', index: true },
    cancelledReason: { type: String, trim: true, default: '' },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
routeSchema.index({ status: 1, departureAt: 1 });

/// One locked seat. The server's MongoDB has no multi-document transactions,
/// so every money move is a status step guarded by a conditional update, and
/// each wallet entry carries a reference key that is written once:
///   pending   -> confirmed   (rider's wallet debited)      | -> failed
///   confirmed -> refunding -> refunded   (rider credited back)
///   confirmed -> paying    -> completed  (host credited seat price - commission)
/// A crash between two steps leaves a `pending`/`refunding`/`paying` row that
/// the sweep in carpoolService finishes.
export const BOOKING_STATUS = Object.freeze({
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
  REFUNDING: 'refunding',
  REFUNDED: 'refunded',
  PAYING: 'paying',
  COMPLETED: 'completed',
});

const bookingSchema = new mongoose.Schema(
  {
    routeId: { type: ObjectId, required: true, index: true },
    hostUserId: { type: ObjectId, required: true, index: true },
    riderUserId: { type: ObjectId, required: true, index: true },
    seats: { type: Number, min: 1, max: 6, default: 1 },
    amount: { type: Number, min: 0, required: true },
    commission: { type: Number, min: 0, default: 0 },
    hostPayout: { type: Number, min: 0, default: 0 },
    status: { type: String, enum: Object.values(BOOKING_STATUS), default: BOOKING_STATUS.PENDING, index: true },
    paidVia: { type: String, default: 'wallet' },
    refundedAmount: { type: Number, min: 0, default: 0 },
    cancelledBy: { type: String, enum: ['', 'rider', 'host', 'admin', 'system'], default: '' },
    /// `routeId:riderUserId` while the seat is pending or confirmed, unset
    /// after: one live seat per rider per route, so a second tap can't book twice.
    activeKey: { type: String },
    settledAt: { type: Date, default: null },
  },
  { timestamps: true },
);
bookingSchema.index({ activeKey: 1 }, { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } });
bookingSchema.index({ status: 1, updatedAt: 1 });

/// Group chat on a route: the host and the riders holding a seat.
const messageSchema = new mongoose.Schema(
  {
    routeId: { type: ObjectId, required: true, index: true },
    senderUserId: { type: ObjectId, required: true },
    senderRole: { type: String, enum: ['host', 'rider'], required: true },
    text: { type: String, trim: true, maxlength: 500, required: true },
  },
  { timestamps: true },
);
messageSchema.index({ routeId: 1, createdAt: 1 });

/// Settings the admin manages (one document).
const configSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    enabled: { type: Boolean, default: true },
    commissionType: { type: String, enum: ['percent', 'flat'], default: 'percent' },
    commissionValue: { type: Number, min: 0, default: 10 },
    maxSeats: { type: Number, min: 1, max: 6, default: 4 },
    minPricePerSeat: { type: Number, min: 1, default: 20 },
    maxPricePerSeat: { type: Number, min: 1, default: 2000 },
    /// A rider who cancels at least this long before departure is refunded.
    freeCancelMinutes: { type: Number, min: 0, default: 60 },
    /// kg of CO2 a shared seat saves per km (a car's tailpipe share).
    co2KgPerKm: { type: Number, min: 0, default: 0.12 },
  },
  { timestamps: true },
);

export const CarpoolHost = mongoose.models.TaxiCarpoolHost || mongoose.model('TaxiCarpoolHost', hostSchema);
export const CarpoolRoute = mongoose.models.TaxiCarpoolRoute || mongoose.model('TaxiCarpoolRoute', routeSchema);
export const CarpoolBooking = mongoose.models.TaxiCarpoolBooking || mongoose.model('TaxiCarpoolBooking', bookingSchema);
export const CarpoolMessage = mongoose.models.TaxiCarpoolMessage || mongoose.model('TaxiCarpoolMessage', messageSchema);
export const CarpoolConfig = mongoose.models.TaxiCarpoolConfig || mongoose.model('TaxiCarpoolConfig', configSchema);
