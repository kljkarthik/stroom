import { Router, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { getDatabaseAdapter } from '../db/adapter';
import { requireAuth, AuthRequest, optionalAuth } from '../middleware/auth';
import { Venue, Coupon, PartnerProposal } from '../types';
import {
  assertPartnerAccess,
  isAdminOrPartnerManager,
  logPartnerAudit,
  notifyPartner,
  getPartnerAnalytics,
  buildCsvExport,
} from '../services/partnerService';
import { recordAuditLog } from '../services/auditService';
import { validateSafeMediaUrl, sendSafeServerError, enforceCollectionLimit } from '../services/securityService';
import { createRateLimiter } from '../middleware/rateLimit';
import { config } from '../config/env';
import {
  getEventsExclusionSql,
  getPublicEventVisibilitySql,
  getVenuesExclusionSql,
  getPartnersExclusionSql,
  getCouponsExclusionSql,
  getUsersExclusionSql,
} from '../services/productionSafetyFilter';

const router = Router();

const partnerProposalRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: () => (config.isTest ? 200 : 12),
  keyPrefix: 'partner_proposal',
  message: 'Too many partnership proposals submitted. Please wait a few minutes and try again.',
});

const partnerProposalSchema = z.object({
  venue_id: z.string().trim().max(80).nullable().optional(),
  proposer_name: z.string().trim().min(2, 'Contact person name is required.').max(120),
  proposer_email: z.string().trim().email('Please provide a valid work email address.').max(180),
  proposer_phone: z.string().trim().max(30).optional(),
  venue_name: z.string().trim().min(2, 'Venue or business name is required.').max(160),
  city: z.string().trim().min(2, 'City is required.').max(80),
  event_type: z.string().trim().min(2, 'Event or collaboration type is required.').max(120),
  proposed_date: z.string().trim().min(4, 'Proposed date is required.').max(40),
  expected_attendees: z.coerce.number().int().min(1).max(10000).optional(),
  perks_offered: z.string().trim().max(2000).optional(),
});

function requirePartnerAdmin(req: AuthRequest, res: Response): boolean {
  if (!req.user || !isAdminOrPartnerManager(req.user.role)) {
    res.status(403).json({ error: 'Forbidden: Administrator or Partner Manager privileges required.' });
    return false;
  }
  return true;
}

function handlePartnerErr(res: Response, err: any) {
  if (!err?.status && /sqlite|postgres|syntax|relation|column|constraint|econn/i.test(String(err?.message || ''))) {
    return sendSafeServerError(res, err, 'Partner operation failed');
  }
  const status = err.status || 400;
  return res.status(status).json({ error: err.message || 'Partner operation failed' });
}

// =========================================================================
// LEGACY & PUBLIC PARTNER ENDPOINTS (PRESERVED FOR COMPATIBILITY)
// =========================================================================

// 1. GET all verified partner venues (Public directory - strictly no private calendars)
router.get('/venues', async (req, res) => {
    const adapter = getDatabaseAdapter();
  try {
    const venues = await adapter.query(`
      SELECT
        v.*,
        c.name as city_name,
        c.state as state_name,
        (SELECT COUNT(*) FROM events e WHERE e.venue_id = v.id AND e.status IN ('published', 'live', 'completed') AND ${getPublicEventVisibilitySql('e')} AND ${getEventsExclusionSql('e')}) as total_events_hosted,
        (SELECT COUNT(*) FROM coupons cp WHERE cp.venue_id = v.id AND cp.status = 'active' AND COALESCE(cp.approval_status, 'Active') = 'Active' AND ${getCouponsExclusionSql('cp')}) as active_coupons_count
      FROM venues v
      JOIN cities c ON v.city_id = c.id
      WHERE v.is_verified = 1
        AND COALESCE(v.status, 'active') = 'active'
        AND ${getVenuesExclusionSql('v')}
      ORDER BY v.partnership_tier DESC, v.name ASC
    `) as Venue[];

    return res.json({ venues });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch partner venues' });
  }
});

// 2. GET Real Partner Metrics for a Venue (No fabricated data, no PII)
router.get('/stats/:venueId', async (req, res) => {
    const adapter = getDatabaseAdapter();
  try {
    const { venueId } = req.params;

    const venue = await adapter.queryOne(`
      SELECT v.*, c.name as city_name
      FROM venues v
      JOIN cities c ON v.city_id = c.id
      WHERE v.id = ?
        AND COALESCE(v.status, 'active') != 'archived'
        AND ${getVenuesExclusionSql('v')}
    `, [venueId]) as Venue | undefined;

    if (!venue) {
      return res.status(404).json({ error: 'Venue not found' });
    }

    const events = await adapter.query(`
      SELECT
        e.id,
        e.title,
        e.event_date,
        e.event_time,
        e.status,
        e.seats_total as expected_attendees,
        (SELECT COUNT(*) FROM event_registrations r JOIN users u ON r.user_id = u.id WHERE r.event_id = e.id AND r.checkin_status != 'cancelled' AND ${getUsersExclusionSql('u')}) as registered_attendees,
        (SELECT COUNT(*) FROM event_registrations r JOIN users u ON r.user_id = u.id WHERE r.event_id = e.id AND r.checkin_status = 'checked_in' AND ${getUsersExclusionSql('u')}) as actual_attendees
      FROM events e
      WHERE e.venue_id = ?
        AND e.status IN ('published', 'live', 'completed')
        AND ${getPublicEventVisibilitySql('e')}
        AND ${getEventsExclusionSql('e')}
      ORDER BY e.event_date DESC
    `, [venueId]);

    const coupons = await adapter.query(`
      SELECT
        c.*,
        (SELECT COUNT(*) FROM coupon_redemptions WHERE coupon_id = c.id) as verified_redemptions,
        (SELECT COALESCE(SUM(order_amount), 0) FROM coupon_redemptions WHERE coupon_id = c.id AND order_amount IS NOT NULL) as verified_order_total
      FROM coupons c
      WHERE c.venue_id = ?
        AND ${getCouponsExclusionSql('c')}
    `, [venueId]);

    const aggregate = {
      venueName: venue.name,
      cityName: (venue as any).city_name,
      partnershipTier: venue.partnership_tier,
      totalEventsScheduled: events.length,
      totalExpectedAttendees: events.reduce((acc: number, e: any) => acc + (e.expected_attendees || 0), 0),
      totalRegisteredAttendees: events.reduce((acc: number, e: any) => acc + (e.registered_attendees || 0), 0),
      totalActualCheckins: events.reduce((acc: number, e: any) => acc + (e.actual_attendees || 0), 0),
      totalVerifiedRedemptions: coupons.reduce((acc: number, c: any) => acc + (c.verified_redemptions || 0), 0),
      totalVerifiedPartnerSales: coupons.reduce((acc: number, c: any) => acc + (c.verified_order_total || 0), 0),
    };

    return res.json({
      success: true,
      venue,
      aggregate,
      stats: {
        expected_attendees: aggregate.totalExpectedAttendees,
        registered_attendees: aggregate.totalRegisteredAttendees,
        actual_checkins: aggregate.totalActualCheckins,
        actual_coupon_redemptions: aggregate.totalVerifiedRedemptions,
        verified_partner_sales: aggregate.totalVerifiedPartnerSales,
      },
      events,
      coupons,
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch partner stats' });
  }
});

// 3. POST Submit Public Collaboration Proposal (Partner With Us page)
router.post('/proposals', partnerProposalRateLimiter, optionalAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const parsed = partnerProposalSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Missing or invalid proposal fields' });
    }
    const {
      venue_id,
      proposer_name,
      proposer_email,
      proposer_phone,
      venue_name,
      city,
      event_type,
      proposed_date,
      expected_attendees,
      perks_offered,
    } = parsed.data;

    const proposalId = 'prop_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);

    const proposalData = JSON.stringify({
      proposalId,
      submittedDate: new Date().toISOString(),
      venueName: venue_name,
      city,
      proposer: { name: proposer_name, email: proposer_email, phone: proposer_phone },
      eventDetails: {
        eventType: event_type,
        proposedDate: proposed_date,
        expectedAttendees: expected_attendees || 50,
        perksOffered: perks_offered || 'Reserved seating and welcome beverage discount',
      },
      stroomCommitment: [
        'Dedicated on-site STROOM event director',
        'Pre-registered community footfall with digital QR verification',
        'Official co-branded social promotion and venue tagging',
        'Digital coupon redemption engine for post-event retention tracking',
      ],
    });

    await adapter.execute(`
      INSERT INTO partner_proposals (id, venue_id, proposer_name, proposer_email, proposer_phone, venue_name, city, event_type, proposed_date, expected_attendees, perks_offered, status, proposal_pdf_data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?)
    `, [proposalId,
      venue_id || null,
      proposer_name,
      proposer_email,
      proposer_phone || '',
      venue_name,
      city,
      event_type,
      proposed_date,
      expected_attendees || 50,
      perks_offered || '',
      proposalData]);

    return res.status(201).json({
      message: 'Collaboration proposal successfully submitted to STROOM Partnerships',
      proposalId,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to submit collaboration proposal');
  }
});

// 4. GET Proposals list (Admin or authenticated inquiries)
router.get('/proposals', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    if (isAdminOrPartnerManager(req.user!.role)) {
      const proposals = await adapter.query(`SELECT * FROM partner_proposals ORDER BY created_at DESC`) as PartnerProposal[];
      return res.json({ proposals });
    }
    const proposals = await adapter.query(`
      SELECT * FROM partner_proposals WHERE proposer_email = ? ORDER BY created_at DESC
    `, [req.user!.email]) as PartnerProposal[];
    return res.json({ proposals });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch proposals' });
  }
});

