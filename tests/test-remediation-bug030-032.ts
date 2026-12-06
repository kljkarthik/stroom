import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stroom-remediation-test-'));
const tempDbPath = path.join(tempDir, 'remediation-test.db');
const emptyEnvPath = path.join(tempDir, 'empty.env');
fs.writeFileSync(emptyEnvPath, '');

process.env.DOTENV_CONFIG_PATH = emptyEnvPath;
process.env.NODE_ENV = 'test';
process.env.DB_PATH = tempDbPath;
process.env.BACKUP_DIR = path.join(tempDir, 'backups');
process.env.DATABASE_DRIVER = 'sqlite';
process.env.ENABLE_D1_AUTH_BRIDGE = 'false';
process.env.CLOUDINARY_CLOUD_NAME = '';
process.env.CLOUDINARY_API_KEY = '';
process.env.CLOUDINARY_API_SECRET = '';
process.env.CLOUDINARY_URL = '';

async function main() {
  const { db, initDatabase, hashPassword } = await import('../server/db/database');
  const { default: app } = await import('../server/index');
  const { resetRateLimiters } = await import('../server/middleware/rateLimit');

  initDatabase();
  resetRateLimiters();

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const BASE = `http://127.0.0.1:${port}/api`;

  async function api(method: string, route: string, token?: string, body?: any) {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${BASE}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  try {
    const pw = 'StrongTest@2026!';
    const pwHash = hashPassword(pw);

    db.prepare(`INSERT OR IGNORE INTO cities (id, name, state, is_active, launch_order) VALUES ('city_hyd', 'Hyderabad', 'Telangana', 1, 1)`).run();
    db.prepare(`
      INSERT OR REPLACE INTO users (id, email, password_hash, full_name, member_id, role, city, is_public, account_status, onboarding_status, token_version)
      VALUES
        ('usr_rem_sa', 'sa@rem.invalid', ?, 'Rem SuperAdmin', 'STR-RSA-1', 'super_admin', 'Hyderabad', 0, 'active', 'COMPLETED', 0),
        ('usr_rem_staff', 'staff@rem.invalid', ?, 'Rem Staff', 'STR-RST-1', 'checkin_staff', 'Hyderabad', 0, 'active', 'COMPLETED', 0),
        ('usr_rem_prt', 'prt@rem.invalid', ?, 'Rem PartnerOwner', 'STR-RPR-1', 'venue_partner', 'Hyderabad', 0, 'active', 'COMPLETED', 0),
        ('usr_rem_m1', 'm1@rem.invalid', ?, 'Rem Member 1', 'STR-RM1-1', 'user', 'Hyderabad', 0, 'active', 'COMPLETED', 0),
        ('usr_rem_m2', 'm2@rem.invalid', ?, 'Rem Member 2', 'STR-RM2-1', 'user', 'Hyderabad', 0, 'active', 'COMPLETED', 0)
    `).run(pwHash, pwHash, pwHash, pwHash, pwHash);

    db.prepare(`
      INSERT OR REPLACE INTO partner_accounts (id, owner_user_id, business_name, contact_person, contact_email, city, verification_status)
      VALUES ('pa_rem_1', 'usr_rem_prt', 'Rem Lounge Partner', 'Rem Host', 'prt@rem.invalid', 'Hyderabad', 'Verified')
    `).run();

    db.prepare(`
      INSERT OR REPLACE INTO communities (id, name, slug, city_id, category, description, image_url, organizer_name, organizer_role, organizer_avatar, meeting_schedule, guidelines, status)
      VALUES ('comm_rem_hyd', 'Hyd Founders Circle', 'hyd-founders-rem', 'city_hyd', 'cafe_meetup', 'Founders cafe circle', 'https://images.unsplash.com/photo-1511578314322-379afb476865?w=800', 'Rem Host', 'Lead', 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=400', 'Every Saturday', 'Be welcoming and respectful', 'published')
    `).run();

    const saTok = (await api('POST', '/auth/login', undefined, { email: 'sa@rem.invalid', password: pw })).data.token;
    const stfTok = (await api('POST', '/auth/login', undefined, { email: 'staff@rem.invalid', password: pw })).data.token;
    const prtTok = (await api('POST', '/auth/login', undefined, { email: 'prt@rem.invalid', password: pw })).data.token;
    const m1Tok = (await api('POST', '/auth/login', undefined, { email: 'm1@rem.invalid', password: pw })).data.token;
    const m2Tok = (await api('POST', '/auth/login', undefined, { email: 'm2@rem.invalid', password: pw })).data.token;
    assert(saTok && stfTok && prtTok && m1Tok && m2Tok, 'All logins must succeed');

    // ------------------------------------------------------------------
    // 1. BUG-032: Venue Lifecycle Management (Create, Deps, 409, Archive, Delete)
    // ------------------------------------------------------------------
    assert.strictEqual((await api('POST', '/admin/venues', m1Tok, { name: 'Forbidden Venue', city_id: 'city_hyd', address: 'X' })).status, 403);
    const vZero = await api('POST', '/admin/venues', saTok, {
      name: 'Rem Zero-Dep Venue',
      city_id: 'city_hyd',
      area: 'Banjara Hills',
      address: 'Road 12, Banjara Hills',
      capacity: 45,
      partner_type: 'cafe',
    });
    assert.strictEqual(vZero.status, 201, JSON.stringify(vZero.data));
    const vZeroId = vZero.data.venue.id;

    const vZeroDeps = await api('GET', `/admin/venues/${vZeroId}/dependencies`, saTok);
    assert.strictEqual(vZeroDeps.status, 200);
    assert.strictEqual(vZeroDeps.data.canDeletePermanently, true);

    const vZeroDel = await api('DELETE', `/admin/venues/${vZeroId}?mode=delete`, saTok);
    assert.strictEqual(vZeroDel.status, 200);
    assert.strictEqual(vZeroDel.data.action, 'deleted');

    const vLinked = await api('POST', '/admin/venues', saTok, {
      name: 'Rem Linked Partner Venue',
      city_id: 'city_hyd',
      partner_id: 'pa_rem_1',
      area: 'Jubilee Hills',
      address: 'Road 36, Jubilee Hills',
      capacity: 60,
      partner_type: 'cafe',
      is_verified: true,
    });
    assert.strictEqual(vLinked.status, 201);
    const vId = vLinked.data.venue.id;

    // ------------------------------------------------------------------
    // 2. BUG-030: Private Event Visibility Enforcement + Authorized Access
    // ------------------------------------------------------------------
    const citiesBefore = await api('GET', '/events/cities');
    const hydActiveBefore = Number(citiesBefore.data.cities.find((c: any) => c.id === 'city_hyd')?.active_events_count || 0);

    const privCreate = await api('POST', '/admin/events', saTok, {
      title: 'Rem Confidential Founders Dinner',
      description: 'Strictly private invite-only session',
      category: 'cafe_meetup',
      city_id: 'city_hyd',
      venue_id: vId,
      event_date: '2026-12-30',
      event_time: '20:00',
      seats_total: 10,
      entry_fee: 'Free Entry',
      status: 'published',
      visibility: 'private',
    });
    assert.strictEqual(privCreate.status, 201);
    const privId = privCreate.data.event.id;

    const [pubAll, pubSearch, pubCat, pubDraftProbe, citiesAfter, commRes, pubVenues, venueStats] = await Promise.all([
      api('GET', '/events'),
      api('GET', '/events?search=Confidential'),
      api('GET', '/events?category=cafe_meetup'),
      api('GET', '/events?status=draft'),
      api('GET', '/events/cities'),
      api('GET', '/communities/comm_rem_hyd'),
      api('GET', '/partners/venues'),
      api('GET', `/partners/stats/${vId}`),
    ]);

    assert.strictEqual(pubAll.data.events.some((e: any) => e.id === privId), false, 'Private event must not leak in GET /events');
    assert.strictEqual(pubSearch.data.events.some((e: any) => e.id === privId), false, 'Private event must not leak in search');
    assert.strictEqual(pubCat.data.events.some((e: any) => e.id === privId), false, 'Private event must not leak in category filter');
    assert.strictEqual(pubDraftProbe.data.events.length, 0, 'Public ?status=draft query must return empty');
    const hydActiveAfter = Number(citiesAfter.data.cities.find((c: any) => c.id === 'city_hyd')?.active_events_count || 0);
    assert.strictEqual(hydActiveAfter, hydActiveBefore, 'Private event must not inflate public city active_events_count');
    assert.strictEqual((commRes.data.community.upcoming_events || []).some((e: any) => e.id === privId), false, 'Private event must not leak in community upcoming_events');
    assert.strictEqual(Number(pubVenues.data.venues.find((v: any) => v.id === vId)?.total_events_hosted || 0), 0, 'Private event must not inflate public hosted count');
    assert.strictEqual((venueStats.data.events || []).some((e: any) => e.id === privId), false, 'Private event must not leak in public partner venue stats');

    // Detail & registration authorization on private event
    assert.strictEqual((await api('GET', `/events/${privId}`)).status, 404);
    assert.strictEqual((await api('GET', `/events/${privId}`, m1Tok)).status, 404);
    assert.strictEqual((await api('GET', `/events/${privId}`, saTok)).status, 200);
    assert.strictEqual((await api('GET', `/events/${privId}`, prtTok)).status, 200);
    assert.strictEqual((await api('POST', `/events/${privId}/register`, m2Tok, {})).status, 403);
    assert.strictEqual((await api('POST', `/events/${privId}/register`, prtTok, {})).status, 200);

    // ------------------------------------------------------------------
    // 3. BUG-031: Full Event Lifecycle Enforcement Across All Statuses
    // ------------------------------------------------------------------
    const draftCreate = await api('POST', '/admin/events', saTok, {
      title: 'Rem Draft Lifecycle Meetup',
      description: 'Lifecycle test event',
      category: 'social',
      city_id: 'city_hyd',
      venue_id: vId,
      event_date: '2026-12-28',
      event_time: '18:00',
      seats_total: 10,
      entry_fee: 'Free Entry',
      status: 'draft',
      visibility: 'public',
    });
    assert.strictEqual(draftCreate.status, 201);
    const lcEventId = draftCreate.data.event.id;

    // Draft blocks registration (even admin) and public detail
    assert.strictEqual((await api('GET', '/events')).data.events.some((e: any) => e.id === lcEventId), false);
    assert.strictEqual((await api('GET', `/events/${lcEventId}`, m1Tok)).status, 404);
    assert.strictEqual((await api('GET', `/events/${lcEventId}`, saTok)).status, 200);
    assert.strictEqual((await api('POST', `/events/${lcEventId}/register`, m1Tok, {})).status, 409);
    assert.strictEqual((await api('POST', `/events/${lcEventId}/register`, saTok, {})).status, 409);

    // Published -> permits registration, pass verify valid, check-in 200
    assert.strictEqual((await api('PUT', `/admin/events/${lcEventId}`, saTok, { status: 'published' })).status, 200);
    const regM1 = await api('POST', `/events/${lcEventId}/register`, m1Tok, {});
    assert.strictEqual(regM1.status, 200);
    const passM1 = regM1.data.pass;

    // Revert to draft -> existing pass verify invalid & check-in blocked (409)
    assert.strictEqual((await api('PUT', `/admin/events/${lcEventId}`, saTok, { status: 'draft' })).status, 200);
    assert.strictEqual((await api('GET', `/passes/verify/${passM1.qr_token}`, stfTok)).data.valid, false);
    assert.strictEqual((await api('POST', '/passes/check-in', stfTok, { qr_token: passM1.qr_token })).status, 409);

    // Live -> permits second registration & check-in
    assert.strictEqual((await api('PUT', `/admin/events/${lcEventId}`, saTok, { status: 'live' })).status, 200);
    const regM2 = await api('POST', `/events/${lcEventId}/register`, m2Tok, {});
    assert.strictEqual(regM2.status, 200);
    const passM2 = regM2.data.pass;
    assert.strictEqual((await api('POST', '/passes/check-in', stfTok, { qr_token: passM1.qr_token })).status, 200);

    // Completed -> registration blocked (409), visible in past, historical passes preserved
    assert.strictEqual((await api('PUT', `/admin/events/${lcEventId}`, saTok, { status: 'completed' })).status, 200);
    assert.strictEqual((await api('POST', `/events/${lcEventId}/register`, saTok, {})).status, 409);
    assert((await api('GET', '/events?timeframe=past')).data.events.some((e: any) => e.id === lcEventId));

    // Cancelled -> new registration blocked (409), unchecked pass M2 blocked on check-in (409) & verify invalid, historical M1 intact
    assert.strictEqual((await api('DELETE', `/admin/events/${lcEventId}?mode=cancel`, saTok)).status, 200);
    assert.strictEqual((await api('POST', `/events/${lcEventId}/register`, saTok, {})).status, 409);
    assert.strictEqual((await api('GET', `/passes/verify/${passM2.qr_token}`, stfTok)).data.valid, false);
    assert.strictEqual((await api('POST', '/passes/check-in', stfTok, { qr_token: passM2.qr_token })).status, 409);

    // Archived -> public detail 404, registration 409, check-in 409, historical passes still in my-passes
    assert.strictEqual((await api('DELETE', `/admin/events/${lcEventId}?mode=archive`, saTok)).status, 200);
    assert.strictEqual((await api('GET', `/events/${lcEventId}`, m1Tok)).status, 404);
    assert.strictEqual((await api('POST', `/events/${lcEventId}/register`, saTok, {})).status, 409);
    assert.strictEqual((await api('POST', '/passes/check-in', stfTok, { qr_token: passM2.qr_token })).status, 409);
    assert(((await api('GET', '/passes/my-passes', m1Tok)).data.passes || []).some((p: any) => p.id === passM1.id));

    // ------------------------------------------------------------------
    // 4. Coupon Creation, Redemption & Duplicate 409 Enforcement
    // ------------------------------------------------------------------
    const evCpnRes = await api('POST', '/admin/events', saTok, {
      title: 'Rem Coupon Live Event',
      category: 'cafe_meetup',
      city_id: 'city_hyd',
      venue_id: vId,
      event_date: '2026-12-29',
      event_time: '19:00',
      seats_total: 10,
      entry_fee: 'Free Entry',
      status: 'published',
      visibility: 'public',
    });
    assert.strictEqual(evCpnRes.status, 201);
    const evCpnId = evCpnRes.data.event.id;
    const regCpn = await api('POST', `/events/${evCpnId}/register`, m1Tok, {});
    assert.strictEqual(regCpn.status, 200);

    const cpnRes = await api('POST', '/partners/coupons', saTok, {
      venue_id: vId,
      code: 'REMCOUPON20',
      title: '20% Off Coffee',
      discount_type: 'percentage',
      discount_value: '20%',
      valid_until: '2028-12-31',
      eligible_event_id: evCpnId,
    });
    assert.strictEqual(cpnRes.status, 201);
    assert(cpnRes.data.couponId && cpnRes.data.coupon?.id === cpnRes.data.couponId);

    // Targeted regression for Failure 1: PostgreSQL sanitizeDatabaseError status preservation + unauthorized coupon redemption (403)
    const { sanitizeDatabaseError } = await import('../server/db/postgresAdapter');
    const errWithStatus: any = new Error('Forbidden: You do not have permission');
    errWithStatus.status = 403;
    const sanitized403 = sanitizeDatabaseError(errWithStatus) as any;
    assert.strictEqual(sanitized403.status, 403, 'sanitizeDatabaseError must preserve HTTP .status from transaction errors');

    const m1RedeemDenied = await api('POST', '/partners/coupons/redeem', m1Tok, {
      coupon_code: 'REMCOUPON20',
      pass_code: regCpn.data.pass.pass_code,
      order_amount: 400,
    });
    assert.strictEqual(m1RedeemDenied.status, 403, 'Non-partner member must receive 403 Forbidden');
    const stfRedeemDenied = await api('POST', '/partners/coupons/redeem', stfTok, {
      coupon_code: 'REMCOUPON20',
      pass_code: regCpn.data.pass.pass_code,
      order_amount: 400,
    });
    assert.strictEqual(stfRedeemDenied.status, 403, 'Non-partner checkin_staff must receive 403 Forbidden');
    assert.strictEqual(
      Number((db.prepare('SELECT actual_redemptions FROM coupons WHERE id = ?').get(cpnRes.data.couponId) as any).actual_redemptions),
      0,
      'Unauthorized coupon redemption attempts must not increment actual_redemptions'
    );

    const red1 = await api('POST', '/partners/coupons/redeem', prtTok, {
      coupon_code: 'REMCOUPON20',
      pass_code: regCpn.data.pass.pass_code,
      order_amount: 400,
    });
    assert.strictEqual(red1.status, 200);

    const red2 = await api('POST', '/partners/coupons/redeem', prtTok, {
      coupon_code: 'REMCOUPON20',
      pass_code: regCpn.data.pass.pass_code,
      order_amount: 400,
    });
    assert.strictEqual(red2.status, 400);
    assert(String(red2.data?.error || '').includes('Duplicate redemption blocked'));

    // Also verify coupon linked to a cancelled event rejects pass-linked redemption
    assert.strictEqual((await api('DELETE', `/admin/events/${evCpnId}?mode=cancel`, saTok)).status, 200);
    const cpnCan = await api('POST', '/partners/coupons', saTok, {
      venue_id: vId,
      code: 'REMCANCELLED20',
      title: 'Cancelled Event Promo',
      discount_type: 'percentage',
      discount_value: '20%',
      valid_until: '2028-12-31',
      eligible_event_id: evCpnId,
    });
    assert.strictEqual(cpnCan.status, 201);
    const redCancelledEv = await api('POST', '/partners/coupons/redeem', prtTok, {
      coupon_code: 'REMCANCELLED20',
      pass_code: regCpn.data.pass.pass_code,
      order_amount: 400,
    });
    assert.strictEqual(redCancelledEv.status, 400);

    // ------------------------------------------------------------------
    // 5. Analytics Consistency & Numeric Normalization + BUG-032 Protected Venue Archival
    // ------------------------------------------------------------------
    const [ovDash, ovAn, fullAn, prtAn] = await Promise.all([
      api('GET', '/admin/dashboard-overview', saTok),
      api('GET', '/admin/overview-analytics?range=30d', saTok),
      api('GET', '/admin/analytics?range=30d', saTok),
      api('GET', '/partners/accounts/pa_rem_1/analytics', prtTok),
    ]);
    assert.strictEqual(ovAn.status, 200);
    assert.strictEqual(fullAn.status, 200);
    assert.strictEqual(prtAn.status, 200);
    assert.strictEqual(typeof ovAn.data.filteredSummary?.registrations, 'number');
    assert.strictEqual(typeof ovAn.data.filteredSummary?.activePartners, 'number');
    assert.strictEqual(typeof ovDash.data.metrics?.verifiedPartners, 'number');
    assert.strictEqual(typeof ovDash.data.metrics?.totalMembers, 'number');
    assert.strictEqual(typeof fullAn.data.partnerAndCampaignStats?.verifiedPartners, 'number');
    assert.strictEqual(ovAn.data.filteredSummary.activePartners, ovDash.data.metrics.verifiedPartners);
    assert.strictEqual(fullAn.data.partnerAndCampaignStats.verifiedPartners, ovDash.data.metrics.verifiedPartners);
    assert.strictEqual(typeof prtAn.data.summary?.confirmedRegistrations, 'number');
    assert.strictEqual(typeof prtAn.data.summary?.couponRedemptions, 'number');

    // Targeted regression: Complete passport stamp lifecycle across cancel -> re-reg -> check-in -> profile & passport APIs -> event archival
    const stampEvRes = await api('POST', '/admin/events', saTok, {
      title: 'Rem Passport Stamp Lifecycle Event',
      category: 'cafe_meetup',
      city_id: 'city_hyd',
      venue_id: vId,
      event_date: '2026-12-30',
      event_time: '18:30',
      seats_total: 10,
      entry_fee: 'Free Entry',
      status: 'published',
      visibility: 'public',
    });
    assert.strictEqual(stampEvRes.status, 201);
    const stampEvId = stampEvRes.data.event.id;
    const regSt1 = await api('POST', `/events/${stampEvId}/register`, m2Tok, {});
    assert.strictEqual(regSt1.status, 200);
    assert.strictEqual((await api('POST', `/passes/${regSt1.data.pass.id}/cancel`, m2Tok)).status, 200);
    // Cancelled registration does NOT mint a passport stamp
    const preCiPassport = await api('GET', '/users/me/passport', m2Tok);
    assert.strictEqual(preCiPassport.status, 200);
    assert.strictEqual((preCiPassport.data.passport?.stamps || []).some((s: any) => s.event_id === stampEvId), false);
    assert.strictEqual(typeof preCiPassport.data.passport?.stats?.communitiesJoined, 'number');

    // Re-registration + check-in issues stamp visible in both /me/profile & /me/passport, preserved across archival
    const regSt2 = await api('POST', `/events/${stampEvId}/register`, m2Tok, {});
    assert.strictEqual(regSt2.status, 200);
    const ciSt2 = await api('POST', '/passes/check-in', stfTok, { qr_token: regSt2.data.pass.qr_token });
    assert.strictEqual(ciSt2.status, 200);
    assert.strictEqual(ciSt2.data.stampIssued, true);

    const [m2Prof, m2Pass] = await Promise.all([
      api('GET', '/users/me/profile', m2Tok),
      api('GET', '/users/me/passport', m2Tok),
    ]);
    assert.strictEqual(m2Prof.status, 200);
    assert.strictEqual(m2Pass.status, 200);
    assert.strictEqual(typeof m2Prof.data.stats?.unreadNotificationsCount, 'number');
    assert((m2Prof.data.passportStamps || []).some((s: any) => s.event_id === stampEvId), 'Expected stamp in /users/me/profile.passportStamps');
    assert((m2Pass.data.passport?.stamps || []).some((s: any) => s.event_id === stampEvId), 'Expected stamp in /users/me/passport.passport.stamps');
    assert.strictEqual((await api('DELETE', `/admin/events/${stampEvId}?mode=archive`, saTok)).status, 200);
    const m2PassAfterArchive = await api('GET', '/users/me/passport', m2Tok);
    assert((m2PassAfterArchive.data.passport?.stamps || []).some((s: any) => s.event_id === stampEvId), 'Historical passport stamp must survive event archival');

    const vDeps = await api('GET', `/admin/venues/${vId}/dependencies`, saTok);
    assert.strictEqual(vDeps.data.canDeletePermanently, false);
    assert.strictEqual((await api('DELETE', `/admin/venues/${vId}?mode=delete`, saTok)).status, 409);

    const vArc = await api('DELETE', `/admin/venues/${vId}?mode=archive`, saTok);
    assert.strictEqual(vArc.status, 200);
    assert.strictEqual(vArc.data.action, 'archived');
    assert.strictEqual(((await api('GET', '/partners/venues')).data.venues || []).some((v: any) => v.id === vId), false);
    assert.strictEqual(
      (await api('POST', '/admin/events', saTok, {
        title: 'Blocked Archived Venue Event',
        category: 'social',
        city_id: 'city_hyd',
        venue_id: vId,
        event_date: '2026-12-30',
        event_time: '18:00',
      })).status,
      400
    );

    const venueAudits = db.prepare(`SELECT action FROM audit_logs WHERE entity_type = 'venue' AND entity_id IN (?, ?)`).all(vZeroId, vId) as { action: string }[];
    assert(venueAudits.some((a) => a.action === 'VENUE_CREATED'));
    assert(venueAudits.some((a) => a.action === 'VENUE_PERMANENTLY_DELETED'));
    assert(venueAudits.some((a) => a.action === 'VENUE_PERMANENT_DELETE_BLOCKED'));
    assert(venueAudits.some((a) => a.action === 'VENUE_ARCHIVED'));

    console.log('ALL REMEDIATION TESTS PASSED (BUG-030, BUG-031, BUG-032, COUPON, ANALYTICS)');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('REMEDIATION TEST FAILED:', err);
  process.exit(1);
});
