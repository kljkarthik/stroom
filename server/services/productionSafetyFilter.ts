/**
 * STROOM Production Safety Filter Service
 * 
 * Provides unified, backend-level filtering to exclude test, demo, seed, E2E,
 * and staging artifacts from all public and admin-facing APIs, while strictly
 * preserving all genuine production data and business records.
 */

// Explicitly identified test / demo event IDs
export const TEST_EVENT_IDS = [
  'evt_0c60a236b34b4a0d', // STROOM Live E2E Arena Event 2026 (description: "E2E verification event")
  'evt_79dc1916bb254db6', // STROOM Live E2E Arena Event 2026 (description: "E2E verification event")
  'evt_6c9c72169c6540',   // "hello" test artifact
  'evt_pune_draft_02',    // Seeded demo event (fabricated 36/50)
  'evt_pune_cafe_04',     // Seeded demo event (fabricated 28/45)
  'evt_mum_acoustic_08',  // Seeded demo event (fabricated 25/40)
  'evt_hyd_sports_03',    // Seeded demo event (fabricated 65/80)
  'evt_pune_trek_06',     // Seeded demo event (fabricated 24/35)
  'evt_blr_futsal_07',    // Seeded demo event (fabricated 30/40, broken image)
  'evt_hyd_cinema_05',    // Seeded demo event (fabricated 32/50)
  'evt_hyd_founders_09',  // Seeded demo event (fabricated 22/35)
  'evt_b19f40e669fa49',   // Staging test record
  'evt_hyd_auction_01',   // Decommissioned auction arena event
  'evt_hyd_past_10',      // Decommissioned auction arena event
];

// Explicitly identified demo staff accounts
export const DEMO_STAFF_EMAILS = [
  'admin@stroom.app',
  'user@stroom.app',
  'superadmin@stroom.app',
  'checkin@stroom.app',
  'events@stroom.app',
  'partner@stroom.app',
  'partner.pune@stroom.app',
  'pune.partner@stroom.app',
  'eventmgr@stroom.app',
];

// Verified launch communities
export const GENUINE_COMMUNITY_IDS = [
  'comm_hyd_boardgames',
  'comm_pune_trekkers',
  'comm_blr_sports',
  'comm_hyd_cinema',
  'comm_mum_music',
  'comm_pune_reading',
  'comm_hyd_founders',
  'comm_blr_creative',
];

/**
 * SQL snippet to exclude test and demo events.
 * @param prefix Table alias for events table (default: 'e')
 */
export function getEventsExclusionSql(prefix: string = 'e'): string {
  const p = prefix ? `${prefix}.` : '';
  const idList = TEST_EVENT_IDS.map(id => `'${id}'`).join(', ');
  return `
    ${p}id NOT IN (${idList})
    AND COALESCE(${p}title, '') NOT LIKE '%Phase 6 Ops%'
    AND COALESCE(${p}title, '') NOT LIKE '%Safe Event%'
    AND COALESCE(${p}title, '') NOT LIKE '%Paid & Attended%'
    AND COALESCE(${p}title, '') NOT LIKE '%Suite 14%'
    AND COALESCE(${p}title, '') NOT LIKE '%Bad Image%'
    AND COALESCE(${p}title, '') NOT LIKE '%Unauthorized Direct%'
    AND COALESCE(${p}title, '') NOT LIKE '%E2E%'
    AND COALESCE(${p}description, '') NOT LIKE '%E2E%'
  `;
}

/**
 * SQL predicate restricting events to publicly visible, non-archived rows.
 * @param prefix Table alias for events table (default: 'e')
 */
export function getPublicEventVisibilitySql(prefix: string = 'e'): string {
  const p = prefix ? `${prefix}.` : '';
  return `(LOWER(COALESCE(${p}visibility, 'public')) = 'public' AND COALESCE(${p}is_archived, 0) = 0)`;
}

/**
 * Returns true if an event row is publicly discoverable/viewable without elevated privileges.
 */