// 5. POST Create Coupon (Maintains compatibility while enforcing approval rules for partners)
router.post('/coupons', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const {
      venue_id,
      code,
      title,
      description,
      discount_type,
      discount_value,
      max_redemptions,
      valid_until,
      min_purchase,
      valid_from,
      eligible_event_id,
      eligible_audience,
      terms_conditions,
      offer_category,
    } = req.body;

    if (!venue_id || !code || !title || !discount_value || !valid_until) {
      return res.status(400).json({ error: 'Missing required coupon details' });
    }

    const venue = await adapter.queryOne('SELECT * FROM venues WHERE id = ?', [venue_id]) as any;
    if (!venue) {
      return res.status(404).json({ error: 'Venue not found' });
    }

    if (!isAdminOrPartnerManager(req.user!.role)) {
      if (!venue.partner_id) {
        return res.status(403).json({ error: 'Forbidden: Venue is not linked to your partner account' });
      }
      await assertPartnerAccess(req.user!, venue.partner_id, ['owner', 'manager']);
    }

    const isAdmin = isAdminOrPartnerManager(req.user!.role);
    const approvalStatus = isAdmin ? 'Active' : 'Submitted';
    const status = isAdmin ? 'active' : 'paused';

    const couponId = 'cpn_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);

    await adapter.execute(`
      INSERT INTO coupons (
        id, venue_id, partner_id, code, title, description, discount_type, discount_value,
        offer_category, min_purchase, valid_from, valid_until, max_redemptions,
        eligible_event_id, eligible_audience, terms_conditions, status, approval_status, created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [couponId,
      venue_id,
      venue.partner_id || null,
      code.toUpperCase().trim(),
      title,
      description || '',
      discount_type || 'percentage',
      String(discount_value),
      offer_category || discount_type || 'percentage',
      Number(min_purchase) || 0,
      valid_from || new Date().toISOString().split('T')[0],
      valid_until,
      Number(max_redemptions) || 500,
      eligible_event_id || null,
      eligible_audience || 'all_members',
      terms_conditions || '',
      status,
      approvalStatus,
      req.user!.id]);

    const createdCoupon = await adapter.queryOne('SELECT * FROM coupons WHERE id = ?', [couponId]);
    return res.status(201).json({
      message: isAdmin ? 'Coupon created and activated' : 'Campaign submitted for admin approval',
      couponId,
      approval_status: approvalStatus,
      coupon: createdCoupon || { id: couponId, code: code.toUpperCase().trim(), status, approval_status: approvalStatus },
    });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// PHASE 5 PARTNER ONBOARDING & ACCOUNT MANAGEMENT
// =========================================================================

// GET authenticated user's partner accounts (or all for admin)
router.get('/my-accounts', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const user = req.user!;
    let accounts: any[] = [];

    if (isAdminOrPartnerManager(user.role)) {
      accounts = await adapter.query(`SELECT * FROM partner_accounts ORDER BY verification_status = 'Verified' DESC, created_at DESC`);
    } else {
      accounts = await adapter.query(`
        SELECT DISTINCT p.*, COALESCE(pu.partner_role, 'owner') as user_partner_role
        FROM partner_accounts p
        LEFT JOIN partner_users pu ON p.id = pu.partner_id AND pu.user_id = ?
        WHERE p.owner_user_id = ? OR pu.user_id = ?
        ORDER BY p.created_at DESC
      `, [user.id, user.id, user.id]);
    }

    return res.json({ success: true, accounts });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to load partner accounts' });
  }
});

// POST Save Partner Onboarding Draft (Steps 1-4)
router.post('/onboarding/save', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const user = req.user!;
    const {
      partner_id,
      business_name,
      category,
      city,
      address,
      description,
      contact_person,
      contact_email,
      contact_phone,
      website,
      maps_url,
      capacity,
      facilities,
      operating_hours,
      collaboration_interests,
      business_logo,
      cover_url,
      onboarding_step,
    } = req.body;

    if (!business_name || !category || !city) {
      return res.status(400).json({ error: 'Business name, category, and city are required' });
    }

    const logoCheck = validateSafeMediaUrl(business_logo, 'Business Logo URL');
    if (!logoCheck.valid) return res.status(400).json({ error: logoCheck.error });
    const coverCheck = validateSafeMediaUrl(cover_url, 'Cover Image URL');
    if (!coverCheck.valid) return res.status(400).json({ error: coverCheck.error });
    const websiteCheck = validateSafeMediaUrl(website, 'Website URL');
    if (!websiteCheck.valid) return res.status(400).json({ error: websiteCheck.error });
    const mapsCheck = validateSafeMediaUrl(maps_url, 'Google Maps URL');
    if (!mapsCheck.valid) return res.status(400).json({ error: mapsCheck.error });

    const facilitiesCheck = enforceCollectionLimit(facilities, 'Facilities', 50);
    if (!facilitiesCheck.valid) return res.status(400).json({ error: facilitiesCheck.error });
    const interestsCheck = enforceCollectionLimit(collaboration_interests, 'Collaboration interests', 50);
    if (!interestsCheck.valid) return res.status(400).json({ error: interestsCheck.error });

    const facilitiesJson = JSON.stringify(facilitiesCheck.items);
    const hoursJson = JSON.stringify(operating_hours || {});
    const interestsJson = JSON.stringify(interestsCheck.items);
    const targetStep = Number(onboarding_step) || 1;

    if (partner_id) {
      const { partner } = await assertPartnerAccess(user, partner_id, ['owner', 'manager']);
      await adapter.execute(`
        UPDATE partner_accounts
        SET business_name = ?,
            category = ?,
            city = ?,
            address = COALESCE(?, address),
            description = COALESCE(?, description),
            contact_person = COALESCE(?, contact_person),
            contact_email = COALESCE(?, contact_email),
            contact_phone = COALESCE(?, contact_phone),
            website = COALESCE(?, website),
            maps_url = COALESCE(?, maps_url),
            capacity = COALESCE(?, capacity),
            facilities_json = ?,
            operating_hours_json = ?,
            collaboration_interests_json = ?,
            business_logo = COALESCE(?, business_logo),
            cover_url = COALESCE(?, cover_url),
            onboarding_step = CASE WHEN onboarding_step > ? THEN onboarding_step ELSE ? END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [business_name.trim(),
        category,
        city,
        address,
        description,
        contact_person,
        contact_email,
        contact_phone,
        websiteCheck.value ?? null,
        mapsCheck.value ?? null,
        capacity ? Number(capacity) : null,
        facilitiesJson,
        hoursJson,
        interestsJson,
        logoCheck.value ?? null,
        coverCheck.value ?? null,
        targetStep,
        targetStep,
        partner.id]);

      const updated = await adapter.queryOne('SELECT * FROM partner_accounts WHERE id = ?', [partner.id]);
      return res.json({ success: true, partner: updated, message: 'Onboarding progress saved.' });
    }

    const newPartnerId = 'ptr_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
    await adapter.transaction(async (tx) => {
      await tx.execute(`
        INSERT INTO partner_accounts (
          id, owner_user_id, business_name, business_logo, cover_url, category, description,
          contact_person, contact_email, contact_phone, website, city, address, maps_url,
          capacity, facilities_json, operating_hours_json, collaboration_interests_json,
          verification_status, onboarding_step
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Draft', ?)
      `, [newPartnerId,
        user.id,
        business_name.trim(),
        logoCheck.value || null,
        coverCheck.value || null,
        category,
        description || '',
        contact_person || user.full_name,
        contact_email || user.email,
        contact_phone || '',
        websiteCheck.value || '',
        city,
        address || '',
        mapsCheck.value || '',
        Number(capacity) || 50,
        facilitiesJson,
        hoursJson,
        interestsJson,
        Number(onboarding_step) || 1]);

      const puId = 'pu_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
      await tx.execute(`
        INSERT INTO partner_users (id, partner_id, user_id, partner_role)
        VALUES (?, ?, ?, 'owner')
      `, [puId, newPartnerId, user.id]);

      await logPartnerAudit(newPartnerId, user.id, user.full_name, 'ONBOARDING_DRAFT_CREATED', 'partner_account', newPartnerId, { business_name });
    });

    const created = await adapter.queryOne('SELECT * FROM partner_accounts WHERE id = ?', [newPartnerId]);
    return res.status(201).json({ success: true, partner: created, message: 'Partner draft created.' });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// POST Submit Partner Account for Admin Verification (Never auto-verifies!)
