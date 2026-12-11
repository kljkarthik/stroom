import { Router, Response } from 'express';
import crypto from 'crypto';
import { getDatabaseAdapter } from '../db/adapter';
import { enforceCollectionLimit } from '../services/securityService';
import { hashPassword, verifyPassword } from '../db/database';
import { requireAuth, requirePermission, AuthRequest } from '../middleware/auth';
import { PRIVILEGED_ROLES } from '../services/rbacService';
import { UserAchievement } from '../types';
import {
  calculateProfileCompletion,
  evaluateUserAchievements,
  logActivity,
  createNotification
} from '../services/memberService';
import { validateSafeMediaUrl, sendSafeServerError } from '../services/securityService';
import { createRateLimiter } from '../middleware/rateLimit';
import { config } from '../config/env';
import { d1BridgeClient } from '../services/d1BridgeClient';
import { getUsersExclusionSql, isTestUser } from '../services/productionSafetyFilter';

const router = Router();
const passwordRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: () => (config.isTest ? 200 : 10),
  keyPrefix: 'password_change',
  message: 'Too many password update attempts. Please try again later.',
});

// GET /api/users/me/preferences
router.get('/me/preferences', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;
    const prefs = await adapter.query<any>(`
      SELECT p.id, p.preference_key, p.preference_value, p.source, p.updated_at
      FROM user_preferences p
      WHERE p.user_id = ?
    `, [userId]);

    // Extract tags
    const tags = prefs.map((p) => p.preference_value);

    // Map tags to friendly option labels if possible
    const options = await adapter.query<{ stable_value: string; label: string }>(`
      SELECT DISTINCT stable_value, label FROM options WHERE is_active = 1
    `);

    const labelMap: Record<string, string> = {};
    for (const opt of options) {
      if (!labelMap[opt.stable_value]) {
        labelMap[opt.stable_value] = opt.label;
      }
    }

    const detailedPreferences = tags.map((tag) => ({
      tag,
      label: labelMap[tag] || tag.replace(/_/g, ' '),
    }));

    return res.json({
      user_id: userId,
      tags,
      preferences: detailedPreferences,
      onboarding_status: req.user!.onboarding_status,
    });
  } catch (err: any) {
    console.error('Error fetching preferences:', err);
    return res.status(500).json({ error: 'Failed to fetch user preferences' });
  }
});

// PUT /api/users/me/preferences
router.put('/me/preferences', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;
    const { tags } = req.body;

    if (!Array.isArray(tags)) {
      return res.status(400).json({ error: 'Tags array is required' });
    }
    const tagsCheck = enforceCollectionLimit<string>(tags, 'Tags', 50);
    if (!tagsCheck.valid) {
      return res.status(400).json({ error: tagsCheck.error });
    }

    await adapter.transaction(async (tx) => {
      // Clear existing preferences
      await tx.execute('DELETE FROM user_preferences WHERE user_id = ?', [userId]);

      for (const tag of tags) {
        if (typeof tag === 'string' && tag.trim()) {
          const prefId = 'pref_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
          await tx.execute(`
            INSERT INTO user_preferences (id, user_id, preference_key, preference_value, source, updated_at)
            VALUES (?, ?, 'vibe_tag', ?, 'manual_profile', CURRENT_TIMESTAMP)
          `, [prefId, userId, tag.trim().toLowerCase()]);
        }
      }

      // Also sync into users.interests_json
      await tx.execute("UPDATE users SET interests_json = ? WHERE id = ?", [JSON.stringify(tags), userId]);
    });

    // Evaluate potential Pioneer Member badge
    await evaluateUserAchievements(userId);

    return res.json({
      message: 'Preferences updated successfully',
      tags,
    });
  } catch (err: any) {
    console.error('Error updating preferences:', err);
    return res.status(500).json({ error: 'Failed to update preferences' });
  }
});