export function isPubliclyVisibleEvent(event: any): boolean {
  if (!event || isTestEvent(event)) return false;
  const vis = String(event.visibility || 'public').toLowerCase();
  const status = String(event.status || '').toLowerCase();
  const isArchived = Number(event.is_archived || 0) === 1;
  return vis === 'public' && !isArchived && ['published', 'live', 'completed'].includes(status);
}

/**
 * SQL snippet to exclude test and demo users.
 * @param prefix Table alias for users table (default: 'u')
 */
export function getUsersExclusionSql(prefix: string = 'u'): string {
  const p = prefix ? `${prefix}.` : '';
  const emailList = DEMO_STAFF_EMAILS.map(e => `'${e}'`).join(', ');
  return `
    ${p}email NOT IN (${emailList})
    AND COALESCE(${p}email, '') NOT LIKE 'test_%'
    AND COALESCE(${p}email, '') NOT LIKE 'intruder_%'
    AND COALESCE(${p}email, '') NOT LIKE 'skip_user_%'
    AND COALESCE(${p}email, '') NOT LIKE 'attacker%'
    AND COALESCE(${p}email, '') NOT LIKE 'disposable%'
    AND COALESCE(${p}email, '') NOT LIKE 'e2e_%'
    AND COALESCE(${p}email, '') NOT LIKE 'phase%'
    AND COALESCE(${p}email, '') NOT LIKE 'rbac_target_%'
    AND COALESCE(${p}email, '') NOT LIKE 'partner_owner_%'
    AND COALESCE(${p}email, '') NOT LIKE 'scrypt_%'
    AND COALESCE(${p}email, '') NOT LIKE 'legacy_%'
    AND COALESCE(${p}email, '') NOT LIKE 'xss_%'
    AND COALESCE(${p}email, '') NOT LIKE '%teststroom.com'
    AND COALESCE(${p}full_name, '') NOT LIKE '%Salt User%'
    AND COALESCE(${p}full_name, '') NOT LIKE '%RBAC Target%'
    AND COALESCE(${p}full_name, '') NOT LIKE '%Intruder%'
    AND COALESCE(${p}full_name, '') NOT LIKE '%Taylor Skip%'
    AND COALESCE(${p}full_name, '') NOT LIKE '%XSS Test%'
    AND COALESCE(${p}full_name, '') NOT LIKE '%Legacy Member%'
    AND COALESCE(${p}full_name, '') NOT LIKE '%Load Test%'
  `;
}

/**
 * SQL snippet to exclude test communities.
 * @param prefix Table alias for communities table (default: 'comm')
 */
export function getCommunitiesExclusionSql(prefix: string = 'comm'): string {
  const p = prefix ? `${prefix}.` : '';
  return `
    COALESCE(${p}name, '') NOT LIKE 'Hyd Boardgame Collective %'
    AND COALESCE(${p}slug, '') NOT LIKE 'hyd-boardgame-collective-%'
    AND COALESCE(${p}name, '') NOT LIKE '%Test Community%'
  `;
}

// Explicitly identified duplicate / staging test venue IDs (27 duplicate staging entries)
export const TEST_VENUE_IDS = [
  'ven_68128df19e98', 'ven_ee5f401b727f',
  'ven_96f1ecd2d797', 'ven_02190682a4de',
  'ven_746de63d1196', 'ven_7b5b70421f0b',
  'ven_81b9b5532310', 'ven_2a862079b710',
  'ven_528033c5058c', 'ven_d666d9fe8b6d',
  'ven_2b9da0770029', 'ven_ba597422654e',
  'ven_4bc233dee0bb', 'ven_84b7b5d163ca',
  'ven_5087257bf015', 'ven_40b47591805f',
  'ven_de6b0a92494f', 'ven_63ad83ea7a9d',
  'ven_34312847ee97', 'ven_f7a711fa399e',
  'ven_4a4ad4b8a040', 'ven_9140881fe7e4',
  'ven_8aaf736238be', 'ven_9fbbffb1256f',
  'ven_8e5d7683554e', 'ven_7a7f23e0e633',
  'ven_20050f1b7e21'
];

/**
 * SQL snippet to exclude test venues.
 * @param prefix Table alias for venues table (default: 'v')
 */
