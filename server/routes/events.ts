import { Router, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { getDatabaseAdapter } from '../db/adapter';
import { requireAuth, requirePermission, AuthRequest, optionalAuth } from '../middleware/auth';
import { Event, City, EventRegistration } from '../types';
import { hasPermission } from '../services/rbacService';
import { validateSafeMediaUrl, sendSafeServerError } from '../services/securityService';
import { getEventsExclusionSql, getPublicEventVisibilitySql, isPubliclyVisibleEvent, isTestEvent } from '../services/productionSafetyFilter';
import { createRateLimiter } from '../middleware/rateLimit';
import { config } from '../config/env';

const router = Router();

/**
 * Checks whether an authenticated user has elevated or invite/registration-based access
 * to inspect a non-public, draft, cancelled, or archived event.
 */
async function canAccessNonPublicEvent(adapter: any, user: AuthRequest['user'] | undefined, event: any): Promise<boolean> {
  if (!user || !user.id || !event) return false;
  if (hasPermission(user.role, 'events.view') || hasPermission(user.role, 'registrations.manage')) {
    return true;
  }

  // Allow venue partner owners/managers linked to this event's venue
  if (event.venue_id) {
    const partnerLink = await adapter.queryOne(
      `SELECT p.id
       FROM venues v
       JOIN partner_accounts p ON v.partner_id = p.id
       LEFT JOIN partner_users pu ON pu.partner_id = p.id AND pu.user_id = ?
       WHERE v.id = ?
         AND (p.owner_user_id = ? OR pu.user_id = ?)
       LIMIT 1`,
      [user.id, event.venue_id, user.id, user.id]
    );
    if (partnerLink) return true;
  }

  // For published/live/completed non-archived private events, allow members who hold an active/checked-in pass
  const vis = String(event.visibility || 'public').toLowerCase();
  const status = String(event.status || '').toLowerCase();
  const isArchived = Number(event.is_archived || 0) === 1;
  if (vis === 'private' && !isArchived && ['published', 'live', 'completed'].includes(status)) {
    const activePass = await adapter.queryOne(
      `SELECT id FROM event_registrations WHERE event_id = ? AND user_id = ? AND checkin_status != 'cancelled' LIMIT 1`,
      [event.id, user.id]
    );
    if (activePass) return true;
  }

  return false;
}

const proposalRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: () => (config.isTest ? 200 : 10),
  keyPrefix: 'event_proposal',
  message: 'Too many event hosting submissions. Please wait a few minutes before trying again.',
});

const eventProposalSchema = z.object({
  organizer_name: z.string().trim().min(2, 'Organizer name must be at least 2 characters.').max(120),
  organizer_email: z.string().trim().email('Please provide a valid organizer email address.').max(180),
  organizer_phone: z.string().trim().min(6, 'Please provide a valid organizer phone number.').max(30),
  organization_name: z.string().trim().max(150).optional(),
  title: z.string().trim().min(3, 'Event title must be at least 3 characters.').max(180),
  category: z.string().trim().min(2, 'Category is required.').max(80),
  short_description: z.string().trim().min(10, 'Short summary must be at least 10 characters.').max(400),
  detailed_description: z.string().trim().min(15, 'Detailed description must be at least 15 characters.').max(4000),
  format: z.string().trim().max(60).optional(),
  city: z.string().trim().min(2, 'City is required.').max(80),
  venue: z.string().trim().max(180).optional(),
  proposed_date: z.string().trim().min(4, 'Proposed date is required.').max(40),
  start_time: z.string().trim().min(2, 'Start time is required.').max(40),
  end_time: z.string().trim().max(40).optional(),
  expected_capacity: z.coerce.number().int().min(1, 'Expected capacity must be positive.').max(50000),
  age_group: z.string().trim().max(60).optional(),
  cover_image_url: z.string().trim().max(2048).optional(),
  additional_images_json: z
    .unknown()
    .optional()
    .superRefine((val, ctx) => {
      if (val === undefined || val === null) return;
      if (typeof val === 'string') {
        if (val.length > 4000) {
          ctx.addIssue({ code: 'custom', message: 'Additional images payload exceeds 4000 characters.' });
        }
        return;
      }
      if (Array.isArray(val)) {
        if (val.length > 20) {
          ctx.addIssue({ code: 'custom', message: 'Maximum 20 additional images allowed.' });
          return;
        }
        for (const item of val) {
          if (typeof item !== 'string' || item.length > 2048) {
            ctx.addIssue({ code: 'custom', message: 'Each additional image URL must be 2048 characters or fewer.' });
            return;
          }
        }
        return;
      }
      ctx.addIssue({ code: 'custom', message: 'Additional images must be a list of URLs or JSON string.' });
    }),
  estimated_budget: z.string().trim().max(120).optional(),
  ticketing_details: z.string().trim().max(300).optional(),
  sponsorship_requirements: z.string().trim().max(400).optional(),
  additional_notes: z.string().trim().max(2000).optional(),
});

