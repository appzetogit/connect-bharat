import { Router } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { createRateLimitMiddleware } from '../middlewares/rateLimitMiddleware.js';
import { registerAdminRoutePermission } from '../middlewares/adminPermissionMiddleware.js';
import {
  adminCancelRoute,
  adminCompleteRoute,
  adminGetConfig,
  adminLedger,
  adminListHosts,
  adminListRoutes,
  adminReviewHost,
  adminUpdateConfig,
  applyAsHost,
  bookSeat,
  cancelBooking,
  cancelMyRoute,
  completeMyRoute,
  getMyCarpool,
  listMessages,
  listMyBookings,
  listMyRoutes,
  publishRoute,
  searchRoutes,
  sendMessage,
} from './services/carpoolService.js';

/// Person-to-person carpool (the user app's Carpool tab) and its admin
/// section. See docs/api/carpool.md.
export const carpoolRouter = Router();

const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
const user = authenticate(['user']);
const me = (req) => req.auth.sub;

const writeLimit = createRateLimitMiddleware({ scope: 'carpool_write', max: 30, windowMs: 10 * 60 * 1000, mode: 'auth_or_ip', message: 'Too many requests. Please slow down.' });
const bookLimit = createRateLimitMiddleware({ scope: 'carpool_book', max: 20, windowMs: 10 * 60 * 1000, mode: 'auth_or_ip', message: 'Too many booking attempts. Please slow down.' });
const chatLimit = createRateLimitMiddleware({ scope: 'carpool_chat', max: 40, windowMs: 60 * 1000, mode: 'auth_or_ip', message: 'Too many messages. Please slow down.' });

carpoolRouter.get('/carpool/me', user, asyncHandler(async (req, res) => ok(res, await getMyCarpool({ userId: me(req) }))));
carpoolRouter.put('/carpool/host', user, writeLimit, asyncHandler(async (req, res) => ok(res, await applyAsHost({ userId: me(req), body: req.body || {} }))));

carpoolRouter.get('/carpool/routes', user, asyncHandler(async (req, res) => ok(res, await searchRoutes({ userId: me(req), query: req.query }))));
carpoolRouter.post('/carpool/routes', user, writeLimit, asyncHandler(async (req, res) => ok(res, await publishRoute({ userId: me(req), body: req.body || {} }), 201)));
carpoolRouter.get('/carpool/routes/mine', user, asyncHandler(async (req, res) => ok(res, await listMyRoutes({ userId: me(req) }))));
carpoolRouter.post('/carpool/routes/:id/cancel', user, writeLimit, asyncHandler(async (req, res) => ok(res, await cancelMyRoute({ userId: me(req), routeId: req.params.id }))));
carpoolRouter.post('/carpool/routes/:id/complete', user, writeLimit, asyncHandler(async (req, res) => ok(res, await completeMyRoute({ userId: me(req), routeId: req.params.id }))));
carpoolRouter.post('/carpool/routes/:id/book', user, bookLimit, asyncHandler(async (req, res) => ok(res, await bookSeat({ userId: me(req), routeId: req.params.id }), 201)));
carpoolRouter.get('/carpool/routes/:id/messages', user, asyncHandler(async (req, res) => ok(res, await listMessages({ userId: me(req), routeId: req.params.id }))));
carpoolRouter.post('/carpool/routes/:id/messages', user, chatLimit, asyncHandler(async (req, res) => ok(res, await sendMessage({ userId: me(req), routeId: req.params.id, body: req.body || {} }), 201)));

carpoolRouter.get('/carpool/bookings', user, asyncHandler(async (req, res) => ok(res, await listMyBookings({ userId: me(req) }))));
carpoolRouter.post('/carpool/bookings/:id/cancel', user, writeLimit, asyncHandler(async (req, res) => ok(res, await cancelBooking({ userId: me(req), bookingId: req.params.id }))));

// Admin: commission policy, host approval, routes and the commission ledger.
registerAdminRoutePermission({ prefix: '/carpool', resource: 'trips' });
const admin = authenticate(['admin']);
carpoolRouter.get('/admin/carpool/config', admin, asyncHandler(async (req, res) => ok(res, await adminGetConfig())));
carpoolRouter.put('/admin/carpool/config', admin, asyncHandler(async (req, res) => ok(res, await adminUpdateConfig({ body: req.body || {} }))));
carpoolRouter.get('/admin/carpool/hosts', admin, asyncHandler(async (req, res) => ok(res, await adminListHosts({ query: req.query }))));
carpoolRouter.post('/admin/carpool/hosts/:userId/review', admin, asyncHandler(async (req, res) => ok(res, await adminReviewHost({ adminId: req.auth.sub, userId: req.params.userId, body: req.body || {} }))));
carpoolRouter.get('/admin/carpool/routes', admin, asyncHandler(async (req, res) => ok(res, await adminListRoutes({ query: req.query }))));
carpoolRouter.post('/admin/carpool/routes/:id/cancel', admin, asyncHandler(async (req, res) => ok(res, await adminCancelRoute({ routeId: req.params.id }))));
carpoolRouter.post('/admin/carpool/routes/:id/complete', admin, asyncHandler(async (req, res) => ok(res, await adminCompleteRoute({ routeId: req.params.id }))));
carpoolRouter.get('/admin/carpool/ledger', admin, asyncHandler(async (req, res) => ok(res, await adminLedger({ query: req.query }))));