// GET /api/users/me/profile (Comprehensive Authenticated User Profile & Phase 4 Ecosystem)
router.get('/me/profile', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;

    let user = await adapter.queryOne<any>(`
      SELECT
        id, email, full_name, display_name, first_name, last_name, avatar_url, cover_url,
        role, member_id, phone, city, bio, interests_json, is_public,
        privacy_settings_json, notification_settings_json, onboarding_status, created_at
      FROM users WHERE id = ?
    `, [userId]);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Ensure member_id exists
    if (!user.member_id) {
      const cityCode = user.city?.toLowerCase().includes('pune') ? 'PUN' : 'HYD';
      const randomCode = Math.floor(1000 + Math.random() * 9000);
      const generatedMemberId = `STR-${cityCode}-${randomCode}`;
      await adapter.execute('UPDATE users SET member_id = ? WHERE id = ?', [generatedMemberId, userId]);
      user.member_id = generatedMemberId;
    }

    // Parse JSON fields safely
    try {
      user.interests = JSON.parse(user.interests_json || '[]');
    } catch {
      user.interests = [];
    }

    try {
      user.privacySettings = JSON.parse(user.privacy_settings_json || '{}');
    } catch {
      user.privacySettings = { showCommunities: true, showAchievements: true, showStamps: true, showCity: true };
    }

    try {
      user.notificationSettings = JSON.parse(user.notification_settings_json || '{}');
    } catch {
      user.notificationSettings = { eventReminders: true, communityUpdates: true, achievementAlerts: true, marketing: false };
    }

    // Evaluate any pending achievements on profile load
    await evaluateUserAchievements(userId);

    // Unlocked achievements
    const achievements = await adapter.query<UserAchievement>(`
      SELECT * FROM user_achievements WHERE user_id = ? ORDER BY unlocked_at DESC
    `, [userId]);

    // Passport Stamps (Verified past event check-ins from passport_stamps table)
    const passportStamps = await adapter.query<any>(`
      SELECT id, event_id, event_title, category as event_category, city_name, venue_name, stamp_icon, verified_at
      FROM passport_stamps
      WHERE user_id = ?
      ORDER BY verified_at DESC
    `, [userId]);

    // Real upcoming events (not cancelled, event_date >= today)
    const todayStr = new Date().toISOString().split('T')[0];
    const upcomingEvents = await adapter.query<any>(`
      SELECT
        r.id as pass_id,
        r.pass_code,
        r.qr_token,
        r.seat_tier,
        r.role_type,
        r.checkin_status,
        e.id as event_id,
        e.title,
        e.category,
        e.event_date,
        e.event_time,
        e.image_url,
        e.entry_fee,
        c.name as city_name,
        v.name as venue_name,
        v.address as venue_address
      FROM event_registrations r
      JOIN events e ON r.event_id = e.id
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      WHERE r.user_id = ?
        AND r.checkin_status != 'cancelled'
        AND e.status IN ('published', 'live')
        AND COALESCE(e.is_archived, 0) = 0
        AND e.event_date >= ?
      ORDER BY e.event_date ASC
    `, [userId, todayStr]);

    // Real event history (completed or past)
    const eventHistory = await adapter.query<any>(`
      SELECT
        r.id as pass_id,
        r.pass_code,
        r.checkin_status,
        r.checked_in_at,
        e.id as event_id,
        e.title,
        e.category,
        e.event_date,
        e.event_time,
        e.image_url,
        c.name as city_name,
        v.name as venue_name
      FROM event_registrations r
      JOIN events e ON r.event_id = e.id
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      WHERE r.user_id = ?
      ORDER BY e.event_date DESC
    `, [userId]);

    // Joined communities
    const joinedCommunities = await adapter.query<any>(`
      SELECT
        c.id, c.name, c.slug, c.category, c.description, c.image_url, c.member_count,
        ci.name as city_name, cm.joined_at, cm.role as member_role
      FROM community_members cm
      JOIN communities c ON cm.community_id = c.id
      JOIN cities ci ON c.city_id = ci.id
      WHERE cm.user_id = ?
      ORDER BY cm.joined_at DESC
    `, [userId]);

    // Activity timeline
    const activityTimeline = await adapter.query<any>(`
      SELECT id, activity_type, title, description, reference_id, created_at
      FROM activity_logs
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 15
    `, [userId]);

    // Unread notifications count
    const unreadNotifsRow = await adapter.queryOne<any>('SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND is_read = 0', [userId]);
    const unreadNotifs = Number(unreadNotifsRow?.c || 0);

    // Aggregated real statistics
    const profileCompletion = calculateProfileCompletion(user);
    const stats = {
      totalRegistered: eventHistory.length,
      totalAttended: passportStamps.length,
      upcomingCount: upcomingEvents.length,
      communitiesCount: joinedCommunities.length,
      achievementsCount: achievements.length,
      passportStampsCount: passportStamps.length,
      passportStamps: passportStamps.length,
      eventsAttended: passportStamps.length,
      totalEventsAttended: passportStamps.length,
      upcomingBookings: upcomingEvents.length,
      joinedCommunities: joinedCommunities.length,
      completionPercentage: profileCompletion,
      unreadNotificationsCount: unreadNotifs,
    };

    return res.json({
      success: true,
      user,
      profileCompletion,
      stats,
      achievements,
      passportStamps,
      upcomingEvents,
      upcomingPasses: upcomingEvents,
      eventHistory,
      joinedCommunities,
      activityTimeline,
    });
  } catch (err: any) {
    console.error('Error fetching user profile:', err);
    return res.status(500).json({ error: 'Failed to fetch user profile' });
  }
});

