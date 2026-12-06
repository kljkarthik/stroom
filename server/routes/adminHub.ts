import { Router, Response } from 'express';
import crypto from 'crypto';
import { getDatabaseAdapter } from '../db/adapter';
import { AuthRequest, requirePermission } from '../middleware/auth';
import {
  ROLE_PERMISSIONS,
  PRIVILEGED_ROLES,
  getRolePermissions,
  getAllowedSidebarSections,
  hasPermission,
} from '../services/rbacService';
import { recordAuditLog } from '../services/auditService';
import { createNotification, evaluateUserAchievements, logActivity } from '../services/memberService';
import { notifyPartner } from '../services/partnerService';
import { validateSafeMediaUrl, sendSafeServerError } from '../services/securityService';
import { config } from '../config/env';
import { d1BridgeClient } from '../services/d1BridgeClient';
import {
  getEventsExclusionSql,
  getUsersExclusionSql,
  getCommunitiesExclusionSql,
  getVenuesExclusionSql,
  getPartnersExclusionSql,
  getCouponsExclusionSql,
  isTestEvent,
  isTestUser,
  repairCommunityImageUrl,
} from '../services/productionSafetyFilter';

const router = Router();

// =========================================================================
// 0. ADMIN PERMISSIONS PROFILE & GLOBAL SEARCH
// =========================================================================

router.get('/me/permissions', async (req: AuthRequest, res: Response) => {
    const adapter = getDatabaseAdapter();
  const user = req.user!;
  return res.json({
    success: true,
    role: user.role,
    permissions: getRolePermissions(user.role),
    allowedSections: getAllowedSidebarSections(user.role),
    user: {
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
    },
  });
});