// 0. POST Submit Event Proposal (Public / Community Member)
router.post(['/submit-proposal', '/submit'], proposalRateLimiter, optionalAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const parsed = eventProposalSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid event proposal details.' });
    }
    const {
      organizer_name,
      organizer_email,
      organizer_phone,
      organization_name,
      title,
      category,
      short_description,
      detailed_description,
      format,
      city,
      venue,
      proposed_date,
      start_time,
      end_time,
      expected_capacity: capacityNum,
      age_group,
      cover_image_url,
      additional_images_json,
      estimated_budget,
      ticketing_details,
      sponsorship_requirements,
      additional_notes
    } = parsed.data;

    if (cover_image_url) {
      const coverCheck = validateSafeMediaUrl(cover_image_url, 'Cover Image');
      if (!coverCheck.valid) {
        return res.status(400).json({ error: coverCheck.error });
      }
    }

    let serializedAdditionalImages: string | null = null;
    if (additional_images_json) {
      if (typeof additional_images_json === 'string') {
        serializedAdditionalImages = additional_images_json;
      } else if (Array.isArray(additional_images_json)) {
        serializedAdditionalImages = JSON.stringify(additional_images_json);
      }
    }

    const submissionId = `SUB-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const userId = req.user?.id || null;

    await adapter.execute(`
      INSERT INTO event_submissions (
        id, user_id, organizer_name, organizer_email, organizer_phone, organization_name,
        title, category, short_description, detailed_description, format,
        city, venue, proposed_date, start_time, end_time, expected_capacity,
        age_group, cover_image_url, additional_images_json, estimated_budget,
        ticketing_details, sponsorship_requirements, additional_notes, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
    `, [
      submissionId,
      userId,
      organizer_name.trim(),
      organizer_email.trim(),
      organizer_phone.trim(),
      organization_name?.trim() || null,
      title.trim(),
      category.trim(),
      short_description.trim(),
      detailed_description.trim(),
      format?.trim() || 'Physical',
      city.trim(),
      venue?.trim() || null,
      proposed_date.trim(),
      start_time.trim(),
      end_time?.trim() || null,
      capacityNum,
      age_group?.trim() || null,
      cover_image_url?.trim() || null,
      serializedAdditionalImages,
      estimated_budget?.trim() || null,
      ticketing_details?.trim() || null,
      sponsorship_requirements?.trim() || null,
      additional_notes?.trim() || null
    ]);

    return res.status(201).json({
      success: true,
      submissionId,
      message: 'Your event proposal has been submitted successfully! Our curation team will review it and get in touch with you.'
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to submit event proposal.');
  }
});

// 1. GET all launch cities
router.get('/cities', async (req, res) => {
  try {
    const adapter = getDatabaseAdapter();
    const cities = (await adapter.query<City & { active_events_count?: any }>(`
      SELECT
        c.*,
        (SELECT COUNT(*) FROM events e WHERE e.city_id = c.id AND e.status IN ('published', 'live') AND ${getPublicEventVisibilitySql('e')} AND ${getEventsExclusionSql('e')}) as active_events_count
      FROM cities c
      WHERE c.is_active = 1 AND c.name NOT LIKE '%Test%' AND c.id NOT LIKE '%test%'
      ORDER BY c.launch_order ASC
    `)).map((c) => ({
      ...c,
      active_events_count: Number(c.active_events_count) || 0,
    }));

    return res.json({ cities });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch cities' });
  }
});

// 2. GET events with city, category, search, and price filters
router.get('/', optionalAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { city_id, category, status, search, price_filter, timeframe } = req.query;

    let query = `
      SELECT
        e.*,
        c.name as city_name,
        c.state as state_name,
        v.name as venue_name,
        v.area as venue_area,
        v.address as venue_address,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status != 'cancelled') as seats_booked,
        (e.seats_total - (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status != 'cancelled')) as seats_left
      FROM events e
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      WHERE ${getEventsExclusionSql('e')}
        AND ${getPublicEventVisibilitySql('e')}
    `;
    const params: any[] = [];

    if (city_id && city_id !== 'all') {
      query += ` AND e.city_id = ?`;
      params.push(city_id);
    }

    if (category && category !== 'all') {
      const catNorm = String(category).trim().toLowerCase();
      const categoryAliases: Record<string, string[]> = {
        cafe: ['cafe', 'cafe_meetup'],
        cafe_meetup: ['cafe_meetup', 'cafe'],
        movie: ['movie', 'movies'],
        movies: ['movies', 'movie'],
        creative: ['creative', 'creativity'],
        creativity: ['creativity', 'creative'],
      };
      const matchedCategories = categoryAliases[catNorm] || [String(category).trim()];
      query += ` AND LOWER(e.category) IN (${matchedCategories.map(() => 'LOWER(?)').join(', ')})`;
      params.push(...matchedCategories);
    }

    if (search && typeof search === 'string' && search.trim()) {
      const q = `%${search.trim()}%`;
      query += ` AND (e.title LIKE ? OR e.description LIKE ? OR v.name LIKE ? OR e.category LIKE ? OR c.name LIKE ?)`;
      params.push(q, q, q, q, q);
    }

    if (price_filter === 'free') {
      query += ` AND (LOWER(COALESCE(e.entry_fee, '')) LIKE '%free%' OR TRIM(COALESCE(e.entry_fee, '')) IN ('0', '₹0', 'INR 0'))`;
    } else if (price_filter === 'paid') {
      query += ` AND NOT (LOWER(COALESCE(e.entry_fee, '')) LIKE '%free%' OR TRIM(COALESCE(e.entry_fee, '')) IN ('0', '₹0', 'INR 0'))`;
    }

    if (timeframe === 'past') {
      query += ` AND e.status = 'completed'`;
    } else if (timeframe === 'featured') {
      query += ` AND e.is_flagship = 1 AND e.status IN ('published', 'live')`;
    } else if (status) {
      const requestedStatus = String(status).trim().toLowerCase();
      if (!['published', 'live', 'completed'].includes(requestedStatus)) {
        return res.json({ events: [] });
      }
      query += ` AND e.status = ?`;
      params.push(requestedStatus);
    } else {
      query += ` AND e.status IN ('published', 'live')`;
    }

    query += ` ORDER BY e.is_flagship DESC, e.event_date ASC`;

    const events = (await adapter.query<Event & { seats_left: any; seats_booked: any }>(query, params)).map((ev) => ({
      ...ev,
      seats_total: Number(ev.seats_total) || 0,
      seats_booked: Number(ev.seats_booked) || 0,
      seats_left: Number(ev.seats_left) || 0,
    }));

    return res.json({ events });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch events' });
  }
});

// 3. GET single event detail
router.get('/:id', optionalAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;

    if (isTestEvent({ id })) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const event = await adapter.queryOne<Event & { seats_left: number }>(`
      SELECT
        e.*,
        c.name as city_name,
        c.state as state_name,
        v.name as venue_name,
        v.area as venue_area,
        v.address as venue_address,
        v.capacity as venue_capacity,
        v.partnership_tier as venue_tier,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status != 'cancelled') as seats_booked,
        (e.seats_total - (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status != 'cancelled')) as seats_left
      FROM events e
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      WHERE e.id = ?
        AND ${getEventsExclusionSql('e')}
    `, [id]);

    if (!event || isTestEvent(event)) {
      return res.status(404).json({ error: 'Event not found' });
    }

    if (!isPubliclyVisibleEvent(event)) {
      const allowed = await canAccessNonPublicEvent(adapter, req.user, event);
      if (!allowed) {
        return res.status(404).json({ error: 'Event not found' });
      }
    }

    // Check if current user has an active registration
    let userRegistration: EventRegistration | null = null;
    if (req.user) {
      const reg = await adapter.queryOne<EventRegistration>(`
        SELECT * FROM event_registrations
        WHERE event_id = ? AND user_id = ? AND checkin_status != 'cancelled'
        ORDER BY created_at DESC
        LIMIT 1
      `, [id, req.user.id]);
      userRegistration = reg || null;
    }

    const normalizedEvent = {
      ...event,
      seats_total: Number(event.seats_total) || 0,
      seats_booked: Number(event.seats_booked) || 0,
      seats_left: Number(event.seats_left) || 0,
    };

    return res.json({ event: normalizedEvent, userRegistration });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch event detail' });
  }
});

// 4. POST Register for Event (Generates Authentic Digital Pass & Seat Code)
router.post('/:id/register', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { role_type, seat_tier, role } = req.body;

    if (!req.user || !req.user.id) {
      return res.status(401).json({ error: 'Authentication required. Please sign in or create an account to register for this event.' });
    }
    const userId = req.user.id;

    if (req.user.account_status === 'suspended') {
      return res.status(403).json({ error: 'Your account is suspended. Please contact STROOM support.' });
    }

    const result = await adapter.transaction(async (tx) => {
      // 1. Verify event exists, is active/published, and meets authorization rules
      const event = await tx.queryOne<Event & { visibility?: string; is_archived?: number }>('SELECT * FROM events WHERE id = ?', [id]);
      if (!event || isTestEvent(event)) {
        const err: any = new Error('Event not found');
        err.statusCode = 404;
        throw err;
      }

      const eventStatus = String(event.status || '').toLowerCase();
      const isArchived = Number(event.is_archived || 0) === 1;
      const visibility = String(event.visibility || 'public').toLowerCase();

      if (isArchived) {
        const err: any = new Error('Registration is closed because this event has been archived.');
        err.statusCode = 409;
        throw err;
      }
      if (eventStatus === 'cancelled') {
        const err: any = new Error('Event is cancelled and no longer accepting registrations.');
        err.statusCode = 409;
        throw err;
      }
      if (eventStatus === 'completed') {
        const err: any = new Error('Event has already concluded and registration is closed.');
        err.statusCode = 409;
        throw err;
      }
      if (!['published', 'live'].includes(eventStatus)) {
        const err: any = new Error('Registration is unavailable because this event is not published yet.');
        err.statusCode = 409;
        throw err;
      }
      if (visibility !== 'public') {
        const canAccessPrivate = await canAccessNonPublicEvent(tx, req.user, event);
        if (!canAccessPrivate) {
          const err: any = new Error('This private event requires organizer authorization or an invitation.');
          err.statusCode = 403;
          throw err;
        }
      }

      // 2. Check if user already has an active (non-cancelled) registration
      const existing = await tx.queryOne<EventRegistration>(`
        SELECT
          r.*,
          e.title as event_title,
          e.event_date,
          e.event_time,
          c.name as city_name,
          v.name as venue_name,
          v.address as venue_address
        FROM event_registrations r
        JOIN events e ON r.event_id = e.id
        JOIN cities c ON e.city_id = c.id
        JOIN venues v ON e.venue_id = v.id
        WHERE r.event_id = ? AND r.user_id = ? AND r.checkin_status != 'cancelled'
        ORDER BY r.created_at DESC
        LIMIT 1
      `, [id, userId]);
      if (existing) {
        return { existing: true, pass: existing };
      }

      // 3. Atomically claim seat only when capacity and published lifecycle permit (prevents race overbooking)
      const seatClaim = await tx.execute(
        `UPDATE events
         SET seats_booked = seats_booked + 1
         WHERE id = ?
           AND seats_booked < seats_total
           AND status IN ('published', 'live')
           AND COALESCE(is_archived, 0) = 0`,
        [id]
      );
      if (seatClaim.changes === 0) {
        const err: any = new Error('Event is completely sold out! Join the waitlist.');
        err.statusCode = 409;
        throw err;
      }

      // 4. Generate Fresh Unique Pass Code & QR Token (leaving any prior cancelled rows intact as history)
      const cityPrefix = event.city_id.includes('hyd') ? 'HYD' : event.city_id.includes('pune') ? 'PUN' : 'STR';
      const uniqueSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
      const passCode = `STR-${cityPrefix}-${uniqueSuffix}`;
      const qrToken = `stroom_qr_${crypto.randomUUID().replace(/-/g, '')}`;

      const regId = 'reg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);

      // 5. Insert fresh registration
      await tx.execute(`
        INSERT INTO event_registrations (id, event_id, user_id, pass_code, qr_token, seat_tier, role_type, checkin_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed')
      `, [regId, id, userId, passCode, qrToken, seat_tier || 'Confirmed Pass', role || role_type || 'Participant']);

      const pass = await tx.queryOne<EventRegistration>(`
        SELECT
          r.*,
          e.title as event_title,
          e.event_date,
          e.event_time,
          c.name as city_name,
          v.name as venue_name,
          v.address as venue_address
        FROM event_registrations r
        JOIN events e ON r.event_id = e.id
        JOIN cities c ON e.city_id = c.id
        JOIN venues v ON e.venue_id = v.id
        WHERE r.id = ?
      `, [regId]);

      return { existing: false, pass };
    });

    return res.status(200).json({
      success: true,
      ...result,
      registration: result.pass,
      pass: result.pass,
    });
  } catch (err: any) {
    if (err?.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    const isUniqueConflict =
      err?.code === '23505' ||
      err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
      String(err?.message || '').toLowerCase().includes('unique constraint') ||
      String(err?.message || '').toLowerCase().includes('duplicate key');
    if (isUniqueConflict && req.user?.id) {
      try {
        const adapter = getDatabaseAdapter();
        const existingActive = await adapter.queryOne<EventRegistration>(`
          SELECT
            r.*,
            e.title as event_title,
            e.event_date,
            e.event_time,
            c.name as city_name,
            v.name as venue_name,
            v.address as venue_address
          FROM event_registrations r
          JOIN events e ON r.event_id = e.id
          JOIN cities c ON e.city_id = c.id
          JOIN venues v ON e.venue_id = v.id
          WHERE r.event_id = ? AND r.user_id = ? AND r.checkin_status != 'cancelled'
          ORDER BY r.created_at DESC
          LIMIT 1
        `, [req.params.id, req.user.id]);
        if (existingActive) {
          return res.status(200).json({
            success: true,
            existing: true,
            registration: existingActive,
            pass: existingActive,
          });
        }
      } catch {
        // Fall through to safe error response
      }
    }
    return sendSafeServerError(res, err, 'Failed to complete event registration');
  }
});

// 5. POST Create New Event (Admin / Event Manager)
router.post('/', requireAuth, requirePermission('events.create'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { city_id, venue_id, title, category, event_date, event_time, description, seats_total, entry_fee, is_flagship, image_url, visibility, status } = req.body;

    if (!city_id || !venue_id || !title || !category || !event_date || !event_time) {
      return res.status(400).json({ error: 'Missing required event fields' });
    }

    const imgCheck = validateSafeMediaUrl(image_url, 'Event Image URL');
    if (!imgCheck.valid) {
      return res.status(400).json({ error: imgCheck.error });
    }

    const venue = await adapter.queryOne('SELECT id, COALESCE(status, \'active\') as status FROM venues WHERE id = ?', [venue_id]) as any;
    if (!venue) {
      return res.status(404).json({ error: 'Selected venue not found.' });
    }
    if (String(venue.status).toLowerCase() === 'archived') {
      return res.status(400).json({ error: 'Cannot create an event at an archived venue.' });
    }

    const normalizedVisibility = String(visibility || 'public').toLowerCase();
    if (!['public', 'private'].includes(normalizedVisibility)) {
      return res.status(400).json({ error: "Event visibility must be 'public' or 'private'." });
    }
    const desiredStatus = String(status || 'published').toLowerCase();
    if (!['draft', 'published', 'live'].includes(desiredStatus)) {
      return res.status(400).json({ error: "Initial status must be 'draft', 'published', or 'live'." });
    }

    const eventId = 'evt_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);

    await adapter.execute(`
      INSERT INTO events (id, city_id, venue_id, title, category, event_date, event_time, description, seats_total, entry_fee, visibility, status, is_flagship, image_url, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      eventId,
      city_id,
      venue_id,
      title,
      category,
      event_date,
      event_time,
      description || '',
      seats_total || 60,
      entry_fee || 'Free Entry',
      normalizedVisibility,
      desiredStatus,
      is_flagship ? 1 : 0,
      imgCheck.value || 'https://images.unsplash.com/photo-1540747913346-19e32dc3e97e?w=800',
      req.user!.id
    ]);

    const createdEvent = await adapter.queryOne('SELECT * FROM events WHERE id = ?', [eventId]);
    return res.status(201).json({ message: 'Event created successfully', event: createdEvent });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to create event');
  }
});

export default router;