export function getVenuesExclusionSql(prefix: string = 'v'): string {
  const p = prefix ? `${prefix}.` : '';
  const idList = TEST_VENUE_IDS.map(id => `'${id}'`).join(', ');
  return `
    ${p}id NOT IN (${idList})
    AND ${p}id NOT LIKE 'ven_auto_%'
    AND ${p}id NOT LIKE 'ven_test_%'
    AND COALESCE(${p}name, '') NOT LIKE '%Auto Test%'
    AND COALESCE(${p}name, '') NOT LIKE '%Test Venue%'
  `;
}

/**
 * SQL snippet to exclude test partner accounts.
 * @param prefix Table alias for partner_accounts table (default: 'p')
 */
export function getPartnersExclusionSql(prefix: string = 'p'): string {
  const p = prefix ? `${prefix}.` : '';
  return `
    ${p}id NOT LIKE 'ptr_auto_%'
    AND COALESCE(${p}contact_email, '') NOT LIKE 'partner_owner_%@stroom.club'
    AND COALESCE(${p}contact_email, '') NOT LIKE '%test%'
  `;
}

/**
 * SQL snippet to exclude test coupons.
 * @param prefix Table alias for coupons table (default: 'c')
 */
export function getCouponsExclusionSql(prefix: string = 'c'): string {
  const p = prefix ? `${prefix}.` : '';
  return `
    ${p}id NOT LIKE 'cpn_exp_%'
    AND ${p}id NOT LIKE 'cpn_auto_%'
    AND ${p}code NOT LIKE 'BREW%'
    AND ${p}code NOT LIKE 'OLD%'
  `;
}

/**
 * In-memory check: is an event object a test / demo event?
 */
export function isTestEvent(event: any): boolean {
  if (!event) return true;
  const id = event.id || '';
  const title = (event.title || '').toLowerCase();
  const desc = (event.description || '').toLowerCase();

  if (TEST_EVENT_IDS.includes(id)) return true;
  if (title.includes('phase 6 ops')) return true;
  if (title.includes('safe event')) return true;
  if (title.includes('paid & attended')) return true;
  if (title.includes('suite 14')) return true;
  if (title.includes('bad image')) return true;
  if (title.includes('unauthorized direct')) return true;
  if (title.includes('e2e')) return true;
  if (desc.includes('e2e')) return true;

  return false;
}

/**
 * In-memory check: is a user object a test / demo account?
 */
export function isTestUser(user: any): boolean {
  if (!user) return true;
  const email = (user.email || '').toLowerCase().trim();
  const name = (user.full_name || '').toLowerCase().trim();

  if (DEMO_STAFF_EMAILS.includes(email)) return true;
  if (email.startsWith('test_')) return true;
  if (email.startsWith('intruder_')) return true;
  if (email.startsWith('skip_user_')) return true;
  if (email.startsWith('attacker')) return true;
  if (email.startsWith('disposable')) return true;
  if (email.startsWith('e2e_')) return true;
  if (email.startsWith('phase')) return true;
  if (email.startsWith('rbac_target_')) return true;
  if (email.startsWith('partner_owner_')) return true;
  if (email.startsWith('scrypt_')) return true;
  if (email.startsWith('legacy_')) return true;
  if (email.startsWith('xss_')) return true;
  if (email.includes('teststroom.com')) return true;

  if (name.includes('salt user')) return true;
  if (name.includes('rbac target')) return true;
  if (name.includes('intruder')) return true;
  if (name.includes('taylor skip')) return true;
  if (name.includes('xss test')) return true;
  if (name.includes('legacy member')) return true;
  if (name.includes('load test')) return true;

  return false;
}

/**
 * Repairs known broken image URLs on community objects.
 */
export function repairCommunityImageUrl(imageUrl: string | null | undefined): string {
  if (!imageUrl || imageUrl.includes('photo-1529900245534-47fbf82a472c')) {
    return 'https://images.unsplash.com/photo-1574629810360-7efbbe195018?w=800&auto=format&fit=crop&q=80';
  }
  return imageUrl;
}