router.post('/onboarding/submit', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const user = req.user!;
    const { partner_id } = req.body;
    if (!partner_id) {
      return res.status(400).json({ error: 'partner_id is required' });
    }

    const { partner } = await assertPartnerAccess(user, partner_id, ['owner', 'manager']);

    if (!partner.business_name || !partner.contact_email || !partner.city) {
      return res.status(400).json({ error: 'Please complete business name, contact email, and city before submitting.' });
    }

    if (partner.verification_status === 'Verified') {
      return res.status(400).json({ error: 'Partner account is already verified.' });
    }

    await adapter.transaction(async (tx) => {
      await tx.execute(`
        UPDATE partner_accounts
        SET verification_status = 'Submitted',
            onboarding_step = 5,
            verification_notes = 'Application submitted for STROOM Partnerships verification review.',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [partner_id]);

      // Auto-create initial venue record if partner has none yet
      const venueCount = (await tx.queryOne('SELECT COUNT(*) as c FROM venues WHERE partner_id = ?', [partner_id]) as any)?.c || 0;
      if (venueCount === 0 && partner.address) {
        const cityRow = await tx.queryOne('SELECT id FROM cities WHERE LOWER(name) = LOWER(?)', [partner.city]) as { id: string } | undefined;
        const cityId = cityRow?.id || 'city_hyd';
        const venueId = 'ven_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
        await tx.execute(`
          INSERT INTO venues (
            id, city_id, partner_id, name, area, address, capacity, partner_type,
            contact_name, contact_email, contact_phone, is_verified, partnership_tier,
            facilities_json, maps_url
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'Pending Verification', ?, ?)
        `, [venueId,
          cityId,
          partner_id,
          partner.business_name,
          partner.city,
          partner.address,
          partner.capacity || 50,
          (partner.category || 'cafe').toLowerCase().includes('sport') ? 'sports_turf' : 'cafe',
          partner.contact_person,
          partner.contact_email,
          partner.contact_phone || '',
          partner.facilities_json || '[]',
          partner.maps_url || '']);
      }

      await logPartnerAudit(partner_id, user.id, user.full_name, 'PARTNER_SUBMITTED_FOR_VERIFICATION', 'partner_account', partner_id);
      await notifyPartner(
        partner_id,
        'verification_update',
        'Verification Submission Received',
        `Your application for ${partner.business_name} has been submitted and is awaiting review by the STROOM Partnerships team.`,
        'STROOM Partnerships',
        'admin'
      );
    });

    const updated = await adapter.queryOne('SELECT * FROM partner_accounts WHERE id = ?', [partner_id]);
    return res.json({ success: true, partner: updated, message: 'Business submitted for verification review!' });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// PUT Update Business Profile (Strictly rejects unauthorized status elevation)
router.put('/accounts/:partnerId/profile', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const user = req.user!;
    const { partnerId } = req.params;
    const { partner } = await assertPartnerAccess(user, partnerId, ['owner', 'manager']);

    const {
      business_name,
      business_logo,
      cover_url,
      category,
      description,
      contact_person,
      contact_email,
      contact_phone,
      website,
      social_links,
      city,
      address,
      maps_url,
      capacity,
      facilities,
      operating_hours,
      collaboration_interests,
    } = req.body;

    const logoCheck = validateSafeMediaUrl(business_logo, 'Business Logo URL');
    if (!logoCheck.valid) return res.status(400).json({ error: logoCheck.error });
    const coverCheck = validateSafeMediaUrl(cover_url, 'Cover Image URL');
    if (!coverCheck.valid) return res.status(400).json({ error: coverCheck.error });
    if (facilities !== undefined) {
      const facCheck = enforceCollectionLimit(facilities, 'Facilities', 50);
      if (!facCheck.valid) return res.status(400).json({ error: facCheck.error });
    }
    if (collaboration_interests !== undefined) {
      const intCheck = enforceCollectionLimit(collaboration_interests, 'Collaboration interests', 50);
      if (!intCheck.valid) return res.status(400).json({ error: intCheck.error });
    }
    const websiteCheck = validateSafeMediaUrl(website, 'Website URL');
    if (!websiteCheck.valid) return res.status(400).json({ error: websiteCheck.error });
    const mapsCheck = validateSafeMediaUrl(maps_url, 'Google Maps URL');
    if (!mapsCheck.valid) return res.status(400).json({ error: mapsCheck.error });

    await adapter.execute(`
      UPDATE partner_accounts
      SET business_name = COALESCE(?, business_name),
          business_logo = COALESCE(?, business_logo),
          cover_url = COALESCE(?, cover_url),
          category = COALESCE(?, category),
          description = COALESCE(?, description),
          contact_person = COALESCE(?, contact_person),
          contact_email = COALESCE(?, contact_email),
          contact_phone = COALESCE(?, contact_phone),
          website = COALESCE(?, website),
          social_links_json = COALESCE(?, social_links_json),
          city = COALESCE(?, city),
          address = COALESCE(?, address),
          maps_url = COALESCE(?, maps_url),
          capacity = COALESCE(?, capacity),
          facilities_json = COALESCE(?, facilities_json),
          operating_hours_json = COALESCE(?, operating_hours_json),
          collaboration_interests_json = COALESCE(?, collaboration_interests_json),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [business_name,
      logoCheck.value ?? null,
      coverCheck.value ?? null,
      category,
      description,
      contact_person,
      contact_email,
      contact_phone,
      websiteCheck.value ?? null,
      social_links ? JSON.stringify(social_links) : null,
      city,
      address,
      mapsCheck.value ?? null,
      capacity !== undefined ? Number(capacity) : null,
      Array.isArray(facilities) ? JSON.stringify(facilities) : null,
      operating_hours ? JSON.stringify(operating_hours) : null,
      Array.isArray(collaboration_interests) ? JSON.stringify(collaboration_interests) : null,
      partner.id]);

    await logPartnerAudit(partnerId, user.id, user.full_name, 'BUSINESS_PROFILE_UPDATED', 'partner_account', partnerId);

    const updated = await adapter.queryOne('SELECT * FROM partner_accounts WHERE id = ?', [partnerId]);
    return res.json({ success: true, partner: updated, message: 'Business profile updated successfully.' });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// PARTNER DASHBOARD OVERVIEW
// =========================================================================

router.get('/accounts/:partnerId/dashboard', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    const { partner, partnerRole } = await assertPartnerAccess(req.user!, partnerId);

    const venues = await adapter.query(`
      SELECT v.*, c.name as city_name
      FROM venues v
      JOIN cities c ON v.city_id = c.id
      WHERE v.partner_id = ?
      ORDER BY v.name ASC
    `, [partnerId]);

    const analytics = await getPartnerAnalytics(partnerId);

    const collaborations = await adapter.query(`
      SELECT pc.*, v.name as venue_name
      FROM partner_collaborations pc
      JOIN venues v ON pc.venue_id = v.id
      WHERE pc.partner_id = ?
      ORDER BY pc.created_at DESC
      LIMIT 10
    `, [partnerId]);

    const communications = await adapter.query(`
      SELECT * FROM partner_communications
      WHERE partner_id = ?
      ORDER BY created_at DESC
      LIMIT 10
    `, [partnerId]);

    const unreadCommsCount = (await adapter.queryOne(`
      SELECT COUNT(*) as c FROM partner_communications WHERE partner_id = ? AND is_read = 0
    `, [partnerId]) as any)?.c || 0;

    return res.json({
      success: true,
      partner,
      partnerRole,
      venues,
      summary: analytics.summary,
      recentEvents: analytics.eventsPerformance.slice(0, 5),
      collaborations,
      recentCampaigns: analytics.campaignsPerformance.slice(0, 5),
      recentRedemptions: analytics.redemptionsHistory.slice(0, 6),
      communications,
      unreadCommsCount,
    });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// VENUE MANAGEMENT & AVAILABILITY CALENDAR
// =========================================================================

router.get('/accounts/:partnerId/venues', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const venues = await adapter.query(`
      SELECT
        v.*,
        c.name as city_name,
        (SELECT COUNT(*) FROM events e WHERE e.venue_id = v.id AND e.status IN ('published', 'live')) as upcoming_events_count,
        (SELECT COUNT(*) FROM venue_availability va WHERE va.venue_id = v.id AND va.status = 'booked') as booked_slots_count
      FROM venues v
      JOIN cities c ON v.city_id = c.id
      WHERE v.partner_id = ?
      ORDER BY v.created_at DESC
    `, [partnerId]);

    return res.json({ success: true, venues });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

router.post('/accounts/:partnerId/venues', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    const { partner } = await assertPartnerAccess(req.user!, partnerId, ['owner', 'manager']);

    const {
      name,
      city,
      area,
      address,
      partner_type,
      capacity,
      facilities,
      event_spaces,
      operating_hours,
      accessibility_info,
      contact_name,
      contact_email,
      contact_phone,
      maps_url,
      photos,
    } = req.body;

    if (!name || !address || !city) {
      return res.status(400).json({ error: 'Venue name, city, and address are required' });
    }

    const cityRow = await adapter.queryOne('SELECT id FROM cities WHERE LOWER(name) = LOWER(?) OR id = ?', [city, city]) as { id: string } | undefined;
    const photosCheck = enforceCollectionLimit(photos, 'Photos', 30);
    if (!photosCheck.valid) return res.status(400).json({ error: photosCheck.error });
    const facilitiesCheck = enforceCollectionLimit(facilities, 'Facilities', 50);
    if (!facilitiesCheck.valid) return res.status(400).json({ error: facilitiesCheck.error });
    const spacesCheck = enforceCollectionLimit(event_spaces, 'Event spaces', 30);
    if (!spacesCheck.valid) return res.status(400).json({ error: spacesCheck.error });
    const cityId = cityRow?.id || 'city_hyd';
    const mapsCheck = validateSafeMediaUrl(maps_url, 'Google Maps URL');
    if (!mapsCheck.valid) return res.status(400).json({ error: mapsCheck.error });

    const venueId = 'ven_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);

    await adapter.execute(`
      INSERT INTO venues (
        id, city_id, partner_id, name, area, address, capacity, partner_type,
        contact_name, contact_email, contact_phone, is_verified, partnership_tier,
        photos_json, facilities_json, event_spaces_json, operating_hours, accessibility_info, maps_url
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [venueId,
      cityId,
      partnerId,
      name.trim(),
      area || city,
      address.trim(),
      Number(capacity) || 60,
      partner_type || 'cafe',
      contact_name || partner.contact_person,
      contact_email || partner.contact_email,
      contact_phone || partner.contact_phone || '',
      partner.verification_status === 'Verified' ? 1 : 0,
      partner.partnership_tier || 'Community Partner',
      JSON.stringify(photosCheck.items),
      JSON.stringify(facilitiesCheck.items),
      JSON.stringify(spacesCheck.items),
      operating_hours || '09:00 AM - 11:00 PM',
      accessibility_info || 'Standard entrance',
      mapsCheck.value || '']);

    await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, 'VENUE_CREATED', 'venue', venueId, { name });
    const venue = await adapter.queryOne('SELECT v.*, c.name as city_name FROM venues v JOIN cities c ON v.city_id = c.id WHERE v.id = ?', [venueId]);
    return res.status(201).json({ success: true, venue });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

router.put('/accounts/:partnerId/venues/:venueId', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId, venueId } = req.params;
    await assertPartnerAccess(req.user!, partnerId, ['owner', 'manager']);

    const venue = await adapter.queryOne('SELECT * FROM venues WHERE id = ? AND partner_id = ?', [venueId, partnerId]) as any;
    if (!venue) {
      return res.status(404).json({ error: 'Venue not found under this partner account' });
    }

    const {
      name,
      area,
      address,
      partner_type,
      capacity,
      facilities,
      event_spaces,
      operating_hours,
      accessibility_info,
      contact_name,
      contact_email,
      contact_phone,
      maps_url,
      photos,
    } = req.body;

    if (facilities !== undefined) {
      const fCheck = enforceCollectionLimit(facilities, 'Facilities', 50);
      if (!fCheck.valid) return res.status(400).json({ error: fCheck.error });
    }
    if (event_spaces !== undefined) {
      const sCheck = enforceCollectionLimit(event_spaces, 'Event spaces', 30);
      if (!sCheck.valid) return res.status(400).json({ error: sCheck.error });
    }
    if (photos !== undefined) {
      const pCheck = enforceCollectionLimit(photos, 'Photos', 30);
      if (!pCheck.valid) return res.status(400).json({ error: pCheck.error });
    }
    const mapsCheck = validateSafeMediaUrl(maps_url, 'Google Maps URL');
    if (!mapsCheck.valid) return res.status(400).json({ error: mapsCheck.error });

    await adapter.execute(`
      UPDATE venues
      SET name = COALESCE(?, name),
          area = COALESCE(?, area),
          address = COALESCE(?, address),
          partner_type = COALESCE(?, partner_type),
          capacity = COALESCE(?, capacity),
          facilities_json = COALESCE(?, facilities_json),
          event_spaces_json = COALESCE(?, event_spaces_json),
          operating_hours = COALESCE(?, operating_hours),
          accessibility_info = COALESCE(?, accessibility_info),
          contact_name = COALESCE(?, contact_name),
          contact_email = COALESCE(?, contact_email),
          contact_phone = COALESCE(?, contact_phone),
          maps_url = COALESCE(?, maps_url),
          photos_json = COALESCE(?, photos_json)
      WHERE id = ? AND partner_id = ?
    `, [name,
      area,
      address,
      partner_type,
      capacity !== undefined ? Number(capacity) : null,
      Array.isArray(facilities) ? JSON.stringify(facilities) : null,
      Array.isArray(event_spaces) ? JSON.stringify(event_spaces) : null,
      operating_hours,
      accessibility_info,
      contact_name,
      contact_email,
      contact_phone,
      mapsCheck.value ?? null,
      Array.isArray(photos) ? JSON.stringify(photos) : null,
      venueId,
      partnerId]);

    await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, 'VENUE_UPDATED', 'venue', venueId);
    const updated = await adapter.queryOne('SELECT v.*, c.name as city_name FROM venues v JOIN cities c ON v.city_id = c.id WHERE v.id = ?', [venueId]);
    return res.json({ success: true, venue: updated });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// Private Partner Venue Availability Calendar
router.get('/accounts/:partnerId/venues/:venueId/availability', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId, venueId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const venue = await adapter.queryOne('SELECT * FROM venues WHERE id = ? AND partner_id = ?', [venueId, partnerId]);
    if (!venue) {
      return res.status(404).json({ error: 'Venue not found under this partner account' });
    }

    const slots = await adapter.query(`
      SELECT va.*, pc.event_name as collaboration_event_name, e.title as event_title
      FROM venue_availability va
      LEFT JOIN partner_collaborations pc ON va.collaboration_id = pc.id
      LEFT JOIN events e ON va.event_id = e.id
      WHERE va.venue_id = ?
      ORDER BY va.date ASC, va.time_slot ASC
    `, [venueId]);

    return res.json({ success: true, availability: slots });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// Set Venue Availability with Double-Booking Prevention
router.post('/accounts/:partnerId/venues/:venueId/availability', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId, venueId } = req.params;
    await assertPartnerAccess(req.user!, partnerId, ['owner', 'manager']);

    const venue = await adapter.queryOne('SELECT * FROM venues WHERE id = ? AND partner_id = ?', [venueId, partnerId]);
    if (!venue) {
      return res.status(404).json({ error: 'Venue not found under this partner account' });
    }

    const { date, time_slot, status, notes } = req.body;
    if (!date || !status) {
      return res.status(400).json({ error: 'Date and status are required' });
    }

    const slot = time_slot || 'full_day';
    if (!['available', 'unavailable'].includes(status)) {
      return res.status(400).json({ error: 'Partners can only set slots to available or unavailable' });
    }

    // Check double-booking conflicts across exact slot or full_day overlap
    const conflict = await adapter.queryOne(`
      SELECT * FROM venue_availability
      WHERE venue_id = ? AND date = ? AND status IN ('booked', 'proposed')
      AND (time_slot = ? OR time_slot = 'full_day' OR ? = 'full_day')
    `, [venueId, date, slot, slot]) as any;

    if (conflict) {
      return res.status(409).json({
        error: `Conflict: This venue already has a ${conflict.status} collaboration (${conflict.notes || conflict.time_slot}) on ${date}.`,
      });
    }

    const existing = await adapter.queryOne(`
      SELECT id FROM venue_availability WHERE venue_id = ? AND date = ? AND time_slot = ?
    `, [venueId, date, slot]) as { id: string } | undefined;

    if (existing) {
      await adapter.execute(`
        UPDATE venue_availability SET status = ?, notes = ? WHERE id = ?
      `, [status, notes || '', existing.id]);
    } else {
      const id = 'va_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
      await adapter.execute(`
        INSERT INTO venue_availability (id, venue_id, partner_id, date, time_slot, status, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [id, venueId, partnerId, date, slot, status, notes || '']);
    }

    await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, 'VENUE_AVAILABILITY_UPDATED', 'venue_availability', venueId, { date, slot, status });
    const slots = await adapter.query('SELECT * FROM venue_availability WHERE venue_id = ? ORDER BY date ASC', [venueId]);
    return res.json({ success: true, availability: slots });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// EVENT COLLABORATIONS & PARTNER HOSTED EVENTS
// =========================================================================

router.get('/accounts/:partnerId/collaborations', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const collaborations = await adapter.query(`
      SELECT pc.*, v.name as venue_name, v.address as venue_address, e.seats_booked, e.seats_total
      FROM partner_collaborations pc
      JOIN venues v ON pc.venue_id = v.id
      LEFT JOIN events e ON pc.event_id = e.id
      WHERE pc.partner_id = ?
      ORDER BY pc.created_at DESC
    `, [partnerId]) as any[];

    for (const col of collaborations) {
      col.comments = await adapter.query(`
        SELECT * FROM collaboration_comments WHERE collaboration_id = ? ORDER BY created_at ASC
      `, [col.id]);
      try {
        col.timeline = JSON.parse(col.timeline_json || '[]');
      } catch {
        col.timeline = [];
      }
    }

    return res.json({ success: true, collaborations });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// Partner responds to collaboration proposal (Accept, Reject, Request Changes, Suggest Date, Comment)
router.post('/accounts/:partnerId/collaborations/:collabId/respond', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId, collabId } = req.params;
    const { partner } = await assertPartnerAccess(req.user!, partnerId, ['owner', 'manager']);

    const collab = await adapter.queryOne(`
      SELECT * FROM partner_collaborations WHERE id = ? AND partner_id = ?
    `, [collabId, partnerId]) as any;

    if (!collab) {
      return res.status(404).json({ error: 'Collaboration proposal not found' });
    }

    const { action, message, suggested_date, suggested_time } = req.body;
    const validActions = ['accept', 'reject', 'request_changes', 'suggest_date', 'comment'];
    if (!validActions.includes(action)) {
      return res.status(400).json({ error: 'Invalid response action' });
    }

    let nextStatus = collab.status;
    let timeline: any[] = [];
    try {
      timeline = JSON.parse(collab.timeline_json || '[]');
    } catch {
      timeline = [];
    }

    const today = new Date().toISOString().split('T')[0];

    await adapter.transaction(async (tx) => {
      if (action === 'accept') {
        if (partner.verification_status !== 'Verified') {
          throw Object.assign(new Error('Your business must be Verified before accepting event collaborations.'), { status: 403 });
        }
        nextStatus = 'Approved';
        timeline.push({ step: 'Accepted by Partner', date: today, completed: true });
      } else if (action === 'reject') {
        nextStatus = 'Rejected';
        timeline.push({ step: 'Declined by Partner', date: today, completed: true });
        await tx.execute(`DELETE FROM venue_availability WHERE collaboration_id = ? AND status = 'proposed'`, [collabId]);
      } else if (action === 'request_changes') {
        nextStatus = 'Negotiation';
        timeline.push({ step: 'Partner Requested Changes', date: today, completed: true });
      } else if (action === 'suggest_date') {
        if (!suggested_date) {
          throw Object.assign(new Error('Please specify a suggested alternate date'), { status: 400 });
        }
        nextStatus = 'Negotiation';
        timeline.push({ step: `Alternate Date Suggested (${suggested_date})`, date: today, completed: true });
      }

      await tx.execute(`
        UPDATE partner_collaborations
        SET status = ?,
            suggested_date = COALESCE(?, suggested_date),
            suggested_time = COALESCE(?, suggested_time),
            timeline_json = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [nextStatus,
        suggested_date || null,
        suggested_time || null,
        JSON.stringify(timeline),
        collabId]);

      const commentText = message || (
        action === 'accept' ? 'Partner accepted the collaboration proposal.' :
        action === 'reject' ? 'Partner declined the collaboration proposal.' :
        action === 'suggest_date' ? `Partner suggested alternate date: ${suggested_date} ${suggested_time || ''}` :
        'Partner added a comment.'
      );

      const commentId = 'cc_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
      await tx.execute(`
        INSERT INTO collaboration_comments (id, collaboration_id, partner_id, user_id, sender_name, sender_role, message, action_type)
        VALUES (?, ?, ?, ?, ?, 'partner', ?, ?)
      `, [commentId, collabId, partnerId, req.user!.id, req.user!.full_name, commentText, action]);

      await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, `COLLABORATION_${action.toUpperCase()}`, 'collaboration', collabId, { nextStatus, suggested_date });
    });

    const updated = await adapter.queryOne('SELECT * FROM partner_collaborations WHERE id = ?', [collabId]) as any;
    updated.comments = await adapter.query('SELECT * FROM collaboration_comments WHERE collaboration_id = ? ORDER BY created_at ASC', [collabId]);

    return res.json({ success: true, collaboration: updated });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// Partner Hosted & Approved Events (Strictly scoped & no PII)
router.get('/accounts/:partnerId/events', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const events = await adapter.query(`
      SELECT
        e.id, e.title, e.category, e.event_date, e.event_time, e.description,
        e.seats_total, e.seats_booked, e.status, e.image_url, e.partner_operational_notes,
        v.id as venue_id, v.name as venue_name, v.address as venue_address, c.name as city_name,
        pc.id as collaboration_id, pc.organizer_name, pc.partner_responsibilities, pc.stroom_responsibilities,
        pc.special_requirements, pc.timeline_json,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status != 'cancelled') as confirmed_registrations,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status = 'checked_in') as actual_checkins
      FROM events e
      JOIN venues v ON e.venue_id = v.id
      JOIN cities c ON e.city_id = c.id
      LEFT JOIN partner_collaborations pc ON pc.event_id = e.id
      WHERE v.partner_id = ?
      ORDER BY e.created_at DESC
    `, [partnerId]) as any[];

    for (const ev of events) {
      try {
        ev.timeline = ev.timeline_json ? JSON.parse(ev.timeline_json) : [];
      } catch {
        ev.timeline = [];
      }
      if (ev.timeline.length === 0) {
        ev.timeline = [
          { step: 'Collaboration Approved', completed: true },
          { step: 'Event Published', completed: ev.status !== 'draft' },
          { step: 'Registrations Opened', completed: ev.confirmed_registrations > 0 || ev.status === 'live' || ev.status === 'completed' },
          { step: 'Event Started', completed: ev.status === 'live' || ev.status === 'completed' },
          { step: 'Check-in Completed', completed: ev.actual_checkins > 0 && ev.status === 'completed' },
          { step: 'Event Closed', completed: ev.status === 'completed' },
        ];
      }
    }

    return res.json({ success: true, events });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// Partner Operational Notes Update (Authorized partners cannot alter publication status or capacity)
router.patch('/accounts/:partnerId/events/:eventId/operations', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId, eventId } = req.params;
    await assertPartnerAccess(req.user!, partnerId, ['owner', 'manager']);

    const { partner_operational_notes } = req.body;
    const event = await adapter.queryOne(`
      SELECT e.* FROM events e JOIN venues v ON e.venue_id = v.id WHERE e.id = ? AND v.partner_id = ?
    `, [eventId, partnerId]);

    if (!event) {
      return res.status(404).json({ error: 'Event not found at your venues' });
    }

    await adapter.execute(`UPDATE events SET partner_operational_notes = ? WHERE id = ?`, [partner_operational_notes || '', eventId]);
    await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, 'EVENT_OPERATIONAL_NOTES_UPDATED', 'event', eventId);

    return res.json({ success: true, message: 'Operational logistics updated.' });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// OFFERS, CAMPAIGNS & QR COUPON REDEMPTION
// =========================================================================

router.get('/accounts/:partnerId/campaigns', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const campaigns = await adapter.query(`
      SELECT
        c.*,
        v.name as venue_name,
        e.title as eligible_event_title,
        (SELECT COUNT(*) FROM coupon_redemptions cr WHERE cr.coupon_id = c.id AND cr.order_amount > 0) as verified_purchases_count,
        (SELECT COALESCE(SUM(cr.order_amount), 0) FROM coupon_redemptions cr WHERE cr.coupon_id = c.id AND cr.order_amount > 0) as verified_purchase_total
      FROM coupons c
      JOIN venues v ON c.venue_id = v.id
      LEFT JOIN events e ON c.eligible_event_id = e.id
      WHERE c.partner_id = ? OR v.partner_id = ?
      ORDER BY c.created_at DESC
    `, [partnerId, partnerId]);

    return res.json({ success: true, campaigns });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

router.post('/accounts/:partnerId/campaigns', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    const { partner } = await assertPartnerAccess(req.user!, partnerId, ['owner', 'manager']);

    const {
      venue_id,
      code,
      title,
      description,
      offer_category,
      discount_type,
      discount_value,
      min_purchase,
      valid_from,
      valid_until,
      max_redemptions,
      eligible_event_id,
      eligible_audience,
      terms_conditions,
      image_url,
      submit_for_approval,
    } = req.body;

    if (!venue_id || !code || !title || !discount_value || !valid_until) {
      return res.status(400).json({ error: 'Venue, code, title, discount value, and validity end date are required' });
    }

    const imgCheck = validateSafeMediaUrl(image_url, 'Campaign Image URL');
    if (!imgCheck.valid) return res.status(400).json({ error: imgCheck.error });

    const venue = await adapter.queryOne('SELECT id FROM venues WHERE id = ? AND partner_id = ?', [venue_id, partnerId]);
    if (!venue) {
      return res.status(403).json({ error: 'Selected venue does not belong to this partner account' });
    }

    const cleanCode = code.toUpperCase().trim();
    const existingCode = await adapter.queryOne('SELECT id FROM coupons WHERE code = ?', [cleanCode]);
    if (existingCode) {
      return res.status(409).json({ error: `Coupon code ${cleanCode} already exists. Please use a unique code.` });
    }

    const isAdmin = isAdminOrPartnerManager(req.user!.role);
    // Security requirement: partner campaigns cannot go publicly Active before admin approval!
    const approvalStatus = isAdmin ? 'Active' : submit_for_approval ? 'Submitted' : 'Draft';
    const status = isAdmin ? 'active' : 'paused';
    const campaignId = 'cpn_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);

    await adapter.execute(`
      INSERT INTO coupons (
        id, venue_id, partner_id, code, title, description, discount_type, discount_value,
        offer_category, min_purchase, valid_from, valid_until, max_redemptions,
        eligible_event_id, eligible_audience, terms_conditions, image_url, status, approval_status, created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [campaignId,
      venue_id,
      partnerId,
      cleanCode,
      title.trim(),
      description || '',
      discount_type || offer_category || 'percentage',
      String(discount_value),
      offer_category || discount_type || 'percentage',
      Number(min_purchase) || 0,
      valid_from || new Date().toISOString().split('T')[0],
      valid_until,
      Number(max_redemptions) || 100,
      eligible_event_id || null,
      eligible_audience || 'all_members',
      terms_conditions || '',
      imgCheck.value || null,
      status,
      approvalStatus,
      req.user!.id]);

    await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, 'CAMPAIGN_CREATED', 'coupon', campaignId, { code: cleanCode, approvalStatus });

    const campaign = await adapter.queryOne('SELECT * FROM coupons WHERE id = ?', [campaignId]);
    return res.status(201).json({
      success: true,
      campaign,
      message: approvalStatus === 'Submitted' ? 'Campaign submitted to STROOM Admin for approval.' : `Campaign saved as ${approvalStatus}.`,
    });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// Partner edits Draft or toggles Pause on already Approved campaign
router.patch('/accounts/:partnerId/campaigns/:campaignId', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId, campaignId } = req.params;
    await assertPartnerAccess(req.user!, partnerId, ['owner', 'manager']);

    const campaign = await adapter.queryOne('SELECT * FROM coupons WHERE id = ? AND partner_id = ?', [campaignId, partnerId]) as any;
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found under this partner account' });
    }

    const { action, title, description, max_redemptions, valid_until } = req.body;

    if (action === 'submit') {
      if (!['Draft', 'Rejected'].includes(campaign.approval_status)) {
        return res.status(400).json({ error: 'Only Draft or Rejected campaigns can be submitted for review' });
      }
      await adapter.execute(`UPDATE coupons SET approval_status = 'Submitted' WHERE id = ?`, [campaignId]);
    } else if (action === 'pause') {
      if (campaign.approval_status !== 'Active' && campaign.approval_status !== 'Approved') {
        return res.status(400).json({ error: 'Only approved campaigns can be paused' });
      }
      await adapter.execute(`UPDATE coupons SET status = 'paused', approval_status = 'Paused' WHERE id = ?`, [campaignId]);
    } else if (action === 'resume') {
      if (campaign.approval_status !== 'Paused') {
        return res.status(400).json({ error: 'Only paused previously-approved campaigns can be resumed' });
      }
      await adapter.execute(`UPDATE coupons SET status = 'active', approval_status = 'Active' WHERE id = ?`, [campaignId]);
    } else {
      await adapter.execute(`
        UPDATE coupons
        SET title = COALESCE(?, title),
            description = COALESCE(?, description),
            max_redemptions = COALESCE(?, max_redemptions),
            valid_until = COALESCE(?, valid_until)
        WHERE id = ?
      `, [title, description, max_redemptions ? Number(max_redemptions) : null, valid_until, campaignId]);
    }

    await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, 'CAMPAIGN_UPDATED', 'coupon', campaignId, { action });
    const updated = await adapter.queryOne('SELECT * FROM coupons WHERE id = ?', [campaignId]);
    return res.json({ success: true, campaign: updated });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// Pre-flight Verification of Coupon Eligibility (BEFORE Redemption!)
router.post('/coupons/verify', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { coupon_code, venue_id, pass_code, order_amount } = req.body;
    if (!coupon_code) {
      return res.status(400).json({ valid: false, error: 'Coupon code is required' });
    }

    const coupon = await adapter.queryOne(`
      SELECT c.*, v.name as venue_name, p.business_name as partner_name
      FROM coupons c
      JOIN venues v ON c.venue_id = v.id
      LEFT JOIN partner_accounts p ON c.partner_id = p.id
      WHERE c.code = ?
    `, [coupon_code.toUpperCase().trim()]) as any;

    if (!coupon) {
      return res.status(404).json({ valid: false, error: 'Coupon code not found' });
    }

    if (coupon.partner_id && !isAdminOrPartnerManager(req.user!.role)) {
      await assertPartnerAccess(req.user!, coupon.partner_id);
    }

    if (venue_id && coupon.venue_id !== venue_id) {
      return res.status(400).json({ valid: false, error: `Coupon ${coupon.code} is only valid at ${coupon.venue_name}.` });
    }

    if (coupon.status !== 'active' || (coupon.approval_status && coupon.approval_status !== 'Active' && coupon.approval_status !== 'Approved')) {
      return res.status(400).json({ valid: false, error: `Coupon is currently ${coupon.approval_status || coupon.status} and cannot be redeemed.` });
    }

    const today = new Date().toISOString().split('T')[0];
    if (coupon.valid_until && coupon.valid_until < today) {
      return res.status(400).json({ valid: false, error: `Coupon expired on ${coupon.valid_until}.` });
    }
    if (coupon.valid_from && coupon.valid_from > today) {
      return res.status(400).json({ valid: false, error: `Coupon is not valid until ${coupon.valid_from}.` });
    }

    if (coupon.actual_redemptions >= coupon.max_redemptions) {
      return res.status(400).json({ valid: false, error: 'Coupon maximum redemption limit reached.' });
    }

    if (coupon.min_purchase && order_amount !== undefined && Number(order_amount) < Number(coupon.min_purchase)) {
      return res.status(400).json({ valid: false, error: `Minimum purchase of ₹${coupon.min_purchase} required for this offer.` });
    }

    if (pass_code && pass_code.trim()) {
      const cleanPass = pass_code.trim().toUpperCase();
      const dup = await adapter.queryOne(`SELECT id FROM coupon_redemptions WHERE coupon_id = ? AND pass_code = ?`, [coupon.id, cleanPass]);
      if (dup) {
        return res.status(409).json({ valid: false, error: `Pass ${cleanPass} has already redeemed coupon ${coupon.code}.` });
      }
      if (coupon.eligible_event_id) {
        const reg = await adapter.queryOne(`SELECT * FROM event_registrations WHERE pass_code = ?`, [cleanPass]) as any;
        if (!reg || reg.event_id !== coupon.eligible_event_id || reg.checkin_status === 'cancelled') {
          return res.status(400).json({ valid: false, error: `Pass ${cleanPass} is not eligible for this event-specific campaign.` });
        }
      }
    }

    return res.json({
      valid: true,
      coupon: {
        id: coupon.id,
        code: coupon.code,
        title: coupon.title,
        description: coupon.description,
        discount_type: coupon.discount_type,
        discount_value: coupon.discount_value,
        min_purchase: coupon.min_purchase || 0,
        remaining_redemptions: coupon.max_redemptions - coupon.actual_redemptions,
        venue_name: coupon.venue_name,
        valid_until: coupon.valid_until,
        terms_conditions: coupon.terms_conditions,
      },
    });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// 6. POST QR Coupon Redemption Scanner (Atomic, Validated, Duplicate-Safe)
router.post('/coupons/redeem', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { coupon_code, venue_id, pass_code, order_amount, notes } = req.body;
    const userId = req.user!.id;

    if (!coupon_code) {
      return res.status(400).json({ error: 'Coupon code is required' });
    }

    const result = await adapter.transaction(async (tx) => {
      const coupon = await tx.queryOne(`
        SELECT * FROM coupons WHERE code = ?
      `, [coupon_code.toUpperCase().trim()]) as any;

      if (!coupon) {
        throw new Error('Invalid coupon code');
      }

      if (!isAdminOrPartnerManager(req.user!.role)) {
        if (coupon.partner_id) {
          await assertPartnerAccess(req.user!, coupon.partner_id, ['owner', 'manager', 'staff']);
        } else {
          // Legacy coupons without direct partner_id: check whether the venue belongs to an authorized partner user
          const venuePartner = await tx.queryOne<{ partner_id: string | null }>(
            'SELECT partner_id FROM venues WHERE id = ?',
            [coupon.venue_id]
          );
          if (venuePartner?.partner_id) {
            await assertPartnerAccess(req.user!, venuePartner.partner_id, ['owner', 'manager', 'staff']);
          } else {
            const err: any = new Error('Forbidden: Only verified partner staff or platform administrators may redeem venue coupons.');
            err.status = 403;
            throw err;
          }
        }
      }

      if (venue_id && coupon.venue_id !== venue_id) {
        throw new Error('Coupon is not valid at the selected business location');
      }

      if (coupon.status !== 'active' || (coupon.approval_status && coupon.approval_status !== 'Active' && coupon.approval_status !== 'Approved')) {
        throw new Error(`Coupon is ${coupon.approval_status || coupon.status} and cannot be redeemed`);
      }

      const today = new Date().toISOString().split('T')[0];
      if (coupon.valid_until && coupon.valid_until < today) {
        throw new Error(`Expired coupon code (valid until ${coupon.valid_until})`);
      }

      const hasOrderAmount = order_amount !== undefined && order_amount !== null && order_amount !== '';
      const numericAmount = hasOrderAmount ? Number(order_amount) : null;
      if (numericAmount !== null && (!Number.isFinite(numericAmount) || numericAmount < 0 || numericAmount > 1000000)) {
        throw new Error('Order amount must be a valid non-negative number');
      }
      if (coupon.min_purchase && Number(coupon.min_purchase) > 0 && (!numericAmount || numericAmount < Number(coupon.min_purchase))) {
        throw new Error(`Minimum purchase amount of ₹${coupon.min_purchase} is required`);
      }

      const cleanPass = pass_code && pass_code.trim() ? pass_code.trim().toUpperCase() : null;
      if (cleanPass) {
        const dup = await tx.queryOne(`SELECT id FROM coupon_redemptions WHERE coupon_id = ? AND pass_code = ?`, [coupon.id, cleanPass]);
        if (dup) {
          const dupErr: any = new Error(`Duplicate redemption blocked: Pass ${cleanPass} already redeemed this coupon.`);
          dupErr.status = 400;
          throw dupErr;
        }
        if (coupon.eligible_event_id) {
          const reg = await tx.queryOne(
            `SELECT r.*, e.status as event_status, COALESCE(e.is_archived, 0) as event_is_archived
             FROM event_registrations r
             JOIN events e ON r.event_id = e.id
             WHERE r.pass_code = ?`,
            [cleanPass]
          ) as any;
          const evStatus = String(reg?.event_status || '').toLowerCase();
          if (
            !reg ||
            reg.event_id !== coupon.eligible_event_id ||
            reg.checkin_status === 'cancelled' ||
            Number(reg.event_is_archived || 0) === 1 ||
            !['published', 'live', 'completed'].includes(evStatus)
          ) {
            throw new Error(`Pass ${cleanPass} is not valid for the eligible event.`);
          }
        }
      }

      // Atomically claim one redemption slot inside transaction before recording redemption
      const capUpdate = await tx.execute(
        'UPDATE coupons SET actual_redemptions = actual_redemptions + 1 WHERE id = ? AND actual_redemptions < max_redemptions',
        [coupon.id]
      );
      if (capUpdate.changes === 0) {
        throw new Error('Coupon redemption cap reached');
      }

      const redemptionId = 'red_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      const purchaseVerified = numericAmount !== null && numericAmount > 0 ? 1 : 0;

      await tx.execute(`
        INSERT INTO coupon_redemptions (
          id, coupon_id, venue_id, partner_id, event_id, user_id, verified_by_user_id, pass_code, order_amount, purchase_verified, notes
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [redemptionId,
        coupon.id,
        coupon.venue_id,
        coupon.partner_id || null,
        coupon.eligible_event_id || null,
        userId,
        userId,
        cleanPass,
        numericAmount,
        purchaseVerified,
        notes || 'Verified at partner cashier terminal']);

      if (coupon.partner_id) {
        await logPartnerAudit(coupon.partner_id, userId, req.user!.full_name, 'COUPON_REDEEMED', 'coupon_redemption', redemptionId, {
          code: coupon.code,
          pass_code: cleanPass,
          order_amount: numericAmount,
        });
      }

      return {
        redemptionId,
        code: coupon.code,
        discount: coupon.discount_value,
        title: coupon.title,
        passCode: cleanPass,
        purchaseVerified: purchaseVerified === 1,
        redeemedAt: new Date().toISOString(),
      };
    });
    return res.json({ message: 'Coupon verified and redeemed successfully', result });
  } catch (err: any) {
    const isUniqueConflict =
      err?.code === '23505' ||
      err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
      String(err?.message || '').toLowerCase().includes('unique constraint') ||
      String(err?.message || '').toLowerCase().includes('duplicate key');
    if (isUniqueConflict) {
      return res.status(400).json({ error: 'Duplicate redemption blocked: This pass has already redeemed the coupon.' });
    }
    return handlePartnerErr(res, err);
  }
});

router.get('/accounts/:partnerId/redemptions', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);
    const analytics = await getPartnerAnalytics(partnerId);
    return res.json({ success: true, redemptions: analytics.redemptionsHistory });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// PARTNER ANALYTICS & CSV EXPORTS
// =========================================================================

router.get('/accounts/:partnerId/analytics', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const { range, from, to, venueId } = req.query as { range?: string; from?: string; to?: string; venueId?: string };
    const analytics = await getPartnerAnalytics(partnerId, { range, from, to, venueId });
    return res.json({ success: true, ...analytics });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

router.get('/accounts/:partnerId/reports/export', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const { type = 'events', range, from, to } = req.query as { type?: 'events' | 'redemptions' | 'campaigns'; range?: string; from?: string; to?: string };
    const reportType = ['events', 'redemptions', 'campaigns'].includes(type) ? type : 'events';
    const { filename, csv } = await buildCsvExport(partnerId, reportType, { range, from, to });

    await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, 'REPORT_EXPORTED', 'report', reportType);
    return res.json({ success: true, filename, csv });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// PARTNER COMMUNICATION CENTER
// =========================================================================

router.get('/accounts/:partnerId/communications', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const communications = await adapter.query(`
      SELECT pc.*, e.title as event_title, c.event_name as collaboration_title
      FROM partner_communications pc
      LEFT JOIN events e ON pc.event_id = e.id
      LEFT JOIN partner_collaborations c ON pc.collaboration_id = c.id
      WHERE pc.partner_id = ?
      ORDER BY pc.created_at DESC
    `, [partnerId]);

    return res.json({ success: true, communications });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

router.post('/accounts/:partnerId/communications', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);

    const { subject, message, event_id, collaboration_id, type } = req.body;
    if (!subject || !message) {
      return res.status(400).json({ error: 'Subject and message are required' });
    }

    const senderRole = isAdminOrPartnerManager(req.user!.role) ? 'coordinator' : 'partner';
    const msgId = await notifyPartner(
      partnerId,
      type || 'coordinator_message',
      subject.trim(),
      message.trim(),
      req.user!.full_name,
      senderRole,
      event_id || null,
      collaboration_id || null,
      req.user!.id
    );

    const created = await adapter.queryOne('SELECT * FROM partner_communications WHERE id = ?', [msgId]);
    return res.status(201).json({ success: true, communication: created });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

router.patch('/accounts/:partnerId/communications/:msgId/read', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    const { partnerId, msgId } = req.params;
    await assertPartnerAccess(req.user!, partnerId);
    await adapter.execute(`UPDATE partner_communications SET is_read = 1 WHERE id = ? AND partner_id = ?`, [msgId, partnerId]);
    return res.json({ success: true });
  } catch (err: any) {
    return handlePartnerErr(res, err);
  }
});

// =========================================================================
// ADMIN PARTNER MANAGEMENT ENDPOINTS
// =========================================================================

router.get('/admin/overview', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    if (!requirePartnerAdmin(req, res)) return;

    const { status, city, category, search } = req.query as Record<string, string>;
    let query = `
      SELECT
        p.*,
        (SELECT COUNT(*) FROM venues WHERE partner_id = p.id) as venues_count,
        (SELECT COUNT(*) FROM partner_collaborations WHERE partner_id = p.id) as collaborations_count,
        (SELECT COUNT(*) FROM coupons WHERE partner_id = p.id AND approval_status = 'Submitted') as pending_campaigns_count
      FROM partner_accounts p
      WHERE 1=1
        AND ${getPartnersExclusionSql('p')}
    `;
    const params: any[] = [];
    if (status && status !== 'all') {
      query += ` AND p.verification_status = ?`;
      params.push(status);
    }
    if (city && city !== 'all') {
      query += ` AND LOWER(p.city) = LOWER(?)`;
      params.push(city);
    }
    if (category && category !== 'all') {
      query += ` AND p.category = ?`;
      params.push(category);
    }
    if (search && search.trim()) {
      query += ` AND (p.business_name LIKE ? OR p.contact_person LIKE ? OR p.contact_email LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`);
    }
    query += ` ORDER BY p.verification_status = 'Submitted' DESC, p.created_at DESC`;

    const partners = await adapter.query(query, params);

    const pendingCampaigns = await adapter.query(`
      SELECT c.*, p.business_name as partner_name, v.name as venue_name
      FROM coupons c
      JOIN venues v ON c.venue_id = v.id
      LEFT JOIN partner_accounts p ON c.partner_id = p.id
      WHERE c.approval_status IN ('Submitted', 'Draft')
        AND ${getCouponsExclusionSql('c')}
        AND (p.id IS NULL OR (${getPartnersExclusionSql('p')}))
      ORDER BY c.created_at DESC
    `);

    const collaborations = await adapter.query(`
      SELECT pc.*, p.business_name as partner_name, v.name as venue_name
      FROM partner_collaborations pc
      JOIN partner_accounts p ON pc.partner_id = p.id
      JOIN venues v ON pc.venue_id = v.id
      WHERE ${getPartnersExclusionSql('p')}
      ORDER BY pc.updated_at DESC
    `);

    const publicProposals = await adapter.query(`SELECT * FROM partner_proposals ORDER BY created_at DESC LIMIT 30`);

    return res.json({
      success: true,
      partners,
      pendingCampaigns,
      collaborations,
      publicProposals,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to load partners directory');
  }
});

router.get('/admin/:partnerId/details', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    if (!requirePartnerAdmin(req, res)) return;
    const { partnerId } = req.params;

    const partner = await adapter.queryOne('SELECT * FROM partner_accounts WHERE id = ?', [partnerId]);
    if (!partner) return res.status(404).json({ error: 'Partner account not found' });

    const venues = await adapter.query('SELECT v.*, c.name as city_name FROM venues v JOIN cities c ON v.city_id = c.id WHERE v.partner_id = ?', [partnerId]);
    const collaborations = await adapter.query('SELECT pc.*, v.name as venue_name FROM partner_collaborations pc JOIN venues v ON pc.venue_id = v.id WHERE pc.partner_id = ? ORDER BY pc.created_at DESC', [partnerId]);
    const campaigns = await adapter.query('SELECT c.*, v.name as venue_name FROM coupons c JOIN venues v ON c.venue_id = v.id WHERE c.partner_id = ? ORDER BY c.created_at DESC', [partnerId]);
    const analytics = await getPartnerAnalytics(partnerId);
    const auditLogs = await adapter.query('SELECT * FROM partner_audit_logs WHERE partner_id = ? ORDER BY created_at DESC LIMIT 40', [partnerId]);

    return res.json({
      success: true,
      partner,
      venues,
      collaborations,
      campaigns,
      analytics,
      auditLogs,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to load partner details');
  }
});

router.post('/admin/:partnerId/verify', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    if (!requirePartnerAdmin(req, res)) return;
    const { partnerId } = req.params;
    const { status, notes, partnership_tier } = req.body;

    const allowedStatuses = ['Under Review', 'Verified', 'Rejected', 'Suspended'];
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid verification status' });
    }

    const partner = await adapter.queryOne('SELECT * FROM partner_accounts WHERE id = ?', [partnerId]) as any;
    if (!partner) return res.status(404).json({ error: 'Partner not found' });

    await adapter.transaction(async (tx) => {
      await tx.execute(`
        UPDATE partner_accounts
        SET verification_status = ?,
            verification_notes = COALESCE(?, verification_notes),
            partnership_tier = COALESCE(?, partnership_tier),
            partnership_start_date = CASE WHEN ? = 'Verified' AND partnership_start_date IS NULL THEN CURRENT_DATE ELSE partnership_start_date END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [status, notes || null, partnership_tier || null, status, partnerId]);

      // Update venue verification flag & owner role upon approval
      await tx.execute(`UPDATE venues SET is_verified = ? WHERE partner_id = ?`, [status === 'Verified' ? 1 : 0, partnerId]);
      if (status === 'Verified') {
        await tx.execute(`UPDATE users SET role = 'venue_partner' WHERE id = ? AND role = 'user'`, [partner.owner_user_id]);
      }

      await logPartnerAudit(partnerId, req.user!.id, req.user!.full_name, `PARTNER_STATUS_${status.toUpperCase().replace(/\s+/g, '_')}`, 'partner_account', partnerId, { notes });
      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: `PARTNER_${status.toUpperCase().replace(/\s+/g, '_')}`,
        entityType: 'partner_account',
        entityId: partnerId,
        beforeData: { verification_status: partner.verification_status },
        afterData: { verification_status: status, notes },
      });
      await notifyPartner(
        partnerId,
        'verification_update',
        `Partner Account Status: ${status}`,
        notes || `Your STROOM business partner status has been updated to ${status}.`,
        req.user!.full_name,
        'admin'
      );
    });

    const updated = await adapter.queryOne('SELECT * FROM partner_accounts WHERE id = ?', [partnerId]);
    return res.json({ success: true, partner: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to update partner verification status');
  }
});

// Admin creates Collaboration Proposal to a Partner Venue
router.post('/admin/collaborations', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    if (!requirePartnerAdmin(req, res)) return;

    const {
      partner_id,
      venue_id,
      event_name,
      event_category,
      description,
      proposed_date,
      proposed_time,
      expected_attendance,
      target_audience,
      partner_responsibilities,
      stroom_responsibilities,
      marketing_plan,
      commercial_arrangement,
      special_requirements,
    } = req.body;

    if (!partner_id || !venue_id || !event_name || !proposed_date) {
      return res.status(400).json({ error: 'partner_id, venue_id, event_name, and proposed_date are required' });
    }

    // Check venue availability conflicts (prevents double-booking / proposing over unavailable dates)
    const conflict = await adapter.queryOne(`
      SELECT * FROM venue_availability
      WHERE venue_id = ? AND date = ? AND status IN ('booked', 'unavailable')
    `, [venue_id, proposed_date]) as any;

    if (conflict) {
      return res.status(409).json({
        error: `Venue is marked ${conflict.status} on ${proposed_date}. Please choose an open date.`,
      });
    }

    const collabId = 'collab_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
    const today = new Date().toISOString().split('T')[0];
    const timeline = JSON.stringify([{ step: 'Proposal Sent by STROOM', date: today, completed: true }]);

    await adapter.transaction(async (tx) => {
      await tx.execute(`
        INSERT INTO partner_collaborations (
          id, partner_id, venue_id, initiated_by, organizer_user_id, organizer_name,
          event_name, event_category, description, proposed_date, proposed_time,
          expected_attendance, target_audience, partner_responsibilities,
          stroom_responsibilities, marketing_plan, commercial_arrangement,
          special_requirements, status, timeline_json
        )
        VALUES (?, ?, ?, 'admin', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Proposal Sent', ?)
      `, [collabId,
        partner_id,
        venue_id,
        req.user!.id,
        req.user!.full_name,
        event_name.trim(),
        event_category || 'cafe_meetup',
        description || '',
        proposed_date,
        proposed_time || '6:00 PM IST',
        Number(expected_attendance) || 50,
        target_audience || 'STROOM Community Members',
        partner_responsibilities || 'Provide dedicated event seating and coordinate check-in zone.',
        stroom_responsibilities || 'Manage ticketing, community promotion, and on-ground host.',
        marketing_plan || 'Featured in STROOM Discover feed & city circles.',
        commercial_arrangement || 'Mutually agreed partnership terms.',
        special_requirements || '',
        timeline]);

      // Mark proposed slot on venue calendar
      const vaId = 'va_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
      await tx.execute(`
        INSERT INTO venue_availability (id, venue_id, partner_id, date, time_slot, status, collaboration_id, notes)
        VALUES (?, ?, ?, ?, 'evening', 'proposed', ?, ?)
        ON CONFLICT (venue_id, date, time_slot) DO UPDATE SET status = excluded.status, collaboration_id = excluded.collaboration_id, notes = excluded.notes
      `, [vaId, venue_id, partner_id, proposed_date, collabId, `Proposed: ${event_name}`]);

      await logPartnerAudit(partner_id, req.user!.id, req.user!.full_name, 'COLLABORATION_PROPOSAL_SENT', 'collaboration', collabId, { event_name, proposed_date });
      await notifyPartner(
        partner_id,
        'announcement',
        `New Event Collaboration Proposal: ${event_name}`,
        `STROOM proposed hosting "${event_name}" on ${proposed_date} (${proposed_time || '6:00 PM IST'}). Review and respond inside Collaborations.`,
        req.user!.full_name,
        'admin',
        null,
        collabId
      );
    });

    const collaboration = await adapter.queryOne('SELECT * FROM partner_collaborations WHERE id = ?', [collabId]);
    return res.status(201).json({ success: true, collaboration });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to create collaboration proposal');
  }
});

// Admin confirms an Approved collaboration & publishes linked Event
router.post('/admin/collaborations/:collabId/confirm', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    if (!requirePartnerAdmin(req, res)) return;
    const { collabId } = req.params;

    const collab = await adapter.queryOne(`
      SELECT pc.*, v.city_id
      FROM partner_collaborations pc
      JOIN venues v ON pc.venue_id = v.id
      WHERE pc.id = ?
    `, [collabId]) as any;

    if (!collab) return res.status(404).json({ error: 'Collaboration not found' });
    if (collab.status === 'Rejected' || collab.status === 'Cancelled') {
      return res.status(400).json({ error: 'Cannot confirm a rejected or cancelled collaboration' });
    }

    const eventDate = collab.suggested_date || collab.proposed_date;
    const eventTime = collab.suggested_time || collab.proposed_time;
    const today = new Date().toISOString().split('T')[0];

    let timeline: any[] = [];
    try {
      timeline = JSON.parse(collab.timeline_json || '[]');
    } catch {
      timeline = [];
    }
    timeline.push({ step: 'Event Published & Scheduled', date: today, completed: true });

    let eventId = collab.event_id;

    await adapter.transaction(async (tx) => {
      if (!eventId) {
        eventId = 'evt_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
        await tx.execute(`
          INSERT INTO events (
            id, city_id, venue_id, title, category, event_date, event_time, description,
            seats_total, seats_booked, entry_fee, status, is_flagship, image_url, created_by
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'Free Entry', 'published', 0, ?, ?)
        `, [eventId,
          collab.city_id,
          collab.venue_id,
          collab.event_name,
          collab.event_category,
          eventDate,
          eventTime,
          collab.description || 'Official STROOM Partner Experience',
          collab.expected_attendance || 50,
          'https://images.unsplash.com/photo-1511578314322-379afb476865?w=800&auto=format&fit=crop&q=80',
          req.user!.id]);
      }

      await tx.execute(`
        UPDATE partner_collaborations
        SET status = 'Scheduled', event_id = ?, timeline_json = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [eventId, JSON.stringify(timeline), collabId]);

      // Mark venue slot booked
      await tx.execute(`
        UPDATE venue_availability
        SET status = 'booked', event_id = ?, notes = ?
        WHERE collaboration_id = ?
      `, [eventId, `Confirmed: ${collab.event_name}`, collabId]);

      await logPartnerAudit(collab.partner_id, req.user!.id, req.user!.full_name, 'COLLABORATION_CONFIRMED_EVENT_CREATED', 'event', eventId, { collabId });
      await notifyPartner(
        collab.partner_id,
        'operational_note',
        `Event Confirmed & Published: ${collab.event_name}`,
        `The collaboration for "${collab.event_name}" on ${eventDate} is now confirmed and live for participant registrations.`,
        req.user!.full_name,
        'admin',
        eventId,
        collabId
      );
    });

    const updated = await adapter.queryOne('SELECT * FROM partner_collaborations WHERE id = ?', [collabId]);
    return res.json({ success: true, collaboration: updated, eventId });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to convert collaboration to event');
  }
});

// Admin approves/rejects/pauses partner campaign
router.post('/admin/campaigns/:campaignId/review', requireAuth, async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  try {
    if (!requirePartnerAdmin(req, res)) return;
    const { campaignId } = req.params;
    const { decision, notes } = req.body; // 'approve' | 'reject' | 'pause'

    const coupon = await adapter.queryOne('SELECT * FROM coupons WHERE id = ?', [campaignId]) as any;
    if (!coupon) return res.status(404).json({ error: 'Campaign not found' });

    const newApprovalStatus = decision === 'approve' ? 'Active' : decision === 'reject' ? 'Rejected' : 'Paused';
    const newStatus = decision === 'approve' ? 'active' : 'paused';

    await adapter.execute(`UPDATE coupons SET approval_status = ?, status = ? WHERE id = ?`, [newApprovalStatus, newStatus, campaignId]);

    if (coupon.partner_id) {
      await logPartnerAudit(coupon.partner_id, req.user!.id, req.user!.full_name, `CAMPAIGN_${newApprovalStatus.toUpperCase()}`, 'coupon', campaignId, { notes });
      await notifyPartner(
        coupon.partner_id,
        'announcement',
        `Campaign ${newApprovalStatus}: ${coupon.code}`,
        notes || `Your promotional campaign "${coupon.title}" (${coupon.code}) has been marked as ${newApprovalStatus}.`,
        req.user!.full_name,
        'admin'
      );
    }
    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: `CAMPAIGN_${newApprovalStatus.toUpperCase()}`,
      entityType: 'coupon',
      entityId: campaignId,
      afterData: { code: coupon.code, approval_status: newApprovalStatus, notes },
    });

    const updated = await adapter.queryOne('SELECT * FROM coupons WHERE id = ?', [campaignId]);
    return res.json({ success: true, campaign: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to review campaign');
  }
});

export default router;