// PUT /api/users/me/profile (Update Profile Studio)
router.put('/me/profile', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;
    const {
      full_name,
      display_name,
      first_name,
      last_name,
      phone,
      city,
      bio,
      avatar_url,
      cover_url,
      interests,
      is_public,
      privacy_settings,
      notification_settings,
    } = req.body;

    const avatarCheck = validateSafeMediaUrl(avatar_url, 'Avatar URL');
    if (!avatarCheck.valid) {
      return res.status(400).json({ error: avatarCheck.error });
    }
    const coverCheck = validateSafeMediaUrl(cover_url, 'Cover URL');
    if (!coverCheck.valid) {
      return res.status(400).json({ error: coverCheck.error });
    }

    if (interests !== undefined && interests !== null) {
      const interestsCheck = enforceCollectionLimit<string>(interests, 'Interests', 50);
      if (!interestsCheck.valid) {
        return res.status(400).json({ error: interestsCheck.error });
      }
    }
    const interestsJson = Array.isArray(interests) ? JSON.stringify(interests.slice(0, 50)) : undefined;
    const privacyJson = privacy_settings ? JSON.stringify(privacy_settings) : undefined;
    const notifJson = notification_settings ? JSON.stringify(notification_settings) : undefined;

    const hasAvatar = 'avatar_url' in req.body;
    const avatarToSave = hasAvatar ? (avatarCheck.value || null) : null;
    const hasCover = 'cover_url' in req.body;
    const coverToSave = hasCover ? (coverCheck.value || null) : null;

    await adapter.execute(`
      UPDATE users
      SET full_name = COALESCE(?, full_name),
          display_name = COALESCE(?, display_name, full_name),
          first_name = COALESCE(?, first_name),
          last_name = COALESCE(?, last_name),
          phone = COALESCE(?, phone),
          city = COALESCE(?, city),
          bio = COALESCE(?, bio),
          avatar_url = CASE WHEN ? = 1 THEN ? ELSE avatar_url END,
          cover_url = CASE WHEN ? = 1 THEN ? ELSE cover_url END,
          interests_json = COALESCE(?, interests_json),
          is_public = COALESCE(?, is_public),
          privacy_settings_json = COALESCE(?, privacy_settings_json),
          notification_settings_json = COALESCE(?, notification_settings_json),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [
      full_name,
      display_name,
      first_name,
      last_name,
      phone,
      city,
      bio,
      hasAvatar ? 1 : 0,
      avatarToSave,
      hasCover ? 1 : 0,
      coverToSave,
      interestsJson,
      is_public !== undefined ? (is_public ? 1 : 0) : undefined,
      privacyJson,
      notifJson,
      userId
    ]);

    // If interests were updated, also update user_preferences for recommendations
    if (Array.isArray(interests)) {
      await adapter.transaction(async (tx) => {
        await tx.execute("DELETE FROM user_preferences WHERE user_id = ? AND source = 'manual_profile'", [userId]);
        for (const item of interests) {
          const prefId = 'pref_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
          await tx.execute(`
            INSERT INTO user_preferences (id, user_id, preference_key, preference_value, source, updated_at)
            VALUES (?, ?, 'interest', ?, 'manual_profile', CURRENT_TIMESTAMP)
          `, [prefId, userId, String(item).toLowerCase()]);
        }
      });
    }

    await logActivity(userId, 'profile_updated', 'Profile Studio Updated', 'Updated profile information and preferences.');
    await evaluateUserAchievements(userId);

    const updatedUser = await adapter.queryOne<any>(`
      SELECT
        id, email, full_name, display_name, first_name, last_name, avatar_url, cover_url,
        role, member_id, phone, city, bio, interests_json, is_public,
        privacy_settings_json, notification_settings_json, onboarding_status
      FROM users WHERE id = ?
    `, [userId]);

    try {
      updatedUser.interests = JSON.parse(updatedUser.interests_json || '[]');
    } catch {
      updatedUser.interests = [];
    }

    const profileCompletion = calculateProfileCompletion(updatedUser);
    return res.json({
      success: true,
      message: 'Profile updated successfully',
      user: updatedUser,
      completionPercentage: profileCompletion,
      profileCompletion,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to update profile');
  }
});

// POST /api/users/me/change-password
router.post('/me/change-password', requireAuth, passwordRateLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;
    const current_password = req.body.current_password || req.body.currentPassword;
    const new_password = req.body.new_password || req.body.newPassword;

    if (!current_password || !new_password) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    if (typeof new_password !== 'string' || new_password.length < 6 || new_password.length > 128) {
      return res.status(400).json({ error: 'New password must be between 6 and 128 characters' });
    }

    let userPwHash: string | undefined;
    if (config.useD1AuthBridge) {
      const bridgeUser = await d1BridgeClient.getUserForLogin(req.user!.email);
      userPwHash = bridgeUser.user?.password_hash;
    } else {
      const user = await adapter.queryOne<any>('SELECT password_hash FROM users WHERE id = ?', [userId]);
      userPwHash = user?.password_hash;
    }

    if (!userPwHash || !verifyPassword(current_password, userPwHash).valid) {
      return res.status(400).json({ error: 'Incorrect current password' });
    }

    const newHash = hashPassword(new_password);
    if (config.useD1AuthBridge) {
      const updateRes = await d1BridgeClient.changePassword(userId, newHash);
      if (!updateRes.success) {
        return sendSafeServerError(res, new Error(updateRes.error), 'Failed to change password');
      }
    } else {
      await adapter.execute(
        'UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [newHash, userId]
      );
    }

    await logActivity(userId, 'password_changed', 'Security Update', 'Account password was changed successfully.');

    return res.json({ success: true, message: 'Password updated successfully. Please sign in again with your new password.', sessionRevoked: true });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to change password');
  }
});

// GET /api/users/me/passport (Dedicated STROOM Passport)
router.get('/me/passport', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;

    const user = await adapter.queryOne<any>(`
      SELECT id, full_name, display_name, avatar_url, member_id, city, role, created_at, is_public
      FROM users WHERE id = ?
    `, [userId]);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Verified Passport Stamps
    const stamps = await adapter.query<any>(`
      SELECT id, event_id, event_title, category, city_name, venue_name, stamp_icon, verified_at
      FROM passport_stamps
      WHERE user_id = ?
      ORDER BY verified_at DESC
    `, [userId]);

    // All available master achievements with unlocked status
    const masterAchievements = await adapter.query<any>(`
      SELECT m.*, u.unlocked_at, CASE WHEN u.id IS NOT NULL THEN 1 ELSE 0 END as is_unlocked
      FROM achievements_master m
      LEFT JOIN user_achievements u ON m.badge_key = u.badge_key AND u.user_id = ?
      WHERE m.is_active = 1
      ORDER BY is_unlocked DESC, m.points DESC
    `, [userId]);

    // Distinct metrics
    const categoriesSet = new Set(stamps.map((s: any) => s.category));
    const citiesSet = new Set(stamps.map((s: any) => s.city_name));
    const commRow = await adapter.queryOne<any>('SELECT COUNT(*) as c FROM community_members WHERE user_id = ?', [userId]);
    const communitiesCount = Number(commRow?.c || 0);

    const totalPoints = masterAchievements
      .filter((a: any) => a.is_unlocked === 1)
      .reduce((acc: number, a: any) => acc + (a.points || 0), 0);

    const passportData = {
      card: {
        memberId: user.member_id || `STR-HYD-${user.id.slice(0, 4).toUpperCase()}`,
        displayName: user.display_name || user.full_name,
        avatarUrl: user.avatar_url,
        memberSince: user.created_at,
        homeCity: user.city || 'Hyderabad',
        status: 'Pioneer Member',
        qrVerificationToken: `stroom_verify_${user.id}`,
      },
      stats: {
        totalVerifiedExperiences: stamps.length,
        categoriesExplored: categoriesSet.size,
        citiesExplored: citiesSet.size,
        communitiesJoined: communitiesCount,
        achievementsEarned: masterAchievements.filter((a: any) => a.is_unlocked === 1).length,
        totalPoints,
      },
      stamps,
      achievements: masterAchievements,
    };

    return res.json({ success: true, passport: passportData });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch passport' });
  }
});

// GET /api/users/me/notifications (In-App Notification Center)
router.get('/me/notifications', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;
    const notifications = await adapter.query<any>(`
      SELECT id, type, title, message, data_json, is_read, created_at
      FROM notifications
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT 40
    `, [userId]);

    const unreadRow = await adapter.queryOne<any>('SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND is_read = 0', [userId]);
    const unreadCount = Number(unreadRow?.c || 0);

    return res.json({ success: true, notifications, unreadCount });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch notifications' });
  }
});

// PATCH /api/users/me/notifications/:id/read
router.patch('/me/notifications/:id/read', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;
    const { id } = req.params;

    await adapter.execute('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [id, userId]);
    return res.json({ success: true, message: 'Notification marked as read' });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to mark notification as read');
  }
});

// POST /api/users/me/notifications/mark-all-read
router.post('/me/notifications/mark-all-read', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const userId = req.user!.id;
    await adapter.execute('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [userId]);
    return res.json({ success: true, message: 'All notifications marked as read' });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to mark notifications as read');
  }
});

// GET /api/users/public/:memberIdOrId (Public Member Profile with Privacy Controls)
router.get('/public/:memberIdOrId', async (req, res) => {
  try {
    const adapter = getDatabaseAdapter();
    const { memberIdOrId } = req.params;

    const user = await adapter.queryOne<any>(`
      SELECT
        id, full_name, display_name, avatar_url, cover_url, member_id, city, bio,
        interests_json, is_public, privacy_settings_json, created_at
      FROM users
      WHERE member_id = ? OR id = ?
    `, [memberIdOrId, memberIdOrId]);

    if (!user || isTestUser(user)) {
      return res.status(404).json({ error: 'Member not found' });
    }

    if (!user.is_public) {
      return res.status(403).json({
        isPrivate: true,
        displayName: user.display_name || user.full_name,
        memberId: user.member_id,
        message: 'This STROOM member has set their profile to private.',
      });
    }

    let privacy = { showCommunities: true, showAchievements: true, showStamps: true, showCity: true };
    try {
      privacy = JSON.parse(user.privacy_settings_json || '{}');
    } catch {}

    let interests = [];
    try {
      interests = JSON.parse(user.interests_json || '[]');
    } catch {}

    const publicStamps = privacy.showStamps
      ? await adapter.query<any>('SELECT id, event_title, category, city_name, venue_name, stamp_icon, verified_at FROM passport_stamps WHERE user_id = ? ORDER BY verified_at DESC', [user.id])
      : [];

    const publicAchievements = privacy.showAchievements
      ? await adapter.query<any>('SELECT id, badge_key, title, description, icon_name, category, unlocked_at FROM user_achievements WHERE user_id = ? ORDER BY unlocked_at DESC', [user.id])
      : [];

    const publicCommunities = privacy.showCommunities
      ? await adapter.query<any>(`
          SELECT c.id, c.name, c.category, c.image_url, ci.name as city_name, cm.joined_at
          FROM community_members cm
          JOIN communities c ON cm.community_id = c.id
          JOIN cities ci ON c.city_id = ci.id
          WHERE cm.user_id = ?
        `, [user.id])
      : [];

    return res.json({
      success: true,
      profile: {
        memberId: user.member_id,
        displayName: user.display_name || user.full_name,
        avatarUrl: user.avatar_url,
        coverUrl: user.cover_url,
        bio: user.bio,
        city: privacy.showCity ? user.city : undefined,
        memberSince: user.created_at,
        interests,
        stamps: publicStamps,
        achievements: publicAchievements,
        communities: publicCommunities,
      },
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to fetch public profile' });
  }
});

// GET /api/users/admin/members (Admin Member Directory)
router.get('/admin/members', requireAuth, requirePermission('members.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();

    const { search, city, role } = req.query;
    let query = `
      SELECT
        u.id, u.email, u.full_name, u.display_name, u.role, u.member_id, u.city, u.phone, u.onboarding_status, u.created_at,
        (SELECT COUNT(*) FROM event_registrations WHERE user_id = u.id) as registrations_count,
        (SELECT COUNT(*) FROM passport_stamps WHERE user_id = u.id) as attended_count,
        (SELECT COUNT(*) FROM user_achievements WHERE user_id = u.id) as achievements_count
      FROM users u
      WHERE 1=1
        AND ${getUsersExclusionSql('u')}
    `;
    const params: any[] = [];

    if (search && typeof search === 'string' && search.trim()) {
      query += ` AND (u.full_name LIKE ? OR u.email LIKE ? OR u.member_id LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`);
    }

    if (city && city !== 'all') {
      query += ` AND u.city = ?`;
      params.push(city);
    }

    if (role && role !== 'all') {
      query += ` AND u.role = ?`;
      params.push(role);
    }

    query += ` ORDER BY u.created_at DESC`;

    const members = await adapter.query<any>(query, params);
    return res.json({ members });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to load members');
  }
});

// GET /api/users/admin/members/:id/details (Admin single member inspection)
router.get('/admin/members/:id/details', requireAuth, requirePermission('members.view'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();

    const { id } = req.params;
    const member = await adapter.queryOne<any>(`
      SELECT id, email, full_name, display_name, role, member_id, city, phone, bio, avatar_url, onboarding_status, created_at
      FROM users WHERE id = ?
    `, [id]);

    if (!member || isTestUser(member)) {
      return res.status(404).json({ error: 'Member not found' });
    }

    const registrations = await adapter.query<any>(`
      SELECT r.*, e.title as event_title, e.category, e.event_date, c.name as city_name, v.name as venue_name
      FROM event_registrations r
      JOIN events e ON r.event_id = e.id
      JOIN cities c ON e.city_id = c.id
      JOIN venues v ON e.venue_id = v.id
      WHERE r.user_id = ?
      ORDER BY r.created_at DESC
    `, [id]);

    const stamps = await adapter.query<any>('SELECT * FROM passport_stamps WHERE user_id = ? ORDER BY verified_at DESC', [id]);
    const achievements = await adapter.query<any>('SELECT * FROM user_achievements WHERE user_id = ? ORDER BY unlocked_at DESC', [id]);
    const activity = await adapter.query<any>('SELECT * FROM activity_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', [id]);

    return res.json({
      success: true,
      member,
      registrations,
      stamps,
      achievements,
      activity,
    });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to fetch member details');
  }
});

// POST /api/users/admin/members/:id/award-achievement (Admin manually award badge)
router.post('/admin/members/:id/award-achievement', requireAuth, requirePermission('members.manage'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();

    const { id } = req.params;
    const { badge_key } = req.body;

    const master = await adapter.queryOne<any>('SELECT * FROM achievements_master WHERE badge_key = ?', [badge_key]);
    if (!master) {
      return res.status(404).json({ error: 'Achievement badge not found in master catalog' });
    }

    const achId = 'uach_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    await adapter.execute(`
      INSERT INTO user_achievements (id, user_id, badge_key, title, description, icon_name, category, unlocked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT (user_id, badge_key) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        icon_name = excluded.icon_name,
        category = excluded.category,
        unlocked_at = excluded.unlocked_at
    `, [achId, id, master.badge_key, master.title, master.description, master.icon_name, master.category]);

    await createNotification(
      id,
      'achievement',
      `Official Badge Awarded: ${master.title}`,
      `The STROOM community team has officially granted you the ${master.title} badge!`,
      { badgeKey: master.badge_key }
    );

    await logActivity(id, 'achievement_unlocked', `Badge Awarded: ${master.title}`, 'Granted by community administrator.', master.badge_key);

    return res.json({ success: true, message: `Awarded ${master.title} to member.` });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to award achievement');
  }
});

// PUT /api/users/admin/members/:id/role (Super Admin updates member role)
router.put('/admin/members/:id/role', requireAuth, requirePermission('roles.assign'), async (req: AuthRequest, res: Response) => {
  try {
    const adapter = getDatabaseAdapter();
    const { id } = req.params;
    const { role } = req.body;

    const validRoles = ['super_admin', 'admin', 'platform_admin', 'event_manager', 'community_manager', 'partner_manager', 'checkin_staff', 'support_staff', 'venue_partner', 'participant', 'user'];
    if (!validRoles.includes(role)) {
      return res.status(400).json({ error: 'Invalid user role' });
    }

    const target = await adapter.queryOne<any>('SELECT id, role FROM users WHERE id = ?', [id]);
    if (!target) return res.status(404).json({ error: 'Member not found' });

    if ((PRIVILEGED_ROLES.includes(role) || PRIVILEGED_ROLES.includes(target.role)) && req.user!.role !== 'super_admin') {
      return res.status(403).json({ error: 'Forbidden: Only Super Administrators can assign or modify privileged Admin roles.' });
    }

    await adapter.execute('UPDATE users SET role = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [role, id]);
    return res.json({ message: `User role updated to ${role}`, memberId: id, newRole: role });
  } catch (err: any) {
    return sendSafeServerError(res, err, 'Failed to update role');
  }
});

export default router;