router.get('/global-search', requirePermission('overview.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const q = String(req.query.q || '').trim();
    if (!q || q.length < 2) {
      return res.json({ success: true, results: { members: [], events: [], communities: [], partners: [], venues: [] } });
    }
    const like = `%${q}%`;
    const role = req.user!.role;

    const members = hasPermission(role, 'members.view')
      ? await adapter.query(`
          SELECT u.id, u.full_name, u.member_id, u.role, u.city
          FROM users u
          WHERE (u.full_name LIKE ? OR u.email LIKE ? OR u.member_id LIKE ?)
            AND ${getUsersExclusionSql('u')}
          LIMIT 6
        `, [like, like, like])
      : [];

    const events = hasPermission(role, 'events.view')
      ? await adapter.query(`
          SELECT e.id, e.title, e.category, e.status, e.event_date
          FROM events e
          WHERE (e.title LIKE ? OR e.category LIKE ?)
            AND ${getEventsExclusionSql('e')}
          LIMIT 6
        `, [like, like])
      : [];

    const communities = hasPermission(role, 'communities.manage')
      ? await adapter.query(`
          SELECT comm.id, comm.name, comm.category, comm.status
          FROM communities comm
          WHERE (comm.name LIKE ? OR comm.category LIKE ?)
            AND ${getCommunitiesExclusionSql('comm')}
          LIMIT 6
        `, [like, like])
      : [];

    const partners = hasPermission(role, 'partners.verify')
      ? await adapter.query(`
          SELECT p.id, p.business_name, p.city, p.verification_status
          FROM partner_accounts p
          WHERE (p.business_name LIKE ? OR p.contact_email LIKE ?)
            AND ${getPartnersExclusionSql('p')}
          LIMIT 6
        `, [like, like])
      : [];

    const venues = hasPermission(role, 'venues.manage')
      ? await adapter.query(`
          SELECT v.id, v.name, v.area, v.is_verified
          FROM venues v
          WHERE (v.name LIKE ? OR v.area LIKE ?)
            AND ${getVenuesExclusionSql('v')}
          LIMIT 6
        `, [like, like])
      : [];

    return res.json({
      success: true,
      results: { members, events, communities, partners, venues },
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 1. CENTRALIZED PLATFORM OVERVIEW
// =========================================================================

router.get('/dashboard-overview', requirePermission('overview.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const totalMembers = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM users u WHERE COALESCE(u.account_status, 'active') = 'active' AND ${getUsersExclusionSql('u')}`)) as any)?.c || 0);
    // Active members explicitly defined: genuine users updated or registered in last 30 days or participating in events/communities
    const activeMembers30d = Number(((await adapter.queryOne(`
      SELECT COUNT(DISTINCT id) as c FROM (
        SELECT u.id FROM users u WHERE u.account_status = 'active' AND datetime(u.updated_at) >= datetime('now', '-30 days') AND ${getUsersExclusionSql('u')}
        UNION
        SELECT r.user_id as id FROM event_registrations r JOIN users u ON r.user_id = u.id JOIN events e ON r.event_id = e.id WHERE datetime(r.created_at) >= datetime('now', '-30 days') AND ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}
        UNION
        SELECT a.user_id as id FROM activity_logs a JOIN users u ON a.user_id = u.id WHERE datetime(a.created_at) >= datetime('now', '-30 days') AND ${getUsersExclusionSql('u')}
      ) AS active_members_union
    `)) as any)?.c || 0);

    const totalEvents = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM events e WHERE COALESCE(e.is_archived, 0) = 0 AND ${getEventsExclusionSql('e')}`)) as any)?.c || 0);
    const upcomingEventsCount = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM events e WHERE e.status IN ('published', 'live', 'Scheduled') AND COALESCE(e.is_archived, 0) = 0 AND ${getEventsExclusionSql('e')}`)) as any)?.c || 0);
    const completedEventsCount = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM events e WHERE e.status = 'completed' AND ${getEventsExclusionSql('e')}`)) as any)?.c || 0);
    const totalRegistrations = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM event_registrations r JOIN events e ON r.event_id = e.id JOIN users u ON r.user_id = u.id WHERE r.checkin_status != 'cancelled' AND ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}`)) as any)?.c || 0);
    const totalVerifiedAttendance = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM event_registrations r JOIN events e ON r.event_id = e.id JOIN users u ON r.user_id = u.id WHERE r.checkin_status = 'checked_in' AND ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}`)) as any)?.c || 0);
    const totalCommunities = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM communities comm WHERE COALESCE(comm.status, 'published') != 'archived' AND ${getCommunitiesExclusionSql('comm')}`)) as any)?.c || 0);
    const verifiedPartners = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM partner_accounts p WHERE p.verification_status = 'Verified' AND ${getPartnersExclusionSql('p')}`)) as any)?.c || 0);
    const pendingPartnersCount = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM partner_accounts p WHERE p.verification_status IN ('Submitted', 'Under Review') AND ${getPartnersExclusionSql('p')}`)) as any)?.c || 0);
    const activeVenues = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM venues v WHERE v.is_verified = 1 AND ${getVenuesExclusionSql('v')}`)) as any)?.c || 0);

    const recentRegistrations = await adapter.query(`
      SELECT r.id, r.pass_code, r.checkin_status, r.created_at, u.full_name as member_name, e.title as event_title
      FROM event_registrations r
      JOIN users u ON r.user_id = u.id
      JOIN events e ON r.event_id = e.id
      WHERE ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}
      ORDER BY r.created_at DESC
      LIMIT 6
    `);

    const recentEvents = await adapter.query(`
      SELECT e.id, e.title, e.category, e.status, e.event_date, c.name as city_name, e.created_at
      FROM events e
      JOIN cities c ON e.city_id = c.id
      WHERE ${getEventsExclusionSql('e')}
      ORDER BY e.created_at DESC
      LIMIT 5
    `);

    const upcomingEvents = await adapter.query(`
      SELECT e.id, e.title, e.event_date, e.event_time, e.seats_total,
        (SELECT COUNT(*) FROM event_registrations r JOIN users u ON r.user_id = u.id WHERE r.event_id = e.id AND r.checkin_status != 'cancelled' AND ${getUsersExclusionSql('u')}) as seats_booked,
        e.status, c.name as city_name, v.name as venue_name
      FROM events e
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      WHERE e.status IN ('published', 'live') AND ${getEventsExclusionSql('e')}
      ORDER BY e.is_flagship DESC, e.created_at DESC
      LIMIT 5
    `);

    const recentCheckins = await adapter.query(`
      SELECT r.id, r.pass_code, r.checked_in_at, u.full_name as member_name, e.title as event_title
      FROM event_registrations r
      JOIN users u ON r.user_id = u.id
      JOIN events e ON r.event_id = e.id
      WHERE r.checkin_status = 'checked_in' AND ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}
      ORDER BY r.checked_in_at DESC
      LIMIT 6
    `);

    const partnerApplications = await adapter.query(`
      SELECT p.id, p.business_name, p.city, p.category, p.verification_status, p.created_at
      FROM partner_accounts p
      WHERE ${getPartnersExclusionSql('p')}
      ORDER BY p.verification_status = 'Submitted' DESC, p.created_at DESC
      LIMIT 5
    `);

    const pendingCollaborations = await adapter.query(`
      SELECT pc.id, pc.event_name, pc.status, pc.proposed_date, p.business_name as partner_name
      FROM partner_collaborations pc
      JOIN partner_accounts p ON pc.partner_id = p.id
      WHERE pc.status IN ('Proposal Sent', 'Approved', 'Negotiation') AND ${getPartnersExclusionSql('p')}
      ORDER BY pc.updated_at DESC
      LIMIT 5
    `);

    const reportedPostsCount = Number(((await adapter.queryOne("SELECT COUNT(*) as c FROM community_posts WHERE status IN ('Reported', 'Pending')")) as any)?.c || 0);
    const pendingCampaignsCount = Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM coupons cp WHERE cp.approval_status = 'Submitted' AND ${getCouponsExclusionSql('cp')}`)) as any)?.c || 0);

    const systemAlerts: { severity: string; title: string; detail: string; targetSection: string }[] = [];
    if (pendingPartnersCount > 0) {
      systemAlerts.push({
        severity: 'warning',
        title: `${pendingPartnersCount} Partner Application(s) Pending Review`,
        detail: 'Business verification submissions are awaiting administrator approval.',
        targetSection: 'partners',
      });
    }
    if (pendingCampaignsCount > 0) {
      systemAlerts.push({
        severity: 'info',
        title: `${pendingCampaignsCount} Partner Offer Campaign(s) Awaiting Approval`,
        detail: 'Review discount terms before campaigns can become publicly active.',
        targetSection: 'partners',
      });
    }
    if (reportedPostsCount > 0) {
      systemAlerts.push({
        severity: 'warning',
        title: `${reportedPostsCount} Community Post(s) Require Moderation`,
        detail: 'Flagged or pending community posts await review.',
        targetSection: 'moderation',
      });
    }

    const upcomingEventsNormalized = (upcomingEvents as any[]).map((ev) => ({
      ...ev,
      seats_total: Number(ev.seats_total) || 0,
      seats_booked: Number(ev.seats_booked) || 0,
    }));

    return res.json({
      success: true,
      metrics: {
        totalMembers,
        activeMembers30d,
        activePeriodLabel: 'Last 30 days (profile activity, registrations, or engagement logs)',
        totalEvents,
        upcomingEvents: upcomingEventsCount,
        completedEvents: completedEventsCount,
        totalRegistrations,
        totalVerifiedAttendance,
        totalCommunities,
        verifiedPartners,
        pendingPartners: pendingPartnersCount,
        activeVenues,
      },
      activity: {
        recentRegistrations,
        recentEvents,
        upcomingEvents: upcomingEventsNormalized,
        recentCheckins,
        partnerApplications,
        pendingCollaborations,
        systemAlerts,
      },
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// Helper to map category slugs to readable STROOM labels
function formatCategoryLabel(raw: string): string {
  const key = (raw || 'other').toLowerCase();
  const map: Record<string, string> = {
    cricket: 'Cricket & Sports',
    cricket_auction: 'Cricket & Sports',
    auction: 'Cricket & Sports',
    sports: 'Cricket & Sports',
    gaming: 'Gaming',
    cafe: 'Café Meetups',
    cafe_meetup: 'Café Meetups',
    movies: 'Movies',
    travel: 'Travel & Getaways',
    fitness: 'Fitness & Wellness',
    social: 'Social Mixers',
    creativity: 'Arts & Creativity',
  };
  return map[key] || raw.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

router.get('/overview-analytics', requirePermission('overview.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { range = '30d', from, to } = req.query as Record<string, string>;
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    let fromDate = new Date(now.getTime() - 30 * 86400000).toISOString().slice(0, 10);
    let toDate = todayStr;
    let periodLabel = 'Last 30 Days';
    let groupByMonth = false;

    if (range === 'today') {
      fromDate = todayStr;
      toDate = todayStr;
      periodLabel = `Today (${todayStr})`;
    } else if (range === '7d') {
      fromDate = new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 10);
      periodLabel = 'Last 7 Days';
    } else if (range === '90d') {
      fromDate = new Date(now.getTime() - 90 * 86400000).toISOString().slice(0, 10);
      periodLabel = 'Last 90 Days';
    } else if (range === 'year') {
      fromDate = `${now.getUTCFullYear()}-01-01`;
      periodLabel = `This Year (${now.getUTCFullYear()})`;
      groupByMonth = true;
    } else if (range === '12m') {
      fromDate = new Date(now.getTime() - 365 * 86400000).toISOString().slice(0, 10);
      periodLabel = 'Last 12 Months';
      groupByMonth = true;
    } else if (range === 'custom') {
      fromDate = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : fromDate;
      toDate = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : todayStr;
      if (fromDate > toDate) {
        return res.status(400).json({ error: 'Start date cannot be after end date.' });
      }
      periodLabel = `${fromDate} to ${toDate}`;
      const diffDays = (new Date(toDate).getTime() - new Date(fromDate).getTime()) / 86400000;
      if (diffDays > 120) groupByMonth = true;
    }

    const withPercent = <T extends { count: number }>(rows: T[]) => {
      const normalized = rows.map((r) => ({ ...r, count: Number(r.count) || 0 }));
      const total = normalized.reduce((s, r) => s + r.count, 0);
      return normalized.map((r) => ({
        ...r,
        percentage: total > 0 ? Math.round((r.count / total) * 1000) / 10 : 0,
      }));
    };

    // PIE A: Event Distribution by Category
    const rawCategories = await adapter.query(`
      SELECT e.category, COUNT(*) as count
      FROM events e
      WHERE COALESCE(e.is_archived, 0) = 0
        AND ${getEventsExclusionSql('e')}
        AND date(e.created_at) BETWEEN date(?) AND date(?)
      GROUP BY e.category
      ORDER BY count DESC
    `, [fromDate, toDate]) as { category: string; count: number }[];

    const eventCategoryDistribution = withPercent(
      rawCategories.map((r) => ({
        key: r.category,
        name: formatCategoryLabel(r.category),
        count: r.count,
      }))
    );

    // PIE B: Event Distribution by City
    const rawCities = await adapter.query(`
      SELECT c.id, c.name, COUNT(e.id) as count
      FROM events e
      JOIN cities c ON e.city_id = c.id
      WHERE COALESCE(e.is_archived, 0) = 0
        AND ${getEventsExclusionSql('e')}
        AND date(e.created_at) BETWEEN date(?) AND date(?)
      GROUP BY c.id, c.name
      ORDER BY count DESC
    `, [fromDate, toDate]) as { id: string; name: string; count: number }[];
    const eventCityDistribution = withPercent(rawCities);

    // PIE C: Registration Status Distribution
    const rawRegStatus = await adapter.query(`
      SELECT r.checkin_status as status, COUNT(*) as count
      FROM event_registrations r
      JOIN events e ON r.event_id = e.id
      JOIN users u ON r.user_id = u.id
      WHERE date(r.created_at) BETWEEN date(?) AND date(?)
        AND ${getEventsExclusionSql('e')}
        AND ${getUsersExclusionSql('u')}
      GROUP BY r.checkin_status
      ORDER BY count DESC
    `, [fromDate, toDate]) as { status: string; count: number }[];

    const regStatusLabels: Record<string, string> = {
      confirmed: 'Confirmed',
      checked_in: 'Checked In',
      pending: 'Pending',
      cancelled: 'Cancelled',
    };
    const registrationStatusDistribution = withPercent(
      rawRegStatus.map((r) => ({
        key: r.status,
        name: regStatusLabels[r.status] || r.status,
        count: r.count,
      }))
    );

    // PIE D: Partner Status Distribution
    const rawPartnerStatus = await adapter.query(`
      SELECT p.verification_status as name, COUNT(*) as count
      FROM partner_accounts p
      WHERE date(p.created_at) BETWEEN date(?) AND date(?)
        AND ${getPartnersExclusionSql('p')}
      GROUP BY p.verification_status
      ORDER BY count DESC
    `, [fromDate, toDate]) as { name: string; count: number }[];
    const partnerStatusDistribution = withPercent(rawPartnerStatus);

    const bucketExpr = (col: string) => (groupByMonth ? `strftime('%Y-%m', ${col})` : `date(${col})`);

    // BAR A: Event Growth over time
    const eventGrowthRaw = await adapter.query(`
      SELECT ${bucketExpr('e.created_at')} as period, COUNT(*) as count
      FROM events e
      WHERE date(e.created_at) BETWEEN date(?) AND date(?)
        AND ${getEventsExclusionSql('e')}
      GROUP BY period
      ORDER BY period ASC
    `, [fromDate, toDate]) as { period: any; count: any }[];
    const eventGrowth = eventGrowthRaw.map((r) => ({
      period: r.period instanceof Date ? r.period.toISOString().slice(0, 10) : String(r.period ?? ''),
      count: Number(r.count) || 0,
    }));

    // BAR B: Member Growth over time
    const memberGrowthRaw = await adapter.query(`
      SELECT ${bucketExpr('u.created_at')} as period, COUNT(*) as count
      FROM users u
      WHERE date(u.created_at) BETWEEN date(?) AND date(?)
        AND ${getUsersExclusionSql('u')}
      GROUP BY period
      ORDER BY period ASC
    `, [fromDate, toDate]) as { period: any; count: any }[];
    const memberGrowth = memberGrowthRaw.map((r) => ({
      period: r.period instanceof Date ? r.period.toISOString().slice(0, 10) : String(r.period ?? ''),
      count: Number(r.count) || 0,
    }));

    // BAR C: City-wise Event Comparison
    const cityEventComparisonRaw = await adapter.query(`
      SELECT
        c.name as city,
        COUNT(DISTINCT CASE WHEN COALESCE(e.is_archived, 0) = 0 AND date(e.created_at) BETWEEN date(?) AND date(?) THEN e.id END) as events,
        COUNT(DISTINCT CASE WHEN r.checkin_status != 'cancelled' AND date(r.created_at) BETWEEN date(?) AND date(?) THEN r.id END) as registrations,
        COUNT(DISTINCT CASE WHEN r.checkin_status = 'checked_in' AND date(r.created_at) BETWEEN date(?) AND date(?) THEN r.id END) as checkins
      FROM cities c
      LEFT JOIN events e ON e.city_id = c.id AND ${getEventsExclusionSql('e')}
      LEFT JOIN event_registrations r ON r.event_id = e.id
      LEFT JOIN users u ON r.user_id = u.id AND ${getUsersExclusionSql('u')}
      GROUP BY c.id, c.name
      ORDER BY events DESC, registrations DESC
    `, [fromDate, toDate, fromDate, toDate, fromDate, toDate]) as any[];
    const cityEventComparison = cityEventComparisonRaw.map((c) => ({
      city: c.city,
      events: Number(c.events) || 0,
      registrations: Number(c.registrations) || 0,
      checkins: Number(c.checkins) || 0,
    }));

    // BAR D: Event Attendance Comparison (Registrations vs Verified Check-ins)
    const attendanceComparison = await adapter.query(`
      SELECT
        e.id,
        e.title as "eventTitle",
        c.name as "cityName",
        COUNT(CASE WHEN r.checkin_status != 'cancelled' AND date(r.created_at) BETWEEN date(?) AND date(?) THEN 1 END) as registrations,
        COUNT(CASE WHEN r.checkin_status = 'checked_in' AND date(r.created_at) BETWEEN date(?) AND date(?) THEN 1 END) as "checkedIn"
      FROM events e
      JOIN cities c ON e.city_id = c.id
      LEFT JOIN event_registrations r ON r.event_id = e.id
      LEFT JOIN users u ON r.user_id = u.id AND ${getUsersExclusionSql('u')}
      WHERE COALESCE(e.is_archived, 0) = 0 AND ${getEventsExclusionSql('e')}
      GROUP BY e.id, e.title, c.name
      HAVING COUNT(CASE WHEN r.checkin_status != 'cancelled' AND date(r.created_at) BETWEEN date(?) AND date(?) THEN 1 END) > 0
          OR COUNT(CASE WHEN r.checkin_status = 'checked_in' AND date(r.created_at) BETWEEN date(?) AND date(?) THEN 1 END) > 0
      ORDER BY registrations DESC, "checkedIn" DESC
      LIMIT 8
    `, [fromDate, toDate, fromDate, toDate, fromDate, toDate, fromDate, toDate]) as any[];

    const attendanceFormatted = attendanceComparison.map((row) => {
      const title = String(row.eventTitle ?? row.eventtitle ?? '');
      const regs = Number(row.registrations) || 0;
      const checked = Number(row.checkedIn ?? row.checkedin) || 0;
      return {
        ...row,
        eventTitle: title,
        cityName: String(row.cityName ?? row.cityname ?? ''),
        registrations: regs,
        checkedIn: checked,
        shortTitle: title.length > 22 ? title.slice(0, 20) + '…' : title,
        pendingArrival: Math.max(0, regs - checked),
      };
    });

    // BAR E: Partner Performance (Verified/Active Partners, Venues, Hosted Events, Real Coupon Redemptions)
    const partnerPerformance = await adapter.query(`
      SELECT
        p.id,
        p.business_name as "partnerName",
        p.city,
        p.verification_status as status,
        (SELECT COUNT(*) FROM venues v WHERE v.partner_id = p.id AND ${getVenuesExclusionSql('v')}) as "venuesCount",
        (SELECT COUNT(DISTINCT e.id)
         FROM events e
         JOIN venues v2 ON e.venue_id = v2.id
         WHERE v2.partner_id = p.id AND COALESCE(e.is_archived, 0) = 0 AND date(e.created_at) BETWEEN date(?) AND date(?) AND ${getEventsExclusionSql('e')}
        ) as "hostedEvents",
        (SELECT COUNT(*)
         FROM coupon_redemptions cr
         JOIN coupons cp ON cr.coupon_id = cp.id
         WHERE cp.partner_id = p.id AND date(cr.redeemed_at) BETWEEN date(?) AND date(?) AND ${getCouponsExclusionSql('cp')}
        ) as "couponRedemptions"
      FROM partner_accounts p
      WHERE p.verification_status IN ('Verified', 'Submitted', 'Under Review') AND ${getPartnersExclusionSql('p')}
      ORDER BY "couponRedemptions" DESC, "hostedEvents" DESC, "venuesCount" DESC
      LIMIT 8
    `, [fromDate, toDate, fromDate, toDate]) as any[];

    // LINE CHART: Merged Platform Activity Over Time
    const regSeries = await adapter.query(`
      SELECT ${bucketExpr('r.created_at')} as period,
        COUNT(CASE WHEN r.checkin_status != 'cancelled' THEN 1 END) as registrations,
        COUNT(CASE WHEN r.checkin_status = 'checked_in' THEN 1 END) as checkins
      FROM event_registrations r
      JOIN events e ON r.event_id = e.id
      JOIN users u ON r.user_id = u.id
      WHERE date(r.created_at) BETWEEN date(?) AND date(?)
        AND ${getEventsExclusionSql('e')}
        AND ${getUsersExclusionSql('u')}
      GROUP BY period
    `, [fromDate, toDate]) as { period: string; registrations: number; checkins: number }[];

    const publishedSeries = await adapter.query(`
      SELECT ${bucketExpr('e.created_at')} as period, COUNT(*) as "eventsPublished"
      FROM events e
      WHERE e.status IN ('published', 'live', 'completed')
        AND ${getEventsExclusionSql('e')}
        AND date(e.created_at) BETWEEN date(?) AND date(?)
      GROUP BY period
    `, [fromDate, toDate]) as { period: string; eventsPublished: number }[];

    const timelineMap = new Map<string, { period: string; newMembers: number; registrations: number; checkins: number; eventsPublished: number }>();
    const normalizePeriod = (p: any): string =>
      p instanceof Date ? p.toISOString().slice(0, 10) : String(p ?? '');
    const ensureBucket = (rawPeriod: any) => {
      const period = normalizePeriod(rawPeriod);
      if (!timelineMap.has(period)) {
        timelineMap.set(period, { period, newMembers: 0, registrations: 0, checkins: 0, eventsPublished: 0 });
      }
      return timelineMap.get(period)!;
    };
    for (const m of memberGrowth) ensureBucket(m.period).newMembers = Number(m.count) || 0;
    for (const r of regSeries) {
      const b = ensureBucket(r.period);
      b.registrations = Number(r.registrations) || 0;
      b.checkins = Number(r.checkins) || 0;
    }
    for (const p of publishedSeries) ensureBucket(p.period).eventsPublished = Number((p as any).eventsPublished ?? (p as any).eventspublished) || 0;

    const activityTimeline = Array.from(timelineMap.values()).sort((a, b) => a.period.localeCompare(b.period));

    const filteredSummary = {
      eventsCreated: eventGrowth.reduce((s, r) => s + Number(r.count || 0), 0),
      newMembers: memberGrowth.reduce((s, r) => s + Number(r.count || 0), 0),
      registrations: regSeries.reduce((s, r) => s + Number(r.registrations || 0), 0),
      verifiedCheckins: regSeries.reduce((s, r) => s + Number(r.checkins || 0), 0),
      activePartners: Number((await adapter.queryOne(`SELECT COUNT(*) as c FROM partner_accounts p WHERE p.verification_status = 'Verified' AND ${getPartnersExclusionSql('p')}`) as any)?.c || 0),
    };

    return res.json({
      success: true,
      period: { range, fromDate, toDate, label: periodLabel, groupByMonth },
      filteredSummary,
      charts: {
        eventCategoryDistribution,
        eventCityDistribution,
        registrationStatusDistribution,
        partnerStatusDistribution,
        eventGrowth,
        memberGrowth,
        cityEventComparison,
        attendanceComparison: attendanceFormatted,
        partnerPerformance: partnerPerformance.map((p) => {
          const pname = String(p.partnerName ?? p.partnername ?? '');
          return {
            ...p,
            partnerName: pname,
            venuesCount: Number(p.venuesCount ?? p.venuescount) || 0,
            hostedEvents: Number(p.hostedEvents ?? p.hostedevents) || 0,
            couponRedemptions: Number(p.couponRedemptions ?? p.couponredemptions) || 0,
            shortName: pname.length > 18 ? pname.slice(0, 16) + '…' : pname,
          };
        }),
        activityTimeline,
      },
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 2. EVENTS, REGISTRATIONS & CITIES MANAGEMENT
// =========================================================================

router.get('/events', requirePermission('events.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { status, city_id, search, include_test } = req.query as Record<string, string>;
    const allowTest = include_test === 'true';
    let query = `
      SELECT
        e.*,
        c.name as city_name,
        v.name as venue_name,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status != 'cancelled') as confirmed_count,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status = 'checked_in') as checked_in_count,
        (SELECT COUNT(*) FROM event_registrations WHERE event_id = e.id AND checkin_status = 'cancelled') as cancelled_count
      FROM events e
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      WHERE 1=1
        ${allowTest ? '' : `AND ${getEventsExclusionSql('e')}`}
    `;
    const params: any[] = [];
    if (status && status !== 'all') {
      if (status === 'archived') {
        query += ' AND e.is_archived = 1';
      } else {
        query += ' AND e.status = ? AND COALESCE(e.is_archived, 0) = 0';
        params.push(status);
      }
    }
    if (city_id && city_id !== 'all') {
      query += ' AND e.city_id = ?';
      params.push(city_id);
    }
    if (search && search.trim()) {
      query += ' AND (e.title LIKE ? OR e.category LIKE ? OR v.name LIKE ?)';
      const like = `%${search.trim()}%`;
      params.push(like, like, like);
    }
    query += ' ORDER BY COALESCE(e.is_archived, 0) ASC, e.created_at DESC';

    const events = await adapter.query(query, params) as any[];
    for (const ev of events) {
      ev.attendance_rate = ev.confirmed_count > 0 ? Math.round((ev.checked_in_count / ev.confirmed_count) * 100) : null;
      ev.capacity_utilization = ev.seats_total > 0 ? Math.round((ev.confirmed_count / ev.seats_total) * 100) : 0;
    }

    return res.json({ success: true, events });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/events', requirePermission('events.create'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const {
      title,
      description,
      image_url,
      category,
      city_id,
      venue_id,
      event_date,
      event_time,
      end_time,
      organizer_name,
      seats_total,
      registration_deadline,
      entry_fee,
      visibility,
      eligibility_requirements,
      status,
      is_flagship,
    } = req.body;

    if (!title || !city_id || !venue_id || !category || !event_date || !event_time) {
      return res.status(400).json({ error: 'Title, city, venue, category, date, and start time are required.' });
    }

    const imgCheck = validateSafeMediaUrl(image_url, 'Event Image URL');
    if (!imgCheck.valid) {
      return res.status(400).json({ error: imgCheck.error });
    }

    const venue = await adapter.queryOne(`SELECT id, COALESCE(status, 'active') as status FROM venues WHERE id = ? AND ${getVenuesExclusionSql('venues')}`, [venue_id]) as any;
    if (!venue) {
      return res.status(404).json({ error: 'Selected venue not found.' });
    }
    if (String(venue.status).toLowerCase() === 'archived') {
      return res.status(400).json({ error: 'Cannot schedule an event at an archived venue.' });
    }

    const normalizedVisibility = String(visibility || 'public').toLowerCase();
    if (!['public', 'private'].includes(normalizedVisibility)) {
      return res.status(400).json({ error: "Event visibility must be 'public' or 'private'." });
    }

    const desiredStatus = status || 'draft';
    if (['published', 'live'].includes(desiredStatus) && !hasPermission(req.user!.role, 'events.publish')) {
      return res.status(403).json({ error: 'Missing events.publish permission to publish events directly.' });
    }

    const eventId = 'evt_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
    await adapter.execute(`
      INSERT INTO events (
        id, city_id, venue_id, title, category, event_date, event_time, end_time,
        organizer_name, description, seats_total, registration_deadline, entry_fee,
        visibility, eligibility_requirements, status, is_flagship, image_url, created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [eventId,
      city_id,
      venue_id,
      title.trim(),
      category,
      event_date,
      event_time,
      end_time || '',
      organizer_name || req.user!.full_name,
      description || '',
      Number(seats_total) || 60,
      registration_deadline || null,
      entry_fee || 'Free Entry',
      normalizedVisibility,
      eligibility_requirements || '',
      desiredStatus,
      is_flagship ? 1 : 0,
      imgCheck.value || 'https://images.unsplash.com/photo-1540747913346-19e32dc3e97e?w=800',
      req.user!.id]);

    const created = await adapter.queryOne('SELECT * FROM events WHERE id = ?', [eventId]);
    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'EVENT_CREATED',
      entityType: 'event',
      entityId: eventId,
      afterData: { title, category, status: desiredStatus, city_id, venue_id },
    });

    return res.status(201).json({ success: true, event: created });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.put('/events/:id', requirePermission('events.edit'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const existing = await adapter.queryOne('SELECT * FROM events WHERE id = ?', [id]) as any;
    if (!existing || isTestEvent(existing)) return res.status(404).json({ error: 'Event not found' });

    const {
      title,
      description,
      image_url,
      category,
      city_id,
      venue_id,
      event_date,
      event_time,
      end_time,
      organizer_name,
      seats_total,
      registration_deadline,
      entry_fee,
      visibility,
      eligibility_requirements,
      status,
      is_archived,
      is_flagship,
    } = req.body;

    if (status && status !== existing.status && !hasPermission(req.user!.role, 'events.publish')) {
      return res.status(403).json({ error: 'Missing events.publish permission to change event publication status.' });
    }

    const imgCheck = validateSafeMediaUrl(image_url, 'Event Image URL');
    if (!imgCheck.valid) {
      return res.status(400).json({ error: imgCheck.error });
    }

    await adapter.execute(`
      UPDATE events
      SET title = COALESCE(?, title),
          description = COALESCE(?, description),
          image_url = COALESCE(?, image_url),
          category = COALESCE(?, category),
          city_id = COALESCE(?, city_id),
          venue_id = COALESCE(?, venue_id),
          event_date = COALESCE(?, event_date),
          event_time = COALESCE(?, event_time),
          end_time = COALESCE(?, end_time),
          organizer_name = COALESCE(?, organizer_name),
          seats_total = COALESCE(?, seats_total),
          registration_deadline = COALESCE(?, registration_deadline),
          entry_fee = COALESCE(?, entry_fee),
          visibility = COALESCE(?, visibility),
          eligibility_requirements = COALESCE(?, eligibility_requirements),
          status = COALESCE(?, status),
          is_archived = COALESCE(?, is_archived),
          is_flagship = COALESCE(?, is_flagship)
      WHERE id = ?
    `, [title,
      description,
      image_url,
      category,
      city_id,
      venue_id,
      event_date,
      event_time,
      end_time,
      organizer_name,
      seats_total !== undefined ? Number(seats_total) : null,
      registration_deadline,
      entry_fee,
      visibility,
      eligibility_requirements,
      status,
      is_archived !== undefined ? (is_archived ? 1 : 0) : null,
      is_flagship !== undefined ? (is_flagship ? 1 : 0) : null,
      id]);

    const updated = await adapter.queryOne('SELECT * FROM events WHERE id = ?', [id]) as any;
    const actionName =
      status === 'cancelled' ? 'EVENT_CANCELLED' :
      status === 'published' && existing.status !== 'published' ? 'EVENT_PUBLISHED' :
      is_archived ? 'EVENT_ARCHIVED' : 'EVENT_UPDATED';

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: actionName,
      entityType: 'event',
      entityId: id,
      beforeData: { status: existing.status, title: existing.title, seats_total: existing.seats_total },
      afterData: { status: updated.status, title: updated.title, seats_total: updated.seats_total },
    });

    return res.json({ success: true, event: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/events/:id/duplicate', requirePermission('events.create'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const src = await adapter.queryOne('SELECT * FROM events WHERE id = ?', [id]) as any;
    if (!src || isTestEvent(src)) return res.status(404).json({ error: 'Source event not found' });

    const newId = 'evt_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
    await adapter.execute(`
      INSERT INTO events (
        id, city_id, venue_id, title, category, event_date, event_time, end_time,
        organizer_name, description, seats_total, entry_fee, visibility,
        eligibility_requirements, status, is_flagship, image_url, created_by
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, ?, ?)
    `, [newId,
      src.city_id,
      src.venue_id,
      `${src.title} (Copy)`,
      src.category,
      src.event_date,
      src.event_time,
      src.end_time || '',
      src.organizer_name || 'STROOM Experiences',
      src.description,
      src.seats_total,
      src.entry_fee,
      src.visibility || 'public',
      src.eligibility_requirements || '',
      src.image_url,
      req.user!.id]);

    const dup = await adapter.queryOne('SELECT * FROM events WHERE id = ?', [newId]);
    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'EVENT_DUPLICATED',
      entityType: 'event',
      entityId: newId,
      details: { sourceEventId: id },
    });

    return res.status(201).json({ success: true, event: dup });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

async function inspectEventDependencies(eventId: string) {
  const adapter = getDatabaseAdapter();
  const registrationsTotal = Number((await adapter.queryOne('SELECT COUNT(*) as c FROM event_registrations WHERE event_id = ?', [eventId]) as any)?.c || 0);
  const activeRegistrations = Number((await adapter.queryOne("SELECT COUNT(*) as c FROM event_registrations WHERE event_id = ? AND checkin_status != 'cancelled'", [eventId]) as any)?.c || 0);
  const checkedInCount = Number((await adapter.queryOne("SELECT COUNT(*) as c FROM event_registrations WHERE event_id = ? AND checkin_status = 'checked_in'", [eventId]) as any)?.c || 0);
  const attendanceStamps = Number((await adapter.queryOne('SELECT COUNT(*) as c FROM passport_stamps WHERE event_id = ?', [eventId]) as any)?.c || 0);
  const paymentsCount = Number((await adapter.queryOne('SELECT COUNT(*) as c FROM payment_transactions WHERE event_id = ?', [eventId]) as any)?.c || 0);
  const collaborationsCount = Number((await adapter.queryOne('SELECT COUNT(*) as c FROM partner_collaborations WHERE event_id = ?', [eventId]) as any)?.c || 0);
  const venueBookingsCount = Number((await adapter.queryOne("SELECT COUNT(*) as c FROM venue_availability WHERE event_id = ? AND status = 'booked'", [eventId]) as any)?.c || 0);

  const hasProtectedDependencies =
    registrationsTotal > 0 ||
    checkedInCount > 0 ||
    attendanceStamps > 0 ||
    paymentsCount > 0 ||
    collaborationsCount > 0 ||
    venueBookingsCount > 0;

  return {
    registrationsTotal,
    activeRegistrations,
    checkedInCount,
    attendanceStamps,
    paymentsCount,
    collaborationsCount,
    venueBookingsCount,
    hasProtectedDependencies,
  };
}

router.get('/events/:id/dependencies', requirePermission('events.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const existing = await adapter.queryOne(`
      SELECT e.id, e.title, e.event_date, e.event_time, e.status, COALESCE(e.is_archived, 0) as is_archived, c.name as city_name
      FROM events e
      LEFT JOIN cities c ON e.city_id = c.id
      WHERE e.id = ?
        AND ${getEventsExclusionSql('e')}
    `, [id]) as any;

    if (!existing) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const deps = await inspectEventDependencies(id);
    const paymentsAuthorized = hasPermission(req.user!.role, 'payments.view');

    return res.json({
      success: true,
      event: existing,
      paymentsAuthorized,
      dependencies: {
        ...deps,
        paymentsCount: paymentsAuthorized ? deps.paymentsCount : null,
      },
      canDeletePermanently: !deps.hasProtectedDependencies && hasPermission(req.user!.role, 'events.delete'),
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.delete('/events/:id', requirePermission('events.delete'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const forcePermanent = req.query.forcePermanent === 'true' || req.body?.forcePermanent === true;
    const requestedMode = String(req.query.mode || req.body?.mode || '').toLowerCase(); // '', 'archive', 'cancel', 'delete'
    const reason = String(req.body?.reason || req.query.reason || '').trim() || undefined;

    const existing = await adapter.queryOne(`
      SELECT e.*, c.name as city_name
      FROM events e
      LEFT JOIN cities c ON e.city_id = c.id
      WHERE e.id = ?
        AND ${getEventsExclusionSql('e')}
    `, [id]) as any;

    if (!existing) {
      return res.status(404).json({ error: 'Event not found' });
    }

    const dependencies = await inspectEventDependencies(id);
    const { hasProtectedDependencies, registrationsTotal } = dependencies;
    const effectiveMode = forcePermanent ? 'delete' : requestedMode || (hasProtectedDependencies ? 'archive' : 'delete');

    if (effectiveMode === 'delete' && hasProtectedDependencies) {
      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'EVENT_PERMANENT_DELETE_BLOCKED',
        entityType: 'event',
        entityId: id,
        beforeData: { title: existing.title, status: existing.status, is_archived: existing.is_archived },
        details: { dependencies, reason },
        result: 'denied',
      });
      return res.status(409).json({
        error: 'Cannot permanently delete an event with associated registrations, attendance records, payments, or partner history. Use Archive Event or Cancel Event instead.',
        dependencies,
      });
    }

    if (effectiveMode === 'cancel') {
      if (existing.status === 'cancelled') {
        return res.json({
          success: true,
          action: 'cancelled',
          idempotent: true,
          message: `Event "${existing.title}" is already cancelled (all historical records preserved).`,
          event: existing,
          dependencies,
        });
      }

      const updated = await adapter.transaction(async (tx) => {
        await tx.execute("UPDATE events SET status = 'cancelled' WHERE id = ?", [id]);
        await recordAuditLog({
          actorId: req.user!.id,
          actorName: req.user!.full_name,
          actorRole: req.user!.role,
          action: 'EVENT_CANCELLED_SAFE',
          entityType: 'event',
          entityId: id,
          beforeData: { status: existing.status, is_archived: existing.is_archived },
          afterData: { status: 'cancelled', is_archived: existing.is_archived, reason, dependencies },
          result: 'success',
          throwOnError: true,
        });
        return await tx.queryOne('SELECT * FROM events WHERE id = ?', [id]);
      });

      return res.json({
        success: true,
        action: 'cancelled',
        message: `Event "${existing.title}" safely cancelled (all registrations, attendance, and payment records preserved).`,
        event: updated,
        dependencies,
      });
    }

    if (effectiveMode === 'archive') {
      const nextStatus = ['completed', 'cancelled'].includes(existing.status) ? existing.status : 'cancelled';
      if (existing.is_archived === 1 && existing.status === nextStatus) {
        return res.json({
          success: true,
          action: 'archived',
          idempotent: true,
          message: `Event "${existing.title}" is already archived (all historical records preserved).`,
          event: existing,
          dependencies,
        });
      }

      const updated = await adapter.transaction(async (tx) => {
        await tx.execute(`
          UPDATE events
          SET status = ?, is_archived = 1
          WHERE id = ?
        `, [nextStatus, id]);

        await recordAuditLog({
          actorId: req.user!.id,
          actorName: req.user!.full_name,
          actorRole: req.user!.role,
          action: 'EVENT_SOFT_DELETED_ARCHIVED',
          entityType: 'event',
          entityId: id,
          beforeData: { title: existing.title, status: existing.status, is_archived: existing.is_archived },
          afterData: { status: nextStatus, is_archived: 1, reason, dependencies },
          result: 'success',
          throwOnError: true,
        });
        return await tx.queryOne('SELECT * FROM events WHERE id = ?', [id]);
      });

      return res.json({
        success: true,
        action: 'archived',
        message: `Event "${existing.title}" safely archived (${registrationsTotal} registration(s) & historical records preserved).`,
        event: updated,
        dependencies,
      });
    }

    // effectiveMode === 'delete' and zero dependent records exist
    await adapter.transaction(async (tx) => {
      await tx.execute('DELETE FROM events WHERE id = ?', [id]);
      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'EVENT_PERMANENTLY_DELETED',
        entityType: 'event',
        entityId: id,
        beforeData: {
          title: existing.title,
          city_name: existing.city_name,
          event_date: existing.event_date,
          status: existing.status,
        },
        afterData: { deleted: true, reason },
        result: 'success',
        throwOnError: true,
      });
    });

    return res.json({
      success: true,
      action: 'deleted',
      deletedEventId: id,
      message: `Event "${existing.title}" has been permanently deleted.`,
      dependencies,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// EVENT SUBMISSIONS (COMMUNITY EXPERIENCE PROPOSALS)
// =========================================================================

router.get('/event-submissions', requirePermission('events.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { status, city, category, search } = req.query as Record<string, string>;

    let query = `
      SELECT
        s.*,
        u.full_name as submitter_user_name,
        u.email as submitter_user_email,
        r.full_name as reviewer_name
      FROM event_submissions s
      LEFT JOIN users u ON s.user_id = u.id
      LEFT JOIN users r ON s.reviewed_by = r.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (status && status !== 'all') {
      query += ` AND s.status = ?`;
      params.push(status.toUpperCase());
    }

    if (city && city !== 'all') {
      query += ` AND LOWER(s.city) = LOWER(?)`;
      params.push(city);
    }

    if (category && category !== 'all') {
      query += ` AND s.category = ?`;
      params.push(category);
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      query += ` AND (s.title LIKE ? OR s.organizer_name LIKE ? OR s.organizer_email LIKE ? OR s.organization_name LIKE ? OR s.id LIKE ?)`;
      params.push(q, q, q, q, q);
    }

    query += ` ORDER BY s.created_at DESC`;

    const submissions = await adapter.query(query, params);

    // Compute metrics
    const metricsResult = await adapter.queryOne<{
      total: number;
      pending: number;
      under_review: number;
      approved: number;
      rejected: number;
    }>(`
      SELECT
        COUNT(*) as total,
        COUNT(CASE WHEN status = 'PENDING' THEN 1 END) as pending,
        COUNT(CASE WHEN status = 'UNDER_REVIEW' THEN 1 END) as under_review,
        COUNT(CASE WHEN status = 'APPROVED' THEN 1 END) as approved,
        COUNT(CASE WHEN status = 'REJECTED' THEN 1 END) as rejected
      FROM event_submissions
    `);

    return res.json({
      success: true,
      submissions,
      metrics: metricsResult || { total: 0, pending: 0, under_review: 0, approved: 0, rejected: 0 }
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to fetch event submissions');
  }
});

router.get('/event-submissions/:id', requirePermission('events.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;

    const submission = await adapter.queryOne(`
      SELECT
        s.*,
        u.full_name as submitter_user_name,
        u.email as submitter_user_email,
        r.full_name as reviewer_name
      FROM event_submissions s
      LEFT JOIN users u ON s.user_id = u.id
      LEFT JOIN users r ON s.reviewed_by = r.id
      WHERE s.id = ?
    `, [id]);

    if (!submission) {
      return res.status(404).json({ error: 'Event submission not found' });
    }

    return res.json({ success: true, submission });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to fetch submission details');
  }
});

router.patch('/event-submissions/:id/status', requirePermission('events.edit'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { status, admin_notes } = req.body;

    const validStatuses = ['PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'];
    if (!status || !validStatuses.includes(status.toUpperCase())) {
      return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }

    const existing = await adapter.queryOne<any>('SELECT * FROM event_submissions WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ error: 'Event submission not found' });
    }

    const normalizedStatus = status.toUpperCase();
    const now = new Date().toISOString();

    await adapter.execute(`
      UPDATE event_submissions
      SET
        status = ?,
        admin_notes = COALESCE(?, admin_notes),
        reviewed_by = ?,
        reviewed_at = ?,
        updated_at = ?
      WHERE id = ?
    `, [
      normalizedStatus,
      admin_notes !== undefined ? admin_notes : null,
      req.user!.id,
      now,
      now,
      id
    ]);

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'EVENT_SUBMISSION_STATUS_UPDATED',
      entityType: 'event_submission',
      entityId: id,
      beforeData: { status: existing.status, admin_notes: existing.admin_notes },
      afterData: { status: normalizedStatus, admin_notes: admin_notes !== undefined ? admin_notes : existing.admin_notes },
      result: 'success'
    });

    const updated = await adapter.queryOne(`
      SELECT
        s.*,
        u.full_name as submitter_user_name,
        u.email as submitter_user_email,
        r.full_name as reviewer_name
      FROM event_submissions s
      LEFT JOIN users u ON s.user_id = u.id
      LEFT JOIN users r ON s.reviewed_by = r.id
      WHERE s.id = ?
    `, [id]);

    return res.json({
      success: true,
      message: `Submission status successfully updated to ${normalizedStatus}`,
      submission: updated
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to update submission status');
  }
});

router.get('/registrations', requirePermission('events.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { event_id, status, search, include_test } = req.query as Record<string, string>;
    const allowTest = include_test === 'true';
    let query = `
      SELECT
        r.*,
        u.full_name as participant_name,
        u.email as participant_email,
        u.member_id as participant_member_id,
        e.title as event_title,
        e.event_date,
        pt.status as payment_status,
        pt.amount as payment_amount
      FROM event_registrations r
      JOIN users u ON r.user_id = u.id
      JOIN events e ON r.event_id = e.id
      LEFT JOIN payment_transactions pt ON pt.registration_id = r.id
      WHERE 1=1
        ${allowTest ? '' : `AND ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}`}
    `;
    const params: any[] = [];
    if (event_id && event_id !== 'all') {
      query += ' AND r.event_id = ?';
      params.push(event_id);
    }
    if (status && status !== 'all') {
      query += ' AND r.checkin_status = ?';
      params.push(status);
    }
    if (search && search.trim()) {
      const like = `%${search.trim()}%`;
      query += ' AND (u.full_name LIKE ? OR r.pass_code LIKE ? OR r.id LIKE ? OR e.title LIKE ?)';
      params.push(like, like, like, like);
    }
    query += ' ORDER BY r.created_at DESC LIMIT 200';

    const registrations = await adapter.query(query, params);
    return res.json({ success: true, registrations });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.patch('/registrations/:id', requirePermission('registrations.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { checkin_status, seat_tier } = req.body;
    const reg = await adapter.queryOne('SELECT * FROM event_registrations WHERE id = ?', [id]) as any;
    if (!reg) return res.status(404).json({ error: 'Registration not found' });

    const paidTx = await adapter.queryOne("SELECT * FROM payment_transactions WHERE registration_id = ? AND status = 'Successful'", [id]);
    if (paidTx && checkin_status === 'cancelled') {
      return res.status(400).json({ error: 'Cannot cancel a registration linked to a settled payment directly; issue a refund via Payments first.' });
    }

    await adapter.transaction(async (tx) => {
      if (checkin_status && ['confirmed', 'cancelled'].includes(checkin_status)) {
        if (checkin_status === 'cancelled' && reg.checkin_status !== 'cancelled') {
          await tx.execute('UPDATE events SET seats_booked = CASE WHEN seats_booked > 0 THEN seats_booked - 1 ELSE 0 END WHERE id = ?', [reg.event_id]);
        } else if (checkin_status === 'confirmed' && reg.checkin_status === 'cancelled') {
          await tx.execute('UPDATE events SET seats_booked = seats_booked + 1 WHERE id = ?', [reg.event_id]);
        }
        await tx.execute('UPDATE event_registrations SET checkin_status = ? WHERE id = ?', [checkin_status, id]);
      }
      if (seat_tier) {
        await tx.execute('UPDATE event_registrations SET seat_tier = ? WHERE id = ?', [seat_tier, id]);
      }
    });

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'REGISTRATION_UPDATED',
      entityType: 'registration',
      entityId: id,
      beforeData: { checkin_status: reg.checkin_status, seat_tier: reg.seat_tier },
      afterData: { checkin_status: checkin_status || reg.checkin_status, seat_tier: seat_tier || reg.seat_tier },
    });

    const updated = await adapter.queryOne('SELECT * FROM event_registrations WHERE id = ?', [id]);
    return res.json({ success: true, registration: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// Cities CRUD
router.get('/cities', requirePermission('events.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { include_test } = req.query as Record<string, string>;
    const allowTest = include_test === 'true';
    const cities = await adapter.query(`
      SELECT
        c.*,
        (SELECT COUNT(*) FROM events e WHERE e.city_id = c.id ${allowTest ? '' : `AND ${getEventsExclusionSql('e')}`}) as events_count,
        (SELECT COUNT(*) FROM communities comm WHERE comm.city_id = c.id ${allowTest ? '' : `AND ${getCommunitiesExclusionSql('comm')}`}) as communities_count
      FROM cities c
      ${allowTest ? '' : `WHERE c.is_active = 1 AND c.name NOT LIKE '%Test%' AND c.id NOT LIKE '%test%'`}
      ORDER BY c.is_featured DESC, c.launch_order ASC, c.name ASC
    `);
    return res.json({ success: true, cities });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/cities', requirePermission('cities.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { name, state, tagline, description, image_url, is_featured, is_active } = req.body;
    if (!name || !state) return res.status(400).json({ error: 'City name and state are required' });

    const dup = await adapter.queryOne('SELECT id FROM cities WHERE LOWER(name) = LOWER(?)', [name.trim()]);
    if (dup) return res.status(409).json({ error: `City ${name} already exists.` });

    const imgCheck = validateSafeMediaUrl(image_url, 'City Image URL');
    if (!imgCheck.valid) return res.status(400).json({ error: imgCheck.error });

    const id = 'city_' + name.trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 6);
    await adapter.execute(`
      INSERT INTO cities (id, name, state, is_active, launch_order, tagline, description, image_url, is_featured)
      VALUES (?, ?, ?, ?, 10, ?, ?, ?, ?)
    `, [id, name.trim(), state.trim(), is_active !== false ? 1 : 0, tagline || '', description || '', imgCheck.value || '', is_featured ? 1 : 0]);

    const city = await adapter.queryOne('SELECT * FROM cities WHERE id = ?', [id]);
    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'CITY_CREATED',
      entityType: 'city',
      entityId: id,
      afterData: { name, state },
    });

    return res.status(201).json({ success: true, city });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.put('/cities/:id', requirePermission('cities.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const existing = await adapter.queryOne('SELECT * FROM cities WHERE id = ?', [id]) as any;
    if (!existing) return res.status(404).json({ error: 'City not found' });

    const { name, state, tagline, description, image_url, is_featured, is_active } = req.body;
    const imgCheck = validateSafeMediaUrl(image_url, 'City Image URL');
    if (!imgCheck.valid) return res.status(400).json({ error: imgCheck.error });

    await adapter.execute(`
      UPDATE cities
      SET name = COALESCE(?, name),
          state = COALESCE(?, state),
          tagline = COALESCE(?, tagline),
          description = COALESCE(?, description),
          image_url = COALESCE(?, image_url),
          is_featured = COALESCE(?, is_featured),
          is_active = COALESCE(?, is_active)
      WHERE id = ?
    `, [name,
      state,
      tagline,
      description,
      imgCheck.value ?? null,
      is_featured !== undefined ? (is_featured ? 1 : 0) : null,
      is_active !== undefined ? (is_active ? 1 : 0) : null,
      id]);

    const updated = await adapter.queryOne('SELECT * FROM cities WHERE id = ?', [id]);
    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'CITY_UPDATED',
      entityType: 'city',
      entityId: id,
      beforeData: { is_active: existing.is_active, is_featured: existing.is_featured },
      afterData: { is_active, is_featured },
    });

    return res.json({ success: true, city: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 3. MEMBERS, ROLES & GRANULAR PERMISSIONS
// =========================================================================

router.get('/members-directory', requirePermission('members.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { search, city, role, status, sort = 'created_at', page = '1', limit = '25', include_test } = req.query as Record<string, string>;
    const allowTest = include_test === 'true';
    const canSeeEmail = hasPermission(req.user!.role, 'members.manage') || ['super_admin', 'admin', 'platform_admin'].includes(req.user!.role);

    let where = ` WHERE 1=1 ${allowTest ? '' : `AND ${getUsersExclusionSql('u')}`}`;
    const params: any[] = [];
    if (search && search.trim()) {
      const like = `%${search.trim()}%`;
      where += ' AND (u.full_name LIKE ? OR u.email LIKE ? OR u.member_id LIKE ?)';
      params.push(like, like, like);
    }
    if (city && city !== 'all') {
      where += ' AND u.city = ?';
      params.push(city);
    }
    if (role && role !== 'all') {
      where += ' AND u.role = ?';
      params.push(role);
    }
    if (status && status !== 'all') {
      where += ' AND COALESCE(u.account_status, \'active\') = ?';
      params.push(status);
    }

    const total = Number((await adapter.queryOne(`SELECT COUNT(*) as c FROM users u ${where}`, params) as any)?.c || 0);
    const p = Math.max(1, Number(page) || 1);
    const l = Math.min(100, Math.max(1, Number(limit) || 25));
    const offset = (p - 1) * l;

    const orderExpr = sort === 'name' ? 'u.full_name ASC' : sort === 'attendance' ? 'attended_count DESC' : 'u.created_at DESC';

    const rows = await adapter.query(`
      SELECT
        u.id, u.full_name, u.display_name, u.avatar_url, u.email, u.role, u.member_id,
        u.city, COALESCE(u.account_status, 'active') as account_status, u.onboarding_status, u.created_at,
        (SELECT COUNT(*) FROM event_registrations WHERE user_id = u.id) as registrations_count,
        (SELECT COUNT(*) FROM passport_stamps WHERE user_id = u.id) as attended_count,
        (SELECT COUNT(*) FROM community_members WHERE user_id = u.id) as communities_count
      FROM users u
      ${where}
      ORDER BY ${orderExpr}
      LIMIT ? OFFSET ?
    `, [...params, l, offset]) as any[];

    const members = rows.map((m) => ({
      ...m,
      email: canSeeEmail ? m.email : '[Restricted]',
    }));

    return res.json({ success: true, members, total, page: p, limit: l });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.patch('/members/:id/status', requirePermission('members.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { account_status, reason } = req.body;
    if (!['active', 'suspended'].includes(account_status)) {
      return res.status(400).json({ error: 'Invalid account_status (must be active or suspended)' });
    }
    if (id === req.user!.id) {
      return res.status(400).json({ error: 'Cannot suspend or modify your own active administrator account' });
    }

    if (config.useD1AuthBridge) {
      const bridgeRes = await d1BridgeClient.changeAccountStatus(id, account_status, {
        id: req.user!.id,
        role: req.user!.role,
      });

      if (!bridgeRes.success) {
        return res.status(400).json({ error: bridgeRes.error || 'Failed to update member status via D1 bridge' });
      }

      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: account_status === 'suspended' ? 'MEMBER_SUSPENDED' : 'MEMBER_REACTIVATED',
        entityType: 'user',
        entityId: id,
        afterData: { account_status, reason },
      });

      return res.json({ success: true, memberId: id, account_status });
    }

    const target = await adapter.queryOne('SELECT id, full_name, role, COALESCE(account_status, \'active\') as account_status FROM users WHERE id = ?', [id]) as any;
    if (!target) return res.status(404).json({ error: 'Member not found' });

    if (PRIVILEGED_ROLES.includes(target.role) && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only a Super Admin can suspend or reactivate privileged admin accounts.' });
    }

    await adapter.execute(
      account_status === 'suspended'
        ? 'UPDATE users SET account_status = ?, token_version = COALESCE(token_version, 0) + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?'
        : 'UPDATE users SET account_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [account_status, id]
    );

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: account_status === 'suspended' ? 'MEMBER_SUSPENDED' : 'MEMBER_REACTIVATED',
      entityType: 'user',
      entityId: id,
      beforeData: { account_status: target.account_status },
      afterData: { account_status, reason },
    });

    return res.json({ success: true, memberId: id, account_status });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.patch('/members/:id/role', requirePermission('roles.assign'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { role } = req.body;
    const validRoles = Object.keys(ROLE_PERMISSIONS);
    if (!validRoles.includes(role)) {
      return res.status(400).json({ error: 'Invalid role key' });
    }

    if (id === req.user!.id) {
      return res.status(400).json({ error: 'Cannot alter your own administrative role.' });
    }

    if (config.useD1AuthBridge) {
      // Strict Privilege Escalation Prevention
      if (PRIVILEGED_ROLES.includes(role) && req.user!.role !== 'super_admin') {
        await recordAuditLog({
          actorId: req.user!.id,
          actorName: req.user!.full_name,
          actorRole: req.user!.role,
          action: 'PRIVILEGE_ESCALATION_BLOCKED',
          entityType: 'user',
          entityId: id,
          details: { attemptedRole: role },
          result: 'denied',
        });
        return res.status(403).json({ error: 'Forbidden: Only Super Admins can assign or modify privileged Admin roles.' });
      }

      const bridgeRes = await d1BridgeClient.updateUserRole(id, role, {
        id: req.user!.id,
        role: req.user!.role,
      });

      if (!bridgeRes.success) {
        return res.status(400).json({ error: bridgeRes.error || 'Failed to update member role via D1 bridge' });
      }

      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'MEMBER_ROLE_CHANGED',
        entityType: 'user',
        entityId: id,
        afterData: { role },
      });

      return res.json({ success: true, memberId: id, role });
    }

    const target = await adapter.queryOne('SELECT id, full_name, role FROM users WHERE id = ?', [id]) as any;
    if (!target) return res.status(404).json({ error: 'Member not found' });

    // Strict Privilege Escalation Prevention
    if ((PRIVILEGED_ROLES.includes(role) || PRIVILEGED_ROLES.includes(target.role)) && req.user!.role !== 'super_admin') {
      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'PRIVILEGE_ESCALATION_BLOCKED',
        entityType: 'user',
        entityId: id,
        details: { attemptedRole: role, currentTargetRole: target.role },
        result: 'denied',
      });
      return res.status(403).json({ error: 'Forbidden: Only Super Admins can assign or modify privileged Admin roles.' });
    }

    await adapter.execute("UPDATE users SET role = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [role, id]);

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'MEMBER_ROLE_CHANGED',
      entityType: 'user',
      entityId: id,
      beforeData: { role: target.role },
      afterData: { role },
    });

    return res.json({ success: true, memberId: id, role });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.get('/roles-matrix', requirePermission('overview.view'), async (req: AuthRequest, res: Response) => {
  return res.json({
    success: true,
    matrix: ROLE_PERMISSIONS,
  });
});

// =========================================================================
// 4. COMMUNITY MANAGEMENT
// =========================================================================

router.get('/communities', requirePermission('communities.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const rawCommunities = await adapter.query(`
      SELECT
        comm.*,
        c.name as city_name,
        (SELECT COUNT(*) FROM community_members cm JOIN users u ON cm.user_id = u.id WHERE cm.community_id = comm.id AND ${getUsersExclusionSql('u')}) as real_joined_count,
        (SELECT COUNT(*) FROM community_members cm JOIN users u ON cm.user_id = u.id WHERE cm.community_id = comm.id AND ${getUsersExclusionSql('u')}) as total_members,
        (SELECT COUNT(*) FROM events e WHERE e.city_id = comm.city_id AND e.status IN ('published', 'live') AND ${getEventsExclusionSql('e')}) as upcoming_events_count
      FROM communities comm
      JOIN cities c ON comm.city_id = c.id
      WHERE ${getCommunitiesExclusionSql('comm')}
      ORDER BY comm.created_at DESC
    `) as any[];
    const communities = rawCommunities.map((c) => ({
      ...c,
      image_url: repairCommunityImageUrl(c.image_url),
      member_count: Number(c.total_members) || 0,
    }));
    return res.json({ success: true, communities });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/communities', requirePermission('communities.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { name, city_id, category, description, image_url, organizer_name, organizer_role, meeting_schedule, guidelines, status } = req.body;
    if (!name || !city_id || !category) {
      return res.status(400).json({ error: 'Community name, city, and category are required' });
    }
    const imgCheck = validateSafeMediaUrl(image_url, 'Community Image URL');
    if (!imgCheck.valid) return res.status(400).json({ error: imgCheck.error });

    const id = 'comm_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const slug = `${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString().slice(-4)}`;

    await adapter.execute(`
      INSERT INTO communities (
        id, name, slug, city_id, category, description, image_url,
        organizer_name, organizer_role, organizer_avatar, member_count,
        meeting_schedule, guidelines, status, manager_user_id
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `, [id,
      name.trim(),
      slug,
      city_id,
      category,
      description || '',
      imgCheck.value || 'https://images.unsplash.com/photo-1511578314322-379afb476865?w=800',
      organizer_name || req.user!.full_name,
      organizer_role || 'Community Manager',
      'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=400',
      meeting_schedule || 'Every Weekend',
      guidelines || 'Respect all members and foster authentic real-world conversations.',
      status || 'published',
      req.user!.id]);

    const community = await adapter.queryOne('SELECT * FROM communities WHERE id = ?', [id]);
    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'COMMUNITY_CREATED',
      entityType: 'community',
      entityId: id,
      afterData: { name, city_id, category },
    });

    return res.status(201).json({ success: true, community });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.put('/communities/:id', requirePermission('communities.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const existing = await adapter.queryOne('SELECT * FROM communities WHERE id = ?', [id]) as any;
    if (!existing) return res.status(404).json({ error: 'Community not found' });

    const { name, city_id, category, description, image_url, organizer_name, organizer_avatar, meeting_schedule, guidelines, status } = req.body;
    const imgCheck = validateSafeMediaUrl(image_url, 'Community Image URL');
    if (!imgCheck.valid) return res.status(400).json({ error: imgCheck.error });
    const avatarCheck = validateSafeMediaUrl(organizer_avatar, 'Organizer Avatar URL');
    if (!avatarCheck.valid) return res.status(400).json({ error: avatarCheck.error });

    await adapter.execute(`
      UPDATE communities
      SET name = COALESCE(?, name),
          city_id = COALESCE(?, city_id),
          category = COALESCE(?, category),
          description = COALESCE(?, description),
          image_url = COALESCE(?, image_url),
          organizer_name = COALESCE(?, organizer_name),
          organizer_avatar = COALESCE(?, organizer_avatar),
          meeting_schedule = COALESCE(?, meeting_schedule),
          guidelines = COALESCE(?, guidelines),
          status = COALESCE(?, status)
      WHERE id = ?
    `, [name, city_id, category, description, imgCheck.value ?? null, organizer_name, avatarCheck.value ?? null, meeting_schedule, guidelines, status, id]);

    const updated = await adapter.queryOne('SELECT * FROM communities WHERE id = ?', [id]);
    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'COMMUNITY_UPDATED',
      entityType: 'community',
      entityId: id,
      beforeData: { status: existing.status, name: existing.name },
      afterData: { status: status || existing.status, name: name || existing.name },
    });

    return res.json({ success: true, community: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.get('/communities/:id/members', requirePermission('communities.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const members = await adapter.query(`
      SELECT cm.id, cm.role as community_role, cm.joined_at, u.id as user_id, u.full_name, u.member_id, u.city
      FROM community_members cm
      JOIN users u ON cm.user_id = u.id
      WHERE cm.community_id = ?
        AND ${getUsersExclusionSql('u')}
      ORDER BY cm.joined_at DESC
    `, [id]);
    return res.json({ success: true, members });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 5. CENTRALIZED VENUE MANAGEMENT
// =========================================================================

async function inspectVenueDependencies(venueId: string) {
  const adapter = getDatabaseAdapter();
  const eventsCount = Number(((await adapter.queryOne('SELECT COUNT(*) as c FROM events WHERE venue_id = ?', [venueId])) as any)?.c || 0);
  const activeEventsCount = Number(((await adapter.queryOne(
    `SELECT COUNT(*) as c FROM events WHERE venue_id = ? AND status IN ('published', 'live') AND COALESCE(is_archived, 0) = 0`,
    [venueId]
  )) as any)?.c || 0);
  const couponsCount = Number(((await adapter.queryOne('SELECT COUNT(*) as c FROM coupons WHERE venue_id = ?', [venueId])) as any)?.c || 0);
  const availabilityCount = Number(((await adapter.queryOne('SELECT COUNT(*) as c FROM venue_availability WHERE venue_id = ?', [venueId])) as any)?.c || 0);
  const proposalsCount = Number(((await adapter.queryOne('SELECT COUNT(*) as c FROM partner_proposals WHERE venue_id = ?', [venueId])) as any)?.c || 0);
  const collaborationsCount = Number(((await adapter.queryOne('SELECT COUNT(*) as c FROM partner_collaborations WHERE venue_id = ?', [venueId])) as any)?.c || 0);

  const hasProtectedDependencies =
    eventsCount > 0 ||
    couponsCount > 0 ||
    availabilityCount > 0 ||
    proposalsCount > 0 ||
    collaborationsCount > 0;

  return {
    eventsCount,
    activeEventsCount,
    couponsCount,
    availabilityCount,
    proposalsCount,
    collaborationsCount,
    hasProtectedDependencies,
  };
}

router.get('/venues', requirePermission('venues.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { status } = req.query as Record<string, string>;
    let query = `
      SELECT
        v.*,
        COALESCE(v.status, 'active') as status,
        c.name as city_name,
        p.business_name as partner_name,
        p.verification_status as partner_status,
        (SELECT COUNT(*) FROM events e WHERE e.venue_id = v.id AND e.status IN ('published', 'live') AND COALESCE(e.is_archived, 0) = 0 AND ${getEventsExclusionSql('e')}) as upcoming_events_count,
        (SELECT COUNT(*) FROM events e WHERE e.venue_id = v.id AND ${getEventsExclusionSql('e')}) as total_events_count,
        (SELECT COUNT(*) FROM coupons cp WHERE cp.venue_id = v.id AND ${getCouponsExclusionSql('cp')}) as total_coupons_count,
        (SELECT COUNT(*) FROM venue_availability WHERE venue_id = v.id AND status = 'available') as open_slots_count
      FROM venues v
      JOIN cities c ON v.city_id = c.id
      LEFT JOIN partner_accounts p ON v.partner_id = p.id
      WHERE ${getVenuesExclusionSql('v')}
    `;
    const params: any[] = [];
    if (status && status !== 'all') {
      query += ` AND COALESCE(v.status, 'active') = ?`;
      params.push(status);
    }
    query += ` ORDER BY CASE COALESCE(v.status, 'active') WHEN 'archived' THEN 2 WHEN 'inactive' THEN 1 ELSE 0 END ASC, v.is_verified DESC, v.created_at DESC`;
    const venues = await adapter.query(query, params);
    return res.json({ success: true, venues });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/venues', requirePermission('venues.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const {
      name,
      city_id,
      city,
      area,
      address,
      capacity,
      partner_type,
      partner_id,
      contact_name,
      contact_email,
      contact_phone,
      partnership_tier,
      is_verified,
      operating_hours,
      accessibility_info,
      maps_url,
      photos,
      facilities,
      event_spaces,
    } = req.body;

    if (!name || !String(name).trim() || (!city_id && !city) || !address || !String(address).trim()) {
      return res.status(400).json({ error: 'Venue name, city, and address are required.' });
    }

    const cityLookup = String(city_id || city).trim();
    const cityRow = await adapter.queryOne(
      'SELECT id, name FROM cities WHERE id = ? OR LOWER(name) = LOWER(?)',
      [cityLookup, cityLookup]
    ) as { id: string; name: string } | undefined;
    if (!cityRow) {
      return res.status(400).json({ error: 'Selected city was not found.' });
    }

    const mapsCheck = validateSafeMediaUrl(maps_url, 'Google Maps URL');
    if (!mapsCheck.valid) {
      return res.status(400).json({ error: mapsCheck.error });
    }

    let linkedPartner: any = null;
    if (partner_id) {
      linkedPartner = await adapter.queryOne('SELECT id, contact_person, contact_email, contact_phone, partnership_tier FROM partner_accounts WHERE id = ?', [partner_id]);
      if (!linkedPartner) {
        return res.status(404).json({ error: 'Linked partner account not found.' });
      }
    }

    const parsedCap = capacity !== undefined ? Number(capacity) : 60;
    if (!Number.isFinite(parsedCap) || parsedCap < 1 || parsedCap > 50000) {
      return res.status(400).json({ error: 'Venue capacity must be a positive integer.' });
    }

    const venueId = 'ven_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const verifiedFlag = is_verified === false || is_verified === 0 ? 0 : 1;

    await adapter.transaction(async (tx) => {
      await tx.execute(`
        INSERT INTO venues (
          id, city_id, partner_id, name, area, address, capacity, partner_type,
          contact_name, contact_email, contact_phone, is_verified, partnership_tier,
          photos_json, facilities_json, event_spaces_json, operating_hours, accessibility_info, maps_url, status
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
      `, [
        venueId,
        cityRow.id,
        linkedPartner ? linkedPartner.id : null,
        String(name).trim(),
        String(area || cityRow.name).trim(),
        String(address).trim(),
        Math.round(parsedCap),
        String(partner_type || 'cafe').trim(),
        String(contact_name || linkedPartner?.contact_person || req.user!.full_name).trim(),
        String(contact_email || linkedPartner?.contact_email || req.user!.email).trim(),
        String(contact_phone || linkedPartner?.contact_phone || '').trim(),
        verifiedFlag,
        String(partnership_tier || linkedPartner?.partnership_tier || 'Community Partner').trim(),
        JSON.stringify(Array.isArray(photos) ? photos : []),
        JSON.stringify(Array.isArray(facilities) ? facilities : []),
        JSON.stringify(Array.isArray(event_spaces) ? event_spaces : []),
        String(operating_hours || '09:00 AM - 11:00 PM').trim(),
        String(accessibility_info || 'Standard ground entrance').trim(),
        mapsCheck.value || '',
      ]);

      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'VENUE_CREATED',
        entityType: 'venue',
        entityId: venueId,
        afterData: { name: String(name).trim(), city_id: cityRow.id, partner_id: linkedPartner?.id || null, is_verified: verifiedFlag, status: 'active' },
        throwOnError: true,
      });
    });

    const created = await adapter.queryOne(
      `SELECT v.*, COALESCE(v.status, 'active') as status, c.name as city_name FROM venues v JOIN cities c ON v.city_id = c.id WHERE v.id = ?`,
      [venueId]
    );
    return res.status(201).json({ success: true, venue: created });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.put('/venues/:id', requirePermission('venues.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const existing = await adapter.queryOne(`SELECT * FROM venues v WHERE v.id = ? AND ${getVenuesExclusionSql('v')}`, [id]) as any;
    if (!existing) return res.status(404).json({ error: 'Venue not found' });

    const {
      name,
      city_id,
      area,
      address,
      capacity,
      partner_type,
      contact_name,
      contact_email,
      contact_phone,
      partnership_tier,
      is_verified,
      status,
      operating_hours,
      accessibility_info,
      maps_url,
    } = req.body;

    const mapsCheck = validateSafeMediaUrl(maps_url, 'Google Maps URL');
    if (!mapsCheck.valid) return res.status(400).json({ error: mapsCheck.error });

    if (status && !['active', 'inactive', 'archived'].includes(String(status))) {
      return res.status(400).json({ error: "Status must be 'active', 'inactive', or 'archived'." });
    }

    await adapter.transaction(async (tx) => {
      await tx.execute(`
        UPDATE venues
        SET name = COALESCE(?, name),
            city_id = COALESCE(?, city_id),
            area = COALESCE(?, area),
            address = COALESCE(?, address),
            capacity = COALESCE(?, capacity),
            partner_type = COALESCE(?, partner_type),
            contact_name = COALESCE(?, contact_name),
            contact_email = COALESCE(?, contact_email),
            contact_phone = COALESCE(?, contact_phone),
            partnership_tier = COALESCE(?, partnership_tier),
            is_verified = COALESCE(?, is_verified),
            status = COALESCE(?, status),
            operating_hours = COALESCE(?, operating_hours),
            accessibility_info = COALESCE(?, accessibility_info),
            maps_url = COALESCE(?, maps_url)
        WHERE id = ?
      `, [
        name !== undefined ? String(name).trim() : null,
        city_id || null,
        area !== undefined ? String(area).trim() : null,
        address !== undefined ? String(address).trim() : null,
        capacity !== undefined ? Number(capacity) : null,
        partner_type || null,
        contact_name || null,
        contact_email || null,
        contact_phone || null,
        partnership_tier || null,
        is_verified !== undefined ? (is_verified ? 1 : 0) : null,
        status || null,
        operating_hours || null,
        accessibility_info || null,
        mapsCheck.value ?? null,
        id,
      ]);

      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: status === 'archived' ? 'VENUE_ARCHIVED' : status === 'inactive' ? 'VENUE_DEACTIVATED' : 'VENUE_UPDATED',
        entityType: 'venue',
        entityId: id,
        beforeData: { name: existing.name, status: existing.status, is_verified: existing.is_verified },
        afterData: { name: name || existing.name, status: status || existing.status, is_verified: is_verified !== undefined ? (is_verified ? 1 : 0) : existing.is_verified },
        throwOnError: true,
      });
    });

    const updated = await adapter.queryOne(
      `SELECT v.*, COALESCE(v.status, 'active') as status, c.name as city_name FROM venues v JOIN cities c ON v.city_id = c.id WHERE v.id = ?`,
      [id]
    );
    return res.json({ success: true, venue: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.patch('/venues/:id/verify', requirePermission('venues.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { is_verified, status } = req.body;
    const venue = await adapter.queryOne(`SELECT * FROM venues v WHERE v.id = ? AND ${getVenuesExclusionSql('v')}`, [id]) as any;
    if (!venue) return res.status(404).json({ error: 'Venue not found' });

    await adapter.execute(`
      UPDATE venues
      SET is_verified = COALESCE(?, is_verified),
          status = COALESCE(?, status)
      WHERE id = ?
    `, [is_verified !== undefined ? (is_verified ? 1 : 0) : null, status || null, id]);

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: is_verified ? 'VENUE_APPROVED' : 'VENUE_UPDATED',
      entityType: 'venue',
      entityId: id,
      beforeData: { is_verified: venue.is_verified, status: venue.status },
      afterData: { is_verified, status },
    });

    const updated = await adapter.queryOne('SELECT * FROM venues WHERE id = ?', [id]);
    return res.json({ success: true, venue: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.get('/venues/:id/dependencies', requirePermission('venues.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const existing = await adapter.queryOne(`SELECT id, name, COALESCE(status, 'active') as status, is_verified FROM venues v WHERE v.id = ? AND ${getVenuesExclusionSql('v')}`, [id]) as any;
    if (!existing) return res.status(404).json({ error: 'Venue not found' });

    const dependencies = await inspectVenueDependencies(id);
    return res.json({
      success: true,
      venue: existing,
      canDeletePermanently: !dependencies.hasProtectedDependencies,
      dependencies,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.delete('/venues/:id', requirePermission('venues.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const forcePermanent = req.query.forcePermanent === 'true' || req.body?.forcePermanent === true;
    const requestedMode = String(req.query.mode || req.body?.mode || '').toLowerCase(); // '', 'archive', 'deactivate', 'delete'
    const reason = String(req.body?.reason || req.query.reason || '').trim() || undefined;

    const existing = await adapter.queryOne(`SELECT v.* FROM venues v WHERE v.id = ? AND ${getVenuesExclusionSql('v')}`, [id]) as any;
    if (!existing) return res.status(404).json({ error: 'Venue not found' });

    const dependencies = await inspectVenueDependencies(id);
    const effectiveMode = forcePermanent
      ? 'delete'
      : requestedMode || (dependencies.hasProtectedDependencies ? 'archive' : 'delete');

    if (!['archive', 'deactivate', 'delete'].includes(effectiveMode)) {
      return res.status(400).json({ error: "Invalid deletion mode. Use 'archive', 'deactivate', or 'delete'." });
    }

    if (effectiveMode === 'delete' && dependencies.hasProtectedDependencies) {
      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'VENUE_PERMANENT_DELETE_BLOCKED',
        entityType: 'venue',
        entityId: id,
        beforeData: { name: existing.name, status: existing.status, is_verified: existing.is_verified },
        details: { dependencies, reason },
        result: 'denied',
      });
      return res.status(409).json({
        error: 'Cannot permanently delete a venue with associated events, coupons, availability slots, or partner proposals. Archive or deactivate the venue instead to preserve historical integrity.',
        dependencies,
      });
    }

    if (effectiveMode === 'archive' || effectiveMode === 'deactivate') {
      const targetStatus = effectiveMode === 'deactivate' ? 'inactive' : 'archived';
      const updated = await adapter.transaction(async (tx) => {
        await tx.execute(
          `UPDATE venues SET status = ?, is_verified = 0 WHERE id = ?`,
          [targetStatus, id]
        );
        await recordAuditLog({
          actorId: req.user!.id,
          actorName: req.user!.full_name,
          actorRole: req.user!.role,
          action: targetStatus === 'archived' ? 'VENUE_ARCHIVED' : 'VENUE_DEACTIVATED',
          entityType: 'venue',
          entityId: id,
          beforeData: { name: existing.name, status: existing.status, is_verified: existing.is_verified },
          afterData: { status: targetStatus, is_verified: 0, reason, dependencies },
          result: 'success',
          throwOnError: true,
        });
        return await tx.queryOne('SELECT * FROM venues WHERE id = ?', [id]);
      });

      return res.json({
        success: true,
        action: targetStatus,
        message: `Venue "${existing.name}" safely ${targetStatus} (all linked events, coupons, and historical records preserved).`,
        venue: updated,
        dependencies,
      });
    }

    // Zero protected dependencies -> permanent delete allowed cleanly inside transaction
    await adapter.transaction(async (tx) => {
      await tx.execute('DELETE FROM venues WHERE id = ?', [id]);
      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'VENUE_PERMANENTLY_DELETED',
        entityType: 'venue',
        entityId: id,
        beforeData: { name: existing.name, city_id: existing.city_id, status: existing.status },
        afterData: { deleted: true, reason },
        result: 'success',
        throwOnError: true,
      });
    });

    return res.json({
      success: true,
      action: 'deleted',
      message: `Venue "${existing.name}" permanently deleted (no historical dependencies existed).`,
      deletedId: id,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 7. UPGRADED DOOR CHECK-IN OPERATIONS
// =========================================================================

router.get('/checkin/events', requirePermission('checkin.access'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const events = await adapter.query(`
      SELECT
        e.id, e.title, e.event_date, e.event_time, e.status, v.name as venue_name, c.name as city_name,
        (SELECT COUNT(*) FROM event_registrations r JOIN users u ON r.user_id = u.id WHERE r.event_id = e.id AND r.checkin_status != 'cancelled' AND ${getUsersExclusionSql('u')}) as registered_count,
        (SELECT COUNT(*) FROM event_registrations r JOIN users u ON r.user_id = u.id WHERE r.event_id = e.id AND r.checkin_status = 'checked_in' AND ${getUsersExclusionSql('u')}) as checked_in_count
      FROM events e
      JOIN venues v ON e.venue_id = v.id
      JOIN cities c ON e.city_id = c.id
      WHERE e.status IN ('published', 'live', 'completed')
        AND ${getEventsExclusionSql('e')}
      ORDER BY e.is_flagship DESC, e.created_at DESC
    `);

    const recentCheckins = await adapter.query(`
      SELECT
        r.id, r.pass_code, r.checkin_status, r.checked_in_at, r.seat_tier,
        u.full_name as attendee_name, u.avatar_url, e.id as event_id, e.title as event_title,
        staff.full_name as checked_in_by_name
      FROM event_registrations r
      JOIN users u ON r.user_id = u.id
      JOIN events e ON r.event_id = e.id
      LEFT JOIN users staff ON r.checked_in_by = staff.id
      WHERE r.checkin_status = 'checked_in'
        AND ${getEventsExclusionSql('e')}
        AND ${getUsersExclusionSql('u')}
      ORDER BY r.checked_in_at DESC
      LIMIT 20
    `);

    return res.json({ success: true, events, recentCheckins });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.get('/checkin/search', requirePermission('checkin.access'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { eventId, q } = req.query as Record<string, string>;
    let query = `
      SELECT
        r.id, r.event_id, r.pass_code, r.qr_token, r.seat_tier, r.role_type, r.checkin_status, r.checked_in_at,
        u.full_name as attendee_name, u.avatar_url, u.member_id, e.title as event_title
      FROM event_registrations r
      JOIN users u ON r.user_id = u.id
      JOIN events e ON r.event_id = e.id
      WHERE 1=1
        AND ${getEventsExclusionSql('e')}
        AND ${getUsersExclusionSql('u')}
    `;
    const params: any[] = [];
    if (eventId && eventId !== 'all') {
      query += ' AND r.event_id = ?';
      params.push(eventId);
    }
    if (q && q.trim()) {
      const like = `%${q.trim()}%`;
      query += ' AND (u.full_name LIKE ? OR r.pass_code LIKE ? OR r.id LIKE ? OR u.member_id LIKE ?)';
      params.push(like, like, like, like);
    }
    query += ' ORDER BY r.created_at DESC LIMIT 40';
    const passes = await adapter.query(query, params);
    return res.json({ success: true, passes });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/checkin/scan', requirePermission('checkin.access'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { code, event_id } = req.body;
    if (!code || !String(code).trim()) {
      return res.status(400).json({ verificationStatus: 'Invalid Pass', error: 'Pass code, QR token, or Registration ID is required.' });
    }
    const clean = String(code).trim();

    const pass = await adapter.queryOne(`
      SELECT
        r.*, e.title as event_title, e.category as event_category, c.name as city_name, v.name as venue_name,
        u.full_name as attendee_name, u.avatar_url as attendee_avatar
      FROM event_registrations r
      JOIN events e ON r.event_id = e.id
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      JOIN users u ON r.user_id = u.id
      WHERE UPPER(r.pass_code) = UPPER(?) OR r.qr_token = ? OR r.id = ?
    `, [clean, clean, clean]) as any;

    if (!pass) {
      return res.status(404).json({ verificationStatus: 'Invalid Pass', error: 'No matching event registration found for this code.' });
    }

    if (event_id && event_id !== 'all' && pass.event_id !== event_id) {
      return res.status(409).json({
        verificationStatus: 'Event Mismatch',
        error: `This pass belongs to "${pass.event_title}", not the currently selected check-in event.`,
        pass,
      });
    }

    if (pass.checkin_status === 'cancelled') {
      return res.status(400).json({ verificationStatus: 'Cancelled Registration', error: 'This registration has been cancelled and is no longer valid.', pass });
    }

    if (pass.checkin_status === 'checked_in') {
      return res.status(409).json({
        verificationStatus: 'Already Checked In',
        error: `${pass.attendee_name} already checked in at ${pass.checked_in_at}.`,
        pass,
      });
    }

    const stampId = 'stamp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const stampIcon = pass.event_category?.includes('sport') ? 'Activity' : 'Award';

    await adapter.transaction(async (tx) => {
      await tx.execute(`
        UPDATE event_registrations
        SET checkin_status = 'checked_in', checked_in_at = CURRENT_TIMESTAMP, checked_in_by = ?
        WHERE id = ?
      `, [req.user!.id, pass.id]);

      await tx.execute(`
        INSERT OR IGNORE INTO passport_stamps (id, user_id, event_id, event_title, category, city_name, venue_name, stamp_icon, verified_at, verified_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
      `, [stampId, pass.user_id, pass.event_id, pass.event_title, pass.event_category, pass.city_name, pass.venue_name, stampIcon, req.user!.id]);

      await logActivity(pass.user_id, 'event_attended', `Attended: ${pass.event_title}`, `Verified door check-in at ${pass.venue_name}.`, pass.event_id);
      await createNotification(pass.user_id, 'checkin', `Attendance Verified: ${pass.event_title}`, `Your STROOM Passport stamp has been verified at the door!`, { eventId: pass.event_id });
      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'DOOR_CHECKIN_VERIFIED',
        entityType: 'registration',
        entityId: pass.id,
        afterData: { pass_code: pass.pass_code, event_id: pass.event_id },
      });
    });

    const newlyUnlocked = await evaluateUserAchievements(pass.user_id);
    const updatedPass = await adapter.queryOne('SELECT checked_in_at FROM event_registrations WHERE id = ?', [pass.id]) as any;

    return res.json({
      success: true,
      verificationStatus: 'Valid',
      message: `${pass.attendee_name} checked in successfully!`,
      pass: { ...pass, checkin_status: 'checked_in', checked_in_at: updatedPass.checked_in_at },
      newAchievements: newlyUnlocked,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/checkin/override', requirePermission('checkin.override'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { registration_id, new_status, reason } = req.body;
    if (!registration_id || !['confirmed', 'checked_in'].includes(new_status) || !reason) {
      return res.status(400).json({ error: 'registration_id, new_status, and mandatory audit reason are required' });
    }
    const pass = await adapter.queryOne('SELECT * FROM event_registrations WHERE id = ?', [registration_id]) as any;
    if (!pass) return res.status(404).json({ error: 'Registration not found' });

    await adapter.execute(`
      UPDATE event_registrations
      SET checkin_status = ?, checked_in_at = CASE WHEN ? = 'confirmed' THEN NULL ELSE COALESCE(checked_in_at, CURRENT_TIMESTAMP) END
      WHERE id = ?
    `, [new_status, new_status, registration_id]);

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'DOOR_CHECKIN_OVERRIDE',
      entityType: 'registration',
      entityId: registration_id,
      beforeData: { checkin_status: pass.checkin_status },
      afterData: { checkin_status: new_status, reason },
    });

    return res.json({ success: true, message: `Registration check-in status updated to ${new_status}` });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 8. COMMUNITY FEED MODERATION
// =========================================================================

router.get('/moderation/posts', requirePermission('moderation.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { status, search } = req.query as Record<string, string>;
    let query = `
      SELECT p.*, c.name as community_name, u.account_status as author_account_status
      FROM community_posts p
      JOIN communities c ON p.community_id = c.id
      LEFT JOIN users u ON p.author_user_id = u.id
      WHERE 1=1
    `;
    const params: any[] = [];
    if (status && status !== 'all') {
      query += ' AND p.status = ?';
      params.push(status);
    }
    if (search && search.trim()) {
      const like = `%${search.trim()}%`;
      query += ' AND (p.title LIKE ? OR p.content LIKE ? OR p.author_name LIKE ?)';
      params.push(like, like, like);
    }
    query += " ORDER BY CASE p.status WHEN 'Reported' THEN 1 WHEN 'Pending' THEN 2 WHEN 'Under Review' THEN 3 ELSE 4 END, p.created_at DESC";

    const posts = await adapter.query(query, params);
    return res.json({ success: true, posts });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.patch('/moderation/posts/:id', requirePermission('moderation.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { status, moderation_notes, suspend_author } = req.body;
    const validStatuses = ['Pending', 'Published', 'Reported', 'Under Review', 'Removed', 'Archived'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid post moderation status' });
    }

    const post = await adapter.queryOne('SELECT * FROM community_posts WHERE id = ?', [id]) as any;
    if (!post) return res.status(404).json({ error: 'Post not found' });

    await adapter.transaction(async (tx) => {
      await tx.execute(`
        UPDATE community_posts
        SET status = ?, moderated_by = ?, moderation_notes = COALESCE(?, moderation_notes), updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [status, req.user!.id, moderation_notes || null, id]);

      if (suspend_author && post.author_user_id) {
        if (!hasPermission(req.user!.role, 'members.manage')) {
          throw Object.assign(new Error('Missing members.manage permission to suspend post author'), { status: 403 });
        }
        await tx.execute("UPDATE users SET account_status = 'suspended' WHERE id = ? AND role = 'user'", [post.author_user_id]);
      }

      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: `POST_MODERATION_${status.toUpperCase().replace(/\s+/g, '_')}`,
        entityType: 'community_post',
        entityId: id,
        beforeData: { status: post.status },
        afterData: { status, moderation_notes, suspend_author: Boolean(suspend_author) },
      });
    });

    const updated = await adapter.queryOne('SELECT * FROM community_posts WHERE id = ?', [id]);
    return res.json({ success: true, post: updated });
  } catch (err: any) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// =========================================================================
// 9. PAYMENTS & TRANSACTIONS (HONEST REAL LEDGER ONLY)
// =========================================================================

router.get('/payments', requirePermission('payments.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { status } = req.query as Record<string, string>;
    let query = `
      SELECT
        pt.*,
        u.full_name as member_name,
        u.member_id as member_code,
        e.title as event_title
      FROM payment_transactions pt
      LEFT JOIN users u ON pt.user_id = u.id
      LEFT JOIN events e ON pt.event_id = e.id
      WHERE (pt.id NOT LIKE 'tx_safe_%')
        AND (u.id IS NULL OR (${getUsersExclusionSql('u')}))
        AND (e.id IS NULL OR (${getEventsExclusionSql('e')}))
    `;
    const params: any[] = [];
    if (status && status !== 'all') {
      query += ' AND pt.status = ?';
      params.push(status);
    }
    query += ' ORDER BY pt.created_at DESC LIMIT 100';

    const transactions = await adapter.query(query, params);
    return res.json({
      success: true,
      gatewayConfigured: false,
      gatewayNotice: 'Online card/UPI payment gateway integration is not configured in this environment. Only verified payment records are displayed—no simulated transactions are generated.',
      transactions,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/payments/:id/refund', requirePermission('payments.refund'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { refund_amount, reason } = req.body;
    const tx = await adapter.queryOne('SELECT * FROM payment_transactions WHERE id = ?', [id]) as any;
    if (!tx) return res.status(404).json({ error: 'Transaction not found' });
    if (tx.status !== 'Successful') {
      return res.status(400).json({ error: 'Only Successful transactions can be refunded.' });
    }

    const amt = refund_amount !== undefined ? Number(refund_amount) : tx.amount;
    if (amt <= 0 || amt > tx.amount) {
      return res.status(400).json({ error: `Refund amount must be between ₹1 and ₹${tx.amount}.` });
    }

    const nextStatus = amt < tx.amount ? 'Partially Refunded' : 'Refunded';
    await adapter.execute(`
      UPDATE payment_transactions
      SET status = ?, refund_amount = ?, refund_reason = ?, refunded_by = ?, refunded_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [nextStatus, amt, reason || 'Admin refund processed', req.user!.id, id]);

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'PAYMENT_REFUNDED',
      entityType: 'payment_transaction',
      entityId: id,
      beforeData: { status: tx.status, amount: tx.amount },
      afterData: { status: nextStatus, refund_amount: amt, reason },
    });

    const updated = await adapter.queryOne('SELECT * FROM payment_transactions WHERE id = ?', [id]);
    return res.json({ success: true, transaction: updated });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 10. NOTIFICATION MANAGEMENT (RESPECTING USER PREFERENCES)
// =========================================================================

router.get('/notifications/announcements', requirePermission('notifications.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const announcements = await adapter.query('SELECT * FROM admin_announcements ORDER BY created_at DESC LIMIT 50');
    return res.json({ success: true, announcements });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.post('/notifications/broadcast', requirePermission('notifications.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { title, message, target_audience, target_filter, category } = req.body;
    if (!title || !message) return res.status(400).json({ error: 'Title and message are required' });

    const audience = target_audience || 'all_members';
    let deliveredCount = 0;
    const dedupKey = crypto.createHash('md5').update(`${title.trim()}|${audience}|${target_filter || ''}`).digest('hex');

    // Prevent exact duplicate broadcast within same hour
    const recentDup = await adapter.queryOne(`
      SELECT id FROM admin_announcements
      WHERE title = ? AND target_audience = ? AND datetime(created_at) >= datetime('now', '-1 hour')
    `, [title.trim(), audience]);
    if (recentDup) {
      return res.status(409).json({ error: 'A duplicate announcement with the same title and audience was already sent within the last hour.' });
    }

    await adapter.transaction(async (tx) => {
      if (audience === 'partners') {
        const partners = await tx.query("SELECT id FROM partner_accounts WHERE verification_status != 'Suspended'") as { id: string }[];
        for (const p of partners) {
          await notifyPartner(p.id, 'announcement', title.trim(), message.trim(), req.user!.full_name, 'admin');
          deliveredCount++;
        }
      } else {
        let userQuery = "SELECT id, notification_settings_json FROM users WHERE COALESCE(account_status, 'active') = 'active'";
        const params: any[] = [];
        if (audience === 'city' && target_filter) {
          userQuery += ' AND LOWER(city) = LOWER(?)';
          params.push(target_filter);
        } else if (audience === 'community' && target_filter) {
          userQuery = `
            SELECT u.id, u.notification_settings_json
            FROM users u
            JOIN community_members cm ON u.id = cm.user_id
            WHERE cm.community_id = ? AND COALESCE(u.account_status, 'active') = 'active'
          `;
          params.push(target_filter);
        } else if (audience === 'event' && target_filter) {
          userQuery = `
            SELECT u.id, u.notification_settings_json
            FROM users u
            JOIN event_registrations r ON u.id = r.user_id
            WHERE r.event_id = ? AND r.checkin_status != 'cancelled'
          `;
          params.push(target_filter);
        }

        const users = await tx.query(userQuery, params) as any[];
        for (const u of users) {
          let prefs: any = {};
          try { prefs = JSON.parse(u.notification_settings_json || '{}'); } catch {}
          if (category === 'community' && prefs.communityUpdates === false) continue;
          if (category === 'reminder' && prefs.eventReminders === false) continue;
          await createNotification(u.id, category || 'system', title.trim(), message.trim(), { dedupKey });
          deliveredCount++;
        }
      }

      const annId = 'ann_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
      await tx.execute(`
        INSERT INTO admin_announcements (id, title, message, target_audience, target_filter, channel, status, recipients_count, created_by, created_by_name)
        VALUES (?, ?, ?, ?, ?, 'in_app', 'sent', ?, ?, ?)
      `, [annId, title.trim(), message.trim(), audience, target_filter || null, deliveredCount, req.user!.id, req.user!.full_name]);

      await recordAuditLog({
        actorId: req.user!.id,
        actorName: req.user!.full_name,
        actorRole: req.user!.role,
        action: 'ANNOUNCEMENT_SENT',
        entityType: 'announcement',
        entityId: annId,
        afterData: { title: title.trim(), target_audience: audience, deliveredCount },
      });
    });

    return res.status(201).json({
      success: true,
      deliveredCount,
      deliveryChannel: 'In-App Notification Center (Email/SMS provider not configured)',
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 11. PLATFORM ANALYTICS & CSV EXPORTS
// =========================================================================

router.get('/analytics', requirePermission('analytics.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { range = '30d', from, to, city, category, status } = req.query as Record<string, string>;

    let fromDate: string | null = null;
    let toDate: string | null = null;
    if (range === 'custom' && (from || to)) {
      fromDate = from || null;
      toDate = to || null;
    } else if (['7d', '30d', '90d'].includes(range)) {
      const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
      fromDate = new Date(Date.now() - days * 86400000).toISOString().split('T')[0];
    }

    let eventWhere = ' WHERE 1=1';
    const eventParams: any[] = [];
    if (city && city !== 'all') {
      eventWhere += ' AND e.city_id = ?';
      eventParams.push(city);
    }
    if (category && category !== 'all') {
      eventWhere += ' AND e.category = ?';
      eventParams.push(category);
    }
    if (status && status !== 'all') {
      eventWhere += ' AND e.status = ?';
      eventParams.push(status);
    }

    const cityActivity = await adapter.query(`
      SELECT
        c.name as city_name,
        COUNT(DISTINCT e.id) as events_count,
        COUNT(DISTINCT CASE WHEN r.checkin_status != 'cancelled' THEN r.id END) as registrations_count,
        COUNT(DISTINCT CASE WHEN r.checkin_status = 'checked_in' THEN r.id END) as verified_checkins_count,
        (SELECT COUNT(*) FROM communities comm WHERE comm.city_id = c.id AND ${getCommunitiesExclusionSql('comm')}) as communities_count
      FROM cities c
      LEFT JOIN events e ON e.city_id = c.id AND ${getEventsExclusionSql('e')} ${city && city !== 'all' ? 'AND e.city_id = ?' : ''}
      LEFT JOIN event_registrations r ON r.event_id = e.id
      LEFT JOIN users u ON r.user_id = u.id AND ${getUsersExclusionSql('u')}
      GROUP BY c.id
      ORDER BY registrations_count DESC
    `, (city && city !== 'all' ? [city] : []));

    const categoryPerformance = await adapter.query(`
      SELECT
        e.category,
        COUNT(DISTINCT e.id) as events_count,
        COUNT(DISTINCT CASE WHEN r.checkin_status != 'cancelled' THEN r.id END) as registrations_count,
        COUNT(DISTINCT CASE WHEN r.checkin_status = 'checked_in' THEN r.id END) as verified_checkins_count
      FROM events e
      LEFT JOIN event_registrations r ON r.event_id = e.id
      LEFT JOIN users u ON r.user_id = u.id AND ${getUsersExclusionSql('u')}
      ${eventWhere}
        AND ${getEventsExclusionSql('e')}
      GROUP BY e.category
      ORDER BY registrations_count DESC
    `, eventParams);

    const memberGrowthParams = fromDate ? [fromDate] : [];
    const memberGrowth = await adapter.query(`
      SELECT date(u.created_at) as date, COUNT(*) as signups
      FROM users u
      WHERE ${getUsersExclusionSql('u')}
      ${fromDate ? 'AND date(u.created_at) >= date(?)' : ''}
      GROUP BY date(u.created_at)
      ORDER BY date ASC
      LIMIT 30
    `, memberGrowthParams);

    const regTrendParams = fromDate ? [fromDate] : [];
    const registrationTrends = await adapter.query(`
      SELECT date(r.created_at) as date,
        COUNT(*) as registrations,
        SUM(CASE WHEN r.checkin_status = 'checked_in' THEN 1 ELSE 0 END) as checkins
      FROM event_registrations r
      JOIN events e ON r.event_id = e.id
      JOIN users u ON r.user_id = u.id
      WHERE ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}
      ${fromDate ? 'AND date(r.created_at) >= date(?)' : ''}
      GROUP BY date(r.created_at)
      ORDER BY date ASC
      LIMIT 30
    `, regTrendParams);

    const partnerAndCampaignStats = {
      verifiedPartners: Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM partner_accounts p WHERE p.verification_status = 'Verified' AND ${getPartnersExclusionSql('p')}`)) as any)?.c || 0),
      activeCollaborations: Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM partner_collaborations pc JOIN partner_accounts p ON pc.partner_id = p.id WHERE pc.status IN ('Approved', 'Scheduled', 'Live', 'Completed') AND ${getPartnersExclusionSql('p')}`)) as any)?.c || 0),
      totalCouponRedemptions: Number(((await adapter.queryOne(`SELECT COUNT(*) as c FROM coupon_redemptions cr JOIN coupons cp ON cr.coupon_id = cp.id WHERE ${getCouponsExclusionSql('cp')}`)) as any)?.c || 0),
      totalBidsPlaced: Number(((await adapter.queryOne('SELECT COUNT(*) as c FROM bids')) as any)?.c || 0),
    };

    const normalizeDateStr = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? ''));

    return res.json({
      success: true,
      filters: { range, fromDate, toDate },
      cityActivity: (cityActivity as any[]).map((r) => ({
        ...r,
        events_count: Number(r.events_count) || 0,
        registrations_count: Number(r.registrations_count) || 0,
        verified_checkins_count: Number(r.verified_checkins_count) || 0,
        communities_count: Number(r.communities_count) || 0,
      })),
      categoryPerformance: (categoryPerformance as any[]).map((r) => ({
        ...r,
        events_count: Number(r.events_count) || 0,
        registrations_count: Number(r.registrations_count) || 0,
        verified_checkins_count: Number(r.verified_checkins_count) || 0,
      })),
      memberGrowth: (memberGrowth as any[]).map((r) => ({
        date: normalizeDateStr(r.date),
        signups: Number(r.signups) || 0,
      })),
      registrationTrends: (registrationTrends as any[]).map((r) => ({
        date: normalizeDateStr(r.date),
        registrations: Number(r.registrations) || 0,
        checkins: Number(r.checkins) || 0,
      })),
      partnerAndCampaignStats,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.get('/reports/export', requirePermission('analytics.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const type = String(req.query.type || 'events');
    const esc = (v: any) => `"${(v ?? '').toString().replace(/"/g, '""')}"`;

    let headers: string[] = [];
    let rows: string[] = [];

    if (type === 'members') {
      headers = ['ID', 'Member ID', 'Name', 'Role', 'City', 'Account Status', 'Joined'];
      const data = await adapter.query(`SELECT u.id, u.member_id, u.full_name, u.role, u.city, COALESCE(u.account_status, 'active') as account_status, u.created_at FROM users u WHERE ${getUsersExclusionSql('u')}`) as any[];
      rows = data.map((r) => [esc(r.id), esc(r.member_id), esc(r.full_name), esc(r.role), esc(r.city), esc(r.account_status), esc(r.created_at)].join(','));
    } else if (type === 'registrations' || type === 'attendance') {
      headers = ['Registration ID', 'Pass Code', 'Event', 'Participant', 'Seat Tier', 'Status', 'Checked In At', 'Registered At'];
      const data = await adapter.query(`
        SELECT r.id, r.pass_code, e.title as event_title, u.full_name, r.seat_tier, r.checkin_status, r.checked_in_at, r.created_at
        FROM event_registrations r
        JOIN events e ON r.event_id = e.id
        JOIN users u ON r.user_id = u.id
        WHERE ${getEventsExclusionSql('e')} AND ${getUsersExclusionSql('u')}
      `) as any[];
      rows = data.map((r) => [esc(r.id), esc(r.pass_code), esc(r.event_title), esc(r.full_name), esc(r.seat_tier), esc(r.checkin_status), esc(r.checked_in_at), esc(r.created_at)].join(','));
    } else if (type === 'partners') {
      headers = ['Partner ID', 'Business Name', 'Category', 'City', 'Verification Status', 'Partnership Start'];
      const data = await adapter.query(`SELECT p.id, p.business_name, p.category, p.city, p.verification_status, p.partnership_start_date FROM partner_accounts p WHERE ${getPartnersExclusionSql('p')}`) as any[];
      rows = data.map((r) => [esc(r.id), esc(r.business_name), esc(r.category), esc(r.city), esc(r.verification_status), esc(r.partnership_start_date)].join(','));
    } else if (type === 'campaigns') {
      headers = ['Coupon Code', 'Title', 'Offer Value', 'Approval Status', 'Actual Redemptions', 'Max Redemptions', 'Valid Until'];
      const data = await adapter.query(`SELECT cp.code, cp.title, cp.discount_value, cp.approval_status, cp.actual_redemptions, cp.max_redemptions, cp.valid_until FROM coupons cp WHERE ${getCouponsExclusionSql('cp')}`) as any[];
      rows = data.map((r) => [esc(r.code), esc(r.title), esc(r.discount_value), esc(r.approval_status), esc(r.actual_redemptions), esc(r.max_redemptions), esc(r.valid_until)].join(','));
    } else {
      headers = ['Event ID', 'Title', 'Category', 'Date', 'Status', 'Capacity', 'Confirmed', 'Verified Check-Ins'];
      const data = await adapter.query(`
        SELECT e.id, e.title, e.category, e.event_date, e.status, e.seats_total,
          (SELECT COUNT(*) FROM event_registrations r JOIN users u ON r.user_id = u.id WHERE r.event_id = e.id AND r.checkin_status != 'cancelled' AND ${getUsersExclusionSql('u')}) as confirmed,
          (SELECT COUNT(*) FROM event_registrations r JOIN users u ON r.user_id = u.id WHERE r.event_id = e.id AND r.checkin_status = 'checked_in' AND ${getUsersExclusionSql('u')}) as checkins
        FROM events e
        WHERE ${getEventsExclusionSql('e')}
      `) as any[];
      rows = data.map((r) => [esc(r.id), esc(r.title), esc(r.category), esc(r.event_date), esc(r.status), esc(r.seats_total), esc(r.confirmed), esc(r.checkins)].join(','));
    }

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'ADMIN_REPORT_EXPORTED',
      entityType: 'report',
      entityId: type,
    });

    return res.json({
      success: true,
      filename: `stroom-admin-${type}-report.csv`,
      csv: [headers.join(','), ...rows].join('\n'),
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// =========================================================================
// 12. PLATFORM SETTINGS & IMMUTABLE AUDIT LOGS
// =========================================================================

router.get('/settings', requirePermission('settings.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const rows = await adapter.query('SELECT * FROM platform_settings ORDER BY category ASC') as any[];
    const settings: Record<string, any> = {};
    for (const r of rows) {
      try {
        settings[r.key] = { ...r, value: JSON.parse(r.value_json) };
      } catch {
        settings[r.key] = { ...r, value: {} };
      }
    }
    return res.json({ success: true, settings });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.put('/settings', requirePermission('settings.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { key, value } = req.body;
    if (!key || !value || typeof value !== 'object') {
      return res.status(400).json({ error: 'Setting key and value object are required' });
    }
    const existing = await adapter.queryOne('SELECT * FROM platform_settings WHERE key = ?', [key]) as any;
    if (!existing) return res.status(404).json({ error: 'Setting category not found' });

    const beforeVal = JSON.parse(existing.value_json || '{}');
    await adapter.execute(`
      UPDATE platform_settings SET value_json = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?
    `, [JSON.stringify(value), req.user!.full_name, key]);

    await recordAuditLog({
      actorId: req.user!.id,
      actorName: req.user!.full_name,
      actorRole: req.user!.role,
      action: 'PLATFORM_SETTINGS_UPDATED',
      entityType: 'platform_settings',
      entityId: key,
      beforeData: beforeVal,
      afterData: value,
    });

    return res.json({ success: true, message: `Updated ${existing.category} settings.` });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

router.get('/audit-logs', requirePermission('auditlogs.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { action, entity_type, actor, limit = '100' } = req.query as Record<string, string>;
    let query = `
      SELECT a.*, COALESCE(a.actor_name, u.full_name, 'System') as resolved_actor_name
      FROM audit_logs a
      LEFT JOIN users u ON a.user_id = u.id
      WHERE 1=1
        AND (u.id IS NULL OR (${getUsersExclusionSql('u')}))
    `;
    const params: any[] = [];
    if (action && action !== 'all') {
      query += ' AND a.action LIKE ?';
      params.push(`%${action}%`);
    }
    if (entity_type && entity_type !== 'all') {
      query += ' AND a.entity_type = ?';
      params.push(entity_type);
    }
    if (actor && actor.trim()) {
      query += ' AND (a.actor_name LIKE ? OR u.full_name LIKE ?)';
      params.push(`%${actor.trim()}%`, `%${actor.trim()}%`);
    }
    query += ' ORDER BY a.created_at DESC LIMIT ?';
    params.push(Math.min(250, Math.max(10, Number(limit) || 100)));

    const logs = await adapter.query(query, params);
    return res.json({ success: true, logs });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Admin operation failed');
  }
});

// Explicitly protect audit logs from modification or deletion
router.all('/audit-logs*', async (req: AuthRequest, res: Response) => {
  return res.status(403).json({ error: 'Audit logs are immutable and cannot be modified or deleted.' });
});

export default router;
